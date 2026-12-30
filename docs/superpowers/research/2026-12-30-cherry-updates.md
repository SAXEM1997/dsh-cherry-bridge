# Cherry Studio upstream updates research — dsh-cherry-bridge 0.7.2

Date: 2026-12-30. Question: do Cherry Studio desktop v2.2.9–v2.2.12 and
Cherry Studio App v0.7.1–v0.7.3 require an adaptation in this plugin, what is
worth borrowing, and are the npm protocol pins stale? Scope: read-only research
on `/workspace/dsh` at 0.7.2 (`15e9e31`, main, clean). This file is the only
write.

## Sources and conventions

- **[DESKTOP]** `CherryHQ/cherry-studio`, local `_research/cherry-studio`
  (shallow/`blob:none`, working tree v2.1.6). Tags examined: `v2.2.8`
  `c7f2246`, `v2.2.9` `7ad2544`, `v2.2.10` `0621bfa`, `v2.2.11` `6db105e`,
  `v2.2.12` `947ccd1`. `origin/main` was fetched on 2026-12-30 at
  `89e504f1f` (the brief cited `85af233`; main had moved by three minutes —
  both already contain the unreleased protocol `0.15.0`). All file citations
  are read from tag trees with `git show <tag>:<path>`, never from the
  v2.1.6 working tree. Compare URL:
  https://github.com/CherryHQ/cherry-studio/compare/v2.2.8...v2.2.12.
- **[APP]** `CherryHQ/cherry-studio-app`, local `.scratch-csa`. Tags examined:
  `v0.7.0` `bb99ef9`, `v0.7.1` `576ec63`, `v0.7.2` `43e6e5a`, `v0.7.3`
  `6b08e58`, plus `origin/main` `149e882`. Compare URL:
  https://github.com/CherryHQ/cherry-studio-app/compare/v0.7.0...v0.7.3.
- **[NPM]** `npm view` against `https://registry.npmjs.org/` (with
  `NPM_CONFIG_CACHE=/workspace/dsh/.superpowers/npm-cache`).
- **[PLUGIN]** this repository at `/workspace/dsh` (0.7.2, `15e9e31`).
- Release notes read with `gh release view` for each tag; they are quoted only
  where they describe a remote-access-visible change.
- "Inferred" marks a conclusion derived from source reading rather than from
  an executed test or live desktop run.

## Verdict

- **Required (breaks): none found.** Desktop v2.2.9–v2.2.12 adds only optional
  protocol fields/methods and desktop-side behavior. Wire version `[1]`,
  hello handshake rules, `remoteLimits`, rate allowances, pairing QR schema and
  `connection.endpoints` are unchanged. The plugin's 26 request schemas it
  sends against the agent face are unchanged in 0.14.1; result decoding is not
  schema-validated beyond the JSON-RPC envelope, so added result fields
  (`avatar`, `userTurnCount`) cannot fail it.
- **Required (compat/gate): none found.** No minimum-client-version check was
  added. `RemoteConnection.hello` still validates only the protocol-version
  echo (`[DESKTOP] RemoteConnection.ts:66-72`); the one new hello bit
  (`agentAvatarsVersion`) is optional and ignored by 0.7.2.
- **npm pins are stale but compatible.** 0.7.2 pins protocol `0.13.0` /
  transport `0.3.0`; latest and desktop-2.2.10+ are `0.14.1` / `0.3.2`.
  `relay-client` and `relay-protocol` are still `0.1.0` (current). A bump is
  recommended as routine alignment, not required to talk to 2.2.12.
- **Worth borrowing (optional, highest value first):**
  1. The app's clock-skew-safe token refresh and reactive `TOKEN_EXPIRED`
     refresh (desktop v0.7.1 / `cbc9ec120`). This addresses a pre-existing
     plugin refresh-scheduling gap, not a new upstream requirement.
  2. The app's replay-descriptor consistency checks (v0.7.1 `SessionSync`).
  3. The app's two-attempt transient content-read retry (v0.7.1
     `remoteContent.ts`) — optional; the plugin currently degrades such parts
     by documented design.
  4. Per-method `agent.tasks.*` degradation (`runs.list` `-32601` should not
     latch the whole task face).
