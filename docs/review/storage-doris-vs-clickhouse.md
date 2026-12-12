# 存储后端选型分析：Doris 替换 ClickHouse（客观评估）

> 对象：`obs-platform` 的存储层（当前默认 SQLite；ClickHouse 实现已存在但默认停用）。
> 目标问题：**是否应当用 Apache Doris 替换 ClickHouse 作为生产存储后端？**
> 方法：以本仓库真实代码为约束逐条核对，不引用未验证的基准数字；凡涉及版本差异的能力，均标注「需在目标集群验证」。
> 结论先行：**技术上可行，但不是「替换一个数据库」这么简单；在现有约束下不建议现在替换。**
> 若公司已有 Doris 集群/运维能力，或明确要求 MySQL 协议与联邦查询，Doris 是可选项，但必须先做 2 周 POC 并用本报告第 8 节的退出准则验收。

---

## 0. 结论摘要（TL;DR）

| 维度 | ClickHouse（现状实现） | Doris（拟替换） | 判断 |
|---|---|---|---|
| 写入吞吐（append-only spans） | 强项（批量 insert / async_insert） | 强项，但 Unique Key MoW 有写放大 | CH 略优 |
| OTLP 幂等去重 | ReplacingMergeTree + `FINAL` 读时去重 | Unique Key Merge-on-Write 写入即去重 | Doris 语义更直接，但写放大 |
| 跨批次聚合 upsert（traces/sessions） | **现有实现有正确性缺口**（见 §2.4） | 同样需要读-改-写或聚合键设计 | 两者都要改代码 |
| 仪表盘聚合（1 分钟 rollup） | AggregatingMergeTree + 物化视图，成熟 | Aggregate Key 表即「写入即合并」；经典 rollup MV 也在导入时增量维护 | 平手（语义能对齐，细节见 §3.3） |
| 百分位（p50/p95/p99） | `quantileExact` 状态 | `percentile`/`percentile_approx` | 平手（口径要重写） |
| 明细更新（评分/标签/告警状态/问题状态） | `ALTER TABLE … UPDATE`（mutation，重） | Unique Key 表 `UPDATE`/`DELETE`（轻量删除位图，2.0+ 需验证） | Doris 优 |
| 删除（批量删链路、保留策略） | `ALTER TABLE … DELETE`（mutation，异步且重） | `DELETE FROM … WHERE`（Unique 表）+ 分区 TTL | Doris 优 |
| 全文/子串搜索（`LIKE '%退款%'`） | 全表扫描；token bloom 对 `%x%` 无效 | 倒排索引/NGRAM bloom（版本相关） | Doris 潜在优 |
| JSON 半结构化（span attributes） | `JSON`/`String` + `JSONExtract*` | `VARIANT`（2.1+）/ `json_extract` | 平手（都要改写 8 处 `json_extract`）|
| 高并发点查（trace 详情） | 一般（`FINAL` 成本高） | 强项（点查优化/预处理） | Doris 优 |
| 大扫描聚合（跨 30 天 breakdown） | 强项 | 强项，通常略逊于 CH | CH 略优 |
| 单机资源（3.5 GB 开发机） | 容器常驻 ~700 MB（本仓实测，见 `docs/deploy.md`） | FE(Java)+BE 最低约 4–8 GB（官方建议 8/16 GB 起） | **Doris 明显更重** |
| 部署形态 | 单容器即可 | 至少 FE + BE 两个进程（生产 3FE+3BE） | CH 更简单 |
| 生态（可观测） | OTel Collector 官方 exporter、Grafana 原生、Langfuse/SigNoz 均用 CH | MySQL 协议 + Grafana 插件；无官方 OTel exporter | CH 更贴合本场景 |
| 迁移成本 | — | 新增 ~3,000 行 store 实现 + 82 个接口方法 + schema + 双跑验证 | **≈ 25–35 人日** |
| 许可 | Apache-2.0 | Apache-2.0 | 相同 |

**建议**：
1. **保持 SQLite 为默认**（本机/演示/单机），不因为要换 Doris 而改变这一点。
2. **生产后端仍优先 ClickHouse**：它与本仓库已有的 rollup、OTel、Grafana、AI 观测生态最贴合，且实现已完成 90%（差 1 个方法，见 §2.4）。
3. **只有满足以下三条之一时，才考虑 Doris**：
   - 公司已有 Doris 集群与专职运维，且要求「一个 SQL 引擎覆盖 OLAP + 报表 + 联邦查询」；
   - 需要 MySQL 协议直连做 BI/自助分析，且不愿维护第二套引擎；
   - 现有 CH 写入/更新模式（频繁 mutation 删改）已成为主要痛点，且 Doris 的 Unique Key 模型能实测解决。
