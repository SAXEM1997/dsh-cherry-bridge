import { describe, expect, it } from 'vitest'
import { refreshDelayMs } from '../../src/connection.js'

/**
 * The client schedules its token refresh against the DESKTOP's clock: the
 * `expiresAt` a desktop issues is in its own clock, so the schedule subtracts
 * the offset measured from `connection.ping.serverTime` (Cherry Studio App
 * `DesktopSession.ts:423-440`, spec §6.2).
 */
describe('refreshDelayMs', () => {
  it('normal 10-minute token refreshes 30 s before expiry', () => {
    expect(refreshDelayMs(600_000, 0, 0, 30_000)).toBe(570_000)
  })

  it('a desktop clock ahead is corrected by the measured offset', () => {
    // Same token, seen by a client whose local clock is 60 s behind: without
    // the offset the schedule would land at 630 s, ten seconds AFTER the
    // token's local expiry; with it, 30 s before the real expiry.
    expect(refreshDelayMs(660_000, 0, 60_000, 30_000)).toBe(570_000)
    expect(refreshDelayMs(61_200, 0, 60_000, 30_000)).toBe(600)
  })

  it('a negative remaining time uses the 30 s floor, never 1 ms', () => {
    expect(refreshDelayMs(0, 0, 0, 30_000)).toBe(30_000)
    expect(refreshDelayMs(5_000, 60_000, 0, 30_000)).toBe(30_000)
    // A desktop clock far ahead must not turn a spent token into a 1 ms loop.
    expect(refreshDelayMs(1_200, 0, 60_000, 30_000)).toBe(30_000)
  })

  it('an unparseable expiry falls back to the protocol TTL minus the margin', () => {
    expect(refreshDelayMs(Number.NaN, 0, 0, 30_000)).toBe(540_000)
  })

  it('short TTLs still refresh before expiry (half-remaining lead, capped by grace)', () => {
    expect(refreshDelayMs(1_200, 0, 0, 30_000)).toBe(600)
    expect(refreshDelayMs(100, 0, 0, 30_000)).toBe(50)
  })
})
