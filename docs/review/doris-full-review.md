> 评审对象：`server/internal/store/doris/*.go`、`schema/001_core.sql`、`server/internal/store/sqlite/rollup.go`（参考实现）、`server/cmd/obs/main.go`（rollup worker）。
> 对照源码（只读）：
> - `COL` = `/tmp/signoz-src/v0.166.0/github.com/SigNoz/signoz-otel-collector@v0.166.0`
> - `SRV` = `/tmp/signoz-src/v0.154.0/github.com/SigNoz/signoz@v0.154.0`
> 既有分析可引用：`docs/review/signoz-source-ingestion.md`、`docs/review/signoz-source-metrics.md`。
> 证据规则：所有结论带 `文件:行号`；源码树内找不到依据的明确写「未找到」。

# Doris 后端整体技术方案深度 Review（三车道并行）

> 车道 1：Doris 官方推荐对照 + 逐文件代码质量
> 车道 2：SigNoz 源码级对照与吞吐/正确性审计
> 车道 3：Schema/SQL 审查与修复清单
> 三份内容独立完成、相互未读；P0/P1 汇总见文末「修复优先级总表」。

---

# 车道 1：Doris 4.1 官方推荐对照 + 逐文件代码质量


> 范围：`server/internal/store/doris/`（schema/001_core.sql、db.go、connector.go、insert.go、rollup.go、read_traces.go、where.go、stubs.go、db_test.go）
> 方法：只读代码；对照仓库内既有核对记录（`docs/review/doris-migration-plan.md` §2.5 官方 3.x 文档页内原文转抄、`docs/review/doris-poc-results.md` 4.1.5 实测、`docs/review/signoz-source-ingestion.md`、`docs/review/signoz-source-metrics.md`）。
> **证据等级声明**：本车道任务约束禁止浏览器，且工具集无网络抓取能力；`/tmp/doris41.html`、`/tmp/doris-mv.txt` 为此前抓取缓存，其中 MV 页捕获为 404 空壳（“页面不存在”），无可引用正文。因此本文官方依据分两类：① **已核对页内原文**（转抄自 `doris-migration-plan.md` §2.5，当时已对 3.x 在线文档核对）与 **A 级实测**（POC 4.1.5 报错原文，`doris-poc-results.md`）；② 仅给官方文档 URL 供人工点开复核的条目，标注「URL 待人工复核」。全部判断不以“印象”作为证据。


## 1. 总体结论

1. **架构决策与官方推荐总体一致**：明细用 Unique Key MoW、分钟聚合用 Aggregate Key、放弃 MV 做实时 rollup——后者有官方“不推荐场景”原文背书（见 §2 第 6 行），且 POC 实测支撑（MoW 幂等、DELETE by key、Aggregate SUM 合并全 PASS）。
2. **但生产规模下当前 schema 不可用**：全库 0 张表有分区、`spans` 仅 8 个桶、除前缀索引外无任何二级索引。按选型文档的目标量级（百亿/天 ≈ 115k spans/s、明细 0.7–1TB/天落盘），每分钟 rollup 的 5 条 `INSERT…SELECT`（按 `start_ms` 过滤）与列表页的 `COUNT(*)` 都会退化为**全表扫**，且无 TTL 手段（`Prune` 还是 stub）。这是车道 1 最重要的 P1 组。
3. **两个 P0 级正确性/安全问题**：① `fillTracePreviews` 查询不带 `tenant`，可构造跨租户读取 preview；② trace 过滤白名单含 `kind` 但 `traces` 表没有该列，用户查询 `kind:llm OR …` 会触发 1105 运行时错误。
4. **与 SQLite 后端的行为漂移**（大小写、`namespace:"-"` 哨兵、`app` 空值回退、Limit 钳制）会使同一查询在两个后端返回不同结果，应在 P2 批次统一。
5. 骨架定位下的 stub 面是已知项（60+ 方法未实现），但 `VerifyRollup` 恒 0、`RefreshRecent` 吞错会造成**假健康**，需要显式处置。

**Merge verdict：OK with notes**（当前为 P1 骨架、未切流）。P0 两条应在合并下一批实现前修复；分区/分桶/索引组必须在生产量级联调（P2 阶段）前完成，否则不可上线。

---

## 2. 官方推荐对照矩阵

说明：✔=符合；△=部分符合/待验证；✘=不符合。官方 URL 统一给 4.1 路径 + 3.x 路径；带 ※ 的条目仅有仓库转抄原文或实测证据，URL 请人工点开复核。

| # | 维度 | 官方推荐 | 本仓库实现 | 判定 | 证据 |
|---|------|----------|-----------|------|------|
| 1 | 表模型选择 | 需要按 key 更新/去重的明细用 Unique 模型，2.1+ 推荐开启 Merge-on-Write；预聚合场景用 Aggregate 模型。URL：`docs/4.1/data-table/data-model`（3.x：`docs/3.0/data-table/data-model`）※ | `spans/traces/sessions/meta/rollup_minute` 全部 Unique Key + `enable_unique_key_merge_on_write=true`（001_core.sql:11,55,86,106,112）；5 张 `*_1m` 用 Aggregate Key + `SUM/MIN/MAX`（:138,158,174,190,202） | ✔ | POC 实测「同 key 写 2 次 = 1 行」「Aggregate SUM 导入即合并」全 PASS（doris-poc-results.md §1） |
| 2 | 分区 | 大时间序列表按时间 RANGE 分区，获得分区裁剪与 DROP PARTITION 式 TTL；MoW 表的分区列必须在 KEY 内。URL：`docs/4.1/data-table/data-partition`（3.x：`docs/3.0/data-table/data-partition`）※ | **全部 10 张表均无 `PARTITION BY`**（001_core.sql 全文无 PARTITION 关键字） | ✘ | A 级实测约束「Merge-on-Write table's partition column must be KEY column」（POC §2.1 报错原文）；`spans` 已把 `start_ms` 放进 UNIQUE KEY（:53），具备 RANGE 分区条件却没用 |
| 3 | 分桶 | 分桶列选查询常用的高基数列；按数据量控制单 tablet 1–2GB 量级的桶数。URL：`docs/4.1/data-table/data-partition` ※ | `spans` HASH(`trace_id`) BUCKETS 8（:54）——分布列选择正确（同 trace 聚拢，对齐 SigNoz `cityHash64(trace_id)`，signoz-source-ingestion.md §3.1），但 8 桶×无分区，按目标量级单 tablet 达 TB 级 | △ | 选型文档 §1.2：明细 0.7–1.0TB/天；8 桶显然按演示量级拍的，须随分区一起重定 |
| 4 | 索引 | 前缀索引（KEY 序）之外提供 BloomFilter（等值点查）、倒排索引（文本，中文 `parser="chinese"`）。URL：`docs/4.1/data-table/index`（3.x：`docs/3.0/data-table/index/*`）※ | 除 UNIQUE KEY 前缀索引外**零索引**：`session_id/user_id/agent_id` 等值过滤、`input_preview/output_preview/error_msg` 的 LIKE（where.go:143-152）全部全扫 | ✘ | POC 已验证 `INDEX … USING INVERTED PROPERTIES("parser"="chinese")` 在 4.1.5 建表可用、`unicode/ngram` 报错（POC §2.3）；10 万行 LIKE 78ms 的数字**不可外推**到千万/亿行 |
| 5 | 导入方式 | 高频小批量写入推荐 Group Commit；大批量推荐 Stream Load / Routine Load(Kafka)。URL：`docs/4.1/data-operate/import/group-commit-manual`（3.x 同名）※ | 应用层 multi-row `INSERT INTO … VALUES`，500 行/批（insert.go:29,109），未用 group commit，无 Stream Load | △ | 选型文档 §1.3 已写明「115k rows/s 不能逐条 INSERT；生产建议 Kafka+Routine Load」；当前实现只满足演示/中期量级 |
| 6 | 物化视图 | 异步 MV「无法实时同步」；官方「不推荐使用场景」包括「基础表频繁更新（如每分钟多次更新）」「需要实时（1~5 分钟内）数据的场景」「简单查询」；同步 MV 在 Unique 基表上「只能改变列的顺序，不能起到聚合的作用」、条件列在 MV 中则「不能进行删除操作」 | 应用层分钟批 + Aggregate 表（rollup.go），未建 MV | ✔ | 页内原文转抄自 doris-migration-plan.md §2.5（当时对 3.x 文档核对；4.1/3.x MV 页现已 404，URL 形式：`docs/3.x/query-acceleration/materialized-view`）※ |
| 7 | compaction | MoW 写入 + 高频 DELETE/重插会放大 compaction 负担，需按写放大调参监控。URL：`docs/4.1/advanced/compaction`（3.x：`docs/3.0/advanced/compaction`）※ | 每分钟对 5 张 Aggregate 表各做一次 DELETE + INSERT-SELECT（rollup.go:104 及 5 条 INSERT）；**POC 环境是关闭 auto compaction 测的**（POC 标题注记） | △ | 生产 compaction 压力完全未验证（选型文档「生产在独立库复跑 POC」待办未完成） |
| 8 | Unique MoW 写入参数 | 开启 `enable_unique_key_merge_on_write`；乱序/迟到场景建议指定 **sequence 列**决定同 key 保留版本。URL：`docs/4.1/data-table/unique-key` ※ | MoW 全开 ✔；**无 sequence 列**；无批量大小等 load 侧参数 | △ | schema 001_core.sql 各表 PROPERTIES 仅 MoW 一项；同 key 乱序重投语义 = 后到版本覆盖，当前 span 不可变可接受，迟到乱序需按 POC 待办「sequence 列 需验证」 |
| 9 | DELETE 支持范围 | DELETE 条件须落在 key 列（Aggregate/Unique 表）。URL：`docs/4.1/sql-manual/sql-reference/DML/DELETE` ※ | `DELETE FROM *_1m WHERE bucket_ms = ?`：`bucket_ms` 均为各表 AGGREGATE KEY 首列（:138,158,174,190,202） | ✔ | POC「P0-6 DELETE by key ✅ / 分区 DROP ✅」（POC §1） |
| 10 | 4.1 新能力使用 | 4.1 提供 `Search()` 统一文本检索、存算分离降本等。URL：`docs/4.1/...`（changelog 已核对，选型文档 §2.6） | 未使用（仍用 LIKE 拼装，36 处搜索位） | △ | doris-version-selection.md §2.6：「`Search()` 可把本仓 36 处 `LIKE '%x%'` 统一改写」；列为 P1 优化项 |

