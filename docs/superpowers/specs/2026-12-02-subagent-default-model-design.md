# 委派的默认模型 + 设置页字段（设计）

日期：2026-12-02　分支（计划）：`feat/subagent-default-model`　前置：#421（模型选择）、#422（per-call 通道）

## 1. 要解决什么

`cherry_subagent` 的委派在桌面上建会话时**不带模型**，用桌面的默认。用户希望能配一个
「委派默认用这个模型」，并在设置页里看得见、改得动；老桌面（不认识模型选择）不应因此
不能用委派。

`#421` 已交付 `cherry_models` 与 `cherry_create` 的 `modelId`/`providerId`，并把「每次调用
传参」判定为不可实现（接缝没有 per-call 通道，见 #422）。本设计是那条路线的替代：**默认值
走配置，不经接缝**。

## 2. 约束（都已核对源码，不是假设）

1. **接缝没有 per-call 通道**：`ResolvedSubagentStartRequest` 只有 `cwd`；宿主把 spec 的未知
   字段展开给 `start()`，属未声明行为。配置是唯一「端到端可控」的入口。
2. **工具返回早于会话存在**：`cherry_subagent` 的 `execute` 返回 `{kind:'activation', subagentId, device}`；
   `provider.start()` 立刻返回 run handle，Cherry 会话在 `deps.run(...)` 里稍后才被创建
   （`node_modules/@deepseek-ai/dsh-subagent/lib/index.js:1924` 等 `start()`，而 `start()` 不等会话）。
   因此**跳过的事实不可能出现在工具结果里**——它到达调用方时，事实还没发生。
3. **宿主只在失败时带走 diagnostic**：`collectDiagnostic` 只在 `stopReason: "error"` 路径被读取
   （`lib/index.js:2842`）。成功的一次委派没有可携带结构字段的通道。
4. 配置文档模式已存在：`subagent.json`（0600、原子写、单调 revision、读改写锁），
   `resolveSubagentConfig` 是**唯一**字段裁判，store 只判锁与形状。
5. 能力位是 `hello.agentSessionModelSelection === true`；`sessions.create` 是 strict object，
   老桌面收到 `model` 会直接拒绝。

上面的 (2)(3) 推翻了 Q3 的字面答案（「结果里加 `modelSkipped`」）：**没有可承载它的通道**。

## 3. 目标与非目标

**目标**

- `subagent.json` 增加可选的 `defaultModel: { modelId, providerId }`，设置页可读可写。
- 委派建会话时：能力位在 → 带上 `model`；不在 → 不发，并让「这次没用你配的」**在操作者能看见的
  地方**出现。
- 配置写坏（半对、非字符串）由 resolver 报，页面显示，保存不被拒绝（与现有 `/subagent` 一致）。
- 老桌面/没有能力位的设备照常委派。

**非目标**

- 不做 per-call 覆盖（#422 另裁）。
- 不改 `cherry_create`（显式参数优先，不继承默认）。
- 不做「按任务自动挑模型」。
- 不把默认模型写进 profile YAML（只在 `subagent.json`）。

## 4. 方案（选定）与落选者

| 方案 | 结果 | 理由 |
| --- | --- | --- |
| **A. 配置默认 + 不支持则跳过** | **选定** | 只有配置端到端可控；默认值是便利而非指令，老桌面不该被锁死 |
| B. per-call 经接缝 | 落选 | 未声明行为，宿主改逐字段构造即静默回退，客户端无法验证（#422） |
| C. 老桌面直接失败 | 落选 | 配置一开，老桌面用户就不能委派；失败点离操作者很远 |
| D. 静默用桌面默认 | 落选 | 违反「如实披露」；用户以为配了却没用上 |

## 5. 决策记录

