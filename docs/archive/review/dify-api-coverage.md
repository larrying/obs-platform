# 只看 API：现有接口能覆盖多少（对着 1212_1~7 逐字段核）

> 判定标准：**只用 HTTP API，不改页面**，能否拿到某个数据点。
> ✅ = 现有端点直接给；◐ = 现有数据能算/能用近似字段代替，但严格意义上缺；❌ = 端点里没有。
> 所有判定都在本地实例上实测过（`curl` 结果写在每节末尾的"证据"里）。

## 总览

| 图 | 数据点 | ✅ | ◐ | ❌ |
|---|---|---|---|---|
| 图 1 AI 应用概览 | 14 | 9 | 2 | 3 |
| 图 2 应用详情概览 | 16 | 9 | 2 | 5 |
| 图 3 智能体清单 | 8 | 6 | 1 | 1 |
| 图 4 会话分析 | 14 | 9 | 2 | 3 |
| 图 5 链路分析 | 12 | 11 | 0 | 1 |
| 图 6 模型分析 | 18 | 12 | 0 | 6 |
| 图 7 智能体多选 | 1 | 0 | 1 | 0 |
| **合计** | **83** | **56（67%）** | **8（10%）** | **19（23%）** |

**结论**：API 层面约 **2/3 的字段今天就能拿到**，剩下的 23% 集中在 6 个缺口上，**没有一个是架构问题**（都是聚合维度、时序、导出的增量）。

---

## 图 1｜AI 应用概览（9✅ / 2◐ / 3❌）

| 数据点 | 现状 | API |
|---|---|---|
| 会话数 | ✅ | `GET /overview?service=` → `overview.sessions` |
| 调用量 | ✅ | `overview.traces` |
| 活跃智能体数 | ✅ | `POST /facets {signal:traces,fields:[agent]}` → `values[].count`（>0 即活跃）|
| 活跃应用数 | ✅ | `GET /applications` 行数（`requests>0`）|
| 总 Token | ✅ | `overview.tokens` |
| 平均调用耗时 | ◐ | `overview` 只有 `p50/p95/p99`，**没有 `avg_ms`**（trace 口径 `breakdown` 的 `avg_ms` 恒为 0，见 G1）|
| 应用名 | ✅ | `/applications.app` |
| 来源（dify） | ❌ | 无 `source` 字段（只能从属性里猜）G6 |
| 智能体数量（含 0 调用的） | ❌ | 只能知道"有调用的"，没有注册表 G7 |
| 活跃智能体数（按应用） | ❌ | `applications` 无此列；`breakdown` 无 `field=app` G6 |
| 每应用调用量 | ✅ | `applications.requests` |
| 每应用平均耗时 | ◐ | 只有 `p95` G1 |
| 每应用成功率 | ✅ | `applications.error_rate`（百分数，`100-error_rate`）|
| 每应用 Token | ✅ | `applications.tokens` |

**证据**：`/overview` 返回键实测无 `avg_ms`；`/applications` 首行键 = `namespace, app, requests, errors, error_rate, p95, tokens, cost_usd, services, models, evals, eval_passed, eval_pass_rate`；`/breakdown?field=app` → `400 unsupported trace breakdown field "app"`。

## 图 2｜应用详情 · 概览（9✅ / 2◐ / 5❌）

| KPI | 现状 |
|---|---|
| 总请求量 / 错误量 / 模型调用总量 / 模型平均耗时 / 模型错误量 / Token 总量 / 会话数 | ✅（`/overview` + `/breakdown?field=model&scope=span`）|
| 平均耗时 | ◐ 同 G1 |

| 8 张图 | 现状 |
|---|---|
| 请求量、请求成功率、请求平均耗时 | ✅ `overview.series` 每桶带 `ts_ms,count,errors,p50,p95,p99,tokens,cost_usd`（成功率=1-errors/count，耗时可用 p50/p95）|
| Token 输入/输出/总 三条线 | ❌ series 只有合计 `tokens`（G2）|
| 模型调用次数 / 耗时 / 错误次数 / 成功率 | ❌ **没有 span 级时间序列**（`/query series` 只按 trace 计数，且标签只有 service）G2 |

