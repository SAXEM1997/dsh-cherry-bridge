import type { RelayEndpoint } from '@cherrystudio/remote-protocol'
import { clipText } from './text.js'

/**
 * The cap on a relay ORIGIN inside a verdict (issue #438). The peer supplies
 * it, `relayOriginSchema` allows 2,048 characters, and a verdict is rendered
 * into a tool result, an SSE frame and a console line — so the one field has
 * ONE bound, shared by every face rather than redeclared per file.
 */
export const RELAY_ORIGIN_MAX = 240

/** The cap on the transport's own wording inside a relay verdict. */
export const RELAY_DETAIL_MAX = 240

export type RelayVerdictKind = 'grant-required' | 'unreachable'

export interface RelayVerdict {
  kind: RelayVerdictKind
  message: string
}

/**
 * The relay dial's verdict, shared by pairing and the pool so the two cannot
 * drift into two spellings of one judgement.
 *
 * A refused UPGRADE is the grant arm: the relay answered, and its answer was
 * "not without a credential". The status line lives ONLY in the socket's own
 * last error — `connectRelayStream` words a refused upgrade generically, and
 * raises its `RelayAccessGrantError` solely when it was GIVEN a grant, which
 * this plugin never has. Everything else is reachability.
 */
export function relayVerdict(
  error: unknown,
  relay: RelayEndpoint,
  socketFailure: string | undefined,
): RelayVerdict {
  const origin = clipText(relay.origin, RELAY_ORIGIN_MAX)
  // The UPGRADE wording, not a bare status number: an origin whose port is
  // literally 401/403 puts "40x" into an ECONNREFUSED message, and matching
  // that would send an operator to self-host a relay that is simply down
  // (#438 round 3).
  if (/response: 40[13]/.test(socketFailure ?? '')) {
    return {
      kind: 'grant-required',
      message:
        `the relay at ${origin} refused the connection (HTTP 401/403): this entry is ` +
        'grant-protected, and this plugin cannot present a Cherry Cloud access grant. ' +
        'Self-host a relay and point the desktop at it, or pair from the official Cherry Studio app.',
    }
  }
  const detail = clipText(error instanceof Error ? error.message : String(error), RELAY_DETAIL_MAX)
  return { kind: 'unreachable', message: `relay ${origin} unreachable: ${detail}` }
}

/**
 * How much of a dial budget the relay gets when an invitation offers one
 * (issue #438 S4). Direct candidates run against `dialDeadline - reserve`, so
 * a long list of dead addresses cannot spend the whole budget before the relay
 * is even tried. A reserve of HALF the budget (capped by the per-attempt bound)
 * keeps the direct walk first choice without letting it starve the fallback.
 */
export function relayReserveMs(
  hasRelay: boolean,
  dialBudgetMs: number,
  connectTimeoutMs: number,
): number {
  if (!hasRelay) return 0
  return Math.min(connectTimeoutMs, Math.floor(dialBudgetMs / 2))
}