---

## 3. 逐文件发现清单

格式：**[P0/P1/P2/P3] 位置 — 问题 → 修复**。行号以当前 HEAD（d74112c450df，工作区无未提交改动）为准。

### 3.1 schema/001_core.sql

- **[P1] 001_core.sql:53-55（spans），及全部 10 张表 — 无分区**。证据：全文无 `PARTITION BY`；rollup 每分钟 5 条 `INSERT…SELECT` 按 `start_ms` 范围过滤（rollup.go:113-118 等），spans 前缀索引只覆盖 `tenant,trace_id`，范围过滤无法裁剪 → 每桶全表扫；同时无 DROP PARTITION 的 TTL 手段。POC 已实测 MoW 约束「分区列必须在 UNIQUE KEY 内」，`spans` 键 `(tenant,trace_id,span_id,start_ms)` 恰好满足，可直接 RANGE 分区（按天）。→ 修复：`spans` 按天 RANGE 分区 + 动态分区/建分区例程；`traces/sessions` 按 POC §2.1 待办定稳定 `dt` 列进键后再分区，或维持不分区但文档化容量上限。
- **[P1] 001_core.sql:54 — `spans` BUCKETS 8**。按官方单 tablet 数据量指导，百亿/天 × 30 天保留下单分区就需数百桶；与分区一起重定。→ 修复：先给公式（桶数 ≈ 分区落盘量 / 1–2GB），在集群上实测后定值。
- **[P2] 001_core.sql（各表 PROPERTIES）— 缺 `replication_num` 显式声明与 MoW 相关调优参数（sequence 列、`dynamic_partition` 等）**。共享集群上不显式声明副本数依赖库默认值，建库脚本不可复现。→ 修复：DDL 中显式写 `replication_num`（按集群拓扑），并补分区/序列参数。
- **[P2] 001_core.sql:88-106（sessions）— `satisfaction DOUBLE DEFAULT -1` 与 derive 重算语义冲突**（见 3.2 第 8 条）：重算路径每次写死 -1。→ 修复：derive 的 INSERT 列里去掉 satisfaction 或保留旧值逻辑。
- **[P3] 001_core.sql:33（spans）— `error_msg STRING`、`input_preview/output_preview/events STRING` 未建倒排索引**，POC 已验证中文 parser 可用（§2.3）。→ 修复：随 §2 第 4 行索引项一起补 `INVERTED INDEX … parser="chinese"`，读侧改 `MATCH_ANY`/4.1 `Search()`。

### 3.2 insert.go

- **[P0] insert.go 配套 read_traces.go:86-89 — 跨租户 preview 泄漏**（详见 3.4 第 1 条）。
- **[P1] insert.go:37-60（InsertSpans）→ deriveRolls — 并发“重算”存在丢更新窗口**。机制：两条并发批次 A/B 触及同一 trace 时，各自“整行覆盖” traces；若 A 的 derive 查询快照早于 B 的 spans 提交、且 A 的写入晚于 B 的 derive 完成，最终行缺 B 的 span（直到该 trace 下次被触碰才收敛）。证据：`deriveRolls` 无锁（对比 `rollupMu` 只锁 rollup 侧，rollup.go:31）；SQLite 版本靠单事务原子完成（sqlite.go:343 `BeginTx` + 同事务 rolls 更新），Doris 无跨表事务是已知取舍（doris-migration-plan 铁律 3）但缺收敛保证。→ 修复：短期给 `deriveRolls` 加单飞互斥（同 `rollupMu` 模式）并在单飞内循环重读；中期按注释计划落 `deriver.go` 有界队列 + 最后一次全量重算。
- **[P2] insert.go:52-54（dedupeSpans）vs 001_core.sql:53 — 应用去重键与存储键不一致**。应用按 `(tenant,trace_id,span_id)` 去重，存储按 `(tenant,trace_id,span_id,start_ms)` 去重：同一 span_id 若重投时 `start_ms` 不同（时钟修正/规范化差异），会落两行，`loadTraceAggs` 的 `a.spans++` 双计。→ 修复：摄入侧把 span 的 start_ms 视为不可变（同 span_id 后到但 start_ms 不同的按旧值丢弃），或 dedupeSpans 同时按两键去重并留告警。
- **[P2] insert.go:45-49 — retry 只覆盖 spans 明细块，derive 链路（loadTraceAggs/upsertTraces/deriveSessions，:124-160、:298-、:351-）无重试**。瞬时 `mem_limit`/超时会让整批 InsertSpans 失败，调用方须重投整批。→ 修复：derive 三步共用 `d.retry`（均为幂等重算，重试安全）。
- **[P2] insert.go:124-160 — 写后读热点（“派生 N+1”）**。每批对每个 trace 全量重读 spans（含刚写入的行），批内有 ~3 次额外往返（loadTraceAggs + upsertTraces + session 聚合）。代码注释已自我声明并排期 P2（insert.go:118-122）。→ 修复：按计划落 deriver 单飞 + 批内预聚合（batch 内 spans 已在手，可少读一部分）。
- **[P3] insert.go:180 — `IFNULL(attrs['team'],'')` 与已存的 `team` 列重复推导**；且 VARIANT 子字段转字符串的呈现形式（是否带 JSON 引号）未实测。→ 修复：直接 SELECT `team` 列（写入时已从同一来源物化，:73）。
- **[P3] insert.go:449-455（transient）— 用 `"1105"` 做瞬时判断过宽**：Doris 大量非瞬时错误也包 1105，重试 3 次纯延迟无害但掩盖真实错误分类。→ 修复：收敛到明确错误串（`mem_limit`/`TOO_MANY`/连接类），1105 剔除。
- **[P3] insert.go:402-404 — sessions 重算固定写 `satisfaction=-1`**：将来 eval 落满意度后会被 derive 抹掉。→ 修复：derive 不覆盖该列（见 3.1 第 4 条）。

### 3.3 rollup.go

- **[P2] rollup.go:100-197（rollupBucket）— DELETE→INSERT 非原子，读侧可见空窗**。5 张表逐个 DELETE（:104）再逐个 INSERT-SELECT，中途任何读者会看到该分钟桶被删空/部分重建；无跨表事务（Doris 现状，选型文档 §2 能力矩阵「多语句事务能力边界需验证」）。收敛性正确（失败水位不推进、下轮整桶重做），但可见性有窗口。→ 修复：短期接受并在监控上区分“桶重算中”；中期改影子桶（先写 `bucket_ms` 原值，靠 Aggregate 幂等合并 + 全桶重算覆盖，避免先删后插）。
- **[P2] rollup.go:63-75（RefreshRecent）— 吞错**：`rollupBucket` 出错直接 `return`，无日志无指标，迟到/重复投递修正静默失败。→ 修复：`log.Printf` + 暴露计数。
- **[P2] rollup.go:44 — 空库只回填最近 1 小时 + RepairGaps no-op（stubs.go:282-284）**：存量/批量回灌的早于 1h 的数据 rollup 永不补齐，仪表盘对旧数据恒为空且无告警。→ 修复：Rollup 空水位时按 `spans` 的 `MIN(start_ms)` 定回填起点（受 :51 的 240 桶上限约束分多次推进即可）。
- **[P3] rollup.go:47-49 — 每轮从 `wm` 开始重做已完成的桶**：幂等但每 tick 白做一次全桶重算（5 DELETE+5 INSERT）；迟到数据已有 RefreshRecent(10) 覆盖。→ 修复：起点改 `wm+60000`。
- **[P3] rollup.go:78-88（RollupLag）— 水位为 0 时返回 0（健康）**：fresh 库 `main.go:349` 的健康检查（lag>10min 判异常）被 0 值骗过。→ 修复：wm==0 返回 `math.MaxInt64` 或独立状态位。
- 直方图桶表达式核对（任务点名的关注项）：`histColumns`（rollup.go:13-22）生成 16 桶 CASE WHEN，边界 `>= 上一档 AND < 当前档`、末档 `>= 409600`，与 `histEdges` 定义一致，无重叠无遗漏；`b15` 语义「溢出桶」与查询侧对齐。✔ 无问题。
- `DELETE` 条件列合法性：`bucket_ms` 是 5 张表 AGGREGATE KEY 首列（001_core.sql:138,158,174,190,202），满足官方「条件列为 key 列」要求（§2 第 9 行）。✔

