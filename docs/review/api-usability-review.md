# API 可用性 review：用户能不能「一眼看懂」

> 立场：假设我是第一次接这套 API 的前端/脚本开发者，只看 `/api-reference` 和返回的 JSON。
> 结论先说：**能跑通，但不够「一眼懂」**。问题不在能不能用，而在**同一个概念在不同接口里有不同的名字、不同的单位、不同的空值语义**，
> 用户必须逐个试错才能确认。下面每一条都有真实回应作为证据。

---

## 一、同一概念，五种叫法（最容易劝退的一类）

### 1. 耗时

| 接口 | 字段 | 单位 |
|---|---|---|
| `/api/v1/traces` | `duration_ms` | 毫秒 |
| `/api/v1/applications` | `p95` | 毫秒（名字里没有单位） |
| `/api/v1/breakdown` | `avg_ms` + `p95` | 毫秒（一个带单位一个不带） |
| `/api/v1/services/{name}/calls` | `p50_ms` / `p99_ms` / `p95_ms` | 毫秒（这里带单位） |
| `/api/v1/playground/run` | `latency_ms` | 毫秒 |
| `/api/v1/batch/{id}` | `took_ms` | 毫秒 |

用户要写一个「耗时格式化」函数，得先写一张映射表。

### 2. 错误

| 接口 | 字段 | 语义 |
|---|---|---|
| `/applications` | `errors` + `error_rate` | 条数 + **百分数 0–100** |
| `/traces` | `error_count` | 条数 |
| `/sessions` | `error_count` | 条数 |
| `/services/{name}/calls` | `error_rate_pct` | 百分数（这里又叫 pct） |
| `/breakdown`、`/analytics` | `errors` | 条数（没有率） |

`error_rate` 到底是 0–1 还是 0–100？只能看值猜（本例是 `16.666`，所以是百分数）。

### 3. Token

| 接口 | 字段 |
|---|---|
| `/applications` | `tokens`（输入+输出合计） |
| `/traces`、`/sessions` | `input_tokens` / `output_tokens` |
| `/breakdown` | `tokens`（合计） |
| 评分行 | 没有 token |

### 4. 时间戳

| 接口 | 字段 |
|---|---|
| `/traces`、`/sessions` | `start_ms` / `end_ms` |
| `/evaluations/scores` | `ts_ms` |
| 日志行 | `timestamp_ms` |
| 告警规则 | `last_fired_ms` |

都是毫秒 epoch，但字段名三种。

### 5. 时间窗参数

| 接口 | 参数 |
|---|---|
| 大多数查询 | `from` / `to`（`from` 还能是 `6h` 这种相对窗） |
| `/monitors` | `window_minutes` |
| `/monitors/{id}/run` | `since_minutes` |
| `/alert-rules` | `window_s` / `for_s` |
| `/playground` | `max_tokens`（这个是模型参数，不是时间） |
| 部分老接口 | `hours` |

同样一件事（"看多久"），单位从毫秒、秒、分钟换着来。

### 6. 过滤条件

| 接口 | 参数名 | 语法 |
|---|---|---|
| `/api/v1/traces` | `query` | 链路 DSL（`service:x status:error`） |
| `/api/v1/query` | 请求体里的 `filter` | 同上（traces）/ 日志 DSL（logs）/ **PromQL**（metrics） |
| `/api/v1/metrics/catalog` | `q` | 名称子串 |
| `/api/v1/logs/fields` | 无 | — |

同一个 `filter` 在 metrics 下是 PromQL、在 logs 下是自家 DSL、在 traces 下是另一种 DSL——**参数名一样、语法三种**，文档里各写一段，用户很容易贴错。

### 7. 响应信封

| 接口 | 顶层字段 | 有 total？ |
|---|---|---|
| `/traces` | `{limit, offset, total, traces}` | ✅ |
| `/sessions` | `{sessions, total}` | ✅ |
| `/monitors` | `{monitors, total}` | ✅ |
| `/applications` | `{applications}` | ❌ |
| `/prompts` | `{prompts, usage}` | ❌ |
| `/datasets` / `/experiments` | `{datasets}` / `{experiments}` | ❌ |
| `/alert-rules` | `{rules}` | ❌ |
| `/score-configs` | `{configs}` | ❌ |
| `/automations` | `{automations}` | ❌ |
| `/evaluations/scores` | `{evaluator, failed_only, scores, total}` | ✅（但额外带了两个回显参数） |
| `/facets` | `{fields, stats}` | ❌ |

