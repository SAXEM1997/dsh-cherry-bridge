/**
 * A fake `@deepseek-ai/dsh-tools` HOST for the per-agent scope path (#343/#345).
 *
 * It models the 0.3.0 facts the scope subsystem relies on: a `tools` face with
 * `include`, an injected ctx with `agents` (`list`/`get`), `workspaceRegistry`
 * and `on`, and the `agent/created` event carrying `{agent, source}`. The 0.2.x
 * `register(..., { when })`/`resolve` path is no longer carried (floor
 * `>=0.3.0-rc.1`).
 */
import type { ScopeHostContext } from '../../src/toolScopeHost.js'
import type { ToolRegistryView } from '../../src/toolRegistry.js'

/** One capability of the plugin root's `tools` face, removable by a fixture. */
export type FakeCapability = 'include'

export interface FakeHostOptions {
  /** Register the injection callback WITHOUT calling it — the "依赖尚未到达" state. */
  deferInjection?: boolean
  /** `inject` throws instead (宿主服务未就绪). */
  injectThrows?: boolean
  /** Capabilities to REMOVE from the plugin root's `tools` face. */
  without?: readonly FakeCapability[]
  /** The 0.4 workspace registry's `environments.mainDirectory` lookup. */
  environments?: { mainDirectory(id: string): string }
}

/** One workspace registry entry, in the shape `list()` returns. */
export interface FakeWorkspace {
  id: string
  title?: string
  /** Present through DSH 0.3; removed in 0.4 (use `defaultEnvironmentId`). */
  path?: string
  /** The 0.4 shape: the environment whose main directory is the workspace root. */
  defaultEnvironmentId?: string
  sessionIds?: readonly string[]
}

/** One live agent's seed, as a test states it. */
export interface FakeAgentSeed {
  id: string
  cwd?: string
}

interface FakeAgentRecord {
  id: string
  session: { header: { cwd?: string } }
}

export class FakeToolHost {
  /** Every `inject` key set the plugin has handed over, in call order. */
  readonly injectKeyCalls: Array<readonly string[]> = []
  /** The plugin root ctx, handed to `mount()`. */
  readonly root: ScopeHostContext

  readonly #options: FakeHostOptions
  #registry: ToolRegistryView | undefined
  #live = new Map<string, FakeAgentRecord>()
  #effectDisposers: Array<() => void> = []
  #injectionCallbacks: Array<(ctx: unknown) => void | (() => void)> = []
  #lastInjectionCallback: ((ctx: unknown) => void | (() => void)) | undefined
  #registrationCalls = 0
  #duplicateRegistrations = 0
  #workspaces: FakeWorkspace[] = []
  #onHandlers = new Map<string, (payload: unknown, second?: unknown) => void>()

  injectedEffectRuns = 0
  /** Anything that ESCAPED an injected `effect` body. */
  readonly effectFailures: unknown[] = []

  constructor(options: FakeHostOptions = {}) {
    this.#options = options

    const tools: NonNullable<ScopeHostContext['tools']> = {
      include: (registry) => this.#include(registry),
    }
    for (const capability of options.without ?? []) {
      delete (tools as Record<string, unknown>)[capability]
    }

    this.root = {
      tools,
      inject: (keys, cb) => this.#inject(keys, cb),
      effect: (cb: () => () => void) => {
        this.injectedEffectRuns += 1
        try {
          this.#effectDisposers.push(cb())
        } catch (error) {
          this.effectFailures.push(error)
        }
        return () => {}
      },
    }
  }

  /** The names currently in the included registry. */
  registeredNames(): string[] {
    return this.#registry?.getAll().map((definition) => definition.name) ?? []
  }

  /** The key set the LAST `inject` asked for — the plugin's own runtime list. */
  injectKeys(): readonly string[] {
    return this.injectKeyCalls[this.injectKeyCalls.length - 1] ?? []
  }

  /** The per-agent view: the names the registry holds for this agent. */
  resolvedView(agentId: string): string[] {
    const record = this.#live.get(agentId) ?? { id: agentId, session: { header: {} } }
    return this.#registry?.getAll(record).map((definition) => definition.name) ?? []
  }

  setWorkspaces(workspaces: readonly FakeWorkspace[]): void {
    this.#workspaces = [...workspaces]
  }

