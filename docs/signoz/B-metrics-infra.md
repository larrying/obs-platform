# SigNoz 指标探索器 / 基础设施监控 / 仪表盘 / 告警 源码级拆解（用于重写我们的 mock 页面）

- 源码根：`/tmp/refs/signoz/frontend/src`（commit `7e9a1f4`）
- 阅读方式：路由（`constants/routes.ts`）→ 页面（`pages/*`）→ container → components → hooks → `api/`（含 `api/generated/services/*` 的 OpenAPI 生成 hooks）
- 标注约定：行号为该文件内真实行号（逐文件 `grep -n` 核对）；拿不准的地方显式写 `未验证`
- 表格最后一列「我们现状」按要求留空，由主会话填写
- **本快照的重要事实**：指标探索器、基础设施、仪表盘 V2、告警都已迁到 `api/generated/services/*`（openapi 生成）的 hook/fetcher；旧 `api/v1/*` 手写客户端只残留在少数页面。重写时直接对齐生成层的端点与 DTO 最省事

---

## 0. 模块 / 路由 / 目录总览

| 能力 | 路由 | 页面入口（文件:行） | 核心 container | 我们现状 |
| --- | --- | --- | --- | --- |
| 指标 Summary（目录/列表/热力图） | `/metrics-explorer/summary` | `constants/routes.ts:69`；`pages/MetricsExplorer/MetricsExplorerPage.tsx:21`、`:38`、`:41` | `container/MetricsExplorer/Summary` |  |
| 指标 Explorer（查询+图表） | `/metrics-explorer/explorer` | `constants/routes.ts:70`；`pages/MetricsExplorer/constants.tsx:28` | `container/MetricsExplorer/Explorer` |  |
| Volume Control（指标体积控制） | `/metrics-explorer/volume-control` | `constants/routes.ts:71`；`pages/MetricsExplorer/constants.tsx:39`（feature gate 决定 tab 是否出现，`MetricsExplorerPage.tsx:22`） | `container/MetricsExplorer/VolumeControl/components/VolumeControlTab` |  |
| Meter（摄入量 breakdown）/ Meter Explorer | `/meter`、`/meter/explorer` | `constants/routes.ts:76`、`:77`；`pages/MeterExplorer/constants.tsx:12`、`:23` | `container/MeterExplorer/Breakdown`、`container/MeterExplorer/Explorer` |  |
| 基础设施 Hosts | `/infrastructure-monitoring/hosts` | `constants/routes.ts:65`；`pages/InfrastructureMonitoring/InfrastructureMonitoringPage.tsx:12`、`constants.tsx:19` | `container/InfraMonitoringHostsV2` |  |
| 基础设施 Kubernetes | `/infrastructure-monitoring/kubernetes?category=<entity>` | `constants/routes.ts:66`；`pages/InfrastructureMonitoring/constants.tsx:32`（默认 `category=containers`） | `container/InfraMonitoringK8sV2` |  |
| 仪表盘列表 | `/dashboard` | `constants/routes.ts:16`；`pages/DashboardsListPage/DashboardsListPage.tsx` | `pages/DashboardsListPage/components/*` |  |
| 仪表盘详情（V2 布局） | `/dashboard/:dashboardId` | `constants/routes.ts:17`；`pages/DashboardPage/DashboardPage.tsx:18` | `pages/DashboardPage/DashboardContainer` |  |
| 面板编辑器（整页路由） | `/dashboard/:dashboardId/panel/:panelId` | `constants/routes.ts:18`；`pages/DashboardPage/PanelEditorPage/PanelEditorPage.tsx:38` | `DashboardContainer/PanelEditor` |  |
| 告警列表 / 触发历史 | `/alerts?tab=AlertRules` | `constants/routes.ts:20`；`pages/AlertList/types.ts:1` | `container/ListAlertRules` |  |
| 新建告警（选型→表单） | `/alerts/new` | `constants/routes.ts:21`；`container/CreateAlertRule/index.tsx:25` | `container/CreateAlertRule` + `container/CreateAlert` |  |
| 编辑告警 | `/alerts/edit?ruleId=` | `constants/routes.ts:19`；`pages/EditRules/index.tsx:28` | `container/EditAlert` |  |
| 告警概览 | `/alerts/overview?ruleId=` | `constants/routes.ts:23` | `pages/AlertDetails` |  |

**跨模块共用骨架（值得整体照搬）**

- 模块内 Tab 一律用 `components/RouteTab` + `TabRoutes`（`pages/MetricsExplorer/MetricsExplorerPage.tsx:41`、`pages/InfrastructureMonitoring/InfrastructureMonitoringPage.tsx:14`），tab 即路由，无本地 tab state。
- 查询状态只存全局 QueryBuilder + URL（`useShareBuilderUrl` / `redirectWithQueryBuilderData`）；页面 mount 时若无 URL 查询就写默认查询（`container/InfraMonitoringK8sV2/Base/DefaultQueryRedirect.tsx:14`、`pages/MetricsExplorer/MetricsExplorerPage.tsx:38`）。
- 列表页统一三件套：左侧 `QuickFilters`（属性筛选）+ 右侧 TanStack 表格（服务端分页/排序/groupBy）+ 详情抽屉（URL 驱动）。

---

## 1. 指标探索器

### 1.1 页面骨架与 tab

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 三个 tab 定义 | `pages/MetricsExplorer/constants.tsx:17`（Summary）、`:28`（Explorer）、`:39`（Volume Control） | 每个 tab = `{Component: Loadable(...), name, route, key}` |  |
| tab 可见性 | `pages/MetricsExplorer/MetricsExplorerPage.tsx:22` | `useVolumeControlFeatureGate()` → 仅 Cloud/Enterprise self-host 且 feature flag `ENABLE_METRICS_REDUCTION` 打开时出现（`hooks/metricsExplorer/useVolumeControlFeatureGate.ts:18`、`:24`） |  |
| 默认查询（LIST 类型） | `pages/MetricsExplorer/MetricsExplorerPage.tsx:28`、`:38` | `updateAllQueriesOperators(initialQueriesMap[METRICS], PANEL_TYPES.LIST, METRICS)` + `useShareBuilderUrl` |  |
| Explorer tab 特例样式 | `MetricsExplorerPage.tsx:43` | `is-explorer-tab` class |  |

### 1.2 `container/MetricsExplorer/Summary/*`（指标列表 / 目录，逐文件）

| 文件 | 职责（文件:行） | 要点 | 我们现状 |
| --- | --- | --- | --- |
| `Summary.tsx`（464 行） | 组合页：搜索条 + 热力图 + 列表 + 两个抽屉（`Summary.tsx:52` 默认排序、`:123` stats 请求体、`:143` treemap 请求体、`:280` `openMetricDetails`、`:315` `openInspectModal`、`:378` 渲染树） | 时间来自 redux `globalTime`（`:92`）；`minTime/maxTime` 纳秒 → 毫秒（`:125`、`:147` `convertNanoToMilliseconds`） |  |
| `MetricsSearch.tsx`（76 行） | 顶部搜索条：只暴露「Where」语句编辑器 + Run Query + 时间选择（`:38`） | `QuerySearch`（CodeMirror）+ `RunQueryBtn` + `DateTimeSelectionV2`；`saveRecentQueryByExpression` |  |
| `MetricsTable.tsx`（142 行） | 列表视图（`MetricsTable.tsx:85` `data-testid="metrics-table"`） | antd Table；服务端排序（`:28` `handleTableChange`，`samples`/`timeseries` 可排）；分页 `:123`；行点击开详情（`:131`），带修饰键 = 新标签页 |  |
| `MetricsTreemap.tsx`（235 行） | 热力图（`@visx/hierarchy` Treemap + `d3-hierarchy`）；左上角 Samples/Time Series 切换 | 数据源 `container/MetricsExplorer/Summary/constants.ts:8` `TREEMAP_VIEW_OPTIONS`；尺寸常量 `:16` |  |
| `MetricTypeViewRenderer.tsx`（76 行） | 指标类型徽标（icon + 颜色 + 文案） | 五种类型各自 icon/color 映射（`:19`~`:44`）；文案表 `Summary/constants.ts:21` |  |
| `MetricNameSearch.tsx`（250 行） | 列头里的「指标名搜索」（其实是往 filter 表达式里追加 clause） | 基于 `useListMetrics` + `Filter` 表达式拼装 |  |
| `utils.tsx`（243 行） | 列定义 `getMetricsTableColumns`（`:16`）、数字格式化 `formatNumberIntoHumanReadableFormat`（`:91` K/M/B + `+`）、treemap 数据转换 `transformTreemapData`（`:172`）、颜色分档 | 列：METRIC / DESCRIPTION / TYPE / UNIT / SAMPLES / TIME SERIES（`utils.tsx:30`、`:39`、`:55`、`:61`、`:66`、`:72`） |  |
| `types.ts` | 组件 props 与行数据类型（`MetricsListItemRowData`） | — |  |
| `usePageSize.ts` | 每页条数持久化到 localStorage（key 前缀 `k8s-<key>-page-size`，`:18`） | 默认 10（`Summary/constants.ts:6`） |  |
| `__tests__/*` | 单测 | — |  |

**实现要点**

- 单位展示走「统一单位」映射：`getUniversalNameFromMetricUnit(metric.unit)`（`Summary/utils.tsx:138`、`:139`），不是直接显示 OTel 原始单位。
- 指标类型枚举来自生成 DTO `MetrictypesTypeDTO`：`sum / gauge / histogram / summary / exponentialhistogram`（`api/generated/services/sigNoz.schemas.ts`，用在 `Summary/MetricTypeViewRenderer.tsx:19`）。
- 搜索/筛选是「字符串表达式」而非结构化条件数组：`handleFilterChange` 同时写回 QueryBuilder（`convertExpressionToFilters`）与本地 state（`Summary.tsx:231`~`:264`）。
- 三个 URL 参数驱动抽屉状态（`Summary/constants.ts:29`~`:31`）：`isMetricDetailsOpen` / `isInspectModalOpen` / `selectedMetricName` —— 因此详情可分享、可新标签页打开（`Summary.tsx:289` `openInNewTab`）。

### 1.3 `container/MetricsExplorer/Explorer/*`（查询构建 + 图表）

| 文件 | 职责（文件:行） | 要点 | 我们现状 |
| --- | --- | --- | --- |
| `Explorer.tsx`（377 行） | Explorer 页：QuickFilters 侧栏 + 1 chart/query 开关 + QueryBuilderV2 + 图表区（`:295` 布局、`:339` QueryBuilderV2） | `config={{ initialDataSource: METRICS, queryVariant:'static' }}`、`panelType=PANEL_TYPES.TIME_SERIES`、`showFunctions={false}`（`:339`~`:342`） |  |
| `TimeSeries.tsx`（361 行） | 图表区：多查询并行 `useQueries` + `GetMetricQueryRange`（`:114`）、单位选择器（`:220`）、`ExplorerActions`（`:345`） | 请求体走 v5 `query_range`（见 §5）；duration 类指标自动转 ms（`:62` `isValidToConvertToMs` + `convertDataValueToMs`） |  |
| `utils.tsx`（113 行） | `splitQueryIntoOneChartPerQuery`（`:16`）、`useGetMetrics`（`:68` 并发拉多个 metric metadata）、`getMetricUnits`（`:92`）、`buildUpdateMetricYAxisUnitPayload`（`:100`） | 拆分规则：每个 queryData 一张图；公式各一张图（其余 queryData 置 `disabled`） |  |
| `EmptyMetricsSearch.tsx` | 「未选指标」空态 | — |  |
| `types.ts` | props 契约 |  |  |
| `__tests__/*` | 单测（含 `testUtils.ts`） |  |  |

