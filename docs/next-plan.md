# 接下来开发计划（2026-12-06 起）

> 状态：日志页、指标页、facets、traces 并入统一查询已落地；APM 四页与基础设施仍是自己的旧样式。
> 原则不变：**交互参考+提升、数字取自接口可手算、每批独立可验收、全量回归 `--fresh` 必须 0 失败**。

---

## 进度快照（2026-12-06 晚）

**已落地的四批**（代码全在，测试各自绿）：
| 批次 | 内容 | 套件 |
|---|---|---|
| A3 | APM 链路页四视图（List/Table/Timeseries/Flame）+ 共用查询条 + facets + 全列服务端排序 | `ui-apm-traces` 25/25 |
| A4 | 服务列表（健康环/RPS/错误率/P95/依赖/last seen/LLM 列）+ 点行抽屉 + 详情 6 tab | `ui-apm-services` 16/17 |
| A5 | 错误追踪三层（分组 → 堆栈 + 受影响服务 + 关联链路）+ 404 空态 | `ui-apm-errors` 28/28 |
| P2 | 实体芯片（trace/span/service/app/session/host）+ 日志抽屉关联区 | `ui-entity` 10/10 |
| — | facets 侧栏参数化（signal/fields）+ `POST /api/v1/facets` | `ui-facets` 13/13 |

**仍未收尾的 3 个红点**：
1. `ui-apm` 1 条（已改选择器适配卡片列表，需复跑确认）；
2. `ui-apm-services` 1 条（"清空搜索后恢复列表" 在整轮跑时偶发 0 行 —— 疑似时间窗漂移，待查）；
3. `ui-theme` 偶发 1 条（深色截图对比）；`ui-apm` 有个别轮次 MCP 调用挂起（浏览器进程抖动）。
4. **obs 仍在长跑后被 OOM**（1.5GB）：GOMEMLIMIT 已设但 RSS 仍涨 → 需要定位 off-heap（SQLite 连接/缓存 or 别的），
   临时兜底：run-all 分批重启 + RSS 看门狗。

## P0 · 收尾与稳定性（1–2 天，先做）

| # | 事项 | 内容 | 验收 |
|---|---|---|---|
| P0-1 | **修 OOM**（阻塞） | obs RSS 实测 1.57GB 被内核杀 3 次。三处：① SQLite 读连接 4 × 64MB 页缓存 + 256MB mmap → 降到 2 连接 × 32MB + 64MB mmap；② `respCache` 无上限（sync.Map 只增不减）→ 加 TTL 30s + 每次写前清理过期；③ `GOMEMLIMIT=500MiB` | 连续跑 2 轮全量 `--fresh` 不被杀；`ps` RSS < 700MB |
| P0-2 | 提交本批 | facets 后端/侧栏 + traces 并入查询 + DSL 扩字段 | `go test`、`tsc`、新套件绿 |
| P0-3 | 测试基线 | 4 个新套件已注册进 run-all；每套件后回收 chromium（已做） | 全量 24 套 0 失败 |
| P0-4 | **OOM 兜底** | run-all 分批（每 6 套重启 obs）+ `--maxrss` 看门狗：RSS>1GB 记日志并重启 | 连续两轮全量不被杀 |
| P0-5 | 定位 off-heap | 用 /metrics 与 pprof 抓一次长跑基线，确认是 SQLite 还是别的；能修则修，不能修就落 known-issues | 结论写进 docs/known-issues.md |

---

## P1 · APM 四页对齐 SigNoz（约 8 天）

| 批次 | 内容 | 天 |
|---|---|---|
| **A3 链路页** | `TraceExplorer` 按 profile 分流：apm → SigNoz 四视图（List/Table/Timeseries/Flame）+ 与日志页同一个 QueryBar + facets；llm → 保持现状 | 3 |
| **A4 服务页** | 服务表（健康色/RPS/错误率/P95/依赖/last seen）+ 行点击抽屉 + 服务详情 6 tab（概览/指标/操作/日志/链路/LLM） | 2.5 |
| **A5 地图 + 错误** | 地图边标签加 p95/错误率、按 system/env 过滤；错误页改三层（分组→详情：堆栈+受影响服务+关联链路），保留窗口对比 | 2.5 |

