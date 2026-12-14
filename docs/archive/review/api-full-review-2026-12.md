# API 全量 review（2026-12）

> 范围：`server/internal/api` 的全部路由 vs `api/openapi.yaml`，含 spec 正确性、参考页渲染、真实可访问性。
> 结论：**代码 179 条 API 路由已 100% 进入 spec，spec 里也没有已下线路由；参考页可正常渲染 182 个接口（含 3 个非 `/api/v1` 端点）。**

## 1. 结果

| 指标 | review 前 | 现在 |
|---|---:|---:|
| 代码 API 路由 | 179 | 179 |
| spec 中 `/api/v1` operation | 136 | **179** |
| 未文档化 | **46** | **0** |
| 只在 spec（已下线/写错） | **3** | **0** |
| 缺少 `operationId` | 38 | 0 |
| 200 响应无 schema | 18 | 0 |
| 重复 path key | 1（生成过程中） | 0 |

- `api/openapi.yaml`：146 个 path、179 个 `/api/v1` operation（另含 `/metrics`、`/readyz`、`/v1/traces`）。
- 参考页：`/api-reference` 显示 **182 个接口**，10 个分组；新增接口可从左侧目录直接进入。
- Go 侧 `yaml.v3` 解析通过（`go test ./server/internal/api/...`），PyYAML 也通过；无重复 path key、无悬空 `$ref`、无重复 query 参数、无缺失 path 参数。

## 2. 补进 spec 的接口（46 条）

- 告警/自动化：`alert-history`、`alert-history/{id}`、`automations`、`automations/{id}/test`。
- 平台：`api-keys` CRUD、`batch` 创建/状态/下载、`namespaces`、`service-namespaces`、`openapi.json|yaml`。
- AI：`dataset items`（列表/新增/改/删/跑）、`dataset export/import`、`eval-templates`、`evaluations/series`、`export/models.csv`、`export/sessions.csv`、`folders`/`assign`、`playground/presets`、`prompt deps`、`score-configs`、`tags`/`tags/top`、`traces/funnel`、`annotations/batch`、`playground/compare`、`datasets/{id}/items/import`。
- 查询：`GET /facets`（旧版单请求分面）此前完全没有文档。

同时删除 3 条过期文档：`GET/POST /service-systems`、`GET /systems`。system→namespace 改名后这些路由已 404，留着会误导接入方。

## 3. 本轮修掉的问题

1. **spec 与实现不一致**：46 条接口只有代码、没有文档；3 条文档指向已删除路由。
2. **`/facets` 的 POST 差点被覆盖**：补 GET 时如果直接追加同名 path，YAML 后者会覆盖前者，POST `/facets` 会从 spec 消失。已改为在同一个 path 下合并 `get` + `post`。
3. **PyYAML 自动生成 anchor 冲突**：`safe_dump` 对重复对象输出 `&id001`，与原文 anchor 冲突导致解析失败；生成脚本改为 `ignore_aliases`。
4. **38 个 operation 没有 `operationId`**：参考页锚点/客户端生成器会退化，已全部补齐并检查无重复。
5. **18 个 200 响应没有 schema**：`/meta`、comments、scores、monitors、experiments/compare 等，前端只能猜字段；已补实际字段。
6. **必填 query 参数没有示例**：`folders?kind=`、`tags?target_type=`、`traces/funnel?steps=` 等，接入方最容易传错；已补 `example`。
7. **`api-contract.py` 只读 schema 的 `example`，忽略 parameter 级 `example`**：导致明明写了合法值仍被判定 400；已修。
8. **参考页把空对象示例渲染成 `null`**：如 `/api-keys` 的 `keys:[null]`；已改为 `{}`，避免误导。
9. **`/ai/chat` 的 `payload` 没有说明**：补了 JSON 形状示例和 `format=json` 的语义。

## 4. 仍然存在、但本轮不改的 API 债

这些是兼容性问题，改字段会破坏已有页面/脚本；本轮只保证文档能解释清楚：

- 同一概念多种叫法：耗时（`duration_ms`/`avg_ms`/`p95_ms`/`latency_ms`/`took_ms`）、错误（`errors`+`error_rate`、`error_count`）、token（`tokens` 合计 vs `input_tokens`/`output_tokens`）、时间戳（`start_ms`/`ts_ms`/`timestamp_ms`/`last_fired_ms`）。
- `error_rate` 是 **0–100 的百分数**，不是 0–1；文档已注明。
- `p95_ms: 0` 既可能表示“窗口内没有数据”，也可能表示“真的是 0ms”；未加 `has_data` 标志。
- 列表响应 `total` 不统一：一部分有、一部分没有；已在新文档里按实际返回写，不虚构。
- `GET /traces` 与 `POST /query {signal:"traces"}` 是两套等价入口；保留是为了兼容旧页面与脚本。
- `limit` 超出范围会被静默夹紧；`from=90d` 会 400，不做静默截断。
- `GET /ai/chat` 仍用 query 里的 JSON `payload` 传参（SSE 的兼容做法），不适合超长问题；前端继续用 POST/SSE 时另说。

## 5. 验证

```bash
# 1) 路由/spec 双向差集 + 每个已文档化 GET 发一次请求
python3 scripts/test/api-contract.py http://127.0.0.1:18700
# → 路由 179/179；实测 88/106；18 个失败全部是占位 id（404）或必填参数缺失（400）

# 2) 所有 GET 用真实 fixture 探针（临时脚本，不提交）
# → 约 105 个路径均 2xx；仅缺 fixture 的 detail 端点 404，无 5xx

# 3) Go 侧验证 spec 能被 yaml.v3 解析
go test ./server/internal/api/...

# 4) 参考页
curl -s http://127.0.0.1:18700/api/v1/openapi.json | jq '.paths | length'   # 146
# 浏览器打开 /api-reference，182 个接口，10 组，无 console error
```

## 6. 给内部测试环境的建议

- 实例设置 `OBS_TOKEN` 后，所有 API 需要 `X-Obs-Token`；参考页右上角可填 token 后 Try it。
- 若只给内部前端用，可保持 `OBS_DOCS_ENABLED=1`；若暴露到更大范围，建议在网关关掉 `/api-reference` 与 `/api/v1/openapi.*`。
- 日志/指标页依赖外部 HTTP 源；只引入 SQLite + traces 时，这两个页面会空，但 API 会明确返回“未配置”而不是 500。
- 时间范围全局入口仍是顶栏；脚本请显式传 `from=6h`，不要依赖默认 1h。
