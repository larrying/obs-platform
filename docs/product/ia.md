# 信息架构（对标 Datadog 导航）

## 为什么改

旧左栏是「观测 / 领域 / AI / 排查 / 平台」五个自造分组，问题：
- 「应用」和「服务」是同一个东西的两种叫法；「质量」看不出是评估；「Agent」既像产品名又像页面名
- 「领域」把日志、中间件、数据库、主机混在一起，与 Datadog 的 Logs / Metrics / Infrastructure 三段对不上
- LLM 相关页面散落在「AI」「观测」「排查」三组里，Datadog 是一个独立的 **LLM Observability** 产品面

## 新结构（10 组 / 30+ 项）

| 分组 | 项目 | 说明 |
|---|---|---|
| 概览 | 概览 | 与 Datadog Dashboards/Overview 对应 |
| **AI 可观测** | 应用与智能体 / LLM 链路 / 会话 / 评估器 / 评分分析 / 评分维度 / 标注队列 / 评估计划 / 数据集与实验 / Prompt / Playground | 对应 Datadog LLM Observability 与 Langfuse 功能面；应用/智能体合并为单入口，页内双 Tab，`/llm/apps` 与 `/llm/agents` 深链保留；APM 菜单固定为 服务/链路/服务地图/异常 四项 |
| APM | 链路探索 / 服务 / 服务地图 / 错误追踪 | 对应 Datadog APM（Traces / Services / Service Map / Error Tracking） |
| 日志 | 日志探索 / 管道 | 对应 Logs（Explorer / Pipelines） |
| 指标 | 指标探索 | 对应 Metrics Explorer（数据源：Prometheus） |
| 基础设施 | 主机 / 容器 | 对应 Infrastructure（Hosts / Containers） |
| 告警 | 监控器 / 事件 / 静默 / 通知渠道 | Datadog 叫 Monitors + Events；「告警」只是其中一种状态 |
| 事件管理 | SLO / 值班 | Datadog Incidents & On-Call（我们暂不做 Incident 流程） |
| 看板 | 看板 | Dashboards |
| 管理 | 数据源 / 存储 / 访问与密钥 / 审计 / 用量 | Organization / Admin |

## 数据源约束（故意比 Datadog 少）

内部系统只接 3 类，不再扩：
- 指标：**Prometheus**（PromQL）
- 链路：**OTel**（LLM/新服务，OTLP/HTTP+gRPC）；SkyWalking 已下线（2026-12-08 删除相关代码）
- 日志：**HTTP（obs-v1 契约）**，内部日志系统提供，本平台只查询不存储（Doris/ES 已下线）

## 真实 vs 示例

- 真数据：概览、APM 全部、LLM 的链路/会话/话题/评估/Prompt/实验、SLO、看板、监控器、平台存储
- 示例数据（页面显式标「示例数据」）：日志三页、指标探索、主机、容器、事件、值班、用量、标注队列（人工结论未接后端）

## review loop 记录（3 轮）

**rv1（LLM 页 + 会话 + IA）**
- 已修：LLM 链路补输入/输出预览列（后端 `preview=1` 才做相关子查询，避免拖慢其它页）、工具与会话可点、分面勾选态/排除、分页、行操作「加入标注队列」、会话页对话视图 + 评估覆盖 + 检索、左栏同 path 多 tab 不再同时高亮、成本指向真实成本 tab、⌘K 收录新页。
- 已知未做：span 级列表（按 kind 切换）、Improve Playground 复现。

**rv2（非 LLM 页 UI）**
- 已修：Chart 支持 area/bar，Metrics Explorer 的图型切换与 PromQL 标签过滤真正生效（过滤不到就空图，不假装有数据）；Log Explorer 直方图刷选、事务真出分组表、列选择；Events 改成按 kind/service/source 堆叠的时间线 + 分组条 + 对象可跳；Containers 加分面与详情页（CPU/内存/进程/日志 tab）；/metric 改成真正的指标探索页。
- 已知未做：hosts 仍是简化列表；日志三页仍是 mock。

**rv3（收尾）**
- 已修：日志页读 URL 的 `q`（从服务页/容器页跳转生效）、示例日志不再提供假的「打开链路」（点了必 404）、概览在聚合覆盖不足时显式标注「聚合覆盖 Xh/Yh，明细以链路页为准」、指标空序列不再显示 Infinity、帮助改成站内弹窗、成本/用量重复菜单合并。

## 导航层级（2026-11 调整）

反馈：「菜单看上去好乱，一级菜单和二级菜单都看不出来」。根因是 10 组 30+ 项全部平铺、组标题只是 11px 灰字，父级比子级更小更淡。

