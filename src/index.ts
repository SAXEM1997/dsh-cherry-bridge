import { homedir } from 'node:os'
import { join } from 'node:path'
import { DeviceStore } from './deviceStore.js'
import { loadOrCreateIdentity } from './identity.js'
import { DeviceConnection } from './connection.js'
import type { DeviceState, WsDialOptions } from './connection.js'
import {
  CHERRY_SUBAGENT_TOOL_DEFAULT,
  DEFAULT_PER_SESSION_CACHE_BYTES,
  DEFAULT_RATE_BUDGET_PER_SECOND,
} from './defaults.js'
import { pairWithPayload } from './pairing.js'
import { SessionSubscriptions } from './subscriptions.js'
import { cherryScopeToolNames, registerCherryTools, registerCherryToolsWithEngine } from './tools.js'
import type {
  AttachmentServiceLike,
  CherryFsLike,
  CherryToolsContext,
  CherryToolsDeps,
  CherryWorkingDirectoryLike,
  LlmServiceLike,
} from './tools.js'
import { ToolScopeState } from './toolScope.js'
import { CherryToolEngine } from './tools.js'
import { resolveSubagentConfig } from './subagent.js'
import type { SubagentConfig, SubagentConfigResolution } from './subagent.js'
import { createSubagentConfigDocument } from './subagentConfigStore.js'
import type { SubagentConfigDocument } from './subagentConfigStore.js'
import { createSubagentHost } from './subagentHost.js'
import type { SubagentHost } from './subagentHost.js'
import { createToolScopeHost, registerAtomically } from './toolScopeHost.js'
import { CherryToolRegistry } from './toolRegistry.js'
import { registerHttpApi } from './httpApi.js'
import type {
  CherryHttpContext,
  CherryHttpDeps,
  DeviceStateEvent,
  PairingProgressEvent,
} from './httpApi.js'
import type { DiagnosticsError } from './diagnostics.js'
import { truncateErrorMessage } from './diagnostics.js'
import { boundedJoin, failureText } from './text.js'

export const name = 'cherry-remote'

export const inject = ['tools']

/**
 * Plugin assembly — the FULL M3 wiring.
 *
 * Four things live here and nowhere else, because only the assembly can own
 * them:
 *
 *  1. **The device pool** — one lazily created {@link DeviceConnection} per
 *     archive record, shared by the tool face and the HTTP face so a device has
 *     exactly one socket however it is reached. The pool's load-bearing rule is
 *     that a `DeviceConnection` captures its `DeviceRecord` at construction and
 *     never re-reads it, so anything that changes the record must EVICT the
 *     pooled entry (see {@link evictConnection}).
 *  2. **The subscription pool** — one {@link SessionSubscriptions} per device,
 *     whose peer-negotiated `subscriptionsLimit` is read from THAT connection's
 *     hello-effective limits (never a hardcoded constant), plus the notification
 *     routing and the reconnect recovery that keep it live across a link drop.
 *  3. **The two assembly channels** — {@link publishDeviceState} and
 *     {@link publishPairingProgress}, the single fan-out every observer (the SSE
 *     event source, later a UI) subscribes to.
 *  4. **Config resolution** — the plugin-config keys with their fallbacks,
 *     applied to the objects that take them as constructor arguments.
 *
 * ## The four-line subscription wiring (brief Step 3)
 *
 *  - **subs factory** — {@link subsFor}: `subs(deviceId)` returns (lazily
 *    creating) that device's `SessionSubscriptions`.
 *  - **notification routing** — the `rpc.onNotification` hook installed in
 *    {@link connectionFor} hands every peer notification to that device's
 *    subscription layer, which is the only thing that reads the event stream.
 *  - **subscription recovery** — {@link recoverSubscriptions} runs on every
 *    transition INTO `connected`, re-ensuring each active session at its last
 *    cursor.
 *  - **event source** — the same `onState` hook publishes
 *    {@link DeviceStateEvent}s onto the assembly channel the SSE route consumes.
 *
 * Pairing's `onStatus(stage)` bridges to {@link publishPairingProgress} in
 * {@link assemblyDeps}'s `pair` member.
 */

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

export interface CherryBridgeConfig {
  /**
   * The EXPERIMENTAL subagent subsystem — off unless this object says otherwise.
   *
   * Nothing is registered while it is absent or `enabled: false`: a model should
   * not see a feature the operator has not turned on, and a delegation is a whole
   * agent run on someone's desktop rather than a cheap tool call. See
   * {@link SubagentConfig} for the fields; `resolveSubagentConfig` validates them
   * and every unusable one is named in the subsystem's own reason.
   */
  subagent?: SubagentConfig
  /**
   * Plugin data directory holding `identity.key` and `devices.json`, both
   * 0600. Omitted follows `$DSH_HOME`, then `~/.dsh`.
   */
  dataDir?: string
  /**
   * Second-level smoothed request budget per device for the business RPCs on
   * the SHARED tier, handed to {@link DeviceConnection}. Omitted uses
   * {@link DEFAULT_RATE_BUDGET_PER_SECOND}.
   *
   * The CONTENT tier is not configurable on its own: it DERIVES from this value
   * at the 8 : 1 production ratio (`DEFAULT_CONTENT_READ_BUDGET_PER_SECOND` /
   * `DEFAULT_RATE_BUDGET_PER_SECOND`), so the default 32 yields the 256/s
   * content tier and lowering this lowers both. UPWARD the derivation stops at
   * the peer's 512/s content allowance (issue #111): a value above 64 no longer
   * scales that tier, it only spends the shared tier's margin. Raising this
   * toward the peer's own lines spends margin: on a <=2.1.6 desktop that is
   * BOTH tiers (64 shared / 512 content), while on 2.1.7 only the shared line
   * moves (256 there). See `DEFAULT_CONTENT_READ_BUDGET_PER_SECOND` for the
   * numbers.
   */
  rateBudgetPerSecond?: number
  /**
   * LOCAL per-session event-cache byte budget for {@link SessionSubscriptions}
   * (not a protocol value). Omitted uses {@link DEFAULT_PER_SESSION_CACHE_BYTES}.
   */
  perSessionCacheBytes?: number
  /**
   * FLAT `tls.connect` options for every `wss` dial (issue #133): the operator's
   * TLS trust for a desktop behind a private CA or a self-signed TLS front.
   * `ws` forwards this bag straight to Node's TLS layer, so `{ ca: <pem> }` and
   * `{ rejectUnauthorized: false }` belong at the TOP level — the `{ tls: {…} }`
   * shape (`https`' wrapper) is not recognised by `ws` and is refused here.
   * Applied to BOTH dial sites: the steady-state pool and pairing.
   *
   * NEVER persisted in the record, never logged, never reported: a `ca` is PEM
   * CONTENT, and trust is a grant the operator makes, not a fact the desktop
   * asserts about itself.
   */
  wsTls?: WsDialOptions
}

/**
 * The plugin-config values that reach constructor arguments, resolved once: the
 * two numeric budgets with their defaults applied, and the validated TLS trust
 * bag (see {@link dialOptions}).
 *
 * Resolved ONCE per `apply` and threaded explicitly, rather than re-read at each
 * construction site: a config surface that can change between two constructions
 * of the same pool would let two devices of one plugin disagree about the budget.
 */
export interface ResolvedBridgeConfig {
  rateBudgetPerSecond: number
  perSessionCacheBytes: number
  wsTls: WsDialOptions | undefined
}

