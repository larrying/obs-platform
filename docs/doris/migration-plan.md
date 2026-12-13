# Doris 作为后端存储：需求分析与任务拆解（v2）

> v2 前提修正：**生产 Doris 集群已存在；本项目未正式上线，数据可随时删除。**
> 因此 v1 里的「迁移期/双写/影子读/回填/回滚演练」全部取消——那是给「有存量数据、有在线用户」的项目用的。
> 前置阅读：`storage-doris-vs-clickhouse.md`、`doris-version-selection.md`、`doris-poc-results.md`。
>
> **v2.1（2026-12-12）**：P0 已在本地 all-in-one 4.1.5 跑完（`scripts/test/doris-poc.sh`，全 PASS）。
> 实测修正三条设计：① MoW 表分区列必须在 UNIQUE KEY 里；② 精确 p95 用窗口法，`PERCENTILE` 是线性插值；
> ③ 本地可用地板从 1.4GB 上调到 2.1GB（FE 640m / BE 1200M）。

---

## 0. v1 → v2 改了什么

| 项 | v1 | v2 | 原因 |
|---|---|---|---|
| 切换期（P10） | 双写 → 影子读 7 天 → 切换 → 回滚预案（3 人日 + 7 天观察） | **取消** | 没有存量数据、没有在线用户；「切换」= 改一个环境变量 + 重新灌演示数据 |
| 存量迁移/回填 | 需要 | **不需要** | 数据可删，直接空库重建 |
| Schema 迁移脚本 | 版本化迁移 | **drop/recreate 即可**（保留 `schema_version` 防误建） | 无历史数据要兼容 |
| 回滚 | 切回 SQLite 只读 + 保留全量数据 | **改回 `OBS_STORAGE=sqlite` + 重新灌数据（分钟级）** | 同上 |
| POC 环境 | 本地 1.4 GB all-in-one | **优先用生产集群上的独立 POC 库**；本地只做离线兜底 | 真集群的版本/硬件/参数才有说服力 |
| 备份恢复 POC | 必做 | 交给集群团队；我们只验证「建库/建表/删表/重建」 | 数据可删 |
| 总工作量 | ≈67 人日 | **≈59 人日**（2 人约 6 周） | 省掉迁移期与迁移脚本 |

---

## 1. 需求与范围

### 1.1 要迁什么

| 层 | 内容 | 去留 |
|---|---|---|
| 分析面 | `store.Store` **82 个方法 / 22 张表**（spans/traces/sessions/rollup/eval/problems/alerts/audit/ai_*） | **迁到 Doris** |
| 控制面 | `server/internal/control`，`data/control.db` **12 张表**（prompts/datasets/experiments/score configs/settings/SLO/标注/系统注册表） | **留在 SQLite** |
| 开发/CI | 单元测试、`run-all.sh`、离线开发 | **继续用 SQLite**（Doris 不能进 3.5 GB CI） |
| ClickHouse | `server/internal/store/clickhouse`（约 3k LOC，从未上线） | **Doris POC 通过后整包删除** |

### 1.2 现状证据（A 级）

- 接口：`server/internal/store/store.go` `type Store interface` 共 **82 个方法**。
- 切换点唯一：`server/cmd/obs/main.go:openStore`（`sqlite` / `clickhouse`）。
- 控制面已独立：`server/internal/control/store.go`，默认 `data/control.db`。
- `go.mod` **没有 MySQL 驱动**，需加 `go-sql-driver/mysql`。
- CH 有 4 个已知缺口（跨批累加丢数、`SpanSeries` 未实现、mutation 删除、门禁不等价），但**不修**——Doris 验收后直接删。

### 1.3 「数据可删」带来的简化（重要）

1. 不需要双写、影子读、逐字段迁移对账、回填脚本、回滚演练。
2. 表结构可随时 `DROP TABLE` 重建；不需要兼容旧 schema 的迁移文件。
3. 测试数据用 `TRUNCATE`/删分区即可，不用写清理逻辑；`--fresh` 直接灌 Doris。
4. 演示数据、UI 套件可以直接跑在 Doris 实例上（跑脏了就重建库）。
5. **但**：集群是共享的 → 必须独立 database（如 `obs_dev`/`obs_test`/`obs_prod`）+ 最小权限账号，
   禁止对其它库做任何 DDL/DML。

---

## 2. 目标架构

```
OTLP ──► ingest ──► spans (Unique Key, 唯一事实源)
                     │
                     ├─(微批 MERGE，≤2s)─► traces / sessions（累加派生）
                     └─(分钟批)──────────► metrics_1m / trace_1m / tool_1m / error_1m / edge_1m
                                              │
API ──► store.Store ──► doris.DB ─────────────┘
                  └──► control.DB（SQLite，不变）
```

铁律：

1. **spans 是唯一事实源**，所有聚合都能由 spans 重算。
2. **聚合只从去重后的 spans 生成**（防重复 SUM）。
3. **没有跨表事务**：每步幂等 + 可重试，失败由补偿任务收敛。
4. **读侧 tail 合并**最近 60s 未聚合的 spans，保证「写完 2s 内列表可见」。

---

## 2.5 用不用 Doris 物化视图（官方文档核对，2026-12-13）

> 问题：官方说法「新版尽量使用物化视图代替 rollup」是否要求我们改设计？
> 结论：**不改**。我们读的是 3.x/4.1 官方文档（`query-acceleration/materialized-view`），
> 文档里 MV 只有两种，两者的限制都不适合我们的写入模式。

