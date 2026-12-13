# 接下来开发计划（2026-12-07 更新）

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
| P0-5 | 定位 off-heap | 用 /metrics 与 pprof 抓一次长跑基线，确认是 SQLite 还是别的；能修则修，不能修就落 known-issues | 结论写进 docs/product/known-issues.md |

---

## P1 · APM 四页对齐 SigNoz（约 8 天）

| 批次 | 内容 | 天 |
|---|---|---|
| **A3 链路页** | `TraceExplorer` 按 profile 分流：apm → SigNoz 四视图（List/Table/Timeseries/Flame）+ 与日志页同一个 QueryBar + facets；llm → 保持现状 | 3 |
| **A4 服务页** | 服务表（健康色/RPS/错误率/P95/依赖/last seen）+ 行点击抽屉 + 服务详情 6 tab（概览/指标/操作/日志/链路/LLM） | 2.5 |
| **A5 地图 + 错误** | 地图边标签加 p95/错误率、按 namespace/env 过滤；错误页改三层（分组→详情：堆栈+受影响服务+关联链路），保留窗口对比 | 2.5 |

交付口径：
- 页面上的数字全部来自 `/api/v1/query(signal=traces)` 或既有领域端点，不前端造数；
- 新增 `ui-apm-traces.mjs`、`ui-apm-services.mjs`、`ui-apm-errors.mjs`，每套 ≥10 条；
- 交互清单写进 `docs/product/interaction-design.md`（A/B/C 三档标注）。

---

## P2 · 跨信号实体芯片 P4（1.5 天，可与 P1 并行）

```
<EntityChip kind="trace|span|service|app|session|host" value />
```
- 短 ID（trace 取后 16 位）+ hover 全 ID + 复制；
- 跳转保留 `namespace/env/时间窗`；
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


---

## 进度更新（2026-12-07）

### 已完成（29 套 UI 中的 26 套 + 数据类全绿）

| 域 | 内容 | 套件 |
|---|---|---|
| 统一查询 | `POST /api/v1/query`（logs/metrics/traces；scalar/series/rows；`order=列名&dir=` 服务端排序） | gt 53/53 |
| 日志 | 真实数据页 + facets 侧栏（参数化 signal）+ 实体芯片 | ui-logs 16/16、ui-facets 13/13 |
| 指标 | 目录 + 真实数据页 + PromQL 透传 | ui-metrics 18/18 |
| APM | 链路四视图、服务表+6 tab（含 LLM）、错误三层、服务地图 | ui-apm 10、ui-apm-traces 25、ui-apm-services 17、ui-apm-errors 28 |
| 基础设施 | 主机/数据库/中间件/容器 四页 + 5 个只读端点（503 降级不画空图） | ui-infra 17/17 |
| 告警 | 裁剪为「规则+通道+委派说明条」，静默/历史标注由内部平台管理 | ui-ux-audit 113/113 |
| 跨信号 | EntityChip 六种 + 日志抽屉/链路/会话三处埋点 | ui-entity 10/10 |

### 仍未收口

1. **obs 长跑 RSS 涨到 1.2~1.5GB 被 OOM**：`respCache` 已改为按字节封顶（单条 >256KB 不缓存、总量 >48MB 清最旧），
   RSS 仍到 1237MB → 增长点在别处。已在 `run-all` 加「RSS>700MB 时先抓 pprof(heap+goroutine+metrics) 再重启」，
   下次复现即可定位（证据落 `/tmp/obs-mem/`）。
2. 全量 `--fresh` 需在最新提交上跑一次确认 0 失败（上一轮因脚本被并发编辑中断）。
3. `docs/ops/testing.md` 需补：新套件职责、`ui-metrics`/`ui-infra` 的环境要求（mock Prometheus / 无 PROM_URL 的 503 形态）。

---

## 之后的开发顺序（按价值/成本排）

### P1 · 收口与稳定（1 天，先做）
- 跑一次完整 `--fresh`；若有红点按「代码/测试/数据」归类修；
- 用 `/tmp/obs-mem` 的 pprof 定位内存增长，能修则修，不能修落 known-issues + 保留分批重启；
- 更新 `docs/ops/testing.md`。

### P2 · 日志页补齐 SigNoz 能力（3 天，用户此前点名过）
| 缺口 | 说明 |
|---|---|
| 查询区下拉补全 | 字段/取值建议（facets 已有字段字典） |
| 列选择 / 列序 | 进 URL，与 APM Table 复用同一套 |
| 导出 CSV | 当前页导出（`exportCsv` 已有实现，接到日志页） |
| 排序切换 + 真游标分页 | 后端需给 `nextCursor`（现在单次 500 上限） |
| 保存视图（服务端） | 现在仅 localStorage；服务端版与 AI 区共用 |

