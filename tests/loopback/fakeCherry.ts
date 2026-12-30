import type { AddressInfo } from 'node:net'
import { createHash, randomInt, randomUUID } from 'node:crypto'
import { WebSocket, WebSocketServer } from 'ws'
import type { ComponentLogger, Logger } from '@libp2p/interface'
import {
  acceptSecureChannel,
  createDeviceIdentity,
  deviceIdentityId,
  RemoteSocketStream,
} from '@cherrystudio/remote-transport'
import type { SecureChannel } from '@cherrystudio/remote-transport'
import { connectionMethods, isUploadChunk, pairingMethods, remoteLimits } from '@cherrystudio/remote-protocol'
import type { UploadChunk } from '@cherrystudio/remote-protocol'
import { agentAuthorizationSchema, agentMethods } from '@cherrystudio/remote-protocol/agent'
import { configurationMethods } from '@cherrystudio/remote-protocol/configuration'
import type { AgentCheckpointPage, AgentCursor } from '@cherrystudio/remote-protocol/agent'
import { toRemoteSocket } from '../../src/rpc/wsAdapter.js'

/**
 * A protocol-level failure injected by a test, shaped exactly like the
 * `remoteFailure` payload the real desktop returns inside JSON-RPC `error.data`.
 */
export interface FakeFailure {
  reason: string
  message: string
  retryAfterMs?: number
  /** Structured refusal payload (`data.details`), e.g. the byte budget's. */
  details?: Record<string, unknown>
}

/** One staged upload (#306). */
interface FakeUpload {
  readonly uploadId: string
  readonly filename: string
  readonly mediaType: string
  readonly byteLength: number
  readonly bytes: Buffer
  readonly writerEpoch: string
  offset: number
  state: 'receiving' | 'ready' | 'failed'
  sha256?: string
  failureCode?: string
}

/** Configuration of the `connection.hello` reply (limits/heartbeat face). */
export interface FakeHelloOptions {
  /** Echoed heartbeatMs; the client pings on this cadence (default 20_000). */
  heartbeatMs?: number
  /** Omit the heartbeatMs key entirely to exercise the client's fallback. */
  omitHeartbeatMs?: boolean
  /** Echoed `limits` record (client reads pageItems/subscriptions/inFlightRequests). */
  limits?: Record<string, number>
  /** Omit the limits key entirely to exercise the client's fallback. */
  omitLimits?: boolean
  /**
   * Extra protocol-support fields merged into the reply beside `protocolVersion`.
   *
   * This is the FORWARD-COMPATIBILITY knob: a 2.1.5+ desktop advertises
   * `agentUploadsVersion` / `agentUploadChecksum` / `agentAttachmentSelections`
   * (and adds five `agentUpload*` entries to `limits`) that this client knows
   * nothing about. The peer's own support schema is a loose object, so those
   * fields arrive unannounced — the client must take what it knows and ignore
   * the rest, which is what the regression test pins.
   */
  capabilities?: Record<string, unknown>
}

/**
 * Configuration of the `connection.endpoints` reply (issue #143).
 *
 * The real handler (`RemoteConnection.ts`) is gated on AUTHENTICATION and on the
 * `agent` capability, and its snapshot comes from
 * `RemoteAccessService.getConnectionEndpoints`: the desktop's own identity plus
 * one `{host, port, security: 'ws'}` per current interface address. The laptop's
 * list is bounded upstream (`getRemoteEndpoint` slices to 32), and it can FAIL
 * even on a peer that advertises the capability — the API gateway must be
 * running and bound to `0.0.0.0` — which is why the client treats the whole
 * call as best-effort.
 */
export interface FakeEndpointsOptions {
  /** Endpoints the peer advertises (default: none, i.e. an empty answer). */
  endpoints?: Array<{ host: string; port: number; security?: 'ws' | 'wss' }>
  /**
   * The `relay` half of the answer (issue #438). Undefined OMITS the key — the
   * pre-2.2.7 shape every older test relies on; `null` is the real desktop's
   * "listener not ready" value, which must not erase a stored relay.
   */
  relay?: { origin: string; targetId: string } | null
  /**
   * Override the `desktopIdentity` in the answer (default: this peer's own).
   * A different value models the one thing the client must never act on — an
   * answer that does not name the desktop it is pinned to.
   */
  desktopIdentity?: string
  /**
   * A RAW answer that replaces the constructed one, built from the peer's own
   * identity so a test can keep the PIN correct while breaking the body.
   *
   * The typed `endpoints` knob can only express the shapes the desktop actually
   * sends; this one models the frames a client must survive without failing the
   * handshake — `endpoints` that is not an array, a missing or non-string
   * `desktopIdentity`, a non-object reply (issue #143 review).
   */
  answer?: (desktopIdentity: string) => unknown
  /** Every `connection.endpoints` fails with this protocol failure. */
  failure?: FakeFailure
  /**
   * Accept the call but never answer it — the client's bounded wait. The real
   * peer's handler awaits `getRemoteEndpoint()`, which can sit behind a
   * gateway transition; a client that waited unbounded would hold the whole
   * handshake on it.
   *
   * NOTE for later cases: the pending handler never settles, so this fake's
   * `inFlight`/`maxInFlight` stay elevated for the rest of its life — unlike
   * `dropPings` (which returns and drops the reply) or `loseNextReply` (the
   * handler runs, the reply is lost). Do not wait on `inFlight === 0` with it.
   */
  hang?: boolean
}

/**
 * Config surface of the fake desktop. Deliberately wide: Tasks 6/7/8/9/13
 * extend this harness (pairing, subscriptions, agent methods, rate-limit
 * semantics) rather than rewrite it, so every injection knob is optional and
 * independently combinable.
 */
export interface FakeCherryOptions {
  /** Desktop static identity; a fresh key is generated when omitted. */
  identity?: Uint8Array
  /** Versions offered in the Noise-prelude negotiation (default [1]). */
  protocolVersions?: number[]
  hello?: FakeHelloOptions
  /**
   * Hold each upload ack this long before sending it (#306). Lets a test
   * observe the client's chunk WINDOW: with immediate acks the in-flight count
   * is always 1, whatever the client's window is.
   */
  uploadAckDelayMs?: number
  /** Answer `agent.attachments.present` with `{accepted: false}` (#306). */
  presentAccepted?: boolean
  /**
   * The `connection.endpoints` face (issue #143), modelled on the desktop's
   * `RemoteConnection.ts` handler + `RemoteAccessService.getConnectionEndpoints`:
   * authenticated state and the `agent` capability are required, the answer is
   * `{desktopIdentity, endpoints}`, and every endpoint is `security: 'ws'` in
   * practice (the snapshot's own `'ws' as const`).
   */
  endpoints?: FakeEndpointsOptions
  /** Token lifetime handed out by authenticate/refresh (default 600_000). */
  tokenTtlMs?: number
  /**
   * The desktop's clock, offset from this process's (ms; positive = the desktop
   * is ahead). Applied to `connection.ping.serverTime` and to `#issueToken()`'s
   * `expiresAt`, so a client that schedules refresh from its OWN clock lands
   * late (or early) while one that learns the offset from the pong stays right.
   */
  serverClockOffsetMs?: number
  /** Every `connection.authenticate` fails with this protocol failure. */
  authenticateFailure?: FakeFailure
  /**
   * Every `connection.authenticate` carrying an `accessToken` is refused with
   * `TOKEN_EXPIRED` / `'Device token expired'`, while a tokenless one succeeds
   * — the desktop's `tokens.validate` (RemoteConnection.ts:87) rejecting a
   * stored token it does not hold, on a path that still issues a fresh one.
   * The pinned params schema types the token as an opaque id (a non-empty
   * string), so a PRESENT token is never the empty string the desktop's
   * `if (accessToken)` would skip: presence and truthiness cannot diverge at
   * this face. Added for #186: the client's stale-token retry needs the FIRST
   * attempt to fail and the SECOND to succeed, which a static
   * `authenticateFailure` cannot express.
   */
  staleAccessToken?: boolean
  /** Every `connection.refresh` fails with this protocol failure. */
  refreshFailure?: FakeFailure
  /**
   * Every `connection.hello` fails with this protocol failure. Added for
   * #155a: the protocol-version log line interpolates the peer's own
   * hello-failure text, and the fake's built-in INVALID_CONNECTION_STATE
   * strings are fixed-short. A `message` above the 512-char
   * `remoteFailureSchema.message` cap makes the client discard `data`, so the
   * reason is unreadable and the failure takes the transient arm instead.
   */
  helloFailure?: FakeFailure
  /** Accept pings but never answer them (silence-timeout exercises). */
  dropPings?: boolean
  /**
   * Interface the ws server binds (default 127.0.0.1). Set '::1' to exercise
   * the IPv6 candidate path, which needs a bare-or-bracketed IPv6 authority.
   */
  bindHost?: string
  /**
   * Delay before an accepted socket BEGINS its Noise handshake. The socket is
   * already counted (`socketCount`) while this runs, so a test can close a
   * connection at a point that is genuinely "mid-handshake" instead of guessing
   * a sleep long enough on a cold process and short enough on a warm one.
   */
  handshakeDelayMs?: number
  /** Artificial per-request delay; requests stay counted as in-flight while waiting. */
  requestDelayMs?: number
  /**
   * Server-side rate cap per second, modelling the ≤2.1.6 desktop: exceeding it
   * closes the whole session with 1011 (NOT a per-request rejection). Desktop
   * 2.1.7 answers a single `RATE_LIMITED` failure instead — issue #104 adds
   * that mode next to this one.
   */
  rateLimitPerSecond?: number
  /**
   * How an over-budget request is answered.
   *
   * `'close'` (default) models desktop <=2.1.6: the socket dies with 1011.
   * `'refuse'` models >=2.1.7 (PR #21687): ONE structured `RATE_LIMITED`
   * failure carrying `retryAfterMs`, and the session stays open. Issue #104.
   */
  rateLimitMode?: 'close' | 'refuse'
  /** `retryAfterMs` on a `'refuse'` answer (default 50). */
  rateLimitRetryAfterMs?: number
  /** The sliding window the cap is judged over (default 1,000 ms). */
  rateLimitWindowMs?: number
  /** Restrict the cap to these methods (default: every method). */
  rateLimitMethods?: readonly string[]
  /**
   * Terminal state `pairing.get` settles on. `undefined` (default) keeps
   * answering `pending` forever, which is what a real invitation does until the
   * user acts or the invitation expires.
   */
  pairingDecision?: 'approved' | 'rejected' | 'expired'
  /** Number of `pairing.get` calls answered `pending` before the decision. */
  pairingGetPendingPolls?: number
  /**
   * Every `pairing.claim` fails with this protocol failure (same `FakeFailure`
   * shape as `authenticateFailure` / `refreshFailure`). Added for ⑯b: only an
   * injected failure can make the peer's `error.message` long, and a message
   * above the nested failure-data schema's cap makes the client discard
   * `data` — the documented degradation path into the `unreachable` verdict.
   */
  pairingClaimFailure?: FakeFailure
  /**
   * Overrides the `expiresAt` the approved `pairing.get` branch reports. Default
   * is a well-formed ISO timestamp; a test injects a malformed one to exercise
   * the receipt-validation path.
   */
  pairingApprovedExpiresAt?: string
  /**
   * Capability domains the approved `pairing.get` branch grants (default
   * ['agent']). An empty array models a desktop that approved nothing usable.
   */
  approvedGrants?: readonly string[]
  /**
   * Device ids `connection.authenticate` will accept (unset = every id, the
   * pre-#191 behaviour). When set, an id outside the list is refused
   * `UNAUTHENTICATED` / `'Device has no approved capabilities'` — the desktop's
   * lookup, which runs BEFORE the token gate (`RemoteConnection.ts:85-90`).
   *
   * OPT-IN because every existing fixture INVENTS a device id; an unset knob
   * leaves every path byte-identical. The desktop looks the approval up by
   * `(deviceId, channel.remoteIdentity)`; only the id half is modelled here.
   * Applies to `connection.authenticate` alone: the pairing door's device id
   * comes from the approval itself, so it cannot be unapproved.
   */
  approvedDeviceIds?: readonly string[]
  /**
   * The `configuration.*` faces (issue #201). The desktop exports the operator's
   * provider configuration as ONE JSON document per connection
   * (`RemoteConnection.ts:131-161`); the fake exports a fixed document, with the
   * three dimensions a test moves named here.
   */
  configurationExport?: FakeConfigurationExportOptions
  /** Agent face (Task 7): journal replay/checkpoint/subscription-limit knobs. */
  agent?: FakeAgentOptions
}

/**
 * Injection surface of the `configuration.*` faces. Every knob defaults to the
 * REAL peer's behaviour, so a test only states the dimension it is moving.
 */
export interface FakeConfigurationExportOptions {
  /**
   * The bytes the fake exports (default {@link DEFAULT_CONFIGURATION_EXPORT}).
   * The desktop's document is the operator's provider list; the fake has no
   * providers, and a test needs bytes it can hash.
   */
  payload?: string
  /**
   * Ceiling a prepared export must fit under. Defaults to, and is CLAMPED TO,
   * `remoteLimits.globalCheckpointBytes` (32 MiB) — the desktop's ceiling is not
   * configurable, so this knob can only make the fake STRICTER. Lower it to
   * drive the desktop's RESOURCE_EXHAUSTED arm without building 32 MiB of bytes.
   */
  limitBytes?: number
  /**
   * How long a prepared export stays readable (default
   * `remoteLimits.checkpointMs`, 300 s). `0` expires it on the next call, with
   * no sleep.
   */
  ttlMs?: number
}

/**
 * Injection surface of the agent face. Every knob defaults to the REAL peer's
 * behaviour (see `_research/cherry-studio/src/main/services/remoteAccess/
 * agentSubscriptions.ts` + `agentJournal.ts`), so a test only states the one
 * dimension it is moving.
 */
/** One scheduled task, as `agent.tasks.list` / `agent.tasks.get` serve it (#381). */
export interface FakeTaskRecord {
  taskId: string
  agentId: string
  name: string
  status: 'active' | 'paused' | 'completed' | 'missed'
  trigger: Record<string, unknown>
  nextRunAt: string | null
  createdAt: string
  updatedAt: string
  /** Detail-only fields: `agent.tasks.get` returns them, `list` does not. */
  prompt?: Record<string, unknown>
  timeoutMinutes?: number
  workspace?: Record<string, unknown>
  reuse?: Record<string, unknown>
}

/** One run of a scheduled task, as `agent.tasks.runs.*` serve it (#381). */
export interface FakeTaskRunRecord {
  runId: string
  taskId: string
  createdAt: string
  scheduledAt: string
  summary: string | null
  resultLocation: Record<string, unknown>
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
  startedAt: string | null
  finishedAt?: string | null
  cancelRequested?: boolean
  outcome?: 'executed' | 'skipped' | 'unknown'
  failure?: Record<string, unknown>
}

export interface FakeAgentOptions {
  /**
   * Peer subscription cap enforced by `agent.sessions.subscribe` (default
   * `remoteLimits.subscriptions` = 8). The N+1-th concurrent subscription is
   * answered `RESOURCE_EXHAUSTED` — the peer-side dimension Task 7⑨ anchors.
   */
  subscriptionLimit?: number
  /** Scheduled tasks served by `agent.tasks.*` (#381). */
  tasks?: FakeTaskRecord[]
  /** Models served by `agent.models.list` (#421). */
  models?: FakeModelRecord[]
  /** Run history served by `agent.tasks.runs.*` (#381). */
  taskRuns?: FakeTaskRunRecord[]
  /**
   * Answer every `agent.tasks.*` with JSON-RPC `-32601` / `Method not found` and
   * NO `data`, like a desktop older than 2.2.1 whose handler table has no such
   * method — that absence is what the real server emits (#381, #383).
   */
  withoutTaskMethods?: boolean
  /**
   * Answer just these `agent.tasks.*` methods with `-32601` (no `data`), like a
   * desktop whose handler table registered only part of the face. Added with
   * Cherry Studio 2.2.12's per-method latch (#469).
   */
  missingTaskMethods?: string[]
  /**
   * Make `agent.sessions.create` refuse the 2.2.5 `model` with
   * `MODEL_UNAVAILABLE` (#421) when it names this provider/model pair.
   */
  refuseModel?: { modelId: string; providerId: string }
  /**
   * Answer every `agent.models.list` with JSON-RPC `-32601` / `Method not
   * found` and NO `data`, like a desktop older than 2.2.5 whose handler table
   * has no such method (#421).
   */
  withoutModelMethods?: boolean
  /**
   * Prepared-lease window in ms (default `remoteLimits.checkpointMs` = 300_000).
   * Test ⑧/⑩ inject a small value so an expired lease needs no real wait.
   */
  checkpointMs?: number
  /**
   * Epoch of the session journal. A requested cursor whose `streamEpoch`
   * differs is refused with a `checkpoint` descriptor ("epoch changed").
   */
  streamEpoch?: string
  /**
   * Highest seq the journal watermark has reached. A replay request beyond it
   * is refused with a `checkpoint` descriptor ("cursor ahead of watermark").
   */
  watermark?: number
  /**
   * Rewrites the replay descriptor the fake is about to return (spec §6.3).
   * Lets a test hand the client a descriptor that disagrees with the requested
   * cursor or with the session — a peer bug the client must refuse BEFORE
   * `agent.subscriptions.activate`.
   */
  overrideReplayDescriptor?: (descriptor: {
    fromCursor: AgentCursor
    highWatermark: AgentCursor
  }) => { fromCursor: AgentCursor; highWatermark: AgentCursor }
  /**
   * Oldest seq still retained by the replay window. A requested cursor older
   * than `firstRetainedSeq - 1` is refused with a `checkpoint` descriptor
   * ("replay window evicted") — the §6 「replay 超预算 → checkpoint 回退」 face
   * that Task 7⑪ injects explicitly.
   */
  firstRetainedSeq?: number
  /**
   * Milliseconds to delay every `agent.checkpoints.read` reply. Lets a test
   * drive a pagination pass past the prepared lease without racing.
   */
  checkpointReadDelayMs?: number
  /**
   * Number of leading `agent.checkpoints.read` calls the delay applies to
   * (default: all of them). Set 1 so only the FIRST chain overruns its lease
   * and the recovery retry can converge.
   */
  checkpointReadDelayCalls?: number
  /**
   * Force `agent.checkpoints.read`/`activate` to answer this failure ONCE
   * (the injection consumes itself). Test ⑩'s explicit CHECKPOINT_EXPIRED-on-
   * activate anchor, independent of the natural lease-expiry path.
   */
  failNextCheckpointCall?: FakeFailure
  /**
   * When true, an injected `CHECKPOINT_EXPIRED` does NOT free the peer-side
   * subscription. Models a peer that reports the expiry without resetting its
   * own bookkeeping, so a client that fails to close the dead prepared
   * subscription before re-subscribing collides with CONFLICT.
   */
  keepSubscriptionOnInjectedExpiry?: boolean
  /**
   * PERSISTENT `CHECKPOINT_EXPIRED` injection: EVERY checkpoint face expires
   * forever, so the submission can never converge. Unlike
   * `failNextCheckpointCall` this does not consume itself — it is the anchor
   * for "the client's retry budget is finite", where a layer without a real
   * shared budget would loop forever.
   */
  alwaysExpireCheckpoints?: boolean
  /**
   * Force `agent.sessions.subscribe` to answer with a checkpoint descriptor
   * regardless of the requested cursor — the "no usable replay" face used to
   * enter the recovery chain deterministically.
   */
  forceCheckpointMode?: boolean
  /**
   * Read-face fixtures (Task 8): the agent/workspace/session/message/part
   * records the read RPCs serve. Absent means "no records registered", which is
   * the honest state of a desktop that has none.
   */
  agents?: FakeAgentRecord[]
  workspaces?: FakeWorkspaceRecord[]
  /**
   * Whether the peer's workspace CATALOG advertises a system workspace (#263).
   *
   * Defaults to `true`, which is what this fake has always answered and what
   * every existing case assumes. `false` models a desktop whose catalog says it
   * has none — the protocol is explicit that "old catalogs do not imply system
   * support", so a client that offers the choice anyway stores a configuration
   * that cannot work.
   */
  systemWorkspace?: boolean
  /**
   * Refuse `agent.sessions.create` when it asks for the SYSTEM workspace (#263).
   *
   * Defaults to `false` (accept, as this fake always has). `true` is the peer
   * behaviour the catalog's `systemWorkspace: false` predicts, and it is the
   * failure this fake could not previously express: the configuration saves, the
   * assembly reports ready, and only the first real delegation dies.
   */
  refuseSystemWorkspace?: boolean
  /**
   * Sessions the read face serves. Task 9's create face PUSHES into this array
   * (the peer's `createSessionTx` really does add a row), so a test can assert
   * the two-step read-back of a session it just created.
   */
  sessions?: FakeSessionRecord[]
  /**
   * Messages every registered session serves, in the peer's own order:
   * NEWEST-FIRST (`agent.messages.list` walks from the most recent page).
   * `parts` decide the two-level read. Task 9's `terminalMessage` is PREPENDED
   * here by an accepted run — the run's message is the newest one, as it is on
   * the real peer.
   */
  messages?: FakeMessageRecord[]
  /** `agent.messages.list` first-page `userTurnCount` (absent when unset). */
  userTurnCount?: number
  /**
   * `agent.messages.list` `userTurnCount` attached to LATER pages only (a peer
   * violating the "first page only" convention, #469 review).
   */
  userTurnCountLate?: number
  /** Bytes served by `agent.avatars.read`, keyed by digest (absent digest → NOT_FOUND). */
  avatars?: Record<string, { mediaType: 'image/webp' | 'image/png'; bytes: Uint8Array }>
  /**
   * Page size the read faces use when a request omits `limit` (the real peer's
   * `DEFAULT_PAGE` is 20). Every reply is clamped to `remoteLimits.pageItems`
   * regardless, exactly like the real `pageOf`.
   */
  defaultPageSize?: number
  /**
   * A ceiling the read faces impose on EVERY page on top of the requested
   * limit — a peer that pages smaller than the protocol cap. Models the
   * three-pages-of-50 case without violating the protocol's 100-item cap.
   */
  maxPageSize?: number
  /**
   * Page plan for ONE method: served INSTEAD of its normal computed page, one
   * plan entry per call, in order, then normal serving resumes. An entry may
   * be a literal page or a function of the request params.
   *
   * Models a peer whose pagination is more than a numeric offset — the desktop
   * session list walks a PINNED section before the entity section. Failure
   * injections still win: `failNext`/`failAlways` throw first.
   */
  scriptedPages?: Record<
    string,
    Array<Record<string, unknown> | ((params: Record<string, unknown>) => Record<string, unknown>)>
  >
  /**
   * The same ceiling, for `agent.messages.list` ONLY.
   *
   * A message-history page size is worth pinning on its own because the MESSAGE
   * walk's limit is what terminal/timeout/idle answers are bounded by (issue
   * #3): a test that narrows every read face at once cannot tell whether the
   * client asked for 20 messages or for everything (the peer clamps a page
   * before the client's own ceiling is ever visible on the wire). The two
   * combine — the effective page is the smaller of the two.
   */
  maxMessagePageSize?: number
  /**
   * PEER FAULT injection: answer with an EMPTY `items` array plus this dangling
   * `nextCursor`, forever. Models a broken peer whose pagination never makes
   * progress — a walk bounded only by item count would spin here indefinitely.
   */
  emptyPagesWithDanglingCursor?: string
  /**
   * PEER FAULT injection: serve the FIRST page normally, then repeat it forever
   * with this unchanged `nextCursor`. Models a peer whose cursor never advances
   * — the same no-progress class as an empty page, but reached through
   * non-empty pages, so the two guards are independently observable.
   */
  stuckCursor?: string
  /**
   * One-shot failures for the read faces, keyed by method name. Each entry is
   * consumed by the first call it matches (the §6 REVISION_EXPIRED injection).
   */
  failNext?: Record<string, FakeFailure>
  /**
   * PERSISTENT failures for the read faces, keyed by method name: every call
   * answers this failure. The "never converges" anchor for the single-retry
   * rule.
   */
  failAlways?: Record<string, FakeFailure>
  /**
   * REFUSE `partsMode` even while advertising the capability (issue #105).
   *
   * A peer whose hello advertises paged summaries but whose message face does
   * not accept them is a PROTOCOL fault, not a generation the client should
   * paper over: the client may not silently retry without `partsMode`, because
   * that would hide a broken capability bit for the life of the connection.
   * The refusal is hand-written in `listMessages` (`INVALID_ARGUMENT`); the
   * pinned schema cannot produce it — see the `parseParams` deviation note.
   */
  refusePartsMode?: boolean
  /**
   * PERMANENT per-item byte refusal: every page of `agent.messages.list` whose
   * JSON exceeds {@link FakeCherryOptions.itemBudgetBytes} (bytes estimated as
   * the serialized page's length) answers `RESOURCE_EXHAUSTED` with
   * `details: { kind: 'ITEM_TOO_LARGE', itemBytes, budgetBytes, retryable:
   * false }` — the desktop's `PAGE_ITEM_BYTES` shape (62,279 server-side).
   * Undefined means no budget, which is every desktop through 2.1.7.
   */
  itemBudgetBytes?: number

  // --- Interactive command face (Task 9) -----------------------------------