| 维度 | 同步物化视图（= 旧 rollup，单表） | 异步物化视图（2.1+ MTMV） | 我们的方案（应用层分钟批 + Aggregate Key 表） |
|---|---|---|---|
| 刷新时机 | 基表导入时同步维护 | 定时 / 触发式 / 手动 | 我们控制：每分钟，且可整桶重算 |
| 数据延迟 | 无（写完即可见） | **分钟级**（官方明确写"无法实时同步"） | 无 |
| Unique Key 基表 | **官方明说：Unique 模型上 MV 只能改列序，不能聚合** | 无此限制但延迟 | 无此问题 |
| 删除支持 | **基表条件删除受限：删除列在 MV 中存在则不能删** | 支持但要刷 MV | 无（聚合表按桶 DELETE） |
| 多表 JOIN | 不支持 | 支持 | 需要时可用（edge_1m 的 parent-child 场景） |
| 单表 MV 数量 | 多了拖慢导入 | — | 不受此限 |
| 官方推荐场景 | 单表聚合加速 | 多表 JOIN/数仓分层/湖仓 | — |
| 官方不推荐 | — | **基础表频繁更新（每分钟多次）**、**需要 1–5 分钟内实时数据的场景**、简单查询 | 我们正是这三类 |

关键引用（3.x 文档原文）：

- 同步 MV：「如果删除语句的条件列在物化视图中存在，则不能进行删除操作」「针对 Unique Key
  数据模型时，只能改变列的顺序，不能起到聚合的作用」「单表上过多的物化视图会影响导入的效率」。
- 异步 MV：「异步物化视图与基表的数据最终会保持一致，但无法实时同步」；
  使用建议的「不推荐使用场景」包括「基础表频繁更新（如每分钟多次更新）」「需要实时
  （1~5 分钟内）数据的场景」「简单查询（仅涉及单表扫描或简单过滤）」——我们的 rollup 全中。
- 另外官方也警告：不建议把所有 MV 设成高频定时刷新「类实时」，会造成资源占用、
  刷新作业竞争、频繁增删 partition/tablet 对 BE 压力大。

判断依据（不变量 INV-1~5）：我们的 rollup 必须满足「写入即可见（INV-5）」+「重复投递不重复计数
（INV-1）」+「可整桶重算/回填（INV-4）」。三种 MV 里：同步 MV 在 Unique 基表上不能聚合、
且限制 DELETE；异步 MV 延迟分钟级、明确不推荐高频更新基表——两条都直接违反 INV-1/4/5。

**结论**：官方的「尽量用 MV」是给「读多写少、多表 JOIN、能接受分钟级延迟」的数仓场景的；
我们的场景（高频更新明细 + 需要实时 + 单表聚合 + 需要删除/回填）恰好是官方列出的
**不推荐场景**。保持应用层 rollup + Aggregate Key 表。
如果未来某个**只读报表**需要多表 JOIN 聚合（比如导出分析），可以单独建异步 MV，
但绝不能作为主指标链路。

---

## 3. 关键设计决策

| # | 决策 | 理由 | 推翻条件 |
|---|---|---|---|
| D1 | `traces`/`sessions` 用 **Unique Key + 微批 `MERGE INTO` 累加** | 保持「一行一 trace」读模型，82 个接口返回结构不变 | POC 5k/s 下锁竞争不可接受 → 改「按 trace 从 spans 重算」 |
| D2 | 写入拆成「spans 幂等插入 → 异步聚合」，读侧 tail 合并 | Doris 无事务，避免半写 | MERGE 延迟 <50ms 时可同步 |
| D3 | 删除/保留：**按天分区 DROP** 为主；按 trace 删除用 `DELETE ... WHERE key` | 避免 mutation 与全表扫描 | DELETE P95 超标 |
| D4 | `spans` 唯一键 **`(tenant,trace_id,span_id,start_ms)`**（分区列必须在键里，实测约束）；`traces`/`sessions` 用**稳定 `dt` 进键**或不分区的方案待 P0-9 定 | 与现查询模式一致，按天裁剪 | 若 traces 分区导致累加多行 → 改不分区或 `dt` 首写固定 |
| D5 | `DISTRIBUTED BY HASH(trace_id) BUCKETS 16`（dev 8） | trace 内 span 同桶 | 热点 tenant 倾斜 |
| D6 | 告警/问题/审计一期仍放 Doris（低频表实现成本低） | 避免 API 大改 | 二期「控制面收编」 |
| D7 | 版本以**集群实际版本**为准（预期 4.1.x），MySQL 协议 `go-sql-driver/mysql` | 集群已存在 | 版本 <4.1 或缺 VARIANT/MERGE → 降级方案 |

---

## 4. SQL 方言映射（SQLite → Doris）

