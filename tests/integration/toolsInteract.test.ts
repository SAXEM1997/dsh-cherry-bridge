import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDeviceIdentity } from '@cherrystudio/remote-transport'
import { DeviceStore } from '../../src/deviceStore.js'
import { DeviceConnection, TransportLostError } from '../../src/connection.js'
import type { DeviceState } from '../../src/connection.js'
import { JsonRpcRequestError } from '../../src/rpc/jsonRpcClient.js'
import { SessionSubscriptions } from '../../src/subscriptions.js'
import { registerCherryTools } from '../../src/tools.js'
import type {
  CherryToolDefinition,
  CherryToolEngineOptions,
  CherryToolsContext,
  CherryToolsDeps,
} from '../../src/tools.js'
import { FakeCherry } from '../loopback/fakeCherry.js'
import type { FakeCherryOptions, FakeInteractionRecord, FakeMessageRecord } from '../loopback/fakeCherry.js'

/**
 * Task 9 integration suite: the six INTERACTIVE `cherry_*` tools driven through
 * the REAL registration seam against a real loopback Noise-XX fake desktop.
 * Test numbering ①-⑮ mirrors the task brief's Step 1 scenarios.
 *
 * The rig is Task 8's, extended with the command face: every assertion runs
 * through the same literal-JSON-Schema definitions the host registry receives,
 * so the schema `required` assertions (⑦) read the production declaration
 * rather than a test-local copy.
 */

/** The protocol's own `text` ceiling, which `cherry_send` pre-validates. */
const TEXT_LIMIT = 32_768

/** A plain timer, used only to sequence an injection against a live run. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------------------
// Fake ctx.tools: a faithful stand-in for the host registry's `register`
// ---------------------------------------------------------------------------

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
  call(name: string, args?: Record<string, unknown>): Promise<unknown>
  /** Issue a raw RPC over the rig's own channel (wire-surface probes). */
  rawRequest(method: string, params: Record<string, unknown>): Promise<unknown>
  stop(): Promise<void>
}

const rigs: Rig[] = []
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

interface RigOptions {
  /** Local policy knobs (e.g. a shortened waiter poll) for the engine. */
  engine?: CherryToolEngineOptions
  /** Skip `connect()` so the device stays offline. */
  skipConnect?: boolean
  /** Extra paired devices to seed, so a display-name prefix can be ambiguous. */
  extraDevices?: Array<{ deviceId: string; displayName: string }>
  /** Shorten the reconnect backoff so a transport-loss test does not wait it out. */
  backoffInitialMs?: number
  /** Byte budget for one session's event buffer (`perSessionCacheBytes`). */
  subscriptionCacheBytes?: number
  /** Wire `watchDeviceState`, making `offline` run the engine's cache forget. */
  watchDeviceState?: boolean
}

async function makeRig(options: FakeCherryOptions = {}, rigOptions: RigOptions = {}): Promise<Rig> {
  const fake = new FakeCherry(options)
  const { host, port } = await fake.start()
  const identity = await createDeviceIdentity()
  const desktopIdentity = await fake.identityId
  const tmp = mkdtempSync(join(tmpdir(), 'cherry-tools-interact-'))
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
      // A loopback peer is back immediately; the production backoff would make
      // every reconnect assertion wait a second per attempt.
      ...(rigOptions.backoffInitialMs === undefined ? {} : { backoffInitialMs: rigOptions.backoffInitialMs }),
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
      ...(rigOptions.subscriptionCacheBytes === undefined
        ? {}
        : { perSessionCacheBytes: rigOptions.subscriptionCacheBytes }),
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
    // OFF by default: wiring `watchDeviceState` makes every `offline` transition
    // run the engine's `#forgetDevice` (session/interaction caches dropped,
    // remembered command bodies KEPT — the #117/#118 policy). ⑪i turns it on
    // because its discrimination depends on exactly that seam; the rest of the
    // suite predates it and stays on the historical no-watch behaviour.
    ...(rigOptions.watchDeviceState === true
      ? { watchDeviceState: (target: string, cb: (state: DeviceState) => void) => connections.get(target)?.onState(cb) }
      : {}),
    pair: async () => {
      throw new Error('pairing is not exercised by the interactive suite')
    },
    evict: () => {
      throw new Error('the interactive suite never evicts')
    },
  }
  registerCherryTools(ctx, deps, rigOptions.engine ?? {})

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
    call: (name, args = {}) => tool(name).execute(args),
    rawRequest: (method, params) => connect('dev-A').rpc.request(method, params),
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

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

/** The one session every scenario drives. */
const SESSION = {
  // `historyRevision` doubles as the session's IDLE revision (an idle peer
  // reports one), and the fake MUTATES the fixture it is given — so a test that
  // moves the session hands it `{ ...SESSION }`, never this object.
  historyRevision: '1',
  sessionId: 's-1',
  agentId: 'agent-1',
  workspaceId: 'ws-1',
  title: 'Hello',
}

const AGENT = { agentId: 'agent-1', name: 'Agent One' }

/** A question interaction with TWO questions — the multi-key answer contract. */
function questionInteraction(overrides: Partial<FakeInteractionRecord> = {}): FakeInteractionRecord {
  return {
    interactionId: 'i-question',
    revision: '7',
    executionId: 'exec-9',
    toolCallId: 'call-1',
    status: 'pending',
    summary: 'The agent needs two answers',
    kind: 'question',
    input: {
      questions: [
        { question: 'Which database?', options: [{ label: 'postgres' }, { label: 'sqlite' }] },
        { question: 'Which region?', options: [{ label: 'eu' }, { label: 'us' }] },
      ],
    },
    ...overrides,
  }
}

/** A decision (approval) interaction. */
function decisionInteraction(overrides: Partial<FakeInteractionRecord> = {}): FakeInteractionRecord {
  return {
    interactionId: 'i-decision',
    revision: '3',
    executionId: 'exec-9',
    toolCallId: 'call-2',
    status: 'pending',
    summary: 'Approve: rm -rf /tmp/build',
    kind: 'decision',
    ...overrides,
  }
}

/** The assistant message a completed run leaves behind. */
function terminalMessage(text: string, parts?: FakeMessageRecord['parts']): FakeMessageRecord {
  return {
    messageId: 'm-assistant',
    revision: '1',
    role: 'assistant',
    status: 'success',
    parts: parts ?? [{ kind: 'text', text }],
  }
}

/** The peer error a rejected tool call surfaces, or undefined when it resolved. */
async function rejectionOf(promise: Promise<unknown>): Promise<JsonRpcRequestError | undefined> {
  try {
    await promise
    return undefined
  } catch (error) {
    if (error instanceof JsonRpcRequestError) return error
    throw error
  }
}

/**
 * The execution the run adopted. The peer stamps its OWN executionId onto a
 * pushed interaction, so the value the cache holds is the live one — asserted
 * by reading it back from the send's receipt rather than hardcoding the
 * fixture's.
 */
function softExecutionId(rig: Rig): string {
  const accepted = rig.fake.commandCallsFor('agent.messages.send')
  expect(accepted).toHaveLength(1)
  return String(rig.fake.receiptFor(String(accepted[0]!['commandId']))?.['executionId'])
}

