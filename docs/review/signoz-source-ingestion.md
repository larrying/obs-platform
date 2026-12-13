# SigNoz Trace 大规模写入路径源码级分析（v0.166.0 collector / v0.154.0 query-service）

> 证据规则：本文所有结论均带 `文件:行号`。源码为只读，未做任何改动。
> 路径前缀约定：
> - `COL` = `/tmp/signoz-src/v0.166.0/github.com/SigNoz/signoz-otel-collector@v0.166.0`
> - `SRV` = `/tmp/signoz-src/v0.154.0/github.com/SigNoz/signoz@v0.154.0`
>
> **重要事实先行**：DDL 不在 `signoz@v0.154.0` 里。在 `SRV` 中 grep `signoz_index_v3` 只命中查询侧常量与 SQL 模板（如 `SRV/pkg/query-service/constants/constants.go:94,96`、`SRV/pkg/telemetryschema/tracestelemetryschema/const.go:511,512`），
> `grep -rn "signoz_index_v3\|signoz_error_index\|MATERIALIZED VIEW\|ReplacingMergeTree" SRV/pkg SRV/deploy` 未命中任何建表语句，`find SRV -name "*.sql"` 为空。
> 真实 DDL 全部在 collector 的 schema migrator（Go 结构体形式生成 SQL）：`COL/cmd/signozschemamigrator/schema_migrator/{squashed_traces_migrations.go,traces_migrations.go}`。

---

## 1. 结论摘要

1. **一批 span 写 5 张表、共 4 条 INSERT，3 个 goroutine 并发**：`signoz_index_v3`（主索引，36 列）、`signoz_error_index_v2`（异常事件）、`tag_attributes_v2`（属性 KV 倒排）、`span_attributes_keys`（属性键元数据）、外加批后单独的 `traces_v3_resource`（资源指纹）（`COL/exporter/clickhousetracesexporter/writer.go:517-569`、`writer.go:571-622`）。
2. **写入方式是 clickhouse-go 原生协议的 `PrepareBatch` + `Append` + `Send`**（一次一批一个 block），**不是** `async_insert`（`writer.go:201,218-265,287,298-319,342,348,486,500,580,608`）。整个 traces 导出器源码树 grep `async_insert|wait_for_async_insert|max_insert_block_size|max_data_size` **零命中**；只有 audit 导出器用 async insert（`COL/exporter/signozclickhouseauditexporter/config.go:65-66`）。
3. **主表 `signoz_index_v3` 是普通 `MergeTree`（不是 ReplacingMergeTree）**，`PARTITION BY toDate(timestamp)`，`ORDER BY (ts_bucket_start, resource_fingerprint, has_error, name, timestamp)`，TTL 1296000s=15 天 + `ttl_only_drop_parts=1`（`COL/cmd/signozschemamigrator/schema_migrator/traces_migrations.go:127-135`）。排序键里**没有 span_id/trace_id**，所以**引擎层面完全没有去重能力**。
4. **复制靠 `Replicated*` ？未找到**：整个 migrator 中 `ReplicatedMergeTree` 只作为类型生成器存在（`COL/cmd/signozschemamigrator/schema_migrator/table.go:93-98` 的 `MergeTree.EngineType()`），traces 迁移里从未使用；集群形态是 **本地表 + `Distributed` 表**（如 `distributed_signoz_index_v3` sharding `cityHash64(trace_id)`，`traces_migrations.go:229-233`）。
5. **表内既有 Map 列也有 JSON 列**：`attributes_string/number/bool`、`resources_string` 是 `Map(LowCardinality(String), ...)`（`traces_migrations.go:32-35`），`attributes`（完整嵌套原文 JSON）、`resource`、`scope`、`attributes_promoted` 是 ClickHouse `JSON` 类型（`traces_migrations.go:1183-1192`、`916-924`、`1065-1080`、`1309-1318`）；另有一批 `attribute_string_*` **DEFAULT 表达式列**（不是 MATERIALIZED）把少量高频属性投影出来（`traces_migrations.go:41-63`）。
6. **主键属性（service.name 等）通过 `resource_fingerprint` 把资源维度折叠成字符串**：指纹 = 层级标识 + 全属性 FNV64 哈希（`COL/utils/fingerprint/fingerprint.go:225-241`、`COL/utils/fingerprint/hash.go:35-58`），资源原文写入 `traces_v3_resource`（labels/fingerprint/seen_at_ts_bucket_start），30 分钟桶 + 1800s TTL 缓存去重（`writer.go:44-46`、`factory.go:261-266`、`writer.go:590-604`）。
7. **批内去重只做在"属性倒排表"里**：`tag_attributes_v2` / `span_attributes_keys` 用三个 map（键、值、spanfield 行）在批内去重（`writer.go:355-360,370-378,381-402,467-471`、`span_fields.go:24-33`）；**主索引表的 span 行本身没有批内去重**。
8. **重试会放大重复**：重试完全交给 `exporterhelper`（`factory.go:289-297`），重试重发整批；index 写成功而 error 表失败时整批重试，会在 MergeTree 里留下重复 span 行（`writer.go:521-539,562-566`）；反之 tag 表失败被有意吞掉（`writer.go:544-550`），属于**静默丢属性**而非重复。
9. **写入侧无 upsert / 无 insert_deduplication_token / 不依赖 ORDER BY 去重**（全树 grep 未找到 token 设置；`PrepareBatch` 只带 `driver.WithReleaseConnection()`，`writer.go:201`）。
10. **唯一显式调优的连接参数只有 `type_json_skip_duplicated_paths=1` 与 `MaxIdleConns = num_consumers+1`**（`factory.go:307,310-317`）；压缩、`max_insert_block_size`、part 大小、async busy timeout 均**未找到**（`factory.go:300-325` 未设置 `options.Compression`，DSN 样例中也没有 `compress=`，`COL/conf/default.yaml:55`）。

