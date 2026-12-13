# AI 可观测 vs Langfuse：逐页源码对照审计（只读，未改任何代码）

> 目的：把「我们 AI 可观测 16 个页面」逐项和 Langfuse 源码实现对一遍，回答 6 个问题：功能对应、交互、信息架构、数据口径、开箱即用、建议。
> 方法：只读源码比对，不构建、不跑测试、不改代码。我方路径相对 `/home/admin/obs-platform`，Langfuse 路径相对 `/tmp/refs/langfuse`。

---

## 0. 结论摘要（先看这 10 条）

1. **表格基础设施是最大系统性差距**。Langfuse 全站表格是同一套内核：列可见性 + 列顺序 + 行高 + 保存视图（`TableViewPreset`）+ 选择/批量 + peek 抽屉，全部持久化在 localStorage/数据库。我方 `TraceTableView.tsx` 只有「列可见性写 URL」，无列顺序、无行高切换、无保存视图、无批量选择、行点击是**整页跳转**而非 peek。
2. **LLM 链路的分发方式不同**。Langfuse 用 Tracing 页的 tab（Traces / Observations）分「链路」与「观察」，Kind 是表格里的一列/一个筛选维度；我方把 `kind:llm` 当成视图预设（`ApmTraceExplorer.tsx:236-246` 的 `llmView` + 额外默认列）。我方更省一次导航，但**同一页两套默认列**让「列」这个概念不稳定。
3. **链路详情的交互形态落后一代**。Langfuse 详情页 = 可拖拽的三栏（导航树/时间线 ⇄ 详情，布局百分比持久化，`Trace.tsx:83-107`），且有 Preview / Metadata / Scores / Log View 四 tab（`TraceDetailTabsBarList.tsx:10-15`）与树/时间线/graph 三视图；我方是「瀑布 + 侧栏 7 tab」（`SpanPanelTabs.tsx:9-18`），tab 更多但**只有一种主视图**，没有 Log View（逐行表格 + 全树 IO 一并显示）这种批量看 IO 的形状。
4. **会话详情是差距第二大的页面**。Langfuse 会话 = 虚拟滚动的对话时间轴（`useSessionConversationTimelineController.ts:40-45`）、按 20 条分块加载 transcript（`ConnectedSessionMessagesView.tsx:20`）、可保存的会话视图（`SessionView` / `SessionViewPinOverride`，schema 2328-2370）；我方 `session.tsx` 是「预览 + 卡片列表 + 表格」，无虚拟化、无视图、无 transcript。
5. **评分分析口径不同**。Langfuse 在服务端聚合、支持 object type 维度、可采样并显式告知采样率（`ScoreAnalyticsHeader.tsx:29-45`，`useScoreAnalyticsQuery.ts:138-146`，`ScoreAnalyticsNoticeBanner.tsx`），卡片固定 4 张（Stats / Timeline / Distribution 按数据类型路由 / Heatmap，`ScoreAnalyticsDashboard.tsx:104-122`）。我方 `score-analytics.tsx` 全部在前端算，明细上限 500 条（`components/score-analytics/api.ts:29`），**窗口内评分多于 500 条时分布/相关系数只基于最近 500 条**。
6. **评估的规则模型不同**。Langfuse v2 把「评估器」与「规则（scope + 筛选 + 采样率 + 成本预估）」分开（`RuleFilterStep.tsx:20-40`、`RuleSamplingSection.tsx:1-40`、`RuleEvaluatorCostEstimate.tsx:12-36`）；我方 `quality.tsx` 只有「评估器表 + 窗口内跑一次」（`quality.tsx:396-455`），没有按筛选/采样自动跑，也没有成本预估。
7. **成本口径差异是「看似可用、其实不可比」的那类风险**。我方成本只认价目表（`otlp.go:294-297` 明确不采纳 `langfuse.observation.cost_details`），Langfuse 有三层回退（项目 → 组织 → Langfuse 内置默认，`ModelsSettings.tsx:9-19`）且单价按 usage type 细分（`TierPrefillButtons.tsx:7-30`、schema 1378-1394）。只灌一条 Langfuse 方言的 trace，我方会用 `default: {0.5,1.5}`（`server/internal/config/config.go:327-345`）算出一个「有数字但可能错 10 倍」的成本。
8. **开箱即用总体比我方预期好、但比 Langfuse 差在「有没有下一步」**。Langfuse 在 `hasTracingConfigured=false` 时把 Tracing 页整个换成 onboarding（`TracesPage.tsx:24-58`，`tracingPageView.ts:1-9`）；我方 `llmonboarding.tsx` 是独立的「接入指南」页，`/llm/apps` 空态只给一句「接入 OTel gen_ai 或设置 ml_app 属性后会自动出现」，**没有把用户推去指南页的强制路径**（`applications.tsx:67-73`）。
9. **我方独有、Langfuse 没有的能力**：属性映射页（`attr-mapping.tsx`）、三方言对照矩阵与干跑解析（`llmonboarding.tsx` 的 `DIALECTS` / `DryRun`）、确定性规则评估器（`server/internal/eval/evaluators.go:114-192`：truncated / empty_answer / tool_failure / tool_args_invalid / pii_leak / latency），这些在「只灌一条 trace 就有内容」上明显强于 Langfuse。审计结论不应该建议砍掉。
10. **P0 只有 4 件**：链路表加 peek 抽屉、链路页 facets 侧栏落地（后端目前 501，`server/internal/api/facets.go:84-88`）、评分分析改成服务端聚合（或至少把 500 条上限做成显式采样提示）、「零数据 → 接入门」（对齐 `TracesPage.tsx:24-58`）。其余都是 P1/P2。

---

## 1. 证据范围与已知限制

**Langfuse 源码是部分快照**（1521 个文件），我核对了存在性，报告里只引用快照内确实存在的文件：

- 存在：`web/src/features/**`（61 个 feature 目录，含 traces / events / sessions(hooks) / score-analytics / evals / prompts / playground / models / annotation-queues / experiments / datasets / dashboard / widgets / filters / column-visibility / table / setup / sdk-version / onboarding 等）、`web/src/components/ui/**`、`packages/shared/prisma/schema.prisma`。
- **不存在**（因此涉及处只按「调用点/import 行」为据，不臆测实现）：`web/src/pages/**`、`web/src/components/**`（除 `ui`）、`features/topics/**`、`features/navigation/**`、`features/tracing-tables/**`、`src/hooks/useTableDateRange`、`src/utils/date-range-utils`。

**我方文件**：任务给出的 16 个页面及其直接依赖组件，外加为核对「数据口径 / 开箱即用」必须读的后端：`server/internal/ingest/otlp.go`、`server/internal/api/applications.go`、`server/internal/store/sqlite/applications.go`、`server/internal/store/sqlite/sqlite.go`（`ListSessions`）、`server/internal/api/facets.go`、`server/internal/cost/*`、`server/internal/config/config.go`、`server/internal/eval/*`。

**行号漂移提醒**：审计期间仓库仍在被并行修改（`src/components/traces/TraceTableView.tsx` 被补了 `io` / `user_id` 两列，`server/internal/ingest/otlp.go` 出现 +2 行偏移），本报告的行号以审计当时读到的文件内容为准（`otlp.go` md5 前缀 `e2d6ce65cfe0`、`TraceTableView.tsx` md5 前缀 `9f33ac16b3b9`）。后续若继续改动，请按符号名定位（`appName`、`inferKind`、`TRACE_COLUMNS`、`defaultCols`），不要只信行号。

---

## 2. 逐页对照

### 2.1 LLM 应用 `/llm/apps` → `src/pages/applications.tsx`

**1) Langfuse 对应功能 / 我们的缺与多**
Langfuse **没有「LLM 应用」这一页，也没有 app 这个一等维度**。最接近的是三块：
- 项目首页 Dashboard 的预置卡片（Model Usage / Model Cost / Scores / Latency / User Consumption，`features/dashboard/components/home-preset-registry.tsx:1-20`、`ModelUsageCard.tsx:372` 起）；
- Tracing 表格里把「应用归属」表达成 `metadata` / `release` / `version` / `tags` 列（`TracesTable.tsx:1121-1145` Version、`1147-1173` Release、`951-975` Tags、`976-1020` Metadata）；
- 环境列 `Environment`（`TracesTable.tsx:945-950`）。

我方多出来的东西是实打实的：应用是 resource 层派生的一等列（`otlp.go:75-87` 的 `appName`：`ml_app` → `gen_ai.app.name` → fallback service），页面按 `(namespace, app)` 聚合（`server/internal/store/sqlite/applications.go:16-25`）。缺的是：没有「应用详情/趋势」——行点击直接跳 `/traces?...filter=kind:llm app:X`（`applications.tsx:77`），Langfuse 的对应动作是「按 metadata 过滤后进表格或用 dashboard widget 看趋势」。

**2) 交互差异**
- 行点击：整页跳到链路表（`applications.tsx:77`）；Langfuse 表格行点击是**打开 peek 抽屉**（`TracesTable.tsx:1332-1340` + `1691-1693`），页面不丢。
- 无排序以外的表格能力：我方 `Table` 只支持 `sortable` 白名单列（调用/错误率/p95/Token/成本），无列可见性、无行高、无批量。
- KPI 条（应用数/调用/Token/成本/通过率，`applications.tsx:57-64`）是 Langfuse 首页 card 的低配版，但没有时间对比（Langfuse dashboard 有 compare/前一时段）。
- 没有键盘交互（`/traces` 有 `／` 聚焦，`applications.tsx` 无任何 shortcut）。

**3) 信息架构**
我方是「AI 可观测 → LLM 应用」第一个菜单项，下钻顺序 app → LLM 链路 → 链路详情（用 `?type=llm` 归属 AI 组，见 `src/shell.tsx:75-81`）。Langfuse 的层级是 Project →（Tracing / Sessions / Prompts / Evaluations / Dashboards），**app 概念不存在于导航层**。结论：我方多一层导航，代价是「同一个筛选在 3 个入口出现」（app 行、NextSteps、shell），一致性靠约定维持。

**4) 数据口径**
- 聚合粒度：我方按**请求（trace）**统计（`store/sqlite/applications.go:11-13` 注释与 SQL），Token/成本是 trace 级求和；Langfuse dashboard 的 model 卡片按 observation 聚合（`ModelUsageCard.tsx:78-112`）。
- **p95 有个隐性窗口截断**：`store/sqlite/applications.go:49-58` 对 raw 查询做了 `clampRaw(f, 24*3600_000)`（`rollup.go:667-672`），即窗口 > 24h 时 p95 只覆盖最近 24 小时，而「调用/成本」是整窗。列同屏、口径不同。
- 评估通过率的分母是**评分条数**（`store/sqlite/applications.go:69-86`，`eval_scores` 计数），不是链路数；Langfuse 的 Scores 列是 trace 作用域聚合（含 observation 分，`TracesTable.tsx:627-637` `scoreFilters.forTraceScopedAggregates()`）。

**5) 开箱即用缺口（只灌 1 条 OTel / OpenInference / Langfuse 方言 trace）**
- OTel 方言：`ml_app` 缺失时 `app = service.name`（`otlp.go:75-87`），页面**有内容**，但「应用」退化成「服务」，与 APM 的服务列表重复。
- Langfuse 方言：不采纳 project，`app` 同样退化为 service（`llmonboarding.tsx:41` 的方言表已如实写出）。
- 时间窗默认 6h（`hooks.ts:15` `useGlobalWin('6h')`），只灌一条刚发的 trace 大概率在窗内，OK。
- 真正缺口：默认成本表只有 13 条（`config.go:327-345`），未知模型落 `default`，成本有数但不可信；`namespace` 为空时行仍显示（`sysName('')` 展示为空串），没有「未归属」的明确提示。

**6) 建议（≤3）**
1. **P1 / 4h**：`applications.tsx` 增加「未归属应用」聚合行与明确空态文案（`app='' → '未上报 ml_app（当前按 service 归集）'`），并在 KPI 上标注 p95 的 24h 截断（改 `store/sqlite/applications.go:49` 或前端 foot 文案）。
2. **P2 / 2h**：行内加「趋势」迷你图（复用 `/api/v1/traces` series + `app:` filter），替代「跳链路表再数一遍」。
3. **P2 / 1h**：空态（`applications.tsx:67-73`）把「看接入指引」提为主按钮，与 Langfuse 的 onboarding 强引导对齐。