现在的结构：
- **L1 = 8 个可折叠分组**（图标 + 名称 + 子项数 + 箭头）：AI 可观测 / APM / 日志 / 指标与基础设施 / 告警（含 SLO）/ 平台，加两个直链 **概览**、**看板**。
- **值班（On-Call）页面已删除**：排班/升级由内部告警平台负责，Obs 不重复建设。
- **L2 = 缩进 20px 的页面项**，左侧一条细导引线；当前项用 2px 品牌色竖条高亮。
- 只展开当前路由所在组（详情页按 `/apm/traces/`、`/apm/services/`、`/apm/exceptions/`、`/llm/traces/`、`/llm/apps/`、`/sessions/`、`/alerts/`、`/containers/` 映射到组），其余收起；手动展开状态存 localStorage。
- 1366×768 下收起态 9 行 = 约 320px，不再出现“2.5 屏菜单”。

## 告警：改为对接公司内部告警平台

结论（reviewer + 决策）：**Obs 不做告警生命周期**，只产出事件，分组/升级/值班/通知全部交给内部平台。

- **删/降级**：本地通知渠道（webhook/企微/邮件）、静默入口、ack/close 的本地语义（保留只读状态，关闭时发 resolved 事件并静默到指标恢复）、告警详情页不再复刻 Monitor 详情。
- **保留**：规则定义（metric/comparator/threshold/window/for_s/severity/scope/group_by）、NO DATA 四策略、multi-alert 分组、评估预览、立即评估。
- **交付契约（schema_version 1）**：`firing|updated|resolved|nodata|test`；必填 `event_id`（幂等键）、`fingerprint`（规则+分组）、`rule{...}`、`status/value/unit`、`occurred_at/started_at`；可选 `resolved_at/duration_s/labels/links/text`。
- **可靠性**：HMAC-SHA256（`X-Obs-Signature`）、`X-Obs-Event-Id` 幂等头、重试 1s→4s→16s、每次尝试写 `alert_deliveries`、UI 可看失败原因并手工重发、`POST /webhook/test` 发送测试事件。
- **配置**：`OBS_ALERT_WEBHOOK_URL/_SECRET/_ENABLED`，或用「监控器 → 告警投递」在 UI 里改（存控制面，重启保留）。

## 服务分两类（2026-11）

| | LLM 服务 | 标准服务 |
|---|---|---|
| 菜单 | APM › **服务**（`/apm/services`，页内筛「LLM 服务」）；AI 可观测 › **应用与智能体**（`/llm/apps`） | APM › **服务**（`/apm/services?type=standard`） |
| 判定 | 窗口内存在 **model 非 unknown** 的调用 | 其余（传统 HTTP/gRPC/任务服务） |
| 关注 | 模型 / Token / 成本 / 评估 | RED / 依赖 / 实例 / 日志 |

- 同一张服务表用 `?type=` 切换三种视图（全部 / LLM 服务 / 标准服务），行内带类型徽标；
- 默认隐藏 `selftest-*` 一次性服务，可勾「含自检流量」；
- **分类判定暂用启发式**（是否存在模型调用），后端 `service.type` 字段留到下一轮再做；
- 当前环境只接入了 LLM 服务，「标准服务」会显示明确空态（说明要接普通 OTel / OpenTelemetry SDK），不假装有数据。

## 2026-11-18 · 指标与基础设施拆分（按 Datadog 的两条轴）

原来的 L1「指标与基础设施」把**查询工具**（指标探索）和**资源清单**（主机/容器）拼在一起，
名字里出现"和"就是 IA 混轴的信号。Datadog 的做法是两条独立 L1：

- `Metrics`：Custom Metrics / **Explorer** / **Catalog** / Derived Metrics / Units
- `Infrastructure`：**Host List** / **Container Monitoring** / Processes / Serverless / Network / Storage
- `Database Monitoring` 是**独立产品线**（query samples/plans/schemas，且能和链路对上）
- 中间件（Kafka/Redis/Nginx）**没有独立页面**，靠集成仪表盘 + 指标维度（Kafka 另有 Data Streams Monitoring）

我们的落地（保持 3 类数据源约束，不引入 DBM 采样）：

```
指标
  └ 指标探索
基础设施
  ├ 主机      /hosts        (+ /hosts/:name 详情)
  ├ 容器      /containers   (+ /containers/:name 详情)
  ├ 数据库    /databases     ← 之前代码已写好但无路由
  └ 中间件    /middleware    ← 同上
```

配套约束：

