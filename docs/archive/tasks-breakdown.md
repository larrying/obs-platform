# 详细任务拆解：Langfuse 栈统一 + SigNoz 逻辑 1:1 实现

> ⚠️ 需求变更（2026-12-06）：**本平台不负责日志/指标的接入与存储** —— 公司已有采集系统，
> 我们只做"基于已有数据查询"。因此：
> - 取消"日志落库/保留期/v1/logs 摄入"相关任务；
> - 日志、指标统一走适配层（`OBS_LOGSTORE` / 指标数据源），fixture 只是开发期替身；
> - `/api/v1/query` 的 signal=logs|metrics 都翻译成对既有系统的查询。
>
> 交互标准见 [`interaction-design.md`](../product/interaction-design.md)（参考+提升，非复刻）。

> 目标栈（定稿）：**React 19 · Vite · TS · Tailwind 4 · Radix UI + cva · TanStack Query v5 · TanStack Table 8 + Virtual · zod 4 · react-hook-form 7 · zustand 5 · ECharts**
> 复制策略：SigNoz 待复制 1131 文件里 **805 个纯逻辑原样搬（71%）**、**326 个 UI 文件用目标栈 1:1 重写（29%）**；视觉全部换我们的 token。
> 参考基线：SigNoz `main@7e9a1f4`；Langfuse `web@e812de0`（v4.94）。
> 每个任务：ID · 产出（我们仓库文件）· 参照（SigNoz/Langfuse 文件）· 验收 · 人日 · 依赖。

---

## 阶段 P0 · 底座（17 人日，5 个任务包）

### T-001 Tailwind 4 接入 + token + 旧类名 `@layer` 兼容（3d）
- 产出：`src/styles.css` 改造（`@import "tailwindcss"` + `@theme` 定义 `--color-*` 映射现有 `--t1/--t2/--surface/--line/--primary` + `@layer components` 里保留 `.btn/.card/.tbl/.kpi/.rail-*/.wf-*` 等全部旧类名，用 `@apply` 实现）
- 参照：Langfuse `web/src/styles/globals.css`（`@import "tailwindcss" source("..")`、`@custom-variant dark`）
- 验收：`npx vite build` 通过；**现有 21 套 UI 测试全绿（零 JSX 改动）**；`ui-theme` 深浅色不变
- 依赖：无

### T-002 `packages/ui` 骨架 + 20 个 Radix 原子件（3d）
- 产出：`packages/ui/{button,input,select,checkbox,switch,radio-group,slider,tabs,dialog,drawer,popover,tooltip,dropdown-menu,accordion,collapsible,scroll-area,separator,badge,avatar,progress,skeleton,empty,toast}.tsx` + `cva` 变体 + `cn()`（clsx+tailwind-merge）
- 参照：Langfuse `web/src/components/ui/*`（结构几乎可 1:1 抄，只需换 token 与图标）
- 验收：Storybook 或 `/_dev/ui` 沙盒页展示全部组件；深色/浅色两套截图
- 依赖：T-001

### T-003 `DataTable`（TanStack Table 8 + Virtual）与 `Form`（RHF+zod）（3d）
- 产出：`packages/ui/data-table.tsx`（列定义/排序/列宽拖拽/列固定/行选择/行展开/空态/骨架/服务端分页）、`packages/ui/form.tsx`（`Form/FormField/FormItem` + zodResolver）
- 参照：SigNoz `components/TanStackTableView/*`（2113 行，`useColumnState/useColumnDnd/useTableParams/useEffectiveData` 直接搬）、SigNoz `Form` 49 处裸用的 API 形状
- 验收：5000 行数据滚动 DOM < 800；表单校验错误聚合与 antd 行为一致
- 依赖：T-002

### T-004 `packages/data`（TanStack Query v5 + 统一信封 + zod）+ `packages/charts` + `packages/format`（4d）
- 产出：`packages/data/{client.ts,query-client.ts,errors.ts,schemas/*.ts}`；`packages/charts/{time-series,histogram,heatmap,treemap,legend-stats}.tsx`（ECharts 封装，含 min/max/avg 图例）；`packages/format/{time,number,duration,pct}.ts`
- 参照：SigNoz `api/generated/**` 的请求形状（契约）、`components/Chart*`
- 验收：`queryClient` 的 retry/keepPreviousData/staleTime 有单元测试；图表 3 种在沙盒页渲染
- 依赖：T-002