**证据**：`overview.series[0] = {ts_ms,count,errors,p50,p95,p99,tokens,cost_usd}`；`POST /query {signal:traces,requestType:series,filter:model:gpt-4o}` → `series[].labels={service:...}`，点值 = trace 数（不是模型调用次数）。

## 图 3｜智能体清单（6✅ / 1◐ / 1❌）

| 列 | 现状 |
|---|---|
| 名称 / 调用量 / 错误量 / Token / 平均耗时 / 成功率 | ✅ `POST /facets` 或 `GET /breakdown?field=agent&scope=span`（`count/errors/avg_ms/tokens`，成功率=1-errors/count）|
| 智能体 ID | ◐ 已落 `attributes["dify.app_id"]`（1.13+ 根 span / 全版本节点 span），但**没有聚合端点** G4 |
| 智能体类型 | ❌ 无 `type`（可按根 span 名推导，但需要落列/聚合）G4 |
| 分页 | ✅ `limit/offset` 可加（breakdown 目前一次全量）|

**证据**：`/breakdown?field=agent&scope=span` → `[{key,count,errors,avg_ms,p95,tokens,cost_usd,share}]`；`/facets` agent 值 `AgentA(12)/AgentB(8)/5G_企微话术推荐(2)`。

## 图 4｜会话分析（9✅ / 2◐ / 3❌）

| 列 | 现状 |
|---|---|
| 会话ID / 智能体名 / 创建时间 / 耗时 / in-out-总 Token / 执行用户 / Traces 数 | ✅ `GET /sessions`（`session_id, agent, start_ms/end_ms, input/output_tokens, user_id, traces`）|
| 状态 | ◐ `error_count>0` 可派生 |
| 类型 | ❌ 无 |
| **按应用过滤** | ❌ `?app=` 被忽略（实测 17 vs 17），只有 `?service=`/`?agent=` 生效 G5 |
| 按智能体名过滤 | ✅ `?agent=`（17 → 2）|
| 字段-值查询 | ◐ `?q=` 文本搜索 + `min_turns/min_cost/has_error/min_duration_ms` |
| 导出 | ❌ 只有链路批量导出 G8 |

## 图 5｜链路分析（11✅ / 1❌）

| 列 | 现状 |
|---|---|
| 智能体名 / 会话ID / 输入 / 输出 / 调用时间 / 耗时 / in-out-总 Token / 状态 | ✅ `GET /traces?preview=1`（`input_preview/output_preview/input_tokens/output_tokens/session_id/status`）|
| 导出 | ✅ `POST /batch {action:trace_export}` |
| 类型 | ❌ 同 G4 |

## 图 6｜模型分析（12✅ / 6❌）

| 项 | 现状 |
|---|---|
| 4 个 KPI（调用次数/平均耗时/错误次数/Token） | ✅ `/breakdown?field=model&scope=span` |
| 3 个 Top5 排行（次数/耗时/Token） | ✅ 同一接口按 `count/avg_ms/tokens` 排序即可 |
| 表：模型名/调用量/错误数/Token/平均耗时 | ✅ 同上 |
| 表：输入 Token / 输出 Token | ❌ rows 只有合计 `tokens`（G2）|
| 4 张时序图 | ❌ 同图 2（G2）|
| 成功率 | ◐ 派生（1-errors/count）|

## 图 7｜智能体多选（◐）

- 选项列表：✅ `POST /facets {fields:["agent"]}`（或 `/breakdown?field=agent`）
- 实体下拉（ID + 名称 + 类型）：❌ 需要 G4

---

## 19 个 ❌ 收敛成 6 个 API 缺口

