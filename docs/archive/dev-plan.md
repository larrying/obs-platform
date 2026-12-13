# AI 可观测：对标 Langfuse / Jaeger / Datadog 的开发计划

> 基线（源码实证，已拉取）：
> - **jaeger-ui v1.76**：`packages/jaeger-ui/src/components/TracePage`（TraceTimelineViewer / TraceSpanView / TraceStatistics / TraceFlamegraph / TraceGraph / keyboard-mappings / spanDecorations）
> - **langfuse**：`web/src/features/{traces,sessions,scores,scores-analytics,datasets,experiments,prompts,models,annotation-queues,comments,dashboard,monitors}`
> - Datadog：官方文档（Log Explorer / Metrics Explorer / Host Map / Monitors / APM）
>
> 约束：只有 AI 可观测有真后端（124 个路由）；日志/指标/基础设施继续 mock。不引入新依赖。
> 本文只做计划，不含实现。每项都有「验收方式」，可直接转成脚本断言。

---

## 0. 现状（已建成）

| 模块 | 后端 | 前端 | 说明 |
|---|---|---|---|
| 链路摄入 | ✅ OTLP HTTP/gRPC、三方言别名层 | — | OTEL / Phoenix(OpenInference) / Langfuse |
| 链路列表/详情 | ✅ traces/facets/breakdown/analytics/series | ✅ | 瀑布（虚拟滚动）、Span 列表、**统计**、**火焰图**、评估、健康基线；键盘快捷键；服务过滤 |
| 应用（ml_app） | ✅ applications/cost | ✅ | (namespace, app) 复合键 |
| 会话 | ✅ sessions/sessions/{id}（含 previews） | ✅ | 列表 + 详情 + **对话视图**（已修活） |
| 话题聚类 | ⛔ 已下线（前端三菜单 + 后端 patterns/topic-rules 一并删除；待「AI 自动话题发现」重做） | — | 关键词表由人维护，口径是 span 不是链路 |
| 评估 | ✅ evaluations/scores/evaluator-configs/run | ✅ | 6 个内置规则评估器（threshold 可调） |
| 标注队列 | ✅ annotations（入队/判定） | ✅ | pass/fail + 备注 |
| Prompt / 数据集 / 实验 | ✅ 控制面 CRUD | ✅ | 版本对比（并排）、实验详情 |
| 成本 | ✅ cost/prices/self-cost | ✅ | 价目表只读 |
| AI 助手 | ✅ chat + 工具调用 + 记账 | ✅ | deepseek，带页面上下文 |
| 告警 | ✅ rules/channels/deliveries/webhook | ✅ | 6 语义告警 + webhook 出口 |
| 演示数据 | ⚠️ 只在首启灌一次 | — | **会滑出窗口**（known-issues） |

---

## 一、数据接入（D 系列）

### D1 · 三方言属性补全（真实缺口，低风险）｜1.5 人日

| 方言 | 缺的属性 | 后果 |
|---|---|---|
| **OTel 旧版** | `gen_ai.prompt` / `gen_ai.completion`（v1.27 前的键，大量存量 SDK 还在用） | 输入/输出预览为空，话题聚类无文本 → 「未分类」 |
| OTel | `gen_ai.usage.cache_creation_input_tokens`（Anthropic 缓存写） | 缓存成本漏算 |
| OTel | `gen_ai.request.max_tokens` / `temperature` / `top_p` / `response.id` | 参数与响应 ID 无处看 |
| **Phoenix** | `llm.token_count.total`、`llm.invocation_parameters`、`llm.prompt_template.template` / `.version`、`retrieval.documents`、`embedding.model_name`、`tool.parameters`、`input.mime_type` / `output.mime_type` | 总 token、调用参数、RAG 文档、embedding 模型全丢 |
| **Langfuse** | `langfuse.observation.usage_details`（JSON）、`langfuse.observation.cost_details`（JSON）、`langfuse.trace.tags`、`langfuse.observation.completion_start_time` | Langfuse SDK 常见写法下 token/成本为 0、标签丢失、首字延迟丢失 |

**验收**：扩展 `scripts/test/dialect-check.py` → 每方言 +8 条断言（token/成本/预览/文档数/标签）；单测 `semconv_test.go` 各 +1。

### D2 · 摄入调试入口（对齐 Langfuse 的「接入自检」）｜0.5 人日
现在有 `/api/v1/ingest/selftest` 但没有 UI 呈现「干跑」：粘贴一段 JSON → 展示解析后的 span 字段（kind/model/token/preview/app/namespace）。
**验收**：`/llm/onboarding` 新增「粘贴样本解析」区块，ui 断言 5 条。

