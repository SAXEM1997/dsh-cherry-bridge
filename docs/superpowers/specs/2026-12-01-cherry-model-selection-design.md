# dsh-cherry-bridge：会话级模型选择设计文档

状态：设计待批准
日期：2026-12-01
调研记录：`_research/notes/2026-11-30-cherry-studio-2.2.6-and-app-0.6.4.md`（gitignored，含逐条出处与行号）
前置：`#417`（2.2.5 真机冒烟）、`#420`（`engines.dsh` 的 alpha 线披露）

---

## 1. 目标与背景

桌面端 **2.2.5** 起，remote 客户端可以为**新会话**选择一个桌面端的 Agent 模型：hello 广告
`agentSessionModelSelection`，`agent.models.list` 列出可选模型，
`agent.sessions.create` 多了一个**可选** `model: {modelId, providerId}`，模型不可用时回
`MODEL_UNAVAILABLE`。官方 app 0.6.4 已实现，且粒度是「新建会话时选」，**不是**每条消息可换。

本插件的两处建会话（`cherry_create`、`cherry_subagent`）都不带 `model`，所以远程建出来的会话
一律用桌面端默认模型；调用方也看不到有哪些可选。这是一个功能缺口，不是缺陷：老桌面（≤2.2.3）
的 `sessions.create` 是 **strict object**，多一个 `model` 键会被直接拒绝，所以任何实现都必须
先看 hello 能力位。

## 2. 决策台账

| # | 决策点 | 结论 | 依据 |
| --- | --- | --- | --- |
| D1 | 作用范围 | `cherry_create` 与 `cherry_subagent` **两个入口都加** | 两者调同一个协议方法；只改一处会让「远程建会话」出现两套词汇。共享一个校验 + 发送的 helper |
| D2 | 模型发现 | 新增第 16 个工具 **`cherry_models`**（`agent.models.list`，`search` 直通） | 只靠报错拿不到 `providerId`，而 `sessions.create` 要求成对；`cherry_agents` 的 `model` 只是**当前**模型，不是可选全集 |
| D3 | 老桌面收到 `model` | **报错拒绝**：`model-selection-unsupported` | 静默忽略等于回答「按你选的建了」而实际用了默认模型，违反如实披露 |
| D4 | `MODEL_UNAVAILABLE` | **原样透出**，回答里附 `providerId` / `modelId` | 自动退回会创建一个调用方没要求的会话，属于替他做决定 |
| D5 | subagent 的模型来源 | **每次调用传参**，不加配置项 | 委托是实验性功能；配置项会让「同一路由两次运行用不同模型」不可解释 |
| D6 | 参数形状 | **扁平** `modelId` + `providerId`，必须成对；缺一半在本地报 `model-pair-incomplete` | 与现有 `device` / `agentId` / `workspaceId` 一致；不做名字解析，不做魔法 |
| D7 | 工具可见性 | `cherry_models` **始终注册**，能力在回答里体现（能力位缺席 → `model-selection-unsupported`） | 沿用 ADR-0001 的「可发现而非预注册」：`agent.tasks.*` 就是这么处理的；隐藏工具等于让调用方无法得知「这台桌面不支持」 |
| D8 | 逐消息换模型 | **非目标** | 官方 app 的 `modelSelection` 仍是 `false`；协议也没有通道 |
| D9 | 协议钉 | `0.8.0` → **`0.10.0`**（类型来源），transport 仍 `0.2.5` | 0.2.8 只改 `LICENSE` 与 `package.json`，无需跟进 |
| D10 | 可观测性 | `diagnostics` 的设备信息里加一个能力位字段，与 `messageSummaries` 并列 | 运维排障要看「这台桌面到底支不支持」，而不是从失败里反推 |

## 3. 协议面（0.10.0，已核对）

- hello：`agentSessionModelSelection?: boolean`。**缺席 ≠ false**：≤2.2.3 没有这个键，缺席时
  一律按不支持处理，绝不默认成 `false` 再发请求。
- `agent.models.list`：`{agentId, search?, cursor?, limit?}` →
  `{items: [{modelId, providerId, name, providerName}], nextCursor: string | null}`。`search`
  是服务端空格分词 AND 过滤。
