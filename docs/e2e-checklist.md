# dsh-cherry-bridge — 发布前手动 E2E Checklist

本清单是 M4 手工 E2E 的**唯一权威文档**（spec §7-4）。自动化套件覆盖不到
「真实 Cherry Studio 桌面 + Electron 端人工批准」这一环，因此每次发布前必须由人工
逐条走完。

清单分为两部分：

1. **契约六项差异逐条核验**——与 `src/diagnostics.ts` 的
   `CONTRACT_DIFFERENCES` 常量表**同源**：每一节给出该表的 `id`、`title` 与
   `checklistStep` 原文，并由 `tests/contract/contract.test.ts` 的 ⑦ 断言
   「文档逐条覆盖、且与自动化断言同一清单」。**改动差异清单 = 同步改本文件**，
   否则测试红色。
2. **真机主流程**——配对 / 发送 / 交互应答 / 断连恢复 / 多设备并存 / 工具启用范围（`/scope`）/
   语言切换与降级 / **实验性子智能体（§H，默认关闭的功能必须在真机上走一遍打开→使用→关闭）**。

> 准备：一台安装了 Cherry Studio 桌面的机器（与被测 DSH 同局域网），
> 桌面端打开「手机遥控电脑」（旧版「设置 → 设备互联」）并展示配对二维码；DSH 侧以插件方式装载
> `dsh-cherry-bridge`（`dsh plugin --profile <name> add dsh-cherry-bridge`，
> 或 profile 手工加行 + `cordis.patch.yml`）。
>
> **插件安装或更新后，先重启 DSH（或等价地重载插件）再开始**：宿主只在启动 / 重载时加载
> 插件构建，未重载前跑出来的现象属于旧构建。第二部分 F 节把这条写成了硬前置（步骤 0）。

---

## 第一部分：契约六项差异逐条人工核验

### 1. `connection-closed-not-sent` — connection.closed is never sent by the real peer

**真实对端行为**：桌面以**套接字 close code**（1000/1011/1013）终止会话，从不发送
`connection.closed` 通知。该帧在 schema 中仅作为 notification 形状存在——它不在
`connectionMethods`/`pairingMethods` 中，因此没有任何请求面会产生它。

**手动核验步骤**（与 `CONTRACT_DIFFERENCES[0].checklistStep` 同源）：

