# Dify + Phoenix 智能体监控（1212_1~7）功能拆解与覆盖分析

> 对象：公司内部「云服务平台 › 全链路监控 2.0 › LLM › 智能体监控」现有实现（Dify 经 Phoenix 产出 trace）。
> 目标：新平台**覆盖住**这些能力（已有真实用户），不要求像素级一致，但字段、口径、下钻路径不能少。
> 数据来自 7 张截图，逐张记录字段级信息；下文所有"现状"均对应本仓代码/接口实测。

---

## 一、逐图拆解

### 图 1｜AI 应用概览（`/pm-frontend/ai-application`）

**页面结构**：左侧一级菜单 `LLM › 智能体监控（AI应用概览 / 模型监控）+ 分析（趋势检测 / 堆栈分析）`；
顶栏 **系统选择器**（"5 AI原生应用开发平台"）+ **绝对时间区间**（2026-12-11 13:44 ~ 16:44）+ `label=30m`（聚合粒度）+ 浅色主题。

**概览 KPI（6 个）**：会话数 83 · 调用量 163 · 活跃智能体数 24 · 活跃应用数 11 · 总Token数 303,889 · 平均调用耗时(s) 53.76。

**AI 应用列表**（共 105 条，10/页，可按应用名搜索）：

| 列 | 示例 | 口径备注 |
|---|---|---|
| AI应用名称 | `dify-application-platform-gudaofuwu` | 看起来是 Dify 工作区/平台级应用 |
| 来源 | `dify` | 接入源，暗示未来可多源（phoenix/langfuse）|
| 智能体数量 | 187 | 该应用下注册的智能体总数 |
| 活跃智能体数量 | 0 | 窗口内有调用的去重数 |
| 调用量 | 3 | trace 数 |
| 平均调用耗时(s) | 1.99 | **单位是秒**，2 位小数 |
| 请求调用成功率(%) | 33.33 | 成功 trace / 总 trace；无流量时显示 100（有歧义）|
| 总Token数 | 0 | 输入+输出 |

### 图 2｜智能体监控详情 › 概览（应用 `dify-admin2`）

顶部应用下拉 + `ALL`（智能体多选）过滤器；6 个 tab：**概览 / 智能体 / 会话分析 / 链路分析 / 模型分析 / 工具分析**。

**8 个 KPI**：总请求量 23 · 平均耗时/s 17.35 · 错误量 1 · 模型调用总量 30 · 模型调用平均耗时/s 9.92 · 模型调用错误量 – · Token总量 84,194 · 会话数 8。

**8 张折线图（2 列）**：

1. 请求量（按 30m 桶）
2. token数量（**输入 Token / 输出 Token / 总 Token 三条线**）
3. 请求成功率（%）
4. 请求平均耗时（s）
5. 模型调用次数
6. 模型调用耗时（s）
7. 模型调用错误次数
8. 模型调用成功率（%）

关键词：**"请求"与"模型调用"两层口径平行展示**；成功率与错误次数都分两层。

### 图 3｜智能体 tab

搜索框「请输入智能体名称搜索」+ 表格（共 107 条）：

智能体ID（uuid）· 智能体名称（`IPCC_ZNZS_QWIJHLT(20261030_1)`、`5G_企微话术推荐（20260918_1）`）· 智能体类型（`advanced-chat` / `workflow`）· 请求调用量 · 请求调用错误量 · token总量 · 平均耗时(s) · 请求调用成功率(%)。

→ **智能体是一等实体**：有 ID、名称、类型、自己的指标；应用 = 智能体的容器。

### 图 4｜会话分析 tab

过滤器：`请选择类型` / `选择查询字段` / `请输入查询值` / `请输入智能体名称` + **导出**按钮。

列：会话ID · 智能体名称 · 类型（Chatflow）· 创建时间 · 耗时(s) · 输入Token · 输出Token · 总Token · **执行用户**（`ht_fengliya_kzx`）· **Traces**（该会话下的链路条数，1~5）· 状态（正常/异常）。

### 图 5｜链路分析 tab

同款过滤器 + 导出；共 23 条。