**实现要点（查询构建）**

- **聚合函数**：UI 只给「时间聚合 + 空间聚合」的组合语义（不是摊平的 30 个函数）。来源 `constants/queryBuilderOperators.ts`：
  - `metricAggregateOperatorOptions`（`:8` 起）：count/count_distinct/sum/avg/max/min/p05…p99、rate、sum_rate/avg_rate/max_rate/min_rate、rate_sum/avg/min/max、hist_quantile_50/75/90/95/99。
  - 按指标类型收窄：`metricsOperatorsByType = { Sum: metricsSumAggregateOperatorOptions, Gauge: metricsGaugeAggregateOperatorOptions }`（`constants/queryBuilder.ts:73`）；Sum = `rate|increase`（`queryBuilderOperators.ts:412`），Gauge = `latest|sum|avg|min|max|count|count_distinct`（`:426`）。
  - 空间聚合按类型：`metricsSum/Gauge/Histogram/BucketHistogram/Unknown(Space)AggregateOperatorOptions`（`:460`、`:482`、`:504`、`:536`、`:585`）；桶型面板（heatmap/distribution）只给 `count`，注释在 `:531`。
  - 时间聚合：`metricsEmptyTimeAggregateOperatorOptions`（空，用于 histogram）、`metricsUnknownTimeAggregateOperatorOptions`（`:551`）。
- **分组**：`container/QueryBuilder/filters/GroupByFilter/GroupByFilter.tsx`（旧版）、新版走 `components/QueryBuilderV2/QueryV2/QueryAddOns/*`；指标 groupBy 键来自 `useInfraMonitoringGroupByData` → `useGetFieldsKeys`（K8s 侧复用了同一套字段建议 API）。
- **公式**：`container/QueryBuilder/components/Formula/Formula.tsx:26`，上限 `MAX_FORMULAS = 20`、`MAX_QUERIES = 26`（`constants/queryBuilder.ts:47`~`:48`），公式名 `F1..F20`（`:59`）。指标页开启 1 chart/query 时公式单独成图（`Explorer/utils.tsx:43`）。
- **单位**：
  - 图表自动取「唯一单位」：所有查询 metric metadata 单位一致 → 自动设 y 轴单位；不一致 → 清空并强制 1 chart/query（`Explorer.tsx:118`~`:167`、`:95`）。
  - 指标无单位时显示单位选择器 + 「设为该指标单位」按钮，写回 metric metadata（`TimeSeries.tsx:178`~`:213`、`Explorer/utils.tsx:100`）。
  - 单位字典：`components/YAxisUnitSelector`（`YAxisSource.EXPLORER`）、`mapMetricUnitToUniversalUnit`、`getUniversalNameFromMetricUnit`。
- **1 chart/query**：URL 参数 `isOneChartPerQueryEnabled`（`Explorer.tsx:44`、`:106`、`:174`）；单位不一致时被禁用并强制开启（`:150`~`:160`、tooltip 文案 `:272`）。

**图表类型与图例**

| 能力 | SigNoz 实现（文件:行） | 说明 | 我们现状 |
| --- | --- | --- | --- |
| 指标 Explorer 图表类型 | `Explorer.tsx:339`（`panelType=TIME_SERIES`）、`TimeSeries.tsx:334`（`TimeSeriesView`） | 固定折线图，**没有**图表类型切换器；切换只发生在 panel type 层（Explorer 页写死） |  |
| 图表组件 | `container/TimeSeriesView/TimeSeriesView.tsx:72` | 内层 uPlot；props 见 `:332`~`:357`（`data/yAxisUnit/isLoading/isError/dataSource/stackBarChart/allowExport/headerActions`） |  |
| 图例（legend） | `TimeSeriesView.tsx:238`~`:245`（`enhancedLegend: true`、`legendPosition = LegendPosition.BOTTOM`）；`lib/uPlotLib/getUplotChartOptions.ts:232`~`:259` | 图例标签来自 `getLegend(series, query, getLabelName(...))`（`:235`~`:243`）；高度/每行个数/滚动条按面板尺寸与序列数自适应（`container/WidgetCard/Panels/enhancedLegend.ts`）；图例滚动位置记忆（`TimeSeriesView.tsx:111`、`:506`） |  |
| 图例统计（min/max/avg/last 等数值） | — | **本快照的指标探索器/时间序列视图里没有「图例统计数值」实现**（未发现 `legendStats` 之类代码；uPlot 图例只显示 series 标签与光标处的值，见 `lib/uPlotLib/getUplotChartOptions.ts:484` 起的 `.u-legend` 处理）。若我们 mock 里有 avg/min/max 图例，需要在本地实现（`未验证` uPlot 插件层是否已有可复用的统计 hook） |  |
| 拖选缩放 | `TimeSeriesView` 内部 `onDragSelect`；值得参考同类实现 `container/InfraMonitoringK8sV2/EntityDetailsUtils/EntityMetrics/configBuilder.ts:30`（`onDragSelect` 注入 uPlot builder） |  |  |
| 导出 | `ExplorerActions` 内的导出入口 + `TimeSeriesView` 的 `allowExport`（`TimeSeries.tsx:334`~`:349`） |  |  |

### 1.4 `container/MetricsExplorer/Inspect/*`（指标探针/拆解）

| 文件 | 职责（文件:行） | 要点 | 我们现状 |
| --- | --- | --- | --- |
| `Inspect.tsx`（364 行） | 抽屉容器（`:36`），组合 Stepper + GraphView + QueryBuilder + TableView；`useGetMetricMetadata`（`:51`） | 只有 **gauge** 类型启用（`Inspect/utils.ts:17` `isInspectEnabled`） |  |
| `Stepper.tsx`（138 行） | 三步流程指示 | `InspectionStep = TIME_AGGREGATION(1) / SPACE_AGGREGATION(2) / COMPLETED(3)`（`Inspect/types.ts:136`） |  |
| `MetricTimeAggregation.tsx`（106 行） | 「AGGREGATE BY TIME」：对齐方式 + 间隔秒数 | 选项 `TIME_AGGREGATION_OPTIONS`（`Inspect/constants.ts:30`）：latest/sum/avg/min/max/count |  |
| `MetricSpaceAggregation.tsx`（81 行） | 「AGGREGATE BY LABELS」：空间聚合 + 多选 label | 选项 `SPACE_AGGREGATION_OPTIONS`（`Inspect/constants.ts:40`）：Sum by/Min by/Max by/Avg by；枚举 `SpaceAggregationOptions`（`Inspect/types.ts:107`） |  |
| `MetricFilters.tsx`（68 行） | 过滤表达式输入 |  |  |
| `MetricNameSearch.tsx`（51 行） | 切换要探的指标 |  |  |
| `QueryBuilder.tsx`（85 行） | 显式展示「当前等价查询」 |  |  |
| `GraphView.tsx`（283 行）/ `TableView.tsx`（149 行） | 图 / 表两种视图 | `GraphPopoverOptions`（`Inspect/types.ts`）驱动 popover / expanded view |  |
| `ExpandedView.tsx`（481 行）/ `HoverPopover.tsx` / `GraphPopover.tsx` | 展开大图 + 悬浮明细 |  |  |
| `useInspectMetrics.ts`（~200 行） | 数据请求 + reducer | 请求只带 `{metricName,start,end,filter}`（`useInspectMetrics.ts:120`~`:130`，DTO 见 `api/generated/services/sigNoz.schemas.ts:11376`：时间窗上限 30 分钟、最多 50 条 series）；**时间/空间聚合是前端算的**（`Inspect/utils.ts:49` `applyTimeAggregation`、`:139` `applySpaceAggregation`） |  |
| `utils.ts` | 聚合/点击定位/格式化（`:49`、`:139`、`:225` `getSeriesIndexFromPixel`、`:260` `onGraphClick`、`:420` `onGraphHover`） |  |  |
| `constants.ts` | 类型→颜色/icon 映射（`:11`、`:21`）、聚合选项、文档链接（`:77`、`:80`） |  |  |
| `__tests__/*` | 每个组件都有对应用例 |  |  |

### 1.5 `container/MetricsExplorer/MetricDetails/*`（指标详情抽屉：元数据/属性/关联资产）

| 文件 | 职责（文件:行） | 要点 | 我们现状 |
| --- | --- | --- | --- |
| `MetricDetails.tsx`（217 行） | 右侧抽屉（`:138` Drawer，宽 60%）：Highlights → DashboardsAndAlertsPopover → Metadata → VolumeControlSection → AllAttributes（`:194`~`:210`） | 头部两个动作：Open in Explorer（`:162`，`:80` `goToMetricsExplorerwithSelectedMetric`）、Inspect（`:165`，仅 gauge） |  |
| `Highlights.tsx`（189 行） | 顶部指标概览：activeTimeSeries / totalTimeSeries / lastReceived | `useGetMetricHighlights`（`:23`）；时间格式化 `DATE_TIME_FORMATS.DASH_DATETIME_UTC` |  |
| `Metadata.tsx`（442 行） | 元数据表 + 编辑（type/temporality/unit/description/isMonotonic） | metadata 由父组件以 prop 传入（读取在 `MetricDetails.tsx:48`）；写入 `useUpdateMetricMetadata`（`:59`）；可选项表 `MetricDetails/constants.ts:14`（temporality: delta/cumulative）、`:28`（type 五种） |  |
| `AllAttributes.tsx`（365 行） | 属性表（带值计数/复制/搜索） | `useGetMetricAttributes`（`:52`，参数 `{metricName,start,end}` DTO 见 `sigNoz.schemas.ts:17383`）；点击属性 → 以该属性为 groupBy 打开 Explorer（`:65` `goToMetricsExplorerwithAppliedSpaceAggregation`） |  |
| `AllAttributesValue.tsx`（252 行） | 属性取值 popover（前 5 个 + 展开） | `INITIAL_VISIBLE_COUNT = 5`（`:10`） |  |
| `DashboardsAndAlertsPopover.tsx`（193 行） | 「该指标被哪些 dashboard / alert 引用」 | `useGetMetricAlerts`（`:27`）+ `useGetMetricDashboardsV2`（`:42`）；按 dashboardId 去重（`:52`~`:60`）；点击 alert → `ROUTES.ALERT_OVERVIEW?ruleId=`（`:80`），dashboard → `/dashboard/:id`（`:105`） |  |
| `MetricDetailsErrorState.tsx` | 错误兜底 |  |  |
| `utils.tsx`（232 行） | `formatTimestampToReadableDate`（`:15`）、`formatNumberToCompactFormat`（`:53`）、`determineIsMonotonic`（`:63`）、**`getMetricDetailsQuery`（`:85`，指标类型→默认聚合的映射表）**、`transformMetricMetadata`（`:199`）、`transformUpdateMetricMetadataRequest`（`:216`） | `getMetricDetailsQuery` 是最值得抄的一段：sum(单调)→`rate/sum`；sum(累计且非单调)→`avg/avg`；gauge→`avg/avg`；summary→`noop/sum`；histogram→`noop/p90`（`:104`~`:141`） |  |
| `types.ts` / `constants.ts` | props / 文案与选项 |  |  |

