# Doris 作为后端存储：需求分析与任务拆解

> 状态：方案稿（未开工）。前置阅读：`storage-doris-vs-clickhouse.md`（选型与能力清单）、
> `doris-version-selection.md`（版本与本地最小配置）。
> 本文只回答两件事：**要迁什么、怎么拆**。

---

## 1. 需求澄清

「用 Doris 作为后端存储」有四种理解，范围差 5 倍，必须先钉死：

| 解释 | 范围 | 工作量 | 评价 |
|---|---|---|---|
| A. 全量替换 | 分析面 + 控制面全部表 | ≈70 人日 | 不推荐：控制面是高频小事务，Doris 无事务、点更新弱，迁了只会更差 |
| **B. 分析面替换（推荐）** | `store.Store` 的 82 个方法 / 22 张分析表 | **41 人日 + 10 POC** | 控制面已经在独立 `data/control.db`，天然边界 |
| C. 只迁明细 | spans + traces | ≈18 人日 | 聚合/评估仍在 SQLite，双库 join 做不了，最后还是要迁 |
| D. 新数据进 Doris、老数据留 SQLite | 双读 | ≈25 人日 + 长期双栈 | 双栈漂移，运维成本最高 |

**本方案选 B**，并把「告警/问题」这类低频 CRUD 作为可选的第二阶段挪回控制面（见 §4 D6）。

### 1.1 现状证据（A 级，代码）

| 事实 | 证据 |
|---|---|
| 分析面接口 **82 个方法** | `server/internal/store/store.go` `type Store interface` |
| 分析面 **22 张表** | `store/sqlite/schema.go`（另有 6 张死表：prompts/datasets/dataset_items/experiments/api_keys/tenants，零引用） |
| 控制面**已经独立** | `server/internal/control/store.go`，`data/control.db`，12 张表（prompts/datasets/experiments/evaluator_configs/settings/slos/dashboards/annotation_items/service_*/systems） |
| 存储切换点唯一 | `server/cmd/obs/main.go:openStore` + `config.Storage.Driver`（`sqlite` / `clickhouse`） |
| 没有 MySQL 驱动 | `go.mod` 只有 `modernc.org/sqlite`；Doris 走 MySQL 协议，**需要新增 `go-sql-driver/mysql`** |
| CH 实现有 4 个已知缺口 | 跨批累加丢数 / `SpanSeries` 未实现 / mutation 删除 / 门禁不等价（`storage-doris-vs-clickhouse.md` §2.5） |
| Doris 4.1.5 本地已验证 | Unique 去重、Aggregate 合并、DELETE、VARIANT 全部通过（1.4 GB 容器） |

### 1.2 目标与非目标

**目标**
1. `OBS_STORAGE=doris` 时，**82 个接口方法全部由 Doris 承载**，返回结构与 SQLite 完全一致（同一份 fixture 对账差值为 0）。
2. 写入语义满足 INV-1~5（幂等/累加/级联删除/可重放/即时可见）。
3. 单二进制、无新中间件（不引入 Flink/Kafka 依赖；`bus=memory` 仍可用）。
4. 开发机 3.5 GB 可跑「功能验证」；CI 继续用 SQLite；Doris 门禁独立 runner。
5. 切换可回滚：双写 + 影子读，回滚 ≤5 分钟。

**非目标**
- 不迁控制面（prompts/datasets/experiments/score configs/settings/SLO/标注）。
- 不做异步物化视图（2.1+ 刷新式，不满足「写入即可见」）。
- 不做多集群/存算分离（4.1 能力保留但不作为一期目标）。
- 不写 OTel exporter（应用直写，沿用现有 ingest）。
- 不维护 CH 与 Doris 双后端（CH 在 Doris 验收后下线，见 §9）。

---

## 2. 目标架构

```
OTLP ──► ingest ──► spans (Unique Key, 唯一事实源)
                     │
                     ├─(微批 MERGE)─► traces / sessions（累加派生）
                     └─(分钟批)────► metrics_1m / trace_1m / tool_1m / error_1m / edge_1m
                                        │
API ──► store.Store ──► doris.DB ───────┘
                  └──► 控制面仍走 control.DB（SQLite）
```

三条铁律：

1. **spans 是唯一事实源**。去重靠 Unique Key；所有聚合（含 traces/sessions）都必须能由 spans 重算。
2. **聚合表只从去重后的 spans 生成**（防 INV-1 重复 SUM）。
3. **没有跨表事务**。每一步都做成幂等 + 可重试；失败由补偿任务收敛（复用 `RepairGaps`/`VerifyRollup`）。

---