| # | 决策点 | 结论 |
| --- | --- | --- |
| D1 | 默认模型存哪 | `SubagentConfig.defaultModel?`，即 `subagent.json` |
| D2 | 老桌面 | 跳过：不发 `model`，照常委派 |
| D3 | 跳过可见性 | **设置页 + 一次 warn 日志**（工具结果与完成通知都没有通道，见 §2.2/2.3） |
| D4 | 半对配置 | resolver 报 `model-pair-incomplete`；store 照存，页面显示，保存不拒 |
| D5 | 页面候选来源 | 新增 `GET /subagent/models?device=&agentId=`，照 `targets` 样板：永远 200、问题带内、老桌面回 `{unsupported:'model-selection-unsupported'}`。**`agentId` 两者都必填**——原稿写的是 `[&agentId=<id>]`，实现时核对协议：`agent.models.list` 的 params 是 strict object 且 `agentId: z.ZodString`，缺了就是 malformed params，所以它不是可选参数 |
| D6 | `cherry_create` 是否继承 | 不继承 |
| D7 | 路由覆盖 | `routes[]` 不覆盖模型（本轮）；只有全局默认 |

## 6. 形状

**配置**（`subagent.json` 的顶层，与 `enabled`/`device` 同级）：

```jsonc
{ "defaultModel": { "modelId": "glm-5.3", "providerId": "p-1" } }
```

resolver 的判定：非对象 → `not-object`；缺键/空串 → `missing`/`empty`；只给一半 →
`model-pair-incomplete`（新增码，与工具错误码同名）。

**建会话**（`src/tools.ts` 的 `#startSubagentRun`，行 6734 的 `agent.sessions.create`）：

```text
if (config.defaultModel && connection.limits.modelSelection === true)
    params.model = { modelId, providerId }
else if (config.defaultModel)
    warn("默认模型未生效：此桌面不支持会话级模型选择")   // once per connection
```

**HTTP**：`GET /subagent/models?device=<selector>&agentId=<id>`（两个都必填，见 D5 的更正）
- 200 `{ models: [...] }`（`{modelId, providerId, name, providerName?}` 白名单投影）
- 200 `{ problem: {code,…} }`（设备不可达/歧义/未配对，复用 `targets` 的同一套）
- 200 `{ unsupported: 'model-selection-unsupported' }`（能力位缺席）
- 400 缺 `device` 或 `agentId`（后者是协议要求，不是页面习惯）

**设置页**：`SubagentPanel` 增加一个「委派默认模型」下拉（来自 `/subagent/models`，可清空），
`unsupported` 时显示只读提示并保留已存值；`model-pair-incomplete` 时显示问题、保存不禁用。

## 7. 测试与验收

- 单测：resolver 的 `model-pair-incomplete`、非对象、半对、全对；`sameSubagentResolution`
  把 `defaultModel` 纳入比较（`SUB-46e`）。
- 集成（loopback fake）：能力位在 → 建会话请求带 `model`；能力位缺席 → 请求**不含** `model`，
  且委派照常完成、warn 只出一次；fake 的 `refuseModel` 命中时委派失败，`failureReason` 为
  `MODEL_UNAVAILABLE`（默认值也是值，失败要如实报，且 CODE 要断言、不能只断言散文）。
- 引擎级（`listModels` 本身，`tests/integration/subagentTargets.test.ts`）：投影字段白名单、
  只取一页、`truncated` 的含义、无能力位不发请求、`-32601` 折叠成同一个 `unsupported`、
  未知设备的带内裁决。
- HTTP：`/subagent/models` 的 200/200/200/400 四态；`subagentBody` 带出 `defaultModel`。
- 变异验证：删掉能力位判断（老桌面也发 model）、删掉 warn、删掉 resolver 的 pair 判定，各自变红。
- 真机：等含本改动的构建装上后，在设置页选一个模型 → 委派一次 → 在桌面端会话里确认用的是它；
  老桌面路径仍标「未真机验证」。

## 8. 留给实现者的判断

- warn 的节流粒度（每连接一次 / 每设备一次）——倾向每连接一次，和 `#forgetDevice` 的日志粒度一致。
- `/subagent/models` 是否复用 `cherry_models` 的 `#aggregate`（已复用：共用的 `#walkModels`
  也负责把 `-32601` 折成同一个 verdict）。`limit` 取 `SUBAGENT_MODEL_PICKER_PAGE`，所以
  `truncated` 的含义就是「超过一屏」，与页面文案一致。

## 9. 与 #422 的关系

#422 的验收允许「明确记录本仓库不做 per-call」并关闭。本设计交付 D11（配置默认）后，
#422 只剩「per-call 覆盖默认」这一层，仍等宿主通道；本轮不关闭它。