列：智能体名称（可点进链路详情）· 类型（Workflow / Chatflow）· 会话ID · **输入**（截断文本；Workflow 显示"开始时间: …"，Chatflow 显示用户原话"你好""客户：查账单"）· **输出**（`{"answer":"您好，请问有什么…"}` / `{"knowledge":...}` 截断 JSON）· 调用时间 · 耗时(s) · 输入Token · 输出Token · 总Token · 状态。

### 图 6｜模型分析 tab

KPI：模型调用次数 30 · 模型调用平均耗时/s 9.92 · 模型调用错误次数 0 · Token总量 84,194。

图：模型调用次数 / 模型调用耗时 / 模型调用错误次数 / 模型调用成功率（与概览里的 4 张同源）。

**Top5 排行（横向条形）**：模型调用次数排行、模型调用平均耗时排行（s）、模型Token消耗排行。

**模型调用统计表**：模型名称（`qwen38-27b-bw100-znzs` 等）· 调用量 · 错误数 · Token消耗 · 平均耗时(s) · 输入Token · 输出Token。

### 图 7｜智能体 tab + 智能体筛选下拉

顶部 `ALL` 下拉是多选智能体名称列表（`IPCC_ZNZS_QWIJHLT(20261030_1)`、`5G_企微话术推荐（20260918_1）`…）。
→ 过滤器是**实体多选**，不是字符串搜索。

---

## 二、他们的产品模型（推断 + 截图证据）

```
来源 source (dify)
└─ 应用 app        dify-application-platform-gudaofuwu   ← 工作区/平台级
   └─ 智能体 agent  IPCC_ZNZS_QWIJHLT(20261030_1)  type=advanced-chat|workflow|chatflow
      └─ 会话 session  e6def628-41e2-…   执行用户 ht_fengliya_kzx
         └─ 链路 trace  (23 traces / 8 sessions，一个会话多条链路)
            └─ span：模型调用 / 工具调用 / 知识检索 / 工作流节点
```

要点：

1. **"应用"不是业务应用，是 Dify 平台/工作区分组**；真正的业务对象是**智能体**。术语与我们现有 `app`（= 业务应用/服务）正好错位，接入时必须显式映射。
2. **类型枚举不统一**：智能体 tab 写 `advanced-chat`，会话/链路 tab 写 `Chatflow`——同一件事两种词。我们落地时定义一套枚举 + 展示名映射。
3. **两层指标平行**：请求层（trace）与模型调用层（LLM span）各自有量/耗时/错误/成功率。
4. **"活跃"= 窗口内调用量 > 0 的去重实体数**（187 个智能体里只有 0 个活跃，说明大量"僵尸机器人"——这个指标本身很有价值）。
5. **耗时单位是秒**（17.35s），我们是毫秒；导出/对齐时要注意。

---

## 三、功能清单与现状对照