4. 若决定做：**先 POC（2 周）再谈替换**，用 §8 的 12 条查询与退出准则判定，不允许「先迁移后验证」。

---

## 1. 背景与既有约束（来自仓库）

| 约束 | 事实/出处 |
|---|---|
| 默认后端是 SQLite | `docs/deploy.md`「2026-12 起：默认 SQLite」 |
| ClickHouse 曾因内存停用 | `docs/deploy.md`：3.5 GB 开发机上 CH 常驻 ~700 MB 且持续 merge，与编译/UI 回归并行会 OOM（曾杀掉 pi 进程） |
| 单二进制 + Docker Compose | 前端 embed 进 `server/web/ui`；`docker compose up` 一键起 |
| 双赛道 | AI 可观测（Langfuse 对标）+ APM/日志/指标（SigNoz 对标）；日志/指标**只查询不存储** |
| 存储接口已经抽象 | `store.Store` 接口 **82 个方法**（`server/internal/store/store.go`） |
| ClickHouse 实现已存在 | `server/internal/store/clickhouse/` **3,224 行 / 109 个方法**；DDL `schema/single.sql` 339 行 + `cluster.sql` 221 行 |
| 保留策略 | 元数据 30 天、prompt/completion 内容 7 天（`retention.metadata_days` / `content_days`） |
| 幂等要求 | OTLP 重复投递必须不重复计数（`INSERT OR IGNORE` / ReplacingMergeTree） |

> 说明：仓库早期曾删除过 Doris 接入（`885292e`）。本报告不引用旧实现，只对当前代码与需求做评估。

---

## 2. 现有存储层盘点（决定迁移成本的部分）

### 2.1 表结构（SQLite 28 张表）

- 明细：`spans`（唯一索引 dedupe）、`traces`（trace 级聚合，主键 `trace_id`）、`sessions`
- 1 分钟 rollup：`metrics_1m`（span 维度）、`trace_1m`（trace 维度）、`tool_1m`、`error_1m`、`edge_1m`（拓扑边）
- 业务对象：`eval_scores`、`eval_runs`、`prompts`、`datasets`/`dataset_items`、`experiments`、`annotations`（control 库）、`object_tags`
- 运维对象：`alert_rules`/`alerts`/`alert_channels`/`silences`/`alert_deliveries`、`problems`、`ai_investigations`、`ai_token_spend`、`api_keys`、`tenants`、`audit_log`、`meta`

### 2.2 写入路径

```
OTLP → ingest(解析/归一化) → InsertSpans(事务)
   ├─ INSERT OR IGNORE spans（幂等：重复 span 不重复计数）
   ├─ 内存聚合 traceAgg（跨 span 累加 token/错误/模型/工具）
   ├─ UPSERT traces（ON CONFLICT 累加：span_count/error_count/tokens/cost）
   └─ UPSERT sessions（同一事务内）
```
关键点：**同一 trace 的 span 可能分多个批次到达**，SQLite 通过 `ON CONFLICT DO UPDATE SET span_count = traces.span_count + excluded.span_count` 正确累加。

### 2.3 查询路径（决定了 SQL 方言改造面）

本仓库对 SQLite 特性的依赖次数（`grep` 统计）：

| 特性 | 次数 | 典型位置 | Doris 对应能力 |
|---|---|---|---|
| `json_extract`（span attributes / metadata） | 8 | `rollup.go`、`expr.go`、`analytics.go` | `json_extract` / `VARIANT` 子列（需改写） |
| `GROUP_CONCAT`（models/tools 聚合串） | 2 | `applications.go`、`rollup.go` | `group_concat`（语法近） |
| 窗口函数 `OVER (… ROW_NUMBER …)`（精确 p95） | 16 | `rollup.go`、`applications.go`、`analytics.go` | 支持（`row_number()` + 窗口），需重写提示/分页 |
| `ON CONFLICT … DO UPDATE` | 16 | `sqlite.go`（traces/sessions/eval/prompts…） | Unique Key + `INSERT … ON DUPLICATE KEY UPDATE`（MySQL 协议） |
| `INSERT OR IGNORE` | 3 | `sqlite.go` spans | Unique Key 表 + `INSERT IGNORE`（需验证） |
| `LIKE ?`（名称/预览全文搜索） | 36 | `query_traces.go`、`expr.go`、`api` 层 | `LIKE` 全扫；倒排/NGRAM 索引需建表时声明 |
| CTE（`WITH x AS …`） | 多处 | p95、funnel | 支持 |
| `EXISTS (SELECT …)`（评分过滤） | 2 | `query_traces.go`（`score:` DSL） | 支持（注意 Unique 表 delete bitmap 下的 join 性能） |

### 2.4 ClickHouse 实现现状与一个正确性缺口

