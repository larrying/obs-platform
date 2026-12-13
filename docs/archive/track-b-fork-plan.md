# 赛道 B（v3）：直接 fork SigNoz 前端（**已被 v4 取代**）

> ⚠️ 用户澄清：不是 fork 仓库，而是**在自有仓库 1:1 复制实现** → 见 [`docs/archive/track-b-copy-plan.md`](track-b-copy-plan.md)（v4，58.5 人日）。
> 本文保留作为"若允许整包 fork"的对照（25 人日），两者可组合：先 fork 跑通，再逐模块内化。

> 用户决策（2026-12-05）：APM / 日志 / 指标 / 基础设施的现有界面**可以全部删除**，**完全 copy SigNoz**，不怕工作量大。
> 参考基线：SigNoz `main@7e9a1f4`（2026-12-04），`frontend/src` 2636 tsx / 95 components / 79 container。
> 本文取代 `docs/archive/rebuild-plan.md`（v2 自研方案，已作废，保留在 git 历史）。

---

## 0. 核心结论：不是"重写"，是"三个决策"

| 决策 | 选项 | 推荐 | 理由 |
|---|---|---|---|
| **D1 怎么共存** | ① 整体替换我们的前端 ② **双 SPA 共存**（我们 `/`，SigNoz fork `/obs/`） ③ 只移植部分页面到我们栈 | **② 双 SPA** | 我们的 AI 可观测 39 项是真资产，SigNoz 的 LLM Observability 弱；整体替换等于丢掉 |
| **D2 数据怎么接** | ① 改 fork 的 api 层适配我们后端 ② **做 SigNoz 兼容网关**（我们后端实现它的 v5 契约） | **② 兼容网关** | 前端零改动；契约收敛在一层，内部采集系统怎么变都只改网关 |
| **D3 怎么构建** | ① 与我们同一个 Vite/React 19 ② **独立 app（React 18 + antd 5 + @signozhq/ui）**，独立构建，双 dist embed | **② 独立 app** | SigNoz 依赖 React 18 / antd 5 / SCSS Modules / ANTLR，硬塞进我们 React 19 栈会连锁改版本 |

**结论**：`apps/observe`（SigNoz fork，独立构建）+ 我们现有 SPA + 一层 Go 兼容网关，三个东西装进同一个 Go 二进制。

```
GET /            → 我们的 SPA（AI 可观测 + 平台）
GET /obs/*       → SigNoz fork（APM / 日志 / 指标 / 基础设施 / 看板 / 告警）
GET /api/v1/*    → 我们的 API
GET /api/v5/*    → SigNoz 兼容层（新增，转发到内部采集系统 + 我们已有 traces）
```

---

## 1. 目录与构建

```
obs-platform/
├── src/                      现有 SPA（AI 可观测 + 平台），不动
├── apps/observe/             ← 新增：SigNoz fork（pnpm workspace）
│   ├── src/                 从 signoz/frontend/src 裁剪而来
│   ├── package.json         react 18 + antd 5 + @signozhq/ui + virtuoso + antlr4
│   ├── vite.config.ts       base:'/obs/', outDir:'dist'
│   └── ...
├── pnpm-workspace.yaml       packages: ['.', 'apps/observe']
├── server/web/ui/            我们 SPA 产物（embed）
├── server/web/observe/       ← 新增：fork 产物（embed）
└── server/internal/api/signozapi/   ← 新增：SigNoz 兼容网关
```

构建脚本：`rebuild.sh` 增加 `pnpm --filter observe build` → 拷到 `server/web/observe/`；`server/web/embed.go` 增加 `//go:embed observe`。

---

## 2. 裁剪清单（fork 后必须删，否则跑不起来/编译不过）

| 类别 | 具体 | 处理 |
|---|---|---|
| 多租户 / 项目 | `container/OrganizationSettings`、`OrgSwitcher`、`pages/WorkspaceLocked`、`providers/…Project` | 删页面 + 固定单 org/project 常量 |
| 计费 / Cloud | `pages/Billing`、`container/BillingContainer`、`License*`、`CloudIntegration*`、`feature-flags` | 删 |
| RBAC / 成员 | `pages/Settings/{Roles,Members,ServiceAccounts}`、`container/MembersSettings`、`AuthZ*` | 删（改用我们的 `OBS_TOKEN` 单层鉴权） |
| SSO / 登录 | `pages/Login`、`ForgotPassword`、`ResetPassword`、`next-auth` 相关 | 删（鉴权走我们网关） |
| AI（Noz） | `container/AIAssistant`、`@signozhq/noz-client`、`pages/AIAssistantPage` | 删（我们有自己的 AI 助手） |
| Integrations / Onboarding | `pages/Onboarding*`、`Integrations*`、`Questionaire` | 删（我们的 `/datasources`、`/llm/onboarding` 替代） |
| 未实现的后端模块 | `MeterExplorer`（成本）、`VolumeControl`（指标瘦身）、`ApiMonitoring`、`MessagingQueues`、`Celery`、`AuditLogs` | 先删页面与菜单项（后端不实现） |
| 移动端/实验 | `feature-previews`、`posthog`、`sentry`、`storybook`、`__tests__` | 删（减小包体） |

裁剪后预计：`container` 79 → ~35，`components` 95 → ~50，包体从 ~1.2MB gz 降到 ~700KB gz。

---

## 3. SigNoz 兼容网关（这是本方案的核心工作量）

fork 的前端不改一行，我们实现它需要的后端契约。从源码统计，**最少 15 个端点**就能让 6 个页面跑起来：