### 1.6 `container/MetricsExplorer/VolumeControl/*`（指标体积削减规则）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 规则表格 / 搜索 / 排序 / 分页 | `components/VolumeControlTab/VolumeControlTab.tsx:31`~`:40`（默认 `orderBy=ingested_volume, order=desc`） | `useListMetricReductionRules` / `useGetMetricReductionRuleStats` |  |
| 规则配置抽屉 | `components/VolumeControlConfigDrawer/VolumeControlConfigDrawer.tsx`；子件 `ImpactPanel`、`LabelSelector`、`ModeSelector`、`RelatedAssetsWarning` | 模式枚举 `RuleMode = 'all' \| 'include' \| 'exclude'`（`VolumeControl/types.ts:1`）；匹配类型 `MetricreductionruletypesMatchTypeDTO` |  |
| 规则体量趋势图 | `components/VolumeControlChart/VolumeControlChart.tsx:4` | `GET /api/v2/metric_reduction_rules/timeseries` |  |
| 单指标区块（在 MetricDetails 内） | `components/VolumeControlSection/VolumeControlSection.tsx:4` | `useListMetricReductionRules` |  |
| 权限门禁 | `hooks/metricsExplorer/useVolumeControlFeatureGate.ts:24`、`:27` | 需 Cloud/Enterprise + flag；写操作需 ADMIN |  |

> 结论：Volume Control ≠ 指标浏览，它是「指标体积/基数削减规则」管理。若我们一期不做降采样/降基数，可整块跳过。

### 1.7 `container/MetricsExplorer` 其它目录

| 目录 | 职责（文件:行） | 说明 | 我们现状 |
| --- | --- | --- | --- |
| `MetricsLoading/` | 整屏 loading（`MetricsLoading.tsx`） | Summary 首屏加载态 |  |
| `events.ts` | 埋点枚举（`:4`~`:23`） | 17 个事件名 + key 枚举（`:26`~`:47`），可直接作为我们的埋点清单 |  |
| `pages/MetricsExplorer/aiActions.ts`（201 行） | AI Assistant 页面动作（run query / add filter / save view） | 未被 `Explorer.tsx` 直接引用，走 `usePageActions('metrics-explorer', aiActions)`（`Explorer.tsx:237`） |  |

### 1.8 `container/MeterExplorer/*`（成本/用量 Meter）

| 文件 | 职责（文件:行） | 要点 | 我们现状 |
| --- | --- | --- | --- |
| `pages/MeterExplorer/MeterExplorerPage.tsx:10` / `constants.tsx:12`、`:23` | 两个 tab：Meter（`/meter`）+ Explorer（`/meter/explorer`） | — |  |
| `Explorer/Explorer.tsx`（~200 行） | 查询区 + 图表 + QuickFilters（`SavedviewtypesSourceDTO.meter`） | 默认面板 `PANEL_TYPES.BAR`（`:50`）；`updateAllQueriesOperators(..., 'meter')`，即 `source='meter'` 过滤指标（`constants/queryBuilder.ts:233` `initialQueryMeterWithType`） |  |
| `Explorer/TimeSeries.tsx` | 图表（`lib/visualization/charts/BarChart`，`:145`） | 配置 `configBuilder.ts:30` `buildMeterChartConfig` |  |
| `Explorer/useTimeSeriesQueries.ts` / `useTimeSeriesTimeManagement.ts` | 查询/时间管理 |  |  |
| `Breakdown/BreakDown.tsx`（~150 行） | 「Meter」tab：按 Total/Logs/Traces/Metrics 分组的摄入量卡片（`:49`~`:85`） | 卡片是**硬编码的 widget 定义**（`Breakdown/graphs.ts:29` `getWidgetQueryBuilder` + `:80` 起逐个定义），指标名形如 `signoz.meter.log.count`、`signoz.meter.span.size`、`signoz.meter.metric.datapoint.count` |  |
| `events.ts` | 埋点（含 `AddToDashboardClicked`，`:21`） |  |  |

> 注意：`BreakDown` 里的卡片用 `container/WidgetCard/Card`（旧版 widget 卡片）渲染，不是 V2 panel 体系。

### 1.9 `container/QueryBuilder` 里与指标相关的部分

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 查询构建器外壳（现役） | `components/QueryBuilderV2/QueryBuilderV2.tsx:30`；props 见 `container/QueryBuilder/QueryBuilder.interfaces.ts:15`（`:16` `config`、`:17` `panelType`、`:26` `isRawQuery`、`:29` `showFunctions`…） | `config.queryVariant: 'static' \| 'dropdown'`（`:7`~`:13`） |  |
| 单条指标查询编辑块 | `components/QueryBuilderV2/QueryV2/QueryV2.tsx`（`QBEntityOptions` + `QuerySearch` + `QueryAggregation` + `QueryAddOns`） | 聚合、步长、GroupBy、Having、OrderBy、Legend 全在此 |  |
| 指标名选择器 | `container/QueryBuilder/filters/MetricNameSelector/MetricNameSelector.tsx:79`（组件起点）、策略注释 `:45`~`:77` | `useListMetrics`（`GET /api/v2/metrics`，参数 `start/end/limit/searchText/source`，见 `sigNoz.schemas.ts:17331`）；选中后用 `toAttributeType(type,isMonotonic,temporality)` 反推聚合类型（`:34`） |  |
| 聚合函数下拉（旧组件仍被引用） | `container/QueryBuilder/components/SpaceAggregationOptions/SpaceAggregationOptions.tsx:14` | `panelType !== VALUE && qbVersion === 'v2'` 时标签追加「 By」（`:37`） |  |
| 公式 | `container/QueryBuilder/components/Formula/Formula.tsx:26` | 见 §1.3 |  |
| GroupBy | `container/QueryBuilder/filters/GroupByFilter/GroupByFilter.tsx` |  |  |
| 单位 | `container/QueryBuilder/filters/BuilderUnitsFilter/BuilderUnits.tsx`、`components/YAxisUnitSelector/*` | `YAxisSource.EXPLORER` / `DASHBOARD` 区分上下文 |  |
| OrderBy | `container/QueryBuilder/filters/OrderByFilter/OrderByFilter.tsx` | 标量面板才显示 |  |
| 面板类型判定 | `components/QueryBuilderV2/QueryV2/panelTypes.ts:4`（`SCALAR_PANEL_TYPES` = table/scatter/pie/value/geo_map/top_list） | 决定是否走 limit/orderBy/reduceTo |  |
| 表达式 ⇄ 结构化 filter | `components/QueryBuilderV2/utils.ts`（`convertExpressionToFilters` / `formatValueForExpression`） | 全仓库复用 |  |

### 1.10 「Add to dashboard / Add to alert」跳转链路（跨模块，必须实现）

| 步骤 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 图表头部动作 | `container/ExplorerActions/ExplorerActions.tsx:8`（CreateAlertButton + AddToDashboardButton）；指标页在 `container/MetricsExplorer/Explorer/TimeSeries.tsx:345` 挂载 | `sourcePage = ExplorerActionsSource.METRICS_EXPLORER`（`ExplorerActions/utils.ts:17`）；`panelType=TIME_SERIES`；`isOneChartPerQuery` |  |
| 按钮与埋点 | `container/ExplorerActions/AddToDashboardButton.tsx:38`（open）、`:53`（handleExport）、`:85`（tooltip） | 事件名映射 `ExplorerActions/utils.ts:24`~`:48`；指标专用 payload `:59`~`:62` |  |
| 选 dashboard 弹窗 | `container/ExportPanel/ExportPanelContainer.tsx:31`（注释即设计说明）、`:86`（标题 "Add to dashboard"） | 列表来自 `hooks/dashboard/useExportDashboards.ts:41` → `useListDashboardsForUserV2({limit:1000, query:"name CONTAINS '<term>'"})`（服务端搜索，`:32` 转 DSL，去抖 300ms `:7`） |  |
| 新建 dashboard 并导出 | `ExportPanelContainer.tsx:53` `useCreateExportDashboard` | 回调 `onExport(dashboard, true)` |  |
| 生成跳转链接 | `hooks/dashboard/useGetExportToDashboardLink.ts:17` → `pages/DashboardPage/DashboardContainer/PanelEditor/newPanelRoute.ts:63` `buildExportPanelLink` | URL：`/dashboard/:id/panel/new?panelKind=<kind>&layoutIndex=…&compositeQuery=<double-encoded Query JSON>`（`:78`~`:82`） |  |
| panelKind 推导 | `Panels/types/panelKind.ts:20` `PANEL_KIND_TO_PANEL_TYPE`（反向表 `:51`）；无对应 V2 kind 时返回 `null`，调用方放弃跳转（`newPanelRoute.ts:72`） |  |  |
| Create alert 跳转 | `container/ExplorerActions/CreateAlertButton.tsx`（同层） | 目标 `/alerts/new?...`，见 §4.2 |  |

**可直接借鉴**：不做「后端导出面板」API，而是「前端把 Query 序列化进 URL，落到面板编辑器再转换」——省一个后端接口，且编辑器能继续复用同一份 Query。

**坑（注释里写明）**：`compositeQuery` 必须二次 `encodeURIComponent`，因为 `useGetCompositeQueryParam` 会解码两次，单次编码会让 `ILIKE 'Inf%'` 这类含 `%` 的表达式在第二次解码时炸掉（`newPanelRoute.ts:57`~`:61`）。

---

## 2. 基础设施监控

### 2.1 页面骨架

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 两个 tab | `pages/InfrastructureMonitoring/InfrastructureMonitoringPage.tsx:12`、`constants.tsx:19`（Hosts）、`:30`（Kubernetes） | K8s tab 的 route 带默认 `category=containers`（`:39`） |  |
| K8s 分类常量 | `container/InfraMonitoringK8sV2/constants.ts:138`（`InfraMonitoringEntity` 11 个）、`:172`（`K8sCategories`）、`:187`（`DEFAULT_K8S_CATEGORY = containers`） | entity: hosts/pods/nodes/namespaces/clusters/deployments/statefulsets/daemonsets/containers/jobs/volumes |  |
| 视图 tab 枚举 | `constants.ts:152` `VIEWS`：metrics/logs/traces/containers/processes/events/pod_metrics/overview；`VIEW_TYPES`（`:163`）是其在用子集 |  |  |
| 属性 key 常量 | `constants.ts:13` 起 `INFRA_MONITORING_ATTR_KEYS`（`:12` TODO 注明「后端还没生成 openapi」） | `host.name`、`k8s.cluster.name`、`k8s.node.name`、`k8s.pod.name`、`k8s.container.name`、`k8s.deployment.name`… |  |
| 指标 namespace（QuickFilters 用） | `METRIC_NAMESPACE_BY_ENTITY`（`constants.ts`，Hosts 页 `Hosts.tsx:229` 使用） | 每个 entity 对应一个指标 namespace，用于拉字段建议 |  |

