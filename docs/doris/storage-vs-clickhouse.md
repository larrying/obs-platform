# 存储后端选型 v2：Doris vs ClickHouse（逐表、逐方法、逐能力的重审）

> 修订原因：v1 把 Doris 的「异步物化视图」与「聚合模型 / 经典 rollup MV」混为一谈，
> 得出「Doris 没有写入即聚合能力」的错误结论。这是**能力清单不完整**导致的漏判，
> 不是笔误。本版重做了三件事：① 先列完整能力清单再下结论；② 把分析粒度下沉到
> 「表 / 接口方法 / 不变量」；③ 给每条结论标注证据等级与验证方式。
>
> 证据等级：**A** = 直接读本仓库代码可得；**B** = Doris/CH 官方文档所述、但受版本影响，
> 必须 POC 验证；**C** = 工程经验推断，仅作风险提示，不作为结论依据。

---

## 0. 结论（修订后）

**Doris 在「写入即聚合」上与 ClickHouse 等价**（Aggregate Key 模型、经典 rollup 物化视图
都是导入时合并），因此 v1 的「pre-aggregation 只有 CH 能做」是错的。修正后的真实差异是：

| 真正的差异点 | 对本案的影响 |
|---|---|
| **去重语义**：CH `ReplacingMergeTree` 读时 `FINAL` vs Doris Unique Key **写时** MoW | Doris 读更便宜，但**写放大**（删除位图）；需要 POC 量写入 P99 |
| **聚合表不能减**：两者都只能加 | 去重必须在明细层完成；**回填/更正 = 删桶重算**，两边一样 |
| **更新/删除**：CH 是 `ALTER … UPDATE/DELETE` mutation；Doris Unique Key 支持轻量 UPDATE/DELETE（版本相关） | Doris 在「评分/标签/告警状态」这类高频小更新上占优 |
| **资源与部署**：CH 单进程 ~700MB（本仓实测）；Doris FE(Java)+BE，生产 3FE+3BE | **对 3.5GB 开发机是硬伤**；开发只能继续 SQLite |
| **生态**：CH 有 OTel exporter / Grafana 原生 / Langfuse 默认；Doris 是 MySQL 协议 + BI 生态 | 可观测侧 CH 更贴合；企业报表侧 Doris 更贴合 |
| **迁移成本**：不是改 SQL，而是重做 22 张表模型 + 82 个接口方法 | ≈ 32 人日 + POC 10 人日（§9） |

**建议（不变的部分）**：现在不做替换；先把 CH 的 4 个已知缺口修掉（§2.5）。
**建议（变化的部分）**：若公司已有 Doris，Doris 的技术可行性比 v1 判断的更高——
聚合、点查、更新删除都成立；但必须按 §11 的 POC 验证 5 条退出准则，特别是
**MoW 写放大**与**聚合表 DELETE 能力**这两条。

---

## 1. 方法与边界

1. **先建能力清单**（§5，22 项），再逐项映射到本仓库用途；避免「看到某个机制就下结论」。
2. **粒度**：表（22 张在用的 analytics 表）、接口（82 个 `store.Store` 方法）、
   查询（12 条真实 API 路径）、不变量（5 条写入语义）。
3. **范围边界（v1 未说清，重要）**：
   - `store.Store` 只管**分析面**（22 张表：spans/traces/sessions/rollups/eval/problems/alerts/audit…）；
   - **控制面**是独立 SQLite 文件 `data/control.db`（`server/internal/control/store.go`，64 个方法、
     13 张表：prompts/datasets/experiments/settings/evaluator_configs/dashboards/slos/namespaces/
     annotation_items 等）。**迁移 Doris 不需要动控制面**，除非要求「所有数据进 Doris」。
   - SQLite analytics schema 里还有 6 张**死表**（`prompts/datasets/dataset_items/experiments/
     api_keys/tenants`，代码零引用）——迁移前应删除，不应作为迁移范围。
4. **不引用未验证的基准数字**；所有性能判断只给「敏感点 + 验证方法」。

---

## 2. 现状盘点（A 级证据）

### 2.1 组件与代码量