| 页面 | 端点（方法 + 路径） | 转发目标 |
|---|---|---|
| 日志 | `POST /api/v5/query_range`（`signals=logs`） | 内部日志系统 |
| 日志 字段 | `GET /api/v1/fields/keys`、`GET /api/v1/fields/values` | 内部日志字段字典 |
| 日志 上下文 | `GET /api/v3/logs/context`（`id, before, after`） | 内部日志系统 |
| 日志 Live | `GET /api/v3/logs/livetail`（SSE） | 内部流式接口 |
| 指标 | `POST /api/v5/query_range`（`signals=metrics`） | 内部指标系统 |
| 指标 目录 | `GET /api/v3/metrics`、`GET /api/v3/metrics/{name}/metadata` | 内部指标目录 |
| 链路 | `POST /api/v5/query_range`（`signals=traces`）、`POST /api/v4/traces/{id}/waterfall` | **我们已有 traces 表**（转换即可） |
| 服务 | `GET /api/v1/services`、`GET /api/v1/services/{name}/…` | 我们 `applications` + `breakdown` 聚合 |
| 基础设施 | `POST /api/v3/hosts`、`POST /api/v3/{k8s_level}/list`、`…/attributes` | 内部 CMDB/采集 |
| 看板 | `GET/POST /api/v1/dashboards*`、`…/widgets` | 我们 control plane（JSON setting） |
| 告警 | `GET/POST /api/v2/rules`、`/api/v2/channels` | 我们 alert_rules + webhook |
| 元数据 | `GET /api/v1/version`、`GET /api/v1/user`、`GET /api/v2/features` | 静态/假值（关掉 cloud 特性） |

**实现方式**：`server/internal/api/signozapi/` 下按资源拆文件，内部统一走我们已有的 `adapters`（`OBS_LOGSTORE=fixture|internal`），`query_range` 负责把 v5 的 `CompositeQuery`（`queries[].spec.filter.expression` + aggregations）翻译成内部查询。

**难点排序**：`query_range`（最大，约 3 天）> `waterfall`（1 天，从我们的 spans 组树）> services/infra（各 1 天）> 其余（0.5 天/个）。

---

## 4. 分期计划

| 阶段 | 内容 | 人日 |
|---|---|---|
| **T0 探针** | fork 仓库 → `pnpm i` → 改 `base:'/obs/'` → 本地起 dev，看到日志页（接口 404 也行） | **2** |
| **T1 裁剪** | 按 §2 删页面/菜单/依赖，直到 `pnpm build` 通过、菜单只剩 6 项 | **4** |
| **T2 网关骨架** | 15 个端点先返回 fixture（静态 JSON），前端页面全部"有数据" | **3** |
| **T3 网关真接** | `query_range`(logs/metrics/traces) + waterfall + services + infra 接内部/我们后端 | **8** |
| **T4 联调** | 双 SPA 路由、鉴权（`OBS_TOKEN` 透传）、主题（深色）、菜单入口、跳转（我们的 AI 页 ↔ SigNoz 页） | **4** |
| **T5 回归与切换** | 新套件 `ui-observe-*.mjs`（每页 ≥8 条）+ 删旧 mock 页与旧断言 + 文档 | **4** |
| **合计** | | **25** |

对比原自研方案 48 人日，**省 23 人日**。

---

## 5. 关键风险（fork 方案特有）

| 风险 | 说明 | 应对 |
|---|---|---|
| **升级成本** | fork 后与上游分叉，SigNoz 新版修 bug 我们拿不到 | 记录上游 commit；每季度 cherry-pick 安全/关键修复；改造点集中在"裁剪 + 网关"，尽量不碰业务组件 |
| **依赖黑洞** | `@signozhq/ui` 0.4.1-**rc**、design-tokens 2.8、antd 5.11、ANTLR 4.13、Monaco 0.55、react-query v3（已停止维护） | 锁死版本（pnpm-lock 入库）；不做大版本升级 |
| **两套设计系统** | fork 内部 antd + @signozhq/ui 混用 | 只改 token 注入点（`useDarkMode/useThemeConfig`）映射我们的色值，不重构组件 |
| **两套登录/路由** | 我们的会话/token 与 SigNoz 的 auth | 网关统一用 `OBS_TOKEN`；fork 里删 auth 路由，`/obs/*` 由 Go 侧校验后托管 |
| **包体** | 裁剪后 ~700KB gz，两个 SPA 共 ~1.1MB | 分路由懒加载 + 只在访问 `/obs/*` 时加载 |
| **契约漂移** | 网关实现 15 个端点，SigNoz 升级可能改请求形状 | 契约测试：用 fork 的真实请求录制为 fixture，CI 每日回放 |
| **`query_range` 复杂** | v5 的 `CompositeQuery` 有聚合/公式/分组/分页四层 | 先支持"单查询 + 1 个聚合 + 分组"，公式与多查询后续补；不支持的组合返回明确 400 并在 UI 提示 |

---

## 6. 我们要保留的（不在赛道 B 内）

| 保留 | 原因 |
|---|---|
| 我们的 AI 可观测（39 项） | 真后端 + 已完成，SigNoz 的 LLM 页弱 |
| 平台（数据源 / AI 配置 / 存储 / 审计 / 价目 / 规则） | 真后端 |
| 我们的 `OBS_TOKEN` 鉴权、多环境门户 | 内网形态 |

**跨 SPA 跳转**：SigNoz 的 trace 详情 → 我们的 `/trace/:id`（AI 页）？保持各自独立，只在顶栏提供"AI 可观测 / APM 与日志"切换。

---

## 7. 需要你确认

1. **双 SPA 共存**（推荐，保留 AI 可观测）vs **整体替换**（连 AI 页一起换 SigNoz）？
2. **T0 探针先做**（2 天，把 fork 跑起来看真页面）再决定是否全量投入？
3. 是否接受**锁死依赖版本、不做上游升级**（fork 的长期维护代价）？
