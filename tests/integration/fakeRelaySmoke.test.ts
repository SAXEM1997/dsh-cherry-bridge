import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocketServer } from 'ws'
import {
  connectRelayStream,
  RelayAccessGrantError,
} from '@cherrystudio/relay-client'
import type { RelayStream } from '@cherrystudio/relay-client'
import { encodeAccessGrant, encodeAccessGrantPayload } from '@cherrystudio/relay-protocol'

import { relaySocketFactory } from '../../src/rpc/relaySocket.js'
import { silentRelayLogger, startFakeRelay } from '../loopback/fakeRelay.js'
import type { FakeRelay } from '../loopback/fakeRelay.js'

/**
 * Smoke test for `tests/loopback/fakeRelay.ts` (issue #438). It proves the fake
 * really is a relay rather than a second client mock:
 *
 * - ①a the OFFICIAL `connectRelayStream` completes the `connect` → `pending` →
 *   `start` → `ready` rendezvous over a real WebSocket, then round-trips a
 *   binary frame through the relay to a plain `ws` desktop echo and back;
 * - ①b a grant-protected relay (401 before the WebSocket opens) reaches the
 *   client as the verdict the plugin's relay-only pairing path reports:
 *   `RelayAccessGrantError('upgrade_refused')`.
 *
 * A relay is never allowed to log payload bytes or the bearer grant, so ①b
 * also asserts no console channel saw the grant.
 */

const TARGET_ID = 'ab'.repeat(32)

const relays: FakeRelay[] = []
const echoServers: WebSocketServer[] = []
const controllers: AbortController[] = []
/**
 * Every consumer a case started. Teardown awaits them all: a consumer that
 * never settles must hang the teardown (visible) instead of leaking a live
 * socket into the next file.
 */
const settlements: Promise<void>[] = []

let consoleLog: ReturnType<typeof vi.fn>
let consoleInfo: ReturnType<typeof vi.fn>
let consoleWarn: ReturnType<typeof vi.fn>
let consoleError: ReturnType<typeof vi.fn>

beforeEach(() => {
  consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {})
  consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {})
  consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {})
  consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
})

afterEach(async () => {
  // Abort first: a rendezvous a failing case left in flight settles with a
  // verdict instead of a 5 s timeout, and the relay then has nothing to admit.
  for (const controller of controllers.splice(0)) controller.abort()
  for (const relay of relays.splice(0)) await relay.stop()
  for (const server of echoServers.splice(0)) {
    for (const client of server.clients) client.terminate()
    await new Promise<void>((resolve) => server.close(() => resolve()))
  }
  await Promise.allSettled(settlements.splice(0))
  vi.restoreAllMocks()
})

async function startEcho(): Promise<WebSocketServer> {
  const server = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  echoServers.push(server)
  // `address()` is null until the bind completes; wait on the event, never on
  // a timer.
  await new Promise<void>((resolve, reject) => {
    server.once('listening', () => resolve())
    server.once('error', reject)
  })
  return server
}

function echoUrl(server: WebSocketServer): string {
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}`
}

/** The relay's `http:` origin; loopback HTTP is why `allowLoopbackHttp` is set. */
function originOf(relay: FakeRelay): string {
  return `http://127.0.0.1:${new URL(relay.url).port}`
}

/**
 * A structurally valid bearer grant. The literal string `'grant'` would be
 * refused LOCALLY: `accessGrantProtocols` decodes the grant (base64url payload,
 * `.`, 64-byte signature) before it builds the subprotocol list, so an
 * ill-formed one never reaches a relay and never produces `upgrade_refused`.
 */
function testGrant(origin: string): string {
  return encodeAccessGrant(
    encodeAccessGrantPayload({ v: 1, aud: origin, exp: Math.floor(Date.now() / 1000) + 60 }),
    new Uint8Array(64),
  )
}

