# 源码级对比：链路观测层（traces / sessions / trace-graph-view / trace detail tabs）

- 参考源码：`/tmp/refs/langfuse`，commit `e812de0`（`web/src/features/traces` 下 145 个 ts/tsx，合计 **63,425 行**；`features/scores` 5,207 行；`features/comments` 1,832 行；`features/sessions` 检出部分 2,422 行；`features/trace-graph-view` 检出部分 1,196 行）
- 我方源码：`/home/admin/obs-platform`，HEAD `5e2a1da`
- 本任务只读，未修改仓库任何文件、未执行 git/构建/重启。

## 0. 检出范围限制（影响所有"未验证"标注）

`/tmp/refs/langfuse` 本次只检出了 `web/src/features/**` 与 `packages/**`：

```
$ ls /tmp/refs/langfuse/web/src
features
$ ls /tmp/refs/langfuse/web/src/components   → 空目录
$ ls /tmp/refs/langfuse/web/src/hooks        → 空目录
```

因此凡 Langfuse 代码 `import` 自 `@/src/components/**`、`@/src/hooks/**`、`@/src/server/**` 的实现细节（如 `useLocalStorage` 的 key 语义、`jsonViewPreference.ts` 常量值、`DataTablePagination` 的 `TRACING_PAGE_SIZE_OPTIONS` 取值、`useMarkdownRenderCharacterLimit` 的阈值、`ScoresTable` 列定义、`sessions/components/**`、`trace-graph-view/layout|types|buildStepData`）**一律标 `未验证`**，只描述调用点与传入参数。`features/filters/config/traces-config.ts`（`getTraceFilterConfig`）同样未检出。

---

## 1. Trace 列表页

Langfuse 入口链路：`TracesPage.tsx` → `TracesTable.tsx`（1792 行）+ 通用表格设施（`DataTable`/`DataTableToolbar`/`useTableViewManager`，均在未检出目录）。`TraceSearchList.tsx` / `SearchProvider.tsx` 其实**不属于列表页**，属于 trace 详情左侧导航面板的"搜索命中列表"，见 §3。

| 能力 | Langfuse 实现（文件:行） | 我们的实现（文件:行） | 结论 | 差距/最小改动 |
|---|---|---|---|---|
| 页面入口/视图分流 | `features/traces/TracesPage.tsx:40-56`（`tracingPageView` 判据 → onboarding 兜底）+ `:99-109`（v4 分流 `ObservationsEventsTable` `:99-106` / legacy `TracesTable` `:107-109`） | `src/pages/traces.tsx:1-6` 只有 `<TraceExplorer profile="apm" />`；`TraceExplorer.tsx:32-33` 用 `profile` 切 apm/llm | 部分 | 我们无 V4 events 分支（不需要），也无"项目未配置 tracing"引导态；最小改动：空态里加一句"上报入口见 /llm/onboarding"，无需新页面 |
| 列定义（数量/宽度/二级表头） | `TracesTable.tsx:785-1300`，19 组：timestamp(150,`:788-792`)、name(150,`:795-799`)、input(400,`:802-826`)、output(400,`:827-851`)、levelCounts(150,`:852-876`)、latency(100,`:877-894`)、tokens(180,`:896-918`)、totalCost(130 带 `BreakdownTooltip`,`:919-944`)、environment(150,`:945-950`)、tags(150,`:951-975`)、metadata(400,`:976-1019`)、scores(`:1021-1035`, `defaultHidden`)、sessionId(`:1036-1061`, `defaultHidden`)、userId(`:1063-1088`, `defaultHidden`)、observationCount(`:1090-1100`)、status(`:1103-1120`)、version(`:1121-1145`)、release(`:1147-1172`)、traceId(`:1174-1180`)、cost 分组(`:1182-1223` inputCost/outputCost)、usage 分组(`:1224-1281` inputTokens/outputTokens/totalTokens)、action(70,`:1282-1298`) | `TraceExplorer.tsx:17-24` `ALL_COLS` 15 列（trace_id/service/agent/app/name/session_id/models/tokens/tools/duration_ms/span_count/error_count/cost_usd/eval/start_ms）；`:26-29` `DEFAULT_HIDDEN`（apm 隐藏 app/session_id/models/tokens/tools/eval；llm 隐藏 name/span_count/start_ms）；列数组与渲染在 `:628-656` | 部分 | 缺 4 类列：**metadata（400px JSON 列）**、**scores 展开为 N 个评估器列**（我们只有 1 个"评估"徽标，`:629-639`）、**cost/usage 二级表头分组**（`getSubRows` 子列）、**列宽可拖拽**（Langfuse 每列 `size`）。最小改动：`ALL_COLS` 加 `metadata`，`Table` 的 `ColDef` 加 `width`；scores 展开需先用 `scores` 接口拿评估器名集合（前端 `evals` 已能取到） |
| 列可见性/列序持久化 | `TracesTable.tsx:1305-1309` `useColumnVisibility`，localStorage key **`traceColumnVisibility-${projectId}${hideControls?"-hideControl":"-showControls"}`**；`:1310-1314` `useColumnOrder` key **`traceColumnOrder-${projectId}...`**（含列顺序，可拖动） | `TraceExplorer.tsx:120-134`：key **`obs:traceCols:${profile}`**，回退旧 key `obs:traceCols`，只存隐藏集合；`ui.tsx:1210-1240` `ColumnChooser` | 部分 | 缺"列顺序"（我们只有显示/隐藏）。最小改动：把 `hidden:Set` 换成 `{order:string[],hidden:string[]}`，Chooser 加 ↑↓ |
| 行高 | `TracesTable.tsx:610-618` `useRowHeightLocalStorage("traces","s")` + `:630-633` `isCompactRowHeight` + `customRowHeightMenu(rowHeights)`(`:1596`)；实现文件 `components/table/data-table-row-height-switch` **未验证**（预设档位未知） | `src/styles.css:32` `--h-row-dense: 32px`，`styles.css:153` `.tbl.dense tbody td{height:var(--h-row-dense)}`，无切换 | 缺 | 最小改动：`Table` 加 `rowHeight?: number`，写入 CSS 变量，列表页存 localStorage |
| 结构化筛选器 | `useSidebarFilterState(tracesFilterConfig, filterOptions, ...)` `:207-212,481-498`；筛选项来源 `:371-441`（`filterOptions` `useMemo`）：`traceName/traceTags/environment/level/userId/sessionId`（带 count）、`scores_avg/score_categories/score_booleans`、`latency/inputTokens/outputTokens/totalTokens/inputCost/outputCost/totalCost`；状态位置 `:449-478`：`stateLocation: "urlAndSessionStorage"` / peek 用 `peekContext` / `hideControls` 用 `memory`，sessionStorage 上下文键 `buildSidebarFilterSessionContextId(projectId, "user")` | `TraceExplorer.tsx:15` `FACET_FIELDS`（service/kind/model/agent/status/tool/prompt/provider/env/tenant 共 10 个）、`:237-246` `selFromQ` 从 DSL 反解勾选、`:294-313` `toggle()` 拼 `(a OR b)`；`:448-449` `<Facets>`（`ui.tsx:446-488`）；服务端 facet 走 `agentApi.facets(...,'trace')` `:221-233` | 部分（范式不同） | 我们以 **DSL 为唯一真值**（优点：可手输、可分享），Langfuse 以 **FilterState 数组为真值**（优点：值有枚举与计数、可 Zod 校验）。缺的具体能力：筛选值来自服务端枚举（我们只在 Facets 面板里有，输入框补全靠 facet，`:788-791` 已用）、筛选状态入 sessionStorage（刷新后我们只剩 URL 里的 query）。最小改动：把 `facets` 结果喂给 `QueryInput` 已有补全（`:788-791` 已用），并给 `FACET_FIELDS` 补 `user`/`session`/`score`（需后端 facet 支持，未验证现有 facet 字段全集） |
| 全文搜索语义 | `features/search-bar/hooks/useFullTextSearch.ts:22-34`：URL 参数 **`search`** 与 **`searchType`**（数组，取值 `TracingSearchType` = `id`/`content`/`input`/`output`，见 `:27-29` 注释），默认 `["id"]`，回退默认时**删除参数**（`:64-74`）；`TracesTable.tsx:515-523` 接线 | `TraceExplorer.tsx:760-820` 单一 DSL 输入框 + `:360-366` 把历史写 `localStorage['obs:queryHistory']`（保留 10 条）；`:759-836` `QueryInput` 补全 | 缺 | 我们没有"搜 ID / 搜正文 / 搜 input / 搜 output"的分域语义，全部靠 DSL 是做不出来的（DSL 只能表达字段谓词）。最小改动：在 `QueryInput` 旁加一个 `searchType` 多选（id/content/input/output），把值作为 `?st=` 传给 `agentApi.tracesQuery`（后端参数是否存在需另确认，未验证） |
| 排序 | `features/orderBy/hooks/useOrderByState.ts:18-21`：URL 参数 **`orderBy`**（`ObjectParam`），默认 `{column:"timestamp", order:"DESC"}`（`TracesTable.tsx:273-276`），peek 上下文改写 `:23-39` | `TraceExplorer.tsx:46` `sort` 为 `useState`（默认 `{key:'start_ms',dir:'desc'}`），传给 `Table` 后**前端排序当前页**（`ui.tsx:586-600`），只有 `duration_ms/span_count/start_ms/cost_usd` 列 `sortable`（`:651,652,655,654`） | 部分 | 两个问题：①排序不进 URL，链接不可分享；②Langfuse 是服务端 `orderBy`（`traces.all` 的 `orderBy: orderByState`，`:553`）——我们前端排只能排当前 50 行。最小改动：`sort` 落 URL 参数 `sort=`/`dir=`，并把 `agentApi.tracesQuery` 已有 `sort` 透传（`:207` 已经在传） |
| 分页 | `usePaginationState(0, 50, {page:"pageIndex", limit:"pageSize"})` `TracesTable.tsx:300-303`（URL 参数名 `pageIndex`/`pageSize`）；页大小选项 `TRACING_PAGE_SIZE_OPTIONS` `:1666`（**取值未验证**）；live-tail 窗口钉住 `usePaginationWindowPin` `:313-325` + `pinOnLeavingFirstPage` `:1652-1665` | `TraceExplorer.tsx:44-45` `page/pageSize` 为 `useState`，`:674-683` 上一页/下一页 + `[25,50,100,200]`；查询带 offset（`page*pageSize`，见 `:207`） | 部分 | ①分页不进 URL；②**我们翻页在持续写入时会重复/漏行**（offset 分页无窗口快照），Langfuse 用 `pinOnLeavingFirstPage` 把首页上界冻住。最小改动（性价比最高）：翻页时把 `range.to` 钉在当前时刻写进 URL（已有 `range` 机制：`:99-102` 初始化、`:207` 作为参数下发），即"翻页即冻结窗口" |
| 批量选择 | `RowSelectionState` `:222`；`useSelectAll(projectId,"traces")` `:304`（跨页全选）+ `:1469-1476` `selectedTraceIds`；`TableSelectionManager` `:635-641`；`selectedTraceCount = selectAll ? totalCount : n` `:1477`；批量动作 `TableActionMenu` `:1554`（删除/加标注队列/批量导出），带 Rbac + entitlement 门控 | `TraceExplorer.tsx:47-48` `selected:Set` + `picked:Map`，`:135-153` 键盘 `a/x/Esc`，`:425-446` 选择条（复制 ID/加入标注队列/导出所选/取消）；`:715-744` 批量入队弹窗（上限判断在 `:718,733`） | 部分 | 我们的"全选 `a`"只选当前页（`:147`），无跨页 selectAll；无批量删除；无异步删除的乐观隐藏（Langfuse `pendingTraceDeletions`，`:1411-1420`）。最小改动：`a` 改为 `selectAll` 布尔 + 服务端 filter（删除/导出都用 filter），显示"已选 N（=总数）" |
| Saved views | `useTableViewManager({tableName: TableViewPresetTableName.Traces, stateUpdaters:{setOrderBy,setFilters,setColumnOrder,setColumnVisibility,setSearchQuery}})` `TracesTable.tsx:1351-1382` → **服务端 preset**（保存列序/列可见性/排序/筛选/搜索），选中后 `onViewSelected` 重置分页与选择 `:1374-1381`；`validationContext` 用 `tracesFilterConfig.columnDefinitions` 校验陈旧 preset | `src/components/SavedViews.tsx:1-86`，`SAVED_KEY='obs:savedViews'`（`:6`），只存 `{name,query,win,star}`；接线 `TraceExplorer.tsx:154-156,329-331`；默认视图自动套用 `:178-185` | 缺（存储位置与内容都缺） | 我们只保存"查询串 + 时间窗"，**不保存列/排序/页大小**；且只在浏览器。最小改动：`SavedView` 加 `cols:string[]`、`sort`、`pageSize` 三个字段（纯前端、`SavedViews.tsx:5` 改一个 interface + `TraceExplorer.tsx:330` 应用时 set 状态），不需要服务端 |
| URL 状态 | `pageIndex/pageSize`(`:300-303`)、`orderBy`(`:273-276`)、`search/searchType`(`useFullTextSearch.ts:22-34`)、筛选走 `urlAndSessionStorage`(`:449-478`)；peek 参数 `["observation","display","timestamp","traceId"]`(`:1319`) | `TraceExplorer.tsx:187-201` 只写 `win/query/from/to/group`；`:158-176` 回读（`writtenRef` 防回声）；`page/pageSize/sort/selected/hidden` 全在内存 | 部分 | 见上三行，核心是"分页/排序/列"三样不进 URL |
| 行内 IO 单元格 | `TracesTable.tsx:802-851`：input/output 列用 `TracesDynamicCell` 二次拉取 I/O，`ConnectedIOTableCell singleLine={compactRows}`，`cellBackground: "gray"/"green"` | `TraceExplorer.tsx:17-24` 无 input/output 列；只有 `name`（入口）与 `tools/models` 摘要 | 缺 | Langfuse 列表页每行都能看输入/输出首行。最小改动：列表接口若已返回 `input_preview/output_preview`（`ATrace` 是否有该字段需确认，未验证）加两列 `clamp1` 渲染；否则要二次请求，成本高，建议不做 |
| 行预览 peek（不离开列表） | `usePeekNavigation({queryParams,expandConfig:{basePath:'/project/…/traces',pathParam:'traceId',reader:'trace'}})` `TracesTable.tsx:1315-1330`（`peekConfig` `:1332-1343`）+ `TablePeekViewTraceDetail`(`:1692`)，点行右侧开面板同时保持列表 | `TraceExplorer.tsx:627` `onRow={r => nav('/trace/'+r.trace_id)}` 直接跳页；`:659-670` 行内 `AskAI`/`加入标注队列`/`打开` | 缺 | 这是"广度优先排查"体验差异。最小改动：不使用抽屉也能改善——`onRow` 改为在新 tab 打开（`window.open`），保住列表状态；真正的 peek 需要把 `trace.tsx` 的瀑布抽成组件按 id 传参，估 1-2 人日 |
| 分组聚合 | Langfuse traces 表**没有 group-by**；最接近的是 v4 `features/events/components/EventsTable.tsx:525-538` 的 `useChartViewState`（表格↔图表视图，`viewMode/chartConfig` 走 URL）与 dashboard 的分组（目录未检出，未验证） | `TraceExplorer.tsx:85-86` `groupBy/groups` 状态（`groupBy` 初值从 hash 读）、`:187-201` 把 `group` 写 URL，`:564-575` 维度切换（service/model/agent/kind/status），`:576-608` 分组表（REQUESTS/ERRORS/ERR%/P95/COST/占比，`agentApi.analytics`） | **对齐/我方更全** | 列表页内建分组是我们的差异点，且已标注"REQUESTS 是 span 口径"（`:582`）。无改动建议；唯一小坑：`:587` 只有 `/^[\w.\-]+$/` 的值可点入查询，其余行 `noclick`，属合理设计 |
| 刷新 | sessionStorage **`tableRefreshInterval-${projectId}`** + `REFRESH_INTERVALS` 白名单 `TracesTable.tsx:213-232`（`useSessionStorage<RefreshInterval>` 在 `:219-226`），`useEffectiveRefreshInterval`(`:234`)；手动刷新只 invalidate 不重开窗口(`:246-260`) | `TraceExplorer.tsx:63` `useAutoRefresh(10_000, isLlm)`（LLM 视角 10s）；`:257-263` LIVE 三秒定时器；`:332` LIVE 开关 | 部分 | 我们没有刷新间隔选择与持久化；`LIVE 3s` 只在用户手动开启时跑（合理）。最小改动：把 `useAutoRefresh` 的间隔暴露成 5s/10s/30s 下拉，存 localStorage |
| CSV 导出 | `BatchExportTableButton` `TracesTable.tsx:1576-1588`（服务端异步导出，受 `batchExports:create` 权限） | `TraceExplorer.tsx:333` 直链 `/api/v1/export/traces.csv?from=…&query=…`；`:435-441` 所选行前端 `exportCsv` | 对齐（实现不同） | 我们是同步流式下载；大批量会打后端。无必须改动 |