### 2.2 Hosts（主机列表 / 筛选 / 详情）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 列表数据源 | `container/InfraMonitoringHostsV2/Hosts.tsx:78`（列表）、`:137`（详情单条） | `listHosts(POST /api/v2/infra_monitoring/hosts)`，body：`{start,end,limit,offset,filter:{expression,filterByStatus},groupBy,orderBy}`（`Hosts.tsx:78`~`:105`；DTO `sigNoz.schemas.ts:10388`） |  |
| 响应形态 | `Hosts.tsx:107`~`:112` | `type === grouped_list \| list`；`records/total/endTimeBeforeRetention/warning` |  |
| 左侧 QuickFilters | `Hosts.tsx:227`、`InfraMonitoringHostsV2/utils.tsx:73` `getHostsQuickFiltersConfig()` | 3 个 checkbox 过滤：Host Name（`host.name`）、OS Type（`os.type`）、Environment（`deployment.environment`）；聚合参考指标 `namespace.cpu.load_average.15m` |  |
| 状态过滤 | `Hosts.tsx:250`（`<StatusFilter />`）、`StatusFilter.tsx:22` | `active / inactive`（DTO `InframonitoringtypesHostStatusDTO`） |  |
| 列表容器 | `Hosts.tsx:248` `<K8sBaseList>` | 与 K8s 共用（见 §2.3） |  |
| 列定义 | `InfraMonitoringHostsV2/table.config.tsx:84` `hostColumnsConfig` | 7 列：`hostGroup`（分组首列，可展开，`:86`）、`host.name`（Hostname，`:102`）、`status`（`:122`）、`cpu`（`:166`）、`memory`（`:195`，文案 "Memory Usage (WSS)"）、`disk_usage`（`:226`）、`wait`（`:256`，IOWait%）、`load15`（`:283`，Load Avg 15min） |  |
| 数值列渲染 | `table.config.tsx:166`~`:300`；`components/EntityProgressBar.tsx`、`EntityProgressThresholds.tsx` | 进度条 + 阈值分级（`EntityProgressBar.utils.ts` `getProgressColorForPercent`）；`-1` 是「无数据」哨兵，用 `ValidateColumnValueWrapper` 显示 `-` |  |
| Hostname 缺失提示 | `InfraMonitoringHostsV2/utils.tsx:17` `HostnameCell` | 空 hostName → 警告 icon + 文档链接（`:14`） |  |
| 详情抽屉 | `Hosts.tsx:261` `<K8sBaseDetails>` | `metadataConfig = hostDetailsMetadataConfig`（`constants.tsx:21`：STATUS / OPERATING SYSTEM / CPU USAGE / MEMORY USAGE）、`entityWidgetInfo = hostWidgetInfo`（来自 `container/LogDetailedView/InfraMetrics/constants.ts`）、`tabsConfig = { showEvents: false }`（`Hosts.tsx:272`~`:274`） |  |
| 行点击 / 展开 | `K8sBaseList.tsx:317` | 行点击 → 写 URL `selectedItem`；分组模式下点展开 |  |

### 2.3 Kubernetes（视图层级与列表机制）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 分类（资源类型）切换 | `InfraMonitoringK8s.tsx:118` `categories`（容器/Pod/Node/Namespace/Cluster/Deployment/DaemonSet/StatefulSet/Volume）、`:189` `handleCategorySelect` | 切换时：**保留可携带的过滤条件**（`carryOverListFilters`，`Base/relations.ts:294`）+ 重置 orderBy/groupBy/page/selectedItem/各状态过滤（`:205`~`:216`） |  |
| 分类 → 组件 | `InfraMonitoringK8s.tsx:344` `<K8sDynamicList>` → `Base/K8sDynamicList.tsx` → `Base/entity.registry.ts:29` `entityRegistry` → 各 `*/entity.config.ts` | 注册表把「列表配置 + 详情配置」绑定到一个 category（`Base/entity.config.types.ts:15` `K8sEntityConfig`） |  |
| 列表通用容器 | `Base/K8sBaseList.tsx:124`（groupBy）、`:223`（请求 body）、`:497`/`:535`（表格）、`K8sTableToolbar.tsx`、`K8sPaginationWarning.tsx` | 服务端 groupBy：每行可能是「分组行」，用 `K8sExpandedRow` 展开子行（`:384`~`:415`）；列显示/顺序持久化 key `k8s-<entity>-columns`（`:134`） |  |
| 列表请求统一形态 | 每个 entity 的 `entity.config.ts`，例如 `Pods/entity.config.ts:29`（`listPods`）、`:77`（详情 `listPods` limit 1） | body 与 Hosts 同构；Pod 额外 `filterByPodStatus`、Node 用 `filterByNodeReadiness`、Container 用 `filterByContainerStatus`（`Base/types.ts:20`~`:28`） |  |
| 状态过滤（Pod/Node/Container） | `Base/components/EntityStatusFilter/EntityStatusFilter.tsx`、`statusFilterOptions.ts:49`（POD）、`:55`（CONTAINER）、`:62`（NODE_READINESS） | Pod 状态 19 个（`sigNoz.schemas.ts:9233`：pending/running/failed/unknown/crashloopbackoff/imagepullbackoff/errimagepull/cr…/oomkilled/completed/error/evicted/nodelost…，`no_data` 被前端剔除，`hooks.ts:240`）；Node：`ready/not_ready`（`:9228`）；Container：`running/waiting/terminated/crashloopbackoff/…`（`:9548`） |  |
| 分组列 | `Base/K8sGroupCell.tsx`、`Base/EntityGroupHeader.tsx`、`components/GroupedStatusCounts.tsx` | 分组行内展示「按状态的计数」（如 Pod 分组行的 running/pending/failed 计数） |  |
| 列表列（各 entity，`id` 汇总） | Pods `table.config.tsx:51/94/126/152/176/200/228/255/279/307/334/358/374/390`；Nodes `:41/82/134/159/175/199/223/247`；Namespaces `:45/86/101/128/152`；Clusters `:41/82/122/149/173/197/221`；Deployments `:51/96/112/137/166/195/223/248/277/305/330/355`；StatefulSets `:51/96/112/140/169/198/226/252/281/309/335/360`；DaemonSets `:52/95/111/139/178/207/235/261/290/318/343/368/393/418`；Jobs `:46/89/105/131/162/191/219/244/273/301/326/351/376/401`；Volumes `:46/87/102/126/150/174/198/222`；Containers `:79/118/137/152/170/198/223/247/271/292/316/340/361/385/409/430/446/462` | 共同骨架：`<entity>Group`（分组列，pin left）→ 关键属性列 → 状态/计数列 → `cpu_request`/`cpu_limit`/`cpu`/`memory_request`/`memory_limit`/`memory`（进度条）→ 归属列（namespace/node/cluster/deployment） |  |
| 列个性化 | `Base/useInfraMonitoringTablePreferencesStore.ts`、`Base/ColumnHeader.tsx`（带 tooltip + 文档链接）、`Base/useLogEventForColumnCustomized.ts` | 用户改列 → 埋点 |  |

**K8s「层级」到底怎么切**：SigNoz **不是**树形 drill-down，而是「左侧资源类型按钮 + 右侧该类型的平铺列表 + groupBy 折叠行 + 详情抽屉跳转到相关资源」。层级关系仅体现在：

1. 列表默认按该资源自身维度（Pod 列表列出所有 pod）。
2. 详情抽屉内的「Overview」tab 列出相关资源（见 §2.5）。
3. `relations.ts` 定义实体间主键与可过滤键，用于「从 A 跳到 B」时携带过滤条件（`Base/relations.ts:14` `PRIMARY_KEY`、`:39` `FILTERABLE_KEYS`、`:171` `getRelatedCategories`、`:294` `carryOverListFilters`）。

### 2.4 详情抽屉（tabs + URL 状态）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 抽屉容器 | `Base/K8sBaseDetails.tsx:63`（URL 参数）、`:97`（单条实体查询）、`:180` 起（复制 ID / 面包屑历史）；`Base/K8sBaseDetailsContent.tsx:250` 起渲染 | 抽屉打开与否只由 URL 决定（`useInfraMonitoringSelectedItemParams`，`hooks.ts:169`） |  |
| URL 参数 | `hooks.ts:156` `selectedItemParamsParsers`、`constants.ts:895` `INFRA_MONITORING_K8S_PARAMS_KEYS` | `category, view, filters, expression, groupBy, orderBy, logFilters, tracesFilters, eventsFilters, hostsFilters, statusFilter, podStatus, selectedItem, selectedItemCategory, selectedItemClusterName, selectedItemNamespaceName, selectedItemContainerName, page, expanded` |  |
| tab 集合 | `Base/K8sBaseDetailsContent.tsx:90`（`validTabs`）、`:285`（ToggleGroup 渲染） | OverView / Metrics / Logs / Traces / Events + `customTabs`；由每个 entity 的 `tabsConfig` 决定（`Base/types.ts:64` `K8sDetailsTabsConfig`）；Hosts 关掉 Events（`Hosts.tsx:272`） |  |
| tab 与 URL 同步 + 校验 | `K8sBaseDetailsContent.tsx:115`~`:126`（非法 view 回落到第一个合法 tab）、`:163` `handleTabChange`（切 tab 清空 log/trace/event 过滤器） |  |  |
| 时间选择 | `EntityDetailsUtils/EntityDateTimeSelector/EntityDateTimeSelector.tsx` + `useEntityDetailsTime.ts` | 详情页独立时间窗（秒级） |  |
| 元数据区块 | `K8sBaseDetailsContent.tsx:252`~`:265`（`metadataConfig.map` → `EntityMetadataItem`） | 每 entity 一个 `*DetailsMetadataConfig`（如 `Hosts/constants.tsx:21`、`Pods/constants.ts`、`Nodes/constants.ts`） |  |
| 计数区块（集群里有多少 pod/node…） | `K8sBaseDetailsContent.tsx:267`（`countsConfig` + `EntityCountsSection`） | `Base/components/EntityCountsSection/EntityCountsSection.tsx`；点击计数 → 切到对应资源 |  |
| 抽屉内导航栈 | `Base/useDrawerHistoryStore.ts`、`useDrawerLifecycleStore.ts`、`usePrimeEntityDetails.ts:20` | 从抽屉里点相关资源时先「预热」query cache 再切 URL，避免 loading 闪烁 |  |
| 指标 tab | `EntityDetailsUtils/EntityMetrics/EntityMetrics.tsx:56`~`:74`（按 `entityWidgetInfo` 并发查询）、`:206` 起渲染 | 每个 entity 声明一组 widget（标题 + y 轴单位 + 文档链接 + 描述），如 `Pods/constants.ts:66` `podWidgetInfo`（CPU/Memory/Request-Limit/By-Container…） |  |
| 指标图表构建 | `EntityDetailsUtils/EntityMetrics/configBuilder.ts:30` `buildEntityMetricsChartConfig` | 直接用 `UPlotConfigBuilder`（新 uPlot V2 体系），未复用旧 `getUplotChartOptions` |  |
| 指标明细表 | `EntityDetailsUtils/EntityMetrics/MetricsTable.tsx` | 与图联动的表 |  |
| 日志 tab | `EntityDetailsUtils/EntityLogs/EntityLogs.tsx`、`hooks.ts:11` `useInfiniteEntityLogs` | 走 v5 `query_range`（`GetMetricQueryRange`）+ 无限滚动；初始表达式由 entity 提供（如 `hostInitialLogTracesExpression`，`Hosts/constants.tsx:88`） |  |
| 链路 tab | `EntityDetailsUtils/EntityTraces/EntityTraces.tsx`、`hooks.ts`、`traceListColumns.tsx` | 同上，traces 视图列 |  |
| 事件 tab | `EntityDetailsUtils/EntityEvents/EntityEvents.tsx`、`hooks.ts` | 依赖 `k8s.object.kind` / `k8s.object.name`（`constants.ts:127`） |  |

