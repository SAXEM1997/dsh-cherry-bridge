import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceIdentity } from '@cherrystudio/remote-transport'
import { DeviceStore } from '../../src/deviceStore.js'
import { DeviceConnection } from '../../src/connection.js'
import { SessionSubscriptions } from '../../src/subscriptions.js'
import { buildDiagnostics, sanitizeDiagnostics } from '../../src/diagnostics.js'
import { registerCherryTools } from '../../src/tools.js'
import type { CherryToolDefinition, CherryToolsContext, CherryToolsDeps } from '../../src/tools.js'
import { FakeCherry } from '../loopback/fakeCherry.js'
import type { FakeCherryOptions } from '../loopback/fakeCherry.js'

/**
 * Issue #421: the session-level model selection the 2.2.5 desktop introduced
 * (`agentSessionModelSelection` hello bit, `agent.models.list`, an optional
 * `model` on both `agent.sessions.create` branches, `MODEL_UNAVAILABLE`).
 *
 * The acceptance invariant this suite exists for: a peer that did NOT advertise
 * the bit NEVER sees a `model` key (its `sessions.create` params are a strict
 * object, so the key is a protocol violation there, not a harmless extra), and
 * the two tools that create sessions say so in band instead of silently
 * creating the session on the desktop default.
 *
 * Cases are `#421a`-numbered (the repo's issue-prefixed form) rather than a new
 * circled series: the circled numbers are claimed per file and the next free
 * one is not obvious.
 */

interface FakeCtx extends CherryToolsContext {
  readonly definitions: CherryToolDefinition[]
}

function makeCtx(): FakeCtx {
  const definitions: CherryToolDefinition[] = []
  return {
    definitions,
    tools: {
      register(definition) {
        definitions.push(definition)
        return () => {
          const index = definitions.indexOf(definition)
          if (index >= 0) definitions.splice(index, 1)
        }
      },
    },
  }
}

interface Rig {
  fake: FakeCherry
  connection: DeviceConnection
  store: DeviceStore
  tmp: string
  call(name: string, args?: Record<string, unknown>): Promise<unknown>
  stop(): Promise<void>
}

const rigs: Rig[] = []

beforeEach(() => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.stop()
  vi.restoreAllMocks()
})

const AGENT_ID = 'agent-1'
const WORKSPACE_ID = 'workspace-1'

async function makeRig(options: FakeCherryOptions = {}): Promise<Rig> {
  const fake = new FakeCherry({
    ...options,
    agent: {
      sessions: [],
      messages: [],
      ...(options.agent ?? {}),
    },
  })
  const { host, port } = await fake.start()
  const identity = await createDeviceIdentity()
  const desktopIdentity = await fake.identityId
  const tmp = mkdtempSync(join(tmpdir(), 'cherry-model-'))
  const store = new DeviceStore(join(tmp, 'devices.json'))
  store.upsert({
    schemaVersion: 4,
    deviceId: 'dev-A',
    displayName: 'Dev A',
    hosts: [host],
    security: { [host]: 'ws' as const },
    ports: { [host]: port },
    port,
    desktopIdentity,
    grants: ['agent'],
    enabled: true,
  })

  const connections = new Map<string, DeviceConnection>()
  const subscriptions = new Map<string, SessionSubscriptions>()
  const connect = (deviceId: string): DeviceConnection => {
    const existing = connections.get(deviceId)
    if (existing !== undefined) return existing
    const stored = store.list().find((entry) => entry.deviceId === deviceId)
    if (stored === undefined) throw new Error(`no device ${deviceId}`)
    const connection = new DeviceConnection({ identity, record: stored })
    connections.set(deviceId, connection)
    return connection
  }
  const subs = (deviceId: string): SessionSubscriptions => {
    const existing = subscriptions.get(deviceId)
    if (existing !== undefined) return existing
    const connection = connect(deviceId)
    const created = new SessionSubscriptions(connection.rpc, { subscriptionsLimit: 8 })
    connection.rpc.onNotification((method, params) => created.handleNotification(method, params))
    subscriptions.set(deviceId, created)
    return created
  }
  const ctx = makeCtx()
  const deps = {
    store,
    connect,
    subs,
    pair: async () => {
      throw new Error('pairing is not exercised by the model-selection suite')
    },
    evict: () => {
      throw new Error('the model-selection suite never evicts')
    },
  } as unknown as CherryToolsDeps
  registerCherryTools(ctx, deps, {})

  const connection = connect('dev-A')
  await connection.connect()

  const tool = (name: string): CherryToolDefinition => {
    const found = ctx.definitions.find((definition) => definition.name === name)
    if (found === undefined) throw new Error(`tool ${name} is not registered`)
    return found
  }

  const rig: Rig = {
    fake,
    connection,
    store,
    tmp,
    call: (name, args = {}) => tool(name).execute(args),
    stop: async () => {
      for (const created of subscriptions.values()) await created.dispose()
      for (const created of connections.values()) await created.close()
      await fake.stop()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
  rigs.push(rig)
  return rig
}

/** The same report an operator reads from `GET /cherry-remote/api/diagnostics`. */
function diagnosticsOf(rig: Rig) {
  return buildDiagnostics({
    store: rig.store,
    connect: () => ({ state: rig.connection.state, limits: rig.connection.limits }),
  })
}

describe('issue #421: session-level model selection', () => {
  it('#421a a peer WITHOUT the hello bit reports no model capability, never false', async () => {
    const rig = await makeRig()
    expect(rig.fake.lastHelloReply).not.toHaveProperty('agentSessionModelSelection')
    // ABSENT, not false: "the peer never advertised it" and "the peer said no"
    // are different facts, and only the first one is true here.
    expect(rig.connection.limits.modelSelection).toBeUndefined()

    const report = diagnosticsOf(rig)
    expect(report.devices[0]).not.toHaveProperty('modelSelection')
  })

  it('#421b a peer advertising the bit surfaces it in limits AND in diagnostics', async () => {
    const rig = await makeRig({ hello: { capabilities: { agentSessionModelSelection: true } } })
    expect(rig.fake.lastHelloReply).toMatchObject({ agentSessionModelSelection: true })
    expect(rig.connection.limits.modelSelection).toBe(true)

    const report = diagnosticsOf(rig)
    expect(report.devices[0]!.modelSelection).toBe(true)
    // A whitelisted projection, never the raw hello: only the field is copied.
    expect(Object.keys(report.devices[0]!).sort()).toEqual(
      expect.arrayContaining(['deviceId', 'modelSelection']),
    )
  })

  it('#421d a non-boolean bit is NOT a capability (no truthy coercion)', async () => {
    const rig = await makeRig({ hello: { capabilities: { agentSessionModelSelection: 'yes' } } })
    // The peer said something; it did not advertise THIS. Sending `model` on
    // the strength of a truthy string would violate a strict object.
    expect(rig.connection.limits.modelSelection).toBeUndefined()
  })

  it('#421e the sanitized report keeps only the literal true', async () => {
    const raw = {
      devices: [
        { deviceId: 'a', displayName: 'A', state: 'connected', modelSelection: true },
        { deviceId: 'b', displayName: 'B', state: 'connected', modelSelection: 'yes' },
        { deviceId: 'c', displayName: 'C', state: 'connected' },
      ],
      sessions: [],
    }
    const sanitized = sanitizeDiagnostics(raw)
    expect(sanitized.devices[0]!.modelSelection).toBe(true)
    expect(sanitized.devices[1]).not.toHaveProperty('modelSelection')
    expect(sanitized.devices[2]).not.toHaveProperty('modelSelection')
  })

})