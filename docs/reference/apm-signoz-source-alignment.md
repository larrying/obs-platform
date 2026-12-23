# APM 与 SigNoz 源码级对齐基线

> 文档状态：**现状审计 / 对齐规格（只读阶段）**，不是开发任务单，也不代表任何能力已经改造完成。  
> 仓库：`obs-platform`  
> 基线 HEAD：`e90b9a6`  
> 审计日期：`2026-12-20`  
> 本文范围：APM 路由及其依赖的前端组件、后端 API、Store、Rollup、缓存、护栏、查询协议、URL 状态和验收口径。  
> 本轮只写文档：本文新增到 `docs/reference/`，并在 `docs/README.md` 追加索引；不修改任何前端、后端、API、脚本或生成物。


> **2026-12-23 基线更新（重要）**：APM 重构的权威设计文档为 [`docs/reference/apm-refactor-design.md`](./apm-refactor-design.md)。该文档基于用户提供的 `/home/cyl/signoz-0.157.2.tar.gz`（解压到仓库外临时目录）对 SigNoz **0.157.2** 做了直接源码级复核，并确定了全新的 APM IA/路由（`/apm/*`）、服务/链路/漏斗/服务地图/异常目标设计、API/OpenAPI、SQLite+Doris schema、权限与测试计划。
>
> 本文件保留为 2026-12-20 对 `e90b9a6` 工作树与旧版存档源码证据（S1/H1）的审计快照；**与本文冲突或已被新设计替代的旧建议/行号/API/路由，以新设计文档为准**。新设计确认：不考虑历史数据与旧 API/旧路由兼容；漏斗改为 Traces 模块内的 Funnels（列表/详情/持久化）；Exceptions 与平台 Problem 工作流分离设计。

---

## 0. 证据等级、基线与不可宣称事项

### 0.1 基线说明

本文的行号和现状结论基于 **2026-12-20 当前工作树**，不是仅基于 `HEAD e90b9a6` 的干净提交。当前工作树存在既有未提交修改和未跟踪文件；这些修改会影响部分实现和行号，后续开发或复核时必须重新检查。

| 项目 | 基线值 |
| --- | --- |
| 仓库根目录 | `obs-platform` |
| `git rev-parse --short HEAD` | `e90b9a6` |
| 审计日期 | `2026-12-20` |
| 当前工作树状态 | 存在既有未提交改动和未跟踪文件；本文不清理、不回滚、不覆盖这些改动 |
| 全局环境门户 | 多环境门户已删除；全局 UI 作用域仅 `namespace`，`env` 仅作为数据字段与显式查询条件 |
| 文档写入位置 | `docs/reference/apm-signoz-source-alignment.md` |
| 本轮是否开发 | 否；只做现状审计、源码对齐规格、差距与验收设计 |

行号是“当前工作树快照”的定位辅助，不是稳定 API。若后续有人修改对应文件，应先用 `rg -n` 重新定位，再更新结论。

### 0.2 SigNoz 证据边界

> **SigNoz 结论来自仓库内已存档的源码拆解，当前未重新持有 `/tmp/refs` 源码快照，因此不宣称完成了二次源码验证。**（2026-12-23 补充：新的 SigNoz 0.157.2 源码级复核与目标设计见 `docs/reference/apm-refactor-design.md`；本文件正文仍是 2026-12-20 快照。）

当前环境实测 `/tmp/refs` 和 `/tmp/signoz-src` 均不存在。本文所有 SigNoz 结论只能标为“已存档源码拆解证据”或“历史审计证据”，不能标为“本轮重新验证的上游源码事实”。

可用的仓库内 SigNoz 证据如下：

| 证据文件 | 覆盖内容 | 证据等级 | 版本/来源备注 |
| --- | --- | --- | --- |
| `docs/reference/signoz/A-logs-traces.md` | 日志/链路/Apm 服务层/后端调用点/服务地图 | S1 | 存档记录源码 commit `7e9a1f4`；不是本轮重新拉取的快照 |
| `docs/reference/signoz/B-metrics-infra.md` | 指标、基础设施、仪表盘、告警、通用查询 | S1 | 已存档源码拆解 |
| `docs/reference/signoz/C-foundation.md` | v5 `CompositeQuery`、URL 状态、查询构造器、前端底座 | S1 | 已存档源码拆解 |
| `docs/reference/signoz-source-ingestion.md` | Span 写入、表结构、属性建模、写入放大 | S1 | 存档记录 `signoz@v0.154.0` + `signoz-otel-collector@v0.166.0` |
| `docs/reference/signoz-source-lessons.md` | 写入/指标/查询的结论摘要 | S1 | 同上，属于二次整理，不是上游源码本身 |
| `docs/reference/signoz-source-metrics.md` | Trace 聚合、分位、span metrics、分页、缓存 | S1 | 同上；与 `A-logs-traces.md` 的 commit 不一定相同 |
| `docs/archive/review/apm-vs-signoz.md` | 旧版逐页差距审计，含少数早期结论 | H1 | **历史材料**，不作为当前实现依据；其中若干结论已被当前源码推翻，详见 §10 |

**版本警告**：仓库内存档的 SigNoz 证据至少涉及 `7e9a1f4`、`signoz@v0.154.0`、`signoz-otel-collector@v0.166.0` 三组版本/快照，不能假设它们对应同一个不可变版本。任何“源码级对齐”实现都必须先固定目标 SigNoz 版本，再逐项对照。

### 0.3 证据等级定义

| 等级 | 定义 | 使用规则 |
| --- | --- | --- |
| E1 | 本轮直接阅读 `obs-platform` 当前工作树源码，并核对文件路径/行号 | 可作为当前实现事实；行号需随重跑复核 |
| S1 | 仓库内已存档的 SigNoz 源码拆解，带上游 `文件:行号` | 可作为 SigNoz 参考证据，但必须说明“本轮未二次源码验证” |
| H1 | 仓库内历史审计/旧计划/已归档分析 | 只作追溯线索；不能直接当当前事实；与 E1 冲突时以 E1 为准 |
| U1 | 当前源码无法确认，或需真实数据/运行时验证 | 必须写入“待验证”，禁止写成已确认事实 |

### 0.4 稳定陈述规则

1. **当前平台行为以 E1 为准**：源码已实现什么就写什么，不把注释、旧审计、设计意图当成实际行为。
2. **SigNoz 行为以 S1 为准，但必须保留版本和未二次验证声明**；找不到存档证据的，标 `U1`，不凭经验补写。
3. **同名指标不等于同口径**：必须写出粒度（Span / Trace）、分位算法（最近秩 / 直方图 / ClickHouse `quantile`）、时间窗边界、过滤条件、空数据语义。
4. **禁止用“对齐”掩盖口径差异**：若两个系统不可能在数值上一一相等，必须显式写出差异来源与展示文案要求。
5. **本轮不提出“已经完成”的结论**：本文是基线，不是验收签署。

### 0.5 本文明确不宣称的事项

- 不宣称已在本轮重新阅读 `/tmp/refs` 或完成 SigNoz 上游源码二次验证。
- 不宣称 SigNoz 全部使用 span metrics，也不宣称 SigNoz 全部使用 trace 明细；SigNoz 存在由 feature flag 控制的多条数据路径，见 §3.4。
- 不宣称当前平台的 P95/P99 与 SigNoz 数值完全一致；当前平台主要是最近秩精确分位，SigNoz 存档证据记录的是 ClickHouse `quantile()` 近似分位。
- 不宣称当前平台 APM 已经达到 SigNoz 源码级对齐；本文列出的是差距和后续规格。
- 不宣称 `docs/archive/review/apm-vs-signoz.md` 的结论仍然有效；其中部分旧结论已在 §10 纠正。

---

## 1. 执行摘要

### 1.1 一页结论

当前 APM 页面在**信息架构和基础数据链路**上已经具备可用的骨架，但距离“源码级对齐 SigNoz”仍有明显差距，主要不在“有没有页面”，而在：

1. **指标粒度不同**：当前服务列表/服务 KPI 主要按 trace（链路）计请求，SigNoz 存档证据显示其服务层有 Span 查询与 span metrics 双路径，且不同路径的粒度、过滤条件（如 `isRoot=true OR isEntryPoint=true`）不同。
2. **链路探索器语义不同**：当前四视图为 `table/list/timeseries/flame`，列表和表格都是 trace 行；SigNoz 四视图为 `list`（span 行）/`trace`（root span 行）/`timeseries`/`table`，当前没有 root-span 视图和 span 级无限滚动。
3. **链路详情接口形态不同**：当前一次 `GET /api/v1/traces/{id}` 返回 summary + 最多 5000 spans，前端本地构树；SigNoz 存档证据为 summary 与 waterfall 分离、DFS 前序、`level/has_children`、`uncollapsedSpans` 滑窗、MissingSpans 提示、SpanPercentile、span logs/metrics。
4. **统一查询协议不同**：当前 `POST /api/v1/query` 是简化单查询信封；SigNoz 存档证据是 v5 `POST /api/v5/query_range` + `CompositeQuery`（多查询、公式、trace operator、PromQL/ClickHouse SQL 信封等）。
5. **服务调用分析存在实现漂移**：DB 目标后端取 `db.system`，前端多处写 `db.namespace`；`/services/{name}/metrics` 与 `/services/{name}/calls` 前端传 `namespace`，后端当前未应用到 Store Filter；db/cache 识别在链路详情里仍读 `db.namespace`。
6. **异常页面语义不同**：当前 `/problems` 展示规则引擎产出的 `Problem`；SigNoz 存档/历史证据对应的是原始异常聚合列表（`exceptionType + message + service`）。当前后端已有 `/api/v1/exceptions`，但前端没有独立异常页直接消费。
7. **跨存储口径存在差异**：SQLite 与 Doris 的时间窗谓词不同（SQLite 按 `end_ms >= from AND start_ms <= to`，Doris 按 `start_ms >= from AND start_ms < to`），rollup 覆盖、精确分位窗口、facets 维度支持也不同。
8. **页面状态/时间契约不完全一致**：`trace.tsx` 主视图 `view` 不写 URL；`/problems` 与 `/topology` 没有实际渲染的页内时间控件；`/topology` 使用 `?win=`/`?query=` 旧参数；`parseRange` 注释与实现存在漂移。
9. **护栏与超时不一致**：后端 `/api/` 全局 25 秒，链路查询前端 30 秒，漏斗前端 60 秒；不同接口还有 2000 桶、200000 trace/span、5000 span、500 行等硬上限。

### 1.2 当前 APM 页面总览

| 路由 | 当前页面/主要文件 | SigNoz 对应证据（S1/H1） | 对齐等级 | 最大差距 | 优先级 |
| --- | --- | --- | --- | --- | --- |
| `/apps` | `src/pages/apps.tsx` | `A-logs-traces.md` 服务列表；`signoz-source-metrics.md` 服务列表 SQL | 部分对齐 | 服务列表按 trace/root service 聚合；无列筛选、服务端分页、虚拟滚动、`ResourceAttributesFilter`；调用目标/筛选语义存在缺口 | P0/P1 |
| `/apps/:name` | `src/pages/service.tsx` + `src/components/services/*` | `A-logs-traces.md` Overview/DB Call/External/Top Operations | 部分对齐 | DB/External 只有表无时序；Operations 只有静态汇总；namespace 未生效；`db.namespace` 文案错误；KPI 与概览分位口径不一致 | P0/P1 |
| `/traces` | `src/components/traces/ApmTraceExplorer.tsx` 等 | `A-logs-traces.md` Traces Explorer 四视图 | 部分对齐 | 四视图语义不同；缺 root-span 视图、SpanDrawer、保存视图、CompositeQuery、span 列选择 | P0/P1 |
| `/trace/:id` | `src/pages/trace.tsx` + `span/*`、`graph/*` | `A-logs-traces.md` TraceDetailsV3 | 部分对齐 | 单接口全量返回；缺 MissingSpans、SpanPercentile、span logs/metrics、独立 summary/waterfall、滑窗；`view` 不写 URL；根因高亮疑似闭包缺陷 | P0/P1 |
| `/problems` | `src/pages/problems.tsx` | `docs/archive/review/apm-vs-signoz.md` `/exceptions`（H1，未二次验证） | 语义不同 | Problem vs 原始异常聚合；无独立异常页面消费 `/api/v1/exceptions`；过滤覆盖缺口；列表最多 200 且前端过滤 | P0/P1 |
| `/problems/:id` | `src/pages/problem.tsx` | 同上（H1） | 语义不同 | 规则诊断上下文更丰富，但没有 SigNoz 的原始异常详情、next/prev；无直接异常列表入口 | P1 |
| `/problems/compare` | `src/pages/compare.tsx` | 无本轮可确认的 SigNoz 对应页证据 | 平台额外能力 | 非 SigNoz 必备，但需明确标注为平台自有能力，不作为对齐阻断项 | P2 |
| `/topology` | `src/pages/topology.tsx` + `components/topology/*` | `A-logs-traces.md` 服务图 + `POST /dependency_graph` | 部分对齐 | API 形状不同；服务间边为最近 30 分钟采样；无 `ResourceAttributesFilter`；无页内时间控件；节点/边与 `/apps` 口径不同 | P1 |
| `/traces/funnel` | `src/pages/traces-funnel.tsx` + `components/funnel/*` | `docs/archive/review/apm-vs-signoz.md` 漏斗（H1） | 部分对齐 | 无保存/列表/详情；步骤缺 `latency_pointer`/`has_errors`；缺步间转化率和最慢/错误 top N；bootstrap scope 与 timeout 有风险 | P1 |

> `/slo` 位于告警分组（`src/shell.tsx:66`），不属于本文 APM 对齐边界；日志 `/logs`、指标 `/metrics`、基础设施、LLM `/llm/*` 只在 APM 页面提供跳转或作为被依赖能力时提及。

### 1.3 关键差距速览（P0/P1/P2）

| ID | 优先级 | 差距 | 主要位置 | 影响 |
| --- | --- | --- | --- | --- |
| G-01 | P0 | 指标粒度/分位/空值/窗口契约未统一成单一规格 | 服务列表、服务详情、统一查询、拓扑、漏斗 | 同名指标互相矛盾；与 SigNoz 不可直接数值对照 |
| G-02 | P0 | 链路探索器没有 root-span `trace` 视图，`list/table` 都是 trace 行 | `ApmTraceExplorer.tsx`、`TraceTableView.tsx`、`TraceListView.tsx` | 无法源码级对齐 SigNoz Traces Explorer 四视图 |
| G-03 | P0 | 统一查询信封不支持多查询/公式/trace operator；无 `requestType=raw|trace` 等 SigNoz v5 语义 | `server/internal/api/query.go`、`query_traces.go` | 查询协议层与 SigNoz 差距大；后续每加能力都要扩简化信封 |
| G-04 | P0 | 服务调用 DB target 文案与实现相反：前端写 `db.namespace`，后端取 `db.system` | `useServiceApm.ts`、`ServiceCallsPanel.tsx`、`services_api.go` | 用户按错误字段理解 DB 调用；排障误导 |
| G-05 | P0 | `services/{name}/metrics`、`calls` 的 `namespace` 前端已传、后端未应用 | `useServiceApm.ts:60-66`、`services_api.go:259,289` | 切换命名空间后服务详情数字不随之收窄 |
| G-06 | P0 | 服务列表/过滤按 `traces.service`（根 span 归属）而非“包含该服务 span 的链路” | `sqlite.go:150`、`whereTraces`、`/apps`、`/traces` | 跨服务链路中下游服务可能从列表消失；`service:B` 只命中 root=B 的链路，待用跨服务 fixture 验证 |
| G-07 | P0 | SQLite 与 Doris 时间窗谓词不一致 | `sqlite.go:615-630`、`doris/where.go:43-48,141-146` | 同一查询在不同存储上结果不同；进行中 trace/span 漏计或重复计 |
| G-08 | P0 | `/problems` 与 `/api/v1/exceptions` 语义分裂，前端无独立异常页 | `problems.tsx`、`exceptions.go`、`problem_detail.go` | 原文异常无直接入口；Problem 阈值命中率与“开箱即用”不一致 |
| G-09 | P0 | facets 维度不一致：前端漏 `tool`，Doris 跳过 `model/tool` | `ApmTraceExplorer.tsx:55`、`facets.go:262-263`、`doris/read_ops.go:235,265-303` | 相同请求在 SQLite/Doris 返回不同 facet，前端无法解释空 facet |
| G-10 | P0 | 链路详情根因高亮使用了旧闭包 `bottleneck`，首次加载可能不生效 | `src/pages/trace.tsx:392-393` | 疑似根因横幅/高亮可能缺失；需运行时复现确认 |
| G-11 | P0 | `trace.tsx` 的 `displayKind` 只用 `db.namespace` 判断 db/cache | `src/pages/trace.tsx:31-42` | 只上报 `db.system` 的数据库 span 会显示成 internal，与服务调用口径不一致 |
| G-12 | P1 | 服务列表无分页/虚拟滚动/列级过滤/ResourceAttributesFilter | `apps.tsx`、`ServiceTable.tsx` | 大服务集不可用；与 SigNoz 服务列表体验差距明显 |
| G-13 | P1 | 服务详情 DB/External 无时序图，Operations 只有静态表 | `ServiceCallsPanel.tsx`、`ServiceOperationsPanel.tsx` | 无法查看调用目标随时间的 RPS/延迟/错误 |
| G-14 | P1 | 链路探索器缺 SpanDrawer、无限滚动、保存视图、列选择（span 字段）和完整导出入口 | `ApmTraceExplorer.tsx`、`TraceTableView.tsx` | 排障路径与 SigNoz 不一致 |
| G-15 | P1 | 链路详情缺 MissingSpans、SpanPercentile、span logs、span metrics、滑窗分页、独立 summary/waterfall | `trace.tsx`、`handlers.go`、`model/tracecalc.go` | 大 trace 性能与 span 级诊断能力不足 |
| G-16 | P1 | 漏斗缺持久化、`latency_pointer`、`has_errors`、步间转化率、最慢/错误 top N | `traces-funnel.tsx`、`funnel_api.go` | 只能做一次性简单漏斗 |
| G-17 | P1 | 拓扑 API 与 SigNoz `dependency_graph` 不同；服务间边采样；节点/边口径混杂 | `servicemap.go`、`topology.tsx` | 大窗口拓扑不准确；与 SigNoz 接口不兼容 |
| G-18 | P1 | `/problems` 前端全量过滤、无服务端分页、无 next/prev；`Problems` Store 对显式 filter 中的 env/namespace/app 等条件未应用 | `problems.tsx`、`problem_detail.go`、`sqlite.go:1577-1613`、`doris/read_problems.go:112-165` | 显式过滤条件可能静默失效；大规模问题列表不可用 |
| G-19 | P1 | 时间/URL 契约不一致：`trace` 详情 `view` 不写 URL；页内 `TimeRange` 实际不渲染；`parseRange` 注释与实现漂移 | `trace.tsx:270`、`problems.tsx:59`、`topology.tsx:20`、`api.go:875,903-911` | 刷新/分享/跨页联动行为不稳定 |
| G-20 | P1 | 超时/缓存/护栏分散：25s 后端 vs 30s 链路前端 vs 60s 漏斗前端；各接口 TTL 与 cap 无统一说明 | `api.go`、`traceQuery.ts`、`funnelApi.ts`、`services_api.go` | 慢查询表现为前端超时或空结果，用户无法预判 |
| G-21 | P2 | `/problems/compare`、AskAI、评估/评论/拓扑图、漏斗 bootstrap 等平台额外能力 | 多文件 | 保留为差异化能力，但需在界面上与 SigNoz 对齐范围区分 |

---

## 2. 范围、导航与全局契约

### 2.1 APM 路由边界（E1）

`src/shell.tsx:43-50` 定义 APM 导航：

| 路由 | 导航文案 | 页面入口 | 主数据/依赖 | 本文范围 |
| --- | --- | --- | --- | --- |
| `/apps` | 服务 | `src/pages/apps.tsx` | `/breakdown?scope=trace`、`/servicemap`、`/analytics`、`/service-types`、`/traces`（last seen） | 是 |
| `/apps/:name` | 服务详情（无独立侧栏项） | `src/pages/service.tsx` | `/services/{name}/metrics`、`/services/{name}/calls`、`/breakdown`、`/series`、`/analytics`、`/servicemap` | 是 |
| `/traces` | 链路 | `src/pages/traces.tsx` → `ApmTraceExplorer`（APM profile） | `POST /api/v1/query {signal:'traces'}`、`/api/v1/facets`、`/api/v1/traces/{id}`（预览/火焰图） | 是 |
| `/trace/:id` | 链路详情（无独立侧栏项） | `src/pages/trace.tsx` | `/api/v1/traces/{id}`、评估/评论/评分/Playground | 是 |
| `/problems` | 异常 | `src/pages/problems.tsx` | `/api/v1/problems` | 是 |
| `/problems/:id` | 异常详情（无独立侧栏项） | `src/pages/problem.tsx` | `/api/v1/problems/{id}`、问题动作/评论 | 是 |
| `/problems/compare` | 异常对比（无独立侧栏项） | `src/pages/compare.tsx` | `/api/v1/problems/{id}`、`/api/v1/overview` | 是 |
| `/topology` | 服务地图 | `src/pages/topology.tsx` | `/api/v1/servicemap` | 是 |
| `/traces/funnel` | 漏斗 | `src/pages/traces-funnel.tsx` | `/api/v1/traces/funnel`、`/api/v1/breakdown` bootstrap | 是 |

边界外但与本主题有交叉的页面/入口：

- `/slo`：告警分组（`src/shell.tsx:66`），不在本文范围。
- `/logs`、`/llm/apps`、`/llm/traces`、`/metrics`、`/hosts`、`/containers`：不属于 APM 页面，但 APM 页面会跳转过去。
- `/trace/:id?type=llm`：同一个详情页，在壳层按 `type=llm` 归属到“AI 可观测”（`src/shell.tsx:84-94,135-152`），本文只分析与 APM 共享的详情数据和交互。

### 2.2 全局时间窗契约（E1）

#### 2.2.1 前端

- 顶栏是全局时间窗与命名空间作用域的唯一主入口：`src/shell.tsx:517-536`（`TimeRange` + 命名空间选择），环境不再有全局选择器。
- `useGlobalWin`（`src/hooks.ts:15-32`）从 URL `?win=` 读取；没有 URL 时读 `localStorage['obs:win']`；仍没有则用页面 fallback（多数 APM 页面为 `6h`）。
- 修改全局窗会同时更新 state、`localStorage` 和 URL `?win=`（`replace: true`）。
- 页面里的 `useUrlState({win: ...})` 在 URL 无 `?win=` 时也会读取 `localStorage['obs:win']`，并把 `?win` 持久化（`src/hooks.ts:34-80`）。
- `TimeRange` 默认 `editable=false`，**不渲染任何控件**（`src/ui.tsx:215-220`）；页内即使写了 `<TimeRange ... />`，当前也不会显示第二个时间入口。
- `winToRange` 在前端换算相对窗口：`to = ceil(now / 60000) * 60000`，`from = to - winMs`；绝对范围语法为 `from~to`（`src/ui.tsx:69-73,193-213`）。

#### 2.2.2 后端 `parseRange`

`server/internal/api/api.go:871-922`：

| 输入 | 行为 |
| --- | --- |
| `from=1h` / `30m` / `1d` / `1w` | 相对窗口；`to = baseNow`，`from = to - duration` |
| `from` + `to` 为 epoch 毫秒 | 显式窗口；最终会被整分钟对齐：`from` 向下、`to` 向上 |
| RFC3339 时间 | 解析为毫秒后，同样参与整分钟对齐 |
| 只给 `from` 或只给 `to` | 缺省 `to=baseNow` / `from=to-1h` 后按规则处理 |
| `to <= from` | 400 错误 |
| 窗口 > 90 天 | 400 错误（`api.go:917-920`） |

`baseNow` 定义：`time.Now().Truncate(time.Minute).Add(time.Minute)`，即“当前分钟结束的下一分钟”。

**已确认漂移（E1）**：`api.go:875` 的注释写“显式 epoch 不调整”，但实际代码 `api.go:903-911` 对显式 `from/to` 也做向下/向上整分钟对齐。接口文档和验收用例必须按实际行为写，或后续修复注释与实现之一。

#### 2.2.3 步长 `parseStep`

`server/internal/api/query.go:424-447` 支持：

- `60s` / `5m` / `1h`（单位 `s|m|h`）；
- 纯数字按“秒”解释；
- 空字符串返回 `0`，由调用方按 `limit`/`step` 推断 `requestType`；
- 非法格式返回 400。

前端链路时间序列的步长选项为 `1m/5m/15m/1h/6h`（`TraceTimeseriesView.tsx:16`）；`GET /api/v1/series` 的 `step_ms` 另外限制为 `60000..86400000`（`handlers.go:269-277`）。

### 2.3 全局过滤维度：`namespace`

> 多环境门户相关实现（`OBS_ENVS`、`OBS_ENV_NAME`/`OBS_ENV_LABEL`、`/api/v1/envs`、`envMiddleware`、顶栏环境选择器、`currentEnv`/`obs:env`）已在当前工作树移除；本文不再把它们当作平台契约或差距项。
>
> - **全局 UI 作用域**：仅 `namespace`。顶栏的作用域选择器只保留命名空间，`currentNamespace()` 来自 `localStorage['obs:namespace']`。
> - **显式数据字段/查询条件**：`env` 仍是 OTel `deployment.environment` 的落库字段，也是 `s.filter` 与 DSL 的显式过滤字段；它不是全局环境开关，也不触发跨环境实例代理。

- `agentApi` 的请求会自动带 `namespace`（`src/data/agentApi.ts:195-254`；`withScope`/`del`/`get`）。
- `currentNamespace()` 来自 `localStorage`；页面自己传了 `namespace` 时以页面为准，避免重复参数。
- `GET /api/v1/services/{name}/metrics` 与 `calls` 的前端私有客户端也会带 `namespace`（`useServiceApm.ts:60-66`）。
- 但 `services_api.go` 的 `scanServiceTraces` / `collectServiceCalls` 只构造 `store.Filter{Service, FromMs, ToMs, Limit, Offset}`（`services_api.go:259,289`），**没有把 `namespace` 写进 Filter**；这是当前实现缺口（P0）。
- `/api/v1/problems` 的 `handleProblems` 会接收 `s.filter(r)`；其中 `env/namespace/app/agent/team` 属于显式 API/DSL 过滤字段（不是全局顶栏维度），但 Store 实现只消费有限字段，见 §5.5。

### 2.4 全局超时与缓存

| 项 | 当前值 | 位置 | 备注 |
| --- | --- | --- | --- |
| 后端 `/api/` 全局超时 | 25s | `server/internal/api/api.go:235-244,427-444` | `/api/v1/ai/` 单独 180s |
| 链路统一查询前端超时 | 30s | `src/components/traces/traceQuery.ts:187` | 比后端 25s 长；后端先超时 |
| 漏斗前端超时 | 60s | `src/components/funnel/funnelApi.ts:112-127` | 比后端 25s 长很多，实际会先被后端截断 |
| 导出 trace CSV | 20s、最多 1000 行 | `server/internal/api/analytics.go:165-204` | 写审计 |
| 内存响应缓存 | 64 项、单条 256 KiB、总量 48 MiB | `server/internal/api/api.go:77-141` | TTL 由调用方给 |
| `/overview`、`/series`、`/breakdown`、`/traces/distribution` | 5s | `handlers.go:127,284,336,371` | 按请求 URI 缓存 |
| `/servicemap` | 20s | `servicemap.go:61` | 20 秒缓存 |
| `problemContext` | 8s | `problem_detail.go:55-68` | 降级构建不缓存 |
| `rootcause` | 20s | 见 `rootcause.go`/`handlers.go` | 与 problem 分开 |

### 2.5 URL 状态总表（E1）

| 页面 | 主要 URL 参数 | 是否写 URL | 默认/非法回落 | 备注 |
| --- | --- | --- | --- | --- |
| `/apps` | `win,type,q,sort,dir,activeId` | `useUrlState` | `type=all,q='',sort=count,dir=desc` | `activeId` 无消费者，残留 |
| `/apps/:name` | `tab,type,win` | `useHashTab` / `useGlobalWin` | tab 未知 → overview；旧 `tab=logs|traces|llm` 跳到对应页 | `type` 只影响归属/LLM 深链 |
| `/traces` | `panel,scope,filter,query,from,to,cols,sort,dir,group,step,trace,facets,agg,having,live,page,size,win` | `useUrlState` + `useGlobalWin` | `panel` 缺省 `table`；非法 `panel` 回落 `list`（不一致，见 §10） | 第 2 页起固定 pinned 时间窗 |
| `/trace/:id` | `span,focus,type,spanTab` | `useSearchParams` | 未指定时自动选；`spanTab` 默认 APM=`overview`、LLM=`io` | **主视图 `view` 是本地 state，不写 URL** |
| `/problems` | `win,q,sev,cat,all` | `useUrlState` | `win=6h`，默认隐藏 closed/ignored | `<TimeRange>` 调用存在但不渲染 |
| `/problems/:id` | 无（id 在 path） | 无 | — | 操作/评论状态本地 |
| `/problems/compare` | `ids` | `useSearchParams` | 无 ids 时窗口对比；1 个 id 时选第二个 | 额外能力 |
| `/topology` | `win,namespace`（namespace 来自壳层/URL） | `useUrlState` | `win=6h`；无页内 TimeRange；选中态本地 | 空态按钮可切 24h |
| `/traces/funnel` | `win`（全局） | `useGlobalWin` | 默认 6h | **steps 草稿/提交不写 URL** |

