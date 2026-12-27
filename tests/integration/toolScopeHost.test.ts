/**
 * The per-agent scope host (#343/#345) on the 0.3.0 seam: capability probe, the
 * injection gate and ONE registry included in `ctx.tools`.
 *
 * The 0.2.x `when`/`resolve` path is no longer carried — the engine floor is
 * `>=0.3.0-rc.1`, and a host without `tools.include` is `unsupported`.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createToolScopeHost } from '../../src/toolScopeHost.js'
import type { ScopeHostContext, ToolScopeHost } from '../../src/toolScopeHost.js'
import { ToolScopeState } from '../../src/toolScope.js'
import { CHERRY_TOOL_NAMES, registerCherryTools } from '../../src/tools.js'
import type { CherryToolDefinition } from '../../src/tools.js'
import { CherryToolRegistry } from '../../src/toolRegistry.js'
import { DeviceStore } from '../../src/deviceStore.js'
import { FakeToolHost } from '../helpers/fakeToolHost.js'
import type { FakeHostOptions } from '../helpers/fakeToolHost.js'

const FAMILY = [...CHERRY_TOOL_NAMES]
const W1 = { id: 'w1', title: 'W1', path: '/work/w1' }

/** A registry whose SECOND registration throws — the atomicity probe. */
class RefusingRegistry extends CherryToolRegistry {
  #calls = 0
  override register(definition: CherryToolDefinition): () => void {
    this.#calls += 1
    if (this.#calls === 2) throw new Error('host refused the family')
    return super.register(definition)
  }
}

interface Fixture {
  fake: FakeToolHost
  state: ToolScopeState
  host: ToolScopeHost
  mount(): () => void
  dispose(): void
}

let live: Fixture[] = []

/** The deps the family registration never calls; only the definitions matter. */
function dummyDeps(): Parameters<typeof registerCherryTools>[1] {
  return {
    store: new DeviceStore('/nonexistent/devices.json'),
    connect: () => {
      throw new Error('never connects')
    },
    subs: () => {
      throw new Error('never subscribes')
    },
    pair: async () => {
      throw new Error('never pairs')
    },
    evict: () => {},
  }
}

afterEach(() => {
  for (const fixture of live.splice(0)) fixture.dispose()
})

function makeFixture(options: FakeHostOptions & { registry?: CherryToolRegistry } = {}): Fixture {
  const dir = mkdtempSync(join(tmpdir(), 'scope-host-'))
  const fake = new FakeToolHost(options)
  const state = new ToolScopeState({ file: join(dir, 'scope.json'), log: () => {} })
  const registry = options.registry ?? new CherryToolRegistry()
  fake.root.tools?.include?.(registry)
  const host = createToolScopeHost({
    scope: state,
    names: FAMILY,
    registerTools: () => registerCherryTools({}, dummyDeps(), {}, registry),
    applyToAgents: (agents, visibleFor) => {
      for (const agent of agents) {
        if (typeof agent !== 'object' || agent === null) continue
        registry.set(agent, visibleFor(agent) ? FAMILY : [])
      }
    },
    log: () => {},
  })
  const fixture: Fixture = {
    fake,
    state,
    host,
    mount: () => host.mount(fake.root as ScopeHostContext),
    dispose: () => {
      host.mount(fake.root as ScopeHostContext)()
      rmSync(dir, { recursive: true, force: true })
    },
  }
  live.push(fixture)
  return fixture
}

describe('mount: capability probe and the injection gate', () => {
  it('① pending: a mount() whose injection has not arrived registers nothing', () => {
    const fixture = makeFixture({ deferInjection: true })
    const unmount = fixture.mount()
    expect(fixture.state.host()).toMatchObject({ state: 'pending', capable: false })
    expect(fixture.fake.registeredNames()).toEqual([])
    expect(fixture.fake.injectKeys()).toEqual(['agents', 'workspaceRegistry'])
    unmount()
  })

  it('② unsupported: a host without tools.include is a hard gate, and nothing is registered', () => {
    const fixture = makeFixture({ without: ['include'] })
    const unmount = fixture.mount()
    const host = fixture.state.host()
    expect(host.state).toBe('unsupported')
    expect(host.capable).toBe(false)
    expect(host.reason).toContain('include')
    expect(fixture.fake.registeredNames()).toEqual([])
    unmount()
  })

  it('③ ready: the 16 registrations are included, and the per-agent set answers per step', async () => {
    const fixture = makeFixture()
    fixture.fake.setWorkspaces([W1])
    fixture.fake.addAgent({ id: 'agent-a', cwd: '/work/w1' })
    fixture.fake.addAgent({ id: 'agent-b', cwd: '/work/elsewhere' })
    const unmount = fixture.mount()
    await vi.waitFor(() => expect(fixture.state.judgement('agent-a')).toBeDefined())
    expect(fixture.state.host()).toMatchObject({ state: 'ready', capable: true })
    expect(fixture.fake.registeredNames()).toHaveLength(16)

    // Default document: selected + no workspace ⇒ nobody.
    expect(fixture.fake.resolvedView('agent-a')).toEqual([])

    const saved = fixture.state.save({ mode: 'selected', workspaceIds: ['w1'] }, 0)
    expect(saved.ok).toBe(true)
    // The production save route calls recompute; the registry's per-agent set is
    // rewritten locally, with no reinstall round or restart.
    fixture.host.recompute()
    expect(fixture.fake.resolvedView('agent-a')).toEqual(FAMILY)
    expect(fixture.fake.resolvedView('agent-b')).toEqual([])

    // A fresh agent is answered by the very next step as well.
    fixture.fake.addAgent({ id: 'agent-c', cwd: '/work/w1' })
    expect(fixture.fake.resolvedView('agent-c')).toEqual(FAMILY)
    unmount()
  })

  it('④ unmount releases the registration, and a late injection installs nothing', () => {
    const fixture = makeFixture({ deferInjection: true })
    const unmount = fixture.mount()
    unmount()
    fixture.fake.deliverInjection()
    expect(fixture.fake.registeredNames()).toEqual([])
    expect(fixture.state.host().state).toBe('pending')
  })

  it('⑤ an inject() that throws leaves mount() alive, pending and empty', () => {
    const fixture = makeFixture({ injectThrows: true })
    const unmount = fixture.mount()
    expect(fixture.state.host()).toMatchObject({ state: 'pending', capable: false })
    expect(fixture.fake.registeredNames()).toEqual([])
    unmount()
  })

  it('⑥ a throwing registerTools leaves no half-built generation behind', () => {
    const dir = mkdtempSync(join(tmpdir(), 'scope-host-'))
    const fake = new FakeToolHost()
    const state = new ToolScopeState({ file: join(dir, 'scope.json'), log: () => {} })
    const registry = new RefusingRegistry()
    fake.root.tools!.include!(registry)
    const host = createToolScopeHost({
      scope: state,
      names: FAMILY,
      registerTools: () => registerCherryTools({}, dummyDeps(), {}, registry),
      applyToAgents: (agents, visibleFor) => {
        for (const agent of agents) {
          if (typeof agent !== 'object' || agent === null) continue
          registry.set(agent, visibleFor(agent) ? FAMILY : [])
        }
      },
      log: () => {},
    })
    const unmount = host.mount(fake.root as ScopeHostContext)
    expect(state.host().state).toBe('unsupported')
    expect(state.host().reason).toContain('host refused the family')
    expect(fake.registeredNames()).toEqual([])
    unmount()
    rmSync(dir, { recursive: true, force: true })
  })

  it('⑦ the condition follows the document both ways, and survives a save with no host round', async () => {
    const fixture = makeFixture()
    fixture.fake.setWorkspaces([W1])
    fixture.fake.addAgent({ id: 'agent-a', cwd: '/work/w1' })
    const unmount = fixture.mount()
    await vi.waitFor(() => expect(fixture.state.judgement('agent-a')).toBeDefined())

    expect(fixture.state.save({ mode: 'global', workspaceIds: [] }, 0).ok).toBe(true)
    fixture.host.recompute()
    expect(fixture.fake.resolvedView('agent-a')).toEqual(FAMILY)

    expect(fixture.state.save({ mode: 'selected', workspaceIds: [], }, 1).ok).toBe(true)
    fixture.host.recompute()
    expect(fixture.fake.resolvedView('agent-a')).toEqual([])
    unmount()
  })

  it('⑧ unmount voids the judgement generation, so no stale answer survives it', async () => {
    const fixture = makeFixture()
    fixture.fake.setWorkspaces([W1])
    fixture.fake.addAgent({ id: 'agent-a', cwd: '/work/w1' })
    const unmount = fixture.mount()
    await vi.waitFor(() => expect(fixture.state.judgement('agent-a')).toBeDefined())

    // Make a stale generation OBSERVABLE: with W1 selected the old answer is
    // `visible: true`, so a surviving cache would hand the next mount a grant.
    expect(fixture.state.save({ mode: 'selected', workspaceIds: ['w1'] }, 0).ok).toBe(true)
    fixture.host.recompute()
    await vi.waitFor(() => expect(fixture.state.judgement('agent-a')?.visible).toBe(true))

    unmount()

    expect(fixture.state.judgement('agent-a')).toBeUndefined()
  })

  it('⑨ a second mount replaces the first, and the first disposer is inert', () => {
    const fixture = makeFixture()
    const unmountFirst = fixture.mount()
    const unmountSecond = fixture.mount()
    // A leaked first mount registers the same 16 names on top of live ones; the
    // NAME set alone cannot see it, the counters can.
    // Cumulative: both mounts registered once each; the leak discriminator is
    // the name-collision counter (0 here, 16 with the second-mount release deleted).
    expect(fixture.fake.registrationCalls()).toBe(32)
    expect(fixture.fake.duplicateRegistrations()).toBe(0)
    expect(fixture.fake.registeredNames()).toHaveLength(16)
    expect(fixture.state.host()).toMatchObject({ state: 'ready', capable: true })

    unmountFirst()
    // The stale disposer must not touch the generation mount #2 is serving.
    expect(fixture.fake.registeredNames()).toHaveLength(16)
    expect(fixture.state.host().state).toBe('ready')

    unmountSecond()
    expect(fixture.fake.registeredNames()).toEqual([])
    expect(fixture.state.host()).toMatchObject({ state: 'pending', capable: false })
  })

  it('⑩ a late callback from an unmounted mount cannot take the live one', () => {
    const fixture = makeFixture({ deferInjection: true })
    const unmountFirst = fixture.mount()
    unmountFirst()
    const unmountSecond = fixture.mount()
    expect(fixture.fake.injectionCount()).toBe(2)

    // The FIRST mount's callback arrives late: it must be inert.
    fixture.fake.deliverInjection(0)
    expect(fixture.fake.registeredNames()).toEqual([])
    expect(fixture.state.host().state).toBe('pending')

    fixture.fake.deliverInjection(0)
    expect(fixture.fake.registeredNames()).toHaveLength(16)
    expect(fixture.state.host().state).toBe('ready')
    unmountSecond()
  })

  it('⑪ a released ready mount reports pending, not a stale ready', () => {
    const fixture = makeFixture()
    const unmount = fixture.mount()
    expect(fixture.state.host().state).toBe('ready')
    unmount()
    expect(fixture.fake.registeredNames()).toEqual([])
    expect(fixture.state.host()).toMatchObject({ state: 'pending', capable: false })
  })

  it('⑫ a re-injected effect run cannot unload the live family', () => {
    const fixture = makeFixture({ deferInjection: true })
    fixture.mount()
    fixture.fake.deliverInjection(0)
    expect(fixture.fake.registeredNames()).toHaveLength(16)

    // The host re-runs the injection callback: a NEW effect run for the SAME
    // mount. Its disposer must be inert, not the live family's teardown.
    fixture.fake.redeliverInjection()
    // Re-entry registers NOTHING: the count stays at the first run's 16.
    expect(fixture.fake.registrationCalls()).toBe(16)
    fixture.fake.releaseEffect()

    expect(fixture.fake.registrationCalls()).toBe(16)
    expect(fixture.fake.registeredNames()).toHaveLength(16)
    expect(fixture.state.host().state).toBe('ready')
    fixture.fake.releaseEffect()
    expect(fixture.fake.registeredNames()).toEqual([])
  })

  it('⑬ a stale effect run cannot register after a newer mount came and went', () => {
    const fixture = makeFixture({ deferInjection: true })
    fixture.mount()
    const unmountSecond = fixture.mount()
    unmountSecond()
    expect(fixture.fake.injectionCount()).toBe(2)

    // Mount #1's callback (its disposer was never called) and mount #2's own
    // callback both arrive AFTER the second release: both mount tokens are
    // spent, so neither may register anything.
    fixture.fake.deliverInjection(0)
    expect(fixture.fake.registeredNames()).toEqual([])
    fixture.fake.deliverInjection(0)
    expect(fixture.fake.registeredNames()).toEqual([])
    expect(fixture.state.host()).toMatchObject({ state: 'pending', capable: false })
  })

  it('⑮ a 0.4 workspace resolves its main directory without a path', async () => {
    const fixture = makeFixture({
      environments: { mainDirectory: (id) => (id === 'env-1' ? '/w/main' : '/w/other') },
    })
    fixture.fake.setWorkspaces([
      { id: 'ws-1', title: 'main', defaultEnvironmentId: 'env-1', sessionIds: [] },
    ])
    fixture.fake.addAgent({ id: 'agent-a', cwd: '/w/main' })
    expect(fixture.state.save({ mode: 'selected', workspaceIds: ['ws-1'] }, 0).ok).toBe(true)

    const unmount = fixture.mount()
    await vi.waitFor(() => expect(fixture.fake.resolvedView('agent-a')).toEqual(FAMILY))
    expect(fixture.state.workspaces()).toEqual([
      { id: 'ws-1', title: 'main', path: '/w/main', sessionIds: [] },
    ])
    unmount()
  })

  it('⑭ a selected document saved before mount is applied after the first judgement round', async () => {
    const fixture = makeFixture()
    fixture.fake.setWorkspaces([W1])
    fixture.fake.addAgent({ id: 'agent-a', cwd: '/work/w1' })
    expect(fixture.state.save({ mode: 'selected', workspaceIds: ['w1'] }, 0).ok).toBe(true)

    const unmount = fixture.mount()
    // The synchronous first pass has no path map yet, so it fails closed.
    expect(fixture.fake.resolvedView('agent-a')).toEqual([])
    // The committed async round rewrites the set without a save or a host round.
    await vi.waitFor(() => expect(fixture.fake.resolvedView('agent-a')).toEqual(FAMILY))
    unmount()
  })
})
