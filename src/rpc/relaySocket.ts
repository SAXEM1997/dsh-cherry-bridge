import type { RelaySocketFactory, RelayWebSocket } from '@cherrystudio/relay-client'
import { WebSocket } from 'ws'
import type { ClientOptions } from 'ws'

type MessageListener = (event: { data: unknown }) => void
type StateListener = () => void
type SocketEvent = 'message' | 'open' | 'close' | 'error'

/** The subset of the `ws` constructor a factory needs; injectable so a unit test needs no socket. */
export type WebSocketConstructor = new (
  url: string,
  protocols?: readonly string[],
  options?: ClientOptions,
) => WebSocket

/**
 * Adapts a `ws` socket to the `RelaySocket`/`RelayWebSocket` contract of
 * `@cherrystudio/relay-client` (issue #438). Four differences from a plain
 * `RemoteSocket` wrapper make a separate adapter necessary:
 *
 * - **Text stays text.** The relay answers a probe as a TEXT frame and
 *   `RelayStream` only recognises it as one when it arrives as a string; `ws`
 *   hands every message over as a Buffer.
 * - **A dropped frame is `0`, not a throw.** `RelayStream.writeFrame` reads the
 *   return value to abort the stream instead of silently losing bytes.
 * - **`protocol` is observable.** With an access grant the rendezvous checks the
 *   selected subprotocol, which is how a factory that drops `protocols` is
 *   caught instead of connecting unauthenticated.
 * - **`open` may have already happened.** The rendezvous attaches its handler
 *   after `createSocket` returns, and a loopback open can land in that window.
 *
 * The `protocols` argument is forwarded VERBATIM and never logged: it carries
 * the bearer access grant whenever one is used.
 */
export interface RelaySocketFactoryWithFailure extends RelaySocketFactory {
  /**
   * The last pre-open failure this factory's sockets reported, as the transport
   * worded it (e.g. `Unexpected server response: 401`). The pairing dial reads
   * it to tell "the relay REFUSED the upgrade" (a grant-protected entry) from
   * "the relay could not be reached" — a distinction the relay client itself
   * only makes when it has a grant to send, and we never have one.
   */
  lastFailure(): string | undefined
}

export function relaySocketFactory(
  options: ClientOptions = {},
  Impl: WebSocketConstructor = WebSocket as unknown as WebSocketConstructor,
): RelaySocketFactoryWithFailure {
  let lastFailure: string | undefined
  const factory = ((url: string, protocols?: readonly string[]) =>
    new RelayWebSocketAdapter(new Impl(url, protocols, options), (message) => {
      lastFailure = message
    })) as unknown as RelaySocketFactoryWithFailure
  factory.lastFailure = () => lastFailure
  return factory
}

/** Wrap an ALREADY-CONNECTED `ws` socket in the relay socket contract (tests use this for the relay's own side). */
export function adaptRelayWebSocket(ws: WebSocket): RelayWebSocket {
  return new RelayWebSocketAdapter(ws)
}

class RelayWebSocketAdapter implements RelayWebSocket {
  readonly #ws: WebSocket
  readonly #message = new Set<MessageListener>()
  readonly #open = new Set<StateListener>()
  readonly #close = new Set<StateListener>()
  readonly #error = new Set<StateListener>()
  #opened = false
  readonly #onFailure: ((message: string) => void) | undefined

  constructor(ws: WebSocket, onFailure?: (message: string) => void) {
    this.#ws = ws
    this.#onFailure = onFailure
    // Set before any listener attaches: RelayStream re-assigns it, and the
    // relay's own frame decoder accepts only ArrayBuffer.
    ws.binaryType = 'arraybuffer'

    ws.on('message', (data: unknown, isBinary: boolean) => {
      const payload = isBinary ? binaryPayload(data) : textPayload(data)
      for (const listener of [...this.#message]) listener({ data: payload })
    })
    ws.on('open', () => {
      this.#opened = true
      for (const listener of [...this.#open]) listener()
    })
    ws.on('close', () => {
      for (const listener of [...this.#close]) listener()
    })
    // Attached unconditionally: an unhandled 'error' is process-fatal, and the
    // consumer observes the failure through its own listener.
    ws.on('error', (error: Error) => {
      // Recorded BEFORE the fan-out: a listener that settles the attempt must be
      // able to read the reason it failed.
      this.#onFailure?.(error?.message ?? '')
      for (const listener of [...this.#error]) listener()
    })
  }

  get binaryType(): string {
    return this.#ws.binaryType
  }

  set binaryType(type: string) {
    this.#ws.binaryType = type as WebSocket['binaryType']
  }

  get readyState(): number {
    return this.#ws.readyState
  }

  get bufferedAmount(): number {
    return this.#ws.bufferedAmount
  }

  get protocol(): string | undefined {
    return this.#ws.protocol
  }

  send(data: string | Uint8Array): void | number {
    // 0 is the contract's "a nonempty frame was dropped" verdict: the stream
    // aborts instead of pretending the bytes went out.
    if (this.#ws.readyState !== 1) return 0
    try {
      this.#ws.send(data)
      return undefined
    } catch {
      return 0
    }
  }

  close(code?: number, reason?: string): void {
    this.#ws.close(code, reason)
  }

  addEventListener(type: SocketEvent, listener: MessageListener | StateListener): void {
    if (type === 'message') this.#message.add(listener as MessageListener)
    else if (type === 'close') this.#close.add(listener as StateListener)
    else if (type === 'error') this.#error.add(listener as StateListener)
    else {
      // Replay once: the socket may have opened between createSocket and this
      // call. The listener is consumed by the replay — a future real 'open'
      // must not fire it a second time.
      if (this.#opened) {
        queueMicrotask(() => (listener as StateListener)())
        return
      }
      this.#open.add(listener as StateListener)
    }
  }

  removeEventListener(type: SocketEvent, listener: MessageListener | StateListener): void {
    if (type === 'message') this.#message.delete(listener as MessageListener)
    else if (type === 'close') this.#close.delete(listener as StateListener)
    else if (type === 'error') this.#error.delete(listener as StateListener)
    else this.#open.delete(listener as StateListener)
  }
}

function textPayload(data: unknown): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]).toString('utf8')
  return String(data)
}

function binaryPayload(data: unknown): ArrayBuffer {
  if (data instanceof ArrayBuffer) return data
  if (Array.isArray(data)) return toArrayBuffer(Buffer.concat(data as Buffer[]))
  if (data instanceof Uint8Array) return toArrayBuffer(data)
  return toArrayBuffer(Buffer.from(data as ArrayBufferLike))
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength)
  copy.set(bytes)
  return copy.buffer
}