1. **KPI 与实例表同源**：每个 KPI 声明 `col`（对应实例列）与可选 `where`（如 `engine=mysql`），
   KPI = 适用实例该列的均值，并在 foot 标注「N 个实例均值」；图表按实例合计生成且末点锚定到合计值。
2. **统一资源命名**：主机名 = `node-prod-01..03`，容器按 node 归档，主机详情能列出该机容器。
3. **交叉链路**：容器节点 → 主机详情；容器详情 → 日志探索（带容器名）；服务详情「依赖」tab → 数据库/中间件页。

### APM 组（同批调整）

```
APM
  ├ 服务      /apm/services
  ├ 链路      /apm/traces（探索 / 漏斗 Tab）
  ├ 服务地图  /apm/service-map
  └ 异常      /apm/exceptions
```

- 「服务」不再硬编码 `?type=standard`：用户先看到服务全集，再用类型 tab 收敛；
  `?type=standard` 仍归属「服务」，`?type=llm` 归属「AI 可观测 › LLM 应用」（两者高亮互不串）。
- 链路 ID 统一显示后 12 位（前缀常为零，`slice(0,16)` 会让 20 行全部长一样）。
- 错误追踪：空态给出三个出口（看已恢复 / 看错误链路 / 看服务地图）；行内直接「确认 / 关闭」，
  删除不可达的抽屉死代码；错误态「重试」真正触发重取。
- 服务页「下一步」按视角分流：LLM 视角→LLM 链路/评估，普通视角→服务地图/依赖/错误追踪。
- 会话错误数按“链路里出现过 error span”统计（原来只看根 span，LLM 子 span 报错时会话永远 0）。

### 日志 + APM 交互补齐（同批）

| 问题 | 修法 |
|---|---|
| 日志/管道筛选不进 URL | 日志 `win/q/group/idx/trace`、管道 `tab` 全部走 `useUrlState` / `useHashTab` |
| 链路页 20 行 ID 全 0 | 显示后 12 位 + 全文 tooltip |
| 链路分面“共 N 个 span”是各组均值 | 分面已是 trace 口径，改为「N 条链路 · 与表格同口径」 |
| 无 LLM 的窗口仍显示 Agent/成本列 | 按数据裁剪：没有模型调用就不显示 Agent / 成本列 |
| 服务详情只有链路/失败/依赖 | 补「日志」tab（示例日志 + 跳日志探索）；四件套对齐 Datadog Service Page |
| 服务地图标题 6 条 vs 过滤行 2 条 | 标题统一用过滤后的 `edges.length`；tool/model 节点不再挂「打开服务页」，改为「看该节点的链路」；明细表可点行 |
| 旧 `/problems/compare` 已随旧问题页面下线 | 异常页面为只读 Exceptions 模型（APM 异常）；跨异常对比不保留旧问题对比页 |
| 管道启停是 Pill，看着像开关 | 状态列改成真按钮（本地切换 + toast），新建处理器改 disabled + tooltip |

## 2026-11-18 · 删 /agent、平台摊平成 4 页（评审结论落地）

### AI 可观测
- **删除 `/agent`（Agent 概览）**：4 个 tab / 6 个 KPI 全部来自 `/overview`、`/apm/traces`、`/apm/exceptions`、`/sessions`，
  与「概览」「链路」「错误追踪」「会话」逐字重复，且不含任何 agent 维度。
- Agent 维度改由 **LLM 链路 › 按维度分组 › Agent** 承担：走 `AgentBreakdown`（按链路归属），
  新增**错误率列**，token/成本不再为 0。
- 服务详情补 **LLM tab**：模型分布（错误率/p95/token/成本）、工具失败率、Token 效率、Prompt 版本。

### 平台
```
平台
├ 接入与数据源  /datasources        3 类数据源 + 采集管道 + 接入自检（tab 进 URL）
├ 成本与用量    /cost              真数据 + 时间范围 + Agent/模型/服务 维度（不再嵌套 tab）
├ 存储与保留    /platform/storage  保留口径合并为一行；校验聚合有二次确认 + 审计提示
└ 访问与审计    /platform/access   密钥（状态/权限）+ 审计（操作者/角色/IP/详情，可搜索）
删除：/usage（并入 /cost）、/platform 的 7-tab 外壳、目录 tab
```

### 顺带修掉的数字错误
| 问题 | 原因 | 修法 |
|---|---|---|
| 成本「按 Agent」金额与 Token 全 0 | agent 维度按 `kind='agent'` 取根 span，根 span 没有 token | 新增 `AgentBreakdown`：按链路归属聚合（12/8、1800/1200 token、$0.0079/$0.0067） |
| `kind:llm` 下按 agent 分组为空 | `fieldCond` 又叠了 `kind='agent'`，条件互斥 | `kindCond`：查询已限 kind 时不再叠加 |
| 审计「操作者」永远是「—」 | 前端读 `actor`，后端返回 `user` | 字段对齐，并补 role / IP / 详情列 |
| 用量页 $1582.34 vs 真实 $0.0146 | `/usage` 全 mock | 删除该页，用量并入 /cost（数据源用量标「未接入计量」） |

