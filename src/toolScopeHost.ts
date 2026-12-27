/**
 * The host integration layer for tool scope: capability probe, the injection
 * gate, and the ONE registry included in `ctx.tools`.
 *
 * Two decisions carry this file:
 *
 *  1. **The host is mounted, not merely constructed.** {@link ToolScopeHost.mount}
 *     is the only entry point that installs anything, and it returns the only
 *     release path. `apply()` calls it after the assembly's root `ctx.effect`
 *     and pushes the returned disposer into `state.disposers`.
 *
 *  2. **One host seam.** 0.3.0 exposes `tools.include` and honours
 *     `set(agent, names)`. A host without it is `unsupported` and registers
 *     NOTHING (fail-closed). The plugin's `engines.dsh` floor is
 *     `>=0.3.0-rc.1`; the 0.2.x `when`/`resolve` path is no longer carried.
 *
 * State ownership stays with {@link ToolScopeState}: this module keeps no copy
 * of the document or the judgement generation; the per-agent predicate reads
 * them through `visibleForAgent`.
 */
import type {
  ScopeAgentLike,
  ScopeHostState,
  ToolScopeState,
  WorkspaceRegistryLike,
} from './toolScope.js'
import type { ToolRegistryView } from './toolRegistry.js'

const EFFECT_LABEL = 'cherry-remote.tool-scope()'

/** The neutral waiting wording: `pending` must never read as "the host refuses". */
const PENDING_REASON = '等待宿主注入 agents / workspaceRegistry'

/** `ready` for the 0.3.0 `include` seam. */
const READY_REASON = '宿主支持按 Agent 的工具可见性（0.3.0 的 tools.include）'
/** Reported after a released mount: neutral, never a stale `ready`. */
const RELEASED_REASON = '作用域挂载已释放'

/** The two dependency keys this subsystem gates on. They enter ONE `inject` call. */
const INJECT_KEYS: readonly string[] = ['agents', 'workspaceRegistry']

/**
 * The plugin root ctx, as this subsystem consumes it.
 *
 * Every member is optional — including `tools` as a whole — because `apply()`
 * holds a `CherryBridgeContext` whose `tools` face is optional.
 */
export interface ScopeHostContext {
  tools?: {
    /** The 0.3.0 seam: one registry the scope host sets per Agent. */
    include?(registry: ToolRegistryView): () => void
  }
  /**
   * Dynamic injection — the host's fibre handle as the RETURN value, which this
   * plugin ignores: the fibre is the unit of unload/re-mount, and the only
   * release path this subsystem owns is the disposer `mount()` returns.
   */
  inject?<T>(keys: readonly string[], cb: (ctx: T) => void | (() => void)): unknown
  effect?(cb: () => () => void, label?: string): unknown
}

