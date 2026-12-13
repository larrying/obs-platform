# 可观测四域重写计划（v2，已被 track-b-fork-plan.md 取代）

> ⚠️ 用户决策改为**直接 fork SigNoz 前端**（不自研重写）：见 [`docs/archive/track-b-fork-plan.md`](track-b-fork-plan.md)。
> 本文保留作为"若要自研"的参考（含接口契约与 SigNoz 源码映射）。

> 前提（用户 2026-12-05 决策）：
> 1. **旧 mock 页全部废弃**，不做兼容、不做迁移、旧页面与其 UI 测试一起删；
> 2. metrics/log 采集公司内部已实现，本次只做 **UI + 归一化查询接口 + 适配层**；
> 3. 菜单与路由可以重排，等 P0 完成后统一定稿；
> 4. 参考产品：**SigNoz `7e9a1f4`**（源码级分析见 `docs/reference/signoz/A-B-C`，共 231KB）。
>
> 本文件替代 `docs/archive/signoz-plan.md` 中的"迁移/收敛"部分，为其 v2。

---

## 0. 范围：重写 4 域，保留 2 域

| 域 | 现状 | 决策 |
|---|---|---|
| **日志** | 100% mock（`src/data/mock.ts`） | **删掉重写**（P0） |
| **指标** | 100% mock（含指标目录/查询/图表） | **删掉重写**（P1） |
| **APM**（服务/链路/服务地图/异常/告警/SLO） | mock（链路页部分用真 traces） | **删掉重写**（P2），链路详情保留现有真实实现并升级 |
| **基础设施**（主机/K8s/容器/中间件/数据库） | 100% mock | **删掉重写**（P3） |
| **AI 可观测** | 真后端 39 项已完成 | **不动**（只随菜单归位） |
| **平台**（数据源/AI 配置/存储/审计/价目表/规则） | 真后端 | **不动** |

**明确废弃**：`src/data/mock.ts`（240 行）、`mockLogs/CTRS/DOMAINS/SERVICE_DEPS/NODES` 等全部 mock 数据、以及依赖它们的 12 个页面。

---

## 1. 技术栈（方案 C，已确认）

| 层 | 选择 | 理由 |
|---|---|---|
| 框架 | React 19 + TS strict + Vite（不变） | 现有 |
| 组件库 | **antd 5.11**，只引 `Table/Form/Select/Drawer/DatePicker/Tooltip/Input/Switch/Tabs` | SigNoz 的 Table/Form/Drawer 用了 507 个文件，成熟度远超我们手写 `ui.tsx`；**不引** `@signozhq/ui`（两套 token 会打架） |
| 主题 | `ConfigProvider.theme.token` ← 我们现有 CSS 变量（`--t1/--t2/--surface/--line/--primary`） | 深浅色两套 token 已有 |
| 图表 | **保留 ECharts** | 已封装 `Chart/Histogram`，不引 uPlot/chart.js |
| 状态 | 我们的 hooks + `fetch`（不引 redux/zustand/react-query） | SigNoz 三套状态是它的包袱 |
| 查询 DSL | 手写解析器（不引 ANTLR） | 现有 traces DSL 扩展即可 |
| 虚拟化 | `react-virtuoso`（仅日志/表格两处） | SigNoz 43 个文件在用，成熟 |

---

## 2. 底座（先做，5 人日）

| # | 事项 | 交付 |
|---|---|---|
| B1 | antd 接入 + 主题映射 | `src/vendor/antd.tsx`（ConfigProvider + token 映射）+ 按需引入；包体受控（首屏 < 400KB gz） |
| B2 | `<VTable>` 虚拟表格 | antd Table + 虚拟滚动，支持列固定/列宽拖拽/行高切换/空态/加载态；**所有列表页统一用它** |
| B3 | DSL 统一 | `lib/dsl.ts`：`field=value`、`>=`、`IN`、通配、AND/OR/括号；前后端共用（后端已有 `store.FilterFromDSL`） |
| B4 | `useQueryState` | filter/from/to/panel/groupBy/columns → URL（借鉴 SigNoz `useShareBuilderUrl` 的 ownerPathname 归属 + `getUnstableCurrentSearchParams` 的坑） |
| B5 | 适配层 | `server/internal/adapters/{logstore,metrics,infra}` 接口 + `fixture` 实现（本地 JSON 回放）+ `internal` 实现（调公司 API）；`OBS_LOGSTORE=fixture\|internal` 切换 |
| B6 | 契约测试 | `scripts/test/{logs,metrics,infra}-contract.py`：同一套断言跑两种 adapter |

