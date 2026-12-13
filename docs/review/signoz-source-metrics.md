# SigNoz 源码级分析：指标计算与 trace 聚合查询

> 分析对象（只读）：
> - **平台** `/tmp/signoz-src/v0.154.0/github.com/SigNoz/signoz@v0.154.0`（下文简称 `SIG/`，这是 v0.5 QBv5 新查询引擎 + 遗留 v3/v4 路径并存的版本）
> - **采集器 + 建表迁移** `/tmp/signoz-src/v0.166.0/github.com/SigNoz/signoz-otel-collector@v0.166.0`（下文简称 `COL/`，用于交叉验证 span metrics 生成链路与 CH schema）
>
> 全部结论都给了 `文件:行号`。凡源码中找不到依据的，明确写「未找到」。
> 两者版本号不同（0.154.0 / 0.166.0）是有意的：平台的 schema 常量直接 import 采集器的 `schemamigrator`（见 `SIG/pkg/telemetryschema/tracestelemetryschema/storage.go:6`），所以表结构以采集器仓库为准。

---

## 1. 结论摘要

| # | 结论 | 证据 |
|---|---|---|
| 1 | **trace 的 p95/p99 是近似分位**，走 ClickHouse `quantile(0.95)(duration_nano)`，**不是** `quantileExact`。整个代码库里 `quantileExact` 只出现在一个 SQL 解析器关键字映射表里，没有任何查询构造器使用它。 | `SIG/pkg/querybuilder/agg_funcs.go:168-171`、`:179-182`；反证：`SIG/pkg/queryparser/queryfilterextractor/clickhouse_originparser.go:59`（仅字符串映射） |
| 2 | **服务概览/服务列表（calls / errors / p99 / avg）不走 span metrics，而是直接扫 span 表**，一条 QBv5 scalar 查询算完：`p99(duration_nano)`、`avg(duration_nano)`、`count()`、`countIf(status_code=2)`、`countIf(response_status_code >= 400 AND < 500)`，按 `service.name` 分组，过滤 `isRoot = true OR isEntryPoint = true`。 | `SIG/pkg/modules/services/implservices/module.go:176-180`、`:205-211`、`:233-238` |
| 3 | **span metrics（`signoz_calls_total` / `signoz_latency*.bucket`）是采集器 processor 产生的，不是 ClickHouse 物化视图**。processor 内部按「16 个固定 ms 桶 + 每分钟一个时间桶 key」把 span 折叠成 OTLP histogram/sum，再走 metrics pipeline 落到 `samples_v4`。 | `COL/processor/signozspanmetricsprocessor/processor.go:67-69`、`:974-1010`、`:782-807`；平台侧确认注释 `SIG/pkg/querybuilder/metric_spellings.go:13-16` |
| 4 | **指标的 rollup 是「写时增量 MV」+「定时 REFRESHABLE MV」两种混用**：`samples_v4_agg_5m/30m`、`time_series_v4_6hrs/1day/1week` 是插入触发的普通 MATERIALIZED VIEW；`samples_v4_reduced_*_60s/5m/30m/1day` 是 `REFRESH EVERY 1/5/30 MINUTE` 的定时刷新 MV（用于指标降基数）。 | `COL/cmd/signozschemamigrator/schema_migrator/metrics_migrations.go:756-801`、`:808-865`、`:1409-1414`、`:1990-1994`、`:2115-2119`、`:2239` |
| 5 | **查询按时间跨度自动选表**：`<6h→time_series_v4`、`<1d→_6hrs`、`<1w→_1day`、否则 `_1week`；samples 侧 `<1d+1h→distributed_samples_v4`、`<1w→_agg_5m`、否则 `_agg_30m`；`count_distinct` 强制回原始表。 | `SIG/pkg/telemetryschema/metricstelemetryschema/const.go:66-134`、`:172-219` |
| 6 | **trace 列表分页是 cursor + 时间分片**，不是纯 `LIMIT/OFFSET`：cursor = base64(最后一行 ts 毫秒)，时间窗被切成 1h/2h/4h/8h… 递增的桶从新到旧扫，桶内才用 `LIMIT need` + 读丢弃补偿 `OFFSET`；另有 per-shard 扫描行数预算（cost guard）。 | `SIG/pkg/querier/list_range.go:10-42`、`SIG/pkg/querier/builder_query.go:539-583`、`:601-650`、`SIG/pkg/statementbuilder/tracesstatementbuilder/statement_builder.go:425-433` |
| 7 | **缓存有两套**：① 遗留 query-range 缓存（按 builder query 参数建 key，只给 logs/metrics 用，traces 不参与）；② 新 bucket cache（`v6:query:<fingerprint>:cellidx:<n>`，TTL 168h，最近 5min 不缓存）；raw/scalar 请求 fingerpint 直接返回空 → 不缓存。**trace 列表/服务概览这类 scalar/raw 查询没有缓存**。 | `SIG/pkg/query-service/app/queryBuilder/query_builder.go:315-390`、`SIG/pkg/querier/bucket_cache.go:226-228`、`SIG/pkg/querier/config.go:36-40`、`SIG/pkg/querier/builder_query.go:77-105` |
| 8 | **高基数指标靠 fingerprint + ReplacingMergeTree + 每小时只写一次** 来避免重复建序列：fingerprint 是对排序后属性做滚动 hash；`time_series_v4` 是 ReplacingMergeTree，ORDER BY 含 fingerprint；采集器用 `timebucketedset` 保证同一 series 每小时最多落一行（并预写下一小时）。 | `COL/internal/common/fingerprint/fingerprint.go:23-54`、`COL/.../squashed_metrics_migrations.go:253-275`、`COL/exporter/signozclickhousemetrics/batch.go:124-150`、`COL/pkg/timebucketedset/time_bucketed_set.go:92-127` |

---

## 2. Trace 聚合查询

### 2.1 时间序列（曲线）SQL 的真实形状

trace 的时间桶聚合由 `buildTimeSeriesOrHeatmapQuery` 拼装，核心三步：

```go
// SIG/pkg/statementbuilder/tracesstatementbuilder/statement_builder.go:640-643
sb.SelectMore(fmt.Sprintf(
    "toStartOfInterval(timestamp, INTERVAL %d SECOND) AS ts",
    int64(query.StepInterval.Seconds()),
))

// 分组维度：一律 toString(...) 后加位置别名 __GROUP_BY_KEY_<i>_<name>
// SIG/pkg/statementbuilder/tracesstatementbuilder/statement_builder.go:649-658
sb.SelectMore(sqlbuilder.Escape(fmt.Sprintf("toString(%s) AS %s", expr, fieldAlias)))

// 聚合：表达式被重写器翻译成 CH 函数
// SIG/pkg/statementbuilder/tracesstatementbuilder/statement_builder.go:673-686
rewritten, chArgs, aggWarnings, err := b.aggExprRewriter.Rewrite(
    ctx, orgID, start, end, agg.Expression,
    uint64(query.StepInterval.Seconds()),   // ← rate 的分母
    keys,
)
sb.SelectMore(fmt.Sprintf("%s AS __result_%d", rewritten, i))
```

来源表与分组/排序：

```go
// SIG/.../statement_builder.go:690
sb.From(fmt.Sprintf("%s.%s", tracestelemetryschema.DBName, tracestelemetryschema.SpanIndexV3TableName))
// SIG/.../statement_builder.go:714-716、748-750
sb.GroupBy("ts")
sb.GroupBy(fieldNames...)   // __GROUP_BY_KEY_i_*
// SIG/.../statement_builder.go:737、771
sb.OrderBy("ts desc")
```

