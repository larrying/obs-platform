# APM / 日志 / 指标 / 基础设施：参考 SigNoz 重写计划（v1，已被 rebuild-plan.md 取代）

> ⚠️ 本文的"迁移/收敛"部分已过时：用户决策为**废弃全部 mock 页、不留历史包袱**。
> 以 [`docs/archive/rebuild-plan.md`](rebuild-plan.md) 为准（v2）。本文保留源码级接口细节与工期估算供参考。

> 源码基线：**SigNoz `7e9a1f4`**（2026-12-04），`frontend/src` 2636 个 tsx、95 个 `components/` 目录、79 个 `container/` 目录。
> 源码级分析全文在 `/tmp/signoz/{1-logs-traces,2-metrics-infra,3-foundation}.md`（合计 231KB，全部带 `文件:行`）。
> 前提（用户决策）：**metrics/log 采集公司内部已实现**，本次不做采集后端，只做 UI + 标准查询接口 + 适配层。
> 本文只做计划，不含实现。

---

## 0. 先说结论：为什么不能"照抄 SigNoz 栈"

源码分析发现 SigNoz 前端自身是**三层混用**状态，直接照搬会把混乱一起继承：

| 维度 | SigNoz 实际 | 照搬的后果 |
|---|---|---|
| UI 库 | `antd@5.11.0`（507 文件）+ `@signozhq/ui@0.4.1-rc.2`（904 文件）+ 本地 `periscope/components` 25 个原子件（`styles.scss:861` 的 `--dropdown-z-index:1050 / --dialog-z-index:1001` 就是混用补丁） | 两套 token、两套 z-index、两套 overlay |
| 设计 token | **真值不在仓库**：`styles.scss:1-8` import npm 包 `@signozhq/design-tokens@2.8.0` 的四份 css | 抄不到颜色表，只能再用这个包 |
| 状态 | redux（4 slice，`legacy_createStore`）+ zustand（时间/表格页大小/dashboard views/AI）+ react-query **v3**，靠 `GlobalTimeStoreAdapter` 做 redux→zustand 垫片 | 三套状态、双写、调试困难 |
| 样式 | `*.module.scss` 490 个 + 普通 scss 820 个 + `styled-components` 45 个文件 | 与我们现有手写 CSS 体系冲突 |
| API 层 | orval 8.22 生成 `api/generated/services/*`（37 个 service，`sigNoz.schemas.ts` 18500 行） | 需要 OpenAPI 全量契约，我们后端没有 |
| 查询语言 | 后端 v5 `CompositeQuery`；前端 ANTLR 4.13.2 语法 `parser/FilterQuery*` + `components/QueryBuilderV2/utils.ts`（chips↔expression）+ `prepareQueryRangePayloadV5.ts`（686 行） | 这部分是**真资产，值得移植** |
| 虚拟化 | `react-virtuoso`（43 文件）+ `TanStackTableView`（TanStack Table + TableVirtuoso） | 值得移植封装思路 |

### 三个选项

| 方案 | 做法 | 人日 | 风险 |
|---|---|---|---|
| **A 全量移植** | 引入 antd 5 + @signozhq/ui + design-tokens + react-query v3 + orval + ANTLR 生成器，按 SigNoz 目录结构重写 | 45–60 | 高：两套设计系统、token 包依赖、i18n（i18next 21）、490 个 SCSS、与现有 21 套 UI 测试冲突 |
| **B 只借模式** | 保留 React 19 + 手写 CSS + ECharts，移植 6 个模式（DSL+chips、虚拟表格、URL 真源、错误信封、四视图骨架、指标查询器） | 28–35 | 中：表格/表单仍要自己写，开发慢 |
| **C 混合（推荐）** | 引入 **antd 5.11 单包**（只用于 Table / Form / Select / Drawer / Tooltip / DatePicker），token 用我们现有 CSS 变量映射过去；不引 @signozhq/ui、不引 redux/react-query、不引 orval；DSL 手写递归下降（不引 ANTLR） | 32–40 | 中低：antd 包体（≈1.2MB gz）+ 主题映射，但复用官方 Table/Form 的成熟度 |