### D3 · 方言兼容性矩阵页（文档化，防止对接方踩坑）｜0.5 人日
把「三种方言 × 属性 → 平台字段」做成表格页（`/llm/onboarding` 已有属性对照，扩成三列对照 + 不支持项明确列出）。
**验收**：页面断言（三种方言列都在、不支持项有说明）。

---

## 二、AI 可观测功能差距（A 系列，按价值排序）

| ID | 功能 | 参考依据（源码/文档） | 我们现状 | 价值 | 工作量 |
|---|---|---|---|---|---|
| **A1** | **Score 配置**（数值区间 / 分类 / 布尔） | Langfuse `score-configs`（min/max、categories、boolean） | 只有 threshold 数值 | 高：不同评估器语义不同（延迟是数值、话题是分类、PII 是布尔），现在一律 0–1 | 2 人日 |
| **A2** | **评估趋势分析**（按评估器 / 模型 / prompt 版本） | Langfuse `score-analytics`、`scores-chart-view` | `/evaluations?series` 存在但**恒空/单点**（120 条评分在同一毫秒生成 → 图被 `trend.length>1` 隐藏） | 高：演示与运营都要「通过率随时间」 | 1.5 人日（含造数时间分布） |
| **A3** | **数据集 CSV 导入 + 期望输出** | Langfuse `datasets`（CsvUploadDialog、expected output 列） | 只有手工 CRUD | 高：做评估必须先有数据集 | 2 人日 |
| **A4** | **实验对比**（baseline vs candidate） | Langfuse `experiments`（ExperimentBaselineControls / ExperimentChartsLayout） | 只有单实验详情 | 高：Prompt 改版效果对比是核心卖点 | 2.5 人日 |
| **A5** | **Prompt Playground 试跑** | Langfuse `playground`（改 prompt 直接跑模型） | 无 | 中高：能显示平台闭环，依赖真实模型（已有 AI 配置） | 3 人日 |
| **A6** | **结构化筛选器**（非专家可用的下拉筛选） | Langfuse `search-bar`、`filters`（字段/运算符/值 三段式） | 只有 DSL 文本 + facet | 高：不会写 DSL 的人（领导演示）无法筛选 | 2 人日 |
| **A7** | **标注队列进度 + 分配到人** | Langfuse `annotation-queues`（进度、item nav、assignee） | 有队列统计，无进度条/分配 | 中：多人复核时必需 | 1.5 人日 |
| **A8** | **评论（trace/score 维度）** | Langfuse `comments` | 只有标注备注 | 中：协作留痕 | 1 人日 |
| **A9** | **模型价目表编辑 UI**（含自定义模型） | Langfuse `models`（pricing CRUD） | 接口已有（`POST /prices`），页面只读 | 中高：对接方必须先能配价，否则成本全按 default | 1.5 人日 |
| **A10** | **Trace Graph 视图**（DAG） | Langfuse `trace-graph-view`、Jaeger `TraceGraph` | 无 | 低（单链路 DAG 信息量低于统计/火焰图） | 3 人日 |
| **A11** | **监控器（自动评估规则）** | Langfuse `monitors/automations` | 有告警规则，但无「定时对新数据跑评估器」的过滤配置 | 中 | 2 人日 |
| **A12** | **批量加入标注队列** | Langfuse `batch-actions` | 批量只有 复制 ID / 导出 | 中 | 0.5 人日 |
| **A13** | **Span 级评论/评分（人工）** | Langfuse AnnotationForm（dual annotation） | 只能整链路 pass/fail | 中 | 1.5 人日 |
| **A14** | **会话搜索/过滤增强**（按用户、时长、成本、错误） | Langfuse sessions 列表 | 有搜索框（ID/用户/Agent），无数值过滤 | 中 | 1 人日 |

---

## 三、UI/UX 问题（U 系列，实测证据）

