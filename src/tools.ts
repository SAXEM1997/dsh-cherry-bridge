import { createHash, randomUUID } from 'node:crypto'
import { basename, extname } from 'node:path'
import {
  CHERRY_SUBAGENT_TOOL_DEFAULT,
  DEFAULT_ATTACHMENT_MEDIA_TYPE,
  MAX_SEND_ATTACHMENTS,
  MAX_SEND_ATTACHMENT_BYTES,
  MAX_SEND_MESSAGE_BYTES,
  IMAGE_SNIFF_BYTES,
  SNIFF_ATTEMPTS_PER_IMAGE_SLOT,
  MESSAGE_TEXT_MAX_CHARS,
  SUBAGENT_TITLE_FALLBACK_CHARS,
} from './defaults.js'
import { matchRoute, resolveTargetDevice } from './subagent.js'
import type { CherrySubagentRoute, CherrySubagentRunOutcome, SubagentTarget } from './subagent.js'
import {
  DeviceUnavailableError,
  RpcDeadlineExceededError,
  UploadInterruptedError,
  UploadRefusedError,
} from './connection.js'
import type { DeviceConnection, DeviceState, EffectiveLimits } from './connection.js'
import type { DeviceRecord, DeviceResolution, DeviceStore } from './deviceStore.js'
import { LastCandidateHostError, QUARANTINE_RECOVERY, QuarantinedArchiveError } from './deviceStore.js'
import {
  DEVICE_SETTLE_WAIT_MS,
  DEFAULT_READ_IMAGE_BYTES_PER_CALL,
  DEFAULT_READ_IMAGES_PER_CALL,
  INTERACTIONS_LIST_PAGE_CLAMP,
  LIST_PAGE_CLAMP,
  MAX_RESUME_TOKEN_CHARS,
  PARTS_LIST_PAGE_CLAMP,
} from './defaults.js'
import { failureReason, isMethodNotFound, JsonRpcRequestError, RequestTimeoutError } from './rpc/jsonRpcClient.js'
import { ContentReadGate } from './contentGate.js'
import { imageMediaTypeFromHeader } from './imageSniff.js'
import { truncateErrorMessage } from './diagnostics.js'
import type { ReadResult, SessionSubscriptions } from './subscriptions.js'
import type { CherryToolRegistry, ToolRegistryView } from './toolRegistry.js'
import { PairingError } from './pairing.js'
import type { PairingErrorKind } from './pairing.js'
import { clipText, failureText } from './text.js'
import type { AgentCursor } from '@cherrystudio/remote-protocol/agent'

/**
 * The plugin's tool face: the complete sixteen-tool `cherry_*` family — seven
 * READ-ONLY tools (Task 8's six plus `cherry_models`), the read-only
 * scheduled-task face (#381), six INTERACTIVE ones (Task 9) and two MANAGEMENT
 * ones (Task 10) — plus the registration framework they all share.
 *
 * Three disciplines run through every tool:
 *
 *  - **Literal JSON Schema parameters** (global constraint): the host registry
 *    consumes the declaration directly, so no zod enters this file.
 *  - **The device selector never throws for ambiguity**: an ambiguous display
 *    name is a structured candidate list, and a non-connected device is the
 *    structured `{device, state}` verdict of spec §6 — never an implicit dial.
 *  - **Pagination is an aggregate concern** (controller ruling ②): the caller's
 *    `limit` bounds the TOTAL across pages, while every page request is clamped
 *    to BOTH the peer-negotiated `limits.pageItems` AND a byte-safe page budget
 *    (`defaults.ts`) — the protocol's single-page hard cap is never exceeded
 *    and no page may serialize past the 64 KiB record budget the transport
 *    enforces by killing the connection.
 */

// ---------------------------------------------------------------------------
// Host service seams
// ---------------------------------------------------------------------------
//
// Structural types, deliberately narrow: the host's `ctx.tools.register` is not
// imported as a type, so the plugin neither depends on a host package at build
// time nor breaks when the host's declarations move. Verified against the real
// host registry (@deepseek-ai/dsh-tools `ToolDefinition` +
// `parameterSchemaSpecToJsonSchema`), whose compiled `parameters` output is
// exactly the literal shape declared here.

/** One tool's literal JSON Schema parameters, as the host registry stores them. */
export interface ToolParametersSchema {
  type: 'object'
  properties: Record<string, unknown>
  required?: string[]
  additionalProperties?: boolean
}

/** A durable image reference, as the host's `ImageAttachmentRef` carries it. */
export interface ToolImageAttachment {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
  name?: string
}

/** A content block the host turns into model-facing tool output. */
export type ToolContentBlock =
  | {
      type: 'text'
      text: string
    }
  | {
      type: 'image'
      attachment: ToolImageAttachment
    }

/**
 * The filesystem slice `cherry_send` needs to upload local files (issue #306).
 *
 * Structural, like every other host seam here: the tool calls exactly three
 * methods, and a test rig supplies the same shape without pulling the host's
 * filesystem types into this package.
 */
export interface CherryFsTargetLike {
  readonly displayPath: string
}

export interface CherryFsStatLike {
  readonly type: string
  readonly size: number
}

export interface CherryFsLike {
  resolve(path: string, opts?: { cwd?: string; signal?: AbortSignal }): Promise<CherryFsTargetLike>
  stat(target: CherryFsTargetLike, signal?: AbortSignal): Promise<CherryFsStatLike | undefined>
  readByteRange(
    target: CherryFsTargetLike,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array>
}

export interface CherryWorkingDirectoryLike {
  ensure(agent: unknown, signal?: AbortSignal): Promise<string>
}

/** One `attachments[]` item as the caller wrote it (issue #306). */
interface SendAttachmentRequest {
  readonly path: string
  readonly filename?: string
  readonly mediaType?: string
}

/** A request resolved against the filesystem, still unuploaded. */
interface PreparedSendAttachment extends SendAttachmentRequest {
  readonly target: CherryFsTargetLike
  readonly filename: string
  readonly mediaType: string
  readonly byteLength: number
  read(offset: number, length: number, signal: AbortSignal | undefined): Promise<Uint8Array>
}

/** The caller-facing echo of one uploaded file (#306), also remembered for replay (#311). */
interface SendAttachmentEcho {
  filename: string
  mediaType: string
  byteLength: number
  uploadId: string
}

/** A staged upload: what `agent.uploads.prepare`…`complete` produced. */
interface UploadedSendAttachment extends PreparedSendAttachment {
  readonly uploadId: string
  readonly writerEpoch: string
  readonly sha256: string
}

/**
 * The execution context the host hands a tool body.
 *
 * A transcription of the two fields this plugin reads out of the host's
 * `ToolRunContext` (`@deepseek-ai/dsh-tools@0.4.0-rc.1`, `contracts.d.ts:234` →
 * `ToolExecutionInput`): `agent` is OPTIONAL there because a call can arrive
 * without a delegating agent (a nested/PTC dispatch, a headless run), and
 * `signal` is the caller's required cancellation.
 *
 * `agent` stays `unknown` on purpose: the sixteen `cherry_*` tools address the
 * PEER and never the calling agent, so nothing in this file should be tempted to
 * reach into the host's `Agent` shape. The one tool that does need it
 * (`cherry_subagent`) only forwards it to the seam.
 */

export interface CherryToolExec {
  readonly agent?: unknown
  /** Required on the host's own contract (`ToolExecutionInput.signal`). */
  readonly signal: AbortSignal
}

/** The registry-ready definition this plugin hands the host. */
export interface CherryToolDefinition {
  name: string
  description: string
  parameters: ToolParametersSchema
  output: {
    /** Canonical value schema; the host validates `execute`'s return against it. */
    schema: Record<string, unknown>
    render(args: unknown, value: unknown): ToolContentBlock[]
  }
  /**
   * Pure synchronous classifier for overlap with sibling tool calls
   * (`contracts.d.ts:80`). Only `true` opts in; omission is exclusive.
   */
  isConcurrencySafe?(args: unknown): boolean
  /**
   * `exec` is optional because the sixteen peer tools ignore it entirely: they
   * take their cancellation from the host's own rpc timeouts, not from the
   * caller's signal. A tool that DOES need the calling agent (`cherry_subagent`)
   * declares it required-by-contract in its own body and throws when absent.
   */
  execute(args: Record<string, unknown>, exec?: CherryToolExec): Promise<unknown>
}

/** The host's tool registry, as this plugin consumes it. */
export interface ToolsServiceLike {
  /**
   * The 0.3.0 seam: include one registry whose `get`/`getAll` the host reads at
   * every step. The only seam the plugin carries (0.2.x support was dropped).
   */
  include?(registry: ToolRegistryView): () => void
}

/** The context slice the tool face needs. */
export interface CherryToolsContext {
  tools?: ToolsServiceLike
}

// ---------------------------------------------------------------------------
// Tool-facing output contract
// ---------------------------------------------------------------------------

/**
 * One device as `cherry_devices` reports it. `state` is the connection's CLOSED
 * five-state set; a disabled device reports `disabled` from its stored
 * `enabled` flag without touching the pool, and an enabled one reports the
 * pooled connection's live state.
 *
 * Answering DOES warm the pool: the row is read through `deps.connect`, the
 * accepted resident-pool design — it resolves an existing connection and, on a
 * miss, builds the (disconnected) one the assembly would have built anyway, so
 * a listed device is also a primed one. The alternative — reporting `offline`
 * for anything not currently pooled — would misreport a device the caller can
 * immediately use.
 */
export interface CherryDeviceView {
  deviceId: string
  displayName: string
  state: DeviceState
  enabled: boolean
  hosts: string[]
  port: number
  /**
   * The addresses the operator has FORGOTTEN (issue #185): not dialed, and not
   * re-learned from the desktop's advertisements until they are remembered.
   * Always present on a view (empty when nothing was ever forgotten) so a
   * caller never has to distinguish "absent" from "none".
   */
  forgottenHosts: string[]
  /**
   * A relay path this plugin will NOT retry (issue #445): `'grant-required'`
   * after the entry refused the upgrade with 401/403. Absent when the relay is
   * not latched (or the record has no relay).
   */
  relayProblem?: 'grant-required'
}

/** The shared `{device, state}` verdict (spec §6: 设备离线). */
export interface CherryDeviceUnavailable {
  error: 'device-unavailable'
  device: string
  state: DeviceState
}

/** An unresolved device name: the candidates the caller must disambiguate. */
export interface CherryAmbiguousDevice {
  error: 'ambiguous-device'
  device: string
  candidates: string[]
}

/**
 * The selector names NO paired device. Its own verdict rather than
 * `ambiguous-device` with an empty candidate list: a miss has no candidate to
 * offer, and the empty-candidates shape asked the caller to disambiguate
 * against nothing — see {@link DeviceResolution}.
 */
export interface CherryDeviceNotFound {
  error: 'not-found'
  device: string
  /** The ids the caller could have meant — a hint, never a guess. */
  known: string[]
}

/**
 * The device archive is unreadable and READ-ONLY, so no device question can be
 * answered at all.
 *
 * Its own verdict rather than `ambiguous-device` with an empty candidate list,
 * and that is the whole point. Ambiguity is an ANSWER — "pick one of these" —
 * and with no candidates it tells the caller to disambiguate against a device
 * set the plugin cannot see, while the real condition (a damaged
 * `devices.json` that only an operator can repair) never surfaces. Every
 * device-dependent tool answers this instead, so one branch on the caller's
 * side covers the whole face.
 */
export interface CherryArchiveQuarantined {
  error: 'archive-quarantined'
  /** The shared recovery instruction ({@link QUARANTINE_RECOVERY}). */
  guidance: string
  /** The archive that cannot be read; still on disk, byte-for-byte. */
  archive: string
  /** The best-effort preservation copy, when one was made. */
  preservedAs?: string
}

/**
 * One selectable agent, projected for a settings-page dropdown (#260).
 *
 * The row is the DROPDOWN's, not the peer's: `name` is what an operator reads,
 * and `agentId` is what gets saved. The peer's item also carries an optional
 * `model { modelId, providerId, name }`; it is deliberately NOT projected —
 * nothing selects a target by model, and shipping it would put a per-agent
 * provider summary on a page that ignores it. A caller that ever needs it adds
 * it to this row, in this one place.
 *
 * `name` is OPTIONAL here although the protocol types it as required: this face
 * projects a `Record<string, unknown>` off the wire, so a row without a usable
 * name is reported as nameless rather than given an invented label. The page
 * falls back to the id.
 */
export interface SubagentTargetAgent {
  agentId: string
  name?: string
  /** The peer's emoji, when it sent one — the same glyph the desktop shows. */
  emoji?: string
}

/** One selectable registered workspace, projected for the same dropdown. */
export interface SubagentTargetWorkspace {
  workspaceId: string
  name?: string
}

/** The two lists {@link SubagentTargetsOutcome} can report a truncation for. */
export type SubagentTargetsListName = 'agents' | 'workspaces'

/**
 * Which of the two walks stopped before the peer ran out, and why.
 *
 * A LIST, because one flag for two walks cannot say which one was cut: an
 * agent list of 1,001 beside three workspaces truncates exactly one of them, and
 * "truncated: true" would leave the page guessing. The reason is stated once —
 * both walks share one bound and one breaker, so they stop for the same reason.
 */
export interface SubagentTargetsTruncation {
  lists: SubagentTargetsListName[]
  reason: CherryTruncationReason
}

/**
 * The settings page's candidate answer (#260): what a device offers as a
 * subagent target.
 *
 * `workspaces` and `systemWorkspace` are present only when the caller named an
 * `agentId` — a workspace belongs to an agent, and answering workspaces for no
 * agent would be answering about nothing. `agents` is present in BOTH cases:
 * the page renders one form, and asking twice for two halves of it would let
 * the halves disagree.
 */
export interface SubagentTargetsListing {
  agents: SubagentTargetAgent[]
  workspaces?: SubagentTargetWorkspace[]
  /**
   * The peer's own `systemWorkspace` flag, passed through verbatim.
   *
   * It says a system workspace EXISTS on this agent, not that selecting it will
   * work: the protocol notes that old catalogs do not imply system support, so a
   * peer may advertise the flag and still refuse `{kind: 'system'}` at
   * `agent.sessions.create`.
   */
  systemWorkspace?: boolean
  truncated?: SubagentTargetsTruncation
}

/** One model a new delegation may name, projected for the picker (#426). */
export interface SubagentModelOption {
  modelId: string
  providerId: string
  name?: string
  providerName?: string
}

/**
 * {@link CherryToolEngine.listModels}'s answer (#426): the picker's candidates,
 * the device verdict that prevented one, or "this desktop cannot choose at all".
 *
 * `unsupported` is a THIRD kind rather than a problem: an old desktop is not a
 * broken request, and the page renders it as a read-only note beside the field.
 */
export type SubagentModelsOutcome =
  | CherryDeviceNotFound
  | CherryAmbiguousDevice
  | CherryArchiveQuarantined
  | CherryDeviceUnavailable
  | { readonly kind: 'unsupported' }
  | { readonly kind: 'models'; readonly models: SubagentModelOption[]; readonly truncated?: boolean }

/**
 * {@link CherryToolEngine.listTargets}'s answer: a candidate listing, or the
 * device verdict that prevented one.
 *
 * The four verdicts are the TOOL face's own members — same discriminants, same
 * fields — so the HTTP face maps them instead of translating a parallel set of
 * codes. They ride IN BAND rather than being thrown: the settings page has to
 * render "candidates are unavailable right now, type the id" for all four, and
 * an exception would make every one of them a 500 on the way out.
 */
export type SubagentTargetsOutcome =
  | CherryDeviceNotFound
  | CherryAmbiguousDevice
  | CherryArchiveQuarantined
  | CherryDeviceUnavailable
  | SubagentTargetsListing

/**
 * Why an aggregate stopped before the peer said it was done.
 *
 * TWO scopes carry these reasons, and the scope — not the reason — decides
 * which end is dropped:
 *
 * The MESSAGE-walk verdicts (`CherryReadSnapshot.truncationReason`,
 * `CherryMessageWalkVerdict.messagesTruncationReason`) are about the message
 * LIST: that walk runs newest-first, so every reason there drops the OLDER end
 * of the history, and the messages returned are taken whole (see
 * {@link CherryReadMessage.incomplete} for the one way a retained message can
 * still be missing its own content).
 *
 * `CherryReadMessage.partsTruncated` reuses the type for a DIFFERENT scope —
 * one message's own part list — where the walk runs OLDEST-part-first, so a
 * stop drops that message's LATER parts and flags the message incomplete.
 * Parts have no byte budget of their own, so only two reasons appear there:
 * `'safety-bound'` (the circuit breaker) and `'deadline'` (a wait answer's
 * budget — see {@link AssemblyDeadline}).
 */
export type CherryTruncationReason =
  /** The caller's `limit` was reached with more items available. */
  | 'limit'
  /** The safety circuit-breaker tripped; the peer still had pages to serve. */
  | 'safety-bound'
  /**
   * A BYTE budget was spent while the walk still had items to project
   * ({@link AGGREGATE_BYTES}).
   *
   * Its own member rather than a reuse of `'limit'`/`'safety-bound'`: neither
   * describes what happened. No caller asked for this, and no peer misbehaved
   * — the aggregate stopped because the CONTENT it had already assembled
   * reached the size this tool is willing to put in one answer, which is a
   * different sentence from both ("you asked for this many" / "the peer still
   * had pages"). A caller told `'limit'` here would look for a `limit` it never
   * passed.
   *
   * The budget is only checked BETWEEN messages, so this drops the OLDER
   * messages like every other reason and never cuts inside one: the newest
   * message is always returned whole.
   *
   * TWO faces emit it, one budget: the terminal/timeout/idle aggregates
   * (`CherryMessageWalkVerdict.messagesTruncationReason`) and `cherry_read`
   * (`CherryReadSnapshot.truncationReason`, issue #29).
   */
  | 'aggregate-bytes'
  /**
   * The ANSWER's own time budget ran out (issue #21).
   *
   * Emitted ONLY by the wait faces' aggregate (terminal / timeout / idle), which
   * runs after — or under — the caller's wait window and must not outlive a
   * bounded tail of it. Nothing was misreported and no bound the caller chose
   * was reached: the assembly simply ran out of time, which is why resuming with
   * the stop-point token (or raising `limit`) is the wrong reading of this word
   * and `cherry_read` is the recovery.
   *
   * `cherry_read` itself never emits it — it has no deadline — but its parts
   * walk may REPORT it on a message the wait faces projected under theirs
   * ({@link CherryReadMessage.partsTruncated}), because the projection is shared.
   */
  | 'deadline'

/** A page-aggregating result: the items plus how completely they were read. */
export interface CherryPage<T> {
  items: T[]
  /** True when the aggregate stopped before the peer ran out. */
  truncated: boolean
  /**
   * Present exactly when `truncated` is true: WHY the walk stopped. A truncated
   * result is never silent — the caller always learns that content was left.
   */
  truncationReason?: CherryTruncationReason
  /**
   * The peer's page position the walk was handed when it stopped. An internal
   * pagination value (the walk resumes its own pages from it, see
   * {@link CherryPage}). It is NOT itself a tool input: the MESSAGE faces wrap
   * it in the `cursor:` / `after:` resume token a caller may hand back
   * ({@link CherryReadSnapshot.messagesResumeCursor}), and the parts face has
   * no cursor-taking argument at all.
   */
  nextCursor?: string
  /**
   * True when the peer served MORE items than this walk asked for and the walk
   * took only part of that page (review P2-2).
   *
   * `limit` is a MAXIMUM on a list method, so an overshooting page is a peer
   * fault — but one this walk absorbs rather than refuses, unlike the
   * stuck/cycling cursors: nothing has been lost yet, and throwing would make
   * the list unreadable, which is the worse failure. What the walk must not do
   * is TRUST that page's position: it sits past items the walk never collected,
   * so a resume from it would skip them, and a terminal overshooting page would
   * otherwise be reported complete while dropping its tail. The walk therefore
   * stops with the caller's own attribution and re-uses the position it SENT for
   * that page — a resume re-reads the page (duplicates, never a gap) — while the
   * message faces prefer the exact `after:<last id>` anchor
   * ({@link messageResumeToken}).
   */
  pageOverflow?: true
}

/** `cherry_events`' structured window verdict (spec §6: cursor-out-of-window). */
export interface CherryCursorOutOfWindow {
  error: 'cursor-out-of-window'
  message: string
  windowStart: AgentCursor | null
}

/** One aggregated part in a `cherry_read` snapshot. */
export interface CherryReadPart {
  partId: string
  kind: string
  revision: string
  /** The fully aggregated text (a `{ref}` part resolved and verified). */
  content: string
  /**
   * Present when this part's text could NOT be read: the peer refused the
   * content read, or it could not be completed. `content` is then empty and
   * this field carries the reason, so a caller can tell "there was no text"
   * from "the text was there but unreadable" — a distinction the rest of the
   * snapshot would otherwise hide. Absent means the text was read.
   *
   * An INTEGRITY failure (the bytes do not match the ref's digest) never
   * degrades to this: it fails the whole read instead, because unverified
   * content must not be presented as a partial success.
   */
  unavailable?: string
  state?: string
  toolName?: string
  toolCallId?: string
  /**
   * The DESCRIPTIVE face of an attachment — a `kind: 'file'` part, or the
   * legacy `kind: 'data'` part the desktop labels `name: 'file'` and whose
   * metadata is JSON in `content.text`: what the file is, never what it holds.
   * `content` stays empty for such a part unless its record carries a key this
   * face does not project — see {@link CherryToolEngine.#attachmentFace}.
   */
  name?: string
  mediaType?: string
  byteLength?: string
  /**
   * The IMAGE ITSELF, once `includeImages` fetched the peer's bytes, verified
   * their digest and committed them to the host's attachment store. Present
   * only for an eligible `kind: 'file'` image part; every other attachment keeps
   * the metadata-only face above. {@link #readRender} emits the matching image
   * block beside the snapshot.
   */
  image?: ToolImageAttachment
  /**
   * Why this attachment's IMAGE was not read even though `includeImages` asked
   * for it. `'cap'` means the per-call image count or byte budget (or the
   * deployment's own image limits) had no room left, or an unlabelled part
   * could not be probed within the per-call probe budget — it may hold a
   * picture, so it is named rather than dropped silently. The part keeps its
   * metadata; the loss is per part, never a failed read.
   */
  imagesOmitted?: 'cap'
}

/**
 * The peer's verdict on a FAILED message, narrowed to what a caller can act on.
 *
 * The wire carries more (`failure.failure.source`, `context.responseBody`, the
 * provider's status code); none of it is projected. `cherry_read` is a text
 * channel for the conversation, and the provider's raw error body is neither
 * conversation nor the caller's business — the peer already classified the
 * cause into `reasonCode`, which is the actionable half.
 */
export interface CherryReadFailure {
  /**
   * The peer's classification (`provider_unavailable`, `rate_limit`,
   * `context_length`, … — the protocol's versioned vocabulary).
   *
   * Relayed as a SHAPE-checked string rather than matched against a closed
   * enum: the vocabulary belongs to the peer and grows with it, and relabelling
   * a new code `'unknown'` would hide a real cause behind a value that means
   * "the peer could not classify". Absent or unusable values become
   * `'unknown'`, which is exactly what the contract uses for that case.
   */
  reasonCode: string
  /** Whether the peer judged a retry of the same work worthwhile. */
  retryable: boolean
  /**
   * The peer's one-line explanation, bounded by the diagnostics error cap
   * (200 characters) with a `…[truncated]` marker when it was cut.
   */
  message: string
}

/** `provider_unavailable`-shaped: lowercase words separated by underscores. */
const REASON_CODE_SHAPE = /^[a-z][a-z0-9_]{1,63}$/

/**
 * Projects the wire's `failure` object (present on `status: 'error'` messages)
 * into {@link CherryReadFailure}, or `undefined` when there is none.
 *
 * Deliberately tolerant of a malformed payload: a peer that sends
 * `failure: { retryable: false }` with no nested record still yields a usable
 * verdict (`reasonCode: 'unknown'`, empty message) instead of failing the whole
 * read — the message's TEXT is already in hand, and losing it over a metadata
 * field would trade the content for the annotation. A degenerate object
 * (`{}`, `[]`) projects the same way: the peer DID attach a verdict, just an
 * empty one, and saying so is more honest than reporting "no verdict". Only an
 * ABSENT or non-object `failure` yields `undefined`.
 */
export function projectMessageFailure(raw: Record<string, unknown>): CherryReadFailure | undefined {
  const failure = raw['failure']
  if (typeof failure !== 'object' || failure === null) return undefined
  const record = failure as Record<string, unknown>
  const nested = record['failure']
  const detail = typeof nested === 'object' && nested !== null ? (nested as Record<string, unknown>) : {}
  const rawReason = detail['reasonCode']
  const reasonCode =
    typeof rawReason === 'string' && REASON_CODE_SHAPE.test(rawReason) ? rawReason : 'unknown'
  const rawMessage = record['message']
  return {
    reasonCode,
    retryable: record['retryable'] === true,
    message: truncateErrorMessage(typeof rawMessage === 'string' ? rawMessage : ''),
  }
}

/** One message in a `cherry_read` snapshot. */
export interface CherryReadMessage {
  messageId: string
  revision: string
  role: string
  status: string
  /**
   * Present exactly when the peer sent a `failure` for this message (in
   * practice: `status: 'error'`). A successful message never carries it, so a
   * caller can test for the key rather than compare `status` strings.
   */
  failure?: CherryReadFailure
  parts: CherryReadPart[]
  /**
   * Present only when this message's parts could NOT all be read: the safety
   * circuit-breaker stopped the walk (`'safety-bound'`) or a WAIT ANSWER's own
   * time budget did (`'deadline'` — see {@link AssemblyDeadline}). Parts have no
   * byte budget, so those are the only two reasons here. The walk runs
   * OLDEST-part-first, so what it drops is this message's LATER parts. Absent
   * means the part list is complete.
   */
  partsTruncated?: CherryTruncationReason
  /**
   * Where the parts walk stopped — a STOP-POINT MARKER, not an input.
   *
   * `parts.list` has no cursor parameter on this tool, so the value cannot be
   * handed back to read the rest; it is the peer's page position the parts walk
   * was handed when it stopped (the end of the last page it touched). Its
   * presence says those LATER parts are still unread (the message is also
   * flagged `incomplete`). It is a marker, not a way in: no caller input can
   * raise the parts circuit-breaker that cut this walk (it is an engine option,
   * and the part walk is otherwise unbounded), so a caller cannot ask "give me
   * the rest of THIS message" — the readable face of the loss is `incomplete`
   * plus this stop point. Present exactly when `partsTruncated` is.
   */
  partsResumeCursor?: string
  /**
   * Present (`true`) when any part of this message could not be fully read.
   *
   * Two triggers, because a caller asking "is this message whole?" does not
   * care WHICH layer lost the content: any part carrying `unavailable` (its
   * text was refused or could not be completed — see
   * {@link CherryReadPart.unavailable}), or `partsTruncated` being present (the
   * parts walk circuit-broke, so the part list ITSELF is short). Without this
   * flag a damaged message is indistinguishable from a complete one at the
   * message level: the healthy parts render, `content` is just empty on the one
   * that failed, and only a caller who walks every part learns otherwise.
   *
   * The message walk plays no part in this: a message truncated OUT of the walk
   * is absent entirely, never marked. Cross-reference
   * {@link CherryTruncationReason} for which end the walk drops.
   */
  incomplete?: true
  /** How many of this message's parts carry an `unavailable` reason. */
  unavailableParts?: number
}

/** The two-level `cherry_read` snapshot. */
export interface CherryReadSnapshot {
  session: Record<string, unknown>
  /** NEWEST-first: `messages[0]` is the most recent message in the session. */
  messages: CherryReadMessage[]
  truncated: boolean
  /**
   * The MESSAGE-walk truncation reason, when `truncated` is true.
   *
   * Every reason means the OLDER messages were dropped: the walk is
   * newest-first and each message is projected whole before the walk decides
   * whether to go on. A returned message is never cut inside its parts — if its
   * own content could not be fully read, IT says so
   * ({@link CherryReadMessage.incomplete}), not this field.
   *
   * This walk is bounded by the caller's `limit` AND by an output budget
   * ({@link AGGREGATE_BYTES}, the terminal faces' budget): the two arms have
   * different remedies, which is why they are different reasons.
   */
  truncationReason?: CherryTruncationReason
  /**
   * Where the message walk stopped — and the token `cherry_read` ACCEPTS back as
   * its own `messagesResumeCursor` argument (issue #26): a round trip, not a
   * marker with nowhere to go.
   *
   * TWO FORMS, both self-describing because the peer's cursor format is never
   * parsed by this bridge (the desktop's is an opaque keyset token, a peer's may
   * be a numeric offset, and a malformed one is SILENTLY swallowed there):
   *
   *  - `cursor:<peer position>` — the walk consumed its whole collected window,
   *    so the peer's page position is exactly where the unread history begins.
   *    Handing it back starts the next walk's FIRST request from it.
   *  - `after:<messageId>` — the walk stopped INSIDE its collected window (a
   *    byte stop), so the page position sits past messages the walk had already
   *    collected and would skip them; `AgentMessage` carries no `createdAt`, so
   *    no peer cursor can be synthesised for that boundary either. The anchor
   *    is the last message RETURNED, and "strictly older than it" is the honest
   *    stop. The resume read therefore starts cursorless, scans from the newest
   *    end to the anchor, and returns what follows it.
   *
   * Present exactly when `truncated` is true and a stop point can be named
   * honestly; because the walk runs newest-first, it marks OLDER messages as
   * still unread — the only direction a truncation leaves behind.
   *
   * IT IS ABSENT IN TWO OPPOSITE CASES, and `truncated` is what tells them
   * apart: a COMPLETE walk (`truncated: false` — nothing older left), and a
   * TRUNCATED walk whose stop point could not be named (`truncated: true` plus
   * `truncationReason` — older messages still unread). The absence therefore
   * never means "nothing older left" on its own. WHICH stops can be named is
   * decided in ONE place ({@link messageResumeToken}); the refusal cases are not
   * restated here.
   *
   * WHAT REACHES THE UNREAD MESSAGES DEPENDS ON THE REASON. A `'limit'` stop was
   * the caller's own ceiling: raise `limit`, or resume with this token to walk
   * onward in another answer. An `'aggregate-bytes'` stop was the OUTPUT budget,
   * which raising `limit` does not move — a larger `limit` pays for more round
   * trips and still stops at the same byte budget. The RESUME TOKEN is how those
   * messages are reached. From the resume point `limit` bounds how many messages
   * ONE answer carries, so a long history is walked in successive answers, each
   * carrying the next stop point.
   *
   * WITH NO TOKEN NAMED, the reason is all the caller has: a `'limit'` stop is
   * still reachable by widening `limit`; a `'safety-bound'` stop is the internal
   * circuit breaker, which no wider `limit` moves; and an `'aggregate-bytes'`
   * stop has no remedy in that answer at all — the budget, not the ceiling, is
   * what stopped it. The loss is stated rather than repaired.
   */
  messagesResumeCursor?: string
  /**
   * How many user turns the session contains (protocol 0.14.0), taken from the
   * FIRST page of `agent.messages.list`; absent when the peer did not send a
   * non-negative safe integer.
   */
  userTurnCount?: number
}

/**
 * The MESSAGE-walk verdict a terminal/timeout/idle aggregate carries.
 *
 * These three results ride the SAME `#readTerminalMessages` walk `cherry_read`
 * does, but unlike `cherry_read` they cannot simply hand back a page: their
 * `text` is the ANSWER (the run's reply, or the partial content so far), so a
 * walk that stopped early is a correctness problem rather than a listing
 * detail. The fields are MESSAGE-scoped (`messagesTruncated`, not `truncated`)
 * because the result already carries an EVENT cursor under `cursor`, and a
 * bare `truncated` would read as a verdict on the whole result.
 *
 * The flag never changes the STATUS: a truncated terminal aggregate is still
 * `completed`. Surfacing is the contract — the caller learns that the text may
 * be partial and that older history is still unread, and decides what to do
 * about it.
 */
export interface CherryMessageWalkVerdict {
  /**
   * Present and true exactly when the message walk stopped before the peer's end.
   *
   * The stop is always at the OLD end: the walk is newest-first, so what is
   * missing is history BEHIND the returned messages, never content taken from
   * one of them. A returned message whose own parts could not be fully read is
   * content-incomplete and says so itself
   * ({@link CherryReadMessage.incomplete}) — that is a different verdict, and
   * `messagesTruncated` does not stand in for it.
   */
  messagesTruncated?: boolean
  /** Why it stopped, present exactly when `messagesTruncated` is true. */
  messagesTruncationReason?: CherryTruncationReason
  /**
   * Where the walk stopped — in the SAME token vocabulary `cherry_read` emits
   * and accepts as `messagesResumeCursor` (issue #26), from the same helper
   * ({@link messageResumeToken}), so a caller that stops on a terminal
   * aggregate resumes the older history with `cherry_read` instead of
   * re-waiting and hoping.
   *
   * `cursor:<peer position>` when the whole collected window was returned;
   * `after:<last returned message id>` when the byte stop happened INSIDE that
   * window, because the peer's position sits past messages this walk trimmed
   * and `AgentMessage` carries no `createdAt` to synthesise a closer one.
   *
   * IT IS ABSENT IN TWO OPPOSITE CASES, and `messagesTruncated` is what tells
   * them apart: a COMPLETE walk (`messagesTruncated` absent or false — nothing
   * older left), and a TRUNCATED walk whose stop point could not be named
   * (`messagesTruncated: true` plus `messagesTruncationReason` — older history
   * still unread). The absence never means "nothing older left" on its own.
   * WHICH stops can be named is decided in ONE place
   * ({@link messageResumeToken}) and is the same rule as
   * {@link CherryReadSnapshot.messagesResumeCursor}. THE REMEDY IS NOT THE SAME
   * ON THIS FACE: a `'limit'` stop here is the walk's own fixed message
   * allowance — these tools take no `limit` argument — so the way further is
   * `cherry_read`, which also carries no deadline.
   */
  messagesResumeCursor?: string
}

// ---------------------------------------------------------------------------
// Interactive-face contracts (Task 9)
// ---------------------------------------------------------------------------

/**
 * `cherry_send`/`cherry_wait`'s result status.
 *
 * The FOUR terminal execution states (`completed`/`failed`/`cancelled`/
 * `interrupted`) are the waiter predicate's whole vocabulary — the protocol's
 * closed terminal set. The other three are the waiter's OWN verdicts:
 *
 *  - `awaiting-interaction` — the SOFT terminal: an unanswered interaction
 *    arrived, so the run is still alive but cannot progress without the caller.
 *  - `timeout` — the window elapsed. NOT a failure (spec §6): the caller gets
 *    what arrived plus a stop-point cursor marking where the unread history
 *    begins.
 *  - `idle` — `cherry_wait` on a session with no in-flight execution: the
 *    current snapshot, returned at once (no error, no waiting).
 *  - `subscription-lost` — the run's event stream went away mid-wait and could
 *    not be rebuilt. The run's outcome is UNKNOWABLE from here, which is a
 *    different statement from `timeout` ("nothing settled inside the window")
 *    and must not borrow its name: a caller that saw `timeout` would re-wait,
 *    while this one has to fix the subscription (or read the run back by id)
 *    first.
 *
 * NOTE the deliberate omission: a COMMAND RECEIPT's `interrupted` (the command
 * outcome is undecided) is a DIFFERENT dimension and never appears here.
 */
export type CherryRunStatus =
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'interrupted'
  | 'awaiting-interaction'
  | 'timeout'
  | 'idle'
  | 'subscription-lost'

/** The four terminal execution statuses the waiter predicate covers. */
const TERMINAL_EXECUTION_STATUSES = ['completed', 'failed', 'cancelled', 'interrupted'] as const

/** The `cherry_create` result: the receipt plus the two-step read-back. */
export interface CherryCreateResult {
  sessionId: string
  device: string
  /** Read back through `agent.sessions.get` — never taken from the receipt. */
  workspaceId?: string
  workspaceKind?: string
  session?: Record<string, unknown>
}

// ---------------------------------------------------------------------------
// Protocol constants (values come from the peer's hello, never hardcoded here)
// ---------------------------------------------------------------------------

/** The protocol's single-page hard cap, used only as the pre-hello ceiling. */
const PAGE_ITEMS_FALLBACK = 100
/**
 * The page this bridge asks for when the peer's hello advertised
 * `agentMessageSummariesVersion: 1` (issue #105).
 *
 * WHY IT IS NOT {@link LIST_PAGE_CLAMP} (16): that clamp is metadata-BLIND. It
 * exists because `AgentMessage` carries `partIds` — up to 4,096 entries of
 * schema-capped ids each — so a count-only peer can answer a page the 65,536-byte
 * record cannot hold and the transport kills the connection (`defaults.ts`).
 * What `partsMode: 'paged'` returns is `AgentMessageSummary`: identity,
 * revision, role, status and optional usage/model/failure, and NO `partIds`.
 *
 * WHY THE PAGE BOUND IS THE PEER'S, NOT OURS: the ONLY verified advertiser of
 * the capability (desktop 2.1.8) budgets the ACCUMULATED page — `pageOf`
 * prefix-truncates at `PAGE_ITEM_BYTES` = 62,279 bytes and `queryPage` re-asks
 * at a halved limit, so its reply records stay under `recordBytes` = 65,536
 * whatever our `limit` says, answering with a SHORT page + `nextCursor` (the
 * shape our walk already tolerates) instead of a killed link. The single-item
 * `RESOURCE_EXHAUSTED {ITEM_TOO_LARGE, retryable: false}` refusal is the
 * exception arm, and a schema-valid summary row cannot reach it: measured
 * against the 0.7.0 schema, the worst row (ids at 256 units, `model` fields at
 * 2,048 chars each, 32 `costs` entries, `failure` refined to ≤4,096 bytes) is
 * ≈37 KB — under the 62,279 budget, so the refusal exists for full
 * `partIds`-bearing rows, not summaries.
 *
 * 100 is the protocol's own `pageItems` cap, i.e. the ceiling a walk can use at
 * all: `#aggregate` still intersects this with the peer's NEGOTIATED
 * `pageItems`, so a peer advertising less keeps its size. Residual exposure —
 * a hypothetical peer advertising the capability WITHOUT a page budget —
 * contains no verified desktop (≤2.1.7 never advertises and keeps the clamp),
 * the same "pragmatic, not provable" class `defaults.ts` already scopes.
 *
 * The PARTS walk keeps {@link PARTS_LIST_PAGE_CLAMP} unconditionally: nothing
 * in protocol 0.7.0 proves `agent.parts.list` is byte-aware, and a part is the
 * fattest item there is.
 */
const MESSAGE_SUMMARIES_PAGE_ITEMS = PAGE_ITEMS_FALLBACK
/** The largest MESSAGE aggregate a caller may ask for; the per-page clamp still applies. */
const MAX_AGGREGATE_LIMIT = 1000

/**
 * How many models the settings page's picker asks for (#426).
 *
 * A dropdown shows a shortlist; asking for the whole catalogue would page a
 * list a human cannot scan, and the page still offers manual entry for the rest.
 * Deliberately NOT `MAX_AGGREGATE_LIMIT`: the picker's bound is about what fits
 * on a screen, not about the protocol's ceiling.
 */
const SUBAGENT_MODEL_PICKER_PAGE = 100
/**
 * The aggregate `limit` bound as TEXT, for the five parameter descriptions.
 *
 * The host's enforced parameter-schema subset has no `minimum`/`maximum` (issue
 * #219), so the numbers a caller needs live in the description — the part a
 * model actually reads — while {@link aggregateLimit} is what enforces them: it
 * CLAMPS, which is why the sentence says clamped rather than refused. ONE
 * sentence for all five faces so the bounds cannot drift apart.
 */
const AGGREGATE_LIMIT_BOUNDS =
  `(default ${PAGE_ITEMS_FALLBACK}, min 1, max ${MAX_AGGREGATE_LIMIT}; ` +
  'values outside that range are clamped)'
/**
 * MESSAGE CEILING for the terminal/timeout/idle aggregate (issue #3).
 *
 * These three results are answers to a WAIT, not listings: the caller asked
 * "what did my run produce?" and the walk exists to find the run's own
 * messages. Reading the session's whole history to answer that was the field
 * defect — a 459-message session meant 29+ `agent.messages.list` pages plus
 * every part of every message, i.e. 118-124 s of round trips AFTER the
 * deadline had already elapsed.
 *
 * 20 is not a guess about how much history a caller might like: one run
 * persists a user message and an assistant message (a pair), and the peer's
 * `listSessionMessages` walks NEWEST-FIRST, so the walk reaches the run's own
 * messages FIRST. Ten runs' worth of slack is therefore already an order of
 * magnitude more than the walk needs to see the current one.
 *
 * Truncation is SURFACED (`messagesTruncated` + reason + stop-point token),
 * never silent: a caller that really wants the deeper history re-waits, or
 * hands the stop-point token to `cherry_read` as `messagesResumeCursor` and
 * keeps walking the older history with that tool's own `limit`.
 */
const TERMINAL_AGGREGATE_MESSAGES = 20
/**
 * BYTE BUDGET for a MESSAGE aggregate, applied to the PROJECTED messages (each
 * one after `#projectMessage`, measured with `JSON.stringify`'s length as a
 * cheap approximation of its wire cost). Shared by the terminal/timeout/idle
 * aggregates and by `cherry_read` — one budget, one vocabulary (issue #29).
 *
 * The message ceiling alone does not bound the RESULT: one message can carry
 * hundreds of parts, each an externalized `{ref}` resolved through a separate
 * `agent.content.read`. The field report's aggregate was 13 MB across 459
 * messages, and a result that size does not survive the MCP boundary at all
 * ("value is not lossless JSON") — the caller loses the verdict along with the
 * content. 256 KiB is a deliberate fraction of a tool result: enough for a
 * long reply plus its reasoning, small enough to stay well inside the limit.
 *
 * WHY `cherry_read` REUSES IT RATHER THAN GETTING ITS OWN (issue #29). The
 * read face is a batch history tool, so a LARGER budget would read more per
 * call — but the constraint that failed in the field is the MCP output
 * boundary, and it does not care which tool produced the oversized answer: a
 * `cherry_read(limit: 1000)` over a fat session produced tens of megabytes
 * after paying for every round trip first. A SECOND value would also mean two
 * answers to "how big may one aggregate be?", drifting apart silently, on two
 * faces that already share the reason vocabulary. What differs between them is
 * the MESSAGE CEILING, not the byte cost of one message. The read face's own
 * way to ask for more is the RESUME TOKEN: each stop is surfaced with one, and
 * handing it back walks the older history from there at the same budget.
 *
 * THE NEWEST MESSAGE IS ALWAYS WHOLE. The budget is checked only AFTER a
 * message's projection completes, and the first message is always taken before
 * any check runs — it is the run's own reply, and on `cherry_read` it is the
 * one message a caller asking "what is the latest?" cannot do without.
 */
const AGGREGATE_BYTES = 262_144
/**
 * What a caller whose terminal aggregate could not be assembled should do.
 *
 * The assembly failure is a CONTENT problem (an unverifiable `{ref}`, a part
 * walk the peer would not terminate, a message list that moved under us), not
 * a verdict on the run: the run's status is already known and is still true.
 * Saying so — and naming the route that rebuilds the content without a wait —
 * is what keeps the caller from re-running a command whose outcome is settled.
 */
const AGGREGATE_FAILED_GUIDANCE =
  'content assembly failed; the run verdict stands — use cherry_read to fetch the messages'
/** One `agent.content.read` slice is capped at the protocol's `remoteLimits.contentBytes`. */
const CONTENT_READ_MAX_BYTES = 24 * 1024
/**
 * CIRCUIT-BREAKER for the parts walk (a local policy bound, NOT a protocol
 * limit — the protocol caps nothing at 1000 parts). A message's parts are read
 * to COMPLETION, so this exists only to stop a peer that never terminates its
 * pagination. Tripping it is SURFACED (`partsTruncated` + `partsResumeCursor`),
 * never silent, so a caller can always tell a complete part list from a
 * circuit-broken one. Injectable for tests.
 */
const DEFAULT_PARTS_SAFETY_BOUND = 10_000
/**
 * PAGE-COUNT BACKSTOP for every aggregate walk, alongside the item ceiling.
 *
 * The item ceiling alone cannot stop a peer that answers `items: []` with a
 * non-null `nextCursor`: the item count never grows, so a bound expressed only
 * in items is never reached. Runs of empty pages are a peer fault handled
 * directly ({@link MAX_CONSECUTIVE_EMPTY_PAGES}); this is the backstop against
 * every other non-terminating shape, and a walk that hits it FAILS rather than
 * returning a partial (or empty) result as though it were complete.
 */
const MAX_AGGREGATE_PAGES = 10_000
/**
 * How a message-walk resume INPUT is expressed after parsing (issue #26): the
 * caller's `messagesResumeCursor` token, understood and judged HERE.
 *
 * The two forms exist because a message walk can stop in two different places,
 * and only one of them has a peer position to name:
 *
 *  - `cursor` — the whole collected window was consumed, so the peer's own page
 *    position is exactly where the unread history begins. The walk's FIRST
 *    request already carries it.
 *  - `anchor` — the stop happened INSIDE the collected window (an
 *    `aggregate-bytes` stop that trimmed messages the walk had already
 *    collected). The peer's page position sits PAST them and would skip them,
 *    and `AgentMessage` carries no `createdAt`, so no peer cursor can be
 *    synthesised for the in-window boundary. The token is therefore a MESSAGE
 *    ID: "strictly older than this one". The walk starts cursorless — there is
 *    no protocol way to ask the peer "begin after message X" — and scans from
 *    the newest end until it finds the anchor.
 */
type MessageResume =
  | { kind: 'cursor'; cursor: string }
  | { kind: 'anchor'; messageId: string }

/**
 * The same two forms, plus how a walk RECOGNISES its anchor: `idOf` reads an
 * item's message id. Only a message walk can resume from an anchor, so only the
 * message faces pass it.
 */
type AggregateResume<T> =
  | { kind: 'cursor'; cursor: string }
  | { kind: 'anchor'; messageId: string; idOf: (item: T) => string | undefined }

/**
 * Everything one page-walk call configures, in ONE bag: the caller's ceiling and
 * the three optional dimensions a walk can carry (a tighter safety bound, a
 * different per-page clamp, a resume point) plus the ANSWER's deadline
 * (issue #21).
 *
 * A bag rather than six positional parameters because the optional ones sit at
 * different ends of the list: an `#aggregate` call that wants only the deadline
 * would otherwise spell out three `undefined`s between what it sets and what it
 * means, and the next optional dimension would make that worse.
 */
interface AggregateWalk<T> {
  /** The caller's ceiling on COLLECTED items (`Infinity` for "no caller bound"). */
  limit: number
  /** Internal circuit breaker; defaults to {@link MAX_AGGREGATE_LIMIT}. */
  safetyBound?: number
  /** Byte-safe page request; defaults to {@link LIST_PAGE_CLAMP}. */
  maxPerPage?: number
  /** Where the walk BEGINS (issue #26). */
  resume?: AggregateResume<T>
  /** The answer's own time budget (issue #21) — see `AssemblyDeadline`. */
  deadline?: AssemblyDeadline
}

/**
 * The `agent.messages.list` request for ONE message walk, and the page size to
 * ask for — the ONE place the paged-summaries dialect is decided (issue #105).
 *
 * THE INVARIANT: `partsMode` is sent ONLY to a peer whose own hello advertised
 * `agentMessageSummariesVersion: 1`. 0.5.0's params schema — what every desktop
 * through 2.1.7 ships — is a STRICT object with no such key, so sending it
 * there is a protocol violation, not a wasted field. Both message-walk faces
 * (`cherry_read` and the terminal/timeout/idle aggregate) come through HERE for
 * the same reason the resume token has one helper: two call sites spelling the
 * dialect would eventually disagree about which peer may hear it.
 *
 * With the capability, the page size is {@link MESSAGE_SUMMARIES_PAGE_ITEMS} —
 * summary rows are metadata, so the byte-safe clamp no longer bounds anything
 * they can carry. Without it, the clamp stays exactly as it was: the
 * count-paged peer still returns `partIds`-bearing rows.
 */
function messageListRequest(connection: DeviceConnection): {
  params: Record<string, unknown>
  maxPerPage: number
} {
  if (connection.limits.messageSummaries === 1) {
    return { params: { partsMode: 'paged' }, maxPerPage: MESSAGE_SUMMARIES_PAGE_ITEMS }
  }
  return { params: {}, maxPerPage: LIST_PAGE_CLAMP }
}

/** Token prefix for a peer page position; the one `#aggregate` can send back. */
const RESUME_CURSOR_PREFIX = 'cursor:'
/** Token prefix for "strictly older than this message id". */
const RESUME_ANCHOR_PREFIX = 'after:'
/**
 * PAGE-COUNT BOUND on the scan an `after:` token performs (issue #26).
 *
 * Derivation. An anchor is only ever emitted for a message this bridge
 * RETURNED, and the largest message walk here collects at most
 * {@link MAX_AGGREGATE_LIMIT} messages, so an anchor is at most 1000 messages
 * deep AT THE MOMENT IT IS EMITTED. The scan asks for a FULL page
 * ({@link LIST_PAGE_CLAMP} items against any peer whose negotiated `pageItems`
 * is at or above it), so reaching that depth costs at most 1000 / 16 = 63
 * pages. A peer negotiating BELOW the clamp pages smaller and needs more — the
 * floor is the clamp for every desktop build we support, and the clamp is also
 * what our byte-safe page budget asks for.
 *
 * The slack between 63 and 500 covers two things that GROW the distance: every
 * message appended since the token was emitted adds one item of scan distance
 * (the scan starts at the newest end, so a busy session pushes the anchor
 * further away, not closer), and a pinned-list walk legally serves empty pages
 * that advance the cursor without advancing position. A scan that has still not
 * met its anchor after 500 pages is a session this tool should not chase, and it
 * fails LOUDLY rather than truncating a walk that never really started.
 */
const MAX_ANCHOR_SCAN_PAGES = 500
/** The device id separator inside every engine cache key (neither id may hold NUL). */
const CACHE_KEY_SEPARATOR = '\u0000'
/**
 * CAP on each engine cache, PER DEVICE (v0.1.3 UltraReview P3-1).
 *
 * The three session caches ({@link CherryToolEngine.#revisionCache},
 * `#executionCache`, `#interactionCache`) are keyed by device + session (+
 * interaction), and before this bound they were cleared ONLY on
 * `cherry_unpair`: a long-lived process accumulated one entry per session and
 * per interaction card it had ever seen, for every device it ever talked to,
 * with nothing to release it. 256 is chosen as "far above any live working
 * set, far below anything that matters in memory":
 *
 *  - a single device's realistic working set is a handful of sessions and a few
 *    cards — the MCP caller drives one session at a time in practice;
 *  - 256 entries of short strings is tens of kilobytes per cache per device, so
 *    even a fleet of devices keeps the maps trivial;
 *  - eviction is CHEAP because every value is DERIVED state the desktop still
 *    holds authoritatively (`agent.sessions.get`, `agent.interactions.list`).
 *    An evicted entry costs one round trip on next use — the same cost a cold
 *    process pays — and can never cost CORRECTNESS: eviction removes the
 *    snapshot, so the next use re-queries instead of trusting it.
 *
 * The bound is per DEVICE rather than global so one busy desktop cannot evict
 * a quiet one's snapshots: the caches describe pairings, and a device's
 * snapshots are useless to every other device.
 *
 * INJECTABLE for tests (`cacheEntriesPerDevice`), because the production value
 * needs 257 live sessions before it evicts and a loopback test should not.
 */
const CACHE_ENTRIES_PER_DEVICE = 256
/**
 * CAP on ONE cached parts page, in bytes (issue #15) — measured the same cheap
 * way {@link AGGREGATE_BYTES} measures a message, with
 * `JSON.stringify(page.items).length`, i.e. the same wire-cost proxy.
 *
 * What an entry holds is a message's part RECORDS: ids, kinds, and either an
 * inline text body (up to the peer's 4,096-character `INLINE_TEXT_LIMIT` per
 * part) or a `{ref}` — never the resolved text, which is re-fetched and
 * re-verified on every read. That is the whole point of caching the list result
 * rather than the projection.
 *
 * Note what this does NOT bound: an entry is the AGGREGATED page, i.e. EVERY
 * part record of one message, and {@link DEFAULT_PARTS_SAFETY_BOUND} lets a
 * parts walk collect up to 10,000 of them. Ten thousand inline bodies at 4,096
 * characters is ~40 MB, far ABOVE this cap — so the bound is not decorative.
 * It bites on exactly the message a cache can least afford to hold: one whose
 * records alone would evict everything else for nothing (the `{ref}` byte
 * payload is not what is being cached). That it rarely bites for ordinary
 * history is an expectation, not a measurement.
 *
 * It stays as the guard it is: the protocol bounds neither a part's inline text
 * nor a message's part count, so an entry that did outgrow the device budget on
 * its own would evict every other message — a cache that thrashes on the one
 * entry it cannot afford to lose. An over-cap entry is simply walked FRESH on
 * every read: correct, and the same cost a cold process pays.
 *
 * INJECTABLE for tests (`messageCacheEntryBytes`), because no loopback fixture
 * should have to allocate a megabyte to prove the bound.
 */
const MESSAGE_CACHE_ENTRY_BYTES = 1_048_576
/**
 * BYTE BUDGET for ONE DEVICE's parts-page cache, across every session that
 * device served (issue #15).
 *
 * Derivation: it equals {@link MAX_EXTERNALIZED_BYTES}, the 32 MiB the official
 * client and this bridge already accept as the ceiling for a single `{ref}` —
 * the largest piece of content the read path will ever assemble. An entry is
 * the AGGREGATED part-record list (inline text included, `{ref}` payload
 * excluded), so this is far more headroom than ordinary history needs; it is
 * chosen to be a bound that never forces churn on ordinary traffic, not a
 * memory claim of its own.
 *
 * PER DEVICE, not global, for the same reason the session caches are: the
 * cached lists describe one peer, and a busy desktop must not evict a quiet
 * one's.
 *
 * Eviction is FIFO (`Map` insertion order, oldest first) — the policy
 * {@link CherryToolEngine.#remember} documents, and for the same reason: an
 * evicted entry costs one re-walk from a peer that still holds the message
 * authoritatively, never a wrong answer.
 *
 * INJECTABLE for tests (`messageCacheBytesPerDevice`), because a test cannot
 * drive 32 MiB honestly.
 */
const MESSAGE_CACHE_BYTES_PER_DEVICE = 33_554_432

/**
 * One command the engine issued under a CALLER-SUPPLIED `commandId`, kept so a
 * retry can replay it by receipt (issues #115, #118).
 *
 * The three fields answer the three questions a retry raises:
 *
 *  - `method` — is this id being replayed by the tool that minted it? An id
 *    remembered for a send says nothing about a respond retry, and the reverse;
 *  - `fingerprint` — did the caller ask for the SAME command? The caller-owned
 *    arguments only, compared with {@link sameCommandValue}; the DERIVED body
 *    fields are deliberately excluded, because they are exactly what moved;
 *  - `body` — what the peer's ledger recorded, reproduced verbatim.
 */
interface RememberedCommand {
  method: string
  fingerprint: unknown
  body: Record<string, unknown>
  /**
   * `cherry_send` with attachments only (#311): the LOCAL inputs and the echo
   * a same-id retry reuses. The wire body carries uploadIds, which a retry
   * cannot reproduce by uploading again, so the tool must skip the upload and
   * replay the remembered body's ids — this is what lets the retry compare the
   * caller's paths instead of ids it has not minted yet.
   */
  send?: {
    requests: readonly SendAttachmentRequest[]
    echo: readonly SendAttachmentEcho[]
  }
}

/** Whether two `attachments[]` arguments name the same local files, verbatim. */
function sameSendAttachmentRequests(
  a: readonly SendAttachmentRequest[],
  b: readonly SendAttachmentRequest[],
): boolean {
  if (a.length !== b.length) return false
  return a.every(
    (item, index) =>
      item.path === b[index]!.path &&
      item.filename === b[index]!.filename &&
      item.mediaType === b[index]!.mediaType,
  )
}

/**
 * How many command bodies the engine remembers PER DEVICE, keyed by the
 * CALLER-SUPPLIED `commandId` (issues #115, #118).
 *
 * Why a memory exists at all: a command's recovery path is RECEIPT. A reply
 * lost on the wire is answered by re-sending the ORIGINAL body under the
 * original id, and the desktop's ledger replays the recorded outcome. That
 * promise was impossible for `cherry_send`, whose body carries a DERIVED field
 * (`expectedIdleRevision`) that moves with every successful send: the retry
 * quoted a fresh baseline, the body differed from the recorded one, and the peer
 * answered IDEMPOTENCY_CONFLICT — on the one path where the caller cannot tell
 * what already landed. So the engine remembers the EXACT body it emitted, per
 * (device, caller id, method), and a same-id retry replays it verbatim. The
 * same defect had a harder shape in `cherry_respond` / `cherry_cancel` (issue
 * #118): their DERIVED fields were re-derived, and the retry usually met a
 * pre-check (`unknown-interaction`, `no-active-execution`) before the body was
 * ever compared — the memory is consulted before those, which is why it holds
 * the whole issued body rather than a way to rebuild one.
 *
 * What an entry holds is one short body: a session id, the caller's text (at
 * most the protocol's 32,768 characters, pre-validated before it is ever
 * stored), one revision string — or, for respond/cancel, the interaction's
 * staleness triple / the execution to abort, plus the caller-owned arguments
 * the fingerprint compares. 128 is "more than any live retry window needs,
 * small enough to be trivial": a caller retries a handful of command ids around
 * a lost reply, and each is recoverable while it stays in this FIFO.
 * Eviction costs a REQUEST, never correctness — an evicted id has NO entry, so
 * a same-id retry re-derives a fresh baseline. For a SEND the re-derived body
 * reaches the peer, which refuses the differing body exactly as it would
 * without this memory; for a RESPOND or CANCEL the retry usually dies earlier,
 * at the LOCAL pre-checks (`unknown-interaction`, `no-active-execution`,
 * `execution-mismatch`) — the pre-fix failure mode, which names real state.
 *
 * PER DEVICE, like every engine cache: the id is the caller's, but the peer
 * that settled it is not, and a second desktop must never be sent a body minted
 * against the first.
 *
 * INJECTABLE for tests (`commandBodyEntriesPerDevice`), because the production
 * value needs 129 live command ids before it evicts.
 */
const COMMAND_BODY_ENTRIES_PER_DEVICE = 128

/**
 * The three command methods whose bodies the engine remembers (see
 * {@link COMMAND_BODY_ENTRIES_PER_DEVICE}).
 *
 * Named once, because they are used twice each by design: as the remembered
 * entry's `method`, and as the method the entry is compared against on lookup.
 * Spelling them at both ends is how a lookup could start matching the wrong
 * tool without any type noticing.
 */
const SEND_METHOD = 'agent.messages.send'
const RESPOND_METHOD = 'agent.interactions.respond'
const CANCEL_METHOD = 'agent.executions.cancel'

/**
 * EMPTY-PAGE RUN limit for every aggregate walk. The desktop's pinned-list walk
 * legally answers ONE empty page with an advancing cursor (the pin→entity
 * section transition, `{items: [], nextCursor: 'entity:'}`), so a single empty
 * page is not a fault; a run of them is, and fails the walk.
 *
 * THREE, not one: the transition happens at most once per walk upstream, and
 * the margin keeps the walk working if a future peer chains section transitions
 * — while any bounded number still ends a peer that answers empty pages forever
 * (the `MAX_AGGREGATE_PAGES` backstop remains the last resort).
 */
const MAX_CONSECUTIVE_EMPTY_PAGES = 3
/**
 * CIRCUIT-BREAKER for one `{ref}`'s content walk, used only when the ref
 * carries no usable `byteLength`. The ref's declared length normally derives
 * the bound exactly; this is the fallback for a malformed ref, and exceeding it
 * FAILS the read rather than returning a partial (unverifiable) content.
 */
const DEFAULT_CONTENT_SLICE_BOUND = 4_096
/**
 * ABSOLUTE ceiling on one `{ref}`'s content, in bytes — the same 32 MiB the
 * official Cherry Studio client applies (`remoteContent.ts`).
 *
 * The walk's slice budget derives from the length the REF DECLARES, so without
 * an absolute ceiling a peer declaring 4 GiB makes this client issue ~170,000
 * `agent.content.read` round trips before it reaches `eof` — a read that cannot
 * finish in any caller's patience, and one the caller has no way to stop. The
 * cap is a refusal to attempt that walk, not a proof about the content: content
 * the desktop really does externalize never approaches it, and a part above it
 * degrades to `unavailable` exactly like any other part this client will not
 * read.
 *
 * PER REF, NOT PER CALL — the memory contract (issue #7). The cap bounds ONE
 * ref, and a walk holds its content at roughly THREE times its size while
 * assembling it (the decoded slices, their concatenation, and the decoded
 * string — see {@link CherryToolEngine.#readExternalized}). An aggregate that
 * reads refs sequentially pays that peak one ref at a time; when several
 * partition reads are in flight at once (independent tool calls, not this
 * engine's own walk), the peak multiplies by the number of in-flight reads.
 * A process-wide gate over that product is deliberately NOT here; callers
 * that issued the concurrency are the ones that know its size.
 */
const MAX_EXTERNALIZED_BYTES = 32 * 1024 * 1024
/**
 * How many `{ref}` contents may be assembled AT ONCE, process-wide (issue #39).
 *
 * {@link MAX_EXTERNALIZED_BYTES} bounds one ref and one ref's assembly peaks at
 * ~3× its size, so without this number the process peak was that product times
 * however many independent tool calls happened to be reading. The gate makes it
 * a product of two stated constants: 4 × 3 × 32 MiB = 384 MiB worst case, and
 * in ordinary traffic 4 × 3 × (the declared size).
 *
 * 4 is the official client's read-concurrency policy
 * (`REMOTE_READ_CACHE_POLICY.concurrency`), not a measurement of this plugin:
 * it keeps a burst of independent reads flowing without letting them multiply
 * the transient buffers without bound. It is injectable, but NOT a config key —
 * like the content-rate tier, a second knob is deferred until a field report
 * needs one.
 */
const DEFAULT_CONTENT_READ_CONCURRENCY = 4
/**
 * How many `agent.content.read` slices ONE content may have in flight (issue
 * #329) — the official mobile client's `downloadWindow`
 * (`remoteDownloads.ts`: `downloadChunkBytes = 24_576`, `downloadWindow = 8`).
 *
 * The peer's offsets are opaque, so a window can only be filled by prediction:
 * the first slice is asked for alone, and a run of FULL contiguous slices then
 * fixes the stride. Eight is 2× under the desktop's content allowance (512/s
 * against our 256/s tier), so the window changes latency, never pacing: each
 * request still takes its own admission.
 */
const CONTENT_READ_WINDOW = 8

/** The protocol's `agent.messages.send.text` ceiling, pre-validated tool-side. */
const TEXT_MAX_LENGTH = MESSAGE_TEXT_MAX_CHARS
/** The default wait window, in ms (spec §3.6). A default, never a cap. */
const DEFAULT_WAIT_TIMEOUT_MS = 120_000
/** The smallest meaningful timeout: below this the wait is a snapshot read. */
const MIN_WAIT_TIMEOUT_MS = 1
/**
 * The wait window as TEXT, shared by `cherry_send` and `cherry_wait` (issue
 * #219: the host's parameter subset has no `minimum`, and the floor is a CLAMP
 * in {@link waitTimeout}, not a refusal).
 */
const WAIT_TIMEOUT_DESCRIPTION =
  `How long to wait, in ms (default ${DEFAULT_WAIT_TIMEOUT_MS}; a value below ` +
  `${MIN_WAIT_TIMEOUT_MS} is raised to ${MIN_WAIT_TIMEOUT_MS}). A default, not a cap.`

/**
 * How much EXTRA time a wait ANSWER may spend assembling its content, at most
 * (issue #21). The effective tail is the caller's own window, CLAMPED to
 * [{@link WAIT_ANSWER_TAIL_FLOOR_MS}, this]: one more window, never less than 1 s
 * and never more than 15 s.
 *
 * WHY THE ANSWER NEEDS A BUDGET OF ITS OWN. The wait window bounds how long the
 * RUN may take, not how long reading its history may take. That read (the
 * bounded message walk: `agent.messages.list`, one `agent.parts.list` per
 * message, one `agent.content.read` walk per externalized part) happens AFTER
 * the window elapses, and before #21 it had no time bound at all: since #12 a
 * read whose link dies waits up to `transportRetryWaitMs` (5 s) for a reconnect
 * before replaying, so a flapping link let each of the walk's ~30 requests
 * absorb that wait — the 1 s timeout of the field report could answer ~150 s
 * later, exactly the shape #3 fixed.
 *
 * WHY 15 s. The walk is already bounded to 20 messages and 256 KiB, so a healthy
 * assembly is a handful of round trips. The worst SINGLE item inside it is one
 * max-size (32 MiB) `{ref}`, which at the content tier's 24 KiB slices is ~1,365
 * sequential reads — single-digit seconds on a LAN, and the only way one ref
 * approaches this bound. 15 s covers that plus the rest of the walk, and stays a
 * small absolute cost for the shortest useful windows (1 s → ≤2 s total).
 *
 * WHY THE WINDOW RATHER THAN THE CONSTANT ALONE. The tail is a fraction of the
 * patience the caller stated: a caller who asked for 5 s is not served by a
 * 15 s tail, and one who asked for 120 s is not served by 120 s more. One more
 * window is the honest reading of "the answer costs about what the wait did".
 */
export const WAIT_ANSWER_TAIL_MS = 15_000

/**
 * The LEAST extra time a wait answer may spend assembling its content (issue
 * #21) — one second, whatever window the caller chose.
 *
 * The window alone is not enough as a budget, because the tool's window has a
 * floor of 1 ms ({@link MIN_WAIT_TIMEOUT_MS}): `cherry_wait(timeoutMs: 1)` is a
 * legal "give me a snapshot now", and a 1 ms answer budget would return the stub
 * receipt for a run whose reply is one round trip away. One second is far more
 * than a healthy assembly needs (the walk is bounded to 20 messages) and is
 * small next to any window a caller actually waits on, so the floor never
 * extends a real answer — it only rescues a degenerate one.
 */
export const WAIT_ANSWER_TAIL_FLOOR_MS = 1_000

/**
 * The ONE instant a wait ANSWER may still be assembling content (issue #21).
 *
 * Built from the caller's own window, so every face of the answer — the session
 * snapshot, the message walk, each message's parts walk, each `{ref}` content
 * walk, and the transport layer's reconnect waits — is bounded by the same
 * clock. Passing an absolute instant (rather than a duration) is what makes
 * that possible: each layer derives its own remaining time when it is about to
 * wait, so time already spent is charged exactly once and no layer can reset
 * the budget.
 *
 * The clock is `performance.now()` — MONOTONIC, the same one the waiter's own
 * deadline uses. A wall clock can be stepped by the system, which would either
 * expire the answer instantly or extend it by the jump.
 *
 * WHEN IT EXPIRES, the walk STOPS and reports `'deadline'`; it does not throw.
 * The content already read is exactly what the answer is for (spec §3.6:
 * 超时非失败, return the partial content plus a cursor), so a spent budget
 * degrades the answer to what it has — with a stop-point token — rather than
 * throwing that away. The one exception is the message snapshot itself: without
 * it there is no walk to stop, and the caller gets the stub receipt.
 */
class AssemblyDeadline {
  /** The absolute instant, on `performance.now()`'s clock. */
  readonly instant: number

  constructor(startedAt: number, windowMs: number) {
    const tail = Math.min(Math.max(windowMs, WAIT_ANSWER_TAIL_FLOOR_MS), WAIT_ANSWER_TAIL_MS)
    // An INFINITE window (a delegation with `timeoutMs: 0`) would make the
    // instant infinite, and the answer would lose the absolute bound this whole
    // class exists to impose — under a degrading link every request could then
    // absorb `transportRetryWaitMs` for as long as the peer felt like it.
    // `answerWindowFor` is what keeps that from reaching here; the guard is the
    // second line of defence, so a future caller cannot reintroduce it.
    this.instant = Number.isFinite(startedAt + windowMs) ? startedAt + windowMs + tail : startedAt + tail
  }

  /** Whether the budget is spent (a deadline exactly now counts as spent). */
  expired(): boolean {
    return performance.now() >= this.instant
  }
}

/**
 * The window the ANSWER gets, which is deliberately not always the window the
 * WAIT gets.
 *
 * For every finite `timeoutMs` the two are the same — the answer may spend one
 * bounded tail past the caller's patience, and that is the whole `AssemblyDeadline`
 * design. `timeoutMs: 0` is the one case where they must differ: SUB-42 makes it
 * "no wall-clock bound on the WAIT", a decision about how long a parent is
 * willing to wait for a child, and it says nothing about how long a CONTENT
 * read may take. An unbounded assembly would be a different promise — one no
 * caller asked for and no link can honour.
 *
 * @param timeoutMs - the wait window; `Infinity` means unbounded.
 * @returns the finite window the answer's assembly is budgeted with.
 */
export function answerWindowFor(timeoutMs: number): number {
  return Number.isFinite(timeoutMs) ? timeoutMs : WAIT_ANSWER_TAIL_MS
}

/**
 * POLL CADENCE for the waiter loop.
 *
 * The waiter rides the subscriptions layer's event buffer, which exposes a
 * cursor-gated `waitFor` rather than a predicate hook, so the run is judged by
 * re-reading the projection after each wake. This constant only bounds how long
 * a wait may sit between two judgement passes when the peer has gone quiet, so
 * a missed wake degrades into a slightly late answer instead of a hang. It is
 * injectable for tests.
 */
const DEFAULT_WAIT_POLL_MS = 25

/**
 * What a caller whose wait lost its event stream should do next.
 *
 * Reached only when the re-ensure itself could not be completed, so the run's
 * outcome genuinely cannot be observed from here. The instruction names the two
 * routes that DO work — the read face does not depend on the subscription, and
 * a later `cherry_wait` rebuilds one from scratch — because "subscription lost"
 * without a next step is a dead end for the caller.
 */
const SUBSCRIPTION_LOST_GUIDANCE =
  'the session\'s event subscription was lost mid-wait and could not be re-established; the run\'s ' +
  'outcome is unknowable from this wait. Read the session with cherry_read (it does not need a ' +
  'subscription), or call cherry_wait again to rebuild the subscription from a fresh baseline'

/**
 * Externalized part content is read in ≤24 KiB slices and the WHOLE content's
 * sha256 is verified once the slices are reassembled — the digest the ref
 * advertises covers the full content, not any single slice (the real peer's
 * `sliceContent` returns exactly that).
 */

// ---------------------------------------------------------------------------
// Dependency surface
// ---------------------------------------------------------------------------

/**
 * The host's durable attachment store, narrowed to what `cherry_read` needs to
 * turn peer bytes into an `ImageBlock` (#307).
 *
 * A structural type, like every other host seam in this file: the plugin takes
 * no `@deepseek-ai/*` runtime dependency, and the host's own
 * `AttachmentStore.saveImage` is the only member reached.
 */
export interface AttachmentServiceLike {
  readonly imageLimits: {
    readonly maxImageBytes: number
    readonly maxImagesPerMessage: number
    readonly maxMessageImageBytes: number
    readonly mediaTypes: readonly string[]
  }
  saveImage(input: { data: Uint8Array; mediaType: string; name?: string }): Promise<ToolImageAttachment>
}

/** The host LLM service's one method the calling route's image gate reads. */
export interface LlmServiceLike {
  resolveModelInfo(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ inputModalities?: readonly string[] }>
}

/** Everything the tool face needs from the assembly. */
export interface CherryToolsDeps {
  store: DeviceStore
  /** Resolve (creating on first use) the pooled connection for a device. */
  connect(deviceId: string): DeviceConnection
  /** Per-device session subscriptions, sharing one LRU pool. */
  subs(deviceId: string): SessionSubscriptions
  /**
   * Task 10's pairing entry point (see {@link CherryPairRequest}).
   *
   * The LOCAL IDENTITY lives behind this seam rather than in the deps: the tool
   * passes a payload and receives a record, and the key bytes — the assembly's
   * own state, whose load is asynchronous — never enter the tool face. (The HTTP
   * face names it for the same reason, and needs a lazy accessor: `apply` cannot
   * await the key load.)
   */
  pair: (request: CherryPairRequest) => Promise<DeviceRecord>
  /**
   * Drop the pooled connection for a device, closing it. Resolves-existing-only:
   * a device with no pooled entry must NOT have one fabricated, because the
   * whole point of eviction is that the next `connect()` rebuilds from the
   * CURRENT store record.
   *
   * REQUIRED, not an optimization (controller ruling 1): a pool that can only
   * `connect`/`detach` silently reintroduces the disable→enable wedge — a
   * `DeviceConnection` captures its record at construction, so a pooled
   * instance can never observe an edited address or a flipped `enabled` flag.
   *
   * `cherry_unpair` evicts (drop + close) and then removes the archive entry,
   * so no live socket outlives its record, and `cherry_devices`' `forget` /
   * `remember` actions evict ON A CHANGE for the same reason: a pooled
   * connection captured the pre-write record, so a forget that only rewrote the
   * archive would keep dialing the address (and locally re-learning it).
   */
  evict(deviceId: string): void | Promise<void>
  /**
   * Subscribe to a device's connection-state transitions — the channel the
   * caches are INVALIDATED on (v0.1.3 UltraReview P3-2).
   *
   * OPTIONAL, and wired by the assembly from the SAME `connection.onState(cb)`
   * it already uses for the SSE fan-out and subscription recovery. It is a dep
   * rather than a new `Subscribe` method on `DeviceConnection` for the usual
   * reason: the state channel already exists and is already multicast, so the
   * tool face joins it instead of adding a second one.
   *
   * Absent (a bare engine, a test rig without it) means NO invalidation on
   * state transitions — the caches then only shrink on the capacity bound and
   * on `cherry_unpair`, which is the pre-P3-2 behaviour. It is not optional for
   * correctness of a long-lived process: see
   * {@link CherryToolEngine.#watchConnection}.
   *
   * Distinct from the assembly's own `onDeviceState` feed (which the SSE hub
   * consumes): that one is a broadcast to observers of EVERY device, while
   * this one subscribes the engine to ONE device's transitions.
   */
  watchDeviceState?: (deviceId: string, cb: (state: DeviceState) => void) => void
  /**
   * How long a device tool waits for an establishment attempt that is ALREADY
   * IN FLIGHT (`state === 'connecting'`) before judging the device (issue #99).
   *
   * OPTIONAL: production omits it and takes {@link DEVICE_SETTLE_WAIT_MS}; test
   * rigs drive it down so the bounded case needs no real five seconds.
   */
  deviceSettleWaitMs?: number

  /**
   * The host filesystem, used ONLY to read a local file for an upload
   * (issue #306). Lazy for the same reason as `pair`'s identity: the assembly
   * builds this object before every host service has mounted.
   */
  fs?: () => CherryFsLike | undefined
  /**
   * The calling session's working directory, so a model-supplied RELATIVE path
   * resolves exactly as `read_image` resolves it (issue #306). Lazy.
   */
  workingDirectory?: () => CherryWorkingDirectoryLike | undefined
  /**
   * The host's attachment service, read LAZILY (#307): the deps object is built
   * before the composition mounts its services, so a captured instance would be
   * the one from before the mount. Absent makes `includeImages` answer the
   * structured `unsupported` verdict instead of failing assembly — the rest of
   * the read face keeps working in a deployment without an image store.
   */
  attachments?: () => AttachmentServiceLike | undefined
  /** The host LLM service, read lazily for the same reason (route gate only). */
  llm?: () => LlmServiceLike | undefined
}

// ---------------------------------------------------------------------------
// The management face's contracts (Task 10)
// ---------------------------------------------------------------------------

/**
 * One pairing run, as `cherry_pair` asks the assembly to perform it.
 *
 * Deliberately NARROWER than `PairWithPayloadOptions`: the tool states the
 * payload and where to report the verification code and the progress stages,
 * while `identity` and `store` — the assembly's own state, which the tool has no
 * business naming — stay behind the seam.
 */
export interface CherryPairRequest {
  /** The desktop's pairing payload (QR content / exported string). */
  payload: string
  /** Overrides the claimed device name (default: this machine's hostname). */
  name?: string
  /**
   * Receives the 6-digit code the user compares on the desktop. The pairing
   * cannot complete without it, so it reaches the caller before the terminal
   * state, whatever that state turns out to be.
   */
  onVerificationCode: (code: string) => void
  /**
   * Coarse progress stages ('validate' | 'connect' | 'claim' | 'waiting'), for
   * a caller that wants to narrate a run which can take a minute. The assembly
   * bridges this to its pairing-progress fan-out (ruling 10).
   */
  onStatus?: (stage: string) => void
}

/**
 * `cherry_pair`'s outcome.
 *
 * The pairing is a CONVERSATION with a human: every terminal state is an ANSWER
 * the caller acts on, never a thrown error. `rejected` and `expired` are the
 * peer's verdicts; `invalid-payload`, `unreachable`, and the relay pair
 * `relay-grant-required` (the entry wants a Cherry Cloud grant we cannot
 * present) / `relay-unreachable` (the relay itself could not be reached) are
 * this plugin's own. All of them still
 * carry the verification code when one had already been surfaced — the code is
 * exactly what the user is comparing when they decide.
 */
export interface CherryPairResult {
  /**
   * `approved` on success, the peer's/plugin's `PairingErrorKind` verdict on a
   * pairing failure, or `archive-quarantined` when the run failed at its last
   * step because the device archive is unreadable and READ-ONLY.
   */
  status: 'approved' | PairingErrorKind | 'archive-quarantined'
  /** The paired device id. Present only on `approved`: no other branch has one. */
  device?: string
  /** The name the desktop shows for this device. Present only on `approved`. */
  displayName?: string
  /** The 6-digit code, once the claim reached this device. */
  verificationCode?: string
  /** Why the pairing ended where it did (absent on `approved`). */
  message?: string
}

/** `cherry_unpair`'s outcome. */
export interface CherryUnpairResult {
  device: string
  displayName: string
  /** Always true on a successful unpair; the shape lets a caller assert it. */
  removed: true
}

interface ResolvedDevice {
  record: DeviceRecord
  connection: DeviceConnection
}

/**
 * The waiter's incremental fold state, carried from one poll pass to the next.
 *
 * The session buffer is append-only, so a pass only has to fold what arrived
 * since the last one. This carries the accumulated result — the pending
 * interaction map, the pre-baseline settled set, the adopted execution and its
 * observed terminal, and the high-water `scannedSeq` — so each pass is
 * proportional to the NEW events instead of the whole run.
 */
interface ObservationCarry {
  /** Highest event seq already folded; entries at or below it are skipped. */
  scannedSeq?: number
  pending?: Map<string, { interactionId: string; kind: string; summary: string; questions: string[] }>
  settledBeforeBaseline?: Set<string>
  /** The execution this wait attached to, once adopted or supplied. */
  awaited?: string
  executionId?: string
  terminalStatus?: string
  terminalMessageId?: string
  /** The peer's own failure classification for the terminal, when it sent one. */
  terminalError?: { reason: string; message?: string }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Which dimension an answer came from, for the one status both dimensions spell.
 *
 * `interrupted` is an EXECUTION terminal (the run stopped) and a COMMAND
 * RECEIPT (the command's outcome is undecided, so no run may exist at all). The
 * status alone cannot say which, and the two need opposite sentences, so the
 * SHAPE decides: `method` names the command that was interrupted, and no
 * execution answer carries one — a run terminal answers with `session` / `text`
 * / `cursor` instead (#250).
 */
function isCommandReceipt(answer: Record<string, unknown>): boolean {
  return typeof answer['method'] === 'string'
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The peer's own failure classification on an `execution.updated` payload.
 *
 * `error` is schema-optional and its `reason` is a closed enum, so a payload
 * without a usable reason answers `undefined` rather than a placeholder: "the
 * peer said why" and "the peer did not" are different facts, and a caller
 * branches on exactly that difference. Only `reason` and `message` are kept —
 * `details` and `failure` are opaque blobs the protocol leaves unconstrained,
 * and they must never reach a model's context (issue #231, SUB-53).
 *
 * @param payload - one `execution.updated` payload.
 * @returns the classification, when the peer sent one.
 */
function executionErrorOf(payload: Record<string, unknown>): { reason: string; message?: string } | undefined {
  const error = payload['error']
  if (!isRecord(error)) return undefined
  const reason = optionalString(error['reason'])
  if (reason === undefined) return undefined
  const message = optionalString(error['message'])
  return message === undefined ? { reason } : { reason, message }
}


/**
 * The phrase this hint leaves behind, so applying it twice reads once.
 */
const PEER_REFUSAL_FINAL_MARK = 'retrying the same request cannot help'

/**
 * The recovery advice a PERMANENT peer refusal grows — `RESOURCE_EXHAUSTED`
 * carrying `details.retryable === false`, which is the desktop's per-item byte
 * budget (`PAGE_ITEM_BYTES` = 62,279; `details.kind` is `ITEM_TOO_LARGE` with
 * `itemBytes` / `budgetBytes`), issue #105.
 *
 * WHY THE WARNING HAS TO BE ADDED: the official client marks every
 * `RESOURCE_EXHAUSTED` RETRYABLE and re-asks at the same page size on an
 * exponential backoff, so a byte-budget refusal never converges — and the
 * condition really is permanent: the same item over the same budget will be
 * over it again. A caller (or a model reading the error) that retries learns
 * nothing but spends the peer's rate window.
 *
 * The sentence is deliberately narrower than the reason: only the
 * `retryable === false` shape grows it. Every other `RESOURCE_EXHAUSTED` —
 * the upload window, the subscription cap, a legacy refusal with no `details` —
 * keeps its own text, because some of those ARE worth a later retry.
 *
 * Like {@link withIdempotencyHint} this EXTENDS `message` only: the reason, the
 * structured `data` and the {@link JsonRpcRequestError} identity stay the
 * peer's, so branching callers see exactly what it sent.
 */
export function withPeerRefusalHint(error: unknown): unknown {
  if (!(error instanceof JsonRpcRequestError)) return error
  if (failureReason(error) !== 'RESOURCE_EXHAUSTED') return error
  const data = error.data
  if (!isRecord(data) || !isRecord(data['details']) || data['details']['retryable'] !== false) return error
  if (error.message.includes(PEER_REFUSAL_FINAL_MARK)) return error
  const kind = optionalString(data['details']['kind'])
  // The two permanent shapes need OPPOSITE advice. ITEM_TOO_LARGE means ONE
  // item alone exceeds the per-item budget: no page size fits it — that item
  // and everything behind it are unreachable (the upstream #21951 dead-end),
  // so suggesting a smaller `limit` would burn round trips learning nothing.
  const cause = kind === 'ITEM_TOO_LARGE' ? 'an ITEM_TOO_LARGE page item over its byte budget' : 'the same item'
  const tail =
    kind === 'ITEM_TOO_LARGE'
      ? 'the item ITSELF exceeds the peer\u2019s per-item budget, so no page size or request shape can fetch it (nor the items behind it — upstream #21951)'
      : 'ask for FEWER items per page (a smaller `limit`), which is the only change that can fit the budget'
  error.message =
    `${error.message} — the peer marked this refusal permanent (\`details.retryable: false\`: ${cause}); ` +
    `retrying the same request cannot help — ${tail}`
  return error
}

/**
 * One `{ref}`'s content could not be TRUSTED: the bytes served do not match the
 * digest the ref advertises (or there was no digest to check against).
 *
 * A class rather than a message, because the callers act on the difference: a
 * single unreadable part degrades to `unavailable` (see
 * {@link CherryToolEngine} `#projectPart`), while an integrity failure must
 * fail the WHOLE read — content that cannot be verified must never be reported
 * as though it were complete. Matching on message text would break silently the
 * first time the wording changed.
 */
class ContentIntegrityError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContentIntegrityError'
  }
}

/**
 * The byte ceiling of ONE read was crossed (#307).
 *
 * A plain `Error` for the text face — the degradable class — but its own type so
 * the IMAGE face can tell "this image does not fit the per-call budget" (the
 * part keeps its metadata with `imagesOmitted: 'cap'`) from a peer that would
 * not serve the bytes (`unavailable`). The two look identical on the wire; only
 * the caller's budget differs, and swallowing that distinction would make a cap
 * stop read as a failure.
 */
class ContentByteCapError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ContentByteCapError'
  }
}

/**
 * Why one part's text is missing, as the `unavailable` field reports it.
 *
 * The peer's own reason is preferred (`NOT_FOUND`, `RESOURCE_EXHAUSTED`, ...)
 * because it is the actionable half; an error with no protocol reason falls
 * back to its message. Bounded so a peer-echoed string cannot inflate a tool
 * result.
 */
function unavailableReason(error: unknown): string {
  const reason = failureReason(error)
  if (reason !== undefined) return reason
  const message = error instanceof Error ? error.message : String(error)
  return message.slice(0, 200)
}

/**
 * The §6 recovery advice appended to the peer's `IDEMPOTENCY_CONFLICT`.
 *
 * The peer refused a `commandId` that is already in its ledger under a
 * DIFFERENT body. That is not a transient failure and must never be retried
 * as-is: the id is the identity of the command, so re-sending the changed body
 * under it will be refused forever. The recovery is to REGENERATE the id for
 * the new body (or re-send the ORIGINAL body to replay the original outcome).
 */
const IDEMPOTENCY_HINT =
  'the peer already recorded this commandId with a different body; regenerate the commandId for ' +
  'a retry whose parameters changed — never reuse an id with a different body (re-send the ' +
  'ORIGINAL body to replay the original receipt).'

/**
 * The peer's own wording for `IDEMPOTENCY_CONFLICT` (its `agentHandlers` throws
 * exactly this), used when the ENGINE is the one that knows the body differs —
 * a caller-supplied `commandId` it has already emitted with other arguments
 * (issue #115).
 *
 * The refusal is LOCAL because the outcome is already decided: the peer's ledger
 * holds the recorded body, so a forwarded body would come back as this same
 * conflict, one round trip later, at the cost of a wire call that can never
 * succeed. Reusing the sentence keeps ONE vocabulary for one condition; callers
 * (and the existing conflict tests) match on the prefix.
 */
const COMMAND_BODY_DIFFERS_MESSAGE = 'Command body differs from the recorded command'

/**
 * The JSON-RPC error code the transport reserves for protocol failures (the
 * server answers every peer-refused request with it). Used for the LOCAL
 * {@link COMMAND_BODY_DIFFERS_MESSAGE} refusal so it is the same currency a
 * forwarded one would have been: a `JsonRpcRequestError` carrying
 * `{reason: 'IDEMPOTENCY_CONFLICT'}`, distinguishable only by the fact that no
 * request was ever sent.
 *
 * A LOCAL twin of the literal `src/rpc/jsonRpcClient.ts` documents in its own
 * `JsonRpcRequestError` docblock: that module exports no code constant, and
 * adding one only to name this number would widen the published surface for it.
 */
const JSON_RPC_PROTOCOL_ERROR_CODE = 1000

/**
 * The LOCAL {@link COMMAND_BODY_DIFFERS_MESSAGE} refusal — the peer's own
 * reason and sentence, wrapped with the same hints a forwarded conflict earns,
 * and never sent anywhere.
 *
 * ONE constructor for every command that remembers its body (send, respond,
 * cancel): the caller must not have to learn a second vocabulary for one
 * condition, and a test matches the prefix `Command body differs` whichever
 * tool produced it.
 */
function commandBodyDiffers(): Error {
  const conflict = new JsonRpcRequestError(JSON_RPC_PROTOCOL_ERROR_CODE, COMMAND_BODY_DIFFERS_MESSAGE, {
    reason: 'IDEMPOTENCY_CONFLICT',
    message: COMMAND_BODY_DIFFERS_MESSAGE,
  })
  // The two hint helpers pass an error through UNCHANGED (they only append to
  // a conflict's / a rate-limit's prose), so the identity is the object built
  // above; the return type keeps the `JsonRpcRequestError` the callers branch
  // on (the engine's command-failure currency).
  withRateLimitHint(withIdempotencyHint(conflict))
  return conflict
}

/**
 * DEEP structural equality, for the caller-owned half of a remembered command
 * body (issue #118).
 *
 * `cherry_respond`'s `response.answers` is a RECORD: two callers sending the
 * same answers in a different KEY ORDER are sending the SAME answer, and a
 * plain `!==` (or a JSON string comparison) would refuse the retry as a
 * different body — turning the receipt recovery into a local conflict on the
 * exact shapes it exists for. Arrays stay ORDERED: `questions` is a list, and
 * reordering it really is a different value.
 *
 * Deliberately small: the values compared here are tool arguments decoded from
 * JSON, so only JSON's two container kinds, the primitives, and `undefined`
 * (an omitted optional argument) need to be understood.
 */
function sameCommandValue(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false
    if (left.length !== right.length) return false
    return left.every((value, index) => sameCommandValue(value, right[index]))
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left)
    if (leftKeys.length !== Object.keys(right).length) return false
    return leftKeys.every(
      (key) => Object.hasOwn(right, key) && sameCommandValue(left[key], right[key]),
    )
  }
  return false
}

/**
 * Passes a command failure through UNCHANGED, except that `IDEMPOTENCY_CONFLICT`
 * gets {@link IDEMPOTENCY_HINT} appended to its message.
 *
 * The error object itself is NOT replaced: the reason, the structured `data`
 * and the {@link JsonRpcRequestError} identity all survive, so a caller that
 * branches on the reason (and the existing suites that assert it) see exactly
 * what the peer sent. Only `message` — the human-readable half — is extended.
 * Mutating in place is deliberate: a re-wrap would cost the prototype and with
 * it every `instanceof` check downstream.
 */
function withIdempotencyHint(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  if (failureReason(error) !== 'IDEMPOTENCY_CONFLICT') return error
  if (error.message.includes(IDEMPOTENCY_HINT)) return error
  error.message = `${error.message} — ${IDEMPOTENCY_HINT}`
  return error
}

/**
 * The phrase this hint leaves behind, so applying it twice reads once. A phrase
 * from the ADVICE rather than the advice itself, because the wait clause varies
 * with the peer's `retryAfterMs`; matching the peer's own text would match every
 * rate-limit refusal, hinted or not.
 */
const RATE_LIMIT_HINT_MARK = 'refuses BEFORE dispatch'

/**
 * How long a refused COMMAND was asked to wait, or undefined when the peer sent
 * nothing a caller can act on.
 *
 * `<= 0` counts as absent rather than "retry immediately": a zero delay is
 * noise in an error message, and the desktop clamps its own value to `>= 1`
 * (`RemoteAccessService.ts`). CEILED so a fractional remainder is never
 * reported as a delay shorter than the one the peer asked for.
 */
function rateLimitedWaitMs(error: Error): number | undefined {
  if (!(error instanceof JsonRpcRequestError)) return undefined
  const data = error.data
  if (!isRecord(data)) return undefined
  const raw = data['retryAfterMs']
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return undefined
  return Math.ceil(raw)
}

/**
 * The recovery advice appended to a command's `RATE_LIMITED` refusal (desktop
 * >= 2.1.7; see the transport-loss section of `connection.ts`), issue #109.
 *
 * Two facts decide the retry and NEITHER survives the tool boundary on its own:
 *
 *  - **THIS attempt was not applied.** The desktop refuses BEFORE dispatch — its
 *    gateway calls `remote.rpc.refuse(input, …)` INSTEAD of `receive(input)` —
 *    so, unlike a reply lost on a dead link, this is a certain non-outcome.
 *    That is what makes a retry safe, and it is why the SAME `commandId` may be
 *    reused: nothing reached the peer's command ledger, so no
 *    `IDEMPOTENCY_CONFLICT` is waiting for the retry. The sentence says THIS
 *    attempt, not "the command", because an earlier attempt under the same
 *    `commandId` may itself have lost its reply after dispatch: the retry advice
 *    is right in that sequence too (the ledger replays the original receipt),
 *    but "never landed" would be a claim about a run this error knows nothing
 *    of.
 *  - **How long the peer asked us to wait** — `retryAfterMs`, derived from its
 *    own 1 s window and already on the error we are holding. The wait clause
 *    comes BEFORE the retry blessing, so a skimming reader cannot take "safe to
 *    retry" and act on it without waiting.
 *
 * The cause is named because at the DEFAULT pacing this refusal is unreachable:
 * the desktop's counter is per SOCKET (locals inside its `run()` loop, one per
 * accepted connection) and we pace 32/s shared / 256/s content against its
 * 64-or-256/s shared and 512/s content lines. Seeing one at all therefore
 * normally means the configured budget is above the peer's allowance — the knob
 * to look at, not a transient blip — and a caller told to "retry later" without
 * that pointer would keep retrying into the same wall. Only the 256/s figure is
 * quoted: this refusal exists only from 2.1.7, so the older 64/s line cannot be
 * the one an operator has to compare against.
 *
 * Like {@link withIdempotencyHint} this only ever EXTENDS `message`: the reason,
 * the `data` and the `JsonRpcRequestError` identity are the peer's, and one
 * command is still never replayed (the advice is for the CALLER's retry).
 */
export function withRateLimitHint(error: unknown): unknown {
  if (!(error instanceof Error)) return error
  if (failureReason(error) !== 'RATE_LIMITED') return error
  if (error.message.includes(RATE_LIMIT_HINT_MARK)) return error
  const waitMs = rateLimitedWaitMs(error)
  const advice = [
    'this attempt was not applied: the desktop refuses BEFORE dispatch, so nothing reached its ' +
      'command ledger',
    waitMs === undefined
      ? 'A retry is safe, and it may reuse the SAME commandId'
      : `Wait about ${waitMs} ms first (the peer's retryAfterMs); a retry is then safe, and it may ` +
        'reuse the SAME commandId',
    'The default budget (32/s) does not come close to the desktop\'s allowance, so a refusal ' +
      'normally means `rateBudgetPerSecond` was raised too far (2.1.7+ allows 256/s shared)',
  ]
  error.message = `${error.message} — ${advice.join('. ')}.`
  return error
}

/**
 * The `statuses` filter of `cherry_tasks`, or `'invalid'` when a value is not a
 * task state.
 *
 * An EMPTY array is `'invalid'`, not "no filter": the protocol schema requires
 * at least one entry (`Too small: expected array to have >=1 items`), so
 * forwarding it would spend a round trip on a request the peer refuses — and
 * collapsing it to `undefined` would answer EVERY task to a caller who named
 * none, the opposite of what was asked (#381 review).
 */
function statusListArgument(value: unknown): string[] | undefined | 'invalid' {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return 'invalid'
  const allowed = ['active', 'paused', 'completed', 'missed'] as const
  const statuses: string[] = []
  for (const entry of value) {
    if (typeof entry !== 'string' || !(allowed as readonly string[]).includes(entry)) return 'invalid'
    if (!statuses.includes(entry)) statuses.push(entry)
  }
  return statuses.length === 0 ? 'invalid' : statuses
}

function optionalString(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

/**
 * The `hosts` argument of `cherry_devices`' write actions (issue #185): a
 * non-empty list of non-empty host names, with no case-variant duplicate.
 *
 * Each rule is a state the store would have to interpret: an empty name can
 * never match a dialed host, and two spellings of one host would make "is this
 * address forgotten?" depend on which entry a comparison hit first. Values are
 * TRIMMED here (the model-facing surface is where a stray space is caught);
 * the archive then stores the spelling it already had for a dialed host.
 */
function hostListArgument(value: unknown): string[] | Record<string, unknown> {
  if (!Array.isArray(value) || value.length === 0) {
    return { error: 'invalid-hosts', message: '`hosts` must be a non-empty array of host names' }
  }
  const hosts: string[] = []
  const seen = new Set<string>()
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.trim() === '') {
      return { error: 'invalid-hosts', message: '`hosts` entries must be non-empty strings' }
    }
    let host = entry.trim()
    // The archive stores BARE hosts, and the PATCH path unwraps a bracketed
    // IPv6 literal (`normalizeHost`). This face must agree: a mark for
    // `[fd00::1]` would never match the `fd00::1` a dial or an advertisement
    // carries, so it would be a mark with no effect. The ceiling mirrors the
    // PATCH path's `HOST_MAX`.
    if (host.startsWith('[') && host.endsWith(']')) {
      try {
        new URL(`http://${host}/`)
      } catch {
        return {
          error: 'invalid-hosts',
          message: `\`hosts\` entry "${host}" is not a valid IPv6 literal`,
        }
      }
      host = host.slice(1, -1)
    }
    if (host.length > 256) {
      return { error: 'invalid-hosts', message: '`hosts` entry exceeds 256 characters' }
    }
    const key = host.toLowerCase()
    if (seen.has(key)) {
      return {
        error: 'invalid-hosts',
        message: `\`hosts\` names "${host}" more than once (host names are case-insensitive)`,
      }
    }
    seen.add(key)
    hosts.push(host)
  }
  return hosts
}

/**
 * The peer's `agent.messages.send` refusal for a STALE `expectedIdleRevision`,
 * in the exact shape Cherry Studio answers it: a `rejected` receipt whose
 * `error` is `{reason: 'CONFLICT', message: 'Session is not idle at the
 * expected revision'}` (a throw inside the handler's `startRun` guard, folded
 * into a receipt by its `command()` wrapper).
 *
 * Deliberately NOT "any CONFLICT": two other CONFLICT refusals share the
 * reason and mean something entirely different —
 *
 *  - "Session is busy" says a run is in flight. The revision is moot, and a
 *    retry would change nothing; retrying it would spend a command per call
 *    on a session that is working normally.
 *  - "Execution is not active" belongs to the cancel verb, not to this one.
 *
 * The message match is what separates them, so this predicate keys on the
 * message the peer actually sends rather than on the reason alone.
 */
function isStaleRevisionRefusal(receipt: Record<string, unknown>): boolean {
  if (receipt['status'] !== 'rejected') return false
  const error = isRecord(receipt['error']) ? receipt['error'] : undefined
  if (error === undefined || error['reason'] !== 'CONFLICT') return false
  const message = error['message']
  return typeof message === 'string' && message.includes(SEND_STALE_REVISION_MESSAGE)
}

/** The peer's exact wire文案 for a stale admission baseline (see above). */
const SEND_STALE_REVISION_MESSAGE = 'not idle at the expected revision'

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value === '') {
    throw new Error(`cherry tools: "${key}" is required and must be a non-empty string`)
  }
  return value
}

const SEND_IMAGE_MEDIA_TYPES: Readonly<Record<string, string>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
}

/** Default media type by extension; the peer validates the final value. */
function mediaTypeForFilename(filename: string): string {
  return SEND_IMAGE_MEDIA_TYPES[extname(filename).toLowerCase()] ?? DEFAULT_ATTACHMENT_MEDIA_TYPE
}

/** Parses `attachments[]` before any filesystem or wire work. */
function parseSendAttachments(
  value: unknown,
): { ok: true; value: SendAttachmentRequest[] } | { ok: false; verdict: Record<string, unknown> } {
  if (value === undefined) return { ok: true, value: [] }
  if (!Array.isArray(value)) {
    return {
      ok: false,
      verdict: { error: 'attachments-invalid', message: '`attachments` must be an array of objects.' },
    }
  }
  const parsed: SendAttachmentRequest[] = []
  for (let index = 0; index < value.length; index += 1) {
    const item = value[index]
    if (!isRecord(item)) {
      return {
        ok: false,
        verdict: {
          error: 'attachments-invalid',
          index,
          message: `attachments[${index}] must be an object with a "path" string.`,
        },
      }
    }
    const path = optionalString(item['path'])
    if (path === undefined || path.trim().length === 0) {
      return {
        ok: false,
        verdict: {
          error: 'attachments-invalid',
          index,
          message: `attachments[${index}].path must be a non-empty string.`,
        },
      }
    }
    const filename = optionalString(item['filename'])
    const mediaType = optionalString(item['mediaType'])
    parsed.push({
      path,
      ...(filename === undefined ? {} : { filename }),
      ...(mediaType === undefined ? {} : { mediaType }),
    })
  }
  return { ok: true, value: parsed }
}

/** Whether a remembered body's attachment list is exactly the caller's ids. */
function sameAttachmentIds(value: unknown, ids: readonly string[]): boolean {
  if (value === undefined) return ids.length === 0
  if (!Array.isArray(value) || value.length !== ids.length) return false
  return value.every(
    (item, index) => isRecord(item) && item['uploadId'] === ids[index],
  )
}

/**
 * The `reason` an upload failure reports: a code the PEER stated, or the one
 * LOCAL fact the vocabulary carries (`LINK_LOST`).
 *
 * The reader is deliberately by TYPE, not by shape (#339). While it duck-typed
 * `error['code']`, a local I/O errno travelled to callers as if the peer had
 * said it — falsifying this field's meaning and #334's "the only reason of
 * ours". A refused upload is {@link UploadRefusedError}; a lost link is
 * {@link UploadInterruptedError}.
 */
function uploadFailureReason(error: unknown): string | undefined {
  if (error instanceof UploadRefusedError) return error.code
  if (error instanceof UploadInterruptedError) return error.code
  return undefined
}

/** The route gate's refusal when no provider/model pair can be read. */
const IMAGE_ROUTE_UNRESOLVED =
  'cannot read images from this session: the current model route could not be resolved'

/**
 * A media type that claims nothing about the bytes (#396).
 *
 * `undefined` is the peer saying nothing; `application/octet-stream` is the
 * desktop's answer for a filename it could not map — which is exactly the case
 * a picture with no extension lands in. Every other type is a claim that the
 * bytes are something else, and believing it is what keeps a `cherry_read` from
 * spending a content read on every PDF and text file in the history.
 */
function isUnlabelled(mediaType: string | undefined): boolean {
  return mediaType === undefined || mediaType === 'application/octet-stream'
}

/**
 * A `{ref}`'s DECLARED byte length when it is a finite number, else `undefined`.
 *
 * The declaration is the peer's own claim and is only ever used to bound a walk
 * (or to refuse one before it starts); the bytes actually read are the honest
 * measure. One helper, so the text pre-flight and the verified walk cannot drift
 * apart on what "usable" means.
 */
function declaredRefBytes(ref: Record<string, unknown>): number | undefined {
  const value = Number(ref['byteLength'])
  return Number.isFinite(value) ? value : undefined
}

/** One text block: the tool result the model reads. */
function textBlock(text: string): ToolContentBlock[] {
  return [{ type: 'text', text }]
}

/** The read tools' canonical output contract: whatever the tool declared. */
const FREE_OUTPUT_SCHEMA: Record<string, unknown> = { type: 'object', additionalProperties: true }

/** A generous, honest renderer: the model gets the whole aggregated value as JSON. */
function jsonRender(_args: unknown, value: unknown): ToolContentBlock[] {
  return textBlock(JSON.stringify(value, null, 2))
}

/** One saved-image record as an image block, when every field is present. */
function imageBlockOf(image: unknown): ToolContentBlock | undefined {
  if (!isRecord(image)) return undefined
  if (
    typeof image['attachmentId'] !== 'string' ||
    typeof image['mediaType'] !== 'string' ||
    typeof image['bytes'] !== 'number' ||
    typeof image['width'] !== 'number' ||
    typeof image['height'] !== 'number'
  ) {
    return undefined
  }
  return {
    type: 'image',
    attachment: {
      attachmentId: image['attachmentId'],
      mediaType: image['mediaType'],
      bytes: image['bytes'],
      width: image['width'],
      height: image['height'],
      ...(typeof image['name'] === 'string' ? { name: image['name'] } : {}),
    },
  }
}

/**
 * `cherry_read`'s renderer: the snapshot as ONE text block (the established
 * shape every caller and test already reads), then one image block per part
 * that carries `image` (#307).
 *
 * The snapshot's JSON stays INTACT — including each part's `image` metadata —
 * so a consumer that only reads text loses nothing, and the model additionally
 * receives the pixels beside it. Images follow newest-message-first part order,
 * the same order the walk projects them in.
 */
function readRender(_args: unknown, value: unknown): ToolContentBlock[] {
  const blocks: ToolContentBlock[] = textBlock(JSON.stringify(value, null, 2))
  if (!isRecord(value) || !Array.isArray(value['messages'])) return blocks
  for (const message of value['messages']) {
    if (!isRecord(message) || !Array.isArray(message['parts'])) continue
    for (const part of message['parts']) {
      if (!isRecord(part)) continue
      const block = imageBlockOf(part['image'])
      if (block !== undefined) blocks.push(block)
    }
  }
  return blocks
}

/**
 * `cherry_agents`'s renderer: the listing as ONE text block, then an image
 * block per agent whose `avatarImage` is a saved attachment.
 */
function agentsRender(_args: unknown, value: unknown): ToolContentBlock[] {
  const blocks: ToolContentBlock[] = textBlock(JSON.stringify(value, null, 2))
  if (!isRecord(value) || !Array.isArray(value['items'])) return blocks
  for (const item of value['items']) {
    if (!isRecord(item)) continue
    const block = imageBlockOf(item['avatarImage'])
    if (block !== undefined) blocks.push(block)
  }
  return blocks
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

/** Local policy knobs (never protocol values); all optional. */
export interface CherryToolEngineOptions {
  /**
   * Circuit-breaker for one message's part walk. Omitted uses
   * {@link DEFAULT_PARTS_SAFETY_BOUND}. Exists so a test can prove the bound
   * surfaces instead of truncating silently.
   */
  partsSafetyBound?: number
  /**
   * Byte ceiling for one `{ref}`'s externalized content. Omitted uses
   * {@link MAX_EXTERNALIZED_BYTES}.
   *
   * Injectable so a test can prove the CUMULATIVE arm of the ceiling is
   * load-bearing: with the real 32 MiB value, any ref that crosses it through
   * honest 24 KiB slices exhausts the slice budget first, and only a small cap
   * makes the byte check the arm that actually stops a peer that serves more
   * than it declared.
   */
  externalizedByteCap?: number
  /**
   * How long a waiter may sit between two judgement passes when the session
   * buffer has not moved. Omitted uses {@link DEFAULT_WAIT_POLL_MS}. Lowering
   * it makes a wait react sooner at the cost of more wakeups; raising it makes
   * a quiet peer's answer later.
   */
  waitPollMs?: number
  /**
   * Cap on EACH of the engine's three session caches, per device. Omitted uses
   * {@link CACHE_ENTRIES_PER_DEVICE}.
   *
   * Injectable so a test can drive the bound down to two and observe eviction:
   * at the production value a proof needs 257 live sessions, which no loopback
   * suite should spend its run on.
   */
  cacheEntriesPerDevice?: number
  /**
   * Size ceiling for ONE cached `agent.parts.list` result. Omitted uses
   * {@link MESSAGE_CACHE_ENTRY_BYTES}.
   *
   * Injectable so a test can prove the per-entry arm: at the production 1 MiB
   * (which ordinary part-record lists stay far below) a loopback fixture would
   * have to allocate a megabyte to cross it, and the bound's consequence —
   * "walked fresh every time, never held" — is the same at 64 bytes.
   */
  messageCacheEntryBytes?: number
  /**
   * Byte budget for one DEVICE's cached parts lists. Omitted uses
   * {@link MESSAGE_CACHE_BYTES_PER_DEVICE}.
   *
   * Injectable for the same reason as `cacheEntriesPerDevice`: the production
   * 32 MiB needs tens of megabytes of fixtures before it evicts one entry,
   * which no loopback suite should spend its run on.
   */
  messageCacheBytesPerDevice?: number
  /**
   * Cap on the remembered `cherry_send` bodies for one device — issue #115.
   * Omitted uses {@link COMMAND_BODY_ENTRIES_PER_DEVICE}.
   *
   * Injectable so a test can drive the bound to one and observe the FIFO
   * arithmetic: at the production 128 a proof needs 129 live command ids, which
   * no loopback suite should spend its run on.
   */
  commandBodyEntriesPerDevice?: number
  /**
   * How many `{ref}` contents may be assembled at once across the WHOLE engine
   * — every tool call, every device. Omitted uses
   * {@link DEFAULT_CONTENT_READ_CONCURRENCY} (4).
   *
   * Injectable so a test can drive it to one and observe serialization: at the
   * production 4 a proof needs five genuinely concurrent fat reads, and the
   * property under test ("no more than the limit at once") is the same at 1.
   */
  contentReadConcurrency?: number
  /**
   * The `maxBytes` every `agent.content.read` slice asks for. Omitted uses
   * {@link CONTENT_READ_MAX_BYTES}, the protocol's `contentBytes`.
   *
   * TEST-ONLY, and it exists because the loopback fan-out caps a record at
   * 32 KiB: at the production 24 KiB no honest ref fits in TWO slices (one
   * full slice plus the `< 24 KiB` remainder), so a walk's SECOND slice — the
   * one that proves the ref's digest describes the whole of what is served,
   * rather than merely its first slice — is unreachable through the fake. A
   * smaller slice size makes any multi-slice behaviour testable. Never lowered
   * in production: the peer caps the slice anyway, and asking for less only
   * costs round trips.
   */
  contentReadSliceBytes?: number
  /**
   * Per-call image ATTACHMENT budget for `cherry_read(includeImages: true)`
   * (#307): at most this many images, and at most this many bytes, are fetched
   * and stored. Omitted uses {@link DEFAULT_READ_IMAGES_PER_CALL} /
   * {@link DEFAULT_READ_IMAGE_BYTES_PER_CALL}; the deployment's
   * `attachments.imageLimits` tightens whichever is smaller.
   *
   * Injectable so a loopback test can reach the cap with a handful of bytes
   * instead of allocating eight megabytes.
   */
  readImagesPerCall?: number
  readImageBytesPerCall?: number
}

/**
 * The per-CALL image budget `cherry_read(includeImages: true)` spends (#307).
 *
 * ONE instance per read, shared by every message and part in it, so the cap is
 * a call-level statement rather than a per-message one. The walk is
 * newest-message-first, so the budget reaches the newest pictures first.
 */
interface ReadImageBudget {
  readonly attachments: AttachmentServiceLike
  readonly maxImages: number
  readonly maxBytes: number
  /** The deployment's per-image ceiling (`imageLimits.maxImageBytes`). */
  readonly maxImageBytes: number
  images: number
  bytes: number
  /**
   * Probe reads spent so far (#396, #401).
   *
   * Bounded by `maxSniffs`, NOT by the image count: a miss must not spend a
   * picture's slot, so counting attempts against `maxImages` starved a picture
   * behind a run of `octet-stream` text files. A sniff is still a round trip,
   * so the bound exists — `SNIFF_ATTEMPTS_PER_IMAGE_SLOT` per slot.
   */
  sniffAttempts: number
  /** Probe reads this call may spend: the image count times its per-slot allowance. */
  maxSniffs: number
}

/**
 * The two optional knobs `#projectMessage` / `#projectPart` share.
 *
 * A single object rather than two trailing parameters: the read face passes the
 * image budget and every wait face passes a deadline, and a positional `raw,
 * undefined, images` left a hole where a future third knob would silently land
 * in the wrong one.
 */
interface ProjectionOptions {
  readonly deadline?: AssemblyDeadline
  readonly images?: ReadImageBudget
}

/**
 * The 14 `cherry_*` tool names, in the family's documented order.
 *
 * This is what {@link registerCherryTools} REGISTERS, and nothing else: the
 * contract suite asserts the two sets against each other in both directions. The
 * list the SCOPE subsystem governs is the wider {@link cherryScopeToolNames}
 * — the sixteen here plus the experimental delegation tool, which is registered
 * by the subagent subsystem instead. Keeping the two apart is what lets each
 * statement stay true.
 *
 * `src/index.ts` hands the SCOPE list to the scope host as `names`, which is
 * where the visibility `deny` sets and the dispatch guard's scope come from. The
 * diagnostics face does NOT read either list — its scope segment reports the
 * live scope state, not a constant.
 *
 * {@link CherryToolEngine.definitions()} still spells each name inside its own
 * declaration — that literal is what the host registry receives — so the two
 * CAN drift. The contract suite's bidirectional-difference assertion is the
 * interceptor: a tool added, renamed or dropped on either side turns red
 * instead of leaving the published list silently wrong.
 */
export const CHERRY_TOOL_NAMES: readonly string[] = [
  'cherry_devices',
  'cherry_agents',
  'cherry_workspaces',
  'cherry_models',
  'cherry_sessions',
  'cherry_read',
  'cherry_events',
  'cherry_create',
  'cherry_send',
  'cherry_wait',
  'cherry_interactions',
  'cherry_tasks',
  'cherry_respond',
  'cherry_cancel',
  'cherry_pair',
  'cherry_unpair',
] as const

/**
 * Every tool name the SCOPE subsystem governs — the sixteen above plus the
 * experimental delegation tool, whose name the operator can rename.
 *
 * Two lists rather than one, because they answer different questions:
 * {@link CHERRY_TOOL_NAMES} is "what `registerCherryTools` registers", which the
 * contract suite asserts in both directions, while this one is "what an operator
 * can be excluded from". The subagent tool is registered by the SUBAGENT
 * subsystem, not by `registerCherryTools` — it exists only while an experimental
 * switch is on — so folding it into the first list would make that bidirectional
 * assertion describe a registration that never happens.
 *
 * Scope governs **by name**, not by ownership: the family tools and the
 * delegation tool are all in the same included registry, and the scope host's
 * per-agent `set` uses this list for both. That is why the delegation tool
 * defaults to `cherry_subagent`: an operator who excludes a workspace from the
 * bridge is not offered a way around it by the experiment.
 *
 * A FUNCTION rather than a constant because `subagent.toolName` is configurable
 * (SUB-04): the assembly builds this list from the name the config resolved, so
 * the governed set and the registered tool cannot drift apart when an operator
 * renames the tool.
 *
 * @param toolName - the delegation tool's registered name.
 * @returns the names the scope subsystem hides and guards.
 */
export function cherryScopeToolNames(
  toolName: string = CHERRY_SUBAGENT_TOOL_DEFAULT,
): readonly string[] {
  return [...CHERRY_TOOL_NAMES, toolName]
}

/**
 * Registers the whole `cherry_*` family — exactly the names in
 * {@link CHERRY_TOOL_NAMES}, which the contract suite asserts against this
 * function's own registrations.
 *
 * One seam: the caller supplies a {@link CherryToolRegistry} that it has
 * already included in `ctx.tools`; the definitions go there and
 * `ctx.tools.register` is never called (its `{ when }` option is gone).
 * Registration is all-or-nothing: a refusal rolls back the definitions already
 * added, so a failed mount leaves no half-registered family behind.
 *
 * The registration framework is deliberately thin because Tasks 9/10 extend it:
 * {@link defineCherryTool} is the ONE place a tool declaration is assembled, so
 * those tasks add mutating tools without touching the host seam.
 */
export function registerCherryTools(
  ctx: CherryToolsContext,
  deps: CherryToolsDeps,
  options: CherryToolEngineOptions = {},
  registry: CherryToolRegistry,
): () => void {
  return registerCherryToolsWithEngine(ctx, deps, options, undefined, registry).dispose
}

/**
 * The same registration, with the ENGINE it built handed back.
 *
 * Exists for TESTS: the engine's memory bookkeeping (the remembered command
 * bodies, the bounds they obey) is private to it on purpose, and the only
 * honest way to pin "bounded" and "dropped with the device" is to observe it
 * through this one seam instead of inferring it from retry outcomes that are
 * identical for an evicted entry and for one that never existed.
 *
 * Both this function and `export class CherryToolEngine` are SHIPPED names
 * (`src` is published on purpose, see AGENTS.md → Build facts), so they are a
 * compatibility commitment — which is why this seam is kept minimal.
 */
export function registerCherryToolsWithEngine(
  ctx: CherryToolsContext,
  deps: CherryToolsDeps,
  options: CherryToolEngineOptions = {},
  /**
   * An engine the ASSEMBLY already owns, reused instead of building one here.
   *
   * The subagent subsystem needs the same engine, and it must not depend on the
   * tools being registered: the scope subsystem hides these sixteen per
   * workspace (by default in every workspace), while a delegation is a separate
   * feature an operator can enable on its own. Sharing the instance is what
   * keeps those two lifecycles independent — and it is the reason the engine is
   * built in `apply` rather than inside the tool host's injection callback.
   */
  shared: CherryToolEngine | undefined = undefined,
  /**
   * The 0.3.0 registry the assembly has already included in `ctx.tools`. The
   * definitions go there; `ctx.tools.register` is not used (0.3.0 removed its
   * `{ when }` option, and 0.2.x support is no longer carried).
   */
  registry: CherryToolRegistry,
): { dispose: () => void; engine: CherryToolEngine | undefined } {
  const engine = shared ?? new CherryToolEngine(deps, options)
  const definitions = engine.definitions()
  const disposers: Array<() => void> = []
  try {
    for (const definition of definitions) disposers.push(registry.register(definition))
  } catch (error) {
    // Registration is all-or-nothing: a host that refuses the Nth definition
    // must not leave the first N-1 visible. The original failure is the one
    // worth reporting; a throw from a partial release must not replace it.
    for (const dispose of disposers.reverse()) {
      try {
        dispose()
      } catch {
        // Keep unwinding the rest, then rethrow the registration failure.
      }
    }
    throw error
  }
  return {
    engine,
    dispose: () => {
      for (const dispose of disposers) dispose()
    },
  }
}

/**
 * One tool declaration, in the exact shape the host registry consumes.
 *
 * This helper adds no result WRAPPER and this ticket adds no result-side
 * truncation (issue #161): a tool result is the MODEL's signal, and the peer is
 * the user's own Noise-authenticated desktop, so shortening the peer's
 * explanation costs the caller the text it acts on. The two result-text clamps
 * that DO exist are per-field product choices, not a log rule — `aggregateError`
 * (`message.slice(0, 200)` in `#assemblyFailed`) and `truncateErrorMessage`'s
 * 200-character diagnostics digest used by `projectMessageFailure`. The LOG
 * face is where boundedness is required (`failureText` / `clipText` in `src/text.ts`);
 * this ticket's sweep does not change tool output.
 */
function defineCherryTool(definition: {
  name: string
  description: string
  parameters: Record<string, unknown>
  execute(args: Record<string, unknown>, exec?: CherryToolExec): Promise<unknown>
  /**
   * Present only for a tool whose result carries something JSON cannot: the
   * image blocks `cherry_read` appends beside its snapshot (#307). Omitted
   * keeps the canonical JSON renderer.
   */
  render?(args: unknown, value: unknown): ToolContentBlock[]
}): CherryToolDefinition {
  return {
    name: definition.name,
    description: definition.description,
    parameters: definition.parameters as unknown as ToolParametersSchema,
    output: { schema: FREE_OUTPUT_SCHEMA, render: definition.render ?? jsonRender },
    execute: definition.execute,
  }
}

/**
 * A wait that OUR side stopped.
 *
 * Deliberately not one of the peer's four terminal statuses: the run did not
 * end, we stopped listening to it. Encoding our own cancellation as
 * `status: 'cancelled'` would tell a delegation's parent that the CHILD
 * cancelled itself, which is a different fact with a different remedy. The tool
 * face never passes a signal, so it can never see this — it exists for the
 * subagent delegation, whose parent owns the abort (issue #231, SUB-25).
 */
export class RunAbortedError extends Error {
  /**
   * The run the wait had attached to, when it had one.
   *
   * Carried out of the wait because the caller cancels the child on the way out
   * and the cache may not know the execution yet — a run cancelled a moment
   * after it started has an id in the RECEIPT and nothing in the stream.
   */
  readonly executionId: string | undefined

  constructor(executionId?: string) {
    super('the wait was aborted by the caller')
    this.name = 'RunAbortedError'
    this.executionId = executionId
  }
}
/**
 * The model a NEW session may name (#421): the 2.2.5 desktop takes an optional
 * `{modelId, providerId}` on `agent.sessions.create`.
 *
 * Two refusals happen BEFORE the wire, because both are cheaper and clearer
 * here than at the peer: half a pair names no model at all, and a peer that
 * never advertised `agentSessionModelSelection` takes a STRICT params object,
 * so sending the key is a protocol violation rather than an ignored extra.
 *
 * Returns `{}` when the caller named no model — the unchanged behaviour every
 * older desktop keeps.
 */
/**
 * The sentence every refusal of this kind opens with. Only the remedy after it
 * is per-call: creating a session and listing models want different advice, and
 * two independent leads would drift into two dialects of the same verdict.
 */
function modelSelectionUnsupportedMessage(remedy: string): string {
  return 'this desktop does not advertise session model selection (needs Cherry Studio 2.2.5+); ' + remedy
}

function sessionModelArgument(
  args: Record<string, unknown>,
  limits: EffectiveLimits,
): { model?: { modelId: string; providerId: string } } | { error: string; message: string } {
  const modelId = optionalString(args['modelId'])
  const providerId = optionalString(args['providerId'])
  if (modelId === undefined && providerId === undefined) return {}
  if (modelId === undefined || providerId === undefined) {
    return {
      error: 'model-pair-incomplete',
      message:
        '`modelId` and `providerId` must be passed together — the protocol has no half-model, ' +
        `and \`${modelId === undefined ? 'providerId' : 'modelId'}\` alone names nothing to run on`,
    }
  }
  if (limits.modelSelection !== true) {
    return {
      error: 'model-selection-unsupported',
      message: modelSelectionUnsupportedMessage(
        'omit `modelId`/`providerId` to create the session on its default model.',
      ),
    }
  }
  return { model: { modelId, providerId } }
}

/**
 * The `MODEL_UNAVAILABLE` receipt a 2.2.5 desktop answers when the chosen model
 * vanished between listing and creating (#421).
 *
 * Surfaced with the ids the caller sent: the code says WHAT failed, the ids say
 * WHICH model, and a caller that re-lists can see the pair is gone. Falling back
 * to the desktop default would create a session nobody asked for.
 */
function modelUnavailableVerdict(
  error: unknown,
  model: { modelId: string; providerId: string },
): Record<string, unknown> | undefined {
  if (failureReason(error) !== 'MODEL_UNAVAILABLE') return undefined
  return {
    error: 'MODEL_UNAVAILABLE',
    modelId: model.modelId,
    providerId: model.providerId,
    message: `the desktop no longer offers ${model.providerId}/${model.modelId}; list the models again and pick another`,
  }
}

/**
 * The six read tools — and, below them, the WHOLE sixteen-tool `cherry_*`
 * family THIS CLASS defines: seven READ-ONLY tools (Task 8's six plus
 * `cherry_models`), the read-only scheduled-task face (#381), six INTERACTIVE
 * ones (Task 9) and two MANAGEMENT ones (Task 10), plus the registration
 * framework they all share. Kept as one
 * class (rather than per-face closures) so the per-session and per-device state
 * the later faces add has an obvious home.
 *
 * SIXTEEN is the count for THIS CLASS, not for the plugin: `cherry_subagent` is
 * the seventeenth governed name and is defined in `subagentTool.ts`, outside this
 * class. Keep the two numbers apart — the family list in
 * {@link CHERRY_TOOL_NAMES} and the governed list in {@link cherryScopeToolNames}
 * are asserted against each other, and a header that counts one as the other
 * describes a list the code below does not build.
 */

export class CherryToolEngine {
  readonly #deps: CherryToolsDeps
  /**
   * Circuit-breaker for the parts walk. A LOCAL policy value, injectable so a
   * test can drive the bound low enough to prove that tripping it SURFACES
   * rather than silently truncating.
   */
  readonly #partsSafetyBound: number
  /** Externalized-content byte ceiling, injectable for the reason above. */
  readonly #externalizedByteCap: number
  /** Poll cadence for the interactive waiters (see `DEFAULT_WAIT_POLL_MS`). */
  readonly #waitPollMs: number
  /**
   * The subscription cache's latest IDLE revision per `<deviceId>\0<sessionId>`
   * — the source of `agent.messages.send`'s `expectedIdleRevision` (spec §4.2).
   * A cold cache is baselined from `agent.sessions.get`, so the value sent is
   * always one the peer itself reported.
   *
   * The DEVICE component is load-bearing: this engine is one instance shared by
   * every device in the pool, while a session id belongs to a peer. See
   * {@link CherryToolEngine.#cacheKey}.
   */
  readonly #revisionCache = new Map<string, string>()
  /**
   * The subscription cache's current ACTIVE execution per `<deviceId>\0
   * <sessionId>` — ONE source shared by `cherry_cancel`'s `expectedExecutionId`
   * and `cherry_respond`'s staleness triple, so the two can never disagree
   * about what is running. Device-scoped for the same reason as
   * {@link CherryToolEngine.#revisionCache}: execution ids are the peer's, and
   * a bare-sessionId key would let one desktop name another's run.
   */
  readonly #executionCache = new Map<string, string>()
  /**
   * The subscription cache's interaction snapshots, keyed `<deviceId>\0<sessionId>\0
   * <interactionId>`: the `expectedRevision`/`expectedExecutionId`/
   * `inputDigest` triple `cherry_respond` sends.
   *
   * AUTHORITY (adjudicated): `agent.interactions.list` is the AUTHORITATIVE
   * source for respond-eligibility snapshots — it is the peer's persisted,
   * four-state view, and it is the path that makes a card the peer never
   * streamed answerable at all. The real-time `interaction.updated` stream is
   * an ACCELERATOR/FRESHENER: it refreshes this cache without a round trip, so
   * the common case answers instantly, but nothing here may treat "not
   * streamed" as "not answerable". {@link CherryToolEngine.#interactionSnapshot}
   * implements exactly that order: fold the stream in first, then fall back to
   * ONE list query.
   */
  readonly #interactionCache = new Map<
    string,
    { revision: string; executionId: string; inputDigest: string }
  >()
  /**
   * The per-device cap on EACH of the three caches above.
   *
   * COUNTS, not bytes, and that is deliberate: every value here is a handful of
   * short strings the peer itself reported (a revision, an execution id, an
   * interaction triple), so the memory per entry is bounded by the protocol's
   * own field sizes rather than by anything this engine decides. A count cap is
   * therefore a real bound on the maps, not a proxy for one, and it needs no
   * bookkeeping to stay true.
   */
  readonly #cacheEntriesPerDevice: number
  /**
   * One cached parts page's size ceiling and the device's whole byte budget
   * (issue #15) — see {@link MESSAGE_CACHE_ENTRY_BYTES} and
   * {@link MESSAGE_CACHE_BYTES_PER_DEVICE}. Both injected, so the bounds are
   * policy rather than magic numbers scattered through the store below.
   */
  readonly #messageCacheEntryBytes: number
  readonly #messageCacheBytesPerDevice: number
  /**
   * The process-wide gate over `{ref}` assembly (issue #39) — one slot per ref
   * being read, shared by every tool call and every device this engine serves.
   */
  readonly #contentGate: ContentReadGate
  /**
   * Content reads IN FLIGHT, keyed by the request they answer (#365).
   *
   * Two callers can ask for the same `{ref}` in the same step — two
   * `cherry_read` calls over one session is a legal thing for a model to do —
   * and without this each of them paginated the same 24 KiB slices again. A
   * second caller now waits for the read already running instead. It is a
   * de-duplicator, NOT a cache: the entry is dropped the moment the read
   * settles, so a later read re-walks and re-certifies (see
   * {@link CherryToolEngine.#readExternalized}).
   *
   * The value is the DECODED TEXT, not the bytes, and the outer key is the
   * CONNECTION, not the device id (#367). Text because the decode belongs
   * inside the gate's slot — see {@link CherryToolEngine.#walkExternalized} —
   * and because a string is immutable, so a joiner cannot alter what another
   * caller is about to read. The connection because a PATCH that changes the
   * address or `enabled` — and a forget or a remember — EVICTS the pooled one:
   * a walk on the old socket must not answer a caller dialing the new one.
   */
  readonly #contentWalks = new WeakMap<DeviceConnection, Map<string, Promise<string>>>()

  /**
   * Connections whose peer refused the `agent.tasks.*` probe (#381).
   *
   * Keyed by the CONNECTION INSTANCE and cleared when that connection goes
   * offline: the latch is per connection GENERATION (ADR-0001 rule 2), and a
   * reconnect does NOT build a new object — `connectionFor` is a pool and
   * `#tryEstablish` recurses on the same instance — so the reset has to be
   * explicit (see `#watchConnection`). A WeakSet, because a dropped connection
   * must not be kept alive by the answer it once gave.
   */
  readonly #tasksUnsupported = new WeakSet<DeviceConnection>()
  /**
   * Methods answered `-32601` (never registered) on a connection. Kept apart
   * from `#tasksUnsupported`: `-32601` is a fact about ONE method, not the
   * whole `agent.tasks.*` face, and a desktop may serve only part of it.
   */
  readonly #tasksMissingMethods = new WeakMap<DeviceConnection, Set<string>>()

  /**
   * Connections already told that their operator's `defaultModel` cannot be
   * honoured (#426). ONE warn per pooled connection: a delegation loop would
   * otherwise repeat the same sentence on every run. Deliberately NOT cleared on
   * reconnect (unlike `#tasksUnsupported`, whose latch withholds a FEATURE): a
   * suppressed log line costs nothing, and clearing this one would re-warn on
   * every drop of a flapping link.
   */
  readonly #modelSkipWarned = new WeakSet<DeviceConnection>()
  /**
   * The `maxBytes` one `agent.content.read` slice asks for
   * ({@link CONTENT_READ_MAX_BYTES} in production; injectable so a test can
   * reach a walk's second slice, see `CherryToolEngineOptions`).
   */
  readonly #contentReadSliceBytes: number
  /** Per-call image count/byte budget for `cherry_read(includeImages: true)`. */
  readonly #readImagesPerCall: number
  readonly #readImageBytesPerCall: number
  /**
   * The parts pages already walked, keyed `<deviceId>\0<messageId>`.
   *
   * WHAT IS HELD is the RESULT of `agent.parts.list` — the raw part records plus
   * the walk's verdict — NOT the projection built from it. Every face projects
   * through {@link CherryToolEngine.#projectMessage}, so a hit skips that
   * message's `agent.parts.list` walk and then runs the ordinary projection loop
   * over the cached records: every `{ref}` is still fetched and sha256-verified
   * on every read.
   *
   * THAT IS THE WHOLE ARGUMENT. A message revision fences the parts RECORDS the
   * peer serves — its own `agent.parts.list` raises `REVISION_EXPIRED` for a
   * stale `messageRevision` — and says nothing about the content store behind a
   * `{ref}`. Caching the PROJECTION would therefore serve text the peer has
   * since corrupted, turning a `ContentIntegrityError` into a confident answer.
   * Caching the RECORDS re-resolves the content on every hit, so the integrity
   * guarantee is untouched and the staleness class is exactly the peer's own,
   * with no new one. The trade-off is stated rather than hidden: externalized
   * content still costs its `agent.content.read` walk on every read (the 2.1.6
   * common case); what the cache saves is the list walk.
   *
   * NEVER CACHED (each is a correctness or a permanence argument, not a memory
   * one):
   *
   *  - a row with an EMPTY revision — there is no fence to trust, so the entry
   *    could never be validated against anything;
   *  - a TRUNCATED page — the walk stopped early (the circuit breaker, or a
   *    wait answer's deadline), so the list is short. Remembering it would make
   *    a transient short walk permanent; the refusal is reason-blind;
   *  - a page above {@link MESSAGE_CACHE_ENTRY_BYTES} — walked fresh every time
   *    rather than allowed to crowd out every other message.
   *
   * EVERYTHING ELSE MAY BE HELD — including a message whose parts failed to
   * resolve. That degradation happens at PROJECTION time: the cached records
   * are still the peer's complete answer, the next read re-attempts every part,
   * and an incomplete projection is no longer a reason to forget a good list.
   *
   * BYTES, not entries: a part record carries inline text (bounded only by the
   * paste the user made) and a `{ref}` descriptor, so a count cap would bound
   * the map without bounding its memory. {@link CherryToolEngine.#deviceMessageCacheBytes}
   * carries the running total, maintained ONLY by
   * {@link CherryToolEngine.#dropCachedMessage} (every removal) and by the
   * insert/refresh arithmetic in
   * {@link CherryToolEngine.#rememberPartsPage}, so it cannot drift from the
   * map.
   */
  readonly #messageCache = new Map<
    string,
    { revision: string; bytes: number; page: CherryPage<Record<string, unknown>> }
  >()
  /**
   * The running byte total of {@link CherryToolEngine.#messageCache}, per
   * device. Kept beside the map rather than recomputed on eviction: summing a
   * device's entries on every insert would make a long session quadratic.
   * A device with no live entry has its key REMOVED (not zeroed), so the map
   * describes exactly the devices that hold cache memory.
   */
  readonly #deviceMessageCacheBytes = new Map<string, number>()
  /**
   * Connections whose state channel this engine already joined.
   *
   * `connect()` is called on EVERY tool entry point, so the watch is installed
   * from there — and this set is what makes installing it idempotent. Without
   * it every `cherry_read` would add another listener to the same connection
   * for the life of the process, and a device going offline once would fire N
   * invalidations. Keyed by the CONNECTION (not the device) so a re-built
   * connection after `evict` is watched afresh; weak so an evicted instance is
   * not pinned by bookkeeping.
   */
  readonly #watchedConnections = new WeakSet<DeviceConnection>()
  /**
   * The EXACT command body emitted for each (device, caller id, method), so a
   * lost reply can be recovered by receipt (issues #115, #118).
   *
   * Keyed `<deviceId>\0<commandId>`, exactly like every other engine cache. The
   * value is a {@link RememberedCommand}: the METHOD it was minted for, the
   * caller-owned FINGERPRINT a retry must match, and the BODY the retry
   * replays verbatim. The fingerprint is what must MATCH — a same-id call whose
   * arguments differ is not a retry of this command at all, and is refused
   * locally rather than sent. The body is what must be REPLAYED, derived
   * fields included: that is the whole point, because those fields are the ones
   * a retry cannot re-derive the same way.
   *
   * Three tools remember: `agent.messages.send` (the baseline it quoted),
   * `agent.interactions.respond` (the staleness triple) and
   * `agent.executions.cancel` (the execution it was told to abort). Two of
   * them run PRE-CHECKS before composing a body — respond's
   * `unknown-interaction`, cancel's `no-active-execution`/`execution-mismatch` —
   * and after a lost reply those pre-checks are usually the first thing the
   * retry meets, because the first attempt is what SETTLED the interaction and
   * ENDED the run. So a caller-supplied id is consulted BEFORE any derivation:
   * a remembered retry is an answer, not a fresh call.
   *
   * WHAT IS REMEMBERED: only CALLER-SUPPLIED ids. An auto-generated uuid is a
   * one-shot identity — nobody can retry it, so an entry for it is pure leak.
   * The entry is written the moment the command is ISSUED, before the reply is
   * awaited: a reply lost on the wire must not cost the only copy of the bytes
   * the peer's ledger will accept.
   *
   * Which body an id holds: the LATEST attempt issued for it — the first
   * attempt, or the self-heal's fresh-uuid retry when one ran. After a heal, a
   * same-id retry is therefore answered with the peer's conflict, deliberately:
   * replaying the ledger's rejected receipt would re-run the healed admission
   * and duplicate the run, and a conflict is the safer failure.
   *
   * Bounded FIFO, per device; dropped when the PAIRING is invalidated (unpair,
   * identity-mismatch) but KEPT across an ordinary reconnect — see
   * {@link COMMAND_BODY_ENTRIES_PER_DEVICE} and
   * {@link CherryToolEngine.#forgetDevice}.
   */
  readonly #commandBodies = new Map<string, RememberedCommand>()
  /** The per-device cap on {@link CherryToolEngine.#commandBodies}. */
  readonly #commandBodyEntriesPerDevice: number
  constructor(deps: CherryToolsDeps, options: CherryToolEngineOptions = {}) {
    this.#deps = deps
    this.#partsSafetyBound = Math.max(
      1,
      Math.floor(options.partsSafetyBound ?? DEFAULT_PARTS_SAFETY_BOUND),
    )
    this.#externalizedByteCap = Math.max(
      1,
      Math.floor(options.externalizedByteCap ?? MAX_EXTERNALIZED_BYTES),
    )
    this.#waitPollMs = Math.max(1, Math.floor(options.waitPollMs ?? DEFAULT_WAIT_POLL_MS))
    this.#cacheEntriesPerDevice = Math.max(
      1,
      Math.floor(options.cacheEntriesPerDevice ?? CACHE_ENTRIES_PER_DEVICE),
    )
    this.#messageCacheEntryBytes = Math.max(
      1,
      Math.floor(options.messageCacheEntryBytes ?? MESSAGE_CACHE_ENTRY_BYTES),
    )
    this.#messageCacheBytesPerDevice = Math.max(
      1,
      Math.floor(options.messageCacheBytesPerDevice ?? MESSAGE_CACHE_BYTES_PER_DEVICE),
    )
    this.#commandBodyEntriesPerDevice = Math.max(
      1,
      Math.floor(options.commandBodyEntriesPerDevice ?? COMMAND_BODY_ENTRIES_PER_DEVICE),
    )
    this.#contentGate = new ContentReadGate(options.contentReadConcurrency ?? DEFAULT_CONTENT_READ_CONCURRENCY)
    this.#contentReadSliceBytes = Math.max(
      1,
      Math.floor(options.contentReadSliceBytes ?? CONTENT_READ_MAX_BYTES),
    )
    this.#readImagesPerCall = Math.max(
      0,
      Math.floor(options.readImagesPerCall ?? DEFAULT_READ_IMAGES_PER_CALL),
    )
    this.#readImageBytesPerCall = Math.max(
      0,
      Math.floor(options.readImageBytesPerCall ?? DEFAULT_READ_IMAGE_BYTES_PER_CALL),
    )
  }

  definitions(): CherryToolDefinition[] {
    return [
      this.#devicesTool(),
      this.#agentsTool(),
      this.#workspacesTool(),
      this.#modelsTool(),
      this.#sessionsTool(),
      this.#readTool(),
      this.#eventsTool(),
      // The interactive face (Task 9), and the read-only task face, which is
      // grouped here because it also requires a device selector.
      this.#createTool(),
      this.#sendTool(),
      this.#waitTool(),
      this.#interactionsTool(),
      this.#tasksTool(),
      this.#respondTool(),
      this.#cancelTool(),
      // The management face (Task 10).
      this.#pairTool(),
      this.#unpairTool(),
    ]
  }

  // -------------------------------------------------------------------------
  // Device resolution
  // -------------------------------------------------------------------------

  /**
   * Resolves `device` to a live connection, or returns the structured verdict
   * the caller must report. Ambiguity is NOT an error throw (controller ruling
   * ⑤): the candidate list is the answer. A MISS is a verdict too — see
   * {@link CherryDeviceNotFound} — and it carries the ids the caller could have
   * meant so the answer stays actionable.
   *
   * ASYNC because of the `connecting` wait below: the pool dials on first touch
   * and on every reconnect, so a tool called in that window used to be refused
   * for a connection that comes up a moment later (issue #99).
   */
  async #resolve(
    device: string,
  ): Promise<ResolvedDevice | CherryAmbiguousDevice | CherryDeviceNotFound | CherryDeviceUnavailable> {
    const resolution: DeviceResolution = this.#deps.store.resolve(device)
    if ('ambiguous' in resolution) {
      return { error: 'ambiguous-device', device, candidates: resolution.ambiguous }
    }
    if ('notFound' in resolution) return this.#notFoundVerdict(device)

    const connection = this.#deps.connect(resolution.deviceId)
    // EVERY tool that names a device comes through here, so this is where the
    // device's state channel is joined — once per CONNECTION, see
    // {@link #watchConnection}. It is installed BEFORE the state check: the
    // transition this exists for can land while the device is already offline,
    // and the watch must be in place from the first call either way.
    this.#watchConnection(resolution.deviceId, connection)
    // `connecting` is an attempt IN FLIGHT, not a verdict (issue #99): the pool
    // dials on first touch and on every reconnect, so refusing here used to
    // report a failure about a connection that comes up a moment later. Wait for
    // that attempt — bounded, and never starting one — then judge the state it
    // settled on. Every other non-connected state is answered at once: no wait
    // can change `offline` (parked in backoff), `disabled` or
    // `identity-mismatch`, and waiting would only delay the answer.
    const state =
      connection.state === 'connecting'
        ? await connection.waitForSettled(this.#deps.deviceSettleWaitMs ?? DEVICE_SETTLE_WAIT_MS)
        : connection.state
    if (state !== 'connected') {
      // The established Task 5 shape: the tool never dials implicitly, and the
      // caller gets the same `{device, state}` verdict the RPC layer throws.
      return { error: 'device-unavailable', device: resolution.deviceId, state }
    }
    return { record: resolution, connection }
  }

  /**
   * The quarantined-archive verdict, or `undefined` for a healthy store.
   *
   * Consulted BEFORE any resolution, because a quarantined store's empty view
   * makes every downstream answer a lie: `resolve` cannot find a device that IS
   * paired (the archive is unreadable), so it reports a miss — and a caller
   * reasonably concludes the device is not paired, about a store that still
   * holds its access token on disk. The probe is a cheap readonly field read on
   * the store, and it is deliberately checked on every device-dependent entry
   * point rather than once at registration: the archive can go bad while the
   * process is running.
   */
  #quarantineVerdict(): CherryArchiveQuarantined | undefined {
    const info = this.#deps.store.quarantineInfo()
    if (info === undefined) return undefined
    return {
      error: 'archive-quarantined',
      guidance: QUARANTINE_RECOVERY,
      archive: info.file,
      ...(info.corruptPath === undefined ? {} : { preservedAs: info.corruptPath }),
    }
  }

  /** True when `#resolve` answered with a structured verdict instead of a link. */
  #isVerdict(
    resolved: ResolvedDevice | CherryAmbiguousDevice | CherryDeviceNotFound | CherryDeviceUnavailable,
  ): resolved is CherryAmbiguousDevice | CherryDeviceNotFound | CherryDeviceUnavailable {
    return 'error' in resolved
  }

  /**
   * Resolve-or-verdict: every non-`cherry_devices` tool needs a live link.
   *
   * `connecting` is waited out inside {@link #resolve} first, so the
   * `DeviceUnavailableError` below is only ever raised for a state the wait
   * could not improve on (bounded by `deviceSettleWaitMs`).
   *
   * The failure faces are deliberately DIFFERENT (controller ruling ⑤): an
   * ambiguous selector and a MISS are ANSWERS — the candidate list, or the
   * known ids, returned in band, because the caller can act on them — while a
   * non-connected device is the §6 `DeviceUnavailableError` the established
   * error face already defines.
   *
   * A miss cannot ride in band here: a non-`cherry_devices` tool has nothing to
   * do without a device, and returning a not-found OBJECT from a tool whose
   * result is consumed as data would be mistaken for one. It throws instead.
   * `cherry_devices` does not come through this method — it goes through
   * {@link #selectRecords}, which returns the verdict in band.
   */
  async #requireConnection(device: string): Promise<ResolvedDevice | CherryAmbiguousDevice> {
    const resolved = await this.#resolve(device)
    if (!this.#isVerdict(resolved)) return resolved
    if (resolved.error === 'ambiguous-device') return resolved
    if (resolved.error === 'not-found') {
      const known = resolved.known.length === 0 ? 'none' : resolved.known.join(', ')
      throw new Error(
        `no paired device matches "${device}"; known device ids: ${known}`,
      )
    }
    throw new DeviceUnavailableError(resolved.device, resolved.state)
  }

  /**
   * The connection-plus-record pair, or the verdict to return verbatim. Lets
   * each tool's body read as `resolved.link ?? resolved.verdict` without
   * repeating the discriminant dance.
   *
   * The quarantine check comes FIRST: it is the strongest statement available
   * (the device set itself is unknowable), and letting resolution run would
   * replace it with a weaker, wrong one — a miss under a READ-ONLY archive
   * would describe a store that still holds a valid token as "no such device".
   */
  async #linkOr(device: string): Promise<
    | { link: ResolvedDevice; verdict?: undefined }
    | { link?: undefined; verdict: CherryAmbiguousDevice | CherryArchiveQuarantined }
  > {
    const quarantined = this.#quarantineVerdict()
    if (quarantined !== undefined) return { verdict: quarantined }
    const resolved = await this.#requireConnection(device)
    if ('error' in resolved) return { verdict: resolved }
    return { link: resolved }
  }

  /**
   * The settings page's candidate source (#260): the agents on a device, and —
   * when `agentId` names one — that agent's workspaces.
   *
   * WHY IT IS A METHOD HERE AND NOT A TOOL OF ITS OWN. The page needs exactly the
   * two capabilities the read tools already have: the shared device resolution
   * (`#resolve`, including the `connecting` wait and the quarantine precedence)
   * and the page-aggregating walk (`#aggregate`). Both are private to this
   * engine, and the HTTP face has no RPC channel at all — so a route that built
   * its own requests would grow a SECOND pagination, timeout and error story
   * beside the one every tool uses. This is the one seam; the route only maps
   * its answer onto a body.
   *
   * THE VERDICTS RIDE IN BAND, and that is deliberate. `#requireConnection`
   * THROWS `DeviceUnavailableError` for a non-connected device, which is right
   * for a tool whose result is consumed as data and wrong here: all four device
   * verdicts mean the same thing to a dropdown ("candidates unavailable right
   * now"), so an exception would turn each of them into a 500 on the way out.
   * `#resolve` answers all four — including `not-found`, whose `known` list
   * `#requireConnection`'s plain `Error` cannot carry — so it is used directly
   * rather than through `#linkOr`.
   *
   * PEER ERRORS ARE NOT TRANSLATED. A refusal, a request timeout and a
   * transport failure propagate as themselves; the stable string codes the
   * HTTP face reports (`peer-refused` / `peer-timeout` / `transport`) belong to
   * that face, and classifying here would give the plugin two classifications
   * of one error.
   *
   * The walk has NO caller bound: the endpoint takes no `limit`, a dropdown
   * wants everything the device has, and the aggregate's own safety breaker is
   * what stops a pathological list. A stop is therefore always attributed
   * `'safety-bound'` — honest, because a caller cannot widen it.
   */
  async listTargets(device: string, agentId?: string): Promise<SubagentTargetsOutcome> {
    // Quarantine FIRST: a quarantined archive serves an EMPTY view, so every
    // selector below would miss and this would answer `not-found` about a store
    // that still holds valid pairings.
    const quarantined = this.#quarantineVerdict()
    if (quarantined !== undefined) return quarantined

    const resolved = await this.#resolve(device)
    if (this.#isVerdict(resolved)) return resolved
    const { connection } = resolved

    const walk = { limit: MAX_AGGREGATE_LIMIT }
    const agentPage = await this.#walkAgents(connection, walk)
    const truncated: SubagentTargetsListName[] = agentPage.truncated ? ['agents'] : []

    const listing: SubagentTargetsListing = {
      agents: projectTargetAgents(agentPage.items),
    }

    if (agentId !== undefined) {
      const workspaceWalk = await this.#walkWorkspaces(connection, agentId, walk)
      if (workspaceWalk.page.truncated) truncated.push('workspaces')
      listing.workspaces = projectTargetWorkspaces(workspaceWalk.page.items)
      listing.systemWorkspace = workspaceWalk.systemWorkspace
    }

    if (truncated.length > 0) {
      // Both walks share one bound and one breaker, so a stop has one reason
      // between them; `lists` is what says WHICH list was cut.
      listing.truncated = { lists: truncated, reason: agentPage.truncationReason ?? 'safety-bound' }
    }
    return listing
  }

  /**
   * The models a delegation may name on one device (#426) — the settings page's
   * picker source, and NOT a second `cherry_models`: its `limit` IS the picker's
   * page size, so `truncated` means "more than a dropdown shows" rather than the
   * protocol ceiling, and `unsupported` is a KIND so the page can show a note
   * instead of an error.
   */
  async listModels(device: string, agentId: string): Promise<SubagentModelsOutcome> {
    const quarantined = this.#quarantineVerdict()
    if (quarantined !== undefined) return quarantined

    const resolved = await this.#resolve(device)
    if (this.#isVerdict(resolved)) return resolved
    const { connection } = resolved
    // The gate is the hello BIT, exactly as `cherry_models` has it: a peer
    // without it rejects `model` outright, so the picker must not offer one.
    if (connection.limits.modelSelection !== true) return { kind: 'unsupported' }

    const page = await this.#walkModels(connection, { agentId }, {
      limit: SUBAGENT_MODEL_PICKER_PAGE,
      maxPerPage: SUBAGENT_MODEL_PICKER_PAGE,
    })
    // The bit is authoritative for CREATE; this method is separate and a peer in
    // between can advertise one without serving the other. Same verdict either
    // way, so the page shows one note instead of two stories.
    if (page === undefined) return { kind: 'unsupported' }
    return {
      kind: 'models',
      models: projectModelOptions(page.items),
      ...(page.truncated ? { truncated: true } : {}),
    }
  }

  /**
   * The `{ notFound: true }` member of a store resolution as the tool-face
   * verdict, with the ids the caller could have meant.
   */
  #notFoundVerdict(device: string): CherryDeviceNotFound {
    return {
      error: 'not-found',
      device,
      known: this.#deps.store.list().map((record) => record.deviceId),
    }
  }

  // -------------------------------------------------------------------------
  // Pagination: the aggregate/clamp discipline (controller ruling ②)
  // -------------------------------------------------------------------------

  /**
   * Walks pages until `limit` items are collected or the peer runs out,
   * clamping EVERY page to the byte-safe page budget.
   *
   * TWO clamps bound every page request. `limits.pageItems` is the
   * peer-negotiated COUNT cap (the protocol's single-page hard limit, whatever
   * the caller asks for), and `maxPerPage` is the plugin's own WIRE-SAFETY
   * clamp: one JSON-RPC record may not exceed `remoteLimits.recordBytes`
   * (64 KiB), the desktop's `pageOf` budgets pages by count alone (deployed
   * 2.1.6 and earlier; byte-budgeted upstream main as of #21854, unreleased),
   * and a page of fat inline items is a record the transport answers by
   * killing the connection. The clamps live in `defaults.ts` with their
   * derivation; the effective page size is whichever of the two is smaller.
   *
   * `limit` is a CALLER contract, and reaching it is reported as
   * `truncationReason: 'limit'`. `safetyBound` is different in kind: it is an
   * internal circuit-breaker against a peer that never terminates, and tripping
   * it is ALWAYS surfaced (`truncationReason: 'safety-bound'` plus the
   * stop-point cursor) — a walk never stops early and reports success.
   *
   * A page whose `items` are not all records is PROJECTED: every list face
   * runs through `arrayOf`, which keeps the records and drops the rest (an
   * item that is not an object cannot be an entry of anything this layer
   * renders). Dropping is the only option for a mid-walk page, but it must
   * never be SILENT, because a dropped item is a short answer that otherwise
   * reads exactly like a complete one:
   *
   *  - one bounded `console.warn` per WALK, naming the method and the number of
   *    dropped items — never their contents, which are peer-supplied payload;
   *  - a TERMINAL page (`nextCursor: null`) that offered items and had ALL of
   *    them dropped is a contradiction: the peer says the walk is over and
   *    simultaneously retracts everything on its last page. It is thrown with
   *    the exact diagnosis — same family as the stuck-cursor refusal — rather
   *    than returned as `truncated: false` with a hole in it.
   *
   * A page whose `items` is not an ARRAY at all — wrong type, or absent — is a
   * PROTOCOL violation rather than an empty page (`pageOf` types the field
   * `array`, and a page with nothing to say says `items: []`), and it is
   * refused on EVERY page, terminal or not (issue #46). The terminal case is
   * the loud one (a whole last page vanishes into `truncated: false`), but the
   * mid-walk case was quieter still: `arrayOf` counted no drops — there was no
   * array to compare against — so the walk skipped a page-shaped hole with no
   * warning at all and reported a short answer as complete. Neither is
   * tolerated, because neither can be attributed to the caller's `limit` or to
   * a legitimate transition, and the diagnosis names the shape it got
   * (`missing`, `null`, `string`, …) so an operator can tell a broken peer from
   * a broken proxy. The throw is placed BEFORE the dropped bookkeeping: with no
   * array there is no drop count to report, and the one diagnostic that
   * matters must not be preceded by a misleading warning.
   *
   * An EMPTY page with a non-null `nextCursor` is legal progress while the
   * cursor advances: the desktop's pinned-list walk answers exactly
   * `{items: [], nextCursor: 'entity:'}` when a pin anchor is unpinned or
   * deleted between two requests (the pin→entity section transition). What is
   * a FAULT is a walk that makes no progress: the same cursor again (stuck),
   * three CONSECUTIVE empty pages (a peer that answers empty pages forever), or
   * {@link MAX_AGGREGATE_PAGES} (the backstop). Each is thrown, never reported
   * as a completed walk.
   *
   * `resume` (issue #26) is where the walk BEGINS, and it is the one optional
   * trailing parameter: `cursor` seeds the first request with a peer page
   * position, `anchor` makes the walk start cursorless and DISCARD items until
   * `idOf` reports the anchor id — the anchor itself is not collected, and
   * collection starts at the item after it. An `anchor` scan cannot be told to
   * the peer (no protocol cursor means "after message X"), which is why it is a
   * local scan. EVERY guard above stays in force during it: a page that does
   * not hold the anchor is discarded WHOLE and the walk goes on, `emptyPages`
   * keeps counting the RAW page (a discarded non-empty page is progress, not an
   * empty-page run), and the stuck/cycle/backstop checks are untouched. Two
   * failures are specific to a scan, and both are LOUD rather than a short
   * result that reads complete: the peer's terminal page arriving with the
   * anchor still unfound (it is gone), and {@link MAX_ANCHOR_SCAN_PAGES} pages
   * spent without finding it. The ceiling counts COLLECTED items, so a scan's
   * discarded pages do not spend the caller's `limit`.
   *
   * `deadline` (issue #21) is the ANSWER's own budget, and it is the one bound
   * that stops the walk GRACEFULLY: a spent budget returns what was collected
   * with `'deadline'` as the reason and the page position it was about to ask
   * for as the stop point. Every other bound here either throws (a peer fault)
   * or returns a caller-attributed truncation; this one returns a TIME
   * attribution, because neither the caller nor the peer did anything wrong.
   * The budget is re-judged BEFORE each request (so a spent one is not spent on
   * the wire) and is handed to the request itself, where the transport clamps
   * the request's own timeout to it and refuses to wait past it for a reconnect.
   */
  async #aggregate<T>(
    connection: DeviceConnection,
    method: string,
    params: Record<string, unknown>,
    extract: (
      page: Record<string, unknown>,
    ) => { items: T[]; nextCursor: unknown; dropped?: number; notAnArray?: string },
    walk: AggregateWalk<T>,
  ): Promise<CherryPage<T>> {
    const {
      limit,
      safetyBound = MAX_AGGREGATE_LIMIT,
      maxPerPage = LIST_PAGE_CLAMP,
      resume,
      deadline,
    } = walk
    const negotiated = Math.max(1, Math.floor(connection.limits.pageItems || PAGE_ITEMS_FALLBACK))
    // The byte-safe clamp intersects the negotiated one: a peer that already
    // pages smaller keeps its size, and no page request ever exceeds either.
    const pageItems = Math.min(negotiated, Math.max(1, Math.floor(maxPerPage)))
    // `limit` may be Infinity (a walk with NO caller bound), so the two
    // ceilings are intersected rather than maxed: the effective stop is
    // whichever binds first, and Infinity simply never binds.
    const aggregate = Math.max(1, Math.floor(limit))
    const bound = Math.max(1, Math.floor(safetyBound))
    const ceiling = Math.min(aggregate, bound)
    // WHICH ceiling the stop is attributed to. The caller's limit is the
    // constraint only when it is STRICTLY below the safety bound; at or above
    // it, the walk stops because of the internal breaker, and saying 'limit'
    // would tell the caller "you asked for this many" about a bound they never
    // set. The equality case is the one that matters: `limit === safetyBound`
    // must read as 'safety-bound', because that is the only reason the walk is
    // not allowed to continue. An unbounded walk (`limit: Infinity`) is always
    // the safety bound.
    const bindsCallerLimit = aggregate < bound
    const items: T[] = []
    // WHERE THE WALK BEGINS. A `cursor` resume seeds the FIRST request; an
    // `anchor` resume starts cursorless (there is no protocol cursor for
    // "after message X") and scans forward until it has met its anchor.
    let cursor: string | undefined = resume?.kind === 'cursor' ? resume.cursor : undefined
    // The anchor still owed an id, or `undefined` once collection started. The
    // scan below only ever compares ids, never the peer's cursor format.
    let pendingAnchor: string | undefined = resume?.kind === 'anchor' ? resume.messageId : undefined
    let scannedPages = 0
    let emptyPages = 0
    // Non-record items this walk dropped. Reported ONCE for the walk (the
    // warning says WHICH method, which a per-page line would repeat), and
    // consulted again on a terminal page (see the fail-loud check below).
    let droppedTotal = 0
    // Every cursor this walk has been HANDED back, so a loop of any length is
    // caught: the advance check below can only see a cursor that repeats
    // IMMEDIATELY, and a longer cycle (A → B → A) would otherwise spin to the
    // page backstop — thousands of RPCs spent to learn what one Set lookup
    // answers on the second visit. Bounded by the backstop for the same reason.
    const seen = new Set<string>()

    for (let pages = 0; ; pages += 1) {
      // THE ANSWER'S OWN BUDGET, judged BEFORE the request rather than instead
      // of one: a spent deadline must not spend an admission, a round trip and
      // a reconnect wait on a request whose answer could not be used. Re-judged
      // here on every page for the same reason the transport re-judges it after
      // its pacing admission — every wait in between is charged to the budget.
      //
      // ORDERED BEFORE THE CEILING CHECK on purpose: when the budget and the
      // caller's `limit` bind at the same item, `'deadline'` is reported. Both
      // are true, but the deadline is the one that would stop the NEXT answer
      // too, and `'limit'` would send the caller to raise a bound that cannot
      // help. (Neither is wrong to re-ask: the stop point is emitted either way.)
      if (deadline !== undefined && deadline.expired()) {
        return this.#truncated(items, 'deadline', cursor)
      }
      if (items.length >= ceiling) {
        // Which ceiling stopped it decides how the caller reads the result.
        //
        // BOUNDARY (honest, not exact): `'limit'` is ALSO reported when the
        // caller's limit lands exactly on the peer's last item — at that point
        // the two cases are indistinguishable from here, because the walk
        // stops before it ever learns whether a further page existed. The
        // conservative reading is the right one for a caller: "there may be
        // more" is safe to re-ask, whereas a false "complete" is not.
        return this.#truncated(items, bindsCallerLimit ? 'limit' : 'safety-bound', cursor)
      }
      if (pages >= MAX_AGGREGATE_PAGES) {
        throw new Error(
          `${method} did not terminate within ${MAX_AGGREGATE_PAGES} page(s) for ${JSON.stringify(params)}`,
        )
      }
      // A SCAN is bounded too, and far tighter: it exists to walk back to a
      // message this bridge itself handed out, so a walk that cannot find it
      // within {@link MAX_ANCHOR_SCAN_PAGES} pages is chasing a session it
      // should not chase. Thrown, like every other bound.
      if (pendingAnchor !== undefined && scannedPages >= MAX_ANCHOR_SCAN_PAGES) {
        throw new Error(
          `${method}: could not find resume anchor message ${JSON.stringify(pendingAnchor)} within ` +
            `${MAX_ANCHOR_SCAN_PAGES} page(s) for ${JSON.stringify(params)}`,
        )
      }
      const request: Record<string, unknown> = {
        ...params,
        // The per-page clamp: never more than one page's worth, whatever the
        // remaining aggregate says.
        //
        // A SCAN asks for a FULL page regardless (review P3-1). While the anchor
        // is still owed nothing is collected, so `ceiling - items.length` would
        // be the CALLER's remaining `limit` — and a caller resuming with
        // `limit: 1` (the documented "walk it in successive answers" pattern)
        // would then walk the history ONE ITEM PER PAGE, spending
        // {@link MAX_ANCHOR_SCAN_PAGES} on a history a full page reaches in
        // dozens. The scan's items are discarded either way, so the wider page
        // costs nothing and is what the page bound is derived against.
        limit: pendingAnchor === undefined ? Math.min(ceiling - items.length, pageItems) : pageItems,
      }
      if (cursor !== undefined) request['cursor'] = cursor
      let result: Record<string, unknown>
      try {
        result = (await connection.rpc.request(
          method,
          request,
          deadline === undefined ? undefined : { deadline: deadline.instant },
        )) as Record<string, unknown>
      } catch (error) {
        // A request that died OF THE BUDGET is a STOP, not a failure: the
        // transport reports the spent deadline as one of these two classes
        // (its own request timeout, or a refused replay), and both mean "no
        // further attempt was possible", not "the peer or the link misbehaved".
        // Converting them is what keeps the content already collected — a
        // timeout answer exists to hand back partial content, so turning it
        // into the stub receipt would throw away the very thing it promises.
        //
        // NOTHING ELSE is converted, deliberately: a peer refusal, an offline
        // device or an integrity failure after the deadline is still a real
        // verdict about something else, and reporting it as `'deadline'` would
        // send the caller looking at their own clock.
        if (deadline !== undefined && deadlineExhaustion(error)) {
          return this.#truncated(items, 'deadline', cursor)
        }
        // A PERMANENT peer refusal (issue #105) grows its advice HERE, at the
        // one seam every paged walk's refusals pass through, and ONLY the
        // `details.retryable: false` shape: a walk has no retry of its own to
        // reason about, and the caller is the party that must change the
        // request. The error object, its reason and its `data` are unchanged.
        throw withPeerRefusalHint(error)
      }
      const extracted = extract(result)
      // THE PAGE'S OWN SHAPE (issue #46), judged on EVERY page — terminal or
      // not — and before anything is counted or collected. A missing or
      // non-array `items` is not "an empty page": the protocol types the field
      // as an array, so a page with no rows says `items: []`. Reading it as
      // empty is what let a terminal page vanish into `truncated: false` and a
      // mid-walk page vanish with no warning at all (there was no array to
      // count drops against). Peer fault, so it is thrown like a stuck cursor,
      // naming the SHAPE — never the payload, which is peer-supplied data.
      if (extracted.notAnArray !== undefined) {
        throw new Error(
          `${method}: peer answered a page whose \`items\` is not an array (\`items\` is ` +
            `${extracted.notAnArray}) for ${JSON.stringify(params)}; refusing a silently short ` +
            'result — every page of a paged list must carry an items array',
        )
      }
      const dropped = extracted.dropped ?? 0
      if (dropped > 0 && droppedTotal === 0) {
        // Once per walk, and the ITEMS themselves never reach the log: a peer
        // that answers with garbage may answer with payload-shaped garbage.
        console.warn(
          `[cherry-remote] ${method} dropped ${dropped} non-record items from a page ` +
            `for ${JSON.stringify(params)}; they cannot be projected as entries`,
        )
      }
      droppedTotal += dropped
      // The ANCHOR SCAN (issue #26): while the anchor is still owed, items are
      // compared by id and discarded. The item that IS the anchor is not
      // collected either — the resume is "strictly older than it". A page that
      // does not contain it is discarded WHOLE and the walk continues; the
      // page's own `emptyPages` bookkeeping below deliberately keeps counting
      // the RAW `extracted.items`, so a discarded NON-empty page reads as
      // progress (it is) and only a genuinely empty page extends the run.
      let start = 0
      if (pendingAnchor !== undefined) {
        const found = extracted.items.findIndex((item) => resume?.kind === 'anchor' && resume.idOf(item) === pendingAnchor)
        if (found >= 0) {
          pendingAnchor = undefined
          start = found + 1
        } else {
          start = extracted.items.length
        }
      }
      let consumed = start
      for (; consumed < extracted.items.length; consumed += 1) {
        if (items.length >= ceiling) break
        items.push(extracted.items[consumed] as T)
      }
      // THE PEER SERVED MORE THAN THIS WALK ASKED FOR (review P2-2). `limit` is
      // a MAXIMUM on a list method, so an overshooting page is a peer fault —
      // but one this walk can absorb without losing anything, which is why it is
      // NOT thrown like the stuck/cycling cursors below. What it must not do is
      // fall through to the normal paths, because BOTH of them would misreport:
      //
      //  - the loop-top ceiling check of the next iteration would report THIS
      //    page's `nextCursor`, a position past items the walk never collected —
      //    and that position is now a resume token, so it would skip them;
      //  - a terminal overshooting page (`nextCursor: null`) would be returned
      //    as `truncated: false`, presenting a short result as the complete one.
      //
      // So the walk stops HERE, with the attribution the ceiling check would
      // have given, and re-uses the position it SENT for this page: resuming
      // from it re-reads the page (duplicates, never a gap), and
      // {@link messageResumeToken} prefers the exact `after:` anchor anyway.
      if (consumed < extracted.items.length) {
        return this.#truncated(items, bindsCallerLimit ? 'limit' : 'safety-bound', cursor, true)
      }
      const next = extracted.nextCursor
      if (next === null || next === undefined) {
        // A terminal page that OFFERED items and had every one of them dropped
        // is not "an empty last page": the answers contradict each other, and
        // returning what was collected would present a short result as the
        // complete one. Refused with the count, like a stuck cursor.
        if (dropped > 0 && extracted.items.length === 0) {
          throw new Error(
            `${method}: peer returned ${dropped} non-record items that were dropped from its terminal ` +
              `page (nextCursor null) for ${JSON.stringify(params)}; refusing a silently short result`,
          )
        }
        if (pendingAnchor !== undefined) {
          // The peer says there is no more history and the anchor was not on
          // any page of it. Answering "nothing older" would be a measured
          // claim about history this walk could not even locate, and the most
          // likely truth is the opposite: the message is GONE (deleted, or the
          // session was replaced). Loud, with the recovery.
          throw new Error(
            `${method}: resume anchor message ${JSON.stringify(pendingAnchor)} was not found before the ` +
              `peer's last page for ${JSON.stringify(params)}; the message is probably gone — re-read ` +
              'from the newest message (omit `messagesResumeCursor`) instead of resuming from it',
          )
        }
        return { items, truncated: false }
      }
      const advanced = String(next)
      // A cursor that does not move is zero progress whatever the page held, so
      // this is checked FIRST: when an empty page also echoes the cursor it was
      // sent, "did not advance" is the precise diagnosis and the empty-page run
      // would only describe the symptom.
      if (advanced === cursor) {
        throw new Error(
          `${method} did not advance its cursor (stuck at ${advanced}) for ${JSON.stringify(params)}`,
        )
      }
      if (seen.has(advanced)) {
        throw new Error(
          `${method} cycled back to cursor ${advanced} it already served for ${JSON.stringify(params)}; ` +
            'refusing to spin on a peer whose pagination loops',
        )
      }
      seen.add(advanced)
      // An empty page that advances the cursor is PROGRESS: the desktop's
      // pinned-list walk answers `{items: [], nextCursor: 'entity:'}` when a pin
      // anchor vanished between requests. Only a RUN of them is a peer fault —
      // no item ceiling can ever be reached, so it is thrown instead of spun
      // on. Any non-empty page resets the run.
      if (pendingAnchor !== undefined) scannedPages += 1
      emptyPages = extracted.items.length === 0 ? emptyPages + 1 : 0
      if (emptyPages >= MAX_CONSECUTIVE_EMPTY_PAGES) {
        throw new Error(
          `${method} answered ${emptyPages} consecutive empty page(s) (last nextCursor ${advanced}) ` +
            `for ${JSON.stringify(params)}; refusing to spin on a peer that makes no progress`,
        )
      }
      cursor = advanced
    }
  }

  /** A stopped aggregate: always says why it stopped and where (stop point). */
  #truncated<T>(
    items: T[],
    reason: CherryTruncationReason,
    cursor: string | undefined,
    pageOverflow?: true,
  ): CherryPage<T> {
    return {
      items,
      truncated: true,
      truncationReason: reason,
      ...(cursor === undefined ? {} : { nextCursor: cursor }),
      ...(pageOverflow === undefined ? {} : { pageOverflow }),
    }
  }

  /** Decode one list `cursor` argument, or undefined when none was given. */
  #listResume(raw: unknown, binding: ListResumeBinding): { kind: 'cursor'; cursor: string } | undefined {
    if (raw === undefined || raw === null) return undefined
    return { kind: 'cursor', cursor: parseListResumeCursor(raw, binding) }
  }

  /**
   * The public shape of a list walk's result: items, the stop verdict, and — only
   * when the walk really stopped at a peer position — the RESUMABLE token.
   *
   * The peer's own position never leaves this method: it is opaque, unusable as
   * an input on its own, and exposing it invited callers to replay it (issue
   * #65). What a caller can act on is a token, so that is what is emitted.
   */
  #listPage(page: CherryPage<Record<string, unknown>>, binding: ListResumeBinding): Record<string, unknown> {
    // A position this face would REFUSE is not a position it may name. The
    // round-trip symmetry (a token a tool emits is a token that tool accepts) is
    // the whole point of the token, so a peer answering `nextCursor: ''`, one
    // carrying whitespace/control characters, or one shaped like our retired v1
    // token gets NO token. The absence has TWO opposite cases — a COMPLETE walk,
    // and a TRUNCATED one whose stop could not be named — and only `truncated`
    // tells them apart. The remedy follows the REASON: a `'limit'` stop answers
    // to a wider `limit`; a `'safety-bound'` stop does not, because it is an
    // internal circuit breaker a caller cannot move. The rule is NOT restated
    // here or in the message face:
    // `nameablePeerPosition` is the one place it lives, so the emitters and
    // their parsers cannot drift (issue #85).
    const position = nameablePeerPosition(optionalString(page.nextCursor))
    // The same refusal one dimension further: an encoded token over
    // {@link MAX_RESUME_TOKEN_CHARS} is one this face would refuse on replay, so
    // it is not named ({@link withinResumeTokenCeiling}, issue #76). Judged only
    // on the arm that NAMES it — a complete walk has nothing to name, so it must
    // not pay for the encoding.
    const token =
      !page.truncated || position === undefined
        ? undefined
        : withinResumeTokenCeiling(encodeListResumeCursor(binding, position))
    return {
      items: page.items,
      truncated: page.truncated,
      ...(page.truncationReason === undefined ? {} : { truncationReason: page.truncationReason }),
      ...(token === undefined ? {} : { resumeCursor: token }),
    }
  }

  /**
   * The `agent.agents.list` walk, shared by `cherry_agents` and the settings
   * page's candidate seam ({@link CherryToolEngine.listTargets}).
   *
   * ONE extractor, because the page's own shape check is not optional: a peer
   * answering a non-array `items` is a protocol violation the walk refuses, and
   * a second copy of that reading is a second place to forget it.
   */
  #walkAgents(
    connection: DeviceConnection,
    walk: AggregateWalk<Record<string, unknown>>,
  ): Promise<CherryPage<Record<string, unknown>>> {
    return this.#aggregate(
      connection,
      'agent.agents.list',
      {},
      (result) => ({ ...arrayOf(result['items']), nextCursor: result['nextCursor'] }),
      walk,
    )
  }

  /**
   * Attach one avatar image per agent that advertises a descriptor
   * (`agentAvatarsVersion: 1`). Each item is REPLACED by a copy carrying
   * `avatarImage`; a failed avatar degrades that one item, never the listing,
   * and a budget-topped one says `{ omitted: 'cap' }`.
   */
  async #attachAgentAvatars(
    connection: DeviceConnection,
    items: Record<string, unknown>[],
    images: ReadImageBudget,
  ): Promise<void> {
    for (let index = 0; index < items.length; index += 1) {
      const item = items[index]!
      const avatar = item['avatar']
      if (!isRecord(avatar)) continue
      const set = (avatarImage: Record<string, unknown>): void => {
        items[index] = { ...item, avatarImage }
      }
      const digest = optionalString(avatar['lightDigest'])
      const declaredType = optionalString(avatar['mediaType'])
      if (digest === undefined || (declaredType !== 'image/png' && declaredType !== 'image/webp')) {
        set({ unavailable: 'avatar descriptor is malformed' })
        continue
      }
      if (images.images >= images.maxImages) {
        set({ omitted: 'cap' })
        continue
      }
      try {
        const result = (await connection.rpc.request('agent.avatars.read', { digest })) as Record<string, unknown>
        if (result['digest'] !== digest) {
          throw new Error('avatar response digest does not match the request')
        }
        if (result['mediaType'] !== declaredType) {
          throw new Error('avatar response media type does not match the descriptor')
        }
        const dataBase64 = optionalString(result['dataBase64'])
        if (dataBase64 === undefined) throw new Error('avatar response carried no data')
        const bytes = Buffer.from(dataBase64, 'base64')
        if (result['byteLength'] !== bytes.length) {
          throw new Error('avatar response byteLength does not match its bytes')
        }
        if (createHash('sha256').update(bytes).digest('hex') !== digest) {
          throw new Error('avatar bytes do not match the advertised digest')
        }
        if (bytes.length > images.maxImageBytes || images.bytes + bytes.length > images.maxBytes) {
          set({ omitted: 'cap' })
          continue
        }
        const agentId = optionalString(item['agentId'])
        const saved = await images.attachments.saveImage({
          data: bytes,
          mediaType: declaredType,
          ...(agentId === undefined
            ? {}
            : { name: `${agentId}.${declaredType === 'image/webp' ? 'webp' : 'png'}` }),
        })
        images.images += 1
        images.bytes += bytes.length
        set({
          attachmentId: saved.attachmentId,
          mediaType: saved.mediaType,
          bytes: saved.bytes,
          width: saved.width,
          height: saved.height,
          ...(saved.name === undefined ? {} : { name: saved.name }),
        })
      } catch (error) {
        set({ unavailable: unavailableReason(error) })
      }
    }
  }

  /**
   * The `agent.models.list` walk, shared by `cherry_models` and
   * {@link CherryToolEngine.listModels} (#426).
   *
   * `undefined` means the peer does not serve the method at all (`-32601`, the
   * shape a desktop between hello-bit and handler table answers). Folding it
   * HERE is what keeps the two faces from drifting: the tool reports it as
   * `model-selection-unsupported` with a message, the picker as its `unsupported`
   * kind, and neither ever surfaces a raw JSON-RPC code.
   */
  async #walkModels(
    connection: DeviceConnection,
    params: Record<string, unknown>,
    walk: AggregateWalk<Record<string, unknown>>,
  ): Promise<CherryPage<Record<string, unknown>> | undefined> {
    try {
      return await this.#aggregate(
        connection,
        'agent.models.list',
        params,
        (result) => ({ ...arrayOf(result['items']), nextCursor: result['nextCursor'] }),
        walk,
      )
    } catch (error) {
      if (!isMethodNotFound(error)) throw error
      return undefined
    }
  }

  /**
   * The `agent.workspaces.list` walk plus the page-level `systemWorkspace` flag,
   * shared by `cherry_workspaces` and {@link CherryToolEngine.listTargets}.
   *
   * The flag is read HERE, once: it rides every page rather than any item, so a
   * caller that folded it itself would have to re-derive "the last page read
   * wins" — and the two callers would eventually disagree about which page.
   */
  async #walkWorkspaces(
    connection: DeviceConnection,
    agentId: string,
    walk: AggregateWalk<Record<string, unknown>>,
  ): Promise<{ page: CherryPage<Record<string, unknown>>; systemWorkspace: boolean }> {
    let systemWorkspace = false
    const page = await this.#aggregate(
      connection,
      'agent.workspaces.list',
      { agentId },
      (result) => {
        // The flag rides on every page; the last page read wins, and the real
        // peer always sends it.
        if (typeof result['systemWorkspace'] === 'boolean') systemWorkspace = result['systemWorkspace']
        return { ...arrayOf(result['items']), nextCursor: result['nextCursor'] }
      },
      walk,
    )
    return { page, systemWorkspace }
  }

  // -------------------------------------------------------------------------
  // ① cherry_devices
  // -------------------------------------------------------------------------

  #devicesTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_devices',
      description:
        'List every paired Cherry Studio desktop with its connection state ' +
        '(connected/connecting/offline/disabled/identity-mismatch). An optional `device` ' +
        'narrows the list to one device (display name prefix or deviceId). ' +
        '`action: "forget"` removes the named `hosts` from that device\'s dial candidates AND ' +
        'stops the desktop\'s advertisements from adding them back; `action: "remember"` lifts ' +
        'that mark, so the next handshake may learn them again. Both write actions require ' +
        '`device` and `hosts`.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Optional device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          action: {
            type: 'string',
            enum: ['list', 'forget', 'remember'],
            description:
              'What to do: `list` (the default) reads the devices; `forget`/`remember` edit ONE ' +
              "device's forgotten addresses and require `device` and `hosts`.",
          },
          hosts: {
            type: 'array',
            items: { type: 'string' },
            description:
              'For `forget`/`remember`: the host names to act on, matched case-insensitively. ' +
              '`forget` refuses to remove the last remaining address.',
          },
        },
        additionalProperties: false,
      },
      execute: async (args) => {
        const action = optionalString(args['action']) ?? 'list'
        if (action !== 'list' && action !== 'forget' && action !== 'remember') {
          return {
            error: 'invalid-action',
            message: '`action` accepts exactly "list", "forget" or "remember"',
          } satisfies Record<string, unknown>
        }
        const selector = optionalString(args['device'])
        if (action === 'list') {
          const quarantined = this.#quarantineVerdict()
          if (quarantined !== undefined) return quarantined
          if (selector === undefined) {
            const records = this.#deps.store.list()
            return { devices: await Promise.all(records.map((record) => this.#deviceView(record))) }
          }
          const selected = this.#selectRecords(selector)
          if (!Array.isArray(selected)) return selected
          return { devices: await Promise.all(selected.map((record) => this.#deviceView(record))) }
        }
        if (selector === undefined) {
          return {
            error: 'device-required',
            message:
              '`action` "forget"/"remember" needs `device`: a selector that names exactly one device',
          } satisfies Record<string, unknown>
        }
        const hosts = hostListArgument(args['hosts'])
        if (!Array.isArray(hosts)) return hosts
        const quarantined = this.#quarantineVerdict()
        if (quarantined !== undefined) return quarantined
        const selected = this.#selectRecords(selector)
        if (!Array.isArray(selected)) return selected
        const record = selected[0]!
        let removed: string[] = []
        let marked: string[] = []
        let restored: string[] = []
        try {
          if (action === 'forget') {
            ;({ removed, marked } = this.#deps.store.forgetEndpoints(record.deviceId, hosts))
          } else {
            ;({ restored } = this.#deps.store.rememberEndpoints(record.deviceId, hosts))
          }
        } catch (error) {
          if (error instanceof LastCandidateHostError) {
            return {
              error: 'last-address',
              device: record.deviceId,
              message: error.message,
            } satisfies Record<string, unknown>
          }
          throw error
        }
        const changed = removed.length > 0 || marked.length > 0 || restored.length > 0
        // ADDRESS MAINTENANCE reaches the LIVE connection, exactly like the HTTP
        // PATCH's eviction: a pooled `DeviceConnection` captures its record at
        // construction, so an instance built before this write would keep
        // dialing the forgotten host and locally re-adding it on every
        // reconnect. Evicting drops that socket and makes the next `connect()`
        // rebuild from the archive we just wrote.
        if (changed) await this.#deps.evict(record.deviceId)
        // The resolved record is STALE (hosts/forgottenHosts moved), so the
        // view is built from the archive's current row, never from the object
        // the selector handed us.
        const fresh = this.#deps.store.list().find((entry) => entry.deviceId === record.deviceId)
        if (fresh === undefined) return this.#notFoundVerdict(selector)
        const device = await this.#deviceView(fresh)
        return action === 'forget' ? { device, removed, marked } : { device, restored }
      },
    })
  }

  /**
   * The `cherry_devices` selector: candidates and a miss beat a throw (ruling
   * ⑤), and the quarantined archive outranks both.
   *
   * The QUARANTINE check comes first and is a real precedence rule, not a
   * formality: a quarantined archive serves an empty view, so every selector
   * misses, and answering "no such device" would describe a store that still
   * holds a valid token on disk as one with nothing paired.
   *
   * `cherry_unpair` shares this, so the quarantine check here is what keeps its
   * `store.remove` from ever being reached on a READ-ONLY archive — the write
   * would refuse and throw `QuarantinedArchiveError` straight out of the tool.
   */
  #selectRecords(
    selector: string,
  ): DeviceRecord[] | CherryAmbiguousDevice | CherryDeviceNotFound | CherryArchiveQuarantined {
    const quarantined = this.#quarantineVerdict()
    if (quarantined !== undefined) return quarantined
    const resolution = this.#deps.store.resolve(selector)
    if ('ambiguous' in resolution) {
      return { error: 'ambiguous-device', device: selector, candidates: resolution.ambiguous }
    }
    if ('notFound' in resolution) return this.#notFoundVerdict(selector)
    return [resolution]
  }

  /**
   * One device's view WITHOUT dialing — but after waiting out an attempt that is
   * already in flight, exactly as {@link #resolve} does, so a cold-start row
   * does not present a transient `connecting` as the device's answer.
   *
   * A disabled record is authoritative: the pooled connection is constructed
   * with its own `record.enabled` snapshot and reports `disabled` only once
   * `connect()` has run, so reading the store flag first keeps the row truthful
   * for a device whose connection was never started. Everything else falls back
   * to the connection's own CLOSED state set.
   */
  async #deviceView(record: DeviceRecord): Promise<CherryDeviceView> {
    let state: DeviceState = record.enabled ? 'offline' : 'disabled'
    let relayProblem: 'grant-required' | undefined
    if (record.enabled) {
      try {
        const connection = this.#deps.connect(record.deviceId)
        // Same transient as {@link #resolve} (issue #99): a row rendered while
        // the first dial is in flight must not present `connecting` as the
        // device's answer. Bounded, and only for an attempt already running.
        state =
          connection.state === 'connecting'
            ? await connection.waitForSettled(this.#deps.deviceSettleWaitMs ?? DEVICE_SETTLE_WAIT_MS)
            : connection.state
        // Read the latch AFTER the settle wait: a grant refusal can land
        // inside that window, and the row must report the state the wait was
        // waiting for (#445 review).
        if (connection.relayGrantRequired) relayProblem = 'grant-required'
      } catch (error) {
        // A device that cannot even be resolved to a connection still deserves a
        // truthful row; `offline` is the fallback verdict.
        console.warn(`[cherry-remote] cherry_devices could not read the connection for ${record.deviceId}`, error)
      }
    }
    return {
      deviceId: record.deviceId,
      displayName: record.displayName,
      state,
      enabled: record.enabled,
      hosts: record.hosts,
      port: record.port,
      forgottenHosts: record.forgottenHosts ?? [],
      ...(relayProblem === undefined ? {} : { relayProblem }),
    }
  }

  // -------------------------------------------------------------------------
  // ② cherry_agents / cherry_sessions / ③ cherry_workspaces
  // -------------------------------------------------------------------------

  #agentsTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_agents',
      description:
        'List the Cherry Studio agents available on a device. Paginated: `limit` bounds ' +
        'the TOTAL across pages (default 100, max 1000) and is aggregated internally. ' +
        'A truncated answer (`truncated` + `truncationReason`) stopped before the peer ran ' +
        'out (`limit` is your ceiling, `safety-bound` the 1000-item internal one). When the ' +
        'stop point can be named it carries `resumeCursor`: replay it as `cursor` with the same ' +
        'tool, device and filters to continue from that stop point (`limit` then bounds the next ' +
        'answer). With `includeAvatars: true`, each agent\'s light avatar is fetched, verified and ' +
        'returned as an image block beside the listing (the desktop must advertise ' +
        '`agentAvatarsVersion`, this deployment needs a host attachment service and an ' +
        'image-capable route; a failed avatar degrades to `avatarImage: { unavailable }`, a ' +
        'budget-topped one to `{ omitted: "cap" }`).',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          includeAvatars: {
            type: 'boolean',
            description:
              'Default false. Fetch each agent\'s light avatar and return it as an image block. ' +
              'Needs the desktop\'s `agentAvatarsVersion` capability, a host attachment service and ' +
              'a route that declares image input (same gate as `cherry_read`\'s `includeImages`). ' +
              'At most 4 images / 8 MiB per call.',
          },
          limit: {
            type: 'integer',
            description: `Maximum number of agents to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`,
          },
          cursor: LIST_CURSOR_PARAMETER,
        },
        required: ['device'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const includeAvatars = args['includeAvatars'] === true
        let images: ReadImageBudget | undefined
        if (includeAvatars) {
          const attachments = this.#deps.attachments?.()
          if (attachments === undefined) {
            return {
              error: 'unsupported',
              message:
                'this deployment has no host attachment service, so cherry_agents cannot turn ' +
                'agent avatars into image blocks; call cherry_agents without includeAvatars to ' +
                'list the agents',
            }
          }
          images = this.#imageBudget(attachments)
          await this.#assertImageCapableRoute(exec)
        }
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        if (images !== undefined && connection.limits.avatars !== 1) {
          return {
            error: 'unsupported',
            message:
              'this desktop does not advertise agent avatars (agentAvatarsVersion); call ' +
              'cherry_agents without includeAvatars to list the agents',
          }
        }
        const binding: ListResumeBinding = { method: 'agent.agents.list', deviceId: record.deviceId, params: {} }
        const resume = this.#listResume(args['cursor'], binding)
        const page = await this.#walkAgents(connection, {
          limit: aggregateLimit(args['limit']),
          ...(resume === undefined ? {} : { resume }),
        })
        if (images !== undefined) await this.#attachAgentAvatars(connection, page.items, images)
        return this.#listPage(page, binding)
      },
      render: agentsRender,
    })
  }

  #workspacesTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_workspaces',
      description:
        'List an agent\'s REGISTERED workspaces, plus whether a system workspace exists. ' +
        'The system workspace has no enumerable id: it is not in `items`, and its identity ' +
        'is only observable by creating a session in it and reading it back. A truncated ' +
        'answer (`truncated` + `truncationReason`) stopped before the peer ran out; when the stop ' +
        'point can be named it carries `resumeCursor` — replay it as `cursor` with the same ' +
        'filters to continue.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          agentId: { type: 'string', description: 'The agent whose workspaces to list.' },
          limit: {
            type: 'integer',
            description: `Maximum number of workspaces to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`,
          },
          cursor: LIST_CURSOR_PARAMETER,
        },
        required: ['device', 'agentId'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        const agentId = requiredString(args, 'agentId')
        const params = { agentId }
        const binding: ListResumeBinding = { method: 'agent.workspaces.list', deviceId: record.deviceId, params }
        const resume = this.#listResume(args['cursor'], binding)
        const { page, systemWorkspace } = await this.#walkWorkspaces(connection, agentId, {
          limit: aggregateLimit(args['limit']),
          ...(resume === undefined ? {} : { resume }),
        })
        return { ...this.#listPage(page, binding), systemWorkspace }
      },
    })
  }

  /**
   * The model catalogue a NEW session may name (#421).
   *
   * Registered unconditionally (ADR-0001): the capability is DISCOVERED, not
   * pre-registered, so a peer without the hello bit still gets this tool and
   * answers in band instead of leaving the caller to guess whether the plugin
   * has the feature at all.
   */
  #modelsTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_models',
      description:
        'List the models a NEW session may be created with on this desktop (requires desktop ' +
        '2.2.5+, whose hello advertises `agentSessionModelSelection`). `search` is passed through ' +
        "verbatim: the peer treats it as SPACE-SPLIT terms combined with AND. Paginated: `limit` " +
        'bounds the TOTAL across pages and is aggregated internally. When the stop point can be ' +
        'named, a truncated answer carries `resumeCursor`, which must be replayed with the same ' +
        'device, agent and search terms.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          agentId: { type: 'string', description: 'The agent whose models to list.' },
          search: {
            type: 'string',
            description:
              'Space-split terms the peer ANDs together over the model name, id and provider. ' +
              'Omit for the whole catalogue.',
          },
          limit: {
            type: 'integer',
            description: `Maximum number of models to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`,
          },
          cursor: LIST_CURSOR_PARAMETER,
        },
        required: ['device', 'agentId'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        // The gate is the hello BIT, not a probe: `sessions.create` is a strict
        // object on the old peer, so the feature is unusable there whatever the
        // listing would answer. Saying so here costs no round trip.
        if (connection.limits.modelSelection !== true) {
          return {
            error: 'model-selection-unsupported',
            message: modelSelectionUnsupportedMessage(
              'the model listing is unavailable; create the session without `modelId`/`providerId` to use its default model.',
            ),
          } satisfies Record<string, unknown>
        }
        const agentId = requiredString(args, 'agentId')
        const search = optionalString(args['search'])
        const params = {
          agentId,
          ...(search === undefined ? {} : { search }),
        }
        const binding: ListResumeBinding = { method: 'agent.models.list', deviceId: record.deviceId, params }
        const resume = this.#listResume(args['cursor'], binding)
        // The hello bit is authoritative for the CREATE arm, but the listing is
        // a method of its own: a peer can advertise selection and still not serve
        // `agent.models.list` (a build between the two, a proxy that filters
        // methods). `#walkModels` folds `-32601` into the same verdict the no-bit
        // arm answers — and the message keeps the inconsistency visible.
        const page = await this.#walkModels(connection, params, {
          limit: aggregateLimit(args['limit']),
          ...(resume === undefined ? {} : { resume }),
        })
        if (page === undefined) {
          return {
            error: 'model-selection-unsupported',
            message: modelSelectionUnsupportedMessage(
              'the peer advertises the bit but does not serve `agent.models.list`; upgrade the desktop.',
            ),
          } satisfies Record<string, unknown>
        }
        return this.#listPage(page, binding)
      },
    })
  }

  #sessionsTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_sessions',
      description:
        'List an agent\'s sessions, optionally filtered by workspace or task. The `agentId`, ' +
        '`workspaceId` and `taskId` filters pass straight through to the peer. Paginated: `limit` bounds ' +
        'the TOTAL across pages (default 100, max 1000) and is aggregated internally. ' +
        'A truncated answer (`truncated` + `truncationReason`) stopped before the peer ran ' +
        'out (`limit` is your ceiling, `safety-bound` the 1000-item internal one). When the ' +
        'stop point can be named it carries `resumeCursor`: replay it as `cursor` with the same ' +
        'tool, device and filters to continue from that stop point (`limit` then bounds the next ' +
        'answer).',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          agentId: { type: 'string', description: 'Only sessions of this agent.' },
          workspaceId: { type: 'string', description: 'Only sessions in this registered workspace.' },
          taskId: { type: 'string', description: 'Only sessions linked to this scheduled task.' },
          limit: {
            type: 'integer',
            description: `Maximum number of sessions to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`,
          },
          cursor: LIST_CURSOR_PARAMETER,
        },
        required: ['device'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        const agentId = optionalString(args['agentId'])
        const workspaceId = optionalString(args['workspaceId'])
        const taskId = optionalString(args['taskId'])
        // Filter passthrough: the params carry the caller's filters verbatim,
        // and `#aggregate` adds only `limit`/`cursor`. The SAME object is the
        // token's binding, so a replay with other filters cannot read another
        // query's page position.
        const params = {
          ...(agentId === undefined ? {} : { agentId }),
          ...(workspaceId === undefined ? {} : { workspaceId }),
          ...(taskId === undefined ? {} : { taskId }),
        }
        const binding: ListResumeBinding = { method: 'agent.sessions.list', deviceId: record.deviceId, params }
        const resume = this.#listResume(args['cursor'], binding)
        const page = await this.#aggregate(
          connection,
          'agent.sessions.list',
          params,
          (result) => ({ ...arrayOf(result['items']), nextCursor: result['nextCursor'] }),
          { limit: aggregateLimit(args['limit']), ...(resume === undefined ? {} : { resume }) },
        )
        return this.#listPage(page, binding)
      },
    })
  }

  // -------------------------------------------------------------------------
  // ③b cherry_tasks — the read-only scheduled-task face (#381)
  // -------------------------------------------------------------------------

  /**
   * The scheduled-task face: `list` / `get` / `runs` / `run`.
   *
   * The protocol declared `agent.tasks.*` in 0.8.0 and the desktop REGISTERS the
   * five handlers from 2.2.1 onward, but there is no hello capability bit for
   * them — so support cannot be negotiated, only discovered (ADR-0001). Two
   * shapes are that verdict: a cursorless, first-page `agent.tasks.list`
   * answering `NOT_FOUND` / `UPGRADE_REQUIRED` latches the WHOLE face, and
   * `-32601` from any of the four actions latches ONLY that method (a peer that
   * never registered it has no `data` to classify, see `isMethodNotFound`; a
   * partially registered face keeps the rest, #469). Both answer `unsupported`
   * until this connection reports `offline` / `identity-mismatch` — the pool
   * REUSES the instance across a reconnect, so the reset is explicit in
   * `#watchConnection`, not a side effect of a new object (#383). A `NOT_FOUND`
   * carrying a cursor is NOT a probe verdict — a stale position on a peer that
   * does serve tasks answers the same code — so it stays an ordinary failure;
   * `-32601` latches on ANY page, because a method that was never registered is
   * absent at every offset.
   *
   * The prompt of a task is returned as the peer stored it: `{text}` inline, or
   * a `{ref}` this face does NOT resolve — the protocol serves its bytes through
   * `agent.tasks.content.read`, which no tool exposes, and putting a second
   * content walk behind a read-only listing is exactly what this face avoids.
   * The ref is still the honest answer: it names what the peer holds.
   */
  #tasksTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_tasks',
      description:
        "Read a desktop's SCHEDULED TASKS (the agent task scheduler). `action` picks the face: " +
        '`list` (the default) pages the tasks, `get` returns one task with its prompt, timeout, ' +
        'workspace and reuse rule, `runs` pages one task\'s run history, and `run` returns a ' +
        'single run. `list` accepts `agentId` and `statuses` filters, which pass straight ' +
        'through to the peer; both paged faces accept `limit` (the TOTAL across pages) and ' +
        '`cursor` (a `resumeCursor` a previous truncated answer returned, when the stop point ' +
        'can be named — replay it with the same tool, device and filters). The task face is OPTIONAL: it needs a desktop that ' +
        'serves `agent.tasks.*` (Cherry Studio 2.2.1 or newer), and an older one answers ' +
        '`{"error": "unsupported"}` without touching any other face. A task\'s prompt comes ' +
        'back as the peer stored it — `{text}` inline, or a `{ref}` whose bytes this tool does ' +
        'NOT fetch.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          action: {
            type: 'string',
            enum: ['list', 'get', 'runs', 'run'],
            description:
              '`list` (the default) pages the tasks; `get` needs `taskId`; `runs` needs `taskId`; ' +
              '`run` needs `taskId` and `runId`.',
          },
          agentId: { type: 'string', description: 'For `action: "list"`: only tasks of this agent.' },
          statuses: {
            type: 'array',
            items: { type: 'string', enum: ['active', 'paused', 'completed', 'missed'] },
            description: 'For `action: "list"`: only tasks in one of these states.',
          },
          taskId: { type: 'string', description: 'The task, for `get` / `runs` / `run`.' },
          runId: { type: 'string', description: 'The run, for `action: "run"`.' },
          limit: {
            type: 'integer',
            description: `For the paged actions: maximum number of rows to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`,
          },
          cursor: LIST_CURSOR_PARAMETER,
        },
        required: ['device'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const action = optionalString(args['action']) ?? 'list'
        if (action !== 'list' && action !== 'get' && action !== 'runs' && action !== 'run') {
          return {
            error: 'invalid-action',
            message: '`action` accepts exactly "list", "get", "runs" or "run"',
          } satisfies Record<string, unknown>
        }
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        if (this.#tasksUnsupported.has(connection)) return this.#tasksUnsupportedVerdict()
        const method = this.#taskActionMethod(action)
        if (this.#tasksMissingMethods.get(connection)?.has(method) === true) {
          return this.#taskMethodUnsupportedVerdict(method)
        }
        try {
          return await this.#tasksAction(connection, record.deviceId, action, args)
        } catch (error) {
          // A method the peer never REGISTERED is a capability verdict whatever
          // action asked for it: `json-rpc-2.0` answers `-32601` with no `data`,
          // so no `reason` exists for the probe below to read (#381 review).
          if (!isMethodNotFound(error)) throw error
          // A PARTIAL face is legal: latch only the method that answered so,
          // and leave the rest of `agent.tasks.*` servicing (#469).
          let missing = this.#tasksMissingMethods.get(connection)
          if (missing === undefined) {
            missing = new Set()
            this.#tasksMissingMethods.set(connection, missing)
          }
          missing.add(method)
          return this.#taskMethodUnsupportedVerdict(method)
        }
      },
    })
  }

  /** The wire method behind each `cherry_tasks` action. */
  #taskActionMethod(action: string): string {
    if (action === 'get') return 'agent.tasks.get'
    if (action === 'runs') return 'agent.tasks.runs.list'
    if (action === 'run') return 'agent.tasks.runs.get'
    return 'agent.tasks.list'
  }

  /** The verdict for ONE unregistered method (the face may still serve others). */
  #taskMethodUnsupportedVerdict(method: string): Record<string, unknown> {
    return {
      error: 'unsupported',
      message:
        `this desktop does not serve ${method} (agent.tasks.*); it needs ` +
        'Cherry Studio 2.2.1 or newer',
    } satisfies Record<string, unknown>
  }

  /** The four actions, with the capability verdict already ruled out. */
  async #tasksAction(
    connection: DeviceConnection,
    deviceId: string,
    action: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    if (action === 'list') return await this.#tasksList(connection, deviceId, args)
    const taskId = optionalString(args['taskId'])
    if (taskId === undefined) {
      return {
        error: 'task-required',
        message: `\`action\` "${action}" needs \`taskId\`: the task to read`,
      } satisfies Record<string, unknown>
    }
    if (action === 'get') {
      const answer = (await connection.rpc.request('agent.tasks.get', { taskId })) as Record<string, unknown>
      return { action: 'get', task: answer['task'] }
    }
    if (action === 'runs') return await this.#tasksRuns(connection, deviceId, taskId, args)
    const runId = optionalString(args['runId'])
    if (runId === undefined) {
      return {
        error: 'run-required',
        message: '`action` "run" needs `runId`: the run to read',
      } satisfies Record<string, unknown>
    }
    const answer = (await connection.rpc.request('agent.tasks.runs.get', { taskId, runId })) as Record<
      string,
      unknown
    >
    return { action: 'run', run: answer['run'] }
  }

  /** `action: "list"` — the probe, its latch, and the paged walk. */
  async #tasksList(
    connection: DeviceConnection,
    deviceId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const agentId = optionalString(args['agentId'])
    const statuses = statusListArgument(args['statuses'])
    if (statuses === 'invalid') {
      return {
        error: 'invalid-statuses',
        message:
          '`statuses` must be a NON-EMPTY list of "active", "paused", "completed" or "missed" ' +
          '(the protocol forbids an empty one, so it is refused here rather than spent on a round trip)',
      }
    }
    const params = {
      ...(agentId === undefined ? {} : { agentId }),
      ...(statuses === undefined ? {} : { statuses }),
    }
    const binding: ListResumeBinding = { method: 'agent.tasks.list', deviceId, params }
    const resume = this.#listResume(args['cursor'], binding)
    // Pages this walk has actually COLLECTED. The mapper runs once per served
    // page, so a failure with `pages === 0` is the walk's FIRST request — the
    // only one whose cursor is ours rather than the peer's.
    let pages = 0
    try {
      const page = await this.#aggregate(
        connection,
        'agent.tasks.list',
        params,
        (result) => {
          pages += 1
          return { ...arrayOf(result['items']), nextCursor: result['nextCursor'] }
        },
        { limit: aggregateLimit(args['limit']), ...(resume === undefined ? {} : { resume }) },
      )
      return { action: 'list', ...this.#listPage(page, binding) }
    } catch (error) {
      // Only a CURSORLESS FIRST page is a capability probe. A refusal carrying a
      // cursor — the caller's, or the peer's on page two — is about the
      // POSITION: a serving peer answers NOT_FOUND for a stale one, and latching
      // there would hide a working face for the rest of the connection.
      const verdict = this.#tasksProbeVerdict(connection, error, resume === undefined && pages === 0)
      if (verdict !== undefined) return verdict
      throw error
    }
  }

  /** `action: "runs"` — the same walk, bound to one task. */
  async #tasksRuns(
    connection: DeviceConnection,
    deviceId: string,
    taskId: string,
    args: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const params = { taskId }
    const binding: ListResumeBinding = { method: 'agent.tasks.runs.list', deviceId, params }
    const resume = this.#listResume(args['cursor'], binding)
    const page = await this.#aggregate(
      connection,
      'agent.tasks.runs.list',
      params,
      (result) => ({ ...arrayOf(result['items']), nextCursor: result['nextCursor'] }),
      { limit: aggregateLimit(args['limit']), ...(resume === undefined ? {} : { resume }) },
    )
    return { action: 'runs', taskId, ...this.#listPage(page, binding) }
  }

  /**
   * The probe's verdict: latch `unsupported` when a CURSORLESS, FIRST-page
   * `agent.tasks.list` is refused as missing, else `undefined` so the caller
   * rethrows.
   *
   * The `-32601` arm is handled one level up, in the action wrapper, and latches
   * ONLY that method: a peer may register part of the face (#469).
   *
   * `UPGRADE_REQUIRED` is read HERE and nowhere else. On `get` / `runs` / `run` it
   * is a refusal of that call — the App's own `RemoteAgentScope.ts:530` (v0.5.5)
   * shows a task method can answer it while the face works — so turning it into
   * `unsupported` there would hide a serving peer. The five handlers are
   * registered in ONE block on the desktop (`agentHandlers.ts:71-79`, v2.2.2),
   * so a cursorless list answering `NOT_FOUND` / `UPGRADE_REQUIRED` still means
   * the whole face is absent. The citation names its tag because the clone does
   * not sit on it.
   */
  #tasksProbeVerdict(
    connection: DeviceConnection,
    error: unknown,
    probeable: boolean,
  ): Record<string, unknown> | undefined {
    if (!probeable) return undefined
    const reason = failureReason(error)
    if (reason !== 'NOT_FOUND' && reason !== 'UPGRADE_REQUIRED') return undefined
    this.#tasksUnsupported.add(connection)
    return this.#tasksUnsupportedVerdict()
  }

  #tasksUnsupportedVerdict(): Record<string, unknown> {
    return {
      error: 'unsupported',
      message:
        'this desktop does not serve the scheduled-task methods (agent.tasks.*); they need ' +
        'Cherry Studio 2.2.1 or newer',
    } satisfies Record<string, unknown>
  }

  // -------------------------------------------------------------------------
  // ④ cherry_read — the two-level baseline with {ref} aggregation
  // -------------------------------------------------------------------------

  #readTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_read',
      description:
        'Read a session\'s message history snapshot. Two-level baseline: `agent.sessions.get` ' +
        'supplies the history revision, `agent.messages.list` the messages, and each message\'s ' +
        'own revision the parts. Large part text is externalized by the peer and fetched and ' +
        'sha256-verified through `agent.content.read`. An unchanged message (same message ' +
        'revision) reuses its cached part LIST, fenced by that revision, so a repeated read of a ' +
        'quiet session costs no `agent.parts.list` RPC; externalized content is still fetched ' +
        'and sha256-verified on every read, so unverified bytes are never served from memory. An ' +
        'attachment is reported as METADATA by default, never as its bytes: a `kind: "file"` part, or a ' +
        'legacy `data` part named `file` (the metadata as JSON in `content.text`), comes back as ' +
        '`name`/`mediaType` (plus `byteLength` for the `file` kind) — with that metadata text ' +
        'emptied, or kept verbatim when the record carries a key this projection does not report. ' +
        'With `includeImages: true`, an ' +
        'uploaded `file` image is ALSO fetched through `agent.content.read`, sha256-verified, saved ' +
        'to the host attachment store and rendered as an image block beside this snapshot; that path ' +
        'requires the calling model route to declare image input and is refused before any content ' +
        'is read when it does not. A legacy `data` attachment (a desktop-local paste) carries no ' +
        'contentId, so its bytes are unreachable and it stays metadata-only. Non-image file parts ' +
        'likewise keep their metadata. A part left unread by that budget — cap reached, or an ' +
        'unlabelled part out of probe reads — keeps its metadata plus `imagesOmitted: "cap"`. ' +
        'Messages come NEWEST-first, so the ' +
        'first entry is the latest and `limit` drops the OLDEST messages — truncation never cuts ' +
        'inside a retained message\'s parts; a message whose own parts could not be fully read ' +
        'carries `incomplete`, and may carry `unavailableParts` when parts were unreadable. A ' +
        'failed message (`status: "error"`) may carry `failure: {reasonCode, retryable, ' +
        'message}` when the peer sent one — its classification, whether it judged a retry ' +
        'worthwhile, and a bounded summary; the peer\'s `source` and `context.responseBody` ' +
        'are never projected. The ' +
        'answer is ALSO bounded by an output budget: `truncated` with `truncationReason: ' +
        '"aggregate-bytes"` means the walk stopped because the result reached its size limit, ' +
        'not because `limit` was reached — raising `limit` does NOT reach the messages left out ' +
        '(it only costs more round trips and stops at the same budget). THE OLDER MESSAGES ARE ' +
        'REACHED BY THE RESUME TOKEN: a truncated answer carries `messagesResumeCursor` when the ' +
        'stop point can be named — absent when it cannot, e.g. an empty or malformed position, a ' +
        'token past the length ceiling, or no anchor id — and ' +
        'passing it back as `messagesResumeCursor` continues the walk from there (`limit` then ' +
        'bounds how many messages are returned FROM that point). The two token forms are ' +
        '`"cursor:<peer position>"` (the walk consumed its whole page window) and ' +
        '`"after:<messageId>"` (it stopped inside the window; the read restarts at the newest end ' +
        'and resumes strictly after that message). A token this tool did not emit is refused ' +
        'locally rather than forwarded, and an `after:` anchor that no longer exists in the ' +
        'history is an error, not an empty page. A `truncationReason` of "limit" is the caller\'s ' +
        'own ceiling and is reached by raising `limit`. Either way the newest message is always ' +
        'returned whole.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          sessionId: { type: 'string', description: 'The session to read.' },
          limit: {
            type: 'integer',
            description:
              `Maximum number of messages to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}. Distinct from ` +
              'the output budget: the answer may stop earlier with `truncationReason: "aggregate-bytes"`, ' +
              'which a larger `limit` does not extend — the resume token, when one is returned, is how ' +
              'older messages are reached.',
          },
          messagesResumeCursor: {
            type: 'string',
            description:
              'A `messagesResumeCursor` a previous truncated read (this tool, or cherry_send/cherry_wait) ' +
              'returned: `"cursor:<peer position>"` or `"after:<messageId>"`. Continues the walk at that ' +
              'stop point instead of at the newest message; `limit` bounds what comes back from there. ' +
              'Omit it to read from the newest message. A token this tool did not emit is refused locally, ' +
              `and ${MAX_RESUME_TOKEN_CHARS} characters is the ceiling.`,
          },
          includeImages: {
            type: 'boolean',
            description:
              'When true, fetch uploaded `file` images of a type this deployment accepts and return ' +
              'them as image blocks beside the snapshot (the part keeps the peer\'s media-type ' +
              'spelling; `image.mediaType` is normalised). Requires the calling ' +
              'model route to declare image input; a route without it is refused before any content ' +
              'is read. Desktop-local pasted images (legacy `data` parts) carry no bytes and stay ' +
              'metadata-only. At most a per-call image count/byte budget is read, with a probe budget ' +
              'for unlabelled files; a part over either keeps its metadata with `imagesOmitted: "cap"`. ' +
              'Defaults to false.',
          },
        },
        required: ['device', 'sessionId'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        // BEFORE any device work: a token is judged here, so a bad argument
        // never dials a device and never reaches the peer with an unvetted
        // cursor. The real desktop SILENTLY falls back to the newest page for
        // a malformed cursor, which would present the newest page again as
        // "continued history" — the refusal has to be ours.
        const resume = parseMessageResume(args['messagesResumeCursor'])
        // The image gate is also BEFORE device work: a deployment with no image
        // store cannot produce the blocks the caller asked for, and a route that
        // does not accept images would refuse them one content read later. Both
        // are stated here, where no dial and no `agent.content.read` has run.
        const includeImages = args['includeImages'] === true
        let images: ReadImageBudget | undefined
        if (includeImages) {
          const attachments = this.#deps.attachments?.()
          if (attachments === undefined) {
            return {
              error: 'unsupported',
              message:
                'this deployment has no host attachment service, so cherry_read cannot turn uploaded ' +
                'images into image blocks; call cherry_read without includeImages to read the text ' +
                'snapshot, whose attachment parts stay metadata-only',
            }
          }
          images = this.#imageBudget(attachments)
          await this.#assertImageCapableRoute(exec)
        }
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        const sessionId = requiredString(args, 'sessionId')
        const limit = aggregateLimit(args['limit'])

        // First-use ensure (spec §3.5): reading a session's history depends on
        // the subscription cache, so the session joins the same LRU pool the
        // send/wait tools use. A live subscription is left exactly as it is.
        await this.#ensureSubscription(record.deviceId, sessionId)

        return this.#readRound(connection, sessionId, limit, true, resume, images)
      },
      render: readRender,
    })
  }

  /**
   * ONE read round: re-pull the baseline, then list and project everything.
   *
   * `retryOnExpiry` implements the §6 REVISION_EXPIRED rule — a stale revision
   * re-pulls the baseline (`sessions.get` → `messages.list`) and retries the
   * WHOLE round ONCE. A second expiry is surfaced unchanged, so a peer whose
   * revisions never settle cannot loop the caller. `resume` travels with the
   * retry: the retry re-pulls the baseline because the history MOVED under the
   * walk, and the caller asked for the history after a position, not for one
   * particular attempt at it.
   */
  async #readRound(
    connection: DeviceConnection,
    sessionId: string,
    limit: number,
    retryOnExpiry: boolean,
    resume?: MessageResume,
    images?: ReadImageBudget,
  ): Promise<CherryReadSnapshot> {
    try {
      return await this.#readOnce(connection, sessionId, limit, resume, images)
    } catch (error) {
      if (retryOnExpiry && failureReason(error) === 'REVISION_EXPIRED') {
        console.warn(
          `[cherry-remote] session ${sessionId} history revision expired; re-pulling the baseline and retrying once`,
        )
        return this.#readRound(connection, sessionId, limit, false, resume, images)
      }
      throw error
    }
  }

  /**
   * One read round, bounded on TWO arms: the caller's `limit` (a message
   * count) and {@link AGGREGATE_BYTES} (the projected messages' size).
   *
   * The byte arm is the terminal faces' budget applied to this walk (issue
   * #29). Without it the COUNT was the only bound, so `cherry_read(limit:
   * 1000)` over a fat session paid for every message, every part and every
   * externalized content read before producing an answer of tens of megabytes
   * that the MCP boundary rejects — the caller lost the verdict along with the
   * content. The guarantees are the terminal walk's, restated:
   *
   *  - the budget is checked only AFTER a message is fully projected, so what a
   *    stop leaves out is the OLDER end and {@link CherryReadSnapshot.messages}
   *    are all returned WHOLE — the newest first, already taken before any
   *    check runs;
   *  - a stop is SURFACED (`truncated` + `truncationReason`), never silent;
   *  - the reason is `'aggregate-bytes'`, the terminal face's own member. It is
   *    NOT `'limit'`: the caller set no such limit, and telling them to raise
   *    one they already set above the budget would teach a remedy that cannot
   *    work (see {@link CherryReadSnapshot.messagesResumeCursor}).
   *
   * The verdict describes the walk that ACTUALLY happened, so the page
   * aggregate's own verdict is only inherited when the byte arm did not fire —
   * a walk the budget cut is not the page aggregate's `'limit'`/`'safety-bound'`
   * stop, even when the page aggregate also ran out.
   *
   * `resume` is where this walk starts (issue #26; absent = the newest
   * message). It is handed to `#aggregate` as the walk's own starting point, so
   * `limit` bounds what comes back FROM there, and the stop point is derived
   * from where THIS walk ended — never from the caller's token. That is what
   * makes repeated resumes a chain rather than a loop.
   */
  async #readOnce(
    connection: DeviceConnection,
    sessionId: string,
    limit: number,
    resume?: MessageResume,
    images?: ReadImageBudget,
  ): Promise<CherryReadSnapshot> {
    // A REVISION_EXPIRED retry re-runs this WHOLE round (#readRound), and the
    // images the abandoned attempt already committed are re-projected by it —
    // so the per-call budget restarts too. Without this an image read before
    // the expiry would be charged twice, and a later image could be omitted
    // for a budget the caller never actually spent.
    if (images !== undefined) {
      images.images = 0
      images.bytes = 0
      images.sniffAttempts = 0
    }
    const sessionResult = (await connection.rpc.request('agent.sessions.get', { sessionId })) as Record<
      string,
      unknown
    >
    const session = isRecord(sessionResult['session']) ? sessionResult['session'] : {}
    const historyRevision = session['historyRevision']
    if (typeof historyRevision !== 'string') {
      throw new Error(`agent.sessions.get returned no historyRevision for session ${sessionId}`)
    }

    // The paged-summaries dialect (issue #105) from the ONE helper both message
    // faces share: `partsMode` only for a peer whose hello advertised it.
    const messageList = messageListRequest(connection)
    let userTurnCount: number | undefined
    let firstPage = true
    const page = await this.#aggregate(
      connection,
      'agent.messages.list',
      { sessionId, historyRevision, ...messageList.params },
      (result) => {
        // FIRST PAGE only, per the protocol: `userTurnCount` rides the page that
        // starts the walk. A later page carrying it must NOT be adopted when
        // the first page omitted it (spec §6.6, D11).
        if (firstPage) {
          firstPage = false
          const count = result['userTurnCount']
          if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) userTurnCount = count
        }
        return { ...arrayOf(result['items']), nextCursor: result['nextCursor'] }
      },
      {
        limit,
        safetyBound: MAX_AGGREGATE_LIMIT,
        maxPerPage: messageList.maxPerPage,
        resume:
          resume === undefined
            ? undefined
            : resume.kind === 'cursor'
              ? { kind: 'cursor', cursor: resume.cursor }
              : {
                  kind: 'anchor',
                  messageId: resume.messageId,
                  // `messageIdOf` — the SAME reading `#projectMessage` prints, so
                  // this bridge can never emit an `after:` anchor its own scan
                  // cannot match. An item with no id reads as `''` and can never
                  // BE the anchor.
                  idOf: (raw) => {
                    const id = messageIdOf(raw)
                    return id === '' ? undefined : id
                  },
                },
      },
    )

    const messages: CherryReadMessage[] = []
    let projectedBytes = 0
    let outOfBudget = false
    for (const raw of page.items) {
      const message = await this.#projectMessage(
        connection,
        sessionId,
        raw,
        images === undefined ? {} : { images },
      )
      messages.push(message)
      projectedBytes += JSON.stringify(message).length
      // AFTER the message is complete — the budget trims what comes NEXT, never
      // what has already been taken, so `messages[0]` is always whole.
      if (projectedBytes >= AGGREGATE_BYTES) {
        outOfBudget = true
        break
      }
    }
    // A BYTE stop is truncation only when messages were LEFT BEHIND: spending
    // the budget on the peer's last message is a complete walk (same boundary
    // rule as the terminal walk).
    const exhausted = outOfBudget && (messages.length < page.items.length || page.truncated)
    const truncated = exhausted || page.truncated
    const truncationReason: CherryTruncationReason | undefined = exhausted
      ? 'aggregate-bytes'
      : page.truncationReason
    // The stop point, in the ONE vocabulary both message-walk faces use
    // ({@link messageResumeToken}). The last RETURNED message is the anchor
    // when the walk stopped inside its collected window; otherwise the page's
    // own position is the stop.
    const resumeToken = messageResumeToken(page, messages.length, messages[messages.length - 1]?.messageId)
    return {
      session,
      messages,
      truncated,
      ...(truncationReason === undefined ? {} : { truncationReason }),
      // Only a TRUNCATED walk has unread history, and the token then marks the
      // stop point (OLDER messages remain unread) —
      // {@link CherryReadSnapshot.messagesResumeCursor}. Whether that stop can
      // be NAMED is not the walk's verdict: it depends on the peer's payload,
      // and {@link messageResumeToken} is the ONE place that judges it — content
      // through `nameableRemainder`, length through `withinResumeTokenCeiling`,
      // and, for a POSITION only, the retired-v1 check
      // ({@link nameablePeerPosition}; the anchor arm deliberately skips it,
      // exactly as `parseMessageResume`'s `after:` branch does). The refusal
      // cases are therefore not enumerated again here.
      //
      // The key is OMITTED rather than emitted `undefined`, and its absence only
      // means something once read together with `truncated`: the two cases have
      // opposite meanings —
      //
      //  - a COMPLETE walk (nothing older left): `truncated: false`, no token —
      //    the absence really does say "nothing older left";
      //  - a TRUNCATED walk whose stop point cannot be named: `truncated: true`
      //    plus a `truncationReason`, no token — OLDER MESSAGES REMAIN UNREAD,
      //    and the absence never means they ran out. The remedy follows the
      //    REASON: only a `limit` stop answers to a wider `limit`; a
      //    `safety-bound` stop is the internal circuit breaker, and an
      //    `aggregate-bytes` stop is this answer's own output budget, which a
      //    wider `limit` does not move (more round trips, same budget). A
      //    `deadline` stop is a WAIT face's reason — `cherry_read` carries no
      //    deadline — so it is never this literal's.
      ...(truncated && resumeToken !== undefined ? { messagesResumeCursor: resumeToken } : {}),
      ...(userTurnCount === undefined ? {} : { userTurnCount }),
    }
  }

  /**
   * One message: obtain its parts under the message's OWN revision, then resolve
   * each part's content.
   *
   * THE ONE PROJECTION every face uses (`cherry_read` and the terminal/timeout/
   * idle aggregates), which is why the read cache lives HERE and nowhere else:
   * the parts lookup is at the top, the store right after a miss, and no caller
   * keeps a second path.
   *
   * TWO STEPS, and the cache sits between them on purpose:
   *
   *  1. THE LIST — the parts RECORDS, from `agent.parts.list` or, on a hit, from
   *     the cached page ({@link CherryToolEngine.#cachedPartsPage}). Fenced by
   *     the row's message revision, which is the peer's own rule (it refuses
   *     `agent.parts.list` with `REVISION_EXPIRED` for a stale
   *     `messageRevision`). A hit is therefore the list a fresh walk would have
   *     returned UNDER THAT RULE — no stronger: the revision is
   *     `String(Date.parse(updatedAt))`, a millisecond clock, so two writes
   *     inside one millisecond keep the revision equal while the parts differ.
   *     That is the protocol's own assumption about the fence, shared by every
   *     revision-checked operation, not something the cache introduces.
   *  2. THE PROJECTION — {@link CherryToolEngine.#projectPart} over those
   *     records, which fetches and sha256-verifies every `{ref}`. This step runs
   *     on EVERY read, hit or miss: the revision fence says nothing about the
   *     content store behind a ref, so the cache must never be able to serve
   *     unverified bytes. A missed re-walk therefore costs one
   *     `agent.parts.list`; a hit costs zero of those and still pays every
   *     content read it owes.
   */
  async #projectMessage(
    connection: DeviceConnection,
    sessionId: string,
    raw: Record<string, unknown>,
    options: ProjectionOptions = {},
  ): Promise<CherryReadMessage> {
    const messageId = messageIdOf(raw)
    const revision = String(raw['revision'] ?? '')
    // FENCED BY THE PEER'S OWN REVISION: the row just served by
    // `agent.messages.list` is the fence, so a hit is the list the walk below
    // would have returned under that same rule (a stale revision would be
    // REVISION_EXPIRED at the peer, not a different answer). The rule's own
    // resolution is a millisecond timestamp, and that limit is the PEER's —
    // shared with every other revision-checked operation, not added here.
    let page = this.#cachedPartsPage(connection.record.deviceId, messageId, revision)
    if (page === undefined) {
      // A message's parts are read to COMPLETION: the caller's `limit` bounds
      // MESSAGES, so any part budget here would drop content from the snapshot.
      // The walk therefore runs until the peer reports `nextCursor: null`, with
      // `DEFAULT_PARTS_SAFETY_BOUND` as a pure circuit-breaker against a peer
      // that never terminates — and tripping it is reported, never silent.
      page = await this.#aggregate(
        connection,
        'agent.parts.list',
        { sessionId, messageId, messageRevision: revision },
        (result) => ({ ...arrayOf(result['items']), nextCursor: result['nextCursor'] }),
        {
          limit: Number.POSITIVE_INFINITY,
          safetyBound: this.#partsSafetyBound,
          // Parts records are the fattest per item (inline text), so they ride
          // the tightest derived clamp.
          maxPerPage: PARTS_LIST_PAGE_CLAMP,
          // A wait answer's budget reaches the parts walk too (issue #21): a
          // message's parts are read to COMPLETION, so without this a single fat
          // message could outlive the whole answer. A deadline stop returns the
          // parts read so far and marks the message `incomplete`
          // (`partsTruncated: 'deadline'`), never a silently short list.
          deadline: options.deadline,
        },
      )
      // The REFUSAL list lives in the store (`#rememberPartsPage`), the one
      // place it can be enforced for every current and future caller. The walk's
      // own RESULT is what is held — not the projection built below, whose
      // `{ref}` text is re-resolved and re-verified on every read.
      this.#rememberPartsPage(connection.record.deviceId, messageId, revision, page)
    }

    const parts: CherryReadPart[] = []
    for (const part of page.items) {
      parts.push(await this.#projectPart(connection, sessionId, part, options))
    }
    const partsTruncated = page.truncated ? (page.truncationReason ?? 'safety-bound') : undefined
    // The message-level completeness verdict is set HERE, the one projection
    // every face shares (`cherry_read` and the three terminal aggregates), so
    // no caller can be told a different story by a different tool about the
    // same message. Two ways to be incomplete, counted separately: parts that
    // failed keep `unavailable` (the count says how many), a circuit-broken
    // walk has no failing part at all — its list is merely short — so the count
    // stays absent rather than claiming a zero.
    const unavailableParts = parts.filter((part) => part.unavailable !== undefined).length
    const incomplete = unavailableParts > 0 || partsTruncated !== undefined
    const failure = projectMessageFailure(raw)
    return {
      messageId,
      revision,
      role: String(raw['role'] ?? ''),
      status: String(raw['status'] ?? ''),
      ...(failure === undefined ? {} : { failure }),
      parts,
      // A circuit-broken part list advertises itself: the caller can see that
      // this message is incomplete and that later parts are still unread, so
      // content is never dropped silently. `partsResumeCursor` below is that
      // stop point — a marker, not an input (see the field's docblock; the
      // message faces' stop point IS an input, this one is not).
      ...(partsTruncated === undefined
        ? {}
        : {
            partsTruncated,
            ...(page.nextCursor === undefined ? {} : { partsResumeCursor: page.nextCursor }),
          }),
      ...(incomplete ? { incomplete: true as const } : {}),
      ...(unavailableParts > 0 ? { unavailableParts } : {}),
    }
  }

  /**
   * One part, with `{ref}` content resolved through `agent.content.read`.
   *
   * The slices are reassembled in ≤24 KiB steps and the WHOLE content's sha256
   * (what the ref advertises, and what the peer returns on every slice) is
   * verified against the reassembled bytes before any text is handed back.
   */
  async #projectPart(
    connection: DeviceConnection,
    sessionId: string,
    raw: Record<string, unknown>,
    options: ProjectionOptions = {},
  ): Promise<CherryReadPart> {
    const partId = String(raw['partId'] ?? '')
    const revision = String(raw['revision'] ?? '')
    const kind = String(raw['kind'] ?? '')
    const content = isRecord(raw['content']) ? raw['content'] : {}

    // A FILE PART IS NEVER RESOLVED AS TEXT, whatever shape its reference
    // takes. Cherry ≥ 2.1.5 projects an uploaded attachment as
    // `{kind: 'file', name, ref}` — a TOP-LEVEL `ref`, no `content` at all —
    // and `agent.content.read` really will serve those bytes. Decoding them as
    // UTF-8 would mangle binary and pull megabytes into the context window, so
    // the DEFAULT face is the file's metadata with an empty body.
    //
    // `includeImages` (#307) opens exactly ONE exception: an image accepted by
    // the deployment is fetched as BYTES, verified, and committed to the host
    // attachment store as an `image` block. Every other file part — and every
    // legacy `data` attachment, whose local paste has no contentId at all —
    // keeps the metadata-only face.
    //
    // (`{ref}` nested under `content` on a `file` part is not the real peer's
    // shape, but it is schema-legal — `partSchema`'s file variant is a loose
    // object — and the same rule is the safe one for it.)
    if (kind === 'file') {
      const face = this.#attachmentFace(kind, raw, content)
      const projected =
        options.images === undefined
          ? undefined
          : await this.#projectImagePart(
              connection,
              sessionId,
              raw,
              content,
              face,
              options.images,
              options.deadline,
            )
      return {
        partId,
        kind,
        revision,
        content: '',
        ...face,
        ...(projected?.image === undefined ? {} : { image: projected.image }),
        ...(projected?.omitted === true ? { imagesOmitted: 'cap' as const } : {}),
        ...(projected?.unavailable === undefined ? {} : { unavailable: projected.unavailable }),
        ...(typeof raw['state'] === 'string' ? { state: raw['state'] } : {}),
        ...(typeof raw['toolName'] === 'string' ? { toolName: raw['toolName'] } : {}),
        ...(typeof raw['toolCallId'] === 'string' ? { toolCallId: raw['toolCallId'] } : {}),
      }
    }

    let text: string
    if (typeof content['text'] === 'string') {
      text = content['text']
    } else if (isRecord(content['ref'])) {
      // PER-PART DEGRADATION (bounded failure). One `{ref}` the peer will not
      // serve costs THIS part's text, not the whole snapshot: a read is a page
      // of history, and a failed content pin (an expired lease, a transient
      // fault) would otherwise make every other message in the same page
      // unreachable. The part stays in the result with `unavailable` naming the
      // fault, so the loss is VISIBLE rather than silent.
      // ONE PROCESS-WIDE SLOT for the WHOLE assembly (issue #39): slices,
      // digest, decode — the window in which the ~3× transient peak exists. The
      // slot is released on EVERY path, including a degradable per-part failure
      // (`finally`), so a peer's refusal cannot leak capacity.
      //
      // A wait for the slot is part of the answer's budget: `acquire` abandons
      // a queued caller at its deadline (`ContentGateTimeoutError`), which the
      // catch below degrades to this part's `unavailable` — the same class as a
      // content read the budget cut. Once the walk is RUNNING it is not
      // interrupted here; its per-slice requests carry the same deadline to the
      // transport, which is where the I/O actually stops.
      try {
        // A ref that can never be read is refused BEFORE a slot is queued for
        // (review finding 2): otherwise a zero-I/O refusal spends a queue
        // position, and under contention with a spent budget it would report
        // "the budget ran out while waiting for a slot" about a part that was
        // never readable — sending the caller to their own clock instead of to
        // the ref's declared size.
        const refusal = this.#externalizedRefusal(content['ref'])
        if (refusal !== undefined) throw refusal
        // The gate slot is taken INSIDE the walk, not here (#365): a read that
        // joins a walk already in flight must not hold a second slot for work
        // it did not do.
        text = await this.#readExternalized(connection, sessionId, content['ref'], options.deadline)
      } catch (error) {
        // An INTEGRITY failure is not degradable: see `#degradableReadFailure`.
        if (!this.#degradableReadFailure(error)) throw error
        return {
          partId,
          kind,
          revision,
          content: '',
          unavailable: unavailableReason(error),
          ...(typeof raw['state'] === 'string' ? { state: raw['state'] } : {}),
          ...(typeof raw['toolName'] === 'string' ? { toolName: raw['toolName'] } : {}),
          ...(typeof raw['toolCallId'] === 'string' ? { toolCallId: raw['toolCallId'] } : {}),
        }
      }
    } else {
      text = ''
    }

    // A LEGACY ATTACHMENT is a `data` part whose metadata is JSON TEXT, not an
    // object (see {@link CherryToolEngine.#attachmentFace}). The face is lifted
    // here, from the ALREADY-RESOLVED text — the same text a `{ref}` payload
    // resolves to — so an externalized metadata record lifts identically.
    const legacy = this.#legacyAttachment(kind, raw, text)
    return {
      partId,
      kind,
      revision,
      // THE CONTENT RULE: the JSON text is emptied only when EVERY key of the
      // record is one the face projects; a record carrying keys we do not
      // project keeps its raw text, so nothing is silently dropped.
      content: legacy === undefined ? text : legacy.remainder,
      ...(legacy === undefined
        ? this.#attachmentFace(kind, raw, content)
        : this.#attachmentFace(kind, raw, content, legacy.record)),
      ...(typeof raw['state'] === 'string' ? { state: raw['state'] } : {}),
      ...(typeof raw['toolName'] === 'string' ? { toolName: raw['toolName'] } : {}),
      ...(typeof raw['toolCallId'] === 'string' ? { toolCallId: raw['toolCallId'] } : {}),
    }
  }

  /**
   * The per-CALL image budget for one `cherry_read(includeImages: true)`
   * (#307).
   *
   * The deployment's own `imageLimits` can only TIGHTEN the engine defaults: a
   * host that accepts two images per message must not be asked for four, and a
   * host with a 1 MiB message budget must not be handed 8. `maxImageBytes` is
   * kept separately because it is a PER-IMAGE refusal (a single picture the
   * store would reject), while `maxBytes` is the call-wide sum.
   */
  #imageBudget(attachments: AttachmentServiceLike): ReadImageBudget {
    const limits = attachments.imageLimits
    const floor = (value: number): number =>
      Number.isFinite(value) && value > 0 ? Math.floor(value) : 0
    const maxImages = Math.min(this.#readImagesPerCall, floor(limits.maxImagesPerMessage))
    return {
      attachments,
      maxImages,
      maxBytes: Math.min(this.#readImageBytesPerCall, floor(limits.maxMessageImageBytes)),
      maxImageBytes: floor(limits.maxImageBytes),
      images: 0,
      bytes: 0,
      sniffAttempts: 0,
      maxSniffs: maxImages * SNIFF_ATTEMPTS_PER_IMAGE_SLOT,
    }
  }

  /**
   * Prove the CALLING ROUTE accepts image input before a single image byte is
   * fetched (#307).
   *
   * Deliberately the same gate `read_image` applies: the session's latest routed
   * provider/model is read from the request header first and the agent options
   * second, then the host's `llm.resolveModelInfo` must declare `image` among
   * the input modalities. A text-only route is refused HERE, before any
   * `agent.content.read`, so the caller is never charged for bytes it could not
   * display — and never handed a silent "no image" answer for a route that
   * would have refused it.
   *
   * `exec` is optional on the host contract (a nested/PTC dispatch may arrive
   * without an agent); that case cannot resolve a route and is refused with the
   * same guidance as a missing provider/model.
   */
  async #assertImageCapableRoute(exec: CherryToolExec | undefined): Promise<void> {
    const agent = exec?.agent
    if (!isRecord(agent)) throw new Error(IMAGE_ROUTE_UNRESOLVED)
    const options = isRecord(agent['options']) ? agent['options'] : {}
    const session = isRecord(agent['session']) ? agent['session'] : {}
    let header: unknown
    if (typeof session['requestHeader'] === 'function') {
      header = (session['requestHeader'] as () => unknown)()
    }
    const config = isRecord(header) && isRecord(header['config']) ? header['config'] : {}
    const provider = optionalString(config['provider']) ?? optionalString(options['provider'])
    const model = optionalString(config['model']) ?? optionalString(options['model'])
    const llm = this.#deps.llm?.()
    if (provider === undefined || model === undefined || llm === undefined) {
      throw new Error(IMAGE_ROUTE_UNRESOLVED)
    }
    const active = await llm.resolveModelInfo(provider, model, exec?.signal)
    if (active.inputModalities === undefined || !active.inputModalities.includes('image')) {
      throw new Error(
        `cannot read images from this session: model "${model}" does not declare image input; ` +
          'switch to an image-capable model to read images',
      )
    }
  }

  /**
   * The first bytes of a ref, read ONLY to identify its format (#396).
   *
   * Unverified on purpose, and it must stay that way: a sniff decides whether a
   * part is worth a full walk, so spending the walk's sha256 budget on it would
   * defeat the point. The bytes it returns never leave this method — no caller
   * stores them, returns them, or counts them as content — and the walk that
   * follows re-reads the same prefix and certifies the whole.
   *
   * Every failure is `undefined`: a guess that cannot be made is not an error,
   * and a part this face does not own must not turn into a failed read. It still
   * takes a content-gate slot, because the request it makes is real.
   */
  async #sniffImageMediaType(
    connection: DeviceConnection,
    sessionId: string,
    ref: Record<string, unknown>,
    deadline?: AssemblyDeadline,
  ): Promise<string | undefined> {
    const contentId = String(ref['contentId'] ?? '')
    const revision = String(ref['revision'] ?? '')
    // THE SLOT WAIT IS PART OF THE GUESS, not of the answer (#396). Acquiring
    // inside the `try` is what keeps a spent budget from escaping: the gate
    // raises `ContentGateTimeoutError` when a QUEUED caller's instant passes,
    // and the walk's own acquire is caught by `#projectImagePart` and degraded
    // to one part's `unavailable`. A sniff that threw it would fail the WHOLE
    // read over a part nobody knows is an image — so here it is just another
    // guess that could not be made. Today `cherry_read` passes no deadline and
    // the gate refuses only WITH one, so this arm is a guard, not a live path;
    // it stays for the budgeted caller that would otherwise regress.
    let releaseSlot: (() => void) | undefined
    try {
      releaseSlot = await this.#contentGate.acquire(deadline?.instant)
      const slice = (await connection.rpc.request(
        'agent.content.read',
        { sessionId, contentId, revision, offset: '0', maxBytes: IMAGE_SNIFF_BYTES },
        deadline === undefined ? undefined : { deadline: deadline.instant },
      )) as Record<string, unknown>
      // THE SLICE MUST ECHO THE REQUEST (#396). The walk asserts all three
      // before splicing bytes; a guess has no such check to inherit, and a peer
      // that answers a different position would have us label these bytes with
      // a type read from somewhere else. A mismatch is no claim, not a failure.
      if (
        String(slice['offset'] ?? '') !== '0' ||
        String(slice['contentId'] ?? '') !== contentId ||
        String(slice['revision'] ?? '') !== revision
      ) {
        return undefined
      }
      const data = typeof slice['dataBase64'] === 'string' ? slice['dataBase64'] : ''
      // The walk bounds the base64 LENGTH before decoding (a peer that serves
      // more than it was asked for must not size our buffer); a guess does the
      // same, and anything above the ceiling is simply no claim.
      if (data.length > Math.ceil(IMAGE_SNIFF_BYTES / 3) * 4) return undefined
      return imageMediaTypeFromHeader(Buffer.from(data, 'base64'))
    } catch {
      return undefined
    } finally {
      releaseSlot?.()
    }
  }

  /**
   * One `kind: 'file'` part's IMAGE, under the call's budget (#307).
   *
   * Three outcomes, none of which fails the read by itself:
   *
   *  - `image` — the peer's bytes were fetched through the verified walk, their
   *    sha256 matched, and the host attachment store committed them.
   *  - `omitted: true` — the call's image count/byte budget (or the deployment's
   *    own per-image/message limits) had no room, or the probe budget could not
   *    tell whether the part held a picture at all. The part keeps its metadata
   *    and says `imagesOmitted: 'cap'`.
   *  - `unavailable` — the store refused the image (`AttachmentError`), or the
   *    peer could not serve the bytes (the degradable class). Same treatment as
   *    a failed text ref: the part stays, the loss is named.
   *
   * An INTEGRITY failure still throws: unverified bytes are never handed to the
   * attachment store, let alone to the model.
   *
   * Returns `{}` for a part this face does not own — a non-image, a media type
   * the deployment does not accept, or a `file` record with no ref.
   */
  async #projectImagePart(
    connection: DeviceConnection,
    sessionId: string,
    raw: Record<string, unknown>,
    content: Record<string, unknown>,
    face: { name?: string; mediaType?: string },
    images: ReadImageBudget,
    deadline?: AssemblyDeadline,
  ): Promise<{ image?: ToolImageAttachment; omitted?: true; unavailable?: string }> {
    const ref = isRecord(raw['ref']) ? raw['ref'] : isRecord(content['ref']) ? content['ref'] : undefined
    // MIME types are CASE-INSENSITIVE (RFC 2045): a peer that spells the type
    // `IMAGE/PNG` means the same thing, and the deployment's accepted list is
    // lowercase. Normalise ONCE, here, and hand the store the normalised value
    // so a host that validates its own limits does not reject it later.
    const declaredType = face.mediaType?.toLowerCase()
    if (ref === undefined) return {}
    const accepted = images.attachments.imageLimits.mediaTypes
    // A DECLARED image type the deployment accepts is taken at its word: the
    // peer owns the label, and a sniff read would cost a round trip for a part
    // that is already eligible.
    let mediaType =
      declaredType !== undefined &&
      declaredType.startsWith('image/') &&
      accepted.includes(declaredType)
        ? declaredType
        : undefined
    if (mediaType === undefined) {
      // A LABEL THAT SAYS NOTHING (#396). The desktop types an attachment from
      // its filename, so a picture with no extension arrives as
      // `application/octet-stream` — the face used to drop it silently. Any
      // OTHER label (`text/plain`, `application/pdf`, …) is a claim that the
      // bytes are not a picture and is believed WITHOUT a read: sniffing every
      // attachment would spend a content read on each text file and PDF in the
      // history, which is the cost `#307`'s metadata-only default exists to
      // avoid. The ticket's "not `image/*`" arm was written before that
      // trade-off was visible; this is the narrower rule, on purpose.
      //
      // The probe budget counts READS, not pictures: a miss must not spend a
      // picture's slot (that starved a picture behind a run of `octet-stream`
      // text files, #401), but a message of a hundred such files must not buy a
      // hundred reads either. `SNIFF_ATTEMPTS_PER_IMAGE_SLOT` reads are allowed
      // per image slot; past them the part is `cap`, because the tool cannot
      // rule out a picture and silence is the loss #396 exists to end.
      //
      // The PICTURE budget is `images` — what the store actually KEPT — and it
      // is judged once, below, after the sniff: a picture the store refused
      // costs one `unavailable` part, not a slot, so the next picture may still
      // be read. A sniffed type the deployment does not accept stays unmarked,
      // exactly as a DECLARED type outside `mediaTypes` does.
      if (!isUnlabelled(declaredType)) return {}
      if (images.sniffAttempts >= images.maxSniffs) return { omitted: true }
      images.sniffAttempts += 1
      const sniffed = await this.#sniffImageMediaType(connection, sessionId, ref, deadline)
      if (sniffed === undefined || !accepted.includes(sniffed)) return {}
      mediaType = sniffed
    }

    const declared = declaredRefBytes(ref)
    // Judged AFTER the sniff on purpose: a part whose bytes ARE a picture is
    // reported as omitted (`imagesOmitted: 'cap'`), the same as a declared one,
    // rather than vanishing with no marker — the silent loss #396 opened with.
    if (images.images >= images.maxImages) return { omitted: true }
    if (declared !== undefined) {
      // A single picture above the store's per-image ceiling can never be
      // accepted; spending a content walk on it would turn a deterministic
      // refusal into a slower one.
      if (declared > images.maxImageBytes) return { omitted: true }
      if (images.bytes + declared > images.maxBytes) return { omitted: true }
    }
    const remaining = images.maxBytes - images.bytes
    if (remaining <= 0) return { omitted: true }

    // ONE PROCESS-WIDE SLOT, exactly like a text ref (issue #39): the walk's
    // transient peak is the same whether the bytes end in text or in an image.
    let releaseSlot: (() => void) | undefined
    try {
      releaseSlot = await this.#contentGate.acquire(deadline?.instant)
      const bytes = await this.#readVerifiedBytes(connection, sessionId, ref, remaining, deadline)
      // THE BYTES OUTRANK THE LABEL (#396). A file renamed from `.jpg` to
      // `.png` declares `image/png` and holds JPEG bytes; handing the store the
      // declaration would make it judge the picture against the wrong type. The
      // sniffed type wins whenever the deployment accepts it — the declaration
      // stands only when the bytes name no format this code knows.
      const sniffedType = imageMediaTypeFromHeader(bytes)
      const effective =
        sniffedType !== undefined && accepted.includes(sniffedType) ? sniffedType : mediaType
      const saved = await images.attachments.saveImage({
        data: bytes,
        mediaType: effective,
        ...(face.name === undefined ? {} : { name: face.name }),
      })
      // Count what the WIRE cost, not what the store kept: a normalizing store
      // may shrink the image, and the per-call budget exists to bound fetching.
      images.images += 1
      images.bytes += bytes.length
      return {
        image: {
          attachmentId: saved.attachmentId,
          mediaType: saved.mediaType,
          bytes: saved.bytes,
          width: saved.width,
          height: saved.height,
          ...(saved.name === undefined ? {} : { name: saved.name }),
        },
      }
    } catch (error) {
      if (error instanceof ContentByteCapError) return { omitted: true }
      // An `AttachmentError` from `saveImage` lands in this same arm: it carries
      // no `failureReason`, so the part keeps its metadata and names the store's
      // own message. An INTEGRITY failure still throws above this catch's reach.
      if (!this.#degradableReadFailure(error)) throw error
      return { unavailable: unavailableReason(error) }
    } finally {
      releaseSlot?.()
    }
  }

  /**
   * The ONE place a legacy `data` part is recognised as an attachment: the
   * structural discriminator, the JSON parse, and the lossless CONTENT rule.
   *
   * The legal legacy face is `{kind: 'data', name: 'file', content: {text:
   * '{\"mediaType\":…,\"filename\":…}'}}` — the metadata SERIALIZED AS JSON in
   * `content.text`, observed on the wire (2.1.7 desktop, image upload,
   * 2026-10-22). An OBJECT inside `content` is not producible by a conforming
   * peer at all: the pinned protocol 0.7.0 types `content` as a strict
   * `{text}` | `{ref}` union, so the old documentation described a shape no
   * peer can emit — and the real one was never lifted, which is how an image
   * upload reached a model as a JSON blob.
   *
   * WHY THE NAME IS THE DISCRIMINATOR, and why it is not a heuristic: the
   * desktop labels every `data` part with its data KIND in `name` — an
   * attachment is `'file'`, a task event is `'data-compaction-anchor'`, an
   * error is `'data-error'` — and the protocol types that field as an
   * `opaqueId`. This lift therefore REQUIRES the label to be the literal
   * `'file'` rather than ASSUMING every peer sets one: a `data` part that
   * carries no name reads as no name, is not lifted, and passes through
   * untouched. Several of those payloads are JSON too, so "the text parses"
   * proves nothing; `'file'` is the one label that means "this is an
   * attachment".
   *
   * NOTHING IS EVER DEGRADED: a text that does not parse, parses to a
   * non-record, or carries neither `mediaType` nor `filename` as a string is
   * not an attachment, and the part passes through COMPLETELY unchanged
   * (`remainder` is the raw text, no field is lifted) — this runs on every
   * `data` part of every read, so a throw here would take down the whole
   * snapshot.
   *
   * THE CONTENT RULE: `remainder` is EMPTY when every key of the record is one
   * this face projects (`mediaType`, `filename`) — the metadata is fully
   * represented, and a model sees structure rather than a blob. A record
   * carrying ANY other key keeps its raw text, so a field we do not project is
   * never silently dropped (lossless by default). That promise is about KEYS: a
   * key we DO project whose value is not a string (say `mediaType: 123`) is
   * counted as represented — the key survives — and reports no field, because
   * this face lifts strings only. Emptied text therefore means "every key was
   * one of ours", not "every value produced a field".
   */
  #legacyAttachment(
    kind: string,
    raw: Record<string, unknown>,
    text: string,
  ): { record: Record<string, unknown>; remainder: string } | undefined {
    if (kind !== 'data' || optionalString(raw['name']) !== 'file') return undefined
    let parsed: unknown
    try {
      parsed = JSON.parse(text) as unknown
    } catch {
      return undefined
    }
    if (!isRecord(parsed)) return undefined
    // At least ONE projected key must be a string: a record naming neither
    // `mediaType` nor `filename` says nothing about an attachment, whatever
    // its name label claims.
    if (optionalString(parsed['filename']) === undefined && optionalString(parsed['mediaType']) === undefined) {
      return undefined
    }
    const everythingLifted = Object.keys(parsed).every((key) => key === 'mediaType' || key === 'filename')
    return { record: parsed, remainder: everythingLifted ? '' : text }
  }

  /**
   * The descriptive metadata of an attachment part — and deliberately NOT a
   * way to reach its bytes.
   *
   * Two legal faces are covered, because both are inside the verified range and
   * they disagree about where the metadata lives:
   *
   *  - **Cherry ≥ 2.1.5** — `{kind: 'file', name, ref}`, ref at the TOP level.
   *  - **legacy** — `{kind: 'data', name: 'file', content: {text: '<JSON>'}}`,
   *    the metadata as JSON TEXT. {@link CherryToolEngine.#legacyAttachment}
   *    parses it and passes the record in here.
   *
   * A THIRD arm — a `data` part carrying `{mediaType, filename}` as an OBJECT
   * inside `content` — is schema-ILLEGAL under the pinned protocol (see the
   * docblock above) and stays as a DEFENSIVE lift for a peer that violates it.
   * It is not the 2.1.4 projection: that story was wrong, and a misbehaving
   * peer's parts are not re-validated client-side, so the guarded arm costs
   * nothing and covers exactly the peer it was written for.
   *
   * Only string fields are lifted: a null `filename` (the peer's explicit "no
   * name") stays absent rather than becoming the string "null". Anything a
   * caller needs beyond this — the bytes — stays behind `agent.content.read`,
   * which this plugin does not call for a file part.
   *
   * WHEN A PARSED `metadata` RECORD IS PRESENT IT IS AUTHORITATIVE. A legacy
   * attachment's record can arrive externalized as `{ref}`, and that ref is the
   * peer's serialization ENVELOPE, not the attachment's description: its
   * `mediaType` is the literal `'text/plain'` the envelope is labelled with and
   * its `byteLength` is the JSON metadata's own byte count. Letting either
   * outrank the record would report `text/plain` as an image's media type and a
   * size that is not the file's — so the record wins the media type, and this
   * face reports NO `byteLength` at all (a legacy `data` part carries none). The
   * `file` arm is untouched: there the ref IS the file's own description.
   */
  #attachmentFace(
    kind: string,
    raw: Record<string, unknown>,
    content: Record<string, unknown>,
    metadata?: Record<string, unknown>,
  ): { name?: string; mediaType?: string; byteLength?: string } {
    if (kind !== 'file' && kind !== 'data') return {}
    const ref = isRecord(raw['ref']) ? raw['ref'] : isRecord(content['ref']) ? content['ref'] : {}
    // WHERE the name lives is part of the shape, not a matter of preference: on
    // a `file` part `name` IS the filename, while a `data` part's `name` is the
    // data KIND label (the attachment's is the literal `'file'`), so a legacy
    // filename can only come from the metadata record's `filename`. Reading
    // `name` for the data kind would report "file" as the attachment's name.
    const name =
      kind === 'file'
        ? optionalString(raw['name'])
        : (optionalString(metadata?.['filename']) ?? optionalString(content['filename']))
    const mediaType =
      kind === 'data' && metadata !== undefined
        ? (optionalString(metadata['mediaType']) ?? optionalString(content['mediaType']))
        : (optionalString(ref['mediaType']) ??
          optionalString(metadata?.['mediaType']) ??
          optionalString(content['mediaType']))
    // A legacy `data` part carries no `byteLength`: the only ref it can have is
    // the metadata envelope's, whose length describes the RECORD.
    const byteLength = kind === 'file' ? optionalString(ref['byteLength']) : undefined
    return {
      ...(name === undefined ? {} : { name }),
      ...(mediaType === undefined ? {} : { mediaType }),
      ...(byteLength === undefined ? {} : { byteLength }),
    }
  }

  /**
   * Whether one `{ref}` read failure may DEGRADE (the part is marked
   * unavailable) rather than fail the whole `cherry_read`.
   *
   * The line is drawn at WHO COULD BE TRUSTED, not at how inconvenient the
   * failure is:
   *
   *  - **Degradable** — the peer refused or could not complete the read: a
   *    `NOT_FOUND` pin, a transient RPC failure, a non-advancing cursor. Nothing
   *    was returned, so there is nothing to misreport; the honest report is
   *    "this part's text could not be read", and the rest of the snapshot is
   *    still exactly what the peer said it was.
   *  - **NOT degradable — an INTEGRITY failure.** The peer DID answer and the
   *    reassembled bytes do NOT match the digest the ref advertises. Those bytes
   *    are provably not the content the ref describes, so degrading would hand
   *    back a snapshot that looks complete while containing content the peer
   *    never certified. That is worse than an error: the caller cannot tell it
   *    apart from a good read. It keeps failing loudly.
   *  - **NOT degradable — a RATE LIMIT.** A `RATE_LIMITED` refusal is
   *    SESSION-wide, not part-specific: the peer refused the arrival, it did not
   *    fail to serve THIS part. Degrading would hand back a "complete" message
   *    whose text is empty for a reason the caller could act on (wait and ask
   *    again) — and if one slice is refused the others will be too, so the
   *    snapshot would be missing precisely what was requested. The connection
   *    already waited out `retryAfterMs` and replayed the slice ONCE, so a
   *    second refusal is a real failure and the whole read fails with it.
   *
   * The discriminator is the DIGEST CHECK specifically, which is why
   * {@link CherryToolEngine.#readExternalized} marks it: matching on message
   * text would break the moment the wording changed. The rate-limit arm keys on
   * the peer's REASON, never on wording.
   */
  #degradableReadFailure(error: unknown): boolean {
    if (error instanceof ContentIntegrityError) return false
    return failureReason(error) !== 'RATE_LIMITED'
  }

  /**
   * The pre-flight refusal of a `{ref}` whose DECLARED size is above the cap —
   * one implementation, two callers.
   *
   * The projection calls it BEFORE queueing for a content-read slot (issue #39
   * review, finding 2), so an unreadable ref never waits for capacity it cannot
   * use and never reports the gate's deadline as its reason. The walk itself
   * re-checks the same bound against the budget it was handed
   * ({@link CherryToolEngine.#readVerifiedBytes}), which is the arm the image
   * face relies on for its per-call byte budget.
   *
   * A plain Error on purpose: this is the DEGRADABLE class (see
   * {@link CherryToolEngine.#degradableReadFailure}), so one oversized ref
   * costs that part's text, not the whole snapshot.
   */
  #externalizedRefusal(ref: Record<string, unknown>): Error | undefined {
    const contentId = String(ref['contentId'] ?? '')
    const declaredBytes = declaredRefBytes(ref)
    if (declaredBytes === undefined || declaredBytes <= this.#externalizedByteCap) return undefined
    return new Error(
      `{ref} ${contentId} declares ${declaredBytes} bytes, above the ${this.#externalizedByteCap}-byte limit ` +
        'for externalized content; not read',
    )
  }

  /**
   * Paginate `agent.content.read` over one `{ref}`, verify its sha256, and
   * decode the certified bytes as legal UTF-8.
   *
   * The decode is the TEXT face's rule, and it runs INSIDE the gated walk
   * (#367): a digest certifies bytes, not text, and a lenient decode would
   * rewrite every illegal sequence to U+FFFD and hand the model substitution
   * characters as though they were the part's content. So it is FATAL — content
   * that is not legal UTF-8 fails like any other unreadable content
   * (degradable, per part) rather than being silently mangled. The decoder also
   * applies the standard encoding rule of DROPPING a leading U+FEFF — what the
   * official reducer's decode does too, and what keeps an invisible zero-width
   * character out of the model's context. The image face (#307) deliberately
   * stops at the bytes and never reaches this decode.
   */
  async #readExternalized(
    connection: DeviceConnection,
    sessionId: string,
    ref: Record<string, unknown>,
    deadline?: AssemblyDeadline,
  ): Promise<string> {
    // A BUDGETED read never joins and is never joined (#365). Its walk is
    // bounded by an instant only its own caller owns — a wait answer's
    // {@link AssemblyDeadline} — so sharing would spend one caller's window on
    // another's content, and hand the joiner a stop its own clock never caused.
    if (deadline !== undefined) return this.#walkExternalized(connection, sessionId, ref, deadline)

    // The key is the request the walk answers: every field of the ref the walk
    // READS (`contentRefSchema` is contentId/revision/byteLength/sha256, plus a
    // mediaType that never changes the bytes), the session, and the cap. The
    // CONNECTION is the outer key rather than its device id — see the field's
    // docblock (#367).
    const key = [
      sessionId,
      String(ref['contentId'] ?? ''),
      String(ref['revision'] ?? ''),
      String(declaredRefBytes(ref) ?? ''),
      String(ref['sha256'] ?? ''),
      String(this.#externalizedByteCap),
    ].join('\0')
    let walks = this.#contentWalks.get(connection)
    if (walks === undefined) {
      walks = new Map<string, Promise<string>>()
      this.#contentWalks.set(connection, walks)
    }
    const inFlight = walks.get(key)
    if (inFlight !== undefined) return inFlight
    const walk = this.#walkExternalized(connection, sessionId, ref, deadline)
    walks.set(key, walk)
    // PRE-OBSERVE, like the upload window and the slice window: the callers
    // attach a moment later, and Node reports a rejection with no handler in
    // the same turn as unhandled.
    const forget = (): void => {
      if (walks.get(key) === walk) walks.delete(key)
    }
    walk.then(forget, forget)
    return walk
  }

  /**
   * ONE content walk AND its decode, holding the process-wide gate slot for
   * both (issue #39) — slices, digest, and the decoded string.
   *
   * The slot lives HERE rather than at the call site so that a caller joining a
   * walk already in flight takes no slot at all (#365). The DECODE lives here
   * for the same reason the slot does: `ContentReadGate` exists to bound the
   * assembly peak, and `src/AGENTS.md` counts the decoded string as the third
   * copy (3 × the ref's size), so decoding after the slot was released would
   * leave that third copy unbounded (#367). The coalesced value is therefore
   * text: immutable, and already past the decode the joiner would repeat.
   */
  async #walkExternalized(
    connection: DeviceConnection,
    sessionId: string,
    ref: Record<string, unknown>,
    deadline?: AssemblyDeadline,
  ): Promise<string> {
    const releaseSlot = await this.#contentGate.acquire(deadline?.instant)
    try {
      const bytes = await this.#readVerifiedBytes(
        connection,
        sessionId,
        ref,
        this.#externalizedByteCap,
        deadline,
      )
      try {
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      } catch {
        throw new Error(
          `agent.content.read for ${String(ref['contentId'] ?? '')} returned bytes that are not valid UTF-8; not decoded`,
        )
      }
    } finally {
      releaseSlot()
    }
  }

  /**
   * Paginate `agent.content.read` over one `{ref}` and verify its sha256,
   * returning the CERTIFIED BYTES — no decode (#307 factors this out of the
   * text walk so the image face can reuse it).
   *
   * `byteCap` is the budget THIS read may spend. The text face passes
   * {@link MAX_EXTERNALIZED_BYTES}; the image face passes what remains of the
   * per-call image byte budget, and maps a {@link ContentByteCapError} to
   * `imagesOmitted: 'cap'` rather than to a failed part.
   *
   * THE MEMORY CONTRACT (issue #7). {@link MAX_EXTERNALIZED_BYTES} caps ONE
   * ref, and this walk holds its content at roughly 3x that cap at its peak:
   * the decoded slice buffers and the single concatenation the digest needs.
   * Three copies is the price of never hashing a buffer that the caller could
   * mutate, and it is paid ONE REF AT A TIME by this engine's walks — messages
   * and parts are projected sequentially, so an aggregate's own peak is one
   * ref's. The slice window (#329) adds at most eight undecoded `dataBase64`
   * strings — one 24 KiB slice each, so ~192 KiB, NOT eight record caps. It is
   * NOT a process-wide bound: independent reads (separate tool calls) in flight
   * together multiply the peak by their count. What bounds that count is the
   * {@link ContentReadGate} a caller holds for this REF — across the whole
   * projection, `saveImage` included, never per slice — so this method acquires
   * nothing itself.
   */
  async #readVerifiedBytes(
    connection: DeviceConnection,
    sessionId: string,
    ref: Record<string, unknown>,
    byteCap: number,
    deadline?: AssemblyDeadline,
  ): Promise<Buffer> {
    const contentId = String(ref['contentId'] ?? '')
    const revision = String(ref['revision'] ?? '')
    const declaredSha = typeof ref['sha256'] === 'string' ? ref['sha256'] : undefined
    // The advertised byte length bounds the walk honestly: the peer declares it
    // on the ref, so a read that needs more slices than the content can hold is
    // a peer fault, not a reason to return a partial (and unverifiable) value.
    const declaredBytes = declaredRefBytes(ref)
    // The declared length bounds the walk honestly up to the caller's budget:
    // past it the walk is refused BEFORE any round trip.
    if (declaredBytes !== undefined && declaredBytes > byteCap) {
      throw new ContentByteCapError(
        `{ref} ${contentId} declares ${declaredBytes} bytes, above the ${byteCap}-byte limit for this read; not read`,
      )
    }
    const maxSlices =
      declaredBytes !== undefined && Number.isSafeInteger(declaredBytes)
        ? Math.max(1, Math.ceil(Math.min(declaredBytes, byteCap) / this.#contentReadSliceBytes))
        : DEFAULT_CONTENT_SLICE_BOUND

    let offset = '0'
    let sha: string | undefined
    let complete = false
    let read = 0
    // BYTES, never text: a 24 KiB slice boundary lands inside a multi-byte
    // character often enough to matter, and decoding each slice on its own turns
    // the split character into U+FFFD in BOTH halves — while the digest, which
    // covers the raw bytes, still matches. The bytes are decoded ONCE at the end
    // (the official client does the same), so the walk cannot corrupt text it
    // has certified.
    const chunks: Buffer[] = []
    const hash = createHash('sha256')

    // A BOUNDED WINDOW of slices (issue #329). The peer's offsets are opaque,
    // so a window is only ever filled by PREDICTION: the first slice is asked
    // for ALONE, and a run of FULL, CONTIGUOUS slices then fixes the stride,
    // which is what makes the offsets further ahead knowable at all. Any
    // deviation — a short slice, a `nextOffset` that is not the stride ahead,
    // `eof` — ends the prediction: what is in flight is drained and DISCARDED
    // (those requests were aimed at offsets the peer just told us are wrong),
    // and the walk continues one slice at a time from the offset it named.
    const inFlight: Array<Promise<Record<string, unknown>>> = []
    const requestSlice = (at: string): Promise<Record<string, unknown>> => {
      const promise = connection.rpc
        .request(
          'agent.content.read',
          {
            sessionId,
            contentId,
            revision,
            offset: at,
            // The protocol's slice size in production; injectable for tests
            // that must reach a walk's SECOND slice (see the option's
            // docblock).
            maxBytes: this.#contentReadSliceBytes,
          },
          deadline === undefined ? undefined : { deadline: deadline.instant },
        )
        .then((answer) => answer as Record<string, unknown>)
      // PRE-OBSERVE, exactly like the upload window (#327): the drain below
      // decides the error the caller sees, but Node reports a rejection that
      // has no handler in the SAME turn as unhandled — even when it is drained
      // a few microtasks later.
      promise.catch(() => {})
      return promise
    }
    // A window is DISCARDED, never awaited. Awaiting it would make the read's
    // verdict wait for siblings the peer may never answer: a slice still in
    // flight is bounded only by the rpc default (60 s) — `cherry_read` carries
    // no deadline — so one hung sibling would hold a failed read for a minute.
    // Nothing is lost by walking away: every promise was pre-observed at
    // creation (above), so abandonment cannot produce an unhandled rejection,
    // and the answers were aimed at offsets the walk no longer stands at.
    const discardWindow = (): void => {
      inFlight.length = 0
    }

    let stride: number | undefined
    let issued = 0
    for (let sliceIndex = 0; sliceIndex < maxSlices; sliceIndex += 1) {
      // Fill the window. The head always asks for the offset the walk stands
      // at; the rest only when a stride is known, so a peer whose slices are
      // not uniform degrades to the serial walk instead of being mis-asked.
      while (inFlight.length < CONTENT_READ_WINDOW && (inFlight.length === 0 || issued < maxSlices)) {
        const at =
          inFlight.length === 0
            ? offset
            : stride === undefined
              ? undefined
              : String(BigInt(offset) + BigInt(inFlight.length * stride))
        if (at === undefined) break
        inFlight.push(requestSlice(at))
        issued += 1
      }
      const slice = await inFlight.shift()!
      // The slice walk is bounded by the answer's budget like every other
      // request it makes (issue #21). A slice that cannot be read in time
      // makes this ONE part `unavailable` — the degradable class — because
      // the reassembled bytes could not be verified; the rest of the snapshot
      // is still exactly what the peer said, and the message is flagged
      // `incomplete` by the ordinary projection.
      // THE SLICE MUST ECHO THE REQUEST IT ANSWERS (issue #328). `offset` is
      // the only credential for "which position these bytes belong to": a peer
      // that answers a different offset while `nextOffset` still advances
      // would splice bytes at the wrong place, and every other check here —
      // the digest against the ref, `eof`, "the walk advanced" — would still
      // pass. The protocol makes all three required strings; the official
      // client asserts all three on every slice. `String(...)` keeps a peer
      // that sends a JSON number where the schema says string (0 vs "0") from
      // being called a liar over a spelling.
      const echoedOffset = String(slice['offset'] ?? '')
      if (echoedOffset !== offset) {
        throw new ContentIntegrityError(
          `agent.content.read for ${contentId} echoed offset ${echoedOffset} at slice ${sliceIndex + 1}, ` +
            `expected ${offset}; refusing to splice bytes at an unrequested position`,
        )
      }
      const echoedContentId = String(slice['contentId'] ?? '')
      if (echoedContentId !== contentId) {
        throw new ContentIntegrityError(
          `agent.content.read for ${contentId} echoed contentId ${echoedContentId} at slice ${sliceIndex + 1}, ` +
            `expected ${contentId}`,
        )
      }
      const echoedRevision = String(slice['revision'] ?? '')
      if (echoedRevision !== revision) {
        throw new ContentIntegrityError(
          `agent.content.read for ${contentId} echoed revision ${echoedRevision} at slice ${sliceIndex + 1}, ` +
            `expected ${revision}`,
        )
      }
      const data = typeof slice['dataBase64'] === 'string' ? slice['dataBase64'] : ''
      // The cap is checked on the base64 LENGTH first, before the decode: a
      // slice may carry any size a hostile peer puts in one frame, and
      // decoding it just to measure it is the memory exposure the cap exists
      // to bound. ceil(len/4)*3 is the exact byte count for unpadded base64
      // and errs high by at most the padding — the safe direction for a
      // ceiling. Decoding happens HERE, at consumption, so `read` stays the
      // ORDERED prefix total the serial walk kept.
      const cap = byteCap
      if (read + Math.ceil(data.length / 4) * 3 > cap + 2) {
        throw new ContentByteCapError(
          `agent.content.read for ${contentId} exceeded the ${cap}-byte limit ` +
            'for this read; not read',
        )
      }
      const chunk = Buffer.from(data, 'base64')
      // PER SLICE, not once at the end: `sha` below keeps only the LAST
      // slice's report, so a single end-of-walk check would let a peer echo a
      // different digest on every EARLY slice and still be certified by an
      // honest final one. The official client compares `page.sha256` against
      // the ref's on EVERY slice; this does the same, against the ref's
      // declaration only (a slice cannot referee itself), and only when both
      // values are present — the end-of-walk check covers what remains.
      const sliceSha = typeof slice['sha256'] === 'string' ? slice['sha256'] : undefined
      if (sliceSha !== undefined && declaredSha !== undefined && sliceSha !== declaredSha) {
        // Same degradable class as the end-of-walk disagreement below: the
        // content is self-inconsistent, so no certified value exists for it.
        throw new Error(
          `agent.content.read for ${contentId} returned a sha256 at slice ${sliceIndex + 1} ` +
            `(offset ${offset}) that disagrees with the ref (slice ${sliceSha}, ref ${declaredSha}); ` +
            'refusing to certify either',
        )
      }
      hash.update(chunk)
      chunks.push(chunk)
      read += chunk.length
      // The slice budget cannot hold the cap on its own: a ref with no usable
      // `byteLength` falls back to the slice bound, which the peer can fill
      // with more than the cap, and a peer may simply serve more than it
      // declared. Bytes actually read are the only honest measure here.
      if (read > cap) {
        throw new ContentByteCapError(
          `agent.content.read for ${contentId} exceeded the ${cap}-byte limit ` +
            'for this read; not read',
        )
      }
      if (typeof slice['sha256'] === 'string') sha = slice['sha256']
      if (slice['eof'] === true) {
        complete = true
        break
      }
      const next = slice['nextOffset']
      if (typeof next !== 'string' || next === offset) {
        // A walk that cannot progress leaves the content INCOMPLETE, and an
        // incomplete content can never pass the digest check below — so this
        // is the integrity class, not a degradable per-part miss.
        throw new ContentIntegrityError(
          `agent.content.read for ${contentId} did not advance (offset ${offset})`,
        )
      }
      // The stride is only trustworthy while slices are FULL and land exactly
      // where it said they would; anything else (a short tail that is not the
      // last slice, a peer that resized its slices mid-walk) retires the
      // window for the rest of this content.
      const full = chunk.length === this.#contentReadSliceBytes
      const contiguous = next === String(BigInt(offset) + BigInt(chunk.length))
      if (full && contiguous) {
        stride = chunk.length
      } else if (stride !== undefined || inFlight.length > 0) {
        stride = undefined
        discardWindow()
      }
      offset = next
    }
    // A partial content is never returned: the digest check below could not
    // certify it, so an incomplete walk is a hard failure rather than a
    // silently short read.
    if (!complete) {
      // Same class as the digest mismatch below, and for the same reason: the
      // bytes on hand are not the whole content, so they cannot be certified.
      // Returning them as a "partially available" part would be reporting
      // unverified content as a partial success.
      throw new ContentIntegrityError(
        `agent.content.read for ${contentId} did not reach eof within ${maxSlices} slice(s); refusing to aggregate a partial content`,
      )
    }

    // TWO SOURCES, ONE DIGEST. The ref advertises the digest of the content it
    // describes; every slice reports the digest of what it believes it served.
    // When BOTH are present they must AGREE before either can certify anything:
    // the official client enforces exactly this per slice, because a peer whose
    // two sources disagree is self-inconsistent — one of them is describing
    // different bytes — so neither can be trusted as the verification target.
    // Preferring one (`sha ?? declaredSha`) would certify such a peer. (Only
    // one source present keeps the previous behaviour: use what the peer
    // offers.)
    if (sha !== undefined && declaredSha !== undefined && sha !== declaredSha) {
      // Degradable, NOT fatal: unlike a digest mismatch, no bytes are being
      // reported under a dishonest certificate — there is simply no single
      // certified value here. The part loses its text and says so.
      throw new Error(
        `agent.content.read for ${contentId} returned a sha256 that disagrees with the ref ` +
          `(slice ${sha}, ref ${declaredSha}); refusing to certify either`,
      )
    }
    const expected = sha ?? declaredSha
    if (expected === undefined) {
      // Not degradable either: nothing can verify these bytes, so reporting
      // them as a partial part would be certifying the unverifiable.
      throw new ContentIntegrityError(`agent.content.read for ${contentId} returned no sha256 to verify`)
    }
    const actual = hash.digest('hex')
    if (actual !== expected) {
      // A DIGEST MISMATCH, marked as its own class: the caller must be able to
      // tell "the peer would not serve this" (degradable, per-part) from "the
      // peer served bytes that are not what it promised" (fatal for the read).
      throw new ContentIntegrityError(
        `agent.content.read for ${contentId} failed its sha256 check (expected ${expected}, got ${actual})`,
      )
    }
    // Certified bytes, undecoded: the TEXT wrapper above owns the UTF-8 rule,
    // and the image face must never run it (binary is the whole point).
    return Buffer.concat(chunks)
  }

  // -------------------------------------------------------------------------
  // ⑤ cherry_events
  // -------------------------------------------------------------------------

  #eventsTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_events',
      description:
        'Read the session\'s buffered events newer than `cursor`, delivering them and then ' +
        'acknowledging the advanced cursor to the peer. While the window has dropped no events, ' +
        'every cursor this plugin handed out is servable, including the baseline ' +
        '`cherry_send`/`cherry_wait` report on an empty window. Once the window DISCARDS events, ' +
        'the boundary it reports is not: that boundary and everything below it answer a structured ' +
        '`cursor-out-of-window` verdict, and only positions strictly past it are served — rebuild ' +
        'the baseline with `cherry_read` and resume from that instead. The answer is ' +
        '`{events, nextCursor}`; pass that `nextCursor` back as `cursor` on the next call to ' +
        'continue from it.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          sessionId: { type: 'string', description: 'The session whose events to read.' },
          cursor: {
            type: 'object',
            properties: {
              sessionId: { type: 'string' },
              streamEpoch: { type: 'string' },
              seq: { type: 'string' },
            },
            required: ['sessionId', 'streamEpoch', 'seq'],
            additionalProperties: false,
            description: 'Resume point: the last cursor the caller consumed.',
          },
        },
        required: ['device', 'sessionId'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { record } = resolved.link
        const sessionId = requiredString(args, 'sessionId')
        const subscriptions = this.#deps.subs(record.deviceId)
        await this.#ensureSubscription(record.deviceId, sessionId)

        const cursor = readCursor(args['cursor'])
        const result: ReadResult = subscriptions.read(sessionId, cursor)
        if ('error' in result) {
          return {
            error: 'cursor-out-of-window',
            message:
              `the requested cursor is before the cache window start for session ${sessionId}, or at it ` +
              'after the cache discarded events; the window can no longer prove continuity from that ' +
              'position. Use cherry_read to rebuild the baseline, or cherry_events with no cursor to ' +
              'read the whole retained window',
            // Reported even when the caller sent NO cursor: the verdict means
            // the session's cache cannot serve a replay from a provable
            // position, and the boundary is the actionable half of that answer.
            // It reaches TWO states, which are not interchangeable: a cursor
            // strictly BELOW the window start (refused whether or not anything
            // was ever dropped), and a cursor exactly ON a boundary that a drop
            // advanced (refused only because the event there is gone). In the
            // dropped state the reported boundary is the position the verdict
            // just refused, so a caller must resume from the FIRST retained
            // event past it — or rebuild with `cherry_read`; in the
            // nothing-dropped state no at-boundary cursor was refused at all,
            // and the boundary IS the resumable baseline.
            windowStart: this.#windowStart(subscriptions, sessionId),
          } satisfies CherryCursorOutOfWindow
        }

        // ACK AFTER DELIVERY (controller ruling ④): this EXPLICIT ack reports
        // the position the caller has just been handed. The layer ALSO acks its
        // own buffer on a byte watermark (issue #212, subscriptions
        // `#maybeAutoAck`), because the peer holds the stream past its un-acked
        // window. The peer keeps ONE `lastAck` and refuses a lower position, so
        // both sites coalesce to the buffer frontier — see `ack()`.
        // A failing ack is logged, never allowed to swallow the delivered events.
        // A FAILING ACK ALSO RE-ENSURES THE SESSION (v0.1.3 UltraReview P3-3).
        // The ack is the peer's verdict on the SUBSCRIPTION, not on the
        // delivery: a refused ack says the cursor is outside the window this
        // subscription is serving, i.e. the stream we are reading is no longer
        // the one we think it is. Logging that alone left the session dead in
        // whatever state caused it, and the NEXT call would fail on the same
        // broken subscription rather than rebuilding it.
        //
        // FIRE-AND-FORGET, deliberately: the caller already holds these events,
        // and the re-ensure is a peer round trip (close + subscribe). Awaiting
        // it would charge the recovery's latency to an answer that is complete
        // without it, and a re-ensure that fails must not turn a successful
        // delivery into an error. The `.catch` is what keeps a REJECTED
        // re-ensure from surfacing as an unhandled rejection.
        try {
          await subscriptions.ack(sessionId, result.nextCursor)
        } catch (error) {
          // ONE bounded STRING (issue #161): the ack refusal is the PEER's
          // JSON-RPC `error.message` verbatim (a CONFLICT from an out-of-window
          // cursor, a reset race), so the old object print let the console
          // render peer text with no local bound. Ceiling:
          // `[cherry-remote] acknowledging session ` (38) + sessionId +
          // ` at ` (4) + seq + ` failed: ` (9) + LOG_TEXT_MAX (240).
          console.warn(
            `[cherry-remote] acknowledging session ${sessionId} at ${result.nextCursor.seq} failed: ` +
              failureText(error),
          )
          this.#reEnsureInBackground(record.deviceId, sessionId)
        }
        return { events: result.events, nextCursor: result.nextCursor }
      },
    })
  }

  // -------------------------------------------------------------------------
  // Interactive face (Task 9): create / send / wait / interactions / respond /
  // cancel.
  //
  // Two disciplines separate this face from the read one:
  //
  //  - **Two failure SURFACES, never conflated** (spec §6). A command's
  //    state-machine refusal is a RECEIPT (`status:'rejected'` + `error`) the
  //    call RESOLVES with; a subscription/transport refusal is an RPC ERROR the
  //    call REJECTS with. This file never converts one into the other.
  //  - **The staleness triple comes from the CACHE, not the caller.**
  //    `expectedRevision`/`expectedExecutionId`/`inputDigest` are read from the
  //    subscription's interaction snapshot (and `expectedIdleRevision` /
  //    the cancel target from its execution snapshot), so callers cannot
  //    mis-state what they have seen.
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // ⑥ cherry_create
  // -------------------------------------------------------------------------

  #createTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_create',
      description:
        'Create a session in an agent workspace. The workspace selection is MANDATORY and ' +
        'explicit: pass `workspaceId` for a registered workspace, or `workspace: "system"` for ' +
        'the system workspace (which has no enumerable id). There is no implicit default. The ' +
        'receipt carries only the sessionId, so the workspace identity is read back through ' +
        'agent.sessions.get. On desktop 2.2.5+ a `modelId`+`providerId` PAIR pins the model the ' +
        'new session runs on (list the pairs with `cherry_models`); on an older desktop a pair ' +
        'is refused with `model-selection-unsupported` rather than silently ignored.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          agentId: { type: 'string', description: 'The agent that owns the new session.' },
          workspaceId: {
            type: 'string',
            description:
              'The registered workspace to create the session in. Mutually exclusive with `workspace`.',
          },
          workspace: {
            type: 'string',
            enum: ['system'],
            description:
              'The literal "system" selects the system workspace. Mutually exclusive with `workspaceId`.',
          },
          title: { type: 'string', description: 'Optional session title.' },
          modelId: {
            type: 'string',
            description:
              'The model id for the NEW session (desktop 2.2.5+ only). Must be passed together ' +
              'with `providerId`; list the pairs with `cherry_models`.',
          },
          providerId: {
            type: 'string',
            description:
              'The provider id that owns `modelId` (desktop 2.2.5+ only). Must be passed ' +
              'together with `modelId`.',
          },
          commandId: {
            type: 'string',
            description:
              'Optional idempotency id. Omit to have one generated; REUSE the same id to retry safely.',
          },
        },
        required: ['device', 'agentId'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link

        const agentId = requiredString(args, 'agentId')
        const workspaceId = optionalString(args['workspaceId'])
        const system = args['workspace'] === 'system'
        const title = optionalString(args['title'])

        // The protocol declares TWO union branches, both requiring a workspace
        // selection, and no "unspecified" form. Choosing one implicitly would
        // silently write into a workspace the caller never named, so the tool
        // refuses in band BEFORE reaching the wire.
        if (workspaceId !== undefined && system) {
          return {
            error: 'invalid-workspace-selection',
            message: 'specify either `workspaceId` or `workspace: "system"`, not both',
          } satisfies Record<string, unknown>
        }
        if (workspaceId === undefined && !system) {
          return {
            error: 'workspace-required',
            message:
              'a workspace selection is required: pass `workspaceId` for a registered workspace, ' +
              'or `workspace: "system"` for the system workspace',
          } satisfies Record<string, unknown>
        }
        if (args['workspace'] !== undefined && !system) {
          return {
            error: 'invalid-workspace-selection',
            message: '`workspace` accepts exactly the literal "system"',
          } satisfies Record<string, unknown>
        }

        const chosen = sessionModelArgument(args, connection.limits)
        if ('error' in chosen) return chosen
        let receipt: Record<string, unknown>
        try {
          receipt = await this.#command(connection, 'agent.sessions.create', {
            commandId: this.#commandId(args),
            agentId,
            // The two protocol branches are mutually exclusive by construction.
            ...(system ? { workspace: { kind: 'system' } } : { workspaceId }),
            ...(title === undefined ? {} : { title }),
            ...(chosen.model === undefined ? {} : { model: chosen.model }),
          })
        } catch (error) {
          const verdict =
            chosen.model === undefined ? undefined : modelUnavailableVerdict(error, chosen.model)
          if (verdict !== undefined) return verdict
          throw error
        }

        const sessionId = typeof receipt['sessionId'] === 'string' ? receipt['sessionId'] : undefined
        if (sessionId === undefined) {
          // A rejected/odd receipt is surfaced as-is; there is nothing to read
          // back without an id.
          return receipt
        }

        // TWO-STEP READ-BACK: the receipt's `result` carries only the id, so the
        // workspace identity comes from a fresh `agent.sessions.get`.
        const sessionResult = (await connection.rpc.request('agent.sessions.get', { sessionId })) as Record<
          string,
          unknown
        >
        const session = isRecord(sessionResult['session']) ? sessionResult['session'] : {}
        const created: CherryCreateResult = {
          sessionId,
          device: record.deviceId,
          ...(typeof session['workspaceId'] === 'string' ? { workspaceId: session['workspaceId'] } : {}),
          ...(typeof session['workspaceKind'] === 'string' ? { workspaceKind: session['workspaceKind'] } : {}),
          session,
        }
        return { ...receipt, ...created }
      },
    })
  }

  // -------------------------------------------------------------------------
  // ⑦ cherry_send
  // -------------------------------------------------------------------------

  #sendTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_send',
      description:
        'Send a message to a session and, by default, wait for the run to reach a terminal state ' +
        '(completed/failed/cancelled/interrupted), then aggregate the assistant text. A pending ' +
        'interaction ends the wait EARLY as a soft terminal (`awaiting-interaction`): answer it with ' +
        'cherry_interactions + cherry_respond, then resume with cherry_wait. `wait: false` returns ' +
        'the command receipt immediately. A timeout is NOT a failure — it returns the partial content ' +
        'and, whenever a stop point can be named honestly, a `messagesResumeCursor` token marking ' +
        'where the unread history begins: hand it to `cherry_read` as `messagesResumeCursor` to read ' +
        'the older messages (re-waiting re-reads the newest window). When content is cut, ' +
        '`messagesTruncated`/`messagesTruncationReason` ' +
        'report a MESSAGE-level cut: the OLDER messages were dropped, never part of a returned one — a ' +
        'returned message missing its own parts carries `incomplete`. The reason `deadline` means the ' +
        'ANSWER\'s own assembly budget ran out (your window plus a bounded tail): the content read so ' +
        'far is still returned, and `cherry_read` continues past the stop-point token. ' +
        '`attachments` uploads local files first and sends their ids with the message: text may then ' +
        'be blank (but is still capped at the same length). The peer must advertise the upload surface; ' +
        'an older desktop answers `unsupported` before any upload request.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          sessionId: { type: 'string', description: 'The session to send into.' },
          text: {
            type: 'string',
            description:
              `The message text. At most ${TEXT_MAX_LENGTH} characters (the protocol ceiling). ` +
              'Optional when `attachments` is present; otherwise it must not be blank.',
          },
          attachments: {
            type: 'array',
            description:
              'Local files to upload and attach to this message. Paths are resolved like `read_image` ' +
              `(the session working directory first), at most ${MAX_SEND_ATTACHMENTS} per call and ` +
              '2 GiB in total.',
            items: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'File path, resolved by the filesystem backend.' },
                filename: {
                  type: 'string',
                  description: 'Name shown on the peer. Defaults to the basename of the resolved path.',
                },
                mediaType: {
                  type: 'string',
                  description:
                    'MIME type. Defaults from the extension (PNG/JPEG/WebP/GIF), else ' +
                    'application/octet-stream; the peer validates the final value.',
                },
              },
              required: ['path'],
              additionalProperties: false,
            },
          },
          wait: {
            type: 'boolean',
            description: 'Wait for a terminal state (default true). False returns the command receipt at once.',
          },
          timeoutMs: {
            type: 'integer',
            description: WAIT_TIMEOUT_DESCRIPTION,
          },
          commandId: {
            type: 'string',
            description:
              'Optional idempotency id. Omit to have one generated; REUSE the same id to retry a command ' +
              'whose outcome is unknown.',
          },
        },
        required: ['device', 'sessionId'],
        additionalProperties: false,
      },
      execute: async (args, exec) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        const sessionId = requiredString(args, 'sessionId')
        const text = optionalString(args['text']) ?? ''

        // PRE-VALIDATION, before any wire call: the protocol caps `text` at
        // 32768 characters, so an over-long body is refused here with a hint to
        // split it rather than round-tripped into a peer error.
        if (text.length > TEXT_MAX_LENGTH) {
          return {
            error: 'text-too-long',
            limit: TEXT_MAX_LENGTH,
            length: text.length,
            message:
              `the message is ${text.length} characters; the protocol caps a single send at ` +
              `${TEXT_MAX_LENGTH}. Split it into several cherry_send calls.`,
          } satisfies Record<string, unknown>
        }

        const parsed = parseSendAttachments(args['attachments'])
        if (!parsed.ok) return parsed.verdict
        const files = await this.#resolveSendAttachments(parsed.value, exec)
        if (!Array.isArray(files)) return files

        // A BLANK BODY IS A LOCAL VERDICT unless attachments carry the send.
        // Cherry ≥ 2.1.5's refine accepts either a non-blank text or at least
        // one attachment; answering here keeps the caller on the plugin's
        // structured verdicts instead of round-tripping a validation error.
        if (text.trim().length === 0 && files.length === 0) {
          return {
            error: 'text-empty',
            message:
              'the message text is empty (or whitespace only) and no attachments were given; ' +
              'the peer requires a non-blank body or at least one attachment.',
          } satisfies Record<string, unknown>
        }

        if (files.length === 0) {
          return this.#runOnce({
            connection,
            deviceId: record.deviceId,
            sessionId,
            text,
            commandId: optionalString(args['commandId']),
            wait: args['wait'] !== false,
            timeoutMs: waitTimeout(args['timeoutMs']),
          })
        }

        // A SAME-ID RETRY WITH ATTACHMENTS REUSES THE REMEMBERED WIRE BODY
        // (issue #311): uploading again mints new uploadIds, so the body would
        // differ from the one the peer's ledger holds and the original receipt
        // could never be replayed. The caller's paths must be identical — a
        // different local file under the same id is a body conflict, decided
        // here with zero upload RPCs.
        const callerCommandId = optionalString(args['commandId'])
        const remembered =
          callerCommandId === undefined
            ? undefined
            : this.#recallCommandBody(record.deviceId, callerCommandId)
        if (remembered !== undefined) {
          if (remembered.method !== SEND_METHOD) throw commandBodyDiffers()
          const send = remembered.send
          if (
            send === undefined ||
            !sameSendAttachmentRequests(send.requests, parsed.value) ||
            remembered.body['sessionId'] !== sessionId ||
            remembered.body['text'] !== text
          ) {
            throw commandBodyDiffers()
          }
          const replayed = await this.#runOnce({
            connection,
            deviceId: record.deviceId,
            sessionId,
            text,
            commandId: callerCommandId,
            wait: args['wait'] !== false,
            timeoutMs: waitTimeout(args['timeoutMs']),
            attachments: send.echo.map((file) => ({ uploadId: file.uploadId })),
            ...(typeof remembered.body['selectionId'] === 'string'
              ? { selectionId: remembered.body['selectionId'] }
              : {}),
          })
          // A replay of a REJECTED send returns the refusal alone: the first
          // send's branch cancelled its staged uploads and suppressed the echo,
          // so advertising those ids here would attach freed records to a run.
          if (replayed['status'] === 'rejected') return replayed
          return { ...replayed, attachments: send.echo }
        }

        // THE CAPABILITY IS CHECKED BEFORE THE FIRST UPLOAD RPC (issue #306):
        // a desktop through 2.1.4 has no `agent.uploads.*` handlers, so four
        // round trips would only produce four refusals. `limits.uploads` is the
        // hello bit, absent on those peers and `1` from 2.1.5 on.
        if (connection.limits.uploads !== 1) {
          return {
            error: 'unsupported',
            message:
              'this desktop does not advertise the upload surface (agentUploadsVersion); ' +
              'it cannot receive attachments. Upgrade Cherry Studio to 2.1.5 or newer.',
          } satisfies Record<string, unknown>
        }

        const uploaded = await this.#uploadSendAttachments(connection, files, exec)
        if (!Array.isArray(uploaded)) return uploaded

        const selectionId = await this.#presentSendAttachments(connection, sessionId, uploaded)
        const echo = uploaded.map((file) => ({
          filename: file.filename,
          mediaType: file.mediaType,
          byteLength: file.byteLength,
          uploadId: file.uploadId,
        }))
        const answer = await this.#runOnce({
          connection,
          deviceId: record.deviceId,
          sessionId,
          text,
          commandId: callerCommandId,
          wait: args['wait'] !== false,
          timeoutMs: waitTimeout(args['timeoutMs']),
          attachments: uploaded.map((file) => ({ uploadId: file.uploadId })),
          ...(selectionId === undefined ? {} : { selectionId }),
          send: { requests: parsed.value, echo },
        })
        // A REJECTED send never consumed the staging records, and that receipt
        // is a final answer: free them instead of leaving the desktop holding
        // bytes for 24 h. The echo is suppressed too — it would read as "these
        // were attached" beside a rejection (issue #306 review).
        //
        // `interrupted` is NOT a refusal. The desktop raises it when `run()`
        // threw, which includes throws AFTER `FileIntakeService` pinned the
        // staging records to the run: the bytes may already belong to a live
        // child, so cancelling could pull them, and the echo is the caller's
        // only reconciliation handle (issue #309 review).
        if (answer['status'] === 'rejected') {
          await this.#cancelUploads(connection, uploaded)
          return answer
        }
        // The echo is the caller's handle on what was staged: no bytes and no
        // base64, just the ids the peer assigned (issue #306).
        return { ...answer, attachments: echo }
      },
    })
  }

  /**
   * Resolves and validates every attachment against the LOCAL filesystem, before
   * one upload request is sent (issue #306).
   *
   * The order is the tool's own budget first (count, per-file size, total size),
   * then the filesystem: a caller that named nine files or a 2 GiB one must pay
   * neither a stat nor a round trip for the tenth. A missing/unreadable file
   * answers the same way — structured, and before `agent.uploads.prepare`.
   */
  async #resolveSendAttachments(
    requests: SendAttachmentRequest[],
    exec: CherryToolExec | undefined,
  ): Promise<PreparedSendAttachment[] | Record<string, unknown>> {
    if (requests.length > MAX_SEND_ATTACHMENTS) {
      return {
        error: 'attachments-too-many',
        limit: MAX_SEND_ATTACHMENTS,
        count: requests.length,
        message: `at most ${MAX_SEND_ATTACHMENTS} files may be attached to one message.`,
      }
    }
    if (requests.length === 0) return []
    let total = 0
    const fs = this.#deps.fs?.()
    if (fs === undefined) {
      return { error: 'unsupported', message: 'this deployment has no host filesystem service; attachments cannot be read.' }
    }
    const cwd = await this.#sendWorkingDirectory(exec)
    const prepared: PreparedSendAttachment[] = []
    for (const request of requests) {
      let target: CherryFsTargetLike
      let info: CherryFsStatLike | undefined
      try {
        target = await fs.resolve(request.path, {
          ...(cwd === undefined ? {} : { cwd }),
          ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
        })
        info = await fs.stat(target, exec?.signal)
      } catch (error) {
        return this.#attachmentUnreadable(request.path, error)
      }
      if (info === undefined) {
        return {
          error: 'attachment-not-found',
          path: request.path,
          message: `cannot upload "${request.path}": not found.`,
        }
      }
      if (info.type !== 'file') {
        return {
          error: 'attachment-not-regular',
          path: request.path,
          message: `cannot upload "${request.path}": not a regular file.`,
        }
      }
      if (info.size > MAX_SEND_ATTACHMENT_BYTES) {
        return this.#attachmentTooLarge(request.path, info.size)
      }
      total += info.size
      if (total > MAX_SEND_MESSAGE_BYTES) {
        return {
          error: 'attachments-too-large',
          limit: MAX_SEND_MESSAGE_BYTES,
          totalBytes: total,
          message: `the attachments total ${total} bytes; one message may carry at most ` +
            `${MAX_SEND_MESSAGE_BYTES}.`,
        }
      }
      const filename = request.filename ?? basename(target.displayPath)
      prepared.push({
        ...request,
        target,
        filename,
        mediaType: request.mediaType ?? mediaTypeForFilename(filename),
        byteLength: info.size,
        read: (offset, length, signal) => fs.readByteRange(target, { offset, length }, signal),
      })
    }
    return prepared
  }

  /** The calling session's working directory, or undefined when the host has none. */
  async #sendWorkingDirectory(exec: CherryToolExec | undefined): Promise<string | undefined> {
    const workingDirectory = this.#deps.workingDirectory?.()
    if (workingDirectory === undefined || exec?.agent === undefined) return undefined
    try {
      return await workingDirectory.ensure(exec.agent, exec.signal)
    } catch {
      // A session without a workspace still gets the filesystem's own default
      // cwd; failing the whole send because the cwd is unknown would be worse.
      return undefined
    }
  }

  #attachmentTooLarge(path: string, byteLength: number): Record<string, unknown> {
    return {
      error: 'attachment-too-large',
      path,
      byteLength,
      limit: MAX_SEND_ATTACHMENT_BYTES,
      message: `"${path}" is ${byteLength} bytes; one uploaded file may be at most ` +
        `${MAX_SEND_ATTACHMENT_BYTES}.`,
    }
  }

  #attachmentUnreadable(path: string, error: unknown): Record<string, unknown> {
    return {
      error: 'attachment-unreadable',
      path,
      message: `cannot read "${path}": ${error instanceof Error ? error.message : String(error)}`,
    }
  }

  /**
   * Uploads the prepared files ONE AT A TIME. Sequential on purpose: the peer's
   * own window is two chunks per upload, and interleaving several uploads would
   * multiply the bytes in flight without buying throughput on a LAN. A failure
   * cancels the files already staged by THIS call, so a partially attached
   * message cannot be sent by a later step.
   */
  async #uploadSendAttachments(
    connection: DeviceConnection,
    files: PreparedSendAttachment[],
    exec: CherryToolExec | undefined,
  ): Promise<UploadedSendAttachment[] | Record<string, unknown>> {
    const uploaded: UploadedSendAttachment[] = []
    for (const file of files) {
      try {
        const result = await connection.uploadFile({
          filename: file.filename,
          mediaType: file.mediaType,
          byteLength: file.byteLength,
          ...(exec?.signal === undefined ? {} : { signal: exec.signal }),
          read: (offset, length, signal) => file.read(offset, length, signal),
        })
        uploaded.push({ ...file, ...result })
      } catch (error) {
        await this.#cancelUploads(connection, uploaded)
        const code = uploadFailureReason(error)
        return {
          error: 'upload-failed',
          filename: file.filename,
          ...(code === undefined ? {} : { reason: code }),
          message: `uploading "${file.filename}" failed: ${error instanceof Error ? error.message : String(error)}`,
        }
      }
    }
    return uploaded
  }

  /** Best-effort cancellation of files staged by a failed call. */
  async #cancelUploads(connection: DeviceConnection, uploaded: UploadedSendAttachment[]): Promise<void> {
    for (const file of uploaded) {
      try {
        await connection.rpc.request('agent.uploads.cancel', { uploadId: file.uploadId })
      } catch {
        // The staging record expires on its own; a cancel failure must not
        // replace the upload error the caller is about to receive.
      }
    }
  }

  /**
   * `agent.attachments.present` is BEST-EFFORT: it tells the peer what this
   * selection is about to contain, and `accepted: false` (or a refusal) must not
   * block the send — the attachments travel on `agent.messages.send` either way.
   * Returns the selection id only when the call succeeded, so the send does not
   * name a selection the peer never recorded.
   */
  async #presentSendAttachments(
    connection: DeviceConnection,
    sessionId: string,
    uploaded: UploadedSendAttachment[],
  ): Promise<string | undefined> {
    const selectionId = randomUUID()
    try {
      const answer = await connection.rpc.request<Record<string, unknown>>('agent.attachments.present', {
        selectionId,
        sessionId,
        sequence: '1',
        items: uploaded.map((file) => ({
          // `attachmentId` is the selection's own handle (the official app
          // mints a UUID); `uploadId` is the staging record's. They must not be
          // conflated: the peer's `FileIntakeService` looks items up BY uploadId.
          attachmentId: randomUUID(),
          uploadId: file.uploadId,
          filename: file.filename,
          mediaType: file.mediaType,
          byteLength: file.byteLength,
        })),
      })
      // `accepted:false` is an ordinary answer (stale generation, a replayed
      // sequence, a full table): the uploads are still sendable by uploadId,
      // but naming a selection the peer declined would be a false claim.
      return answer['accepted'] === false ? undefined : selectionId
    } catch {
      return undefined
    }
  }

  /**
   * ONE command's round trip against an ALREADY-EXISTING session: subscribe,
   * admit the send, and — unless the caller asked for the receipt alone — wait
   * out the run and fold the answer this run produced.
   *
   * This is the seam a subagent delegation runs on (#231). The point of
   * extracting it is not code volume but JUDGEMENT: what counts as this run's
   * terminal, and what counts as this run's text, must be answered the same way
   * whether a model asked through `cherry_send` or the runtime asked through the
   * provider. Two implementations of that would drift, and the drift would show
   * up as a delegation reporting a different answer than the tool for the same
   * run.
   *
   * What it deliberately does NOT do, because those are not shared judgements:
   *
   *  - **Create the session.** That is `cherry_create`'s job here, and a
   *    delegation's own creation step is #231's. The tool face requires a
   *    `sessionId`; a delegation has none until it makes one.
   *  - **Act on a pending interaction.** The tool face SURFACES it as the soft
   *    terminal `awaiting-interaction` so a human can answer; a delegation has no
   *    human to ask and denies it (#231). Both read the same soft terminal; only
   *    the reaction differs, so the reaction stays with the caller.
   */
  async #runOnce(request: {
    connection: DeviceConnection
    deviceId: string
    sessionId: string
    text: string
    /** Idempotency id the peer records the command under, when the caller named one. */
    commandId?: string
    /** `false` hands back the admitted receipt without waiting for any run. */
    wait: boolean
    /** Upload ids to attach to this send (issue #306); absent for a text send. */
    attachments?: readonly { uploadId: string }[]
    /** The presence selection the uploads were staged under, when present succeeded. */
    selectionId?: string
    /** The LOCAL send inputs and echo, remembered for a same-id replay (#311). */
    send?: { requests: readonly SendAttachmentRequest[]; echo: readonly SendAttachmentEcho[] }
    /** The wait window, measured from the send's own success. */
    timeoutMs: number
    /**
     * Break the wait when OUR side cancels. Absent for the tool face, which has
     * no cancellation channel of its own; supplied by a delegation, whose parent
     * owns one (SUB-25). An abort throws {@link RunAbortedError} rather than
     * reporting one of the peer's terminal statuses.
     */
    signal?: AbortSignal
    /**
     * What to do with a SOFT terminal — an unanswered interaction.
     *
     * Absent means "hand it back", which is the tool face: a human may answer.
     * A delegation supplies a policy instead, because it has no human to ask
     * (SUB-30). The reaction stays with the caller on purpose — see the method's
     * docblock — and `'continue'` re-enters the SAME run (same cut, same
     * execution, same deadline), never a new send.
     */
    onInteraction?: (answer: Record<string, unknown>) => Promise<'continue' | 'stop'>
  }): Promise<Record<string, unknown>> {
    const { connection, deviceId, sessionId, text, commandId, wait, timeoutMs } = request
    await this.#ensureSubscription(deviceId, sessionId)
    const subscriptions = this.#deps.subs(deviceId)

    // The ADMITTED send: its receipt, and the event-buffer cut taken before
    // the command that produced it (see `#admitSend`).
    const { receipt, baselineSeq } = await this.#admitSend(connection, subscriptions, deviceId, sessionId, {
      commandId,
      text,
      ...(request.attachments === undefined ? {} : { attachments: request.attachments }),
      ...(request.selectionId === undefined ? {} : { selectionId: request.selectionId }),
      ...(request.send === undefined ? {} : { send: request.send }),
    })

    if (!wait) {
      // The caller asked for the receipt only: hand it back untouched.
      return receipt
    }
    if (receipt['status'] === 'rejected' || receipt['status'] === 'interrupted') {
      // A rejected receipt is the peer's final word on this command; there
      // is no run to wait for. `interrupted` means the command's OUTCOME IS
      // UNDETERMINED — a different dimension from the execution terminal
      // set — so it is likewise an answer, never something to park on.
      //
      // `accepted` is deliberately NOT in this set: it is the schema-legal
      // QUEUED status (the peer admitted the command, its run has not
      // started yet), so an implicit `wait: true` must keep waiting for the
      // terminal instead of handing back a non-terminal receipt.
      return receipt
    }

    // MONOTONIC, not `Date.now()`: see `#awaitRun`'s `startedAt`. Taken ONCE,
    // here, because SUB-40 measures the window from the send's own success —
    // an interaction round that re-entered with a fresh `startedAt` would hand
    // the child a new window every time it asked a question.
    const startedAt = performance.now()
    // The cut taken BEFORE the (successful) send — see `#admitSend`. Passed
    // explicitly so the waiter does not re-derive it from a buffer a fast run
    // has already written into. It does NOT move across interaction rounds: the
    // run is the same run.
    let executionId = typeof receipt['executionId'] === 'string' ? receipt['executionId'] : undefined
    const receiptCommandId = typeof receipt['commandId'] === 'string' ? receipt['commandId'] : undefined

    for (;;) {
      const answer = await this.#awaitRun(connection, subscriptions, sessionId, {
        timeoutMs,
        startedAt,
        baselineSeq,
        ...(executionId === undefined ? {} : { executionId }),
        ...(receiptCommandId === undefined ? {} : { commandId: receiptCommandId }),
        ...(request.signal === undefined ? {} : { signal: request.signal }),
      })
      if (request.onInteraction === undefined || answer['status'] !== 'awaiting-interaction') {
        return answer
      }
      const verdict = await request.onInteraction(answer)
      if (verdict === 'stop') return answer
      // STICKY: the soft terminal reports the execution it belongs to, and the
      // next pass must keep observing THAT run rather than re-adopting whatever
      // appears after the cut.
      //
      // No test bites this line, and that is a fact about the CALLERS rather
      // than a gap in the suite: the delegation is the only supplier of
      // `onInteraction` and it starts exactly one run, so re-adoption would find
      // the same id again. (The tool face never loops — it has no policy, so it
      // returns at the soft terminal.) The pin stays because it states the
      // loop's invariant instead of depending on that coincidence, and the day a
      // caller starts a second run on the same session it is the difference
      // between waiting on this run and on the next one.
      const named = optionalString(answer['executionId'])
      if (named !== undefined) executionId = named
    }
  }

  // -------------------------------------------------------------------------
  // The subagent delegation seam (#231)
  // -------------------------------------------------------------------------

  /**
   * ONE delegation: resolve the target, create the session, run it under the
   * interaction policy and the deadline, and report what the peer said.
   *
   * This is the ONLY door a subagent provider gets into the engine. The provider
   * is written against `ctx.subagents`' four-field shape and knows nothing about
   * the rpc surface, while every judgement below — which run is this run, what
   * counts as its text, what a failure means — is the SAME judgement
   * `cherry_send` makes, because both go through {@link CherryToolEngine.#runOnce}.
   * Two implementations of that would drift, and the drift would surface as a
   * delegation reporting a different answer than the tool for the same run.
   *
   * The interaction policy is here, not in the wait: a delegation has no human
   * to ask, so every card is DENIED and the run continues (SUB-30). A child that
   * keeps asking is not making progress, so the ceiling turns the loop into a
   * reported failure instead of an unbounded run (SUB-31). Nothing is ever
   * surfaced to the DSH user (SUB-32).
   *
   * @param input - the resolved target, the route table, the task and its bounds.
   * @returns what the run amounted to, in the provider's own vocabulary.
   * @throws when the delegation could not be STARTED — an unreachable device, a
   *   session the peer refused. Those are infrastructure faults the seam cannot
   *   express as a run result, and the provider cleans up and rethrows them.
   */
  async runSubagentDelegation(input: {
    target: SubagentTarget
    routes: readonly CherrySubagentRoute[]
    /** The seam's resolved child directory; a routing key only, never stat'ed. */
    cwd: string
    /** The seam's label, used as the Cherry session title. */
    label: string | undefined
    text: string
    /** `0` means no wall-clock bound (SUB-42). */
    timeoutMs: number
    maxInteractionAbandons: number
    signal: AbortSignal
    /**
     * The operator's configured model for delegations (#426). SENT only when this
     * connection advertised `agentSessionModelSelection`; otherwise the run
     * proceeds on the desktop default and says so once.
     */
    defaultModel?: { modelId: string; providerId: string }
    /** Called the moment the Cherry session exists, before any run starts (D5). */
    onSessionCreated?: (sessionId: string) => void
  }): Promise<CherrySubagentRunOutcome> {
    const route = matchRoute(input.routes, input.cwd)
    // The SAME resolution the model-facing tool reports (`resolveTargetDevice`):
    // two spellings of "which device" would let the tool name one desktop while
    // the run lands on another.
    const deviceId = resolveTargetDevice(input.target, input.routes, input.cwd)
    // A route may override the workspace without touching the device, which is
    // the whole point of a per-directory table (SUB-11).
    const workspace =
      route?.workspaceId === undefined ? input.target.workspace : { workspaceId: route.workspaceId }

    const resolved = await this.#linkOr(deviceId)
    if (resolved.link === undefined) {
      // The verdict is the TOOL vocabulary (`ambiguous-device`,
      // `archive-quarantined`), and it is quoted rather than re-worded: an
      // operator chasing a delegation failure should see the same words the
      // device tools use for the same condition. A device the archive does
      // not hold at all never reaches here: `#requireConnection` refuses it
      // first, with its own message.
      throw new Error(
        `cherry subagent: the target device is unavailable (${String(resolved.verdict.error)})`,
      )
    }
    const { connection, record } = resolved.link

    // The session is created HERE and nowhere else: `#runOnce` deliberately
    // requires one, and a delegation's creation step is its own (see its
    // docblock). Both workspace branches are explicit — an implicit choice would
    // write into a workspace the operator never named.
    const title = input.label ?? input.text.trim().slice(0, SUBAGENT_TITLE_FALLBACK_CHARS).trim()
    // #426: the configured default rides the create call ONLY on a peer that
    // advertised the bit. `sessions.create` is a strict object, so sending it to
    // an older desktop would refuse the delegation outright — the default is a
    // convenience, and it must not turn a working setup into a broken one.
    const sendsModel = input.defaultModel !== undefined && connection.limits.modelSelection === true
    if (input.defaultModel !== undefined && !sendsModel && !this.#modelSkipWarned.has(connection)) {
      this.#modelSkipWarned.add(connection)
      console.warn(
        `[cherry-remote] delegation default model not applied: device ${record.deviceId} does not advertise agentSessionModelSelection (needs Cherry Studio 2.2.5+); this run uses the desktop's own default`,
      )
    }
    const created = await this.#command(connection, 'agent.sessions.create', {
      commandId: randomUUID(),
      agentId: input.target.agentId,
      ...('workspaceId' in workspace
        ? { workspaceId: workspace.workspaceId }
        : { workspace: { kind: 'system' as const } }),
      // SUB-23: the seam's label when it sent one, else the head of the task —
      // a session list is read by a human scanning titles, and an untitled
      // session is indistinguishable from every other one.
      ...(title === undefined ? {} : { title }),
      ...(sendsModel ? { model: input.defaultModel } : {}),
    })
    const sessionId = optionalString(created['sessionId'])
    if (sessionId === undefined) {
      throw new Error(
        `cherry subagent: the peer created no session (${String(created['error'] ?? 'no sessionId in the receipt')})`,
      )
    }
    input.onSessionCreated?.(sessionId)

    const subscriptions = this.#deps.subs(record.deviceId)
    let abandons = 0
    let ceilingHit = false
    let observedExecutionId: string | undefined
    let answer: Record<string, unknown>
    try {
      answer = await this.#runOnce({
        connection,
        deviceId: record.deviceId,
        sessionId,
        text: input.text,
        wait: true,
        // `0` is the documented "no wall-clock bound" (SUB-42). `#awaitRun`
        // judges `now >= startedAt + timeoutMs`, so an infinity is the value that
        // expresses it: the deadline never arrives and the poll interval stays
        // the ordinary one (`Math.min` against a finite budget).
        timeoutMs: input.timeoutMs === 0 ? Number.POSITIVE_INFINITY : input.timeoutMs,
        signal: input.signal,
        onInteraction: async (soft) => {
          const interactionId = optionalString(soft['interactionId'])
          // Unreachable through `#awaitRun` (it always names the oldest pending
          // card), and 'stop' rather than 'continue' so a peer shape we cannot
          // answer cannot become a spin.
          if (interactionId === undefined) return 'stop'
          abandons += 1
          observedExecutionId = optionalString(soft['executionId']) ?? observedExecutionId
          if (abandons >= input.maxInteractionAbandons) {
            ceilingHit = true
            // Best effort: the ceiling's answer is the reported error below, and
            // a cancel that failed must not replace it with a transport fault.
            await this.#cancelRun(connection, record.deviceId, sessionId, observedExecutionId).catch(() => {})
            return 'stop'
          }
          // A denial that fails is COUNTED, not fatal: the run is stuck on the
          // same card, so the next pass reports it again and the ceiling above
          // is what ends the loop.
          await this.#denyInteraction(connection, record.deviceId, sessionId, interactionId).catch(() => {})
          return 'continue'
        },
      })
    } catch (error) {
      if (!(error instanceof RunAbortedError)) throw error
      // SUB-25: our own cancellation still stops the child, and the partial is
      // what the peer has persisted so far.
      await this.#cancelRun(connection, record.deviceId, sessionId, error.executionId).catch(() => {})
      const partial = await this.#partialText(connection, subscriptions, sessionId).catch(() => '')
      return { status: 'aborted', text: partial }
    }

    // A timeout or a LOST SUBSCRIPTION still has to stop the child: in both the
    // parent has stopped OBSERVING the run, and a child left alive on the
    // desktop is work nobody will read. The other answers do not need it:
    // `awaiting-interaction` arrives here only through the ceiling (which has
    // already cancelled) or through a card with no id (unreachable), the four
    // terminal statuses have ended the run, and a rejected RECEIPT never started
    // one.
    //
    // A receipt `interrupted` joins them (#250) — the command's outcome is
    // undetermined, so its run MAY be alive. It is the RECEIPT shape
    // specifically: a run-terminal `interrupted` has already stopped, and a
    // cancel would name a run the peer no longer has.
    //
    // Deliberately NOT in `#runOnce`, which the tool face shares: a
    // `cherry_send` caller gets the receipt back and can read the session with
    // `cherry_read`, so cancelling its run for it is a decision this issue did
    // not make. R4c pins that absence.
    if (answer['status'] === 'timeout' || answer['status'] === 'subscription-lost') {
      await this.#cancelRun(
        connection,
        record.deviceId,
        sessionId,
        optionalString(answer['executionId']) ?? observedExecutionId,
      ).catch(() => {})
    }
    if (answer['status'] === 'interrupted' && isCommandReceipt(answer)) {
      await this.#cancelRun(connection, record.deviceId, sessionId, optionalString(answer['executionId'])).catch(
        () => {},
      )
    }
    return this.#foldDelegation(answer, {
      ceilingHit,
      maxInteractionAbandons: input.maxInteractionAbandons,
      timeoutMs: input.timeoutMs,
    })
  }

  /**
   * What a delegation's terminal answer means (SUB-50..54).
   *
   * Kept apart from the run so the mapping is a pure function of what the peer
   * said: `cherry_send`'s caller wants the whole receipt, a parent model wants
   * one verdict and one sentence.
   *
   * The distinctions that are easy to get wrong, and are therefore stated:
   *
   *  - **`aggregateError` is NOT an empty answer.** The run settled; only the
   *    history read behind its text failed. Folding that into "the child said
   *    nothing" (SUB-51) would report a content failure as a silent child.
   *  - **A refusal is `completed`.** A Cherry persona may decline the task on
   *    role grounds; its refusal text IS the output, and calling that a failure
   *    would teach the parent to retry a decision (SUB-54).
   *  - **`completed` carries NO diagnostic.** The host appends a result's
   *    diagnostic to the settlement notification, so one on a success would show
   *    up in the parent's context as an unexplained warning.
   */
  #foldDelegation(
    answer: Record<string, unknown>,
    extra: { ceilingHit: boolean; maxInteractionAbandons: number; timeoutMs: number },
  ): CherrySubagentRunOutcome {
    const status = String(answer['status'] ?? '')
    const text = typeof answer['text'] === 'string' ? answer['text'] : ''

    if (extra.ceilingHit || status === 'awaiting-interaction') {
      return {
        status: 'error',
        text,
        diagnostic:
          `the child asked for human input ${String(extra.maxInteractionAbandons)} times without finishing; ` +
          'the run was cancelled. A Cherry child cannot reach a human through a delegation.',
      }
    }
    if (status === 'timeout') {
      return {
        status: 'error',
        text,
        diagnostic:
          `the delegation reached its ${String(extra.timeoutMs)} ms timeout and was cancelled; the run may ` +
          'still be finishing on the desktop. Raise `subagent.timeoutMs` (0 disables the bound) if the child ' +
          'needs longer.',
      }
    }
    if (typeof answer['aggregateError'] === 'string') {
      return {
        status: 'error',
        text: '',
        diagnostic: `the run settled but its history could not be read (${answer['aggregateError']})`,
      }
    }
    if (status === 'completed') {
      return text.trim().length === 0
        ? { status: 'error', text: '', diagnostic: 'the child completed but produced no text' }
        : { status: 'completed', text }
    }
    // A RECEIPT, not a run. `#runOnce` hands the peer's refusal back untouched
    // because there is nothing to wait for, so the generic branch below would
    // invent a run ("the run ended rejected") and drop the reason — the only
    // thing that says whether to retry, fix the target, or free the ledger.
    if (status === 'rejected') {
      const refusal = isRecord(answer['error']) ? answer['error'] : undefined
      const reason = refusal === undefined ? undefined : optionalString(refusal['reason'])
      const message = refusal === undefined ? undefined : optionalString(refusal['message'])
      // The `reason === undefined` arm is DEFENSIVE: the peer's rejected-receipt
      // schema requires both fields, so no fixture can reach it and the fake
      // cannot be made to. It stays because a malformed answer must still read
      // as a refusal rather than as a run that ended — which is the bug this
      // branch exists to close.
      const detail =
        reason === undefined
          ? 'the peer refused the delegation; no child was started'
          : `the peer refused the delegation (${reason}); no child was started`
      return {
        status: 'error',
        text: '',
        diagnostic: message === undefined ? detail : `${detail} — ${message}`,
      }
    }
    // The run's outcome was never OBSERVED. Reporting a terminal here — the old
    // `the run ended subscription-lost` — states as fact something this side
    // cannot know, and drops the two routes that do work.
    if (status === 'subscription-lost') {
      const reason = optionalString(answer['reason'])
      return {
        status: 'error',
        text: '',
        // The peer's own reason in parentheses, never paraphrased: the guidance
        // that follows already says what a lost subscription IS, so repeating it
        // here would be two sentences for one fact.
        diagnostic:
          `the delegation could not observe the run${reason === undefined ? '' : ` (${reason})`}. ` +
          `The child may still be running. ${SUBSCRIPTION_LOST_GUIDANCE}`,
      }
    }
    // #250: `interrupted` is the one status BOTH dimensions spell, so the shape
    // decides which sentence is true. A RECEIPT says the command's outcome is
    // undetermined — no run may exist, and one that does may still be running —
    // which is not "the run ended". Reached here only for the receipt shape;
    // a run-terminal `interrupted` falls through to the branch below, where the
    // execution's own vocabulary is correct.
    if (status === 'interrupted' && isCommandReceipt(answer)) {
      const receiptError = isRecord(answer['error']) ? answer['error'] : undefined
      const reason = receiptError === undefined ? undefined : optionalString(receiptError['reason'])
      const message = receiptError === undefined ? undefined : optionalString(receiptError['message'])
      // The peer's own classification rides along when it sent one, exactly as
      // the rejected branch carries it: it is the only thing that says whether
      // the interruption was a full ledger or a lost link.
      const because = reason === undefined ? '' : ` (${reason}${message === undefined ? '' : `: ${message}`})`
      // The ID is interpolated, not just named: this diagnostic is the ONLY
      // channel a delegation's parent has (its outcome carries no `commandId`),
      // so "retry with the same commandId" without the value would be advice the
      // caller cannot take.
      const command = optionalString(answer['commandId'])
      return {
        status: 'error',
        text: '',
        diagnostic:
          `the peer interrupted the delegation command${because}: its OUTCOME IS UNDETERMINED, so no child ` +
          'may have been started and one that was may still be running. The command was not replayed; ' +
          `its recorded receipt can be read back with the same \`commandId\`${
            command === undefined ? '' : ` (\`${command}\`)`
          }.`,
      }
    }
    // `failed` / `interrupted` / `cancelled`, and anything the peer invents.
    const error = isRecord(answer['executionError']) ? answer['executionError'] : undefined
    const reason = error === undefined ? undefined : optionalString(error['reason'])
    const message = error === undefined ? undefined : optionalString(error['message'])
    const detail = reason === undefined ? `the run ended ${status}` : `the run ended ${status}: ${reason}`
    return {
      status: 'error',
      text,
      diagnostic: message === undefined ? detail : `${detail} — ${message}`,
    }
  }

  /**
   * Deny one pending interaction, so the run can continue (SUB-30).
   *
   * The staleness triple comes from the CACHE, exactly as `cherry_respond`'s does
   * (`#interactionSnapshot`): the caller cannot know what the plugin has observed,
   * and a triple this side invented would be refused by the peer's own fencing.
   * A card that settled between the wait's report and this call answers nothing
   * and is not an error — the next pass re-judges the run.
   */
  async #denyInteraction(
    connection: DeviceConnection,
    deviceId: string,
    sessionId: string,
    interactionId: string,
  ): Promise<void> {
    await this.#ensureSubscription(deviceId, sessionId)
    const subscriptions = this.#deps.subs(deviceId)
    const snapshot = await this.#interactionSnapshot(connection, subscriptions, deviceId, sessionId, interactionId)
    if (snapshot === undefined) return
    await this.#command(connection, RESPOND_METHOD, {
      commandId: randomUUID(),
      sessionId,
      interactionId,
      expectedRevision: snapshot.revision,
      expectedExecutionId: snapshot.executionId,
      inputDigest: snapshot.inputDigest,
      decision: 'deny',
    })
  }

  /**
   * Cancel the session's in-flight run, if it still has one.
   *
   * The execution id is the CACHE's, as `cherry_cancel` derives it, and only when
   * the cache can name one: a run that already settled has nothing to cancel, and
   * inventing an id would earn `execution-mismatch` from the peer's fencing.
   */
  async #cancelRun(
    connection: DeviceConnection,
    deviceId: string,
    sessionId: string,
    observedExecutionId?: string,
  ): Promise<void> {
    // The OBSERVED id wins when there is one: a delegation knows which run it
    // started from the receipt, and the cache only learns an execution when its
    // first event arrives — so a run cancelled moments after it began would
    // otherwise look like a session with nothing to cancel.
    //
    // And a caller that already knows which run to stop needs no SUBSCRIPTION:
    // `#ensureSubscription` is what makes the cache able to NAME a run, which is
    // the fallback's problem alone. Requiring it unconditionally made the cancel
    // die on the very fault it was recovering from — a lost subscription is one
    // of the two answers that ask for a cancel, so the child was never stopped.
    //
    // It is not a promise that the cancel LANDS: this still rides the
    // connection, and every call site is best-effort (`.catch(() => {})`), so a
    // lost LINK loses the cancel exactly as before. What changed is that the
    // subscription is no longer a second, unrelated way to lose it.
    let expectedExecutionId = observedExecutionId
    if (expectedExecutionId === undefined) {
      await this.#ensureSubscription(deviceId, sessionId)
      const subscriptions = this.#deps.subs(deviceId)
      expectedExecutionId = await this.#activeExecutionId(connection, subscriptions, deviceId, sessionId)
    }
    if (expectedExecutionId === undefined) return
    await this.#command(connection, CANCEL_METHOD, { commandId: randomUUID(), sessionId, expectedExecutionId })
  }

  /**
   * The assistant text a cancelled run left behind, on a SHORT budget.
   *
   * The peer persists a run's message when it SETTLES, so a run we just cancelled
   * may have nothing to read yet — empty is then the honest partial, not a
   * failure. The budget is what keeps this off the teardown's critical path: a
   * parent giving up should not wait out an assembly.
   */
  async #partialText(
    connection: DeviceConnection,
    subscriptions: SessionSubscriptions,
    sessionId: string,
  ): Promise<string> {
    const assembled = await this.#terminalResult(
      connection,
      subscriptions,
      sessionId,
      'cancelled',
      {},
      new AssemblyDeadline(performance.now(), 1_000),
    )
    return typeof assembled['text'] === 'string' ? assembled['text'] : ''
  }

  /**
   * Issues `agent.messages.send` and returns the receipt the caller should act
   * on — self-healing ONCE a stale admission baseline.
   *
   * `expectedIdleRevision` comes from the CACHE's session snapshot. A cold cache
   * is baselined first (`sessions.get`), so the value is always one the peer
   * itself reported; a warm one is trusted without revalidation. That trust is
   * what issue #1 breaks: the cache's freshest source is the event stream, and
   * the stream's buffer is dropped WHOLESALE when its epoch rotates, a
   * re-subscribe rebuilds it, or the LRU evicts it. With the buffer empty the
   * cached value can be arbitrarily old, the peer refuses admission with
   * CONFLICT "Session is not idle at the expected revision", and the same stale
   * entry would be sent again on every later call: a PERMANENT conflict.
   *
   * So a refusal on exactly that ground earns ONE re-baseline and ONE retry:
   *
   *  - "Session is busy" is a DIFFERENT refusal and is never retried. It says
   *    the peer has a run in flight, so the revision is not even the question
   *    and a second attempt could only fail; the receipt is final.
   *  - The retry asks the peer (`agent.sessions.get`) rather than guessing a
   *    revision, and only when that snapshot shows an IDLE session: it must
   *    report NO `activeExecutionId` AND carry an `idleRevision`/
   *    `historyRevision` to quote. A busy session means the first receipt
   *    stands. (A busy summary DOES carry a mid-run `historyRevision`, so the
   *    execution check — not the revision's absence — is what decides this.)
   *  - The retry QUOTES the revision that read returned, rather than letting
   *    `#idleRevision` re-derive one: that helper prefers the event stream, and
   *    a stale buffered `session.updated` would hand back the revision the peer
   *    has just refused.
   *  - The retry uses a FRESH `randomUUID()`, never the caller's id. The peer
   *    settled the refused command in its ledger as `rejected`, and the retry's
   *    body DIFFERS (a new `expectedIdleRevision`): replaying that id would
   *    return the recorded refusal, and a differing body under a settled id is
   *    the peer's IDEMPOTENCY_CONFLICT. A new id is a new command.
   *  - Exactly one retry. A second refusal is returned as-is — the peer has
   *    then answered this caller twice, and a third attempt would just loop.
   *
   * The returned `baselineSeq` belongs to the attempt whose receipt is
   * returned: the caller's waiter must fold events that arrived after the
   * command which actually started the run.
   */
  async #admitSend(
    connection: DeviceConnection,
    subscriptions: SessionSubscriptions,
    deviceId: string,
    sessionId: string,
    // The caller's id, NOT a tool-face argument bag: `#runOnce` runs this path
    // for a delegation too, and a delegation has no bag to fabricate.
    request: {
      commandId?: string
      text: string
      attachments?: readonly { uploadId: string }[]
      selectionId?: string
      send?: { requests: readonly SendAttachmentRequest[]; echo: readonly SendAttachmentEcho[] }
    },
  ): Promise<{ receipt: Record<string, unknown>; baselineSeq: number }> {
    const { commandId, text } = request
    const attachments = request.attachments ?? []
    const attachmentIds = attachments.map((attachment) => attachment.uploadId)
    const selectionId = request.selectionId
    const callerId = optionalString(commandId)
    const attempt = async (
      commandId: string,
      revisionOverride?: string,
    ): Promise<{ receipt: Record<string, unknown>; baselineSeq: number }> => {
      // The memory belongs to the id it was MINTED for, so the lookup is gated
      // on `commandId === callerId`: the self-heal's fresh-uuid attempt derives
      // its own baseline instead of inheriting the caller's.
      const remembered =
        callerId === undefined || commandId !== callerId
          ? undefined
          : this.#recallCommandBody(deviceId, callerId)
      // A remembered id that belongs to ANOTHER method is a mismatch, not a
      // miss: refusing locally keeps the decision off the wire.
      if (remembered !== undefined && remembered.method !== SEND_METHOD) throw commandBodyDiffers()
      // A same-id call whose caller-owned arguments differ from the remembered
      // body is not a retry of that command: the peer holds the original body,
      // so the conflict is already decided and is answered LOCALLY, in the
      // peer's own words, with no wire call.
      const rememberedBody = remembered?.body
      const mismatched =
        remembered !== undefined &&
        (rememberedBody?.['sessionId'] !== sessionId ||
          rememberedBody['text'] !== text ||
          !sameAttachmentIds(rememberedBody?.['attachments'], attachmentIds) ||
          rememberedBody?.['selectionId'] !== selectionId)
      if (mismatched) throw commandBodyDiffers()
      // THE REMEMBERED BODY IS REPLAYED, derived field included. Rebuilding it
      // from a derived `expectedIdleRevision` instead is what #115's memory
      // exists to stop, so the value is read back rather than recomputed.
      const expectedIdleRevision =
        optionalString(rememberedBody?.['expectedIdleRevision']) ??
        revisionOverride ??
        (await this.#idleRevision(connection, subscriptions, deviceId, sessionId))
      // THE BASELINE IS TAKEN BEFORE THE COMMAND IS ISSUED, and that ordering
      // is what makes a fast run observable at all. The waiter's baseline is
      // the cut that decides which events belong to THIS run; taking it after
      // the receipt would put a run that settled during the round trip on the
      // wrong side of the cut, and the wait would then park out its whole
      // window for a run that had already finished. (A peer with no
      // `runDelayMs` really does settle that fast.)
      //
      // Nothing before this point can emit this run's events: the command has
      // not been sent yet.
      const baselineSeq = this.#newestSeq(subscriptions, sessionId)
      // The body is remembered the moment it is ISSUED — a reply lost on the wire
      // must not cost the only copy of the bytes the peer's ledger will accept.
      if (callerId !== undefined) {
        this.#rememberCommandBody(deviceId, callerId, {
          method: SEND_METHOD,
          fingerprint: {
            sessionId,
            text,
            attachments: attachmentIds,
            ...(selectionId === undefined ? {} : { selectionId }),
          },
          body: {
            commandId,
            sessionId,
            text,
            expectedIdleRevision,
            ...(attachments.length === 0 ? {} : { attachments }),
            ...(selectionId === undefined ? {} : { selectionId }),
          },
          // A replay rewrites the entry, so the local source survives it.
          ...(request.send === undefined && remembered?.send === undefined
            ? {}
            : { send: request.send ?? remembered!.send! }),
        })
      }
      const receipt = await this.#command(connection, SEND_METHOD, {
        commandId,
        sessionId,
        text,
        expectedIdleRevision,
        ...(attachments.length === 0 ? {} : { attachments }),
        ...(selectionId === undefined ? {} : { selectionId }),
      })
      return { receipt, baselineSeq }
    }

    // Same mint as `#commandId` would perform on a bag: the caller's id, else a
    // fresh uuid. Spelled out because there is no bag here to hand it.
    const first = await attempt(callerId ?? randomUUID())
    if (!isStaleRevisionRefusal(first.receipt)) return first

    const sessionResult = (await connection.rpc.request('agent.sessions.get', { sessionId })) as Record<
      string,
      unknown
    >
    const session = isRecord(sessionResult['session']) ? sessionResult['session'] : {}
    const idle = optionalString(session['idleRevision']) ?? optionalString(session['historyRevision'])
    // TWO conditions, and BOTH must hold before anything is retried — neither
    // alone proves the session is idle:
    //
    //  - no `activeExecutionId`: the peer is reporting no run in flight, so the
    //    refusal really did turn on a stale revision rather than on a busy
    //    session (whose "Session is busy" answer this branch never reaches);
    //  - a revision the send can quote: the snapshot actually carries
    //    `idleRevision`/`historyRevision`.
    //
    // The `activeExecutionId` test is what carries the decision: a BUSY summary
    // DOES carry a `historyRevision` (the mid-run one), so keying the guard on
    // the revision alone would call a running session idle and retry into a
    // guaranteed "Session is busy". Failing either condition leaves the first
    // receipt standing.
    if (idle === undefined || optionalString(session['activeExecutionId']) !== undefined) return first
    this.#remember(this.#revisionCache, deviceId, this.#cacheKey(deviceId, sessionId), idle)

    // THE HEALED VALUE IS PASSED THROUGH, not re-derived. `#idleRevision`
    // prefers the EVENT STREAM, and that stream is exactly what went stale here:
    // a buffered `session.updated` older than the peer's current `idleRevision`
    // would be returned again, so the retry would re-send the very revision that
    // was just refused — a second identical refusal, and the healing did
    // nothing. The snapshot above is the peer's answer taken moments ago, so it
    // wins this one retry.
    //
    // The trade-off, stated honestly: if the stream delivers a NEWER
    // `session.updated` between that read and the retry (a value DIFFERENT from
    // the one refused), this still quotes the healing read's value and can earn
    // one more refusal. That is bounded by construction — exactly one retry, no
    // loop — and the receipt is then returned as the peer gave it.
    return attempt(randomUUID(), idle)
  }

  // -------------------------------------------------------------------------
  // ⑧ cherry_wait
  // -------------------------------------------------------------------------

  #waitTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_wait',
      description:
        'Wait for a session\'s in-flight execution to reach a terminal state, without sending ' +
        'anything. Returns the same shape as `cherry_send(wait: true)`. A session with no in-flight ' +
        'execution answers with its current snapshot (status `idle`) and never parks for the window; ' +
        'the snapshot that decides idleness is bounded too, by a deadline derived from the same ' +
        'window, so a device that cannot answer it in time fails the call with guidance (whether ' +
        'anything is running is then unknown). Use it to resume after answering an interaction. Its ' +
        'message walk is bounded ' +
        'like `cherry_send`\'s, with the same verdict wording: a cut drops the OLDER messages, and a ' +
        'returned message missing its own parts carries `incomplete`. A cut whose reason is `deadline` ' +
        'means the ANSWER\'s own assembly budget ran out — the content read so far is still returned.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          sessionId: { type: 'string', description: 'The session to wait on.' },
          timeoutMs: {
            type: 'integer',
            description: WAIT_TIMEOUT_DESCRIPTION,
          },
        },
        required: ['device', 'sessionId'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        const sessionId = requiredString(args, 'sessionId')
        const window = waitTimeout(args['timeoutMs'])
        // THE PRECONDITION IS INSIDE THE CALLER'S BUDGET TOO (issue #51). This
        // snapshot decides whether the session is idle at all, and it used to be
        // the ONE wait-answer request with no absolute bound: on a flapping link
        // it could spend `transportRetryWaitMs` waiting for a reconnect and then
        // its one replay — 5-10 s after a 500 ms window. It now rides an
        // {@link AssemblyDeadline} anchored at TOOL ENTRY, on the same clock and
        // with the same window+tail shape as the answer's own budget, so this
        // PHASE is bounded by the patience the caller declared. The idle
        // answer's history walk is bounded by its own instant (see below): the
        // two phases are counted separately, so a pathological call can spend
        // both.
        //
        // It does NOT get the degrade arm the terminal/timeout faces have: there
        // is no answer yet to degrade (idleness is only known FROM this
        // snapshot), so a spent budget rejects. The rejection carries guidance
        // instead of being a bare timeout: nothing was learned about the run, and
        // "the device did not answer" is exactly the condition a retry resolves.
        const entryAt = performance.now()
        const precondition = new AssemblyDeadline(entryAt, window)
        const preconditionBudgetMs = Math.round(precondition.instant - entryAt)

        await this.#ensureSubscription(record.deviceId, sessionId)
        const subscriptions = this.#deps.subs(record.deviceId)

        // The session snapshot is the authority on whether anything is running.
        let sessionResult: Record<string, unknown>
        try {
          sessionResult = (await connection.rpc.request(
            'agent.sessions.get',
            { sessionId },
            { deadline: precondition.instant },
          )) as Record<string, unknown>
        } catch (error) {
          // ONLY the budget's expiry is converted. A peer refusal, an offline
          // device or an integrity failure is still itself: reporting it as a
          // timeout would point the caller at their own clock.
          if (!deadlineExhaustion(error)) throw error
          throw new Error(
            `cherry_wait: could not read the session snapshot for ${sessionId} on ${record.deviceId} ` +
              `within the wait answer's ${preconditionBudgetMs} ms budget (the ${window} ms window plus ` +
              'its bounded tail); whether anything is running is UNKNOWN — retry `cherry_wait` (a later ' +
              'call rebuilds the subscription), and check `cherry_devices` if the device stays silent',
            { cause: error },
          )
        }
        const session = isRecord(sessionResult['session']) ? sessionResult['session'] : {}
        const activeExecutionId = optionalString(session['activeExecutionId'])

        if (activeExecutionId === undefined) {
          // The snapshot is FRESH — it was just taken — so the revision it
          // carries is fresher than anything the caches can hold. Refreshing
          // the send baseline from it is what closes the loop issue #1 opened:
          // an idle snapshot is precisely the moment the caller is about to
          // send again, and the value was previously discarded, leaving the
          // next `cherry_send` on a stale `expectedIdleRevision` whenever the
          // event buffer had gone blind.
          const idle = optionalString(session['idleRevision']) ?? optionalString(session['historyRevision'])
          if (idle !== undefined) {
            this.#remember(
              this.#revisionCache,
              record.deviceId,
              this.#cacheKey(record.deviceId, sessionId),
              idle,
            )
          }

          // The IDLE answer, not a failure and not a wait: nothing is in flight,
          // so the current snapshot IS the result. The message walk is bounded
          // like every other aggregate ({@link TERMINAL_AGGREGATE_MESSAGES} /
          // {@link AGGREGATE_BYTES}), so its verdict rides along — an
          // idle snapshot of a session past either bound is a PARTIAL history,
          // and a caller stacking it against a later read would otherwise see
          // content vanish with nothing to explain it.
          //
          // A failed assembly degrades the same way the terminal and timeout
          // answers do (issue #3): `idle` is still true, and the failure to
          // read the history behind it is reported beside the verdict.
          // The answer's own budget (issue #21) starts HERE, for an idle
          // answer: nothing was waited for, so the caller's window is what its
          // history read may spend (plus the bounded tail — see
          // `AssemblyDeadline`). The snapshot above now has its own bound
          // (issue #51); anchoring the WALK after it is deliberate — a snapshot
          // that was slow but succeeded must not leave the history read with
          // nothing. The cost is stated: the two phases are bounded separately,
          // so a pathological call can spend both.
          const answerDeadline = new AssemblyDeadline(performance.now(), window)
          const assembled = await this.#assembledTerminalMessages(
            connection,
            sessionId,
            session,
            {
              status: 'idle' satisfies CherryRunStatus,
              sessionId,
              cursor: this.#cursorOf(subscriptions, sessionId),
            },
            answerDeadline,
          )
          if (assembled.failed !== undefined) {
            return { ...assembled.failed, session, executionId: null }
          }
          return {
            status: 'idle' satisfies CherryRunStatus,
            sessionId,
            session,
            executionId: null,
            messages: assembled.messages,
            cursor: this.#cursorOf(subscriptions, sessionId),
            ...assembled.walk,
          }
        }

        return this.#awaitRun(connection, subscriptions, sessionId, {
          timeoutMs: window,
          // MONOTONIC, not `Date.now()`: see `#awaitRun`'s `startedAt`.
          startedAt: performance.now(),
          executionId: activeExecutionId,
        })
      },
    })
  }

  // -------------------------------------------------------------------------
  // ⑨ cherry_interactions
  // -------------------------------------------------------------------------

  #interactionsTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_interactions',
      description:
        'List the session\'s PENDING interactions (questions and approval decisions) that need an ' +
        'answer. The peer serves the full four-state set (pending/approved/denied/expired) — the ' +
        'pending filter is applied here. Each entry carries its `kind` (question|decision) and a ' +
        'summary; answer questions with cherry_respond\'s `response` form and decisions with ' +
        '`decision`. A truncated answer (`truncated` + `truncationReason`) stopped before the ' +
        'peer ran out; when the stop point can be named it carries `resumeCursor` — replay it as ' +
        '`cursor` from the same `sessionId` to continue.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          sessionId: { type: 'string', description: 'The session whose interactions to list.' },
          includeAnswered: {
            type: 'boolean',
            description:
              'Include already-answered interactions too (default false). The peer always returns them; ' +
              'this only controls the local filter.',
          },
          limit: {
            type: 'integer',
            description: `Maximum number of interactions to return in total across pages ${AGGREGATE_LIMIT_BOUNDS}.`,
          },
          cursor: LIST_CURSOR_PARAMETER,
        },
        required: ['device', 'sessionId'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        const sessionId = requiredString(args, 'sessionId')
        const params = { sessionId }
        const binding: ListResumeBinding = { method: 'agent.interactions.list', deviceId: record.deviceId, params }
        const resume = this.#listResume(args['cursor'], binding)

        await this.#ensureSubscription(record.deviceId, sessionId)

        // The peer's `interactionsOf` MERGES live journal items with persisted
        // rows and never filters by status, so the whole four-state set arrives
        // here; crossing `pending` is this tool's own behaviour.
        const page = await this.#aggregate(
          connection,
          'agent.interactions.list',
          params,
          (result) => ({ ...arrayOf(result['items']), nextCursor: result['nextCursor'] }),
          {
            limit: aggregateLimit(args['limit']),
            ...(resume === undefined ? {} : { resume }),
            safetyBound: MAX_AGGREGATE_LIMIT,
            // An interaction record carries an inline input AND an inline
            // summary, the fattest item of the plain lists.
            maxPerPage: INTERACTIONS_LIST_PAGE_CLAMP,
          },
        )

        const includeAnswered = args['includeAnswered'] === true
        const items = page.items
          .filter((item) => includeAnswered || item['status'] === 'pending')
          .map((item) => this.#interactionView(item))

        // The REAL-TIME soft-terminal predicate reads this same view, so caching
        // it keeps a later `cherry_respond` from having to re-ask the peer.
        // `agent.interactions.list` is the AUTHORITATIVE source (see the cache
        // docblock): priming from it is what makes every listed card answerable.
        for (const item of page.items) this.#rememberInteraction(record.deviceId, sessionId, item)

        return { ...this.#listPage(page, binding), items }
      },
    })
  }

  /** The tool-facing projection of one interaction. */
  #interactionView(raw: Record<string, unknown>): Record<string, unknown> {
    const kind = typeof raw['kind'] === 'string' ? raw['kind'] : 'decision'
    const form = this.#formView(raw['form'])
    return {
      interactionId: String(raw['interactionId'] ?? ''),
      revision: String(raw['revision'] ?? ''),
      executionId: String(raw['executionId'] ?? ''),
      toolCallId: String(raw['toolCallId'] ?? ''),
      status: String(raw['status'] ?? ''),
      kind,
      summary: String(raw['summary'] ?? ''),
      ...(typeof raw['inputDigest'] === 'string' ? { inputDigest: raw['inputDigest'] } : {}),
      // #439: the tool that raised the card and whether it carries a form. Both
      // ride the SUMMARY shape, so a caller learns a form exists without a
      // second read; `form` itself follows when the peer sent it.
      ...(typeof raw['toolName'] === 'string' ? { toolName: clipText(raw['toolName'], 160) } : {}),
      ...(raw['hasForm'] === true ? { hasForm: true } : {}),
      ...(form === undefined ? {} : { form }),
      // The `question` kind carries the question TEXTS a caller must key its
      // answers by; a call never has to parse the raw input itself.
      ...(kind === 'question' ? { questions: questionKeysOf(raw['input']) } : {}),
    }
  }

  /**
   * The tool-facing projection of an interaction FORM (#439), bounded like
   * every other peer-supplied payload: unknown fields are dropped, text is
   * clipped per site, and the lists are capped. An EXTERNALIZED form (`{ref}`)
   * is reported as such rather than silently omitted — a caller that cannot
   * read it must know the difference between "no form" and "a form it cannot
   * see".
   */
  #formView(raw: unknown): Record<string, unknown> | undefined {
    if (!isRecord(raw)) return undefined
    if (isRecord(raw['ref'])) {
      const ref = raw['ref']
      return {
        externalized: true,
        ...(typeof ref['contentId'] === 'string' ? { contentId: clipText(ref['contentId'], 160) } : {}),
      }
    }
    if (typeof raw['version'] !== 'number') return undefined
    const text = (value: unknown, max: number): string | undefined =>
      typeof value === 'string' ? clipText(value, max) : undefined
    // One clipped field per key: the leaf is computed once, then either added or
    // dropped, so a 20-line projection cannot drift into 20 shapes.
    const put = (target: Record<string, unknown>, key: string, value: unknown, max: number): void => {
      const clipped = text(value, max)
      if (clipped !== undefined) target[key] = clipped
    }
    const list = (value: unknown): Array<Record<string, unknown>> =>
      Array.isArray(value) ? value.filter(isRecord) : []
    const fields = (value: unknown): Array<Record<string, unknown>> =>
      list(value)
        .slice(0, 64)
        .map((field) => {
          const out: Record<string, unknown> = {}
          put(out, 'id', field['id'], 160)
          put(out, 'kind', field['kind'], 32)
          put(out, 'label', field['label'], 240)
          put(out, 'description', field['description'], 240)
          if (field['required'] === true) out['required'] = true
          if (Array.isArray(field['options'])) {
            // A select's options are `{value, label}` — `value` is what a
            // submit sends back, so dropping it would make the form unusable.
            out['options'] = list(field['options'])
              .slice(0, 32)
              .map((option) => {
                const mapped: Record<string, unknown> = {}
                put(mapped, 'value', option['value'], 240)
                put(mapped, 'label', option['label'], 240)
                put(mapped, 'description', option['description'], 240)
                return mapped
              })
          }
          return out
        })
    const out: Record<string, unknown> = { version: raw['version'] }
    put(out, 'formType', raw['formType'], 64)
    put(out, 'title', raw['title'], 240)
    put(out, 'subtitle', raw['subtitle'], 240)
    put(out, 'presentation', raw['presentation'], 32)
    // A step names its fields by ID (`fieldIds`); the fields themselves are
    // top-level, exactly as `interactionFormSchema` declares them.
    out['steps'] = list(raw['steps'])
      .slice(0, 32)
      .map((step) => {
        const projected: Record<string, unknown> = {}
        put(projected, 'id', step['id'], 160)
        put(projected, 'title', step['title'], 240)
        projected['fieldIds'] = Array.isArray(step['fieldIds'])
          ? step['fieldIds']
              .filter((id): id is string => typeof id === 'string')
              .slice(0, 64)
              .map((id) => clipText(id, 160))
          : []
        return projected
      })
    out['fields'] = fields(raw['fields'])
    out['actions'] = list(raw['actions'])
      .slice(0, 16)
      .map((action) => {
        const projected: Record<string, unknown> = {}
        put(projected, 'id', action['id'], 160)
        put(projected, 'label', action['label'], 240)
        put(projected, 'tone', action['tone'], 32)
        put(projected, 'submitMode', action['submitMode'], 32)
        if (action['isDismiss'] === true) projected['isDismiss'] = true
        return projected
      })
    return out
  }

  // -------------------------------------------------------------------------
  // ⑩ cherry_respond
  // -------------------------------------------------------------------------

  #respondTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_respond',
      description:
        'Answer a pending interaction. A `question` with no form MUST be answered with ' +
        '`response: {kind: "answer", answers: {...}}`, keyed by the FULL question text and covering ' +
        'EVERY question (the peer refuses a partial set with CONFLICT). A card that CARRIES a form ' +
        '(`hasForm`, with `form` on `cherry_interactions`) takes ' +
        '`response: {kind: "submit", actionId, values}`, where `actionId` is one of the form\'s ' +
        '`actions[].id` and `values` maps field ids to values — only on a desktop that advertises ' +
        'interaction forms. Approving a question is refused; use `decision: "deny"` to abandon one. ' +
        'A `decision` card takes `decision: "approve" | "deny"`. The staleness triple (expectedRevision / ' +
        'expectedExecutionId / inputDigest) is taken from the subscription cache, not from the caller.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          sessionId: { type: 'string', description: 'The session holding the interaction.' },
          interactionId: { type: 'string', description: 'The interaction to answer.' },
          decision: {
            type: 'string',
            enum: ['approve', 'deny'],
            description: 'For a `decision` card. `deny` is also the sanctioned way to abandon a question.',
          },
          response: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['answer', 'submit'] },
              answers: {
                type: 'object',
                additionalProperties: true,
                description: 'Every question text mapped to its answer, each value a string. Blank answers are refused.',
              },
              actionId: {
                type: 'string',
                description:
                  'For `kind: "submit"`: the id of an action the card\'s FORM offers (`cherry_interactions`\'s ' +
                  '`form.actions[].id`). Requires a desktop that advertises the forms capability.',
              },
              values: {
                type: 'object',
                additionalProperties: true,
                description:
                  'For `kind: "submit"`: field id → value, from the form\'s `fields`. A key the form does not ' +
                  'declare is refused by the peer.',
              },
            },
            required: ['kind'],
            additionalProperties: false,
            description:
              'The structured answer: `{kind: "answer", answers}` for a `question`, or ' +
              '`{kind: "submit", actionId, values?}` for a card that carries a form.',
          },
          commandId: {
            type: 'string',
            description: 'Optional idempotency id. Omit to have one generated; REUSE the same id to retry safely.',
          },
        },
        required: ['device', 'sessionId', 'interactionId'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        const sessionId = requiredString(args, 'sessionId')
        const interactionId = requiredString(args, 'interactionId')

        const decision = optionalString(args['decision'])
        const response = isRecord(args['response']) ? args['response'] : undefined
        // TRIPLE parameter validation: exactly one answer form must be given,
        // and it must be well-formed. Anything else is refused before the wire.
        if (decision === undefined && response === undefined) {
          return {
            error: 'response-required',
            message: 'provide either `decision` (approve|deny) or `response` ({kind:"answer", answers})',
          } satisfies Record<string, unknown>
        }
        if (decision !== undefined && response !== undefined) {
          return {
            error: 'ambiguous-response',
            message: 'provide either `decision` or `response`, not both',
          } satisfies Record<string, unknown>
        }
        if (decision !== undefined && decision !== 'approve' && decision !== 'deny') {
          return {
            error: 'invalid-decision',
            message: '`decision` accepts exactly "approve" or "deny"',
          } satisfies Record<string, unknown>
        }
        let submits = false
        if (response !== undefined) {
          const kind = response['kind']
          if (kind === 'submit') {
            const actionId = optionalString(response['actionId'])
            if (actionId === undefined || actionId.trim() === '') {
              return {
                error: 'invalid-response',
                message: 'a `submit` response needs a non-empty `actionId` (the form action to take)',
              } satisfies Record<string, unknown>
            }
            const values = response['values']
            if (values !== undefined && !isRecord(values)) {
              return {
                error: 'invalid-response',
                message: 'a `submit` response\'s `values` must be an object of field id → value',
              } satisfies Record<string, unknown>
            }
            submits = true
          } else if (kind !== 'answer' || !isRecord(response['answers'])) {
            return {
              error: 'invalid-response',
              message: '`response` must be {kind:"answer", answers} or {kind:"submit", actionId, values?}',
            } satisfies Record<string, unknown>
          }
        }

        const callerId = optionalString(args['commandId'])
        const answer: Record<string, unknown> = response === undefined ? { decision } : { response }
        // A RETRY IS ANSWERED BEFORE ANYTHING IS DERIVED. The staleness triple
        // below is derived from what the plugin has observed, and after a lost
        // reply that observation has MOVED (the first answer settled the card)
        // or vanished (the peer no longer serves it). Re-deriving would either
        // quote a body the ledger never recorded or — the usual case — stop at
        // the `unknown-interaction` verdict below, before the body is ever
        // compared. So a caller-supplied id is consulted FIRST: same id, same
        // caller-owned arguments and same method replays the remembered body
        // verbatim, and the snapshot is not asked at all.
        const remembered =
          callerId === undefined ? undefined : this.#recallCommandBody(record.deviceId, callerId)
        if (remembered !== undefined && remembered.method !== RESPOND_METHOD) throw commandBodyDiffers()
        if (remembered !== undefined) {
          const fingerprint = { sessionId, interactionId, ...answer }
          if (!sameCommandValue(remembered.fingerprint, fingerprint)) throw commandBodyDiffers()
          return this.#command(connection, RESPOND_METHOD, remembered.body)
        }

        // The forms capability is a HELLO BIT, checked before any write: a peer
        // that never advertised it refuses the whole body, and surfacing a
        // CONFLICT for a key it does not know would send the caller looking at
        // the card instead of at the peer's version (#439). A retry is answered
        // ABOVE this gate, so a body the ledger already holds still replays.
        if (submits && connection.limits.interactionForms !== 1) {
          return {
            error: 'unsupported',
            message:
              'this desktop does not advertise interaction forms (hello `agentInteractionFormsVersion`), so a ' +
              '`submit` response cannot be sent; answer with `decision` or `response: {kind:"answer"}` instead',
          } satisfies Record<string, unknown>
        }

        await this.#ensureSubscription(record.deviceId, sessionId)
        const subscriptions = this.#deps.subs(record.deviceId)

        // THE STALENESS TRIPLE COMES FROM THE CACHE. The interaction snapshot is
        // primed from the real-time `interaction.updated` events, and — when the
        // cache has never seen this interaction — from a single
        // `agent.interactions.list` query. The CALLER never supplies these: it
        // cannot know what the plugin has actually observed.
        const snapshot = await this.#interactionSnapshot(
          connection,
          subscriptions,
          record.deviceId,
          sessionId,
          interactionId,
        )
        if (snapshot === undefined) {
          return {
            error: 'unknown-interaction',
            message: `no interaction ${interactionId} is known for session ${sessionId}`,
          } satisfies Record<string, unknown>
        }

        const commandId = this.#commandId(args)
        const body = {
          commandId,
          sessionId,
          interactionId,
          expectedRevision: snapshot.revision,
          expectedExecutionId: snapshot.executionId,
          inputDigest: snapshot.inputDigest,
          ...answer,
        }
        // ISSUE-TIME WRITE: the body is fully composed here, so it is remembered
        // before the reply is awaited — a reply lost on the wire must not cost
        // the only copy of the bytes the peer's ledger will accept.
        if (callerId !== undefined) {
          this.#rememberCommandBody(record.deviceId, callerId, {
            method: RESPOND_METHOD,
            fingerprint: { sessionId, interactionId, ...answer },
            body,
          })
        }
        return this.#command(connection, RESPOND_METHOD, body)
      },
    })
  }

  // -------------------------------------------------------------------------
  // ⑪ cherry_cancel
  // -------------------------------------------------------------------------

  #cancelTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_cancel',
      description:
        'Cancel a session\'s in-flight execution. `expectedExecutionId` is REQUIRED by the protocol ' +
        'and is checked against the subscription cache\'s current active execution: pass the id a ' +
        'previous result reported, and the call succeeds only while it is still the active run. A ' +
        'divergence is refused in band with the id the cache actually holds, so a stale caller is ' +
        'told what to re-read rather than cancelling the wrong execution.',
      parameters: {
        type: 'object',
        properties: {
          device: { type: 'string', description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.' },
          sessionId: { type: 'string', description: 'The session whose execution to cancel.' },
          expectedExecutionId: {
            type: 'string',
            description:
              'The execution to cancel. Required by the protocol; must match the cached active execution, ' +
              'so the caller can only cancel a run it has actually observed.',
          },
          commandId: {
            type: 'string',
            description: 'Optional idempotency id. Omit to have one generated; REUSE the same id to retry safely.',
          },
        },
        required: ['device', 'sessionId', 'expectedExecutionId'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const resolved = await this.#linkOr(requiredString(args, 'device'))
        if (resolved.link === undefined) return resolved.verdict
        const { connection, record } = resolved.link
        const sessionId = requiredString(args, 'sessionId')
        const callerId = optionalString(args['commandId'])
        // The caller's own value is a PRE-CHECK, not a body field — but it is
        // part of what the caller ASKED FOR, so it belongs in the fingerprint: a
        // retry asserting a different execution is not a retry of this cancel.
        const supplied = optionalString(args['expectedExecutionId'])

        // A RETRY IS ANSWERED BEFORE THE PRE-CHECKS — the same ordering (and
        // the same reason) as `agent.interactions.respond`'s consult above;
        // what differs here is only which verdicts would otherwise eat the
        // retry: `no-active-execution` and `execution-mismatch` describe the
        // state RIGHT NOW, and a lost reply left the run the first attempt
        // cancelled already finished.
        const remembered =
          callerId === undefined ? undefined : this.#recallCommandBody(record.deviceId, callerId)
        if (remembered !== undefined && remembered.method !== CANCEL_METHOD) throw commandBodyDiffers()
        if (remembered !== undefined) {
          if (!sameCommandValue(remembered.fingerprint, { sessionId, expectedExecutionId: supplied })) {
            throw commandBodyDiffers()
          }
          return this.#command(connection, CANCEL_METHOD, remembered.body)
        }

        await this.#ensureSubscription(record.deviceId, sessionId)
        const subscriptions = this.#deps.subs(record.deviceId)

        // Same SOURCE as respond's triple: the cached execution snapshot. The
        // caller's own value is honoured only when it matches what the cache
        // holds, because a divergence means one of the two has gone stale.
        const cached = await this.#activeExecutionId(connection, subscriptions, record.deviceId, sessionId)
        const expectedExecutionId = cached
        if (expectedExecutionId === undefined) {
          return {
            error: 'no-active-execution',
            message: `session ${sessionId} has no in-flight execution to cancel`,
          } satisfies Record<string, unknown>
        }
        if (supplied !== undefined && supplied !== expectedExecutionId) {
          return {
            error: 'execution-mismatch',
            expectedExecutionId,
            supplied,
            message:
              `the cached active execution is ${expectedExecutionId}, not ${supplied}; re-read the ` +
              'session before cancelling',
          } satisfies Record<string, unknown>
        }

        const commandId = this.#commandId(args)
        const body = { commandId, sessionId, expectedExecutionId }
        // ISSUE-TIME WRITE, as respond's: the derived execution id is exactly
        // the field a retry cannot re-derive once the run has ended.
        if (callerId !== undefined) {
          this.#rememberCommandBody(record.deviceId, callerId, {
            method: CANCEL_METHOD,
            fingerprint: { sessionId, expectedExecutionId: supplied },
            body,
          })
        }
        return this.#command(connection, CANCEL_METHOD, body)
      },
    })
  }

  // -------------------------------------------------------------------------
  // Management face (Task 10): pair / unpair
  //
  // Pairing is the one tool that talks to a desktop the plugin has NOT paired
  // with yet, and the one whose terminal states are a HUMAN's decision. So it
  // breaks the read face's two habits for a reason:
  //
  //  - **It never resolves a device.** The device does not exist until the
  //    desktop approves; the payload is the address, and the tool's job is to
  //    hand it to the pairing face.
  //  - **Every pairing outcome is a RESULT, not a throw.** `rejected` and
  //    `expired` are answers the caller acts on (retry, ask for a new QR code),
  //    and the verification code has to survive them: it is what the user was
  //    comparing when they decided.
  // -------------------------------------------------------------------------

  // -------------------------------------------------------------------------
  // ⑫ cherry_pair
  // -------------------------------------------------------------------------

  #pairTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_pair',
      description:
        'Pair this harness with a Cherry Studio desktop from its pairing information. The desktop ' +
        'shows only a QR CODE: scan it (WeChat, a browser) and paste the pairing information that ' +
        'page displays. The 6-digit `verificationCode` the desktop displays is returned so ' +
        'the user can confirm it matches. Every outcome is a RESULT, never an error: `status` is ' +
        '"approved" (with the new device id), or the terminal "rejected"/"expired" verdict, or ' +
        'this plugin\'s own "invalid-payload"/"unreachable", the relay verdicts ' +
        '"relay-grant-required"/"relay-unreachable", or ' +
        '"archive-quarantined" when the ' +
        'device archive is unreadable and must be moved aside by hand. Pairing can take up to a ' +
        'minute — it waits for the user to approve on the desktop.',
      parameters: {
        type: 'object',
        properties: {
          payload: {
            type: 'string',
            description:
              'The pairing information shown by the page the desktop QR code points at (a JSON ' +
              'string). Scan that code with WeChat or a browser and copy the text from there.',
          },
          name: {
            type: 'string',
            description:
              'Optional display name for this device as the desktop will show it (default: this host\'s name).',
          },
        },
        required: ['payload'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const payload = requiredString(args, 'payload')
        const name = optionalString(args['name'])

        // The code arrives mid-run (at `claim`), so it is captured here and
        // folded into EVERY terminal answer below.
        let verificationCode: string | undefined
        const outcome: CherryPairResult = await this.#runPair({
          payload,
          ...(name === undefined ? {} : { name }),
          onVerificationCode: (code) => {
            verificationCode = code
          },
        })

        return {
          ...outcome,
          ...(verificationCode === undefined ? {} : { verificationCode }),
        }
      },
    })
  }

  /**
   * Runs one pairing and maps its outcome onto {@link CherryPairResult}.
   *
   * The mapping is TOTAL over the outcome currency a pairing can legitimately
   * reach: `PairingError.kind` IS the result's `status`, and the quarantined
   * archive — the run's LAST step, the persist — gets its own structured status
   * rather than an exception. "Every pairing outcome is a RESULT" is the tool's
   * whole contract: a damaged `devices.json` is a condition the caller must be
   * told about in-band, with the recovery step, not a raw file error thrown out
   * of a tool call. Anything else that is NOT a `PairingError` is a real fault
   * (a bug, or the identity not being loaded yet) and is rethrown — the tool has
   * no honest in-band shape for "this should not have happened".
   */
  async #runPair(request: CherryPairRequest): Promise<CherryPairResult> {
    try {
      const record = await this.#deps.pair(request)
      return {
        status: 'approved',
        device: record.deviceId,
        displayName: record.displayName,
      }
    } catch (error) {
      // The persist step failed because the archive is READ-ONLY. The copy is
      // deliberate: the SAME recovery instruction the HTTP face returns (503)
      // and the SSE stage publishes, plus the two paths an operator needs.
      if (error instanceof QuarantinedArchiveError) {
        return {
          status: 'archive-quarantined',
          message:
            `${QUARANTINE_RECOVERY} (archive: ${error.file}; preserved as ` +
            `${error.corruptPath ?? `${error.file}.corrupt`})`,
        }
      }
      if (!(error instanceof PairingError)) throw error
      return { status: error.kind, message: error.message }
    }
  }

  // -------------------------------------------------------------------------
  // ⑬ cherry_unpair
  // -------------------------------------------------------------------------

  #unpairTool(): CherryToolDefinition {
    return defineCherryTool({
      name: 'cherry_unpair',
      description:
        'Forget a paired desktop: tear its connection down and delete it from the device ' +
        'archive, so this harness no longer holds its access token. The `device` selector is ' +
        'REQUIRED (an exact deviceId, or a unique prefix of a deviceId or display name); ' +
        'unpairing is permanent and the device must be paired again from a fresh QR code.',
      parameters: {
        type: 'object',
        properties: {
          device: {
            type: 'string',
            description: 'Device selector: exact deviceId, or a unique prefix of a deviceId or display name.',
          },
        },
        required: ['device'],
        additionalProperties: false,
      },
      execute: async (args) => {
        const selector = requiredString(args, 'device')
        // The same selector discipline as every other tool (ruling ⑤): an
        // ambiguous name is the structured candidate list, NOT a throw, and it
        // must not tear anything down — the caller has not said which device.
        const selected = this.#selectRecords(selector)
        if (!Array.isArray(selected)) return selected
        const record = selected[0]!

        // ORDER MATTERS: evict (drop + close) BEFORE removing the archive entry.
        // The other order leaves a window where the record is gone but its live
        // socket — still authenticated with a token that is about to be
        // discarded — is not. Eviction resolves an EXISTING pooled connection
        // only, so an unpaired-but-never-dialed device is simply removed.
        //
        // THE ENGINE'S CACHES GO WITH IT, and they go FIRST for the same reason
        // the socket does: everything cached under this deviceId describes a
        // pairing that is about to stop existing. Leaving it behind would let a
        // device paired afresh into the same slot inherit the previous
        // pairing's idle revisions and execution ids, and would grow the maps
        // for the lifetime of the process. The store record is untouched by
        // this — the caches are pure derived state and can always be rebuilt.
        this.#forgetDevice(record.deviceId, { dropCommandBodies: true })
        await this.#deps.evict(record.deviceId)
        // The remove is GUARDED, not merely ordered. `#selectRecords` already
        // rejects a quarantined store before a record can be named, so reaching
        // here in that state would mean the archive went bad between the two
        // reads — rare, but the window is real and the consequence is a raw
        // `QuarantinedArchiveError` thrown out of a tool call, which is the one
        // thing no face of this plugin does. Re-checking turns it into the same
        // structured verdict, and the eviction above is harmless either way
        // (the caches describe a pairing this call is abandoning regardless).
        try {
          this.#deps.store.remove(record.deviceId)
        } catch (error) {
          if (error instanceof QuarantinedArchiveError) {
            return {
              error: 'archive-quarantined',
              guidance: QUARANTINE_RECOVERY,
              archive: error.file,
              ...(error.corruptPath === undefined ? {} : { preservedAs: error.corruptPath }),
            }
          }
          throw error
        }

        return {
          device: record.deviceId,
          displayName: record.displayName,
          removed: true,
        } satisfies CherryUnpairResult
      },
    })
  }

  // -------------------------------------------------------------------------
  // Interactive-face plumbing
  // -------------------------------------------------------------------------

  /**
   * Issues one command and returns its RECEIPT verbatim.
   *
   * A receipt (`accepted`/`applied`/`rejected`/`interrupted`) is the peer's
   * own record of a command and is handed back UNCHANGED — including its
   * `error`, which is a receipt field, not a thrown RPC error. Transport and
   * subscription failures still reject this call: the two surfaces stay
   * distinct all the way to the caller (spec §6).
   *
   * TWO exceptions, and both are HINTS rather than translations: the peer's
   * `IDEMPOTENCY_CONFLICT` — the same `commandId` re-used with a DIFFERENT body
   * — and its `RATE_LIMITED` refusal (desktop >= 2.1.7) each carry their
   * recovery advice on the rethrown error (see {@link withIdempotencyHint} /
   * {@link withRateLimitHint}). The reason, the `data` and the failure currency
   * are untouched; only the prose a caller reads grows the actionable half.
   */
  async #command(
    connection: DeviceConnection,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    try {
      return (await connection.rpc.request(method, params)) as Record<string, unknown>
    } catch (error) {
      throw withRateLimitHint(withIdempotencyHint(error))
    }
  }

  /**
   * The commandId for this call. A caller-supplied id is honoured verbatim —
   * that is what makes a RETRY reuse the same id (and what makes a differing
   * body under the same id surface as the peer's IDEMPOTENCY_CONFLICT rather
   * than being silently re-run). Otherwise a fresh uuid is generated.
   */
  #commandId(args: Record<string, unknown>): string {
    return optionalString(args['commandId']) ?? randomUUID()
  }

  /**
   * The cache key for one session's revision/execution snapshot.
   *
   * DEVICE-SCOPED, and that is not defensive padding: this engine is
   * ENGINE-GLOBAL (one instance serves every device the pool holds) while a
   * `sessionId` is the PEER's identifier, not this plugin's. Two desktops can
   * hand out the same session id, and a bare-sessionId key then injects the
   * first device's `idleRevision`/`activeExecutionId` into the second device's
   * commands — revisions and executions its peer has never issued. The `\u0000`
   * separator makes the composite unambiguous (neither id may contain NUL).
   */
  #cacheKey(deviceId: string, sessionId: string): string {
    return `${deviceId}\u0000${sessionId}`
  }

  /** The subscription cache key for one interaction's staleness snapshot. */
  #interactionKey(deviceId: string, sessionId: string, interactionId: string): string {
    return `${deviceId}\u0000${sessionId}\u0000${interactionId}`
  }

  /**
   * One message's cache key (issue #15). Device-scoped for exactly the reason
   * {@link CherryToolEngine.#cacheKey} is: a message id is the PEER's, and two
   * desktops can hand out the same one. The revision is deliberately NOT part of
   * the key — it is the FENCE, checked on lookup, so a moved revision finds the
   * stale entry, rejects it, and the store overwrites it in place (see
   * {@link CherryToolEngine.#rememberPartsPage}).
   */
  #messageKey(deviceId: string, messageId: string): string {
    return `${deviceId}${CACHE_KEY_SEPARATOR}${messageId}`
  }

  /**
   * The cached parts page of one message, or `undefined` when this call must
   * walk `agent.parts.list`.
   *
   * THE ONE LOOKUP every face reaches through
   * {@link CherryToolEngine.#projectMessage}, and it returns the PARTS LIST, not
   * a projection: the caller re-resolves every part's content from it, so a hit
   * never short-circuits the digest verification. A hit requires a stored entry
   * whose revision EQUALS the revision the current `agent.messages.list` row
   * carries; anything else is a miss, which costs exactly the walk a cold
   * process pays.
   *
   * The page is handed out BY REFERENCE, and that is safe precisely because it
   * is a list of RECORDS: the projection loop only reads it (it builds new part
   * objects), so no caller can mutate what a later hit reads.
   */
  #cachedPartsPage(
    deviceId: string,
    messageId: string,
    revision: string,
  ): CherryPage<Record<string, unknown>> | undefined {
    // An EMPTY revision needs no separate guard: an entry is only ever stored
    // under a non-empty revision, so `''` (a row without one) can never equal a
    // stored value and is a miss by the fence itself.
    const lookupKey = this.#messageKey(deviceId, messageId)
    const found = this.#messageCache.get(lookupKey)
    if (found === undefined || found.revision !== revision) return undefined
    return found.page
  }

  /**
   * Holds one `agent.parts.list` RESULT for as long as the peer keeps serving
   * the message under the same revision, and makes room first.
   *
   * The refusal list is the mirror of {@link CherryToolEngine.#cachedPartsPage}
   * and belongs HERE, at the one store path, so no future caller can cache
   * something the lookup would never serve correctly:
   *
   *  - `revision === ''` — nothing to fence;
   *  - `page.truncated` — the parts walk stopped early, so the list is SHORT.
   *    REASON-BLIND on purpose: the circuit breaker (`'safety-bound'`) and a
   *    wait answer's spent budget (`'deadline'`) are both transient from the
   *    cache's point of view — the next read may well complete — and the ONE
   *    thing that must not happen is remembering a short list as if it were the
   *    peer's complete answer. Matching on the reason would leave the next
   *    reason word free to reintroduce that bug;
   *  - `bytes > messageCacheEntryBytes` — walked fresh every time instead.
   *
   * NOT a refusal: a message whose parts then FAILED to resolve. That
   * degradation happens in the projection loop, not in the list, so the held
   * records are still the peer's complete answer and the next read re-attempts
   * every part. (The previous, projection-cached design had to refuse an
   * `incomplete` message because the projection WAS the entry, and holding a
   * degraded one would have made a transient content failure permanent for as
   * long as the revision stood.)
   *
   * EVICTION IS FIFO, oldest insertion first, and it drops the device's entries
   * only: `Map` iterates in insertion order, which IS the policy, so no recency
   * structure has to be kept in sync. A refresh (`set` on an existing key) keeps
   * its position — deliberately not delete-then-set, which would make this LRU
   * (the reason is spelled out in {@link CherryToolEngine.#remember}).
   *
   * The entry is sized with `JSON.stringify(page.items).length`, the same cheap
   * approximation of wire cost {@link AGGREGATE_BYTES} uses — and here it is a
   * fair one, because what is held IS a subset of what travelled on the wire.
   * What it keeps OUT is the `{ref}` text (the multi-megabyte half); what it
   * KEEPS IN is inline part text, up to the peer's 4,096-character
   * `INLINE_TEXT_LIMIT` per part, and the entry is the AGGREGATED page rather
   * than one 3-item RPC page. A few hundred fat inline parts therefore reach
   * {@link MESSAGE_CACHE_ENTRY_BYTES}, which is what the bound is for: no single
   * entry may evict the device's working set. That it rarely bites for real
   * traffic is an expectation, not a measurement.
   */
  #rememberPartsPage(
    deviceId: string,
    messageId: string,
    revision: string,
    page: CherryPage<Record<string, unknown>>,
  ): void {
    // DEFENSIVE ONLY, and said so on purpose: the peer's `messageRevision` is a
    // strict `decimal`, so a `''` can never reach a successful walk (the RPC is
    // refused locally by the protocol schema) and this line cannot be driven
    // through the wire — no test covers it, and none should have to. It stays
    // because the store is the one place that decides what memory is held, and
    // "unfenced entries are never held" should be true of the store on its own
    // terms rather than by a dependency on a schema two layers away.
    if (revision === '') return
    // A circuit-broken walk is SHORT. Remembering it would turn one transient
    // trip into a permanently truncated part list for as long as the revision
    // stands, so it is retried on the next read instead.
    if (page.truncated) return
    // An entry bigger than the DEVICE budget can never fit, whatever the entry
    // cap says, so both ceilings judge it. Without this, an injection that puts
    // the entry cap above the device budget (a test, a future option) would let
    // one entry evict the whole device and then be stored anyway — the thrash
    // the cap exists to prevent.
    const bytes = JSON.stringify(page.items).length
    if (bytes > Math.min(this.#messageCacheEntryBytes, this.#messageCacheBytesPerDevice)) return
    const key = this.#messageKey(deviceId, messageId)
    const previous = this.#messageCache.get(key)?.bytes ?? 0
    // GROWTH is what has to fit, not the whole entry. A REFRESH replaces an
    // entry in place, so only the difference is new memory — and a refresh that
    // SHRINKS needs no room, so it must not evict anything to make some. Getting
    // this wrong is what let a refresh (the revision moved because the message
    // was EDITED, so its list grew) raise the device total with no eviction at
    // all, straight through the budget.
    const growth = Math.max(0, bytes - previous)
    // Make room BEFORE the insert, so the device never passes its budget, not
    // even by the bytes being written.
    let evicted = 0
    for (const candidate of [...this.#messageCache.keys()]) {
      // Re-read the total each pass: `#dropCachedMessage` is what lowered it,
      // so a snapshot taken once would keep evicting after the room was made.
      const total = this.#deviceMessageCacheBytes.get(deviceId) ?? 0
      if (total + growth <= this.#messageCacheBytesPerDevice) break
      if (!candidate.startsWith(`${deviceId}${CACHE_KEY_SEPARATOR}`)) continue
      // The entry being written is not a victim: replacing it IS this call, and
      // its old bytes are already excluded from `growth`.
      if (candidate === key) continue
      this.#dropCachedMessage(candidate)
      evicted += 1
    }
    // A refresh replaces the value IN PLACE (`Map.set` keeps the key's
    // position, so eviction order is insert-order, not write-order) and the
    // running total is corrected by the size difference. The entry itself never
    // leaves the map, so `#dropCachedMessage` is not involved — it owns every
    // REMOVAL, and a refresh removes nothing.
    this.#messageCache.set(key, { revision, bytes, page })
    this.#deviceMessageCacheBytes.set(
      deviceId,
      (this.#deviceMessageCacheBytes.get(deviceId) ?? 0) - previous + bytes,
    )
    if (evicted > 0) {
      // ONE line per insert that evicted anything — not per victim — naming the
      // DEVICE and the COUNT only: a message id is peer-supplied payload (see
      // the logging contract).
      console.warn(
        `[cherry-remote] message cache for device ${deviceId} reached its ` +
          `${this.#messageCacheBytesPerDevice}-byte budget; evicted ${evicted} ` +
          `${evicted === 1 ? 'oldest entry' : 'oldest entries'} ` +
          '(they will be re-read from the desktop on next use)',
      )
    }
  }

  /**
   * Removes one entry and returns its bytes to the device's total — the ONE
   * path by which an entry LEAVES {@link CherryToolEngine.#messageCache}.
   *
   * One delete path is what keeps {@link CherryToolEngine.#deviceMessageCacheBytes}
   * true: every route that removes (an eviction, a device being forgotten) runs
   * through here, so no caller can drop from the map and leave the total
   * counting bytes nothing holds. (A REFRESH is not a removal — it replaces the
   * value in place and the store corrects the total by the size difference.)
   * A device whose last entry leaves has its total key REMOVED rather than
   * zeroed, so the totals map describes exactly the devices holding memory.
   */
  #dropCachedMessage(key: string): void {
    const entry = this.#messageCache.get(key)
    if (entry === undefined) return
    this.#messageCache.delete(key)
    const deviceId = key.slice(0, key.indexOf(CACHE_KEY_SEPARATOR))
    const remaining = (this.#deviceMessageCacheBytes.get(deviceId) ?? 0) - entry.bytes
    if (remaining > 0) this.#deviceMessageCacheBytes.set(deviceId, remaining)
    else this.#deviceMessageCacheBytes.delete(deviceId)
  }

  /**
   * The ONE write path into {@link CherryToolEngine.#revisionCache} and
   * {@link CherryToolEngine.#executionCache}.
   *
   * Every writer goes through here instead of touching the map, because the
   * capacity bound is only as good as its coverage: a single `map.set` left
   * raw would be an unbounded growth path that no test at a small bound would
   * notice. The mechanics are the same for all three caches, and they are
   * deliberately trivial:
   *
   *  - `Map` iterates in INSERTION order, so the first key is the oldest;
   *  - an INSERT whose key is NEW first makes room (evicting this device's
   *    oldest entry when the device is already at the bound) and then sets the
   *    new key at the END — it becomes the newest. Steady state therefore holds
   *    at most `cacheEntriesPerDevice` entries per device; the check runs
   *    BEFORE the insert, so the map never passes the bound by one.
   *  - a REFRESH (an existing key) overwrites the value in place. `Map.set` on
   *    an existing key keeps its position, which is why no delete-then-set is
   *    used: that WOULD move the key to the back.
   *
   * WHY FIFO rather than LRU. Both bound the map, so the choice is not about
   * the cap; it is about what it costs to maintain and to reason about. FIFO
   * needs no bookkeeping at all — `Map` insertion order IS the policy — so
   * there is no recency structure to keep in sync with three caches and two
   * write paths. And eviction here never costs correctness, only a re-read:
   * every value is derived state the desktop serves authoritatively, so an
   * evicted (or wrongly evicted) entry costs one round trip on next use, not a
   * wrong answer. LRU's extra bookkeeping would buy a hit-rate improvement on
   * exactly the wrong shapes — a working set larger than the bound, where
   * either policy evicts something live.
   *
   * The warning names only the device and the count — never session ids.
   */
  #remember<V>(cache: Map<string, V>, deviceId: string, key: string, value: V): void {
    if (!cache.has(key)) this.#evictOldestForKey(cache, deviceId)
    // `set` on an EXISTING key overwrites in place and keeps its position, so
    // a refresh does not reorder — see the docblock. Deliberately NOT
    // delete-then-set: that moves the key to the back and makes this LRU.
    cache.set(key, value)
  }

  /**
   * Drops the device's oldest entry when the device is already AT the bound.
   *
   * `Map` iteration is insertion-ordered, so the first matching key is the
   * oldest one for that device. The scan is bounded by the map's own size —
   * which the bound keeps small — and stops at the first hit.
   */
  #evictOldestForKey<V>(cache: Map<string, V>, deviceId: string): void {
    const prefix = `${deviceId}${CACHE_KEY_SEPARATOR}`
    let own = 0
    let oldest: string | undefined
    for (const key of cache.keys()) {
      if (!key.startsWith(prefix)) continue
      own += 1
      if (oldest === undefined) oldest = key
    }
    if (own < this.#cacheEntriesPerDevice || oldest === undefined) return
    cache.delete(oldest)
    // One line per eviction, naming the device and the bound — never the
    // session id, which is peer-supplied payload (see the logging contract).
    console.warn(
      `[cherry-remote] cache for device ${deviceId} reached its ${this.#cacheEntriesPerDevice}-entry ` +
        'bound; evicted the oldest entry (it will be re-read from the desktop on next use)',
    )
  }

  /** Removes one key from a cache — the ONE delete path, beside `#remember`. */
  #forget<V>(cache: Map<string, V>, key: string): void {
    cache.delete(key)
  }

  /**
   * Joins the device's connection-state channel ONCE, so its caches can be
   * invalidated when the pairing itself stops being good (P3-2).
   *
   * What this closes: the caches outlive every ordinary reconnect — that is
   * their point — so a device that was re-paired (or whose grant was revoked
   * and re-granted) would keep answering from snapshots taken against the OLD
   * pairing. The two transitions that say "this evidence is void" are the ones
   * where the peer REFUSED us rather than merely went away:
   *
   *  - `offline` — reached on a rejected `authenticate` (`GRANT_REVOKED` /
   *    `UNAUTHENTICATED`) and on the refresh-grace expiry, both of which mean
   *    the stored credential no longer describes a valid pairing. A transient
   *    network drop ALSO lands here and clears the caches unnecessarily; that
   *    is accepted, because the cost is one round trip per session on reuse and
   *    the alternative is keeping snapshots across an identity change. (The
   *    remembered command BODIES are the one exception: see `#forgetDevice`.)
   *  - `identity-mismatch` — the peer's pinned key changed: the pairing is over.
   *
   * {@link CherryToolEngine.#resolve} installs the watch on every tool call that
   * names a device, and {@link CherryToolEngine.#watchedConnections} makes that
   * idempotent.
   *
   * RESIDUAL WINDOW, stated where the hook is: invalidation happens on STATE
   * TRANSITIONS, and a live session's revisions can move WITHOUT one. A message
   * edited on the desktop while the link stays up leaves a cached
   * `expectedIdleRevision` behind, and `cherry_send` then eats the peer's
   * CONFLICT ("Session is not idle at the expected revision") with no re-list
   * hint in the verdict. `#admitSend`'s single self-heal absorbs the common
   * case; the rest is the documented cost of caching at all, and closing it
   * (a verdict shape change) is deliberately OUT of this batch.
   */
  #watchConnection(deviceId: string, connection: DeviceConnection): void {
    const watch = this.#deps.watchDeviceState
    if (watch === undefined) return
    // PER CONNECTION INSTANCE, not per device: `evict` (a re-pair, a disable,
    // `cherry_unpair`) drops the pooled connection and the next `connect()`
    // builds a NEW one — a handler left on the old instance would watch a
    // socket nobody uses any more and miss every transition of the live one.
    // The WeakSet keeps that correct without holding dead connections alive.
    if (this.#watchedConnections.has(connection)) return
    this.#watchedConnections.add(connection)
    watch(deviceId, (state) => {
      if (state !== 'offline' && state !== 'identity-mismatch') return
      // A dropped link is a new chance to probe an OPTIONAL face: the latch is
      // per connection GENERATION, and the reconnect reuses this very instance,
      // so nothing else would ever clear it (#381 review).
      this.#tasksUnsupported.delete(connection)
      this.#tasksMissingMethods.delete(connection)
      // A plain `offline` keeps the remembered command bodies: see `#forgetDevice`.
      this.#forgetDevice(deviceId, { dropCommandBodies: state === 'identity-mismatch' })
    })
  }

  /**
   * Every cache key that belongs to one device, for eviction.
   *
   * A prefix match is safe because the device id is the FIRST component and the
   * separator cannot appear inside an id: the only strings that start with
   * `${deviceId}\u0000` are that device's own entries. Called when the device
   * leaves the archive (`cherry_unpair`), so a re-paired device cannot inherit
   * the previous pairing's snapshots and a long-lived process does not
   * accumulate entries for devices that no longer exist.
   *
   * The remembered command bodies obey a NARROWER seam than the read caches:
   * `dropCommandBodies` is passed by the callers that invalidate the PAIRING
   * (unpair, identity-mismatch), never by an ordinary `offline`. What a body
   * replays against — the peer's command ledger — survives a reconnect, and the
   * body is the only local copy of the exact bytes that ledger will accept, so
   * a link drop that emptied it would cost the recovery itself, where the read
   * caches merely pay one re-walk.
   */
  #forgetDevice(deviceId: string, options: { dropCommandBodies?: boolean } = {}): void {
    const prefix = `${deviceId}\u0000`
    for (const key of [...this.#revisionCache.keys()]) {
      if (key.startsWith(prefix)) this.#forget(this.#revisionCache, key)
    }
    for (const key of [...this.#executionCache.keys()]) {
      if (key.startsWith(prefix)) this.#forget(this.#executionCache, key)
    }
    for (const key of [...this.#interactionCache.keys()]) {
      if (key.startsWith(prefix)) this.#forget(this.#interactionCache, key)
    }
    // The PARTS-PAGE cache (issue #15) belongs to the same device and goes for
    // the same reason: a re-paired device must not inherit lists read under the
    // previous pairing (the content behind them is re-verified anyway, but the
    // session caches' seam is the documented one, and narrowing it per entry
    // shape would be a second rule nobody asked for). `#dropCachedMessage` is
    // the only delete path, so the running byte total follows the map without a
    // second loop.
    for (const key of [...this.#messageCache.keys()]) {
      if (key.startsWith(prefix)) this.#dropCachedMessage(key)
    }
    // The remembered command bodies (issues #115/#118) differ from every cache above:
    // what they replay against is the peer's command LEDGER, and that survives
    // an ordinary reconnect — so they are dropped only when the PAIRING is
    // invalidated (`dropCommandBodies`: unpair, identity-mismatch), because a
    // body minted against one pairing must not be replayed to whatever desktop
    // answers under this device id next.
    //
    // The residual, stated rather than closed: GRANT_REVOKED also surfaces as
    // `offline`, so a voided pairing's entries survive until the re-pair path
    // (unpair / identity-mismatch) or the 128-entry FIFO retires them; a same-id
    // retry across a silent re-pair replays a body the new peer admits as a NEW
    // command — and the caller asked for that send.
    if (options.dropCommandBodies === true) {
      for (const key of [...this.#commandBodies.keys()]) {
        if (key.startsWith(prefix)) this.#forget(this.#commandBodies, key)
      }
    }
  }

  /**
   * The command remembered for one caller-supplied `commandId`, keyed
   * `<deviceId>\0<commandId>` — or `undefined` when this device has never
   * emitted one (a first attempt, or an entry the FIFO evicted).
   *
   * The METHOD is the caller's to judge, and it is a THREE-WAY decision, never
   * a miss:
   *
   *  - no entry → a fresh call;
   *  - an entry under the caller's own method → match the fingerprint, then
   *    replay or refuse;
   *  - an entry under a DIFFERENT method → a MISMATCH, refused locally. An id
   *    minted for `agent.messages.send` is not a respond retry, and collapsing
   *    that case into "no entry" would send a respond under a send's id and
   *    let the PEER answer the conflict one round trip later.
   */
  #recallCommandBody(deviceId: string, commandId: string): RememberedCommand | undefined {
    return this.#commandBodies.get(this.#cacheKey(deviceId, commandId))
  }

  /**
   * TEST SEAM — the remembered bodies, as one `commandId` per device.
   *
   * The memory itself is PRIVATE, and stays that way for callers. What a test
   * needs to assert is its bookkeeping — that the bound evicts the oldest entry
   * and that {@link CherryToolEngine.#forgetDevice} drops a device's entries —
   * and neither can be observed through a real retry: a retry of an evicted id
   * is indistinguishable from a retry of an absent one, because both are refused
   * locally by the same rule. Keys are rendered WITHOUT the device component so
   * a test reads ids, not cache internals.
   */
  rememberedCommandIds(deviceId: string): string[] {
    const prefix = `${deviceId}${CACHE_KEY_SEPARATOR}`
    return [...this.#commandBodies.keys()]
      .filter((key) => key.startsWith(prefix))
      .map((key) => key.slice(prefix.length))
  }

  /**
   * TEST SEAM — fill the memory the way a long-lived process would: one entry
   * per id, WITHOUT spending a wire call on each. The bound and the FIFO order
   * are the engine's own ({@link CherryToolEngine.#rememberCommandBody}), which
   * is what makes this a test of the real policy rather than of a mock of it.
   */
  rememberCommandBodyForTest(deviceId: string, commandId: string): void {
    this.#rememberCommandBody(deviceId, commandId, {
      method: 'agent.messages.send',
      fingerprint: { sessionId: 'session-for-test', text: 'text-for-test' },
      body: {
        commandId,
        sessionId: 'session-for-test',
        text: 'text-for-test',
        expectedIdleRevision: '0',
      },
    })
  }

  /**
   * Remembers the exact body one caller-supplied `commandId` was ISSUED with,
   * evicting this device's oldest entry when it is at the bound.
   *
   * FIFO, per device: `Map` insertion order IS the policy, the same deliberate
   * choice the session caches document, and a `set` on an EXISTING key keeps its
   * position — a refresh is a rewrite, not a use, so the policy stays
   * insert-order rather than becoming LRU. One line per eviction, naming the
   * device and the bound only.
   */
  #rememberCommandBody(
    deviceId: string,
    commandId: string,
    remembered: RememberedCommand,
  ): void {
    const key = this.#cacheKey(deviceId, commandId)
    if (!this.#commandBodies.has(key)) {
      let own = 0
      let oldest: string | undefined
      for (const candidate of this.#commandBodies.keys()) {
        if (!candidate.startsWith(`${deviceId}\u0000`)) continue
        own += 1
        if (oldest === undefined) oldest = candidate
      }
      if (own >= this.#commandBodyEntriesPerDevice && oldest !== undefined) {
        this.#commandBodies.delete(oldest)
        console.warn(
          `[cherry-remote] remembered command bodies for device ${deviceId} reached their ` +
            `${this.#commandBodyEntriesPerDevice}-commandId bound; evicted the oldest (a retry of ` +
            'that commandId now re-derives its body, and the peer decides whether it replays)',
        )
      }
    }
    this.#commandBodies.set(key, remembered)
  }

  /**
   * The session's current idle revision, from the SUBSCRIPTION CACHE.
   *
   * Two sources, in this order:
   *  1. the REAL-TIME event stream — a `session.updated` carries the peer's own
   *     `idleRevision`, which is the freshest value the plugin can hold;
   *  2. a baseline `agent.sessions.get`, used when the cache has nothing.
   *
   * The sent `expectedIdleRevision` must be a revision the peer recognises as
   * current, so the baseline is mandatory rather than optional: guessing would
   * earn a CONFLICT from a session that had merely moved on.
   */
  async #idleRevision(
    connection: DeviceConnection,
    subscriptions: SessionSubscriptions,
    deviceId: string,
    sessionId: string,
  ): Promise<string> {
    const streamed = this.#streamedIdleRevision(subscriptions, sessionId)
    if (streamed !== undefined) {
      this.#remember(this.#revisionCache, deviceId, this.#cacheKey(deviceId, sessionId), streamed)
      return streamed
    }
    const cached = this.#revisionCache.get(this.#cacheKey(deviceId, sessionId))
    if (cached !== undefined) return cached

    const sessionResult = (await connection.rpc.request('agent.sessions.get', { sessionId })) as Record<
      string,
      unknown
    >
    const session = isRecord(sessionResult['session']) ? sessionResult['session'] : {}
    const idle = optionalString(session['idleRevision']) ?? optionalString(session['historyRevision'])
    if (idle === undefined) {
      throw new Error(`agent.sessions.get returned no idle revision for session ${sessionId}`)
    }
    this.#remember(this.#revisionCache, deviceId, this.#cacheKey(deviceId, sessionId), idle)
    return idle
  }

  /** The newest idle/history revision the session's live events have carried. */
  #streamedIdleRevision(subscriptions: SessionSubscriptions, sessionId: string): string | undefined {
    let revision: string | undefined
    for (const entry of this.#eventsOf(subscriptions, sessionId)) {
      if (String(entry['kind'] ?? '') !== 'session.updated') continue
      const payload = isRecord(entry['payload']) ? entry['payload'] : {}
      revision =
        optionalString(payload['idleRevision']) ??
        optionalString(payload['historyRevision']) ??
        revision
    }
    return revision
  }

  /**
   * The session's ACTIVE execution id, from the most authoritative source
   * available — in this order:
   *
   *  1. the live `execution.updated` stream (a non-terminal status means the run
   *     is still in flight; a terminal one means nothing is);
   *  2. the PEER's current `agent.sessions.get` snapshot, which is the ground
   *     truth about what is running right now;
   *  3. the local cache, and only as a value the peer CONFIRMS — a cached id the
   *     peer no longer reports is dropped rather than returned.
   *
   * The cache deliberately does NOT outrank the peer (I2): a stale entry would
   * otherwise become the `execution-mismatch` authority, refusing a caller that
   * holds the CORRECT live id and telling it the wrong one.
   *
   * Shared by `cherry_cancel` and the responder's `expectedExecutionId` — ONE
   * source, so the two can never disagree about what is running.
   */
  async #activeExecutionId(
    connection: DeviceConnection,
    subscriptions: SessionSubscriptions,
    deviceId: string,
    sessionId: string,
  ): Promise<string | undefined> {
    const streamed = this.#streamedActiveExecution(subscriptions, sessionId)
    if (streamed !== undefined) {
      this.#remember(this.#executionCache, deviceId, this.#cacheKey(deviceId, sessionId), streamed)
      return streamed
    }

    const sessionResult = (await connection.rpc.request('agent.sessions.get', { sessionId })) as Record<
      string,
      unknown
    >
    const session = isRecord(sessionResult['session']) ? sessionResult['session'] : {}
    // The same snapshot answers a SECOND question for free: what the peer's
    // current idle revision is. An IDLE session's summary is the revision the
    // next `agent.messages.send` must quote, so folding it in here keeps the
    // send baseline fresh without another round trip — and, together with the
    // idle-snapshot write-back in `cherry_wait`, keeps a blind event buffer
    // from pinning a stale revision forever (issue #1).
    //
    // A BUSY session's summary is written too, and that is deliberate rather
    // than an oversight: it carries no `idleRevision`, but it does carry the
    // MID-RUN `historyRevision`, which is what lands here. Writing it is safe
    // because every reader of this entry can live with it:
    //
    //  - a send issued while the session is still busy is refused with
    //    "Session is busy" — a refusal `#admitSend` never retries, so a value
    //    written mid-run cannot be quoted into a retry;
    //  - once the run settles, the written revision is stale, and that is
    //    exactly the case `#admitSend`'s self-heal exists to absorb (issue #1):
    //    the refusal triggers one `sessions.get` and one retry on the fresh
    //    value;
    //  - the peer's revision is MONOTONIC, so a mid-run value is never newer
    //    than the truth and can only ever be too old — the recoverable side.
    const idle = optionalString(session['idleRevision']) ?? optionalString(session['historyRevision'])
    if (idle !== undefined) {
      this.#remember(this.#revisionCache, deviceId, this.#cacheKey(deviceId, sessionId), idle)
    }
    const active = optionalString(session['activeExecutionId'])
    if (active !== undefined) {
      this.#remember(this.#executionCache, deviceId, this.#cacheKey(deviceId, sessionId), active)
      return active
    }
    // The peer says the session is idle: any cached id is stale by definition.
    this.#forget(this.#executionCache, this.#cacheKey(deviceId, sessionId))
    return undefined
  }

  /**
   * The live stream's verdict on the session's active execution: the newest
   * `execution.updated`'s executionId while it is non-terminal, or undefined
   * once it has settled (the run is over, so nothing is active).
   */
  #streamedActiveExecution(subscriptions: SessionSubscriptions, sessionId: string): string | undefined {
    let active: string | undefined
    for (const entry of this.#eventsOf(subscriptions, sessionId)) {
      if (String(entry['kind'] ?? '') !== 'execution.updated') continue
      const payload = isRecord(entry['payload']) ? entry['payload'] : {}
      const executionId = optionalString(payload['executionId'])
      const status = optionalString(payload['status'])
      if (executionId === undefined || status === undefined) continue
      active = (TERMINAL_EXECUTION_STATUSES as readonly string[]).includes(status) ? undefined : executionId
    }
    return active
  }

  /**
   * The cached interaction snapshot — the SOURCE of respond's staleness triple.
   *
   * Two sources, in this order:
   *  1. the REAL-TIME `interaction.updated` stream, folded into the cache before
   *     every lookup (spec §3.6: the soft terminal rides exactly these events);
   *  2. ONE `agent.interactions.list` query, when the stream has never carried
   *     this interaction. That path is not optional: an approval card the peer
   *     persisted only after the turn ended never streams live, so the query is
   *     the only way to discover it.
   *
   * The caller supplies NONE of these values — it cannot know what the plugin
   * has actually observed.
   */
  async #interactionSnapshot(
    connection: DeviceConnection,
    subscriptions: SessionSubscriptions,
    deviceId: string,
    sessionId: string,
    interactionId: string,
  ): Promise<{ revision: string; executionId: string; inputDigest: string } | undefined> {
    // (1) Fold the live stream in first, so a freshly pushed interaction is
    // answerable without a round trip.
    for (const entry of this.#eventsOf(subscriptions, sessionId)) {
      if (String(entry['kind'] ?? '') !== 'interaction.updated') continue
      const payload = isRecord(entry['payload']) ? entry['payload'] : {}
      if (optionalString(payload['interactionId']) !== interactionId) continue
      this.#rememberInteraction(deviceId, sessionId, payload)
    }
    const streamed = this.#interactionCache.get(this.#interactionKey(deviceId, sessionId, interactionId))
    if (streamed !== undefined) return streamed

    // (2) The query fallback for a card that never streamed.
    const page = await this.#aggregate(
      connection,
      'agent.interactions.list',
      { sessionId },
      (result) => ({ ...arrayOf(result['items']), nextCursor: result['nextCursor'] }),
      {
        limit: MAX_AGGREGATE_LIMIT,
        safetyBound: MAX_AGGREGATE_LIMIT,
        maxPerPage: INTERACTIONS_LIST_PAGE_CLAMP,
      },
    )
    for (const item of page.items) this.#rememberInteraction(deviceId, sessionId, item)

    return this.#interactionCache.get(this.#interactionKey(deviceId, sessionId, interactionId))
  }

  /**
   * Records one interaction's staleness snapshot from a wire view.
   *
   * A PENDING interaction also refreshes the session's active-execution cache,
   * because the run it blocks is by definition still in flight. A SETTLED
   * (approved/denied/expired) one deliberately does NOT: its execution may have
   * finished long ago, and recording it would make `cherry_cancel` name a dead
   * run and turn an idle session into a peer-side CONFLICT instead of the
   * in-band `no-active-execution`.
   */
  #rememberInteraction(deviceId: string, sessionId: string, raw: Record<string, unknown>): void {
    const interactionId = optionalString(raw['interactionId'])
    const revision = optionalString(raw['revision'])
    const executionId = optionalString(raw['executionId'])
    const inputDigest = optionalString(raw['inputDigest'])
    // A snapshot missing any of the three is not answerable: recording it would
    // let `cherry_respond` send a half-complete staleness triple.
    if (interactionId === undefined || revision === undefined || executionId === undefined) return
    if (inputDigest === undefined) return
    this.#remember(
      this.#interactionCache,
      deviceId,
      this.#interactionKey(deviceId, sessionId, interactionId),
      { revision, executionId, inputDigest },
    )
    if (raw['status'] === 'pending') {
      this.#remember(this.#executionCache, deviceId, this.#cacheKey(deviceId, sessionId), executionId)
    }
  }

  /**
   * The session's current EVENT cursor, for a result that has to say where the
   * event stream stands (this one IS an input: `cherry_events` takes it).
   * Read from the subscription cache without advancing the ACK cursor —
   * waiters CONSUME, they do not acknowledge (controller ruling: ack stays the
   * `cherry_events` delivery call site).
   */
  #cursorOf(subscriptions: SessionSubscriptions, sessionId: string): AgentCursor | undefined {
    const result = subscriptions.read(sessionId)
    return 'events' in result ? result.nextCursor : undefined
  }

  /**
   * The cursor a re-ensure should resume a MID-WAIT session from.
   *
   * It CANNOT be {@link #cursorOf} at the moment of recovery: the subscription
   * is gone by definition, so `read` answers `cursor-out-of-window` and there is
   * no layer cursor left to ask for. So the cursor is CARRIED — the last one the
   * layer handed out while the session was still live, captured on every pass of
   * the wait.
   *
   * Carrying it matters because the two recovery modes are NOT equivalent for a
   * waiter. A cursor lets the peer REPLAY, so the events that arrived while the
   * stream was down reach the fold as events — which is all `#observedState`
   * understands. A cursorless ensure lands in checkpoint mode instead, which
   * rebuilds peer-side STATE and delivers no events at all: the run could settle
   * and this wait would never see it. The carried cursor keeps the recovery on
   * the replay path.
   *
   * It is only usable while its EPOCH still matches: a re-subscribe creates a
   * new peer-side stream, and offering a foreign epoch is refused as "epoch
   * changed". That refusal is not a hazard — the layer answers it by falling
   * back to a checkpoint, which is the same place the cursorless call would have
   * landed — so the stale-epoch cursor is passed through rather than guessed
   * about here.
   */
  #resumeCursorOf(carried: AgentCursor | undefined): AgentCursor | undefined {
    return carried
  }

  /**
   * The wait's terminal answer when its event stream could not be rebuilt.
   *
   * A RESULT, not a throw: the run is almost certainly fine — it is this
   * harness's VIEW of it that was lost — and a caller that can read the session
   * back (`cherry_read` needs no subscription) has everything it needs to
   * recover. The `guidance` says so in one sentence, because a bare status name
   * leaves the caller with no next step.
   *
   * The execution id is still reported whenever the wait had attached to one,
   * so a caller can re-wait on it or read it back by id rather than guess.
   */
  #subscriptionLostResult(
    sessionId: string,
    executionId: string | undefined,
    commandId: string | undefined,
    reason: string,
  ): Record<string, unknown> {
    console.warn(
      `[cherry-remote] wait on session ${sessionId} lost its event subscription and could not re-` +
        `establish it (${reason || 'the session is no longer tracked'}); reporting subscription-lost ` +
        'rather than inventing a timeout',
    )
    return {
      status: 'subscription-lost' satisfies CherryRunStatus,
      sessionId,
      executionId: executionId ?? null,
      ...(commandId === undefined ? {} : { commandId }),
      reason: reason === '' ? 'the session is no longer tracked' : reason,
      guidance: SUBSCRIPTION_LOST_GUIDANCE,
    }
  }

  /**
   * The waiter: parks until the session's EXECUTION reaches one of the four
   * terminal states, an unanswered interaction makes the run a SOFT terminal,
   * or the window elapses.
   *
   * The predicate covers the execution dimension ONLY. A command receipt's
   * `interrupted` — where the command's outcome is undecided — is a different
   * dimension and deliberately does NOT settle a wait (Task 13 asserts the two
   * layers separately).
   *
   * Waiters do not ack what they fold. The subscription LAYER acks its own
   * buffer on a byte watermark (issue #212) so the peer keeps delivering past
   * its un-acked window; that ack is about flow control, not consumption.
   *
   * A wait can also end because the LINK went away — the plugin was torn down,
   * the device was unpaired, or the connection closed. That is not a timeout and
   * not a terminal state: the run's outcome is simply unknowable, so the wait
   * FAILS FAST with the established {@link DeviceUnavailableError} rather than
   * parking out its whole window. Without this check a torn-down pool's parked
   * waiter would sit for the full timeout (120s by default), because `waitFor`'s
   * rejection — the disposal signal — is deliberately swallowed below.
   */
  async #awaitRun(
    connection: DeviceConnection,
    subscriptions: SessionSubscriptions,
    sessionId: string,
    options: {
      timeoutMs: number
      /**
       * The wait's start on a MONOTONIC clock — `performance.now()`, NOT
       * `Date.now()`. Both ends of the window (this and the deadline computed
       * from it below) must come from the same clock, and a WALL clock is the
       * wrong one: an NTP correction, a VM resume after suspend, or a user's
       * manual time change can jump `Date.now()` forward by minutes (the wait
       * gives up instantly, for a run that was given no time at all) or
       * backward (the wait parks out the jump AND its window). `performance.now()`
       * is monotonic by contract, so the window elapses exactly once, in real
       * elapsed time. No external field changes: this value never reaches a
       * result.
       */
      startedAt: number
      executionId?: string
      commandId?: string
      /**
       * The run-scoping cut, when the caller already took it. `cherry_send`
       * takes it BEFORE issuing its command, so a run that settles during the
       * round trip is still on the observable side of the cut. Omitted (as
       * `cherry_wait` does) means "take it now": a wait that did not cause the
       * run has nothing earlier to cut at.
       */
      baselineSeq?: number
      /**
       * OUR cancellation, checked at the top of every pass.
       *
       * Not a peer terminal and not a timeout: the run may still be alive on the
       * desktop, which is why the caller cancels it explicitly on the way out.
       * Checked on the pass boundary rather than raced against the park, so the
       * abort lands within one poll interval (`#waitPollMs`, 25 ms by default)
       * — a bound this deliberate is worth more than a listener per pass.
       */
      signal?: AbortSignal
    },
  ): Promise<Record<string, unknown>> {
    // The deadline and every `now` below are on the SAME monotonic clock as
    // `startedAt` (see its documentation): a wall clock can be stepped by the
    // system, and a wait whose deadline raced a time jump would either expire
    // instantly or park for far longer than the caller asked.
    const deadline = options.startedAt + options.timeoutMs
    // THE ANSWER'S OWN BUDGET (issue #21), built from the same clock and the
    // same window as `deadline` above. Passing it to both answer faces (the
    // terminal one and the timeout one) is what keeps a settled run's history
    // read — and a timed-out run's — from outliving the caller's patience: the
    // aggregate may spend only the bounded TAIL past the window (see
    // `AssemblyDeadline`), and every request it issues is clamped to that
    // instant.
    const answerDeadline = new AssemblyDeadline(options.startedAt, answerWindowFor(options.timeoutMs))
    let latestExecutionId = options.executionId
    // THE BASELINE: the newest seq already in the buffer when this wait began.
    // The fold below sees only events strictly after it, so a prior run's
    // terminal — still sitting in the cumulative buffer — can never speak for
    // this wait. Captured ONCE, so each pass is cheap and the cut never moves.
    const baselineSeq = options.baselineSeq ?? this.#newestSeq(subscriptions, sessionId)
    // The incremental fold state, shared across every pass of THIS wait: the
    // buffer only appends, so each pass folds just the events that arrived since
    // the previous one instead of rescanning the whole (cumulative) buffer.
    const observation: ObservationCarry = {}
    // The ONE re-ensure budget (see the recovery block in the loop). A boolean,
    // not a counter: the point is that a wait cannot convert its whole window
    // into subscribe round trips.
    let reEnsureAttempted = false
    // Why the re-ensure failed, for the structured verdict. Set only on the
    // path that also sets `reEnsureAttempted`, so it always describes a real
    // attempt rather than a guessed cause.
    let reEnsureFailure = ''
    // The last cursor the subscription LAYER handed out while this session was
    // still live. Kept so a mid-wait recovery has a replay position to offer
    // (see `#resumeCursorOf`); it is captured fresh on every pass, so it is the
    // newest position the wait was actually parked at.
    let carriedCursor: AgentCursor | undefined

    for (;;) {
      // OUR cancellation outranks every precondition below: once the parent has
      // given up, the state of the link is not this wait's answer to give.
      if (options.signal?.aborted === true) throw new RunAbortedError(latestExecutionId)
      // The link is the precondition for EVERYTHING below: a closed connection
      // cannot deliver the event this wait exists to see, so continuing would
      // only delay the caller's discovery that the run is unobservable.
      if (connection.state !== 'connected') {
        throw new DeviceUnavailableError(connection.record.deviceId, connection.state)
      }

      // The session's SUBSCRIPTION is the second precondition, and it can be
      // lost on a perfectly healthy link. Two ordinary routes do it mid-wait:
      // the peer pushes `agent.subscriptions.resetRequired` (the layer drops the
      // session outright), or a 9th subscribe evicts this session under the
      // local LRU cap. Both leave `read` answering `cursor-out-of-window`, so
      // every later pass would see an EMPTY buffer, spin its poll interval, and
      // finally report `timeout` — a wrong verdict for a run that settled long
      // before, and one the caller cannot distinguish from a genuinely slow run.
      //
      // Recovery is one re-ensure from the cursor already held (which the layer
      // accepts as a replay request, so the peer sends only what arrived since).
      // It is attempted AT MOST ONCE per wait: a peer that keeps tearing the
      // subscription down would otherwise turn every poll pass into a subscribe
      // round trip, and the caller would still never get an answer. Failing that
      // one attempt ends the wait with a structured verdict rather than burning
      // the rest of the window on a stream nobody is feeding.
      //
      // #369 widened the absent window: a session is missing from the layer for
      // BOTH round trips now (subscribe, then activate), so a pass that lands
      // inside a replacement spends this one attempt on work already in flight
      // and leaves none for a later, genuine loss.
      if (!subscriptions.activeSessions().includes(sessionId)) {
        if (reEnsureAttempted) {
          return this.#subscriptionLostResult(sessionId, latestExecutionId, options.commandId, reEnsureFailure)
        }
        reEnsureAttempted = true
        try {
          await subscriptions.ensure(sessionId, this.#resumeCursorOf(carriedCursor))
        } catch (error) {
          reEnsureFailure = error instanceof Error ? error.message : String(error)
          return this.#subscriptionLostResult(sessionId, latestExecutionId, options.commandId, reEnsureFailure)
        }
        // Another pass is needed before any judgement: the replayed events have
        // to be folded before the run can be judged. The OBSERVATION CARRY is
        // deliberately kept rather than rebuilt — it holds this wait's baseline
        // cut, adopted execution and any terminal already seen, none of which the
        // lost buffer can invalidate — and the fold is seq-gated, so a replayed
        // event at the boundary is not folded twice.
        continue
      }

      const observed = this.#observedState(subscriptions, sessionId, {
        baselineSeq,
        carry: observation,
        ...(latestExecutionId === undefined ? {} : { awaitedExecutionId: latestExecutionId }),
      })
      // STICKY ADOPTION: the first pass with no id lets `#observedState` adopt
      // the first post-baseline run, and this assignment carries that id into
      // every later pass (it is passed back down as `awaitedExecutionId`). From
      // then on the cut is fixed: a LATER unrelated run cannot re-adopt and
      // steal a wait that has already attached to a run.
      if (observed.executionId !== undefined) latestExecutionId = observed.executionId

      // SOFT TERMINAL first: ANY unanswered pending interaction means the run
      // cannot progress without the caller, so waiting longer would burn the
      // window for nothing. The report names the OLDEST such interaction, which
      // is the deterministic one to answer first.
      const pending = observed.pendingInteractions[0]
      if (pending !== undefined) {
        return {
          status: 'awaiting-interaction' satisfies CherryRunStatus,
          sessionId,
          executionId: observed.executionId ?? options.executionId ?? null,
          ...(options.commandId === undefined ? {} : { commandId: options.commandId }),
          interactionId: pending.interactionId,
          kind: pending.kind,
          summary: pending.summary,
          questions: pending.questions,
          // Every interaction still awaiting an answer, so a caller that wants
          // to drain them all does not have to re-list.
          pendingInteractions: observed.pendingInteractions,
          cursor: this.#cursorOf(subscriptions, sessionId),
        }
      }

      // HARD TERMINAL: one of the four execution states, FOR THIS EXECUTION.
      if (observed.terminalStatus !== undefined) {
        return await this.#terminalResult(
          connection,
          subscriptions,
          sessionId,
          observed.terminalStatus,
          {
            ...(latestExecutionId === undefined ? {} : { executionId: latestExecutionId }),
            ...(options.commandId === undefined ? {} : { commandId: options.commandId }),
            // The run-scoped cut for the terminal aggregate: the message THIS run
            // persisted, when the peer named one.
            ...(observed.terminalMessageId === undefined ? {} : { terminalMessageId: observed.terminalMessageId }),
            // The peer's own failure classification. It rides the verdict, so a
            // content-assembly failure degrades to `aggregateError` WITHOUT
            // taking the reason down with it (the #3 invariant: a run's verdict
            // and its identifiers survive a content failure).
            ...(observed.terminalError === undefined ? {} : { executionError: observed.terminalError }),
          },
          answerDeadline,
        )
      }

      // The window is judged on the monotonic clock, like `deadline` itself.
      const now = performance.now()
      if (now >= deadline) {
        // TIMEOUT IS NOT A FAILURE (spec §6): hand back what arrived, plus the
        // cursor, so the caller can continue from exactly here.
        return await this.#timeoutResult(
          connection,
          subscriptions,
          sessionId,
          {
            timeoutMs: options.timeoutMs,
            ...(latestExecutionId === undefined ? {} : { executionId: latestExecutionId }),
            ...(options.commandId === undefined ? {} : { commandId: options.commandId }),
          },
          answerDeadline,
        )
      }

      // Park on the session buffer: `waitFor` settles when the buffer advances
      // past the cursor we have already consumed, and the poll bounds how long
      // a MISSED wake can delay the next judgement pass.
      //
      // The rejection path is SWALLOWED deliberately — a `waitFor` rejection
      // normally means the buffer moved or the session was re-subscribed, and
      // the next pass re-judges from the fresh state. But it must still be
      // THROTTLED, and that fallback is the whole reason this is not a bare
      // `.catch()` on the race: `waitFor` rejects SYNCHRONOUSLY once the layer
      // no longer tracks the session (the disposal path clears its map), so a
      // race that settled instantly on that rejection would spin the loop with
      // no sleep at all — burning the heap rather than the clock. A rejecting
      // wake therefore falls back to a full poll interval before the next pass.
      const cursor = this.#cursorOf(subscriptions, sessionId)
      // Remember the parked position for the recovery path: by the time the
      // loss is noticed, this is the only cursor still describing where this
      // wait had got to.
      if (cursor !== undefined) carriedCursor = cursor
      const pollMs = Math.min(this.#waitPollMs, Math.max(1, deadline - now))
      // The park is CANCELLED before the next one is made, and also when this
      // pass ends for any other reason. Without the disposer the loop would
      // leave one resolver in the session's waiter queue on every judgement
      // pass, for the whole life of the wait — an unbounded queue that every
      // buffer advance then walks. `dispose` is idempotent and a no-op once the
      // park settled, so it is safe on every exit path.
      const park = subscriptions.waitFor(sessionId, cursor)
      try {
        const woke = await Promise.race([park.promise.then(() => true, () => false), sleep(pollMs).then(() => true)])
        if (!woke) await sleep(pollMs)
      } finally {
        park.dispose()
      }
    }
  }

  /**
   * The session's observed execution/interaction state, as the real-time event
   * stream has reported it.
   *
   * Two scoping rules make this correct across CONSECUTIVE runs on one session
   * (the session buffer is cumulative and an ack does not shrink it, so a naive
   * replay would re-see every prior run's terminal):
   *
   *  1. **A terminal is attributed to its own execution.** `terminalStatus` is
   *     reported ONLY for `awaitedExecutionId`; every other execution's terminal
   *     is ignored. This is the fix for the stale-terminal bug — a second send
   *     on one session must not read the FIRST run's `completed` and return
   *     while its own run is still in flight.
   *  2. **Only terminals are cut at the baseline; pendings never are.** The
   *     baseline excludes an execution that settled BEFORE this wait began, but
   *     a still-unanswered interaction is not history — it is exactly the soft
   *     terminal the waiter exists to report, so it must stay visible however
   *     long it has been pending.
   *  3. **A wait with no id ADOPTS the first post-baseline run.** See
   *     {@link CherryToolEngine.#adoptExecution}.
   *
   * `terminalStatus` is the closed four-state set; the receipt dimension's
   * `interrupted` never lands here.
   *
   * `pendingInteractions` is a SET, not a slot: the soft-terminal predicate is
   * "ANY unanswered pending interaction" (spec §3.6), so two pendings where the
   * later-registered settles first must leave the earlier one visible.
   *
   * INCREMENTAL BY DESIGN. The fold is cumulative over the session buffer, which
   * only ever APPENDS, so re-reading it from index 0 on every poll pass is
   * wasted work that grows with the run's length. `carry` is the fold state from
   * the previous pass; when supplied, only entries with a seq above
   * `carry.scannedSeq` are folded, and the pending map / settled set / terminal
   * observation are inherited rather than rebuilt. The semantics are IDENTICAL —
   * the same events are folded in the same order, exactly once — because the
   * buffer preserves order and `scannedSeq` only ever moves forward.
   *
   * A caller with no carry (the first pass) simply folds everything, which is
   * still linear in the buffer once.
   */
  #observedState(
    subscriptions: SessionSubscriptions,
    sessionId: string,
    options: { baselineSeq: number; awaitedExecutionId?: string; carry?: ObservationCarry },
  ): {
    executionId?: string
    terminalStatus?: string
    terminalMessageId?: string
    terminalError?: { reason: string; message?: string }
    pendingInteractions: Array<{
      interactionId: string
      kind: string
      summary: string
      questions: string[]
    }>
  } {
    const state: {
      executionId?: string
      terminalStatus?: string
      terminalMessageId?: string
      terminalError?: { reason: string; message?: string }
      pendingInteractions: Array<{ interactionId: string; kind: string; summary: string; questions: string[] }>
    } = { pendingInteractions: [] }

    // ADOPTION (rule 3). `awaitedExecutionId` is absent when the command
    // receipt did not name the run it started — `executionId` is optional in
    // the receipt schema, and the peer may legitimately omit it. Without an
    // id, the fold below matches NOTHING, so the wait would park out its whole
    // window and answer `timeout` for a run that finished long ago.
    //
    // The recovery is to take the first `execution.updated` that arrives AFTER
    // this wait's baseline as the run this wait is about to observe. The
    // baseline is what makes that safe: it is the same cut the terminal
    // attribution uses, so an earlier run's events — still sitting in the
    // cumulative buffer — can never be adopted. `#adoptExecution` is
    // one-time and sticky in the caller, so a LATER unrelated run cannot steal
    // a wait that has already attached to one.
    //
    // The adopted id is CARRIED: once a run has been attached to, a later pass
    // must not re-adopt (the caller's sticky `latestExecutionId` also guards
    // this, but the carry keeps the two consistent when the caller passes it
    // back down).
    const awaited = options.awaitedExecutionId ?? options.carry?.awaited ?? this.#adoptExecution(
      subscriptions,
      sessionId,
      options.baselineSeq,
    )
    // Keyed by interactionId: a later `interaction.updated` for the same
    // interaction REPLACES its entry, and a settled one REMOVES it — but only
    // its own, so an unrelated pending is never clobbered.
    //
    // When a carry exists the map is INHERITED (same object, mutated in place),
    // which is what makes the incremental fold equivalent: the pending set is
    // the accumulated result of every interaction event seen so far.
    const pending =
      options.carry?.pending ??
      new Map<string, { interactionId: string; kind: string; summary: string; questions: string[] }>()
    // The baseline decides ONLY whether an execution terminal is in scope. An
    // execution that had already settled when the wait began belongs to an
    // earlier run; one that settles after it is this wait's answer.
    const settledBeforeBaseline = options.carry?.settledBeforeBaseline ?? new Set<string>()
    // Where the previous pass stopped. Entries at or below it were folded then.
    const scannedSeq = options.carry?.scannedSeq
    // The terminal observed so far for `awaited`, inherited so a pass that folds
    // no new events still reports it.
    state.executionId = options.carry?.executionId
    state.terminalStatus = options.carry?.terminalStatus
    state.terminalMessageId = options.carry?.terminalMessageId
    state.terminalError = options.carry?.terminalError

    // The high-water mark moves INSIDE the fold below, so the next pass skips
    // exactly what this one already consumed without a second scan (which would
    // be the very full rescan this exists to remove).
    let scannedSeqNext = scannedSeq ?? -Infinity

    for (const entry of this.#eventsOf(subscriptions, sessionId)) {
      const seq = Number(entry['seq'])
      // INCREMENTAL SKIP: only entries past the previous pass's high-water mark
      // are new. Entries without a finite seq are never skippable (they were not
      // counted into the mark), so they are re-folded — which is what the
      // full-scan version did too.
      if (scannedSeq !== undefined && Number.isFinite(seq) && seq <= scannedSeq) continue
      if (Number.isFinite(seq) && seq > scannedSeqNext) scannedSeqNext = seq
      const beforeBaseline = !Number.isFinite(seq) || seq <= options.baselineSeq

      const kind = String(entry['kind'] ?? '')
      const payload = isRecord(entry['payload']) ? entry['payload'] : {}

      if (kind === 'interaction.updated') {
        const interactionId = optionalString(payload['interactionId'])
        const status = optionalString(payload['status'])
        if (interactionId === undefined) continue
        if (status !== 'pending') {
          pending.delete(interactionId)
          continue
        }
        // A pending interaction is NOT history: it stays a soft terminal
        // regardless of when it arrived.
        pending.set(interactionId, {
          interactionId,
          kind: optionalString(payload['kind']) ?? 'decision',
          summary: String(payload['summary'] ?? ''),
          questions: questionKeysOf(payload['input']),
        })
        continue
      }

      if (kind !== 'execution.updated') continue
      const executionId = optionalString(payload['executionId'])
      const status = optionalString(payload['status'])
      if (executionId === undefined || status === undefined) continue
      const terminal = (TERMINAL_EXECUTION_STATUSES as readonly string[]).includes(status)

      // Record every pre-baseline settlement, whichever execution it belongs to:
      // it identifies a run that is already over.
      if (beforeBaseline) {
        if (terminal) settledBeforeBaseline.add(executionId)
        continue
      }

      // Post-baseline events of OTHER executions are not this wait's business.
      // (`awaited` may have just been ADOPTED above, in which case it names the
      // first post-baseline run and this predicate matches exactly it.)
      if (awaited === undefined || executionId !== awaited) continue
      state.executionId = executionId
      state.terminalStatus = terminal ? status : undefined
      // The peer's own classification of a failed terminal, kept as the two
      // fields it is made of rather than the payload: `reason` is a closed
      // 16-value enum on the schema and is the only part a caller can act on,
      // while the raw object carries `details`/`failure` blobs that must never
      // reach a model's context (issue #231, SUB-53). Dropped for a non-terminal
      // status, exactly like `terminalStatus` itself.
      state.terminalError = terminal ? executionErrorOf(payload) : undefined
      // The terminal names the message THIS run persisted, which is the one
      // boundary the terminal aggregate must cut at: the session's history is
      // cumulative, so concatenating every assistant message would re-deliver
      // a prior run's reply as this run's output.
      if (terminal) state.terminalMessageId = optionalString(payload['messageId'])
    }

    // An awaited run that was ALREADY over when the wait began, with nothing
    // pending, is not something to park on: report the terminal it settled on.
    // (Guarded by the pending set: a live interaction outranks a prior terminal,
    // because the run it belongs to is still answerable.)
    if (
      state.terminalStatus === undefined &&
      awaited !== undefined &&
      settledBeforeBaseline.has(awaited) &&
      pending.size === 0
    ) {
      const settled = this.#settledStatusOf(subscriptions, sessionId, awaited, options.baselineSeq)
      state.terminalStatus = settled.status
      state.terminalMessageId = settled.messageId
      state.executionId = awaited
    }
    state.pendingInteractions = [...pending.values()]
    // Publish the fold state for the next pass: the same pending map and settled
    // set (mutated in place), the observation so far, and the new high-water
    // mark. A caller that passes this back gets an incremental fold with
    // identical semantics.
    if (options.carry !== undefined) {
      options.carry.pending = pending
      options.carry.settledBeforeBaseline = settledBeforeBaseline
      options.carry.awaited = awaited
      options.carry.executionId = state.executionId
      options.carry.terminalStatus = state.terminalStatus
      options.carry.terminalMessageId = state.terminalMessageId
      options.carry.terminalError = state.terminalError
      options.carry.scannedSeq = Number.isFinite(scannedSeqNext) ? scannedSeqNext : undefined
    }
    return state
  }

  /**
   * The execution a wait with NO id should attach to: the first
   * `execution.updated` that arrived strictly after `baselineSeq`, or undefined
   * when no run has appeared yet.
   *
   * This is the "receipt did not name the run" recovery (see
   * {@link CherryToolEngine.#observedState}'s rule 3). The BASELINE is what
   * makes it sound rather than a guess: an execution whose only events sit at or
   * before the cut belongs to a run that was already under way when this wait
   * began, so it cannot be the run this command is about to start.
   *
   * "First" means first in the buffer's own order — the buffer is append-ordered
   * by construction, so this is the earliest post-baseline run, not whichever
   * event happens to be newest.
   *
   * ACCEPTED BOUND (adjudicated, no behavior change): both this scan and
   * {@link CherryToolEngine.#settledStatusOf} read the session buffer, which the
   * subscription layer TRIMS to its per-session byte budget by dropping the
   * OLDEST events. Once a run's `execution.updated` has been trimmed away, the
   * id it named is no longer knowable from here, so a wait that has not yet
   * attached to that run degrades to what it would have been without adoption at
   * all: it parks out its window and answers `timeout` (with the partial content
   * and the stop-point cursor, per spec §6's timeout row) rather than
   * `completed`. The bound is therefore ~2 MiB of buffered events per session —
   * the default budget — and reaching it takes a run that both emits that much
   * event traffic AND whose command receipt omitted `executionId`. The
   * degradation is bounded and recoverable rather than silent: `timeout` is a
   * non-failure answer, and `cherry_read` rebuilds the full picture without the
   * buffer.
   *
   * It is NOT fixed by scanning the peer's journal, because the peer's replay
   * window is itself bounded and the tool has no cursor to offer it — the same
   * trim would simply move one layer down, at the cost of an RPC on every pass.
   */
  #adoptExecution(
    subscriptions: SessionSubscriptions,
    sessionId: string,
    baselineSeq: number,
  ): string | undefined {
    for (const entry of this.#eventsOf(subscriptions, sessionId)) {
      if (String(entry['kind'] ?? '') !== 'execution.updated') continue
      const seq = Number(entry['seq'])
      if (Number.isFinite(seq) && seq <= baselineSeq) continue
      const payload = isRecord(entry['payload']) ? entry['payload'] : {}
      const executionId = optionalString(payload['executionId'])
      if (executionId !== undefined) return executionId
    }
    return undefined
  }

  /**
   * The terminal an awaited execution settled on at or before the baseline, or
   * undefined when it never settled. Only consulted for an awaited execution
   * that was already over when the wait began — the "I am waiting on a run that
   * has already finished" case `cherry_wait` must answer rather than park on.
   */
  #settledStatusOf(
    subscriptions: SessionSubscriptions,
    sessionId: string,
    executionId: string,
    baselineSeq: number,
  ): { status?: string; messageId?: string } {
    let settled: { status?: string; messageId?: string } = {}
    for (const entry of this.#eventsOf(subscriptions, sessionId)) {
      if (String(entry['kind'] ?? '') !== 'execution.updated') continue
      const seq = Number(entry['seq'])
      if (Number.isFinite(seq) && seq > baselineSeq) continue
      const payload = isRecord(entry['payload']) ? entry['payload'] : {}
      if (optionalString(payload['executionId']) !== executionId) continue
      const status = optionalString(payload['status'])
      if (status !== undefined && (TERMINAL_EXECUTION_STATUSES as readonly string[]).includes(status)) {
        settled = { status, messageId: optionalString(payload['messageId']) }
      }
    }
    return settled
  }

  /**
   * The session's buffered events as raw views, oldest first — read through the
   * subscription layer's own `read` with NO cursor, so nothing is consumed and
   * no waiter can disturb the delivery ack.
   *
   * This is the real-time view the soft-terminal predicate is defined over
   * (spec §3.6: 「经实时 `interaction.updated` 入流」). It is deliberately NOT
   * `projection()`, which carries checkpoint-rebuilt STATE rather than stream
   * events and so has no notion of what arrived live.
   *
   * `seq` is preserved on each view — {@link CherryToolEngine.#observedState}
   * needs it to cut the fold at a baseline.
   */
  #eventsOf(subscriptions: SessionSubscriptions, sessionId: string): Array<Record<string, unknown>> {
    const result = subscriptions.read(sessionId)
    if (!('events' in result)) return []
    return result.events.map((event) => event as unknown as Record<string, unknown>)
  }

  /**
   * The newest stream seq the session buffer holds — the baseline a waiter
   * captures at its start, so its fold sees only events that arrive AFTER it.
   */
  #newestSeq(subscriptions: SessionSubscriptions, sessionId: string): number {
    const events = this.#eventsOf(subscriptions, sessionId)
    let newest = 0
    for (const entry of events) {
      const seq = Number(entry['seq'])
      if (Number.isFinite(seq) && seq > newest) newest = seq
    }
    return newest
  }

  /**
   * The terminal aggregate: the run's status plus the assistant text THIS RUN
   * produced, with `{ref}` parts resolved through the same externalized content
   * walk `cherry_read` uses.
   *
   * `text` is RUN-SCOPED (spec §3.6: 「终态后聚合助手最终消息文本」). The session
   * history is cumulative and the peer appends a FRESH assistant message per
   * run, so concatenating every assistant message would re-deliver a prior
   * run's reply on the second send of a reused session — the primary workflow.
   * The cut is the terminal's own `messageId` when the peer named one (the
   * waiter carries it from `execution.updated`); without that name the text
   * falls back to the NEWEST assistant message (see
   * {@link aggregateAssistantText}). Either way the `messages` array stays on
   * the result as context, bounded by {@link TERMINAL_AGGREGATE_MESSAGES} and
   * {@link AGGREGATE_BYTES}.
   *
   * A CONTENT ASSEMBLY FAILURE DOES NOT UNDO THE VERDICT (issue #3). The run
   * really did settle on `status`; only the history read behind `text` failed.
   * Throwing would take the status and the run's identifiers down with it —
   * the field report could not even recover the `commandId` of the command it
   * had just issued. So the failure DEGRADES to a stub receipt: the verdict,
   * the session, the execution/command ids and the event cursor, plus
   * `aggregateError` and `guidance`, and NO `messages`/`text` (half an
   * assembly must never be presented as the run's output).
   */
  async #terminalResult(
    connection: DeviceConnection,
    subscriptions: SessionSubscriptions,
    sessionId: string,
    status: string,
    extra: Record<string, unknown>,
    deadline?: AssemblyDeadline,
  ): Promise<Record<string, unknown>> {
    const { terminalMessageId, ...rest } = extra
    const cursor = this.#cursorOf(subscriptions, sessionId)
    // THE SNAPSHOT IS INSIDE THE DEGRADE ARM TOO (issue #21, and the #3
    // invariant it extends): without it there is no `historyRevision` and so no
    // history to assemble, but the RUN's verdict is already known and must
    // survive. A dead link here used to make `cherry_send` REJECT — taking the
    // status and the run's identifiers down with the content, which is exactly
    // what #3 removed for every other assembly failure.
    let session: Record<string, unknown>
    try {
      session = await this.#sessionSnapshot(connection, sessionId, deadline)
    } catch (error) {
      return this.#assemblyFailed({ status, sessionId, ...rest, cursor }, error)
    }
    // The cache is refreshed from the terminal snapshot so a follow-up send
    // does not have to re-read the session. Done BEFORE the aggregate: it does
    // not depend on the content read, so a failed assembly must not cost it.
    const idle = optionalString(session['idleRevision']) ?? optionalString(session['historyRevision'])
    if (idle !== undefined) {
      this.#remember(
        this.#revisionCache,
        connection.record.deviceId,
        this.#cacheKey(connection.record.deviceId, sessionId),
        idle,
      )
    }
    const assembled = await this.#assembledTerminalMessages(
      connection,
      sessionId,
      session,
      { status, sessionId, ...rest, cursor },
      deadline,
    )
    if (assembled.failed !== undefined) return assembled.failed

    return {
      status,
      sessionId,
      ...rest,
      session,
      text: aggregateAssistantText(
        assembled.messages,
        typeof terminalMessageId === 'string' ? terminalMessageId : undefined,
      ),
      messages: assembled.messages,
      cursor,
      // The walk's own verdict rides beside the EVENT cursor, never replacing
      // it: a caller resuming the RUN and a caller resuming the HISTORY are
      // asking two different questions.
      ...assembled.walk,
    }
  }

  /**
   * The timeout result: NOT a failure. Partial content read so far +, whenever a
   * stop point can be named honestly, a `messagesResumeCursor` token marking
   * where the unread history begins. The token is missing in TWO OPPOSITE cases
   * — a COMPLETE walk, or a TRUNCATED one whose stop point could not be named —
   * and `messagesTruncated` is what tells them apart; see
   * {@link CherryMessageWalkVerdict.messagesResumeCursor}.
   *
   * The spec's own sentence (§3.6, 2026-10-09 design: 「超时不是失败：返回已收到
   * 的部分内容 + 当前游标，agent 可续查」) is a statement of that contract in
   * cursor terms, and BOTH halves are now answerable: the event cursor
   * (`cursor`, still returned) resumes the run's EVENT stream through
   * `cherry_events`, and `messagesResumeCursor` resumes the HISTORY through
   * `cherry_read`'s `messagesResumeCursor` argument (issue #26) — so "续查"
   * reaches the older messages instead of re-reading the newest window.
   *
   * Unlike the terminal aggregate the text here is NOT run-scoped: the run has
   * not settled, so there is no terminal message to cut at, and the whole point
   * of the timeout answer is to hand back the PARTIAL content produced so far
   * (spec §3.6: 超时非失败返回部分内容+游标).
   *
   * WHERE THE PARTIAL CONTENT ACTUALLY LIVES — and therefore how honest `text`
   * is. A run that has not settled has usually not committed anything to the
   * HISTORY face yet: on the real peer the assistant message exists as a
   * pending row whose `parts` are still empty, and the tokens stream on the
   * EVENT channel as `part.append` events. So a timeout's `text` is very often
   * `''`, and that empty string is the truthful answer: the newest assistant
   * message — this run's — has no parts in the history face. The content is in
   * the event stream, which is where `part.append` carries it; it reaches the
   * history face (and this aggregate) only when the run commits. The fallback
   * anchor is the NEWEST assistant message for exactly this reason: an older
   * message's text would say "this is your run's output" about a run that has
   * produced none. See {@link aggregateAssistantText}.
   *
   * The result also carries `progress` — a zero-round-trip HEARTBEAT: the
   * newest event already in this session's subscription buffer, with its kind.
   * It costs no RPC (the waiter holds the buffer) and it is the one thing that
   * lets a caller tell "the run is still moving" from "the stream went silent"
   * without a second call. Its limits are stated where it is built
   * ({@link CherryToolEngine.#timeoutProgress}).
   */
  async #timeoutResult(
    connection: DeviceConnection,
    subscriptions: SessionSubscriptions,
    sessionId: string,
    extra: Record<string, unknown>,
    deadline?: AssemblyDeadline,
  ): Promise<Record<string, unknown>> {
    const cursor = this.#cursorOf(subscriptions, sessionId)
    const progress = this.#timeoutProgress(subscriptions, sessionId)
    const identity = {
      status: 'timeout' satisfies CherryRunStatus,
      sessionId,
      ...extra,
      cursor,
      ...(progress === undefined ? {} : { progress }),
    }
    // The snapshot is the FIRST request of the answer and rides the same
    // deadline (issue #21); its failure is an ASSEMBLY failure, not a run
    // verdict, so it degrades to the stub receipt instead of rejecting the
    // call. Before this, a dead link here made `cherry_send` throw and the
    // caller lost even the `commandId` of the run it had just issued.
    let session: Record<string, unknown>
    try {
      session = await this.#sessionSnapshot(connection, sessionId, deadline)
    } catch (error) {
      return this.#assemblyFailed(identity, error)
    }

    const assembled = await this.#assembledTerminalMessages(
      connection,
      sessionId,
      session,
      identity,
      deadline,
    )
    if (assembled.failed !== undefined) return assembled.failed

    return {
      status: 'timeout' satisfies CherryRunStatus,
      sessionId,
      ...extra,
      session,
      text: aggregateAssistantText(assembled.messages),
      messages: assembled.messages,
      cursor,
      ...(progress === undefined ? {} : { progress }),
      // Partial content is the POINT of a timeout answer, so the walk verdict
      // matters most here: "here is what arrived" must not read as "here is
      // everything" when the history walk itself ran out at the ceiling.
      ...assembled.walk,
    }
  }

  /**
   * The timeout answer's HEARTBEAT: the newest event the session's own
   * subscription buffer already holds, and its kind.
   *
   * ZERO ROUND TRIPS BY CONSTRUCTION. The waiter has been folding this buffer
   * every poll pass, so the newest entry is already in hand; asking the peer
   * (`agent.sessions.get`, a journal read) for the same fact would spend the
   * caller's window on a second RPC at the exact moment the first one is
   * already late — and would re-introduce the unbounded-ring-time defect this
   * result is being fixed for. Both numbers are read from one scan of the
   * buffer's tail, so they always describe the SAME event.
   *
   * ITS LIMITS, stated here rather than discovered by a caller:
   *
   *  - **Omitted when the buffer is empty.** An epoch rotation (a
   *    `resetRequired`, a re-subscribe, an LRU eviction) drops the buffer
   *    WHOLESALE, and a session with no event traffic at all starts empty. In
   *    both cases there is no event to report, so the field is ABSENT — never a
   *    zero or an invented seq, which a caller would read as "the stream is at
   *    position 0" and conclude the opposite of what is true.
   *  - **It is not a liveness PROOF, only a liveness HINT.** `seq` is this
   *    session's stream position, so an unchanged `lastEventSeq` across two
   *    timeouts means no event arrived in between — the stream is quiet, not
   *    that the run is dead (a run can legitimately emit nothing for a while).
   *    A CHANGED `lastEventSeq` is the strong signal: the run (or the session)
   *    is producing events.
   *  - **The buffer is bounded per session** (the subscriptions layer trims it
   *    to a byte budget by dropping the OLDEST events). That only ever hides
   *    old events, and the heartbeat reads the newest.
   */
  #timeoutProgress(
    subscriptions: SessionSubscriptions,
    sessionId: string,
  ): { lastEventSeq: number; lastEventKind: string } | undefined {
    // One pass, comparing `seq` NUMERICALLY (the protocol carries it as a
    // decimal string, where `'9' > '10'` lexicographically): the buffer is
    // append-ordered, but the heartbeat's contract is "the newest by seq", so it
    // says what it means whatever order it is handed.
    let newest: Record<string, unknown> | undefined
    let newestSeq = Number.NEGATIVE_INFINITY
    for (const entry of this.#eventsOf(subscriptions, sessionId)) {
      const seq = Number(entry['seq'])
      if (!Number.isFinite(seq) || seq <= newestSeq) continue
      newest = entry
      newestSeq = seq
    }
    if (newest === undefined) return undefined
    return { lastEventSeq: newestSeq, lastEventKind: String(newest['kind'] ?? '') }
  }

  /**
   * The bounded history read the three wait answers share, with its two
   * possible outcomes folded into one type:
   *
   *  - the projection succeeded → `messages` + the walk verdict (which may
   *    itself say the walk was bounded or byte-capped — surfaced, never
   *    silent);
   *  - the projection FAILED → `failed`, the STUB RECEIPT the caller returns
   *    verbatim (issue #3): the verdict and the identifiers already collected
   *    in `identity`, plus `aggregateError` and `guidance`, and no content.
   *
   * Failure does not distinguish an integrity error from a transport fault
   * here, deliberately: `cherry_read`'s rule (an unverifiable `{ref}` fails the
   * WHOLE read) is about not presenting unverified content as a snapshot, and
   * that rule still holds — `cherry_read` still throws. A WAIT is a different
   * question: the run's verdict is already known and must survive, so here the
   * same failure degrades the CONTENT (`messages`/`text` absent) while the
   * verdict stands. Nothing unverified is handed back either way.
   */
  async #assembledTerminalMessages(
    connection: DeviceConnection,
    sessionId: string,
    session: Record<string, unknown>,
    identity: Record<string, unknown>,
    deadline?: AssemblyDeadline,
  ): Promise<
    | { failed?: undefined; messages: CherryReadMessage[]; walk: CherryMessageWalkVerdict }
    | { failed: Record<string, unknown>; messages?: undefined; walk?: undefined }
  > {
    try {
      const { messages, ...walk } = await this.#readTerminalMessages(connection, sessionId, session, deadline)
      return { messages, walk }
    } catch (error) {
      return { failed: this.#assemblyFailed(identity, error) }
    }
  }

  /**
   * The STUB RECEIPT: the run's verdict and identifiers, the assembly failure,
   * and the route that rebuilds the content (issue #3).
   *
   * One builder for both failure points of all three wait faces — the session
   * snapshot and the message walk — so the shape cannot drift between paths
   * that mean the same thing. It is deliberately built from the CALLER's
   * identity object: the verdict is already known and true, and only the
   * content behind it failed.
   *
   * `aggregateError` is a TOOL RESULT, not a log line — see
   * {@link defineCherryTool} for the product decision (issue #161): a result is
   * the MODEL's signal, so it is not bounded by the logging rule, and the
   * 200-character clip here is this field's own choice.
   *
   * The LOG line IS the logging face, and it renders the failure as ONE bounded
   * string through {@link failureText} (issue #161). An assembly failure is
   * usually a peer RPC refusal — its `error.message` is the peer's own text,
   * capped at 512 characters by the failure schema — and the old line
   * interpolated it whole: one 512-char refusal made a 654-character line for
   * the `timeout` / `s-1` fixture (83 fixed prefix + 512 + 59 suffix). The
   * RESULT keeps the raw message's first 200 characters; a bound on the log
   * does not change what the model receives.
   */
  #assemblyFailed(identity: Record<string, unknown>, error: unknown): Record<string, unknown> {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(
      `[cherry-remote] the ${String(identity['status'])} answer for session ${String(identity['sessionId'])} ` +
        `could not assemble its content (${failureText(error)}); returning the verdict with the assembly failure reported`,
    )
    return {
      ...identity,
      aggregateError: message.slice(0, 200),
      guidance: AGGREGATE_FAILED_GUIDANCE,
    }
  }

  /**
   * One session snapshot, inside the answer's budget when it has one (issue
   * #21).
   *
   * The snapshot is the FIRST request every wait answer makes (it carries the
   * `historyRevision` the history walk needs), so it sits inside the same
   * deadline as the walk: a link that would make the caller wait
   * `transportRetryWaitMs` for a replay must not do so after the answer's
   * budget is spent.
   *
   * A reply whose `session` is not a record yields `{}` — the same tolerance
   * every reader here applies — and the walk then finds no `historyRevision`
   * and answers with an empty message list. That is the pre-existing behaviour
   * and deliberately not an error: a peer that sends no session has no history
   * to read, which is different from one that refused the read.
   */
  async #sessionSnapshot(
    connection: DeviceConnection,
    sessionId: string,
    deadline?: AssemblyDeadline,
  ): Promise<Record<string, unknown>> {
    const result = (await connection.rpc.request(
      'agent.sessions.get',
      { sessionId },
      deadline === undefined ? undefined : { deadline: deadline.instant },
    )) as Record<string, unknown>
    return isRecord(result['session']) ? result['session'] : {}
  }

  /**
   * The session's recent messages, projected with `{ref}` parts aggregated
   * through `agent.content.read` — the SAME projection `cherry_read` uses
   * (spec §3.6: the terminal aggregate resolves externalized parts too).
   *
   * BOUNDED, in two dimensions (issue #3):
   *
   *  1. **Messages** — at most {@link TERMINAL_AGGREGATE_MESSAGES}, starting
   *     from the NEWEST page. The peer's `listSessionMessages` walks
   *     newest-first, so the walk reaches the current run's own messages first;
   *     history past the ceiling is not what a wait is asking for.
   *  2. **Bytes** — the projected messages are accumulated (their
   *     `JSON.stringify` length as a wire-cost proxy) and the projection stops
   *     once {@link AGGREGATE_BYTES} is exceeded. The message COUNT
   *     alone bounds nothing: one message may carry hundreds of parts, each a
   *     separate `agent.content.read`.
   *
   * The FIRST message is always projected and always kept WHOLE — it is the
   * newest, i.e. the run's own reply — so the byte budget is only ever checked
   * AFTER a complete message has been taken. That places the budget on the
   * same side as every other bound: the walk runs newest-first and stops
   * BETWEEN messages, so what it leaves out is the OLDER end of the history,
   * never the tail of a message it returned. A returned message missing part
   * of its OWN content is flagged by its own projection
   * ({@link CherryReadMessage.incomplete}) — a content verdict, not this
   * walk's. A walk that stopped for either reason comes back with the verdict
   * filled in (`messageWalkVerdict` handles the ceiling;
   * `'aggregate-bytes'` is attributed here), and the three callers (terminal,
   * timeout, idle) each surface it.
   *
   * THE STOP POINT IS THE SAME TOKEN `cherry_read` EMITS AND ACCEPTS (issue
   * #26), from the same helper ({@link messageResumeToken}), so the two message
   * faces can never word a stop differently:
   *
   *  - the WHOLE collected window was returned → `cursor:<peer position>`, the
   *    position the walk was handed when it stopped;
   *  - the stop happened INSIDE the window (a byte stop that trimmed collected
   *    messages) → `after:<last returned id>`. The peer's position sits past
   *    those trimmed messages and would skip them, and no peer cursor can be
   *    synthesised for the boundary (`AgentMessage` has no `createdAt`), so the
   *    anchor is the honest stop. It is feedable to `cherry_read` as
   *    `messagesResumeCursor`: the read scans from the newest end to the anchor
   *    and continues strictly after it.
   *
   * The token is missing in TWO OPPOSITE cases — a COMPLETE walk, and a
   * TRUNCATED one whose stop point could not be named — and `messagesTruncated`
   * is what tells them apart; absence never means "nothing older left" on its
   * own. See {@link CherryMessageWalkVerdict.messagesResumeCursor}.
   */
  async #readTerminalMessages(
    connection: DeviceConnection,
    sessionId: string,
    session: Record<string, unknown>,
    deadline?: AssemblyDeadline,
  ): Promise<{ messages: CherryReadMessage[] } & CherryMessageWalkVerdict> {
    const historyRevision = optionalString(session['historyRevision'])
    if (historyRevision === undefined) return { messages: [] }

    // The SAME dialect `cherry_read` sends, from the same helper (issue #105).
    const messageList = messageListRequest(connection)
    const page = await this.#aggregate(
      connection,
      'agent.messages.list',
      { sessionId, historyRevision, ...messageList.params },
      (result) => ({ ...arrayOf(result['items']), nextCursor: result['nextCursor'] }),
      { limit: TERMINAL_AGGREGATE_MESSAGES, deadline, maxPerPage: messageList.maxPerPage },
    )

    const messages: CherryReadMessage[] = []
    let projectedBytes = 0
    // WHY the loop stopped, when it did — the two budgets are independent and
    // each has its own word, so the first stop wins and is reported as itself.
    let stop: CherryTruncationReason | undefined
    for (const raw of page.items) {
      // The ANSWER's budget, judged BEFORE every message: one message's parts
      // walk is a whole sub-walk (one `agent.parts.list` page set plus one
      // `agent.content.read` walk per externalized part), so the check has to
      // sit here as well as inside `#aggregate` — that is where a hard-bounded
      // answer actually spends its last round trip.
      if (deadline !== undefined && deadline.expired()) {
        stop = 'deadline'
        break
      }
      const message = await this.#projectMessage(
        connection,
        sessionId,
        raw,
        deadline === undefined ? {} : { deadline },
      )
      messages.push(message)
      projectedBytes += JSON.stringify(message).length
      // Checked AFTER the message is complete: the budget trims what comes
      // NEXT, never what has already been taken, so message 0 is always whole.
      if (projectedBytes >= AGGREGATE_BYTES) {
        stop = 'aggregate-bytes'
        break
      }
    }
    // A STOP only counts as truncation when items were LEFT BEHIND: spending the
    // budget exactly on the peer's last message is a complete walk, and flagging
    // it would be a false alarm (the same honesty the aggregate's own boundary
    // case records).
    const leftBehind = messages.length < page.items.length || page.truncated
    if (stop !== undefined && leftBehind) {
      // The token comes from the SAME helper `cherry_read` uses, so this face's
      // mid-window stop emits `after:<last returned id>` instead of nothing —
      // and that token is a `cherry_read` input. The truncation VERDICT is
      // unchanged; only the word differs (a byte budget vs. a time budget).
      const resumeToken = messageResumeToken(page, messages.length, messages[messages.length - 1]?.messageId)
      return {
        messages,
        messagesTruncated: true,
        messagesTruncationReason: stop,
        ...(resumeToken === undefined ? {} : { messagesResumeCursor: resumeToken }),
      }
    }
    return { messages, ...messageWalkVerdict(page, messages.length, messages[messages.length - 1]?.messageId) }
  }

  async #ensureSubscription(deviceId: string, sessionId: string): Promise<void> {
    const subscriptions = this.#deps.subs(deviceId)
    if (subscriptions.activeSessions().includes(sessionId)) return
    await subscriptions.ensure(sessionId)
  }

  /**
   * Rebuilds one session's subscription in the BACKGROUND, for the recovery
   * paths that must not block the answer they are attached to (P3-3).
   *
   * It goes through the SAME `ensure` entry every other re-ensure uses — the
   * layer closes the old peer subscription first and subscribes once — rather
   * than inventing a second recovery route. Cursorless on purpose: the caller's
   * delivered cursor has just been REFUSED, so handing it back would ask the
   * peer to replay from exactly the position it said is outside its window.
   * The layer falls back to checkpoint mode, which rebuilds peer-side state
   * without events — the right mode when the cursor is the thing that is wrong.
   *
   * A failure here is logged and dropped: the delivery already succeeded, and
   * the caller can still `cherry_read` the history without this subscription.
   */
  #reEnsureInBackground(deviceId: string, sessionId: string): void {
    let layer: SessionSubscriptions
    try {
      layer = this.#deps.subs(deviceId)
    } catch (error) {
      // ONE bounded STRING (issue #161). This accessor's throw is LOCAL (no
      // record for the device, or the identity never loaded), but the arm is
      // converted with its sibling so the background re-ensure has ONE failure
      // shape and no branch can hand the console an unbounded object.
      console.warn(
        `[cherry-remote] could not re-ensure session ${sessionId} of ${deviceId}: ${failureText(error)}`,
      )
      return
    }
    void layer.ensure(sessionId).catch((error: unknown) => {
      // ONE bounded STRING (issue #161): `ensure` reaches the peer, so the
      // rejection message is the peer's JSON-RPC `error.message` verbatim (up
      // to the 512-char failure schema cap) or a transport message. The old
      // form passed the error OBJECT, so the console printed its stack plus
      // every own property unbounded.
      console.warn(
        `[cherry-remote] re-ensuring session ${sessionId} of ${deviceId} failed: ${failureText(error)}`,
      )
    })
  }

  /**
   * The session's current cache window start, or null when it is untracked.
   *
   * The subscriptions layer OWNS this boundary and now exposes it directly
   * (`windowStart(sessionId)`), so the tool reads it instead of rediscovering
   * it. It used to reconstruct the value from the outside by probing `read`
   * with candidate cursors, which was worse in every dimension: the probe
   * compared seqs as NUMBERS while the verdict compares them numerically too,
   * but it could not tell "below the window" apart from "wrong stream epoch",
   * and it scanned upward one seq at a time, so a session whose window start
   * was far above 0 walked the whole interval.
   *
   * The read-only accessor is the same adjudication `subscriptions.ts` records
   * for its own boundary (controller ruling in commit f2b852b): the layer is
   * the only thing that knows the window start, so it publishes it rather than
   * leaving callers to rediscover it.
   *
   * `streamEpoch` is reported from the LAYER's current epoch rather than from
   * the caller's stale cursor: the verdict is about what can be served NOW, and
   * echoing a foreign epoch back would name a stream this session never had.
   */
  #windowStart(subscriptions: SessionSubscriptions, sessionId: string): AgentCursor | null {
    return subscriptions.windowStart(sessionId) ?? null
  }
}

// ---------------------------------------------------------------------------
// Small shared readers
// ---------------------------------------------------------------------------

/**
 * The array at `value`, or an empty array when the peer sent something else —
 * plus HOW MANY entries were dropped as non-records (v0.1.3 review, P3-6a) and,
 * when `value` is not an array AT ALL, the shape it was instead (issue #46).
 *
 * The count is returned rather than logged here because this helper has no
 * idea which method it is projecting: the CALLER (`#aggregate`) owns the
 * method name and the page's terminality, so it is the only place that can
 * say "agent.sessions.list dropped 2" without guessing, and the only place
 * that can decide what a wholesale drop means.
 *
 * `notAnArray` is the same division of labour for a DIFFERENT fault: a missing
 * or wrong-typed `items` is a page the protocol does not allow (`pageOf` types
 * it `array(item)`, and a page with nothing to say says `items: []`), so it
 * must be refused rather than read as an empty page. It is reported, never
 * thrown here, for the same reason the count is: only the caller knows the
 * method and the params to name in the diagnosis.
 */
function arrayOf(value: unknown): {
  items: Array<Record<string, unknown>>
  dropped: number
  notAnArray?: string
} {
  if (!Array.isArray(value)) {
    return {
      items: [],
      dropped: 0,
      notAnArray: value === undefined ? 'missing' : value === null ? 'null' : typeof value,
    }
  }
  const items = value.filter(isRecord)
  return { items, dropped: value.length - items.length }
}

/**
 * One model row off the wire, projected for the picker (#426).
 *
 * A row without BOTH ids is dropped: `sessions.create` cannot name half a
 * model, so such a row is not a candidate — the same rule the create call
 * enforces. `name`/`providerName` are presentation only and stay optional.
 */
function projectModelOptions(items: readonly Record<string, unknown>[]): SubagentModelOption[] {
  const rows: SubagentModelOption[] = []
  for (const item of items) {
    const modelId = optionalString(item['modelId'])
    const providerId = optionalString(item['providerId'])
    // A row without both ids cannot be named in `sessions.create`, so it is not
    // a candidate — the same rule the create call enforces.
    if (modelId === undefined || providerId === undefined) continue
    const name = optionalString(item['name'])
    const providerName = optionalString(item['providerName'])
    rows.push({
      modelId,
      providerId,
      ...(name === undefined ? {} : { name }),
      ...(providerName === undefined ? {} : { providerName }),
    })
  }
  return rows
}

/**
 * One agent row off the wire as the settings page's dropdown row (#260).
 *
 * A row with no usable `agentId` is DROPPED rather than labelled: an id-less
 * agent can be neither selected nor saved, and inventing one would put a target
 * on the page that no save could ever honour. A row with an id but no `name` is
 * KEPT and reported nameless — the page falls back to the id, which is exactly
 * what an operator would have typed by hand.
 */
function projectTargetAgents(items: readonly Record<string, unknown>[]): SubagentTargetAgent[] {
  const rows: SubagentTargetAgent[] = []
  for (const item of items) {
    // `optionalString` already refuses the empty string, so `undefined` here
    // means "absent OR empty" — one rule, in one place.
    const agentId = optionalString(item['agentId'])
    if (agentId === undefined) continue
    const name = optionalString(item['name'])
    const emoji = optionalString(item['emoji'])
    rows.push({ agentId, ...(name === undefined ? {} : { name }), ...(emoji === undefined ? {} : { emoji }) })
  }
  return rows
}

/** The same projection for the workspace list — id plus label, nothing else. */
function projectTargetWorkspaces(items: readonly Record<string, unknown>[]): SubagentTargetWorkspace[] {
  const rows: SubagentTargetWorkspace[] = []
  for (const item of items) {
    const workspaceId = optionalString(item['workspaceId'])
    if (workspaceId === undefined) continue
    const name = optionalString(item['name'])
    rows.push({ workspaceId, ...(name === undefined ? {} : { name }) })
  }
  return rows
}

/** The caller's aggregate limit, defaulting to one page and capped at the max. */
function aggregateLimit(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return PAGE_ITEMS_FALLBACK
  return Math.min(Math.max(Math.floor(value), 1), MAX_AGGREGATE_LIMIT)
}

/** Parses the tool-facing cursor argument into the protocol's cursor shape. */
function readCursor(value: unknown): AgentCursor | undefined {
  if (!isRecord(value)) return undefined
  const { sessionId, streamEpoch, seq } = value
  if (typeof sessionId !== 'string' || typeof streamEpoch !== 'string' || typeof seq !== 'string') return undefined
  return { sessionId, streamEpoch, seq }
}

/** A cancellable-free sleep, used only to bound a waiter's judgement cadence. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * The caller's wait window in ms, defaulting to {@link DEFAULT_WAIT_TIMEOUT_MS}.
 *
 * The default is a DEFAULT, never a ceiling (spec §3.6): a caller may raise or
 * lower it freely, and the only floor is {@link MIN_WAIT_TIMEOUT_MS} — below
 * that a "wait" would be a snapshot read wearing a wait's name.
 */
function waitTimeout(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return DEFAULT_WAIT_TIMEOUT_MS
  return Math.max(MIN_WAIT_TIMEOUT_MS, Math.floor(value))
}

/**
 * The question TEXTS an interaction asks its answers to be keyed by.
 *
 * The protocol carries a question interaction's input as serialized JSON under
 * `input.text` (or an externalized `input.ref`), with the shape
 * `{questions: [{question, options, ...}]}`. A caller answering by question
 * text should not have to parse that itself, so the texts are surfaced.
 */
function questionKeysOf(input: unknown): string[] {
  const parsed = parseQuestionInput(input)
  if (parsed === undefined) return []
  return parsed
}

/**
 * Extracts the ordered question texts from an interaction input, if any.
 *
 * BEST-EFFORT BY DESIGN, and the `{ref}` branch is where that shows. The peer
 * externalizes an interaction input above 4 KiB into a `{ref}`, and resolving
 * one needs an `agent.content.read` round trip this pure parse has no way to
 * make. So a `{ref}` input yields `undefined` and the caller gets an EMPTY
 * question list.
 *
 * What that means for a caller is worth stating plainly: a question card whose
 * input was externalized is UNANSWERABLE through the tool face today, because
 * `cherry_respond`'s `response` form is keyed by question TEXT and there is no
 * text to key by. The card is still visible (`cherry_interactions` reports its
 * id, kind and summary) and a `decision` card is unaffected — its answer is the
 * `decision` field, not a per-question map. Resolving `{ref}` inputs through the
 * SAME externalized-content walk `cherry_read` uses is the deferred fix
 * (adjudicated: documented best-effort now, `content.read` resolution later),
 * and it is deferred rather than half-done because an unverified ref must never
 * be presented as an answer key.
 */
function parseQuestionInput(input: unknown): string[] | undefined {
  if (!isRecord(input)) return undefined
  let body: unknown
  if (typeof input['text'] === 'string') {
    try {
      body = JSON.parse(input['text'])
    } catch {
      return undefined
    }
  } else if (isRecord(input['ref'])) {
    // An externalized input is resolved through `agent.content.read` by the
    // tool that needs the answers; the question list is best-effort here.
    return undefined
  } else {
    body = input
  }
  if (!isRecord(body) || !Array.isArray(body['questions'])) return undefined
  return body['questions']
    .map((question) => (isRecord(question) ? optionalString(question['question']) : undefined))
    .filter((question): question is string => question !== undefined)
}

/**
 * The full stop-point TOKEN a message walk hands out (issue #26), or
 * `undefined` when the walk has no older history left to name.
 *
 * ONE helper, shared by BOTH message-walk faces (`#readOnce` and
 * `#readTerminalMessages` via {@link messageWalkVerdict}), because the marker
 * is now also the resume INPUT: two independently derived tokens would give the
 * two faces two dialects, and a caller that fed one into `cherry_read` would be
 * refused by a token the bridge itself had just printed.
 *
 * `returned < page.items.length` says the walk stopped INSIDE the window it
 * collected: messages it already holds were trimmed, so the page's own
 * `nextCursor` — which sits past ALL of them — would skip them on the way back.
 * A peer that OVERSHOT the requested page leaves items in the same position
 * ({@link CherryPage.pageOverflow}) and takes the same branch, for the same
 * reason. The token is then `after:<lastReturnedId>`, "strictly older than this
 * one". With no id to anchor (a peer item that carried none) NO token is
 * invented: a wrong anchor is worse than no anchor, and `truncated` still says
 * the walk was cut. Otherwise the whole collected window was consumed, and the
 * peer's page position is exactly where the unread history begins
 * (`cursor:<pos>`).
 *
 * BOTH arms name a remainder only when the PARSER would accept it
 * ({@link mangledRemainder}): empty, not equal to its own `.trim()` (which is
 * leading/trailing whitespace), or carrying a control character anywhere is
 * refused HERE exactly as `parseMessageResume` refuses it on replay. The
 * emitter must never mint what the parser refuses — a token this tool will not
 * take back is worse than none, because the refusal then surfaces at the RESUME
 * call instead of at the answer that produced it. This is the CONTENT
 * dimension; {@link withinResumeTokenCeiling} is the sibling LENGTH one. The
 * `after:` anchor is covered by the same rule, not just the `cursor:` position:
 * a message id is an `opaqueId` too, and padding is schema-valid, so a padded
 * id really can reach the anchor.
 *
 * EXPORTED FOR ITS OWN TESTS. The LENGTH guard on the `after:` arm cannot be
 * driven through a tool: an anchor is a message ID, and projecting that message
 * means asking the peer for `agent.parts.list` with it, whose `messageId` is an
 * `opaqueId` (256 characters). A peer item carrying an id above the token
 * ceiling therefore fails its parts walk and is never RETURNED, so no walk
 * reaches the point of naming it. The length guard on that arm is still
 * required — the emitter must never mint what the parser refuses, whatever the
 * peer's cap becomes — and this export is how a unit test pins it
 * (`tests/unit/resumeTokenEmit.test.ts`). The CONTENT guard on both arms IS
 * reachable, because `opaqueId` allows padding: `tests/integration/
 * toolsReadResume.test.ts` ⑭d/⑭e drive it through the tools.
 */
export function messageResumeToken(
  page: CherryPage<unknown>,
  returned: number,
  lastReturnedId: string | undefined,
): string | undefined {
  const anchor = nameableRemainder(optionalString(lastReturnedId))
  // TWO forms of "the walk stopped inside what it was given": it returned fewer
  // items than it collected, or the PEER overshot the requested page and items
  // were left in it ({@link CherryPage.pageOverflow}). Either way the page's own
  // position sits past messages this walk never returned, so only the anchor is
  // exact.
  if (returned < page.items.length || page.pageOverflow === true) {
    // The ANCHOR takes the content predicate only — NOT the v1 detector, and
    // that is not an oversight: `parseMessageResume`'s `after:` branch runs
    // `mangledRemainder` and nothing else, so an id-shaped `after:` remainder is
    // a token it ACCEPTS back. Applying the detector here would be the mirror
    // image of this issue — refusing to name a token the parser takes.
    return anchor === undefined ? undefined : withinResumeTokenCeiling(`${RESUME_ANCHOR_PREFIX}${anchor}`)
  }
  // A POSITION takes both: the content predicate, and the retired-format
  // detector its own parser applies before anything else (issue #85).
  const position = nameablePeerPosition(optionalString(page.nextCursor))
  return position === undefined ? undefined : withinResumeTokenCeiling(`${RESUME_CURSOR_PREFIX}${position}`)
}

/**
 * The CONTENT dimension of "a remainder this bridge may name", or `undefined`
 * when it must not name one.
 *
 * The parsers run `mangledRemainder` on every remainder they read, so one that
 * fails it is a remainder this tool would refuse on replay: naming it hands the
 * caller a stop point that can never be used, and the refusal then surfaces at
 * the RESUME call instead of at the answer that produced it (issues #70, #80).
 * What it rejects, exactly: empty, not equal to its own `.trim()` (leading/
 * trailing whitespace), or a control character ANYWHERE — an interior plain space
 * is legal and round-trips.
 *
 * This is the parser's own predicate, not a copy of it, so the two sides cannot
 * drift into two dialects. The sibling dimension is the LENGTH ceiling, judged
 * on the FINAL token ({@link withinResumeTokenCeiling}).
 */
function nameableRemainder(value: string | undefined): string | undefined {
  return value === undefined || mangledRemainder(value) ? undefined : value
}

/**
 * A remainder this bridge may name AS A PAGE POSITION: {@link nameableRemainder}
 * plus the one refusal that applies to positions and NOT to anchors.
 *
 * `looksLikeV1ListToken` exists because a v1 list token (0.1.6: base64url of
 * `{v,m,d,h,p}`) lives under `cursor:` and is indistinguishable from a peer
 * position, so both parsers NAME and refuse it rather than forwarding it to a
 * desktop that would silently serve its FIRST page. An emitter that wrapped such
 * a position would mint `cursor:<v1 shape>` and then have its own parser answer
 * "issued by an older plugin version" about a token this tool had just printed —
 * the same broken round trip as #76/#80, one detector further out (issue #85).
 *
 * The `after:` arm deliberately does NOT use this: `parseMessageResume`'s
 * `after:` branch never consults the detector, so an `after:` remainder of that
 * shape is a token it accepts.
 */
function nameablePeerPosition(value: string | undefined): string | undefined {
  const remainder = nameableRemainder(value)
  return remainder === undefined || looksLikeV1ListToken(remainder) ? undefined : remainder
}

/**
 * The token ceiling, enforced on the way OUT as well as in. A token this tool
 * refuses to replay is worse than no token at all: `truncated` already says the
 * walk was cut, and the remedy then follows the reason — a `'limit'` stop
 * answers to a wider `limit` only where the caller owns that ceiling — so a
 * stop point whose token would push past
 * {@link MAX_RESUME_TOKEN_CHARS} is simply not named. Measured on the FINAL
 * string, never on a reconstruction of its length, so a format change cannot
 * leave the guard behind. Exactly at the ceiling is accepted — it is a length
 * the parser takes back.
 */
function withinResumeTokenCeiling(token: string): string | undefined {
  return token.length <= MAX_RESUME_TOKEN_CHARS ? token : undefined
}

/**
 * The message-walk verdict, projected off an aggregate page.
 *
 * Extracted so the three non-`cherry_read` walkers ({@link
 * CherryToolEngine.#readTerminalMessages}) report truncation in EXACTLY the
 * shape `cherry_read` already does, from one place: a second, independently
 * worded projection is how the terminal face and the read face drift apart
 * again. `returned`/`lastReturnedId` describe how much of this page the caller
 * actually took, because the stop point depends on it
 * ({@link messageResumeToken}). Absent fields (rather than `false`/`undefined`
 * keys) keep a complete walk's result shape unchanged for existing callers.
 */
function messageWalkVerdict(
  page: CherryPage<unknown>,
  returned: number,
  lastReturnedId: string | undefined,
): CherryMessageWalkVerdict {
  if (!page.truncated) return {}
  const resumeToken = messageResumeToken(page, returned, lastReturnedId)
  return {
    messagesTruncated: true,
    ...(page.truncationReason === undefined ? {} : { messagesTruncationReason: page.truncationReason }),
    ...(resumeToken === undefined ? {} : { messagesResumeCursor: resumeToken }),
  }
}

/**
 * Whether a token REMAINDER is one this bridge could not have emitted (review
 * P2-1).
 *
 * Checking the prefix is not enough: `'cursor: 20'` (a token copied with a stray
 * space) and `'cursor:\n7'` carry a remainder no emission can produce. Passing
 * one on is the exact failure the prefix check exists to prevent — the real
 * desktop SILENTLY falls back to the newest page for a malformed cursor, so the
 * caller would receive the newest window as "continued history" — and an
 * `after:` remainder that can never match a message id turns into a misleading
 * "the message is probably gone" naming a phantom id. Blank, leading/trailing
 * whitespace and control characters are refused. INTERIOR characters are left
 * alone on purpose: the remainder is the peer's opaque token and this bridge does
 * not know its alphabet.
 */
function mangledRemainder(remainder: string): boolean {
  return remainder === '' || remainder !== remainder.trim() || /[\u0000-\u001f\u007f]/.test(remainder)
}

/**
 * Whether a request's rejection means the ANSWER's budget ran out (issue #21).
 *
 * Two classes, one meaning, from the two layers that wait:
 *
 *  - {@link RpcDeadlineExceededError} — the connection refused to wait longer
 *    for a reconnect, or refused the replay, because the deadline had passed.
 *    It is raised only in that case, so no extra test is needed.
 *  - {@link RequestTimeoutError} — the rpc layer's per-request timeout, but ONLY
 *    when that timeout was DERIVED from the deadline (`clampedByDeadline`). The
 *    same class is raised by the ordinary 60 s default on a walk whose deadline
 *    is farther away, and a peer that goes silent for a minute is not the
 *    caller's budget running out: converting that one would report `'deadline'`
 *    for a different failure, and the caller would stop looking for a peer that
 *    stopped answering. The flag exists instead of a clock comparison because a
 *    timer may fire a millisecond early — "the budget shortened my timeout" is a
 *    fact, "the deadline has passed by now" is a race.
 *
 * Everything else is a verdict about something else (the peer, the link, the
 * content) and keeps its own error.
 */
function deadlineExhaustion(error: unknown): boolean {
  if (error instanceof RpcDeadlineExceededError) return true
  return error instanceof RequestTimeoutError && error.clampedByDeadline
}

/**
 * The message id a projection uses, read from a raw `agent.messages.list` item.
 *
 * ONE reading, TWO users: `#projectMessage` prints it into the result and the
 * anchor scan compares against it, so a divergence would make this bridge emit
 * an `after:` token its own scan can never match (review P3-4). Coerced exactly
 * as the projection always has (`String(value)`), and `''` when the item carries
 * none — which can never equal a non-empty anchor, so such an item is simply
 * never the anchor.
 */
function messageIdOf(raw: Record<string, unknown>): string {
  const value = raw['messageId']
  return value === undefined || value === null ? '' : String(value)
}

/**
 * Parse a caller's `messagesResumeCursor` into a {@link MessageResume}, or
 * refuse it HERE (issue #26).
 *
 * The peer's cursor format is NEVER parsed or validated: the real desktop's is
 * an opaque keyset token (`<createdAt-ms>:<messageId>`), the loopback peer's is
 * a numeric offset, and a future desktop may change it. Every token this bridge
 * EMITS is therefore self-describing — it carries one of OUR two prefixes — and
 * every token it ACCEPTS must carry one of them too. That is the only property
 * that can be checked without knowing the peer's format, and it is the property
 * that matters: the real desktop SILENTLY falls back to the newest page for a
 * malformed cursor, so a foreign string forwarded to it would come back as the
 * newest page presented as "continued history". A refusal here costs no dial
 * and no page, and it names both accepted forms.
 *
 * `undefined`/`null` means "from the newest message", which is the ordinary
 * read. An empty remainder (`'cursor:'`, `'after:'`) is refused like any other
 * foreign token: an empty anchor could never match a message.
 *
 * EXPORTED FOR ITS OWN TESTS — specifically for the round-trip property, which
 * is the invariant this whole file is built around: every token the emitters
 * NAME must be one this function ACCEPTS. Pinning that with a probe table is
 * what turns "we mirrored every refusal" from a promise into a check
 * (`tests/unit/resumeTokenEmit.test.ts`, issue #85).
 */
export function parseMessageResume(value: unknown): MessageResume | undefined {
  if (value === undefined || value === null) return undefined
  const refuse = (): never => {
    throw new Error(
      'cherry_read: messagesResumeCursor must be a token this tool emitted ("cursor:<peer position>" or ' +
        `"after:<messageId>"), got ${JSON.stringify(value)}; omit the argument to read from the newest message.`,
    )
  }
  if (typeof value !== 'string') refuse()
  const token = value as string
  // Issue #74: the ceiling is judged on the WHOLE token, before either form's
  // prefix — so `cursor:` and `after:` get the same verdict, and no decoding,
  // scanning or dial happens for a string that cannot be one of ours. It is the
  // same bound the list face enforces ({@link MAX_RESUME_TOKEN_CHARS}).
  if (token.length > MAX_RESUME_TOKEN_CHARS) {
    throw new Error(
      `cherry_read: messagesResumeCursor is ${token.length} characters long, over the ` +
        `${MAX_RESUME_TOKEN_CHARS}-character ceiling for a resume token; omit the argument to read from the ` +
        'newest message.',
    )
  }
  if (token.startsWith(RESUME_CURSOR_PREFIX)) {
    const cursor = token.slice(RESUME_CURSOR_PREFIX.length)
    if (mangledRemainder(cursor)) refuse()
    // Issue #72, the RELEASED half: a v1 list token (0.1.6 — `cursor:` +
    // base64url of `{v,m,d,h,p}`) lives under this prefix and its payload is
    // colon-free base64url, so it arrives here as a perfectly ordinary
    // position and used to be forwarded to the desktop, which answers a
    // position it cannot parse by serving its FIRST page. The detector fires
    // only for a colon-free remainder that base64-decodes to a `{v:1,…}`
    // object: every real peer position is `<ms>:<id>` (has a colon) or a
    // numeric offset, so none can be mistaken for one.
    if (looksLikeV1ListToken(cursor)) {
      throw new Error(
        'cherry_read: messagesResumeCursor is a v1 LIST `resumeCursor` (issued by an older plugin version, ' +
          'before list tokens were compact): it resumes a list walk, not a message history, and it can no ' +
          'longer be verified. Omit the argument to read from the newest message, or pass the token this ' +
          'tool returned.',
      )
    }
    return { kind: 'cursor', cursor }
  }
  if (token.startsWith(RESUME_ANCHOR_PREFIX)) {
    const messageId = token.slice(RESUME_ANCHOR_PREFIX.length)
    if (mangledRemainder(messageId)) refuse()
    return { kind: 'anchor', messageId }
  }
  if (token.startsWith(LIST_RESUME_PREFIX)) {
    // Issue #72, the other direction: a token another list tool minted. The
    // two faces are told apart by PREFIX, never by scanning a position for our
    // own marker — `cursor:list:20` above is still a message cursor. (The branch
    // above is the one exception, and it is not about the peer's format: it
    // DECODES our own retired v1 list token, whose payload happens to be
    // indistinguishable from a position.) Forwarding a list token would hand
    // the desktop a position it cannot parse, and it answers that by serving
    // its FIRST page as if it were the continuation.
    throw new Error(
      'cherry_read: messagesResumeCursor is a LIST `resumeCursor` (`list:…`) — it resumes a list walk ' +
        '(cherry_agents / cherry_workspaces / cherry_sessions / cherry_interactions), not a message history. ' +
        'Omit the argument to read from the newest message, or pass the token this tool returned.',
    )
  }
  return refuse()
}

/**
 * The LIST face's stop point (issue #65): a self-describing token that the SAME
 * tool accepts back, bound to the query that produced it.
 *
 * The message face wraps the peer position in `cursor:` / `after:` and is done,
 * because a message walk is scoped by its session. A list walk is scoped by
 * (method, device, filters), and the peer position is opaque: a position from
 * another query is a perfectly valid number that reads the WRONG slice with no
 * error anywhere. So this token carries a fingerprint of the binding and a
 * mismatched replay is refused HERE — before any RPC.
 *
 * Wire format (issue #70):
 * `list:v2:<tool>:<device12>:<filters8>:<checksum8>:<peer position>` — the
 * position verbatim and LAST. It replaced a base64 JSON blob (`{v,m,d,h,p}`)
 * that was ~2.3x longer and had no integrity check: measured over 20,000 random
 * single-character corruptions, 28.7% of the old tokens were ACCEPTED with a
 * different position, because the position is the one field a structural check
 * cannot validate. The compact form plus the checksum makes that class empty.
 *
 * The prefix is `list:` and NOT `cursor:` (issue #72): the message face already
 * owns `cursor:` / `after:`, and while the two faces shared a prefix a list
 * token was a legal `messagesResumeCursor` payload — it was forwarded to the
 * desktop, which answers an unparseable position by serving its FIRST page, so
 * "continue from here" silently re-read the newest page. Two faces, two
 * prefixes: the refusal is a PREFIX check on either side, never an inspection
 * of the peer's position (a position that merely starts with `list:` still
 * travels verbatim inside its own `cursor:` token).
 */
const LIST_RESUME_PREFIX = 'list:'

/**
 * The token's format marker (issue #70). It is a FIELD, not part of the prefix,
 * so a token from the PREVIOUS format is recognised and refused by name
 * ({@link looksLikeV1ListToken}) instead of getting the generic shape error: a
 * resume token outlives a plugin upgrade (the caller is holding it), and "start
 * the walk over" is actionable where "not a token this tool emitted" invites
 * one more attempt with the same string.
 *
 * A format NEWER than this one has no detector and falls through to the
 * generic refusal, which is the honest verdict: this release cannot know that a
 * future format is a resume token at all.
 */
const LIST_TOKEN_VERSION = 'v2'

/**
 * One character per list tool, replacing the full method name (19 characters of
 * a 225-character token). Every method a list tool can issue MUST appear here:
 * {@link encodeListResumeCursor} throws on an unknown one rather than emit a
 * token the matching parser could never accept.
 */
const LIST_TOOL_CODES: Readonly<Record<string, string>> = {
  'agent.agents.list': 'a',
  'agent.workspaces.list': 'w',
  'agent.models.list': 'm',
  'agent.sessions.list': 's',
  'agent.interactions.list': 'i',
  'agent.tasks.list': 't',
  'agent.tasks.runs.list': 'r',
}

/** The inverse of {@link LIST_TOOL_CODES}, for {@link parseListResumeCursor}. */
const LIST_CODE_METHODS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(LIST_TOOL_CODES).map(([method, code]) => [code, method]),
)

/**
 * The fields after the version marker, BEFORE the peer position: tool code,
 * device digest, filter fingerprint and checksum. The position is the rest of
 * the token — it is peer-supplied and may contain the delimiter itself (the
 * desktop's session cursor is `entity:<orderKey>:<uuid>`), so the split stops
 * at a fixed count and never consumes it.
 */
const LIST_TOKEN_FIELDS = 4

/** The `cursor` parameter every list tool shares (issues #65 and #70). */
const LIST_CURSOR_PARAMETER = {
  type: 'string',
  description:
    'A `resumeCursor` a previous TRUNCATED answer of this tool returned: replay it with the SAME ' +
    'device and filters to continue from that stop point (`limit` then bounds this answer). A token ' +
    'from another tool, device or filter set is refused locally, and so is a token this account ' +
    `cannot have received intact (the token carries a checksum; ${MAX_RESUME_TOKEN_CHARS} characters ` +
    'is the ceiling).',
} as const

/** What a list token is valid for. `params` are the CALLER's filters, not the wire page params. */
interface ListResumeBinding {
  method: string
  deviceId: string
  params: Record<string, unknown>
}

/** Canonical, key-sorted rendering of the caller's filters (undefined keys dropped). */
function listParamsFingerprint(params: Record<string, unknown>): string {
  const entries = Object.keys(params)
    .sort()
    .filter((key) => params[key] !== undefined)
    .map((key) => [key, params[key]] as const)
  return createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 8)
}

/**
 * The device half of the binding, as a digest rather than the id itself: a
 * `deviceId` is a 36-character UUID, and the token only ever has to answer "was
 * this issued for the device I just resolved?", never "which device was it?".
 * 12 hex characters (48 bits) make an accidental collision between two paired
 * desktops a non-event, where the old field was a third of the token.
 */
function listDeviceFingerprint(deviceId: string): string {
  return createHash('sha256').update(deviceId).digest('hex').slice(0, 12)
}

/**
 * The token's integrity check (issue #70). It covers the peer position, which
 * is the ONE field no structural check can validate: a substitution there used
 * to decode as a perfectly well-formed token and was forwarded, and the desktop
 * silently falls back to its FIRST page for a position it cannot parse — so the
 * caller's "continue from here" came back as the newest page presented as older
 * history. 8 hex characters (32 bits) turn every single-character corruption
 * into a local refusal; the token is not a security boundary, so a MAC would
 * only make it longer.
 */
function listTokenChecksum(body: string, peerPosition: string): string {
  return createHash('sha256')
    .update(`${body}\u0000${peerPosition}`)
    .digest('hex')
    .slice(0, 8)
}

function encodeListResumeCursor(binding: ListResumeBinding, peerPosition: string): string {
  const code = LIST_TOOL_CODES[binding.method]
  if (code === undefined) throw new Error(`${binding.method}: no list resume token code`)
  const body = `${LIST_TOKEN_VERSION}:${code}:${listDeviceFingerprint(binding.deviceId)}:${listParamsFingerprint(
    binding.params,
  )}`
  return `${LIST_RESUME_PREFIX}${body}:${listTokenChecksum(body, peerPosition)}:${peerPosition}`
}

/**
 * Whether a `cursor:` remainder is a token from the base64-JSON era (issue #65,
 * `v: 1`). Only used to explain a refusal: the payload is never replayed.
 */
function looksLikeV1ListToken(raw: string): boolean {
  if (raw === '' || raw.includes(':')) return false
  try {
    const decoded: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
    return typeof decoded === 'object' && decoded !== null && (decoded as Record<string, unknown>)['v'] === 1
  } catch {
    return false
  }
}

/**
 * Decode a list token, refusing anything that is not one this tool emitted for
 * THIS binding. The refusal names the dimension that differs (tool / device /
 * filters) and never echoes the peer position, which is peer-supplied data.
 *
 * An `after:` token is refused by the prefix check: list walks have no anchor
 * form (they never trim a page, so a peer position always exists for a stop the
 * peer reported).
 */
function parseListResumeCursor(value: unknown, binding: ListResumeBinding): string {
  const refuse = (why: string): never => {
    throw new Error(
      `cursor ${why}; omit \`cursor\` to read from the start, or replay the token with the same tool, ` +
        'device and filters.',
    )
  }
  if (typeof value !== 'string') refuse('must be a `list:` token this tool emitted')
  const token = value as string
  // Length first: the bound is about CALLER INPUT and must not depend on which
  // face the string appears to belong to.
  if (token.length > MAX_RESUME_TOKEN_CHARS) {
    throw new Error(
      `cursor is ${token.length} characters long, over the ${MAX_RESUME_TOKEN_CHARS}-character ceiling for a ` +
        'resume token; omit `cursor` to read from the start.',
    )
  }
  if (token.startsWith(RESUME_CURSOR_PREFIX)) {
    // Issue #72. Two faces, two prefixes: a token starting with `cursor:` was
    // minted by `cherry_read`'s message face, and replaying it here would ask a
    // LIST method for a slice at an offset taken from a MESSAGE history — a
    // perfectly valid number that reads the wrong rows with no error anywhere.
    // Until #70 the list face shared this prefix, so an old token is named
    // FIRST: "start the walk over" is the only thing that works there, and it
    // is not what this branch's other verdict says.
    if (looksLikeV1ListToken(token.slice(RESUME_CURSOR_PREFIX.length))) {
      throw new Error(
        'cursor was issued by an older plugin version (a v1 list token, from before list tokens were ' +
          'compact and checksummed), so it can no longer be verified; start this walk over with `cursor` omitted.',
      )
    }
    refuse(
      'is a MESSAGE-face token (`cursor:<peer position>`, i.e. a `messagesResumeCursor`), which a list walk ' +
        'never issues — a list token starts with `list:`',
    )
  }
  if (!token.startsWith(LIST_RESUME_PREFIX)) {
    refuse('must be a `list:` token this tool emitted')
  }
  const raw = token.slice(LIST_RESUME_PREFIX.length)
  if (!raw.startsWith(`${LIST_TOKEN_VERSION}:`)) {
    if (looksLikeV1ListToken(raw)) {
      // A v1 token cannot be replayed at ALL: the format changed, so "the same
      // tool, device and filters" would fail again. The generic tail would
      // therefore tell the caller to do something that can never work — the one
      // thing this version marker exists to avoid.
      throw new Error(
        'cursor was issued by an older plugin version (a v1 token, from before list tokens were compact ' +
          'and checksummed), so it can no longer be verified; start this walk over with `cursor` omitted.',
      )
    }
    refuse('is not a token this tool emitted')
  }
  let rest = raw.slice(LIST_TOKEN_VERSION.length + 1)
  const fields: string[] = []
  for (let index = 0; index < LIST_TOKEN_FIELDS; index += 1) {
    const separator = rest.indexOf(':')
    if (separator < 0) refuse('is not a token this tool emitted')
    fields.push(rest.slice(0, separator))
    rest = rest.slice(separator + 1)
  }
  // What is left is the peer position, verbatim — colons and all.
  const [code, device, filters, checksum] = fields as [string, string, string, string]
  const peerPosition = rest
  const body = `${LIST_TOKEN_VERSION}:${code}:${device}:${filters}`
  // The checksum is judged BEFORE the binding: a corrupted token is not a
  // statement about the caller's filters, and reporting it as one would send
  // the caller looking for a filter they never changed.
  if (checksum !== listTokenChecksum(body, peerPosition)) {
    refuse('is not a token this tool emitted (its checksum does not match, so it was altered in transit)')
  }
  if (LIST_CODE_METHODS[code] !== binding.method) refuse('was issued for a different tool')
  if (device !== listDeviceFingerprint(binding.deviceId)) refuse('was issued for a different device')
  if (filters !== listParamsFingerprint(binding.params)) refuse('was issued for a different filter set')
  if (mangledRemainder(peerPosition)) refuse('is not a token this tool emitted')
  return peerPosition
}

/**
 * The assistant text a terminal aggregate reports: the awaited RUN's assistant
 * message text parts, joined.
 *
 * `{ref}` parts are already resolved by {@link CherryToolEngine}'s
 * `#projectMessage` (the externalized content walk), so this only has to
 * concatenate what the read produced.
 *
 * The scope is what makes this correct on a REUSED session: the peer appends a
 * fresh assistant message per run and `messages.list` serves the cumulative
 * history, so summing every assistant message would re-deliver run N-1's reply
 * as run N's output. `terminalMessageId` — the message the awaited execution's
 * terminal named — is the exact cut, and it is matched BY ID, so the array's
 * order is irrelevant to it.
 *
 * ## The fallback anchors the NEWEST assistant message
 *
 * The array is NEWEST-FIRST. The peer's `listSessionMessages` "walks
 * newest-first; an absent cursor returns the most recent page, each
 * `nextCursor` walks one page older", so `messages[0]` is the most recent
 * message in the session — which is why the fallback starts at index 0 and
 * takes the first assistant message it meets.
 *
 * It used to anchor the array's TAIL, on the assumption that the protocol
 * appended per run in read order. It does not: the tail is the OLDEST assistant
 * message in the whole history, and the field defect was a 2026-10 run whose
 * fallback text came from a July message. Anchoring the newest end is the exact
 * inverse mistake — the right one, because the run this answer is about is the
 * most recent thing the session produced.
 *
 * ## An empty string is a real answer
 *
 * On the TIMEOUT path the run is still in flight and has usually committed
 * nothing to the history face: its assistant message exists as a pending row
 * whose `parts` are empty, while the streamed tokens ride the EVENT channel as
 * `part.append`. So the newest assistant message is the run's own, and it can
 * legitimately have no text — `''` then says exactly that, where an older
 * message's text would say "this is your run's output" about a run that has
 * produced none. The partial content is in the event stream, not here.
 *
 * ## The scope is bounded, and that is flagged
 *
 * The walk this reads was bounded by the caller
 * (`TERMINAL_AGGREGATE_MESSAGES` / `AGGREGATE_BYTES`), so on a long
 * session the text is assembled from the newest window only. When even that
 * window was cut, the result carries the walk verdict
 * ({@link CherryMessageWalkVerdict}) and `terminalMessageId` may fall outside
 * it — both leave the text partial or stale, and neither may be presented as a
 * complete answer.
 */
function aggregateAssistantText(messages: CherryReadMessage[], terminalMessageId?: string): string {
  const scoped =
    terminalMessageId === undefined
      ? newestAssistantMessage(messages)
      : messages.filter((message) => message.messageId === terminalMessageId)
  const chunks: string[] = []
  for (const message of scoped) {
    if (message.role !== 'assistant') continue
    for (const part of message.parts) {
      if (part.kind !== 'text') continue
      if (part.content === '') continue
      chunks.push(part.content)
    }
  }
  return chunks.join('')
}

/**
 * The session's NEWEST assistant message, as a one-element list (or empty).
 *
 * Index 0 is the newest: the peer serves the history newest-first (see
 * {@link aggregateAssistantText}). Named for the direction it reads rather than
 * for its position, because conflating the two is exactly the defect this
 * replaced.
 */
function newestAssistantMessage(messages: CherryReadMessage[]): CherryReadMessage[] {
  for (let index = 0; index < messages.length; index += 1) {
    const message = messages[index]
    if (message !== undefined && message.role === 'assistant') return [message]
  }
  return []
}
