import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceIdentity } from '@cherrystudio/remote-transport'
import { DeviceStore } from '../../src/deviceStore.js'
import {
  IMAGE_SNIFF_BYTES,
  SNIFF_ATTEMPTS_PER_IMAGE_SLOT,
  INTERACTIONS_LIST_PAGE_CLAMP,
  LIST_PAGE_CLAMP,
  PARTS_LIST_PAGE_CLAMP,
} from '../../src/defaults.js'
import { DeviceConnection, DeviceUnavailableError } from '../../src/connection.js'
import { SessionSubscriptions } from '../../src/subscriptions.js'
import { registerCherryTools } from '../../src/tools.js'
import type {
  AttachmentServiceLike,
  CherryToolDefinition,
  CherryToolEngineOptions,
  CherryToolExec,
  CherryToolsContext,
  CherryToolsDeps,
  LlmServiceLike,
  ToolContentBlock,
} from '../../src/tools.js'
import { FakeCherry } from '../loopback/fakeCherry.js'
import type { FakeCherryOptions, FakePartRecord } from '../loopback/fakeCherry.js'
import { CherryToolRegistry } from '../../src/toolRegistry.js'

/**
 * Task 8 integration suite: the six read-only `cherry_*` tools driven through
 * the REAL registration seam against a real loopback Noise-XX fake desktop.
 * Test numbering ①-⑦ mirrors the task brief's Step 1 scenarios (⑧ is the unit
 * schema suite in `tests/unit/toolSchemas.test.ts`).
 *
 * The rig deliberately uses a faithful fake `ctx.tools`: it collects the
 * `ToolDefinition` objects the plugin registers, so every assertion runs
 * through the same literal-JSON-Schema definitions the host registry receives
 * (the production path), not a bespoke test double of the tool bodies.
 */

const PAGE_ITEMS = 100
const CONTENT_READ_MAX_BYTES = 24 * 1024
/**
 * A slice size small enough for one `{ref}` to span several slices inside the
 * loopback peer's 32 KiB frame cap (see ④o). Only the ENGINE is told about it:
 * the peer slices by the `maxBytes` it is asked for, so this is not a claim
 * about the production `contentBytes`.
 */
const TEST_SLICE_BYTES = 1024

// ---------------------------------------------------------------------------
// Fake ctx.tools: a faithful stand-in for the host registry's `register`
// ---------------------------------------------------------------------------

interface FakeCtx extends CherryToolsContext {
  readonly definitions: CherryToolDefinition[]
  readonly registry: CherryToolRegistry
}

function makeCtx(): FakeCtx {
  const registry = new CherryToolRegistry()
  return {
    registry,
    get definitions() {
      return [...registry.getAll()]
    },
  }
}

// ---------------------------------------------------------------------------
// Rig: a real DeviceConnection to a real loopback fake desktop
// ---------------------------------------------------------------------------

interface Rig {
  fake: FakeCherry
  ctx: FakeCtx
  store: DeviceStore
  tmp: string
  tool(name: string): CherryToolDefinition
  /** Invoke one registered tool by name, exactly as the host would. */
  call(name: string, args?: Record<string, unknown>, exec?: CherryToolExec): Promise<unknown>
  /** Render one tool result the way the host renders it to the model. */
  render(name: string, value: unknown): ToolContentBlock[]
  /** Dial a seeded device explicitly (makeRig only dials dev-A by default). */
  connectDevice(deviceId: string): Promise<void>
  stop(): Promise<void>
}

const rigs: Rig[] = []
// Console is spied for the whole suite: the read tools warn on recoverable
// conditions (a retry, a failed ack, an unreadable connection row) and nothing
// they log may reach the test runner's output.
let consoleWarn: ReturnType<typeof vi.fn>