## 3. 关键设计决策（默认值，POC 可推翻）

| # | 决策 | 理由 | 推翻条件 |
|---|---|---|---|
| D1 | `traces`/`sessions` 用 **Unique Key + 微批 MERGE INTO 累加**（不是 Aggregate Key 明细） | 保持「一行一 trace」读模型与 82 个接口返回结构不变 | POC 测出 MERGE 在 5k/s 下锁竞争不可接受 → 退化「按 trace 从 spans 重算」 |
| D2 | 写入路径拆成「spans 幂等插入 → 异步聚合」，**同一请求内不要求 traces 可见**；读侧用 **tail 合并**（最近 N 秒未聚合 spans 现算） | Doris 无事务，强行同步会半写入 | 若 POC 证明 MERGE 延迟 <50ms，可同步 |
| D3 | 删除/保留：**按天分区 DROP PARTITION** 为主；按 trace 删除用 `DELETE FROM ... WHERE key`（MoW 支持） | 避免 mutation 语义与全表扫描 | POC 验证 DELETE 在 1 亿行表上的延迟 |
| D4 | 主键：`spans(tenant,trace_id,span_id)`、`traces(tenant,trace_id)`；分区 `PARTITION BY RANGE(start_ms)` 天级 + 动态分区 | 与现查询模式一致；按天裁剪是主要性能来源 | 租户基数过大 → 加 `tenant` 分区二级 |
| D5 | 分桶：`DISTRIBUTED BY HASH(trace_id) BUCKETS 16`（开发 8） | trace 内 span 同桶，点查/合并局部 | 倾斜监控显示热点 tenant → 改 `(tenant,trace_id)` |
| D6 | 告警/问题/审计等低频表**一期仍放 Doris**（实现成本低，避免 API 大改）；二期可挪回 control.db | 一期优先闭环 | 二期做「控制面收编」时迁 |
| D7 | 版本锁 **4.1.5**，MySQL 协议（`go-sql-driver/mysql`），DDL 内嵌二进制 | 已验证；单二进制部署 | 4.2 GA + ≥2 patch 后再评估 |

---

## 4. SQL 方言映射（SQLite → Doris）

| SQLite 写法 | 出现次数 | Doris 写法 | 风险 |
|---|---|---|---|
| `INSERT OR IGNORE` | 3 | Unique Key 直接 `INSERT`（同 key 合并） | 需确认 `INSERT IGNORE` 是否可用（POC） |
| `ON CONFLICT DO UPDATE SET x=x+excluded.x` | 16 | `MERGE INTO ... WHEN MATCHED THEN UPDATE`，或读改写 | **最高风险**，见 D1 |
| `json_extract(attrs,'$.a.b')` | 8 | `attrs['a']['b']`（VARIANT）或 `json_extract_string` | VARIANT 已在本地验证 |
| `strftime('%s',ts)` / `datetime(...,'unixepoch')` | 多处 | `unix_timestamp()` / `from_unixtime()` / `date_trunc()` | 时区必须统一 UTC |
| `GROUP_CONCAT(x, ',')` | 2 | `group_concat(x, ',')` | 顺序不保证，需 `ORDER BY` 子句验证 |
| `LIKE '%中文%'` | 36 | `LIKE`（建 NGRAM Bloom/倒排）或 `Search()` | 未命中索引 = 全扫（POC 用真实语料） |
| `AUTOINCREMENT` | eval_scores/problems 等 | 应用生成 ULID/UUID 或 `AUTO_INCREMENT` | 接口返回 id 类型不变（string） |
| `BEGIN … COMMIT`（同批 spans+traces+sessions） | 1 | 拆成幂等步骤 + 微批 | 见 D2 |
| `LIMIT ? OFFSET ?` 深翻页 | 多处 | 支持，但深 OFFSET 慢 → 改 keyset（`start_ms < ?`） | 接口需保持 `offset` 参数语义 |
| `RETURNING` | 0 | 不支持 | 无 |
| 窗口函数（p95/ntile） | 16 | 支持；精确分位用 `PERCENTILE`/`PERCENTILE_APPROX` 需分清 | **精确 p95 必须可手算**，禁用近似 |
| `PRAGMA` / `VACUUM` | 若干 | 无（Doris 自动 compaction） | `TableStats` 改为读 Doris 系统表 |

---

## 5. 数据模型（22 张表落地）