---

## 3. 架构与数据流

### 3.1 当前平台数据流（E1）

```text
OTLP HTTP / Proto / Native ingest / Selftest
  → server/internal/ingest（解析、spans、traces 行、sessions、attributes）
  → Store（SQLite 参考实现 / Doris 生产实现）
      ├─ spans（明细，唯一键 trace_id+span_id / 租户+start_ms）
      ├─ traces（链路汇总，root service、duration、errors、tokens、cost、models/tools）
      ├─ *_1m rollup（trace_1m / metrics_1m / tool_1m / error_1m / edge_1m）
      └─ 其他：problems、eval_scores、sessions、metrics_1m ...
  → server/internal/api
      ├─ 发现/服务页：/overview、/series、/breakdown、/services/{name}/metrics、/calls
      ├─ 探索器：POST /api/v1/query {signal:'traces'}、/facets、/traces/funnel
      ├─ 链路详情：GET /api/v1/traces/{id}
      ├─ 异常：/problems、/problems/{id}、/exceptions
      └─ 拓扑：/servicemap、/topology
  → React 页面（src/pages + src/components）
      ├─ 所有页面共享顶栏时间窗/命名空间
      └─ 页面通过 URL 或本地 state 维持筛选/选中态
```

### 3.2 Span 与 Trace 的语义边界（最关键的口径前提）

| 对象 | 当前定义 | 当前使用位置 | 不能混淆的点 |
| --- | --- | --- | --- |
| Span | 一次 OTel Span；有 `span_id`、`parent_id`、`service`、`span_kind`、`status`、`duration_ms`、`attrs` | 服务调用（external/db）、端点操作、span details、funnel 步骤、拓扑采样 | span 级错误率不等于链路错误率；子 span 会把请求数放大 |
| Trace（链路） | 一组 span 的汇总；`traces` 表有 `trace_id`、root `service`、`start_ms/end_ms/duration_ms`、`span_count`、`error_count`、tokens/cost、`models/tools` | `/apps` 列表、服务 KPI、`/traces` 探索器 rows、服务概览 RED | 当前不少“请求数/RPS/错误率/P95”是链路级，不是 span 级 |
| 服务归属 | 当前 `traces.service` 在写入时按 `is_root` 更新（SQLite `sqlite.go:150`；Doris `insert.go:262` 等） | `TracesBreakdown`、`/services/{name}/metrics`、`/traces` 的 `service` 过滤 | 跨服务链路中，下游服务是否是某条 trace 的 root 取决于链路起点；可能造成“下游服务不在 `/apps`”或 `service:B` 查不到包含 B 子 span 的链路（U1/P0 验收项） |

**必须做的验收实验（后移开发阶段执行）**：构造一条 `service:A` root → `service:B` child 的 trace：

1. `/apps` 是否同时出现 A、B？
2. `/apps/B` 的 KPI 是否有请求？
3. `/traces?filter=service:B` 是否命中这条 trace？
4. `/spans?service=B` 是否命中 B 的 span？
5. `/traces/funnel` 的 `service:B` 步骤是否命中？

当前源码推导的预期是：`/spans` 与漏斗的 Span 过滤可以命中 B；`/apps`、`/apps/B` 的 trace 汇总和 `/traces` 的 `service` 过滤更可能只覆盖 root service=B 的链路。这个差异必须在开发前确认是设计选择还是缺陷。

### 3.3 当前页面数据源总表

| 页面能力 | 当前 API | 粒度 | 主要 Store 方法 |
| --- | --- | --- | --- |
| 服务列表请求/错误/P95/成本 | `GET /api/v1/breakdown?scope=trace&field=service` | Trace | `TracesBreakdown` |
| 服务列表 LLM 调用/模型 | `GET /api/v1/analytics?group_by=service,model` | Span（`model` 分组有 kind 条件） | `Analytics` |
| 服务列表依赖数 | `GET /api/v1/servicemap` | 混合：服务间采样 + tool/model 全窗聚合 | `Breakdown` / `Edges` / `ListTraces` |
| 服务列表最后出现 | `GET /api/v1/traces?service=<name>&limit=1` | Trace | `ListTraces` |
| 服务详情 KPI | `GET /api/v1/services/{name}/metrics` | Trace | `ListTraces` 分页扫 |
| 服务详情概览 RED | `GET /api/v1/breakdown?scope=trace` + `/series?scope=trace` | Trace | `TracesBreakdown` / `SeriesTraces` |
| 服务详情 external/db | `GET /api/v1/services/{name}/calls` | Span | `ListSpans` 分页扫 |
| 服务详情操作 | `GET /api/v1/analytics?group_by=name&query=service:<name>` | Span | `Analytics` |
| 链路探索器 | `POST /api/v1/query {signal:'traces', requestType: rows|series|scalar}` | Trace | `ListTraces` / `SeriesTraces`/扫描 |
| 链路聚合表 | 同上 `series` + `having` | Trace | 扫描 |
| 链路 facets | `POST /api/v1/facets {signal:'traces'}` / `GET /api/v1/facets?scope=trace` | Trace | `TracesFacetsFields` |
| 链路详情 | `GET /api/v1/traces/{id}` | Trace summary + Span 明细 | `GetTrace` |
| 异常列表/详情 | `GET /api/v1/problems`、`/problems/{id}` | Problem（规则产物） | `Problems` |
| 原始异常聚类接口 | `GET /api/v1/exceptions` | Span 错误聚类 | `TopErrors` + `SpansByTraceIDs` |
| 拓扑 | `GET /api/v1/servicemap` | 节点 Span 聚合 + 服务间采样 | `Breakdown` / `Edges` / `ListTraces` |
| 漏斗 | `GET /api/v1/traces/funnel` | Trace + Span 过滤集合 | `ListTraces` / `ListSpans` |

### 3.4 SigNoz 参考架构（S1，未二次源码验证）

仓库已存档拆解给出的关键结论：

1. **写入与表结构**：SigNoz 使用自有 collector（不是原版 collector）将 OTLP 写入 ClickHouse 主索引 `signoz_index_v3`，并并行写 error / tag_attributes / span_attributes_keys / resource 表；主表为 MergeTree，存在重复写入风险（`docs/reference/signoz-source-lessons.md:28-75`、`docs/reference/signoz-source-ingestion.md`）。
2. **服务层存在双路径**：`docs/reference/signoz/A-logs-traces.md:475-501` 记录 `FeatureKeys.USE_SPAN_METRICS` 控制服务页走 `ServiceMetrics`（span metrics 指标路径）还是 `ServiceTraces`（span 表路径）；不能把 SigNoz 简化为只有一种实现。
3. **服务列表/概览的直接 span 查询**：`docs/reference/signoz-source-metrics.md:16-17,113-118` 记录平台侧有直接扫 span 表的路径，聚合 `count()`、`countIf(status_code=2)`、`p99(duration_nano)`、`avg(duration_nano)`，并按 `isRoot = true OR isEntryPoint = true` 过滤。
4. **span metrics 是 collector processor**：`docs/reference/signoz-source-metrics.md` 记录 `signozspanmetrics` 在写库前生成 histogram/counter 指标，再由 metrics pipeline 写 `samples_v4`；这与直接扫 span 表是不同路径。
5. **feature flag 与默认值**：`docs/reference/signoz-source-metrics.md:380-385` 记录 `use_span_metrics` 是 flagger 开关、文件记录默认 `true`，并说明不同前端分支会按开关选择轨迹/指标路径。**因此任何“SigNoz 用 span metrics / trace 明细”的单一表述都是不稳定的。**
6. **分位近似**：`docs/reference/signoz-source-metrics.md:158-195` 记录 trace 查询的 p95/p99 使用 ClickHouse `quantile(0.95)` / `quantile(0.99)` 近似分位，不是 `quantileExact`；当前平台使用最近秩精确分位，因此不能宣称数值完全一致。
7. **统一查询协议**：`docs/reference/signoz/A-logs-traces.md:559-604` 与 `docs/reference/signoz/C-foundation.md:424-456` 记录 `POST /api/v5/query_range` 与 v5 `CompositeQuery`，包含 `builder_query`、`builder_formula`、`builder_trace_operator`、`promql`、`clickhouse_sql` 等查询信封；这是当前平台简化信封的协议层差距。
8. **Trace 详情契约**：`A-logs-traces.md:377-422` 记录 `TraceDetailsV3` 使用 summary + waterfall 独立接口，瀑布返回 `level/has_children`、DFS 前序、`hasMissingSpans`，大 trace 用 `uncollapsedSpans` + IntersectionObserver 滑窗；span 面板为 Overview / Events / Logs / Metrics。
9. **Trace 探索器**：`A-logs-traces.md:336-372` 记录四视图 `list`（span 行）/`trace`（root span 行）/`timeseries`/`table`，列表无限滚动、SpanDrawer、`selectColumns=[]` 取全字段后前端选列。
10. **服务地图**：`A-logs-traces.md:461-471` 记录 `POST /dependency_graph {start,end,tags}` → `parent/child/callCount/callRate/errorRate/p99` 力导向图。

### 3.5 数值对齐不能假设的六个原因

1. **粒度**：当前 `/apps` 和 `/apps/:name` 的“请求”是 trace；SigNoz direct span 路径是 span，span metrics 路径是 processor 聚合。
2. **过滤集合**：SigNoz direct span 路径包含 `isRoot=true OR isEntryPoint=true`；当前平台按 `traces.service` 或服务 span 过滤，未必等价。
3. **分位算法**：当前主要是最近秩精确值（短窗口），SigNoz 存档证据是 ClickHouse `quantile()` 近似值（长窗口时还有直方图插值）。
4. **时间边界**：当前 SQLite 与 Doris 的窗口谓词不同；SigNoz 的时间分片/边界规则另有一套。
5. **rollup 可用性**：当前有 rollup / 原始明细双路径、6h/24h/31d 窗口上限；不同窗口会回退或降级，分位口径随窗口变化。
6. **feature flag / 版本**：SigNoz 的 `USE_SPAN_METRICS` 和版本差异会直接改变服务层数据来源。

---

## 4. 指标口径矩阵

### 4.1 核心指标定义（E1）

下表中的“请求”默认指 **trace 链路级请求**，除非明确标注 Span 级。

| 指标 | 当前公式/口径 | 主要 API/位置 | 粒度 | 空数据行为 | SigNoz 参考（S1） | 对齐判断 |
| --- | --- | --- | --- | --- | --- | --- |
| 链路数 / 请求数 | 命中 trace 条数；`COUNT(*)` 或 `TracesBreakdown` 的 count | `/overview`、`/breakdown?scope=trace`、`/traces` rows `total`、`/services/{name}/metrics.total` | Trace | 0，不是 null | 服务列表 `numCalls` 来自 span 聚合；另有 span metrics `rate/count` | 不能直接数值对照；需先决定粒度 |
| Span 数 | 命中 span 条数；`ListSpans`/`Overview.Spans` | `/overview`、`/spans`、服务 calls 扫描上限 | Span | 0 | span 表/span metrics 计数 | 只在明确 span 口径时可比 |
| RPS | `trace 请求数 ÷ 窗口秒数`（`serviceMetrics`）/ `Span.RPS` 视接口而定；服务概览 `throughputPerSec` 用 `/series` count 之和 ÷ 窗口秒数 | `/services/{name}/metrics.rps`、概览 `吞吐` | Trace（当前服务页） | `total=0` 时接口给 0，前端显示 `—` | `rate(signoz_latency.count)` / `rate(signoz_calls_total)` 或 `callRate`；分母是窗口秒数 | 公式形态相近，粒度和来源不同，不能保证相等 |
| 错误数 | 链路级：`error_count > 0` 的 trace 数；Span 级：`status='error'` 的 span 数 | `TracesBreakdown.errors`、`Overview.Errors`、`serviceMetrics.errors`、`calls` | Trace 或 Span | 0 | `countIf(status_code=2)` / `signoz_calls_total` 错误子集 | 必须区分 trace 错误链路与 span 错误数 |
| 错误率 | 当前服务页：`错误链路数 ÷ 请求链路数 × 100`；`/traces` series `error_rate` 同样按 trace；`calls` 是 `错误 span ÷ 调用 span` | 服务 KPI、概览、`/traces` series、service calls | Trace / Span 各自定义 | 分母 0 → 0（展示层再处理 `—`） | `B*100/C`，B/C 为相应指标/查询 | 同名不同粒度；必须展示口径标签 |
| P50/P90/P95/P99 | 短窗口：最近秩，返回真实存在的样本值（`traceNearestRank` / `ROW_NUMBER`）；长窗口：16 桶直方图线性插值 `pctFromHist`；服务概览另用“逐桶 Pxx 按桶请求数加权平均” | 见 §4.2 | Trace 或 Span，取决于接口 | 无样本 → 0；前端按 total 显示 `—` | trace 查询 `quantile(p)` 近似；span metrics histogram 分位 | **不可直接宣称相等**；必须标注精确/近似与算法 |
| Apdex | `satisfied = duration <= T`，`tolerating = T < duration <= 4T`，`apdex = (satisfied + tolerating/2) / total`；默认 `T=500ms`，接口参数 `apdex_t_ms` 可覆盖 | `/services/{name}/metrics` | Trace | 无请求 → 0，不是 1，前端显示 `—` | SigNoz 默认 T=500ms，Overview 使用 `((B+C)/2)/A`（S1） | 公式语义一致；当前缺设置页/全局配置，仅页内固定 T |
| Tokens / 成本 | `input_tokens + output_tokens`，`cost_usd` 来自 span/trace 汇总；模型价目表估算 | `/overview`、`/breakdown`、`/traces`、服务列表/详情 | 汇总量 | 0 | 各路径有不同指标 | 数据来源/归因需分开说明 |
| LLM 调用次数 | `/analytics?group_by=service,model` 中带 `model` 且非 `(unknown)/(none)` 的 span 计数 | `/apps`、服务概览 | Span（模型调用 span） | 0 → 显示 `—` | SigNoz APM 不以此为主表核心列（平台额外能力） | 平台额外能力，不作为 SigNoz 对齐阻断项 |
| 依赖数 | `/servicemap` edges 中与 `service:<name>` 相连的边数（按 peer 去重） | `/apps` 依赖数列 | 混合 | 无边 → `—` | SigNoz 服务列表不提供等价列 | 平台额外能力 |
| 最后出现 | `GET /traces?service=<name>&limit=1`，取最新 `start_ms` | `/apps` 最后出现列 | Trace | 无 → 空 | 平台额外能力 | 受 `traces.service` root 归属影响（见 §3.2） |
| External 调用 | 服务名 = name 的 span 中，target 取 `peer.service → rpc.service → net.peer.name` 的第一个非空值；有 `span_kind` 时必须为 `client`；缺失时按属性回退 | `/services/{name}/calls?kind=external` | Span | 不存在/无匹配 → 200 + 空 rows | SigNoz External Calls 使用 external metrics / 服务调用指标 | 语义可参考，但 target/指标来源不同；当前无时间序列 |
| DB 调用 | 服务名 = name 的 span 中，带任一 `db.*` 证据；`db.system` 为 target，缺失归 `unknown`；`span_kind` 非空且非 client 时排除 | `/services/{name}/calls?kind=db` | Span | 不存在/无匹配 → 200 + 空 rows | SigNoz DB Call 使用 `spans`/DB latency 指标 | **前端文案写 `db.namespace`，后端实际 `db.system`；必须修正** |
| 漏斗计数 | `count[i] = 同一 trace 已满足步骤 1..i 的链路数`；`count` 单调不增；`total=count[0]`；`conversion[i]=count[i]/count[0]`，保留 3 位 | `/api/v1/traces/funnel` | Trace（步骤过滤基于 Span） | 无 trace → 全 0，conversion=0 | SigNoz funnel 使用步骤模型，含 `latency_pointer`/`has_errors`（H1，未二次验证） | 步骤语义有差距；无持久化 |
| 拓扑节点 | service/tool/model 的 `Breakdown` 行累加：`requests/errors/cost/p95` | `/api/v1/servicemap` | Span（`Breakdown`） | 空节点排除 | SigNoz 节点从 `dependency_graph` 聚合 | 与 `/apps` trace 口径不能混用 |
| 拓扑边 | service→tool/model 来自 `Edges` 预聚合；service→service 来自最近 30 分钟采样 trace 的 parent/child 跨服务对，最多 300 trace、60 对 | `servicemap.go` | 混合 | 无边 → 空 | SigNoz `dependency_graph` 返回 `callCount/callRate/errorRate/p99` | API 形状和采样策略均不同 |
| Problem 行数 | `GET /api/v1/problems` 返回规则引擎 `problems`，最多 200 条 | `/problems` | Problem | 无 → `[]` | SigNoz `/exceptions` 是原始异常事件聚合（H1） | 语义不同；需拆分“原始异常”和“规则问题” |

### 4.2 分位算法与精度矩阵（E1）

当前平台不是统一一种分位算法；以下按路径列出：

| 路径 | 算法 | 精确窗口/限制 | 超过窗口/限制时 | 证据 |
| --- | --- | --- | --- | --- |
| `GET /services/{name}/metrics` | 最近秩（`traceNearestRank`，无插值） | 最多扫 200000 条 trace，超限 400 | 不降级，直接 400 | `services_api.go:35-46,256-281` |
| `GET /services/{name}/calls` | 最近秩（`traceNearestRank`） | 最多扫 200000 个 span，超限 400 | 不降级，直接 400 | `services_api.go:283-338` |
| `POST /api/v1/query {signal:'traces', requestType:'series'|'scalar'}` | 最近秩（`traceNearestRank`） | 最多扫 200000 条 trace；最多 2000 桶 | 超限 400 或按 2000 桶约束 | `query_traces.go:60-70,652-702,799-818` |
| `/breakdown?scope=trace` | `TracesBreakdown`：≤24h 用 `exactP95Traces` 最近秩覆盖；>24h 用 16 桶直方图插值 | 24h；SQLite/ Doris 有各自明细回退上限 | >24h 返回直方图近似值 | `sqlite/rollup.go:1833-1863`、`sqlite/analytics.go:318-326`、`doris/read_breakdown.go:176-222` |
| `/series?scope=trace` | `SeriesTraces`：按桶 `ROW_NUMBER` 最近秩 | 扫描窗口受 `clampRaw(f, 6h)` 限制 | 超过 6h 会被截到最近 6h 明细；rollup 可用时另走聚合 | `sqlite/rollup.go:1869-1910`、`handlers.go:290-305` |
| `/overview` | ≤24h 用 traces 明细最近秩覆盖 p50/p95/p99；>24h 用 16 桶直方图 | 24h | >24h 近似 | `sqlite/rollup.go:705-723`、`doris/read_agg.go:74-95` |
| `/breakdown`（Span 口径） | rollup/16 桶直方图；≤24h 用 span 明细 `exactP95` 覆盖 | 24h | >24h 近似 | `sqlite/rollup.go:726-760` |
| `/series`（Span 口径） | `seriesRollup` 或 `seriesRaw` 的 16 桶直方图 | 无 rollup 时 raw fallback clamp 6h | 近似/截窗 | `sqlite/rollup.go:683-693` |
| `/api/v1/servicemap` 节点 p95 | 来自 `Breakdown`（Span 口径） | 同上 | 同上 | `servicemap.go:84-99` |

**结论**：同一页面上可能同时出现“整窗最近秩精确值”（如服务 KPI 条）和“逐桶直方图/加权平均”（如概览或长窗口）。任何 UI 文案都必须标出算法和窗口，不能用同一个“P95”标签掩盖差异。

### 4.3 当前已存在的跨页面口径不一致（E1）

1. **服务 KPI 条 vs 服务概览卡片**：
   - `ServiceKpiStrip` 使用 `/services/{name}/metrics` 的整窗最近秩 P50/P90/P99。
   - `ServiceOverviewPanel` 的 P50/P99 使用 `weightedPercentile(red.series, ...)`，即把每个桶的 Pxx 按桶 count 加权平均（`useServiceRed.ts:42-47`）；这不是全局分位，不能保证与 KPI 条相等。
   - 两者应统一算法，或在 UI 上明确区分“整窗 KPI”和“分桶均值”。
2. **`/apps` vs `/topology` 服务请求数**：
   - `/apps` 是 trace 口径 `TracesBreakdown`；
   - `/topology` 节点 KPI 来自 `Breakdown`（Span 口径）`servicemap.go:84-99`；
   - 同一个服务在 `/apps` 与 `/topology` 的 requests 不应被当作同一数值。
3. **服务列表健康阈值 vs 拓扑颜色阈值**：
   - `/apps`：`>=12%` bad、`>=1%` warn（`src/components/services/health.ts:8-10`）。
   - `/topology`：`>10%` bad、`>3%` warn（`src/components/topology/geometry.ts:8-11`）。
   - 两个页面对同一服务可能显示不同颜色。
4. **External/DB target 字段**：
   - 后端 DB target 是 `db.system`（`services_api.go:391-422`）；
   - `useServiceApm.ts:37` 与 `ServiceCallsPanel.tsx:4,27-28,69` 写 `db.namespace`；
   - `trace.tsx:36` 的 `displayKind` 也只读 `db.namespace`。
5. **服务列表与链路页的 `service` 过滤**：
   - 列表/服务 KPI 使用 `traces.service`（root service 归属）；
   - `/spans` 与漏斗使用 span 的 `service`；
   - 跨服务链路场景下，服务列表/服务 KPI 与 span 级查询可能给出不同覆盖范围。
6. **拓扑边 p95**：
   - 服务间边没有独立 p95 存储；
   - `NodeDetailPanel.tsx:22-33` 展示的 peer p95 实际是被调方节点 p95，不是该条边的延迟。

### 4.4 空数据 / 零值 / 错误语义

| 场景 | 当前行为 | 前端展示 | 备注 |
| --- | --- | --- | --- |
| 服务存在但窗口内无 trace | `/services/{name}/metrics` 返回 200 + 全 0 | `ServiceKpiStrip` 按 `total=0` 显示 `—`，不显示“健康” | `services_api.go` 有明确注释与测试意图 |
| 服务名不存在（全历史无 trace） | `/services/{name}/metrics` 返回 404 | 页面显示错误态 | 按全历史判定，不按窗口 |
| 服务不存在但有 calls 查询 | `/services/{name}/calls` 返回 200 + 空 rows | 显示空态，不报 404 | 与 metrics 的口径不同，需文档说明 |
| 扫描超过上限 | 服务 KPI/calls、`/traces` 聚合、漏斗返回 400 并带原因 | 显示错误，不伪装空结果 | 不应把 400 当成“没有数据” |
| rollup 不可用或长窗口 | 部分接口回退明细，部分接口 clamp 窗口；超过硬上限才报错 | 可能看到“部分窗口”的数值 | 前端应显示实际区间/是否降级（当前并非所有页面都显示） |
| `Pxx`/统计无样本 | 接口给 0；前端 KPI 用 `total=0` 判断为 `—` | 不应把 0ms 当成真实延迟 | 需要继续审计所有页面的 0 值显示 |

---

## 5. 逐页源码级对齐

本章逐页记录当前实现、SigNoz 参考实现、平台额外能力、缺失/不一致、目标改造点和验收测试。每个页面都遵循同一套证据规则：

- **当前实现**以 `E1` 为准；
- **SigNoz 参考**以仓库内存档拆解 `S1` 为准；只有历史审计材料的标 `H1`；
- **本轮无法确认**的标 `U1`，不猜测、不写成事实；
- **目标改造点**只描述开发阶段要做什么，不代表已经完成。

### 5.1 `/apps` 服务列表

#### 5.1.1 当前前端入口与组件（E1）

| 项 | 事实 | 位置 |
| --- | --- | --- |
| 页面入口 | `src/pages/apps.tsx` | `src/pages/apps.tsx:1` |
| 表格组件 | `ServiceTable` | `src/components/services/ServiceTable.tsx` |
| 行构造 | `buildServiceRows`、`collectLlmCalls` | `src/components/services/serviceRows.ts` |
| 健康度 | `serviceHealth`、`SERVICE_HEALTH_BAD_PCT=12`、`SERVICE_HEALTH_WARN_PCT=1` | `src/components/services/health.ts:8-25` |
| 最后出现 | `useServiceLastSeen`，并发 6 | `src/components/services/useServiceLastSeen.ts:10,28-42` |
| 数据客户端 | `agentApi.breakdown(win, 'service', { scope: 'trace' })`、`serviceMap`、`serviceTypes`、`analytics`、`traceOf` | `src/pages/apps.tsx:48-73` |

表格列固定为：服务名（含 LLM/标准徽标）、健康环、请求数、错误率、P95、依赖数、最后出现、LLM 调用/成本。数字列使用等宽数字与固定列宽（`ServiceTable.tsx:28-79`）。

#### 5.1.2 当前 URL、状态与交互（E1）

| 状态 | URL 参数 | 默认值 | 行为 |
| --- | --- | --- | --- |
| 时间窗 | 无（读顶栏） | `useGlobalWin('6h')` | 全局时间窗唯一入口；页内没有第二个时间控件 |
| 服务类型 | `type` | `all` | `all` / `llm` / `standard`；非法值回落 `all` |
| 搜索 | `q` | 空字符串 | 前端对服务名做不区分大小写包含匹配 |
| 排序 | `sort` / `dir` | `count` / `desc` | 前端排序；`dir` 非 `asc` 一律按 `desc` |
| 选中服务 | `activeId` | 空字符串 | **当前无消费者**，属残留状态（见 §10） |

其他当前行为：

1. **自动刷新**：`useAutoRefresh(15_000)`（`apps.tsx:46`）；窗口变化、自动刷新和“重试”都会重新取数。
2. **上限**：`ROW_CAP=200`（`apps.tsx:20`）；后端返回超过 200 行时前端截断，并在标题副文案显示“已截断为前 200 个”（`apps.tsx:82-106`）。
3. **自检流量**：过滤 `/^selftest-/`（`apps.tsx:79`）；页面文案明确说明“已隐藏自检流量”。
4. **点击语义**：整行点击直接进入 `/apps/:name?type=llm|standard`；服务名也是链接；点击 LLM 徽标进入 `/llm/apps?service=<name>`（`apps.tsx:93-95`、`:162-165`）。
5. **错误态**：请求失败时保留上一次成功结果，在表格上方插入错误块；重试通过递增 `retry` 真正重发请求（`apps.tsx:45,150-151`）。
6. **依赖数**：来自 `/api/v1/servicemap` 的边，统计与节点相连的上下游数量；没有边时显示 `—`，悬停显示 peers 列表（`serviceRows.ts`、`ServiceTable.tsx:59-64`）。
7. **LLM 判定**：优先使用 `/service-types` 落库的 `service.type=llm`；缺失时用窗口内 `/analytics?group_by=service,model` 是否出现模型调用兜底（`apps.tsx:57-70`）。

#### 5.1.3 当前后端接口与口径（E1）

| 列 | 接口 | 粒度 | 关键口径/限制 |
| --- | --- | --- | --- |
| 请求数 / 错误率 / P95 / 成本 | `GET /api/v1/breakdown?scope=trace&field=service` | Trace | 走 `TracesBreakdown`，limit 200；≤24h 用最近秩精确 P95 覆盖，>24h 用 16 桶直方图插值 |
| LLM 调用/成本 | `GET /api/v1/analytics?group_by=service,model` | Span（模型分组） | 用于判断 LLM 服务与调用次数；与 `/breakdown?scope=trace` 不同粒度 |
| 依赖数 | `GET /api/v1/servicemap` | 混合 | 节点来自 `Breakdown`，服务间边是最近 30 分钟采样（见 §5.8） |
| 最后出现 | `GET /api/v1/traces?service=<name>&limit=1` | Trace | 按 `start_ms` 倒序取 1 条；200 个服务 × 并发 6 次请求 |

**口径 caveat**：

- `/apps` 的“请求数/错误率/P95”是 **trace 级**，服务归属使用 `traces.service`（写入时按 root span 更新，`server/internal/store/sqlite/sqlite.go:150`）。跨服务链路的下游服务如果从未作为 root，可能不在 `/apps` 出现，或请求数偏少（U1/P0 验收项，见 §3.2）。
- “LLM 调用/成本”是 span 级模型调用汇总，不是 trace 级；页面把它们放在同一行时，请求数与 LLM 调用数不要求相等。
- `deps` 来自 `/servicemap`，而 `/servicemap` 的服务间边只采样最近 30 分钟；长窗口下 `deps` 不是整窗全量。
- P95 在 >24h 窗口是直方图估算，`ServiceTable.tsx:53` 的 title 已写“>24h 窗口为直方图估算”，但列表本身没有显示当前是否降级。

#### 5.1.4 SigNoz 对应实现（S1，未二次源码验证）

仓库内存档的 SigNoz 证据：

- `docs/reference/signoz/A-logs-traces.md` 记录服务列表与服务层结构，服务详情/列表对齐 SigNoz Services。
- `docs/reference/signoz-source-metrics.md:16-17,113-118` 记录服务列表/概览存在直接扫描 span 表的路径，聚合 `count()`、`countIf(status_code=2)`、`p99(duration_nano)` 等，并按 `isRoot = true OR isEntryPoint = true` 过滤。
- `docs/reference/signoz-source-metrics.md:380-385` 记录 `use_span_metrics` 是 feature flag，存档记录默认 `true`；服务层存在 span metrics 与 span 明细双路径。
- `docs/reference/signoz/A-logs-traces.md:475-501` 记录服务层由 `FeatureKeys.USE_SPAN_METRICS` 在 `ServiceMetrics` 与 `ServiceTraces` 之间切换。