## 2026-11-18 · 下线「看板」L1（方案 C）

评审结论：`/dashboards` 的数据源只有链路 6 个指标（`/series` + `/analytics`），
没有任何日志/指标/主机/中间件 widget；全站 0 处「加到看板」入口；没有只读分享与权限；
种子看板还只是「LLM 应用总览」。它实质是"可编辑的概览，但信号比概览更少"，
因此**不再单独占一个一级菜单**。

删除内容：
- 前端：`src/pages/dashboards.tsx`、`/dashboards` 与 `/dashboards/:id` 路由、L1「看板」、
  详情页归属、命令面板项、`agentApi.dashboards/saveDashboard/deleteDashboard` 与 ADashboard 类型；
  顺带删掉 KPI 卡片上那个永远 disabled 的「导出到看板」假按钮。
- 后端：`/api/v1/dashboards`（GET/POST/DELETE）、`handleDashboards`、control 侧
  Dashboard 类型与 CRUD 方法、首启种子看板（`dashboards` 建表语句保留；不提供历史数据迁移）。
- 保留能力：**TV 值班视角**由概览承担；种子看板里的「成本最高的模型」并入概览新增的
  「模型分布」卡片（调用/错误/p95/成本），其余 KPI/曲线/服务分布概览本来就有。

## 服务与智能体（应用并入 service）

| | APM › 服务 | AI 可观测 › 应用与智能体 |
|---|---|---|
| 主键 | `service` | 服务 = 业务应用身份；智能体 = 执行主体，二者都归到 `(namespace, service)` |
| 服务来源 | `resource.service.name` | OTel / Phoenix / Langfuse：`service.name`（原生 Phoenix 缺失时可兜底 `openinference.project.name`）；Dify Phoenix：`resource.instance_id` |
| 智能体来源 | 不展示 | OTel：`gen_ai.agent.name` / `agent.name`；Phoenix：`agent.name`；Dify Phoenix：`metadata.app_id`（缺省回退 `resource.openinference.project.name`）；Langfuse v4：`agent.name` / `gen_ai.agent.name` / `lc_agent_name` |
| 页面 | 列表 → 详情（链路 / 失败链路 / 资源 Endpoint / 错误聚类 / 依赖 / 日志） | 单入口「应用与智能体」：应用 Tab 看服务与量级，智能体 Tab 看执行主体；两个 Tab 均支持下钻链路 |
| 关联 | 列表里 LLM 服务带徽标 → `?service=`；详情顶部「LLM 服务 →」 | 服务行 → `?query=service:<name>`；服务/智能体相互跳转保留查询；评估页按服务过滤 |
| 不做什么 | 不再有 LLM tab | 不做 RED 排障大页；不维护 `app` / `app_id` / `app_mode` / `agent_type`；Dify `metadata.app_name` / `app_mode` 不参与任何平台维度 |


## 命名空间（namespace）

- 来源优先级：`obs.namespace` > `service.namespace`（OTel 标准）> `sys` > `service → namespace` 映射表（平台维护）> `unknown`
- 存储：`spans/traces/metrics_1m/eval_scores` 的 `namespace` 列 + `(namespace, start_ms)` 索引
- 口径：**服务主键是 `(namespace, service)`**，两个命名空间里同名的服务是两行（否则调用数/成本/评估会合并）
- 查询：DSL `namespace:`（别名 `ns:` / `sys:`）；`/services?namespace=`；分面「命名空间」
- 映射表：`GET|POST /api/v1/service-namespaces`（支持 `items[]` 批量导入与同步）

## 命名空间标识与展示（约定）

- **参数一律用 id，界面显示中文**：
  - 命名空间：`namespace=ns_xxxxxxxxxx`（由命名空间名稳定派生：`sha1(name)[:10]`），中文名存在 `namespaces` 注册表，`GET /api/v1/namespaces` 提供 id→name
- **命名空间是强制单选作用域**：没有「全部命名空间」，否则跨命名空间求和必然失真。
- 绑定命名空间的两种方式：
  1. 数据侧：`obs.namespace` / `service.namespace`（Collector 可统一注入），摄入时换成 id；
  2. 平台侧：`POST /api/v1/service-namespaces`（service → namespace），仅在没有属性时兜底。