| 表 | 模型 | Key | 分区 | 说明 |
|---|---|---|---|---|
| `spans` | Unique (MoW) | `(tenant,trace_id,span_id)` | 天 | `attrs` VARIANT；`agent_id/agent_type` 落列；搜索建 NGRAM |
| `traces` | Unique | `(tenant,trace_id)` | 天 | 累加列用 MERGE；`start_ms` 为分区/排序键 |
| `sessions` | Unique | `(tenant,session_id)` | 天 | 同上 |
| `metrics_1m` | Aggregate | 维度列 | 天 | SUM 列 + 直方图桶；**只从 spans 生成** |
| `trace_1m` | Aggregate | 维度列 | 天 | 同上；`sum_dur` 支撑 trace 口径 avg |
| `tool_1m` / `error_1m` / `edge_1m` | Aggregate | 维度列 | 天 | `sample_trace` 用 REPLACE/MIN |
| `rollup_minute` | Unique | `bucket_ms` | 无 | 水位；upsert 覆盖 |
| `eval_scores` | Unique | `id`（应用生成） | 天 | 按 id 删除；`run_id` 索引 |
| `eval_runs` | Unique | `id` | 天 | 状态更新 |
| `problems` | Unique | `id` | 无 | `events` JSON 读改写 |
| `alert_rules` / `alerts` / `alert_channels` / `silences` / `alert_deliveries` | Unique | `id` | 无 | 低频 CRUD；`alert_deliveries` 可 Duplicate |
| `object_tags` | Unique | `(target_type,target_id,tag)` | 无 | 幂等插入 |
| `audit_log` | Duplicate | — | 天 | 只追加 + LIKE |
| `ai_investigations` / `ai_token_spend` | Unique/Duplicate | `id` | 天 | 追加密钥 |
| `meta` | Unique | `k` | 无 | KV upsert（水位/开关） |

> 与 `storage-doris-vs-clickhouse.md` §4 一致，无一张表需要异步 MV。

---

## 6. 不变量与写入策略（INV-1~5）

| 不变量 | 落地 | 验证 |
|---|---|---|
| INV-1 幂等 | spans Unique Key；聚合只读 spans | 同批数据投两遍，计数不变 |
| INV-2 累加 | MERGE INTO 带重试 + `meta` 水位；兜底「按 trace 重算」 | 拆 3 批投同一 trace，字段等于一次投 |
| INV-3 级联删除 | 先 spans → traces/sessions → eval_scores；失败重试；孤儿扫描补偿 | 删除中断注入后，补偿任务清零孤儿 |
| INV-4 可重放 | rollup 按 bucket 先删后插；重放同分钟结果相同 | 同一分钟重算 3 次，值一致 |
| INV-5 即时可见 | spans 立即可见；traces 微批（≤2s）；读侧 tail 合并最近 60s | 写入后 2s 内列表可见（测试断言 ≤3s） |

**微批聚合器**（进程内，无新中间件）：
- ingest 写入 spans 成功后，把 `trace_id` 放入去重队列；
- 每 500ms 或 512 个 trace 触发一次，按 trace 聚合出 `traces` 行并 MERGE；
- 连续失败 3 次 → 落 `meta` 待修复队列，由 `RepairGaps` 重算。

---

## 7. 任务拆解（WBS）

人日按 1 人计；依赖列决定并行车道。

### P0 POC（10 人日，先行，不改默认后端）

| ID | 任务 | 产出 | 验收 | 人日 |
|---|---|---|---|---|
| P0-1 | 连接与方言冒烟 | `doris` 包最小连通 + `go-sql-driver` | `SELECT 1`、DDL、建 22 表 | 0.5 |
| P0-2 | INV-1 去重 | Unique MoW 重复写 | 2 次写入=1 行，计数不变 | 0.5 |
| P0-3 | **INV-2 累加** | MERGE INTO vs 读改写压测 | 5k spans/s、P99<100ms、跨批字段正确 | 2 |
| P0-4 | rollup 重放 | 删除桶+重插 | 同分钟重算 3 次值一致 | 1 |
| P0-5 | 搜索 | `LIKE` vs NGRAM/`Search()`，1000 万行中文语料 | 命中率 100%、P95<300ms | 1.5 |
| P0-6 | 删除/保留 | DELETE by key、DROP PARTITION | 1 亿行 DELETE P95<2s；分区秒删 | 1 |
| P0-7 | 精确分位 | `PERCENTILE` vs 手算 | 与 `gt-check` 期望值逐条相等 | 1 |
| P0-8 | 备份/恢复 | 冷备 + 恢复演练 | 恢复后校验和一致 | 1 |
| P0-9 | 4.1 特有 | `Search()` 中文、`MERGE` 锁、VARIANT 导入 | 三项全部通过 | 1.5 |