| ID | 问题 | 证据 | 修法 | 工作量 |
|---|---|---|---|---|
| **U1** | 链路详情「健康基线」tab 在无基线数据时是一片空白，没有空态 | 打开任一链路切到该 tab，body 只有表头 | 加空态 + 说明「基线需要 7 天历史」 | 0.2 |
| **U2** | 链路列表右上角「异常/低分 2」chip 不可点 | 截图（llm/traces） | 点它 → 自动套用「异常或低分」筛选 | 0.3 |
| **U3** | 评估页趋势图被 `trend.length>1` 条件隐藏（用户看到的永远是 KPI 卡） | `quality.tsx:84` | 单点时也画（柱状），并给「评分太少」提示 | 0.3 |
| **U4** | Span 详情的「评分」tab 只在根/LLM span 有内容，其他 span 显示「没有评分」，容易被当成 bug | 实测点 tool span | 文案改为「该 span 类型不参与评估（仅链路根/LLM span）」 | 0.2 |
| **U5** | `mock` 页里仍有 3 个只弹 toast 的假按钮（指标页「保存视图」「从查询建监控器」、日志管道「新建处理器」） | `metrics-explorer.tsx:75-76`、`logpipelines.tsx:20` | 要么真做（保存视图 localStorage），要么删掉 | 0.5 |
| **U6** | 话题聚类页「点父行展开」无视觉提示（行没有 caret） | 实测 | 加 ▸/▾ | 0.2 |
| **U7** | 成本页「按数据源用量」表全列「未接入计量」但占据 1/2 宽度 | 截图 | 折叠到页面底部的一行提示 | 0.3 |
| **U8** | 评估页 6 个评估器每行都有「启用」绿 pill，不可点击（看起来像开关） | 截图 | 改成真开关（`POST /evaluator-configs`）或改用文字状态 | 0.5 |
| **U9** | 链路详情标题区「服务页」按钮在 mock/未知服务时跳到空服务页 | 实测 | 无数据时禁用并给 tooltip | 0.2 |
| **U10** | 三处「导出 CSV」实现不一致（服务端接口 / 前端 Blob / 掩码） | 代码 | 抽一个 `exportCsv()` 工具 | 0.5 |
| **U11** | 顶栏「系统」切换是整页 reload（闪白） | known-issues | 换软刷新（需解决 data router 的 navigate 不生效问题） | 2 |
| **U12** | 深色主题下 `.viewsbar`「已选 N 条」用亮蓝底（`#eef4ff`），刺眼 | 截图 | 用 theme token | 0.2 |

---

## 四、建议删除 / 收敛（X 系列）

| ID | 对象 | 理由 | 风险 |
|---|---|---|---|
| **X1** | 链路详情「健康基线」tab | 与「统计」视图信息重叠，且基线算法只在 7 天数据下有意义；演示几乎永远空白 | 低（接口保留） |
| **X2** | 「实验」作为独立 tab（并入数据集/评估页的「实验」区块） | 当前实验=数据集×prompt×模型的笛卡尔积试跑，独立 tab 太空 | 中（导航改动需回归） |
| **X3** | 日志「管道」页（mock） | Log pipelines 属于平台配置，本产品定位不含日志管道，纯占位 | 低 |
| **X4** | 指标页「保存视图」按钮（假功能） | 要么真做要么删（见 U5） | 低 |

---

## 五、Mock 页面（M 系列，继续 mock）

引用已有调研 `docs/archive/mock-parity-research.md`（P0 已做完：日志侧栏/上下文、保存视图/CSV、指标对比周期、Host Map、事件侧栏）。剩余 P1 项：
M1 Live Tail 演示模式（1d）｜M2 日志内容着色（0.5d）｜M3 指标公式 `a/b`（1d）｜M4 Watchdog 异常横幅（1d）｜M5 容器透视矩阵+散点（1.5d）｜M6 SLO 误差预算燃尽图（1d）。

---

## 六、三套组合（供选择）

### 方案 S · 数据可靠性优先（约 4 人日）
`D1 + D3 + U1..U4 + U6..U10 + U12 + X4`
> 补齐三方言真实兼容性（对接方立刻能接），并把所有"看起来是 bug"的小问题清干净。

### 方案 M · 评估闭环（约 9 人日）★推荐
`S + A1 + A2 + A3 + A9 + A12 + A7`
> 把「数据进来 → 数据集 → 评估 → 标注 → 成本」这条链做完整，这是 LLM 可观测区别于 APM 的核心，也是 Langfuse 的护城河。

### 方案 L · 全量对标（约 20 人日）
`M + A4 + A5 + A6 + A8 + A13 + A14 + A11 + X1..X3 + M1..M3`
> 加实验对比、Playground、结构化筛选器、评论、会话增强、监控器，并收掉冗余页面。

---

## 七、每项的验收方式（可执行）