写列表页需要统一的分页组件时，每个接口都要单独适配；没有 `total` 的接口无法做「共 N 条 / 下一页」。

### 8. 命名风格混用

- 数据字段基本是 `snake_case`（`trace_id`、`cost_usd`）
- 但分页/统计是 `camelCase`：`rowsScanned`、`durationMs`、`nextCursor`、`otherCount`、`stepMs`

同一份响应里同时出现 `trace_id` 和 `rowsScanned`，前端写 TS 类型时会怀疑是不是两套。

---

## 二、用户会踩的 8 个坑（按被问到的概率排序）

1. **`env` 是路由不是过滤**：`?env=test` 会把请求转到测试实例，而不是"在 prod 里筛 env=test 的链路"。想筛环境要用 `env:prod`（DSL）或 `env` 过滤字段。第一眼极容易反。
2. **应用是复合主键**：`/applications` 的行是 `(namespace, app)`，只拿 `app` 当 key 会在两个系统同名时冲突（React key 重复、详情跳错）。文档里没有强调。
3. **`p95: 0` 有两种含义**：没数据 和 真的是 0ms。`/platform/cost` 的 `by_system.p95` 就是 0 而同一行的 `avg_ms` 也是 0——用户无法区分"没算"和"很快"。
4. **`error_rate` 是百分数**：写 `error_rate > 0.05` 会永远不成立（应是 `> 5`）。
5. **两套链路接口**：`GET /traces` 和 `POST /query {signal:traces}` 字段一样但参数名不同（`query` vs `filter`）、排序参数不同（`order` vs `sort`）、分页不同（`offset` vs 无）。文档没说"该用哪个"。
6. **`/evaluations/series` 的 `points` 在顶层**，而 `/query` 的 `points` 在 `series[].points` 里——同一类图，两种解析路径。
7. **日志行字段是 `body` / `attributes` / `resource`**，链路 span 是 `attrs` / `input_preview`——跨信号做统一渲染时要写两套。
8. **`limit` 传太大被静默夹紧**（本轮已修成回显真实值 500），但历史行为是回显 100000、实际 50：用户会以为分页坏了。

---

## 三、文档页（`/api-reference`）本身的问题

1. **41 条接口没写进 spec**（`tags`/`folders`/`batch`/`automations`/`alert-history`/`score-configs`/`playground compare|presets`/`prompts deps`/`datasets import|export`…），页面上根本看不到——用户以为没有这些能力。
2. **响应只展示 200**：`400/404/503` 的示例一条没有，用户不知道错误体长什么样（其实统一是 `{"error":"中文"}`）。
3. **嵌套对象不展开**：`rows` / `series` / `stats` 在 `/query` 里写细了，但 `applications`、`alert-rules` 的字段仍是 `additionalProperties`——页面上看不到字段名。
4. **没有"该用哪个接口"的引导**：`/traces` 与 `/query` 并存，Overview 页没有一句话说明取舍。
5. **示例值不真实**：`from: 1796918400000` 这类时间戳直接贴会得到 0 条；示例应该用 `from=6h` 相对窗。

---

## 四、建议的规范化（v1.1，兼容优先）

原则：**不破坏现有字段**（前端已在用），用"加别名 + 文档标注 + 新接口按新规范"推进。

