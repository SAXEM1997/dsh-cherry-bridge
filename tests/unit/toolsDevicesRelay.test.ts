import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DeviceStore } from '../../src/deviceStore.js'
import type { DeviceRecord } from '../../src/deviceStore.js'
import type { DeviceConnection } from '../../src/connection.js'
import { registerCherryTools } from '../../src/tools.js'
import type { CherryToolDefinition, CherryToolsContext, CherryToolsDeps } from '../../src/tools.js'

/**
 * #445: `cherry_devices` reports the latched relay. The connection's own dial
 * behaviour is pinned in `tests/integration/connection.test.ts` ⑳h/⑳i; this
 * suite pins the ROW projection — the fact an operator (and the settings page)
 * reads.
 */

const tmpDirs: string[] = []

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function makeStore(record: DeviceRecord): DeviceStore {
  const dir = mkdtempSync(join(tmpdir(), 'cherry-devices-relay-'))
  tmpDirs.push(dir)
  const store = new DeviceStore(join(dir, 'devices.json'))
  store.upsert(record)
  return store
}

function makeCtx(): { definitions: CherryToolDefinition[]; ctx: CherryToolsContext } {
  const definitions: CherryToolDefinition[] = []
  return {
    definitions,
    ctx: {
      tools: {
        register(definition) {
          definitions.push(definition)
          return () => {
            const index = definitions.indexOf(definition)
            if (index >= 0) definitions.splice(index, 1)
          }
        },
      },
    },
  }
}

function relayOnlyRecord(): DeviceRecord {
  return {
    schemaVersion: 4,
    deviceId: 'dev-relay',
    displayName: 'Relay Desk',
    hosts: [],
    security: {},
    ports: {},
    port: 0,
    desktopIdentity: 'peer-id-placeholder',
    grants: ['agent'],
    enabled: true,
    relay: { origin: 'https://relay.example', targetId: 'ab'.repeat(32) },
  }
}

function depsFor(store: DeviceStore, connection: DeviceConnection): CherryToolsDeps {
  return {
    store,
    connect: () => connection,
    subs: () => {
      throw new Error('the row projection never subscribes')
    },
    pair: async () => {
      throw new Error('the row projection never pairs')
    },
    evict: () => {},
  }
}

describe('cherry_devices reports a latched relay (#445)', () => {
  it('① a grant-protected relay is a `relayProblem` on the row', async () => {
    const store = makeStore(relayOnlyRecord())
    const connection = { state: 'offline', relayGrantRequired: true } as unknown as DeviceConnection
    const { definitions, ctx } = makeCtx()
    registerCherryTools(ctx, depsFor(store, connection), {})

    const tool = definitions.find((definition) => definition.name === 'cherry_devices')!
    const result = (await tool.execute({})) as {
      devices: Array<{ deviceId: string; relayProblem?: string }>
    }

    expect(result.devices).toHaveLength(1)
    expect(result.devices[0]!.deviceId).toBe('dev-relay')
    expect(result.devices[0]!.relayProblem).toBe('grant-required')
  })

  it('② an ordinary connection carries no `relayProblem`', async () => {
    const store = makeStore(relayOnlyRecord())
    const connection = { state: 'offline', relayGrantRequired: false } as unknown as DeviceConnection
    const { definitions, ctx } = makeCtx()
    registerCherryTools(ctx, depsFor(store, connection), {})

    const tool = definitions.find((definition) => definition.name === 'cherry_devices')!
    const result = (await tool.execute({})) as { devices: Array<Record<string, unknown>> }

    expect(result.devices[0]!.relayProblem).toBeUndefined()
  })

  it('③ the row reads the latch AFTER the settle wait', async () => {
    const store = makeStore(relayOnlyRecord())
    let latched = false
    // The grant refusal lands INSIDE the settle window: the row must report
    // what the wait was waiting for, not the `connecting` snapshot before it.
    const connection = {
      state: 'connecting',
      waitForSettled: async () => {
        latched = true
        return 'offline'
      },
      get relayGrantRequired() {
        return latched
      },
    } as unknown as DeviceConnection
    const { definitions, ctx } = makeCtx()
    registerCherryTools(ctx, depsFor(store, connection), {})

    const tool = definitions.find((definition) => definition.name === 'cherry_devices')!
    const result = (await tool.execute({})) as { devices: Array<Record<string, unknown>> }

    expect(result.devices[0]!.relayProblem).toBe('grant-required')
  })
})