**推荐 C**，理由：我们的瓶颈是"表格/表单/弹层"的成熟度与一致性（现在全是手写 `ui.tsx`），antd 5 一次解决；而 SigNoz 的"两套设计系统 + 三套状态"是它自己的历史包袱，不该继承。DSL 我们有（现有 traces DSL），扩展成日志/指标通用即可，不需要 ANTLR。

---

## 1. 必须先定的接口契约（数据来自公司内部采集系统）

SigNoz 的四类查询最终都收敛到两个端点（`api/generated/services/*`）：

- `POST /api/v5/query_range`（v5 `CompositeQuery`，日志/链路/指标共用）
- `POST /api/v4/traces/{id}/waterfall`（链路瀑布，DFS 前序 + `level`/`has_children`）

我们不照抄 v5（它绑死 ClickHouse 查询模型），而是定义**归一化的 4 组接口**，由"适配层"翻译到公司内部采集系统：

### 1.1 统一信封（所有接口）

```json
{ "data": {...}, "error": {"code":"", "message":"", "details":[]}, "meta": {"took_ms": 12, "request_id": "..."} }
```
（SigNoz 的错误信封是 `{error:{code,message,url,errors}}`，语义一致）

### 1.2 日志（3 个端点）

| 端点 | 请求 | 响应 |
|---|---|---|
| `POST /api/v1/logs/query` | `{filter:"service.name='x' AND severity_text='ERROR'", from_ms, to_ms, limit:100, order:["timestamp desc","id desc"], cursor?, group_by?:[]}` | `{logs:[{timestamp_ns,id,severity_text,body,attributes{},resource{},trace_id,span_id}], total?, next_cursor?}` |
| `GET /api/v1/logs/fields` | — | `{fields:[{name,type,indexed,scope:"attribute"\|"resource"}]}`（**查询区补全与 facet 的数据源**） |
| `GET /api/v1/logs/context?id=&before=10&after=10` | — | `{logs:[...]}`（SigNoz `INITIAL_PAGE_SIZE=10` / `LOGS_MORE_PAGE_SIZE=10`，`container/LogsExplorerContext`） |
| `POST /api/v1/logs/histogram` | 同 query + `group_by:["severity_text"]` | `{buckets:[{ts_ms, groups:{ERROR:n, INFO:n}}]}`（SigNoz 频率图是**同一查询的第二次请求**，不是前端聚合） |
| `GET /api/v1/logs/tail?filter=` (SSE) | — | 流式 `data: {...log}`，服务端 500ms 批量、上限 1000 条、断连即暂停（SigNoz `container/LiveLogs`） |

### 1.3 指标（3 个端点）

| 端点 | 请求 | 响应 |
|---|---|---|
| `GET /api/v1/metrics/catalog` | `?search=&type=` | `{metrics:[{name,type:counter\|gauge\|histogram,unit,description,attributes[]}]}`（SigNoz `MetricsExplorer/Summary`） |
| `POST /api/v1/metrics/query_range` | `{metric, agg:"avg\|sum\|p95\|rate", group_by:[], filter:"", step_s, from_ms,to_ms}` | `{series:[{labels:{}, points:[[ts_ms, value]]}], stats:{min,max,avg,count}}`（SigNoz 图例**没有** min/max/avg，我们自己加，源码里未找到实现） |
| `GET /api/v1/metrics/{name}/metadata` | — | `{unit,description,attributes,related:{logs,dashboards,alerts}}`（MetricDetails 抽屉） |

### 1.4 基础设施（2 个端点）

| 端点 | 请求 | 响应 |
|---|---|---|
| `POST /api/v1/infra/hosts` | `{from_ms,to_ms,filter,limit}` | `{hosts:[{host_name,os,status,cpu,mem,disk,load,last_seen_ms}]}`（SigNoz `InfraMonitoringHostsV2`） |
| `POST /api/v1/infra/k8s/{level}` | level ∈ cluster/node/namespace/pod/container；`{filter,limit}` | `{rows:[...], meta:{level,parent}}`（SigNoz 层级靠 URL `?level=` + 父级 id 下钻） |