- **Optional tool-surface additions from the new upstream surface:**
  `userTurnCount` from the first `agent.messages.list` page; a `taskId` filter
  on `cherry_sessions` (supported by the protocol since 0.8.0 but not exposed);
  and `agent.avatars.read` / the `avatar` descriptor (the latter already flows
  through `cherry_agents` unmodified).
- **Documentation:** README says desktop 2.1.4–2.2.8 verified
  (`README.md:39-41`, `README.en.md:43-45`); this research supports extending
  the claim to 2.2.9–2.2.12 only after a live smoke. That is a documentation
  follow-up, not a code gate.

## A. Desktop v2.2.9–v2.2.12

### A.1 Remote-face delta by tag

| Tag | Delta under `packages/remote-{protocol,transport}` and `src/main/services/remoteAccess/` | Release-note relevance |
| --- | --- | --- |
| v2.2.9 | **No files changed** (`git diff v2.2.8 v2.2.9 -- …` empty) | Bug fixes only; no remote-access item. |
| v2.2.10 | 31 files, +2,409/−200; protocol `0.13.0`→`0.14.1`, transport `0.3.0`→`0.3.2`; avatars, `userTurnCount`, identity recovery, relay listener reconnect, projection/task changes | Agent Workbench, scheduled-task background sessions, Extensions Center, "Cherry Relay reconnects after a temporary authorization failure" |
| v2.2.11 | Remote code: two lines in `relayConnection.ts` (absorb a pre-open WebSocket error on the relay data socket) plus a test; no protocol/transport change | Phone Remote/desktop identity recovery UI fixes; unrelated product features |
| v2.2.12 | Remote code unchanged; protocol/transport `package.json` only change TypeScript devDependencies; no shipped protocol version change | Local Models, agent workspace/UI features; no remote RPC addition |

Release URLs: `.../releases/tag/v2.2.9` through `.../releases/tag/v2.2.12`.

### A.2 Protocol package: 0.13.0 → 0.14.1

Changed source files at v2.2.12 vs v2.2.8 (whole diff is additive except
documentation/typing): `packages/remote-protocol/src/agent.ts`,
`agent/methods.ts`, `connection.ts`, plus CHANGELOG/README/tests. The transport
package has **no source change** — only CHANGELOG and `package.json`; the
payload/Noise layer is untouched.

| Addition | Evidence | Plugin impact |
| --- | --- | --- |
| `agent.agents.list` item gains optional `avatar` (`mediaType: 'image/webp' \| 'image/png'`, `lightDigest`, optional `darkDigest`) | [DESKTOP v2.2.12] `packages/remote-protocol/src/agent/methods.ts:39-59`; server projection `agentQueries.ts:876` | **informational / optional.** Not a strict schema and no request change. `cherry_agents` walks raw items (`src/tools.ts:3815-3832`) and `#listPage` returns them unchanged (`:3783-3813`), so 2.2.10+ hosts add these fields to tool output automatically. Cosmetic output growth only. |
| New method `agent.avatars.read`: `{digest}` → `{digest, mediaType, dataBase64, byteLength}`, Agent grant, `NOT_FOUND` for unknown digests | `methods.ts:60-68`; `agentHandlers.ts:160-165`; `localAgentAvatars.ts:59-76` | **optional (feature).** Not called by 0.7.2. Only meaningful if a tool/settings view is to show actual agent images; gate on `hello.agentAvatarsVersion === 1` and verify byteLength/SHA-256, as the app does. |
| `agent.messages.list` page result gains optional `userTurnCount` (first page only; exact persisted user-turn count for the active path) | `methods.ts:108-111`; server `agentQueries.ts:692-708`; protocol README "Local Agent avatars"/history section | **optional (feature) / informational.** The plugin's extractor keeps only `items`/`nextCursor` (`src/tools.ts:1105-1112`, `:4759-4767`), so the field is silently dropped today. It cannot break the 0.13.0 client because the RPC layer does not validate method results (`src/rpc/jsonRpcClient.ts:647-652`; the protocol's `jsonRpcResponseSchema.result` is `z.json()`). |
| Optional hello bit `agentAvatarsVersion` | `packages/remote-protocol/src/connection.ts:57`; server sets `1` at `RemoteConnection.ts:73-83` | **informational.** The plugin's `HelloResult` stores only the bits it consumes (`src/connection.ts:795-810`) and rebuilds them per hello (`:2336-2360`); an unknown bit is ignored. Adding avatar support would require one more optional field here. |