| # | 功能 | 他们（截图证据） | 我们现状 | 差距 |
|---|---|---|---|---|
| F1 | AI 应用清单 + 概览 KPI | 图 1 | `/applications` + `applications.tsx`（requests/errors/error_rate/p95/tokens/cost/models/evals），页面有 4 个 KPI | ◐ 缺 **会话数、活跃智能体数、平均耗时、成功率** 4 列；缺"来源"维度；无分页（全量渲染）|
| F2 | 应用详情页（6 tab） | 图 2–6 | **没有 LLM 应用详情页**（只有 APM 服务详情 `/apps/:name`）| ❌ 需要新建 `/llm/apps/:app` |
| F3 | 请求层 4 图（量/成功率/耗时/错误） | 图 2 | `/overview` series（traces/spans/errors/tokens/cost），`Traces` 页有聚合栏 | ◐ 有量/耗时/错误，**成功率曲线**与 30m 粒度选择需补 |
| F4 | Token 三分（输入/输出/总） | 图 2 | trace/session 有 input/output；overview 只有 `tokens` 合计 | ◐ series 需加 in/out |
| F5 | 模型层 4 图（量/耗时/错误/成功率） | 图 2、6 | `/overview.by_model` 有量/耗时；**无模型调用错误数与成功率的时序** | ❌ |
| F6 | 智能体清单（ID/名称/类型/量/错误/token/耗时/成功率） | 图 3 | 只有 trace 上的 `agent` 字符串；无清单、无类型、无聚合 | ❌ **最大缺口** |
| F7 | 智能体多选过滤器 | 图 7 | 搜索 DSL `agent:`；无实体下拉 | ◐ |
| F8 | 会话列表（类型/耗时/in-out token/用户/Traces 数/状态） | 图 4 | `/sessions`（session_id, user_id, agent, turns, traces, error_count, input/output_tokens, cost, satisfaction）+ `/sessions` 页 | ◐ 缺 **类型、状态、创建时间列、导出**；缺字段-值查询组合 |
| F9 | 链路列表（输入/输出预览 + token + 状态） | 图 5 | `/traces?preview=1`（input/output_preview + tokens + status）+ `Traces` 页 + `TracePeek` | ◐ 缺 **类型列、会话ID列、导出** |
| F10 | 模型分析页（KPI + 4 图 + 3 个 Top5 + 统计表） | 图 6 | `/models` 页 + `/breakdown?field=model`（count/errors/avg_ms/p95/tokens/cost） | ◐ 无 Top5 排行图；无 in/out token 拆分；成功率/错误率列需补 |
| F11 | 工具分析 tab | tab 存在（未截内容） | `/overview.by_tool` + `Traces` 的 tool 过滤 | ◐ 无独立工具清单页（量/错误/耗时/成功率/Top5）|
| F12 | 活跃度指标 | 图 1 活跃应用/智能体 | 无 | ❌ |
| F13 | 导出（会话/链路/模型统计） | 图 4、5 导出按钮 | 只有批量任务导出链路（`/batch` trace_export）| ◐ 缺会话/模型统计导出 |
| F14 | 列排序 + 10/页分页 | 图 1、3、4、5 | 链路/会话有分页；应用清单无 | ◐ |
| F15 | 字段-值查询构造器 | 图 4、5（选择查询字段 + 值） | 自由 DSL 搜索 + 范围选择 | ◐ 对新手不如下拉友好 |
| F16 | 趋势检测 | 左侧菜单 | 无（有 `/problems` 异常与告警）| ❌ 内容未知，需确认 |
| F17 | 堆栈分析 | 左侧菜单 | 日志 patterns / 异常三层 | ◐ 内容未知 |

**已超出他们、不要丢的能力**：评估闭环（评分维度/按分筛链路/评估器作业/评分告警）、标注队列、Prompt 版本与 label、Playground 对比、数据集/实验、成本与定价、SLA/SLO、告警 webhook 自动化。

---

## 四、必须补的数据模型（否则 F6/F1/F10 做不出来）

### 4.1 智能体实体

```
agent { id(=dify app id / uuid), name, type, source, app, namespace, env, first_seen_ms, last_seen_ms }
```
- `type` 枚举：`chatflow | workflow | agent-chat | advanced-chat | text-generation`（Dify 侧值域），展示名映射：`advanced-chat → Chatflow`。
- `source`：`dify | langfuse | phoenix | otel`（"来源"列）。
- 聚合指标（按窗口现算，不落库）：requests, errors, success_rate, avg_ms, p95_ms, tokens_in, tokens_out, tokens, sessions, active。

### 4.2 属性映射（需真实样本确认）

Dify→Phoenix 的 trace 里，我们当前只按通用 OTel/Phoenix 语义解析。要拿到"智能体 ID/名称/类型"，需要确认实际属性键，候选：

| 目标字段 | 候选属性 |
|---|---|
| agent.id | `dify.app_id`、`dify.app.id`、`app_id` |
| agent.name | `dify.app_name`、`dify.app.name` |
| agent.type | `dify.app_type`、`dify.app.mode`、`dify.app.type` |
| session | `dify.conversation_id`、`session.id` |
| user | `dify.user_id`、`enduser.id` |
| app（工作区级） | `dify.tenant_id`、`service.name`（`dify-application-platform-*`） |

**需要一条真实 dify→phoenix 的 trace JSON（或测试环境地址）**来定稿；定稿后只改 `internal/ingest` 的映射表 + 一份 fixture，不影响其它方言。

### 4.3 口径定义（写进 API 文档，避免"成功率 100% 但其实没流量"）