/**
 * The second-level smoothed request budgets (both pacing tiers) and the
 * per-session cache budget.
 *
 * Declared in `defaults.ts` and re-exported here: the connection and
 * subscription layers apply these SAME constants, so a single source is what
 * keeps the assembly's documented default from drifting away from the value
 * those layers actually fall back to. The names stay exported from this module
 * (the plugin's public entry) for callers and the contract test — including
 * the CONTENT tier, which is not a config key but is the other half of the
 * same pacing policy and must be readable from the package's own entry.
 */
export {
  DEFAULT_CONTENT_READ_BUDGET_PER_SECOND,
  DEFAULT_PER_SESSION_CACHE_BYTES,
  DEFAULT_RATE_BUDGET_PER_SECOND,
} from './defaults.js'

/** Applies the documented fallbacks and validates the plugin config's keys. */
export function resolveBridgeConfig(config: CherryBridgeConfig = {}): ResolvedBridgeConfig {
  return {
    rateBudgetPerSecond: positive('rateBudgetPerSecond', config.rateBudgetPerSecond, DEFAULT_RATE_BUDGET_PER_SECOND),
    perSessionCacheBytes: positive('perSessionCacheBytes', config.perSessionCacheBytes, DEFAULT_PER_SESSION_CACHE_BYTES),
    wsTls: dialOptions(config.wsTls),
  }
}

/**
 * A configured positive number, or the fallback when absent/unusable.
 *
 * An ABSENT key is the documented default and says nothing; a key that is
 * PRESENT but unusable (`null`, `0`, `-1`, `NaN`, a string from a hand-edited
 * config) is a deployment mistake that silently changes behaviour, so it is
 * warned about by name rather than swallowed — the caller gets the fallback they
 * would have got anyway, plus the reason it was not their value.
 *
 * `null` is warned about rather than treated as absent, and that is a
 * correction, not pedantry: a YAML key written as `rateBudgetPerSecond:` parses
 * to `null`, and the operator who wrote that line believes they configured
 * something. Only `undefined` — the key genuinely not being there — is silent.
 */
function positive(key: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    console.warn(
      `[cherry-remote] config "${key}" must be a positive number (got ${JSON.stringify(value)}); ` +
        `falling back to ${fallback}`,
    )
    return fallback
  }
  return value
}

/** The keys {@link WsDialOptions} carries; anything else is a config mistake. */
const WS_TLS_KEYS: ReadonlySet<string> = new Set(['rejectUnauthorized', 'ca'])

/** The shape a non-object config value arrived as, for a value-free warning. */
function shapeOf(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * One `ca` entry: PEM CONTENT for a string, non-empty bytes for a Buffer.
 *
 * A string is the certificate TEXT itself, NEVER a file path: `tls.connect`
 * would happily read whatever path it is handed, so accepting `'/etc/ssl/ca.pem'`
 * would load bytes the operator never inspected. The header check is a SHAPE
 * check only — whether the PEM parses beyond `-----BEGIN` is Node's business,
 * and an unparseable body fails the handshake loudly, which is the honest
 * verdict. Buffers keep the non-empty test with no header requirement: DER and
 * programmatically built PEM bytes are legitimate `ca` values.
 */
function certificateEntry(value: unknown): boolean {
  if (typeof value === 'string') return value.trimStart().startsWith('-----BEGIN')
  if (Buffer.isBuffer(value)) return value.length > 0
  return false
}

/**
 * A configured TLS trust bag, or `undefined` when absent/unusable.
 *
 * ABSENT is the documented default (Node's trust store) and says nothing —
 * exactly like {@link positive}. A key that is PRESENT but unusable is a
 * deployment mistake that silently changes which peers are reachable, so it is
 * warned about by name rather than swallowed — but NEVER by value: a `ca` is
 * PEM CONTENT, and a certificate must not reach a log.
 *
 * FAIL CLOSED, WHOLE OBJECT. One unknown or malformed entry discards the WHOLE
 * bag rather than forwarding the parts that happen to look right. Trust must be
 * applied AS WRITTEN: a partially applied bag would reach some peers and not
 * others with nothing telling the operator which half took effect, and their
 * `ca` intention would be silently replaced by Node's default store. The
 * fallback is "no override" — the same state as absent.
 */
function dialOptions(value: unknown): WsDialOptions | undefined {
  if (value === undefined) return undefined
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    console.warn(
      `[cherry-remote] config "wsTls" must be a plain object of flat tls.connect options ` +
        `(got ${shapeOf(value)}); ignoring it`,
    )
    return undefined
  }
  const record = value as Record<string, unknown>
  const unknownKeys = Object.keys(record).filter((key) => !WS_TLS_KEYS.has(key))
  if (unknownKeys.length > 0) {
    // The `{ tls: {…} }` wrapper is the common mistake (`https`' shape, which
    // `ws` ignores), so naming the offending keys points straight at it.
    console.warn(
      `[cherry-remote] config "wsTls" carries unsupported key(s) ${unknownKeys.join(', ')}; ` +
        'only flat rejectUnauthorized / ca are accepted — ignoring the whole object',
    )
    return undefined
  }

  const rejectUnauthorized = record['rejectUnauthorized']
  if (rejectUnauthorized !== undefined && typeof rejectUnauthorized !== 'boolean') {
    // FIELD only — a config value never enters the message.
    console.warn(
      '[cherry-remote] config "wsTls.rejectUnauthorized" must be a boolean; ignoring the whole object',
    )
    return undefined
  }

  const ca = record['ca']
  if (ca !== undefined) {
    const usable = Array.isArray(ca)
      ? ca.length > 0 && ca.every((entry) => certificateEntry(entry))
      : certificateEntry(ca)
    if (!usable) {
      // FIELD only — never the value: a `ca` is certificate text.
      console.warn(
        '[cherry-remote] config "wsTls.ca" must be PEM CONTENT (the certificate text itself, ' +
          'not a file path) — a "-----BEGIN" string, a non-empty Buffer, or a non-empty array ' +
          'of those; ignoring the whole object',
      )
      return undefined
    }
  }

  // `{}` (or an explicit `undefined` value) is the documented default written
  // out: no override, and no warning.
  if (rejectUnauthorized === undefined && ca === undefined) return undefined
  return {
    ...(rejectUnauthorized === undefined ? {} : { rejectUnauthorized }),
    ...(ca === undefined ? {} : { ca: ca as WsDialOptions['ca'] }),
  }
}

/** The context slice `apply` touches beyond the HTTP face's own services. */
export interface CherryBridgeContext extends CherryHttpContext, CherryToolsContext {
  effect?(callback: () => () => void): unknown
}

/** The data directory convention every DSH plugin follows. */
export function resolveDataDir(config: CherryBridgeConfig = {}, env = process.env): string {
  if (config.dataDir !== undefined && config.dataDir !== '') return config.dataDir
  const home = env['DSH_HOME']
  if (home !== undefined && home !== '') return join(home, 'cherry-remote')
  return join(homedir(), '.dsh', 'cherry-remote')
}

// ---------------------------------------------------------------------------
// Assembly state
// ---------------------------------------------------------------------------