---

## 3. 四个开发包

### P0 · 日志（10 人日）★先做，最能立刻替掉 mock

参考：`container/LogsExplorerViews`（四视图单参数驱动）、`LogExplorerQuerySection`、`LogsExplorerChart`、`LogsExplorerList/Table`、`LogDetailedView`、`LogsExplorerContext`、`LiveLogs`、`SavedViews`。

| # | 功能 | 人日 |
|---|---|---|
| 1 | 页面骨架 + 四视图（List/Table/Chart/Live）URL 单参数 | 1.5 |
| 2 | 查询区（chips ↔ DSL 双向 + 字段补全，字段来自 `/logs/fields`） | 2 |
| 3 | 频率图（按 severity 堆叠 + 框选时间写回） | 1 |
| 4 | 列表（`<VTable>`、行高亮、行内展开预览、游标分页） | 2 |
| 5 | 详情面板（resource/attribute 分组、JSON 折叠、关联 trace 跳转） | 1.5 |
| 6 | 上下文（前后各 10 行） | 0.5 |
| 7 | Live（SSE、暂停、滚动锁定、上限 1000） | 1 |
| 8 | Saved Views（含 panel/columns/filter） | 0.5 |

接口：`POST /logs/query`、`GET /logs/fields`、`GET /logs/context`、`POST /logs/histogram`、`GET /logs/tail`(SSE)。
验收：`ui-logs2.mjs`（≥15 条）+ `logs-contract.py`；造 100 条已知日志手算分桶。

### P1 · 指标（7 人日）

参考：`MetricsExplorer/{Summary,Explorer,MetricDetails}`（跳过 `MeterExplorer`、`VolumeControl` —— Cloud/Enterprise 功能）。

| # | 功能 | 人日 |
|---|---|---|
| 1 | 指标目录（搜索/类型筛选/单位） | 1 |
| 2 | 查询构建（指标/聚合/分组/步长） | 1.5 |
| 3 | 图表（多查询叠加 + **图例 min/max/avg**，SigNoz 没有，我们补） | 1.5 |
| 4 | 详情抽屉（元数据/属性/关联日志·链路·告警） | 1.5 |
| 5 | 公式 `a/b` + 对比周期（已有，迁移到 antd 表单） | 1 |
| 6 | 深链（跳看板/告警，P4 前先生成 URL） | 0.5 |

接口：`GET /metrics/catalog`、`POST /metrics/query_range`、`GET /metrics/{name}/metadata`。

### P2 · APM（9 人日）

参考：`pages/Services*`、`container/ServiceApplication`、`container/MetricsApplication`（各 tab 图表与指标名见 `docs/reference/signoz/A-logs-traces.md` §3.2）、`pages/TraceDetailsV3`、`container/TracesExplorer`。

| # | 功能 | 人日 |
|---|---|---|
| 1 | 服务列表（RPS/错误率/P95/上下游/健康色） | 1.5 |
| 2 | 服务详情 tabs（Overview/Metrics/Logs/Traces/Dependencies），每 tab 图表与指标名照源码 | 2.5 |
| 3 | 链路探索器四视图（List/Table/Timeseries/Flame）+ 分组 | 2 |
| 4 | 链路详情（保留现瀑布/统计/火焰图，改 `<VTable>` + 新侧栏） | 1.5 |
| 5 | span 侧栏（Overview/Events/Logs/Metrics 四 tab，Logs 按 trace_id 查） | 1 |
| 6 | 服务地图（现有 topology mock 换真调用关系） | 0.5 |

接口：`POST /traces/query`（已有，补 group/aggregate）、`GET /traces/{id}/waterfall`（一次返回整棵树 + level/has_children）、`GET /services`、`GET /services/{name}/metrics`、`POST /services/map`。

### P3 · 基础设施（5 人日）

参考：`InfraMonitoringHostsV2`、`InfraMonitoringK8sV2`（层级 cluster→node→ns→pod→container，`?level=` + 父 id）、详情抽屉 tabs + URL 状态。

