# SigNoz 日志页 / 链路页 / APM 服务层 源码级拆解（用于重写我们的 mock 页面）

- 源码根：`/tmp/refs/signoz/frontend/src`（commit `7e9a1f4`，`*.tsx` 共 2636 个，`*.ts/*.tsx` 共 5384 个）
- 阅读方式：先按路由定位页面（`AppRoutes/pageComponents.ts`、`constants/routes.ts`），再向下拆 container → components → hooks → `api/`
- 标注约定：行号为该文件内真实行号（用 `grep -n` 逐文件核对过）；拿不准/未读到后端实现的地方显式写 `未验证`
- 表格最后一列「我们现状」按要求留空，由主会话填写

---

## 0. 页面 / 路由 / 目录总览

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 日志模块入口（Tab: Explorer / Pipelines） | `pages/LogsModulePage/LogsModulePage.tsx:1`、`pages/LogsModulePage/constants.tsx:9`、`:20` | `ROUTES.LOGS='/logs/logs-explorer'`、`ROUTES.LOGS_PIPELINES='/logs/pipelines'` |  |
| 日志探索器页面 | `pages/LogsExplorer/index.tsx:47` | `PANEL_TYPES.LIST` 为默认视图 |  |
| 链路探索器页面 | `pages/TracesExplorer/index.tsx:65`、`pages/TracesModulePage/constants.tsx`（同款 Tab 结构） | 视图：list / timeseries / trace / table |  |
| 链路详情页 | `AppRoutes/pageComponents.ts:47`（`TraceDetailV3` → `pages/TraceDetailsV3/index`）、`constants/routes.ts:10` | `ROUTES.TRACE_DETAIL='/trace/:id'`，query 参数 `spanId` |  |
| 服务列表页 | `pages/Services/index.tsx:4` → `container/ServiceApplication/index.tsx:10` | `ROUTES.APPLICATION='/services'` |  |
| 服务指标页（APM） | `AppRoutes/pageComponents.ts:11` → `pages/MetricsApplication/MetricsApplication.tsx:19` | `ROUTES.SERVICE_METRICS='/services/:servicename'` |  |
| 服务顶级操作页 | `pages/ServiceTopLevelOperations/index.tsx` | `ROUTES.SERVICE_TOP_LEVEL_OPERATIONS` |  |
| 服务拓扑图 | `modules/Servicemap/ServiceMap.tsx:69`、`store/actions/serviceMap.ts:36` | `POST /dependency_graph {start,end,tags}` |  |

**整体架构（三页共用，值得整体照搬骨架）**

- 三个页面都是「左侧 QuickFilters + SavedViews 栏 / 右侧工具栏 + 查询区 + 视图区」的两栏骨架，见 `components/QuickFilters/QuickFiltersLayout/QuickFiltersLayout.tsx:41`（`:56` 控制 sidebar 显示，`:71` 注入 `SavedViewsHeader`）。
- 查询状态是全局 QueryBuilder（`hooks/queryBuilder/useQueryBuilder`）＋ URL 序列化（`useShareBuilderUrl` / `redirectWithQueryBuilderData`），页面本身几乎不持有查询状态。
- 视图切换只改 `panelTypes`（URL）＋ `handleSetConfig(panelType, dataSource)`，四个视图是同一查询的不同渲染（`container/TracesExplorer/explorerUtils.ts:45` 的 `getQueryByPanelType`）。

---

## 1. 日志探索器

### 1.1 页面骨架与视图切换

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 页面组件结构 | `pages/LogsExplorer/index.tsx:223`（`Sentry.ErrorBoundary > EventSourceProvider > QuickFiltersLayout > Toolbar + LogExplorerQuerySection + LogsExplorerViewsContainer`） | — |  |
| 视图枚举 | `pages/LogsExplorer/utils.tsx:14` | `LIST / TIMESERIES / TRACE / TABLE / CLICKHOUSE` |  |
| 视图切换（Tab → URL → panelType） | `pages/LogsExplorer/index.tsx:114`（`handleChangeSelectedView`）、`hooks/useHandleExplorerTabChange.ts:67` | `explorerViewToPanelType`、`QueryParams.panelTypes`（JSON 存 URL） |  |
| 视图按钮配置 | `pages/LogsExplorer/index.tsx:175` | 日志页 `trace`/`clickhouse` 置 `show:false` |  |
| 从 URL 读视图 | `hooks/queryBuilder/useGetPanelTypesQueryParam.ts:6` | `JSON.parse(urlQuery.get('panelTypes'))` |  |
| 查询取消 | `pages/LogsExplorer/index.tsx:99` + `:273`（`QueryCancelledPlaceholder`） | `queryClient.cancelQueries(keyRef.current)` |  |
| 侧栏开关持久化 | `pages/LogsExplorer/index.tsx:61`、`:167` | `LOCALSTORAGE.SHOW_LOGS_QUICK_FILTERS`（`constants/localStorage.ts`） |  |
| 视图容器 | `container/LogsExplorerViews/index.tsx:63` | 同一容器按 `selectedPanelType` 渲染四种视图（`:397`、`:431`、`:448`） |  |

**实现要点**

- 视图状态只有一处真相：`URL.panelTypes`。页面内不存 view state（`pages/LogsExplorer/index.tsx:51` 读，`:114` 写）。
- `isLoadingQueries` / `isCancelled` 由页面持有，视图容器通过 `setIsLoadingQueries` 回写，工具栏据此显示「取消查询」（`:89`、`:99`）。
- Live Logs 是 LIST 视图内的覆盖模式（`showLiveLogs`），切到非 LIST 视图会自动关闭（`:55`）。

**可直接借鉴**

- `panelTypes` 单参数驱动视图 + `handleExplorerTabChange` 统一「改视图时重置 groupBy/orderBy/aggregateAttribute」的逻辑（`hooks/useHandleExplorerTabChange.ts:41`，LIST/TRACE 会把 `orderBy` 清空、`aggregateAttribute` 重置）。
- 查询未跑/已取消时用占位组件而不是空列表，用户体验更清晰。

**不适用项**

- `ExplorerViews.CLICKHOUSE`、以及日志页 AI Assistant 的 `usePageActions('logs-explorer', ...)`（`:129`、`:164`）属于我们不做的能力。

---

### 1.2 查询区构成

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 日志查询区容器 | `container/LogExplorerQuerySection/index.tsx:10` | `config={{ initialDataSource: DataSource.LOGS, queryVariant: 'static' }}`；`isRawQuery = panelTypes===LIST`；`showOnlyWhereClause = view===LIST` |  |
| 默认查询注入 | `container/LogExplorerQuerySection/index.tsx:18`、`:28` | `updateAllQueriesOperators(initialQueriesMap.logs, PANEL_TYPES.LIST, LOGS)`；`useShareBuilderUrl` 在无 `compositeQuery` 时写回 URL |  |
| 查询构建器外壳 | `components/QueryBuilderV2/QueryBuilderV2.tsx:30` | `RAW_QUERY_FIELDS`（raw 日志只暴露 Where 段）、`showOnlyWhereClause`、多查询/公式/TraceOperator 的显隐 |  |
| 单条查询行 | `components/QueryBuilderV2/QueryV2/QueryV2.tsx:188`（`QBEntityOptions`）、`:222`/`:274`（`QuerySearch`）、`:297`（`QueryAggregation`）、`:320`（`QueryAddOns`） | 折叠/禁用/legend/聚合/步长/GroupBy/Having/OrderBy 全在这四块 |  |
| 查询语句编辑器（结构化 filter 的真身） | `components/QueryBuilderV2/QueryV2/QuerySearch/QuerySearch.tsx:1710` 起的 `<CodeMirror>`；`onRun` 在 `:199` | CodeMirror 6；`Ctrl/Cmd+Enter` 触发 `onRun`；`validateQuery()` 校验（`utils/queryValidationUtils`） |  |
| 自动补全数据源 | `hooks/querySuggestions/useGetQueryKeySuggestions.ts`、`useFieldValuesSuggestion.ts:34`；`api/querySuggestions/getKeySuggestions.ts:15` | `GET /fields/keys?signal=&searchText=&metricName=&fieldContext=&fieldDataType=&source=`；`GET /fields/values`；去抖 300ms（`QuerySearch/constants.ts:4`） |  |
| 查询示例 | `components/QueryBuilderV2/QueryV2/QuerySearch/constants.ts:24` | 示例语法：`status = 'error'`、`IN [...]`、`HAS(field,'v')`、`BETWEEN a AND b`、`LIKE 'front%'` |  |
| 最近搜索 | `QuerySearch/constants.ts:1`、`:22` | `RECENTS_DISPLAY_CAP=5` |  |
| 查询参数结构（请求侧） | `types/api/v5/queryRange.ts:87`（`BaseBuilderQuery`）、`:190`（`QueryEnvelope`）、`:325`（`QueryRangeRequestV5`） | `filter.expression` 是字符串表达式；`selectFields/groupBy/order/limit/offset/having/aggregations` 为结构化字段 |  |
| 时间窗 | `container/TopNav/DateTimeSelectionV2/index.tsx`、`constants.ts:5`（默认 30m）、`:7`（Options） | URL：`startTime`/`endTime`/`relativeTime`（`constants/query.ts:3`）；全局 redux `globalTime` |  |
| 时间窗联动图表 | `container/LogsExplorerChart/index.tsx:45`（`onDragSelect`） | 拖选 → `UpdateTimeInterval('custom',[s,e])` + 改 URL 并删除 `relativeTime`、`activeLogId` |  |

**实现要点**

- 日志页两种查询形态由同一个组件承载：LIST 视图只渲染 Where（表达式编辑器），图表/表格视图额外渲染聚合、GroupBy、Having、OrderBy（`QueryBuilderV2.tsx:87` 的 `resolvedConfig` 合并 `RAW_QUERY_FIELDS`）。
- 表达式编辑器 = 单行文本 + 上下文感知补全（字段名 → 操作符 → 字段值三层，`QuerySearch.tsx:966` 起按括号/引号上下文切换），不是「key/op/value 三下拉」拼装。
- 提交不是「每次输入就查」：`onChange` 只更新 state，`onRun`（Ctrl+Enter / Run Query 按钮）才把表达式写进 query 并触发请求（`container/LogDetailedView/ContextView` 与 trace filters 复用同一模式）。

**可直接借鉴**

- 查询区「一个输入框 + 补全」的中心思想：`filter.expression` 是请求契约的核心字段，UI 只是它的编辑器。我们若先做下拉式 filter，也应该序列化成同一份 `expression`，避免两套模型。
- 拖选时间窗 → 同时写 `startTime/endTime` 并清 `relativeTime`（`LogsExplorerChart/index.tsx:104`）这一条要和后端契约对齐。
- `useShareBuilderUrl`（`hooks/queryBuilder/useShareBuilderUrl.ts:15`）：URL 有 `compositeQuery` 就尊重 URL，否则写默认查询——这是「分享链接可复现」的关键。

**不适用项**

- CodeMirror 6 + 自研补全栈（`QuerySearch.tsx` 共 1892 行）成本极高；若一期只做 key/op/value 表单，可先用 `convertFiltersToExpression` / `convertExpressionToFilters`（`components/QueryBuilderV2/utils.ts`）在「结构化 filters」与「expression」之间互转。
- 多查询（A/B/C）+ 公式 + TraceOperator（`QueryBuilderV2.tsx:105`、`:110`、`:138`）对一期日志页不必开。

---