因此，SigNoz 服务列表的“请求数/错误率/延迟”至少有两种可能数据源，不能简化成“一定扫 span 表”或“一定读 span metrics”。源码级对齐前必须先固定目标 SigNoz 版本与 flag 状态。

#### 5.1.5 平台额外能力（E1）

- LLM 应用徽标、LLM 调用/成本列、标准/LLM 类型筛选；
- 自检流量隐藏；
- 健康环与行色条同源；
- 最后出现列（SigNoz 服务列表没有同等字段的直接证据，U1）；
- 错误态保留旧结果与真正重试。

这些能力可作为平台差异化保留，但必须在界面/文档中与 SigNoz 对齐范围区分，不应成为口径不一致的来源。

#### 5.1.6 缺失与不一致（E1）

| 缺口 | 当前事实 | 影响 | 优先级 |
| --- | --- | --- | --- |
| 无列级筛选 | 只有服务名搜索与类型切换 | 不能按错误率/延迟/依赖数筛选 | P1 |
| 无服务端分页 | 只取前 200 行并前端截断 | 大服务集不可见且无法翻页 | P1 |
| 无虚拟滚动 | 常规表格渲染 | 行数多时性能与滚动体验差 | P2 |
| 无列宽拖拽 | 列宽固定 | 长服务名/自定义列宽不可调 | P2 |
| 无 `ResourceAttributesFilter` | 只有全局 namespace | 无法按资源属性筛选服务 | P1 |
| 无保存视图 | 无 saved view | 重复筛选条件不可复用 | P2 |
| 依赖数口径混合 | 来自 servicemap 采样 | 长窗口下与“全窗口依赖”不等价 | P1 |
| `activeId` 残留 | URL 可写但无消费者 | 产生无效 URL 状态 | P2 |
| `ServiceTable` 注释漂移 | 注释称行点击=右侧抽屉，实际整行跳详情 | 误导后续维护者 | P2 |
| 健康阈值与拓扑不同 | 12%/1% vs 10%/3% | 同一服务颜色矛盾 | P0/P1 |

#### 5.1.7 目标改造点（不开发，仅规格）

1. **统一服务归属口径**：明确 `/apps` 是“root trace 归属”还是“包含该服务 span 的 trace”；若要与 SigNoz 的 service span 统计对齐，需要引入独立的服务 Span 聚合，或在界面明确标注“入口服务统计”。
2. **服务端分页/游标**：`/breakdown?scope=trace` 或新接口支持 limit/offset/cursor + server-side sort/filter；前端取消本地 200 行截断。
3. **列级筛选与资源属性过滤**：支持按错误率、P95、请求数范围筛选；接入 `ResourceAttributesFilter`（env/namespace/service.type 等）。
4. **统一健康阈值**：抽一份跨页面共享常量，至少让 `/apps` 与 `/topology` 使用同一阈值，或明确说明两页阈值不同且有原因。
5. **显示口径角标**：P95 旁显示“精确/直方图估算/当前实际窗口”，避免用户误读 >24h 数值。
6. **清理残留状态与注释**：移除 `activeId`，修正 `ServiceTable.tsx:15` 注释。
7. **依赖数口径**：要么使用全窗口预聚合边（不只 30 分钟采样），要么在列头/悬停中明确写“最近 30 分钟采样依赖数”。

#### 5.1.8 验收与回归测试建议

1. **跨服务 fixture**：构造 `service:A` root → `service:B` child 的 trace，验证 `/apps` 是否出现 B；把结果写进测试断言（当前行为预期见 §3.2）。
2. **截断测试**：mock 返回 201 个服务，断言页面显示截断提示，且不会静默丢掉第 201 个之外的提示。
3. **自检过滤**：构造 `selftest-1` 服务，断言不出现在列表、数量统计也不包含它。
4. **类型兜底**：`/service-types` 返回空、`/analytics` 有模型 span 时，服务仍标为 LLM。
5. **错误重试**：首次 `/breakdown` 失败、第二次成功，断言点击重试后表格恢复且错误块消失。
6. **最后出现**：mock `/traces?service=...&limit=1` 部分失败，断言失败行显示空而不是 0 或假时间。
7. **窗口变化**：切换全局时间窗，断言 breakdown/servicemap/analytics/lastSeen 均按新窗口刷新，且排序状态保留。
8. **URL 状态**：`type` 非法值回落 `all`；`dir` 非法值回落 `desc`；刷新后搜索/排序保持。

### 5.2 `/apps/:name` 服务详情

#### 5.2.1 当前前端入口、Tab 与交互（E1）

入口：`src/pages/service.tsx`；子面板：`src/components/services/ServiceOverviewPanel.tsx`、`ServiceMetricsPanel.tsx`、`ServiceCallsPanel.tsx`、`ServiceOperationsPanel.tsx`、`ServiceKpiStrip.tsx`、`useServiceApm.ts`、`useServiceRed.ts`。

- Tab：`overview | metrics | external | db | operations`（`service.tsx:20-26`）。
- `?tab=` 是 Tab 唯一真源（`useHashTab('overview')`）；未知 `tab` 回落 `overview`。
- 旧深链 `?tab=logs|traces|llm` 自动重定向到 `/logs`、`/traces`、`/llm/apps`（`service.tsx:28-33,42-54`）。
- 头部按钮：链路（`/traces?panel=table&filter=service:<name>`）、日志（`/logs?filter=service='<name>'`）、LLM 应用（`/llm/apps?service=<name>`）、返回列表（`service.tsx:65-70`）。
- 时间窗读顶栏 `useGlobalWin('6h')`；`type=llm|standard` 只影响归属/徽标和 LLM 深链（`service.tsx:36`）。

#### 5.2.2 当前面板与数据源（E1）

| 面板/组件 | 内容 | 数据源 | 当前限制 |
| --- | --- | --- | --- |
| `ServiceKpiStrip` | RPS、错误率、P50/P90/P99、Apdex（默认 `T=500ms`） | `GET /api/v1/services/{name}/metrics` | 整窗最近秩；`total=0` 显示 `—` |
| `ServiceOverviewPanel` | 概览 RED 卡、Apdex、基础趋势、跳转 | `GET /api/v1/breakdown?scope=trace` + `GET /api/v1/series?scope=trace` | P50/P99 由逐桶分位按桶 count 加权平均（`useServiceRed.ts:42-47`），不是全局分位 |
| `ServiceMetricsPanel` | 逐桶 P50/P95/P99 曲线 + 逐桶 RED 表 | 同上 | 分位口径随 rollup/raw 回退变化 |
| `ServiceCallsPanel` | External / DB target 汇总表 | `GET /api/v1/services/{name}/calls?kind=external|db` | 只有目标汇总，无目标级时序图 |
| `ServiceOperationsPanel` | 端点/操作静态汇总表 | `GET /api/v1/analytics?group_by=name&query=service:<name>` | 只有静态端点表，无 operation 级时序图 |

`useServiceApm.ts` 说明：

- 默认 Apdex 阈值 `SERVICE_APDEX_T_MS = 500`（`useServiceApm.ts:16`）。
- `getJSON` 会自动附加 `currentNamespace()`（`useServiceApm.ts:60-66`）。
- 注释把 DB target 写成 `db.namespace`（`useServiceApm.ts:37`），与后端实现不一致（见 §10）。
- `ServiceMetrics`/`ServiceCalls` 的响应类型与后端 JSON 一一对应。

#### 5.2.3 后端 `/services/{name}/metrics` 契约（E1）

位置：`server/internal/api/services_api.go:95-152`。

请求：

- `GET /api/v1/services/{name}/metrics`
- 参数：`from`、`to`（支持 `parseRange` 的 epoch ms / RFC3339 / 相对窗口）、`apdex_t_ms`（可选，默认 500，非法值 400）。
- 服务名通过路径参数传入；空名 400。

响应字段：

`{name, window:{from,to}, rps, error_rate_pct, p50_ms, p90_ms, p99_ms, apdex, apdex_t_ms, total}`。

计算口径：

1. **服务存在性按全历史判定**：服务名在全历史没有任何 trace 时返回 `404`；服务存在但窗口内无 trace 时返回 `200` + 全 0。
2. **RPS**：窗口内命中 trace 数 ÷ 窗口秒数。
3. **错误率**：`error_count > 0` 的 trace 数 ÷ 命中 trace 数 × 100（不是按 span 状态计数）。
4. **分位**：`traceNearestRank` 最近秩、不插值；`p50_ms/p90_ms/p99_ms` 为整数毫秒值的浮点表示。
5. **Apdex**：`(satisfied + tolerating/2) / total`，`duration <= T` 为 satisfied，`T < duration <= 4T` 为 tolerating；`total=0` 时返回 0。
6. **扫描上限**：最多扫描 200,000 条 trace；超限返回 400，要求缩小窗口，不静默截断。
7. **namespace**：前端传了，但 `scanServiceTraces` 构造的 `store.Filter` 只含 `Service/FromMs/ToMs/Limit/Offset`（`services_api.go:259`），**当前未应用 namespace**。

#### 5.2.4 后端 `/services/{name}/calls` 契约（E1）

位置：`server/internal/api/services_api.go:154-187,283-423`。

请求：

- `GET /api/v1/services/{name}/calls`
- 参数：`from`、`to`、`kind=external|db`；非法 `kind` 返回 400，错误信息列出可选值。
- 不校验服务存在性：服务不存在时返回 `200` + 空 `rows`。

响应字段：

`{kind, rows:[{target, count, error_rate_pct, p99_ms, p50_ms}], total}`。

External target 判定：

1. 目标字段优先级：`peer.service` → `rpc.service` → `net.peer.name` 的第一个非空值。
2. 必须是客户端侧 span：
   - `spans.span_kind` 非空时，必须等于 `client`（大小写不敏感）；
   - `span_kind` 为空但有显式属性 `span.kind/span_kind/otel.span_kind` 时，以属性为准；
   - 均缺失时，只要出现上述 peer/rpc/net 目标属性即视为客户端调用。
3. 不满足上述条件返回不可用（不计入 external）。

DB target 判定：

1. 必须存在至少一个 `db.*` 证据属性：`db.system`、`db.statement`、`db.query.text`、`db.operation`、`db.name`、`db.user`、`db.connection_string`、`db.redis.database_index`。
2. 若 `spans.span_kind` 非空且不是 client，则排除（避免把 SQL 层 server span 当成 DB 客户端调用）。
3. target 取 `db.system`；缺失时归并到 `unknown`。
4. **前端文案 `db.namespace` 是错误的**；实际是 `db.system`（见 §10）。

聚合与排序：

- 每次最多扫描 200,000 个 span；超限 400。
- 分位使用 `traceNearestRank`（p50/p99），不插值。
- 行排序固定为 `count` 降序、`target` 升序，保证刷新稳定。
- `total` 是各行 `count` 之和（命中的调用次数），不是 target 个数。

#### 5.2.5 分位口径冲突（E1，重点）

同一页面上目前有两个“P50/P99”来源：

1. `ServiceKpiStrip`：`/services/{name}/metrics` 的整窗最近秩分位。
2. `ServiceOverviewPanel`：`/series?scope=trace` 逐桶分位，再按桶 `count` 加权平均（`useServiceRed.ts:42-47`）。

数学上“逐桶分位加权平均”不等于“整窗分位”，因此同页数字可能不一致。验收规格必须二选一：

- **方案 A（推荐）**：概览卡直接展示整窗分位（复用 KPI 条的值），曲线仍展示逐桶分位，并明确标注“曲线为分桶值”；
- **方案 B**：KPI 条也改为加权分桶值，并在文档/UI 标明“近似聚合值”。

在没有确定方案前，不允许把两者都标成同一个“P50/P99”而不加说明。

#### 5.2.6 SigNoz 对应实现（S1，未二次源码验证）

- `docs/reference/signoz/A-logs-traces.md:475-558`：
  - 服务详情有 Overview / DB Call / External 等视图；
  - 服务层使用 `FeatureKeys.USE_SPAN_METRICS` 在 span metrics 与 trace 明细路径之间切换；
  - 有 `ResourceAttributesFilter`；
  - 有 `ApDexApplication`（Apdex 阈值 T 可配置）。
- `docs/reference/signoz-source-metrics.md:145-195`：trace 查询的 p95/p99 使用 ClickHouse `quantile()` 近似，不是 `quantileExact`。

#### 5.2.7 平台额外能力（E1）

- 独立 KPI 条（RPS/错误率/P50/P90/P99/Apdex）；
- 指标 Tab 的逐桶曲线与逐桶 RED 表；
- 操作 Tab 的静态端点汇总；
- LLM 归属与跳转；
- 旧 Tab 深链兼容。

#### 5.2.8 缺失与不一致（E1）

| 缺口 | 当前事实 | 影响 | 优先级 |
| --- | --- | --- | --- |
| namespace 未生效 | 前端传、后端 Filter 未带 | 切命名空间后数字不收窄 | P0 |
| DB target 文案错误 | 前端写 `db.namespace`，后端取 `db.system` | 排障字段理解错误 | P0 |
| KPI vs 概览分位口径不同 | 整窗最近秩 vs 逐桶加权平均 | 同页数字矛盾 | P0 |
| DB/External 无时序 | 只有汇总表 | 无法看目标延迟/错误随时间变化 | P1 |
| Operations 无时序 | 只有静态表 | 无法按 operation 下钻趋势 | P1 |
| 无 `ResourceAttributesFilter` | 只有全局 namespace（且未生效） | 资源属性筛选缺失 | P1 |
| 无服务 Span 统计双路径 | 只读 trace 汇总/采样 | 与 SigNoz 服务层无法逐项对齐 | P1 |
| 大窗口分位近似无显式标注 | 24h 后回退直方图 | 用户误把近似当精确 | P1 |
| Apdex 阈值不可在 UI 配置 | 固定 500，仅 API 参数可改 | 与 `ApDexApplication` 能力有差距 | P2 |
| 服务存在性/无数据语义不一致 | metrics 404/200，calls 恒 200 | 前端错误态处理不一致 | P2 |

#### 5.2.9 目标改造点

1. 将 `namespace` 真正写入 `services_api.go` 的 `store.Filter`，并补跨命名空间测试。
2. 修正 DB target 前后端字段文案为 `db.system`；若要展示数据库实例名，单独加 `db.name`/`db.namespace` 列，不混用。
3. 统一服务页 P50/P99 口径（优先方案 A），并在概览/指标 Tab 标注算法与窗口。
4. 为 External/DB/Operations 增加目标级、operation 级时序或下钻入口（复用 `/api/v1/query` 或新增专用接口）。
5. 接入 `ResourceAttributesFilter`（至少支持 `service.name`、`deployment.environment`、`k8s.namespace.name` 等常用资源属性）。
6. 定义服务层数据路径策略：明确采用 Span 聚合、Trace 汇总还是双路径；若采用双路径，显式 feature flag，并在响应中返回 `source` 字段以便验收。
7. 大窗口近似分位在 UI 上显式提示，或改为分段精确计算。
8. 统一 `metrics`/`calls` 的服务存在性与空数据语义，并在 API 文档中固定。

#### 5.2.10 验收与回归测试建议

1. **namespace 生效**：同一服务在两个命名空间下数据不同，传 `namespace` 后指标必须收窄。
2. **DB/external 分类**：
   - 只有 `span_kind=server` 的 span 不得计入 DB/external；
   - 只有 `db.system` 的 client span 必须计入 DB，target 为 `db.system`；
   - 只有 `peer.service` 的 server span 不得计入 external；
   - external target 优先级 `peer.service > rpc.service > net.peer.name`。
3. **空/不存在语义**：不存在的服务 metrics 返回 404；存在但窗口无请求返回 200 + 全 0；calls 不存在的服务返回 200 + 空 rows。
4. **Apdex 边界**：`duration=T` 计 satisfied；`duration=4T` 计 tolerating；`duration>4T` 不计；`total=0` 返回 0。
5. **分位一致性**：构造已知时长样本，断言 KPI 条与概览卡（若采用方案 A）在相同窗口相等；若保持方案 B，则断言 UI 明示“分桶加权近似”。
6. **扫描上限**：mock 超过 200,000 条 trace/span，断言 400 且错误文案包含缩小窗口提示。
7. **P95 百分比边界**：1、2、4、100 条样本的最近秩分位断言；确认不插值。
8. **Legacy tab 重定向**：`?tab=logs|traces|llm` 分别跳到正确 URL，且不回到 overview。
9. **LLM/APM 默认 spanTab**：`type=llm` 进入详情默认 `io`，普通链路默认 `overview`。

### 5.3 `/traces` 链路探索器（APM profile）

#### 5.3.1 当前前端入口与视图（E1）

入口：`src/pages/traces.tsx` 按 profile 分流到 `src/components/traces/ApmTraceExplorer.tsx`（APM）或 LLM 链路页。

APM 视图（`TraceQueryBar.tsx:34-39`）：

| 视图 | id | 实际内容 | 备注 |
| --- | --- | --- | --- |
| 表格 | `table` | 链路（trace）行表格，支持列选择、排序、分页、批量、聚合栏 | **默认视图**（`ApmTraceExplorer.tsx:102`） |
| 列表 | `list` | 链路卡片列表，点击直接进详情 | 非法 `panel` 会回落到这里（`:70-72`），与默认值不一致 |
| 时序 | `timeseries` | 按维度分组的链路数与 P95 曲线，附 scalar 对账 | 最多绘制 8 条最活跃线 |
| 火焰图 | `flame` | 选中链路的火焰图（复用详情组件） | 选中 `trace` 写 URL |

没有 SigNoz 的 root-span `trace` 视图（S1：`A-logs-traces.md:336-372` 的四视图为 list/trace/timeseries/table）。当前 `list`/`table` 都是 trace 行，只是版式不同。

#### 5.3.2 URL 状态与交互（E1）

主要 URL 参数：

| 参数 | 含义 | 默认/回落 |
| --- | --- | --- |
| `panel` | 视图 | 缺省 `table`；非法值回落 `list` |
| `scope` | 搜索范围 `all|id|name|service` | 非法回落 `all` |
| `filter` | 过滤 DSL；主状态 | 空 |
| `query` | 旧 LLM 链路参数 | 兼容读取，迁移到 `filter` |
| `from` / `to` | 固定时间窗（pinned epoch ms） | 缺省跟随顶栏；第 2 页起固定 |
| `cols` | 表格列 | 默认列 |
| `sort` / `dir` | 排序列与方向 | `start_ms` / `desc` |
| `group` / `step` | 时序分组与步长 | `service` / 自适应 |
| `trace` | 火焰图/预览选中链路 | 空 |
| `facets` | facets 侧栏状态 | 默认收起 |
| `agg` / `having` | 聚合表函数与过滤 | `count` / 空 |
| `live` | 实时尾随 `1` | 关闭 |
| `page` / `size` | 分页 | 第 1 页 / 50 |
| `win` | 兼容窗口参数 | 由 `useGlobalWin` 读取 |

查询条行为（`TraceQueryBar.tsx`、`traceFilter.ts`、`traceSearchScope.ts`）：

- 搜索范围 `all/id/name/service`，对裸词应用范围约束；显式 `field:value` 时按 DSL。
- chips 支持字段：`service/status/namespace/agent/app/kind/model/tool/name/env/session`。
- 当表达式包含否定、OR、括号、比较符或全文词时，chips 不接管编辑（只保留原文）。
- 键盘：Enter 运行，Shift+Enter 换行，Tab 补全，Escape 关闭/失焦；页面级 `/` 聚焦查询条（`ApmTraceExplorer.tsx:483-495`）。
- 本地语法错误（如未闭合引号）不发请求并保留上一次结果。

#### 5.3.3 统一查询取数（E1）

所有视图走 `POST /api/v1/query {signal:'traces'}`：

| `requestType` | 用途 | 当前约束 |
| --- | --- | --- |
| `rows` | 表格/列表/火焰图 | 默认 50、最大 500；`offset` 分页；拒绝 `groupBy`、`aggregations`、`having`（400）；排序白名单 `start_ms|duration_ms|cost_usd|span_count` |
| `series` | 时序/聚合 | 单 `groupBy`、单聚合；聚合字段仅 `duration_ms`；最多 2000 桶；最多扫 200,000 trace；支持 `having` |
| `scalar` | 时序对账 | 拒绝 `groupBy` 和 `having`；返回命中链路总数 |

关键契约：

1. `rows` 自动附带 `preview` 与 `scores` 摘要（`query_traces.go:254-288`）。
2. 排序：`order=desc|asc` 为时间序；列排序通过 `order=<列>&dir=asc|desc`，后端白名单校验，非法 400。
3. `series` 分组支持：`service/namespace/env/status/tenant/agent/app`（`query_traces.go:99`）。
4. 前端 APM 分组：`service/namespace/status/model`；LLM 视图：`service/namespace/status/agent`（`TraceTimeseriesView.tsx:11-13`）。**前端提供 `model` 分组，但后端 `traceGroupNames` 当前没有 `model`**；开发前必须实测 `groupBy:['model']` 是 400 还是存在其它分支（U1，见 §10）。
5. 错误链路口径：`TraceSummary.ErrorCount > 0`，不是 `status` 文本（`query_traces.go:682-687`）。
6. 分位：`traceNearestRank` 最近秩、不插值（`query_traces.go:799-818`）。
7. 桶边界夹取：窗口开始前已开始或窗口末尾仍在跑的 trace 会被夹到首/尾桶，保证“各桶之和 = scalar”（`query_traces.go:716-742`）。
8. 空分组值归一化为 `(unknown)`（`query_traces.go:106-115,603-630`）。
9. 后端 `series`/`scalar` 会直接扫描 trace 明细分页，而不是读 `trace_1m` rollup，原因是 `TracesBreakdown` 只认 5 个扁平字段且会静默丢掉复杂 filter（`query_traces.go:40-55`）。

#### 5.3.4 表格/列表/聚合/live/导出交互（E1）

**分页**：

- `PaginationBar` 每页选项 `10/20/30/40/50/100`，默认 50（`PaginationBar.tsx:9-10`）。
- 第 2 页起固定时间窗（pinned `from/to`），避免翻页时数据漂移（`ApmTraceExplorer.tsx:210-224`）。

**行点击**：

- 表格行单击 `(onPeek ?? onOpen)(r)`，双击 `onOpen(r)`（`TraceTableView.tsx:228-230`）。
- `ApmTraceExplorer` 同时传 `onOpen` 与 `onPeek`，因此：单击打开 `TracePeek`（整条链路预览），双击进入 `/trace/:id`。
- 列表卡片点击直接进入详情（`TraceListView.tsx:23`）。
- `TracePeek` 是整条链路预览，不是 SigNoz 的 span 级 `SpanDrawer`。

**聚合栏**（`TraceAggregate.tsx`）：

- 固定按 `service` 分组、整窗一个桶。
- 前端可选聚合 `count/p95/p99/avg/error_rate`；后端另支持 `max`。
- `having` 仅支持 `> >= < <=`；输入框只在 `count` 下显示，但 URL 中已有 `having` 在其他聚合下仍会生效；切换离开 `count` 会清 `having`。
- `having` 过滤后另发一次查询统计被过滤组数。

**实时尾随**（`useLiveTail.ts`）：

- `?live=1`，每 3 秒刷新；
- 固定时间窗时禁用；第 2 页及以上暂停；后台标签页或用户正在输入时暂停。

**批量与导出**：

- 表格勾选后可加入标注队列；批量动作（删除/导出 CSV）走 `/api/v1/batch` 异步任务。
- `GET /api/v1/export/traces.csv`：最多 1000 行、20 秒超时、写审计（`analytics.go:165-204`）。

**超时**：前端查询 30 秒（`traceQuery.ts:187`），后端 `/api/` 全局 25 秒（`api.go:237,427-444`）；后端会先超时。

#### 5.3.5 Facets（E1）

- 前端字段：`service/status/namespace/agent/app/model/env`（`ApmTraceExplorer.tsx:55`），**漏 `tool`**。
- 后端 API 白名单：`service/namespace/app/agent/env/status/model/tool`（`facets.go:263`）。
- 计数按 trace 条数，不是 span 数。
- SQLite 支持 8 个维度；Doris `traceFacetFields` 只支持 `service/status/namespace/env/agent/app`，请求 `model/tool` 会被跳过（`doris/read_ops.go:235,265-303`）。
- `GET /api/v1/facets?scope=trace` 是旧单字段分面；`POST /api/v1/facets {signal:'traces'}` 是多字段一次请求，两者并存。

#### 5.3.6 SigNoz 对应实现（S1，未二次源码验证）

- `A-logs-traces.md:336-372`：
  - 四视图：`list`（span 行）、`trace`（root span 行）、`timeseries`、`table`；
  - 列表使用 offset 无限滚动；
  - `selectColumns=[]` 取全字段后前端选列；
  - 有 SpanDrawer。
- `A-logs-traces.md:559-628`：
  - 主查询走 `POST /api/v5/query_range` + `CompositeQuery`；
  - 包含 `builder_query`、`builder_formula`、`builder_trace_operator`、`promql`、`clickhouse_sql` 等；
  - 有 saved views、export、top operations 等。
- `docs/reference/signoz/C-foundation.md:424-456`：v5 `CompositeQuery` 查询信封与过滤表达式模型。

#### 5.3.7 平台额外能力（E1）

- 链路级表格排序/分页/列选择/批量操作；
- 聚合栏（固定按服务分组 + having）；
- 时序 scalar 对账（各桶之和 vs scalar）；
- 实时尾随；
- 评分摘要随 rows 返回；
- TracePeek 整链路预览；
- 火焰图视图；
- `trace` 与 `win` 旧参数兼容。

#### 5.3.8 缺失与不一致（E1）

| 缺口 | 当前事实 | 影响 | 优先级 |
| --- | --- | --- | --- |
| 无 root-span `trace` 视图 | 只有 trace 行与 span 无关 | 无法源码级对齐 SigNoz 四视图 | P0 |
| 查询协议不支持 CompositeQuery | 简化信封，仅单查询/单聚合 | 无公式、多查询、PromQL/CH SQL 信封 | P0 |
| 无 SpanDrawer | 只有 TracePeek（整链路） | 无法在列表内看单 span 详情/属性 | P1 |
| 无无限滚动 | offset 分页，默认 50 | 大结果浏览体验与 SigNoz 不同 | P1 |
| 无 saved views | 无持久化查询 | 不能保存常用视图 | P1 |
| 列选择只支持 trace 字段 | 不支持 span 列/全字段选择 | 与 SigNoz `selectColumns=[]` 不同 | P1 |
| facets 前端漏 `tool` | 前端 7 个，后端 8 个 | 无法按工具筛选 | P0 |
| Doris facets 少 2 维 | 仅 6 个 | 相同请求在 SQLite/Doris 结果不同 | P0 |
| `panel` 默认/非法回落不一致 | 默认 `table`，非法 `list` | 坏链接行为不可预期 | P2 |
| 前端 30s vs 后端 25s | 后端先超时 | 用户看到 25s 超时错误 | P2 |
| `model` 分组前后端不一致 | 前端可选 `model`，后端白名单无 `model` | 可能 400 或无法分组 | P0（待验证） |

#### 5.3.9 目标改造点

1. 增加 SigNoz 对齐的 root-span `trace` 视图（可复用现有 rows 查询，增加 `view=trace` 或 `traceView` 参数，返回 root span 行）。
2. 设计并实现 `CompositeQuery` 兼容层或明确声明“不兼容 v5 协议，只做 UI 语义对齐”；若要对齐，至少需要多查询、公式、trace operator 的信封。
3. 增加 SpanDrawer（列表内 span 详情 + 关联链路跳转），并定义与 `TracePeek` 的关系。
4. 提供服务端游标/无限滚动与保存视图。
5. 为 facets 补齐 `tool`，并在 Doris 侧实现 `model/tool` 或明确返回“不支持字段”而非静默跳过。
6. 统一 `panel` 默认与非法回落；统一 timeout 语义（前端 > 后端）。
7. 复核并修复 `model` 分组维度支持。
8. 为 `TracePeek` 增加“进入详情/关闭”明确的键盘与无障碍行为。

#### 5.3.10 验收与回归测试建议

1. **三形状一致**：同一 filter 下 `rows.total == sum(series) == scalar.value`；`series` 每桶之和与 scalar 必须严格相等（含跨窗口进行中的 trace）。
2. **错误链路口径**：构造 `status=error` 但 `error_count=0` 的 trace，以及 `status=ok` 但 `error_count>0` 的 trace，断言错误数按 `error_count>0` 计。
3. **分位最近秩**：4 条耗时 `[100,200,300,400]`，断言 p95=400（不插值）。
4. **分页固定窗口**：翻到第 2 页后，观察请求体 `from/to` 与第 1 页一致；改变顶栏时间窗后应重置分页。
5. **排序白名单**：`order=duration_ms&dir=asc` 生效；非法 order 返回 400 并展示错误而非空结果。
6. **having**：`agg=p95&having=...` 的行为按契约断言；切换 `agg` 后 `having` 被清理或明确保留。
7. **facets**：SQLite/Doris 同一请求的字段集合与计数对比；Doris 对 `model/tool` 必须有一致行为（支持或显式报错）。
8. **行交互**：单击表格行打开 Peek，双击进入详情；列表卡片单击进入详情；Esc 关闭 Peek。
9. **live**：固定窗口时请求不轮询；第 2 页暂停；文档隐藏时暂停。
10. **超时**：构造 26s 查询，断言前端拿到后端 25s 超时错误，而不是 30s 后自己 abort 的模糊错误。

