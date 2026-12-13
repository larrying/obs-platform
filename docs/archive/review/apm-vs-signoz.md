# 我们的 APM 页面 vs SigNoz 源码：逐页差距审计

- 我们的代码：`/home/admin/obs-platform/src`（含 `server/internal` 的后端口径）
- SigNoz 源码：`/tmp/refs/signoz/frontend/src`（commit `7e9a1f4`）
- 阅读方式：先按路由定位（`constants/routes.ts`）→ 页面（`pages/*`）→ container → components → 查询构造函数（`container/**/MetricsPageQueries/*`）
- 标注约定：`文件:行` 为本文件内真实行号（逐文件 `grep -n` 核对）；拿不准的地方显式写 `未验证`
- 本文不含改动，只做判断；所有「建议」都落到具体文件/组件 + 优先级 + 小时数

---

## 0. 一页速览

**口径总纲（贯穿所有 APM 页面，先看这一条）**

SigNoz 的 APM 数字默认来自 **span metrics**（`signoz_calls_total` / `signoz_latency.bucket` / `signoz_latency.count`），
是「按 span 计数 + 直方图分位 + `rate()` 每秒速率」；我们的数字来自 **trace 明细**（`/breakdown?scope=trace`、
`/series?scope=trace`、`/services/{name}/metrics`），是「按链路计数 + 明细最近秩分位 + 窗口内计数」。
**两边同名指标不可互相对照**（详见 §11 口径对照表）。这不是 bug，但必须在页面上说清，否则「RPS 和 SigNoz 对不上」会被当成缺陷。

| 页面 | 结论 | 最大差距 | 优先级 |
| --- | --- | --- | --- |
| `/apps` 服务列表 | 结构对齐，口径不同 | 无列级过滤/无分页；抽屉删除后残留 `activeId` 与「抽屉」注释 | P2 |
| `/apps/:name` 服务详情 | tab 拆得更细，缺时间序列视角 | 缺「每个 operation 一张图」与 DB/External 的时序图 | P1 |
| `/traces` 链路 | 四视图对齐（flame 替代 trace） | **facets 侧栏在 traces 上返回 400**，入口点得到没用 | P0 |
| `/trace/:id` 链路详情 | 比 SigNoz 多评估/评论/根因 | 缺 Color by 5 元数据维度、缺 MissingSpansBanner | P1 |
| `/problems` 异常 | 状态机更强，但**开箱即用最差** | SigNoz 展示「原始异常」，我们只展示阈值命中的 Problem | P0 |
| `/topology` 服务地图 | 交互强于 SigNoz | 混排 service/tool/model 三类节点，缺收窄 | P1 |
| `/logs` 日志 | 骨架一致 | 缺 Pipelines / Index fields / Saved Views | P2 |
| `/metrics` 指标 | 查询与下钻更强 | 缺 Summary（指标清单/体积）与 Volume Control | P1 |
| `/hosts` `/containers` 基础设施 | 概念相近 | 缺 K8s 实体维度（pod/deployment/…） | P2 |
| `/traces/funnel` 漏斗 | 更易上手 | 缺保存/列表、缺步骤级 latency/has_errors 条件 | P1 |

---

## 1. 服务列表 `/apps`

我们：`src/pages/apps.tsx`（187 行）+ `src/components/services/ServiceTable.tsx`（75 行）+ `serviceRows.ts` + `useServiceLastSeen.ts`

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:15` `APPLICATION='/services'` |
| 页面 | `pages/Services/index.tsx:4` → `container/ServiceApplication/index.tsx:10` |
| 双实现开关 | `container/ServiceApplication/index.tsx:15-20`：`USE_SPAN_METRICS` 特性开关决定走 `ServiceMetrics`（指标）还是 `ServiceTraces`（span 表） |
| 表格 | `container/ServiceApplication/ServiceMetrics/ServiceMetricTable.tsx:128-140`（`ResizeTable`，`rowKey="serviceName"`） |
| 列定义 | `Columns/ServiceColumn.ts:9-58` + `Columns/BaseColumnOptions.ts:11-36` + `Columns/ColumnContants.ts:8-13`（Application / P99 latency (in ms) / Error Rate (% of total) / Operations Per Second） |
| 服务名链接 | `Columns/GetColumnSearchProps.tsx:79-86`（`AppLink` → `/services/:name`） |
| 列级过滤 | `GetColumnSearchProps.tsx:24-44` + `Filter/FilterDropdown.tsx:8-41`（每列一个搜索 dropdown，客户端 `onFilter`） |
| 分页 | `ServiceMetricTable.tsx:98-102`（默认 10 条/页） |
| 资源属性过滤 | `ServiceMetricTable.tsx:126` `ResourceAttributesFilter` |
| 空态 | `ServiceTraces/index.tsx:77-84` `SkipOnBoardingModal` |

**我们多**：健康环 + 行色条（`ServiceTable.tsx:28`、`45-49`）、依赖数/最后出现/LLM 调用与成本列（`ServiceTable.tsx:50-71`）、
LLM/标准服务类型切换（`apps.tsx:22`、`122-132`）、排序下拉 + 升降序按钮（`apps.tsx:99`、`113-120`）、
行内 LLM 徽标直达 LLM 应用清单（`ServiceTable.tsx:39-41`）。这些 SigNoz 都没有。

**我们缺**：列级 filter dropdown（只有顶部单框 `apps.tsx:111` 对 `name` 做 contains）、分页/虚拟滚动（一次渲染 `ROW_CAP=200` 行，
`apps.tsx:20`）、可拖拽列宽（我们是固定 `widths`，`ServiceTable.tsx:28`）、`ResourceAttributesFilter` 式维度过滤（我们用顶栏 `namespace/env`）。

### 2) 交互差异

- **行点击**：我们整行 = 直达详情（`apps.tsx:96` → `ServiceTable.tsx:33 onRow={onOpen}`），服务名也是链接（`ServiceTable.tsx:38`）。
  SigNoz 只有服务名是 `AppLink`（`GetColumnSearchProps.tsx:79-86`），行本身不可点 —— 所以 SigNoz 能保住「选中文本/复制服务名」，我们不行。
  本轮删抽屉的方向与 SigNoz 一致，但**残留了两处**：`ServiceTable.tsx:15-16` 的 prop 注释仍写「行点击 = 右侧抽屉（不跳页）」，
  `apps.tsx:36` 的 `useUrlState` 里仍有 `activeId`（已无任何消费者）。`onOpen` 与 `onOpenDetail` 现在是同一个函数（`apps.tsx:168-169`），可以合并。
- **排序**：SigNoz 每列 `sorter` + 默认 P99 降序（`BaseColumnOptions.ts:22` `SORTING_ORDER='descend'`）；我们下拉选列 + 独立升降序按钮，默认按请求数降序（`apps.tsx:36`）。
- **搜索**：SigNoz 列内 dropdown（输入即 `onFilter`）；我们顶部一个 `input`，只在浏览器端过滤（`apps.tsx:93-94`、`:111`）。
- **列设置**：两边都没有（SigNoz 只有可拖列宽 + 分页）。
- **时间选择**：都只用顶栏（我们 `apps.tsx:35` `useGlobalWin('6h')`），页内不给第二个入口 —— 一致。

### 3) 信息架构

- 导航：SigNoz 无 L1 分组，`Services` 与 `Logs`/`Traces`/`Metrics` 平铺在 MORE 区（`container/SideNav/menuItems.tsx:101-109`，`SideNav.tsx:1161` 的「MORE」标题）；我们放在 `APM` 分组第一项（`src/shell.tsx:37-41`）。
- 页面标题：SigNoz 没有 H1（表格即内容）；我们有 `TitleRow`「服务」+ 副标题「N / M 个服务」（`apps.tsx:103-108`）。
- 面包屑：SigNoz 无面包屑（只有 nav 高亮）；我们有「APM / 服务」（`shell.tsx:355-372` 由 `GROUPS` 推导）。

### 4) 数据口径

| 指标 | 我们 | SigNoz |
| --- | --- | --- |
| 请求数 | `/breakdown?scope=trace` 的 trace 条数（`serviceRows.ts:3`、`apps.tsx:53`） | `Operations Per Second` = `rate(signoz_calls_total)` 的 `sum`（`ServiceMetricsQuery.ts:157-168`，`utils.ts:74-82` 取 `D`） |
| 错误率 | `errors/count*100`（`health.ts:15-17`） | 公式 `B*100/C`（`ServiceMetricsQuery.ts:178`），B = 带 `status.code=STATUS_CODE_ERROR` 的 rate（`:71-102`），C = 全量 rate（`:104-125`） |
| P99/P95 | trace duration 明细分位（>24h 走直方图估算，见 `ServiceTable.tsx:54` 的 title） | `p99(spaceAgg)` over `signoz_latency_bucket`（`ServiceMetricsQuery.ts:23-27`、`:163-168`）；非 span-metrics 路径取 `duration_nano` 的 p99 再 `/1e6` 转 ms（`Columns/ServiceColumn.ts:32`） |
| Apdex | 列表无 | 列表无（只在服务详情，`pages/MetricsApplication/ApDex/`） |

**结论**：SigNoz 的列表是「span 级每秒速率」，我们是「trace 级窗口计数」。同一条链路上有 8 个 span，
SigNoz 的 ops/s 记 8 次、我们的请求数记 1 次。页面上「按请求统计（trace 级，不被子 span 稀释）」这句
（`apps.tsx:138`）已经把差异写清楚了，保留。

### 5) 开箱即用（只灌一条 OTel trace）

✅ **立刻有内容**：`/breakdown?scope=trace` 会返回 1 个服务、1 条请求、1 个 p95。
SigNoz 反而有一处坑：若 `USE_SPAN_METRICS` 打开但 `signoz-otel-collector` 的 span-metrics processor 没起，
`signoz_calls_total` 为空 → 列表空白（`ServiceMetricTable.tsx:52-57` 只报错不兜底）。我们不存在这个依赖。

### 6) 改动建议

1. **P2（4h）** 补列级过滤 + 可拖列宽：给 `ServiceTable.tsx` 的 `Table` 增加 `filter` 配置，或把顶部单框拆成「服务名过滤 + 维度下拉」；
   对齐 `GetColumnSearchProps.tsx:24-44` 的「每列一个过滤入口」手感。
2. **P2（0.5h）** 清抽屉残留：删 `ServiceTable.tsx:15-16` 的「抽屉」注释、`apps.tsx:36` 的 `activeId`、
   把 `onOpen`/`onOpenDetail` 合成一个 prop（两处调用现在完全等价，`apps.tsx:168-169`）。
3. **P2（2h）** 200 行以上的虚拟滚动或分页（对齐 SigNoz 的 10 条/页 + 分页器，`ServiceMetricTable.tsx:98-102`）；
   现在 `ROW_CAP=200` 一次性铺满 DOM，8 列 × 200 行在弱机上首屏会掉帧。

---

## 2. 服务详情 `/apps/:name`

我们：`src/pages/service.tsx`（84 行，5 tab）+ `ServiceKpiStrip.tsx` / `ServiceOverviewPanel.tsx` / `ServiceMetricsPanel.tsx` /
`ServiceCallsPanel.tsx` / `ServiceOperationsPanel.tsx` / `useServiceApm.ts` / `useServiceRed.ts`

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:6` `SERVICE_METRICS='/services/:servicename'`；`:7` `SERVICE_TOP_LEVEL_OPERATIONS` |
| 页面 / tab | `pages/MetricsApplication/MetricsApplication.tsx:27-43`：**3 个 tab**（Overview / DB Call Metrics / External Call Metrics），tab 写 URL `?tab=`（`:45-50`） |
| Apdex 卡片 | `MetricsApplication.tsx:55` `<ApDexApplication />` 在 tabs **之外**（所有 tab 都看得到） |
| 概览 | `container/MetricsApplication/Tabs/Overview.tsx:64` → Latency(p50/p90/p99) / ApDex / Error% / Rate(ops/s) / 每个 top-level operation 一张图 / TopOperationsTable / GraphControlsPanel |
| 图构造 | `container/MetricsApplication/MetricsPageQueries/OverviewQueries.ts:34-105`（latency）、`:107-242`（apdex）、`:244-297`（ops/s）、`:299-401`（error%） |
| 图上交互 | `Tabs/Overview/ServiceOverview.tsx:117-122`（`onDragSelect` + `enableDrillDown`）；`Tabs/DBCall.tsx:44-64`（刷选后写 `startTime/endTime` 并 `UpdateTimeInterval`） |
| View Logs/Traces | `Tabs/util.ts:56-71`（`generateExplorerPath`：用服务 + 时间戳 + tag 生成 `/logs/logs-explorer` 或 `/traces-explorer` 深链） |
| Top Operations 表 | `container/MetricsApplication/TopOperationsTable.tsx`（搜索 + `isEntryPoint` 开关 + 下载） |
| 顶级操作溢出页 | `Columns/GetColumnSearchProps.tsx:15,51-55`（>2500 个 operation 时跳 `SERVICE_TOP_LEVEL_OPERATIONS`） |