  /**
   * `agent.interactions.list` fixture: the FULL set the peer holds, exactly as
   * the real `interactionsOf` merges live journal items with persisted rows
   * (pending/approved/denied/expired all present). The peer never filters by
   * status — filtering is CLIENT-side — so a fixture carrying answered items is
   * the honest shape a settled session serves.
   */
  interactions?: FakeInteractionRecord[]
  /**
   * The execution the peer considers ACTIVE for the session
   * (`activeExecutionId`). `agent.executions.cancel` validates
   * `expectedExecutionId` against it, mirroring the real `abortAndDrain`
   * precondition.
   */
  activeExecutionId?: string
  /**
   * The `agent.messages.send` outcome. `'applied'` (default) admits a run;
   * `'busy'` answers the rejected receipt "Session is busy";
   * `'target-unavailable'` answers the §6 TARGET_UNAVAILABLE rejected receipt;
   * `'resource-exhausted'` answers a rejected RECEIPT carrying
   * `reason: 'RESOURCE_EXHAUSTED'` — the RECEIPT-ledger dimension of the §6
   * RESOURCE_EXHAUSTED row (Task 13⑥), where the peer refuses the command while
   * the SESSION stays healthy. Distinct from the subscription dimension Task 7⑨
   * anchors on `agent.sessions.subscribe`.
   *
   * `'accepted'` answers the schema-legal QUEUED receipt: the peer has admitted
   * the command but its run has not started yet, so an `executionId` is still
   * present and the lifecycle follows on the event stream. It is neither
   * `applied` nor a refusal — a client that treats it as terminal under an
   * implicit `wait: true` hands back a non-terminal answer.
   *
   * `'interrupted'` answers the receipt whose OUTCOME IS UNDETERMINED (#250):
   * the command was cut off before the peer could say whether its run started.
   * A run MAY therefore be alive, so the fake drives one and names it in the
   * receipt — the shape a client must cancel rather than walk away from.
   */
  sendOutcome?: 'applied' | 'accepted' | 'busy' | 'target-unavailable' | 'resource-exhausted' | 'interrupted'
  /**
   * The classification an `'interrupted'` receipt carries, when the peer sent
   * one (the contract suite's `commandReceiptSchema` case uses
   * `RESOURCE_EXHAUSTED` / "Receipt ledger is full"). Omitted by default: an
   * interrupted receipt is schema-legal WITHOUT `error`, and the client must
   * still say something useful.
   */
  sendInterruptedError?: { reason: string; message: string }
  /**
   * Enforce the `expectedIdleRevision` admission gate on `agent.messages.send`
   * (DEFAULT `true`, matching the real `agentHandlers.ts`).
   *
   * With the gate on, an idle session whose peer-side `idleRevision` differs
   * from the caller's `expectedIdleRevision` answers the rejected receipt
   * CONFLICT "Session is not idle at the expected revision"; a session with a
   * run in flight answers CONFLICT "Session is busy" instead (the busy check
   * precedes the revision check, as it does on the peer).
   *
   * Set `false` only for a fixture about a DIFFERENT face of the send command
   * (the receipt shape, the target routing failure) that deliberately does not
   * want to model admission.
   */
  sendEnforcesIdleRevision?: boolean
  /**
   * OMIT the `executionId` from an accepted `agent.messages.send` receipt while
   * the run still proceeds normally on the event stream.
   *
   * Models the peer that admits a command without naming the run it started.
   * The receipt schema makes `executionId` optional, so this is legal wire
   * shapes — and it is exactly the case a waiter must survive: it has no id to
   * attribute `execution.updated` events to, so it has to ADOPT the first run
   * that appears after its own baseline instead of parking until the timeout.
   */
  omitSendExecutionId?: boolean
  /**
   * OMIT the `messageId` from `execution.updated` events.
   *
   * Models a peer that reports a run's lifecycle without naming the message it
   * pertains to. The protocol makes `messageId` optional on the event
   * (`agentJournal.ts` / `executionSchema`), so this is a legal wire shape —
   * and the one a waiter has to survive: with no message name, a terminal
   * aggregate cannot cut the session history BY ID, so it must fall back to an
   * anchor of its own (the NEWEST assistant message; see
   * `aggregateAssistantText` in `src/tools.ts`). Without this knob every fake
   * terminal names a message, and a fallback anchor would be exercised only
   * through code paths that in fact never run.
   *
   * NOTE: once these events omit `messageId`, the fake's own filtered views
   * (`executionUpdates[].messageId`) report `undefined` for every update —
   * the omission is faithful, not cosmetic.
   */
  omitExecutionMessageId?: boolean
  /**
   * The `error` a FAILED run's terminal `execution.updated` carries.
   *
   * Omitted means the long-standing `{reason: 'INTERNAL', message: 'Run
   * failed'}` every existing fixture already sees, so an unset knob leaves the
   * wire byte-identical. Set it to model the peer's own classification — the
   * `reason` is a closed 16-value enum on the schema (`agent.d.ts`, beside
   * `execution.updated`), and it is the only thing a delegation can report
   * about a failure that is not a raw payload.
   */
  executionError?: { reason: string; message: string; details?: Record<string, unknown> }
  /** Same injection for `agent.executions.cancel` (Task 9⑮ covers both verbs). */
  cancelOutcome?: 'applied' | 'target-unavailable'
  /**
   * Delay before an accepted run reaches its terminal `execution.updated`
   * notification. Omitted means the terminal event lands promptly (the
   * waiter's happy path); a value above the caller's `timeoutMs` is what makes
   * the timeout face deterministic.
   */
  runDelayMs?: number
  /**
   * The peer's un-acked delivery window, in bytes (default
   * `remoteLimits.unackedBytes` = 262144). The real desktop keeps this budget
   * per subscription: it delivers `agent.events` until the bytes sent since the
   * last `agent.subscriptions.ack` reach the window, then HOLDS everything —
   * including a run's terminal — until an ack arrives.
   *
   * Modelled from the protocol's own `remoteLimits` (issue #212). The default
   * reproduces the shipped constant, so a test that streams less than 256 KiB
   * behaves exactly as before; override it to exercise the window cheaply.
   */
  unackedBytes?: number
  /**
   * Terminal status the accepted run settles on (default `completed`). Set
   * `'interrupted'` for Task 9⑭ — the transition the CURRENT real server does
   * not produce but whose schema is already pinned (Task 13 asserts that
   * difference). The injected fixture carries `messageId` + the persisted
   * result fields so it satisfies `executionSchema`'s terminal superRefine;
   * without those the schema layer would reject it first and the test would be
   * meaningless.
   */
  runTerminalStatus?: 'completed' | 'failed' | 'cancelled' | 'interrupted'
  /**
   * Assistant message a completed run appends to `agent.messages.list` (and
   * whose parts `agent.parts.list` then serves). This is the text the
   * terminal aggregate must return.
   */
  terminalMessage?: FakeMessageRecord
  /**
   * The pending interaction a run pushes as `interaction.updated` (spec §3.6's
   * soft terminal). When set, the soft-terminal scenario is driven entirely by
   * the peer: send → `interaction.updated` → the tool returns early.
   */
  pushInteractionOnRun?: FakeInteractionRecord
  /**
   * Keep a run parked on a FRESH interaction after each answer, `count` times.
   *
   * `pushInteractionOnRun` pushes exactly one card and the run settles once it is
   * answered, so "a child that asks nine times" is not expressible with it. Each
   * new card gets `record.interactionId` suffixed with its 1-based ordinal and
   * shares the run's execution. After `count` cards the run behaves normally
   * (resumes on the next answer).
   */
  interactionSpamOnRun?: { count: number; record: FakeInteractionRecord }
  /** Delay before `pushInteractionOnRun` lands (default 0). */
  pushInteractionDelayMs?: number
  /**
   * Message id a run adopts for its terminal `execution.updated`. Defaults to
   * `terminalMessage.messageId` when one is configured, else `msg-1`.
   */
  runMessageId?: string
}

/** One interaction as `agent.interactions.list`/`agent.interactions.get` serve it. */
export interface FakeInteractionRecord {
  interactionId: string
  /** The interaction revision, a numeric string (`/^(0|[1-9][0-9]*)$/`). */
  revision: string
  executionId: string
  toolCallId: string
  status: 'pending' | 'approved' | 'denied' | 'expired'
  summary: string
  /** Defaults to `decision` (the peer omits `kind` for non-question cards). */
  kind?: 'question' | 'decision'
  /** Defaults to a digest derived from the interaction id (64 lowercase hex). */
  inputDigest?: string
  /**
   * The interaction's FULL input. For `kind: 'question'` this is the
   * `questionInputSchema` object (`{questions: [{question, options, ...}]}`)
   * the peer parses to validate a full-answer set. Defaults to a single
   * question keyed by `summary`.
   */
  input?: Record<string, unknown>
  /**
   * The tool that raised the card (#439). The desktop stamps it on both the
   * summary and the detail from v2.2.8 / protocol 0.13.0.
   */
  toolName?: string
  /**
   * Whether the card carries a FORM (#439). Served beside `summary` on the
   * summary shape, which is the whole point: a caller learns a form exists
   * without fetching the detail.
   */
  hasForm?: boolean
  /**
   * The interaction's `interactionFormSchema` object (#439), served on the
   * DETAIL (`interactionSchema`). Shapes the fake validates a `submit`
   * against, so the refusal texts are the peer's own.
   */
  form?: Record<string, unknown>
}

/** One execution as the peer's `execution.updated` events report it. */
export interface FakeExecutionRecord {
  executionId: string
  status: 'running' | 'awaiting-approval' | 'finalizing' | 'completed' | 'cancelled' | 'failed' | 'interrupted'
  messageId?: string
  commandId?: string
}

/** One entry in the peer's idempotency ledger (the real `remoteCommandService`). */
export interface FakeCommandRecord {
  commandId: string
  method: string
  /** Digest of the admitted body; a DIFFERENT body under the same id conflicts. */
  identityDigest: string
  receipt: Record<string, unknown>
}

/** The wire shape `interactions.list` serves for one interaction. */
export type FakeInteractionView = Record<string, unknown>

/**
 * One agent as `agent.agents.list` serves it. `model` mirrors the protocol's
 * nullable model summary, so a fixture can pin the null case too.
 */
/** One selectable model, as `agent.models.list` reports it (#421). */
export interface FakeModelRecord {
  modelId: string
  providerId: string
  name: string
  providerName?: string
  /** When set, the model is only served to this agent. */
  agentId?: string
}

export interface FakeAgentRecord {
  agentId: string
  name: string
  emoji?: string
  model?: { modelId: string; providerId: string; name: string } | null
  /** The 2.2.12 avatar descriptor, passed through by `agent.agents.list`. */
  avatar?: { mediaType: 'image/webp' | 'image/png'; lightDigest: string; darkDigest?: string }
}

/** One registered workspace as `agent.workspaces.list` serves it. */
export interface FakeWorkspaceRecord {
  workspaceId: string
  name: string
}

/**
 * One session as `agent.sessions.list`/`agent.sessions.get` serve it. The
 * `historyRevision` is the read baseline's first hop; `workspaceKind` defaults
 * to `registered` because a system-workspace session must say so explicitly.
 */
export interface FakeSessionRecord {
  sessionId: string
  agentId: string
  workspaceId: string
  workspaceKind?: 'registered' | 'system'
  title: string
  historyRevision: string
  updatedAt?: string
  activeExecutionId?: string
  /** The scheduled task this session is linked to (list filter, 2.2.12). */
  taskId?: string
}

/**
 * One message as `agent.messages.list` serves it, with the parts
 * `agent.parts.list` then serves under its `messageRevision`.
 *
 * A part's `content` is either inline `{text}` or a `{ref}` — the large-text
 * externalization the real peer applies above 4096 UTF-16 units. A `ref` part
 * is only resolvable through `agent.content.read`, and that read verifies the
 * whole content's sha256 (not the slice's), exactly like `sliceContent`.
 */
export interface FakeMessageRecord {
  messageId: string
  revision: string
  role: 'system' | 'user' | 'assistant'
  status: 'success' | 'error' | 'pending' | 'paused'
  /**
   * The wire `failure` object a real desktop attaches to `status: 'error'`
   * messages (protocol 0.7.0 `messageSchema.failure`). Passed through VERBATIM
   * so a test can drive both the projection and its omissions.
   */
  failure?: Record<string, unknown>
  parts: FakePartRecord[]
}

/** One part fixture; `text` is the FULL text a `{ref}` part resolves to. */
export interface FakePartRecord {
  kind: 'text' | 'reasoning' | 'tool-input' | 'tool-output' | 'file' | 'data'
  text: string
  /** Force the `{ref}` externalized form regardless of length. */
  external?: boolean
  state?: 'completed' | 'streaming' | 'failed'
  toolName?: string
  toolCallId?: string
  /**
   * A `file` part's `name`, or a `data` part's `name` LABEL (the data KIND —
   * `'file'` for an attachment, `'data-compaction-anchor'` for a task event;
   * default `'data'`). Never an attachment's filename: on a legacy attachment
   * the filename lives inside the JSON metadata text.
   */
  name?: string
  /**
   * The media type a `file` part advertises on its ref (default
   * `application/octet-stream`). On a `data` part it asks for the legacy
   * ATTACHMENT face instead, and becomes the `mediaType` inside the metadata
   * record. Ignored by the other kinds.
   */
  mediaType?: string
  /**
   * The attachment FILENAME a legacy `data` part reports in its metadata
   * record. Omitted (or `null`) means the peer has none — it serializes an
   * explicit `"filename":null`.
   */
  filename?: string | null
  /**
   * A `data` part's metadata record, SERIALIZED AS JSON into `content.text` —
   * the live shape (`{kind:'data', name:'file', content:{text:'{"mediaType":…,
   * "filename":…}'}}`). Setting it switches the `data` arm to the JSON-text
   * form VERBATIM, extra keys included, so a fixture can pin the lossless
   * content rule. `name` defaults to `'file'` (the attachment label).
   */
  dataRecord?: Record<string, unknown>
}

/** One event appended to a fake journal; `seq`/`streamEpoch` are assigned on append. */
export interface FakeAgentEvent {
  kind: string
  payload: unknown
}

/**
 * Peer-observed subscription state, mirroring the real `Subscription` record
 * (`phase` especially: the peer sets `reset` on close, which is what makes a
 * same-session re-subscribe legal).
 */
export interface FakeSubscriptionRecord {
  subscriptionId: string
  sessionId: string
  phase: 'prepared' | 'active' | 'reset'
  cursorSeq: number
  lastAck: number
  /**
   * The DELIVERED-but-un-acked ledger: one entry per `agent.events` element the
   * peer actually put on the wire, carrying that element's own JSON byte cost.
   *
   * The real desktop stops delivering once this sum reaches
   * `remoteLimits.unackedBytes` (256 KiB) and resumes on
   * `agent.subscriptions.ack` — the flow control issue #212 was found through.
   * Pruning at ack time is what makes the window slide; a held batch is
   * re-delivered by {@link FakeCherry} when the ack arrives.
   */
  delivered: Array<{ seq: number; bytes: number }>
}

/** One `agent.sessions.subscribe` request as the peer received it. */
export interface FakeSubscribeCall {
  sessionId: string
  cursor: AgentCursor | undefined
  /** The outcome the peer replied with. */
  mode: 'replay' | 'checkpoint' | 'error'
  reason?: string
  subscriptionId?: string
}

interface IssuedToken {
  token: string
  at: number
  expiresAt: number
}

/** One `connection.authenticate` as the peer handled it (issue #186). */
export interface AuthenticateAttempt {
  /** The `deviceId` the client named. */
  deviceId: unknown
  /**
   * The stored token this attempt carried, or `undefined` when it sent none.
   * The client's stale-token retry is the token getting DROPPED here.
   */
  accessToken: string | undefined
}

interface LiveConnection {
  socket: WebSocket
  channel: SecureChannel
  controller: AbortController
  /** Set once `connection.hello` confirmed the prelude offer, like the peer's. */
  hello: boolean
  /**
   * Set once this socket reaches the desktop's authenticated state — either
   * `connection.authenticate` ISSUED a token, or `pairing.get` returned
   * `approved` (the desktop authenticates from that branch too; issue #183).
   * The real desktop's `requireCapability` reads `this.authentication`, so every
   * capability-gated face (`connection.endpoints`) is unreachable before it —
   * and both faces that ESTABLISH it refuse to run twice.
   */
  authenticated: boolean
  /**
   * The capability domains the pairing approved for this socket, SNAPSHOTTED
   * from {@link FakeCherryOptions.approvedGrants} at the SAME door that set
   * {@link authenticated} (the desktop's `authentication` object carries the
   * authorization, so session and grants are one write there too). `undefined`
   * before authentication; a `readonly string[]` after it.
   *
   * EMPTY is representable here but NOT a reachable desktop session: the
   * protocol's authorization schema is `grants: min(1).max(2)`, so a device
   * approved for nothing is refused at the DOOR (`UNAUTHENTICATED` / 'Device has
   * no approved capabilities', RemoteConnection.ts:87-88) and never
   * authenticates. `approvedGrants: []` therefore models a contradictory peer
   * (the shape `pairing.test.ts` ④c makes the CLIENT refuse), not a live one.
   *
   * Snapshot rather than live read, so a test that mutates the fake's options
   * cannot change the grants of a socket that already authenticated (the
   * desktop re-reads the gateway instead and answers GRANT_REVOKED; the fake
   * does not model revocation, so a stable snapshot is the honest shape).
   *
   * A socket that somehow authenticated without this field is judged UNGRANTED
   * for `agent` — see the `?? []` in `#requireAgent`, the fail-closed direction.
   */
  grants?: readonly string[]
  /**
   * The ONE configuration export this socket prepared, mirroring the desktop's
   * per-connection `this.exported` (`RemoteConnection.ts:137`): a second
   * `prepare` REPLACES it, and `read` answers NOT_FOUND for an id that is not
   * the stored one.
   */
  exported?: { exportId: string; bytes: Buffer; expiresAt: number }
  /**
   * Arrival timestamps for THIS socket, which is the window the rate cap is
   * judged over. The real desktop's cap is per-connection: a second client
   * dialing in has its own budget and cannot be starved by a noisy first one.
   */
  arrivals: number[]
}

/**
 * A socket the peer has ACCEPTED but whose Noise handshake has not completed —
 * the window `handshakeDelayMs` holds open. It is not a {@link LiveConnection}
 * (there is no channel yet), so unless it is tracked separately a
 * `dropConnections()` cannot reach it, and the held handshake would complete
 * against a socket the test already walked away from.
 */
interface PendingHandshake {
  socket: WebSocket
  controller: AbortController
}

const noop = (): void => {}
const DEFAULT_PROTOCOL_VERSIONS = [1]
const JSON_RPC_ERROR_CODE = 1000
/** The invitation lifetime the real desktop uses (protocol `invitationMs`). */
const INVITATION_MS = 120_000
const CLAIM_ID = 'claim-1'
/** The real peer's `INLINE_TEXT_LIMIT`: above it, part text travels as a `{ref}`. */
const INLINE_TEXT_LIMIT = 4096
/** The document `configuration.export.prepare` hands out when none is injected. */
const DEFAULT_CONFIGURATION_EXPORT = '{"providers":[],"version":1}'
/** The protocol's per-slice ceiling for `agent.content.read` (`contentBytes`). */
const CONTENT_READ_MAX_BYTES = 24 * 1024

/** The real peer's content digest: lowercase hex sha256 over the whole content. */
function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Deterministic JSON with sorted keys — the digest input for the fake's
 * idempotency ledger, so a replay of the SAME body hashes identically while a
 * reordered-but-equal object does not spuriously conflict.
 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null'
  if (Array.isArray(value)) return `[${value.map((entry) => stableStringify(entry)).join(',')}]`
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
  return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${stableStringify(entry)}`).join(',')}}`
}

/** A callable libp2p logger: noise/inbound streams invoke it as `log('msg')`. */
function makeLogger(name: string): Logger {
  const log = (() => {}) as unknown as Logger
  log.error = noop
  log.trace = noop
  log.enabled = false
  log.newScope = (scope: string) => makeLogger(`${name}:${scope}`)
  return log
}

