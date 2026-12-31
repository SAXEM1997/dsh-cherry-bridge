<div align="center">

**English** | [简体中文](README.md)

</div>

<div align="center">

<img src="static/logo.png" alt="dsh-cherry-bridge" width="880">

</div>

# dsh-cherry-bridge

**Bridge DeepSeek Harness to Cherry Studio desktops** — a DSH plugin

Drive Cherry Studio agents on your LAN straight from a DSH session: pair, list
devices/sessions, read history, send messages and wait for a terminal state,
answer approval and question cards, cancel executions — plus a same-origin
settings page for device and tool-scope management.

It also carries one **experimental, off-by-default** capability: **it follows the
delegation shape of DSH's own `subagent`** — the same pattern as Claude Code /
Codex subagents, where a task goes to a child agent and the result comes back as
text — with **the child running on a Cherry Studio desktop agent** instead. See
[Experimental subagent](#experimental-subagent).

```mermaid
flowchart TB
    T["DSH sessions<br/>16 cherry_* tools"] --> P
    W["Settings page<br/>devices · pairing · scope"] --> P
    P["dsh-cherry-bridge<br/>pool · subscriptions · scope"]
    P <-->|"ws:// · Noise XX"| C["Cherry Studio desktop<br/>QR pairing · approvals"]
```

- Package: `dsh-cherry-bridge`, plugin id: `cherry-remote`
- Transport: `ws://` + Noise XX by default (encryption lives in the Noise record layer); a desktop behind a TLS front is reached over `wss://`, with `wsTls` supplying the private-CA trust
- Tool face: 16 `cherry_*` tools plus the seventeenth, `cherry_subagent` — the **experimental, off-by-default** cross-desktop delegation (see [Experimental subagent](#experimental-subagent)) — enabled **per workspace**, and by default **nobody has them** (see “Scope”)
- Settings page and HTTP face: the same-origin prefix `/cherry-remote/api` on the host web server

## Install

> **DSH version requirement**: `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0` (declared via `engines.dsh` in `package.json`; when unmet the bundle is skipped and its settings-page row disabled — `dsh plugin allow-version` grants an explicit exemption). From 0.3.0-rc.1 the tool registry is `ctx.tools.include`; the 0.4.0-rc.1 workspace main directory (with `Workspace.path` removed), the flat `SubagentActivationSpec`, and the `agent/created` / `agent-preset/selected` event payloads are adapted, so the sixteen `cherry_*` tools and the scope subsystem work. The 0.2.x `when`/`resolve` path is gone, which raises the floor to 0.3.0-rc.1. A real 0.4.0-rc.1 host has been exercised for plugin loading, the workspace list, scope saves and per-Agent tool-set changes; end-to-end `cherry_subagent` delegation and a visual settings-page pass are not done (the former needs a paired Cherry Studio desktop). The 0.3.0-rc.5 host was not re-run live in this pass; the range and the legacy `path` fallback remain. The `includePrerelease` semantics also match **0.3.0-rc.\*** and **0.4.0-rc.\*** plus later 0.4.0 releases; **0.4.0-alpha.\*** is outside the range and remains unsupported even if the gate admits it.
>
> **Cherry Studio compatibility**: desktop **2.1.4 – 2.2.12 is verified** (real-machine smokes on 2.2.2 and 2.2.5; 2.2.7/2.2.8 were re-probed on 2026-12-11 for hello and `connection.endpoints`; 2.2.12 was smoked on 2026-12-30 for hello/`avatar` capability, agents/sessions/read and create → send → read back) — the `v3` custom-address QR needs **2.1.8+**, and the `v2` QR of 2.1.4 – 2.1.7 works too; from 2.2.7 a desktop whose **connection path is Relay** publishes a **v4** QR (`endpoints` empty + `relay`), and this plugin **pairs and connects through a relay**: the relay is dialed only after every direct candidate fails (one attempt per round; after a 401/403 the relay is not retried on that connection, and the device card shows `relayProblem` with the reason), its address is stored in the device record and refreshed on every handshake. The **official relay entry requires a Cherry Cloud access grant**, which this plugin cannot present: it answers `relay-grant-required` and points at **self-hosting a relay** (the desktop accepts a custom relay origin) or the official app. The same desktop still emits a `v2`/`v3` QR on the LAN/VPN path. 2.1.9/2.1.10 differ from 2.1.8 on the remote-access face by exactly one robustness fix in the desktop's write chain (PR #22593, no client impact). From 2.2.5 the desktop ships protocol packages `0.10.0` / `0.2.8` instead of `0.8.0` / `0.2.6`, which only ADDS `agent.models.list`, an optional `model` on `agent.sessions.create` and one hello capability bit; the wire version stays `[1]`, and the smoke confirms create → send with an attachment upload → wait → read, images included. Outside that range is unverified: the handshake negotiates protocol version `[1]` only, so an incompatible peer fails loudly as `unreachable` instead of misbehaving. The protocol packages are pinned to `0.14.1` / `0.3.2` (since 2026-12-30; matching what desktop 2.2.10 and later ship, the wire version still `[1]`): `0.14.0` only ADDS `avatar` on `agent.agents.list`, `agent.avatars.read`, the optional first-page `userTurnCount` on `agent.messages.list` and the `agentAvatarsVersion` hello capability bit; `0.14.1` changes docs only; transport `0.3.2` only bumps its protocol dependency (`0.3.1`/`0.3.2` change no behaviour) — so 2.1.10's `0.7.0` / `0.2.5`, 2.2.2's `0.8.0` / `0.2.6`, 2.2.5's `0.10.0` / `0.2.8`, 2.2.7–2.2.8's `0.13.0` / `0.3.0` and 2.2.10–2.2.12's `0.14.1` / `0.3.2` speak the same wire this plugin uses.

```bash
# From npm (recommended, pinned)
npx @deepseek-ai/dsh plugin --profile web add dsh-cherry-bridge@0.8.1

# Install the latest npm release
npx @deepseek-ai/dsh plugin --profile web add dsh-cherry-bridge

# From GitHub source (same commit as the npm release)
npx @deepseek-ai/dsh plugin --profile web add github:SAXEM1997/dsh-cherry-bridge#v0.8.1
```

The package ships `cordis.patch.yml` (`package.json`'s `dsh.bundle.patch` points
at it); dsh-plugin-manager inserts the plugin line from it. The manual profile
line is equivalent to:

```yaml
- id: cherry-remote
  name: 'dsh-cherry-bridge'
  config:
    perSessionCacheBytes: 2097152
    rateBudgetPerSecond: 32
```

### First pairing

1. On the Cherry Studio desktop open **Phone Remote** (the 2.2.10+ page name;
   older versions: **Settings → Device Connections**) and click **Pair a phone**
   to the right of **Paired devices** (2.2.7+; older versions call it **Pair a device**):
   that screen shows a **QR code**; the pairing information only appears on the
   page the code leads to.
2. **Scan the QR code** (WeChat, any browser, …) and copy the pairing
   information the scanned page displays.
3. In DSH call `cherry_pair` (the settings-page wizard works too) and paste it.
4. **Cross-check the 6-digit verification code both ways** against the
   desktop's number before approving on the desktop side.
5. After approval the device archive is written to the data directory
   (`devices.json`, `0600`) with the `desktopIdentity` **pinned**; every later
   connection verifies the Noise peer static key against the pin, so a hijacked
   QR code cannot be traded for a man-in-the-middle substitute.

## Quick start

```text
cherry_pair → paste the pairing info from the scanned page, check the 6-digit code
cherry_devices → see devices and connection state (a prefix selects one, e.g. "dev-A")
cherry_agents → list the device's agents, take an agentId
cherry_sessions → list an agent's sessions, take a sessionId
cherry_read → read history (defaults to the newest 100, newest-first)
cherry_send → send a message and wait for the terminal state; returns the assistant text
cherry_interactions → see pending question/approval cards; cherry_respond answers them
```

## Configuration

| Key | Type | Default | Notes |
| --- | --- | --- | --- |
| `dataDir` | string | `$DSH_HOME/cherry-remote` (fallback `~/.dsh/cherry-remote`) | Plugin data directory holding `identity.key` and `devices.json` (both `0600`). |
| `perSessionCacheBytes` | number | `2097152` (2 MiB) | Per-session cap on the **local** subscription event cache; beyond it events are dropped from the oldest end (FIFO) with a `warn`, but the **newest single event is always kept** — even when it alone exceeds the cap (no drop line is logged then, and the window stays over budget). |
| `rateBudgetPerSecond` | number | `32` | Per-device smoothed request budget (req/s). The desktop's shared allowance is 64 req/s through 2.1.6 and 256 req/s from 2.1.7, and only the newer generation downgrades an overrun to a single `RATE_LIMITED` refusal (the older one terminates the session with close `1011`) — hence a value sized for the harsher generation. Content reads (`agent.content.read`) derive their own tier at 8:1, **capped at 512/s** (that allowance is the same in both generations). |
| `wsTls` | object | — | **Flat** `tls.connect` options for every `wss` dial (`rejectUnauthorized` / `ca` only): operator-supplied trust for a desktop behind a private CA or a self-signed TLS front. Applied to BOTH dial sites — pairing and reconnect. **Never written to the device archive, never logged, never in diagnostics.** The whole object applies as written or is ignored entirely: an unknown key or unusable value warns by name and falls back to Node's default trust store (no partial application). |
| `subagent` | object | — | Profile seed for the experimental subagent (**off by default**). Fields and behaviour: [Experimental subagent](#experimental-subagent). Once the settings page saves a document, `<dataDir>/subagent.json` wins over this key. |

> `wsTls.ca` is **PEM CONTENT** (the certificate text itself), not a file path.

> ⚠️ `cordis.patch.yml`'s `config` is **whole-replace**, not merged with the
> defaults. Removing a key gets you the plugin default; a key that exists but is
> unusable (`0`, negative, a string) falls back with a named `warn`.

## Tools

| Tool | What it does |
| --- | --- |
| `cherry_devices` | List every paired device and its connection state (`connected`/`connecting`/`offline`/`disabled`/`identity-mismatch`). `action: "forget"` makes named addresses go away (removed from the dial list, and not re-learned when the desktop advertises them again, until `remember` or a re-pair); `action: "remember"` lifts that mark so the next handshake may learn them again. Both write actions require `device` and `hosts`. |
| `cherry_agents` | List the agents available on a device (paginated). A truncated answer always carries `truncated` + `truncationReason` (`limit` or `safety-bound`, the latter the 1000-item internal ceiling); when the stop point can be named it also carries a `resumeCursor`: replay it as `cursor` with the same device and filters to continue from that stop point (`limit` then bounds the next answer). A token from another tool, device or filter set is refused **locally**, never forwarded. **With `includeAvatars: true`**, each avatar descriptor's light avatar is fetched (`agent.avatars.read`), digest-verified, saved to the host attachment store and returned as an image block beside the listing; it needs the desktop's `agentAvatarsVersion`, a host attachment service and a route that declares image input, and shares the **4 images / 8 MiB** per-call cap (over the cap: `avatarImage: {omitted: "cap"}`; a failed fetch or check degrades only that item to `avatarImage: {unavailable}`, never the listing). |
| `cherry_workspaces` | List an agent's **registered** workspaces, and whether a system workspace exists. A truncated answer always carries `truncated` + `truncationReason`; when the stop point can be named it also carries a `resumeCursor` — replay it as `cursor` with the same filters to continue. |
| `cherry_models` | List the desktop models a **new session** may name (needs desktop 2.2.5+, whose hello advertises `agentSessionModelSelection`). `search` is passed through and the desktop ANDs its space-split terms. An older desktop answers `model-selection-unsupported` without a request. Paging matches `cherry_workspaces`; replay `resumeCursor` with the same device / agent / search. |
| `cherry_sessions` | List an agent's sessions, optionally filtered by workspace or **scheduled task** (`taskId`). A truncated answer always carries `truncated` + `truncationReason` (`limit` or `safety-bound`); when the stop point can be named it also carries a `resumeCursor`: replay it as `cursor` with the same device and **identical filters** to continue (`limit` then bounds the next answer); a token from another tool, device or filter set is refused **locally**. |
| `cherry_read` | Read a session's message history snapshot, **newest-first** (`limit` drops the **oldest** messages). When the peer sends `userTurnCount` on the first page, the top level reports it verbatim. A failed message carries `failure: {reasonCode, retryable, message}` when the peer sent one (its classification, whether a retry is worthwhile, and its own bounded summary; the peer's `source`/`context` are not projected). Attachment parts come back as `name`/`mediaType`/`byteLength` with an empty `content` **by default** — the bytes are not fetched. That covers both shapes a desktop can send: a `file` part (`name` is the filename, `byteLength` comes from its ref), and the legacy `data` part the desktop uses for an attachment it did not upload — `name: "file"` with the metadata as JSON in `content.text` (`{"mediaType":…,"filename":…}`); the same fields are lifted out, `filename: null` reports no `name`, and `content` is emptied only when every key in that record is one of the two reported fields (a record with extra keys keeps its raw text). A `data` part under any other `name` — a task event, say — is not an attachment and passes through untouched. **With `includeImages: true`**, an uploaded `file` image (PNG/JPEG/WebP/GIF, as accepted by this deployment) is fetched through `agent.content.read`, sha256-verified, saved to the host attachment store and returned as an image block beside the snapshot; the calling model route must declare image input or the read is refused before any bytes are fetched. At most **4 images / 8 MiB** per call (the deployment's `attachments.imageLimits` can only tighten that); a part over the cap keeps its metadata with `imagesOmitted: "cap"`. A desktop-local pasted image (a legacy `data` part) has no `contentId`, so its bytes are unreachable over the protocol and it stays metadata-only. A truncated walk always says so (`truncated` + `truncationReason`): `limit` means your own ceiling was reached and raising `limit` helps; `aggregate-bytes` means the answer hit its **output size limit** — independent of `limit` (a larger `limit` only costs more round trips and stops at the same budget). **The older messages are reached by the resume token**: pass the `messagesResumeCursor` a truncated answer returned as this tool's own `messagesResumeCursor` argument to continue from that stop point (`limit` then bounds how many messages come back **from there**), walking a long history in successive answers. When the stop point cannot be named the token is **absent** (`truncated` stays `true`, and the absence does **not** mean the history ended); a wider `limit` is not a general remedy — it moves a `limit` stop only, while an `aggregate-bytes` stop leaves the older messages unreachable in that answer (see [Errors and limits](#errors-and-limits)). Two token forms: `cursor:<peer position>` (the peer page position after a whole window was consumed) and `after:<messageId>` (the walk stopped inside its window; the resume scans from the newest end to that message and returns the older ones). A token this tool did not emit is **refused locally** (never forwarded — the desktop silently falls back to the newest page for one), and an `after:` anchor that is no longer in the history is an **error**, not an empty result. |
| `cherry_events` | Read the session's buffered events newer than `cursor`, acking them after delivery. The answer is `{events, nextCursor}`; pass that `nextCursor` back as `cursor` to continue from it. |
| `cherry_create` | Create a session in an agent workspace (workspace selection is **required**; identity is read back). |
| `cherry_send` | Send a message, by default waiting for a terminal state and returning the assistant text; `wait: false` returns the command receipt immediately. `messagesTruncated`/`messagesTruncationReason` report a **message**-level cut (older messages dropped); `deadline` means the **answer's own assembly budget** ran out (see below), with the content read so far still returned. Optional `attachments` uploads local files to the desktop first (≤8 files, ≤1 GiB each, ≤2 GiB per message), then sends them with the message; with attachments `text` may be blank, and a desktop older than 2.1.5 answers `unsupported`; a retry after an uncertain send with the **same** `commandId` reuses the staged uploadIds and replays the original receipt; a new id uploads again. An upload failure answers `upload-failed`, with the peer's code kept in `reason` (a local failure, such as an I/O error, carries no `reason` — only `message`); a link lost mid-upload is not a verdict — it **resumes once** from the peer's committed offset (nothing persisted, and only the bytes past that offset are sent again); if that resume does not finish either, `reason` is `LINK_LOST`, the one reason that is our own rather than the peer's. |
| `cherry_wait` | Wait only for the session's in-flight execution to settle (sends nothing). |
| `cherry_interactions` | List the session's **pending** interaction cards (questions / approvals), with `toolName` and `hasForm`; a card that carries a form also reports a bounded `form` (fields, options, actions). A truncated answer always carries `truncated` + `truncationReason`; when the stop point can be named it also carries a `resumeCursor` — replay it as `cursor` from the same `sessionId` to continue (`limit` counts the peer's pre-filter rows). |
| `cherry_tasks` | Read the desktop's **scheduled tasks** (read-only). `action` is `list` (default) / `get` / `runs` / `run`: `list` filters by `agentId` and `statuses` (`active`/`paused`/`completed`/`missed`); `get` takes `taskId`; `runs` takes `taskId`; `run` takes `taskId` and `runId`. Paging and the `list:` token work as in the other list tools (a replay against different filters is refused **locally**). This face has **no hello capability bit**, so support is discovered on demand: a cursorless `list` answering `NOT_FOUND`/`UPGRADE_REQUIRED` means `unsupported` (Cherry Studio 2.2.1 or newer is needed) and the verdict is latched **per connection** (a `-32601` latches only that method; the rest of the face keeps serving), re-probed after a reconnect. A task's prompt comes back as the peer stored it (`{text}` or `{ref}`); this tool does **not** fetch its bytes. |
| `cherry_respond` | Answer an interaction card: a question with no form must be answered in full (`response.kind: "answer"`), approvals take `decision`; a card that carries a form takes `response.kind: "submit"` (`actionId` + `values`), which needs a desktop advertising `agentInteractionFormsVersion` (Cherry 2.2.8 and later). |
| `cherry_cancel` | Cancel the session's in-flight execution (`expectedExecutionId` required). |
| `cherry_subagent` | Hand a **self-contained** task to a Cherry agent on one paired desktop (**experimental, off by default** — see [Experimental subagent](#experimental-subagent)). The child does not see this conversation and accepts no follow-up messages; the tool returns at once and the runtime notifies you when the run ends. With an absolute `cwd` the answer carries `device` (hand it to `cherry_sessions`), but **no** `cherrySessionId`. |
| `cherry_pair` | Pair with a desktop using the pairing information shown by the scanned page. |
| `cherry_unpair` | Unpair: tear the connection down and delete the device archive entry. |

The `device` argument accepts an **exact `deviceId`**, or a **prefix of a
`deviceId` or of a display name**; several matches return `ambiguous-device` +
`candidates`, and no match returns `not-found` + `known`.

`cherry_send(wait: true)` / `cherry_wait` results carry one of **8 `status`
values**: the four protocol terminal states
(`completed`/`failed`/`cancelled`/`interrupted`), plus `awaiting-interaction`
(a pending card appeared while the run is still alive), `timeout` (the window
ran out, **not a failure** — partial content comes back, plus a stop-point
cursor when one can be named), `idle` (`cherry_wait` met a session with nothing
in flight and returned the snapshot immediately), and `subscription-lost` (the
subscription was lost and could not be rebuilt, so the outcome is
**unknowable**; repair guidance ships with it).

A terminal answer carries `executionError: {reason, message?}` when the peer
supplied a failure classification — **only those two fields**: opaque parts the
protocol leaves unconstrained (`details`, `failure`) never reach a model's
context.

## Experimental subagent

> Experimental: it delegates the way DSH's own subagent does — the same pattern as Claude Code / Codex subagents, where a task goes to a child agent and the result comes back as text — except the child runs on a Cherry Studio desktop agent. It spans two systems the plugin does not control, DSH and Cherry Studio, so its interface and behaviour may change. Off by default.
>
> Ideas and bug reports are welcome: [dsh-cherry-bridge issues](https://github.com/SAXEM1997/dsh-cherry-bridge/issues)

Turning it on: the settings page’s “Experimental subagent” block, or the
`subagent` key in `cordis.patch.yml`:

```yaml
subagent:
  enabled: true
  device: desk-1        # a deviceId, or a prefix that names exactly one device
  agentId: agent-7      # a Cherry agent id on that device
  workspaceId: ws-1     # a registered workspace id; use workspaceKind: system instead
```

**A save or a config edit takes effect when DSH restarts**: the tool is
registered during assembly, and this plugin does not hot-reload. A save on the
page writes `<dataDir>/subagent.json` (`0600`, atomic, monotonic `revision`),
which takes precedence over the profile’s `subagent` key as soon as it exists.

With it on, the model gains one `cherry_subagent` tool: it hands a self-contained
task to a Cherry agent on that desktop and **returns at once**; the runtime
notifies the parent when the child’s run ends. The child **does not see this
conversation** and **accepts no follow-up messages** — everything it needs has to
be in `prompt`.

The settings page edits `enabled` / `device` / `agentId` / workspace /
`timeoutMs` (30 minutes by default, `0` means no bound). `providerName`,
`routes` is edited row by row on the page (each row is a directory prefix plus an
optional device and workspace; the first match from the top wins), while
`providerName`, `toolName` and `maxInteractionAbandons` are only carried through
and need the config file. `cwdMode` accepts **only `isolated`**:
`shared` would require DSH and Cherry Studio to share one filesystem, which the
plugin can neither provide nor verify, so `shared` is refused with a sentence
saying why.

The settings page also has a **delegation default model** picker: with one
selected, a delegation creates its Cherry session with that model. A desktop that
cannot choose a model per session (2.2.3 and older — no
`agentSessionModelSelection` in hello) **skips it**: no `model` is sent, the
delegation still runs on the desktop's own default, and the page plus one warn
log say so. The saved value is kept and takes effect on a desktop that supports
it. Candidates come from `GET /cherry-remote/api/subagent/models`; a saved model
the list no longer offers is flagged, never rewritten. The default applies to
delegations only — `cherry_create` still takes explicit parameters.

Known limits:

- **One-shot**: no follow-up messages, no cold recovery, no structured output, no
  progress stream; progress is `cherry_read` after the fact.
- **No sandbox inheritance**: the child runs under Cherry Studio’s own permission
  model; DSH’s sandbox and approval UI do not apply.
- **The child may decline the task**: Cherry agents have their own role
  boundaries. A refusal is a **normally completed run** whose text is the refusal
  — not a failure; read the answer before retrying or rewording.
- **Capacity is unverified**: only 3 concurrent delegations were exercised; a
  lower ceiling on the Cherry side at higher concurrency is not ruled out.

Like the other `cherry_*` tools it obeys the enabled scope: an excluded workspace
does not see it.

## Errors and limits

- Read methods are replayed **once** after a reconnect, and **once** after a
  desktop >= 2.1.7 rate-limit refusal (`RATE_LIMITED` + `retryAfterMs`, waited
  out within the caller's budget); **`agent.content.read` is the exception**: it
  retries `RATE_LIMITED` / `TOKEN_EXPIRED` / `RESOURCE_EXHAUSTED` up to twice
  (50 ms, then 150 ms; a `RATE_LIMITED` `retryAfterMs` wins, capped at 5 s) before
  the original verdict stands (`RATE_LIMITED` fails the whole read; the others
  degrade the part). **Commands are never replayed** — a write
  that loses its reply is recovered by retrying with the **original
  `commandId`**, and the desktop's command ledger replays the receipt. A
  rate-limited COMMAND is the other case: the desktop refuses it **before
  dispatch**, so this attempt was never applied — the error text says so, names
  the wait the peer asked for (`retryAfterMs`, omitted when it sent none), and
  points at `rateBudgetPerSecond` (the default budget is far below the limit).
- One externalized content is capped at 32 MiB; a larger part is marked
  `unavailable` rather than returning unverifiable partial content.
- **Externalized-content assembly is gated process-wide**: at most 4 `{ref}`
  contents are assembled at once (the official client's read-concurrency
  policy). One ref's assembly peaks at ~3× its size, so the **assembly** peak is
  at most 4 × 3 × 32 MiB = 384 MiB worst case, and in ordinary traffic
  4 × 3 × (declared size). It bounds what is being ASSEMBLED, not everything
  resident: content an answer has already assembled is retained by its caller
  outside this product (up to one whole message per concurrent read, since the
  output budget is checked only between messages), and the parts cache adds its
  own budget on top. Waiting for a slot is part of a wait answer's time
  budget: at its deadline the caller gives up and marks that one part
  `unavailable`.
- A truncated history walk always says so (`truncationReason`; `limit`,
  `aggregate-bytes` and `deadline` mean different things, see above) and,
  whenever a stop point can be named honestly, carries a `messagesResumeCursor`
  resume token. **When it cannot be named the token is absent**: the peer's
  position is empty, carries leading/trailing whitespace or a control character,
  looks like a retired v1 token, the token would exceed the 4,096-character
  ceiling, or there is no message id to anchor on. The absence does **not** mean
  the history ended (`truncated` stays `true`); the remedy follows the reason —
  a `limit` stop answers to a wider `limit` only where the caller owns that
  ceiling (`cherry_read` and the four list tools; a **wait answer's** `limit` is
  its own fixed allowance, so read further with `cherry_read`), an
  `aggregate-bytes` stop does not (nothing reaches past it in that answer), a
  `safety-bound` stop is an internal circuit breaker no caller can move, and a
  wait answer cut by its deadline is continued with `cherry_read`, which carries
  no deadline. **Both faces obey one rule**:
  the message face's `messagesResumeCursor` and the four list tools'
  `resumeCursor` are emitted only when this tool would accept them back; an
  interior plain space is legal and is not a reason to withhold one.
  A message whose own parts could not be fully read carries `incomplete: true`
  (inside a wait answer, a message cut by the deadline carries
  `partsTruncated: "deadline"`).
- **A wait answer has an assembly budget of its own.** After the window ends,
  `cherry_send(wait: true)` / `cherry_wait` still read some history (the message
  page, one part list per message, one content walk per externalized `{ref}`),
  and that step is now **time-bounded**: it may run until "your window plus
  another one, floored at 1 s and capped at 15 s" (a 1 s window → at most one
  more second; a 20 s window → at most 15 more). A flapping link can no longer
  turn each request's 5 s reconnect wait into minutes of extra latency; when the
  budget is spent the walk stops, the content already read is returned with
  `messagesTruncationReason: "deadline"`, and older history is reached with
  `cherry_read`. The same budget covers the session snapshot the **terminal and
  timeout answers** read: when it cannot be read the answer degrades
  (`aggregateError` + `guidance`) instead of losing the run's verdict and its
  identifiers. The snapshot `cherry_wait` takes to decide whether anything is in
  flight is a *precondition* — there is no answer yet to degrade — and it is
  bounded too, by an assembly deadline anchored at tool entry (your window plus
  the tail). When that budget is spent the call **fails with guidance**: nothing
  is known about the run, so a retry is the recovery — and a 500 ms window can no
  longer turn into 5–10 s of reconnect-plus-replay (#51). After a successful
  snapshot the idle answer's history walk starts its own budget, so a slow but
  successful snapshot does not squeeze the walk to nothing. The cost is that the
  two phases are counted separately: a pathological call can spend both.
- **Known limitations**: `cherry_respond` lets a DSH agent approve Cherry-side
  approval cards on the user's behalf (the MVP adds no interception layer and
  trusts DSH's own tool-call approvals); only the `agent` capability is
  requested per device; transport is `ws://` by default, and `wss://` requires a
  TLS front in front of the desktop (this plugin never terminates TLS; `wsTls`
  carries the private-CA trust).

> Engineering detail — replay rules, the 32 MiB/≈3× memory contract, empty-page
> and cursor tolerance, integrity semantics — lives in [`AGENTS.md`](AGENTS.md).

## Settings page and scope

The plugin is also a **web client bundle** (`package.json`'s `dsh.client`,
exporting `./client`). Through the `settings.section` slot it registers a
**`cherry-remote`** page (nav label “Cherry Bridge”): device cards
(enable/disable/remove, plus forget/restore for an address), a pairing wizard
(paste → 6-digit code → verdict), a scope panel, and live state pushed over the
same-origin SSE feed (`/cherry-remote/api/events`).

The 16 tools and the experimental `cherry_subagent` register into the same per-Agent tool registry, and scope decides visibility: an out-of-scope Agent's tool set does not contain them (hiding, not refusing, saving context). The mechanism is the host's 0.3.0 `ctx.tools.include`; scope writes each Agent's visible set with `registry.set(agent, names)`. `cherry_subagent` additionally requires the experiment on, a usable configuration, a host subagent service, and a `startActivation` method; when one is missing it is not registered (fail-closed) and the status names which (`ready-without-tool`'s `problem`). A host without `tools.include` reports scope `unsupported`, and `cherry_subagent` is not registered either (`no-tools-service`).

- **Default is nobody**: a missing, corrupt or unreadable scope document is treated as `selected` + an empty list (fail-closed).
- **`Selected workspaces only`**: only sessions inside ticked workspaces can see the tools; sessions with no workspace never do.
- **`Global`**: visible everywhere; the ticks play no part.
- **Saves take effect immediately**: a save rewrites each live Agent's tool set, effective from the **next model step** — no restart, no new session.
- **Scope governs tools only**: the settings page and `/cherry-remote/api` are never scope-gated, so an excluded workspace can rescue itself.
- **No pretending**: on `pending` / `unsupported` host capability the panel says so. Under `unsupported` neither the sixteen nor `cherry_subagent` is registered; under `pending` the sixteen are not registered yet, and `cherry_subagent` may already enter the registry when `tools.include` exists, but it has no per-Agent set and stays invisible to the model. `cherry_subagent` is not an exception — it follows the same scope judgement.

For development run `npm run dev:ui` — a DSH host must already be running at
`http://127.0.0.1:23023`; override with
`CHERRY_DEV_HOST=http://127.0.0.1:<port> npm run dev:ui`. The scope document is
`<dataDir>/scope.json` (`0600`, atomic, monotonic `revision`); endpoints and
error codes are documented in [`AGENTS.md`](AGENTS.md).

## Development

```bash
npm test               # full vitest run (incl. tests/contract/)
npm run typecheck      # server + UI projects
npm run build          # tsdown → dist/index.mjs + dist/index.d.mts
npm run build:client   # vite → lib/client.js
npm run dev:ui         # settings-page dev server (host must run at 127.0.0.1:23023)
npm run prepublishOnly # pre-publish gate: typecheck + test + build + build:client + npm pack --dry-run
```

`dist/` and `lib/` are **committed** artifacts: after changing `src/` or `ui/`
re-run `npm run build && npm run build:client` before committing. Working
conventions, build facts, the protocol basis and the design decisions live in
[`AGENTS.md`](AGENTS.md); before a release, walk
[`docs/e2e-checklist.md`](docs/e2e-checklist.md) (pairing / send / interaction
answers / disconnect recovery / multi-device coexistence need a real device).

## License

MIT