**适配层**：`server/internal/adapters/{logstore,metrics,infra}` 三个接口 + 两套实现（`internal` 调公司 API；`fixture` 读本地 JSON 供开发/演示）。切换只改配置 `OBS_LOGSTORE=internal|fixture`。

---

## 2. 页面重写计划（分 5 包）

### P0 · 日志页（9–11 人日）★最高优先

SigNoz 参考：`container/LogsExplorerViews`（四视图，`panelTypes` 由 URL 单参数驱动）、`LogExplorerQuerySection`、`LogsExplorerChart`、`LogsExplorerList`/`LogsExplorerTable`、`LogDetailedView`、`LogsExplorerContext`、`LiveLogs`、`SavedViews`。

| # | 能力 | SigNoz 文件:行 | 我们的做法 | 人日 |
|---|---|---|---|---|
| 1 | 四视图（List/Table/Timeseries/Live）单参数驱动 | `container/LogsExplorerViews/index.tsx`（`panelTypes` 常量 + URL 同步） | URL `panel=list\|table\|chart\|live`，四视图共用同一 query 状态 | 1.5 |
| 2 | 查询区（结构化 chips + 自由表达式 + 字段补全） | `LogExplorerQuerySection`、`components/QueryBuilderV2/utils.ts` | 复用我们 A6 结构化筛选器，扩展成"chips ↔ 表达式"双向；字段来自 `/logs/fields` | 2 |
| 3 | 频率图（按 severity 堆叠，点击框选时间） | `LogsExplorerChart` | ECharts 柱状堆叠 + brush，框选写回 `from/to` | 1 |
| 4 | 列表（列定义/行高亮/行展开/无限滚动） | `LogsExplorerList` + `react-virtuoso` | antd Table + 我们自己虚拟滚动（已有）或 `react-virtuoso`（3.9KB gz） | 2 |
| 5 | 日志详情面板（字段分组 + JSON 折叠 + 关联 trace） | `container/LogDetailedView/*` | 复用 `IOPreview` 的 JSON 视图；字段按 resource/attribute 分组 | 1.5 |
| 6 | 行上下文（前后各 10 行，游标） | `LogsExplorerContext` | `/logs/context` | 1 |
| 7 | Live Logs（SSE + 暂停/滚动锁定） | `container/LiveLogs/*` | EventSource + 暂停 + 上限 1000 条 | 1 |
| 8 | Saved Views（含列/视图/查询） | `container/SavedViews` | 现有 `SavedViews.tsx` 扩展 `panel/columns/filter` | 1 |

**验收**：新 `scripts/test/ui-logs2.mjs`（≥15 条：四视图切换、URL 恢复、字段补全、框选、上下文、SSE 暂停、详情面板）；`scripts/test/logs-contract.py` 用 fixture 校验请求/响应形状。

### P1 · 指标页（6–8 人日）

SigNoz 参考：`container/MetricsExplorer/{Summary,Explorer,Inspect,MetricDetails}`、`MeterExplorer`（**跳过**，成本 Meter）、`VolumeControl`（**跳过**，Cloud/Enterprise 功能）。

| # | 能力 | SigNoz 文件:行 | 我们的做法 | 人日 |
|---|---|---|---|---|
| 1 | 指标目录（treemap + 表） | `MetricsExplorer/Summary/*` | 表格为主（treemap 可选），搜索/类型筛选 | 1 |
| 2 | 查询构建（聚合/分组/步长/单位） | `MetricsExplorer/Explorer/*`、`QueryBuilder` metrics 部分 | 复用 A6 结构 + 聚合/分组两列 | 1.5 |
| 3 | 图表（多查询叠加 + 图例统计） | Explorer 固定 `TIME_SERIES` | ECharts 折线/面积 + **图例 min/max/avg**（SigNoz 无，我们补） | 1 |
| 4 | 指标详情抽屉（元数据/属性/关联资产） | `MetricsExplorer/MetricDetails/*` | 抽屉 + 跳日志/链路/告警 | 1 |
| 5 | Add to dashboard / Add to alert | `MetricsExplorer/Explorer/hooks`、跨模块跳转 | 生成带 `metric/agg/group` 的深链（看板与告警后续实现） | 0.5 |
| 6 | 公式 `a/b`、对比周期 | 我们已有（M3/对比周期） | 保留 | — |