---

## 2. 写入链路时序

### 2.1 端到端时序（collector 侧）

```
OTLP/Jaeger receiver
   ↓
batch processor（send_batch_size=1000, timeout=10s；COL/conf/default.yaml:24-26）
   ↓
exporterhelper 队列（sending_queue queue_size=100, num_consumers=5；COL/conf/default.yaml:61-64）
   ↓  失败重试（5s→30s，max_elapsed_time=300s；COL/conf/default.yaml:56-60）
clickhouseTracesExporter.pushTraceData → pushTraceDataV3      COL/exporter/clickhousetracesexporter/clickhouse_exporter.go:157-159
   ↓
pushTraceDataV3                                                clickhouse_exporter_v3.go:419-501
   ├─ 遍历 ResourceSpans/ScopeSpans/Spans
   ├─ 每 span 计算 30min 桶 lBucketStart = tsBucket(start, 1800)   clickhouse_exporter_v3.go:415-417,461
   ├─ 资源 JSON 序列化 → 查 resourcesSeen 映射，缺则 fingerprint.CalculateFingerprint   :442-450,465-469
   ├─ newStructuredSpanV3(...) 构造 SpanV3                        :471
   └─ 累计 usage metrics（count/size）
   ↓
WriteBatchOfSpansV3（3 goroutine 并发）                        writer.go:517-569
   ├─ writeIndexBatchV3   → INSERT distributed_signoz_index_v3（36 列）   writer.go:192-276
   ├─ writeErrorBatchV3   → INSERT distributed_signoz_error_index_v2（11 列） writer.go:278-330
   └─ writeTagBatchV3     → INSERT distributed_span_attributes_keys（4 列）
                            + INSERT distributed_tag_attributes_v2（6 列）  writer.go:332-514
   ↓
WriteResourcesV3 → INSERT distributed_traces_v3_resource（3 列） writer.go:571-622
```

要点：

- 表名常量集中在 `clickhouse_exporter.go:30-39`：`defaultIndexTableV3="distributed_signoz_index_v3"`、`defaultErrorTable="distributed_signoz_error_index_v2"`、`defaultAttributeTableV2="distributed_tag_attributes_v2"`、`defaultAttributeKeyTable="distributed_span_attributes_keys"`、`defaultResourceTableV3="distributed_traces_v3_resource"`。**写的是 Distributed 表，不是本地表**。
- 一批 = 一个 `ptrace.Traces`（batch processor 产出的 1000 spans 或 10s 触发），**整批一次性 `Append` 完再 `Send`**，没有按字节/行数二次切块（`writer.go:218-265`）。
- 并发度 = 3（index / error / tag），每个 goroutine 各 `PrepareBatch` 一条连接（`writer.go:521-551`）。连接池按 `num_consumers+1` 上调以避免 `acquire conn timeout`（`factory.go:308-317`）。
- 错误传播：index 与 error 的错误进 `chErr`（cap=2），tag 的错误**被注释掉不返回**（`writer.go:546-549`），注释原文 "Not returning the error as we don't to block the exporter"。
- 写入延迟直方图 `exporter_db_write_latency`（ms，桶 250…30000）按表打点（`COL/exporter/clickhousetracesexporter/options.go:136-145`，打点调用 `writer.go:267-274,321-328,487-494,501-508,613-620`）。

### 2.2 Span → 列 的映射（主索引表 36 列）

INSERT 列顺序硬编码在 `COL/exporter/clickhousetracesexporter/clickhouse_exporter.go:40-114`，`Append` 参数一一对应 `writer.go:218-257`：

