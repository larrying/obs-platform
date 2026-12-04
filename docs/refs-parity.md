# 对标 Jaeger / Langfuse / Datadog 的功能差距与决策

> 基线：**Jaeger UI v1.76**（`packages/jaeger-ui/src/components/TracePage`，源码已拉取）、**Langfuse**（`web/src/features/traces`，源码已拉取）、Datadog APM/LLM 文档。
> 决策：**加**（新增）/ **改**（优化现有）/ **删**（不合理，移除）。

## 一、链路详情页（我们 `/trace/:id`）

| 能力 | Jaeger | Langfuse | 我们现状 | 决策 |
|---|---|---|---|---|
| 瀑布/时间线 | TimelineViewer（虚拟滚动、SpanBar、Tick、hover 时间） | TraceTimeline | 有（虚拟滚动 26px 行高、刷选缩放、Ctrl+滚轮） | 保持 |
| Span 树/列表 | SpanView（service/operation 过滤 + 相对条） | TraceTree（虚拟树） | 有列表，**缺 service/operation 过滤、缺相对条、缺导出** | **改** |
| **统计视图** | TraceStatistics：按 `service × operation` 分组，Count/Total/Avg/Min/Max/ST Total/ST Avg/ST Min/ST Max/ST 占比 | 无 | **无** | **加** |
| 火焰图 | Flamegraph（按 service:operation 聚合 self/total 的冰柱图） | 无 | 无 | **加**（用统计表数据画 icicle，复用同一聚合） |
| DAG 图 | TraceGraph（算子依赖图） | 无 | 无 | **不加**（单链路 DAG 价值低于统计；演示也不讲） |
| 关键路径 | CriticalPath 着色 | 无 | 有（根因 span 高亮 + 自身耗时条） | 保持 |
| span 详情 | SpanDetailSidePanel + 日志视图 | Preview / Metadata / **Scores** / Log View 四 tab | 概览/输入输出/事件/属性 | **改**：加 **「评分」tab**（该 span 的评估分） |
| span 搜索 | uiFind + ServiceFilter | SearchProvider（filters + sort） | 有搜索；**缺服务过滤** | **改** |
| 键盘快捷键 | w/s/f/b/a/d/↑↓/]/[/o/p/ctrl+b/Esc | 少量 | 仅 ↑↓、/、Esc、x | **加**（Jaeger 精简集） |
| 截断提示 | 无 | TraceTruncationNotice | 有（>5000 span 黄字） | 保持 |
| 会话内导航 | 无 | TraceSessionNavigation（前后 trace） | 有会话列跳转，**缺「同会话上/下一条」** | **加** |
| 人工复核 | 无 | TraceReviewPanel（评分+评论） | 有「加入标注队列」 | 保持 |

## 二、链路列表（`/llm/traces`、`/traces`）

| 能力 | 参考 | 我们 | 决策 |
|---|---|---|---|
| 分面 + 查询 DSL | 三家都有 | 有（8 组 facet、DSL、Tab 补全） | 保持 |
| 分组聚合视图 | Langfuse TracesTable 分组 | 有（service/model/agent/kind/status） | 保持 |
| 事件式时间分布 | Jaeger SearchTracePage 直方图 | 有（Histogram + 刷选） | 保持 |
| 保存视图 | Datadog Saved Views | **无** | **加**（日志页已有实现，复用） |
| 列自定义 | 三家都有 | 有（ColumnChooser） | 保持 |
| 导出 | Jaeger JSON / Datadog CSV | 有 CSV（服务端） | 保持 |
| LIVE | Datadog Live Tail | 有（3s 轮询） | 保持 |

## 三、数据接入（OTel / Phoenix / Langfuse 三方言）

| 项 | 状态 |
|---|---|
| OTel `gen_ai.*` | 支持（model/token/operation/messages/finish_reasons/prompt.name+version/conversation.id） |
| Phoenix/OpenInference | 支持（`openinference.span.kind`、`llm.model_name`、`llm.token_count.*`、`llm.prompt_template.*`） |
| Langfuse v3 | 支持（`langfuse.observation.type/level/input/output`、`session.id`、`user.id`、`prompt.name/version`、`environment`） |
| 缺口 | Phoenix `retriever.*`/`embedding.*` kind、Langfuse `langfuse.observation.model.name`、`langfuse.trace.tags` 未映射 → **补**（低风险别名） |

## 四、删除/收敛（不合理功能）

| 项 | 判定 | 理由 |
|---|---|---|
| 链路详情「健康基线」tab | **保留** | 有真实基线接口，属差异化能力；但要标注「样本不足时显示 N/A」 |
| 链路详情「评估」tab + 新增 span「评分」tab | 保留两者 | 前者是链路级汇总（Langfuse 无），后者是 span 级明细（Langfuse 核心） |
| LLM 链路列表顶部 5 个 KPI 卡 | 已在上轮收敛成一行统计 | — |
| 服务详情「LLM tab」 | 早已删除（改为卡片 + 深链） | — |
| 链路行中间摘要抽屉 | 已删除（点行直达详情） | — |

## 五、本轮实现清单（按价值排序）

1. **统计视图**（Jaeger TraceStatistics 等价）— 按 `service × operation` 聚合 Count/Total/Avg/Min/Max/自身耗时/自身占比；
2. **火焰图**（复用统计聚合，CSS icicle，点击下钻聚焦）；
3. **span「评分」tab**（Langfuse Scores）— 该 span 关联的评估分 + 阈值判定；
4. **服务过滤 + 相对条 + 导出 CSV**（Jaeger SpanView）— Span 列表增强；
5. **键盘快捷键**（Jaeger 精简集）— w/s/f/b/a/d/↑↓/]/[/o/p/Esc/ctrl+b；
6. **同会话上/下一条**（Langfuse）— 从链路详情直接跳到同会话的相邻 trace；
7. **列表保存视图**（Datadog）— 链路列表复用日志页的 localStorage 方案；
8. **三方言属性补全**（Phoenix retriever/embedding、Langfuse model.name/tags）。