describe('interactive cherry tools over a real loopback channel', () => {
  // -------------------------------------------------------------------------
  // ① cherry_create
  // -------------------------------------------------------------------------

  it('①a cherry_create refuses a call that specifies no workspace form at all', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })

    // The protocol declares TWO union branches, both requiring a workspace
    // selection, and there is no "unspecified" form: the tool must refuse in
    // band rather than pick an implicit default.
    const result = (await rig.call('cherry_create', {
      device: 'dev-A',
      agentId: 'agent-1',
    })) as { error?: string }

    expect(result.error).toBeDefined()
    // The refusal is a PRE-WIRE verdict: no command reached the peer.
    expect(rig.fake.commandCallsFor('agent.sessions.create')).toHaveLength(0)
  })

  it('①b cherry_create maps workspaceId to the registered branch and reads the identity back with sessions.get', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })

    const result = (await rig.call('cherry_create', {
      device: 'dev-A',
      agentId: 'agent-1',
      workspaceId: 'ws-1',
      title: 'Fresh chat',
    })) as { sessionId: string; workspaceId?: string; workspaceKind?: string }

    // The receipt carries ONLY the sessionId (protocol `result:{sessionId}`):
    // any workspace identity must come from the second call.
    const calls = rig.fake.commandCallsFor('agent.sessions.create')
    expect(calls).toHaveLength(1)
    expect(calls[0]!['workspaceId']).toBe('ws-1')
    expect(calls[0]!['workspace']).toBeUndefined()
    expect(typeof calls[0]!['commandId']).toBe('string')
    expect(result.workspaceId).toBe('ws-1')
    expect(result.workspaceKind).toBe('registered')
    // The two-step read-back really happened.
    expect(rig.fake.readCallsFor('agent.sessions.get').length).toBeGreaterThanOrEqual(1)
  })

  it('①c cherry_create maps workspace:"system" to the system branch and reads its kind back', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })

    const result = (await rig.call('cherry_create', {
      device: 'dev-A',
      agentId: 'agent-1',
      workspace: 'system',
    })) as { sessionId: string; workspaceKind?: string }

    const calls = rig.fake.commandCallsFor('agent.sessions.create')
    expect(calls).toHaveLength(1)
    // The registered branch's `workspaceId` is ABSENT; the discriminant forms
    // are mutually exclusive.
    expect(calls[0]!['workspaceId']).toBeUndefined()
    expect(calls[0]!['workspace']).toEqual({ kind: 'system' })
    // The system workspace's identity is only observable through the read-back.
    expect(result.workspaceKind).toBe('system')
  })

  it('①d a peer with NO system workspace fails the delegation — the gap #263 cannot close here', async () => {
    // The fake accepted a system workspace unconditionally until #263 gave it a
    // switch, which is why the panel could store a configuration that cannot
    // work and nothing noticed. This case pins the failure at the place it
    // really happens: `agent.sessions.create`, far from the settings page.
    //
    // It is deliberately NOT a promise that the delegation recovers. #263 makes
    // the page refuse to OFFER the combination and shows an existing one as the
    // contradiction it is; the saved document still fails here, and a case that
    // went green would mean someone changed that without saying so.
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], systemWorkspace: false, refuseSystemWorkspace: true },
    })

    // It THROWS rather than answering a verdict, which is the second half of why
    // this path went unnoticed: the settings page's save succeeded, the assembly
    // reported `ready`, and the operator's first real delegation raised from
    // inside a tool call.
    await expect(
      rig.call('cherry_create', { device: 'dev-A', agentId: 'agent-1', workspace: 'system' }),
    ).rejects.toThrow('System workspace is not available')
  })

  // -------------------------------------------------------------------------
  // ② cherry_send: terminal aggregation, including a {ref} part
  // -------------------------------------------------------------------------

  it('② cherry_send waits for the terminal execution and aggregates the assistant text, resolving {ref} parts', async () => {
    // 30 KiB is above the peer's inline limit, so the part travels as a {ref}
    // and its bytes exist only behind agent.content.read.
    const big = 'B'.repeat(30 * 1024)
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('', [
          { kind: 'text', text: 'done:' },
          { kind: 'text', text: big },
        ]),
      },
    })

    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'hello',
      timeoutMs: 5_000,
    })) as { status: string; text: string; executionId?: string }

    expect(result.status).toBe('completed')
    // The aggregated text carries BOTH parts, and the 30 KiB one came back
    // through the externalized path — not as an empty placeholder.
    expect(result.text).toContain('done:')
    expect(result.text).toContain(big)

    // The externalized read really happened over the wire.
    expect(rig.fake.readCallsFor('agent.content.read').length).toBeGreaterThanOrEqual(1)
    for (const call of rig.fake.readCallsFor('agent.content.read')) {
      expect(call['maxBytes'] as number).toBeLessThanOrEqual(24 * 1024)
    }
  })

  it('②b cherry_send passes expectedIdleRevision from the subscription cache, not from the caller', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], terminalMessage: terminalMessage('ok') },
    })

    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'hi', timeoutMs: 5_000 })

    const calls = rig.fake.commandCallsFor('agent.messages.send')
    expect(calls).toHaveLength(1)
    // The revision is a numeric string drawn from the session snapshot; the
    // caller supplied no such parameter.
    expect(calls[0]!['expectedIdleRevision']).toBe('1')
    expect(typeof calls[0]!['commandId']).toBe('string')
    expect(calls[0]!['text']).toBe('hi')
  })

  // -------------------------------------------------------------------------
  // ③ soft terminal: send → interaction.updated → respond → cherry_wait
  // -------------------------------------------------------------------------

  it('③ a pending question turns the wait into a SOFT terminal, and cherry_wait resumes to the real one', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        pushInteractionOnRun: questionInteraction(),
      },
    })

    // The peer pushes the interaction instead of a terminal execution.
    const soft = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'ask me',
      timeoutMs: 5_000,
    })) as { status: string; kind?: string; interactionId?: string; summary?: string }

    expect(soft.status).toBe('awaiting-interaction')
    // The soft terminal is LABELLED with the interaction kind.
    expect(soft.kind).toBe('question')
    expect(soft.interactionId).toBe('i-question')
    expect(soft.summary).toBe('The agent needs two answers')

    // The three staleness parameters come from the CACHE, not the caller.
    const answer = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      response: { kind: 'answer', answers: { 'Which database?': 'postgres', 'Which region?': 'eu' } },
    })) as { status: string }
    expect(answer.status).toBe('applied')

    const respondCalls = rig.fake.commandCallsFor('agent.interactions.respond')
    expect(respondCalls).toHaveLength(1)
    expect(respondCalls[0]!['expectedRevision']).toBe('7')
    // The execution is the LIVE run the interaction was pushed for (the peer
    // stamps its own executionId, overwriting the fixture's) — read from the
    // cache, never from the caller.
    expect(respondCalls[0]!['expectedExecutionId']).toBe(softExecutionId(rig))
    expect(typeof respondCalls[0]!['inputDigest']).toBe('string')
    expect(respondCalls[0]!['inputDigest']).toHaveLength(64)

    // The interaction is settled: a resumed wait must NOT re-report it as
    // pending, and an empty session returns the current snapshot at once.
    const resumed = (await rig.call('cherry_wait', {
      device: 'dev-A',
      sessionId: 's-1',
      timeoutMs: 1_000,
    })) as { status: string }
    expect(['completed', 'idle']).toContain(resumed.status)
  })

  // -------------------------------------------------------------------------
  // ④ approve-on-question: the COMMAND RECEIPT surface
  // -------------------------------------------------------------------------

  it('④ approving a question is refused by a COMMAND RECEIPT with the fixed message, while deny is accepted', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], interactions: [questionInteraction()] },
    })

    const approve = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      decision: 'approve',
    })) as { status: string; error?: { reason: string; message: string } }

    // TWO SURFACES, asserted separately: this is a command RECEIPT, not an RPC
    // error — the call RESOLVED with a rejected receipt.
    expect(approve.status).toBe('rejected')
    expect(approve.error?.reason).toBe('CONFLICT')
    expect(approve.error?.message).toBe('Question requires answers')

    // deny is the sanctioned fallback for a question: the peer accepts it.
    const deny = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      decision: 'deny',
    })) as { status: string }
    expect(deny.status).toBe('applied')
  })

  // -------------------------------------------------------------------------
  // ⑤ text length pre-validation
  // -------------------------------------------------------------------------

  it('⑤ cherry_send rejects a 40k text BEFORE any wire call', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], terminalMessage: terminalMessage('ok') },
    })

    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'x'.repeat(40_000),
      timeoutMs: 5_000,
    })) as { error?: string; limit?: number }

    expect(result.error).toBeDefined()
    expect(result.limit).toBe(TEXT_LIMIT)
    // Pre-validation means NO command was ever issued.
    expect(rig.fake.commandCallsFor('agent.messages.send')).toHaveLength(0)
  })

  it('⑤b cherry_send accepts exactly the protocol ceiling', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], terminalMessage: terminalMessage('ok') },
    })

    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'y'.repeat(TEXT_LIMIT),
      timeoutMs: 5_000,
    })) as { status: string }

    expect(result.status).toBe('completed')
    expect(rig.fake.commandCallsFor('agent.messages.send')).toHaveLength(1)
  })

  // -------------------------------------------------------------------------
  // ⑥ timeout is NOT a failure
  // -------------------------------------------------------------------------

  it('⑥ a 1s timeout returns partial content plus a resume cursor instead of failing', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        // The run has ALREADY produced a partial assistant message when the
        // window elapses: a timeout must hand that back rather than discard it.
        messages: [
          {
            messageId: 'm-partial',
            revision: '1',
            role: 'assistant',
            status: 'pending',
            parts: [{ kind: 'text', text: 'here is the first half' }],
          },
        ],
        terminalMessage: terminalMessage('never arrives in time'),
        // The run's terminal event lands far beyond the caller's window.
        runDelayMs: 30_000,
      },
    })

    const started = Date.now()
    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'slow',
      timeoutMs: 1_000,
    })) as { status: string; cursor?: { seq?: string }; text?: string; messages?: unknown[] }
    const elapsed = Date.now() - started

    // NOT a failure: the call RESOLVED.
    expect(result.status).toBe('timeout')
    // The wait genuinely ran its window and then gave up — it did not hang.
    expect(elapsed).toBeGreaterThanOrEqual(900)
    expect(elapsed).toBeLessThan(10_000)
    // The partial content produced so far is INCLUDED.
    expect(result.text).toContain('here is the first half')
    expect(result.messages?.length).toBeGreaterThanOrEqual(1)
    // The caller can continue from here.
    expect(result.cursor).toBeDefined()
    expect(typeof result.cursor?.seq).toBe('string')
  })

  // -------------------------------------------------------------------------
  // ⑦ cherry_cancel's REQUIRED parameter
  // -------------------------------------------------------------------------

  it('⑦ cherry_cancel declares expectedExecutionId as required in the REGISTERED schema', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })

    const definition = rig.tool('cherry_cancel')
    // The host's literal-schema validation layer is what intercepts a missing
    // parameter — so the assertion is on the DECLARATION, not on a runtime
    // error thrown inside the tool body.
    expect(definition.parameters.required).toContain('expectedExecutionId')
    expect(definition.parameters.required).toContain('device')
    expect(definition.parameters.required).toContain('sessionId')
    expect(Object.keys(definition.parameters.properties)).toContain('expectedExecutionId')
  })

  it('⑦b cherry_cancel takes the active execution from the subscription cache and cancels it', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [{ ...SESSION, activeExecutionId: 'exec-live' }] },
    })

    // Prime the subscription cache: the active execution arrives with the
    // session snapshot the cache is built from.
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })

    const result = (await rig.call('cherry_cancel', { device: 'dev-A', sessionId: 's-1' })) as {
      status: string
      executionId?: string
    }

    expect(result.status).toBe('applied')
    const calls = rig.fake.commandCallsFor('agent.executions.cancel')
    expect(calls).toHaveLength(1)
    // The id came from the cache, never from the caller.
    expect(calls[0]!['expectedExecutionId']).toBe('exec-live')
  })

  it('⑦c cherry_cancel refuses a caller-supplied execution the cache does not hold', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [{ ...SESSION, activeExecutionId: 'exec-live' }] },
    })
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })

    const result = (await rig.call('cherry_cancel', {
      device: 'dev-A',
      sessionId: 's-1',
      expectedExecutionId: 'exec-stale',
    })) as { error?: string; expectedExecutionId?: string }

    // A stale caller is told what the cache holds instead of cancelling
    // whatever happens to be running now.
    expect(result.error).toBe('execution-mismatch')
    expect(result.expectedExecutionId).toBe('exec-live')
    expect(rig.fake.commandCallsFor('agent.executions.cancel')).toHaveLength(0)
  })

  // -------------------------------------------------------------------------
  // ⑧ cherry_interactions: the peer's full set, filtered CLIENT-side
  // -------------------------------------------------------------------------

  it('⑧ cherry_interactions filters the peer\'s FULL set down to pending, and an all-answered session yields an empty array', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        interactions: [
          questionInteraction({ interactionId: 'i-pending', status: 'pending', revision: '2' }),
          decisionInteraction({ interactionId: 'i-approved', status: 'approved', revision: '4' }),
          decisionInteraction({ interactionId: 'i-denied', status: 'denied', revision: '5' }),
          decisionInteraction({ interactionId: 'i-expired', status: 'expired', revision: '6' }),
        ],
      },
    })

    const result = (await rig.call('cherry_interactions', {
      device: 'dev-A',
      sessionId: 's-1',
    })) as { items: Array<{ interactionId: string; kind?: string; summary?: string }> }

    // The PEER returned all four (the real `interactionsOf` merges and never
    // filters); only the pending one survives the plugin-side filter.
    expect(result.items.map((item) => item.interactionId)).toEqual(['i-pending'])
    expect(result.items[0]!.kind).toBe('question')
    expect(result.items[0]!.summary).toBe('The agent needs two answers')

    // The peer was really asked for the whole set — at the byte-safe page
    // clamp (2/page) that is two pages, walked to completion.
    expect(rig.fake.commandCallsFor('agent.interactions.list')).toHaveLength(2)

    // Now every interaction is answered: the pending filter yields EMPTY.
    rig.fake.setInteractionStatus('i-pending', 'approved')
    const empty = (await rig.call('cherry_interactions', {
      device: 'dev-A',
      sessionId: 's-1',
    })) as { items: unknown[] }
    expect(empty.items).toEqual([])
  })

  // -------------------------------------------------------------------------
  // ⑨ cherry_wait on an idle session
  // -------------------------------------------------------------------------

  it('⑨ cherry_wait on a session with no in-flight execution returns the current snapshot AT ONCE', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })

    const started = Date.now()
    const result = (await rig.call('cherry_wait', {
      device: 'dev-A',
      sessionId: 's-1',
      timeoutMs: 30_000,
    })) as { status: string }
    const elapsed = Date.now() - started

    // `idle` — an ANSWER, not an error and not a 30s park.
    expect(result.status).toBe('idle')
    expect(elapsed).toBeLessThan(2_000)
    // No events reached the subscription, so neither the layer's flow-control
    // ack (issue #212) nor an explicit one had anything to report.
    expect(rig.fake.ackCalls).toHaveLength(0)
  })

  it('⑨b cherry_wait declares the 120000 default in its schema, and an omitted timeoutMs on an idle session still returns at once', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })
    const definition = rig.tool('cherry_wait')
    // The tool accepts timeoutMs and the brief pins the default at 120000.
    expect(Object.keys(definition.parameters.properties)).toContain('timeoutMs')
    expect(JSON.stringify(definition.parameters)).toContain('120000')

    // The default must NEVER be waited for on an idle session: the empty-session
    // answer is immediate, so the 120000 window is never entered at all.
    const started = Date.now()
    const result = (await rig.call('cherry_wait', { device: 'dev-A', sessionId: 's-1' })) as {
      status: string
    }
    expect(result.status).toBe('idle')
    expect(Date.now() - started).toBeLessThan(1_000)
  })

  // -------------------------------------------------------------------------
  // ⑩ the CONFLICT RPC surface (distinct from ④'s receipt surface)
  // -------------------------------------------------------------------------

  it('⑩ a duplicate subscription is an RPC ERROR, the other of the two CONFLICT surfaces', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })

    // Prime a live subscription for the session.
    const first = (await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })) as {
      events: unknown[]
    }
    expect(first.events).toEqual([])
    expect(rig.fake.subscriptions.filter((entry) => entry.phase === 'active')).toHaveLength(1)

    // The same session's subscribe, issued RAW at the peer while the first is
    // still active: the protocol's CONFLICT. Asserting it here pins the RPC
    // surface explicitly, so ④'s command-receipt surface cannot be confused
    // with it (spec §6: the two must be told apart).
    const before = rig.fake.subscribeCalls.length
    const error = await rejectionOf(rig.rawRequest('agent.sessions.subscribe', { sessionId: 's-1' }))
    expect(error).toBeDefined()
    expect((error!.data as { reason?: string }).reason).toBe('CONFLICT')
    // The peer RECORDED the refusal as an error-mode subscribe attempt.
    const attempts = rig.fake.subscribeCalls
    expect(attempts.length).toBe(before + 1)
    expect(attempts[attempts.length - 1]!.mode).toBe('error')
    expect(attempts[attempts.length - 1]!.reason).toBe('CONFLICT')

    // The TOOL path itself never provokes it: a second cherry_events leaves the
    // subscription count unchanged rather than re-subscribing into CONFLICT.
    const afterConflict = rig.fake.subscribeCalls.length
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })
    expect(rig.fake.subscribeCalls.length).toBe(afterConflict)
  })

  // -------------------------------------------------------------------------
  // ⑪ IDEMPOTENCY_CONFLICT passthrough
  // -------------------------------------------------------------------------

  it('⑪ reusing a commandId with a different body is refused with IDEMPOTENCY_CONFLICT', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], terminalMessage: terminalMessage('ok') },
    })

    // Two SENDS under one id, with different text: the peer's ledger accepts
    // the first and refuses the second. The tool must not retry its way around
    // it, and the failure must reach the caller unwrapped.
    const first = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'first body',
      commandId: 'cmd-shared',
      wait: false,
    })) as { commandId: string }
    expect(first.commandId).toBe('cmd-shared')

    const error = await rejectionOf(
      rig.call('cherry_send', {
        device: 'dev-A',
        sessionId: 's-1',
        text: 'a DIFFERENT body',
        commandId: 'cmd-shared',
        wait: false,
      }),
    )
    expect(error).toBeDefined()
    expect((error!.data as { reason?: string }).reason).toBe('IDEMPOTENCY_CONFLICT')
    // The §6 HINT rides along on the message, so the caller is told the one
    // thing that makes a retry work (a fresh id) instead of retrying the same
    // body under the same id forever. The REASON and the structured data are
    // untouched — only the prose grew.
    expect(error!.message.toLowerCase()).toContain('regenerate the commandid')
    expect(error!.message.toLowerCase()).toContain('never reuse')
  })

  it('⑪b the IDEMPOTENCY_CONFLICT hint never replaces the peer failure currency', async () => {
    // The hint must not become a translation: a caller branching on
    // `instanceof JsonRpcRequestError` and on `data.reason` must see exactly
    // what the peer sent, for the hinted failure as much as any other.
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], terminalMessage: terminalMessage('ok') },
    })

    await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'first body',
      commandId: 'cmd-currency',
      wait: false,
    })
    const error = await rejectionOf(
      rig.call('cherry_send', {
        device: 'dev-A',
        sessionId: 's-1',
        text: 'changed body',
        commandId: 'cmd-currency',
        wait: false,
      }),
    )

    expect(error).toBeInstanceOf(JsonRpcRequestError)
    expect((error!.data as { reason?: string }).reason).toBe('IDEMPOTENCY_CONFLICT')
    // The peer's own message survives as a PREFIX: the hint is appended, not
    // substituted.
    expect(error!.message).toMatch(/^Command body differs from the recorded command/)
  })

  // -------------------------------------------------------------------------
  // ⑪c-⑪f LOST-REPLY recovery (issue #115)
  //
  // A command's recovery path is receipts: a reply lost on the wire is answered
  // by re-sending under the ORIGINAL `commandId`, and the desktop's ledger
  // replays the recorded receipt. `cherry_send` broke that promise, because its
  // body carries a DERIVED field (`expectedIdleRevision`) whose value moves
  // with every successful send: the retry quoted a fresh baseline, the body
  // differed from the recorded one, and the peer answered IDEMPOTENCY_CONFLICT
  // — on the one path where the caller cannot tell what already landed.
  //
  // The invariant these tests pin: a caller-supplied `commandId` replays the
  // EXACT body it was first minted with, and genuinely different arguments are
  // refused LOCALLY (no wire call at all) rather than laundered through it.
  // -------------------------------------------------------------------------

  it('⑪c a same-id retry after a lost reply replays the ORIGINAL receipt instead of a second message', async () => {
    // THE LOST-REPLY SHAPE. The fixture starts the session BUSY — a run already
    // in flight, which is the state a lost reply leaves behind — so the first
    // send baselines its `expectedIdleRevision` from the peer's snapshot, and a
    // second snapshot taken after the session moves (below) carries a DIFFERENT
    // value. That is the whole mechanism of the bug: a retry that derives its
    // own baseline cannot quote the body the first attempt sent.
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION, activeExecutionId: 'exec-already-running' }],
        terminalMessage: terminalMessage('ok'),
        // The gate is OFF: the retry must be judged on the BODY it quotes, not
        // pre-empted by "Session is busy".
        sendEnforcesIdleRevision: false,
      },
    })

    // SEND #1 — the reply that the caller is about to "lose".
    const first = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'only once',
      commandId: 'cmd-lost-reply',
      wait: false,
    })) as { commandId: string; status: string; executionId?: string }
    expect(first.commandId).toBe('cmd-lost-reply')
    expect(first.status).toBe('applied')

    // THE SESSION MOVES ON UNDER THE REMEMBERED BODY, through a write path a
    // caller really does drive: `cherry_cancel` publishes the peer's session
    // snapshot, revision included (issue #1's idle-write-back). A retry that
    // DERIVES its baseline now quotes the new value under the SAME id — a body
    // the peer has never recorded, which this fixture's gate would ACCEPT.
    rig.fake.setSessionRevision('s-1', '2')
    const cancelled = (await rig.call('cherry_cancel', {
      device: 'dev-A',
      sessionId: 's-1',
      expectedExecutionId: 'exec-not-the-cached-one',
    })) as { error?: string }
    // `cherry_cancel` is documented to publish the peer's snapshot revision —
    // and here it is answered with the peer's cached execution, not a cancel.
    expect(cancelled.error).toBe('execution-mismatch')

    // THE LOST REPLY: the caller re-sends the identical command under its id.
    const replay = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'only once',
      commandId: 'cmd-lost-reply',
      wait: false,
    })) as { commandId: string; status: string; executionId?: string }

    // THE ORIGINAL RECEIPT: same id and the SAME run.
    expect(replay.commandId).toBe('cmd-lost-reply')
    expect(replay.executionId).toBe(first.executionId)
    expect(rig.fake.receiptFor('cmd-lost-reply')?.['executionId']).toBe(first.executionId)

    // ...because the wire call was a REPLAY: the body was ASSEMBLED again — the
    // ORIGINAL `expectedIdleRevision` included — and the ledger answered with
    // the receipt it already had instead of applying a second command. The
    // fixture's gate is OFF, so a drifted body would have been ACCEPTED: a
    // second execution, a second message in the chat.
    const sendCalls = rig.fake.commandCallsFor('agent.messages.send')
    expect(sendCalls).toHaveLength(2)
    expect(sendCalls[1]).toEqual(sendCalls[0])
    expect(rig.fake.admittedCommands.size).toBe(1)
    // No SECOND run was ever driven: the ledger's answer is the RECEIPT, the
    // peer never reaches its handler, and the only execution it ever reports is
    // send #1's own.
    expect(new Set(rig.fake.executionUpdates.map((entry) => entry.executionId))).toEqual(
      new Set([first.executionId]),
    )
  })

  it('⑪d the same id with DIFFERENT arguments is refused locally, before any wire call', async () => {
    // The gate is OFF on purpose: a forwarded body would be ACCEPTED by this
    // peer, so "something reached the wire" is visible as an extra command no
    // matter what the peer would have answered. With the gate on, both paths
    // end in the same IDEMPOTENCY_CONFLICT and only the wire counter could tell
    // them apart — which is still what is asserted, on a fixture where the
    // difference is unmistakable.
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('ok'),
        sendEnforcesIdleRevision: false,
      },
    })

    await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'the recorded body',
      commandId: 'cmd-differs',
      wait: false,
    })
    const before = rig.fake.commandCallsFor('agent.messages.send').length

    const error = await rejectionOf(
      rig.call('cherry_send', {
        device: 'dev-A',
        sessionId: 's-1',
        text: 'a GENUINELY different body',
        commandId: 'cmd-differs',
        wait: false,
      }),
    )

    // The repo's existing idempotency wording, verbatim: a caller must not have
    // to learn a second vocabulary for one condition.
    expect(error).toBeInstanceOf(JsonRpcRequestError)
    expect((error!.data as { reason?: string }).reason).toBe('IDEMPOTENCY_CONFLICT')
    expect(error!.message).toMatch(/^Command body differs from the recorded command/)
    expect(error!.message.toLowerCase()).toContain('regenerate the commandid')
    // NOTHING reached the peer.
    expect(rig.fake.commandCallsFor('agent.messages.send')).toHaveLength(before)
  })

  it('⑪f a same-id send with the same arguments replays its body; with different ones it is refused locally', async () => {
    // The memory is read THROUGH the peer's ledger, so what a retry replays is
    // always a body the peer can recognise. A caller-supplied id is remembered
    // once it has been ISSUED — a second call under the same id AND the same
    // arguments replays the first body verbatim, one wire call, one command.
    // A call under that id with DIFFERENT arguments is refused LOCALLY, with no
    // wire call.
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('ok'),
        sendEnforcesIdleRevision: false,
      },
    })
    const sendBody = (commandId: string, text: string): Promise<unknown> =>
      rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text, commandId, wait: false })

    await sendBody('cmd-A', 'body A')
    await sendBody('cmd-A', 'body A')
    const remembered = rig.fake.commandCallsFor('agent.messages.send').filter((call) => call['commandId'] === 'cmd-A')
    expect(remembered).toHaveLength(2)
    expect(remembered[1]).toEqual(remembered[0])

    // Different arguments under the same id: refused before any wire call.
    const before = rig.fake.commandCallsFor('agent.messages.send').length
    const refused = await rejectionOf(sendBody('cmd-A', 'a different body'))
    expect(refused?.message).toMatch(/^Command body differs from the recorded command/)
    expect(rig.fake.commandCallsFor('agent.messages.send')).toHaveLength(before)
  })

  it('⑪g a reply LOST ON THE WIRE is recovered by a same-id retry after the reconnect (issue #115)', async () => {
    // THE HEADLINE SCENARIO: the peer APPLIED the command and the transport died
    // before the reply reached us. The caller cannot tell whether it landed, so
    // the only recovery is re-sending the ORIGINAL body under the original id
    // and letting the ledger replay its receipt.
    //
    // That only works if the body was remembered BEFORE the command was issued.
    // A reply lost on the wire is not a verdict, so nothing about the outcome is
    // known when it happens — and by the time the caller retries the session has
    // usually MOVED (the lost command's own run settles, or anything else writes
    // to it). A retry that DERIVED its baseline then quotes a body the ledger
    // never recorded.
    const rig = await makeRig(
      {
        agent: {
          agents: [AGENT],
          sessions: [{ ...SESSION }, { ...SESSION, sessionId: 's-2' }],
          terminalMessage: terminalMessage('only once'),
          // The peer is faithful: it gates admission on the revision. That is
          // what makes a DERIVED retry visible — it is refused, and all the
          // engine can do with a refusal is its one self-heal, under a fresh
          // uuid. A REPLAYED original body needs no heal at all.
          sendEnforcesIdleRevision: true,
          // The lost command's run settles a moment after the drop — while the
          // caller is reconnecting.

          // Short enough to land inside the reconnect.
          runDelayMs: 150,
        },
      },
      {
        backoffInitialMs: 20,
        // The revision cache holds ONE session, so the send's own snapshot of
        // s-1 is EVICTED by the time the retry runs — it must either REPLAY the
        // remembered body or DERIVE one from the peer.
        engine: { cacheEntriesPerDevice: 1 },
      },
    )
    // PRIME the session's subscription over the pool's live connection, so the
    // send's own `#ensureSubscription` does not race the drop below.
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })

    // THE REPLY IS LOST AFTER THE HANDLER RAN: the peer applies the command
    // (its ledger records it) and the answer's frame is never written because
    // the link dies at that instant. A hook that fired on ARRIVAL would model a
    // command the peer never saw — nothing in the ledger, and a retry that is a
    // plain first command.
    rig.fake.loseNextReply('agent.messages.send', () => {
      rig.fake.dropConnections()
    })
    const lost = await rig
      .call('cherry_send', {
        device: 'dev-A',
        sessionId: 's-1',
        text: 'only once',
        commandId: 'lost-reply-id',
        wait: false,
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      )
    // A command is never replayed by the transport: the loss is the answer.
    expect(lost).toBeInstanceOf(TransportLostError)
    // ...and the peer really did apply it: this is a lost REPLY, not a lost
    // request. The ledger holds the receipt the caller never saw.
    expect(rig.fake.receiptFor('lost-reply-id')?.['status']).toBe('applied')

    // The link comes back on its own (the pooled instance backs off and
    // re-establishes); the retry is the caller's move, not the transport's.
    await vi.waitFor(() => expect(rig.fake.connectedClients).toBe(1), { timeout: 5_000 })

    // The run the lost command started SETTLES while the caller is still
    // reconnecting: the peer's revision advances and the session returns to
    // idle (`activeExecutionId` cleared). The caller's view went blind with the
    // link, so nothing tells it.
    await vi.waitFor(() => expect(rig.fake.activeExecutionId).toBeUndefined(), { timeout: 5_000 })
    // The revision cache holds ONE session (injected above), and a SECOND
    // session's snapshot EVICTS s-1's. The evicting write is a SEND, not merely
    // a subscription: the session caches are sized and ordered by `#remember`,
    // which only a snapshot-bearing tool call reaches. So s-1's cached baseline
    // is gone when the retry arrives, and the retry must either REPLAY the
    // remembered body or DERIVE one from the peer.
    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-2', text: 'elsewhere', wait: false })
    // ...and the peer's revision moved while the caller was not looking.
    rig.fake.setSessionRevision('s-1', '7')
    const before = rig.fake.commandCallsFor('agent.messages.send').length

    // THE CALLER'S RETRY — same id, same text.
    const replay = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'only once',
      commandId: 'lost-reply-id',
      wait: false,
    })) as { commandId: string; status: string; executionId?: string }

    // THE ORIGINAL RECEIPT, under the CALLER'S id: the ledger answered with the
    // receipt it already had, under its original execution id.
    expect(replay.commandId).toBe('lost-reply-id')
    expect(replay.status).toBe('applied')
    expect(replay.executionId).toBe(rig.fake.receiptFor('lost-reply-id')?.['executionId'])

    // TWO arrivals under the CALLER'S id — the lost request, then the retry —
    // and exactly ONE applied command: the retry replayed a body the ledger
    // already held. (`s-2`'s eviction send above is a different id and cannot
    // mask this.)
    const sends = rig.fake.commandCallsFor('agent.messages.send')
    const ours = sends.filter((send) => send['commandId'] === 'lost-reply-id')
    expect(ours).toHaveLength(2)
    expect(ours[1]).toEqual(ours[0])
    expect(rig.fake.admittedCommands.size).toBe(2)
    // NO SELF-HEAL, and therefore no second run: a retry whose body had to be
    // DERIVED after the session moved is refused as a stale admission, and the
    // heal's fresh-uuid attempt is the only send that would carry another id.
    // The replayed body was the remembered one, so the ledger answered with the
    // receipt it already had.
    const lostRunIds = new Set(rig.fake.executionUpdates.map((entry) => entry.executionId))
    expect(lostRunIds.size).toBe(1)
    expect(lostRunIds.has(String(rig.fake.receiptFor('lost-reply-id')?.['executionId']))).toBe(true)
  }, 30_000)

  // -------------------------------------------------------------------------
  // ⑪h-⑪n LOST-REPLY recovery for cherry_respond / cherry_cancel (issue #118)
  //
  // The same class as ⑪c-⑪g, one step more hostile. Both bodies carry
  // DERIVED fields: respond's staleness triple (`expectedRevision` /
  // `expectedExecutionId` / `inputDigest`, read from the interaction snapshot)
  // and cancel's `expectedExecutionId` (read from the active-execution cache).
  // A same-id retry that re-derives them assembles a DIFFERENT body, and the
  // peer answers IDEMPOTENCY_CONFLICT — on the one path where the caller cannot
  // tell what already landed.
  //
  // What makes these two worse than `cherry_send` is WHERE the retry dies. Both
  // tools run PRE-CHECKS before the command: respond refuses an interaction the
  // snapshot no longer knows (`unknown-interaction`), and cancel refuses a
  // session with nothing in flight (`no-active-execution`). After a lost reply
  // the first answer has usually SETTLED the interaction and ended the run, so
  // a retry that reaches for a fresh derivation does not even get as far as the
  // body comparison — it is answered by the local verdict. The remembered body
  // therefore has to be consulted BEFORE either precondition, and replayed
  // verbatim: that is the difference ⑪i (R2) and ⑪l (C2) pin, while ⑪h (R1)
  // and ⑪k (C1) pin the ordinary replay.
  // -------------------------------------------------------------------------

  /** The answers a retry of a question card sends — TWO keys, so their ORDER is observable. */
  const ANSWER_A: Record<string, string> = { 'Which database?': 'postgres', 'Which region?': 'eu' }
  /** The same two answers, keys in the other order: the SAME answer. */
  const ANSWER_A_REORDERED: Record<string, string> = { 'Which region?': 'eu', 'Which database?': 'postgres' }

  it('⑪h a lost respond reply is recovered by a same-id retry, and a REORDERED answers record is the same answer', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION], interactions: [questionInteraction()] } })
    // A card discovered over the wire (never streamed) is the ordinary case: the
    // snapshot falls back to ONE `agent.interactions.list`.
    const first = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      response: { kind: 'answer', answers: ANSWER_A },
      commandId: 'respond-once',
    })) as Record<string, unknown>
    expect(first['status']).toBe('applied')
    expect(rig.fake.commandCallsFor('agent.interactions.respond')).toHaveLength(1)

    // THE SAME ANSWER, answers in a different KEY ORDER. It is one record, not
    // an ordered list, so this is a retry — and it may only be judged equal
    // under DEEP structural equality: a key-order-sensitive (or shallow)
    // comparison would call it a different answer and refuse it locally.
    const replay = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      response: { kind: 'answer', answers: ANSWER_A_REORDERED },
      commandId: 'respond-once',
    })) as Record<string, unknown>

    // THE ORIGINAL RECEIPT, replayed by the ledger under the ORIGINAL body.
    expect(replay).toEqual(first)
    const arrivals = rig.fake.commandCallsFor('agent.interactions.respond')
    expect(arrivals).toHaveLength(2)
    expect(arrivals[1]).toEqual(arrivals[0])
    expect(rig.fake.admittedCommands.size).toBe(1)
  })

  it('⑪i a respond retry after the interaction left every cache still gets the original receipt, not unknown-interaction', async () => {
    // THE DISTINGUISHING SHAPE: the card is gone from every place the FRESH
    // path could re-derive a triple from, while the remembered body survives.
    //   - the event BUFFER holds nothing for the fold (`subscriptionCacheBytes:
    //     1` evicts every event the moment it lands, so the settle notification
    //     never sits in the window);
    //   - the engine's interaction CACHE is dropped by the `offline`
    //     transition the link drop rides (`watchDeviceState: true`, wired here
    //     exactly as the assembly wires it) — while the remembered command
    //     BODIES survive that same transition, the #117 policy this test
    //     therefore also pins;
    //   - the peer's LIST no longer serves the settled card
    //     (`removeInteraction`: gone from `list` AND `get`).
    // A retry that consults the memory only AFTER the snapshot — or not at all —
    // is answered `unknown-interaction`; only the EARLY consultation delivers
    // the receipt the ledger still holds. (On a WARM cache or a LIVE buffer —
    // ⑪h's world — the snapshot still resolves, which is exactly why this test
    // needs all three gone.)
    const rig = await makeRig(
      { agent: { agents: [AGENT], sessions: [SESSION], interactions: [questionInteraction()] } },
      { subscriptionCacheBytes: 1, watchDeviceState: true, backoffInitialMs: 10 },
    )
    const first = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      response: { kind: 'answer', answers: ANSWER_A },
      commandId: 'respond-resolved',
    })) as Record<string, unknown>
    expect(first['status']).toBe('applied')

    rig.fake.dropConnections()
    rig.fake.removeInteraction('i-question')
    //
    // THE RETRY ALSO REORDERS ITS ANSWERS. The peer digests command bodies
    // canonically (JCS: keys sorted — the fake's ledger does the same), so key
    // ORDER alone never changes a digest; the reorder is not the discriminator
    // here, it is a second pin: the engine's fingerprint check must accept the
    // reordered answers as the SAME answer (deep, order-insensitive equality —
    // the property ⑪h pins directly) and replay the ORIGINAL body byte for
    // byte.
    //
    // The retry itself waits out the reconnect: an attempt while the engine is
    // still offline throws before anything is written or sent (no memory
    // mutation, no wire call), so re-calling inside `vi.waitFor` is safe — and
    // any attempt that DOES get through holds a remembered id, so it can only
    // ever answer through the replay path.
    let replay: Record<string, unknown> | undefined
    await vi.waitFor(
      async () => {
        replay = (await rig.call('cherry_respond', {
          device: 'dev-A',
          sessionId: 's-1',
          interactionId: 'i-question',
          response: { kind: 'answer', answers: ANSWER_A_REORDERED },
          commandId: 'respond-resolved',
        })) as Record<string, unknown>
        expect(replay!['error']).toBeUndefined()
      },
      { timeout: 5_000 },
    )

    expect(replay).toEqual(first)
    const arrivals = rig.fake.commandCallsFor('agent.interactions.respond')
    expect(arrivals).toHaveLength(2)
    expect(arrivals[1]).toEqual(arrivals[0])
    expect(rig.fake.admittedCommands.size).toBe(1)
  })

  it('⑪j a respond retry under the same id with a DIFFERENT answer is refused locally, before any wire call', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION], interactions: [questionInteraction()] } })
    await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      response: { kind: 'answer', answers: ANSWER_A },
      commandId: 'respond-differs',
    })
    const before = rig.fake.commandCallsFor('agent.interactions.respond').length

    const error = await rejectionOf(
      rig.call('cherry_respond', {
        device: 'dev-A',
        sessionId: 's-1',
        interactionId: 'i-question',
        response: { kind: 'answer', answers: { ...ANSWER_A, 'Which region?': 'us' } },
        commandId: 'respond-differs',
      }),
    )

    // The repo's existing idempotency currency, verbatim.
    expect(error).toBeInstanceOf(JsonRpcRequestError)
    expect((error!.data as { reason?: string }).reason).toBe('IDEMPOTENCY_CONFLICT')
    expect(error!.message).toMatch(/^Command body differs from the recorded command/)
    // NOTHING reached the peer.
    expect(rig.fake.commandCallsFor('agent.interactions.respond')).toHaveLength(before)
  })

  it('⑪k a lost cancel reply is recovered by a same-id retry that replays its body instead of re-deriving the execution', async () => {
    // THE LEDGER HAS TO BE THE JUDGE. `expectedExecutionId` is derived from the
    // cache, and a cancel does not move the run id it names, so on a quiet
    // fixture a REDERIVED body is byte-identical and this test would pass
    // without any memory. The fixture moves the ground under the derivation
    // instead, exactly as a retry window does: the cancelled run is replaced by
    // ANOTHER live execution. A retry with no memory then dies at the LOCAL
    // `execution-mismatch` pre-check (the supplied id no longer matches the
    // cached active run — the pre-fix failure mode, which never even reaches a
    // body comparison); only a replay of the original body can satisfy the
    // ledger's recorded command and earn its receipt.
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [{ ...SESSION, activeExecutionId: 'exec-live' }] },
    })
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })

    const first = (await rig.call('cherry_cancel', {
      device: 'dev-A',
      sessionId: 's-1',
      expectedExecutionId: 'exec-live',
      commandId: 'cancel-once',
    })) as Record<string, unknown>
    expect(first['status']).toBe('applied')
    expect(first['executionId']).toBe('exec-live')

    // Between the lost reply and the retry: the cancelled run settles and a
    // NEW run starts. The cache's live source now names `exec-next`, so a
    // re-derived body differs from the remembered one.
    rig.fake.setSessionActiveExecution('s-1', 'exec-next')
    // The live peer snapshot is the cache's lowest-priority source but the one
    // a fresh cancel call reaches (`agent.sessions.get`), so this is what a
    // re-deriving retry would quote.
    const replay = (await rig.call('cherry_cancel', {
      device: 'dev-A',
      sessionId: 's-1',
      expectedExecutionId: 'exec-live',
      commandId: 'cancel-once',
    })) as Record<string, unknown>

    expect(replay).toEqual(first)
    const arrivals = rig.fake.commandCallsFor('agent.executions.cancel')
    expect(arrivals).toHaveLength(2)
    // THE REAPPLIED BODY IS THE ORIGINAL — the ledger's own recorded execution,
    // not the fresh one the cache now holds.
    expect(arrivals[1]).toEqual(arrivals[0])
    expect(arrivals[1]!['expectedExecutionId']).toBe('exec-live')
    expect(rig.fake.admittedCommands.size).toBe(1)
  })

  it('⑪l a cancel retry AFTER the run ended gets the original receipt, not no-active-execution', async () => {
    // THE DISTINGUISHING SHAPE for cancel. With no run in flight the cache has
    // nothing to derive a body from at all: the tool's OWN `no-active-execution`
    // verdict answers before any body is composed. ⑪k cannot see that guard —
    // there a fresh execution is always available — so this test is the ONE that
    // proves the memory is consulted BEFORE the pre-check and not merely
    // replayed somewhere after it.
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [{ ...SESSION, activeExecutionId: 'exec-live' }] },
    })
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })
    const first = (await rig.call('cherry_cancel', {
      device: 'dev-A',
      sessionId: 's-1',
      expectedExecutionId: 'exec-live',
      commandId: 'cancel-ended',
    })) as Record<string, unknown>
    expect(first['status']).toBe('applied')

    // The run is over as far as the peer is concerned — the cache clears it.
    // The settle event is delivered on the subscription the priming call above
    // opened, so the clear is the LIVE stream's verdict and not merely the
    // snapshot's; either way a fresh call derives nothing.
    await vi.waitFor(() => expect(rig.fake.activeExecutionId).toBeUndefined(), { timeout: 5_000 })
    // ...and the session summary says so too: both sources of the derived id
    // are now silent, so the pre-check is the ONLY verdict a fresh call can
    // reach.
    rig.fake.setSessionActiveExecution('s-1', undefined)
    const replay = (await rig.call('cherry_cancel', {
      device: 'dev-A',
      sessionId: 's-1',
      expectedExecutionId: 'exec-live',
      commandId: 'cancel-ended',
    })) as Record<string, unknown>

    expect(replay['error']).toBeUndefined()
    expect(replay).toEqual(first)
    const arrivals = rig.fake.commandCallsFor('agent.executions.cancel')
    expect(arrivals).toHaveLength(2)
    expect(arrivals[1]).toEqual(arrivals[0])
    expect(rig.fake.admittedCommands.size).toBe(1)
  })

  it('⑪n a cancel retry with DIFFERENT arguments is refused locally, before any wire call', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [
          { ...SESSION, activeExecutionId: 'exec-live' },
          { ...SESSION, sessionId: 's-2', activeExecutionId: 'exec-2' },
        ],
      },
    })
    // The first cancel's run stays live in the MATCHED session, so both refusals
    // below are judged on the memory alone — never on a missing execution.
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-2' })
    const first = (await rig.call('cherry_cancel', {
      device: 'dev-A',
      sessionId: 's-2',
      expectedExecutionId: 'exec-2',
      commandId: 'cancel-args',
    })) as Record<string, unknown>
    expect(first['status']).toBe('applied')
    const before = rig.fake.commandCallsFor('agent.executions.cancel').length

    // (1) The SAME id in a DIFFERENT session.
    const otherSession = await rejectionOf(
      rig.call('cherry_cancel', {
        device: 'dev-A',
        sessionId: 's-1',
        expectedExecutionId: 'exec-live',
        commandId: 'cancel-args',
      }),
    )
    expect(otherSession).toBeInstanceOf(JsonRpcRequestError)
    expect((otherSession!.data as { reason?: string }).reason).toBe('IDEMPOTENCY_CONFLICT')
    expect(otherSession!.message).toMatch(/^Command body differs from the recorded command/)

    // (2) The SAME id and session, with a DIFFERENT supplied execution: the
    // caller is asserting another run, which is not a retry of this cancel.
    const otherExecution = await rejectionOf(
      rig.call('cherry_cancel', {
        device: 'dev-A',
        sessionId: 's-2',
        expectedExecutionId: 'exec-other',
        commandId: 'cancel-args',
      }),
    )
    expect(otherExecution).toBeInstanceOf(JsonRpcRequestError)
    expect(otherExecution!.message).toMatch(/^Command body differs from the recorded command/)
    expect(rig.fake.commandCallsFor('agent.executions.cancel')).toHaveLength(before)
  })

  it('⑪m an id remembered for cherry_send replays a send and is refused on cherry_respond', async () => {
    // A `commandId` is remembered PER METHOD as well as per device: a body
    // minted for `agent.messages.send` says nothing about a respond retry, and
    // a lookup that ignored the method would replay a SEND body onto the
    // respond slot — or, with a fingerprint comparison alone, refuse a
    // legitimate send retry because some other tool once used the id.
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [SESSION],
        interactions: [questionInteraction()],
        terminalMessage: terminalMessage('sent'),
        sendEnforcesIdleRevision: false,
      },
    })
    const sendBody = (commandId: string): Record<string, unknown> => ({
      device: 'dev-A',
      sessionId: 's-1',
      text: 'a message',
      commandId,
      wait: false,
    })
    await rig.call('cherry_send', sendBody('one-id'))
    // The send retry is still a send: the entry belongs to its own method.
    const resent = (await rig.call('cherry_send', sendBody('one-id'))) as { status?: string }
    expect(resent.status).toBe('applied')
    const sends = rig.fake.commandCallsFor('agent.messages.send')
    expect(sends).toHaveLength(2)
    expect(sends[1]).toEqual(sends[0])

    // A RESPOND under that id: the memory holds a send entry for it, and the
    // refusal is local (zero respond arrivals). WHICH guard fires is masked,
    // deliberately: a send fingerprint ({sessionId, text}) and a respond
    // fingerprint ({sessionId, interactionId, response|decision}) have
    // DISJOINT key sets, so their deep equality is false by construction and
    // no caller input can make the method check the load-bearing difference —
    // deleting the method check alone leaves this test green (the fingerprint
    // comparison refuses anyway), which is why the method guard is
    // defense-in-depth against a future fingerprint shape converging, and the
    // red that pins THIS behaviour comes from deleting the replay block
    // outright (then the respond reaches the wire and the peer refuses it).
    const respondsBefore = rig.fake.commandCallsFor('agent.interactions.respond').length
    const respond = await rejectionOf(
      rig.call('cherry_respond', {
        device: 'dev-A',
        sessionId: 's-1',
        interactionId: 'i-question',
        decision: 'deny',
        commandId: 'one-id',
      }),
    )
    expect(respond).toBeInstanceOf(JsonRpcRequestError)
    expect(respond!.message).toMatch(/^Command body differs from the recorded command/)
    expect(rig.fake.commandCallsFor('agent.interactions.respond')).toHaveLength(respondsBefore)
  })

  // -------------------------------------------------------------------------
  // ⑫ wait=false
  // -------------------------------------------------------------------------

  it('⑫ wait=false returns the command receipt immediately and the terminal is still reachable afterwards', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('finished later'),
        runDelayMs: 4_000,
      },
    })

    const started = Date.now()
    const receipt = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'fire and forget',
      wait: false,
    })) as { status: string; commandId: string; executionId?: string }
    const elapsed = Date.now() - started

    // The receipt comes back WITHOUT waiting for the run — the run's terminal
    // event is 4s away, and the default window would have been 120s.
    expect(receipt.status).toBe('applied')
    expect(typeof receipt.commandId).toBe('string')
    expect(elapsed).toBeLessThan(1_000)
    expect(rig.fake.executionUpdates).toHaveLength(0)

    // The command really was admitted (the run is genuinely in flight).
    expect(rig.fake.commandCallsFor('agent.messages.send')).toHaveLength(1)

    // The terminal is still observable through the follow-up surfaces: a
    // cherry_wait parks until the run settles rather than reporting `idle`.
    const waited = (await rig.call('cherry_wait', {
      device: 'dev-A',
      sessionId: 's-1',
      timeoutMs: 10_000,
    })) as { status: string; text?: string }
    expect(waited.status).toBe('completed')
    expect(waited.text).toBe('finished later')

    const events = (await rig.call('cherry_events', {
      device: 'dev-A',
      sessionId: 's-1',
    })) as { events: Array<{ kind?: string }> }
    expect(events.events.some((event) => event.kind === 'execution.updated')).toBe(true)
  })

  // -------------------------------------------------------------------------
  // ⑬ the missing-answer refusal, discriminated from ④ BY MESSAGE
  // -------------------------------------------------------------------------

  it('⑬ answers missing a question key are refused by receipt — same reason and status as ④, a different message', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], interactions: [questionInteraction()] },
    })

    const partial = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      // Only ONE of the two required question keys.
      response: { kind: 'answer', answers: { 'Which database?': 'postgres' } },
    })) as { status: string; error?: { reason: string; message: string } }

    expect(partial.status).toBe('rejected')
    expect(partial.error?.reason).toBe('CONFLICT')
    expect(partial.error?.message).toBe('Every question requires an answer')
    // The message never names the missing key: the wire文案 is fixed.
    expect(partial.error?.message).not.toContain('Which region?')
    // NO PARTIAL COMMIT: the interaction is still pending.
    expect(rig.fake.interactions[0]!.status).toBe('pending')

    // ④'s refusal differs ONLY by message — same reason, same status. Asserting
    // both here keeps one from masking the other.
    const approve = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      decision: 'approve',
    })) as { status: string; error?: { reason: string; message: string } }
    expect(approve.status).toBe(partial.status)
    expect(approve.error?.reason).toBe(partial.error?.reason)
    expect(approve.error?.message).not.toBe(partial.error?.message)

    // A BLANK answer is not an answer either.
    const blank = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      response: { kind: 'answer', answers: { 'Which database?': 'postgres', 'Which region?': '  ' } },
    })) as { status: string; error?: { message: string } }
    expect(blank.status).toBe('rejected')
    expect(blank.error?.message).toBe('Every question requires an answer')

    // Finally the FULL answer set is accepted.
    const full = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-question',
      response: { kind: 'answer', answers: { 'Which database?': 'postgres', 'Which region?': 'eu' } },
    })) as { status: string }
    expect(full.status).toBe('applied')
    expect(rig.fake.interactions[0]!.status).toBe('approved')
  })

  // -------------------------------------------------------------------------
  // ⑭ the injected `interrupted` terminal
  // -------------------------------------------------------------------------

  it('⑭ an injected terminal `interrupted` converges the waiter instead of hanging to the timeout', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        runTerminalStatus: 'interrupted',
        terminalMessage: terminalMessage('cut short'),
      },
    })

    // The fixture must SATISFY executionSchema's terminal superRefine
    // (messageId + a persistence outcome), or the schema layer would reject it
    // before the waiter could ever see it — proving nothing.
    const started = Date.now()
    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'interrupt me',
      // A LONG window: if the waiter were to ignore `interrupted`, this test
      // would park here instead of returning.
      timeoutMs: 30_000,
    })) as { status: string }
    const elapsed = Date.now() - started

    expect(result.status).toBe('interrupted')
    expect(elapsed).toBeLessThan(5_000)

    // The emitted event really was a terminal `interrupted` carrying the
    // persistence fields the schema demands.
    const terminal = rig.fake.executionUpdates.find((update) => update.status === 'interrupted')
    expect(terminal).toBeDefined()
    expect(terminal!.messageId).toBeDefined()
  })

  // -------------------------------------------------------------------------
  // ⑯ a receipt with NO executionId: the waiter ADOPTS its run
  // -------------------------------------------------------------------------

  it('⑯ a send whose receipt carries no executionId still converges on ITS OWN terminal', async () => {
    // `executionId` is SCHEMA-OPTIONAL on the receipt, so a peer may admit a
    // command without naming the run. The waiter then has no id to attribute
    // `execution.updated` events to — and a waiter that simply requires one
    // parks until its timeout, reporting `timeout` for a run that finished.
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        omitSendExecutionId: true,
        // The terminal message MUST already be in the session history under the
        // SAME id the terminal names: the run-scoped aggregate cuts at that id,
        // so a mismatched fixture would report an empty text for reasons that
        // have nothing to do with adoption.
        terminalMessage: { ...terminalMessage('adopted run reply'), messageId: 'm-adopted' },
        runMessageId: 'm-adopted',
      },
    })

    const started = Date.now()
    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'adopt my run',
      // A long window: a waiter that never adopts parks here instead.
      timeoutMs: 30_000,
    })) as { status: string; executionId?: string; text?: string }
    const elapsed = Date.now() - started

    // The receipt really did omit the id, so the run had to be adopted.
    const sent = rig.fake.commandCallsFor('agent.messages.send').at(-1)!
    const receipt = rig.fake.receiptFor(String(sent['commandId']))!
    expect(receipt['executionId']).toBeUndefined()

    // The waiter converged on the ADOPTED run's terminal — not on a timeout and
    // not on some other run's status.
    expect(result.status).toBe('completed')
    expect(elapsed).toBeLessThan(5_000)
    const terminal = rig.fake.executionUpdates.at(-1)!
    expect(terminal.status).toBe('completed')
    expect(result.executionId).toBe(terminal.executionId)
    // ...and the aggregate is the run's OWN message, proving the adopted id
    // drove run-scoped text selection rather than a fallback.
    expect(result.text).toBe('adopted run reply')
  })

  it('⑯b adoption is ONE-TIME: a later unrelated terminal does not steal the wait', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        omitSendExecutionId: true,
        terminalMessage: terminalMessage('first run'),
        runDelayMs: 250,
      },
    })

    // Start the wait with no attributable id, then push an UNRELATED
    // execution's terminal while the adopted run is still in flight. A waiter
    // that re-adopts on every pass would report the intruder's status.
    const pending = rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'adopt once',
      timeoutMs: 30_000,
    }) as Promise<{ status: string; executionId?: string }>

    // Let the send's run start, then inject a competing terminal.
    await sleep(80)
    rig.fake.pushEvent('s-1', {
      kind: 'execution.updated',
      payload: {
        executionId: 'exec-intruder',
        status: 'failed',
        messageId: 'm-intruder',
        durable: true,
        history: { messageRevision: '1', historyRevision: '1' },
        error: { reason: 'INTERNAL', message: 'Intruder' },
      },
    })

    const result = await pending
    // The adopted run is the one this send started, and its terminal is the
    // outcome — never the intruder's `failed`.
    expect(result.status).toBe('completed')
    expect(result.executionId).not.toBe('exec-intruder')
  })

  // -------------------------------------------------------------------------
  // ⑮ TARGET_UNAVAILABLE passthrough + same-id replay
  // -------------------------------------------------------------------------

  it('⑮ a TARGET_UNAVAILABLE receipt passes through, and the same commandId replays the same refusal', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], sendOutcome: 'target-unavailable' },
    })

    const first = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'undeliverable',
      wait: false,
      commandId: 'cmd-target',
    })) as { status: string; error?: { reason: string } }

    expect(first.status).toBe('rejected')
    expect(first.error?.reason).toBe('TARGET_UNAVAILABLE')

    // The SAME id with the same body replays the recorded refusal: retrying
    // cannot turn it into success, so the caller must fix the target and use a
    // NEW commandId.
    const replay = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'undeliverable',
      wait: false,
      commandId: 'cmd-target',
    })) as { status: string; error?: { reason: string } }
    expect(replay.status).toBe('rejected')
    expect(replay.error?.reason).toBe('TARGET_UNAVAILABLE')

    // The peer really did see ONE admitted command, served twice.
    expect(rig.fake.commandCallsFor('agent.messages.send')).toHaveLength(2)
  })

  it('⑮b cancel passes a TARGET_UNAVAILABLE receipt through as well', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION, activeExecutionId: 'exec-live' }],
        cancelOutcome: 'target-unavailable',
      },
    })
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })

    const receipt = (await rig.call('cherry_cancel', {
      device: 'dev-A',
      sessionId: 's-1',
    })) as { status: string; error?: { reason: string } }

    expect(receipt.status).toBe('rejected')
    expect(receipt.error?.reason).toBe('TARGET_UNAVAILABLE')
  })

  // -------------------------------------------------------------------------
  // Issue #51: the idle precondition rides the answer's budget
  // -------------------------------------------------------------------------

  it('⑯a (issue #51) an idle wait whose snapshot outlasts the budget fails with guidance, not the 60 s default', async () => {
    // The snapshot is the ONE wait-answer request that used to have no absolute
    // bound: on a flapping link it could spend transportRetryWaitMs waiting for
    // a reconnect plus its one replay — 5-10 s after a 500 ms window. It now
    // rides an `AssemblyDeadline` anchored at tool entry (window + bounded
    // tail), so the whole call is bounded by the patience the caller declared.
    //
    // The reply is delayed past the budget on purpose: the request times out at
    // the budget instead of waiting for the 2.5 s answer, and because there is
    // no answer to degrade to (idleness is only known FROM this snapshot), the
    // caller gets a guidance error rather than a verdict.
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })
    rig.fake.setMethodDelay('agent.sessions.get', 2_500)
    const started = Date.now()
    const error = await rig.call('cherry_wait', { device: 'dev-A', sessionId: 's-1', timeoutMs: 200 }).then(
      () => undefined,
      (reason: unknown) => reason,
    )
    const elapsed = Date.now() - started
    expect(error).toBeInstanceOf(Error)
    const message = (error as Error).message
    // It names the tool, the precondition, the bound and what is still unknown.
    expect(message).toContain('cherry_wait')
    expect(message).toMatch(/session snapshot/i)
    expect(message).toContain('UNKNOWN')
    expect(message).toMatch(/retry/i)
    // 200 ms window + 1000 ms tail floor = 1200 ms; the 2.5 s reply never lands.
    expect(elapsed).toBeLessThan(2_200)
    // The underlying timeout is preserved as the cause, not swallowed.
    expect((error as Error).cause).toBeInstanceOf(Error)
  })

  it('⑯b (issue #51) a snapshot inside the budget still answers idle', async () => {
    // The bound must not turn a merely slow-but-working device into a failure:
    // 300 ms is well inside 500 ms + the tail, so the ordinary idle answer is
    // unchanged.
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })
    rig.fake.setMethodDelay('agent.sessions.get', 300)
    const result = (await rig.call('cherry_wait', {
      device: 'dev-A',
      sessionId: 's-1',
      timeoutMs: 500,
    })) as { status: string }
    expect(result.status).toBe('idle')
  })

  // -------------------------------------------------------------------------
  // Registration
  // -------------------------------------------------------------------------

  it('registers the interactive tools alongside the read-only set', async () => {
    const rig = await makeRig({ agent: { agents: [AGENT], sessions: [SESSION] } })
    const names = rig.ctx.definitions.map((definition) => definition.name)
    for (const name of [
      'cherry_create',
      'cherry_send',
      'cherry_wait',
      'cherry_interactions',
      'cherry_respond',
      'cherry_cancel',
    ]) {
      expect(names).toContain(name)
    }
    for (const definition of rig.ctx.definitions) {
      expect(definition.parameters.type).toBe('object')
      expect(definition.parameters.additionalProperties).toBe(false)
    }
  })

  it('every interactive tool refuses an ambiguous device selector with candidates, without dialing', async () => {
    const rig = await makeRig(
      { agent: { agents: [AGENT], sessions: [SESSION] } },
      { extraDevices: [{ deviceId: 'dev-B', displayName: 'Desk Alpha Two' }] },
    )
    const before = rig.fake.requestCount
    // The store warns once when its archive does not exist yet — that is the
    // store's own first-load path, not the tools'. Clear it so the assertion
    // below is about what the TOOLS logged.
    consoleWarn.mockClear()
    for (const [name, args] of [
      ['cherry_create', { device: 'Desk', agentId: 'agent-1', workspaceId: 'ws-1' }],
      ['cherry_send', { device: 'Desk', sessionId: 's-1', text: 'hi' }],
      ['cherry_wait', { device: 'Desk', sessionId: 's-1' }],
      ['cherry_interactions', { device: 'Desk', sessionId: 's-1' }],
      ['cherry_cancel', { device: 'Desk', sessionId: 's-1' }],
    ] as const) {
      const result = (await rig.call(name, args as Record<string, unknown>)) as {
        error?: string
        candidates?: string[]
      }
      expect(result.error).toBe('ambiguous-device')
      expect(result.candidates?.length).toBeGreaterThan(0)
    }
    // Not one of those refusals reached the peer.
    expect(rig.fake.requestCount).toBe(before)
    expect(consoleWarn).not.toHaveBeenCalled()
  })

  it('keeps the console pristine across the whole interactive face', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], terminalMessage: terminalMessage('quiet') },
    })
    consoleWarn.mockClear()
    await rig.call('cherry_create', { device: 'dev-A', agentId: 'agent-1', workspaceId: 'ws-1' })
    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'hi', timeoutMs: 5_000 })
    await rig.call('cherry_wait', { device: 'dev-A', sessionId: 's-1', timeoutMs: 500 })
    await rig.call('cherry_interactions', { device: 'dev-A', sessionId: 's-1' })
    expect(consoleWarn).not.toHaveBeenCalled()
  })
})