| 项 | 数值 | 出处 |
|---|---|---|
| 接口方法 | **82** | `server/internal/store/store.go` |
| 分析面在用表 | **22**（schema 28 − 6 张死表） | `sqlite/schema.go` + 全仓引用统计 |
| SQLite 实现 | 11,010 行 | `store/sqlite/*.go` |
| ClickHouse 实现 | **3,224 行 / 109 个方法** | `store/clickhouse/*.go` |
| CH DDL | single 339 行 + cluster 221 行 | `store/clickhouse/schema/` |
| 控制面 | 独立 `control.db`，64 方法 / 13 表 | `server/internal/control/store.go` |
| 保留策略 | 元数据 30 天、内容 7 天 | `config.Retention` |
| 默认后端 | SQLite | `docs/ops/deploy.md` |

### 2.2 表清单与用途（分析面 22 张）

| 表 | 角色 | 写入模式 | 读取模式 |
|---|---|---|---|
| `spans` | 明细（唯一索引 trace_id+span_id） | 只追加 + 幂等去重 | 点查/范围/JSON/LIKE |
| `traces` | trace 级聚合 | **累加 upsert**（跨批） | 列表/分面/应用清单 |
| `sessions` | 会话聚合 | 累加 upsert | 列表/详情 |
| `metrics_1m` | span 维度 1 分钟 rollup | 批处理写 | 概览/曲线/分面 |
| `trace_1m` | trace 维度 rollup | 批处理写 | 列表统计/成功率 |
| `tool_1m` / `error_1m` / `edge_1m` | 工具/错误/拓扑边 rollup | 批处理写 | Top/异常/拓扑 |
| `rollup_minute` | 水位（哪一分钟算过） | 追加 | 判断是否可走 rollup |
| `eval_scores` | 评分明细（含人工） | 追加 + 按 id 删除 | 列表/按 trace/统计 |
| `eval_runs` | 评估运行 | 追加/更新 | 列表 |
| `problems` | 异常问题 | upsert + 状态更新 + 事件追加 | 列表/详情 |
| `ai_investigations` / `ai_token_spend` | AI 助手审计/用量 | 追加 | 列表/汇总 |
| `alert_rules` / `alerts` / `alert_channels` / `silences` / `alert_deliveries` | 告警 | CRUD + 状态更新 | 列表/巡检 |
| `object_tags` | 标签（trace/prompt/…） | 幂等插入 + 删除 | 批量读/Top |
| `audit_log` | 审计 | 追加 | 列表（含 LIKE）|
| `meta` | 元数据/水位/开关 | key-value upsert | 单点 |
| （`sessions` 已在上面） | | | |

### 2.3 依赖的 SQL 能力统计（A）

| 能力 | 次数 | 代表位置 |
|---|---|---|
| `ON CONFLICT … DO UPDATE`（累加/覆盖） | 16 | `sqlite.go`（traces/sessions/eval/meta） |
| `INSERT OR IGNORE`（幂等） | 3 | `sqlite.go` spans |
| 窗口函数（精确分位） | 16 | `rollup.go` `exactP95*`、`analytics.go` |
| `json_extract`（attrs/metadata） | 8 | `rollup.go`、`expr.go`、`analytics.go` |
| `GROUP_CONCAT` | 2 | `applications.go`、`rollup.go` |
| `LIKE ?`（名称/预览/审计搜索） | 36 | `api/query_traces.go`、`expr.go`、`audit` |
| `EXISTS` 半连接（`score:` 过滤） | 2 | `api/query_traces.go` |
| 事务（spans+traces+sessions 同批） | 1 处 | `sqlite.go InsertSpans` |
| CTE | 多处 | p95/funnel |

### 2.4 rollup 机制（本仓库实现，A）

`rollupMinute()`（`rollup.go:120`）每分钟把合格明细写成 5 张 rollup 表；水位写入 `meta.rollup_watermark`；
查询侧 `canRollup(f)` 判断过滤条件能否用 rollup 维度表达，不能则回退明细（`clampRaw` 限窗口），
最近一分钟由 `appendRollupTail` 补明细。p95 在窗口 ≤24h 时用明细精确覆盖直方图插值。

> 这段机制在 Doris 上可以**原样保留**（应用层 rollup），也可以改为「Aggregate Key 表 + 导入合并」；
> 后者省代码但有 §6 的四个约束。

### 2.5 CH 现有实现的四个缺口（A）

1. **跨批聚合丢数**：`clickhouse/traces.go` `upsertTraces()` 只按本批聚合 INSERT，
   `ReplacingMergeTree(version)` 保留高版本——同 trace 分两批到达时前一批 span 数/token 丢失。
2. `SpanSeries` 未实现（`clickhouse/read.go:1042` 直接 error）。
3. 删除是 `ALTER … DELETE` mutation：`Prune`/`DeleteTraces`/`DeleteEvalScore` 返回后数据仍可读。
4. 双后端断言不等价：`run-all-ch.sh` 与主套件不是同一套断言。