要点（参数/算法差异）：

1. **页大小**：Langfuse 默认 `limit: 50`（`TracesTable.tsx:300`）与我方一致；但 Langfuse 页大小在 URL（`pageSize`），我方在 `useState`（`TraceExplorer.tsx:44`）。
2. **计数查询分离**：Langfuse 三路查询 `traces.all` / `traces.metrics` / `traces.countAll`（`:540-573`，`traces.all` 起于 `:556`，`orderBy: orderByState` 在 `:553`），metrics 用 `joinTableCoreAndMetrics` 后拼行、`isMetricPending` 单独占位（`:576-596`）；我方一次 `tracesQuery` 拿完（`:207-217`）。前者列表先出、指标后到，交互更快。
3. **过滤的时间上下界**：Langfuse 显式把时间窗转成两条 `timestamp >= / <=` 过滤（`:275-297`），行查询和计数查询用**不同**的窗口（`rowsDateRange` vs `dateRange`，`:311-325`）；我方把 `range` 直接作为参数传后端（`:207` 的第 5 个实参）。
4. **默认排序**：Langfuse `timestamp DESC`（`:273-276`）；我方 `start_ms desc`（`:46`），等价。
5. **列宽**：Langfuse 有明确 px（input/output 各 400，metadata 400，latency 100，tokens 180，cost 130，action 70）；我方 `Table` 无宽度概念（`ui.tsx:567` `interface Col<T> { key, label, right?, sortable?, cls?, render? }`，无 width）。
6. **筛选计数**：Langfuse 每个枚举值带 `count`（`:363-380` `{value,count}`）并参与排序 `sortOptionValues`（tags 无计数按 A-Z，`:366-368`）；我方 `Facets` 也带 `count/rate/outlier`（`TraceExplorer.tsx:225-230`），此点对齐。

---

## 2. Trace 详情布局

Langfuse 详情是**三面板 + 双 tab 层级**：左导航面板（树/时间线/图/搜索列表，`TracePanelNavigation`）、右详情面板（选中项，`TracePanelDetail` → `TraceDetailView` 或 `ObservationDetailView`），详情面板内部再分 4 个 tab（`DETAIL_TABS`）。我方是**单页 + 页级 tab + span 子 tab**。