/**
 * Regression suite for the three defects the Task 9 review found. Each test
 * reproduces the reviewer's exact probe, so a re-introduction fails here rather
 * than silently returning a wrong answer.
 */
describe('interactive tools: review regressions', () => {
  it('C1: a SECOND send on one session waits for ITS OWN terminal, not the first run\'s', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('ok'),
        runDelayMs: 50,
      },
    })

    // Run 1 finishes quickly, leaving a `completed` terminal in the buffer.
    const first = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'one',
      timeoutMs: 5_000,
    })) as { status: string; executionId: string }
    expect(first.status).toBe('completed')

    // Run 2 is SLOW. A waiter reading the cumulative buffer's stale terminal
    // returned `completed` in ~140ms here while run 2 was still in flight,
    // reporting run 1's executionId.
    rig.fake.setRunDelay(600)
    const started = Date.now()
    const second = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'two',
      timeoutMs: 5_000,
    })) as { status: string; executionId: string }
    const elapsed = Date.now() - started

    expect(second.status).toBe('completed')
    // It waited for ITS OWN run…
    expect(elapsed).toBeGreaterThanOrEqual(500)
    // …and named its own execution, never the previous run's.
    expect(second.executionId).not.toBe(first.executionId)
    const runs = rig.fake.executionUpdates.filter((update) => update.status === 'completed')
    expect(runs.map((update) => update.executionId)).toEqual([first.executionId, second.executionId])
  })

  it('C1b: cherry_wait does not adopt an OLD terminal still sitting in the buffer', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('ok'),
        runDelayMs: 50,
      },
    })

    // Run 1 settles, leaving its terminal in the cumulative buffer.
    const first = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'one',
      timeoutMs: 5_000,
    })) as { executionId: string }

    // Run 2 is in flight; a wait must park for run 2, not answer with run 1.
    rig.fake.setRunDelay(600)
    const send = rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'two',
      timeoutMs: 5_000,
    })
    // Give the send time to be admitted, then wait on the session.
    await new Promise((resolve) => setTimeout(resolve, 150))
    const started = Date.now()
    const waited = (await rig.call('cherry_wait', {
      device: 'dev-A',
      sessionId: 's-1',
      timeoutMs: 5_000,
    })) as { status: string; executionId?: string }

    expect(waited.status).toBe('completed')
    expect(waited.executionId).not.toBe(first.executionId)
    await send
    expect(Date.now() - started).toBeGreaterThanOrEqual(300)
  })

  it('C1c: a FOREIGN execution\'s terminal arriving mid-wait does not settle it', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        // The session's own run is in flight and has NOT settled.
        sessions: [{ ...SESSION, activeExecutionId: 'exec-mine' }],
        terminalMessage: terminalMessage('ok'),
      },
    })
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })

    const waiting = rig.call('cherry_wait', { device: 'dev-A', sessionId: 's-1', timeoutMs: 3_000 })
    await new Promise((resolve) => setTimeout(resolve, 100))

    // A DIFFERENT execution's terminal lands while the wait is parked. The
    // baseline alone cannot exclude it — it arrives AFTER the wait began — so
    // only attribution to the awaited execution keeps this wait honest.
    rig.fake.pushEvent('s-1', {
      kind: 'execution.updated',
      payload: {
        executionId: 'exec-foreign',
        status: 'completed',
        messageId: 'm-assistant',
        durable: true,
        history: { messageRevision: '1', historyRevision: '1' },
      },
    })

    const raced = await Promise.race([
      waiting.then((value) => value as { status: string; executionId?: string }),
      new Promise<{ status: string }>((resolve) => setTimeout(() => resolve({ status: 'STILL-WAITING' }), 800)),
    ])

    // The foreign terminal must NOT be adopted…
    expect(raced.status).toBe('STILL-WAITING')

    // …and the wait still resolves correctly once its OWN run settles.
    rig.fake.pushEvent('s-1', {
      kind: 'execution.updated',
      payload: {
        executionId: 'exec-mine',
        status: 'completed',
        messageId: 'm-assistant',
        durable: true,
        history: { messageRevision: '1', historyRevision: '1' },
      },
    })
    const settled = (await waiting) as { status: string; executionId?: string }
    expect(settled.status).toBe('completed')
    expect(settled.executionId).toBe('exec-mine')
  })

  it('I2: a SETTLED interaction never poisons the execution cache', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        // The session is IDLE; only an already-approved card is on record.
        interactions: [decisionInteraction({ interactionId: 'i-old', status: 'approved', executionId: 'exec-old' })],
      },
    })
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })

    // Listing (which records the card) must not make the idle session look busy.
    const listed = (await rig.call('cherry_interactions', {
      device: 'dev-A',
      sessionId: 's-1',
    })) as { items: unknown[] }
    expect(listed.items).toEqual([])

    const cancel = (await rig.call('cherry_cancel', { device: 'dev-A', sessionId: 's-1' })) as {
      error?: string
    }
    // The in-band verdict, NOT the peer's rejected CONFLICT for a dead run…
    expect(cancel.error).toBe('no-active-execution')
    // …and nothing was ever sent for it.
    expect(rig.fake.commandCallsFor('agent.executions.cancel')).toHaveLength(0)
  })

  it('I2b: the peer\'s LIVE execution outranks a stale cached one', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION, activeExecutionId: 'exec-live' }],
        // A stale card names a DIFFERENT execution than the live one.
        interactions: [questionInteraction({ interactionId: 'i-stale', executionId: 'exec-stale' })],
      },
    })
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })
    await rig.call('cherry_interactions', { device: 'dev-A', sessionId: 's-1' })

    // A caller holding the CORRECT live id must be accepted, not told it is wrong.
    const result = (await rig.call('cherry_cancel', {
      device: 'dev-A',
      sessionId: 's-1',
      expectedExecutionId: 'exec-live',
    })) as { status?: string; error?: string; expectedExecutionId?: string }

    expect(result.error).toBeUndefined()
    expect(result.status).toBe('applied')
    const calls = rig.fake.commandCallsFor('agent.executions.cancel')
    expect(calls).toHaveLength(1)
    expect(calls[0]!['expectedExecutionId']).toBe('exec-live')
  })

  it('I2c: a settled interaction itself never SEEDS the active-execution cache', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        // The peer is IDLE. A settled card on record must not make it look busy.
        sessions: [{ ...SESSION }],
        interactions: [decisionInteraction({ interactionId: 'i-old', status: 'denied', executionId: 'exec-old' })],
      },
    })
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })
    await rig.call('cherry_interactions', { device: 'dev-A', sessionId: 's-1' })

    const refused = (await rig.call('cherry_cancel', { device: 'dev-A', sessionId: 's-1' })) as {
      error?: string
    }
    expect(refused.error).toBe('no-active-execution')
    // No wire call at all — the refusal is in band, not the peer's CONFLICT.
    expect(rig.fake.commandCallsFor('agent.executions.cancel')).toHaveLength(0)
  })

  it('I3: with two pendings, answering the SECOND still soft-terminals on the FIRST', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], activeExecutionId: 'exec-live' },
    })

    // Prime the subscription FIRST: the peer only delivers events to an ACTIVE
    // subscription, so a push before this would be dropped rather than tested.
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })

    // Both pendings arrive LIVE — the real-time stream the soft-terminal
    // predicate is defined over — before the wait starts.
    rig.fake.pushEvent('s-1', {
      kind: 'interaction.updated',
      payload: {
        interactionId: 'i-first',
        revision: '2',
        executionId: 'exec-live',
        toolCallId: 'call-first',
        status: 'pending',
        summary: 'First question',
        kind: 'question',
        inputDigest: 'a'.repeat(64),
        input: { text: JSON.stringify({ questions: [{ question: 'First question', options: [{ label: 'ok' }] }] }) },
      },
    })
    rig.fake.pushEvent('s-1', {
      kind: 'interaction.updated',
      payload: {
        interactionId: 'i-second',
        revision: '3',
        executionId: 'exec-live',
        toolCallId: 'call-second',
        status: 'pending',
        summary: 'Second question',
        kind: 'question',
        inputDigest: 'b'.repeat(64),
        input: { text: JSON.stringify({ questions: [{ question: 'Second question', options: [{ label: 'ok' }] }] }) },
      },
    })
    await rig.call('cherry_events', { device: 'dev-A', sessionId: 's-1' })

    // Settle the SECOND (the later-registered one); the FIRST stays pending.
    rig.fake.pushEvent('s-1', {
      kind: 'interaction.updated',
      payload: {
        interactionId: 'i-second',
        revision: '4',
        executionId: 'exec-live',
        toolCallId: 'call-second',
        status: 'approved',
        summary: 'Second question',
        kind: 'question',
        inputDigest: 'b'.repeat(64),
      },
    })

    const started = Date.now()
    const waited = (await rig.call('cherry_wait', {
      device: 'dev-A',
      sessionId: 's-1',
      timeoutMs: 2_000,
    })) as { status: string; interactionId?: string; pendingInteractions?: Array<{ interactionId: string }> }
    const elapsed = Date.now() - started

    // A single-slot record lost `i-first` here and parked to the full timeout.
    expect(waited.status).toBe('awaiting-interaction')
    expect(waited.interactionId).toBe('i-first')
    expect(waited.pendingInteractions?.map((entry) => entry.interactionId)).toEqual(['i-first'])
    expect(elapsed).toBeLessThan(1_000)
  })
})