- `agent.sessions.create`：两个 workspace 分支都新增**可选** `model: {modelId, providerId}`。
- 错误码：`MODEL_UNAVAILABLE`（Cherry Cloud 权益刷新失败、或选中的模型已不可用）。

## 4. 行为定义

**带模型建会话**（`cherry_create` / `cherry_subagent`）：

1. 只给 `modelId` 或只给 `providerId` → `model-pair-incomplete`（本地，不上线）。
2. 成对但 hello 能力位缺席 → `model-selection-unsupported`，消息写明「升级到 2.2.5+ 或省略 `model`」（本地，不上线）。
3. 能力位在场 → 请求里带 `model`；桌面回 `MODEL_UNAVAILABLE` → 原样返回，附上两个 id。
4. 不带模型 → 行为与今天完全一致（不发 `model` 键，老桌面照常工作）。

**列模型**（`cherry_models`）：

- 能力位缺席 → `model-selection-unsupported`（同一个码，调用方只需判一个）。
- 分页沿用 `#aggregate` + `ListResumeBinding`：`method: 'agent.models.list'`，binding 含
  `agentId` 与 `search`，因此换了搜索词的 cursor 会被本地拒绝（既有规则）。

## 5. 测试与验收

- 契约测试：能力位缺席时**不发** `model` 键；成对校验；`cherry_models` 的分页与 cursor 绑定；
  `diagnostics` 字段。每个守卫一个变异，删掉对应实现必须变红。
- loopback fake：hello 增加该能力位、注册 `agent.models.list`、支持 `sessions.create` 的
  `model` 与 `MODEL_UNAVAILABLE`。
- 真机：2.2.5 上「列模型 → 用指定模型建会话 → 发送」；同时用一台 ≤2.2.3 的桌面验证
  `model-selection-unsupported`（当前只有 2.2.5，老桌面路径若无法真机验证，就在 e2e 里
  如实标注「未真机验证」）。
- 文档：README 中英的工具表各加一行 + 兼容段补一句；`src/AGENTS.md` 的协议表与版本行更新；
  `CHANGELOG` 的 0.5.0 段按既有格式写。

## 6. 非目标

- 逐消息换模型（`cherry_send` 不变）。
- 模型推荐、自动挑模型、按任务路由到不同模型。
- `providerName` / `name` 之外的展示字段；不做名字到 id 的解析。
- 配置项默认模型（`SubagentConfig.model` 之类）。
- `--provenance` / OIDC trusted publishing（与本功能无关，仍单独决定）。

## 7. 修订（2026-12-01，实施中发现）

**D5 被推翻。** `cherry_subagent` 的模型无法「每次调用传参」：模型只能经 DSH 子智能体接缝
（`startActivation` → `provider.start`）到达 provider，而接缝的 `ResolvedSubagentStartRequest`
只声明 `cwd`，没有 per-call 通道。宿主当前把 spec 的未知字段 `...request` 展开传给 `start()`
（`@deepseek-ai/dsh-subagent` `lib/index.js:1599-1613`），所以技术上可以「借道」，但这是**未声明
行为**：宿主一旦改成逐字段构造，模型就会静默回退到桌面默认，而协议不报告会话的模型，客户端
**无法验证**它是否生效——正是本仓库禁止的静默失真。因此不采用。

**替代路线（D11/D12）：**

| # | 决策点 | 结论 | 依据 |
| --- | --- | --- | --- |
| D11 | 委派的模型 | 本轮**不做** per-call；改为**配置里的默认模型**（设置页可配），由 provider 自己读，端到端可控 | 用户 2026-12-01 裁决：「选 A 的同时考虑界面做一个可配的默认值」；配置不经过接缝，无未声明依赖 |
| D12 | 默认模型遇到老桌面 | **跳过并如实上报**：不发送 `model`，回答里带 `modelSkipped: 'model-selection-unsupported'` | 默认值是便利而非指令；拒绝对老桌面用户等于配置一开就不能用。但「用了默认而不是你配的」必须可见 |

per-call 的 `cherry_subagent` 模型选择单独开 issue，等宿主提供受支持的通道。

**本轮范围收敛为**：`cherry_models`、`cherry_create` 的 `modelId`/`providerId`
（两臂均已实现并变异验证）。配置默认模型与设置页字段作为下一批，单独分支与 PR。