interface AssemblyState {
  store: DeviceStore
  /**
   * The EXPERIMENTAL subagent subsystem for this apply, when one was mounted.
   *
   * Held on the state rather than returned because the settings page reaches it
   * through the HTTP face (#233); a re-apply replaces it, so a panel never reads
   * a previous assembly's verdict.
   */
  subagents?: SubagentHost
  /**
   * The experiment's configuration document for THIS apply (#233).
   *
   * Read ONCE, at assembly: the switch decides which registrations happen, so a
   * per-request read could not change them — and the settings page's PUT writes
   * this document for the NEXT apply, which is why the route reports whether a
   * restart is still owed rather than pretending to hot-reload.
   */
  subagentConfig: SubagentConfigDocument
  /**
   * The decision this apply made from that document, or `undefined` before it
   * resolved. The settings page compares it with the SAVED document to answer
   * "does this need a restart" — the one comparison a page cannot make itself
   * without a second copy of the resolver.
   */
  subagentResolution?: SubagentConfigResolution
  /**
   * The scope document's in-memory authority — the ONE owner of the document,
   * the degradation set and the judgement generation (spec §6.1). `apply` replaces this placeholder with the instance
   * bound to the current data directory BEFORE any face can read it.
   */
  scope: ToolScopeState
  /**
   * The scope subsystem's recompute entry, wired by `apply` from the host it
   * just mounted. Read through the state (like `store`/`identity`) rather than
   * captured by `assemblyDeps()`, so a re-apply moves the HTTP face onto the
   * NEW host's entry point instead of the previous one's.
   */
  recomputeScope: () => void
  /** Resolved once the identity load settles; pairing reads it lazily. */
  identity: Uint8Array | undefined
  /**
   * The identity load's failure, once it has failed. Distinguishes "the load is
   * still in flight" from "the load is over and it FAILED" — without it, every
   * later call reports "still loading; retry in a moment" forever, which sends
   * the caller to retry a load that will never complete and hides the real cause.
   */
  identityError: unknown
  /**
   * The identity bootstrap THIS apply started, as a promise that always
   * resolves (both arms are handled where it is created).
   *
   * `identity.key` appearing on disk is NOT the same event as `identity`
   * becoming readable: `persistIdentity` writes the file first, and the
   * assignment runs a microtask later. Anything that waits for the FILE can
   * still find `requireIdentity()` reporting "still loading; retry in a
   * moment" — the race behind #269's toolsManage ③k instance. This is the
   * settle point that actually corresponds to `identity` being set.
   */
  identityReady: Promise<void>
  /**
   * The current apply's resolved config. Held on the state (rather than closed
   * over) because the pool helpers are module functions the HTTP face and the
   * tool face both call: a re-apply must move BOTH faces onto the new config.
   */
  rateBudgetPerSecond: number
  perSessionCacheBytes: number
  /**
   * The current apply's TLS trust bag (issue #133), handed to BOTH dial sites —
   * the pooled connection and pairing's temporary channel. Held on the state for
   * the same reason as the two numeric values: a re-apply must move both faces
   * onto the new config. `undefined` = Node's default trust store.
   */
  wsTls: WsDialOptions | undefined
  /**
   * The engine THIS apply built, or `undefined` before it is built.
   *
   * Held on the state rather than closed over because the HTTP face's deps are
   * assembled BEFORE the engine exists (the engine is built at the end of
   * `apply`, after the scope host that needs its tool names), so the one thing
   * that reaches it — the candidate seam behind `GET /subagent/targets` (#260) —
   * must resolve it lazily. A re-apply replaces it, so a request can never read
   * a previous assembly's engine.
   */
  engine?: CherryToolEngine
  readonly connections: Map<string, DeviceConnection>
  /**
   * One subscription layer per device, sharing nothing with its siblings: the
   * peer's subscription cap is negotiated per CONNECTION, so the LRU pool that
   * enforces it must be per connection too.
   */
  readonly subscriptions: Map<string, SessionSubscriptions>
  readonly deviceStateListeners: Set<(event: DeviceStateEvent) => void>
  readonly pairingProgressListeners: Set<(event: PairingProgressEvent) => void>
  /** The previous `apply`'s teardown, so a re-apply rebinds instead of stacking. */
  disposers: Array<() => void>
  /**
   * Connections the pool has BUILT since the last `apply` — the "连接统计"
   * dimension of the diagnostics report. Deliberately NOT an RPC counter: the
   * transport layer owns request accounting, and re-deriving it here would
   * mean a second, drifting source.
   */
  connectionsBuilt: number
  /**
   * The bounded ring of recent error summaries `GET /diagnostics` serves.
   * Deliberately small and in-memory: it exists to answer "what just went
   * wrong", not to be a log store. Only the reason and a sanitized message are
   * kept — never a payload.
   */
  readonly recentErrors: DiagnosticsError[]
}

/** How many recent errors the diagnostics ring holds. */
const RECENT_ERROR_LIMIT = 20

/**
 * Records one error summary for the diagnostics endpoint.
 *
 * TWO bounds, both real:
 *
 *  - the ring keeps at most {@link RECENT_ERROR_LIMIT} entries, and
 *  - the `message` is truncated to {@link ERROR_MESSAGE_MAX} characters here
 *    too, so an over-long string never enters memory in the first place. The
 *    HTTP boundary applies the same cap again (`sanitizeDiagnostics`), which is
 *    the one that actually protects the endpoint — this one is cheap
 *    defense in depth.
 *
 * PRODUCER DISCIPLINE (not enforced by types): pass pre-redacted static context
 * — a device id, a state name, a protocol reason. NEVER a peer-echoed payload:
 * `message` is the only free-text field that reaches the report, and the
 * truncation bounds its LENGTH, not its sensitivity.
 */
export function noteError(entry: DiagnosticsError): void {
  state.recentErrors.unshift({ ...entry, message: truncateErrorMessage(entry.message) })
  if (state.recentErrors.length > RECENT_ERROR_LIMIT) state.recentErrors.length = RECENT_ERROR_LIMIT
}

const state: AssemblyState = {
  store: new DeviceStore(join(tmpdirFallback(), 'devices.json')),
  // Placeholders, exactly like `store`: `apply` replaces both before any face
  // can read them, and `recomputeScope` has no round to run until it does.
  scope: new ToolScopeState({ file: join(tmpdirFallback(), 'scope.json') }),
  recomputeScope: () => undefined,
  subagentConfig: createSubagentConfigDocument({
    file: join(tmpdirFallback(), 'subagent.json'),
    seed: undefined,
  }),
  identity: undefined,
  identityError: undefined,
  identityReady: Promise.resolve(),
  rateBudgetPerSecond: DEFAULT_RATE_BUDGET_PER_SECOND,
  perSessionCacheBytes: DEFAULT_PER_SESSION_CACHE_BYTES,
  wsTls: undefined,
  connections: new Map(),
  subscriptions: new Map(),
  deviceStateListeners: new Set(),
  pairingProgressListeners: new Set(),
  disposers: [],
  connectionsBuilt: 0,
  recentErrors: [],
}

/** A placeholder archive path; `apply` always replaces it before any use. */
function tmpdirFallback(): string {
  return join(homedir(), '.dsh', 'cherry-remote')
}

/** Fans one device's state transition out to every observer (SSE, later tools). */
function publishDeviceState(event: DeviceStateEvent): void {
  for (const listener of [...state.deviceStateListeners]) {
    try {
      listener(event)
    } catch (error) {
      console.warn(`[cherry-remote] device-state listener threw for ${event.deviceId}`, error)
    }
  }
}