---

### 2.2 LLM 链路 `/traces?filter=kind:llm` → `ApmTraceExplorer.tsx` + `TraceTableView.tsx`

**1) Langfuse 对应功能 / 缺与多**
- 对应：Traces 表（`features/traces/TracesTable.tsx`，1792 行），其列集合远大于我方：Timestamp / Name / Input / Output / Observation Levels / Latency / Tokens / Total Cost / Environment / Tags / Metadata / Scores / Session / User / Observations / Status / Version / Release / Trace ID（默认隐藏）/ Cost 组（Input+Output）/ Usage 组（Input/Output/Total Tokens）/ Action（`TracesTable.tsx:786-1290`）。v4 读路径则是统一的 observations 表（`features/events/components/EventsTable.tsx`，Cost/Usage/Scores/Topics/Metadata 列在 `1501/1585/1712/1788/1423`）。
- 我方列 18 个（`TraceTableView.tsx:34-78`），其中 `io`（输入/输出两行摘要，`TraceTableView.tsx:61-72`）与 `user_id`（`73`）是审计期间刚补上的，已对齐 Langfuse 的 Input/Output 与 User 列；仍缺 Observation Levels 计数、Tags、Metadata、Release、Version。
- 我方多出：视图切换（Table / List / Timeseries / Flame，`ApmTraceExplorer.tsx:7-11`）、聚合栏（`agg` + `having`，`ApmTraceExplorer.tsx:169-200`）、DSL 过滤表达式 + chips + 取值建议（`traceFilter.ts:12-26`、`ApmTraceExplorer.tsx:197-208`）。Langfuse 对应能力是结构化 filter 侧栏 + 全文搜索（`TracesTable.tsx:213-215` `getTraceFilterConfig`、`TracesTable.tsx:1499` 起 `SearchableTableFilterLayout`）。

**2) 交互差异（逐条）**
| 交互 | Langfuse | 我方 |
|---|---|---|
| 行点击 | 打开 peek 抽屉（`TracesTable.tsx:1332-1340`、`1691-1693`；peek 由 URL `?peek=` 驱动，`TracePage.tsx:105`） | 整页跳 `/trace/:id`（`ApmTraceExplorer.tsx:292`） |
| 列可见性 | localStorage，按 `traceColumnVisibility-${projectId}`（`TracesTable.tsx:1304-1313`） | URL `?cols=`（`ApmTraceExplorer.tsx:254-266`），可分享但**不能拖拽列顺序**（Langfuse 有 `useColumnOrder`，`TracesTable.tsx:1315-1319`） |
| 列分组 | Cost→Input/Output、Usage→Input/Output/Total（`TracesTable.tsx:1182-1279`） | 扁平列 |
| 行高 | 三档 + 自定义 px，默认 compact "s"（`TracesTable.tsx:610-621`） | 固定 `dense` |
| 筛选侧栏 | 结构化 filter builder + facets（`features/filters/hooks/useSidebarFilterState.tsx`、`TracesTable.tsx:1618-1650` `DataTableControls`） | DSL 输入框 + chips + 取值建议；**facets 面板对 traces 恒 501**（`ApmTraceExplorer.tsx` 注释 + `server/internal/api/facets.go:84-88`） |
| 批量操作 | 全选（含跨页 `selectAll`）+ 加入标注队列 + 批量导出 + 删除（`TracesTable.tsx:786` `selectActionColumn`、`1477`、`1542-1600`、`660-700`） | 无选择、无批量 |
| 保存视图 | `useTableViewManager`（`TracesTable.tsx:1351-1400`）+ `TableViewPreset` 表（schema 2286） | 无 |
| 键盘 | 无全局 `/`，靠表格内交互 | `/` 聚焦查询条（`ApmTraceExplorer.tsx:320-331`）、`?having` 回车生效 |
| 分页 | 分页器 + page size（`TRACING_PAGE_SIZE_OPTIONS`，`TracesTable.tsx:1-10` import） | 无 offset，只取前 N（`ApmTraceExplorer.tsx:511-514` 明确提示「统一查询没有 offset」） |

**3) 信息架构**
Langfuse：`Tracing` 一个 L1，页内 tab 切 Traces / Observations（`TracesPage.tsx:86-95`，tab 定义在 `features/navigation/utils/tracing-tabs`，快照缺失但调用点在）。我方：`AI 可观测 → LLM 链路` 与 `APM → 链路` 是**同一个组件同一个页面**，靠 `filter=kind:llm` 区分，`/llm/traces` 只是重定向（`src/main.tsx:73-76`、`LlmTracesRedirect`）。优点：无重复实现；代价：`llmView` 会改变默认列（`ApmTraceExplorer.tsx:238-246`），用户切 filter 时列会「自己变」，且 URL 里读不出「我在 LLM 视图」（只能解析 filter 字符串）。

**4) 数据口径**
- 成本/Token：Langfuse 的 Tokens 列带 breakdown tooltip（`TracesTable.tsx:896-916` + `BreakdownTooltip.tsx`）、成本同样带 breakdown（`918-943`）；我方是纯数字（`TraceTableView.tsx:74-75`），无解释入口。
- 状态：Langfuse 是 `level`（ERROR/WARNING/DEFAULT/DEBUG 计数，`TracesTable.tsx:852-876` + `ObservationLevelBadge.tsx`）；我方是 `status`（ok/error）+ `error_count`，warning 级别不存在（`otlp.go` 也无 warning 映射）。
- Session 聚合：Langfuse 每行直接带 `sessionId` 并可点（`TracesTable.tsx:1035-1062`）；我方默认列不含 `session_id`（只有 LLM 视图追加，`ApmTraceExplorer.tsx:243`），且渲染成 `…最后 8 位`（`TraceTableView.tsx:50`），点了没有跳会话。
- 命中数：我方「命中 N 条」严格来自接口（`rows.total` / series 求和，`ApmTraceExplorer.tsx:335-336`），这点比 Langfuse 强（Langfuse 用 metrics 表 join，`joinTableCoreAndMetrics`，会有 pending 骨架）。

**5) 开箱即用缺口**
- 只灌 1 条 trace：**有内容**。kind 推断对三方言都覆盖（`otlp.go:421-497`：`openinference.span.kind` / `langfuse.observation.type` / `gen_ai.operation.name`，并显式处理 `span/event → chain` 防止父 span 被算成 LLM）。
- 缺：① 默认 6h 窗口对「灌了一条老数据」的用户是空的，空态给了「扩大到 24 小时」按钮（`ApmTraceExplorer.tsx:314`），但只有点击后才生效；② facets 侧栏对 traces 恒 501，第一次点会看到错误块自动收起（`FacetsSidePanel.tsx:104-125`）；③ 无分页，命中 > `TRACE_ROWS_MAX` 只能缩窗口。

**6) 建议（≤3）**
1. **P0 / 16h**：加 peek 抽屉（复用 `Trace` 详情组件，URL `?peek=<traceId>`，`Esc` 关闭，`↑/↓` 切换）。这是 Langfuse 与 SigNoz 共同的「不丢上下文」模式，也是我方 `ApmTraceExplorer` 与 `/trace/:id` 之间最大的体验断点。
2. **P0 / 12h（后端 8h + 前端 4h）**：把 traces 的 facets 接上（`facets.go:84-88` 现在直接 501），前端 `FacetsSidePanel` 已写好，只需后端补 `signal=traces` 分支。
3. **P1 / 6h**：Input/Output 列已在审计期间补上（`TraceTableView.tsx:61-72`），剩下的是**列顺序、行高档位、Observation Levels 计数列**（Langfuse `TracesTable.tsx:610-621/852-876/1315-1319`），并让 `llmView` 的额外列在克隆 URL 时可见（写 `cols=` 到 URL 而不是隐式改默认）。

---

### 2.3 单链路 `/trace/:id` → `src/pages/trace.tsx` + `src/components/traces/span/*`

**1) Langfuse 对应功能 / 缺与多**
- 对应：`TracePage.tsx`（235 行）→ `TraceDetailBody.tsx` → `Trace.tsx`（592 行，布局与 provider 装配）→ `TraceHeader.tsx` + `TraceLayoutDesktop.tsx`（导航栏 `TracePanelNavigation` ⇄ 详情 `TracePanelDetail`）+ `TraceTree.tsx` / `TraceTimeline/TraceTimeline.tsx` / `TraceGraphView` / `TraceLogView` / `TraceMessagesView`。peek 与整页共用同一个 body（`TraceDetailBody.tsx:1-20` 注释明确说明）。
- 我方：单页 809 行，瀑布/span 表/统计/火焰/评估/评论 6 个 tab（`trace.tsx:534`），span 侧栏 7 tab（`SpanPanelTabs.tsx:9-18`）。
- 我方多出：根因高亮（`trace.tsx:499-505`、`bottleneck`）、关键路径过滤、问题 span 上/下一处跳转（`trace.tsx:322-340`）、拖拽缩放/聚焦、`w/s/[ ]/o/p//` 快捷键（`trace.tsx:369-395`）、人工评分表单（`ManualScoreForm`）、AskAI 入口。这些 Langfuse 都没有，是真实优势。
- 我方缺：**Log View**（Langfuse 的 `TraceLogView`：把整棵树压成逐行表格，树缩进 + IO 并排 + 列可配 + CSV 下载，`TraceLogView/useLogViewDownload.ts`、`useLogViewPreferences.ts`）、**Messages 视图**（`TraceMessagesView`：按 chat 角色读整段对话）、**graph 视图**、**可拖拽栏宽并持久化**（`Trace.tsx:83-107` 的 `groupId` + `defaultNavigationPercent`）、**peek 复用**、**trace 级评论/标注的抽屉式入口**（`TraceHeader.tsx:33-38` 引 `AnnotateDrawerController` / `CommentDrawerController`）。

**2) 交互差异**
- 布局：Langfuse 导航栏与详情栏可拖拽、比例记忆、窄屏切 mobile 布局（`TracePage.tsx` 用 `isMobile` + `TraceLayoutMobile.tsx`）；我方固定「瀑布 + 选中 span 卡片」（`trace.tsx:535-640`），一屏内同时只能看一个 span 的详情。
- 视图切换：Langfuse 是导航区切树/时间线/graph（工具栏），详情区切 Preview/Metadata/Scores/Log（`TraceDetailTabsBarList.tsx:10-15`）；我方把「视图」放页面级 tab（`trace.tsx:534`），span tab 放卡片内，两层 tab 语义混在一起。
- 选中态：Langfuse 用 `SelectionProvider` + URL（`useSelectedObservation.ts`），且「选中不在已加载列表里的 observation」会额外拉取并合并（`Trace.tsx:369-390`）；我方用 `?span=` + `picked` ref（`trace.tsx:355-366`），span 超出 5000 上限时直接不显示（`trace.tsx:497`）。
- 键盘：Langfuse 详情页无 span 级键盘导航；我方有，且比 Langfuse 丰富。
- 截断提示：Langfuse 有专门的 `TraceTruncationNotice`（组件存在），我方是工具栏一行 warn 文案（`trace.tsx:497`）。

**3) 信息架构**
Langfuse：`/project/:id/traces/:traceId`，面包屑回 Traces，header 上有 `trace ⇄ session` scope 切换（`TracePage.tsx:106-146`），即**同一个详情页可以在「按链路看」和「按会话聚合看」之间切**，URL 上是 `aggregation=session`。我方是 `/trace/:id` 与 `/sessions/:id` 两个页面，详情页只能从侧栏 `?type=llm` 推断归属（`shell.tsx:75-81`）。Langfuse 的 scope 切换值得抄：它把「这条链路属于哪个会话、那个会话整体什么样」放在同一屏。