### 3.4 read_traces.go

- **[P0] read_traces.go:86-89（fillTracePreviews）— preview 查询无 tenant 过滤，可跨租户读数据**。SQL：`SELECT … FROM spans WHERE kind='llm' AND trace_id IN (…) ORDER BY start_ms ASC`——没有 `tenant=?`。可复现路径：租户 B 通过 OTLP 投递一条 `trace_id` 与租户 A 相同的 span（trace_id 客户端可控），B 打开带 `Preview=true` 的链路列表时，fillTracePreviews 按 trace_id 反查 spans 会命中 A 的 llm span，B 读到 A 的 `input_preview/output_preview`。对照：同文件 ListTraces/ListSpans 的主查询都带 `eq("tenant", f.Tenant)`（where.go:26,107）。→ 修复：`WHERE tenant=? AND kind='llm' AND trace_id IN (…)`；同时给该查询包一层错误日志（当前 err 直接 `return`，:90-92，preview 静默丢失）。
- **[P1] read_traces.go:20-22 — Limit 钳制与 SQLite 漂移**。`f.Normalize()` 已把上限钳到 1000（store.go:130-132）；SQLite ListTraces 不再二次钳制（sqlite.go:876-880），Doris 把 500<L≤1000 钳到 **50**：同一 API 请求 limit=800 在两后端分别返回 800/50 行。→ 修复：删除该二次钳制或改为 `>1000→1000` 对齐 Normalize。
- **[P2] read_traces.go:26,124 — 每次列表都执行 `COUNT(*)`**：在无分区/无索引的现状下与列表本体同价（全表扫），每次翻页双倍代价。SigNoz 对照：signoz-source-metrics.md §6 对列表扫描量做了专门的分页/上限控制。→ 修复：total 缓存/仅首页计算，或随分区裁剪降低基数。
- **[P3] read_traces.go:43,136 — `LIMIT %d OFFSET %d` 深翻页**：Doris OFFSET 大时同样全量扫描丢弃；列表页量级小（≤500×页深），暂可接受，深分页改 keyset（`start_ms < last`）后消除。
- **[P3] read_traces.go:196-200（GetTrace）— 明细固定 Limit 5000**：超 5000 span 的 trace 详情静默截断（与 SQLite sqlite.go:940-943 同口径，行为一致，✔；但 `SpanCount: total` 用的是 COUNT，两处数字会不一致——summary 显示 1501、瀑布图只画 5000，与 SQLite 相同，算已知行为）。

### 3.5 where.go

