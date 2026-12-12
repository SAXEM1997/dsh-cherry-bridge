/**
 * The DSH 0.3.0 tool-registry seam, structurally.
 *
 * 0.3.0 replaced `ctx.tools.register(definition, { when })` + `resolve()` with
 * composable roots: a provider includes an `AgentToolRegistry` in `ctx.tools`
 * and calls `set(agent, names)` when the agent's visibility changes. The host's
 * class lives in `@deepseek-ai/dsh-tools`; importing it would make a host
 * package a runtime dependency of this plugin and tie `src/**` to the host's
 * types — the same reason every other host face here is structural.
 *
 * This class is the contract the host's `ctx.tools.include()` consumes
 * (`get`/`getAll`) plus the `set` the scope subsystem drives. Three behaviours
 * are deliberate:
 *
 *  - the unscoped view lists EVERY registration, so a restriction or a catalog
 *    can name a tool before any agent sees it (the host's own rule);
 *  - `set` stores a FILTER, not a snapshot: a registration that arrives after
 *    the set appears under a name already in it — which is how the delegation
 *    tool, registered by the subagent subsystem, joins a set the scope host
 *    wrote first;
 *  - `set` tolerates a name that is not registered yet. The host's
 *    `AgentToolRegistry` throws; that is wrong for this assembly's ordering,
 *    where the governed-name list includes a tool another subsystem registers.
 */
import type { CherryToolDefinition } from './tools.js'

/** The read face an included registry must provide (`ToolRegistry.get/getAll`). */
export interface ToolRegistryView {
  get(name: string, scope?: object): CherryToolDefinition | undefined
  getAll(scope?: object): readonly CherryToolDefinition[]
}

/**
 * The plugin's `AgentToolRegistry` equivalent: a name-keyed set of definitions
 * with a per-agent visibility filter.
 */
export class CherryToolRegistry implements ToolRegistryView {
  readonly #tools = new Map<string, CherryToolDefinition>()
  readonly #added = new WeakMap<object, ReadonlySet<string>>()

  /**
   * Add one definition.
   *
   * @throws when the name is already registered here — two definitions under
   *   one name would make `get()` ambiguous, and the host resolves that with an
   *   error at the composition root instead.
   * @returns the disposer that removes exactly this registration.
   */
  register(tool: CherryToolDefinition): () => void {
    if (this.#tools.has(tool.name)) {
      throw new Error(`tool "${tool.name}" is already registered`)
    }
    this.#tools.set(tool.name, tool)
    return () => {
      if (this.#tools.get(tool.name) === tool) this.#tools.delete(tool.name)
    }
  }

  /**
   * Replace the set of names one agent sees.
   *
   * @param agent - the host's Agent object; identity-keyed, so two agents never
   *   share a set even when their ids collide in a test.
   * @param names - registered (or not-yet-registered) names to show; `[]` hides
   *   every tool for this agent.
   */
  set(agent: object, names: readonly string[]): void {
    this.#added.set(agent, new Set(names))
  }

  /**
   * Resolve one entry as a scope sees it.
   *
   * @param scope - an agent; omitted selects the unscoped view.
   */
  get(name: string, scope?: object): CherryToolDefinition | undefined {
    if (scope !== undefined && this.#added.get(scope)?.has(name) !== true) return undefined
    return this.#tools.get(name)
  }

  /**
   * List the entries a scope sees; the unscoped view lists every registration.
   *
   * @param scope - an agent; omitted selects the unscoped view.
   */
  getAll(scope?: object): readonly CherryToolDefinition[] {
    const all = [...this.#tools.values()]
    if (scope === undefined) return all
    const names = this.#added.get(scope)
    return names === undefined ? [] : all.filter((tool) => names.has(tool.name))
  }
}
