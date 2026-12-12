# API 三层 review loop（tokens/avg/app/agents 这一批）

范围：`breakdown tokens_in/out`、trace 口径 `avg_ms`、`field=app`、`/overview` 作用域、`/sessions?app=`、
`/applications` 六个新列、新增 `GET /agents`。

## Loop 1｜API 自测（以「能不能画界面」为标准）

| # | 发现 | 修复 | 证据 |
|---|---|---|---|
| 1 | `/agents?offset=99&limit=100` → `{agents:[], total:0}`：翻页翻过头时窗口函数没有行，total 丢成 0 | 无行且 offset>0 时单独跑一次 COUNT（先写成 `SELECT 1 `+inner 语法错误，被自测抓到，改为 `(`+inner+`)`）| 修复后 `total:2` |
| 2 | `limit=9999` / `limit=-5` 原样回显，实际却按默认值取数（历史同类 bug 又出现在新端点上）| handler 夹紧到 1..500 并回显真实值 | `limit:100` |
| 3 | **链路 `agent` 被根 span 的空值覆盖**：多数 SDK 只把 `gen_ai.agent.name` 放在 `agent.run` 子 span，根 span 是 HTTP server span；聚合逻辑 `if s.IsRoot(){ a.agent = s.Agent }` 无条件覆盖 → Dify demo 12 个智能体全是 `(unknown)` | 改成「任意 span 可提供 + 根 span 仅在非空时覆盖」，会话聚合同样处理 | 推一条「根无 agent / 子有 agent」的 OTLP，回读 `trace.agent = ChildOnlyAgent`；重新灌数后 `/agents?env=test` 从 0 → 12 |
| 4 | 测试实例（:18792）仍跑旧二进制 → `/agents` 404、`env=test` 取不到数 | 重启 test 实例纳入流程（`_fresh` 里已有，本轮补做）| `env=test` 返回 12 行 |

## Loop 2｜口径一致性（同一事实在多处必须相等）

| 检查 | 结果 |
|---|---|
| `Σ agents.requests` = `/traces` total | 20 = 20 ✅ |
| `Σ applications.requests` = `/traces` total | 20 = 20 ✅ |
| 单智能体：`agents.requests` = `/overview?agent=` traces = `/traces?agent=` total | 12 = 12 = 12 ✅ |
| 单智能体 token：agents = overview | 1800 = 1800 ✅ |
| 单应用：`/applications` 与 `/breakdown?field=app` 的 req/avg/p95/in/out | 12/1550/2100/1200/600 完全一致 ✅ |
| 模型维度无 `(unknown)` 行、`tokens = tokens_in + tokens_out` | ✅（embedding 的 kind 是 `other`/`embedding` 两种写法，白名单已覆盖）|
| type 推导：`workflow_*`→workflow、`message`→chatflow、含 agent→agent | 推 2 条 Dify 形态 OTLP 验证 ✅ |
| 默认不展示 `(unknown)` 智能体 | ✅；`include_unknown=1` 可看（demo 数据里 61 行）|

## Loop 3｜边界 / 性能 / 回归

| 检查 | 结果 |
|---|---|
| `from=30d&limit=100` 三次耗时 | 18ms / 20ms / 6ms（traces 表 + 窗口函数，无全表 json_extract）|
| 空窗口 `/agents` | `agents:[] total:0`（不是 null）✅ |
| `type=nope` | 400 中文 ✅ |
| `q=契约`（中文子串） | 命中 2 条 ✅ |
| `p95 ≥ avg`、`success_rate = (req-err)/req` | 断言通过 ✅ |
| spec/scaffold | `/api/v1/openapi.yaml` 200，`/api-reference` 出现「智能体清单」，契约巡检「未文档化」-1 |
| 全量回归 | gt-check **50/50**、ai-accuracy **12/12**、api-ui-consumer **83/83**、api-contract **71/84**（其余为占位 id 的 400/404）、`go test ./server/...` 全绿 |

## 风险 / 已知限制（写进下一轮）

1. `GET /agents` 的 `id` 恒为空：Dify `app_id` 还在 span attributes 里，需落列或在 agents 查询里做一次限额属性扫描。
2. 清单只含「窗口内有调用」的智能体；零调用的智能体需要 `app_id → 名称` 注册表（G7）。
3. `agent` 归因取根 span，根为空时取**第一个**非空子 span；一条链路内有多个 agent 时只保留一个（与 trace 口径一致，但不等价于 agent tracking）。
4. `/overview` 带 `agent/app/model` 时走明细（rollup 无这些维度），窗口上限沿用 31 天钳制；超大窗口下比 rollup 慢。
5. `trace_1m.sum_dur` 是新列：补列前写入的老 rollup 行为 0，查询时用明细 AVG 回填（>31 天窗口无回填）。

## 下轮重点

- `/agents` 落 `app_id`（属性列或读时限额扫描）+ 注册表回填名称；
- 模型/智能体/工具的 **span 级时序**端点（G2 剩余部分）；
- 会话 `type`、`/exports`（session/model CSV）。