### P2 · APM 服务 + 链路（8–10 人日）

SigNoz 参考：`pages/Services*`、`container/ServiceApplication`、`container/MetricsApplication`（各 tab 的图表与指标名在 `/tmp/signoz/1-logs-traces.md` §3.2）、`pages/TraceDetailsV3`、`container/TracesExplorer`（四视图 + 分组）、`components/TraceDetail`（瀑布）、span 侧栏（Overview/Events/Logs/Metrics）。

| # | 能力 | 说明 | 人日 |
|---|---|---|---|
| 1 | 服务列表（RPS/错误率/P95/上下游） | 现有 `apps.tsx` 重写为 antd 表格 + 服务健康列 | 1.5 |
| 2 | 服务详情 tabs（Overview/Metrics/Logs/Traces/…） | 每个 tab 的指标名与图来自文档 §3.2；日志/链路 tab 直接复用 P0/P2 组件 | 2.5 |
| 3 | 链路探索器四视图（List/Table/Timeseries/Flame） | `TracesExplorer` 的 `panelTypes` 同日志 | 2 |
| 4 | 链路详情瀑布（DFS 前序 + level/has_children，一次请求） | 我们已有瀑布（虚拟滚动），补"一次请求返回整棵树"的契约 | 1 |
| 5 | span 侧栏四 tab + 关联日志/指标 | 我们已有（概览/IO/评分/事件/属性），补"关联日志"（按 trace_id 查日志） | 1.5 |
| 6 | 服务图（拓扑） | 我们已有 topology（mock），接真实调用关系 | 1 |

### P3 · 基础设施（5–6 人日）

SigNoz 参考：`container/InfraMonitoringHostsV2`、`container/InfraMonitoringK8sV2`（层级 cluster→node→namespace→pod→container，`?level=` + 父级 id）、详情抽屉 tabs + URL 状态、"相关指标/日志/链路"入口。

| # | 能力 | 人日 |
|---|---|---|
| 1 | Hosts 列表（列定义/筛选/指标过滤/详情 tab） | 2 |
| 2 | K8s 层级导航（面包屑 + 下钻 + URL） | 2 |
| 3 | 详情抽屉（指标图 + 关联入口） | 1 |
| 4 | 容器视角（我们已有 containers 页，合并进 K8s pod level） | 0.5 |

### P4 · 看板 + 告警（可选，10–14 人日）

SigNoz 参考：`pages/DashboardsListPage`、`pages/DashboardPage/DashboardContainer/Panels/*`（widget 类型枚举见 `/tmp/signoz/2-metrics-infra.md` §3）、`container/ListAlertRules`、`FormAlertRules`（`ruleType` threshold/promql/anomaly + `alertType` 信号 + `schemaVersion:v2alpha1`）。
**注意**：我们的产品决策是"告警不自建平台，webhook 推给内部平台"，所以这里只做**规则编辑 + 投递记录**，不做告警生命周期。

---

## 3. 总工期与批次

| 包 | 内容 | 人日 | 依赖 |
|---|---|---|---|
| P0 | 日志页 + 接口 + 适配层 + fixtures | **9–11** | 契约定稿 |
| P1 | 指标页 | 6–8 | P0 的查询区/图表基座 |
| P2 | APM 服务 + 链路 | 8–10 | P0 的表格/虚拟化基座 |
| P3 | 基础设施 | 5–6 | P1 的图表基座 |
| P4 | 看板 + 告警（可选） | 10–14 | P1 |
| 底座 | antd 接入 + token 映射 + 虚拟表格 + DSL 扩展 + 适配层框架 | 4–5 | 先做 |
| **合计** | | **42–54 人日** | |

**建议顺序**：底座 → P0（日志，最能立刻替掉 mock）→ P1 → P2 → P3 → P4。

---

## 4. 底座要做的事（4–5 人日）