| 能力 | Langfuse 实现（文件:行） | 我们的实现（文件:行） | 结论 | 差距/最小改动 |
|---|---|---|---|---|
| 面板布局 | `TraceLayoutDesktop.tsx`：`react-resizable-panels`（`:4-11`）；默认分割算法 `:46-65`——`INFO_COMFORTABLE_TARGET_PX=560`、`NAV_COMFORTABLE_MIN_PX=340`、`NAV_COMFORTABLE_MAX_PX=460`，`computeNavPercent = clamp(10..90, min(460, max(340, W-560))/W*100)`；最小宽 `NAVIGATION_PANEL_MIN_PX=260`、`DETAIL_PANEL_MIN_PX=360`、折叠 rail `COLLAPSED_PANEL_PX=40`（`:83-91`）；布局按 groupId 持久化（`Trace.tsx:83-110`：`trace-layout-v3` / `trace-layout-peek-v1` / `trace-layout-annotation-v1` 等） | `src/pages/trace.tsx:486-611` 用 CSS `trace-split` 两栏（`trace-main` + `legend-col`），`styles.css` 里有栅格宽度但**无拖拽分隔**、**无折叠**、无布局持久化 | 缺 | 最小改动：`trace-split` 加一个拖拽条（10-20 行原生实现，宽度存 localStorage）；不做 `react-resizable-panels` 迁移 |
| 导航面板视图切换 | `TracePanelNavigation.tsx:30-68`：`?view=timeline|graph` 决定渲染 `TraceTimeline`/`TraceGraphView`/`TraceTree`/`TraceSearchList`；**有 query 时用扁平搜索结果列表替换树，但时间线保留（原地高亮）**（`:47-66` 注释与分支）；开关 UI 在 `TracePanelNavigationHeader.tsx:134-235`（tree/timeline/graph 三段 + 溢出菜单"Expand/Collapse all"） | `src/pages/trace.tsx:484` 页级 tab `瀑布/span 列表/统计/火焰图/评估/评论`；`trace.tsx:437-449` 工具条里"时间线（flat）"开关；搜索只做高亮（`ui.tsx:835-845`） | 部分 | 我们"时间线"是瀑布的平铺模式而非独立视图，可接受；但**搜索时没有结果列表**（只有变淡+祖先保留）。最小改动：`ui.tsx Waterfall` 之外加一个 `SpanSearchList`（复用 `trace.tsx:721-770` 的 span 表、按 `ui.tsx:840-841` 的 `hit` 集合过滤，~40 行） |
| 详情 tab 组成 | `constants/detailTabs.ts:1` `DETAIL_TABS = ["preview","attributes","scores","log"]`；可见性 `fns/getDetailTabs.ts:17-23`：`scores: canViewScores && !isAnnotationMode`，`log: (target==="trace" \|\| isV4) && hasObservations && !isAnnotationMode`；标签 `TraceDetailTabsBarList.tsx:8-13`（Preview / Metadata / Scores / Log View），溢出收进菜单（`:61-71`） | span 子 tab `trace.tsx:502`：`概览/输入输出/评分/事件/属性`；页级 tab `trace.tsx:484` | 部分 | 我们有"概览/事件"（Langfuse 没有），缺 **Log View（可展开行的观察表）**；Langfuse 的 "Metadata" tab 还含 `modelParameters` 分区（`DetailAttributesTab.tsx:97-140`）。最小改动：把 span 子 tab 里的"属性"扩成两段（attributes + model parameters，参数从 `sel.attrs` 里取 `gen_ai.request.*` 等，需数据侧确认） |
| tab 状态入 URL | `contexts/SelectionProvider.tsx:44` `DEFAULT_TAB="preview"`；`:112` `useQueryParam("traceTab")`；`:205-208` 非法值回落；`:220-226` 切 tab 时**与默认相同则删除参数**；`pref`(formatted/json) `:113,216-226` 同样"默认即删"；移动端 `mobileTab` `:114-124` | `trace.tsx:195-196` `spanTab`、`view` 都是 `useState`；只有选中 span `?span=`（`:513`）和 `?focus=`（`:213`）在 URL | 缺 | 分享"我正看某个 span 的评分 tab"做不到。最小改动：`view`/`spanTab` 各加 4 行（初始化读 `sp.get`、变更写 `setSp(...,{replace:true})`），并在默认值时不写参数 |
| 布局上下文（peek/annotation/mobile） | `TracePresentation`（`TracePresentationProvider`）+ `TraceLayoutMobile`（`Trace.tsx:909-913` 按 `useIsMobile()` 分派）；`DEAD` 布局键见上 | 无移动端分派，无 peek/annotation 上下文 | 缺 | 我们只有全屏页。短期建议不做（改动面大、收益低），记入"已知差距" |
| 虚拟化参数（详情日志/IO） | `constants/traceViewConfig.ts:14-72`：`logView.virtualizationThreshold=350`；`rowHeight={collapsed:28, expanded:150}`；`maxIndentDepth=5`；`indentPx=12`；`prefetch={rootMargin:"100px", debounceMs:250}`；`batchFetch.concurrency=10`；`downloadThreshold = TRACE_DOWNLOAD_OMIT_LARGE_FIELDS_THRESHOLD = 350`（`constants/traceDownloadConfig.ts:1`） | `ui.tsx:903-905`：`ROW_H=26`、`VIRTUAL_THRESHOLD=120`、`OVERSCAN=12`（瀑布）；span 列表无虚拟化，只有 `spanTableCap` 分步渲染（`trace.tsx:208,757,760-768`，初始 500、每次 +1000） | 缺（不同对象） | Langfuse 的 350/28/150 是**可展开日志表**（行高随展开变化），我们的 120/26 是**瀑布树**，不是同一对象的同一参数，不能直接比大小；真正要对齐的是"span 列表 tab"：应虚拟化（阈值可沿用 350，行高 28） |
| 头部信息徽标 | `TraceHeader.tsx:192-298`：latency/cost/tokens/user/topic/scores/corrected/tag 全部构造成 `{label, searchText}` 的**可点筛选 chip**（如 `searchText: "cost 0.0123"`、`"tokens 1234"`、`"tag xxx"`） | `trace.tsx:410-427` `TagChip` 只展示（agent/service/span/model/token/cost/开始），不可点 | 部分 | 最小改动：`TagChip` 加 `onClick`，把 `trace.tsx:414-426` 的每个 chip 改成 `nav('/traces?query='+encodeURIComponent('model:'+v))`（DSL 已支持这些字段，见 `TraceExplorer.tsx:752-757` 的 `FIELDS`） |
| 统计 / 火焰图 | **Langfuse 没有**统计与火焰图 tab（导航面板只有 tree/timeline/graph + 详情 tab） | `TraceStats.tsx:36-51` `aggregate()`（按 `service\0name` 聚合 count/total/self/min/max，`selfOf()` 用子区间**并集**扣减，`:13-34`）；`:53-81` 统计表 10 列；`:84-115` 火焰图（宽度=自身耗时占比） | **我方独有** | 无改动；注意 `trace.tsx:300-304` 与 `TraceStats.tsx:13-34` 各有一份自身耗时算法（前者简单累减、后者并集），数字可能不一致——建议统一调 `TraceStats.selfOf` |

要点：

1. **Langfuse 详情面板是"选中驱动"**：`TracePanelDetail.tsx:100-165` 按 `selected.kind`（observation/loading/not-found/error/trace）分派，且 observation 数据**从 id 现取**而非依赖树（`:74-84` 注释：树被截断时也能打开）；我方 `trace.tsx` 只能从已加载的 `d.spans` 里找（`:518-520,587-590`），span 超过 5000 上限（`:200,447`）就点不开。
2. **面板折叠**：Langfuse 两侧面板都可折叠为 40px rail，且折叠状态下用 `overflow-x-auto` 兜住双面板最小宽（`TraceLayoutDesktop.tsx:67-91` 注释）；我方无折叠。
3. **加载态**：Langfuse `TraceDetailBody.tsx:42-45` 冷启动渲染 `<Trace isLoading>`，切 trace 时用 `useLatched` 保持旧 key 只重挂一次（`:36-41`）；我方 `trace.tsx:193` 直接 `loading` 整页骨架，切换 trace 会闪。
4. **tab 溢出**：Langfuse tab 多到放不下时进溢出菜单（`TraceDetailTabsBarList.tsx:23-28` 注释）；我方 6 个页级 tab 平铺，窄屏会挤（`trace.tsx:484`）。
5. **详情 tab 的懒加载/刷新**：切到 scores 时才 `refreshTraceScores()`（`TraceDetailView.tsx:258-266` + `hooks/useRefreshTraceScores.ts:22-45`，v4 时走 `events.scoresForTrace` 重取并回写缓存）；我方评分在进页面时一次性拉（`trace.tsx` 的 `reloadEvals`），人工评分提交后重拉。

---

## 3. 树与时间线（含 Log View 列/偏好/下载、Waterfall 虚拟化）

