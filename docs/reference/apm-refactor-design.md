# APM 重构设计：SigNoz 0.157.2 源码级对齐

> 状态：已实施（2026-12-23 起按本文完成 APM 重构；实施验证记录见 §13，设计基线仍保留供追溯）。
> 基线源码：`/home/cyl/signoz-0.157.2.tar.gz`（用户提供的 `/home/cyl/signoz-0.157.2.tar` 实际文件为 `.tar.gz`），已解压到仓库外 `/tmp/signoz-0.157.2/signoz-0.157.2`。
> 基线仓库：`obs-platform` 当前工作树（前端 `src/`、后端 `server/`、契约 `api/openapi.yaml`）。
> 关联文档：`docs/reference/apm-signoz-source-alignment.md`（旧基线审计，已同步指向本文）。

## 0. 结论摘要与已定决策

### 0.1 一句话目标

以 SigNoz 0.157.2 的 **Services / Traces Explorer / Trace Detail / Funnels / Service Map / Exceptions** 源码语义为参照，把 obs-platform 的 APM 产品面从“多套临时接口 + 扁平路由 + 漏斗单页工具”重构为“共用统一查询内核、路径归属清晰、数据契约一致、可持久化可回放的 APM 产品面”。

本次不保留历史数据、旧 API、旧路由兼容层（用户已确认）；旧代码在实施阶段删除，不新建 `legacy redirect`。

### 0.2 核心设计决策（实施前已定）

| # | 决策 | 说明 |
|---|---|---|
| D1 | **菜单聚合为 APM 四项：服务 / 链路 / 服务地图 / 异常** | 「链路」页内再分两个深链 Tab：`探索`（Explorer）与 `漏斗`（Funnels），对齐 SigNoz `TracesModulePage` 的 `Explorer` + `Funnels`。不再把「漏斗」作为 APM 一级并列项，避免出现“链路 / 链路漏斗”这种重复命名。 |
| D2 | **APM 路由统一在 `/apm/*` 命名空间，按路径归属** | 路径决定菜单/面包屑/高亮，不再依赖 `?type=llm`、`?filter=kind:llm`、`?kind=eval_schedule` 判定。AI 可观测保留 `/llm/*`，与 APM 彻底分路径。 |
| D3 | **无历史兼容（全新 schema / API / 路由）** | 删除旧 `/apps`、`/traces`、`/trace/:id`、`/traces/funnel`、`/topology`、`/problems` 等 APM 页面路由及对应旧 API 契约；所有内部链接、测试、OpenAPI 一次性迁移。 |
| D4 | **漏斗是 Funnels 资源（列表 + 详情 + 持久化）** | 对齐 SigNoz：`/apm/traces/funnels` 列表、`/apm/traces/funnels/:funnelId` 详情；支持创建、重命名/描述、步骤保存/自动保存、删除、分析。 |
| D5 | **统一查询入口 `POST /api/v1/query` 覆盖 traces/spans** | 所有 APM 列表/图表/KPI 使用同一个查询信封（`signal`/`filter`/`groupBy`/`aggregations`/`step`/`requestType`），不再让每个页面拼各自 SQL 或静默降级。 |
| D6 | **严格过滤契约：未知字段 400，不降级全文搜索** | 沿用现有 `checkTraceFilterFields` 方向并覆盖所有查询信号；字段白名单、排序白名单、上限统一由服务端校验。 |
| D7 | **分析数据 SQLite + Doris 双实现的 `Store` 契约** | 新增 APM 查询/漏斗/服务地图/异常聚合能力必须同时实现 SQLite 与 Doris；schema 同步落在 `server/internal/store/sqlite/schema.go` 与 `server/internal/store/doris/schema/001_core.sql`。 |
| D8 | **语义口径显式写入页面与 API 文档** | 服务归属、Trace 行口径、漏斗时间顺序、异常分组键、p99 最近秩、数据缺失/降级都在 UI/README/OpenAPI 说明，不做“看起来成功但数字不对”的静默补全。 |

### 0.3 目标信息架构与路由

| 菜单（APM 组） | 路由 | 页面/说明 |
|---|---|---|
| 服务 | `/apm/services` | 服务列表（服务类型筛选、搜索、排序、分页、服务看板入口） |
| 服务详情 | `/apm/services/:serviceName` | 默认 `?tab=overview`；`overview` / `operations` / `db` / `external` 四视图 |
| 链路 | `/apm/traces` | Traces 模块外壳，页内 Tab：`探索`（默认）/ `漏斗` |
| 漏斗列表 | `/apm/traces/funnels` | 漏斗列表：搜索、排序、新建、打开详情、删除 |
| 漏斗详情 | `/apm/traces/funnels/:funnelId` | 步骤配置（服务/span/过滤/延迟指针/错误条件）+ 结果面板，自动保存 |
| 链路详情 | `/apm/traces/:traceId` | Trace Detail V3：Overview（瀑布/统计/火焰图/拓扑/评估/评论）+ Thread（AI 对话线程）+ Span 详情侧栏 |
| 服务地图 | `/apm/service-map` | 服务/工具/模型拓扑图、边指标、节点筛选与详情下钻 |
| 异常 | `/apm/exceptions` | 异常分组列表（Quick Filters + 分页排序） |
| 异常详情 | `/apm/exceptions/:groupId` | 异常执行详情（`?errorId=&timestamp=`），上一处/下一处，关联 Trace |

> 关联边界：AI 可观测的 `/llm/traces`、`/llm/apps/*` 等仍由 AI 菜单拥有；APM 页面只通过显式动作跳到链接目标，不通过共享路径或 query 参数改变侧栏归属。

## 1. 范围、边界与非目标

### 1.1 本次 Goal（仅文档）交付范围

- 本文件：`docs/reference/apm-refactor-design.md`，必须覆盖：
  1. SigNoz 0.157.2 源码级基线与关键文件/行号；
  2. obs-platform 当前 APM 实现审计与逐项差距；
  3. 目标 IA、路由、页面状态机与交互；
  4. 目标查询/过滤语义、API 与 OpenAPI 契约；
  5. SQLite + Doris 目标 schema/索引/查询与权限/审计；
  6. 六个能力域的源码级深度设计：服务（含详情）、链路（含详情）、漏斗、服务地图、异常；
  7. 分阶段实施计划、测试矩阵、验收条件、风险与待决问题。
- 同步更新旧文档 `docs/reference/apm-signoz-source-alignment.md` 的入口与基线说明。

### 1.2 明确不做（Out of scope）

- 不修改 `src/`、`server/`、`api/openapi.yaml`、脚本、生成物；不构建/部署/重启服务。
- 不重构 AI 可观测（`/llm/*`、评估、Prompt、数据集、Playground、监控器等）、日志、指标中心、Explore、Dashboard Studio、基础设施专题页、告警/SLO/成本；仅在 APM 页面提供的跨产品跳转处说明边界。
- 不修改 SigNoz 上游源码；不移植其私有服务（如 SigNoz Cloud/AI Assistant/企业计费）。
- 不执行数据库迁移；只给出 schema/迁移策略。
- 不保留历史数据、旧 API 或旧路由兼容（按用户确认）；文档需给出一次性清理清单。

### 1.3 源码阅读与引用约定

- SigNoz 引用路径相对于 `/tmp/signoz-0.157.2/signoz-0.157.2`，形如 `frontend/src/...:line` 或 `pkg/...:line`；行号为 0.157.2 解压包实际行号。
- obs-platform 引用路径相对于仓库根，形如 `src/...:line`、`server/...:line`。
- 「当前obs」= 2026-12-23 工作树实现，包含本轮之前已完成的 metrics/Explore/Dashboard 改动；本文所有“当前行为”以该工作树为准。

## 2. SigNoz 0.157.2 源码基线（实测解压包）

### 2.1 版本与目录盘点

- 用户给的路径是 `/home/cyl/signoz-0.157.2.tar`，实际文件为 `/home/cyl/signoz-0.157.2.tar.gz`（17 MB）；解压命令：`tar -xzf /home/cyl/signoz-0.157.2.tar.gz -C /tmp/signoz-0.157.2`。
- 解压根：`/tmp/signoz-0.157.2/signoz-0.157.2`；目录结构包含 `frontend/`、`pkg/`、`ee/`、`cmd/`、`tests/`、`deploy/`、`conf/`。
- 版本证据：目录名 `signoz-0.157.2`；`pkg/version/version.go` 暴露 `Build.Version()/Variant()`；`frontend/package.json` 版本字段为 `1.0.0`（前端包自身版本，不代表 SigNoz 产品版本）。
- APM 核心源码范围：
  - 前端：`frontend/src/constants/routes.ts`、`frontend/src/container/SideNav/menuItems.tsx`、`frontend/src/AppRoutes/*`、`frontend/src/pages/{TracesModulePage,TracesExplorer,TraceDetailsV3,Services,MetricsApplication,TracesFunnels,TracesFunnelDetails,AllErrors,ErrorDetails}`、`frontend/src/container/{TracesExplorer,ServiceApplication,MetricsApplication,AllError,ErrorDetails}`、`frontend/src/modules/Servicemap`。
  - 后端：`pkg/query-service/app/http_handler.go`（传统 APM/errors/service-map 路由）、`pkg/apiserver/signozapiserver/{querier,tracedetail}.go`、`pkg/modules/services`、`pkg/modules/tracefunnel`、`pkg/modules/tracedetail`、`pkg/types/{servicetypes,tracefunneltypes,spantypes,querybuildertypes}`、`pkg/telemetryschema/tracestelemetryschema`。

### 2.2 信息架构、导航与路由（源码事实）

| 主题 | SigNoz 源码证据 | 语义/标签 |
|---|---|---|
| 路由常量 | `frontend/src/constants/routes.ts:6-15,28-29,54-55` | `SERVICE_METRICS=/services/:servicename`、`SERVICE_TOP_LEVEL_OPERATIONS=/services/:servicename/top-level-operations`、`SERVICE_MAP=/service-map`、`TRACE_DETAIL=/trace/:id`、`TRACES_EXPLORER=/traces-explorer`、`APPLICATION=/services`、`ALL_ERROR=/exceptions`、`ERROR_DETAIL=/error-detail`、`TRACES_FUNNELS=/traces/funnels`、`TRACES_FUNNELS_DETAIL=/traces/funnels/:funnelId` |
| 左侧主导航 | `frontend/src/container/SideNav/menuItems.tsx:101-193` | `Services`、`Logs`、`Traces`、`Metrics`、`Infrastructure`、`Integrations`、`Exceptions`、`External APIs`、`AI Observability`、`Cost Meter`、`Messaging Queues`、`Service Map`；`HOME`/`Alerts`/`Dashboards` 为 primary（`:80-99`） |
| Traces 模块 Tab | `frontend/src/pages/TracesModulePage/constants.tsx:11-35`；`TracesModulePage.tsx:11-32` | `Explorer`（`/traces-explorer`）与 `Funnels`（`/traces/funnels`）是同一 Traces 模块内两个 Tab；详情分支 `TRACES_FUNNELS_DETAIL` 渲染 `TracesFunnelDetails`；Tab 图标分别为 `Compass`、`Cone` |
| Funnels 页面命名 | `frontend/src/pages/TracesFunnels/components/Header/Header.tsx:1-9` | 标题 `Funnels`，副标题 `Create and manage tracing funnels.`；没有“链路漏斗”这个英文导航词 |
| AppRoutes 映射 | `frontend/src/AppRoutes/pageComponents.ts:7-52`；`frontend/src/AppRoutes/routes.ts:91-113,189-224` | Services、ServiceMetrics、ServiceTopLevelOperations、ServiceMap、TracesExplorer、TracesFunnels、TracesFunnelDetails、TraceDetailV3、AllErrors、ErrorDetails 全为独立路由组件 |
| 与 obs 的 IA 差异 | obs `src/shell.tsx:43-50` 目前把 `服务/链路/漏斗/服务地图/异常` 五项平铺在 APM 组 | SigNoz 的 Funnels 是 Traces 内 Tab，不是与 Traces 并列的顶层菜单；`Service Map`、`Exceptions` 是 SigNoz 主导航项（obs 归入 APM 组是产品选择，但路由/高亮必须稳定） |

### 2.3 Services（列表 + 服务详情）源码事实

- 前端列表：`frontend/src/pages/Services/index.tsx:4-10` 只是 `ServicesApplication` 外壳；`frontend/src/container/ServiceApplication/index.tsx:12-27` 根据 feature flag `USE_SPAN_METRICS` 选择 `ServiceMetrics` 或 `ServiceTraces` 视图。
- 列表表格列：`frontend/src/container/ServiceApplication/Columns/BaseColumnOptions.ts:11-31`、`ColumnContants.ts:1-17`、`ServiceColumn.ts:9-54`：服务名、P99、错误率（% of total）、Operations 等；支持列排序/筛选/搜索（`Filter/FilterDropdown.tsx`、`Columns/GetColumnSearchProps.tsx`）。
- 服务详情：`frontend/src/pages/MetricsApplication/MetricsApplication.tsx:22-73`：`MetricsApplicationTab` 仅三个 Tab：`Overview`、`DB Call Metrics`、`External Metrics`（`types.ts:8-18`、`TAB_KEY_VS_LABEL` `types.ts:14-18`）；Tab 写入 URL `?tab=`；`ApDexApplication` 与 `ResourceAttributesFilter` 在页头；`TopLevelOperations` 是独立路由/页面（`ROUTES.SERVICE_TOP_LEVEL_OPERATIONS`）。
- 服务列表后端接口：`pkg/query-service/app/http_handler.go:362-371`：`POST /api/v2/services`（新 QBv5）、`GET /api/v1/services/list`、`POST /api/v2/service/top_operations`、`POST /api/v1/service/top_level_operations`、`POST /api/v2/service/entry_point_operations`。
- 服务聚合语义（重要）：`pkg/modules/services/implservices/module.go:152-219`：
  - 入参 `servicetypesv1.Request`：`start`/`end` 为纳秒字符串，`tags` 为 IN/NOT IN 条件（`pkg/types/servicetypes/servicetypesv1/servicetypesv1.go:3-18`）；
  - 过滤表达式固定加 scope：`isRoot = true OR isEntryPoint = true`（`module.go:175-181`），即服务列表按根/入口 span 统计，不把子 span 重复算进服务调用数；
  - 聚合：`p99(duration_nano)`、`avg(duration_nano)`、`count()`、`countIf(status_code = 2)`、`countIf(response_status_code >= 400 AND response_status_code < 500)`（`module.go:205-211`）；
  - 输出字段 `ResponseItem`：`serviceName,p99,avgDuration,numCalls,callRate,numErrors,errorRate,num4XX,fourXXRate,dataWarning.topLevelOps`（`servicetypesv1.go:20-36`）；`numErrors` 是 status_code=2（error）口径，4xx 单独统计；
  - top operations：按 `name` 分组输出 `p50/p95/p99,numCalls,errorCount`，按 p99 降序，limit 1..5000（`module.go:306-374,377-412`）。
- 前端/后端服务详情数据来源还包括 `frontend/src/container/MetricsApplication/MetricsPageQueries/{OverviewQueries,ExternalQueries,DBCallQueries,TopOperationQueries}.ts`（均走 QBv5 查询）。

### 2.4 Traces Explorer / Trace Detail 源码事实

- Traces 页面：`frontend/src/pages/TracesExplorer/index.tsx:66-185,237-337`：
  - `QueryBuilder` 管理 `stagedQuery/currentQuery/panelType`，`useShareBuilderUrl` 把查询写 URL；
  - 左侧 `QuickFiltersLayout`（Saved Views + Quick Filters）+ 顶部 `Toolbar`（视图切换、Run/Cancel、自动刷新）+ `QuerySection`；
  - 读取 URL `panelTypes`，视图枚举来自 `ExplorerViews`；取消通过 `queryClient.cancelQueries`；
  - 视图列表 `frontend/src/pages/TracesExplorer/constants.ts:1-35`：`list`、`timeseries`、`trace`、`table`（`clickhouse` 隐藏），分别渲染 `ListView`、`TimeSeriesView`、`TracesView`、`TableView`；
  - `QuerySection`（`container/TracesExplorer/QuerySection/index.tsx:7-25`）在 list/trace 视图只显示 Where 条件，其他视图显示完整 QueryBuilder（聚合/分组/排序/limit）；
  - 数据请求通过 `useGetQueryRange` → `/api/v5/query_range`（`frontend/src/pages/TracesExplorer/index.tsx:48-52`；后端路由 `pkg/apiserver/signozapiserver/querier.go:25-31`）。
- Trace Detail：
  - 路由组件 `frontend/src/pages/TraceDetailsV3/index.tsx:11-53`：根据 tab 切换 `TraceDetailsOverview` / `TraceDetailsThread`；
  - Header：`TraceDetailsHeader.tsx:57-190`：Trace ID、返回、TraceDetailsTabs、过滤条件、Analytics、TraceOptionsMenu、下载；
  - Overview 组件体系：`TraceDetailsOverview.tsx`、`TraceWaterfall/TraceWaterfall.tsx`、`TraceFlamegraph/TraceFlamegraph.tsx`、`SpanDetailsPanel/*`（概览/Analytics/Events/LinkedSpans/SpanLogs/SpanPercentile/AI Messages）；
  - 线程视图：`TraceDetailsThread/*`（AI span 按时间线排列、分页 cursor、span 选择）；
  - Span 属性动作：`SpanDetailsPanel/hooks/useSpanAttributeActions.ts` 支持按属性过滤跳回 `/traces-explorer`；
  - 后端 detail API（`pkg/apiserver/signozapiserver/tracedetail.go:14-231`）：
    * `GET /api/v1/traces/{traceID}/summary`
    * `POST /api/v4/traces/{traceID}/waterfall`
    * `POST /api/v1/traces/{traceID}/aggregations`
    * `POST /api/v3/traces/{traceID}/flamegraph`
    * `GET /api/v1/traces/{traceID}/thread`
    * `GET /api/v1/traces/{traceID}/highlights`
    * `GET /api/v1/traces/{traceID}/spans`、`/spans/{spanID}`、`/children`、`/descendants`、`/ancestors`；
    * 这些 handler 统一通过 `CheckResources(...ResourceTelemetryResourceTraces.Scope(VerbRead))` 鉴权。
- Trace 查询字段/请求模型：`pkg/types/querybuildertypes/querybuildertypesv5`；`querier.go:26-61` 的示例展示 `schemaVersion/start/end/requestType/compositeQuery.queries[]`，builder query 支持 `signal/aggregations/stepInterval/filter.expression/groupBy/order/limit`，requestType 支持 time_series/raw/scalar 等。

### 2.5 Funnels（Trace Funnels）源码事实

