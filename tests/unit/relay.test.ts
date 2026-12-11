import { describe, expect, it } from 'vitest'
import { relayReserveMs, relayVerdict, RELAY_DETAIL_MAX, RELAY_ORIGIN_MAX } from '../../src/relay.js'

const relay = { origin: 'https://relay.example.com', targetId: 'ab'.repeat(32) }

describe('the relay verdict (issue #438)', () => {
  it('①a a refused upgrade is the grant arm, and the message names the self-host remedy', () => {
    const verdict = relayVerdict(new Error('Relay connection ended before ready'), relay, 'Unexpected server response: 401')
    expect(verdict.kind).toBe('grant-required')
    expect(verdict.message).toContain('Self-host a relay')
    expect(verdict.message).toContain('official Cherry Studio app')
  })

  it('①b 403 is the same arm: the relay answered, the answer was "not without a credential"', () => {
    expect(relayVerdict(new Error('x'), relay, 'Unexpected server response: 403').kind).toBe('grant-required')
  })

  it('①c anything else is reachability, worded with the transport detail', () => {
    const verdict = relayVerdict(new Error('connect ECONNREFUSED'), relay, undefined)
    expect(verdict.kind).toBe('unreachable')
    expect(verdict.message).toContain('ECONNREFUSED')
    expect(verdict.message).not.toContain('grant')
  })

  it('①d a peer-sized origin and detail are clipped to one bound, not forwarded whole', () => {
    const long = `https://${'a'.repeat(2_000)}.example.com`
    const verdict = relayVerdict(new Error('e'.repeat(5_000)), { ...relay, origin: long }, undefined)
    expect(verdict.message.length).toBeLessThan(RELAY_ORIGIN_MAX + RELAY_DETAIL_MAX + 100)
    expect(verdict.message).toContain('(+')
  })
})

describe('the relay budget reserve (issue #438 S4)', () => {
  it('②a no relay means no reserve: direct candidates own the whole budget', () => {
    expect(relayReserveMs(false, 30_000, 10_000)).toBe(0)
  })

  it('②b a relay reserves one attempt, capped by the per-attempt bound', () => {
    expect(relayReserveMs(true, 30_000, 10_000)).toBe(10_000)
  })

  it('②c a budget smaller than two attempts reserves half of it', () => {
    expect(relayReserveMs(true, 4_001, 10_000)).toBe(2_000)
    expect(relayReserveMs(true, 1, 10_000)).toBe(0)
  })
})