### P3 · AI 可观测吸收 Langfuse（13 项，按需）
Priority：Score Analytics（2d）→ 模型定义 pricingTiers（3.5d）→ Playground 多窗口（3d）→ Saved Views 服务端化（2d）→ Prompt 依赖/label（2d）→ 评论/标签/批量（2.5d）→ Dataset 版本化（2d）→ Automations（2.5d）→ API Key 页（1d）→ Trace Graph（3d，可选）。
规则：**吸收 = 替换**，不新增第 40 个 AI 页。

### P4 · 看板（可选，5 天）
SigNoz 的 Dashboard 6 种 widget + 变量 + 布局。当前 `/dashboards` 是旧 mock 页，若要做需先定「面板数据用 `/api/v1/query` 的哪个聚合」。

### P5 · 收尾（2 天）
- 删残留 mock 与死代码（`src/data/mock.ts` 已基本无人引用，确认后删）；
- IA 定稿 + `docs/` 收敛（feature-parity 标注「AI 100% 对齐 / APM 按 SigNoz 重建」）；
- 发布说明。

---

## 每批 DoD（不变）
`tsc` + `go build/test` 全绿 · 数字取自接口且可手算 · 新页面 ≥8 条 UI 断言 · 全量 `--fresh` 0 失败 · 深浅色截图 · 无新增 antd/signozhq/react-query v3。


---

## 新增：日志/指标改为「外部 HTTP 源」（2026-12-07 决策）

**目标**：开发期用两个本地 mock 服务；上线时**只改地址**（`OBS_PROM_URL` / `OBS_LOG_API`）即可查真实数据，代码零改动。

**日志方言选择**：只做**自研内部接口 obs-v1**（不做 Loki/ES/ClickHouse）。代价是内部日志服务需按契约实现；
为此我们交付可执行契约（OpenAPI + 一致性测试），对方跑绿即接入成功。

| 交付物 | 说明 |
|---|---|
| `api/logstore.openapi.yaml` | 给实现方的契约（5 端点 + DSL 字段白名单 + 错误码） |
| `scripts/mock/logs.py` | 参考实现（确定性数据、`?dataset=A|B`、`?delay`、`?fail`、`?cursor_bug`） |
| `scripts/test/logstore-contract.py` | 一致性测试（~15 条，对方跑绿才算接入） |
| `server/internal/logstore/*` | Go 适配器（实现 `logs.Source/CursorSource/FieldAggregator`，页面零改动） |
| `docs/ops/logstore-contract.md` | 接入说明 + 错误映射（我方页面会显示什么） |

契约不变量（必须成立，也是断言）：
1. 同一 filter：`aggregate` 分组之和 = `rows.total`；
2. 逐页 `next_cursor` 拉完 = 一次大 limit，顺序一致、零重复；
3. `context` 必含锚点；`from_ms>0` 且窗口 ≤ 90 天否则 400；
4. 未知过滤字段 → 400（不允许静默忽略）。

环境变量：`OBS_LOGSTORE=internal`、`OBS_LOG_API`、`OBS_LOG_TOKEN`、`OBS_LOG_TIMEOUT`、`OBS_LOG_PAGE_MAX`；
指标侧继续用 `OBS_PROM_URL` + `OBS_PROM_TOKEN/USER/PASS`。

验收：`ui-sources-swap.mjs` —— 同一二进制，只改环境变量指向另一个 mock（数据集 B），页面数字随之变化且无 console 错误。


---

## 波次进度（2026-12-08）

| 波次 | 内容 | 状态 |
|---|---|---|
| W1 APM 收口 | Span 详情四块（概览/属性/事件/关联）、服务地图重构（边指标+缩放+详情）、Trace Funnel（后端+页面） | ✅ `aaa3a6e` |
| W2 日志/指标收口 | 查询字段与取值补全、游标分页 UI、指标图例下钻（链路/日志）+ 告警入口占位 | ✅ `f1beb94`（全量 0 失败） |
| — | **保存视图全站不做**（2026-12-08 决策：已删除链路/会话的 localStorage 保存视图与相关 UI） | ✅ 删除 |
| W3 AI 吸收第一批 | 模型定义 pricingTiers、Score Analytics、API Key 页、观察级评论、Sessions 保存视图 | 🚧 |
| W4 AI 吸收第二批 | Playground 多窗口、Prompt 依赖/label、Tag/批量（Saved Views 不做） | ⬜ |
| 可选 | Automations、Dataset 版本化、Trace Graph、看板 | ⬜ |