describe('final review: run-scoped terminal aggregate', () => {
  it('R1: the SECOND send on a reused session reports ONLY its own run\'s reply', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('run-one-reply'),
        runDelayMs: 10,
      },
    })

    // Run 1 leaves its assistant message in the session history.
    const first = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'one',
      timeoutMs: 5_000,
    })) as { status: string; text: string; messages: Array<{ messageId: string }> }
    expect(first.status).toBe('completed')
    expect(first.text).toBe('run-one-reply')

    // The REAL peer appends a FRESH assistant message per run (a new
    // messageId), unlike a fixture that reuses one id and so hides the bug:
    // without a per-run cut, the second aggregate re-reads run 1's reply and
    // hands it back as run 2's output.
    rig.fake.setTerminalMessage({
      messageId: 'm-assistant-2',
      revision: '1',
      role: 'assistant',
      status: 'success',
      parts: [{ kind: 'text', text: 'run-two-reply' }],
    })

    const second = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'two',
      timeoutMs: 5_000,
    })) as { status: string; text: string; messages: Array<{ messageId: string }> }

    expect(second.status).toBe('completed')
    // The headline text is THIS run's reply ONLY.
    expect(second.text).toBe('run-two-reply')
    expect(second.text).not.toContain('run-one-reply')
    // The history stays available as context, both messages present — in the
    // peer's own order, which is NEWEST-FIRST (issue #3; the fake serves its
    // fixture order, and a settling run prepends its message exactly as the
    // real `listSessionMessages` returns the most recent page first).
    expect(second.messages.map((message) => message.messageId)).toEqual(['m-assistant-2', 'm-assistant'])
  })

  it('R1b: the two runs really do persist DISTINCT assistant messages', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('run-one-reply'),
        runDelayMs: 10,
      },
    })

    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'one', timeoutMs: 5_000 })
    rig.fake.setTerminalMessage({
      messageId: 'm-assistant-2',
      revision: '1',
      role: 'assistant',
      status: 'success',
      parts: [{ kind: 'text', text: 'run-two-reply' }],
    })
    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'two', timeoutMs: 5_000 })

    // The divergence the fake used to hide: the real peer persists a fresh
    // message per run, and serves the history NEWEST-FIRST (issue #3) — run
    // two's message comes back first.
    const page = (await rig.rawRequest('agent.messages.list', {
      sessionId: 's-1',
      historyRevision: '1',
    })) as { items: Array<{ messageId: string }> }
    expect(page.items.map((item) => item.messageId)).toEqual(['m-assistant-2', 'm-assistant'])
  })
})