> 研发判断：无论最终选 Doris 还是 CH，**1 与 2 必须先修**，否则「换库」只是把 bug 搬家。

---

## 3. 工作负载画像与容量公式（可手算）

设：
- `R` = 峰值 spans/s，`D` = 保留天数，`S` = 单 span 行宽（未压缩字节），`C` = 压缩比（实测取值）。
- 行数：`spans = R × 86400 × D`；`traces ≈ spans / 8`（本仓演示数据平均 9–14 span/链路）。
- 原始字节：`spans × S`；落盘：`× 1/C`。
- rollup 行数：`1440 × D × K`，`K` = 维度组合基数（service×model×kind×status…，实测取值）。

三档场景（仅用于讨论数量级，**取值需在 POC 实测**）：

| 场景 | R | 30 天 spans | 30 天 traces | rollup（K=2k） | 说明 |
|---|---|---|---|---|---|
| 小 | 20/s | 5,184 万 | ~650 万 | 8,640 万×? → 1440×30×2000 = 8,640 万 | 单机 SQLite/CH 均可 |
| 中 | 200/s | 5.18 亿 | ~6,500 万 | 8,640 万 | CH 舒适区；Doris 需 3BE |
| 大 | 2,000/s | 51.8 亿 | ~6.5 亿 | 8,640 万（维度基数上升） | 两者都需集群 + 冷热分层 |

**Doris 特有的写入压力公式**（B 级，需实测）：Unique Key MoW 每次导入会为「被覆盖的 key」
生成删除位图；若同一 span 重复投递率 `p`、批量 `B` 行，则额外版本数 ≈ `B×(1+p)`。
`p` 高（重试多）时，Doris 的 compaction 压力明显高于 CH 的 Replacing（后者只做后台合并、不维护逐行位图）。

---

## 4. 表级建模矩阵（若选 Doris）

| 表 | Doris 模型 | Key | 分区 | 关键风险/说明 |
|---|---|---|---|---|
| `spans` | **Unique Key (MoW)** | `(tenant, trace_id, span_id)` | 按 `start_ms` 天 | 去重靠 key；`attrs` 用 `VARIANT`/JSON；`LIKE` 搜索需倒排索引 |
| `traces` | Unique Key | `(tenant, trace_id)` | 天 | **不能累加**：跨批合并需读改写（§6）；或用 Aggregate Key + 查询时 SUM（改读模型） |
| `sessions` | Unique Key | `(tenant, session_id)` | 天 | 同上 |
| `metrics_1m` | **Aggregate Key** | 维度列 | 天 | `SUM` 列 + 16 个直方图桶；导入即合并；**必须来自去重后的数据** |
| `trace_1m` | Aggregate Key | 维度列 | 天 | 同上 |
| `tool_1m` / `error_1m` / `edge_1m` | Aggregate Key | 维度列 | 天 | `error_1m` 的 `sample_trace` 用 `REPLACE`/`MIN` |
| `rollup_minute` | Unique Key | `bucket_ms` | 无 | 水位；upsert 覆盖 |
| `eval_scores` | Unique Key（自增 id 需换） | `(id)` 或 `(run_id, trace_id, evaluator)` | 天 | `INTEGER PRIMARY KEY AUTOINCREMENT` 在 Doris 用 `AUTO_INCREMENT`（B）；删除按 id |
| `eval_runs` | Unique Key | `id` | 天 | 状态更新 |
| `problems` | Unique Key | `id` | 无/天 | 状态/指派/忽略时间更新；`events` JSON 追加（读改写） |
| `alert_*` | Unique Key | `id` | 无 | CRUD；`alert_deliveries` 追加 |
| `object_tags` | Unique Key | `(target_type,target_id,tag)` | 无 | 幂等插入（`INSERT IGNORE` 语义需验证） |
| `audit_log` | Duplicate Key（追加） | — | 天 | 只追加；LIKE 搜索 |
| `ai_*` | Duplicate/Unique | id | 天 | 追加为主 |
| `meta` | Unique Key | `k` | 无 | 单点 KV |

> 结论：**没有任何一张表必须用「异步 MV」**；rollup 用 Aggregate Key 即可，
> 明细与业务对象用 Unique Key，审计用 Duplicate Key。

---

## 5. Doris 能力清单（22 项，逐项给验证方式）