**4) 数据口径**
- 总时长：我方 `total` 取「全量 span 的最大 end − 首个 span 的 start」（`trace.tsx:319`），Langfuse 用 trace 自身的 `latency`（`TracesTable.tsx:1438` 映射 `trace.latency`）。跨服务、有并发子树时两者会不一致。
- 自身耗时：我方优先用后端并行归并的 `self_time_ms`（`trace.tsx:314-318`），这点正确且比 Langfuse 显式；Langfuse 侧栏时间线按 span 起止画，不展示 self time 概念。
- 评分附着：我方把「链路级全部评分」在根 span 上展示（`trace.tsx:585-620`），并区分 `source` human/judge/rule；Langfuse 的 Scores tab 用 `useRefreshTraceScores` + `AnnotateDrawer`（`hooks/useRefreshTraceScores.ts`），评分可按 score config 分类（数值/分类/布尔/文本，schema `ScoreConfig` 940 起）。
- 错误判定：我方 `exception` 事件即标红（`otlp.go:157-177`），Langfuse 主要看 observation `level`（`langfuse.observation.level=ERROR`，`otlp.go:388`）。

**5) 开箱即用缺口**
- 只灌 1 条 trace：**可用**。IO 预览三方言都读（`otlp.go:268-280`：`gen_ai.input.messages` / `input.value` / `langfuse.observation.input`），attributes/events/links 三 tab 有真实数据（`SpanAttributes.tsx`/`SpanEvents.tsx`/`SpanLinks.tsx`）。
- 缺：① 无 span 属性时 `SpanAttributes` 会展示「拼装视图」（`trace.tsx:626-634`，`synthesized` 标记），文案有，但和原始属性视觉上区分弱；② 干净 trace 没有评分时会看到「该 span 类型不参与自动评估」的解释（`trace.tsx:593-600`），这是好的；③ 没有「把这段 span 存成 Prompt 版本 / 加入数据集」的入口（Langfuse 在详情 header 有 `ConnectedTraceObservationAddToDropdownMenuController`，`TraceHeader.tsx:33`）。

**6) 建议（≤3）**
1. **P1 / 12h**：加「Log View」视图（把现有 span 树拍平成表格 + IO 列 + CSV 导出），复用 `TraceTableView` 的列机制。这是审阅长链路最省时间的一屏，也是我方现在最缺的第二种「形状」。
2. **P1 / 8h**：详情页 header 加「trace ⇄ session」scope 切换（`/trace/:id?aggregation=session` → 复用会话时间轴），对齐 `TracePage.tsx:106-146`。
3. **P2 / 6h**：span 详情从「卡片挂在瀑布下方」改成右栏可拖拽面板，栏宽写 localStorage（对齐 `Trace.tsx:83-107` 的布局偏好模型）。

---

### 2.4 会话列表 `/sessions` → `src/pages/sessions.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse 的会话列表页在 `src/pages`（快照缺失），但数据/交互契约可从 `features/sessions/hooks/*` 与 prisma 读到：
- 会话视图是**可保存对象**：`SessionView { name, filters, viewMode, unmatchedTraces, isPinnedByDefaultForProject }`（schema 2328-2352），逐用户 pin 覆盖（`SessionViewPinOverride`，2354-2370）；
- 侧栏数据按 20 条分块 + 搜索 500ms 防抖（`useSessionSidebarData.ts:9-40`）；
- 详情内 transcript 并发 4（`useSessionTraceTranscripts.ts:36-40`）。

我方：`sessions.tsx` 162 行，服务端 offset 分页（`PAGE_SIZE=50`），列固定 8 个（`SESSION_COLS`，`sessions.tsx:14-25`），有 `min_turns/has_error/min_cost` 三个服务端筛选 + 页内文本过滤（`sessions.tsx:43,83-97`）。
- 我方多出：KPI 条（会话/链路/错误率/成本，`sessions.tsx:110-121`）、翻页按钮带禁用原因。
- 我方缺：保存视图、列可见性、行高、批量、行内预览（Langfuse 行上有输入/输出摘要）、`satisfaction` 字段有列但后端恒 -1（`session.tsx:39`）。

**2) 交互差异**
- 筛选：我方是三个裸 input + 复选框（`sessions.tsx:84-98`），没有下拉/多选/时间对比；Langfuse 是 filter builder 的会话视图（`SessionView.filters` 是 JSON FilterState）。
- 排序：我方「页内排序」（`sessions.tsx:143` 明确标注），Langfuse 服务端 `orderBy`（`useOrderByState`）。
- 行点击：整页跳 `/sessions/:id`；Langfuse 同样进详情页（会话不适合 peek）。
- 分页：我方 offset + 「共 N 条」，Langfuse 用 `usePaginationState` + page size 选项。

**3) 信息架构**
Langfuse 的 Sessions 是 L1 级页面（Project 下与 Tracing 平级），详情页支持「视图（pinned/saved）」体系；我方会话在 `AI 可观测` 组内（`shell.tsx:24`），详情页 `/sessions/:id` 需要 `detailGroupFor` 特判才归到 AI 组（`shell.tsx:81`）——说明「会话」既是 APM 概念又是 AI 概念，导航归属是拍出来的。

**4) 数据口径**
- 我方会话聚合来自 `sessions` 物化表（`ListSessions`，`sqlite.go:1176-1245`）：`turns/traces/error_count/input_tokens/output_tokens/cost_usd` 都是累加列；窗口语义是「与窗口有交集」（`sqlite.go:1181-1183`），这点是对的。
- 差异：Langfuse 会话指标由 events/traces 实时聚合（`useSessionSidebarData` / `useSessionScopeHeaderData`），因此「改了成本价目表后老会话成本会重算」；我方成本是入库时算好写进聚合列，**改价目表不会回填历史**（`server/internal/cost/table.go` 只影响新写入；`models.tsx:8` 注释「保存后立即影响成本计算」只对新数据成立）。这条对「评估一个模型降价的收益」类分析是硬伤。
- `satisfaction` 列存在但没有数据源（`session.tsx:39` 写死 -1），属于「列了但永远空」的口径噪音。

**5) 开箱即用缺口**
- 只灌 1 条带 `session.id`（或 `langfuse.session.id`）的 trace：**列表有 1 行**，所有聚合数正确（`otlp.go:261` 已映射 `langfuse.session.id`）。
- 若 trace 没带 session 属性：页面空态只说「没有会话 / 换一个时间范围」（`sessions.tsx:123`），**没有提示「要先在埋点里带 gen_ai.conversation.id / session.id」**。这是本页最大的 OOTB 缺口，而 Langfuse 在 Sessions 页有对应的空态引导（`TracesPage.tsx:24-58` 同款 gate 思路）。

**6) 建议（≤3）**
1. **P1 / 6h**：空态补「缺 session 属性」的定向引导（列出三方言的键名，链到 `/llm/onboarding`），文案可直接取自 `llmonboarding.tsx:53` 的 `DIALECTS`。
2. **P1 / 8h**：会话视图保存（最小版：URL 已承载筛选，只需「命名 + 列表」，写 localStorage 即可，不必先做 `SessionView` 表）。
3. **P2 / 4h**：去掉或接上 `satisfaction` 列；补列可见性（复用 `ColumnChooser`，`ui.tsx:1459`）。

---

### 2.5 会话详情 `/sessions/:id` → `src/pages/session.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse 会话详情核心是「对话时间轴」：
- `useSessionConversationTimelineController.ts:30-45`：`@tanstack/react-virtual` 虚拟滚动、`estimateSize: () => 520`、scroll-spy 锚点；
- `ConnectedSessionMessagesView.tsx:20-60`：transcript 按 `TRANSCRIPT_CHUNK_SIZE = 20` 分块加载，`useSessionTraceTranscripts` 并发 4；
- `TraceMessagesView.tsx:23-45`：会话视图与「单链路 messages 视图」共用同一套时间轴组件（`SessionConversationTimeline`）；
- 导航：`useSessionObservationNavigation.ts` 支持「滚到某条 observation」，找不到时回调 `onObservationNotFound`。

我方 `session.tsx` 164 行：KPI 6 个 + 「失败轮次」卡 + 「轮次时间轴」（每行两行文本 preview）+ 「链路明细」表。
- 我方多出：异常轮次过滤（`onlyBad`）、最差评分徽标（`worstOf`）、每轮成本。
- 我方缺：**真正的对话视图**（我方 `showTranscript` 只是把 preview_in/out 两行文字开关，`session.tsx:67`）、虚拟化、按需分块、observation 级下钻、会话级评分聚合、会话视图保存。

**2) 交互差异**
- 规模：我方一次性渲染全部轮次（`session.tsx:110-140`），会话 500 轮就卡；Langfuse 虚拟化 + 分块。
- 下钻：我方点轮次 → `/trace/:id?type=llm`（整页跳）；Langfuse 在同一页展开详情 + 可选 peek（`SessionTracePeek`）。
- 键盘：我方无；Langfuse 会话页也有 j/k 类导航（在 `src/pages`，快照缺失，不作断言）。

**3) 信息架构**
Langfuse 把「会话」当成 trace 详情的一种 scope（`TracePage.tsx:106-146` 的 `aggregation=session`）与会话列表两个入口并存；我方是独立页面 + 独立 KPI 布局。两种都行，但我方缺「从链路详情一键到会话上下文」，用户得自己复制 session_id。

**4) 数据口径**
- 我方 `turns = traces.length`（`session.tsx:34`），即「1 条 trace = 1 轮」；Langfuse 的轮次基于 transcript 条目（`turnNumber` 来自 transcript 顺序，`ConnectedSessionMessagesView.tsx:44-49`）。**当一个 trace 里有多轮对话（一次请求带完整 history）时，两边轮次会差一个量级**。
- 我方评分按 trace 取「最差一条」（`session.tsx:47-52`），Langfuse 会话 header 有专门的评分聚合（`useSessionScopeHeaderData` 引用于 `TraceHeader.tsx:38`）。

**5) 开箱即用缺口**
- 1 条带 session 的 trace：**页面有内容**，但「对话视图」按钮只会切两行 preview 的文字（`session.tsx:67`），而 preview 依赖 `langfuse.observation.input/output` 或 `gen_ai.prompt.0.content`（`otlp.go:268-280`）。若 SDK 用 `gen_ai.input.messages` 结构化数组，我方 `messagesPreview` 能取到（`otlp.go:268-272`），OK。
- 缺：会话没有 transcript 时会话页只说「没有轮次 / 可能已被保留策略清理」（`session.tsx:79`），**没有区分「会话存在但没有对话内容」**。

**6) 建议（≤3）**
1. **P1 / 16h**：会话详情换成虚拟滚动 + 分块加载的对话时间轴（可直接用现成组件：先做 20 条一屏、滚到底加载下一批 20 条），并把每轮 IO 内联展开。
2. **P1 / 6h**：轮次口径改写为「LLM 轮的 turn 数」（后端给 `turns` 时用后端值，前端不再用 `traces.length` 兜底覆盖）。
3. **P2 / 4h**：空态区分「有会话无内容」vs「无会话」。

---

### 2.6 话题聚类 `/patterns` → `src/pages/llm-topics.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse 的 Topics 是一个独立功能区（UI 在 `features/topics/**`，**快照缺失**），但数据模型与调用点可核对：
- `TopicConfig`（schema 1750-1790）：每项目一个配置，`enabled` 是总开关，三组模型各自可配 —— `summaryModel`（生成话题摘要）、`embeddingModel`（`embeddingDimensions` 默认 1024）、`clusteringModel`（「Names and describes each cluster during Update topics」）；
- `TopicClusteringRun`（schema 2663-2685）：`facetId` + `facetVersion` 指向 `EvaluatorVersion`（**「话题 facet 就是一条评估器版本」**），`status/config/error`、`topicVersionIds`、`ruleId`（连续地图的规则）或 `batchActionId`（一次性分析）；
- 链路详情上会显示该 trace 命中的话题徽标（`TraceHeader.tsx:249-270`，`useTraceTopicFacets`、`traceTopicRows`、`treemapBadgeColor`），并可跳 `/topics`；
- 表格里有 Topics 列（`EventsTable.tsx:1788`），搜索栏有 `topicsFilterFacet`（`EventsTable.tsx` 引入 `config/filter-config`）。

我方 `llm-topics.tsx` 177 行：两层的「话题 → 子话题」意图树 + 排序（span/成本/错误）+ 展开/折叠 + 抽屉（样例链路、样例内容）。
- 我方多出：成本分布条、未分类占比 KPI、失败最多话题 KPI（`llm-topics.tsx:69-74`）。这些 Langfuse 的 Topics 页面是否有，快照证据不足，不作断言。
- 我方缺（关键）：**话题不是链路属性**（`llm-topics.tsx:168-170` 注释明说「不能写成 topic:… 查询」）→ 链路表里没有 Topics 列、搜索栏不能按话题筛、链路详情没有话题徽标。Langfuse 三处都有。**这是结构性差距，不是 UI 差距。**
- 我方缺：话题摘要/embedding 聚类（我方是关键词规则，无模型、无 embedding、无聚类算法参数）。