| 能力 | Langfuse 实现（文件:行） | 我们的实现（文件:行） | 结论 | 差距/最小改动 |
|---|---|---|---|---|
| 树的虚拟化 | `VirtualizedTree.tsx`：`@tanstack/react-virtual`（`:16`）；`overscan = 16`（`:57`，注释明确"是行数不是像素，旧值 500 被误解"）；`defaultRowHeight = 37`（`:58`）；`paddingStart = 8`（`:60`）；`getItemKey = node.id`（`:107`，注释 `LFE-10591`：按 index 缓存导致 collapse 后行重叠）；`measureElement = getBoundingClientRect().height` **动态行高**（`:110-113`）；测量缓存按 id 迁移 | `ui.tsx:811-1006` `Waterfall`：手写滚动窗口，`ROW_H=26`（`:903`）、`VIRTUAL_THRESHOLD=120`（`:904`）、`OVERSCAN=12`（`:905`）；`rows.length>120` 才启用（`:906`）；`position:absolute + top` 定位（`:941-945` 与 `rowTop` `:923`） | 部分 | 我们是**固定 26px 行高**（`styles.css:224` `.wf-row{height:26px}`），所以只需要简单窗口；Langfuse 行高随 score 徽标换行动态变化（`:98-106` 注释）。阈值差异（120 vs 无阈值+动态）不是问题，**但注意 `ui.tsx:916-921` 的 effect 里写死 `26`/`12` 而非 `ROW_H`/`OVERSCAN`**，改常量会不一致 |
| 滚动到选中项 | `VirtualizedTree.tsx:121-168`：`align: isInitial ? "center" : "auto"`，用两个 `requestAnimationFrame` 等测量完再标记完成；行不存在（被折叠/被过滤）时**保持 pending**（`:138-142`） | `trace.tsx:316-323`（`scrollIntoView` 在 `:322`）`document.querySelector('[data-span-id=…]').scrollIntoView({block:'center'})` — 只对"问题 span 跳转"生效，选中 span（点树/URL `?span=`）不自动滚动 | 部分 | 最小改动：`ui.tsx` 里在 `selectedId` 变化时用 `vRef` 计算行号 `(selectedId→index)*ROW_H` 后 `scrollTop = …`（~10 行），比 querySelector 稳 |
| 折叠策略 | `SelectionProvider.tsx`：`collapsedNodes:Set`、`expandAll()`、`collapseAll(ids)`（`:66-69,260-300`）；导航面板头"Expand all/Collapse all"递归收集 id（`TracePanelNavigationHeader.tsx:160-185`）；**切 scope（trace↔session）时自动展开挡住选中项的折叠祖先**：`TraceTree.tsx:94-108` + `fns/getCollapsedAncestors.ts` | `trace.tsx:199` `collapsed:Set`；`:442-443` 折叠全部/展开全部（只折叠"有子节点"的 span，`:442`）；键盘 `[` `]` `o` `p`（`:374-378`）；点行小三角 `ui.tsx:958` | 对齐（策略层面） | 缺"选中项被折叠时自动展开祖先"——用 URL `?span=` 直达深层 span 时，如果祖先被折叠（例如用户按过"折叠全部"），瀑布里看不到它。最小改动：`trace.tsx` 在 `setSel`/URL 应用后，沿 `parentSpanId` 链把祖先从 `collapsed` 删掉（~8 行） |
| 缩进上限 | `fns/visualDepth.ts:30-44`：`TREE_VISUAL_DEPTH={indentPx:20, reservedPx:220, minDepth:8, maxDepth:32}`，`computeMaxVisualDepth = min(32, max(8, floor((W-220)/20)))`；`GUTTER_VISUAL_DEPTH={indentPx:14, reservedPx:120, minDepth:6, maxDepth:32}`；`VirtualizedTree.tsx:68-83` 用 `ResizeObserver` 实时算 | `ui.tsx:950` `paddingLeft: 6 + d*14` 无上限 | 缺 | 深链（Langfuse 注释提到过 1400 层）我方名称列会被挤没（名称列固定 420px，`styles.css:226`）。最小改动：`Math.min(d, 24)*14`（1 行） |
| 树上每行内容 | `components/SpanContent.tsx`（未逐行读）+ `VirtualizedTreeNodeWrapper` 画树线（`treeLines:boolean[]`、`isLastSibling`，`flattenTree.ts:8-13`）+ 选中/匹配高亮（`TraceTree.tsx:163-190`：`bg-light-blue` 选中、`opacity-50` 非匹配变暗） | `ui.tsx:958-990`：caret + 颜色点 + kind + name + service + `⇢` 跨服务 + error 徽标 + **self 耗时占比条**（`:967-970`）+ 耗时 + 聚焦按钮 | **对齐，部分更强** | 我们有 self 耗时条与跨服务标记（Langfuse 树行没有），Langfuse 有树线（`treeLines`）与评论数徽标（`TraceTree.tsx:130` `commentCount`）。最小改动：加评论数徽标（`trace.tsx` 已有 `comments`） |
| 搜索命中列表 | `TraceSearchList.tsx:42-46` 用 `fns/matchesSearchQuery.ts` 判定，`:71-85` `VirtualizedList estimatedItemSize={48}`；行内容 `TraceSearchListItem.tsx:58-71` 复用 `SpanContent` + 显示 `depth n • +相对时间 • +距父相对时间` | 无（只有瀑布变淡） | 缺 | 见 §2 第 2 行建议 |
| 时间线（甘特） | `TraceTimeline/TraceTimeline.tsx:47-166`：`rowLayout` 两档 `packed|tree`，localStorage key **`timelinePackedLayout`**（trace，默认 false）与 **`timelinePackedLayoutSession`**（session，默认 true，`:62-79`），含 legacy key 迁移（`timelineCompactLayout*`，`:27-45`）；`barColor="type"`、`compress={false}`、`dimUnselected`（`:144-163`）；行内只显示 cost（`metricsOf`，`:133-140`，注释说明试过 score/comment/热力"被拿回去了"）；渲染器 `TraceTimeline/components/Timeline/**` —— **本次检出缺失，未验证** | `trace.tsx:444` "时间线"开关 → `ui.tsx:852` `flat ? [...spans].sort(by start) : roots` 平铺；`:438-449` 工具栏按钮；`:167-171` "上色 service/kind" | 部分 | 我们没有"行数压缩（packed）"与"不活跃行变暗"；最小改动：`Waterfall` 加 `packed` 布尔（同名 span 合并成一行 + `×N`），~30 行 |
| Log View 列定义 | `TraceLogView/useLogViewColumns.tsx:34-86`，4 列：`observation`（`flex-1`，`LogViewObservationCell`）、`depth`（`w-12`，`L${depth}`）、`start`（`w-12`/`w-20` 随毫秒开关，`formatRelativeTime(startTimeSinceTrace)`）、`duration`（`w-16`，`formatDuration(start,end)`） | `trace.tsx:736-756` 7 列：`span/kind/service/耗时(带横条)/自身耗时/状态/开始` | 部分 | 我们的列更"信息密集"，但没有**相对时间（距 trace 起点/距父）**——排查串行化关键。最小改动：`trace.tsx:741-756` 的列数组里加一列"相对" `ms(r.start - t0)` |
| Log View 偏好持久化 | `useLogViewPreferences.ts:11-26`：localStorage **`logView-indentEnabled`**（默认 false）、**`logView-showMilliseconds`**（默认 false）；缩进在深度超限时禁用（`TraceLogView.tsx:207-215`：`maxChildrenDepth > INDENT_DEPTH_THRESHOLD(5)` → `indentDisabled`） | 无任何 span 列表偏好持久化 | 缺 | 最小改动：把 `svcFilter`（`trace.tsx:209`）与"是否显示自身耗时列"存 localStorage（10 行） |
| Log View 展开行/持久化 | `TraceLogView.tsx:148-179`：展开集合存 `formattedExpansion` 上下文的 **`logViewRows:${traceId}`** 键；每行 IO 展开另有 **`log:${node.id}`** 键（`:256-263`）；工具栏"Expand all"在虚拟化模式下禁用（`LogViewToolbar.tsx:215-243`） | 无展开行（span 详情是独立卡片 `trace.tsx:494-600`） | 缺 | 属"表格里内联 IO"能力，是 Langfuse 排查主路径；改动量 ≥150 行（要在 `Table` 里支持可展开行 + 虚拟化）。建议进 P1 而非 P0 |
| Log View 下载/复制 | `useLogViewDownload.ts:49-122`：两档——`isCacheOnly`（`observations >= 350`，`TraceLogView.tsx:145-146`）时 `buildDataFromCache()` 只导出已缓存 I/O；否则 `loadAllData()`；失败 id 列表 → 警告 toast（`:71-87`）；序列化用共享 `stringify` 解 `\uXXXX`（`:45-48` 注释） | `trace.tsx:731-736` `exportCsv('spans-…csv')` 纯前端 CSV，仅 8 个元数据列，不含 I/O | 部分 | 最小改动：现在导出的是 CSV 元数据；加一个"导出 JSON（含已加载 I/O）"按钮复刻 `stringify(observations)`（10 行） |
| 观察表虚拟化 | `TraceLogView.tsx:141-146` `isVirtualized = observations.length >= 350`；`:424-428` 传 `overscan={100}`、`collapsedRowHeight={28}`、`expandedRowHeight={150}`；JSON 视图模式下虚拟化时**直接不渲染**（`:403-405` `currentView === "json" && !isVirtualized`） | `ui.tsx:568-643` `Table` 全量渲染无虚拟化；`trace.tsx:208,757` 分步渲染 500/+1000 | 缺 | 500 行×7 列 ≈ 3500 DOM，尚可；但 `trace.tsx:757` 每次 +1000 会一次性挂 1000 行（约 7000+ DOM）。最小改动：把 `Table` 的 `tbody` 套一层窗口化（沿用 `ui.tsx:903-941` 的写法，~30 行），阈值可设 200 |

要点（参数对照）：