- **[P0] where.go:176-178（traceCol）— 白名单含 `kind`，但 traces 表无 `kind` 列**（001_core.sql:57-86 列清单里没有）。触发路径：查询语言对 traces 视图产生 OR 同字段项 `f.In["kind"]`（如 `kind:llm OR kind:tool`）→ 生成 `` `kind` IN (?,…) `` → Doris Unknown column，1105，接口 500。对照：SQLite 的 trace 白名单明确不含 kind，kind 属于“仅 span 字段”走 EXISTS（expr.go:19-27 `traceLeafCols`/`traceSpanOnly`）。→ 修复：traceCol 删除 `kind`；如需支持，traces 侧用 spans EXISTS 子查询。
- **[P2] where.go:63-70、143-152 — 文本搜索语义漂移**。① Doris 无 `lower()`：SQLite 是 `lower(name) LIKE ?`（大小写不敏感，sqlite.go:819,841-843），Doris 默认大小写敏感（除非表用 ci collation，未配置）→ 同一关键词两后端命中数不同。② traces 文本搜索范围：SQLite 搜 `name/service/EXISTS spans.preview`（sqlite.go:819-820），Doris 只搜 `name/models/tools`（:63-65）→ 预览命中的链路在 Doris 搜不到。→ 修复：统一 `lower()`（或建 ci 索引），traces 文本搜索补 spans preview 子查询（Doris 支持非相关 EXISTS/IN 子查询，性能可接受）。
- **[P2] where.go:26-29、107-110 — 两个字段兜底缺失**。① SQLite 有 `namespace="-"` 哨兵（查未归属数据，`COALESCE(namespace,'')=''`，sqlite.go:606-610），Doris 会直接 `namespace='-'`；② SQLite 的 app 过滤是 `COALESCE(NULLIF(app,''),service)=?`（老数据 app 空时按 service 兜底，sqlite.go:612-616），Doris 是裸 `app=?`——注意 ListTraces 的**输出**侧已做 COALESCE（read_traces.go:37），输入输出不对称，`ml_app:svc` 类查询在 Doris 下漏数据。→ 修复：两处 where 补齐与 SQLite 相同表达式（Doris 列 NOT NULL，`COALESCE(namespace,'')` 可简化为 `` `namespace`='' ``）。
- **[P2] where.go:76-80、152-156 — IN/Exclude 值未做大小写归一**。SQLite 对 In 项 `lower(col) IN` 且值 lower（sqlite.go:680-691,831-845），Doris 原样比较。与上一条同源，一并修。
- **[P3] where.go:233-238（escapeLike）— 转义逻辑正确但依赖「Doris LIKE 默认转义符为反斜杠」未实测**（含 `\` 的输入在 MySQL 协议参数化下不走字符串字面量二次转义，理论正确）。strings.NewReplacer 单趟替换，顺序无二次转义问题 ✔。→ 修复：补单测用例（`%`、`_`、`\`、中文混合）在真库验证。

### 3.6 db.go / connector.go / stubs.go / db_test.go

- **[P1] stubs.go:259-263（Prune/PruneKeep）× main.go:270-277 — 保留策略未实现但保留 worker 已随 doris 启用**：每小时调用返回 `errNotImplemented` 并打错误日志，且数据**永不清理**（与 §3.1 无分区问题叠加：连 DROP PARTITION 的替代路径都没有）。`RepairGaps/BackfillErrors/VerifyRollup`（stubs.go:282-292）同为 no-op/恒 0，`main.go:229-232` 的修复例程全部空转。→ 修复：P2 批次实现 `PruneKeep`（按分区删最简）；在 stubs 前给 Open/启动日志明确声明“doris 驱动当前只覆盖 spans/traces 读写链路”。
- **[P2] stubs.go 全文 — 60+ 方法返回 `errNotImplemented`**：Overview/Series/Breakdown/Facets/Sessions/eval/alerts/problems/audit/ai_* 均不可用。与 P1 骨架定位一致（stubs.go:4 注释），非缺陷；但**假健康**风险：`VerifyRollup` 恒 0 使 `platform.go:41`、`handlers.go:114` 的健康面板对 doris 恒绿。→ 修复：给 stub 方法返回带驱动标记的错误或让健康接口区分“后端未实现”与“正常”。
- **[P2] db.go:110-116（schemaReady）— 只探测 `spans` 一张表**：后续新增表/列不会被 AutoSchema 建出（现有逻辑等价“有 spans 就整体跳过 DDL”）。当前仅一版 schema 可接受；P7 补齐 22 张表后必须改为按 `information_schema` 逐表补建或版本号（meta 表已具备能力，001_core.sql:6-11）。→ 修复：schema 版本化（meta.k='schema_version'）。
- **[P3] db.go:39-48（initConnector SET）/连接池**：`exec_mem_limit`、`parallel_pipeline_task_num` 贴连接比逐查询拼 SET 可靠 ✔；MaxOpenConns 默认 8 与 rollup 大查询共享池，生产需显式配置并给 rollup 独立池。
- **[P3] db_test.go — 仅覆盖 splitStatements 两条**：schema 与 SQL 生成（where/histColumns/rollup SQL 形状）无纯 Go 单测。→ 修复：给 `histColumns`、`escapeLike`、`whereTraces/whereSpans`（含上面 P0 的 kind 案例）加表驱动测试。

---

## 4. P0/P1 汇总与修复顺序

| 序 | 级别 | 位置 | 一句话 | 建议顺序 |
|----|------|------|--------|----------|
| 1 | P0 | read_traces.go:86-89 | preview 查询缺 tenant → 跨租户读 | **立即**（一行修复 + 单测） |
| 2 | P0 | where.go:176-178 | traceCol 含 `kind` → 运行时 1105 | **立即**（删白名单项 + 单测） |
| 3 | P1 | insert.go:37-60 | derive 并发丢更新 | 下一批实现（单飞互斥，随后 deriver.go） |
| 4 | P1 | schema 全部表 | 无分区 → rollup/COUNT 全表扫、无 TTL | 生产量级联调（P2）前必须：spans 按天 RANGE（键已满足约束），traces/sessions 按 POC 待办定 `dt` |
| 5 | P1 | 001_core.sql:54 + 索引缺失 | 8 桶重定 + BloomFilter(session_id/user_id) + 倒排(previews/error_msg) | 随 #4 同批 |
| 6 | P1 | stubs.go:259-263 × main.go:270-277 | 保留/修复例程空转 + 数据不清理 | 随 #4（DROP PARTITION 化）或先给 stub 明确告警 |

修复顺序建议：#1/#2（小时级）→ #3 → #4+#5+#6 作为同一个“schema v2”变更（依赖 POC 待办在真集群复测分区 + compaction）→ P2 批次（行为漂移组 #3.4-#3.5 的 5 条）。

---

## 5. 与 SigNoz 写入模型的差异点（仅对照，详细对比留给车道 3）

| 维度 | SigNoz（源码级结论，signoz-source-ingestion.md / signoz-source-metrics.md） | 本仓库 Doris 实现 |
|---|---|---|
| 写入目标表 | Distributed 表（`distributed_signoz_index_v3` 等，clickhouse_exporter.go:30-39），客户端不写本地表 | 直连 FE 写本地表（INSERT VALUES），无分片/多副本路由层 |
| 批形状 | 一个 batch processor 产出的 ptrace.Traces（1000 spans 或 10s）整批一次 Append（writer.go:218-265）；3 个 goroutine 并发按表写入 | 500 行/条 multi-row INSERT，逐条 ExecContext，同步等结果 |
| 明细表模型 | `MergeTree`（不是 Replacing）：span 不可变、允许重复，由查询侧聚合语义吸收 | Unique Key MoW：写入即去重/整行覆盖，重复投递天然幂等（POC 实测） |
| 分区/排序/索引 | `PARTITION BY toDate(timestamp)` + `ORDER BY (ts_bucket_start,…)` + 21 个跳数索引（tokenbf/ngrambf/minmax/bloom/set）+ TTL 15 天 `ttl_only_drop_parts=1` | 无分区、无二级索引、无 TTL（Prune stub）；trace 局部性靠 `HASH(trace_id)` 与 SigNoz `cityHash64(trace_id)` 殊途同归 ✔ |
| trace/session 派生 | 无写时派生；列表/聚合在查询期从明细算（§2 曲线 SQL），另有 `trace_summary`（AggregatingMergeTree）与写入期 MV 供部分路径 | 写时派生 traces/sessions（MoW 整行覆盖）+ 应用层分钟 rollup（Aggregate 表） |
| span 指标 | collector spanmetrics processor 生成（§5），非 MV；重复计数由 pipeline 身份控制（§5.3） | 应用层每分钟 DELETE+INSERT-SELECT，幂等靠“整桶重算 + Aggregate 合并”（收敛正确，可见性有窗口） |
| p95 | CH 侧精确分位由查询期计算（§3）；口径与本仓“最近秩窗口法”不同（POC 已实证 `PERCENTILE` 线性插值不等于最近秩） | 直方图 16 桶写时累积（b0-b15）+ 精确分位窗口法，口径与 SQLite 后端一致 |
| 删除/保留 | TTL + `ttl_only_drop_parts`（分区级删除，几乎零成本） | 无：分区未建 + Prune 未实现（P1 #6），是差距最大的一项 |

> 车道 3 可直接引用本文 §2 矩阵与上表，无需重复源码取证。

---

# 车道 2：SigNoz 源码级对照与吞吐/正确性审计


> 评审范围：写入吞吐模型、高并发正确性、重复投递语义、rollup 一致性、查询成本、内存资源、SigNoz 抄袭清单。
> 本车道只读，未改任何代码；未运行 build/test/git。源码树外依赖（exporterhelper 队列实现等）明确标注。

### 2.1 写入吞吐模型：SigNoz 批处理流水线 vs 我们「同步写 + 同步派生」

**SigNoz 侧（每批 1000 span）**：
- batch processor `send_batch_size: 1000` / `timeout: 10s` 双触发（`COL/conf/default.yaml:25-26`）。
- exporter `sending_queue: enabled, queue_size: 100（批数）, num_consumers: 5`（`COL/conf/default.yaml:57-60`）。
- 重试 `initial_interval: 5s / max_interval: 30s / max_elapsed_time: 300s`（`COL/conf/default.yaml:52-56`）。
- 每批一次 `WriteBatchOfSpansV3`：3 个 goroutine 并发写 index/error/tag 表（`COL/exporter/clickhousetracesexporter/writer.go:517-569`），批后单独写 resource 表（`writer.go:571-622`）。index+error 是原生 `PrepareBatch→Append→Send`（一个 block 一次往返），**无 async_insert**（全树 grep 零命中，见 `signoz-source-ingestion.md` §1.2）。
- 净效果：**每 1000 span ≈ 2 个串行往返阶段**（index/error 并行等待一次；tag 并行；resource 一次），且 5 个 consumer 并行 drain。

**我们侧（每批默认 2000 span，`config.go:269` `BatchRows=2000`；`pipeline.go:111` 批大小 = BatchRows）**：
- span 写入：500 行/chunk（`doris/insert.go:29`）→ 2000 span = **4 条串行 INSERT 往返**（`insert.go:45-55`，`d.retry` 3 次，`insert.go:430-437`）。
- 同步派生 `deriveRolls`（`insert.go:124-155`）：按批内 trace_id 重算。2000 span ÷ 200 id/chunk（`insert.go:30`）= 每 tenant ≤10 次 `loadTraceAggs` SELECT（`insert.go:175`）+ 10 次 `upsertTraces` INSERT（`insert.go:298`）+ 会话侧 ≤10 次 SELECT + 10 次 INSERT（`insert.go:327-349`）。
- **单批串行网络往返 ≈ 4 + 10 + 10 + 10 + 10 = 44 次**（trace 越多越多，span:trace = 1:1 时达 84 次）。

**1 万 span wall-time 估算**（口径：一次提交 10k span，如 API 大 batch 或 Kafka 汇聚批）：
| 项 | 我们（Doris） | SigNoz（ClickHouse） |
|---|---|---|
| 列 batch 数 | 20 个 500 行 INSERT chunk（串行） | 10 个 1000 span block（5 consumer 并行） |
| 每批往返 | 4（写）+ ~40（派生，点查为主） | 2-3 阶段（3 goroutine 并发） |
| 总网络往返（串行计） | **≈60 次**（20 INSERT + 40 derive）；8 shard 分摊后单 worker ~8 批 | **≈20-30 次**，5 consumer 并行 → 单 consumer 串行 ~4-6 次 |
| 纯 RTT（LAN 1ms） | ~60ms | ~25ms |
| 真实瓶颈 | Doris 每次 INSERT 是一次导入事务（MoW 版本 + compaction）；本地 POC 实测 700-1000 spans/s（`docs/review/doris-poc-results.md:114`）→ **10k span ≈ 10-14s**；集群口径估 2-5s | index block 一次 Send，CH 单表追加极快；10 批并行后 ≈ 1-3s（未实测，B 级） |
| 派生开销 | 派生 SELECT 是回读 spans/traces 的聚合查询，单次 5-20ms，40 次 ≈ 0.4-0.8s；**且每批重复回读同一 trace 全量 span** | 无读回派生：trace_summary 由写时 MV 顺带算（`COL/.../traces_migrations.go:339-350`） |

**结论（P2）**：我们每批为派生付出的往返次数是 SigNoz 写路径的 ~10 倍，且派生查询把已写入的 span 又读回一遍（读放大 = 1×批内 span 数）。`insert.go` 注释里已自认「高并发下这是热点；P2 会把它换成有界队列 + 单飞 flush」（`insert.go:44-47` 注释）。建议 P2 落实单飞 deriver + 每 N 秒合并派生窗口，而不是逐批同步派生。

### 2.2 高并发下 InsertSpans 的正确性（8 shard 并发）

- 调用方：`pipeline.go:64-69` 起 8 个 shard worker 并发调 `InsertSpans`（`pipeline.go:119`），每 worker 独立批。**无全局写锁**（`doris/db.go:34-35` 的 `rollupMu` 只护 rollup，注释明确「写入侧不持有它」）。
- **并发派生丢失更新（P1）**：`loadTraceAggs`（`insert.go:175-296`）是「读全部 span → Go 端聚合 → 整行 upsert」。两批同 trace 并发时：批 A 的 SELECT 发生在批 B 的 span INSERT 可见之前 → A 只算到旧 span 集合；若 A 的 `upsertTraces`（`insert.go:298-325`）晚于 B 的 upsert 落库，Doris Unique Key MoW「后写覆盖先写」，**B 的正确计数（6 span）被 A 的过期结果（3 span）覆盖**，且无版本号/CAS 防护。会话表同理（`deriveSessionChunk` 读 `traces` 再整行覆盖，`insert.go:351-403`）。被覆盖的 trace 行没有自动修复路径：`RefreshRecent` 只重算 rollup 分钟桶（`doris/rollup.go:63-76`），不重算 `traces/sessions` 行。**最小修复**：`upsertTraces` 加 `WHERE` 型条件覆盖（Doris MoW 支持 DELETE+INSERT 条件化）或给行加 `updated_ms` 比较，仅当本批聚合值更新（span_count 更大或 updated_ms 更新）时写；或按 trace_id 分片到单飞 deriver 消除并发读-算-写交错。
- **重复计算本身安全（Correct）**：派生是「从 spans 全量重算」而非累加（`insert.go:36-40` 注释 + `insert.go:124` 实现），两批各算一次同 trace 的最终结果一致（收敛），只有**落库顺序**才会造成 §上问题；重复派生不会像累加型那样翻倍。这一点比 SigNoz 的写时 MV（重复块即重复聚合行，`squashed_traces_migrations.go:477-497` 的 `SimpleAggregateFunction(sum)`）更安全。
- **Unique Key 覆盖是否丢数据（P2）**：`spans` 键是 `(tenant,trace_id,span_id,start_ms)`（`schema/001_core.sql:23,40-41`），同 key 不同内容时 MoW 后到者胜。SigNoz 主表是纯 MergeTree 无唯一键（`COL/.../traces_migrations.go:127-129`），重复投递=多行（计数偏大但不丢行）。我们幂等更强，但**乱序重放旧内容会覆盖新内容**（`signoz-source-ingestion.md` §7.2.6 也标记为待验证）——最小修复：`ingested_ms` 比较 + 内容 hash 列，仅更新更新的版本。
- **对照结论**：并发正确性上我们「最终一致但存在过期覆盖窗口」，SigNoz「永不覆盖、永不丢行，但重复计数」。对 LLM 观测场景（成本/计数敏感），我们的方向是对的，缺的只是落库顺序防护。

### 2.3 重复投递 / 重试语义：inv-1 幂等的边界 vs SigNoz 重试放大

- 我们：`dedupeSpans` 批内去重保留最后一条（`insert.go:63-79`）；跨批同 key 覆盖（MoW）；派生重算收敛 → 重复投递不翻倍。边界：
  - **同 key 不同内容（P2）**：后到覆盖，见 §2.2。
  - **乱序（P2）**：老 span 晚到会覆盖新 span；无 ingested_ms 比较。
  - **跨批覆盖（Correct）**：整行覆盖语义使跨批重复收敛，这正是比 SigNoz 强的地方。
- SigNoz：重试完全交给 exporterhelper（`COL/.../factory.go:289-297`，`COL/conf/default.yaml:52-56` 重试 300s）；**重试重发整批**，index 写成功而 error 表失败时整批重试 → 主表留下重复行（`writer.go:521-539,562-566`）；写时 MV 对重复 block 再算一次并 SUM 合并 → `dependency_graph_minutes_v2.total_count` 直接翻倍（`squashed_traces_migrations.go:477-497`）。tag 表失败被有意吞掉（`writer.go:545-549` 注释原文 "Not returning the error as we don't to block the exporter"）→ 属性静默丢失。
- **另一侧边界（P2）**：我们的重试只包 span INSERT（`insert.go:50-52`），`deriveRolls` 失败即整批返回错误但 span 已写入 → 该批 trace 的派生数据丢失，直到该 trace 被下一批再触达才修复。最小修复：deriveRolls 失败时把 touched trace_id 记入待重算队列（复用 P2 计划中的 deriver.go）。

### 2.4 rollup 一致性：删桶+INSERT 窗口 vs 写时 MV/quantilesState

- 我们：`rollupBucket` 对 5 张表逐个 `DELETE WHERE bucket_ms = X` 再 `INSERT...SELECT`，最后写 `rollup_minute` 水位（`doris/rollup.go:100-176`，DELETE 在 :104，水位 INSERT 在 :176）。
  - **桶内读窗口（P2）**：DELETE 完成到 INSERT 完成之间，该桶在该表内查询=空（缺数据）；5 张表顺序处理使跨表查询（如 Overview 同时读 `metrics_1m`+`trace_1m`）可能一边新一边空。**不会双倍**：AGGREGATE KEY 表（`schema/001_core.sql:145-170`）重复导入同 key 是 SUM 累加，所以先删后插是必需的，方向正确。
  - **读侧无栅栏（P2）**：`rollup_minute` 实际就是「完成水位」（每桶 5 表全部插完才写 :176），但当前读接口（Series/Overview 均为 stub，`doris/stubs.go:14-37`）P2 实现时**必须**用 `bucket_ms < MAX(rollup_minute.bucket_ms)` 作为读栅栏，超窗部分回退扫 `spans` 原始表；否则删桶窗口直接暴露给 dashboard。对「重算历史桶」（RefreshRecent/迟到 span）fence 不够——建议增加 in-flight 桶标记或把重算限制在每分钟尾窗内（SQLite 参考实现用「永远重算最近 4 分钟」+ 事务原子性兜底，`sqlite/rollup.go:106-110` 注释）。
  - **首启回填缺口（P2）**：Doris 版空库只回填 1 小时（`rollup.go:41-42`），且 `RepairGaps/BackfillErrors/VerifyRollup` 是空实现（`doris/stubs.go` RepairGaps 直接 `return`）；长时间宕机或 spool 重放（`pipeline.go:372-390` 可回放数小时旧 span）之后，这些桶**永不进 rollup**。SQLite 参考实现有 30 分钟回看 + `rollup_min_seen` 元数据（`sqlite/rollup.go:56-68`）。最小修复：Doris 版 RepairGaps 用 `SELECT MIN(start_ms) FROM spans WHERE start_ms < wm` 找缺口回退水位。
- SigNoz：写时 MV 无删桶动作 → 查询永不缺数据，但重复 block 即重复聚合行（`SimpleAggregateFunction(sum)` 翻倍）；分位用 `quantilesState(0.5,0.75,0.9,0.95,0.99)` 写入 sketch（`COL/.../traces_migrations.go:450,473,496`），sketch 合并重复值不翻倍计数但分布权重偏移（近似值仍稳）。**我们没有窗口期风险的方向 vs 它没有重复风险的方向，是两种 trade-off，不能简单说谁更好**；可证明安全的读策略见上（完成水位栅栏 + 尾窗扫原始表）。
- 另注意（P3）：Doris 版 `Rollup` 用 `MAX(bucket_ms)` 当水位（`rollup.go:90-98`），与 SQLite 用独立 meta key 的方案不同；`rollup_minute` 行本身也可被查询误用为数据桶（下游查询若不排除该表无妨，但建议 P2 保持元数据表与数据桶分离，避免联查时多出一张表）。

### 2.5 查询成本：COUNT(*)+OFFSET vs cursor+时间分片；preview 的 N+1

- **OFFSET 深分页（P2）**：`ListTraces`/`ListSpans` 每页都跑一次 `SELECT COUNT(*)`（`doris/read_traces.go:26,124`）+ `LIMIT %d OFFSET %d`（:43,136）。Doris 的 OFFSET 会被下推为逐行丢弃，深页扫描随 offset 线性增长；且 `ORDER BY start_ms` **无次序 tiebreaker**（:43 只按 `start_ms`，同毫秒 trace 翻页可能重复/丢行）。SigNoz 是 cursor + 指数增长时间分片（1h→2h→4h…），cursor=最后一行时间戳，桶内才用 `LIMIT need`+读丢弃补偿，且**不提供无条件 OFFSET 语义**（`SRV/pkg/querier/list_range.go:10-42`、`SRV/pkg/querier/builder_query.go:548-655`）。**落地方案**：① 列表接口改 cursor（base64(最后一行 (start_ms,trace_id))），WHERE 加 `(start_ms,trace_id) < cursor` 复合谓词；② ORDER BY 加 `trace_id`（spans 加 `span_id`）tiebreaker；③ total 用「是否有下一页」替代精确 COUNT，或首屏单独算一次缓存 N 秒。
- **preview（P3，非 N+1 但行数不受控）**：`fillTracePreviews` 已做批量化（`doris/read_traces.go:75-111`，200 id/chunk，50 行列表=1 次查询，不是 N+1，Correct）；但该查询无 LIMIT、无 tenant 过滤、把所有 llm span 全量拉回 Go 端选最后一条。**跨租户缺失（P1）**：WHERE 只有 `kind='llm' AND trace_id IN (...)`（:87-90），未加 tenant；`SpansByTraceIDs` 同样只传 `TraceIDs` 不过滤 tenant（:165-170，`store.Filter` 无 Tenant 时 `where.go` 的 `eq("tenant", ...)` 不生效，`doris/where.go:105,121`）。trace_id 跨租户可撞（测试里就有固定值 `trace-aaa`，`api/experiment_compare_test.go:151`）。**最小修复**：两处强制注入 Tenant 条件（SpansByTraceIDs 签名加 tenant，或 fillTracePreviews 用 rows[i].Tenant 分组查询）。SigNoz 对照：它把 preview 需要的字段直接冗余进主表/索引表（`attributes` JSON 列 + promoted 列），列表单查询完成，无二次回读（`signoz-source-ingestion.md` §5.1）。

### 2.6 内存/资源：小实例 Doris BE 参数 vs collector 队列模型

- 我们已有机制：连接级 `SET exec_mem_limit` / `parallel_pipeline_task_num`（`doris/db.go:58-64`，`doris/connector.go:16-33`），`MaxOpenConns=8`（`db.go:71-73`，`config.go:286`），默认值 0=不设置（`config.go:181-185`）。
- **1GB BE 低于实测地板（P2）**：POC 实测「2.1GB 容器是地板；1.4-1.5GB 只能跑 2 行插入级冒烟；BE 1200M 才稳」（`docs/review/doris-poc-results.md:92-96,113`）。1GB BE + 本车道审计的 rollup `INSERT...SELECT`（对 spans 全分钟扫描+16 列直方图 CASE 聚合，`rollup.go:108-141`）大概率 MEM_LIMIT_EXCEEDED。**建议参数（1GB 约束下的生存配置）**：`exec_mem_limit=300MB`、`parallel_pipeline_task_num=1`、`MaxOpenConns≤4`（rollup 与写入分时）、ingest batch 2000→1000（降 MoW 单版本内存）、并在部署文档明确 1GB 仅限 SQLite/演示、Doris 最小 2.1GB。
- SigNoz 内存模型：队列 100 批 × 1000 span = 最坏 10 万 span 驻留内存（`COL/conf/default.yaml:25,59`）；`num_consumers=5` 决定连接池（`factory.go:310-317`，MaxIdle=num_consumers+1）；**memory_limiter 被注释掉**（`conf/default.yaml:31-42`）→ 无进程级背压，队列满即丢批（exporterhelper 语义，依赖库不在只读树内）。我们对照：`QueueSize=20000 × Shards=8` = 最坏 16 万 span 内存队列，但溢出走磁盘 spool（`pipeline.go:64-77` 注释 + `pipeline.go:372-390`）→ **我们的背压策略比 SigNoz 默认配置更稳**。
- 对照结论（Correct）：SigNoz 靠「批小 + consumer 并行」摊延迟；我们靠「批大 + 同步派生」省往返，代价是单批尾延迟高。小内存实例上应优先压 `parallel_pipeline_task_num=1` 与 batch 行数，而不是加连接。

### 2.7 应从 SigNoz 抄的 10 件事

1. **cursor + 指数时间分片分页**（`SRV/pkg/querier/list_range.go:10-42`、`builder_query.go:548-655`）——直接替换 OFFSET 分页。
2. **cost guard：扫描行数预算**（`builder_query.go:601-611` estimateRows + MaxScanRows）——我们 P2 实现 Series/Overview 时照抄「估算→超限拒绝+建议」交互。
3. **资源/维度指纹折叠**（`COL/utils/fingerprint/fingerprint.go:225-241`）——把 `service+agent+model` 组合哈希成列，利于前缀压缩与聚合键（P3，列数膨胀时再上）。
4. **高基数属性看门狗**（`COL/.../writer.go:116-141`，6h 统计 + 25000 阈值）——保护 `attrs` VARIANT 不被任意 key 撑爆倒排。
5. **属性键元数据 + isColumn 位**（`COL/.../squashed_traces_migrations.go:926-943`；查询侧 `SRV/pkg/query-service/app/traces/v4/enrich.go:12-26,114`）——我们规划中的 field_keys 表照此设计。
6. **批双触发：行数 + 超时**（`COL/conf/default.yaml:25-26`）——我们已有（`pipeline.go:132-146`），保留；再加 `send_batch_max_size` 式硬上限防抖。
7. **per-table 写延迟直方图**（`writer.go:267-274,321-328` + `options.go:136-145`）——我们只有全局 flushMs（`pipeline.go:120-122`），建议按表/按派生阶段打点。
8. **usage 计量**（`writer.go:571-583` ExporterSigNozSentSpans/Bytes）——租户级写入量统计，我们可直接在 pipeline 输出。
9. **REFRESH MV 式定时重算思路**（`COL/.../metrics_migrations.go:1409-1414` REFRESH EVERY 1 MINUTE）——与我们 RefreshRecent 语义同构（`rollup.go:63-76`），验证了方向；抄它的「RandomizeFor 抖动」避免整点风暴。
10. **`ttl_only_drop_parts` 等价的整分区 DROP TTL**（`COL/.../traces_migrations.go:130-133`）——我们 retention worker 已按小时 DROP 分区方向一致（`main.go:231-249`），保持。

### 2.8 不应抄的 5 件事

1. **主表无唯一键 + 重试即重复**（`COL/.../traces_migrations.go:127-129`；`writer.go:562-566`）——我们的 MoW 幂等是核心竞争力。
2. **5 表 + 6 MV 写放大（含 2 个自连接 MV）**（`writer.go:517-569`；`traces_migrations.go:339-512`）——重复块使 `SimpleAggregateFunction(sum)` 翻倍（`squashed_traces_migrations.go:477-497`）；我们单表写入+微批派生更稳。
3. **tag 表错误静默吞掉**（`writer.go:545-549`）——错误要么重试要么显式记录，不吞。
4. **属性 256 字节静默截断**（`COL/internal/common/attribute_limits.go:5`；`writer.go:405-408`）——长 prompt/SQL 直接丢且无告警；我们 spans 有完整 `input_preview` 列。
5. **memory_limiter 注释掉、无进程级背压**（`COL/conf/default.yaml:31-42`）——小实例上必须保留背压（我们的 spool 兜底是对的）。

### 2.9 发现清单（严重度汇总）

| # | 严重度 | 问题 | 位置（我们） | 对照证据（SigNoz） | 最小修复 |
|---|---|---|---|---|---|
| 1 | P1 | 并发 derive 丢失更新：过期 trace/session 聚合整行覆盖正确值，无版本防护、无自动修复 | `doris/insert.go:124-155,175-296,298-325,351-403`；`doris/db.go:34-35` | SigNoz 无覆盖（MergeTree 追加，`traces_migrations.go:127-129`） | upsert 带 updated_ms/span_count 条件，或 trace_id 分片单飞 deriver |
| 2 | P1 | preview 与 SpansByTraceIDs 无 tenant 过滤，跨租户数据可互见 | `doris/read_traces.go:87-90,165-170`；`doris/where.go:105,121` | SigNoz 查询强制带 org/scope 条件（`SRV/pkg/query-service/app/traces/v4/enrich.go:12-26`） | 两处强制注入 Tenant |
| 3 | P2 | 每批派生 ~40 次串行往返 + 全量回读，吞吐被派生支配 | `doris/insert.go:29-30,45-55,124-155`；`config.go:269` | SigNoz 每批 2-3 往返 + 写时 MV（`writer.go:517-569`、`traces_migrations.go:339-350`） | P2 落实单飞 deriver + 合并派生窗口 |
| 4 | P2 | rollup 删桶+INSERT 窗口期读侧无水位栅栏；跨表读到新旧混合 | `doris/rollup.go:100-176` | 写时 MV 无窗口但重复翻倍（`squashed_traces_migrations.go:477-497`） | 读侧 `bucket_ms < MAX(rollup_minute)` fence + 尾窗回退扫 spans |
| 5 | P2 | Doris RepairGaps/VerifyRollup 为空实现，宕机/spool 重放后的旧桶永不补算 | `doris/stubs.go`（RepairGaps/BackfillErrors/VerifyRollup）；`doris/rollup.go:41-42,63-76`；`cmd/obs/main.go:196-218` | SigNoz REFRESH MV 自带回看窗口（`metrics_migrations.go:1409-1414`） | 实现缺口检测：`MIN(start_ms) < wm` 回退水位 |
| 6 | P2 | OFFSET 深分页 + ORDER BY 无 tiebreaker（重复/丢行风险） | `doris/read_traces.go:26,43,124,136` | cursor+时间分片（`SRV/pkg/querier/list_range.go:10-42`） | cursor 分页 + 复合排序键 |
| 7 | P2 | 1GB BE 低于 POC 实测地板（2.1GB），rollup INSERT…SELECT 易 MEM_LIMIT_EXCEEDED | `docs/review/doris-poc-results.md:92-96,113`；`doris/rollup.go:108-141` | SigNoz 靠外部 CH 集群，不面对单机 1GB | 文档标注最小 2.1GB；1GB 生存参数 exec_mem_limit=300MB / parallel=1 / conns≤4 |
| 8 | P2 | deriveRolls 失败无重试无补偿，trace 派生丢失至下次触达 | `doris/insert.go:57-59`（错误即返回） | SigNoz tag 失败直接吞（`writer.go:545-549`） | 失败 trace_id 进待重算队列 |
| 9 | P3 | 同 key 不同内容/乱序覆盖无防护 | `doris/insert.go:63-79`；`schema/001_core.sql:40-41` | SigNoz 多行保留但计数偏大 | ingested_ms/内容 hash 比较 |
| 10 | P3 | preview 查询无 LIMIT，全量拉回 Go 端选最后一条 | `doris/read_traces.go:75-111` | SigNoz 列表单查询内联 preview 字段 | SQL 端 GROUP BY + argmax 或按窗口限行 |
| 11 | P3 | 精确 COUNT(*) 每页重复执行 | `doris/read_traces.go:26,124` | SigNoz 列表无精确 total（cursor 分页） | 首屏缓存 total N 秒或改「有下一页」 |

**小结**：写入幂等与背压设计（MoW + spool）优于 SigNoz 默认配置；主要欠账在并发 derive 的落库顺序、读侧租户过滤与 rollup 读栅栏，均可在 P2 以小改修复，不需要推翻现有架构。

---

# 车道 3：Schema/SQL 审查与修复清单


> 审查对象：`server/internal/store/doris/schema/001_core.sql`（全文逐列）、`insert.go`、`rollup.go`、`read_traces.go`、`where.go` 的 SQL 字符串；SQLite 参考：`server/internal/store/sqlite/schema.go`、`sqlite/rollup.go`（及 `sqlite.go` 派生逻辑）。POC 证据：`docs/review/doris-poc-results.md`、`scripts/test/doris-poc.sh`。
> 本车道只读，未改任何代码；下列修复建议均为可直接执行的 diff/DDL 草案。

### 1) DDL 与 SQLite schema 的列集合差异（逐列核对结论）

**结论：无缺列。** 逐列比对（`001_core.sql` vs `sqlite/schema.go`）：

| 表 | 比对结果 |
|---|---|
| `spans` | SQLite 独有的 `id INTEGER PRIMARY KEY AUTOINCREMENT`（schema.go:8）Doris 无——这是 rowid 代理键，Doris 侧由 UNIQUE KEY 承担，**属合理差异**。其余 38 个业务列（含任务点名的 `app` :28、`kind` :30）Doris 全有，且与 `insert.go:16-22 spanColumns` 顺序一致 |
| `traces` | 26 列全有，含任务点名的 `models`(:80)、`tools`(:81)，类型 STRING 与 SQLite TEXT 对应 |
| `sessions` | 15 列全有（:88-103） |
| `metrics_1m` | 32 列全有，含任务点名的 `provider`(:125)、`prompt`(:126)；rollup 写入映射 `provider←gen_ai_system`、`prompt←prompt_name`（rollup.go:111-112）与 SQLite rollup.go:88-89 完全一致 |
| `trace_1m` / `tool_1m` / `error_1m` / `edge_1m` | 列集合全等 |

**真正的差异在键集合/类型/索引，不在列**，见下文 P2-1、P2-5、第 6/7 节。
- 【P3】metrics_1m 键含 `namespace`（001_core.sql:138），SQLite PRIMARY KEY 不含 namespace（schema.go metricsSchema 段）→ Doris 行粒度更细一层。无正确性问题（SUM 聚合口径不变），但 P2 实现 Series/KPI 时需在文档里写明「metrics_1m 按 namespace 分行」。

### 2) 类型正确性

- 【P1】**VARCHAR 长度截断风险**。SQLite 全部为 TEXT 无限长；Doris 侧 `spans.error_type` VARCHAR(255)（001_core.sql:35）、`agent`/`app`/`name`/`tool_name` VARCHAR(255)（:25,28,29,43）、`session_id`/`user_id` VARCHAR(128)（:22,23）。model 层只截断 preview 到 4096（model/model.go:178-182），error_type/name/agent/session_id 等均不截断。Doris 默认 `enable_insert_strict=true`：单行超限会让 **500 行整批 INSERT 失败**（insert.go:110-112 一次 500 行）；关闭 strict 则静默截断、与 SQLite 后端口径漂移。最小修复：在 `model.Span.Normalize` 里对上述字段统一截断到列宽（同时保护两个后端），而不是放宽 Doris 列宽。
- 【P2】`error_1m.error_msg` VARCHAR(255)（001_core.sql:181）：rollup 侧已有 `SUBSTR(...,1,80)` 保护（rollup.go:138,143），80 是**字符数**，中文最多 240 字节仍 < 255，安全。但 GROUP BY 里的 `error_type`（:139）**没有** SUBSTR 保护，上游可超 255 → 整个 error_1m 桶 INSERT 失败（同 P1-1 根因）。
- 【P2】VARIANT 无默认值无 NOT NULL（001_core.sql:48）：这符合 Doris 对 VARIANT 的限制，本身正确；但要求读取侧容忍 NULL——见 P2-2（ListSpans 目前不容忍）。
- 【OK】`cost_usd DOUBLE`（:41）与 SQLite REAL 语义一致；【P3】如需计费精确可换 DECIMAL(20,8)，但必须两个后端同步改，当前保持一致是对的。
- 【OK】BIGINT SUM 溢出：Doris `SUM(BIGINT)` 返回 LARGEINT，`cnt`/`sum_in`/`b0..b15` 不会 64 位溢出（rollup.go:110,123,165）；仅 Go 扫描侧将来读 LARGEINT 时注意。
- 【OK】时间戳全部 ms BIGINT，`floorMinute`（rollup.go:28）与 SQLite floorMinute 口径一致。

### 3) Aggregate Key 的 bucket 列顺序与查询匹配

- 【P2】当前 Doris 后端**没有任何读取 5 张 1m 表的代码**（全仓 grep：metrics_1m/tool_1m/error_1m/edge_1m/trace_1m 仅出现在 rollup.go 的写路径；Overview/Series/Breakdown 等全部是 stubs.go 的 `errNotImplemented`）。所以「查询总是带 bucket_ms」暂无实证，但键序已可预判问题：
  - `metrics_1m` 键序 `bucket_ms,tenant,env,namespace,service,...`（001_core.sql:138）：典型仪表盘过滤 `bucket_ms+tenant+env+service`，`namespace` 夹在 `env` 与 `service` 之间会切断前缀索引；
  - `trace_1m` 同（:158）；`error_1m` 键序 `bucket_ms,tenant,error_type,error_msg,service,tool`（:190）：按 service/时间查错误聚类的常用过滤用不上前缀。
  - 修复：AGGREGATE KEY 列序改为 `bucket_ms, tenant, env, service, namespace, ...` / error_1m 改 `bucket_ms, tenant, service, error_type, error_msg, tool`（列序不需要与 GROUP BY 一致，INSERT 是显式列名，rollup.go 不用改）。注意 Doris 不能在线改键序，需新表+双写或重建（见第 10 节 DDL）。

### 4) 直方图 b0..b15 的 SQL 正确性

- 【OK】逐桶对比 Doris `histColumns`（rollup.go:14-22，histEdges :12）与 SQLite `histSelect`（sqlite/rollup.go:24-32，histEdges :19）：**15 个边界、16 个桶、开闭区间完全一致**。`duration=25` 两边都落 **b1**（`>=25 AND <50`，不落 b0）；`duration=409600` 落 **b15**（`>=409600`）。
- 【OK】`histColumns` 产出的 `AS b0..AS b15` 顺序与 INSERT 列清单 `histCols`（rollup.go:26）及 5 张表 DDL 的 b0..b15 列序一致（001_core.sql:134-137,154-157,170-173；rollup.go:110,123,165 交叉核对无错位）。
- 【P3】SQLite `sqlite/rollup.go:19` 注释写 "b15 = >=204800ms" 与其代码（409600）不符，是**SQLite 侧陈旧注释**；Doris rollup.go:11 的注释是对的。顺手修 SQLite 注释即可。
- 【OK】`%g` 格式化 409600 输出 `409600`，不会出现科学计数法。

### 5) DELETE+INSERT 语义与中间状态

- 【P1】**Aggregate 表的 DELETE 未被 POC 覆盖**。`doris-poc-results.md` §1 的 "P0-6 DELETE by key ✅ 删除后 0 行" 对应脚本 `scripts/test/doris-poc.sh:57,127` —— 目标表 `poc_spans` 是 **UNIQUE KEY MoW 表**；而 rollup.go:104 对 `metrics_1m/trace_1m/error_1m/edge_1m/tool_1m` 这 5 张 **AGGREGATE KEY 表**执行按 key DELETE，实测证据为空。需在 POC 脚本补一段「Aggregate 表 DELETE+重插」再上生产（错误模式、并发查询可见性）。
- 【P2】**中间状态**：rollup.go:103-107 先把 5 张表**全部** DELETE 再逐张 INSERT（:110-175）。中途失败时水位不前进（:176 之后才写 rollup_minute，:180 重做整桶，幂等性正确），但**读者会看到该分钟 5 张表部分为空/部分有数据**；SQLite 是单事务（sqlite/rollup.go `rollupMinute` tx:77 + Commit:170）。最小修复：把循环改成「删一张 → 立即插一张」，把空窗从「5 张表」缩到「1 张表的一个桶」。
- 【P1】**迟到/历史数据永不进 rollup**：Doris Rollup 每轮上限 240 分钟（rollup.go:51），空库只回填最近 1 小时（:38-40），`main.go:244` 只调 `RefreshRecent(10)`（rollup.go:63-74，只重刷最近 10 分钟）。start_ms 落在水位更早的 span（迟到 >10 分钟、导入/回填历史数据）**永远不会**出现在 metrics_1m 等表里。SQLite 有 `RepairGaps` + `rollup_min_seen` + 每轮强制重刷尾部 4 分钟（sqlite/rollup.go:36-46,127-133）作对照。修复：Doris 侧补一个等价 RepairGaps（对 5 张表按 bucket_ms 找「有 spans 但 rollup_minute 缺桶」的最早分钟并回拨水位），并每轮重刷尾部 N 分钟。
- 【P2】`RefreshRecent` 静默吞错（rollup.go:70 `return`，无日志）；Rollup 错误只会让 main.go 的 ticker 下轮重试，无告警。至少补 `log.Printf`。

### 6) 分区（所有表无分区）

- 【P1】8 张表全部无 PARTITION 子句。影响：① retention 只能全表/按条件 DELETE（Doris DELETE 走 delete predicate + compaction，长期代价高），无法 DROP PARTITION；② `start_ms`/`bucket_ms` 时间范围查询没有分区裁剪。POC 已实测分区 DROP 可用（doris-poc-results.md §1 "P0-6 分区 DROP ✅"）且 MoW 分区列必须在键内（§2.1，A 级实测证据）。
- 建议方案（均满足「分区列在键内」约束）：
  - `spans`：按天动态分区于 `start_ms`（已在键内，001_core.sql:53）；保留 N 天自动 DROP；
  - 5 张 1m 表：按天动态分区于 `bucket_ms`（均为首键列，001_core.sql:138,158,174,190,202）；
  - `traces`/`sessions`：**不分区**。键变更会残留旧行（trace 的 start_ms 可能因晚到的更早 span 变小 → 键变化 → 旧行残留），POC §2.1 已点名；除非加稳定 `dt` 列进键，否则维持现状；
  - `meta`/`rollup_minute`：不分区。

### 7) 索引（spans 上一个索引都没有）

- 【P1】`spans` 无任何二级索引：where.go 的 text 过滤（:79-87 traces、:117-121 spans，LIKE 4 列 name/input_preview/output_preview/error_msg）与等值过滤（session_id/user_id/service/model）全部全 tablet 扫描。POC 实测（doris-poc-results.md §2.3）：`parser=chinese` INVERTED 建表/查询可用，`parser=unicode`/`ngram` 在 4.1.5 **建表直接报错**；10 万行下 LIKE(78ms) 优于 MATCH_ANY(130ms)。
- 建议（引用 POC 结论）：本阶段只建 **parser=chinese 的 INVERTED** 于 `input_preview`/`output_preview`/`error_msg`（STRING 列），查询暂保持 LIKE 基线，千万行量级再切换 MATCH_ANY（POC 待办第 5 条）；不要尝试 NGRAM/unicode（4.1.5 报错）。等值高频列加 BLOOMFILTER（见第 10 节 DDL）。traces 侧 `session_id`/`service` 等非键列过滤同理受益于 BLOOMFILTER。

### 8) VARIANT 列

- 【P0】**insert.go:179 引号错误**：`IFNULL(attrs['team],'')` —— `'team` 后缺少收引号，实际 token 是 `attrs['team]`，单引号配对被破坏（`'team],'` 成了一个字符串字面量，随后 `'` 开启未终结字面量）→ FE 解析报 SQL 语法错。`loadTraceAggs`（insert.go:174-182）是 `InsertSpans` 的必经路径 → **Doris 后端所有 span 写入必然失败**，且 db_test.go 只测 splitStatements/DDL 分割，测不到该 SQL。修复（一行）：
  ```go
  // insert.go:179
  -   "`cost_usd`,`parent_id`,IFNULL(attrs['team],'') FROM `spans` WHERE `tenant`=? AND `trace_id` IN (" + ph + ") ORDER BY `start_ms` ASC"
  +   "`cost_usd`,`parent_id`,IFNULL(CAST(attrs['team'] AS STRING),'') FROM `spans` WHERE `tenant`=? AND `trace_id` IN (" + ph + ") ORDER BY `start_ms` ASC"
  ```
  （加 CAST 是因为 `attrs['team']` 返回 VARIANT 子列，IFNULL 与字符串 '' 混用时显式转 STRING 最稳；语法核心问题是补上 `']`。）
- 【P2】ListSpans 把 `attrs` 直接 Scan 进 string（read_traces.go:166,180）：VARIANT 列若为 NULL，`rows.Scan` 会报 conversion error，整条链路列表失败。修复：SELECT 改 `COALESCE(CAST(attrs AS STRING),'{}') AS attrs`（events 是 STRING 有 DEFAULT '[]'，无需处理）。写入侧始终带 `'{}'`（insert.go:93-96），正常路径不会 NULL，属防御性修复。
- 【OK】attrs['x'] 下标访问目前仅 insert.go:179 一处查询侧使用；写入侧 VARIANT 接受 JSON 字符串（POC §1 "VARIANT 属性 ✅"）。

### 9) 唯一键完整性

- 【P2】`spans` UNIQUE KEY `(tenant,trace_id,span_id,start_ms)`（001_core.sql:53）：同一 (tenant,trace_id,span_id) 若两次投递 start_ms 不同 → **两行**，`GetTrace`/`ListSpans` 的 span 计数与 token/成本求和双算（read_traces.go:243-281）。`dedupeSpans` 只在批内去重且键不含 start_ms（insert.go:52-70）。这是 POC §2.1 为满足「MoW 分区列必须在键内」声明的取舍（前提「span 不可变、重复投递 start_ms 相同」），但前提没有被接入层强制。最小修复：在读取侧防重——`ListSpans`/`loadTraceAggs` 按 (trace_id,span_id) 去重取 `start_ms` 最新一行；或在 model 层锁定 start_ms 一旦写过不再变。
- 【OK】`traces` (tenant,trace_id)（:84）、`sessions` (tenant,session_id)（:104）MoW 整行覆盖 + 派生重算（insert.go:99-104 注释与实现一致：deriveRolls 从 spans 全量重算后覆盖写，重复投递不会翻倍）。sessions 由 traces GROUP BY 全量重导（insert.go:344-352），`turns=SUM(is_root)`、`traces=COUNT(*)`、`errors=SUM(error_count>0)` 与 SQLite 语义对齐（sqlite.go:488-495 根 span 计数、:535-544 错误链路计数）。
- 【P3】`sessions.type = MAX(traces.agent_type)`（insert.go:346,351）与 SQLite 的「根 span 优先的 AgentType」（sqlite.go:471,495-499）有轻微漂移，可接受，建议注释写明。

### 10) 可直接执行的修复清单（按优先级）

**① P0 — insert.go:179 引号（一行 diff，见第 8 节）。**

**② P1 — 分区 DDL（001_core.sql 追加/替换）：**

---

# 修复优先级总表（三车道合并去重）

| 级别 | 问题 | 车道 | 修复位置 |
|---|---|---|---|
| ~~P0~~ | ~~`attrs['team]` 引号错误~~ **车道 3 误报，主会话核对源码后证伪**：单引号配对正确；已顺带改为读物化 `team` 列（消除 VARIANT 取值歧义） | 3 | insert.go ✅已修 |
| P0 | 全库无分区：百亿/天量级下 TTL/删除/查询裁剪不可用 | 1 | schema/001_core.sql |
| P1 | 并发 derive 丢失更新（两批同 trace 并发派生互相覆盖） | 2 | insert.go |
| P1 | 跨租户泄漏：SpansByTraceIDs/fillTracePreviews 未带 tenant 条件 | 2 | read_traces.go ✅已修（三车道路线图列出的两条 P0 均含此项；主会话以 P1 修复） |
| P1 | rollup DELETE+INSERT 窗口期读侧无水位栅栏（查询可能读到缺桶） | 2 | read_agg（待建）+ 水位 |
| P1 | trace_1m/metrics_1m 的 `namespace` 分组列在 Unique 表上被「后写覆盖」语义影响（同 key 重写整行） | 3 | insert.go/rollup.go |
| P1 | spans 仅 8 桶、聚合表 4 桶，百亿/天量级倾斜 | 1 | schema |
| P1 | provider 列写入的是 gen_ai_system（口径混用） | 3 | insert.go/rollup.go |
| P2 | preview N+1（fillTracePreviews 每 200 id 一次查询） | 2 | read_traces.go |
| P2 | COUNT(*) 每次列表查询全表（大窗口 90 天） | 2 | read_traces.go |
| P2 | OFFSET 深翻页（未用 keyset） | 2 | read_traces.go |
| P2 | rollup 5 表串行 DELETE+INSERT，每分钟 5×2 次往返 | 2 | rollup.go |
| P2 | session_id/agent 等 VARCHAR 长度截断（128/255） | 3 | schema |
| P2 | attrs JSON 与 VARIANT 双写口径（team 既写 VARIANT 又写列） | 3 | insert.go |
| P2 | stubs 占位接口返回 errNotImplemented，UI 全 500（预期但需门禁） | 1 | stubs.go |
| P3 | INSERT 500 行/批偏小（集群上应 ≥1000 或 Stream Load） | 2 | insert.go |
| P3 | retry 的 transient 判定靠字符串包含 | 1 | insert.go |
| P3 | where.go escapeLike 只转义 % _ \，未处理 || 与控制字符 | 1 | where.go |
| P3 | 直方图 b0 边界注释与实现一致但文档口径未写「最近秩 vs 插值」 | 3 | 文档 |
| P3 | db_test 只测 splitStatements，无 schema 就绪检查单测 | 1 | db_test.go |

> 说明：车道 3 报告其 P1×5 中含「同 span 不同 start_ms 重复」的 Unique Key 语义问题——
> 我们的写入侧 start_ms 来自 OTel，同一 span 重投 start_ms 相同，理论不触发；
> 但乱序重放（更早 start_ms 的同 span）会多一行，需在修复时把 start_ms 移出 Unique Key 或写入前归一。

---