**2) 交互差异**
- 展开/折叠：我方有「全部展开/折叠」+ 点父行展开（`llm-topics.tsx:84-85`），Langfuse 侧无对应证据。
- 下钻：我方抽屉里列 20 条样例 trace（`llm-topics.tsx:148-155`），点开跳链路；Langfuse 从话题徽标/表格 Topics 列直接进话题页再筛链路。
- 无法从「链路」反向定位话题（我方只能从话题找链路，不能从链路找话题）。

**3) 信息架构**
我方把语义三件套做成菜单相邻项 + 页内 `SemanticFlow` 三步条（`SemanticFlow.tsx:9-27`、`shell.tsx:31-35`），这是**比我方其他页面更清楚的 IA**，Langfuse 没有等价物（它的 topics 配置和结果在同一功能区）。但语义上「话题规则」与「PII 规则」被合并到同一页（`topicrules.tsx:1-3`），这点和我方的话题聚类页里完全没有 PII 入口形成不对称。

**4) 数据口径**
- 我方：话题由关键词规则归类（后端 classify），聚类页只统计已有 `topic/subtopic` 字段的 span（`llm-topics.tsx:40-60`）；未命中落「其他/未分类」。
- Langfuse：话题由 LLM facet（EvaluatorVersion 的 rubric）打标 + embedding 聚类 + LLM 命名，**口径是模型产物**，可重跑、可版本化（`facetVersion`）。
- 结论：我方口径可解释、稳定、零成本；Langfuse 口径更贴语义但不可复现地漂移。审计意见：我方不必抄 LLM 聚类，但**必须让 topic 成为可查询维度**。

**5) 开箱即用缺口**
- 只灌 1 条 trace：**页面大概率只有「其他/未分类」一行**，因为默认没有话题规则（`topicrules.tsx` 空态确认：「没有规则时聚类不会归并话题，每条问题各自成一类」）。而 `llm-topics.tsx` 的空态只说「当前窗口链路不足」（`llm-topics.tsx:89`）——**空态归因错了**，会让用户以为数据不够而不是规则没配。
- 另一个缺口：聚类需要 span 的输入文本（`sample`），依赖 `input_preview`（`otlp.go:268-280`）；Langfuse 方言 OK。

**6) 建议（≤3）**
1. **P1 / 10h**：把 topic 变成链路/span 的**可筛选属性**（链路表列 + `topic:` chip + 搜索），否则聚类结果无法和排障连起来。这是本页最大的价值缺口。
2. **P1 / 3h**：空态归因改成「没有命中任何话题规则 → 去话题规则页配关键词」（链到 `/llm/topic-rules`），并在 KPI 上标注「未分类 X% 说明规则待补」。
3. **P2 / 6h**：给规则命中率加一个「试跑」入口（输入一段文本看会归到哪个话题），复用 `attr-mapping` 的 `TestPanel` 形态。

---

### 2.7 话题规则 `/llm/topic-rules` → `src/pages/topicrules.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse **没有「关键词话题规则」这个概念**。它的等价配置是：
- `TopicConfig`（schema 1750-1790）：开关 + summary/embedding/clustering 三个模型；
- 话题规则是 `EvaluationRule`（schema 1616）+ `EvaluatorVersion` 组合（`TopicClusteringRun.ruleId`，schema 2678-2682），即**「规则 = 筛选条件 + 评估器 + 采样率」**，不是关键词表；
- 采样率在 UI 上是滑杆（`RuleSamplingSection.tsx:22-40`），成本预估 tooltip（`RuleEvaluatorCostEstimate.tsx:12-36`）。

我方 `topicrules.tsx` 226 行：话题/子话题/关键词三列可编辑表 + PII 正则表（可启用）+ 一套与后端一致的本地校验（`topicrules.tsx:29-34` 的 `regexError`、重复名、空行丢弃）。
- 我方多出：把 PII 脱敏规则和话题规则同页（理由写在文件头，有道理）；正则即时编译校验。
- 我方缺：任何「触发方式」概念 —— 规则只影响下一次聚类（`topicrules.tsx:3` 的说明），无法配「多久跑一次 / 采样多少 / 用哪个模型」。

**2) 交互差异**
- 编辑形态：我方是行内可编辑表格 + 单「保存规则」按钮（`topicrules.tsx:83-112`），有未保存改动标记（`rulesDirty`）；Langfuse 是多步 Stepper 向导（`RuleFilterStep.tsx:29-40` 的 `Stepper number={1}`，`RuleNameStep.tsx:14-20` 的 `number={3}`）。
- 校验：我方前端先拦（省一次 400），Langfuse 靠 zod + 后端（`ImportPromptsButtonDialogController.tsx:20-40` 同风格）。
- 无预览：改了关键词规则无法预看「会把这些样例归到哪」（Langfuse 的规则向导里有 sample observation 预览，`RuleFilterStep.tsx:6` 引 `RuleSampleObservationSelector`）。

**3) 信息架构**
我方靠 `SemanticFlow`（属性映射 → 话题规则 → 话题聚类）把三步串起来，这是好设计；但菜单顺序实际是「话题聚类 → 话题规则 → 属性映射」（`shell.tsx:31-35`），与流程顺序相反。Langfuse 把「配置」和「结果」放在同一功能区（topics），用 tab 分。

**4) 数据口径**
- 我方：`words` 保存时统一小写去重（`topicrules.tsx:167` 提示），命中任一关键词即归入该话题，**先匹配到的优先**（顺序即优先级）—— 单一维度、确定性。
- Langfuse：facet 由 LLM 按 rubric 输出，可多 facet 并存（`TopicClusteringRun` 按 facetId 分），且 `topicVersionIds` 支持版本迭代。
- PII：我方在写入前脱敏且可关（含内置规则叠加，`topicrules.tsx:120` 说明），Langfuse 侧无同款页面（脱敏在 SDK/集成侧）。

**5) 开箱即用缺口**
- 只灌 1 条 trace：本页**有内容**（有默认空表 → 提示「还没有话题规则」，`topicrules.tsx:152-158`），但需要人工配第一条规则才有价值。
- 已知接口缺口写得很诚实：`topicMissing`/`piiMissing` 分支（`topicrules.tsx:144-149`、`182`）会把 404/405 解释成「后端还没有该接口」。

**6) 建议（≤3）**
1. **P1 / 4h**：加「规则预览」——粘一段文本看归到哪个话题（与 2.6 建议 3 合并做）。
2. **P2 / 2h**：菜单顺序或 `SemanticFlow` 顺序二者取一（建议改菜单为 属性映射 → 话题规则 → 话题聚类），当前两个顺序互相矛盾。
3. **P2 / 3h**：PII 规则拆出独立卡片锚点/子 tab，避免「关掉脱敏」这种高危动作和日常关键词编辑在同一屏（当前 `piiEnabled` 复选框就在页面中段，`topicrules.tsx:120`）。

---

### 2.8 评估 `/quality?tab=evals` → `src/pages/quality.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse 的评估是三个概念分离：
- **Evaluator**（`Evaluator` + `EvaluatorVersion`，schema 1493-1588；内置 `isBuiltIn`、可版本化）；
- **EvalTemplate**（schema 1464-1490：`type LLM_AS_JUDGE`、`partner`（如 ragas）、`vars`、`output_schema`、`sourceCode` + 语言 → 支持**代码评估器**，`features/evals/components/CodeEvalTemplateFormBody.tsx`）；
- **EvaluationRule**（schema 1616）：scope（observation / trace transcript，`RuleFilterStep.tsx:30-40`）+ 筛选 + 采样率（`RuleSamplingSection.tsx`）+ 评估器绑定 + 成本预估（`RuleEvaluatorCostEstimate.tsx`）。
模板库入口：`EvalsTemplateTable.tsx` / `TemplateSelector.tsx` / `SelectEvaluatorList.tsx`。

我方 `quality.tsx` 899 行：
- 「评估器」表 + 通过率趋势图 + 窗口内跑一次（`quality.tsx:354,396-455`）；
- 评估器支持数值/分类/布尔/文本四种量表（`quality.tsx:17-33` `SCALE_KINDS`、`ScaleEditor`），量表**创建后不可改**（`quality.tsx:105-110` 的 409 处理）；
- 后端内置 2 个 judge 模板（`server/internal/eval/templates.go:145-176`：quality、hallucination）+ 6 个确定性规则评估器（`evaluators.go:114-192`）。
- 我方缺：规则（scope/筛选/采样）；成本预估；评估器版本；模板库 UI（模板只能改 prompt，没有列表页）；代码评估器。
- 我方多出：量表类型直接在表格行内编辑 + 归档（`archived`），比 Langfuse 的「新建版本」轻。

**2) 交互差异**
- 运行方式：我方是「按钮触发，跑当前窗口」（`quality.tsx:345-350` `evalRun` + `win`）；Langfuse 是**常驻规则**，命中即按采样率跑（无需点按钮）。
- 失败下钻：我方点评分行打开 Drawer（`quality.tsx:627-646` `fail` 抽屉，含 AskAI）；Langfuse 从 Events/Traces 表的 Scores 列点进 Annotate Drawer（`TracesTable.tsx:1021-1034`）。
- 无批量、无排序以外的表格能力（同上文）。

**3) 信息架构**
我方把「评估器 / 评分记录 / Prompt 与实验」三个 tab 塞进 `/quality`（`quality.tsx:354`，且 prompts 与 experiments 已合并成一个 tab 两个 seg，`quality.tsx:180-186`）；Langfuse 是 `Evaluations`（配置）+ `Prompts`（含 playground 跳转）+ 表格里的 Scores 列/Scores 分析，**评估结果不单独占 L1**。我方 `/quality?tab=` 这个 URL 形态在侧栏里出现三次（evals / prompts / experiments），三个菜单项指向同一页面不同 tab，面包屑会显示同一个 L1（`shell.tsx:25-30`）。

**4) 数据口径**
- 通过率：我方在 KPI 与行色里按 `threshold`（评估器配置）判 pass（`quality.tsx:417-431`）；`applications.go` 的通过率也是 `score >= threshold`（`store/sqlite/applications.go:71`）。两处一致，好。
- 分母：`stats` 来自后端窗口内聚合（`count/passed/avg_score`），而「评分记录」表是另一条接口（`scores`），两处窗口一致但**排序/截断不同**（`scoresTotal > scores.length` 时只显示最近 N，`quality.tsx:352`）。Langfuse 的 scores 列是 trace 作用域聚合，口径写在代码注释里（`TracesTable.tsx:627-637`）。
- 采样：我方无（全量跑）；Langfuse 有（`RuleSamplingSection`），并且成本估算会随采样率变（`RuleEvaluatorCostEstimate.tsx:30-36`）。

**5) 开箱即用缺口**
- 只灌 1 条 trace：**有内容**——6 个规则评估器不需要模型（比如 `truncated` 看 `finish_reason`、`pii_leak` 看正则、`tool_failure` 看 tool span 状态），worker 每 60s 跑一次（`quality.tsx:384` 文案）。这是明显强于 Langfuse 的一点（Langfuse 默认没有规则就没有分）。
- 缺：judge 评估器在没配模型时不会出现在列表里（`server/internal/eval/config.go:59-64` 注释「没接模型时不列 judge 评估器」）→ 用户会以为「只有 6 个评估器」，页面没有说明为什么 quality/hallucination 不在（`quality.tsx:404` 只说「检查 worker 是否启用」）。
- 缺：窗口内无评分时的空态是「检查 worker 是否启用」（`quality.tsx:404`），没有链到「去接入模型」或「去看规则评估器为什么不产出」。