| 项 | 验收 |
|---|---|
| D1 | `scripts/test/dialect-check.py` +8/方言；`go test ./server/internal/ingest` 新增 1 组单测 |
| D2/D3 | `ui-onboarding` 断言（解析区块存在、三列对照、不支持项说明） |
| A1 | 新建 score 配置 → 用分类评估器打分 → `gt-check` 断言分类值落库、前端展示分类标签 |
| A2 | 造 30 分钟分布评分 → `/evaluations?series` ≥5 点 → 页面出折线；断言 `series.length>3` |
| A3 | 上传 CSV 10 行 → 数据集行数=10 → 跑实验 → 断言结果条数 |
| A4 | 两次实验 → 对比表 6 列（通过率/延迟/成本/token/条数/差值）→ 断言差值符号 |
| A6 | 结构化筛选器选 `status=error` + `model=gpt-4o` → URL 出现等价 DSL → 结果与手写 DSL 一致 |
| A9 | 改 gpt-4o 价格 → 成本页数字变化（手算核对） |
| U 系列 | 逐项加 `ui-ux-audit` 断言（现有 117 条基础上 +12） |
| 通用 | 每次改动跑 `scripts/check.sh --changed`；数据类断言先 `--fresh` |

---

## 八、我的建议

1. **先做方案 S**（4 天）——三方言兼容是「对接方能不能用」的问题，比再加功能重要；顺带清掉 U 系列小问题，演示观感立刻提升。
2. **再做方案 M 的 A1+A2**（3.5 天）——评估闭环里最缺的两块：score 配置（语义正确）+ 趋势（能讲清"变好还是变坏"）。
3. A3/A4（数据集 CSV + 实验对比）按是否有真实评估需求决定。
4. **不建议做** A10（Trace Graph）和 X2（合并实验 tab）：投入产出比低，且会打乱现有导航。

---

## 九、执行进度（滚动更新）

### 已完成（2026-12-05，提交 d280588 / be68a15 / 91d3a95 / 3b1e4a8）

| 项 | 内容 |
|---|---|
| D1 | 三方言 10 类属性补全（旧版 gen_ai.prompt/completion、cache_creation、Phoenix total/invocation_parameters/prompt_template/retrieval/embedding/tool.parameters/mime、Langfuse usage_details/tags/TTFT） |
| A1 | Score 配置（numeric/categorical/boolean）持久化 + UI 列与编辑 |
| A2 | 评估趋势（`/evaluations/series` 按 evaluator 分组，双后端）+ 单点也画 |
| A3 | 数据集 CSV 导入（API + 弹窗） |
| A7 | 标注队列进度条 + 指派列（就地输入） |
| A9 | 价目表编辑（保存后立即影响成本） |
| A12 | 批量加入标注队列 |
| U2 U3 U4 U5 U7 U8 U9 U10 U12 | 见提交 91d3a95 / 3b1e4a8 |
| U11 | 系统切换遮罩 + 滚动恢复（不再闪白） |
| X1 X3 X4 | 健康基线 tab / 日志管道页 / 假保存视图 已删除 |
| M1 M2 | 日志 LIVE 演示流 + 内容着色 |

### 第二批（已完成，da0212d）
D2 · D3 · A6 · A4 · A14 · U11 · M1 · M2

### 第三批（已完成，60fb478）
A8 评论 · M3 公式 · M4 Watchdog · M5 透视+散点 · M6 燃尽 · openapi 121 ops

### 第四批（已完成）
| 项 | 车道 | 说明 |
|---|---|---|
| A13 Span 级人工评分 | ✅ | `GET/POST/DELETE /api/v1/scores`；数值/分类/布尔三量表，分类按 categories 顺序线性归一；span「评分」tab 有表单，human 行可删 |
| A2 补分组 | ✅ | `group_by=evaluator\|all\|model\|prompt_version\|app\|namespace`（双后端） |
| A11 监控器 | ✅ | 配置存 JSON setting；`/run` 返回 `{matched,n,scored,errors,took_ms}`，按评估器粒度去重 |
| A5 Playground | ✅ | `/llm/playground`：Prompt 版本 + `{{var}}` → 真跑模型，返回 output/latency/usage/cost |
| X2 合并实验 tab | ✅ | 4 tab → 3 tab（Prompt 与实验合并），`?tab=prompts\|experiments` 旧链接仍可直达 |

### 明确不做
A10 Trace Graph（DAG）。

### 验收基座（目前 205 条自动化断言）

```
gt-check 53 · acc-check 33 · edge-check 12 · dialect-check 32
semconv-equiv 13 · semconv-equiv2 44 · ui-eval 12
UI 14 套（nav/llm/eval/ann/time/namespace/flows/flows2/apm/logs/infra/theme/svc/ai/ux-audit）
```