> 标记 B 的项都必须在 POC 用目标版本实测，不能凭文档下结论。

| # | 能力 | 本仓库用在哪 | 结论 | 证据/验证 |
|---|---|---|---|---|
| 1 | Aggregate Key 模型（导入合并） | 5 张 rollup | 支持 | B；POC：写两批同 key，验证 SUM 累加 |
| 2 | 经典 rollup 物化视图（导入同步维护） | 可替代 rollup 表 | 支持 | B；POC：explain 看是否命中 |
| 3 | 异步物化视图（刷新） | 不用于实时 rollup | 支持但不适用 | B |
| 4 | Unique Key Merge-on-Write | spans/traces/eval… | 支持 | B；POC：重复写入去重 + 写 P99 |
| 5 | Unique Key 部分列更新 | problems 状态、alerts 状态 | 支持（版本相关） | B |
| 6 | sequence 列（乱序写入） | 迟到 span | 支持 | B |
| 7 | UPDATE（Unique） | eval/problems/alerts | 支持（Aggregate 不支持） | B |
| 8 | DELETE（Unique） | 保留策略、批量删链路 | 支持（Delete 谓词） | B；POC：删 10 万 trace 的耗时 |
| 9 | DELETE（Aggregate/Duplicate） | rollup 重算 | 受限/需分区删 | B；POC 必须验证 |
| 10 | 动态分区 + 保留（TTL） | 30/7 天保留 | 支持 | B；确认是按分区 DROP |
| 11 | 精确/近似分位 | p95/p99 | `percentile*`；精确最近秩需应用层 | B |
| 12 | 窗口函数 | 16 处 p95/分页 | 支持 | B；大分区内存需测 |
| 13 | JSON / VARIANT | attrs、metadata | 支持 | B；`json_extract` 语法改写 |
| 14 | 倒排索引 / NGRAM bloom | `LIKE '%退款%'` | 支持（命中率需测） | B；POC 必测 `%x%` |
| 15 | `GROUP_CONCAT(DISTINCT)` | models/tools | 支持 | B |
| 16 | CTE / EXISTS 半连接 | 评分过滤 | 支持 | B |
| 17 | 多语句事务 | spans+traces+sessions | 版本相关 | B；若不支持，改「先明细后异步物化」 |
| 18 | Stream Load / Routine Load / INSERT | 写入通道 | 支持 | B |
| 19 | 点查优化（trace 详情） | `WHERE trace_id=?` | 支持（2.1+ 更强） | B |
| 20 | 备份/恢复 | 运维 | 支持 | B |
| 21 | MySQL 协议 | BI 直连 | 支持 | A/B |
| 22 | 与 OTel Collector 集成 | OTLP 入口 | **无官方 exporter** | A（生态事实）；本仓由应用写入，问题不大 |

---

## 6. 写入路径深挖：5 条不变量

| 不变量 | 语义 | SQLite 实现 | Doris 落地 | 风险 |
|---|---|---|---|---|
| INV-1 幂等 | 同一 span 重复投递不重复计数 | `INSERT OR IGNORE`（唯一索引） | spans 用 Unique Key；**聚合表必须从去重后数据生成** | 直接把原始 span 灌 Aggregate 表 → 重复 SUM（高危） |
| INV-2 累加 | 同 trace 跨批 span 合并 | `ON CONFLICT DO UPDATE SET x=x+excluded.x` | Unique Key 不能加；需 ①读改写 ②或 Aggregate Key + 查询 SUM ③或 Flink/定时合并 | 现有 CH 已在此出错（§2.5-1） |
| INV-3 级联删除 | 删 trace 同时删 spans/scores/annotations | 同库多条 DELETE（事务） | 跨表无事务；需先删子表再删主表，失败可重试（幂等） | 中途失败产生孤儿行；需补偿任务 |
| INV-4 可重放 | 同一批数据重放结果一致 | 幂等 upsert 保证 | Unique Key + sequence 保证；Aggregate 表重放会翻倍 | rollup 重放必须先删桶 |
| INV-5 即时可见 | 写入后列表/概览立刻可见 | 同步事务 | Unique 表立即可见；Aggregate 表导入后可见；异步 MV 不可 | 最近 1 分钟仍需 tail 逻辑 |

**三种「累加」方案对比**（INV-2）：