No pairing/auth/relay schema change: `packages/remote-protocol/src/pairing.ts`,
`relay.ts` and `RemoteAccessService` pairing code are not in the diff.
`connection.authenticate` / `connection.refresh` / `connection.endpoints`
schemas are unchanged. Task method schemas are unchanged (only the server's
internal audit-status mapping and docs changed — see A.3).

### A.3 Server behavior changes

| Change | Evidence | Impact on plugin |
| --- | --- | --- |
| Desktop identity recovery/reset is now explicit. Identity read failures can refuse new remote connections with close code `1013` ("Desktop identity unavailable"), and a confirmed reset clears grants/tokens and all connections (`1001`). Pairing invitation/decision throw while recovery is in progress. | [DESKTOP v2.2.12] `RemoteAccessService.ts:331-350`, `:385-388`, `:508-590`; `deviceIdentity.ts:150-198`; README "The desktop identity is sealed…" | **informational.** No wire change. In 0.7.2 an `UNAUTHENTICATED`/`GRANT_REVOKED` authenticate failure is already a per-pairing failure (`src/connection.ts:2517-2538`, `:1770-1790`), so after a desktop reset the device becomes `identity-mismatch` and must be re-paired. Only a possible optional UX hint for close `1013`. |
| Relay listener: reconnect loop now treats temporary admission failures as retryable, classifies errors (`grant_unavailable`/`grant_refused`/`protocol_mismatch`), and reconnects after grant refresh. | `relayConnection.ts:39-135`; `relayAdmission.ts:1-10`; v2.2.10 release note | **informational.** Desktop-side listener behavior; the wire snapshot is unchanged. 0.7.2's `relay-grant-required` verdict/latch (`src/relay.ts:38-44`, `src/connection.ts:2025-2056`) still reflects that this plugin sends no grant. The app's analogous "wait 2 s for discovery after a non-retryable relay admission error" is not needed for a client that has no Cloud grant state to change. |
| `agent.sessions.list` no longer passes `scope: 'all-conversations'`; the service's `listByCursor` now lists all conversations. | v2.2.8 `agentQueries.ts:885-899` vs v2.2.12 `agentQueries.ts:1007-1021`; v2.2.12 `AgentSessionService.ts:1149`; `linkedSource` now projected at `AgentSessionService.ts:131,183` (official in protocol 0.15.0, not 0.14.1) | **informational.** Remote membership is effectively unchanged (2.2.8 already asked for all conversations). Task-linked/channel sessions and the new `linkedSource` field may appear as extra fields in `cherry_sessions` because the tool returns raw items (`src/tools.ts:4074-4115` + `#listPage`). No filter exists in 0.7.2, so nothing changes. |
| Task run projection normalizes internal audit statuses onto the published `queued/running/completed/failed/cancelled` set (`skipped`/`coalesced` → completed+`skipped`; `interrupted` → failed), and fills summaries from `reason`. | `agentTaskQueries.ts:124-160` | **informational.** The protocol `TaskRun` values are unchanged; `cherry_tasks` (`src/tools.ts:4340-4410`) passes runs through, so no change. `finishedAt` for cancelled runs is documented only (0.14.1). |
| Interaction forms now read permission options from canonical provider metadata and use `isAllowApprovalDecision`; form types/fields/version are unchanged. | `interactionProjection.ts:174-182`, `:371-400`, `:557-575`; no protocol diff | **informational.** The plugin treats the form as peer-owned and gates only on the hello bit (`src/tools.ts:7881`); a possible change in available actions is data, not a schema break. |
| Message projection hides parts marked `providerMetadata.cherry.hidden` and projects inline `data:` file URLs into digest-verified file refs; content read can serve inline file bytes. | `agentQueries.ts:475-520`, `:588-620`, `:751-756`; `agentJournal.ts:668-673` | **informational / minor improvement.** The plugin already handles `kind: 'file'` refs and part-level `unavailable` (`src/tools.ts:5040-5080`); it will see fewer internal parts and more readable inline files. |
| `agent.agents.list` is now async and re-checks the Agent grant after awaiting; avatars are resolved per agent. | `agentHandlers.ts:155-159`; `agentQueries.ts:833-880` | **informational.** Latency only; avatar lookup failures degrade to no avatar. |
| Release features without a remote RPC surface: Agent Workbench, Projects, Extensions Center, scheduled-task background sessions, Local Models, Paper/UI features, Phone Remote rename. | v2.2.10–v2.2.12 release notes; method diff shows only `agent.avatars.read` added | **informational.** No new tool surface to add for these in this tag range. |