`SpanIndexV3TableName` = `distributed_signoz_index_v3`，库 `signoz_traces`（`SIG/pkg/types/spantypes/waterfall_span.go:15-16`；`SIG/pkg/modules/tracefunnel/clickhouse_queries.go:62` 也直接写死这个全名）。

拼出来的形态（等价示意，参数为占位符）：

```sql
WITH __resource_filter AS (...), __trace_scope AS (...)
SELECT toStartOfInterval(timestamp, INTERVAL 60 SECOND) AS ts,
       toString(resource_string_service$$name) AS `__GROUP_BY_KEY_0_service.name`,
       quantile(0.95)(duration_nano) AS __result_0,
       count() AS __result_1
FROM signoz_traces.distributed_signoz_index_v3
WHERE timestamp >= {start} AND timestamp < {end}
  AND ts_bucket_start >= {startSec-1800} AND ts_bucket_start <= {endSec}
  AND (<filter>)
GROUP BY ts, `__GROUP_BY_KEY_0_service.name`
ORDER BY ts desc
```

- 时间过滤与粗粒度分片过滤写在一起：`SIG/.../statement_builder.go:966-970`
  ```go
  startBucket := start/querybuilder.NsToSeconds - querybuilder.BucketAdjustment
  endBucket := end / querybuilder.NsToSeconds
  sb.Where(sb.GE("timestamp", start), sb.L("timestamp", end),
           sb.GE("ts_bucket_start", startBucket), sb.LE("ts_bucket_start", endBucket))
  ```
  `BucketAdjustment = 1800`（30 分钟）→ `ts_bucket_start` 是 30 分钟粒度的粗分区键，专为「按时间跳过分区/粒度块」设计（`SIG/pkg/querybuilder/time.go:13-14`）。
  注意 `timestamp < end` 是**左闭右开**。
- 带 `Limit + GroupBy` 时（Top-N 场景），先跑一个 scalar CTE 选出 top/bottom-N 的维度元组，主查询用 `GLOBAL IN` 收窄：`SIG/.../statement_builder.go:698-712`。

### 2.2 服务指标 / 服务列表（scalar）SQL

这是 UI「Services 页 + 服务详情概览」的真实口径，由 `services` 模块直接构造 QBv5 请求（**不是** 走 span metrics）：

```go
// SIG/pkg/modules/services/implservices/module.go:176-180
scopeExpr := "isRoot = true OR isEntryPoint = true"    // 只算入口 span
// ...
// SIG/pkg/modules/services/implservices/module.go:203-211
GroupBy: []qbtypes.GroupByKey{{TelemetryFieldKey: {Name: "service.name",
        FieldContext: FieldContextResource, FieldDataType: FieldDataTypeString}}},
Aggregations: []qbtypes.TraceAggregation{
    {Expression: "p99(duration_nano)", Alias: "p99"},
    {Expression: "avg(duration_nano)", Alias: "avgDuration"},
    {Expression: "count()", Alias: "numCalls"},
    {Expression: "countIf(status_code = 2)", Alias: "numErrors"},
    {Expression: "countIf(response_status_code >= 400 AND response_status_code < 500)", Alias: "num4XX"},
},
```

scalar 查询的构造（无时间桶、只按维度分组）：`SIG/.../statement_builder.go:793-891`，其中
- `rate` 的分母是**整个窗口秒数**而非 step：
  `rateInterval := (end - start) / querybuilder.NsToSeconds`（`SIG/.../statement_builder.go:842`）
- `GROUP BY fieldNames...`（`:869`），`ORDER BY __result_N <dir>`（`:885-889`）

派生指标在 Go 侧算，不在 SQL 里（`SIG/pkg/modules/services/implservices/module.go:275-295`）：
`callRate = numCalls / periodSeconds`、`errorRate = numErrors*100/numCalls`、`fourXXRate` 同理。

遗留等价实现（v3/v4 API 仍在用）把同一件事拆成 N+1 条 SQL：

```go
// SIG/pkg/query-service/app/clickhouseReader/reader.go:441-455
SELECT quantile(0.99)(duration_nano) as p99,
       avg(duration_nano) as avgDuration,
       count(*) as numCalls
FROM <traceTable>
WHERE resource_string_service$$name = @serviceName AND name In @names
  AND timestamp>= @start AND timestamp<= @end
// SIG/pkg/query-service/app/clickhouseReader/reader.go:458-465  另发一条 count(*) 只算 statusCode=2
// SIG/pkg/query-service/app/clickhouseReader/reader.go:776-786  TopOperations：p50/p95/p99 + countIf(status_code=2)
// SIG/pkg/query-service/app/clickhouseReader/reader.go:793       GROUP BY name ORDER BY p99 DESC
```

### 2.3 用到的聚合函数 / 时间桶 / 分组维度总表

| 用途 | CH 函数 | 定义位置 |
|---|---|---|
| `count()` / `rate()` | `count` / `count`+`/rateInterval` | `SIG/pkg/querybuilder/agg_funcs.go:26-30`、`:201-204`；除法在 `SIG/pkg/querybuilder/agg_rewrite.go:119-123` |
| `sum/avg/min/max` | 同名 | `agg_funcs.go:53-88` |
| `countIf/sumIf/avgIf/…` | `countIf` 等组合器 | `agg_funcs.go:31-40`、`:59-64` |
| `p05…p999` | **`quantile(p)` / `quantileIf(p)`** | `agg_funcs.go:92-199`（p95 在 168-171，p99 在 179-182） |
| `count_distinct` | `countDistinct` | `agg_funcs.go:41-50` |
| 时间桶 | `toStartOfInterval(timestamp, INTERVAL n SECOND)`（traces，DateTime64）<br>`toStartOfInterval(toDateTime(intDiv(unix_milli,1000)), toIntervalSecond(n))`（metrics） | `SIG/.../tracesstatementbuilder/statement_builder.go:642`；`SIG/pkg/statementbuilder/metricsstatementbuilder/statement_builder.go:366` |
| 分组维度 | `service.name`（resource）、`name`（operation）、`kind_string`、`status_code`、任意 attribute | `SIG/pkg/modules/services/implservices/module.go:233-238`、`:358-366` |
| 直方图分位 | `histogramQuantile(arrayMap(x->toFloat64(x), groupArray(le)), groupArray(value), q)` | `SIG/pkg/statementbuilder/metricsstatementbuilder/statement_builder.go:843-853` |
| exp-histogram 分位 | `quantilesDDMerge(0.01, q)(sketch)[1]` | `SIG/pkg/statementbuilder/metricsstatementbuilder/statement_builder.go:476-481` |

辅助（非分位）统计函数：
- trace detail 概览用 `min/max/count/countIf/argMinIf/coalesce(sum(...))`：`SIG/pkg/modules/tracedetail/impltracedetail/store_test.go:94`
- 指标总览/基数统计用 `uniq(fingerprint)`（近似去重）与 `count(*)`：`SIG/pkg/modules/metricsexplorer/implmetricsexplorer/module_test.go:33`

---

## 3. p95/p99：精确还是近似？

### 3.1 结论

**近似。** 三条独立证据：

1. 聚合函数映射表把 `p95`/`p99` 直接映射为 `quantile(0.95)` / `quantile(0.99)`：
   ```go
   // SIG/pkg/querybuilder/agg_funcs.go:168-171
   AggrFuncP95 = AggrFunc{ Name: "p95", FuncName: "quantile(0.95)", RequireArgs: true, Numeric: true }
   // SIG/pkg/querybuilder/agg_funcs.go:179-182
   AggrFuncP99 = AggrFunc{ Name: "p99", FuncName: "quantile(0.99)", ... }
   ```