**我们的 5 tab**：概览 / 指标 / 外部调用 / 数据库调用 / 操作（`service.tsx:20-26`），`?tab=` 由 `useHashTab` 管（`service.tsx:42`）。

**我们多**：
- KPI 数字条（RPS / 错误率 / P50 / P90 / P99 / **Apdex + T 值**，`ServiceKpiStrip.tsx:54-73`）—— SigNoz 只有 Apdex **图**，没有数字条；
- 逐桶 RED 表（每桶 请求/错误/错误率/P50/P95/P99，`ServiceMetricsPanel.tsx:26-63`）—— SigNoz 没有这张表；
- 依赖上下游列表（按服务地图同一窗口，`ServiceOverviewPanel.tsx:109-119`）；
- LLM 调用/成本 KPI（`ServiceOverviewPanel.tsx:94-95`）；
- 明确的「total=0 → 显示 —」规则（`ServiceKpiStrip.tsx:46-49`），SigNoz 会把 0 直接画成 0。

**我们缺**：
- **每个 top-level operation 的独立延迟图**（SigNoz `Tabs/Overview.tsx` 的 `TopLevelOperations` 图组；我们只有一个「操作」表）；
- **图上刷选改时间**（SigNoz `ServiceOverview.tsx:117-122` + `DBCall.tsx:44-64`）；我们只能跟顶栏（`service.tsx:41`）；
- **DB/External tab 的时间序列**（SigNoz 是 RPS/平均耗时/错误率/按 address 拆的 4 张图，`ExternalQueries.ts:31/115/174/219`；我们只有一张按 target 汇总的表，`ServiceCallsPanel.tsx`）；
- **Apdex 趋势图**（我们只有当前值）；
- **View Logs 弹窗**（SigNoz 用点击点的时间戳 + 服务 tag 生成日志深链，`Tabs/util.ts:56-71`；我们的「日志 →」按钮只带服务名，`service.tsx:67-68`）。

### 2) 交互差异

- **tab 组织**：SigNoz 把「指标图表」和「操作」都塞在 Overview 一屏（滚动即见）；我们把「指标」拆成独立 tab、把「操作」也拆出来。
  代价：概览里已有流量/错误/延迟曲线（`ServiceOverviewPanel.tsx:98-107`），指标 tab 又画一遍分位曲线（`ServiceMetricsPanel.tsx:39-45`）—— **信息重叠**。
- **QueryBuilder**：SigNoz 服务详情**不暴露** QueryBuilder，图表由 `getWidgetQueryBuilder` 预生成 widget（`ServiceOverview.tsx:60-81`），
  用户在图表 header 只能「View / Create Alert」（`constant.ts:26` `MENU_ITEMS`）。我们同样不可改查询，但有「链路 / 日志 / LLM 应用」三个跳转（`service.tsx:65-77`），
  比 SigNoz 的「View Logs/Traces」按钮少一个「带时间戳」的精度。
- **QuickFilters**：SigNoz 在页面顶部放 `ResourceAttributesFilter`（`MetricsApplication.tsx:54`）；我们用顶栏 `namespace/env`。
- **列设置**：两边都无。
- **时间选择**：SigNoz 支持「图内刷选」形成第二时间入口（且会写进 URL）；我们刻意只留顶栏，页面里没有第二入口 —— 这是我们的设计取舍，但与 SigNoz 手感不同。

### 3) 信息架构

- 详情页归属：SigNoz 靠 nav 「Services」高亮；我们靠 Shell 的 `detailGroupFor`（`shell.tsx:75-85`）把 `/apps/:name` 按 `?type=llm|standard` 归到「AI 可观测」或「APM」。
- 面包屑：SigNoz 无；我们有「服务 ›」（`service.tsx:62`，按钮形式）。
- 标题：SigNoz 顶部是 tabs + Apdex 卡，没有服务名 H1；我们是 `TitleRow` 服务名 + 类型 Pill（`service.tsx:58-61`）。

### 4) 数据口径

| 指标 | 我们 | SigNoz |
| --- | --- | --- |
| RPS | 窗口链路数 ÷ 窗口秒数（`ServiceKpiStrip.tsx:56-58` title；后端 `server/internal/api/services_api.go`） | `rate(signoz_latency.count)` + `sum`（`OverviewQueries.ts:244-297`，`:286-287`） |
| 错误率 | `error_count>0` 的链路数 ÷ 链路数（`ServiceKpiStrip.tsx:61-62`） | `FORMULA.ERROR_PERCENTAGE='A*100/B'`（`constant.ts:31`），A/B 都是 `rate(signoz_calls_total)`（`OverviewQueries.ts:299-401`） |
| P50/P90/P99 | 明细最近秩（>24h 直方图估算） | `spaceAgg p50/p90/p99` over `duration_nano`（traces 源）或 `signoz_latency.bucket`（metrics 源）（`OverviewQueries.ts:84-104`） |
| Apdex | `(satisfied + tolerating/2)/total`，T 默认 500ms 可传参（`useServiceApm.ts:16`、`ServiceKpiStrip.tsx:68-71`、后端 `services_api.go:206`） | `FORMULA.APDEX='((B + C)/2)/A'`（`constant.ts:33-36`）；B = `count(le ≤ T*1000)`、C = `count(le ≤ 4T*1000)`（`OverviewQueries.ts:113-121`、`:211-227`）；T 单位**秒**、可在 ApDex 设置里改（`ApDex/ApDexSettings.tsx:34-44`） |
| 操作表 | `/analytics?group_by=name&query=service:<name>`（span 名称聚合，`ServiceOperationsPanel.tsx:19`） | `TopOperationsTable` + `getTopLevelOperations`（top-level operation 限定，`TopOperationsTable.tsx`） |