- 读路径大量使用 `FINAL`（`traces FINAL`、`spans FINAL`、`problems FINAL`），在 CH 上是「读时合并」，数据量大时成本高。
- 删除走 `ALTER TABLE … DELETE`（mutation）：`Retention`、批量删链路、删评分都是异步 mutation，**与 SQLite 的同步删除语义不同**（返回后数据仍可读一段时间）。
- **跨批次聚合缺口**：`clickhouse/traces.go` 的 `upsertTraces()` 只按本批次 span 聚合后 `INSERT`，没有读旧值累加：
  ```
  span_count = a.t.SpanCount   // 仅本批
  version    = max(IngestedMs)
  ```
  同一 trace 的 span 若分两批到达，`ReplacingMergeTree(version)` 只保留「版本更高的一批」，前一批的 span 数/token/成本会丢。
  **这是现存 CH 后端的真实 bug**（SQLite 无此问题），任何替换方案都必须先修这个模式，否则 Doris 也会继承。
- `SpanSeries` 在 CH 后端未实现（`read.go:1042` 直接返回 error）——说明「双后端完全等价」这个目标本身还没达成。

> 结论：换 Doris 不是「把 CH 的 SQL 翻译一遍」，而是**重新做一遍写模型与读模型**，因为 CH 版当前既不是完全正确、也不是完全覆盖。

---

## 3. Doris 与 ClickHouse 的逐项能力对照（针对本仓库）

### 3.1 数据模型与幂等写入

| 需求 | ClickHouse 做法 | Doris 做法 | 差异与风险 |
|---|---|---|---|
| span 幂等去重（同 trace_id+span_id 重复投递） | `ReplacingMergeTree(ingested_ms)`，重复行最终合并；精确性需 `FINAL` | `UNIQUE KEY(tenant, trace_id, span_id)` + Merge-on-Write，写入即去重 | Doris 读不再需要 `FINAL`；但 MoW 每次写入维护删除位图，**高写入速率下写放大明显**（官方建议攒批，避免逐条 insert） |
| trace 级累加（跨批次） | 现有实现有缺口（§2.4） | 同样不能「后写覆盖」；需 `SELECT … FOR UPDATE` 读改写，或改为「明细表 + 查询时聚合」，或写入独立 `trace_events` 用 Aggregate Key 累加 | **两边都要改**；Doris 的 Unique Key 不支持「加法合并」 |
| 明细更新（eval_scores、tags、problems 状态） | `ALTER TABLE UPDATE`（mutation，重且异步） | Unique Key 表 `UPDATE`/`DELETE`（2.x 起基于删除位图，需确认目标版本） | Doris 明显占优 |
| 删除（保留策略、批量删链路） | `ALTER TABLE DELETE`（mutation） | `DELETE FROM … WHERE`（Unique 表）；按分区 `DROP PARTITION` | Doris 占优；但高频小批量 DELETE 也会产生大量删除版本，需 compaction 观察 |
| 乱序写入（同一 trace 的 span 迟到） | `ReplacingMergeTree(version)` 用 `ingested_ms` 兜底 | Unique Key + `sequence_col`（写入顺序列） | 语义可对齐；需要额外的 sequence 设计 |
| 事务 | 单条 INSERT 原子；无跨表事务 | 多语句事务（2.1+ 需验证）、`INSERT` label 幂等 | SQLite 的「spans+traces+sessions 同事务」在两边都无法原样保留，需要改为「先写明细、异步物化」 |

### 3.2 查询能力

| 查询形态（本仓库真实 SQL） | ClickHouse | Doris | 结论 |
|---|---|---|---|
| `SELECT … FROM trace_1m WHERE bucket_ms BETWEEN … GROUP BY …` | AggregatingMergeTree 直接读 | Aggregate Key 表直接读 | 平手 |
| 精确 p95：`ROW_NUMBER() OVER (PARTITION BY … ORDER BY duration_ms)` | 支持；大分区内存压力 | 支持；窗口算子内存也需关注 | 平手（都要限窗口） |
| `json_extract(attrs,'$.dify.app_id')` | `JSONExtractString` | `json_extract` / `VARIANT` | 语法改写，语义可行 |
| `GROUP_CONCAT(DISTINCT models)` | `groupUniqArray` + `arrayStringConcat` | `group_concat(distinct …)` | 改写 |
| `LIKE '%退款%'`（预览/名称搜索） | 全表扫（`%x%` 用不上跳数索引） | 倒排索引/NGRAM bloom（建表时声明；`%x%` 能否命中需实测） | Doris 潜在优，**必须 POC 验证** |
| `EXISTS (SELECT 1 FROM eval_scores WHERE …)`（`score:` 过滤） | 半连接，CH 支持 | 支持；Unique 表 join 需注意 delete bitmap | 平手 |
| 高并发 trace 详情（`WHERE trace_id = ?`） | 主键跳数 + `FINAL` | Unique Key 点查优化（2.1+ 预处理语句） | Doris 优 |
| 30 天全量 breakdown（`SUM/COUNT` 扫描） | 强项（向量化 + 列存） | 强项，长扫描通常略慢 | CH 略优 |
| TopN（hotspots、errors/top） | `ORDER BY … LIMIT` | 同 | 平手 |