describe('final review: the receipt status enum', () => {
  it('R4: a QUEUED `accepted` receipt still waits for the terminal instead of short-circuiting', async () => {
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('accepted-run-reply'),
        sendOutcome: 'accepted',
        runDelayMs: 50,
      },
    })

    // `accepted` is schema-legal and means QUEUED, not refused: the peer has
    // admitted the command and the run's lifecycle follows on the event stream.
    // Returning the receipt under an implicit `wait: true` would hand back a
    // non-terminal answer — exactly what the caller asked NOT to get.
    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'queued',
      timeoutMs: 5_000,
    })) as { status: string; text?: string; executionId?: string }

    expect(result.status).toBe('completed')
    expect(result.text).toBe('accepted-run-reply')
    expect(result.executionId).toBeDefined()
  })

  it('R4b: a REJECTED receipt still short-circuits the wait', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], sendOutcome: 'busy' },
    })

    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'nope',
      timeoutMs: 5_000,
    })) as { status: string; error?: { reason?: string } }

    // No run exists, so there is nothing to wait for: the receipt IS the answer.
    expect(result.status).toBe('rejected')
    expect(result.error?.reason).toBe('CONFLICT')
  })

  it('R4c: an INTERRUPTED receipt short-circuits too, and does NOT cancel the run (#250)', async () => {
    // The receipt says the command's OUTCOME IS UNDETERMINED, so the wait has
    // nothing to settle on and hands the receipt back — same short-circuit as a
    // refusal, different meaning.
    //
    // The cancel is deliberately NOT here. A delegation cancels, because nobody
    // will read its child; a `cherry_send` caller gets the receipt and can read
    // the session with `cherry_read`, so killing the run for them is a decision
    // this issue did not make. Pinned as an absence because the cancel lives one
    // call up, in the delegation runner, and "helpfully" moving it into the
    // shared path would otherwise pass every test.
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [SESSION], sendOutcome: 'interrupted', runDelayMs: 300 },
    })

    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'cut off',
      timeoutMs: 5_000,
    })) as { status: string; commandId?: string; method?: string }

    expect(result.status).toBe('interrupted')
    expect(result.method).toBe('agent.messages.send')
    expect(rig.fake.commandCallsFor('agent.executions.cancel')).toEqual([])
  })
})