### 5.4 `/trace/:id` 链路详情

#### 5.4.1 当前前端入口与视图（E1）

入口：`src/pages/trace.tsx`；组件：`src/components/traces/span/*`、`src/components/traces/graph/*`、`TraceStats.tsx`、`IOPreview.tsx`、`SpanComments.tsx`。

主视图（`trace.tsx:690`）：`waterfall | span | stats | flame | graph | evals | comments`。

**现状缺陷**：主视图 `view` 是本地 `useState('waterfall')`（`trace.tsx:270`），**不写 URL**；刷新或分享会回到瀑布视图。与 `spanTab` 写 URL 的行为不一致。

Span 面板 Tab（`SpanPanelTabs.tsx:7-17`）：`overview | attributes | events | links | io | sc | comments`。

- `?spanTab=` 写 URL；
- APM 默认 `overview`；LLM（`?type=llm`）默认 `io`；
- 默认值不写进 URL，保持链接干净（`trace.tsx:261-273`）。

URL 参数：`?span=`、`?focus=`、`?type=llm`、`?spanTab=`。`?focus=` 初始值从 URL 读取，但视图切换不动它。

#### 5.4.2 当前交互与快捷键（E1）

| 能力 | 当前行为 | 位置 |
| --- | --- | --- |
| 自动选中 Span | 指定 `span` → 首个错误 span → 根 span → 第一个 span；LLM 根无 IO 时优先有 IO 的 LLM span | `trace.tsx:465-492` |
| 工具条 | 搜索、只看错误、只看关键路径、折叠/展开、时间线、缩放、问题 span 上一个/下一个 | `trace.tsx:642-690` |
| 快捷键 | `w/s`、`j/k`、`f/b`、`[`、`]`、`o/p`、`Esc`、`/` | `trace.tsx:494-527` |
| `?` 帮助键 | 注释提到 `?` 帮助，但键盘 switch 无该分支 | 见 §10 |
| 自建耗时 | 优先使用后端 `self_time_ms` | `trace.tsx:420-425` |
| 大 trace 折叠 | span 数 >400 时按深度自适应折叠到约 200 个可见节点 | `trace.tsx:367-388` |
| Span 表 | 首次 500 行，每次 +1000 | `trace.tsx:324,986-990` |
| 图视图 | 分层布局，最多 400 节点 | `graph/layout.ts:12` |
| 属性分组 | `http.* / db.* / gen_ai.* / rpc.* / 其它`；点击复制；Alt+点击按属性查询 | `trace.tsx:546-556` |
| 属性搜索跳转 | Alt+点击写死 `/traces?filter=...&win=6h` | `trace.tsx:546-556` |
| events | 相对偏移展示 | `SpanEvents` 等 |
| links | 父/直接子/同级，每组最多 50 | `SpanLinks.tsx:12,59-99` |
| Color by | 仅 `service` / `kind` | `trace.tsx:323` |

**属性搜索跳转风险（U1）**：Alt+点击目标为 `/traces?filter=...&win=6h`，会丢弃当前 pinned `from/to`（若存在）并回到 6h；同时 `/traces` 主状态是 `filter/from/to`，`win` 由全局窗口读取，需开发阶段验证联动。

#### 5.4.3 后端详情契约与计算（E1）

接口：`GET /api/v1/traces/{id}`（`handlers.go:230-243`）。

- 返回 trace summary + spans + `self_time_ms` + `bottleneck` 等（以实际 JSON 为准）。
- summary 优先取 `traces` 汇总行，避免 >5000 span 时 token/cost 失真。
- 详情最多返回 5000 span（`sqlite.go:855-864`、Doris `read_traces.go:311-317`）。
- `ComputeTraceDetail`（`model/tracecalc.go:7-56`）：
  1. 自耗时用子区间并集扣减，避免并行子 span 重复扣减；
  2. 计算关键路径；
  3. `bottleneck` 为最大自耗时 span。

#### 5.4.4 SigNoz 对应实现（S1，未二次源码验证）

`A-logs-traces.md:377-422`：

- `TraceDetailsV3` 使用独立 summary 与 waterfall 接口；
- 瀑布数据带 `level`、`has_children`，DFS 前序；
- 返回 `hasMissingSpans`，前端有 MissingSpans 提示；
- 大 trace 使用 `uncollapsedSpans` + IntersectionObserver 滑窗；
- span 面板为 Overview / Events / Logs / Metrics。

`A-logs-traces.md:426-457`：

- span allow-list、pin、copy、filter-in/out、group-by；
- span 关联日志多阶段查询；
- `POST /span_percentile` 提供 span 百分位。

#### 5.4.5 平台额外能力（E1）

- 评估（evals）、人工纠错（corrections）、评论（comments）；
- 统计视图（stats）；
- 拓扑图（graph）与分层布局；
- 自耗时并集扣减与关键路径；
- 快捷键与问题 span 跳转；
- 根因高亮（但存在闭包缺陷，见 §10）；
- 属性分组与复制；
- 旧 Tab/URL 兼容。

#### 5.4.6 缺失与不一致（E1）

| 缺口 | 当前事实 | 影响 | 优先级 |
| --- | --- | --- | --- |
| 主视图不写 URL | `view` 是本地 state | 刷新/分享丢失视图 | P1 |
| 根因高亮闭包缺陷 | `trace.tsx:392-393` 用旧 `bottleneck` state | 首次加载可能不亮根因 | P0 |
| DB 判定用 `db.namespace` | `trace.tsx:36` 只读 `db.namespace` | 只有 `db.system` 的 span 显示 internal | P0 |
| 无 MissingSpans 提示 | 后端无缺失检测，前端无 Banner | 断链不可见 | P1 |
| 无 SpanPercentile | 无接口/无 UI | 无法判断 span 是否异常慢 | P1 |
| 无 span logs tab | Span 面板只有 events，无关联日志 | 排障需跳日志页 | P1 |
| 无 span metrics tab | 无 infra metrics 关联 | 无法看 span 对应主机/容器指标 | P2 |
| 单接口全量返回 | summary + spans 一次返回 | 大 trace 首帧慢，无法 summary 优先 | P1 |
| 无 IntersectionObserver 滑窗 | 依赖折叠 + span 表分页 | 与 SigNoz 大 trace 策略不同 | P1 |
| 无 trace download/export 面板 | 只有列表导出 CSV | 详情内无法导出 | P2 |
| Color by 仅 2 维 | service/kind | 无法按模型/工具/状态着色 | P2 |
| `?` 帮助键缺失 | 注释有、实现无 | 快捷键发现性差 | P2 |
| 属性搜索丢 pinned 窗口 | 写死 `win=6h` | 当前时间上下文丢失 | P2 |
| `view`/`spanTab` 状态分裂 | 一个写 URL 一个不写 | 行为不一致 | P2 |

#### 5.4.7 目标改造点

1. 修复根因高亮：使用本次响应的 `x.bottleneck` 设置 `rootCause`，不要读取闭包旧值；补首次加载测试。
2. 统一 `displayKind` 的 DB/cache 判定：至少读 `db.system`，并入 `db.namespace` 作为兼容，与服务 calls API 一致。
3. 将 `view` 写入 URL（如 `?view=waterfall|span|...`），默认 waterfall 不写，非法值回落 waterfall。
4. 为详情增加 summary/waterfall 分段接口（或至少支持 `?part=summary|spans`），兼容小 trace 单次返回；前端先渲染 summary，再加载 spans。
5. 增加 MissingSpans 检测与 Banner（父 span 缺失、断链、时间倒挂）。
6. 增加 SpanPercentile（复用 `/api/v1/query` 或新增接口），展示 span 在同类操作/服务中的百分位。
7. Span 面板增加 Logs/Metrics 关联（按 trace_id/span_id 或服务+时间范围查日志/指标）。
8. 大 trace 引入滑窗/虚拟列表（IntersectionObserver 或现有虚拟滚动），与折叠策略共存。
9. 属性搜索跳转保留当前 pinned 时间窗（优先 `from/to`，其次 `win`）。
10. 补齐 `?` 快捷键帮助或删除误导注释。

#### 5.4.8 验收与回归测试建议

1. **根因高亮**：首次打开详情（`bottleneck` 初始为空）时根因 span 必须被高亮；后续切换 trace 时也必须更新。
2. **DB/cache 归类**：构造只有 `db.system=postgresql` 的 client span，断言显示 `db`；`db.system=redis` 显示 `cache`。
3. **视图 URL**：切到 `stats` 后刷新，仍停留 `stats`；分享链接可还原。
4. **大 trace**：构造 5001 个 span 的 trace，断言 summary 的 `span_count=5001`、返回 5000 条并有截断提示；>400 时折叠逻辑不丢根节点。
5. **自耗时**：构造并行子 span（时间重叠），断言自耗时用并集扣减，不出现负值。
6. **关键路径/瓶颈**：构造已知结构，断言关键路径与 bottleneck 符合预期。
7. **spanTab 默认**：APM 默认 overview，LLM 默认 io；`?spanTab=` 非法值回落默认。
8. **自动选中**：指定 `span` 优先；无指定时按错误 span → 根 span → 首个 span；LLM 优先有 IO 的 LLM span。
9. **links**：每类最多 50 条；缺失父/子时不崩溃。
10. **属性搜索**：Alt+点击后跳转 `/traces`，断言 filter 与时间窗参数符合设计。

### 5.5 `/problems` 异常列表

#### 5.5.1 当前实现（E1）

入口：`src/pages/problems.tsx`；分组辅助：`src/components/errors/grouping.ts`。

- URL 状态：`useUrlState({win:'6h', q, sev:'全部', cat:'全部', all:''})`（`problems.tsx:17`），**不使用 `useGlobalWin`**。
- 页内时间控件：源码有 `<TimeRange value={win} onChange={setWin} />`（`problems.tsx:59`），但 `TimeRange` 的 `editable` 默认 `false`，默认直接不渲染（`src/ui.tsx:215-220`），因此**当前页内没有可用时间控件**。
- 过滤全部在前端：
  1. 默认隐藏 `closed` 与 `ignored`；`all=1` 时显示全部（`problems.tsx:36-37`）；
  2. 按严重级别、类别、关键词过滤（`problems.tsx:38-42`）。
- 标题“活跃数”实际是 `rows.filter(r => r.status !== 'closed').length`，**包含 `ignored`**（`problems.tsx:57`）。
- 列表没有服务端分页；后端最多返回 200 条。
- 操作：已恢复/忽略切换、窗口对比、多选对比、CSV 导出、AskAI、行内 ack/close 等。

#### 5.5.2 后端契约（E1）

- `GET /api/v1/problems`（`handlers.go:573-596`）接受 `status` 与通用 `s.filter(r)`。
- SQLite `Problems`（`sqlite.go:1577-1613`）实际只消费 `tenant/status/service/last_ms/to`。
- Doris `Problems`（`doris/read_problems.go:112-165`）只消费 `tenant/status/service/last_ms/Text`。
- 因此显式 filter 中的 `env/namespace/app/agent` 等条件**未在 Problems 查询中应用**。

#### 5.5.3 SigNoz 对应实现（H1，未二次验证）

`docs/archive/review/apm-vs-signoz.md` 记录 SigNoz `/exceptions` 是原始异常事件的聚合视图（H1）。当前平台：

- 有 `GET /api/v1/exceptions`（`exceptions.go:36-43`），返回 `{clusters}`，按 `type+message` 聚合，最多 20 个 cluster，并补 sample span 的 service/tool/model/trace_id/span_id/span_name/attributes/stack_trace；堆栈支持 `error.stack`、`exception.stacktrace`、`stack`、`stacktrace`（`exceptions.go:138-148`）。
- **前端没有独立页面直接调用 `/api/v1/exceptions`**，只在 problem detail 消费 `ctx.exceptions`。
- `/problems` 是规则引擎产生的 `Problem`（analyzer），不是原始异常聚类。

#### 5.5.4 规则引擎口径（E1）

`server/internal/analyzer/analyzer.go`：

- 扫描间隔 60s、窗口 30m（`:41-43`），与上一窗口比较。
- **Rule 1 工具失败**（`:95-105`）：`Count >= 20`，错误率 `>=10%`，并要求 `rate > base*1.5+2 || rate >= 12`；最多 5 组。
- **Rule 1b 工具慢**（`:168-173`）：`Count >= 20`，`P95 >= 1500ms`；基线存在且 `p95 < base*1.4` 时跳过。
- **Rule 2 延迟**（`:183-197`）：前后窗口 traces > 10，`cur.P95 > prev.P95*2` 且增量 >500ms。
- **Rule 2 成本**（`:198-205`）：`prev.CostUSD >= 0.1`，`cur > prev*2.5` 且增量 >0.5 美元；标题写“10 分钟窗口”，实际窗口为 30 分钟（见 §10）。
- **Rule 3 截断**（`:210-230`）：`finish_reason=length`，总数 >50，占比 `>=8%`。
- **Rule 4 整体错误率**（`:233-234`）：`cur.Traces > 20 && cur.ErrorRate >= 8`，但 cause 文案写“超过 10% 阈值”（见 §10）。
- 连续 3 窗口未命中自动关闭（约 3×30m，`:270-274`）。

#### 5.5.5 缺失与不一致（E1）

| 缺口 | 当前事实 | 影响 | 优先级 |
| --- | --- | --- | --- |
| 无独立原始异常页 | `/api/v1/exceptions` 无前端入口 | 用户看不到原始异常聚类 | P0 |
| Problem 与 Exception 语义混杂 | 列表是规则 Problem，不是异常事件 | 与 SigNoz `/exceptions` 不可直接对齐 | P0 |
| 显式 filter 中的 env/namespace 等未应用 | Store 实现只消费有限字段 | 过滤条件静默失效 | P0 |
| 页内时间控件不渲染 | `<TimeRange>` 默认不可编辑 | 用户不能在本页切窗口 | P1 |
| 无服务端分页 | 最多 200 条，前端过滤 | 大规模问题不可用 | P1 |
| 活跃数含 ignored | 只排除 closed | 数字语义不准确 | P1 |
| 无 next/prev | 详情页无相邻问题跳转 | 排障效率低 | P2 |
| 规则阈值与文案漂移 | 8% vs 10%、30m vs 10m | 告警解释不可信 | P1 |
| 无问题分配/处理人筛选 | 有 assign 动作但列表无筛选 | 无法按负责人视图 | P2 |

#### 5.5.6 目标改造点

1. 拆分“规则问题（Problems）”与“原始异常聚类（Exceptions）”两个清晰入口；至少让 `/problems` 页提供异常 Tab 或独立 `/exceptions` 页面。
2. 将显式 filter 中的 `env/namespace/app/agent/team` 等字段真正应用到 SQLite 与 Doris 的 `Problems` 查询，或在 API 契约中明确“不支持”并返回 400，绝不静默忽略。
3. 为 `/problems` 增加可用的页内时间控件或统一改为全局时间窗，并写清窗口来源。
4. 服务端分页/游标与排序；前端不再全量拉取 200 条再过滤。
5. 修正“活跃数”定义（建议：status=open/ack 且非 ignored/closed），或改名为“未关闭数”。
6. 修复 analyzer 文案与阈值：成本窗口写 30 分钟；错误率文案与 `>=8%` 一致。
7. 增加 next/prev 与返回列表位置保持。

#### 5.5.7 验收与回归测试建议

1. **过滤生效**：构造不同 env/namespace/app 的 Problem，断言传入显式 filter 后结果正确收窄；SQLite 与 Doris 行为一致。
2. **默认隐藏 closed/ignored**：默认列表不含二者；`all=1` 时全部出现。
3. **活跃数**：包含 ignored 与不包含 ignored 两种口径分别断言，最终以实现确定的定义为准。
4. **analyzer 阈值**：构造边界数据（错误率 7.9%、8.0%、10.0%、10.1%；成本翻倍但窗口 30m），断言命中与文案一致。
5. **异常接口**：`/api/v1/exceptions` 返回最多 20 个 cluster，堆栈字段四种 key 均可读取，sample span 字段完整。
6. **时间窗**：如果页面改为全局时间窗，断言切换顶栏后请求参数随之变化；如果保留页内控件，断言控件实际渲染并可用。
7. **CSV 导出**：导出内容与当前前端过滤后的 view 一致（或明确改为服务端导出）。
8. **对比入口**：多选 >=2 个问题进入 `/problems/compare?ids=...`，选择 <2 时按钮不可用。

### 5.6 `/problems/:id` 异常详情

#### 5.6.1 当前实现（E1）

入口：`src/pages/problem.tsx`；后端 `problem_detail.go`。

`ProblemContext` 字段：`problem/root_cause/window/series/impact/traces/errors/exceptions/queries`。

回看窗口（`problem_detail.go:78-98`）：

1. 从 `p.FirstMs` 到 `p.LastMs`；
2. 若跨度超过 3 小时，只取最后 3 小时；
3. 前后各扩 5 分钟；
4. `to` 不超过 `now`；
5. 窗口非法时兜底为最近 1 小时。

缓存与降级：

- `problemContext` 缓存 8 秒（`problem_detail.go:55-68`）；
- 若构建过程中 `ctx.Err() != nil`（超时/取消），**不缓存**降级结果。

采样与上限（`problem_detail.go:115-145,202-212`）：

- 错误 trace 优先，其次最近 30 分钟/窗口最慢 trace，最多 8 条；
- TopErrors 6；
- exceptions 12；
- impact 最多 12。

页面展示：级别、状态、症状、影响面、趋势、根因、失败操作、堆栈、关联链路、自动诊断、异常聚类、首个异常 span、时间线、备注。

操作：ack / close / ignore / assign / comments。

**缺失**：无 next/prev；无独立异常详情入口（异常聚类只在 Problem 上下文里出现）。

#### 5.6.2 SigNoz 对应实现（S1/H1）

当前无 SigNoz Problem 详情的直接源码证据（U1/H1）。SigNoz 侧更接近的是异常聚类列表 + 单条异常/样本 span 详情；与本平台的“规则问题 + 根因诊断上下文”不是同一信息架构。因此本页更适合定位为“平台增强能力”，对齐目标是：

- 异常聚类信息与原始异常接口一致；
- 关联 trace/span 可跳转；
- 过滤/时间窗与列表页一致。

#### 5.6.3 缺失与不一致（E1）

| 缺口 | 当前事实 | 影响 | 优先级 |
| --- | --- | --- | --- |
| 无 next/prev | 只能返回列表 | 连续排障效率低 | P2 |
| 异常详情不是独立页面 | 只能从 Problem 进入 | 原始异常仍无直接入口 | P0（与 §5.5 合并） |
| 回看窗口上限 3h | 长问题只展示最近 3h | 用户可能误以为问题只有 3h | P1（需 UI 明示） |
| 采样上限不展示 | traces 8、errors 6、exceptions 12 | 用户可能以为是全量 | P1（需文案） |
| 缓存 8s | 刷新可能拿到旧上下文 | 操作后需手动刷新或等 TTL | P2 |

#### 5.6.4 目标改造点

1. 明确并展示实际回看窗口（起止时间）与采样上限说明。
2. 增加 next/prev 与列表位置恢复。
3. 增加“原始异常聚类”入口与样本 span 跳转。
4. 统一 Problem 动作的乐观更新/缓存失效策略（ack/close/ignore/assign 后使 `problemctx` 缓存失效）。
5. 回看窗口上限 3h 可配置，或在 UI 标注“仅展示最近 3 小时”。

#### 5.6.5 验收与回归测试建议

1. **窗口裁切**：`FirstMs` 距 `LastMs` 5 小时时，实际查询窗口为 `LastMs-3h-5m` 到 `LastMs+5m`，且 `to <= now`。
2. **降级不缓存**：ctx 超时返回降级结果后，下一次请求不得命中缓存。
3. **采样上限**：构造 >8 条错误 trace，断言最多返回 8 条且错误优先。
4. **异常聚类**：exceptions 最多 12，TopErrors 最多 6，impact 最多 12。
5. **动作缓存失效**：ack/close 后重新打开详情，状态立即反映（若实现缓存失效）。
6. **不存在问题**：返回 404，前端显示明确错误态。

### 5.7 `/problems/compare` 异常对比

#### 5.7.1 当前实现（E1）

入口：`src/pages/compare.tsx`。

- `?ids` 支持多个 Problem 并排对比；
- 对比字段：级别、状态、症状、根因实体、请求数、失败数、错误率、首要候选、置信度；
- 无 `ids` 时做窗口概览对比：`1h/6h`、`6h/24h`、`24h/168h`；
- 只有一个 id 时进入选择第二个问题的流程。

#### 5.7.2 SigNoz 对应与定位

当前没有可确认的 SigNoz 直接对应页面证据（U1）。本页应定位为**平台额外能力（P2）**，不作为 SigNoz 源码级对齐的阻断项；但需要保证其数据口径与 `/problems`、`/problems/:id` 一致。

#### 5.7.3 目标改造点与验收

1. 明确标注“平台增强能力”，不宣称 SigNoz 对齐。
2. 对比窗口与全局时间窗的交互说明。
3. 验收：
   - `?ids=a,b` 时两侧数据分别来自对应 problem；
   - 单个 id 时不崩溃，提示选择第二个；
   - 无 ids 时三个窗口档位返回正确时间范围；
   - 字段与详情页一致（同一 problem 的错误率/请求数一致）。

### 5.8 `/topology` 服务地图

#### 5.8.1 当前前端实现（E1）

入口：`src/pages/topology.tsx`；组件：`src/components/topology/*`。

- 状态：`useUrlState({win:'6h'})`（`topology.tsx:20`）；定义了 `setWin` 但未使用（`:22`）；**没有页内 `TimeRange`**。
- 工具条：搜索、只看有错误、最小流量（1/10/100/1000）、含自检流量、namespace chip、清除筛选、节点/边统计。
- 节点 kind：`service | tool | model`；边 kind：`call | tool | model`。
- 布局：服务 → 工具 → 模型三列；按请求量排序；颜色按错误率，阈值 `>10% bad`、`>3% warn`（`geometry.ts:8-11`），与 `/apps` 的 12%/1% 不同。
- 边线宽按被调方类型与调用量档位映射。
- 交互：pan/zoom、节点选中、上下游边表、打开服务页、打开链路。
- `openTraces` 跳 `/traces?win=...&query=...`（`topology.tsx:67-68`）；链路页主状态是 `filter/from/to`，`query` 仅兼容读取，联动需验证（U1）。

#### 5.8.2 后端 `/api/v1/servicemap`（E1）

位置：`server/internal/api/servicemap.go`。

1. 20 秒缓存；`ToMs` 不超过 `now`（`:52-68`）。
2. 节点 KPI 来自 `Breakdown(ctx, f, kind)`（kind=service/tool/model），**不是 `TracesBreakdown`**（`:84-99`）。因此节点请求数/错误率/P95 可能是 span/rollup 口径，不能与 `/apps` trace 口径直接混为同数。
3. service→tool/model 边来自 `store.Edges` 预聚合。
4. service→service 边来自采样：
   - 窗口 >30m 时只取最近 30m（`:128-132`）；
   - 最新 300 条 trace（按 `start_ms desc`）；
   - 最多 60 对（`:181-244`）。
5. 响应 note 明确：“服务间调用来自最近 30 分钟采样；工具/模型为全窗口聚合”（`:153`）。
6. service-service 边没有独立 p95；节点详情展示的 peer p95 实际是被调方节点 p95（`NodeDetailPanel.tsx:22-33`）。

#### 5.8.3 后端 `/api/v1/topology`（E1）

另存在 `GET /api/v1/topology`（`hotspots.go:163-203`）：

- 窗口 >30m 会被收窄到最近 30m；
- 节点从边聚合；
- 字段形状与 `/servicemap` 不同。

两套接口并存，页面当前使用 `/servicemap`；文档与测试必须明确区分，避免混用。

#### 5.8.4 SigNoz 对应实现（S1，未二次源码验证）

`A-logs-traces.md:461-471`：

- `POST /dependency_graph {start,end,tags}`；
- 返回 `parent/child/callCount/callRate/errorRate/p99`；
- 前端使用力导向图。

与当前 `/servicemap` 的差异：

- HTTP 方法与路径不同（GET vs POST）；
- 节点类型（service/tool/model 三列）不同；
- 边有独立 `p99` vs 当前复用被调方节点 p95；
- 采样策略与时间收窄不同；
- 图布局不同（分层三列 vs 力导向）。

#### 5.8.5 缺失与不一致（E1）

| 缺口 | 当前事实 | 影响 | 优先级 |
| --- | --- | --- | --- |
| 无页内时间控件 | `setWin` 未使用 | 用户不能在本页切窗口 | P1 |
| 节点口径与 `/apps` 不同 | Breakdown vs TracesBreakdown | 同一服务数字矛盾 | P0/P1 |
| 服务间边采样 | 最近 30m/300 trace/60 对 | 大窗口拓扑不准确 | P1 |
| 边无独立 p95 | 复用 peer 节点 p95 | 边延迟误导 | P1 |
| API 与 SigNoz 不兼容 | GET /servicemap vs POST /dependency_graph | 无法直接协议级对齐 | P1 |
| 颜色阈值与 `/apps` 不同 | 10%/3% vs 12%/1% | 同服务颜色矛盾 | P1 |
| `openTraces` 参数旧 | `win+query` | 可能不保留窗口/过滤 | P1（待验证） |
| 无 `ResourceAttributesFilter` | 只有 namespace chip | 无法按资源属性筛选 | P2 |
| 两套拓扑接口并存 | `/servicemap` + `/topology` | 维护/口径混乱 | P2 |

#### 5.8.6 目标改造点

1. 统一拓扑节点口径：明确节点使用 Span 还是 Trace 聚合，并在 UI 标注；或让 `/apps` 与 `/topology` 共用同一数据源。
2. 服务间边不再只采样最近 30m；若成本受限，至少提供全窗口预聚合边，或显式标注采样窗口与样本量。
3. 为边增加独立延迟分位（至少 p95/p99），而不是复用节点 p95。
4. 增加页内时间控件或明确只读全局时间窗，并清理 `setWin` 死代码。
5. 评估是否提供 SigNoz 兼容的 `POST /dependency_graph` 适配层（返回 parent/child/callCount/callRate/errorRate/p99）。
6. 统一健康/颜色阈值。
7. 修正 `openTraces` 跳转参数，保留当前窗口与筛选。
8. 明确 `/servicemap` 与 `/topology` 的保留策略（保留兼容、收敛为一条链路）。

#### 5.8.7 验收与回归测试建议

1. **跨服务 fixture**：A→B→C 调用链，断言节点与边均出现；相同窗口下节点错误率与 `/apps` 的差异有明确文档/标注。
2. **采样提示**：窗口 >30m 时响应 note 非空，前端显示“服务间调用为最近 30 分钟采样”。
3. **边延迟**：构造 A→B 与 A→C 延迟不同的数据，断言边 p95 不是简单复用 B/C 节点 p95（改造后）。
4. **窗口**：修改顶栏时间窗后 `servicemap` 请求参数变化；空态按钮切 24h 行为符合预期。
5. **颜色阈值**：相同错误率在两个页面颜色一致（改造后）。
6. **openTraces**：点击边/节点跳转 `/traces`，断言 filter 与时间窗符合预期，不只落在默认 6h。
7. **缓存**：20s 内重复请求命中缓存；`to` 不超过 now。
8. **/topology 与 /servicemap 对比**：同一窗口下字段/节点数量差异记录在案，避免误当同一接口。

### 5.9 `/traces/funnel` 漏斗

#### 5.9.1 当前前端实现（E1）

入口：`src/pages/traces-funnel.tsx`；组件：`src/components/funnel/*`。

- 时间窗：全局 `useGlobalWin('6h')`（`traces-funnel.tsx:35`）。
- 首次进入 bootstrap：调用 `agentApi.breakdown(win, 'service')`（**未显式 `scope=trace`**，`traces-funnel.tsx:50`），取 top 2 服务生成默认步骤；只有一个服务时第二步用 `kind:llm`。
- 默认示例步骤：`service:api-gateway` → `service:payment-service`（`:28-31`）。
- 草稿与已提交步骤分离（`draft` / `submitted`）：编辑不请求，点“运行”才提交（`:37-39`）。
- **steps 不写 URL**：刷新/分享无法还原漏斗定义。
- 布局：左侧横向漏斗条，右侧选中步骤的样本链路，可点击 `/trace/:id`。
- 前端不补 0、不估比例；无数据时显示空态。

#### 5.9.2 后端契约（E1）

`GET /api/v1/traces/funnel?from=&to=&steps=<JSON>`（`funnel_api.go`）。

步骤：

- 2..8 步；每步 `{name, filter}`；
- 前端 timeout 60s，支持 `AbortSignal`（`funnelApi.ts:112-127`）；
- 每步 filter 先过 `checkTraceFilterFields`，再 `query.Parse`；未知字段直接 400，不降级全文。

扫描与上限（`funnel_api.go:52-68`）：

- 最多 50,000 条 trace；
- trace 分页 1000；
- 单步 span 上限 500,000；
- 每步样本 50；
- 超限明确 400，不静默截断。

语义：

1. 第 N 步进入条件：同一 trace 已满足第 1..N-1 步，且包含满足第 N 步 filter 的 span；
2. 按步骤顺序判定，不要求 span 时间递增；
3. `count[i]` 单调不增；`total=count[0]`；`conversion[i]=count[i]/count[0]`，保留 3 位小数；
4. 无 trace → 全 0，conversion=0。