2. 全仓 grep `quantileExact|quantilesExact|quantileTDigest|medianExact`，非测试代码**零命中**，唯一一行是 SQL 解析器的关键字白名单（`SIG/pkg/queryparser/queryfilterextractor/clickhouse_originparser.go:59`）。
3. 后台**没有对 span 建直方图桶**：trace 的 p95 完全是在原始 `duration_nano` 列上跑 `quantile()`。直方图桶只存在于**指标**侧（span metrics 的 `signoz_latency.bucket`，桶边界在采集器里写死，见 §4）。

### 3.2 后台是否有直方图桶可合并

- **span metrics 指标**（histogram 类型）：有桶。查询期用 `histogramQuantile(...)` 从 `le`/`value` 插值（`statement_builder.go:843-853`），这是**线性插值**，误差由桶宽决定；桶边界默认 16 个固定 ms 值（`COL/processor/signozspanmetricsprocessor/processor.go:67-69`）。
- **exp histogram（delta）**：库里存的是 sketch，聚合函数列类型 `AggregateFunction(quantilesDD(0.01, 0.5, 0.75, 0.9, 0.95, 0.99))`（`COL/.../squashed_metrics_migrations.go:136`、`:172`），查询用 `quantilesDDMerge` 合并 → 仍是 **DD sketch 近似**。
- **gauge/counter 上直接要 p95 是不允许的**（校验层拒绝）：
  `SIG/pkg/types/querybuildertypes/querybuildertypesv5/validation.go:385-393`
  > `percentile space aggregations are only supported for histogram, exponentialhistogram metric types`
  也就是说 SigNoz 对「裸数值指标的精确分位」这件事**主动放弃**了。
- 唯一「秩」味道的实现是 span percentile 页面：它同时算 `p50/p90/p99` 和一个 `(100.0 * countIf(duration_nano <= X)) / count()` 的经验分位位置（`SIG/pkg/modules/spanpercentile/implspanpercentile/statement_builder.go:81-99`）—— 仍然是近似/经验，不是精确秩。

### 3.3 与我们「最近秩精确 p95」的差异

| 维度 | SigNoz | 我们（Doris，`docs/review/doris-poc-results.md:56-69`） |
|---|---|---|
| 算子 | `quantile(0.95)(x)`（CH reservoir + t-digest） | `ROW_NUMBER() OVER (ORDER BY dur)` + `rn = CEIL(0.95*count)` |
| 语义 | 近似分位点（同值可跨档） | **最近秩**，返回真实存在的某一行值 |
| 可复现性 | 受 CH 采样实现影响；单 bucket ≤8192 值通常退化为精确，但源码未固定 reservoir 参数（**源码未写，属 CH 默认行为，B 级证据**） | 完全确定 |
| 成本 | O(n) 单遍，内存受采样限制 | 排序 / TopN，O(n log n) 或 O(n·k) |
| 能否跨 bucket 合并 | 不能（`quantile` 不可 merge；只能存 sketch） | 不能（秩无法合并）→ 只能按目标粒度重算 |
| 校验层与文档口径 | 明示只支持 histogram 类指标做分位 | 所有数值列都可精确分位 |

**对本项目的影响**：如果对外的 `p95_ms` 宣称「精确」，那么不能照抄 SigNoz 的 `quantile()`；SigNoz 侧若要精确分位，只能靠 `quantileExact`（未使用）或「回原始 span 用窗口函数算」。这也解释了它为什么把 APM 概览口径迁回 trace 表并直接接受 `quantile(0.99)` 的近似性。

---

## 4. 指标存储与 rollup / 降采样

### 4.1 表清单（库 `signoz_metrics`）

| 表 | 引擎 / 关键属性 | 证据 |
|---|---|---|
| `samples_v4` | `MergeTree`，`PARTITION BY toDate(unix_milli/1000)`，`ORDER BY (env, temporality, metric_name, fingerprint, unix_milli)`，`TTL 2592000s(30d)`，`index_granularity=8192`，`ttl_only_drop_parts=1` | `COL/.../squashed_metrics_migrations.go:193-213` |
| `distributed_samples_v4` | `Distributed`，shard key `cityHash64(env, temporality, metric_name, fingerprint)` | `COL/.../squashed_metrics_migrations.go:216-240` |
| `samples_v4_agg_5m` / `_agg_30m` | 聚合表（`last/min/max/sum/count`） | `COL/.../metrics_migrations.go:756-801`（MV 定义） |
| `time_series_v4` | **`ReplacingMergeTree`**，同 order by；存 series 目录（labels JSON + attrs/scope_attrs/resource_attrs） | `COL/.../squashed_metrics_migrations.go:253-275` |
| `time_series_v4_6hrs` / `_1day` / `_1week` | 同结构，`unix_milli` 被 `floor(unix_milli/21600000|86400000|604800000)*…` 归整 | `COL/.../squashed_metrics_migrations.go:323+`；MV：`metrics_migrations.go:808-865` |
| `exp_hist` / `distributed_exp_hist` | 指数直方图，`sketch AggregateFunction(quantilesDD(...))` | `COL/.../squashed_metrics_migrations.go:136`、`:160-190` |
| `samples_v4_buffer` / `time_series_v4_buffer` | 开启 metric reduction 时的落地缓冲（带 `reduced_fingerprint`、`is_reduced`） | `COL/.../metrics_migrations.go:987`、`:1024`、`:1303-1367`（`samples_v4_mv` / `time_series_v4_mv` 从 buffer 过滤后写入主表） |
| `samples_v4_reduced_last_60s` / `_sum_60s`、`_5m`、`_30m`、`time_series_v4_reduced(_1day)` | 降基数后的聚合表 | `metrics_migrations.go:1169/1223`、`:1990-1994`、`:2058-2062`、`:2115-2119`、`:2183-2187`、`:2239` |
| `updated_metadata` | 指标元数据（type/temporality/unit/description），`MergeTree ORDER BY (metric_name)` | `COL/.../metrics_migrations.go:678-703` |

### 4.2 MV 还是定时任务？

**两种都存在，用途不同：**

1. **插入触发的普通 MATERIALIZED VIEW（写时增量）** —— 降采样层：
   ```sql
   -- COL/.../metrics_migrations.go:756-780  samples_v4_agg_5m_mv
   SELECT env, temporality, metric_name, fingerprint,
          intDiv(unix_milli, 300000) * 300000 AS unix_milli,
          anyLast(value) AS last, min(value) AS min, max(value) AS max,
          sum(value) AS sum, count(*) AS count
   FROM signoz_metrics.samples_v4
   WHERE bitAnd(flags, 1) = 0
   GROUP BY env, temporality, metric_name, fingerprint, unix_milli;
   ```
   ```sql
   -- COL/.../metrics_migrations.go:782-801  samples_v4_agg_30m_mv（从 5m 表再聚合）
   SELECT ..., intDiv(unix_milli, 1800000) * 1800000 AS unix_milli,
          anyLast(last), min(min), max(max), sum(sum), sum(count)
   FROM signoz_metrics.samples_v4_agg_5m GROUP BY ...;
   ```
   `time_series_v4_6hrs_mv` / `_1day_mv` / `_1week_mv` 同理，是「把 series 目录行的时间戳归整后复制」（`metrics_migrations.go:808-865`）。
   → **刷新语义 = 每次 INSERT 到源表就同步写目标表**（CH 原生 MV），无补偿、无幂等，重复写入会导致目标表出现重复聚合行（`samples_v4_agg_5m` 不是 Replacing/SummingMergeTree，同 `(env,temporality,metric_name,fingerprint,unix_milli)` 可能多行 → 查询侧靠 `sum(sum)` 而不是 `any`，见下）。