| # | 列 | 来源 | 证据 |
|---|---|---|---|
| 1 | `ts_bucket_start` | 30 分钟对齐的秒级桶 | `clickhouse_exporter_v3.go:415-417,461` |
| 2 | `resource_fingerprint` | 资源指纹字符串 | `fingerprint/fingerprint.go:225-241` |
| 3 | `timestamp` | `StartTimeUnixNano` | `writer.go:221` |
| 4-8 | `trace_id/span_id/trace_state/parent_span_id/flags` | OTel 原始 | `clickhouse_exporter_v3.go:365-369` |
| 9-15 | `name/kind/kind_string/duration_nano/status_code/status_message/status_code_string` | OTel | `:371-380` |
| 16-18 | `attributes_string/attributes_number/attributes_bool` | 打平后的 Map | `:382-385` |
| 19 | `attributes` | **完整嵌套原文 JSON 字符串** | `:352-355,386` |
| 20 | `attributes_promoted` | 仅提升路径的子集 JSON | `:387` + `COL/utils/promoted.go:9-22` |
| 21-22 | `resources_string`（写两次：Map 列 + `resource` JSON 列） | 资源打平 Map / JSON | `writer.go:239-240` |
| 23 | `scope` | instrumentation scope JSON | `writer.go:213-216,241` |
| 24-25 | `events`（JSON 字符串数组）/ `links` | 事件与引用 | `:242-243` |
| 26-35 | 复合属性列（response_status_code…is_remote） | 从属性里抽出的语义列 | `:246-255`，抽取逻辑 `clickhouse_exporter_v3.go:90-139` |
| 36 | `inserted_at` | `time.Now()`（客户端时间，非 DB 时间） | `writer.go:256` |

注意：`has_error`（第 34 位）在 `StatusCode==ERROR` 时置 true（`clickhouse_exporter_v3.go:404-406`）；`scope` 同时还会以 `tag_type='scope'` 行写进属性表（`clickhouse_exporter_v3.go:345`、`schema-signoz.go:241-259`）。

### 2.3 事件 → 错误表

`populateEventsV3` 对每个 span event：`IsExceptionEvent` 判定为异常事件时生成 `ErrorID`（随机 uuid 去横线）与 `ErrorGroupID`（`md5(service + exception.type + exception.message)`，低基数模式只 md5 `service + exception.type`）（`clickhouse_exporter_v3.go:141-171`，低基数开关 `config.go:45`）。
写入时逐个 `ErrorEvents` append（`writer.go:293-315`），11 列：`timestamp, errorID, groupID, traceID, spanID, serviceName, exceptionType, exceptionMessage, exceptionStacktrace, exceptionEscaped, resourceTagsMap`（DDL `squashed_traces_migrations.go:349-361`）。

---

## 3. 表结构与引擎

### 3.1 `signoz_index_v3` / `distributed_signoz_index_v3`（主索引）

DDL：`COL/cmd/signozschemamigrator/schema_migrator/traces_migrations.go:12-136`（本地表）、`:137-234`（Distributed）。

- 引擎：**`MergeTree`**（`:127`），**不是 ReplacingMergeTree、不是 Aggregating**。
- `PARTITION BY toDate(timestamp)`（`:128`）
- `ORDER BY (ts_bucket_start, resource_fingerprint, has_error, name, timestamp)`（`:129`）
- `TTL toDateTime(timestamp) + toIntervalSecond(1296000)`（15 天，`:130`），`ttl_only_drop_parts=1`（`:133`），`index_granularity=8192`（`:132`）
- Distributed 表：`ShardingKey: cityHash64(trace_id)`（`:229-233`）→ 同一 trace 的 span 落同一分片，利于按 trace 查询。
- 列数：CREATE 里 61 项，其中 26 项是 `ALIAS`（`:69-102`），37 项 DEFAULT 表达式列（`:53-63` 等），实际物理写入 36 列（`clickhouse_exporter.go:40-114`）+ 后续迁移新增的 `attributes`/`attributes_promoted`/`resource`/`scope`/`inserted_at`/`created_at`。
- 跳数索引 21 个（`:104-126`）：`tokenbf_v1` 打 trace_id/span_id、`ngrambf_v1` 打 `name`、`minmax` 打 duration/timestamp、`bloom_filter` 打 http_*/route、`set(0)/(3)/(5)` 打状态码与 kind、以及 `mapKeys()/mapValues()` 上的 tokenbf/ngrambf/bloom。JSON 列另有路径索引（`traces_migrations.go:1220-1229`、`1346-1355`）。
- 副本表：**未找到**（无 Replicated 引擎，无 `ON CLUSTER` 副本配置出现在 traces 迁移定义中；`ON CLUSTER` 由 migrator 的 `.OnCluster()` 在运行时注入，见 `table_operations.go:336-339`）。

### 3.2 `signoz_error_index_v2` / `distributed_signoz_error_index_v2`

DDL：`squashed_traces_migrations.go:343-376`（本地）、`:385-409`（Distributed）。

- 引擎 `MergeTree`，`PARTITION BY toDate(timestamp)`，`ORDER BY (timestamp, groupID)`，TTL 1296000s，`ttl_only_drop_parts=1`（`:367-375`）。
- 11 列，`resourceTagsMap` 是 `Map(LowCardinality(String), String)`（`:360`）。
- 分片键 `cityHash64(groupID)`（`:407`）→ 同一错误分组聚集，便于按组聚合。

### 3.3 `tag_attributes_v2` / `distributed_tag_attributes_v2`（属性 KV 倒排）