// ---------------------------------------------------------------------------
// ⑰ issue #109 — a refused COMMAND carries the recovery advice
// ---------------------------------------------------------------------------

describe('issue #109: a rate-limited COMMAND explains itself', () => {
  it('⑰ a RATE_LIMITED refusal says THIS attempt was not applied, and how long to wait', async () => {
    const rig = await makeRig({
      // The desktop's counter is PER SOCKET and counts only the methods a test
      // limits, so restricting the cap to `agent.messages.send` keeps the
      // handshake and the send's own idle-revision read exempt (a process-wide
      // cap would refuse those too and prove nothing about the command path).
      rateLimitMethods: ['agent.messages.send'],
      rateLimitPerSecond: 0,
      rateLimitMode: 'refuse',
      rateLimitRetryAfterMs: 250,
      rateLimitWindowMs: 10_000,
      agent: { agents: [AGENT], sessions: [SESSION] },
    })

    const error = await rejectionOf(
      rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'hello', wait: false }),
    )

    // The peer's currency survives UNTOUCHED: identity, reason and the raw data
    // (including the delay the peer asked for) are exactly what arrived.
    expect(error).toBeInstanceOf(JsonRpcRequestError)
    expect((error!.data as { reason?: string }).reason).toBe('RATE_LIMITED')
    expect((error!.data as { retryAfterMs?: number }).retryAfterMs).toBe(250)

    // The peer's own text stays a PREFIX: the advice is APPENDED to the message,
    // never substituted for the peer's verdict (the ⑪b rule, one hint over).
    expect(error!.message).toMatch(/^Request rate exceeded/)
    // The two facts the caller cannot derive and the model cannot guess:
    //  - a refusal happens BEFORE dispatch, so the command was never applied;
    //  - a retry is therefore safe, and reusing the id cannot collide with the
    //    peer's ledger (nothing was recorded under it);
    // plus the delay the peer asked for and the knob that causes one at all.
    expect(error!.message).toContain('this attempt was not applied')
    expect(error!.message).toContain('SAME commandId')
    expect(error!.message).toContain('Wait about 250 ms')
    expect(error!.message).toContain('rateBudgetPerSecond')

    // A command is NEVER replayed (its receipt is the recovery, and there is no
    // receipt here): exactly one arrival, and nothing reached the ledger.
    expect(rig.fake.methodCount('agent.messages.send')).toBe(1)
    expect(rig.fake.admittedCommands.size).toBe(0)

    // The refusal is about ONE request, not the session: the very next call on
    // the same connection still answers, so a caller can retry after the wait.
    const sessions = (await rig.call('cherry_sessions', { device: 'dev-A' })) as { items: unknown[] }
    expect(sessions.items).toHaveLength(1)

    await rig.stop()
  }, 20_000)

  it('⑳f an empty `actionId` is refused in band, and nothing reaches the wire', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentInteractionFormsVersion: 1 } },
      agent: { agents: [AGENT], sessions: [SESSION], pushInteractionOnRun: formInteraction() },
    })
    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'ask me', timeoutMs: 5_000 })

    const refused = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-form',
      // The action is the PEER's to validate, but an empty one cannot be an
      // action at all: this is OUR own shape guard, so it fails without a dial.
      response: { kind: 'submit', actionId: '   ' },
    })) as { error?: string; message?: string }

    expect(refused.error).toBe('invalid-response')
    expect(refused.message).toContain('actionId')
    expect(rig.fake.commandCallsFor('agent.interactions.respond')).toHaveLength(0)

    await rig.stop()
  }, 20_000)

  it('⑳g a non-object `values` is refused in band, and nothing reaches the wire', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentInteractionFormsVersion: 1 } },
      agent: { agents: [AGENT], sessions: [SESSION], pushInteractionOnRun: formInteraction() },
    })
    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'ask me', timeoutMs: 5_000 })

    const refused = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-form',
      response: { kind: 'submit', actionId: 'submit', values: 'db=postgres' },
    })) as { error?: string; message?: string }

    expect(refused.error).toBe('invalid-response')
    expect(refused.message).toContain('values')
    expect(rig.fake.commandCallsFor('agent.interactions.respond')).toHaveLength(0)

    await rig.stop()
  }, 20_000)

  it('⑳h a value key the form has no field for surfaces the peer\'s own CONFLICT and fieldId', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentInteractionFormsVersion: 1 } },
      agent: { agents: [AGENT], sessions: [SESSION], pushInteractionOnRun: formInteraction() },
    })
    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'ask me', timeoutMs: 5_000 })

    // Value keys are the peer's too: the tool forwards them untouched, and the
    // desktop's `invalidField` is what names the offending id.
    const receipt = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-form',
      response: { kind: 'submit', actionId: 'submit', values: { nope: 'x' } },
    })) as { status: string; error?: { reason?: string; message?: string; data?: Record<string, unknown> } }

    expect(receipt.status).toBe('rejected')
    expect(receipt.error?.reason).toBe('CONFLICT')
    expect(receipt.error?.message).toBe('Invalid or missing interaction field value')
    expect(receipt.error?.data?.['fieldId']).toBe('nope')

    await rig.stop()
  }, 20_000)

  it('⑳i an EXTERNALIZED form is reported as such, never as an empty one', async () => {
    const externalized = questionInteraction({
      interactionId: 'i-ref',
      hasForm: true,
      form: { version: 1, ref: { contentId: 'content-form-1' } },
    })
    const rig = await makeRig({
      hello: { capabilities: { agentInteractionFormsVersion: 1 } },
      agent: { agents: [AGENT], sessions: [SESSION], interactions: [externalized] },
    })

    const listed = (await rig.call('cherry_interactions', {
      device: 'dev-A',
      sessionId: 's-1',
    })) as { items: Array<Record<string, unknown>> }
    const card = listed.items.find((item) => item['interactionId'] === 'i-ref')

    expect(card?.['hasForm']).toBe(true)
    // A caller that cannot read the form must be able to tell "no form" from
    // "a form it cannot see" — so the projection says so instead of dropping it.
    expect(card?.['form']).toEqual({ externalized: true, contentId: 'content-form-1' })

    await rig.stop()
  }, 20_000)

  it('⑳j the form projection is bounded: lists capped and text clipped per site', async () => {
    const many = <T>(count: number, make: (index: number) => T): T[] =>
      Array.from({ length: count }, (_unused, index) => make(index))
    const oversized = `field-${'x'.repeat(300)}-end`
    // Exactly one over each cap: 65 fields, 33 steps, 17 actions, 33 options.
    // The card stays small enough for the peer's 64 KiB `recordBytes` — a form
    // that big would abort the connection, which is a different test.
    const form = {
      version: 1,
      formType: 'question',
      title: 't'.repeat(600),
      steps: many(33, (index) => ({ id: `step-${index}`, fieldIds: [oversized] })),
      fields: many(65, (index) => ({
        id: index === 0 ? oversized : `f-${index}`,
        kind: 'select',
        label: index === 0 ? 'l'.repeat(600) : `L-${index}`,
        ...(index === 0 ? { options: many(33, (option) => ({ value: `v-${option}`, label: `o-${option}` })) } : {}),
      })),
      actions: many(17, (index) => ({
        id: `a-${index}`,
        label: `L-${index}`,
        tone: 'primary',
        submitMode: 'always',
      })),
    }
    const rig = await makeRig({
      hello: { capabilities: { agentInteractionFormsVersion: 1 } },
      agent: {
        agents: [AGENT],
        sessions: [SESSION],
        interactions: [questionInteraction({ interactionId: 'i-big', hasForm: true, form })],
      },
    })

    const listed = (await rig.call('cherry_interactions', {
      device: 'dev-A',
      sessionId: 's-1',
    })) as { items: Array<Record<string, unknown>> }
    const projected = listed.items.find((item) => item['interactionId'] === 'i-big')!['form'] as Record<
      string,
      unknown
    >

    expect((projected['steps'] as unknown[]).length).toBe(32)
    expect((projected['fields'] as unknown[]).length).toBe(64)
    expect((projected['actions'] as unknown[]).length).toBe(16)
    const firstField = (projected['fields'] as Array<Record<string, unknown>>)[0]!
    expect((firstField['options'] as unknown[]).length).toBe(32)
    // Clipped, not truncated silently: `clipText` names the dropped remainder.
    expect(String(firstField['id'])).toContain('(+')
    expect((firstField['label'] as string).length).toBeLessThan(600)
    expect((projected['title'] as string).length).toBeLessThan(600)
    const firstStep = (projected['steps'] as Array<Record<string, unknown>>)[0]!
    expect(firstStep['fieldIds']).toEqual([String(firstField['id'])])

    await rig.stop()
  }, 20_000)
})

