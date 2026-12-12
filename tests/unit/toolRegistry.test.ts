/**
 * `CherryToolRegistry` — the DSH 0.3.0 tool-registry seam, structurally.
 *
 * 0.3.0 removed `ctx.tools.register(definition, { when })` and `resolve()`: a
 * provider now includes an `AgentToolRegistry` in `ctx.tools` and calls
 * `set(agent, names)` when the agent's visibility changes. This registry is the
 * plugin's structural copy of that contract, so the scope subsystem can keep
 * its per-agent judgement without importing `@deepseek-ai/dsh-tools`.
 *
 * The cases pin the three things the host contract relies on: the unscoped view
 * lists every registration (so restrictions and catalogs can name a tool before
 * an agent sees it), a set filters one agent without touching another, and a
 * set name is a FILTER over whatever is registered now — not a snapshot, so a
 * registration that arrives later appears under a name already in the set.
 */
import { describe, expect, it } from 'vitest'
import { CherryToolRegistry } from '../../src/toolRegistry.js'
import type { CherryToolDefinition } from '../../src/tools.js'

function tool(name: string): CherryToolDefinition {
  return {
    name,
    description: name,
    parameters: {} as CherryToolDefinition['parameters'],
    output: { schema: {} as CherryToolDefinition['output']['schema'], render: () => [] },
    execute: async () => ({}),
  }
}

function agent(id: string): { id: string } {
  return { id }
}

describe('CherryToolRegistry', () => {
  it('①a lists every registration in order in the unscoped view', () => {
    const registry = new CherryToolRegistry()
    registry.register(tool('a'))
    registry.register(tool('b'))
    expect(registry.getAll().map((entry) => entry.name)).toEqual(['a', 'b'])
    expect(registry.get('a')?.name).toBe('a')
    expect(registry.get('missing')).toBeUndefined()
  })

  it('①b a set restricts one agent without touching another or the unscoped view', () => {
    const registry = new CherryToolRegistry()
    registry.register(tool('a'))
    registry.register(tool('b'))
    const one = agent('one')
    const two = agent('two')
    registry.set(one, ['a'])
    expect(registry.getAll(one).map((entry) => entry.name)).toEqual(['a'])
    expect(registry.get('b', one)).toBeUndefined()
    expect(registry.getAll(two)).toEqual([])
    expect(registry.getAll().map((entry) => entry.name)).toEqual(['a', 'b'])
  })

  it('①c an empty set hides every tool for that agent only', () => {
    const registry = new CherryToolRegistry()
    registry.register(tool('a'))
    const one = agent('one')
    registry.set(one, [])
    expect(registry.getAll(one)).toEqual([])
    expect(registry.get('a', one)).toBeUndefined()
    expect(registry.getAll().map((entry) => entry.name)).toEqual(['a'])
  })

  it('①d an unknown name is tolerated and simply absent', () => {
    const registry = new CherryToolRegistry()
    registry.register(tool('a'))
    const one = agent('one')
    expect(() => registry.set(one, ['a', 'nope'])).not.toThrow()
    expect(registry.getAll(one).map((entry) => entry.name)).toEqual(['a'])
    expect(registry.get('nope', one)).toBeUndefined()
  })

  it('①e a duplicate name is refused and the original survives', () => {
    const registry = new CherryToolRegistry()
    registry.register(tool('a'))
    expect(() => registry.register(tool('a'))).toThrow(/already registered/)
    expect(registry.getAll().map((entry) => entry.name)).toEqual(['a'])
  })

  it('①f a registration disposer removes exactly that tool; a set name is a filter, not a copy', () => {
    const registry = new CherryToolRegistry()
    const one = agent('one')
    const dispose = registry.register(tool('a'))
    registry.set(one, ['a'])
    dispose()
    expect(registry.getAll()).toEqual([])
    expect(registry.getAll(one)).toEqual([])
    registry.register(tool('a'))
    expect(registry.getAll(one).map((entry) => entry.name)).toEqual(['a'])
  })

  it('①g an included source is read at every query and released by its own disposer', () => {
    const registry = new CherryToolRegistry()
    registry.register(tool('own'))
    const sourceTools = [tool('x')]
    const source = {
      get: (name: string) => sourceTools.find((entry) => entry.name === name),
      getAll: () => sourceTools,
    }
    const release = registry.include(source)
    expect(registry.getAll().map((entry) => entry.name)).toEqual(['own', 'x'])
    expect(registry.get('x')?.name).toBe('x')
    sourceTools.push(tool('y'))
    expect(registry.getAll().map((entry) => entry.name)).toEqual(['own', 'x', 'y'])
    release()
    expect(registry.getAll().map((entry) => entry.name)).toEqual(['own'])
  })

  it('①h a set filters included entries too', () => {
    const registry = new CherryToolRegistry()
    const one = agent('one')
    const source = {
      get: (name: string) => (name === 'x' ? tool('x') : undefined),
      getAll: () => [tool('x')],
    }
    registry.include(source)
    registry.set(one, ['x'])
    expect(registry.getAll(one).map((entry) => entry.name)).toEqual(['x'])
    expect(registry.get('x', one)?.name).toBe('x')
    expect(registry.getAll(agent('two'))).toEqual([])
  })
})