超时冲突：前端 60s，后端全局 `/api/` 25s；实际会先被后端超时截断。

#### 5.9.3 SigNoz 对应实现（H1，未二次验证）

`docs/archive/review/apm-vs-signoz.md:638-697`（H1）记录：

- 路由 `/traces/funnels` 与 `/traces/funnels/:funnelId`（保存/列表/详情）；
- 步骤支持 `latency_pointer: start|end` 与 `has_errors`；
- 结构化步骤模型（服务/span/filter 选择）；
- 漏斗持久化。

上述为本轮未二次源码验证的历史证据，开发前必须重新对照目标 SigNoz 版本确认。

#### 5.9.4 缺失与不一致（E1）

| 缺口 | 当前事实 | 影响 | 优先级 |
| --- | --- | --- | --- |
| 无保存/列表/详情 | 无持久化，steps 不写 URL | 漏斗不可复用/分享 | P1 |
| 步骤缺 `latency_pointer` | 只能按 filter 匹配 span | 无法表达“延迟发生在开始/结束” | P1 |
| 步骤缺 `has_errors` | 需要手写 `status:error` | 语义不如结构化模型清晰 | P1 |
| 无步间转化率面板 | 只有条形宽度与 conversion 字段 | 缺少专门的转化/流失分析 | P2 |
| 无最慢/错误 trace top N | 只有最近样本 | 无法快速定位异常链路 | P2 |
| 前端 60s vs 后端 25s | 后端先超时 | 用户看到非预期超时 | P1 |
| bootstrap 未传 `scope=trace` | 可能与列表页服务口径不同 | 默认步骤服务选择口径不一致 | P1 |
| 自由 DSL vs 结构化选择 | 用户需要手写 filter | 学习成本高 | P2 |
| 无显式样本排序说明 | 每步取最近 50 条（实现细节） | 用户可能误以为是代表性样本 | P2 |

#### 5.9.5 目标改造点

1. 统一 bootstrap 口径：`agentApi.breakdown(win, 'service', { scope: 'trace' })`，或明确使用 span 口径并在 UI 标注。
2. 统一超时：要么提高后端对 funnel 的专用超时（如 60s），要么前端改为 25s 并在 UI 提示缩小窗口/加 filter。
3. 增加漏斗保存/列表/详情，或至少把 steps + 窗口写入 URL。
4. 扩展步骤模型：`latency_pointer: start|end`、`has_errors`，同时保持对旧 `{name, filter}` 的兼容。
5. 增加步间转化率/流失面板、最慢 trace top N、错误 trace top N。
6. 明确样本排序与上限（每步 50 条）并在 UI 显示。
7. 与 SigNoz 版本对齐前，先确认 S1/H1 证据中的路由与步骤字段是否存在。

#### 5.9.6 验收与回归测试建议

1. **步骤语义**：构造 trace 满足步骤 1、2 但不满足 3，断言 count=[1,1,0]；conversion 保留 3 位。
2. **span 时间无序**：步骤 2 的 span 时间早于步骤 1，仍应计入第 2 步（当前按步骤顺序，不按时间）。
3. **上限**：mock 超过 50,000 trace、单步 500,000 span，断言 400 且错误文案明确。
4. **未知字段**：步骤 filter 使用未知字段，断言 400 且提示可选字段，不返回空结果。
5. **超时**：构造 30s 查询，按最终超时策略断言返回清晰错误（不会前端 60s 挂起）。
6. **bootstrap**：只有一个服务时默认步骤为 `service:X` → `service:X kind:llm`；两个服务时取 top 2。
7. **草稿/提交**：编辑步骤不触发请求；点运行才请求；未运行时显示“步骤已改动，点运行生效”。
8. **样本点击**：右侧样本链路点击进入 `/trace/:id`，trace_id 正确。
9. **空数据**：无 trace 时 total=0、conversion=0、页面显示空态而非假柱子。
10. **URL/持久化**（若实现）：刷新后 steps 与窗口可还原。

---

## 6. 后端 API 契约附录

### 6.1 通用约定（E1）

| 项 | 当前约定 | 位置 |
| --- | --- | --- |
| Base path | `/api/v1` | `server/internal/api/api.go` |
| 请求/响应 | JSON（CSV 导出除外）；错误体统一 `{"error":"..."}` | `api.go:851-869` |
| 成功状态 | `200`；创建/动作接口按实现返回 200/201 | 各 handler |
| 客户端错误 | `400`（参数/DSL/超限）、`404`（对象不存在） | 各 handler |
| 服务不可用 | `503`（无 store、依赖未配置） | 例如 `services_api.go` |
| 后端全局超时 | `/api/` 25s；`/api/v1/ai/` 180s | `api.go:235-244,427-444` |
| 时间窗解析 | `parseRange`：epoch ms、RFC3339、相对窗口（`1h/30m/1d/1w` 等） | `api.go:871-922` |
| 最大时间窗 | 90 天 | `api.go:915-920` |
| 时间对齐 | 相对窗口按整分钟；显式 from/to 也向下/向上对齐整分钟 | 见 §6.1.1 与 §10 |
| 步长 | `parseStep`：`60s`/`5m`/`1h` 或纯数字秒；非法 400 | `query.go:424-447` |
| 请求缓存 | 进程内 TTL 缓存，key 含路径 + 原始 query | `api.go:77-141` |
| 通用列表上限 | `limit` 最大 500（超过会被夹到 500） | `api.go:1034-1046` |

#### 6.1.1 `parseRange` 的实际行为与注释漂移（E1）

1. 相对窗口以“整分钟 + 1 分钟”的基准 `baseNow` 计算，避免两次请求因秒数不同导致计数变化。
2. `to`/`from` 支持：
   - epoch 毫秒；
   - RFC3339；
   - 相对窗口（`to=1d` 表示“1 天前”，`from=30d&to=1d` 表示 30 天窗口截止到 1 天前）。
3. **显式 from/to 也会被对齐**：
   - `from` 向下取整到整分钟；
   - `to` 若非整分钟，向上取整到下一分钟；
   - 这保证窗口最后一秒被包含，但与 `api.go:875` 注释“explicit epoch is left alone”冲突（见 §10）。
4. `from >= to` 返回 400；跨度 >90 天返回 400 并给出当前天数。

#### 6.1.2 `s.filter` 通用过滤参数（E1）

`server/internal/api/api.go:950-1064` 的 `filter(r)` 支持：

| 参数 | 语义 |
| --- | --- |
| `query` | 通用 DSL（traces 会先做字段白名单校验） |
| `field` + `value` | 精确匹配便捷写法；`op` 只允许 `eq` |
| `service/app/tool/model/kind/status/agent/env/namespace` | 直接等值过滤 |
| `trace_ids` | 逗号分隔的显式 trace 集合，最多 500 个 |
| `limit` | 1..500，超过 500 夹到 500 |
| `offset` | 偏移 |
| `order` / `desc` | 排序字段与方向（`desc=0` 表示升序） |
| `preview=1` | LLM 列表取输入/输出摘要（额外子查询） |
| `cursor` | 游标（logs 等） |
| `tenant` | 租户 |
| `raw=1` | 原始数据模式（由具体 handler 解释） |

> 注意：`filter(r)` 会解析 `query`，但 **traces 专用的一致性校验（`checkTraceFilterFields`）只在 `/api/v1/traces`、`/api/v1/traces/funnel` 与 `POST /api/v1/query {signal:'traces'}` 中执行**。其它路径若传入未知字段，仍可能被 `query.Parse` 静默降级为全文搜索（见 §7.4）。

> `env` 与 `namespace` 在上表中都是显式查询/过滤参数，不是全局环境门户开关；全局 UI 作用域只有 `namespace`（见 §2.3）。

### 6.2 APM 相关端点总表（E1）

| 方法 | 路径 | 主要参数 | 返回形状 | 缓存/超时 | 关键限制/备注 |
| --- | --- | --- | --- | --- | --- |
| GET | `/api/v1/overview` | `from,to,env,namespace,query,...` | `{overview,series,step_ms,by_model,by_kind,by_tool,by_status,problems}` | 5s | ≤24h trace 分位精确覆盖；>24h 直方图 |
| GET | `/api/v1/series` | `from,to,scope,step_ms,query,...` | `{series,step_ms}` | 5s | `step_ms` 60000..86400000；`scope=trace` 走 `SeriesTraces` |
| GET | `/api/v1/breakdown` | `from,to,field,scope,query,...` | `{field,rows}` | 5s | `field` 默认 `model`；`scope=trace` 走 `TracesBreakdown` limit 200 |
| GET | `/api/v1/traces` | `from,to,limit,offset,order,desc,query,...` | `{traces,total,limit,offset,next_cursor?}` | 无专用 | `limit` 最大 500；未知 DSL 字段 400 |
| GET | `/api/v1/traces/{id}` | `tenant?` | trace summary + spans + self_time_ms + bottleneck | 无 | 最多 5000 span；不存在 404 |
| GET | `/api/v1/spans` | `from,to,limit,offset,query,...` | `{spans,total,next_cursor?}` | 无专用 | span 级查询 |
| GET | `/api/v1/traces/distribution` | `from,to,query,...` | 延迟直方图桶 | 5s | Datadog 风格 log-scale 桶 |
| GET | `/api/v1/traces/funnel` | `from,to,steps=<JSON>` | `{steps,total,...}` | 无 | 2..8 步；50k trace/500k span 上限 |
| GET | `/api/v1/facets` | `scope=trace&fields=...&from,to,...` | `{facets,scope}` | 无 | 旧单字段分面；trace 8 维（SQLite） |
| POST | `/api/v1/facets` | body `{signal:'traces', from,to,filter,fields,limit}` | `{fields,stats}` | 无 | 多字段一次请求；Doris 少 `model/tool` |
| GET | `/api/v1/analytics` | `from,to,group_by,metric,query,...` | `{group_by,metric,rows}` | 无 | `group_by` 可逗号分隔两维 |
| GET | `/api/v1/errors/top` | `from,to,...` | 错误聚类 Top N | 无 | 供问题上下文/聚合使用 |
| GET | `/api/v1/exceptions` | `from,to,...` | `{clusters}` | 无 | 最多 20 cluster；补 sample span |
| GET | `/api/v1/problems` | `from,to,status,query,...` | `{problems}` | 无 | 最多 200；Store 只消费有限 filter |
| GET | `/api/v1/problems/{id}` | path id | `ProblemContext` | 8s（降级不缓存） | 回看窗口最多 3h |
| POST | `/api/v1/problems/{id}/ack` | — | 动作结果 | 无 | 问题动作 |
| POST | `/api/v1/problems/{id}/close` | — | 动作结果 | 无 | 问题动作 |
| POST | `/api/v1/problems/{id}/ignore` | — | 动作结果 | 无 | 问题动作 |
| POST | `/api/v1/problems/{id}/assign` | body | 动作结果 | 无 | 问题动作 |
| POST | `/api/v1/problems/{id}/comments` | body | 评论结果 | 无 | 问题备注 |
| GET | `/api/v1/servicemap` | `from,to,env,namespace,...` | `{from_ms,to_ms,nodes,edges,note}` | 20s | 节点来自 Breakdown；服务间边最近 30m 采样 |
| GET | `/api/v1/topology` | `from,to,...` | 另一套拓扑形状 | 无 | 窗口 >30m 收窄到 30m |
| GET | `/api/v1/services/{name}/metrics` | `from,to,apdex_t_ms` | 服务 KPI | 无 | 200k trace 上限；不存在 404 |
| GET | `/api/v1/services/{name}/calls` | `from,to,kind` | `{kind,rows,total}` | 无 | 200k span 上限；不存在返回 200 空 |
| GET | `/api/v1/service-types` | — | `{services}` | 无 | 服务类型配置 |
| POST | `/api/v1/service-types` | body | 配置结果 | 无 | 服务类型配置 |
| GET | `/api/v1/export/traces.csv` | `from,to,query,...` | CSV | 20s | 最多 1000 行；写审计 |
| POST | `/api/v1/query` | JSON（见 §6.3） | `rows|series|scalar` | 无专用 | 统一查询入口；支持 logs/metrics/traces/spans |

> `GET /api/v1/analytics` 的 `group_by` 支持一维或两维（逗号分隔），不同维度组合在 Store 中有不同实现；服务列表的 `service,model`、服务详情的 `name` 都依赖它。

### 6.3 `POST /api/v1/query` 详细契约（E1）

#### 6.3.1 请求字段

```json
{
  "signal": "traces",
  "from": 1760000000000,
  "to": 1760003600000,
  "filter": "service:api status:error",
  "groupBy": ["service"],
  "aggregations": [{"fn": "p95", "field": "duration_ms"}],
  "step": "60s",
  "limit": 50,
  "offset": 0,
  "order": "start_ms",
  "dir": "desc",
  "requestType": "rows",
  "having": {"field": "count", "op": ">=", "value": 10}
}
```

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `signal` | string | `logs | metrics | traces | spans`；其它 400 |
| `from` / `to` | int64 | ms epoch；`to <= from` 400 |
| `filter` | string | DSL；traces 会先校验字段白名单 |
| `groupBy` | string[] | traces：rows/scalar 拒绝；series 只允许 1 个 |
| `aggregations` | object[] | `{fn, field}`；traces series 只允许 1 个，字段仅 `duration_ms` |
| `step` | string | `60s`/`5m` 等；series 可空（空 = 整窗一桶） |
| `limit` | int | rows 默认 50，最大 500 |
| `offset` | int | rows 偏移，必须 >=0 |
| `order` / `dir` | string | 时间序 `asc|desc`，或列名 + `dir` |
| `requestType` | string | `rows|series|scalar`；省略时按 step/limit 推断 |
| `having` | object|null | 仅 traces series；`{field, op, value}` |
| `metrics` | string[] | 仅 `signal=spans` 使用 |
| `cursor` | string | logs 游标 |

#### 6.3.2 `requestType` 推断

当 `requestType` 为空时：

- 有 `limit` 且无 `groupBy` → `rows`；
- `step` 可解析且 >0 → `series`；
- 否则 → `scalar`。

#### 6.3.3 traces 三种响应

| `type` | 顶层字段 | 语义 |
| --- | --- | --- |
| `rows` | `rows`, `total`, `scores?`, `stats` | 链路行；`total` 为命中总数（不是当前页数量） |
| `series` | `series`（每条含分组与点数组）, `stats` | 分桶聚合；每桶点 `[bucketStartMs, value]` |
| `scalar` | `value`, `stats` | 整窗聚合值；与 series 各桶之和必须相等 |

`stats`：`{rowsScanned, durationMs, stepMs?}`。

#### 6.3.4 校验顺序与错误（traces）

1. JSON 解码失败 → 400。
2. `to <= from` → 400。
3. `parseStep` 非法 → 400。
4. `signal` 未知 → 400。
5. `requestType` 非法 → 400。
6. rows：
   - 有 `groupBy` → 400；
   - 有 `aggregations` → 400；
   - 有 `having` → 400；
   - `limit` 夹到最大 500；
   - `order` 非白名单 → 400。
7. series：
   - `groupBy` 多于 1 个或不在白名单 → 400；
   - 聚合多于 1 个、fn 不在白名单、field 不是 `duration_ms` → 400；
   - 桶数 >2000 → 400；
   - `having` 结构/操作符非法 → 400。
8. scalar：有 `groupBy` 或 `having` → 400。
9. 扫描超过 200,000 条 trace → 400，不静默截断。

#### 6.3.5 聚合与 having

- 可用聚合：`count`、`error_rate`、`p95`、`p99`、`avg`、`max`。
- `error_rate` = 错误链路数 / 命中链路数 × 100；错误链路仍以 `ErrorCount > 0` 判定。
- `having` 操作符：`> >= < <=`；对分组的整窗汇总值过滤，不是单桶过滤。
- `having` 过滤后，响应只包含满足条件的分组。

### 6.4 服务 API 错误与空语义（E1）

| 接口 | 场景 | 状态码 | 响应 | 备注 |
| --- | --- | --- | --- | --- |
| `/services/{name}/metrics` | 服务名空 | 400 | `{"error":...}` | 路径参数校验 |
| 同上 | 时间窗非法 | 400 | `{"error":...}` | `parseRange` |
| 同上 | `apdex_t_ms` 非法 | 400 | `{"error":...}` | 必须为正数（按实现校验） |
| 同上 | 服务全历史不存在 | 404 | `{"error":...}` | 按全历史判定 |
| 同上 | 服务存在但窗口无 trace | 200 | 全 0 | `total=0`；前端显示 `—` |
| 同上 | 扫描 >200,000 trace | 400 | `{"error":...}` | 要求缩小窗口 |
| 同上 | 无 store | 503 | `{"error":...}` | 进程未配置 store |
| `/services/{name}/calls` | 非法 `kind` | 400 | `{"error":...}` | 可选 external/db |
| 同上 | 服务不存在 | 200 | `rows:[]`, `total:0` | 不校验存在性 |
| 同上 | 扫描 >200,000 span | 400 | `{"error":...}` | 要求缩小窗口 |
| 同上 | 无 store | 503 | `{"error":...}` | 进程未配置 store |

### 6.5 Facets / 导出 / 批量（E1）

#### 6.5.1 GET vs POST facets

| 接口 | 请求 | 响应 | 维度 | 备注 |
| --- | --- | --- | --- | --- |
| `GET /api/v1/facets?scope=trace` | `fields` 逗号分隔、`from/to/query/...` | `{facets:[{field,items}],scope:'trace'}` | 未传 fields 时返回全部 8 维 | 旧单字段分面；`traces` 侧栏也在用 |
| `POST /api/v1/facets` | `{signal:'traces',from,to,filter,fields,limit}` | `{fields:[{name,values,otherCount,truncated}],stats}` | 请求指定字段；空则默认 | 多字段一次扫描 |

注意：

- `POST /facets` 的 `signal=logs` 与 `signal=traces` 是两套实现；错误文案仍写“可选 logs”，属于文案漂移（见 §10）。
- `fields` 上限 12；`limit` 默认 5（logs）或由 traces 实现决定；具体以 handler 为准。
- traces facet 计数是链路条数，不是 span 条数。
- Doris `TracesFacetsFields` 只保留 `service/status/namespace/env/agent/app` 六维；请求 `model/tool` 会被静默跳过。

#### 6.5.2 导出

`GET /api/v1/export/traces.csv`：

- 使用 `s.filter` 的参数；
- `limit` 固定 1000；
- 20 秒超时；超时返回 504/错误（实现为 `http.StatusGatewayTimeout`）；
- 写入审计 `action=export, target=traces.csv`，记录行数与查询串；
- CSV 列：`trace_id,start_time,service,agent,name,session_id,user_id,duration_ms,span_count,error_count,input_tokens,output_tokens,cost_usd,status,models,tools`。

批量动作（删除/导出等）走 `POST /api/v1/batch` 异步任务；前端在表格勾选后调用，失败原因就地显示（`BatchTools`）。

### 6.6 Problems / Exceptions API（E1）

| 接口 | 说明 | 当前限制 |
| --- | --- | --- |
| `GET /api/v1/problems` | 规则问题列表 | 最多 200；Store 只消费有限 filter；无分页 |
| `GET /api/v1/problems/{id}` | 诊断上下文 | 8s 缓存；降级不缓存；回看最多 3h |
| `POST /api/v1/problems/{id}/ack` | 确认 | 动作 |
| `POST /api/v1/problems/{id}/close` | 关闭 | 动作 |
| `POST /api/v1/problems/{id}/ignore` | 忽略 | 动作 |
| `POST /api/v1/problems/{id}/assign` | 分配 | 动作 |
| `POST /api/v1/problems/{id}/comments` | 评论/备注 | 动作 |
| `GET /api/v1/errors/top` | 错误聚类 Top N | 供聚合/上下文使用 |
| `GET /api/v1/exceptions` | 原始异常聚类 | 最多 20 cluster；含 sample span 与 stack |

`GET /api/v1/exceptions` 的堆栈字段兼容顺序：`error.stack` → `exception.stacktrace` → `stack` → `stacktrace`。

### 6.7 `/servicemap` 与 `/topology` 对照（E1）

| 项 | `GET /api/v1/servicemap` | `GET /api/v1/topology` |
| --- | --- | --- |
| 当前页面使用 | `/topology` | 无（旧/其他入口） |
| 缓存 | 20s | 无专用缓存 |
| 时间收窄 | 服务间边：窗口 >30m 只取最近 30m；节点/工具/模型为整窗 | 窗口 >30m 整体收窄到最近 30m |
| 节点来源 | `Breakdown(service/tool/model)` + 边兜底 | 从边聚合 |
| 服务间边 | 最新 300 条 trace 采样，最多 60 对 | 采样/聚合实现不同 |
| 边 p95/p99 | 无独立值；详情复用了被调方节点 p95 | 字段形状不同 |
| 响应 note | 有明确采样说明 | 以实际响应为准 |
| 失败语义 | `servicemap failed` 500 | 按实现 |

### 6.8 缓存与超时总表（E1）

| 路径/对象 | TTL | 说明 |
| --- | --- | --- |
| `respCache` | 进程内 | 64 项、单条 256 KiB、总量 48 MiB |
| `/overview` | 5s | key 含 RequestURI |
| `/series` | 5s | `scope=trace` 也走同一缓存 |
| `/breakdown` | 5s | `scope=trace` 也走同一缓存 |
| `/traces/distribution` | 5s | — |
| `/servicemap` | 20s | — |
| `problemContext` | 8s | 降级（ctx 错误）不缓存 |
| `rootcause` | 20s | 见 rootcause 相关 handler |
| `/api/` 全局 | 25s | `timeoutMiddleware` |
| `/api/v1/ai/` | 180s | 仅 AI 前缀 |
| `export/traces.csv` | 20s | 子 context 超时 |
| 链路探索器前端 | 30s | `apiFetch` timeoutMs |
| 漏斗前端 | 60s | 与后端 25s 冲突 |

**缓存注记**：`respCache` 以 `RequestURI` 字符串为 key，因此同一接口不同 query 参数分别缓存；带 `tenant` 等参数也会进入 key。缓存不包含每请求用户权限差异（团队视角过滤在 `filter()` 阶段完成，若用户权限不同但 URI 相同，需确认缓存 key 是否足够；这是 U1 安全/正确性风险，开发前应验证）。

---

## 7. 查询 DSL 与统一查询协议对比

### 7.1 当前过滤 DSL 语法（E1）

解析器：`server/internal/query/parser.go`。语法（文件头注释与实现一致）：

```text
or      := and ( "OR" and )*
and     := unary ( "AND"? unary )*
unary   := "-" unary | "(" or ")" | term
term    := field (":" | ":>" | ":>=" | ":<" | ":<=") value | quoted | word
```

支持能力：

| 能力 | 写法示例 | 说明 |
| --- | --- | --- |
| 等值 | `service:api` | 规范写法；traces 用冒号 + 裸值 |
| 否定 | `-status:error`、`NOT status:error` | `-` 与 `NOT` 等价处理 |
| 布尔 | `(service:a OR service:b) status:error` | AND 可省略；OR 必须大写（词法大小写不敏感） |
| 比较 | `duration:>2000`、`cost:<=0.01` | 支持 `:>` `:>=` `:<` `:<=` |
| 区间 | `@http.status_code:[400 TO 499]` | Datadog 风格区间 |
| 双引号 | `"退款"`、`name:"pay order"` | 单引号不是特殊语法 |
| 裸词 | `退款` | 全文搜索（trace 的 name/输入输出等由 Store 决定） |
| 属性 | `@http.status_code:500` | 转成 `attr.*` 子查询 |
| 评分 | `score:pass`、`score:accuracy:>=0.8` | 评估器名可选；pass=1、fail=0 |

注意：

- **单引号/等号不是 traces 的规范写法**：`service='api'` 会被当作全文，可能命中 0 行；`traceFilter.ts` 已明确提示“chips 表示不了”。
- `AND`/`OR`/`NOT` 词法上不区分大小写；字段名按 `canonical` 小写化。
- 解析器对未知字段默认降级为全文（见 §7.4）。

### 7.2 字段别名与 traces 白名单（E1）

`query.Parse` 的 `canonical` 映射（`parser.go:344-400`）：

| 规范字段 | 可用别名 |
| --- | --- |
| `service` | `service`, `svc` |
| `agent` | `agent` |
| `kind` | `kind`, `span.kind` |
| `model` | `model` |
| `tool` | `tool`, `tool.name` |
| `status` | `status` |
| `namespace` | `namespace`, `ns`, `sys`, `biz`, `domain` |
| `env` | `env`, `environment` |
| `tenant` | `tenant` |
| `team` | `team` |
| `user` | `user`, `user.id`, `enduser.id` |
| `session` | `session`, `session.id` |
| `trace` | `trace`, `trace_id` |
| `name` | `name` |
| `prompt` | `prompt`, `prompt.name` |
| `provider` | `provider`, `gen_ai.system` |
| `finish_reason` | `finish_reason` |
| `duration` | `duration`, `duration_ms`, `@duration` |
| `cost` | `cost`, `cost_usd`, `@cost` |
| `tokens` | `tokens`, `total_tokens`, `@tokens` |
| `score` | `score` |
| `text` | `text` |

`traceFilterFields`（`query_traces.go:106-117`）是 traces 的统一查询/列表/funnel 前置白名单：

`service, svc, agent, kind, span.kind, model, tool, tool.name, status, namespace, sys, biz, domain, env, environment, tenant, team, user, user.id, enduser.id, session, session.id, trace, trace_id, name, prompt, prompt.name, provider, gen_ai.system, finish_reason, duration, duration_ms, cost, cost_usd, tokens, total_tokens, score`。

**别名覆盖差异（E1）**：

- `ns` 在 `query.Parse` 中可用，但不在 `traceFilterFields` 中，因此 traces 端点使用 `ns:x` 会被 400 拒绝；`/spans` 等未经过该白名单的路径可能接受。
- `@*` 属性前缀不进入白名单，统一放行（按 span 的 EXISTS 子查询）。
- `POST /api/v1/facets {signal:'traces'}` 与 `GET /api/v1/facets?scope=trace` 直接调用 `query.Parse`，**未经过** `checkTraceFilterFields`；未知字段可能降级全文（见 §7.4）。

### 7.3 数值字段、比较符与属性（E1）

1. **数值字段**：`isNumericField` 只包含 `duration`、`cost`、`tokens` 三个规范字段（`parser.go:292-298`）。
2. **毫秒后缀**：数值字段的 value 会去掉 `ms` 后缀再解析为 float（如 `duration:>2000ms`）。
3. **属性数值**：`@attr` 的 value 如果是数字（或带 `ms` 后缀的数字），会同时记录字符串值与数值 `Num`，可用于比较。
4. **区间**：`[lo TO hi]` 属于 Datadog 区间语法，词法器会整体吃进一个 token。
5. **score**：`score:[评估器名:]操作符值`；操作符缺省等值；`pass`/`fail` 映射 1/0；数字用 float 解析。
6. **非法数值**：数值字段解析失败返回错误（400），不会降级成字符串比较。

### 7.4 未知字段与降级规则（E1，重点）

`query.Parse` 的设计是：未知 `foo:bar` 会退化为全文搜索，而不是报错。原因是同一套 DSL 同时服务日志/指标/多种 Store。

当前各入口的防护状态：

| 入口 | 是否先做字段白名单 | 未知字段行为 |
| --- | --- | --- |
| `GET /api/v1/traces?query=...` | 是（`checkTraceFilterFields`） | 400 |
| `POST /api/v1/query {signal:'traces'}` rows/series/scalar | 是（`traceFilter`） | 400 |
| `GET /api/v1/traces/funnel` | 是（每步 `checkTraceFilterFields`） | 400 |
| `GET /api/v1/facets?scope=trace` | 否 | 可能降级全文 |
| `POST /api/v1/facets {signal:'traces'}` | 否（`handleTracesFacets` 直接 `query.Parse`） | 可能降级全文 |
| `GET /api/v1/servicemap`、`/series`、`/breakdown`、`/overview` | 否（统一走 `s.filter`） | 可能降级全文 |

**结论**：不能在所有 traces 相关入口上宣称“未知字段必然 400”。开发阶段必须统一策略：

- 对 traces 语义的接口一律先做字段白名单；
- 或在响应/UI 中明确提示“该条件被当作全文搜索”，避免“看起来成功、数字不对”。

### 7.5 当前统一查询信封与 SigNoz v5 对比（E1 + S1）

#### 7.5.1 当前信封能力

| 能力 | 当前状态 | 证据 |
| --- | --- | --- |
| 单查询 | 支持（一次请求一个查询） | `queryRequest` |
| 多查询 | 不支持 | — |
| 公式（多条查询运算） | 不支持 | — |
| Trace operator | 不支持 | — |
| PromQL 信封 | 不支持（`signal=metrics` 把 filter 当 PromQL 发往外部源） | `query.go:37-40` |
| ClickHouse SQL 信封 | 不支持 | — |
| rows/series/scalar | 支持（traces） | `query_traces.go` |
| 分组聚合 | series 仅单 groupBy + 单聚合 | `query_traces.go:465-515` |
| having | 仅 series | `query_traces.go` |
| 过滤 DSL | 支持 AND/OR/NOT/比较/属性/score | `parser.go` |
| 分位 | 最近秩（精确，短窗口） | `query_traces.go:799-818` |
| 排序 | rows 支持白名单列排序 | `query_traces.go:358-392` |
| 分页 | rows offset；logs cursor | `query.go` |
| 响应 stats | `rowsScanned/durationMs/stepMs` | `query.go:65-69` |