// ---------------------------------------------------------------------------
// ⑱⑲ issue #239 — the ids the RECEIPT names must reach the WAITING answer
// ---------------------------------------------------------------------------

describe('issue #239: the receipt names the run and the command it started', () => {
  it('⑱ the receipt\'s executionId PINS the wait, so a foreign run\'s terminal cannot be adopted', async () => {
    // `#runOnce` hands the waiter the id the receipt named. Without it the
    // waiter falls back to ADOPTING the first post-baseline execution it sees
    // (⑯) — correct only when the receipt was SILENT. Here the receipt names
    // the run AND an unrelated execution settles first, so the two worlds
    // answer differently: the pinned wait reports this run's `completed`, an
    // adopting one reports the intruder's `failed` for a run still in flight.
    const rig = await makeRig({
      agent: {
        agents: [AGENT],
        sessions: [{ ...SESSION }],
        terminalMessage: terminalMessage('the real run'),
        // The margin that makes the ORDER of the two settlements a fact rather
        // than a race: the intruder is pushed as soon as the send reaches the
        // peer, so this run's own terminal is 1.5 s behind it. A shorter delay
        // would let a loaded machine settle the real run FIRST, and then an
        // adopting waiter would pick it up too — a green test proving nothing.
        runDelayMs: 1_500,
      },
    })

    const pending = rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'pin my run',
      // A long window: a waiter that adopted the intruder answers at once with
      // the wrong verdict, and one that never settles would park until this
      // case's own timeout kills it.
      timeoutMs: 30_000,
    }) as Promise<{ status: string; executionId?: string; text?: string }>

    // WAIT ON THE LEDGER, never a sleep: the cut is taken BEFORE the command, so
    // the intruder has to arrive after the send reached the peer — and this is
    // the earliest moment that is true.
    await vi.waitFor(() => expect(rig.fake.commandCallsFor('agent.messages.send')).toHaveLength(1), {
      timeout: 5_000,
      interval: 10,
    })
    // The receipt really did name the run: the fake stamps a fresh id per run,
    // so the assertion below cannot pass by matching a hardcoded fixture.
    const sent = rig.fake.commandCallsFor('agent.messages.send').at(-1)!
    const realExecutionId = String(rig.fake.receiptFor(String(sent['commandId']))?.['executionId'])
    expect(realExecutionId).toMatch(/^exec-/)
    expect(realExecutionId).not.toBe('exec-intruder')

    // THE ORDER IS ASSERTED, NOT ASSUMED. Everything below is only meaningful
    // while this run has NOT settled: if it had, an adopting waiter would pick
    // the REAL run up and report `completed` too, so the case would pass while
    // proving nothing — the exact false green this whole test exists to remove.
    // The 1.5 s margin makes this true; this assertion is what makes a machine
    // slow enough to break the margin say so instead of hiding it. (It also
    // catches the day the fake starts emitting a `running` update at admission:
    // that would make the real run the first post-baseline execution, and this
    // line would fail rather than silently retire the case.)
    expect(rig.fake.executionUpdates).toHaveLength(0)

    rig.fake.pushEvent('s-1', {
      kind: 'execution.updated',
      payload: {
        executionId: 'exec-intruder',
        status: 'failed',
        messageId: 'm-intruder',
        durable: true,
        history: { messageRevision: '1', historyRevision: '1' },
        error: { reason: 'INTERNAL', message: 'Intruder' },
      },
    })

    const result = await pending
    // The answer is the REAL run's — its status, its id, its own text — not the
    // verdict of whichever execution happened to settle first.
    expect(result.status).toBe('completed')
    expect(result.executionId).toBe(realExecutionId)
    expect(result.text).toBe('the real run')
  }, 20_000)

  it('⑲ a WAITING send echoes the caller\'s commandId in its terminal answer', async () => {
    const rig = await makeRig({
      agent: { agents: [AGENT], sessions: [{ ...SESSION }], terminalMessage: terminalMessage('done') },
    })

    const result = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'hello',
      timeoutMs: 5_000,
      // The idempotency id a caller REUSES to retry an answer it never received.
      commandId: 'caller-named-id',
    })) as { status: string; commandId?: string }

    expect(result.status).toBe('completed')
    // ⑫ covers the `wait: false` receipt branch, ⑪* the wire body, and
    // `toolsAggregateBudget.test.ts` T3 the TIMEOUT face; none of them sees the
    // id on a WAITING answer that reached a terminal. It has to be there: a
    // caller that loses this answer retries under the SAME id, and the peer's
    // ledger is keyed on the id, not on the run.
    expect(rig.fake.commandCallsFor('agent.messages.send')[0]!['commandId']).toBe('caller-named-id')
    expect(result.commandId).toBe('caller-named-id')
  }, 20_000)
})