## 2026-12-20 · AI 可观测菜单按 Langfuse 功能面重排（Phase 1）

对齐 Langfuse 的信息架构，把侧栏新增/调整项按「观测 / 评估 / 构建」分段；APM 菜单保持 `服务 / 链路 / 漏斗 / 服务地图 / 异常` 不变。

```text
AI 可观测
├ 观测
│ ├ LLM 链路      /llm/traces
│ ├ 会话          /sessions
│ └ 应用与智能体  /llm/apps（页内 Tab：应用 / 智能体；/llm/agents 深链保留）
├ 评估
│ ├ 评估器        /quality?tab=evals
│ ├ 评分分析      /score-analytics
│ ├ 评分维度      /score-configs
│ ├ 标注队列      /annotations
│ ├ 评估计划      /monitors?kind=eval_schedule
│ └ 数据集与实验  /quality?tab=experiments
└ 构建
  ├ Prompt        /quality?tab=prompts
  └ Playground    /llm/playground

告警
├ 告警规则        /alerts
├ 指标监控        /monitors?kind=metric
├ 告警自动化      /automations
├ 告警投递        /alerts?tab=channels
├ SLO             /slo
└ 事件            /events
```

兼容与口径：
- 旧深链保留：`/quality?tab=evals|scores|prompts|experiments`、`/llm/agents`、`/monitors`、`/automations`；`/experiments/:id` 仍归属 AI 可观测。
- 原侧栏单入口「Prompt 与实验」拆成 `Prompt` 与 `数据集与实验`；页内保留二级切换，页面标题随 tab 显示；这两个页面不再显示「评估器 / 评分记录」交叉 Tab，避免与当前内容无关。
- 侧栏、命令面板与页面统一使用「评分维度」。
- `/monitors` 按 `?kind=` 区分内容：缺省/`eval_schedule` 为「评估计划」（AI 可观测），`metric` 为「指标监控」（告警）；原 `/monitors` 深链兼容为评估计划。
- 「LLM 服务」与「智能体」合并为侧栏和命令面板的单入口「应用与智能体」（`/llm/apps`）：页内 Tab 切换「应用 / 智能体」，`/llm/agents` 深链保留并自动选中智能体 Tab，查询参数随切换保留；两者始终归属 AI 可观测。
- **应用** = `service` 维度；**智能体** = 显式执行主体，不再区分工作流/对话流/智能体等类型。四种格式分别按 OTel / Phoenix / Dify Phoenix / Langfuse v4 的映射表读取。
- Dify Phoenix 固定 `resource.instance_id → service`、`metadata.app_id → agent / agent_id`（`metadata.app_id` 为空时回退 `resource.openinference.project.name`）；`metadata.app_name` / `app_mode` 只保留原始值；节点 span 不污染两维。
- 智能体页不提供类型筛选；`openinference.span.kind` / `langfuse.observation.type` 只用于 span 类型。
- 菜单项和页面标题统一为「评估器」，避免与「评估」小节标题连在一起时出现两个同名入口；`/quality?tab=evals` 深链保持不变。

## 2026-12-23 · AI 可观测与 APM 路由归属收敛

菜单归属只看**路径**，不再靠 query 参数（`?type=llm` / `filter=kind:llm` / `?kind=eval_schedule`）判断，避免清空筛选或下钻时跳到对方菜单：

| 产品面 | 列表 | 详情 | 监控 |
|---|---|---|---|
| AI 可观测 | `/llm/traces`、`/llm/apps`、`/llm/agents` | `/llm/traces/:id`、`/llm/apps/:name` | `/llm/monitors`（评估计划） |
| APM | `/apm/services`、`/apm/traces`、`/apm/traces/funnels`、`/apm/service-map`、`/apm/exceptions` | `/apm/services/:name`、`/apm/traces/:traceId`、`/apm/traces/funnels/:funnelId`、`/apm/exceptions/:groupId` | — |
| 告警 | — | — | `/monitors`（指标监控） |

APM 菜单固定为四项：服务 / 链路 / 服务地图 / 异常；链路模块内为「探索 / 漏斗」两个 Tab。按 APM 重构设计不保留旧 APM 路由兼容：`/apps`、`/traces`、`/trace/:id`、`/traces/funnel`、`/topology`、`/problems*` 已从路由表删除；旧 `/problems` 工作流页面不再属于 APM 异常。`/monitors?kind=eval_schedule` 仍兼容到 `/llm/monitors`。同一页面组件复用（`profile="llm|apm"`），但 URL 与侧栏归属只由路径决定；LLM 视图清空筛选后仍强制保留 `kind:llm` 作用域。