DDL：`traces_migrations.go:546-573` / `:574-590`。

- 引擎：**`ReplacingMergeTree`**（`:561`），这是 trace 侧**唯一**用 Replacing 的表。
- `PARTITION BY toDate(unix_milli/1000)`，`ORDER BY (tag_key, tag_type, tag_data_type, string_value, number_value)`，TTL 1296000s，`allow_nullable_key=1`（`:562-571`）。
- 6 列：`unix_milli, tag_key, tag_type, tag_data_type, string_value, number_value(Nullable(Float64))`（`:549-556`）。
- 分片键 `cityHash64(rand())`（`:588`）→ 随机打散，纯写多表。
- 用途（推断依据查询）：属性 key/value 自动补全、属性基数统计（writer 自己就查它，见 3.5）。

### 3.4 `span_attributes_keys` / `distributed_span_attributes_keys`（属性键元数据）

DDL：`squashed_traces_migrations.go:926-943` / `:952-969`，14 天后加 `timestamp` 列与 15 天 TTL（`traces_migrations.go:1027-1060`）。

- 引擎 `ReplacingMergeTree`，`ORDER BY (tagKey, tagType, dataType, isColumn)`（`squashed_traces_migrations.go:938-941`）。
- 4 列：`tagKey LowCardinality(String)`、`tagType Enum8('tag'=1,'resource'=2)`（后扩到含 `scope`/`spanfield`，`traces_migrations.go:1116-1126`）、`dataType Enum8('string','bool','float64')`、`isColumn Bool`（`:933-936`）。

### 3.5 `traces_v3_resource` / `distributed_traces_v3_resource`（资源指纹字典）

DDL：`traces_migrations.go:235-258` / `:259-272`。

- 引擎 `ReplacingMergeTree`，`PARTITION BY toDate(seen_at_ts_bucket_start)`，`ORDER BY (labels, fingerprint, seen_at_ts_bucket_start)`，TTL `1296000 + 1800` 秒（`:247-257`）。
- 3 列：`labels String`（资源 JSON 原文）、`fingerprint String`、`seen_at_ts_bucket_start Int64`（`:239-241`）。
- 分片键 `cityHash64(labels, fingerprint)`（`:270`）。
- 另有 `trace_summary`（AggregatingMergeTree，`ORDER BY trace_id`，`:297-307`）与 6 个写入期物化视图（见 3.6）。

### 3.6 写入期物化视图（写放大来源）

每向 `signoz_index_v3` 插入一个 block，以下 MV 同步触发：

| MV | 目标表 | 证据 |
|---|---|---|
| `trace_summary_mv` | `trace_summary`（min/max/count 聚合） | `traces_migrations.go:339-350` |
| `root_operations` | `top_level_operations` | `squashed_traces_migrations.go:817-818` |
| `sub_root_operations` | `top_level_operations` | `squashed_traces_migrations.go:842-843` |
| `dependency_graph_minutes_db_calls_mv_v2` | `dependency_graph_minutes` | `traces_migrations.go:444-466` |
| `dependency_graph_minutes_messaging_calls_mv_v2` | 同上 | `traces_migrations.go:467-489` |
| `dependency_graph_minutes_service_calls_mv_v2` | 同上（**自连接** index 表） | `traces_migrations.go:490-512` |

其中 `sub_root_operations` 与 `dependency_graph_minutes_service_calls_mv_v2` 都对 `signoz_index_v3` 做**自关联**（`:366-367`、`:503-504`），每次插入的写放大不可忽略。

---

## 4. 批量 / 异步 / 重试参数表