**6) 建议（≤3）**
1. **P1 / 12h**：加「自动规则」最小版（筛选条件 + 采样率 + 开关），对齐 `EvaluationRule` 的语义；否则用户只能手动「跑当前窗口」，规模化评估无从谈起。
2. **P1 / 4h**：评估器列表解释「为什么 judge 不可用」（引用 `config.go:59-64` 的真实逻辑，给「去 /settings/ai」按钮）。
3. **P2 / 6h**：模板库列表页（现有 2 个内置模板 + prompt 可编辑，缺的是「浏览/克隆」），对齐 `EvalsTemplateTable.tsx` 的最小能力。

---

### 2.9 评分分析 `/score-analytics` → `src/pages/score-analytics.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse `features/score-analytics/`：
- `ScoreAnalyticsHeader.tsx:29-45`：score1 / score2 两个 combobox（按 dataType 过滤第二项）+ **objectType 过滤（all / trace / session / observation / dataset_run）** + 时间范围 + 聚合粒度；
- `useScoreAnalyticsQuery.ts:30-52`：`dataType: NUMERIC | CATEGORICAL | BOOLEAN`、`nBins`（默认 10）、preflight estimate；
- 采样与大规模：`samplingMetadata.samplingRate`、`estimatedTotalMatches`（`useScoreAnalyticsQuery.ts:138-146`）、`>100_000` 时显示 loading banner（`ScoreAnalyticsDashboard.tsx:31-41`）、采样时显示「based on X% sample」（`ScoreAnalyticsNoticeBanner.tsx:48-70`）；
- 卡片固定 4 张：Statistics / Timeline / Distribution（按 dataType 路由到 Numeric/Categorical/Boolean 三张卡）/ Heatmap（`ScoreAnalyticsDashboard.tsx:104-122`）。

我方 `score-analytics.tsx` 187 行 + `components/score-analytics/*`：分布（10 档直方图）/ 两评估器相关（Pearson+Spearman）/ 混淆矩阵 / 评分明细表，**全部前端计算**，明细上限 500（`api.ts:29`）。
- 我方多出：混淆矩阵阈值可调写 URL（`?t=`）、低分率定义写进副标题、明细表与图表同源（可手算核对）。
- 我方缺：object type 维度（只看得到 evaluation 分数，没有 trace/session/observation 作用域切换）、时间趋势卡（TimelineChartCard）、分类/布尔分数的分布视图（`score-analytics.tsx:143` 只按数值 0-1 分 10 档）、采样透明度（只在截断时给一个 Pill，`score-analytics.tsx:118`）。

**2) 交互差异**
- 选择器：我方是「评估器 chip 多选 + 全选」（`score-analytics.tsx:83-93`），Langfuse 是「两个 combobox 比较 + 类型兼容性限制」（`ScoreAnalyticsHeader.tsx:60-90`）。我方更适合「看全部评估器分布」，Langfuse 更适合「两个评估器是否一致」。
- 空态：我方三档空态（无评分 / 未选中评估器 / 少于两个评估器），写得比 Langfuse 细。
- 无保存视图、无 URL 分享 objectType。

**3) 信息架构**
我方 `AI 可观测 → 评分分析` 是独立 L1 项（`shell.tsx:26`），与「评估」平级；Langfuse 的 score analytics 是 `Scores`/dashboard 内的一个视图（还在 beta 标记里，`ScoreAnalyticsHeader.tsx:9` 引 `FeatureReleaseStatus`）。我方把它提为项目级页面是对的（比藏在 tab 里好找）。

**4) 数据口径**
- **500 条上限是硬口径问题**：`api.ts:29` `SCORE_LIMIT = 500`，页面在 `truncated` 时提示「只分析了最新 500 条」（`score-analytics.tsx:143-144`），但**直方图/相关系数/混淆矩阵的分母都变了**，与「评估」页的窗口全量通过率会不一致。
- 相关系数样本门槛：`MIN_CORR_SAMPLE`（`components/score-analytics/model.ts`）——门槛存在，好；但 Langfuse 的 `matchedCount`/`mae`/`rmse`（`useScoreAnalyticsQuery.ts:62-80`）我方没有。
- 分类分数：我方把所有 score 当 0–1 连续值（`model.ts` 的 `scoresOf`），Langfuse 按 dataType 分三元处理（`useScoreAnalyticsQuery.ts:31-52`）。分类评估器的「分布」在我方是错的形状。

**5) 开箱即用缺口**
- 1 条 trace + 规则评估器：**有 1 条评分 → 页面有内容**（直方图只有一根柱，相关性卡提示样本不足）。合理。
- 缺口：若无任何评分，空态给的是「换个时间窗或先跑一次评估器」（`score-analytics.tsx:130`），没给按钮直达 `/quality?tab=evals`。

**6) 建议（≤3）**
1. **P0 / 10h**：500 条上限要么改成服务端聚合接口（分布/相关/矩阵在 SQL 里算），要么在**图表标题里显式写「基于最近 500/共 N 条」并禁用「与评估页数字互算」的暗示**。前者是正解，也是 Langfuse 的做法（服务端 + sampling）。
2. **P1 / 6h**：按评估器 `scale.kind` 路由分布视图（numeric 直方图 / categorical 条形 / boolean 两柱），数据源已有（`score-analytics.tsx:9` 引 `fetchScores`）。
3. **P2 / 4h**：加 object type（trace/session/observation）作用域切换，与 2.5/2.6 的会话评分聚合对齐。

---

### 2.10 Prompt 管理 `/quality?tab=prompts` → `src/pages/quality.tsx`（prompts seg）

**1) Langfuse 对应功能 / 缺与多**
Langfuse `features/prompts/`：
- 列表：`PromptTable.tsx:299-417` 列 = Name / Versions / Type（text|chat）/ Latest Version Created At / **Number of Observations (7d)** / Tags / Actions；支持文件夹（`createFolderKeyTableColumn`、`FolderBreadcrumb`、`DuplicateFolderButton.tsx`）、全文搜索（`useFullTextSearch`）、列顺序/可见性、保存视图；
- 详情：`PromptDetail.tsx`（820 行）—— 版本历史树 `PromptHistoryNode.tsx`、版本 diff `PromptVersionDiffDialogContent.tsx:16-55`（结构化 chat 消息按 key 排序后 diff）、labels（含 `production`/`latest`）、**受保护 labels** `ProtectedLabelsSettings.tsx`、跳 playground（`JumpToPlaygroundDropdownMenuController.tsx`）；
- 批处理：`ImportPromptsButtonDialogController.tsx:32-40`（JSON 导入，上限 500）、`ExportPromptsDialogController.tsx`；
- 数据模型：`Prompt`（schema 1213 起）+ `PromptDependency`（1242）+ `PromptProtectedLabels`（1262）。

我方（`quality.tsx:527-620` prompts seg）：一张「版本明细」表（名称/版本/labels/commit message/tags）+ A/B 两栏正文对照 + 「按名称汇总的使用量」表（调用/错误/成本/unused）。
- 我方多出：**把真实使用量与成本挂在 Prompt 上**（`quality.tsx:607-620`，来自 `prompt_name/prompt_version` 归因），Langfuse 只有 7 天 observation 计数（`PromptTable.tsx:358`）。这点我方更强。
- 我方缺：新建/编辑正文的 UI（`+ 新建版本` 只开 `dlg='prompt'` 弹窗，字段有限）、版本历史树、结构化 diff（只有两栏 pre 文本对照，`quality.tsx:561-582`）、文件夹、tags 编辑、导入/导出、受保护 label、从链路"另存为 Prompt"。

**2) 交互差异**
- 版本对比：我方两个 select + 两栏 `<pre>`（`quality.tsx:546-582`）；Langfuse 是 diff viewer（`PromptVersionDiffDialogContent.tsx`，chat 消息逐条比）。
- 提升生产版本：我方「设为生产版本」按钮（`quality.tsx:600-606`），只动 production 指针；Langfuse 同类但支持多个 label + protected label 策略。
- 行点击：我方无（表格本身不可点）；Langfuse 点进 Prompt 详情页。

**3) 信息架构**
我方把 Prompt 与实验合并在 `/quality?tab=prompts` 下（二级 seg，`quality.tsx:180-186`），菜单里却是两个独立项（Prompt 管理 / 实验）指向同一个 tab 值 —— 两个菜单项高亮同一个面包屑，这在 `shell.tsx` 的 `findNavHit` 里靠最长前缀命中（`shell.tsx:93-110`）能工作，但对用户是「三个入口一个页面」。Langfuse 的 Prompts 是独立 L1。

**4) 数据口径**
- 我方 `unused` 判定 = 「有使用量但没注册正文」（`quality.tsx:617`），语义是「调用侧报了 prompt 名字，但平台没这个版本」，这对排查很有用；
- Langfuse 的 7d observations 是计数（`PromptTable.tsx:344-360`），不含成本。
- 成本归因：我方 Prompt 成本来自 trace 的 `prompt_version` 归因（依赖 SDK 上报 `langfuse.prompt.name/version` 或 `gen_ai.prompt.name`，`otlp.go:259-260`）；Langfuse 无此列。

**5) 开箱即用缺口**
- 1 条 trace：**本页基本是空的**。空态说「可从一个链路详情里把输入模板另存为版本」（`quality.tsx:545`）——**但这个入口不存在**：我 grep 了 `src/pages/trace.tsx`、`src/components/traces/*`、`src/data/agentApi.ts`，没有「另存为 Prompt」的实现（只有 `prompt_version` 字段读取）。这是把用户指向一个不存在的功能，属于必须修的空态谎言。
- Langfuse 侧同样需要人工创建（快照里能看到 `PromptSelectionDialog.tsx` 这类选择器，但看不到「从 trace 一键生成草稿」的直接入口，此处不作断言）；我方确定没有任何从链路侧创建 Prompt 的路径。

**6) 建议（≤3）**
1. **P0 / 2h（先修文案）→ P1 / 8h（补功能）**：要么实现「链路详情 → span 输入另存为 Prompt 版本」（后端 `POST /api/v1/prompts` 已存在，见 `server/internal/api/api.go:676`，前端封装为 `agentApi.createPromptVersion`），要么立刻改掉 `quality.tsx:545` 的文案。当前是明确的错误引导。
2. **P1 / 10h**：版本 diff 换成逐行 diff（chat 消息按 role 对齐）+ 版本历史侧栏；Prompt 独立成页（`/prompts`、`/prompts/:name`），不要和实验共享一个 tab。
3. **P2 / 6h**：导入/导出 JSON（对齐 `ImportPromptsButtonDialogController`），便于把 Langfuse 的 prompt 迁过来。

---

### 2.11 Playground `/llm/playground` → `src/pages/playground.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse `features/playground/page/components/`：
- **多窗口并排**对比（`MultiWindowPlayground.tsx:43-60`：窗口状态隔离 + 复制窗口 + 均分宽度）；
- 消息编辑器 `Messages.tsx` + 变量 `Variables.tsx`/`PromptVariableComponent.tsx` + 占位符 `MessagePlaceholders.tsx`；
- 模型参数 `ConfigurationDropdowns.tsx`、结构化输出 schema `StructuredOutputSchemaSection.tsx`、工具定义 `CreateOrEditLLMToolDialog.tsx`；
- 输出 `GenerationOutput.tsx:12-50`（文本/JSON 双视图、复制、**把输出作为 assistant 消息回填**、tool call 卡片、thinking block）；
- 存回 Prompt `SaveToPromptButton.tsx`；无模型时 `NoModelConfiguredAlert.tsx:8-30`（带 settings 链接的 Banner）。

我方 `playground.tsx` 197 行：选 Prompt 版本 → 自动识别 `{{var}}` → 手填模型/温度/max_tokens → 真跑一次 → 输出/耗时/Token/成本/warnings。
- 我方多出：**真实成本**（后端返回 `cost_usd`）+ warnings 列表（未填变量会被后端保留并提示）+ 503/404 分开引导（`playground.tsx:19-30,64-84`）。
- 我方缺：多窗口对比、chat 消息编辑（我方是纯文本模板）、工具/结构化输出、把输出回填成消息继续对话、存回 Prompt、变量来源（从 trace 取值填充）。

**2) 交互差异**
- 我方是「单次单向试跑」；Langfuse 是「多轮对话编辑器 + 多窗口 A/B」。
- 变量：我方自动从模板抽取（`playground.tsx:10-20` `varsIn`），这是好体验；Langfuse 是显式变量面板（`Variables.tsx`）。
- 无模型态：我方 `Empty` + 「去 AI 模型设置」按钮（`playground.tsx:152-155`），与 Langfuse 的 `NoModelConfiguredAlert` 等价，OK。