- 入口与路由：`routes.ts:54-55`；`TracesModulePage/constants.tsx:22-35`；`TracesModulesPage.tsx:11-32`。
- 列表页：`frontend/src/pages/TracesFunnels/index.tsx:69-119`：`Header`、`SearchBar`（搜索/排序/新建）、`TracesFunnelsContentRenderer`（loading/error/empty/list）、`CreateFunnel` modal；空态文案 `No funnels yet. Create a funnel to start analyzing your data`（`FunnelsEmptyState.tsx:20-49`）；创建弹窗 `CreateFunnel.tsx:25-150`（`Create new funnel` / `Create Funnel`，字段 name）。
- 列表项：`FunnelsList.tsx:22-97`：`funnel_name`、创建时间、user_email、`Open funnel`、删除/重命名 popover；跳 `/traces/funnels/:funnelId`。
- 详情页：`TracesFunnelDetails.tsx:13-54`：加载 `FunnelProvider`，左右分栏 `FunnelConfiguration` + `FunnelResults`。
- 步骤模型前端：`frontend/src/types/api/traceFunnels/index.ts:10-31`：
  ```ts
  FunnelStepData {
    id; step_order; service_name; span_name;
    filters: TagFilter; latency_pointer: 'start'|'end';
    latency_type?: 'p99'|'p95'|'p90'; has_errors: boolean;
    name?; description?;
  }
  FunnelData { funnel_id; funnel_name; created_at; updated_at; user_email; description?; steps? }
  ```
  `TracesFunnelDetails/constants.ts:4-59` 默认两步：step1 `latency_pointer=start`，step2 `latency_pointer=end, latency_type=p95`；`LatencyPointers = start/end`（`Start of span`/`End of span`）。
- 配置界面：`FunnelConfiguration/StepsContent.tsx:64-79` 按 `service_name + span_name` 校验每步唯一；`FunnelStep.tsx:150-247` 提供 service/span 选择、`has_errors` switch、latency pointer 下拉；`InterStepConfig.tsx:29-40` 提供 latency_type（p90/p95/p99）；`useFunnelConfiguration.tsx:60-160` 有 200ms debounce、localStorage 草稿恢复与 `useUpdateFunnelSteps` 自动保存；`FunnelBreadcrumb.tsx:15` 返回 `/traces/funnels`。
- 结果组件：`FunnelResults/FunnelResults.tsx:34-54` 缺失 service/span 名称/无匹配链路的空态；`OverallMetrics.tsx`、`FunnelGraph.tsx`、`StepsTransitionMetrics.tsx`、`FunnelMetricsTable.tsx`、`TopSlowestTraces.tsx`、`TopTracesWithErrors.tsx`（results 文件名清单见目录）。
- 前端 API：`frontend/src/api/traceFunnels/index.ts:11-240`：
  - `POST /trace-funnels/new`、`GET /trace-funnels/list`、`GET /trace-funnels/{id}`、`PUT /trace-funnels/{id}`、`DELETE /trace-funnels/{id}`、`PUT /trace-funnels/steps/update`；
  - 分析：`POST /trace-funnels/analytics/validate`、`/analytics/overview`、`/analytics/slow-traces`、`/analytics/steps`、`/analytics/steps/overview`、`/analytics/error-traces`（见 `http_handler.go:2377-2383`）。
- 后端 CRUD：`pkg/modules/tracefunnel/tracefunnel.go:12-39`：`Module.Create/Get/Update/List/Delete/GetFunnelMetadata`；`Handler.New/UpdateSteps/UpdateFunnel/List/Get/Delete`。
- 后端路由权限：`pkg/query-service/app/http_handler.go:2351-2384`：`/api/v1/trace-funnels/new`、`/steps/update`、`/{funnel_id}` 的 PUT/DELETE 走 `EditAccess`；`/list`、GET `/{funnel_id}`、所有 `/analytics/*` 走 `ViewAccess`。
- 后端存储模型：`pkg/types/tracefunneltypes/tracefunnel.go:16-71`：`StorableFunnel` 表 `trace_funnel`（bun），字段 `Name/Description/OrgID/Steps(text)/Tags/CreatedByUser`；`FunnelStep` 含 `Order/ServiceName/SpanName/Filters(*v3.FilterSet)/LatencyPointer/LatencyType/HasErrors/Name/Description`；`GettableFunnel` 输出 `funnel_id,funnel_name,description,created_at/updated_at,created_by/updated_by,org_id,user_email,funnel,steps`。`FunnelStore` 接口 `Create/Get/List/Update/Delete`（`store.go:9-15`）。
- 后端步骤校验/处理：`pkg/types/tracefunneltypes/utils.go:28-137`：至少 2 步（`ValidateFunnelSteps`），`ProcessFunnelSteps` 补 `step_order`/UUID、规范/过滤步骤。
- 后端分析语义（关键，与旧 obs 注释不同）：
  - `query.go:12-80`：`ValidateTraces`、`GetFunnelAnalytics` 为每步构造 `ServiceName, SpanName, ContainsError, LatencyPointer, Clause`；`has_errors` 映射为 `contains_error` 条件；
  - `clickhouse_queries.go:79-171`（`BuildFunnelOverviewQuery`）：按 `latency_pointer` 计算 `tN_time`（`start`=`minIf(timestamp,...)`，`end`=上述 + `duration_nano`，`:99-118`）；`HAVING`/转换条件要求 `t2_time > t1_time` 等（`:133-171`），并计算 `avg_duration`、`quantile(0.99)` latency、每步错误计数；
  - `query.go` 还提供 `GetFunnelStepAnalytics`（步间过渡）、`GetStepAnalytics`、`GetSlowestTraces`、`GetTopSlowErrorTraces` 等分析查询；前端结果面板消费这些接口。

### 2.6 Service Map 源码事实

- 前端：`frontend/src/modules/Servicemap/ServiceMap.tsx:66-119`：从 Redux `serviceMap` 读取 `items`；无数据时 `No Service Found`；`ResourceAttributesFilter` 过滤，提示支持的 resource keys（`whilelistedKeys`）；`getDetailedServiceMapItems` 触发请求。
- 请求：`frontend/src/store/actions/serviceMap.ts:15-61`：`POST /dependency_graph`，body `{start,end,tags}`（`start/end` 取全局时间）；返回 `ServicesMapItem[]`：`parent, child, callCount, callRate, errorRate, p99`。
- 图数据转换：`frontend/src/modules/Servicemap/utils.ts:35-96`：按 `child` 聚合服务节点，节点大小/颜色按 callRate/errorRate，边带 `callCount/callRate/errorRate/p99`；tooltip 展示 p99/request/error rate（`:106-126`）。
- 后端：`pkg/query-service/app/http_handler.go:373,713-732`：`POST /api/v1/dependency_graph`，`parseGetServicesRequest` → `reader.GetDependencyGraph(ctx, orgID, query)`；中间表默认 `distributed_dependency_graph_minutes_v2`（`pkg/query-service/app/clickhouseReader/options.go:27`）。

### 2.7 Exceptions / Error Detail 源码事实

- 路由：`routes.ts:28-29`：`/exceptions`、`/error-detail`；SideNav `Exceptions`（`menuItems.tsx:150-155`）。
- 列表页：`frontend/src/pages/AllErrors/index.tsx:25-100`：`QuickFiltersLayout` + `Toolbar` + `RouteTab`（list/detail 嵌套路由 config）；`AllError/index.tsx:69-185`：请求 `POST /listErrors`、`POST /countErrors`，参数 `start/end/order/orderParam/limit/offset/exceptionType/serviceName/tags`，分页/排序/类型与服务筛选走 URL。
- 详情页：`pages/ErrorDetails/index.tsx:20-111`：从 URL 读取 `groupId/errorId/timestamp`；分别调用 `GET /errorFromErrorID` 或 `GET /errorFromGroupID`；参数缺失重定向 `/exceptions`。
- 详情内容：`container/ErrorDetails/index.tsx:30-174`：异常类型/消息、事件 ID/时间戳、属性 key/value 表、stack trace、audit/related trace 跳 `/trace/:traceID?spanId=:spanID`；调用 `/nextPrevErrorIDs` 支持上一处/下一处（`:42-60`）。
- 前端 API：`frontend/src/api/errors/{getAll,getErrorCounts,getById,getByErrorTypeAndService,getNextPrevId}.ts` 对应上述 5 个 endpoint。
- 后端路由：`pkg/query-service/app/http_handler.go:389-393`：`POST /api/v1/listErrors`、`POST /api/v1/countErrors`、`GET /api/v1/errorFromErrorID`、`GET /api/v1/errorFromGroupID`、`GET /api/v1/nextPrevErrorIDs`，全部 `ViewAccess`；handler 实现 `:761-840`。

### 2.8 鉴权与存储基线

- APM 读取接口在 SigNoz 使用授权中间件：`am.ViewAccess(...)`（services/traces/exceptions/dependency graph/funnel list/get/analytics）；写入接口（funnel new/steps update/update/delete）使用 `am.EditAccess(...)`（`http_handler.go:2357-2383`）；new trace detail endpoints 通过 `CheckResources(...ResourceTelemetryResourceTraces.Scope(VerbRead))`（`tracedetail.go:15-231`）。
- 原始 trace 存储：`pkg/telemetryschema/tracestelemetryschema/const.go:510-511`（`signoz_traces.distributed_signoz_index_v3`）；`pkg/types/spantypes/waterfall_span.go:15-16` 同表；funnel 元数据表 `trace_funnel`（`pkg/types/tracefunneltypes/tracefunnel.go:20-24`）；service map 表 `distributed_dependency_graph_minutes_v2`（`clickhouseReader/options.go:27`）；错误事件原文来自 trace span 存储，列表/计数走错误聚合查询（`http_handler.go:761-840`）。

## 3. obs-platform 当前 APM 实现审计与差距矩阵

### 3.1 当前实现文件清单（可回溯）

| 领域 | 前端文件（行数） | 当前职责/关键行为 |
|---|---|---|
| 导航/路由 | `src/shell.tsx:43-50`、`src/main.tsx:68-107` | APM 五项 `服务 / 链路 / 漏斗 / 服务地图 / 异常`；`/apps`、`/apps/:name`、`/traces`、`/llm/traces`、`/trace/:id`、`/traces/funnel`、`/topology`、`/problems*`；上一轮已完成 AI/APM 路径分家（`/llm/*` vs `/traces` 等）但 APM 仍保留旧扁平路径 |
| 服务列表 | `src/pages/apps.tsx`（187 行）、`src/components/services/{ServiceTable,serviceRows}.ts` | 前端拉 `/breakdown(scope=trace)`、`/servicemap`、`/service-types`、`/analytics(service,model)`；`ROW_CAP=200`；本地过滤 `type`/`q` + 本地排序；无服务端分页/全量 facets；LLM 服务按钮跳 `/llm/apps` |
| 服务详情 | `src/pages/service.tsx`（98 行）、`src/components/services/{ServiceTabs,ServiceOverviewPanel,ServiceMetricsPanel,ServiceCallsPanel,ServiceOperationsPanel,ServiceKpiStrip,useServiceRed,useServiceApm}.tsx` | 5 个 Tab：`overview/metrics/external/db/operations`；取 `/api/v1/services/{name}/metrics`、`/calls`、`/breakdown`、`/series`、`/analytics`、`/servicemap`；URL `?tab=`；上一轮支持 LLM `profile=llm` 下路径归属与链接 |
| 链路探索 | `src/pages/traces.tsx`（8 行）→ `src/components/TraceExplorer.tsx`（10 行）→ `src/components/traces/ApmTraceExplorer.tsx`（754 行） | URL 状态：`panel/scope/filter/query/from/to/cols/sort/dir/group/step/trace/facets/agg/having/live/page/size`；视图 `list/table/timeseries/flame`；`POST /api/v1/query {signal:'traces'}`；支持 PG 筛选 chips/聚合 having/分面/peek/批量入标注/实时跟随；`TraceQueryBar`、`TraceTableView`、`TracePeek`、`TraceFlameView`、`TraceTimeseriesView`、`TraceAggregate`、`Span*` 等 |
| 链路详情 | `src/pages/trace.tsx`（1038 行）及 `src/components/TraceStats.tsx`、`components/traces/{span/*,graph/*}`、`src/components/comments/SpanComments.tsx` | 路由 `/trace/:id`（APM）或 `/llm/traces/:id`（LLM）；waterfall/span/stats/flame/graph/evals/comments 7 个视图；span search、折叠、关键路径、根因 highlight、span 详情属性/事件/关联/IO/评分、评论、纠错、人工评分、Playground 跳转、加入标注队列 |
| 漏斗 | `src/pages/traces-funnel.tsx`（156 行）、`src/components/funnel/{FunnelStepEditor,FunnelBars,FunnelTraces,useFunnel,funnelApi,model}.ts*` | 单页 `/traces/funnel`；本地 `draft`/`submitted` steps；bootstrap 通过 `/breakdown` 取前 2 个服务；步骤只有 `{name,filter}`；`GET /api/v1/traces/funnel`；无列表/持久化/URL/时间顺序/错误条件/耗时 |
| 服务地图 | `src/pages/topology.tsx`（176 行）、`src/components/topology/{ServiceMapGraph,NodeDetailPanel,TopoToolbar,geometry}.ts*` | 读取 `/api/v1/servicemap`；本地 `win/namespace/搜索/阈值/错误过滤/自检隐藏`；节点含 service/tool/model；选中节点/边、节点明细表；跳 `/traces`/`/apps`；无持久地图/时间图例等 |
| 异常 | `src/pages/problems.tsx`（164 行）、`src/pages/problem.tsx`（385 行）、`src/pages/compare.tsx`（157 行）、`src/components/errors/{DiagnosisPanel,RelatedTraces,ErrorStack,grouping}.ts*` | `/problems` 列表、`/problems/:id` 详情、`/problems/compare` 对比；API `/api/v1/problems*`（ack/assign/close/ignore/comments）；另有 `/api/v1/exceptions` 旧接口；与 SigNoz Exceptions 的 listErrors/countErrors/errorFromGroupID/errorFromErrorID/nextPrevErrorIDs 模型不同 |
| 样式/共享 | `src/styles-*.css`、`src/ui.tsx`、`src/hooks.ts`、`src/data/agentApi.ts` | APM 页面混用 React Query/自定义 hooks/原生 states；本文件不需要改样式细节，列范围即可 |

### 3.2 当前后端 API / 存储 / 权限 / 测试基线

| 层 | obs 当前实现（路径:行） | 说明 |
|---|---|---|
| API 路由 | `server/internal/api/api.go:598-614,643-650,700,799-800`、`api.go:787` | `GET /traces`、`GET /traces/{id}`、`GET /spans`、`GET /series`、`GET /breakdown`、`GET /traces/funnel`、`GET /analytics`、`GET /topology`、`GET /servicemap`、`GET /exceptions`、`GET /problems*`、`GET /services`、`POST /api/v1/query`；服务详情 `/services/{name}/metrics|calls`；无 funnel CRUD/list/detail |
| 统一查询 | `server/internal/api/query.go:102-137`、`query_traces.go:1-160`、`query_spans.go:1-60` | `POST /api/v1/query` 已支持 `signal=traces|spans`；traces 有 `rows/series/scalar`，聚合 `count/error_rate/p95/p99/avg/max`、group 白名单 `service/namespace/env/status/tenant/agent/model`、having、扫描上限 200k、桶上限 2000；filter 校验 `checkTraceFilterFields`（`query_traces.go:395`） |
| 服务列表 API | `server/internal/api/llm_services.go:17-85`、`services.go`/模型 | `GET /api/v1/services` 汇总服务及 LLM 指标，面向前端服务页；部分字段来自 `/breakdown`、`/analytics` 等多次调用（见 `apps.tsx`），当前没有单一服务列表 QbV5 查询 |
| 服务详情 API | `server/internal/api/services_api.go:59-193,250-443` | `/services/{name}/metrics`、`/services/{name}/calls`；Apdex、RED、external/db 目标聚合；数据结构见 `serviceMetricsResponse/serviceCallRow`；存在 span service 与 trace service 口径问题（`apm-signoz-source-alignment.md:280` 已有记录） |
| 漏斗 API | `server/internal/api/funnel_api.go:17-285` | `GET /api/v1/traces/funnel?from=&to=&steps=JSON`；`funnelStepRequest{name,filter}`；2..8 步；`funnelMaxTraces=50k`、`funnelMaxStepSpans=500k`、sample 50；`buildFunnel` 用 `ListSpans` 集合 + `ListTraces` 分页；**显式不校验 span 时间顺序**（`:31-34` 注释），结果只有 `name/filter/count/conversion/traces[]`；无持久化 |
| 服务地图 API | `server/internal/api/servicemap.go:17-247` | `GET /api/v1/servicemap`；节点来自 `Breakdown(service/tool/model)` + `Edges` + 抽样 `ListTraces`/`SpansByTraceIDs`；跨服务边最多 30min 窗口最新 300 条 trace 的 parent/child；返回 `nodes/edges/note`；缓存 20s；无服务端筛选/无请求级 p99 精确 rollup |
| 异常 API | `server/internal/api/handlers.go:590`（`handleProblems`）、`problem_detail.go:21-216`、`exceptions.go:35+`；Store `Problems`/`SetProblemStatus`/`AppendProblemEvent`；SQLite/Doris `problems` 表（`sqlite/schema.go:162-188`、`doris/schema/001_core.sql:253+`） | 以 `problems` 为核心的异常/事件聚合 + ack/assign/close/ignore/comments；与 SigNoz Exception Group/Event 语义不是同一资源；`/api/v1/exceptions` 提供另一套异常分析轻量接口 |
| Store/Filter | `server/internal/store/store.go:54-138`（`Filter`）、`:545-702`（`Store` 接口） | Filter 有 tenant/env/namespace/service/agent/kind/model/tool/status/user/session/expr/in/min/max/score/text 等；`ListTraces`/`ListSpans`/`GetTrace`/`SpansByTraceIDs`/`Breakdown`/`TracesBreakdown`/`SpanSeries`/`TracesFacets`/`TracesFacetsFields`/`TraceDistribution`/`Problems`/`Edges`/`TopErrors`；无 funnel CRUD、无专门 exception group query、无 service dependency rollup 接口 |
| 存储 schema | `server/internal/store/sqlite/schema.go:13-120,132-188`；`server/internal/store/doris/schema/001_core.sql:13-110,184-280` | SQLite 有 `spans/traces/error_1m/edge_1m/rollup_minute/sessions/problems`；Doris 有 `spans/traces/sessions/rollup_minute/.../problems`（部分字段/表与 SQLite 不完全一致，如 `traces` 缺 `kind_mask/is_root` 细节需在目标阶段统一）；无 `trace_funnels` / `service_dependency` / `exception_groups` 表 |
| 权限/审计 | `server/internal/api/permissions.go:1-95`；`api.go` 的 APM 路由 | 当前控制面 action 只有 `metrics:read`、`dashboard:*`、`saved_view:*`、`metric_overlay:write`；APM 读取接口通常未调用 `requireControl`，funnel/服务类型/问题写操作无统一 APM action；`audit_log` 主要记录 dashboard 等控制面动作，APM funnel/异常操作无审计 |
| OpenAPI | `api/openapi.yaml`（168 paths / 216 ops，见 `scripts/test/openapi-lint.py`）；APM 旧 paths 在 `:1212,1557,1631,3113,4935-5145,5374,5421,5854-6040,6676,7146-7240,8631-8685` 等 | 只有旧 `/traces/funnel` 和旧 problems/exceptions 契约；无 funnel CRUD、服务地图查询、exception group/event 新契约 |
| 回归测试 | `scripts/test/ui-apm.mjs`、`ui-apm-services.mjs`、`ui-apm-traces.mjs`、`ui-apm-errors.mjs`、`ui-service-types.mjs`、`ui-nav*.mjs`、`ui-flows*.mjs`、`ui-entity.mjs`、`ui-metrics-dashboard-studio.mjs`；Go `funnel_api_test.go`、`query_traces_test.go`、`query_test.go`、`services_api` 相关、`problems_filter_test.go`、`api_validation_test.go`、`control_permissions_test.go` 等 | 当前测试覆盖旧路由/旧行为（如漏斗仅测步骤顺序计数、problems 工作流）；重构后需改成新 API/新路由/新语义的测试矩阵（见 §8） |

