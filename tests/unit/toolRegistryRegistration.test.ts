/**
 * `registerCherryTools` on the 0.3.0 seam: the family goes into the
 * `CherryToolRegistry` the caller supplies. The old `ctx.tools.register`
 * `{ when }` path was removed with 0.2.x support.
 */
import { describe, expect, it } from 'vitest'
import { DeviceStore } from '../../src/deviceStore.js'
import { CHERRY_TOOL_NAMES, registerCherryTools } from '../../src/tools.js'
import type { CherryToolsContext, CherryToolsDeps } from '../../src/tools.js'
import { CherryToolRegistry } from '../../src/toolRegistry.js'

const deps: CherryToolsDeps = {
  store: new DeviceStore('/nonexistent/devices.json'),
  connect: () => {
    throw new Error('the registry fixture never connects')
  },
  subs: () => {
    throw new Error('the registry fixture never subscribes')
  },
  pair: async () => {
    throw new Error('the registry fixture never pairs')
  },
  evict: () => {
    throw new Error('the registry fixture never evicts')
  },
}

function collectingCtx(calls: number[]): CherryToolsContext {
  return {
    tools: {
      include(registry) {
        calls.push(registry.getAll().length)
        return () => {}
      },
    },
  }
}

describe('registerCherryTools on the registry seam', () => {
  it('①a registers the family into a CherryToolRegistry and leaves ctx.tools alone', () => {
    const registry = new CherryToolRegistry()
    const calls: number[] = []
    const dispose = registerCherryTools(collectingCtx(calls), deps, {}, registry)
    expect(calls).toEqual([])
    expect(registry.getAll().map((entry) => entry.name)).toEqual([...CHERRY_TOOL_NAMES])
    dispose()
    expect(registry.getAll()).toEqual([])
  })

  it('①b disposal removes only the family registrations', () => {
    const registry = new CherryToolRegistry()
    const unrelated = registry.register({
      name: 'unrelated',
      description: 'kept across disposal',
      execute: async () => undefined,
    } as never)
    const dispose = registerCherryTools({}, deps, {}, registry)
    expect(registry.getAll().some((entry) => entry.name === 'unrelated')).toBe(true)
    dispose()
    expect(registry.getAll().map((entry) => entry.name)).toEqual(['unrelated'])
    unrelated()
    expect(registry.getAll()).toEqual([])
  })
})