| 方案 | 写入成本 | 读成本 | 正确性 | 评价 |
|---|---|---|---|---|
| A. 读改写（SELECT 现有行 + merge + UPDATE） | 每批 1 次点查 + 1 次写 | 低 | 正确（需并发控制/重试） | 与 SQLite 语义最接近；Doris 点查强，可行 |
| B. Aggregate Key 明细（spans 按 trace 维度聚合） | 低（导入合并） | 查询需 SUM，列表页变重 | 正确（求和可交换） | 会改变读模型，与现接口返回「一行一 trace」冲突 |
| C. 异步合并任务（Flink/定时 SQL） | 低 | 低 | 最终一致（秒~分钟级） | 引入新组件，违背「单二进制」 |

> 本仓现状（SQLite）是 A；CH 实现「以为是 C 但没做」，才丢数。若迁 Doris，推荐 A（点查优势），
> 并把「同 trace 合并」做成带重试的幂等步骤。

---

## 7. 读路径深挖（12 条真实查询）

| # | 查询 | 现实现 | Doris 改写要点 | 性能敏感点 |
|---|---|---|---|---|
| 1 | `/overview` | rollup SUM + 分位覆盖 | 同（Aggregate 表） | 分位覆盖回明细的窗口 |
| 2 | `/overview series` | `trace_1m` 分桶 | 同 | 长窗口分桶数 |
| 3 | `/breakdown?field=model` | metrics_1m + kind 过滤 | 同 | 维度基数 |
| 4 | `/breakdown?scope=trace` | trace 明细窗口函数 | `row_number()` 改写 | 24h 明细扫描 |
| 5 | `/traces` 列表 | traces + LIKE + 分页 | LIKE/倒排；`ORDER BY start_ms DESC LIMIT` | 深翻页（OFFSET 大） |
| 6 | `/traces/{id}` | traces + spans 点查 | Unique Key 点查 | `FINAL` 成本在 Doris 消失 |
| 7 | `/sessions` | sessions + 反查 traces | 反查改 JOIN/EXISTS | `session_id IN (SELECT…)` |
| 8 | `/agents` | traces 聚合 + 窗口 p95 | 同 | distinct 计数 |
| 9 | `/evaluations/scores` | eval_scores + 过滤 | Unique/普通表 | 时间倒序索引 |
| 10 | `score:` 过滤 | `EXISTS eval_scores` | 半连接 | 大 trace 集合 |
| 11 | 全文搜索 | 3 列 `LIKE '%x%'` | 倒排/NGRAM（POC 验证） | 未命中索引 = 全扫 |
| 12 | `signal=spans` 时序 | metrics_1m 分桶 + 多指标 | 同 | 分组数 × 桶数 |

> 读路径整体判断：**80% 可平移**，真正要改的是 4（窗口）、5/11（搜索）、10（半连接）与分页语义。

---

## 8. 运维深挖

| 主题 | CH 现状 | Doris 需要 | 风险 |
|---|---|---|---|
| 保留 | 表 TTL + 列级 TTL（preview 7 天） | 动态分区 + `DROP PARTITION`；列级 TTL 需应用层清空 | 内容保留与元数据保留不同步 |
| 删除 | `ALTER DELETE` mutation | `DELETE FROM`（Unique）/分区删 | 聚合表删除能力（#9）待验证 |
| compaction | 后台 merge，可观测 `namespace.merges` | base/cumulative compaction；MoW 删除位图 | 写入放大/版本堆积 |
| 备份 | `BACKUP` | `BACKUP`/`EXPORT` | 恢复演练 |
| 扩容 | 加分片/副本 | 加 BE + rebalance | 数据倾斜（按 trace_id hash 可能倾斜） |
| 监控 | namespace 表 | FE/BE metrics + audit | 缺现成看板 |
| 升级 | 单二进制替换 | FE/BE 滚动升级，元数据兼容 | 版本锁定策略 |

---

## 9. 迁移成本（分组，人日）

| 组 | 方法数 | 内容 | 人日 |
|---|---|---|---|
| 写入 | 1（InsertSpans）+ rollup 6 | 幂等/累加/事务替代/rollup 写入 | 6 |
| 读-列表/详情 | 约 20 | traces/spans/sessions/facets/search | 8 |
| 读-聚合 | 约 18 | overview/series/breakdown/agents/SLO | 7 |
| 评估 | 12 | scores/runs/series/delete | 3 |
| 运维对象 | 约 20 | problems/alerts/audit/ai_*/tags | 5 |
| Schema | 22 表 | 模型/分区/索引/类型/自增 | 4 |
| 测试与双跑 | — | 等价性套件 + 基准脚本 | 5 |
| 部署/文档 | — | compose、FE/BE 参数、备份监控 | 3 |
| **核心合计** | | | **41** |
| POC（前置） | — | §11 | 10 |
| **总计（含 25% 缓冲）** | | | **≈ 64 人日（约 13 周 / 1 人，2 人约 7 周）** |