### 3.3 关键差距矩阵（逐项）

| Gap ID | 能力 | SigNoz 源码依据 | obs 当前实现证据 | 差距与影响 | 优先级 | 目标动作 |
|---|---|---|---|---|---|---|
| APM-G01 | APM IA 与路由 | `routes.ts:6-15,28-29,54-55`；`TracesModulePage/constants.tsx:11-35`；`SideNav/menuItems.tsx:101-193` | `shell.tsx:43-50`、`main.tsx:68-107` | APM 五项目前扁平且路径与 AI/旧入口耦合；漏斗不是 Traces 的 Tab；旧路径多且将删除 | P0 | 采用 `/apm/*` 路径归属；APM 四项，链路内两 Tab；全量替换链接/测试；不保留旧路径 |
| APM-G02 | 服务列表语义/分页/接口 | `pkg/modules/services/implservices/module.go:74-108,152-219`；`servicetypesv1.go:3-36`；`http_handler.go:362-371` | `apps.tsx` 本地聚合 `/breakdown`+`/analytics`+`/service-types`；`ROW_CAP=200`；无服务端分页 / 类型过滤可扩展性 | 大数据量列表不完整、统计口径混在客户端、无统一服务查询；LLM/standard 过滤是前端拼接 | P0 | 新 `POST /api/v1/apm/services/query`（或统一 query 入口）服务端过滤/排序/分页/统计，返回 SigNoz 类似 `ResponseItem`（含 4xx 率/topOps 等）；明确 root/entrypoint 归属 |
| APM-G03 | 服务详情结构 | `MetricsApplication.tsx:22-73`、`types.ts:8-18`、`module.go:306-412`、`http_handler.go:366-370` | `service.tsx` 5 tabs；`services_api.go` 自定义 metrics/calls；`ServiceOverviewPanel` 多接口拼装；无 top-level/entry-point 操作分页接口 | Tab 与 SigNoz（Overview/DB/External + Top-level Operations）不完全一致；服务指标与操作表来源不统一；LLM/普通 profile 有混合 | P1 | 目标四视图（overview/operations/db/external）；新增服务 operations API（p50/p95/p99/calls/errors）并复用统一查询；固定服务指标口径 |
| APM-G04 | Trace Explorer 视图/查询 | `pages/TracesExplorer/index.tsx:66-337`、`constants.ts:1-35`、`QuerySection/index.tsx:7-25`、`querier.go:25-31` | `ApmTraceExplorer.tsx` 已有 list/table/timeseries/flame 与 `/api/v1/query`；无 SigNoz `trace` 聚合视图；filter DSL 自定义；`TraceQueryBar` 等 | 视图命名/语义与 SigNoz 四视图不完全对齐；filter/表达式不完全对齐 SigNoz QBv5；无 Trace Traces 视图/QueryBuilder 结构差异需文档化 | P1 | 保留现有高价值能力（peek/chips/facets/LiveTail/Inspect），目标对齐四视图语义（List/Table/Timeseries/Trace 或明确 map）：采用统一查询信封 + 文档化 filter grammar；补齐缺失视图/差异 |
| APM-G05 | Trace Detail 能力 | `TraceDetailsV3/index.tsx:11-53`、`TraceDetailsHeader.tsx`、`traceDetail` routes `tracedetail.go:14-231` | `trace.tsx` 1038 行 7 视图；已有 waterfall/flame/graph/evals/comments/span 面板/纠错/Playground；无独立 `/summary` `/highlights` `/spans/{id}` 分页/`thread` 分页 | 当前一次加载全量 spans（5000 截断），无周边 span 按需加载/摘要接口；缺少 thread cursor 分页；请求接口与 SigNoz 不同 | P1 | 设计分页/按需加载端点（summary、highlights、spans 分页、thread cursor、span 详情），保留现有评估/评论/纠错等平台扩展；定义 trace detail 状态机 |
| APM-G06 | 漏斗命名/形态/持久化 | `routes.ts:54-55`、`TracesModulePage/constants.tsx:22-35`、`TracesFunnels/index.tsx:78-119`、`TracesFunnelDetails.tsx:13-54`、`pkg/modules/tracefunnel/impltracefunnel/handler.go:24-235`、`tracefunnel.go:16-71` | `traces-funnel.tsx` 单页 `/traces/funnel`；无列表/详情/持久化；steps 只有 `name/filter`；`funnel_api.go:70-75,99-285` | 缺失 CRUD/list/detail、步骤模型字段、保存/自动保存；单页刷新丢失步骤；无法复用/分享 named funnel | P0 | 新建 `Funnels` 资源（列表/详情/CRUD/版本/审计）；路由 `/apm/traces/funnels[/:id]`；按 SigNoz 步骤模型持久化；旧 `/traces/funnel` 删除 |
| APM-G07 | 漏斗分析语义（时间/延迟/错误） | `clickhouse_queries.go:79-171`（latency pointer + tN_time 时间递增 + avg/p99/errors）；`query.go`（step/overview/slow/error 分析）；`types/api/traceFunnels/index.ts:10-21` | `funnel_api.go:25-34,168-285` 只做 trace 集合按步骤顺序计数；无 time ordering、无 latency pointer/type、无 has_errors、无步间转化/慢/错；笔记称“对齐 SigNoz”但源码不符 | 漏斗转化率可能把时间倒置的 trace 算成功；缺少错误/延迟维度和 step transition 分析 | P0 | 步骤 schema 加 `step_order/service_name/span_name/filters/latency_pointer/latency_type/has_errors/name/description`；分析定义按 `t_i > t_{i-1}`（start/end + duration），补 error counts/avg+p99 latency/step transition/slowest/error top；更新测试与文案 |
| APM-G08 | Service Map 语义/接口 | `store/actions/serviceMap.ts:15-61`（`/dependency_graph` 返回 parent/child/callCount/callRate/errorRate/p99）；`ServiceMap.tsx:66-119`；`http_handler.go:373,713-732`；`clickhouseReader/options.go:27` | `servicemap.go:52-247` 自定义节点/边；服务↔服务边取最近 30min 最多 300 trace 抽样；节点指标来自 breakdown/edges；缓存 20s；前端本地过滤 | 边指标不精确/窗口受限且 note 与 UI 不完整；模型差异（SigNoz 返回 edge items，obs 返回 nodes/edges）；无 endpoint 级筛选/rollup 查询 | P1 | 定义服务地图查询契约与 `service_dependency_1m` rollup（SQLite+Doris），保留节点/边 schema 兼容平台，明确 sampling/降级标记；服务地图接入全局时间窗/ResourceAttributes 过滤 |
| APM-G09 | 异常/Exceptions 模型与接口 | `AllErrors/index.tsx:25-100`、`container/AllError/index.tsx:69-185`、`ErrorDetails/*`、`http_handler.go:389-393,761-840` | `/api/v1/problems` + `problems` 表 + ack/close/ignore/assign/comments；`/api/v1/exceptions` 轻量旧接口；`problems.tsx`/`problem.tsx`/`compare.tsx` | SigNoz 是 Exception Group/Event 查询模型（listErrors/countErrors/group/error detail/nextPrev），obs 是 Problem 工作流；字段、URL、详情内容与分页排序不一致；无 stacktrace/事件定位到 trace span | P0 | 以 `Exceptions` 为 APM 主模型：定义 group/event 契约、分组键与样本存储、详情/前后导航、关联 trace；明确保留或下线 Problem 工作流（推荐作为平台扩展单独保留/不混入 APM Exceptions） |
| APM-G10 | 统一过滤/查询一致性 | `querier.go:25-31`；`http_handler.go:745-758`（SearchTraces）；TracesExplorer 查询模型 | `query_traces.go:359-466` 当前 `traceFilterFields` 与 `checkTraceFilterFields` 一套；`services`/`servicemap`/`funnels`/`problems` 各自解析 Filter/scope；`query.go` 共享 query 入口 | 各入口字段白名单/时间/scope 不一致；服务列表不走统一查询；漏斗步骤 filter 与 traces filter 共用 parser 但语义要校验；潜在静默降级 | P0 | 单一 filter parser/spec 与检查器；所有 APM 入口引用同一字段 registry + 错误码；增加跨入口一致性测试 |
| APM-G11 | 存储 schema/双后端 | `tracestelemetryschema/const.go:510-511`、`tracefunneltypes/tracefunnel.go:20-24`、`clickhouseReader/options.go:27` | `sqlite/schema.go:13-120`、`doris/schema/001_core.sql:13-110`；`Store` interface `store.go:545-702`；无 funnel/dependency/exception group targeted rollup | SQLite 与 Doris 表结构已有漂移（如 traces/column 差异）；无 APM new entities 双后端；funnel 只存在临时查询 | P0 | 明确 `Store` 新方法 + SQLite/Doris schema（见 §5）；所有新 Store 方法两端实现 + 双后端测试；错误/分片/容量上限文档化 |
| APM-G12 | 权限/审计/OpenAPI/测试 | `http_handler.go:2351-2384`、`tracedetail.go:15-231`；obs `permissions.go` 仅 dashboard actions | APM API 多数无统一 `requireControl`；无 funnel/异常审计；OpenAPI 反映旧 API；测试覆盖旧行为 | 权限边界不清晰，审计缺口，契约和测试未来会与新 API 不一致 | P0/P1 | 定义 APM action 矩阵与 route 权限；funnel/异常写操作审计；OpenAPI 全量更新；测试矩阵（§8） |
| APM-G13 | 跨产品边界与 URL 状态 | AI/APM 已通过路径隔离（上一轮改动）；SigNoz 模块内状态 URL 化 | 当前 `/apm` 旧页面部分本地 state（如 service map filter、funnel steps、problems compare）不入 URL | 刷新/分享无法复现；AI/APM 交互虽已分路径，APM 内部状态仍不一致 | P1 | 统一 URL state schema（§4.2）：所有列表筛选/分页/排序、详情 tab、funnel steps/选中步骤、service map 过滤都入 URL；跨产品链接只指向明确目标路径 |

> 说明：`docs/reference/apm-signoz-source-alignment.md` 的 0.156 审计曾列出 G-16/D-19/D-20 等；本设计将其吸收/重定义为上面的 APM-G01..G13，并在该文件顶部同步标注新基线。

## 4. 目标信息架构、路由与前端交互设计

### 4.1 菜单与路由（删除旧结构，不做兼容）

**APM 一级菜单（侧栏 APM 组）**：`服务`、`链路`、`服务地图`、`异常`。

| 页面 | 目标路径 | 旧路径处理 | 归属高亮 |
|---|---|---|---|
| 服务列表 | `/apm/services` | 删除 `/apps` | APM › 服务 |
| 服务详情 | `/apm/services/:serviceName` | 删除 `/apps/:name` | APM › 服务 |
| 链路探索 | `/apm/traces`（模块内 Tab `探索`） | 删除 `/traces`；AI 的 `/llm/traces` 继续保留为 AI 入口 | APM › 链路 / 子 Tab 探索 |
| 链路详情 | `/apm/traces/:traceId` | 删除 `/trace/:id`；AI 链路详情用 `/llm/traces/:id` 或 `/llm/traces/:id` 下的独立产品路由 | APM › 链路 |
| 漏斗列表 | `/apm/traces/funnels`（模块内 Tab `漏斗`） | 删除 `/traces/funnel` 单页 | APM › 链路 / 子 Tab 漏斗 |
| 漏斗详情 | `/apm/traces/funnels/:funnelId` | 无旧实现 | APM › 链路 / 子 Tab 漏斗 |
| 服务地图 | `/apm/service-map` | 删除 `/topology` | APM › 服务地图 |
| 异常列表 | `/apm/exceptions` | 删除 `/problems`、`/api/v1/problems` 旧页面 | APM › 异常 |
| 异常详情 | `/apm/exceptions/:groupId` | 删除 `/problems/:id`、`/problems/compare` | APM › 异常 |

约束：
- 侧栏激活与面包屑只看 `pathname`（`/apm/*`）；不得用 `?tab=`、`?filter=`、`?type=` 决定一级分组。
- 不提供旧路径重定向（用户确认）；实施时一次性改内部 `Link/nav`、命令面板、帮助、文档与 UI 测试。
- `/apm/traces/funnels` 静态路径优先于 `/apm/traces/:traceId`；路由表按静态段优先匹配。
- AI 与 APM 共用底层组件时通过显式 `profile` 属性/路由元素传入，不用 query 做归属。

### 4.2 URL 状态契约（刷新/后退/分享可还原）

所有 APM 页面状态进入 URL；页面内只保留临时草稿（如未提交搜索）。统一规则：默认值不写 URL，枚举值非法时回退默认并给出非阻塞提示；规范化后 replace 写回。

| 页面 | 规范参数 | 说明 |
|---|---|---|
| 所有页面 | `win`（或 `from`/`to` 绝对毫秒） | 与全局时间窗同源；绝对窗优先，清 pinned 回 `win` |
| 所有页面 | `namespace` | 强制单选作用域（沿用全站顶栏规则） |
| 服务列表 | `q,type,sort,dir,page,size` | `type=all|llm|standard`；`sort=service|p99|error_rate|calls|...`；`page` 1-based；`size` 默认 50，上限 200 |
| 服务详情 | `tab=overview|operations|db|external` | 默认 `overview`；旧 `metrics` 合并入 Overview 的指标区，不保留别名 |
| 链路探索 | `panel=list|timeseries|trace|table,from,to,filter,groupBy,step,page,size,sort,dir` | `filter` 为统一 trace DSL；`panel` 默认 `table` 或按产品选择 `list`（见 §4.5）；不保留 `query` 旧参数 |
| 链路详情 | `tab=overview|thread,view=waterfall|stats|flame|graph|evals|comments,spanId,spanTab=overview|attributes|events|links|io|sc,filter` | 默认 `tab=overview,view=waterfall`；`spanId` 定位；`spanTab` 默认 overview；`tab=thread` 为 AI 线程视图（可保留 cursor 参数 `cursor`） |
| 漏斗列表 | `q,sort,dir,page,size` | 默认 `updated_at desc`；服务端搜索名称/描述 |
| 漏斗详情 | `funnelId` 路径 + `view=config|results`（可选）、`from,to`、`step`（选中步）、`compare`（可选分析对比窗） | 漏斗步骤保存在服务端（自动保存），不把 steps JSON 放 URL；详情直接读 `GET /api/v1/apm/funnels/:funnelId` |
| 服务地图 | `from,to,tags`（或 `service`/`kind` 等规范过滤参数）、`selected`（node/edge id）、`threshold`（可选流量阈值） | 过滤条件写 URL；选中节点/边写 URL（`node=`/`edge=`）；不保留纯本地选中态 |
| 异常列表 | `q,service,exceptionType,status(optional),sort,order,limit,offset` | 列表分页/排序/过滤全部 URL；`q` 为文本搜索（匹配消息/类型）；`tags` 结构由统一 filter 参数表达 |
| 异常详情 | `errorId,timestamp`（可选）；路径含 `groupId` | 无 `group_id/timestamp` 时回退列表；异常详情不是对比页（删除旧 `/problems/compare` 语义，跨异常对比如需保留，改为异常列表多选对比抽屉，写入设计边界） |

### 4.3 页面状态机与交互规格

统一状态机：`idle → loading(initial) → ready | empty | error`；已有数据时刷新：`refreshing` 保留上次成功结果并显示顶部刷新态；请求取消（Run 前/切换 filter/卸载）取消 in-flight 并恢复可运行；错误不伪装空态。现有 obs `Explore` 的“上次成功结果保留”策略复用到 APM 列表/图表。

#### 4.3.1 服务列表 `/apm/services`
- 头部：标题“服务”、结果计数 `N 个服务`、类型分段（全部/LLM 服务/标准服务）、搜索框（300ms debounce，服务名/模型匹配）、排序选择 + 方向按钮。
- 服务端取数：服务列表查询一次性返回 `items,total,facets?`（类型计数）；**禁用当前 `ROW_CAP=200` 静默截断**；分页默认 50/页，上限 200/页，支持大窗口降级提示（命中总数与扫描上限见 §5.6）。
- 列（对齐 SigNoz 语义并保留平台扩展）：服务名/类型徽标、P99 latency、错误率（总错误链路/总链路，明确 `%`）、调用量、平均耗时、成本、LLM 调用/Token（仅当存在 AI 指标时显示，空则隐藏列或显示 `—`）、Top-level 操作数（`topLevelOps` 摘要）。排序列与服务端一致，表头 aria-sort。
- 行点击：普通/LMM 都进入 `/apm/services/:serviceName`（APM 归属稳定）；提供显式“AI 可观测 › LLM 服务”动作去 `/llm/apps/:name`（跨产品），不得在行内隐式带 `type` 改归属。
- 状态：初始骨架行；空态区分「无服务」「搜索无结果」「类型无服务」；错误态展示服务端原因 + 重试；大列表分页/虚拟滚动（若虚拟滚动，保持 URL `page` 和请求分页一致，不透明截断）。
- URL 同步：所有筛选/排序/分页立即进入 URL；输入用本地 draft + debounce 提交。

#### 4.3.2 服务详情 `/apm/services/:serviceName`
- 头部：服务名、`LLM 服务/标准服务` 徽标（如适用）、操作按钮：链路（跳 `/apm/traces?filter=service:<name>`）、日志（`/logs`）、AI（显式跳 `/llm/apps/:name`，仅存在 LLM 指标时）。
- Tabs（URL `tab=`）：
  1. `overview`：KPI 条（RPS/错误率/Apdex、P50/P95/P99、吞吐、成本、LLM 调用/Token）、RED 图 + 依赖上下游表（`/api/v1/apm/services/:name/metrics` 同源）；顶部提供 Top-level operations 入口；
  2. `operations`：Top-level Operations 列表（name、P50/P95/P99、调用数、错误数），服务端分页/排序（默认 P99 desc）；
  3. `db`：DB Call Metrics（DB system/target、调用数、错误率、P50/P95/P99）；
  4. `external`：External Metrics（目标/对端、调用数、错误率、P50/P95/P99）。