### T-005 codemod 工具 + ESLint 禁入 + 依赖断链（4d）
- 产出：`scripts/codemod/signoz-to-obs.mjs`（`@signozhq/ui/x`→`@obs/ui`、`antd`→`@obs/ui`、react-query v3→v5 的 `keepPreviousData`→`placeholderData`、`@signozhq/icons`→`lucide-react`）；`.eslintrc` 规则 `no-restricted-imports: ['antd','@signozhq/ui','react-query']`
- 参照：上一轮 12 条映射表
- 验收：拿 10 个真实 SigNoz 文件跑 codemod，`tsc` 通过率 ≥80%，剩余人工清单
- 依赖：T-002/T-003

---

## 阶段 P1 · 日志模块（12 人日，8 个任务）

### T-101 日志页面骨架 + 四视图（2d）
- 产出：`src/observe/pages/logs/index.tsx`、`container/LogsExplorerViews/index.tsx`（复刻 `panelTypes` 单参数 → `?panel=list|table|chart|live`）
- 参照：SigNoz `container/LogsExplorerViews/index.tsx`、`pages/Logs/*`
- 验收：四视图切换 + URL 恢复；空态/错误态
- 依赖：T-003/T-004

### T-102 查询区（chips↔DSL + 字段补全）（2d）
- 产出：`container/QueryBuilderV2/*`（**原样搬**：`QueryBuilderV2.tsx`/`utils.ts`/`context`，替换 antd 部分）；`parser/FilterQuery*`（ANTLR 产物直接搬）
- 参照：SigNoz `components/QueryBuilderV2/*`、`parser/*`
- 验收：输入 `service.name='x' AND severity_text='ERROR'` → chips 同步；字段建议来自 `/logs/fields`
- 依赖：T-101

### T-103 频率图（1d）
- 产出：`container/LogsExplorerChart/index.tsx`（ECharts 替换 uPlot/chart.js 调用，逻辑保留：同 filter 二次请求 count+groupBy）
- 参照：SigNoz `container/LogsExplorerChart/*`
- 验收：框选时间段写回 `from/to`；按 severity 堆叠
- 依赖：T-004

### T-104 列表视图（2d）
- 产出：`container/LogsExplorerList/*`（`<DataTable>` + 行高亮/行内展开/游标分页 `next_cursor`）
- 参照：SigNoz `container/LogsExplorerList/*`、`LogsExplorerTable`
- 验收：1000 条日志滚动 DOM<800；行展开显示字段；「加载更多」游标正确
- 依赖：T-003

### T-105 详情面板（1.5d）
- 产出：`container/LogDetailedView/*`（**多数纯逻辑可搬**：`FieldRenderer`/`utils`/`config`；UI 换 `@obs/ui`）
- 参照：SigNoz `container/LogDetailedView/*`
- 验收：resource/attribute 分组、JSON 折叠（复用 `IOPreview`）、关联 trace 跳转
- 依赖：T-104

### T-106 上下文（0.5d）
- 产出：`container/LogsExplorerContext/*`（`INITIAL_PAGE_SIZE=10`）
- 参照：SigNoz 同名目录
- 验收：前后各 10 行、边界（首/末条）不报错
- 依赖：T-105

### T-107 Live（1.5d）
- 产出：`container/LiveLogs/*`（EventSource `/logs/tail`，500ms 批量、上限 1000、暂停/滚动锁定）
- 参照：SigNoz `container/LiveLogs/*`
- 验收：暂停后不再追加；重连提示；DOM 上限
- 依赖：T-104

### T-108 Saved Views（1.5d）
- 产出：`container/SavedViews/*`（服务端 preset：panel/columns/filter/sort）
- 参照：SigNoz `container/SavedViews/*`
- 验收：保存→刷新→恢复；与列选择器联动
- 依赖：T-101

---

## 阶段 P2 · 指标模块（8 人日，5 个任务）

| ID | 任务 | 产出 / 参照 | 验收 | 人日 |
|---|---|---|---|---|
| T-201 | 指标目录（treemap+表） | `container/MetricsExplorer/Summary/*` ← SigNoz 同名 | 搜索/类型筛选/单位显示 | 1.5 |
| T-202 | 查询构建（聚合/分组/步长） | `Explorer/*` + `QueryBuilder` metrics 部分 | 与 SigNoz 同构；3 条查询叠加 | 2 |
| T-203 | 图表 + 图例统计 | `Explorer/*` + `@obs/charts` | **图例 min/max/avg**（SigNoz 无，我们补）；对比周期保留 | 1.5 |
| T-204 | 指标详情抽屉 | `MetricDetails/*`（纯逻辑多可搬） | 元数据/属性/关联日志·链路·告警 | 1.5 |
| T-205 | Add to dashboard / alert 深链 | Explorer hooks | 生成带 metric/agg/group 的 URL（P4 前先占位） | 1.5 |