### A.4 Known faces: nothing changed except the additive surface

| Face | 2.2.8 | 2.2.12 |
| --- | --- | --- |
| Wire/protocol version | `[1]` | `[1]` (unchanged; `RemoteConnection.ts:66-72` still only compares the version echo) |
| Hello bits consumed by the plugin | uploads, message summaries, endpoints, session model selection, interaction forms | same + optional `agentAvatarsVersion` |
| `remoteLimits` | `recordBytes 65,536`, `contentBytes 24,576`, `pageItems 100`, `unackedBytes 262,144` (`connection.ts:10-24`) | identical |
| Shared / content rate allowance | 256 / 512 per second | 256 / 512 (`RemoteAccessService.ts:760-779`) — unchanged |
| `PAGE_ITEM_BYTES` page budget | present (62,279) | unchanged (`agentPagination.ts` not in diff) |
| Pairing QR schema | v2/v3/v4 (`pairingQrSchema`) | unchanged; no new QR version |
| `connection.endpoints` snapshot | `{desktopIdentity, endpoints, relay?}` | unchanged |

No minimum-client-version gate was found in the remote-access service or
`RemoteConnection`; neither release notes nor code introduces one. Therefore
the 0.13.0-pinned client is expected to speak to 2.2.12 exactly as it does to
2.2.8.

## B. App v0.7.1–v0.7.3 (and main)

### B.1 Tag delta and protocol pins

| Tag | Remote-client delta | Pins (`remote-protocol` / `remote-transport`) |
| --- | --- | --- |
| v0.7.0 | base | `0.13.0` / `0.3.0` |
| v0.7.1 | weak-network replay, connection lifecycle, interaction recovery; avatars/turn numbering (`cbc9ec120`, `bb80adac6`); content retry helper; avatar cache | still `0.13.0` / `0.3.0` |
| v0.7.2 | task run history + task conversation visibility; avatar cache disk/listener work; pins bumped | **`0.14.1` / `0.3.2`** |
| v0.7.3 | no remote-client source change (package version/workspace only in the checked paths) | `0.14.1` / `0.3.2` |
| main `149e882` | remote-directory changes are logging/refactor only; no new protocol field usage | unchanged `0.14.1` / `0.3.2` |

The official app moved to the same protocol versions as desktop 2.2.10+ in
v0.7.2 (`package.json` v0.7.2 `:141-143`, v0.7.3 `:145-147`); this is evidence
that the plugin's `0.13.0`/`0.3.0` pins are one release behind, not that they
are incompatible.

### B.2 What the app now uses from the new protocol

- **Agent avatars.** The app reads `agentAvatarsVersion` from hello, gates
  `agent.avatars.read` on it, verifies the digest/byteLength, and caches by
  digest (`DesktopSession.ts:90,119`; `RemoteAgentScope.ts:709,770-845`;
  `remoteAvatarCache.ts:1-156`). The plugin has the same capability model
  (`src/connection.ts:795-810`, `:2336-2360`) but no avatar call; adding it is
  optional.
- **Exact turn counts.** The first `agent.messages.list` page's `userTurnCount`
  is parsed and used as the total count for remote turn numbering
  (`RemoteAgentScope.ts:1075-1079`; `createRemoteConversationSession.ts:762`).
  Plugin currently ignores it (see A.2).