function publishPairingProgress(event: PairingProgressEvent): void {
  for (const listener of [...state.pairingProgressListeners]) {
    try {
      listener(event)
    } catch (error) {
      console.warn('[cherry-remote] pairing-progress listener threw', error)
    }
  }
}

function requireIdentity(): Uint8Array {
  if (state.identity === undefined) {
    // FAILED and STILL-LOADING are different answers. Reporting "still loading;
    // retry in a moment" after the load has already rejected sends the caller to
    // retry forever and hides the cause; the failed branch names the failure.
    if (state.identityError !== undefined) {
      const reason =
        state.identityError instanceof Error ? state.identityError.message : String(state.identityError)
      throw new Error(
        `cherry-remote: the device identity FAILED to load (${reason}); ` +
          'fix the plugin data directory (see the logs) and re-apply the plugin',
      )
    }
    throw new Error('cherry-remote: the device identity is still loading; retry in a moment')
  }
  return state.identity
}

// ---------------------------------------------------------------------------
// The connection pool
// ---------------------------------------------------------------------------

/**
 * The per-device connection pool: one lazily created {@link DeviceConnection}
 * per record, kept so a device's state survives repeated reads by either face.
 *
 * Three rules make the pool safe, and each one guards a real defect:
 *
 *  - **Never await `connect()` across a cycle.** `DeviceConnection.connect()`
 *    rejects on the FIRST attempt while its backoff loop keeps retrying in the
 *    background, and its `#cycle` is settled without cycle-identity guarding —
 *    so holding a `connect()` promise across a close-then-reconnect window can
 *    surface a spurious rejection belonging to the previous cycle. The
 *    assembly's flows (upsert-then-connect, evict-then-connect) therefore never
 *    do; the state channel is how progress is observed, not the promise.
 *  - **A terminal state is final for that INSTANCE.** `identity-mismatch`,
 *    revoked grants, an incompatible protocol version and `UNAUTHENTICATED` all
 *    stop the retry loop. The only repair is eviction, so the next `connect()`
 *    builds a fresh instance — a terminal connection is never resurrected.
 *  - **Eviction is the only way a record edit is observed.** See
 *    {@link evictConnection}.
 */
function connectionFor(deviceId: string): DeviceConnection {
  const existing = state.connections.get(deviceId)
  if (existing !== undefined) return existing

  const record = state.store.list().find((device) => device.deviceId === deviceId)
  if (record === undefined) throw new Error(`cherry-remote: no device ${deviceId}`)

  const connection = new DeviceConnection({
    identity: requireIdentity(),
    record,
    rateBudgetPerSecond: state.rateBudgetPerSecond,
    // Spread-if-present, never `wsOptions: undefined`: the option is optional,
    // and an absent key is the honest "no override" (Node's trust store).
    ...(state.wsTls === undefined ? {} : { wsOptions: state.wsTls }),
    // The archive write-back (issue #143). The connection has already merged the
    // addresses into its OWN record — this instance's next reconnect dials them
    // — so the only job here is durability. It goes through
    // `DeviceStore.learnEndpoints`, NOT `upsert(record)`: the store's record
    // carries the token of the PAIRING while the connection's mirrors the live
    // one, and an `upsert` of the connection's copy would put a
    // connection-scoped credential into the archive.
    onAdvertisedEndpoints: (endpoints) => {
      // `record` is THIS connection's clone: its `desktopIdentity` is the pin the
      // answer was validated against, so a re-pair under the same deviceId cannot
      // receive an address learned from the previous pairing.
      state.store.learnEndpoints(deviceId, endpoints, record.desktopIdentity)
    },
    // The relay's write-back (#438) rides the SAME rule: the pin the answer was
    // validated against, and a store writer that never clears on a null
    // advertisement.
    onAdvertisedRelay: (relay) => {
      state.store.learnRelay(deviceId, relay, record.desktopIdentity)
    },
  })
  state.connectionsBuilt += 1
  connection.onState((deviceState: DeviceState) => {
    // INFO-LEVEL STATE TRANSITIONS (spec §5): an operator watching a link flapping
    // needs the migration trail, and the ids are already whitelisted. No payload,
    // no token — just who went where.
    console.info(`[cherry-remote] device ${deviceId} state -> ${deviceState}`)
    // The event source (ruling 9): every transition reaches the SSE fan-out.
    publishDeviceState({
      deviceId,
      state: deviceState,
      ...(connection.relayGrantRequired ? { relayProblem: 'grant-required' as const } : {}),
    })
    // Diagnostics (§5 「最近错误摘要」): landing in `offline` after having been up
    // is the connection-level error an operator comes to this report for.
    if (deviceState === 'offline' || deviceState === 'identity-mismatch') {
      noteError({
        at: new Date().toISOString(),
        deviceId,
        reason: deviceState === 'identity-mismatch' ? 'IDENTITY_MISMATCH' : 'CONNECTION_OFFLINE',
        message: `device transitioned to ${deviceState}`,
      })
    }
    // Subscription recovery (ruling 8): a transition INTO `connected` means the
    // link is back, and the peer has forgotten every subscription with it.
    if (deviceState === 'connected') void recoverSubscriptions(deviceId)
  })
  // Notification routing (ruling 7): the subscription layer is the ONE reader of
  // the peer's event stream, so every notification is handed to it. The layer
  // tolerates methods it does not know.
  connection.rpc.onNotification((method, params) => {
    try {
      subsFor(deviceId).handleNotification(method, params)
    } catch (error) {
      // ONE bounded STRING (issue #161): the old form passed the error OBJECT,
      // so the console printed the error's name/message/stack with nothing
      // bounding it. The layer's handler throws for no schema-valid
      // notification today, but THIS try also calls `subsFor(deviceId)` →
      // `connectionFor()`, which does throw today (`no device …` when the
      // record was removed mid-race) — and a future handler throw must not hand
      // the console an object either. Ceiling: `[cherry-remote] notification "`
      // (30) + the notification schema's `method` cap (128) + `" for ` (6) +
      // deviceId + ` failed: ` (9) + LOG_TEXT_MAX (240).
      console.warn(
        `[cherry-remote] notification "${method}" for ${deviceId} failed: ${failureText(error)}`,
      )
    }
  })
  state.connections.set(deviceId, connection)
  // connect() rejects on the FIRST attempt while the backoff loop keeps
  // retrying in the background; the state channel already reported `offline`,
  // so there is nothing for the assembly to escalate.
  void connection.connect().catch(() => {})
  return connection
}

/**
 * Drops one pooled connection, closing it first so a stale socket cannot
 * outlive its record. The next `connect()` builds a fresh instance from the
 * current store record — the only way a `DeviceConnection` can observe an
 * edited address, a re-enabled flag or a RE-PAIRED record, since it captures
 * its `DeviceRecord` at construction and never re-reads it.
 *
 * The closure is AWAITED, so a caller that has a reason to care can order
 * against it: `cherry_unpair` must not delete the archive entry while the
 * socket it is holding is still up. Callers that do not care (a re-apply, the
 * HTTP face's maintenance paths) simply ignore the returned promise.
 *
 * The device's subscription layer goes with it: it is bound to the socket's rpc
 * facade and its peer-negotiated cap, so keeping it would leave the next
 * connection's notifications routed into a stale LRU pool. BOTH entries are
 * claimed in the synchronous prefix below, which is what makes that promise
 * hold for fire-and-forget callers too.
 */
