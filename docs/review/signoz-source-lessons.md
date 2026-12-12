# SigNoz 源码给我们的启示（写入 / 指标 / 查询）

> 源码版本：`signoz@v0.154.0`（query-service）+ `signoz-otel-collector@v0.166.0`（collector / DDL / spanmetrics）。
> 证据规则：本文所有结论都带 `文件:行号`；源码根路径缩写见每节开头。
> 详细拆解见同目录 `signoz-source-ingestion.md`（写入）与 `signoz-source-metrics.md`（指标/查询）。

> 术语澄清：SigNoz 默认用的是**它自己的 OTel Collector 发行版**（`signoz-otel-collector`，
> 基于 upstream Collector + Contrib + SigNoz 自有组件），**不是官方原版 collector**；
> query-service 本身不直接接收 OTLP，collector 才是 ingestion layer
> （`COL/README.md:23,34,38,42`、`COL/conf/default.yaml:71-82`）。

路径缩写：

- `COL` = `/tmp/signoz-src/v0.166.0/github.com/SigNoz/signoz-otel-collector@v0.166.0`
- `SRV` = `/tmp/signoz-src/v0.154.0/github.com/SigNoz/signoz@v0.154.0`

---

## 0. 一句话结论

SigNoz 的高吞吐不是靠 `async_insert`，而是靠 **「OTel collector 侧 batch + 队列 + 5 个 consumer + 3 张表并发写 + MergeTree 纯 append」**；
span metrics（calls/latency 直方图）由 **collector 的 `signozspanmetrics` processor** 生成，再进 `samples_v4` + 5m/30m 的 `AggregatingMergeTree`；
但**服务概览/服务列表不是读这些指标**，而是直接扫 span 表算 `quantile/countIf`（`SIG/pkg/modules/services/implservices/module.go:176-238`）；
查询侧 p95 是 **近似分位**（`quantile()` / `histogramQuantile`），trace 详情靠 **单条 SQL 从 span 表聚合 + keyset 分页 + 时间分片**。

---

## 1. 写入路径（源码级）

### 1.1 参数与链路

| 环节 | SigNoz 取值 | 证据 |
|---|---|---|
| batch processor | 1000 spans 或 10s | `COL/conf/default.yaml:24-26` |
| exporter 队列 | queue_size=100，num_consumers=5 | `COL/conf/default.yaml:61-64` |
| 重试 | 5s → 30s，最多 300s | `COL/conf/default.yaml:56-60` |
| 写入方式 | clickhouse-go `PrepareBatch/Append/Send`，**非 async_insert** | `COL/exporter/clickhousetracesexporter/writer.go:201,218-265` |
| 一批写几张表 | **5 张**：index / error / tag_attributes / span_attributes_keys / resource | `writer.go:517-569,571-622` |
| 并发 | 3 个 goroutine（index、error、tag 并行；tag 失败被吞） | `writer.go:521-551` |
| 主表去重 | **没有**：`MergeTree`，ORDER BY 不含 span_id/trace_id | `COL/.../traces_migrations.go:127-135` |
| 批内去重 | 只对属性 KV 表做 `spanFieldDedupeKey` | `writer.go:355-378`、`span_fields.go:22-33` |

### 1.2 主表 `signoz_index_v3` 的建模

- 引擎 **MergeTree**，`PARTITION BY toDate(timestamp)`，
  `ORDER BY (ts_bucket_start, resource_fingerprint, has_error, name, timestamp)`，TTL 15 天 +
  `ttl_only_drop_parts=1`（`COL/.../traces_migrations.go:127-135`）。
- 物理写入 36 列；另有 26 个 ALIAS 兼容列、9+ 个 `DEFAULT` 投影列（`resource_string_service$$name`、
  `attribute_string_http$$route`、`gen_ai.request.model` 等）（`traces_migrations.go:41-102`）。
- 21 个跳数索引：`tokenbf_v1` 打 trace_id/span_id、`ngrambf_v1` 打 `name` 与属性值、
  `minmax` 打 duration/timestamp、`bloom_filter` 打 http_*，`set(0)` 打 status_code
  （`traces_migrations.go:104-126`）。
- 属性四层：扁平 Map（string/number/bool）+ 完整 JSON + DEFAULT 投影列 + promoted JSON
  （`traces_migrations.go:32-35,1183-1192`）。
- 资源维度折叠成 `resource_fingerprint` 字符串参与排序；资源原文单独写
  `traces_v3_resource`（ReplacingMergeTree，30 分钟桶 + 1800s 缓存去重）
  （`COL/utils/fingerprint/fingerprint.go:225-241`、`writer.go:571-604`）。