### 1.3 频率图（时间直方图 / 按字段堆叠）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 频率图查询构造 | `container/LogsExplorerViews/explorerUtils.ts:27`（`getFrequencyChartData`） | 复制当前 LIST 查询后强制：`aggregateOperator=COUNT`、`groupBy=[severity_text]`、`legend='{{severity_text}}'`、`orderBy=[]`、`having=''` |  |
| 触发/开关 | `container/LogsExplorerViews/index.tsx:78`（localStorage）、`:147`（独立 query_range 调用）、`:371`（toggle 写回 localStorage） | `LOCALSTORAGE.SHOW_FREQUENCY_CHART`；仅在 `selectedPanelType===LIST` 且开关打开时请求 |  |
| 图表组件 | `container/LogsExplorerChart/index.tsx:27` | `BarChart` + `stack={StackMode.Normal}`（`:110`）、`yAxisUnit='short'`（`:25`）、图例置底 |  |
| 系列颜色按 severity 语义映射 | `container/LogsExplorerChart/utils.ts:14`（`SEVERITY_VARIANT_COLORS`）、`:65`（`getColorsForSeverityLabels`） | trace=绿 / debug=青 / info=蓝 / warn=黄 / error=红 / fatal=粉；未匹配回退到排除红色系的随机色 |  |
| 展开某条日志时的「上下文裁剪」 | `container/LogsExplorerViews/explorerUtils.ts:40`、`:54` | 当 URL 带 `activeLogId` 时追加 `id <= '<activeLogId>'`，让图表只统计到当前日志为止 |  |
| 图例 label 生成 | `container/LogsExplorerChart/useLogsExplorerChartConfig.ts:70` | `getLabelName(series.metric, queryName, legend)`；无 groupBy 时用 `' '` 防止 uPlot 默认成 “Value” |  |

**实现要点**

- 频率图和列表是**两次独立请求**（同一 stagedQuery，不同 panelType：`TIME_SERIES` vs `LIST`），不是前端对列表结果做桶聚合。
- 堆叠维度固定为 `severity_text`，颜色按语义固定（不随系列顺序变），这是「图表可读性」的核心设计。
- 打开某条日志详情时图表会「冻结到该日志」，避免图表在翻页时跳动。

**可直接借鉴**

- 「列表 + 频率图联动、固定按 severity 堆叠、颜色语义固定」这三点最值得照搬。
- `getFrequencyChartData` 的形态：把列表查询降维成 `count, groupBy(severity), legend={{severity_text}}`，后端只需支持 groupBy 聚合就能实现。

**不适用项**

- uPlot/`BarChart` + `UPlotConfigBuilder` 这套可视化层（`lib/uPlotV2/*`）与我们的图表库不一定兼容；只借「stack normal + 语义配色 + 图例置底」。

---

### 1.4 列表视图（列定义 / 行渲染 / 分页 / 无限滚动 / 行上下文）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 列表容器 | `container/LogsExplorerList/index.tsx:54` | 三种格式：`raw` / `list` / `table`（`components/LogsFormatOptionsMenu`） |  |
| 行虚拟滚动（raw/list） | `container/LogsExplorerList/index.tsx:265`（`Card > OverlayScrollbar > Virtuoso`） | `react-virtuoso`；`totalCount={logs.length}`、`endReached={onEndReached}`、`initialTopMostItemIndex=activeLogIndex`（`:275`） |  |
| 行渲染 raw | `components/Logs/RawLogView/index.tsx:30` | 行内容 = `timestamp` + 选中字段（`a \| b \|`）+ `body`；`getSanitizedLogBody`（dompurify）渲染（`:106`）；`linesPerRow` 截断 |  |
| 行渲染 default（list） | `components/Logs/ListLogView/index.tsx` | 与 raw 类似但以「字段 chip + body」排版 |  |
| 严重度指示条 | `components/Logs/LogStateIndicator/LogStateIndicator.tsx`、`utils.ts:44` | 优先用 `severity_number`（OTel 分段：<5 trace、<9 debug、<13 info、<17 warn、<21 error、<25 fatal），否则按 `severity_text` 字符串归一（`utils.ts:5`） |  |
| 行背景色 | `container/LogsExplorerList/index.tsx:219`（table 格式）、`components/Logs/LogStateIndicator/getRowBackgroundColor.ts` | `--row-active-bg` / `--row-hover-bg` 按 log 类型着色 |  |
| 行内动作 | `components/Logs/LogLinesActionButtons/LogLinesActionButtons.tsx`；`container/LogsExplorerList/index.tsx:239` | 两个动作：复制该行深链、打开 Context（`VIEW_TYPES.CONTEXT`） |  |
| 复制行链接（含时间窗） | `container/LogsExplorerList/index.tsx:109`、`hooks/logs/useCopyLogLink.ts:52` | 写 `activeLogId`+`startTime`+`endTime`，删 `relativeTime` |  |
| 列定义（table 格式） | `components/Logs/TableView/useLogsTableColumns.tsx:32`（状态条列）、`:50`（Timestamp 固定列）、`:70`（Body）、`:89`（用户字段列） | 有序：`state-indicator`(24px) → 选中字段；`timestamp/body` 按 compositeKey 匹配，不可删 |  |
| 列选择 / 格式 / 字号持久化 | `container/OptionsMenu/useOptionsMenu.ts:56`、`container/OptionsMenu/constants.ts:9`（URL key `options`）、`:33`（默认列）=`timestamp,body` | `OptionsQuery{selectColumns,maxLines,format,fontSize}` 存 URL `options`；列持久化键 `LOCALSTORAGE.LOGS_LIST_COLUMNS`；默认 `format:'raw'`、`fontSize:'small'`、`maxLines:1` |  |
| 分页 / 无限加载 | `container/LogsExplorerViews/index.tsx:229`（`handleEndReached`）、`:84`（`pageSize` 来自 URL）、`:111`（listQuery） | `offset=(page-1)*pageSize`（`lib/newQueryBuilder/getPaginationQueryData.ts:20`）；`pageSize` 默认 100（`container/Controls/config.ts:3`）；累计到 `logs.length >= limit` 就停（`:116`） |  |
| 排序 | `container/LogsExplorerViews/index.tsx:189`、`container/LogsExplorerViews/explorerUtils.ts:152` | 始终双排序键 `[{timestamp,dir},{id,dir}]`，保证翻页稳定；`ListViewOrderBy` 组件改 URL |  |
| 空态 / 错误态 | `container/LogsExplorerList/index.tsx:349`、`:356`（无数据）、`:363`（有 filter 无结果）、`:370`（错误） | 组件：`NoLogs`、`EmptyLogsSearch`、`ErrorInPlace` |  |
| trace → logs 落地的特殊空态 | `container/LogsExplorerList/utils.ts:23`（`isTraceToLogsQuery`）、`:444`（`getEmptyLogsListConfig`） | 检测 `trace_id` filter，给出「清理 trace filter 看其它日志」按钮 |  |
| 行上下文（前后各 10 行） | `container/LogsContextList/configs.ts:3`、`:5`；`container/LogsContextList/utils.ts:31`；`container/LogDetailedView/ContextView/ContextLogRenderer.tsx:57`、`:72` | `INITIAL_PAGE_SIZE=10`（前后各 10 行）、`INITIAL_PAGE_SIZE_SMALL_FONT=12`、`LOGS_MORE_PAGE_SIZE=10`（每次「Show more」再加 10）；用 `id > / < logId` 游标（`lib/newQueryBuilder/getPaginationQueryData.ts:64`） |  |

**实现要点（分页/无限滚动的真实做法）**

- 列表是**累计数组 + offset 分页**，不是游标分页：`page` 自增，`pageSize` 固定，`getPaginationQueryDataV2({page,pageSize})` 得到 `offset`；`isLimit` 用 `logs.length >= listQuery.limit` 判断是否已到查询上限（`container/LogsExplorerViews/index.tsx:116`）。
- 请求 key 变了（`requestData.id !== stagedQuery.id` 或 `minTime` 变化）才重置 `page=1`、`logs=[]`（`:294`）。
- 稳定排序靠双键 `timestamp + id`（`explorerUtils.ts:154`），否则同一毫秒的日志会跨页重复/丢行。
- 行上下文用 **id 游标**（`id < logId` 取更早、`id > logId` 取更新），配合 `orderBy timestamp asc/desc`，与列表的 offset 分页是两套机制。

**可直接借鉴**

- 双排序键 + `offset` 分页 + `limit` 截断，这套最省事，也最容易被后端实现。
- 行上下文 10/10 的窗口大小与「每次 +10」的游标追加，直接用 `INITIAL_PAGE_SIZE/LOGS_MORE_PAGE_SIZE` 常量即可。
- 三种行格式（raw / default / column）由 `options.format` 一个枚举控制，且列选择与格式走同一份 `options` 状态（URL + localStorage 双写）。

**不适用项**

- `TanStackTableView`（`components/TanStackTableView/*`，含列 DnD、列宽持久化、`useCalculatedPageSize`）与 `react-virtuoso` 双栈并存；我们选一个即可，不必两套都抄。
- `useOptionsMenu` 与 `providers/preferences`（用户偏好同步到账号）耦合较深（`useOptionsMenu.ts:63`），一期可只做 localStorage。

---

### 1.5 表格视图（聚合结果表）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| Table 视图容器 | `container/LogsExplorerViews/index.tsx:448` | 请求 `PANEL_TYPES.TABLE`（v5 的 `requestType='scalar'`） |  |
| 表格渲染 | `container/LogsExplorerTable/index.tsx:13`、`:29` | 复用 `container/QueryTable`；`sticky` 表头；数据源 `data.newResult.data.result` 或 `data.result` |  |
| 导出 | `container/LogsExplorerViews/index.tsx:453`（`ExportMenu`） | `fileName="logs-table"`；另有 `ExplorerActions`（转 dashboard panel / 生成告警） |  |

**实现要点**：表格视图就是「同一查询 + 聚合 + groupBy」的通用结果表渲染，`QueryTable` 由列描述符（`ColumnDescriptor{queryName,aggregationIndex,columnType}`，`types/api/v5/queryRange.ts:385`）动态生成列。

**可直接借鉴**：用后端返回的列描述符驱动表头，而不是前端硬编码列；这样 groupBy 字段变化时表格无需改代码。

**不适用项**：`ExplorerActions`（`container/ExplorerActions`，把 explorer 查询一键转 dashboard panel / 建告警）不属于日志页一期范围。

---

### 1.6 日志详情面板（`LogDetailedView` / `LogDetail`）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 抽屉外壳 | `components/LogDetail/index.tsx:15`、`:68`（`Drawer type="inspector" width="extra-wide"`） | `open={log!==null}`；标题=格式化后的 timestamp（`useLogTimestamp`） |  |
| 详情 Header 动作 | `components/LogDetail/index.tsx:39` | `LogActions`（复制/Open in Explorer）+ `LogNavigation`（上一条/下一条） |  |
| 键盘导航 | `components/LogDetail/LogDetailBody.tsx:62`（`useArrowKeyNavigation`） | 仅在 OVERVIEW tab 生效，避免劫持 JSON/Context 的按键 |  |
| 顶部高亮字段条 | `components/LogDetail/LogDetailBody.tsx:194` → `components/LogDetail/LogHighlights/LogHighlights.tsx:12` | 6 个字段：`service.name` / `severity_text` / `service.namespace` / `deployment.environment` / `trace_id` / `span_id`（`LogHighlights/config.tsx:49`） |  |
| 关联 trace 跳转 | `components/LogDetail/LogHighlights/TraceIdField.tsx:12` | `AppLink to={/trace/${traceId}} target="_blank"` |  |
| 三个 tab | `components/LogDetail/LogDetailBody.tsx:199`（ToggleGroup）、`:209`/`:218`/`:227` | `OVERVIEW` / `CONTEXT` / `INFRAMETRICS`（`components/LogDetail/constants.ts`） |  |
| Overview：字段分组 + JSON | `container/LogDetailedView/Overview.tsx:38`、`:43`（`DataViewer`）、`:73`（`jsonString`） | 分组：`timestamp` 优先、`id` 最后；顶层标量 / `attributes{}` / `resource{}` / `scope{}`（`container/LogDetailedView/utils.tsx:118`、`:156`） |  |
| JSON 折叠与解析 | `container/LogDetailedView/utils.tsx:14`（`recursiveParseJSON`）、`:35`（`flattenObject`）、`:175`（`parseJsonStringValue`，>128KB 不解析）、`:204`（`buildPrettyViewData`） | `MAX_JSON_PARSE_BYTES=128*1024`；`body` 若本身是 JSON 串会被解析成树，而不是转义字符串 |  |
| body 渲染安全 | `container/LogDetailedView/Overview.tsx:17`、`:50`（`renderLeafValue`）；`utils.tsx` 的 `getSanitizedLogBody` | `MAX_BODY_SANITIZE_CHARS=64*1024`，超长跳过 ANSI 转换直接渲染；dompurify + 转义 |  |
| 字段级动作（Filter in/out、Group by、Replace） | `container/LogDetailedView/hooks/useLogAttributeActions.tsx:181`（actions）、`:236`（visibleActions） | `LogDetailsAction`：`copy / filter-in / filter-out / group-by / replace-filter`（`container/LogDetailedView/constants.ts:7`）；`timestamp`/`id` 禁用筛选（`config.ts:3`），`body`/`trace_id` 禁用 groupBy（`config.ts:6`） |  |
| 动作执行路径 | `useLogAttributeActions.tsx:92`（改 stagedQuery 第 0 条）、`:138`（切 TIMESERIES 视图做 group by） | 动作 = 改查询 + 切视图，不是另开弹窗 |  |
| Context tab | `components/LogDetail/LogDetailBody.tsx:279` → `container/LogDetailedView/ContextView/ContextView.tsx:15` | 内部用 `useContextLogData`（见 1.4 的 10/10 行窗口） |  |
| Context 内可编辑 filter | `components/LogDetail/LogDetailBody.tsx:52`、`:260`（`QuerySearch`） | 从日志 resources 自动生成过滤项并去噪（`container/LogsExplorerContext/utils.ts:20` 的 `PRIORITY_CATEGORIES`） |  |
| Metrics tab（基础设施指标） | `components/LogDetail/LogDetailBody.tsx:287` → `container/LogDetailedView/InfraMetrics/InfraMetrics.tsx:22` | 入参 `k8s.cluster.name / k8s.pod.name / k8s.node.name / host.name`（`components/LogDetail/constants.ts:10` 的 `RESOURCE_KEYS`）；有 pod → `PodMetrics`，有 node → `NodeMetrics`（`:87`、`:95`） |  |