| SQLite | 次数 | Doris | 风险 |
|---|---|---|---|
| `INSERT OR IGNORE` | 3 | Unique Key 直接 `INSERT`（同 key 合并） | 需确认 `INSERT IGNORE` 可用 |
| `ON CONFLICT DO UPDATE x=x+excluded.x` | 16 | `MERGE INTO` 或读改写 | **最高风险**（D1） |
| `json_extract(attrs,'$.a.b')` | 8 | `attrs['a']['b']`（VARIANT）/ `json_extract_string` | VARIANT 本地已验证 |
| `strftime/datetime(...,'unixepoch')` | 多处 | `unix_timestamp/from_unixtime/date_trunc` | 统一 UTC |
| `GROUP_CONCAT` | 2 | `group_concat(x, ',')` | 顺序需显式 ORDER BY |
| `LIKE '%中文%'` | 36 | `LIKE` + NGRAM Bloom/倒排，或 `Search()` | 未命中索引=全扫 |
| `AUTOINCREMENT` | 若干 | 应用生成 ULID/UUID 或 `AUTO_INCREMENT` | 接口 id 类型保持 string |
| 事务（spans+traces+sessions） | 1 | 拆成幂等步骤 + 微批 | D2 |
| 深 `OFFSET` | 多处 | 支持但慢 → keyset（`start_ms < ?`） | 保持 `offset` 参数语义 |
| 窗口函数（精确 p95） | 16 | `PERCENTILE`（**禁用近似**） | 必须与手算期望值相等 |
| `PRAGMA`/`VACUUM` | 若干 | 无；`TableStats` 读系统表 | — |

---

## 5. 数据模型（22 张表）

| 表 | 模型 | Key | 分区 | 说明 |
|---|---|---|---|---|
| `spans` | Unique (MoW) | `(tenant,trace_id,span_id)` | 天 | `attrs` VARIANT；NGRAM 索引 |
| `traces` | Unique | `(tenant,trace_id)` | 天 | 累加列 MERGE |
| `sessions` | Unique | `(tenant,session_id)` | 天 | 累加列 MERGE |
| `metrics_1m` / `trace_1m` | Aggregate | 维度列 | 天 | SUM + 直方图桶；只从 spans 生成 |
| `tool_1m` / `error_1m` / `edge_1m` | Aggregate | 维度列 | 天 | `sample_trace` 用 REPLACE/MIN |
| `rollup_minute` | Unique | `bucket_ms` | 无 | 水位 |
| `eval_scores` / `eval_runs` | Unique | `id` | 天 | id 应用生成；按 id 删 |
| `problems` | Unique | `id` | 无 | events JSON 读改写 |
| `alert_rules/alerts/channels/silences/alert_deliveries` | Unique | `id` | 无 | 低频 CRUD |
| `object_tags` | Unique | `(target_type,target_id,tag)` | 无 | 幂等插入 |
| `audit_log` | Duplicate | — | 天 | 只追加 + LIKE |
| `ai_investigations` / `ai_token_spend` | Unique/Duplicate | `id` | 天 | 追加 |
| `meta` | Unique | `k` | 无 | KV（水位/开关） |

> 无一张表需要异步物化视图。

---

## 6. 不变量（INV-1~5）

| 不变量 | 落地 | 验证 |
|---|---|---|
| INV-1 幂等 | spans Unique Key；聚合只读 spans | 同批投两遍，计数不变 |
| INV-2 累加 | MERGE + 重试 + 水位；兜底「按 trace 重算」 | 同一 trace 拆 3 批，字段等于一次投 |
| INV-3 级联删除 | spans → traces/sessions → scores；失败重试 + 孤儿补偿 | 中断注入后补偿清零 |
| INV-4 可重放 | rollup 按 bucket 先删后插 | 同分钟重算 3 次一致 |
| INV-5 即时可见 | spans 即时；traces 微批 ≤2s；tail 合并 60s | 写入后 ≤3s 可见 |

---

## 7. WBS（v2）

### P0 POC（8 人日，跑在**集群的独立库**上）

| ID | 任务 | 验收 | 人日 |
|---|---|---|---|
| P0-1 | 集群准入：版本/库/账号/配额/MySQL 端口 | `SELECT 1` + 建 22 表 | 0.5 |
| P0-2 | INV-1 去重 | 同 key 写 2 次 = 1 行 | 0.5 |
| P0-3 | **INV-2 累加**（MERGE vs 读改写） | 5k spans/s、P99<100ms、跨批正确 | 2 |
| P0-4 | rollup 重放（删桶+重插） | 3 次结果一致 | 1 |
| P0-5 | 中文搜索（LIKE vs NGRAM/`Search()`） | 1000 万行命中 100%、P95<300ms | 1.5 |
| P0-6 | 删除/分区（DELETE by key、DROP PARTITION） | DELETE P95<2s；分区秒删 | 1 |
| P0-7 | **精确 p95**（`PERCENTILE` vs 手算） | 与 `gt-check` 期望值逐条相等 | 1 |
| P0-8 | 4.1 特性：VARIANT 导入、`MERGE` 锁、`Search()` 中文 | 三项通过 | 0.5 |
| P0-9 | `traces/sessions` 分区键：`dt` 进键 vs 不分区（30 天数据量） | 查询延迟与累加正确性同时满足 | 0.5（本地）/ 1（集群） |

**退出准则**：INV-1/2 正确、5k/s、搜索 P95<300ms、p95 手算一致、删除/分区可用。

**本地已跑（2026-12-12，全 PASS）**：2.1 GB 容器 + FE 640m + BE 1200M；结果与三条修正见
`doris-poc-results.md`。本地数字（700–1000 spans/s）**只证明功能，不作性能结论**。
**集群复跑**：同一脚本 `DORIS_HOST=... DORIS_USER=... DORIS_PASS=... DORIS_DB=obs_poc ./scripts/test/doris-poc.sh`。

### P1 骨架（✅ 2026-12-12 完成）