| # | 功能 | 人日 |
|---|---|---|
| 1 | Hosts 列表（列/筛选/指标过滤/详情 tab） | 2 |
| 2 | K8s 层级导航（面包屑 + 下钻 + URL） | 2 |
| 3 | 详情抽屉（指标图 + 关联日志/链路） | 1 |

接口：`POST /infra/hosts`、`POST /infra/k8s/{level}`。

### P4 · 告警 / SLO / 看板（可选，10–12 人日）

- 告警：只做**规则编辑 + 投递记录**（产品决策：不自建告警平台，webhook 推内部平台）；参考 `ListAlertRules`/`FormAlertRules` 的 `ruleType(threshold/promql/anomaly)` + `alertType`。
- SLO：误差预算燃尽（我们已有 M6 燃尽图逻辑，换成真数据）。
- 看板：SigNoz `pages/DashboardPage/Panels/*`；旧决策是"不做自由看板"，若要做得单独确认。

---

## 4. 删除清单（P0–P3 完成后执行，一次删干净）

| 对象 | 说明 |
|---|---|
| `src/data/mock.ts` | 全部 mock 数据（240 行） |
| `src/pages/logs.tsx`、`logpatterns.tsx` | 由新日志页替代 |
| `src/pages/metrics-explorer.tsx` | 由新指标页替代 |
| `src/pages/apps.tsx`、`service.tsx`、`traces.tsx`、`topology.tsx`、`problems.tsx`、`problem.tsx`、`compare.tsx` | APM 重写后删除（`trace.tsx` 保留升级） |
| `src/pages/infra-detail.tsx`、`containers.tsx` | 基础设施重写后删除 |
| `src/pages/events.tsx`、`slo.tsx`、`alerts.tsx`、`alert.tsx` | P4 前保留（mock），P4 后决定 |
| 对应 UI 测试 | `ui-logs.mjs`、`ui-infra.mjs`、`ui-apm.mjs`、`ui-flows*.mjs` 中与 mock 页相关的断言，重写后按新页面重写断言 |
| `scripts/demo/demo-dataset.py` | 若无演示价值则删（gt-dataset 保留） |

**保留不动**：`ui-llm.mjs`、`ui-plan*.mjs`、`ui-eval.mjs`、`gt-check/acc-check/edge-check/dialect-check/semconv-equiv*`（全部针对真后端）。

---

## 5. 排期（42–54 → 精算 46 人日）

| 批次 | 内容 | 人日 | 周期（1 人） |
|---|---|---|---|
| B | 底座 B1–B6 | 5 | 1 周 |
| P0 | 日志 | 10 | 2 周 |
| P1 | 指标 | 7 | 1.5 周 |
| P2 | APM | 9 | 2 周 |
| P3 | 基础设施 | 5 | 1 周 |
| — | **删除 + 菜单定稿 + 全量回归** | 2 | 0.5 周 |
| P4 | 告警/SLO/看板（可选） | 10 | 2 周 |
| 合计 | 不含 P4 | **38**；含 P4 | **48** |

**建议节奏**：底座+P0（3 周）→ 看到真实日志页跑起来 → 再决定 P1/P2/P3 是否连做。

---

## 6. 验收（每包强制）

| 类别 | 方式 |
|---|---|
| 契约 | `*-contract.py` 双 adapter（fixture/internal）同一套断言 |
| 数字 | 确定性 fixture：100 条日志已知 severity/时间 → 断言条数/分桶/上下文；指标 3 条序列手算 min/max/avg |
| 交互 | 每包一套 `ui-<域>2.mjs`（≥12 条）：四视图、URL 恢复、框选、虚拟滚动 DOM 上限、空态、错误态 |
| 回归 | 重写期间旧套件逐步替换；切换路由后旧文件立即删（不留双实现） |

## 7. 风险

| 风险 | 应对 |
|---|---|
| antd 与手写 CSS 冲突 | 底座阶段统一替换 `Button/Table/Select/Modal`，全站一致后再逐页 |
| 内部接口未就绪 | fixture 先行；接口到位只改 adapter |
| 大数据量 UI 卡 | 服务端分页 + 虚拟滚动 + 频率图服务端聚合；列表 limit ≤1000 |
| 旧测试大规模失效 | 按域逐个替换（不一次性删），每个域完成即换断言；只保留真后端套件 |
| 包体膨胀 | 按需引入 + 路由级拆分，首屏 < 400KB gz |