**3) 信息架构**
我方 `AI 可观测 → Playground`（`shell.tsx:27`）独立菜单项，与 Prompt 管理分开；Langfuse 的 playground 从 Prompt 详情跳入、也可以独立入口，且窗口状态可复制。我方页内已有「Prompt 管理」跳转按钮（`playground.tsx:88`），方向正确。

**4) 数据口径**
- 成本：我方用平台价目表算（`res.cost_usd`），与线上链路口径一致——这点比 Langfuse 好（Langfuse playground 的成本来自 generation 的 usage × 模型定义，同样走 models；差异不大）。
- Token：我方只回 input/output（`playground.tsx:168`），Langfuse 的 usage 有 input/output/total + 细分 usage type（schema `Price.usageType`）。缓存 token 场景两边都算不全。

**5) 开箱即用缺口**
- 1 条 trace：**本页空**。没有 Prompt 版本时仍可手写模板（`playground.tsx:98-103` 已明确）。但只要没配模型，就会 503 → 页面给「去 AI 模型设置」（`playground.tsx:152-155`）。这是合理的 OOTB，且引导是通的。
- 缺口：没有「拿刚才那条链路的输入直接试跑」的入口（这需要 2.3 建议里提到的 trace → playground 跳转，Langfuse 有 `JumpToPlaygroundDropdownMenuController`）。

**6) 建议（≤3）**
1. **P1 / 8h**：从链路 span 的输入一键填进 playground（复用 `playgroundRun` 的 `prompt` + `vars` 参数），这是把「排障」和「验证」连起来的最高性价比动作。
2. **P2 / 12h**：双窗口 A/B 对比（同一个模板两个模型/两套参数并排跑），对齐 `MultiWindowPlayground`。
3. **P2 / 6h**：输出「作为 assistant 消息追加再跑一次」（多轮试跑），并支持把结果存成新 Prompt 版本。

---

### 2.12 实验 `/quality?tab=experiments` + `/experiments/:id`

**1) Langfuse 对应功能 / 缺与多**
Langfuse：
- 数据集：`DatasetsTable.tsx`、`DatasetItemsTable.tsx`、版本化条目（`DatasetItemVersionedContent.tsx`、`DatasetVersionHistoryPanel.tsx`）、CSV 导入（`CsvUploadDialog.tsx` / `PreviewCsvImport.tsx`）、schema 校验（`DatasetSchemaValidationError.tsx`）、条目 diff（`DatasetItemDiffView.tsx`）、从链路/observation 建条目（`NewDatasetItemFromExistingObjectDialogController.tsx`）；
- 实验：`ExperimentOverviewPanel.tsx`、**基线选择** `ExperimentBaselineSelect.tsx`、对比选择 `ExperimentComparisonSelect.tsx`、**指标条** `ExperimentMetricStrip.tsx`（每个指标可换 chartType/移除）、远程实验 `RemoteExperimentTriggerModal.tsx`。

我方：`quality.tsx` 的实验段（一张 4 列表 + `+ 新建实验`）+ `experiment.tsx`（评估器通过率 + 失败样本 + `CMP_METRICS` 六指标对比，`experiment.tsx:8-16`）+ 数据集抽屉（条目 CRUD、CSV 导入、从链路加入、`跑一次`）。
- 我方多出：`跑一次`（纯文本条目用模型产输出再回放评估器，`quality.tsx:693-700`）、`skipped`/`pending_text_items` 的显式交代（`experiment.tsx:26-31`）。
- 我方缺：基线对比的显式 UI（有 `cmpId` 但只对比汇总指标）、数据集条目版本历史、schema 校验、逐条目 diff、实验图表。

**2) 交互差异**
- 我方实验列表 4 列（id/名称/数据集/状态）不可点排序、无筛选；Langfuse 用 DataTable + 保存视图。
- 对比：我方 `CMP_METRICS` 表（`experiment.tsx:8-16`，带 lowerBetter 箭头）比 Langfuse 的 metric strip 更朴素但一眼能懂。

**3) 信息架构**
我方把「实验与数据集」放在 `/quality?tab=experiments`（二级 seg），实验详情是独立路由 `/experiments/:id`（`main.tsx:101`）。Langfuse 是 `Datasets` 与 `Experiments` 两个独立区域。我方把「数据集」藏在实验 tab 里，从「评估」出发能理解，从「数据集」出发找不到。

**4) 数据口径**
- 我方实验指标来自 `/experiments/compare` 的后端 summary（`items/pass_rate/avg_score/p95_ms/cost_usd/tokens`），是**同一批条目的回放结果**；
- 我方 `pass_rate` 的判定用评估器 threshold；Langfuse 的 metric strip 指标来自 widget 查询（`ExperimentMetricStrip.tsx:10-20` 引 `QueryType`/`buildWidgetConfigFromId`），口径可自选。
- 潜在问题：我方 `avg_score` 与 `pass_rate` 都只在「有评分的条目」上算还是全条目上算，`experiment.tsx` 未写清；`skipped` 的存在说明分母会变（`experiment.tsx:26-31`）。

**5) 开箱即用缺口**
- 1 条 trace：**页面空**。数据集与实验都需人工创建（`quality.tsx:514-517` 空态给了新建按钮）。这是合理的，但缺「从当前窗口链路批量导入数据集」的批量入口（现在只能一条条从链路加，`quality.tsx:655-660`）。
- 真正的 OOTB 缺口：纯文本条目不会自动跑（`pending_text_items`，`experiment.tsx:29`），用户建完数据集点「跑实验」会看到一堆 skipped，需要先手动「跑一次」。

**6) 建议（≤3）**
1. **P1 / 8h**：实验创建向导里把「纯文本条目需先跑一次」变成自动步骤（或创建时批量跑），消除 `skipped` 的惊讶。
2. **P1 / 6h**：链路表加「多选 → 加入数据集」（与 2.2 的批量选择一起做），对齐 `NewDatasetItemFromExistingObjectDialogController`。
3. **P2 / 6h**：数据集独立成 tab/页，并给条目加版本历史（Langfuse 有，我方完全没有）。

---

### 2.13 标注队列 `/annotations` → `src/pages/annotations.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse：
- 队列列表 `AnnotationQueuesTable.tsx:48-60,114-210`（name/description/`countPendingItems`+`countCompletedItems`/`scoreConfigs`（含 dataType 图标）/createdAt/**isAssigned**/actions）；
- 队列详情 `AnnotationQueueDetails.tsx`（描述 + 可搜索的 score config 列表，带类型说明如 "Numeric · 0 to 1"）；
- 条目表 `AnnotationQueueItemsTable.tsx:279-383`（Id / Type / Source / Source ID / Status / Completed At / Completed by + 多选批量删除 `QueueItemTableMultiSelectAction`）；
- 条目页 `AnnotationQueueItemPage.tsx:268-370`：完整键盘流 —— `→` 下一条、`←` 上一条、`⌘/Ctrl+Enter` 完成、`?` 打开快捷键面板，且对「输入中 / 打开弹窗 / 正在切换」都做了守卫；
- 指派 `UserAssignmentSection.tsx`；score config 编辑 `AnnotationQueueScoreConfigEditor.tsx`。

我方 `annotations.tsx` 223 行：队列下拉 + 状态 seg（待复核/通过/失败/全部）+「下一条」领取（5 分钟租约）+ 进度条（通过/失败/待复核三段）+ 表格（链路/队列/服务/分数/入队原因/状态/锁/指派/时间/操作）+ 备注输入。
- 我方多出：**租约锁**（`locked_until_ms` / `locked_by_me`，`annotations.tsx:68`）与「领取下一条」，Langfuse 没有显式租约（靠 item 状态 + 用户指派）。
- 我方缺：批量选择/删除、队列自身的增删改（队列名硬编码在 `QUEUE_LABEL`，`annotations.tsx:9-13`）、score config 体系（我方是固定 pass/fail 写回 1/0）、条目类型（trace/session/observation 多类型，我方只有 trace）、条目键盘流。

**2) 交互差异**
- 键盘：我方 **零键盘交互**（表格里点按钮判定）；Langfuse 是全键盘流水线（`AnnotationQueueItemPage.tsx:352-366`）。
- 条目视图：我方在列表页就地判定（`annotations.tsx:196-206`），Langfuse 是「一条一页」逐条处理（`AnnotationQueuesItem.tsx`），更适合专业标注员。
- 指派：我方 inline 输入（Enter 保存 / Esc 取消，细节到位），Langfuse 是 `UserAssignmentSection`。

**3) 信息架构**
我方 `AI 可观测 → 标注队列`；Langfuse 是 L1 `Annotation Queues`，且可从 trace 表批量加入（`ConnectedAddTracesToAnnotationQueueDialogController`，`TracesTable.tsx:1543`）。我方只有「LLM 链路」页里的入口（`annotations.tsx:153-157` 的空态文案指向），但**链路表本身没有批量加入队列的操作**（因为无选择，见 2.2）。

**4) 数据口径**
- 进度：我方优先用后端 `progress`（total/pass/fail/pending，`annotations.tsx:91-99`），无该字段时退回队列汇总——双口径并存但没有视觉区分（同一卡片两套文案）。
- 写回：我方判定写回 `eval_scores`（source=human，通过 1 / 失败 0），因此**会和自动评分混在同一张表里**，靠 `source` 区分（`trace.tsx:585-620` 展示 source）。Langfuse 的标注写入独立 score（`AnnotationQueueItem` 关联 score config），与自动分同样混在 scores 里，但用 `scoreConfig` 区分。两边都有「人工/自动混表」问题，我方靠 source 更清楚。
- 低分样本 KPI：`items.filter(i => i.score > 0 && i.score < 0.7)`（`annotations.tsx:89`）——阈值 0.7 硬编码，与评估器 threshold 无关，口径与评估页不一致。

**5) 开箱即用缺口**
- 1 条 trace：**页面空**，需先在链路页人工入队。空态文案给了按钮（`annotations.tsx:153-157`），但链路页没有该按钮（见上）。
- 缺口：没有「自动入队规则」（Langfuse 用 `Automation`/`Action`/`Trigger`，schema 2389-2466；我方完全没有）。这是本页 OOTB 真正的洞：**没有任何机制能让队列自动有样本**。

**6) 建议（≤3）**
1. **P1 / 6h**：链路表批量选择 + 「加入标注队列」。**后端已经就绪**（`POST /api/v1/annotations/batch`，`server/internal/api/api.go:721`；前端封装 `agentApi.enqueueAnnotationsBatch`），缺的只是链路表的勾选 UI 与一个批量按钮 —— 现在整条链路是「后端等前端」。
2. **P1 / 6h**：加自动入队规则（低分 / PII / 错误 / 采样率四选），这是让队列「自己长出样本」的最小闭环。
3. **P2 / 8h**：键盘流水线（`→`/`←`/`⌘Enter`/`?`），对齐 `AnnotationQueueItemPage.tsx:268-370`；专业标注员效率差别很大。

---

### 2.14 模型定义 `/models` → `src/pages/models.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse：
- `ModelsSettings.tsx:9-19`：**三层回退**（项目模型 → 组织模型 → Langfuse 内置默认），这是「开箱就有价」的关键；
- `Model`（schema 1339-1370）：`modelName` / `matchPattern` / `startDate`（历史价生效时间）/ `inputPrice` / `outputPrice` / `totalPrice` / **`unit`（TOKENS | CHARACTERS | MILLISECONDS | SECONDS | REQUESTS | IMAGES）** / `tokenizerId` / `tokenizerConfig`，`scope` 三档（`ModelScope` 1372-1376）；
- `Price`（1378-1394）：`usageType` 维度（input / output / input_cached_tokens / output_reasoning_tokens / cache_creation_input_tokens / input_cache_creation_5m / input_cache_creation_1h …，见 `TierPrefillButtons.tsx:7-30` 的 OpenAI/Anthropic 预填模板）；
- `PricingTier`（1396-1421）+ UI `PricingSection/`（`TierPriceEditor`、`TierConditionsEditor`、`TierPrefillButtons`、`PricePreview`、`PriceUnitSelector`）、克隆 `CloneModelButton.tsx`。