驱动 + `OBS_STORAGE=doris` + `OBS_DORIS_DSN`；`doris.DB{Open,Ping,Close,ApplySchema}`；
内嵌核心 DDL（meta/spans/traces/sessions/rollup_minute，标识符全部反引号，`namespace` 是 Doris 保留字）；
82 个接口由 `scripts/gen-doris-stubs/main.go` 生成占位实现，未实现时返回
`doris: 该接口尚未实现`（不再 panic）。

实测：`--storage=doris` 可启动、自动建表（幂等重启）、`/healthz` 200；
`/api/v1/traces` 等返回明确 500 错误。**注意：P2/P3 完成前不要在生产切 Doris。**

### P2 写入与 Rollup（6，进行中）

- ✅ `InsertSpans`：500 行/批、批内按 `(tenant,trace_id,span_id)` 去重、瞬时错误重试；
- ✅ traces/sessions **派生式重算**（不是累加）：写完 spans 后按 trace 重查、Go 内聚合、
  Unique Key 整行覆盖；重复投递不会翻倍（冒烟实测 3 span 投 2 次仍是 3）；
- ⏳ rollup 6 张表：Aggregate Key DDL 已建（`metrics_1m/trace_1m/tool_1m/error_1m/edge_1m`），
  `rollup.go` 已实现「删桶 → INSERT…SELECT → 水位」；**本地已端到端跑通**（1900m 容器、
  FE 512m、BE 1000M，并用 `OBS_DORIS_EXEC_MEM_LIMIT=64MB`/`OBS_DORIS_PARALLEL=1` 压住单查询内存），
  `metrics_1m/trace_1m/tool_1m` 均有数据；集群上仍需按生产数据量复跑；
- ⏳ Prune/PruneKeep 分区 DROP（依赖 P7 动态分区）。

### P3 读-列表/详情（8，进行中）

- ✅ `where.go`：Filter→Doris WHERE（字段/时间/文本/IN/排除；Expr/score 显式拒绝）
- ✅ `ListTraces` / `ListSpans` / `SpansByTraceIDs` / `GetTrace`：本地 API 实测返回真实 Doris 数据
- ✅ kind 过滤修复：traces 无 kind 列 → 改为 `trace_id IN (SELECT … FROM spans WHERE kind=?)`；实测不再 1105
- ✅ keyset 游标：`cursor=base64(start_ms|id)` + `(start_ms,id)` 复合条件 + tiebreaker；
  响应带 `next_cursor`（最后一页可能多给一个空页，后续用 limit+1 收敛）
- ✅ RepairGaps / 水位：`meta.rollup_watermark` 独立水位；缺口回拨；`RollupLag` 不再假健康；
  `RefreshRecent` 错误落日志；rollup 从 `wm+60s` 开始、每张表删完立刻插
- ✅ TraceDistribution（16 桶）：本地实测 200
- ✅ Edges / TopErrors：拓扑页返回 tool/model 边；错误聚类 SQL 已实现
- ✅ ListSessions / SessionTraces：namespace/service/app 通过 traces 反查，本地实测 200
- ✅ Facets / TracesFacets / Facet：span 10 字段、trace 6 字段，本地实测 200
- ⏳ 分面 outlier 标记、Facet 的 `(unknown)`/哨兵与 SQLite 细节对齐

### P4 读-聚合（7）

概览/时序/`SpanSeries`（2）、breakdown/agents（2）、应用/SLO/Analytics（1.5）、运维方法（1.5）。

### P5 评估（✅ 本地通过）

17 个 eval 方法（scores/runs/series/delete/by-id/stats/recent/prompt usage/traces-for-eval）；
本地 Doris 实测 `/evaluations/scores`、`/evaluations/series`、`/evaluations` 均 200；
`source=human` 回写与标注队列 E2E 尚待 SQLite/Doris 双跑。

### P6 运维对象（✅ 本地通过）

- problems（7）+ audit（2）：`read_problems.go`；补 `ignore_until_ms/ignore_reason`
- alerts（16）：`read_alerts.go`；补 metric/comparator/for_s/scope/channels/group_by/no_data、
  rule_name/grp/silenced/notified，规则 round-trip 实测完整
- AI 审计（6）：`read_ai.go`
- 本地实测：`/alert-rules` 种子 7 条可读、POST 自定义规则 round-trip + DELETE 200；
  `/alerts`、`/problems`、`/platform/audit`、`/ai/investigations` 均 200

### P7 Schema 工程（✅ 主体完成）

- `spans` + 5 张 `*_1m` 按天 RANGE 分区（BIGINT epoch，应用启动 `ensurePartitions` 维护 ±2/10 天；
  Doris 的 dynamic_partition 对 BIGINT 会按 YYYYMMDD 解释，不能直接用）
- `spans` 倒排索引：trace_id、name、input/output_preview、error_msg（parser=chinese）
- `Prune`（按天 DELETE 兜底）、`PruneKeep`（DROP PARTITION，dryRun）、`TableStats`（information_schema）、
  `VerifyRollup`（缺口计数）、`BackfillErrors`（空实现）
- 本地验证：obs_p7 新库建表成功、`spans` 分区创建成功；obs_p7b 因本机 Doris 内存再次崩溃，
  `tool_1m` 分区/整库新 schema 未完成端到端验证 → 集群复跑
- ✅ 对象标签 Tagger（object_tags + Add/Remove/TagsForObjects/TopTags）
- ✅ 保留完整性：`PruneKeep` 覆盖 traces/sessions/eval/audit/delivery（按时间 DELETE），
  `Prune` 同步清理 5 张 rollup/eval/audit；分区表按天 DROP