// ---------------------------------------------------------------------------
// #439 interaction forms: submit, and what the projection tells a caller
// ---------------------------------------------------------------------------

/** A question card that also carries a FORM, as protocol 0.13.0 serves it. */
function formInteraction(overrides: Partial<FakeInteractionRecord> = {}): FakeInteractionRecord {
  return {
    ...questionInteraction({
      interactionId: 'i-form',
      hasForm: true,
      toolName: 'AskUserQuestion',
      form: {
        version: 1,
        formType: 'question',
        title: 'Pick a database',
        steps: [{ id: 'step-1', title: 'Storage', fieldIds: ['db'] }],
        fields: [
          {
            id: 'db',
            kind: 'select',
            label: 'Which database?',
            options: [
              { value: 'postgres', label: 'Postgres' },
              { value: 'sqlite', label: 'SQLite' },
            ],
          },
        ],
        actions: [
          { id: 'submit', label: 'Submit', tone: 'primary', submitMode: 'always' },
          { id: 'cancel', label: 'Cancel', tone: 'secondary', submitMode: 'always', isDismiss: true },
        ],
      },
    }),
    ...overrides,
  }
}

describe('issue #439: interaction forms', () => {
  it('⑳a without the hello bit a `submit` is refused in band, and never reaches the wire', async () => {
    const rig = await makeRig({
      // No `agentInteractionFormsVersion` in hello: the desktop predates forms.
      agent: { agents: [AGENT], sessions: [SESSION], pushInteractionOnRun: formInteraction() },
    })

    const soft = (await rig.call('cherry_send', {
      device: 'dev-A',
      sessionId: 's-1',
      text: 'ask me',
      timeoutMs: 5_000,
    })) as { status: string }
    expect(soft.status).toBe('awaiting-interaction')

    const refused = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-form',
      response: { kind: 'submit', actionId: 'submit', values: { db: 'postgres' } },
    })) as { error?: string; message?: string }

    expect(refused.error).toBe('unsupported')
    expect(refused.message).toContain('agentInteractionFormsVersion')
    // Nothing was sent: the refusal happens BEFORE the wire, so the peer's own
    // ledger never sees a body it would refuse.
    expect(rig.fake.commandCallsFor('agent.interactions.respond')).toHaveLength(0)

    await rig.stop()
  }, 20_000)

  it('⑳b with the bit, a `submit` carries the form action and the values verbatim', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentInteractionFormsVersion: 1 } },
      agent: { agents: [AGENT], sessions: [SESSION], pushInteractionOnRun: formInteraction() },
    })

    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'ask me', timeoutMs: 5_000 })

    const applied = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-form',
      response: { kind: 'submit', actionId: 'submit', values: { db: 'postgres' } },
    })) as { status: string }
    expect(applied.status).toBe('applied')

    const calls = rig.fake.commandCallsFor('agent.interactions.respond')
    expect(calls).toHaveLength(1)
    expect(calls[0]!['response']).toEqual({ kind: 'submit', actionId: 'submit', values: { db: 'postgres' } })
    // The staleness triple still comes from the cache.
    expect(calls[0]!['expectedRevision']).toBe('7')

    await rig.stop()
  }, 20_000)

  it('⑳c a form action the card does not offer surfaces the peer\'s own CONFLICT', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentInteractionFormsVersion: 1 } },
      agent: { agents: [AGENT], sessions: [SESSION], pushInteractionOnRun: formInteraction() },
    })
    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'ask me', timeoutMs: 5_000 })

    // The tool does NOT pre-validate action ids: the form is the peer's, and a
    // pre-check would refuse shapes a newer desktop accepts.
    const receipt = (await rig.call('cherry_respond', {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-form',
      response: { kind: 'submit', actionId: 'nope' },
    })) as { status: string; error?: { reason?: string; message?: string } }

    expect(receipt.status).toBe('rejected')
    expect(receipt.error?.reason).toBe('CONFLICT')
    expect(receipt.error?.message).toBe('Unknown interaction action')

    await rig.stop()
  }, 20_000)

  it('⑳d a `submit` retry replays the remembered body instead of re-deriving the triple', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentInteractionFormsVersion: 1 } },
      agent: { agents: [AGENT], sessions: [SESSION], pushInteractionOnRun: formInteraction() },
    })
    await rig.call('cherry_send', { device: 'dev-A', sessionId: 's-1', text: 'ask me', timeoutMs: 5_000 })

    const args = {
      device: 'dev-A',
      sessionId: 's-1',
      interactionId: 'i-form',
      response: { kind: 'submit', actionId: 'submit', values: { db: 'postgres' } },
      commandId: 'cmd-submit-1',
    }
    const first = (await rig.call('cherry_respond', args)) as { status: string }
    expect(first.status).toBe('applied')

    const replay = (await rig.call('cherry_respond', args)) as { status: string }
    expect(replay.status).toBe('applied')
    // A replay is a new ARRIVAL carrying the SAME body — the peer's ledger is
    // what makes it idempotent (one admitted command under that id, two
    // arrivals; the ledger also holds this test's `cherry_send`).
    const arrivals = rig.fake.commandCallsFor('agent.interactions.respond')
    expect(arrivals).toHaveLength(2)
    expect(arrivals[1]).toEqual(arrivals[0])
    expect(rig.fake.admittedCommands.has('cmd-submit-1')).toBe(true)

    await rig.stop()
  }, 20_000)

  it('⑳e the projection reports toolName, hasForm and the bounded form', async () => {
    const rig = await makeRig({
      hello: { capabilities: { agentInteractionFormsVersion: 1 } },
      agent: {
        agents: [AGENT],
        sessions: [SESSION],
        // Configured as a stored card so the LIST serves it with the detail.
        interactions: [formInteraction()],
      },
    })

    const listed = (await rig.call('cherry_interactions', {
      device: 'dev-A',
      sessionId: 's-1',
    })) as { items: Array<Record<string, unknown>> }

    const card = listed.items.find((item) => item['interactionId'] === 'i-form')
    expect(card).toBeDefined()
    expect(card!['toolName']).toBe('AskUserQuestion')
    expect(card!['hasForm']).toBe(true)
    const form = card!['form'] as Record<string, unknown>
    expect(form['formType']).toBe('question')
    expect(form['title']).toBe('Pick a database')
    const actions = form['actions'] as Array<Record<string, unknown>>
    expect(actions.map((action) => action['id'])).toEqual(['submit', 'cancel'])
    expect(actions[1]!['isDismiss']).toBe(true)
    const steps = form['steps'] as Array<Record<string, unknown>>
    expect(steps[0]!['fieldIds']).toEqual(['db'])
    // `interactionFormSchema.steps` is `{id, title?, fieldIds}` and nothing else.
    expect(steps[0]).not.toHaveProperty('description')
    // The version is the peer's literal, echoed rather than rewritten.
    expect(form['version']).toBe(1)
    const fields = form['fields'] as Array<Record<string, unknown>>
    expect(fields[0]!['id']).toBe('db')
    // A select's options are `{value, label}`: `value` is what a submit sends back.
    const options = fields[0]!['options'] as Array<Record<string, unknown>>
    expect(options.map((option) => option['value'])).toEqual(['postgres', 'sqlite'])
    expect(options.map((option) => option['label'])).toEqual(['Postgres', 'SQLite'])
    expect(options[0]).not.toHaveProperty('id')

    await rig.stop()
  }, 20_000)
})