1. **树/瀑布行高**：Langfuse `defaultRowHeight=37`（estimate）→ 实测动态（score 徽标换行会更高）；我方固定 `26px`（`styles.css:224`，与 `ui.tsx:903` 的 `ROW_H` 必须同步）。
2. **overscan 语义**：Langfuse 是**行数** 16（`VirtualizedTree.tsx:54-57` 明确纠正过把 500 像素当行数的 bug）；Log View 是 100 行；我方瀑布 12 行。"数字谁大"没有意义，差异在于 Langfuse 的 Log View 行高可达 150px（展开），所以 100 行的 overscan 是合理的。
3. **虚拟化阈值**：Langfuse Log View **350**（`traceViewConfig.ts:19`）；我方瀑布 **120**（`ui.tsx:904`）。两者对象不同；若要把 span 列表虚拟化，建议沿用 350 以复用同一套心智。
4. **缩进**：树 20px/层、上限 `min(32, max(8, (W-220)/20))`；时间线 gutter 14px/层；Log View 12px/层且深度 >5 关闭缩进；我方瀑布 14px/层无上限（`ui.tsx:950`）。
5. **搜索防抖**：Langfuse 详情内搜索 500ms（`SearchProvider.tsx:25-32`，另有 `setSearchQueryImmediate` 供 Enter 立即生效，`:33-36`）；我方 `trace.tsx:441-442` 输入即时过滤（本地数据，无需防抖）。
6. **表格 IO 加载**：Langfuse 预取用 `rootMargin:"100px"` + 250ms 防抖 + 并发 10（`traceViewConfig.ts:49-71`），并有 `useHandlePrefetchObservation`（hover 预取）；我方无预取——hover 行不发请求，点开才拉（`trace.tsx:518-520` 从已加载的 `d.spans` 里取，不额外请求）。

---

## 4. IO 预览

| 能力 | Langfuse 实现（文件:行） | 我们的实现（文件:行） | 结论 | 差距/最小改动 |
|---|---|---|---|---|
| 视图切换 + 持久化 | `IOPreview.tsx:168-174`：`useLocalStorage(JSON_VIEW_PREFERENCE_STORAGE_KEY, DEFAULT_JSON_VIEW_PREFERENCE)`（常量定义在 `components/ui/jsonViewPreference.ts` —— **未检出，具体 key 名与默认值未验证**）；三档 `pretty`/`json`/`json-beta`（`:138-200`），只渲染当前视图（`:128-137` 注释：避免双 DOM 树）；切视图时 `startPreserveScroll`（`:176-180`）+ 打点 `trace_detail:io_mode_switch`（`:184-190`） | `ui.tsx:776-808` `JsonTree` 单视图（展开/折叠 + 截断展开），无切换、无持久化；IO 在 `trace.tsx:517-526` 直接 `<dd>{raw?.input_preview}</dd>` 纯文本 | 缺 | 最小改动：IO tab 改用 `JsonTree data={JSON.parse(preview)}`（失败回退文本），再给 `JsonTree` 加一个 `raw` 开关存 localStorage。**注意 `ui.tsx:784` 在 `if` 分支里调用 `useState`，违反 hooks 规则**（条件 hook），加视图切换前必须先修 |
| 对话（ChatML）渲染 | `hooks/useChatMLParser.ts:40-49` `ChatMLParserResult` 字段：`canDisplayAsChat`、`allMessages`、`additionalInput`、`allTools`、`toolCallCounts`、`toolCallsByName`、`messageToToolCallNumbers`、`inputMessageCount`；`parseChatML()` `:199-233` 组合 `normalizeInput`/`normalizeOutput`/`cleanLegacyOutput`/`combineInputOutputMessages`（来自 `@langfuse/shared`）；`parsers/toIOPreview.ts:324` `canDisplayAsChat: allMessages.length > 0`；`useIOPreviewParser.ts:10-14` 再加一层 `isOnlyJsonMessage` 判据 | **无**（无 ChatML 归一化、无消息气泡、无 tool_calls 渲染）；`trace.tsx:517-526` 只有 `input_preview`/`output_preview` 两段字符串 | 缺（最大差距） | 这是"LLM 链路体验"的核心。最小可交付版（不引 shared 包）：①`useMemo` 把 `JSON.parse(preview)` 成数组；②若元素形如 `{role, content}` 则渲染气泡（role 着色 + content 保留换行 + `<pre>` 代码块）；③`tool_calls[].function.name/arguments` 折成一行"→ tool(args)"。约 120-180 行新组件 `src/components/IOPreview.tsx` |
| 消息折叠策略 | `IOPreviewPretty.tsx:78-79`：`EXPANDED_TAIL_LENGTH = 3`、`FOLD_ABOVE_MESSAGES = 6`；`:481-486` 超 6 条时折叠中间、保留尾部 3 条，按钮文案 `${otherMessagesCount} other messages`；`:302` `othersOpen` 状态 | 无 | 缺 | 与上一条同批实现（10 行逻辑） |
| Markdown 渲染 | `IOPreviewPretty.tsx:1031-1092` 用 `MarkdownViewController`/`MarkdownViewContent`（`@/src/components/ui/**` **未检出**）+ `canRenderContentAsMarkdown(content, characterLimit)`（`:497,1021`）；体积门限来自 `useMarkdownRenderCharacterLimit()`（`:430`，hook 未检出 → **阈值未验证**），`estimateSize()` 估算 JSON 体积判 `totalSize <= characterLimit`（`:433-466`） | `src/components/Md.tsx:1-70+` 极简 markdown（标题/列表/代码块/加粗/行内 code/链接），**只被 Copilot 使用**（`Copilot.tsx:557`）；trace IO 不用 | 缺 | 我们已有 `Md`，只需在 IO 气泡里对 assistant 内容套 `<Md>`（1 行/处）。这是最高性价比改动 |
| 体积门限（防崩） | `IOPreview/fns/jsonViewSizeGate.ts:39` `JSON_VIEW_RENDER_CHAR_LIMIT = 2_000_000`（字符，非字节，注释给了取舍依据）；`:60` `JSON_VIEW_RENDER_ROW_LIMIT = 3_333`（行，`countJsonRows` 统计）；`probeJsonField` 只 `JSON.stringify` 一次供"判断/预览头/下载"共用（`:18-22`）；超限走 `LargeJsonFieldFallback`（`IOPreviewJSONSimple.tsx:99-110`）；Beta 视图用它当虚拟化阈值 `IOPreviewJSON.tsx:49,316-345` | `ui.tsx:781` `STR_CAP = 2000`（**2000 字符**，仅对字符串值截断，展开看全文，`:785-787`）；非字符串数组/对象递归展开无门限 | 部分（差 3 个数量级） | 我们 2000 字符对比 Langfuse 2,000,000 字符门限：不是同一量级的目标（我们用于"可读性"，Langfuse 用于"防崩"）。真正缺的是**节点数门限**：一个 20MB 嵌套 JSON 在我们这里是递归渲染 → 卡死。最小改动：`JsonTree` 加 `rowsLeft` 计数（每渲染一个节点 -1，到 3333 停止并显示"已折叠 N 行，点此下载"），~15 行 |
| 工具调用渲染 | `components/ToolCallInvocationsView.tsx:46-143`（按 `message.tool_calls` 渲染调用序列）+ `useChatMLParser` 的 `toolCallsByName/invocationNumber` 记为"第 N 次调用" | 无 | 缺 | 与对话渲染同批 |
| 截断提示 | `TraceTruncationNotice.tsx:50-84`：`rank` 三档（0 仅截断 / 1 还加载了选中项 / 2 选中项父节点也缺失而置顶），`dismissedRank` 只记住"已关闭到哪一档"（`:25-29`），文案明确"服务端到上限就停止计数，所以只能知道 'more than this'"（`:65-72`） | `trace.tsx:447` 一行静态文字"明细接口已达 5000 span 上限"；`trace.tsx:200-201` 注释说明 5000 上限 | 对齐（形态简化） | 我们的提示不可关闭、也没有"选中的 span 是单独加载/父节点缺失"的说明。最小改动：给这行加 `×`（`dismissed` state）+ 一句"你打开的 span 是单独加载的" |
| I/O 分区标题/复制 | `IOPreview` 用 `IOSection`（title + copy + 展开/折叠全部行，`DetailAttributesTab.tsx:57-92`） | `trace.tsx:583-598` 属性 tab 有"复制 JSON"按钮；IO tab 无复制按钮 | 部分 | 最小改动：IO tab 两个 `<dd>` 各加一个复制按钮（复用 `trace.tsx:596-598` 的写法） |

要点：

1. **架构差异**：Langfuse 把 IO 渲染拆成 `IOPreview`(路由) / `IOPreviewPretty`(1446 行) / `IOPreviewJSON`(837 行) / `IOPreviewJSONSimple`(364 行) + `AdvancedJsonViewer`(1311 行) + `JSONTableView`(403 行)，合计 **~4,400 行**；我方 IO 是 `trace.tsx` 里 10 行 `<dd>`。量级差距约 400×。
2. **`JsonTree` 的 hooks 缺陷**：`ui.tsx:776-791` 在 `if (data === null || typeof data !== 'object')` 分支内调用 `useState`（`:784`）。当前能工作只是因为"同一个节点不会在标量/对象之间变化"，一旦视图切换或补丁数据出现类型翻转就会抛 "Rendered more hooks than during the previous render"。**建议在任何 IO 增强之前先修**。
3. **截断语义**：我们是"单个字符串值超 2000 字符就截断并提示点击展开"，只影响 `children` 且不需要展开全部；Langfuse 是"整字段字符数超 2M 或行数超 3333 就直接换 fallback 视图（预览头 + 下载）"。我们缺"下载原文"逃生口。
4. **视图持久化的 key**：Langfuse 的 `pref` 还会写进 URL（`SelectionProvider.tsx:113,216-226`，与 localStorage 默认值一样时不写），因此"我偏好 JSON"可分享；我方无。
5. **state 解析**：Langfuse 解析前用 `deepParseJson(input,{maxSize:300_000,maxDepth:25})`（`useIOPreviewParser.ts:34-51`），metadata 用 `maxSize:100_000`；我方直接显示后端 `*_preview` 字符串，没有二次解析，也没有"这层 JSON 是字符串化的 JSON"的递归解包。