数学公式一致（Apdex 都是 `(S + T/2)/N`），但**分母/分位来源不同**：SigNoz 的 A 是 `signoz_latency.count`（span 计数），
我们是 trace 数；分位一边是直方图、一边是明细。所以同一服务两个产品的 Apdex 数值会差。

### 5) 开箱即用

一条 trace（entry + db span）落地后：
- KPI 条 ✅（有值；`total=1` 不会被当成「无数据」，`ServiceKpiStrip.tsx:46-49` 只在 `total===0` 时降级）
- RED 卡 / 流量曲线 ✅、指标 tab 逐桶表 ✅（1 个桶）、操作 tab ✅（1 个 span 名）
- 外部调用 ❌ 空 + 明确原因（`ServiceCallsPanel.tsx:13-20` 写明缺 `peer.service`）；数据库调用 ✅（有 `db.system` 时）
- SigNoz 同场景：Apdex 卡需要 `signoz_latency.bucket` 的 bucket 元数据（`ApDex/ApDexMetricsApplication.tsx:20-23` `useGetMetricMeta`），没有 span metrics 时 Apdex 与 ops/s 图是空/报错。**这一项我们更好**。

### 6) 改动建议

1. **P1（8h）** DB/External 两个 tab 补时间序列：`GET /services/{name}/calls` 目前只回汇总（`useServiceApm.ts:37-51`），
   需要后端补 series（按 `db.system` / `peer.service` 分组的 RPS + 平均耗时），前端在 `ServiceCallsPanel.tsx` 表格上方加两张 `Chart`。
   对齐 `ExternalQueries.ts:31/115/174/219` 的四张图语义。
2. **P1（6-8h）** 「操作」tab 加选中行的分位时序（或每个 top operation 一张小图，对齐 `Tabs/Overview.tsx` 的 `TopLevelOperations`）；
   现在的表只有静态 p95，看不到「什么时候变慢」。
3. **P2（2h）** 去重概览与指标 tab 的曲线：概览只留 KPI + RED 卡 + 依赖，分位曲线统一放指标 tab。

---

## 3. 链路 `/traces`

我们：`src/components/traces/ApmTraceExplorer.tsx`（530 行）+ `TraceQueryBar.tsx` / `TraceTableView.tsx` / `TraceListView.tsx` /
`TraceTimeseriesView.tsx` / `TraceFlameView.tsx` / `TraceAggregate.tsx` / `traceFilter.ts` / `traceQuery.ts`

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:11` `TRACES_EXPLORER='/traces-explorer'` |
| 页面骨架 | `pages/TracesExplorer/index.tsx:237-334`：`QuickFiltersLayout` → `Toolbar`（左：视图切换 / 右：Run+Cancel）→ `QuerySection` → 视图区 |
| 视图枚举 | `pages/TracesExplorer/constants.ts:1-36` `TOOLBAR_VIEWS`：**list / timeseries / trace / table**（clickhouse `show:false`） |
| 视图渲染 | `index.tsx:285-331`（LIST→`ListView`、TRACE→`TracesView`、TIMESERIES→`TimeSeriesView`、TABLE→`TableView`） |
| 查询区 | `container/TracesExplorer/QuerySection/index.tsx:12-25`：`QueryBuilderV2` + `showOnlyWhereClause`（LIST/TRACE 只剩 Where） |
| List 视图 | `container/TracesExplorer/ListView/index.tsx:142-154`（列选择 `options.selectColumns`）、`:180-200`（Order by）、`:205-215`（`SpanDrawer` 行内预览 + `getRowHref` 中键新开） |
| Trace 视图 | `container/TracesExplorer/TracesView/configs.tsx:6-11`（service.name / name / duration_nano / span_count / trace_id） |
| 默认列 | `container/TracesExplorer/ListView/configs.tsx:4-11`（service.name, name, duration_nano, http_method, response_status_code, timestamp） |
| 列设置 | `container/OptionsMenu/index.tsx:19-47`（Format / MaxLines / AddColumn 三组） |
| 快筛 + 保存视图 | `components/QuickFilters/QuickFilters.tsx` + `QuickFilters/QuickFiltersLayout/QuickFiltersLayout.tsx:41-80`（动态字段、Saved Views 侧栏） |

**我们多**：
- **命中数对账**：`rows.total` 与 `series` 各桶之和双路核对，并把「取自哪个字段」写在界面上（`ApmTraceExplorer.tsx:335-336`、`:507-509`）—— SigNoz 没有；
- **聚合栏 `#agg` + `#having`**（按 service 分组、可只留 > 阈值的组，且可分享链接，`ApmTraceExplorer.tsx:167-185`、`TraceAggregate.tsx`）—— SigNoz 的 Table 视图有聚合但无 having；
- **火焰图视图**（`TraceFlameView.tsx`）—— 用 flame 替代 SigNoz 的 `trace` 视图；
- **URL 全状态**：`panel/filter/from/to/cols/sort/dir/group/step/trace/facets/agg/having`（`ApmTraceExplorer.tsx:84-99`）；
- **无 offset 的诚实提示**（「展示前 N 条，共 M 条命中」，`ApmTraceExplorer.tsx:511-515`）。

**我们缺**：
- **`SpanDrawer` 行内预览**（SigNoz ListView 可以不下钻先看 span 列表，`ListView/index.tsx:205-215`）；
- **显式 `Order by` 控件**（我们的排序在列头，`TraceTableView.tsx:125-136`）；
- **导出/下载菜单**（SigNoz `DownloadOptionsMenu` + `ExplorerActions`，`ListView/index.tsx:186-190`、`pages/TracesExplorer/index.tsx:205-214`）；
- **Saved Views**（`QuickFiltersLayout.tsx:41-80`）；
- **查询取消**（SigNoz `handleCancelQuery`，`pages/TracesExplorer/index.tsx:103-111`；我们只能等）；
- **`trace` 视图**（按 trace 展开的跨 span 概览表）。

### 2) 交互差异

- **行点击**：两边都是跳详情（我们 `ApmTraceExplorer.tsx:292` `nav('/trace/'+trace_id)`）。SigNoz 还提供 `getRowHref`（中键/Ctrl 新开，`ListView/index.tsx:208`）；
  我们的 `TraceListView` 是 `<button>`（`TraceListView.tsx:20-23`），中键点不出新标签页。
- **视图切换**：我们写 `?panel=`（`ApmTraceExplorer.tsx:84-99`），切视图不动 filter/时间（`ApmTraceExplorer.tsx` 头注释，`:19-24`）；
  SigNoz 写 `panelTypes` 并在切视图时重置 groupBy/orderBy（`hooks/useHandleExplorerTabChange.ts`，未逐行核对）。
- **QuickFilters vs facets**：SigNoz 是**动态字段 + 保存视图**；我们是**固定 5 个字段**（service/status/namespace/agent/app，`ApmTraceExplorer.tsx:44-52`）
  的 `FacetsSidePanel`。**关键问题**：后端的 facets 只支持 `signal=logs`，`signal=traces` 直接返回 400
  （`server/internal/api/facets.go:85-88`：「signal=traces 的多字段分类统计尚未接入（正在接）」）。
  也就是链路页的侧栏**点得到、但拿不到数据**；前端注释里把它写成「501」（`ApmTraceExplorer.tsx:494-496`），与后端实际状态码不一致。
- **列设置**：我们 `ColumnChooser` + `?cols=`（`TraceTableView.tsx:110-115`；「至少留一列」的守卫在 `ApmTraceExplorer.tsx:254-258`）；SigNoz `OptionsMenu`（格式/最大行数/增删列）。
- **时间选择**：我们顶栏 + 允许 URL `from/to` 固定区间，并在顶栏换窗时自动清 pin（`ApmTraceExplorer.tsx:132-146`）—— 这条规则比 SigNoz 明确。

### 3) 信息架构

- 导航：SigNoz `Traces` 与 `Services` 平铺（`menuItems.tsx:118-125`）；我们在 `APM` 组第二项（`shell.tsx:38`）。
- 标题：SigNoz 无 H1（工具栏即标题）；我们有 `<h1>链路</h1>` + 「真实数据 · POST /api/v1/query」徽标 + 「系统 X」（`ApmTraceExplorer.tsx:427-444`）。
- 面包屑：SigNoz 无；我们「APM / 链路」。

### 4) 数据口径

- SigNoz：`/api/v5/query_range`（QueryBuilder V5，聚合属性/分组由 builder 生成）；命中数来自分页 `total`。
- 我们：`POST /api/v1/query {signal:'traces'}`，三种形状 `rows|series|scalar`（`ApmTraceExplorer.tsx:7-12`）；
  count 走 `series` 各桶之和、p95 走另一条 `series` 聚合、对账值走 `scalar`（`ApmTraceExplorer.tsx:160-165`、`:183-185`）。
- **同名指标不同源**：SigNoz 的 timeseries 是对 `duration_nano` 做 QueryBuilder 聚合；我们的 p95 是后端对 trace 明细算好再分桶。
  两边曲线形状通常接近，但桶边界（`stepFor`，`traceQuery.ts`）与分位算法不同，数值不会逐点相等。