| 参数 | 值 | 证据 | 备注 |
|---|---|---|---|
| batch processor `send_batch_size` | 1000 | `COL/conf/default.yaml:25` | 也见 `COL/config/default-config.yaml:25`（同一份默认配置的副本） |
| batch processor `timeout` | 10s | `COL/conf/default.yaml:26` | `send_batch_max_size` **未找到**（未设置） |
| exporter 队列 `sending_queue.enabled` | true | `COL/conf/default.yaml:62` | `factory.go:216` 默认 `NewDefaultQueueConfig()`；`factory.go:296` 挂载 |
| 队列 `queue_size` | 100 | `COL/conf/default.yaml:63` | 校验必须 >0（`config.go:57-60`） |
| 队列 `num_consumers` | 5 | `COL/conf/default.yaml:64` | 决定连接池 `MaxIdleConns=num_consumers+1`（`factory.go:310-317`） |
| 重试 `initial_interval` | 5s | `COL/conf/default.yaml:58` | `factory.go:217` 默认 `NewDefaultBackOffConfig()`；`:297` 挂载 |
| 重试 `max_interval` | 30s | `COL/conf/default.yaml:59` | |
| 重试 `max_elapsed_time` | 300s | `COL/conf/default.yaml:60` | 超时即丢批 |
| 重试 `randomization_factor` / `multiplier` | 0.7 / 1.3（示例值） | `COL/exporter/clickhousetracesexporter/testdata/config.yaml:21-22`（retry 块 `:16-22`） | 仅 testdata 显式给值 |
| exporter `timeout` | 5s（testdata） | `testdata/config.yaml:15` | 默认来自 `NewDefaultTimeoutConfig()`（`factory.go:215`），**具体默认数值的依赖源码不在提供的只读树内 → 未找到** |
| `async_insert` / `wait_for_async_insert` | **未使用** | 全树 grep 零命中（traces 侧） | 仅 audit 导出器默认开启（`signozclickhouseauditexporter/config.go:65-66`） |
| `max_insert_block_size` | **未找到** | `factory.go:300-325` 只设 `type_json_skip_duplicated_paths` 与连接数 | 走服务端默认 |
| `max_data_size` / part 大小 / `max_bytes_before_external_group_by` | **未找到** | 同上 | |
| async insert busy timeout / `async_insert_busy_timeout_ms` | **未找到** | 同上 | |
| 传输压缩 | **未找到** | `factory.go:300-325` 未设 `options.Compression`；DSN 样例无 `compress=`（`conf/default.yaml:55`） | 依赖 clickhouse-go 默认（不压缩） |
| `type_json_skip_duplicated_paths` | 1 | `factory.go:307` | 避免同一路径既是标量又是对象时整批失败 |
| 连接池 | `MaxIdleConns=num_consumers+1`，`MaxOpenConns=+5` | `factory.go:310-317` | |
| 属性 key 缓存 | TTL 240min / cap 50000 | `factory.go:250-255` | 避免重复写 `span_attributes_keys`（`writer.go:386,396`） |
| 资源指纹缓存 | TTL 1800s / cap 100000 | `factory.go:258-266` | 与 30min 桶对齐（`writer.go:44-46`） |
| 高基数 key 黑名单刷新 | 每 10min | `factory.go:218-221` | 查询近 6h（`writer.go:120`），`max_threads=2`（`writer.go:123`） |
| 高基数阈值 | `max_distinct_values=25000` | `factory.go:220`、`writer.go:122` | 超过则不写 `tag_attributes_v2`（`writer.go:412,424,436`） |
| 属性值长度上限 | 256 字节 | `COL/internal/common/attribute_limits.go:5` | 超长直接丢弃（`writer.go:405-408`） |
| promoted paths 同步 | 每 5min | `config.go:28-30`、`factory.go:222` | 查询 `signoz_metadata.distributed_column_evolution_metadata`（`writer.go:154-174`、`COL/constants/constants.go:14,21`） |
| 时间桶 | 1800s | `writer.go:44-46`、`clickhouse_exporter_v3.go:415-417` | |

**结论**：SigNoz trace 写入是**同步批量 block 写**（每批一个 INSERT block，等待服务端返回），吞吐靠「batch 1000 + 5 consumers + 3 表并发 + Distributed 分片」而不是 ClickHouse 的 `async_insert`。这与 logs/audit 导出器策略不同。

---

## 5. 属性建模

### 5.1 四层存储（同一份属性被写多份）

| 层 | 落地 | 目的 | 证据 |
|---|---|---|---|
| ① 扁平 Map | `attributes_string` / `attributes_number` / `attributes_bool`（`Map(LowCardinality(String), T)`） | 高频过滤/聚合，`mapKeys/mapValues` 上有 skip index；`value.Str()` 直接取，查询便宜 | `traces_migrations.go:32-34`、`writer.go:413-446`、`clickhouse_exporter_v3.go:198-257` |
| ② 完整 JSON | `attributes`（`JSON`，`MaxDynamicPaths=0`）+ `resource`（`MaxDynamicPaths=100`）+ `scope`（结构化 JSON） | 保真原样嵌套结构，供新查询引擎做 JSON 路径裁剪，避免为每个新路径 ALTER TABLE | `traces_migrations.go:1183-1192`、`916-924`、`1065-1080` |
| ③ 投影 DEFAULT 列 | `attribute_string_http$$route`、`attribute_string_db$$namespace`、`resource_string_service$$name` 等 9+ 个 | 让最常见维度变成真实列，可 `LowCardinality` + bloom index，避免每次 `map[...]` 取值 | `traces_migrations.go:41-63`、`:1368-1380`（gen_ai.request.model） |
| ④ 提升路径 JSON | `attributes_promoted`（`JSON`）+ `attributes_promoted_paths_tokenbf` 索引 | 用户按需"提升"的属性只存一份子集，带路径级 tokenbf，查询命中即裁剪 | `traces_migrations.go:1309-1328`、`1346-1355`、`writer.go:154-174`、`COL/utils/promoted.go:9-22` |

**注意 ③ 是 `Default:` 而非 `MATERIALIZED`**（`traces_migrations.go:53-63` 全部是 `Default: "resources_string['service.name']"` 形式）。`MATERIALIZED` 属性在 `column.go:17,374,393-395` 有实现，但 traces 迁移**未使用**。差别在于：DEFAULT 列不改变"写入列清单"，写入侧不必列它（INSERT 只给 36 列），读时由表达式补齐；代价是每次读都要算表达式，且无法在 CSV/JSONEachRow 插入时省略以外的行为差异。