---

## 5. Scores tab / Comments / Annotation

| 能力 | Langfuse 实现（文件:行） | 我们的实现（文件:行） | 结论 | 差距/最小改动 |
|---|---|---|---|---|
| Scores tab 可见性 | `fns/getDetailTabs.ts:17-23`：`scores: canViewScores && !isAnnotationMode`；`canViewScores = useIsAuthenticatedAndProjectMember(projectId)`（`TraceDetailView.tsx:135-144`） | `trace.tsx:502` 恒定显示"评分"tab（计数 `(sel.parentSpanId ? 该 span 的 evals : 全部)`） | 对齐 | 我们无权限模型，不做改动 |
| Scores tab 内容 | `TraceDetailView.tsx:497-585`（`attributes` tab `:497-552`、`log` tab `:556-563`、`scores` tab `:568-585`）；分数表组件 `@/src/features/scores/ScoresTable`（**检出缺失，列定义未验证**）；`features/scores` 共 5,207 行 | `trace.tsx:527-556`：表格列 `评估器/分数/阈值/结论(通过/未通过)/理由/来源(人工/模型/规则)/删除`，阈值默认 0.7（`:546`）；根 span 显示链路级全部评分（`:531-532`）；非根非 llm span 显示"不参与自动评估"降级说明（`:536,539`） | **对齐（我方更细）** | 唯一缺：Langfuse 有 `corrections`（人工纠正输出，`corrections` prop 贯穿 `TracePage.tsx:51,158-161`、`TraceHeader` 的 `searchText:"corrected"`）；我方无 corrective score 概念 |
| 人工评分/标注 | `TraceReviewPanel.tsx:52-80` 评论面板（`?comments=open` / `?annotation=open` 双 URL 开关，`:26-35` 关闭时清参数）；标注面板 `AnnotationPanelContent`（`features/scores/components/**`，未检出）；store 在 `state/traceReviewPanelStore.ts` | `trace.tsx:55-170` `ManualScoreForm`：按评估器 `scale.kind` 渲染 numeric 滑块/分类下拉/布尔；分类按选项序折算分数（`:91-105`）；写 `POST /scores` 带 `source=human` | 对齐/更强 | 我们的表单比 Langfuse 的"标注队列"路径更直接；建议保留 |
| 分数刷新 | 只在切到 scores tab 时刷新（`TraceDetailView.tsx:258-266` + `useRefreshTraceScores.ts:22-45`） | 进页面拉一次 + 提交/删除后 `reloadEvals()`（`trace.tsx:74-76`） | 对齐 | 无 |
| 评论 | `TraceReviewPanel.tsx` + `features/comments`（1,832 行）+ `CommentList`；评论数由 `useTraceComments` 汇总（`Trace.tsx:36`），在树行显示徽标（`TraceTree.tsx:130`） | `trace.tsx:653-706`：列表 + 输入框（Enter 发表）+ 删除，`/api/v1/comments?entity=trace`；按时间倒序（`:688`） | 部分 | 缺：①评论可挂在 **observation** 上（Langfuse `objectType` 有 TRACE/OBSERVATION/SESSION，`TraceReviewPanel.tsx:74-80`），我们只能 `entity=trace`（`:665,679`）；②树行无评论数徽标。最小改动：`comments` 接口加 `span_id` 维度（后端改动），或至少前端按 `entity=span` 复用（需后端支持，未验证） |
| SampleBadge（"这是样本"标记） | `SampleBadge.tsx:3-5` —— 标记 dataset/preview 场景下被选中的那条 observation；配合 `Trace.tsx:94-99` 的 `peek-observation-sample` 布局（详情默认展开、导航 50%） | 无（无 sample/peek 概念） | 缺 | 属 Langfuse 的 dataset 预览链路，与我方数据集预览不同路径（未验证我方 datasets 是否有等价物）。**建议不做** |
| UsageCostWarningBadge | `UsageCostWarningBadge.tsx:6-46`：`label: "no cost" \| "usage not submitted"`，tooltip 里链到 `/project/{id}/settings/models` 与文档 | 无；成本为 0/缺失时直接显示 `—`（`trace.tsx:424`, `TraceExplorer.tsx:654`） | 缺 | 该徽标解决"为什么没成本"的困惑。最小改动：`trace.tsx:424` 当 `cost_usd` 为空且 `input_tokens>0` 时渲染 `<Pill state="warn">usage not submitted</Pill>`（3 行） |
| CorrectionBadge / 输出纠正 | `CorrectionBadge.tsx`（未读）+ `TraceDetailView.tsx:246-249` `getMostRecentCorrection` | 无 | 缺 | 需要后端 corrective score 语义，**建议不做** |
| 截断提示（详情导航区） | `TraceTruncationNotice.tsx`（见 §4）放在导航面板顶部 | `trace.tsx:447` 在工具栏里 | 对齐 | 见 §4 |
| Annotation 队列入口 | `TracesTable.tsx:772-782` `ActionId.TraceAddToAnnotationQueue`（批量、带 accessCheck `annotationQueues:CUD`）+ `annotation-queues` feature | `TraceExplorer.tsx:715-744` 批量入队（≤500，判断在 `:718,733`）+ 行内单条入队（`:667` + 弹窗 `:696-713`） | 对齐 | 我们有 500 上限（`:718`）；Langfuse 走异步批次（注释"may take a minute"）。可接受 |

要点：

1. **评分在 Langfuse 是"trace 级 + observation 级并存"**：`TraceDetailView.tsx:150-161` 把 `scores` 按 `traceId` 过滤、`corrections` 也按 `traceId` 过滤；observation 视图只显示自己的。我方 `trace.tsx:547-549` 用"根 span 显示全部、其它只显示自己"近似同一语义。
2. **阈值的来源**：Langfuse 的分数表显示 `dataType`（NUMERIC/BOOLEAN/CATEGORICAL）与 `stringValue`（未验证列）；我方的"结论"用 `score >= (threshold ?? 0.7)` 单一比较，对分类评估器不完全等价（分类分是按序折算的，见 `trace.tsx:91-95`）。
3. **评论与评分是两条通路**：Langfuse 把两者都收进右侧 review panel（同一个 panel，两个 URL 开关）；我方是页级 tab 里两个独立卡片。功能等价，导航成本略高。
4. **`SampleBadge`/`UsageCostWarningBadge`/`CorrectionBadge`/`TraceTruncationNotice` 四个 Langfuse 小组件合计 ≈ 300 行**，其中只有 `UsageCostWarningBadge` 与 `TraceTruncationNotice` 值得追平（皆 <50 行改动）。

---

## 6. Sessions

| 能力 | Langfuse 实现（文件:行） | 我们的实现（文件:行） | 结论 | 差距/最小改动 |
|---|---|---|---|---|
| 会话列表 | 页面组件在 `features/sessions/SessionPages`（`TraceMessagesView.tsx:5` 之类引用）—— **本次未检出，未验证**；hooks 有 `useSessionSidebarData.ts`、`useSessionViewSelection.ts`（保存视图） | `src/pages/sessions.tsx:8-95`：URL 状态 `win/min_turns/has_error/min_cost`（`:10-17`），服务端过滤 `agentApi.sessionsFiltered({limit:100,...})`（`:26`），4 个 KPI（`:56-70`），表格 8 列（`:76-87`），**无分页**（固定 100） | 部分 | ①无分页/无"加载更多"（`:26` 写死 100）→ 会话多时看不全；②无保存视图。最小改动：加 `limit` 翻页参数（后端是否支持 `offset` 需确认，未验证）；保存视图复用 `SavedViews`（`SavedViews.tsx`） |
| 会话聚合口径 | `useSessionMessageTraces` → `api.sessions.tracesFromEvents`（`useTraceMessagesNavigation.ts:16-30`），**staleTime 动态**：会话不活跃（末条 trace ≥30min）→ 10min，否则 30s（`:20-27`），`gcTime` 10min，`refetchOnWindowFocus:false` | `session.tsx:19-44` 拉 `agentApi.session(id)` 后**前端推导摘要**：首/末时间、`turns = traces.length`、错误/Token/成本累加（`:28-39`） | 部分 | 我们的 `turns = 链路数`（`:33`）——一条链路可能含多轮消息，Langfuse 是按 **transcript 消息** 计轮（`ConnectedSessionMessagesView.tsx:41-54` 用 `getSessionConversationEntries`）。最小改动：若后端有 `transcript` 接口就能改口径；否则至少把列名从"轮次"改成"链路数"，避免误读（1 行） |
| 会话消息渲染 | `ConnectedSessionMessagesView.tsx:39-76`：`useSessionTraceTranscripts` 批量取 transcript，**分块加载 `TRANSCRIPT_CHUNK_SIZE = 20`**（`:16,36-38`），`useSessionConversationTimelineController` 按可见 trace 推进块（`:58-76`）；`SessionConversationTimeline` 渲染（`features/sessions/components/**` 未检出，未验证）；`ErrorBoundary` 兜底"Unprocessable content"（`:162-174`） | `session.tsx:106-137`：轮次时间轴，每轮两行 `preview_in`/`preview_out`（`clamp1` 单行截断，`:114-119`），点击进瀑布 | 部分 | 我们**没有真正的对话渲染**（单行截断预览），也没有分块加载。最小改动：`session.tsx:114-119` 换成"点开即展开多行 `<pre>`"（沿用 §4 的 IO 组件），约 20 行 |
| 会话内前后导航 | `TraceMessagesView/hooks/useTraceMessagesNavigation.ts:37-96`：`position = traceIndex+1`、`total`、`previous`/`next`（`neighborLink` 保留 `view/display/aggregation` 参数，`:99-120` 并删 `observation`），`timeline` 数组给迷你时间条（`:80-93`）；对 prev/next 预取 transcript（`:43-57`，staleTime 60s） | 无（`session.tsx` 只能回列表 `:62`；`trace.tsx:403-409` 有"同会话 → 会话详情"单向链接） | 缺 | 排查体验关键（连续看会话里第 N 轮）。最小改动：`session.tsx:19` 已经拿到全部 `traces`，在 `trace.tsx` 头部加"上一轮/下一轮"：从 `sm.session_id` 拉会话 traces，按 `start_ms` 排序定位当前 → 两个按钮（~25 行，`trace.tsx:403-409` 位置） |
| 键盘导航 | `SessionTraceNavigationBar.tsx:84-92,171-180`：**Shift+K 上一条 / Shift+J 下一条** | 无 | 缺 | 与上一行同批（`trace.tsx:358-386` 已有 keydown 框架，加两分支即可） |
| 会话视图选择/保存 | `features/sessions/hooks/useSessionViewSelection.ts:32-63`：URL + **`useSessionStorage`** 记忆（key `${projectId}:${userId}:${sessionId}`，`:52-54`）+ 服务端 `sessionViews.list` / `sessionViews.preferences`，`pinnedViewIds` 默认 `["messages"]`（`:30,63`）；`defaultPinnedIds` 与 `Configuration` 在 `:22-30` | `session.tsx:15` 仅一个 `showTranscript` 布尔 | 缺 | 属大改（多视图 + 服务端偏好）。**建议不做**，只保留"只看异常轮次"（`:14,52`，这是我们独有的排查入口） |
| 会话 trace 侧栏 peek | `SessionTracePeek/*`（`SessionTracePeek.tsx` + `SessionTracePeekNavigationProvider`，`Trace.tsx:63-65,883-916`）——会话页里点 trace 叠一层 peek | 无 | 缺 | 与 §1 peek 同一大项 |

