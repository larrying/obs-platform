# obs-v1 日志存储契约（接入说明）

> 一句话：我们只做 **obs-v1** 这一个日志方言。实现方在自己的日志存储前提供 5 个只读 GET 端点，
> 按 `api/logstore.openapi.yaml` 实现，跑绿 `scripts/test/logstore-contract.py` 即视为接入成功。

## 为什么自研 obs-v1

- Loki / ES / ClickHouse 三套查询语言、字段语义与分页方式都不同；每接一家都要在适配器里写一套查询翻译。
- 日志页的读路径只有 5 种：列日志、聚合、字段字典、上下文、健康检查。固定成 5 个端点后，适配器只剩字段映射。
- 契约是可执行的：OpenAPI 写形状，一致性测试写不变量。对方交付时不是“口头说实现了”，而是“17 条断言全绿”。

## 实现方要做什么

| 端点 | 用途 | 必须保证 |
| --- | --- | --- |
| `GET /health` | 健康检查 | 免鉴权，返回 `{ok:true,version:"1"}` |
| `GET /v1/logs?from_ms&to_ms&filter&cursor&limit` | 列日志 | `ts_ms desc, id desc`；`limit` 默认 100、最大 1000；窗口 `[from_ms,to_ms)` |
| `GET /v1/logs/aggregate?from_ms&to_ms&filter&group_by&step_ms&limit` | 聚合 | 未截断时分组 `count` 之和 == `rows.total`；`step_ms=0` 只有一个 `bucket_ms` |
| `GET /v1/logs/fields` | 字段字典 | 非空；`type ∈ {string, number, bool}` |
| `GET /v1/logs/{id}/context?before=10&after=10` | 前后 N 条 | **锚点必须包含**，按 `ts_ms` 升序 |

共同约束：

- `from_ms > 0`、`to_ms > from_ms`、跨度 ≤ 90 天（7,776,000,000 ms），否则 **400**。
- `rows` 按 `ts_ms desc, id desc` 排序；`id` 是字符串，按字典序比较（等价 SQL `ORDER BY ts_ms DESC, id DESC`）。
- `rows.limit` 默认 100、最大 1000（超过可 400，也可按 1000 截断，rows 长度绝不超过 1000）。
- `aggregate.limit` 是**每个时间桶**保留的分组行上限（按 `count` 降序），默认 5、最大 1000；
  被截断时 `count` 之和 < `total`。要核对“分组之和 == total”时显式传 `limit=1000`（自测脚本就是这么做的）。
- 分页是 keyset 游标：`next_cursor` 不透明；逐页拉完必须与一次大 `limit` 顺序一致、零重复；
  最后一页必须显式返回空串 `""`（不是 `null`、不是省略）。
- `total` 是窗口 + filter 命中的总条数，不随 `limit` / `cursor` 变化。
- 鉴权可选：启用时 `/v1/logs*` 要求 `Authorization: Bearer <token>`，缺失/错误返回 **401**；`/health` 不需要。
- 所有错误统一 `{"error":{"code":"...","message":"..."}}`；**429** 额外带 `retry_after_ms`（毫秒）。

过滤 DSL（实现方需翻译成自己的查询语言）：

```
severity='ERROR' AND service="checkout-api"
body CONTAINS 'timeout'
```

- 只支持 `field='value'`、`field="value"`、`body CONTAINS 'x'`；子句之间只能用 `AND`（大小写不敏感）。
- 不支持括号、OR、NOT、转义；取值统一带引号，`number` 字段按数值比较（`http.status_code='504'`）。
- 字段白名单：`severity` / `service` / `host` / `pod` / `region` / `http.status_code` / `http.method` / `http.route`。
- **未知字段、未知操作符、引号不闭合一律 400**。禁止静默忽略子句——那会让页面“看起来过滤成功、数字却不对”。

## 如何自测

```bash
# 无鉴权
python3 scripts/test/logstore-contract.py http://127.0.0.1:19080

# 启用鉴权
python3 scripts/test/logstore-contract.py https://logs.internal.example --token "$OBS_LOG_TOKEN"
```

- 只依赖 Python 标准库（`urllib`），无第三方包。
- 目标服务最近 90 天必须有日志样本（脚本自动挑一个“至少 2 条、尽量 >100 条”的窗口）；
  没有样本时第一条数据断言就会失败，先灌几条日志再跑。
- 每条断言输出 `PASS` / `FAIL`，最后 `N/M passed`；退出码 0 才算接入成功。
- 覆盖：health、rows 结构与字段类型、`limit` 默认/上限、排序、合法 filter、分页零重复/顺序/末页空串、
  aggregate 求和与单桶、fields 类型、context 锚点与升序、`from_ms=0`/未知字段/>90 天 → 400、错 token → 401。

## 与我们的适配器怎么对应

适配器（`server/internal/logstore`，另一条车道实现）实现 `logs.Source` / `logs.CursorSource` /
`logs.FieldAggregator`，页面与前端零改动，只做字段映射：