**实现要点**

- 详情数据模型是「扁平 ILog → 聚合对象」：`aggregateAttributesResourcesToObject`（`utils.tsx:118`）把 `attributes_* / resources_* / scope_string*` 前缀字段收拢成 3 个嵌套对象，再固定 `timestamp` 首、`id` 尾的顺序（`utils.tsx:156`）。
- 同一个 `DataViewer` 组件同时提供「Pretty（树 + 折叠 + 行内动作）」与「JSON（原始串）」两种视图，两者共享同一份数据，切换零成本（`Overview.tsx:73` 把 `JSON.stringify(raw,null,2)` 作为另一种视图）。
- 字段级动作是按「节点深度」控制可见性的：叶子节点给全套动作，嵌套节点只给 copy（`useLogAttributeActions.tsx:236`），避免在对象节点上执行无意义的 filter。
- 关联 trace 只是普通链接（新标签页），没有内嵌 trace 预览。

**可直接借鉴**

- 「字段分组 = 顶层 / attributes / resource / scope + timestamp 首 id 尾」，可直接对应到我们日志详情的信息架构。
- 「同一数据双视图（树 / JSON）+ 折叠 + 深链式动作（filter for value）」是最小可用且体验完整的组合。
- body 是 JSON 字符串时解析成树、否则按文本渲染（含 ANSI → 颜色）——这一条决定了日志详情「像不像日志系统」。
- `Filter for value` / `Group by field` 直接改主查询并切视图，避免详情面板和主查询两套状态。

**不适用项**

- `Context` / `Metrics` 两个 tab 依赖后端支持按 `id` 游标追加日志、以及 k8s/主机指标面板；一期可只做 Overview + 「打开上下文（跳日志页并带 id 游标）」。
- `FieldRenderer.tsx` 等旧渲染器仍在仓库里但与 `DataViewer` 并行，属于待淘汰代码，不要照搬。

---

### 1.7 Live Logs（流式日志）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 页面/容器 | `pages/LiveLogs/LiveLogs.tsx:14`、`container/LiveLogs/LiveLogsContainer/index.tsx:33` | 进入即 `handleSetConfig(PANEL_TYPES.LIST, LOGS)`（`pages/LiveLogs/LiveLogs.tsx:19`） |  |
| 默认查询 | `container/LiveLogs/constants.ts:9`、`:38` | `aggregateOperator=NOOP`、`pageSize:10`、`orderBy timestamp desc`、`disabled:true` |  |
| 传输协议 | `providers/EventSource.tsx:131`、`:133` | SSE：`GET {apiV3}/logs/livetail?filter=<encodeURIComponent(expression)>`；用 `EventSourcePolyfill` + `Authorization: Bearer <token>` 头（`:140`） |  |
| 心跳/超时 | `providers/EventSource.tsx:144`、`constants/liveTail.ts:1` | `heartbeatTimeout=600000ms`（10 分钟）；图表刷新间隔 `LIVE_TAIL_GRAPH_INTERVAL=60000` |  |
| token 过期处理 | `providers/EventSource.tsx:77`（`handleErrorConnection`） | 错误时先 `POST /api/v2/sessions/rotate` 刷新 token，再置 `reconnectDueToError` 由容器延时 1s 重连（`LiveLogsContainer/index.tsx:188`） |  |
| 事件 → 状态（批量合并） | `LiveLogsContainer/index.tsx:96`（`updateLogs`）、`:104`（500ms 去抖）、`:109`（`batchLiveLog`）、`:131`（`useEventSourceEvent('message')`） | 攒一批后 `[...newLogs, ...prev].slice(0, MAX_LOGS_LIST_SIZE)`，`MAX_LOGS_LIST_SIZE=1000`（`constants/liveTail.ts:5`） |  |
| 过滤表达式变化即重连 | `LiveLogsContainer/index.tsx:150` | 表达式 trim 后与上次不同 → 清空 logs、关旧连接、开新连接；`validateQuery` 不合法则不发起 |  |
| 暂停/恢复 | `container/LiveLogs/LiveLogsPauseResume/LiveLogsPauseResume.tsx:38` | 「暂停」= `handleCloseConnection()`（断流），「恢复」= 用当前表达式重连；不是本地暂停渲染 |  |
| 列表渲染 | `container/LiveLogs/LiveLogsList/index.tsx:43` | 复用 `Virtuoso` / `TanStackTable` / `RawLogView` / `LogDetail`，与日志页完全同一套组件 |  |
| 频率图 | `LiveLogsContainer/index.tsx:260` → `container/LiveLogs/LiveLogsListChart/index.tsx` | 初始数据来自路由 state 的 `graphQueryPayload`（`container/LiveLogs/types.ts`），之后不再查询 |  |
| 卸载清理 | `LiveLogsContainer/index.tsx:218`、`providers/EventSource.tsx:157` | 容器与 Provider 双保险 `close()` |  |

**实现要点**

- Live tail 走 **SSE push**，不是轮询；每条 message 的 `event.data` 直接 `JSON.parse` 成一条日志（`LiveLogsContainer/index.tsx:118`）。
- 高频日志用 500ms 批量合并 + 数组头部插入 + 上限 1000 条，避免每来一条就 re-render。
- 暂停是真断连（省后端资源），恢复是重建连接并沿用当前 filter 表达式。
- 进入 live 模式后列表/图表的交互（列格式、详情抽屉）与普通日志页完全一致，说明「列表组件应可复用于流式数据源」。

**可直接借鉴**

- 「SSE + 500ms 批量 + 头部插入 + 固定上限」这套最小实现可以直接用（换成 WebSocket 也一样）。
- 暂停/恢复的语义选择「断连」而非「缓冲」，与后端 cost 模型更友好。
- 复用同一列表组件（传入 `logs` 数组即可）——我们的日志列表也应做到「轮询/流式/静态查询」都能喂。

**不适用项**

- token 刷新 + 重连的完整状态机（`EventSourceProvider` 200 行）对一期过重，可先做「断线自动重连 1 次 + 手动刷新」。
- `LiveLogsListChart` 依赖首屏 `queryLocationState.graphQueryPayload`（容量规划/统计从前一页带过来），我们没有对应页面流转，可去掉。

---

### 1.8 URL 状态与 Saved Views

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| URL 参数集合 | `constants/query.ts:1`（`QueryParams`） | 与日志/链路相关：`compositeQuery` / `panelTypes` / `options` / `pageSize` / `activeLogId` / `startTime` / `endTime` / `relativeTime` / `viewKey` / `viewName` / `order` / `pagination` |  |
| 查询序列化进 URL | `hooks/queryBuilder/useShareBuilderUrl.ts:15`；`hooks/useUrlQueryData.ts:7` | `JSON.stringify` 后 `URLSearchParams.set`；读时 `JSON.parse` 失败回退默认值（`useUrlQueryData.ts:17`） |  |
| 视图状态置入 URL | `hooks/useHandleExplorerTabChange.ts:84` | 写 `panelTypes` + 保留 `viewKey` |  |
| 列表 options 置入 URL | `container/OptionsMenu/useOptionsMenu.ts:78` | key=`options`，默认 `{selectColumns:[timestamp,body],maxLines:1,format:'raw',fontSize:'small'}`（`container/OptionsMenu/constants.ts:11`） |  |
| Saved Views 列表 | `container/SavedViews/hooks/useSavedViewsList.ts:8`、`:15` | `GET /api/v2/saved_views?source=logs`（或 `traces`）；前端按 `createdBy === user.email` 拆「我的 / 他人」（`:21`） |  |
| 保存 / 更新 / 删除 | `container/SavedViews/hooks/useSavedViewActions.ts:52`、`:74`（create）、`:76`（update）、`:150`、`:198` | `POST /api/v2/saved_views`、`PUT /api/v2/saved_views/{id}`、`DELETE /api/v2/saved_views/{id}`（`api/generated/services/saved-view/index.ts:65`、`:243`、`:422`） |  |
| 保存弹窗与「保存新视图」 | `container/SavedViews/SavedViewsHeader.tsx:35`、`:68`（modalMode）、`:70`（`useSaveNewView`）、`:204`（`SaveViewModal`） | 支持「覆盖当前视图 / 另存为新视图」两种模式（`SaveViewModalMode`） |  |
| View 规格（保存的字段） | `container/SavedViews/utils/toSavedViewSpec.ts:54`、`:63` | `{displayName, panelType, requestType, queries(v5 envelopes), selectedFields, display{format,maxLines,fontSize,color}}`；`panelType→requestType` 由 `panelTypeToRequestType` 映射（`:24`） |  |
| 恢复视图 → 查询 | `container/SavedViews/utils/getSavedViewQuery.ts:9` | `mapQueryDataFromApi({queries, panelType, queryType})` 把 v5 envelope 反序列化回内部 Query |  |
| 收藏/最近使用恢复 | `container/SavedViews/SavedViewsRestore.tsx:7`、`container/SavedViews/hooks/useRestoreLastUsedView.ts` | 在侧栏之外挂载，侧栏折叠也能恢复上次视图 |  |
| 脏检查（是否需 Save/Reset） | `container/SavedViews/utils/hasUnsavedViewChanges.ts:50` | 双方都过 `mapCompositeQueryFromQuery` 再比，规避默认值差异；另比 `panelType` |  |
| 视图定位参数 | `hooks/saveViews/useGetSavedViewParams.ts:22` | URL `viewKey`（可能被 JSON 包裹，`:9` 兼容） |  |
| 服务端 DTO 契约 | `api/generated/services/sigNoz.schemas.ts:13629`（`SavedViewSpecDTO`）、`:13659`（`Postable`）、`:13684`（返回体） | `source ∈ {traces, logs, metrics, meter, ai_observability, audit}`；`schemaVersion='v2'`；文档明确「list 视图必须显式传 selectedFields，空数组只有必选日志列」 |  |

**实现要点**

- URL 是唯一状态源：查询（`compositeQuery`）、视图（`panelTypes`）、列/格式（`options`）、分页大小（`pageSize`）、当前日志（`activeLogId`）、当前视图（`viewKey`）全在 URL 上，因此「复制链接能复现」。
- Saved View = 「panelType + requestType + v5 queries + selectedFields + display 偏好」，即把 URL 状态里的查询/视图/列固化到服务端；恢复时反序列化回同一套 Query 对象。
- 脏检查用「两边都归一化成 v5 envelope 再比」，避免默认值/旧版本字段导致误报。

**可直接借鉴**