2. **定时刷新的 REFRESHABLE MATERIALIZED VIEW** —— 降基数（metric reduction）层：
   ```go
   // COL/.../metrics_migrations.go:1409-1414
   CreateRefreshableMaterializedViewOperation{
       ViewName: "samples_v4_reduced_last_60s_mv", DestTable: "samples_v4_reduced_last_60s",
       RefreshEvery: "1 MINUTE", RandomizeFor: "10 SECOND", Append: true, Empty: true, ... }
   ```
   其余：`_sum_60s_delta_mv`（1 MIN，`:1486-1490`）、`_sum_60s_cumulative_mv`（1 MIN，`:1552-1556`）、`_last_5m/_sum_5m`（5 MIN，`:1990-1994`/`:2058-2062`）、`_last_30m/_sum_30m`（30 MIN，`:2115-2119`/`:2183-2187`）、`time_series_v4_reduced_1day_mv`（`:2239`）。
   MV 内部自带回看窗口与版本列，这是「刷新语义」的关键：
   ```sql
   -- COL/.../metrics_migrations.go:1420-1480（节选）
   ... argMax(value, unix_milli) AS last, min(value), max(value), sum(value), count(value)
   FROM signoz_metrics.samples_v4_buffer
   PREWHERE reduced_fingerprint != 0
   WHERE bitAnd(flags,1)=0
     AND (temporality='Unspecified' OR (temporality='Cumulative' AND is_monotonic=false))
     AND unix_milli <  toUnixTimestamp(now() - toIntervalSecond(120)) * 1000
     AND unix_milli >= toUnixTimestamp(now() - toIntervalMinute(11)) * 1000
   GROUP BY ..., fingerprint, bucket_unix_milli
   -- 外层只发出 >= now-10m 的整桶，并写 now() AS computed_at
   ```
   → 只算「整桶」（`now-11m` 扫、`now-10m` 起发），带 `computed_at` 便于取最新一版，`Append=true` 意味着旧行不删、读时按 `computed_at` 取 argMax。

### 4.3 查询如何选表

```go
// SIG/pkg/telemetryschema/metricstelemetryschema/const.go:66-134  WhichTSTableToUse
if end-start < sixHoursInMilliseconds   {   // < 6h
    start = start - (start % OneHourInMilliseconds)
    → time_series_v4
} else if end-start < OneDayInMilliseconds {  // 6h ~ 1d
    start = start - (start % sixHoursInMilliseconds)
    → time_series_v4_6hrs
} else if end-start < oneWeekInMilliseconds { // 1d ~ 1w
    start = start - (start % OneDayInMilliseconds)
    → time_series_v4_1day
} else {                                       // > 1w
    start = start - (start % oneWeekInMilliseconds)
    → time_series_v4_1week
}
```
```go
// SIG/pkg/telemetryschema/metricstelemetryschema/const.go:172-219  WhichSamplesTableToUse
if metricType == ExpHistogramType            → exp_hist / distributed_exp_hist   // 无降采样表
if timeAggregation == CountDistinct          → distributed_samples_v4             // 聚合表不支持 count_distinct
if end-start < OneDay+offsetBucket(1h)       → distributed_samples_v4
else if end-start < oneWeek+offsetBucket(1h) → distributed_samples_v4_agg_5m
else                                          → distributed_samples_v4_agg_30m
```
`offsetBucket = 60min`（`const.go:61`）。另外支持 `MetricTableHints` 强制指定表（`const.go:181-201`）。

### 4.4 聚合列在不同表上的写法（决定了 rollup 的「可合并性」）

`AggregationColumnForSamplesTable`（`SIG/pkg/telemetryschema/metricstelemetryschema/const.go:220-350`）给出矩阵，摘要：

| timeAggregation | 原始表 `samples_v4` | 聚合表 `agg_5m/30m` |
|---|---|---|
| `latest` | `anyLast(value)` | `anyLast(last)` |
| `sum` | `sum(value)` | `sum(sum)` |
| `avg` | `avg(value)` | `sum(sum) / sum(count)` |
| `min` | `min(value)` | `min(min)` |
| `max` | `max(value)` | `max(max)` |
| `count` | `count(value)` | `sum(count)` |
| `count_distinct` | `countDistinct(value)` | —（不可用） |
| `rate`/`increase`（delta） | `sum(value)` | `sum(sum)` |
| `rate`/`increase`（cumulative） | `max(value)` | `max(max)` |

`count` 表达式的表相关差异被单独抽出来：`CountExpressionForSamplesTable` 对原始表返回 `count(*)`、对聚合表返回 `sum(count)`（`const.go:139-151`）；值列名同理：聚合表用 `last`，其它用 `value`（`const.go:155-162`）。rate 的除法在 SQL 层做：`aggCol = fmt.Sprintf("%s/%d", aggCol, stepSec)`（`SIG/pkg/statementbuilder/metricsstatementbuilder/statement_builder.go:483-489`）。

**这就是 rollup 设计的核心约束：只有在 rollup 表里同时保留 `sum` 和 `count`（以及 `last/min/max`），`avg` 才能跨表合并；`quantile` 永远不能跨表合并，所以分位只能从 sketch（`exp_hist`）或直方图（`le` 桶）重建。**

---

## 5. span metrics（calls / errors / duration）的生成链路

### 5.1 是 collector processor，不是 CH MV

1. 平台侧源码注释直接点名：
   ```go
   // SIG/pkg/querybuilder/metric_spellings.go:13-16
   // The span-metrics processor in signoz-otel-collector writes resource
   // attributes as labels with a resource_ prefix on these metrics only. The
   // signoz_latency histogram is stored as its dotted sub-metrics.
   ```
2. 指标名白名单：`signoz_calls_total`、`signoz_latency`(+`.bucket/.sum/.count/.min/.max`)、`signoz_db_latency_sum/_count`、`signoz_external_call_latency_sum/_count`（`SIG/pkg/querybuilder/metric_spellings.go:17-29`）。
3. 采集器实现：`COL/processor/signozspanmetricsprocessor/processor.go`（1509 行），注册为 traces processor（`factory.go:36-42`）。

### 5.2 如何把 span 转成指标

```go
// COL/processor/signozspanmetricsprocessor/processor.go:527-534
func (p *processorImp) ConsumeTraces(...) error {
    p.aggregateMetrics(traces)                    // 不消费、只旁路聚合
    return p.tracesConsumer.ConsumeTraces(ctx, traces)   // 原始 span 原样下传
}
// COL/.../processor.go:1037-1059  遍历 ResourceSpans→ScopeSpans→Spans
// COL/.../processor.go:974-1010   aggregateMetricsForSpan（逐 span）
```

逐 span 的处理（`COL/.../processor.go:974-1050`）：
1. 陈旧 span 直接丢：`GetSkipSpansOlderThan()` 默认 **24h**（`:975-982`、`:61`）。
2. `shouldSkip` 按 exclude 正则过滤 service/operation/kind/status/任意属性（`:406-443`）。
3. `latencyInMilliseconds = (end-start)/1e6`，`end<start` 时置 0（`:985-992`）。
4. 建 key（含时间桶前缀）→ 更新 4 类直方图：
   - `signoz_latency`：`updateHistogram`（`:1075-1090`，`sum += latency; count++`，`sort.SearchFloat64s` 定位桶）
   - `signoz_latency` 的 exp-histogram 版本（可选）：`updateExpHistogram`（`:1092-1108`）
   - `signoz_calls_total`：`updateCallHistogram`（`:1110-1125`）
   - `signoz_db_latency_*`（`span.Kind() != Server && 有 db.system`）：`:1027-1032`
   - `signoz_external_call_latency_*`（`Kind()==Client && 有 remote addr`）：`:1013-1026`