async function evictConnection(deviceId: string): Promise<void> {
  // BOTH map entries are claimed SYNCHRONOUSLY, before the first `await`, and
  // that is load-bearing twice over:
  //
  //  1. `DeviceConnection.close()` contains no `await`, so awaiting it still
  //     yields a microtask. Reading the subscription map after that yield let a
  //     caller which clears the maps synchronously right after a
  //     fire-and-forget eviction (the re-apply and teardown paths) empty them
  //     first: the subscription phase then found nothing and `dispose()` was
  //     NEVER called, leaving parked waiters to hang out their whole timeout.
  //  2. A layer installed during that gap (a fresh connect racing the eviction)
  //     would otherwise be stolen by this eviction and disposed as though it
  //     were the stale one. Claiming the entry up front means we only ever
  //     dispose the instance THIS eviction owns.
  const connection = state.connections.get(deviceId)
  if (connection !== undefined) state.connections.delete(deviceId)
  const subscriptions = state.subscriptions.get(deviceId)
  if (subscriptions !== undefined) state.subscriptions.delete(deviceId)

  if (subscriptions !== undefined) {
    // The subscription layer goes FIRST: it releases the peer subscriptions over
    // the still-live socket, and it rejects any parked waiter. Closing the
    // connection first would make every `agent.subscriptions.close` fail with
    // the offline fail-fast, leaving the peer to reap the subscriptions on its
    // own and the release path noisy.
    try {
      await subscriptions.dispose()
    } catch (error) {
      console.warn(`[cherry-remote] device ${deviceId} subscription dispose failed`, error)
    }
  }
  if (connection !== undefined) {
    try {
      await connection.close()
    } catch (error) {
      console.warn(`[cherry-remote] device ${deviceId} close failed during eviction`, error)
    }
  }
}

/**
 * Evicts EVERY pooled device, as one awaited group.
 *
 * The key snapshot is taken synchronously and each eviction claims its own map
 * entries in the same turn, so no entry can be missed and the maps are empty by
 * the time the first `await` yields — there is deliberately no `clear()` here.
 * That matters for both bulk callers:
 *
 *  - the re-apply path (a reload with a different data dir) drops the previous
 *    archive's pool, and
 *  - the `ctx.effect` teardown releases it on plugin disable/unload.
 *
 * Both used to fire-and-forget the evictions and then `clear()` the maps, which
 * raced each eviction's subscription phase: `dispose()` never ran and parked
 * `cherry_wait` waiters were left to hang out their full timeout.
 *
 * A failure on one device never blocks the rest — each eviction already isolates
 * its own errors.
 */
async function evictAllConnections(): Promise<void> {
  const deviceIds = [...state.connections.keys()]
  for (const deviceId of [...state.subscriptions.keys()]) {
    if (!deviceIds.includes(deviceId)) deviceIds.push(deviceId)
  }
  await Promise.all(deviceIds.map((deviceId) => evictConnection(deviceId)))
}

// ---------------------------------------------------------------------------
// The subscription pool and its recovery line
// ---------------------------------------------------------------------------

/**
 * The subs factory (ruling 5): the device's subscription layer, created on
 * first use.
 *
 * `subscriptionsLimit` comes from THAT connection's hello-effective limits —
 * never a constant, because the peer's advertised cap is what the local LRU has
 * to stay inside (local eviction must happen BEFORE the peer can answer
 * RESOURCE_EXHAUSTED). Every caller reaches this only once its device is
 * `connected` (the tools refuse a non-connected device, and notifications only
 * arrive on a live link), which is exactly when the hello limits are real. The
 * constructor's own fallback covers the one exception: a `connected` event
 * whose recovery line finds no pool yet, where nothing can be subscribed anyway.
 */
function subsFor(deviceId: string): SessionSubscriptions {
  const existing = state.subscriptions.get(deviceId)
  if (existing !== undefined) return existing

  const connection = connectionFor(deviceId)
  const created = new SessionSubscriptions(connection.rpc, {
    subscriptionsLimit: connection.limits.subscriptions,
    perSessionCacheBytes: state.perSessionCacheBytes,
    // The peer's OWN un-acked window when hello advertised it (protocol 0.7.0
    // peers do); absent falls back to the pinned constant inside the layer.
    // A PROVIDER, not a value: the layer outlives a reconnect, and `limits` is
    // rebuilt by every hello — a pinned number would freeze the first answer.
    unackedBytes: () => connection.limits.unackedBytes,
  })
  state.subscriptions.set(deviceId, created)
  // INFO (spec §5 「订阅建立」): the layer is announced with the cap it was
  // actually built against — the peer-negotiated one, which is the number an
  // operator needs when the peer starts refusing subscribes.
  console.info(
    `[cherry-remote] subscription layer established for ${deviceId} ` +
      `(peer limit ${connection.limits.subscriptions})`,
  )
  return created
}

/**
 * Bounds the link-recovery line's session-id list (issue #155).
 *
 * The number of ENTRIES is bounded only by the peer-advertised hello
 * `subscriptions` — a number the peer chooses, not one this assembly can size —
 * and a session id is the protocol's `opaqueId` (≤ 256 characters). The old
 * `sessions.join(', ')` therefore emitted `entries × 258` characters into one
 * info line: the protocol's own `remoteLimits.subscriptions` = 8 still allows
 * ~2 KB, and a peer advertising more grows the line with no ceiling at all. The
 * text is peer-controlled (the ids are echoed back from what the peer accepted
 * as subscriptions), so it needs a LOCAL bound like every other such log.
 *
 * `RECOVERY_SESSIONS_MAX` = 320 is the joined ids' budget: eight normal
 * 36-char UUIDs render as 8 × 36 + 7 × 2 = 302 characters, so the protocol's
 * own subscription cap fits WHOLE — the bound bites only on a peer that
 * advertises more room, or on a malformed over-long id.
 * `RECOVERY_SESSION_ID_MAX` = 256 is that `opaqueId` cap, so a schema-valid id
 * is never clipped; only a malformed one is. A list that stops early names the
 * count (`(+K more)`) and rides ON TOP of the budget; entries are never dropped
 * silently. The bound is on the LOG only — the loop still re-ensures every
 * session.
 */
const RECOVERY_SESSIONS_MAX = 320
const RECOVERY_SESSION_ID_MAX = 256

/**
 * The reconnect recovery line (ruling 8): every session this device had
 * subscribed is re-ensured at its LAST cursor, so the peer replays only what
 * this harness has not yet consumed.
 *
 * A failure is per-session and never aborts the rest: one session the peer
 * refuses to replay must not cost the others their subscription. Nothing is
 * escalated to the caller because there is no caller — the state transition
 * that triggered this has already been published.
 */