- ✅ 分区常驻维护：retention worker 每小时调用 `EnsurePartitions`
- ✅ eval_scores 补 threshold/service/agent/model/prompt_version；failedOnly/统计/趋势用真实阈值
- ✅ sessions 反范式化 namespace/env/service/app，会话过滤不再走 traces 子查询
- 待办：`traces/sessions` 分区需稳定 `dt` 列进键；TableStats 时间范围；成本行数估算；集群端到端验证

### P8 门禁（✅ 脚本就绪）

- `scripts/test/doris-dual-run.py`：同一 fixture 灌 SQLite+Doris，12 条查询逐字段对账（PASS/FAIL + 差异路径）
- 待集群环境实跑

| ID | 任务 | 验收 |
|---|---|---|
| P8-1 | 双跑对账器（测试期跑，非生产双写） | 同一 fixture 灌 SQLite + Doris，12 条核心查询差值=0 |
| P8-2 | 消费者套件 | `api-ui-consumer` 91 条对 Doris 全绿 |
| P8-3 | 手算对账 + 性能基线 | `gt-check` 逐条相等；5k/s、2000 万搜索、30d 概览 |

### P9 部署（✅ 脚本/文档就绪）

- `scripts/doris-dev.sh start|stop|status|logs`（1900m all-in-one）
- `docs/ops/deploy.md` 补 Doris 版本/最小配置/建库授权/分区保留/长跑需重启补分区/MEM_LIMIT 排查

建库/账号/配额与 secret、启动健康检查与失败降级、监控接入现有 Doris 面板（写入延迟/compaction/tablet）、`scripts/doris-dev.sh`。

### P10 CH 下线（✅ 已完成 2026-12-12）

删 `server/internal/store/clickhouse`、compose 的 CH 服务与卷、`run-all-ch.sh`、`OBS_CH_*` 配置与
`--storage=clickhouse` 路径（现返回明确中文错误）。`go build ./...` 与 `go test ./server/...` 全绿。

### 汇总（已修正 v1 的加法错误）

| 阶段 | 人日 |
|---|---|
| P0 POC | 8 |
| P1 骨架 | 3 |
| P2 写入 | 6 |
| P3 读列表 | 8 |
| P4 读聚合 | 7 |
| P5 评估 | 3 |
| P6 运维对象 | 5 |
| P7 Schema | 3 |
| P8 门禁 | 3 |
| P9 部署 | 2 |
| **核心合计** | **48** |
| P10 CH 下线 | 1 |
| 缓冲 20% | ~10 |
| **总计** | **≈59 人日** |

**2 人并行 ≈ 6 周**（P0 串行先行；P2/P3/P4 可并行；P8 依赖 P2–P6）。

**最小可用路径**：P0 + P1 + P2 + P3-1/2 + P4-1/2 + P8-1/3 ≈ **28 人日**，
先让「链路 + 概览 + 搜索」跑 Doris，其余接口暂留 SQLite（混合模式）再逐步收口。

---

## 8. 验收标准

1. **功能等价**：`api-contract` + `api-ui-consumer` 91 条 + 12 条核心查询双跑差值 0。
2. **数据准确**：`gt-check` 全部手算期望值在 Doris 上逐条相等；精确 p95 不用近似函数。
3. **不变量**：INV-1~5 测试两个后端共用（`invariants_test.go`）。
4. **性能**（生产集群）：5k spans/s 写入 P99<100ms；2000 万 span 中文搜索 P95<300ms；30d 概览 P95<1s。
5. **可运维**：`--doris-recreate` 可一键重建；分区保留生效；compaction 不落后 >10 分钟。
6. **可回滚**：改回 `OBS_STORAGE=sqlite` 并重灌数据（分钟级，无数据损失概念）。

---

## 9. 风险（v2 调整）

| 风险 | 缓解 |
|---|---|
| 共享集群资源争用（大查询打爆 BE） | 独立 database + 只读/读写分离账号 + 查询内存上限 + 错峰跑夜间套件 |
| 误操作影响其它库 | DSN 固定库名；DDL 只允许 `obs_*`；脚本禁止 `DROP DATABASE` |
| 版本/权限与预期不符 | P0-1 先做准入，拿不到 `VARIANT/MERGE/PERCENTILE` 就降级设计 |
| MERGE 锁竞争 | P0-3 压测；退化为「按 trace 从 spans 重算」 |
| 中文 LIKE 全扫 | 4.1 的 `parser=chinese` 倒排已验证可用（`unicode`/`ngram` 报错）；千万行再比 P95 |
| MoW 分区列必须在唯一键里 | 实测约束：`spans` 加 `start_ms`；`traces/sessions` 用稳定 `dt` 或不分区（P0-9） |
| 开发直连集群导致互相踩数据 | 每人/每 CI 一个 `obs_dev_<name>` 库；套件用独立库 |
| SQLite 与 Doris 双后端漂移 | 夜间在集群跑完整套件；差值为 0 才允许合并 |
| 本地 3.5 GB 跑不动 | 日常 SQLite；离线才起 1.4 GB all-in-one（只做功能冒烟） |
| 集群团队变更/升级 | 锁版本窗口；升级前跑一遍 P8 门禁 |

---

## 10. 本地开发

```bash
# 首选：连集群上的个人开发库（真实版本、真实硬件）
export OBS_STORAGE=doris
export OBS_DORIS_DSN='user:pass@tcp(<fe-host>:9030)/obs_dev_<name>?parseTime=true'
./scripts/rebuild.sh

# 离线兜底：1.4 GB all-in-one（只做功能冒烟，性能数字无效）
scripts/doris-dev.sh start|status|stop

# 日常/CI 仍 SQLite
./scripts/run-all.sh --fresh
```