> v1 的 26 人日低估了「读路径方法数与运维对象」；本版按接口 82 个逐组重算。

---

## 10. 风险登记（20 条，摘录关键）

| # | 风险 | 概率 | 影响 | 验证/缓解 |
|---|---|---|---|---|
| R1 | MoW 写放大导致写入 P99 超标 | 中 | 高 | POC 5k/s；攒批 ≥1k |
| R2 | 聚合表无法 DELETE → 回填/更正困难 | 中 | 高 | POC 验证 #9；设计「删分区重算」 |
| R3 | INV-2 累加在 Doris 上写错 | 高 | 高 | 采用读改写方案 + 等价性测试 |
| R4 | 跨表级联删除产生孤儿 | 高 | 中 | 补偿任务 + 幂等删除 |
| R5 | LIKE 搜索未命中倒排，退化为全扫 | 中 | 中 | POC 用真实中文语料 |
| R6 | 开发机无法跑 Doris → 双栈漂移 | 高 | 中 | 固定「SQLite 开发 + Doris 测试/生产」，CI 跑 SQLite |
| R7 | 版本差异（事务/VARIANT/删除/分位） | 高 | 中 | 锁定版本；能力清单逐项打勾 |
| R8 | 无官方 OTel exporter | 高 | 低 | 应用写入，不经 exporter |
| R9 | 运维能力不足（FE 元数据/compaction） | 中 | 高 | 要么有专职，要么不选 |
| R10 | 双跑期间口径不一致 | 高 | 中 | 同数据集逐字段对账 |
| R11 | 回滚成本（数据反向迁移） | 中 | 高 | 双写 + 原始 OTLP 归档 + 演练 |
| R12 | 分桶键选择导致数据倾斜 | 中 | 中 | 按 trace_id hash + 监控 |
| R13 | 自增 id 语义差异（eval_scores id） | 中 | 低 | 改 UUID 或 Doris AUTO_INCREMENT |
| R14 | 事务缺失导致「半写入」可见 | 中 | 中 | 先写明细，物化异步；接口容忍 |
| R15 | 内存/磁盘成本超预算 | 中 | 中 | 容量公式 + 实测 |
| R16 | 团队学习曲线拖慢迭代 | 中 | 中 | 文档/分享；保留 SQLite 参考实现 |
| R17 | 动态分区配置错误导致数据可见性异常 | 低 | 高 | POC 演练 |
| R18 | 备份恢复未演练 | 中 | 高 | POC 内做一次恢复 |
| R19 | 聚合表 schema 变更（加维度）成本 | 中 | 中 | 版本化 + 重建演练 |
| R20 | 与 GitHub 上游/内部平台版本不匹配 | 低 | 中 | 版本矩阵 |

---

## 11. POC 协议（10 人日，先于任何迁移）

**数据**：1 亿 spans / 1000 万 traces / 30 天 rollup；用本仓 `demo-dataset.py` 扩参生成（保证字段分布真实：
9–14 span/链路、~5% 错误、多模型、attrs 含 dify metadata）。

**负载**：
- 写入：5,000 spans/s × 30 min，批次 500/1000/2000 三档；
- 查询：§7 的 12 条，各 30 次（含 3 次预热，取 P50/P95）；
- 并发：列表/详情 20 并发 × 5 分钟，观察 P99 与错误率。

**指标**：写入 P99、导入可见延迟、查询 P50/P95、compaction score、BE 内存峰值、磁盘放大比、
删除 10 万 trace 的耗时、备份/恢复耗时。

**正确性**：同一份数据分别进 SQLite（小样本）与 Doris，逐字段对账（复用 `gt-check` 与
`api-ui-consumer` 的断言）；对 INV-1~5 各写一个用例。

**退出准则（全部满足才继续）**：
1. 写入 P99 < 2s（5k/s）；
2. 12 条查询 P95 ≤ 现 CH 同数据 × 1.5，且 #6/#8/#10 不劣于 CH；
3. INV-1~5 全部通过；
4. 单 BE ≤ 8GB 可承载 1 亿 spans；
5. 删 10 万 trace < 5 分钟且不影响查询；
6. 备份 + 恢复到新集群可用。

