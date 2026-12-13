# 赛道 B（v5）：在自有仓库复制 SigNoz 实现（单 SPA，无兼容网关）

> **最新决策（2026-12-06，覆盖本文下方 v4 细节）**
> 1. **不做双 SPA**：统一到 React 19 + Tailwind + Radix 后，`/obs/*` 前缀与第二次构建全部取消，APM/日志/指标/基础设施就是同一 SPA 里的普通路由。
> 2. **不做 SigNoz 兼容网关**：前端允许改，统一走 `POST /api/v1/query`（9 字段）+ 领域端点；抄来的页面改数据调用，不镜像 v5 CompositeQuery。
> 3. **不做日志/指标接入**：公司已有采集系统，本平台只查询（`OBS_LOGSTORE` / 指标数据源适配）。
> 4. **交互标准 = 参考 + 提升**，不是复刻：见 [`interaction-design.md`](../product/interaction-design.md)。
> 5. 下方"依赖 7 件套"中 antd / @signozhq/ui / react-query v3 / i18next 已全部否决；`@obs/ui` 改为搬 Langfuse 的 Radix+Tailwind 组件。



> 用户澄清（2026-12-05）：**不是 fork 仓库**，而是**参考 SigNoz 源码，在我们的仓库里 1:1 复制实现**。
> 参考基线：SigNoz `main@7e9a1f4`（2026-12-04），`frontend/src` 2636 tsx。
> 与 v3（fork）的区别：代码进我们仓库、我们掌控目录与构建；**但依赖与接缝必须按 SigNoz 的来**，否则复制过来的代码跑不起来。

---

## 0. 一句话说清"1:1 复制"意味着什么

SigNoz 的页面代码不是孤立的 TSX，它依赖 7 样东西。**复制代码 = 同时接受这 7 样依赖**，否则就要逐个改造（改造量 ≥ 重写）：

| 依赖 | 版本 | 复制的代码里多少地方用 | 我们的选择 |
|---|---|---|---|
| `antd` | 5.11 | 449 个 tsx | **引入**（否则 Table/Form/Select/Modal 全要重写） |
| `@tanstack/react-table` + `react-virtuoso` | 8.21 / 4.0 | 表格与虚拟列表 | **引入** |
| `react-query` | **v3.39** | 几乎所有数据 hook（`useQuery/useMutation`） | **引入 v3**（v5 的 API 差异大，改造会污染每个文件） |
| `nuqs` + `react-router` | 2.8 / **7.18** | URL 状态、`useNavigate/useSearchParams` | **引入**（我们现有是 hash 路由，需挂载兼容层） |
| `antlr4` | 4.13 | 查询 DSL 解析（`parser/FilterQuery*`） | **引入**（自己写解析器要重做语法） |
| `i18next` | 21 | `t('...')` 遍布页面 | **引入 + 中文包**（剥离 i18n 要改每个文件） |
| SCSS Modules + `styled-components` | — | 490 个 `.module.scss` + 45 个 styled | **引入**（Vite 原生支持 SCSS） |

**总包体代价**：新增 ≈ 2.2MB gz（antd 1.2 + 其它 1.0）。只在 `/obs/*` 路由懒加载，不影响我们主页。

---

## 1. 目录与构建（进我们仓库）