约定：

- `obs_dev_*` 可随便删；`obs_test_*` 给自动化；`obs_prod` 只给部署账号。
- 所有 Doris 套件启动前先 `--doris-recreate`（数据可删，不需要清理逻辑）。
- CI 不连生产集群；Doris 门禁放夜间 runner。

---

## 11. 超大规模演进：加流式聚合后与 SigNoz 的差距评估

> 问题：加上 ingest 进程内流式聚合后，是否达到 SigNoz 的超大规模处理能力？
> 结论：**处理能力（吞吐/成本）≈ SigNoz；正确性优于 SigNoz；仍差 3 个组件**（p95 sketch、
> 查询侧成本护栏、接入侧基数治理），其中前两个决定「百亿级能不能查得动」。

### 已有基础（不用新组件就具备）

| 能力 | 现状 | 证据 |
|---|---|---|
| 分片并行写入 | 8 shard × 20000 队列，批 2000 行/500ms 双触发 | pipeline.go:267-268 |
| 磁盘背压 | 队列满落 spool、后台重放；比 SigNoz 默认（队列满丢批）更强 | pipeline.go:25-30 |
| 写入幂等 | MoW + 派生重算，重试/重放不翻倍 | insert.go 派生式 |
| 存储引擎 | Aggregate Key 导入即合并（= AggregatingMergeTree 等价） | 001_core.sql |
| 限流 | per-tenant token bucket（SigNoz 无进程级 memory_limiter） | pipeline.go:35-40 |

### 加流式聚合后（补第 1 块）

在 ingest worker 内做内存分钟桶（维度 key → cnt/errors/sum_dur/16 直方图桶），
每 30s flush 到 Aggregate 表：

- **写入侧每 span 成本：1 次 map 更新**，与 SigNoz processor 相同（省掉每分钟 5 次
  INSERT…SELECT 全分钟扫描）；
- **并发安全**：span 已按 trace_id 分 shard（pipeline.go:211），桶更新在同 shard 内
  天然无跨 shard 竞态；丢失更新窗口从「并发 derive」缩到「flush 前宕机」，由
  RefreshRecent(10) + RepairGaps 从 spans 重算兜底 → **正确性优于 SigNoz**（它没有这个兜底）；
- 内存预算：1 万活跃维度组合 × ~200B ≈ 2MB/进程，可控；超限 overflow 到 `(unknown)`，
  对齐 SigNoz 的 overflow_service 设计。

### 仍差 SigNoz 的 3 件事

| # | 差距 | SigNoz 做法 | 影响 | 我们的对策 |
|---|---|---|---|---|
| 1 | 直方图分位 sketch | quantilesState 写入（traces_migrations.go:450-496）+ 查询期 histogramQuantile | 超大规模下 p95 不能每次扫明细（30 天窗口打爆 BE） | Doris 无等价 sketch：16 直方图桶 + 桶内插值（标注 approx）；长窗口 p95 显式降级并写进 API 契约 |
| 2 | 查询成本护栏 | estimateRows + MaxScanRows（builder_query.go:601-611）+ cursor 指数时间分片（list_range.go:10-42） | 一条 90 天 × 全租户查询就能打挂 BE | P4 实现 Overview/Series 时照抄「估算→超限 400+建议」与 cursor 分页 |

### 11.1 差距 1/2 在 Doris 侧的实现方案（p95 近似 + 查询护栏）

#### 1）p95 近似：我们**已经有**这个机制，Doris 侧零新表

SQLite 后端早已是「直方图桶近似 + 短窗口精确覆盖」的双层设计（`sqlite/rollup.go`）：

- 写入：16 个直方图桶 b0..b15 随 rollup 累积（`histSelect`，sqlite/rollup.go:24-35）——Doris 侧同款 DDL 已就位；
- 查询（长窗口/rollup 路径）：`pctFromHist(counts, p)`（sqlite/rollup.go:632-674）——
  累计到目标桶后**桶内线性插值**：`lo + (hi-lo) × (target-cum)/count`；
- 查询（≤24h 短窗口）：`exactP95` 窗口函数覆盖近似值（sqlite/rollup.go:744-755）。

所以 Doris 侧只需**移植 `pctFromHist`**（纯 Go 函数，~40 行，无 SQL 改动）：
Series/Breakdown 的 rollup 路径读 `b0..b15` 求和 → Go 端插值；≤24h 仍走明细窗口法。
口径写进 API：`p95_source: exact | histogram_approx`，前端可显示「≈」。

可选增强（在桶间插值误差不可接受时再上）：
① 均匀桶加密（16 → 32/64，存储代价极低，Aggregate 表只是多几个 SUM 列）；
② log-页内非线性插值（桶宽几何递增，插值按 log 空间）；
③ `QUANTILE_STATE`（Doris 3.x+ 有此聚合状态类型）实测：若 4.1.5 的 Aggregate Key
支持 `QUANTILE_STATE` 列且可跨分区合并，则是真正的 sketch 方案——列入 POC 清单
（需验证：写入/合并/查询语法与精度），成功则替换直方图近似。
④ 尾部桶拆分：b15 溢出桶单独按 1.5 倍几何步进再拆 4 桶，专治长尾（99 分位误差）。