### 1.3 写入期物化视图（写放大）

每插入一个 block，同步触发 6 个 MV：`trace_summary`（min/max/sum）、`root_operations`、
`sub_root_operations`、3 个 `dependency_graph_minutes_*`（其中两个是**自连接**）
（`COL/.../traces_migrations.go:339-512`、`squashed_traces_migrations.go:817-843`）。
`dependency_graph_minutes` 用 `quantilesState(0.5,0.75,0.9,0.95,0.99)` 在写入时固化分位状态
（`traces_migrations.go:444-512`）。

### 1.4 这些设计的代价（源码可见）

1. **重试 = 重复**：主表无唯一键，index 成功 / error 失败会重发整批 → 同一 span 多行
   （`writer.go:562-566`）。
2. **属性静默丢失**：tag 表写入失败被注释掉不返回（`writer.go:544-550`）。
3. **属性值 256 字节截断**（`COL/internal/common/attribute_limits.go:5`）。
4. **高基数 key 10 分钟黑名单**（阈值 25000），属性枚举会抖动（`writer.go:116-141`）。

---

## 2. 指标是怎么算的（先纠正一个常见误解）

> **不是所有分钟级指标都由 collector 预算。** SigNoz 实际有四种计算位置，混用：

| 计算位置 | 算什么 | 证据 |
|---|---|---|
| **collector processor（写库前）** | span→RED：`signoz_calls_total`、`signoz_latency`/`_bucket`、db/external latency | `COL/processor/signozspanmetricsprocessor/processor.go:641,784` |
| **ClickHouse 写入期 MV（写库时）** | `trace_summary`（min/max/count）、`dependency_graph_minutes_v2`（quantilesState）、`top_level_operations` | `COL/.../traces_migrations.go:297-350,444-512` |
| **ClickHouse 指标 MV / 定时 MV** | 指标样本降采样：`samples_v4_agg_5m/30m`、`time_series_v4_6hrs/1day/1week`、`samples_v4_reduced_*`（REFRESH EVERY） | `COL/.../metrics_migrations.go:653-700,531-620,1409-1414` |
| **查询时扫明细** | 服务概览/列表（p99/avg/count/countIf）、trace 列表与时序、trace 详情、日志聚合 | `SIG/pkg/modules/services/implservices/module.go:176-238`、`tracedetail/store.go:156` |

所以正确理解是：

- 你在「Services 详情/服务 RED」看到的 calls/latency 时序，大多来自 **collector 预算的 `signoz_calls_total`/`signoz_latency`**；
- 「拓扑图」来自 **ClickHouse MV** `dependency_graph_minutes_v2`（因为需要 parent-child 自连接，collector 单 span 视角做不了）；
- 「Trace 列表/详情/服务概览卡片」很多是 **查询时直接扫 span 表**；
- 指标本身的 5m/30m 降采样才是 **ClickHouse MV**。

原因：collector 只能看单个 span，做不了跨 span 的父子 join；CH MV 能做同表聚合但写放大；查询时扫明细灵活但有扫描成本。SigNoz 按「能不能在单 span 视角算」把任务分给了三条不同的链路。

---

### 2.1 指标是怎么算的

SigNoz 有**两条完全不同的指标链路**，不能混为一谈：

### 2.1 span → metrics：collector 里的 `signozspanmetrics` processor

- 16 个延迟桶：`100us, 1ms, 2ms, 6ms, 10ms, 50ms, 100ms, 250ms, 500ms, 1000ms, 1400ms,
  2000ms, 5s, 10s, 20s, 40s, 60s`（`COL/conf/default.yaml:29`，
  `COL/processor/signozspanmetricsprocessor/processor.go:67`）。
- 默认维度：`service.name / operation / span.kind / status.code`，
  再加 `service.namespace / deployment.environment` 等（`conf/default.yaml:31-34`）。
- 产物：`signoz_calls_total`、`signoz_latency`（histogram），走 metrics pipeline 写
  `samples_v4`，**不写 trace 表、不依赖 ClickHouse MV**。

### 2.1b 服务概览：不经 span metrics，直接扫 span 表

`services` 模块一条 scalar 查询算完：`p99(duration_nano)`、`avg(duration_nano)`、`count()`、
`countIf(status_code=2)`、`countIf(response_status_code>=400 AND <500)`，按 `service.name` 分组，
过滤 `isRoot=true OR isEntryPoint=true`（`SIG/pkg/modules/services/implservices/module.go:176-180,205-211,233-238`）。
即 SigNoz 的「服务 RED 指标」是**查询时从 span 现算**，不是预聚合；这与我们 `trace_1m`/`metrics_1m` 的思路不同。

