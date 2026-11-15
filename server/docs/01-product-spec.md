# Obs Platform 产品规格（对标 Datadog Agent Observability / Dynatrace）

> 本文件是开发依据。所有功能项都必须能追溯到 Datadog 或 Dynatrace 的对应能力，
> 不允许凭空发明"看起来高级"但没人用的功能。

## 0. 参考来源

| 来源 | 抓取内容 | 我们复用的部分 |
|---|---|---|
| Datadog > Agent Observability（原 LLM Observability） | Traces 列表、Trace side panel（Overview / Input-Output / Errors / Evaluations 四个 tab）、Flame graph、Operational Insights 开箱仪表盘、Patterns 话题聚类、Insights 自动诊断、Evaluations（托管评估器 + LLM-as-judge + 用户反馈 + 外部评估 + 标注队列）、Prompt Management（版本注册表）、Prompt Experimentation（A/B + 灰度）、Offline Experiments（数据集/实验/对比）、Annotation Queues、Export API、data governance | 主体信息架构、页面、交互 |
| Datadog > APM Trace Explorer | 查询语法 `service:x env:prod @attr:>=20 -"排除词"`、左侧 facet 面板、表格列、side panel peek、时间选择器、分组分析（group by） | 查询栏 + facet + 表格 |
| Dynatrace > Distributed Tracing | PurePath 瀑布图、Span 自身耗时（self time）着色、服务流 | 瀑布图渲染与瓶颈判定 |
| Dynatrace > Davis AI（Dynatrace Intelligence） | 基线 + 异常检测、因果根因、依赖拓扑、变更关联、Problems（严重度/影响/证据/建议） | 自动诊断卡片（Insights / Problems） |
| Dynatrace > SLO / Dashboards / Notebooks | SLO 目标与错误预算、可编排看板 | SLO 与运维看板 |

## 1. 三个视角（同一份数据，三种切法）

| 视角 | 角色 | 首页 | 核心问题 | 可见模块 |
|---|---|---|---|---|
| **开发视角** Dev | 应用/Agent 开发者 | Traces | "这一次为什么答错/慢/贵？改 Prompt 有没有变好？" | Traces、Span 详情、Flame graph、Prompt 版本与 Diff、Datasets & Experiments、Evaluations（我的） |
| **运维视角** Ops | SRE / 值班 | Overview（Operational Insights） | "现在健不健康？哪里在炸？影响多少用户？" | Overview、Service/Tool 健康、Errors、Alerts/Problems、SLO、Sessions、Live tail |
| **平台视角** Platform | 平台/基础设施团队 | Pipeline + Tenants | "管道扛得住吗？谁在烧钱？谁超配额？数据合规吗？" | Ingest 管道、租户与配额、存储与 TTL、RBAC/API Key、成本分摊、审计日志、数据脱敏规则 |

权限在 API 层强制：`dev` 只能看自己 team 的 trace 且不能改配置；`ops` 可看全部 trace 与告警；
`platform` 拥有管道/租户/留存配置；`admin` 全部 + 用户管理。

## 2. 功能对照表（必须实现）