### 2.5 「相关指标 / 日志 / 链路」入口

| 入口 | SigNoz 实现（文件:行） | 行为 | 我们现状 |
| --- | --- | --- | --- |
| Overview tab（相关资源表） | `EntityDetailsUtils/EntityOverview/EntityOverview.tsx`、`useRelatedEntities.ts:42`（分页 10 条）、`RelatedEntitiesTable.tsx`、`ScopeChip.tsx` | 根据 `relations.ts` 推断「可跳转的相关类型」（如 Pod → Container / Deployment / Node），点击后在同一抽屉内切换（保留导航栈） |  |
| 指标 tab 内「open in explorer」类动作 | `EntityMetrics/ChartHeader.tsx`（含文档链接 `docPath`）、`EntityMetrics/ChartTooltipFooter.tsx`、`EntityDetailsUtils/events.ts` | 图表 header 的文档链接；部分 entity 有 custom tab（`customTabs`，`Base/types.ts:112`） |  |
| 日志 tab → Logs Explorer | `K8sBaseDetailsContent.tsx:174` `handleExplorePagesRedirect`、`:196`~`:220` | 新标签打开 `/logs/logs-explorer`，URL 带 `compositeQuery`（NOOP 聚合 + 过滤表达式）+ 相对/绝对时间；埋点 `logInfraExplorerNavigatedEvent` |  |
| 链路 tab → Traces Explorer | `K8sBaseDetailsContent.tsx:221`~`:245` | 同上，`/traces-explorer`，`TracesAggregatorOperator.NOOP` |  |
| 列表页的 QuickFilter 值 → 资源 | `Base/relations.ts:202` `buildRelatedFilterClauses`、`:226` `buildRelatedFilterExpression` | 把「当前 scope 的键值」拼成目标资源的过滤表达式 |  |
| Pod 专属的容器指标 tab | `EntityDetailsUtils/createPodMetricsTab.tsx` | 在 Pod 详情里插入「container 维度」的指标 tab |  |

---

## 3. 仪表盘（V2）

> 本快照**没有** `container/ListOfDashboard`，也**没有** `components/Dashboard*` 系列目录（旧 V1 已删除/改名）。实际实现：
> - 列表：`pages/DashboardsListPage/*`
> - 详情/编辑：`pages/DashboardPage/*`（V2 `spec.layouts + spec.panels + spec.variables` 模型）

### 3.1 页面结构

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 详情页壳 | `pages/DashboardPage/DashboardPage.tsx:18`、`DashboardContainer/index.tsx` | 取数 `useDashboardFetch`（`:21`）；`withAuthZPage` 权限包装（`:78`） |  |
| 页面工具条 | `DashboardContainer/DashboardPageToolbar/index.tsx`、`DashboardActions/DashboardActions.tsx`、`DashboardInfo/DashboardInfo.tsx` | 标题/标签/编辑锁/JSON 编辑抽屉/设置抽屉/分享 |  |
| 布局渲染 | `DashboardContainer/PanelsAndSectionsLayout/index.tsx:26` | `layouts: DashboardtypesLayoutDTO[]` + `panels: Record<id, PanelDTO>`；`layoutsToSections`（`:41`）把 layout 拍平成 sections；`isSectioned`（`:48`）= 是否存在带标题的 layout |  |
| 面板容器 | `PanelsAndSectionsLayout/Panel/PanelBody/*`、`PanelHeader/*`、`PanelStatus/*`、`PanelActionsMenu/*`、`DrilldownMenu/*` | 面板 chrome 统一，kind 只负责 body |  |
| 「View 大图」 | `PanelsAndSectionsLayout/Panel/hooks/useViewPanel.ts`、`ViewPanelModal/*` | 由 URL `expandedWidgetId` 驱动，全仪表盘只挂一个 modal（`index.tsx:31`~`:37` 注释） |  |
| 面板编辑器 | `DashboardContainer/PanelEditor/*`（`ConfigPane/*`、`PanelEditorLayout/*`、`PreviewPane/*`、`ListColumnsEditor/*`、`Header/*`） | 整页路由 `/dashboard/:id/panel/:panelId`；新面板 `panelId=new` + `panelKind` |  |
| 面板类型选择 | `PanelsAndSectionsLayout/Panel/PanelTypeSelectionModal/*`（`PanelTypeBrowser`/`PanelTypePreview`/`PanelTypeTile`） | 选项来自 `PANEL_OPTIONS` |  |

### 3.2 Widget / 面板类型枚举（两套词表必须对照）

| 词表 | 定义（文件:行） | 取值 | 我们现状 |
| --- | --- | --- | --- |
| `PANEL_TYPES`（查询/告警/探索器通用） | `constants/queryBuilder.ts:261` | `graph, value, table, list, trace, bar, area, scatter, pie, histogram, heatmap, distribution, geo_map, top_list, text, EMPTY_WIDGET` |  |
| `DashboardtypesPanelPluginKindDTO`（V2 面板 kind，生成） | `api/generated/services/sigNoz.schemas.ts:8657` | `signoz/TimeSeriesPanel, BarChartPanel, AreaChartPanel, NumberPanel, PieChartPanel, TablePanel, HistogramPanel, ListPanel, TextPanel, HeatmapPanel, ScatterPlotPanel, GeoMapPanel, TopListPanel, DistributionPanel` |  |
| 双向映射 | `Panels/types/panelKind.ts:20`（kind→type）、`:51`（type→kind，部分） | `trace`/`EMPTY_WIDGET` 没有 V2 kind |  |
| 注册表（UI 顺序） | `Panels/registry.ts:25` `PANELS`、`:49` `PANEL_OPTIONS`、`:65` `getPanelDefinition` | 顺序：TimeSeries, Number, Table, Bar, Area, Pie, Scatter, GeoMap, TopList, Histogram, Heatmap, Distribution, List, Text |  |
| 未知 kind 兜底 | `kinds/UnsupportedPanel/definition.ts`、`registry.ts:56` `isPanelKindSupported` | 新版写入的 kind 在老客户端 → 渲染 unsupported，不发查询 |  |

### 3.3 每种 widget 的配置项（`sections`）

**配置的分层**：`Panels/types/panelDefinition.ts`
- `PanelDefinitionBase`（`:80`）：`kind / displayName / icon / isRetired / sections / actions`
- `QueryPanelDefinition`（`:124`）：`mode:'query'` + `Renderer` + `EditorPane` + `supportedQueryTypesKindMap` + `queryBuilderFields` + `queryCapabilities` + `syncedQueryBuilderFields` + `getDataWarning` + `reconcileWithQueries`
- `StaticPanelDefinition`（`:158`）：`mode:'static'`，只吃自己的 plugin spec（Text 用）
- 动作能力 `PanelActionCapabilities`（`:40`）：`view / edit / clone / download{csv,png,svg} / createAlert / search / drilldown`

**section 枚举**（`Panels/types/sections.ts:68` `SectionKind`）：`formatting, axes, legend, chartAppearance, buckets, visualization, thresholds, contextLinks, columns, presentation, headerOptions, dimensions, scatterAxes, distributionAxes, location, appearance`

**阈值变体**（`sections.ts:99` `ThresholdVariant`）：`label`（折线/柱状：值+颜色+标签）、`comparison`（数值卡：跨运算符重着色）、`table`（按列比较）、`color`（地理图，无 format）

**示例：Time Series 的配置项**（`kinds/TimeSeriesPanel/sections.ts:8`）

| section | 具体 controls | 我们现状 |
| --- | --- | --- |
| Visualization | `switchPanelKind`（图谱类型切换）、`timePreference`、`fillSpans` |  |
| Formatting | `unit`、`decimals` |  |
| Axes | `minMax`、`logScale` |  |
| Legend | `position`、`colors`（`resolveTimeSeriesLegendSeries` 解析可着色序列） |  |
| ChartAppearance | `lineStyle`、`lineInterpolation`、`fillMode`、`showPoints`、`spanGaps` |  |
| Thresholds | `variant: LABEL` |  |
| ContextLinks | 面板级 `spec.links`（数据链接/钻取） |  |

其余 kind 的 section 组合见各自 `sections.ts`（`BarChartPanel`、`AreaChartPanel`、`NumberPanel`、`PieChartPanel`、`TablePanel`、`HistogramPanel`、`ListPanel`、`HeatmapPanel`、`DistributionPanel`、`ScatterPlotPanel`、`GeoMapPanel`、`TopListPanel`、`TextPanel` 同目录）。

**编辑器控件库**（`PanelEditor/ConfigPane/controls/*`）：`ConfigSelect / ConfigMultiSelect / ConfigSwitch / ConfigSlider / ConfigRangeSlider / ConfigNumberInput / ConfigRangeInput / ConfigTiles / ColorSwatches / LegendColors / ConfigInlineField / ConfigFieldRow / AlignmentGrid`。做我们自己的面板编辑器时，这套控件命名可以直接照搬。

**spec 的读写切片**：`sections.ts:118` 起注释说明「每个 section ↔ `spec.plugin.spec.<key>` 的一个切片；`contextLinks` 例外，落在 `spec.links`」。

### 3.4 变量（Variables）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 变量种类 | `DashboardSettings/Variables/variableAdapters.ts:22`（`dtoToFormModel`）、`:39`（Text 分支）、`:56` 起（Query/Custom/Dynamic 三插件）、`variableFormModel.ts` | 生成枚举：`signoz/DynamicVariable`（`sigNoz.schemas.ts:7959`）、`signoz/QueryVariable`（`:7996`）、`signoz/CustomVariable`（`:8023`）、`TextVariable`（`:8114`） |  |
| 变量 DTO 形态 | `sigNoz.schemas.ts:8089`~`8150` | 外层 `{kind}: TextVariable / ListVariable`；list 变量 `spec.plugin.kind` ∈ Query/Custom/Dynamic；公共 `display{name,description}`、`allowMultiple`、`allowAllValue`、`sort`、`defaultValue` |  |
| 变量编辑器 | `DashboardSettings/Variables/VariableForm/*` + `components/VariableInfoForm`、`VariableRow`、`VariablesList`、`NoVariablesCard` | 表单模型 `variableFormModel.ts`（`VARIABLE_SORT_DISABLED` 等） |  |
| 保存/联动 patch | `hooks/useSaveVariables.ts`、`utils/variablePatchOps.ts`、`applyVariableToPanelsPatch.ts`、`variableImpactPatch.ts`、`variableCycleDetection.ts`、`variableUsages.ts`、`VariableImpactDialog/*` | 保存变量时同步改写引用它的面板 query（并检测循环引用） |  |
| 变量选择条（顶栏） | `DashboardContainer/VariablesBar/*`（`VariableSelector/*`、`hooks/*`、`utils/*`） | URL 存变量选择值；`useSeedVariableSelection` 初始化 |  |
| 变量插值 | `Panels/utils/interpolateVariables.ts`、`providers/Dashboard/store/dynamicVariableSuggestions.ts` | QueryBuilder 内用 `[[var]]`/`$var` 形态，`未验证` 具体语法边界（`interpolateVariables.ts` 是唯一入口） |  |