- 一期只要把「查询 + 视图 + 列 + 时间窗」放进 URL，Saved Views 就可以退化为「服务端存一份 URL 参数快照」；DTO 可参考 `{source, spec:{displayName,panelType,queries,selectedFields,display}}`。
- `hasUnsavedViewChanges` 的「双向归一化再比较」思路值得照搬，能省掉大量 false positive。
- 必选列（日志的 `timestamp`/`body`）在读写两端强制补齐：`container/OptionsMenu/constants.ts:58`（`LOGS_REQUIRED_COLUMNS`）与 `ensureLogsRequiredColumns`（`:83`）。

**不适用项**

- `providers/preferences` 的「用户偏好跨设备同步」与收藏/置顶排序等交互，一期可以只做 localStorage + 少量视图管理。

---

### 1.9 `QueryBuilder` 里的日志相关子组件（含「不适用」判断）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 新版查询构建器（日志页实际使用） | `components/QueryBuilderV2/QueryBuilderV2.tsx:30` | `isRawQuery`、`showOnlyWhereClause`、`showTraceOperator`、`fieldsConfig` |  |
| 旧版查询构建器（仍存在，日志页已不用） | `container/QueryBuilder/components/*`（`QBEntityOptions`、`Formula`、`RunQueryBtn`、`ToolbarActions`） | `ToolbarActions/LeftToolbarActions.tsx`、`RightToolbarActions.tsx` 仍被日志页引用（`pages/LogsExplorer/index.tsx:17`） |  |
| 旧版过滤输入 `QueryBuilderSearchV2` | `container/QueryBuilder/filters/QueryBuilderSearchV2/QueryBuilderSearchV2.tsx` | 已被 `QuerySearch` 取代，仅剩标签/单测引用（`grep QueryBuilderSearch` 命中大多是 test 与 utils） |  |
| 操作符与值渲染器 | `container/QueryBuilder/filters/OperatorsSelect/OperatorsSelect.tsx`、`filters/OptionRenderer/OptionRenderer.tsx` | `OPERATORS`（`constants/queryBuilder`）：`= != < > <= >= IN NOT_IN LIKE NOT_LIKE EXISTS NOT_EXISTS HAS ...` |  |
| OrderBy | `container/QueryBuilder/filters/OrderByFilter/OrderByFilter.tsx`、`components/OrderBy/ListViewOrderBy` | 日志列表只允许 `timestamp`/`duration` 等白名单列 |  |
| GroupBy | `container/QueryBuilder/filters/GroupByFilter/GroupByFilter.tsx` | 日志 groupBy 支持 `severity_text`、attributes 等；`body`/`trace_id` 在详情页禁用（`container/LogDetailedView/config.ts:6`） |  |
| 公式 | `container/QueryBuilder/components/Formula/Formula.tsx` | 适用图表/表格视图（如 error% = `A*100/B`，见 `container/MetricsApplication/constant.ts:30`） |  |
| 表达式 ⇄ 结构化 filter 互转 | `components/QueryBuilderV2/utils.ts`（`convertFiltersToExpression` / `convertExpressionToFilters` / `formatValueForExpression`） | 全仓库多处复用（详情页动作、trace filters、APM 下钻） |  |

**实现要点**：日志页只需要 `QueryBuilderV2` 的「Where 段」；`QueryBuilderSearchV2` 是上一代实现，新代码不要再接。

**可直接借鉴**：`convertFiltersToExpression` / `convertExpressionToFilters` 这对函数是「结构化 UI」与「字符串表达式」之间的唯一桥，我们无论先做哪一侧，都应先把这对函数语义定下来。

**不适用项**：`QueryBuilderV2` 的多查询 / 公式 / TraceOperator / 原始 SQL-PromQL 编辑器（`container/QueryBuilder/rawQueryEditors/*`）。

---

### 1.10 日志页的空态 / 错误态 / 其它 `container/Logs*` 目录

| 目录 | SigNoz 实现（文件:行） | 说明 | 我们现状 |
| --- | --- | --- | --- |
| `container/LogsExplorerViews` | `index.tsx:63`、`explorerUtils.ts:17`、`LogsActionsContainer.tsx:15` | 视图总容器 + 查询改写工具 + 视图工具栏（频率图开关/排序/导出/格式/列） |  |
| `container/LogsExplorerList` | `index.tsx:54`、`utils.ts:9`、`LogsExplorerList.interfaces.ts:6` | 列表渲染 + props 契约 |  |
| `container/LogsExplorerTable` | `index.tsx:13` | 聚合表格视图 |  |
| `container/LogsExplorerChart` | `index.tsx:27`、`useLogsExplorerChartConfig.ts:33`、`utils.ts:65` | 频率图 |  |
| `container/LogsExplorerContext` | `useInitialQuery.ts:10`、`utils.ts:60` | 从日志 resource 生成 context 查询（含优先级去噪规则） |  |
| `container/LogsContextList` | `configs.ts:3`、`utils.ts:31`、`ShowButton.tsx:16` | 上下文分页常量 + 请求构造 + 「显示更多行」按钮 |  |
| `container/LogDetailedView` | `Overview.tsx:26`、`hooks/useLogAttributeActions.tsx:50`、`InfraMetrics/InfraMetrics.tsx:22` | 详情内容主体 |  |
| `container/LogsError` | `LogsError.tsx:10` | 不是「错误日志列表」，而是日志模块崩溃时的兜底页（含联系支持） |  |
| `container/LogsLoading` / `container/NoLogs` / `container/EmptyLogsSearch` | `container/LogsLoading/LogsLoading.tsx`、`container/NoLogs/NoLogs.tsx`、`container/EmptyLogsSearch/EmptyLogsSearch.tsx` | 三种状态：加载中 / 无日志（无 filter）/ 有 filter 无结果 |  |
| `container/LogsIndexToFields`、`pages/LogsSettings` | `container/LogsIndexToFields/*`、`pages/LogsSettings/*` | 日志字段索引设置页，与探索器无直接关系 |  |

> 注：任务提到的 `ErrorLogs` 目录在本次快照中不存在（只有 `container/LogsError`，语义是错误兜底页）；`container/AllError`、`container/ErrorDetails` 是 `/exceptions` 异常模块，不属于日志页。**未验证** 是否有历史版本名为 `ErrorLogs`。

---

## 2. 链路（Traces）

### 2.1 链路探索器：四种视图与「列表 / 分组」

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 页面骨架 | `pages/TracesExplorer/index.tsx:65` | 与日志页同构：QuickFiltersLayout + Toolbar + QuerySection + 视图容器 |  |
| 四个视图 | `pages/TracesExplorer/constants.ts:1`（`TOOLBAR_VIEWS`） | `list`（span 行）/ `trace`（root span 行）/ `timeseries` / `table` |  |
| 视图渲染分派 | `pages/TracesExplorer/index.tsx:285`（LIST）、`:297`（TRACE）、`:309`（TIMESERIES）、`:322`（TABLE） | — |  |
| 查询区（含 TraceOperator） | `container/TracesExplorer/QuerySection/index.tsx:7`、`:18` | `showTraceOperator`、`isRawQuery = LIST 或 TRACE`、`showOnlyWhereClause = LIST 或 TRACE` |  |
| 列默认值 | `container/TracesExplorer/ListView/configs.tsx:4` | `service.name, name, duration_nano, http_method, response_status_code, timestamp` |  |
| 列渲染与格式化 | `container/TracesExplorer/TracesTable/getFieldColumn.tsx:12`、`TracesTable/FieldCell.tsx` | `duration_nano` → `getMs(v)+'ms'`；`http_method`/`response_status_code` → Badge（`ListView/utils.tsx:143`、`:162`） |  |
| 详情页跳转（行点击 / cmd+click） | `container/TracesExplorer/ListView/utils.tsx:48`（`getTraceLink`） | `/trace/{trace_id}?spanId={span_id}&levelUp=0&levelDown=0` |  |
| 列表无限滚动（LIST） | `container/TracesExplorer/ListView/useListViewInfiniteQuery.ts:29`、`:46` | `useInfiniteQuery` + `tableParams.pagination {offset, limit}`；`globalSelectedInterval:'custom'` 保证翻页窗口不漂移（`:55`） |  |
| 页大小与截断 | `useListViewInfiniteQuery.ts:34`、`ListView/utils.tsx:227`（`getNextPageOffset`） | 每页 `DEFAULT_PER_PAGE_VALUE=100`（`container/Controls/config.ts:3`），`limit` 来自查询的 `queryTraceOperator[0].limit ?? queryData[0].limit`（`ListView/utils.tsx:221`） |  |
| 请求全部 span 字段 | `container/TracesExplorer/ListView/index.tsx:88`、`:94` | 把 `selectColumns=[]` 后发请求（后端返回全部字段），列展示由前端 `options.selectColumns` 决定 |  |
| 行内 Span 预览抽屉（不跳页） | `container/TracesExplorer/SpanDrawer/useSpanDrawer.ts:33`、`SpanDrawer.tsx:28` | 复用 `SpanDetailsPanel`；支持上/下键在行间移动；「View full trace」新标签打开（`SpanDrawer.tsx:48`） |  |
| root span 视图（TRACE） | `container/TracesExplorer/TracesView/index.tsx:44`、`:159`（文案「only shows Root Spans」） | 固定列：`service.name, name, duration_nano, span_count, trace_id`（`TracesView/configs.tsx:9`） |  |
| TRACE 视图分页（服务端） | `container/TracesExplorer/TracesTable/useTracesTablePagination.ts:23`、`:48` | `{offset:(page-1)*limit, limit}`；`page/limit` 存 URL（`useTableParams`）；limit 持久化 `LOCALSTORAGE.TRACES_VIEW_COLUMNS` 旁的表参数键（`TracesTable/constants.ts`） |  |
| 列表查询改写（清 groupBy/having） | `container/TracesExplorer/explorerUtils.ts:7`（`getListViewQuery`） | LIST/TRACE 会清 `groupBy`、`having`、`orderBy`（`:21`、`:25`）；`queryTraceOperator` 同样处理（`:34`） |  |
| 「分组」的真实含义 | `container/TracesExplorer/TracesView/index.tsx:182`（root span 表）、`pages/TracesExplorer/TimeSeriesView/index.tsx` | 列表页没有 UI 级 group-by；「按 trace 看」= 只看 root span 并展示 `span_count`；「按字段分组统计」走 timeseries 视图的 `groupBy` |  |
| 空态/错误态 | `container/TracesExplorer/TracesTable/TracesTable.tsx:55` 起 | 复用 `NoLogs`/`EmptyLogsSearch`/`ErrorInPlace`/`TracesLoading` |  |

**实现要点**

- 链路列表本质是「span 列表」（`raw` requestType）：每行一个 span，字段来自 span 的扁平字段 + `attributes` / `resource` 映射（`getFieldColumn.tsx:23` 的 `row[name] ?? getSpanAttribute(...)`）。
- 两种分页模型并存：LIST 用 offset 无限滚动（累计），TRACE 用 offset 传统分页（页码存 URL）。
- 行点击默认跳详情页，但列表内也内建「抽屉预览」路径（SpanDrawer），预览里可再跳出到整条 trace。
- 请求时 `selectColumns=[]` 拿全字段、展示时按用户列配置挑字段——避免「改列要重新请求」。

**可直接借鉴**

- 用「span 列表（flatten 字段）+ 固定 timestamp 首列 + 动态列」覆盖链路列表；「按 trace 聚合」单独做一个 root span 视图（附 `span_count`），比在列表里做树形嵌套简单得多。
- offset + limit 的分页契约（`tableParams.pagination`）对后端最友好；翻页稳定性靠「窗口时间在请求间固定」（`globalSelectedInterval:'custom'`）。
- 行内抽屉预览 + 上/下键切换，是「不离开列表也能看细节」的低成本方案。

**不适用项**

- `TraceOperator`（`components/QueryBuilderV2/QueryV2/TraceOperator/TraceOperator.tsx`，trace 级聚合/公式/子查询）一期不必做。
- `SpanDrawer` 里「View full trace」走 `openInNewTab`，若我们是单页应用内路由可改成同页跳转。

---

