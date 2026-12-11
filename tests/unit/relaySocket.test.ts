import { EventEmitter } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import type { RelaySocketFactory, RelayWebSocket } from '@cherrystudio/relay-client'

import { relaySocketFactory } from '../../src/rpc/relaySocket.js'

/**
 * The relay client (issue #438) owns a socket factory contract narrower than the
 * one `ws` offers: a text frame must arrive as a STRING (the relay probe is
 * text), a binary frame as ArrayBuffer, `send` must report a dropped frame as
 * `0` instead of throwing, and the protocols argument must reach the WebSocket
 * constructor verbatim — it carries an access grant when one is used, so a
 * factory that drops it must fail instead of connecting unauthenticated.
 */

class FakeWebSocket extends EventEmitter {
  static last: FakeWebSocket | undefined
  static reset(): void {
    FakeWebSocket.last = undefined
  }

  binaryType = 'nodebuffer'
  readyState = 0
  bufferedAmount = 0
  protocol = ''
  readonly sent: unknown[] = []
  readonly closed: Array<[number | undefined, string | undefined]> = []
  terminated = 0

  constructor(
    readonly url: string,
    readonly protocols?: readonly string[],
    readonly options?: unknown,
  ) {
    super()
    FakeWebSocket.last = this
  }

  send(data: unknown): void {
    if (this.readyState !== 1) throw new Error('WebSocket is not open: readyState 3 (CLOSED)')
    this.sent.push(data)
  }

  close(code?: number, reason?: string): void {
    this.closed.push([code, reason])
    this.readyState = 3
    this.emit('close')
  }

  terminate(): void {
    this.terminated += 1
    this.readyState = 3
  }
}

type FactoryOptions = Parameters<typeof relaySocketFactory>[0]

function factory(): { impl: typeof FakeWebSocket; create: RelaySocketFactory } {
  const impl = FakeWebSocket
  const create = relaySocketFactory({} as FactoryOptions, impl as never)
  return { impl, create }
}

function open(socket: FakeWebSocket): void {
  socket.readyState = 1
  socket.emit('open')
}

describe('relay socket factory', () => {
  it('①a forwards the URL and the protocols verbatim, and passes them undefined when absent', () => {
    FakeWebSocket.reset()
    const { create } = factory()

    create('wss://relay.example.com/v1/relay', ['cherry-relay.v1', 'cherry-relay.grant.abc'])
    expect(FakeWebSocket.last?.url).toBe('wss://relay.example.com/v1/relay')
    // The protocols array carries the bearer grant; the factory must forward it
    // UNCHANGED (never rebuild, trim or log it) so the relay can select the
    // subprotocol and the grant protocol together.
    expect(FakeWebSocket.last?.protocols).toEqual(['cherry-relay.v1', 'cherry-relay.grant.abc'])

    FakeWebSocket.reset()
    create('wss://relay.example.com/v1/relay')
    expect(FakeWebSocket.last?.protocols).toBeUndefined()
  })

  it('①b delivers a text frame as a string and a binary frame as ArrayBuffer', () => {
    FakeWebSocket.reset()
    const { create } = factory()
    const socket = create('wss://relay.example.com/v1/relay') as RelayWebSocket
    const ws = FakeWebSocket.last as FakeWebSocket
    const seen: unknown[] = []
    socket.addEventListener('message', (event) => seen.push(event.data))

    // The relay answers a probe as TEXT; RelayStream only recognises that as a
    // probe when it is a string, so a Buffer here would be decoded as a binary
    // frame and fail the whole stream.
    ws.emit('message', Buffer.from('{"t":"probe"}'), false)
    ws.emit('message', new Uint8Array([1, 2, 3]).buffer, true)

    expect(seen[0]).toBe('{"t":"probe"}')
    expect(seen[1]).toBeInstanceOf(ArrayBuffer)
    expect(ws.binaryType).toBe('arraybuffer')
  })

  it('①c reports a dropped frame as 0 and otherwise as accepted, never throwing', () => {
    FakeWebSocket.reset()
    const { create } = factory()
    const socket = create('wss://relay.example.com/v1/relay') as RelayWebSocket
    const ws = FakeWebSocket.last as FakeWebSocket

    // A closed socket is the one case the relay client must SEE, not survive:
    // it reads the return value to abort the stream instead of silently
    // dropping bytes.
    expect(socket.send(new Uint8Array([1]))).toBe(0)

    open(ws)
    expect(socket.send(new Uint8Array([1]))).toBeUndefined()
    expect(ws.sent).toHaveLength(1)

    // A throw from the transport (a socket closed between the check and the
    // send) must become the same observable verdict.
    ws.readyState = 2
    expect(socket.send(new Uint8Array([2]))).toBe(0)
    expect(ws.sent).toHaveLength(1)
  })

  it('①d proxies protocol, readyState and bufferedAmount from the transport', () => {
    FakeWebSocket.reset()
    const { create } = factory()
    const socket = create('wss://relay.example.com/v1/relay') as RelayWebSocket
    const ws = FakeWebSocket.last as FakeWebSocket

    ws.protocol = 'cherry-relay.v1'
    ws.bufferedAmount = 1234
    expect(socket.protocol).toBe('cherry-relay.v1')
    expect(socket.readyState).toBe(0)
    expect(socket.bufferedAmount).toBe(1234)
  })

  it('①e an open listener attached after the socket opened still fires once', async () => {
    FakeWebSocket.reset()
    const { create } = factory()
    const socket = create('wss://relay.example.com/v1/relay') as RelayWebSocket
    const ws = FakeWebSocket.last as FakeWebSocket

    // The rendezvous attaches its open handler AFTER createSocket returns, and a
    // loopback open can land in that window. Losing it would hang the rendezvous
    // until its timeout for a connection that was already up.
    open(ws)
    const listener = vi.fn()
    socket.addEventListener('open', listener)
    await Promise.resolve()
    expect(listener).toHaveBeenCalledTimes(1)

    // The replay is one-shot; a later real open must not fire it again.
    ws.emit('open')
    await Promise.resolve()
    expect(listener).toHaveBeenCalledTimes(1)
  })

  it('①f forwards close and error, and removal stops delivery', () => {
    FakeWebSocket.reset()
    const { create } = factory()
    const socket = create('wss://relay.example.com/v1/relay') as RelayWebSocket
    const ws = FakeWebSocket.last as FakeWebSocket

    const onClose = vi.fn()
    const onError = vi.fn()
    const onMessage = vi.fn()
    socket.addEventListener('close', onClose)
    socket.addEventListener('error', onError)
    socket.addEventListener('message', onMessage)

    ws.emit('message', new Uint8Array([1]).buffer, true)
    ws.emit('error', new Error('boom'))
    expect(onMessage).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)
    expect(onClose).not.toHaveBeenCalled()

    socket.removeEventListener('message', onMessage)
    socket.removeEventListener('error', onError)
    ws.emit('message', new Uint8Array([2]).buffer, true)
    ws.emit('error', new Error('boom'))
    expect(onMessage).toHaveBeenCalledTimes(1)
    expect(onError).toHaveBeenCalledTimes(1)

    socket.close(1000, 'done')
    expect(ws.closed).toEqual([[1000, 'done']])
  })
})
