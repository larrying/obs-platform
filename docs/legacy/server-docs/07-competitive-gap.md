# 三方对照：Dynatrace / Datadog / Obs Platform

> 依据：Dynatrace 文档（Distributed Tracing powered by Grail、SLO app、Davis AI root cause、
> Smartscape、fieldsets、filter segments）、Datadog 文档（Agent Observability、Trace Explorer
> query syntax / facets / analytics、Patterns、Insights、Evaluations、Prompt Management）。
> 状态：✅ 已实现 · 🟡 部分实现 · ❌ 未实现

## 1. 数据模型与存储

| 能力 | Dynatrace | Datadog | Obs Platform |
|---|---|---|---|
| 存储底座 | Grail（S3 级数据湖 + DQL 引擎） | 自研索引 + 多级保留 | SQLite / ClickHouse（rollup + TTL） |
| 保留策略 | bucket + 保留期，按权限隔离 | 自定义 retention filter + 智能保留（15/30 天） | ✅ 30 天元数据 / 7 天内容 / 列级 TTL 🟡 |
| 字段级脱敏 | fieldsets（masked / sensitive fields） | Sensitive Data Scanner | 🟡 采集端正则脱敏（无字段集概念） |
| 多租户 | bucket 级权限 | org / team + RBAC | 🟡 tenant 列 + 角色，无 bucket 级隔离 |
| 冷热分层 | Grail 自动 | 索引/保留分层 | 🟡 CH `TTL TO VOLUME 'cold'` 已写 DDL，未验证 |

## 2. 查询语言

| 能力 | Dynatrace (DQL) | Datadog | Obs Platform |
|---|---|---|---|
| 关键词 | `fetch spans \| filter ...` | `service:api "timeout"` | ✅ 子串 + 短语 |
| AND / OR | ✅ `and` / `or` | ✅ `AND` / `OR` | 🟡 AND 隐式；**无 OR** |
| 否定 | ✅ `not` | ✅ `-term` | ✅ `-field:value`、`-"text"` |
| 通配符 | ✅ `matches`/`like` | ✅ `web*` | ❌ |
| 括号分组 | ✅ | ✅ `(a OR b)` | ❌ |
| 数值比较 | ✅ | ✅ `@duration:>100` | ✅ `duration:>`、`@cost:>=` |
| 关联子查询 | ✅ join / lookup | 🟡 `parent(x)` / `root` | ❌ |
| 时间函数 | ✅ `timeseries`、`makeTimeseries` | 🟡 rollup() | ❌ |
| 查询结果可复用 | ✅ notebook / dashboard 变量 | ✅ saved view / template variable | ❌（仅 URL 分享） |

## 3. 链路浏览与下钻

| 能力 | Dynatrace | Datadog | Obs Platform |
|---|---|---|---|
| 瀑布图 | ✅ PurePath（含 code-level） | ✅ Flame graph + 折叠 | 🟡 自绘瀑布，**无折叠/缩放/搜索** |
| Span 详情 | ✅ 多 tab，含 code / DB 语句 | ✅ Overview / Input-Output / Errors / Evaluations | ✅ 5 个 tab |
| 列自定义 | 🟡 有限 | ✅ 增删列、按 tag 排序 | ❌ |
| 实时流 | ✅ 实时（Grail） | ✅ **Live Search 15 分钟（不落索引）** | ❌ |
| Facet 面板 | ✅ filter segments + 推荐 | ✅ facets + **OUTLIERS 分区** + 智能建议 | 🟡 有 facet，**无搜索/无 outliers/无排除** |
| 分组分析 | ✅ DQL + notebook | ✅ group by span / parent / root，Top List | 🟡 最多 2 维，**无 Top List 图** |
| 视图保存 | ✅ user app states | ✅ saved views | ❌（本次补） |
| 导出 | ✅ DQL 导出 | ✅ 导出到 dashboard / monitor | 🟡 计划中 CSV |

## 4. 智能诊断

| 能力 | Dynatrace | Datadog | Obs Platform |
|---|---|---|---|
| 基线学习 | ✅ 自动基线（按实体/时段） | ✅ Watchdog 自动异常检测 | ❌ 固定阈值 |
| 因果分析 | ✅ Davis：Smartscape 拓扑 + 变更关联 + 根因排序 | ✅ Insights：根因 + 影响 + 证据 + 建议 | 🟡 规则匹配，无拓扑、无变更关联 |
| 问题合并 | ✅ 多个关联异常合并为一个 Problem | ✅ Insight 去重 | 🟡 同规则同对象合并 |
| 严重度/影响面 | ✅ 影响实体数、用户数 | ✅ 影响用户数 | 🟡 影响 trace 数 |
| 频繁问题 | ✅ frequent issues 识别 | 🟡 同类聚合 | ❌ |
| 变更关联 | ✅ 部署/配置/策略变更 | ✅ 部署事件 | ❌ |

## 5. SLO / 告警 / 通知