| 问题 | 建议 | 成本 |
|---|---|---|
| 耗时字段名 | 新字段统一 `*_ms`；旧字段保留并在 spec 标 `deprecated: true` | 0.5 天 |
| 错误字段 | `errors`（条数）/ `error_rate`（0–100 百分数，spec 写明）+ 新别名 `error_pct` | 0.5 天 |
| 空值语义 | 没数据一律 `null`（不用 0）；涉及 `p95`/`avg_ms`/`cost_usd` 的 4 个接口 | 1 天（要改查询与前端判空） |
| total 补齐 | `/applications`、`/prompts`、`/datasets`、`/experiments`、`/alert-rules`、`/score-configs`、`/automations` 加 `total` | 0.5 天 |
| 分页统一 | 一律 `limit` + `offset` + `total`；日志 `nextCursor` 保留（游标语义不同，文档说明） | 0.5 天 |
| 过滤参数 | 文档里每处标注语法（traces DSL / logs DSL / PromQL），并给 `/traces?query=` 与 `/query.filter` "二选一"建议 | 0.5 天 |
| 命名风格 | 新接口一律 snake_case；现有 camelCase 在 spec 加 `x-legacy-casing` 标记 | 0.2 天 |
| 文档补全 | 41 条补进 spec + 错误示例 + 嵌套字段展开 | 2 天 |
| Overview 引导 | 首页加「场景 → 用哪个接口」三行表 | 0.2 天 |

---

## 五、这轮实际验证了什么

- `scripts/test/api-ui-consumer.py`：55 条以「画界面」为目标的断言（列表数组、key、数字类型、过滤单调、分页不重复、详情字段、游标/上下文、口径一致、错误中文、404 JSON、limit 夹紧），**55/55**。
- `scripts/test/api-contract.py`：代码路由 vs spec 双向差集 + 逐个 GET 实测（70/83 通过，其余为占位 id 的 400/404）。
- 本轮已修：未知过滤字段静默忽略、GET 无 90 天护栏、`/logs/{id}/context` 500、`experiments`/`mappings` 返回 null、未知路径纯文本 404、`limit` 回显失真。

## 六、如果只做三件事

1. **补 41 条文档 + 每个接口一条真实示例**（用户至少能看到有哪些能力、字段叫什么）。
2. **空值改 null**（`p95=0` 这种"假 0"最伤信任）。
3. **Overview 加"该用哪个接口"的指引**（`/traces` vs `/query`、`env` 是路由、应用是复合键）。

---

## 七、`service` 入参覆盖矩阵（本轮修复）

按「同一批数据，换个页面就不该变成全量」的原则逐个端点核对：

| 端点 | service 入参 | 实现 | 状态 |
|---|---|---|---|
| `GET /api/v1/traces` | ✅ | `s.filter` 直接进 whereTraces | 原有 |
| `GET /api/v1/applications` | ✅ | Filter.Service | 原有 |
| `GET /api/v1/breakdown` | ✅ | Filter.Service | 原有（口径同链路） |
| `GET /api/v1/analytics` | ✅ | Filter.Service | 原有 |
| `GET /api/v1/topology` | ✅ | Filter.Service | 原有 |
| `GET /api/v1/sessions` | ✅ | sessions 表无 service 列 → `session_id IN (SELECT … FROM traces WHERE service=?)` | **本轮新增** |
| `GET /api/v1/evaluations/scores` | ✅ | 评分行自带 service 列，SQL 直过滤（SQLite+CH 同步） | **本轮新增** |
| `GET /api/v1/problems` | ✅ | 原来 handler 重建 Filter 丢掉 service/env/namespace → 改为复用 `s.filter` | **本轮修复** |
| `POST /api/v1/facets` | ✅ | 顶层 `service` 并入 filter（traces 裸值 / logs `service='x'`） | **本轮新增** |
| `GET /api/v1/alert-rules` | ✅ | 只看 `scope.service` 命中或未限定服务的规则 | **本轮新增** |
| `GET /api/v1/monitors` | — | 监控项的 `query` 自带过滤，加 service 会与 DSL 重复表达 | 不适用 |
| `GET /api/v1/annotations` | — | 队列条目按 queue 组织，条目只存 trace_id；按服务筛需回表 join，等有需求再做 | 暂不支持 |
| `GET /api/v1/prompts` | — | 使用量按 prompt 聚合，无服务维度 | 不适用 |

验证：`api-ui-consumer.py` 73/73（含 5 条「service 生效」断言 + facets 只回该服务）；
`gt-check.py` 50/50（顺带修了 model 维度重复计数：agent 根 span 也带 model，8 次调用曾显示 16 次）。