| # | 事项 | 说明 |
|---|---|---|
| 1 | antd 5 接入 + 主题映射 | `ConfigProvider` + `theme.token` ← 我们 CSS 变量（`--t1/--t2/--surface/--line/--primary`）；只引 `Table/Form/Select/Drawer/Tooltip/DatePicker/Input`，按需引入控制包体 |
| 2 | 虚拟表格封装 `<VTable>` | antd Table + 自研虚拟滚动（行高固定 32/40），对齐 SigNoz `TanStackTableView` 的能力：列固定/列宽拖拽/行高切换 |
| 3 | DSL 扩展 | 现有 traces DSL（field:value / AND / OR / - 排除）扩到 `service.name='x'`、`>=`、IN、通配；一个 `lib/dsl.ts` 前后端共用（后端已有 `store.FilterFromDSL`） |
| 4 | 查询状态机 `useQueryState` | 统一 `filter/from/to/panel/groupBy/columns` → URL（借鉴 SigNoz `useShareBuilderUrl` 的 ownerPathname 归属 + `getUnstableCurrentSearchParams` 的坑）；替换现有 `useUrlState` 的零散用法 |
| 5 | 适配层框架 | `server/internal/adapters/*` 接口 + `fixture` 实现 + 环境变量切换 |

---

## 5. 删除 / 收敛清单

| 对象 | 处理 |
|---|---|
| `src/data/mock.ts`（240 行） | 全部删除（P0–P3 完成后） |
| `src/pages/{logs,logpatterns,metrics-explorer,infra-detail,containers,events}.tsx` | 重写为新实现；`logpatterns`（模式）保留但接真实日志聚类 |
| `src/pages/{slo,alerts,alert,problems,problem,compare,dashboards}.tsx` | 保留（P4 再接真实数据）；SLO/问题当前 mock 可接受 |
| mock 专用组件（`Mock*`） | 删除 |

---

## 6. 验收方式（每包必须）

| 类别 | 方式 |
|---|---|
| 接口契约 | `scripts/test/{logs,metrics,infra}-contract.py`：用 fixture 校验请求参数与响应字段；适配层双实现跑同一套断言 |
| 数字准确 | 造 100 条确定性日志（已知 severity 分布/时间）→ 断言列表条数、频率图分桶、上下文前后各 10 条；指标用手算的 3 个序列验证 min/max/avg |
| UI 交互 | 每包一套 `scripts/test/ui-{logs2,metrics2,apm2,infra2}.mjs`（≥12 条/包）：四视图切换、URL 恢复、框选、虚拟滚动 DOM 上限、空态 |
| 回归 | 迁移期间旧套件保持绿（`check.sh --changed`），新页面切路由后再删旧代码 |

---

## 7. 风险

| 风险 | 应对 |
|---|---|
| antd 与手写 CSS 冲突（按钮/表格双风格） | 底座阶段一次性把 `ui.tsx` 的 `Button/Table/Select/Modal` 换成 antd 包装，全站统一后再逐页重写 |
| 内部采集接口未就绪 | 先用 fixture 开发，接口就绪后只改 adapter；契约测试锁定形状 |
| 日志量大（千万级/天）导致 UI 卡 | 强制"服务端分页 + 虚拟滚动 + 频率图服务端聚合"；列表 limit 上限 1000，禁止全量拉取 |
| URL 状态回退（SigNoz 踩过的坑） | 采用 `ownerPathname` 归属 + `stripped` 比较（见 `/tmp/signoz/3-foundation.md` §5） |
| 包体膨胀（antd + ECharts） | 按需引入 + 路由级 code splitting；目标首屏 < 400KB gz |

---

## 8. 需要你确认的 4 件事

1. **技术栈选 C（推荐，引 antd 单包）还是 A（全量移植 SigNoz）或 B（纯手写）？**
2. **日志/指标的内部接口**：公司采集系统的 API 文档/鉴权方式（决定适配层实现）；若暂无，先用 fixture 开发。
3. **是否保留 ECharts**（我们现在用它）还是换成 SigNoz 的 uPlot/chart.js？建议保留 ECharts（已封装 `Chart`/`Histogram`，改造成本低）。
4. **P4 看板/告警**是否本轮做（我们已有"不做自由看板"的旧决策）。