beforeEach(() => {
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'info').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.stop()
  vi.restoreAllMocks()
})

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms))
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`)
    await sleep(5)
  }
}

interface RigOptions {
  /** Extra paired devices to seed (so a prefix can be ambiguous). */
  extraDevices?: Array<{ deviceId: string; displayName: string }>
  /** Connection options forwarded to `DeviceConnection`. */
  connection?: { rateBudgetPerSecond?: number; rpcTimeoutMs?: number }
  /** Skip `connect()` so the device stays offline (the §6 offline face). */
  skipConnect?: boolean
  /**
   * How long a device tool waits for an IN-FLIGHT (`connecting`) attempt before
   * judging the device. Production omits it (the 5 s default); the tests drive it
   * down so the bounded-wait case needs no real 5 s.
   */
  deviceSettleWaitMs?: number
  /** Local policy knobs (e.g. a low parts circuit-breaker) for the engine. */
  engine?: CherryToolEngineOptions
  /**
   * The host attachment service (#307). Absent models a deployment without one,
   * which is the `unsupported` arm — and the default, so every pre-#307 case
   * keeps the metadata-only path byte-identically.
   */
  attachments?: AttachmentServiceLike
  /** The host LLM service, used only by the calling route's image-input gate. */
  llm?: LlmServiceLike
}

async function makeRig(options: FakeCherryOptions = {}, rigOptions: RigOptions = {}): Promise<Rig> {
  const fake = new FakeCherry(options)
  const { host, port } = await fake.start()
  const identity = await createDeviceIdentity()
  const desktopIdentity = await fake.identityId
  const tmp = mkdtempSync(join(tmpdir(), 'cherry-tools-'))
  const store = new DeviceStore(join(tmp, 'devices.json'))

  const record = {
    schemaVersion: 4,
    deviceId: 'dev-A',
    displayName: 'Desk Alpha',
    hosts: [host],
    security: { [host]: 'ws' as const },
    ports: { [host]: port },
    port,
    desktopIdentity,
    grants: ['agent'] as 'agent'[],
    enabled: true,
  }
  store.upsert(record)
  for (const extra of rigOptions.extraDevices ?? []) {
    store.upsert({ ...record, deviceId: extra.deviceId, displayName: extra.displayName, enabled: false })
  }

  const connections = new Map<string, DeviceConnection>()
  const subscriptions = new Map<string, SessionSubscriptions>()

  const connect = (deviceId: string): DeviceConnection => {
    const existing = connections.get(deviceId)
    if (existing !== undefined) return existing
    const stored = store.list().find((entry) => entry.deviceId === deviceId)
    if (stored === undefined) throw new Error(`no device ${deviceId}`)
    const connection = new DeviceConnection({
      identity,
      record: stored,
      ...(rigOptions.connection ?? {}),
    })
    connections.set(deviceId, connection)
    return connection
  }

  const subs = (deviceId: string): SessionSubscriptions => {
    const existing = subscriptions.get(deviceId)
    if (existing !== undefined) return existing
    const connection = connect(deviceId)
    const created = new SessionSubscriptions(connection.rpc, {
      subscriptionsLimit: options.agent?.subscriptionLimit ?? 8,
    })
    connection.rpc.onNotification((method, params) => created.handleNotification(method, params))
    subscriptions.set(deviceId, created)
    return created
  }

  const ctx = makeCtx()
  const deps: CherryToolsDeps = {
    store,
    connect,
    subs,
    pair: async () => {
      throw new Error('pairing is not exercised by the read-only suite')
    },
    evict: () => {
      throw new Error('the read-only suite never evicts')
    },
    ...(rigOptions.deviceSettleWaitMs === undefined ? {} : { deviceSettleWaitMs: rigOptions.deviceSettleWaitMs }),
    attachments: () => rigOptions.attachments,
    llm: () => rigOptions.llm,
  }
  registerCherryTools(ctx, deps, rigOptions.engine ?? {}, ctx.registry)

  if (rigOptions.skipConnect !== true) {
    await connect('dev-A').connect()
  }

  const tool = (name: string): CherryToolDefinition => {
    const found = ctx.definitions.find((definition) => definition.name === name)
    if (found === undefined) throw new Error(`tool ${name} is not registered`)
    return found
  }

  const rig: Rig = {
    fake,
    ctx,
    store,
    tmp,
    tool,
    call: (name, args = {}, exec) => tool(name).execute(args, exec),
    render: (name, value) => tool(name).output.render({}, value),
    connectDevice: async (deviceId) => {
      await connect(deviceId).connect()
    },
    stop: async () => {
      for (const created of subscriptions.values()) await created.dispose()
      for (const connection of connections.values()) await connection.close()
      await fake.stop()
      rmSync(tmp, { recursive: true, force: true })
    },
  }
  rigs.push(rig)
  return rig
}

/** The read-only tools this task registers, in registration order. */
const READ_TOOL_NAMES = [
  'cherry_devices',
  'cherry_agents',
  'cherry_workspaces',
  'cherry_models',
  'cherry_sessions',
  'cherry_read',
  'cherry_events',
]

describe('read-only cherry tools over a real loopback channel', () => {
  it('① cherry_devices returns the closed five-state enum from the pooled connections', async () => {
    const rig = await makeRig()
    // A second, disabled device: `disabled` is one of the five states and must
    // come from the store's `enabled` flag, not from a dial attempt.
    rig.store.upsert({
      ...rig.store.list()[0]!,
      deviceId: 'dev-B',
      displayName: 'Desk Beta',
      enabled: false,
    })

    const result = (await rig.call('cherry_devices')) as { devices: Array<{ deviceId: string; state: string }> }
    const states = result.devices.map((device) => device.state)

    // The five-state set is CLOSED: every value is one of these.
    const CLOSED = ['connected', 'connecting', 'offline', 'disabled', 'identity-mismatch']
    for (const state of states) expect(CLOSED).toContain(state)

    const alpha = result.devices.find((device) => device.deviceId === 'dev-A')
    const beta = result.devices.find((device) => device.deviceId === 'dev-B')
    expect(alpha?.state).toBe('connected')
    // dev-B has no live connection yet: the tool must NOT dial to answer, so an
    // enabled-but-unconnected device reads `offline` and a disabled one reads
    // `disabled` without ever touching the network.
    expect(beta?.state).toBe('disabled')
    expect(rig.fake.connectionCount).toBe(1)
  })

  it('④za cherry_read returns the first page\'s userTurnCount', async () => {
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'hello' }],
          },
        ],
        userTurnCount: 42,
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as Record<string, unknown>
    expect(result['userTurnCount']).toBe(42)
  })

  it('④zb cherry_read omits userTurnCount when the peer does not send it', async () => {
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'hello' }],
          },
        ],
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as Record<string, unknown>
    expect('userTurnCount' in result).toBe(false)
  })

  it('④zc cherry_read ignores a userTurnCount that only arrives on a later page', async () => {
    const rig = await makeRig({
      agent: {
        // Force a second page so a non-conforming peer can attach the field late.
        maxPageSize: 1,
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'hello' }],
          },
          {
            messageId: 'm-2',
            revision: '1002',
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: 'hi' }],
          },
        ],
        userTurnCountLate: 42,
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1', limit: 2 })) as Record<
      string,
      unknown
    >
    expect(rig.fake.readCallsFor('agent.messages.list')).toHaveLength(2)
    expect('userTurnCount' in result).toBe(false)
  })

  it('②a cherry_agents aggregates ten 16-item pages into the 150-item aggregate, clamping each page to the byte-safe page budget', async () => {
    // The peer holds 150 agents. A per-page limit of `pageItems` (100) would
    // ask for a page whose serialized record can exceed the transport's 64 KiB
    // record budget, so every page is ALSO clamped to LIST_PAGE_CLAMP (16) —
    // the aggregate is then built from ten real pages.
    const agents = Array.from({ length: 150 }, (_unused, index) => ({
      agentId: `agent-${String(index).padStart(3, '0')}`,
      name: `Agent ${index}`,
    }))
    const rig = await makeRig({ agent: { agents } })

    const result = (await rig.call('cherry_agents', { device: 'dev-A', limit: 150 })) as {
      items: Array<{ agentId: string }>
    }
    expect(result.items).toHaveLength(150)
    expect(result.items[0]!.agentId).toBe('agent-000')
    expect(result.items[149]!.agentId).toBe('agent-149')

    // Ten pages were requested, and EVERY per-page limit respects BOTH caps —
    // the negotiated pageItems AND the byte-safe clamp.
    const calls = rig.fake.readCallsFor('agent.agents.list')
    expect(calls).toHaveLength(10)
    for (const call of calls) {
      expect(call['limit'] as number).toBeLessThanOrEqual(PAGE_ITEMS)
      expect(call['limit'] as number).toBeLessThanOrEqual(LIST_PAGE_CLAMP)
    }
    // Page 1 carries no cursor; later pages carry the numeric offsets.
    expect(calls[0]!['cursor']).toBeUndefined()
    expect(calls[1]!['cursor']).toBe('16')
    expect(calls[2]!['cursor']).toBe('32')
  })

  it('②c a negotiated pageItems smaller than the byte-safe clamp still binds every page', async () => {
    // The effective page size is min(negotiated, clamp): a peer that already
    // pages smaller keeps ITS size — the byte-safe clamp never widens a page.
    const agents = Array.from({ length: 10 }, (_unused, index) => ({
      agentId: `agent-${index}`,
      name: `Agent ${index}`,
    }))
    const rig = await makeRig({ hello: { limits: { pageItems: 2 } }, agent: { agents } })

    const result = (await rig.call('cherry_agents', { device: 'dev-A', limit: 10 })) as {
      items: Array<{ agentId: string }>
    }
    expect(result.items).toHaveLength(10)
    const calls = rig.fake.readCallsFor('agent.agents.list')
    expect(calls).toHaveLength(5)
    for (const call of calls) expect(call['limit'] as number).toBeLessThanOrEqual(2)
  })

  it('②b cherry_agents stops at the caller limit without over-fetching the last page', async () => {
    const agents = Array.from({ length: 150 }, (_unused, index) => ({
      agentId: `agent-${index}`,
      name: `Agent ${index}`,
    }))
    const rig = await makeRig({ agent: { agents } })

    const result = (await rig.call('cherry_agents', { device: 'dev-A', limit: 60 })) as {
      items: Array<{ agentId: string }>
    }
    expect(result.items).toHaveLength(60)
    const calls = rig.fake.readCallsFor('agent.agents.list')
    // The byte-safe page clamp (16) splits the 60-item aggregate into
    // 16+16+16+12; the LAST page asks only for what remains of the aggregate.
    expect(calls).toHaveLength(4)
    expect(calls[0]!['limit']).toBe(LIST_PAGE_CLAMP)
    expect(calls[3]!['limit']).toBe(12)
  })

  it('②b2 attributes a stop that lands on the safety bound to the BOUND, not to the caller limit', async () => {
    // `limit: 1000` is BOTH the caller's maximum and the internal safety bound,
    // so the two ceilings are EQUAL here. The old comparison (`aggregate <=
    // bound ? 'limit' : 'safety-bound'`) called that 'limit' — telling the caller
    // "you asked for 1000" about a walk that was actually stopped by the plugin's
    // own circuit-breaker. The same code path serves `limit: Infinity`, so a
    // wrong equal-case label is also a wrong unbounded-walk label.
    const agents = Array.from({ length: 1_500 }, (_unused, index) => ({
      agentId: `agent-${index}`,
      name: `Agent ${index}`,
    }))
    const rig = await makeRig({ agent: { agents } })

    const result = (await rig.call('cherry_agents', { device: 'dev-A', limit: 1000 })) as {
      items: Array<{ agentId: string }>
      truncated?: boolean
      truncationReason?: string
      resumeCursor?: string
      nextCursor?: string
    }

    expect(result.items).toHaveLength(1000)
    expect(result.truncated).toBe(true)
    // THE ATTRIBUTION: the equality case belongs to the safety bound.
    expect(result.truncationReason).toBe('safety-bound')
    // The peer still had data, and the resume TOKEN is reported (issue #65:
    // the raw peer position never leaves the tool).
    expect(result.resumeCursor).toMatch(/^list:/)
    expect(result.nextCursor).toBeUndefined()
  })

  it('②b3 still attributes a stop STRICTLY below the safety bound to the caller limit', async () => {
    // The other half of the rule: a caller limit that really is the constraint
    // must still say so, or the fix above would have moved the mislabel.
    const agents = Array.from({ length: 150 }, (_unused, index) => ({
      agentId: `agent-${index}`,
      name: `Agent ${index}`,
    }))
    const rig = await makeRig({ agent: { agents } })

    const result = (await rig.call('cherry_agents', { device: 'dev-A', limit: 60 })) as {
      items: Array<{ agentId: string }>
      truncationReason?: string
    }
    expect(result.items).toHaveLength(60)
    expect(result.truncationReason).toBe('limit')
  })

  it('②c cherry_sessions aggregates across pages and passes workspaceId/agentId through to agent.sessions.list', async () => {
    const sessions = Array.from({ length: 150 }, (_unused, index) => ({
      sessionId: `s-${String(index).padStart(3, '0')}`,
      agentId: 'agent-1',
      workspaceId: index % 2 === 0 ? 'ws-keep' : 'ws-other',
      title: `Session ${index}`,
      historyRevision: '1000',
    }))
    const rig = await makeRig({ agent: { sessions } })

    // 75 sessions live in ws-keep: the peer filters, and the tool must forward
    // BOTH filters verbatim.
    const result = (await rig.call('cherry_sessions', {
      device: 'dev-A',
      workspaceId: 'ws-keep',
      agentId: 'agent-1',
      limit: 150,
    })) as { items: Array<{ sessionId: string; workspaceId: string }> }

    expect(result.items).toHaveLength(75)
    for (const session of result.items) expect(session.workspaceId).toBe('ws-keep')

    const calls = rig.fake.readCallsFor('agent.sessions.list')
    expect(calls.length).toBeGreaterThanOrEqual(1)
    for (const call of calls) {
      expect(call['workspaceId']).toBe('ws-keep')
      expect(call['agentId']).toBe('agent-1')
      expect(call['limit'] as number).toBeLessThanOrEqual(PAGE_ITEMS)
    }
  })

  it('③ cherry_workspaces returns the registered list plus the systemWorkspace flag', async () => {
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        workspaces: [
          { workspaceId: 'ws-1', name: 'Project One' },
          { workspaceId: 'ws-2', name: 'Project Two' },
        ],
      },
    })

    const result = (await rig.call('cherry_workspaces', { device: 'dev-A', agentId: 'agent-1' })) as {
      items: Array<{ workspaceId: string; name: string }>
      systemWorkspace: boolean
    }
    expect(result.items.map((workspace) => workspace.workspaceId)).toEqual(['ws-1', 'ws-2'])
    // The system workspace has NO enumerable id: only its existence is known.
    expect(result.systemWorkspace).toBe(true)
    expect(JSON.stringify(result.items)).not.toContain('system')
  })

  it('④ cherry_read walks sessions.get → messages.list → parts.list and aggregates {ref} parts through content.read', async () => {
    // A 30 KiB part: above the peer's inline limit, so it travels as a {ref}
    // and its bytes only exist behind agent.content.read.
    const big = 'B'.repeat(30 * 1024)
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Hello',
            historyRevision: '1000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'inline hello' }, { kind: 'text', text: big, external: true }],
          },
          {
            messageId: 'm-2',
            revision: '1002',
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: 'assistant reply' }],
          },
        ],
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      session: { sessionId: string; historyRevision: string }
      messages: Array<{ messageId: string; parts: Array<{ content: string }> }>
    }

    // The baseline revision came from sessions.get, not from the caller.
    expect(result.session.sessionId).toBe('s-1')
    expect(result.session.historyRevision).toBe('1000')

    // The two-level flow landed on the wire with the exact revisions.
    const messageCalls = rig.fake.readCallsFor('agent.messages.list')
    expect(messageCalls[0]!['sessionId']).toBe('s-1')
    expect(messageCalls[0]!['historyRevision']).toBe('1000')

    const partsCalls = rig.fake.readCallsFor('agent.parts.list')
    expect(partsCalls.map((call) => call['messageId']).sort()).toEqual(['m-1', 'm-2'])
    const m1 = partsCalls.find((call) => call['messageId'] === 'm-1')!
    const m2 = partsCalls.find((call) => call['messageId'] === 'm-2')!
    // Each message threads its OWN messageRevision — never the history one.
    expect(m1['messageRevision']).toBe('1001')
    expect(m2['messageRevision']).toBe('1002')

    // The {ref} content was fetched through content.read and aggregated.
    const contentCalls = rig.fake.readCallsFor('agent.content.read')
    expect(contentCalls.length).toBeGreaterThan(1)
    for (const call of contentCalls) {
      expect(call['maxBytes'] as number).toBeLessThanOrEqual(CONTENT_READ_MAX_BYTES)
    }
    const texts = result.messages.flatMap((message) => message.parts.map((part) => part.content))
    expect(texts).toContain('inline hello')
    expect(texts).toContain('assistant reply')
    expect(texts).toContain(big)
  })

  it('④c cherry_read paginates a message\'s parts to COMPLETION across byte-safe pages', async () => {
    // 60 parts on one message, and the peer would happily page at 20. A
    // part walk bounded by the plugin's own tool-limit constant would drop a
    // third of the snapshot while claiming completion, so every part must
    // arrive and the result must NOT advertise truncation — while every page
    // request stays at or below PARTS_LIST_PAGE_CLAMP, the strict-worst-case
    // count of fat inline parts that fits one 64 KiB wire record.
    const parts = Array.from({ length: 60 }, (_unused, index) => ({
      kind: 'text' as const,
      text: `part-${index}`,
    }))
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [{ messageId: 'm-1', revision: '1001', role: 'user', status: 'success', parts }],
        maxPageSize: 20,
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ content: string }>; partsTruncated?: string }>
    }
    // EVERY part arrives, in order, with no silent loss.
    expect(result.messages[0]!.parts).toHaveLength(60)
    expect(result.messages[0]!.parts.map((part) => part.content)).toEqual(
      parts.map((_part, index) => `part-${index}`),
    )
    // The message is complete, so nothing claims otherwise.
    expect(result.messages[0]!.partsTruncated).toBeUndefined()
    expect(result.messages[0]).not.toHaveProperty('incomplete')

    const calls = rig.fake.readCallsFor('agent.parts.list')
    expect(calls).toHaveLength(20)
    for (const call of calls) expect(call['limit'] as number).toBeLessThanOrEqual(PARTS_LIST_PAGE_CLAMP)
    expect(calls[0]!['cursor']).toBeUndefined()
    expect(calls[1]!['cursor']).toBe(String(PARTS_LIST_PAGE_CLAMP))
    expect(calls[2]!['cursor']).toBe(String(PARTS_LIST_PAGE_CLAMP * 2))
  })

  it('④d a tripped parts circuit-breaker is SURFACED with a stop-point cursor, never silently truncated', async () => {
    // The peer keeps serving pages; the plugin's safety bound is the only thing
    // that can stop the walk. Tripping it must be visible in the result — the
    // failure mode this replaces was a silent, wrongly-labelled truncation.
    const parts = Array.from({ length: 60 }, (_unused, index) => ({
      kind: 'text' as const,
      text: `part-${index}`,
    }))
    const rig = await makeRig(
      {
        agent: {
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
          ],
          messages: [{ messageId: 'm-1', revision: '1001', role: 'user', status: 'success', parts }],
          maxPageSize: 20,
        },
      },
      // Drive the breaker low enough to trip on the second page.
      { engine: { partsSafetyBound: 25 } },
    )

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        parts: Array<{ content: string }>
        partsTruncated?: string
        partsResumeCursor?: string
        incomplete?: true
        unavailableParts?: number
      }>
    }

    // The partial read is ADMITTED: the reason and the resume point are both
    // present, so content is never dropped without the caller knowing.
    expect(result.messages[0]!.parts).toHaveLength(25)
    expect(result.messages[0]!.partsTruncated).toBe('safety-bound')
    // A short part list is content-incomplete too, and `incomplete` is the
    // message-level answer to that question — but NO part failed here, so the
    // count must be ABSENT rather than a misleading zero (issue #14: the two
    // triggers are distinct, and only one of them is countable).
    expect(result.messages[0]!.incomplete).toBe(true)
    expect(result.messages[0]).not.toHaveProperty('unavailableParts')
    // The stop-point cursor is the peer's next-page offset, i.e. the 26th part —
    // exactly where the walk stopped, not where its last page began. It is a
    // marker, not an input — no caller argument raises the parts breaker.
    expect(result.messages[0]!.partsResumeCursor).toBe('25')
    // It stopped at the breaker, not at the peer's end of data (which would
    // take ceil(60 / PARTS_LIST_PAGE_CLAMP) = 20 pages at the byte-safe size).
    expect(rig.fake.readCallsFor('agent.parts.list').length).toBe(9)
  })

  it('④m the byte-safe page clamps are derived from the 64 KiB record budget', async () => {
    // WIRE MATH (see src/defaults.ts): every JSON-RPC record is capped at
    // 65,536 bytes and the peer may inline up to 4,096 CHARACTERS of part
    // text (strict UTF-8 worst case 4 B/char — astral planes) plus envelope,
    // so at most floor((65,536 − 2,048 margin) / 16.9 KiB) = 3 parts fit one
    // record; an interaction record also carries a 2,048-character summary
    // (~25.1 KiB worst case), leaving room for 2. These are derived at the
    // strict per-character worst case, not tuned — pinning them here keeps a
    // silent re-tune from reintroducing the "JSON-RPC channel closed" class
    // of failure.
    expect(PARTS_LIST_PAGE_CLAMP).toBe(3)
    expect(INTERACTIONS_LIST_PAGE_CLAMP).toBe(2)
    expect(LIST_PAGE_CLAMP).toBe(16)

    // The messages walk rides the list clamp too: 40 messages paginate as
    // 16+16+8, and every parts page of every projected message stays at or
    // below the parts clamp.
    const messages = Array.from({ length: 40 }, (_unused, index) => ({
      messageId: `m-${index}`,
      revision: `100${index}`,
      role: 'user' as const,
      status: 'success' as const,
      parts: [{ kind: 'text' as const, text: `t-${index}` }],
    }))
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages,
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: unknown[]
    }
    expect(result.messages).toHaveLength(40)

    const messageCalls = rig.fake.readCallsFor('agent.messages.list')
    expect(messageCalls).toHaveLength(3)
    for (const call of messageCalls) expect(call['limit'] as number).toBeLessThanOrEqual(LIST_PAGE_CLAMP)
    expect(messageCalls[2]!['limit']).toBe(LIST_PAGE_CLAMP)
    for (const call of rig.fake.readCallsFor('agent.parts.list')) {
      expect(call['limit'] as number).toBeLessThanOrEqual(PARTS_LIST_PAGE_CLAMP)
    }
  })

  it('④s cherry_read pins the message STOP POINT: a truncated walk carries messagesResumeCursor, a complete one does not', async () => {
    // ISSUE #36: `messagesResumeCursor` is a STOP-POINT MARKER, and nothing
    // pinned that this face emits it at all. (ISSUE #26 made it an INPUT too —
    // `cherry_read` now also takes `messagesResumeCursor`, and the value is the
    // prefixed token form asserted below — but this test's subject is the two
    // EDGES: a truncated walk carries one, a complete walk carries none. Both
    // are asserted here so neither can move silently: DROPPING the projection
    // (`#readOnce`, the `messagesResumeCursor` spread) goes red on (a); a walk
    // that stopped complete must carry no field at all — (b) is red on any
    // projection that leaks the stop point into a complete result, and it is
    // the pin that would catch a wider `truncated` verdict on the read face.
    //
    // PEER SHAPE MATTERS. Two things were verified empirically before settling
    // on this fixture: (1) with the default 100-item peer cap the walk always
    // ends on the peer's LAST page, so `truncated` is false whatever the item
    // count; (2) `#aggregate` combines its ceiling with the negotiated page cap,
    // so the series a walk actually requests is not a simple page count. The
    // peer here reports `hello.limits.pageItems = 16` and holds 47 messages, so
    // every request is 16 wide except a truncated walk's last one:
    //   (a) `limit: 20` → requests 16 + 4, both served whole, ceiling reached
    //       on the next pass → `truncated`, holding the peer's `nextCursor: 20`
    //   (b) `limit: 47` → requests 16 + 16 + 15, the last page is the peer's
    //       end (`nextCursor: null`) → complete, nothing to mark
    // The exact sequences are asserted on the recorded requests below.
    const messages = Array.from({ length: 47 }, (_unused, index) => ({
      messageId: `m-${index}`,
      revision: `100${index}`,
      role: 'user' as const,
      status: 'success' as const,
      parts: [{ kind: 'text' as const, text: `t-${index}` }],
    }))
    const rig = await makeRig({
      hello: { limits: { pageItems: LIST_PAGE_CLAMP } },
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages,
      },
    })

    // (a) TRUNCATED: `limit: 20` cuts after 16 + 4, and the cursor the walk
    // holds is the peer's offset for that second page — 16 + 4 = 20 (`pageOf`
    // returns `start + limit`, and the walk asks for the remaining 4). It is
    // reported, so both dropping the projection and projecting a different
    // value are red.
    const truncated = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1', limit: 20 })) as {
      messages: Array<{ messageId: string }>
      truncated: boolean
      truncationReason?: string
      messagesResumeCursor?: string
    }
    expect(truncated.truncated).toBe(true)
    expect(truncated.truncationReason).toBe('limit')
    expect(truncated.messages).toHaveLength(20)
    // The walk really paged: 16 then the remaining 4.
    const messageCalls = rig.fake.readCallsFor('agent.messages.list')
    expect(messageCalls).toHaveLength(2)
    expect(messageCalls[0]!['limit']).toBe(LIST_PAGE_CLAMP)
    expect(messageCalls[0]!['cursor']).toBeUndefined()
    expect(messageCalls[1]!['cursor']).toBe(String(LIST_PAGE_CLAMP))
    expect(messageCalls[1]!['limit']).toBe(4)
    // ISSUE #26 changed the SHAPE of the stop point: it is a resume INPUT now,
    // so it is self-describing — `cursor:<peer position>`, never the peer's raw
    // position (which no tool accepts, and which the desktop would silently
    // treat as "the newest page" if forwarded).
    expect(truncated.messagesResumeCursor).toBe('cursor:20')
    // The 20 returned are m-0..m-19: it is a stop point, and everything older
    // is simply not here — which is what "raise `limit`" answers.
    expect(truncated.messages[19]!.messageId).toBe('m-19')
    expect(truncated.messages.map((message) => message.messageId)).not.toContain('m-20')

    // (b) COMPLETE: `limit: 47` is exactly the peer's data, so the walk ends on
    // a page whose `nextCursor` is null — pages 16 + 16 + 15 — and the aggregate
    // answers complete. Nothing is unread, so there is no stop point to mark and
    // the field must be ABSENT (not an `undefined`-valued key).
    const complete = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1', limit: 47 })) as {
      messages: Array<{ messageId: string }>
      truncated: boolean
    }
    expect(complete.truncated).toBe(false)
    expect(complete.messages).toHaveLength(47)
    expect(complete.messages[46]!.messageId).toBe('m-46')
    const completeCalls = rig.fake.readCallsFor('agent.messages.list').slice(2)
    expect(completeCalls.map((call) => call['limit'])).toEqual([LIST_PAGE_CLAMP, LIST_PAGE_CLAMP, 15])
    expect(completeCalls[2]!['cursor']).toBe(String(LIST_PAGE_CLAMP * 2))
    // Both forms: `toHaveProperty` also fails for an explicitly-`undefined`
    // value, and the explicit key check names the field if either ever leaks.
    expect(complete).not.toHaveProperty('messagesResumeCursor')
    expect(Object.hasOwn(complete, 'messagesResumeCursor')).toBe(false)

  })

  it('④d3 BOTH triggers on one message: the circuit-broken walk and an unreadable part coexist', async () => {
    // The two incompleteness triggers are independent, and one message can
    // carry both: its parts walk circuit-breaks (short list) AND one of the
    // retained parts failed its content read. An implementation that suppresses
    // `unavailableParts` (or `incomplete`) when `partsTruncated` is present
    // would leave every existing case green — this is the combination that
    // distinguishes it.
    const big = 'G'.repeat(30 * 1024)
    const parts = Array.from({ length: 30 }, (_unused, index) =>
      index === 3 ? { kind: 'text' as const, text: big, external: true } : { kind: 'text' as const, text: `part-${index}` },
    )
    const rig = await makeRig(
      {
        agent: {
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
          ],
          messages: [{ messageId: 'm-1', revision: '1001', role: 'user', status: 'success', parts }],
          maxPageSize: 20,
        },
      },
      { engine: { partsSafetyBound: 25 } },
    )
    // The ref part (index 3, inside the retained 25) fails its content read.
    rig.fake.setReadFailure('agent.content.read', { reason: 'NOT_FOUND', message: 'Content not found' })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        parts: Array<{ content: string; unavailable?: string }>
        partsTruncated?: string
        incomplete?: true
        unavailableParts?: number
      }>
    }

    const message = result.messages[0]!
    expect(message.partsTruncated).toBe('safety-bound')
    expect(message.parts).toHaveLength(25)
    expect(message.parts[3]!.unavailable).toBe('NOT_FOUND')
    // BOTH verdicts stand together: the walk's short list and the content's
    // unreadable part are different losses, and neither absorbs the other.
    expect(message.incomplete).toBe(true)
    expect(message.unavailableParts).toBe(1)
  })

  it('④e a {ref} whose content walk cannot reach eof fails rather than returning a partial value', async () => {
    // A ref that under-declares its byteLength derives too small a slice budget,
    // so the walk cannot reach `eof`. A partial (unverifiable) content must be a
    // hard failure, never a silently short aggregation.
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'D'.repeat(30 * 1024), external: true }],
          },
        ],
      },
    })
    // Shrink the declared length so one slice can never cover the content.
    rig.fake.understateContentLength('m-1:0', '1001', 1)

    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /did not reach eof|partial content/i,
    )
  })

  it(
    '④f cherry_read reads MORE than a page-cap\'s worth of parts (>1000) without truncating',
    async () => {
      // DISCRIMINATOR for the parts bound: 1001 parts exceeds any plausible
      // single-page or tool-limit constant, so a walk still bounded by one stops
      // short and says so. Parts are tiny; the byte-safe page clamp (3/page)
      // makes this a 334-page walk, so the test takes a few seconds.
      const PARTS = 1001
      const parts = Array.from({ length: PARTS }, (_unused, index) => ({
        kind: 'text' as const,
        text: `p${index}`,
      }))
      const rig = await makeRig({
        agent: {
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
          ],
          messages: [{ messageId: 'm-1', revision: '1001', role: 'user', status: 'success', parts }],
          maxPageSize: 100,
        },
      })

      const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
        messages: Array<{ parts: Array<{ content: string }>; partsTruncated?: string }>
      }

      // All 1001 arrive, the last one included, and nothing claims truncation.
      expect(result.messages[0]!.parts).toHaveLength(PARTS)
      expect(result.messages[0]!.parts[PARTS - 1]!.content).toBe(`p${PARTS - 1}`)
      expect(result.messages[0]!.partsTruncated).toBeUndefined()

      // 334 pages of 3 (the last holds the two leftover parts).
      const calls = rig.fake.readCallsFor('agent.parts.list')
      expect(calls).toHaveLength(334)
      expect(calls[333]!['cursor']).toBe('999')
      for (const call of calls) {
        expect(call['limit'] as number).toBeLessThanOrEqual(PARTS_LIST_PAGE_CLAMP)
      }
    },
    30_000,
  )

  it('④g an empty page with a dangling nextCursor is a peer fault, refused instead of spun on', async () => {
    // A walk bounded only by item count can never finish here: the item count
    // never grows. The read must FAIL rather than spin or return an empty
    // snapshot as though it were complete. The knob answers the SAME cursor
    // ('0') every time, so the refusal now comes from the cursor-advance guard:
    // the FIRST empty page is tolerated (issue #11 — the desktop's legal
    // pin→entity transition), and the empty-RUN bound is pinned separately in
    // `toolsListWalkCompat.test.ts`.
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [{ messageId: 'm-1', revision: '1001', role: 'user', status: 'success', parts: [] }],
        emptyPagesWithDanglingCursor: '0',
      },
    })

    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /empty page|no progress|did not advance/i,
    )
    // It gave up quickly instead of hammering the peer.
    expect(rig.fake.readCallsFor('agent.parts.list').length).toBeLessThan(5)
  })

  it('④h a cursor that never advances is a peer fault, refused instead of spun on', async () => {
    // The same no-progress class reached through NON-EMPTY pages: every page
    // carries real items but always advertises the same stuck cursor, so an
    // item ceiling is again never reached. This is the fault the empty-page
    // guard does NOT cover, so it pins the cursor-advance guard on its own.
    const parts = Array.from({ length: 10 }, (_unused, index) => ({
      kind: 'text' as const,
      text: `stuck-${index}`,
    }))
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [{ messageId: 'm-1', revision: '1001', role: 'user', status: 'success', parts }],
        maxPageSize: 5,
        stuckCursor: '5',
      },
    })

    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /did not advance its cursor/i,
    )
    // It stopped as soon as the cursor repeated rather than looping.
    expect(rig.fake.readCallsFor('agent.parts.list').length).toBeLessThan(5)
  })

  it('④b cherry_read verifies the sha256 of an aggregated {ref} and refuses tampered bytes', async () => {
    const big = 'C'.repeat(30 * 1024)
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Hello',
            historyRevision: '1000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: big, external: true }],
          },
        ],
      },
    })

    // The honest read returns the exact bytes the ref's digest covers.
    const honest = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ content: string }> }>
    }
    expect(honest.messages[0]!.parts[0]!.content).toBe(big)

    // Tamper with the served bytes: the digest no longer matches, so the
    // aggregation must fail rather than hand back unverified text.
    rig.fake.tamperContent('m-1:0', '1001')
    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /sha256|digest|integrity/i,
    )
  })

  it('④i ONE unreadable {ref} degrades to a marked part instead of failing the whole read', async () => {
    // A snapshot is a page of history, not a single object: one part the peer
    // refuses to serve (an expired content pin, a transient fault) must not
    // cost the caller every OTHER message in the same read. The part stays in
    // the result, marked unavailable, so the loss is visible rather than
    // silent — and the message it belongs to survives.
    const big = 'D'.repeat(30 * 1024)
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'inline before' }, { kind: 'text', text: big, external: true }],
          },
          {
            messageId: 'm-2',
            revision: '1002',
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: 'later message survives' }],
          },
        ],
      },
    })

    // The FIRST content.read is the only one that fails (one-shot injection):
    // exactly one part's walk breaks.
    rig.fake.setReadFailure('agent.content.read', { reason: 'NOT_FOUND', message: 'Content not found' })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        messageId: string
        parts: Array<{ partId: string; content: string; unavailable?: string }>
        incomplete?: true
        unavailableParts?: number
      }>
    }

    // BOTH messages are present — the read did not fail wholesale.
    expect(result.messages.map((message) => message.messageId)).toEqual(['m-1', 'm-2'])
    // The healthy inline part and the OTHER message are untouched.
    expect(result.messages[0]!.parts[0]!.content).toBe('inline before')
    expect(result.messages[1]!.parts[0]!.content).toBe('later message survives')
    // The unreadable part is still listed, with its content withheld and the
    // reason surfaced.
    const broken = result.messages[0]!.parts[1]!
    expect(broken.partId).toBe('m-1:1')
    expect(broken.content).toBe('')
    expect(broken.unavailable).toMatch(/NOT_FOUND|Content not found/i)
    // ...and the message is COMPLETE as a part list: the failure was the
    // CONTENT, not a truncated walk, so it must not claim truncation.
    expect(result.messages[0]).not.toHaveProperty('partsTruncated')
    // But its CONTENT is incomplete, and the message has to say so: the failed
    // part alone is not enough, because a caller reading the message (or a
    // terminal aggregate's top-level verdict) sees a message that otherwise
    // looks whole, with an empty `content` it could read as "there was no
    // text". Issue #14: a field caller concluded a run was interrupted because
    // of exactly that shape.
    expect(result.messages[0]!.incomplete).toBe(true)
    expect(result.messages[0]!.unavailableParts).toBe(1)
    // The OTHER message lost nothing, so it must carry NEITHER field — the
    // flag is per message, not a page-level weather report.
    expect(result.messages[1]).not.toHaveProperty('incomplete')
    expect(result.messages[1]).not.toHaveProperty('unavailableParts')
  })

  it('④i-2 the SAME message-level flag rides the terminal aggregate: `cherry_send` marks the unreadable-ref message', async () => {
    // The terminal/timeout/idle aggregates share `#projectMessage` with
    // `cherry_read`, so a message that is content-incomplete must be flagged on
    // THAT face too — the field report that produced issue #14 came from a
    // `cherry_send` answer, where the only content signal was an empty part.
    const big = 'G'.repeat(30 * 1024)
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: 'the conclusion is in the ref' }, { kind: 'text', text: big, external: true }],
          },
          {
            messageId: 'm-2',
            revision: '1002',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'a healthy older message' }],
          },
        ],
      },
    })

    // One-shot: the FIRST content.read fails, which is `m-1`'s ref part.
    rig.fake.setReadFailure('agent.content.read', { reason: 'NOT_FOUND', message: 'Content not found' })

    const idle = (await rig.call('cherry_wait', { device: 'dev-A', sessionId: 's-1' })) as {
      status: string
      messages: Array<{
        messageId: string
        parts: Array<{ content: string; unavailable?: string }>
        incomplete?: true
        unavailableParts?: number
      }>
      messagesTruncated?: boolean
    }

    expect(idle.status).toBe('idle')
    expect(idle.messages.map((message) => message.messageId)).toEqual(['m-1', 'm-2'])
    // The damaged message names its damage at the MESSAGE level...
    expect(idle.messages[0]!.incomplete).toBe(true)
    expect(idle.messages[0]!.unavailableParts).toBe(1)
    // ...while the part-level reason is still where it always was.
    expect(idle.messages[0]!.parts[1]!.unavailable).toMatch(/NOT_FOUND|Content not found/i)
    // The walk itself was complete: this is a CONTENT verdict, not a walk one.
    expect(idle.messagesTruncated).toBeUndefined()
    // The healthy message carries neither field.
    expect(idle.messages[1]).not.toHaveProperty('incomplete')
    expect(idle.messages[1]).not.toHaveProperty('unavailableParts')
  })

  it('④j an INTEGRITY failure still fails the whole read: unverifiable bytes are never handed back', async () => {
    // The boundary of ④i. A read the peer ANSWERED but whose digest does not
    // match is a different class: the bytes on hand are provably not the ones
    // the ref describes, so degrading would be reporting corrupt content as a
    // partial success. That case must keep failing loudly.
    const big = 'E'.repeat(30 * 1024)
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: big, external: true }],
          },
        ],
      },
    })

    // The honest read FIRST, so the content pin exists to be tampered with (and
    // so the failure below is provably caused by the tampering).
    const honest = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ content: string; unavailable?: string }> }>
    }
    expect(honest.messages[0]!.parts[0]!.content).toBe(big)
    expect(honest.messages[0]!.parts[0]!.unavailable).toBeUndefined()

    rig.fake.tamperContent('m-1:0', '1001')
    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /sha256|digest|integrity/i,
    )
  })

  it('④k a `file` part is reported as METADATA and never fetched (the 2.1.5+ attachment projection)', async () => {
    // Cherry 2.1.5 started projecting an uploaded attachment as
    // `{kind: 'file', name, ref}` — the ref at the TOP level, no `content` —
    // and made those bytes servable through `agent.content.read` (the file
    // module's revision-bound reference). They are FILE bytes: a read here is a
    // TEXT channel into a model's context, so the part must cost no content
    // round trip at all, not merely decode badly.
    const fileBytes = '\u0000\u0001binary-ish payload'
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Attachments',
            historyRevision: '1000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [
              { kind: 'text', text: 'look at this' },
              { kind: 'file', text: fileBytes, name: 'photo.png', mediaType: 'image/png' },
            ],
          },
        ],
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        parts: Array<{ kind: string; content: string; name?: string; mediaType?: string; byteLength?: string }>
      }>
    }
    const parts = result.messages[0]!.parts
    expect(parts[1]).toMatchObject({
      kind: 'file',
      content: '',
      name: 'photo.png',
      mediaType: 'image/png',
      byteLength: String(Buffer.byteLength(fileBytes)),
    })
    // No `unavailable`: nothing FAILED here — the bytes were deliberately not
    // requested, which is a different statement from "the peer would not serve
    // them", and conflating the two would send a caller hunting a fault.
    expect(parts[1]).not.toHaveProperty('unavailable')
    // THE DISCRIMINATOR. The peer really could serve these bytes (same
    // mechanism as any `{ref}`, verified below), so a regression that resolved
    // the file ref as text would succeed on the wire and fail only HERE.
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
    expect(parts[0]!.content).toBe('look at this')
  })

  it('④l a legacy `data`-kind attachment lifts its metadata out of the JSON text, so a desktop upgrade never anonymizes an attachment', async () => {
    // THE LIVE SHAPE (wire dump, 2026-10-22): the desktop projects a legacy
    // attachment as `{kind: 'data', name: 'file', content: {text: '<JSON>'}}`.
    // The metadata is SERIALIZED AS JSON in `content.text` — the old fixture's
    // `content: {mediaType, filename}` object is schema-ILLEGAL under the
    // pinned protocol (`content` is a strict `{text}` | `{ref}` union), so it
    // pinned a shape no peer can produce and the lift never ran on the real
    // one: an image upload reached the model as a JSON blob.
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Attachments',
            historyRevision: '1000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [
              { kind: 'data', text: '', filename: 'report.pdf', mediaType: 'application/pdf' },
              { kind: 'data', text: '', mediaType: 'image/jpeg' }, // filename: null — the peer's explicit "no name"
            ],
          },
        ],
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ kind: string; content: string; name?: string; mediaType?: string }> }>
    }
    const parts = result.messages[0]!.parts
    expect(parts[0]).toMatchObject({ kind: 'data', content: '', name: 'report.pdf', mediaType: 'application/pdf' })
    // A null filename stays ABSENT rather than becoming the string "null", and
    // a media type the peer did not state stays absent too.
    expect(parts[1]!).toMatchObject({ kind: 'data', content: '', mediaType: 'image/jpeg' })
    expect(parts[1]!).not.toHaveProperty('name')
    // The lift is structural on BOTH sides: no `byteLength` (this shape carries
    // none), and no content read (nothing here is a `{ref}`).
    expect(parts[0]!).not.toHaveProperty('byteLength')
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  })

  it('④m a legacy `data` attachment carrying keys we do NOT project keeps its raw text, so nothing is silently dropped', async () => {
    // THE CONTENT RULE: `content` is emptied only when EVERY key of the parsed
    // record is one we lift (`mediaType`, `filename`). A record with an extra
    // key still lifts the two fields AND keeps its text — the lossless half.
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Attachments',
            historyRevision: '1000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [
              {
                kind: 'data',
                text: '',
                // The extra key rides IN the metadata record, so the fixture's
                // data arm emits it verbatim inside `content.text`.
                dataRecord: { mediaType: 'image/png', filename: 'i', size: 123 },
              },
            ],
          },
        ],
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ kind: string; content: string; name?: string; mediaType?: string }> }>
    }
    const parts = result.messages[0]!.parts
    expect(parts[0]!).toMatchObject({
      kind: 'data',
      name: 'i',
      mediaType: 'image/png',
      content: '{"mediaType":"image/png","filename":"i","size":123}',
    })
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  })

  it('④o an EXTERNALIZED legacy attachment lifts its metadata through exactly ONE content read, and the record outranks the ref envelope', async () => {
    // THE LIFT ARM THE {ref} PATH HIDES. A legacy attachment's metadata is JSON
    // text; once that record is above the peer's 4,096-character
    // INLINE_TEXT_LIMIT the peer serves it as `{text: {ref}}`, and the lift must
    // run on the RESOLVED text — the same text, one content walk later. The
    // fixture is driven past the limit with a long EXTRA key (not a long
    // filename), so the content rule also keeps the raw text: that makes "the
    // fields were lifted" and "the text was not dropped" two separate
    // assertions.
    //
    // WHY THE SLICE IS SMALLER HERE. The loopback peer's frames are capped at
    // 32 KiB, so at the production 24 KiB slice no honest ref fits in two
    // slices, and a walk's SECOND slice is unreachable through the fake. The
    // wrong digest this test exists for was advertised by the ref and repeated
    // on EVERY slice, so it surfaced on the first one — but the fix must hold
    // for the whole walk, and only a readable slice size can prove that the
    // ref's digest describes all of what is served.
    //
    // SECOND INVARIANT, in the same read: the parsed metadata is AUTHORITATIVE
    // in this corner. A `data` part's `{ref}` is the peer's serialization
    // ENVELOPE — its `mediaType` is the literal `'text/plain'` the envelope is
    // labelled with, its `byteLength` the metadata's byte count — so letting
    // either report would hand the caller `text/plain` as an image's media type
    // and a byte count that is the JSON record's, not the file's.
    const extraValue = 'x'.repeat(4_200)
    const record = { mediaType: 'image/png', filename: 'holiday.png', provenance: extraValue }
    const recordText = JSON.stringify(record)
    expect(recordText.length).toBeGreaterThan(4096)
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Attachments',
            historyRevision: '1000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'data', text: '', dataRecord: record }],
          },
        ],
      },
    }, { engine: { contentReadSliceBytes: TEST_SLICE_BYTES } })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        parts: Array<{
          kind: string
          content: string
          name?: string
          mediaType?: string
          byteLength?: string
          unavailable?: string
        }>
      }>
    }
    const part = result.messages[0]!.parts[0]!
    // No `unavailable`: nothing failed. A wrong digest on the ref fails the
    // WHOLE read with an integrity error before this line is ever reached, which
    // is exactly what makes this test the pin for the fixture's declaration.
    expect(part).not.toHaveProperty('unavailable')
    expect(part.kind).toBe('data')
    // Fields lifted FROM THE RESOLVED RECORD.
    expect(part.name).toBe('holiday.png')
    // THE RECORD'S media type, never the envelope's `text/plain`...
    expect(part.mediaType).toBe('image/png')
    expect(part.mediaType).not.toBe('text/plain')
    // ...and no `byteLength`: this face carries none (a ref's is the metadata
    // record's own size, which is not the attachment's).
    expect(part).not.toHaveProperty('byteLength')
    // THE CONTENT RULE: an extra key means the raw text survives, losslessly.
    expect(part.content).toBe(recordText)
    // ONE content WALK, and it was the whole of it: every slice of the metadata
    // was fetched exactly once (contentId `m-1:0`, offsets 0, step, 2·step, …),
    // the walk reached `eof` on the last one, and nothing was resolved twice.
    const contentCalls = rig.fake.readCallsFor('agent.content.read')
    expect(rig.fake.methodCount('agent.content.read')).toBe(contentCalls.length)
    const expectedSlices = Math.ceil(Buffer.byteLength(recordText) / TEST_SLICE_BYTES)
    expect(expectedSlices).toBeGreaterThan(1)
    expect(contentCalls).toHaveLength(expectedSlices)
    expect(contentCalls.map((call) => call['contentId'])).toEqual(contentCalls.map(() => 'm-1:0'))
    expect(contentCalls.map((call) => call['offset'])).toEqual(
      Array.from({ length: expectedSlices }, (_unused, index) => String(index * TEST_SLICE_BYTES)),
    )
  })

  it('④n each discriminator guard has a case of its own: the name label, the JSON parse, `isRecord`, and the projected-key test', async () => {
    // The lift runs on EVERY `data` part of EVERY read, so its guards sit in
    // front of the whole snapshot: the NAME label (`file`), the JSON PARSE,
    // `isRecord` (the parse must yield an OBJECT), and — for a file-named
    // record — at least one projected key (`mediaType`/`filename`) as a
    // string.
    //
    // Each case is built so the guards it is NOT about are already satisfied by
    // it: the name-gate case lifts into REAL fields once the gate is gone, the
    // non-record cases make the `Object.keys`/index path throw once `isRecord`
    // is gone, and the neither-key cases empty a text the content rule would
    // otherwise keep (each mutation was run; see the assertions below). The
    // first version of this test put the non-record and neither-key cases under
    // the ATTACHMENT name, where the guards masked each other: `null` leaves at
    // `isRecord` before the key test can run, so deleting either guard changed
    // nothing and not one case could see it.
    const parts: FakePartRecord[] = [
      // 1. THE NAME GATE — a liftable record under a task event's label. Task
      // events (`data-compaction-anchor` on the wire) carry JSON text too, so
      // "the text parses" is not a signal: lifting on it would turn every task
      // event into an attachment.
      {
        kind: 'data',
        text: '',
        name: 'data-compaction-anchor',
        dataRecord: { mediaType: 'application/pdf', filename: 'report.pdf' },
      },
      // 2. THE PARSE, under the attachment name: not JSON, so no lift — pass
      // through unchanged, never throw.
      { kind: 'data', name: 'file', text: 'not json at all' },
      // 3. `isRecord`, under the attachment name: text that parses to a
      // NON-record. `null` and `[]` carry no media type and no filename, so
      // this ALSO satisfies the projected-key guard — which is why these two
      // must NOT live under the task-event label, as they did before.
      { kind: 'data', name: 'file', text: 'null' },
      { kind: 'data', name: 'file', text: '[]' },
      // 4. THE PROJECTED-KEY GUARD, without the name gate in the way: a
      // task-event-labelled `{filename:null}`. Every key is one we lift, so
      // the content rule alone would empty it; with nothing to lift it
      // describes no attachment, and emptying it would leave a part that says
      // nothing at all.
      { kind: 'data', text: '', name: 'data-compaction-anchor', dataRecord: { filename: null } },
      // 5. The same guard with no projected key at all, under the attachment
      // name — an unknown record. Removing only this guard keeps the text
      // here (the content rule sees a key it does not project), so this case
      // stands for the CONTENT half; ④n-2 pins the lift half.
      { kind: 'data', text: '', name: 'file', dataRecord: { step: 'started' } },
    ]
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Task events',
            historyRevision: '1000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts,
          },
        ],
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ kind: string; content: string; name?: string; mediaType?: string }> }>
    }
    const served = result.messages[0]!.parts
    // EVERY part is UNCHANGED: the wire text passes through and no field is
    // lifted. `toEqual` on the part object compares its OWN keys, so a lift of
    // any field fails here — which is why the `name` label each part arrives
    // with is asserted separately below (the projection does not echo it).
    expect(served).toEqual(
      [
        '{"mediaType":"application/pdf","filename":"report.pdf"}',
        'not json at all',
        'null',
        '[]',
        '{"filename":null}',
        '{"step":"started"}',
      ].map((content, index) => ({
        partId: `m-1:${index}`,
        kind: 'data',
        revision: '1001',
        content,
      })),
    )
    // THE LABEL SURVIVED THE PEER: a data part's `name` is a data KIND label,
    // not attachment metadata, so it never travels in a projected part. What
    // the wire served still carries each case's label — that is what makes the
    // name-gate cases mean anything (see the fixture table above).
    expect(parts.map((part) => part.name)).toEqual([
      'data-compaction-anchor',
      'file',
      'file',
      'file',
      'data-compaction-anchor',
      'file',
    ])
    // Nothing here is a `{ref}`, so an empty part would also mean an unrequested
    // content read — never the way to "empty" a record.
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  }, 60_000)

  it('④n-2 a file-named `data` part whose record projects NOTHING is not lifted at all: the neither-key guard is the one that keeps its text', async () => {
    // WHY THIS IS A SEPARATE CASE. Removing the projected-key guard does not
    // empty a `{step:'started'}` record — the content rule sees a key it does
    // not project and keeps the text — so ④n cannot turn red on that removal
    // through `content` alone. It DOES change which records are treated as an
    // attachment record at all, and the observable that separates the two
    // verdicts is a record whose keys are all ones we LIFT but whose values
    // are unusable: without the guard the content rule finds every key
    // projected and empties the text. The live peer always serializes string
    // values, so the record is injected verbatim through the peer's OWN parts
    // page — the same wire shape, one wrong type.
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Task events',
            historyRevision: '1000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'data', name: 'file', text: '' }],
          },
        ],
      },
    })
    // Serve the record VERBATIM on the parts face: `mediaType` is the number
    // 123, so the projected-key guard has nothing to lift while `isRecord` and
    // the name gate are both satisfied.
    const recordText = '{"mediaType":123}'
    rig.fake.scriptListPages('agent.parts.list', [
      {
        items: [{ partId: 'm-1:0', revision: '1001', kind: 'data', name: 'file', content: { text: recordText } }],
        nextCursor: null,
      },
    ])

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ kind: string; content: string; name?: string; mediaType?: string }> }>
    }
    // UNCHANGED, whole: the text passes through and no field is reported —
    // the part was not recognised as an attachment at all.
    expect(result.messages[0]!.parts[0]).toEqual({
      partId: 'm-1:0',
      kind: 'data',
      revision: '1001',
      content: recordText,
    })
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  }, 60_000)

  it('⑤ cherry_read and cherry_events ensure the session subscription on first use and ack after delivery', async () => {
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Hello',
            historyRevision: '1000',
          },
        ],
        messages: [],
      },
    })

    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    // First use of the session established a subscription (spec §3.5).
    expect(rig.fake.subscribeCalls.map((call) => call.sessionId)).toEqual(['s-1'])

    // A second call in the SAME session reuses the live subscription rather
    // than re-subscribing (same LRU pool).
    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    expect(rig.fake.subscribeCalls).toHaveLength(1)

    // Events: delivered from the cache, then acked with the ADVANCED cursor.
    // The subscription is active by now (`active` only after activate/install),
    // so the pushed event reaches the peer's pump.
    await waitFor(() => rig.fake.subscriptions.some((entry) => entry.sessionId === 's-1'))
    rig.fake.pushEvent('s-1', { kind: 'execution.updated', payload: { executionId: 'e1' } })
    await sleep(20)

    const events = (await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })) as {
      events: Array<{ kind: string }>
      nextCursor: { seq: string }
    }
    expect(events.events.map((event) => event.kind)).toEqual(['execution.updated'])
    expect(events.nextCursor.seq).toBe('1')

    await waitFor(() => rig.fake.ackCalls.length === 1, 3_000, 'the ack')
    expect(rig.fake.ackCalls[0]!.cursor.seq).toBe('1')
    expect(rig.fake.ackCalls[0]!.subscriptionId).toBe(rig.fake.subscribeCalls[0]!.subscriptionId)
  })

  it('⑤b cherry_events serves the BASELINE and still answers the structured verdict below it', async () => {
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [],
      },
    })
    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    await waitFor(() => rig.fake.subscriptions.some((entry) => entry.sessionId === 's-1'))
    rig.fake.pushEvent('s-1', { kind: 'execution.updated', payload: { executionId: 'e1' } })
    await sleep(20)

    // The window start is the checkpoint cursor (seq 0). Issue #2 reversed the
    // verdict AT it: nothing was dropped, and it is the cursor the other tools
    // hand out, so it is SERVABLE and delivers the event newer than it. Before
    // the fix this call answered `cursor-out-of-window`, which is what made a
    // caller unable to follow the cursor it had just been given.
    const atBaseline = (await rig.call('cherry_events', {
      device: 'dev-A',
      sessionId: 's-1',
      cursor: { sessionId: 's-1', streamEpoch: 'epoch-1', seq: '0' },
    })) as { events?: Array<{ kind: string }>; nextCursor?: { seq: string }; error?: string }
    expect(atBaseline.error).toBeUndefined()
    expect(atBaseline.events?.map((event) => event.kind)).toEqual(['execution.updated'])
    expect(atBaseline.nextCursor?.seq).toBe('1')

    // STRICTLY BELOW the window start the structured verdict still stands, and
    // it still reports the boundary as the earliest resumable position.
    const below = (await rig.call('cherry_events', {
      device: 'dev-A',
      sessionId: 's-1',
      cursor: { sessionId: 's-1', streamEpoch: 'epoch-1', seq: '-1' },
    })) as { error: string; windowStart?: { seq: string } }
    expect(below.error).toBe('cursor-out-of-window')
    expect(below.windowStart?.seq).toBe('0')
  })

  it('⑥ device resolution: an ambiguous display name returns structured candidates, not an error', async () => {
    const rig = await makeRig(
      {},
      { extraDevices: [{ deviceId: 'dev-A2', displayName: 'Desk Alpha Two' }] },
    )

    const result = (await rig.call('cherry_devices', { device: 'Desk' })) as {
      error?: string
      candidates?: string[]
    }
    expect(result.error).toBe('ambiguous-device')
    expect(result.candidates).toEqual(['Desk Alpha', 'Desk Alpha Two'])
    // No RPC was attempted for an unresolved device.
    expect(rig.fake.readCalls).toHaveLength(0)

    // The same verdict is IN BAND for every read tool (ruling ⑤): the caller
    // gets candidates rather than an opaque throw it cannot act on.
    for (const name of ['cherry_agents', 'cherry_sessions', 'cherry_workspaces', 'cherry_read', 'cherry_events']) {
      const args: Record<string, unknown> = { device: 'Desk' }
      if (name === 'cherry_workspaces') args['agentId'] = 'agent-1'
      if (name === 'cherry_read' || name === 'cherry_events') args['sessionId'] = 's-1'
      const verdict = (await rig.call(name, args)) as { error?: string; candidates?: string[] }
      expect(verdict.error, name).toBe('ambiguous-device')
      expect(verdict.candidates, name).toEqual(['Desk Alpha', 'Desk Alpha Two'])
    }
  })

  it('⑥c device resolution: a deviceId prefix resolves on every face, read tools included (issue #13)', async () => {
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Session One',
            historyRevision: '1',
          },
        ],
        messages: [],
      },
    })
    // The field report: a caller abbreviated the id instead of the name.
    const prefix = rig.store.list()[0]!.deviceId.slice(0, 3)
    expect(prefix).toBe('dev')

    const result = (await rig.call('cherry_devices', { device: prefix })) as {
      devices?: Array<{ deviceId: string }>
    }
    expect(result.devices?.map((entry) => entry.deviceId)).toEqual(['dev-A'])

    // The read face accepts the same abbreviation: it resolves to the live
    // connection instead of failing to find a device.
    const read = (await rig.call('cherry_read', { device: prefix, sessionId: 's-1' })) as Record<string, unknown>
    expect(read['error']).toBeUndefined()
    expect(read['messages']).toEqual([])
  })

  it('⑥f device resolution: two devices sharing a prefix still answer ambiguous-device', async () => {
    const rig = await makeRig(
      {},
      { extraDevices: [{ deviceId: 'dev-A2', displayName: 'Desk Alpha Two' }] },
    )

    // An id prefix counting twice must not COLLAPSE into one candidate: two
    // paired devices still match, so the answer keeps both names.
    const result = (await rig.call('cherry_devices', { device: 'dev-' })) as {
      error?: string
      candidates?: string[]
    }
    expect(result.error).toBe('ambiguous-device')
    expect(result.candidates).toEqual(['Desk Alpha', 'Desk Alpha Two'])
  })

  it('⑥d device resolution: a selector matching nothing answers not-found with the known ids', async () => {
    const rig = await makeRig(
      {},
      { extraDevices: [{ deviceId: 'dev-B2', displayName: 'Desk Beta' }] },
    )

    const result = (await rig.call('cherry_devices', { device: 'no-such-device' })) as Record<string, unknown>
    expect(result).toEqual({
      error: 'not-found',
      device: 'no-such-device',
      known: ['dev-A', 'dev-B2'],
    })
    // NOT the pre-#13 shape: ambiguity with an empty candidate list.
    expect(result['candidates']).toBeUndefined()
    expect(rig.fake.readCalls).toHaveLength(0)
  })

  it('⑥e device resolution: a non-cherry_devices tool given an unmatched selector throws', async () => {
    const rig = await makeRig()

    // A tool that cannot proceed without a device does not answer with a
    // verdict OBJECT — its result is consumed as data, and a not-found object
    // would be mistaken for one. It throws, naming the selector and the ids.
    const thrown = await rig
      .call('cherry_agents', { device: 'no-such-device' })
      .then(() => undefined, (error: unknown) => error)
    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toContain('no-such-device')
    expect((thrown as Error).message).toContain('dev-A')
    expect(rig.fake.readCalls).toHaveLength(0)
  })

  it('⑥b an offline device answers the structured {device, state} error and never dials', async () => {
    const rig = await makeRig({}, { skipConnect: true })
    expect(rig.tool('cherry_agents')).toBeDefined()

    // The §6 verdict rides out as the established structured error; the tool
    // never dials implicitly, so the peer saw no connection attempt.
    const error = await rig.call('cherry_agents', { device: 'dev-A' }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(DeviceUnavailableError)
    expect(error).toMatchObject({ device: 'dev-A', state: 'offline' })
    expect(rig.fake.socketCount).toBe(0)
  })

  // The pool creates a connection on FIRST TOUCH and dials immediately, so a
  // tool called in the same tick always observes `connecting`. That state is a
  // TRANSIENT, not a verdict (issue #99): the call waits for the attempt that is
  // already in flight instead of refusing a connection that is up a moment
  // later. The peer delays every request, so the window is wide enough to hit.
  it('⑥g a device caught MID-DIAL is waited for: the call answers once the attempt settles', async () => {
    const rig = await makeRig({ requestDelayMs: 100 }, { skipConnect: true, deviceSettleWaitMs: 2_000 })
    void rig.connectDevice('dev-A').catch(() => {})
    // `connect()` sets `connecting` before it yields (the dial is its first
    // await), so this call cannot race the transition it is testing.
    expect(await rig.call('cherry_agents', { device: 'dev-A' })).toMatchObject({ items: [] })
  })

  it('⑥h the wait is BOUNDED: an attempt that outlives it still reports `connecting`', async () => {
    // A handshake the peer never finishes before the bound: the tool must not
    // turn the wait into an unbounded park. The injected 100 ms (not the 5 s
    // production default) is what keeps this test fast.
    const rig = await makeRig({ handshakeDelayMs: 5_000 }, { skipConnect: true, deviceSettleWaitMs: 100 })
    void rig.connectDevice('dev-A').catch(() => {})
    const started = Date.now()
    const error = await rig
      .call('cherry_agents', { device: 'dev-A' })
      .then(() => undefined, (thrown: unknown) => thrown)
    expect(error).toBeInstanceOf(DeviceUnavailableError)
    expect(error).toMatchObject({ device: 'dev-A', state: 'connecting' })
    expect(Date.now() - started).toBeLessThan(2_000)
  })

  it('⑥i `cherry_devices` waits out the same window, so the first row is not `connecting`', async () => {
    const rig = await makeRig({ requestDelayMs: 100 }, { skipConnect: true, deviceSettleWaitMs: 2_000 })
    void rig.connectDevice('dev-A').catch(() => {})
    const answer = (await rig.call('cherry_devices', {})) as {
      devices: Array<{ deviceId: string; state: string }>
    }
    expect(answer.devices[0]).toMatchObject({ deviceId: 'dev-A', state: 'connected' })
  })

  it('⑦a a REVISION_EXPIRED on the baseline re-pulls sessions.get → messages.list and retries the whole round once', async () => {
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Hello',
            historyRevision: '1000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'first round' }],
          },
        ],
        // The FIRST messages.list fails with a stale revision; the retry's
        // fresh baseline succeeds.
        failNext: { 'agent.messages.list': { reason: 'REVISION_EXPIRED', message: 'History revision expired' } },
      },
    })

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ content: string }> }>
    }
    expect(result.messages[0]!.parts[0]!.content).toBe('first round')

    // The whole round was retried: sessions.get ran again to re-pull the
    // baseline before the second messages.list.
    const sequence = rig.fake.agentCallSequence.filter(
      (method) => method === 'agent.sessions.get' || method === 'agent.messages.list',
    )
    expect(sequence).toEqual([
      'agent.sessions.get',
      'agent.messages.list',
      'agent.sessions.get',
      'agent.messages.list',
    ])

    // The recovery is observable, not silent.
    expect(consoleWarn.mock.calls.some((call) => String(call[0]).includes('revision expired'))).toBe(true)
  })

  it('⑦b two consecutive REVISION_EXPIRED failures pass the error through unchanged', async () => {
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [],
        failAlways: { 'agent.messages.list': { reason: 'REVISION_EXPIRED', message: 'History revision expired' } },
      },
    })

    const error = await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' }).then(
      () => undefined,
      (thrown: unknown) => thrown,
    )
    expect(error).toBeInstanceOf(Error)
    expect((error as { data?: { reason?: string } }).data?.reason).toBe('REVISION_EXPIRED')

    // EXACTLY one retry — the second failure is surfaced, never retried again.
    const messageCalls = rig.fake.readCallsFor('agent.messages.list')
    expect(messageCalls).toHaveLength(2)
  })

  it('④n a cursor CYCLE (A → B → A) is refused on the second visit, not after the page backstop', async () => {
    // The advance guard only sees a cursor that repeats IMMEDIATELY. A TWO-step
    // cycle advances on every step, so without cycle detection this walk spins
    // to MAX_AGGREGATE_PAGES — ~10,000 RPCs against a peer that will never
    // terminate. A ↔ B is also the case the one-item-per-page shape is for: the
    // item ceiling never engages (well, not before the backstop would).
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [{ messageId: 'm-1', revision: '1001', role: 'user', status: 'success', parts: [] }],
        maxPageSize: 1,
      },
    })
    rig.fake.scriptListPages('agent.parts.list', [
      { items: [{ partId: 'p-0', revision: 'r', kind: 'text', content: { text: 'a' } }], nextCursor: 'A' },
      { items: [{ partId: 'p-1', revision: 'r', kind: 'text', content: { text: 'b' } }], nextCursor: 'B' },
      { items: [{ partId: 'p-2', revision: 'r', kind: 'text', content: { text: 'c' } }], nextCursor: 'A' },
    ])

    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /cycled back to cursor A/i,
    )
    // Three requests: first page, A, B, and the repeat of A is refused off the
    // page that advertised it. A walk without the set runs to the backstop.
    expect(rig.fake.readCallsFor('agent.parts.list')).toHaveLength(3)
  }, 30_000)

  it('④o a {ref} declaring more than 32 MiB is unavailable on THAT part while the rest of the read succeeds', async () => {
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [
              { kind: 'text', text: 'inline survives' },
              { kind: 'text', text: 'Z'.repeat(30 * 1024), external: true },
            ],
          },
          {
            messageId: 'm-2',
            revision: '1002',
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: 'later message survives' }],
          },
        ],
      },
    })
    // The peer's ref claims 4 GiB. Deriving the slice budget from it would mean
    // ~170,000 content round trips for a part this client will never hold.
    rig.fake.understateContentLength('m-1:1', '1001', 4 * 1024 ** 3)

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        messageId: string
        parts: Array<{ partId: string; content: string; unavailable?: string; byteLength?: string }>
      }>
    }

    expect(result.messages.map((message) => message.messageId)).toEqual(['m-1', 'm-2'])
    expect(result.messages[0]!.parts[0]!.content).toBe('inline survives')
    expect(result.messages[1]!.parts[0]!.content).toBe('later message survives')
    const oversized = result.messages[0]!.parts[1]!
    expect(oversized.partId).toBe('m-1:1')
    expect(oversized.content).toBe('')
    expect(oversized.unavailable).toMatch(/33554432|32 ?MiB/i)
    // Not one byte was fetched for it: the cap is a refusal to start, not a
    // budget that runs out mid-walk.
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  }, 30_000)

  it('④p a {ref} declaring MORE than the 32 MiB ceiling is refused before its walk even starts', async () => {
    // The first of the ceiling's two arms, isolated from the second: with a
    // HEAP of parts the slice budget is what ends every walk just shy of 32 MiB,
    // and without the declaration check a part declaring 4 GiB would mean ~170,000
    // content round trips before anything could stop it. Nothing is read here at
    // all — the refusal is a decision, not a budget that runs out.
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [
              { kind: 'text', text: 'inline survives' },
              { kind: 'text', text: 'Y'.repeat(30 * 1024), external: true },
            ],
          },
          {
            messageId: 'm-2',
            revision: '1002',
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: 'later message survives' }],
          },
        ],
      },
    })
    rig.fake.understateContentLength('m-1:1', '1001', 4 * 1024 ** 3)
    // A walk that ignored the declaration would be served real slices, which
    // would fail on their own terms rather than on the ceiling's.
    const sliceBytes = Buffer.alloc(4 * 1024, 0x61).toString('base64')
    rig.fake.scriptContentPieces('m-1:1', '1001', 1, () => sliceBytes, '0'.repeat(64))

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ messageId: string; parts: Array<{ partId: string; content: string; unavailable?: string }> }>
    }

    expect(result.messages[1]!.parts[0]!.content).toBe('later message survives')
    expect(result.messages[0]!.parts[0]!.content).toBe('inline survives')
    const oversized = result.messages[0]!.parts[1]!
    expect(oversized.partId).toBe('m-1:1')
    expect(oversized.content).toBe('')
    expect(oversized.unavailable).toMatch(/33554432|32 ?MiB/i)
    // The refusal cost ZERO round trips: the declaration was enough.
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  }, 30_000)
})