#### 2）查询成本护栏：三层，全在 Doris 侧可落地

| 层 | SigNoz 做法 | 我们的落地 |
|---|---|---|
| ① 执行前估算 | `EXPLAIN ESTIMATE` 拿 per-shard 扫描行数，超 MaxScanRows 直接 400（builder_query.go:306-347） | Doris 无 EXPLAIN ESTIMATE 行数：用**元数据估算**——`spans` 各分区行数从 `information_schema.partitions` 或自维护的 `meta` 行数表读，乘以过滤选择性（等值列命中=按 NDV 估算，时间窗=行数×窗宽占比）。纯 Go 实现，无 DB 往返 |
| ② 硬资源限制 | 无（估算只拒绝，不限制执行） | 每条查询连接级 `exec_mem_limit`（已有 connector 机制，db.go:58-64）+ 会话级 `query_timeout`；rollup 与用户查询分连接池 |
| ③ 时间分片 + cursor | 1h→2h→4h 指数分片，桶内 LIMIT+读丢弃补偿（list_range.go:10-42） | 列表接口 cursor=`base64(start_ms,trace_id)`，WHERE 加 `(start_ms,trace_id)<cursor` 复合谓词；超大窗口列表自动降级为「最近 N 天 + 提示」 |

护栏参数（全部可配置，默认值对齐 SigNoz 语义）：
`max_scan_rows`（默认 6000 万，SigNoz 同值）、`query_timeout`（30s）、
`list_max_days`（默认 7 天，超过强制 cursor 且禁用精确 total）、
`agg_max_days`（聚合默认 90 天）。

超限时返回 400 + 中文建议（抄 SigNoz 的 `WithSuggestions` 交互）：
「该查询预计扫描 ~N 行，超过上限 M；请缩小时间窗（当前 X 天）或加 service/namespace 过滤」。
| 3 | 接入侧基数治理 | collector 采样/过滤/高基数看门狗（writer.go:116-141，阈值 25000） | 没有它先爆的是维度组合数而不是存储 | 高基数看门狗（distinct > 25000 的 key 不进聚合维度）+ 维度上限 + overflow 桶 |

两点我们天然优于 SigNoz：**p95 口径**（最近秩精确 vs quantile 近似）与**指标-trace 单源一致性**
（他们 collector 指标与 span 表可漂移，我们同源可重放）。

### 结论

加流式聚合 = 补上「写入侧每 span O(1)」这一块，之后：

- **吞吐与写入成本**：与 SigNoz 同级（双方都是「流式聚合 + 列存 + 按天分区」）；
- **正确性**：优于 SigNoz（幂等 + 可重放 + spool 背压 + RefreshRecent 对账）；
- **查询侧**：还差 p95 sketch 与成本护栏（第 1/2 项）——只加流式聚合、不加查询护栏，
  超大规模下先崩的是查询而不是写入；
- **基数治理**：第 3 项是运维问题不是架构问题，写进部署文档即可。

一句话：**加流式聚合把「写」补齐到 SigNoz 水平；「查」还要靠 p95 降级策略 + 成本护栏
两个组件才真正对齐超大规模。**


## 11.2 术语决策：业务系统层级的命名（2026-12-13 讨论记录）

> 用户提议：把 `namespace` 改名为 `namespace`，与 OTel 标准对齐。
> **结论：采纳"挂靠标准属性"，但对外名用 `namespace` 有三处冲突风险；建议对外名
> `namespace` 与 OTel 语义做显式声明，或选 `domain`。** 下面是完整权衡记录。

### `namespace` 的利弊

利：
1. 数据来源本来就是 OTel 标准 `service.namespace`（Stable 属性，Recommended 级）——
   挂靠它比 `obs.namespace` 私有键正当；接入方零配置（很多 SDK/中间件已默认填 k8s namespace）。
2. 比 `namespace` 少撞车：`namespace` 在 OTel 里有 `gen_ai.system` / `db.system` / `rpc.system` /
   `messaging.system` 一族强保留词，且我们库里同时有 `namespace` 列与 `gen_ai_system` 列，
   字面一样含义完全不同。

弊（三处冲突，都有现成例子）：
1. **基础设施域已占用**：`GET /api/v1/infra/containers?namespace=` 是 k8s namespace
   （infra_api.go:159）——同一个平台里两个 `namespace` 含义不同（业务分组 vs K8s 命名空间）。
2. **k8s namespace 本身是 resource 属性** `k8s.namespace.name`，摄入时进了 attrs；
   用户在属性搜索里查 `k8s.namespace.name` 时会遇到"另一个 namespace"，容易混淆。
3. **OTel 官方语义是"服务名前缀"不是"业务系统"**：`service.namespace` 的 Note 原文
   （otel-go v1.40.0 attribute_group.go:14331-14350）——
   "A string value having a meaning that helps to distinguish a group of services, for example
   **the team name that owns a group of services**. `service.name` is expected to be unique
   within the same namespace."
   即官方把它定义为**服务的分组前缀**（例如团队名），不是"业务系统/产品线"这种高阶实体。
   我们把它当顶层单选维度属于**借义扩展**——可用，但要在文档里声明，不能说"与 OTel 语义一致"。

### 对照候选