- `requests` = 窗口内 trace 数；`errors` = 有 error span 的 trace 数（与现有 error_rate 一致）。
- `success_rate` = (requests - errors)/requests；**requests=0 时返回 null，不返回 100**。
- 模型层：`model_calls` = kind∈{llm,emb,rerank} 的 span 数；`model_errors` = 其中 status=error 的数量；`model_success_rate` 同式。
- `active_agents` = 窗口内 requests>0 的智能体去重数；`active_apps` 同理。
- 耗时对外提供 `avg_ms`/`p95_ms`，页面按需显示秒。

---

## 五、接口与页面落地建议

### 接口（全部只读，沿用现有 `from/to + namespace/env`）

1. `GET /api/v1/agents`：`from,to,app,type,source,q,active_only,limit,offset`
   → `{agents:[{id,name,type,source,app,namespace,env,requests,errors,success_rate,tokens_in,tokens_out,tokens,avg_ms,p95_ms,sessions,last_seen_ms,active}], total}`
2. `GET /api/v1/agents/{id}`：同上单条 + `series[]`（请求/耗时/错误/成功率/模型调用）。
3. `GET /api/v1/applications` 增列：`agent_count, active_agents, sessions, avg_ms, success_rate, source`。
4. `GET /api/v1/overview` 增 `scope=app|agent` 与 series 指标：`traces, errors, success_rate, avg_ms, tokens_in, tokens_out, model_calls, model_errors, model_success_rate, model_avg_ms`。
5. `GET /api/v1/models/stats`（或在 `/breakdown` 增 `tokens_in/tokens_out/errors/success_rate`）：`{models:[{name, calls, errors, success_rate, avg_ms, p95_ms, tokens_in, tokens_out, tokens, cost_usd}], total}`。
6. `GET /api/v1/tools/stats`：同上（工具名、调用量、错误、耗时、成功率）。
7. `GET /api/v1/sessions` 增列：`type, status, duration_ms, traces`（已有）；`GET /api/v1/exports/{sessions|traces|models}?format=csv`。

### 页面

- `/llm/apps`：应用清单补 6 列 + 活跃开关 + 搜索 + 分页。
- **`/llm/apps/:app`（新建）**：6 tab = 概览 / 智能体 / 会话 / 链路 / 模型 / 工具（复用现有组件：概览图用 `series`、会话/链路直接复用列表、模型与工具用新统计接口）。
- `/agents`（新建，或作为应用详情的 tab 独立成页）：智能体清单 + 多选过滤 + 排序/分页 + 点击进"智能体详情"（= 应用详情页加上 agent 过滤）。
- `/models`：补 3 个 Top5 排行 + in/out token 列 + 成功率。
- 会话/链路列表：加类型、状态、导出、字段-值查询构造器（保持 DSL，加下拉帮助）。

### 验收（可手算）

1. 智能体清单 `Σrequests` = `/traces?query=kind:llm` 的 `total`（同窗口同范围）。
2. 应用行 `sessions` = `/sessions?service=` 去重后条数。
3. `active_agents` = `agents` 里 `requests>0` 的条数。
4. 模型行 `tokens_in+tokens_out` = `/breakdown?field=model` 的 `tokens`。
5. `success_rate` 与 `errors/requests` 互补（误差 <0.01）。
6. 无流量时 `success_rate = null`（不是 100）。

---

## 六、分期建议

**P0（覆盖"已有人用"的日常路径，约 4 天）**
1. Dify 属性映射 + fixture（智能体 ID/名称/类型/会话/用户）——先要样本。
2. `/api/v1/agents` + 清单页 + 应用详情 6 tab 骨架（概览/智能体/会话/链路/模型/工具）。
3. `/applications` 补 6 列 + 活跃开关；`overview` 补 token 三分与模型层 4 指标。
4. `/models` 补 Top5 + in/out；会话/链路加类型/状态/导出。

**P1（体验对齐，约 3 天）**
5. 字段-值查询构造器（下拉 + 输入值，底层仍生成 DSL）。
6. 工具分析（清单 + Top5）。
7. 智能体多选下拉（实体选择，带搜索/最近使用）。

**P2（他们菜单里有、内容未截）**
8. 趋势检测：先在 `/problems` 上做"突增/突降"卡片（复用 rollup 对比窗口）。
9. 堆栈分析：复用日志 patterns + 异常三层聚合，按 trace 归并错误堆栈。

---

## 七、需要确认的 5 个问题