describe('read-only cherry tools: registration framework', () => {
  it('registers exactly the read-only tools this task owns, ahead of the rest of the family', async () => {
    const rig = await makeRig()
    // Task 9 appends six INTERACTIVE tools and Task 10 two MANAGEMENT tools to
    // the same registry, so this task's claim is about the read-only PREFIX it
    // owns — its order and its exact membership — not about being the whole
    // registry. The full family-width assertion belongs to Task 10④.
    expect(rig.ctx.definitions.slice(0, READ_TOOL_NAMES.length).map((definition) => definition.name)).toEqual(
      READ_TOOL_NAMES,
    )
    const trailing = rig.ctx.definitions.slice(READ_TOOL_NAMES.length).map((definition) => definition.name)
    expect(trailing).toEqual([
      'cherry_create',
      'cherry_send',
      'cherry_wait',
      'cherry_interactions',
      'cherry_tasks',
      'cherry_respond',
      'cherry_cancel',
      'cherry_pair',
      'cherry_unpair',
    ])
  })

  it('every registered definition is a well-formed literal-JSON-Schema tool', async () => {
    const rig = await makeRig()
    for (const definition of rig.ctx.definitions) {
      expect(typeof definition.description).toBe('string')
      expect(definition.description.length).toBeGreaterThan(0)
      expect(definition.parameters.type).toBe('object')
      expect(definition.parameters.additionalProperties).toBe(false)
      expect(typeof definition.execute).toBe('function')
      expect(Array.isArray(definition.output.render({}, {}))).toBe(true)
    }
  })
})