| # | 能力 | Datadog / Dynatrace 原名 | Obs Platform 实现 | 视角 |
|---|---|---|---|---|
| 1 | 会话/链路列表 | Traces (prompt-response pairs) | `/traces` 表格 + facet | dev/ops |
| 2 | 统一查询语法 | `service:x @attr:>=20 -"y"` | 自研解析器：字段、短语、否定、比较、通配 | 全 |
| 3 | 链路瀑布图 | Flame graph / PurePath | 自研 SVG 瀑布：按 kind 着色 + self-time 高亮瓶颈 | dev |
| 4 | Span 详情 | side panel: Overview/Input-Output/Errors/Evaluations | 四个 tab 完全对齐 | dev |
| 5 | 开箱运维看板 | Operational Insights dashboard | Overview 页：8 个卡片 | ops |
| 6 | 话题聚类 | Patterns (hierarchical topics) | 规则+embedding 聚类，两级 topic | ops/产品 |
| 7 | 自动诊断 | Insights / Davis Problems | 规则引擎产出 Problem 卡（根因/影响/证据/建议） | ops |
| 8 | 在线评估 | Managed evaluators + LLM-as-judge + user feedback + external eval | 评估器注册表 + 运行 + 打标 | dev/ops |
| 9 | 标注队列 | Annotation Queues | 抽样入队 + 人工标注 + 一致性统计 | dev |
| 10 | Prompt 注册表 | Prompt Management（版本/运行时拉取） | prompt 版本表 + diff + 引用跳动 | dev |
| 11 | 离线实验 | Offline Experiments（数据集/实验/对比） | dataset + experiment + 指标对比 | dev |
| 12 | 会话聚合 | Sessions（多轮） | session 视图 + 轮次/成本/满意度 | ops/产品 |
| 13 | 成本 | 按 span 计费、成本看板 | 模型价目表 + 租户/团队/Agent 分摊 | platform/ops |
| 14 | 告警 | Monitors / Problems | 规则 + 状态机（open/ack/closed）+ 通知 | ops |
| 15 | SLO | SLO + error budget | 目标/预算/燃尽 | ops |
| 16 | 敏感数据 | Sensitive Data Scanner / data governance | 采集端正则脱敏规则 + 命中审计 | platform |
| 17 | 数据导出 | Export API | `/api/v1/export` 流式 JSONL | platform |
| 18 | 多租户 | 按 org/team 隔离 | tenant + team + quota | platform |
| 19 | RBAC | 角色 + 细粒度权限 | 4 角色 + 资源级 | platform |
| 20 | 审计 | Audit Trail | audit_log + 查询界面 | platform |
| 21 | 管道自监控 | Observability Pipelines | 队列深度/丢弃/延迟/背压 | platform |
| 22 | 存储治理 | Retention / TTL / 冷热 | 30 天元数据 + 7 天内容 + 对象存储归档 | platform |

## 3. 界面范式（照抄结构，不照抄像素）

### 3.1 全局框架

```
┌──────────────────────────────────────────────────────────────────────┐
│ [Logo] Obs Platform   [视角: 开发 ▾]   [环境: prod ▾] [团队: 全部 ▾]      │
│                   🔍 查询栏 (service:chat env:prod @cost:>0.01)       │
│                                     [时间范围 ▾] [自动刷新] [用户▾]   │
├──────┬───────────────────────────────────────────────────────────────┤
│ 侧栏 │  主内容区                                                     │
│ 图标 │  (面包屑 / 页面标题 / 操作按钮)                               │
│      │                                                               │
│ ▸概览│                                                               │
│ ▸链路│                                                               │
│ ▸会话│                                                               │
│ ▸话题│                                                               │
│ ▸评估│                                                               │
│ ▸实验│                                                               │
│ ▸告警│                                                               │
│ ▸平台│                                                               │
└──────┴───────────────────────────────────────────────────────────────┘
```

- 左侧栏图标 + 悬浮展开文字（Dynatrace 式），分组按视角显隐。
- 顶栏查询栏是**全局**的：在 Traces/Sessions/Patterns 页共享同一份查询条件。
- 时间范围：15m / 1h / 4h / 24h / 7d / 自定义，URL 参数可分享。
- 颜色：状态 = 绿(ok)/红(error)/黄(warn)/灰(unset)；kind = llm 紫 / tool 蓝 / retriever 青 / agent 深蓝；
  深色底 `#0e1116`，卡片 `#151a21`，边框 `#232a33`，主色 `#632ca6`(Datadog 紫) + `#1496ff`(DT 蓝)。

### 3.2 Traces 页（最核心）