### 3.5 布局模型

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| layout 数据结构 | `DashboardtypesLayoutDTO`（`sigNoz.schemas.ts`）；使用处 `PanelsAndSectionsLayout/index.tsx:21`（props 声明） | `layouts[]` + `panels{}`；`layoutsToSections` 拍平 |  |
| 栅格 | `react-grid-layout` + `react-resizable`（`PanelsAndSectionsLayout/index.tsx:17` 引入 css） | section 内为栅格布局；section 可排序（`Section/SectionList.tsx`、`SectionDragPreview`） |  |
| section 操作 | `Section/SectionHeader/*`、`SectionActionsMenu/*`、`DraftSection/*` | 新建/重命名/排序/删除 section |  |
| 面板操作 | `Panel/PanelActionsMenu/*`（移动/复制/删除）、`PanelTypeSelectionModal/components/AddPanelSplitButton` | 动作能力见 `PanelActionCapabilities` |  |
| 编辑态与脏检查 | `DashboardContainer/hooks/useDashboardEditContext.tsx`、`components/DashboardChangedDialog`、`optimistic/*`、`patchOps.ts` | 乐观更新 + JSON Patch（`PATCH /api/v2/dashboards/:id`） |  |
| JSON 编辑器 | `DashboardPageToolbar/JsonEditorDrawer/*`（含 `dashboardToUpdatable.ts`、`danglingPanels.ts`） | 直接编辑 dashboard JSON，保存前做 dangling 检查 |  |

### 3.6 仪表盘列表页（替代 `container/ListOfDashboard`）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 列表取数 | `components/DashboardsList/DashboardsList.tsx:150`（params）、`:167`（`useListDashboardsForUserV2`） | `{query, sort, order, limit, offset}`（DTO 说明见 `sigNoz.schemas.ts:16852`：filter DSL 支持 `name/description/created_at/updated_at/created_by/locked` + tag 键；sort ∈ `updated_at/created_at/name`；limit 默认 20、上限 200） |  |
| 内置视图（views） | `pages/DashboardsListPage/list.config.ts:14`（DSL 语法表）、`:42`（`mine`）、`:56`（`pinned`）、`:68`（`recent`）、`:86`（`all`）、`:93`（`locked`） | 视图 id 同时是 URL `view` 参数；`DEFAULT_DASHBOARD_VIEW='all'`（`:112`） |  |
| 过滤 DSL | `list.config.ts:14` `DASHBOARDS_DSL_GRAMMAR`（`components/ListFilter/dsl/filterQuery.ts` 的 `clause`） | 固定字段仅 `name/description/created_by/created_at/updated_at/locked`；其它键按 tag 处理 |  |
| 行组件 | `components/DashboardRow/DashboardRow.tsx`、`DashboardRowTags/*`、`ActionsPopover/*` | 行内展示名称/标签/更新时间/作者/锁定状态 |  |
| 新建弹窗 | `components/NewDashboardModal/*`（Blank / Import JSON / Templates 三 tab，`NewDashboardModal.tsx:18`） |  |  |
| 列表工具条 | `components/ListHeader/*`、`DashboardsFilterZone/*`、`hooks/useDashboardsListQueryParams.ts` | 搜索/排序/视图/列显示 |  |

### 3.7 仪表盘 API（生成层）

| 端点 | 方法 | 用途（文件:行） | 我们现状 |
| --- | --- | --- | --- |
| `/api/v2/dashboards` | GET | 列表（`api/generated/services/dashboard/index.ts:830`） |  |
| `/api/v2/dashboards` | POST | 新建（`:927`，`useCreateDashboardV2` `:983`） |  |
| `/api/v2/dashboards/{id}` | GET / PUT / PATCH / DELETE | 详情 / 整体更新 / JSON Patch / 删除（`:1089`/`:1290`/`:1191`/`:1010`） |  |
| `/api/v2/dashboards/{id}/clone` | POST | 克隆（`:1388`） |  |
| `/api/v2/dashboards/{id}/lock` | POST + DELETE | 锁定/解锁（`:1467`、`:1546`） |  |
| `/api/v2/dashboards/{id}/migrate` | POST | V1→V2 迁移（`:1625`） |  |
| `/api/v2/dashboards/namespace/{name}` | GET | 系统内置面板（`:1704`） |  |
| `/api/v2/public/dashboards/{id}` | GET | 公开仪表盘（`:1806`） |  |
| `/api/v2/public/dashboards/{id}/panels/{key}/query_range` | POST | 公开面板取数（`:1910`） |  |
| `/api/v2/users/me/dashboards` | GET | 个人化列表（含 pin，`:2032`） |  |
| `/api/v2/users/me/dashboards/{id}/pins` | POST / DELETE | 置顶（`:2131`、`:2210`） |  |
| `/api/v2/dashboard_views` | GET/POST，`/{id}` PUT/DELETE | 列表页 saved views（`:479`、`:566`、`:731`、`:650`） |  |
| `/api/v1/dashboards/{id}/public` | GET/POST/PUT/DELETE | 公开配置（旧 v1，`:180`/`:283`/`:383`/`:100`） |  |

---

## 4. 告警

### 4.1 告警列表（`container/ListAlertRules`）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 列表取数 | `container/ListAlertRules/useAlertRulesData.ts:30` → `useListRulesV3(params, {keepPreviousData})` | `GET /api/v3/rules`（`api/generated/services/rules/index.ts:1757`）；参数 `ListRulesV3Params`（`{query（DSL）, limit, offset, orderBy…}`） |  |
| 返回字段 | `useAlertRulesData.ts:41`~`:49` | `rules[] / total / labels[] / reservedKeywords` |  |
| 错误分类 | `useAlertRulesData.ts:58`~`:78` | 非法 filter DSL 的错误码单独识别（`RULE_LIST_INVALID_ERROR_CODES`），不当成整页错误 |  |
| 表格列 | `ListAlertRules/table.config.tsx:18` `getAlertRuleColumns` | 必显：`state`（`:23`，Firing/OK/Pending/Disabled 徽标）、`name`（`:49`，`alert`）、`thresholds`（`:66`，严重度徽标数组）、`labels`（`:96`）；默认隐藏：`createdAt`（`:124`）、`createdBy`（`:140`）、`updatedAt`（`:152`）、`updatedBy`（`:168`） |  |
| 状态配色 | `table.config.tsx:11` `STATE_CONFIG` | firing=danger, inactive=success, pending=warning, disabled=secondary |  |
| 视图（内置 + 自定义） | `ListAlertRules/list.config.ts`（`RULE_BUILTIN_VIEWS`、`DEFAULT_RULE_VIEW`）、`useAlertRuleViews.ts`、`useRuleViews.ts` | 与 dashboard 列表同一套 `components/ListViews/*` + `components/TanStackTableView` 骨架 |  |
| 过滤 DSL | `useAlertRulesListFilter.ts`、`useAlertRulesFilterSource.ts` | 服务端 DSL + 标签建议（`labels` from API） |  |
| 页面组合 | `ListAlertRules/index.tsx:55` | `ViewsRail + ListHeaderZone + ListStatusBar + TanStackTable`；分页默认 10（`:53`） |  |
| 顶部 tab | `pages/AlertList/types.ts:1`（`AlertListSubTabs`）、`:7`（`AlertListTabs`：TriggeredAlerts / AlertRules / Configuration / Channels / RoutingPolicies / PlannedDowntime） | `container/CreateAlertRule/index.tsx:79` 也复用这套 tab |  |

### 4.2 新建告警（`CreateAlertRule` → `CreateAlert`）

| 能力 | SigNoz 实现（文件:行） | 关键参数/常量 | 我们现状 |
| --- | --- | --- | --- |
| 两步：先选类型，再填表 | `container/CreateAlertRule/index.tsx:33`（`isTypeSelectionMode`）、`:57`（`handleSelectType`）、`:74`（`<SelectAlertType>`）、`:76`（`<CreateAlert>`） | 选型页写 URL：`ruleType`（`threshold_rule`/`anomaly_rule`）+ `alertType`，再跳 `/alerts/new?...`（`:57`~`:72`） |  |
| 类型选项 | `CreateAlertRule/SelectAlertType/config.ts:6` `getOptionList` | 指标 / 日志 / 链路 / AI 链路（beta）/ 异常（exceptions）；Anomaly（beta）在 feature 打开时插到最前 |  |
| 表单容器 | `container/CreateAlert/CreateAlert.tsx:17` | 结构：`CreateAlertHeader（名称+标签+单位）` → `QuerySection` → `AlertCondition` → `NotificationSettings` → `Footer`；状态集中在 `CreateAlert/context/index.tsx` + `useCreateAlertState()` |  |
| 查询区（4 种查询类型 tab） | `container/FormAlertRules/QuerySection.tsx:32`（组件）、`:63`（metric UI）、`:39`/`:65`（`panelType` 透传） | tab：Query Builder / PromQL / ClickHouse / AI（`EQueryType`）；`QueryBuilderV2` 以 `ALERTS_DATA_SOURCE_MAP[alertType]` 决定数据源（`constants/alerts.ts:5`） |  |
| 查询区默认 query | `FormAlertRules/QuerySection.tsx:373`（`panelType` prop 类型）、`:353`（AI 分支） | `panelType` 由告警类型推导（指标=time series） |  |
| 条件区（阈值/异常切换） | `CreateAlert/AlertCondition/AlertCondition.tsx:39`（`showMultipleTabs`）、`:43`（tabs）、`:60`（切 tab 处理） | Threshold ↔ Anomaly 互切，保留查询；Anomaly 仅 Query Builder 指标查询（`constants.ts:7` 文案） |  |
| 阈值编辑器 | `CreateAlert/AlertCondition/AlertThreshold.tsx:105`（matchType 带 tooltip）、`ThresholdItem.tsx:36`（每行：严重度 label + 值 + 运算符 + 单位 + 通知渠道） | 多阈值行，初始一条 critical（`context/constants.ts:27`） |  |
| 异常编辑器 | `AlertCondition/AnomalyThreshold.tsx`、`useAnomalyFunctionSync.ts` | 算法 `Standard`（`context/constants.ts:162`）、季节性 Hourly/Daily/Weekly（`:166`） |  |
| 评估设置 | `CreateAlert/EvaluationSettings/EvaluationSettings.tsx`、`EvaluationWindowPopover/*`、`EvaluationCadence/*`、`AdvancedOptions.tsx` | 窗口类型 `rolling/cumulative`（`context/constants.ts:116`）；高级项：缺数据告警、最小点数、延迟评估、评估节奏（default/custom/rrule）（`:81`~`:113`） |  |
| 通知设置 | `CreateAlert/NotificationSettings/NotificationSettings.tsx`、`MultipleNotifications.tsx`、`NotificationMessage.tsx` | 分组通知、重复通知（interval + 触发状态）、路由策略开关、消息模板（`context/constants.ts:183` `{{$value}}`/`{{$threshold}}`） |  |
| 保存校验 | `CreateAlert/ruleSaveChecks.ts`、`Footer/useAlertRuleSaveChecks.ts`、`Footer/utils.tsx:38`~`:66` | 每个阈值必须有名/有渠道（除非用路由策略） |  |