/** The ctx the injection callback receives: the two services plus this lifecycle. */
export interface ScopeInjectedContext {
  /** `list()` yields the live agents (projected through {@link projectAgent}). */
  agents?: {
    list(): unknown
    /** The 0.4 registry's id lookup; the 0.3.0 host may expose `list()` only. */
    get?(id: string): unknown
  }
  workspaceRegistry?: WorkspaceRegistryLike
  effect?(cb: () => () => void, label?: string): unknown
  /** The injected ctx's event bus; the 0.3.0 path watches agent creation. */
  on?(event: string, callback: (payload: unknown) => void): () => void
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export interface ScopeHostDeps {
  scope: ToolScopeState
  names: readonly string[]
  /** The aggregate registration entry: ONE call registers the family and ONE disposer releases it. */
  registerTools: () => () => void
  /** The 0.3.0 per-agent write: `registry.set(agent, names)` for every live agent. */
  applyToAgents: (agents: readonly unknown[], visibleFor: (agent: unknown) => boolean) => void
  /** The existing warn carrier; absent ⇒ `console.warn`. */
  log?: (message: string, error?: unknown) => void
}

export interface ToolScopeHost {
  /** Instantiates nothing on its own: this is the assembly point. */
  mount(ctx: ScopeHostContext): () => void
  /** Recomputes the derived view for the next step; inert while `pending` / torn down. */
  recompute(): void
  state(): ScopeHostState
}

/** One effect run's state: the two services it was injected with, its registration, its flag. */
interface EffectState {
  tornDown: boolean
  agents: ScopeInjectedContext['agents']
  registry: WorkspaceRegistryLike | undefined
  releaseRegistrations: (() => void) | undefined
  /** The predicate, kept for `recompute()` and the post-rebuild reapply. */
  visibleFor: ((agent: unknown) => boolean) | undefined
  /** The injected ctx's agent-event unsubscribes, when the path ran. */
  releaseEvents: (() => void) | undefined
  teardown: () => void
}

export function createToolScopeHost(deps: ScopeHostDeps): ToolScopeHost {
  const { scope } = deps
  const names: readonly string[] = deps.names
  const log = deps.log ?? ((message: string, error?: unknown) => console.warn(message, error))

  let staticCapable = false
  /** Increments per `mount()` and per call of its disposer: callbacks from an
   *  older mount (a late injection, a stale disposer) must be inert. */
  let mountGeneration = 0
  /** The effect run currently holding the registration, if any. */
  let current: EffectState | undefined

  // -------------------------------------------------------------------------
  // Capability probe (mount time, plugin ROOT ctx — never the injected ctx)
  // -------------------------------------------------------------------------

  function probe(tools: ScopeHostContext['tools']): { capable: boolean; reason: string } {
    if (tools === undefined) return { capable: false, reason: UNSUPPORTED_REASON('tools') }
    if (typeof tools.include !== 'function') {
      return {
        capable: false,
        reason: UNSUPPORTED_REASON('tools.include（需要 dsh-tools ≥ 0.3.0-rc.1）'),
      }
    }
    return { capable: true, reason: READY_REASON }
  }

  function UNSUPPORTED_REASON(missing: string): string {
    return `宿主缺 ${missing}，无法做到“注册即可隐藏” ⇒ scope 子系统不注册任何工具（fail-closed），这 ${names.length} 个受治理的名字装不上按 Agent 的可见性集合；实验性委托工具由子智能体子系统注册，其可见性由同一个 registry 的 set 决定`
  }

  // -------------------------------------------------------------------------
  // Agent projection
  // -------------------------------------------------------------------------

  function projectAgent(raw: unknown): ScopeAgentLike | undefined {
    if (typeof raw !== 'object' || raw === null) return undefined
    const value = raw as {
      id?: unknown
      session?: { header?: { cwd?: unknown } }
    }
    const id = value.id
    if (typeof id !== 'string' || id === '') return undefined

    // `Agent` itself has no `cwd`: the session header is where creation metadata
    // lives, and a minimal (store-less) header simply has none (D7/D14).
    const cwdValue = value.session?.header?.cwd
    const cwd = typeof cwdValue === 'string' && cwdValue !== '' ? cwdValue : undefined
    return { id, ...(cwd === undefined ? {} : { cwd }) }
  }

  function rawAgents(state: EffectState): unknown[] {
    const service = state.agents
    const list = service?.list
    if (typeof list !== 'function') return []
    let raw: unknown
    try {
      raw = list.call(service)
    } catch (error) {
      log('[cherry-remote] agents.list() 抛出；本轮按“没有 live agent”处理', error)
      return []
    }
    return Array.isArray(raw) ? raw : []
  }

  function liveAgents(state: EffectState): ScopeAgentLike[] {
    return rawAgents(state)
      .map((entry) => projectAgent(entry))
      .filter((agent): agent is ScopeAgentLike => agent !== undefined)
  }

  /**
   * The `agent-preset/selected` event names the SESSION, not the Agent: resolve
   * it through the registry's id lookup (0.4) or a `list()` scan (0.3.0).
   */
  function resolveAgent(state: EffectState, sessionId: unknown): unknown {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const service = state.agents
    const get = service?.get
    if (typeof get === 'function') {
      try {
        const agent = get.call(service, sessionId)
        if (agent !== undefined) return agent
      } catch {
        // Fall through to the list: a throwing lookup must not drop the event.
      }
    }
    const list = service?.list
    if (typeof list !== 'function') return undefined
    try {
      const raw = list.call(service)
      if (!Array.isArray(raw)) return undefined
      return raw.find((entry) => projectAgent(entry)?.id === sessionId)
    } catch {
      return undefined
    }
  }

  /**
   * The 0.3.0 write: hand every live agent to the registry through the ONE
   * predicate that decides its visibility.
   */
  function applyAgents(state: EffectState, visibleFor: (agent: unknown) => boolean): void {
    const agents = rawAgents(state)
    if (agents.length === 0) return
    deps.applyToAgents(agents, visibleFor)
  }

  // -------------------------------------------------------------------------
  // The 0.3.0 path: ONE included registry, one set() per live Agent
  // -------------------------------------------------------------------------

  /**
   * The registry's per-agent set is rewritten at mount, on agent events and on
   * every recompute. The async judgement generation runs to resolve a `cwd` that
   * only realpath can match; the synchronous predicate reads
   * `judgement ?? resolveNow(agent)` and fails closed until that round lands.
   */
  function setupScope(agentCtx: ScopeInjectedContext, mountId: number): () => void {
    // A late arrival on an unsupported host must not promote it: the static
    // failure was decided at mount time and wins (B7①). A callback from an
    // older mount must not take `current` either.
    if (!staticCapable || mountId !== mountGeneration) return () => {}
    // Re-entry for the SAME mount is inert: the live registration set belongs to
    // the FIRST effect run, and handing its teardown to a later run would let a
    // dependency re-injection unload the family with nothing to re-register it.
    if (current !== undefined && !current.tornDown) return () => {}
    scope.setHost({ state: 'ready', capable: true, reason: READY_REASON })
    const state: EffectState = {
      tornDown: false,
      agents: agentCtx.agents,
      registry: agentCtx.workspaceRegistry,
      releaseRegistrations: undefined,
      visibleFor: undefined,
      releaseEvents: undefined,
      teardown: () => {},
    }
    state.teardown = () => teardownEffect(state)

    // ONE predicate, handed to the registry's per-agent `set`.
    const visibleFor = (raw: unknown): boolean => {
      const agent = projectAgent(raw)
      if (agent === undefined) return false
      try {
        return scope.visibleForAgent(agent)
      } catch (error) {
        // A throwing judgement must not take down the scope round: fail closed
        // for this agent, as the predicate contract promises (#343).
        log('[cherry-remote] 作用域判定抛错；该 Agent 按不可见处理', error)
        return false
      }
    }

    let release: (() => void) | undefined
    try {
      release = deps.registerTools()
    } catch (error) {
      state.tornDown = true
      scope.setHost({
        state: 'unsupported',
        capable: false,
        reason: `cherry_* 工具注册失败：${describeError(error)}`,
      })
      log('[cherry-remote] cherry_* 工具注册失败；作用域子系统未启用', error)
      return state.teardown
    }
    state.releaseRegistrations = release
    state.visibleFor = visibleFor
    applyAgents(state, visibleFor)
    const offs: Array<() => void> = []
    const applyOne = (payload: unknown): void => {
      if (payload !== undefined) deps.applyToAgents([payload], visibleFor)
    }
    // `agent/created` carries `{agent, source}`; `agent-preset/selected`
    // carries `(sessionId, agentPreset)` and needs the registry lookup.
    offs.push(
      agentCtx.on?.('agent/created', (payload: unknown) => {
        if (typeof payload !== 'object' || payload === null || !('agent' in payload)) return
        applyOne((payload as { agent?: unknown }).agent)
      }) ?? (() => {}),
    )
    offs.push(
      agentCtx.on?.('agent-preset/selected', (sessionId: unknown) => {
        const agent = resolveAgent(state, sessionId)
        if (agent !== undefined) applyOne(agent)
      }) ?? (() => {}),
    )
    state.releaseEvents = () => {
      for (const off of offs.splice(0)) {
        try {
          off()
        } catch {
          // A failing host unsubscribe must not mask the teardown.
        }
      }
    }
    current = state
    // The first judgement generation: improves the synchronous answer for a
    // symlinked cwd, and populates `pathUnmatched` for the HTTP face.
    rebuildJudgements(state)
    return state.teardown
  }

  /** One async judgement generation, never awaited by a step (#343). */
  function rebuildJudgements(state: EffectState): void {
    const registry = state.registry
    if (registry === undefined) return
    void scope
      .rebuild(registry, liveAgents(state))
      .then((summary) => {
        // The round may have been superseded by a save/teardown. A committed
        // round can resolve a cwd only realpath knows, so rewrite the agents'
        // sets with the fresh judgements (the initial mount runs before its
        // first round lands, and the synchronous pass is fail-closed).
        if (summary.discarded) return
        if (state.tornDown || current !== state) return
        if (state.visibleFor !== undefined) applyAgents(state, state.visibleFor)
      })
      .catch((error: unknown) => {
        log('[cherry-remote] 作用域判定重建失败（保留上一代判定）', error)
      })
  }

  function recompute(): void {
    const state = current
    if (state === undefined || state.tornDown || !staticCapable) return
    // The per-agent set must be REWRITTEN: the host captured the names for the
    // step that already started, so the next step is the first one that sees
    // the new document.
    rebuildJudgements(state)
    if (state.visibleFor !== undefined) applyAgents(state, state.visibleFor)
  }

  function teardownEffect(state: EffectState): void {
    if (state.tornDown) return
    state.tornDown = true
    const releaseEvents = state.releaseEvents
    state.releaseEvents = undefined
    try {
      releaseEvents?.()
    } catch (error) {
      log('[cherry-remote] 释放 Agent 事件监听失败', error)
    }
    const releaseRegistrations = state.releaseRegistrations
    state.releaseRegistrations = undefined
    try {
      releaseRegistrations?.()
    } catch (error) {
      log('[cherry-remote] 释放 cherry_* 工具注册失败', error)
    }
    // The judgement generation belongs to the mount that built it: after a
    // release, `visibleForAgent` must not answer from the previous mount's
    // workspace list (the fail-closed direction). A STALE disposer must not
    // wipe the generation a newer mount is already serving.
    if (current === state) {
      current = undefined
      scope.invalidateDerived()
      // A released mount must not keep reporting the old `ready`: the next
      // reader sees the neutral, registration-free state.
      scope.setHost({ state: 'pending', capable: false, reason: RELEASED_REASON })
    }
  }

  return {
    mount(ctx: ScopeHostContext): () => void {
      const mountId = ++mountGeneration
      // A second mount replaces the first: its registrations and callbacks
      // belong to the old token and are released before the new probe.
      current?.teardown()
      const probed = probe(ctx.tools)
      staticCapable = probed.capable
      if (!staticCapable) {
        // The static failure is decided HERE, before/independently of the
        // injection arrival — which is why "missing capability" and "injection
        // not yet arrived" can hold at once and the first one wins.
        scope.setHost({ state: 'unsupported', capable: false, reason: probed.reason })
        log(`[cherry-remote] 作用域子系统未启用：${probed.reason}`)
      } else {
        scope.setHost({ state: 'pending', capable: false, reason: PENDING_REASON })
      }

      try {
        ctx.inject?.(INJECT_KEYS, (agentCtx: ScopeInjectedContext) => {
          if (mountId !== mountGeneration) return
          // The fibre handle is ignored on purpose; `mount()`'s disposer is the
          // only release path this subsystem owns.
          agentCtx.effect?.(() => {
            if (mountId !== mountGeneration) return () => {}
            return setupScope(agentCtx, mountId)
          }, EFFECT_LABEL)
        })
      } catch (error) {
        // 宿主服务未就绪: `mount()` must stay alive (the HTTP half still has to
        // serve) and the tri-state honestly stays `pending`.
        log('[cherry-remote] agents / workspaceRegistry 注入不可用；作用域子系统保持 pending', error)
        scope.setHost({ state: 'pending', capable: false, reason: PENDING_REASON })
      }

      return () => {
        // Identity first: a disposer from an older mount must not tear down the
        // live one, and bumping the token makes any late callback inert.
        if (mountId !== mountGeneration) return
        mountGeneration += 1
        current?.teardown()
      }
    },

    recompute,

    state(): ScopeHostState {
      return scope.host()
    },
  }
}