| obs-v1 | 我们侧 |
| --- | --- |
| `rows[].id` | `logs.Record.ID` |
| `rows[].ts_ms` | `logs.Record.TimestampMs` |
| `rows[].severity` / `severity_number` | `SeverityText` / `SeverityNumber` |
| `rows[].body` | `Body` |
| `rows[].trace_id?` / `span_id?` | `TraceID` / `SpanID`（缺省空串） |
| `rows[].attributes{}` | `Attributes map[string]any` |
| `rows[].resource{}` | `Resource map[string]string` |
| `next_cursor` | `logs.Page.NextCursor`（空串 = 最后一页） |
| `aggregate rows[]` 的 `bucket_ms` / `group` / `count` | `logs.Row` |
| `fields[].name` / `type` | `logs.Field.Name` / `Type` |
| `context rows[]` | `[]logs.Record`（保持升序） |
| `stats.duration_ms` | 查询耗时展示 / 慢查询提示 |

环境变量：`OBS_LOGSTORE=internal`、`OBS_LOG_API`（base URL）、`OBS_LOG_TOKEN`、
`OBS_LOG_TIMEOUT`、`OBS_LOG_PAGE_MAX`（单页条数上限，默认 1000；超过的 limit 会被夹到它）。
游标只在同一窗口 + filter 下复用；换条件必须从第一页重新开始。

## 失败时的错误映射（我们侧会显示什么）

页面错误块由 `src/components/logs/ResultStates.tsx` 统一渲染：标题「日志查询失败」，
副标题 `HTTP <status> · <message>`（`status=0` 表示连不上），下方给一句 hint。
适配器（`server/internal/logstore`）绝不把失败翻译成空列表——空列表的含义是“这个窗口没有日志”。
当前映射（与 `logstore.translate` / `api.writeLogErr` 一致）：

| 上游 obs-v1 | 我们侧 API | 页面看到的文案 |
| --- | --- | --- |
| 400（窗口/DSL 非法） | 400 | `日志源拒绝了这个查询：<message>`；hint「检查过滤条件与时间范围」；4xx 停止轮询 |
| 401 / 403 | 500 | `日志查询失败：日志源鉴权失败，检查 OBS_LOG_TOKEN（HTTP 401）` |
| 429（`retry_after_ms`，GET 只重试一次） | 500 | `日志查询失败：日志源限流（HTTP 429，retry_after=<N>）` |
| 其它 4xx / 5xx | 500 | `日志查询失败：日志源返回 HTTP <N>：<message>` |
| 超时 / 连不上 | 500 | `日志查询失败：日志源不可达（endpoint=<OBS_LOG_API>）：<原因>` |
| 200 但不是合法 JSON / 缺字段 | 500 | `日志查询失败：响应不是合法的 obs-v1 JSON：<原因>`（先跑 contract 脚本） |

## 实现方接入 checklist（10 条）

1. `/health` 先通：200 + `{ok:true,version:"1"}`，且不需要鉴权。
2. 窗口校验：`from_ms>0`、`to_ms>from_ms`、跨度 ≤90 天，非法 400。
3. `limit` 默认 100、最大 1000；超出按 400 拒绝或截断到 1000。
4. `rows` 按 `ts_ms desc, id desc`；必填字段类型与 OpenAPI 一致（`attributes`/`resource` 不能省略）。
5. 分页 keyset 正确：零重复、逐页顺序 == 一次大 limit、末页 `next_cursor=""`。
6. `aggregate` 与 `rows` 同窗口同 filter：未截断（`limit=1000`）时分组 `count` 之和 == `rows.total`；`step_ms=0` 单桶。
7. `fields` 非空且 `type` 只用 `string|number|bool`。
8. `context` 必含锚点、按 `ts_ms` 升序；`id` 不存在返回 `{"rows":[]}`。
9. DSL 白名单 + 未知字段 400；错误统一 Error 对象；429 带 `retry_after_ms`；鉴权可选 Bearer。
10. 用 `scripts/test/logstore-contract.py <base_url> [--token X]` 跑绿（准备最近 90 天样本数据）。


## `limit` 的两种语义（实现方必须区分）

| 传参 | 含义 |
|---|---|
| 不传 `limit` | 使用默认值（`/v1/logs` 100，`/v1/logs/aggregate` 每桶 Top5） |
| `limit=0` | **不截断**：`/v1/logs` 返回该窗口全部行（受 1000 上限保护时请分页）；aggregate 返回该桶全部分组 |
| `limit=N>0` | 上限 N（`/v1/logs` 最大 1000；aggregate 每桶 TopN） |

obs-platform 的 facets 侧栏固定用 `limit=0`：它需要完整分组来自己计算 TopN 与「其余 N」；
如果实现方把 0 当默认值处理，页面上的「命中数」与「分类统计合计」会不一致。