describe('issue #17: a slice boundary inside a multi-byte character', () => {
  it('④q decodes the reassembled BYTES, so a split character survives intact', async () => {
    // `agent.content.read` slices at 24 KiB, which lands inside a multi-byte
    // character whenever the content is not pure ASCII. Decoding each slice on
    // its own yields U+FFFD in both halves — and the sha256, computed over the
    // RAW BYTES, still matches, so the integrity check cannot catch it. The
    // text below puts a CJK character exactly across the first boundary.
    const boundary = 24_576
    const text = `${'a'.repeat(boundary - 1)}中文内容测试${'b'.repeat(64)}`
    const rig = await makeRig({
      agent: {
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text }],
          },
        ],
      },
    })

    const snapshot = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ content: string; unavailable?: string }> }>
    }

    const part = snapshot.messages[0]!.parts[0]!
    expect(part.unavailable).toBeUndefined()
    expect(part.content).toBe(text)
    expect(part.content).not.toContain('\uFFFD')
  })
})

describe('issue #17: the CUMULATIVE arm of the externalized-content ceiling', () => {
  it('④r a peer serving MORE than it declared is stopped by bytes read, not slices', async () => {
    // The declared arm refuses up front; the cumulative arm is what bounds a
    // peer that UNDER-declares (declared <= cap) and then serves more. With the
    // real 32 MiB cap every honest walk exhausts the slice budget first, so the
    // cap is injected small here to make the byte check the arm that stops the
    // walk — the configuration where removing it demonstrably returns more than
    // the ceiling in one verified piece.
    const text = 'Z'.repeat(2_048)
    const rig = await makeRig(
      {
        agent: {
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'assistant',
              status: 'success',
              parts: [
                { kind: 'text', text: 'inline survives' },
                { kind: 'text', text, external: true },
              ],
            },
          ],
        },
      },
      { engine: { externalizedByteCap: 1_024 } },
    )
    // Declared == cap, so the declared arm's strict `>` does not fire; the real
    // bytes are 2x the cap and the slice budget (ceil(1024/24576) = 1) still
    // holds one whole slice. Only bytes-read can stop this walk.
    rig.fake.understateContentLength('m-1:1', '1001', 1_024)

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ content: string; unavailable?: string }> }>
    }

    expect(result.messages[0]!.parts[0]!.content).toBe('inline survives')
    const overServed = result.messages[0]!.parts[1]!
    expect(overServed.unavailable).toMatch(/exceeded the 1024-byte limit/)
    expect(overServed.content).toBe('')
  })
})

describe('issue #27: the externalized-content digest has TWO sources and both must agree', () => {
  it('④u a slice digest that DISAGREES with the ref declaration degrades the part, never certifies it', async () => {
    // The ref advertises a digest; so does every slice's `sha256`. The official
    // client checks the SLICE's digest against the ref's on every page, so a
    // peer whose two sources disagree is self-inconsistent and cannot be said
    // to have served the content the ref describes — even when the bytes match
    // the slice's own (lying) digest. Preferring the slice (the old
    // `sha ?? declaredSha`) certified such a peer.
    //
    // This fake serves exactly that peer: the bytes are real and hash to the
    // digest the SLICE reports, while the ref (and the pin) advertise a
    // different digest.
    const text = 'Q'.repeat(2_000)
    const bytes = new TextEncoder().encode(text)
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [
              { kind: 'text', text: 'inline survives' },
              { kind: 'text', text, external: true },
            ],
          },
          {
            messageId: 'm-2',
            revision: '1002',
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: 'later message survives' }],
          },
        ],
      },
    })

    // The slice-level digest is the TRUE digest of the bytes served (so the
    // digest-of-bytes check passes); the ref keeps the pin's own digest, which
    // differs because it is the digest of DIFFERENT bytes.
    const sliceDigest = createHash('sha256').update(bytes).digest('hex')
    const refDigest = createHash('sha256').update('a different content entirely').digest('hex')
    expect(sliceDigest).not.toBe(refDigest)
    rig.fake.scriptContentSlice({
      contentId: 'm-1:1',
      revision: '1001',
      offset: '0',
      dataBase64: Buffer.from(bytes).toString('base64'),
      nextOffset: String(bytes.length),
      eof: true,
      sha256: sliceDigest,
    })
    // The bytes hash to `sliceDigest`, so the ONLY way to reject this peer is
    // to compare the two digest sources — the mutation this test pins.
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(sliceDigest)
    // Keep the pin's advertised digest at what the ref already says: the fake's
    // wire digest for slices is the pin's, so let the pin BE `refDigest`.
    rig.fake.setContentDigest('m-1:1', '1001', refDigest)

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        messageId: string
        parts: Array<{ partId: string; content: string; unavailable?: string }>
        incomplete?: true
        unavailableParts?: number
      }>
    }

    // The rest of the page is untouched: this is a per-part content failure.
    expect(result.messages.map((message) => message.messageId)).toEqual(['m-1', 'm-2'])
    expect(result.messages[0]!.parts[0]!.content).toBe('inline survives')
    expect(result.messages[1]!.parts[0]!.content).toBe('later message survives')
    // The self-inconsistent part is marked unavailable with its content
    // withheld — and the message advertises its lost content.
    const inconsistent = result.messages[0]!.parts[1]!
    expect(inconsistent.partId).toBe('m-1:1')
    expect(inconsistent.content).toBe('')
    expect(inconsistent.unavailable).toMatch(/sha256|digest|integrity/i)
    expect(result.messages[0]!.incomplete).toBe(true)
    expect(result.messages[0]!.unavailableParts).toBe(1)
    // The message's walk was complete: this is a CONTENT verdict.
    expect(result.messages[0]).not.toHaveProperty('partsTruncated')
    // The healthy message carries neither flag.
    expect(result.messages[1]).not.toHaveProperty('incomplete')
    expect(result.messages[1]).not.toHaveProperty('unavailableParts')
  })

  it('④v bytes that match the digest but are NOT legal UTF-8 degrade the part — no U+FFFD is ever returned', async () => {
    // A digest certifies the BYTES, not their legality: a peer can serve bytes
    // whose sha256 is exactly what it promised and which still are not UTF-8.
    // `Buffer.toString('utf8')` silently rewrites those to U+FFFD, so the
    // certified-but-corrupt text would reach the model as substitution
    // characters. The decode is FATAL: an illegal sequence is an integrity
    // failure of this part (degradable, like any other unreadable content).
    const raw = Buffer.concat([
      Buffer.from('valid prefix '),
      Buffer.from([0xff]), // a lone continuation byte: never legal UTF-8
      Buffer.from(' valid suffix'),
    ])
    const trueDigest = createHash('sha256').update(raw).digest('hex')
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [
              { kind: 'text', text: 'inline survives' },
              { kind: 'text', text: 'placeholder', external: true },
            ],
          },
        ],
      },
    })

    // The raw bytes AND the ref's digest both describe the same (illegal)
    // content, so this peer is fully self-consistent: only the DECODE can tell
    // that there is no text here.
    rig.fake.setContentBytes('m-1:1', '1001', raw)
    expect(rig.fake.contentDigestFor('m-1:1', '1001')).toBe(trueDigest)

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        parts: Array<{ partId: string; content: string; unavailable?: string }>
        incomplete?: true
        unavailableParts?: number
      }>
    }

    expect(result.messages[0]!.parts[0]!.content).toBe('inline survives')
    const undecodable = result.messages[0]!.parts[1]!
    expect(undecodable.partId).toBe('m-1:1')
    // The one thing that must NEVER happen: a certified digest must not buy a
    // part its U+FFFD-filled text.
    expect(undecodable.content).toBe('')
    expect(undecodable.unavailable).toMatch(/utf-?8|decode/i)
    expect(JSON.stringify(result)).not.toContain('\uFFFD')
    expect(result.messages[0]!.incomplete).toBe(true)
    expect(result.messages[0]!.unavailableParts).toBe(1)
  })
})