5. 每 `MetricsFlushInterval` 调 `exportMetrics → buildMetrics`（`:536-558`、`:562-624`），产出 OTLP：

```go
// COL/.../processor.go:782-807  collectCallMetrics
mCalls.SetName("signoz_calls_total")
mCalls.SetEmptySum().SetIsMonotonic(true)
mCalls.Sum().SetAggregationTemporality(p.config.GetAggregationTemporality())
...
dpCalls.SetIntValue(int64(hist.count))
```
```go
// COL/.../processor.go:639-668  collectLatencyMetrics → "signoz_latency"（explicit bucket histogram）
// COL/.../processor.go:670-694  collectExpHistogramMetrics → 同名 signoz_latency（exp histogram）
```
桶边界（写死的 16 档，单位 ms）：
```go
// COL/processor/signozspanmetricsprocessor/processor.go:67-69
defaultLatencyHistogramBucketsMs = []float64{2,4,6,8,10,50,100,200,400,800,1000,1400,2000,5000,10000,15000}
```

### 5.3 如何避免重复计数

三个机制，注意**没有 span-id 级别的去重缓存**：

1. **key 里带时间桶前缀**，且前缀用的是 span 的 **start 时间**截断到桶宽：
   - `defaultTimeBucketInterval = time.Minute`（`:59`）
   - `AddTimeToKeyBuf`：`bucket := t.Truncate(p.config.GetTimeBucketInterval()); keyBuf.WriteString(bucket.Unix())`（`:94-101`）
   - 每个 flush 周期只重算当前桶的累加器（`resetAccumulatedMetrics` 清空全部 map，`:1060-1073`），因此**同一 span 若在两个 flush 周期里被重复投递，会累加到各自的桶**，跨桶不会互相污染。
2. **增量时间戳语义**由 key 决定（`:76-90` `parseTimesFromKeyOrNow`）：delta temporality 时 `StartTimeUnixNano = TimeUnixNano = 桶起点`；key 无桶前缀（cumulative）时用 processor 启动时间做 start。默认 temporality 是 **Cumulative**（`config.go:105-110`），delta 需要显式配置 `aggregation_temporality: delta`。
3. **维度缓存 + 计数**：`defaultDimensionsCacheSize = 1000`（`:56`），键→维度 map 由 `cache/callCache/...` 写入（`:1370-1400`），flush 后 `Purge`（`:1065-1071`）—— 目的是省内存/CPU，不是去重。

**风险点（源码可见）**：整条链路没有 trace_id/span_id 去重表；「同一 span 被 OTLP 重发」在 delta 模式下会产生**两个相同 (start,end) 的 datapoint**，落到 `samples_v4` 里就是两行。平台侧对此没有 `FINAL`/`argMax` 修正（`samples_v4` 是纯 MergeTree，见 §4.1），只能靠上报端不重发。→ 与我们的 `Unique Key`（MoW）语义相比，这是明确的行为差异。

### 5.4 平台是否仍用 span metrics？

- 「用不用」是一个 **flagger 开关**：`use_span_metrics`（`SIG/pkg/flagger/registry.go:6`、`:20-24`），默认 `true`（`SIG/conf/example.yaml:374`）。
- 后端只负责把开关暴露给前端：`SIG/pkg/query-service/app/http_handler.go:1069-1075`。
- 前端根据开关决定「服务页/概览读 trace 派生的新接口」还是「读 span metrics 的指标接口」：`SIG/frontend/src/container/ServiceApplication/index.tsx:13`、`SIG/frontend/src/container/Services/Services.tsx`（见 story mock 注释 `frontend/src/pages/Services/stories/Services.stories.mocks.tsx:55`）。
- 也就是说：**服务概览的当前默认口径已经是 trace 直算（§2.2）**，span metrics 退化成「可选的历史口径 / 兼容既有 dashboard」。

---

## 6. 分页与扫描量控制

### 6.1 列表（raw spans）

SQL 层仍然是 `LIMIT/OFFSET`：
```go
// SIG/pkg/statementbuilder/tracesstatementbuilder/statement_builder.go:425-433
if query.Limit > 0 { sb.Limit(query.Limit) } else { sb.Limit(100) }
if query.Offset > 0 { sb.Offset(query.Offset) }
```
排序按调用方给的 `Order` 逐列 `sb.OrderBy(...)`（`:415-423`）。

但在 querier 层，raw 列表走的是 **cursor + 时间分片**（`executeWindowList`）：

```go
// SIG/pkg/querier/builder_query.go:539-570
isAsc := ...Order[0].Direction == "asc"
if cur := q.spec.Cursor; cur != "" {
    if ts, err := decodeCursor(cur); err == nil {
        if isAsc { fromMS = ts + 1 } else { toMS = ts - 1 }   // 直接收缩时间窗
    }
}
reqLimit := q.spec.Limit; if reqLimit == 0 { reqLimit = 10_000 }
need := reqLimit + offsetLeft
```
```go
// SIG/pkg/querier/builder_query.go:601-650 按桶扫，累计扫描量受预算约束
buckets := makeBuckets(fromMS, toMS)
for _, r := range buckets {
    q.spec.Offset = 0; q.spec.Limit = need
    stmt, _ := q.stmtBuilder.Build(...)
    rowsEst, guarded, _ := q.estimateRows(ctx, stmt)
    if guarded {
        estimatedScan += rowsEst
        if budget := stmt.CostGuard.MaxScanRows; estimatedScan > budget {
            return nil, errors.NewInvalidInputf(..., "This query would scan about %d rows per shard ... over the per-shard limit of %d", ...)
        }
    }
    res, skipped, _ := q.executeSkippingRaw(ctx, stmt.Query, stmt.Args, offsetLeft)
    need -= skipped + len(rawRows); offsetLeft -= skipped
    ...
}
```
时间分片是**指数增长、从新到旧**：
```go
// SIG/pkg/querier/list_range.go:10-42
if endNS-startNS <= 1h  → 单个桶
bucket := 1h; curEnd := endNS
loop { curStart = max(startNS, curEnd-bucket); out=append({curStart,curEnd}); if curStart==startNS break; curEnd=curStart; bucket *= 2 }
```
→ 桶序列 = `[end-1h, end]`、`[end-3h, end-1h]`、`[end-7h, end-3h]`、… 直到覆盖 start。**含义：翻页越深，单次扫描窗口越大**，但只要目标页在第一个桶就只扫 1 小时。ascending 时桶序反转（`:603-608`）。
`OFFSET` 不交给 CH，而是**读出来丢弃**（`readAsRawSkipping`，`SIG/pkg/querier/builder_query.go:516-518`），因此 offset 大时只有 IO 成本、没有 CH 侧 `OFFSET` 的深翻页开销。
cursor 编解码：`base64(ms)`（`SIG/pkg/querier/builder_query.go:662-673`）。

另外两个正交的「减扫描」手段：
- `narrowWindowByTraceID`：filter 里含 `trace_id` 时，先用 trace 摘要把时间窗收窄（`SIG/pkg/querier/builder_query.go:576-596`；配置 `LogTraceIDWindowPadding=5m`，`SIG/pkg/querier/config.go:19`、`:39`）。
- 扫描预算默认值：`SearchMaxScanRows = 60_000_000`、JSON body 版 `6_000_000`（`SIG/pkg/statementbuilder/config.go:26-43`）。

