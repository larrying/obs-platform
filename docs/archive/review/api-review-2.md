# API 二次 review（2026-12-15）

目标：在 SQLite 版引入内部测试环境前，对全部 `/api/v1/*` 做一轮"前端能否稳定消费"的复查，重点看参数校验、空值语义、口径一致性、租户隔离与部署中间件。

## 结论

本轮共修掉 **12 类高确定性问题**，全部有 live 请求或单测证据。修复后：

- `api-ui-consumer.py`：**91/91**（修复前 62/65，测试自身用 2026-12-11 硬编码时间）
- `api-contract.py`：**88/106**（其余 18 条均为占位 id `{id}` 的预期 400/404）
- `gt-check.py` **50/50**、`ai-accuracy.py` **12/12**、`logstore-contract.py` **17/17**
- `go test ./server/...` 全绿；`ui-time` 16/16、`ui-ai-sweep` 33/33、`ui-apm-traces` 33/33、`ui-eval-loop` 15/15
- 空窗口 GET 巡检：除基础设施缺测字段（`qps`/`lag`/`conns` 等，表示"无该指标"）外，不再出现 `null` 数组；`openapi.yaml` 示例中的 `series`/`experiments`/`channels` 也已改为 `[]`

## 已修复

| # | 问题 | 修复 |
|---|------|------|
| 1 | 非法 `from`/`to` 静默忽略，落回 1h；`to` 不支持相对窗 | `parseRange` 严格校验，非法格式/`from>=to`/超 90 天返回 400 中文；`to` 支持相对窗（`to=1d` = 一天前） |
| 2 | `/traces?limit=abc` 响应 `limit:0` 但实际按 50 取数 | handler 调 `Filter.Normalize()`，回显真实 limit/offset |
| 3 | `/series?step_ms=0/1/999999999999` 原样回显，store 内部却夹紧 | `step_ms` 只允许 `60000..86400000` 整数，否则 400；空结果 `series: []` |
| 4 | `/traces/{id}` 详情用截断 span 现算 summary，丢 `namespace/app/agent_id/agent_type`，超大链路 token/cost/error 失真 | SQLite/Doris 都优先读 `traces` 汇总行；旧库缺行才回退 span 汇总，并补全归属字段；tenant 为空默认 `default` |
| 5 | `/agents` 的 30d p95 恒 0（内部硬限制只算 24h 内明细） | 去掉 24h 截断，按所选窗口算精确最近秩 p95；实测 30d AgentA=2100ms、AgentB=2900ms |
| 6 | `/rootcause` 空窗口 `impact`/`hypotheses`/`path`/`drills` 返回 null；赋值处又覆盖回 nil | 初始化空数组并在赋值处兜底；live 空窗口递归检查无 null |
| 7 | `/spans`、`/overview`、`/servicemap`、`/prompts`、`/platform/cost`、`/investigations`、`/problems` 等空窗口返回 null 数组 | 统一初始化为 `[]` |
| 8 | `control`/`alerts`/`eval`/`sessions`/`problems` 等 handler 忽略 `s.filter` 参数错误 | 全部返回 400，不再用零值 Filter 继续查询；`problems?status=evil` 返回中文 400 |
| 9 | `/alert-rules` 中 `channels` 为 null | 响应归一化为 `[]` |
| 10 | CORS 预检头不含 `X-Obs-Token`，网关/门户场景会被浏览器拦下 | `Access-Control-Allow-Headers` 补 `X-Obs-Token`（仅在配置的 Origin 白名单命中时下发） |
| 11 | gzip 中间件包住 ResponseWriter 后丢失 `http.Flusher`，SSE 不能及时 flush | 实现 `Flush()` / `Unwrap()`，补 `Vary: Accept-Encoding` |
| 12 | 多租户下若干 span 子查询/预览未带 tenant 条件，同 `trace_id` 可能串租户 | `whereTraces` 的 EXISTS/预览子查询与 `ListSessions` 反查补 `tenant = 外层.tenant` |

### 同步更新的契约与测试

- `api/openapi.yaml`：时间窗说明（`from`/`to` 相对窗、非法 400）、`/series` 的 `to`/`step_ms` 约束与 400、空窗口示例 `[]`、`channels` 示例 `[]`。
- `scripts/test/api-ui-consumer.py`：`NOW` 改为当前时间，避免数据过期导致 62/65 假失败。
- `scripts/test/ui-time.mjs`：左侧分组旧选择器「日志」已不存在，改为「APM」（被测行为仍是点面板外部关闭）。
- `server/internal/api/api_validation_test.go`：新增时间窗/limit 回显/series step/problems status 回归用例。
- `server/internal/store/sqlite/sqlite_test.go`：新增 `TestGetTraceSummaryUsesTraceRow`。

## 复验证据

```text
GET /api/v1/traces?from=30d&limit=abc        → limit:50
GET /api/v1/series?step_ms=0                 → 400 step_ms 必须是 60000 到 86400000 之间的整数（毫秒）
GET /api/v1/series?from=1h                   → series:[]（不是 null）
GET /api/v1/rootcause?from=1h                → impact/hypotheses/drills 均为 []
GET /api/v1/problems?status=evil             → 400 status 只能是 open/ignored/closed 或不传
GET /api/v1/alert-rules?from=1h              → rules[].channels 全为 []
GET /api/v1/traces/{id}                      → summary.namespace/app/agent_id/agent_type 与列表一致
GET /api/v1/agents?from=30d                  → p95_ms: AgentA 2100 / AgentB 2900
```

契约文件用 `yaml.CSafeLoader` 解析通过（146 个 OpenAPI path）；纯 Python `safe_load` 在该 255KB 文件上会非常慢，校验脚本请用 C loader 或 Go 侧。

## 仍未改（有意保留，需产品决策）

1. `/applications` 仍固定 `LIMIT 200` 且无 `total`：应用量超过 200 时前端无法分页；当前内部测试规模足够，若放开需补分页契约。
2. `eval_scores` 表没有 tenant 列：分数按 trace/score 查询时租户隔离只能依赖 trace 归属，极端同 ID 跨租户场景无法完全隔离。
3. `LIKE '%q%'` 搜索未转义 `%`/`_`：按字面量搜 `100%` 会变成通配符；属于搜索语义优化，不影响主流程。
4. 基础设施接口中 `qps/lag/hit_rate_pct/conns/uptime_s` 允许 null，语义是"该实例/指标当前未采到值"，不是空数组问题；UI 已有 `—` 展示。
5. `api-contract.py` 18 条失败是占位 `{id}` 的预期 400/404，并非接口缺失。

## 内部测试环境注意

- 默认 SQLite，无需 ClickHouse；备份整个 `data/` 下的 `obs.db*` 文件。演示数据由 `OBS_DEMO_SEED=1` 控制（不设置则不灌演示数据）。
- `OBS_TOKEN` 是门户→上游实例的 `X-Obs-Token` 服务级凭证，**不要给浏览器直连的 UI 配**，否则页面 API 会 401；单实例内网测试用默认无鉴权 + 反代隔离即可。
- 浏览器入口若走反代，确认反代放行 `Accept-Encoding`（门户场景另需 `X-Obs-Token`）。
- 时间参数统一用 `from=6h` / `to=1d` 或 epoch 毫秒；不要依赖非法参数静默 fallback。