---

## 阶段 P3 · APM 模块（9 人日，6 个任务）

| ID | 任务 | 产出 / 参照 | 验收 | 人日 |
|---|---|---|---|---|
| T-301 | 服务列表 | `pages/Services/*` | RPS/错误率/P95/上下游/健康色 | 1.5 |
| T-302 | 服务详情 5 tabs | `container/MetricsApplication/*` + `ServiceApplication` | 每 tab 图表与指标名照 SigNoz §3.2 | 2.5 |
| T-303 | 链路探索器四视图 | `container/TracesExplorer/*` | List/Table/Timeseries/Flame + 分组 | 2 |
| T-304 | 链路详情升级 | 我们现有 `trace.tsx` 改造：`<DataTable>` + 新侧栏 | 瀑布/统计/火焰图保持；侧栏四 tab | 1.5 |
| T-305 | span 侧栏 Logs tab | `components/TraceDetail/*` | 按 trace_id 查日志（复用 P1 的 API） | 1 |
| T-306 | 服务地图 | 现有 topology 换 `POST /services/map` | 真实调用关系 | 0.5 |

---

## 阶段 P4 · 基础设施（5 人日，3 个任务）

| ID | 任务 | 产出 / 参照 | 验收 | 人日 |
|---|---|---|---|---|
| T-401 | Hosts 列表 | `container/InfraMonitoringHostsV2/*` | 列/筛选/指标过滤/详情 tab | 2 |
| T-402 | K8s 五层下钻 | `container/InfraMonitoringK8sV2/*` | `?level=&parent=` + 面包屑 | 2 |
| T-403 | 详情抽屉 | 同上 `*Details/*` | 指标图 + 关联日志/链路 | 1 |

---

## 阶段 P5 · 看板 + 告警（10 人日，4 个任务）

| ID | 任务 | 产出 / 参照 | 验收 | 人日 |
|---|---|---|---|---|
| T-501 | 看板列表 | `pages/DashboardsListPage/*` | 卡片/搜索/克隆 | 1.5 |
| T-502 | 看板详情 + Panel | `pages/DashboardPage/Panels/*` | 6 种 widget、变量、布局拖拽 | 5 |
| T-503 | 告警规则 | `container/{ListAlertRules,FormAlertRules}` | `ruleType(threshold/promql/anomaly)` + 双阈值 | 2.5 |
| T-504 | 通知通道 | `FormAlertChannels` | webhook/钉钉/邮件（走我们 alert 出口） | 1 |

---

## 阶段 P6 · 网关（14.5 人日，与 P1–P5 并行）

| ID | 端点组 | 产出 | 人日 |
|---|---|---|---|
| T-601 | `query_range` v5（logs/metrics/traces + aggregations/groupBy/分页） | `server/internal/api/signozapi/query_range.go` | 5 |
| T-602 | `waterfall`（我们 spans → DFS 前序 + level） | `…/waterfall.go` | 1 |
| T-603 | 日志辅助（fields/context/livetail） | `…/logs.go` | 2 |
| T-604 | 指标辅助（catalog/metadata） | `…/metrics.go` | 1 |
| T-605 | 服务（list/detail/map） | `…/services.go` | 1.5 |
| T-606 | 基础设施（hosts/k8s） | `…/infra.go` | 1.5 |
| T-607 | 看板/告警/元数据 | `…/dashboard.go`、`…/alerts.go`、`…/meta.go` | 2 |
| T-608 | adapters（fixture/internal）+ 契约测试 | `server/internal/adapters/*`、`scripts/test/signoz-contract.py` | 0.5 |

---

## 阶段 P7 · Langfuse 侧复制（24 人日，按赛道 A 剩余 13 项）