**P0 退出准则（全过才进 P1）**：INV-1/2 正确；5k/s；搜索 P95<300ms；精确 p95 手算一致；删除/分区可用；备份可恢复。

### P1 骨架（3 人日）

| ID | 任务 | 产出 | 验收 | 人日 |
|---|---|---|---|---|
| P1-1 | 依赖与配置 | `go.mod` + `OBS_STORAGE=doris` + `OBS_DORIS_DSN` | `--storage=doris` 启动 | 0.5 |
| P1-2 | `doris.DB` 骨架 | `Open/Ping/Close`，连接池/重试 | 健康检查通过 | 0.5 |
| P1-3 | 方言层 | 时间/JSON/upsert/分页 helper | 单测覆盖 11 类映射 | 1 |
| P1-4 | 错误映射 | Doris 错误码 → 现有 400/404/500 语义 | 契约测试不回归 | 1 |

### P2 写入与 Rollup（6 人日）

| ID | 任务 | 产出 | 验收 | 人日 |
|---|---|---|---|---|
| P2-1 | `InsertSpans` | 分批插入 + 批内去重 + 重试 | 重复投递幂等；1 万 span 批 <2s | 2 |
| P2-2 | traces/sessions 累加 | 微批 MERGE + 水位 + 修复队列 | 跨 3 批字段等于一次投 | 2 |
| P2-3 | rollup 6 表 | 分钟批、按桶先删后插、tail | 重放 3 次一致；水位正确 | 1.5 |
| P2-4 | Prune/PruneKeep | 分区 DROP + 到期清理 | 保留策略生效；控制面不动 | 0.5 |

### P3 读-列表/详情（8 人日）

| ID | 任务 | 方法 | 验收 | 人日 |
|---|---|---|---|---|
| P3-1 | 链路列表/详情 | ListTraces/GetTrace/ListSpans/SpansByTraceIDs/TraceDistribution | 与 SQLite 逐字段一致 | 3 |
| P3-2 | 搜索/过滤 | DSL→SQL、`field=value`、LIKE/NGRAM、深翻页 keyset | 中文搜索命中；深翻页 P95<500ms | 2.5 |
| P3-3 | 拓扑/错误 | Edges/TopErrors | 与 SQLite 一致 | 1 |
| P3-4 | 会话 | ListSessions/SessionTraces | 一致 | 1 |
| P3-5 | 分面 | Facets/TracesFacets/Facet | 一致（含 `(unknown)` 规则） | 0.5 |

### P4 读-聚合（7 人日）

| ID | 任务 | 方法 | 验收 | 人日 |
|---|---|---|---|---|
| P4-1 | 概览/时序 | Overview/Series/SpanSeries | 30d 窗口 P95<1s；精确 p95 手算一致 | 2 |
| P4-2 | 分组/智能体 | Breakdown/TracesBreakdown/Agents/AgentBreakdown | Σagents=Σtraces；model 口径一致 | 2 |
| P4-3 | 应用/SLO | Applications/ObservedServiceSystems/Analytics/SLO | 字段一致 | 1.5 |
| P4-4 | 运维方法 | TableStats/Rollup/RepairGaps/RefreshRecent/BackfillErrors/RollupLag/VerifyRollup/Close | 幂等；水位正确 | 1.5 |

### P5 评估（3 人日）

`SaveEvalRun/EvalRuns/SaveEvalScores/EvalSeries/EvalSeriesByGroup/EvalScores/EvalScoresCount/ScoresForTrace/ScoresForTraces/EvalScoreByID/DeleteEvalScore/EvalStats/RecentScores/PromptUsage` —— 双跑一致，`source=human` 回写与标注队列 E2E 通过。

### P6 运维对象（5 人日）

problems（7 个方法 + 事件 JSON）、alerts（16 个方法）、AI 审计（6 个）、audit（2 个）。验收：CRUD/状态机/webhook 投递记录与 SQLite 一致。

### P7 Schema 工程（4 人日）

DDL 内嵌、版本表、动态分区、索引（NGRAM Bloom）、`schema_version` 迁移、6 张死表不迁。

### P8 等价性与性能门禁（5 人日）

| ID | 任务 | 验收 |
|---|---|---|
| P8-1 | 双跑对账器 | 同一 fixture 灌 SQLite + Doris，12 条核心查询 JSON 差值=0 |
| P8-2 | 消费者套件 | `api-ui-consumer` 91 条断言对 Doris 全绿 |
| P8-3 | 手算对账 | 复用 `gt-check` 期望值，逐字段相等 |
| P8-4 | 性能基线 | 5k/s 写入、2000 万 span 搜索、30d 概览、深翻页 |
| P8-5 | 故障注入 | 中途重启/重复投递/部分失败重试后数据自洽 |

