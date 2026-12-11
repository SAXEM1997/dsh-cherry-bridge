import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { createServer as createHttpsServer } from 'node:https'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import type { Logger } from '@libp2p/interface'
import { RelayStream } from '@cherrystudio/relay-client'
import type { RelayWebSocket } from '@cherrystudio/relay-client'
import { parseClientControl, relaySubprotocol, rendezvousPath } from '@cherrystudio/relay-protocol'
import type { ClientControl, RelayLimits } from '@cherrystudio/relay-protocol'
import { WebSocket, WebSocketServer } from 'ws'
import type { RawData } from 'ws'
import { adaptRelayWebSocket } from '../../src/rpc/relaySocket.js'

/**
 * A minimal in-test Cherry Relay: a WebSocket rendezvous on `/v1/relay` that
 * speaks the `@cherrystudio/relay-protocol` control exchange, then bridges the
 * data phase to one plain `ws` "desktop" endpoint (issue #438).
 *
 * It exists so an integration test can prove `connectRelayStream` really
 * reaches a peer THROUGH a relay instead of against a mock of the client's own
 * socket. Both ends of the data phase are the production `RelayStream` over the
 * production `adaptRelayWebSocket` adapter (this side wraps the relay's own
 * socket), so the fake cannot drift from the framing the plugin ships.
 *
 * The control exchange is the one the client requires, exactly:
 *
 *     connect{targetId} -> pending{sessionId, ownerEpoch, limits, expiresInMs}
 *     start{sessionId, ownerEpoch} -> ready{sessionId, ownerEpoch, limits}
 *
 * Nothing here logs: a control message carries the session selection and the
 * upgrade carries the bearer access grant as a subprotocol entry. Neither may
 * reach a console channel, which is why the caller supplies the logger.
 */

/** The limits the official relay advertises; both ends frame against the same numbers. */
const limits: RelayLimits = {
  maxFrameBytes: 65_536,
  windowBytes: 262_144,
  maxInFlightFrames: 1_024,
}
const expiresInMs = 15_000

export interface FakeRelayOptions {
  /** The plain `ws` desktop endpoint every admitted session is bridged to. */
  peerUrl: string
  /** The one 32-byte lowercase-hex target this relay serves. */
  targetId: string
  /** Refuse the HTTP upgrade with 401 before the WebSocket opens, as a grant-protected relay does. */
  requireGrant?: boolean
  /**
   * Serve TLS (the repo's self-signed fixture cert). The pairing SCHEMA only
   * admits `https:` relay origins, so an end-to-end pairing test must speak
   * `wss:`; the client trusts it through `insecureTlsOptions`.
   */
  tls?: { key: Buffer | string; cert: Buffer | string }
  /**
   * The loopback port to bind; `0` (the default) picks a free one. A FIXED
   * port lets a test dial the origin while the relay is DOWN and then bring
   * the SAME origin up, which is how the "unreachable is not latched" case
   * (#445) is pinned. The TLS scheme and origin follow the actual bound port.
   */
  port?: number
}

export interface FakeRelay {
  /** `ws://127.0.0.1:<port>/v1/relay`; the rendezvous origin is its `http:` spelling. */
  /** `ws(s)://127.0.0.1:<port>/v1/relay`. */
  readonly url: string
  /** The rendezvous ORIGIN in the spelling the QR/endpoints use: `http(s)://host:port`. */
  readonly origin: string
  /** WebSocket upgrades this relay admitted. */
  readonly connections: number
  /**
   * Upgrade REQUESTS, admitted or refused. A grant-protected relay answers 401
   * BEFORE the WebSocket opens, so `connections`/`rendezvous` never see that
   * dial; this ledger is what proves "dialed once" for #445.
   */
  readonly upgrades: number
  /** Completed `pending` → `start` → `ready` handshakes. */
  readonly rendezvous: number
  /** Terminate every live socket: a relay that dies MID-SESSION (#438). */
  dropAll(): void
  stop(): Promise<void>
}