#### 7.5.2 SigNoz v5 `CompositeQuery`（S1，未二次源码验证）

仓库存档证据：

- `docs/reference/signoz/A-logs-traces.md:559-628`：主查询走 `POST /api/v5/query_range`，请求为 `CompositeQuery`，包含 `builder_query`、`builder_formula`、`builder_trace_operator`、`promql`、`clickhouse_sql` 等。
- `docs/reference/signoz/C-foundation.md:424-456`：v5 查询信封、过滤表达式、多查询模型。

源码级对齐的协议差距：

1. **查询数量**：SigNoz 支持多查询组合；当前一次只能一个。
2. **公式**：SigNoz 支持 `builder_formula` 做指标运算；当前只能前端拼多个请求。
3. **trace operator**：SigNoz 有专门的 `builder_trace_operator`；当前用普通 filter + groupBy 近似。
4. **原生查询**：SigNoz 有 PromQL/ClickHouse SQL 子查询；当前 traces 没有原生查询信封。
5. **响应结构**：SigNoz 多查询结果数组；当前是单一 `type/rows/series/value`。
6. **面板查询模型**：SigNoz 仪表盘面板直接消费 CompositeQuery；当前页面各自发专用接口。

#### 7.5.3 对齐策略（只写规格）

建议分两层，避免一次性推翻现有契约：

**层 1：保持 `/api/v1/query` 稳定，先补齐语义**

- 在现有信封上增加：多查询数组（可选）、公式、trace operator、跨查询结果引用；
- 或新增 `/api/v5/query_range` 适配器，把 `CompositeQuery` 的常用子集翻译为现有 `queryRequest`；
- 任何不支持的 query type 必须 400 并列出支持项，不返回空结果。

**层 2：页面逐步改用统一协议**

- `/traces` 探索器、`/apps/:name`、`/topology` 优先迁移到同一查询模型；
- 保留专用聚合端点用于固定 KPI/可缓存场景，但必须复用同一口径函数；
- 在响应中回传 `source`（span / trace / rollup / raw）与 `actualFrom/actualTo`（是否 clamp），让前端可显示降级信息。

#### 7.5.4 协议层验收

1. 同一 filter 经 rows/series/scalar 返回一致命中数。
2. 多查询/公式结果可引用子查询；不支持的组合 400。
3. 未知字段在所有 traces 入口均 400，或统一返回“降级为全文”的显式标记（不能静默）。
4. 过滤语法在所有入口一致（`/traces`、`/traces/funnel`、facets、servicemap）。
5. 响应中带 `source`/`actualFrom`/`actualTo`（若实现），前端可验证降级。
6. 排序/分页/limit 的边界与错误文案稳定。

### 7.6 DSL 与协议测试清单（E1）

已有相关测试文件（`server/internal/query/parser_test.go`、`server/internal/api/query_test.go`、`query_traces_test.go`、`funnel_api_test.go`、`facets_test.go`、`facets_fields_test.go`）需要覆盖：

1. 字段别名：`svc`、`span.kind`、`tool.name`、`namespace/sys/biz/domain`、`user.id`、`session.id`、`trace_id`、`gen_ai.system`。
2. 布尔：`AND`/`OR`/`NOT`/`-`/括号；同字段 OR 折叠为 IN。
3. 比较：`duration:>2000`、`duration:>2000ms`、`cost:<=0.01`、`tokens:>=100`、`@http.status_code:[400 TO 499]`。
4. score：`score:pass`、`score:fail`、`score:accuracy:>=0.8`、非法 score 值报错。
5. 未知字段：`/traces`、`/query`、funnel 均 400；`/facets` 至少记录当前行为，开发后统一。
6. 单引号/等号：`service='api'` 的当前降级行为固化为测试或改为支持等号语法（需产品决策）。
7. 空 filter、空白、过多括号、未闭合引号、超长表达式。
8. 非法数值：`duration:abc` 400。
9. 属性注入/转义：带引号、反斜杠、`%`、`_` 的属性值不会破坏 SQL。
10. `order`/`dir` 白名单与非法值 400。

---

## 8. 存储、Schema、Rollup、缓存、护栏与 SQLite/Doris 差异

### 8.1 SQLite Schema 与索引（E1）

位置：`server/internal/store/sqlite/schema.go:13-100`。

#### 8.1.1 核心表

| 表 | 主键/唯一键 | 作用 | 备注 |
| --- | --- | --- | --- |
| `spans` | `id` 自增；唯一索引 `ux_spans_id(trace_id, span_id)` | Span 明细，append-only | JSON `attrs`/`events`；preview 截断 |
| `traces` | `trace_id` 主键 | 链路汇总（root service、duration、errors、tokens、cost、models/tools、kind_mask 等） | 写入时增量汇总，不靠查询时聚合 |
| `sessions` | `(tenant, session_id)` | 会话汇总 | 跨 trace 对象 |
| `rollup_minute` | — | rollup 水位/元数据 | `rollup_min_seen` 等 |
| `metrics_1m` | bucket + 维度 | Span 口径 1 分钟 rollup | 含 16 桶直方图 |
| `trace_1m` | bucket + 维度 | Trace 口径 1 分钟 rollup | 维度较少（无 agent/app/model 等） |
| `tool_1m` | bucket + tool | 工具维度 rollup | 仅 tenant/env/tool 等 |
| `error_1m` | bucket + 维度 | 错误聚类 rollup | — |
| `edge_1m` | bucket + 边 | service→tool/model 预聚合边 | `/servicemap` 使用 |
| `problems` | id | 规则问题 | analyzer 产出 |

#### 8.1.2 关键索引

- `ix_spans_start(start_ms)`
- `ix_spans_app(app, start_ms)`、`ix_spans_namespace(namespace, start_ms)`
- `ix_spans_trace(trace_id)`、`ix_spans_trace_kind(trace_id, tenant, kind, start_ms DESC)`、`ix_spans_trace_tool(trace_id, tenant, tool_name, start_ms DESC)`
- `ix_spans_session(session_id)`、`ix_spans_service(service, start_ms)`、`ix_spans_kind(kind, start_ms)`、`ix_spans_model(model, start_ms)`、`ix_spans_ingested(ingested_ms)`
- 部分索引 `ix_spans_errors(status, start_ms) WHERE status='error'`（错误聚类专用）
- `traces` 上有 `start_ms`/`session`/`status` 等索引，并针对 `kind_mask` 做过滤优化

### 8.2 Doris Schema 与索引（E1）

位置：`server/internal/store/doris/schema/001_core.sql`。

| 表 | 唯一键 | 分区/分布 | 备注 |
| --- | --- | --- | --- |
| `spans` | `(tenant, trace_id, span_id, start_ms)` | `PARTITION BY RANGE(start_ms)`；`HASH(trace_id) BUCKETS 8` | MoW；`attrs` 为 VARIANT；带 inverted/NGRAM 索引 |
| `traces` | `(tenant, trace_id)` | `HASH(trace_id) BUCKETS 8` | MoW；`is_root`、`models`、`tools` 等 |
| `sessions` | `(tenant, session_id)` | HASH | — |
| `metrics_1m` / `trace_1m` / `tool_1m` / `error_1m` / `edge_1m` | 各聚合键 | — | 1 分钟 rollup |
| `problems` | id | — | 规则问题 |

注意：Doris 的 `spans` 唯一键包含 `start_ms`，而 SQLite 的唯一键是 `(trace_id, span_id)`；两者的重复写入/乱序更新语义不同，跨存储迁移时必须验证同 span 更新行为。

### 8.3 时间窗边界差异（E1，P0）

| 存储 | `whereSpans` / `whereTraces` 谓词 | 语义 |
| --- | --- | --- |
| SQLite | `end_ms >= from AND start_ms <= to` | 与窗口有交集的 trace/span 都算（含窗口起点前开始、窗口末尾后结束） |
| Doris | `start_ms >= from AND start_ms < to` | 只算在窗口内开始的 trace/span；窗口前开始的不算，`to` 为开区间 |

影响：

1. **同一查询在 SQLite 与 Doris 上命中数可能不同**，尤其是长链路跨窗口边界时。
2. 当前 `/traces` 查询、`/services/{name}/metrics`、`/breakdown`、`/overview`、`/servicemap`、`/traces/funnel` 都可能受影响。
3. §5.3.3 中 `query_traces.go` 的“桶边界夹取”假设 Store 使用 SQLite 的交集语义；在 Doris 上该假设不成立，可能导致“各桶之和 = scalar”的对账逻辑与 Doris 结果不一致。
4. 开发前必须先确定唯一语义（建议统一为交集语义，或明确“按 start_ms 归属”），再同步修改两个 Store 与所有测试。

### 8.4 过滤能力与字段支持差异（E1）

#### 8.4.1 复杂过滤

| 能力 | SQLite | Doris |
| --- | --- | --- |
| 简单字段等值/IN | 支持 | 支持（受 `unsupportedFilter` 限制） |
| OR / NOT / 复杂 Expr | 支持 | `unsupportedFilter` 拒绝 `Expr`（`doris/where.go:257-265`）并返回错误 |
| score 过滤 | 支持 | `unsupportedFilter` 拒绝 score |
| `@attr` 属性子查询 | 支持 | 支持（需确认各查询路径） |
| 数值阈值 | 支持 | 部分 rollup 路径回退明细；`SpanSeries` 等明确报错 |

#### 8.4.2 Trace Breakdown 维度

| 维度 | SQLite `TracesBreakdown` | Doris `TracesBreakdown` |
| --- | --- | --- |
| `service` | rollup + ≤24h 精确 P95 | rollup + ≤24h 精确 P95 |
| `env` | rollup + ≤24h 精确 P95 | rollup + ≤24h 精确 P95 |
| `status` | rollup + ≤24h 精确 P95 | rollup + ≤24h 精确 P95 |
| `tenant` | rollup + ≤24h 精确 P95 | rollup + ≤24h 精确 P95 |
| `namespace` | 明细（无 24h clamp；P95 占位 0） | rollup（若可用）+ ≤24h 精确 P95 |
| `app` | 明细（无 24h clamp）+ ≤24h 精确 P95 | 明细，clamp 24h + ≤24h 精确 P95 |
| `agent` | **不支持**（返回 unsupported） | 明细，clamp 24h + ≤24h 精确 P95 |
| `model` | 不支持 | 不支持（`bdTraceCols` 无 model） |

> 以上是当前实现的直接差异；`/apps` 只请求 `service`，但 `/breakdown` 是通用接口，调用方传入不同维度会看到不同能力。

#### 8.4.3 Facets 维度

| 存储 | `TracesFacetsFields` 支持维度 |
| --- | --- |
| SQLite | `service, namespace, app, agent, env, status, model, tool`（8 维） |
| Doris | `service, status, namespace, env, agent, app`（6 维）；`model/tool` 被跳过 |

#### 8.4.4 Problems 过滤

| 存储 | `Problems` 消费的 Filter 字段 |
| --- | --- |
| SQLite | `tenant, status, service, last_ms, to` |
| Doris | `tenant, status, service, last_ms, Text` |

显式 filter 中的 `env/namespace/app/agent/team` 等未消费，属于过滤条件静默失效风险。

### 8.5 Rollup、直方图与分位（E1）

#### 8.5.1 通用直方图

- 16 桶，边界：`25, 50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600, 51200, 102400, 204800, 409600` ms（`sqlite/rollup.go:18-35`）。
- `pctFromHist`：线性插值（`sqlite/rollup.go:631-670`）；在宽桶（如 2.5s~5s）内可能算出超过真实最大值的 P95（源码注释已给出 5s → 6240ms 的例子）。
- `clampRaw`：把超长窗口截到最近 N 小时（`sqlite/rollup.go:672-677`）。

#### 8.5.2 SQLite 路径

| 方法 | 策略 | 窗口/降级 | 分位算法 |
| --- | --- | --- | --- |
| `Series`（Span） | rollup 优先，回退 raw（clamp 6h） | 6h | 直方图插值 |
| `Overview` | rollup 优先，回退 raw（clamp 31d）；≤24h 用 traces 明细覆盖 p50/p95/p99 | 31d；24h 精确覆盖 | ≤24h 最近秩；>24h 直方图 |
| `Breakdown`（Span） | rollup 优先，回退 raw（clamp 6h）；≤24h `exactP95` 覆盖 | 6h；24h 精确覆盖 | ≤24h 最近秩；>24h 直方图 |
| `TracesBreakdown` | `trace_1m` rollup；`namespace`/`app` 走明细；≤24h `exactP95Traces` 覆盖（支持 service/env/status/tenant/app） | 见上 | ≤24h 最近秩；>24h 直方图/占位 |
| `SeriesTraces` | traces 明细 + `ROW_NUMBER()`（`clampRaw 6h`，最小步长 60s） | 6h | 最近秩（精确） |
| `exactP95Traces` | `ROW_NUMBER()` | 调用方 clamp 24h | 最近秩 |

#### 8.5.3 Doris 路径

| 方法 | 策略 | 窗口/降级 | 分位算法 |
| --- | --- | --- | --- |
| `Overview` | rollup；不适用则明细（`overviewDetailCap=31d`）；≤24h `tracePercentiles` 覆盖 | 31d；24h 精确覆盖 | ≤24h 最近秩；>24h `pctFromHist` |
| `Series`（Span） | `metrics_1m` + 尾部明细（tail cap 24h）；回退明细 clamp 6h | 6h | 直方图插值 |
| `SeriesTraces` | `trace_1m` + 尾部明细（tail cap 24h）；回退明细 clamp 6h（`seriesDetailCap`） | 6h | **rollup 路径用 `pctFromHist` 插值** |
| `TracesBreakdown` | `trace_1m`（app/agent 走明细）；≤24h `bdExactP95Traces` 覆盖 | app/agent clamp 24h；24h 精确覆盖 | ≤24h 最近秩；>24h 直方图 |
| `tracePercentiles` | `ROW_NUMBER()` | 调用方 24h | 最近秩 |

**跨存储分位差异（P0）**：

- SQLite `SeriesTraces` 始终用明细最近秩；Doris `SeriesTraces` 在 rollup 覆盖时用 16 桶直方图插值。相同请求在两个 Store 上可能返回不同 P50/P95/P99。
- Doris `TracesBreakdown` 的 `app/agent` 明细窗口上限 24h；SQLite `namespace/app` 明细没有 24h clamp（但 P95 精确覆盖只到 24h）。
- 因此任何“数值一致”验收都必须分别固定 SQLite/Doris 的预期值，或先统一算法。

### 8.6 写入与归属语义（E1）

1. **Span 写入**：OTLP HTTP / Native ingest / Selftest → `server/internal/ingest` 解析 → Store。
2. **Trace 汇总**：写入时增量更新 `traces` 行：
   - root span 决定 `traces.service`（SQLite `sqlite.go:150`；Doris `insert.go:262` 附近）；
   - 子 span 累加 span_count/error_count/tokens/cost/models/tools；
   - `kind_mask` 由链路内 span 类型聚合。
3. **语义后果**：跨服务链路的下游服务如果不是 root，将不会作为 `traces.service` 出现；`/apps`、`/services/{name}/metrics`、`/traces` 的 `service` 过滤都可能不包含该链路。Span 级查询（`/spans`、`/services/{name}/calls`、funnel）则按 span 的 `service` 过滤，能命中下游服务。
4. **验收要求**：必须构造 A→B 跨服务链路，分别验证 trace 口径与 span 口径；不要假设两者自动一致。

### 8.7 查询护栏与上限（E1）

| 对象 | 上限 | 行为 |
| --- | --- | --- |
| traces rows | 默认 50，最大 500 | limit 超过 500 夹到 500 |
| traces series/scalar 扫描 | 200,000 trace | 超限 400，不截断 |
| traces series 桶数 | 2000 | 超限 400 |
| trace detail | 5000 span | 超出截断并提示（summary.span_count 为真实总数） |
| service metrics | 200,000 trace | 超限 400 |
| service calls | 200,000 span | 超限 400 |
| funnel | 50,000 trace；单步 500,000 span；每步 50 样本 | 超限 400 |
| export CSV | 1000 行、20s | 超时/错误 |
| `/series` step_ms | 60000..86400000 | 越界 400 |
| 通用时间窗 | 90 天 | 越界 400 |
| 通用 list limit | 500 | 夹到 500 |
| `trace_ids` | 500 个 | 多余被忽略 |
| 内存响应缓存 | 64 项 / 256 KiB / 48 MiB | 超限不缓存或淘汰 |

### 8.8 缓存与一致性（E1）

- 所有 `cachedResponse` 以请求 URI 为 key，5s/20s TTL；写入后才失效。
- 问题详情 `problemctx` 8s；降级不缓存。
- `ensureRollup(ctx, f.ToMs)` 会在查询时推进 rollup（有界）；`rollupFresh` 用于判断最近一分钟是否已覆盖。
- 长窗口回退明细时用 `clampRaw` 截断；当前 API 响应没有统一的 `actualFrom/actualTo` 字段，前端无法自动知道曲线/指标被截断（部分页面文案自行说明）。这是与 SigNoz（按查询返回实际时间范围）的差距。

### 8.9 存储层对齐清单

1. 统一 SQLite/Doris 时间窗谓词（交集 vs start_ms）。
2. 统一 `SeriesTraces` 分位算法（最近秩 vs 直方图），或 API 返回 `percentile_method: exact|histogram`。
3. 统一 `TracesBreakdown` 支持维度与窗口上限（`agent`、`namespace`、`app`）。
4. 补齐 Doris facets 的 `model`/`tool`，或显式返回不支持字段。
5. 让 `Problems` 真正消费显式 filter 中的 env/namespace/app/agent/team，或对不支持字段 400。
6. 在响应中返回 `source`、`actualFrom`、`actualTo`、`percentileMethod`，供前端与测试验证。
7. 为跨存储一致写契约测试：同一 fixture 在 SQLite 与 Doris 上运行同一请求，比较命中数、分位、分组与错误码。

---

## 9. 跨页面契约、URL 状态与联动

### 9.1 时间窗契约总表（E1）

| 页面 | 时间窗来源 | 是否写 URL | 页内可改 | 固定/失配风险 |
| --- | --- | --- | --- | --- |
| `/apps` | `useGlobalWin('6h')` | 由顶栏全局管理 | 否 | 无 |
| `/apps/:name` | `useGlobalWin('6h')` | 由顶栏全局管理 | 否 | 无 |
| `/traces` | `useGlobalWin('6h')` + pinned `from/to` | 是（`from/to/win`） | 是（切换后 pin；可恢复跟随） | 第 2 页起固定；外部链接 `win=` 与顶栏可能不同步 |
| `/trace/:id` | 无（按 trace id 取全量） | 否 | — | 属性搜索跳转丢失 pinned 窗口 |
| `/problems` | 本地 `useUrlState({win:'6h'})` | 是（`win`） | **当前否**（`TimeRange` 不渲染） | 与顶栏全局窗口不同步 |
| `/problems/:id` | 问题自身 `FirstMs..LastMs`（最多回看 3h） | 否 | — | 与列表窗口无直接关系，需 UI 说明 |
| `/problems/compare` | 固定对比档位 | 否 | — | 无 ids 时窗口档位与列表窗口无关 |
| `/topology` | 本地 `useUrlState({win:'6h'})` | 是（`win`） | **否**（`TimeRange` 未渲染） | 与顶栏全局窗口不同步；`setWin` 未使用 |
| `/traces/funnel` | `useGlobalWin('6h')` | 由顶栏全局管理 | 否 | bootstrap 与查询都读同一 `win` |

**关键差异**：

1. `/apps`、`/apps/:name`、`/traces`、`/traces/funnel` 使用全局窗口；`/problems`、`/topology` 使用页面自己的 `win` 状态，且当前没有可编辑控件。
2. `/problems` 与 `/topology` 即使 URL 里已有 `win=6h`，顶栏切换不会自动改变它们；反过来也一样。这是跨页交互不一致，需要在开发阶段确定是否统一改为 `useGlobalWin`。
3. `/problems/:id` 使用问题自身时间范围；这与其列表页窗口不同是合理的，但必须在页面上显示实际区间。

### 9.2 跨页跳转矩阵（E1）

| 起点 | 触发 | 目标 | 参数/口径问题 |
| --- | --- | --- | --- |
| `/apps` | 行/服务名 | `/apps/:name?type=llm|standard` | `type` 仅归属/LLM 深链；不带时间窗（跟随全局） |
| `/apps` | LLM 徽标 | `/llm/apps?service=<name>` | 服务名 URL 编码 |
| `/apps/:name` | 头部“链路” | `/traces?panel=table&filter=service:<name>` | traces filter 用裸值冒号；不传时间窗（跟随全局） |
| `/apps/:name` | 头部“日志” | `/logs?filter=service='<name>'` | 日志用单引号等值语法，与 traces 不同 |
| `/apps/:name` | 头部“LLM 应用” | `/llm/apps?service=<name>` | — |
| `/apps/:name` | 旧 `?tab=logs|traces|llm` | 对应页面 | 自动 `replace` 跳转，避免历史栈污染 |
| `/traces` | 表格行双击/list 卡片 | `/trace/:id` | — |
| `/traces` | 表格行单击 | TracePeek（页面内） | 不是详情页；无 URL 权限 |
| `/traces` | 时序桶点击 | 当前页 pinned `from/to` | 写 URL，可恢复跟随；改变过滤会重置 page |
| `/traces` | 火焰图选择 | 当前页 `trace=` | 仅选中，不跳详情 |
| `/trace/:id` | Alt+点击属性 | `/traces?filter=...&win=6h` | 写死 `win=6h`，丢弃 pinned 窗口；`filter` 语法需展开属性值 |
| `/topology` | 打开服务 | `/apps/:name`（由组件实现） | 服务页跟随全局窗口，而拓扑用本地 win；窗口可能不一致 |
| `/topology` | 打开链路 | `/traces?win=...&query=...` | `query` 为旧兼容参数；`win` 由 `useGlobalWin` 读取，需验证 |
| `/traces/funnel` | 样本链路 | `/trace/:id` | 不携带漏斗窗口/步骤 |
| `/problems` | 行 | `/problems/:id` | — |
| `/problems` | 多选对比 | `/problems/compare?ids=a,b` | 需 >=2 个 |
| `/problems` | 窗口对比 | `/problems/compare` | 无 ids 的窗口对比模式 |

**参数语义不统一的重点**：

- 服务过滤：traces 用 `service:<name>`，日志用 `service='<name>'`；跨页跳转已经分别处理，但用户手工拼接 URL 容易出错。
- 时间窗：traces 主状态是 `filter/from/to`；topology 仍发 `win/query`。应统一为 `filter/from/to` 或在 `/traces` 明确兼容并测试。
- 窗口上下文丢失：`/trace/:id` 属性搜索、`/topology` 打开服务/链路、`/traces/funnel` 样本跳转都不携带原窗口或只带 `win`。

### 9.3 Pinning 与对齐规则（E1）

1. **全局窗口**：顶栏读取 `useGlobalWin`；相对窗口按整分钟对齐（`parseRange`）。
2. **`/traces` pinned 窗口**：
   - URL 同时存在 `from/to` 且 `to > from` 时生效；
   - 第 2 页起如果没有 pinned，前端会主动固定当前窗口，避免翻页时新数据插入造成重复/漏行；
   - 改变 filter/step/group 时重置 page；
   - 时序桶点击写入 `from/to`，恢复跟随需清除参数。
3. **`/api/v1/query` 与 GET 接口的对齐差异**：
   - `POST /api/v1/query` 直接使用请求体 `from/to`，不做整分钟对齐；
   - GET 接口走 `parseRange`，显式 `from/to` 会被对齐到整分钟；
   - 因此同一 pinned 窗口经 `/query` 与 `/series` 查询，边界可能差最多 1 分钟（U1 验收项）。
4. **`/problems/:id` 回看窗口**：自动裁到最多 3h，±5m，且 `to <= now`；不应与列表窗口混淆。

### 9.4 刷新、分享、后退行为矩阵（E1）

| 页面/状态 | 刷新后 | 分享给他人 | 浏览器后退 |
| --- | --- | --- | --- |
| `/apps` 搜索/排序/类型 | 保留（URL） | 保留 | 正常 |
| `/apps` 滚动位置 | 不保留 | — | — |
| `/apps/:name` tab | 保留（`?tab=`） | 保留 | 正常 |
| `/traces` panel/filter/cols/sort/group/step/page/size | 保留（URL） | 保留 | 正常 |
| `/traces` 聚合 having | 保留（URL） | 保留 | 正常 |
| `/traces` live | 保留（`live=1`） | 保留 | 正常 |
| `/traces` TracePeek | 不保留（本地 state） | 不保留 | — |
| `/trace/:id` 主视图 `view` | **丢失，回瀑布** | **丢失** | 不生效 |
| `/trace/:id` spanTab/span/focus | 保留（URL） | 保留 | 正常 |
| `/trace/:id` 折叠/缩放/搜索/选中 | 不保留 | — | — |
| `/problems` 筛选/关键字/all | 保留（URL） | 保留 | 正常 |
| `/problems` 时间窗 | 保留 `win`，但无控件可改 | 保留 | 正常 |
| `/problems/:id` 评论/操作 | 不保留（请求重取） | — | — |
| `/topology` 窗口/namespace | 保留（URL） | 保留 | 正常 |
| `/topology` 选中节点/缩放 | 不保留 | — | — |
| `/traces/funnel` steps | **不保留（不写 URL）** | **不能分享** | 丢失 |
| `/traces/funnel` 选中步骤 | 不保留 | — | — |

### 9.5 残留/冲突状态（E1）

1. `/apps` 的 `activeId`：URL 可写，无消费者。
2. `/topology` 的 `setWin`：声明未使用；无页内时间控件。
3. `/problems` 的 `<TimeRange>`：调用存在但默认不渲染。
4. `/trace/:id` 的 `view`：本地 state，与 `spanTab` 的 URL 行为不一致。
5. `/traces/funnel` 的 `draft`/`submitted`：本地 state，steps 不写 URL。
6. `/traces` 的 `win` 兼容参数：需确认与顶栏全局窗口的优先级。
7. `/topology` 的 `openTraces`：向 `/traces` 传递 `win` + `query`，与主状态 `filter/from/to` 不一致。

### 9.6 跨页验收测试矩阵

1. **全局窗口同步**：在顶栏切 1h→24h，`/apps`、`/apps/:name`、`/traces`（未 pinned）、`/traces/funnel` 应同步；`/problems`、`/topology` 当前不会同步，需按最终设计断言。
2. **pinned 窗口**：`/traces` 时序桶下钻后刷新/分享，`from/to` 保留；返回全局跟随可清除。
3. **跨页过滤**：从服务详情跳 `/traces`，应看到 `service:<name>` 过滤且命中与详情 KPI 同口径；从服务详情跳日志，单引号语法生效。
4. **拓扑联动**：从拓扑打开服务/链路，目标页窗口与筛选符合最终契约（当前存在丢窗口风险）。
5. **属性搜索联动**：从 trace 详情 Alt+点击属性跳 `/traces`，filter 可解析且保留原窗口（改造后）。
6. **漏斗分享**：若实现 URL/持久化，刷新与分享可还原 steps 和窗口。
7. **刷新不丢失视图**：`/trace/:id?view=stats` 刷新后仍为 stats（改造后）。
8. **非法参数回落**：所有页面的非法 `panel/type/dir/scope/tab/spanTab` 行为统一且有测试。

---

## 10. 已知代码/文档漂移与历史审计纠错

### 10.1 漂移与缺陷清单（E1，除特别标注外）

> 本表是开发前必须处理的“事实纠错清单”，不是全部都是 bug；有些是注释/文案/文档漂移，有些是真实行为缺陷，有些需要运行时验证。优先级以 §11 为准。

