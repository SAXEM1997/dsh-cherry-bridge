# ADR-0002: Borrow the official app's client-side policies where the wire is unchanged

- **Status:** accepted
- **Date:** 2026-12-30
- **Issues:** #469 (the upstream alignment batch this policy was first applied to)

## Context

The protocol packages describe the wire contract, but not how a client should
BEHAVE around it: how to schedule a token refresh when the host clock and the
desktop clock disagree, when a replay descriptor is trustworthy, which failed
content read is worth retrying, and whether one missing task method means the
whole scheduled-task face is gone. The official Cherry Studio app is the only
first-party client reference for those choices, and between v0.7.1 and v0.7.3 it
changed several of them.

The survey of desktop v2.2.9–v2.2.12 and app v0.7.1–v0.7.3 found no wire break
(wire version `[1]` unchanged; only additive fields and one new optional hello
bit). It did find four places where the app now behaves better than this plugin:

- **Token refresh under clock skew** — the app reads `connection.ping`'s
  `serverTime`, keeps `serverTime − Date.now()` as an offset, and schedules
  refreshes off the corrected remaining time; it also refreshes reactively when
  any other call answers `TOKEN_EXPIRED`. This plugin schedules purely from the
  host clock, so a host clock ahead of the desktop can produce a refresh timer
  of 1 ms and a host clock behind can let the token expire before the timer.
- **Replay descriptor consistency** — the app refuses a `mode: 'replay'`
  descriptor unless `fromCursor` equals the request and `highWatermark` is the
  same session/epoch and not below it. This plugin validates shape only.
- **Transient content-read retry** — the app retries an `agent.content.read`
  that failed with `RATE_LIMITED`, `TOKEN_EXPIRED` or `RESOURCE_EXHAUSTED`
  (unless the peer says `details.retryable === false`) twice, 50 ms then 150 ms,
  honouring `retryAfterMs` up to 5 s. This plugin replays a `RATE_LIMITED`
  content read once and degrades the rest.
- **Per-method task degradation** — the app treats `-32601` on
  `agent.tasks.list` / `agent.tasks.runs.list` as missing that call only, so a
  desktop exposing part of the task face still serves the rest. This plugin
  latches the whole face on any `-32601`.

## Decision

**1. Where the wire is unchanged and the app has a client-side policy that
constrains only our own calls, follow the app's policy.** Concretely for this
batch: clock-offset-corrected refresh scheduling plus reactive refresh on
`TOKEN_EXPIRED`; replay-descriptor consistency checks; the two-retry content
read policy; per-method `-32601` latching for `agent.tasks.*`. The
per-method latch keeps the existing probe semantics: a cursorless first-page
`agent.tasks.list` answering `NOT_FOUND` / `UPGRADE_REQUIRED` remains a verdict
about the whole face.

**2. Keep our documented divergences.** Following the app is not a licence to
erase the plugin's own contracts. The app's policy is a starting point; where
this repo has written a stricter or different rule (content integrity is fatal,
`byteLength` is tolerated, `RATE_LIMITED` fails a whole read rather than
degrading, rate budgets are ours), that rule stays. This batch changes only the
retry cadence and the latching granularity, not those classes.

**3. The app is a source of evidence, not a specification.** Each borrowed
policy is implemented against the protocol types and this repo's own seams,
with a test that fails without it. App line numbers are cited as provenance in
the design doc and tests; they are not API contracts. Where the app's code
depends on app-only state (foreground/network-change events, its Cloud grant
state), it does not transfer and is not borrowed.

**4. Protocol pins follow the verified desktop, not only the surface we call.**
When the latest verified desktop ships newer protocol packages that are additive
(0.13.0/0.3.0 → 0.14.1/0.3.2), align the pins, the lock, the contract assertions
and the docs in the same batch, even if no code we call changed. A pin that
lags the desktop it claims to be verified against makes the verification claim
ambiguous.

## Consequences

- Borrowing a policy means adopting its edge cases too: a token that a hostile
  host clock keeps "expired" refreshes at the 30 s floor, not in a 1 ms loop; a
  content read can now take up to ~200 ms (plus `retryAfterMs`) longer before it
  degrades; a `-32601` verdict is per method, so an old desktop that answers
  `-32601` to every task call may pay one failed call per method instead of one
  per connection (one per method per connection, since the latch is still
  cleared on reconnect).
- The app's exact constants (50/150 ms, 5 s cap, 30 s floor, 5 s offset-change
  threshold) are local policy values in `src/connection.ts`; they carry protocol
  or app provenance comments and can be tuned without a protocol change.
- A future upstream review should re-read the app's client-side changes with
  this ADR in hand: the question is not only "does the wire still match" but
  "has the app changed a policy we consciously copied?".

## What this does not decide

- Whether to adopt app features that need UI surfaces or app-only state
  (avatar cache presentation, relay admission grace, liveness probes on network
  change). Those are not client-side call policies and stay out.
- Which new protocol surface to expose as a tool. That is a product call; this
  ADR only governs the behavior around the calls we already make.
- Any minimum desktop version gate. The protocol has no such field; decoding is
  tolerant by design.

## References

- `docs/superpowers/research/2026-12-30-cherry-updates.md` — the survey and the
  app line references this ADR summarizes.
- `docs/superpowers/specs/2026-12-30-cherry-2.2.12-followups-design.md` — the
  behavior contract for the four borrowed policies.
- App v0.7.3 (`/workspace/dsh/.scratch-csa`): `DesktopSession.ts:29-31,
  290-311,423-440`, `remoteAgent/remoteContent.ts:70-124`,
  `remoteAgent/SessionSync.ts:337-355`.
- `docs/adr/0001-optional-capability-negotiation.md` — the probe/latch rules the
  per-method task latch extends.