### 5.2 属性键 / KV 倒排

- 每个出现过的新 (key, tagType, dataType, isColumn) 组合写一行 `span_attributes_keys`，用进程内 TTLCache 拦住重复（`writer.go:381-402`）。`isColumn` 表示该属性是否已物化成列 —— 查询侧据此决定走真实列还是 Map（`SRV/pkg/query-service/app/traces/v4/enrich.go:12-26,114`）。
- 每条 span 的每个属性还会写一行 `tag_attributes_v2`（`writer.go:410-447`），`unix_milli` 被**对齐到小时**：`(start/1e6)/3600000*3600000`（`writer.go:365`），所以这张表是"按小时的属性值字典"，ReplacingMergeTree 靠 `ORDER BY` 去重（`traces_migrations.go:564`）。
- span 的顶层列也当属性写一份：`tag_type='spanfield'`，key 为列名（name/kind/status_code/http_method/…/has_error），由 `span_fields.go:39-56` 生成，`calculated=true` 的行受长度上限与高基数黑名单约束（`span_fields.go:16-19,67-81`、`writer.go:455-465`）。

### 5.3 高基数保护

`doFetchShouldSkipKeys` 定期统计近 6 小时 `tag_attributes_v2` 中每个 (tag_key, tag_type, tag_data_type) 的 `countDistinct(string_value)` / `countDistinct(number_value)`，超过 25000 的进入 `shouldSkipKeys`，之后**该 key 不再写 KV 倒排**（`writer.go:116-141`、`412-446`），只保留在主表属性里。
这是 SigNoz 控制"属性倒排表爆炸"的核心手段 —— 牺牲部分属性的可枚举性，换取写入与存储可控。

### 5.4 资源属性编码

- 资源打平成 `map[string]string` 写 `resources_string`（`clickhouse_exporter_v3.go:309-339`），嵌套 map 用 `flatten.FlattenJSON`（`:312`）。
- 同时算 `resource_fingerprint`：沿 `ResourceHierarchy()`（cloud.provider → cloud.account.id → gcp.project → region → platform → k8s.cluster → namespace → service.name …，`COL/utils/fingerprint/fingerprint.go:70-…`）取每层的第一个命中标签拼 `label=value;`，最后追加 `hash=<FNV64a(sorted labels)>`（`fingerprint.go:225-241`、`hash.go:35-58`）。指纹是**字符串原文**存进主表第 2 列，参与排序键。
- 指纹 → 资源原文的字典表 `traces_v3_resource` 由 `WriteResourcesV3` 按 30 分钟桶写入，靠 `rfCache`（1800s TTL）批间去重（`writer.go:590-604`、`factory.go:258-266`）。
- 因此**同一服务的所有 span 的排序键前缀完全相同**（`ts_bucket_start, resource_fingerprint`），压缩率与主键裁剪都受益；这也是把 `has_error, name, timestamp` 排在后面的原因（`:129`）。

### 5.5 批内去重（`span_fields.go` 的 dedupeKey）

- `spanFieldDedupeKey` 是 struct（`key, dataType, stringValue, numberValue`），注释明确写"struct so that map lookups do not allocate"（`span_fields.go:22-29`），由 `dedupeKey()` 生成（`:31-33`）。
- 用途：`tag_attributes_v2` 是"属性值字典"，同一批里同 (key, type, value) 只需一行。`writer.go:360,467-471` 用 `map[spanFieldDedupeKey]struct{}` 拦重复。
- 属性侧另有两个字符串拼接 map：值级 `mapOfSpanAttributeValues`（`writer.go:358,370-378`）、键级 `mapOfSpanAttributeKeys`（`:355,381-402`）。
- 先做限额判断再入 map，避免"永远不写的行撑大去重表"（`span_fields.go` 注释 + `writer.go:457-465`）。
- **这些去重只作用于属性表，不作用于 `signoz_index_v3`**：主表的 span 行逐条 append，同批重复 span 不去重（`writer.go:207-261`）。

---

## 6. 与我们 Doris 后端的逐项映射

我们的目标 schema：`spans` Unique(MoW) `(tenant, trace_id, span_id)`，天分区，`attrs` VARIANT，NGRAM/倒排索引（`docs/review/storage-doris-vs-clickhouse.md:114,383-396`；`docs/review/doris-migration-plan.md:114,136`）。

