# Mock 页面功能丰富化调研（对标 Datadog）

> 目的：日志 / 指标 / 基础设施三类页面目前是「示例数据」，按 5 类数据源约束（Prometheus / SkyWalking+OTel / Doris / ES 走真数据，其余 mock），
> 本轮只丰富 **演示能力**，不接真数据。参考：Datadog 官方文档（docs.datadoghq.com，2026-11 抓取 md 版）、SigNoz（README/文档）、Grafana、Jaeger UI。
> 结论先行：**P0 五项**全是「让演示讲出故事」的功能；P1 提升质感；P2 不建议做。

---

## 一、现状盘点（实测 2026-11-29）

| 页面 | 已有 | 明显缺口 |
|---|---|---|
| 日志 `/logs` | 查询框、来源(Doris/ES)/级别/服务 分面、按模式/事务分组、表格、保存视图+新建告警按钮（**disabled，点了没反应**） | 无时间分布图、无日志详情侧栏（点行只有 toast？）、上下文视图、Live Tail、导出 |
| 指标 `/metrics` | PromQL 式查询、折线/面积/柱状、图例统计、指标目录、保存视图（toast） | 无自然语言查询、无对比周期（上周同期）、无公式(如 a/b)、指标目录无元数据 |
| 容器 `/containers` | 列表、CPU 图、详情（镜像/进程/容器日志） | 无内存/网络/重启次数列、无 scatter 散点、无按 kube_service×host 透视 |
| 基础设施 `/hosts``/databases``/middleware` | 列表、实例、属性、指标图 | 无 Host Map（格子图）、无「按指标过滤」、列不能自定义 |
| 事件 `/events` | 堆叠分布、列表 | 无事件侧栏、无 saved view、与告警的关联弱 |
| SLO `/slo` | 列表（命名 SLO） | 无 SLO 详情（误差预算燃尽图） |
| 通用 | 顶栏时间窗/系统/环境/AI 助手 | mock 页接不上 AI 助手上下文（只有提示文案） |

---

## 二、Datadog 对应功能（官方文档摘要）

### Log Explorer（logs/explorer.md 及子页）
- **Search & Filter**：搜索语法（AND/OR/-、通配、`*:全文`）、左侧 facet 面板、**日志侧栏（side panel）**：点一行看完整 JSON/属性/上下文/关联 trace
- **Analytics**：按 fields / **patterns**（日志模式聚类）/ **transactions**（把同请求的日志聚成一个事务）分组；**多条查询并行 + 公式**（如 errors/total）
- **Visualize**：list（自定义列、行高、原始/JSON 显示）/ timeseries / top list / treemap / distribution
- **Saved Views**：查询+列+过滤整体保存、分享（URL 带状态）
- **Live Tail**：实时日志流（暂停、滚动锁定）
- **Watchdog Insights**：横幅提示「当前查询下的异常日志/离群值」（无监督，开箱）
- **日志→指标**（generate metrics）、索引/保留策略、归档/rehydration、定时 CSV 报表
- **Error Tracking for Logs**：错误聚类成 issue、issue 状态流转（open/resolved/ignored）

### Metrics Explorer（metrics/explorer.md）
- **自然语言查询（NLQ）**：「过去一小时哪个服务 CPU 最高」→ 自动转查询
- **Sessions**：调查历史（新建/钉住/复制/分享链接）
- 指标目录（元数据、单位、标签）、分布图（histogram）、表格视图、导出到 notebook/dashboard
- 高级：公式（`a/b*100`）、as ratio/rollup/分组

### Infrastructure
- **Host List**：左侧过滤（team/云厂商/OS/GPU）、**按指标值范围过滤主机**、搜索语法、**自定义列（任意指标/标签/属性）**、按列排序
- **Host Map**：六边形格子图，**Main/Secondary 资源层级（Host→Pod→Container）**，**Fill by 指标**（CPU/内存/错误日志数），**Group by 标签**，建议查询下拉
- **Live Containers**：布尔搜索、**按标签透视（kube_service × host 矩阵）**、scatter plot（CPU vs Mem）、timeseries
- Live Processes / Network / Cloud Cost / GPU …

### Monitors（monitors/types.md）
类型：metric / **anomaly（历史基线异常）** / **forecast（预测越限）** / change alert / composite / integration / log / event / process / network / SLO …
每类都配「告警恢复/ no-data/ downtime」生命周期。

### Events Explorer
查询语法、facet、**event analytics**（堆叠图）、saved views、通知。

### Dashboards
widget 类型：timeseries / query value / top list / heat map / distribution / table / geomap / event stream / log stream；template variables；tabs。

---

## 三、开源对照

| 产品 | 可借鉴点 |
|---|---|
| **SigNoz**（32k★） | 日志页 = 过滤器 + **频率直方图 + 日志行**一体；K8s 基础设施页（集群→节点→pod 下钻）；一切皆可从 trace 跳日志（trace-to-log） |
| **Grafana** | 面板交互（brush 缩放/对比周期/annotations）；Explore 视图的「日志行内展开 + 上下文加载 10 行」 |
| **Jaeger UI** | 深链联动（span → 同刻日志/指标） |
| **Langfuse** | 详情侧栏的信息层级（预览 → 全文） |