describe('issue #27 follow-up: the agreement check is PER SLICE, not just on the last one', () => {
  it('④w an EARLY slice that echoes a different digest is caught even when the last slice agrees with the ref', async () => {
    // `sha` holds only the LAST slice's report, so checking agreement once at
    // the end lets a peer disagree on every earlier slice and still be
    // certified by its final one. The official client compares
    // `page.sha256 === ref.sha256` on EVERY slice; so does this walk now.
    //
    // The bytes here are honest end to end — their whole-content digest IS the
    // ref's — so the ONLY defect is the first slice's echoed digest.
    const first = 'A'.repeat(24 * 1024)
    const second = 'B'.repeat(512)
    const text = first + second
    const bytes = Buffer.from(text)
    const trueDigest = createHash('sha256').update(bytes).digest('hex')
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [
              { kind: 'text', text: 'inline survives' },
              { kind: 'text', text, external: true },
            ],
          },
        ],
      },
    })
    rig.fake.scriptContentSlice({
      contentId: 'm-1:1',
      revision: '1001',
      offset: '0',
      dataBase64: bytes.subarray(0, 24 * 1024).toString('base64'),
      nextOffset: String(24 * 1024),
      eof: false,
      // The lie: the first slice echoes a digest that is not the ref's.
      sha256: createHash('sha256').update('some other content').digest('hex'),
    })
    rig.fake.scriptContentSlice({
      contentId: 'm-1:1',
      revision: '1001',
      offset: String(24 * 1024),
      dataBase64: bytes.subarray(24 * 1024).toString('base64'),
      nextOffset: String(bytes.length),
      eof: true,
      sha256: trueDigest,
    })
    // ...then fall through to the pin, whose slices echo the TRUE digest (this
    // is asserted after the first read below, once the pin exists).

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        parts: Array<{ partId: string; content: string; unavailable?: string }>
        incomplete?: true
        unavailableParts?: number
      }>
    }

    expect(result.messages[0]!.parts[0]!.content).toBe('inline survives')
    const inconsistent = result.messages[0]!.parts[1]!
    expect(inconsistent.partId).toBe('m-1:1')
    // The honest bytes and the honest final digest must NOT buy this part its
    // text: one dishonest slice is enough to make the walk uncertifiable.
    expect(inconsistent.content).toBe('')
    expect(inconsistent.unavailable).toMatch(/sha256|digest|integrity|disagree/i)
    // The diagnosis names WHERE: slice index and offset.
    expect(inconsistent.unavailable).toMatch(/slice 1\b|offset 0\b/i)
    expect(result.messages[0]!.incomplete).toBe(true)
    expect(result.messages[0]!.unavailableParts).toBe(1)
    // It stopped at the FIRST offending slice: the second was never requested.
    expect(rig.fake.readCallsFor('agent.content.read')).toHaveLength(1)
    // Precondition, checked once the pin has been created by that first
    // listing: the ref (and every honest slice after the scripted pair) carries
    // the TRUE whole-content digest, so the end-of-walk check alone would have
    // passed and only the per-slice check can reject this walk.
    expect(rig.fake.contentDigestFor('m-1:1', '1001')).toBe(trueDigest)
  })

  it('④x a leading BOM is STRIPPED, not returned, and the part stays usable', async () => {
    // A digest certifies bytes; the DECODER decides the text. `TextDecoder`
    // drops a leading U+FEFF by design (the WHATWG encoding rule, and what the
    // official reducer's decode does), where the old `toString('utf8')` kept
    // it. That is an alignment, and this pins it: the BOM must not survive
    // into the model's context as an invisible zero-width character, and it
    // must not be mistaken for content that fails to decode.
    const raw = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('hello, world')])
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'placeholder', external: true }],
          },
        ],
      },
    })
    // The fixture `text` is only long enough to reach the peer's inline limit
    // (forcing the `{ref}` form); the bytes that get SERVED are the BOM ones,
    // pinned after the fixture's own pin so they replace it outright — bytes
    // and digest together, so this peer is self-consistent and only the decode
    // decides the outcome.
    rig.fake.setContentBytes('m-1:0', '1001', raw)
    expect(rig.fake.contentDigestFor('m-1:0', '1001')).toBe(createHash('sha256').update(raw).digest('hex'))

    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{
        parts: Array<{ partId: string; content: string; unavailable?: string }>
        incomplete?: true
        unavailableParts?: number
      }>
    }

    const part = result.messages[0]!.parts[0]!
    expect(part.unavailable).toBeUndefined()
    expect(part.content).toBe('hello, world')
    expect(part.content).not.toContain('\uFEFF')
    expect(result.messages[0]).not.toHaveProperty('incomplete')
    expect(result.messages[0]).not.toHaveProperty('unavailableParts')
  })
})

// ---------------------------------------------------------------------------
// issue #65: the LIST face's stop point is a resume INPUT
// ---------------------------------------------------------------------------

/**
 * A truncated list walk answers a self-describing `resumeCursor`
 * (`list:<opaque>`), and the same tool accepts it back as `cursor` with the
 * SAME filters: the round trip the message face already has. The token is bound
 * to (tool, device, filters), so reuse against a different query is refused
 * LOCALLY — a peer position from another query would silently read the wrong
 * slice, which is the failure mode this binding exists to prevent.
 */
describe('issue #65: list walks are resumable', () => {
  interface ListPage {
    items: Array<Record<string, unknown>>
    truncated?: boolean
    truncationReason?: string
    resumeCursor?: string
    nextCursor?: string
  }

  const sessionsFixture = (count: number): Array<Record<string, unknown>> =>
    Array.from({ length: count }, (_unused, index) => ({
      sessionId: `s-${String(index).padStart(3, '0')}`,
      agentId: 'a1',
      workspaceId: 'w1',
      title: `Session ${index}`,
      historyRevision: '1',
    }))

  const agentsFixture = (count: number): Array<Record<string, unknown>> =>
    Array.from({ length: count }, (_unused, index) => ({ agentId: `a-${index}`, name: `Agent ${index}` }))

  const ids = (page: ListPage, key: string): string[] => page.items.map((item) => String(item[key]))

  it('⑰a cherry_sessions walks a 40-session list to the end in three exact answers', async () => {
    const rig = await makeRig({ agent: { agents: [{ agentId: 'a1', name: 'A' }], sessions: sessionsFixture(40) as never } })

    const first = (await rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: LIST_PAGE_CLAMP })) as ListPage
    expect(first.items).toHaveLength(LIST_PAGE_CLAMP)
    expect(first.truncated).toBe(true)
    expect(first.truncationReason).toBe('limit')
    expect(first.resumeCursor).toMatch(/^list:/)
    expect(first.nextCursor).toBeUndefined()

    const second = (await rig.call('cherry_sessions', {
      device: 'dev-A',
      agentId: 'a1',
      limit: LIST_PAGE_CLAMP,
      cursor: first.resumeCursor,
    })) as ListPage
    expect(second.items).toHaveLength(LIST_PAGE_CLAMP)
    expect(second.truncated).toBe(true)

    const third = (await rig.call('cherry_sessions', {
      device: 'dev-A',
      agentId: 'a1',
      limit: LIST_PAGE_CLAMP,
      cursor: second.resumeCursor,
    })) as ListPage
    expect(third.items).toHaveLength(40 - 2 * LIST_PAGE_CLAMP)
    expect(third.truncated).toBe(false)
    expect(third.resumeCursor).toBeUndefined()

    expect([...ids(first, 'sessionId'), ...ids(second, 'sessionId'), ...ids(third, 'sessionId')]).toEqual(
      sessionsFixture(40).map((session) => session['sessionId']),
    )
  })

  it('⑰b each list tool accepts the token it emitted (agents / workspaces / interactions)', async () => {
    const rig = await makeRig({
      agent: {
        agents: agentsFixture(20) as never,
        workspaces: Array.from({ length: 20 }, (_unused, index) => ({ workspaceId: `w-${index}`, name: `W${index}` })) as never,
        sessions: sessionsFixture(1) as never,
        interactions: Array.from({ length: 5 }, (_unused, index) => ({
          interactionId: `i-${index}`,
          revision: '1',
          executionId: 'e-1',
          toolCallId: `t-${index}`,
          status: 'pending',
          summary: `Summary ${index}`,
        })) as never,
      },
    })

    const roundTrip = async (
      tool: string,
      args: Record<string, unknown>,
      key: string,
    ): Promise<string[]> => {
      const first = (await rig.call(tool, { ...args, limit: 2 })) as ListPage
      expect(first.truncated).toBe(true)
      expect(first.resumeCursor).toMatch(/^list:/)
      const second = (await rig.call(tool, { ...args, limit: 2, cursor: first.resumeCursor })) as ListPage
      expect(second.nextCursor).toBeUndefined()
      return [...ids(first, key), ...ids(second, key)]
    }

    // agents: 20 items, 2 per answer → the first two answers are contiguous
    expect(await roundTrip('cherry_agents', { device: 'dev-A' }, 'agentId')).toEqual(['a-0', 'a-1', 'a-2', 'a-3'])
    // workspaces: the same walk shape, plus the systemWorkspace flag
    const wsFirst = (await rig.call('cherry_workspaces', { device: 'dev-A', agentId: 'a-0', limit: 2 })) as ListPage & {
      systemWorkspace?: boolean
    }
    expect(wsFirst.resumeCursor).toMatch(/^list:/)
    const wsSecond = (await rig.call('cherry_workspaces', {
      device: 'dev-A',
      agentId: 'a-0',
      limit: 2,
      cursor: wsFirst.resumeCursor,
    })) as ListPage & { systemWorkspace?: boolean }
    expect(wsSecond.systemWorkspace).toBe(true)
    expect([...ids(wsFirst, 'workspaceId'), ...ids(wsSecond, 'workspaceId')]).toEqual(['w-0', 'w-1', 'w-2', 'w-3'])
    // interactions: page clamp 2, five pending cards → resume continues them
    expect(await roundTrip('cherry_interactions', { device: 'dev-A', sessionId: 's-000' }, 'interactionId')).toEqual([
      'i-0',
      'i-1',
      'i-2',
      'i-3',
    ])
  })

  it('⑰c a token reused with different filters is refused LOCALLY, before any RPC', async () => {
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'a1', name: 'A' }, { agentId: 'a2', name: 'B' }] as never,
        sessions: sessionsFixture(40) as never,
      },
    })
    const first = (await rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: LIST_PAGE_CLAMP })) as ListPage
    const before = rig.fake.readCallsFor('agent.sessions.list').length

    await expect(
      rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a2', limit: 16, cursor: first.resumeCursor }),
    ).rejects.toThrow(/different filter set/i)
    expect(rig.fake.readCallsFor('agent.sessions.list')).toHaveLength(before)
  })

  it('⑰d a token from another tool, a raw peer position, and an `after:` token are all refused', async () => {
    const rig = await makeRig({ agent: { agents: agentsFixture(20) as never, sessions: sessionsFixture(40) as never } })
    const first = (await rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: LIST_PAGE_CLAMP })) as ListPage

    await expect(
      rig.call('cherry_agents', { device: 'dev-A', limit: 2, cursor: first.resumeCursor }),
    ).rejects.toThrow(/different tool/i)
    // A bare peer position and the message face's anchor form are both refused
    // by the PREFIX: neither can be a token this tool emitted (issue #70 kept
    // the two faces on one prefix so this stays true).
    await expect(rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: 2, cursor: '16' })).rejects.toThrow(
      /must be a `list:` token/i,
    )
    await expect(
      rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: 2, cursor: 'after:msg-1' }),
    ).rejects.toThrow(/must be a `list:` token/i)
  })

  it('⑰e a token issued by one device is refused on another', async () => {
    const rig = await makeRig(
      { agent: { agents: [{ agentId: 'a1', name: 'A' }] as never, sessions: sessionsFixture(40) as never } },
      { extraDevices: [{ deviceId: 'dev-B', displayName: 'Desk Beta' }] },
    )
    const first = (await rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: LIST_PAGE_CLAMP })) as ListPage
    rig.store.upsert({ ...rig.store.list().find((entry) => entry.deviceId === 'dev-A')!, deviceId: 'dev-B', displayName: 'Desk Beta', enabled: true })
    await rig.connectDevice('dev-B')

    await expect(
      rig.call('cherry_sessions', { device: 'dev-B', agentId: 'a1', limit: 2, cursor: first.resumeCursor }),
    ).rejects.toThrow(/different device/i)
  })

  it('⑰f interactions keep the pending filter across answers, and the token covers the raw stream', async () => {
    const interactions = [
      ...Array.from({ length: 4 }, (_unused, index) => ({
        interactionId: `p-${index}`,
        revision: '1',
        executionId: 'e-1',
        toolCallId: `t-${index}`,
        status: 'pending' as const,
        summary: `Pending ${index}`,
      })),
      {
        interactionId: 'done-0',
        revision: '1',
        executionId: 'e-1',
        toolCallId: 't-done',
        status: 'approved' as const,
        summary: 'Approved',
      },
      ...Array.from({ length: 2 }, (_unused, index) => ({
        interactionId: `p-${index + 4}`,
        revision: '1',
        executionId: 'e-1',
        toolCallId: `t-${index + 4}`,
        status: 'pending' as const,
        summary: `Pending ${index + 4}`,
      })),
    ]
    const rig = await makeRig({ agent: { agents: [{ agentId: 'a1', name: 'A' }] as never, sessions: sessionsFixture(1) as never, interactions: interactions as never } })

    const seen: string[] = []
    let cursor: string | undefined
    for (let step = 0; step < 6; step += 1) {
      const page = (await rig.call('cherry_interactions', {
        device: 'dev-A',
        sessionId: 's-000',
        limit: 2,
        ...(cursor === undefined ? {} : { cursor }),
      })) as ListPage
      for (const item of page.items) seen.push(String(item['interactionId']))
      if (page.truncated !== true) break
      expect(page.resumeCursor).toMatch(/^list:/)
      cursor = page.resumeCursor
    }
    expect(seen).toEqual(['p-0', 'p-1', 'p-2', 'p-3', 'p-4', 'p-5'])
  })

  it('⑰h an overshooting page resumes from the position the walk SENT, not the one it advertised', async () => {
    const agents = agentsFixture(12)
    const rig = await makeRig({ agent: { agents: agents as never } })
    rig.fake.scriptListPages('agent.agents.list', [
      // page 1: exactly what was asked for (limit 4), position 4
      { items: agents.slice(0, 4), nextCursor: '4' },
      // page 2: the peer OVERSHOOTS — five items for a limit of four, and it
      // advertises a position (9) past the item (a-8) the walk never collected.
      { items: agents.slice(4, 9), nextCursor: '9' },
      // the replay of page 2 (the same sent position, the same page)
      { items: agents.slice(4, 9), nextCursor: '9' },
      // the continuation past the page, for the answer that takes all five
      { items: agents.slice(9, 12), nextCursor: null },
    ])

    const first = (await rig.call('cherry_agents', { device: 'dev-A', limit: 4 })) as ListPage
    expect(ids(first, 'agentId')).toEqual(['a-0', 'a-1', 'a-2', 'a-3'])
    expect(first.resumeCursor).toMatch(/^list:/)

    // The token names the position the walk SENT for the overshooting page (4),
    // never the advertised 9: a resume from 9 would skip a-8 entirely.
    const second = (await rig.call('cherry_agents', {
      device: 'dev-A',
      limit: 4,
      cursor: first.resumeCursor,
    })) as ListPage
    expect(ids(second, 'agentId')).toEqual(['a-4', 'a-5', 'a-6', 'a-7'])

    // A wider limit consumes the whole overshooting page, so the token advances
    // to the position that page advertised and the rest is reachable.
    const third = (await rig.call('cherry_agents', { device: 'dev-A', limit: 5, cursor: second.resumeCursor })) as ListPage
    expect(ids(third, 'agentId')).toEqual(['a-4', 'a-5', 'a-6', 'a-7', 'a-8'])
    expect(third.truncated).toBe(true)

    const fourth = (await rig.call('cherry_agents', { device: 'dev-A', limit: 4, cursor: third.resumeCursor })) as ListPage
    expect(ids(fourth, 'agentId')).toEqual(['a-9', 'a-10', 'a-11'])
    expect(fourth.truncated).toBe(false)
  })

  it('⑰i a malformed payload is refused, and a first-page overshoot has no token to name', async () => {
    const agents = agentsFixture(12)
    const rig = await makeRig({ agent: { agents: agents as never } })
    await expect(
      rig.call('cherry_agents', { device: 'dev-A', limit: 4, cursor: 'cursor:not-a-payload' }),
    ).rejects.toThrow(/cursor/i)

    // The overshoot lands on the FIRST page, for which no position was ever
    // sent: nothing can be named honestly, so no token is invented and the
    // remedy is a wider `limit` (documented in the description).
    rig.fake.scriptListPages('agent.agents.list', [{ items: agents.slice(0, 5), nextCursor: '5' }])
    const page = (await rig.call('cherry_agents', { device: 'dev-A', limit: 4 })) as ListPage
    expect(page.truncated).toBe(true)
    expect(page.resumeCursor).toBeUndefined()
    expect(page.nextCursor).toBeUndefined()
  })

  it('⑰g the list tools declare the `cursor` input and no result carries a raw `nextCursor`', async () => {
    const rig = await makeRig({ agent: { agents: agentsFixture(3) as never, sessions: sessionsFixture(3) as never } })
    for (const tool of ['cherry_agents', 'cherry_sessions', 'cherry_workspaces', 'cherry_models', 'cherry_interactions']) {
      const parameters = rig.tool(tool).parameters as { properties?: Record<string, unknown> }
      expect(Object.keys(parameters.properties ?? {})).toContain('cursor')
    }
    const page = (await rig.call('cherry_sessions', { device: 'dev-A', limit: 100 })) as ListPage
    expect(page.nextCursor).toBeUndefined()
    expect(Object.keys(page)).not.toContain('nextCursor')
  })
})

/**
 * Issue #70: the LIST token is a compact delimiter form, not a base64 JSON blob,
 * and it carries a checksum over its whole body — INCLUDING the peer position,
 * the one field a structural check cannot validate. The property is closed:
 * EVERY single-character corruption of a token this tool emitted is refused
 * locally, without a dial.
 *
 * Shape: `list:v2:<tool>:<device12>:<filters8>:<checksum8>:<position>` — a
 * one-char tool code, a digest instead of the 36-char deviceId, an 8-hex filter
 * fingerprint, an 8-hex checksum, and the peer position VERBATIM and last. It
 * has to be last: the real desktop's session cursor is
 * `entity:<orderKey>:<uuid>`, i.e. it contains the token's own delimiter, so
 * the split stops at a fixed field count rather than consuming the rest.
 */