### 6.2 有没有 projection / skip index / 物化列

| 手段 | 有/无 | 证据 |
|---|---|---|
| **skip index** | **大量使用**：`idx_trace_id`(tokenbf)、`idx_span_id`(tokenbf)、`idx_duration`(minmax)、`idx_name`(ngrambf)、`idx_kind`(minmax)、`idx_http_route/url/host/method`(bloom)、`idx_timestamp`(minmax)、`idx_rpc_method`(bloom)、`idx_response_statusCode`(set)、`idx_status_code_string`(set)、`idx_kind_string`(set)、`attributes_string_idx_key/val`(tokenbf/ngrambf)、`attributes_number_idx_key/val`、`attributes_bool_idx_key`、`resources_string_idx_key/val` | `COL/.../traces_migrations.go:102-125`；后续追加 `attributes_paths_tokenbf` 等：`:1220-1231` |
| **物化列（MATERIALIZED）** | **有**：`resource_string_service$$name`、`attribute_string_http$$route`、`..._messaging$$namespace/-operation`、`..._db$$namespace`、`..._rpc$$namespace/-service/-method`、`..._peer$$service`，均为 `DEFAULT resources_string['service.name']` 形式（CH 会物化成独立列） | `COL/.../traces_migrations.go:53-66` |
| **ALIAS 兼容列** | 有（`serviceName`、`durationNano`、`hasError`… 映射到新列） | `COL/.../traces_migrations.go:75-98` |
| **PROJECTION** | **未找到**（全仓 grep `PROJECTION` 在 schema migrator 中零命中） | — |
| **表引擎/分区** | `MergeTree`，`PARTITION BY toDate(timestamp)`，`ORDER BY (ts_bucket_start, resource_fingerprint, has_error, name, timestamp)`，`TTL 1296000s(15d)` | `COL/.../traces_migrations.go:126-135` |
| **粗粒度时间键** | `ts_bucket_start` 是 30 分钟桶，进 order by 首列 + 每次查询都带 `±1800s` 范围条件 | `SIG/pkg/querybuilder/time.go:14`；`SIG/.../statement_builder.go:966-970`；`SIG/pkg/modules/tracedetail/impltracedetail/store.go:131-132`、`:152-153` |

### 6.3 trace detail / waterfall 的分页

- 按 `trace_id` 取 span：`WHERE trace_id=? AND ts_bucket_start >= t-1800 AND ts_bucket_start <= t ... LIMIT 1 BY span_id`（`SIG/pkg/modules/tracedetail/impltracedetail/store.go:150-157`），或 `SELECT DISTINCT ON (span_id) ...`（`:44-46`、`:262-270`）。
- 「thread spans」（同 trace 下的分页）用 **keyset 分页**：cursor = `(timestamp, span_id)` 元组 + `ts_bucket_start` 双向边界：
  ```go
  // SIG/pkg/modules/tracedetail/impltracedetail/store.go:342-358
  key := "(toUnixTimestamp64Nano(timestamp), span_id)"
  switch page.From {
  case ThreadBefore: sb.Where(sb.LE("ts_bucket_start", bucket), "timestamp <= "+timestamp, sb.LT(key, tuple))
  case ThreadAt:     sb.Where(sb.GE("ts_bucket_start", bucket-1800), "timestamp >= "+timestamp, sb.GE(key, tuple))
  default:           sb.Where(sb.GE("ts_bucket_start", bucket-1800), "timestamp >= "+timestamp, sb.GT(key, tuple))
  }
  ```
  注释里明确写了动机：「ClickHouse can't use an index for a tuple comparison, so the separate timestamp and ts_bucket_start bounds are what skip the data on the far side of the cursor.」（`:346-347`）

---

## 7. 缓存

### 7.1 遗留 query-range 缓存（v3/v4 API 路径）

- 实现：`SIG/pkg/query-service/querycache/query_range_cache.go`
- 语义：**按不重叠区间缓存序列数据**，查询时先算「缺哪段」（`FindMissingTimeRangesV2`，`:73-171`），只补缺失段，再与缓存合并（`MergeWithCachedSeriesDataV2`，`:300-352`）。缓存条数是 `[]CachedSeriesData{Start,End,Data}`（`:33-37`）。
- key：由 `cacheKeyGenerator.GenerateKeys` 生成（`SIG/pkg/query-service/app/queryBuilder/query_builder.go:315-452`），把 `source/step/aggregate/timeAggregation/spaceAggregation/shiftBy/aggregateAttribute/filter-i/groupBy-i/having-i` 拼成 `k=v&k=v` 字符串；PromQL 直接用查询串（`:321-329`）。
- **只覆盖 logs 与 metrics**：
  - logs 分支：`query.Expression == queryName && DataSource == DataSourceLogs`（`:335`）
  - metrics 分支：`DataSource == DataSourceMetrics`，且 `v4` 以下只允许 `PanelType == graph`（`:383-391`）
  - **traces 没有分支** → 遗留路径下 trace 查询不进缓存。
- **失效策略**：没有主动失效，靠「区间不重叠 + flux 区间不读缓存 + 写回时合并」。具体：
  - 最近 `fluxInterval` 内的数据不参与合并（`query_range_cache.go:106-117`，`time.Now().UnixMilli() - fluxInterval`）
  - 起点不对齐 step 时，首段强制视为 miss（`:118-123`）
  - TTL 由调用方传 `0`（`:294`），即依赖缓存后端默认 TTL。

### 7.2 新 bucket cache（QBv5 路径）

- 接口：`SIG/pkg/querier/bucket_cache.go:26-33`（`GetMissRanges` / `Put`）。
- key：`fmt.Sprintf("v6:query:%s:cellidx:%d", q.Fingerprint(), cellIdx)`（`bucket_cache.go:226-228`）。
  - **fingerprint 不含时间窗** —— 时间维度由 `cellIdx` 表达：缓存被切成 `bucketCacheCellSteps = 60` 个 step 一格的网格，命中/局部命中通过「同格内的 bucket 合并」实现（`bucket_cache.go:19-21`、`:75-95`、`:724-756`）。
  - fingerprint 内容：`queryType/requestType/signal/source/step/aggs[...]/buckets/filter(+变量值)/groupby/order/limit/offset/having/shiftby`（`SIG/pkg/querier/builder_query.go:107-197`）。
- **明确不缓存的查询**（fingerprint 直接返回 `""`）：
  ```go
  // SIG/pkg/querier/builder_query.go:77-105
  // 1) traces/logs 且不是 timeseries 形态（即 raw 列表、scalar 概览）
  // 2) AI builder 查询
  // 3) traces/logs 且 有 GroupBy 且 Limit>0（Top-N 需要全窗排名，不可分桶）
  ```
  → **服务概览（scalar）和 trace 列表（raw）永远打 DB**，这是有意的正确性取舍。
- 失效策略：
  - TTL 默认 **168h = 7 天**（`SIG/pkg/querier/config.go:37`）
  - 最近 **5 分钟**（`FluxInterval`）内的数据不读写缓存（`config.go:38`；`bucket_cache.go:763-...` `trimResultToFluxBoundary`）
  - 空结果也缓存但打了 `isEmpty/isFiltered` 标记（`bucket_cache.go:626-...`），避免把「过滤后为空」和「真的没数据」混淆
  - 无显式失效钩子；新数据靠 flux 边界与「未覆盖 cell 回源」自然刷新。

### 7.3 指标元数据缓存