- **Task run history.** The app now renders `agent.tasks.runs.list` with
  status, summary, failure message and result-session links
  (`RemoteTaskCatalog.ts:40-44,65-80`). The plugin's `cherry_tasks` already
  exposes `runs`/`run` actions (`src/tools.ts:4340-4450`), so this is parity
  with an existing tool face rather than a new RPC.
- **Task conversations in ordinary catalogs.** The app now keeps linked task
  conversations visible in the ordinary session list (docs
  `docs/references/remote-access/scheduled-task-results.md`); the plugin never
  filtered them, so it already matches this behavior.

### B.3 Client-side patterns worth borrowing

| Candidate | Upstream evidence | Plugin state / minimal change | Severity |
| --- | --- | --- | --- |
| **Clock-skew-safe token refresh + reactive `TOKEN_EXPIRED` refresh.** The app records `connection.ping.serverTime − Date.now()` as an offset, clamps refresh delay to `[30 s, token TTL − 60 s]`, and refreshes on an ordinary method's `TOKEN_EXPIRED` (except `connection.refresh` itself); `SessionSync` also refreshes and retries an ack. | [APP v0.7.3] `DesktopSession.ts:29-31`, `:290-311`, `:423-440`; `SessionSync.ts:229-246`; introduced in v0.7.1 `cbc9ec120` | 0.7.2 schedules from local `Date.now()` (`src/connection.ts:2576-2614`) and retries token-less authenticate only in `#authenticate` (`:2517-2538`). **Inferred:** a host clock ahead of the desktop by more than the 10-minute token TTL makes `ttl` negative and the refresh timer 1 ms, causing repeated refreshes; a host clock behind schedules the refresh after the token actually expires, and ordinary requests then fail with no refresh. Minimal change: read `serverTime` in `#pingTick` (`:2557-2574`) into an offset, clamp the delay (floor 30 s), and trigger one `#refresh` on `TOKEN_EXPIRED` from the business/house paths. No protocol change. | optional (robustness); independent of these releases |
| **Replay-descriptor consistency checks.** The app rejects a `mode: 'replay'` descriptor unless `fromCursor` equals the requested cursor (same session/epoch/seq), and `highWatermark` is same-session/epoch and not below it. | [APP v0.7.3] `SessionSync.ts:337-355`; added in v0.7.1 `cbc9ec120` | 0.7.2 validates shape only and activates with the server's `fromCursor` (`src/subscriptions.ts:732-775`, `:797-812`); it does not compare it with what it asked for. A peer returning a different cursor could make the plugin install at the wrong position. Minimal change: compare descriptor fields before `agent.subscriptions.activate`. | optional (protocol-integrity hardening) |
| **Transient content-read retry.** The app retries a retryable content read twice (`50 ms`, `150 ms`), honoring `retryAfterMs` up to 5 s and not retrying `CONNECTION_LOST`. | [APP v0.7.3] `remoteContent.ts:70-124`; added in v0.7.1 `cbc9ec120` | 0.7.2 already replays a `RATE_LIMITED` content read once after `retryAfterMs` (`src/connection.ts:2869-2916`) and deliberately degrades other transient per-part failures to `unavailable` (`src/tools.ts:5040-5080`, `:5515-5541`). Adding app-style retries would change that documented policy; only worth it if field reports show avoidable unavailable parts. | optional; policy change |
| **Per-method task degradation.** The app maps `-32601` on `agent.tasks.runs.list` (and `agent.tasks.list`) to `UPGRADE_REQUIRED` for that call, allowing list/conversations to survive on a desktop that has only part of the task face. | [APP v0.7.3] `DesktopSession.ts:300-318`; docs "Older desktops that expose `agent.tasks.list` without `agent.tasks.runs.list` degrade gracefully" | 0.7.2 latches the whole task face on any `-32601` (documented in `src/AGENTS.md` task section). In the v2.2.9–v2.2.12 range the desktop registers all task methods together (`agentHandlers.ts:81-89`), so this is not observed; a per-method latch would be a robustness refactor. | optional |
| **Avatar cache.** Digest-named files, size + SHA-256 verification before serving/storing, single-flight reads, abort racing, listeners. | [APP v0.7.3] `remoteAvatarCache.ts:1-156` | Only relevant if `agent.avatars.read` is adopted; the plugin's content read/cache already uses a comparable digest-verified design. | optional (feature prerequisite) |
| **Liveness probe / foreground refresh.** The app sends a 3 s `connection.ping` after a network change or foreground resume, and refreshes a nearly expired authorization. | `DesktopSession.ts:361-393`; `DesktopConnectionManager.ts:250-272,711-720` | Not applicable to a server-side plugin: it has no app foreground/network-change event, and its existing heartbeat pings already detect silence (`src/connection.ts:2557-2574`). No borrow recommended. | informational |
| **Relay admission grace.** After a non-retryable relay admission error the app waits 2 s for discovery and aborts an in-flight dial when relay access state changes. | `DesktopConnectionManager.ts:81,135,844,918-921,1210-1218` | The plugin never presents a Cloud grant and intentionally latches `relay-grant-required` for the connection's lifetime (`src/connection.ts:2025-2056`); there is no plugin-side access-state signal to subscribe to. No borrow recommended. | informational |