- 每个 Tab 独立取数：切换 Tab 取消旧请求、缓存按 `(service,tab,win,namespace)`；错误/空态按 Tab 显示说明（区分无数据与接口失败）。
- Tab 切换写 URL；刷新/深链恢复；面包屑 `APM / 服务 / <name>`，返回列表回 `/apm/services`。
- 服务归属口径：服务列表/详情使用根或入口 span 归属（服务名 = `resource.service.name`）；单 Tab 的数据库/外部调用按该 service 的 child span 归属统计；详情页 text 明确这一口径。

#### 4.3.3 链路探索 `/apm/traces`
- 页面结构（对齐 SigNoz Traces Explorer）：左侧 Quick Filters（Saved Views / Quick Filters）可收起 + 顶部 Toolbar（视图切换、时间、刷新、取消）+ QueryBar/Builder（filter/groupBy/step/limit）+ 结果区。
- 模块内 Tab：`探索`（`/apm/traces`）与 `漏斗`（`/apm/traces/funnels`），页内顶部 Tab 使用 `RouteTab` 风格；两者共享全局时间窗、命名空间、API 查询内核，但各自维护各自 URL 状态；切换 Tab 不丢时间/namespace，不把对方 filter 混进当前查询。
- 结果视图（`panel`）：
  - `table`：链路表格，col selector、排序（服务端）、分页；默认列应显示关键 RED/LLM 列（时间、名、服务、耗时、状态/错误、模型/Token/成本按数据存在显示）；点击行先打开 preview（peek）或按设计直接详情；支持双击/Enter 详情、多选批量动作（标注队列/导出等平台扩展）。
  - `list`：紧凑卡片/列表视图（含 Trace 名称、服务、跨度数、错误、时长）；滚动分页/服务端分页统一；
  - `timeseries`：按 `groupBy`（service/agent/model/...）分桶曲线，`step` 自适应或显式；聚合 `count/error_rate/p95/p99/avg/max`、having、scalar 对照；
  - `trace`：Trace 级聚合视图（SigNoz `TracesView` 等价，服务端 `requestType=rows/trace` 或 `groupBy` 结构需按 §5.2 定义），支持按 trace 维度展示和 drill-down；
- QueryBar：统一 filter DSL 输入（支持 chips 增删、字段/值 suggestions、AND/OR/NOT、比较/范围/存在/通配符，详见 §5.2）；非法输入就地 400 错误，不提交；draft/applied 分离，Run/Run All 才提交（对齐现有 Explore 与 SigNoz onRun）。
- Facet 侧栏：服务端多字段 facets（`service/status/namespace/agent/model/tool/env`），计数必须与列表同 filter 口径（traces 行数，不是 span 数）；点击值 toggle AND 过滤并写 URL；清除筛选保持时间窗/namespace。
- 取消/错误/空/加载状态：取消显示“已取消”并能重新运行；失败保留上次成功结果 + 错误条；空态给下一步（扩大窗口/清 filter/换服务）；limit/扫描超限 400 明确提示缩小窗口或加过滤。

#### 4.3.4 链路详情 `/apm/traces/:traceId`
- Header：Trace ID（可复制）、返回（优先浏览器 back，否则回 `/apm/traces`）、时间范围/耗时/span count/error count、模型/Token/成本摘要（有 LLM 数据时）、Analytics/下载菜单。
- 主 Tabs（URL `tab=overview|thread`）：
  - `overview`：span 详情 + 视图（`view=waterfall|stats|flame|graph|evals|comments`）：
    * `waterfall`：瀑布/时间线、缩放/拖拽、按耗时着色、根因/关键路径高亮、搜索（`/` 聚焦）和筛选（仅错误/关键路径/服务）；span 点击选中右/下侧详情；支持键盘 `s/j/w/k/f/b` 等（保留既有）；
    * `stats`：耗时分布/分位/错误统计（来自 `/summary` 或 detail 响应）；
    * `flame`：火焰图（Trace 详情页单 trace 视图，不是 `panel=flame` 旧命名）；
    * `graph`：拓扑图；
    * `evals`：评估/人工评分（平台扩展保留）；
    * `comments`：评论（平台扩展保留）；
  - `thread`：AI 线程视图，按 gen_ai span 时间顺序展示，cursor 分页（`nextCursor/prevCursor`、`spanId` 定位），无 AI span 显示空态。
- Span 详情侧栏（`spanId`）：tab `overview|attributes|events|links|io|sc`；属性分组/复制/Alt-click 搜索；事件列表；关联 span；输入输出预览；人工评分/纠错/注释动作保留在平台扩展区，数据来源与 trace 明细一致。
- 加载策略：首屏只取 summary + 第一页 spans + 选中 span 详情；大 trace（>5000 spans）显示截断提示，不允许静默丢弃；span 分页/children/ancestors 按需加载（§5.3）。深链 `spanId`/`spanTab`/`view` 恢复。

#### 4.3.5 漏斗列表 `/apm/traces/funnels` 与详情 `/apm/traces/funnels/:funnelId`
- 列表：Header `Funnels` + 副标题“Create and manage tracing funnels.”（中文可译：创建与管理链路漏斗）；搜索名称/描述（300ms debounce）、排序（名称/最近更新/创建时间）、`+ 新建漏斗`；列表项显示名称、描述、步骤数、创建/更新人、更新时间、打开/重命名/删除动作；空态 `No funnels yet. Create a funnel to start analyzing your data` + `+ 新建漏斗`；无数据/接口失败分开呈现。
- 新建：弹窗只要求 funnel name（必填、去首尾、长度上限 80）；创建成功后立即进入详情并自动加入默认两步（不把空漏斗留在服务端或允许默认两步初始配置）；名称冲突返回 409 结构化错误。
- 详情：
  - 面包屑 `APM / 链路 / 漏斗 / <name>`（或 `Funnels / <name>`），返回列表；头部可重命名/编辑描述/删除（二次确认、显示影响步骤）。
  - 左栏 `FunnelConfiguration`：步骤列表按 `step_order`；每步可编辑/展示：`name`（步骤名，可选默认“第 N 步”）、`service_name`（从当前窗口真实服务选择）、`span_name`（该服务下 span 名称选择/输入）、`filters`（结构化条件行，追加 AND 子句）、`latency_pointer`（Start of span / End of span）、`latency_type`（仅第 N+1 步与上一步之间的耗时分位，P90/P95/P99，默认 P95）、`has_errors` 开关；至少 2 步、最多 8 步；步骤增删/复制/上下移动（保持 step_order 连续）；保存触发自动保存（200ms debounce 或显式保存，失败显示原因并可重试，不静默丢改动）；本地 draft 恢复仅在服务端加载失败时作为草稿提示，不覆盖服务端版本。
  - 右栏 `FunnelResults`：
    * Overall Metrics：总转化率、总进入数、总错误数、平均耗时、P99 latency（按 `latency_pointer` 时间定义）；
    * Funnel Graph：每步柱/条+转化率+错误数；
    * Step Transition Metrics：相邻步转化率/耗时/错误率；
    * Funnel Metrics Table：每步 count、转化率、错误数；
    * Top Slowest Traces（默认 5）/ Traces with Errors：可点击进入 `/apm/traces/:traceId?spanId=`；
  - 分析查询参数：`from/to` 来自顶栏（或 pinned），步骤更新后自动重算（或 Run 按钮，按产品一致性选择：编辑提交后 200ms 去抖自动分析；显示正在分析/取消）；无匹配 trace 的空态明确“没有 trace 满足全部步骤”，不画 0 假图；缺失 service/span 名称的步骤显示可操作错误；接口失败保留上次成功结果并显示错误/重试。
  - 结果口径：必须按 `t_i_time > t_{i-1}_time`（`end` pointer 加 span 时长）计算转化；错误条件 per-step；不得用无时间顺序的集合交集。

#### 4.3.6 服务地图 `/apm/service-map`
- 头部/工具条：标题“服务地图”、全局时间窗/命名空间、ResourceAttributes 过滤、搜索、流量阈值（默认 10 req）、仅看错误、显示自检流量（默认隐藏 selftest-*）、`N 节点 / M 调用`。
- 画布：force-directed/拓扑布局；节点类型 `service/tool/model`；大小=调用量或阈值映射，颜色=错误率区间（明确图例）；边=调用关系，粗细/颜色=调用量/错误率/延迟；edge tooltip 展示 callRate、errorRate、P99；选中节点/边显示右侧详情（上下游、调用量/错误率/P99、打开服务详情/链路）。
- URL 保存过滤与选中；页面状态 loading/error/empty（无依赖边 vs 无节点/无过滤结果）；“无调用关系”给扩大窗口/去链路；大图上限/抽样必须 in response `degraded/note` 明确呈现（不可伪装全量）。
- 节点/边数据来自服务地图专用查询（§5.3），不依赖前端多接口拼装；P99 单位为 ms、callRate 单位为 calls/sec（与 SigNoz 前端协议一致），前端不二次估算。

#### 4.3.7 异常列表 `/apm/exceptions` 与详情 `/apm/exceptions/:groupId`
- 列表（对齐 SigNoz Exceptions）：左侧 QuickFilters/ResourceAttributes，过滤条件：`exceptionType`、`serviceName`、tags、文本搜索；排序（发生次数/首次/最后时间） + 分页（limit 默认 50，max 200）；每行展示 exception type/message、service、span/operation、count、last seen、sample trace 链接；总数来自独立 `count` 接口（与列表筛选同口径）；状态机/取消/错误/空态（无异常或筛选无结果）与上述一致。
- 详情：路径 `groupId` + `errorId/timestamp`；显示 exception type、message、事件 ID/时间戳、service/span、属性 key/value 表、堆栈（可复制/折叠）、resource attributes、关联 trace/span 跳转按钮（`/apm/traces/:traceId?spanId=`）；支持 `上一处/下一处`（按时间排序，`nextPrev` 接口）；缺少 groupId/timestamp 回退 `/apm/exceptions`；错误/404 明确提示。
- 平台扩展与边界：原 `/problems` 的 ack/close/ignore/assign/comments 工作流与 SigNoz Exceptions 不是同一模型；推荐重构为“异常 = 只读可观测事件 + 平台扩展动作（如保留事件状态）放在独立 `incidents/problems` 资源”，APM 异常页不混入旧 problem 字段；若产品坚持保留动作，必须在 API/页面 labeling 上分开（见 §6.2 待决/实施拆步）。

### 4.4 跨产品跳转与不跳菜单保证

| 起点 | 动作 | 目标路径 |
|---|---|---|
| 服务列表/详情 | 打开 LLM 专属应用/智能体视图 | `/llm/apps?service=<name>`（或 `/llm/apps/:name` 新 AI 详情） |
| 服务详情 | 去链路/日志/DB/External | `/apm/traces?filter=service:<name>`、`/logs?...`、同页 tab |
| 服务地图 | 打开服务/上下游/看链路 | `/apm/services/:name`、`/apm/traces?filter=service:<name>` |
| 异常详情 | 打开关联 trace span | `/apm/traces/:traceId?spanId=<spanId>&tab=overview&spanTab=overview` |
| 漏斗结果 | 打开样本 trace/错误 trace | `/apm/traces/:traceId?spanId=...` |
| 链路详情 | 服务页 | `/apm/services/:serviceName` |

所有目标必须是明确路径（不依赖 `?type` 切换菜单归属）；返回按钮遵循“回父级路由或浏览器 back”，不能跳到另一个产品面。

### 4.5 交互/可访问性/响应式统一要求

- 390px 单列布局：服务列表卡片化/横向滚动不溢出；轨迹详情侧栏堆叠；漏斗配置与结果上下堆叠；服务地图画布可拖拽缩放。
- 键盘：列表 `j/k`、Enter 打开、`/` 聚焦搜索、Esc 关抽屉/清选中；详情瀑布/火焰缩放键保留；输入框内不触发全局快捷键；图标按钮 `aria-label`/`title`。
- 所有异步请求可取消（AbortController/React Query cancel），切换路由/筛选/时间窗取消旧请求；响应乱序不得覆盖新结果（请求序号/Abort 双重保护）。
- 数字格式统一：P99/耗时 ms/s、错误率 %、成本 USD、Token 千分位；空值显式 `—` 或“暂无数据”，禁止 Infinity/NaN；图表/表格/接口同源（同一响应口径）。
- 错误文案给可行动作：缩小时间窗、清除筛选、重试、增加过滤；400 参数错误就地定位字段；超时/503/502 分别说明与重试。

## 5. 目标数据、查询内核、API、存储与权限设计

### 5.1 核心数据模型（前后端共享语义）

```ts
// 统一时间范围：epoch ms，to 独占/按统一约定（文档规定区间 [from,to) 或包含端需在实现注明）
type TimeRange = { from: number; to: number };

interface TraceRow {
  trace_id: string; service: string; name?: string; namespace?: string;
  start_ms: number; duration_ms: number; span_count: number;
  error_count: number; status: 'ok'|'error'|'unset'|'unknown';
  input_tokens?: number; output_tokens?: number; cost_usd?: number;
  models?: string[]; tools?: string[];
}
interface TraceDetail {
  summary: TraceRow & { end_ms: number; total_spans_count: number; error_spans_count: number; ai?: AiSummary };
  spans: Span[]; // 分页/上限策略见 §5.6
  critical_path_ms: number; self_time_ms: Record<string, number>; bottleneck?: string;
}
interface Span {
  trace_id; span_id; parent_span_id?: string; name; service;
  kind: 'llm'|'tool'|'agent'|'chain'|'db'|'cache'|'mq'|'rpc'|'entry'|'retriever'|'embedding'|'internal'|'other';
  span_kind?: string; start_ms; end_ms; duration_ms; status; error_type?; error_msg?;
  attributes: Record<string, unknown>; events?: SpanEvent[]; input_preview?; output_preview?;
}

interface FunnelStep {
  id: string; step_order: number; name?: string; description?;
  service_name: string; span_name: string;
  filters: { op: 'and'|'or'; items: Array<{ key: string; op: string; value: unknown }> } | null;
  latency_pointer: 'start' | 'end';
  latency_type?: 'p90' | 'p95' | 'p99'; // 统一枚举 p90/p95/p99
  has_errors: boolean;
}
interface Funnel {
  funnel_id: string; funnel_name: string; description?: string; tags?: string[];
  steps: FunnelStep[]; created_at: number; updated_at: number;
  created_by: string; updated_by: string;
}
interface FunnelAnalytics {
  total: number;
  metrics: { conversion_rate: number|null; avg_duration_ms: number|null; latency_p99_ms: number|null; error_count: number };
  steps: Array<{ step_order; name; service_name; span_name; count: number; conversion_rate: number; error_count: number; latency_p99_ms?: number }>;
  transitions: Array<{ from_order; to_order; conversion_rate: number|null; avg_duration_ms?: number; error_rate?: number }>;
  slowest_traces: Array<{ trace_id; duration_ms; span_count; steps_completed: number }>;
  error_traces: Array<{ trace_id; error_count; error_step?: number }>;
}
interface ServiceItem {
  service_name: string; type?: 'llm'|'standard'|'unknown';
  p99_ms: number; avg_ms: number; call_count: number; call_rate: number;
  error_count: number; error_rate: number; four_xx_rate?: number;
  top_level_operations?: string[]; data_warning?: string[];
}
interface ServiceOverview {
  apdex?: number; kpis: {...}; metrics: TimeSeries; dependencies: {upstream/downstream...}[];
  operations?: OperationItem[]; windows: TimeRange;
}
interface OperationItem { name: string; p50_ms: number; p95_ms: number; p99_ms: number; count: number; error_count: number; }
interface ServiceMap {
  from_ms; to_ms; nodes: Array<{ id: string; name: string; kind: 'service'|'tool'|'model'; requests; errors; error_rate; p99_ms; call_rate; tier?; upstream_count; downstream_count; }>;
  edges: Array<{ parent: string; child: string; kind: 'call'|'tool'|'model'; call_count; call_rate; error_rate; p99_ms; }>;
  degraded?: boolean; note?: string;
}
interface ExceptionGroup {
  group_id: string; exception_type: string; exception_message: string; service: string;
  span_name?: string; count: number; first_seen_ms: number; last_seen_ms: number;
  error_id?: string; timestamp_ms?: number; sample_trace_id?: string; sample_span_id?: string;
}
interface ExceptionEvent {
  group_id: string; error_id: string; timestamp_ms: number; exception_type: string; exception_message: string;
  service: string; trace_id: string; span_id: string; attributes: Record<string, unknown>;
  stack_trace?: string; events?: Array<{ name; time_ms; attributes }>;
}
```

> 命名常量：`Trace ID`/`Span ID`/`Service`/`Exception`；API 统一 snake_case（与现有 obs 一致），前端展示中文。`error_rate`/`call_rate`/`conversion_rate` 均为 0..100 的百分数还是 0..1 需统一：本设计规定 API 全部用 0..100（与现有 obs `ApmTraceExplorer`/`ServiceItem` 的百分数一致），命名中显式 `_pct` 或文档说明；若沿用 SigNoz 的 0..1 字段必须字段名区分（`ratio`），禁止同名字段两种单位。

### 5.2 统一过滤 DSL 与查询内核

#### 5.2.1 Filter DSL 语法与语义（traces/spans/exceptions 共用）