我方 `models.tsx` 181 行 + `components/models/*`：匹配模式（最长前缀）+ 输入/输出/cache_read 单价 + token 分档（总 token 选档）+ `unit`（只认 `per_1m_tokens`，其它单位直接 400）。
- 我方多出：`ModelMatcher`（按真实模型名试匹配，`models.tsx:164`）、KPI（定义数/含分档/最便宜）。
- 我方缺：组织/默认层（只有一份文档，整份替换 `POST /api/v1/prices`）、`startDate`（历史价）、usageType 维度（cache 只有一档 `cache_read`）、tokenizer、克隆。

**2) 交互差异**
- 编辑：我方整份文档替换 + Modal（`ModelEditor`），保存后立即生效（`models.tsx:3`）；Langfuse 逐条增删改 + clone。
- 危险操作：我方删除有 `window.confirm` 且解释「会落到更短前缀或 default」（`models.tsx:78`），细节好。
- 无导入/导出、无「从默认表挑一条」的入口。

**3) 信息架构**
我方是 `平台 → 模型定义`（`shell.tsx:65`），不是 AI 可观测下一级；Langfuse 是 `Settings → Model definitions`（项目/组织两处）。定位一致（设置项而非分析页），但**我方 AI 可观测页面的成本依赖它，却没有任何一处链到 /models**（`cost` 页除外）。

**4) 数据口径**
- 匹配规则：我方「精确 → 最长前缀 → default」（`cost/cost.go:22-58`），Langfuse「项目 matchPattern → 组织 → Langfuse 默认」（`ModelsSettings.tsx:11-17`）；
- **default 兜底是差异点**：我方默认表带 `"default": {0.5,1.5}`（`config.go:329`），因此**任何模型都有价**（可能错）；Langfuse 匹配不到时成本为空（表格 `EmptyValue`，`TracesTable.tsx:930-940`）。前者「看起来完整」更危险。
- 分档：我方按「一次调用总 token」选档（`models.tsx:156` 说明）；Langfuse 的 `PricingTier` 带 `conditions`（`TierConditionsEditor`），按 usage type 组合条件——表达力差一档。
- 缓存：我方 `cache_read` 仅记录、当前 span 没有缓存写列（`models.tsx:157` 明说），Langfuse 有 7 种 cache 相关 usageType。

**5) 开箱即用缺口**
- 1 条 trace：**有成本**（默认表 13 条 + default 兜底，`config.go:327-345`）。
- 缺口：`gpt-4.1-mini`、`claude-sonnet-4`、`gemini-*` 这类新模型全部落 `default`（0.5/1.5），成本误差可达 10 倍；页面空态文案「没有定义时所有调用都按 0 计费」（`models.tsx:106`）与实际（有 default 兜底）**不一致**，属于误导性文案。
- 另一个缺口：`unit` 只支持 `per_1m_tokens`（`cost/model.go:11-14`），从 Langfuse 迁过来的 `TOKENS/CHARACTERS` 定义会被 400（注释说这是故意的，合理），但页面没有「批量转换/提示」的路径。

**6) 建议（≤3）**
1. **P1 / 4h**：修 `models.tsx:106` 的空态文案（说清「有 default 兜底，模型不认识时会用 default 价」），并在 AI 应用/链路/会话页的成本列加「按 default 价估算」的标记（后端 `cost.Match` 已返回 `kind=default`，`cost/cost.go:24-38`）。
2. **P1 / 6h**：扩充默认价目表（至少 top-30 商业模型 + 各家最新型号），或提供「一键导入 Langfuse 默认表」的转换器（写死在 `config.go` 比让用户手工填更靠谱）。
3. **P2 / 8h**：加 usageType 维度（先只加 `cache_write` + `reasoning` 两类），支撑 Anthropic/OpenAI 新计费模式。

---

### 2.15 属性映射 `/attr-mapping` → `src/pages/attr-mapping.tsx`

**1) Langfuse 对应功能 / 缺与多**
**Langfuse 没有对应页面。** 最接近的三处：
- 模型名归一 = `Model.matchPattern`（自建定义）；
- metadata 归一 = 搜索栏的 metadata JSON path 过滤（`EventsTable.tsx:12` `withMetadataPathOptions`，`1423` Metadata 列）；
- 方言归一在 SDK/摄入侧完成（OTEL 语义约定 + Langfuse SDK），服务端不做用户可配映射。

我方 `attr-mapping.tsx` 180 行 + `components/attr-mapping/{GroupList,RulesTable,TestPanel,api,types}`：映射组（有序、可启用）+ 规则（source / target / transform(lower|trim) / fallback）+ 「测试」tab 用真实 span 属性试映射 + 后端校验报错原样展示。
- 我方多出：整个功能（这是对标 SigNoz AI Observability 的 Attribute Mapping 做的，不是 Langfuse）。
- 硬约束写得很清楚：只影响展示与统计口径，不改原始属性、不改摄入解析（`attr-mapping.tsx:1-7`）。

**2) 交互差异**
- 组/规则两级编辑（左组列表 + 右规则表），有未保存提示（`dirty`）+ 错误横幅 + 「重新读取」。
- 空行保存时丢弃（`attr-mapping.tsx:93`），与话题规则页一致 —— 一致性做得好。
- 无「从真实数据生成建议」的能力（Langfuse 的 metadata path 是 observed options 自动收集，`observed-options.ts`）。

**3) 信息架构**
我方把它放在语义三件套第一步（`SemanticFlow.tsx:15-19`），菜单在 `AI 可观测` 组最后一项（`shell.tsx:34`），与流程顺序（应为第一）矛盾。Langfuse 无此概念，所以没有可比的 IA 结论——但这页的**归属**（AI 可观测 vs 平台/摄入）值得再确认：它影响的是「所有 span 的展示口径」，不限于 LLM。

**4) 数据口径**
- 我方：映射只改展示/统计（`attr-mapping.tsx:1-7`），但**"统计口径"具体影响哪些表/图，页面没有列出**，用户无法预判改了会不会影响成本或会话聚合。
- Langfuse：归一发生在写入路径（SDK/pipeline），因此不存在「同一份数据两套口径」的歧义。我方这个设计更灵活但**口径分裂风险更高**。

**5) 开箱即用缺口**
- 1 条 trace：本页**没有内容**（没有映射组），但也不阻塞任何页面（映射是可选叠加）。这是正确的默认。
- 缺口：没有内置示例组（比如「Phoenix → 平台字段」的现成组），用户要自己从零配；而 `llmonboarding.tsx` 的方言表已经把这套映射写死在文档里了 —— 两者可以打通。

**6) 建议（≤3）**
1. **P2 / 3h**：加「从三方言表生成示例映射组」按钮（把 `llmonboarding.tsx:39-63` 的 `DIALECTS` 转成规则），零配置可用。
2. **P2 / 2h**：页面顶部写清「映射影响哪些页面/指标」（白名单式列出），降低口径担忧。
3. **P2 / 2h**：菜单顺序与 `SemanticFlow` 对齐（与 2.7 建议 2 合并）。

---

### 2.16 接入指南 `/llm/onboarding` + `/datasources` → `llmonboarding.tsx` / `datasources.tsx`

**1) Langfuse 对应功能 / 缺与多**
Langfuse 的接入是**强制门**而不是一个页面：
- `TracesPage.tsx:24-58`：`hasTracingConfigured` 为 false 时整页替换成 onboarding（`tracingPageView.ts:1-9` 三态：checking / onboarding / table），并且 `refetchInterval: project?.hasTraces ? false : 10_000`（`TracesPage.tsx:31-40`）—— 接入成功后页面**自己**从 onboarding 变成表格；
- `features/traces/TracesSetupPage.tsx:26-80`：分步（1. Get API keys，直接内联 `ApiKeyDetailContent`）；
- `features/setup/components/TracesSetupOnboardingCard.tsx:31-34`：甚至给了一条「安装 Langfuse AI skill」的命令，把手把手做到极致；
- `features/sdk-version/hooks/useProjectSdkVersionInfo.ts`：检测上报的 SDK 版本，用于提示版本过旧。

我方 `llmonboarding.tsx` 424 行：三步说明 + **三方言对照矩阵**（`DIALECTS`，24 行 × 5 列，逐键写明「哪门方言发哪个键 → 落到平台哪个字段」）+ 「明确不采纳」表 + Python/Java/Go/curl 四段可复制代码 + **干跑解析器**（`DryRun` 调 `/api/v1/ingest/parse`，把粘进来的 OTLP JSON 按真实解码器解一遍，列出 kind/model/token/app/namespace/session/status）。
- 我方多出：三方言矩阵、干跑自检、「不采纳清单」。这三样是**明显优于 Langfuse**的部分，Langfuse 只有分步代码片段。
- 我方缺：① 不是一个「门」，只是菜单项（`shell.tsx:64`），用户可以先看空页面；② 没有「自动检测接入状态」（`/api/v1/ingest/parse` 只是干跑，不检查线上是否已有数据）；③ 没有 SDK 版本检测；④ 没有 API key 概念（我方是 OTLP 端点直收，无需 key）。

`datasources.tsx` 235 行：三类数据源（OTel 链路 / Prometheus / HTTP 日志）+ 状态四档（由事实推出：覆盖率>0 → 已接入 …）+ 测试连接（后端真发请求）+ 查看原始数据 + 采集管道 tab + 接入自检 tab。

**2) 交互差异**
- Langfuse：向导化 + 复制按钮 + 「等你第一条 trace」的自动轮询；我方：文档式长页（可搜索但需自己滚）+ 复制按钮 + 干跑。
- 发现性：Langfuse 的空表页会把人送来；我方要靠菜单和空态里的 `NextSteps`（`applications.tsx:102-106`）。

**3) 信息架构**
我方把「接入与数据源」（平台组）与「AI 接入指南」（平台组）拆成两个菜单项（`shell.tsx:63-64`），后者内容是 AI 专属；`applications.tsx` 的空态却链到 `/datasources`（`applications.tsx:71`）而不是 `/llm/onboarding`——**空态把人送去错的那一页**。Langfuse 用一个 gate 解决所有入口。

**4) 数据口径**
- 我方 `DIALECTS` 与后端实现一致（我逐条核对了 `otlp.go` 的常量与 `applyGenAIAttrs`：`ml_app`/`gen_ai.app.name`（74-86）、`langfuse.observation.*`（383-416）、`openinference.span.kind`（381/426）、`retrieval.documents`（270-277）、`tags`（279-282）、`ttft_ms`（283-287））。**文档与代码没有漂移**，这点很难得。
- Langfuse 的接入文档在官网，仓库里只有分步 UI（`TracesSetupPage.tsx`），没有等价的方言矩阵可核对。

**5) 开箱即用缺口（本页的核心）**
- 干跑 → 真实入库之间还差「时间窗」这一跳：`llmonboarding.tsx:194` 的自查命令是 `curl /api/v1/traces?from=15m`，但页面默认窗是全站 `6h`（`hooks.ts:15`）。二者不一致，测试者容易困惑。
- `/datasources` 的「接入自检」tab 与干跑是两条互不相通的路径（一个查线上覆盖，一个解离线样本），**没有「解完样本 → 去看线上是否已有这条」的闭环**。

**6) 建议（≤3）**
1. **P0 / 6h**：把「有没有 trace」做成 gate：`/llm/apps`、`/traces?filter=kind:llm`、`/sessions`、`/annotations` 等页面在「本环境从未收到任何 span」时，直接把空态换成「去接入」引导（复用 `llmonboarding` 的第 1、2 步 + 干跑组件），对齐 `tracingPageView.ts` 三态 + `TracesPage.tsx:31-40` 的自动轮询。
2. **P1 / 3h**：修 `applications.tsx:71` 的跳转目标（`/datasources` → `/llm/onboarding`），并把 AI 相关空态统一指向后者。
3. **P2 / 4h**：干跑成功后给「去链路页看这条 trace」的深链（干跑返回的 traceId/时间戳已有，`llmonboarding.tsx:255-268` 的 `ParseSpan` 里可加），把自检与真实数据接上。

---

## 3. 横向结论（表格外，三条）