async function recoverSubscriptions(deviceId: string): Promise<void> {
  // Resolve an EXISTING layer only: a device with no subscriptions has nothing
  // to recover, and creating one here would fabricate state for a device that
  // never asked to subscribe.
  const subscriptions = state.subscriptions.get(deviceId)
  if (subscriptions === undefined) return

  const sessions = subscriptions.activeSessions()
  // INFO (spec §5 「订阅建立与恢复」): the recovery line announces what it is
  // about to re-ensure, once per link recovery rather than once per session.
  // Ids only — a session id is whitelisted, an event payload is not. The id
  // list is bounded by {@link RECOVERY_SESSIONS_MAX} (issue #155); the
  // `subscription(s)` count above it is the TRUE total, so a clipped list still
  // says how many sessions are being recovered.
  if (sessions.length > 0) {
    console.info(
      `[cherry-remote] recovering ${sessions.length} subscription(s) for ${deviceId}: ${boundedJoin(
        sessions,
        { max: RECOVERY_SESSIONS_MAX, itemMax: RECOVERY_SESSION_ID_MAX },
      )}`,
    )
  }

  for (const sessionId of sessions) {
    // The READ is inside the isolation too: it consults the layer's own state,
    // so a layer that throws here (a disposed or half-rebuilt one) must cost
    // only THIS session, not every session after it in the loop.
    try {
      const result = subscriptions.read(sessionId)
      const cursor = 'events' in result ? result.nextCursor : undefined
      await subscriptions.ensure(sessionId, cursor)
      console.info(
        `[cherry-remote] subscription recovered for ${deviceId} session ${sessionId}` +
          (cursor === undefined ? '' : ` at seq ${cursor.seq}`),
      )
    } catch (error) {
      // ONE bounded STRING (issue #161). The catch is peer-triggered:
      // `ensure` subscribes over the live link, and its failure message is the
      // peer's JSON-RPC `error.message` verbatim (up to the 512-char failure
      // schema cap) or a transport message. The old form handed the error
      // OBJECT to the console, which then printed the stack plus every own
      // property unbounded.
      console.warn(
        `[cherry-remote] re-subscribing session ${sessionId} of ${deviceId} failed: ${failureText(error)}`,
      )
    }
  }
}

// ---------------------------------------------------------------------------
// Assembly dependencies (the shape both faces receive)
// ---------------------------------------------------------------------------

/** One dep object, shared by both faces, so there is exactly ONE pool. */
/** Looks up an OPTIONAL host service without making it an injection gate. */
function hostService<T>(ctx: CherryBridgeContext, name: string): T | undefined {
  const get = (ctx as { get?: (service: string) => unknown }).get
  return get?.call(ctx, name) as T | undefined
}

function assemblyDeps(ctx: CherryBridgeContext): CherryHttpDeps & CherryToolsDeps {
  return {
    store: state.store,
    // The scope document's authority and the recompute entry, read through the
    // assembly state exactly like `store`/`identity`: a re-apply rebinds both on
    // the state, and this one dep object follows it without a second writer.
    scope: state.scope,
    recomputeScope: () => state.recomputeScope(),
    /**
     * The experiment's two faces (#233) — the document the settings page edits
     * and the verdict the assembly reached from it.
     *
     * Every member is LAZY: this deps object is built before the subsystem is
     * mounted, so a captured `state.subagents` would be the one from before the
     * mount. `status()`'s fallback is what the host itself answers before its
     * mount (`pending` + `awaiting-injection`), not an invented state — and a
     * served request cannot observe that window, since `apply` finishes before
     * the web server can dispatch.
     */
    subagent: {
      document: {
        read: () => state.subagentConfig.read(),
        save: (body, expectedRevision) => state.subagentConfig.save(body, expectedRevision),
      },
      status: () => state.subagents?.status() ?? { state: 'pending', reason: { code: 'awaiting-injection' } },
      running: () => state.subagentResolution,
      /**
       * The candidate seam behind `GET /subagent/targets` (#260).
       *
       * Resolved through the state on every CALL, not captured: `assemblyDeps()`
       * runs before `apply` builds the engine, and a re-apply must move this face
       * onto the new engine (whose pool, caches and store are the new ones).
       *
       * The engine is always built by `apply` before any request can be
       * dispatched, so the throw below is a wiring fault rather than a state a
       * served request can observe — and it is a THROW rather than an empty
       * candidate list on purpose: an empty list is a claim ("this device has no
       * agents"), which is the one answer that would make an operator save a
       * broken configuration believing the dropdown had been read.
       */
      targets: (device, agentId) => {
        const engine = state.engine
        if (engine === undefined) throw new Error('cherry-remote: the candidate seam is not wired yet')
        return engine.listTargets(device, agentId)
      },
      /**
       * The picker seam behind `GET /subagent/models` (#426). Lazily resolved for
       * the same reason {@link targets} is, and a throw here is the same wiring
       * fault rather than a state a served request can reach.
       */
      models: (device, agentId) => {
        const engine = state.engine
        if (engine === undefined) throw new Error('cherry-remote: the candidate seam is not wired yet')
        return engine.listModels(device, agentId)
      },
    },
    /**
     * The host filesystem / working directory, used ONLY by `cherry_send`'s
     * attachment upload (issue #306). Resolved lazily: this object is built
     * before every host service has mounted, and a test rig that never uploads
     * never touches either service.
     */
    fs: () => hostService<CherryFsLike>(ctx, 'fs'),
    workingDirectory: () => hostService<CherryWorkingDirectoryLike>(ctx, 'workingDirectory'),
    /**
     * The pairing seam, shared by `cherry_pair` and `POST /pair`.
     *
     * The HTTP face's `pair` signature is `PairWithPayloadOptions` — it names
     * `identity` and `store` because that is what `pairWithPayload` takes — but
     * THIS closure deliberately ignores both request fields and supplies the
     * assembly's own state instead. That is the whole point of the seam: the
     * local Ed25519 key and the device archive belong to the assembly, not to
     * whoever invoked pairing, so a caller cannot pair with a different key or
     * land the record in a different store. The fields are accepted (the type
     * is the shared one) and overridden here, in one visible place, rather
     * than being silently passed through.
     */
    pair: async (request) => {
      const record = await pairWithPayload({
        identity: requireIdentity(),
        payload: request.payload,
        store: state.store,
        ...(request.name === undefined ? {} : { name: request.name }),
        // The same operator TLS trust the steady-state dial uses (issue #133):
        // a desktop behind a private CA must be pairABLE over `wss` as well as
        // reconnectable. Read from the assembly state, never from `request`: a
        // caller cannot supply trust.
        ...(state.wsTls === undefined ? {} : { wsOptions: state.wsTls }),
        onVerificationCode: request.onVerificationCode,
        // Pair bridging (ruling 10): the call site's stages reach the assembly's
        // progress fan-out, which is what the SSE route consumes.
        onStatus: (stage) => publishPairingProgress({ stage }),
      })
      // NEVER RESURRECT A TERMINAL CONNECTION (ruling 3): a re-pair replaces the
      // record for the same deviceId, so any pooled instance still holds the OLD
      // address/token and may be sitting in a terminal state whose retry loop has
      // stopped. Evict it, so the next `connect()` dials the NEW record.
      await evictConnection(record.deviceId)
      return record
    },
    // Lazy: `apply` cannot await the identity load, and pairing is the only
    // consumer, so the key is read when a payload is actually submitted.
    identity: requireIdentity,
    connect: connectionFor,
    // Resolve an EXISTING pooled connection without fabricating one. Used by
    // DELETE (never resurrect the record being removed) and by the disable
    // branch (a disabled device must not have a connection built for it).
    detach: (deviceId) => state.connections.get(deviceId),
    // Drop a pooled entry so the next `connect()` reconstructs from the CURRENT
    // store record (see evictConnection for the four flows that need it).
    evict: evictConnection,
    subs: subsFor,
    /**
     * The per-device state channel the tool engine's session caches are
     * invalidated from (v0.1.3 UltraReview P3-2). It joins the SAME
     * `connection.onState` fan-out that `onDeviceState` below feeds the SSE hub
     * with and that subscription recovery rides — no second channel, no
     * polling. Two different questions, hence two deps: `onDeviceState` is the
     * assembly-wide feed for observers, this one is a per-device subscription
     * the engine's caches need. A device with no pooled connection has no
     * states to report yet; the engine joins when it first resolves one.
     */
    watchDeviceState: (deviceId, cb) => state.connections.get(deviceId)?.onState(cb),
    // The host's optional services, resolved LAZILY on every call (#307): the
    // deps object is built before the composition mounts them, and a captured
    // instance would be the one from before the mount. Absent is a legitimate
    // deployment (no durable image store), which `cherry_read` reports as the
    // structured `unsupported` verdict — never an assembly failure.
    attachments: () => ctx.get?.('attachments') as AttachmentServiceLike | undefined,
    llm: () => ctx.get?.('llm') as LlmServiceLike | undefined,
    // Both channels return a DETACHER: the listener sets live on this assembly,
    // not on the SSE hub that subscribes to them, so a hub cannot remove its
    // callbacks unless the seam hands it the means to. Without this, every
    // re-apply left one dead hub's pair behind (see `SseHub.start`/`dispose`).
    onDeviceState: (cb) => {
      state.deviceStateListeners.add(cb)
      return () => {
        state.deviceStateListeners.delete(cb)
      }
    },
    onPairingProgress: (cb) => {
      state.pairingProgressListeners.add(cb)
      return () => {
        state.pairingProgressListeners.delete(cb)
      }
    },
    // Diagnostics (Task 13): the SAME pool the tool face reads, projected onto
    // counters and identifiers only. Every source here is synchronous and
    // non-throwing by construction; the HTTP face still guards each one.
    diagnosticsStats: () => ({
      connections: state.connections.size,
      sockets: [...state.connections.values()].filter((connection) => connection.state === 'connected').length,
      // Published under the name of what it MEASURES: connections the pool has
      // built. Never relabel it `requests` — that number is the transport's.
      connectionsBuilt: state.connectionsBuilt,
      subscriptions: [...state.subscriptions.values()].reduce(
        (total, layer) => total + layer.activeSessions().length,
        0,
      ),
    }),
    // The REAL cursor, read from the subscription layer's own state via its
    // `cursorOf` accessor. The claim the report makes is "this session is
    // subscribed AT this position", so the field is emitted only when the layer
    // actually has one — a session whose layer was just installed and has not
    // consumed anything still reports its baseline, which IS its cursor. There
    // is deliberately no `?? {seq:'0'}` fallback: inventing a position would
    // make the report read as a resume point that no layer ever held.
    diagnosticsSessions: () =>
      [...state.subscriptions.entries()].flatMap(([deviceId, layer]) =>
        layer.activeSessions().map((sessionId) => {
          const cursor = layer.cursorOf(sessionId)
          // The layer's own delivery ledger (issue #217), beside the cursor it
          // is measured against: both come from ONE session state read.
          const delivery = layer.deliveryOf(sessionId)
          return {
            deviceId,
            sessionId,
            subscriptions: 1,
            ...(cursor === undefined ? {} : { cursor }),
            ...(delivery === undefined ? {} : delivery),
          }
        }),
      ),
    diagnosticsErrors: () => [...state.recentErrors],
    diagnosticsConfig: () => ({
      rateBudgetPerSecond: state.rateBudgetPerSecond,
      perSessionCacheBytes: state.perSessionCacheBytes,
    }),
    // A quarantined archive reaches the diagnostics ring through here. Every
    // persisting route (PATCH, DELETE, and pairing's final write) refuses with
    // the same structured body, and each of them reports the failure once — so
    // an operator reading `GET /diagnostics` sees `ARCHIVE_QUARANTINED` with
    // the two paths to look at, rather than a report that looks healthy because
    // the unreadable archive reads as EMPTY.
    onArchiveQuarantined: (error) => {
      noteError({
        at: new Date().toISOString(),
        reason: 'ARCHIVE_QUARANTINED',
        message:
          `device archive ${error.file} is unreadable; it was preserved as ` +
          `${error.corruptPath ?? `${error.file}.corrupt`} and the archive is READ-ONLY until that ` +
          'file is moved aside',
      })
    },
  }
}