- 形式：`key:value key2:>10 key3:("a" OR "b") -key:error kind:llm`，支持 `=`/`!=`/`=~`/`!~`/比较 `> >= < <=`/范围/词组引号/转义/`AND`/`OR`/`NOT`（优先级：括号 > NOT > AND > OR）；保留词通过引号转义。
- 未知字段必须返回 400（错误含字段名、可接受字段清单、建议）；**禁止**降级为 `name LIKE '%key:value%'` 全文搜索（修复当前 parser 对未知字段静默降级的风险；`query_traces.go:395` 已有 `checkTraceFilterFields` 保护，需扩展至所有 APM 端点并统一 registry）。
- 字段 registry：`service`、`span.service`、`namespace`、`env`、`tenant`、`team`、`service.type`、`kind`/`span.kind`、`name`/`span.name`、`agent`、`agent_id`、`model`、`provider`/`gen_ai.system`、`tool`/`tool.name`、`status`、`status_code`、`error`/`has_error`、`trace_id`、`span_id`、`session_id`、`user_id`、`duration_ms`、`duration_nano`、`cost_usd`、`input_tokens`/`output_tokens`、`prompt.name`、`finish_reason`、`resource.*`/`attr.*`（受控资源属性）等；不同 signal 允许子集，由统一 registry 暴露给 OpenAPI/UI 补全。
- 结构化等价物：API 同时接受 `filter: string` 或 `filter: {expression?: string, items?: FilterItem[]}`（二者互斥；UI 编辑器输出结构化 chips 后序列化为 expression 或直接发送 items；服务端统一 normalize）。
- 排序白名单：列表各自限定（traces: `start_ms|duration_ms|span_count|cost_usd`；services: `service_name|p99|error_rate|calls|avg_duration|cost_usd`；exceptions: `count|first_seen|last_seen|service`；funnels: `updated_at|created_at|funnel_name`）；非法字段 400，不静默回退。
- 聚合语义：`count()`、`error_rate()`（`errors / count * 100`，0 count 返回 0/null 依契约）、`p50/p95/p99(duration_ms)` 采用 nearest-rank 排序（当前 obs `traceNearestRank` 口径，需在文档/响应 meta 注明），`avg/max/sum`；`groupBy` 字段来自 registry 且区分 resource/span/log context；`having` 作用于组聚合后的值（> >= < <= = !=），在分页/limit 前过滤；bucket 计数/时间 bucket 对齐规则显式（step 必须基于整窗口预算，epoch 对齐，时区无关）。

#### 5.2.2 统一查询端点（替代各页面自定义拼装）

`POST /api/v1/query`（沿用 obs 统一入口，扩展/正式化；OpenAPI 需覆盖所有字段）：

```json
{
  "signal": "traces | spans",
  "from": 1700000000000, "to": 1700003600000,
  "requestType": "rows | time_series | scalar",
  "filter": "service:checkout status:error duration_ms:>500",
  "groupBy": ["service"],
  "aggregations": [{"expression": "count()", "alias": "count"}],
  "having": {"op": ">", "value": 3, "agg": "count"},
  "step": "60s", "limit": 50, "offset": 0,
  "sort": [{"field": "start_ms", "dir": "desc"}],
  "maxDataPoints": 500,
  "meta": {"timezone": "Asia/Shanghai"}
}
```

- 响应（discriminated union）：`{type:'rows', rows, total, stats}` / `{type:'time_series', series:[{labels,points}], stats}` / `{type:'scalar', value, stats}`；`stats` 统一 `{scanned, returned, truncated, degraded?, duration_ms, step_ms}`；`truncated` 显式标记，禁止静默截断；`series` 各桶求和与 scalar 必须相同（同一 filter/窗口/step 校验，现有 `query_traces.go` 约束保留并测试）。
- 请求取消：客户端 `AbortSignal` + 服务端 context cancel；不写部分结果；后端每请求去重/并发限制与 Doris/SQLite 双实现一致。
- 错误：400 参数（未知字段/非法表达式/非法 step/超限）、401/403、404（detail 资源）、409（funnel 版本冲突）、503 数据源不可用、504 超时；统一 envelope `{error:string, code:string, causes?:[{field,message}], request_id?}`（`error` 保持 obs 兼容字符串，`code/causes` 为新增结构化字段）。

### 5.3 APM 资源 API 契约（新命名空间，删除旧 API）

> 目标 API 采用 `/api/v1/apm/*`（与旧 `/api/v1/traces|spans|services|problems|exceptions` 分离），统一 `authz` 与 OpenAPI；`POST /api/v1/query` 为共享查询入口。所有读接口需 `apm:read`，写接口按 §5.6。

| 方法/路径 | 用途 | 请求/响应要点（OpenAPI 必须完整） | 替代旧 API |
|---|---|---|---|
| `GET /api/v1/apm/services?from=&to=&q=&type=&sort=&dir=&page=&size=&namespace=` | 服务列表 | 响应 `{items:[ServiceItem], total, page, size, facets:{types:{llm,standard,all}}, stats}`；服务端过滤/排序/分页；`q` 搜索服务名/模型 | 旧 `GET /api/v1/services`、前端 `/breakdown` 拼装 |
| `GET /api/v1/apm/services/{name}/overview?from=&to=&namespace=` | 服务详情 Overview + KPIs | `ServiceOverview`（Apdex、RPS、错误率、P50/P95/P99、吞吐、成本、LLM Token 调用；图序列与依赖表；`warnings` 数据缺口） | 旧 `/services/{name}/metrics` + 多接口拼装 |
| `GET /api/v1/apm/services/{name}/operations?from=&to=&namespace=&limit=&offset=&sort=` | Top-level Operations | `{items: OperationItem[], total, stats}`；默认 P99 desc；limit 1..500，offset>=0 | 旧 `/api/v1/services/{name}/calls`/`analytics` 混合 |
| `GET /api/v1/apm/services/{name}/calls?kind=db|external&from=&to=&namespace=&limit=&offset=` | DB/External 调用 | `{items:[{target,kind,count,error_count,error_rate,p50_ms,p95_ms,p99_ms}], total, stats}` | 旧 `/services/{name}/calls`（需规范 kind/目标/空态） |
| `POST /api/v1/query {signal:'traces'}` | 链路列表/时序/标量 | 见 §5.2.2；`rows` 字段 TraceRow；支持 `filter/groupBy/aggregations/having/sort/limit/offset/step`；`time_series` 点对齐；`scalar` 校验 | 旧 `/query` traces 部分已有，补正式 schema/未知字段保护/测试 |
| `POST /api/v1/query {signal:'spans'}` | Span 级查询（服务详情/异常/属性） | span rows / time_series / scalar；字段来自 Span 模型；默认排除未采样/缺失值；limit/offset 上限 | 旧 `/spans` / 各 analytics |
| `POST /api/v1/query`（facets 子资源 `POST /api/v1/apm/traces/facets`） | Traces facets | 请求 `{from,to,filter,fields:[...]}`；响应 `{fields:[{field,items:[{value,count}]}]}`；计数与 rows 同 filter（trace 口径）；字段白名单 `service,status,namespace,agent,model,tool,env` | 旧 `/facets` |
| `GET /api/v1/apm/traces/{traceId}` | Trace detail | `TraceDetail`（summary/spans/critical_path/self_time/bottleneck；大 trace `truncated`/`limit` 说明）；`?include=summary,spans,evals` 可选，默认按需分页见下 | 旧 `/api/v1/traces/{id}` |
| `GET /api/v1/apm/traces/{traceId}/summary` | Trace 摘要 | `TraceSummary`（头信息、span/error count、AI 摘要、start/end） | 新（对齐 SigNoz summary） |
| `POST /api/v1/apm/traces/{traceId}/spans` | Trace span 分页/视图 | `{view?:'all'|'error'|'critical', query?, spanId?, cursor?/offset?, limit 默认 100 最大 500}` → `{spans, next_cursor?, total, truncated}`；保持树顺序 | 旧详情一次性 5000 截断 |
| `GET /api/v1/apm/traces/{traceId}/spans/{spanId}` | 单 span 详情 | 全量 attributes/events/resource；与 summary 一致 | 新 |
| `GET /api/v1/apm/traces/{traceId}/thread?cursor=&limit=&spanId=` | AI 线程 | only gen_ai spans（LLM/tool/agent）按时间；`items/next_cursor/prev_cursor/total`; 无 AI 数据空数组 | 新 |
| `GET /api/v1/apm/traces/{traceId}/highlights?views=` | Trace highlights | 每服务/视图首 span 列表（对齐 SigNoz highlight）；避免前端全量拉取 | 新 |
| `POST /api/v1/apm/funnels` | 创建漏斗 | body `{funnel_name,description?,tags?}` → `201 {funnel_id,funnel}`；空/长/重名校验 | 无旧 API |
| `GET /api/v1/apm/funnels?q=&sort=&dir=&page=&size=` | 漏斗列表 | `{items:[{funnel_id,funnel_name,description,step_count,created_at,updated_at,created_by,updated_by}], total,page,size}`；`q` 搜索名称/描述 | 无旧 API |
| `GET /api/v1/apm/funnels/{funnelId}` | 漏斗详情（含 steps） | `Funnel`（含 steps 有序，step_order 连续）；404 结构化 | 无旧 API |
| `PUT /api/v1/apm/funnels/{funnelId}` | 重命名/描述/tags | 乐观并发 `version`（必填或 If-Match）→ `409 conflict` 带 `current_version`；返回更新对象 | 无旧 API |
| `PUT /api/v1/apm/funnels/{funnelId}/steps` | 保存步骤 | body `{steps:FunnelStep[],version?}`；校验 2..8、order、service/span/latency/filters；返回 `Funnel` + `version+1`；支持自动保存 | 无旧 API |
| `DELETE /api/v1/apm/funnels/{funnelId}` | 删除漏斗 | 204 或 `{deleted:true}`；无权限/不存在 403/404；审计记录 | 无旧 API |
| `POST /api/v1/apm/funnels/{funnelId}/analytics/overview` | 漏斗结果总览/每步/过渡/慢/错 | body `{from,to}` → `FunnelAnalytics`（含 steps、transitions、slowest_traces、error_traces）；按 §5.2 时间顺序与 pointer 口径 | 旧 `GET /traces/funnel` 简化结果（删除） |
| `POST /api/v1/apm/funnels/{funnelId}/analytics/validate` | 步骤预检 | body `{from,to,steps?}` → `{valid,missing:[...],warnings}`（仅验证定义/服务/span 存在，不做全量结果） | 对齐 SigNoz validate |
| `POST /api/v1/apm/service-map/query` | 服务地图 | body `{from,to,filter?}`（filter 支持 service/kind/tag）；响应 `ServiceMap`；`degraded/note` 说明 rollup 完整性/采样 | 旧 `GET /api/v1/servicemap`、`/topology` |
| `POST /api/v1/apm/exceptions/list` | 异常分组列表 | body `{from,to,q,service,exceptionType,tags,order,orderParam,limit,offset}` → `{items:ExceptionGroup[],total,page,size,stats}` | 旧 `/api/v1/problems`（工作流分离）、`/exceptions` |
| `POST /api/v1/apm/exceptions/count` | 异常计数 | 同过滤条件 → `{count}`；与 list 同口径 | 对齐 SigNoz countErrors |
| `GET /api/v1/apm/exceptions/groups/{groupId}?timestamp=` | 异常组/当前事件 | 返回 `ExceptionEvent`（含 stack_trace、attributes、trace/span 链接、group 元数据） | 旧 `/problems/{id}` |
| `GET /api/v1/apm/exceptions/events/{errorId}` | 单异常事件 | 精确事件（含 group/event 字段） | 对齐 SigNoz errorFromErrorID |
| `GET /api/v1/apm/exceptions/events/{errorId}/neighbors?timestamp=&groupId=` | 上一处/下一处 | `{prevErrorId?,nextErrorId?,prevTimestamp?,nextTimestamp?}` | 对齐 nextPrevErrorIDs |

**删除旧 API 清单**（实施阶段）：`GET /api/v1/traces`（若被 `/api/v1/query` 完全取代；导出用新 `/api/v1/apm/traces/export` 或 query raw）、`GET /api/v1/spans`、`GET /api/v1/breakdown`、`GET /api/v1/series`、`GET /api/v1/analytics`、`GET /api/v1/overview` 中 APM 依赖字段、`GET /api/v1/services`、`GET /api/v1/services/{name}/metrics|calls`、`GET /api/v1/traces/funnel`、`GET /api/v1/servicemap`、`GET /api/v1/topology`、`GET /api/v1/problems*`、`GET /api/v1/exceptions`（旧轻量异常）；若其他非 APM 页面仍使用某个端点（如 `/api/v1/breakdown` 可能被 AI 页面用），保留通用端点的页面依赖，但 APM 页面一律切到 `/api/v1/apm/*` + `/api/v1/query`，文档阶段在实施清单逐端点确认最后引用后删除 APM-only 路由。

### 5.4 OpenAPI 计划

- 保持 `api/openapi.yaml` 为唯一真源，`server/web/ui/openapi.yaml` 同步（实施时用 `scripts/test/openapi-lint.py` 校验）。
- 删除旧 APM paths（`/traces`, `/spans`, `/services`, `/traces/funnel`, `/servicemap`, `/topology`, `/problems*`, `/exceptions` 旧契约）或按保留通用端点原则收敛；新增 §5.3 全部 paths/components（`ServiceItem`, `ServiceOverview`, `TraceRow`, `TraceDetail`, `Span`, `Funnel`, `FunnelStep`, `FunnelAnalytics`, `ServiceMap`, `ServiceMapNode`, `ServiceMapEdge`, `ExceptionGroup`, `ExceptionEvent`, `QueryEnvelope`, `ErrorEnvelope`）；
- 每个操作必须有 summary/description、parameters 示例、request/response schema、错误响应 description；`DashboardDoc` 等现有 patch 保持；
- API contract 测试 `scripts/test/api-contract.py` 必须反映新路由集合（实施阶段同步测试）——文档阶段列清单，不改脚本。

### 5.5 SQLite + Doris 存储设计（APM 新增/规范表）

#### 5.5.1 通用约定

- 双实现强制：新增 `store.Store` 方法（及需要时的 APM 接口）必须同时在 `server/internal/store/sqlite` 与 `server/internal/store/doris` 实现；禁止 `errNotImplemented` 假实现；对应 schema 同时写入：
  - SQLite：`server/internal/store/sqlite/schema.go`（`CREATE TABLE IF NOT EXISTS ...`）
  - Doris：`server/internal/store/doris/schema/001_core.sql`（MOW Unique/Aggregate Key；分区/分桶；类型映射见现有 `001_core.sql`）
- 所有表带 `tenant`（已有约定）；时间统一 ms BIGINT；JSON 字段 SQLite TEXT / Doris STRING/JSON，API 层解码；布尔 SQLite INTEGER 0/1 / Doris TINYINT/BOOLEAN。
- 读写一致性：分析表 `spans/traces` 由 ingest 增量更新；服务/漏斗/异常/地图均从同一 `spans/traces` 与 rollup 生成；所有 rollup 重算/回放只从去重后 spans 重建（对齐现有 `rollup_minute` 机制）。

#### 5.5.2 目标表（APM 增量/清洗 schema）

1) `spans`（现有表规范补列/索引，SQLite + Doris 同步）：
   - 保留现有全部列；新增/明确 `is_root`（parent_id=''）与 `is_entry_point`（由 ingest 根据 span_kind/规则推导，统一 Go 逻辑写列，Doris 加列/默认值，SQLite 加列），用于服务列表 `isRoot OR isEntryPoint` 口径与漏斗时间窗；
   - 索引：`spans(start_ms)`、`(namespace,start_ms)`、`(service,start_ms)`、`(trace_id)`、`(trace_id,start_ms)`、`(status,start_ms) WHERE status='error'`、`(model,start_ms)`、`(kind,start_ms)`；Doris 增加 inverted index on `service/name/error_msg`，ROLLUP/排序键保证 trace 查询。
   - `attrs`/`events` 存储不变，但异常详情避免全表扫：详情按 `(tenant,trace_id,span_id)` 点查。

2) `traces`（现有表规范补列/索引）：
   - 保证 SQLite/Doris 列一致：至少 `trace_id,tenant,env,namespace,team,service,agent,agent_id,name,session_id,user_id,start_ms,end_ms,duration_ms,span_count,error_count,input_tokens,output_tokens,cost_usd,status,models,tools,kind_mask,is_root,updated_ms`；`kind_mask` 位掩码与 SQLite `schema.go:70-112` 对齐，Doris 补齐列和索引（当前 Doris 骨架缺 `kind_mask/is_root`，实施时补）；
   - 服务列表可用 `traces` root 归属聚合（或 `spans isRoot OR isEntryPoint` 聚合，二选一在实现阶段由测试锁定：推荐以 `traces.service` 根归属作为服务列表值，与现有 obs 口径/漏斗 sample 一致）。

3) `trace_funnels`（新表，SQLite + Doris `Store` 持久化漏斗定义与步骤）：
   - 字段：`id TEXT PRIMARY KEY`（UUID）, `tenant`, `funnel_name TEXT NOT NULL`, `description TEXT`, `tags_json TEXT`, `steps_json TEXT NOT NULL`（有序 FunnelStep[] JSON）, `version INTEGER NOT NULL DEFAULT 1`, `created_at_ms BIGINT`, `updated_at_ms BIGINT`, `created_by TEXT`, `updated_by TEXT`；
   - Doris DDL 形态：`UNIQUE KEY("tenant","id") DISTRIBUTED BY HASH("id") BUCKETS 1 PROPERTIES('enable_unique_key_merge_on_write'='true')`，`steps_json STRING NOT NULL`；SQLite 同名列 + `CREATE INDEX ix_trace_funnels_tenant_updated ON trace_funnels(tenant,updated_at_ms DESC)`；
   - `store.Store` 新方法：`CreateFunnel(ctx,*Funnel) error`、`GetFunnel(ctx,tenant,id) (*Funnel,error)`、`ListFunnels(ctx,tenant, q, sort, dir, limit, offset) ([]Funnel,int64,error)`、`UpdateFunnel(ctx,*Funnel, expectedVersion int) (*Funnel,error)`、`UpdateFunnelSteps(ctx,tenant,id,steps,expectedVersion) (*Funnel,error)`、`DeleteFunnel(ctx,tenant,id) error`；SQLite/Doris 同步实现；版本冲突返回 typed `ErrFunnelVersionConflict{CurrentVersion}` -> API 409；
   - 审计：API 层写 `audit_log` 事件（funnel.create/update/delete），失败/成功都记录结果与 actor。

4) `service_dependency_1m`（新 rollup，服务地图）：
   - 粒度 `bucket_ms`（1m，按窗口对齐）、`tenant,env,namespace,parent_service,child_service,kind ('call'|'tool'|'model')`；指标：`calls, errors, sum_duration_ms, duration_buckets_json`（或 16 个 log/duration 累计桶列 `b0..b15`，Doris 用 `BIGINT SUM`，SQLite 用 INTEGER 列）；主键/唯一键覆盖维度；
   - 生成规则：由 ingest/rollup 从 `spans` 的 parent-child 跨服务对（parent.service ≠ child.service）及 tool/model span 聚合，按 `(parent_service,child_service/kind,target)` 写入；小时/天保留由全局 retention；不依赖“最新 300 trace 采样”；
   - 查询：`ApmServiceMap(ctx, Filter)` 读取 rollup 聚合 edges（calls/errors/sum/p99 buckets 合并），节点 KPI 从 traces/service rollup 聚合；响应 `degraded/note` 标记 rollup 未追上的窗口；当 rollup 缺失且调用方允许时回退 raw spans 并标明 `degraded=true`；SQLite/Doris 两实现同一算法。
   - SQLite 表 DDL：`CREATE TABLE service_dependency_1m(bucket_ms INTEGER NOT NULL, tenant TEXT NOT NULL, env TEXT, namespace TEXT, parent_service TEXT, child_service TEXT, kind TEXT, calls INTEGER, errors INTEGER, sum_duration_ms INTEGER, b0..b15 INTEGER, PRIMARY KEY(bucket_ms,tenant,env,namespace,parent_service,child_service,kind));` + 查询索引；Doris 同维度 UNIQUE KEY + SUM 聚合列。