### 5) 开箱即用

一条 trace：
- List/Table ✅ 1 行；Timeseries ✅ 1 个桶（只有 `countSeries.length === 0` 才走空态，`ApmTraceExplorer.tsx:351-359`，1 个点会正常画）；
- Flame ⚠️ 需要先选中一条（`?trace=`），默认无选中 → 只显示选择列表（`TraceFlameView.tsx` 的 `traceId` 为空分支）；
- **facets 侧栏 ❌**：请求 400，前端注释误写 501。**这是链路页唯一的「坏入口」**。

### 6) 改动建议

1. **P0（0.5h 止血 / 6h 补齐）** 链路 facets：要么后端实现 `signal=traces`（推荐，`facets.go` 已有 logs 的骨架），
   要么前端只在 `signal=logs` 时渲染 `FacetsSidePanel`。现在这个侧栏点得到的都是 400，属于「看起来能用其实不能用」。
   顺手把注释里的「501」改成真实状态码 400（`ApmTraceExplorer.tsx:494-496`）。
2. **P1（8h）** List 视图加 `SpanDrawer` 行内预览（对齐 `container/TracesExplorer/ListView/index.tsx:205-215`）：
   用 `GET /api/v1/traces/{id}` 拿 span，抽屉里画前 N 个 span 的耗时条；不必离开列表。
3. **P1（3h）** 列表卡片支持中键/Ctrl 新开：把 `TraceListView` 的 `<button>` 换成 `<a href="#/trace/…">`（`TraceListView.tsx:20-23`），
   保持左键行为不变。

---

## 4. 链路详情 `/trace/:id`

