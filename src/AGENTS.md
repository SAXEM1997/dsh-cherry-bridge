# AGENTS.md — `src/`

The server half of the bridge: the connection pool, the JSON-RPC client, pairing,
the sixteen tools, the HTTP face and the settings bundle's API.

Loaded automatically when a file tool touches `src/**` (a `bash`-only turn does
not load it). It holds the CONTRACTS — the protocol basis, the invariants each
one defends, and the upstream facts they rest on. The flow, the build facts and
the release steps are in the root [`AGENTS.md`](../AGENTS.md).

---

## Protocol basis

Pinned at **exact versions**, no `^`, with contract assertions on the pins:

| Package | Version |
| --- | --- |
| `@cherrystudio/remote-protocol` | `0.13.0` |
| `@cherrystudio/remote-transport` | `0.3.0` |
| `ws` | `8.22.0` |
| `zod` | `4.3.4` |

Desktop versions ship: 2.2.7–2.2.8 → 0.13.0 / 0.3.0; 2.2.5 → 0.10.0 / 0.2.8;
2.2.2 → 0.8.0 / 0.2.6; 2.1.8–2.1.10 → 0.7.0 / 0.2.5. The wire VERSION (`[1]`)
is identical across all of them, and later releases only ADD surfaces (table
below); the 0.13.0 bump (#437) is for QR v4 — a 0.10.0 client still speaks
to 2.2.8.

**Wire budget (from `remoteLimits` in the protocol package):**

| Limit | Value | Consequence in this plugin |
| --- | --- | --- |
| `recordBytes` | 65,536 (64 KiB) | one record above it **aborts the connection** (the transport kills it), so every in-flight request fails |
| `contentBytes` | 24,576 (24 KiB) | the slice size for one `agent.content.read` |
| `pageItems` | 100 | the protocol's single-page hard cap; `hello` may negotiate smaller |
| `unackedBytes` | 262,144 (256 KiB) | beyond this much un-acked delivery the peer HOLDS `agent.events`, terminal included; we ack at ¼ of it (hello value, else this) (#212) |

Through 2.1.7 the desktop's `pageOf` pages by **count alone** (2.1.8's byte
budget aside): `pageItems: 100` fat parts produced a record
the transport killed — reading a complex session reset the connection. The
byte-safe clamps (`defaults.ts`: a 4-bytes-per-char worst case over the peer's
4,096-char `INLINE_TEXT_LIMIT`, +2 KiB margin) fix it; the effective page size
is `min(negotiated pageItems, clamp)`.

**Upstream context (#21854, shipped in 2.1.8).** A `PAGE_ITEM_BYTES` byte budget
(62,279) was added to every paged `agent.*.list` face (`pageOf` truncates,
`queryPage` re-queries a keyset page at a halved limit); an item that cannot fit
raises `RESOURCE_EXHAUSTED`. No release through 2.1.7 carries it, so the clamps
stay.

Follow-up [`#21951`](https://github.com/CherryHQ/cherry-studio/issues/21951):
an item above the budget **dead-ends the cursor** and is reported retryable. A
peer may therefore come back with a page **shorter** than requested while still
promising more — our walk follows that (`toolsListWalkCompat.test.ts` T2) — and
must never come back **longer** (`CherryPage.pageOverflow`).

**Paged summaries (#105).** The hello `agentMessageSummariesVersion` bit is
stored beside `limits` per hello (absent when unadvertised — no reconnect
inherits it); ONE helper (`messageListRequest`) serves both walks and sends
`partsMode: 'paged'` only at exactly `1`. Parts keep their clamp, the message
page widens to the negotiated `pageItems`, and `RESOURCE_EXHAUSTED` with
`details.retryable: false` says retrying cannot help.

**Advertised endpoints (#143).** The hello `connectionEndpointsVersion` bit
(strictly `1`; absent through 2.1.3) unlocks ONE best-effort
`connection.endpoints` (`{domain:'agent'}` → `{desktopIdentity, endpoints,
relay?}`) per handshake, awaited INSIDE it after authenticate, bounded by
`ENDPOINTS_LEARN_TIMEOUT_MS` (2 s) so one hung call cannot outlive a tool's
`connecting` window. EVERY failure is silent: `#learnEndpoints`
wraps everything after the capability gate in one `catch` and cannot reject.
An answer not naming the pinned `desktopIdentity` is discarded WHOLE;
`advertisedSnapshot` filters endpoints by `advertisedEndpointSchema` (loopback
rejected, host normalized) and the relay by `relayEndpointSchema`, one junk
entry never discarding the other half. Learned hosts join the archive as
candidates — see [Device archive](#device-archive-schemeport-per-host).

**Relay dialing (#438).** `@cherrystudio/relay-client@0.1.0` (pinned; deps
`relay-protocol` + `@libp2p/utils`) reaches a desktop with no public address.
It declares **no license** (`relay-client` and `relay-protocol` alike, while the
protocol/transport pins are MIT) — an accepted risk recorded here, not a
forgotten column: both are Cherry first-party packages pulled from the public
registry, never redistributed by this tarball (they are `dependencies`,
externalized in `dist`), and the answer is an upstream license, not a vendored
copy. `connection.endpoints` carries `relay:{origin,targetId}`; QR v4 may be
relay-ONLY (`endpoints: []`). Dial order: every direct candidate, THEN the relay
once (a relay-only record walks straight to it) — and the DIRECT phase is
bounded to ONE connect timeout when a relay exists (the official app races the
relay at 5 s; we cap the walk instead): no candidate STARTS on a spent budget,
and each admitted dial is clamped to what is left, so stale addresses cannot
starve the fallback. The budget bounds the WALK, not one attempt's handshake —
the Noise/hello phase is bounded by the connection timeout and the rpc default.
Pairing reserves the relay's slice the same way (`relayReserveMs`). A relay link is WATCHED like a socket (`stream.on('close')`
→ `#onLinkLost`), or a dead relay would look online until the next request.
The archive keeps the endpoint in `DeviceRecord.relay` (OPTIONAL, versionless
like `forgottenHosts`), taught by each handshake via `learnRelay`; `relay: null`
never clears it, and a re-pair under the same id is refused by the pin guard.
A refused UPGRADE (401/403, read off the socket's last error: we never send a
grant) is `relay-grant-required` — the official entry wants a Cherry Cloud
grant we cannot mint, so the verdict names self-hosting instead of retrying;
everything else is `relay-unreachable`. Both faces render the verdict through
ONE helper (`src/relay.ts`), which clips the peer-supplied origin.
The `origin` rules are the PIN's (`relayOriginSchema`).

**Pacing: two tiers against the desktop's allowances.**

| Tier | Methods | Desktop allowance | Default |
| --- | --- | --- | --- |
| `shared` | every business RPC but content reads | 64 req/s (≤2.1.6), **256 req/s** (≥2.1.7) | `rateBudgetPerSecond` = **32** |
| `content` | `agent.content.read` alone | 512 req/s (both) | `DEFAULT_CONTENT_READ_BUDGET_PER_SECOND` = **256** |

- **An over-budget request's verdict is generation-dependent**: through 2.1.6
  the desktop closes the whole session (`1011`); from 2.1.7 (PR #21687) it
  refuses that one request (`RATE_LIMITED` + `retryAfterMs`) and keeps the
  session. The generations cannot be told apart before one answers, so the
  default is sized for the harsher: 32/s is 2× under 64, 8× under 256; content 2×
  under 512.
- The tier is chosen by `classifyRateTier`, an **exact match**, not a prefix:
  widening it gives a shared-tier method the content budget silently.
- The content tier is **not a config key** — it derives from the one injected
  shared budget at 8:1, so lowering `rateBudgetPerSecond` lowers both, and is
  **capped at the peer's 512/s** (both generations), so a shared budget above 64
  stops scaling it.
- Since 2.1.6 the desktop externalizes every part over **4,096 characters**,
  making multi-slice content walks the common case.

## Design decisions and invariants

These are load-bearing; the code comments are the long version.

### Transport loss: reads replay once, commands never

- A **read** method that loses its link mid-flight is replayed **once**, after a
  reconnect and through a **fresh** rate-limit admission (no replay storm). A
  second loss, or a torn-down connection lifecycle, yields a structured lost
  error (`TransportLostError`, retryable) instead of an endless retry. The
  replay waits at most `transportRetryWaitMs` (default 5 s).
- A **command** (`cherry_send` / `cherry_create` / `cherry_respond` /
  `cherry_cancel`) is **never replayed**. A lost reply is not a verdict — the
  command stays uncertain and is recovered by **receipt**: the caller retries
  with the **original `commandId`**, and the desktop's command ledger replays
  the original receipt. Only the same id with a *different* body is an
  idempotency conflict.

### Uploads: binary chunks on the same channel

hello `agentUploadsVersion:1` is `limits.uploads`; absent refuses attachments.

- `prepare` → 1 MiB `{kind:'upload'}` records (window 2), each acked by
  `uploads.ack`; `complete` carries sha256; `get` polls to ready; a later
  failure cancels.
- `present` is best-effort (`accepted:false` still sends the uploadIds, no
  `selectionId`); `rejected` frees staging records and `interrupted` keeps them.
  Blank text needs attachments. Limits: 8 files, 1 GiB each, 2 GiB.
- Upload failures are `upload-failed`; `reason` is a code the PEER stated, or
  `LINK_LOST` when a link loss could not resume; a LOCAL failure (an I/O errno)
  carries none (#312, #334, #339). A LINK loss is not a verdict: `uploads.get`
  → `resume` from `committedOffset` once, then `ready` is certified by hashing
  locally (#327); the retry waits `DEFAULT_UPLOAD_RESUME_WAIT_MS` (30 s), and an
  unresumed loss cancels the staged record and reports `LINK_LOST`.
  Pre-observe every in-flight chunk promise: a teardown rejects them all at
  once, and an unobserved one is process-fatal.

### The `connecting` window: waited out, then judged

- The pool builds a `DeviceConnection` on **first touch** and dials it at once
  (`connectionFor`), so a tool called in the same tick — or during a reconnect —
  observes `connecting`: **an attempt in flight, not a verdict** (answering
  `device-unavailable` about it was the old bug).
- `#resolve` (the eleven device tools; `cherry_devices` and `cherry_unpair` take
  their own paths) and `cherry_devices`' rows wait for that
  attempt, bounded by `DEVICE_SETTLE_WAIT_MS` = 5 s: the wait ends on the first
  transition out of `connecting`, or on the bound with the state it finds, so the
  error face is the same — just later, after the attempt had its chance (before
  any wait answer's `AssemblyDeadline`).
- **Only `connecting` is waited on.** `offline` (parked in backoff), `disabled`
  and `identity-mismatch` answer at once: no wait can change them, and a
  powered-off desktop would pay the bound on every call. Nothing here starts a
  dial — the pool already did — so tools still never dial implicitly; kicking a
  device out of backoff is separate work.

### Memory: 32 MiB per ref, ~3× assembly, 4 refs at once

- `MAX_EXTERNALIZED_BYTES` = 32 MiB caps **one `{ref}`**, the same ceiling the
  official client applies. It is a refusal to start a walk that could never
  finish, not a proof about the content. A part above it is `unavailable`.
- Assembling one ref's content holds roughly **3× its size** at peak: the
  decoded slices, the single concatenation the digest and decoder need, and
  the decoded string. That is the price of never hashing a mutable buffer.
- An aggregate reads refs **sequentially**, so its own peak is one ref's 3×.
  Across calls, ONE process-wide gate (`ContentReadGate`, issue #39) bounds how
  many refs are being assembled at once: `DEFAULT_CONTENT_READ_CONCURRENCY` = 4,
  the official client's read-concurrency policy. The whole engine — every tool
  call, every device — shares it, so the ASSEMBLY peak is
  **4 × 3 × 32 MiB = 384 MiB worst case**, and in ordinary traffic
  `4 × 3 × (the declared size)`.
  It bounds what is ASSEMBLED, not everything resident: the caller keeps the
  finished content OUTSIDE this product (up to one message per concurrent read;
  `AGGREGATE_BYTES` is judged between messages), plus the parts cache's 32 MiB
  per device.
- **A slice window does not change that peak (#329).** Slices are decoded as
  they are CONSUMED, so the 3× stands per content; the window costs at most 8
  undecoded slices, fills only by PREDICTION (a run of full contiguous slices
  fixes the stride, any deviation DISCARDS it), and is never awaited, only
  pre-observed. Its effective width is `min(8, reported / 2)`.
- **The gate's boundary with the deadline (issue #21).** While a caller is
  QUEUED it honours its budget: at the deadline it leaves the queue and fails
  (`ContentGateTimeoutError` → the part degrades to `unavailable`). A slot that
  frees after the deadline but before that timer runs is RE-CHECKED and passed
  on, never spent. A RUNNING walk is never interrupted by the gate — its
  per-slice requests carry the deadline to the transport. Interrupting in both
  places would make "cancelled but still reading" unexplainable.

### Read cache: the parts-list RESULT, fenced by the peer's own revision

`cherry_read` and the terminal/timeout/idle aggregates share ONE projection
(`#projectMessage`), in two steps: obtain the parts RECORDS (one
`agent.parts.list` walk), then project them (one digest-verified
`agent.content.read` walk per externalized `{ref}`). The cache sits BETWEEN the steps —
lookup before the list, store after it — and holds the LIST, never the
projection. An unchanged message costs no repeat `agent.parts.list`
RPC on send → wait → read rounds, while every read still re-fetches and
sha256-verifies every `{ref}`'s bytes (a corrupted ref behind an unchanged
revision fails with `ContentIntegrityError`; `toolsReadCache.test.ts` T1b pins
this beside the cache).

- **Entry & key**: the `agent.parts.list` result — `{revision, page}` — keyed
  `<deviceId>\0<messageId>` (device-scoped: a message id is the peer's; two
  desktops can issue the same one). The revision is the FENCE, not part of the
  key, and it covers parts RECORDS only: the cache inherits the peer's own
  `REVISION_EXPIRED` staleness class and adds none — and no more strength: the
  revision is a millisecond wall clock, so two writes inside one millisecond
  can keep it equal while the parts differ — a shared property of the scheme,
  not one the cache invented.
- **Never cached**: a row with an EMPTY revision (no fence — defensive only;
  `messageRevision` is a strict decimal), a TRUNCATED
  parts page (a short list
  from a transient fault is retried, never remembered; the refusal is
  reason-blind so a future reason cannot reintroduce the bug), and a page above
  `MESSAGE_CACHE_ENTRY_BYTES` (1 MiB; walked fresh rather than allowed to crowd
  out a device's working set).
- **A failed part does NOT forget the list**: degradation happens in
  projection; the held records stay the peer's complete answer and every part
  is re-attempted next read.
- **Sizing**: `JSON.stringify(page.items).length` (the `AGGREGATE_BYTES`
  proxy) — it excludes `{ref}` text but INCLUDES inline text, so a few hundred
  fat parts can reach the 1 MiB entry cap. `MESSAGE_CACHE_BYTES_PER_DEVICE` =
  32 MiB; an entry over either cap is refused, never stored by evicting the
  device wholesale.
- **Eviction is FIFO** — `Map` order IS the policy (the same choice `#remember`
  documents). A **refresh keeps the key's insertion position** (a rewrite, not
  a use; delete-then-set would make it LRU). Room is made BEFORE a
  write for the write's **growth** (`bytes - previous`, zero when it shrinks),
  so a device never passes budget on either path — the refresh-that-grew case
  is the one that used to slip through. `#dropCachedMessage` is the ONE delete
  path (totals cannot drift from the map); the loop skips the key being written
  (self-eviction would reorder it). A drop warns once per insert that dropped
  anything: device and count only, never a message id.
- **A hit hands the PAGE out BY REFERENCE** — safe while projection only reads
  it; a mutator must copy first.
- **A read in flight is SHARED; the list is not (#365, #367).** Two callers
  asking for one `{ref}` join ONE read, keyed by the connection plus every ref
  field the walk READS; the entry drops when it SETTLES (de-duplication, never a
  cache). The gate slot is taken INSIDE it, so a joiner takes none, and the
  DECODE happens inside too — the 3× above counts the decoded string. A BUDGETED
  read never joins. `SessionSubscriptions.ensure` follows the same rule, but only
  when the joiner wants no REPLAY or the same one: a wait's recovery re-ensures
  from its cursor, and a checkpoint cannot answer that.
- **A replay subscription is ACTIVATED, and resumes at the APPLIED cursor
  (#369).** `subscribe` answers `prepared` in BOTH modes and the peer pumps only
  after `activate`, which accepts the cursor the caller APPLIED — so the session
  starts at `fromCursor`, never the descriptor's high watermark.
- **Invalidation** rides `#forgetDevice` with the three session caches;
  `#watchConnection` routes `offline` / `identity-mismatch` there. An ordinary
  link loss also publishes `offline`, so a reconnect drops the cache — one
  re-walk per session, the documented cost.

### Walks: what is tolerated, what is refused

- **Empty pages.** The desktop's pinned-list walk legally answers
  `{items: [], nextCursor: 'entity:'}` once per walk (the pin→entity
  transition). Tolerance is **2 consecutive** advancing empty pages, the **3rd**
  refuses; any non-empty page resets the count.
- **A page whose `items` is not an array** (wrong type, or absent) is a
  PROTOCOL violation, refused on EVERY page, terminal or not: `pageOf` types the
  field `array(item)`, so a page with no rows says `items: []`. Read as an empty
  page it loses a whole page silently — on a terminal page even as
  `truncated: false`. The throw names the shape it got (`missing`, `null`, …)
  and never the payload, and runs **before** the dropped-item bookkeeping.
- **Cursors.** A non-advancing cursor is refused, and so is one that **loops
  back** to a served position (a `seen` set per walk). `MAX_AGGREGATE_PAGES`
  (10,000) backstops every other non-terminating shape.
- **Ordering of guards.** The stuck-cursor check runs **before** the empty-page
  tolerance, so tolerating empties cannot blunt the no-progress guard.
- A truncated walk is **always surfaced** (`truncationReason` + stop-point
  token), never a silent short result or a partial passed off as complete.
- **An overshooting page is absorbed, not refused.** `limit` is a MAXIMUM, so a
  page carrying more is a peer fault -- but throwing would make the list
  unreadable. The walk takes what its ceiling allows and **re-uses the position
  it SENT**: the page's own `nextCursor` sits past items it never collected, so
  a resume from it would skip them. `CherryPage.pageOverflow` records the case
  and `messageResumeToken` then prefers the exact `after:` anchor.
- A **resume** (an `after:` anchor scan) obeys every guard above; its own two
  failures are an anchor on no page up to the peer's last one, and a scan past
  `MAX_ANCHOR_SCAN_PAGES` — both throw. A scan asks for a FULL page whatever the
  caller's `limit`: its items are discarded either way.

### Wait answers: one absolute deadline

The aggregate behind `cherry_send(wait: true)` / `cherry_wait` runs AFTER the
caller's wait window, so the window cannot bound it — and it once had no bound
at all: since #12 a read whose link dies waits up to `transportRetryWaitMs`
(5 s), so a flapping link's ~30 requests each absorbed it (#3, #21).

- **One instant, derived once.** `AssemblyDeadline` = `startedAt + window +
  clamp(window, WAIT_ANSWER_TAIL_FLOOR_MS, WAIT_ANSWER_TAIL_MS)` — floored at 1 s
  (a 1 ms budget would return the stub receipt for a reply one round trip away)
  and capped at 15 s (one 32 MiB `{ref}` is ~1,365 slices, whose 5 ms admission
  spacing alone costs ~7 s; the walk is bounded to 20 messages). It rides
  `performance.now()`, the waiter's own clock.
- **Every wait is charged to it, where the wait happens.** The rpc layer clamps
  a request's own timeout to `min(timeoutMs, remaining)` (so a budget farther
  away never lengthens one, and one stuck request cannot eat a whole answer);
  the connection refuses a request — and a replay — once it has expired
  (`RpcDeadlineExceededError`), caps the reconnect wait by the remaining budget,
  and judges the PACING ADMISSION before taking it (a spent budget buys no
  slot) as well as after (taking one can consume the last of the budget). The
  walk re-judges the deadline BEFORE every request so a spent budget never
  spends an admission and a round trip, and between messages so one message's
  parts walk cannot start with no time left. One bound is left over: a request
  ALREADY queued for its pacing slot is released by the limiter, so it can be
  refused up to one `#minGapMs` late (36 ms shared, 5 ms content). Refusing it
  earlier needs deadline-aware pacing — a separate piece of work.
- **A spent budget is a STOP, not a failure.** The message walk and the parts
  walk stop where they are and report `'deadline'` — the third
  `truncationReason`, beside `'limit'` and `'aggregate-bytes'` — and the content
  already read is returned (spec §3.6: a timeout answer exists to hand back
  partial content). A message whose own parts were cut carries
  `partsTruncated: 'deadline'` + `incomplete`. A CONTENT slice has no verdict of
  its own to report: it is one part inside a message, so the part is marked
  `unavailable` (the degradable class — the bytes could not be verified) and the
  message's ordinary projection flags it `incomplete`. **Only** the two
  time-exhaustion classes are converted: a peer refusal, an offline device or an
  integrity failure after the deadline still surfaces as itself, because
  reporting it as `'deadline'` would send the caller looking at their own clock.
- **`clampedByDeadline` is a flag, not a clock test.** A timer may fire a
  millisecond early, so "has the deadline passed by the time I handle the
  rejection" is a race; `RequestTimeoutError` records whether its timeout was
  DERIVED from the deadline, a fact about how the error was produced.
  A plain client timeout (the 60 s default) is not the budget and is not
  converted.
- **The snapshot is inside the budget and inside the degrade arm — on the
  terminal and timeout faces.** Both start with `agent.sessions.get` (it carries
  `historyRevision`); it rides the same deadline, and its failure degrades to
  the stub receipt (`aggregateError` + `guidance`) exactly like a failed walk —
  the #3 invariant: a run's verdict and its identifiers survive a content
  failure. A dead link there once made `cherry_send` reject.
  The IDLE face is different (issue #51): its
  `agent.sessions.get` is the §6 PRECONDITION that decides whether the session
  is idle at all, so there is nothing to degrade to — but it now rides an
  `AssemblyDeadline` of its own, anchored at TOOL ENTRY with the caller's window.
  A spent budget FAILS the call with a guidance error: nothing was learned about
  the run, so a retry is the recovery, and the caller is never handed a verdict
  the snapshot never produced. The idle HISTORY walk anchors AFTER the
  snapshot deliberately: a slow-but-successful snapshot must not leave the walk
  with nothing, so the phases are bounded separately.

Not a global `cherry_read`/list budget: they take no deadline; their bounds
are `limit`, the safety breaker and the byte budgets.

### Stop-point cursors (the teaching case)

`messagesResumeCursor` is a stop point **and** an input (#26). The marker a walk
emits is the token a walk accepts — **round-trip symmetry** — and both
message-walk faces derive it from the SAME helper (`messageResumeToken`), so
they cannot drift into two dialects.

Three `truncationReason` values mean different things:

- **`limit`** — the caller's own ceiling was reached with more available. Fix:
  raise `limit`, or resume with the token and keep walking in another answer.
- **`aggregate-bytes`** — the answer reached its **output budget** with the walk
  still having messages. This is **independent of `limit`**: raising `limit` only
  costs more round trips and stops at the same budget. The **resume token** is
  how the older messages are reached; from a resume point `limit` bounds how
  many messages one answer carries, so a long history is walked in successive
  answers, each carrying the next stop point.
- **`deadline`** — the WAIT ANSWER's own assembly budget ran out (see
  [Wait answers](#wait-answers-one-absolute-deadline)). Neither the caller nor
  the peer did anything wrong, so neither raising `limit` nor resuming helps by
  itself: the content that was read is returned (with the token when one can be
  named), and the rest is reached with `cherry_read`, which has no deadline.

Keep this distinction in the README. Collapsing `aggregate-bytes` into "raise
`limit`" was a field defect: the caller paid every round trip and never saw the
cut-off history.

**Two token forms, both prefixed** — the prefix is ours, the rest is opaque:

- `cursor:<peerPosition>` — the walk consumed its whole collected window, so the
  peer's page position is exactly where the unread history begins. The resume
  read sends it as the **first** request's `cursor`.
- `after:<messageId>` — the walk stopped **inside** its collected window (a byte
  stop), so the peer's position sits past messages the walk already collected
  and would skip them. `AgentMessage` carries no `createdAt`, so no peer cursor
  can be synthesised for that boundary either. The anchor is the **last returned
  message**; the resume read starts cursorless, scans from the newest end until
  it has met the anchor (discarding pages whole), and returns what follows it.

**The peer's cursor format is never parsed or validated.** The real desktop's is
an opaque keyset token, the loopback peer's a numeric offset, and a future
desktop may change it; so every token we emit is self-describing and every token
we accept must carry one of our two prefixes; anything else is refused **before any device work**. Not pedantry: a malformed cursor handed to the real desktop is **silently
swallowed** (it falls back to the newest page), so a forwarded foreign string
comes back as the newest page presented as "continued history".

**An anchor the walk cannot find is loud.** If the peer's terminal page arrives
with the anchor still unfound, the read throws naming the message id (it is
probably gone: deleted, or the session replaced), rather than an empty page that
reads as "no older history". A scan
past `MAX_ANCHOR_SCAN_PAGES` (500 pages) throws for the same reason.

**Every existing guard stays in force during a scan** — the stuck-cursor check,
the cursor-cycle `seen` set, the consecutive-empty-page run and
`MAX_AGGREGATE_PAGES`. The empty-page run counts the **raw** page the peer
served, never what the scan kept: a page nobody wanted is still progress. The item ceiling counts **returned** items, so a scan's discarded pages do
not spend the caller's `limit`.

**The LIST face (issue #65) speaks the same vocabulary with one addition.** A
list walk is scoped by (method, device, filters), and the peer's page position is
opaque: replaying one from a different query is a perfectly valid number that
reads the wrong slice with no error anywhere. So a truncated list answers
`resumeCursor: "list:<opaque>"` — the position PLUS a fingerprint of that
binding — and the token is refused locally (no dial, no page) when replayed
against a different tool, device or filter set. The bare peer position never
leaves the tool: `nextCursor` is internal now. The `after:` anchor form stays
message-only (a list walk never trims a page, so a stop it can name always has a
peer position). From a resume point `limit` bounds THAT answer; a page the peer
overshoots is re-read from the position the walk sent (duplicates, never a gap),
and `cherry_interactions` counts pre-filter rows against `limit`.

**The token itself is compact and checksummed (issue #70):**

    list:v2:<tool>:<device12>:<filters8>:<checksum8>:<peer position>

- One character per tool (`a`/`w`/`m`/`s`/`i`/`t`/`r`) instead of the method name, a 12-hex
  **digest** of the deviceId instead of the 36-character UUID, an 8-hex filter
  fingerprint, and an 8-hex checksum. The peer position goes **last and
  verbatim** (it may contain the delimiter — the desktop's session cursor is
  `entity:<orderKey>:<uuid>`), so the split stops at a fixed field count. The
  three binding verdicts keep their own wording; `MAX_RESUME_TOKEN_CHARS` (4,096,
  shared with `cherry_read`'s `messagesResumeCursor`) is enforced by the parser and
  stated in the parameter's DESCRIPTION, never as a `maxLength` keyword: the
  host's enforced parameter subset has none (issue #219).
- **The checksum is the load-bearing half of that change, not the length.** The
  position is the one field no structural check can validate: over 20,000 random
  single-character corruptions of the old base64-JSON token, **28.7% were
  accepted with a different position**, and the desktop's decoders
  (`decodePinnedListCursor`, `decodeListCursor`) fall back to the FIRST page for
  a position they cannot parse — "continue from here" became the newest page
  presented as older history. Every single-character corruption is now refused
  locally, and the token is 225 → ~100 characters on the sessions worst case.
- **Two faces, two prefixes (issue #72).** The message face owns `cursor:` /
  `after:`; the list face owns `list:`. They must stay disjoint: while they
  shared one prefix, a list token replayed as `messagesResumeCursor` was a legal
  message cursor and was forwarded to the desktop, which serves its FIRST page
  for a position it cannot parse. Each face now refuses the other's prefix with
  a message naming the mistake where the prefix identifies the other face (a bare `after:` on a list
  tool gets the generic "must be a `list:` token" verdict).
  The two exceptions are about OUR OWN retired formats, never about the peer's:
  a v1 list token is recognised by DECODING it (it lived under `cursor:` and its
  payload is colon-free base64url, so the message face would otherwise forward
  it), and it is named as an older format FIRST. A peer position is never
  inspected for a marker: `cursor:list:20` is still a message cursor whose
  `list:20` position travels verbatim, because the peer's format is opaque.
- A v1 token (base64 JSON, `{v,m,d,h,p}`) is refused by name — a plugin upgrade
  invalidates a held token, and "start the walk over" is the actionable answer,
  so that refusal does NOT reuse the generic "…or replay the token" tail: a v1
  token can never be replayed, whoever holds it.
- **Both faces name only a remainder their own parser would accept, and the rule
  lives in ONE pair of helpers.** `nameableRemainder` is the content dimension —
  `mangledRemainder` itself, the predicate `parseMessageResume` and
  `parseListResumeCursor` apply on replay — so the two sides cannot drift into
  two dialects. It refuses an empty remainder, one that is not equal to its own
  `.trim()` (leading/trailing whitespace), and one carrying a control character
  ANYWHERE; an interior plain space is legal and round-trips (`a b`).
  `nameablePeerPosition` adds the one refusal that applies to a POSITION and not
  to an anchor: `looksLikeV1ListToken`, because our retired 0.1.6 token
  (colon-free base64url of `{v,m,d,h,p}`) is indistinguishable from a peer
  position and both parsers name it. The `after:` arm deliberately does NOT take
  that second check — `parseMessageResume`'s `after:` branch never consults the
  detector, so applying it there would be the same bug mirrored: refusing to name
  a token the parser takes.
  **The round trip itself is a test, not a promise.** `parseMessageResume` is
  exported for one property: every token these emitters NAME is one it ACCEPTS,
  asserted over a probe table rather than per-clause. A clause no probe reaches
  still slips through; over-refusal costs resumability, not correctness.
  The failure mode: an emitted stop point the same tool refuses — a useless
  token whose refusal surfaces at resume, not at the answer. A
  refused remainder yields no token at all — `truncated` already says the
  walk was cut, and the remedy then follows the REASON rather than the absence:
  a `'limit'` stop answers to a wider `limit` only where the caller owns that
  ceiling (`cherry_read` and the six list tools — a WAIT answer's `'limit'` is
  its own fixed message allowance, so `cherry_read` is the way further), an
  `'aggregate-bytes'` stop is that answer's own output budget (more round trips,
  same budget), a `'safety-bound'` stop is an internal circuit breaker a caller
  cannot move, and a `'deadline'` stop — a wait answer's reason — is continued
  with `cherry_read`, which carries no deadline. The message face applies the
  content rule to the `after:` anchor as well as the `cursor:` position: a
  message id is an `opaqueId` too, so a padded id is schema-valid and really does
  reach the anchor arm. The LENGTH ceiling is the sibling guard in the next
  bullet.
- **The ceiling is enforced on the way OUT too.** `MAX_RESUME_TOKEN_CHARS` is judged by both parsers, so a token
  over it is one this tool would refuse on replay, and emitting it would hand
  the caller a stop point that can never be used. Both emitters run the FINAL
  token string through `withinResumeTokenCeiling` — the message face's
  `cursor:` and `after:` arms alike, and the list face's encoded token — and
  name nothing when it is over the bound: `truncated` still says the walk was
  cut, and the remedy follows the reason as set out above. The comparison is
  `<=`, so exactly 4,096 characters is still emitted. The guard measures the
  string it is about to hand out, never a reconstruction of its length, so a
  format change cannot leave it behind. A well-behaved peer is far below it:
  `opaqueId` caps a cursor at 256 characters.
- **The `after:` arm's LENGTH case is pinned on the function; its CONTENT case
  runs through the tool.** Projecting the anchor message sends the same id to
  `agent.parts.list`, so an id above the token ceiling fails its parts walk and
  is never RETURNED — that arm is pinned by driving `messageResumeToken`
  directly (`tests/unit/resumeTokenEmit.test.ts`). The CONTENT refusal IS
  reachable (`opaqueId` allows padding): `tests/integration/toolsReadResume.test.ts`
  ⑭d/⑭e/⑭f. The `cursor:` arm and the list face keep theirs
  (`toolsReadResume.test.ts` ⑭a/⑭b, `toolsRead.test.ts` ⑦h), which is why that
  helper is exported.
- **The tool DESCRIPTION is part of the contract, and it is pinned.** The guards
  above bound what a tool ACCEPTS and NAMES, so a description promising a token
  unconditionally is a claim the tool contradicts — and a model reads it first. Every TOP-LEVEL description
  that mentions a resume token says "when the stop point can be named", and none
  names the wrong absent case ("reached the peer's last page" was the stale one:
  a TRUNCATED walk by definition never reaches it). `cherry_read` states the
  exceptions, and it states them as EXAMPLES, deliberately: an exhaustive list is
  a promise that the next guard will falsify.
  `tests/unit/toolSchemas.test.ts` asserts the clause on every description that
  mentions the token (naming the tools would let a future one slip in) and the
  retired wording across all sixteen, so reverting one to the old text is a red
  test rather than a review catch.

### `AGGREGATE_BYTES`: one budget, two faces

`AGGREGATE_BYTES` = 256 KiB bounds a **projected message aggregate** (measured
with `JSON.stringify(...).length` as a cheap approximation of wire cost). Two
faces share it and one vocabulary:

- the terminal/timeout/idle aggregate returned by `cherry_send(wait: true)` /
  `cherry_wait` (message ceiling 20, `TERMINAL_AGGREGATE_MESSAGES` — ten runs'
  slack, newest-first), and
- `cherry_read`.

The constraint that failed in the field is the **MCP output boundary**: it does
not care which tool produced an oversized answer ("value is not lossless JSON"
loses the verdict *along with* the content). One budget, one reason word; what
differs between the faces is the **message ceiling**, not the cost of a message.
A second value would drift silently.

The budget is checked only **between** messages and the first message is always
taken before any check: the **newest message is always returned whole**, and a
stop only ever drops **older** messages.

### Truncation has two carriers; never conflate them

- **Message-walk truncation** (`truncated` + `truncationReason` +
  `messagesResumeCursor`) drops the **older** messages. It never cuts inside a
  returned message's parts.
- **Parts-walk truncation** (`partsTruncated` + `partsResumeCursor`) drops that
  one message's **later** parts; parts are read oldest-first. The reason is
  `'safety-bound'` for the local circuit breaker at `DEFAULT_PARTS_SAFETY_BOUND`
  = 10,000 (the protocol caps nothing there) and `'deadline'` when a wait
  answer's budget cut the walk (see
  [Wait answers](#wait-answers-one-absolute-deadline)); the parts walk has no
  byte budget of its own.

A returned message missing its own content carries `incomplete: true`, plus
`unavailableParts` when parts were unreadable — a content verdict on the
message, unrelated to either walk. **`unavailableParts` absent ≠ 0**: it is
absent when nothing was counted as unavailable (e.g. a pure parts-walk
circuit-break with no unreadable part).

### `byteLength` tolerance is a deliberate divergence

The official client refuses to read a ref whose `byteLength` is not a safe
integer ≤ 32 MiB (`RESOURCE_UNAVAILABLE`). We are **more tolerant**: a missing or
unusable `byteLength` falls back to a slice bound (`DEFAULT_CONTENT_SLICE_BOUND`
= 4,096 slices), and the **cumulative bytes-read arm** still caps the walk, so a
peer that serves more than it declared is stopped by bytes actually read.
A test covers it; do not "align" it without reason.

### Integrity: what degrades, what is fatal

Content the peer **would not or could not** serve (a `NOT_FOUND` pin, a
transient RPC failure, a non-advancing cursor) **degrades**: the part is marked
`unavailable` and the rest of the snapshot is still exactly what the peer said.

Anything that certifies **wrong or unverifiable** bytes does not degrade:

- A **digest mismatch** (reassembled bytes ≠ the ref's advertised sha256) raises
  `ContentIntegrityError` and fails the **whole read**. Returning it as a
  partial part would look like a complete snapshot containing content the peer
  never certified — worse than an error, because the caller cannot tell.
- **Two sources, one digest.** The ref's declared sha256 and the slices' own
  sha256 must **agree** when both are present; neither can certify the other. A
  disagreement means no single certified value exists (degradable: the part
  loses its text). Every slice is also compared against the ref as it arrives —
  a final honest digest must not launder earlier dishonest ones.
- Bytes must be reassembled **before** decoding: slicing at 24 KiB splits
  multi-byte characters, and per-slice decoding turns both halves into U+FFFD
  while the byte digest still matches. The walk accumulates `Buffer`s, verifies
  once, then decodes **once**.
- The decode is **fatal UTF-8**: a digest certifies bytes, not their legality.
  Bytes that hash correctly but are not legal UTF-8 mark the part `unavailable`
  rather than handing the model substitution characters as if they were text.
- A walk that never reaches `eof`, or that is stopped by any arm of the 32 MiB
  cap, is a failure — never a "partial" value.

### `cherry_read` facts worth keeping in mind

- Two-level baseline: `agent.sessions.get` for the history revision,
  `agent.messages.list` for messages, and **each message's own revision** for
  its parts.
- Messages are **newest-first**; `limit` drops the **oldest**.
- A failed message may carry `failure: {reasonCode, retryable, message}`
  (peer classification and bounded summary); only its `source`/`context` are
  withheld.
- Attachments — `kind: 'file'`, and legacy `data` named `file` whose
  `{mediaType, filename}` is JSON in `content.text` — report `name`/`mediaType`
  (`byteLength` from a ref only), `unavailable` only when `includeImages` asked
  and the image could not be fetched or saved, and `content` **empty** unless
  the record has a key we skip. `includeImages` fetches, verifies and saves an
  accepted `file` image via `saveImage` under our 4-image / 8 MiB per-call cap
  (`imagesOmitted: 'cap'`); the route must declare `image` input, and no
  attachments service answers `unsupported`. The BYTES outrank the label: an
  `octet-stream` file earns ONE 512-byte sniff under a probe budget (four per
  image slot), UNVERIFIED — never the content or the stored image; an
  unprobeable part is `cap`, since it may hold a picture (#396, #401). A known
  prefix overrides a mislabelled type on save. Legacy `data` never
  qualifies.
- A terminal aggregate that cannot assemble is a **content** problem, not a
  verdict; guidance points at `cherry_read`.

### `cherry_tasks`: an optional face discovered by PROBING (#381)

`agent.tasks.*` is declared by 0.8.0 and SERVED from desktop 2.2.1, but **no
hello bit advertises it**, so support is discovered, not negotiated (ADR-0001
rule 2: probe, latch, never widen `degraded`).

- **The probe is the work.** A CURSORLESS, FIRST-page `agent.tasks.list` answering
  `NOT_FOUND` / `UPGRADE_REQUIRED` means no task face: `{"error":"unsupported"}`,
  and the connection is latched.
- **A method never REGISTERED is the same verdict from ANY action.**
  `json-rpc-2.0` answers `-32601` with no `data` (`isMethodNotFound`), so `list`,
  `get`, `runs` and `run` all latch on it, on any page.
- **The latch is a `WeakSet<DeviceConnection>`, cleared when that connection
  reports `offline` or `identity-mismatch`.** A reconnect reuses the pooled
  instance (`connectionFor`), so `#watchConnection` resets it explicitly.
- **A `NOT_FOUND` carrying a CURSOR does not latch.** A stale position on a
  serving peer answers it too, so only the first, cursorless request probes.
  `get` / `run` never latch on `NOT_FOUND` (`㉛h`); only `-32601` does.
- A task's prompt comes back as stored — `{text}`, or a `{ref}` this face does NOT
  fetch (no tool exposes `agent.tasks.content.read`).

### Device archive: scheme+port per host

`DeviceRecord` (v4) stores host-keyed `security` (`'ws'|'wss'`) and `ports`
(`number`) maps — one per candidate host. A stored v4 record
carries every entry (missing/unknown hosts, junk values rejected); the DIAL's
`?.` fallback (`ws`/`port`) serves only an in-memory pre-validation record.
`port` is the winning DIRECT candidate's at pairing (first candidate's port when
only a relay won, 0 when there was no direct candidate at all), the operator's
after a PATCH, and the fallback. The steady-state dial uses `directEndpointUrl` + both maps (`??`):
`wss`→`wss` (#126), non-winner host→own port (#135); pairing dials the QR
candidate's own host/port/scheme, never the record. v2→v3 backfills `ws`,
v3→v4 `ports` from `port`, atomic on read. Scheme loss breaks a TLS proxy;
port loss dials the right scheme at the wrong port. Re-typing keeps scheme
(`securityFor`)/port (`portsFor`) CASE-INSENSITIVELY — a re-typed spelling is
the same address (#189), and a PATCH refuses a list holding two spellings of
one host; whole-replace `hosts` defaults new hosts to
`ws`/port; a CHANGED `port` re-points EVERY final host, the current value a map
no-op (the settings UI sends both on save). `GET /devices` reports both maps and
`forgottenHosts` (addresses and intent, not credentials); tools/diagnostics show
only `port`.
TLS trust is operator config (`wsTls`: FLAT `tls.connect` `rejectUnauthorized`/
`ca` only), forwarded to both dial sites (pool, pairing). `resolveBridgeConfig`
validates it: unknown key or unusable value warns by FIELD NAME, WHOLE object
ignored (half-applied trust reaches some peers, not others). Never persisted,
logged or reported; `ca` is PEM text.

Addresses a peer ADVERTISES (`connection.endpoints`, #143) are ADD-ONLY
(`mergeAdvertisedEndpoints`): only hosts the record does not already dial are
appended, each with its OWN port and scheme (the one-entry-per-host invariant is
never split), capped at `MAX_CANDIDATE_HOSTS` = 32 — what a pairing QR can
produce (BOTH arms cap at 32), so learning cannot build a record no pairing
could have. An existing entry — the operator's port, a TLS proxy — is never
re-pointed and never removed by LEARNING; comparison is CASE-INSENSITIVE (a
PATCHed record keeps the operator's spelling), and an IPv6 literal in another
expansion is not reconciled — the PATCH path owns that spelling. A PATCH that
drops a host therefore still lets a later handshake re-learn it (the peer is the
source of truth for its own addresses); the operator's answer is **forgetting**
(#185): `DeviceStore.forgetEndpoints` (through `cherry_devices`
`action: "forget"`) removes each named host from `hosts`/`security`/`ports` as
one unit and records it in the record's OPTIONAL `forgottenHosts`, which the
merge skips in every case — so a desktop that keeps advertising the address
cannot put it back. `action: "remember"` lifts the mark (the next handshake may
then re-add it), and a PATCH whose `hosts` names a forgotten host clears that
host's mark in the same write: an explicit operator list is intent to dial, and
`hosts`/`forgottenHosts` are disjoint (`assertValidRecord` refuses the overlap).
Forgetting the LAST candidate is refused (`LastCandidateHostError`) and writes
nothing — a record with nothing to dial answers `offline` until a re-pair or a
PATCH writes a fresh `hosts` list.
A RELAY saves the last-candidate refusal: with `relay` present, forgetting the
last direct host is legal (a relay-only record still dials), and a PATCH may
send `hosts: []` for the same reason; without one both are refused, by name.
`forgottenHosts` is optional and versionless: absence means "nothing forgotten",
an older build ignores the key. TWO consequences:
a RE-PAIR replaces the record wholesale and clears every mark, and a DOWNGRADE
can produce the overlap the write paths refuse — the READ path repairs it
(`reconcileForgottenMarks`: keeps the dial list, drops the mark, warns), while
`upsert`/`forgetEndpoints`/`rememberEndpoints` stay strict. Both write actions
EVICT the pooled connection ON A CHANGE, because a `DeviceConnection` captures
its record at construction.
`GET /devices` reports `forgottenHosts`, and since issue #204 the settings page
shows the marks with a 恢复 each, plus a 忘记 beside every dialed host: both ride
the two POST routes, call the SAME store
methods the `cherry_devices` action does, and answer the PATCH's projection. A
PATCH that includes a marked host still clears its mark, so re-admitting an
address immediately stays the PATCH's job (恢复 only lifts the mark).
The write goes through
`DeviceStore.learnEndpoints`, which merges a clone of the STORED record (never
the connection's: that one mirrors the live `accessToken`, which this archive
deliberately does not keep), refuses when the record's `desktopIdentity` is no
longer the pin the answer was validated against (a re-pair), and writes only
when a host was added, so a stable desktop costs no archive write per
reconnect.

### Pairing: one dial budget across candidates

`desktopIdentity` is decoded at PARSE time with the transport's own
`peerIdFromString`: a pin that does not DECODE is `invalid-payload` before any
socket; a decodable non-Ed25519 pin still fails post-open (`channel:`). ONE
30 s `dialBudgetMs` bounds the walk, the relay's slice reserved inside it;
unreached candidates are named. Claim re-anchors a fresh 120 s guard; peer
`expired` is the real bound.
A failed PRE-OPEN dial is `timeout:` or `websocket:` (the `ws` code kept); a POST-OPEN channel failure in the dial is `channel:` (a CLAIM failure is not tagged).
Each segment is capped: `FAILURE_LABEL_MAX` = 128 clips an over-long host
(keeping its port) and `FAILURE_SEGMENT_MAX` = 240 caps the whole
`<label>: <detail>` (marker `… (+N chars)` included), so 32 candidates join to
≤ 7,742 characters.
The progress line is bounded (first host always, 160 chars of host names,
`(+K more)`); a stage failure is ONE error, not a join.

### Device selector

`DeviceStore.resolve` = exact `deviceId` → the **union** of `deviceId` prefixes
and display-name prefixes (one filter, store order, deduplicated by `deviceId`)
→ exactly one hit, `{notFound: true}` (+ `known`), or an ambiguity (+
`candidates`). `cherry_devices` returns either verdict as a structured result;
every other tool **throws** when nothing matches. A quarantined archive
(`archive-quarantined`) outranks all of this. `tests/unit/toolDeviceDocSync.test.ts`
pins the selector clause in every tool schema — 15 of the 16 tools take a
`device` selector, `cherry_pair` does not.

### Scope: hiding, not refusing

- The 16 tools are decided **per workspace**; the default is `selected` + an
  empty list, so **nobody** has them (fail-closed: a corrupt/invalid/unreadable
  document lands on the stricter side).
- **One host mode: step-time `when`.** `tools.resolve` is the contract (#345):
  the family is ONE registration pass — sixteen `register()` calls sharing one condition
  (`ToolScopeState.visibleForAgent`): `judgement(agent.id) ?? resolveNow(agent)`,
  fail-closed. There is no per-agent `restrict`, `guard`, `agent/created|disposed`
  subscription or recheck timer, and a save is visible on the **next step**.
  `resolve` first ships in dsh-tools **0.2.2-alpha.2**, so the engine floor is
  `>=0.2.2-rc.1`; a host without it is `unsupported` and gets NO registrations
  (fail-closed), never a silent unconditional install. The `includePrerelease`
  semantics also admit **0.2.3-alpha.**\* (cordis `~4.2.0-alpha.2`, node
  `^24.22.3 || >=26.13.1`), which nobody has run this plugin on: not narrowed,
  so an alpha host satisfies the gate while being unsupported in practice.
- A throwing condition would fail step PREPARATION
  (`TOOL_ACTIVATION_FAILED`), so it answers false.
- ONE generation token per judgement round, bumped by its start, `save()` and
  `invalidateDerived()`: a losing round commits nothing (list, map, judgements
  alike). `mount()` has an identity too — a second mount releases the first, a
  stale disposer or late injection is inert, and release reports `pending`.
- `cherry_subagent` is registered by the SUBAGENT subsystem, not this family; it
  carries its own step-time `visibleFor` gate over the same judgement, so it
  follows the document too.
- Scope governs **tools only**; the settings page and `/cherry-remote/api` are
  never scope-gated.
- Capability missing is never papered over: `pending` is a neutral wait,
  `unsupported` is a read-only warning with the real cause and save disabled;
  under both the sixteen stay **unregistered**.
- The scope document lives at `<dataDir>/scope.json` (0600, atomic, monotonic
  `revision`), **not** in profile YAML. A document that fails to parse or has
  invalid fields is rebuilt on the stricter side with `revision` reset to 0,
  and stays writable.

### HTTP face: endpoints, scope errors and the diagnostics body

Mounted under the host web server's `/cherry-remote/api` prefix — **no extra
listener, no LAN exposure, no separate credentials**:

| Method & path | Purpose |
| --- | --- |
| `GET /devices` | Device list. |
| `PATCH /devices/:id` | Update display name / enabled / addresses / port (`hosts` is **whole-replace**). |
| `POST /devices/:id/forget` | Drop these `hosts` and record the forget marks (the `cherry_devices` action's face, #204). |
| `POST /devices/:id/remember` | Lift these marks; `hosts` is untouched, so the address returns on the next advertisement. |
| `DELETE /devices/:id` | Remove the device and tear down its connection. |
| `GET /scope` | The whole scope state in one body (see below). |
| `PUT /scope` | Save the scope — read-modify-write, `expectedRevision` required. |
| `POST /pair` | Start a pairing run; returns `202 {claimId}` at once, progress over SSE. |
| `GET /events` | SSE: `device-state` / `pairing-progress`. |
| `GET /diagnostics` | Operations report (below). |
| `GET /subagent` | The experiment's document, its `source`, the RUNNING verdict, `pendingRestart` (#233). |
| `PUT /subagent` | Save it — read-modify-write, `expectedRevision` required (#233). |
| `GET /subagent/targets` | Dropdown candidates: `?device=<selector>[&agentId=<id>]`. ALWAYS `200`; an unreachable device rides as `{problem:{code,…}}` (#260). |
| `GET /subagent/models` | Picker's models: `?device=…&agentId=…`. ALWAYS `200`: `{models, truncated?}`, `{unsupported}` or `{problem}` (#426). |

**`/subagent` stores an unusable CONFIG rather than refusing it.** The route
judges the LOCK and the body's shape; every field verdict belongs to
`resolveSubagentConfig`, whose `{code, …}` problems come back on the next read as
a `failed` status — one validator, one set of codes, and the same answer the
profile YAML gets. Its own refusals are `invalid-request` / `missing-expected-revision`
(400) and `subagent-revision-conflict` (409). A save does NOT re-register the
provider: the subsystem mounts once per apply, which is why the body reports
`pendingRestart` (the saved decision versus the running one) instead of claiming
a hot reload.

`defaultModel` (a `{modelId, providerId}` pair) rides a delegation's
`agent.sessions.create` ONLY when `limits.modelSelection` is true; without the
bit the run skips it and warns once per connection, and a half pair is
`model-pair-incomplete`. `cherry_create` never inherits it (#426).

Device-route refusals (`{error}`; the page branches on the CODE): `forbidden` 403
(the fence, before routing) · `invalid-request` 400 (malformed body, or a device id
that is not valid URL encoding) · `last-address` 400 (the action would leave nothing
to dial; nothing written) · `invalid-device` 400 (the store refused) · `not-found`
404 (unknown device OR action — also what a QUARANTINED archive answers, its view
being empty) · `method-not-allowed` 405 (before the body) · `archive-quarantined`
503 (`{file, corrupt, recovery}`; a damaged archive 404s first, so this arm covers
only a store that refuses after that read); anything else is the generic 500
`internal-error`.

> The minimal `pairing-progress` frame shape is `{stage, detail?}`; this plugin
> **additionally** attaches the optional `claimId` (a cross-run isolation
> extension, not in the minimal set) — consumers must tolerate its absence.
> The heartbeat is a payload-free comment line.

`GET /scope` returns ONE body: `scope` (the document's `mode`/`workspaceIds`/
`revision` — `version`/`updatedAt` stay behind), `workspaces` (the registry
projected to `id`/`title`/`path` only), `staleWorkspaceIds` (ticked ids the
registry no longer has — a `PUT` prune is the only path that clears them),
`pathUnmatched` (`agentId` + `cwd` for sessions whose cwd belongs to no
registered workspace — treated as workspace-less, **not** a degradation), and
`host` (`state` / `capable` / `reason` / `degraded`). `staleWorkspaceIds` and
`pathUnmatched` are two separate channels and neither derives from the other.
`degraded` is an array of `{source, reason}`, one latest entry per source, over
exactly three closed sources — `workspace-list`, `scope-version`,
`path-normalization` (an empty array is the honest "no
degradation"). `host` and `pathUnmatched` come from the same scope read the
diagnostics report uses, so the two faces cannot drift.

`PUT /scope` failures return `{error, message?}` with a stable code:

| HTTP | `error` | Meaning |
| --- | --- | --- |
| 400 | `invalid-scope` | `mode` is not `global`/`selected`, or `workspaceIds` is not a string array. |
| 400 | `missing-expected-revision` | The baseline is absent **or not a finite number** (one guard judges both). |
| 409 | `scope-revision-conflict` | The baseline `revision` is stale; `message` carries the current one. |
| 503 | `workspace-list-unavailable` | The registry is unreadable: write refused, stored ticks and `mode` move not one bit. |
| 503 | `scope-version-unsupported` | The document's `version` disagrees with the supported one (either direction): read-only, writes locked. |

A body that cannot be read at all (invalid JSON) is the generic `400
invalid-request` — not a scope-field verdict. Success is `200 {scope, pruned}`;
the returned `revision` is the next write's baseline.

### Diagnostics redaction is a whitelist

`GET /cherry-remote/api/diagnostics` aggregates device states, connection
statistics and a recent-error digest (`ERROR_MESSAGE_MAX` = 200 characters on
the error message).

- **May be emitted** (`sanitizeDevice`): `deviceId`, `displayName`, `state`,
  `enabled`, `hosts`, `port`, a **12-char digest** of `desktopIdentity`, the
  hello-negotiated `limits` (`heartbeatMs`/`subscriptions`/`pageItems`/
  `inFlightRequests` — **only with a live connection**; it never dials or wakes
  a device for fallbacks), `messageSummaries` (the
  hello capability bit, absent when not advertised), `sessionId`, session
  cursors (none when unsubscribed) and their ledger (`deliveredBytes`/
  `unackedBytes`/`acks`, #217), the `stats` counters
  (`connections`/`sockets`/`connectionsBuilt`/`subscriptions`), the two resolved
  `config` keys, and error `reason`/`message`.
- **Never emitted**: `accessToken`, `tokenExpiresAt`, `invitationSecret`, the
  raw pinned `desktopIdentity`, message text and part text.
- Built field by field, so a later credential is excluded **by
  construction**; `limits` is re-projected from its known keys.
- `stats.connectionsBuilt` counts connections built since the last `apply`, not
  RPC requests; counters and the error ring reset on every `apply`.

### Logging: levels, identifiers, and what never appears

Levels: **error** = connection / authentication / protocol failure; **warn** =
reconnect backoff / cache eviction / subscription LRU eviction; **info** =
pairing progress / subscription establish & recovery / device-state
transitions. Info logs the **stage name and identifiers only** (`deviceId`,
`sessionId`, pairing stage) — never payloads. Sensitive fields (tokens,
`invitationSecret`, `accessToken`, message and part text) **never enter any
log**; `deviceId`, the `desktopIdentity` digest and `sessionId` may. A
contract test drives pair → connect → send → interact and asserts sentinel
strings never reach a console channel (`contract.test.ts` — “leaks no secret
to the log”). **Peer-controlled text in a log line or a pairing verdict is
clipped where it is RENDERED**: `clipText` (one detail, `… (+N chars)`) or
`boundedJoin` (a list, `(+K more)`) in `src/text.ts`, per-site ceilings;
`deviceId` is exempt.

**A CAUGHT failure renders as ONE bounded string** — `failureText` (the message,
`LOG_TEXT_MAX`) — in every catch PEER traffic reaches: the notification router,
a background re-ensure, an ack, a best-effort close, the connect rejection.
Never hand the error OBJECT to `console.*`: it prints name, message and the
whole stack, so peer text arrives unbounded. A purely LOCAL catch keeps the
object print — no peer text can reach it: an fs quarantine, the host registry,
our listener/settle fan-out, a REST route's construction. `failureText` cannot
throw, because it runs inside those catches. A TOOL RESULT is deliberately NOT
bounded: it is the model's signal.

### Trust fence

Every `/cherry-remote/api` route re-checks same-origin before acting, in order:
(1) non-loopback undeclared `Host` → refuse; (2) `sec-fetch-site: cross-site` →
refuse; (3) `Origin` present and not same-origin with `Host` → refuse;
(4) `Origin` absent → **allow** (curl, not a cross-site page).

- **A folded bind is normalized to an AUTHORITY.** `webStartup.host` is a bare
  hostname, but every `trustedHosts` entry is parsed with `new URL('http://' +
  entry)`, where an IPv6 literal MUST be bracketed. So an IPv6 `--host` is
  bracketed when folded (`fe80::1` → `[fe80::1]`) and an already-bracketed value
  is left alone (`[[fe80::2]]` parses to nothing). Without this an IPv6 LAN bind
  contributed no usable entry and only loopback stayed reachable — fail-closed,
  but an availability gap (issue #9). Zone-scoped literals (`fe80::1%eth0`, with
  or without `%25`) still parse to nothing — this runtime rejects zone ids in an
  IPv6 literal — and a browser sends no zone id. A bind with a PORT
  (`example.com:8080`) is out of contract for `webStartup.host` and is dropped
  rather than trusted, the fail-closed direction.

## Upstream references

- **`.scratch-csa`** (gitignored) — the official Cherry Studio **app**
  (`CherryHQ/cherry-studio-app`), the **same role we play** (protocol client);
  see `src/backend/services/desktopConnections/` (v0.7.0 pairs QR v4, dials relay).
- **`_research/cherry-studio`** — the **desktop** source, the protocol **server**
  of record: a shallow `blob:none` clone, tags `v2.1.6` (`90b234e`) through
  `v2.2.8`. Diff TREES between tags; attribute a change with the GitHub API, not
  `git log` (the graft hides the range). Faces we depend on:
  `src/main/services/remoteAccess/` and `packages/remote-{protocol,transport}`;
  `RemoteAccessService.ts` carries both rate lines. Read-only research.
- `node_modules/@cherrystudio/remote-protocol` / `remote-transport` are the
  protocol schema source of truth for what we send and decode. A second
  first-party repo, `_research/cherry-studio-relay-server`, owns the Relay
  rendezvous/framing contract (`@cherrystudio/relay-client`,
  `@cherrystudio/relay-protocol`); relay dialing is #438 (implemented, `@cherrystudio/relay-client@0.1.0` pinned).

**Verified desktop range: 2.1.4 → 2.2.8.** mDNS, protocol versions (`[1]`) and
Noise saw **zero changes**; 2.2.1 first REGISTERS the five `agent.tasks.*`
handlers, 2.2.2 stamps 0.8.0 / 0.2.6 behind them, 2.2.5 lifts the packages to
0.10.0 / 0.2.8 additively; pairing only ADDED the v3 QR arm, then v4.
Notable faces:

| Upstream change | Impact |
| --- | --- |
| 2.1.5 hello adds `agentUploadsVersion` / `agentUploadChecksum` / `agentAttachmentSelections` + 5 `agentUpload*` limits | Additive: hello is loose, limits read by name |
| 2.1.5 record framing adds a binary marker (first byte `1`) for upload chunks | Additive: JSON records unchanged; upload chunks are the one binary frame |
| 2.1.5 attachments project as `{kind: 'file', name, ref}` | Default metadata-only; `includeImages` fetches accepted images (#307) |
| 2.1.5 `agent.messages.send` requires non-empty trimmed `text` | `cherry_send` rejects blank text WITHOUT attachments as `text-empty` |
| `agent.content.read` relaxed to 512/s | Our 32/s shared budget is unchanged; the content tier exists for throughput, not for the ceiling |
| 2.1.5 keychain-less Linux stores the identity as plaintext 0600; identity is never regenerated | Upgrades need **no re-pairing** |
| 2.1.7 lifts the shared allowance to 256/s; over-budget is `RATE_LIMITED` + `retryAfterMs`, not a 1011 close | No schema change; our 32/s default is far below |
| 2.1.8: v3 QR (`bc570d2b9`, PR #21387) — custom host/port/security `endpoints`; paged summaries (`54736dc9`, PR #21992) behind the `agentMessageSummariesVersion` bit; `PAGE_ITEM_BYTES = 62_279` | Pairing consumes the published union (#124); summaries sit behind the bit (#105); a byte-budget page may be SHORTER, which our walk follows |
| 2.1.9/2.1.10: **only** `RemoteConnection.send()`'s write chain (`16d9487a9`, PR #22593) — a rejected send no longer poisons later ones | No client change: answers come from list snapshots, and `SecondWindowRateLimiter` cannot reject |
| 2.2.5: 0.10.0 adds `agent.models.list`, an optional `model` on both `agent.sessions.create` branches, the `agentSessionModelSelection` bit and `MODEL_UNAVAILABLE` | Gate the model on the hello bit: `sessions.create` is strict, so ≤2.2.3 rejects the key; a disconnect also drops the session's attachment selections |
| 2.2.7: Cherry Relay — the desktop dials OUT to `wss://<origin>/v1/relay`, so a client reaches it with no public port; relay-only invitations are **QR v4**, and `connection.endpoints` gains `relay` | `relay` is on every status, so its presence is not proof the listener is ready (see [Relay dialing](#relay-dialing-438)) |
| `5db8ab7` (agent runtime DSH → Pi, deleting `packages/dsh-bridge`) | The **opposite** bridge (Cherry driving DSH); unrelated to the remote-access face |

**Trap in the official app.** Its scope layer honours `details.retryable:false`
but has no adaptive page size, so a byte-budget `RESOURCE_EXHAUSTED` never
converges; ours is the byte-safe **clamp**.