describe('issue #70: list resume tokens are compact and integrity-checked', () => {
  interface ListPage {
    items: Array<Record<string, unknown>>
    truncated?: boolean
    truncationReason?: string
    resumeCursor?: string
    nextCursor?: string
  }

  /** The real desktop's session cursor: a section tag, an order key, an id. */
  const KEYSET = 'entity:1757923200000:9c1f0a2e-6b3d-4a71-8f55-2d6e0b1c7a44'

  const sessions = (count: number): Array<Record<string, unknown>> =>
    Array.from({ length: count }, (_unused, index) => ({
      sessionId: `s-${String(index).padStart(3, '0')}`,
      agentId: 'a1',
      workspaceId: 'w1',
      title: `Session ${index}`,
      historyRevision: '1',
    }))

  /**
   * A `cherry_sessions` answer truncated at a KEYSET position — the desktop's
   * own shape, i.e. one that contains the token's delimiter. The second
   * scripted page records the cursor it was handed, so the round trip can be
   * asserted on the WIRE (verbatim) rather than through the token's own words.
   */
  const keysetRig = async (): Promise<{ rig: Rig; wire: string[] }> => {
    const wire: string[] = []
    const rig = await makeRig({
      agent: { agents: [{ agentId: 'a1', name: 'A' }] as never, sessions: sessions(3) as never },
    })
    rig.fake.scriptListPages('agent.sessions.list', [
      { items: sessions(2), nextCursor: KEYSET },
      (params) => {
        wire.push(String(params['cursor']))
        return { items: sessions(3).slice(2), nextCursor: null }
      },
    ])
    return { rig, wire }
  }

  it('⑦a the token is the compact form and the peer position rides back VERBATIM', async () => {
    const { rig, wire } = await keysetRig()
    const first = (await rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: 2 })) as ListPage
    expect(first.truncated).toBe(true)
    expect(first.truncationReason).toBe('limit')
    // tool code `s`, 12-hex device digest, 8-hex filter hash, 8-hex checksum,
    // then the position with its own colons.
    expect(first.resumeCursor).toMatch(/^list:v2:s:[0-9a-f]{12}:[0-9a-f]{8}:[0-9a-f]{8}:entity:1757923200000:/)
    expect(first.resumeCursor).toMatch(new RegExp(`:${KEYSET}$`))
    expect((first.resumeCursor as string).length).toBeLessThan(120)

    const second = (await rig.call('cherry_sessions', {
      device: 'dev-A',
      agentId: 'a1',
      limit: 2,
      cursor: first.resumeCursor,
    })) as ListPage
    expect(wire).toEqual([KEYSET])
    expect(second.items.map((item) => item['sessionId'])).toEqual(['s-002'])
    expect(second.truncated).toBe(false)
    expect(second.resumeCursor).toBeUndefined()
  })

  it('⑦b every single-character corruption is refused LOCALLY — the checksum covers the position', async () => {
    const { rig } = await keysetRig()
    const token = ((await rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: 2 })) as ListPage)
      .resumeCursor as string
    const before = rig.fake.readCallsFor('agent.sessions.list').length
    let tried = 0
    for (let at = 0; at < token.length; at += 1) {
      for (const ch of ['0', 'a', ':']) {
        if (ch === token[at]) continue
        const mutated = token.slice(0, at) + ch + token.slice(at + 1)
        await expect(
          rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: 2, cursor: mutated }),
        ).rejects.toThrow(/cursor/i)
        tried += 1
      }
    }
    // A "single-character corruption" includes LOSING one and GAINING one: a
    // model can truncate the string or paste a character twice. Both move the
    // response the peer is asked for, so both are the checksum's job.
    for (let at = 0; at < token.length; at += 1) {
      const deleted = token.slice(0, at) + token.slice(at + 1)
      await expect(
        rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: 2, cursor: deleted }),
      ).rejects.toThrow(/cursor/i)
      const inserted = token.slice(0, at) + 'a' + token.slice(at)
      await expect(
        rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: 2, cursor: inserted }),
      ).rejects.toThrow(/cursor/i)
      tried += 2
    }
    // ~281 substitutions + one deletion and one insertion per position.
    expect(tried).toBeGreaterThan(450)
    // Not one dial: a corrupted token never reaches the peer.
    expect(rig.fake.readCallsFor('agent.sessions.list')).toHaveLength(before)
  })

  it('⑦c a v1 token is refused as an older format, before any RPC', async () => {
    const { rig } = await keysetRig()
    const v1 =
      'cursor:' +
      Buffer.from(
        JSON.stringify({ v: 1, m: 'agent.sessions.list', d: 'dev-A', h: '0'.repeat(16), p: '2' }),
        'utf8',
      ).toString('base64url')
    const before = rig.fake.readCallsFor('agent.sessions.list').length
    const refusal = await rig
      .call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: 2, cursor: v1 })
      .then(
        () => undefined,
        (error: unknown) => error as Error,
      )
    expect(refusal).toBeInstanceOf(Error)
    expect(refusal?.message).toMatch(/older plugin version/i)
    // The remedy has to be the one that CAN work: a v1 token cannot be replayed
    // at all, so the generic "replay the token with the same …" tail would send
    // the caller to do something that fails every time.
    expect(refusal?.message).toMatch(/start this walk over/i)
    expect(refusal?.message).not.toMatch(/replay the token/i)
    expect(rig.fake.readCallsFor('agent.sessions.list')).toHaveLength(before)
  })

  it('⑦d an over-long cursor is refused by its LENGTH, not by a decode failure', async () => {
    const { rig } = await keysetRig()
    const before = rig.fake.readCallsFor('agent.sessions.list').length
    const huge = `list:v2:s:${'0'.repeat(12)}:${'0'.repeat(8)}:${'0'.repeat(8)}:${'9'.repeat(5000)}`
    await expect(rig.call('cherry_sessions', { device: 'dev-A', agentId: 'a1', limit: 2, cursor: huge })).rejects.toThrow(
      /4096/,
    )
    expect(rig.fake.readCallsFor('agent.sessions.list')).toHaveLength(before)
  })

  it('⑦f a position this face would REFUSE is never emitted (round-trip symmetry)', async () => {
    const agents = Array.from({ length: 12 }, (_unused, index) => ({ agentId: `a-${index}`, name: `A${index}` }))
    const rig = await makeRig({ agent: { agents: agents as never } })
    // A peer that claims more on an EMPTY position, and one whose position
    // carries whitespace. `parseListResumeCursor` rejects both, so emitting a
    // token would break "a token this tool emits is a token it accepts" — and
    // the caller would hold a token that can never be replayed. No token, and
    // `truncated` still says the walk was cut.
    rig.fake.scriptListPages('agent.agents.list', [
      { items: agents.slice(0, 2), nextCursor: '' },
      { items: agents.slice(0, 2), nextCursor: ' 4 ' },
    ])
    for (let call = 0; call < 2; call += 1) {
      const page = (await rig.call('cherry_agents', { device: 'dev-A', limit: 2 })) as ListPage
      expect(page.truncated).toBe(true)
      expect(page.resumeCursor).toBeUndefined()
    }
  })

  it('⑦h a position this face would REFUSE BY LENGTH is not emitted, while the boundary is (issue #76)', async () => {
    const agents = Array.from({ length: 12 }, (_unused, index) => ({ agentId: `a-${index}`, name: `A${index}` }))
    const rig = await makeRig({ agent: { agents: agents as never } })
    const overLong = '9'.repeat(5000)
    rig.fake.scriptListPages('agent.agents.list', [{ items: agents.slice(0, 2), nextCursor: overLong }])
    // `parseListResumeCursor` refuses this token by its length, so naming it would
    // hand the caller a stop point no replay can use. No token; `truncated` still
    // says the walk was cut, and — this being a `'limit'` stop on a list tool —
    // a wider `limit` is the remedy.
    const cut = (await rig.call('cherry_agents', { device: 'dev-A', limit: 2 })) as ListPage
    expect(cut.truncated).toBe(true)
    expect(cut.resumeCursor).toBeUndefined()

    // Learn the token's fixed HEAD length from a one-character position instead
    // of hard-coding the format, so a format change cannot leave this test green
    // against a boundary that no longer exists.
    rig.fake.scriptListPages('agent.agents.list', [{ items: agents.slice(0, 2), nextCursor: '2' }])
    const probe = (await rig.call('cherry_agents', { device: 'dev-A', limit: 2 })) as ListPage
    const probeToken = probe.resumeCursor as string
    const boundary = '9'.repeat(4096 - (probeToken.length - 1))
    rig.fake.scriptListPages('agent.agents.list', [{ items: agents.slice(0, 2), nextCursor: boundary }])
    // Arrivals, not `readCallsFor`: the fake records the call BEFORE it judges
    // the params, which is exactly what a peer-schema refusal must leave behind.
    const arrivalsBefore = rig.fake.methodCount('agent.agents.list')
    const atCeiling = (await rig.call('cherry_agents', { device: 'dev-A', limit: 2 })) as ListPage
    expect(atCeiling.truncated).toBe(true)
    expect(atCeiling.resumeCursor).toBeDefined()
    // Exactly at the ceiling is still a token this face accepts back, so it is
    // emitted: `<=` in the guard, never `<`.
    expect(atCeiling.resumeCursor).toHaveLength(4096)

    // The replay is judged at THIS face's boundary: the minted token must pass
    // `parseListResumeCursor` (no length refusal, no "not a token this tool
    // emitted") and leave with the position on it. Where it then stops is the
    // PEER's own schema — `pageParams.cursor` is an `opaqueId` of at most 256
    // characters — so the expected verdict is the peer rejecting the params,
    // which is only reachable if this face let the token through.
    const replay = await rig
      .call('cherry_agents', { device: 'dev-A', limit: 2, cursor: atCeiling.resumeCursor })
      .then(
        (page) => page as ListPage,
        (error: unknown) => error as Error,
      )
    expect(replay).toBeInstanceOf(Error)
    expect((replay as Error).message).toMatch(/malformed params for agent\.agents\.list/)
    expect(rig.fake.methodCount('agent.agents.list')).toBeGreaterThan(arrivalsBefore)
  })

  it('⑦i a v1-shaped peer position is not named on the list face either (issue #85)', async () => {
    const agents = Array.from({ length: 12 }, (_unused, index) => ({ agentId: `a-${index}`, name: `A${index}` }))
    const rig = await makeRig({ agent: { agents: agents as never } })
    // The v1 payload shape: 102 characters, colon-free base64url of `{v:1,…}`.
    // `parseListResumeCursor` names and refuses it BEFORE the binding checks, so
    // wrapping it would hand the caller a token refused as "an older plugin
    // version" — a diagnosis about our own retired format, produced by us.
    const v1Shaped = Buffer.from(
      JSON.stringify({ v: 1, m: 'agent.sessions.list', d: 'dev-A', h: '0'.repeat(16), p: '2' }),
      'utf8',
    ).toString('base64url')
    rig.fake.scriptListPages('agent.agents.list', [{ items: agents.slice(0, 2), nextCursor: v1Shaped }])

    const page = (await rig.call('cherry_agents', { device: 'dev-A', limit: 2 })) as ListPage
    expect(page.truncated).toBe(true)
    expect(page.resumeCursor).toBeUndefined()
  })

  it('⑦g a MESSAGE-face token is refused by a list tool, naming the face that owns it (issue #72)', async () => {
    const rig = await makeRig({
      agent: { agents: [{ agentId: 'a1', name: 'A' }] as never, sessions: sessions(40) as never },
    })
    const before = rig.fake.readCallsFor('agent.sessions.list').length
    // `cursor:<peer position>` is `cherry_read`'s own token shape. A list walk
    // cannot use it, and forwarding it would ask the peer for a slice of the
    // SESSION list at an offset taken from a MESSAGE history.
    await expect(
      rig.call('cherry_sessions', {
        device: 'dev-A',
        agentId: 'a1',
        limit: 2,
        cursor: 'cursor:1757923200000:9c1f0a2e-6b3d-4a71-8f55-2d6e0b1c7a44',
      }),
    ).rejects.toThrow(/a list token starts with `list:`/i)
    expect(rig.fake.readCallsFor('agent.sessions.list')).toHaveLength(before)
  })

  it('⑦e each list tool stamps its own one-character code, and a numeric position stays short', async () => {
    const rig = await makeRig({
      agent: {
        agents: Array.from({ length: 20 }, (_unused, index) => ({ agentId: `a-${index}`, name: `A${index}` })) as never,
        workspaces: Array.from({ length: 20 }, (_unused, index) => ({
          workspaceId: `w-${index}`,
          name: `W${index}`,
        })) as never,
        sessions: sessions(20) as never,
        interactions: Array.from({ length: 6 }, (_unused, index) => ({
          interactionId: `i-${index}`,
          revision: '1',
          executionId: 'e-1',
          toolCallId: `t-${index}`,
          status: 'pending' as const,
          summary: `S${index}`,
        })) as never,
      },
    })
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['cherry_agents', { device: 'dev-A' }, 'a'],
      ['cherry_workspaces', { device: 'dev-A', agentId: 'a-0' }, 'w'],
      ['cherry_sessions', { device: 'dev-A', agentId: 'a1' }, 's'],
      ['cherry_interactions', { device: 'dev-A', sessionId: 's-000' }, 'i'],
    ]
    for (const [tool, args, code] of cases) {
      const page = (await rig.call(tool, { ...args, limit: 2 })) as ListPage
      expect(page.truncated).toBe(true)
      expect(page.resumeCursor).toMatch(new RegExp(`^list:v2:${code}:[0-9a-f]{12}:[0-9a-f]{8}:[0-9a-f]{8}:`))
      // A numeric peer position is a handful of digits: the whole token stays
      // under 60 characters where the old base64 form needed ~150.
      expect((page.resumeCursor as string).length).toBeLessThan(60)
    }
  })
})

describe('issue #103: failure metadata on the shared projection', () => {
  it('④y a failed message carries the peer verdict, and the raw provider context never leaves the peer', async () => {
    const sentinel = 'sk-live-SENTINEL'
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'assistant',
            status: 'error',
            failure: {
              // WITHIN the cap: the omission assertions below must be about
              // projection, never about the truncation tail.
              message: 'Provider said no',
              retryable: true,
              failure: {
                version: 1,
                reasonCode: 'provider_unavailable',
                source: { layer: 'provider', name: 'openai', code: sentinel },
                context: { statusCode: 503, responseBody: sentinel },
              },
            },
            parts: [{ kind: 'text', text: 'the run failed' }],
          },
          {
            messageId: 'm-2',
            revision: '1002',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'text', text: 'a healthy message' }],
          },
        ],
      },
    })

    type ReadAnswer = {
      messages: Array<{
        messageId: string
        failure?: { reasonCode: string; retryable: boolean; message: string }
        parts: Array<{ content: string }>
      }>
    }

    const read = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as ReadAnswer
    const failed = read.messages.find((message) => message.messageId === 'm-1')!
    // only the actionable half is projected: the classification, whether the
    // peer judged a retry worthwhile, and its own summary
    expect(failed.failure).toEqual({
      reasonCode: 'provider_unavailable',
      retryable: true,
      message: 'Provider said no',
    })
    // the projection never costs the message its content
    expect(failed.parts.map((part) => part.content)).toEqual(['the run failed'])
    // the provider's raw source/context never reaches the tool answer
    expect(JSON.stringify(read)).not.toContain(sentinel)
    expect(JSON.stringify(read)).not.toContain('503')
    // a healthy message carries no failure key at all
    expect(read.messages.find((message) => message.messageId === 'm-2')).not.toHaveProperty('failure')

    // the SAME projection rides the terminal/idle aggregate: one #projectMessage
    const idle = (await rig.call('cherry_wait', { device: 'dev-A', sessionId: 's-1' })) as ReadAnswer
    expect(idle.messages.find((message) => message.messageId === 'm-1')!.failure).toEqual(failed.failure)
  })
})

describe('issue #104: a rate-limited content read is not degraded', () => {
  it('④z a RATE_LIMITED content read fails the WHOLE read after the retry cadence, never an `unavailable` part', async () => {
    // A rate limit is SESSION-wide: if the slice is refused, the others will be
    // too. Degrading the part would hand back a "complete" message whose text
    // is silently empty — exactly the shape `incomplete` exists to prevent. The
    // connection retries a transient content read twice (spec §6.4, the App's
    // 50/150 ms cadence); a third refusal ends the read.
    const big = 'R'.repeat(30 * 1024)
    const rig = await makeRig({
      rateLimitMethods: ['agent.content.read'],
      rateLimitPerSecond: 0,
      rateLimitMode: 'refuse',
      rateLimitRetryAfterMs: 1,
      rateLimitWindowMs: 10_000,
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Hello', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: big, external: true }],
          },
        ],
      },
    })

    const error = await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' }).catch((reason: unknown) => reason)
    // The read FAILED with the peer's rate-limit verdict; it did not come back
    // as a "complete" snapshot whose part text is silently empty.
    expect(error).toBeInstanceOf(Error)
    expect((error as { data?: unknown }).data).toMatchObject({ reason: 'RATE_LIMITED' })
    // The recovery advice is COMMAND-only (issue #109). A refused READ is retried
    // by the connection and, when the replay is refused too, surfaces as itself:
    // it must never claim "this attempt was not applied" or suggest reusing a
    // `commandId` — a read has neither a dispatch gate nor a ledger entry.
    expect((error as Error).message).not.toContain('this attempt was not applied')
    expect((error as Error).message).not.toContain('SAME commandId')
    // The slice was refused, retried twice, and the third refusal ended it.
    expect(rig.fake.methodCount('agent.content.read')).toBe(3)
  })
})

// ---------------------------------------------------------------------------
// issue #307: uploaded images reach the model as image blocks
// ---------------------------------------------------------------------------

interface SavedImageInput {
  data: Uint8Array
  mediaType: string
  name?: string
}

/**
 * A recording attachment service. It validates nothing on purpose: the engine's
 * job is to fetch the peer's bytes, verify the digest and hand them over — the
 * host's own `saveImage` owns image decoding, and a loopback fixture's "image"
 * bytes do not need to be a real PNG for that seam.
 */
function fakeAttachments(options: {
  mediaTypes?: string[]
  maxImageBytes?: number
  maxImagesPerMessage?: number
  maxMessageImageBytes?: number
  /** Make a save fail with this `AttachmentError`-shaped value. */
  failWith?: Error
} = {}): { service: AttachmentServiceLike; saved: SavedImageInput[] } {
  const saved: SavedImageInput[] = []
  const service: AttachmentServiceLike = {
    imageLimits: {
      maxImageBytes: options.maxImageBytes ?? 8 * 1024 * 1024,
      maxImagesPerMessage: options.maxImagesPerMessage ?? 4,
      maxMessageImageBytes: options.maxMessageImageBytes ?? 8 * 1024 * 1024,
      mediaTypes: options.mediaTypes ?? ['image/png', 'image/jpeg', 'image/webp', 'image/gif'],
    },
    async saveImage(input) {
      if (options.failWith !== undefined) throw options.failWith
      saved.push(input)
      return {
        attachmentId: `att-${saved.length}`,
        mediaType: input.mediaType,
        bytes: input.data.length,
        width: 2,
        height: 3,
        ...(input.name === undefined ? {} : { name: input.name }),
      }
    },
  }
  return { service, saved }
}

/** The host LLM service's one method the route gate consults. */
function fakeLlm(inputModalities: string[] = ['text', 'image']): LlmServiceLike & {
  readonly calls: Array<{ provider: string; model: string }>
} {
  const calls: Array<{ provider: string; model: string }> = []
  return {
    calls,
    async resolveModelInfo(provider, model) {
      calls.push({ provider, model })
      return { inputModalities }
    },
  }
}

/** The calling route, exactly as the host's tool run context supplies it. */
function imageExec(): CherryToolExec {
  return {
    agent: { options: { provider: 'provider-1', model: 'vision-model' } },
    signal: new AbortController().signal,
  }
}

describe('issue #307: cherry_read reads uploaded images', () => {
  it('⑱a includeImages reads a `file` image through content.read, saves it, and renders an image block', async () => {
    const imageText = 'I'.repeat(2048)
    const attachments = fakeAttachments()
    const llm = fakeLlm()
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            {
              sessionId: 's-1',
              agentId: 'agent-1',
              workspaceId: 'ws-1',
              title: 'Images',
              historyRevision: '1000',
            },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [
                { kind: 'text', text: 'look at this' },
                { kind: 'file', text: imageText, name: 'photo.png', mediaType: 'image/png' },
              ],
            },
          ],
        },
      },
      {
        engine: { contentReadSliceBytes: TEST_SLICE_BYTES },
        attachments: attachments.service,
        llm,
      },
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as {
      messages: Array<{
        parts: Array<{
          kind: string
          content: string
          image?: {
            attachmentId: string
            mediaType: string
            bytes: number
            width: number
            height: number
            name?: string
          }
        }>
      }>
    }

    // TWO slices: the fixture sits across the 1 KiB test slice size.
    expect(rig.fake.methodCount('agent.content.read')).toBe(2)
    // The route gate ran against the calling agent's own provider/model.
    expect(llm.calls).toEqual([{ provider: 'provider-1', model: 'vision-model' }])
    // The peer's exact bytes reached the attachment service, under the ref's
    // declared media type and the part's own name.
    expect(attachments.saved).toHaveLength(1)
    expect(Buffer.from(attachments.saved[0]!.data).toString()).toBe(imageText)
    expect(attachments.saved[0]!.mediaType).toBe('image/png')
    expect(attachments.saved[0]!.name).toBe('photo.png')

    const parts = result.messages[0]!.parts
    expect(parts[0]!.content).toBe('look at this')
    expect(parts[1]!.content).toBe('')
    expect(parts[1]!.image).toEqual({
      attachmentId: 'att-1',
      mediaType: 'image/png',
      bytes: 2048,
      width: 2,
      height: 3,
      name: 'photo.png',
    })

    // The render keeps the snapshot's text block and appends the image itself.
    const blocks = rig.render('cherry_read', result)
    expect(blocks[0]!.type).toBe('text')
    expect(blocks[1]).toEqual({ type: 'image', attachment: parts[1]!.image })
  })
})


describe('issue #307: the image path keeps the metadata-only faces intact', () => {
  it('⑱b includeImages leaves a NON-image file part metadata-only, with no content read', async () => {
    const pdfText = 'not an image'
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Files', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [{ kind: 'file', text: pdfText, name: 'report.pdf', mediaType: 'application/pdf' }],
            },
          ],
        },
      },
      { attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const part = result.messages[0]!.parts[0]!
    expect(part).toMatchObject({
      kind: 'file',
      content: '',
      name: 'report.pdf',
      mediaType: 'application/pdf',
      byteLength: String(Buffer.byteLength(pdfText)),
    })
    expect(part).not.toHaveProperty('image')
    expect(part).not.toHaveProperty('imagesOmitted')
    expect(attachments.saved).toHaveLength(0)
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  })

  it('⑱c includeImages leaves a legacy `data` attachment metadata-only: a desktop-local paste has no contentId', async () => {
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Files', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [{ kind: 'data', text: '', mediaType: 'image/png', filename: 'paste.png' }],
            },
          ],
        },
      },
      { attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    expect(result.messages[0]!.parts[0]).toMatchObject({
      kind: 'data',
      content: '',
      name: 'paste.png',
      mediaType: 'image/png',
    })
    expect(result.messages[0]!.parts[0]).not.toHaveProperty('image')
    expect(attachments.saved).toHaveLength(0)
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  })

  it('⑱d a text-only model route is refused BEFORE any image byte is fetched', async () => {
    const attachments = fakeAttachments()
    const llm = fakeLlm(['text'])
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Images', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [{ kind: 'file', text: 'I'.repeat(64), name: 'photo.png', mediaType: 'image/png' }],
            },
          ],
        },
      },
      { attachments: attachments.service, llm },
    )

    await expect(
      rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1', includeImages: true }, imageExec()),
    ).rejects.toThrow(/does not declare image input/i)
    // The refusal is structural and free: no image read, no store write.
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
    expect(attachments.saved).toHaveLength(0)
    // ...and it happened before the baseline RPC too, so no device work was
    // spent on a route that cannot display the answer.
    expect(rig.fake.methodCount('agent.sessions.get')).toBe(0)
  })

  it('⑱e a deployment with no attachment service answers the structured `unsupported` verdict', async () => {
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Images', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: '1001',
            role: 'user',
            status: 'success',
            parts: [{ kind: 'file', text: 'I'.repeat(64), name: 'photo.png', mediaType: 'image/png' }],
          },
        ],
      },
    })

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { error?: string; message?: string }

    expect(result).toMatchObject({ error: 'unsupported' })
    expect(result.message).toMatch(/attachment service/i)
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
    expect(rig.fake.methodCount('agent.sessions.get')).toBe(0)
  })
})