const componentLogger: ComponentLogger = { forComponent: (name: string) => makeLogger(name) }

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Inbound params schemas come from the real protocol package so the fake
 * rejects malformed requests exactly like the real desktop face. The agent
 * face (Task 7) is validated against `agentMethods`, and the `configuration.*`
 * face (issue #201) against `configurationMethods` — without the latter the
 * fake ACCEPTED what the desktop refuses: `maxBytes` past its 24,576 cap,
 * `offset: '-1'` (a digit-string `decimal`), a numeric `offset`, and non-empty
 * `prepare` params.
 */
const methodSchemas = {
  ...connectionMethods(agentAuthorizationSchema),
  ...pairingMethods(agentAuthorizationSchema),
  ...agentMethods,
  ...configurationMethods,
} as unknown as Record<
  string,
  { params: { safeParse: (input: unknown) => { success: boolean } } }
>

/**
 * Where the strictness comes from, which matters for issue #105.
 *
 * DEVIATION FROM THE PIN, disclosed here: the pinned 0.7.0 schema ACCEPTS
 * `partsMode: 'paged'` (desktop 2.1.8 serves summaries), so the code below
 * STRIPS the key before `safeParse` and the schema never judges it. The
 * pre-2.1.8 strictness (a 0.5.0-era STRICT params object refusing the field)
 * is NOT modelled at the schema seam — it is modelled behaviourally by the
 * `refusePartsMode` arm in `listMessages` (`INVALID_ARGUMENT`, hand-written:
 * the pinned schema cannot produce that refusal) and, on the client side, by
 * the capability gate that never sends the field to a non-advertising peer.
 */
function parseParams(method: string, params: unknown): Record<string, unknown> | undefined {
  const schema = methodSchemas[method]
  if (method === 'agent.messages.list' && params !== null && typeof params === 'object') {
    const bag = params as Record<string, unknown>
    if (bag['partsMode'] !== undefined) {
      const summaryParams: Record<string, unknown> = { ...bag }
      delete summaryParams['partsMode']
      // The SUMMARY arm's params are the same fields minus the optional key; a
      // request that is malformed without it is malformed with it too.
      if (schema !== undefined && !schema.params.safeParse(summaryParams).success) return undefined
      return bag
    }
  }
  if (schema === undefined || schema.params.safeParse(params).success) {
    return params as Record<string, unknown>
  }
  return undefined
}

/** Internal control-flow channel: a handler-thrown protocol failure. */
class FakeRpcError extends Error {
  constructor(readonly failure: FakeFailure) {
    super(failure.message)
  }
}

/**
 * The refusal a peer gives a method it NEVER REGISTERED: JSON-RPC `-32601`,
 * with no `data` at all.
 *
 * A separate channel from {@link FakeRpcError} because the absence of
 * `data.reason` is the whole point. A desktop older than 2.2.1 has no
 * `agent.tasks.*` handler, so its `json-rpc-2.0` server answers
 * `createMethodNotFoundResponse` — `{code: -32601, message: 'Method not
 * found'}` — and a client that only looks for a structured `reason` sees
 * nothing (#381).
 */
class FakeMethodNotFoundError extends Error {
  constructor(method: string) {
    super(`Method not found: ${method}`)
  }
}

/**
 * A loopback stand-in for the Cherry Studio desktop: a real `ws` server whose
 * connections are upgraded with `acceptSecureChannel` (real Noise XX, real
 * prelude negotiation) and then serve a minimal hello/authenticate/refresh/ping
 * JSON-RPC face.
 *
 * The read loop dispatches frames CONCURRENTLY: a slow handler must never
 * block the next frame, or the fake could not observe the client's true
 * in-flight concurrency.
 */
export class FakeCherry {
  readonly #options: FakeCherryOptions
  readonly #identity: Promise<Uint8Array>
  #server: WebSocketServer | undefined
  #live: LiveConnection[] = []
  /**
   * Accepted sockets still inside their handshake, where `dropConnections()`
   * and `stop()` can find them (see {@link PendingHandshake}).
   */
  #pending: PendingHandshake[] = []

  // Runtime-mutable injection state (tests flip these mid-flight).
  #refreshFailure: FakeFailure | undefined
  #authenticateFailure: FakeFailure | undefined
  /** Mirrors `FakeCherryOptions.staleAccessToken` (read at authenticate time). */
  #staleAccessToken: boolean
  /** Mirrors `FakeCherryOptions.approvedDeviceIds`; `undefined` accepts any id. */
  #approvedDeviceIds: readonly string[] | undefined
  /** Mirrors `FakeCherryOptions.helloFailure` (read at hello time). */
  #helloFailure: FakeFailure | undefined
  /** Mirrors `FakeCherryOptions.pairingClaimFailure` (read at claim time). */
  #pairingClaimFailure: FakeFailure | undefined
  #dropPings: boolean
  #requestDelayMs: number | undefined
  /** Per-METHOD reply delays, layered over {@link #requestDelayMs}. */
  #methodDelayMs = new Map<string, number>()

  // Observation surface.
  #socketCount = 0
  #connectionCount = 0
  #socketCloseTimes: number[] = []
  #requestCount = 0
  #requestTimestamps: number[] = []
  #methodCounts = new Map<string, number>()
  #inFlight = 0
  #maxInFlight = 0
  #lastHelloProtocolVersions: number[] | undefined
  #lastHelloReply: Record<string, unknown> | undefined
  /**
   * `agentMessageSummariesVersion` this peer advertises in hello (issue #105),
   * mutable through `advertiseMessageSummaries` so a reconnect can FLIP it — the
   * one way to model a desktop upgraded between two handshakes.
   */
  #messageSummaries: number | undefined
  /** Every message row `agent.messages.list` actually served, in arrival order. */
  #servedMessageRows: Array<Record<string, unknown>> = []
  #helloEchoMatchesOffer = false
  #offeredVersionsAtHello: readonly number[] = []
  #tokenIssues: IssuedToken[] = []
  #authenticateAttempts: AuthenticateAttempt[] = []
  #refreshCalls: number[] = []

  // Pairing face observation (Task 6).
  #claimPeerIdentity: string | undefined
  #verificationCode: string | undefined
  #expiresAt: string | undefined
  #approvedDeviceId: string | undefined
  #issuedAccessToken: string | undefined
  #approvedTokenExpiresAt: string | undefined
  #getStates: string[] = []
  #lastClaim: Record<string, unknown> | undefined

  // Agent face observation (Task 7).
  /** Journal events per session, seq assigned from the session watermark. */
  #journals = new Map<string, Array<{ seq: number; kind: string; payload: unknown }>>()
  #journalEpoch: string
  #watermark: number
  #subscriptions = new Map<string, FakeSubscriptionRecord>()
  /**
   * `agent.events` batches the peer HELD because the subscription's un-acked
   * window was full. Released oldest-first on the next ack for that
   * subscription, dropped with the subscription itself (issue #212).
   */
  #held: Array<{ subscriptionId: string; params: unknown }> = []
  #subscribeCalls: FakeSubscribeCall[] = []
  /** When set, every `agent.sessions.subscribe` is refused with this reason. */
  #refuseSubscriptionsWith: string | undefined
  #checkpointReadCalls: Array<{ subscriptionId: string; checkpointId: string; pageCursor: string | undefined }> = []
  #activateCalls: Array<{ subscriptionId: string; appliedCursor: AgentCursor; ok: boolean }> = []
  #ackCalls: Array<{ subscriptionId: string; cursor: AgentCursor }> = []
  /**
   * When set, EVERY `agent.subscriptions.ack` is refused with this failure —
   * consumed by the call, not by success (see `refuseAcks`).
   */
  #ackFailure: FakeFailure | undefined
  /**
   * When set, EVERY `agent.subscriptions.close` is refused with this failure —
   * recorded, then failed (see `refuseClose`).
   */
  #closeFailure: FakeFailure | undefined
  #closeCalls: Array<{ subscriptionId: string; sessionId: string | undefined }> = []
  /** Per-subscription prepared-lease deadline (ms since epoch). */
  #leaseDeadlines = new Map<string, number>()
  #checkpointSequences = new Map<string, string[]>()
  #checkpointCursorBySubscription = new Map<string, AgentCursor>()
  #storedCheckpoints = new Map<string, { descriptor: AgentCursor; pages: AgentCheckpointPage[] }>()
  #failNextCheckpointCall: FakeFailure | undefined
  #subscriptionPhases: string[] = []
  /** Ordered agent-face call log (`agent.subscriptions.close`, `...subscribe`, ...). */
  #agentCallSequence: string[] = []
  #agentCallTimestamps: Array<{ method: string; at: number }> = []

  // Read-face observation (Task 8).
  /** Every read-face request's params exactly as the peer received them. */
  #readCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  /** One-shot read-face failures, consumed by the first matching call. */
  #readFailNext: Map<string, FakeFailure>
  /** FIFO one-shot READ failures; see queueReadFailures. */
  #readFailureQueues = new Map<string, FakeFailure[]>()
  /** Parts-list calls served, and the one-shot refusal after N of them (#310). */
  #partsListCalls = 0
  #partsListFailureAfter: { count: number; failure: FakeFailure } | undefined
  /** `agent.tasks.list` pages served, and the one-shot refusal after N (#381). */
  #taskListCalls = 0
  #taskListFailureAfter: { count: number; failure: FakeFailure } | undefined
  #nextVerificationFailure: string | undefined
  /** One-shot hooks that fire AFTER the next successful read of a method. */
  #afterReadOnce = new Map<string, () => void>()
  /** One-shot hooks that fire AS a method's next frame arrives (see `beforeNextCall`). */
  #beforeNextCall = new Map<string, () => void>()
  /** PASSIVE arrival observers: the frame is logged and then served normally. */
  #arrivalObservers = new Map<string, () => void>()
  /** Persistent per-method hooks (see `alwaysBeforeCall`); checked after the one-shot entry. */
  #alwaysBeforeCall = new Map<string, () => void>()
  /** One-shot replies to LOSE after the handler ran (see `loseNextReply`). */
  #loseNextReply = new Map<string, () => void>()
  /** Scripted pages per read-face method, served INSTEAD of the normal page. */
  #scriptedPages = new Map<string, Array<(params: Record<string, unknown>) => Record<string, unknown>>>()
  /** Externalized content bytes, keyed `<contentId>:<revision>` (the peer's pins). */
  #contentBytes = new Map<string, Uint8Array>()
  /**
   * The digest each pin ADVERTISED when its `{ref}` part was projected. The
   * real peer's `content.read` returns this same recorded digest, so a
   * mutation of the bytes shows up as a disagreement exactly as it would
   * against the real desktop.
   */
  #contentDigests = new Map<string, string>()
  /** Deliberately FALSE `byteLength` declarations (see `understateContentLength`). */
  #contentByteOverrides = new Map<string, number>()
  /**
   * `agent.content.read` concurrency observation (#329): how many slice
   * requests are being SERVED right now, and the high-water mark. The client's
   * bounded window is only observable here — a serial walk never exceeds 1.
   */
  #contentReadsInFlight = 0
  #contentReadsPeak = 0
  #contentReadsServed = 0
  /** Every `agent.content.read` this peer served, in order, as it was ASKED. */
  readonly #contentReadRequests: Array<{ offset: string; maxBytes: number }> = []
  /** A single offset whose slice answers with a DIFFERENT offset (#396). */
  #misEchoedContentOffset: string | undefined
  /** Per-offset slice delay, so answers can arrive OUT of request order (#329). */
  #contentReadDelays = new Map<string, number>()
  /** A delay on EVERY slice, so a client window is observable at all (#329). */
  #contentReadDelayAll = 0
  /** Per-offset slice refusal, so one slice of a window can fail (#329). */
  #contentReadFailures = new Map<string, FakeFailure>()

  // Interactive command face observation (Task 9).
  /**
   * The peer's command-receipt store, keyed by commandId — the real
   * `remoteCommandService`'s per-(device, grant, commandId) memory. Replaying
   * the same id with the same body returns the RECORDED receipt; a different
   * body is `IDEMPOTENCY_CONFLICT`, exactly like the real `admit`.
   */
  #commands = new Map<string, FakeCommandRecord>()
  /** Every command-face request's params exactly as the peer received them. */
  #commandCalls: Array<{ method: string; params: Record<string, unknown> }> = []
  /** Staged uploads by id (#306); `bytes` is the live staging file. */
  #uploads = new Map<string, FakeUpload>()
  #uploadCancelCount = 0
  #cancelWithUploadsInFlight = 0
  #uploadAckFailure: FakeFailure | undefined
  #uploadAckSuccesses = 0
  #uploadInFlight = 0
  #maxUploadInFlight = 0
  #uploadAckFailAfter: { count: number; failure: FakeFailure } | undefined
  #uploadAckFailEveryFrom: { count: number; failure: FakeFailure } | undefined
  #presented: Array<Record<string, unknown>> = []
  #presentFailure: FakeFailure | undefined
  /** Every `agent.uploads.resume` this peer received, params verbatim (#327). */
  #uploadResumes: Array<Record<string, unknown>> = []
  /** Drop every live socket once this many upload chunks have been acked (#327). */
  #dropAfterUploadChunks: number | undefined
  /** Drop every live socket as `agent.uploads.complete` is answered (#327). */
  #dropOnUploadComplete = false
  /**
   * The `writerEpoch` `agent.uploads.get` reports instead of the staged one
   * (#333). A compliant peer never changes it, so the client's guard against a
   * DIFFERENT epoch can only be driven from here.
   */
  #uploadGetEpoch: string | undefined
  /**
   * Drop every live socket as `agent.uploads.get` is answered (#334). The link
   * dies a SECOND time while the resume is asking what the peer already has, so
   * the resume cannot complete and the original interruption stands.
   */
  #dropOnUploadGet = false
  /** Interactions the peer currently serves via `agent.interactions.list`. */
  #interactions: FakeInteractionRecord[]
  /** The execution id the peer reports as active for the session. */
  #activeExecutionId: string | undefined
  /** Interactions the peer no longer serves at all (see `removeInteraction`). */
  readonly #removedInteractions = new Set<string>()
  /** Every execution status the peer emitted as `execution.updated`, in order. */
  #executionUpdates: Array<{ executionId: string; status: string; messageId?: string }> = []
  /** Monotonic counter behind the fake's own interaction revisions. */
  #interactionRevision = 0
  /** The digest of each interaction as the peer LAST projected it. */
  #interactionDigests = new Map<string, string>()
  /**
   * Runs SUSPENDED on an interaction, keyed by that interaction's id. Answering
   * the interaction resumes the run to the terminal state recorded here — the
   * peer-side half of spec §3.6's 「respond 后可调 cherry_wait 恢复等待」.
   */
  #parkedRuns = new Map<string, { sessionId: string; executionId: string; status: string; messageId: string }>()
  /** Cards served per execution by `interactionSpamOnRun`, so the count is per RUN. */
  #interactionSpamServed = new Map<string, number>()

  constructor(options: FakeCherryOptions = {}) {
    this.#options = options
    this.#identity = options.identity !== undefined ? Promise.resolve(options.identity) : createDeviceIdentity()
    this.#refreshFailure = options.refreshFailure
    this.#authenticateFailure = options.authenticateFailure
    this.#staleAccessToken = options.staleAccessToken ?? false
    this.#approvedDeviceIds = options.approvedDeviceIds
    this.#helloFailure = options.helloFailure
    this.#pairingClaimFailure = options.pairingClaimFailure
    this.#dropPings = options.dropPings ?? false
    this.#journalEpoch = options.agent?.streamEpoch ?? 'epoch-1'
    this.#watermark = options.agent?.watermark ?? 0
    this.#failNextCheckpointCall = options.agent?.failNextCheckpointCall
    this.#readFailNext = new Map(Object.entries(options.agent?.failNext ?? {}))
    for (const [method, pages] of Object.entries(options.agent?.scriptedPages ?? {})) {
      this.scriptListPages(method, [...pages])
    }
    const advertised = options.hello?.capabilities?.['agentMessageSummariesVersion']
    this.#messageSummaries = typeof advertised === 'number' ? advertised : undefined
    this.#interactions = [...(options.agent?.interactions ?? [])]
    this.#activeExecutionId = options.agent?.activeExecutionId
    for (const interaction of this.#interactions) {
      this.#interactionDigests.set(interaction.interactionId, this.#digestOf(interaction))
    }
  }

  /** The desktop's pinned peer id, for `DeviceRecord.desktopIdentity`. */
  get identityId(): Promise<string> {
    return this.#identity.then((key) => deviceIdentityId(key))
  }

  /** Sockets accepted (TCP/WS layer, before any handshake outcome). */
  get socketCount(): number {
    return this.#socketCount
  }

  /** Noise handshakes completed successfully. */
  get connectionCount(): number {
    return this.#connectionCount
  }

  /** Currently connected client sockets (live server.clients size). */
  get connectedClients(): number {
    return this.#server?.clients.size ?? 0
  }

  /**
   * Noise handshakes currently held by `handshakeDelayMs`. Test evidence that
   * a close lands while the CLIENT's secure channel is genuinely in flight,
   * not while its WebSocket upgrade is still pending.
   */
  get heldHandshakes(): number {
    return this.#pending.length
  }

  /**
   * Wall-clock times (performance.now) of peer-observed socket closes —
   * ordering evidence for "the socket was still open when X happened".
   */
  get socketCloseTimes(): readonly number[] {
    return this.#socketCloseTimes
  }

  get requestCount(): number {
    return this.#requestCount
  }

  /** Arrival time of every served request — the rate-window observation. */
  get requestTimestamps(): readonly number[] {
    return this.#requestTimestamps
  }

  get inFlight(): number {
    return this.#inFlight
  }

  /** Peak simultaneous unanswered requests observed since start. */
  get maxInFlight(): number {
    return this.#maxInFlight
  }

  get lastHelloProtocolVersions(): readonly number[] | undefined {
    return this.#lastHelloProtocolVersions
  }

  /**
   * The hello reply this peer actually put on the wire.
   *
   * Recorded so a forward-compatibility assertion can prove the reply CARRIED
   * the unknown capability fields instead of passing merely because the client
   * ignores whatever it is given.
   */
  get lastHelloReply(): Record<string, unknown> | undefined {
    return this.#lastHelloReply
  }

  /**
   * The capability the NEXT hello will advertise (issue #105). `undefined`
   * models a desktop through 2.1.7, which does not advertise it at all; `1`
   * models 2.1.8 (`RemoteConnection.ts:69`, unconditional).
   */
  advertiseMessageSummaries(version: number | undefined): void {
    this.#messageSummaries = version
  }

  /** What the NEXT hello will advertise (undefined = not advertised). */
  get advertisesMessageSummaries(): number | undefined {
    return this.#messageSummaries
  }

  /** Every `agent.messages.list` row served, across every walk (issue #105). */
  servedMessageRows(): readonly Record<string, unknown>[] {
    return this.#servedMessageRows
  }

  /** True iff the last hello echoed the prelude offer element-wise (index-by-index). */
  get helloEchoMatchesOffer(): boolean {
    return this.#helloEchoMatchesOffer
  }

  /**
   * Versions the peer actually received in the Noise prelude of the most
   * recent connection — the wire truth about what was offered.
   */
  get offeredVersionsAtHello(): readonly number[] {
    return this.#offeredVersionsAtHello
  }

  get helloCount(): number {
    return this.#methodCounts.get('connection.hello') ?? 0
  }

  get authenticateCount(): number {
    return this.#methodCounts.get('connection.authenticate') ?? 0
  }

  get refreshCount(): number {
    return this.#methodCounts.get('connection.refresh') ?? 0
  }

  get pingCount(): number {
    return this.#methodCounts.get('connection.ping') ?? 0
  }

  /** Arrivals of any method, by exact name (pairing face and future faces). */
  methodCount(method: string): number {
    return this.#methodCounts.get(method) ?? 0
  }

  /** Server-side record of every token issued (authenticate and refresh alike). */
  get tokenIssues(): readonly IssuedToken[] {
    return this.#tokenIssues
  }

  /**
   * Every `connection.authenticate` the peer HANDLED, in order, with the token
   * it carried (issue #186). The client's stale-token retry is visible only
   * here: a re-sent token and a dropped one are indistinguishable from the
   * reply alone.
   *
   * "Handled" means the request reached `#handleAuthenticate`: the hello and
   * stale-token refusals INSIDE it are recorded (the retry's first attempt is
   * one of them), while an attempt the dispatch arm refuses because the socket
   * is already authenticated is not — it never reaches this handler. Arrival
   * counting, which includes that refusal, is `authenticateCount`.
   */
  get authenticateAttempts(): readonly AuthenticateAttempt[] {
    return this.#authenticateAttempts
  }

  /** Wall-clock times of refresh calls, for "refreshed before expiry" assertions. */
  get refreshCalls(): readonly number[] {
    return this.#refreshCalls
  }

  /** The 6-digit code handed to the claiming device (undefined before a claim). */
  get verificationCode(): string | undefined {
    return this.#verificationCode
  }

  /** The invitation expiry the claim reported, ISO-8601. */
  get claimExpiresAt(): string | undefined {
    return this.#expiresAt
  }

  /** The access-token expiry bundled into the approved `pairing.get` reply. */
  get approvedTokenExpiresAt(): string | undefined {
    return this.#approvedTokenExpiresAt
  }

  /** The device id `pairing.get` hands out on the approved branch. */
  get approvedDeviceId(): string | undefined {
    return this.#approvedDeviceId
  }

  /** The access token bundled into the approved `pairing.get` reply. */
  get issuedAccessToken(): string | undefined {
    return this.#issuedAccessToken
  }

  /** Every `pairing.get` reply status, in arrival order. */
  get getStates(): readonly string[] {
    return this.#getStates
  }

  /** Params of the last `pairing.claim`, exactly as the peer received them. */
  get lastClaimDeviceName(): string | undefined {
    return this.#lastClaim?.['deviceName'] as string | undefined
  }

  get lastClaimPlatform(): string | undefined {
    return this.#lastClaim?.['platform'] as string | undefined
  }

  get lastClaimCapabilities(): readonly string[] | undefined {
    return this.#lastClaim?.['capabilities'] as readonly string[] | undefined
  }

  // -------------------------------------------------------------------------
  // Agent face observation + journal control (Task 7)
  // -------------------------------------------------------------------------

  /** Every subscribe request in arrival order, with the outcome replied. */
  get subscribeCalls(): readonly FakeSubscribeCall[] {
    return this.#subscribeCalls
  }

  /** Live peer-side subscription records, keyed by subscriptionId. */
  get subscriptions(): readonly FakeSubscriptionRecord[] {
    return [...this.#subscriptions.values()]
  }

  /** Phases of every subscription ever created, in creation order. */
  get subscriptionPhases(): readonly string[] {
    return this.#subscriptionPhases
  }

  get checkpointReadCalls(): readonly { subscriptionId: string; checkpointId: string; pageCursor: string | undefined }[] {
    return this.#checkpointReadCalls
  }

  get activateCalls(): readonly { subscriptionId: string; appliedCursor: AgentCursor; ok: boolean }[] {
    return this.#activateCalls
  }

  get ackCalls(): readonly { subscriptionId: string; cursor: AgentCursor }[] {
    return this.#ackCalls
  }

  /**
   * How many `agent.events` batches the un-acked window is currently HOLDING.
   * Observability for the flow-control model (issue #212): a test can prove the
   * peer really held a terminal — and that an ack released it — instead of
   * trusting the outcome alone.
   */
  get heldEventCount(): number {
    return this.#held.length
  }

  /** Every `agent.subscriptions.close`, in arrival order (ordering evidence). */
  get closeCalls(): readonly { subscriptionId: string; sessionId: string | undefined }[] {
    return this.#closeCalls
  }

  /**
   * The peer's own call log across the agent-subscription faces, in arrival
   * order — the currency for "close was sent BEFORE the new subscribe" and
   * "pagination read + activate both landed inside the lease" assertions.
   */
  get agentCallSequence(): readonly string[] {
    return this.#agentCallSequence
  }

  /** Arrival time (ms since epoch) of each agent-face call, keyed the same way. */
  agentCallTimes(method: string): readonly number[] {
    return this.#agentCallTimestamps
      .filter((entry) => entry.method === method)
      .map((entry) => entry.at)
  }

  // -------------------------------------------------------------------------
  // Interactive command face observation (Task 9)
  // -------------------------------------------------------------------------

  /** Every command-face call in arrival order, with its params verbatim. */
  get commandCalls(): readonly { method: string; params: Record<string, unknown> }[] {
    return this.#commandCalls
  }

  /** The params of every call to one command-face method, in arrival order. */
  commandCallsFor(method: string): readonly Record<string, unknown>[] {
    return this.#commandCalls.filter((entry) => entry.method === method).map((entry) => entry.params)
  }

  /** The bytes staged for an upload, for a sha256/offset assertion (#306). */
  uploadedBytes(uploadId: string): Buffer | undefined {
    return this.#uploads.get(uploadId)?.bytes
  }

  /** The largest number of upload chunks this peer ever held unanswered (#306). */
  maxUploadInFlight(): number {
    return this.#maxUploadInFlight
  }

  /** The sha256 the peer computed over the staged bytes (#306). */
  uploadedSha256(uploadId: string): string | undefined {
    return this.#uploads.get(uploadId)?.sha256
  }

  /** How many times the client cancelled a staged upload (#306). */
  uploadCancelCount(): number {
    return this.#uploadCancelCount
  }

  /** Cancels that arrived while a chunk ack was still owed (#306 drain test). */
  cancelledWithUploadsInFlight(): number {
    return this.#cancelWithUploadsInFlight
  }

  /** Every `agent.attachments.present` this peer received (#306). */
  presentedSelections(): readonly Record<string, unknown>[] {
    return this.#presented
  }

  /** Every `agent.uploads.resume` this peer received, params verbatim (#327). */
  uploadResumes(): readonly Record<string, unknown>[] {
    return this.#uploadResumes
  }

  /**
   * Answer `agent.uploads.get` with `epoch` instead of the epoch the upload was
   * staged under (#333). A compliant peer never rewrites it, so this is the only
   * way to drive the client's "the epoch I staged under is gone" guard: it must
   * abandon the resume and surface the ORIGINAL link-loss error.
   */
  reportUploadWriterEpochOnGet(epoch: string): void {
    this.#uploadGetEpoch = epoch
  }

  /**
   * Drop the link ONCE, as `agent.uploads.get` is answered (#334): the resume
   * learns nothing and gives up, which is the state the caller's verdict must
   * describe.
   */
  dropLinkOnUploadGet(): void {
    this.#dropOnUploadGet = true
  }

  /** The most `agent.content.read` slices this peer ever served at once (#329). */
  maxContentReadsInFlight(): number {
    return this.#contentReadsPeak
  }

  /** Slices being served right now — 0 once every walk has settled (#329). */
  contentReadsInFlight(): number {
    return this.#contentReadsInFlight
  }

  /**
   * Slices served SINCE THE RIG WAS BUILT (#365). The peak says how wide a
   * window got; this says how many walks there were, which is what a
   * de-duplicated read has to move.
   */
  contentReadsServed(): number {
    return this.#contentReadsServed
  }

  /**
   * Every `agent.content.read` this peer served, in order, as it was ASKED
   * (#396): `offset` and `maxBytes` are what the client REQUESTED, so a test can
   * tell a full slice from the bounded sniff read without guessing from timing.
   */
  contentReadRequests(): Array<{ offset: string; maxBytes: number }> {
    return this.#contentReadRequests.map((request) => ({ ...request }))
  }

  /** Delay ONE offset's slice reply, so later slices overtake it (#329). */
  delayContentReadAt(offset: string, delayMs: number): void {
    this.#contentReadDelays.set(offset, delayMs)
  }

  /**
   * Delay EVERY slice by `delayMs`. Without one, a handler runs to completion
   * in the turn it was dispatched in, so two slices can never be observed at
   * once however wide the client's window is.
   */
  slowContentReads(delayMs: number): void {
    this.#contentReadDelayAll = delayMs
  }

  /** Refuse ONE offset's slice, leaving the rest of the window intact (#329). */
  failContentReadAt(offset: string, failure: FakeFailure): void {
    this.#contentReadFailures.set(offset, failure)
  }

  /**
   * Answer the slice at `offset` with a DIFFERENT echoed `offset` (#396).
   *
   * The bytes are the right ones; only the credential is wrong. That is the
   * shape a splicing peer would produce, and the walk refuses it (#328). A
   * GUESS has no such check to inherit, so it must drop the claim instead.
   */
  misEchoContentReadOffset(offset: string): void {
    this.#misEchoedContentOffset = offset
  }

  /**
   * Drops every live socket once `count` upload chunks have been ACKED (#327).
   * The ack is delivered first, so the client has a committed prefix to resume
   * from; the next write finds a dead channel, which is the failure the resume
   * path exists for.
   */
  dropLinkAfterUploadChunks(count: number): void {
    this.#dropAfterUploadChunks = count
  }

  /**
   * Drops every live socket while answering the NEXT `agent.uploads.complete`
   * (#327): the peer really does move the upload to `ready`, but the answer
   * never reaches the client. That is the case a resume must serve WITHOUT
   * re-sending a byte.
   */
  dropLinkAfterUploadComplete(): void {
    this.#dropOnUploadComplete = true
  }

  /** Refuses the NEXT upload chunk's ack once (#306). */
  failNextUploadAck(failure: FakeFailure): void {
    this.#uploadAckFailure = failure
  }

  /**
   * Refuses the ack of the chunk AFTER `count` successful chunk acks (#306).
   * The global `failNextUploadAck` can only reach the FIRST chunk of a
   * multi-file send, which cannot exercise "a later file failed, cancel the
   * earlier one".
   */
  failUploadAckAfter(count: number, failure: FakeFailure): void {
    this.#uploadAckFailAfter = { count, failure }
  }

  /** Refuses EVERY ack from the `count`-th success on (#306 drain test). */
  failEveryUploadAckAfter(count: number, failure: FakeFailure): void {
    this.#uploadAckFailEveryFrom = { count, failure }
  }

  /** Refuses the NEXT `agent.attachments.present` once (#306). */
  failNextPresent(failure: FakeFailure): void {
    this.#presentFailure = failure
  }

  /** Every command receipt the peer admitted, keyed by commandId. */
  get admittedCommands(): ReadonlyMap<string, FakeCommandRecord> {
    return this.#commands
  }

  /**
   * The receipt the peer recorded for `commandId`, or undefined. The currency
   * for "the same id with the same body replays the RECORDED receipt".
   */
  receiptFor(commandId: string): Record<string, unknown> | undefined {
    return this.#commands.get(commandId)?.receipt
  }

  /** Every terminal/non-terminal `execution.updated` the peer emitted, in order. */
  get executionUpdates(): readonly { executionId: string; status: string; messageId?: string }[] {
    return this.#executionUpdates
  }

  /**
   * How long an accepted run takes to settle. Mutable mid-flight so a test can
   * make the FIRST run quick and a LATER one slow on the same session — the
   * shape that exposes a waiter reading a prior run's terminal.
   */
  setRunDelay(ms: number | undefined): void {
    if (this.#options.agent === undefined) this.#options.agent = {}
    this.#options.agent.runDelayMs = ms
  }

  /**
   * The assistant message the NEXT accepted run will persist. Mutable mid-life
   * so a test can drive two consecutive runs on one session with DISTINCT
   * replies — the real peer appends a fresh assistant message per run, so a
   * client that re-reads the whole session history would re-deliver run 1's
   * text as run 2's output.
   */
  setTerminalMessage(message: FakeMessageRecord | undefined): void {
    if (this.#options.agent === undefined) this.#options.agent = {}
    this.#options.agent.terminalMessage = message
  }

  /**
   * REPLACES the message fixtures the read face serves.
   *
   * For a test that wants one long-history scenario and one short-history
   * scenario on the SAME running peer: an idle snapshot is otherwise answered
   * from whatever the fixture declared at construction. The handlers read
   * through `this.#agent().messages`, so the swap takes effect immediately
   * (and a later run still APPENDS its terminal message, as the real peer does).
   */
  setAgentMessages(messages: FakeMessageRecord[]): void {
    if (this.#options.agent === undefined) this.#options.agent = {}
    this.#options.agent.messages = messages
  }

  /**
   * Moves one session's `historyRevision` (and with it the `idleRevision` its
   * summary reports while the session is idle).
   *
   * Used to model a peer that has MOVED ON since a client last looked — the
   * only way to tell a cache that was refreshed from a cache that was reused.
   */
  setSessionRevision(sessionId: string, revision: string): void {
    const session = (this.#options.agent?.sessions ?? []).find((entry) => entry.sessionId === sessionId)
    if (session === undefined) throw new Error(`no session ${sessionId}`)
    session.historyRevision = revision
  }

  /**
   * Advances one session's revision the way the PEER does when a run settles —
   * `historyRevision` bumped by one, `updatedAt` moved forward — WITHOUT
   * pushing any `agent.events` traffic.
   *
   * This is the shape of the production hazard behind issue #1 (「send 永久
   * CONFLICT」): the harness's event buffer is dropped wholesale when its epoch
   * rotates, a re-subscribe rebuilds it, or an LRU evicts it, while the
   * session's revision has moved on. A client that reads the stream first, then
   * falls back to a CACHED revision, therefore sends a stale
   * `expectedIdleRevision` and the peer refuses admission — with nothing on the
   * wire to tell it why.
   *
   * Deliberately silent: `setSessionRevision` moves the value too, but this one
   * also moves `updatedAt` and models "the bridge's view went blind", which is
   * the half a test needs in order to prove the recovery is a `sessions.get`
   * rather than an event.
   *
   * @returns the new `historyRevision`.
   */
  silentIdleBump(sessionId: string): string {
    const session = (this.#options.agent?.sessions ?? []).find((entry) => entry.sessionId === sessionId)
    if (session === undefined) throw new Error(`no session ${sessionId}`)
    const previous = Number(session.historyRevision)
    const next = Number.isFinite(previous) ? String(previous + 1) : String(Date.now())
    session.historyRevision = next
    session.updatedAt = new Date(Date.now()).toISOString()
    return next
  }

  /** The interaction view the peer currently serves, in fixture order. */
  get interactions(): readonly FakeInteractionView[] {
    return this.#interactions.map((interaction) => this.#interactionView(interaction))
  }

  /** The session's active execution as the peer reports it (undefined = idle). */
  get activeExecutionId(): string | undefined {
    return this.#activeExecutionId
  }

  /** Flips one interaction's status without touching its revision. */
  setInteractionStatus(interactionId: string, status: FakeInteractionRecord['status']): void {
    const interaction = this.#interactions.find((entry) => entry.interactionId === interactionId)
    if (interaction === undefined) throw new Error(`no interaction ${interactionId}`)
    interaction.status = status
  }

  /**
   * Drops one interaction from what the peer SERVES (list and get), as a peer
   * that expired and forgot it does: a client's snapshot can no longer name it
   * at all. Distinct from {@link setInteractionStatus}, which keeps the record
   * served in a settled state.
   */
  removeInteraction(interactionId: string): void {
    if (!this.#interactions.some((entry) => entry.interactionId === interactionId)) {
      throw new Error(`no interaction ${interactionId}`)
    }
    this.#removedInteractions.add(interactionId)
  }

  /**
   * Moves the session fixture's declared `activeExecutionId` — what the peer's
   * SESSION SUMMARY reports and what `agent.executions.cancel` validates
   * against when no live run overrides it. Distinct from the live field: this
   * is the value a client's `agent.sessions.get` observes.
   */
  setSessionActiveExecution(sessionId: string, executionId: string | undefined): void {
    const session = (this.#agent().sessions ?? []).find((entry) => entry.sessionId === sessionId)
    if (session === undefined) throw new Error(`no session ${sessionId}`)
    if (executionId === undefined) delete session.activeExecutionId
    else session.activeExecutionId = executionId
  }

  // -------------------------------------------------------------------------
  // Read-face observation (Task 8)
  // -------------------------------------------------------------------------

  /**
   * Merge options into the `agent` fixture at RUNTIME (#381).
   *
   * Exists for the capability-latch tests: proving that a latch resets on
   * RECONNECT needs the same peer to start refusing and then start serving, and
   * building a second peer would also build a second connection — the one thing
   * the test is trying to hold constant.
   */
  setAgentOptions(patch: Partial<FakeAgentOptions>): void {
    this.#options.agent = { ...this.#options.agent, ...patch }
  }

  /** Every read-face call in arrival order, with its params verbatim. */
  get readCalls(): readonly { method: string; params: Record<string, unknown> }[] {
    return this.#readCalls
  }

  /**
   * The params of every call to one read-face method, in arrival order — the
   * currency for "the per-page limit was clamped" and "the baseline revisions
   * were threaded through" assertions.
   */
  readCallsFor(method: string): readonly Record<string, unknown>[] {
    return this.#readCalls.filter((entry) => entry.method === method).map((entry) => entry.params)
  }

  /**
   * Run `hook` immediately AFTER the next successful call to one read-face
   * method — the only way to model the peer moving on BETWEEN a client's read
   * and the command it issues from it.
   *
   * Deliberately NOT a failure injection: the call answers normally, the
   * world just changes once it has. One-shot.
   */
  afterNextRead(method: string, hook: () => void): void {
    this.#afterReadOnce.set(method, hook)
  }

  /**
   * Queues exact page replies for one read-face method. Each served call of
   * that method consumes one entry INSTEAD of its computed page (a function
   * entry is called with the request params); the queue empties and normal
   * serving resumes. Failure injections still win: a `failNext`/`failAlways`
   * entry throws before any scripted page is consulted.
   */
  scriptListPages(
    method: string,
    pages: Array<Record<string, unknown> | ((params: Record<string, unknown>) => Record<string, unknown>)>,
  ): void {
    const queued = pages.map((page) => (typeof page === 'function' ? page : () => page))
    this.#scriptedPages.set(method, [...(this.#scriptedPages.get(method) ?? []), ...queued])
  }

  /** The next scripted page for `method`, consumed; undefined once drained. */
  #nextScriptedPage(method: string): ((params: Record<string, unknown>) => Record<string, unknown>) | undefined {
    return this.#scriptedPages.get(method)?.shift()
  }

  /** Install a one-shot read-face failure (consumed by the first match). */
  setReadFailure(method: string, failure: FakeFailure | undefined): void {
    if (failure === undefined) this.#readFailNext.delete(method)
    else this.#readFailNext.set(method, failure)
  }

  /**
   * Run `hook` as the NEXT frame of `method` arrives and answer nothing —
   * the only way to model a link lost UNDER a request on a method with no
   * read-face failure knob (a command, say). Any face works, unlike
   * `setReadFailure`, which the read handlers alone consult.
   *
   * ORDERING — the hook runs after the frame is counted and BEFORE every other
   * per-frame judgement: it precedes the rate-limit check (`#rateLimited`) and
   * the ping-drop branch (`dropPings`), and it bypasses the handler entirely.
   * So a request consumed by a hook is never rate-limited and never reaches a
   * ping-drop; a hook installed on `connection.ping` fires even when pings are
   * being dropped.
   *
   * ONE-SHOT — the entry is consumed as it fires. Re-arming is the CALLER's
   * job, and it must be done from inside the hook's own closure (see the ⑭e
   * hook in `tests/integration/connection.test.ts`): a second `beforeNextCall`
   * from ordinary test code races the second arrival, while a re-arm inside the
   * closure is already registered before that arrival can be read.
   */
  beforeNextCall(method: string, hook: () => void): void {
    this.#beforeNextCall.set(method, hook)
  }

  /**
   * The permanent sibling of {@link beforeNextCall}: `hook` runs on EVERY
   * later arrival of `method` (until {@link clearAlwaysBeforeCall}) and is
   * never consumed. A one-shot entry still wins for the arrival that meets it,
   * because it is checked first.
   *
   * Review isolation, v0.1.3 P3-B2: a hook that fires from inside a previous
   * hook's closure is registered too late in practice — it can only kill an
   * arrival that comes after it, while the arrival the test means to kill may
   * already be in the frame queue. A permanent entry is armed BEFORE the first
   * arrival and survives every reconnect.
   */
  alwaysBeforeCall(method: string, hook: () => void): void {
    this.#alwaysBeforeCall.set(method, hook)
  }

  /**
   * Lose the NEXT reply to `method` AFTER the handler has run: the peer applies
   * the command (its ledger records it) and the frame its answer would travel in
   * is never written, while the link is killed.
   *
   * The other hooks fire BEFORE the handler, so they model a command that never
   * reached the peer at all — nothing is recorded and the caller's retry is a
   * fresh command. This one models the LOST REPLY, the case a caller cannot
   * distinguish from a lost request: `hook` runs at reply time, the instruction
   * is consumed, and the hook is free to drop the link.
   */
  loseNextReply(method: string, hook: () => void): void {
    this.#loseNextReply.set(method, hook)
  }

  /** Disarms a {@link alwaysBeforeCall} hook for `method`. */
  clearAlwaysBeforeCall(method: string): void {
    this.#alwaysBeforeCall.delete(method)
  }

  /**
   * A PASSIVE observer for `method`'s arrivals: the hook runs as each frame
   * arrives and the frame is then served normally.
   *
   * The sibling hooks all CONSUME the frame — `beforeNextCall` and
   * `alwaysBeforeCall` answer nothing by design (they exist to drop links and
   * silence methods), so using one as an observer silently swallows every
   * response. This one only observes, which is what a test measuring
   * concurrency needs: it must see the arrival WITHOUT changing what happens to
   * it. One hook per method; `clearArrivalObserver` disarms it.
   */
  onArrival(method: string, hook: () => void): void {
    this.#arrivalObservers.set(method, hook)
  }

  /** Disarms {@link onArrival} for `method`. */
  clearArrivalObserver(method: string): void {
    this.#arrivalObservers.delete(method)
  }

  /**
   * Queue a FIFO of one-shot failures for a READ method (spec §6.4): each
   * `agent.content.read` consumes the head, then serves normally. Unlike
   * `failNext` (one entry, replaced by a second call), this lets a retry test
   * script two refusals followed by a success.
   */
  queueReadFailures(method: string, ...failures: FakeFailure[]): void {
    const queue = this.#readFailureQueues.get(method) ?? []
    queue.push(...failures)
    this.#readFailureQueues.set(method, queue)
  }

  /**
   * Corrupt one `{ref}` content: the stored bytes are replaced while the
   * digest the pin ADVERTISED stays as it was. A caller that trusts the bytes
   * without verifying sha256 therefore accepts corrupted text; a caller that
   * verifies rejects it. The advertised digest is deliberately NOT re-derived,
   * which is exactly the peer-side fault this check exists for.
   */
  tamperContent(contentId: string, revision: string, replacement = 'tampered'): void {
    const key = `${contentId}:${revision}`
    if (!this.#contentBytes.has(key)) throw new Error(`no externalized content ${key}`)
    this.#contentBytes.set(key, new TextEncoder().encode(replacement))
  }

  /**
   * Under-declare one `{ref}`'s `byteLength` — the peer-side lie that makes a
   * length-derived slice budget too small to ever reach `eof`. Models a peer
   * whose declared content size cannot be trusted. Callable BEFORE the part is
   * projected (the pins are created lazily on first projection).
   */
  understateContentLength(contentId: string, revision: string, declaredBytes: number): void {
    this.#contentByteOverrides.set(`${contentId}:${revision}`, declaredBytes)
  }

  /**
   * Replace one `{ref}` content's stored BYTES — the fixture-side way to hold
   * content that is not legal UTF-8 (a fixture `text` can only ever encode to
   * legal UTF-8, so the injection has to happen at the byte level).
   *
   * Unlike {@link tamperContent}, the digest moves WITH the bytes: the pin and
   * every slice report the digest of `bytes`, so the peer is fully
   * self-consistent and only the DECODE can judge the content. That is what
   * isolates the decode from the digest check. Callable BEFORE the part is
   * projected (which is when the real peer pins the bytes and advertises the
   * digest on the ref); once pinned, use {@link setContentDigest} to move the
   * advertised digest with it.
   */
  setContentBytes(contentId: string, revision: string, bytes: Uint8Array): void {
    const key = `${contentId}:${revision}`
    // A copy: the pin is the peer's own record, never the caller's buffer.
    this.#contentBytes.set(key, Uint8Array.from(bytes))
    this.#contentDigests.set(key, sha256Hex(bytes))
    this.#contentByteOverrides.set(key, bytes.length)
  }

  /**
   * Override the digest a pin ADVERTISES (the ref's `sha256`) and that every
   * slice of that content reports. The bytes are left exactly as they are, so
   * this is the instrument for the peer whose two digest sources agree with
   * each other but not with its bytes, or for moving them apart.
   *
   * Set it BEFORE the part is projected: a call made pre-projection survives
   * only the FIRST `agent.parts.list`, because the lazy pin then records the
   * digest of the fixture bytes and OVERWRITES this override. A test that
   * re-lists the parts (a second read of the same message) must therefore not
   * rely on a persistent mismatch of this shape — use `setContentBytes` (which
   * moves bytes and digest together) or script per-slice replies instead.
   */
  setContentDigest(contentId: string, revision: string, sha256: string): void {
    this.#contentDigests.set(`${contentId}:${revision}`, sha256)
  }

  /** Refuses the `agent.parts.list` after `count` successes, once (#310). */
  failPartsListAfter(count: number, failure: FakeFailure): void {
    this.#partsListFailureAfter = { count, failure }
  }

  /**
   * Refuses the `agent.tasks.list` after `count` successes, once (#381).
   *
   * A cursor refusal on page TWO is the case that must NOT latch — the peer
   * serves the face and is complaining about a position — so the test needs a
   * walk that gets a first page and then a refusal.
   */
  failTaskListAfter(count: number, failure: FakeFailure): void {
    this.#taskListFailureAfter = { count, failure }
  }

  /** The NEXT `agent.uploads.complete` verifies as failed with this code (#312). */
  failNextUploadVerification(code = 'CHECKSUM_MISMATCH'): void {
    this.#nextVerificationFailure = code
  }

  /** The digest the peer currently advertises for one pinned content. */
  contentDigestFor(contentId: string, revision: string): string | undefined {
    return this.#contentDigests.get(`${contentId}:${revision}`)
  }

  /** The current journal watermark cursor for a session. */
  cursorFor(sessionId: string): AgentCursor {
    return { sessionId, streamEpoch: this.#journalEpoch, seq: String(this.#watermark) }
  }

  /**
   * Appends one event to a session journal and pushes an `agent.events`
   * notification to EVERY live subscriber of that session that is `active`.
   * Mirrors the peer's pump: one notification per batch, single event here.
   */
  pushEvent(sessionId: string, event: FakeAgentEvent): AgentCursor {
    this.#watermark += 1
    const seq = this.#watermark
    const journal = this.#journals.get(sessionId) ?? []
    journal.push({ seq, kind: event.kind, payload: event.payload })
    this.#journals.set(sessionId, journal)
    for (const subscription of this.#subscriptions.values()) {
      if (subscription.sessionId !== sessionId || subscription.phase !== 'active') continue
      const params = {
        subscriptionId: subscription.subscriptionId,
        sessionId,
        streamEpoch: this.#journalEpoch,
        events: [{ kind: event.kind, seq: String(seq), payload: event.payload }],
      }
      this.#notify('agent.events', params)
    }
    return { sessionId, streamEpoch: this.#journalEpoch, seq: String(seq) }
  }

  /** Appends several events at once, delivering them as ONE notification batch. */
  pushEventBatch(sessionId: string, events: readonly FakeAgentEvent[]): AgentCursor {
    for (const event of events) {
      this.#watermark += 1
      const journal = this.#journals.get(sessionId) ?? []
      journal.push({ seq: this.#watermark, kind: event.kind, payload: event.payload })
      this.#journals.set(sessionId, journal)
    }
    const cursor = this.cursorFor(sessionId)
    for (const subscription of this.#subscriptions.values()) {
      if (subscription.sessionId !== sessionId || subscription.phase !== 'active') continue
      const batch = events.map((event, index) => ({
        kind: event.kind,
        seq: String(this.#watermark - events.length + 1 + index),
        payload: event.payload,
      }))
      this.#notify('agent.events', {
        subscriptionId: subscription.subscriptionId,
        sessionId,
        streamEpoch: this.#journalEpoch,
        events: batch,
      })
    }
    return cursor
  }

  /**
   * Pushes `agent.subscriptions.resetRequired` for a live subscription — the
   * peer does this when the replay suffix is no longer retained (see
   * `AgentSubscriptions.reset`), which is the signal that forces a re-subscribe.
   */
  pushResetRequired(
    sessionId: string,
    reason: 'RESET_REQUIRED' | 'CHECKPOINT_EXPIRED' | 'RESOURCE_EXHAUSTED' = 'RESET_REQUIRED',
  ): void {
    const subscription = [...this.#subscriptions.values()].find(
      (entry) => entry.sessionId === sessionId && entry.phase === 'active',
    )
    if (subscription === undefined) throw new Error(`no active subscription for ${sessionId}`)
    subscription.phase = 'reset'
    this.#subscriptions.delete(subscription.subscriptionId)
    this.#dropHeld(subscription.subscriptionId)
    this.#notify('agent.subscriptions.resetRequired', { subscriptionId: subscription.subscriptionId, reason })
  }

  /**
   * Refuses EVERY subsequent `agent.sessions.subscribe` with `reason`, or stops
   * refusing when called with `undefined`.
   *
   * Distinct from `subscriptionLimit`, which models a cap the client can see
   * and work around by evicting: this is a peer that answers RESOURCE_EXHAUSTED
   * (or anything else) no matter how much room the client makes, so a recovery
   * path has no route back and its failure face is what gets exercised.
   */
  refuseSubscriptions(reason: string | undefined): void {
    this.#refuseSubscriptionsWith = reason
  }

  /**
   * REPLAYS one already-emitted event to the live subscriber of `sessionId`,
   * carrying its ORIGINAL (lower) seq — the peer-side fault of a duplicate or
   * out-of-order delivery on an otherwise healthy stream.
   *
   * A real peer can do this across a reconnect/replay race even though it never
   * rewinds its watermark, so the consumer MUST be the one that refuses to let
   * `state.cursor` regress: accepting the stale batch would move the session's
   * cursor BACKWARDS and re-deliver events the caller already consumed.
   */
  replayEvent(sessionId: string, seq: number, event: FakeAgentEvent): void {
    for (const subscription of this.#subscriptions.values()) {
      if (subscription.sessionId !== sessionId || subscription.phase !== 'active') continue
      this.#notify('agent.events', {
        subscriptionId: subscription.subscriptionId,
        sessionId,
        streamEpoch: this.#journalEpoch,
        events: [{ kind: event.kind, seq: String(seq), payload: event.payload }],
      })
    }
  }

  /** Pushes an arbitrary notification — the unknown-method consumer-side probe. */
  pushNotification(method: string, params: unknown): void {
    this.#notify(method, params)
  }

  /** The sessionId a subscriptionId belongs to, or undefined once it was closed. */
  sessionOf(subscriptionId: string): string | undefined {
    return this.#subscriptions.get(subscriptionId)?.sessionId
  }

  /**
   * The PREPARED cursor the peer holds for a subscription — the exact value
   * `agent.subscriptions.activate` must echo back in `appliedCursor`.
   */
  checkpointCursorOf(subscriptionId: string): AgentCursor | undefined {
    return this.#checkpointCursorBySubscription.get(subscriptionId)
  }

  async start(): Promise<{ host: string; port: number }> {
    const identity = await this.#identity
    const server = new WebSocketServer({ host: this.#options.bindHost ?? '127.0.0.1', port: 0 })
    this.#server = server
    server.on('connection', (socket) => {
      this.#socketCount += 1
      socket.on('close', () => this.#socketCloseTimes.push(performance.now()))
      this.#handleSocket(socket, identity)
    })
    await new Promise<void>((resolve) => server.once('listening', resolve))
    const { address: host, port } = server.address() as AddressInfo
    return { host, port }
  }

  /** Closes every live client socket with the given code (disconnect injection). */
  injectClose(code: 1000 | 1011 | 1013, reason = 'injected'): void {
    for (const { socket } of this.#live) socket.close(code, reason)
  }

  /**
   * Serve ONE `agent.content.read` reply verbatim, instead of the pinned
   * slices. The content walk has no other injection knob, and its hardest case
   * is a peer that serves MORE than the ref declared — which the pin's own
   * bytes cannot model.
   */
  scriptContentSlice(slice: Record<string, unknown>): void {
    this.#scriptedPages.set('agent.content.read', [...(this.#scriptedPages.get('agent.content.read') ?? []), () => slice])
  }

  /**
   * Serve `count` slices of ONE content, each `piece()` repeated, with an
   * always-advancing offset and no `eof` — a walk that ends only when the
   * CLIENT stops it. The digest reported is the caller's, so a walk that runs
   * out of scripted pieces falls back to the pin and fails on its own terms.
   */
  scriptContentPieces(
    contentId: string,
    revision: string,
    count: number,
    piece: () => string,
    sha256: string,
  ): void {
    const step = CONTENT_READ_MAX_BYTES
    for (let index = 0; index < count; index += 1) {
      this.scriptContentSlice({
        contentId,
        revision,
        offset: String(index * step),
        dataBase64: piece(),
        nextOffset: String((index + 1) * step),
        eof: false,
        sha256,
      })
    }
  }

  setRefreshFailure(failure: FakeFailure | undefined): void {
    this.#refreshFailure = failure
  }

  setAuthenticateFailure(failure: FakeFailure | undefined): void {
    this.#authenticateFailure = failure
  }

  setDropPings(drop: boolean): void {
    this.#dropPings = drop
  }

  /**
   * Overrides the per-request server delay at runtime. A test that needs to hold
   * the HANDSHAKE open (so the client has a dialed link whose state is still
   * `connecting`) sets this after `start()`.
   */
  setRequestDelay(ms: number | undefined): void {
    this.#requestDelayMs = ms
  }

  /**
   * Delays ONE method's reply, leaving every other method at its own pace.
   *
   * The global {@link setRequestDelay} is the wrong tool when the test must
   * slow a request that happens AFTER a handshake and a subscription exists:
   * delaying everything would also hold back the very calls that set the stage
   * (or make the client's handshake look slow). A method delay is applied at
   * reply time, in `#handleMethod`, so the arrival is still counted and the
   * in-flight slot is still held for the duration.
   */
  setMethodDelay(method: string, ms: number | undefined): void {
    if (ms === undefined) this.#methodDelayMs.delete(method)
    else this.#methodDelayMs.set(method, ms)
  }

  /**
   * Abruptly closes every LIVE socket while leaving the listener up, so the
   * client observes a mid-run link loss and its own supervisor decides what to
   * do next (backoff → reconnect). Distinct from {@link stop}, which also takes
   * the server down and therefore ends the story at "offline".
   *
   * `terminate()` rather than a graceful close: a real link loss is a reset, and
   * a graceful close would let the client finish in-flight reads first — which
   * is exactly the window these scenarios are about.
   *
   * Returns the sockets it dropped, so a test can count a PEER-SIDE dial that
   * arrived after the drop.
   *
   * Sockets still inside their handshake are dropped too: they have no channel
   * to server-close and are not in `#live`, so aborting their controller is the
   * only way to stop the held handshake from completing after the drop.
   */
  dropConnections(): number {
    this.#healPending()
    const dropped = this.#live.length
    for (const { socket, controller } of this.#live) {
      controller.abort()
      socket.terminate()
    }
    this.#live = []
    for (const { socket, controller } of this.#pending) {
      controller.abort()
      socket.terminate()
    }
    this.#pending = []
    return dropped
  }

  async stop(): Promise<void> {
    for (const { socket, controller } of this.#live) {
      controller.abort()
      socket.terminate()
    }
    this.#live = []
    for (const { socket, controller } of this.#pending) {
      controller.abort()
      socket.terminate()
    }
    this.#pending = []
    const server = this.#server
    this.#server = undefined
    if (server !== undefined) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  /**
   * Writes one JSON-RPC notification (no id) to every live connection. The
   * real peer's `send` is connection-scoped; every test here runs a single
   * client, so fanning out keeps the fake honest without modelling ownership.
   *
   * `agent.events` goes through the peer's UN-ACKED WINDOW first
   * ({@link #deliverEvents}): the real desktop holds a batch once the bytes it
   * has sent since the last ack reach `unackedBytes`, so a consumer that never
   * acks stops receiving — terminal included (issue #212).
   */
  #notify(method: string, params: unknown): void {
    if (method === 'agent.events') {
      this.#deliverEvents(params)
      return
    }
    this.#notifyNow(method, params)
  }

  /** The wire write itself, with no flow-control gate in front of it. */
  #notifyNow(method: string, params: unknown): void {
    const frame = { jsonrpc: '2.0', method, params }
    for (const { channel } of this.#live) {
      void channel.write(frame).catch(() => {
        // The client vanished mid-notification; nothing to do.
      })
    }
  }

  /**
   * The peer's flow control: deliver an `agent.events` batch only while the
   * bytes delivered-but-un-acked stay inside the window, and HOLD it otherwise.
   * A held batch is retried, in arrival order, when an ack frees budget
   * ({@link #flushHeld}). A frame that cannot be attributed to a subscription
   * this fake holds is passed through untouched: the window is a property of a
   * live subscription, and `pushNotification` is the escape hatch the
   * notification-layer tests drive.
   */
  #deliverEvents(params: unknown): void {
    if (params === null || typeof params !== 'object') return
    const view = params as Record<string, unknown>
    const subscriptionId = typeof view['subscriptionId'] === 'string' ? view['subscriptionId'] : undefined
    const subscription = subscriptionId === undefined ? undefined : this.#subscriptions.get(subscriptionId)
    // A frame the fake cannot attribute to one of ITS subscriptions (the
    // `pushNotification` escape hatch, or a session the test never subscribed)
    // is passed through untouched: the window is a property of a live
    // subscription, and the notification-layer tests drive bare frames.
    if (subscription === undefined) {
      this.#notifyNow('agent.events', params)
      return
    }
    const rawEvents = view['events']
    const events = Array.isArray(rawEvents) ? rawEvents : []
    const batchBytes = events.reduce<number>((sum, event) => sum + Buffer.byteLength(JSON.stringify(event)), 0)
    // FIFO: once this subscription has a held batch, everything after it waits
    // its turn — a small event must never overtake the backlog, which is what
    // keeps a held TERMINAL behind the chunks that preceded it.
    const backlogged = this.#held.some((entry) => entry.subscriptionId === subscription.subscriptionId)
    if (backlogged || this.#unackedBytesOf(subscription) + batchBytes > this.#unackedWindow()) {
      this.#held.push({ subscriptionId: subscription.subscriptionId, params })
      return
    }
    for (const event of events) {
      const seq = Number(
        event !== null && typeof event === 'object' ? (event as Record<string, unknown>)['seq'] : NaN,
      )
      subscription.delivered.push({
        seq: Number.isFinite(seq) ? seq : -1,
        bytes: Buffer.byteLength(JSON.stringify(event)),
      })
    }
    this.#notifyNow('agent.events', params)
  }

  /** Bytes delivered to this subscription but not yet acknowledged. */
  #unackedBytesOf(subscription: FakeSubscriptionRecord): number {
    return subscription.delivered.reduce((sum, entry) => sum + entry.bytes, 0)
  }

  /** The window itself: the protocol constant unless the fixture overrides it. */
  #unackedWindow(): number {
    return this.#agent().unackedBytes ?? remoteLimits.unackedBytes
  }

  /** Re-offers every batch held for `subscriptionId`, oldest first. */
  #flushHeld(subscriptionId: string): void {
    const mine = this.#held.filter((entry) => entry.subscriptionId === subscriptionId)
    if (mine.length === 0) return
    this.#held = this.#held.filter((entry) => entry.subscriptionId !== subscriptionId)
    for (const entry of mine) this.#deliverEvents(entry.params)
  }

  /** Drop pending entries whose socket is already gone (a client-side hangup). */
  #healPending(): void {
    this.#pending = this.#pending.filter(({ socket }) => socket.readyState === WebSocket.OPEN)
  }

  // -------------------------------------------------------------------------
  // Uploads and attachment presence (#306)
  // -------------------------------------------------------------------------

  /** One binary chunk: validate offset continuity, stage the bytes, ack. */
  #receiveUpload(chunk: UploadChunk): void {
    const requestId = chunk.requestId
    const upload = this.#uploads.get(chunk.uploadId)
    this.#uploadInFlight += 1
    if (this.#uploadInFlight > this.#maxUploadInFlight) this.#maxUploadInFlight = this.#uploadInFlight
    const emit = (params: Record<string, unknown>): void => {
      this.#uploadInFlight -= 1
      this.#notifyNow('agent.uploads.ack', { requestId, ...params })
    }
    const delay = this.#options.uploadAckDelayMs
    const ack = (params: Record<string, unknown>): void => {
      if (delay === undefined || delay <= 0) emit(params)
      else setTimeout(() => emit(params), delay)
    }
    if (upload === undefined) {
      ack({ ok: false, error: { reason: 'NOT_FOUND', message: 'Upload not found' } })
      return
    }
    const offset = Number(chunk.offset)
    if (!Number.isSafeInteger(offset) || offset !== upload.offset || chunk.bytes.length === 0) {
      ack({ ok: false, error: { reason: 'CONFLICT', message: 'Invalid upload chunk or offset' } })
      return
    }
    const persistent = this.#uploadAckFailEveryFrom
    if (persistent !== undefined && this.#uploadAckSuccesses >= persistent.count) {
      ack({ ok: false, error: persistent.failure })
      return
    }
    const failure = this.#uploadAckFailure
    if (failure !== undefined) {
      this.#uploadAckFailure = undefined
      ack({ ok: false, error: failure })
      return
    }
    const after = this.#uploadAckFailAfter
    if (after !== undefined && this.#uploadAckSuccesses >= after.count) {
      this.#uploadAckFailAfter = undefined
      ack({ ok: false, error: after.failure })
      return
    }
    this.#uploadAckSuccesses += 1
    chunk.bytes.forEach((byte, index) => {
      upload.bytes[offset + index] = byte
    })
    // The chunk is STAGED, then the link dies before its ack can be delivered:
    // the peer keeps the bytes, the client never learns they landed, and the
    // resume has a committed prefix to skip (#327). Deterministic by
    // construction — no timer races the client's next action.
    const dropAfter = this.#dropAfterUploadChunks
    if (dropAfter !== undefined && this.#uploadAckSuccesses >= dropAfter) {
      this.#dropAfterUploadChunks = undefined
      upload.offset = offset + chunk.bytes.length
      this.#uploadInFlight -= 1
      this.injectClose(1011, 'upload link drop')
      return
    }
    upload.offset = offset + chunk.bytes.length
    ack({
      ok: true,
      uploadId: chunk.uploadId,
      writerEpoch: upload.writerEpoch,
      committedOffset: String(upload.offset),
    })
  }

  #uploadOf(uploadId: string): FakeUpload {
    const upload = this.#uploads.get(uploadId)
    if (upload === undefined) {
      throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Upload not found' })
    }
    return upload
  }

  #uploadSnapshot(upload: FakeUpload): Record<string, unknown> {
    return {
      uploadId: upload.uploadId,
      state: upload.state,
      committedOffset: String(upload.offset),
      writerEpoch: upload.writerEpoch,
      checksumAlgorithm: 'sha256',
      ...(upload.sha256 === undefined ? {} : { sha256: upload.sha256 }),
      ...(upload.failureCode === undefined ? {} : { failureCode: upload.failureCode }),
      expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
    }
  }

  #uploadSnapshotOrThrow(uploadId: string): Record<string, unknown> {
    return this.#uploadSnapshot(this.#uploadOf(uploadId))
  }

  #handleUploadPrepare(params: Record<string, unknown>): Record<string, unknown> {
    const uploadId = String(params['uploadId'] ?? '')
    const existing = this.#uploads.get(uploadId)
    if (existing !== undefined) return this.#uploadSnapshot(existing)
    const byteLength = Number(params['byteLength'])
    if (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > 1024 ** 3) {
      throw new FakeRpcError({ reason: 'INVALID_ARGUMENT', message: 'Invalid byteLength' })
    }
    const upload: FakeUpload = {
      uploadId,
      filename: String(params['filename'] ?? ''),
      mediaType: String(params['mediaType'] ?? ''),
      byteLength,
      bytes: Buffer.alloc(byteLength),
      writerEpoch: '0',
      offset: 0,
      state: 'receiving',
    }
    this.#uploads.set(uploadId, upload)
    return this.#uploadSnapshot(upload)
  }

  #handleUploadComplete(params: Record<string, unknown>): Record<string, unknown> {
    const upload = this.#uploadOf(String(params['uploadId'] ?? ''))
    if (upload.offset !== upload.byteLength) {
      throw new FakeRpcError({ reason: 'CONFLICT', message: 'Upload is incomplete' })
    }
    upload.sha256 = createHash('sha256').update(upload.bytes).digest('hex')
    const expected = params['expectedSha256']
    const verificationFailure = this.#nextVerificationFailure
    this.#nextVerificationFailure = undefined
    if (typeof expected === 'string' && expected !== upload.sha256) {
      upload.state = 'failed'
      upload.failureCode = 'CHECKSUM_MISMATCH'
    } else if (verificationFailure !== undefined) {
      upload.state = 'failed'
      upload.failureCode = verificationFailure
    } else {
      upload.state = 'ready'
    }
    if (this.#dropOnUploadComplete) {
      this.#dropOnUploadComplete = false
      this.injectClose(1011, 'upload complete link drop')
    }
    return this.#uploadSnapshot(upload)
  }

  /**
   * The real resume: the writer epoch is a capability, so a resume carrying a
   * stale one is refused rather than allowed to write into a newer writer's
   * stream. The snapshot's `committedOffset` is the resume point.
   */
  #handleUploadResume(params: Record<string, unknown>): Record<string, unknown> {
    const upload = this.#uploadOf(String(params['uploadId'] ?? ''))
    // A peer that ROTATED its writer (see `reportUploadWriterEpochOnGet`) accepts
    // the epoch it now reports, so a client that ignored the change would resume
    // straight onto a different writer — the case the client's guard exists for.
    const accepted = this.#uploadGetEpoch ?? upload.writerEpoch
    if (params['expectedWriterEpoch'] !== accepted) {
      throw new FakeRpcError({ reason: 'CONFLICT', message: 'Writer epoch changed' })
    }
    this.#uploadResumes.push(params)
    return this.#uploadSnapshot(upload)
  }

  #handleUploadCancel(params: Record<string, unknown>): Record<string, unknown> {
    if (this.#uploadInFlight > 0) this.#cancelWithUploadsInFlight += 1
    this.#uploadOf(String(params['uploadId'] ?? ''))
    this.#uploads.delete(String(params['uploadId'] ?? ''))
    this.#uploadCancelCount += 1
    return { cancelled: true }
  }

  #handleAttachmentsPresent(params: Record<string, unknown>): Record<string, unknown> {
    const failure = this.#presentFailure
    if (failure !== undefined) {
      this.#presentFailure = undefined
      throw new FakeRpcError(failure)
    }
    this.#presented.push(params)
    return { accepted: this.#options.presentAccepted ?? true }
  }

  #handleSocket(socket: WebSocket, identity: Uint8Array): void {
    const controller = new AbortController()
    const stream = new RemoteSocketStream(toRemoteSocket(socket), componentLogger.forComponent('fake'), 'inbound')
    // Registered until the handshake completes, so a drop DURING the handshake
    // can abort this controller and terminate this socket. Stale entries from
    // earlier dials are pruned first.
    this.#healPending()
    const pending: PendingHandshake = { socket, controller }
    this.#pending.push(pending)
    const unpending = (): void => {
      this.#pending = this.#pending.filter((entry) => entry !== pending)
    }
    // The client may hang up before the hold elapses; stop keeping the entry.
    socket.on('close', unpending)
    // The socket is already counted as accepted; `handshakeDelayMs` holds the
    // handshake itself back so a test can close a connection at a point that is
    // genuinely mid-handshake on any machine speed.
    const begin = async (): Promise<Awaited<ReturnType<typeof acceptSecureChannel>>> => {
      const delay = this.#options.handshakeDelayMs
      if (delay !== undefined && delay > 0) {
        // `dropConnections()` and `stop()` reach a held socket through
        // `#pending` and abort THIS controller. The hold itself just waits out
        // its deadline — an aborted hold is caught by the check below, so a
        // dropped socket is never served even if the timer runs long.
        await new Promise((resolve) => setTimeout(resolve, delay))
      }
      // Aborted during (or before) the hold: abandon the handshake instead of
      // starting one the caller has already walked away from. Without this the
      // held socket would complete its handshake after the drop and be counted.
      if (controller.signal.aborted) throw new Error('handshake abandoned before accept')
      return acceptSecureChannel(stream, {
        identity,
        logger: componentLogger,
        protocolVersions: this.#options.protocolVersions ?? DEFAULT_PROTOCOL_VERSIONS,
        signal: controller.signal,
      })
    }
    void begin()
      .then((channel) => {
        socket.off('close', unpending)
        unpending()
        this.#connectionCount += 1
        const live: LiveConnection = {
          socket,
          channel,
          controller,
          hello: false,
          authenticated: false,
          arrivals: [],
        }
        this.#live.push(live)
        void this.#serve(live)
      })
      .catch(() => {
        // Handshake failed (pin mismatch, bad prelude, abort): the transport
        // already tore the socket down; nothing to record beyond socketCount.
        socket.off('close', unpending)
        unpending()
      })
  }

  async #serve(live: LiveConnection): Promise<void> {
    try {
      for (;;) {
        const frame = await live.channel.read()
        // A binary upload chunk is NOT a JSON-RPC frame: it carries no method
        // and no id, so the dispatch path cannot see it (#306). `channel.read`
        // already decoded it from the transport's binary record form.
        if (isUploadChunk(frame)) {
          this.#receiveUpload(frame as UploadChunk)
          continue
        }
        if (typeof frame === 'object' && frame !== null) {
          // Dispatch without awaiting: a delayed handler must not stall the loop.
          void this.#dispatch(live, frame as Record<string, unknown>)
        }
      }
    } catch {
      // Channel closed; RemoteSocketStream already cleaned the socket up.
    } finally {
      this.#live = this.#live.filter((entry) => entry !== live)
    }
  }

  async #dispatch(live: LiveConnection, frame: Record<string, unknown>): Promise<void> {
    // `#serve` does NOT await this (a slow handler must not stall the read
    // loop), so any rejection here would escape as an unhandled one and fail
    // the suite. A hook or handler that throws has answered nothing: the frame
    // still counts as "arrived, counted, never answered", which is the peer-side
    // face the request already had. The in-flight slot is released by the
    // finally below in every case.
    try {
      await this.#dispatchFrame(live, frame)
    } catch (error) {
      // Diagnostics ONLY: method name + error constructor name — never the
      // message (it can carry frame text, and the contract suite asserts
      // nothing of the sort leaks into console output).
      console.warn(
        `fakeCherry: dispatch of ${String(frame.method)} rejected with ${error instanceof Error ? error.constructor.name : typeof error}; answered nothing`,
      )
    }
  }

  async #dispatchFrame(live: LiveConnection, frame: Record<string, unknown>): Promise<void> {
    if (typeof frame.method !== 'string' || frame.id === undefined) return
    const method = frame.method
    const params = parseParams(method, frame.params)
    this.#countArrival(method)
    // PASSIVE observers run FIRST, and never change the frame's fate: a hook
    // that wants to consume the frame is a `beforeNextCall`/`alwaysBeforeCall`
    // one (those return below without answering).
    this.#arrivalObservers.get(method)?.()
    if (method === 'connection.hello' && Array.isArray(params?.['protocolVersions'])) {
      this.#lastHelloProtocolVersions = [...(params['protocolVersions'] as number[])]
    }

    this.#inFlight += 1
    if (this.#inFlight > this.#maxInFlight) this.#maxInFlight = this.#inFlight
    // A hook that THROWS must still release the slot, so the hook sits INSIDE
    // the try: the frame arrived and was counted, and the finally below owns
    // the decrement for every exit path, hooks included. (The throw itself is
    // absorbed by `#dispatch`, leaving the request unanswered.)
    try {
      // Runs BEFORE the handler answers, so a hook that drops the link leaves
      // the request genuinely IN FLIGHT: arrived, counted, never answered.
      const before = this.#beforeNextCall.get(method)
      const always = this.#alwaysBeforeCall.get(method)
      if (before !== undefined || always !== undefined) {
        if (before !== undefined) this.#beforeNextCall.delete(method)
        ;(before ?? always)?.()
        return
      }
      if (await this.#rateLimited(live, frame, method)) return // the refusal IS the answer

      if (method === 'connection.ping' && this.#dropPings) {
        // Accepted, counted, never answered: the client's silence window judges.
        return
      }

      if (params === undefined) {
        await this.#reply(live, frame.id, undefined, {
          reason: 'INVALID_CONNECTION_STATE',
          message: `malformed params for ${method}`,
        })
        return
      }

      try {
        const result = await this.#handleMethod(live, method, params)
        const lose = this.#loseNextReply.get(method)
        if (lose !== undefined) {
          this.#loseNextReply.delete(method)
          lose()
          return
        }
        await this.#reply(live, frame.id, result)
      } catch (error) {
        if (error instanceof FakeMethodNotFoundError) {
          await this.#replyMethodNotFound(live, frame.id)
          return
        }
        const failure =
          error instanceof FakeRpcError ? error.failure : { reason: 'INTERNAL', message: String(error) }
        await this.#reply(live, frame.id, undefined, failure)
      }
    } finally {
      this.#inFlight -= 1
    }
  }

  async #handleMethod(
    live: LiveConnection,
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const delay = this.#methodDelayMs.get(method) ?? this.#requestDelayMs ?? this.#options.requestDelayMs
    if (delay !== undefined) await sleep(delay)
    // The desktop wraps EVERY `agent.*` face in `requireAgent()` →
    // `requireCapability('agent')` (RemoteConnection.ts:50-52, 198-204), so the
    // whole namespace is unreachable before the socket authenticates AND holds
    // the grant the pairing approved. One check here, not one per handler,
    // which is also what a face added later inherits.
    //
    // An `agent.*` NAME this switch does not route still gets this verdict,
    // where the desktop answers method-not-found without looking at the
    // connection. That is STRICTER than the peer, never more permissive: it
    // cannot turn a broken client green.
    if (method.startsWith('agent.')) this.#requireAgent(live)
    switch (method) {
      case 'connection.hello':
        return this.#handleHello(live)
      case 'connection.authenticate': {
        // The real desktop refuses a second authenticate on a live socket
        // (RemoteConnection.ts: `if (this.authentication) throw …`), and the
        // pairing approval is the OTHER door into that state. Without this the
        // fake accepted a re-authenticate the desktop would have rejected.
        this.#requireUnauthenticated(live)
        const result = this.#handleAuthenticate(live, params)
        // Only an ISSUED token authenticates the socket: a refused
        // authenticate (authenticateFailure) leaves the connection where the
        // real peer's `this.authentication` would be — unset.
        live.authenticated = true
        // …and the session carries the approved grants with it, so the two
        // doors into this state (issue #183) cannot disagree about either.
        live.grants = this.#approvedDomains()
        return result
      }
      case 'connection.refresh':
        return this.#handleRefresh(live)
      case 'connection.endpoints':
        return await this.#handleEndpoints(live, params)
      case 'connection.ping':
        // The desktop's ping handler starts with `requireHello()`
        // (RemoteConnection.ts:111-114). Answering an un-greeted socket here was
        // the last divergence of this class in the fake (issue #192).
        this.#requireHello(live)
        return {
          nonce: params['nonce'],
          serverTime: new Date(Date.now() + (this.#options.serverClockOffsetMs ?? 0)).toISOString(),
        }
      case 'pairing.claim':
        return this.#handlePairingClaim(params, live)
      case 'pairing.get':
        return this.#handlePairingGet(params, live)
      case 'configuration.export.prepare':
        return this.#handleExportPrepare(live)
      case 'configuration.export.read':
        return this.#handleExportRead(live, params)
      case 'agent.sessions.subscribe':
        return this.#handleAgentSubscribe(params)
      case 'agent.agents.list':
      case 'agent.workspaces.list':
      case 'agent.sessions.list':
      case 'agent.sessions.get':
      case 'agent.messages.list':
      case 'agent.parts.list':
      case 'agent.content.read':
      case 'agent.avatars.read':
      case 'agent.tasks.list':
      case 'agent.tasks.get':
      case 'agent.tasks.runs.list':
      case 'agent.tasks.runs.get':
      case 'agent.models.list':
        return await this.#handleRead(method, params)
      case 'agent.sessions.create':
      case 'agent.messages.send':
      case 'agent.executions.cancel':
      case 'agent.interactions.list':
      case 'agent.interactions.get':
      case 'agent.interactions.respond':
      case 'agent.commands.get':
        return this.#handleCommand(method, params)
      case 'agent.checkpoints.read':
        return await this.#handleCheckpointRead(params)
      case 'agent.subscriptions.activate':
        return this.#handleActivate(params)
      case 'agent.subscriptions.ack':
        return this.#handleAck(params)
      case 'agent.subscriptions.close':
        return this.#handleClose(params)
      case 'agent.uploads.prepare':
        return this.#handleUploadPrepare(params)
      case 'agent.uploads.get': {
        const snapshot = this.#uploadSnapshotOrThrow(String(params['uploadId'] ?? ''))
        if (this.#uploadGetEpoch !== undefined) snapshot['writerEpoch'] = this.#uploadGetEpoch
        if (this.#dropOnUploadGet) {
          this.#dropOnUploadGet = false
          this.injectClose(1011, 'upload get link drop')
        }
        return snapshot
      }
      case 'agent.uploads.complete':
        return this.#handleUploadComplete(params)
      case 'agent.uploads.resume':
        return this.#handleUploadResume(params)
      case 'agent.uploads.cancel':
        return this.#handleUploadCancel(params)
      case 'agent.attachments.present':
        return this.#handleAttachmentsPresent(params)
      default:
        // A method this peer never REGISTERED answers `-32601` with no `data`
        // (`json-rpc-2.0`'s `createMethodNotFoundResponse`) — NOT a classified
        // `NOT_FOUND`, which carries a `reason` a client could mistake for a
        // capability verdict about something else (#383).
        throw new FakeMethodNotFoundError(method)
    }
  }

  /** The real desktop's gate: pairing/authenticate/refresh require a confirmed hello. */
  #requireHello(live: LiveConnection): void {
    if (!live.hello) {
      throw new FakeRpcError({ reason: 'INVALID_CONNECTION_STATE', message: 'Hello is required' })
    }
  }

  /**
   * The desktop's OTHER connection-state gate: both faces that establish
   * authentication refuse to run on a socket that already has it
   * (`RemoteConnection.ts`'s `connection.authenticate` and `pairing.claim`
   * handlers, same `INVALID_CONNECTION_STATE` and message).
   */
  #requireUnauthenticated(live: LiveConnection): void {
    if (live.authenticated) {
      throw new FakeRpcError({
        reason: 'INVALID_CONNECTION_STATE',
        message: 'Connection is already authenticated',
      })
    }
  }

  /**
   * The desktop's `requireAuthentication(refresh)` as far as this fake models
   * it (`RemoteConnection.ts:209-219`): hello first, then the authenticated
   * state. The real helper ALSO judges token expiry (with the refresh grace)
   * and re-reads the grant, which the fake does not model: its token ledger is
   * observation only and its sockets carry no expiry.
   */
  #requireAuthentication(live: LiveConnection): void {
    this.#requireHello(live)
    if (!live.authenticated) {
      // The real `requireAuthentication` wording (RemoteConnection.ts:212).
      throw new FakeRpcError({ reason: 'UNAUTHENTICATED', message: 'Device authentication is required' })
    }
  }

  /**
   * The desktop's `requireAgent()` → `requireCapability('agent')`
   * (`RemoteConnection.ts:198-204`), in its own order: the authenticated state
   * FIRST, then the grant the pairing approved. A socket authenticated for a
   * device the desktop approved no `agent` capability for is FORBIDDEN here,
   * where the fake used to answer every face (issue #194).
   */
  #requireAgent(live: LiveConnection): void {
    this.#requireCapability(live, 'agent')
  }

  /**
   * The desktop's `requireCapability(domain)` (`RemoteConnection.ts:198-204`), in
   * its own order: the authenticated state FIRST, then the grant the pairing
   * approved for THAT domain. Every capability-gated face goes through here —
   * the `agent.*` namespace and `connection.endpoints` alike.
   */
  #requireCapability(live: LiveConnection, domain: string): void {
    this.#requireAuthentication(live)
    // `?? []`: an authenticated socket with no recorded grants is judged
    // UNGRANTED. Fail-closed — the alternative (`?? ['agent']`) would answer a
    // socket whose door forgot to record, which is the bug this gate exists for.
    if (!(live.grants ?? []).includes(domain)) {
      throw new FakeRpcError({ reason: 'FORBIDDEN', message: 'Capability was not approved during pairing' })
    }
  }

  /**
   * The domains this peer's pairing approved — the `authorization.grants` the
   * desktop returns from `pairing.get` and re-reads on every
   * `requireAuthentication` (answering GRANT_REVOKED when it changed) — that
   * re-read is what the fake does not model. Callers SNAPSHOT the value onto the
   * socket (or into a reply); nothing here reads the live socket. Read from the
   * option so both doors agree
   * and `approvedGrants: []` is representable.
   */
  #approvedDomains(): readonly string[] {
    return this.#options.approvedGrants ?? ['agent']
  }

  /** The reply's grant records, from the same domains the socket is judged on. */
  #grantRecords(): { domain: string; grantId: string }[] {
    return this.#approvedDomains().map((domain) => ({ domain, grantId: `grant-${domain}` }))
  }

  #handleHello(live: LiveConnection): Record<string, unknown> {
    // Injected refusal FIRST: the peer never reads the echo at all, which is
    // the same wire shape as a real version rejection (one structured failure,
    // the session then unusable).
    if (this.#helloFailure !== undefined) throw new FakeRpcError(this.#helloFailure)
    const offered = [...live.channel.offeredVersions]
    this.#offeredVersionsAtHello = offered
    const echoed = this.#lastHelloProtocolVersions
    // Ruling: the peer compares the hello echo against the prelude offer
    // INDEX BY INDEX (length and position). Set equality is not enough — a
    // permuted echo must fail even though it holds the same set.
    this.#helloEchoMatchesOffer =
      echoed !== undefined && echoed.length === offered.length && echoed.every((v, i) => v === offered[i])
    if (!this.#helloEchoMatchesOffer) {
      throw new FakeRpcError({
        reason: 'INVALID_CONNECTION_STATE',
        message: 'hello protocolVersions must equal the handshake offer element-wise',
      })
    }
    live.hello = true
    const hello = this.#options.hello ?? {}
    const reply = {
      protocolVersion: live.channel.protocolVersion,
      // The paged-message capability: a hello capability BIT, unconditional on
      // desktop 2.1.8, absent through 2.1.7 (issue #105). Placed BEFORE the
      // forward-compatibility spread because the mutable knob is the truth: a
      // fixture that only lists the capability under `hello.capabilities` is
      // seeded from it in the constructor, and a later
      // `advertiseMessageSummaries()` must be able to REMOVE it.
      ...(this.#messageSummaries === undefined ? {} : { agentMessageSummariesVersion: this.#messageSummaries }),
      // Unknown-to-the-client support fields ride HERE, where the real peer's
      // loose object puts them (see `FakeHelloOptions.capabilities`) — except a
      // fixture-supplied copy of the capability, which would otherwise defeat
      // `advertiseMessageSummaries(undefined)`.
      ...(hello.capabilities === undefined
        ? {}
        : Object.fromEntries(
            Object.entries(hello.capabilities).filter(([key]) => key !== 'agentMessageSummariesVersion'),
          )),
      // The real desktop advertises its WHOLE `remoteLimits` map in hello, so
      // the fake advertises the same window it enforces (issue #212): a
      // fixture that narrows `agent.unackedBytes` cannot drift from the limit
      // the client reads.
      ...(hello.omitLimits ? {} : { limits: { unackedBytes: this.#unackedWindow(), ...hello.limits } }),
      ...(hello.omitHeartbeatMs ? {} : { heartbeatMs: hello.heartbeatMs ?? 20_000 }),
    }
    this.#lastHelloReply = reply
    return reply
  }

  #handleAuthenticate(live: LiveConnection, params: Record<string, unknown>): Record<string, unknown> {
    this.#authenticateAttempts.push({
      deviceId: params['deviceId'],
      accessToken: params['accessToken'] as string | undefined,
    })
    // The desktop's `authenticate()` helper runs `requireHello()` before it
    // looks at grants or the token (RemoteConnection.ts:84) — the handler's
    // already-authenticated check happened in the dispatch arm, above.
    this.#requireHello(live)
    // The desktop looks the APPROVAL up before it looks at the token
    // (RemoteConnection.ts:85-90), so an unapproved device is refused here, not
    // by the token gate below — and nothing is minted (issue #191).
    if (this.#approvedDeviceIds !== undefined && !this.#approvedDeviceIds.includes(params['deviceId'] as string)) {
      throw new FakeRpcError({ reason: 'UNAUTHENTICATED', message: 'Device has no approved capabilities' })
    }
    // A stored token the peer no longer accepts. The desktop's
    // `tokens.validate` refuses the TOKEN, never the reconnect: the same call
    // without it is answered (and issues a fresh one). The desktop's own test
    // is `if (accessToken)`, and the params schema already refuses the empty
    // string, so PRESENCE is that test at this face.
    if (this.#staleAccessToken && params['accessToken'] !== undefined) {
      throw new FakeRpcError({ reason: 'TOKEN_EXPIRED', message: 'Device token expired' })
    }
    if (this.#authenticateFailure !== undefined) throw new FakeRpcError(this.#authenticateFailure)
    const token = this.#issueToken()
    return {
      // The reply's grants are the domains this socket will be judged on — one
      // source, so an `approvedGrants: ['configuration']` peer cannot answer
      // `agent` here and then deny it on the next call.
      authorization: { grants: this.#grantRecords() },
      accessToken: token.token,
      expiresAt: new Date(token.expiresAt).toISOString(),
      deviceId: params['deviceId'],
    }
  }

  /**
   * `connection.endpoints` (issue #143), with the desktop's own three gates in
   * the desktop's order: hello, then authentication, then the DOMAIN's
   * capability (`RemoteConnection.ts` → `requireCapability(domain)`).
   */
  /**
   * `configuration.export.prepare` (`RemoteConnection.ts:131-139`): the
   * capability gate, then the size ceiling, then one stored export per
   * connection. The ceiling is judged on the BYTES, so a test can lower
   * {@link FakeConfigurationExportOptions.limitBytes} instead of building the
   * real 32 MiB.
   */
  #handleExportPrepare(live: LiveConnection): Record<string, unknown> {
    this.#requireCapability(live, 'configuration')
    const options = this.#options.configurationExport ?? {}
    const bytes = Buffer.from(options.payload ?? DEFAULT_CONFIGURATION_EXPORT, 'utf8')
    // Clamped: the knob may only LOWER the peer's fixed ceiling, never raise it.
    const limit = Math.min(options.limitBytes ?? remoteLimits.globalCheckpointBytes, remoteLimits.globalCheckpointBytes)
    if (bytes.length > limit) {
      throw new FakeRpcError({
        reason: 'RESOURCE_EXHAUSTED',
        message: 'Configuration export exceeds the size limit',
      })
    }
    const exportId = randomUUID()
    live.exported = { exportId, bytes, expiresAt: Date.now() + (options.ttlMs ?? remoteLimits.checkpointMs) }
    return {
      exportId,
      byteLength: String(bytes.length),
      sha256: createHash('sha256').update(bytes).digest('hex'),
    }
  }

  /**
   * `configuration.export.read` (`RemoteConnection.ts:140-160`): the same
   * capability gate FIRST (before the id is even looked at), then the desktop's
   * two NOT_FOUND verdicts, then the slice.
   */
  #handleExportRead(live: LiveConnection, params: Record<string, unknown>): Record<string, unknown> {
    this.#requireCapability(live, 'configuration')
    const exported = live.exported
    const offset = String(params['offset'])
    if (exported === undefined || exported.exportId !== params['exportId'] || exported.expiresAt <= Date.now()) {
      throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Configuration export expired' })
    }
    if (BigInt(offset) > BigInt(exported.bytes.length)) {
      throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Offset exceeds export length' })
    }
    const bytes = exported.bytes.subarray(Number(offset), Number(offset) + Number(params['maxBytes']))
    return {
      exportId: exported.exportId,
      offset,
      nextOffset: String(Number(offset) + bytes.length),
      dataBase64: bytes.toString('base64'),
      eof: Number(offset) + bytes.length === exported.bytes.length,
    }
  }

  async #handleEndpoints(
    live: LiveConnection,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    // `connection.endpoints` is `requireCapability(domain)` for the REQUESTED
    // domain (RemoteConnection.ts:107-112), not an agent-only face: the fake
    // hardcoded `domain === 'agent'` while grants were fixed, which became a
    // lie once `approvedGrants` made them configurable (issue #194). The desktop
    // re-checks the same capability after `getEndpoints()`; that second check is
    // unmodeled because nothing here can change grants mid-call.
    this.#requireCapability(live, params['domain'] as string)
    const options = this.#options.endpoints ?? {}
    if (options.failure !== undefined) throw new FakeRpcError(options.failure)
    if (options.hang === true) await new Promise<never>(() => {})
    const desktopIdentity = await this.identityId
    if (options.answer !== undefined) return options.answer(desktopIdentity) as Record<string, unknown>
    return {
      desktopIdentity: options.desktopIdentity ?? desktopIdentity,
      endpoints: (options.endpoints ?? []).map((endpoint) => ({
        host: endpoint.host,
        port: endpoint.port,
        security: endpoint.security ?? 'ws',
      })),
      ...(options.relay === undefined ? {} : { relay: options.relay }),
    }
  }

  #handleRefresh(live: LiveConnection): Record<string, unknown> {
    // The desktop runs `requireAuthentication(true)` before `authenticate()`,
    // so an unauthenticated socket is refused BEFORE the mint — and before
    // this ledger records anything.
    this.#requireAuthentication(live)
    this.#refreshCalls.push(Date.now())
    if (this.#refreshFailure !== undefined) throw new FakeRpcError(this.#refreshFailure)
    const token = this.#issueToken()
    return {
      // Same source as authenticate's reply (and as the socket's own grants):
      // a refresh re-issues the SAME authorization the desktop re-read.
      authorization: { grants: this.#grantRecords() },
      accessToken: token.token,
      expiresAt: new Date(token.expiresAt).toISOString(),
    }
  }

  #issueToken(): IssuedToken {
    const at = Date.now() + (this.#options.serverClockOffsetMs ?? 0)
    const issued: IssuedToken = {
      token: `tok-${randomUUID()}`,
      at,
      expiresAt: at + (this.#options.tokenTtlMs ?? 600_000),
    }
    this.#tokenIssues.push(issued)
    return issued
  }

  /**
   * `pairing.claim` — the minimal claim face: while the claim is held it is
   * SCOPED TO ITS CLAIMING PEER (ruling 5), so a second, unauthenticated
   * connection to the same pairing invitation cannot claim it.
   *
   * The receipt carries ONLY claimId/verificationCode/expiresAt, exactly like
   * the real desktop: device identity and grants come from the approved
   * `pairing.get` branch alone.
   */
  #handlePairingClaim(params: Record<string, unknown>, live: LiveConnection): Record<string, unknown> {
    // The real desktop answers INVALID_CONNECTION_STATE without a confirmed
    // hello; the pairing client must therefore run the hello face too.
    this.#requireHello(live)
    // …and it refuses to CLAIM on a socket that is already authenticated
    // (pairing after a successful authenticate is not a pairing flow).
    this.#requireUnauthenticated(live)
    // The injected failure rides AFTER the hello gate, exactly like
    // authenticate's/refresh's: the stage it models is a REACHABLE peer
    // refusing the claim, not a broken handshake.
    if (this.#pairingClaimFailure !== undefined) throw new FakeRpcError(this.#pairingClaimFailure)
    const claimedBy = this.#claimPeerIdentity
    if (claimedBy !== undefined && claimedBy !== live.channel.remoteIdentity) {
      throw new FakeRpcError({ reason: 'CONFLICT', message: 'Invitation already claimed' })
    }
    this.#claimPeerIdentity = live.channel.remoteIdentity
    this.#lastClaim = { ...params }
    this.#verificationCode ??= String(randomInt(1_000_000)).padStart(6, '0')
    this.#expiresAt ??= new Date(Date.now() + INVITATION_MS).toISOString()
    return {
      claimId: CLAIM_ID,
      verificationCode: this.#verificationCode,
      expiresAt: this.#expiresAt,
    }
  }

  /**
   * `pairing.get` — `pending` for `pairingGetPendingPolls` calls, then the
   * configured terminal state. The approved branch is the ONLY source of
   * deviceId/grants/accessToken.
   */
  #handlePairingGet(params: Record<string, unknown>, live: LiveConnection): Record<string, unknown> {
    this.#requireHello(live)
    if (params['claimId'] !== CLAIM_ID) {
      throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'unknown claimId' })
    }
    this.#getStates.push('pending')
    const decision = this.#options.pairingDecision
    const pendingPolls = this.#options.pairingGetPendingPolls ?? 0
    if (decision === undefined || this.#getStates.length <= pendingPolls) return { status: 'pending' }
    if (decision !== 'approved') {
      this.#getStates[this.#getStates.length - 1] = decision
      return { status: decision }
    }
    this.#getStates[this.#getStates.length - 1] = 'approved'
    this.#approvedDeviceId ??= `dev-${randomUUID()}`
    const token = this.#issueToken()
    this.#issuedAccessToken = token.token
    this.#approvedTokenExpiresAt = this.#options.pairingApprovedExpiresAt ?? new Date(token.expiresAt).toISOString()
    const grants = this.#grantRecords()
    // The approved branch AUTHENTICATES the socket, exactly like the desktop's
    // `pairing.get` → `authenticate(result.deviceId)` — which is what makes a
    // capability-gated call legal on the pairing socket. Set before the reply:
    // the client may issue its next request the moment this answer lands.
    live.authenticated = true
    // The grants the reply hands out are the ones this socket will be judged
    // against, from the same source — the desktop's `authenticate()` stores the
    // authorization it just returned.
    live.grants = this.#approvedDomains()
    return {
      status: 'approved',
      deviceId: this.#approvedDeviceId,
      authorization: { grants },
      accessToken: token.token,
      expiresAt: this.#approvedTokenExpiresAt,
    }
  }

  #countArrival(method: string): void {
    this.#requestCount += 1
    this.#requestTimestamps.push(Date.now())
    this.#methodCounts.set(method, (this.#methodCounts.get(method) ?? 0) + 1)
    if (method.startsWith('agent.')) {
      this.#agentCallSequence.push(method)
      this.#agentCallTimestamps.push({ method, at: Date.now() })
    }
  }

  // -------------------------------------------------------------------------
  // Agent face (Task 7) — ported from the real peer
  // -------------------------------------------------------------------------

  #agent(): FakeAgentOptions {
    return this.#options.agent ?? {}
  }

  /**
   * `agent.sessions.subscribe`, faithful to `AgentSubscriptions.subscribe`:
   * a same-session subscription that is NOT in `reset` phase is CONFLICT, the
   * cap is `subscriptionLimit` (RESOURCE_EXHAUSTED beyond it), and the mode is
   * decided by the requested cursor — absent / epoch-changed / ahead of the
   * watermark / evicted past `firstRetainedSeq` all fall to `checkpoint`.
   */
  #handleAgentSubscribe(params: Record<string, unknown>): Record<string, unknown> {
    const sessionId = params['sessionId'] as string
    const cursor = params['cursor'] as AgentCursor | undefined

    // Injected refusal: the peer answers EVERY subscribe with this reason for
    // as long as it is set. Models a desktop whose allowance is exhausted for
    // reasons the client cannot see, so a recovery that re-subscribes has no
    // route back and must say so rather than retry forever.
    if (this.#refuseSubscriptionsWith !== undefined) {
      const reason = this.#refuseSubscriptionsWith
      this.#subscribeCalls.push({ sessionId, cursor, mode: 'error', reason })
      throw new FakeRpcError({ reason, message: `Subscribe refused (${reason})` })
    }

    for (const existing of this.#subscriptions.values()) {
      if (existing.sessionId === sessionId && existing.phase !== 'reset') {
        this.#subscribeCalls.push({ sessionId, cursor, mode: 'error', reason: 'CONFLICT' })
        throw new FakeRpcError({
          reason: 'CONFLICT',
          message: 'Session already has a subscription on this connection',
        })
      }
    }
    const limit = this.#agent().subscriptionLimit ?? remoteLimits.subscriptions
    if (this.#subscriptions.size >= limit) {
      this.#subscribeCalls.push({ sessionId, cursor, mode: 'error', reason: 'RESOURCE_EXHAUSTED' })
      throw new FakeRpcError({ reason: 'RESOURCE_EXHAUSTED', message: 'Too many subscriptions' })
    }

    const subscriptionId = randomUUID()
    const currentSeq = this.#watermark
    const firstRetained = this.#agent().firstRetainedSeq ?? 1
    const reason = this.#agent().forceCheckpointMode
      ? 'forced checkpoint'
      : cursor === undefined
        ? 'no cursor'
        : cursor.sessionId !== sessionId || cursor.streamEpoch !== this.#journalEpoch
          ? 'epoch changed'
          : Number(cursor.seq) > currentSeq
            ? 'cursor ahead of watermark'
            : Number(cursor.seq) + 1 < firstRetained
              ? 'replay window evicted'
              : undefined

    if (cursor !== undefined && reason === undefined) {
      // PREPARED, like the checkpoint arm and like the real peer: `subscribe`
      // never activates. Until `agent.subscriptions.activate` commits the
      // cursor the caller applied, the pump sends nothing — and what it sends
      // afterwards is `eventsAfter(cursorSeq)`, the suffix between the REQUESTED
      // cursor and the watermark. A client that installs the descriptor's
      // high watermark therefore never sees that suffix at all.
      const record: FakeSubscriptionRecord = {
        subscriptionId,
        sessionId,
        phase: 'prepared',
        cursorSeq: Number(cursor.seq),
        lastAck: Number(cursor.seq),
        delivered: [],
      }
      this.#subscriptions.set(subscriptionId, record)
      this.#leaseDeadlines.set(
        subscriptionId,
        Date.now() + (this.#agent().checkpointMs ?? remoteLimits.checkpointMs),
      )
      this.#checkpointCursorBySubscription.set(subscriptionId, cursor)
      this.#subscriptionPhases.push('prepared')
      this.#subscribeCalls.push({ sessionId, cursor, mode: 'replay', subscriptionId })
      const descriptor = { fromCursor: cursor, highWatermark: this.cursorFor(sessionId) }
      const final = this.#agent().overrideReplayDescriptor?.(descriptor) ?? descriptor
      return {
        subscriptionId,
        mode: 'replay',
        ...final,
        leaseExpiresAt: new Date(Date.now() + (this.#agent().checkpointMs ?? remoteLimits.checkpointMs)).toISOString(),
      }
    }

    // Checkpoint mode: the descriptor cursor IS the session watermark at
    // capture, and the lease starts NOW.
    const checkpointCursor = this.cursorFor(sessionId)
    const checkpointId = randomUUID()
    const pages = this.#buildCheckpointPages(sessionId, checkpointId)
    this.#storedCheckpoints.set(checkpointId, { descriptor: checkpointCursor, pages })
    this.#checkpointCursorBySubscription.set(subscriptionId, checkpointCursor)
    this.#checkpointSequences.set(
      subscriptionId,
      pages.map((page) => page.nextCursor ?? ''),
    )
    this.#leaseDeadlines.set(
      subscriptionId,
      Date.now() + (this.#agent().checkpointMs ?? remoteLimits.checkpointMs),
    )
    this.#subscriptions.set(subscriptionId, {
      subscriptionId,
      sessionId,
      phase: 'prepared',
      cursorSeq: Number(checkpointCursor.seq),
      lastAck: Number(checkpointCursor.seq),
      delivered: [],
    })
    this.#subscriptionPhases.push('prepared')
    this.#subscribeCalls.push({ sessionId, cursor, mode: 'checkpoint', reason, subscriptionId })
    return {
      subscriptionId,
      mode: 'checkpoint',
      reason: reason ?? 'no cursor',
      checkpoint: {
        checkpointId,
        cursor: checkpointCursor,
        historyRevision: 'rev-1',
        pageCount: pages.length,
        byteLength: '0',
        sha256: '0'.repeat(64),
        expiresAt: new Date(this.#leaseDeadlines.get(subscriptionId)!).toISOString(),
      },
    }
  }

  /**
   * The projection pages a checkpoint carries. The real peer flushes whenever
   * a page fills (100 items or a byte ceiling), so a checkpoint of the state
   * this fake models has at least TWO pages whenever there is state to carry:
   * page 0 with `nextCursor: '1'`, page 1 with `nextCursor: null`. Two pages
   * make the recovery chain's PAGINATION loop genuinely exercised rather than
   * satisfied by a single read.
   */
  #buildCheckpointPages(sessionId: string, checkpointId: string): AgentCheckpointPage[] {
    const journal = this.#journals.get(sessionId) ?? []
    const session = {
      sessionId,
      agentId: 'agent-1',
      workspaceId: 'ws-1',
      title: 't',
      updatedAt: new Date().toISOString(),
      historyRevision: 'rev-1',
    }
    const executions: Array<{ kind: 'execution'; value: unknown }> = journal.map((entry) => ({
      kind: 'execution' as const,
      value: { executionId: `exec-${entry.seq}`, status: 'running' as const },
    }))
    // Page 0 always carries the session snapshot; page 1 carries the rest of
    // the projection state (executions and beyond), so pagination always runs.
    const firstPage: AgentCheckpointPage = {
      checkpointId,
      pageIndex: 0,
      items: [{ kind: 'session', value: session as never }],
      nextCursor: '1',
      pageDigest: '0'.repeat(64),
    }
    const secondPage: AgentCheckpointPage = {
      checkpointId,
      pageIndex: 1,
      items: [
        ...(executions as never[]),
        { kind: 'interaction', value: { interactionId: 'i1', revision: '1' } } as never,
      ],
      nextCursor: null,
      pageDigest: '0'.repeat(64),
    }
    return [firstPage, secondPage]
  }

  /**
   * `agent.checkpoints.read`: requires a PREPARED subscription whose lease is
   * still live; pagination is driven by `pageCursor` (an index string), and
   * `nextCursor` is a PAGE cursor — never a stream cursor.
   */
  async #handleCheckpointRead(params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const subscriptionId = params['subscriptionId'] as string
    const checkpointId = params['checkpointId'] as string
    const pageCursor = params['pageCursor'] as string | undefined
    this.#checkpointReadCalls.push({ subscriptionId, checkpointId, pageCursor })
    const delay = this.#agent().checkpointReadDelayMs
    const delayCalls = this.#agent().checkpointReadDelayCalls
    if (delay !== undefined && (delayCalls === undefined || this.#checkpointReadCalls.length <= delayCalls)) {
      await sleep(delay)
    }
    this.#consumeInjectedCheckpointFailure()

    const subscription = this.#subscriptions.get(subscriptionId)
    const stored = this.#storedCheckpoints.get(checkpointId)
    if (
      subscription === undefined ||
      subscription.phase !== 'prepared' ||
      stored === undefined
    ) {
      throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Checkpoint is not available' })
    }
    if ((this.#leaseDeadlines.get(subscriptionId) ?? 0) <= Date.now()) {
      this.#resetSubscription(subscription, 'CHECKPOINT_EXPIRED')
      throw new FakeRpcError({ reason: 'CHECKPOINT_EXPIRED', message: 'Checkpoint lease expired' })
    }
    const index = pageCursor === undefined ? 0 : Number(pageCursor)
    const page = Number.isSafeInteger(index) ? stored.pages[index] : undefined
    if (page === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Checkpoint page not found' })
    return page as unknown as Record<string, unknown>
  }

  /**
   * `agent.subscriptions.activate`: `appliedCursor` must equal the prepared
   * cursor in ALL THREE fields, and the lease must still be live — otherwise
   * CHECKPOINT_EXPIRED (lease) or CONFLICT (cursor mismatch), exactly like the
   * real peer. A mismatch is surfaced, never silently accepted.
   */
  #handleActivate(params: Record<string, unknown>): Record<string, unknown> {
    const subscriptionId = params['subscriptionId'] as string
    const appliedCursor = params['appliedCursor'] as AgentCursor
    try {
      this.#consumeInjectedCheckpointFailure()
    } catch (error) {
      // The injected refusal is an ATTEMPT like any other: record it, so a test
      // can tell "the client never asked" from "the peer refused".
      this.#activateCalls.push({ subscriptionId, appliedCursor, ok: false })
      throw error
    }
    const subscription = this.#subscriptions.get(subscriptionId)
    if (subscription === undefined) {
      this.#activateCalls.push({ subscriptionId, appliedCursor, ok: false })
      throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Unknown subscription' })
    }
    if (subscription.phase !== 'prepared') {
      this.#activateCalls.push({ subscriptionId, appliedCursor, ok: false })
      throw new FakeRpcError({ reason: 'CONFLICT', message: 'Subscription is not awaiting activation' })
    }
    if ((this.#leaseDeadlines.get(subscriptionId) ?? 0) <= Date.now()) {
      this.#activateCalls.push({ subscriptionId, appliedCursor, ok: false })
      this.#resetSubscription(subscription, 'CHECKPOINT_EXPIRED')
      throw new FakeRpcError({ reason: 'CHECKPOINT_EXPIRED', message: 'Preparation lease expired' })
    }
    const prepared = this.#checkpointCursorBySubscription.get(subscriptionId)
    // THREE-FIELD equality: sessionId / streamEpoch / seq, one by one.
    const matches =
      prepared !== undefined &&
      appliedCursor.sessionId === prepared.sessionId &&
      appliedCursor.streamEpoch === prepared.streamEpoch &&
      Number(appliedCursor.seq) === Number(prepared.seq)
    if (!matches) {
      this.#activateCalls.push({ subscriptionId, appliedCursor, ok: false })
      throw new FakeRpcError({ reason: 'CONFLICT', message: 'Applied cursor does not match the prepared cursor' })
    }
    subscription.phase = 'active'
    subscription.cursorSeq = Number(prepared.seq)
    subscription.lastAck = Number(prepared.seq)
    this.#subscriptionPhases.push('active')
    this.#activateCalls.push({ subscriptionId, appliedCursor, ok: true })
    this.#pumpJournal(subscription)
    return { subscriptionId, status: 'active' }
  }

  /**
   * Delivers the journal suffix a just-activated subscription is owed —
   * `eventsAfter(cursorSeq)`, which is exactly what the peer's pump sends.
   *
   * Deferred one turn on purpose: the real peer's `commit()` runs AFTER the
   * activate reply is on the wire, so a client that installs its state when the
   * reply arrives must not be beaten by the events it just ordered. A turn
   * later also lets the reply's own microtasks settle first.
   */
  #pumpJournal(subscription: FakeSubscriptionRecord): void {
    const suffix = (this.#journals.get(subscription.sessionId) ?? []).filter(
      (entry) => entry.seq > subscription.cursorSeq,
    )
    if (suffix.length === 0) return
    setTimeout(() => {
      const live = this.#subscriptions.get(subscription.subscriptionId)
      if (live === undefined || live.phase !== 'active') return
      // `#notify` → `#deliverEvents` owns the ledger AND the unacked window:
      // counting here as well would double every replayed event.
      this.#notify('agent.events', {
        subscriptionId: subscription.subscriptionId,
        sessionId: subscription.sessionId,
        streamEpoch: this.#journalEpoch,
        events: suffix.map((entry) => ({ kind: entry.kind, seq: String(entry.seq), payload: entry.payload })),
      })
    }, 0)
  }

  /**
   * Refuses every subsequent `agent.subscriptions.ack` with `failure`, or stops
   * refusing when called with `undefined`.
   *
   * Distinct from the WINDOW refusal below, which a well-behaved client can
   * avoid by acking inside the window: this is the peer answering the ack
   * itself with an error (a vanished subscription appearing as CONFLICT, a
   * transiently failing peer, a reset race), which the client cannot provably
   * avoid and must therefore survive.
   */
  refuseAcks(failure: FakeFailure | undefined): void {
    this.#ackFailure = failure
  }

  /**
   * Refuses every subsequent `agent.subscriptions.close` with `failure`, or
   * stops refusing when called with `undefined`.
   *
   * Added for issue #161: the close is BEST-EFFORT on the client (a failed
   * close must not stop the replacement subscription), so its catch is the only
   * place the refusal is visible, and a long `message` is the only way to prove
   * that line bounds what it renders. The call is still RECORDED before the
   * refusal, so the peer's ledger keeps proving the request arrived. Nothing
   * else about the handler moves: with the failure unset the answer is
   * byte-identical.
   */
  refuseClose(failure: FakeFailure | undefined): void {
    this.#closeFailure = failure
  }

  /** `agent.subscriptions.ack`: only an ACTIVE subscription, within the window. */
  #handleAck(params: Record<string, unknown>): Record<string, unknown> {
    const subscriptionId = params['subscriptionId'] as string
    const cursor = params['cursor'] as AgentCursor
    this.#ackCalls.push({ subscriptionId, cursor })
    const injected = this.#ackFailure
    if (injected !== undefined) throw new FakeRpcError(injected)
    const subscription = this.#subscriptions.get(subscriptionId)
    const seq = Number(cursor.seq)
    if (
      subscription === undefined ||
      subscription.phase !== 'active' ||
      cursor.sessionId !== subscription.sessionId ||
      cursor.streamEpoch !== this.#journalEpoch ||
      seq < subscription.lastAck ||
      seq > this.#watermark
    ) {
      throw new FakeRpcError({ reason: 'CONFLICT', message: 'Cursor is outside the delivered window' })
    }
    subscription.lastAck = seq
    // The window slides: everything at or below the ack is accounted for, and
    // whatever the window was holding may now fit.
    subscription.delivered = subscription.delivered.filter((entry) => entry.seq > seq)
    this.#flushHeld(subscription.subscriptionId)
    return {
      acknowledged: { sessionId: subscription.sessionId, streamEpoch: this.#journalEpoch, seq: String(seq) },
    }
  }

  /** `agent.subscriptions.close`: `reset` phase + removal, per the real peer. */
  #handleClose(params: Record<string, unknown>): Record<string, unknown> {
    const subscriptionId = params['subscriptionId'] as string
    const subscription = this.#subscriptions.get(subscriptionId)
    this.#closeCalls.push({ subscriptionId, sessionId: subscription?.sessionId })
    const injected = this.#closeFailure
    if (injected !== undefined) throw new FakeRpcError(injected)
    if (subscription !== undefined) {
      subscription.phase = 'reset'
      this.#subscriptionPhases.push('reset')
      this.#subscriptions.delete(subscriptionId)
      this.#leaseDeadlines.delete(subscriptionId)
      this.#checkpointSequences.delete(subscriptionId)
      this.#checkpointCursorBySubscription.delete(subscriptionId)
      this.#dropHeld(subscriptionId)
    }
    return { closed: true }
  }

  /** The peer's `reset`: close + a `resetRequired` notification. */
  #resetSubscription(subscription: FakeSubscriptionRecord, reason: string): void {
    subscription.phase = 'reset'
    this.#subscriptionPhases.push('reset')
    this.#subscriptions.delete(subscription.subscriptionId)
    this.#leaseDeadlines.delete(subscription.subscriptionId)
    this.#dropHeld(subscription.subscriptionId)
    this.#notify('agent.subscriptions.resetRequired', { subscriptionId: subscription.subscriptionId, reason })
  }

  /** Forgets every batch held for a subscription that no longer exists. */
  #dropHeld(subscriptionId: string): void {
    this.#held = this.#held.filter((entry) => entry.subscriptionId !== subscriptionId)
  }

  // -------------------------------------------------------------------------
  // Read face (Task 8) — ported from the real peer's `agentQueries.ts` /
  // `agentHandlers.ts`: the same `pageOf` cursor arithmetic (a numeric offset
  // string, clamped to `remoteLimits.pageItems`), the same
  // REVISION_EXPIRED-on-stale-revision rule for `messages.list`/`parts.list`,
  // the same INLINE_TEXT_LIMIT / `{ref}` / sha256-over-the-whole-content
  // externalization for `content.read`.
  // -------------------------------------------------------------------------

  /** One read-face call: inject a failure, then serve the ported semantics. */
  async #handleRead(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (method !== 'agent.content.read') return this.#readResult(method, params)
    // A content slice is the one read face a client may WINDOW (#329), so the
    // peer counts them while it serves them: the delay (and the refusal) land
    // inside the count, which is what makes an out-of-order arrival and a
    // still-settling window observable from a test.
    const offset = String(params['offset'] ?? '')
    this.#contentReadRequests.push({ offset, maxBytes: Number(params['maxBytes'] ?? 0) })
    this.#contentReadsServed += 1
    this.#contentReadsInFlight += 1
    this.#contentReadsPeak = Math.max(this.#contentReadsPeak, this.#contentReadsInFlight)
    try {
      const delay = this.#contentReadDelays.get(offset) ?? this.#contentReadDelayAll
      if (delay > 0) await sleep(delay)
      const failure = this.#contentReadFailures.get(offset)
      if (failure !== undefined) throw new FakeRpcError(failure)
      return this.#readResult(method, params)
    } finally {
      this.#contentReadsInFlight -= 1
    }
  }

  /** The read's answer plus its post-call hook, shared by every read method. */
  #readResult(method: string, params: Record<string, unknown>): Record<string, unknown> {
    const result = this.#serveRead(method, params)
    const hook = this.#afterReadOnce.get(method)
    if (hook !== undefined) {
      this.#afterReadOnce.delete(method)
      hook()
    }
    return result
  }

  /** The read face's own semantics, with no post-call hook bookkeeping. */
  #serveRead(method: string, params: Record<string, unknown>): Record<string, unknown> {
    this.#readCalls.push({ method, params })
    const always = this.#agent().failAlways?.[method]
    if (always !== undefined) throw new FakeRpcError(always)
    const queued = this.#readFailureQueues.get(method)?.shift()
    if (queued !== undefined) throw new FakeRpcError(queued)
    const once = this.#readFailNext.get(method)
    if (once !== undefined) {
      this.#readFailNext.delete(method)
      throw new FakeRpcError(once)
    }
    // The task face is OPTIONAL (#381): a desktop older than 2.2.1 never
    // REGISTERS these methods, so its JSON-RPC server answers `-32601` with no
    // `data` — not a structured `NOT_FOUND`. Modelled exactly, because the
    // difference is what the client's probe has to recognise.
    if (method.startsWith('agent.tasks.') && this.#agent().withoutTaskMethods === true) {
      throw new FakeMethodNotFoundError(method)
    }
    if (method.startsWith('agent.tasks.') && (this.#agent().missingTaskMethods ?? []).includes(method)) {
      throw new FakeMethodNotFoundError(method)
    }
    if (method === 'agent.tasks.list') {
      const after = this.#taskListFailureAfter
      if (after !== undefined && this.#taskListCalls >= after.count) {
        this.#taskListFailureAfter = undefined
        throw new FakeRpcError(after.failure)
      }
      this.#taskListCalls += 1
      const agentId = params['agentId'] as string | undefined
      const statuses = params['statuses'] as string[] | undefined
      const items = (this.#agent().tasks ?? []).filter(
        (task) =>
          (agentId === undefined || task.agentId === agentId) &&
          (statuses === undefined || statuses.includes(task.status)),
      )
      return this.#page(method, items.map((task) => this.#taskSummary(task)), params)
    }
    if (method === 'agent.models.list') {
      // A desktop older than 2.2.5 never REGISTERED the method, so its server
      // answers `-32601` with no `data` — the same shape `agent.tasks.*` has.
      if (this.#agent().withoutModelMethods === true) throw new FakeMethodNotFoundError(method)
      const agentId = params['agentId'] as string | undefined
      // The real server treats `search` as space-split AND terms (2.2.6's
      // `agentQueries.ts`), modelled so a term can be exercised end to end.
      const terms = String(params['search'] ?? '')
        .split(/\s+/)
        .filter((term) => term.length > 0)
        .map((term) => term.toLowerCase())
      const items = (this.#agent().models ?? []).filter(
        (model) =>
          (agentId === undefined || model.agentId === undefined || model.agentId === agentId) &&
          terms.every((term) =>
            [model.name, model.modelId, model.providerName ?? '', model.providerId]
              .join(' ')
              .toLowerCase()
              .includes(term),
          ),
      )
      return this.#page(
        method,
        items.map((model) => ({
          modelId: model.modelId,
          providerId: model.providerId,
          name: model.name,
          ...(model.providerName === undefined ? {} : { providerName: model.providerName }),
        })),
        params,
      )
    }
    if (method === 'agent.tasks.get') {
      const task = this.#requireTask(String(params['taskId'] ?? ''))
      return { task: this.#taskDetail(task) }
    }
    if (method === 'agent.tasks.runs.list') {
      const taskId = String(params['taskId'] ?? '')
      this.#requireTask(taskId)
      const items = (this.#agent().taskRuns ?? []).filter((run) => run.taskId === taskId)
      return this.#page(method, items, params)
    }
    if (method === 'agent.tasks.runs.get') {
      const taskId = String(params['taskId'] ?? '')
      const runId = String(params['runId'] ?? '')
      const run = (this.#agent().taskRuns ?? []).find((entry) => entry.taskId === taskId && entry.runId === runId)
      if (run === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Task run not found' })
      return { run }
    }
    // `agent.content.read` is a walk over slices, not a list page, so its
    // scripted entries are never wrapped in an `items` envelope.
    if (method === 'agent.content.read') {
      const entry = this.#nextScriptedPage(method)
      if (entry !== undefined) return entry(params)
    }
    if (method === 'agent.avatars.read') {
      const digest = String(params['digest'] ?? '')
      const avatar = this.#agent().avatars?.[digest]
      if (avatar === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Avatar not found' })
      return {
        digest,
        mediaType: avatar.mediaType,
        dataBase64: Buffer.from(avatar.bytes).toString('base64'),
        byteLength: avatar.bytes.length,
      }
    }
    switch (method) {
      case 'agent.agents.list':
        return this.#page(
          method,
          (this.#agent().agents ?? []).map((agent) => ({
            agentId: agent.agentId,
            name: agent.name,
            ...(agent.emoji === undefined ? {} : { emoji: agent.emoji }),
            model: agent.model ?? null,
            ...(agent.avatar === undefined ? {} : { avatar: agent.avatar }),
          })),
          params,
        )
      case 'agent.workspaces.list': {
        const agentId = params['agentId'] as string
        if (!(this.#agent().agents ?? []).some((agent) => agent.agentId === agentId)) {
          throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Agent not found' })
        }
        return {
          ...this.#page(method, this.#agent().workspaces ?? [], params),
          systemWorkspace: this.#options.agent?.systemWorkspace ?? true,
        }
      }
      case 'agent.sessions.list': {
        const agentId = params['agentId'] as string | undefined
        const workspaceId = params['workspaceId'] as string | undefined
        const taskId = params['taskId'] as string | undefined
        const items = (this.#agent().sessions ?? []).filter(
          (session) =>
            (agentId === undefined || session.agentId === agentId) &&
            (workspaceId === undefined || session.workspaceId === workspaceId) &&
            (taskId === undefined || session.taskId === taskId),
        )
        return this.#page(method, items.map((session) => this.#sessionSummary(session)), params)
      }
      case 'agent.sessions.get': {
        const session = this.#requireSession(params['sessionId'] as string)
        return { session: this.#sessionSummary(session) }
      }
      case 'agent.messages.list':
        return this.#handleMessagesList(method, params)
      case 'agent.parts.list':
        return this.#handlePartsList(method, params)
      default:
        return this.#handleContentRead(params)
    }
  }

  /** The protocol's session summary, including the `workspaceKind` discriminator. */
  #sessionSummary(session: FakeSessionRecord): Record<string, unknown> {
    // The LIVE active execution wins over the fixture's static field: an
    // accepted run really does make the session busy, and its terminal event
    // really does return it to idle (the real `toSessionSummary(…, activeExecutionId)`).
    const activeExecutionId = this.#activeExecutionIdFor(session)
    return {
      sessionId: session.sessionId,
      agentId: session.agentId,
      workspaceId: session.workspaceId,
      workspaceKind: session.workspaceKind ?? 'registered',
      title: session.title,
      updatedAt: session.updatedAt ?? new Date(0).toISOString(),
      historyRevision: session.historyRevision,
      ...(activeExecutionId === undefined
        ? { idleRevision: session.historyRevision }
        : { activeExecutionId }),
    }
  }

  #requireSession(sessionId: string): FakeSessionRecord {
    const session = (this.#agent().sessions ?? []).find((entry) => entry.sessionId === sessionId)
    if (session === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Resource not found' })
    return session
  }

  /**
   * The real `listMessages`: a `historyRevision` that no longer matches the
   * session's current one is REVISION_EXPIRED, which is exactly what makes the
   * caller re-pull the baseline.
   */
  #handleMessagesList(method: string, params: Record<string, unknown>): Record<string, unknown> {
    const session = this.#requireSession(params['sessionId'] as string)
    if (session.historyRevision !== params['historyRevision']) {
      throw new FakeRpcError({ reason: 'REVISION_EXPIRED', message: 'History revision expired' })
    }
    const partsMode = params['partsMode']
    if (partsMode !== undefined) {
      if (partsMode !== 'paged') {
        throw new FakeRpcError({ reason: 'INVALID_ARGUMENT', message: 'partsMode must be "paged"' })
      }
      if (this.#agent().refusePartsMode === true) {
        throw new FakeRpcError({ reason: 'INVALID_ARGUMENT', message: 'partsMode is not accepted on this peer' })
      }
    }
    const paged = partsMode === 'paged'
    const messages = (this.#agent().messages ?? []).map((message): Record<string, unknown> =>
      paged
        ? {
            // `AgentMessageSummary`: identity, revision, role, status + optional
            // usage/model/failure, `partsMode: 'paged'`, and NO `partIds`.
            messageId: message.messageId,
            revision: message.revision,
            role: message.role,
            status: message.status,
            partsMode: 'paged',
            ...(message.failure === undefined ? {} : { failure: message.failure }),
          }
        : {
            messageId: message.messageId,
            revision: message.revision,
            role: message.role,
            partIds: message.parts.map((_part, index) => `${message.messageId}:${index}`),
            status: message.status,
            ...(message.failure === undefined ? {} : { failure: message.failure }),
          },
    )
    const budget = this.#agent().itemBudgetBytes
    if (budget !== undefined) {
      // The desktop's per-item byte budget (`PAGE_ITEM_BYTES`): ONE row over it
      // raises a PERMANENT refusal — retrying the same request cannot help.
      for (const row of messages) {
        const itemBytes = JSON.stringify(row).length
        if (itemBytes > budget) {
          throw new FakeRpcError({
            reason: 'RESOURCE_EXHAUSTED',
            message: 'Page item exceeds the response byte budget',
            details: { kind: 'ITEM_TOO_LARGE', itemBytes, budgetBytes: budget, retryable: false },
          })
        }
      }
    }
    const page = this.#page(method, messages, params, this.#agent().maxMessagePageSize)
    this.#servedMessageRows.push(...page.items.map((row) => ({ ...row })))
    const userTurnCount = this.#agent().userTurnCount
    if (params['cursor'] === undefined && userTurnCount !== undefined) {
      return { ...page, userTurnCount }
    }
    const lateTurnCount = this.#agent().userTurnCountLate
    if (params['cursor'] !== undefined && lateTurnCount !== undefined) {
      return { ...page, userTurnCount: lateTurnCount }
    }
    return page
  }

  /** The real `listParts`: a stale `messageRevision` is REVISION_EXPIRED. */
  #handlePartsList(method: string, params: Record<string, unknown>): Record<string, unknown> {
    const after = this.#partsListFailureAfter
    if (after !== undefined && this.#partsListCalls >= after.count) {
      this.#partsListFailureAfter = undefined
      throw new FakeRpcError(after.failure)
    }
    this.#partsListCalls += 1
    this.#requireSession(params['sessionId'] as string)
    const messages = this.#agent().messages ?? []
    const message = messages.find((entry) => entry.messageId === params['messageId'])
    if (message === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Resource not found' })
    if (message.revision !== params['messageRevision']) {
      throw new FakeRpcError({ reason: 'REVISION_EXPIRED', message: 'Message revision expired' })
    }
    const parts = message.parts.map((part, index) => this.#part(message.messageId, index, part))
    return this.#page(method, parts, params)
  }

  /**
   * Project one part fixture onto the wire. Text above the peer's inline limit
   * (or a fixture that asks for it) becomes a `{ref}`; the ref's byteLength and
   * sha256 describe the FULL content, and the bytes themselves are held for
   * `agent.content.read` to slice.
   */
  #part(messageId: string, index: number, part: FakePartRecord): Record<string, unknown> {
    const partId = `${messageId}:${index}`
    const revision = this.#revisionFor(messageId)
    const bytes = new TextEncoder().encode(part.text)
    const external = part.external === true || part.text.length > INLINE_TEXT_LIMIT
    const digest = sha256Hex(bytes)
    const key = `${partId}:${revision}`
    // Content pins are IMMUTABLE once created (the real peer pins them when the
    // part is projected and re-serves the same bytes thereafter), so a tamper
    // survives re-listing the parts.
    const pinned = this.#contentBytes.has(key)
    const advertised = this.#contentDigests.get(key) ?? digest
    const declaredBytes = this.#contentByteOverrides.get(key) ?? bytes.length
    const content = external
      ? {
          ref: {
            contentId: partId,
            revision,
            byteLength: String(declaredBytes),
            mediaType: 'text/plain',
            sha256: advertised,
          },
        }
      : { text: part.text }
    if (!pinned) {
      this.#contentBytes.set(key, bytes)
      this.#contentDigests.set(key, digest)
    }
    // Cherry >= 2.1.5 projects an attachment as `{kind: 'file', name, ref}`:
    // the ref sits at the TOP LEVEL and there is NO `content` key at all
    // (`partSchema`'s file variant, which is what the `agent.parts.list`
    // projection in `agentQueries.projectPersistedParts` emits). The bytes stay
    // pinned and ARE servable through `agent.content.read` — which is exactly
    // what a text-channel client must not do with them.
    if (part.kind === 'file') {
      return {
        partId,
        revision,
        kind: 'file',
        name: part.name ?? 'file',
        ref: {
          contentId: partId,
          revision,
          byteLength: String(declaredBytes),
          mediaType: part.mediaType ?? 'application/octet-stream',
          sha256: advertised,
        },
      }
    }
    // A `data` part's payload is JSON TEXT, never an object: the pinned
    // protocol types `content` as a strict `{text}` | `{ref}` union, so the
    // desktop's `dataPart` helper (`JSON.stringify` into `contentOf`) is the
    // only shape a peer can produce. The structural ATTACHMENT marker is
    // `name: 'file'` — every other `data` payload carries its own label
    // (`data-compaction-anchor`, `data-error`, …), so the name is what
    // separates a legacy attachment from a task event whose text also happens
    // to be JSON.
    //
    // A fixture that asks to be an attachment (`dataRecord`, or a `mediaType`)
    // gets exactly the live face; anything else keeps its plain text and a
    // non-attachment name.
    if (part.kind === 'data') {
      // `dataPart(partId, revision, 'file', { mediaType, filename })`: the
      // NAME is the kind label, the filename rides in the record.
      const record =
        part.dataRecord ??
        (part.mediaType === undefined
          ? undefined
          : { mediaType: part.mediaType, filename: part.filename ?? null })
      if (record !== undefined) {
        // The record goes through the peer's own `contentOf`: inline below
        // `INLINE_TEXT_LIMIT`, a `{ref}` above it. The lift sees the SAME text
        // either way (a ref is resolved and verified before projection).
        const metadata = new TextEncoder().encode(JSON.stringify(record))
        const metadataDigest = sha256Hex(metadata)
        if (!pinned) {
          this.#contentBytes.set(key, metadata)
          this.#contentDigests.set(key, metadataDigest)
        }
        // THE ADVERTISED DIGEST DESCRIBES THE METADATA RECORD, not the fixture's
        // `text`: `advertised` was derived from that `text`, which is EMPTY on a
        // data fixture, so reusing it here advertised the digest of the empty
        // string for a ref that serves the record's bytes — the first projection
        // of an externalized metadata record then failed its digest check and
        // took the WHOLE read down. The pin is what `agent.content.read` reports
        // on every slice (and what a tamper moves), so the ref reports the digest
        // THE PIN HOLDS, exactly as the normal content path above does.
        const advertisedMetadata = this.#contentDigests.get(key) ?? metadataDigest
        return {
          partId,
          revision,
          kind: 'data',
          name: part.name ?? 'file',
          content:
            metadata.length <= INLINE_TEXT_LIMIT
              ? { text: new TextDecoder().decode(metadata) }
              : {
                  ref: {
                    contentId: partId,
                    revision,
                    byteLength: String(this.#contentByteOverrides.get(key) ?? metadata.length),
                    mediaType: 'text/plain',
                    sha256: advertisedMetadata,
                  },
                },
        }
      }
    }
    return {
      partId,
      revision,
      kind: part.kind,
      content,
      ...(part.kind === 'tool-input' || part.kind === 'tool-output'
        ? { toolName: part.toolName ?? 'tool', ...(part.toolCallId === undefined ? {} : { toolCallId: part.toolCallId }) }
        : {}),
      // NOT 'file': a plain-text `data` part must never become an attachment
      // candidate (the attachment arm above owns that label).
      ...(part.kind === 'data' ? { name: part.name ?? 'data' } : {}),
      ...(part.kind === 'text' || part.kind === 'reasoning' || part.kind === 'tool-input'
        ? { state: part.state ?? 'completed' }
        : part.kind === 'tool-output'
          ? { state: part.state ?? 'completed' }
          : {}),
    }
  }

  #revisionFor(messageId: string): string {
    return (this.#agent().messages ?? []).find((entry) => entry.messageId === messageId)?.revision ?? '0'
  }

  /**
   * `agent.content.read`, faithful to `sliceContent`: `offset` is a numeric
   * string, the slice is capped by `maxBytes`, `eof` says whether the slice
   * reached the end, and `sha256` is the digest of the WHOLE content — the
   * caller's verification target.
   */
  #handleContentRead(params: Record<string, unknown>): Record<string, unknown> {
    const contentId = params['contentId'] as string
    const revision = params['revision'] as string
    const bytes = this.#contentBytes.get(`${contentId}:${revision}`)
    if (bytes === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Content not found' })
    const start = Number(params['offset'])
    if (!Number.isSafeInteger(start) || start < 0 || start > bytes.length) {
      throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Offset exceeds content length' })
    }
    const maxBytes = params['maxBytes'] as number
    const slice = bytes.subarray(start, start + maxBytes)
    return {
      contentId,
      revision,
      offset:
        this.#misEchoedContentOffset !== undefined && this.#misEchoedContentOffset === String(params['offset'])
          ? '999'
          : params['offset'],
      dataBase64: Buffer.from(slice).toString('base64'),
      nextOffset: String(start + slice.length),
      eof: start + slice.length === bytes.length,
      // The digest recorded with the pin, NOT re-derived from the bytes on
      // hand — that is exactly what makes a mutation detectable.
      sha256: this.#contentDigests.get(`${contentId}:${revision}`) ?? sha256Hex(bytes),
    }
  }

  /** One task row as `agent.tasks.list` serves it: the summary, never the detail fields. */
  #taskSummary(task: FakeTaskRecord): Record<string, unknown> {
    return {
      taskId: task.taskId,
      agentId: task.agentId,
      name: task.name,
      status: task.status,
      trigger: task.trigger,
      nextRunAt: task.nextRunAt,
      createdAt: task.createdAt,
      updatedAt: task.updatedAt,
    }
  }

  /** The same row plus the detail-only fields `agent.tasks.get` returns. */
  #taskDetail(task: FakeTaskRecord): Record<string, unknown> {
    return {
      ...this.#taskSummary(task),
      prompt: task.prompt ?? { text: '' },
      timeoutMinutes: task.timeoutMinutes ?? 30,
      workspace: task.workspace ?? { kind: 'system' },
      reuse: task.reuse ?? { kind: 'fresh' },
    }
  }

  #requireTask(taskId: string): FakeTaskRecord {
    const task = (this.#agent().tasks ?? []).find((entry) => entry.taskId === taskId)
    if (task === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Task not found' })
    return task
  }

  /**
   * The real `pageOf`: a numeric-offset cursor, clamped to the protocol cap.
   *
   * `extraCeiling` is the per-FACE peer cap (`maxMessagePageSize`) — a peer that
   * pages the message history smaller than every other face, so a test can
   * observe the client's own message limit on the wire. It only ever LOWERS the
   * effective page.
   */
  #page<T>(
    method: string,
    items: readonly T[],
    params: Record<string, unknown>,
    extraCeiling?: number,
  ): { items: T[]; nextCursor: string | null } {
    // Peer-fault face: an empty page that still claims more are coming.
    const dangling = this.#agent().emptyPagesWithDanglingCursor
    if (dangling !== undefined) return { items: [], nextCursor: dangling }
    // A scripted page replaces the computed one. It sits HERE, ahead of
    // everything below, so it overrides, in order of precedence:
    //   1. the failure injections in `#serveRead` (always/once) — those run
    //      BEFORE `#page` is reached at all,
    //   2. the dangling-cursor empty page just above,
    //   3. the cursor-validity check below (`Invalid page cursor`),
    //   4. the stuck-cursor injection below,
    //   5. the computed page itself (paging, ceilings, `nextCursor`).
    // A scripted entry is therefore served VERBATIM, even for a request whose
    // cursor the real peer would refuse, and it can advertise a stuck cursor of
    // its own without the `stuckCursor` knob. Only 1 outranks it; 2-5 are all
    // unreachable for that call.
    const scripted = this.#nextScriptedPage(method)
    if (scripted !== undefined) return scripted(params) as { items: T[]; nextCursor: string | null }
    const start = params['cursor'] === undefined ? 0 : Number(params['cursor'])
    if (!Number.isSafeInteger(start) || start < 0) {
      throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Invalid page cursor' })
    }
    // Peer-fault face: a cursor that never advances. The page is served
    // normally, but it always advertises the same stuck position.
    const stuck = this.#agent().stuckCursor
    if (stuck !== undefined && start > 0) {
      const replay = items.slice(0, Math.max(1, Math.min(Number(stuck) || 1, items.length))) as T[]
      return { items: replay, nextCursor: stuck }
    }
    const requested = (params['limit'] as number | undefined) ?? this.#agent().defaultPageSize ?? 20
    // Two independent ceilings: the protocol's own page cap, and a peer that
    // pages smaller than the cap. The effective page is the smaller of the two.
    const ceiling = Math.min(
      remoteLimits.pageItems,
      this.#agent().maxPageSize ?? remoteLimits.pageItems,
      extraCeiling ?? remoteLimits.pageItems,
    )
    const limit = Math.max(1, Math.min(requested, ceiling))
    const end = start + limit
    return { items: items.slice(start, end), nextCursor: end < items.length ? String(end) : null }
  }

  // -------------------------------------------------------------------------
  // Interactive command face (Task 9) — ported from the real peer's
  // `agentHandlers.ts` (`command()`'s idempotency ledger, `interactionsOf`'s
  // unfiltered merge, the respond answer/approve contracts, the cancel
  // active-execution precondition) and `agentJournal.ts`'s event payloads.
  // -------------------------------------------------------------------------

  /**
   * The idempotency ledger, faithful to `remoteCommandService.admit` + the
   * `command()` wrapper: the FIRST call for a commandId runs the body and
   * records the outcome; a REPLAY with the same body returns the recorded
   * receipt (the owner runs at most once, which is what makes Task 9⑮'s
   * same-id/same-answer assertion possible); a replay with a DIFFERENT body is
   * `IDEMPOTENCY_CONFLICT` (Task 9⑪).
   */
  async #handleCommand(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    this.#commandCalls.push({ method, params })
    const commandId = params['commandId'] as string | undefined

    // The two query/read verbs of this face are NOT commands: they carry no
    // commandId and never enter the ledger.
    if (method === 'agent.interactions.list') return this.#page(method, this.#interactionViews(), params)
    if (method === 'agent.interactions.get') {
      const view = this.#interactionViews().find(
        (entry) => entry['interactionId'] === params['interactionId'],
      )
      if (view === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Interaction not found' })
      return { interaction: view }
    }
    if (method === 'agent.commands.get') {
      if (commandId === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Command not found' })
      const recorded = this.#commands.get(commandId)
      if (recorded === undefined) throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'Command not found' })
      return recorded.receipt
    }

    if (commandId === undefined) {
      throw new FakeRpcError({ reason: 'INTERNAL', message: `missing commandId for ${method}` })
    }
    const identityDigest = this.#identityDigest(method, params)
    const recorded = this.#commands.get(commandId)
    if (recorded !== undefined) {
      if (recorded.identityDigest !== identityDigest) {
        throw new FakeRpcError({
          reason: 'IDEMPOTENCY_CONFLICT',
          message: 'Command body differs from the recorded command',
        })
      }
      return recorded.receipt
    }

    const receipt = await this.#runCommand(method, params)
    this.#commands.set(commandId, { commandId, method, identityDigest, receipt })
    return receipt
  }

  /** The body the idempotency digest is taken over (the real `encodeAgentCommand`). */
  #identityDigest(method: string, params: Record<string, unknown>): string {
    const { commandId: _ignored, ...body } = params
    return sha256Hex(new TextEncoder().encode(`${method}:${stableStringify(body)}`))
  }

  /** One command body, mirroring the real handler for each verb. */
  async #runCommand(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const sessionId = params['sessionId'] as string
    switch (method) {
      case 'agent.sessions.create':
        return this.#runSessionCreate(params)
      case 'agent.messages.send':
        return this.#runSend(sessionId, params)
      case 'agent.executions.cancel':
        return this.#runCancel(sessionId, params)
      default:
        return this.#runRespond(sessionId, params)
    }
  }

  /**
   * `agent.sessions.create`: the receipt carries ONLY the sessionId (the real
   * peer's `{status:'applied', sessionId, result:{sessionId}}`), so the caller
   * must read the identity back through `agent.sessions.get`.
   */
  #runSessionCreate(params: Record<string, unknown>): Record<string, unknown> {
    const agentId = params['agentId'] as string
    // The 2.2.5 arm (#421): a `model` the peer cannot serve answers
    // `MODEL_UNAVAILABLE` with the ids attached, and a peer that never
    // REGISTERED the key would reject it as a strict-object violation — the
    // fake models only the first, because the client refuses before sending.
    const model = params['model'] as { modelId?: string; providerId?: string } | undefined
    const refuseModel = this.#agent().refuseModel
    if (model !== undefined && refuseModel !== undefined) {
      if (
        refuseModel.modelId === model.modelId &&
        refuseModel.providerId === model.providerId
      ) {
        throw new FakeRpcError({
          reason: 'MODEL_UNAVAILABLE',
          message: `Model ${String(model.providerId)}/${String(model.modelId)} is not available`,
        })
      }
    }
    const workspaceId =
      typeof params['workspaceId'] === 'string'
        ? (params['workspaceId'] as string)
        : ((params['workspace'] as { id?: string } | undefined)?.id ?? '')
    const systemWorkspace = params['workspaceId'] === undefined
    if (systemWorkspace && this.#options.agent?.refuseSystemWorkspace === true) {
      // The receipt the real desktop answers when its catalog has no system
      // workspace: the choice is not supported, not malformed.
      throw new FakeRpcError({ reason: 'NOT_FOUND', message: 'System workspace is not available' })
    }
    const sessionId = `session-${randomUUID().slice(0, 8)}`
    // Materialize the array before pushing (the same fix `#appendTerminalMessage`
    // carries): `sessions` is optional in the fixture, so an `?.push` silently
    // DROPS the new session when a test supplies an agent fixture without one.
    // The run then fails on its own follow-up (`agent.sessions.get` cannot find
    // the id it was just handed) — a fixture-shaped failure that looks like a
    // production bug.
    const agent = this.#agent()
    agent.sessions ??= []
    agent.sessions.push({
      sessionId,
      agentId,
      workspaceId: systemWorkspace ? 'system-workspace' : workspaceId,
      workspaceKind: systemWorkspace ? 'system' : 'registered',
      title: (params['title'] as string | undefined) ?? 'New chat',
      historyRevision: '1',
      // Kept ONLY in the fixture: `agent.sessions.get` does not report a model,
      // so a test reads it from `commandCallsFor` or from here, never from a
      // protocol answer that would not carry it.
      ...(model === undefined ? {} : { model }),
    })
    return {
      commandId: params['commandId'],
      method: 'agent.sessions.create',
      status: 'applied',
      admittedAt: new Date().toISOString(),
      sessionId,
      result: { sessionId },
    }
  }

  /**
   * `agent.messages.send`, faithful to the real handler (`agentHandlers.ts`):
   * the §6 rejected receipts (`busy` → CONFLICT "Session is busy", target
   * routing failure → TARGET_UNAVAILABLE), the ADMISSION gate on
   * `expectedIdleRevision` (see {@link #sendAdmissionRefusal}), otherwise
   * `applied` + an executionId, and the run drives the session's events.
   */
  async #runSend(sessionId: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const session = this.#requireSession(sessionId)
    const outcome = this.#agent().sendOutcome ?? 'applied'
    if (outcome === 'busy') {
      return this.#rejectedReceipt(params, 'agent.messages.send', {
        reason: 'CONFLICT',
        message: 'Session is busy',
      })
    }
    if (outcome === 'target-unavailable') {
      return this.#rejectedReceipt(params, 'agent.messages.send', {
        reason: 'TARGET_UNAVAILABLE',
        message: 'Session delivery target is unavailable',
      })
    }
    if (outcome === 'resource-exhausted') {
      // The RECEIPT dimension (Task 13⑥): the peer's command ledger is full,
      // so the command is REFUSED as a rejected receipt while the session and
      // its socket stay up. A caller that mishandled this as a transport
      // failure would drop a healthy connection.
      return this.#rejectedReceipt(params, 'agent.messages.send', {
        reason: 'RESOURCE_EXHAUSTED',
        message: 'Command receipt ledger is full',
      })
    }

    if (outcome === 'interrupted') {
      // #250: the peer was cut off before it could say whether this command's
      // run started. It DID start one here, and names it, because the failure
      // that matters is the caller walking away from a live child.
      const interruptedExecutionId = `exec-${randomUUID().slice(0, 8)}`
      const interruptedMessageId =
        this.#agent().runMessageId ?? this.#agent().terminalMessage?.messageId ?? 'msg-1'
      this.#activeExecutionId = interruptedExecutionId
      // The run REALLY started before the command was cut off, so the peer's own
      // stream says so — synchronously, before the receipt is answered, because
      // that ordering is the whole point: a caller that walks away leaves a
      // child the event stream has already announced.
      this.#emitExecutionUpdated(sessionId, interruptedExecutionId, 'running', interruptedMessageId)
      void this.#driveRun(
        sessionId,
        interruptedExecutionId,
        this.#agent().runTerminalStatus ?? 'completed',
        interruptedMessageId,
      )
      const interruptedError = this.#agent().sendInterruptedError
      return {
        commandId: params['commandId'],
        method: 'agent.messages.send',
        status: 'interrupted',
        admittedAt: new Date().toISOString(),
        executionId: interruptedExecutionId,
        ...(interruptedError === undefined ? {} : { error: interruptedError }),
      }
    }

    const refusal = this.#sendAdmissionRefusal(session, params)
    if (refusal !== undefined) return this.#rejectedReceipt(params, 'agent.messages.send', refusal)

    const executionId = `exec-${randomUUID().slice(0, 8)}`
    this.#activeExecutionId = executionId
    const status = this.#agent().runTerminalStatus ?? 'completed'
    const messageId = this.#agent().runMessageId ?? this.#agent().terminalMessage?.messageId ?? 'msg-1'

    // The run is driven OFF the reply path: the receipt is the RPC result, the
    // execution's lifecycle is the notification stream — exactly the split the
    // real peer has.
    void this.#driveRun(sessionId, executionId, status, messageId)
    return {
      commandId: params['commandId'],
      method: 'agent.messages.send',
      // `accepted` is the QUEUED receipt: admitted, not yet applied. The run
      // still settles, so the caller's wait must continue rather than return
      // this non-terminal receipt as the answer.
      status: outcome === 'accepted' ? 'accepted' : 'applied',
      admittedAt: new Date().toISOString(),
      // `executionId` is SCHEMA-OPTIONAL, and a peer may legitimately omit it.
      // The run is unaffected — only the caller's ability to attribute events
      // by id is (see `omitSendExecutionId`).
      ...(this.#agent().omitSendExecutionId === true ? {} : { executionId }),
    }
  }

  /**
   * The real peer's ADMISSION gate on `agent.messages.send`, verbatim.
   *
   * `agentHandlers.ts` runs `startRun(…, guard, …)` before a run exists:
   *
   *  - when an execution is already in flight the peer never consults the
   *    revision — it answers the rejected receipt "Session is busy"
   *    (`started.reason === 'busy'`);
   *  - when the session IS idle, the guard compares the peer's own
   *    `idleRevision` with the caller's `expectedIdleRevision` and throws
   *    CONFLICT "Session is not idle at the expected revision" otherwise. The
   *    `command()` wrapper turns that throw into a REJECTED RECEIPT, so it is
   *    an in-band answer, not an RPC error.
   *
   * Both are RECEIPTS. The distinction matters to a caller: the first says
   * "the session is genuinely busy, retrying changes nothing", the second says
   * "your baseline is stale, and the session is idle right now".
   *
   * Enabled by default: a fake that ACCEPTED a stale revision would hide the
   * very defect this gate exists to model (issue #1). `sendEnforcesIdleRevision:
   * false` opts a fixture out.
   */
  #sendAdmissionRefusal(
    session: FakeSessionRecord,
    params: Record<string, unknown>,
  ): { reason: string; message: string } | undefined {
    if (this.#agent().sendEnforcesIdleRevision === false) return undefined
    // The busy answer is the peer's FIRST fact, and it precedes the revision
    // check — a busy session's summary carries no `idleRevision` at all.
    if (this.#activeExecutionIdFor(session) !== undefined) {
      return { reason: 'CONFLICT', message: 'Session is busy' }
    }
    if (session.historyRevision !== params['expectedIdleRevision']) {
      return { reason: 'CONFLICT', message: 'Session is not idle at the expected revision' }
    }
    return undefined
  }

  /**
   * The execution the peer considers in flight for one session: the live run
   * if one exists, otherwise the fixture's declared one — the same precedence
   * `#sessionSummary` projects onto the wire.
   */
  #activeExecutionIdFor(session: FakeSessionRecord): string | undefined {
    return this.#activeExecutionId ?? session.activeExecutionId
  }

  /** `agent.executions.cancel`, faithful to `abortAndDrain`'s precondition. */
  #runCancel(sessionId: string, params: Record<string, unknown>): Record<string, unknown> {
    this.#requireSession(sessionId)
    if ((this.#agent().cancelOutcome ?? 'applied') === 'target-unavailable') {
      return this.#rejectedReceipt(params, 'agent.executions.cancel', {
        reason: 'TARGET_UNAVAILABLE',
        message: 'Session delivery target is unavailable',
      })
    }
    const expectedExecutionId = params['expectedExecutionId'] as string
    // The peer's authority is its OWN active execution — the live run if one is
    // in flight, otherwise the session fixture's declared one. Comparing
    // against the live field alone would refuse a cancel of a run the fixture
    // says is active.
    const active =
      this.#activeExecutionId ??
      (this.#agent().sessions ?? []).find((entry) => entry.sessionId === sessionId)?.activeExecutionId
    if (active !== expectedExecutionId) {
      return this.#rejectedReceipt(params, 'agent.executions.cancel', {
        reason: 'CONFLICT',
        message: 'Execution is not active',
      })
    }
    const executionId = expectedExecutionId
    const messageId = this.#agent().runMessageId ?? this.#agent().terminalMessage?.messageId ?? 'msg-1'
    void this.#driveRun(sessionId, executionId, 'cancelled', messageId)
    return {
      commandId: params['commandId'],
      method: 'agent.executions.cancel',
      status: 'applied',
      admittedAt: new Date().toISOString(),
      executionId,
      result: { executionId, disposition: 'cancelled' },
    }
  }

  /**
   * `agent.interactions.respond`, faithful to the real handler: the
   * three-parameter staleness gate, then the answer/approve contracts. BOTH
   * §6 refusals are COMMAND RECEIPTS (`status:'rejected'` + `error`), never RPC
   * errors — the distinction Task 9④⑬ is built on.
   */
  #runRespond(sessionId: string, params: Record<string, unknown>): Record<string, unknown> {
    this.#requireSession(sessionId)
    const interaction = this.#interactions.find(
      (entry) => entry.interactionId === params['interactionId'],
    )
    const response = (params['response'] ?? { kind: params['decision'] }) as Record<string, unknown>
    if (
      interaction === undefined ||
      interaction.status !== 'pending' ||
      interaction.revision !== params['expectedRevision'] ||
      interaction.executionId !== params['expectedExecutionId'] ||
      this.#digestOf(interaction) !== params['inputDigest']
    ) {
      return this.#rejectedReceipt(params, 'agent.interactions.respond', {
        reason: 'CONFLICT',
        message: 'Interaction changed since it was read',
      })
    }

    const kind = response['kind']
    if (kind === 'answer') {
      if ((interaction.kind ?? 'decision') !== 'question') {
        return this.#rejectedReceipt(params, 'agent.interactions.respond', {
          reason: 'CONFLICT',
          message: 'Interaction does not accept answers',
        })
      }
      const questions = this.#questionsOf(interaction)
      const answers = (response['answers'] ?? {}) as Record<string, string>
      // The FULL-ANSWER contract: the count must match AND every question key
      // must be present with non-blank text. The refusal message is the fixed
      // wire文案 — never a per-key diagnostic.
      if (
        Object.keys(answers).length !== questions.length ||
        questions.some(
          (question) => !Object.hasOwn(answers, question) || answers[question]!.trim() === '',
        )
      ) {
        return this.#rejectedReceipt(params, 'agent.interactions.respond', {
          reason: 'CONFLICT',
          message: 'Every question requires an answer',
        })
      }
      this.#settleInteraction(interaction, 'approved')
      return this.#appliedReceipt(params, 'agent.interactions.respond', interaction.executionId, {
        interactionId: interaction.interactionId,
        decision: 'answer',
      })
    }

    if (kind === 'approve' && (interaction.kind ?? 'decision') === 'question') {
      return this.#rejectedReceipt(params, 'agent.interactions.respond', {
        reason: 'CONFLICT',
        message: 'Question requires answers',
      })
    }

    // `submit` (#439), faithful to v2.2.8's `resolveInteractionSubmission`:
    // the action must exist on the FORM (never on a legacy card), a value key
    // must name a field, and a question form's chosen action decides
    // approve/deny through `isDismiss`. The texts are the peer's own, so a
    // client that doesn't pre-validate surfaces the real verdict.
    if (kind === 'submit') {
      const form = interaction.form
      const actions = Array.isArray(form?.['actions']) ? (form['actions'] as Array<Record<string, unknown>>) : []
      const chosen = actions.find((action) => action['id'] === response['actionId'])
      if (form === undefined || chosen === undefined) {
        return this.#rejectedReceipt(params, 'agent.interactions.respond', {
          reason: 'CONFLICT',
          message: 'Unknown interaction action',
        })
      }
      const fields = Array.isArray(form['fields']) ? (form['fields'] as Array<Record<string, unknown>>) : []
      const values = (response['values'] ?? {}) as Record<string, unknown>
      const unknown = Object.keys(values).find((id) => !fields.some((field) => field['id'] === id))
      if (unknown !== undefined) {
        // The text and the `fieldId` datum are v2.2.8's own
        // (`interactionProjection.ts:428-430`, `invalidField`).
        return this.#rejectedReceipt(params, 'agent.interactions.respond', {
          reason: 'CONFLICT',
          message: 'Invalid or missing interaction field value',
          data: { fieldId: unknown },
        })
      }
      const approved = chosen['isDismiss'] !== true
      this.#settleInteraction(interaction, approved ? 'approved' : 'denied')
      return this.#appliedReceipt(params, 'agent.interactions.respond', interaction.executionId, {
        interactionId: interaction.interactionId,
        decision: approved ? 'approve' : 'deny',
      })
    }

    const approved = kind !== 'deny'
    this.#settleInteraction(interaction, approved ? 'approved' : 'denied')
    return this.#appliedReceipt(params, 'agent.interactions.respond', interaction.executionId, {
      interactionId: interaction.interactionId,
      decision: approved ? 'approve' : 'deny',
    })
  }

  /** The three question keys the peer parses out of a question interaction. */
  #questionsOf(interaction: FakeInteractionRecord): string[] {
    const input = interaction.input ?? {
      questions: [{ question: interaction.summary, options: [{ label: 'ok' }] }],
    }
    const questions = input['questions']
    if (!Array.isArray(questions)) return []
    return questions.map((question) => String((question as { question?: unknown }).question ?? ''))
  }

  /**
   * Records an interaction's new status, streams the `interaction.updated`, and
   * RESUMES any run that was parked on it (spec §3.6: after a response the
   * caller can `cherry_wait` again and expect the real terminal).
   */
  #settleInteraction(interaction: FakeInteractionRecord, status: 'approved' | 'denied'): void {
    interaction.status = status
    this.#interactionRevision += 1
    interaction.revision = String(this.#interactionRevision + 100)
    const parked = this.#parkedRuns.get(interaction.interactionId)
    const sessionId = parked?.sessionId ?? this.#sessionOfExecution(interaction.executionId)
    // UNRESOLVABLE: no session owns this execution and no parked run claims it,
    // so there is no honest sessionId to announce. Emitting the frame under a
    // fabricated id would publish an interaction event against a session that
    // does not exist — the peer never does that, and a client that trusted it
    // would create state for a phantom session. Skip the notify instead; the
    // resume path below still runs when a parked run exists.
    if (sessionId !== undefined) {
      this.#notify('agent.events', {
        sessionId,
        subscriptionId: [...this.#subscriptions.values()].find((entry) => entry.sessionId === sessionId)
          ?.subscriptionId,
        streamEpoch: this.#journalEpoch,
        events: [
          {
            kind: 'interaction.updated',
            seq: String(++this.#watermark),
            payload: this.#interactionView(interaction),
          },
        ],
      })
    }

    if (parked === undefined) return
    this.#parkedRuns.delete(interaction.interactionId)

    // SPAM: park the SAME run on the next card instead of letting it settle.
    const spam = this.#agent().interactionSpamOnRun
    if (spam !== undefined) {
      const served = (this.#interactionSpamServed.get(parked.executionId) ?? 0) + 1
      this.#interactionSpamServed.set(parked.executionId, served)
      if (served < spam.count) {
        const next: FakeInteractionRecord = {
          ...spam.record,
          interactionId: `${spam.record.interactionId}-${served}`,
          executionId: parked.executionId,
          status: 'pending',
        }
        this.#interactions.push(next)
        this.#interactionDigests.set(next.interactionId, this.#digestOf(next))
        this.#parkedRuns.set(next.interactionId, parked)
        this.#notify('agent.events', {
          sessionId: parked.sessionId,
          subscriptionId: [...this.#subscriptions.values()].find((entry) => entry.sessionId === parked.sessionId)
            ?.subscriptionId,
          streamEpoch: this.#journalEpoch,
          events: [{ kind: 'interaction.updated', seq: String(++this.#watermark), payload: this.#interactionView(next) }],
        })
        return
      }
    }

    // A DENIED card does NOT end the run. The real peer answers a refusal with a
    // `tool-output-denied` chunk and leaves the stream live
    // (`AiStreamManager.resolveToolApproval`), and its journal maps `cancelled`
    // only from `paused` — a user abort (`agentJournal.ts`). This fixture used to
    // model the opposite by default, behind a `denyKeepsRunAlive` knob that only
    // two cases set; nothing depended on the other branch, and the branch itself
    // described behaviour the peer does not have. Removed rather than pinned
    // (#259).
    const status2 = parked.status
    this.#emitExecutionUpdated(parked.sessionId, parked.executionId, status2, parked.messageId)
    if (status2 !== 'running' && status2 !== 'finalizing' && status2 !== 'awaiting-approval') {
      this.#activeExecutionId = undefined
    }
  }

  /**
   * The session an execution belongs to, from the execution's own fixture, or
   * `undefined` when nothing resolvable owns it.
   *
   * The fallback used to be `sessions[0]?.sessionId ?? 'session-1'`: a
   * FABRICATED id for a session this fixture does not model. Emitting under it
   * published an interaction event against a phantom session, which is worse
   * than emitting nothing — the caller cannot tell a real session from an
   * invented one. `undefined` is the honest answer, and callers skip the notify.
   */
  #sessionOfExecution(executionId: string): string | undefined {
    const sessions = this.#agent().sessions ?? []
    const owning = sessions.find((entry) => entry.activeExecutionId === executionId)
    if (owning !== undefined) return owning.sessionId
    // The live run's session, when the fixture models exactly one.
    return sessions[0]?.sessionId
  }

  #appliedReceipt(
    params: Record<string, unknown>,
    method: string,
    executionId: string,
    result: Record<string, unknown>,
  ): Record<string, unknown> {
    return {
      commandId: params['commandId'],
      method,
      status: 'applied',
      admittedAt: new Date().toISOString(),
      executionId,
      result,
    }
  }

  #rejectedReceipt(
    params: Record<string, unknown>,
    method: string,
    error: { reason: string; message: string; data?: Record<string, unknown> },
  ): Record<string, unknown> {
    return {
      commandId: params['commandId'],
      method,
      status: 'rejected',
      admittedAt: new Date().toISOString(),
      error,
    }
  }

  /**
   * The terminal `execution.updated` (+ any soft-terminal interaction) a run
   * emits.
   *
   * With `pushInteractionOnRun`, the run PARKS on the interaction: it emits the
   * soft terminal and returns, exactly like the real peer suspends a run while
   * it awaits a decision. {@link #settleInteraction} then finishes it once the
   * interaction is answered — which is what makes the resume-after-answer
   * scenario expressible at all.
   */
  async #driveRun(
    sessionId: string,
    executionId: string,
    status: string,
    messageId: string,
  ): Promise<void> {
    const interaction = this.#agent().pushInteractionOnRun
    if (interaction !== undefined) {
      const delay = this.#agent().pushInteractionDelayMs ?? 0
      if (delay > 0) await sleep(delay)
      const live: FakeInteractionRecord = { ...interaction, executionId, status: 'pending' }
      this.#interactions.push(live)
      this.#interactionDigests.set(live.interactionId, this.#digestOf(live))
      this.#parkedRuns.set(live.interactionId, { sessionId, executionId, status, messageId })
      this.#notify('agent.events', {
        sessionId,
        subscriptionId: [...this.#subscriptions.values()].find((entry) => entry.sessionId === sessionId)
          ?.subscriptionId,
        streamEpoch: this.#journalEpoch,
        events: [
          {
            kind: 'interaction.updated',
            seq: String(++this.#watermark),
            payload: this.#interactionView(live),
          },
        ],
      })
      return
    }

    const delay = this.#agent().runDelayMs ?? 0
    if (delay > 0) await sleep(delay)
    this.#emitExecutionUpdated(sessionId, executionId, status, messageId)
    if (status !== 'running' && status !== 'finalizing' && status !== 'awaiting-approval') {
      this.#activeExecutionId = undefined
    }
  }

  /**
   * One `execution.updated` notification. A TERMINAL status additionally
   * carries the persisted result fields (`durable` + `history`) the schema's
   * terminal superRefine demands ("Terminal executions require a message and a
   * persistence outcome") — injected without them, the fixture would be
   * rejected by the schema layer before any waiter could judge it.
   */
  #emitExecutionUpdated(sessionId: string, executionId: string, status: string, messageId: string): void {
    const terminal = status === 'completed' || status === 'failed' || status === 'cancelled' || status === 'interrupted'
    // `messageId` is SCHEMA-OPTIONAL on `execution.updated` (`agentJournal.ts`);
    // `omitExecutionMessageId` models a peer that leaves it off, so a waiter with
    // no id to cut the history at has to anchor the fallback itself.
    const namesMessage = this.#agent().omitExecutionMessageId !== true
    const payload: Record<string, unknown> = {
      executionId,
      status,
      ...(namesMessage ? { messageId } : {}),
      durable: terminal,
      ...(terminal ? { history: { messageRevision: '1', historyRevision: '1' } } : {}),
      ...(status === 'failed'
        ? { error: this.#agent().executionError ?? { reason: 'INTERNAL', message: 'Run failed' } }
        : {}),
    }
    this.#executionUpdates.push({ executionId, status, messageId: namesMessage ? messageId : undefined })
    // The run's assistant message reaches the read fixtures exactly when the
    // run SETTLES — the real peer persists it on completion, not on admission.
    // Every settle path (direct, parked-then-answered, cancel) funnels through
    // here, so the persistence timing has one home.
    if (terminal) this.#appendTerminalMessage()
    this.#notify('agent.events', {
      sessionId,
      subscriptionId: [...this.#subscriptions.values()].find((entry) => entry.sessionId === sessionId)
        ?.subscriptionId,
      streamEpoch: this.#journalEpoch,
      events: [
        { kind: 'execution.updated', seq: String(++this.#watermark), payload },
      ],
    })
  }

  /**
   * A completed run appends its assistant message to the read fixtures.
   *
   * The array is MATERIALIZED onto the options object when the fixture declared
   * none: `?? []` would push into a throwaway and silently serve an empty
   * message list, which is precisely the bug this face would otherwise hide.
   *
   * PREPEND, never dedupe-by-id and never append: the real peer persists a
   * FRESH assistant message per run, and its `agent.messages.list` serves the
   * history NEWEST-FIRST (`listSessionMessages`: an absent cursor returns the
   * most recent page, each `nextCursor` walks one page OLDER). The fixture array
   * is that same order — index 0 is the newest — so a run's message belongs at
   * the FRONT.
   *
   * Two defects this face keeps visible:
   *
   *  - A fake that skipped the push when the id was already present made two
   *    consecutive runs on one session look like a single message, hiding the
   *    terminal aggregate that summed the whole history and re-delivered run
   *    1's reply as run 2's output.
   *  - A fake that APPENDED put the run's message at the OLDEST end, hiding
   *    issue #3's anchor defect (a fallback that read the array's tail and so
   *    reported the oldest assistant message in the session).
   *
   * A fixture that wants a stable id across runs can still set `runMessageId`,
   * but then its text is genuinely the same message and re-reading it is right.
   */
  #appendTerminalMessage(): void {
    const agent = this.#options.agent
    const message = agent?.terminalMessage
    if (agent === undefined || message === undefined) return
    agent.messages ??= []
    agent.messages.unshift(message)
  }

  /** Every interaction, in the wire view the real `interactionsOf` serves. */
  #interactionViews(): FakeInteractionView[] {
    // A REMOVED interaction is not served at all — by the list OR by `get`.
    // Settling one (`setInteractionStatus`) is a different fact: a settled card
    // is still served, which is what makes "the retry's snapshot still
    // resolves" the ordinary shape and removal the one that does not.
    return this.#interactions
      .filter((interaction) => !this.#removedInteractions.has(interaction.interactionId))
      .map((interaction) => this.#interactionView(interaction))
  }

  #interactionView(interaction: FakeInteractionRecord): Record<string, unknown> {
    return {
      interactionId: interaction.interactionId,
      revision: interaction.revision,
      executionId: interaction.executionId,
      toolCallId: interaction.toolCallId,
      status: interaction.status,
      summary: interaction.summary,
      ...(interaction.kind === undefined ? {} : { kind: interaction.kind }),
      ...(interaction.toolName === undefined ? {} : { toolName: interaction.toolName }),
      ...(interaction.hasForm === undefined ? {} : { hasForm: interaction.hasForm }),
      ...(interaction.form === undefined ? {} : { form: interaction.form }),
      inputDigest: this.#digestOf(interaction),
      input: interaction.input ?? {
        text: JSON.stringify({
          questions: [{ question: interaction.summary, options: [{ label: 'ok' }] }],
        }),
      },
    }
  }

  /** The interaction's current input digest (stable across re-projections). */
  #digestOf(interaction: FakeInteractionRecord): string {
    return (
      interaction.inputDigest ??
      sha256Hex(new TextEncoder().encode(stableStringify(interaction.input ?? interaction.summary)))
    )
  }

  /**
   * Failure injection across the two checkpoint faces. `alwaysExpireCheckpoints`
   * is PERSISTENT (never converges); `failNextCheckpointCall` is one-shot.
   */  #consumeInjectedCheckpointFailure(): void {
    const failure = this.#agent().alwaysExpireCheckpoints
      ? { reason: 'CHECKPOINT_EXPIRED', message: 'Preparation lease expired' }
      : this.#failNextCheckpointCall
    if (failure === undefined) return
    if (this.#agent().alwaysExpireCheckpoints !== true) this.#failNextCheckpointCall = undefined
    if (failure.reason === 'CHECKPOINT_EXPIRED' && this.#agent().keepSubscriptionOnInjectedExpiry !== true) {
      // The real peer's `activate` expiry branch calls `reset()`, which drops
      // the subscription and notifies `resetRequired` before throwing. The
      // injected face mirrors that, so the client is not misled into thinking
      // the peer still holds a slot.
      for (const subscription of [...this.#subscriptions.values()]) {
        this.#resetSubscription(subscription, 'CHECKPOINT_EXPIRED')
        break
      }
    }
    throw new FakeRpcError(failure)
  }

  /**
   * The JSON-RPC-level refusal for a method this peer never registered:
   * `-32601`, and NO `data`.
   *
   * Deliberately not `#reply` with a failure: a `FakeFailure` always travels
   * inside `data`, and the point of this arm is that there is nothing there for
   * `failureReason` to read (#381).
   */
  async #replyMethodNotFound(live: LiveConnection, id: unknown): Promise<void> {
    try {
      await live.channel.write({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } })
    } catch {
      // The client vanished mid-reply; nothing to do.
    }
  }

  async #reply(
    live: LiveConnection,
    id: unknown,
    result: Record<string, unknown> | undefined,
    failure?: FakeFailure,
  ): Promise<void> {
    const frame =
      failure === undefined
        ? { jsonrpc: '2.0', id, result: result ?? {} }
        : {
            jsonrpc: '2.0',
            id,
            error: { code: JSON_RPC_ERROR_CODE, message: failure.message, data: { ...failure } },
          }
    try {
      await live.channel.write(frame)
    } catch {
      // The client vanished mid-reply; nothing to do.
    }
  }

  /**
   * Over-budget answer: `'close'` terminates the whole session (the <=2.1.6
   * face), `'refuse'` answers ONE structured `RATE_LIMITED` failure and leaves
   * the socket open (the >=2.1.7 face). Per-connection (per-socket) counting
   * only — no global scheduling, mirroring the real desktop's rate window.
   *
   * The window is over `live.arrivals`, NOT the global `#requestTimestamps`:
   * the global list is the TEST's observation surface (`requestTimestamps`), and
   * judging the cap from it made the limit effectively process-wide, so a second
   * connection's traffic could terminate the first. The comment above was the
   * contract; this is the implementation matching it.
   */
  async #rateLimited(
    live: LiveConnection,
    frame: Record<string, unknown>,
    method: string,
  ): Promise<boolean> {
    const budget = this.#options.rateLimitPerSecond
    if (budget === undefined) return false
    const limited = this.#options.rateLimitMethods
    if (limited !== undefined && !limited.includes(method)) return false
    const windowMs = this.#options.rateLimitWindowMs ?? 1000
    const now = Date.now()
    const arrivals = live.arrivals
    // Only COUNTED methods enter the window: an exempt method (the handshake,
    // or a method a test keeps out of the cap) must not consume the budget it
    // is exempt from. This used to push every frame before the check.
    arrivals.push(now)
    // Drop entries too old to matter, so the per-socket list stays bounded.
    while (arrivals.length > 0 && now - arrivals[0]! >= windowMs) arrivals.shift()
    if (arrivals.length <= budget) return false
    if (this.#options.rateLimitMode === 'refuse') {
      await this.#reply(live, frame.id, undefined, {
        reason: 'RATE_LIMITED',
        message: 'Request rate exceeded',
        retryAfterMs: this.#options.rateLimitRetryAfterMs ?? 50,
      })
      return true
    }
    live.socket.close(1011, 'rate limit exceeded')
    return true
  }
}

/**
 * Max number of request timestamps falling inside any 1-second sliding
 * window — the assertion currency of the client rate-smoothing test.
 */
export function maxRequestsInAnyOneSecondWindow(timestamps: readonly number[]): number {
  let max = 0
  for (let i = 0; i < timestamps.length; i += 1) {
    const count = timestamps.filter((t) => timestamps[i]! <= t && t < timestamps[i]! + 1000).length
    if (count > max) max = count
  }
  return max
}