### 3.3 物化视图 / rollup

| 方案 | ClickHouse | Doris |
|---|---|---|
| 写入即增量聚合 | `AggregatingMergeTree` + `MATERIALIZED VIEW`（本仓已用，`schema/single.sql`） | **Aggregate Key 模型本身就是写入时按 key 合并**；经典 rollup 物化视图（物化索引）也在导入时同步维护。异步 MV（2.1+）才是「定时/手动刷新」 |
| 本仓库的替代路径 | — | 应用层自己写 `metrics_1m/trace_1m/...`（SQLite 已是这么做的：`rollupMinute()`），Doris 只需作为「宽表 + 聚合键」承接；**这条路径可行且不依赖 Doris MV** |
| 查询加速（rollup index） | projection | Doris rollup / MV 查询改写（版本相关） |

#### 3.3.1 更正：Doris 的聚合模型确实能承担 rollup（上一版本表述过窄）

Doris 有**三种**与 rollup 相关的能力，容易混为一谈：

| 机制 | 语义 | 能否替代我们的 rollup |
|---|---|---|
| **Aggregate Key 表**（聚合模型） | 表定义 `SUM/MIN/MAX/REPLACE/HLL_UNION/BITMAP_UNION…`，导入时对相同 key 的行做合并 | **能**。等价于 `AggregatingMergeTree` 的「写入即合并」，延迟是导入级 |
| **经典物化视图（rollup index）** | 建表时声明的上卷视图，**导入时同步维护**，查询自动改写 | **能**（需按目标版本验证查询改写是否命中）|
| **异步物化视图**（2.1+） | 手动/定时刷新，类似「定时跑一条 INSERT SELECT」 | 不能用于「刚写入即可见」 |

因此本仓库的 `metrics_1m`（`cnt/errors/sum_dur/sum_in/sum_out/cost` + 16 个延迟直方图桶）
**完全可以**建成 Doris Aggregate Key 表，甚至可以让应用继续写「已按批次聚合的行」——
求和可交换结合，分批写与逐条写结果一致（这正是 SQLite `rollupMinute()` 的做法）。

但它**不能**替我们解决下面四件事（这些才是仍需应用层代码的部分）：

1. **去重**：聚合模型对重复 key 是「相加」，OTLP 重复投递会被**重复计数**（本仓靠 spans 的
   `INSERT OR IGNORE (trace_id, span_id)` 去重）。所以必须先落到去重层（Unique Key 明细表），
   再从去重后的数据生成 rollup；不能把原始 span 直接往聚合表里灌。
2. **精确百分位**：聚合模型只能存 `SUM` 或近似分位（`QUANTILE_UNION`/`percentile_approx`，版本相关），
   而本仓 p95 是「最近秩」精确值（`exactP95Traces` 用窗口函数）。两种做法：存 16 桶直方图（成本可控、
   与现口径一致），或小窗口回明细精算——**都需要应用层决定，不是建表能解决的**。
3. **更正/删除**：聚合模型无法「减掉」一条旧数据；误入库的 token 无法修正，保留策略与
   批量删链路需要走 `DELETE`/分区 DROP（聚合表上的 DELETE 能力需按目标版本验证）。
   本仓的 `batch.DeleteTraces` 要级联删 spans/eval_scores/annotations，**跨表删除在聚合模型下更绕**。
4. **重算/回填**：某一分钟的 rollup 算错（或改了口径）需要「先删该桶再重算」；聚合表支持
   按 key 覆盖吗？不支持减法。要么按分区/桶 DELETE 后重导，要么维护可重算的明细源。

**结论修正**：Doris 的聚合模型在「写入即聚合」上与 CH 等价，**不需要**因为 Doris 而放弃预聚合；
需要应用层保留的是「去重 → 聚合 → 精确分位/更正/回填/删除」这条链路，而不是聚合本身。

### 3.4 运维与部署

