# Changelog

All notable changes to `dsh-cherry-bridge`. This project adheres to
[Semantic Versioning](https://semver.org/): the minor digit carries new
capability, the patch digit carries fixes and hardening with no protocol
surface change.

## Compatibility

Every release section states the Cherry Studio **desktop** range it was verified
against; the range for the current tree is **2.1.4 – 2.2.12** (the `v3` pairing QR
needs 2.1.8+, the `v2` QR works from 2.1.4, and the `v4` relay QR arrives with
2.2.7). 2.2.2 and 2.2.5 are covered by the 0.4.0 and 0.4.4 smokes in
`docs/e2e-checklist.md`, not by a full walk; 0.5.0 adds a protocol-level run
against 2.2.5 there (model listing, a create with an explicit model, and the
refusal of a model the desktop does not offer), and a 2.2.7-or-newer desktop was probed
on 2026-12-11 (hello plus `connection.endpoints`; `relay: null` on a LAN-only
desktop is itself the proof it is at least 2.2.7). 0.8.0 adds a 2.2.12 smoke
(`docs/e2e-checklist.md`: hello `avatars:1`, agents/tasks/sessions reads, a real
`{ref}` content read, and a create → send → read round trip). This tree pins `@cherrystudio/remote-protocol` **0.14.1** with the
transport at **0.3.2**: desktop 2.2.10–2.2.12 ship 0.14.1 / 0.3.2,
2.2.7–2.2.9 ship 0.13.0 / 0.3.0, 2.2.5 ships
0.10.0 / 0.2.8, 2.2.2 ships 0.8.0 / 0.2.6, 2.1.8–2.1.10 ship 0.7.0 / 0.2.5. The
wire version stays `[1]` across the range and every later package release only
ADDS surfaces — 0.8.0 `agent.tasks.*`, 0.10.0 `agent.models.list` with the
optional `model` on `agent.sessions.create`, 0.13.0 the `v4` QR arm and the
optional `relay` on `connection.endpoints`, 0.14.0 `avatar` /
`agent.avatars.read` / `userTurnCount` — so a 0.10.0 client still speaks to a
2.2.8 desktop. Sections written before this convention do not carry the line;
both READMEs state the same range for readers who never open this file.

## v0.8.1 (2026-12-31)

**中文**

0.8.1 更新设置页配对向导与 README 中的 Cherry Studio 页面与按钮命名（2.2.10 起页面为「手机遥控电脑 / Phone Remote」，2.2.7 起按钮为「配对手机 / Pair a phone」），并保留旧版「设备互联」「配对设备」标签以便旧桌面定位。协议、工具面与 DSH 版本范围不变，Cherry Studio 兼容范围仍为 2.1.4–2.2.12。

- #473 更新设置页配对向导与 README 的 Cherry Studio 命名（2.2.10 页面 / 2.2.7 按钮，保留旧版标签）；在 `docs/e2e-checklist.md` 记录 2026-12-31 的 0.8.0 宿主路径复核。

**English**

0.8.1 updates the settings-page pairing guide and READMEs to Cherry Studio's page and button naming (the page is Phone Remote / 手机遥控电脑 from 2.2.10, and the button is Pair a phone / 配对手机 from 2.2.7), while keeping the legacy Device Connections / 设备互联 and Pair a device / 配对设备 labels so older desktops stay findable. The protocol, tool surface and DSH version range are unchanged; the Cherry Studio compatibility range remains 2.1.4–2.2.12.

- #473 update the settings-page pairing guide and READMEs to Cherry Studio's naming (2.2.10 page, 2.2.7 button; legacy labels kept), and record the 2026-12-31 0.8.0 host-path verification in `docs/e2e-checklist.md`.

## v0.8.0 (2026-12-30)

**中文**

0.8.0 对齐 Cherry Studio 桌面端 2.2.10–2.2.12（协议 pin 0.14.1 / transport 0.3.2），采纳官方 App 0.7.1+ 的客户端加固策略（桌面时钟调度的 token 刷新、replay 描述符一致性校验、内容读取对瞬时失败重试两次、tasks 按方法降级），并新增 `taskId`、`userTurnCount` 与 `includeAvatars` 工具面。Cherry Studio 兼容范围扩至 2.1.4–2.2.12；DSH 端的最小版本不变。

- #470 对齐 Cherry Studio 2.2.12：协议 pin 0.14.1 / 0.3.2；token 刷新按 `connection.ping` 的 `serverTime` 换算桌面时钟并加 30 s 下限，`TOKEN_EXPIRED` 触发单飞后台刷新；replay 描述符在 `activate` 前校验 `fromCursor`、`highWatermark` 与请求 cursor；`agent.content.read` 对 `RATE_LIMITED`/`TOKEN_EXPIRED`/`RESOURCE_EXHAUSTED` 重试两次（50 ms、150 ms，`retryAfterMs` 优先且封顶 5 s）；`agent.tasks.*` 的 `-32601` 只锁缺失的方法；`cherry_sessions` 接受 `taskId`，`cherry_read` 返回首页 `userTurnCount`，`cherry_agents` 通过 `includeAvatars` 取 light 头像。

**English**

0.8.0 aligns with Cherry Studio desktop 2.2.10–2.2.12 (protocol pin 0.14.1 / transport 0.3.2), adopts the official App 0.7.1+ client-hardening policies (token refresh scheduled on the desktop clock, replay-descriptor consistency checks, two retries for transient content reads, and per-method task degradation), and adds the `taskId`, `userTurnCount` and `includeAvatars` tool surface. The Cherry Studio compatibility range now spans 2.1.4–2.2.12; the DSH floor is unchanged.

- #470 align with Cherry Studio 2.2.12: protocol pins 0.14.1 / 0.3.2; token refresh converts the desktop clock from `connection.ping` `serverTime` with a 30 s floor, and `TOKEN_EXPIRED` triggers a single-flight background refresh; replay descriptors are checked against `fromCursor`, `highWatermark` and the requested cursor before `activate`; `agent.content.read` retries `RATE_LIMITED`/`TOKEN_EXPIRED`/`RESOURCE_EXHAUSTED` twice (50 ms, 150 ms; `retryAfterMs` wins, capped at 5 s); a `-32601` on `agent.tasks.*` latches only the missing method; `cherry_sessions` accepts `taskId`, `cherry_read` returns the first-page `userTurnCount`, and `cherry_agents` fetches light avatars through `includeAvatars`.

## v0.7.2 (2026-12-27)

**中文**

0.7.2 适配 DSH 0.4.0-rc.1：版本范围覆盖 0.3.0-rc.1 与 0.4.0-rc.1 两条线；工作区改用 0.4 的 main directory，subagent 激活规格展平并处理 0.4 的 agent 事件负载，移除 0.2.x 的 `when`/`resolve` 接缝。Cherry Studio 桌面端兼容范围不变。真实 0.4.0-rc.1 宿主已实机验证插件加载、工作区列表、scope 保存与按 Agent 的工具集合；`cherry_subagent` 的端到端委派仍未验证（没有已配对的 Cherry Studio 桌面）。

- #467 适配 DSH 0.4.0-rc.1：16 个 `cherry_*` 工具与 `cherry_subagent` 改走同一个 `ctx.tools.include` registry；工作区读取 `environments.mainDirectory(defaultEnvironmentId)`；`SubagentActivationSpec` 展平，处理 `agent/created` 与 `agent-preset/selected` 的真实负载；移除 0.2.x 的 `when`/`resolve` 接缝，`engines.dsh` 改为 `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`。

**English**

0.7.2 adapts the plugin to DSH 0.4.0-rc.1: the engine range covers both 0.3.0-rc.1 and 0.4.0-rc.1; workspaces resolve through 0.4's main directory, the subagent activation spec is flat and the 0.4 agent event payloads are handled, and the 0.2.x `when`/`resolve` seam is removed. The Cherry Studio desktop compatibility range is unchanged. A real 0.4.0-rc.1 host has been exercised for plugin loading, the workspace list, scope saves and per-Agent tool sets; end-to-end `cherry_subagent` delegation remains unverified (no paired Cherry Studio desktop).

- #467 adapt to DSH 0.4.0-rc.1: the sixteen `cherry_*` tools and `cherry_subagent` use one `ctx.tools.include` registry; workspaces read `environments.mainDirectory(defaultEnvironmentId)`; `SubagentActivationSpec` is flat and the real `agent/created` / `agent-preset/selected` payloads are handled; the 0.2.x `when`/`resolve` seam is removed and `engines.dsh` becomes `>=0.3.0-rc.1 <0.4.0-0 || >=0.4.0-rc.1 <0.5.0-0`.

## v0.7.1 (2026-12-12)

**中文**

0.7.1 适配 DSH 0.3.0-rc.1：工具注册改用宿主新的 registry，设置页切到 React 19 工具链，并核对了 subagent/cwd 接缝；Cherry Studio 桌面端兼容范围不变。

- #460 适配 DSH 0.3.0 的工具注册表：16 个 `cherry_*` 工具与 scope 改走 `ctx.tools.include` 的 registry；`engines.dsh` 放宽到 `>=0.2.2-rc.1 <0.4.0-0`。
- #462 设置页改用 React 19 工具链；`lib/client.js` 字节不变（React 仍 external）。
- #464 核对 subagent/cwd 接缝：0.3.0 的 `SubagentActivationSpec` 仍带 `cwd`，移除的是宿主自己的 `dsh-tool-subagent` 参数。

**English**

0.7.1 adapts the plugin to DSH 0.3.0-rc.1: the tool registry uses the host's new registry, the settings page runs on the React 19 toolchain, and the subagent/cwd seam is verified. The Cherry Studio desktop compatibility range is unchanged.

- #460 adapt the tool registry to DSH 0.3.0: the sixteen `cherry_*` tools and the scope subsystem use `ctx.tools.include`'s registry; `engines.dsh` widens to `>=0.2.2-rc.1 <0.4.0-0`.
- #462 run the settings page on React 19; `lib/client.js` is byte-identical (React stays external).
- #464 verify the subagent/cwd seam: 0.3.0's `SubagentActivationSpec` still carries `cwd`; the removal is the host's own `dsh-tool-subagent` parameter.

## v0.7.0 (2026-12-12)

**中文**

本版把 Cherry Relay 从「只接受 v4 配对码」推进到可拨号：直连全部失败后（或记录只有中继时）经中继建立连接，保存并在握手中学习 relay 端点，relay-only 记录也能编辑；中继以 401/403 拒绝后每个连接只探测一次，设置页在实时 `device-state` 帧上显示该状态。交互表单（桌面 2.2.8 起）支持 `submit`，并把表单、工具名与 `hasForm` 投影给模型。修复了中继拨号的直连预算、relay-only 编辑，以及 `close()` 后 late dial 仍会完成握手的问题。工具集合仍为 16 个；配置只新增可选的 relay 字段；协议 pin 仍为 0.13.0 / 0.3.0，兼容范围 2.1.4 – 2.2.8（中继需 2.2.7+，交互表单需 2.2.8）。

**变更**

- #442 中继拨号：直连全部失败后经 Cherry Relay 建链，保存并学习 relay 端点；relay-only 记录可直接拨号（新增 `@cherrystudio/relay-client@0.1.0`）。
- #443 中继裁决统一、直连阶段有界、relay 链路按 socket 监视。
- #444 直连预算只覆盖已准入的拨号；relay-only 记录可编辑地址。
- #446 交互表单：`cherry_respond` 支持 `submit`，`cherry_interactions` 投影 `form` / `toolName` / `hasForm`（2.2.8 起）。
- #447 被 401/403 拒绝的中继每个连接只探测一次，不再每次重连都重试。
- #449 设置页在实时 `device-state` 帧上显示中继被拒状态。
- #451 PATCH 的 `device-state` 帧同样携带该状态。
- #453 E2E 清单写明清除中继提示所需的设置页操作。
- #456 E2E 清单删除 relay 行中不成立的「直连仍可用」。
- #457 `close()` 中止在途拨号：不再在关闭后完成握手/认证。

**English**

This release takes Cherry Relay from "accepts a v4 invitation" to a working path: when every direct candidate fails (or the record has only a relay), the plugin connects through the relay, stores and learns the relay endpoint on each handshake, and a relay-only record can be edited; a relay refused with 401/403 is probed once per connection, and the settings page shows that state on live `device-state` frames. Interaction forms (desktop 2.2.8+) support `submit` and project the form, tool name and `hasForm` to the model. It fixes the relay dial's direct-phase budget, relay-only editing, and a late dial completing its handshake after `close()`. The tool set remains 16; configuration only gains the optional relay field; the protocol pins stay 0.13.0 / 0.3.0 and the verified range is 2.1.4 – 2.2.8 (relay needs 2.2.7+, forms need 2.2.8).

**变更 / Changes**

- #442 Relay dialing: when every direct candidate fails, connect through Cherry Relay; store and learn the relay endpoint; a relay-only record dials directly (adds `@cherrystudio/relay-client@0.1.0`).
- #443 One relay verdict for both faces, a bounded direct phase, and a relay link watched like a socket.
- #444 The direct budget covers only admitted dials; a relay-only record can edit its addresses.
- #446 Interaction forms: `cherry_respond` supports `submit`; `cherry_interactions` projects `form` / `toolName` / `hasForm` (2.2.8+).
- #447 A relay refused with 401/403 is probed once per connection, not on every reconnect.
- #449 The settings page shows the relay refusal on live `device-state` frames.
- #451 The PATCH `device-state` frame carries the same state.
- #453 The E2E checklist names the settings action that clears the relay hint.
- #456 The E2E checklist drops the impossible "direct still works" claim from the relay row.
- #457 `close()` aborts the in-flight dial: no handshake/authenticate completes after close.

## v0.6.0 (2026-12-11)

**中文**

本版让插件接受 2.2.7 起桌面端可能使用的中继（Cherry Relay）`v4` 配对码。此前协议包是 `v2|v3` 联合类型，这类配对码在解析阶段即被拒绝，启用中继的桌面完全无法配对；现在它被正常解析，带直连地址时照常配对。只带中继地址的邀请码会得到 `relay-only` 这一明确裁决，并提示在桌面端打开局域网/VPN 后重新生成；设置页据此结束本次配对并显示该提示，不再等到 180 秒超时。中继拨号本身仍未实现，交互表单未参与，工具集合与配置形状未变。

**变更**

- #440 接受 `v4` 配对码并新增 `relay-only` 终态；协议包升级到 `0.13.0` / `0.3.0`（线路版本仍为 `[1]`）；设置页补齐该终态的两种语言文案与用例。

**English**

This release lets the plugin accept the relay (Cherry Relay) `v4` invitation a desktop from 2.2.7 onwards may publish. The pinned protocol package was a `v2|v3` union, so such an invitation was refused at parse time and a relay-enabled desktop could not pair at all; it now parses, and one carrying a direct endpoint pairs as before. An invitation that names only a relay answers the explicit `relay-only` verdict and points the operator at LAN/VPN access on the desktop; the settings page settles the run on that verdict instead of waiting out the 180-second deadline. Relay dialing itself is not implemented, interaction forms are untouched, and the tool set and configuration shape are unchanged.

**变更 / Changes**

- #440 Accepts the `v4` invitation and adds the `relay-only` verdict; protocol packages move to `0.13.0` / `0.3.0` (the wire version stays `[1]`); the settings page gains the verdict's copy in both languages plus its case.

## v0.5.1 (2026-12-01)

**中文**

本版只修设置页模型选择器的一处文案，插件行为未变。读不到模型列表时，选择器此前复用「目标」那一套措辞，
显示「取不到可选目标（code），可以继续手工填写」：名词是目标的，而「手工填写」在模型这里是空的——该控件
是下拉，没有手填入口；且最常见的失败码（已存 agent 被删或改名后的 `peer-refused`）正落在这句上。现在选择器
按码给模型自己的句子，三种常见码各说各的原因与可行做法，其余码只承诺「可先用桌面默认委派」。工具、配置
形状、协议 pin（`0.10.0` / `0.2.5`）与兼容范围（2.1.4 – 2.2.5）均未变，服务端无改动。

**变更**

- #433 模型选择器改用按码的模型文案，不再复用目标的「可以继续手工填写」；补两个用例，并把 0.5.0 装机真机结果与这处缺陷记入 e2e 清单。

**English**

This release changes one sentence on the settings page's model picker; plugin behaviour is unchanged.
When the model list cannot be read, the picker reused the targets wording — "could not read the
targets ({code}); you can still type them by hand" — whose noun is the targets' and whose remedy is
empty here: the control is a `<select>` with no free-text arm. The most common failure code (a stored
`agentId` that was renamed or deleted answers `peer-refused`) lands on exactly that sentence. The
picker now answers by code in its own words: the three common codes name their cause and a remedy the
page can offer, and every other code promises only the desktop default. Tools, configuration shape,
the protocol pins (`0.10.0` / `0.2.5`) and the verified range (2.1.4 – 2.2.5) are unchanged, and no
server code moved.

**Changes**

- #433 gives the model picker code-based model wording instead of the targets' "type them by hand" sentence, adds two cases, and records the installed-0.5.0 real-machine results (including this defect) in the e2e checklist.

## v0.5.0 (2026-12-01)

**中文**

本版新增「新建会话可选模型」与「实验性子智能体的委派默认模型」两项能力，其余行为不变。前者跟随
桌面端 2.2.5 的协议增量：新增 `cherry_models` 列出可选模型，`cherry_create` 可显式指定
`modelId`/`providerId` 建会话；协议包由此钉到 `0.10.0`（transport 仍是 `0.2.5`）。没有广告该 hello 能力位的
桌面（2.2.3 及以下）不会被发送 `model` 键，工具回 `model-selection-unsupported`、委派跳过所选模型
并沿用桌面默认，因此老桌面上的既有用法不变。工具族由 15 个变为 16 个（另有第 17 个、默认关闭的
`cherry_subagent`），委派与其余工具的参数形状除上述新增项外未变。桌面端兼容范围仍为 **2.1.4 – 2.2.5**。

**变更**

- #417 记录 2.2.5 桌面的增量协议（`0.10.0` / `0.2.8`），e2e 清单补上 0.4.4 的真机一节。
- #420 写明 `engines.dsh` 的预发布语义也会放行 `0.2.3-alpha.*`（未实测），并在两份 README 同步。
- #423 新增 `cherry_models` 与 `cherry_create` 的 `modelId`/`providerId`，hello 能力位与诊断字段随之上行，协议 pin 由 `0.8.0` 升到 `0.10.0`。
- #424 把模型能力的两处拒绝收成同一条首句并修正文档里的工具计数。
- #425 补测拒绝路径的尾句、能力位门序与 `MODEL_UNAVAILABLE` 的窄匹配。
- #427 实验性子智能体可配默认模型：`subagent.json` 的 `defaultModel`、`GET /subagent/models` 与设置页选择器；不支持的桌面跳过并记一条 warn。
- #428 给每个用例一个空闲编号、每个 docblock 归位，并让 `defaultModel: {}` 也报 `model-pair-incomplete`。
- #429 选择器在拿不到列表时说清楚：失败按错误码出文案，只有真的读到列表才说「不在这个列表里」。
- #430 e2e 记录 #426 的真机结论，其中以不存在的模型对被拒（`MODEL_UNAVAILABLE`）作为桌面确实校验该键的证据。

**English**

This release adds two capabilities — a per-session model for new sessions, and a
configurable default model for the experimental subagent — and changes nothing
else. The first follows the desktop's 2.2.5 protocol increment: `cherry_models`
lists the models a new session may name, and `cherry_create` accepts
`modelId`/`providerId`; the protocol package is therefore pinned at `0.10.0`
(transport stays `0.2.5`). A desktop without the capability (2.2.3 and older)
never receives a `model` key: the tool answers `model-selection-unsupported`, a
delegation skips the chosen model and uses the desktop's own, so existing use on
older desktops is unchanged. The tool family grows from 15 to 16 (plus the
off-by-default 17th, `cherry_subagent`); apart from the additions above, the
delegation's and the other tools' parameter shapes are unchanged. The verified
desktop range remains **2.1.4 – 2.2.5**.

**Changes**

- #417 records the 2.2.5 desktop's additive protocol (`0.10.0` / `0.2.8`) and adds the 0.4.4 real-machine section to the e2e checklist.
- #420 states that `engines.dsh`'s prerelease semantics also admit `0.2.3-alpha.*` (unexercised), in both READMEs.
- #423 adds `cherry_models` and `modelId`/`providerId` on `cherry_create`, carries the hello bit and a diagnostics field, and moves the protocol pin from `0.8.0` to `0.10.0`.
- #424 gives the model capability's two refusals one shared lead and corrects the tool counts in the docs.
- #425 pins the refusals' remedy tails, the capability gate's order and the narrow `MODEL_UNAVAILABLE` match.
- #427 lets a delegation carry a configured default model: `defaultModel` in `subagent.json`, `GET /subagent/models`, and a settings-page picker; a desktop that cannot choose one skips it and logs one warning.
- #428 gives each case a free number, restores each docblock to its declaration, and makes `defaultModel: {}` report `model-pair-incomplete` too.
- #429 makes the picker honest when it cannot read a list: a failure answers by error code, and "not in this list" is said only after a list arrives.
- #430 records #426's real-machine results, using a nonexistent model pair's refusal (`MODEL_UNAVAILABLE`) as the proof that the desktop validates the key.

## v0.4.4 (2026-11-27)

**中文**

本版只改发布流水线与其文档，插件行为未变。较 0.4.3，发布链补上了三处此前只靠静态断言的门：
`releases/latest` 必须指向本次版本（否则 catalog URL 会从上一个版本的 asset 拿到 200）、脏树检查
改比 `HEAD`（原先比索引，脚本 `git add` 过的改动会同时躲过它和未跟踪检查）、`gh release create` 加上
`--verify-tag`（tag 缺失时 `gh` 会从默认分支新建一个）；另加未跟踪文件拒绝、draft 预检只把
「not found」当作「还没有 release」、保留 `npm pack` 的 stderr。同时修正 0.4.3 发布说明里关于 lockfile
的错误句子，以及仓库中与事实不符的几处说法（重复发布是被拒绝的、不是可覆盖的冲突；未列出的
`permissions` scope 是 `none` 而非只读）。配置形状、工具族（15 个，另有默认关闭的 `cherry_subagent`）与协议 pin
（`0.8.0` / `0.2.5`）均未变，桌面端兼容范围仍是 **2.1.4 – 2.2.2**；除版本号与两份 README 的安装 pin
外，发布产物与 0.4.3 相同。这些门在上一次 tag 运行之后合并，本版起随每一次发布执行。

**变更**

- #412 修正 0.4.3 发布说明中的 lockfile 说法与被撤回的「字节不可复现」，`publish.yml` 明确为 staged 应急路径，应急流程补上手工创建 Release 一步。
- #413 发布尾段加固：`gh release create --verify-tag`、tag-on-main 比 checkout 的提交、脏树检查拒绝未跟踪文件，`npm pack` 的 stderr 保留到 `pack.log`。
- #414 第二次通读：`releases/latest` 必须指向本版本后才相信 catalog URL，脏树检查改比 `HEAD`，draft 预检只认 not found，并修正四处与实测不符的说法。
- #415 AGENTS 的快车道计数改为 45 文件 / 796 测试。

**English**

This release changes only the release pipeline and its documentation; plugin behaviour is unchanged.
Since 0.4.3 the chain closes three gates that until now existed only as static assertions:
`releases/latest` must name this version (otherwise the catalog URL answers 200 from the previous
version's asset), the clean-tree check compares with `HEAD` instead of the index (a file a script
`git add`s used to pass both it and the untracked check), and `gh release create` runs with
`--verify-tag` (`gh` otherwise creates a missing tag from the default branch); it also refuses
untracked files, reads "not found" as the only "no release yet" answer, and keeps `npm pack`'s
stderr. It also corrects the lockfile sentence in 0.4.3's notes and the claims in this repository that
did not match the tooling (a republish is refused, not a conflict that can be ignored; unlisted
`permissions` scopes are `none`, not read-only). The configuration shape, the tool family (15 names, plus the off-by-default
`cherry_subagent`) and the protocol pins (`0.8.0` / `0.2.5`) are unchanged; the verified desktop range
remains **2.1.4 – 2.2.2**. Apart from the version number and the two README install pins, the published
artifact is identical to 0.4.3. These gates were merged after the last tag run; every release from this
version on runs them.

**Changes**

- #412 Correct the lockfile claim in 0.4.3's notes and the retracted "bytes are not reproducible" story, mark `publish.yml` as the staged fallback, and document the manual Release creation in the recovery path.
- #413 Harden the release tail: `gh release create --verify-tag`, tag-on-main against the checked-out commit, untracked files refused by the clean-tree check, and `npm pack`'s stderr kept in `pack.log`.
- #414 Second read-through: assert `releases/latest` names this version before trusting the catalog URL, compare the clean tree with `HEAD`, read only "not found" as "no release yet", and correct four claims that did not match the run.
- #415 AGENTS fast-lane count is 45 files / 796 tests.

## v0.4.3 (2026-11-27)

**中文**

本版只改发布流水线与文档，插件行为未变。发版从「两段手工 dispatch + 网页 2FA 批准」改为推送
`v*` tag 自动完成；「已发布内容 == tag 树」的证明从比较 registry 自己的 `dist.shasum` 换成解包两
份 tarball 后 `diff -r`，并补齐只认 E404、tag 必须在 `main`、`--prefer-online`、全局并发、草稿
Release 拒绝与整树 diff 等门。配置形状、工具族（15 个，另有默认关闭的 `cherry_subagent`）与协议
pin（`0.8.0` / `0.2.5`）均未变，桌面端兼容范围仍是 **2.1.4 – 2.2.2**；除版本号与两份 README 的
安装 pin 外，发布产物与 0.4.2 相同。本版同时是 tag 驱动发布链的第一次实测。

**变更**

- #407 发版改为 tag 驱动：推送 `v*` 后跑门、`npm publish`、建 GitHub Release、挂 tarball、断言 catalog URL 返回 200；`publish.yml` 保留为 staged 应急路径。
- #409 发布内容改以「解包后内容比对」证明是 tag 树，并补上 E404-only、tag-on-main、`--prefer-online`、全局并发、草稿 Release 拒绝与整树 diff。

**English**

This release changes only the release pipeline and the documentation; plugin behaviour is unchanged.
Publishing moves from two manual dispatches with a web 2FA approval to a single `v*` tag push, and the
proof that the published content is the tag's tree moves from comparing the registry's own `dist.shasum`
to unpacking both tarballs and diffing their contents; it also adds the E404-only rule, the tag-on-main
gate, `--prefer-online`, global concurrency, the draft refusal and the whole-tree diff. The configuration
shape, the tool family (15 names, plus the off-by-default `cherry_subagent`) and the protocol pins
(`0.8.0` / `0.2.5`) are unchanged; the verified desktop range remains **2.1.4 – 2.2.2**. Apart from the
version number and the two README install pins, the published artifact is identical to 0.4.2. This
release is also the first real exercise of the tag-driven path.

**Changes**

- #407 Publish from a pushed `v*` tag: gate, `npm publish`, GitHub Release, tarball asset, catalog URL asserted at 200; `publish.yml` stays as the staged fallback.
- #409 Prove the published content against the tag tree by unpacking and diffing, and add the E404-only rule, the tag-on-main gate, `--prefer-online`, global concurrency, the draft refusal and the whole-tree diff.

## v0.4.2 (2026-11-18)

**中文**

本版把 `cherry_read` 的图片路径修到自洽：对端把附件标成 `application/octet-stream` 时，改按文件头
的前几个字节识别 PNG/JPEG/GIF/WebP/BMP，不再只信标签；探测读取有独立预算（每个图片槽位 4 次），
图片预算只计真正存入附件库的图片，所以一串无标签文本不会饿死后面的图片，存储拒绝也不会白占槽位。
另有两处文档：发布字节核对先比对 tarball 条目清单，以及 0.4.1 计划任务面的真机走查记录。配置形状、
工具族（15 个，另有默认关闭的 `cherry_subagent`）与协议 pin（`0.8.0` / `0.2.5`）均未变，桌面端兼容
范围仍是 **2.1.4 – 2.2.2**。按本文件开头规则，按字节识别图片属于新增能力，本应进 minor 位；版本号
定为 0.4.2 是维护者的选择，此处如实记录，而不是让版本号暗示这是一次纯修补。

**新增与改进**

- #398 对端未给出图片类型时，按文件头字节识别 PNG/JPEG/GIF/WebP/BMP；已知前缀会覆盖保存时写错的标签。

**修复**

- #400 给图片嗅探加上每次调用的探测预算，校验探测分片回显的请求，预算耗尽时标 `cap` 而不是静默丢弃。
- #402 探测预算改计「找到的图片」而非「发起的探测」，一串无标签文本不再饿死后面的图片。
- #404 探测次数按每个图片槽位 4 次封顶，图片预算只在附件库真正收下字节后扣减；被存储拒绝的图片不再白占槽位。

**文档**

- #393 发布字节与 registry 不一致时，先比对两份 tarball 的条目清单再怀疑内容。
- #395 记录 0.4.1 计划任务面的真机走查结果。

**English**

This release makes `cherry_read`'s image path self-consistent: when the peer labels an attachment
`application/octet-stream`, the plugin now identifies PNG/JPEG/GIF/WebP/BMP by the leading bytes
instead of the label alone; probe reads have their own budget (four per image slot), and the picture
budget is charged only when the attachment store commits the bytes, so a run of unlabelled text cannot
starve a later picture and a refused image cannot spend a slot. Two documentation changes: compare
tarball entry listings before doubting a published shasum, and record the 0.4.1 real-desktop walk of the
scheduled-task face. The configuration shape, the tool family (15 names, plus the off-by-default
`cherry_subagent`) and the protocol pins (`0.8.0` / `0.2.5`) are unchanged; the verified desktop range
remains **2.1.4 – 2.2.2**. By the rule at the top of this file, identifying images by their bytes is a
new capability and would belong in the minor digit; the version is 0.4.2 by the maintainer's choice,
recorded here rather than left for the version number to imply this was a pure fix.

**Added and improved**

- #398 Identify PNG/JPEG/GIF/WebP/BMP by their leading bytes when the peer gives no image type; a known prefix overrides a mislabelled type at save time.

**Fixes**

- #400 Give the image sniff a per-call probe budget, assert that a probe slice echoes its request, and mark a part `cap` when the budget is spent instead of dropping it silently.
- #402 Make the probe budget count pictures FOUND rather than probes issued, so a run of unlabelled text cannot starve a later picture.
- #404 Cap probes at four per image slot and charge the picture budget only when the store commits the bytes; an image the store refused no longer spends a slot.

**Documentation**

- #393 Compare two tarballs' entry listings before doubting the content when published bytes differ from the registry.
- #395 Record the 0.4.1 real-desktop walk of the scheduled-task face.

## v0.4.1 (2026-11-14)

**中文**

本版新增一个可选工具面并把它修到可信：`cherry_tasks` 读取桌面端的计划任务（列表、详情、运行历史、
单次运行），协议 pin 因此从 `0.7.0` 升到 `0.8.0`（transport 保持 `0.2.5`，0.2.6 只改许可证头）。
这个面没有能力位，所以支持与否靠探测并按连接锁存：桌面端从 2.2.1 起注册这五个方法，更老的端会以
JSON-RPC `-32601` 回答，锁存在链路断开时重置。其余改动是仓库卫生：`npm pack` 与发布字节一致、
记录 0.4.0 的真机走查与 2.2.2 的上游事实、把「工具数量」这类陈旧说法变成一条会变红的测试。
配置形状未变，工具面从 14 个增到 15 个（另有默认关闭的 `cherry_subagent`，注册表共 16 个名字）。
按本文件开头的规则，新增能力本应进 minor 位；版本号定为 0.4.1 是维护者的选择，此处如实记录这一
差异，而不是让版本号暗示这是一次纯修补。

**新增与改进**

- #379 记录 0.4.0 的真机走查结果与 Cherry Studio 2.2.2 的上游事实（`agent.tasks.*` 自 2.2.1 起已被服务）。
- #380 `repository.url` 改用 npm 的归一化形式，`npm pack` 的字节与发布出去的字节一致。
- #382 `cherry_tasks`：可选、按连接探测并锁存的计划任务面，协议 pin 提到 0.8.0。
- #384 任务面的「不支持」判定在真实老桌面（`-32601`）上生效，锁存随链路断开重置。
- #386 删掉与代码相反的锁存说明，补回 `NOT_FOUND` 分支的正向测试。
- #388 带 cursor 的拒绝规则与 `-32601` 规则分开陈述，假对端的默认分支被钉住。
- #390 工具数量的陈旧说法（英文数量词、位次词、中文数字总量）变成一条会变红的测试。

**English**

This release adds one optional tool face and makes it trustworthy: `cherry_tasks` reads the desktop's
scheduled tasks (list, detail, run history, single run), which moves the protocol pin from `0.7.0` to
`0.8.0` (the transport stays at `0.2.5`; 0.2.6 changes only its licence header). The face has no
capability bit, so support is probed and latched per connection: the desktop registers the five methods
from 2.2.1 onward, an older one answers JSON-RPC `-32601`, and the latch resets when the link drops. The
rest is repository hygiene: `npm pack` now matches the published bytes, the 0.4.0 real-desktop walk and
the 2.2.2 upstream facts are recorded, and a stale statement about the tool count is a test that turns
red. The configuration shape is unchanged; the tool family moves from 14 to 15 names (plus the
off-by-default `cherry_subagent`, so the registry holds 16). By the rule at the top of this file a new
capability belongs in the minor digit; the version is 0.4.1 by the maintainer's choice, recorded here
rather than left for the version number to imply this was a pure fix.

**Added and improved**

- #379 Record the 0.4.0 real-desktop walk and the Cherry Studio 2.2.2 upstream facts (`agent.tasks.*` has been served since 2.2.1).
- #380 Hold `repository.url` in npm's normalised form, so `npm pack` produces the bytes that get published.
- #382 `cherry_tasks`: an optional, probed, per-connection-latched face for scheduled tasks; protocol pin to 0.8.0.
- #384 The task face's "unsupported" verdict now works against a real old desktop (`-32601`), and the latch resets when the link drops.
- #386 Remove the latch comment that contradicted the code, and restore a positive test for the `NOT_FOUND` arm.
- #388 State the cursor rule and the `-32601` rule separately, and pin the fake peer's default arm.
- #390 Turn a stale tool count (English number words, ordinals, Chinese digit totals) into a test that turns red.

## v0.4.0 (2026-11-14)

**中文**

本版把三条路径收成可用形状：工具可见性交给宿主的 step-time `when`（删掉旧的 restrict 路径，宿主门槛提到
`dsh >= 0.2.2-rc.1`）；上传在链路中断后从已提交偏移续传，失败回执统一带 peer 原码；内容读取按分片校验
回显、按有界窗口并发，同一内容在途时只走一次且解码发生在闸门内，重放订阅在被应用的光标上激活。工具数量
仍是 15，配置形状未变，协议 pin 仍是 `0.7.0` / `0.2.5`，桌面端兼容范围仍是 **2.1.4 – 2.1.10**。唯一的
兼容性变化是宿主门槛从 `>=0.2.0-rc.2` 提到 `>=0.2.2-rc.1`：低于它的宿主不再加载本插件。证据边界如实
说明：新路径的覆盖来自环回对端与假宿主，`docs/e2e-checklist.md` 里 §D 的重连判别点、§F 的两种宿主模式、
§H 的上传续传与附件真机勾选都保持未勾，需要在真桌面补走。

**新增与改进**

- #331 上传在链路中断后从 `agent.uploads.resume` 的已提交偏移续传，不再从零重传。
- #332 同一内容的读取改走有界并发窗口，按分片顺序拼接，窗口取对端 `inFlightRequests` 的一半（上限 8）。
- #337 上传链路丢失有独立原因（`LINK_LOST`），不再与 peer 的业务失败混在一个 `upload-failed` 里。
- #344 工具可见性改为宿主 step-time 的 `when`：每次装配求值一次，切换工作区后下一步生效。
- #366 同一 ref 的并发读取共享一次在途遍历，同一会话的并发订阅只建一条；解码在内容闸门内完成。

**修复**

- #330 每个内容分片都校验回显的 `offset`/`contentId`/`revision`，错位不再静默拼接。
- #335 关闭 #327–#329 评审提出的分片窗口、续传与回显问题。
- #340 本地上传失败不再冒用 peer 的 `reason`，避免把本地错误说成对端原因。
- #348 卸载时作废判断代际，避免卸载后仍写出可见结论。
- #352 丢弃与新一轮竞争的重建结果，并给每次挂载一个身份，旧挂载的回调不再生效。
- #358 工作区列表读取失败时清空派生的判断与路径表，改为 fail-closed。
- #362 恢复 #356 重构带走的契约：JSDoc 归位、`discarded` 语义、共享规则只留一处。
- #368 把解码收回内容闸门的槽内，并让加入者只在游标兼容时才共享在途遍历。
- #370 重放订阅在 `agent.subscriptions.activate` 上以**被应用**的游标激活，并在该游标处安装窗口起点。

**重构与测试**

- #346 删除旧的 restrict 路径（约 4,900 行），只保留 step-time `when` 一种宿主模式。
- #350、#354、#359、#373 补齐并加强范围层与订阅层的用例：卸载后的可见性、竞态轮次、挂载身份、失败列表的 fail-closed、重放窗口起点与非回退式拒绝。
- #360 范围层每个概念一种形状、每条规则一个出处。
- #364 记录 Cherry Studio App 0.5.5 的 pin 变动与「我方线路未变」的核对结果。

**文档**

- #324、#325 真机清单补记工具开关与 0.3.2 附件走查。
- #326 合并后同时在两个远端删除分支。
- #338、#342 更正评审发现的失实表述：本地上传失败不带原因。
- #371 重连步骤增加判别点：断连期间跑完的那一轮必须答出真实终态。

**English**

This release settles three paths into usable shape: tool visibility is decided by the host's
step-time `when` (the old restrict path is deleted and the host floor moves to
`dsh >= 0.2.2-rc.1`); an upload resumes from its committed offset after the link drops, and a
failed upload carries the peer's own reason; content reads verify every slice's echo, walk through
a bounded window, share one in-flight walk per content with the decode inside the gate, and a
replay subscription is activated at the applied cursor. The tool count stays at 15, the config
shape is unchanged, the protocol pins remain `0.7.0` / `0.2.5`, and the verified desktop range is
still **2.1.4 – 2.1.10**. The one compatibility change is the host floor, from `>=0.2.0-rc.2` to
`>=0.2.2-rc.1`: a host below it no longer loads the plugin. Evidence boundary, stated plainly: the
new paths are covered by the loopback peer and a fake host, and the real-desktop boxes in
`docs/e2e-checklist.md` for the reconnect discriminator (§D), the two host modes (§F) and upload
resume (§H) stay unticked until walked on hardware.

**Added and improved**

- #331 An interrupted upload resumes from the committed offset of `agent.uploads.resume` instead of restarting at zero.
- #332 Reading one content walks its slices through a bounded concurrent window, concatenated in order, sized at half the peer's `inFlightRequests` (ceiling 8).
- #337 A lost upload link has its own reason (`LINK_LOST`) instead of sharing one `upload-failed` with peer-side failures.
- #344 Tool visibility uses the host's step-time `when`: evaluated once per assembly, taking effect on the next step after a workspace switch.
- #366 Concurrent reads of one ref share a single in-flight walk, one session gets one subscription, and the decode runs inside the content gate.

**Fixes**

- #330 Every content slice's echoed `offset`/`contentId`/`revision` is checked, so a misaligned slice can no longer be concatenated silently.
- #335 Closes the slice-window, resume and echo findings from the #327–#329 review.
- #340 A local upload failure no longer borrows the peer's `reason`.
- #348 Unmounting voids the judgement generation, so a torn-down mount cannot publish a visible verdict.
- #352 A rebuild that lost the race is discarded and each mount gets an identity, so a stale callback cannot act on the live one.
- #358 A failed workspace-list read clears the derived judgements and path map: fail-closed.
- #362 Restores the contracts the #356 refactor left behind: JSDoc back on its method, `discarded` semantics, one home per shared rule.
- #368 Puts the decode back inside the gate's slot and lets a joiner share an in-flight walk only when its cursor is compatible.
- #370 A replay subscription is activated at the **applied** cursor and installs that cursor as its window start.

**Refactors and tests**

- #346 Deletes the legacy restrict path (~4,900 lines), leaving step-time `when` as the only host mode.
- #350, #354, #359, #373 Strengthen the scope and subscription cases: visibility after unmount, racing rounds, mount identity, fail-closed on a failed list read, the replay window start and the non-fallback refusal.
- #360 One shape per concept and one home per rule in the scope layer.
- #364 Records the Cherry Studio App 0.5.5 pin bump and the check that our wire did not move.

**Docs**

- #324, #325 Real-desktop notes for the tool switch and the 0.3.2 attachment walk.
- #326 Delete the branch on both remotes after a merge.
- #338, #342 Correct claims the reviews found false: a local upload failure carries no reason.
- #371 The reconnect step gains a discriminator: a run that finished while disconnected must answer its real terminal.

## v0.3.2 (2026-11-11)

**中文**

本版把附件在两个方向上打通：`cherry_send` 可以先把本地文件上传到已配对的桌面再随消息发送，
`cherry_read` 可以把会话里**由桌面端上传**的图片取回、校验后以 image block 交给模型。两条路径
都走协议既有的上传面（1 MiB 分块、窗口 2、`complete` 时校验 sha256），没有新增工具，也没有改动
配置形状。边界如实说明：桌面端**本地粘贴、未经上传**的附件在协议上只有元数据、取不到字节，这一侧
仍然只回 `name`/`mediaType`/`byteLength`；上传要求桌面端 **2.1.5+**（`agentUploadsVersion`），更早的
桌面返回 `unsupported`，而兼容范围本身仍是 **2.1.4 – 2.1.10**，协议包未动，工具数量仍是 15。证据
边界：这两条能力目前只有环回对端的覆盖，`docs/e2e-checklist.md` 里对应的真机勾选框保持未勾。

关于版本号：附件收发严格说属于新增能力，按本文件约定的「minor 承载新能力」应当发 0.4.0；
本次按维护者决定发补丁号。协议面没有变化，工具数量与配置形状也没有变化。

**新增**

- #308 `cherry_read` 新增 `includeImages`：把桌面端上传的图片取字节、校验 sha256 后存入宿主附件库，并在快照旁以 image block 返回；调用路由的模型须声明 image 输入，单次最多 4 张 / 8 MiB，超出的 part 保留元数据并标 `imagesOmitted: "cap"`。
- #314 `cherry_send` 新增 `attachments`：按 1 MiB 分块、窗口 2 上传本地文件（≤8 个、单文件 ≤1 GiB、单消息 ≤2 GiB），带附件时 `text` 可为空。
- #316 同一 `commandId` 的附件发送重试复用已暂存的 uploadIds 并重放原回执，不再重新上传；换新 id 才重新上传。

**修复**

- #320 被拒回执的附件重放不再回显首次发送已取消的 uploadIds。

**文档与测试**

- #315 用例钉住 `REVISION_EXPIRED` 重试时按调用重置读图预算。
- #317 上传失败统一为 `upload-failed` 加 peer 原码 `reason`，四个 code 各有用例（`CHECKSUM_MISMATCH` 经 `agent.uploads.get` 上报）。
- #322 用例钉住命令记忆淘汰后的附件重放：重新上传，由 peer 判定幂等冲突。

**English**

This release connects attachments in both directions: `cherry_send` can upload a local file to a
paired desktop before sending the message, and `cherry_read` can fetch an image **the desktop
uploaded**, verify it and hand it to the model as an image block. Both paths use the protocol's
existing upload surface (1 MiB chunks, window 2, sha256 checked at `complete`); no tool was added
and the config shape is unchanged. The boundaries, stated plainly: an attachment the desktop
pasted locally and never uploaded carries metadata only in the protocol, so its bytes stay
unreachable and that side still returns `name`/`mediaType`/`byteLength` alone; uploading requires
desktop **2.1.5+** (`agentUploadsVersion`), where older desktops answer `unsupported`, while the
supported range itself is still **2.1.4 – 2.1.10**, no protocol package moved, and there are still
15 tools. Evidence boundary: both capabilities are covered by the loopback peer only, and the
corresponding real-desktop boxes in `docs/e2e-checklist.md` remain unticked.

On the version number: attachments are strictly new capability, and this file's own convention
would make that a 0.4.0 minor; it ships as a patch by the maintainer's decision. The protocol
surface, the tool count and the config shape are unchanged.

**Added**

- #308 `cherry_read` gains `includeImages`: a desktop-uploaded image is fetched, its sha256 verified, saved to the host attachment store, and returned as an image block beside the snapshot; the calling route must declare image input, at most 4 images / 8 MiB per call, and a part over the cap keeps its metadata and is marked `imagesOmitted: "cap"`.
- #314 `cherry_send` gains `attachments`: local files are uploaded in 1 MiB chunks with window 2 (up to 8 files, 1 GiB each, 2 GiB per message), and `text` may be blank when attachments are present.
- #316 a retry of an attachment send under the same `commandId` reuses the staged uploadIds and replays the original receipt instead of uploading again; a new id uploads again.

**Fixed**

- #320 a replay of a rejected receipt no longer echoes the uploadIds the first send cancelled.

**Docs and tests**

- #315 a case pins that a `REVISION_EXPIRED` retry resets the image budget per call.
- #317 upload failures answer one `upload-failed` verdict with the peer's code in `reason`, with a case per code (`CHECKSUM_MISMATCH` arrives through `agent.uploads.get`).
- #322 a case pins attachment replay after command-memory eviction: the file is uploaded again and the peer decides the idempotency conflict.

## v0.3.1 (2026-11-09)

**中文**

本版把 0.3.0 留下的两处缺口补上：`routes` 可以在设置页**按行编辑**（每条 = 目录前缀 + 可空的
设备与工作区），`cwdMode` 只接受 `isolated`——写 `shared` 会被拒绝并说明原因，而在此之前它能
通过校验、保存成功，却没有任何代码读它。同批把 0.3.0 的真机走查记录补进
`docs/e2e-checklist.md`：§H-3 补齐通过（桌面端真的新建了会话、标题取自任务、子侧看不到父对话），
§H-5 部分通过（子拒绝作为一次正常完成回来），§H-4（失败分类）仍只有环回证据，勾选框保持未勾。
桌面端兼容范围不变（**2.1.4 – 2.1.10**），协议版本未动，工具数量仍是 15，配置形状未变。

关于版本号：`routes` 编辑严格说属于新增能力，按本文件约定的「minor 承载新能力」更该发 0.4.0。
并入补丁号的理由是它只补完 0.3.0 已声明的能力——`routes` 的解析、校验与保存从 0.3.0 起就存在，
缺的只是界面入口，协议与配置形状都没有变化。

**新增**

- #302 设置页的 `routes` 改为按行编辑：增删行、三个字段可填，留空的设备或工作区沿用上面的目标。

**修复**

- #300 `cwdMode: shared` 改为拒绝并给出原因；它此前能通过校验并保存，但没有任何代码读取它。

**文档与测试**

- #304 补记 0.3.0 的真机走查：§H-3 通过、§H-5 部分通过、§H-4 仍未走查。

**English**

This release closes the two gaps 0.3.0 left open. `routes` is now **edited row by row**
on the settings page — each row is a directory prefix plus an optional device and
workspace — and `cwdMode` accepts only `isolated`: writing `shared` is refused with a
sentence saying why, where it previously validated, saved, and then did nothing because
no code read it. The same batch records the 0.3.0 walk on the shipped package in
`docs/e2e-checklist.md`: §H-3 is now complete (a real desktop session was created, titled
from the task, with no view of the parent conversation), §H-5 is partial (a refusal comes
back as a normal completion), and §H-4 (failure classification) still has loopback
evidence only — its box stays unticked. The desktop range is unchanged
(**2.1.4 – 2.1.10**), no protocol version moved, there are still 15 tools, and the config
shape is unchanged.

On the version number: the `routes` editor is arguably a new capability, and this file's
own convention would make that a 0.4.0 minor. It ships as a patch because it only
completes a capability 0.3.0 already declared — `routes` has been parsed, validated and
saved since 0.3.0, and only the editing surface was missing; neither the protocol nor the
config shape changed.

**Added**

- #302 `routes` is edited row by row on the settings page: add and remove rows, fill the
  three fields, and a blank device or workspace falls back to the target above.

**Fixed**

- #300 `cwdMode: shared` is refused with a reason; it previously validated and saved while
  nothing read it.

**Docs and tests**

- #304 record the 0.3.0 walk on the shipped package: §H-3 passes, §H-5 partial, §H-4 still
  unwalked.

## v0.3.0 (2026-11-09)

**中文**

本版新增第十五个工具 `cherry_subagent`：DSH 会话把一个自包含任务交给已配对桌面上的
Cherry Studio agent，工具立即返回，子运行的终态与文本随后由运行时通知带回。实现方式参照
DSH 官方 `subagent` 的委派（与 Claude Code / Codex 的子智能体同一路数——任务交给子 agent、
结果以文本回到父侧），**执行端换成 Cherry Studio 桌面端上的 agent**。该能力**实验性、默认
关闭**，打开后需重启 DSH 生效；它跨了 DSH 与 Cherry Studio 两个本插件不控制的系统，接口
与行为都可能变。桌面端兼容范围不变（**2.1.4 – 2.1.10**），协议版本未动，没有工具改名、
没有新增必填参数，两处形状变化列在「变更」里。范围如实说明：发送路径与**一次委派**都在真机
上跑过（工具立即返回、子运行终态与文本带回、子侧看不到父对话）；失败分类、子拒绝、关掉开关
后消失三条仍只有环回证据，`docs/e2e-checklist.md` §H 的其余步骤尚未走查。

**新增**

- #235 转写 `ctx.subagents` 座席，立起 provider 骨架。
- #240 provider `start()` 走通全路径，并加上注册开关。
- #241 注册 `cherry_subagent` 的工具面。
- #242 设置页新增「实验性子智能体」区块，默认关闭。
- #243 README 一对与发布说明写明这是实验性功能。
- #264 新增 `GET /cherry-remote/api/subagent/targets`，供设置页取候选。
- #266 新增 `subagentTargets` 纯模块：候选状态到下拉选项的唯一规则。
- #267 面板的三个目标字段改为带名字的下拉。
- #268 对端没有系统工作区时，设置页当场说明并禁用该选项。
- #270 把「仿 DSH 官方 subagent」的定位写进面板说明、插件行与 README 开头。
- #272 目标值按「读取它的设备」判定是否仍然适用，修掉「下一个下拉选了不生效」。
- #288 设置页把「已配对设备」提到页首；实验性区块未开启时只留开关。

**变更**

- #227 每个工具的参数 schema 收进宿主真正校验的子集：八个工具的注解式关键字改写成描述文本，边界仍由解析器执行。
- #236 抽出 `runOnce`，作为「发送并折叠回执」的共享接缝。

**修复**

- #238 两个 collector 收容，运行结果不再因抛错变成 rejection。
- #247 `ctx.subagents` 探针改用 unGATED 查找，打开开关不再让 `apply` 抛错。
- #249 被拒绝的回执与丢失的订阅都不再报成「运行结束」。
- #252 清空超时框现在真的清掉字段。
- #276 配置文件损坏时按「未启用」处理，不再回落到 profile 种子把实验功能悄悄打开。
- #277 回执维度的 `interrupted` 不再被说成「运行结束」，且会把可能还活着的子运行取消。
- #278 根目录前缀 `/` 的路由改为当场判为无效并说明，不再是一条永不生效的配置。
- #282 相对路径前缀的路由同样当场判为无效——委派的工作目录总是绝对路径，它匹配不到任何地方。

**文档与测试**

- #225 e2e 清单记录 0.2.3 的机读结果。
- #226 说明降级带来的延迟收益在本机测不出来。
- #244 钉住两条回执回声，删掉一个走不到的路由守卫。
- #245 测试里的 registry 夹具收拢到一处。
- #253 说明 STICKY 软终态那条钉为什么当前测不到。
- #255 0.3.0 发布说明与 README 一对如实化，e2e 清单补上 §H 走查。
- #274 e2e 清单记录 0.3.0 的真机走查结果（§H 步骤 1–3）。
- #283 五份 `failureReason` 实现并回 `JsonRpcRequestError` 旁，只留一处规则。
- #284 十一条与代码不符的注释和报错文案对齐（含我自己引入的一处错上错）。
- #285 给 `SubagentProblem` 两端 union 加上类型级契约测试，并补齐被它查出的 `readonly` 漂移。
- #286 环回夹具的两个默认臂：一个钉住，另一个证明模型本身就是错的并删掉（拒绝审批不会终止运行）。
- #290 加 GitHub Actions 门禁流水线与分阶段发布流水线。

---

**English**

This release adds a fifteenth tool, `cherry_subagent`: a DSH session hands one
self-contained task to a Cherry Studio agent on a paired desktop, the tool
returns at once, and the run's terminal state and text arrive as a runtime
notification. It follows the delegation shape of DSH's own `subagent` — the same
pattern as Claude Code / Codex subagents, where a task goes to a child agent and
the result comes back as text — with **the child running on a Cherry Studio
desktop agent instead**. The capability is **experimental and off by default**;
turning it on takes effect when DSH restarts. It spans two systems this plugin
does not control, DSH and Cherry Studio, so its interface and behaviour may
change. The desktop range is unchanged (**2.1.4 – 2.1.10**), no protocol version
moved, no tool was renamed and no required argument was added; two shape changes
are listed under **Changed**. Stated as fact rather than implied: the send path
and **one delegation** have run on a real desktop (the tool returned at once, the
run's terminal state and text came back, and the child could not see the parent
conversation); the failure classification, a child declining the task, and the
tool disappearing when the switch is turned off still rest on loopback evidence
alone, and the remaining steps of `docs/e2e-checklist.md` §H have not been
performed.

**Added**

- #235 Transcribe the `ctx.subagents` seam and stand up the provider skeleton.
- #240 Run `start()` on the provider's full path, behind a registration switch.
- #241 Register the `cherry_subagent` tool face.
- #242 Add the “Experimental subagent” block to the settings page, off by default.
- #243 Say it is experimental in the README pair and the release notes.
- #264 Add `GET /cherry-remote/api/subagent/targets` as the settings page's candidate source.
- #266 Add the `subagentTargets` module: the one rule from candidate state to drop-down options.
- #267 Turn the panel's three target fields into named drop-downs.
- #268 Say so, and disable the option, when the peer has no system workspace.
- #270 Put the “DSH's own subagent, Cherry Studio child” framing into the panel, the plugin row and the READMEs.
- #272 Scope a target value to the device it was read under, fixing “the next drop-down does not take effect”.
- #288 Lead the settings page with the paired devices, and collapse the experimental block to its switch while it is off.

**Changed**

- #227 Keep every tool's parameter schema inside the subset the host actually enforces: eight tools' annotation-only keywords became description text, with the bounds still enforced by the parsers.
- #236 Extract `runOnce` as the shared send-and-fold-receipt seam.

**Fixed**

- #238 Contain the two collectors, so a run result never turns into a rejection.
- #247 Probe `ctx.subagents` through the unGATED lookup, so enabling the switch no longer throws during `apply`.
- #249 A rejected receipt and a lost subscription are no longer reported as a finished run.
- #252 Clearing the timeout box now really clears the field.
- #276 A damaged config document is treated as "not enabled" instead of falling back to the profile seed and quietly turning the experiment on.
- #277 A receipt-level `interrupted` is no longer reported as a finished run, and the child that may still be alive is cancelled.
- #278 A route whose prefix is the root `/` is rejected as invalid instead of being accepted as configuration that can never fire.
- #282 A relative route prefix is rejected the same way: a delegated working directory is always absolute, so it can never match.

**Documentation and tests**

- #225 Record the 0.2.3 machine-verifiable results in the e2e checklist.
- #226 State why the demotion's latency gain cannot be measured on this machine.
- #244 Pin the two receipt echoes and delete an unreachable route guard.
- #245 Keep the registry fixture in one place.
- #253 Say why the STICKY soft-terminal pin cannot be tested today.
- #255 Make the 0.3.0 release notes and the README pair truthful, and add §H to the e2e checklist.
- #274 Record the 0.3.0 real-desktop walk results in the e2e checklist (§H steps 1–3).
- #283 Fold the five `failureReason` implementations back beside `JsonRpcRequestError`, leaving one rule.
- #284 Align eleven comments and messages that no longer matched the code, including one wrong "fix" of my own.
- #285 Add a type-level contract test for the two `SubagentProblem` unions, and align the `readonly` drift it found.
- #286 The loopback fake's two default arms: one pinned, the other proved to model behaviour the peer does not have and deleted (denying an approval does not end the run).
- #290 Add the GitHub Actions gate and the staged-publish workflow.

## v0.2.3 (2026-11-05)

Two reconnect-path defects and one diagnostics addition, all on LOCAL faces.
Verified against desktop **2.1.4 – 2.1.10** — the range and the protocol pins
(`0.7.0` / `0.2.5`) are unchanged by this release, and no tool, parameter or
RPC surface moved: the fourteen `cherry_*` tools are the same shapes. The
version preamble above reserves "new capability" for the minor digit; `#218`
below ships as a patch by the maintainer's decision, on the same basis as
0.2.1 — the addition is to the local diagnostics body, never to a peer face.

### Added

- `GET /cherry-remote/api/diagnostics` reports each subscribed session's
  delivery ledger: `deliveredBytes` (event payload bytes received since that
  subscription was installed), `unackedBytes` (what the peer may still count as
  un-acknowledged) and `acks` (successful `agent.subscriptions.ack` calls). Each
  count belongs to the CURRENT subscription and resets on install. The ledger
  moved into `ack()` so one place governs both the explicit and the automatic
  path: a successful ack subtracts what it covered and counts itself, a refused
  one moves neither. Previously the subtraction lived in the auto-ack caller, so
  an explicit ack freed the peer's window while the local ledger still called
  those bytes un-acked (#217).

### Fixed

- **A candidate address that just failed is demoted behind the ones this
  connection has not tried yet.** Each establishment pass walked
  `record.hosts` in record order, so a stale candidate sitting first paid its
  full dial timeout again on EVERY reconnect before the healthy address was
  reached — a retry more expensive than the failure it recovered from. A host
  is demoted only by a failure that belongs to THAT ADDRESS (a dial/Noise
  failure, or a per-address hello/authenticate refusal); cancellation and the
  pairing-level verdicts (identity mismatch, protocol version, rejected
  authentication) still end the pass unchanged. Demotion is ORDER, never
  exclusion: record order is preserved inside each half, and with every host
  marked the order falls back to the record, so a single-address record keeps
  dialing it. A mark clears when that host itself connects, so a repaired
  address returns to the front on its own. Nothing is persisted and
  `DeviceRecord` is unchanged; a record PATCH already evicts the pooled
  connection, so marks do not outlive an address edit (#220).
- **The per-session subscription cache no longer discards its newest event for
  size.** A budget set below one event's size used to evict that event too,
  leaving an EMPTY window whose boundary had advanced past it: the event that
  just happened became unreachable and every read from the baseline answered
  `cursor-out-of-window` about content the layer had held a moment earlier. The
  budget now governs the window's tail, never its head — the last remaining
  event is always kept, the baseline stays a servable resume point, and no drop
  is logged when nothing was dropped (#221). Both READMEs described the policy
  as LRU; it has always been FIFO, and both are corrected.

### Upgrade notes

- None required. No archive, config or protocol change: `devices.json` keeps
  `schemaVersion` 4, `scope.json` keeps its version, and every existing pairing,
  grant and stored token carries over untouched.

## v0.2.2 (2026-11-02)

Verified against desktop **2.1.4 – 2.1.10** — the range and the protocol pins
(`0.7.0` / `0.2.5`) are unchanged by this release, and no tool, parameter or
RPC surface moved: the fourteen `cherry_*` tools are the same shapes.

### Fixed

- `cherry_send(wait: true)` no longer parks out its whole window when the run's
  live event stream exceeds the peer's un-acked delivery budget
  (`remoteLimits.unackedBytes`, 256 KiB). The desktop stops delivering — the
  run's terminal included — once that much has been sent since the last
  `agent.subscriptions.ack`, and the layer used to ack only from
  `cherry_events`, so on 2026-11-02 a 240 s wait sat on a stream whose run had
  committed its answer 22 s after the send while the cursor stayed frozen at
  `seq 666` — 262144 / 666 ≈ 394 bytes per event, the window to the byte.
  `SessionSubscriptions` now acks what it has already buffered, at a quarter of
  the peer's hello-advertised window (the pinned constant when it advertises
  none), one auto-ack in flight per session. A refused ack is surfaced as one
  bounded warning and retried by its own timer with a doubling delay — a held
  stream sends nothing to retry on (#212, PR #213).

## v0.2.1 (2026-11-01)

Addresses stay where the operator puts them. A desktop has advertised its own
endpoints since 2.1.4 (`connection.endpoints`, hello bit
`connectionEndpointsVersion: 1`) and this client consumed neither of them, so an
address that appeared after the QR was minted — a VPN, a second NIC — stayed
unreachable until someone edited the device card. Every handshake now asks once
and learns the answer into the dial list. The other half is the refusal to undo an
operator: an address can be FORGOTTEN, which drops it from the dial list **and**
keeps every later advertisement from adding it back, from the settings page or
from the `cherry_devices` tool.

Verified against desktop **2.1.4 – 2.1.10**: the upper bound moves from 2.1.8 in
this release (PR #199), where 2.1.9 and 2.1.10 differ from 2.1.8 on this
face by one robustness fix in the desktop's own write chain (PR #22593, with the
protocol packages still `0.7.0` / `0.2.5`). The peer protocol surface, the
protocol pins and the tool COUNT are unchanged — still 14 `cherry_*` tools. What
moved is the DEVICE face: `cherry_devices` gained `action: "forget" | "remember"`,
every device view gained `forgottenHosts`, and the page gained two matching
routes. The version preamble above reserves "new capability" for the minor
digit; this ships as a patch by the maintainer's decision, with the new
capability on the LOCAL faces only.

### Upgrade notes

- **The archive is still `schemaVersion` 4.** 0.2.1 adds one OPTIONAL key
  (`forgottenHosts`): nothing migrates, and 0.2.0 reads the file unchanged.
- **A downgrade to 0.2.0 keeps the key and ignores it.** An address the operator
  forgot is dialed and re-learned again, and an edit that names one writes a
  record holding it in BOTH `hosts` and `forgottenHosts`. 0.2.1 REPAIRS that one
  cross-version state on read — the address is kept, the mark dropped, a warning
  logged — instead of refusing the archive, because refusing it would take every
  device tool down until someone edited `devices.json` by hand.
- **A forgotten address returns only through `remember`, or through a PATCH that
  names it.** `remember` lifts the mark and nothing more: the address comes back
  on the next handshake the desktop advertises it on, at the port and scheme the
  peer reports then, never from a copy that was captured before the forget.

### Added

- **The desktop's advertised endpoints are learned into the dial list** (#143,
  PR #182). The call is made once per handshake, after `authenticate` (the
  desktop gates it on the authenticated session) and bounded by its own 2 s
  (`ENDPOINTS_LEARN_TIMEOUT_MS`, below `DEVICE_SETTLE_WAIT_MS`, so this wait
  alone cannot outlive a tool's `connecting` window). The answer decides where
  this client dials, so three gates stand between it and the archive: the hello
  capability bit strictly `1` (a version this client cannot speak is not evidence
  that it speaks 1), the identity pin (an answer that does not name our own
  `desktopIdentity` is dropped WHOLE), and the peer's own
  `advertisedEndpointSchema` per entry (which rejects a loopback destination and
  normalizes the host). The merge is ADD-ONLY: unseen hosts only, compared
  case-insensitively because a PATCHed record keeps the operator's spelling while
  the peer's schema lowercases; an existing entry is never re-pointed, none is
  ever removed, and the list is capped at the 32 candidates a pairing QR can
  carry. Persistence goes through `DeviceStore.learnEndpoints`, which merges a
  CLONE of the stored record — the connection's copy mirrors the live access
  token and this archive deliberately keeps the pairing's — re-checks the
  identity pin so a re-pair under the same `deviceId` cannot inherit an address
  from the previous pairing, and writes only when a host was added. EVERY failure
  is silent by construction: everything after the capability gate sits in one
  catch, so a refused or wedged call, a malformed answer, or a throwing
  persistence hook cannot fail the handshake.
- **An address can be forgotten for good** (#185, PR #188). Removing a host from
  the list never held: the desktop keeps advertising it on every handshake and
  the learn merge re-added it, which made the address list a suggestion. One
  per-host mark (`forgottenHosts`, case-insensitive, no duplicate) now makes the
  merge skip that host in every case — a dialed host removed by `forget` is
  marked in the same write, and its `security` / `ports` entries go with it.
  `forget` refuses to remove the LAST candidate (`last-address`), because a
  record with no address is a record that never dials. Reachable from
  `cherry_devices` (`action: "forget"`, `hosts: [...]`) and, since PR #207, from
  the settings page; a PATCH whose `hosts` names a forgotten host clears its mark
  on the same write, so "put it back" needs no second request.
- **The settings page forgets and restores addresses** (#204, PR #207). Every
  dialed host carries a 忘记 button, and a non-empty 已忘记地址 row shows one 恢复
  per mark plus the hint that restoring only lifts the mark. Two POST routes —
  `POST /devices/:id/forget`, `POST /devices/:id/remember` — open the same door
  the tool uses and call the same two store methods, so the refusal vocabulary,
  the case-insensitive matching and the disjointness of the two lists stay the
  store's; only the body parser differs (it inherits the PATCH's host
  normalization, not its duplicate-spelling refusal). Both answer the SAME flat
  projection `PATCH /devices/:id` answers, one builder now feeding all four
  faces, and both EVICT the pooled connection on a change — for two different
  reasons: a captured record would keep dialing a forgotten host, and a restored
  host is only ever re-learned INSIDE a handshake, so without the eviction a
  stably connected desktop would never re-handshake and 恢复 would look inert.
  The cost is real and stated in the code: the subscription layer is disposed, a
  healthy socket closes, and an in-flight command can be lost. The two controls
  are INERT while the address editor is open, because that form PATCHes the
  whole host list from a draft the card deliberately does not reseed — a mark
  chosen underneath it would be silently reverted by the next 保存地址.

### Fixed

- **A PATCH that re-types a host's case keeps its scheme and port** (#189,
  PR #195). `securityFor` / `portsFor` retained a staying host by exact string
  match while every other host comparison on that face is case-insensitive, so
  re-typing `NAS.example` as `nas.example` kept the address and reset its scheme
  to `ws` and its port to the record-level one: a TLS proxy silently demoted to a
  plaintext dial the desktop refuses, with the archive making it look like an
  operator choice. Both helpers now consult a lowercased index built from the
  previous map's OWN entries, AFTER the exact spelling (so a surviving spelling
  keeps its own entry and the collision rule only decides what a third spelling
  inherits); `Object.hasOwn` stays, so an inherited `constructor` is still not a
  remembered scheme. The duplicate rule in `parsePatch` became case-insensitive
  FIRST: two spellings of one host have no single map entry, and without that
  guard a PATCH could WRITE the ambiguous record the new lookup would have to
  resolve.
- **A pairing run whose terminal frame never arrives now exits** (#170, PR #171).
  The wizard cleared its submit gate only on a terminal `pairing-progress` frame
  or a refused `POST /pair`, and the stream carries no replay, so one dropped
  frame parked the page on 「配对进行中」 with no cancel control and a dead submit
  button. A 180 s deadline now arms when the phase reaches `waiting` and on
  expiry does what a settle does minus the verdict: restore the form, drop the
  transient code, re-read the device list, and point the copy at that list
  instead of claiming 配对失败 — the run may have been approved while its frame
  was lost. `claimId` is deliberately kept, so a late terminal frame still
  replaces the alarm with the truth.
- **The pairing POST is bounded, and then every call on the page** (#173,
  PR #177; #180, PR #181). A wedged transport used to strand the first-run gate
  with nothing to click; there is now one bounded request helper
  (`DEFAULT_REQUEST_TIMEOUT_MS` = 10 s) that every surface turns into a sentence
  of its own, so a hung 停用/重命名/移除 says so instead of printing the internal
  `cherry-remote.request-timeout` marker onto a Chinese page. The device list
  became three-state — empty, loading, or UNKNOWN, where the error speaks alone —
  because a failed read used to sit beside 「暂无已配对设备」 and contradict it.
- **The per-tier pacing queue can no longer wedge** (#200, PR #202). This is a
  guard, not a fix: both arms of the chain now hand off the same way, so a future
  rejecting link (or a throwing `release`) cannot make every later link skip its
  callback. No link can reject today, so no test can turn red for it — that is
  stated here rather than left to look like a regression that was observed.

### Tests

- **The loopback fake now models the gates a real desktop applies**, one face at
  a time, each change pinned by an observation from the peer's own ledger rather
  than by an error alone: the pairing path's authenticated state (#183, PR #184);
  `connection.authenticate` behind a confirmed hello and `connection.refresh`
  behind an authenticated session, with a stale stored token made drivable
  (#186, PR #190); every `agent.*` handler behind
  `requireAgent()` → `requireCapability('agent')` (#187, PR #193);
  `connection.ping` behind the hello (#192, PR #197); an approved-device lookup
  before the token gate (#191, PR #198); a per-domain capability snapshot taken
  at the same door that sets `authenticated`, with `connection.endpoints` no
  longer hardcoding `domain === 'agent'` (#194, PR #196). Every new knob is
  OPT-IN, so unset means "accept everything, as before"; the gates themselves are
  unconditional, so an un-greeted or unauthenticated socket is refused whether a
  case opted in or not.
- **The `configuration.*` faces answer behind the `configuration` grant** (#201,
  PR #203), reproducing the desktop's own arithmetic: a size ceiling on the
  bytes, one export per connection, `byteLength` as a decimal string, `eof`
  judged on the slice actually returned, and the params schema that refuses what
  the desktop refuses (`maxBytes` past 24,576, a negative `offset`, non-empty
  `prepare` params). The export's ownership is now asserted from both directions
  — two sockets on one fake, neither able to read the other's export (#205,
  PR #206).
- **The pairing frame that beats the `/pair` response is pinned** (#172,
  PR #176): the run settles from a frame that arrives while `claimId` is still
  undefined, because the app keeps the newest frame and the effect re-runs when
  the handle commits. No source change — the mechanism worked and nothing tested
  it.
- Making the fake stricter found two rigs that had been passing on its
  permissiveness: a `SessionSubscriptions` fixture that drove 27 tests over a raw
  socket which never helloed or authenticated, and a hand-built client that
  pinged before greeting (#187, #192). The rigs were repaired, not the gates
  relaxed.

### Docs

- **Both READMEs, this file and `src/AGENTS.md` state the range through desktop
  2.1.10** (PR #199), verified on a real 2.1.10 desktop — and the upstream
  research note gained the one-command check (a tree hash) that settles "did a
  new app version move the wire" without a 26-commit diff. The app baseline moves
  to v0.5.2 (#174, PR #175).
- **A contract test pins both README install specs to `package.json`'s version**
  (#168, PR #169). Skipping that bump fails silently — npm serves the README
  captured in the tarball — so the invariant is now a test: the two whole specs
  must be present per README, and no OTHER version may be pinned anywhere.
- **The release section names the three destinations and the retry discipline**
  (PR #169), and the release commit is recorded as an integrator-reviewed tier
  whose notes are still checked claim by claim (PR #166), because the
  section ships verbatim as the GitHub release body.
- **`ui/AGENTS.md` records that the client bundle carries its source comments**
  (#178, PR #179): `minify: false`, so a comment-only edit under `ui/src/**`
  changes `lib/client.js`, and `artifactFreshness` compares against
  `git show HEAD:<path>` — it stays red until the rebuild is committed.
- **The e2e checklist gains the 0.2.0 machine-verifiable record** (PR #167):
  what an agent can assert alone, and what it cannot — named as uncovered, not
  as passes.

## v0.2.0 (2026-10-27)

Alignment with desktop **2.1.8**. The protocol pins move to `0.7.0` / `0.2.5` —
the versions 2.1.8 ships — which brings custom-address (`v3`) pairing
invitations, paged message summaries behind the hello capability, and a `wss`
desktop that is now pairable **and** re-connectable. Verified against desktop
**2.1.4 – 2.1.8**: the `v3` QR needs 2.1.8+, the `v2` QR keeps working from
2.1.4. A 2.1.4 – 2.1.7 desktop keeps working exactly as before: the new
capabilities are gated on what the peer advertises (paged summaries) or on a
`v3` QR only 2.1.8 can mint. The tool face is unchanged — still 14 `cherry_*`
tools with the same input schemas — everything below is transport, pairing,
durability and rendering.

Two one-way doors travel with this release; both are stated first.

### Upgrade notes

- **The device archive migrates itself on first read.** `2→3` adds the per-host
  `security` map, `3→4` the per-host `ports` map; the file is rewritten at
  `schemaVersion` 4 in one atomic write and every paired device keeps working —
  no re-pairing, no manual step.
- **A downgrade to 0.1.x loses the device list.** 0.1.11 reads at most
  `schemaVersion` 2 and refuses a newer archive (`device archive declares
  schemaVersion 4, newer than supported 2; refusing to read it`), so every
  device tool fails until `devices.json` is moved aside — and then each desktop
  must be paired again. Copy `<dataDir>/devices.json` before downgrading.
- **A `wss` desktop behind a private CA needs `wsTls`.** The SCHEME is
  persisted with the device; the TRUST deliberately is not, because a
  certificate in an archive is a certificate in every backup of that archive.
  Without `wsTls` a self-signed TLS front fails the handshake exactly as it did
  in 0.1.11 — now tagged `websocket:` before the upgrade and `channel:` after
  it, so the failure says which half broke.

### Added

- **A custom-address pairing invitation (`v3` QR) is accepted** (#124,
  PR #125). Pairing now consumes the published `pairingQrSchema` as a `v2` |
  `v3` union instead of hand-rolling field checks. A 2.1.8 desktop can mint an
  invitation that names its own host, port and scheme per endpoint (up to 32
  candidates), and the walk dials each one — `ws` for a plain address, `wss`
  for a TLS front. `v2` payloads (auto-detected addresses) keep their exact
  error face, host normalization and redaction. `@libp2p/peer-id` joins the
  dependencies (pinned `6.0.15`, the transport's own version) for the pin
  decode below.
- **Paged message summaries are adopted behind the hello capability** (#105,
  PR #129). When a connection's hello advertises
  `agentMessageSummariesVersion: 1`, `cherry_read` and the
  terminal/timeout/idle wait send `partsMode: 'paged'` and enumerate parts
  through `agent.parts.list`; message rows stay metadata instead of carrying
  their `partIds`, which is what made a large row collide with the peer's
  per-item byte budget. The dialect is decided in ONE helper both walks go
  through, never sent to a peer that did not advertise it, and re-decided on
  every reconnect (the hello is re-negotiated). The byte-safe page clamp is
  relaxed for that peer, never removed: a count-paged desktop still gets the
  16-item page, a summary peer a full 100-item page. `GET …/diagnostics` gained
  a top-level `messageSummaries` field — present only while a live connection
  reported it — so one `curl` answers "does this desktop speak summaries?"
  without a packet capture.
- **A permanent peer refusal explains the recovery it cannot offer** (#105,
  PR #129). `RESOURCE_EXHAUSTED` carrying `details.retryable: false` now
  extends the message with the two opposite pieces of advice it needs:
  `ITEM_TOO_LARGE` means the item itself is past the peer's 62,279-byte
  per-item budget, so no page size and no request shape can fetch it (nor the
  items behind it — upstream #21951), while any other permanent shape says to
  ask for fewer items per page. The reason, the `data` and the error identity
  stay the peer's.
- **`wsTls`: operator TLS trust for `wss` dials** (#133, PR #137). Flat
  `tls.connect` options — `rejectUnauthorized` and `ca` only — applied to BOTH
  dial sites (pairing and the reconnect pool). Never written to the device
  archive, never logged, never in diagnostics. All-or-nothing: an unknown key
  or an unusable value warns by name and falls back to Node's default trust
  store, with no partial application. `ca` is PEM CONTENT (the certificate
  text), not a path. Both READMEs gained the config row.
- **Per-host dial ports are visible in the settings page** (#140, PR #145).
  When a record's `ports` map disagrees with its record-level `port`, the
  device card shows a read-only `host:port` list (IPv6 literals bracketed for
  display) plus a hint, so an operator can see that a host dials somewhere
  other than the single number the record advertises. Per-host EDITING stays
  out: the card keeps one port field, and changing it re-points every host.

### Fixed

- **A `wss`-paired desktop reconnects over `wss`** (#126, PR #132). The pairing
  dial honoured the endpoint's own scheme while the steady-state reconnect
  rebuilt a plain `ws://` URL: such a device paired, worked for one session,
  then failed every reconnect. The record now carries `security` per host
  (`schemaVersion` 3), and both dial sites build their URL through the same
  `directEndpointUrl` helper.
- **A multi-endpoint `v3` record reconnects each host on ITS OWN port** (#135,
  PR #138). The record kept one `port` — the winner candidate's — beside a
  per-host scheme map, so a non-winner host dialled the right scheme at the
  wrong port. `schemaVersion` 4 adds `ports: Record<host, number>`, backfilled
  from `port` for every existing host. `GET …/devices` returns both maps, and a
  PATCH derives them rather than accepting them: a host that survives a `hosts`
  replacement keeps its own scheme and port, a CHANGED `port` re-points every
  final host, and a re-sent unchanged `port` leaves a mixed map intact (which is
  what the settings page does on every save). A PATCH whose `hosts` repeats a
  host after normalization is refused — the maps are keyed by host, so a
  duplicate has no single entry.
- **The candidate dial walk has ONE aggregate budget** (#141, PR #146). Each
  attempt was bounded (10 s), the walk was not: a schema-valid `v3` invitation
  admits 32 endpoints, so an unreachable one could spend 320 s before
  `unreachable`, outliving the 120 s invitation it was trying to claim. The
  walk now derives a 30 s budget once (never above the poll timeout), stops
  when it expires, names what it skipped (`not attempted (the 30000 ms dial
  budget was exhausted before this candidate)`), and clamps the last attempt so
  it cannot overshoot. The per-attempt `connectTimeoutMs` is unchanged: a slow
  LAN Noise handshake is real.
- **Every candidate failure names its kind** (#142, PR #149; #147, PR #151). A
  failure used to reach the operator as a raw `Error.message`, dropping the
  discriminator that decides the fix. There are now three kinds: `timeout:`
  (the per-attempt timer won — check the network), `websocket:` (the socket
  failed BEFORE the upgrade — check this address or its TLS, with the `ws`/OS
  code appended when one exists, including a close frame's code), and
  `channel:` (the upgrade completed and the CHANNEL failed — Noise handshake,
  remote identity proof, protocol offer — so blaming the address would send the
  operator to inspect something that demonstrably answered).
- **The joined `unreachable` verdict is bounded** (#148, PR #154). One segment
  per candidate with no cap reached roughly 17–18 KB for a pathological `v3`
  QR (32 endpoints × long hosts, each host repeated inside its `ENOTFOUND`
  text). A segment is now `<label>: <detail>`, at most 240 characters, so 32
  candidates join to ≤ 7,742; every `host:port` stays identifiable, the label
  is clipped in the HOST so the port survives, and a truncated detail carries
  the shared `… (+N chars)` marker. No candidate is dropped — #141's contract is
  that an unattempted candidate is NAMED.
- **The progress line and the stage-failure text are bounded too** (#152,
  PR #157). `report()` runs once per stage transition and joined every
  candidate host: ~8 KB per stage for the same pathological QR. The host list
  is now at most 160 characters of names, with the first host always shown and
  an explicit `(+K more)` marker on top, and `asPairingError`'s
  `pairing <stage> failed: …` — the one `unreachable` text that never passed
  through the segment helper — is clipped through the same bound.
- **A malformed `desktopIdentity` is refused at parse time** (#153, PR #158).
  The schema accepts any 1..256-character string for the pin, so junk passed
  validation, every candidate consumed a socket, and the verdict named a
  multibase decoder. The pin is now decoded before any dial
  (`peerIdFromString`), refused as `invalid-payload` naming the field, with
  zero sockets opened and nothing persisted — the same rule the address checks
  already follow: an invalid invitation must never consume itself.
- **Peer- and payload-controlled text is bounded everywhere it is RENDERED**
  (#155, PR #162; #161, PR #164). One module (`src/text.ts`) now owns the
  bounded-rendering forms: `clipText` (fixed-point `… (+N chars)` marker),
  `boundedJoin` (`(+K more)` count), `LOG_TEXT_MAX` = 240 for one detail, and
  `failureText` for a caught failure — the message alone, clipped, and TOTAL: a
  caught value whose `toString` or `message` getter throws yields
  `<unrenderable failure>` instead of escaping the catch. What is bounded is
  what a peer or an operator-supplied payload controls (pairing segments, the
  unknown-key warning, the recovery session list, the two connection log lines,
  the JSON-RPC notification line). The follow-up audit covered 27
  `console.*(…, error)` sites — 7 converted to `failureText`, 20 kept as the
  error OBJECT because they are purely local fan-out, where the stack is the
  useful half — plus the sites an `error`-shaped grep misses (two
  `reportError` catches and one `error.cause`, all local and now marked) and
  one log line that interpolated a message unbounded. The rule and its
  boundary (`deviceId` stays unclipped — the operator correlates on it; tool
  RESULTS stay unbounded by product decision; `truncateErrorMessage` and
  `bounded()` stay separate because their markers mean different things) are
  written down in `src/AGENTS.md`.

### Changed

- **Protocol pins**: `@cherrystudio/remote-protocol` `0.5.0` → `0.7.0`,
  `@cherrystudio/remote-transport` `0.2.1` → `0.2.5` (#124, PR #125). `zod`
  stays `4.3.4` (0.7.0's peer is still `^4.3.4`); `json-canonicalize@3.0.1`
  arrives transitively with the protocol package and is not a direct
  dependency.
- `src/urlHost.ts` is retired: both dial sites build their URL from one helper,
  `directEndpointUrl` (#134, PR #136).
- Repository hygiene: `.gitignore`'s scratch rule widens from `.scratch-*/` to
  `.scratch-*`, so a scratch FILE can no longer ride into a commit (#139).

### Docs

- **Both READMEs state the desktop range** (#159): 2.1.4 – 2.1.8 tested, the
  `v3` QR needs 2.1.8+, and outside that range the peer fails loudly as
  `unreachable` because the handshake negotiates protocol version `[1]` only.
  This file gained the `## Compatibility` preamble that makes the range a
  standing part of every release section — the GitHub release bodies are these
  sections verbatim.
- **`AGENTS.md` is split into per-tree files** (#160, PR #163). The root keeps
  the rules every session needs (flow, tests + mutation, commits, build facts,
  release); the protocol basis and every design invariant moved to
  `src/AGENTS.md`, the test shapes and numbering to `tests/AGENTS.md`, the
  settings page's seams to `ui/AGENTS.md`. A nested file loads automatically
  when a file tool touches its tree, so ~54 KB of invariants is no longer paid
  on every turn — same content, same rules, relocated. (Just before it, #128,
  PR #131 had pulled the single root file back under the 64 KiB instruction
  budget, which is what the split then made durable.)
- **The upstream research baseline moves to app v0.5.0** (#144, PR #150): it
  sits on exactly our pins, so there is no new capability to track at desktop
  2.1.8, and the "retries forever" claim is corrected (the app honours
  `details.retryable: false`).
- **The e2e checklist's verified range moves to 2.1.8** (#127, PR #130), and its
  "Protocol basis" pointer now targets `src/AGENTS.md`.

## v0.1.11 (2026-10-23)

Receipt recovery for all three command tools, and a legacy attachment face.
No protocol-surface change: the tool input/output schemas stay as 0.1.10 had
them — what changed is which local retry the desktop's command ledger
recognises, and what an attachment read reports.

### Fixed

- **`cherry_send` under a retried `commandId` replays the original body, so
  the desktop replays the recorded receipt** (#115, PR #117). A command
  whose reply was lost mid-wire stays uncertain, and its only recovery is a
  retry with the SAME id and the SAME body — but send's body carries a
  DERIVED field (`expectedIdleRevision`, read from the session cache at call
  time), so a retry after the session moved composed a different body and
  the peer answered `IDEMPOTENCY_CONFLICT`, with advice that most likely
  sends the message a second time. The engine now remembers the exact body
  it issued for each caller-supplied `commandId` (written at issue time,
  before the reply is awaited — the lost-reply path is the one it exists
  for; bounded FIFO, 128 ids per device) and replays it verbatim on a
  same-id retry. A same-id call with different `sessionId`/`text` is
  refused LOCALLY, no wire call, in the peer's own wording. The memory
  survives an ordinary reconnect — the ledger it replays against does too —
  and is dropped only by `cherry_unpair` and `identity-mismatch`.
- **`cherry_respond` and `cherry_cancel` recover the same way** (#118,
  PR #122). Their bodies carry even more call-time state (respond's
  expected triple from the interaction snapshot, cancel's
  `expectedExecutionId` from the cached active execution), and their
  retries usually died BEFORE the body was compared — at
  `unknown-interaction` / `no-active-execution` once the card or run had
  moved on. The remembered entry generalizes to `{method, fingerprint,
  body}` and both tools consult it FIRST, before the snapshot and the
  pre-check verdicts: a same-id retry with deep-equal arguments (key order
  ignored) replays the exact body verbatim; differing arguments, or an id
  minted for another method, are refused locally with zero wire calls. The
  send self-heal keeps its own fresh-uuid attempt, and the caller id
  afterwards holds the healed body — a later same-id retry meets the peer's
  conflict rather than replaying a rejected receipt that would duplicate
  the run.
- **A legacy `data` attachment's metadata is lifted out of its JSON text**
  (#114, PR #119). A 2.1.7 desktop returns an attachment it did not upload
  as `{kind:'data', name:'file'}` whose `content.text` is a JSON
  `{mediaType, filename}` string — which the read path presented as the
  attachment's text, with no `name`/`mediaType` of its own. The projection
  now lifts those two fields exactly like the uploaded face: the
  DISCRIMINATOR is the part's `name` (`file` = attachment;
  `data-compaction-anchor`, `data-error` and every other label pass through
  untouched), `filename`→`name` (absent when null), no `byteLength`, and
  `content` is emptied only when every key of the parsed record is one of
  the two reported fields — an extra key keeps the raw text, so nothing
  unprojected is silently dropped. An externalized record (past the peer's
  4,096-character inline limit) resolves through exactly one content walk,
  and the parsed record outranks the serialization envelope (`text/plain`
  never wins).

### Docs

- The e2e checklist's attachment step verifies BOTH faces by hand — the
  uploaded `kind:"file"` face and the legacy data-named-`file` face that
  produced #114 — mirroring the projection guarantee (#120, PR #121).

## v0.1.10 (2026-10-22)

Alignment with desktop **2.1.7**, whose over-budget answer changed from "close
the session" to "refuse this one request". No protocol-surface change: the tool
INPUT schemas stay the same (the `failure` field below is additive on the output
side), and a 0.1.9 install keeps working against both desktop generations.

### Fixed

- **A rate-limited READ is retried once instead of failing** (#104, PR #108).
  Desktop >= 2.1.7 answers an over-budget request with `RATE_LIMITED` +
  `retryAfterMs` and keeps the session, while <= 2.1.6 closed it (`1011`). A
  read now waits `min(retryAfterMs, 1 s, deadline)` and replays **once** through
  a fresh pacing admission; a second refusal surfaces as itself. A refused
  `agent.content.read` slice fails the whole read instead of degrading the part
  to `unavailable` — a rate limit is session-wide, not part-specific, and a
  visibly degraded, empty part on a session-wide refusal was the worse answer.
- **A rate-limited COMMAND explains itself** (#109, PR #110). Commands are never
  replayed, so their refusal is the caller's to recover: the error text now says
  that **this attempt** was not applied (the desktop refuses before dispatch,
  so nothing reached its command ledger), that the SAME `commandId` may be
  reused, how long the peer asked us to wait (`retryAfterMs`, when it sent one),
  and the likely cause — a `rateBudgetPerSecond` raised past the peer's
  allowance. The peer's reason, `data` and the error identity are untouched.
- **The derived content tier is capped at the peer's 512/s** (#111, PR #112).
  The content tier scales with `rateBudgetPerSecond` at 8 : 1, but the desktop's
  content-read allowance is 512/s in **both** generations. A shared budget above
  64 therefore derived a tier past a line that never moved — `256` (2.1.7's
  sharing figure) meant a 2,048/s nominal tier, ~1,000/s achieved against the
  512/s allowance, so roughly every other content read was refused. The
  derivation is now clamped at 512/s (~333/s achieved), and the default 32 still
  yields exactly 256/s nominal (200/s achieved).

### Added

- **A failed message's `failure` metadata is projected** (#103, PR #107).
  `cherry_read` and the terminal/timeout/idle wait answers carry
  `failure: {reasonCode, retryable, message}` when the peer attached one. It is
  shape-checked rather than whitelisted, so an unfamiliar reason code is relayed
  instead of silently dropped; the peer's `source` and `context.responseBody`
  are never projected.

### Docs

- The over-budget verdict is documented per generation — <= 2.1.6 closes the
  session with `1011`, >= 2.1.7 refuses one request — in the READMEs, the config
  table, the pacing notes and the e2e checklist (#102, PR #106).

## v0.1.9 (2026-10-21)

Two field annoyances, neither touching the protocol surface.

### Fixed

- **The settings page title no longer truncates** (#95, #97). The nav label and
  the page heading are one string per language (`app.title`), and "Cherry Studio
  互联" overflowed a narrow settings sidebar — the English half was longer
  still. They are now **Cherry 互联** / **Cherry Bridge**. The plugin-list row
  moves with them, because `locale/*.json` `meta.title` is pinned to the same
  dictionary value on purpose.
- **A device caught while it is still dialing is waited for, not refused**
  (#99). The connection pool builds a `DeviceConnection` on first touch and
  dials immediately, while the tools read `connection.state` in the same tick —
  so the first device tool call after an idle period or a restart answered
  `device-unavailable { state: "connecting" }` about a connection that came up
  a moment later, and `cherry_devices` showed the same transient as a row. Both
  device entry points now wait for the in-flight attempt, bounded at
  `DEVICE_SETTLE_WAIT_MS` = 5 s. Only `connecting` is waited on: `offline`
  (parked in its backoff), `disabled` and `identity-mismatch` still answer at
  once, and nothing starts a dial the pool had not already started.

## v0.1.8 (2026-10-20)

The emit-side half of the resume-token story. Every stop point this bridge names
is now one it will accept back, and the documentation says what a missing token
actually means. No protocol or wire change — a token issued by v0.1.7 is still
accepted.

### Fixed

- **A resume token is never emitted past the length the same tool accepts**
  (#76). Both faces judge `MAX_RESUME_TOKEN_CHARS` (4,096) on replay, but the
  emit side did not: a peer answering a truncated page with a position longer
  than ~4,089 characters made the bridge mint a stop point its own parser then
  refused, so the caller held a token that could never be used. The ceiling is
  now enforced on the way OUT as well — the message face's `cursor:` and
  `after:` forms and the list face's `resumeCursor` alike — and an over-long
  stop point is simply not named: `truncated` still says the walk was cut, and
  the remedy then follows the reason. A token of exactly 4,096 characters is
  still emitted.
- **A resume token is never minted from a remainder the same tool refuses**
  (#80). Both parsers reject a remainder `mangledRemainder` calls mangled —
  empty, not equal to its own `.trim()` (leading/trailing whitespace), or
  carrying a control character anywhere — while the message face's emitter
  only filtered `''`. A peer page whose `nextCursor` was `' 4 '` (schema-valid:
  `opaqueId` forbids only lone surrogates) therefore minted `cursor: 4 `, and
  the `after:` anchor had the same hole (`after: m-0 `, from a padded message
  id that the parts walk accepts): a token the tool then refused on replay, so
  the refusal surfaced at the resume call instead of at the answer that
  produced it. The message face now applies the parser's own predicate to BOTH
  the `cursor:` position and the `after:` anchor, so a mangled remainder yields
  no token at all — `truncated` still says the walk was cut, and the remedy
  then follows the reason. The list face already ran that guard.
- **The tool DESCRIPTIONS no longer promise a resume token unconditionally**
  (#82). They are the contract a model reads, and the four list tools promised
  `resumeCursor` for every truncated answer, while `cherry_read` named the wrong
  absent case ("the walk reached the peer's last page" — a truncated walk never
  reaches it). Each description now makes the token conditional on the stop
  point being nameable, and `cherry_read`'s names the exceptions it can name
  (an empty or malformed position, a token past the length ceiling, no anchor
  id) as examples rather than as an exhaustive list.
- **A peer position shaped like our retired v1 token is no longer named either**
  (#85). The parsers have two refusals on a `cursor:` remainder —
  `mangledRemainder` and `looksLikeV1ListToken` — and the emitters mirrored only
  the first, so a position that happened to BE the v1 payload shape was wrapped
  into a token the same tool then refused as "issued by an older plugin
  version". Both guards now live in one pair of helpers (`nameableRemainder` for
  content, `nameablePeerPosition` for positions), and a round-trip test asserts
  that every token these emitters produce is one the parser takes — so a parser
  clause added without mirroring it turns that test red for any probe shape that
  reaches it (a clause no probe reaches would still slip through, which is why
  the table is varied and its non-vacuity is asserted). The `after:` anchor
  deliberately takes only the content one, because that is exactly what its
  parser checks.

### Docs

- **A missing resume token no longer reads as "the history ended"** (#88, #89).
  The emit-side guards mean a TRUNCATED walk can omit the token while older
  messages remain unread, and five docblocks, both READMEs and `AGENTS.md` said
  the opposite (one of them: "absent only when …"). The absence is now stated as
  two cases distinguished by `truncated`, and the remedy follows the reason
  rather than a blanket "raise `limit`": a `limit` stop answers to a wider
  `limit` only where the caller owns that ceiling (`cherry_read`, the four list
  tools), an `aggregate-bytes` stop is the answer's own output budget, a
  `safety-bound` stop is the internal circuit breaker, and a wait answer's
  `limit` or `deadline` stop is continued with `cherry_read`.

## v0.1.7 (2026-10-19)

The resume-token batch. **A resume token issued by v0.1.6 cannot be replayed
after this upgrade** — the list face names it as an older format and the remedy
is to start the walk over; nothing else changes on the wire, and the peer's own
cursor is still passed through verbatim.

### Changed

- The list tools' `resumeCursor` is a **new, compact, checked format** (#70):
  `list:v2:<tool>:<device12>:<filters8>:<checksum8>:<peer position>`. It is 225
  → ~100 characters on the desktop's session cursor and ~150 → ~44 on the
  numeric faces, and its 8-hex checksum covers the peer position — the one field
  no structural check can validate. Measured over 20,000 random single-character
  corruptions of the old token, **28.7% were accepted with a different
  position**, and the desktop answers a position it cannot parse by serving its
  FIRST page, so "continue from here" silently re-read the newest page. Every
  single-character corruption (and every insertion/deletion) is now refused
  locally, before any RPC.
- **The two token faces have disjoint prefixes** (#72): the message face keeps
  `cursor:<peer position>` / `after:<messageId>`; the list face owns `list:`.
  A list `resumeCursor` replayed as `cherry_read`'s `messagesResumeCursor` — and
  a v1 list token, which v0.1.6 issued under `cursor:` — are refused locally,
  naming the mistake, instead of being forwarded to the desktop.
- **Both faces bound the token they accept** (#74): `MAX_RESUME_TOKEN_CHARS`
  (4,096) is enforced by the parser and declared as `maxLength`, so an over-long
  string is refused by its length instead of being carried to the peer.

## v0.1.6 (2026-10-19)

The follow-up to v0.1.5: a list walk's stop point became a resume INPUT, and
the tool declarations now say what their answers actually carry.

### Added

- `feat(tools)`: a truncated `cherry_agents` / `cherry_sessions` /
  `cherry_workspaces` / `cherry_interactions` answer now carries `resumeCursor`,
  and the same tool accepts it back as `cursor` — a history longer than the
  1000-item ceiling is walked in successive answers (`limit` then bounds one
  answer), the round trip the message face already had (#65). The token is bound
  to (method, device, filters): replaying it against another query is refused
  locally, before any RPC, because the peer's page position is opaque and would
  otherwise read the wrong slice silently. The raw peer `nextCursor` is no
  longer exposed; it was never an input.

### Changed

- The tool declarations describe their real answers: `cherry_events` returns
  `{events, nextCursor}` (that cursor is the ack cursor to pass back), and list
  answers report `truncated` / `truncationReason` (#64).
- The install instructions lead with the npm package; the GitHub tag stays as
  the source channel (#59).
- The release documentation names the three steps that fail silently — staged
  publishing, both README pins, and the version-independent release asset
  (#61) — and the `prepublishOnly` description now names `npm pack --dry-run`
  (#63).

## v0.1.5 (2026-10-19)

The 2026-10-19 batch: eight issues merged after the v0.1.4 tag — bounded wait
answers and list walks, a resumable read and a read cache, plus the field
follow-ups the surrounding reviews left behind.

### Added

- `feat(tools)`: `cherry_read` takes an optional `messagesResumeCursor`, the stop
  point a truncated read returned — the older messages cut by an
  `aggregate-bytes` (or `limit`) stop are now reachable through the tool instead
  of only on the desktop (#26). From a resume point, `limit` bounds how many
  messages one answer carries, so a long history is walked in successive answers.
  The token from the terminal/timeout/idle aggregate (`cherry_send(wait: true)` /
  `cherry_wait`) is accepted by `cherry_read` too.
- Resume tokens whose anchor message is no longer in the history fail with an
  error naming the message id, and an anchor scan is bounded by
  `MAX_ANCHOR_SCAN_PAGES` (500 pages) — both loud, never an empty page presented
  as "no older history".
- `feat(tools)`: a read cache for message part LISTS (#15). The
  `agent.parts.list` result — the raw part records plus the walk's verdict — is
  held per message and reused while `agent.messages.list` still reports the same
  revision, so a repeated read of a quiet session costs no `agent.parts.list`
  RPC for an unchanged message; the terminal/timeout/idle aggregates share the
  same cache. A hit still re-projects the records: every externalized `{ref}` is
  re-fetched through `agent.content.read` and sha256-verified on every read, so
  the cache never serves unverified bytes and a tampered content store still
  fails the read. What it saves is the list walk; what it holds is the part
  RECORDS (the resolved `{ref}` text is never retained, though inline part text
  is). Entries are never held for a row with no revision, for a TRUNCATED parts
  page (a circuit-broken walk must be retried), or above either byte bound (1
  MiB per entry, 32 MiB per device — an entry that cannot fit the device budget
  is refused whatever the entry cap says). Eviction is FIFO, a refresh keeps the
  entry's insertion position and makes room for its GROWTH, and each evicting
  insert warns once naming only the device and the count; the entries are
  dropped with the device's session caches when it goes offline.

### Changed

- The `messagesResumeCursor` token SHAPE is now self-describing:
  `cursor:<peer position>` (the whole collected window was consumed) or
  `after:<messageId>` (the walk stopped inside that window, where the peer's
  page position would skip trimmed messages). The previous raw peer position
  (`"20"`) is no longer emitted, and a token not carrying one of these two
  prefixes — including a raw peer position — is refused locally before any
  device work. The peer's cursor format is never parsed or validated, because a
  malformed cursor is silently swallowed by the real desktop (it falls back to
  the newest page).
- `fix(tools)`: externalized `{ref}` assembly is bounded by ONE process-wide
  gate (#39). `MAX_EXTERNALIZED_BYTES` caps a single ref and its assembly peaks
  at ~3× that, so before this the process peak was that product times however
  many independent tool calls happened to be reading — with no number anywhere
  saying so. At most 4 refs are assembled at once now (the official client's
  read-concurrency policy), which makes the worst case `4 × 3 × 32 MiB`; the
  gate is FIFO with a direct slot hand-off, its release is idempotent, and a
  caller waiting for a slot honours the answer's time budget (it leaves the
  queue at its deadline, and a slot that frees after it is re-checked and
  passed on). The limit is an engine option (`contentReadConcurrency`), not a
  config key.
- The terminal/timeout/idle aggregate's mid-window byte stop now carries
  `messagesResumeCursor: "after:<lastReturnedId>"` instead of nothing, from the
  same helper the read face uses.
- A wait ANSWER is now **deadline-bounded** (#21). The aggregate behind
  `cherry_send(wait: true)` / `cherry_wait` receives one absolute deadline — the
  caller's window plus a tail of the same length, floored at 1 s and capped at
  15 s — and every request it issues is clamped to it: the rpc layer shortens
  the per-request timeout, the connection caps the reconnect wait by the
  remaining budget and refuses a replay once it has expired. Before this, each
  of the walk's ~30 requests could absorb another `transportRetryWaitMs` (5 s)
  under a flapping link, so a 1 s window could answer ~150 s late — the shape
  #3 fixed, still present on this path. A spent budget now STOPS the walk and
  returns the content already read with `messagesTruncationReason: "deadline"`
  (a message whose own parts were cut carries `partsTruncated: "deadline"`), and
  a request that hangs is cut at the budget instead of riding the 60 s default.
  The session snapshot each wait answer needs rides the same budget and now
  DEGRADES to the stub receipt (`aggregateError` + `guidance`) instead of
  rejecting the call, so a run's verdict and its identifiers survive a link that
  dies after the run settled.

### Fixed

- `fix(tools)`: `cherry_wait`'s idle precondition — the `agent.sessions.get`
  that decides whether anything is running — now rides an assembly deadline
  anchored at **tool entry**, so an idle wait on a flapping link is bounded by
  the caller's window instead of waiting out a reconnect plus a replay (5–10 s
  behind a 500 ms window). A spent budget **fails the call with guidance**: the
  run's state is UNKNOWN and a retry is the recovery, rather than returning a
  verdict it never learned. The idle answer's history walk keeps its own anchor
  after the snapshot, so a slow-but-successful snapshot cannot squeeze the walk
  to nothing (#51).
- `fix(http)`: an IPv6 `--host` bind is folded into the trust fence as a
  PARSEABLE authority (`fe80::1` → `[fe80::1]`), so a browser on that LAN bind is
  admitted instead of the deployment silently falling back to loopback only. The
  normalization brackets IPv6 literals once, leaves IPv4/DNS entries untouched,
  and does not relax the fence (the bare spelling is still refused); zone-scoped
  literals still parse to nothing (#9). The `scopeHttpApi` fixture no longer
  hands the injected callback a `webRuntime` payload that no host generation can
  produce.
- `test(connection)`: the two promises a test started and never awaited are now
  settled deterministically and ASSERTED (#43) — the abandoned handshake must
  REJECT, and the never-answered ping is released by `close()` with a classified
  error inside the test instead of waiting out the 60 s client default behind a
  `void ... .catch()`.
- `fix(tools)`: a list page whose `items` is not an array — wrong type, or
  absent — is refused as a protocol violation instead of being read as an empty
  page (#46). On a terminal page (`nextCursor: null`) that used to answer
  `truncated: false` over a hole; mid-walk it skipped a whole page with not even
  the non-record warning (there was no array to count drops against). The
  diagnosis names the SHAPE it got (`missing`, `null`, `string`, …), never the
  payload, and the refusal applies to EVERY page, not only the last one.

## v0.1.4 (2026-10-18)

The 2026-10-18 UltraReview batch: eleven fixes and hardening merged after the
v0.1.3 tag, closing all 37 adjudicated findings of the v0.1.3 review round.

- `fix(connection, rpc)`: a write that fails on a dying socket is classified as transport loss instead of an opaque RPC error; reads replay once, commands never (#37).
- `fix(tools)`: `cherry_read` is bounded by an output budget (`AGGREGATE_BYTES`, 256 KiB) at message boundaries, with `truncationReason: "aggregate-bytes"` — raising `limit` no longer buys round trips that end at the same ceiling (#38).
- `fix(connection)`: `agent.content.read` is paced on its own 256/s tier, so a multi-slice walk no longer queues behind unrelated RPCs on the shared 32/s tier (#40).
- `fix(tools)`: externalized content requires the ref and slice digests to AGREE and decodes as fatal UTF-8 — a mismatched or undecodable part becomes `unavailable` instead of silently wrong text (#36).
- `fix(tools)`: `messagesResumeCursor` / `partsResumeCursor` are documented and tested as STOP POINTS, not inputs; no tool accepts a history-walk cursor (#35).
- `fix(tools)`: device-selector documentation matches prefix resolution; recovery semantics for lost subscriptions are spelled out in the tool schemas (#33).
- `fix(deps)`: the lockfile's version fields agree with their resolved tarballs, enforced by a contract assertion so a mirrored lock cannot slip through (#41).
- `fix(connection, tools, deviceStore)`: the v0.1.3 review's P3 tail (group B) — empty-selector resolution, a dead replay-epoch check, deterministic reconnect backoff, `DEFAULT_TIMEOUT_MS` raised 30 s → 60 s to align with the protocol's `remoteLimits.idleMs`, and a malformed list page that no longer answers as if it were complete (#45).
- `test(loopback)`: the fake peer's lifecycle seams are hardened and residual sleeps removed (#44).
- `docs`: the engineering ledger moved to `AGENTS.md`; the READMEs are slimmed to the user-facing surface (#42).
- `fix(tools)`: the engine's three session caches are bounded at 256 entries per device each, evicting the oldest on insert, and a device's caches are now invalidated when its pairing stops being good — a refused `authenticate` (`GRANT_REVOKED` / `UNAUTHENTICATED` → `offline`) or an `identity-mismatch` — instead of only on `cherry_unpair`.
- `fix(tools)`: a refused `agent.subscriptions.ack` in `cherry_events` re-ensures that session in the background; the delivered events are still returned, and the log line is no longer the only outcome.
- `chore(release)`: `CHANGELOG.md` added (this file), and `prepublishOnly` now ends with `npm pack --dry-run` so the publish path always prints the file list it is about to ship.

## v0.1.3

Resilience against field-reported failures. Five fixes on top of v0.1.2, all
from the 2026-10-17/18 field run.

- List walks accept the desktop's legal empty pin→entity transition page: a page with zero items and an advancing cursor is progress, not a peer fault. The no-progress guards (stuck cursor, empty-page run) are kept and pinned on both list faces.
- Device selectors resolve `deviceId` prefixes, and a miss answers `not-found` with the known ids instead of an ambiguity with no candidates. Read ordering documented with it: newest-first, `limit` drops the oldest.
- A link lost under an in-flight request is a classified, retryable `TransportLostError`, with ONE paced replay for reads. Cursor cycles are refused early, and one `{ref}`'s externalized content is capped at 32 MiB.
- Messages carry `incomplete`/`unavailableParts` when their own content could not be fully read, and every truncation verdict names which END it drops — the field misdiagnosis ("the run was interrupted") is no longer a plausible reading of a result.
- Test reliability: the in-loopback sleep(20) gate was replaced by an accepted-socket gate after it failed deterministically on a warm process.

Known limits: `truncationReason: "aggregate-bytes"` did not exist yet, so an
oversized `cherry_read` could still reach the MCP output boundary; the
history-walk stop-point cursors are documented but not yet accepted as inputs.

## v0.1.2

DSH 0.2.1 compatibility.

- The HTTP API face (and the settings page's backend) mounts again under DSH 0.2.1: `webServer`-only injection, with trusted hosts resolved through `ctx.get` (`webRuntime` → `webStartup`, listener bind folded in as a bare hostname).
- `engines.dsh` declares `>=0.2.0-rc.2 <0.3.0-0`, so the compatibility gate has something to enforce — the 0.3.0 prerelease family is refused until re-evaluated.
- README install pins follow the tag.

Known limits: the pacing tiers still share one budget, and an oversized list
record can still kill a session (byte-safe page clamps landed later).

## v0.1.1

Bridge fixes for the first field report (issues #1–#3).

- Send admission self-heals a stale `expectedIdleRevision`: one re-baseline through `agent.sessions.get`, then exactly one retry, so a permanently-blind event buffer can no longer cause a permanent CONFLICT.
- The events baseline cursor is servable until events are actually dropped; a cursor at an advanced boundary is still refused, with the boundary reported for the rebuild.
- Run-scoped terminal aggregates are bounded (`TERMINAL_AGGREGATE_MESSAGES`, 20) and deadlines are monotonic, so a clock step can neither extend nor cut a wait; a timeout answers with partial content and a heartbeat taken from the event buffer (zero round trips).
- README install pins follow the tag.

## v0.1.0

First public release.

- Pairing from an invitation payload, with the six-digit verification code surfaced before the terminal state.
- The fourteen `cherry_*` tools over the Cherry Studio remote transport: devices, agents, workspaces, sessions, read, events, create, send, wait, interactions, respond, cancel, pair, unpair.
- A settings page (React/Vite bundle in `lib/`) for device maintenance, pairing and scope, plus the `/cherry-remote/api` HTTP face.
- Per-workspace tool scope with a fail-closed default — nobody gets the tools until a workspace is ticked — and tool-only gating, so the settings page can always be used to rescue an excluded workspace.
- Byte-safe page clamps derived from the protocol's 64 KiB record budget, a 10,000-page backstop on every aggregate walk, and pacing at half the desktop's own rate allowances.
- Bilingual READMEs, MIT licence, and GitHub as the canonical home.

Known limits: no replay of a read whose link dies mid-flight; a stale
`expectedIdleRevision` could cause a permanent CONFLICT (fixed in v0.1.1); a
large `cherry_read` could return an unbounded aggregate; no changelog existed
before this file.