describe('issue #307: the image budget degrades per part', () => {
  it('⑱f the per-call image COUNT cap keeps the over-cap part metadata-only and reads only the first image', async () => {
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Images', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [
                { kind: 'file', text: 'A'.repeat(64), name: 'one.png', mediaType: 'image/png' },
                { kind: 'file', text: 'B'.repeat(64), name: 'two.png', mediaType: 'image/png' },
              ],
            },
          ],
        },
      },
      { engine: { readImagesPerCall: 1 }, attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const parts = result.messages[0]!.parts
    expect(parts[0]!.image).toMatchObject({ attachmentId: 'att-1', name: 'one.png' })
    // The second image is NOT fetched: its part keeps the metadata and names
    // the cap, so the caller can see the loss without a failed read.
    expect(parts[1]).toMatchObject({ name: 'two.png', mediaType: 'image/png', imagesOmitted: 'cap' })
    expect(parts[1]).not.toHaveProperty('image')
    expect(attachments.saved).toHaveLength(1)
    expect(rig.fake.methodCount('agent.content.read')).toBe(1)
  })

  it('⑱g the per-call image BYTE cap refuses the walk before the first slice, and the part says `cap`', async () => {
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Images', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              // 1024 bytes declared, 512 allowed: the count is fine, the sum is not.
              parts: [{ kind: 'file', text: 'A'.repeat(1024), name: 'big.png', mediaType: 'image/png' }],
            },
          ],
        },
      },
      { engine: { readImageBytesPerCall: 512 }, attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const part = result.messages[0]!.parts[0]!
    expect(part).toMatchObject({ name: 'big.png', byteLength: '1024', imagesOmitted: 'cap' })
    expect(part).not.toHaveProperty('image')
    expect(part).not.toHaveProperty('unavailable')
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  })

  it('⑱h an image whose sha256 does not match fails the WHOLE read, never a partial success', async () => {
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Images', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [{ kind: 'file', text: 'A'.repeat(64), name: 'photo.png', mediaType: 'image/png' }],
            },
          ],
        },
      },
      { attachments: attachments.service, llm: fakeLlm() },
    )

    // First read pins the peer's bytes; then the peer serves different bytes
    // under the digest it already advertised.
    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    rig.fake.tamperContent('m-1:0', '1001')

    await expect(
      rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1', includeImages: true }, imageExec()),
    ).rejects.toThrow(/sha256|digest|integrity/i)
    // Unverified bytes never reached the store.
    expect(attachments.saved).toHaveLength(0)
  })

  it('⑱j the DEPLOYMENT limits tighten the budget: a per-image ceiling refuses before the first slice', async () => {
    const attachments = fakeAttachments({ maxImageBytes: 32 })
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Images', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              // 64 bytes: inside the engine's 8 MiB default, above this host's
              // 32-byte per-image ceiling.
              parts: [{ kind: 'file', text: 'A'.repeat(64), name: 'photo.png', mediaType: 'image/png' }],
            },
          ],
        },
      },
      { attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const part = result.messages[0]!.parts[0]!
    expect(part).toMatchObject({ name: 'photo.png', imagesOmitted: 'cap' })
    expect(part).not.toHaveProperty('image')
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
  })

  it('⑱i an `AttachmentError` degrades to that part\'s metadata plus `unavailable`, leaving the text intact', async () => {
    const failure = Object.assign(new Error('image too large'), { code: 'IMAGE_TOO_LARGE' })
    const attachments = fakeAttachments({ failWith: failure })
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Images', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [
                { kind: 'text', text: 'the words still arrive' },
                { kind: 'file', text: 'A'.repeat(64), name: 'photo.png', mediaType: 'image/png' },
              ],
            },
          ],
        },
      },
      { attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ incomplete?: true; parts: Array<Record<string, unknown>> }> }

    expect(result.messages[0]!.parts[0]!.content).toBe('the words still arrive')
    const imagePart = result.messages[0]!.parts[1]!
    expect(imagePart).toMatchObject({
      name: 'photo.png',
      mediaType: 'image/png',
      unavailable: 'image too large',
    })
    expect(imagePart).not.toHaveProperty('image')
    // The message-level completeness flag follows the ordinary projection.
    expect(result.messages[0]!.incomplete).toBe(true)
  })

  it('⑱k a media type the deployment does not accept stays metadata-only, with no content walk', async () => {
    const attachments = fakeAttachments({ mediaTypes: ['image/png'] })
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Images', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [{ kind: 'file', text: 'A'.repeat(64), name: 'vector.svg', mediaType: 'image/svg+xml' }],
            },
          ],
        },
      },
      { attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const part = result.messages[0]!.parts[0]!
    expect(part).toMatchObject({ name: 'vector.svg', mediaType: 'image/svg+xml' })
    expect(part).not.toHaveProperty('image')
    expect(part).not.toHaveProperty('imagesOmitted')
    expect(rig.fake.methodCount('agent.content.read')).toBe(0)
    expect(attachments.saved).toHaveLength(0)
  })

  it('⑱l an UPPERCASE image media type is still read, normalised for the store', async () => {
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Images', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [{ kind: 'file', text: 'A'.repeat(64), name: 'photo.png', mediaType: 'IMAGE/PNG' }],
            },
          ],
        },
      },
      { attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const part = result.messages[0]!.parts[0]!
    // The PART reports the peer's spelling; only the saved image is normalised.
    expect(part.mediaType).toBe('IMAGE/PNG')
    expect(part.image).toMatchObject({ mediaType: 'image/png', bytes: 64 })
    expect(rig.fake.methodCount('agent.content.read')).toBe(1)
    expect(attachments.saved).toHaveLength(1)
    expect(attachments.saved[0]!.mediaType).toBe('image/png')
  })

  it('⑱m a REVISION_EXPIRED retry restarts the per-call image budget (#310)', async () => {
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            {
              sessionId: 's-1',
              agentId: 'agent-1',
              workspaceId: 'ws-1',
              title: 'Images',
              historyRevision: '1000',
            },
          ],
          messages: [
            {
              messageId: 'm-2',
              revision: '1002',
              role: 'user',
              status: 'success',
              parts: [{ kind: 'file', text: 'B'.repeat(128), name: 'second.png', mediaType: 'image/png' }],
            },
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [{ kind: 'file', text: 'A'.repeat(128), name: 'first.png', mediaType: 'image/png' }],
            },
          ],
        },
      },
      { engine: { readImagesPerCall: 2 }, attachments: attachments.service, llm: fakeLlm() },
    )
    // The FIRST attempt reads m-2's image, then finds m-1's parts stale. The
    // retry re-projects both messages; the budget must start over with it.
    rig.fake.failPartsListAfter(1, { reason: 'REVISION_EXPIRED', message: 'Message revision expired' })

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    expect(rig.fake.methodCount('agent.parts.list')).toBe(3)
    // One slice in the abandoned attempt + one per image in the retry.
    expect(rig.fake.methodCount('agent.content.read')).toBe(3)
    const parts = result.messages.flatMap((message) => message.parts)
    expect(parts.filter((part) => part['image'] !== undefined)).toHaveLength(2)
    expect(parts.some((part) => part['imagesOmitted'] === 'cap')).toBe(false)
  })
})

describe('issue #396 ㉜: an image is identified by its own bytes, not only the peer label', () => {
  const PNG_MAGIC = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  const JPEG_MAGIC = [0xff, 0xd8, 0xff, 0xe0]

  /** A real magic prefix, padded past the test slice size so the walk spans two. */
  function imageBytes(magic: readonly number[], total = 1508): Uint8Array {
    const bytes = new Uint8Array(total)
    bytes.set(magic, 0)
    for (let index = magic.length; index < total; index += 1) bytes[index] = index % 251
    return bytes
  }

  /**
   * One `file` part, whose BYTES the peer pins before the part is projected —
   * the same order the real desktop uses (`setContentBytes` records the digest
   * the ref will advertise, so the walk still certifies what it reads).
   */
  async function rigForFile(
    mediaType: string,
    name: string,
    bytes: Uint8Array,
    attachments: ReturnType<typeof fakeAttachments> = fakeAttachments(),
  ) {
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            {
              sessionId: 's-1',
              agentId: 'agent-1',
              workspaceId: 'ws-1',
              title: 'Images',
              historyRevision: '1000',
            },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [
                { kind: 'text', text: 'look at this' },
                { kind: 'file', text: '', name, mediaType },
              ],
            },
          ],
        },
      },
      {
        engine: { contentReadSliceBytes: TEST_SLICE_BYTES },
        attachments: attachments.service,
        llm: fakeLlm(),
      },
    )
    rig.fake.setContentBytes('m-1:1', '1001', bytes)
    return rig
  }

  it('㉜a a file the peer labels application/octet-stream is read when its bytes are a PNG', async () => {
    const bytes = imageBytes(PNG_MAGIC)
    const attachments = fakeAttachments()
    const rig = await rigForFile('application/octet-stream', 'photo', bytes, attachments)

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const parts = result.messages.flatMap((message) => message.parts)
    const image = parts.find((part) => part['image'] !== undefined)?.['image'] as
      | { mediaType: string; bytes: number }
      | undefined
    expect(image?.mediaType).toBe('image/png')
    expect(image?.bytes).toBe(bytes.length)
    // The store was handed the SNIFFED type, not the peer's `application/octet-stream`.
    expect(attachments.saved[0]?.mediaType).toBe('image/png')
    // ONE bounded sniff + the two slices of the verified walk.
    expect(rig.fake.contentReadRequests().map((request) => request.maxBytes)).toEqual([
      IMAGE_SNIFF_BYTES,
      TEST_SLICE_BYTES,
      TEST_SLICE_BYTES,
    ])
  })

  it('㉜b a part labelled image/png whose bytes are a JPEG is saved as image/jpeg', async () => {
    const bytes = imageBytes(JPEG_MAGIC)
    const attachments = fakeAttachments()
    const rig = await rigForFile('image/png', 'photo.png', bytes, attachments)

    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1', includeImages: true }, imageExec())

    // The declaration was accepted, so no sniff read: the walk starts at slice one.
    expect(rig.fake.contentReadRequests().map((request) => request.maxBytes)).toEqual([
      TEST_SLICE_BYTES,
      TEST_SLICE_BYTES,
    ])
    expect(attachments.saved[0]?.mediaType).toBe('image/jpeg')
  })

  it('㉜c an octet-stream file that is not an image stays metadata-only, with no cap marker', async () => {
    const attachments = fakeAttachments()
    const rig = await rigForFile(
      'application/octet-stream',
      'notes',
      new TextEncoder().encode('this is not a picture'),
      attachments,
    )

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const parts = result.messages.flatMap((message) => message.parts)
    const file = parts.find((part) => part['kind'] === 'file')
    expect(file?.['image']).toBeUndefined()
    // NOT `imagesOmitted`: nothing was omitted, the bytes simply are not an image.
    expect(file?.['imagesOmitted']).toBeUndefined()
    expect(attachments.saved).toHaveLength(0)
    // The sniff read happened; nothing else did.
    expect(rig.fake.contentReadRequests()).toEqual([{ offset: '0', maxBytes: IMAGE_SNIFF_BYTES }])
    // A failed guess must not cost the message its text.
    const text = parts.find((part) => part['kind'] === 'text')
    expect(text?.['content']).toBe('look at this')
    expect(text?.['unavailable']).toBeUndefined()
  })

  it('㉜e a part the peer labels text/plain is believed without a sniff read', async () => {
    const bytes = imageBytes(PNG_MAGIC)
    const attachments = fakeAttachments()
    const rig = await rigForFile('text/plain', 'notes.txt', bytes, attachments)

    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1', includeImages: true }, imageExec())

    // A label that NAMES a type is a claim about the bytes; only a label that
    // says nothing earns a read. The ticket asked for "not `image/*`" — this is
    // the narrower rule, so that a history full of text files and PDFs does not
    // cost one content read each.
    expect(rig.fake.contentReadRequests()).toEqual([])
    expect(attachments.saved).toHaveLength(0)
  })

  it('㉜d the sniff slice never stands in for the content the walk certifies', async () => {
    const bytes = imageBytes(PNG_MAGIC)
    const attachments = fakeAttachments()
    const rig = await rigForFile('application/octet-stream', 'photo', bytes, attachments)

    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1', includeImages: true }, imageExec())

    // The store received the WHOLE content, not the 512-byte guess.
    expect(attachments.saved[0]?.data.length).toBe(bytes.length)
    expect(Buffer.from(attachments.saved[0]!.data)).toEqual(Buffer.from(bytes))
    // And the sniff asked for ONE bounded slice at offset 0, sized by the sniff
    // constant rather than by the walk's slice size (which is what makes this
    // discriminating: the request is the sniff, not the first walk slice).
    expect(rig.fake.contentReadRequests()[0]).toEqual({
      offset: '0',
      maxBytes: IMAGE_SNIFF_BYTES,
    })
  })

  it('㉜f a run of unlabelled non-pictures cannot starve a later picture', async () => {
    const attachments = fakeAttachments()
    const bytes = imageBytes(PNG_MAGIC)
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Cap', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [
                { kind: 'file', text: '', name: 'one', mediaType: 'application/octet-stream' },
                { kind: 'file', text: '', name: 'two', mediaType: 'application/octet-stream' },
                { kind: 'file', text: '', name: 'three', mediaType: 'application/octet-stream' },
              ],
            },
          ],
        },
      },
      {
        engine: { contentReadSliceBytes: TEST_SLICE_BYTES, readImagesPerCall: 1 },
        attachments: attachments.service,
        llm: fakeLlm(),
      },
    )
    // Two non-pictures ahead of the ONLY picture: neither may spend the slot.
    rig.fake.setContentBytes('m-1:0', '1001', Buffer.from('just some text, no magic bytes here'))
    rig.fake.setContentBytes('m-1:1', '1001', Buffer.from('more text, still not a picture'))
    rig.fake.setContentBytes('m-1:2', '1001', bytes)

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const parts = result.messages.flatMap((message) => message.parts)
    // The two non-pictures are believed by their bytes and marked with NOTHING:
    // a cap marker here would claim a picture was omitted when none existed.
    for (const index of [0, 1]) {
      expect(parts[index]?.['image']).toBeUndefined()
      expect(parts[index]?.['imagesOmitted']).toBeUndefined()
    }
    // The third part is a real picture and the slot is still free: it is read.
    expect(parts[2]?.['image']).toBeDefined()
    expect(attachments.saved).toHaveLength(1)
    expect(rig.fake.contentReadRequests()).toEqual([
      { offset: '0', maxBytes: IMAGE_SNIFF_BYTES },
      { offset: '0', maxBytes: IMAGE_SNIFF_BYTES },
      { offset: '0', maxBytes: IMAGE_SNIFF_BYTES },
      { offset: '0', maxBytes: TEST_SLICE_BYTES },
      { offset: String(TEST_SLICE_BYTES), maxBytes: TEST_SLICE_BYTES },
    ])
  })

  it('㉜g a sniff whose slice echoes another offset makes no claim', async () => {
    const bytes = imageBytes(PNG_MAGIC)
    const attachments = fakeAttachments()
    const rig = await rigForFile('application/octet-stream', 'photo', bytes, attachments)
    // The bytes are a perfect PNG; only the credential is wrong.
    rig.fake.misEchoContentReadOffset('0')

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const parts = result.messages.flatMap((message) => message.parts)
    const file = parts.find((part) => part['kind'] === 'file')
    // The guess is discarded, and the part is not walked: a slice that does not
    // echo the request is not evidence about THIS content.
    expect(file?.['image']).toBeUndefined()
    expect(file?.['unavailable']).toBeUndefined()
    expect(attachments.saved).toHaveLength(0)
    expect(rig.fake.contentReadRequests()).toEqual([{ offset: '0', maxBytes: IMAGE_SNIFF_BYTES }])
  })

  it('㉜h a message of unlabelled non-pictures cannot buy one probe read per part', async () => {
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Cap', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: Array.from({ length: 6 }, (_, index) => ({
                kind: 'file' as const,
                text: '',
                name: `notes-${index}`,
                mediaType: 'application/octet-stream',
              })),
            },
          ],
        },
      },
      {
        engine: { contentReadSliceBytes: TEST_SLICE_BYTES, readImagesPerCall: 1 },
        attachments: attachments.service,
        llm: fakeLlm(),
      },
    )
    for (let index = 0; index < 6; index += 1) {
      rig.fake.setContentBytes(`m-1:${index}`, '1001', Buffer.from(`text file number ${index}`))
    }

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    // One probe allowance per image slot: six text files must not buy six. The
    // parts past the allowance are not inspected, so they say `cap` — the tool
    // cannot rule out a picture, and silence is what #396 exists to end.
    const probes = SNIFF_ATTEMPTS_PER_IMAGE_SLOT
    expect(rig.fake.contentReadRequests()).toHaveLength(probes)
    expect(rig.fake.contentReadRequests().every((request) => request.maxBytes === IMAGE_SNIFF_BYTES)).toBe(true)
    const parts = result.messages.flatMap((message) => message.parts)
    for (let index = 0; index < probes; index += 1) expect(parts[index]?.['imagesOmitted']).toBeUndefined()
    for (let index = probes; index < 6; index += 1) expect(parts[index]?.['imagesOmitted']).toBe('cap')
    expect(attachments.saved).toHaveLength(0)
  })

  it('㉜i a non-picture after a SAVED picture is not stamped cap by the picture budget', async () => {
    const attachments = fakeAttachments()
    const bytes = imageBytes(PNG_MAGIC)
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Cap', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [
                { kind: 'file', text: '', name: 'photo', mediaType: 'application/octet-stream' },
                { kind: 'file', text: '', name: 'notes', mediaType: 'application/octet-stream' },
              ],
            },
          ],
        },
      },
      {
        engine: { contentReadSliceBytes: TEST_SLICE_BYTES, readImagesPerCall: 1 },
        attachments: attachments.service,
        llm: fakeLlm(),
      },
    )
    rig.fake.setContentBytes('m-1:0', '1001', bytes)
    rig.fake.setContentBytes('m-1:1', '1001', Buffer.from('plain text after the picture'))

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const parts = result.messages.flatMap((message) => message.parts)
    expect(parts[0]?.['image']).toBeDefined()
    // The slot was spent by a picture that WAS saved, but this part is text: a
    // cap marker would be a false claim about an image nobody omitted.
    expect(parts[1]?.['imagesOmitted']).toBeUndefined()
    expect(parts[1]?.['image']).toBeUndefined()
    expect(rig.fake.contentReadRequests()).toEqual([
      { offset: '0', maxBytes: IMAGE_SNIFF_BYTES },
      { offset: '0', maxBytes: TEST_SLICE_BYTES },
      { offset: String(TEST_SLICE_BYTES), maxBytes: TEST_SLICE_BYTES },
      { offset: '0', maxBytes: IMAGE_SNIFF_BYTES },
    ])
  })

  it('㉜j a picture the STORE refused does not spend the picture budget', async () => {
    const failure = Object.assign(new Error('image too large'), { code: 'IMAGE_TOO_LARGE' })
    const attachments = fakeAttachments({ failWith: failure })
    const bytes = imageBytes(PNG_MAGIC)
    const rig = await makeRig(
      {
        agent: {
          agents: [{ agentId: 'agent-1', name: 'Agent One' }],
          sessions: [
            { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Cap', historyRevision: '1000' },
          ],
          messages: [
            {
              messageId: 'm-1',
              revision: '1001',
              role: 'user',
              status: 'success',
              parts: [
                { kind: 'file', text: '', name: 'one', mediaType: 'application/octet-stream' },
                { kind: 'file', text: '', name: 'two', mediaType: 'application/octet-stream' },
              ],
            },
          ],
        },
      },
      {
        engine: { contentReadSliceBytes: TEST_SLICE_BYTES, readImagesPerCall: 1 },
        attachments: attachments.service,
        llm: fakeLlm(),
      },
    )
    rig.fake.setContentBytes('m-1:0', '1001', bytes)
    rig.fake.setContentBytes('m-1:1', '1001', bytes)

    const result = (await rig.call(
      'cherry_read',
      { device: 'dev-A', sessionId: 's-1', includeImages: true },
      imageExec(),
    )) as { messages: Array<{ parts: Array<Record<string, unknown>> }> }

    const parts = result.messages.flatMap((message) => message.parts)
    expect(parts[0]?.['unavailable']).toBe('image too large')
    // The store kept NOTHING, so the image slot is still free: the second
    // picture is sniffed and walked, not stamped `cap`. The budget counts what
    // the store KEPT, not what a sniff happened to find.
    expect(parts[1]?.['imagesOmitted']).toBeUndefined()
    expect(parts[1]?.['unavailable']).toBe('image too large')
    expect(rig.fake.contentReadRequests()).toEqual([
      { offset: '0', maxBytes: IMAGE_SNIFF_BYTES },
      { offset: '0', maxBytes: TEST_SLICE_BYTES },
      { offset: String(TEST_SLICE_BYTES), maxBytes: TEST_SLICE_BYTES },
      { offset: '0', maxBytes: IMAGE_SNIFF_BYTES },
      { offset: '0', maxBytes: TEST_SLICE_BYTES },
      { offset: String(TEST_SLICE_BYTES), maxBytes: TEST_SLICE_BYTES },
    ])
  })
})