1. **"应用"与"智能体"的准确定义**：`dify-application-platform-*` 是工作区/租户，`智能体` 是 Dify App？类型枚举的完整值域是什么（advanced-chat/workflow/chatflow/text-generation/agent-chat）？
2. **能否给一条真实 Dify→Phoenix trace JSON**（或测试环境 OTLP 地址 + token），用于锁定属性键与类型枚举；否则映射只能靠猜。
3. **趋势检测 / 堆栈分析** 两个菜单的具体功能与页面（最好再截两张图）。
4. **导出格式与字段**（CSV？Excel？是否含输入/输出全文）。
5. **"成功率 100%（无流量）"** 是保持他们的显示，还是按我们的口径显示 `—`（我建议后者，避免误判）。

---

## 八、Dify → Phoenix 源码核对（`langgenius/dify@1.17.1`）

已读源码：
`api/providers/trace/trace-arize-phoenix/src/dify_trace_arize_phoenix/arize_phoenix_trace.py`（1580 行）
+ `api/core/ops/ops_trace_manager.py` + `api/core/ops/entities/trace_entity.py`。

### 8.1 真实属性合同（决定我们能不能看到"应用/智能体/会话/用户"）

| 层 | 属性 | 值/说明 |
|---|---|---|
| resource | `openinference.project.name` | Phoenix project。**没有 `service.name`** —— 他们的「AI 应用」= 这个值（`dify-application-platform-*`）|
| resource | `model_id` | 同 project 名（冗余）|
| 根 span | `dify_project_name` | project 名 |
| 根 span | `dify_trace_id` | Dify 内部 trace id |
| span | `openinference.span.kind` | `CHAIN`（根/节点）/ `LLM` / `TOOL` / `RETRIEVER` / `AGENT` |
| span | `input.value` / `output.value` + `input.mime_type` / `output.mime_type` | 输入输出，JSON 或 TEXT |
| span | `session.id` | 会话：`conversation_id` → 父 workflow_run_id → 本 workflow_run_id 依次兜底 |
| span | `metadata`（**JSON 字符串**） | 业务上下文，见下表 |
| LLM span | `llm.model_name`、`llm.provider`、`llm.token_count.prompt/completion/total`、`llm.input_messages.*`、`llm.invocation_parameters` | token 只在 >0 时写 |
| TOOL span | `tool.name`、`tool.parameters` | |
| 节点 span | `dify.node.execution_id/loop_id/loop_index/iteration_id/iteration_index` | 循环/迭代定位 |
| 合成包装 span | `dify.wrapper.synthetic/type/index/container_execution_id` | 迭代容器的占位 span |

`metadata` 里的键（`ops_trace_manager.py`）：

```
app_id, app_name(= Dify 应用名 → 他们 UI 的「智能体」), workspace_name(= Dify 租户名),
tenant_id, conversation_id, trace_session_id, workflow_run_id, message_id,
from_end_user_id, from_account_id, user_id, status, level, status_message,
trace_entity_type(workflow|message|tool|...), total_tokens, prompt_tokens, completion_tokens
```

**两个必须知道的坑**：

1. **`app_name` / `workspace_name` 只在企业遥测开关打开时才有值**（`is_enterprise_telemetry_enabled()`），
   否则是空串。所以"智能体名称"必须能回退到 `app_id`（我们侧再用注册表/命名规则补名），不能假设非空。
2. **节点 span 的 `metadata.app_name` 是 `node_execution.title`（节点标题），不是应用名**。
   识别方法：节点 metadata 有 `node_id`，根/实体 span 有 `trace_entity_type`。读错会把"LLM 节点"当智能体。

### 8.2 根 span 命名（决定"类型"与层级还原）

| 场景 | 根 span 名 | 形态 |
|---|---|---|
| 工作流 | `workflow_<workflow_run_id>` | 子 span = 节点 `<node_type>_<节点标题>` |
| 对话/Agent 应用 | `message` | 子 span = `llm`（一次回答一条）+ tool/retriever |
| 内容审核 / 建议问题 / 数据集检索 / 生成标题 | `moderation` / `suggested_question` / `dataset_retrieval` / `generate_name` | 独立 trace |
| 兜底 | `Dify` | |