### 2.2 指标存储与降采样

| 表 | 引擎 / 排序 | 作用 | 证据 |
|---|---|---|---|
| `samples_v4` | MergeTree `(env,temporality,metric_name,fingerprint,unix_milli)`，TTL 30d | 原始样本 | `COL/.../squashed_metrics_migrations.go:193-205` |
| `time_series_v4` | ReplacingMergeTree `(env,temporality,metric_name,fingerprint,unix_milli)` | 序列元数据/标签 | `:253-270` |
| `time_series_v4_6hrs/1day/1week` | ReplacingMergeTree，MV 把 `unix_milli` floor 到 6h/1d/1w | 元数据降采样 | `:531-620` |
| `samples_v4_agg_5m/30m` | **AggregatingMergeTree**，`anyLast/min/max/sum/count` | 样本降采样（插入触发 MV） | `:653-700` |
| `samples_v4_reduced_*_60s/5m/30m/1day` | `REFRESH EVERY ...` 的定时刷新 MV | 指标降基数 | `metrics_migrations.go:1409-1414,1990-1994,2115-2119` |
| `dependency_graph_minutes` | 从 trace 表 MV，`quantilesState` | 服务拓扑 p50/p95/p99 | `traces_migrations.go:444-512` |

查询侧按窗口自动选表：`<6h→time_series_v4`、`<1d→_6hrs`、`<1w→_1day`、否则 `_1week`；
samples 侧 `<1d+1h→distributed_samples_v4`、`<1w→_agg_5m`、否则 `_agg_30m`；`count_distinct` 强制回原始表
（`SIG/pkg/telemetryschema/metricstelemetryschema/const.go:66-134,172-219`）。

查询侧：普通指标用 `sum/avg/rate`；直方图指标用
`histogramQuantile(groupArray(le), groupArray(value), 0.95)`
（`SRV/pkg/query-service/app/metrics/v4/query_builder.go:88`）。
trace 列表/日志的百分位用 `quantile(0.95)(durationNano)`，**近似**
（`SRV/pkg/query-service/app/traces/v4/query_builder.go:429`）。

> 注意：SigNoz **没有**“从 trace 表算 p95 的物化视图”；唯一的 trace MV 是
> `trace_summary`（min/max/count）和拓扑/顶级操作。

### 2.3 trace 查询

- 列表：`ORDER BY timestamp DESC` + **cursor + 指数时间分片**（从新到旧 1h/2h/4h/8h…），
  cursor=`base64(ms)`；桶内 `LIMIT need` 后**读出来丢弃**补偿 offset，不把 OFFSET 交给 CH
  （`SIG/pkg/querier/list_range.go:10-42`、`builder_query.go:539-583,601-650`）。
  详情用 `(timestamp, span_id)` tuple + `ts_bucket_start` 边界做 keyset
  （`SRV/pkg/modules/tracedetail/impltracedetail/store.go:344-360`）。
- 详情：一条 SQL 从 `distributed_signoz_index_v3` 聚合（`min/max/count/countIf/sum`），
  `LIMIT 1 BY span_id` 去重（`store.go:156`、`store_test.go:94`）。
- 没有“一行一 trace”的宽表；trace 摘要信息按需从 span 聚合。

---

## 3. Doris 对照与取舍