| ID | 类型 | 位置 | 事实 | 影响与处理 |
| --- | --- | --- | --- | --- |
| D-01 | 注释漂移 | `server/internal/api/api.go:785-786` | 注释称 traces 未接入统一查询、返回 501；实际已接入 `handleQuery` 并支持 rows/series/scalar | 更新注释，避免误导 |
| D-02 | 文案/实现不一致 | `useServiceApm.ts:37`、`ServiceCallsPanel.tsx:4,27-28,69`、`services_api.go:391-422` | 前端写 DB target 是 `db.namespace`，后端实际取 `db.system` | P0：统一文案/字段，补测试 |
| D-03 | 逻辑缺陷 | `src/pages/trace.tsx:31-42` | `displayKind` 只用 `db.namespace` 判断 db/cache；只上报 `db.system` 的 span 会显示为 internal | P0：改读 `db.system` 并兼容 `db.namespace` |
| D-04 | 注释漂移 | `src/components/services/ServiceTable.tsx:15` | 注释称“行点击 = 右侧抽屉”，实际整行跳详情 | 修正注释 |
| D-05 | 残留状态 | `src/pages/apps.tsx:36` | `activeId` 写入 URL 但无消费者 | 移除或实现 |
| D-06 | 前后端字段不一致 | `ApmTraceExplorer.tsx:55`、`facets.go:262-263`、`doris/read_ops.go:235,265-303` | 前端 facets 漏 `tool`；Doris 只支持 6 维，跳过 `model/tool` | P0：补齐或显式报错 |
| D-07 | 文案/阈值漂移 | `analyzer/analyzer.go:233-234` | Rule 4 条件为 `ErrorRate >= 8`，cause 文案写“超过 10% 阈值” | P1：统一阈值/文案 |
| D-08 | 文案/窗口漂移 | `analyzer/analyzer.go:198-205`、`:41-43` | 成本规则标题写“10 分钟窗口”，实际 `window=30m` | P1：改文案或窗口 |
| D-09 | 控件不渲染 | `src/pages/problems.tsx:59`、`src/ui.tsx:215-220` | 源码调用 `<TimeRange>`，但默认 `editable=false` 直接不渲染 | 纠正旧审计“页内有时间控件”的说法；改为全局或显式 editable |
| D-10 | 控件缺失/死代码 | `src/pages/topology.tsx:20-22` | 无页内 `TimeRange`，`setWin` 未使用 | 纠正旧审计“拓扑有页内 TimeRange”的说法 |
| D-11 | 前后端能力不闭环 | `exceptions.go:36-43`、前端路由 | `/api/v1/exceptions` 存在，但前端没有独立页面直接消费，只在 problem detail 用 `ctx.exceptions` | P0：补入口或合并 API |
| D-12 | URL 状态缺陷 | `src/pages/trace.tsx:270` | 主视图 `view` 是本地 `useState`，不写 URL | P1：写 URL |
| D-13 | 过滤未生效 | `useServiceApm.ts:60-66`、`services_api.go:259,289` | 前端传 `namespace`，后端 `store.Filter` 未应用 | P0：补 Filter 字段与测试 |
| D-14 | 注释/实现不一致 | `src/pages/trace.tsx:494-527` | 注释提到 `?` 帮助键，键盘 switch 无该分支 | 补实现或删注释 |
| D-15 | 闭包缺陷 | `src/pages/trace.tsx:392-393` | 详情请求后使用闭包旧 `bottleneck` state 设置 `rootCause`，不是本次响应的 `x.bottleneck` | P0：改为本次响应值并补首次加载测试 |
| D-16 | 跨页参数漂移 | `src/pages/topology.tsx:67-68` | `openTraces` 使用旧 `win+query`，`/traces` 主状态是 `filter/from/to` | 验证并统一参数 |
| D-17 | 默认值不一致 | `ApmTraceExplorer.tsx:70-72,102` | 默认 `panel=table`，非法 `panel` 回落 `list` | 改为统一回落 `table` 或明确默认 `list` |
| D-18 | 跨存储边界不一致 | `sqlite.go:456-463,615-622`、`doris/where.go:43-48,141-146` | SQLite 交集语义 `end_ms>=from AND start_ms<=to`；Doris `start_ms>=from AND start_ms<to` | P0：统一语义 |
| D-19 | 超时不一致 | `funnelApi.ts:112-127`、`api.go:237,427-444` | 漏斗前端 60s，后端 /api/ 25s | P1：统一超时 |
| D-20 | bootstrap 口径 | `traces-funnel.tsx:50` | bootstrap 调 `breakdown(win,'service')` 未传 `scope=trace` | P1：补 `scope:'trace'` |
| D-21 | 同页口径冲突 | `useServiceApm.ts`、`useServiceRed.ts:42-47` | KPI 条整窗最近秩 vs 概览逐桶加权平均 | P0：统一口径或明确标注 |
| D-22 | 跨页阈值冲突 | `health.ts:8-10`、`topology/geometry.ts:8-11` | `/apps` 12%/1%（bad/warn）vs `/topology` 10%/3% | P1：统一阈值 |
| D-23 | 过滤与计数缺陷 | `handlers.go:573-596`、`sqlite.go:1577-1613`、`doris/read_problems.go:112-165`、`problems.tsx:57` | Problems Store 只消费有限 filter；页面“活跃数”只排除 closed（包含 ignored） | P0/P1：补过滤；修正计数 |
| D-24 | 历史审计纠错 | `docs/archive/review/apm-vs-signoz.md` 等多处 | 旧审计若干结论已被当前源码推翻：facets 不是 400；traces 已有分页；服务列表整行直达详情；拓扑无页内时间选择器；problems 页内 TimeRange 实际不渲染 | 以本文 E1 为准，更新历史引用 |
| D-25 | SigNoz 双路径 | `A-logs-traces.md:475-501`、`signoz-source-metrics.md:380-385` | SigNoz 服务层受 `USE_SPAN_METRICS` 控制，存在 span metrics 与 trace 明细双路径；默认值随版本/存档记录不同 | 不可简化为单一实现；对齐前固定版本/flag |
| D-26 | SigNoz 分位近似 | `signoz-source-metrics.md:145-195` | SigNoz 存档证据显示 trace p95/p99 使用 ClickHouse `quantile()` 近似；本平台短窗口为最近秩精确值 | 不可宣称数值完全一致 |
| D-27 | 协议层差距 | `query.go`、`query_traces.go` | 当前信封不支持 CompositeQuery 的多查询/公式/trace operator/PromQL/CH SQL | P0：设计兼容层或声明边界 |
| D-28 | 注释/实现不一致 | `api.go:875,903-911` | 注释称显式 epoch 不调整，实际显式 from/to 也做整分钟对齐 | P1：改代码或注释 |
| D-29 | 超时不一致 | `traceQuery.ts:187`、`api.go:237` | 链路查询前端 30s，后端 25s | P2：统一或前端短于后端 |
| D-30 | 口径/采样混用 | `servicemap.go:84-99,128-154`、`apps.tsx` | 拓扑节点来自 Breakdown，服务间边最近 30m 采样；`/apps` 是 trace 口径 | P1：UI 标注与统一数据源 |
| D-31 | 前端/后端分组不一致 | `TraceTimeseriesView.tsx:11-13`、`query_traces.go:99` | 前端 APM 分组含 `model`，后端 `traceGroupNames` 无 `model` | 已确认源码不一致；需实测 400 并修复 |
| D-32 | 错误文案漂移 | `facets.go:93-105` | `POST /facets` 已支持 `traces`，但错误文案仍写“可选 logs” | 更新文案 |
| D-33 | 校验不完整 | `facets.go:301-330`、`handlers.go:394-415` | facets（GET/POST）直接 `query.Parse`，未经过 `checkTraceFilterFields`；未知字段可能降级全文 | P1：统一白名单 |
| D-34 | 跨存储分位不一致 | `sqlite/rollup.go:1869-1910`、`doris/read_agg.go:470-485` | SQLite `SeriesTraces` 用明细最近秩；Doris `SeriesTraces` rollup 路径用 `pctFromHist` 插值 | P0：统一算法或暴露算法字段 |
| D-35 | 维度能力不一致 | `sqlite/analytics.go:240-285`、`doris/read_breakdown.go:38-48` | SQLite `TracesBreakdown` 不支持 `agent`；Doris 支持；SQLite `namespace/app` 走明细无 24h clamp | P1：统一维度与窗口上限 |
| D-36 | 分位为 0 缺陷 | `sqlite/analytics.go:244-254`、`sqlite/rollup.go:1168-1202` | SQLite `TracesBreakdown(field=namespace)` 用 16 个全 0 桶占位并直接返回，P95 恒为 0（Avg 由 sum_dur/count 计算） | P0：补 exact P95（≤24h）或返回明确未知；补测试 |
| D-37 | 时间对齐差异 | `api.go:871-922`、`query.go:95-120` | GET 接口对显式 from/to 整分钟对齐；`POST /api/v1/query` 直接使用请求体 from/to | P1：明确并统一（或文档化） |
| D-38 | 缓存 key 风险（U1） | `api.go:77-141`、`api.go:950-965` | `respCache` 以 RequestURI 为 key，未显式包含用户/角色；若团队视角过滤可导致同 URI 不同权限结果 | U1：需安全/正确性验证后决定是否把用户维度加入 key |
| D-39 | 缓存失效缺失（U1） | `problem_detail.go:55-68`、问题动作 handler | `problemctx` 缓存 8s；ack/close/ignore/assign 后未看到显式缓存失效 | U1：验证动作后是否最多延迟 8s |
| D-40 | 语义命名不一致 | `problems.tsx:57`、`problems.tsx:36-37` | “活跃数”只排除 `closed`，包含 `ignored`；默认列表却同时隐藏 `closed` 与 `ignored` | 列表与标题数字使用不同定义，需修正 |
| D-41 | 资源属性映射缺口 | `server/internal/ingest/otlp.go:133-136,175-177` | namespace 只认 `obs.namespace`/`service.namespace`/`sys`，未映射标准 `k8s.namespace.name` | P1：补映射或纳入 `ResourceAttributesFilter`；补 K8s fixture |

### 10.2 历史审计纠错说明（H1 → E1）

以下旧结论在当前工作树已经不成立，后续引用必须以本文为准：

1. **“traces facets 会返回 400”**：当前 `GET /api/v1/facets?scope=trace` 与 `POST /api/v1/facets {signal:'traces'}` 均已实现；真正的问题是前端漏 `tool`、Doris 少 `model/tool`、部分入口未做未知字段白名单。
2. **“traces 没有分页”**：当前有 `limit/offset`、`page/size`、`PaginationBar` 与 `next_cursor`（GET 接口）可用；问题是分页方式与 SigNoz 的无限滚动不同，且 >500 行被夹到 500。
3. **“服务列表行点击是抽屉”**：当前整行点击直接进入服务详情，`ServiceTable.tsx:15` 注释是旧文案。
4. **“拓扑页有页内 TimeRange”**：当前没有渲染控件，`setWin` 未使用。
5. **“problems 页内有时间选择器”**：源码有 `<TimeRange>` 调用，但默认 `editable=false` 不渲染；当前实际没有可用时间控件。
6. **“SigNoz 全部使用 span metrics”或“全部使用 trace 明细”**：两种说法都不成立；存档证据显示有 `USE_SPAN_METRICS` 双路径。
7. **“SigNoz p95/p99 与本平台都是精确分位”**：SigNoz 存档证据是 ClickHouse `quantile()` 近似；本平台短窗口是最近秩精确值，长窗口有直方图插值。

### 10.3 漂移处理原则

1. **先改事实，再改文案**：禁止只改 UI 文案掩盖后端口径差异（例如把 db.system 写成 db.namespace）。
2. **注释/旧审计不是实现依据**：以代码与可复现测试为准。
3. **每个 D 项进入 §11 backlog**：带位置、目标与验收；修复后在本表标记状态与日期。
4. **跨存储差异必须先统一契约**：不能只修 SQLite 或只修 Doris。

---

## 11. 源码级差距 Backlog

### 11.1 优先级定义

| 优先级 | 定义 | 处理要求 |
| --- | --- | --- |
| P0 | 会导致口径错误、数字矛盾、过滤静默失效、与 SigNoz 核心视图无法对齐，或阻塞后续开发 | 必须先形成契约决策并补测试；未完成前不得宣称“已对齐” |
| P1 | 重要能力/体验缺口，或影响跨页面一致性、性能、可解释性 | 与 P0 一起排期；至少给出设计、接口与验收用例 |
| P2 | 增强能力、可维护性、交互打磨、平台差异化 | 可后置，但需记录边界 |

本 Backlog 中的 ID 与 §1.3 的 G 项、§10 的 D 项对应；开发时建议在 issue/PR 中引用这些 ID。

### 11.2 P0 清单（口径与正确性优先）

| ID | 关联 | 位置 | 目标 | 验收 |
| --- | --- | --- | --- | --- |
| B-01 | D-18, D-37 | `sqlite.go:456-463,615-622`、`doris/where.go:43-48,141-146`、`api.go:871-922`、`query.go` | 统一 SQLite/Doris 时间窗谓词；明确 `/query` 与 GET 接口是否整分钟对齐，并统一或文档化 | 同一 fixture 在两个 Store 上命中数一致；边界 trace（跨窗口起止）命中一致；`/query` 与 `/series` 同窗口结果一致 |
| B-02 | G-01, G-06 | `traces.service` 写入、`/apps`、`/apps/:name`、`/traces`、`/spans` | 明确“服务请求”是 root trace 还是包含该服务 span 的链路；给出 Span/Trace 两层口径并在 UI/API 标注 | A→B 跨服务 fixture 的 5 个断言（§3.2）全部通过并写入测试；文档固定口径 |
| B-03 | G-05, D-13 | `useServiceApm.ts:60-66`、`services_api.go:259,289` | 把 `namespace` 真正写入 `store.Filter`；同时检查其它服务接口 | 同一服务在不同 namespace 下返回不同指标；不传时按全局/默认；补 API 测试 |
| B-04 | G-04, D-02, D-03 | `useServiceApm.ts:37`、`ServiceCallsPanel.tsx`、`services_api.go:391-422`、`trace.tsx:31-42` | 统一 DB target 为 `db.system`；`displayKind` 支持 `db.system` 并兼容 `db.namespace`；修正所有文案 | 只有 `db.system` 的 client span 在服务 calls 与 trace 瀑布中均显示 DB/cache；前端文案一致 |
| B-05 | G-01, D-21, D-34, D-36, D-26 | `useServiceApm.ts`、`useServiceRed.ts:42-47`、`sqlite/rollup.go:1869-1910`、`doris/read_agg.go:470-485`、`sqlite/analytics.go:244-254` | 统一分位口径：服务 KPI vs 概览；SQLite `SeriesTraces` vs Doris rollup；修复 SQLite namespace P95=0；API 返回 `percentileMethod` | 同页 KPI 与概览一致（或 UI 明示不同）；同一窗口 SQLite/Doris 分位一致或明确返回算法；namespace P95 非 0 且与明细最近秩匹配 |
| B-06 | G-09, D-06, D-33 | `ApmTraceExplorer.tsx:55`、`facets.go`、`doris/read_ops.go:235,265-303`、`handlers.go:394-415` | 补齐前端 `tool`；Doris 实现 `model/tool` 或显式报错；所有 traces 相关入口统一字段白名单 | 同一 facets 请求在 SQLite/Doris 返回字段集合一致（或对不支持字段 400）；未知字段在所有入口 400 或明确降级标记 |
| B-07 | G-10, D-15 | `src/pages/trace.tsx:392-393` | 使用本次详情响应的 `bottleneck` 设置 `rootCause`，不要读闭包旧值 | 首次打开详情根因高亮立即生效；切换 trace 后更新；补前端/集成测试 |
| B-08 | G-08, D-11, D-23 | `exceptions.go`、`problems.tsx`、`problem_detail.go`、`sqlite.go:1577-1613`、`doris/read_problems.go:112-165` | 拆分 Problem 与原始异常入口；Problems Store 真正应用 env/namespace/app/agent/team，或对不支持字段 400 | `/exceptions` 有独立入口或清晰 Tab；过滤条件生效；SQLite/Doris 行为一致；Problem vs Exception 文档明确 |
| B-09 | G-02, G-03, D-27, D-31 | `ApmTraceExplorer.tsx`、`TraceQueryBar.tsx`、`query.go`、`query_traces.go:99` | 增加 root-span `trace` 视图；设计 CompositeQuery 兼容层/边界；修复或移除前端 `model` 分组 | 四视图与 SigNoz 对应（list/span、trace/root、timeseries、table）；多查询/公式/trace operator 至少明确支持矩阵；`groupBy:['model']` 行为确定 |
| B-10 | G-17, D-30 | `servicemap.go:84-99,128-154`、`topology.tsx` | 统一 `/apps` 与 `/topology` 的服务节点口径；在 UI 标注采样与聚合来源；评估是否提供 `/dependency_graph` 适配 | 同服务在两页的请求数/错误率差异有明确解释或一致；窗口 >30m 时 UI 显示采样说明 |

### 11.3 P1 清单（能力与一致性）

| ID | 关联 | 位置 | 目标 | 验收 |
| --- | --- | --- | --- | --- |
| B-11 | G-12, §5.1 | `apps.tsx`、`ServiceTable.tsx`、`breakdown` | 服务端分页/游标、列级筛选、虚拟滚动、列宽拖拽、`ResourceAttributesFilter`、保存视图 | 201+ 服务可翻页；筛选/排序由服务端执行；资源属性筛选生效 |
| B-12 | G-13, §5.2 | `ServiceCallsPanel.tsx`、`ServiceOperationsPanel.tsx`、`ServiceKpiStrip.tsx` | DB/External/Operations 增加目标/操作级时序；Apdex T 可配置或显示来源 | 每个 target/operation 可看 RPS/延迟/错误趋势；Apdex T 变更生效并回显 |
| B-13 | G-14, §5.3 | `ApmTraceExplorer.tsx`、`TraceTableView.tsx` | SpanDrawer、无限滚动、保存视图、span 字段列选择、完整导出入口 | 列表内可看单 span 详情；滚动加载不跳行；保存/恢复视图；列选择覆盖 span 字段 |
| B-14 | G-15, §5.4 | `trace.tsx`、`handlers.go:230-243`、`tracecalc.go` | summary/waterfall 分段接口；MissingSpans Banner；SpanPercentile；span logs/metrics；IntersectionObserver 滑窗；trace 导出 | summary 首屏不等全量 span；断链提示；span 百分位可见；span logs/metrics 可跳转/内嵌；>5000 span 体验可接受 |
| B-15 | G-16, §5.9 | `traces-funnel.tsx`、`funnel_api.go`、`funnelApi.ts` | 保存/列表/详情或 URL 持久化；`latency_pointer`/`has_errors`；转化率/最慢/错误 Top N；统一超时与 bootstrap scope | 可保存并分享漏斗；新步骤字段生效且兼容旧格式；30s 查询有明确错误；bootstrap 与列表口径一致 |
| B-16 | G-18, D-09, D-23, D-40 | `problems.tsx`、`problem.tsx`、`handlers.go:573-596` | 服务端分页/过滤、可用时间控件或全局窗口、修正活跃数定义、next/prev | 大列表可翻页；时间控件实际可改；活跃数定义与 UI 一致；详情可上下切换 |
| B-17 | G-19, D-12, D-16 | `trace.tsx:270`、`topology.tsx:67-68`、`problems.tsx` | `view` 写 URL；修正 `openTraces` 参数；清理 `activeId`/`setWin` 死代码；统一非法参数回落 | 刷新/分享保持视图；拓扑跳链路保留窗口/过滤；无死状态 |
| B-18 | G-20, D-19, D-29 | `api.go`、`traceQuery.ts`、`funnelApi.ts` | 统一超时策略：后端 25s vs 前端 30s/60s；漏斗可申请专用超时或前端缩短并提示 | 长查询错误文案稳定；前端不等待已超时的后端；漏斗慢查询有进度/错误提示 |
| B-19 | G-19, D-22 | `health.ts`、`topology/geometry.ts`、`trace.tsx` | 统一健康阈值；统一 `view`/`spanTab` 状态行为 | 同一错误率在两页颜色一致；spanTab 与 view 都支持 URL |
| B-20 | G-17, §5.8 | `topology.tsx`、`servicemap.go`、`hotspots.go` | 边独立 p95；全窗口预聚合边或明确采样；页内时间控件；`/topology` 与 `/servicemap` 收敛策略；SigNoz `/dependency_graph` 适配评估 | 边延迟不再复用节点 p95；长窗口边有采样说明/全量方案；页面可切窗口 |
| B-21 | D-07, D-08 | `analyzer/analyzer.go:198-205,233-234` | 修复成本窗口文案（30m）、错误率阈值文案（8%）或调整阈值 | 边界测试与文案一致 |
| B-22 | D-28, D-32 | `api.go:875,903-911`、`facets.go:93-105` | 修正 parseRange 注释/实现漂移；修正 facets 错误文案 | 文档/注释与测试一致 |
| B-23 | D-38, D-39 (U1) | `api.go:77-141`、`problem_detail.go:55-68` | 验证缓存 key 是否需包含用户/角色；问题动作后使 `problemctx` 缓存失效 | 不同权限用户不共享敏感缓存；动作后详情立即更新或 TTL 缩短 |

### 11.4 P2 清单（增强与打磨）

| ID | 位置 | 目标 | 验收 |
| --- | --- | --- | --- |
| B-24 | `topology/*` | 力导向布局选项、边/节点样式对齐 SigNoz、图例与无障碍改进 | 用户可切换布局；图表可键盘访问；颜色/图例一致 |
| B-25 | `compare.tsx` | 增强对比维度、导出、URL 分享 | 对比结果可导出/分享；字段与详情一致 |
| B-26 | `TracePeek.tsx` | 键盘导航、进入详情/关闭、与 SpanDrawer 分工 | Esc/Enter 可用；焦点管理正确 |
| B-27 | 全局 | Saved Views（跨 pages） | 用户可保存/命名/恢复筛选与时间窗 |
| B-28 | 全局 | 列宽拖拽/密度切换/虚拟滚动完善 | 大表格可配置且保持性能 |
| B-29 | `trace.tsx` | Color by 扩展（model/tool/status 等）、`?` 快捷键帮助 | 新着色维度生效；帮助面板可用 |
| B-30 | `services` | 服务详情/列表跳转保留筛选与窗口上下文 | 跨页往返不丢状态 |
| B-31 | 文档/工具 | 建立跨存储 golden fixtures、CI 对比 SQLite/Doris 结果 | 每次改动可自动发现 Store 漂移 |

### 11.5 建议实施顺序

1. **先定契约**（文档/评审）：时间窗语义、Span/Trace 服务归属、分位算法、DB target 字段、服务层双路径策略、`/query` 与 SigNoz 协议边界。
2. **再立 golden fixtures**：跨服务、边界窗口、错误、LLM、大 trace、缺失父 span、DB/cache/external 分类。
3. **修 P0 数据正确性**：B-01～B-10（尤其 B-01/B-03/B-04/B-05/B-07）。
4. **补可观测元数据**：响应增加 `source`、`actualFrom/actualTo`、`percentileMethod`，前端显示降级。
5. **做能力对齐**：B-09（root-span/CompositeQuery）、B-11～B-16（探索器/详情/漏斗/问题）。
6. **最后做体验与打磨**：P2 项与平台差异化能力。

### 11.6 源码级对齐的 Definition of Done

- 每个页面的数据源、粒度、过滤、时间窗、分位算法、空/错语义在文档与 API 契约中明确；
- SQLite 与 Doris 对同一请求给出相同结果（或显式返回能力差异，不静默）；
- 同一 filter 在 rows/series/scalar/facets/funnel 中语义一致，命中数可对账；
- 前端不伪造 0、不把 400 当空数据、不隐藏降级/采样；
- SigNoz 参考实现固定版本与证据等级；未验证项不被写成事实；
- 所有 P0/P1 项有对应自动化测试与可复制验证命令。

---

## 12. OTel 接入与验收清单

### 12.1 验收原则

1. **以标准 OTel/OTLP 为输入**：验收必须使用标准 OTLP span（或等价 Native JSON），不能依赖平台私有字段才有数。
2. **同时覆盖新旧 semantic conventions**：同一业务语义的新旧属性名都要能识别并归一化。
3. **Span 口径与 Trace 口径分开断言**：任何指标都必须写明是“按 span 计数”还是“按 trace 计数”。
4. **错误与空数据分开**：`status=unset/ok/error`、`error_count=0/1`、无数据/服务不存在必须有明确预期。
5. **跨存储一致**：同一 fixture 在 SQLite 与 Doris 上运行，关键数字必须一致（或显式返回能力差异）。

### 12.2 标准 OTel 字段与平台现状

#### 12.2.1 资源与 Span 基础字段

| 字段 | 语义 | 平台当前处理（E1） | 验收要求 |
| --- | --- | --- | --- |
| `service.name` | 服务名 | 映射为 `service` | `/apps`、`/apps/:name`、`/traces` service 过滤均命中 |
| `deployment.environment` / `deployment.environment.name` | 环境 | 映射为 `env`（默认 `prod`）；保留在 spans/traces 数据中 | 显式 `env` 过滤在 `/traces`、统一查询与 facets 生效；当前不设全局 env 选择器，也不是服务详情 KPI 的隐式过滤条件 |
| `service.namespace` / `obs.namespace` / `sys` | 命名空间 | 映射为 `namespace`（`otlp.go:133-136,175-177`） | `namespace` 是唯一全局 UI 作用域，也是 `/traces` 与 facets 的显式过滤字段；服务详情 `metrics/calls` 需在 B-03 修复后按 `namespace` 收窄 |
| `k8s.namespace.name` | Kubernetes 命名空间 | **当前未映射到 `namespace` 列**，只保留在 attrs（差距） | 需补映射或提供资源属性过滤，否则 K8s 接入后 namespace 为空 |
| `service.instance.id` | 实例 | 保留在 attrs；无专用列（U1） | 至少可在 span 属性中查看 |
| `host.name` / `container.id` | 主机/容器 | 保留在 attrs；无 span metrics 关联 | trace span 属性可见；metrics 关联为后续 P2 |
| `trace_id` / `span_id` / `parent_span_id` | 链路/父子 | 落库；`IsRoot = ParentID == ""` | 瀑布树正确；缺失父 span 可识别（改造后） |
| `name` | span 名称 | 映射为 `name` | 列表/检索/属性搜索命中 |
| `kind` | OTel SpanKind | 落库 `span_kind`（小写枚举名，unspecified 为空） | client/server/internal 等判定正确 |
| `status.code` / `status.message` | 状态 | `status` 为 `error` 或非 error；错误信息入 `error_msg` | 错误率、错误聚类正确；`unset` 不当成 error |
| `start_time` / `end_time` / duration | 时间 | 落库 `start_ms/end_ms/duration_ms` | 时间窗、瀑布、分位与时间排序正确 |

#### 12.2.2 HTTP（新旧语义约定）

| 新字段 | 旧字段 | 用途 | 平台当前（E1） |
| --- | --- | --- | --- |
| `http.request.method` | `http.method` | 方法 | 保留在 attrs；无专用列 |
| `http.response.status_code` | `http.status_code` | 状态码 | 保留在 attrs；可通过 `@http.status_code` 过滤旧键；新键需 `@http.response.status_code` |
| `http.route` | — | 路由模板 | 保留在 attrs |
| `url.full` / `url.path` | `http.url` / `http.target` | URL | 保留在 attrs |
| `server.address` / `server.port` | `net.peer.name` / `net.peer.port` | 对端地址 | 服务 external 目标当前只读 `peer.service/rpc.service/net.peer.name`；**不读 `server.address`**（差距） |
| `client.address` | `net.peer.ip` | 客户端地址 | 保留在 attrs |
| `error.type` | — | 错误类型 | 保留在 attrs；错误聚类主要用 exception/status |

验收要求：

- 新键 `http.response.status_code` 与旧键 `http.status_code` 都能在 trace 详情属性中看到；
- 若要支持按状态码筛选，需统一映射或同时支持两个 `@` 字段；
- 用 `server.address` 上报外部调用的服务，应能进入 External Calls（需要后端扩展目标优先级）。

#### 12.2.3 RPC 与 External Calls

| 字段 | 用途 | 平台当前（E1） |
| --- | --- | --- |
| `peer.service` | 对端逻辑服务 | External target 优先级第 1 |
| `rpc.service` | RPC 服务名 | 优先级第 2 |
| `net.peer.name` | 旧版对端地址 | 优先级第 3 |
| `server.address` | 新版对端地址 | **当前未读取**（差距） |
| `rpc.system` / `rpc.method` / `rpc.grpc.status_code` | RPC 语义 | 保留在 attrs |

验收要求：

- external 目标优先级固定为 `peer.service > rpc.service > net.peer.name`（按当前实现）；
- 若增加 `server.address`，必须放在明确优先级并补测试；
- server 侧 span 即使带 `peer.service` 也不得计入 External（当前按 `span_kind` 判定；span_kind 缺失时存在误判可能，需 fixture 覆盖）。

#### 12.2.4 数据库调用（DB Calls）

| 新字段 | 旧字段 | 用途 | 平台当前（E1） |
| --- | --- | --- | --- |
| `db.system` | 同 | 数据库类型 | DB target 取该值；缺失归 `unknown` |
| `db.namespace` | `db.name` | 数据库/实例名 | 作为 DB 证据保留；`db.name` 在证据列表；`db.namespace` 也被 `trace.tsx` 误用于 kind 判断 |
| `db.query.text` | `db.statement` | SQL 语句 | 均在 DB 证据列表 |
| `db.operation.name` | `db.operation` | 操作名 | 当前证据列表只有 `db.operation`，**未见 `db.operation.name`**（待补） |
| `server.address` / `server.port` | `net.peer.name` / `net.peer.port` | 数据库地址 | 保留在 attrs；不作为 DB target |
| `db.response.status_code` | — | 响应码 | 保留在 attrs |
| `db.user` / `db.connection_string` / `db.redis.database_index` | — | 证据 | 均在 DB 证据列表 |

验收要求：

- 只上报 `db.system` 的 client span 必须进入 DB Calls，target 为该值；
- 只上报 `db.query.text` 或 `db.statement` 的 client span 也要进入 DB Calls，target 为 `unknown`（不丢）；
- `span_kind=server` 的 SQL span 不得计入 DB Calls；
- `db.namespace`/`db.name` 只能作为实例名展示，**不能替代 `db.system` 作为 target**（除非产品明确改变契约）；
- 补 `db.operation.name` 支持并写 fixture。

#### 12.2.5 GenAI / LLM

| 字段 | 用途 | 平台当前（E1） |
| --- | --- | --- |
| `gen_ai.system` | 供应商 | 映射 `gen_ai_system`；别名 `provider` |
| `gen_ai.request.model` / `gen_ai.response.model` | 模型 | 映射 `model`（`otlp.go:631`） |
| `gen_ai.usage.input_tokens` / `gen_ai.usage.output_tokens` | token | 计入 `input_tokens/output_tokens` |
| `gen_ai.operation.name` / `gen_ai.tool.name` | 操作/工具 | 工具名映射 `tool_name`（按 ingest 语义）；`gen_ai.operation.name` 保留 attrs |
| `gen_ai.response.finish_reasons` | 截断原因 | 映射 `finish_reason`（用于 analyzer Rule 3） |
| `gen_ai.request.temperature` 等 | 采样参数 | 保留在 attrs |