**阈值 / 运算符 / 匹配类型 枚举（前端定义，`CreateAlert/context/types.ts`）**

| 枚举 | 取值（文件:行） | UI 文案（`context/constants.ts`） | 我们现状 |
| --- | --- | --- | --- |
| `AlertThresholdOperator` | `above / below / equal / not_equal / above_or_equal / below_or_equal / outside_bounds`（`types.ts:91`~`:99`） | ABOVE / BELOW / EQUAL TO / NOT EQUAL TO / ABOVE OR EQUAL TO / BELOW OR EQUAL TO（`:126`）；异常用 ABOVE/BELOW/ABOVE-BELOW（`:141`） |  |
| `AlertThresholdMatchType` | `at_least_once / all_the_times / on_average / in_total / last`（`types.ts:101`~`:107`） | AT LEAST ONCE / ALL THE TIME / ON AVERAGE / IN TOTAL / LAST（`:147`）；异常去掉 IN TOTAL（`:155`） |  |
| 后端对应枚举 | `RuletypesCompareOperatorDTO`（`sigNoz.schemas.ts:12943`）、`RuletypesMatchTypeDTO`（`:12936`） | 与前端一一对应 |  |
| 阈值 kind | `RuletypesThresholdKindDTO.basic`（`sigNoz.schemas.ts:13585`） | 只有 basic |  |
| 告警类型（后端） | `RuletypesAlertTypeDTO`（`sigNoz.schemas.ts:12929`） | `METRIC_BASED_ALERT / TRACES_BASED_ALERT / LOGS_BASED_ALERT / EXCEPTIONS_BASED_ALERT / AI_TRACES_BASED_ALERT` |  |
| 告警类型（前端） | `types/api/alerts/alertTypes.ts:5` `AlertTypes` | 多一个 `ANOMALY_BASED_ALERT`（后端用 `ruleType=anomaly_rule` + `alertType=METRIC_BASED_ALERT` 表达，见 `CreateAlertRule/index.tsx:59`~`:62`） |  |
| 规则类型 | `RuletypesRuleTypeDTO`（`sigNoz.schemas.ts:13148`） | `threshold_rule / promql_rule / anomaly_rule` |  |

### 4.3 保存 payload（`CreateAlert/Footer/utils.tsx`）

| 片段 | 文件:行 | 说明 | 我们现状 |
| --- | --- | --- | --- |
| 入口 | `Footer/utils.tsx:337` `buildCreateAlertRulePayload` | 按 alertType 分发到 threshold / anomaly 两个 builder |  |
| threshold builder | `:218` | `alert / ruleType / alertType / condition{thresholds{kind:'basic',spec[]}, compositeQuery, selectedQueryName, alertOnAbsent?, absentFor?, requireMinPoints?, requiredNumPoints?} / evaluation / labels / annotations{description,summary} / notificationSettings / schemaVersion='v2alpha1'` |  |
| threshold spec 单项 | `:237`~`:248` | `{name（严重度 label）, target, matchType, op, channels[], targetUnit}` |  |
| anomaly builder | `:302` | 复用 threshold 结果，改 `ruleType=anomaly_rule`、`alertType=METRIC_BASED_ALERT`，target 按 operator 取符号、清空 targetUnit，`condition.seasonality` |  |
| PromQL 规则 | `:271`~`:273` | `query.queryType===PROM` → `ruleType='promql_rule'` |  |
| evaluation | `:120`~`:213` | rolling+custom / currentHour / currentDay / currentMonth（schedule `{minute|hour|day, timezone}`） |  |
| 通知设置 | `:66`~`:86` | `{groupBy[], usePolicy, renotify{enabled,interval,alertStates[]}}` |  |
| DTO 参考 | `types/api/alerts/alertTypes.ts:23` `PostableAlertRuleV2`（与 `RuletypesPostableRuleDTO` 对齐） |  |  |

### 4.4 编辑告警（`container/EditAlert`）

| 能力 | SigNoz 实现（文件:行） | 说明 | 我们现状 |
| --- | --- | --- | --- |
| 编辑页取数 | `pages/EditRules/index.tsx:36` `useGetRuleByID` | `GET /api/v2/rules/{id}`（`rules/index.ts:600`） |  |
| DTO→表单 | `pages/EditRules/index.tsx:97` `fromRuleDTOToPostableRuleV2`（导入在 `:24`）；`container/EditAlert/utils.tsx` `getEditAlertQuery` | 复用创建表单（`EditAlert.tsx:33` 直接渲染 `QuerySection + AlertCondition + NotificationSettings + Footer`） |  |
| 保存 | `CreateAlert/context/index.tsx`（`updateAlertRule`）+ `rules/index.ts:799` | `PUT /api/v2/rules/{id}`（另有 `PATCH` `:700`、`clone` `:897`、`test` `:1674`） |  |

### 4.5 告警 API（生成层，`api/generated/services/rules/index.ts`）

| 端点 | 方法 | 行 | 用途 | 我们现状 |
| --- | --- | --- | --- | --- |
| `/api/v3/rules` | GET | `:1757` | 列表（列表页） |  |
| `/api/v2/rules` | POST | `:438` | 新建 |  |
| `/api/v2/rules/{id}` | GET | `:600` | 详情 |  |
| `/api/v2/rules/{id}` | PUT | `:799` | 更新 |  |
| `/api/v2/rules/{id}` | PATCH | `:700` | 局部更新（启停） |  |
| `/api/v2/rules/{id}` | DELETE | `:521` | 删除 |  |
| `/api/v2/rules/{id}/clone` | POST | `:897` | 克隆 |  |
| `/api/v2/rules/test` | POST | `:1674` | 试跑（`testRule`） |  |
| `/api/v2/rules/{id}/history/*` | GET | `:977`、`:1093`、`:1210`、`:1327`、`:1442`、`:1558` | 历史（filter_keys / filter_values / overall_status / stats / timeline / top_contributors） |  |
| `/api/v2/rule_views` | GET/POST，`/{id}` PUT/DELETE | `:90`、`:177`、`:340`、`:260` | 规则列表 saved views |  |

---

## 5. API 端点总表（按模块）

### 5.1 指标（`api/generated/services/metrics/index.ts`）

| 端点 | 方法 | 行 | 调用方 | 主要参数 | 我们现状 |
| --- | --- | --- | --- | --- | --- |
| `/api/v2/metrics` | GET | `:818`（`listMetrics`，hook `:866` `useListMetrics`） | 指标名选择器 `container/QueryBuilder/filters/MetricNameSelector/MetricNameSelector.tsx:79`、`Summary/MetricNameSearch.tsx` | `start,end,limit(≤5000,默认100),searchText,source('meter')`（`sigNoz.schemas.ts:17331`） |  |
| `/api/v2/metrics/stats` | POST | `:1555`（hook `:1611` `useGetMetricsStats`） | Summary 列表 | `MetricsexplorertypesStatsRequestDTO`（`:11665`）：`start,end,limit(1..5000),offset,orderBy{key.name∈samples|timeseries,direction},filter.expression` |  |
| `/api/v2/metrics/treemap` | POST | `:1638`（hook `:1694` `useGetMetricsTreemap`） | Summary 热力图 | `{limit, treemap, mode, start, end, filter}`（`Summary.tsx:143`） |  |
| `/api/v2/metrics/metadata` | GET | `:1287`（hook `:1338` `useGetMetricMetadata`） | MetricDetails / Inspect / Explorer 单位 | `{metricName}`（`:17433`） |  |
| `/api/v2/metrics/metadata` | POST | `:1385`（hook `:1442` `useUpdateMetricMetadata`） | 编辑元数据 / 保存单位 | `{metricName,type,description,unit,temporality,isMonotonic}` |  |
| `/api/v2/metrics/highlights` | GET | `:1106`（hook `:1157`） | MetricDetails Highlights | `{metricName}` |  |
| `/api/v2/metrics/attributes` | GET | `:1008`（hook `:1059`） | MetricDetails AllAttributes | `{metricName,start,end}`（`:17383`） |  |
| `/api/v2/metrics/alerts` | GET | `:913`（hook `:961`） | MetricDetails 关联告警 | `{metricName}`（`:17367`） |  |
| `/api/v3/metrics/dashboards` | GET | `:1721`（hook `:1772`） | MetricDetails 关联面板 | `{metricName}`（`:18237`） |  |
| `/api/v2/metrics/inspect` | POST | `:1204`（hook `:1260`） | Inspect 抽屉 | `{metricName,start,end,filter}`，时间窗 ≤30min、≤50 series（`:11376`） |  |
| `/api/v2/metrics/onboarding` | GET | `:1466` | 指标接入引导 `未验证` 调用点 | — |  |
| `/api/v2/metric_reduction_rules` | GET/POST | `:90`/`:192` | Volume Control | `ListMetricReductionRulesParams` |  |
| `/api/v2/metric_reduction_rules/{id}` | GET/PUT/DELETE | `:356`/`:463`/`:276` | 规则详情/编辑/删除 | — |  |
| `/api/v2/metric_reduction_rules/preview` | POST | `:562` | 规则影响预览 | — |  |
| `/api/v2/metric_reduction_rules/stats` | GET | `:643` | 规则汇总统计 | — |  |
| `/api/v2/metric_reduction_rules/timeseries` | GET | `:729` | 规则体量曲线 | — |  |

### 5.2 查询（指标图表/详情页图表/日志/链路共用）

| 端点 | 方法 | 文件:行 | 说明 | 我们现状 |
| --- | --- | --- | --- | --- |
| `/api/v5/query_range` | POST | `api/generated/services/querier/index.ts:35`（hook `:91` `useQueryRangeV5`）；手写版 `api/v5/queryRange/getQueryRange.ts:23`（已标 deprecated） | 所有图表/表格/列表查询唯一入口；由 `lib/dashboard/getQueryResults.ts` 的 `GetMetricQueryRange` 统一封装 |  |
| `/api/v5/query_range/preview` | POST | `querier/index.ts:119` | 面板编辑器预览 |  |
| `/api/v5/substitute_vars` | POST | `querier/index.ts:219` | 变量替换预览 |  |
| `/api/v1/fields/keys`、`/fields/values` | GET | `hooks/querySuggestions/useGetQueryKeySuggestions.ts`、`api/querySuggestions/*`、`api/generated/services/fields/index.ts` | QueryBuilder 自动补全、K8s groupBy 建议（`useInfraMonitoringGroupByData.ts:2` `useGetFieldsKeys`） |  |