要点：

1. **口径差**：Langfuse 的会话单位是 **transcript（消息级）**，一条 trace 可含多轮（`ConnectedSessionMessagesView.tsx:41-54` 的 `turnNumber = index+1` 是按 trace 排的，但一条 trace 的 transcript 内仍有多个 thread，`getSessionTranscriptThreads` 拆 `visibleThreads/hiddenThreadCount`，`:117-123`）；我方的会话单位是 **trace**（`session.tsx:33` `turns: ts.length`）。
2. **数据获取**：Langfuse 用一个 `tracesFromEvents` 拿"会话内 trace 列表"，再按 traceId 批量取 transcript（可只取可见块，20 条一档）；我方一次 `session(id)` 拿全部 traces + `previews`（`session.tsx:21-26`）。我方更省请求但**首屏更重**（100 条 trace 一次回）。
3. **导航参数**：Langfuse 的 prev/next 链接会保留 `view/display/aggregation`（`useTraceMessagesNavigation.ts:99-120`），即"翻轮次不丢视图状态"；我方跳转只带 `?type=llm`（`session.tsx:96,110`）。
4. **`features/sessions` 在 Langfuse 是独立 feature 目录**（检出部分 2,422 行，主要是 hooks），组件在 `features/sessions/components/ConnectedModernSessionBodyTimeline/**` 深层嵌套 —— 说明"会话对话视图"与"trace 详情的 Messages 视图"是**共用一套组件**（`ConnectedSessionMessagesView.tsx:10-14` 同时 import 两者的 fns）。我方两个页面各写一套（`session.tsx` 时间轴 vs `trace.tsx` IO tab），已出现口径分裂风险。

---

## 7. trace-graph-view

| 能力 | Langfuse 实现（文件:行） | 我们的实现（文件:行） | 结论 | 差距/最小改动 |
|---|---|---|---|---|
| 画什么 | 一张 **observation 执行图**（有向图），节点=step 或 observation，边=执行先后/父子。两种模式（`TraceGraphView.tsx:109-111`）：`aggregated` 节点 id 是 **step 名**（同一 step 的多次调用折叠成一个节点，节点上带循环 `(x/N)` 计数，`:153-175`）；`expanded` 节点 id 是 **observation id**（每次调用一个节点，`buildExpandedGraph`，`:113-127`，排除 `ObservationType.EVENT`） | 无（A10 未做） | 缺 | 见下"差距量级" |
| 节点/边的来源 | 优先用框架元数据：`agentGraphData` 里 `step`/`node`（LangGraph）字段；无 `step` 时 `buildStepData(agentGraphData)` 按时间造 step（`TraceGraphView.tsx:91-107`）；LangGraph 数据走 `transformLanggraphToGeneralized`（`:99-106`，注释承认检测方式待改进）；合成 start/end 节点常量 `LANGFUSE_START_NODE_NAME`/`LANGFUSE_END_NODE_NAME`/`LANGGRAPH_START_NODE_NAME`/`LANGGRAPH_END_NODE_NAME`（`:12-19,137-151`，定义在 `../types` —— **未检出**） | 无 | 缺 | 我们后端是否已有 `step`/`node` 语义属性**未验证**；若有（OTel 的 `langgraph.*` / `gen_ai.agent.*`），图才画得有意义 |
| 布局引擎/库 | **elkjs**（`layout/elkLayout`、`layout/graphLayoutWorkerClient` —— 未检出；调用点 `ElkGraphRenderer.tsx:21-27,163-214`），**在 Web Worker 里跑布局**（`requestGraphLayout`），带 ELK 调用栈溢出兜底 `isElkCallStackOverflow`（`:197-206`）与"慢布局"计时器（`:127-136`）；**d3-selection** 做 zoom/fit（`:8-16,270-310`，缩放范围 `[-w, -h] ~ [2w, 2h]`，`FIT_PADDING`） | 无 | 缺 | 引两个依赖（elkjs + d3）或自研层次布局 |
| 布局方向 | `aggregated` → `DOWN`，`expanded` → `RIGHT`（`TraceGraphView.tsx:209-211`，注释：展开态是长链，左右读更像时间线） | 无 | 缺 | — |
| 规模上限 | `expanded` 模式有 `limitExceeded`，超限显示"This trace branches too widely for the expanded graph — use the aggregated view"（`TraceGraphView.tsx:194-198`），并给出原地切到 `aggregated` 的恢复按钮（`:212-219`） | 无 | 缺 | 阈值定义在 `buildExpandedGraph`（**未检出，数值未验证**） |
| 与树/时间线的选择联动 | 双向：图点节点 → 写 `?observation=`（`TraceGraphView.tsx:134-190`）；`?observation=` 变化 → 反查 `nodeToObservationsMap`，查不到时用 `nearestGraphNodeName` 回退到最近祖先节点（`:189-251`，注释解释 EVENT/LangGraph 子 span 会落到这里）；`clickWroteObservationIdRef` 用**值比较**防"点击回声吞掉下一次外部选择"（`:80-89,186-207`） | 无 | 缺 | 这是 Langfuse 图视图里最精细的部分（~80 行只为同步语义） |
| 搜索联动 | 图的搜索是"投影 observation 命中到节点"：`matchedGraphNodeNames`（`TraceGraphView.tsx:167-175`），未命中节点 `opacity-30`（`GraphNode.tsx:36` `SEARCH_DIM_OPACITY`），并显示计数 `data-testid="graph-search-count"`（`:233-241`） | 无 | 缺 | — |
| 可用性判定 | `graphAvailability.ts`（未逐行读）+ `useTraceGraphData`（`Trace.tsx:24-26`）；不可用时给出 `GRAPH_UNAVAILABLE_COPY[reason]` 原因文案（`TracePanelNavigationHeader.tsx:70-74`） | 无 | 缺 | — |

要点（差距量级）：

1. **已检出的 4 个文件 1,196 行**（`TraceGraphView.tsx` 365、`ElkGraphRenderer.tsx` 594、`GraphNode.tsx` 181、`GraphViewModeSwitch.tsx` 56）；**被 import 但未检出的模块**至少 7 个：`../types`、`../buildStepData`、`../buildGraphCanvasData`、`../buildExpandedGraph`、`../graphNodeMatching`、`../layout/elkLayout`、`../layout/graphLayoutWorkerClient`。按已检出部分的密度推断，**全量 ≈ 2,000-2,500 行 + elkjs/d3 两个依赖 + 一个 Web Worker**。
2. **最小可交付版（不引 elk）**：节点=span、边=`parentSpanId`，用"按 depth 分层 + 每层按 start 排序"的自研层次布局（类似 `ui.tsx Waterfall` 的几何换成二维），画 SVG `<line>` + `<rect>`，只做 `expanded` 一档、不做 step 聚合、不做缩放（或用 CSS `transform: scale`）。**150-250 行**可给"一眼看出分叉/扇出"的价值，估 **0.5-1 人日**。
3. **对齐版（含 aggregated 语义）**：需要 `step`/LangGraph 归一化 + 折叠轮换 + ELK 布局 + worker + 选择联动 + 搜索投影，**≥1,200 行 + 2 个依赖**，估 **4-6 人日**；且强依赖后端是否已采集 `step`/`node` 属性（未验证）。
4. **该视图的真实价值**：Langfuse 的图主要服务 **agent 编排**（LangGraph 节点、扇出、循环次数），对普通 OTel 微服务链路的增量信息不大 —— 我们的瀑布 + 分组视图已覆盖"分叉在哪"，这与"我们没做 A10"的现状一致，建议在 P2 而非 P0/P1。
5. 若只想要"扇出/循环"这一个信号，**成本最低的近似**：在瀑布行上加一个徽标，显示"同一 `name+service` 出现 N 次"（数据已在 `TraceStats.aggregate()` 的 `count` 里，`TraceStats.tsx:36-51`），约 10 行即可获得图视图 60% 的排查价值。