| # | 缺口 | 影响的数据点 | 改法 | 量级 |
|---|---|---|---|---|
| **G1** | 作用域与均值：`/overview` 忽略 `agent/app/model` 参数；trace 口径 `breakdown` 的 `avg_ms` 恒 0；无 `field=app` | 图1 平均耗时/每应用耗时、图2 平均耗时 | `Filter` 接通 rollup 查询（`span_1m`/`trace_1m` 加维度）；`breakdown` 补 `app`；trace 口径用 `SUM(duration_ms)/COUNT(*)` | 0.5–1 天 |
| **G2** | 缺 span 级时间序列 + Token 输入/输出拆分 | 图2 的 5 张图、图6 的 4 张图与 2 列 | `POST /api/v1/series`（或扩 `/query`）：`{scope:span, groupBy:[model\|agent\|tool], metrics:[count,errors,avg_ms,p95,tokens_in,tokens_out]}`，按 1m 桶从 `span_1m` 出；`breakdown` rows 补 `tokens_in/tokens_out` | 1–1.5 天 |
| **G4** | 智能体实体：无 ID/类型聚合 | 图3 ID/类型、图7 下拉 | ingest 落两列 `agent_id`（`metadata.app_id`）、`agent_type`（根 span 名 → `workflow/chatflow/agent`）；聚合端点 `GET /agents` | 1 天 |
| **G5** | 会话缺 `app` 过滤与类型 | 图4 按应用过滤、类型 | `ListSessions` 补 `app`（trace 反查，同 service 写法）；type 同 G4 | 0.3 天 |
| **G6** | 应用清单缺 `sessions/agent_count/active_agents/avg_ms/source` | 图1 的 3 列 + 2 个 KPI | `/applications` 增列（一次 SQL 附带子查询）| 0.5 天 |
| **G7** | `app_id → 名称` 注册表（1.6–1.12 老数据无 app_name） | 图3 名称（老版本）| 数据源页配置或 Dify API 拉取；接入层回填 | 0.5 天 |
| **G8** | 导出：会话/模型统计 | 图4/5 导出 | 复用 `/batch` 加 `session_export`/`model_export` | 0.3 天 |

> 说明：G1/G2 里有几项是**口径 bug 而不是缺功能**——例如 trace 口径 `avg_ms=0`，现在任何页面拿"平均耗时"都会是 0，这个必须修。

## 如果只做 4 件事

1. **G2 的 `tokens_in/tokens_out`**（`breakdown` 加两列）——1 小时，立刻让图 6 的表格完整。
2. **G1 修 `avg_ms` + `breakdown field=app`**——半天，修掉"平均耗时恒 0"这个假数据。
3. **G4 落 `agent_id/agent_type` + `GET /agents`**——1 天，图 3 的 ID/类型就有了。
4. **G2 的 span 级 series 端点**——1 天，图 2/图 6 的 9 张时序图全部有数据。

做完这 4 件，83 个数据点里 ✅ 会到 **74（89%）**，剩下的只是"来源"和"零调用智能体总数"两个需要注册表的字段。

---

## 本轮已落地（对应缺口 G1/G2 部分、G4、G5、G6 部分）

| 缺口 | 状态 |
|---|---|
| G1 trace 口径 `avg_ms` 恒 0 | ✅ 已修（rollup 补 `sum_dur`，老数据用明细 AVG 回填）|
| G1 `breakdown` 无 `field=app` | ✅ 已支持（trace 口径走明细，含精确 p95/avg）|
| G1 `/overview` 忽略 `agent/app/model` | ✅ 已支持（这三者强制走明细，p95 用精确值，会话数同步收窄）|
| G2 `tokens_in` / `tokens_out` | ✅ `breakdown` rows 已拆分（spans/metrics_1m/traces 三条路径）|
| G2 span 级时序 | ⬜ 未做（仍缺模型/智能体/工具的时间序列）|
| G4 智能体实体 | ◐ `GET /agents` 已上线（名称/类型/量/错误/成功率/token/耗时/p95/会话/活跃/分页），`id` 仍空 |
| G5 会话 `?app=` | ✅ 已支持 |
| G6 应用清单补充列 | ✅ `sessions/agent_count/active_agents/avg_ms/tokens_in/tokens_out` |
| G7 名称注册表 | ⬜ 未做 |
| G8 会话/模型导出 | ⬜ 未做 |