| # | SigNoz 做法 | 证据 | Doris 对应 | 判断 |
|---|---|---|---|---|
| 1 | 主索引表 `MergeTree` + `ORDER BY` 无唯一键，重复靠上游不重试 | `traces_migrations.go:127-129` | `spans` 是 **Unique Key(MoW) `(tenant,trace_id,span_id)`** | **不可借鉴，我们更强**：我们天然幂等（INV-1，`doris-migration-plan.md:136`）；SigNoz 是"重试即重复" |
| 2 | 一次写 5 张表（index/error/attrKV/attrKey/resource），3 goroutine | `writer.go:517-569,571-622` | 我们单写 `spans`，rollup 由读侧/微批派生 | **不可借鉴**：多表并发写入带来跨表不一致（tag 失败被吞）与 6 个 MV 写放大 |
| 3 | 资源维度折叠成 `resource_fingerprint` 参与排序键 | `fingerprint.go:225-241`、`traces_migrations.go:129` | 我们有独立 `service/agent/app/namespace` 列 + `env` | **部分可借鉴**：不建议引入指纹（Doris 前缀索引靠 Key 列，`service` 已是列）；但"把高基数字符串折叠成哈希以利于前缀压缩"的思路可用于 `attrs` 之外的超宽标签 |
| 4 | `attributes` 用 CH `JSON` 类型 + 路径 tokenbf | `traces_migrations.go:1183-1192,1220-1229` | `attrs` VARIANT + NGRAM/倒排 | **可借鉴的是"双写"**：SigNoz 同时写扁平 Map 与完整 JSON。我们目前只有 VARIANT，**建议对 5-8 个高频维度额外建真实列**（等价于我们的 `attribute_string_*` 投影列），避免 VARIANT 每次解引用 |
| 5 | 高频维度投影为 `DEFAULT` 表达式列（不是 MATERIALIZED） | `traces_migrations.go:41-63`、`column.go:17,393-395` | Doris 无 DEFAULT 表达式列，需在**应用侧写入**（我们的 ETL 层） | **需改造**：投影列必须由写入方算好，或建同步物化视图（Doris 支持但写入放大） |
| 6 | 用户可"提升"属性到 `attributes_promoted` JSON + 路径索引 | `writer.go:154-174`、`traces_migrations.go:1306-1355`、`SRV/pkg/types/promotetypes/materialized.go:8-49` | 我们的"动态列/提升"未有实现；Doris 侧对应"加列 + 倒排索引"或"schema change" | **需改造，优先级低**：Doris 加列是轻量 schema change，可先做"手动加列 + 倒排"，不必做 JSON 子集列 |
| 7 | 属性 KV 倒排表 `tag_attributes_v2`（ReplacingMergeTree，按小时） | `traces_migrations.go:546-573`、`writer.go:365,410-447` | 我们没有独立属性字典表；属性枚举来自 `spans.attrs` 扫描 | **不可借鉴**：这是 CH 缺少"列级元数据"的补偿手段，写放大一倍；Doris 侧应做**离线/异步属性字典**（定时 `SELECT DISTINCT` 或读 `information_schema`），而非写入时双写 |
| 8 | 属性键元数据 `span_attributes_keys`（含 `isColumn`） | `squashed_traces_migrations.go:926-943`、查询侧 `enrich.go:12-26,114` | 我们可以用一张轻量 `field_keys`（Doris 有 `field_keys` 类似物？未实现） | **可借鉴**：`isColumn` 这个标记很实用——查询编译器据此决定走列还是 VARIANT 路径。建议在元数据表里存 `(key, type, is_column, last_seen)` |
| 9 | 高基数 key 黑名单（10min 刷新，阈值 25000） | `writer.go:116-141`、`factory.go:218-221` | 无 | **可借鉴（改造后）**：我们可做"属性基数看门狗"，超阈值的 key 不建倒排索引、不进字典表，只存 VARIANT |
| 10 | 30 分钟桶 `ts_bucket_start` + `resource_fingerprint` 作为排序前缀 | `clickhouse_exporter_v3.go:415-417`、`traces_migrations.go:129` | 我们天分区 + `start_ms` | **不可借鉴**：把时间桶塞进排序键是为"相同资源+相同时间窗"的块裁剪服务，代价是查询必须带桶条件；Doris 前缀索引 + 分区裁剪更直观 |
| 11 | 同步批量写入（无 async_insert），batch 1000 / 5 consumers / 3 并发 / 5s timeout | `conf/default.yaml:24-26,61-64`、`writer.go:521-551` | 我们是 Go 应用直写/流式写，需要自己控批 | **可借鉴（参数）**：1000 spans/批 + 5 并发 + 5s 超时是保守可用值；Doris 侧建议再压大（Stream Load 建议 ≥ 10MB/批），因为 Doris 每次导入的版本开销比 CH block 更高 |
| 12 | 重试重发整批，靠 MergeTree 容忍重复 | `factory.go:289-297`、`writer.go:562-566` | 我们 Unique Key(MoW) 天然去重 | **我们更强**：但要注意 MoW 的删除标记/版本列开销，以及"同 key 不同批"的乱序覆盖（后到覆盖先到）——需保证 span 内容幂等 |
| 13 | TTL 15 天 + `ttl_only_drop_parts=1` | `traces_migrations.go:130-133` | 天分区 + 动态分区 DROP | **可借鉴**：`ttl_only_drop_parts` 等价于我们"整分区 DROP"的策略，一致 |
| 14 | 6 个写入期 MV（其中 2 个自连接） | `traces_migrations.go:339-512`、`squashed_traces_migrations.go:817-843` | 我们"无一张表需要异步物化视图"（`doris-migration-plan.md:128`），rollup 由微批任务算 | **不可借鉴**：我们的设计已刻意避开写入期 MV，这是我们的优势，别倒退 |
| 15 | Distributed 表 + `cityHash64(trace_id)` 分片 | `traces_migrations.go:229-233` | `DISTRIBUTED BY HASH(trace_id) BUCKETS 32` | **完全对应**，可借鉴（我们已经是 trace_id 哈希） |