// ---------------------------------------------------------------------------
// apply
// ---------------------------------------------------------------------------

export function apply(ctx: CherryBridgeContext, config: CherryBridgeConfig = {}): void {
  const dataDir = resolveDataDir(config)
  const bridgeConfig = resolveBridgeConfig(config)
  state.rateBudgetPerSecond = bridgeConfig.rateBudgetPerSecond
  state.perSessionCacheBytes = bridgeConfig.perSessionCacheBytes
  state.wsTls = bridgeConfig.wsTls
  state.store = new DeviceStore(join(dataDir, 'devices.json'))

  // A re-apply is a fresh assembly: the previous run's error summaries and
  // connection count describe a pool that no longer exists, so reporting them
  // would attribute an old failure (or an old socket count) to the new
  // deployment. Stats must only ever describe the CURRENT apply.
  state.recentErrors.length = 0
  state.connectionsBuilt = 0

  // IDEMPOTENCE (brief ③): a second apply — a reload — must REBIND, not stack.
  // Releasing the previous apply's registrations first is what keeps the host
  // registry holding exactly one definition per tool name; without it every
  // `cherry_*` call would be ambiguous between two definitions.
  for (const dispose of state.disposers.splice(0)) {
    try {
      dispose()
    } catch (error) {
      console.warn('[cherry-remote] releasing the previous assembly failed', error)
    }
  }

  // Re-apply (a reload with a different data dir) must not adopt connections
  // bound to the previous archive: drop them so the pool is rebuilt against the
  // records that actually exist now.
  //
  // The evictions run as ONE awaited group rather than fire-and-forget followed
  // by a `clear()`. `evictConnection` claims both map entries synchronously, so
  // draining the keys first and awaiting the group is what guarantees
  // `SessionSubscriptions.dispose()` actually runs on this path — a bare
  // `clear()` used to race it and leave parked `cherry_wait` waiters hanging.
  void evictAllConnections()

  // The scope document's authority for THIS apply, plus the recompute entry the
  // HTTP face will call. Both are written onto the state BEFORE `assemblyDeps()`
  // reads them: `recomputeScope` is a lazy closure, so it only has to exist by the
  // time a request arrives (the host is created further down).
  const scope = new ToolScopeState({ file: join(dataDir, 'scope.json') })
  scope.load()
  state.scope = scope
  state.recomputeScope = () => host.recompute()

  // The experiment's document (#233), bound to THIS apply's data directory
  // before any face reads it. The profile's `subagent` key rides in as the SEED:
  // an operator who configured YAML keeps working, and the first save from the
  // settings page takes over from it.
  state.subagentConfig = createSubagentConfigDocument({
    file: join(dataDir, 'subagent.json'),
    seed: config.subagent,
    log: (message) => console.warn(message),
  })

  const deps = assemblyDeps(ctx)
  // `registerHttpApi` owns the headless degradation (warn + skip) and the route
  // disposer. The TOOL registrations deliberately have no seat here: they are
  // gated on the scope subsystem's capability tri-state and belong to the host
  // mounted below, which registers them inside its injection callback and
  // releases them with its own disposer.
  state.disposers.push(registerHttpApi(ctx, deps))

  // `ctx.effect` ties the teardown to plugin disable/unload. The disposer
  // RETURNS the teardown promise: a host that awaits it (or a test) can order
  // against the sockets actually being down and the waiters actually rejected,
  // instead of racing a microtask.
  ctx.effect?.(() => () => {
    for (const dispose of state.disposers.splice(0)) {
      try {
        dispose()
      } catch (error) {
        console.warn('[cherry-remote] releasing the assembly failed', error)
      }
    }
    state.deviceStateListeners.clear()
    state.pairingProgressListeners.clear()
    return evictAllConnections()
  })

  // THE assembly point (spec §6.2). The host must be instantiated AND mounted:
  // a declared-but-unmounted host registers nothing while every host-level test
  // still passes, which is the silent failure this ordering exists to prevent.
  // `registerTools` is a closure, so `registerCherryTools` only runs when the
  // injection arrives and the capability tri-state is `ready`. It goes through
  // `registerAtomically` because the aggregate contract only hands its disposer
  // back on SUCCESS: without the ledger, a registration that throws half-way
  // would leave the definitions it already registered with no owner at all.
  // THE ENGINE IS BUILT HERE, not inside the tool host's injection callback.
  // Two subsystems need it: the sixteen tools (through the host below) and the
  // subagent provider (through `runSubagentDelegation`). Building it in the
  // callback would tie the delegation to the SCOPE subsystem's decision — and the
  // scope default is "no workspace has the tools", so a delegation would fail
  // exactly when an operator enabled only the experiment.
  const engine = new CherryToolEngine(deps)
  // Published on the state for the HTTP face's candidate seam (#260), whose deps
  // object was built before this line ran. Assigned HERE rather than at the end
  // of `apply` so no later failure can leave the seam pointing at a previous
  // apply's engine.
  state.engine = engine
  // THE 0.3.0 SEAM. `include` is the host's declaration that it reads a
  // registry per Agent; when it is absent the 0.2.x `when` path below is the
  // only one the host understands. The inclusion is released by the root
  // effect before the tools' own registration.
  const registry = new CherryToolRegistry()
  const include = ctx.tools?.include
  const canInclude = include !== undefined
  if (include !== undefined) {
    const releaseInclude = include.call(ctx.tools, registry)
    ctx.effect?.(() => releaseInclude)
  }
  // Resolved BEFORE the scope host because the scope host needs the delegation
  // tool's NAME: the experiment is configured, and `toolName` is one of its
  // fields, so the governed list cannot be a module constant.
  const subagentResolution = resolveSubagentConfig(state.subagentConfig.read().document)
  state.subagentResolution = subagentResolution
  // The SCOPE list, not the registration list: it carries the experimental
  // delegation tool too, so an excluded workspace is not offered a way around
  // the bridge through the experiment (see `cherryScopeToolNames`).
  const governedNames = cherryScopeToolNames(
    subagentResolution.kind === 'ready'
      ? subagentResolution.config.toolName
      : CHERRY_SUBAGENT_TOOL_DEFAULT,
  )
  const host = createToolScopeHost({
    scope,
    names: governedNames,
    registerTools: (visibleFor) => {
      if (canInclude) {
        // The definitions live in the registry the host now reads; no
        // `ctx.tools.register` call, whose `{ when }` option 0.3.0 removed.
        return registerCherryToolsWithEngine(ctx, deps, {}, engine, visibleFor, registry).dispose
      }
      return registerAtomically(ctx, (toolsCtx) =>
        registerCherryToolsWithEngine(toolsCtx, deps, {}, engine, visibleFor).dispose,
      )
    },
    // The 0.3.0 write: one `set(agent, names)` per live Agent. The old path has
    // no equivalent because the host reads the `when` predicate itself.
    applyToAgents: canInclude
      ? (agents, visibleFor) => {
          for (const agent of agents) {
            // A primitive cannot key the registry's WeakMap; the host's agents
            // are objects, so a malformed entry is skipped, never crashed on.
            if (typeof agent !== 'object' || agent === null) continue
            registry.set(agent, visibleFor(agent) ? governedNames : [])
          }
        }
      : undefined,
  })
  // Mounted AFTER the root effect above and released ONLY through this disposer
  // (the root effect drains `state.disposers`): there is deliberately no second
  // root `ctx.effect`, and `mount()`'s disposer is the subsystem's only path out.
  state.disposers.push(host.mount(ctx))

  // THE EXPERIMENT (spec §6.4). Its own `inject(['subagents'])`, deliberately
  // NOT a key on the root `inject = ['tools']`: a plugin whose root injection
  // names a service the composition lacks stays pending forever, taking the
  // sixteen tools down with it.
  const subagents = createSubagentHost({
    resolution: subagentResolution,
    // The 0.3.0 registry: the delegation tool is registered there too, so ONE
    // included registry carries both the sixteen and the experiment.
    registry: canInclude ? registry : undefined,
    // THE STEP-TIME SCOPE GATE (spec §5.7 SUB-04). `cherry_subagent` is
    // registered by THIS subsystem, not by the shared scope registration, so it
    // needs its own condition or it would be visible in every workspace,
    // excluded ones included. The host consults `when` per step and drops the
    // tool from the declarations and the dispatch alike.
    //
    // A closure, not a snapshot: `visibleFor` reads the current document and the
    // current judgement generation, so a config save changes the very next step.
    allowedFor: (agentId) => scope.visibleFor(agentId),
    // The delegation runs on THIS apply's engine, so the provider and the tools
    // share one pool, one subscription set and one set of caches.
    run: (input) => {
      if (subagentResolution.kind !== 'ready') {
        // Unreachable: the host registers nothing unless the config resolved.
        throw new Error('cherry subagent: the subsystem is not configured')
      }
      const resolved = subagentResolution.config
      return engine.runSubagentDelegation({
        target: resolved.target,
        routes: resolved.routes,
        cwd: input.cwd,
        label: input.label,
        text: input.text,
        timeoutMs: resolved.timeoutMs,
        maxInteractionAbandons: resolved.maxInteractionAbandons,
        signal: input.signal,
        ...(resolved.defaultModel === undefined ? {} : { defaultModel: resolved.defaultModel }),
      })
    },
  })
  state.subagents = subagents
  state.disposers.push(subagents.mount(ctx))

  state.identityReady = loadOrCreateIdentity(dataDir).then(
    (identity) => {
      state.identity = identity.key
      // A later successful load (a re-apply after the operator fixed the data
      // directory) clears the failure, so `requireIdentity` stops blaming it.
      state.identityError = undefined
    },
    (error: unknown) => {
      state.identityError = error
      console.error('[cherry-remote] failed to load the device identity', error)
      noteError({
        at: new Date().toISOString(),
        reason: 'IDENTITY_LOAD_FAILED',
        message: error instanceof Error ? error.message : String(error),
      })
    },
  )
}

/**
 * Settles when the CURRENT apply's identity bootstrap has finished, whatever the
 * outcome — a failure is reported through `state.identityError` and through the
 * diagnostics entry `apply` already records, never as a rejection here.
 *
 * Prefer this to watching for `identity.key` on disk. The file is written by
 * `persistIdentity` BEFORE `state.identity` is assigned, so a watcher can wake
 * on the file and still be told "the device identity is still loading; retry in
 * a moment" by the next tool call — the race that made `toolsManage` ③k flake
 * (#269). This promise settles after the assignment.
 */
export function whenIdentityReady(): Promise<void> {
  return state.identityReady
}