- key：`UPDATED_METRICS_METADATA<metricName>`（前缀常量 `SIG/pkg/query-service/constants/constants.go:22`）。
- 读：先逐个 key 查缓存，miss 的批量查 `updated_metadata` 表，再回填（`SIG/pkg/query-service/app/clickhouseReader/reader.go:4633-4695`）。
- **失效：靠 TTL=0 + 后端默认**（`reader.go:4687`），没有版本号/主动清理；`updated_metadata` 表本身用 `argMax(x, created_at)` 取最新（`reader.go:4653-4661`）。

### 7.4 未找到的缓存

- **trace 专用查询缓存：未找到**（既不在 `query_range_cache.go` 的 key 生成分支里，也被 bucket cache 的 fingerprint 排除）。
- **series/metadata 级「已存在即跳过」的服务端缓存：未找到**；同名机制在**采集器侧**（见 §4.1 与 §8.2 的 `timebucketedset`）。

---

## 8. 与我们的 Doris 方案的映射

> 本节是对照设计（B/C 级证据），不是 SigNoz 源码结论。上游依据：`docs/review/doris-poc-results.md`、`docs/review/doris-migration-plan.md`、`docs/review/storage-doris-vs-clickhouse.md`。

### 8.1 表模型：Aggregate Key / Unique Key 的对应关系

| SigNoz（CH） | 我们的 Doris 设计 | 注意点 |
|---|---|---|
| `samples_v4`：`MergeTree` + `ORDER BY (env, temporality, metric_name, fingerprint, unix_milli)` | 明细指标表用 **Aggregate Key**（`tenant, metric_name, fingerprint, ts`），value 用 `SUM`/`REPLACE` 聚合类型 | CH 侧这里是**纯追加**、不做合并；Doris Aggregate Key 是**导入即合并**，语义更强但也意味着「同 ts 重复上报会被合并而不是留两行」→ 更接近我们想要的 MoW 语义 |
| `samples_v4_agg_5m/30m`：插入触发 MV，列 `last/min/max/sum/count` | **rollup 表 + 物化视图（同步/异步）**，同样必须保留 `sum` 与 `count` 两列 | `avg` 跨表合并只能 `sum(sum)/sum(count)`；照抄 CH 的列集合（`SIG/pkg/telemetryschema/metricstelemetryschema/const.go:220-350`）可直接得到正确语义 |
| `time_series_v4`：`ReplacingMergeTree`，一行 = 一个 series（labels JSON） | **Unique Key（MoW）表** `metric_series(tenant, metric_name, fingerprint, labels, type, unit, ...)` | 我们已有 MoW 写放大风险（`storage-doris-vs-clickhouse.md` §0），series 表写入频率极低（见下条），写放大可接受 |
| `time_series_v4_6hrs/1day/1week`：三张 MV 复制的「series 目录」 | **不建议复制三份**。Doris 上 `metric_series` 只保留一份（或按 `dt` 分区），时间窗过滤放到 samples 侧 | CH 复制是为了「大范围查询只扫少量 series 行」，Doris 上可用 `metric_name` 前缀索引 + 分区裁剪替代；需 POC 验证 |
| `exp_hist` + `quantilesDD` sketch | Doris 无等价 sketch 类型 → **不支持 exp-histogram 分位**，或退化为「按桶边界近似」 | 明确列为不支持能力，别假装支持 |
| `updated_metadata` + 元数据缓存 | 直接一张 `metric_metadata` 表 + 语料缓存 | 我们不需要 7 天 TTL 缓存，元数据量级很小 |

关键映射原则（来自 SigNoz 源码的教训）：
1. **聚合表的列集合 = 明细表聚合函数的「可合并基」**。SigNoz 之所以在 5m 表里同时存 `last/min/max/sum/count`，就是为了让所有 time aggregation 都能二次合并（`const.go:220-350`）。Doris rollup MV 照抄这个列集合最省事。
2. **`count_distinct` 不能走 rollup**（`const.go:206-209` 强制回原始表），Doris 同理——`COUNT(DISTINCT)` 无法从预聚合合并（除非用 bitmap，但那是另一套 schema）。
3. **分位永远不能跨 rollup 合并**。要么每次回明细算（我们的最近秩窗口法），要么学 SigNoz 存 sketch（Doris 无对应能力）或存直方图桶（可行，见 8.2）。

### 8.2 窗口 p95：与 SigNoz 的取舍矩阵

| 方案 | SigNoz 做法 | 我们可选 | 建议 |
|---|---|---|---|
| 面板级 p95（短窗，可扫明细） | `quantile(0.95)` 近似 | 窗口法最近秩（已 POC 通过，`doris-poc-results.md:18`） | **用窗口法**，保持「精确」口径一致 |
| 大范围/长期 p95（跨天/周） | 无精确方案；靠 span metrics 直方图或接受近似 | ① 回明细窗口法（贵）② 建 `duration_hist` 直方图桶表 + 线性插值（近似但便宜）③ `PERCENTILE_APPROX` | 若必须精确：**限制时间窗**（如 ≤7d 强制走明细）；若接受近似：显式标注 `approx` |
| 服务概览 p99（全窗口） | `quantile(0.99)` on spans（`services/module.go:206`） | 窗口法 + `LIMIT 1` 取第 `CEIL(0.99*n)` 行 | 保持精确，但要在 UI 上限制时间窗（否则排序成本随窗口线性增长） |
| 直方图指标的分位 | `histogramQuantile(groupArray(le), groupArray(value), q)`（插值） | Doris 里用 `le`/`bucket_count` 列 + 累计 `SUM ... OVER` 手写插值，或用 `PERCENTILE` 前先展开 | 若引入 bo 桶表，**必须写明是线性插值近似**，与「最近秩」区分 |

**明确不建议**：为了「和 SigNoz 对齐」而把 p95 改成 `quantile()`/`PERCENTILE_APPROX`。SigNoz 这么做的原因是「CH 上没有便宜又精确的单遍分位算子」，而我们的窗口法在 POC 规模下已经精确且可接受（`doris-poc-results.md:18`）。反过来，SigNoz 的 `validation.go:385-393`（「只有 histogram 类型才允许分位聚合」）值得我们抄：**在 API 校验层就把「不支持的分位组合」拒掉**，而不是让它跑到 DB 报错或悄悄给近似值。

### 8.3 rollup 设计建议（可直接落地的四条）

1. **明细层去重必须在写入前完成**：SigNoz 的 `samples_v4` 是纯追加，同 ts 重复上报会变成两行（§5.3 风险点）。我们的 `spans` 用 Unique Key（`doris-migration-plan.md` §2 「spans (Unique Key, 唯一事实源)」）天然更强 —— 保持这个优势，不要引入追加型明细表。
2. **rollup 用「同步物化视图 / 经典 rollup」而不是异步 MV**，与 SigNoz 的 `samples_v4_agg_5m_mv` 语义一致（插入即聚合）；Doris 的异步 MV 刷新有延迟窗口，会让「最近 5 分钟」的 rollup 查询出现空洞 —— SigNoz 用 flux interval（5min，`querier/config.go:38`）规避同类问题，我们也可以「最近 5min 直读明细、更早读 rollup」。
3. **rollup 表必须带 `count` 列**，否则 `avg` 不可合并（§4.4）。
4. **series/元数据表低频写**：SigNoz 靠采集器「每小时最多写一次 + 预写下一小时」（§8.4）把 `time_series_v4` 写入量压到极低。我们可以照抄这个思路：ingest 侧维护 `(fingerprint, hour_bucket)` 的 LRU 集合，只在首次见到时写一行 `metric_series`。

### 8.4 可直接借鉴的三个实现细节

