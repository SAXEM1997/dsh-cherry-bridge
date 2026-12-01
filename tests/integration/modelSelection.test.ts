import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceIdentity } from '@cherrystudio/remote-transport'
import { DeviceStore } from '../../src/deviceStore.js'
import { DeviceConnection } from '../../src/connection.js'
import { SessionSubscriptions } from '../../src/subscriptions.js'
import { buildDiagnostics, DIAGNOSTICS_DEVICE_KEYS, sanitizeDiagnostics } from '../../src/diagnostics.js'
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
    // A whitelisted projection, never the raw hello: the report carries the
    // FIXED key set of a device row and nothing from the reply beyond it.
    expect(Object.keys(report.devices[0]!).sort()).toEqual(
      [...DIAGNOSTICS_DEVICE_KEYS].sort().filter((key) => Object.hasOwn(report.devices[0]!, key)),
    )
    expect(Object.keys(report.devices[0]!).sort()).toEqual(
      ['deviceId', 'desktopIdentity', 'displayName', 'enabled', 'hosts', 'limits', 'modelSelection', 'port', 'state'].sort(),
    )
  })

  it('#421d a non-boolean bit is NOT a capability (no truthy coercion)', async () => {
    const rig = await makeRig({ hello: { capabilities: { agentSessionModelSelection: 'yes' } } })
    // The peer said something; it did not advertise THIS. Sending `model` on
    // the strength of a truthy string would violate a strict object.
    expect(rig.connection.limits.modelSelection).toBeUndefined()
  })

  it('#421c an old desktop refuses `cherry_models` without a request', async () => {
    const rig = await makeRig()
    const verdict = (await rig.call('cherry_models', { device: 'dev-A', agentId: AGENT_ID })) as {
      error?: string
      message?: string
    }
    expect(verdict.error).toBe('model-selection-unsupported')
    // The same lead as `cherry_create`'s refusal (#421h), different remedy —
    // each tail names the fix for THIS face, so neither may be dropped.
    expect(String(verdict.message)).toContain(
      'does not advertise session model selection (needs Cherry Studio 2.2.5+)',
    )
    expect(String(verdict.message)).toContain('the model listing is unavailable')
    // Proved in band, not on the wire: the tool is registered either way
    // (ADR-0001), and the refusal must cost no round trip.
    expect(rig.fake.readCallsFor('agent.models.list')).toHaveLength(0)
    // Refusing the listing leaves the REST of the read face untouched: the
    // refusal is that tool's verdict, not a broken connection.
    const agents = (await rig.call('cherry_agents', { device: 'dev-A' })) as {
      error?: string
      items: unknown[]
    }
    expect(agents.error).toBeUndefined()
    expect(Array.isArray(agents.items)).toBe(true)
  })

  it('#421l a peer that advertises the bit but serves no listing is reported, not thrown', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentSessionModelSelection: true } },
      agent: { withoutModelMethods: true },
    })
    const verdict = (await rig.call('cherry_models', { device: 'dev-A', agentId: AGENT_ID })) as {
      error?: string
      message?: string
    }
    // The bit licenses the CREATE arm; it says nothing about the listing. A raw
    // `-32601` would name a JSON-RPC code where the caller needs the capability.
    expect(verdict.error).toBe('model-selection-unsupported')
    expect(String(verdict.message)).toMatch(/does not serve/i)
  })

  it('#421n the capability gate answers before the tool reads its own arguments', async () => {
    // An old desktop plus a missing `agentId`: if the gate ran after argument
    // validation, the caller would be told about a parameter instead of the
    // capability, and would "fix" the argument to no avail.
    const rig = await makeRig()
    const verdict = (await rig.call('cherry_models', { device: 'dev-A' })) as { error?: string }
    expect(verdict.error).toBe('model-selection-unsupported')
    expect(rig.fake.readCallsFor('agent.models.list')).toHaveLength(0)
  })

  it('#421f a 2.2.5 desktop answers with the models, filtered by search', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentSessionModelSelection: true } },
      agent: {
        models: [
          { modelId: 'deepseek-flash', providerId: 'p-1', name: 'deepseek-flash', providerName: 'new-api' },
          { modelId: 'glm-5.3', providerId: 'p-1', name: 'glm-5.3', providerName: 'new-api' },
          { modelId: 'gpt-5', providerId: 'p-2', name: 'gpt-5', providerName: 'openai' },
          // Scoped to ANOTHER agent: the peer serves it only there, so a
          // listing for this agent must not carry it.
          { modelId: 'other-agent-only', providerId: 'p-1', name: 'other-agent-only', providerName: 'new-api', agentId: 'agent-B' },
        ],
      },
    })
    const page = (await rig.call('cherry_models', {
      device: 'dev-A',
      agentId: AGENT_ID,
      search: 'new-api',
    })) as { items: Array<Record<string, unknown>>; truncated: boolean }
    expect(page.items.map((item) => item['modelId'])).toEqual(['deepseek-flash', 'glm-5.3'])

    const requests = rig.fake.readCallsFor('agent.models.list') as Record<string, unknown>[]
    expect(requests[0]).toMatchObject({ agentId: AGENT_ID, search: 'new-api' })
    // The peer ANDs the terms, so a search that spans two fields still narrows:
    // 'glm' alone keeps one model, and the tool passes the string through.
    const narrow = (await rig.call('cherry_models', {
      device: 'dev-A',
      agentId: AGENT_ID,
      search: 'glm 5.3',
    })) as { items: Array<Record<string, unknown>> }
    expect(narrow.items.map((item) => item['modelId'])).toEqual(['glm-5.3'])
  })

  it('#421g the walk pages with a cursor bound to the search terms', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentSessionModelSelection: true } },
      agent: {
        models: [
          { modelId: 'a', providerId: 'p', name: 'a' },
          { modelId: 'b', providerId: 'p', name: 'b' },
        ],
      },
    })
    const first = (await rig.call('cherry_models', { device: 'dev-A', agentId: AGENT_ID, limit: 1 })) as {
      items: Array<Record<string, unknown>>
      truncated: boolean
      resumeCursor?: string
    }
    expect(first.items).toHaveLength(1)
    expect(first.truncated).toBe(true)
    expect(first.resumeCursor).toBeTruthy()

    const second = (await rig.call('cherry_models', {
      device: 'dev-A',
      agentId: AGENT_ID,
      limit: 1,
      cursor: first.resumeCursor,
    })) as { items: Array<Record<string, unknown>> }
    expect(second.items.map((item) => item['modelId'])).toEqual(['b'])

    // The token names its filters, so a replay with DIFFERENT ones is refused
    // locally instead of reading another query's page position.
    const before = rig.fake.readCallsFor('agent.models.list').length
    await expect(
      rig.call('cherry_models', {
        device: 'dev-A',
        agentId: AGENT_ID,
        search: 'a',
        cursor: first.resumeCursor,
      }),
    ).rejects.toThrow('cursor was issued for a different filter set')
    // Refused LOCALLY: a mismatched replay must not spend a round trip whose
    // answer would be another query's page.
    expect(rig.fake.readCallsFor('agent.models.list').length).toBe(before)
  })

  it('#421h an old desktop refuses a model on `cherry_create` without a request', async () => {
    const rig = await makeRig()
    const verdict = (await rig.call('cherry_create', {
      device: 'dev-A',
      agentId: AGENT_ID,
      workspaceId: WORKSPACE_ID,
      modelId: 'm-1',
      providerId: 'p-1',
    })) as { error?: string; message?: string }
    expect(verdict.error).toBe('model-selection-unsupported')
    // Both faces of this verdict open with the same sentence and differ only in
    // the remedy: two independent leads would drift into two dialects.
    expect(String(verdict.message)).toContain(
      'does not advertise session model selection (needs Cherry Studio 2.2.5+)',
    )
    expect(String(verdict.message)).toContain('omit `modelId`/`providerId`')
    // The strict-object peer would answer `INVALID_ARGUMENT`; refusing here
    // names the cause and costs no round trip.
    expect(rig.fake.commandCallsFor('agent.sessions.create')).toHaveLength(0)
  })

  it('#421i a 2.2.5 desktop receives the pair and creates the session', async () => {
    const rig = await makeRig({ hello: { capabilities: { agentSessionModelSelection: true } } })
    const created = (await rig.call('cherry_create', {
      device: 'dev-A',
      agentId: AGENT_ID,
      workspaceId: WORKSPACE_ID,
      modelId: 'glm-5.3',
      providerId: 'p-1',
    })) as { sessionId?: string; error?: string }
    expect(created.error).toBeUndefined()
    expect(created.sessionId).toBeTruthy()

    const requests = rig.fake.commandCallsFor('agent.sessions.create')
    expect(requests).toHaveLength(1)
    expect(requests[0]).toMatchObject({ model: { modelId: 'glm-5.3', providerId: 'p-1' } })
  })

  it('#421j half a pair is refused locally, on either capable or old desktops', async () => {
    for (const hello of [
      { capabilities: { agentSessionModelSelection: true } },
      {},
    ]) {
      const rig = await makeRig({ hello })
      for (const [modelId, providerId] of [
        ['glm-5.3', undefined],
        [undefined, 'p-1'],
      ] as const) {
        const verdict = (await rig.call('cherry_create', {
          device: 'dev-A',
          agentId: AGENT_ID,
          workspaceId: WORKSPACE_ID,
          ...(modelId === undefined ? {} : { modelId }),
          ...(providerId === undefined ? {} : { providerId }),
        })) as { error?: string }
        // The PAIR check runs first, so the same code answers on a desktop that
        // could not take a full pair either — the caller's mistake, not the peer's.
        expect(verdict.error).toBe('model-pair-incomplete')
      }
      expect(rig.fake.commandCallsFor('agent.sessions.create')).toHaveLength(0)
    }
  })

  it('#421k MODEL_UNAVAILABLE is reported, not swallowed', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentSessionModelSelection: true } },
      agent: { refuseModel: { modelId: 'gone', providerId: 'p-1' } },
    })
    const answer = (await rig.call('cherry_create', {
      device: 'dev-A',
      agentId: AGENT_ID,
      workspaceId: WORKSPACE_ID,
      modelId: 'gone',
      providerId: 'p-1',
    })) as Record<string, unknown>
    expect(answer['error']).toBe('MODEL_UNAVAILABLE')
    expect(answer['modelId']).toBe('gone')
    expect(answer['providerId']).toBe('p-1')
    // The message names the same pair, so a caller reads WHICH model vanished
    // even from the prose alone.
    expect(String(answer['message'])).toContain('p-1/gone')
  })

  it('#421m only MODEL_UNAVAILABLE is converted; another refusal keeps its own face', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentSessionModelSelection: true } },
      agent: { refuseSystemWorkspace: true },
    })
    // The peer refuses the SYSTEM workspace with NOT_FOUND while a model rides
    // the same call. Folding that into `MODEL_UNAVAILABLE` would blame the
    // model for a workspace problem and point the caller at `cherry_models`.
    await expect(
      rig.call('cherry_create', {
        device: 'dev-A',
        agentId: AGENT_ID,
        workspace: 'system',
        modelId: 'glm-5.3',
        providerId: 'p-1',
      }),
    ).rejects.toThrow(/System workspace is not available/)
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