### 2.2 链路详情页（`pages/TraceDetailsV3`）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 页面结构 | `pages/TraceDetailsV3/index.tsx:10` | `TraceDetailsWrapper > TraceDetailsHeader + (TraceDetailsOverview / TraceDetailsThread)` |  |
| Tab | `pages/TraceDetailsV3/constants.ts:110`、`TraceDetailsHeader/TraceDetailsTabs.tsx:31` | `overview` / `thread`（thread 是 AI 观测，非通用链路） |  |
| 顶部信息区 | `pages/TraceDetailsV3/TraceDetailsHeader/TraceDetailsHeader.tsx:57` | Trace ID（可复制，`:141`）、span/error 计数、`Filters`、Analytics 按钮（`:160`）、选项菜单（`:166`）、下载 |  |
| 摘要数据 | `pages/TraceDetailsV3/TraceDetailsHeader/useTraceSummary.ts:9` | `GET /api/v1/traces/{traceID}/summary` → `totalSpansCount/totalErrorSpansCount/start&endTimestampMillis/ai` |  |
| 瀑布图数据 | `hooks/trace/useGetTraceV4.tsx:10`、`api/trace/getTraceV4.tsx:9` | `GET /api/v4/traces/{traceID}/waterfall?selectedSpanId&uncollapsedSpans[]`；响应 `{spans,totalSpansCount,totalErrorSpansCount,startTimestampMillis,endTimestampMillis,uncollapsedSpans,hasMissingSpans}` |  |
| span 归一化 | `api/trace/getTraceV4.tsx:44`、`:54` | 补 `service.name=resource['service.name']`、`timestamp=time_unix`；修正「相对毫秒 vs 绝对毫秒」 |  |
| 两种渲染模式 | `pages/TraceDetailsV3/TraceDetailsOverview/TraceDetailsOverview.tsx:167`（`isFullDataLoaded`）、`:182`、`:236` | `totalSpansCount <= spans.length` → 前端全量模式（本地展开/折叠，自动展开所有 parent）；否则后端分页模式（`uncollapsedSpans` 交给后端） |  |
| 「部分 span」分页哨兵 | `pages/TraceDetailsV3/TraceWaterfall/hooks/useBoundaryPagination.ts:30` | 上下两个 IntersectionObserver 哨兵触发 `setInterestedSpanId`，让后端滑窗 |  |
| 折叠/展开计算 | `pages/TraceDetailsV3/TraceWaterfall/utils.ts:14`（`getVisibleSpans`）、`:40`（`getAncestorSpanIds`） | 依赖后端返回 **DFS 前序** 且带 `level` / `has_children`；折叠即「跳过 level 更大的连续段」 |  |
| 瀑布图行渲染 | `pages/TraceDetailsV3/TraceWaterfall/TraceWaterfallStates/Success/Success.tsx:504`（`ROW_HEIGHT=28`）、`:762`（`useVirtualizer`） | react-table 列定义 + `@tanstack/react-virtual`；左侧固定树列（宽度 450，范围 240–900，`:506`–`:508`），右侧时间轴 |  |
| 甘特条（bar）定位 | `Success.tsx:410`、`:411`、`:453` | `left% = (span.timestamp - traceStart)/spread*100`；`width% = duration_nano/1e6/spread*100` |  |
| 时间轴刻度 | `components/TimelineV3/TimelineV3.tsx:24` | 按容器宽度决定刻度间隔（`getMinimumIntervalsBasedOnWidth`），自适应单位 |  |
| 十字光标 | `pages/TraceDetailsV3/hooks/useCrosshair.ts`、`Success.tsx:993` | `cursorXPercent` + 时间标签 |  |
| span 事件点 | `Success.tsx:59`（`LazyEventDotPopover`）、`:70` 起 | 事件按 `timeUnixNano` 定位成条上小圆点，hover 才挂 tooltip |  |
| span hover 卡 | `pages/TraceDetailsV3/SpanHoverCard/SpanHoverCard.tsx` | 展示服务/耗时/事件/错误 |  |
| 高亮错误 / 按类别筛选 | `TraceWaterfallStates/Success/Filters/hooks/useHighlightErrors.ts`、`useSpanCategoryFilter.ts` | 类别：db / external / internal 等（见 `Filters/constants` 与 `hooks/types.ts`） |  |
| 按属性/耗时过滤 span | `TraceWaterfallStates/Success/Filters/Filters.tsx:35`（`prepareQuery`）、`:78`（runQuery） | 生成查询：`noop` + `filter.expression = "(<用户表达式>) AND trace_id = '<id>'"` + `limit:200` + `order timestamp asc`（`Filters/constants.ts:5` 的 `BASE_FILTER_QUERY`）→ 命中 span id 列表用于高亮/淡化 |  |
| span 详情面板（4 种形态） | `pages/TraceDetailsV3/SpanDetailsPanel/constants.ts:21`、`SpanDetailsPanel/SpanDetailsPanel.tsx:430` 起 | `DOCKED`（底部）/`DOCKED_RIGHT`/`DIALOG`/`DRAWER`；最小宽 620（`constants.ts:29`）；位置存 `LOCALSTORAGE.TRACE_DETAILS_SPAN_DETAILS_POSITION`（`hooks/useSpanDetailVariant.ts:13`） |  |
| span 详情 tab 构成 | `SpanDetailsPanel/SpanDetailsPanel.tsx:321`（tabs 定义）、`:323`（overview）、`:345`（events）、`:359`（logs）、`:381`（metrics，条件渲染） | Overview / Events / Logs / Metrics |  |
| 面板选中态与 URL | `TraceDetailsOverview/TraceDetailsOverview.tsx:81`、`:93`、`:123` | 选中 span 存 URL `spanId`；URL 有值但不在当前窗口 → 触发后端滑窗 |  |
| Analytics 面板 | `SpanDetailsPanel/AnalyticsPanel/AnalyticsPanel.tsx:34`、`:46` | `GET /api/v1/traces/{traceID}/aggregations`，请求 `[{field, aggregation:'exec_time_pct'}, {field, aggregation:'span_count'}]` |  |
| 下载 trace | `TraceDetailsHeader/useDownloadTrace.ts:31`、`traceExportQuery.ts:5` | 导出查询 = `filter.expression = "trace_id = '<id>'"`；`MAX_EXPORT_SPANS=500_000` |  |

**实现要点**

- 详情页数据只有一个来源（waterfall 接口），瀑布图 / 火焰图 / span 面板都从同一份 `spans` 派生；span 的树结构不在前端重建，而是后端按 DFS 返回并带 `level/has_children`。
- 大 trace 有两条路径：小 trace（全量已加载）前端完全掌控展开折叠；大 trace 用「`uncollapsedSpans` 参数 + 上下哨兵」让后端返回可见窗口。
- 选中 span、展开状态、详情面板位置都在 URL / localStorage 上，可分享、可恢复（`spanId` + `levelUp/levelDown` 见 `ListView/utils.tsx:63`）。
- 「按属性过滤 span」不是前端过滤数组，而是**再发一次 query_range** 拿命中 span id 集合，再在瀑布图上做高亮/淡化。

**可直接借鉴**

- 数据契约：`spans[]` 带 `level`、`has_children`、`parent_span_id`、`timestamp`（绝对 ms）、`duration_nano`；前端只做「可见性过滤 + 百分比定位」。这一条能同时支撑瀑布图和火焰图。
- 甘特条定位公式（`left%/width%`，`Success.tsx:410`）与 `ROW_HEIGHT` 虚拟化，直接可抄。
- span 详情 = 「Overview（字段）/ Events / Logs / Metrics」四 tab 的信息架构，且 Metrics 只在 span 带 k8s/host 资源属性时出现（`SpanDetailsPanel.tsx:381` + `hasInfraMetadata`）。
- 面板形态可切换（底部 dock / 右侧 dock / 浮窗 / 抽屉）并持久化选择，是很好的「专家用户」体验。

**不适用项**

- Flamegraph：`pages/TraceDetailsV3/TraceFlamegraph/*`（canvas 绘制 + Web Worker `computeVisualLayout` + 缩放/平移/虚拟化，`TraceFlamegraph.tsx:72`、`:85`、`computeVisualLayout.ts:104`，常量见 `constants.ts:1`–`:38`，其中 `FLAMEGRAPH_SPAN_LIMIT=100002` 超限只画采样并在 UI 提示 `TraceDetailsOverview.tsx:396`）。一期建议只做瀑布图。
- Thread 视图（`pages/TraceDetailsV3/TraceDetailsThread/*`）是 LLM/AI span 会话视图；`SpanAIMessages`、`AIThreadMessage/*` 同理。
- span 百分位徽标（`SpanDetailsPanel/SpanPercentile/useSpanPercentile.ts:59`，`POST /span_percentile`）与分析面板属于「二期增强」。

---

### 2.3 span 详情侧栏：字段分组与关联入口

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 摘要区（宽面板时置顶） | `SpanDetailsPanel/SpanSummary.tsx`、`SpanDetailsPanel/SpanDetailsPanel.tsx:311` | 宽度 ≥720 时摘要进入 Overview tab（`WIDE_PANEL_BREAKPOINT=720`，`:73`） |  |
| 高亮字段条 | `SpanDetailsPanel/config.tsx:15`（`HIGHLIGHTED_OPTIONS`） | SERVICE / STATUS CODE / TRACE ID / SPAN KIND / STATUS MESSAGE |  |
| 字段展示（allow-list） | `pages/TraceDetailsV3/utils.ts:61`、`:94`（`getSpanDisplayData`） | 只展示：`span_id/trace_id/parent_span_id/name/kind_string/duration_nano/has_error/status_code/status_code_string/status_message/flags/is_remote/trace_state/attributes/resource/events/references/http_*/db_*/external_*/response_status_code` |  |
| 字段动作 | `SpanDetailsPanel/constants.ts:10`（`VISIBLE_ACTIONS`）、`hooks/useSpanAttributeActions.ts` | 叶子：copy / pin / filter-in / filter-out / group-by；嵌套：仅 copy |  |
| 置顶字段（pin） | `SpanDetailsPanel/hooks/useTracePinnedFields.ts`、`SpanDetailsPanel/TraceIdField.tsx` | 置顶值持久化到用户偏好 `span_details_pinned_attributes`；V2→V3 格式迁移见 `hooks/useMigratePinnedAttributes.ts` |  |
| Events tab | `SpanDetailsPanel/Events/Events.tsx`、`Events/components/EventAttribute.tsx` | 事件名 + 属性 + 相对 span 起点的偏移；可搜索 |  |
| Logs tab（关联日志，三阶段查询） | `SpanDetailsPanel/SpanLogs/useSpanContextLogs.ts:111`、`SpanDetailsPanel.tsx:182` | 时间窗 = `trace[start-5min, end+5min]`（`SpanDetailsPanel.tsx:76`、`:182`）；阶段 1 `trace_id+span_id`（`:122`）、阶段 2 首条之前（`:187`）、阶段 3 末条之后（`:219`）、阶段 4 仅有 trace_id 日志的探测（`:285`）；`pageSize:100`（`SpanLogs/constants.ts:60`） |  |
| 关联日志的高亮区分 | `SpanLogs/useSpanContextLogs.ts:330`（`isLogSpanRelated`）、`SpanLogs/SpanLogs.tsx` | 区分「本 span 的日志」与「上下文日志」 |  |
| 「Open in Logs Explorer」 | `SpanDetailsPanel.tsx:234`、`SpanLogs/OpenInLogsExplorer.tsx` | 构造 `compositeQuery`（logs、noop、`trace_id = '<id>'`）+ `startTime/endTime`，新标签打开 `/logs/logs-explorer` |  |
| Metrics tab | `SpanDetailsPanel.tsx:381` → `container/LogDetailedView/InfraMetrics/InfraMetrics.tsx:22` | 需要 `k8s.cluster.name/k8s.pod.name/k8s.node.name/host.name` 之一（`utils.ts:52` 的 `hasInfraMetadata`） |  |
| 关联指标入口（span 百分位） | `SpanDetailsPanel/SpanPercentile/SpanPercentileBadge.tsx`、`useSpanPercentile.ts:59` | `POST /span_percentile`，可选时间范围 1/2/4/6/12/24h（`SpanPercentilePanel.tsx:22`）与资源属性维度 |  |

**实现要点**