---

## 8. 关键参数对照表（可直接用于调参/评审）

| 参数 | Langfuse 值 | 出处 | 我方值 | 出处 | 说明 |
|---|---|---|---|---|---|
| 列表页默认页大小 | 50 | `TracesTable.tsx:300`（`usePaginationState(0,50,…)`） | 50 | `TraceExplorer.tsx:44` | 一致 |
| 列表页可选页大小 | `TRACING_PAGE_SIZE_OPTIONS` | `TracesTable.tsx:1666`（取值 **未验证**） | `25/50/100/200` | `TraceExplorer.tsx:677` | 我方多 200 |
| 列表页默认排序 | `timestamp DESC` | `TracesTable.tsx:273-276` | `start_ms desc` | `TraceExplorer.tsx:46` | 等价 |
| Log View 虚拟化阈值 | **350** | `traceViewConfig.ts:19` | 瀑布 **120**；span 表无虚拟化（分步 500/+1000） | `ui.tsx:904`；`trace.tsx:208,760-768` | 非同一对象，勿直接对齐数字 |
| Log View 行高 | 折叠 **28** / 展开 **150** | `traceViewConfig.ts:30-33` | 瀑布固定 **26**；表格 dense **32**；log 表 **30** | `ui.tsx:903`；`styles.css:224,32,33` | |
| Log View overscan | **100** 行 | `TraceLogView.tsx:427` | 瀑布 **12** 行 | `ui.tsx:905` | |
| 树 overscan | **16** 行 | `VirtualizedTree.tsx:57` | — | — | |
| 树估算行高 | **37**（动态测量覆盖） | `VirtualizedTree.tsx:58,110-113` | — | — | |
| 树/瀑布缩进 | 树 **20px**/层（上限 `min(32,max(8,(W-220)/20))`）；时间线 gutter **14px**；Log View **12px**（>5 层关闭） | `visualDepth.ts:30-44`；`traceViewConfig.ts:39-44` | **14px**/层无上限 | `ui.tsx:950` | 深链会被挤没 |
| Log View 下载/复制降级阈值 | **350** | `traceDownloadConfig.ts:1`、`traceViewConfig.ts:25` | 无 | — | 我们在任意规模下都尝试全量 |
| IO 单字段字符门限 | **2,000,000** 字符 | `jsonViewSizeGate.ts:39` | **2,000** 字符（仅字符串值） | `ui.tsx:781` | 目的不同（防崩 vs 可读） |
| IO 单字段行门限 | **3,333** 行 | `jsonViewSizeGate.ts:60` | 无 | — | 我方缺"节点数"保护 |
| 详情搜索防抖 | **500ms** | `SearchProvider.tsx:25-32` | 无（本地过滤） | `trace.tsx:441-442` | |
| 对话折叠 | 超 **6** 条折叠中间、保留尾 **3** 条 | `IOPreviewPretty.tsx:78-79,481-486` | 无 | — | |
| 预取 | `rootMargin 100px` / 防抖 **250ms** / 并发 **10** | `traceViewConfig.ts:49-71` | 无预取 | — | |
| 会话 transcript 分块 | **20** 条 | `ConnectedSessionMessagesView.tsx:16` | 无（一次 100 条 trace） | `sessions.tsx:26` | |
| 会话 traces staleTime | 活跃 **30s** / 不活跃 **10min**（≥30min 无新 trace） | `useTraceMessagesNavigation.ts:20-27` | 10s 定时刷新 | `sessions.tsx:23` | |
| 详情面板宽度 | info 目标 **560**，nav `340..460`（min 260 / detail min 360 / rail 40） | `TraceLayoutDesktop.tsx:46-91` | 名称列固定 **420**（`styles.css:226`），右栏比例栅格 | `styles.css:329` | |
| 列表 Input/Output 列宽 | **400** / **400** | `TracesTable.tsx:805,830` | 无该列 | — | |
| 详情 tab 默认值 | `preview`（与默认相同时不写 URL） | `SelectionProvider.tsx:44,205-226` | `waterfall` / `ov`（均在内存） | `trace.tsx:195-196` | |

---

## 9. 追平清单（按性价比排序，均为"最小改动"）

**P0（半天内，各 <30 行，直接改善排查正确性）**

1. `ui.tsx:776-808` 修 `JsonTree` 的条件 `useState`（把 `expanded` 提到组件顶层，`:777` 之前）。**这是隐患，先修再动 IO。**
2. `ui.tsx:916-921` effect 里写死的 `26`/`12` 换成 `ROW_H`/`OVERSCAN`。
3. `trace.tsx:195-196` 把 `view`、`spanTab` 落 URL（默认值不写参数），对齐 `SelectionProvider.tsx:205-226` 的"默认即删"规则。
4. `trace.tsx:410-427` 头部 `TagChip` 变可点（写入 `/traces?query=model:…` 等），对齐 `TraceHeader.tsx:192-298` 的 `searchText` 设计。
5. `session.tsx:33` 把"轮次"文案改为"链路数"（或接 transcript 口径），消除口径误读。
6. `trace.tsx:424` 增加 `usage not submitted` 徽标（对齐 `UsageCostWarningBadge.tsx:6-46` 的语义，不引入组件）。

**P1（1-2 人日，体验/性能）**

7. **IO tab 升级**：新建 `src/components/IOPreview.tsx`——`JSON.parse(preview)` → 气泡/工具调用渲染 + 套用已有 `Md`（assistant 内容）+ 6 条折叠/尾 3 条；`JsonTree` 加 3,333 节点上限与"下载原文"逃生口。对齐 `IOPreviewPretty.tsx:78-79,481-486,1031-1092`、`jsonViewSizeGate.ts:39,60`。**收益最大。**
8. **span 列表虚拟化 + 相对时间列**：把 `trace.tsx:721-770` 的 `Table` 换成窗口化渲染（复用 `ui.tsx:903-941` 的写法，阈值 350、行高 28），并加"距 trace 起点/距父"列（对齐 `useLogViewColumns.tsx:60-73`）。删掉 `spanTableCap` 分步逻辑。
9. **选中项自动展开祖先 + 滚动到选中**：`trace.tsx` 的 `setSel` 后沿 `parentSpanId` 展开，命名列滚动 `scrollTop = index*ROW_H`。对齐 `TraceTree.tsx:94-108`、`VirtualizedTree.tsx:121-168`。
10. **列表页三样进 URL**：`sort`、`pageSize`、`page`（`TraceExplorer.tsx:44-46,187-201`），并在翻页时冻结 `range.to`（对齐 `usePaginationWindowPin` 的意图，`TracesTable.tsx:1652-1665`）。
11. **SavedView 扩字段**：`SavedViews.tsx:5` 的 interface 加 `cols/sort/pageSize`，应用时一并恢复（对齐 `useTableViewManager` 的 `stateUpdaters`，`TracesTable.tsx:1354-1370`）。
12. **会话内上一轮/下一轮 + Shift+K/J**：`trace.tsx:403-409` 位置加两按钮，`trace.tsx:354-386` 加两键盘分支。对齐 `useTraceMessagesNavigation.ts:37-96`、`SessionTraceNavigationBar.tsx:171-180`。

**P2（≥3 人日，需先做产品决策）**

13. **trace-graph-view**：先做自研分层 DAG 的 `expanded` 版（150-250 行）；`aggregated` 版（step 聚合 + ELK + worker）≥1,200 行，且依赖后端 `step`/`node` 属性（**未验证**）。替代方案：在瀑布行加"同名 span ×N"徽标（10 行，吃掉 60% 价值）。
14. **行内 peek（不离开列表）**：需要把 `trace.tsx` 的瀑布抽成可复用组件（传 `traceId`），约 1-2 人日；短期可先用"新 tab 打开"缓解。
15. **可折叠三面板布局**：把 `trace-split` 换成可拖拽 + 折叠，宽度持久化（对齐 `TraceLayoutDesktop.tsx:46-91`），约 1 人日。
16. **观察级评论 + 评论数徽标**：需要后端 `entity=span` 支持（**未验证**）。
17. **不建议做**：`SampleBadge`（依赖 dataset 预览链路）、`CorrectionBadge`/corrective score（需后端语义）、`useSessionViewSelection` 多视图 + 服务端偏好（收益低、面大）。

---

## 10. 结论摘要

- **对齐或我方更强的部分**：筛选/分面（DSL 范式 vs FilterState 范式，各有优劣，我们多了分组聚合与关键路径/根因）、统计与火焰图（Langfuse 无）、人工评分表单（比标注面板路径更直接）、会话列表的"含错误/最少轮次/最小成本"服务端筛选、span 列表的 CSV 导出、触达 AI 助手的入口。
- **"部分"且容易补齐**：URL 状态（分页/排序/列/tab）、SavedView 字段、span 列表虚拟化与相对时间、选中项滚动/展开、头部指标可点、截断提示可关闭。
- **真正缺且工作量最大**：①**IO 预览**（对话渲染 + markdown + 体积门限 + 视图持久化，Langfuse ~4,400 行 vs 我方 10 行 `<dd>`）；②**Log View 可展开观察表**（列定义/偏好/下载三件套，Langfuse ~900 行）；③**三面板可折叠布局 + peek**；④**trace-graph-view**（≈2,000-2,500 行 + elkjs/d3 + worker）。
- **口径风险（比缺功能更值得先修）**：会话"轮次"= 链路数（`session.tsx:33`）；自身耗时有两套算法（`trace.tsx:300-304` vs `TraceStats.tsx:13-34`）；列表翻页的 live-tail 漂移（`TraceExplorer.tsx:44-45` offset 分页）；相对时间缺失（span 列表、Log View）。