| SigNoz（ClickHouse） | Doris 对应 | 我们是否采用 | 原因 |
|---|---|---|---|
| MergeTree append，无去重 | `spans` Unique Key(MoW) | **不用 SigNoz 的做法** | 我们要求 OTLP 重试幂等（INV-1）；MoW 更强 |
| 5 张表 + 3 并发 + 6 MV | 单写 `spans` + 异步派生 | **不抄** | 跨表不一致与写放大；我们已有派生链路 |
| `AggregatingMergeTree` + `SimpleAggregateFunction` | Aggregate Key + `SUM/MIN/MAX/REPLACE` | **抄（指标表）** | `metrics_1m/trace_1m/tool_1m/error_1m/edge_1m` 已按此建模 |
| `quantilesState` 写入期固化 | Doris 无等价 sketch（`exp_histogram` 不支持） | **退化**：直方图桶 16 个 + 插值 | 精确 p95 走窗口；近似必须标注 `approx`，不能假装精确 |
| `DEFAULT` 投影列 | 应用侧落列（我们已有 service/model/app/agent/status） | **抄思路** | Doris 无 DEFAULT 表达式列（实现层），写入时算好 |
| 属性 Map + `mapKeys/mapValues` 索引 | `VARIANT` + NGRAM/倒排索引 | **改造** | 不建 KV 倒排表；对高频属性建真实列/索引 |
| `ts_bucket_start` 30min 桶 | 天分区 + `start_ms` | **暂不抄** | 天分区 + 分区裁剪足够；30min 桶会让查询必须带桶条件 |
| `resource_fingerprint` 表 | `resource` 列/指纹表 | **暂不抄** | 我们 span 行不算宽；如有写放大再评估 |
| `LIMIT 1 BY span_id` | `ROW_NUMBER() OVER (PARTITION BY span_id)=1` | **抄语义** | 乱序/重复 span 去重 |
| rollup 列集合含 `last/min/max/sum/count` | Aggregate Key `REPLACE/MIN/MAX/SUM` + `cnt` | **必抄** | `avg` 跨表只能 `SUM(sum)/SUM(cnt)`；缺 `cnt` 就无法二次合并 |
| keyset `(timestamp, span_id)` | keyset `(start_ms, span_id)` | **抄** | 避免深 OFFSET |
| TTL + `ttl_only_drop_parts` | 天分区 DROP PARTITION | **抄** | 已在计划内（P7） |
| 1000/批、5 consumer、5s 超时 | Go 侧可调 `batch/workers/timeout` | **抄参数基线，待压测** | 集群吞吐用 |

---

## 4. 对我们代码的具体动作

### 4.1 已做（P2）

- `spans` 幂等写入 + traces/sessions 派生（`insert.go`）。
- 指标表 Aggregate Key DDL：`metrics_1m/trace_1m/tool_1m/error_1m/edge_1m`
  （`schema/001_core.sql`）。
- **实测**：Doris 4.1.5 的 Aggregate Key 表支持 `DELETE FROM ... WHERE bucket_ms=?`，
  删除后再 `INSERT` 会重新 SUM → rollup 重放可以走「删桶 + 重算」（本轮已验证）。

### 4.2 下一步（P2-3 / P3）

1. **rollup 写入器**：分钟批；对每个 bucket 先 `DELETE` 5 张聚合表，再 `INSERT ... SELECT`；
   最后写 `rollup_minute` 水位。失败重试整桶（幂等）。
2. **查询裁剪**：列表/详情 keyset `(start_ms, span_id)`；详情用
   `ROW_NUMBER() OVER (PARTITION BY span_id ORDER BY ingested_ms DESC)=1` 去重。
3. **索引**：`spans` 上补 `INDEX idx_trace_id(trace_id) USING INVERTED`、
   `idx_name(name) USING INVERTED`（中文 parser 已在 POC 验证），属性搜索再评估 VARIANT 倒排。
4. **并发参数**：`insertChunkRows`（500）→ 压测后再定；新增 `OBS_DORIS_WORKERS`（默认 4）
   与 `OBS_DORIS_BATCH_ROWS`（默认 1000），对齐 SigNoz 的 1000/5 基线。

### 4.3 p95 口径（必须写清）

- SigNoz：`quantile()` / `histogramQuantile()` 近似。
- 我们：窗口法最近秩**精确**（`ROW_NUMBER()`），代价是必须扫明细。
- 建议：≤24h 用精确窗口；>24h 若必须精确则仍扫 spans（分区裁剪），否则用直方图近似并在 UI 标注。
  这条作为 P4 的显式决策，不要默默改成近似。

### 4.4 不抄清单

- 5 表并发 + 6 个写入期 MV；
- 属性 KV 倒排表（`tag_attributes_v2`）；
- 256 字节属性截断、tag 失败静默丢；
- `async_insert`（SigNoz traces 根本没用，别被博客误导）；
- 无唯一键的 append-only（我们已经有更强的幂等模型）。

---

## 5. 待验证（POC 追加）

1. Doris `QUANTILE_STATE` / `APPROX_PERCENTILE` 是否可用于 Aggregate Key（长窗口 p95）。
2. Doris `VARIANT` 子路径的倒排/索引语法与命中率（属性搜索）。
3. Aggregate Key 表 `DELETE` 在 1 亿行/高并发下的延迟（本地只验证了语义）。
4. `INSERT ... SELECT` 每分钟 5 张表的写入延迟与 compaction 压力（生产集群）。
5. 批量/并发参数（1000 rows、4–8 workers、5s timeout）在集群上的 P99。