/**
 * Consume one chunk from the stream, then stop iterating. Returning from the
 * iterator is what cancels the relay session, so `done` is a real settlement
 * the test awaits rather than a promise left hanging over the next case.
 */
function collectOne(stream: RelayStream): { chunks: Uint8Array[]; done: Promise<void> } {
  const chunks: Uint8Array[] = []
  const done = (async () => {
    for await (const chunk of stream) {
      chunks.push(chunk instanceof Uint8Array ? chunk : chunk.subarray())
      return
    }
  })()
  settlements.push(done)
  // A case that fails before its own `await done` leaves the consumer running;
  // mark the teardown-caused rejection observed so it cannot surface as an
  // unhandled rejection in place of the case's real assertion failure.
  void done.catch(() => {})
  return { chunks, done }
}

describe('fake relay', () => {
  it('①a relays a binary frame from the official client to the desktop echo and back', async () => {
    const echo = await startEcho()
    const received: Uint8Array[] = []
    echo.on('connection', (socket) => {
      socket.on('message', (data, isBinary) => {
        received.push(new Uint8Array(data as Buffer))
        // Echo the frame back verbatim, preserving its text/binary kind.
        socket.send(data, { binary: isBinary })
      })
    })
    const relay = await startFakeRelay({ peerUrl: echoUrl(echo), targetId: TARGET_ID })
    relays.push(relay)
    const controller = new AbortController()
    controllers.push(controller)

    const stream = await connectRelayStream(TARGET_ID, {
      origin: originOf(relay),
      createSocket: relaySocketFactory({}),
      log: silentRelayLogger(),
      signal: controller.signal,
      timeoutMs: 5_000,
      allowLoopbackHttp: true,
    })

    // The relay is not merely connected: the FULL rendezvous completed. A
    // `ready` that failed to match the pending selection would have rejected
    // the promise above on the client side.
    expect(relay.rendezvous).toBe(1)
    expect(relay.connections).toBe(1)

    // Attach the consumer BEFORE sending: the client installs its DATA handler
    // during the ready callback, and the first frame may precede any later
    // microtask.
    const consumed = collectOne(stream)
    stream.send(new Uint8Array([1, 2, 3]))

    await vi.waitFor(() => expect(received).toHaveLength(1))
    expect(received[0]).toEqual(new Uint8Array([1, 2, 3]))
    await vi.waitFor(() => expect(consumed.chunks).toHaveLength(1))
    expect(consumed.chunks[0]).toEqual(new Uint8Array([1, 2, 3]))
    await consumed.done
  })

  it('①b refuses a grant-protected upgrade with 401 before the WebSocket opens', async () => {
    const echo = await startEcho()
    const relay = await startFakeRelay({
      peerUrl: echoUrl(echo),
      targetId: TARGET_ID,
      requireGrant: true,
    })
    relays.push(relay)
    const controller = new AbortController()
    controllers.push(controller)
    const grant = testGrant(originOf(relay))

    const attempt = connectRelayStream(TARGET_ID, {
      origin: originOf(relay),
      createSocket: relaySocketFactory({}),
      log: silentRelayLogger(),
      signal: controller.signal,
      timeoutMs: 5_000,
      allowLoopbackHttp: true,
      accessGrant: grant,
    })
    const error: unknown = await attempt.catch((cause: unknown) => cause)

    expect(error).toBeInstanceOf(RelayAccessGrantError)
    expect((error as RelayAccessGrantError).reason).toBe('upgrade_refused')
    // Refused BEFORE the WebSocket opened: the upgrade handler never admitted
    // it, so no rendezvous ran either.
    expect(relay.connections).toBe(0)
    expect(relay.rendezvous).toBe(0)
    // The grant is a bearer credential; no console channel may have seen it.
    const logged = [consoleLog, consoleInfo, consoleWarn, consoleError]
      .flatMap((channel) => channel.mock.calls.map((args) => args.join(' ')))
      .join('\n')
    expect(logged).not.toContain(grant)
  })
})
