# 信息架构（对标 Datadog 导航）

## 为什么改

旧左栏是「观测 / 领域 / AI / 排查 / 平台」五个自造分组，问题：
- 「应用」和「服务」是同一个东西的两种叫法；「质量」看不出是评估；「Agent」既像产品名又像页面名
- 「领域」把日志、中间件、数据库、主机混在一起，与 Datadog 的 Logs / Metrics / Infrastructure 三段对不上
- LLM 相关页面散落在「AI」「观测」「排查」三组里，Datadog 是一个独立的 **LLM Observability** 产品面

## 新结构（10 组 / 30 项）

| 分组 | 项目 | 说明 |
|---|---|---|
| 概览 | 概览 | 与 Datadog Dashboards/Overview 对应 |
| **LLM 可观测** | LLM 链路 / 会话 / 话题聚类 / 评估 / Prompt / 实验 / 标注队列 | 对应 Datadog LLM Observability（Traces / Sessions / Clusters / Evaluations / Prompts / Experiments / Annotation Queues） |
| APM | 链路探索 / 服务 / 服务地图 / 错误追踪 | 对应 Datadog APM（Traces / Services / Service Map / Error Tracking） |
| 日志 | 日志探索 / 模式 / 管道 | 对应 Logs（Explorer / Patterns / Pipelines） |
| 指标 | 指标探索 | 对应 Metrics Explorer（数据源：Prometheus） |
| 基础设施 | 主机 / 容器 | 对应 Infrastructure（Hosts / Containers） |
| 告警 | 监控器 / 事件 / 静默 / 通知渠道 | Datadog 叫 Monitors + Events；「告警」只是其中一种状态 |
| 事件管理 | SLO / 值班 | Datadog Incidents & On-Call（我们暂不做 Incident 流程） |
| 看板 | 看板 | Dashboards |
| 管理 | 数据源 / 存储 / 访问与密钥 / 审计 / 用量 | Organization / Admin |

## 数据源约束（故意比 Datadog 少）

内部系统只接 5 类，不再扩：
- 指标：**Prometheus**（PromQL）
- 链路：**SkyWalking**（存量 Java）+ **OTel**（LLM/新服务，OTLP/HTTP+gRPC）
- 日志：**Doris**（主库）+ **Elasticsearch**（存量只读）

## 真实 vs 示例

- 真数据：概览、APM 全部、LLM 的链路/会话/话题/评估/Prompt/实验、SLO、看板、监控器、平台存储
- 示例数据（页面显式标「示例数据」）：日志三页、指标探索、主机、容器、事件、值班、用量、标注队列（人工结论未接后端）