| 候选 | 与 OTel 关系 | 冲突 | 结论 |
|---|---|---|---|
| `namespace`（现状） | 无标准；`obs.namespace` 私有 | `gen_ai.system` 一族撞车 | 改 |
| **`namespace`（用户提议）** | 数据源 = `service.namespace`（标准） | k8s namespace 撞车（infra 已用）；官方语义是"服务分组"非"业务系统" | 可用，需声明 |
| `domain` | 无标准锚点 | 少撞车；"业务域"贴切 | 备选 |
| `org` / `team` | `service.namespace` Note 用 team 举例 | 语义偏团队而非产品线 | 备选 |

### 落地方案（无论选哪个名）

1. **数据来源锚点不变**：`obs.namespace`（显式覆盖）> `service.namespace` > `sys`。
   改名后 `obs.namespace` 仍长期兼容（旧 agent 不用改）。
2. **迁移面**：DB 列（spans/traces/sessions/metrics_1m/trace_1m/edge_1m）、API 字段、
   URL 参数 `?namespace=`→`?namespace=`、前端 localStorage、注册表（systems → namespaces）、
   文档与 spec——一次性迁移，数据可随时重建所以无回填问题。
3. **`infra/containers?namespace=` 不动**：k8s 语义独立保留；文档里区分
   "业务 namespace（AI/链路域）" 与 "k8s namespace（基础设施域）"。
4. **注册表 id**：借机把 `ns_<sha1>` 换成 slug + aliases（改名不换 id）。
5. **OTel 语义声明**写进接入文档："本平台的 namespace 对应 service.namespace（服务分组），
   用作业务系统/产品线的顶层分组维度"。

### 决策（2026-12-13）：采纳 `namespace`，全量重命名已执行

- 用户拍板：`system` → `namespace`，包括 DB 列、API 字段/参数、前端、单测、回归脚本、文档；
  不考虑历史数据（新库直接重建）。
- 数据来源优先级维持：`obs.namespace`（显式覆盖）> `service.namespace`（OTel 标准）> `sys`；
  旧键 `obs.system` 不再消费（全量切换，无需兼容）。
- 注册表 id 前缀 `sys_` → `ns_`；API `/systems` → `/namespaces`、
  `/service-systems` → `/service-namespaces`。
- 语义声明已写入本文档：本平台的 namespace 对应 OTel `service.namespace`（服务分组），
  用作业务系统/产品线的顶层分组维度；infra 页的 k8s namespace 是另一个概念。
- 顺带修复两个真实 bug：① namespace 缓存把「name→id」与「service→namespace」共用同一个
  map 字段，导致映射表从未生效；② ingest 在映射之前就兜底「默认系统」，
  使空 namespace 永远走不到映射表。两处修复后 `namespace-check` 5/5。



### 11.3 事实核对：`gen_ai.system` 的 OTel 标准状态（2026-12-13）

> 问题：`gen_ai.system` 是不是 OTel 标准属性？
> 结论：**曾是**——`gen_ai.system` 是 GenAI 约定 v1.26–v1.36 的标准属性；
> **semconv v1.37（2025）把它改名为 `gen_ai.provider.name`**，旧名按惯例废弃。
> 我们代码里已有正确的兼容映射（otlp.go:448 注释 "pre-1.37 name of gen_ai.provider.name"），
> 与前文 §11.2 的撞车分析需要修正一处：`gen_ai.system` 现在是**废弃别名**而非现行标准，
> 但存量遥测仍在大量使用它（各 SDK 尚未跟上 v1.37），撞车问题依然成立。

证据（本地 otel-go semconv 生成代码逐版本 grep）：

| semconv 版本 | `gen_ai.system` | `gen_ai.provider.name` |
|---|---|---|
| v1.19–v1.25 | 无（GenAI 约定未入册） | 无 |
| v1.26–v1.36 | ✅ 标准属性 | 无 |
| **v1.37–v1.41** | ❌ 移除 | ✅ 标准属性 |
| v1.42+ | 无 | 无（迁出到独立 semconv 仓库） |

现行定义（v1.40.0 attribute_group.go:6555-6582）：`gen_ai.provider.name`，Enum、Recommended、
Development 稳定级，语义是"**客户端或服务端埋点所识别的 GenAI provider**"（openai/aws.bedrock/…），
并注明它可能 ≠ 实际模型供应商（OpenAI 兼容网关场景）。

对我们的影响：

1. 摄入兼容保持不变：`gen_ai.provider.name` > `gen_ai.system`（旧名）> `llm.provider`（OpenLLMetry）
   （otlp.go:343），旧 SDK 数据继续可读；
2. §11.2 的命名撞车分析修正表述：`namespace` 撞的不是"现行标准 gen_ai.system"，
   而是"**GenAI 废弃别名 gen_ai.system（存量广泛）+ db/rpc/messaging.system 一族现行标准**"；
   结论不变——`namespace` 这个词在我们平台里与观测语义重叠过多，改名收益成立；
3. 长期动作：迁移到 `namespace`/`domain` 后，暴露给用户的字段名里不再出现裸词 `namespace`，
   `gen_ai_*`（provider 列）保持 OTel 名，避免任何混淆。

---

## 12. 启动顺序

1. **P0-1** 拿集群准入（版本/DSN/配额）→ 当天可开始 P0-2/3/5/7。
2. 四项关键 POC（去重/累加/搜索/精确 p95）4 天内出结论；不过就调整设计或退回 SQLite。
3. POC 全过后再动 `store.Store`；P2 与 P3 并行，P4 依赖 P2。
4. P8 门禁 → 改 `OBS_STORAGE=doris` 部署 → 删 CH。
5. 超大规模（>10 亿/天）出现时再加流式聚合（§11），并补查询护栏。