---

## 7. 风险与待验证项

### 7.1 SigNoz 侧的真实风险（供对照）

1. **重试 = 重复**：主表无唯一键（`traces_migrations.go:127-129`），且 index 成功 / error 失败会让整批重试（`writer.go:562-566`）→ 同一 span 在 `signoz_index_v3` 出现多行，`count()` 类查询偏大。SigNoz 用 `countDistinct(span_id)` 之类的规避手段需在查询侧验证（本次未读查询侧全部实现，标记为**待验证**）。
2. **属性静默丢失**：tag 表错误不返回（`writer.go:544-550`），属性缺失但 trace 正常，难以观测。
3. **写放大 5 表 + 6 MV**：一次 span 插入触发 5 次 INSERT + 6 个 MV（含 2 个自连接），大流量下 merge 压力主要来自这里。
4. **属性长度 256 硬截断**（`internal/common/attribute_limits.go:5`、`writer.go:405-408`）→ 长 URL / SQL 语句直接丢，不报错。
5. **高基数黑名单会"抖动"**：10 分钟刷新窗口 + 6 小时统计（`factory.go:219`、`writer.go:120`），阈值附近属性的 KV 倒排时有时无，导致属性值枚举结果不稳定（**待验证**：查询侧如何处理缺失）。

### 7.2 迁移到 Doris 时需验证的点

1. **VARIANT vs 双写 Map**：需要 benchmark `attrs['a']['b']` 与真实列的查询差（`docs/review/doris-poc-results.md` 已有 P0 结论，但未覆盖"宽表 36+ 列 + VARIANT 同时存在"的场景）。
2. **投影列落地方案**：Doris 无 DEFAULT 表达式列（对照 `traces_migrations.go:53-63`），必须写入侧算或同步 MV；同步 MV 在 MoW 表上的写放大未验证。
3. **属性键元数据表**：需要新设计一张 `field_keys(key, type, is_column, last_seen)`（借鉴 `squashed_traces_migrations.go:926-943` + `SRV/pkg/types/telemetrytypes/field.go`），并明确刷新时机（建议异步，而非 SigNoz 的写入时双写）。
4. **批大小/并发参数**：SigNoz 的 1000/5/5s 来自 OTel batch processor 语义（`conf/default.yaml:24-26,61-64`），直接套到 Doris Stream Load 大概率偏小；需压测确定（**未验证**）。
5. **乱序覆盖语义**：我们 Unique Key(MoW) 后到覆盖先到；若上游重放旧 span（timestamp 更早但写入更晚），会覆盖新数据。SigNoz 因为是纯 append 反而"两条都留"。需确认我们的 span 内容是否严格幂等（**待验证**）。
6. **未找到项需向官方确认**：`insert_deduplication_token`、`async_insert`、part 大小/`max_insert_block_size` 在 SigNoz traces 路径中确实不存在（全树 grep 零命中），因此**不能**把"async insert"当成 SigNoz 的吞吐秘诀引用到设计文档里。

---

## 附录：本次检索命令与命中情况（可复核）

| 检索 | 结果 |
|---|---|
| `grep -rln "signoz_error_index" /tmp/signoz-src` | 命中 collector `clickhouse_exporter.go`、`squashed_traces_migrations.go`、`clickhouse_exporter_v3_test.go` |
| `grep -rn "CREATE TABLE" SRV/pkg SRV/deploy SRV/conf` | 只命中 `sqlschema/sqlitesqlschema/ddl.go`（SQLite 侧）与测试，**无 trace DDL** |
| `grep -rn "async_insert\|wait_for_async_insert\|max_insert_block_size\|max_data_size\|min_insert_block_size" COL --include=*.go --include=*.yaml` | 5 处全部在 `signozclickhouseauditexporter`，traces 侧 0 |
| `grep -rn "async_insert\|max_insert_block_size" SRV/pkg SRV/deploy SRV/conf` | 0 命中 |
| `grep -rn "ReplicatedMergeTree" COL/cmd/signozschemamigrator` | 仅 `table.go:93-98`（`MergeTree.EngineType()` 的类型生成器），traces 迁移未使用 |
| `grep -n "Engine:" COL/.../traces_migrations.go` | 1000:127 MergeTree(index) / 229 Distributed / 247 ReplacingMergeTree(resource) / 267 Distributed / 297 AggregatingMergeTree(trace_summary) / 333 Distributed / 561 ReplacingMergeTree(tag_attributes_v2) / 585 Distributed |