1. **`timebucketedset` 的「每小时一行 + 预写下一小时」**：`Plan(id, bucketStart, now)` 返回 `(writeCurrent, writeNext)`，`Apply` 批量标记（`COL/pkg/timebucketedset/time_bucketed_set.go:92-140`；`COL/exporter/signozclickhousemetrics/batch.go:124-150`）。`preWriteWindow` 让跨小时边界的 series 在新桶提前可见，避免「整点后第一个查询查不到 series」。
2. **位置别名 + querier 剥离**：分组列一律 `__GROUP_BY_KEY_<i>_<name>`、select 列 `__SELECT_KEY_<i>_<name>`（`SIG/.../statement_builder.go:988-998`），由 querier 的 `stripKeyAlias` 还原字段名（`:988-990` 注释）。好处：字段名里有 `.`/`$$`/空格都不需要转义，且列顺序稳定。
3. **cursor 而非 OFFSET**：trace 列表用 `base64(lastTsMs)` 收缩时间窗 + 指数分片（§6.1）。我们 `traces-search.md` 若要支持深翻页，这个方案比 `OFFSET` 稳。

---

## 9. 风险与待验证项

### 9.1 已确认的行为差异（会影响口径对齐）

1. **分位语义不同**：SigNoz `quantile()` 近似 vs 我们最近秩精确（§3.3）。如果对外宣称「与 SigNoz 一致」，实际数值会不相等。→ 建议在 API 文案里写「精确（最近秩）」，并把「近似」作为可选开关。
2. **窗口边界**：SigNoz trace 查询是 `timestamp >= start AND timestamp < end`（`statement_builder.go:970` 的 `sb.L`），**左闭右开**。我们若用闭区间，最后一毫秒的数据会重复计入相邻窗口。
3. **服务指标口径**：SigNoz 只统计 `isRoot = true OR isEntryPoint = true` 的 span（`services/module.go:176`）。我们若统计全部 span，calls/errors 会显著偏大 —— 这是最容易「看起来都实现了但对不上数」的点。
4. **span metrics 的重复风险**：SigNoz 侧无 span 级去重（§5.3），我们有 Unique Key，同数据可能得到不同 calls 数。
5. **`avg` 跨 rollup 合并**：必须 `sum(sum)/sum(count)`，不能 `avg(avg)`（§4.4）。这是纯工程坑。

### 9.2 源码层面未确认 / 需实测的点

| # | 待验证 | 为什么需要 |
|---|---|---|
| 1 | CH `quantile(0.95)` 的默认 reservoir（CH 默认 8192）在单桶 span 数 < 8192 时是否退化为精确 | 源码未显式传 reservoir 参数（`agg_funcs.go:168-171` 只有 `quantile(0.95)`），属 CH 内部行为 → **B 级证据，需实测** |
| 2 | `samples_v4_agg_5m` 在「重复写入同一桶」时是否会因 MV 幂等性缺失产生重复行，以及查询侧 `sum(sum)` 是否被放大 | `samples_v4_agg_5m` 引擎定义未在本仓库源码中找到（只有 MV 定义在 `metrics_migrations.go:756-780`）→ **未找到**，需在真实 CH 集群 `SHOW CREATE TABLE` 验证 |
| 3 | `time_series_v4` 的 `ReplacingMergeTree` 读路径是否显式 `FINAL` | 查询里没有 `FINAL`（`SIG/pkg/statementbuilder/metricsstatementbuilder/statement_builder.go:545-560` 只做 `FROM ... time_series_v4/6hrs/1day`）。若无 `FINAL`，重复 series 行会以「重复 GROUP BY 行」形式出现，靠 `GROUP BY fingerprint` 去重（`:551-575`）—— 需确认这就是唯一保障 |
| 4 | span metrics processor 的默认 temporality 实际部署值（Cumulative vs Delta） | `config.go:105-110` 默认 Cumulative，但注释与 key 设计偏 Delta（`:76-90`）。两种模式下的桶语义完全不同，需看部署配置 |
| 5 | `MetricsFlushInterval` 默认值与「迟到 span」对桶的污染 | `processor.go` 中 `resetAccumulatedMetrics` 每 flush 清空（`:1060-1073`），迟到 span 会写入它自己 start 时间对应的**已发出**的桶 → 产生同 `(start,end)` 的第二个 datapoint。影响 calls/duration 的准确度 |
| 6 | trace 列表 cost guard 的 `MaxScanRows` 是否对 trace 生效（还是只对 logs 的 `search()` 生效） | `statementbuilder/config.go:26-32` 注释写的是「caps per-shard rows a search() may scan」，但 `builder_query.go:632` 对 trace 用了同一个预算 → 语义需确认 |
| 7 | 大范围 rollup 查询的「最近 1 小时」是否仍回原始表 | `WhichSamplesTableToUse` 只看 `end-start`（`const.go:212-218`），**不看 end 与 now 的距离** → 一个「过去 30 天」的窗口会全量走 `agg_30m`，最近半小时的数据可能还没进 rollup（异步 30min MV？不，agg_30m 是插入触发 MV，没有延迟）→ 该项风险较低，但 `_reduced_*` 表是定时刷新的，最近 10 分钟必然缺失（`metrics_migrations.go:1435-1440`） |

### 9.3 明确「未找到」

- **trace 查询结果缓存**：未找到（§7.4）。
- **ClickHouse `PROJECTION`**：未找到（§6.2）。
- **`quantileExact` / `medianExact` 的使用**：未找到（仅解析器关键字表）。
- **span metrics 的 CH 物化视图定义**：未找到（确认是采集器 processor，非 MV）。
- **`samples_v4_agg_5m` / `samples_v4_agg_30m` / `time_series_v4_1week` 的 `CREATE TABLE` 引擎定义**：本仓库内**未找到**（只在 `metrics_migrations.go` 里看到 MV 定义与 `MODIFY`；表本身应由更早的 squashed migration 或历史迁移创建，需在真实集群 `SHOW CREATE TABLE` 确认）。

---

## 10. 一页速查（给实现者）

```
trace 曲线    : toStartOfInterval(timestamp, INTERVAL step SECOND) AS ts
                GROUP BY ts, toString(<dim>)
                agg = quantile(0.95)(duration_nano) / count() / avg() / countIf(...)
                FROM signoz_traces.distributed_signoz_index_v3
                WHERE timestamp >= start AND timestamp < end
                  AND ts_bucket_start BETWEEN (startSec-1800) AND endSec

服务概览      : 同一个表，无 ts 桶，GROUP BY service.name
                WHERE isRoot = true OR isEntryPoint = true
                p99 / avg(duration) / count() / countIf(status_code=2) / countIf(4xx)
                rate 除以整个窗口秒数（不是 step）

指标曲线      : toStartOfInterval(toDateTime(intDiv(unix_milli,1000)), toIntervalSecond(step))
                FROM distributed_samples_v4[ | _agg_5m | _agg_30m]
                INNER JOIN <time_series 表> USING fingerprint
                avg 走 sum(sum)/sum(count)；分位只能从 histogram(le) 或 sketch 拿

span metrics  : collector processor，16 个固定 ms 桶 + 每分钟桶 key
                → signoz_latency(bucket/sum/count/min/max) + signoz_calls_total
                → 走 metrics pipeline 落 samples_v4（不是 CH MV）

分页          : cursor=base64(lastTsMs) + 1h/2h/4h… 指数分片；OFFSET 靠读丢弃
扫描控制      : ts_bucket_start(30min) 粗键 + 20 个 skip index + 物化列 + cost guard

缓存          : bucket cache  key = v6:query:<fingerprint>:cellidx:<n>, TTL 7d, flux 5min
                raw/scalar/trace 一律不缓存（fingerprint == ""）
```