→ **`type` 可以确定性推导**：`workflow_*` → `workflow`；`message` + `conversation_id` → `chatflow`；
有 `AGENT` kind 子 span → `agent`。不需要额外字段。

### 8.3 我们已对齐 / 本轮已补

| 能力 | 状态 |
|---|---|
| OpenInference span kind（LLM/TOOL/RETRIEVER/AGENT/CHAIN/EMBEDDING） | ✅ 原有 |
| `input.value`/`output.value` → 输入输出预览 | ✅ 原有 |
| `llm.model_name`、`llm.token_count.*`、`tool.name` | ✅ 原有 |
| `session.id` → 会话 | ✅ 原有 |
| **`openinference.project.name` → service/app 兜底** | ✅ **本轮新增**（否则全落 `unknown`）|
| **`dify_project_name` → service 兜底** | ✅ 本轮新增 |
| **`metadata` JSON → 智能体名/会话/用户/错误/`dify.*` 属性** | ✅ 本轮新增（含"节点 app_name 是标题"防护）|
| **`level=ERROR` 覆盖 span status=OK** | ✅ 本轮新增（Dify 节点内部捕获异常时 status 仍是 OK）|
| 智能体清单 API（`/agents`）与类型聚合 | ⬜ 待做（P0）|
| `app_name` 为空时的 `app_id → 名称` 注册表回退 | ⬜ 待做（P0，依赖企业遥测是否开启）|

### 8.4 端到端实测（本地）

按上述真实形态构造一条 Dify/Phoenix OTLP/JSON 推到 `:14320/v1/traces`，`/api/v1/traces` 回读：

```
service  = dify-application-platform-gudaofuwu   ← resource openinference.project.name
app      = dify-application-platform-gudaofuwu
agent    = 5G_企微话术推荐（20260918_1）          ← metadata.app_name
session  = conv-dify-77                          ← metadata.conversation_id
user     = ht_kzx                                ← metadata.from_end_user_id
tokens   = 420 / 80                              ← llm.token_count.prompt/completion
model    = qwen38-27b-bw100-znzs
```

单测：`TestDifyPhoenixMetadata`、`TestPhoenixProjectNameFallback`（`server/internal/ingest/semconv_test.go`）。

### 8.5 仍建议向对方确认的一点

他们 UI 的「智能体类型」显示 `advanced-chat`（智能体 tab）与 `Chatflow`（会话/链路 tab）并存，
而 Phoenix 侧没有显式的 app mode 字段（除非企业遥测 metadata 带 `app_mode`）。我们打算按 8.2 的根 span 推导，
展示名统一映射（`advanced-chat`/`chatflow` → 对话流，`workflow` → 工作流），需要对方确认这个映射是否符合业务预期。

---

## 九、版本兼容：1.6.0 → 1.17.1 的 Phoenix 实现差异

逐版本读了实现（每个版本都取原始文件，不是靠 changelog 推断）：

| 版本 | 位置 | 根 span 名 | 根 metadata 有 app_id/app_name？ | 节点 metadata | 会话来源 | 备注 |
|---|---|---|---|---|---|---|
| **1.6.0 – 1.12.x** | `api/core/ops/arize_phoenix_trace/arize_phoenix_trace.py` | `workflow` / `message` / `tool` / `conversation` / `moderation` / `suggested_question` / `dataset_retrieval` / `generate_conversation_name`（**纯枚举值，无 run_id**）| **没有**（provider 自己拼 `workflow_metadata`，只有 workflow_id/message_id/status/level/total_tokens）| `app_id`（= Dify App UUID）、`app_name`（**= 节点标题**）、`node_type`、`level` | `session.id = conversation_id`（workflow 无会话时为空）| node span 名 = `node_type`（`llm`/`tool`/…）|
| **1.13.0** | 同上 | 同上 | **有 app_id**（开始用 `trace_info.metadata`），`app_name` 仅企业遥测开启时 | 增加 `status_message` | 同上 | error 判定 `status == "failed"` |
| **1.14.0** | `api/providers/trace/trace-arize-phoenix/src/dify_trace_arize_phoenix/arize_phoenix_trace.py`（插件化）| 同上 | 同上 | 同上 | 同上 | 引入 `_NODE_TYPE_TO_SPAN_KIND`（llm/retrieval/tool/agent → kind）|
| **1.15.0 – 1.17.1** | 同上 | `workflow_<workflow_run_id>`、`message` | **有 app_id + app_name + workspace_name**（`metadata` 由 `ops_trace_manager` 注入，仍受企业遥测开关限制）| 增加 `dify.node.loop_id/iteration_id/…`、合成 wrapper span | **三级兜底**：`trace_session_id` → `conversation_id` → 父 workflow_run → 本 workflow_run | node span 名 = `<node_type>_<节点标题>`；`level` 用 `WorkflowNodeExecutionStatus.FAILED` |