我们：`src/pages/trace.tsx`（809 行）+ `components/traces/span/*`、`components/TraceStats.tsx`（Flame/Stats）、`components/comments/SpanComments.tsx`

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:10` `TRACE_DETAIL='/trace/:id'` |
| 页面 | `pages/TraceDetailsV3/index.tsx:10-50`：`TraceDetailsWrapper` + `TraceDetailsHeader` + Overview / Thread |
| 页内 tab | `pages/TraceDetailsV3/constants.ts:57-60`：`Overview` / `Thread`（LLM 会话线程） |
| Color by | `TraceDetailsV3/constants.ts:8-55`：service.name / service.namespace / host.name / k8s.node.name / k8s.container.name |
| Header 能力 | `TraceDetailsV3/TraceDetailsHeader/`：`MissingSpansBanner.tsx`（span 缺失提示）、`TraceDownloadPanel.tsx`（导出）、`TraceOptionsMenu.tsx` |
| 瀑布 / 火焰 | `TraceDetailsV3/TraceWaterfall/`、`TraceFlamegraph/` |
| Span 详情面板 | `TraceDetailsV3/SpanDetailsPanel/`：`SpanSummary`、`SpanLogs`、`LinkedSpans`、`Events`、`SpanPercentile`、`AnalyticsPanel`、`DockModeSwitcher`（右/底停靠） |

**我们多**：
- 6 个 tab：瀑布 / Span 列表 / 统计 / 火焰图 / **评估** / **评论**（`trace.tsx:534`）；
- 瀑布工具条：搜索、只看错误、只看关键路径（自身耗时 ≥ 30%）、折叠/展开全部、时间线平铺、缩放（`trace.tsx:487-498`）；
- **疑似根因横幅**（`trace.tsx:499-511`）+ 问题 span 上下跳；
- Span 详情 7 个子 tab（overview/io/sc/events/attributes/links/comments，`SpanPanelTabs.tsx`），含人工评分表单（`ManualScoreForm`，`trace.tsx:62+`）；
- Span 列表 tab 带导出 CSV + 分步渲染（`trace.tsx:754`）；
- 头部实体芯片（service / app / session，`trace.tsx:456-462`）。

**我们缺**：
- **Color by 只有 2 个维度**（service / kind，`trace.tsx:515-520`），SigNoz 有 5 个资源属性（`TraceDetailsV3/constants.ts:8-55`）；
- **`MissingSpansBanner`**（父 span 未上报时提示，`TraceDetailsHeader/MissingSpansBanner.tsx`）；
- **Trace 下载/导出**（`TraceDownloadPanel.tsx`）；
- **`SpanPercentile`**（该 span 在其 operation 中的分位，`SpanDetailsPanel/SpanPercentile/`）；
- **span 关联日志**（`SpanLogs/`）；
- **Thread 视图**（LLM 会话线程，`TraceDetailsV3/TraceDetailsThread/`）—— 这是 LLM 侧能力，我们由 `/sessions` 承担，可接受；
- **右侧/底部停靠切换**（`DockModeSwitcher.tsx`）—— 我们把 span 详情固定放在瀑布下方（`trace.tsx:549-552`）。

### 2) 交互差异

- **span 选中**：我们写 `?span=`（`trace.tsx:547`）+ `?focus=`（`:545`）；SigNoz 用 `?spanId=` 并支持面板停靠切换。
- **tab 状态**：SigNoz 由 `useTraceDetailsTab` 写 URL；我们的 `view` 是**组件内 state**（`trace.tsx:534` `value={view}`），
  刷新/分享后回到默认「瀑布」—— 与 `/traces` 页「状态全在 URL」的原则不一致。这是一处真实的一致性缺口。
- **快捷键**：我们支持 `/` 搜索、`w/s` 切 span、`[ ]` 展开折叠、`Esc`（`trace.tsx` 工具条提示行）；SigNoz 未见等价物（未逐行核对 `shortcuts/`）。
- **列设置 / QuickFilters**：两边都没有（详情页不需要）。
- **时间选择**：详情页不涉及时间窗（只有顶栏影响跳回列表后的窗口）。

### 3) 信息架构

- 导航归属：SigNoz nav 高亮 Services/Traces；我们用 `detailGroupFor` 按 `?type=llm` 把 `/trace/:id` 归到 APM 或 AI 可观测（`shell.tsx:79-80`）。
- 标题：SigNoz Header 展示 trace 概览（service、operation、耗时、span 数、错误 + 操作菜单）；我们 `TitleRow` 只放状态 Pill + 耗时，
  service/operation 放在面包屑（`trace.tsx:436-437`）。
- 面包屑：SigNoz 无；我们「APM / 链路详情」。

### 4) 数据口径

无聚合口径争议；两边都是 `GET /api/v1/traces/{id}` 级别的明细。差异在派生量：
- 我们的「自身耗时」= `duration - Σ直接子 span` 的近似（`trace.tsx` 的 `selfTimeOf`）并用于「只看关键路径」；
- SigNoz 的 `SpanPercentile` 需要「该 operation 的分位基线」，我们完全没有这个数据，因此无法判断「这个 span 是不是异常慢」。

### 5) 开箱即用

✅ 完全可用：一条 trace → 瀑布、span 列表、统计、火焰图都有内容；评估/评论为空（预期，且有空态文案）。
SigNoz 同样可用，且它的 Color by 在只有 `service.name` 时会退化成一个颜色（无提示），我们只有 service/kind 两个维度反而不尴尬。

### 6) 改动建议

1. **P1（4h）** Color by 扩到 5 个资源字段（对齐 `TraceDetailsV3/constants.ts:8-55`）：从 span 的 `attributes`/resource 里取，
   在 `Waterfall` 的 `colorBy` 上加第三、四个可选值；取不到就回落到 service（并在图例头部说明）。
2. **P1（3h）** 补 `MissingSpansBanner` 等价物：当子 span 的 `parent_span_id` 在返回集合里不存在时，在瀑布顶部给一条黄条
   「N 个父 span 未上报，瀑布可能有断档」+ 「按 trace_id 查日志」出口。
3. **P2（1h）** 把 `view` 从组件 state 提到 URL（`?view=waterfall|span|stats|flame|evals|comments`），与 `/traces` 的「状态全在 URL」一致。

---

## 5. 异常 `/problems`、`/problems/:id`

我们：`src/pages/problems.tsx`（163 行）+ `src/pages/problem.tsx`（384 行）+ `components/errors/*`

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:28` `ALL_ERROR='/exceptions'`；`:29` `ERROR_DETAIL='/error-detail'` |
| 列表页 | `pages/AllErrors/index.tsx:25-99`：`QuickFiltersLayout` → Toolbar（Run/Cancel/Share）→ `RouteTab` → `container/AllError` |
| 列表数据 | `container/AllError/index.tsx`：`api/errors/getAll.ts:7-32`（**POST `/listErrors`**，start/end/order/limit/offset/exceptionType/serviceName/tags） |
| 列表列 | `container/AllError/index.tsx:380-440`：Exception Type / Message / **Count** / **Last Seen** / **First Seen** / Application |
| 分页排序 | `container/AllError/index.tsx:441-478`：全部写进 URL（order/offset/orderParam/pageSize/exceptionType/serviceName） |
| 详情页 | `pages/ErrorDetails/index.tsx:20-112` → `container/ErrorDetails`（stacktrace 编辑器 + 事件属性 + next/prev 导航，`api/errors/getNextPrevId`） |

**我们多**：
- **严重级别**（`SeverityPill`）+ **状态机**（open/ack/closed/ignored，含 `确认`/`关闭` 行内动作，`problems.tsx:128`）+ **处理时间线**（`problem.tsx:326`）；
- **窗口对比**（`/problems/compare`）与多选对比（`problems.tsx:68-70`）；
- **CSV 导出**（`problems.tsx:72-80`）、**AskAI 逐行入口**；
- **影响面维度切换**（服务/模型/工具，`problem.tsx:171`）、**异常聚类 + 堆栈**（`problem.tsx:205-284`）、**关联链路**（`problem.tsx:245`）、**自动诊断/根因**（`problem.tsx:256-268`）；
- 页内 `TimeRange`（`problems.tsx:59`）。

**我们缺**：
- **「原始异常」视图**（SigNoz 的列表就是**异常事件的分组**：`exceptionType + message + service` 的 count/first/last）。
  我们的列表是**规则引擎产出的 Problem**，两者语义不同（见下方 §4 的对照表）；
- **列级过滤**（SigNoz 有 exceptionType / serviceName 两个 dropdown 过滤器，`container/AllError/index.tsx` 的 `getFilter`）+ **服务端分页**；
- **详情页 next/prev 异常**（`api/errors/getNextPrevId`）。

### 2) 交互差异

- **行点击**：都进详情（`problems.tsx:156`）。SigNoz 详情页有「上一条/下一条」，我们没有。
- **筛选**：我们用页内 select（级别/类别）+ 搜索框 + 「含已恢复」开关，**全部在浏览器端过滤**（`problems.tsx:37-41`）；
  SigNoz 走服务端参数 + URL（可分享具体页码/过滤条件）。
- **QueryBuilder**：SigNoz 用 QueryBuilder 的 where 子句（`useGetCompositeQueryParam`）做异常过滤；我们没有查询构建器，只有固定过滤。
- **列设置**：两边都无。
- **时间选择**：**不一致**：我们页内有 `TimeRange`（`problems.tsx:59`），SigNoz 只有顶栏。这与我们「顶栏是时间范围唯一真源」的原则冲突（同样的问题见 `/topology`）。

### 3) 信息架构

- 导航：SigNoz `Exceptions` 在 MORE 平铺（`menuItems.tsx:149-155`）；我们在 `APM` 组最后一项（`shell.tsx:41`）。
- 标题：SigNoz 用 `RouteTab` 的名字（`pages/AllErrors/config.ts:5-11`）；我们 `TitleRow`「异常」+ 活跃数（`problems.tsx:57`）。
- 面包屑：SigNoz 无；我们「APM / 异常」「APM / 异常详情」（`shell.tsx:126`）。

### 4) 数据口径

**这是最关键的一条差距**：

| 维度 | 我们 | SigNoz |
| --- | --- | --- |
| 一行是什么 | 一个 **Problem**（`GET /problems?from=`，由 `server/internal/analyzer` 规则引擎产出） | 一组**原始异常事件**（`exceptionType + message + service`，`POST /listErrors`） |
| count 含义 | 问题内的事件数 | 异常事件次数（`exceptionCount`） |
| first/last | 问题窗口的观测边界 | 异常事件的首次/最近出现 |
| 产生条件 | **必须命中阈值**：tool 规则要求 `Count>=20` 且 `rate>=10%` 且 `(rate > base*1.5+2 或 rate>=12)`（`server/internal/analyzer/analyzer.go:96-103`），窗口 30 分钟、60 秒扫一次（`analyzer.go:42-44`） | 只要有异常的 trace 被写入就有一条 |

### 5) 开箱即用

**❌ 这是全站开箱即用最差的页面。** 灌一条**带 exception 事件**的 OTel trace：
- SigNoz `/exceptions` 立刻有 1 行（Exception Type / Message / Count=1 / First=Last=该时刻）；
- 我们 `/problems` **仍然空白**，空态写「当前窗口内未达到问题检测阈值（连续错误率 > 5% 且持续 2 分钟）」（`problems.tsx:85-95`）。
  也就是「有异常，但看不到异常」，用户只能绕道 `/traces?query=status:error`。

### 6) 改动建议

1. **P0（6-8h）** 在 `/problems` 加「原始异常」tab（或在该页顶部加一个「未达阈值的异常」区块）：
   直接聚合 `store.ErrorGroup`（后端已有：`analyzer.go:360` 的 `topErrorForTool` 就在用），一条 trace 即可见。
   这是把 SigNoz `POST /listErrors` 的能力补回来，且不需要新索引。
2. **P1（6h）** 列表加列级过滤（异常类型 / 服务）+ 服务端分页，参数写 URL（对齐 `container/AllError/index.tsx:441-478`）；
   现在全量拉后前端过滤（`problems.tsx:37-41`），窗口一变大就会卡。
3. **P2（1h）** 去掉页内 `TimeRange`（`problems.tsx:59`），统一跟顶栏 —— 与 `/apps`、`/traces` 的时间入口保持一致。

---

## 6. 服务地图 `/topology`

我们：`src/pages/topology.tsx`（176 行）+ `components/topology/{ServiceMapGraph,NodeDetailPanel,TopoToolbar,geometry}.tsx`

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:8` `SERVICE_MAP='/service-map'` |
| 页面 | `modules/Servicemap/ServiceMap.tsx:66-118`（redux `getDetailedServiceMapItems`，`:78-84` 每次时间窗变化重取） |
| 画布 | `modules/Servicemap/Map.tsx:19-58`：`react-force-graph-2d` 力导向；`linkLabel={getTooltip}`；粒子速度=callCount |
| 节点/边派生 | `modules/Servicemap/utils.ts:19-33`（节点半径按 callCount 比例 MIN 10 / MAX 20）、`:35-80`（errorRate>0 → 红/橙） |
| 数据接口 | `store/actions/serviceMap.ts` → `POST /dependency_graph`（`docs/reference/signoz/A-logs-traces.md` 已核对） |
| 过滤 | `ResourceAttributesFilter`（`ServiceMap.tsx:104-114`），只支持白名单 key（`hooks/useResourceAttribute/config.ts`） |

**我们多**：
- **分层三列布局**（service → tool → model，`geometry.ts:13-15`、`:46-65`），节点不重叠、可预测；SigNoz 力导向在节点 >50 时会糊成一团；
- **点节点 → 右侧详情面板**（上游/下游边表 + 逐边 RED，`NodeDetailPanel.tsx`），可沿边继续下钻；
- **点边 → 带条件跳链路查询**（`topology.tsx:51-52` `openTraces`）；
- **节点明细表**（按请求量排序，`topology.tsx:141-151`）；
- **收窄工具条**：搜索 / 流量门槛 / 只看有错误 / 隐藏 selftest（`TopoToolbar.tsx`、`topology.tsx:38-41`、`:54-58`）；
- **三类实体**（服务 / 工具 / 模型），SigNoz 只有服务。

**我们缺**：
- **资源属性过滤**（SigNoz 有 `ResourceAttributesFilter`，我们只跟随顶栏 `?namespace=`，`topology.tsx:23-24`）；
- **节点大小/边粗细映射到流量**（我们节点固定尺寸，边宽只有 3 档，`geometry.ts` `edgeTiers`）；
- **力导向的"自动聚团"**——这是取舍而非缺陷，不列为缺口。

### 2) 交互差异

- **节点点击**：SigNoz 图上没有 `onNodeClick`（`Map.tsx:19-58` 只挂 `onLinkHover`），信息全靠 tooltip；我们点节点开面板并可继续下钻 —— **我们更强**。
- **画布操作**：我们滚轮缩放（以光标为锚）+ 拖拽平移（`ServiceMapGraph.tsx:56-88`）；SigNoz 用库默认的 zoom。
- **选择态**：我们选中写组件 state（`selNode`/`selEdgeKey`，`topology.tsx:45-47`），不写 URL；SigNoz 无选中态。
- **时间选择**：**不一致**：我们页内有 `TimeRange`（`topology.tsx:26-28` `setWin`），SigNoz 只有顶栏 + 资源属性过滤。这是第二个「页内时间入口」。

### 3) 信息架构

- 导航：SigNoz `Service Map` 在 MORE 最后一项（`menuItems.tsx:187-193`）；我们在 `APM` 组第 4 项（`shell.tsx:40`）。
- 标题：SigNoz 无 H1（图即内容）；我们 `TitleRow`「服务地图」+「N 个节点 · M 条调用」（`topology.tsx:158-161`）。
- 面包屑：SigNoz 无；我们「APM / 服务地图」。

### 4) 数据口径

| 维度 | 我们 | SigNoz |
| --- | --- | --- |
| 接口 | `GET /api/v1/servicemap`（`server/internal/api/servicemap.go`） | `POST /dependency_graph` |
| 边来源 | 跨服务 parent/child span 采样，**最近 30 分钟**、最多 300 条 trace（`servicemap.go:131-141`），页面 `note` 里明确写（`servicemap.go:153`） | 后端 dependency graph 聚合 |
| 边字段 | `count / errors / error_rate`（`AMapEdge`） | `callCount / callRate / errorRate / p99`（`utils.ts:51-61`） |
| 节点字段 | `requests / error_rate / p95_ms / downstream` | 由边聚合出的 `callRate / errorRate`（`utils.ts:37-43`），无 p95 |
| 颜色阈值 | ≤3% / 3–10% / >10%（`geometry.ts:5-8`） | errorRate>0 即红/橙（`utils.ts:79-90`） |

注意：我们的服务间边是**采样**（30 分钟 + 300 条），模型/工具节点是全窗口聚合 —— 两者时间口径不同，`note` 已写明。

### 5) 开箱即用

一条 trace（2 个服务，parent/child 跨服务）：
- 我们 ✅ 2 个节点 1 条边（边来自 span 父子关系，不要求 `peer.service`，`servicemap.go:217-224`）；
- 单服务 + 一次模型调用 ✅ 服务节点 + model 节点 1 条边；
- 单服务无外部调用 → 只有 1 个孤立节点，正常画图（全空态只在 `allNodes.length===0` 时触发，`topology.tsx:70-89`；筛选后空态 `:91-100`）。
SigNoz 同场景同样只有节点。

### 6) 改动建议

1. **P1（3h）** 加 kind 收窄开关（只看服务 / 只看模型+工具 / 全部）：我们现在把三类混在一张图里（`geometry.ts:13-15`），
   一个 LLM 服务接 5 个模型就会把服务间的边挤没。
2. **P2（2h）** 节点尺寸按 `requests` 映射（对齐 SigNoz 的 callRate→半径，`utils.ts:19-33`），让"大流量服务"一眼可辨。
3. **P2（1h）** 去掉页内 `TimeRange`（`topology.tsx:26-28`），统一顶栏 —— 与 `/problems` 同一处修复，可一起做。

---

## 7. 日志 `/logs`

我们：`src/pages/logs.tsx` + `components/logs/*`（QueryBar / FacetsSidePanel / LogList / LogDetailDrawer / SeverityChart / useLogQuery）

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:39` `LOGS='/logs/logs-explorer'`、`:41` `LOGS_PIPELINES='/logs/pipelines'`、`:45` `LOGS_INDEX_FIELDS='/logs-explorer/index-fields'` |
| 页面 | `pages/LogsExplorer/index.tsx:226-288`：`QuickFiltersLayout` → Toolbar（含 Live 按钮）：`LogExplorerQuerySection` → `LogsExplorerViewsContainer` |
| 视图枚举 | `pages/LogsExplorer/utils.tsx:14-20`：LIST / TIMESERIES / **TRACE** / TABLE / CLICKHOUSE |
| 视图渲染 | `container/LogsExplorerViews/index.tsx:328`（LIST）、`:431`（TIME_SERIES）、`:448`（TABLE）、`:386-448` 的 `showLiveLogs` 覆盖模式 |
| Live Logs | `pages/LogsExplorer/index.tsx:48-57`（`showLiveLogs` 状态，切到非 LIST 自动关闭）+ 独立页 `pages/LiveLogs` |
| 上下文 | `container/LogsExplorerContext`、`container/LogsContextList` |
| 详情 | `container/LogDetailedView`（右侧抽屉） |
| 其他能力 | Pipelines（`pages/Pipelines`）、Index fields（`pages/LogsSettings` / `container/LogsIndexToFields`） |

**我们多**：独立的「日志模式」页（`/logs/patterns`，SigNoz 无对应页）、命中数取自接口字段并在界面标注（`logs.tsx` 头注释）。

**我们缺**：Pipelines（日志解析/改写）、Index fields（字段索引管理）、Saved Views、`TRACE` 视图、日志详情里的「上下文前后 N 行」独立容器（我们有 `LogDetailDrawer` 的 context，但**未逐行核对**是否等价，标记 `未验证`）。

### 2) 交互差异

- **行点击**：两边都开右侧抽屉不跳页 ✅（我们 `LogDetailDrawer.tsx`）。
- **视图切换**：都是四视图以内 + URL 驱动；SigNoz 多了 `TRACE` 与 `CLICKHOUSE`（后者 `show:false`）。
- **QuickFilters**：SigNoz 动态字段 + 保存视图；我们固定 fields 的 facets（`data/facets.ts`）+ 可收起（`?facets=0|1`）。
- **Live**：SigNoz 是 LIST 视图的覆盖模式（`LogsExplorer/index.tsx:48-57`）；我们是独立 `panel=live` 视图（`components/logs/QueryBar.tsx`）—— 切换语义不同但结果等价。
- **时间选择**：都是顶栏 + 允许 URL 固定区间（我们 `logs.tsx` 的 `readPinned`）。

### 3) 信息架构

- 导航：SigNoz `Logs` 与 `Traces` 平铺，Pipelines/Index fields 是 `/logs` 下的子 tab；我们是「日志」组下 `日志` + `模式` 两项（`shell.tsx:43`）。
- 标题/面包屑：SigNoz 无面包屑；我们「日志 / 日志」。

### 4) 数据口径

两边都是「时间桶内 count」+ 严重级别分布；SigNoz 的频率图是 `LogsExplorerChart`（按 query 结果聚合），
我们是 `SeverityChart`（按 severity 分色）。桶边界与 step 策略不同，形状接近但数值不会逐点相等（我们 step 由 `useLogQuery` 统一）。

### 5) 开箱即用

一条 OTel trace **通常不含日志**（除非同 SDK 也发 logs）→ 两边都空。我们的空态给了「去接入 / 看数据源」的出口，SigNoz 是 `EmptyLogsSearch`。**打平**。

### 6) 改动建议

1. **P2（6h）** 加 Saved Views（对齐 `QuickFiltersLayout` 的 `savedViewProps`）：日志排障的 filter 组合最容易反复用。
2. **P2（8h）** Pipelines 最小版（解析/丢弃规则）—— 属于能力补齐，不是 APM 主线，可延后。
3. **P2（2h）** 把「模式」入口从侧栏独立项改回日志页的 tab，减少侧栏长度（SigNoz 就是子 tab）。**可选**，看 IA 评审结论。

---

## 8. 指标 `/metrics-explorer`

我们：`src/pages/metrics-explorer.tsx` + `components/metrics/*`

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:69` `METRICS_EXPLORER='/metrics-explorer/summary'`、`:70` explorer、`:71` volume-control |
| 页面 | `pages/MetricsExplorer/MetricsExplorerPage.tsx`；三个 tab 定义在 `pages/MetricsExplorer/constants.tsx:18-56`（Summary / Explorer / Volume Control） |
| Summary | `container/MetricsExplorer/Summary`（指标清单 + 写入量/活跃度） |
| Explorer | `container/MetricsExplorer/Explorer`（QueryBuilder + 图） |
| Volume Control | `container/MetricsExplorer/VolumeControl/components/VolumeControlTab`（feature gate，`MetricsExplorerPage.tsx:22`） |

**我们多**：公式（四则运算，`components/MetricFormula.tsx`）、Watchdog z-score 异常横幅、图例 avg/min/max/last、
图例→链路/日志跨信号下钻（`components/metrics/drilldown.ts`）、指标详情抽屉（metadata）。

**我们缺**：**Summary 页**（「哪些指标正在被写、写了多少」的唯一入口）、**Volume Control**（按指标控制/丢弃）、仪表盘导出。

### 2) 交互差异

- **查询构建**：SigNoz 用 QueryBuilder（选 attribute/aggregation/groupBy），**不生成 PromQL 字符串**；
  我们生成可见 PromQL 并允许直接编辑（`data/metrics.ts` 的 `buildExpression`）。前者更"表单"，后者更"专家"。
- **列设置**：都不适用（图表页）。
- **时间选择**：都跟顶栏。
- **图例交互**：我们点图例打开详情抽屉 + 下钻图标；SigNoz 图例点击是隐藏/显示序列（库默认）—— `未验证` SigNoz 新图表组件的图例行为。

### 3) 信息架构

- 导航：SigNoz `Metrics` 平铺（`menuItems.tsx:128-133`），Summary/Explorer/Volume 是页内 tab；我们侧栏「指标 / 指标」单页（`shell.tsx:46`）。
- 标题/面包屑：SigNoz 无；我们「指标 / 指标」。

### 4) 数据口径

- 我们：数据来自公司已有 Prometheus 协议采集（`metrics-explorer.tsx:1-3` 头注释），`series.length` 恒等于接口返回 → 不做估算。
- SigNoz：指标来自自建 `signoz_metrics`（含 span metrics），Summary 的 volume 来自 meter/usage API。
**「指标」在两边是不同数据源**：SigNoz 的 APM 指标就是 span metrics，我们的 APM 指标是 trace 明细算出来的，
指标页则完全指向外部 Prometheus。这解释「为什么我们的服务页不需要 collector」。

### 5) 开箱即用

一条 OTel trace：两边都可能空（SigNoz 需要 span-metrics processor 产出 `signoz_*`；我们需要 Prometheus 有指标）。
**数据源依赖不同，都符合预期**；我们的空态写明「未配置 PROM_URL」这类原因，比 SigNoz 的「No data」更可诊断。

### 6) 改动建议

1. **P1（8h）** 加 Summary 视图：列出指标名 + 当前是否有数据 + 最近一次写入时间（我们已有 `/metrics/catalog`，补 volume 聚合即可），
   对齐 `container/MetricsExplorer/Summary` 的定位。这是「用户不知道有哪些指标」的唯一解法。
2. **P2（6h）** 指标详情抽屉补「使用情况」：哪些服务页/图表引用了它（成本与下线决策的依据）。
3. **P2** Volume Control 不做（我们只是查询方，写入控制在采集侧）。

---

## 9. 基础设施 `/hosts`、`/containers`

我们：`src/pages/infra-detail.tsx`（hosts/databases/middleware 共用）+ `src/pages/containers.tsx` + `components/infra/*`、`components/containers/*`

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:65` `INFRASTRUCTURE_MONITORING_HOSTS`、`:66` `.../kubernetes?category=<entity>`（默认 `containers`） |
| 页面 | `pages/InfrastructureMonitoring/InfrastructureMonitoringPage.tsx` + `constants.tsx:19/32` |
| Hosts | `container/InfraMonitoringHostsV2/Hosts.tsx` + `table.config.tsx` + `StatusFilter.tsx` |
| K8s | `container/InfraMonitoringK8sV2`（pod / deployment / statefulset / daemonset / job / namespace / node / cluster 等 entity 维度） |

**我们多**：`/databases`、`/middleware` 两个 SigNoz 没有的独立入口（SigNoz 把 DB/MQ 放在 Messaging Queues 与指标里）；
容器页的透视矩阵 + 散点图（`components/containers/ContainerPivot.tsx`、`ContainerScatter.tsx`）；
抽屉内的「本行 vs 同 namespace 中位数 vs 全体中位数」对比（`ContainerDrawer.tsx`）。

**我们缺**：K8s 实体维度（我们只有 container 一层，`/containers`）；pod/deployment 级别的状态与重启归因；
SigNoz 的 host 详情（`InfraMonitoringHostsV2` 的 drawer）里的指标图（我们有 drawer，但只有行内数字，`InfraDrawer.tsx`）。

### 2) 交互差异

- **行点击**：两边都是右侧抽屉 + `?activeId=`（我们 `infra-detail.tsx:12`、`containers.tsx:11`）✅ 一致。
- **筛选**：SigNoz `StatusFilter` + QuickFilters（资源属性）；我们是页内下拉（选项从当前返回行去重，`containers.tsx:6-8` 注释）。
- **列设置**：两边都无。
- **时间选择**：都跟顶栏（我们 `useGlobalWin`）。

### 3) 信息架构

SigNoz 把 Infrastructure 当一个模块（hosts / kubernetes 两个 tab）；我们拆成「主机 / 容器 / 数据库 / 中间件」四个侧栏项（`shell.tsx:47-52`）。
我们的页面标题/面包屑更明确（「基础设施 / 主机」），SigNoz 无 H1。

### 4) 数据口径

我们：Prometheus 侧现成指标（`node_exporter` / `container_*` / `mysqld_exporter` …），只查询不写入（`infra-detail.tsx:1-4`、`containers.tsx:1-4`）。
SigNoz：`signoz_metrics` 里的 host/k8s 指标，维度来自 resource attributes。
**不存在可对照的同名指标**，两边的「CPU%」分母口径也不同（未核对我们后端表达式，标记 `未验证`）。

### 5) 开箱即用

一条 OTel trace 不带 host metrics（除非 `hostmetrics` receiver）→ 两边都空。**打平**。

### 6) 改动建议

1. **P2（8h）** 补 K8s 实体维度（pod / deployment）：`/containers` 已有 `namespace × node` 透视，扩成 `category` 参数即可复用表格与抽屉。
2. **P2（3h）** `InfraDrawer` 加一张 CPU/内存时序图（对齐 SigNoz host 详情），现在只有静态数字。

---

## 10. 漏斗 `/traces/funnel`

我们：`src/pages/traces-funnel.tsx`（156 行）+ `components/funnel/*`

### 1) SigNoz 对应实现 / 我们缺什么、多什么

| 层 | SigNoz（文件:行） |
| --- | --- |
| 路由 | `constants/routes.ts:54` `TRACES_FUNNELS='/traces/funnels'`；`:55` `TRACES_FUNNELS_DETAIL='/traces/funnels/:funnelId'` |
| 列表页 | `pages/TracesFunnels/index.tsx:78-117`：Header + SearchBar（搜索/排序/新建）+ `FunnelsList` + `CreateFunnel` modal + `FunnelsEmptyState` |
| 详情页 | `pages/TracesFunnelDetails/TracesFunnelDetails.tsx:30-48`：`FunnelConfiguration` + `FunnelResults` |
| 步骤模型 | `pages/TracesFunnels/constants.ts:1-50`：`service_name` / `span_name` / `filters` / **`latency_pointer: start|end`** / **`has_errors`** |
| 结果面板 | `pages/TracesFunnelDetails/components/FunnelResults/`：`OverallMetrics.tsx:8-17`（转化率）、`FunnelGraph.tsx`、`StepsTransitionMetrics.tsx:25-40`（步间转化率）、`FunnelMetricsTable`、`TopSlowestTraces.tsx`、`TopTracesWithErrors.tsx` |

**我们多**：
- **自动 bootstrap 步骤**：首次进入用当前窗口的真实前两个服务（单服务时退化为 `service:X` → `service:X kind:llm`，`traces-funnel.tsx:46-71`），
  SigNoz 是空状态 + 手动创建 → **我们更容易「一进来就有东西」**；
- 右侧「该步链路样本」可直接点进详情（`FunnelTraces` + `onOpen`，`traces-funnel.tsx:147-150`）；
- 口径写在页面上（条宽 = count[i]/count[0]，`traces-funnel.tsx:104-106`）。

**我们缺**：
- **保存/列表/多次查看**（SigNoz 是 CRUD + 详情页，`TracesFunnels` + `TracesFunnelDetails`）；
- **步骤级 `latency_pointer`（span start / end）与 `has_errors` 条件**（`TracesFunnels/constants.ts:37-50`）—— 我们只有 `{name, filter}`；
- **步间转化率明细**（`StepsTransitionMetrics.tsx:25-40`）与**最慢/带错误链路 top N**（`TopSlowestTraces.tsx`、`TopTracesWithErrors.tsx`）；
- **按 service + span 两段式选择**（SigNoz 是 service_name 与 span_name 分两个输入，我们是自由 filter 字符串）。

### 2) 交互差异

- **步骤编辑**：SigNoz 用下拉（服务/span）+ 条件行；我们用一条 DSL 字符串（`service:api-gateway`）。
  前者零学习成本但要下拉数据源，后者需要记语法 —— 我们已有 chips/值建议（`TraceQueryBar`）可复用。
- **运行**：我们区分 draft / submitted，点「运行」才发请求（`traces-funnel.tsx:37-39`、`:95`）；SigNoz 详情页改步骤即时重算（`未逐行核对`）。
- **时间选择**：都跟顶栏。

### 3) 信息架构

- 导航：SigNoz `/traces` 与 `/traces/funnels` 在 Traces 模块内（`TracesModulePage/constants` 的子 tab，`docs/reference/signoz/A-logs-traces.md:14` 已核对）；我们侧栏把「漏斗」平铺在 APM 组第三项（`shell.tsx:39`）。
- 标题/面包屑：SigNoz 无面包屑；我们「APM / 漏斗」。

### 4) 数据口径

- 我们：`GET /api/v1/traces/funnel`，`count[i] = 走到第 i 步的链路数`（同一 trace 按 **步骤顺序** 收窄，不要求 span 时间递增，`server/internal/api/funnel_api.go:17-40`），
  `conversion[i] = count[i]/count[0]`。
- SigNoz：后端 funnel API（`未验证`具体路径与语义），但步骤模型含 latency pointer，说明它按 **span 时间点**（start/end）判定，语义比我们更细。

### 5) 开箱即用

一条 trace（单服务）：
- 我们：bootstrap 会把两步退化成 `service:X` → `service:X kind:llm`（`traces-funnel.tsx:60-66`），若该 trace 无 LLM span 则第 2 步为 0，页面仍有内容（两根柱子）；
- SigNoz：空状态 + 引导创建 → 无内容。
**我们更好**。

### 6) 改动建议

1. **P1（8h）** 加保存/列表：`POST/GET /api/v1/funnels` + `/traces/funnel` 的列表页（对齐 `pages/TracesFunnels/index.tsx:78-117`），
   否则每次分析都要重填步骤。
2. **P1（6h）** 步骤加 `has_errors` 与 `latency_pointer` 两个可选条件（`funnel_api.go` 的 step 校验 + 前端 `FunnelStepEditor.tsx`），
   对齐 `TracesFunnels/constants.ts:37-50`。
3. **P2（4h）** 补「步间最慢/带错误链路 top N」（对齐 `TopSlowestTraces.tsx`、`TopTracesWithErrors.tsx`），现在只有统一样本列表。

---

## 11. 口径对照速查表（RPS / 错误率 / p99 / Apdex）

| 指标 | 我们（实现位置） | SigNoz（实现位置） | 是否可直接对照 |
| --- | --- | --- | --- |
| RPS / 吞吐 | trace 数 ÷ 窗口秒数（服务页 `ServiceKpiStrip.tsx:56-58`；列表只给窗口内请求数） | `rate(signoz_latency.count)` / `rate(signoz_calls_total)`（`OverviewQueries.ts:244-297`、`ServiceMetricsQuery.ts:157-168`） | ❌ span vs trace |
| 错误率 | 错误链路数 ÷ 链路数 ×100（`health.ts:15-17`、`ServiceKpiStrip.tsx:61-62`） | `B*100/C`，B/C 都是 rate（`constant.ts:31`、`ServiceMetricsQuery.ts:178`、`OverviewQueries.ts:299-401`） | ❌ span vs trace |
| P99 | trace 明细最近秩（>24h 直方图估算） | `signoz_latency.bucket` 的 p99 分位（`ServiceMetricsQuery.ts:23-27`）/ `duration_nano` p99（`OverviewQueries.ts:84-104`） | ❌ 分位来源不同 |
| Apdex | `(satisfied + tolerating/2)/total`，T 默认 500ms（`useServiceApm.ts:16`、`ServiceKpiStrip.tsx:68-71`） | `((B + C)/2)/A`，B/C 为 `le ≤ T` 与 `le ≤ 4T` 的 count（`constant.ts:33-36`、`OverviewQueries.ts:113-121`）；T 单位秒可配（`ApDex/ApDexSettings.tsx:34-44`） | ⚠️ 公式等价，分母不同（span 计数 vs trace 数） |
| 服务列表排序默认 | 请求数降序（`apps.tsx:36`） | P99 降序（`BaseColumnOptions.ts:22`） | ❌ 默认视图不同 |
| 服务地图边 | `count/errors/error_rate`，30 分钟采样 300 条 trace（`servicemap.go:131-153`） | `callCount/callRate/errorRate/p99`（`Servicemap/utils.ts:51-61`） | ❌ 时间窗不同 |
| 异常计数 | Problem 内事件数（规则引擎产出） | 异常事件次数（`exceptionCount`，`AllError/index.tsx:394-400`） | ❌ 对象不同 |

**结论**：页面副标题/图例里凡是出现「RPS / 错误率 / P99」的地方，都应该显式标注口径（trace 级 vs span 级）。
目前 `/apps` 与 `ServiceKpiStrip` 已经写了，`/traces` 的 timeseries 与 `/topology` 还缺。

---

## 12. 汇总表：页面 × SigNoz 对应 × 差距 × 建议 × 优先级

| 页面（我们） | SigNoz 对应（路由 / 页面 / 组件） | 主要差距 | 建议（≤3 条） | 优先级 | 预估 |
| --- | --- | --- | --- | --- | --- |
| `/apps` `apps.tsx` + `ServiceTable.tsx` | `/services` · `pages/Services/index.tsx:4` → `container/ServiceApplication/index.tsx:10`（`ServiceMetricTable` / `ServiceTracesTable`） | 无列级过滤、无分页（`ROW_CAP=200`）、无拖列宽；抽屉删除后残留 `activeId` 与「抽屉」注释；口径是 trace 级而非 span 级 | ① 列级过滤 + 拖列宽 ② 清理 `activeId`/`onOpen` 残留 ③ 分页或虚拟滚动 | P2 / P2 / P2 | 4h / 0.5h / 2h |
| `/apps/:name` `service.tsx` | `/services/:servicename` · `pages/MetricsApplication/MetricsApplication.tsx:27-43`（3 tab + ApDex 卡） | 缺「每个 operation 一张图」、DB/External 只有表没有时序、无图上刷选改时间；概览与指标 tab 曲线重叠 | ① DB/External 补时序（后端补 series）② 操作 tab 加所选 operation 的分位时序 ③ 去重概览/指标曲线 | P1 / P1 / P2 | 8h / 7h / 2h |
| `/traces` `ApmTraceExplorer.tsx` | `/traces-explorer` · `pages/TracesExplorer/index.tsx:237-334` + `TOOLBAR_VIEWS`（list/timeseries/trace/table） | **facets 侧栏在 traces 上返回 400**（`facets.go:85-88`）；缺 SpanDrawer 行内预览、导出、Saved Views、查询取消；无 `trace` 视图 | ① facets 实现或隐藏（顺手改注释 501→400）② List 加 SpanDrawer ③ 卡片支持中键新开 | P0 / P1 / P1 | 6h / 8h / 3h |
| `/trace/:id` `trace.tsx` | `/trace/:id` · `pages/TraceDetailsV3/index.tsx:10-50` + `constants.ts:8-60` | 缺 Color by 5 资源字段、MissingSpansBanner、span 分位（SpanPercentile）、trace 下载；页内 tab 不写 URL | ① Color by 扩到 5 字段 ② 补缺失父 span 提示 ③ `view` 提到 URL | P1 / P1 / P2 | 4h / 3h / 1h |
| `/problems` `problems.tsx` | `/exceptions` · `pages/AllErrors/index.tsx:25-99` + `container/AllError`（列 `:380-440`，URL 分页 `:441-478`，`POST /listErrors`） | **只有阈值命中的 Problem，没有原始异常**（`analyzer.go:96-103` 要求 count≥20）；无列级过滤/服务端分页；页内 `TimeRange` 与顶栏并存 | ① 加「原始异常」tab（聚合 `store.ErrorGroup`）② 列级过滤 + 服务端分页写 URL ③ 去掉页内 TimeRange | P0 / P1 / P2 | 7h / 6h / 1h |
| `/problems/:id` `problem.tsx` | `/error-detail` · `pages/ErrorDetails/index.tsx:20-112` + `container/ErrorDetails` | SigNoz 有 next/prev 异常导航；我们详情更强（时间线/诊断/影响面/关联链路） | ① 补 next/prev ② 不做其他（已超出 SigNoz） | P2 | 3h |
| `/topology` `topology.tsx` | `/service-map` · `modules/Servicemap/ServiceMap.tsx:66-118` + `Map.tsx:19-58` + `utils.ts:19-80` | 三类实体（service/tool/model）混排无收窄；节点尺寸不映射流量；无资源属性过滤；页内 TimeRange | ① kind 收窄开关 ② 节点尺寸映射请求量 ③ 去掉页内 TimeRange | P1 / P2 / P2 | 3h / 2h / 1h |
| `/logs` `logs.tsx` | `/logs/logs-explorer` · `pages/LogsExplorer/index.tsx:226-288` + `container/LogsExplorerViews` | 缺 Saved Views、Pipelines、Index fields、`TRACE` 视图 | ① Saved Views ② Pipelines 最小版 ③（可选）模式入口改子 tab | P2 / P2 / P2 | 6h / 8h / 2h |
| `/metrics-explorer` `metrics-explorer.tsx` | `/metrics-explorer/summary|explorer|volume-control` · `pages/MetricsExplorer/constants.tsx:18-56` | 缺 Summary（指标清单/写入量）、Volume Control；我们多了公式/异常横幅/跨信号下钻 | ① 加 Summary 视图 ② 详情抽屉补「被谁引用」③ 不做 Volume Control | P1 / P2 / — | 8h / 6h / — |
| `/hosts` `/containers` | `/infrastructure-monitoring/hosts|kubernetes` · `container/InfraMonitoringHostsV2`、`InfraMonitoringK8sV2` | 缺 K8s 实体维度（pod/deployment/…）；抽屉缺时序图；我们多了 databases/middleware 与容器透视/散点 | ① 容器页扩 `category` 支持 pod/deployment ② 抽屉加 CPU/内存时序 | P2 / P2 | 8h / 3h |
| `/traces/funnel` `traces-funnel.tsx` | `/traces/funnels` + `/traces/funnels/:funnelId` · `pages/TracesFunnels/index.tsx:78-117`、`TracesFunnelDetails.tsx:30-48`、`TracesFunnels/constants.ts:1-50` | 无保存/列表；步骤缺 `latency_pointer`/`has_errors`；缺步间转化率明细与 top 慢/错误链路 | ① 保存/列表 ② 步骤条件扩展 ③ 补 top N 链路面板 | P1 / P1 / P2 | 8h / 6h / 4h |

---

## 13. 「一条 OTel trace」开箱即用验收清单

固定场景：灌入一条标准 OTel trace（service A → service B，含一个 db span），窗口 6h。

| 页面 | 我们 | SigNoz | 说明 |
| --- | --- | --- | --- |
| `/apps` | ✅ 2 行 | ✅ 2 行（需 span metrics 或 span 表 API 可用） | 我们是 trace 计数，SigNoz 是 span 速率 |
| `/apps/:name` | ✅ KPI/RED/指标/操作/DB；外部调用空并说明原因 | ⚠️ Apdex/ops 图依赖 `signoz_latency.bucket` | 我们更好 |
| `/traces` | ✅ `trace/table/list/timeseries` 都有；**facets 400** | ✅ | facets 是唯一坏入口 |
| `/trace/:id` | ✅ 全部 tab 有内容 | ✅ | 打平 |
| `/problems` | ❌ 空（阈值：count≥20 且 rate≥10%，`analyzer.go:96-103`） | ✅ 1 行异常 | **最大缺口** |
| `/topology` | ✅ 2 节点 1 边（父子 span 推导，`servicemap.go:217-224`） | ✅ 2 节点 1 边 | 打平 |
| `/logs` | ❌ 空（trace 不含日志） | ❌ 空 | 打平 |
| `/metrics-explorer` | ❌ 空（无 Prometheus 指标） | ❌ 空（无 span metrics） | 数据源不同 |
| `/hosts` `/containers` | ❌ 空（无 hostmetrics） | ❌ 空 | 打平 |
| `/traces/funnel` | ⚠️ 有内容（自动 bootstrap 两步） | ❌ 需先创建 funnel | 我们更好 |