### 5.3 基础设施（`api/generated/services/inframonitoring/index.ts`，全部 **POST**）

| 端点 | 行 | hook | 我们现状 |
| --- | --- | --- | --- |
| `/api/v2/infra_monitoring/hosts` | `:416` | `useListHosts` `:472`（组件里直接用 fetcher `listHosts`，`Hosts.tsx:78`） |  |
| `/api/v2/infra_monitoring/pods` | `:831` | `useListPods` `:887` |  |
| `/api/v2/infra_monitoring/nodes` | `:748` | `useListNodes` `:804` |  |
| `/api/v2/infra_monitoring/namespaces` | `:665` | `useListNamespaces` `:721` |  |
| `/api/v2/infra_monitoring/clusters` | `:167` | `useListClusters` `:223` |  |
| `/api/v2/infra_monitoring/deployments` | `:333` | `useListDeployments` `:389` |  |
| `/api/v2/infra_monitoring/statefulsets` | `:997` | `useListStatefulSets` `:1053` |  |
| `/api/v2/infra_monitoring/daemonsets` | `:250` | `useListDaemonSets` `:306` |  |
| `/api/v2/infra_monitoring/jobs` | `:499` | `useListJobs` `:555` |  |
| `/api/v2/infra_monitoring/kube_containers` | `:582` | `useListContainers` `:638` |  |
| `/api/v2/infra_monitoring/pvcs` | `:914` | `useListVolumes` `:970` |  |
| `/api/v2/infra_monitoring/checks` | `:77` | 接入自检（`K8sInstrumentationChecksCallout.tsx:16`） |  |

统一 body（以 hosts 为例，`sigNoz.schemas.ts:10388`）：`{start,end,limit,offset,filter{expression,filterByStatus|filterByPodStatus|filterByNodeReadiness|filterByContainerStatus},groupBy[{name}],orderBy{key.name,direction}}`。
统一返回：`{type: 'list'|'grouped_list', records[], total, endTimeBeforeRetention, warning}`。

---

## 6. 与本任务描述不一致 / 需要确认的点

| 任务描述 | 实际源码 | 处理建议 | 我们现状 |
| --- | --- | --- | --- |
| `container/ListOfDashboard` | **不存在**（`grep -rn ListOfDashboard` 无命中） | 用 `pages/DashboardsListPage/*`；旧 V1 仪表盘列表已被 `pages/DashboardsListPage/components/LegacyDashboardDialog` 取代 |  |
| `components/Dashboard*` | **不存在**（`components/` 下无 `Dashboard*` 目录） | V2 面板体系全部在 `pages/DashboardPage/DashboardContainer/Panels/*`；通用图表在 `container/TimeSeriesView`、`lib/visualization`、`container/WidgetCard`（旧卡片，仅 Meter 页仍在用） |  |
| 「widget 类型枚举」 | 有两套：`PANEL_TYPES`（16 值，含 trace/EMPTY_WIDGET）与 `DashboardtypesPanelPluginKindDTO`（14 值，V2 spec） | 我们实现时建议只保留一套对外词表（`PANEL_TYPES`），V2 kind 作为内部持久化值 |  |
| `container/MeterExplorer/*` | 是「成本/用量 Meter」（`source='meter'` 的指标 + 摄入量 breakdown），不是普通指标浏览器 | 若我们没有 cost meter 数据源，此模块可整块跳过 |  |
| `container/MetricsExplorer/VolumeControl/*` | 是「指标体积削减规则」管理，需要 Cloud/Enterprise + flag | 一期可跳过（`feature gate` 已给出干净的开关点） |  |
| 「图表类型」在指标探索器里 | Explorer 固定 `TIME_SERIES`，Summary 只有 treemap + table；**没有**图表类型切换器 | 若我们 mock 里有「切换柱状/饼图」，那属于仪表盘/日志链路页能力，不在指标探索器 |  |
| 「图例统计」 | 未找到 min/max/avg 图例统计实现（`未验证` 是否存在于 uPlot 插件层） | 需产品确认是否必须；如必须，我们自行实现（数据已在 `query_range` 响应里） |  |
| 指标目录（单位/描述/类型）来源 | 全部来自 `POST /api/v2/metrics/stats`（列表）+ `GET /api/v2/metrics/metadata`（详情） | 描述/单位/类型都是**后端存储的指标元数据**，不是从数据点推断 |  |
| 告警「阈值/异常/类型枚举」 | 前端 `AlertTypes` 有 6 值（比后端多 ANOMALY），后端用 `ruleType` 区分 | 我们建模建议：`alertType`（信号）+ `ruleType`（threshold/promql/anomaly）两字段，别混成一个枚举 |  |
| `未验证` | `RULES` 的 v3 列表 filter DSL 语法细节（`ListRulesV3Params.query` 的服务端语义）、`/api/v2/metrics/onboarding` 的用途、变量插值 `[[var]]` 的完整语法 | 需要后端/产品确认 |  |

---

## 7. 分档必做清单（重写我们的指标页 + 基础设施页）

### P0（不做就是空壳，必须有）

1. **统一查询通道**：所有图/表/列表都走一个 `query_range` 封装（对齐 `lib/dashboard/getQueryResults.ts` 的 `GetMetricQueryRange`：Query → v5 payload → 统一 `convertV5ResponseToLegacy`），页面不各写请求。参考 `api/generated/services/querier/index.ts:35`。
2. **指标目录（Summary）**：`stats` + `treemap` 两个接口 + 列表列 `name/description/type/unit/samples/timeseries` + 服务端排序/分页（`Summary.tsx:123`、`Summary/utils.tsx:16`）。
3. **指标元数据抽屉**：`metadata`（读/写）+ `highlights` + `attributes` 三段；「Open in Explorer」用 `getMetricDetailsQuery`（`MetricDetails/utils.tsx:85`）按指标类型给默认聚合。
4. **指标 Explorer 查询区**：指标名选择器（`useListMetrics`，按类型收窄聚合）+ 时间聚合/空间聚合 + groupBy + 公式；单查询一张图 + 「1 chart/query」开关（`Explorer.tsx:319`、`Explorer/utils.tsx:16`）。
5. **单位联动**：所有查询单位一致 → 自动设 y 轴；不一致 → 强制 1 chart/query 且清空单位（`Explorer.tsx:118`）；无单位时允许「保存为该指标单位」（`TimeSeries.tsx:190`）。
6. **主机列表**：`POST /api/v2/infra_monitoring/hosts` + 7 列（hostname/status/cpu/memory/disk/ioWait/load15）+ 状态过滤 + 三个 QuickFilter（host.name/os.type/deployment.environment）（`Hosts.tsx:78`、`table.config.tsx:84`、`InfraMonitoringHostsV2/utils.tsx:73`）。
7. **K8s 一级列表**：至少 containers / pods / nodes / namespaces 四类 + 状态过滤 + 服务端分页排序 + groupBy 折叠行（`InfraMonitoringK8s.tsx:118`、`K8sBaseList.tsx:124`）。
8. **实体详情抽屉（URL 驱动）**：`selectedItem` 系列 URL 参数 + `Metrics` tab（每组 widget 一张图 + 一张明细表）（`hooks.ts:156`、`EntityMetrics.tsx:56`）。
9. **告警列表 + 阈值告警表单**：`/api/v3/rules` 列表（状态/名称/阈值/标签列）；`/api/v2/rules` 创建（threshold + evaluation + notificationSettings，`schemaVersion: 'v2alpha1'`）（`table.config.tsx:23`、`Footer/utils.tsx:218`）。
10. **Add to dashboard**：Query 序列化进面板编辑器 URL（`buildExportPanelLink`），不做后端导出接口（`newPanelRoute.ts:63`）。

### P1（体验/可维护性明显受益）

1. **URL 即状态**：视图、筛选表达式、分页大小、选中实体、抽屉 tab 全部进 URL（指标 3 个参数 `Summary/constants.ts:29`；K8s 一整套 `constants.ts:895`）。否则无法分享/刷新保持。
2. **筛选表达式 ⇄ 结构化条件双向转换**：`convertExpressionToFilters` / `convertFiltersToExpression`，一处实现全站复用。
3. **热力图 + 列表双视图**，点图块和点行都进同一抽屉（`Summary.tsx:280`）。
4. **指标 Inspect 三步拆解**（时间聚合 → 空间聚合 → 结果），gauge 优先（`Inspect/utils.ts:17`）。
5. **K8s 详情「相关资源」Overview tab**：按 `relations.ts` 的主键/可过滤键生成跳转，带历史栈（`relations.ts:14`、`useDrawerHistoryStore.ts`）。
6. **详情页独立时间窗**（列表用全局时间，详情用本地时间 + 自定义）（`EntityDateTimeSelector`）。
7. **列个性化持久化**（K8s `k8s-<entity>-columns`、列表页 size、Summary 每页条数）。
8. **仪表盘 V2 面板体系**：先做 4 种 kind（TimeSeries / Number / Table / Bar）+ 5 个 section（Visualization / Formatting / Axes / Legend / Thresholds），其余 kind 可后补；`PANELS` 注册表 + `getPanelDefinition` 兜底 unsupported（`registry.ts:25`、`:65`）。
9. **变量**：先支持 Query（下拉）+ Custom（静态）+ Text 三种（`variableAdapters.ts:22` 的 `dtoToFormModel` 覆盖三类），插值走单入口 `interpolateVariables.ts`。
10. **告警编辑复用创建表单**（`EditAlert.tsx:33`），并支持 clone / test / 启停（PATCH）。

### P2（可选 / 依赖后端或商业特性）

1. Volume Control（指标体积削减）：`metric_reduction_rules` 全套。
2. 异常检测告警（Anomaly）：需 Cloud/Enterprise + 算法服务。
3. Meter 页（成本/用量）。
4. 指标 `onboarding` 引导、K8s 接入自检 callout（`checks` 端点 + `K8sInstrumentationChecksCallout`）。
5. 面板 drilldown / 上下文链接 / 阈值重着色（`Panels/utils/drilldown/*`、`evaluateThresholds.ts`）。
6. 仪表盘公开分享（`/api/v2/public/dashboards/*`）、锁定、JSON 编辑抽屉、V1→V2 迁移。
7. 告警历史（`/api/v2/rules/{id}/history/*` 六类图）、路由策略、计划停机（`pages/AlertList/PlannedDowntime`）。
8. 图例统计数值（min/max/avg/last）——产品确认后再做。

### 建议的一期实现顺序

```
查询封装(query_range) → 指标目录(stats/treemap) → 指标详情抽屉(metadata/highlights/attributes)
  → 指标 Explorer(指标名+聚合+groupBy+公式+单位) → Add to dashboard
  → Hosts 列表(+详情 Metrics/Logs/Traces) → K8s 四类列表(+详情抽屉+Overview)
  → 告警列表 → 告警创建/编辑(threshold) → 仪表盘 V2 面板(4 kind)+变量(V2)
```