```
┌ facets ─────┬─ 查询栏 + [Group by: service|model|tool|kind] ──────────┐
│ status      │ 时间分布柱状图（点击框选时间窗）                        │
│ ⬤ error 3.2%│                                                        │
│ span.kind   │ ┌────────────────────────────────────────────────────┐ │
│ ⬤ llm   612 │ │时间│服务│Agent│输入摘要│模型│耗时│token│成本│状态│ │
│ ⬤ tool  340 │ │... │... │...  │...     │... │... │...  │... │... │ │
│ model       │ └────────────────────────────────────────────────────┘ │
│ ⬤ gpt-4o 88 │  ⤷ 点击行 → 右侧 side panel (peek)                      │
│ tool.name   │                                                        │
│ user_id     │                                                        │
│ duration    │                                                        │
│ @cost       │                                                        │
└─────────────┴────────────────────────────────────────────────────────┘
```

- 表格列可增减；每行 hover 有 "在瀑布图打开"。
- Side panel 四个 tab，与 Datadog 一致：**Overview**（入参/出参/模型/token/成本/耗时分解）、
  **Input/Output**（消息数组按 role 渲染，prompt 版本 diff）、**Errors**（异常栈、finish_reason、重试链）、
  **Evaluations**（该 span 的评估分数 + 人工标注）。
- 支持 `Group by` 直接出聚合表（等价 Datadog Analytics）。

### 3.3 Trace 详情（瀑布图）

- 左：span 树，缩进 + kind 图标；右：时间条（相对 trace 起点）。
- 每条 bar 上用深色标出 **self time**，最长 self time 的 span 标红点 = 瓶颈。
- 关键路径（critical path）高亮，顶部显示 "总耗时 X ms / 关键路径 Y ms / 非关键并行 Z ms"。
- 点击 span → 底部详情区（同 side panel 四 tab）。

### 3.4 Overview（运维视角，对标 Operational Insights）

8 张卡，布局 4+4：
1. 请求量 & 成功率（大数字 + 迷你趋势）
2. 延迟 p50/p95/p99（折线）
3. 错误数 + Top 错误类型（条形）
4. Token 消耗趋势（堆叠面积 in/out）
5. 成本趋势 + 每任务平均成本
6. 模型使用占比（环形）
7. 工具成功率（条形 Top10）
8. 活跃 Problem 列表（严重度 + 影响面 + 一句话根因，点击进详情）

### 3.5 Patterns / Insights / Evaluations / Experiments

- **Patterns**：两级树（topic → subtopic），每行显示交互数、占比、平均成本、失败率；
  点击展开该 topic 的样例 trace 列表。
- **Insights（Problems）**：卡片流，字段固定为 `标题 / 严重度 / 影响(用户数·trace 数·成本) / 证据(指标+样例链路) / 建议动作`。
- **Evaluations**：左列评估器（托管 + 自定义），右列最近运行、分数分布、失败样本。
- **Experiments**：表格对比（准确率/正确性/耗时/成本/通过率），可勾选 2-5 个实验出对比柱状图。

### 3.6 Platform 视角（自研，Datadog 对应 Observability Pipelines + Usage）

- 管道健康：接收 QPS、队列深度、flush p99、丢弃、限流、WAL 积压（实时曲线）
- 租户：配额、已用量、超限行为、Top 消耗
- 存储：表大小、分区数、TTL 剩余、归档进度
- 成本分摊：团队/Agent/模型三维
- 访问控制：角色矩阵、API Key 列表（前缀 + 最后使用时间 + 轮换）
- 审计：谁在什么时候查了什么、导出了多少

## 4. 交互规范

- 所有筛选条件进 URL（可分享、可收藏）。
- 任何聚合数字可点击下钻到明细（Datadog 的 "view in traces"）。
- 时间窗支持框选（brush）联动所有图表。
- 表格支持列排序、密度切换、CSV 导出（受 RBAC 限制，导出记审计）。
- 全部页面 3 秒内首屏（本地 SQLite）/ 1 秒内（CH 预聚合）。

## 5. 明确不做（一期）

- Notebook/自定义看板编排（后续做，先固定 8 卡）
- 会话回放（Session Replay 视频级）
- 实时 tail 的日志全文检索
- 灰度发布 Guarded Rollouts（只有实验对比，不做自动回滚）