| ID | 任务 | 参照 | 人日 |
|---|---|---|---|
| T-701 | Playground 多窗口 + 保存闭环 | Langfuse `features/playground/page/*` | 3 |
| T-702 | Automations | `schema.prisma:2435-2470` + `features/automations/*` | 2.5 |
| T-703 | 模型定义（matchPattern/pricingTiers/unit/tokenizer） | `features/models/components/*` | 3.5 |
| T-704 | Score Analytics（分布/相关/混淆矩阵） | `features/score-analytics/*` | 2 |
| T-705 | Prompt 依赖 + 文件夹 + 受保护 label | `features/prompts/components/*` | 2 |
| T-706 | Saved Views 服务端化 | `useTableViewManager` | 2 |
| T-707 | API Key 页 | `features/public-api/components/*` | 1 |
| T-708 | 观察级评论 + 徽标 | `features/comments/*` | 0.5 |
| T-709 | Sessions 保存视图 + 分页 | `features/sessions/hooks/*` | 0.5 |
| T-710 | Tag 管理 + 按标签筛选 | `features/tag/*` | 1 |
| T-711 | 批量操作（打标签/加数据集/删除） | `features/batch-actions/*` | 1 |
| T-712 | Dataset 版本化（validFrom/validTo + DatasetRuns） | `schema.prisma:1085-1130` | 2 |
| T-713 | Trace Graph（DAG，可选） | `features/trace-graph-view/*` | 3 |

---

## 阶段 P8 · 收尾（6 人日）

| ID | 任务 | 内容 | 人日 |
|---|---|---|---|
| T-801 | 删旧 mock | 删 `src/data/mock.ts` 与 12 个页面、旧断言重写 | 2 |
| T-802 | 菜单定稿 | 按新 IA 重排（可观测 5 组 + AI 4 组 + 平台） | 1 |
| T-803 | 新套件 | `ui-observe-logs/metrics/apm/infra/dashboard`（每页 ≥8 条） | 2 |
| T-804 | 文档 | `docs/ops/deploy.md` 更新双构建、`docs/ops/testing.md` 套件顺序 | 1 |

---

## 关键路径与并行

```
P0(T-001→005) 17d
   └→ 此后可分 3 条并行车道：
       车道①  P1 日志 12d → P2 指标 8d
       车道②  P6 网关 14.5d（可与 ①并行，只依赖契约）
       车道③  P7 Langfuse 24d（只依赖 P0 的 @obs/ui，与 SigNoz 侧无冲突）
   └→ 汇合：P3 APM 9d → P4 基础设施 5d → P5 看板告警 10d → P8 收尾 6d
```

**总计**：17 + 12 + 8 + 9 + 5 + 10 + 14.5 + 24 + 6 = **105.5 人日**（含 P7 全部 Langfuse 项）。
**若先做"日志 + 指标 + 网关"**（最小可用）：17 + 12 + 8 + 14.5 + 6 = **57.5 人日**。

---

## Definition of Done（每个任务）

1. `tsc --noEmit` + `vite build` 通过；
2. 新页面在 `/obs/*` 可访问，数据来自 fixture adapter；
3. 至少 1 条 Playwright 断言（真点）；
4. 无 `antd`/`@signozhq/ui`/`react-query` 新引入（ESLint 拦截）；
5. 视觉走查：深浅色两套截图各 1 张。

---

## 进度快照（2026-12-06）

| 切片 | 状态 | 产物 |
|---|---|---|
| 统一查询 API `POST /api/v1/query`（logs/scalar/series/rows） | ✅ | `server/internal/api/query.go` |
| 日志源抽象 + 确定性 fixture | ✅ | `server/internal/logs/*`（接收入口不归本平台） |
| 日志页真实数据版（P1/P2/P3/P5/P6） | ✅ | `src/pages/logs.tsx` + `src/components/logs/*`，`ui-logs` 16 条 |
| 指标查询适配（PromQL 透传，未配置→503） | ✅ | `server/internal/metrics/*` |
| 设计系统对齐 Langfuse（token 双向别名 + Table/Card/Breadcrumb） | ✅ | `packages/ui/*`、`src/tw.css` |
| 指标目录 + metadata 端点 | 🚧 | `api/metrics_api.go`、`metrics/catalog.go` |
| 指标页真实数据版 | 🚧 | `src/pages/metrics-explorer.tsx`、`src/components/metrics/*`，`ui-metrics` 待跑 |
| 跨信号实体芯片 P4 | ⬜ | `src/components/EntityChip.tsx` |
| APM 服务页并入 `/api/v1/query` | ⬜ | — |