### P9 部署与运维（3 人日）

compose profile（`doris-dev` 1.4GB / `doris-prod` FE+BE）、健康检查与启动顺序、`scripts/doris-dev.sh start|stop|status`、监控指标（BE compaction score/tablet/写入延迟）、备份恢复 runbook、升级步骤。

### P10 切换与 CH 下线（3 人日，不计入 41）

双写开关 → 影子读比对 7 天 → `OBS_STORAGE=doris` 切换 → 保留 SQLite 只读回滚 → 删除 CH 包（约 3k LOC）与 compose 段。

### 汇总

| 阶段 | 人日 |
|---|---|
| P0 POC | 10 |
| P1–P7 核心 | 36 |
| P8 门禁 | 5 |
| P9 部署 | 3 |
| **核心合计** | **41 + 10** |
| P10 切换 | 3 |
| 缓冲 25% | ~13 |
| **总计** | **≈67 人日** |

**2 人并行 ≈ 6.5–7 周**（P0 必须串行先做；P2/P3/P4 可并行，P8 依赖 P2–P6）。

---

## 8. 验收标准（可执行）

1. **功能等价**：`api-contract` + `api-ui-consumer` 91 条 + 12 条核心查询双跑差值 0。
2. **数据准确**：`gt-check` 所有手算期望值在 Doris 上逐条相等；精确 p95 不用近似函数。
3. **不变量**：INV-1~5 每条的测试都能在 Doris 后端跑通（新增 `invariants_test.go`，两个后端共用）。
4. **性能**（8 GB runner）：5k spans/s 写入 P99<100ms；2000 万 span 中文搜索 P95<300ms；30d 概览 P95<1s。
5. **可运维**：备份/恢复演练通过；分区保留生效；compaction 不落后 >10 分钟。
6. **可回滚**：切回 SQLite ≤5 分钟，且切换期间写入不丢（双写）。

---

## 9. 风险与缓解（相对选型文档新增）

| 风险 | 缓解 |
|---|---|
| 无事务导致 traces 半写 | 微批 + 幂等 MERGE + 读侧 tail + `RepairGaps` 兜底 |
| MERGE 锁竞争 | P0-3 压测；退化方案：按 trace 从 spans 重算 |
| 深翻页 OFFSET | keyset 分页（`start_ms` 游标），接口保留 offset 兼容 |
| 中文 LIKE 全扫 | NGRAM Bloom/倒排 + `Search()` POC；保留 SQLite 结果做基线 |
| 本地 3.5 GB 跑不动 | 开发/CI 用 SQLite；Doris 用 1.4GB profile 只做功能验证；性能门禁 8GB runner |
| 双栈漂移 | 双跑对账器进 CI（夜间），差值>0 即失败 |
| CH 代码腐烂 | 冻结不修；Doris 验收后整包删除，避免两套维护 |
| 48 小时无法完成切换 | 双写期保留 SQLite 全量数据；回滚只切读 |

---

## 10. 本地开发方案（3.5 GB 机器）

```bash
# 功能验证（1.4 GB，已实测全功能通过）
scripts/doris-dev.sh start     # --memory=1400m FE_HEAP=384m BE mem_limit=900M + 调优
scripts/doris-dev.sh status
scripts/doris-dev.sh stop      # 验完立刻停，别常驻

# 日常开发/CI：仍然 SQLite
./scripts/rebuild.sh
./scripts/run-all.sh --fresh
```

- **CI 不跑 Doris**（内存不够且慢）；Doris 套件放夜间 8 GB runner。
- `doris-dev` 关闭了自动 compaction/页缓存换内存，**只用于功能冒烟，所有性能数字无效**。
- 需要跑性能时用远端 Doris（19 GB 可用那台）或临时升配。

---

## 11. 建议的启动顺序

1. 先做 **P0-2/P0-3/P0-5/P0-7**（4 天，最可能否决方案的四项），其余 POC 并行补。
2. POC 全过后再动 `store.Store`，避免「边写边发现模型不对」。
3. P2 与 P3 并行（写路径 / 读列表），P4 依赖 P2 的 rollup。
4. P8 门禁先于 P10 切换；切换前必须完成一次「备份→恢复→对账」演练。

> 如果只想要最小可用：P0 + P1 + P2 + P3-1/P3-2 + P4-1/P4-2 + P8-1/P8-3 ≈ **26 人日**，
> 可先让「链路 + 概览 + 搜索」跑在 Doris 上，其余接口暂留 SQLite（混合模式），再逐步收口。