5) `exception_groups_1m`（新 rollup，异常列表/计数）：
   - 分组键：`group_key` 由 `(tenant, env, namespace, service, exception_type, exception_message_normalized, span_name?)` 稳定哈希/UUID；分钟桶维度 `bucket_ms`；指标：`count, error_count`（同义可只 count）、`first_seen_ms, last_seen_ms`, `sample_trace_id, sample_span_id, sample_error_id`；
   - 原始 stacktrace/attributes/events 不复制进 rollup：详情通过 `spans` 点查（`trace_id/span_id`），保证详情与汇总一致；rollup 只做列表/计数；
   - 生成规则：从 `spans status='error'`（或 error_type/error_msg 非空且 status error）生成，规范化错误消息（保留原文 hash 与截断显示），每窗口 merge 计算 first/last/count；
   - Store 新方法：`ListExceptionGroups(ctx, filter) ([]ExceptionGroup, int64, error)`、`CountExceptionGroups(ctx, filter) (int64,error)`、`GetExceptionEvent(ctx, tenant, traceID, spanID) (*ExceptionEvent,error)`、`NeighborExceptionEvents(ctx, groupKey, errorID, timestamp, dir) (ErrorNeighbor,error)`；SQLite/Doris 双实现；异常事件 ID 约定 `error_id = sha256(trace_id + ':' + span_id)` 或稳定 `trace_id:span_id`（文档定 `trace_id:span_id` 简洁可回查，明确 URL 编码）；
   - 保留 `problems` 作为独立平台“事件/问题工作流”表（不混入 APM Exceptions），其 API/页面从 APM 异常页解耦；如产品决定删除该工作流，再单独迁移通知/告警依赖（见 §9 待决）。

6) 其他：索引/计数器 `rollup_minute` 继续记录分钟水位；`meta` 保存 schema 版本；SQLite `PRAGMA` 与 Doris 分桶容量文档化。

### 5.6 权限、审计、限制、超时、错误码

#### 权限动作矩阵

| 动作 | admin | platform | ops | dev | anonymous | service token (api/portal/ingest) |
|---|---|---|---|---|---|---|
| `apm:read`（服务/链路/地图/异常/漏斗读/分析） | ✅ | ✅ | ✅ | ✅ | ✅（若 anonymous 开启） | ✅ 只读 |
| `apm:funnel:write`（创建/重命名/步骤/删除漏斗） | ✅ | ✅ | ✅?（建议 ops 可写） | ❌ | ❌ | ❌ |
| `apm:exception:write`（若保留异常状态/评论动作，独立 action） | ✅ | ✅ | ✅ | ❌ | ❌ | ❌ |
| `service_type:write`（服务类型人工覆盖） | ✅ | ✅ | ❌ | ❌ | ❌ | ❌ |
| `audit:read` | ✅ | ✅ | ✅ | ❌?（按现有角色） | ❌ | ❌ |

- 复用 `server/internal/api/permissions.go` 的 `canControl/requireControl` 扩展 action table（增加 APM actions），并在 `api.go` 每个 `/api/v1/apm/*` 路由显式 `requireControl`；`/api/v1/query` 对 APM signal 使用 `apm:read`（保留 logs/metrics 的现有 metrics/logs 权限边界，文档阶段确认）。
- 所有写操作（funnel create/update/steps/delete、exception 可写动作、service-type 覆盖）写 `audit_log`：`actor, role, action, resource_type=id, before/after summary, result, ts_ms`；读操作不写 audit（除非管理策略）；service token 只读默认不变。
- 审计 action 名：`apm.funnel.create|update|delete|steps_update`、`apm.exception.action`、`apm.service_type.update`；与 SigNoz `EditAccess` 对应。

#### 限制与超时（统一服务端真值，前端展示）

| 项 | 限制/默认 | 行为 |
|---|---|---|
| 统一 `/api/v1/query` 时间窗 | 由 UI 全局允许（如 1h..30d）；单次扫描上限 traces 200,000 / spans 200,000（现有 `traceScanMaxRows`），超过 | 400 `limit_exceeded` + 中文原因 + 建议缩小窗口/加 filter；不静默截断 |
| `rows` limit | 默认 50，最大 500；offset >=0 | 超限 400；返回 `total` 与 `stats` |
| `time_series` buckets | step 最小 1s；单序列点数上限 2000（现有 `traceMaxBuckets`）；默认 `step` 自适应 | 超限 400；scalar 与系列桶和一致 |
| trace detail | 首屏 spans 默认 500/最大 5000（分页 cursor）；单 span attrs/preview 截断上限统一（如 32KB preview），原文/额外字段分页 | 返回 `truncated` + 提示，不丢行不假 0 |
| services list | limit 默认 50、最大 200；总扫描上限 200,000 traces | 大窗口 400 或返回 `degraded`? 明确 400 `limit_exceeded` 并要求缩窗 |
| funnel | 步骤 2..8；list limit 默认 50 最大 100；analytics 扫描上限 50k traces / 单步 500k spans / sample 50 | 400 参数/上限错误；结果 `truncated`（sample 只截样本不截计数） |
| service map | 节点/边上限（如 200 nodes/500 edges）；rollup 时间粒度 1m；查询窗口与 rollup 缺失回退上限 | 返回 `degraded/note` 或 400 超限，不伪装全量 |
| exceptions | list limit 1..200、offset >=0；窗口扫描上限 200k；分组 rollup 水位不足时标明 `partial` | 400/`degraded` 显式 |
| 超时 | 普通 APM 查询/详情 15s；funnel analytics 30s；前端 apiFetch 超时 20s（funnel 35s），服务端先于前端返回明确 504 `timeout`（不出现前端 60s > 后端 25s 的矛盾） | 504 中文原因 + 重试/缩小窗口；context cancel 释放资源 |
| 缓存 | service list/overview/facets 短期缓存（如 10-20s，仅对同 filter/key 且不缓存错误）；funnels CRUD 不缓存；trace detail 不缓存或按 traceId 短缓存 | cache key 含 tenant/namespace/filter/window；写操作失效相关缓存；`stats` 标明 cached 可选 |

#### 错误码/错误体

- 统一 JSON：`{"error": "人类可读中文原因", "code": "invalid_argument|limit_exceeded|not_found|conflict|forbidden|unsupported|upstream_error|timeout", "causes": [{"field": "filter", "message": "..."}]}`（`error` 字符串保持 obs 既有前端兼容；新前端用 `code` 做动作）。
- 400：字段未知/类型错误/filter 解析失败/非法 step（明确 `field`）；409：funnel version conflict（返回 `current_version`/`current_funnel`，前端可刷新覆盖或取消）；404：资源不存在（trace/span/funnel/exception group/event）；403：角色/所有权；503：数据源未配置/不可用（消息区分“未配置”与“不可达”）；504：超时（含建议缩窗）。
- 任何 `200` 空结果与 `4xx/5xx` 严格区分；`degraded` 只用于数据不完整但成功返回，并附原因/范围，不可用于隐藏失败。

## 6. 能力域深度设计（源码级对照 → 目标方案 → 验收）

### 6.1 服务（Services + Service Detail）

#### 6.1.1 SigNoz 源码要点
- 列表语义：`pkg/modules/services/implservices/module.go:74-108,152-219` 基于统一 QBv5 查询，固定 scope `isRoot = true OR isEntryPoint = true`，返回 p99/avg/calls/callRate/errors/errorRate/4xx/4xxRate + `topLevelOps` 数据警告。
- 列表前端：`container/ServiceApplication/index.tsx:12-27`、`Columns/BaseColumnOptions.ts:11-31`、`Columns/ServiceColumn.ts:9-54`；服务名链接到 `/services/:servicename`。
- 详情：`pages/MetricsApplication/MetricsApplication.tsx:22-73` 三 Tab（Overview / DB Call Metrics / External Metrics），URL `?tab=`，`ApDexApplication` + `ResourceAttributesFilter` 常驻；`GetTopOperations`/`GetEntryPointOperations` 是独立 API（`module.go:110-150,306-412`）。
- 鉴权：`http_handler.go:362-371` 服务相关入口 `ViewAccess`（只读）。

#### 6.1.2 目标方案
- 列表页调用 `GET /api/v1/apm/services`（服务端查询，非前端拼接）；返回 `ServiceItem` 字段直接映射表格，不在前端重复聚合；类型筛选（all/llm/standard）由服务端 `service_types`/`has_llm` 语义实现，返回 `facets.types` 计数；默认按调用量/或 P99 排序（文档定默认：`p99 desc` 可选，UI 显示当前排序；保留 URL `sort/dir`）。
- 服务名（resource.service.name）是唯一服务身份；服务归属规则：列表/详情使用 trace root/entry 服务（等价 SigNoz root/entry point scope）；span 级 downstream 只在 calls/external/db/operations 查询中按 span.service 聚合，页面副标题注明“服务列表按根/入口 span 归属；调用明细按 span.service”。
- 详情 API 拆分对齐 SigNoz：Overview（`/overview`）、Operations（`/operations`）、DB Calls（`/calls?kind=db`）、External Calls（`/calls?kind=external`）；移除旧前端对 `/breakdown`、`/analytics`、`/series` 的多接口拼装（若这些通用接口保留给其他页面，APM 页仍只调用新聚合端点）。
- Tab 内容：
  - Overview：Apdex（可配置阈值，默认 500ms；`ApdexApplication` 设置入口保留）、RED KPI、流量/错误/P95/P99 曲线、依赖上下游；Top-level operations 摘要 + 链接到 Operations tab；数据缺口 `warnings` 展示。
  - Operations：`OperationItem` 表（name、p50/p95/p99、calls、errors、错误率）；服务端分页/排序；支持点击 operation 去 `/apm/traces?filter=service:<svc> name:<op>`。
  - DB Calls / External Calls：按 target（db.system / peer.service）聚合 calls/errors/error_rate/p50/p95/p99；空态说明缺哪个语义属性以及接入指引；可按 `(from,to,namespace,filter)` 过滤。
- 服务指标口径：统一使用 trace 级请求数（不被子 span 稀释）与 span 级调用目标分开；P99 采用最近秩；耗时单位 ms（API），UI 自动格式化；`NaN/Infinity` 不出现在 JSON（用 null/0+`available:false`）。
- 数据与缓存：客户端按 `(service,tab,from,to,namespace,filter)` 缓存 10-20s；切换时间窗/路由取消旧请求；服务类型人工覆盖写 `service_types` 并审计。

#### 6.1.3 验收条件
- 列表：10/200/超出扫描上限 fixture 下服务数、类型计数、分页、排序与 API 逐字段一致；空/错/加载状态正确；行点击进 APM 服务详情（不因 LLM 类型跳 AI 菜单；跨 AI 需显式按钮）。
- 详情：四个 Tab 深链刷新正确；Overview 指标与 API 一致；Operations 排序/分页正确；DB/External 空态不伪装 0；大窗口触发超时/上限时显示明确错误。
- 兼容/单测：SQLite+Doris 双后端同一 fixture 返回相同响应；权限矩阵通过。

### 6.2 链路探索（Traces Explorer）与链路详情（Trace Detail）

#### 6.2.1 SigNoz 源码要点
- Explorer：`pages/TracesExplorer/index.tsx:66-337` 由 QueryBuilder + QuickFiltersLayout + Toolbar + QuerySection + 四视图构成；查询与视图走 URL；`useShareBuilderUrl` 保存默认查询；取消用 QueryClient cancel；视图 `list/timeseries/trace/table`（`constants.ts:1-35`）；`QuerySection` 在 list/trace 只展示 Where 条件（`QuerySection/index.tsx:7-25`）。
- Query API：`POST /api/v5/query_range`（`querier.go:25-31`）使用 QBv5 `QueryRangeRequest`，builder query 支持聚合/过滤/分组/order/limit；`tracedetail.go:14-231` 提供 summary/waterfall/flamegraph/thread/highlights/spans 子资源，支持大 trace 按需加载。
- Trace Detail：`pages/TraceDetailsV3/index.tsx:11-53` 分 Overview/Thread 两 tab；header 组件 `TraceDetailsHeader.tsx:57-190` 提供 filters/Analytics/Options/下载/back；Span 详情含属性/事件/links/日志/分位/AI messages；`useSpanAttributeActions.ts` 支持属性下钻回 Explorer。

#### 6.2.2 目标方案
- Explorer 组件分层（从现有 `ApmTraceExplorer.tsx` 拆分，保留已有能力不重写）：
  - `TraceExplorerShell`：路由 Tab（探索/漏斗）、Quick Filters/Saved Views 兼容、Toolbar（run/cancel/refresh/auto-refresh）、QueryBuilder/QueryBar。
  - `TraceQueryState`：统一 URL/canonical 参数；draft vs applied（Run 才提交；取消保留上次结果）；chips 与 DSL 双向转换；字段建议来自 facet/registry。
  - `TraceResultTable/List/Timeseries/Trace`：服务端分页/排序/聚合；`peek` 抽屉为本平台扩展，保留但作为 row click 的首层预览；支持 `Enter` 打开完整详情。
  - `TraceFacetsPanel`：服务端多字段 facets（trace 口径计数），支持 `service/status/namespace/agent/model/tool/env`；与 filter 同步。
- 四视图语义目标：
  - `table`：完整字段表格（列选择器、排序、分页）；
  - `list`：紧凑链路行（适合快速 scan，含 preview I/O 摘要）；
  - `timeseries`：按 groupBy 的聚合曲线（count/error_rate/p95/p99/avg/max）；支持 step 自适应、having、scalar 对账；
  - `trace`：对齐 SigNoz `TracesView` 的 trace 级列表视图（服务端 `requestType=rows` + trace 聚合字段/列表列，不再有旧 `flame` 作为 Explorer 面板；单条火焰图移到详情页 `view=flame`）；已保留平台的 `graph`/`flame` 详情视图不删除。
- QueryBar DSL：按 §5.2 的统一 grammar；chips 只展示可编辑字段；未知字段、无效范围、非法正则就地错误；Run/Cancel 语义：Run 发请求并更新 URL applied 参数，Cancel abort in-flight 保持上次成功结果并显示 cancelled 标记。
- Trace Detail 目标：
  - Header + 两 Tab（Overview/Thread）；Overview 内 `view=waterfall|stats|flame|graph|evals|comments`（Evals/Comments 保留平台扩展；若产品不需可隐藏但 API 保留）；
  - Waterfall 渲染：保持现有虚拟滚动/缩放/搜索/折叠/着色/键盘；添加“按需加载 span children/descendants”机制（先 summary + 首页 spans，滚动/展开请求），大 trace 不一次性传 5000+；
  - Header 摘要：traceId、耗时、span/error count、模型/token/成本（有 AI 属性时）、start/end；错误根因/关键路径 hint 保留；
  - Span 侧栏：`spanId` URL 同步，tabs（overview/attributes/events/links/io/sc）；attributes 支持过滤/复制/Alt-click 查 traces；events 展开；linked spans 跳转；
  - Thread Tab：`GET /api/v1/apm/traces/{id}/thread?cursor=&spanId=` 分页显示 gen_ai LLM/tool/agent span，支持上下页/定位；无 AI span 显示空态，不报错；
  - 跨页链接：服务页跳 trace 用 `/apm/traces/:id`；异常/漏斗样本跳 trace 带上 `spanId`；从 trace 回服务页用 `/apm/services/:serviceName`。
- 数据存储/查询：Explorer 走 `/api/v1/query` signal=traces（或 spans），Detail 走 `/api/v1/apm/traces/{id}/*`；所有查询支持 namespace/time/tenant 作用域；limit/扫描上限按 §5.6，超限 400 并给出缩窗建议。

#### 6.2.3 验收条件
- Explorer 四视图/筛选/分组/having/step/facets/分页/取消/错误保留结果/URL 刷新恢复；filter DSL 矩阵测试（AND/OR/NOT/比较/正则/属性/未知字段 400）；series 点数和 == scalar；大窗口 400。
- Detail：summary/waterfall/flamegraph/thread/spans 按需接口；大 trace (>5000) 截断标记与分页可达；span 选中/URL/键盘/属性下钻/Events/Links/IO/评论/评估；无 LLM 数据 Thread 空态；跨产品链接不跳菜单。
- 双后端测试：SQLite/Doris 同一 trace fixture 的 summary/spans/query 结果一致（允许时间排序/NaN 规则明确）。

### 6.3 漏斗（Funnels）

#### 6.3.1 SigNoz 源码要点（与旧 obs 的差异必须显式修正）
- 路由/页面：Traces 模块内 `Funnels` Tab；列表/创建/详情为完整资源流程（`TracesFunnels/index.tsx:69-119`、`TracesFunnelDetails.tsx:13-54`）。
- 步骤模型：`FunnelStepData`（`types/api/traceFunnels/index.ts:10-21`）字段见 §2.5；默认两步 `start`/`end + p95`（`TracesFunnelDetails/constants.ts:4-59`）；编辑自动保存/草稿（`useFunnelConfiguration.tsx:60-160`）。
- API：`/api/v1/trace-funnels/{new,list,steps/update,{id}}` + analytics endpoints（`http_handler.go:2351-2384`）；权限：写 `EditAccess`，读/分析 `ViewAccess`。
- 分析语义：`clickhouse_queries.go:99-171` 明确使用 `latency_pointer` 计算 step time、`t_i_time > t_{i-1}_time` 序列判定、按步 errors/avg/p99；`query.go` 提供步间/慢/错 trace 分析。
- 存储：`trace_funnel` 表 + `FunnelStep` 含 `Order/ServiceName/SpanName/Filters/LatencyPointer/LatencyType/HasErrors`（`tracefunnel.go:16-40`）；`FunnelStore` CRUD（`store.go:9-15`）。

#### 6.3.2 目标方案（完整替换旧单页漏斗）
- 数据模型/状态：使用 §5.1 `Funnel/FunnelStep/FunnelAnalytics`；服务端持久化 `steps`（版本乐观锁）；前端本地 draft 仅用于未提交编辑与失败重试；自动保存 200ms debounce（失败提示并可手动重试，不覆盖服务端最新版本）；不将 steps 放 URL（仅 `funnelId` 和选中步/时间窗）。
- 页面：列表（搜索/排序/新建/删除/空态）；详情左右栏（配置/结果）；步骤编辑器字段与校验：
  - `service_name` 必填（从当前窗口服务目录选择；可搜索）；`span_name` 必填（从该 service 的 span name 目录选择/允许手输并校验存在）；
  - 每步 `filters` 用结构化条件行（key/operator/value，支持添加/删除，AND 组合；由统一 filter registry 校验）；
  - `latency_pointer` 默认第 1 步 `start`，后续 `end`；`latency_type` 仅作用于相邻步耗时（p90/p95/p99，默认 p95）；
  - `has_errors` 开关；`name/description` 可选；`step_order` 自动维护、至少 2 最多 8；重复步骤（相同 service+span+条件）允许？文档定禁止完全相同（UI 提示；后端校验 400）以避免无意义漏斗。