```
obs-platform/
├── src/                       我们现有 SPA（AI 可观测 + 平台）—— 不动
├── src/observe/               ← 新增：1:1 复制的 SigNoz 代码
│   ├── container/                 （从 signoz 复制，79 → 裁剪到 ~35）
│   ├── components/                （95 → ~50）
│   ├── pages/                     （只留 logs/traces/services/infra/dashboard/alerts）
│   ├── api/                       axios + 生成的 services（保留，只改 baseURL）
│   ├── parser/                    ANTLR 生成的 FilterQuery
│   ├── hooks/ lib/ utils/ store/ providers/ types/
│   ├── styles.scss + *.module.scss + periscope/
│   └── index.tsx                  mount 到 `#observe-root`
├── pnpm-workspace.yaml        packages: ['.', 'src/observe']  ← 独立 node 项目（不同 React 版本）
└── server/web/observe/        ← 构建产物（embed）
```

**关键：`src/observe` 作为独立 pnpm 子包**（`react@18.2 + antd@5.11`），与根 `package.json`（`react@19`）隔离。Vite 分两次构建：
`vite build`（我们） + `vite build --config src/observe/vite.config.ts`（observe，`base:'/obs/'`）。

---

## 2. 三个必须做的"接缝改造"（这是全部适配工作）

复制过来的代码**只改这三处**，页面组件本身 0 改动：

### 接缝 1 · API baseURL + 鉴权（1 天）

`src/observe/api/index.ts`（SigNoz 的 axios 实例）改两行：
```ts
baseURL: '/api'                       // 指向我们网关
// 删掉：Authorization: Bearer <next-auth 的 token>
headers: { 'X-Obs-Token': localStorage.getItem('obs:token') ?? '' }
```
**其余 api/ 目录原样保留**（37 个 service + 生成的 types），因此页面里的 `useGetLogsList`、`queryRangeV5` 等调用零改动。

### 接缝 2 · 路由与挂载（1 天）

- 我们主 SPA 只加一条路由：`/obs/*` → 懒加载 `observe/index.tsx` → 它内部用 **react-router v7 的 `createBrowserRouter`** 自己管子路由（`/obs/logs`、`/obs/traces`…）；
- Go 侧：`GET /obs/*` 返回 `server/web/observe/index.html`（SPA fallback），`GET /obs/assets/*` 走静态；
- 顶栏跨区切换：我们 SPA 加「APM 与日志 →」按钮（`href="/obs/logs"`），observe 侧 Header 加「AI 可观测 →」（`href="/"`）。

### 接缝 3 · 主题与中文（2 天）

- 主题：SigNoz `hooks/useDarkMode/index.tsx:152 useThemeConfig()` 是**唯一注入点**，把色值映射成我们的 token（`--page/--surface/--line/--t1/--primary`），深色跟随我们 `obs:theme`；
- 中文：引入 `i18next` + 我们写 `zh` 资源（按页面 `t('...')` key 收集，约 1200 条），保留 `en` 兜底；
- 去掉 `posthog/sentry`、`feature-flags`、`Noz AI`、`Billing/License/RBAC/Org` 相关 provider。

---

## 3. 复制范围（按优先级）

| 批次 | 模块 | 复制目录 | 人日 |
|---|---|---|---|
| R1 | **日志** | `container/{LogsExplorer*,LogDetailedView,LogsContextList,LiveLogs,SavedViews,QueryBuilder*}`, `pages/Logs*` | 5 |
| R2 | **指标** | `container/{MetricsExplorer/**,MeterExplorer（跳）}`, `components/QueryBuilderV2` | 4 |
| R3 | **APM** | `pages/{Services*,Trace*,AllErrors}`, `container/{ServiceApplication,MetricsApplication,TracesExplorer,AllError}`, `components/TraceDetail*` | 5 |
| R4 | **基础设施** | `container/{InfraMonitoringHostsV2,InfraMonitoringK8sV2}` | 3 |
| R5 | **看板 + 告警** | `pages/{DashboardPage,DashboardsListPage,AlertList,CreateAlert,AlertDetails}`, `container/{CreateAlertRule,FormAlertRules,ListAlertRules,FormAlertChannels}` | 6 |
| R6 | 公共件 | `container/AppLayout`、`components/{Header,SideNav,DraggableTableRow,TanStackTableView,VirtualTable,QueryBuilder*}`、`hooks/`、`lib/`、`utils/` | 4 |
| **合计** | | | **27** |

> 每批的"复制"包含：拷文件 → 删掉 SaaS/RBAC/Noz 引用 → 补 import 路径 → 跑 `tsc` → 页面能渲染（数据来自网关 fixture）。

---

## 4. 后端：SigNoz 兼容网关（前端 0 改动的前提）

`server/internal/api/signozapi/`，15 个端点（详见 `docs/archive/track-b-fork-plan.md` §3）：

| 组 | 端点 | 人日 |
|---|---|---|
| `query_range` v5（logs / metrics / traces 三种 signals + aggregations + groupBy + 分页） | `POST /api/v5/query_range` | 5 |
| 链路瀑布 | `POST /api/v4/traces/{id}/waterfall`（从我们 spans 组树） | 1 |
| 日志辅助 | `fields/keys` · `fields/values` · `logs/context` · `logs/livetail`(SSE) | 2 |
| 指标辅助 | `GET /api/v3/metrics` · `…/{name}/metadata` | 1 |
| 服务 | `GET /api/v1/services` · `/services/{name}/*` | 1.5 |
| 基础设施 | `POST /api/v3/hosts` · `/api/v3/{level}/list` · `/attributes` | 1.5 |
| 看板/告警 | `/api/v1/dashboards*` · `/api/v2/rules` · `/api/v2/channels` | 2 |
| 元数据/特性 | `/api/v1/version`·`/user`·`/api/v2/features`（假值） | 0.5 |
| **合计** | | **14.5** |

内部统一走 `adapters`（`OBS_LOGSTORE=fixture|internal`），先 fixture 后真接。

---

## 5. 总工期

| 阶段 | 内容 | 人日 |
|---|---|---|
| V0 | 子包隔离 + 双构建 + `/obs/*` 托管 + 依赖打通（含 React18/19 并存验证） | 3 |
| V1 | 三个接缝（API/路由/主题+中文） | 4 |
| V2 | 复制 R6 公共件（布局/导航/表格/查询构建器） | 4 |
| V3 | 复制 R1–R5 六个模块 | 27 |
| V4 | 网关 15 端点（fixture → 真接） | 14.5 |
| V5 | 联调 + 回归 + 删旧 mock 页/断言 + 文档 | 6 |
| **合计** | | **58.5** |

比 v3（fork，25 人日）多 33 人日——多出来的是"拷代码后的适配与重建"。**换来的是：代码进我们仓库、可自由裁剪、不背上游分支。**

---

## 6. 与 v3（fork）的取舍

| 维度 | v3 fork | v4 1:1 复制（本文） |
|---|---|---|
| 工期 | 25 天 | 58.5 天 |
| 代码归属 | 我们的仓库（但整包引入） | 我们的仓库（按模块引入，可删可改） |
| 上游修复 | 可 cherry-pick | 需手工比对 |
| 裁剪自由度 | 中（整包结构） | 高（逐文件） |
| 风险 | 分叉失控 | 工期长、复制遗漏 |

**建议**：如果目标是"先把 4 个域跑起来、尽快替掉 mock"，选 **v3**；如果目标是"长期自主可控、随时能改"，选 **v4**。两者可以组合：**先 v3 跑通（2 周），再按 v4 方式逐模块"化整为零"改造**。

---

## 7. 需要你确认

1. **v3（fork，25 天先跑通）→ 再逐步内化** vs **直接 v4（58.5 天全量复制）**？
2. 如果 v4：是否接受引入 `react-query v3`（已 EOL）与 `@signozhq/ui rc` 这两个"老旧/预发布"依赖？（这是复制代码的硬前提）
3. 中文翻译：**保留 i18next + 写 1200 条中文**，还是**去掉 i18n、直接硬编码中文**（后者省 1 天，但后续页面上新要手改）？