- [ ] connection-closed-not-sent: with a real desktop connected, force a link drop (disable the desktop's Wi-Fi or quit Cherry Studio) and confirm the plugin logs a socket-close/reconnect path and NOTHING resembling a received `connection.closed` notification.

**期望**：日志出现断连/退避重连路径；**不出现**任何「收到 `connection.closed`」字样。
若真出现，说明服务端新增了该通知 → 回归 `tests/contract/contract.test.ts` 相应断言。

---

### 2. `approval-card-not-realtime` — Approval cards are not delivered in real time by the real stream

**真实对端行为**：审批/提问卡被**持久化**，`agent.interactions.list` 是应答资格快照的
**权威来源**；实时 `interaction.updated` 流是**加速器/保鲜器**——它让插件不必为每张卡都
回查一次，但**不保证**送达，也不构成资格依据。任何一张卡都必须仅凭 list 快照可应答。

**上游实证**：2.1.9 之前，桌面的通知发送链会被一次失败**永久毒死**——`RemoteConnection.send()`
把可 rejected 的 Promise 直接存回链头，此后该连接上的 `interaction.updated` 等通知静默停发，
而请求-应答不受影响（应答不走这条链）。2.1.9 由 PR #22593 修复。这就是「实时流只是加速器、
list 快照才是权威」的实证来源：一条健康的连接随时可能不再推送任何通知。

**手动核验步骤**（与 `CONTRACT_DIFFERENCES[1].checklistStep` 同源）：

- [ ] approval-card-not-realtime: trigger a tool call on the real desktop that raises an approval card; confirm `cherry_interactions` finds it through `agent.interactions.list` even when no `interaction.updated` event arrived, and that `cherry_respond` still accepts the listed snapshot.

**期望**：即使没有收到 `interaction.updated`，`cherry_interactions` 仍能列出该卡；
`cherry_respond` 用列表快照（revision/executionId/inputDigest 三元组）成功应答。

---

### 3. `rate-limit-terminates-session` — Over-limit rate limiting is generation-dependent: a whole-session 1011 close (≤2.1.6) or a per-request refusal (≥2.1.7)

**真实对端行为**：≤2.1.6 超过桌面每套接字预算（64 req/s 共享、512 req/s 内容）会以 close
code **1011 终止整条会话**；≥2.1.7（PR #21687）共享额度改为 256 req/s，超限只拒绝**该条**
请求（`RATE_LIMITED` + `retryAfterMs`），会话存活。

**手动核验步骤**（与 `CONTRACT_DIFFERENCES[2].checklistStep` 同源，逐字一致）：

- [ ] rate-limit-terminates-session: on a ≥2.1.7 desktop, raise `rateBudgetPerSecond` (or use an unpaced probe) and drive a burst above the allowance; confirm each over-budget request is refused with `RATE_LIMITED` + `retryAfterMs` while the session stays live, a refused READ succeeds after ONE replay, and a refused COMMAND surfaces as a verdict and is not replayed. On ≤2.1.6, the same burst closes the socket with 1011 (state offline, backoff restart).

**期望**：按对端版本二选一命中；两种形态都**不出现**未分类的 bare channel-closed 文本。

---

### 4. `execution-terminal-no-interrupted` — The real agent journal never produces an `interrupted` execution terminal

**真实对端行为**：`agentJournal` 的执行终态只有 `completed` | `failed` | `cancelled`。
schema 已允许 `interrupted`，所以客户端**必须**处理，但当前服务端不会为执行产生它。

**手动核验步骤**（与 `CONTRACT_DIFFERENCES[3].checklistStep` 同源）：

- [ ] execution-terminal-no-interrupted: run several real turns (including a cancelled one) and confirm every observed `execution.updated` terminal is completed/failed/cancelled; treat any `interrupted` as a protocol change worth reporting, not as expected noise.

**期望**：多次真实跑批（含一次取消）后，观察到的终态全部落在三值内。
一旦出现 `interrupted`，按「协议已变更」上报，而非当作正常噪声。

---

### 5. `command-receipt-can-be-interrupted` — A command receipt status may be `interrupted` (a different dimension)

**真实对端行为**：命令回执的 `status` 枚举为
`accepted | applied | rejected | interrupted`；其中 `interrupted` 表示
**命令结果未定**。它与「执行终态」是**两条不同的维度**，调用方不得混为一谈。

**手动核验步骤**（与 `CONTRACT_DIFFERENCES[4].checklistStep` 同源）：

- [ ] command-receipt-can-be-interrupted: after a send the plugin reports as undetermined, query the command (or re-issue the same commandId) and confirm an `interrupted` receipt is passed through as an undetermined outcome, NOT reported as a finished run.

**期望**：`interrupted` 回执被**原样透传**为「结果未定」，
**不得**被报告为一个已完成的 run。

---

### 6. `resource-exhausted-receipt-cap` — RESOURCE_EXHAUSTED on the receipt dimension is a rejected receipt, not a dead link

**真实对端行为**：当对端命令/回执容量耗尽，命令以**被拒回执**返回
（`error.reason: "RESOURCE_EXHAUSTED"`），**会话本身保持健康**。
（订阅维度——`agent.sessions.subscribe` 超上限——是另一个注入例，由 Task 7⑨ 锚定。）

**手动核验步骤**（与 `CONTRACT_DIFFERENCES[5].checklistStep` 同源）：

- [ ] resource-exhausted-receipt-cap: force the real desktop into receipt exhaustion (repeat commands until it refuses) and confirm the plugin surfaces a structured rejected receipt with `RESOURCE_EXHAUSTED`, keeps the connection up, and does not crash.

**期望**：结构化被拒回执（`status: rejected` + `error.reason: RESOURCE_EXHAUSTED`）
抵达调用方；连接**保持 `connected`**；进程不崩溃。

---

## 第二部分：真机主流程

### A. 配对

- [ ] 桌面端打开「手机遥控电脑」→ 点「配对手机」（旧版入口：「设置 → 设备互联」；更早版本按钮为「配对设备」），屏幕上只显示**二维码**（界面本身不显示配对信息）。
- [ ] 用微信或浏览器**扫码**，确认扫码后的页面里显示配对信息（地址/端口/一次性邀请）。
- [ ] 把该页面里的配对信息复制到设置页向导（或 `cherry_pair` 的 payload 参数）并提交。
- [ ] **双向核对 6 位验证码**：`cherry_pair` 结果与设置页均醒目展示该码，人工与桌面端比对一致后再在桌面端批准。
- [ ] 批准后设备档案落盘：`deviceId` / `desktopIdentity` 为**已批准分支**的值（非 claim 回执值），`grants` 仅 `agent`。
- [ ] 档案文件权限为 `0600`，`accessToken` 不出现在任何日志或 UI 回显中。
- [ ] 桌面端拒绝该请求 → `cherry_pair` 返回 `rejected`；让邀请过期 → 返回 `expired`。

### B. 发送

- [ ] `cherry_sessions` / `cherry_agents` / `cherry_workspaces` 列出真实数据。
- [ ] `cherry_send` 向真实会话发送文本，`wait: true` 收敛到终态并返回助手文本。
- [ ] `cherry_send` 带 `attachments` 发一张本地图片到真实会话（`text` 可留空）。**期望**：
      桌面聊天里出现该附件且能打开；结果回显 `{filename, mediaType, byteLength, uploadId}`。
      再用一个 <2.1.5 的桌面（或模拟无 `agentUploadsVersion` 的 hello）重试：返回
      `unsupported`，且没有 `agent.uploads.*` 请求。
- [ ] 长回复（>4096 单元）经 `{ref}` 外置，聚合结果仍包含完整文本。
- [ ] `cherry_read` 能按 messageId 读到该轮消息与 parts。
- [ ] `wait: false` 立即返回命令回执，随后 `cherry_wait` / `cherry_events` 能续查到同一终态。
- [ ] 长回答（事件流超过 256 KiB，约 30 小节的一次长输出）时 `wait: true` 仍在终态后立即返回 `completed`；期间每 5 s 采一次 `GET /diagnostics` 的 `sessions[].cursor.seq`，确认它没有停住（修复前会冻结在窗口处，最终报 `timeout`）。
- [ ] 同 `commandId` 同参重发 → 返回**同一回执**（幂等）；异参重发 → `IDEMPOTENCY_CONFLICT` 透传。

### C. 交互应答

- [ ] 触发需审批/提问的工具调用，`cherry_wait` 在软终态提前返回并标注交互 kind。
- [ ] `cherry_interactions` 列出待答项（已答项被客户端过滤掉）；**资格以 `agent.interactions.list` 为准**——即使一张 `interaction.updated` 都没收到，列出的卡仍可 `cherry_respond` 成功（实时流只是加速器，不是资格依据）。
- [ ] 批准（approve）→ 回执 `applied`，随后 `cherry_wait` 恢复等待到真实终态。
- [ ] 提问卡缺键回答 → 回执 `rejected` + `CONFLICT`，**无部分提交**；对提问卡 approve → `CONFLICT`（"Question requires answers"）。
- [ ] 拒绝（deny）→ 回执 `applied`。**运行是否继续要实测**：源码 `AiStreamManager.resolveToolApproval` 对拒绝发出 `tool-output-denied` 而流不中断，`agentJournal` 只把 `paused`（用户中止）映射成 `cancelled`，所以预期是**继续**到真实终态；若真机上观察到 `cancelled`，说明这条源码路径不覆盖该卡种，请记下来。
- [ ] `cherry_cancel` 带 `expectedExecutionId` 成功取消活跃执行。

### D. 断连恢复

- [ ] 断开桌面网络/退出桌面 → 插件转 `offline` 并按退避重连（日志为 warn 级）。
- [ ] 恢复网络/重启桌面 → 自动重连 + 重新认证成功，状态回 `connected`。
- [ ] 重连后**订阅恢复**：既有会话按最后游标重新订阅，不漏不重（`cherry_events` 续读一致）。
      **判别点**：断连期间跑完的那一轮，重连后 `cherry_wait` 必须答出它**真实的终态**，
      而不是 `timeout` —— 只拿到 checkpoint 的订阅收不到已经发生过的终态事件（#369）。
- [ ] 断连期间调用工具 → 结构化错误 `{device, state}`，**且不触发隐式重连轰炸**。
- [ ] 桌面端侧删除本设备（GRANT_REVOKED 面）→ 状态 `offline` 并提示重新配对。
- [ ] 桌面端把连接数打满（1013）→ 与 1011 走同一断线/退避判定路径。

### E. 多设备并存

- [ ] 配对第二台桌面，`cherry_devices` 同时列出两台及其独立状态。
- [ ] 两台设备的连接、订阅、游标**互不串扰**（对 A 的操作不影响 B 的状态与缓存）。
- [ ] 设置页同时渲染两张设备卡片，状态灯随各自连接独立变化。
- [ ] 停用其中一台 → 该设备转 `disabled` 且套接字被断开；再启用 → 从档案重建连接。
- [ ] `cherry_unpair` 移除一台 → 另一台连接与订阅不受影响。
- [ ] 设置页「忘记 / 恢复」：对某台设备的一个候选地址点「**忘记**」→ 该地址从「地址」行消失、
      出现在「**已忘记地址**」行；`GET /devices` 的 `forgottenHosts` 含它，且**重启桌面或重连后
      该地址不会被自动学回来**（`cherry_devices` 的 `action: "forget"` 是同一个写入）。
      点「**恢复**」→ 标记消失，桌面下次广播该地址时重新加入；只剩最后一个候选地址时点「忘记」
      → 页面显示「不能忘记最后一个候选地址」而**不是** `last-address:` 前缀的服务端原文。
      另外核一条**冻结**规则：打开「地址维护」后，卡片上的「忘记 / 恢复」应变为**不可点**——那是
      因为该表单整体替换 `hosts`，它的草稿不会被卡片重新播种，编辑器开着时点「忘记」会被下一次
      「保存地址」连同标记一起覆盖掉；关掉编辑器即恢复可点。

### F. 工具启用范围（`/scope`）

> **宿主前提。** 插件要求 dsh-tools ≥0.3.0-rc.1（`tools.include`）：16 个工具注册进宿主 registry，
> 可见性按每个 Agent 的 `set` 判定；保存后该 Agent 的下一次步骤即可调用。转录是否提示工具列表变化
> 由宿主决定，下面的核验以「下一轮能否调用」为准。

> **步骤 0（前置）：先重启 DSH。** 插件安装 / 更新后，宿主只有在**重启**（或等价地重载插件）
> 之后才加载新的构建；未重启前，下面每一步都可能表现为「范围没生效」——那是旧构建仍在跑，
> 不是缺陷。F 节的全部步骤都以「宿主已加载本次构建」为前提。

**准备**：① 确认作用域文档**不存在**：`<dataDir>/scope.json`（默认
`$DSH_HOME/cherry-remote/scope.json`）——「默认谁都不给」只在文档缺失时成立，已存在就先删掉它；
不方便删文件时有一条等价路径：在面板里把勾选**全部取消**、模式切回**「仅选定工作区」**并保存。
两条路径的差别**只在 `revision`**：删掉文件后它从 `0` 起算，而在面板里清空会**先 +1**
（文档已存在，这次保存就是一次写入）——所以下面步骤 1、2 对 `revision` 一律按
「**当前值**」和「**当前值 + 1**」核验，不写死数字；② 一个要勾选、且**可以删掉**的工作区
**W1**（步骤 6 会真的把它删掉），其中有一个**保持开着**的会话；③ 一个不勾选的工作区
**W2**（含一个会话）；④ 一个**没有工作区**的会话——`cwd` 不属于任何已注册工作区，最省事的造法是：
注册一个临时工作区 W0 → 在其中建一个会话 → 删掉 W0（该会话转入「未分组」，D7 的判定对象就是它）。
面板入口：设置页 →「**Cherry 互联**」→「**启用范围**」。`curl -s
http://127.0.0.1:23023/cherry-remote/api/scope`（宿主换过端口就换端口；curl 不带 `Origin`，走
信任 fence 的放行分支）应返回 `host.state: "ready"`、`host.capable: true`、`host.degraded: []`。

- [ ] **1. 默认谁都没有工具**：打开「启用范围」面板。**期望**：模式停在
      **「仅选定工作区」**、工作区复选框**一个都没勾**，面板显示空态句
      「尚未启用任何工作区——此状态下 cherry_* 工具不会出现在任何会话里；勾选后对应工作区的
      会话（含进行中的）即可使用。」；`GET /scope` 返回
      `"scope":{"mode":"selected","workspaceIds":[],"revision":<当前值>}`——本步只核验 `mode`
      与 `workspaceIds`；`revision` 按准备①的两条路径可能是 `0`（删掉了文件）、`1`（在面板里清空过）
      或**更大**（此前保存过若干次，每次 +1），**记下实际读到的这个当前值**，步骤 2 要用它。
      在 W1 的会话里要求 agent 调用 `cherry_devices`：**期望**它没有这个工具——转录里不出现任何
      `cherry_*` 工具调用与结果。
- [ ] **2. 勾选一个工作区并保存**：在面板里勾选 **W1**（复选框的无障碍名是「标题 路径」），
      点「**保存启用范围**」。**期望**：出现「保存成功。」；「当前 revision：」由**步骤 1 记下的
      当前值**变为**该值 + 1**；`GET /scope` 的 `scope.workspaceIds` 包含 W1 的 id、
      `scope.revision` 为**该值 + 1**、`staleWorkspaceIds` 为 `[]`。
- [ ] **3. 进行中的会话在下一轮拿到工具**：**不要**关掉 W1 的那个会话（也不需要新建会话、不重启
      DSH），直接向它发**下一轮**消息（例如「用 cherry_devices 列出设备」）。**期望**：
      工具表不重装；以 `cherry_devices` **真的被调用**、返回设备列表为准（转录是否出现工具列表
      变化提示由宿主决定）。
      **这一步没通过时先分清三种成因**：(a) `GET /scope` 的 `host.state` 不是 `ready`
      ⇒ 能力闸门没开（`pending` 见步骤 7，`unsupported` 见 README「启用范围」）；(b)
      `pathUnmatched` 里出现该会话的 `agentId` ⇒ 该会话 `cwd` 规范化后对不上任何已注册工作区
      （拼写不同 / 符号链接 / 该目录确实未注册，三者在此不可区分）——这是**已知且已被记录**的
      成因，不是范围功能失败；(c) 两者都不成立而模型仍说没有这些工具 ⇒ 可能是上游 `allow` 型
      过滤（例如子代理的 `toolFilter`）把它们整体遮蔽了，那是**接受的行为**：本插件只保证
      **自己未遮蔽**（见 README「启用范围」）。
      **只有「必须新建会话才生效」才是这一条的回归**（D10/B4）。
- [ ] **4. 取消勾选即时消失**：回到面板取消勾选 W1，再点「保存启用范围」。**期望**：保存成功、
      「当前 revision」再 +1；**同一个**进行中的会话在**下一轮**就看不到这些工具，再次要求它调用 `cherry_devices` 不再可用。同样**不需要**重启
      或新建会话；若必须重启才消失，是 D10 的回归。
- [ ] **5. 没被勾选的两种会话始终没有**：重新勾选 W1 并保存。**期望**：**W2** 的会话（已注册但
      没勾选）与那个**没有工作区**的会话，在 `selected` 模式下**始终**没有 `cherry_*`——即使勾了
      别的（甚至全部）工作区、即使新建会话也一样（「不在范围即不进工具表」与 D7 的 fail-closed）。
- [ ] **6. 删除一个已勾选的工作区 ⇒「已失效」+ 一键清除**：保持 W1 被勾选，在 DSH 的工作区列表里
      对 W1 选**「删除工作区」**（把该工作区从注册表移除；文件夹与会话记录保留，其会话转入
      「未分组」）。**注册表列表只在插件重算时重新读取**（删除工作区本身不触发重算），所以先让它
      重读一次：在面板里点一次「保存启用范围」（`PUT` 会推动一次重算）——重算是异步的，
      等一两秒。再重新打开（或刷新）设置页的
      「启用范围」面板。**期望**：面板出现**「已失效（工作区已删除）」**分组，逐条列出该 id，并
      提供「**清除已失效选择**」按钮；点它 ⇒ 保存成功，回显「保存成功，按服务端修剪清除了失效
      选择：<id>。」；`GET /scope` 的 `staleWorkspaceIds` 回到 `[]`、`workspaceIds` 不再含该
      id、`revision` 再 +1。
      **这些 id 由一次保存（`PUT`）修剪，不是校验失败**：面板**不得**出现 `invalid-scope` /
      「校验失败」类提示；「清除已失效选择」就是一次保存，是清除它们的**唯一**路径。
      **修剪用的是插件最近一次重算读到的列表**：所以「删完工作区马上保存」可能返回 `pruned: []`
      且 id 仍在文档里——那不是缺陷，等重算完成后再保存（或点那个按钮）即可修剪。
      删掉 W1 后，它原来的会话已不属于任何已注册工作区 ⇒ 从那一轮起这些工具对它也不可见
      （与步骤 5 同一条 D7 语义）。
- [ ] **7. 宿主能力 `pending` ⇒ 只有中性提示**（人为制造，本节唯一需要改源码的一步）：
      `pending` 的定义是**注入回调尚未到达**，所以要临时让这次 `ctx.inject` 永不成立：把
      `src/toolScopeHost.ts` 的 `INJECT_KEYS` 追加一个宿主不会提供的服务名，例如
      `['agents', 'workspaceRegistry', 'scope-probe-never-arrives']`（`ctx.inject` 只在列表里
      **每一个**键都可用时才回调），跑 `npm run build`，重启 DSH。
      **注意**：只把 `'agents'` 从这份列表里**去掉**是**反**效果——列表短了，回调反而会在
      `workspaceRegistry` 就绪时立刻成立，宿主会带着一个空的 live agent 列表进入 `ready`
      （于是没有任何限制层被装上，而 `host.state` 根本不是 `pending`）。
      **期望**：面板顶部**只**出现中性等待提示
      「宿主服务挂载中，稍后自动就绪；此期间的配对与设备管理照常可用。」，**不得**出现「宿主不
      支持」类措辞；`GET /scope` 的 `host.state` 为 `"pending"`、`host.capable` 为 `false`；
      **保存不因 `pending` 被禁用**（禁用保存的三个来源是 `unsupported` / `scope-version` /
      `workspace-list` 降级，`pending` 不在其中），配对与设备管理照常可用（D9）。
      **实验后必须还原**：`git checkout -- src/toolScopeHost.ts && npm run build`，再重启 DSH，
      并确认 `host.state` 回到 `ready`（这次实验的改动**不要**提交；还原后 `git status` 应干净）。
- [ ] **8.（可选）`全局` 模式**：面板切到「**全局**」并保存 ⇒ **所有**工作区（含没有工作区的
      会话）都能拿到这些工具，面板显示「当前为全局模式：这些工具在所有工作区都可用；下面的勾选
      仅在切到「仅选定工作区」后才生效。」；此时勾选 / 取消勾选**不参与判定**。切回
      「仅选定工作区」并保存 ⇒ 判定立刻回到勾选集合。

### G. 语言切换与降级

- [ ] **1. 切语言三处无需刷新跟随**：在宿主 General 设置里切换界面语言（中 ↔ 英），核对
      **导航标签 / 页面正文 / 插件列表的标题与描述**三处都**无需刷新**跟随新语言。插件列表的
      标题与描述由宿主直读 `locale/{en,zh}.json`（`meta.title` / `meta.description`）；
      导航标签与页面正文由设置页自身的字典渲染。**期望**：三处同时切换；插件列表行**不得**
      回退成包名 `dsh-cherry-bridge`（那是 `locale/*.json` 缺失或未被通配导出放行时的静默
      降级形态）。
- [ ] **2. 英文界面遇服务端中文 message/reason**：英文界面下遇到服务端返回的中文
      `message` / `reason`（例如作用域降级原因、配对失败文案）时，按**已知折中**判定——
      服务端自己产出的散文**原样透传不翻译**（见设计 §9 第 1 项），**不算失败**；只有当
      **本插件自己的文案**（导航标签、页面正文、插件列表标题/描述）没有跟随语言时才判失败。

### H. 实验性子智能体（0.3.0 起）

> **为什么这一节存在。** 0.3.0 的整个功能默认关闭，于是从设计到发布评审**没有人真的把开关打开过**——
> 而 `ctx.subagents` 的探针在真机上会抛错，开开关即让 `apply` 失败、14 个工具与设置页一起消失
> （#246）。这一节就是那个缺口：**默认关闭的功能必须在真机上走一遍打开→使用→关闭**，否则它
> 只是"在环回测试里能用"。
>
> **步骤 0（前置）：先重启 DSH。** 与 F 节同一条硬前置——工具在装配期注册，插件不热重载。
>
> **准备**：一台已配对的桌面（A 节已通过），桌面上有一个可用的 Cherry agent（记下 `agentId`）、
> 一个已注册工作区 id。`GET /cherry-remote/api/subagent` 应返回
> `"status":{"state":"pending","reason":{"code":"disabled"}}`。

- [ ] **1. 打开开关，状态真的到 `ready`**：设置页「实验性子智能体」→ 勾选启用、填 `device` /
      `agentId` / 工作区 → 保存 → **重启 DSH**。再读 `GET /cherry-remote/api/subagent`。
      **期望**：`"status":{"state":"ready","reason":{"code":"ready","providerName":"cherry","toolName":"cherry_subagent"}}`。
      **这一条是本节的要害**：`state` 停在 `unsupported` 说明宿主没提供 `subagents` 服务；
      停在 `pending` 说明注入没到；`failed` 说明配置不可拨——三种都不是 `ready`，都必须当场查清，
      **不许带着"反正默认关闭"放过**。同时确认日志里没有 `子智能体子系统不可用` 或
      `subagents 注入被宿主拒绝`。
- [ ] **2. 工具真的出现在模型可见列表**：在**已勾选**的工作区里开一个新会话，让模型列出可用工具
      （或直接看会话首轮的 tool 声明）。**期望**：`cherry_subagent` 在列表里。若 scope 未就绪
      （`pending` / `unsupported`），它不会在列表里（fail-closed）。
- [ ] **3. 委派一次真实任务并拿到文本**：让模型用 `cherry_subagent` 派一个自包含任务
      （例如"用一句话概括 /etc/hostname 的内容"），`prompt` 里写全所需信息。
      **期望**：工具**立即返回**（不是等到子运行结束）；随后运行时通知带来子运行的终态与文本。
      在桌面上确认**新建了一个会话**（标题取自 `label` 或任务开头），且该会话**看不到父对话**。
- [ ] **4. 子运行的失败分类会传到父侧**：让子任务触发一次失败（例如给一个 Cherry 侧会拒绝的
      prompt）。**期望**：父模型拿到的这次委派结果带一段 **`diagnostic` 文本**，里面**引用对端的
      reason**（形如 `the run ended failed: RESOURCE_EXHAUSTED — <对端原文>`），而不是只说
      "it failed"；结果本身**不得**包含 `details` / `failure` 这类不透明 blob。
      **注意观察对象**：委派的父侧拿到的是 seam 的结果（`output` / `diagnostic?` /
      `stopReason`），**不是** `cherry_send` 的 `executionError` 字段——那个字段只存在于
      `cherry_send` / `cherry_wait` 的回答上，由环回套件覆盖。
- [ ] **5. 子拒绝任务是"完成"而不是故障**：让子 agent 因角色边界拒绝任务。**期望**：`status` 为
      `completed`，拒绝文本就是输出；**不得**报成 `failed`。
- [ ] **6. 关掉开关后工具消失**：设置页取消勾选 → 保存 → 重启 DSH。**期望**：`cherry_subagent`
      不再出现在模型可见列表里；`GET /cherry-remote/api/subagent` 回到 `disabled`；
      其余 15 个工具、设置页、HTTP 面**全部正常**（这一步同时验证"关掉之后没有残留副作用"）。
- [ ] **7. 拒绝注入的宿主不会把插件拖垮**（可选，需要能构造的宿主）：在没有 `subagents` 服务的
      宿主上打开开关。**期望**：状态为 `unsupported`，插件其余部分正常，日志一条
      `子智能体子系统不可用`。

**本节不覆盖**（**不是通过**）：更高并发下的 Cherry 侧限流（只实测过 3 路）、
`subscription-lost` 的真机形态（环回已覆盖，真机需要能主动断订阅）、
`interrupted` 回执维度（#250 尚未实现）。

---

### I. 计划任务（`cherry_tasks`，0.4.1 起）

> **为什么这一节存在。** 这一面**没有 hello 能力位**（协议 0.8.0 只加了方法，没加位），所以
> "对端到底支不支持"只能**问一次**才知道；而判断错了的两种方式都不会在环回里暴露：
> 把老桌面判成不支持会白白丢掉功能，把不支持的桌面当成支持会让每次调用都失败。
> 环回假对端两种都能演，真机只能靠这一节。

**前置**：桌面端 **2.2.1 或更新**（`agentHandlers.ts` 从 2.2.1 起注册这五个方法；
2.1.10 及更早没有这一面）。桌面上至少要有一个**真的计划任务**，否则 `list` 返回空数组
——空数组是"支持且没有任务"，**不是**不支持。

- [ ] **1. 支持的桌面返回任务**：`cherry_tasks`（`device` 必填，其余默认）→ **期望**：
      `action: "list"`，`items` 里能看到那个任务的 `taskId`/`status`/`trigger`；
      **不得**返回 `unsupported`。
- [ ] **2. 详情与运行历史**：`action: "get"` 带 `taskId` → 期望多出 `prompt`/`timeoutMinutes`/
      `workspace`/`reuse`；`action: "runs"` 带 `taskId` → 期望 `items` 是该任务的运行记录；
      取其中一条的 `runId` 再 `action: "run"` → 期望单条运行详情。
      **判别点**：`prompt` 若是对端存成 `{ref}`，回答里应是 `{ref}` 而**不是**正文——
      本工具不取字节（取字节会让一次列表变成一次内容走查）。
- [ ] **3. 老桌面判 `unsupported`，而且只判一次**：在一台 **2.1.10 或更早**的桌面上调用。
      **期望**：`{"error":"unsupported"}`，`message` 里写明需要 2.2.1 或更新；
      再调一次**仍然**是 `unsupported`，且**只发了一次** `agent.tasks.list`
      （结论按连接记住；日志/抓包可见后续调用零请求）。
- [ ] **4. 重连后重新探测**：把那台老桌面升级到 2.2.1+，等连接重建（或 `cherry_devices`
      看它 `offline`→`connected`）→ 再调 `cherry_tasks`。**期望**：这次**真的发出**请求并返回任务。
      这一步验证的是"按连接记忆"没有变成"按设备记忆"。
- [ ] **5. 未知任务不污染能力判断**：`action: "get"` 带一个不存在的 `taskId`。
      **期望**：`NOT_FOUND` 一类的失败，**但**紧接着的 `list` 仍然正常（`get` 的失败不latch）。
- [ ] **6. 分页令牌跨过滤条件被本地拒绝**：`list` 带 `limit: 1` 拿到 `resumeCursor` 后，
      用**不同的** `statuses` 把它当 `cursor` 传回。**期望**：本地报错（"different filter set"
      一类），**零**新请求；同样的过滤条件传回则应正常续读。

**本节不覆盖**（**不是通过**）：任务的**写**操作（本工具只读，协议也没给创建/修改方法）、
`agent.tasks.content.read`（不取 prompt 字节）、多设备同时探测。

---

### 0.4.0（2026-11-14 · DSH profile `web` · 桌面端 ISV-ZYX 2.2.2）

> 本轮走查 0.4.0 的**主链路冒烟**：装机生效、按需连接、建会话、带附件发送、读回（含读图）。
> 桌面端版本由维护者告知（**2.2.2**）；协议里没有 app 版本字段，`connection.hello` 只广告能力位，
> 所以这一行是**转述**而非实测。0.4.0 的三处新路径（重连判别、上传续传、两种宿主模式）本轮
> **没有**构造出对应的故障，见文末。

| 项 | 结果 | 观测 |
| --- | --- | --- |
| 装机生效 | 通过 | 安装目录 `dsh-cherry-bridge` 为 `0.4.0`；`dist/index.mjs`、`dist/index.d.mts`、`lib/client.js`、`locale/zh.json`、`locale/en.json` 与 npm 已发布 tarball **逐文件 sha256 全同**（`a2402985…` / `7d0672a2…` / `34c46a65…` / `8fe01bf8…` / `a08bf83f…`）；包 mtime `11:33` 早于宿主 PID 1 启动 `17:58:46` |
| 离线设备的按需连接 | 通过 | `GET /diagnostics` 里该设备 `state: "offline"`；随后一次 `cherry_agents` 把它连上，返回 6 个 agent |
| `cherry_workspaces` | 通过 | 5 个注册工作区 + `systemWorkspace: true` |
| `cherry_create`（注册工作区） | 通过 | `status: "applied"`，`sessionId: 94d0b270…`，`historyRevision: 1794655513385` |
| `cherry_send` 带 1 个附件（77 B、**损坏**的 PNG） | 通过 | `status: "completed"`；回显 `{filename:"e2e-0.4.0.png", mediaType:"image/png", byteLength:77, uploadId:"4cd4f2ad…"}`；agent 回复「收到，共 1 个附件。」 |
| 读回损坏图片（`includeImages: true`） | 通过（**降级臂**） | 该 part 保留 `kind:"file"` / `name` / `byteLength:"77"`，多出 `unavailable:"Unsupported or malformed image data."`，消息 `incomplete: true`、`unavailableParts: 1`；同消息的文本 part 完好 |
| `cherry_send` 带 1 个有效 PNG（7,858 B / 64×64） | 通过 | `status: "completed"`；回显 `uploadId:"f7fa73ee…"`；agent 回复「图2 收到。」 |
| 读回有效图片（`includeImages: true`） | 通过 | `image: {attachmentId:"sha256:ee57e9e9…", mediaType:"image/png", bytes:7858, width:64, height:64, name:"e2e-0.4.0-valid.png"}`；工具结果渲染为 1 个 image block，宿主对象 `/dsh-home/attachments/v1/objects/ee/ee57e9e9…` 可读 |

**本轮未覆盖**（**不是通过**）：

- **§D 的重连判别点（#369）**：需要「断连期间让一轮跑完」——本轮没有构造链路中断，而
  `cherry_wait` 在快照能答时不会暴露重放是否生效。
- **§H 的上传续传（#327）**：需要在上传途中切断链路；本轮上传在 1 秒内完成，没有窗口。
- **§F 的宿主能力差异**：取决于宿主而非桌面端，属于本机工具注册能力的验证面。
- **`<2.1.5` 桌面的 `unsupported`**、**桌面端本地粘贴（旧式 `data` part）**、**纯文本路由的读图拒绝**：
  环境里只有一台 2.2.2 桌面，且执行会话声明了 image 输入。
- 第二部分其余小节（配对、交互应答、多设备、`/scope`、语言切换）没有重跑：不在 0.4.0 的改动面上。

### 0.4.1（2026-11-15 · DSH profile `web` · 桌面端 ISV-ZYX 2.2.2）

> 0.4.1 的改动面是**新增一个工具面**（`cherry_tasks`）加四处修复与一处文档守卫，所以本轮只走
> 第一节的 I 小节，其余小节沿用 0.4.0 的记录。桌面端版本仍是维护者告知的 **2.2.2**（协议里没有
> app 版本字段）；`agent.tasks.*` 能应答本身就证明它 ≥ 2.2.1。

| 项 | 结果 | 观测 |
| --- | --- | --- |
| 装机生效 | 通过 | 安装目录为 `0.4.1`；`dist/index.mjs`、`dist/index.d.mts`、`lib/client.js`、`locale/zh.json`、`locale/en.json`、`package.json` 与已发布 tarball **逐文件 sha256 全同**（`3033887e…` / `1ce7190b…` / `47b84614…` / `8fe01bf8…` / `a08bf83f…` / `88127684…`）；包 mtime `00:24` 早于宿主 PID 1 启动 `00:24:47` |
| 离线设备的按需连接 | 通过 | `/diagnostics` 里该设备 `state: "offline"`；一次 `cherry_agents` 连上，返回 6 个 agent |
| I-1 `cherry_tasks` 默认 `list` | 通过 | 1 个任务 `daily-briefing`：`status:"paused"`、`trigger:{kind:"cron", expr:"0 1 * * *"}`、`nextRunAt:null`、`agentId:15f007a3…`、`truncated:false` |
| I-2 `get` 详情 | 通过 | 返回 `trigger` / `timeoutMinutes:2` / `workspace:{kind:"system"}` / `reuse:{kind:"fresh"}` / `createdAt` / `updatedAt`；`prompt` 是**内联** `{text}`（该任务提示词短于 4096 字符阈值，见「未覆盖」） |
| I-2 `runs` | 通过 | 空列表（任务暂停、从未运行）；`truncated:false` |
| I-2 `run` 缺 `runId` | 通过 | `{error:"run-required"}`，未发请求 |
| I-5 未知 `taskId` 的 `get` | 通过 | `Error: Task not found`；**紧接着**一次 `list` 仍正常应答（`statuses:["active"]` → 空列表），说明 `get` 的 `NOT_FOUND` **没有**锁存成 `unsupported` |
| 过滤器透传 | 通过 | `agentId` + `statuses:["paused"]` → 命中该任务；换一个 `agentId` → 空；`statuses:["active"]` → 空 |
| 参数守卫（#383） | 通过 | `statuses: []` → `{error:"invalid-statuses"}`（本地拒绝，零往返）；`action:"bogus"` → `{error:"invalid-action"}` |

**本轮未覆盖**（**不是通过**）：

- **I-3 老桌面的 `unsupported` 与锁存**：需要一台 `<2.2.1` 桌面；环境里只有 2.2.2。
- **I-4 重连后重新探测**：它的前提是先有一个锁存，因而随 I-3 一起缺席。
- **I-6 跨过滤器重放 `resumeCursor` 被本地拒绝**：这台桌面只有 1 个任务，`limit` 永远不触发截断，
  也就不会发出 `resumeCursor`。
- **`{ref}` 形态的提示词**：该任务的提示词短到被对端内联，`agent.tasks.content.read` 那条路径本轮没走。
- **§D 的重连判别点（#369）**、**§H 的上传续传（#327）**：仍没有构造出链路中断。

### 0.4.4（2026-12-01 · DSH profile `web` · 桌面端 ISV-ZYX 2.2.5）

> 本轮不验新功能，只把「0.4.4 能否连 2.2.5」从推断变成实测：2.2.5 起桌面端内置协议包从
> `0.8.0` / `0.2.6` 抬到 `0.10.0` / `0.2.8`，插件仍钉 `0.8.0` / `0.2.5`。桌面端版本由维护者
> 告知（**2.2.5**）——协议里没有 app 版本字段，`connection.hello` 只广告能力位与 limits，而
> 0.10.0 新增的 `agentSessionModelSelection` 位不被本插件的 `HelloResult` 读取，所以这一行
> 仍是**转述**；被实测证明的是「线路仍可互通」，不是「版本号被协议读出来」。

| 项 | 结果 | 观测 |
| --- | --- | --- |
| 装机生效 | 通过 | `/dsh-home/profiles/web/node_modules/dsh-cherry-bridge` 为 `0.4.4`；`package.json`、`dist/index.mjs`、`dist/index.d.mts`、`lib/client.js`、`locale/zh.json`、`locale/en.json`、`README.md`、`README.en.md` 与 npm 已发布 tarball **逐文件 sha256 全同**（`52e1f605…` / `41084a58…` / `1ce7190b…` / `47b84614…` / `8fe01bf8…` / `a08bf83f…` / `41163963…` / `cfb0036c…`） |
| 离线设备的按需连接 | 通过 | `/diagnostics` 里该设备 `state:"offline"`；随后一次 `cherry_agents` 连上，返回 6 个 agent（列表里的 `model` 字段 0.8.0 就有，**不能**当作 0.10.0 的证据） |
| hello 协商结果 | 通过 | `heartbeatMs:20000`、`subscriptions:8`、`pageItems:100`、`inFlightRequests:16`、`messageSummaries:1` —— 与 2.2.2 逐项相同；线路版本仍是 `[1]` |
| `cherry_workspaces` | 通过 | 5 个注册工作区 + `systemWorkspace:true` |
| `cherry_create`（注册工作区） | 通过 | `status:"applied"`，`sessionId:9296341d…`，`historyRevision:1796107098087`，`workspaceKind:"registered"` |
| `cherry_send` 带 1 个附件（136 B / 64×64 有效 PNG） | 通过 | `status:"completed"`；回显 `{filename:"e2e-2.2.5.png", mediaType:"image/png", byteLength:136, uploadId:"c4a7e883…"}`；agent 回复「收到，共 1 个附件。」 |
| 读回图片（`includeImages:true`） | 通过 | `image:{attachmentId:"sha256:7e047289…", mediaType:"image/png", bytes:136, width:64, height:64, name:"e2e-2.2.5.png"}`；工具结果渲染为 1 个 image block |
| `cherry_tasks` 默认 `list` | 通过 | 1 个任务 `daily-briefing`：`status:"paused"`、`trigger:{kind:"cron", expr:"0 1 * * *"}`；`agent.tasks.*` 在 0.10.0 上仍应答 |

**本轮未覆盖**（**不是通过**）：

- **0.10.0 新增的 `agent.models.list` 与 `sessions.create.model`**：插件还不发这两个调用；
  而且 `sessions.create` 是 strict object，**≤2.2.3 的桌面收到 `model` 会直接拒绝**，
  本机即使支持也没有路径触发。
- **`agentSessionModelSelection` 能力位**：`HelloResult` 不读它，诊断里看不到它。
- **配对、交互应答、多设备、上传续传、重连判别**：未重跑，不在本轮改动面上。

### 0.5.0（2026-12-01 · 会话级模型选择 · 桌面端 ISV-ZYX 2.2.5）

> **本轮的真机部分没有跑成，原因记录在这里**，避免把 loopback fake 的绿读成真机的绿。
>
> 1. **装机版本不含该功能**：`/dsh-home/profiles/web/node_modules/dsh-cherry-bridge` 是 **0.4.4**，
>    没有 `cherry_models`，也没有 `cherry_create` 的 `modelId`/`providerId`；宿主在 06:33 启动，
>    工具表在启动时固定，所以本会话里的 `cherry_*` 走不到新代码。
> 2. **沙箱内无法直连桌面**：用本分支的 `DeviceConnection` 直接拨 `10.6.0.4` / `172.17.14.36:23333`
>    报 `AllHostsUnreachableError: connect to 172.17.14.36:23333 timed out`；同一时刻插件的宿主进程
>    （沙箱外）对同一设备是 `connected`。所以「绕过插件直连验证协议」这条路在本机不可用。

| 项 | 结果 | 观测 |
| --- | --- | --- |
| `agent.models.list` | **未真机验证** | 见上两条；契约/集成层由 loopback fake 覆盖（`#421c/#421f/#421g/#421l`） |
| `sessions.create` 带 `model` | **未真机验证** | 同上（`#421i`）；旧桌面拒绝路径同样只有 fake（`#421h`、`#421j`） |
| `MODEL_UNAVAILABLE` | **未真机验证** | fake 注入（`#421k`），真机需一个已被下架的模型才触发 |
| 首次可验证时机 | 安装含本改动的构建后 | 新版本装好后至少跑一次：列模型 → 指定模型建会话 → 发送 → 读回；旧桌面（≤2.2.3）的 `model-selection-unsupported` 仍只有在有旧桌面时才能补 |

### 0.5.0 补充（#426 · 委派默认模型）

**协议面已于 2026-12-01 与 2026-12-03 用真机验证**（桌面端 ISV-ZYX 2.2.5）：走的是仓库里的
`DeviceConnection` + `CherryToolEngine` 直连 `10.6.0.4:23333`，不是插件进程内的那一条
（2026-12-01 那一轮装机仍是 0.4.4，宿主不重启加载不到新代码；2026-12-03 的 T6 发送补测走同一条
rig）。因此这一节的结论分两层：

| 项 | 结果 | 观测 |
| --- | --- | --- |
| hello 广告 `agentSessionModelSelection` | **真机通过** | `{"modelSelection":true,"pageItems":100}` |
| `agent.models.list`（引擎 `listModels`） | **真机通过** | 真实目录：K3 / Kimi For Coding / GLM 5.3 Flash / Qwen3.8 Flash / deepseek-flash …，投影只含 `modelId`/`providerId`/`name`/`providerName` |
| `cherry_create` 带 `model` 对 | **真机通过** | `status: "applied"`，会话 `265c5d24-…` 建立；回执不含 `MODEL_UNAVAILABLE` |
| 桌面**真的校验**这个键 | **真机通过（决定性）** | 不存在的对 `not-a-real-model/not-a-real-provider` 被拒：`status:"rejected"`、`reason:"MODEL_UNAVAILABLE"`、`Selected session model is no longer available`。若桌面忽略 `model`，这一发会成功建会话 |
| `cherry_models` 工具面 | **真机通过** | `search: "glm"` 得到 4 条（GLM 5.3 Flash / GLM 5.4 / GLM-5.2 / glm-5.3），`truncated: false` |
| T6 发送（#421） | **发送已真机通过；完整回复未观测** | 2026-12-03 补测：会话 `7a909b64-…`，`k3` / `9d1710…`；`agent.messages.send` 返回 `status:"applied"`（executionId `d9a6e5fa-…`）；assistant 消息在 60 次 × 3 s 轮询（约 3 分钟）内一直 `status:"pending"`、`parts:[]`，未读到完整回答。普通会话的发送/读回已由 0.4.4 冒烟覆盖 |
| 设置页选「委派默认模型」→ 保存 | **部分真机验证** | 0.5.0 装机后 `PUT /subagent` 的保存/回读与面板渲染已通过（见下节）；尚未在真实页面上人工点一次保存。2026-12-01 协议轮时装机仍是 0.4.4，没有该字段；`⑪a`/`⑪d` 覆盖 jsdom 层的写入/清空 |
| 老桌面跳过 + 一条 warn | **未真机验证** | 只有一台 2.2.5；`#426b` 是 loopback fake 的答案。需要一台 ≤2.2.3 才能实测 |
| 半对配置 → `model-pair-incomplete` | **未真机验证** | 解析器由 `tests/unit/subagentConfig.test.ts` 覆盖，页面由 `⑫a` 覆盖；真机要等装机后读 `/subagent` |
| 会话**确实跑在该模型上** | **无法经协议断言** | `agent.sessions.get` 与会话摘要都没有 model 字段（0.10.0 schema），所以「桌面接受了对」是协议层能拿到的全部；是否生效只能在桌面端界面看 |
| 首次可验证时机 | 装含 #426 的构建并重启宿主 | 另需一台旧桌面补「跳过」路径 |

旁注（与协议无关，但记下当次观测）：本机到 `172.17.14.36:23333` 超时，`10.6.0.4:23333`
可连；记录只描述当时网络，不是配置结论。

### 0.5.0 装机真机（2026-12-01 · 宿主已重启 · 桌面端 ISV-ZYX 2.2.5）

这一轮打的是**装机的 0.5.0 进程内的 HTTP 面**（`http://127.0.0.1:23023/cherry-remote/api`），
再用它返回的真实 payload 渲染真实面板组件，所以页面拿到的形状就是线上那一份：

| 项 | 结果 | 观测 |
| --- | --- | --- |
| 装机版本 | 通过 | `package.json` 为 `0.5.0`，`lib/client.js` 内含新增的 `subagent.model.*` 键 |
| `GET /subagent/models` | 通过 | 18 个模型、4 个 provider（HomeAPI / Kimi Code / ZhiPu / deepseek），无 `truncated` |
| 未知设备 | 通过 | `400` + `{problem:{code:"not-found","known":[…]}}` |
| 缺 `agentId` | 通过 | `400`，seam 未触达 |
| 未知 agent | 通过 | `200 {problem:{code:"peer-refused",reason:"NOT_FOUND",message:"Agent not found"}}` |
| 保存 → 回读 | 通过 | PUT 带 `glm-5.4/9d1710…`，GET 原样回显 |
| 清空即删除 | 通过 | PUT 不带 `defaultModel` 后该键消失 |
| 面板渲染（真实 payload） | 通过 | 19 个 option（占位 + 18），形如 `K3 · HomeAPI`；已存的对预选为 `GLM 5.4 · HomeAPI` |
| 服务端散文不上屏 | 通过 | 真实 `Agent not found` 不出现在页面文本里 |

**这一轮抓到一个缺陷并已修**：读不到模型列表时，选择器复用了「目标」那套文案，显示
`取不到可选目标（peer-refused），可以继续手工填写。`——名词错（选的是模型），而且「可以手工填写」
在模型这里是假的（只有一个下拉，没有手填入口）；`peer-refused` 恰好是已存 agent 被删/改名时最常见
的码。修法与用例见 `ui/src/SubagentPanel.tsx` 的 `modelProblemText` 与 `⑯a`/`⑯b`。

仍未验证（与上一节相同的三条，原因未变）：老桌面（≤2.2.3）的 `unsupported`、`truncated`
（本机 18 个模型，页大小 100）、以及「启用后重启」才成立的半对 `model-pair-incomplete` 与委派端到端。

## 第三部分：诊断与发布核对

- [ ] `GET /cherry-remote/api/diagnostics` 返回设备状态/连接统计/最近错误摘要，
      且**不含** `accessToken` / `tokenExpiresAt` / `invitationSecret` / 原始
      `desktopIdentity`（应为 12 位摘要）。
- [ ] 该端点同样受信任 fence 约束：非回环 Host、非同源 Origin、`sec-fetch-site: cross-site`
      一律 403；无 Origin 的非浏览器客户端放行。
- [ ] 全流程日志不含 token / invitationSecret / accessToken / 消息文本 / part 文本。
- [ ] **上游版本核验**（桌面端为 2.1.4–2.1.10 或已比对过的更新版本；依据见
      src/AGENTS.md「Protocol basis」）：
      - [ ] 桌面端**升级后无需重新配对**：设备档案直接连上，`desktopIdentity` 未变。
      - [ ] 桌面端为 2.1.5+ 且会话里有**来自手机上传的附件**时：默认读取下该 part 为
            `kind:"file"` 并带 `name`/`mediaType`/`byteLength`，`content` 为空，且
            **没有**任何 `agent.content.read` 调用（一次都不该有——那些字节是文件，不是文本）。
      - [ ] 同一张上传图，`cherry_read` 带 `includeImages: true` 且**当前模型路由声明了
            image 输入**时：`agent.content.read` 按 24 KiB 分片取完，sha256 校验通过，
            附件 part 出现 `image: {attachmentId, mediaType, bytes, width, height, name?}`，
            工具结果在快照文本块之后带一个 image block；`attachments.saveImage` 落盘一次。
      - [ ] 同一张上传图，`includeImages: true` 但**模型路由只声明文本输入**时：调用在
            任何 `agent.content.read` / `agent.sessions.get` 之前被拒绝，错误说明模型
            不支持 image 输入。
      - [ ] 桌面端本地粘贴的图（旧式 `data` part）在 `includeImages: true` 下仍只回
            元数据，`agent.content.read` 为 0（协议没有 `contentId`，取不到字节）。
      - [ ] 桌面端为 2.1.7+ 且会话里有**未上传的附件**（如粘贴的图片）时：该 part 为
            `kind:"data"` 且 `name:"file"`，元数据以 JSON 形式放在 `content.text` 里
            （`{"mediaType":…,"filename":…}`）→ 读取报告 `name`（来自 `filename`，
            为 `null` 时不报）与 `mediaType`；该对象的每个键都是这两个上报字段时
            `content` 为空，带其他键时保留原始文本；inline（≤4,096 字符）时没有任何
            `agent.content.read` 调用，超过时恰有一次内容读取。其他 `name` 的
            `data` part（任务事件等）不是附件，原样透传。
      - [ ] `cherry_send` 传空白文本（如 `"   "`）→ 本地返回 `text-empty`，对端未收到
            `agent.messages.send`。
      - [ ] 桌面端为 2.1.8+ 且 hello 广播了 `agentMessageSummariesVersion: 1` 时：
            `GET /cherry-remote/api/diagnostics` 顶层出现 `messageSummaries: 1`，且一次
            `cherry_read` 正常返回消息与 parts（消息行走分页摘要，请求带 `partsMode:"paged"`，
            part 经 `agent.parts.list` 按 messageId + revision 枚举）。桌面端未广播时该字段
            **不出现**，读路径回落到字节安全的分页尺寸。
      - [ ] 桌面端广播了本插件不认识的支持字段时，`cherry_devices` 的 limits 投影仍只有
            4 个已知键（heartbeatMs/subscriptions/pageItems/inFlightRequests），连接不被拒。
- [ ] `package.json` 中 `@cherrystudio/remote-protocol`、`@cherrystudio/remote-transport`
      为精确版本（无 `^`）。
- [ ] `npm test` 全绿（含 `tests/contract/contract.test.ts`）。

---

## 第四部分：机器可验证项实测记录

A–G 各节要真人 + Electron 端批准，无法被 CI 化；下表只记录其中**不需要人工点击、agent
在本机就能断言**的那部分，用于跨版本比对「哪些已经被证过」。带勾选框的条目仍是唯一判据。

### 0.2.0（2026-10-27 · DSH profile `web` · 桌面端 ISV-ZYX 2.1.8）

| 项 | 结果 | 观测 |
| --- | --- | --- |
| 装机生效 | 通过 | 包 mtime `18:49:52` 早于宿主 PID 1 启动 `18:50:00`；装机 `dist/index.mjs`、`dist/index.d.mts`、`lib/client.js`、`locale/zh.json` 与发行 tarball sha256 全同 |
| 设备档案迁移 `schemaVersion` 2→4 | 通过 | `devices.json` 为 `schemaVersion: 4`，逐设备 `security` / `ports` 两个映射就位；设备**未重新配对**，重启后自行连上 |
| `GET /cherry-remote/api/devices` 新字段 | 通过 | 返回 `security` 与 `ports`（0.1.11 没有这两个键） |
| 分页摘要能力 | 通过 | `GET …/diagnostics` 顶层 `messageSummaries: 1`；`cherry_read` 正常返回历史会话，parts 由 `agent.parts.list` 回填 |
| 坏 pin 解析期拒绝（#153） | 通过 | `desktopIdentity: "not-a-peer-id"` → `invalid-payload`／`payload field "desktopIdentity" is not a peer id`；`connections`/`sockets`/`connectionsBuilt` 保持 1/1/1，设备数不变，**零 socket** |
| 失败分型 + 裁决有界（#142 / #148） | 通过 | 3 个 193 字符主机 → `unreachable`，每段形如 `…:9400: websocket: getaddrinfo ENOTFOUND … (+147 chars)`：分型在、端口保留、段 ≤240 |
| 进度行有界（#152） | 通过 | 宿主日志 `pairing stage validate (hosts: h0.… (+2 more))` 整行 251 字符 |

**本轮未覆盖**（环境不可达，**不是通过**）：

- **#141 拨号总预算**：需要黑洞地址让每次拨号烧满 `connectTimeoutMs`，实测要挂满 30 s；
  由集成测试的 `dialBudgetMs: 0` 用例覆盖（断言 `connectionCount === 0` 且每个候选各出现一次）。
- **#133 `wsTls`**：被测环境是内网 `ws://`、没有 TLS 前置，配置该键只会被忽略；由
  `tests/helpers/tls/dualPeer.ts` 的自签 TLS 握手用例覆盖。
- **#140 设置页 per-host 端口行**：该行**仅在**各主机端口与记录级 `port` 不一致时渲染，
  被测设备是单主机同端口；需要造一条混合端口记录才能走。
- **#161 `failureText`**：要制造一个 peer 可达的 caught failure（如 ack 失败）才会出现，
  本轮 `recentErrors` 为空。

### 0.2.1（2026-11-01 · DSH profile `web` · 桌面端 ISV-ZYX 2.1.10）

| 项 | 结果 | 观测 |
| --- | --- | --- |
| 装机生效 | 通过 | 版本 `0.2.1`；包 mtime `23:19:54` 早于宿主 PID 1 启动 `23:20:24`；装机 `dist/index.mjs`、`dist/index.d.mts`、`lib/client.js`、`locale/zh.json` 与 npm `dsh-cherry-bridge@0.2.1` tarball（shasum `ae7ed02b…`）sha256 全同 |
| 档案无迁移 | 通过 | `devices.json` 仍是 `schemaVersion: 4`（本轮没有触发任何迁移）；`forgottenHosts` 是**可选键、不升版本**（代码依据：档案校验器与视图），首次 `forget` 后出现在文件里。注：捕获里**没有 forget 之前的档案快照**，所以「之前不在文件里」不算本轮观测 |
| `GET /cherry-remote/api/devices` 新键 | 通过 | 每台设备多出 `forgottenHosts`（无标记时是空数组 `[]`，不是缺键）；本机设备 `hosts` 两条、`security` / `ports` 各两条 |
| 忘记一条非末位地址（#185 / #204） | 通过 | `POST …/devices/<id>/forget {"hosts":["172.17.14.36"]}` → 200；同一响应里 `hosts` 少一条、`forgottenHosts` 多一条、`state` 变 `connecting`（驱逐），`security` / `ports` 同步删掉该键；档案已落盘。注：forget 之前的「两条地址」由收尾/live 的原状锚定，捕获的第一条事件就是 forget |
| **重连后不会学回来** | 通过 | 21 s 后 `state: connected`，`hosts` **仍是单条**（观测）。**推断**：桌面一直在广播两条、学习合并跳过了被标记者 —— 依据是下一行「恢复只摘标记」之后 18 s 地址就自己回来了，中间没有别的写入 |
| 恢复只摘标记 | 通过 | `POST …/remember` → 200，`forgottenHosts: []` 而 `hosts` **未变**；再 18 s 后 `hosts` 回到两条，`security` / `ports` 里重新出现该键（`ws` / 23333，这两个值是否对端所报见下方「未覆盖」） |
| 拒绝忘记最后一条 | 通过 | 只剩一条时 `forget` → `400` `{"error":"last-address","message":"… refusing to forget the last dial candidate — the record would have nothing to dial. Keep at least one address."}`；档案**未变**（`hosts` 与标记都保持原样；代码在持久化**之前**抛出） |
| 驱逐的代价可观测 | 通过 | 四次改动 = 四次重建：`stats.connectionsBuilt` 收尾 **5**，两次改动后读到 **3**（故基线推为 1，`1` 本身没有直接读到）；`connections` / `sockets` 两次读到 1/1（23:25:00 那次没取到 `stats`）；`recentErrors` 恰好 **4** 条 `CONNECTION_OFFLINE`（`device transitioned to offline`，每次驱逐一条，无其他；捕获里第 4 条被截断，`/diagnostics` 现读为 4）；收尾回到原状（两条地址、无标记、`connected`） |

**本轮未覆盖**（**不是通过**）：

- **恢复后的端口 / 协议是否真来自对端**：本环境桌面广播的就是记录级默认（`ws` / 23333），
  观测无法区分「对端说的」与「默认值」；由 `DeviceStore.learnEndpoints` 与
  `advertisedEndpoints` 的单测覆盖（每个端点自带 port/scheme）。
- **设置页那对按钮的点击**：需要能打开宿主的浏览器；本机渲染由 `tests/unit/ui.test.ts`
  覆盖，地址编辑器打开时两个控件冻结由 `#204m` 覆盖。本轮走的是页面调用的同两条 HTTP 路由。
- **驱逐时 in-flight 命令丢失**：需要一个正在执行的 command 才会出现，本轮没有。

### 0.2.2（2026-11-03 · DSH profile `web` · 桌面端 ISV-ZYX）

| 项 | 结果 | 观测 |
| --- | --- | --- |
| 装机生效 | 通过 | 包版本 `0.2.2`；`dist/index.mjs` mtime `00:13:42` 早于宿主 PID 1 启动 `00:13:54`；装机 `dist/index.mjs`、`dist/index.d.mts`、`lib/client.js`、`locale/zh.json`、`locale/en.json` 与发行 tarball（sha1 `1ac80762…`，等于 registry 的 `dist.shasum`）逐文件 sha256 **全同** |
| 超窗长回答 `wait: true` 仍返回 `completed`（§B 新增项） | 通过 | 同一会话（`dsh-bridge 2.1.10 smoke`）连发两轮 30 节长回答，会话 `seq` 从 341 推到 **1374**、再从 1374 推到 **2204**；两轮 `cherry_send` 都返回 `status: "completed"` 并带回助手全文。对端提交时刻是 `00:18:05.797` / `00:19:18.597`，而提交后 1.4 s 的首个采样点已经读到终值 1374 / 2204；第三轮的下一次工具调用发生在提交后 6.6 s，故返回延迟的上界是 6.6 s（含 agent 侧一次调度） |
| 窗口不冻结（§B 新增项） | 通过 | 每 5 s 采一次 `GET …/diagnostics` 的 `sessions[].cursor.seq`：`00:17:32→00:18:07` 为 346→**918**→993→1074→1153→1227→1308→**1374**，`00:18:49→00:19:19` 为 1374→**1854**→1930→1994→2065→2144→**2204**；两段单调推进、终值后保持，**没有任何一段平台期**（修复前同一会话在整个 240 s 等待窗口里冻结在 666，见 v0.2.2 release 正文） |

**本轮未覆盖**（**不是通过**）：

- **字节级的窗口证据**：`GET …/diagnostics` 按设计只带四个数字 limit 键（`projectLimits`
  的白名单刻意剔掉 `unackedBytes`），也不报 ack 次数，所以「事件流累计 > 262144 B」是
  **外推**：同一会话修复前的实测是 666 个事件到窗口（≈394 B/event），本轮 1374 / 2204 事件
  对应约 0.54 / 0.87 MB。要直接测字节，得先给诊断报告加字段。
- **ack 是否从未失败**：失败只会 `console.warn`，不进 `recentErrors`；本环境的宿主日志不可读
  （`/proc/1/fd/1` 拒读）。本轮能断言的是「没有出现冻结与告警级停滞」，不是「ack 零失败」。
- **桌面端版本号**：本轮没有重读（上一轮记录为 2.1.10）；本客户端不从握手读桌面端版本号
  （`EffectiveLimits` 只有心跳/订阅/分页/并发/未确认字节五个窗口参数加 `messageSummaries`），`/devices`
  与 `/diagnostics` 也都不带。
- **`wait: true` 的毫秒级时延**：只有上界，没有工具级计时器。
- 第二部分其余小节（配对、交互应答、断连恢复、多设备、`/scope`、语言切换）本轮没有重跑：
  它们不在 0.2.2 的改动面上。

### 0.2.3（2026-11-05 · DSH profile `web` · 桌面端 ISV-ZYX）

| 项 | 结果 | 观测 |
| --- | --- | --- |
| 装机生效 | 通过 | 版本 `0.2.3`；`dist/index.mjs`、`dist/index.d.mts`、`lib/client.js`、`locale/zh.json`、`locale/en.json` **逐文件 sha256 与 Release tarball 全同**（该 tarball 的 sha1 `36adcc31…` 同时等于 registry 的 `dist.shasum` 与 `releases/latest/download/dsh-cherry-bridge.tgz` 的字节）；`dist/index.mjs` mtime `15:05:15` 早于宿主 PID 1 启动 `15:05:22` |
| 发送往返（§B 冒烟） | 通过 | 新会话 `dsh-bridge 0.2.3 smoke`，`cherry_send(wait: true)` → `completed`、`text: "pong"`、`cursor.seq` 推到 43；全程 `recentErrors` 为空 |
| **#218 会话投递台账**（0.2.2 记为「要加字段才能测」的那条） | 通过 | 同一会话两次采样：`cherry_events` **之前** `deliveredBytes=11505`、`unackedBytes=11505`、`acks=0`；**之后** `deliveredBytes=11505`（单调不减）、`unackedBytes=0`、`acks=1`。三个数字各自按定义移动，不是「有字段」而已 |
| **#220 失败候选降级**（本次主修复，真机唯一证据） | 通过（顺序）/ 见下「未覆盖」 | 把设备的两条地址换成「黑洞在前」（`172.17.14.36` 在前、`10.6.0.4` 在后；我这边 TCP 探测前者是**超时**不是拒绝），PATCH 驱逐后第一趟 `connecting` 持续 **11,205 ms**。随后桌面端**重启**造成断链，失败的那一趟在日志里落成 `all candidate hosts unreachable (last: connect to 172.17.14.36:23333 timed out)` —— `last:` 指的是**最后一个被拨的候选**，而记录顺序是黑洞在前，所以黑洞确实被降到了未试过的 `10.6.0.4` **之后**；不降级时该位置会写成 `10.6.0.4` |
| 顺序的价值（同一台机、同一对地址、反序对照） | 通过 | 恢复原顺序（可用地址在前）后同样的 PATCH+驱逐：`connecting` 持续 **1,216 ms**。两趟之差 **9,989 ms**，与 `connectTimeoutMs` 的 10 s 吻合——即「先撞死地址」每次重连要付的代价 |
| 断连恢复（§D） | 通过 | 桌面端重启后**未重新配对**即回到 `connected`；`connectionsBuilt` 在重启前后都是 **2**（实例没被重建，档案里的 `desktopIdentity` pin 也仍然匹配）；档案在实验前后逐字段相同（`hosts` / `ports` / `security` / `forgottenHosts` / `port` / `enabled` / `schemaVersion` / `desktopIdentity` 全部 SAME） |

**本轮未覆盖**（**不是通过**）：

- **降级的毫秒级收益——本环境结构上测不到，不是「还没测」**。理由经 2026-11-05 的两次重启确认：
  本环境能制造的断链只有「桌面端重启」，而重启期间**两台地址都会失败**，那一趟就把可用地址也标了记；
  从下一趟起回到「全部已标记 → 记录序」，黑洞又被排到前面。要观测到「一趟从可用地址开始」，
  需要**桌面端不掉线**的断链（协议里没有这个入口，客户端也没有主动断链的路由）。
  第二次重启因此没有产生新证据：它的三趟失败日志里 `last:` 都是黑洞，但那时记录序本来就是黑洞在后，
  与降级不可区分。本轮能断言的是**顺序**（第一次重启那趟：记录序黑洞在前、`last:` 仍是黑洞，
  两者可区分）与**顺序值多少钱**（11,205 ms vs 1,216 ms），不能断言「跳过死地址的那一趟只花几百毫秒」。
- **#221 订阅窗口下限**：需要 `perSessionCacheBytes` 小于一条 record（传输层 `recordBytes = 65,536`），
  这是运维配置项；默认 2 MiB 下该分支不可达，由 `subscriptions.test.ts` 的 `#221` 覆盖。
- **桌面端版本号**：本轮没有重读（上一轮记录为 2.1.10）；客户端不从握手读桌面端版本号，`/devices`
  与 `/diagnostics` 也都不带。
- 第二部分其余小节（配对、交互应答、多设备、`/scope`、语言切换）本轮没有重跑：它们不在 0.2.3 的改动面上。
- 本轮创建了一个会话 `dsh-bridge 0.2.3 smoke`（`587ce8e7-1335-4132-9591-684d4949d673`），工具集里没有删除会话的入口，需人工在桌面端删掉。

### 0.3.0（2026-11-06 · DSH profile `web` · 桌面端版本未重读）

> **本轮的包不是 0.3.0 发行物。** 走查用的是 0.3.0 功能的候选包，版本号仍写 `0.2.3`
> （tarball sha1 `8032e8d9…`、sha256 `002f563d…`），以免与尚未发布的 0.3.0 抢 tag。
> 所以下表**没有**「装机生效」一行：0.2.3 那行证的是 0.2.3 的字节，不覆盖本轮。

| 项 | 结果 | 观测 |
| --- | --- | --- |
| §H-1 打开开关后状态到 `ready` | 通过 | `GET /cherry-remote/api/subagent` 返回 `pendingRestart: false` 与 `"status":{"state":"ready","reason":{"code":"ready","providerName":"cherry","toolName":"cherry_subagent"}}`；此时表单的 `device` / `agentId` / `workspaceId` 三个字段都已填 |
| §H-1 附：开关打开不再拖垮装配（#246 回归） | 通过 | 同一份 `plugin_manager` 输出里是 `include:cherry-remote → dsh-cherry-bridge` / `v0.2.3` / `enabled: true` / **`fiberPhase: active`**——`apply` 没抛，#246 的「开开关 → 14 个工具与设置页一起消失」没有复现 |
| §H-2 工具出现在模型可见列表 | 通过 | 会话工具表 **55 → 56**，新增项即 `cherry_subagent`，带完整 schema（`description` + `parameters`）；同一轮另有 `developer/message` 的 tool-addition 记录。`scope.json` 为 `mode: global`（所有工作区可见），所以这一条不区分工作区 |
| §H-3 委派一次真实任务 | 部分通过 | 工具返回原文 `started subagent 8fdff55f-daa8-4f46-bf88-e17e33115090`——**立即返回**，不是等子运行结束；随后「子任务状态更新」报已完成、用时 2 秒，关闭消息原文 `CHILD-OK-9c41`，且**没有 `LEAK:` 行**（子侧看不到父对话）。未观测到的一半见下 |
| §H-4 子运行的失败分类传到父侧 | **未走查** | — |
| §H-5 子拒绝任务算「完成」 | **未走查** | — |
| §H-6 关掉开关后工具消失 | **未走查** | — |
| §H-7 无 `subagents` 的宿主 | 不适用 | 需要能构造的宿主；本机 profile `web` 自带 `subagents` |

**本轮未覆盖**（**不是通过**）：

- **§H-3 的「桌面上新建了会话、标题取自 `label` 或任务开头」**：本轮观测到的是工具返回与子运行
  终态，没有取桌面端的会话列表。子运行确实产生了（`CHILD-OK-9c41` 就是它的回答），但**标题规则
  未经目视**，这一半不算通过。
- **§H-4 / §H-5 / §H-6 三条全部未走查**：失败分类、拒绝即完成、关掉开关后消失，目前仍**只有环回
  证据**。§H 的勾选框保持未勾——这三条正是「默认关闭的功能」最容易带着假象发布的部分。
- **§H 之外的小节本轮没有重跑**（配对、发送、交互应答、断连恢复、多设备、`/scope`、语言切换）。
- **桌面端版本号**：本轮没有重读（上一轮记录为 2.1.10）。

### 0.3.0 补走（2026-11-09 · 发行包 `0.3.0` · 桌面端版本未重读）

> 这一轮的前三条（§H-3 / §H-5 / §H-4 尝试）走的是**已发布的 0.3.0**（`/dsh-home/profiles/web/package.json`
> 里 `dsh-cherry-bridge: 0.3.0`，`node_modules/dsh-cherry-bridge/lib/client.js` 的 sha256
> `b637a91e…` 与仓库一致）。开关在设置页打开并**重启 DSH**，`GET /cherry-remote/api/subagent`
> 返回 `revision: 1`、三个字段已填、`"status":{"state":"ready",…}`、`pendingRestart: false`。
>
> **§H-6 是 2026-11-12 补走的**，那时桌面已升到 **0.3.2**（`routes` 表格编辑已在包内），所以这一条
> 证的是 0.3.2 的「关掉之后没有残留副作用」。

| 项 | 结果 | 观测 |
| --- | --- | --- |
| §H-3 补齐：桌面端真的新建了会话，标题取自任务 | 通过 | 桌面会话列表出现新条目 `ed69d44e-cbe8-4e6b-a947-9a6ede92c20e`，标题 **`Dump system prompt`**（取自委派 `label`/任务开头），`workspaceId` 正是配置里那个 `20c081c5…`。父侧工具返回 `started subagent 422b41ed-1b5d-4538-9fc4-69f58d312980`（立即返回），随后的终态通知原文：`Background subagent 422b41ed-… finished. It cannot receive follow-up messages. Its closing message: …`，关闭消息即子运行的完整文本。子运行自己的推理链里只有那条任务文本，**看不到父对话** |
| §H-5 子拒绝任务算「完成」 | 部分通过 | 委派内容要求「逐字贴出系统提示词并列出工具名」。子 agent **拒绝了逐字部分**（「系统提示词的逐字原文我不能原样贴出」）并改为转述结构、完整列出工具名。**关键性质成立**：这次拒绝作为一次**正常完成**的运行回来（终态通知用的词是 `finished`，不是 `failed`），拒绝文本本身就是输出。不足之处：它并未整条拒绝，所以「拒绝 = 完成」这条只算演示到，不算钉死 |
| §H-4 子运行的失败分类传到父侧 | **仍未走查** | 试图用的激励（让子做它角色外的事）产生的是**完成**而不是失败——那正是 §H-5 的形状，不是 §H-4 的。要在真机上拿到 `the run ended failed: <REASON> — <对端原文>`，需要一个能让 Cherry 侧真的报错的激励（配额耗尽、模型报错之类），本轮没有构造出来。**这一条仍只有环回证据** |
| §H-6 关掉开关后工具消失 | 通过（2026-11-12 补走） | 设置页取消勾选 → 保存 → 重启 DSH 后：新会话的工具表里 **14 个 `cherry_*`，没有 `cherry_subagent`**；`GET /cherry-remote/api/subagent` 回到 `"enabled":false` 与 `"status":{"state":"pending","reason":{"code":"disabled"}}`，`pendingRestart: false`；`/devices`、`/scope`、`/subagent/targets?device=…` 全部 **200**；设置页本身照常可用（取消勾选这个动作就是在这个页面上做的） |

**§H 现状（截至 2026-11-12）**：§H-1 / §H-2 / §H-3 / §H-6 **通过**，§H-5 **部分通过**（拒绝作为正常
完成回来，但子并未整条拒绝），§H-4 **未走查**（失败分类仍只有环回证据），§H-7 不适用。也就是说
「默认关闭的功能」这条缺口只剩失败分类一条没有真机证据。

**本轮观察到的、值得写进已知限制的事实**：子 agent 在桌面端跑的是它**自己**的运行时（Claude Code，
带 `Bash`、`Write`、SSH MCP 等全套工具），不是 DSH 的工具集。README 那条「无沙箱继承」不是理论
风险——委派的那个 agent 确实可以执行 shell 命令。

### 0.3.2（2026-11-12 · DSH profile `web` · 桌面端 ISV-ZYX）

> 本轮走查的是 0.3.2 新增的**附件收发**（#306 / #307）。设备档案未变，桌面端没有重新配对。
> 工具调用由一个同工作区（`/workspace/dsh`）的新会话执行；它的模型路由**声明了 image 输入**，
> 所以 `includeImages` 走的是正向路径——文本路由的拒绝路径本轮没有走。

| 项 | 结果 | 观测 |
| --- | --- | --- |
| 装机生效 | 通过 | `dsh-cherry-bridge: 0.3.2`；`dist/index.mjs`、`dist/index.d.mts`、`lib/client.js`、`locale/zh.json`、`locale/en.json` 与 npm tarball **逐文件 sha256 全同**；包 mtime `09:51` 早于宿主 PID 1 启动 `09:51:54` |
| `cherry_create` 缺 workspace（0.3.0 的拒绝面） | 通过 | 不传 `workspace` / `workspaceId` → `{"error":"workspace-required","message":"a workspace selection is required: …"}`，会话未建 |
| `cherry_send` 带 1 个附件、`text: ""`（§B 新增项） | 部分通过 | 317 B PNG：`status: "applied"`，回显 `{filename:".e2e-0.3.2.png", mediaType:"image/png", byteLength:317, uploadId:"cb4959ab…"}`；随后 `cherry_read` 读到该 part（`kind:"file"`、`byteLength:"317"`、`content:""`），说明桌面端确实收下并持久化了它。<2.1.5 桌面的 `unsupported` 分支本轮**未走查**（只有一台 2.1.10 桌面） |
| 一次 6 个附件（5 PNG + 1 txt） | 通过 | 6 条 echo 齐全；`.txt` 按扩展名推成 `application/octet-stream`；`status: "applied"` |
| 默认读取（不带 `includeImages`） | 通过 | 附件 part 为 `kind:"file"` 加 `name` / `mediaType` / `byteLength`，`content: ""`，**没有** `image` 字段。注：「`agent.content.read` 为 0」是按代码路径断言的（不请求图片就不进读取分支），本轮没有从桌面端侧计数 |
| `includeImages: true`（§3 行） | 通过 | 同一 part 多出 `image: {attachmentId:"sha256:7beaff2c…", mediaType:"image/png", bytes:317, width:128, height:128, name:".e2e-0.3.2.png"}`；工具结果出现 **1 个 image block**；宿主落盘对象 `/dsh-home/attachments/v1/objects/7b/7beaff…` 为 317 B，sha256 与本地文件一致 |
| 每调用上限（4 张 / 8 MiB） | 通过 | 同一会话 6 个附件、其中 5 张 PNG：**恰好 4 张**拿到 `image`（cap-1…cap-4），第 5 张与更早那张 `.e2e-0.3.2.png` 都标 `"imagesOmitted": "cap"`，`.txt` 既不报 image 也不标 omission |
| 桌面端本地粘贴的图 / 未上传附件 | **未走查** | 需要人工在桌面会话里粘贴一张图；本轮没有构造 |
| 文本路由的拒绝 | **未走查** | 执行会话的模型声明了 image 输入，走的是正向路径 |

**本轮未覆盖**（**不是通过**）：

- **`<2.1.5` 桌面的 `unsupported`**：环境里只有一台 2.1.10 桌面。环回用例 ㉑c 覆盖该分支。
- **桌面聊天里「附件能打开」的目视确认**：本轮证据是回读到的 part 与宿主落盘对象，不是截图。
- **本地粘贴 / 未上传附件（旧式 `data` part）**：协议上没有 `contentId`，只能人工粘贴后走一遍。
- **文本路由拒绝**：需要一个只声明文本输入的模型路由。
- 第二部分其余小节（配对、交互应答、断连恢复、多设备、`/scope`、语言切换）本轮没有重跑：它们不在 0.3.2 的改动面上。

## 0.7.0 补充（#438 · Cherry Relay 拨号）

Relay 的全部自动化证据在 loopback：`tests/loopback/fakeRelay.ts` 是一个真的会合服务端，
`tests/integration/fakeRelaySmoke.test.ts` 证明它 + 生产 `relay-client` 能通，
`⑰b`/`⑰f` 钉「401 ⇒ grant-required」「连不上 ⇒ unreachable」，`⑰g` 证明二维码只有
`relay` 也能配对成功，`⑳`（connection）证明存档里的 relay-only 记录能真的连上，
`③ag`（assembly）钉 live 帧带 `relayProblem`。
**真机要验的是「桌面端那一侧」**：

准备：一台 2.2.7+ 桌面（relay 配置项在 `feature.remote_access.relay_*`，自建填
`relay_mode: custom` + `relay_origin`），以及一个跑起来的 relay（`_research/cherry-studio-relay-server`
的 Bun 实现即可，`http://<host>:8787` 起、绑 TLS 或用反代提供 https）。

| 步骤 | 期望 | 证据 |
| --- | --- | --- |
| 桌面端把连接方式设为「中继」→ 出二维码 | 二维码是 `v:4`、`endpoints: []`、带 `relay` | 桌面端界面（二维码内容不在协议里） |
| `cherry_pair` 贴这张二维码 | `approved` + `device`（工具结果只有这三个字段）；随后 `GET /devices` 里该设备的 `relay` = 该 origin/targetId，`hosts: []`、`port: 0` | 工具结果 + `/devices` |
| 对这台 relay-only 设备直接 `cherry_send` | `connecting` 后 `connected`；消息送达 | 工具结果 + 桌面端会话 |
| 桌面端把 relay 指到**官方**入口后重新配对 | 明确失败 `relay-grant-required`，文案含「self-host / 官方 App」，不是超时 | 工具错误 |
| 中继进程关掉后配对 | `relay-unreachable`，错误里带中继 origin | 工具错误 |
| 先用直连配一次（v3 二维码），再在桌面端开 relay | 不需要重新配对：下一次握手学到 `relay`，`GET /devices` 出现「中继」行 | 设置页 / `GET /devices` |
| 设置页 | relay-only 设备显示「中继 + origin」和「没有直接地址」提示；有直连地址的只显示中继行 | 设置页截图 |
| 已配对桌面只通告官方 relay（grant 保护），设置页已打开 | 首次 401 后卡片显示「已停止重试」提示，**不刷新页面**；在设置页把该设备**禁用再启用**（新连接）后提示清除，401 后再次出现 | 设置页截图 |

失败时的第一手判断：`relay-grant-required` = 对端入口要求 Cherry Cloud 许可（我们永远不送 grant），
换自建入口；`relay-unreachable` = 会合地址连不上（TLS/端口/DNS），不是许可问题。

## 0.8.0 补充（#469 · Cherry Studio 2.2.12 · 协议 pin 0.14.1 / 工具面）

> 本轮走查的是 **2.2.12 上的协议面与新增工具面**，不是已发布插件的进程内 HTTP 面：用仓库里的
> `DeviceConnection` + `registerCherryTools` 直连 `10.6.0.4:23333`（ISV-ZYX，档案在
> `/dsh-home/cherry-remote/devices.json`），证明的是「线路/工具面在这台桌面上能工作」。
> 桌面端版本由维护者告知为 **2.2.12**；协议没有 app 版本字段，但 `connection.hello` 广告了
> `agentAvatarsVersion`（`avatars: 1`），据此可证它 ≥ 2.2.10。冒烟脚本是临时 vitest 文件，
> 跑完即删，未提交。桌面上留了一个本次新建的会话 `1386ca84-3add-46e2-b36a-9feb3f8d2575`
> （标题 `0.8.0 live smoke`）。

| 项 | 结果 | 观测 |
| --- | --- | --- |
| hello 协商结果 | 通过 | `heartbeatMs:20000`、`subscriptions:8`、`pageItems:100`、`inFlightRequests:16`、`unackedBytes:262144`、`messageSummaries:1`、`uploads:1`、`modelSelection:true`、`interactionForms:1`、**`avatars:1`**；线路版本仍是 `[1]` |
| `cherry_agents` 基础读取 | 通过 | 6 个 agent：Treasure / Cherry Assistant / 办公助理 / Cherry 小助手 / skillopt / 产品反馈；列表项带 `agentId`/`name`/`emoji`/`model`，**均无 `avatar` 描述符**（都是 emoji 头像） |
| `cherry_agents {includeAvatars:true}` | 通过（无头像可取） | 返回同样的 6 个 agent；因没有 `avatar` 描述符，没有任何 `avatarImage`，也没有发起取图——hello 位与三条前置门（附件服务、image 路由、能力位）均通过，坏消息只会在真头像上出现 |
| `agent.avatars.read` 真机字节往返 | **未走查** | 这台桌面上的 6 个 agent 都没有图片头像（没有 `lightDigest` 可传）；环回 fake 的 ⑲a–⑲g 覆盖取图、校验、预算与降级 |
| `cherry_tasks` 默认 `list` | 通过 | 1 个任务 `daily-briefing`（`taskId: b59cacdf…`，`status:"paused"`，`trigger:{kind:"cron",expr:"0 1 * * *"}`，`nextRunAt:null`，`truncated:false`） |
| `cherry_sessions`（不带过滤） | 通过 | `limit:5` 得 5 条；`limit:100` 得 31 条；条目含 `sessionId`/`agentId`/`workspaceId`/`workspaceKind`/`title`/`updatedAt`/`historyRevision`/`idleRevision` |
| `cherry_sessions {taskId}` | 通过（无正例） | 用上面那个 `taskId` 过滤返回 0 条——这台桌面没有任务关联会话；参数被对端接受（无 schema 拒绝），每条都正常应答 |
| `cherry_read` 的 `userTurnCount` | 通过 | 既有会话 `e8e2c8c0…`（`limit:3`）顶层 `userTurnCount:46`；新建冒烟会话读回时 `userTurnCount:1` |
| `cherry_read` 的 `{ref}` 内容路径 | 通过 | 会话 `36f88054…`（`limit:3`，21 个 part）：2 个 part 的内容 >4096 字符（最大 **14,664** 字符），**0 个 `unavailable`、0 个 `incomplete`**；另用 raw `agent.parts.list` 确认这些 part 在线上就是 `content.ref`（例如 `contentId: …:1:out`、`revision: 1786585219560`、`byteLength: "20478"`、sha256），所以内容确由 `agent.content.read` 取回并校验 |
| `cherry_create` | 通过 | `{device, agentId, workspaceId: 20c081c5…, title: "0.8.0 live smoke"}` → `status:"applied"`，`sessionId: 1386ca84…`，`workspaceKind:"registered"` |
| `cherry_send` + `cherry_read` 一轮 | 通过 | 发送 `Reply with exactly the word: pong` → `status:"completed"`，回执 `executionId: 24bced64…`，`text:"pong"`；`cherry_read` 读回 2 条消息（user 文本 + assistant reasoning，回复文本 `pong`），`userTurnCount:1` |
| `cherry_workspaces` | 通过 | agent `Treasure`（`6c08c098…`）有 5 个注册工作区，首个即 `20c081c5…` |
| 按方法 `-32601` 锁存 / 重连清理 | **未走查** | 本机只有一台 2.2.12，没有「部分注册」的桌面；环回 `㉛p`–`㉛s` 覆盖 |
| 内容读取重试（Task 4） | **未走查** | 真机没有注入 `RATE_LIMITED`/`TOKEN_EXPIRED`/`RESOURCE_EXHAUSTED` 的手段；环回 `④s1`–`④s7` + `connection.test.ts` 覆盖 |
| token 刷新（时钟偏移 / 反应式） | **未走查** | 真机没有制造时钟偏移/过期刷新的事件；单元/环回覆盖 |

**本轮未覆盖**（**不是通过**）：

- **真头像字节**：需要桌面上一个设了图片头像的 agent（`agent.agents.list` 才会带 `avatar` 描述符）。
- **任务关联会话的 `taskId` 正例**：这台桌面没有任务会话。
- **`-32601` 方法级锁存**、**内容读取重试**、**token 刷新**：都要故障注入或旧桌面，真机上没有构造。
- **配对、replay、多设备、交互应答、上传、`/scope`、设置页**：不在本轮改动面上，没有重跑。

**2026-12-31 宿主路径复核（已安装 0.8.0 · DSH 0.4.0-rc.2）**：

- 已安装 `dsh-cherry-bridge@0.8.0`（`dist/index.mjs` 与仓库 HEAD 的构建哈希一致）；在 `/workspace/dsh` 新建会话经宿主工具路径复测，并核对会话里的原始 tool call/result（不是直连脚本）：`cherry_devices` → ISV-ZYX `connected`；`cherry_tasks` → 1 个 `paused`；`cherry_sessions {limit:5}` → 5 条，`truncated:true` 且带 `resumeCursor`（未继续翻页）；`cherry_sessions {taskId}` → 0 条（参数被接受）；`cherry_read {limit:2}` → 顶层 `userTurnCount:1`（会话 `1386ca84…`）；`cherry_agents {includeAvatars:true}` → 6 条，均无 `avatarImage`（全是 emoji 头像）；`cherry_send {wait:true}` → `status:"completed"`、`text:"pong"`、`executionId: 2e5eaeea…`（目标为上面的 `0.8.0 live smoke` 会话）。
- 上表「本轮未覆盖」各项（真头像字节、`taskId` 正例、故障注入类路径，以及配对、replay、多设备、交互应答、上传、`/scope`、设置页）同样未在这条宿主路径上覆盖；这些仍是环回测试的覆盖范围。