- 分析口径（必须实现并写入页面说明）：
  1. 对每条 trace，按步骤顺序寻找满足 `service_name` + `span_name` + `filters`（及 `has_errors`）的 span；
  2. 第 i 步时间 `t_i = min(timestamp)`（`start`）或 `min(timestamp + duration_nano)`（`end`）；
  3. 进入第 i 步要求 `t_1 > 0` 且 `t_i > t_{i-1}`（严格时间递增；同一时间戳按定义处理大宗小同期，文档固定 `>`）；
  4. 每步 count = 满足 1..i 的 trace 数；total = step1 count；conversion = count[i]/total（total=0 => null/0 明确）；errors = 满足步骤的 span `status=error`/error flag 统计；avg duration = `(t_last - t_first)` 对完成全漏斗 trace 的均值；p99 latency = 完成全漏斗 trace 的 p99（最近秩）；
  5. 结果返回 step transition（相邻步转化率/错误/耗时）、slowest traces（Top5，按完成全漏斗耗时降序）、error traces（按错误数/错误步骤）；
  6. 上限：2..8 步；单次窗口 traces 上限 50k、单步 spans 上限 500k（超出 400 并给缩窗建议，不静默截断）；样本 50 条；分析超时 30s。
- 存储与事务：`trace_funnels` 表（§5.5）；分析不落表（按需查询）；创建/更新/删除审计；删除有二次确认；不存在/版本冲突/无权限明确错误码。

#### 6.3.3 验收条件
- Go 单测：步骤校验（2..8、必填、重复、filters/未知字段）；时间顺序 fixture（A→B 时间倒置不计入；`start`/`end` pointer 与 duration 差值正确）；`has_errors` 过滤；avg/p99/错误/transition/slow/error 结果手算对齐；50k/500k/超时 400；版本 409；SQLite+Doris 双后端一致。
- UI 测试：列表搜索/排序/空态/新建/删除；详情深链刷新；步骤增删/服务-span 选择/过滤条件/pointer/type/has_errors；自动保存与失败重试；结果数字手算对齐、慢/错 trace 点击进入详情、空/错误/取消状态；URL/面包屑/菜单归属稳定（`APM › 链路`）。
- 文档同步：删除旧 `/traces/funnel` 页面/API 的文档与测试；`apm-signoz-source-alignment.md` 不再把旧漏斗称“已对齐”。

### 6.4 服务地图（Service Map）

#### 6.4.1 SigNoz 源码要点
- `store/actions/serviceMap.ts:15-61` 通过 `POST /dependency_graph {start,end,tags}` 返回 `ServicesMapItem[]`（`parent/child/callCount/callRate/errorRate/p99`）；`modules/Servicemap/ServiceMap.tsx:66-119` 强制使用 Redux store，空态 `No Service Found`，`ResourceAttributesFilter` 限定支持字段；`Map/utils.ts:35-126` 将边聚合为节点并生成图/工具提示。
- 后端 `http_handler.go:713-732` `dependencyGraph` 按 org+query 调 `reader.GetDependencyGraph`；ClickHouse 表 `distributed_dependency_graph_minutes_v2`（`clickhouseReader/options.go:27`）。

#### 6.4.2 目标方案
- API：`POST /api/v1/apm/service-map/query`；请求 `{from,to,filter?}`；响应 `ServiceMap`（兼容现有平台节点扩展 service/tool/model，同时边沿用 SigNoz 字段名 `parent/child/call_count/call_rate/error_rate/p99_ms` 或统一 camel? 设计统一 snake_case，OpenAPI 明确；前端适配层映射）；返回 `degraded/note` 说明 rollup 水位/回退。
- 存储/计算：`service_dependency_1m` rollup 从 spans parent-child 跨服务边 + tool/model 边生成；Service node KPI 来自 trace/service rollup；按 1m 聚合支持任意窗口精确合并；无抽样边或“最近 300 条 trace”作为兜底时必须标 `degraded` 并写原因（不声称全量）。
- UI：拓扑图（节点类型/大小/错误色）、筛选（服务名、仅错误、流量阈值、显示自检）、全局时间/namespace、ResourceAttributes filter、选中节点/边详情（上下游列表、调用量、错误率、p99、打开 `/apm/services/:name` 或 `/apm/traces?filter=service:<name>`）；空/错/loading/degraded 状态；深链 `from/to/tags/node/edge`。
- 性能：rollup 查询上限 200 nodes/500 edges；超限可返回 top N + `truncated` 说明；缓存 20s（按 query key）。

#### 6.4.3 验收条件
- Go fixture：跨服务 parent/child 边计数/错误率/p99、tool/model 边、无跨服务边、自检隐藏/阈值过滤、窗口合并、rollup 缺失回退标记；SQLite+Doris 一致。
- UI 测试：空图/错误/加载；节点/边选择与详情；筛选写 URL；点击服务/链路正确路由；不因 LLM 类型跳菜单；大图显示 degraded/notes。

### 6.5 异常（Exceptions）

#### 6.5.1 SigNoz 源码要点
- 列表：`pages/AllErrors/index.tsx:25-100` + `container/AllError/index.tsx:69-185`；API `POST /listErrors`（filters/sort/page）、`POST /countErrors`；详情：`pages/ErrorDetails/index.tsx:20-111` + `container/ErrorDetails/index.tsx:30-174`；API `errorFromErrorID`、`errorFromGroupID`、`nextPrevErrorIDs`；URL 参数 groupId/errorId/timestamp，事件属性/stacktrace/关联 trace，上一处/下一处。
- 路由 `/exceptions`、`/error-detail`；SideNav `Exceptions`；后端 handler `http_handler.go:389-393,761-840`，全 `ViewAccess`。

#### 6.5.2 目标方案
- APM 异常模型采用 SigNoz Exception Group + Event 语义（§5.1/§5.3）：
  - `groupId` 由 `(service, exception_type, normalized_message, span_name?)` 稳定哈希（同窗口一致；分组规则写入文档与测试）；`errorId = trace_id:span_id`（唯一、URL 安全，详情可点查 span）；
  - 分组 rollup `exception_groups_1m` 支持窗口列表/计数/首次最后见/样本 trace；详情从 `spans` 读取原文 stacktrace/attributes/events；
  - 列表 API `list/count` 服务端过滤（service/exceptionType/tags/q）、排序（count/last_seen/first_seen）、分页；URL 状态同步；行点击进详情（带 groupId/errorId/timestamp）；
  - 详情 API 返回事件字段（exceptionType/message/timestamp/service/span/trace/stack_trace/attributes/resource_attributes/events）；`neighbors` 返回上一/下一事件；缺失参数回退列表；
  - 空态与错误：无异常=“当前窗口无异常”+ 去服务/链路；缺 stacktrace 显示明确说明；数据被 retention 清理提示 404/已过期；
  - 平台扩展策略：旧 `problems`（ack/assign/close/ignore/comments/compare）不混入异常列表模型；推荐作为独立“事件管理/Problems”资源留待产品决定（§9），如果本期不实现就删除 APM 旧 `/problems` 页面与路由，只保留 Exceptions；不保留 `/problems/compare` 对比入口（如需要，后续单独设计）。
- 存储/双后端：`exception_groups_1m` rollup + rows spans；Store 方法两端实现；按 §5.5 分组/样本/检索；窗口上限和 `partial/degraded` 明确。

#### 6.5.3 验收条件
- Go fixture：异常 span 分组（同类型+规范化消息合并，跨 service 不合并）、count/首末时间/样本、stacktrace/attrs/事件详情、错误过滤、上一/下一事件顺序、retention 不存在 404、SQLite+Doris 一致。
- UI 测试：列表搜索/过滤/排序/分页/URL/空错状态；详情 stacktrace/属性/关联 trace/上一处下一处；点击 trace 进入 APM 详情并带 spanId；不跳 AI/APM 菜单。

### 6.6 查询与错误边界（所有 APM 能力共用）

- 单一 filter parser/registry：服务/链路/地图/异常/漏斗步骤全部复用；未知字段 400；过滤表达式错误返回位置/原因；禁止静默全文降级（补齐现有 `checkTraceFilterFields` 并对所有 endpoint 单测）。
- 统一时间/namespace/tenant 作用域：所有 SQL 查询带 `tenant/from/to`，`namespace` 强制从顶栏/查询参数进入；跨 namespace 汇总禁止；`from/to` 校验（`to>from`, 上限窗口由 API 返回明确错误）。
- 结果一致性：同一 filter/窗口下 list total / scalar / series bucket 和 / facet trace counts 必须一致（fixture 测试）；`truncated/degraded` 必须随响应返回而非 UI 猜。
- 幂等/并发：查询取消与 in-flight 合并/并发上限沿用现有 `metrics` GuardedSource 经验，APM handler 不阻塞其他请求；写操作（funnel save）乐观版本，冲突 409。
- 可观测性：每个 API 响应 `stats.duration_ms/scanned/returned/truncated/degraded`；服务端日志/指标记录 endpoint/status/latency（不泄露属性原文）；UI 错误与 `stats` 对应。

## 7. 分阶段实施计划（后续实现 Goal 使用，本 Goal 不执行）

| 阶段 | 范围 | 关键交付 | 依赖 | DoD/验收 |
|---|---|---|---|---|
| P0 清理与骨架 | 删除旧 APM 路由/页面/旧 API（按 §10 清单）；建立 `/apm/*` 路由与侧栏四项；统一错误/权限 action 骨架 | 路由表/侧栏/页面占位可打开；旧引用 0（grep 检查）；OpenAPI 空壳；编译通过 | 无 | 旧路由不再可达；所有 APM 访问落在 `/apm/*`；`apm:read/funnel:write` 权限框架单测通过 |
| P1 查询内核与存储 | 统一 query filter registry/`/api/v1/query` traces/spans 契约；SQLite+Doris schema/Store 新方法（funnel/exception/dependency rollup）；`store` 双后端接口 + 迁移 | `query` 请求/响应/DAX/过滤/上限/错误；双后端 CRUD/聚合；fixture | P0 | Go unit/integration：filter 矩阵、SQLite+Doris parity、limit/timeout/error codes |
| P2 服务 | 服务列表 API/UI+分页类型筛选；服务详情 4 Tab/Operations/DB/External API/UI；服务类型审计 | `/apm/services*` 完整页面与 API、OpenAPI | P1 | 服务 fixture/UI 回归/权限/审计/大数据分页测试 |
| P3 链路 | Traces Explorer 四视图/QueryBar/facets/URL/cancel；Trace detail summary/spans/thread/高亮按需 API/UI | `/apm/traces*` + 统一查询接入 | P1 | Explorer 视图/filter/aggregation/limit/cancel/URL；Detail 大 trace/span 分页/thread/键盘/跨页 |
| P4 异常 | Exception group/event rollup+API；`/apm/exceptions*` 列表/详情/neighbors；移除旧 `/problems` APM 页面（或组件拆分） | Exceptions 全链路 API/UI/OpenAPI/审计 | P1 | fixture 分组/排序/详情/上一处下一处/404/双后端；UI 过滤/URL/详情跳 trace |
| P5 漏斗 | Funnels CRUD/storage/审计；步骤模型/自动保存；analytics overview/steps/transitions/slow/error；UI list/detail | `/apm/traces/funnels*`、`/api/v1/apm/funnels*`、OpenAPI、UI | P1/P3 | 时间顺序/pointer/has_errors/错误与慢 trace/版本冲突/双后端/自动保存/空错/列表流程 |
| P6 服务地图 | `service_dependency_1m` rollup+Store 查询+API；拓扑图/筛选/详情/degraded | `/apm/service-map` API/UI | P1 | rollup fixture/跨服务边/阈值/时间窗/降级标记/双后端；UI 图交互/空错/深链 |
| P7 回归与收尾 | 补齐 API contract/OpenAPI lint/UI 回归；删除旧文档矛盾；性能/权限审计/可访问性/390px；README/文档同步 | 全量门禁通过 | P0–P6 | §8 全部测试通过，旧 API/路由引用 0，文档与代码一致，无临时产物 |

> 阶段顺序可并行部分：P1 是 P2–P6 的前置；P4/P5 可并行；P6 依赖 P1 rollup；每阶段必须独立通过编译、Go 测试、tsc、OpenAPI lint 与新增/受影响 UI 测试，不能把失败留到最后。

## 8. 测试与验收矩阵

### 8.1 Go/Store 测试（目标新增或重写）

| 测试文件（建议） | 覆盖 |
|---|---|
| `server/internal/query/apm_filter_test.go` 或 `query/parser_test.go` | 统一 filter grammar 全矩阵（AND/OR/NOT/范围/正则/引号/转义/属性/未知字段 400/空值）；服务/链路/漏斗/异常共用字段 registry |
| `server/internal/api/apm_query_test.go` | `/api/v1/query` traces/spans rows/series/scalar 对账（桶和=scalar=rows total）、分页/limit/step/offset/未知字段/取消/超时/400 错误体 |
| `server/internal/api/apm_services_test.go` | 列表筛选/类型/排序/分页/4xx/空数据；Overview/Operations/DB/External fixture 逐字段 |
| `server/internal/api/apm_trace_detail_test.go` | summary/waterfall/flamegraph/thread/spans 分页/highlight/大 trace 截断/span attrs/events；无 AI span 空态 |
| `server/internal/api/funnel_v2_test.go` | CRUD/版本 409/validation（2..8/未知字段/重复）；时间顺序 fixture、start/end pointer、duration、has_errors、avg/p99/errors/transitions/slow/error；上限 50k/500k/超时 |
| `server/internal/api/apm_exceptions_test.go` | 分组键/规范化消息/计数/首末时间/样本/详情 stacktrace/attrs/上一处下一处/retention 404/过滤/分页 |
| `server/internal/api/apm_service_map_test.go` | rollup 边/节点/跨服务未命中/工具模型边/窗口合并/阈值/降级标记/上限 |
| `server/internal/store/{sqlite,doris}/*apm*_test.go` | 新增 Store 方法双后端同名 fixture 对比（funnel CRUD、dependency rollup 聚合、exception groups、traces/spans 查询）；Doris SQL 生成/合并无 `errNotImplemented` |
| `server/internal/api/permissions_apm_test.go` | APM action 矩阵/服务账号只读/funnel 写权限/审计事件 |
| `server/internal/control`（如 funnel 放 control 也可） | 版本冲突、所有权、删除级联/不存在 |

### 8.2 OpenAPI/契约与静态门禁

- `scripts/test/openapi-lint.py`：所有新 paths/components 可解析、每个 response 有 description、OpenAPI 3.1；更新后 0 error。
- `scripts/test/api-contract.py`：新 `/api/v1/apm/*` 路由与 `api/openapi.yaml` 双向零差集；GET 分组/post 只读查询可达；禁止 500/501/502；115/115 基线按新路由重新计数（实施时更新阈值而非放宽）。
- `npx tsc --noEmit`、`go build ./...`、`go test ./server/...`；`git diff --check`；无临时解压/截图产物。

### 8.3 浏览器/UI 回归（Playwright/Chrome）

| 套件（建议重命名/新增） | 断言重点 |
|---|---|
| `scripts/test/ui-apm-nav.mjs`（替换旧 `ui-apm.mjs` 路由部分） | `/apm/services`、`/apm/traces`、`/apm/traces/funnels`、`/apm/service-map`、`/apm/exceptions` 侧栏/面包屑/高亮唯一；旧 `/apps` `/traces` `/trace/:id` `/traces/funnel` `/topology` `/problems` 不再可达（404/未定义）；跨产品 AI 链接跳 `/llm/*` 后归属 AI |
| `scripts/test/ui-apm-services.mjs` | 列表服务端搜索/类型/排序/分页 URL 往返；空/错/加载；详情四 Tab 深链/刷新；Overview KPI 与 API 对照；Operations 排序/分页；DB/External 空态与数据；390px |
| `scripts/test/ui-apm-traces.mjs` | Explorer 四视图/QueryBar/filter chips/facets/having/step/取消/失败保留结果/URL 往返；大 trace detail 分页/span 选中/waterfall 搜索键盘/thread 空态/事件/属性下钻/跳服务；不跳菜单 |
| `scripts/test/ui-apm-funnels.mjs` | 列表搜索/排序/空态/新建/重命名/删除；详情步骤 CRUD/服务 span 选择/结构化 filters/pointer/type/has_errors/自动保存失败重试；结果数字手算/transition/slow/error trace 点击；版本冲突；URL 刷新 |
| `scripts/test/ui-apm-map.mjs` | 服务地图节点/边渲染、筛选/阈值/仅错误/自检隐藏、节点/边选择和 URL、打开服务/链路、空/错/degraded/390px |
| `scripts/test/ui-apm-exceptions.mjs` | 列表过滤/排序/分页/计数一致、详情 stacktrace/属性/trace 跳转/上一处下一处/404/空态/URL |
| `scripts/test/ui-nav-groups.mjs` 等既有导航套件 | 全站分组/路由回归，更新 APM 目标路径，确保 AI/APM 互不串组 |

### 8.4 验收清单（实施完成后逐项 `[x]`）

- [x] AC-01 所有 APM 页面在 `/apm/*`，侧栏仅四项且路径归属；旧路径/旧 API 引用 grep 为 0。
- [x] AC-02 服务列表服务端分页/筛选/类型/排序，10/200/大批量 fixture 一致，不静默截断。
- [x] AC-03 服务详情四 Tab、深链恢复、Overview/Operations/DB/External 数据同源且空错态明确。
- [x] AC-04 Trace Explorer 四视图、filter registry/未知字段 400、聚合/series-scalar-rows 对账、facets 一致、取消/保留上次结果、URL 往返。
- [x] AC-05 Trace Detail summary/spans/thread/分页/大 trace 截断/span 侧栏/键盘/跨页链接，无 AI 空态正确。
- [x] AC-06 Funnels 列表/新建/详情/重命名/删除/自动保存/版本冲突/步骤校验（2..8/必填/pointer/type/has_errors/filters）。
- [x] AC-07 Funnel 分析时间顺序、latency pointer、duration、errors、transition、avg/p99、slow/error top、上限/超时/双后端 fixture 手算一致。
- [x] AC-08 服务地图 rollup 查询、节点/边指标、过滤、degraded 说明、双后端一致、UI 交互/路由/URL。
- [x] AC-09 Exceptions 分组/计数/筛选/排序/分页/详情/stacktrace/attributes/neighbors/trace 跳转/404/空态/双后端一致。
- [x] AC-10 权限 action 矩阵/服务 token 只读/funnel 写审计/服务类型审计；错误体 400/403/404/409/503/504 明确。
- [x] AC-11 OpenAPI 全量新契约、api-contract 双向零差集、openapi-lint 通过、前端 tsc/构建与 Go build/test 全通过。
- [x] AC-12 所有新增/更新 UI Playwright 套件、既有关键回归通过；390px/键盘/空错加载/取消/无临时产物。