- 侧栏不是「全部字段铺开」，而是 allow-list 白名单 + PrettyView 树（`utils.ts:61`），避免把瀑布图渲染数据（`level`、`sub_tree` 之类）泄漏到 UI。
- 关联日志是「trace_id+span_id 精确命中」+「按 id 游标取前后上下文」的组合，并把两段日志在同一条时间线里区分高亮。
- 关联入口全是「带查询参数跳转到其它页面」（日志页 / trace 页），没有 iframe 内嵌。

**可直接借鉴**

- 白名单字段 + 折叠树 + 行内动作（filter in/out/group by/pin）是 span 侧栏的最小完整形态。
- Logs tab 的三阶段查询（本 span → 之前上下文 → 之后上下文 → trace 级兜底）可以直接作为我们「span 关联日志」的接口契约。
- 「Open in Logs Explorer」把 `compositeQuery` JSON + 时间窗放进 URL，是最省事的跨页联动方式。

**不适用项**

- `pin` 字段的用户偏好持久化、V2→V3 迁移逻辑（`useMigratePinnedAttributes`）一期可省。
- span 百分位 / Analytics 依赖额外接口，属二期。

---

### 2.4 服务图（拓扑）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 数据获取 | `store/actions/serviceMap.ts:36`、`:48` | `POST /dependency_graph {start,end,tags}`；返回项 `{parent, child, callCount, callRate, errorRate, p99}`（`:15`） |  |
| 渲染 | `modules/Servicemap/Map.tsx:9`、`utils.ts:35`（`getGraphData`） | `react-force-graph-2d` 力导向图；节点颜色按错误率（`utils.ts:67`、`:80`），边 hover 显示 `getTooltip`（`utils.ts:106`） |  |
| 入口页面 | `modules/Servicemap/ServiceMap.tsx:69`、`AppRoutes/pageComponents.ts:25` | `ROUTES.SERVICE_MAP='/service-map'` |  |

**可直接借鉴**：`dependency_graph` 的请求/响应字段（parent/child/callCount/callRate/errorRate/p99）足够画一个基本拓扑；错误率染色规则比布局更重要。

**不适用项**：力导向图实现（`react-force-graph`）若我们已有图库可替换；该模块大量使用 `@ts-nocheck`（`Map.tsx:1`），代码质量不宜照搬。

---

## 3. APM 服务层

### 3.1 服务列表（`/services`）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 页面壳 | `pages/Services/index.tsx:4` → `container/ServiceApplication/index.tsx:10` | — |  |
| 双实现开关 | `container/ServiceApplication/index.tsx:12` | 特性开关 `FeatureKeys.USE_SPAN_METRICS`：开 → `ServiceMetrics`（span metrics 数据源）；关 → `ServiceTraces`（traces 数据源） |  |
| 数据接口 | `api/metrics/getService.ts:7` | `POST /api/v2/services {start,end,tags}` → `{serviceName,p99,avgDuration,numCalls,callRate,numErrors,errorRate}[]`（`types/api/metrics/getService.ts:9`） |  |
| 列定义 | `container/ServiceApplication/Columns/ServiceColumn.ts:9`、`ColumnContants.ts:1` | 列：`serviceName`（Application，可搜索）/`p99`（P99 latency，ms）/`errorRate`（%）/`callRate`（ops/s）；均可排序 |  |
| 服务名搜索 | `container/ServiceApplication/Columns/GetColumnSearchProps.tsx` | 前端按 `serviceName` 过滤（表格内搜索，不是后端查询） |  |
| 资源属性过滤 | `container/ServiceApplication/ServiceTraces/ServiceTracesTable.tsx:75` | `ResourceAttributesFilter`（env/deployment 等） |  |
| 行点击 → 服务详情 | `container/ServiceApplication/Columns/ServiceColumn.ts`（服务名单元格链到 `/services/:name`） | `ROUTES.SERVICE_METRICS` |  |
| 表格（traces 版） | `container/ServiceApplication/ServiceTraces/ServiceTracesTable.tsx:77` | `ResizeTable`，默认页大小 10 |  |
| 表格（span metrics 版） | `container/ServiceApplication/ServiceMetrics/ServiceMetricTable.tsx`、`ServiceMetricsQuery.ts:20` | 每个 top-level operation 一条 query_range（`TABLE`），再拼成服务行（`container/ServiceApplication/utils.ts:23`） |  |

**实现要点**

- 服务列表是「一个接口返回全部服务的 p99/errorRate/callRate」的宽表，不是按服务逐个查。
- 服务指标有两条数据通路（trace 派生 / span metrics 派生），由 feature flag 切换，列与页面完全一致 —— 这是 SigNoz 兼容历史数据的做法。

**可直接借鉴**：`/services` 的返回字段（p99/errorRate/callRate/numCalls/numErrors）就是我们服务列表页需要的全部；前端只做排序 + 名称过滤。

**不适用项**：span-metrics 双实现（`ServiceMetrics*` 一整套 query 拼装）一期不必做；直接用 traces 聚合或我们自己的后端指标。

---

### 3.2 服务详情（APM，`/services/:servicename`）每个 tab 的图表与指标名

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 页面与 tab 容器 | `pages/MetricsApplication/MetricsApplication.tsx:19`、`:27` | tab：`Overview` / `DB Call` / `External`；tab key 存 URL `tab`（`:45`） |  |
| 全局工具 | `pages/MetricsApplication/MetricsApplication.tsx:54` | `ResourceAttributesFilter`（env 等维度进所有查询）、`ApDexApplication`（Apdex 阈值设置） |  |
| 指标名常量表 | `container/MetricsApplication/constant.ts:67`（`WidgetKeys`） | `signoz_latency.count`、`signoz_calls_total`、`signoz_latency.bucket`、`signoz_db_latency_count`、`signoz_db_latency_sum`、`signoz_database_call_count`、`signoz_database_call_latency_sum`、`signoz_external_call_latency_count`、`signoz_external_call_latency_sum`、`duration_nano`、`status.code`、`db.system`、`service.name`、`operation` |  |
| 图表 id 常量 | `container/MetricsApplication/constant.ts:92`（`SERVICE_CHART_ID`） | latency / error / rps / apdex / errorPercentage / dbCallsRPS / dbCallsAvgDuration / externalCall* |  |
| 公式常量 | `container/MetricsApplication/constant.ts:30` | `ERROR_PERCENTAGE='A*100/B'`、`DATABASE_CALLS_AVG_DURATION='A/B'`、`APDEX='((B + C)/2)/A'` |  |
| **Overview: Latency** | `container/MetricsApplication/Tabs/Overview/ServiceOverview.tsx:60`、`MetricsPageQueries/OverviewQueries.ts:34` | 三条查询 `p50/p90/p99`；span-metrics 开时用 `signoz_latency.bucket`（ms），否则用 `duration_nano`（ns）；过滤 `service.name IN [svc] AND operation IN [topLevelOps]` |  |
| **Overview: Rate (ops/s)** | `Tabs/Overview.tsx:152`、`MetricsPageQueries/OverviewQueries.ts:244` | `signoz_latency.count`，`timeAgg=rate`、`spaceAgg=sum`，legend `Operations` |  |
| **Overview: Error Percentage** | `Tabs/Overview.tsx:174`、`MetricsPageQueries/OverviewQueries.ts:299` | A=`signoz_calls_total` 且 `status.code IN [STATUS_CODE_ERROR]`（`:346`），B=全部 calls，公式 `A*100/B`（`:378`） |  |
| **Overview: Apdex** | `container/MetricsApplication/Tabs/Overview.tsx:350`、`MetricsPageQueries/OverviewQueries.ts:107` | 阈值来自 `/settings/apdex`；公式 `((B+C)/2)/A`，B=`latency <= T`，C=`latency <= 4T`（`constant.ts:33`） |  |
| **Overview: Top Level Operations** | `Tabs/Overview.tsx:122`、`api/metrics/getTopLevelOperations.ts:13` | `POST /service/top_level_operations {start,end,service}` → `{serviceName: operation[]}`；用于其它图表的 `operation IN [...]` 过滤 |  |
| **Overview: Top Operations 表** | `Tabs/Overview.tsx:401`、`api/metrics/getTopOperations.ts:27` | `POST /api/v2/service/top_operations`（或 `/service/entry_point_operations`）`{start,end,service,tags,limit:5000}`；列：P50/P90/P99/Number of Calls/Error Rate/Op/s（`constant.ts:52`） |  |
| **DB Call: Database Calls RPS** | `Tabs/DBCall.tsx:91`、`MetricsPageQueries/DBCallQueries.ts:20` | `signoz_db_latency_count`，`groupBy db.system`，rate+sum |  |
| **DB Call: Database Calls Avg Duration** | `Tabs/DBCall.tsx:113`、`MetricsPageQueries/DBCallQueries.ts:72` | A=`signoz_db_latency_sum`，B=`signoz_db_latency_count`，公式 `A/B` |  |
| **External: Error %** | `Tabs/External.tsx:85`、`MetricsPageQueries/ExternalQueries.ts:31` | `signoz_external_call_latency_count` + `status.code` 过滤，公式 A*100/B |  |
| **External: Call duration** | `Tabs/External.tsx:112`、`ExternalQueries.ts:115` | A=`signoz_external_call_latency_sum`，B=`..._count`，`A/B`，按 `address` legend `{{address}}`（`constant.ts:8`） |  |
| **External: RPS / duration by Address** | `Tabs/External.tsx:178`、`:201`、`ExternalQueries.ts:174`、`:219` | `groupBy address`（外加 `status.code` 维度） |  |
| 图表点击 → 下钻 | `Tabs/util.ts:86`（`onViewTracePopupClick`）、`:56`（`generateExplorerPath`） | 用点击点时间 ±`stepInterval` 生成 `startTime/endTime` + `compositeQuery`（`service.name` 过滤），跳 `/traces-explorer` 或 `/logs/logs-explorer`；`isViewLogsClicked` 决定目标页 |  |
| 拖选时间窗 | 各 tab 的 `onDragSelect`（`Tabs/Overview.tsx:86` 起） | 与日志页同样的 `UpdateTimeInterval('custom',[s,e])` + 改 URL |  |
| 图表组件 | `container/WidgetCard/Card`（`container/MetricsApplication/constant.ts:39` 的 `GraphTitle` 作为标题） | widget 化：`getWidgetQueryBuilder({query,title,panelTypes,yAxisUnit})`（`MetricsApplication.factory.ts:10`） |  |

**实现要点**

- 每个图表 = 「一个 QueryBuilder 查询 + 一个 widget 描述（title/panelType/yAxisUnit）」，图表组件只认 widget，因此新增图表是纯配置工作。
- 指标语义：`p99` 用 `signoz_latency.bucket`（span metrics）或 `duration_nano`（trace 派生）；错误率/外部调用错误率都是「错误子集/全量 × 100」的公式查询（两条 query + formula），不是后端预计算。
- 所有 tab 的查询都带 `service.name IN [svc]` + `operation IN [topLevelOperations]` + 资源属性过滤，保证三张 tab 的口径一致。
- 图表点击/拖选 → 直接把「时间点 + 过滤条件」编码进 explorer 的 URL，实现 APM → 链路/日志的下钻。

**可直接借鉴**

- 「指标名 + 公式 + groupBy」这张表可以直接作为我们 APM 页的图表清单与后端字段取值清单（即使我们用别的指标名，语义一一对应）。
- `getWidgetQueryBuilder` 的 widget 抽象（查询 + 标题 + 面板类型 + y 轴单位）适合作为图表配置模型。
- `onViewTracePopupClick` 的下钻 URL 结构（时间窗 + compositeQuery + serviceName）是 APM 与链路页之间最重要的联动契约。

**不适用项**

- Apdex 阈值设置页（`pages/MetricsApplication/ApDex/*`，`POST /settings/apdex`）与 span metrics 分支（`isSpanMetricEnable` 为真的整套 query）一期可砍。
- `container/WidgetCard` 整套 widget 渲染框架若与我们现有图表库冲突，只借「配置驱动」思路。

---

### 3.3 服务顶级操作页

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 页面 | `pages/ServiceTopLevelOperations/index.tsx`、`container/ServiceApplication/ServiceMetrics/ServiceMetricsApplication.tsx:11` | 每服务一行，列出其 top-level operations 的 P99/错误率/Op·s |  |
| 查询 | `container/ServiceApplication/ServiceMetrics/ServiceMetricsQuery.ts:20` | `signoz_latency.bucket`（P99）+ `signoz_calls_total`（错误率/速率），`service.name IN [svc]` + `operation IN [ops]` |  |