/**
 * Issue #328: a `agent.content.read` slice must ECHO the request it answers.
 *
 * The protocol's result carries `contentId`, `revision` and `offset` as required
 * strings, and the official client asserts all three on every slice. `offset`
 * is the only credential for "which position these bytes belong to": a peer
 * that answers a different offset while `nextOffset` still advances would
 * splice bytes at the wrong place, and every existing check (`sha256` against
 * the ref, `eof`, "the walk advanced") would still pass. A slice that does not
 * echo its request is therefore self-contradictory content: the integrity
 * class, never a degraded part.
 */
describe('issue #328: a content slice must echo the request it answers', () => {
  const TEXT = 'hello'
  const CONTENT_ID = 'm-1:0'
  const REVISION = '1001'

  /** One assistant message whose only part is externalized into `{ref}`. */
  async function rigWithExternalText(): Promise<Awaited<ReturnType<typeof makeRig>>> {
    return makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Echo', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: REVISION,
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: TEXT, external: true }],
          },
        ],
      },
    })
  }

  /** A slice that is honest in every field unless `overrides` says otherwise. */
  function slice(overrides: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      contentId: CONTENT_ID,
      revision: REVISION,
      offset: '0',
      dataBase64: Buffer.from(TEXT).toString('base64'),
      nextOffset: String(TEXT.length),
      eof: true,
      sha256: createHash('sha256').update(TEXT).digest('hex'),
      ...overrides,
    }
  }

  it('㉗a the honest walk returns the certified text (the fixture this suite rests on)', async () => {
    const rig = await rigWithExternalText()
    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ parts: Array<{ content: string }> }>
    }
    expect(result.messages[0]!.parts[0]!.content).toBe(TEXT)
  })

  it('㉗b a slice echoing a different offset fails the WHOLE read', async () => {
    const rig = await rigWithExternalText()
    // `nextOffset` still advances past the requested offset, and the digest is
    // the ref's own: without the echo check this slice is accepted and the text
    // is spliced at the wrong position.
    rig.fake.scriptContentSlice(slice({ offset: '3' }))
    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /echoed offset/i,
    )
  })

  it('㉗c a slice echoing a different contentId fails the WHOLE read', async () => {
    const rig = await rigWithExternalText()
    rig.fake.scriptContentSlice(slice({ contentId: 'm-9:0' }))
    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /echoed contentId/i,
    )
  })

  it('㉗d a slice echoing a different revision fails the WHOLE read', async () => {
    const rig = await rigWithExternalText()
    rig.fake.scriptContentSlice(slice({ revision: '9999' }))
    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /echoed revision/i,
    )
  })
})

describe('issue #329: one content is read through a bounded window', () => {
  // Nine slices at the protocol's 24 KiB: enough for a window of 8 to fill
  // BEFORE the walk ends, which is the only state a serial walk can never show.
  const SLICE = 24_576
  const TEXT = 'slice-'.repeat(Math.ceil(220_000 / 6)).slice(0, 220_000)
  const REVISION = '1001'
  const CONTENT_ID = 'm-1:0'

  async function rigWithLongText(): Promise<Awaited<ReturnType<typeof makeRig>>> {
    return makeRig({
      // The client halves the peer's reported in-flight allowance and caps the
      // result at 8 (`businessWindowFor`), so a peer that reports 8 admits 4
      // concurrent requests and NO window wider than that can ever be reached.
      // Advertising 32 is what lets the per-content window be observed at all.
      hello: { limits: { inFlightRequests: 32 } },
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          { sessionId: 's-1', agentId: 'agent-1', workspaceId: 'ws-1', title: 'Window', historyRevision: '1000' },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: REVISION,
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: TEXT, external: true }],
          },
        ],
      },
    })
  }

  function textOf(result: unknown): string {
    const read = result as { messages: Array<{ parts: Array<{ content: string }> }> }
    return read.messages[0]!.parts[0]!.content
  }

  it('㉙a nine slices are read with EIGHT in flight, and assemble to the exact text', async () => {
    const rig = await rigWithLongText()
    // A delay is what makes the window observable: without one a slice is
    // served in the turn it was dispatched in, so nothing can overlap. It must
    // outlast the content tier's own admission spacing (5 ms per request at
    // 256/s, so 40 ms for eight) or the first reply arrives before the window
    // is even full.
    rig.fake.slowContentReads(100)
    const result = await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    expect(textOf(result)).toBe(TEXT)
    expect(TEXT.length).toBeGreaterThan(8 * SLICE)
    expect(rig.fake.maxContentReadsInFlight()).toBe(8)
  })

  it('㉙b the assembled bytes are the peer\'s bytes, slice boundaries and all', async () => {
    const rig = await rigWithLongText()
    const result = await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    const text = textOf(result)
    // The digest check already refuses a mis-ordered assembly; this pins the
    // VALUE, so a window that quietly drops or duplicates a slice cannot pass.
    expect(createHash('sha256').update(text, 'utf8').digest('hex')).toBe(
      createHash('sha256').update(TEXT, 'utf8').digest('hex'),
    )
    expect(text.slice(0, SLICE)).toBe(TEXT.slice(0, SLICE))
    expect(text.slice(-1)).toBe(TEXT.slice(-1))
  })

  it('㉙c a FATAL slice failure fails the whole read, and the window drains', async () => {
    const rig = await rigWithLongText()
    rig.fake.slowContentReads(10)
    // RATE_LIMITED is the one RPC refusal that does NOT degrade to an
    // `unavailable` part (`#degradableReadFailure`), so it reaches the caller —
    // and TWO of them, so a walk that throws without draining leaves the second
    // rejection unobserved, which vitest reports as an unhandled one.
    rig.fake.failContentReadAt(String(SLICE), { reason: 'RATE_LIMITED', message: 'slice two is gone' })
    rig.fake.failContentReadAt(String(SLICE * 2), { reason: 'RATE_LIMITED', message: 'slice three is gone' })
    await expect(rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })).rejects.toThrow(
      /slice (two|three) is gone/i,
    )
    // The window is ABANDONED, not awaited (`discardWindow`): the caller's
    // verdict must not wait for a sibling the peer may never answer. The
    // abandoned requests still settle on their own, and the fake's counter is
    // how that is observed without a sleep.
    await waitFor(() => rig.fake.contentReadsInFlight() === 0, 3_000, 'the abandoned window to settle')
  })

  it('㉙d a slice that arrives OUT of order still lands at its own offset', async () => {
    const rig = await rigWithLongText()
    // Slice two is slow, so slices three..nine answer FIRST. Assembly is by
    // position, not by arrival, and the digest covers the ordered bytes.
    rig.fake.delayContentReadAt(String(SLICE), 80)
    const result = await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    expect(textOf(result)).toBe(TEXT)
  })

  it('㉙e a DEGRADABLE slice failure still costs only that part, window or not', async () => {
    const rig = await rigWithLongText()
    rig.fake.slowContentReads(10)
    rig.fake.failContentReadAt(String(SLICE), { reason: 'INTERNAL', message: 'slice two is gone' })
    const result = (await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })) as {
      messages: Array<{ incomplete?: boolean; parts: Array<{ content: string; unavailable?: string }> }>
    }
    expect(result.messages[0]!.incomplete).toBe(true)
    expect(result.messages[0]!.parts[0]!.unavailable).toBe('INTERNAL')
    expect(result.messages[0]!.parts[0]!.content).toBe('')
    await waitFor(() => rig.fake.contentReadsInFlight() === 0, 3_000, 'the abandoned window to settle')
  })
})

describe('issue #365: concurrent reads of one ref share a single walk', () => {
  // Three slices at the protocol's 24 KiB, so ONE walk is three requests and
  // two walks are six: a difference a counter can see without timing anything.
  const SLICE = 24_576
  const TEXT = 'chunk-'.repeat(Math.ceil(60_000 / 6)).slice(0, 60_000)
  const REVISION = '2001'

  async function rigWithLongText(): Promise<Awaited<ReturnType<typeof makeRig>>> {
    return makeRig({
      hello: { limits: { inFlightRequests: 32 } },
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One' }],
        sessions: [
          {
            sessionId: 's-1',
            agentId: 'agent-1',
            workspaceId: 'ws-1',
            title: 'Share',
            historyRevision: '2000',
          },
        ],
        messages: [
          {
            messageId: 'm-1',
            revision: REVISION,
            role: 'assistant',
            status: 'success',
            parts: [{ kind: 'text', text: TEXT, external: true }],
          },
        ],
      },
    })
  }

  function textOf(result: unknown): string {
    const read = result as { messages: Array<{ parts: Array<{ content: string }> }> }
    return read.messages[0]!.parts[0]!.content
  }

  it('㉚a two reads of the same ref in flight walk it ONCE', async () => {
    const rig = await rigWithLongText()
    // Warm the parts cache first: the concurrent pair then measures the CONTENT
    // walk alone, instead of racing the session/parts round trips of a cold
    // read against the hold.
    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    const before = rig.fake.contentReadsServed()

    // The FIRST offset is held, and the second call starts only once the first
    // walk is OBSERVABLY in flight. A fixed hold alone would be a race dressed
    // as a test: a three-slice content can settle between the two calls, and
    // then the count proves nothing either way (tests/AGENTS.md: wait on a
    // predicate). The hold only has to outlast the microtask hops.
    rig.fake.delayContentReadAt('0', 800)
    const firstCall = rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    await waitFor(() => rig.fake.contentReadsInFlight() === 1, 3_000, 'the first walk to be in flight')
    const [first, second] = await Promise.all([
      firstCall,
      rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' }),
    ])
    expect(textOf(first)).toBe(TEXT)
    expect(textOf(second)).toBe(TEXT)
    // 3 = one walk. 6 = both walked, which is what this case exists to refuse.
    expect(rig.fake.contentReadsServed() - before).toBe(3)
    expect(TEXT.length).toBeGreaterThan(2 * SLICE)
  })

  // A PIN, not a #369 regression test: the exclusion it locks was added by #365
  // and only ever asserted in a comment until now. It sits beside ㉚a because it
  // is the same claim seen from the other side (what must NOT share a walk).
  it('㉚d a BUDGETED read never joins an unbudgeted one of the same ref (#365)', async () => {
    const rig = await rigWithLongText()
    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    const before = rig.fake.contentReadsServed()

    // One walk is in flight, unbudgeted. A wait answer's aggregate then projects
    // the SAME ref under an `AssemblyDeadline`, which is a clock only that
    // caller owns: joining would spend its window on another caller's content,
    // and let a stop its own budget never caused end its read. So it takes its
    // own walk, and the count says so.
    rig.fake.delayContentReadAt('0', 400)
    const plain = rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    await waitFor(() => rig.fake.contentReadsInFlight() === 1, 3_000, 'the unbudgeted walk')
    const budgeted = rig.call('cherry_wait', { device: 'dev-A', sessionId: 's-1' })
    await Promise.all([plain, budgeted])

    // 6 = two walks of three slices. 3 = the budgeted read joined.
    expect(rig.fake.contentReadsServed() - before).toBe(6)
  })

  it('㉚b a read that starts AFTER the first settled walks again', async () => {
    const rig = await rigWithLongText()
    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    // In flight ONLY, never a cache: the bytes are certified per read, and a
    // remembered Buffer would outlive the revision it was read at.
    expect(rig.fake.contentReadsServed()).toBe(6)
  })

  it('㉚c a shared walk fails for EVERY caller that joined it', async () => {
    const rig = await rigWithLongText()
    // RATE_LIMITED is the one RPC refusal that does NOT degrade to an
    // `unavailable` part, so it reaches both callers instead of being absorbed
    // by one of them.
    // Same shape as ㉚a, and the same warm-up: the failing slice is held until
    // the second caller has joined, so "both rejected" cannot be satisfied by
    // two independent walks.
    await rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    const before = rig.fake.contentReadsServed()
    rig.fake.delayContentReadAt('0', 800)
    rig.fake.failContentReadAt('0', { reason: 'RATE_LIMITED', message: 'shared walk is gone' })
    const firstCall = rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' })
    await waitFor(() => rig.fake.contentReadsInFlight() === 1, 3_000, 'the walk to be in flight')
    const settled = await Promise.allSettled([
      firstCall,
      rig.call('cherry_read', { device: 'dev-A', sessionId: 's-1' }),
    ])
    expect(settled.map((entry) => entry.status)).toEqual(['rejected', 'rejected'])
    // ONE walk, and the count proves it. The shared walk asks for its first
    // slice three times — the first attempt plus the two content-read retries
    // (spec §6.4) — so a shared walk is 3 requests; two walks would be 6.
    // Without this assertion the case proves only that both CALLS reject — a
    // per-caller walk hits the same failing offset and rejects with the same
    // words, so it would pass a broken implementation.
    expect(rig.fake.contentReadsServed() - before).toBe(3)
    for (const entry of settled) {
      expect((entry as PromiseRejectedResult).reason).toMatchObject({ message: expect.stringMatching(/shared walk is gone/i) })
    }
  })
})

// ---------------------------------------------------------------------------
// issue #469 T7: agent avatars on cherry_agents (protocol 0.14.0)
// ---------------------------------------------------------------------------

/** Two valid 1x1 PNGs (69 bytes each), so a saved avatar is a decodable image. */
const AVATAR_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP4z8AAAAMBAQD3A0FDAAAAAElFTkSuQmCC',
  'base64',
)
const OTHER_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mNg+M8AAAICAQBF9FLUAAAAAElFTkSuQmCC',
  'base64',
)

/** A valid PNG + its true sha256 digest, standing in for an avatar image. */
function avatarBytes(bytes: Buffer = AVATAR_PNG): { bytes: Buffer; digest: string } {
  return { bytes, digest: createHash('sha256').update(bytes).digest('hex') }
}

describe('issue #469 T7: cherry_agents includeAvatars', () => {
  it('⑲a includeAvatars reads the light avatar, saves it, and renders an image block', async () => {
    const { bytes, digest } = avatarBytes()
    const attachments = fakeAttachments()
    const llm = fakeLlm()
    const rig = await makeRig(
      {
        hello: { capabilities: { agentAvatarsVersion: 1 } },
        agent: {
          agents: [
            {
              agentId: 'agent-1',
              name: 'Agent One',
              avatar: { mediaType: 'image/png', lightDigest: digest },
            },
          ],
          avatars: { [digest]: { mediaType: 'image/png', bytes } },
        },
      },
      { attachments: attachments.service, llm },
    )

    const result = (await rig.call(
      'cherry_agents',
      { device: 'dev-A', includeAvatars: true },
      imageExec(),
    )) as { items: Array<{ agentId: string; avatarImage?: Record<string, unknown> }> }

    expect(result.items[0]!.avatarImage).toMatchObject({
      attachmentId: 'att-1',
      mediaType: 'image/png',
      bytes: bytes.length,
      width: 2,
      height: 3,
    })
    expect(rig.fake.methodCount('agent.avatars.read')).toBe(1)
    expect(rig.fake.readCallsFor('agent.avatars.read')[0]!['digest']).toBe(digest)
    const blocks = rig.render('cherry_agents', result)
    expect(blocks.filter((block) => block.type === 'image')).toHaveLength(1)
  })

  it('⑲b includeAvatars without the hello bit answers unsupported before any list call', async () => {
    const { bytes, digest } = avatarBytes()
    const rig = await makeRig(
      {
        agent: {
          agents: [
            { agentId: 'agent-1', name: 'Agent One', avatar: { mediaType: 'image/png', lightDigest: digest } },
          ],
          avatars: { [digest]: { mediaType: 'image/png', bytes } },
        },
      },
      { attachments: fakeAttachments().service, llm: fakeLlm() },
    )

    const answer = (await rig.call('cherry_agents', { device: 'dev-A', includeAvatars: true }, imageExec())) as Record<
      string,
      unknown
    >
    expect(answer['error']).toBe('unsupported')
    expect(rig.fake.methodCount('agent.agents.list')).toBe(0)
    expect(rig.fake.methodCount('agent.avatars.read')).toBe(0)
  })

  it('⑲c includeAvatars without a host attachment service answers unsupported before device work', async () => {
    const { bytes, digest } = avatarBytes()
    const rig = await makeRig({
      hello: { capabilities: { agentAvatarsVersion: 1 } },
      agent: {
        agents: [
          { agentId: 'agent-1', name: 'Agent One', avatar: { mediaType: 'image/png', lightDigest: digest } },
        ],
        avatars: { [digest]: { mediaType: 'image/png', bytes } },
      },
    })

    const answer = (await rig.call('cherry_agents', { device: 'dev-A', includeAvatars: true }, imageExec())) as Record<
      string,
      unknown
    >
    expect(answer['error']).toBe('unsupported')
    expect(rig.fake.methodCount('agent.agents.list')).toBe(0)
    expect(rig.fake.methodCount('agent.avatars.read')).toBe(0)
  })

  it('⑲d includeAvatars on a text-only route is refused before any avatar byte is fetched', async () => {
    const { bytes, digest } = avatarBytes()
    const rig = await makeRig(
      {
        hello: { capabilities: { agentAvatarsVersion: 1 } },
        agent: {
          agents: [
            { agentId: 'agent-1', name: 'Agent One', avatar: { mediaType: 'image/png', lightDigest: digest } },
          ],
          avatars: { [digest]: { mediaType: 'image/png', bytes } },
        },
      },
      { attachments: fakeAttachments().service, llm: fakeLlm(['text']) },
    )

    await expect(
      rig.call('cherry_agents', { device: 'dev-A', includeAvatars: true }, imageExec()),
    ).rejects.toThrow(/does not declare image input/)
    expect(rig.fake.methodCount('agent.avatars.read')).toBe(0)
  })

  it('⑲e a digest mismatch degrades that avatar, not the listing', async () => {
    const { digest } = avatarBytes()
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        hello: { capabilities: { agentAvatarsVersion: 1 } },
        agent: {
          agents: [
            { agentId: 'agent-1', name: 'Agent One', avatar: { mediaType: 'image/png', lightDigest: digest } },
          ],
          // Valid PNG bytes that do not hash to the digest the descriptor advertised.
          avatars: { [digest]: { mediaType: 'image/png', bytes: OTHER_PNG } },
        },
      },
      { attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_agents',
      { device: 'dev-A', includeAvatars: true },
      imageExec(),
    )) as { items: Array<{ avatarImage?: { unavailable?: string } }> }

    expect(typeof result.items[0]!.avatarImage?.unavailable).toBe('string')
    expect(attachments.saved).toHaveLength(0)
  })

  it('⑲f the per-call image budget omits avatars past the cap', async () => {
    const { bytes, digest } = avatarBytes()
    const attachments = fakeAttachments()
    const rig = await makeRig(
      {
        hello: { capabilities: { agentAvatarsVersion: 1 } },
        agent: {
          agents: [
            { agentId: 'agent-1', name: 'Agent One', avatar: { mediaType: 'image/png', lightDigest: digest } },
            { agentId: 'agent-2', name: 'Agent Two', avatar: { mediaType: 'image/png', lightDigest: digest } },
          ],
          avatars: { [digest]: { mediaType: 'image/png', bytes } },
        },
      },
      { engine: { readImagesPerCall: 1 }, attachments: attachments.service, llm: fakeLlm() },
    )

    const result = (await rig.call(
      'cherry_agents',
      { device: 'dev-A', includeAvatars: true },
      imageExec(),
    )) as {
      items: Array<{ avatarImage?: Record<string, unknown> }>
    }

    expect(result.items[0]!.avatarImage).toHaveProperty('attachmentId')
    expect(result.items[1]!.avatarImage).toEqual({ omitted: 'cap' })
    expect(rig.fake.methodCount('agent.avatars.read')).toBe(1)
  })

  it('⑲g without includeAvatars the listing is unchanged and needs no capability, store or image route', async () => {
    const { digest } = avatarBytes()
    const rig = await makeRig({
      agent: {
        agents: [{ agentId: 'agent-1', name: 'Agent One', avatar: { mediaType: 'image/png', lightDigest: digest } }],
      },
    })

    const result = (await rig.call('cherry_agents', { device: 'dev-A' })) as { items: Array<Record<string, unknown>> }
    expect(result.items).toHaveLength(1)
    expect(result.items[0]).not.toHaveProperty('avatarImage')
    expect(rig.fake.methodCount('agent.avatars.read')).toBe(0)
  })
})