| 能力 | Dynatrace | Datadog | Obs Platform |
|---|---|---|---|
| SLI 定义 | ✅ DQL 或 metric-based | ✅ monitor-based SLO | 🟡 可用性 SLI（本次补） |
| 错误预算 | ✅ | ✅ | 🟡 计算接口已加，页面待接 |
| 燃尽率 | ✅ | ✅ | 🟡 burn rate 已算 |
| 告警规则 | ✅ alerting profiles | ✅ monitors（metric/anomaly/outlier） | 🟡 表结构有，**无通知渠道** |
| 维护窗口 | ✅ | ✅ downtime | ❌ |
| 告警分级/静默 | ✅ | ✅ | ❌ |

## 6. AI / 评估 / 实验（Datadog 强项）

| 能力 | Dynatrace | Datadog | Obs Platform |
|---|---|---|---|
| 话题聚类 | ❌（可用 DQL + 外部模型） | ✅ UMAP+HDBSCAN + AI 命名 + 层级 + Outliers + 散点图 | 🟡 规则关键词分类，无层级/无散点图 |
| 在线评估 | ❌ | ✅ 托管评估器 + 自定义 LLM-judge + 外部评估 + 用户反馈 | 🟡 评估器目录，**无执行器** |
| 标注队列 | ❌ | ✅ Annotation Queues | ❌ |
| 离线实验 | ❌ | ✅ 数据集 + 实验 + 9 维对比 + Jupyter | ❌（仅表结构） |
| Prompt 管理 | ❌ | ✅ 版本注册表 + 运行时拉取 + A/B + 灰度 | 🟡 表结构 + 关联字段 |
| 安全护栏 | 🟡 | ✅ AI Guard（注入/越狱/工具滥用） | 🟡 正则脱敏 |

## 7. 协作与平台

| 能力 | Dynatrace | Datadog | Obs Platform |
|---|---|---|---|
| 服务目录 | ✅ Smartscape 实体 + owners | ✅ Service Catalog + scorecards | 🟡 资产目录（无 owner/依赖） |
| 拓扑图 | ✅ Smartscape 实时依赖图 | ✅ Service Map | ❌ |
| Notebook / 自定义看板 | ✅ Notebooks（DQL 单元格） | ✅ Dashboards + 模板变量 | ❌（固定 8 卡） |
| 权限模型 | ✅ IAM policy + bucket/字段级 | ✅ RBAC + data access control | 🟡 4 角色，无资源级 |
| 审计 | ✅ | ✅ Audit Trail | ✅ |
| 自监控 | ✅ | ✅ | ✅ `/metrics` + 管道页 |

---

## 8. 结论：差距排序（按对 Agent 场景的价值）

**P0（不做就不像“产品”）**
1. 查询语言补 `OR` / 括号 / 通配符 —— 否则无法表达“这个服务或那个模型的错误”。
2. Trace 详情：span 折叠、全链路搜索、缩放、span 深链。
3. 列自定义 + 排序 + 保存视图（Datadog 明确能力）。
4. Facet：搜索、排除、OUTLIERS 分区。
5. Live tail（Datadog Live Search 的核心体验）。

**P1（决定能不能上生产）**
6. 告警通知渠道（Webhook / 企业微信 / 邮件）+ 静默 + 维护窗口。
7. SLO 页面 + 燃尽图 + error budget 耗尽告警。
8. ClickHouse 驱动与 Kafka 消费（已在 roadmap）。
9. 变更关联（部署事件注入）→ 让诊断从“规则”升级为“因果”。

**P2（差异化）**
10. 拓扑/服务地图（Agent → Tool → 模型供应商）。
11. 评估执行器 + 标注队列 + 离线实验。
12. 话题聚类升级为 embedding + AI 命名 + 散点图。

---

## 9. 界面交互：逐项对照（本次已改）

| 交互 | Dynatrace | Datadog | Obs Platform（改前 → 改后） |
|---|---|---|---|
| 全局跳转 | 搜索栏 | ⌘K 全局搜索 | ❌ → ✅ 命令面板（⌘K） |
| 面包屑 | ✅ | ✅ | ❌ → ✅ |
| 已选筛选条件 | ✅ segments | ✅ 查询栏 + 可移除条件 | ❌ → ✅ 可移除 chips（含排除） |
| 列自定义 | 🟡 | ✅ | ❌ → ✅ 列选择器 + 记忆 |
| 表头排序 | ✅ | ✅ | ❌ → ✅ |
| 保存视图 | ✅ user app state | ✅ saved views | ❌ → ✅ localStorage 视图 |
| 实时流 | ✅ | ✅ 15 分钟 | ❌ → ✅ Live 开关（3s 轮询） |
| 图表联动 | ✅ | ✅ 点击下钻 | ❌ → ✅ 点击时间桶/图例开关 |
| Facet 搜索/排除 | ✅ | ✅ | ❌ → ✅ 搜索 + Alt 点击排除 + OUTLIERS |
| 瀑布图缩放/折叠 | ✅ | ✅ | ❌ → ✅ 折叠 + 缩放 + 链路内搜索 |
| 加载态 | 骨架屏 | 骨架屏 | ❌ → ✅ 骨架屏 |
| 数据新鲜度 | ✅ | ✅ | ❌ → ✅ rollup 延迟指示 |
| 快捷键 | 🟡 | ✅ | ❌ → ✅ `/`、⌘K、g+o/t/p |