---

## 四、建议（按演示价值排序）

### P0 —— 演示必做（让每页「能讲故事」，约 2 天）

| # | 页面 | 功能 | 说明 |
|---|---|---|---|
| 1 | 日志 | **时间分布图 + 日志侧栏** | 顶部加 60px 堆叠柱（按级别着色，随 facet 联动）；点日志行开右侧抽屉：完整属性表 / 上下文（前后各 10 行）/ 关联 trace 链接（mock 数据带 trace_id）。这是 Datadog 日志体验的核心 |
| 2 | 日志 | **保存视图 / 新建告警 / 导出 CSV 真的可用**（mock 层实现：存 localStorage、导出真 CSV、告警跳告警页） | 现在按钮 disabled 是演示减分项 |
| 3 | 指标 | **对比周期（Compare to）**：昨日同期 / 上周同期，双虚线叠加 | 领导最直观的「变好变坏」表达；Datadog/Grafana 标配 |
| 4 | 基础设施 | **Host Map 格子图** | 六边形/矩形格子，按 CPU Fill、按系统 Group（复用我们已有的 namespace 维度！），点击下钻主机详情。视觉冲击力最强的演示件 |
| 5 | 事件 | **事件侧栏 + 与告警/问题关联** | 点事件看详情（属性+关联对象），「由告警触发」的可跳告警页 |

### P1 —— 质感提升（再 1–2 天）

| # | 页面 | 功能 |
|---|---|---|
| 6 | 日志 | **Live Tail 演示模式**：开启后每 2s 推 3–8 条 mock 日志（自动滚动+暂停按钮）——「实时性」的演示 |
| 7 | 日志 | 表格行内**日志内容高亮**（级别/数字/引号字符串着色）+ 展开/收起多行 |
| 8 | 指标 | **公式输入**（`a/b*100`）+ 查询会话历史（本地最近 5 个查询） |
| 9 | 指标 | **Watchdog 式异常横幅**：「过去 1 小时 checkout-latency 出现异常尖峰」（mock 判定：z-score>3 的窗口）——跨页复用已有 AI 助手入口 |
| 10 | 容器 | **透视视图**（kube_service × host 矩阵热力）+ **scatter 散点**（CPU vs 内存，点出异常容器） |
| 11 | 基础设施 | 自定义列（列选择器复用链路页的 ColumnChooser）+ 按指标值范围过滤 |
| 12 | SLO | 详情页：**误差预算燃尽图**（90 天窗口）+ 距离烧尽的预计时间 |

### P2 —— 不建议做（演示价值低 / 违背产品定位）

| 功能 | 原因 |
|---|---|
| 日志→指标（generate metrics）、索引/归档管理 | 属于平台管理功能，演示讲不到；且我们是 5 类数据源约束，不做日志管道 |
| Host Map 的 Secondary 资源层级（Host→Pod→Container） | 数据模型复杂度×演示收益不成比例；Group by 系统已够 |
| Watchdog 真异常检测 | P1 的 z-score 横幅已够讲「智能」故事 |
| Dashboards 自定义仪表盘 | 看板页已删过（产品决策：不做自由看板），不要回退 |
| 网络监控/Cloud Cost/GPU | 5 类数据源之外 |

### 演示动线建议（把 P0 串起来）

```
概览（健康大盘）
 → 服务地图点异常服务
 → 错误追踪看问题
 → 日志页（P0-1 侧栏看错误日志上下文）→ Live Tail 讲实时
 → 指标页（P0-3 对比周期讲趋势）→ Watchdog 横幅（P1-9）
 → Host Map（P0-4）点资源最紧的主机
 → 回到 AI 可观测：评估/成本/标注闭环
 → 告警页：语义告警 + webhook 到内部平台
```

## 五、实现注意

- mock 数据集中在 `src/data/mock.ts`（240 行），新功能的数据形状（日志属性表、上下文窗口、host map 节点）建议都生成在这里，页面不自己造随机数（保证每次演示数字一致）；
- 所有 mock 页保持现有「示例数据」Pill 标注 + 保存视图等操作明确提示「示例：不落库」（或 localStorage）；
- 前端只碰 `src/`；Host Map/散点/热力都用已有 ECharts 依赖，不加新库；
- 时间窗/系统/环境三个全局参数必须继续生效（mock 数据也要按 win 缩放条数）。

> 调研来源：docs.datadoghq.com（logs/explorer、analytics、facets、saved_views、live_tail、visualize、search_syntax；metrics/explorer；infrastructure/list、hostmap、containers；monitors/types；events/explorer；dashboards/widgets，2026-11-29 md 版抓取）、SigNoz README、Grafana/Jaeger/Langfuse 既有了解。