| 项 | ClickHouse | Doris |
|---|---|---|
| 进程 | 单进程（`clickhouse-server`） | FE（Java）+ BE（C++），生产建议 3FE + 3BE |
| 最小内存 | 本仓实测容器 ~700 MB（3.5 GB 机器可临时跑） | FE 官方建议 8 GB 起、BE 16 GB 起；单机 docker 体验版通常也要 4 GB+（需实测目标版本） |
| 元数据 | 本地/ ZooKeeper / Keeper | FE 元数据（BDBJE）+ 可选 Journal |
| 扩容 | 分片 + 副本（ReplicatedMergeTree） | 分区/分桶 + 副本，扩 BE 后需 rebalance |
| 备份 | `BACKUP`/`FREEZE` | `BACKUP`（2.x）/ `EXPORT` |
| 监控 | `system.*` 表丰富 | FE/BE metrics + audit log |
| 生态 | OTel Collector 官方 exporter；Grafana 官方 datasource；Langfuse/SigNoz 默认 CH | MySQL 协议（任何 MySQL 客户端）；Grafana 插件；无官方 OTel exporter（需自研或用 Stream Load/Routine Load） |

**对本项目的直接影响**：
- 开发机 3.5 GB：Doris 单机（FE+BE）大概率跑不起来；意味着**开发/演示仍只能 SQLite**，Doris 只能在有资源的测试/生产环境验证——「开发即生产同构」的收益消失。
- `docker compose up` 一键部署：要从 2 个服务（obs + ch）变成 3 个（obs + FE + BE），且 FE 需要 JVM 参数、BE 需要目录权限/内存锁配置，部署文档与 CI 复杂度上升。

---

## 4. 迁移成本估算（按本仓库代码量）

| 工作项 | 依据 | 估算 |
|---|---|---|
| Doris store 骨架（连接、Stream Load/INSERT、批量写入、错误重试） | 现有 `clickhouse/clickhouse.go` 15 个方法 | 2 人日 |
| Schema（28 张表 → Doris 模型选型：Unique/Aggregate/Duplicate + 分区 + 分桶） | `schema/single.sql` 339 行 + SQLite 28 表 | 3 人日 |
| 写入路径（spans 幂等、traces/sessions 跨批累加、rollup 写入、事务替代） | §2.4 缺口 + `rollup.go` | 4 人日 |
| 读路径平移（82 个接口方法；窗口函数/json/like/group_concat 改写） | `clickhouse` 109 方法 ≈ 3,224 行 | 8 人日 |
| 评估/告警/运维对象（eval、problems、alerts、audit、prompts、datasets） | `eval.go` 21 + `ops.go` 35 方法 | 4 人日 |
| 双后端测试（等价性套件 + `run-all-ch.sh` 类似脚本） | 现有 `schema_test.go`、`span_columns_test.go` | 3 人日 |
| 部署（docker compose、FE/BE 参数、备份、监控） | `docs/deploy.md` | 2 人日 |
| **小计** | | **≈ 26 人日** |
| 30% 风险缓冲（Doris 版本差异、性能不达标返工） | | **≈ 34 人日（约 7 周 / 1 人）** |

> 对比：把现有 CH 实现修到「完全正确 + 全覆盖」大约需要 **5–8 人日**（§2.4 的跨批聚合 + `SpanSeries` + mutation 语义对齐）。

---

## 5. 资源、成本与组织因素

| 因素 | ClickHouse | Doris |
|---|---|---|
| 机器成本（生产最小可用） | 2–3 台 8C32G 可起步 | 3FE（8C16G）+ 3BE（16C64G）为常见起点；磁盘另计 |
| 人力 | 本仓已有实现与 DDL，改动小 | 需要熟悉 Doris 数据模型/compaction/导入的工程师 |
| 公司现状 | 未知（本仓曾支持，后被停用） | 若公司已有 Doris 平台/规范，边际成本显著下降 |
| 多引擎 | CH 只做可观测 | Doris 可同时承担报表/数仓/联邦查询，**这是它最大的组织价值** |
| 许可 | Apache-2.0 | Apache-2.0（SelectDB 提供商业支持） |

**客观判断**：如果只看「这个产品需要什么」，CH 更合适；如果看「公司在用什么」，Doris 可能更合适。这两个结论并不矛盾，取决于组织约束——这正是必须先问清 §12 的原因。

---

## 6. 风险登记表