/**
 * A `Logger` that writes nothing. `AbstractMessageStream` also CALLS its logger
 * (`this.log(...)`, not just the `.error`/`.trace` members), so the no-op has
 * to be a function with the members attached.
 */
export function silentRelayLogger(): Logger {
  const log = ((): void => {}) as unknown as Logger
  log.error = () => {}
  log.trace = () => {}
  log.enabled = false
  log.newScope = () => log
  return log
}

export async function startFakeRelay(options: FakeRelayOptions): Promise<FakeRelay> {
  if (!/^[a-f0-9]{64}$/.test(options.targetId)) {
    throw new Error('FakeRelay targetId must be 32 bytes of lowercase hex')
  }
  const log = silentRelayLogger()
  /** Desktop sockets, so `stop()` ends sessions a test left open. */
  const peers = new Set<WebSocket>()
  let connections = 0
  let upgrades = 0
  let rendezvous = 0
  let stopped = false

  // No HTTP route is served; only the upgrade is. A plain request gets a 404
  // rather than a hanging socket.
  const respond404 = (_request: unknown, response: import('node:http').ServerResponse): void => {
    response.writeHead(404, { connection: 'close' })
    response.end()
  }
  const server =
    options.tls === undefined
      ? createServer(respond404)
      : createHttpsServer({ key: options.tls.key, cert: options.tls.cert }, respond404)
  const wss = new WebSocketServer({
    noServer: true,
    // The relay selects the NON-SECRET protocol entry whenever the client
    // offers it. A grant is a bearer credential and is never echoed back.
    handleProtocols: (protocols) => (protocols.has(relaySubprotocol) ? relaySubprotocol : false),
  })
  // `ws` reports server-level failures through 'error', and an unhandled
  // 'error' event is process-fatal. No test asserts on this channel.
  wss.on('error', () => {})

  /**
   * Bridge one admitted session to the desktop. The client→desktop direction
   * is the stream's own async iterator (it decodes DATA frames and yields their
   * payloads); the desktop→client direction re-frames whatever `ws` delivers.
   */
  const bridge = async (relay: RelayWebSocket): Promise<void> => {
    const stream = new RelayStream(relay, { log, limits, direction: 'inbound' })
    const peer = new WebSocket(options.peerUrl)
    peers.add(peer)
    const opened = new Promise<void>((resolve, reject) => {
      peer.once('open', () => resolve())
      peer.once('error', reject)
    })
    peer.on('message', (data, isBinary) => {
      if (stream.writeStatus !== 'writable') return
      // A relay is byte-transparent: a text frame becomes its UTF-8 bytes.
      stream.send(isBinary ? bytesOf(data) : new TextEncoder().encode(String(data)))
    })
    // The desktop ended the session; close the client side the graceful way so
    // its stream reports NORMAL rather than a link loss.
    peer.on('close', () => {
      void stream.close().catch(() => {})
    })
    try {
      await opened
      for await (const chunk of stream) {
        if (peer.readyState !== WebSocket.OPEN) break
        peer.send(chunk instanceof Uint8Array ? chunk : chunk.subarray())
      }
    } catch {
      // Either end ended the session; the teardown below closes the other.
    } finally {
      peers.delete(peer)
      if (peer.readyState === WebSocket.OPEN || peer.readyState === WebSocket.CONNECTING) {
        peer.terminate()
      }
      // Settles NORMAL when the desktop left first and rejects when the relay
      // side is already gone; neither may escape as an unhandled rejection.
      void stream.close().catch(() => {})
    }
  }

  wss.on('connection', (socket) => {
    connections += 1
    const relay = adaptRelayWebSocket(socket)
    let pending: { sessionId: string; ownerEpoch: string } | undefined
    let bridging = false

    const refuse = (reason: string): void => {
      socket.close(1008, reason)
    }

    const onControl = (event: { data: unknown }): void => {
      if (bridging) return
      // Control messages are TEXT frames; a binary frame here is a protocol
      // violation, and `RelayStream` is the only thing allowed to decode one.
      if (typeof event.data !== 'string') {
        refuse('TEXT_REQUIRED')
        return
      }
      let control: ClientControl
      try {
        control = parseClientControl(event.data)
      } catch {
        refuse('INVALID_CONTROL')
        return
      }
      if (control.type === 'connect') {
        if (pending !== undefined || control.targetId !== options.targetId) {
          refuse('UNKNOWN_TARGET')
          return
        }
        pending = { sessionId: randomUUID(), ownerEpoch: randomUUID() }
        relay.send(JSON.stringify({ v: 1, type: 'pending', ...pending, limits, expiresInMs }))
        return
      }
      if (control.type === 'start') {
        if (
          pending === undefined ||
          control.sessionId !== pending.sessionId ||
          control.ownerEpoch !== pending.ownerEpoch
        ) {
          refuse('UNEXPECTED_CONTROL')
          return
        }
        const session = pending
        // Hand the socket over BEFORE the client can send its first DATA frame:
        // the control listener must not decode binary frames as JSON. No frame
        // can arrive in between — `ready` has not been written yet.
        relay.removeEventListener('message', onControl)
        bridging = true
        relay.send(JSON.stringify({ v: 1, type: 'ready', ...session, limits }))
        rendezvous += 1
        void bridge(relay).catch(() => socket.terminate())
        return
      }
      // `attach`, `listen` and `cancel` need a second session (or a listener
      // key); this fake serves one rendezvous per socket.
      refuse('UNEXPECTED_CONTROL')
    }
    relay.addEventListener('message', onControl)
  })

  server.on('upgrade', (request, socket, head) => {
    upgrades += 1
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    if (pathname !== rendezvousPath) {
      refuseUpgrade(socket, 404, 'Not Found')
      return
    }
    if (options.requireGrant === true) {
      // A grant-protected relay refuses BEFORE the WebSocket opens, so the
      // client's `open` handler never runs and the refusal surfaces as
      // `RelayAccessGrantError('upgrade_refused')`.
      refuseUpgrade(socket, 401, 'Unauthorized')
      return
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws, request))
  })

  const stop = async (): Promise<void> => {
    if (stopped) return
    stopped = true
    for (const client of wss.clients) client.terminate()
    for (const peer of peers) peer.terminate()
    peers.clear()
    const closed = new Promise<void>((resolve) => server.close(() => resolve()))
    server.closeAllConnections()
    wss.close()
    await closed
  }

  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => {
      server.removeListener('error', reject)
      resolve((server.address() as AddressInfo).port)
    })
  })

  const scheme = options.tls === undefined ? 'ws' : 'wss'
  const url = `${scheme}://127.0.0.1:${port}${rendezvousPath}`
  const origin = `${options.tls === undefined ? 'http' : 'https'}://127.0.0.1:${port}`
  return {
    get url() {
      return url
    },
    get origin() {
      return origin
    },
    get connections() {
      return connections
    },
    get upgrades() {
      return upgrades
    },
    get rendezvous() {
      return rendezvous
    },
    dropAll() {
      for (const client of wss.clients) client.terminate()
    },
    stop,
  }
}

/**
 * Write a bare non-101 status and hang up, the shape `ws`'s own
 * `abortHandshake` uses. The client reports the refused upgrade as an `error`
 * before `open`, and no `Sec-WebSocket-Protocol` is selected.
 */
function refuseUpgrade(socket: Duplex, status: number, reason: string): void {
  socket.once('finish', () => socket.destroy())
  socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`)
}

/** `ws` hands binary frames over as a Buffer, an ArrayBuffer or a Buffer[]. */
function bytesOf(data: RawData): Uint8Array {
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (Array.isArray(data)) return new Uint8Array(Buffer.concat(data))
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
}