**失败即停止**：任一条不满足，回到「修好 CH」路线（5–8 人日）。

---

## 12. 加权决策矩阵

权重与打分（1–5，5 最好）。两种组织前提分别打分：

| 维度 | 权重 | 无 Doris 基础：CH | 无 Doris 基础：Doris | 有 Doris 基础：CH | 有 Doris 基础：Doris |
|---|---|---|---|---|---|
| 写入吞吐/放大 | 15% | 5 | 3 | 5 | 3.5 |
| 查询性能（12 条） | 15% | 4.5 | 4 | 4.5 | 4 |
| 更新/删除能力 | 10% | 2.5 | 4.5 | 2.5 | 4.5 |
| 聚合/rollup | 10% | 5 | 4.5 | 5 | 4.5 |
| 资源与部署 | 15% | 4 | 2 | 4 | 3 |
| 生态（可观测） | 10% | 5 | 2.5 | 5 | 3 |
| 运维能力匹配 | 10% | 3 | 2 | 3 | 5 |
| 迁移成本 | 15% | 4（修 CH 即可） | 1.5 | 4 | 3 |
| **加权总分** | 100% | **4.18** | **2.96** | **4.18** | **3.55** |

> 结论：只有在「已有 Doris 基础」时 Doris 才接近 CH（3.55 vs 4.18）；没有基础时差距明显。
> 若把「统一引擎的组织收益」单独加权（本表未计入，因为它不是产品需求），结论可能反转——
> 这属于组织决策，不是技术结论。

---

## 13. 建议与路线

1. **立即**（5–8 人日）：修 CH 的 4 个缺口（跨批累加、SpanSeries、删除语义、等价性门禁）。
2. **并行**（10 人日）：按 §11 做 Doris POC（独立环境，不动默认后端）。
3. **决策门**：POC 六条准则全过 + 组织确认「Doris 有运维/SLA」→ 进入迁移（§9，≈41 人日）；
   否则维持 CH。
4. **无论选谁**：保留应用层 rollup 与「明细去重 → 聚合」链路；把 INV-1~5 写成测试，
   作为后端实现的准入条件。

---

## 附录 A：82 个接口方法 → 能力依赖（分组）

| 组 | 方法 | 依赖能力 | Doris 影响 |
|---|---|---|---|
| 写入 | InsertSpans | 事务、幂等、累加 | 需重构（§6） |
| 链路 | ListTraces/GetTrace/ListSpans/SpansByTraceIDs/TraceDistribution | 点查、LIKE、窗口 | 低 |
| 聚合 | Overview/Series/Breakdown/TracesBreakdown/SpanSeries/Agents/AgentBreakdown/Facets/TracesFacets/Facet/Analytics/SLO/Applications/ObservedServiceSystems | rollup、窗口、distinct、JSON | 中 |
| 会话 | ListSessions/SessionTraces | 反查、聚合 | 低 |
| 评估 | SaveEvalRun/EvalRuns/SaveEvalScores/EvalSeries*/EvalScores*/ScoresForTrace/EvalScoreByID/DeleteEvalScore/EvalStats/RecentScores/TracesForEval* | 追加、按 id 删、时间索引 | 低 |
| 告警/问题 | AlertRules*/Alerts*/Channels*/Silences*/SaveWebhookDelivery/ListWebhookDeliveries/UpsertProblem/SetProblem*/AppendProblemEvent/CloseStaleProblems | CRUD、状态更新、事件追加 | 中（更新语义） |
| 运维 | Prune/PruneKeep/Rollup/RepairGaps/RefreshRecent/BackfillErrors/RollupLag/VerifyRollup | 批量删、批处理 | 中（删除能力） |
| AI 审计 | SaveAIInvestigation/GetAIInvestigation/ListAIInvestigations/RecordAITokenSpend/AITokenSpendByCaller/AIQualityStats | 追加、聚合 | 低 |
| 其他 | AppendAudit/AuditLog/TableStats/Close | 追加、系统表 | 低 |

## 附录 B：DDL 草案（关键 4 张）