| # | 风险 | 概率 | 影响 | 缓解 |
|---|---|---|---|---|
| R1 | Doris Unique Key MoW 写放大导致 OTLP 高峰写入延迟 | 中 | 高 | 攒批（≥1k rows/批）、压测 5k spans/s、监控 compaction score |
| R2 | 开发机 3.5 GB 跑不起 FE+BE，开发/演示只能 SQLite，双后端漂移 | 高 | 中 | 明确「Doris 只在测试/生产验证」；保留 SQLite 作为默认与 CI 后端 |
| R3 | 跨批次 trace 聚合在 Doris 上同样写错（继承 §2.4 缺口） | 高 | 高 | 改为「明细 + 读时聚合」或引入聚合中间表；写等价性测试 |
| R4 | 删除/保留策略在 Doris 上产生大量删除版本，查询变慢 | 中 | 中 | 按天分区 + `DROP PARTITION` 为主，避免逐行 DELETE |
| R5 | `LIKE '%x%'` 搜索没有预期加速 | 中 | 中 | POC 建倒排/NGRAM 索引实测；不达标就接受全扫或改用预览字段前缀索引 |
| R6 | 误用**异步 MV** 做 rollup 导致「刚写入不可见」 | 中 | 中 | 用 Aggregate Key 表或经典 rollup MV（导入时同步）；异步 MV 只做离线报表 |
| R7 | 版本差异（2.0/2.1/3.0 的 VARIANT、事务、DELETE 行为） | 高 | 中 | 锁定目标版本，POC 内逐条验证 §3 的能力 |
| R8 | 生态缺口：无官方 OTel exporter，接入需自研 | 高 | 低 | OTLP 仍进 obs 应用，由应用写 Doris（不经 exporter） |
| R9 | 运维能力不足导致集群不稳（FE 元数据、compaction、副本） | 中 | 高 | 必须有 Doris 专职运维或商业支持，否则不选 |
| R10 | 迁移期间两套后端口径不一致，排障结论互相打脸 | 高 | 中 | 双跑对比套件（同数据集同查询，逐条比数），不达标不切流 |
| R11 | 生产回滚成本（切回 CH/SQLite 需要数据迁移） | 中 | 高 | 双写期 + 可回放的原始 OTLP/明细归档；切流前演练回滚 |
| R12 | 团队认知成本（Doris 数据模型与 CH 差异大） | 中 | 中 | 文档 + 2 次内部分享；代码里保留 SQLite/CH 两套可读实现 |

---

## 7. 「不换」也有代价：现状的问题清单

1. **CH 后端未完成**：`SpanSeries` 未实现、跨批聚合有缺口、mutation 删除语义与 SQLite 不一致（§2.4）。
2. **双后端漂移**：`run-all-ch.sh` 与 SQLite 套件不是同一套断言集，等价性没有 CI 门禁。
3. **SQLite 单机上限**：写入 > 数千 spans/s 或明细 > 数亿行时，`LIKE`/窗口函数会明显退化（本仓已有 90 天护栏、`clampRaw` 等补丁）。
4. **CH 在开发机不可用**：3.5 GB 限制是真实的工程约束，不解决就只能「开发 SQLite、生产 CH」。

> 因此「换 Doris」不是唯一解；把 CH 修好 + 补等价性门禁，可能是投入产出比最高的路径。

---

## 8. 如果要选 Doris：POC 设计与退出准则（必须先做）

### 8.1 数据与负载

| 项 | 建议值 |
|---|---|
| spans | 1 亿行（30 天 × 约 38 span/s ≈ 1 亿） |
| traces | 1,000 万行 |
| rollup | 30 天 × 1440 分钟 × 维度基数（约 50 万行） |
| 写入 | 5,000 spans/s 持续 30 分钟；批次 500–2,000 行 |
| 查询 | 下表 12 条，各 30 次，记录 P50/P95 |

### 8.2 必测查询（来自本仓库真实路径）

1. `/api/v1/overview?from=24h`（trace_1m 聚合）
2. `/api/v1/series?from=7d&step=5m`（分桶曲线）
3. `/api/v1/breakdown?field=model&scope=span`（span 维度聚合）
4. `/api/v1/breakdown?scope=trace&field=app`（trace 维度 + 精确 p95）
5. `/api/v1/traces?query=service:x status:error&from=7d`（列表 + 总数）
6. `/api/v1/traces/{id}`（trace 详情，点查 + span 列表）
7. `/api/v1/sessions?from=7d&app=...`（会话聚合）
8. `/api/v1/agents?from=7d`（智能体清单，distinct + p95）
9. `/api/v1/evaluations/scores?from=7d`（评分列表 + 过滤）
10. `score:` DSL（`EXISTS eval_scores` 半连接）
11. 全文搜索 `q=退款`（`LIKE '%退款%'`，验证倒排索引是否生效）
12. `/api/v1/query signal=spans groupBy=model`（span 级时序）

### 8.3 通过准则（全部满足才继续）

- 写入：5k spans/s 下 P99 写入延迟 < 2s，30 分钟内无 compaction 积压告警；
- 查询：上述 12 条 P95 均 ≤ 现 CH 同数据集的 **1.5 倍**，且第 6/8/10 条不劣于 CH；
- 正确性：与 SQLite 小数据集逐字段对账（复用 `gt-check` / `api-ui-consumer` 的断言）；
- 资源：单机 BE 内存 ≤ 8 GB 时可承载 1 亿 spans（否则部署成本翻倍）；
- 运维：一次「删 10 万条旧 trace」的保留任务在 5 分钟内完成且不影响查询。