**可直接借鉴**：一个「按 operation 维度拆的指标表」，可以复用服务列表的列定义，只是行粒度从 service 换成 (service, operation)。

**不适用项**：批量查询（每个 operation 一次 query_range）的拼接方式，我们应改为后端一次聚合。

---

## 4. 后端 API 调用点与请求参数形状（供接口契约参考）

### 4.1 主查询接口（三个页面共用）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 唯一查询端点 | `api/v5/queryRange/getQueryRange.ts:23`、`api/generated/services/querier/index.ts:35` | `POST /api/v5/query_range` |  |
| 请求体构造 | `api/v5/queryRange/prepareQueryRangePayloadV5.ts:655` | `{schemaVersion:'v1', start:<ms>, end:<ms>, requestType, compositeQuery:{queries:[...]}, formatOptions:{formatTableResultForUI, fillGaps}, variables}` |  |
| requestType 映射 | `api/v5/queryRange/prepareQueryRangePayloadV5.ts:52` | `TIME_SERIES/BAR→time_series`、`TABLE/SCATTER/PIE/VALUE/TOP_LIST→scalar`、`TRACE→trace`、`LIST→raw`、`HISTOGRAM→distribution` |  |
| 单条查询（builder）结构 | `types/api/v5/queryRange.ts:87`（`BaseBuilderQuery`）、`:108`/`:113`/`:124`（按 signal 区分） | `{name, signal, source?, disabled, filter:{expression}, groupBy:[TelemetryFieldKey], order:[{key,direction}], selectFields, limit, offset, having, aggregations:[{expression,alias}]（traces/logs）/ metric 聚合对象, stepInterval, legend}` |  |
| 公式查询 | `types/api/v5/queryRange.ts:142`（`QueryBuilderFormula`） | `{name, expression:'A*100/B', legend, functions, having, order, limit}` |  |
| 查询信封 | `types/api/v5/queryRange.ts:190`、`:319` | `{type:'builder_query' 或 'builder_formula' 等, spec:{...}}`；外层 `{queries:[...]}` |  |
| 响应结构 | `types/api/v5/queryRange.ts:438`（`QueryRangeResponseV5`）、`:449`（`MetricRangePayloadV5`） | `{type, data:{results:[{queryName, aggregations:[{index,alias,series:[{labels,values:[{timestamp,value}]}]}]}] } 或 scalar/raw 变体, meta:{rowsScanned,bytesScanned,durationMs,stepIntervals}}` |  |
| raw 列表响应（日志/span 行） | `types/api/v5/queryRange.ts:399`（`RawRow`）、`:404`（`RawData`） | `{queryName, list:[{timestamp:<ISO>, data:{...}}]}`；前端用法见 `container/LogsExplorerViews/index.tsx:280`、`TracesView/index.tsx:120` |  |
| 兼容层 | `api/v5/queryRange/convertV5Response.ts` | 把 v5 响应转成旧结构，调用方常读 `data.newResult.data.result[...]`（`container/LogsExplorerViews/index.tsx:269`、`:280`） |  |
| 前端调用入口 | `hooks/queryBuilder/useGetQueryRange.ts:29`、`hooks/queryBuilder/useGetExplorerQueryRange.ts:16`、`lib/dashboard/getQueryResults.ts`（`GetMetricQueryRange`） | 列表类查询会自动追加 `orderBy:[{columnName:'id'}]` 保证翻页稳定（`useGetQueryRange.ts:45`） |  |

**可直接借鉴的最小契约**（建议我们的后端先只实现这一个端点）

```
POST /query_range
{
  "schemaVersion": "v1",
  "start": 1710000000000,            // ms
  "end":   1710003600000,
  "requestType": "raw" | "time_series" | "scalar" | "trace",
  "compositeQuery": {
    "queries": [
      { "type": "builder_query",
        "spec": {
          "name": "A",
          "signal": "logs" | "traces" | "metrics",
          "disabled": false,
          "filter": { "expression": "severity_text = 'ERROR' AND service.name IN ['api']" },
          "groupBy": [ {"name":"severity_text","fieldContext":"log","fieldDataType":"string"} ],
          "order":   [ {"key":{"name":"timestamp"},"direction":"desc"} ],
          "selectFields": [ ... ], "limit": 100, "offset": 0,
          "aggregations": [ {"expression":"count()","alias":"A"} ]
        } }
    ]
  },
  "formatOptions": { "formatTableResultForUI": false, "fillGaps": false }
}
```

**不适用项**：`clickhouse_sql` / `promql` 两类 envelope、`variables`（dashboard 变量）、`builder_join`、`builder_sub_query`、heatmap 的 `bucketOptions`（`types/api/v5/queryRange.ts:181`、`:172`、`:154`、`:105`）。

### 4.2 日志 / 链路 / APM 专用接口清单

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| Live tail（SSE） | `providers/EventSource.tsx:131`、`:133` | `GET /api/v3/logs/livetail?filter=<expression>`；Header `Authorization: Bearer <token>`；`heartbeatTimeout=600s` |  |
| 日志字段名建议 | `api/querySuggestions/getKeySuggestions.ts:15`、`:36` | `GET /api/v1/fields/keys?signal=&searchText=&metricName=&fieldContext=&fieldDataType=&source=&metricNamespace=` |  |
| 日志字段值建议 | `hooks/querySuggestions/useFieldValuesSuggestion.ts:34`、`api/querySuggestions/getFieldValueSuggestions.ts` | `GET /api/v1/fields/values`（`signal/searchText/fieldContext/...`，`FieldValuesConfig`） |  |
| Saved Views 列表 / 详情 | `container/SavedViews/hooks/useSavedViewsList.ts:13`、`api/generated/services/saved-view/index.ts:65`、`:160` | `GET /api/v2/saved_views?source=logs`；返回 `[{id,name,schemaVersion,source,spec,createdBy,createdAt,updatedAt}]`（`sigNoz.schemas.ts:13684`） |  |
| Saved Views 写 | `container/SavedViews/hooks/useSavedViewActions.ts:150`、`:198`、`:74`、`:76` | `POST /api/v2/saved_views`（`{name? 或 generateName, schemaVersion:'v2', source, spec}`）、`PUT /api/v2/saved_views/{id}`、`DELETE` |  |
| Trace 摘要 | `pages/TraceDetailsV3/TraceDetailsHeader/useTraceSummary.ts:9`、`api/generated/services/tracedetail/index.ts:890` | `GET /api/v1/traces/{traceID}/summary` |  |
| Trace 瀑布图 | `api/trace/getTraceV4.tsx:25`、`api/generated/services/tracedetail/index.ts:1207` | `GET /api/v4/traces/{traceID}/waterfall?selectedSpanId=<id>&uncollapsedSpans=[..]` |  |
| Trace 火焰图 | `hooks/trace/useGetTraceFlamegraphV3.tsx:17`、`api/generated/services/tracedetail/index.ts:1108` | `GET /api/v3/traces/{traceID}/flamegraph?selectedSpanId=&selectFields=[TelemetryFieldKey]` |  |
| Trace 聚合（分析面板） | `hooks/trace/useGetTraceAggregations.tsx:22`、`api/generated/services/tracedetail/index.ts:88` | `GET /api/v1/traces/{traceID}/aggregations`，body `{aggregations:[{field, aggregation:'exec_time_pct'}, {field, aggregation:'span_count'}]}`（GET+body，属实现细节，`未验证`后端是否接受 query 形式的 body） |  |
| span 列表/单 span/子 span | `api/generated/services/tracedetail/index.ts:303`、`:417`、`:647`、`:767` | `GET /api/v1/traces/{traceID}/spans`、`/spans/{spanID}`、`/spans/{spanID}/children`、`/descendants` |  |
| span 百分位 | `api/trace/getSpanPercentiles.ts:9` | `POST /span_percentile`，body 透传 `{traceID, spanID, timestamp, durationNano, serviceName, spanName, resourceAttributes, selectedTimeRange}`（字段来自 `types/api/trace/getSpanPercentiles`） |  |
| 服务列表 | `api/metrics/getService.ts:7` | `POST /api/v2/services {start,end,tags}` |  |
| 服务顶级操作 | `api/metrics/getTopLevelOperations.ts:13` | `POST /service/top_level_operations {start,end,service}` |  |
| 服务 top operations | `api/metrics/getTopOperations.ts:27` | `POST /api/v2/service/top_operations` 或 `/api/v2/service/entry_point_operations` `{start,end,service,tags,limit:5000}` |  |
| 服务拓扑 | `store/actions/serviceMap.ts:42` | `POST /dependency_graph {start,end,tags}` → `[{parent,child,callCount,callRate,errorRate,p99}]` |  |
| 数据导出 | `api/generated/services/logs/index.ts:33`；`pages/TraceDetailsV3/TraceDetailsHeader/useDownloadTrace.ts:15` | `GET /api/v1/export_raw_data`；trace 导出上限 `MAX_EXPORT_SPANS=500_000` |  |
| 资源属性过滤项 | `hooks/useResourceAttribute`（`ResourceAttributesFilter`） | 资源属性作为 `type:'resource'` 的 TagFilterItem 注入所有查询 |  |

**可直接借鉴**：把 4.1 作为唯一查询入口，把 4.2 收敛成 6 个辅助接口（livetail / saved_views / trace summary+waterfall / span logs / services+top_ops / dependency_graph），就能支撑本任务涉及的全部页面。

---

## 5. 必做清单（按实现复杂度分 3 档）

> 复杂度判断依据：SigNoz 中该能力的代码量（组件 + hook 行数）、是否引入新依赖、是否要求后端新增能力。行数为源码实测（`wc -l`）量级。

### 第一档：低复杂度（纯前端 + 现有查询接口即可，单项 0.5–2 天）

| # | 能力 | 参考实现 | 为什么简单 | 我们现状 |
| --- | --- | --- | --- | --- |
| 1 | 日志严重度指示条 + 行背景色 | `components/Logs/LogStateIndicator/{LogStateIndicator.tsx,utils.ts:5,utils.ts:44}`、`getRowBackgroundColor.ts` | 纯映射（severity_number 分段 + severity_text 兜底）+ CSS 变量 |  |
| 2 | 三种行格式（raw / default / column）与列选择 | `container/LogsExplorerList/index.tsx:143`、`components/Logs/TableView/useLogsTableColumns.tsx:32`、`container/OptionsMenu/{constants.ts:33,useOptionsMenu.ts:56}` | 同一份 `options{selectColumns,maxLines,format,fontSize}` 驱动，无需新接口 |  |
| 3 | 日志详情抽屉（Overview：字段分组 + 树/JSON 双视图） | `components/LogDetail/index.tsx:15`、`container/LogDetailedView/Overview.tsx:38`、`utils.tsx:118`、`:204` | 数据已在列表里，纯展示 + 折叠；JSON 解析有 128KB/64KB 阈值保护 |  |
| 4 | 高亮字段条（service / severity / trace_id / span_id） | `components/LogDetail/LogHighlights/config.tsx:49` | 6 个字段静态配置 |  |
| 5 | trace ↔ log 互跳（带时间窗 + 查询参数） | `components/LogDetail/LogHighlights/TraceIdField.tsx:12`、`pages/TraceDetailsV3/SpanDetailsPanel.tsx:234` | 只需拼 URL：`/trace/{id}`、`/logs/logs-explorer?compositeQuery=&startTime=&endTime=` |  |
| 6 | URL 状态（查询 / 视图 / 列 / 当前日志 / 时间窗） | `constants/query.ts:1`、`hooks/useUrlQueryData.ts:7`、`hooks/queryBuilder/useShareBuilderUrl.ts:15` | 序列化 + 回读，无后端改动 |  |
| 7 | 空态 / 错误态 / 已取消 三态区分 | `container/LogsExplorerList/index.tsx:349`、`container/NoLogs`、`container/EmptyLogsSearch`、`container/LogsError/LogsError.tsx:10` | 条件渲染 |  |
| 8 | 列表稳定排序（timestamp + id 双键） | `container/LogsExplorerViews/explorerUtils.ts:152`、`hooks/queryBuilder/useGetQueryRange.ts:45` | 只改请求里的 `order` |  |
| 9 | span 详情字段白名单 + 折叠展示 | `pages/TraceDetailsV3/utils.ts:61`、`:94`、`SpanDetailsPanel.tsx:323` | `pick()` + 树组件 |  |
| 10 | span 高亮字段条（service / status / trace id / kind / status message） | `pages/TraceDetailsV3/SpanDetailsPanel/config.tsx:15` | 静态配置 |  |
| 11 | 服务列表宽表（p99 / errorRate / callRate + 排序 + 名称过滤） | `container/ServiceApplication/Columns/{ServiceColumn.ts:9,ColumnContants.ts:1}` | 一个接口 + 表格 |  |