```sql
-- 1) 明细去重层
CREATE TABLE spans (
  tenant VARCHAR(64), env VARCHAR(32), trace_id VARCHAR(64), span_id VARCHAR(64),
  parent_id VARCHAR(64), session_id VARCHAR(128), user_id VARCHAR(128),
  service VARCHAR(128), agent VARCHAR(128), agent_id VARCHAR(64), agent_type VARCHAR(32),
  app VARCHAR(128), namespace VARCHAR(128), name VARCHAR(256), kind VARCHAR(32),
  start_ms BIGINT, end_ms BIGINT, duration_ms BIGINT, status VARCHAR(16),
  model VARCHAR(128), input_tokens BIGINT, output_tokens BIGINT, cost_usd DOUBLE,
  tool_name VARCHAR(128), attrs JSON, input_preview VARCHAR(2048), output_preview VARCHAR(2048),
  ingested_ms BIGINT
)
UNIQUE KEY(tenant, trace_id, span_id)
PARTITION BY RANGE(start_ms) ()
DISTRIBUTED BY HASH(trace_id) BUCKETS 32
PROPERTIES ("enable_unique_key_merge_on_write"="true", "compression"="zstd", "replication_num"="1");

-- 2) rollup（写入即合并；只接受去重后的数据）
CREATE TABLE metrics_1m (
  bucket_ms BIGINT, tenant VARCHAR(64), env VARCHAR(32), namespace VARCHAR(128), app VARCHAR(128),
  service VARCHAR(128), agent VARCHAR(128), kind VARCHAR(32), model VARCHAR(128),
  provider VARCHAR(64), prompt VARCHAR(128), status VARCHAR(16),
  cnt BIGINT SUM, errors BIGINT SUM, sum_dur BIGINT SUM,
  sum_in BIGINT SUM, sum_out BIGINT SUM, cost DOUBLE SUM,
  h0 BIGINT SUM, h1 BIGINT SUM, h2 BIGINT SUM, h3 BIGINT SUM
  -- … 16 个直方图桶，与 SQLite 同口径；p95 由桶计算，避免 percentile 插值差异
)
AGGREGATE KEY(bucket_ms, tenant, env, namespace, app, service, agent, kind, model, provider, prompt, status)
PARTITION BY RANGE(bucket_ms) ()
DISTRIBUTED BY HASH(service) BUCKETS 8;

-- 3) trace 聚合（Unique Key 不能累加 → 采用读改写，见 §6 方案 A）
CREATE TABLE traces (
  tenant VARCHAR(64), trace_id VARCHAR(64), env VARCHAR(32), namespace VARCHAR(128),
  service VARCHAR(128), agent VARCHAR(128), app VARCHAR(128), name VARCHAR(256),
  session_id VARCHAR(128), user_id VARCHAR(128),
  start_ms BIGINT, end_ms BIGINT, duration_ms BIGINT,
  span_count BIGINT, error_count BIGINT, input_tokens BIGINT, output_tokens BIGINT,
  cost_usd DOUBLE, status VARCHAR(16), models VARCHAR(512), tools VARCHAR(512), version BIGINT
)
UNIQUE KEY(tenant, trace_id) DISTRIBUTED BY HASH(trace_id) BUCKETS 16
PROPERTIES ("enable_unique_key_merge_on_write"="true");

-- 4) 评分（删除按 id；id 改 AUTO_INCREMENT 或 UUID）
CREATE TABLE eval_scores (
  id BIGINT AUTO_INCREMENT, run_id VARCHAR(64), trace_id VARCHAR(64), span_id VARCHAR(64),
  evaluator VARCHAR(64), score DOUBLE, label VARCHAR(64), reasoning VARCHAR(4096),
  source VARCHAR(16), ts_ms BIGINT, app VARCHAR(128), namespace VARCHAR(128), service VARCHAR(128)
)
UNIQUE KEY(id) DISTRIBUTED BY HASH(trace_id) BUCKETS 16;
```

## 附录 C：本次修订记录（v1 → v2）

| v1 错误 | 事实 | 影响 |
|---|---|---|
| 「Doris 没有写入即聚合，只有异步 MV」 | Aggregate Key 模型与经典 rollup MV 都是导入时合并 | 结论从「聚合能力不足」改为「聚合能力等价，风险在写放大与删除」 |
| 未区分分析面（22 表/82 方法）与控制面（13 表/64 方法、独立 control.db） | 迁移只需分析面 | 成本从「整个产品」收敛到「分析面」 |
| 成本 26 人日 | 漏算读路径方法数与运维对象 | 修正为 41 人日核心 + 10 人日 POC |
| 未列能力清单 | 导致漏判 | 本版 §5 固化为 22 项，每项给验证方式 |
| 未给不变量 | 幂等/累加/级联删除/重放/可见性未建模 | 本版 §6 固化为 INV-1~5，作为准入测试 |
