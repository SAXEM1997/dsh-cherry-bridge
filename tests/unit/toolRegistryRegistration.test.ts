/**
 * `registerCherryTools` on the 0.3.0 seam: the family goes into the
 * `CherryToolRegistry` instead of `ctx.tools.register(definition, { when })`.
 *
 * The registry is included in `ctx.tools` by the assembly, not by this
 * function, so the test's fake registry only needs to observe that
 * `tools.register` is NOT called on the new path — the old path must keep
 * working unchanged for 0.2.x hosts.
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

function collectingCtx(calls: string[]): CherryToolsContext {
  return {
    tools: {
      register(definition) {
        calls.push(definition.name)
        return () => {}
      },
    },
  }
}

describe('registerCherryTools on the registry seam', () => {
  it('①a registers the family into a CherryToolRegistry and leaves ctx.tools.register alone', () => {
    const registry = new CherryToolRegistry()
    const calls: string[] = []
    const dispose = registerCherryTools(collectingCtx(calls), deps, {}, undefined, registry)
    expect(calls).toEqual([])
    expect(registry.getAll().map((entry) => entry.name)).toEqual([...CHERRY_TOOL_NAMES])
    dispose()
    expect(registry.getAll()).toEqual([])
  })

  it('①b keeps the old `when` path when no registry is supplied', () => {
    const calls: string[] = []
    const dispose = registerCherryTools(collectingCtx(calls), deps, {}, () => true)
    expect(calls).toEqual([...CHERRY_TOOL_NAMES])
    dispose()
  })
})