### B.4 Tool-surface candidates

- `cherry_sessions` accepts only `agentId`/`workspaceId` (`src/tools.ts:4242-4278`);
  the protocol has accepted a `taskId` filter since 0.8.0 and the app's task view
  uses it. Adding an optional `taskId` parameter is a small, additive way to
  reach task-linked conversations. The new `linkedSource` field can optionally
  be surfaced in list output to distinguish task/channel sessions, but it is
  not in protocol 0.14.1 yet (it is in unreleased 0.15.0).
- `userTurnCount` as above — useful only if a tool wants to report total turns
  without walking the history.
- `agent.avatars.read` — optional and UI-driven; the model does not need image
  bytes for the current tool set.

## C. npm protocol packages

| Package | Plugin pin | Latest on npm | Published | Delta | Verdict |
| --- | --- | --- | --- | --- | --- |
| `@cherrystudio/remote-protocol` | `0.13.0` | **`0.14.1`** | `0.14.0` / `0.14.1` 2026-12-16 | 0.14.0 adds avatars + `userTurnCount` (PR #27214); 0.14.1 docs only; same wire version, same `remoteLimits`, same zod peer `^4.3.4`, MIT | stale; additive and compatible — bump optional/recommended |
| `@cherrystudio/remote-transport` | `0.3.0` | **`0.3.2`** | 2026-12-16 | 0.3.1/0.3.2 only update the protocol dependency to 0.14.0/0.14.1; **no source diff**; same libp2p dependency pins | stale only by dependency bump; moves with protocol |
| `@cherrystudio/relay-client` | `0.1.0` | `0.1.0` | 2026-12-08 (latest) | none | current |
| `@cherrystudio/relay-protocol` (transitive) | `0.1.0` | `0.1.0` | — | none | current |

Desktop tag mapping (verified from each tag's `packages/*/package.json`):
2.2.8 and 2.2.9 → `0.13.0` / `0.3.0`; 2.2.10, 2.2.11, 2.2.12 → `0.14.1` / `0.3.2`.
App tag mapping: 0.7.0, 0.7.1 → `0.13.0` / `0.3.0`; 0.7.2, 0.7.3, main →
`0.14.1` / `0.3.2`. Protocol `0.15.0` exists only on the desktop main branch
and is not published.

If the pins move, the pin sites are: `package.json:69-71`,
`package-lock.json`, `tests/contract/contract.test.ts:851-852` and `:967-969`,
`src/AGENTS.md:19-20` (and its desktop-version table at `:24-28`), both READMEs'
compatibility paragraphs (`README.md:39-41`, `README.en.md:43-45`), and the
CHANGELOG. No plugin runtime source constructs a protocol type from the new
exports today, so the bump is expected to be behavior-neutral.

## D. Recommendations (priority order, smallest first)

1. **Do not add a protocol/version gate for 0.7.2.** Static evidence shows
   2.2.9–2.2.12 is backward-compatible with the current client. Keep
   `engines.dsh` and the pairing/hello logic as-is.
2. **Align the npm pins in the next maintenance release** to
   `@cherrystudio/remote-protocol@0.14.1` and
   `@cherrystudio/remote-transport@0.3.2` (keep `relay-client@0.1.0`), update
   the lock, contract assertions, README pair, `src/AGENTS.md` protocol table,
   and CHANGELOG. The transport bump is only its protocol dependency; the
   protocol bump is additive. Run typecheck/test plus the artifact-freshness
   gate because `src/AGENTS.md` is already at 64,503 bytes (cap 64,512) — any
   added prose needs a compensating trim, and a `src/**` comment edit would
   require rebuilding `dist/`.
3. **Borrow the app's clock-skew-safe token refresh** (optional but the
   highest-value behavior fix): use `connection.ping.serverTime` to estimate
   the desktop clock, clamp the refresh delay, and refresh once on
   `TOKEN_EXPIRED` from ordinary requests/acks. Add a unit test with a skewed
   clock. This is independent of the 2.2.9–2.2.12 protocol surface.
4. **Run one live smoke against desktop 2.2.12 before extending the published
   verified range** (2.1.4–2.2.8 today). Exercise hello, agents (with avatar
   field), sessions (with task-linked rows), messages, a read, a send/wait,
   interactions, and pairing; then update `README.md` / `README.en.md` and the
   `src/AGENTS.md` upstream table. Static inspection is not a substitute for
   this per the repo's own range practice.
5. **Optional feature work, one small change each:** (a) surface
   `userTurnCount` from the first message page; (b) add an optional `taskId`
   filter to `cherry_sessions`; (c) only if a UI need exists, add gated
   `agent.avatars.read` support and a digest-verified avatar cache.
6. **Optional hardening, defer unless needed:** validate replay descriptors
   (requested `fromCursor`/`highWatermark` consistency); per-method task
   capabilities instead of latching the whole face; transient content retries;
   a clearer message for desktop close `1013` ("Desktop identity unavailable").

## Coverage boundary

- **Static source only.** No live desktop v2.2.9–v2.2.12, no app build, no
  plugin test/typecheck/mutation run. No recorded end-to-end exchange with a
  2.2.10+ desktop. Conclusions are from tag trees and release notes; anything
  labeled inferred is code reading, not executed behavior.
- **Desktop:** diffed `packages/remote-protocol`, `packages/remote-transport`,
  and `src/main/services/remoteAccess` between v2.2.8 and each of v2.2.9,
  v2.2.10, v2.2.11, v2.2.12, and read the protocol/remote-access READMEs and
  CHANGELOGs at v2.2.12. The release notes of all four tags were read. The full
  4,700-file v2.2.10 and 1,800-file v2.2.12 diffs were **not** reviewed outside
  those paths; a remote-facing change in another directory would not have been
  seen. mDNS/discovery and P2P transport were not audited (not used by the
  plugin). `origin/main` is ahead of the last tag and contains unreleased
  protocol 0.15.0 (avatars/turns inherited, plus many new RPCs such as
  `agent.agents.get`, session controls, follow-ups, session
  delete/restore/setWorkspace, and task mutations); only its CHANGELOG and
  method diff were inspected, not a full compatibility review — re-evaluate it
  when it ships.
- **App:** diffed v0.7.0→v0.7.1→v0.7.2→v0.7.3 for
  `src/backend/services/desktopConnections`, `src/backend/services/remoteAgent`,
  `src/frontend/appShell/conversation/remote`,
  `docs/references/remote-access`, and `package.json`, plus both release-note
  bodies; `origin/main` remote-directory diff was inspected at file-stat/spot
  level (logging/refactor; pins unchanged). Pairing/QR protocol code did not
  change in these releases (the pairing changes were UI extraction; the
  protocol QR schema is shared and unchanged). Room/README UI refactors and
  native mobile concerns (background suspension, drafts, notifications) were
  not analyzed beyond their possible client-pattern relevance.
- **npm:** versions, publish times, license, peer/dependency metadata read with
  `npm view`; package source was compared from the desktop tag trees rather
  than unpacked tarballs. `remote-protocol@0.14.1` / `remote-transport@0.3.2`
  are the latest published versions as of 2026-12-30.
- **No live or code changes were made** except this file. The research clones
  were fetched (desktop and app) and their git object stores updated; the
  plugin working tree at `/workspace/dsh` remains untouched. No commits, PRs or
  issues were created.