交付口径：
- 页面上的数字全部来自 `/api/v1/query(signal=traces)` 或既有领域端点，不前端造数；
- 新增 `ui-apm-traces.mjs`、`ui-apm-services.mjs`、`ui-apm-errors.mjs`，每套 ≥10 条；
- 交互清单写进 `docs/interaction-design.md`（A/B/C 三档标注）。

---

## P2 · 跨信号实体芯片 P4（1.5 天，可与 P1 并行）

```
<EntityChip kind="trace|span|service|app|session|host" value />
```
- 短 ID（trace 取后 16 位）+ hover 全 ID + 复制；
- 跳转保留 `system/env/时间窗`；
- 埋点：日志详情、链路瀑布/span 详情、错误详情、服务页、会话页、LLM 应用页；
- 验收：`ui-entity.mjs` 断言 7 种芯片的跳转目标与参数保留。

---

## P3 · 基础设施 4 页（约 6 天）

| 页 | 数据源 | 内容 |
|---|---|---|
| 主机 | Prometheus（`node_*`） | 列表（CPU/内存/磁盘/网络 + 健康色）+ 详情（指标图 + 该主机日志/链路/LLM 调用） |
| 容器 | Prometheus（`container_*`） | 按 namespace/workload 聚合 + 透视表 |
| 数据库 | Prometheus（`pg_*`/`mysql_*`） | 连接数/慢查询/QPS + 关联服务 |
| 中间件 | Prometheus（`redis_*`/`kafka_*`） | 命中率/消费延迟/积压 |

约束：**只查询，不接入**；未配置数据源时页面明确"未配置"（同指标页做法），不画空图。

---

## P4 · 告警 / SLO / 事件（约 5 天，按 webhook 能力裁剪）

- 「监控器」= 规则列表 + 规则编辑（阈值/表达式/窗口）+ 目标通道；
- **不做**：静默、通知策略、历史回放（页面明确标注"由内部告警平台管理"并给跳转）；
- SLO：错误预算 + 燃尽图（已有基础，补口径说明）；
- 事件：告警事件与链路/日志的关联跳转。

---

## P5 · AI 可观测吸收 Langfuse（13 项，约 24 天，按需分批）

优先序（每项独立可交付）：
1. Score Analytics（分布/相关/混淆矩阵）2 天
2. 模型定义（matchPattern / pricingTiers / unit / tokenizer）3.5 天
3. Playground 多窗口 + 保存闭环 3 天
4. Saved Views 服务端化（AI 区）2 天
5. Prompt 依赖/文件夹/受保护 label 2 天
6. 观察级评论 + 徽标 0.5 天
7. Tag 管理 + 批量操作 2 天
8. Dataset 版本化（validFrom/To + Runs）2 天
9. Automations 2.5 天
10. API Key 页 1 天
11. Sessions 保存视图 0.5 天
12. Trace Graph（可选）3 天

规则：**吸收 = 替换**，同一功能只保留一份（不新增第 40 个 AI 页面）。

---

## P6 · 收尾（约 4 天）

- 删除残留 mock 页与 `src/data/mock.ts` 死代码；
- IA 定稿（可观测 5 组 + AI 4 组 + 平台），顶栏保留环境/系统/时间/主题/AI 助手；
- `docs/` 收敛：feature-parity 标注"AI 100% 对齐、APM 按 SigNoz 重建"；
- 全量回归 + 发布说明。

---

## 每批 Definition of Done

1. `tsc --noEmit`、`go build ./server/...`、`go test ./server/...` 全绿；
2. 新页面数字取自接口，且有对应 UI 套件断言（≥8 条）；
3. 全量 `./scripts/run-all.sh --fresh` 0 失败；
4. 深浅色各 1 张截图；
5. 无新增 `antd` / `@signozhq/ui` / `react-query v3`（ESLint 拦截）。

---

## 风险与对策

| 风险 | 对策 |
|---|---|
| 3.5GB 内存（已发生 3 次 OOM） | P0-1 三项改造 + 测试套件逐套回收浏览器 |
| 两条车道改同一个文件（已发生 2 次） | 每批文件所有权写死在任务里；同文件冲突时主会话串行接管 |
| 演示数据滑出时间窗（隔夜空页） | 保持 `--fresh`；后续加 `OBS_DEMO_SEED_INTERVAL` |
| 上游 SkyWalking 方言差异 | 已有三方言测试；新增功能先补等价性断言 |