验收要求：

- LLM 调用在 `/apps` 显示 LLM 徽标与调用/成本；
- `/apps/:name` 的 Operations 能按 name/kind 汇总；
- `/trace/:id` 默认 `spanTab=io`（LLM）；模型/token/成本可见；
- `finish_reason=length` 能触发截断规则（满足阈值时）。

#### 12.2.6 异常与 Stack Trace

| 字段 | 用途 | 平台当前（E1） |
| --- | --- | --- |
| span event `exception.type` / `exception.message` | 异常聚类 | 用于 `TopErrors`/exceptions 聚类 |
| span event `exception.stacktrace` | 堆栈 | 支持 |
| `error.stack` / `stack` / `stacktrace` 属性 | 兼容堆栈 | 支持（`exceptions.go:138-148`） |
| `status=error` + `error_msg` | 失败 span | 用于错误率/trace detail |

验收要求：

- 错误 span 既有 `status=error` 又有 exception event 时，聚类与堆栈都正确；
- 仅 `status=error`、无 exception 的 span 不崩溃，仍计入错误率；
- 堆栈四种 key 均可在 Problem/Exception 上下文读取。

### 12.3 Span 级与 Trace 级验收矩阵

| 指标/能力 | Span 级定义 | Trace 级定义 | 涉及接口 | 验收 |
| --- | --- | --- | --- | --- |
| 请求数 | 命中的 span 数 | 命中的 trace 数 | `/spans` vs `/traces`/`/breakdown?scope=trace` | 同一 fixture 明确区分，不混用 |
| 错误率 | `status=error` 的 span / 总 span | `error_count>0` 的 trace / 总 trace | `/spans`、`/services/{name}/calls` vs `/services/{name}/metrics`、`/overview` | 两个分母分别断言 |
| P95/P99 | span duration 分位 | trace duration 分位 | `/services/{name}/calls` vs `/services/{name}/metrics`、`/query` | 明确算法（最近秩/直方图）与窗口 |
| 服务归属 | span 的 `service` | `traces.service`（root 归属） | `/apps`、`/services/{name}/metrics` vs `/spans`、funnel | A→B fixture 的 5 个断言 |
| 服务调用 | client span 的 peer/db 属性 | 不适用 | `/services/{name}/calls` | DB/external 分类与 target 正确 |
| 拓扑 | 节点来自 Breakdown（span/rollup） | service→service 边来自 trace 采样 | `/servicemap` | 节点/边口径在 UI 标注 |
| 漏斗 | 每步 filter 命中 span | 同一 trace 依次满足步骤 | `/traces/funnel` | 不要求 span 时间递增；count 单调 |
| 评估/评论 | 挂 span 或 trace | 挂 trace | `/traces/{id}/evaluations`、`/comments` | 评估/评论不丢失 |

### 12.4 每页 OTel 验收清单

#### `/apps`

- [ ] 上报 `service.name=A` 的 OTel trace 后，A 出现在 `/apps`。
- [ ] 请求数 = 窗口内 root service=A 的 trace 数（若最终口径改变，按新契约断言）。
- [ ] 错误率 = `error_count>0` 的 trace 数 / 请求数。
- [ ] P95 在 ≤24h 为最近秩精确值；>24h 显示估算提示。
- [ ] 带 `gen_ai.*` 的服务标为 LLM，并按模型/成本列汇总。
- [ ] `selftest-*` 不出现。
- [ ] 最后出现时间等于该服务最新 trace 的 `start_ms`。

#### `/apps/:name`

- [ ] KPI 条的 RPS/错误率/P50/P90/P99/Apdex 与 `/services/{name}/metrics` 一致。
- [ ] 按全局 `namespace` 过滤后 KPI 收窄（修复 B-03 后）；顶栏没有全局 env 选择器，`env` 仅作为显式查询条件使用。
- [ ] External Calls 按 `peer.service/rpc.service/net.peer.name` 归类；server span 不混入。
- [ ] DB Calls 按 `db.system` 归类；`unknown` 兜底存在；`db.namespace` 不再冒充 target。
- [ ] Apdex：`duration<=T` satisfied，`T<duration<=4T` tolerating；`T` 默认 500ms。
- [ ] Operations 表按端点/span 名称汇总，且与 trace 过滤一致。

#### `/traces`

- [ ] 同一 filter 下 rows.total、series 桶之和、scalar 值一致。
- [ ] 显式 filter 中 `service/status/kind/model/tool/env/namespace/session` 等过滤均生效（`model` 分组修复后）。
- [ ] `duration:>2000`、`@http.status_code:[400 TO 499]` 生效。
- [ ] facets 8 维与 SQLite/Doris 能力一致。
- [ ] 表格排序白名单、分页、pinned 窗口行为正确。
- [ ] 单击 Peek / 双击详情；列表卡片直接详情。

#### `/trace/:id`

- [ ] 父子关系、瀑布层级、时间轴正确；缺失父 span 有提示（改造后）。
- [ ] `self_time_ms` 与关键路径、bottleneck 正确；根因高亮首次加载即生效（修复 B-07）。
- [ ] `displayKind` 对 `db.system`/`peer.service` 归类正确。
- [ ] 属性分组、events 相对时间、links 父子/同级正确。
- [ ] Span 面板 tab 与 `spanTab` URL 一致；LLM 默认 io。
- [ ] >5000 span 截断提示；>400 span 折叠不丢根节点。

#### `/topology`

- [ ] service→tool/model 边来自整窗预聚合（或明确标注）；service→service 边标注最近 30m 采样。
- [ ] 节点错误率与 `/apps` 的差异有文档/UI 解释，或已统一。
- [ ] 边延迟不再错误复用节点 p95（改造后）。
- [ ] 跨服务 A→B→C fixture 中节点和边完整。

#### `/traces/funnel`

- [ ] 步骤语义：同一 trace 依次满足步骤 1..N；不要求 span 时间递增。
- [ ] count 单调不增；total=count[0]；conversion 保留 3 位。
- [ ] 未知字段 400；超限 400。
- [ ] 单服务环境 bootstrap 生成 `service:X` → `service:X kind:llm`。
- [ ] 前端/后端超时策略一致（修复 B-18 后）。

#### `/problems`

- [ ] 错误 span 聚成 exception cluster，堆栈与 sample span 完整。
- [ ] Problem 规则命中与文案一致（阈值/窗口）。
- [ ] 默认隐藏 closed/ignored；活跃数定义与 UI 文案一致。
- [ ] 显式过滤（env/namespace/app/agent/team）生效（修复 B-08/B-16 后）。

### 12.5 Golden Fixture 设计

建议在 `server/internal/api` 或 `server/internal/store` 引入可复用的 fixture 构造器：

| Fixture | 内容 | 关键断言 |
| --- | --- | --- |
| F-01 单服务 HTTP + DB + cache + external | root server span；DB client span（`db.system=postgresql`）；cache client span（`db.system=redis`+`db.namespace`）；external client span（`peer.service`）；server-side 干扰 span | `/apps` 1 个服务；`/services/A/metrics` 请求 1、错误 0；calls DB/external 各 1；trace displayKind 正确 |
| F-02 跨服务 A→B→C | A root → B server/client → C server | `/apps`/`/services/B/metrics` 与 `/spans?service=B` 的差异被明确断言；`/traces?filter=service:B` 行为确定；funnel 能命中 B |
| F-03 错误与异常 | 1 条 trace 含 error span + exception event + stack；1 条 `status=unset` | 错误率按 `error_count>0`；exception cluster 1；堆栈可取；unset 不算错 |
| F-04 LLM 链路 | `gen_ai.system`、`gen_ai.request.model`、input/output tokens、tool span、finish_reason=length | `/apps` LLM 徽标；analytics 调用/成本；Operations；trace io 默认；截断规则 |
| F-05 大 trace 与缺失父 span | >5000 span；一个 span `parent_span_id` 指向不存在 span；并行子 span 重叠 | 截断提示；MissingSpans（改造后）；自耗时并集扣减；关键路径正确 |
| F-06 边界与乱序 | trace 在窗口开始前开始、窗口结束前结束；span 补齐乱序；跨分钟边界 | SQLite/Doris 命中一致（修复 B-01 后）；桶之和=scalar；最近秩分位正确 |

### 12.6 新旧语义约定兼容清单

1. DB：同时识别 `db.statement`/`db.query.text`、`db.name`/`db.namespace`、`db.operation`/`db.operation.name`。
2. HTTP：同时识别 `http.method`/`http.request.method`、`http.status_code`/`http.response.status_code`、`http.url`/`url.full`。
3. RPC/External：`peer.service`、`rpc.service`、`net.peer.name`、`server.address` 的优先级需固定并测试。
4. GenAI：`gen_ai.request.model`、`gen_ai.response.model`、`gen_ai.usage.input_tokens/output_tokens`、`gen_ai.response.finish_reasons`（单/复数键以 ingest 实际实现为准，需补 fixture）。
5. 异常：`exception.type/message/stacktrace` 与 `error.stack`/`stack`/`stacktrace`。
6. 资源：`deployment.environment`/`deployment.environment.name`、`service.namespace`/`obs.namespace`/`sys`、`k8s.namespace.name`（当前未映射，需补）。

### 12.7 验收产出物

1. 可重复运行的 OTel fixture 数据（脚本或测试内构造）；
2. 每个页面的自动化断言（API 层 + 关键 UI 层）；
3. SQLite/Doris 双 Store 对照结果；
4. 一份“已对齐 / 有差异 / 未验证”清单，附 SigNoz 证据等级与版本。

---

## 13. 未验证项与风险

### 13.1 未验证项（U1）

| ID | 未验证项 | 为什么未验证 | 风险 | 建议验证方式 |
| --- | --- | --- | --- | --- |
| U-01 | SigNoz 上游源码的当前行为 | 当前环境不存在 `/tmp/refs` / `/tmp/signoz-src`，只能引用仓库存档拆解 | 存档可能与目标版本不一致 | 固定目标 SigNoz commit/tag，重新拉取并核对 `A-logs-traces.md`/`C-foundation.md` 引用行 |
| U-02 | 存档 SigNoz 证据版本一致性 | 仓库存档至少涉及 `7e9a1f4`、`signoz@v0.154.0`、`signoz-otel-collector@v0.166.0` 三组来源 | 跨版本混合引用产生错误结论 | 在实现前建立“目标版本矩阵”，逐项标注证据来源版本 |
| U-03 | SigNoz `use_span_metrics` 默认值 | 存档记录默认 `true`，但不同分支/flagger 可能不同 | 服务页数据源判断错误 | 在目标版本源码中核对默认配置与前端分支 |
| U-04 | SigNoz funnel 路由与步骤字段 | 仅来自历史审计 `docs/archive/review/apm-vs-signoz.md:638-697`（H1） | 可能按错误字段设计 | 重新核对目标版本 funnel 源码 |
| U-05 | 跨服务 trace 的服务归属在真实数据中的表现 | 当前仅从源码推导（`traces.service` root 更新）；无真实跨服务 fixture 运行结果 | `/apps` 可能漏掉下游服务 | 运行 F-02 fixture，记录 5 个断言结果 |
| U-06 | 前端 `model` 分组的运行时结果 | 前端 APM 分组含 `model`，后端 `traceGroupNames` 当前无 `model`；尚未运行 | 选择后 400 或行为不明 | 运行 `/query {groupBy:['model']}`，修正白名单或前端选项 |
| U-07 | `/query` 与 GET 接口整分钟对齐差异的实际影响 | `POST /query` 直接使用 from/to；GET 走 `parseRange` 对齐 | 同窗口不同结果、桶对账失败 | 用同一 pinned 窗口比较 `/query` 与 `/series` 的桶边界与总数 |
| U-08 | SQLite/Doris 生产数据差异 | 无生产 Doris 数据/环境；只读源码 | 生产结果与测试不同 | 在 Doris 测试集群跑 golden fixtures 并对比 SQLite |
| U-09 | Doris `Problems`/facets/复杂过滤在真实数据上的错误率 | 源码可见能力限制，未运行 | 过滤静默失效/维度缺失 | 构造 F-01/F-02/F-03 fixture，跑 Doris 集成测试 |
| U-10 | 大窗口/高基数/高流量下的超时与内存 | 当前只读源码；无压测 | 25s 超时、OOM、缓存击穿 | 用 200k/500k 行 fixture 压测，记录耗时与内存 |
| U-11 | `respCache` 的用户/权限维度 | 源码以 RequestURI 为 key，未验证团队视角过滤下是否共享缓存 | 潜在越权/数据泄露（安全风险） | 以不同角色/team 请求相同 URI，核对返回与缓存 key |
| U-12 | Problem 动作后的缓存失效 | `problemctx` 8s 缓存；未验证动作是否主动失效 | 操作后详情短暂陈旧 | 执行 ack/close 后立即请求详情，测量延迟 |
| U-13 | 拓扑 `openTraces` 与链路页联动 | 拓扑写 `win+query`，链路页主状态为 `filter/from/to` | 跳转后过滤/窗口丢失 | 浏览器实测并记录最终 URL 与请求体 |
| U-14 | trace 属性 Alt+点击跳转 | 写死 `win=6h`，未验证与 pinned 窗口的交互 | 丢失时间上下文 | 浏览器实测 pinned 窗口下 Alt+点击 |
| U-15 | OTel 语义约定版本差异 | 新/旧属性名并存，平台只覆盖部分 | 新 SDK 接入后无数据 | 用最新 OTel SDK + 旧版 SDK 各发一条 fixture，验证字段映射 |
| U-16 | 乱序/重复 Span 的最终归属 | 写入时增量汇总；未验证重复 span 更新 | trace 汇总可能偏差 | 发送重复/乱序 span，检查 traces 行与详情 |
| U-17 | Rollup 覆盖不足/停更时的行为 | 源码有 clamp/fallback，未在真实时间边界验证 | 曲线截断/数字跳变 | 构造 rollup 水位滞后、跨整分钟边界的数据 |
| U-18 | 时区/日期边界 | 页面显示与窗口按浏览器/服务端时区；本轮未做端到端验证 | 跨时区用户看到不同“今天”/窗口 | 在多个时区运行固定时间 fixture |
| U-19 | 自动刷新与并发请求的竞态 | `apps` 15s、`/traces` live 3s；未做并发验证 | 旧响应覆盖新响应 | 模拟慢响应 + 快速切换筛选，核对最终 UI |
| U-20 | 导出/批量任务的大数据量行为 | 只读源码；无 runtime 验证 | 导出截断/超时/审计缺失 | 构造 1000+ 行并触发导出，核对 CSV 与审计行 |

### 13.2 主要风险（按影响排序）

1. **数值不可对账（极高）**：Span/Trace 粒度、时间窗语义、分位算法、rollup 回退、SQLite/Doris 差异叠加，导致同名指标可能完全不同。任何对外文档/UI 都必须带粒度与算法说明。
2. **过滤静默失效（高）**：`services` 的 `namespace`、`Problems` 的多个显式过滤维度、部分 facets 入口的未知字段降级，都会让用户以为“筛选生效了”。应优先改为显式 400 或真正生效。
3. **跨存储行为不一致（高）**：SQLite 是参考实现，Doris 是生产实现；当前时间窗、分位、breakdown 维度、facets 均有差异。只修一边会造成环境间结果不一致。
4. **协议层差距（高）**：SigNoz v5 CompositeQuery 的多查询/公式/trace operator/PromQL/ClickHouse SQL 与当前简化信封差距大；若不先定边界，后续每个功能都会继续扩展现有信封并积累不兼容。
5. **大窗口性能与超时（中高）**：25s 后端超时 + 200k 扫描上限 + 前端 30s/60s 超时，慢查询体验不稳定；rollup 停更/长窗口 clamp 会让数字“少一截”。
6. **缓存正确性与安全（中）**：`respCache` 以 URI 为 key，若用户/团队维度不进入 key，存在跨权限缓存风险；问题上下文缓存 8s 可能导致操作后短暂陈旧。
7. **前端状态不完整（中）**：trace 主视图、漏斗步骤不写 URL；pinned 窗口在跨页跳转中丢失；topology 与全局窗口不同步，影响分享与复现。
8. **SigNoz 版本漂移（中）**：存档证据跨多个版本；不固定版本就无法声称“源码级对齐”。

### 13.3 本轮边界声明（再次强调）

- 本轮**只读源码并写文档**，未修改任何业务源码、未运行生产数据验证、未修复任何 D 项。
- SigNoz 结论来自仓库内存档拆解（S1）或历史审计（H1）；当前未重新持有上游源码快照，**不宣称完成二次源码验证**。
- 所有当前实现事实以 2026-12-20 工作树行号为准；后续代码变动后必须用 `rg -n` 重新定位并更新本文。
- 本文不构成“已对齐”结论；§11 的 P0/P1 完成并有自动化测试后，才能进入验收签署阶段。

---

## 14. 附录

### 14.1 文件清单

#### 前端（APM 相关）

| 区域 | 文件 |
| --- | --- |
| 服务列表 | `src/pages/apps.tsx`、`src/components/services/ServiceTable.tsx`、`serviceRows.ts`、`health.ts`、`HealthRing.tsx`、`useServiceLastSeen.ts` |
| 服务详情 | `src/pages/service.tsx`、`src/components/services/ServiceOverviewPanel.tsx`、`ServiceMetricsPanel.tsx`、`ServiceCallsPanel.tsx`、`ServiceOperationsPanel.tsx`、`ServiceKpiStrip.tsx`、`ServiceTabs.tsx`、`useServiceApm.ts`、`useServiceRed.ts` |
| 链路探索器 | `src/pages/traces.tsx`、`src/components/traces/ApmTraceExplorer.tsx`、`TraceQueryBar.tsx`、`TraceTableView.tsx`、`TraceListView.tsx`、`TraceTimeseriesView.tsx`、`TraceFlameView.tsx`、`TraceAggregate.tsx`、`TracePeek.tsx`、`TraceStates.tsx`、`traceFilter.ts`、`traceQuery.ts`、`traceSearchScope.ts`、`useLiveTail.ts` |
| 链路详情 | `src/pages/trace.tsx`、`src/components/traces/span/*`、`src/components/traces/graph/*`、`TraceStats.tsx`、`IOPreview.tsx`、`SpanComments.tsx` |
| 异常 | `src/pages/problems.tsx`、`src/pages/problem.tsx`、`src/pages/compare.tsx`、`src/components/errors/grouping.ts` |
| 拓扑 | `src/pages/topology.tsx`、`src/components/topology/TopoToolbar.tsx`、`ServiceMapGraph.tsx`、`NodeDetailPanel.tsx`、`geometry.ts` |
| 漏斗 | `src/pages/traces-funnel.tsx`、`src/components/funnel/FunnelBars.tsx`、`FunnelStepEditor.tsx`、`FunnelTraces.tsx`、`funnelApi.ts`、`model.ts`、`useFunnel.ts` |
| 通用 | `src/shell.tsx`、`src/hooks.ts`（`useGlobalWin`/`useUrlState`/`useAutoRefresh`）、`src/ui.tsx`、`src/data/agentApi.ts`、`src/components/PaginationBar.tsx`、`src/components/logs/FacetsSidePanel.tsx` |

#### 后端（APM 相关）

| 区域 | 文件 |
| --- | --- |
| 路由/中间件 | `server/internal/api/api.go` |
| 统一查询 | `server/internal/api/query.go`、`query_traces.go` |
| 服务 API | `server/internal/api/services_api.go` |
| 旧聚合/列表 | `server/internal/api/handlers.go`、`analytics.go`、`analyze.go` |
| 拓扑 | `server/internal/api/servicemap.go`、`hotspots.go` |
| 漏斗 | `server/internal/api/funnel_api.go` |
| Facets | `server/internal/api/facets.go` |
| 异常/问题 | `server/internal/api/problems?`（`handlers.go`、`problem_detail.go`、`exceptions.go`）、`server/internal/analyzer/analyzer.go` |
| Trace 计算 | `server/internal/model/tracecalc.go`、`model/model.go` |
| 查询解析 | `server/internal/query/parser.go` |
| SQLite Store | `server/internal/store/sqlite/schema.go`、`sqlite.go`、`rollup.go`、`analytics.go` |
| Doris Store | `server/internal/store/doris/schema/001_core.sql`、`where.go`、`read_agg.go`、`read_breakdown.go`、`read_ops.go`、`read_problems.go`、`read_traces.go` |
| Ingest | `server/internal/ingest/otlp.go`、`pdata.go`、`selftest.go`、`span_kind_test.go` |

#### 文档/证据

| 文件 | 说明 |
| --- | --- |
| `docs/reference/apm-signoz-source-alignment.md` | 本文 |
| `docs/reference/signoz/A-logs-traces.md` | SigNoz 日志/链路/服务层/服务地图拆解（S1） |
| `docs/reference/signoz/B-metrics-infra.md` | 指标/基础设施/仪表盘拆解（S1） |
| `docs/reference/signoz/C-foundation.md` | v5 CompositeQuery/URL/查询底座（S1） |
| `docs/reference/signoz-source-ingestion.md` | Span 写入/表结构（S1） |
| `docs/reference/signoz-source-lessons.md` | 写入/指标/查询结论摘要（S1） |
| `docs/reference/signoz-source-metrics.md` | Trace 聚合/分位/span metrics（S1） |
| `docs/archive/review/apm-vs-signoz.md` | 旧版逐页差距审计（H1，含 funnel 历史证据） |

### 14.2 已有测试清单（E1）

| 测试文件 | 覆盖重点 |
| --- | --- |
| `server/internal/api/query_traces_test.go` | traces rows/series/scalar、排序、分位、having、错误码 |
| `server/internal/api/query_test.go` | 统一查询通用行为、signal/requestType 校验 |
| `server/internal/api/funnel_api_test.go` | 漏斗步骤语义、上限、错误 |
| `server/internal/api/facets_test.go` | facets 聚合 |
| `server/internal/api/facets_fields_test.go` | facets 字段白名单 |
| `server/internal/api/service_calls_span_kind_test.go` | 服务调用 span_kind 判定 |
| `server/internal/query/parser_test.go` | DSL 语法、别名、比较、score |
| `server/internal/store/sqlite/trace_preview_test.go` | trace 预览 |
| `server/internal/store/sqlite/trace_mask_facets_test.go` | trace kind mask / facets |
| `server/internal/store/sqlite/span_kind_test.go` | span_kind 落库 |
| `server/internal/store/doris/where_test.go` | Doris where 过滤（含时间窗/不支持过滤） |
| `server/internal/ingest/span_kind_test.go` | OTel SpanKind 解析 |

> 测试存在不代表覆盖了本文所有风险；新增 P0/P1 修复必须补对应回归测试（见 §11 验收列）。

### 14.3 可复制验证命令

以下命令均以仓库根目录为工作目录，不依赖 `/tmp/refs` 或 `/tmp/signoz-src`：

```bash
git rev-parse --short HEAD
git status --short
git diff --check

rg -n 'createApp|ApmTraceExplorer|TracePeek|TraceTableView|TraceQueryBar|TraceTimeseriesView|TraceFlameView|TraceAggregate' src
rg -n 'services/\{name\}/metrics|services/\{name\}/calls|traces/funnel|servicemap|problems|exceptions|query' server/internal/api
rg -n 'func whereSpans|func whereTraces|TracesBreakdown|SeriesTraces|TracesFacets' server/internal/store/sqlite server/internal/store/doris
rg -n 'traceNearestRank|traceGroupNames|traceAggNames|traceFilterFields|checkTraceFilterFields' server/internal/api
rg -n 'USE_SPAN_METRICS|span_metrics|quantile|CompositeQuery|dependency_graph' docs/reference docs/archive
rg -n 'db\.namespace|db\.system|bottleneck|rootCause|activeId|TimeRange' src server
rg -n 'traceFacetFields|traceFacetFieldsFromQuery' server/internal/api server/internal/store
```

如需运行测试（开发阶段再执行，不要在本轮改动源码后误以为已修复）：

```bash
go test ./server/internal/api/... ./server/internal/query/... ./server/internal/store/...
```

> 上述测试命令仅为验证入口示例；当前轮次未修改业务代码，不以“测试通过”作为任何 D 项已修复的证据。

### 14.4 术语表

| 术语 | 本文含义 |
| --- | --- |
| Span | 一次 OTel Span；本平台 `spans` 表的一行 |
| Trace | 一条链路；由多个 span 组成；本平台 `traces` 汇总表的一行 |
| Root service | `traces.service`，按 root span（`parent_id` 为空）归属的服务 |
| Trace 口径 / Span 口径 | 以链路为分母 / 以 span 为分母的统计口径，两者不可混用 |
| RED | Rate、Errors、Duration（请求数/错误率/延迟） |
| Apdex | `(satisfied + tolerating/2) / total`，默认 `T=500ms` |
| 最近秩（nearest-rank） | 排序后取第 `ceil(p/100 * n)` 个值，不插值 |
| 直方图插值（pctFromHist） | 16 桶计数器上线性插值得到分位，长窗口/rollup 使用，可能偏离真实值 |
| Rollup | `metrics_1m`/`trace_1m`/`tool_1m`/`error_1m`/`edge_1m` 等 1 分钟预聚合 |
| Clamp | 把超长窗口截到最近 N 小时（如 raw fallback 6h/24h/31d） |
| CompositeQuery | SigNoz v5 的多查询/公式/trace operator 查询信封（S1） |
| `USE_SPAN_METRICS` | SigNoz 服务层在 span metrics 与 trace 明细间切换的 feature flag（S1） |
| 全局作用域 | 顶栏持久化并自动附加到请求的 UI 维度；当前仅 `namespace` |
| `env`（数据字段） | OTel 资源属性映射到 `env` 列，用于存储、rollup、facets 与显式查询；不是全局环境门户 |
| H1 / S1 / E1 / U1 | 历史审计证据 / 存档源码拆解 / 当前源码事实 / 未验证 |

### 14.5 文档变更记录与后续动作

| 日期 | 变更 | 说明 |
| --- | --- | --- |
| 2026-12-20 | 新增本文 §0–§4 | 基线、范围、架构、指标口径矩阵 |
| 2026-12-20 | 追加 §5–§10 | 逐页源码级对齐、API 契约、查询协议、存储差异、跨页联动、漂移/纠错清单 |
| 2026-12-20 | 追加 §11–§14 | Backlog、OTel 验收、未验证项/风险、附录 |
| 2026-12-20 | 同步 OBS_ENV 多环境门户删除 | 全局 UI 作用域仅保留 `namespace`；`env` 保留为 OTel 数据字段、rollup/facets 维度与显式查询条件；移除 `/api/v1/envs`、`OBS_ENVS`、`envMiddleware`、`currentEnv`/`obs:env` 和顶栏环境选择器语境；同步因删除而偏移的源码行号 |
| 2026-12-20 | 实施 P0 批次 1 | 已修复：B-01（Doris `end_ms>=from AND start_ms<=to` 与 SQLite 交集语义统一，`where.go` + `TestTimeWindowUsesIntersectionSemantics`）；B-03（服务页 `namespace` 写入 `store.Filter`，`services_api.go` + `TestServiceMetricsAppliesNamespace`/`TestServiceCallsAppliesNamespace`，实测同服务不同 ns 结果不同）；B-04（`trace.tsx` `displayKind` 读 `db.system` 并兼容 `db.namespace`；服务 calls 文案与查询补全统一 `db.system`）；B-05 部分（SQLite `namespace` 分组 P95 不再恒 0，`exactP95Traces` 支持 namespace + `TestTracesBreakdownNamespaceP95NotZero`）；B-06（前端 facets 补 `tool`；Doris `TracesFacetsFields` 支持 `model`/`tool`（`models`/`tools` 逗号串 Go 侧拆分聚合））；B-07（根因高亮改用本次响应 `x.bottleneck`，移除闭包旧 state）；B-08 部分（`/problems` 对不可应用维度显式 400；全局自动 namespace 忽略并在响应标 `scope_ignored`；`problems.tsx` 活跃数排除 ignored）；B-09 部分（`query_traces.go` 支持 `groupBy:["model"]`，按 `Models[0]` 分桶，空归 `(unknown)`，+ `TestQueryTracesSeriesGroupByModel`） |

**后续动作（不开发，仅计划）**：

1. 评审并确定 §11.5 中的契约决策（时间窗、服务归属、分位、DB target、协议边界）。
2. 在开发分支建立 golden fixtures（§12.5）与 SQLite/Doris 对照测试。
3. 按 P0 → P1 → P2 推进，每完成一项同步更新 D 表状态、行号与测试清单。
4. 对齐 SigNoz 前固定目标版本，并把 S1 证据升级为本轮/当轮源码验证记录。

### 14.6 2026-12-23 补充变更

| 日期 | 变更 | 说明 |
| --- | --- | --- |
| 2026-12-23 | 同步新设计入口与 SigNoz 0.157.2 基线 | 新增指向 `docs/reference/apm-refactor-design.md` 的权威设计入口；明确旧正文为 2026-12-20 审计快照，冲突处以后者为准（全新 `/apm/*` IA、Funnels 资源化、Exceptions 与 Problem 工作流分离、无历史兼容） |
| 2026-12-23 | APM 重构落地 | 按新设计实现 `/apm/*` 路由、APM API/OpenAPI、SQLite+Doris schema、Services/Traces/Funnels/Service Map/Exceptions 页面与回归套件；详见新设计文档 §13 实施验证记录 |