（1.6 之前没有 Phoenix provider；1.14 起从 core 移到 `api/providers/trace/` 插件。）

### 9.1 对我们接入的影响

| 差异 | 影响 | 我们的处理 |
|---|---|---|
| resource 一直是 `openinference.project.name`，始终没有 `service.name` | 不回退就会全落 `unknown` | ✅ 已兜底（`baf35c1`）|
| 1.6–1.12 根 metadata **没有 app_id/app_name** | 老数据拿不到"智能体" | 只在**节点** metadata 里有 `app_id` → 我们落 `dify.app_id` 属性；名称需要 `app_id → 名称` 注册表（待做）|
| 1.13+ 才有 `app_name`，且受企业遥测开关限制 | 可能为空 | 已支持为空；待做注册表回退 |
| `workspace_name` **任何版本都没有直接写在 span 上**（1.15+ 才随 metadata 注入，且依赖遥测）| 不能用它当"系统/工作区" | 不用它做归并，仅作为 `dify.workspace_name` 属性透传 |
| 旧版根 span 名是 `workflow`，新版是 `workflow_<id>` | 类型推导不能精确匹配 `workflow_` | 用前缀 `workflow` 判断即可（两版都命中）|
| 旧版 node span 名 = `node_type`，新版 = `<node_type>_<title>` | 展示名不同 | 展示用 `name`，类型用 `openinference.span.kind`（两版都有）|
| 旧版节点 `app_name` = 节点标题 | 会污染"智能体" | ✅ 已按 `node_id` 区分（`baf35c1`）|
| 旧版 `session.id` 可能为空（workflow 未挂会话）| 会话页出现空行 | 空会话不归并（现状）；文档标注 1.15 前的数据会话完整度较低 |
| `user_id` 旧版是 `from_account_id`（坐席），新版优先 `from_end_user_id`（终端用户）| 同一列语义随版本变化 | 提取顺序已覆盖；文档标注"执行用户"在 1.15 前是坐席 |
| token/tool 属性 | 全版本都有 `llm.token_count.*`、`tool.name` | ✅ 原有 |

### 9.2 两代格式的实测结果

用两代真实形态各推一条 OTLP，回读 `/api/v1/traces`：

| | 1.15–1.17（新） | 1.6–1.12（旧） |
|---|---|---|
| service / app | `dify-application-platform-gudaofuwu` | `dify-legacy-project` |
| agent（智能体） | `5G_企微话术推荐（20260918_1）` | **空**（根 metadata 无 app_name）|
| 会话 | `conv-dify-88` | `conv-legacy`（来自 `session.id`）|
| 用户 | `ht_kzx` | 空（旧版根 metadata 只写 `user_id=from_account_id`，测试数据未带）|
| token / 模型 | 420/80 · qwen38-27b-bw100-znzs | 420/80 · qwen-max |
| 节点 span 的 `dify.app_name` | 不写（防护生效）| 不写（`app_name=问题分类节点` 被识别为节点标题后丢弃）|
| 节点 span 的 `dify.app_id` | 有 | 有（`app-old-uuid-1234`，可用于注册表回填名称）|

### 9.3 结论

- **接入层现在对 1.6–1.17.1 全版本可用**：服务/应用、会话、输入输出、模型、token、工具、错误都能正确解析。
- **唯一按版本降级的是"智能体名称"**：1.6–1.12 完全没有，1.13+ 需要企业遥测开关。要完整覆盖，补一张 `app_id → app_name` 映射（可按 Dify API 拉取，或由接入方在数据源页配置）。
- **`workspace_name` 不能当层级用**（历史上根本没发），他们的"应用"层级只能由 Phoenix project（`openinference.project.name`）承担——这与我们现在的映射一致。