### 8.4 明确不做的事

- 不用 Doris **异步 MV** 做实时 rollup；用 Aggregate Key 表/经典 rollup MV（§3.3.1），并保留应用层的去重、精确分位与回填逻辑；
- 不在开发机 3.5 GB 上跑 Doris 作为默认；
- 不在 POC 通过前改生产 compose/文档的默认后端。

---

## 9. 决策建议（分场景）

| 场景 | 建议 | 理由 |
|---|---|---|
| A. 只有这个产品、无既有 Doris 集群 | **保留 SQLite 默认 + 修好 CH 作为生产后端** | 投入最小（5–8 人日），生态最贴合 |
| B. 公司已有 Doris 集群/规范，要求统一引擎 | **可以选 Doris**，但按 §8 先 POC；接受「开发用 SQLite、生产用 Doris」的双栈 | 组织收益（一个引擎覆盖报表/数仓）大于技术差异 |
| C. 写入/更新以「频繁删改」为主（合规删除、标注/评分高频回写） | **Doris 更合适**（Unique Key 轻量更新/删除） | CH mutation 是已知痛点 |
| D. 需要 MySQL 协议直连做 BI/自助分析 | **Doris 更合适** | MySQL 协议 + 联邦查询 |
| E. 追求最低运维成本/单容器部署 | **CH 或 SQLite** | Doris 至少 FE+BE，资源与运维门槛更高 |
| F. 团队没有 Doris 运维经验且无商业支持 | **不要选 Doris** | 集群故障（FE 元数据/compaction）会直接打穿可观测平台 |

**综合建议（当前信息下）**：走 A；同时把「Doris POC」作为独立技术预研（2 周、1 人），产出一页对比数据；只有 POC 达标且公司层面有 Doris 运维能力时，再进入迁移。

---

## 10. 若选 Doris 的落地路线（阶段化，可回滚）

| 阶段 | 内容 | 出口条件 |
|---|---|---|
| P0（1 周） | Doris 单机（测试机 ≥16 GB）搭起来；建 `spans/traces/metrics_1m/...` DDL（Unique/Aggregate Key） | 能写入 100 万 spans 并查回 |
| P1（1 周） | 写路径：Stream Load/INSERT 批量、幂等、跨批聚合修正；rollup 写入 | 与 SQLite 对账：20 条链路/120 评分/28 表计数一致 |
| P2（2 周） | 读路径平移 82 个方法；`LIKE`/窗口/JSON 改写 | `gt-check` 50/50 在 Doris 后端通过 |
| P3（1 周） | 双跑（同一 OTLP 同时写 SQLite+CH+Doris 或离线回放），跑 §8.2 的 12 条查询 | P95 ≤ CH×1.5，结果逐字段一致 |
| P4（1 周） | 运维：分区/TTL/DELETE、备份、监控、告警 | 保留任务 5 分钟内完成、有监控看板 |
| P5（1 周） | 灰度切流（按 env/tenant 切 10%→50%→100%）+ 回滚演练 | 一周无数据口径事故 |
| 合计 | **≈ 7 周（1 人）**，若并行 2 人约 4 周 | — |

回滚方案：保留原始 OTLP 明细归档（或双写期数据），切回 CH/SQLite 时按 `trace_id` 回放；接口层通过 `storage.driver` 配置切换，无需改前端。

---

## 11. 需要先确认的问题（不做假设）

1. 公司 Doris 的**版本**（2.0 / 2.1 / 3.0）与集群规模（FE/BE 数量、内存、磁盘）？
2. 是否有**专职 Doris 运维**或 SelectDB 商业支持？SLA 是多少？
3. 生产预期的**写入速率与保留期**（spans/s、天数是 30 还是 90/180）？
4. 是否有**合规删除**需求（按用户/租户物理删除）？频率多少？
5. 是否必须使用 **MySQL 协议**（BI 直连）？现有 BI 工具清单？
6. 是否接受「开发 SQLite / 生产 Doris」的双栈（开发机无法跑 Doris）？
7. 是否允许在迁移期**双写/双跑**（额外 30–50% 存储与写入成本）？
8. 统一引擎的组织收益（报表/数仓复用）能否量化？如果只是「这个产品用」，收益不足以覆盖 7 周迁移。

---

## 附录 A：本仓库实际依赖的 SQL 能力清单（带位置）

