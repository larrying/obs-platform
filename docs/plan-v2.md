# agentobs 迁入方案 v2（经两路 reviewer 修正）

输入：`docs/plan-agentobs-migration.md`（v1，已被驳回部分结论）
审查：`.pi/artifacts/review-plan-arch.md`（BLOCK）、`review-plan-product.md`（修改后采纳）

## 1. 事实修正（v1 的数字有错）

| 项 | v1 | 实测 | 结论 |
|---|---|---|---|
| 后端总行数 | 20,235 | **20,311** | 可用 |
| `internal/api` | 6,870（34%） | **6,894（33.9%）** | 比例成立，但**结论错**（见 §2） |
| `internal/store` | 7,095 | **7,113**（含 CH 2,370） | 可用 |
| 表数 | 26 | **25（+control 3 = 28）** | v1 错 |
| O1 迁移面 | 「约 11k 行」 | **8,987 行**（去掉 CH 后 6,617） | v1 高估 2–4k |
| 「2GB 上限」 | 当作 SQLite 库上限 | 其实是 `spool_max_mb=2048`（config.go:219） | **v1 张冠李戴**，SQLite 无 2GB 硬限 |

## 2. 被驳回的两个结论

**① 「砍 /api/v1 省 6.9k 行」— 错。**
6,894 行里约 **4,506 行**是 alert/eval/control/ai/rootcause/hotspots/exceptions/servicemap/baseline/platform 的 HTTP 壳，**业务逻辑写在 handler 里，删=重写**。真正只有 v1 形状的约 **950 行**（handlers.go 644 + problem_detail 308）。
且与 `migration-from-agentobs.md` §4「灰度期必须保留 /api/v1」正面冲突，而 O0 的唯一集成面就是 /api/v1。
→ 改为：**把 handler 逻辑抽成 `server/service/*`，HTTP 层重写**；不删逻辑，只换壳。

**② 「先 O0 再 O1」— 方向对，起点错。**
- `DataSource.origin` **代码里根本不存在**（types.ts 只有 `source: 'prometheus'`），所以 O0 不是「验证抽象」，而是「先设计抽象 + 写第一个 BFF + 代理一层 legacy JSON」。
- 评审要的是**功能面广度**，而 Agent 域在你们环境里覆盖 **0/6 领域轴**（没有 LLM 应用在生产跑）；Prom 覆盖 3 个领域轴且是「全靠它」的信号。
- v1 把「覆盖面最大」的 S1 排在 S0 之后，自相矛盾。

## 3. 工期（reviewer 重算，v1 严重低估）

| 方案 | v1 估计 | 实测估算 | 主要漏项 |
|---|---|---|---|
| O0 | 3–5 天 | **11–14 人日** | 后端骨架+凭据/部署 2–3；代理 10 条路由 2；DataSource 改 async+三态并修 A1–A8 3–4；Agent 4 个页面 3；演练/文档 1–2 |
| O1 | 5–7 天 + 2 天 | **21–25 人日** | source 进 PK 并重建 traces/sessions 3–4；15 个端点等价 4–6；alert/analyzer/ai 抽成 service 3–5；契约测试 3；双跑 5；回滚演练 1–2 |

**总盘 16–19 周**，而 1 人 6 周有效容量≈25 人日 → 原计划必然崩。

## 4. 技术陷阱（v1 只有 3 条，实际 9 条）

1. **聚合双计（最危险）**：spans 靠 `INSERT OR IGNORE` 去重，但 traces/sessions 的 upsert **无条件累加** span_count/error_count/tokens/cost（sqlite.go:186-190、217-221）→ 重投或双采集器会把错误率/成本算高。**给唯一键加 source 反而更糟**：两行都留，却仍聚到同一 trace_id。
2. **存量历史会被自动删**：retention 默认 30/7、Prune 每小时跑、archive 未实现 → 导入后第一小时，30 天前 span 被删、7 天前 attrs 被清空。**迁移前必须先改 retention**。
3. **加列不会自动发生**：schema 全是 `CREATE TABLE IF NOT EXISTS`，只有 alert/problem 两个列迁移助手 → 新库通、存量库炸。
4. **schema_version 变更会 DROP rollup 并删 watermark**，随后 24h 查询**静默**退到 raw（Series 2h / Breakdown 6h），不报错、窗口悄悄变短。
5. 时间单位：全链路 ms，OTLP ns 直接整除 → 亚毫秒 span 变 0ms；缺 StartMs 会被替换成入库时间。
6. 端口：gRPC :4317 / HTTP :4318，O0→O1 期间两进程不能同机同端口，「5 分钟回滚」只能靠 LB/DNS。
7. `/v1/logs|metrics` 已注册但恒 501，对只配一个 endpoint 的 SDK 是硬失败。
8. 半成品会被继承：tenants 表零 SQL 引用、auth 默认 none、无资源级 ACL、凭据只有 env 拼接。
9. `PRAGMA incremental_vacuum` 在未开 auto_vacuum 的库上无效 → prune 后 1.99GB 文件不缩小。

## 5. 前置顺序（v1 自相矛盾，已修正）

v1 写「唯一键加 source」+「Store 冻结」，但 `GetTrace/SessionTraces/SpansByTraceIDs` 都无 source 参数、traces PK 就是 trace_id → **冻结=焊死错契约**。

正确顺序：① source 进 PK/索引（含 Store 签名）→ ② 存量库列迁移助手 → ③ 迁移前调 retention → ④ rollup key 加 source → ⑤ 最后才是「Store 冻结在 local 语义」。

## 6. 修正后的执行顺序

| 阶段 | 内容 | 工期 | 为什么这个顺序 |
|---|---|---|---|
| **P0 可评审包**（改自产品 reviewer 建议） | 补 **看板页 + 告警/Monitors 页**（dd-pages 的 P1-4/P1-5，现为 Todo/无路由）+ 修完前端复审 A1–A8 | 3–4 天 | 评审要广度；这两页是评审最可能问到的空档；同时把「评审」本身排进计划（v1 为 0 人日） |
| **P1 评审会** | 拿 10 页 mock 定「保留/深入/砍」+ 代价标签 | 0.5 天 | 决定后面所有排期，先于任何建设 |
| **P2 单源联邦（Prom）** | 只做 Prometheus 代理 + 中间件/DB/主机三页接真数据 | 4–5 天 | ROI 最高（3 个领域轴），且一个适配器验证 federation 抽象 |
| **P3 SW 链路** | SkyWalking GraphQL → 服务详情闭环 | 4–5 天 | 应用域权重最高 |
| **P4 日志** | 先 Doris（SQL 下推），ES 延后 | 3 天 | 双写先接一条，避免一次性上两个 adapter |
| **P5 agentobs 决策** | 按评审结论：若保留 → 做 O0（11–14 人日）；若不保留 → 只留 PLACEHOLDER | 待定 | 不再先入为主 |

## 7. 尚未定、但必须先定的两件事

1. agentobs 的 `/api/v1` 与 `:4317` 是否有外部消费者（决定 P5 走 O0 还是 O1，以及能不能删 HTTP 壳）。
2. 1.99GB / 42.9 万 trace **是 `cmd/sim` 的演示流量**（最新数据 11-11）→ 若无合规/外部消费需求，**默认不迁**，用 `cmd/sim` 重灌，O1 省 2 天。