  addAgent(seed: FakeAgentSeed): void {
    const record: FakeAgentRecord = {
      id: seed.id,
      session: { header: { ...(seed.cwd === undefined ? {} : { cwd: seed.cwd }) } },
    }
    this.#live.set(seed.id, record)
    // The 0.3.0 event shape: the scope host reads `{agent, source}`.
    this.#onHandlers.get('agent/created')?.({ agent: record, source: 'created' })
  }

  /** Total `registry.register()` calls, including ones a later mount replaced. */
  registrationCalls(): number {
    return this.#registrationCalls
  }

  /** Registrations that landed while a name was ALREADY live (a leaked mount). */
  duplicateRegistrations(): number {
    return this.#duplicateRegistrations
  }

  /** Re-runs the LAST injection callback: a dependency re-injection. */
  redeliverInjection(): void {
    this.#lastInjectionCallback?.(this.#injectedContext())
  }

  /** Releases one recorded effect disposer (the last by default). */
  releaseEffect(index = this.#effectDisposers.length - 1): void {
    const [dispose] = this.#effectDisposers.splice(index, 1)
    dispose?.()
  }

  /** How many deferred injection callbacks are still pending. */
  injectionCount(): number {
    return this.#injectionCallbacks.length
  }

  /**
   * Delivers one deferred injection callback (the last by default). A stale
   * mount's callback is addressed by its index.
   */
  deliverInjection(index = this.#injectionCallbacks.length - 1): void {
    const callback = this.#injectionCallbacks[index]
    this.#injectionCallbacks.splice(index, 1)
    callback?.(this.#injectedContext())
  }

  /** Releases every effect registered so far (the host unloading the plugin). */
  dispose(): void {
    for (const dispose of this.#effectDisposers.splice(0)) dispose()
  }

  #injectedContext(): {
    agents: { list(): unknown; get(id: string): unknown }
    workspaceRegistry: {
      list(): unknown
      resolveByPath(path: string): Promise<unknown | undefined>
      environments?: { mainDirectory(id: string): string }
    }
    effect(cb: () => () => void): unknown
    on(event: string, callback: (payload: unknown, second?: unknown) => void): () => void
  } {
    return {
      agents: { list: () => [...this.#live.values()], get: (id) => this.#live.get(id) },
      workspaceRegistry: {
        list: () =>
          this.#workspaces.map(({ id, title, path, defaultEnvironmentId }) => ({
            id,
            title,
            path,
            defaultEnvironmentId,
          })),
        resolveByPath: async (path: string) => {
          const direct = this.#workspaces.find((workspace) => workspace.path === path)
          if (direct !== undefined) return direct
          const environments = this.#options.environments
          if (environments === undefined) return undefined
          return this.#workspaces.find(
            (workspace) =>
              workspace.defaultEnvironmentId !== undefined &&
              environments.mainDirectory(workspace.defaultEnvironmentId) === path,
          )
        },
        ...(this.#options.environments === undefined
          ? {}
          : { environments: this.#options.environments }),
      },
      effect: this.root.effect!,
      on: (event, callback) => this.#on(event, callback),
    }
  }

  #inject<T>(keys: readonly string[], cb: (ctx: T) => void | (() => void)): unknown {
    this.injectKeyCalls.push(keys)
    if (this.#options.injectThrows === true) throw new Error('injection unavailable')
    if (this.#options.deferInjection === true) {
      this.#lastInjectionCallback = cb as (ctx: unknown) => void | (() => void)
      this.#injectionCallbacks.push(this.#lastInjectionCallback)
      return () => {}
    }
    cb(this.#injectedContext() as T)
    return () => {}
  }

  #on(event: string, callback: (payload: unknown, second?: unknown) => void): () => void {
    this.#onHandlers.set(event, callback)
    return () => {
      if (this.#onHandlers.get(event) === callback) this.#onHandlers.delete(event)
    }
  }

  #include(registry: ToolRegistryView): () => void {
    this.#registry = registry
    const candidate = registry as ToolRegistryView & {
      register?: (definition: {
        readonly name: string
        readonly description: string
        readonly parameters?: unknown
      }) => () => void
    }
    const original = candidate.register
    if (typeof original === 'function') {
      const bound = original.bind(registry)
      candidate.register = (definition) => {
        this.#registrationCalls += 1
        if (registry.getAll().some((entry) => entry.name === definition.name)) {
          this.#duplicateRegistrations += 1
        }
        return bound(definition)
      }
    }
    return () => {}
  }
}