| 能力 | 位置（示例） |
|---|---|
| 幂等写入 | `sqlite/sqlite.go`（`INSERT OR IGNORE`，3 处） |
| 累加 upsert | `sqlite/sqlite.go`（`upsertTraceSQL` 的 `span_count = traces.span_count + excluded.span_count`） |
| 精确 p95（窗口函数） | `sqlite/rollup.go` `exactP95`、`exactP95Traces`、`sqlite/analytics.go` |
| JSON 属性读取 | `sqlite/rollup.go`（`dify.app_id` 回填）、`sqlite/expr.go` |
| 聚合串 | `sqlite/applications.go`（`GROUP_CONCAT(DISTINCT models)`） |
| 全文/子串搜索 | `api/query_traces.go`（name/input_preview/output_preview 的 `LIKE`） |
| 评分过滤半连接 | `api/query_traces.go`（`score:` → `EXISTS eval_scores`） |
| 删除/保留 | `sqlite/retention.go`、`sqlite/batch.go`（`DeleteTraces` 级联 spans/eval_scores/annotations） |
| 事务（spans+traces+sessions） | `sqlite/sqlite.go` `InsertSpans` |
| 90 天护栏 / raw 回退 | `api/api.go` `parseRange`、`clampRaw` |

## 附录 B：Doris DDL 草案（示意，POC 用）

```sql
-- 明细：Unique Key 去重（写入即去重，读不需要 FINAL）
CREATE TABLE spans (
  tenant VARCHAR(64), env VARCHAR(32), trace_id VARCHAR(64), span_id VARCHAR(64),
  parent_id VARCHAR(64), session_id VARCHAR(128), user_id VARCHAR(128),
  service VARCHAR(128), agent VARCHAR(128), app VARCHAR(128), system VARCHAR(128),
  name VARCHAR(256), kind VARCHAR(32), span_kind VARCHAR(32),
  start_ms BIGINT, end_ms BIGINT, duration_ms BIGINT,
  status VARCHAR(16), error_type VARCHAR(128), error_msg VARCHAR(1024),
  model VARCHAR(128), input_tokens BIGINT, output_tokens BIGINT, cost_usd DOUBLE,
  tool_name VARCHAR(128), attrs JSON, input_preview VARCHAR(2048), output_preview VARCHAR(2048),
  ingested_ms BIGINT
)
UNIQUE KEY(tenant, trace_id, span_id)
DISTRIBUTED BY HASH(trace_id) BUCKETS 32
PARTITION BY RANGE(start_ms) ()          -- 按天分区（POC 用动态分区）
PROPERTIES (
  "enable_unique_key_merge_on_write" = "true",
  "compression" = "zstd",
  "replication_num" = "1"
);

-- rollup：Aggregate Key（写入即按 key 合并，等价于 AggregatingMergeTree；
-- 注意：数据必须先经 spans 的 Unique Key 去重，否则重复投递会被 SUM 重复计数）
CREATE TABLE metrics_1m (
  bucket_ms BIGINT, tenant VARCHAR(64), env VARCHAR(32), system VARCHAR(128),
  app VARCHAR(128), service VARCHAR(128), agent VARCHAR(128), kind VARCHAR(32),
  model VARCHAR(128), provider VARCHAR(64), prompt VARCHAR(128), status VARCHAR(16),
  cnt BIGINT SUM, errors BIGINT SUM, sum_dur BIGINT SUM,
  sum_in BIGINT SUM, sum_out BIGINT SUM, cost DOUBLE SUM,
  p50_state VARCHAR(512) REPLACE_NULL, p95_state VARCHAR(512) REPLACE_NULL
)
AGGREGATE KEY(bucket_ms, tenant, env, system, app, service, agent, kind, model, provider, prompt, status)
DISTRIBUTED BY HASH(service) BUCKETS 8
PARTITION BY RANGE(bucket_ms) ();
```
> 百分位在 Doris 用 `percentile`/`percentile_approx`；若要保持与现口径一致（最近秩），POC 阶段建议**应用层算好 p95 写进 rollup**，避免函数实现的插值差异。

## 附录 C：现状 CH 后端待修项（与本决策并行）

1. `upsertTraces` 跨批累加（`clickhouse/traces.go`）——正确性 bug；
2. `SpanSeries` 未实现（`clickhouse/read.go:1042`）；
3. mutation 删除与 SQLite 同步语义差异（`retention.go`、`batch.go`、`eval.go`）；
4. 缺「双后端等价性」CI 门禁（`run-all-ch.sh` 与主套件断言不一致）。

---

**报告结论重申**：Doris 不是「更好的 ClickHouse」，而是另一种取舍（更新/删除/MySQL 生态更强，写入放大/资源/生态更弱）。在当前仓库与部署约束下，**建议先花 5–8 人日把 CH 修到可用，并把 Doris 作为 2 周 POC 评估；只有在组织已有 Doris 能力且 POC 五条准则全部达标时，才进入 7 周迁移**。