**A. 表格内核**：Langfuse 把「列可见性 / 列顺序 / 行高 / 保存视图 / 选择批量 / peek」做成 `features/table` + `features/column-visibility` + `features/orderBy` + `features/filters` 四个可复用件（调用点见 `TracesTable.tsx:610-621,1304-1319,1351-1400,1542-1600`）。我方每个页面各自实现列与筛选（`TraceTableView.tsx`、`sessions.tsx` 的 `SESSION_COLS`、`quality.tsx` 的 `cols`、`annotations.tsx` 的 `cols`），**没有任何共享表格内核**。这是所有「交互差异」的根因，也是投入产出最高的一处重构（但属于架构级决定，需上层拍板）。

**B. 评分与成本的「一致性」**：我方在 4 处各自定义「通过」（评估页 `threshold`、应用页 `store/sqlite/applications.go:71`、会话页 `worstOf` 默认 0.7 `session.tsx:47-52`、标注页硬编码 0.7 `annotations.tsx:89`）。Langfuse 通过 `ScoreConfig`（含 min/max/categories）与统一聚合函数收敛。建议把「通过线」收敛为后端一处计算（P1，约 6h）。

**C. 开箱即用三方言实测口径**（本次审计的结论，不加新代码即可复述）：
| 方言 | `/llm/apps` | `/traces?kind:llm` | `/trace/:id` | `/sessions` | `/patterns` | 评分 | 成本 |
|---|---|---|---|---|---|---|---|
| OTel gen_ai（无 ml_app） | app=service（退化） | ✅ | ✅ | 需 session 属性 | 需规则 | ✅ 规则评估器 | ✅ 价目表 |
| Phoenix/OpenInference | app=service（退化） | ✅（`openinference.span.kind`） | ✅（`input.value`） | 需 `session.id` | 需规则 | ✅ | ✅ 但 cache 维度缺 |
| Langfuse 方言 | app=service（不采纳 project） | ✅（`observation.type`） | ✅（`observation.input/output`） | ✅（`langfuse.session.id`） | 需规则 | ✅ | ⚠️ 不采纳 `cost_details`，走价目表（可能落 default 价） |

依据：`otlp.go:75-87,259-260,261-262,268-280,281-292,383-497`、`config.go:327-345`、`evaluators.go:114-192`。

---

## 4. 汇总表：页面 × Langfuse 对应 × 差距 × 建议 × 优先级

| 我方页面 | Langfuse 对应（源码依据） | 我们的主要差距 | 建议 | 优先级 |
|---|---|---|---|---|
| `/llm/apps` `applications.tsx` | 无此页；dashboard 预置卡（`home-preset-registry.tsx:1-20`）+ metadata/version/release/tags 列（`TracesTable.tsx:951-1173`） | 无趋势/无详情；p95 隐性 24h 截断（`store/sqlite/applications.go:49`）；通过率分母是评分条数；无「未归属」归因 | ①空态与 p95 口径文案 §2.1-1 ②行内趋势 §2.1-2 ③空态主按钮改接入指南 §2.1-3 | P1 / P2 |
| `/traces?filter=kind:llm` `ApmTraceExplorer`+`TraceTableView` | `TracesTable.tsx`（列 786-1290、行高 610-621、列可见性 1304-1313、peek 1332-1340/1691-1693、批量 1542-1600、保存视图 1351-1400） | **行点击整页跳**；无 peek；无批量；无保存视图；无列顺序；facets 恒 501；无 Observation Levels/Tags/Metadata 列；无分页 | ①peek 抽屉 §2.2-1 ②traces facets 落地 §2.2-2 ③列顺序+行高+Levels 列 §2.2-3 | **P0 / P0 / P1** |
| `/trace/:id` `trace.tsx`+`span/*` | `TracePage.tsx`、`Trace.tsx`（布局 83-107）、`TraceDetailTabsBarList.tsx:10-15`、`TraceLogView/*`、`TraceMessagesView/*` | 缺 Log View / Messages / graph；缺可拖拽三栏；缺 trace⇄session scope；缺「从 span 建 Prompt/数据集」 | ①Log View §2.3-1 ②trace⇄session 切换 §2.3-2 ③右栏可拖拽 §2.3-3 | P1 / P1 / P2 |
| `/sessions` `sessions.tsx` | 会话视图模型（schema 2328-2370）、`useSessionSidebarData.ts`（分块+防抖）、`useSessionTraceTranscripts.ts`（并发 4） | 无保存视图/列设置/批量；`satisfaction` 空列；空态不指向「缺 session 属性」；成本改价不回填 | ①空态定向引导 §2.4-1 ②会话视图保存 §2.4-2 ③删/接 satisfaction + 列设置 §2.4-3 | P1 / P1 / P2 |
| `/sessions/:id` `session.tsx` | `ConnectedSessionMessagesView.tsx:20-60`、`useSessionConversationTimelineController.ts:30-45`、`useSessionObservationNavigation.ts` | 无虚拟化/分块；「对话视图」只是两行 preview；轮次=trace 数；无 observation 级下钻 | ①虚拟滚动对话时间轴 §2.5-1 ②轮次口径 §2.5-2 ③空态区分 §2.5-3 | P1 / P1 / P2 |
| `/patterns` `llm-topics.tsx` | Topics（`TopicConfig` 1750-1790、`TopicClusteringRun` 2663-2685、`TraceHeader.tsx:249-270`、`EventsTable.tsx:1788`） | **topic 不是可查询维度**；无链路徽标；无 Topics 列；话题由关键词而非模型 facet；空态归因错 | ①topic 变可筛属性 §2.6-1 ②空态归因 §2.6-2 ③规则试跑 §2.6-3 | **P1 / P1 / P2** |
| `/llm/topic-rules` `topicrules.tsx` | 无关键词规则；等价物是 `EvaluationRule`（schema 1616）+ 采样 `RuleSamplingSection.tsx` + 成本预估 `RuleEvaluatorCostEstimate.tsx` | 无触发/采样/模型概念；无预览；菜单顺序与流程顺序相反；PII 高危开关与日常编辑同屏 | ①规则预览 §2.7-1 ②顺序对齐 §2.7-2 ③PII 分区 §2.7-3 | P1 / P2 / P2 |
| `/quality?tab=evals` `quality.tsx` | `Evaluator`/`EvaluatorVersion`/`EvalTemplate`（schema 1464-1588）、`RuleFilterStep`/`RuleSamplingSection`/`RuleEvaluatorCostEstimate` | 无自动规则（无筛选+采样）；无成本预估；无模板库 UI；judge 缺失原因未解释 | ①自动规则最小版 §2.8-1 ②judge 不可用解释 §2.8-2 ③模板库 §2.8-3 | P1 / P1 / P2 |
| `/score-analytics` `score-analytics.tsx` | `ScoreAnalyticsHeader.tsx:29-45`、`useScoreAnalyticsQuery.ts:30-80,138-146`、`ScoreAnalyticsDashboard.tsx:104-122`、`ScoreAnalyticsNoticeBanner.tsx` | **前端计算 + 500 条上限**（`api.ts:29`）；无 object type；无时间趋势；分类/布尔分数按数值处理 | ①服务端聚合或显式采样提示 §2.9-1 ②按 dataType 路由分布 §2.9-2 ③object type 切换 §2.9-3 | **P0 / P1 / P2** |
| `/quality?tab=prompts` `quality.tsx` | `PromptTable.tsx:299-417`、`PromptDetail.tsx`、`PromptVersionDiffDialogContent.tsx`、`ProtectedLabelsSettings.tsx`、`Import/ExportPromptsDialogController` | 无版本历史/结构化 diff；无文件夹/标签/导入导出；无「从链路另存 Prompt」（但空态宣称有） | ①修空态谎言→补功能 §2.10-1 ②diff + Prompt 独立页 §2.10-2 ③导入导出 §2.10-3 | **P0（文案）/ P1 / P2** |
| `/llm/playground` `playground.tsx` | `MultiWindowPlayground.tsx:43-60`、`GenerationOutput.tsx:12-50`、`NoModelConfiguredAlert.tsx`、`StructuredOutputSchemaSection`、`CreateOrEditLLMToolDialog` | 单窗口单向试跑；纯文本模板（无 chat 消息/工具/结构化输出）；不能把输出回填；不能存回 Prompt | ①从 span 输入一键试跑 §2.11-1 ②双窗口 A/B §2.11-2 ③输出回填+存 Prompt §2.11-3 | P1 / P2 / P2 |
| `/quality?tab=experiments` + `/experiments/:id` | `ExperimentBaselineSelect.tsx`、`ExperimentComparisonSelect.tsx`、`ExperimentMetricStrip.tsx`、`datasets/*`（版本化/CSV/schema/diff） | 无基线/图表；数据集藏在实验 tab；纯文本条目需手动跑；无条目版本 | ①自动跑文本条目 §2.12-1 ②链路多选入数据集 §2.12-2 ③数据集独立+版本 §2.12-3 | P1 / P1 / P2 |
| `/annotations` `annotations.tsx` | `AnnotationQueuesTable.tsx`、`AnnotationQueueItemsTable.tsx:279-383`、`AnnotationQueueItemPage.tsx:268-370`、`UserAssignmentSection` | **无批量入队入口 → 队列只能靠人工**；无自动入队；无键盘流；队列名硬编码；低分阈值硬编码 0.7 | ①链路多选入队 §2.13-1 ②自动入队规则 §2.13-2 ③键盘流水线 §2.13-3 | P1 / P1 / P2 |
| `/models` `models.tsx` | `ModelsSettings.tsx:9-19`（三层回退）、`Model`/`Price`/`PricingTier`（schema 1339-1421）、`PricingSection/*`、`CloneModelButton` | 无组织/默认层；无 startDate；usageType 只有 cache_read 一档；无 tokenizer；空态文案与实际（有 default 兜底）矛盾 | ①修文案+default 价标记 §2.14-1 ②扩默认价目表/导入 §2.14-2 ③usageType 维度 §2.14-3 | P1 / P1 / P2 |
| `/attr-mapping` `attr-mapping.tsx` | **无对应页**（最近：`Model.matchPattern` + metadata path `EventsTable.tsx:12,1423`） | 我方独有；缺示例映射组；未说明影响面；菜单顺序与流程矛盾 | ①生成示例映射组 §2.15-1 ②写清影响面 §2.15-2 ③顺序对齐 §2.15-3 | P2 ×3 |
| `/llm/onboarding` + `/datasources` | 强制 gate（`TracesPage.tsx:24-58`、`tracingPageView.ts:1-9`、`TracesSetupPage.tsx:26-80`、`TracesSetupOnboardingCard.tsx:31-34`、`useProjectSdkVersionInfo.ts`） | 不是 gate（只是菜单项）；无自动检测接入；空态把人送去 `/datasources`；干跑与线上数据不闭环；无 SDK 版本检测 | ①做成 gate + 轮询 §2.16-1 ②修跳转目标 §2.16-2 ③干跑深链 §2.16-3 | **P0 / P1 / P2** |

---

## 5. 建议排期（按优先级聚合）

**P0（4 项，约 44h，建议一个迭代内做完）**
1. 链路表 peek 抽屉（16h，§2.2-1）
2. traces facets 后端落地 + 前端接上（12h，§2.2-2）
3. 评分分析服务端聚合或显式采样提示（10h，§2.9-1）
4. 「零数据 → 接入门」gate（6h，§2.16-1）+ 顺手带上两处文案修正（`applications.tsx:71` 跳转目标、`quality.tsx:545` 空态谎言，各 1h，已含在 44h 内）

**P1（12 项，约 110h）**：链路列能力（8h）、trace Log View（12h）、trace⇄session scope（8h）、会话虚拟化时间轴（16h）、topic 变可查询维度（10h）、评估自动规则（12h）、标注批量入队（8h）、自动入队规则（6h）、Prompt diff+独立页（10h）、playground 从 span 试跑（8h）、默认价目表扩充（6h）、通过线统一（6h）。

**P2（19 项，约 100h）**：列顺序/行高、Prompt 导入导出、playground 双窗口、数据集独立页、键盘流水线、属性映射示例组等。

> 注：工作量按「一人熟悉现有代码库」估算，含自测，不含联调与回归；peek 抽屉与 facets 落地都涉及后端契约（`/api/v1/facets` 现为 501，`facets.go:84-88`），排期需与后端并行。