### 第二档：中复杂度（需要分页/虚拟化/聚合口径设计，单项 2–5 天）

| # | 能力 | 参考实现 | 关键难点 | 我们现状 |
| --- | --- | --- | --- | --- |
| 12 | 日志列表虚拟滚动 + offset 无限加载 + limit 截断 | `container/LogsExplorerList/index.tsx:265`、`container/LogsExplorerViews/index.tsx:229`、`:116`、`lib/newQueryBuilder/getPaginationQueryData.ts:20` | 累计数组与请求页码的一致性；`logs.length >= limit` 停止；翻页窗口固定 |  |
| 13 | 频率图（按 severity 堆叠 + 拖选改时间窗 + 与列表联动） | `container/LogsExplorerViews/explorerUtils.ts:27`、`container/LogsExplorerChart/index.tsx:45`、`utils.ts:65` | 需要「同一查询降维成 count/groupBy」的第二条请求；图表色板按语义固定 |  |
| 14 | 日志行上下文（前后各 10 行 + 每次 +10 + 可编辑 filter） | `container/LogsContextList/{configs.ts:3,utils.ts:31}`、`ContextView/ContextLogRenderer.tsx:57`、`container/LogsExplorerContext/useInitialQuery.ts:10`、`utils.ts:20` | id 游标 + 双向 asc/desc 请求 + resource 自动过滤去噪 |  |
| 15 | 表格（聚合）视图 + 列描述符驱动表头 | `container/LogsExplorerTable/index.tsx:13`、`types/api/v5/queryRange.ts:385` | 后端返回 `ColumnDescriptor` 才能动态生成列 |  |
| 16 | 链路列表（span 行 / root span 行 两种视图 + 服务端分页 / 无限滚动） | `container/TracesExplorer/ListView/index.tsx:88`、`useListViewInfiniteQuery.ts:29`、`TracesView/index.tsx:44`、`TracesTable/useTracesTablePagination.ts:23` | offset/limit 契约 + 空 `selectFields` 拿全字段 + 动态列 |  |
| 17 | 瀑布图（树 + 时间轴 + 甘特条 + 展开折叠 + 虚拟化） | `pages/TraceDetailsV3/TraceWaterfall/TraceWaterfallStates/Success/Success.tsx:504`、`:762`、`:410`、`TraceWaterfall/utils.ts:14`、`components/TimelineV3/TimelineV3.tsx:24` | 需要后端返回 DFS 前序 + `level`/`has_children`/绝对 timestamp |  |
| 18 | span 详情侧栏（Overview / Events / Logs 三 tab + 可切换 dock 形态） | `SpanDetailsPanel/SpanDetailsPanel.tsx:321`、`:430`、`constants.ts:21`、`hooks/useSpanDetailVariant.ts:13` | 面板形态与选中态（URL `spanId`）联动 |  |
| 19 | span 关联日志（trace_id+span_id 三阶段 + 区分本 span 日志） | `SpanDetailsPanel/SpanLogs/useSpanContextLogs.ts:111`、`constants.ts:18`、`:60` | 三/四次请求的时序与合并顺序；`staleTime` |  |
| 20 | 按属性/耗时过滤 span（表达式 → 命中 span id → 高亮/淡化） | `TraceWaterfallStates/Success/Filters/Filters.tsx:35`、`:78`、`Filters/constants.ts:5` | 需要「对该 trace 再跑一次 raw 查询」的能力 |  |
| 21 | 服务概览图表（Latency p50/p90/p99、Error %、Rate ops/s） | `MetricsPageQueries/OverviewQueries.ts:34`、`:244`、`:299`、`Tabs/Overview/ServiceOverview.tsx:60` | 三条查询 + 一条公式查询；指标名/口径要对齐 |  |
| 22 | APM 图表点击/拖选下钻到链路页 | `container/MetricsApplication/Tabs/util.ts:86`、`:56` | 把「时间点 + service 过滤」编码成 explorer 的 compositeQuery |  |
| 23 | Saved Views（保存/列表/恢复/脏检查） | `container/SavedViews/hooks/useSavedViewsList.ts:8`、`useSavedViewActions.ts:52`、`utils/toSavedViewSpec.ts:54`、`utils/getSavedViewQuery.ts:9`、`utils/hasUnsavedViewChanges.ts:50` | 需要服务端存一份「查询 + 视图 + 列 + display」快照 |  |

### 第三档：高复杂度（新依赖 / 新协议 / 强后端配合，单项 1–3 周）

| # | 能力 | 参考实现 | 难点 | 我们现状 |
| --- | --- | --- | --- | --- |
| 24 | 表达式查询语言 + 自动补全线（字段名 → 操作符 → 字段值，含最近搜索/示例） | `components/QueryBuilderV2/QueryV2/QuerySearch/QuerySearch.tsx`（1892 行）、`hooks/querySuggestions/*`、`api/querySuggestions/getKeySuggestions.ts:15` | 词法/上下文判定 + 两类建议接口 + 键盘交互；直接决定查询区体验 |  |
| 25 | Live tail（SSE + 心跳 + 重连 + 批量合并 + 暂停/恢复） | `providers/EventSource.tsx:131`、`container/LiveLogs/LiveLogsContainer/index.tsx:96`、`:150`、`constants/liveTail.ts:1` | 新协议（SSE）、连接生命周期、批量渲染性能 |  |
| 26 | Flamegraph（canvas + Web Worker 布局 + 缩放平移 + 采样提示） | `pages/TraceDetailsV3/TraceFlamegraph/TraceFlamegraph.tsx:72`、`computeVisualLayout.ts:104`、`constants.ts:32`、`:38` | 另需 `/api/v3/traces/{id}/flamegraph`；渲染与交互成本极高 |  |
| 27 | 大 trace 窗口化（uncollapsedSpans 参数 + 上下哨兵翻页） | `pages/TraceDetailsV3/TraceDetailsOverview/TraceDetailsOverview.tsx:167`、`:182`、`TraceWaterfall/hooks/useBoundaryPagination.ts:30`、`api/trace/getTraceV4.tsx:12` | 后端要支持「按展开状态返回可见窗口」的语义 |  |
| 28 | span 分析面板（exec-time% / span count 聚合）与 span 百分位 | `SpanDetailsPanel/AnalyticsPanel/AnalyticsPanel.tsx:46`、`SpanPercentile/useSpanPercentile.ts:59` | 两个新接口 + 聚合语义 |  |
| 29 | APM DB Call / External tab + Apdex 阈值 | `Tabs/DBCall.tsx:91`、`Tabs/External.tsx:85`、`MetricsPageQueries/DBCallQueries.ts:20`、`ExternalQueries.ts:31`、`constant.ts:30` | 依赖 `signoz_db_latency_*` / `signoz_external_call_*` 指标存在 |  |
| 30 | 服务拓扑图 | `modules/Servicemap/Map.tsx:9`、`utils.ts:35`、`store/actions/serviceMap.ts:36` | 新接口 `/dependency_graph` + 图渲染库 |  |

**建议排期顺序**：1 → 2 → 3 → 6 → 8 → 12 → 13 → 16 → 17 → 18 → 21；其余按产品优先级插入。即「先让日志列表与链路瀑布图真实可用，再补查询语言与流式能力」。

---

## 6. 明确的「不适用项」与「未验证项」

### 6.1 不建议照搬（与我们的目标无直接关系 / 成本收益差）

| 项 | 位置 | 原因 |
| --- | --- | --- |
| AI Assistant 页面动作 | `pages/LogsExplorer/index.tsx:129`、`pages/TracesExplorer/index.tsx:148` | 依赖 license feature + 页面动作框架，日志页的 save view 动作仍是 stub（`console.info`） |
| Thread / AI 观测视图 | `pages/TraceDetailsV3/TraceDetailsThread/*`、`SpanAIMessages/*`、`AIThreadMessage/*` | LLM 会话专用，非通用链路 |
| 多查询 / 公式 / TraceOperator / PromQL / ClickHouse 编辑器 | `components/QueryBuilderV2/QueryBuilderV2.tsx:105`、`container/QueryBuilder/rawQueryEditors/*`、`QueryV2/TraceOperator/*` | 一期日志与链路列表用不到 |
| 旧版查询构建器与旧过滤输入 | `container/QueryBuilder/components/*`、`container/QueryBuilder/filters/QueryBuilderSearchV2/*` | 已被 `QueryBuilderV2 + QuerySearch` 取代，属于待淘汰代码 |
| dashboard widget 框架 | `container/WidgetCard/*`、`container/ExplorerActions/*` | 与「explorer 转 dashboard/告警」强绑定 |
| 用户偏好云同步 | `providers/preferences/*`、`container/OptionsMenu/useOptionsMenu.ts:63` | 一期用 localStorage 足够 |
| force-graph 拓扑 | `modules/Servicemap/Map.tsx:1`（`@ts-nocheck`） | 代码质量与依赖都不划算 |

### 6.2 未验证项（不要当成事实）

- `GET /api/v1/traces/{traceID}/aggregations` 通过 GET 携带 body（`hooks/trace/useGetTraceAggregations.tsx:28` 传 `{aggregations}` 给生成客户端的第二个参数）——生成客户端如何编码该参数**未验证**。
- waterfall 接口 `startTimestampMillis/endTimestampMillis` 的「相对毫秒 vs 绝对毫秒」在代码里是**启发式修正**（`api/trace/getTraceV4.tsx:54`），真实后端语义**未验证**。
- `totalSpansCount` 与「已返回 span 数」的关系决定是否进入前端全量模式（`TraceDetailsOverview.tsx:167`），大 trace 下后端是否会截断返回**未验证**。
- Live tail 的 `event.data` 是否恒为单条日志（`LiveLogsContainer/index.tsx:120` 直接 `JSON.parse` 成一条）**未验证**；批量格式未知。
- `panelTypes` 用 `JSON.parse` 解析（`useGetPanelTypesQueryParam.ts:14`），即 URL 里形如 `panelTypes=LIST` 会解析失败——实际写入值来自 `PANEL_TYPES` 枚举（**未验证**枚举值本身是否带引号）。
- 服务 `p99` 单位：`ServiceColumn.ts:32` 对非 span-metric 数据做 `value/1e6`，说明后端返回 ns；我们的后端单位需另定。
- `ErrorLogs`（任务中提到的目录）在本快照不存在，仅有 `container/LogsError`（错误兜底页）。

### 6.3 对我们后端的最小要求（从上述实现反推）

1. **一个统一查询端点**（4.1），支持 `raw / time_series / scalar` 三种 requestType，`raw` 必须支持 `limit/offset` 与多字段 `order`。
2. **raw 列表响应**必须给出行的 `timestamp`（绝对毫秒或 ISO）与 `data` 扁平字段，且 `data` 内保留 `attributes` / `resource`（前端据此做列与详情）。
3. **trace 详情**需要一个接口同时返回 `spans[]`（DFS 前序 + `level` + `has_children` + `parent_span_id` + `duration_nano` + 绝对 `timestamp`）、`startTimestampMillis/endTimestampMillis`、`totalSpansCount/totalErrorSpansCount`。
4. **日志上下文**用 `id` 游标（`<` / `>`）+ 时间窗即可覆盖「前后各 N 行」与「span 关联日志」两种场景，无需专门接口。
5. **服务层**至少需要 `/services`（宽表）与 `/service/top_level_operations`；APM 图表若复用统一查询端点，则只需保证聚合 + 公式查询可用。