## 9. 风险、待决问题与设计假设

### 9.1 已识别风险

| 风险 | 影响 | 缓解 |
|---|---|---|
| 服务归属口径 root/entrypoint vs span.service | 服务列表/详情/地图/漏斗计数可能对不上 | 在 §5/§6 定义唯一口径；建 fixture 对照测试；所有页面写明“按根/入口 span 归属服务”；双后端同测试 |
| 漏斗时间顺序重写 | 旧实现结果与目标结果可能差异大 | 以 SigNoz `clickhouse_queries.go` 为准重写测试；明确 start/end pointer、duration、严格 `>`、错误条件；给出前后差异文档与回归样本 |
| Doris SQL/MOW 能力与 SQLite 不完全等价 | 新 rollup/JSON/条件聚合成败差异 | Store 接口先锁定，SQLite 参考实现 + Doris 实现同一 fixture；Doris 表使用显式 SUM/UNIQUE KEY；CI/本地至少跑 Doris SQL 单测/生成检查；无 Doris 环境时在验收记录标明限制 |
| 一次大 trace / 大窗口扫描 | 超时/OOM/前端卡死 | 按需分页 + 硬上限 400/504 + 取消/并发限制 + `truncated/degraded` 明确；禁止静默截断 |
| 旧 `/problems` 与告警/通知存在依赖 | 删除旧 API 可能影响告警/事件/其他页面 | 实施前 grep 所有引用（含 `agentApi`、告警 context、Copilot、导航/命令面板、测试）；将“平台问题工作流”与 APM Exceptions 解耦，删除仅限 APM 旧页面/路由；涉及其他产品面时保留其底层 API 并列入清理清单 |
| 过滤 DSL 兼容性 | 旧调用方/测试使用 `query`、短信别名等 | 本次全新设计不保留 `?query=`；统一 `filter`；更新所有 UI/scripts 与文档；需要时过滤字段别名只做服务端规范映射并在 OpenAPI 文档列出 |
| 权限扩展影响现有角色 | 开发/运维/服务 token 访问 APM 失败 | 保留现有角色语义，新增 action 默认 `apm:read` 覆盖 admin/platform/ops/dev/anonymous；写动作按矩阵验证；单测覆盖 9 角色/服务 token |
| 时间/时区/窗口约定 | 图表桶和/详情时间不对 | 明确 API ms epoch 与 `[from,to)`/包含端约定；step/桶对齐规则测试；时区仅影响展示 |

### 9.2 待决问题（需实施前产品/架构确认）

1. **旧 `/problems` 工作流**：是保留为独立平台事件/问题管理（ack/assign/close/ignore/comments）并从 APM 异常页分离，还是彻底删除？本设计推荐保留为独立资源但 APM 异常页不混用；告警/SLO/事件页若依赖必须同步迁移，不在本次 APM 设计范围内直接删。
2. **服务地图节点扩展**：是否继续显示 `tool`/`model` 节点（本平台差异能力），还是严格按 SigNoz service→service 图？推荐保留但通过明确 `kind` 字段与筛选开关，不冒充 SigNoz 原生节点；需产品确认。
3. **Trace Detail 平台扩展**：评估/评论/纠错/人工评分/Playground 跳转是本平台已实现能力；推荐保留在 `evals/comments` 视图与 span 面板扩展区，不因对齐 SigNoz 删除；需确认保留范围。
4. **服务列表默认排序**：SigNoz 服务列表默认按名称还是 P99/调用量取决于前端配置；本设计建议 `p99 desc` 或 `calls desc`（文档记录优先）；需产品确定默认展示顺序。
5. **709 服务类型自动分类**：当前 `service_types` 落库/启发式并存；目标是否完全以落库类型 + 人工覆盖为准，LLM 视图是否只展示 `type=llm`；需确认与 AI `/llm/apps` 的共享口径。
6. **Doris 运行环境**：验收阶段能否提供 Doris 4.x 实例执行 `doris-dual-run` 级对账；若无，文档/测试需明确以 SQLite + Doris SQL 单测/生成检查为限，不能宣称双跑通过。

### 9.3 设计假设

- 追踪数据由现有 ingest/OTLP 管道写入 `spans/traces`（SQLite/Doris），APM 不新增采集协议；只扩展存储字段/rollup 与服务查询。
- 全局时间窗、命名空间强制单选、RBAC 角色（admin/platform/ops/dev/anonymous、service token 只读）沿用现有平台约定；APM 新增 action 不改变 dashboard/metric/alert 既有权限。
- 前端沿用 React Router hash 路由、现有 UI/样式体系与 ECharts；不引入新运行时依赖完成本次重构。
- 本设计不承诺 SigNoz 的全部企业/云功能（AI Assistant、云成本、RBAC 细粒度 Zanzibar、公开分享等）；只对齐 APM 核心可观测语义与页面。

## 10. 附录 A：旧 APM 实现清理清单（实施阶段逐项删除/替换）

> 用户已确认不考虑历史兼容；以下是当前仓库中需要在实施阶段处理的 APM 旧引用清单。具体删除/替换以实施阶段 `rg` 核对为准，不在本次文档 Goal 修改代码。

### 10.1 前端路由/页面/组件

- 路由：`src/main.tsx` 中 `/apps`、`/apps/:name`（APM 部分）、`/traces`、`/trace/:id`（APM 部分）、`/traces/funnel`、`/topology`、`/problems`、`/problems/:id`、`/problems/compare`；迁移到 `/apm/*` 后删除旧 Route。
- 页面/组件：`src/pages/{apps,service,traces,trace,traces-funnel,topology,problems,problem,compare}.tsx` 需要按新路由重命名/拆分；`src/components/{services,funnel,topology,errors,traces}` 按新 API 契约改造；旧 `src/pages/compare.tsx`（问题对比）按 §9 待决决定删除或迁出 APM。
- 数据层：`src/data/agentApi.ts` 中旧 APM endpoint 函数（services/servicemap/traces/trace/funnel/problems/analyze/hotspots/rootcause 等）替换为新 `apmApi.ts`；保留 AI/其他产品仍引用的函数。
- 导航/命令/链接：`src/shell.tsx` APM 菜单与 G_JUMP/命令面板；全仓 `nav('/apps|/traces|/trace/|/traces/funnel|/topology|/problems')` 全部改为 `/apm/*` 或 AI `/llm/*`（按意图区分）；`src/components/Copilot.tsx`、`src/components/EntityChip.tsx`、`src/components/services/*`、`src/components/errors/*`、`src/pages/events.tsx`、`src/pages/alert.tsx`、`src/components/traces/*` 逐一核对。
- 测试脚本：`scripts/test/ui-apm*.mjs`、`ui-nav*.mjs`、`ui-flows*.mjs`、`ui-entity.mjs`、`ui-service-types.mjs`、`ui-plan*.mjs`、`ui-metrics-dashboard-studio.mjs` 中旧 APM URL/接口断言全部更新/分离；新增 §8.3 套件。

### 10.2 后端 API/Store/Control/OpenAPI

- `server/internal/api/api.go` 旧 APM routes：`/api/v1/traces`、`/traces/{id}`、`/spans`、`/series`、`/breakdown`（若其他产品仍用则保留并标注非 APM 内部调用）、`/traces/funnel`、`/analytics`、`/topology`、`/servicemap`、`/exceptions`（旧轻量）、`/problems*`、`/services`、`/services/{name}/metrics|calls`；按新 `/api/v1/apm/*` + `/api/v1/query` 替换；删除仅 APM 使用的旧 handler（`handlers.go`、`llm_services.go`、`services_api.go`、`servicemap.go`、`funnel_api.go`、`problem_detail.go`、`exceptions.go` 中旧逻辑按新实现拆/替）。
- Store/Store 实现：新增 funnel/dependency/exception 方法；更新 `server/internal/store/sqlite/schema.go`、`doris/schema/001_core.sql` 及对应读写文件；清理旧 APM 专用方法若无其他调用方；确保无 `errNotImplemented` 假实现。
- 权限/审计：`server/internal/api/permissions.go` 扩展 APM actions；接入/审计 handlers；`server/internal/control` 相关表若存放服务类型/异常扩展需确认权限。
- OpenAPI：`api/openapi.yaml` 删除旧 APM paths/schemas、新增 §5.3；同步 `server/web/ui/openapi.yaml`；更新 `scripts/test/api-contract.py`/`api-ui-consumer.py` 期望（实施阶段，不在文档 Goal 修改）。
- 后端测试：重写 `funnel_api_test.go` 为 v2；新增 §8.1；保留/更新 `query_traces_test.go`、`services`/`problems` 相关测试为统一 filter/字段 registry/新 handler 测试。

## 11. 附录 B：源码证据索引（SigNoz 0.157.2 → obs 设计条目）

| SigNoz 源码 | 设计条目 |
|---|---|
| `frontend/src/constants/routes.ts:6-15,28-29,54-55` | §0, §4.1 路由 |
| `frontend/src/container/SideNav/menuItems.tsx:101-193` | §0/§2.2/§4.1 信息架构 |
| `frontend/src/pages/TracesModulePage/constants.tsx:11-35` | §0/§2.2/§4.1 Funnels Tab |
| `frontend/src/pages/TracesExplorer/index.tsx:66-337`、`constants.ts:1-35`、`QuerySection/index.tsx:7-25` | §6.2 Explorer |
| `frontend/src/pages/TraceDetailsV3/index.tsx:11-53`、`TraceDetailsHeader.tsx:57-190`、`pkg/apiserver/signozapiserver/tracedetail.go:14-231` | §6.2 Detail |
| `frontend/src/pages/TracesFunnels/index.tsx:69-119`、`TracesFunnelDetails.tsx:13-54`、`types/api/traceFunnels/index.ts:10-41`、`TracesFunnelDetails/constants.ts:4-59` | §6.3 Funnels 前端 |
| `pkg/modules/tracefunnel/tracefunnel.go:12-39`、`handler.go:24-235`、`tracefunneltypes/tracefunnel.go:16-71`、`http_handler.go:2351-2384` | §6.3 Funnels 后端 |
| `pkg/modules/tracefunnel/clickhouse_queries.go:99-171`、`query.go`、`tracefunneltypes/utils.go:28-137` | §6.3 语义/校验 |
| `pkg/modules/services/implservices/module.go:74-150,152-219,306-412`、`servicetypesv1/servicetypesv1.go:3-55`、`http_handler.go:362-371` | §6.1 Services |
| `frontend/src/pages/MetricsApplication/MetricsApplication.tsx:22-73`、`types.ts:8-18`、`container/ServiceApplication/index.tsx:12-27` | §6.1 详情 UI |
| `frontend/src/store/actions/serviceMap.ts:15-61`、`modules/Servicemap/ServiceMap.tsx:66-119`、`http_handler.go:373,713-732`、`clickhouseReader/options.go:27` | §6.4 Service Map |
| `frontend/src/pages/AllErrors/index.tsx:25-100`、`container/AllError/index.tsx:69-185`、`pages/ErrorDetails/index.tsx:20-111`、`container/ErrorDetails/index.tsx:30-174`、`http_handler.go:389-393,761-840` | §6.5 Exceptions |
| `pkg/apiserver/signozapiserver/querier.go:25-31`、`pkg/telemetryschema/tracestelemetryschema/const.go:510-511`、`pkg/types/spantypes/waterfall_span.go:15-16`、`pkg/types/tracefunneltypes/tracefunnel.go:20-24` | §5 查询/存储 |
| obs `src/shell.tsx:43-50`、`src/main.tsx:68-107`、`server/internal/api/api.go:598-614,643-650,700,787,799-800`、`funnel_api.go`、`servicemap.go`、`store/store.go:54-138,545-702`、`store/sqlite/schema.go`、`store/doris/schema/001_core.sql` | §3/§5/§10 当前审计与目标差异 |

## 12. 文档变更记录

| 日期 | 变更 |
|---|---|
| 2026-12-23 | 新建本文：基于 SigNoz 0.157.2 解压源码的 APM 全量源码级审计与目标设计（IA/路由、Services、Traces Explorer/Detail、Funnels、Service Map、Exceptions、统一 Query/API/OpenAPI、SQLite+Doris schema、权限/审计、测试/验收、实施阶段、风险/待决、旧实现清理清单）；仅设计文档，未改业务代码 |

## 13. 验证记录与已知限制

### 13.1 2026-12-23 实施验证记录（本轮）

- IA/路由：新增 `/apm/services*`、`/apm/traces*`（探索 + Funnels 两 Tab、详情、漏斗详情）、`/apm/service-map`、`/apm/exceptions*`；侧栏 APM 四项（服务/链路/服务地图/异常）；旧 `/apps`、`/traces`、`/trace/:id`、`/traces/funnel`、`/topology`、`/problems*` 页面与路由已删除；`src/` 旧 APM 路由引用清零。
- API/OpenAPI：`/api/v1/apm/*` 服务、链路详情（summary/spans/span/thread/highlights）、Funnels CRUD/步骤/分析/校验、服务地图查询、Exceptions 列表/计数/详情/事件/neighbors 全部实现；`api/openapi.yaml` 与 `server/web/ui/openapi.yaml` 同步，`openapi-lint.py` 与 `api-contract.py` 通过。
- 统一查询：`POST /api/v1/query` traces/spans 接入共享 filter registry（`server/internal/query/registry.go`），未知字段返回 400；traces rows/series/scalar 与 facets 回归保持通过。
- 存储：SQLite 与 Doris 均实现 `store.APMStore`（funnel CRUD + 乐观版本冲突 409、异常分组/事件/neighbors、服务依赖 rollup 查询）；schema 增加 `trace_funnels`、`service_dependency_1m`、`exception_groups_1m`，并补齐 `spans.is_root/is_entry_point`、`traces.kind_mask` 等列；无 `errNotImplemented` 占位。
- 页面：服务列表服务端筛选/类型/排序/分页 + 详情四 Tab（overview/operations/db/external）；链路探索四视图 + 统一查询条/取消/URL/facets；链路详情视图/线程/span 面板/URL 深链；Funnels 列表/新建/步骤编辑自动保存/结果/409/删除；服务地图图/筛选/URL/降级说明；Exceptions 列表/搜索/详情/属性/堆栈/关联 trace/neighbors/404。
- 权限/审计：新增 `apm:read`、`apm:funnel:write`、`apm:exception:write`、`service_type:write` 动作；服务凭证只读；funnel 创建/更新/步骤/删除及服务类型写操作写审计日志。
- 回归：Go 单测新增 `apm_contract_test.go`、`apm_test.go`、`apm_schema_test.go`、`registry_test.go`；前端新增/更新 `ui-apm-nav`、`ui-apm-services`、`ui-apm-traces`、`ui-apm-trace-detail`、`ui-apm-funnels`、`ui-apm-map`、`ui-apm-exceptions`、`ui-apm-errors`、`ui-nav`、`ui-nav-groups` 等；真实 Chromium 在隔离 SQLite 实例完成逐页验证。
- 已知限制：本环境无 Doris 4.x 运行实例，Doris 侧以 schema/DDL 单测与共享 collector 行为一致性验证为限，未执行 `doris-dual-run.py` 实库对账（与 §9.2 第 6 点一致）。
- 2026-12-24 复审补强：SQLite `InsertSpans`/`rollupMinute` 与 Doris `InsertSpans`/`rollupBucket` 均写入 `service_dependency_1m` 与 `exception_groups_1m`（新增 rollup 注入与排序/tags 测试）；`ServiceMap` 返回 `degraded/note` 并在回退全窗口 span 扫描时标记降级；服务 Overview 改为单端点返回 RED series/deps/cost/Token/warnings 且 UI 不再拼 legacy `/breakdown|/series|/servicemap|/analytics`；Explorer 第四视图改为 Trace 聚合（移除旧 flame 面板），facets 切至 `POST /api/v1/apm/traces/facets`；Trace Detail 首屏改用 `/summary` + `/spans` + `/highlights`，span 选中按需 `/spans/{spanId}`，Span 列表支持服务端分页加载更多；Funnels 使用 `latency_type` 计算步间分位与 `Transitions.AvgDurationMs`，步骤过滤为结构化 key/op/value 行，列表排序/详情重命名描述写 URL/API；Exceptions 支持 sort/order/tags 过滤与详情 timestamp/events/resource attributes；新增 390px 响应式、键盘 Tab、取消查询 UI 断言。
- 最终门禁（2026-12-24）：`go build ./...`、`go test ./server/...`、`npx tsc --noEmit`、`openapi-lint.py`（180 paths / 232 ops）、`api-contract.py`（120/120）、`frontend-selftests.mjs` 8 套、APM Chromium 套件（ui-apm 21/21、ui-apm-nav 22/22、ui-apm-services 10/10、ui-apm-traces 34/34、ui-apm-trace-detail 11/11、ui-apm-funnels 13/13、ui-apm-map 5/5、ui-apm-exceptions 13/13）通过；隔离实例已清理。


- 源 tar 实读：`/home/cyl/signoz-0.157.2.tar.gz` 已解压到仓库外 `/tmp/signoz-0.157.2/signoz-0.157.2`；本文引用的 SigNoz 关键文件的 `:line` / `:line-line` 已按解压源码逐项核对（例如 `frontend/src/constants/routes.ts:6-15,28-29,54-55`、`frontend/src/pages/TracesModulePage/constants.tsx:11-35`、`pkg/modules/tracefunnel/clickhouse_queries.go:99-171`、`pkg/modules/services/implservices/module.go:152-219`、`pkg/apiserver/signozapiserver/tracedetail.go:14-231`）。
- 源码引用校验：扫描本文全部 `frontend/src/...` / `pkg/...` / `src/...` / `server/...` 形式的路径引用，源文件存在、行号不超过文件总行数；不存在“仅凭记忆编造”的 SigNoz 引用。
- 同步检查：`docs/reference/apm-signoz-source-alignment.md` 顶部已加 2026-12-23 基线更新块，指向本文并声明旧正文为 2026-12-20 审计快照；`docs/README.md` 参考索引已加入本文。
- 本 Goal 实施范围：`src/`、`server/`、`api/openapi.yaml`、`server/web/ui/openapi.yaml`、`scripts/test/`、`docs/product/ia.md` 及本设计/对齐文档；临时产物在仓库外，仓库内无 tar/临时解压物/截图/日志文件；`git diff --check` 通过。
- 已知限制：本环境无 Doris 4.x 运行实例，未执行实库 `doris-dual-run.py` 对账；Doris 侧以 schema/DDL 单测和与 SQLite 共享 collector 的行为测试验证。
