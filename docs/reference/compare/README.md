# AI 可观测 vs Langfuse：源码级对比（索引）

> 版本：Langfuse `e812de0`（2026-12-04）· 我们 `5e2a1da`（2026-12-05）
> 方法：**逐文件读两边源码**，每条结论都带 `文件:行`；`未验证` = 该实现位于未检出的稀疏目录或生成代码。

## 文档结构

| 文件 | 内容 | 规模 |
|---|---|---|
| [`00-object-model.md`](00-object-model.md) | 对象模型字段级对照（prisma schema 实证）：ScoreConfig / EvalTemplate / JobConfiguration / Prompt / DatasetItem / AnnotationQueue / Monitor / Automation / Dashboard | 110 行 |
| [`01-traces-sessions.md`](01-traces-sessions.md) | 链路观测层：Trace 列表（19 组列、筛选、排序、分页、批量、saved views、URL 状态）、详情三面板布局、树/时间线/LogView 虚拟化参数、IO 预览、Scores/Comments tab、Sessions、trace-graph-view | 262 行 |
| [`02-evals-scores.md`](02-evals-scores.md) | 评估层：Eval templates（LLM-as-judge / Code、`{{var}}`、outputDefinition、试跑、日志）、Eval configs（filter/sampling/delay/timeScope/variableMapping）、Score configs（4 类型）、Score analytics（分布/相关/混淆矩阵）、Scores 录入、Annotation queues（锁/逐条导航）、Comments | 513 行 |
| [`03-datasets-prompts-platform.md`](03-datasets-prompts-platform.md) | 数据与平台：datasets（item 字段/版本化/DatasetRuns/CSV 映射）、experiments（baseline/图表）、prompts（labels/config/tags/commitMessage/依赖）、playground（多窗口/messages/保存闭环）、models（matchPattern/pricingTiers/unit/tokenizer）、monitors/automations、平台治理 13 项 | 310 行 |

## 最重要的 7 个结论（都能在正文找到出处）

1. **我们的 "monitor" 与 Langfuse 的 Monitor 是两回事**
   Langfuse `Monitor`（schema.prisma:2531-2580）是**指标监控**：`view/filters/metric + windowMs/cadenceMs + thresholdOperator/alertThreshold/warningThreshold + severity + noData/renotify + nextRunAt`，命中后交给 `Automation`。
   我们的 `monitors`（`server/internal/api/monitors_api.go`）实际等价于 Langfuse 的 **`JobConfiguration`**（定时跑评估）。
   → 命名建议：我们应叫「评估计划 / eval schedule」，把「监控器」留给指标阈值；否则与告警页语义冲突。

2. **评估层是唯一结构性差距（且差距在"可编程"）**
   Langfuse：`EvalTemplate`（prompt 可编辑 + `vars` + `outputDefinition` 三选一 numeric/boolean/categorical + 试跑 + 日志）+ `JobConfiguration`（`filter` / `sampling` / `delay` / `timeScope=["NEW"]` / `variableMapping`）。
   我们：`evaluators.go` 里 6 个 `ruleFn` + 2 个 `llmJudge`，**prompt 硬编码在 210/216 行**；`evaluator-configs` 只有 `{enabled, threshold, scale}`。

3. **数据集只是"壳"**
   Langfuse `DatasetItem`：`input/expectedOutput/metadata/sourceTraceId/sourceObservationId/status(ACTIVE|ARCHIVED)` + 版本化（`validFrom/validTo/isDeleted`），另有独立 `DatasetRuns`。
   我们：`{input, expected, name}` 三字段；**没有 GET items 路由**，实验只遍历 `Dataset.TraceIDs`（CSV 灌进去的条目不会参与实验——这正是第四批发现的 `items=0`）。

4. **Prompt 缺"发布"概念**
   Langfuse：`labels[]`（production/latest）+ `tags[]` + `config`（模型参数）+ `commitMessage` + `PromptDependency`（prompt 组合）+ `PromptProtectedLabels`。
   我们：`{name, version, body, model, notes}`，只有并排 diff，没有 label/发布/依赖。

5. **链路列表的交互差距集中在 4 处**
   ① 分页/排序/列配置**不进 URL**（我们只有 win/query/from/to/group）；② 排序是**前端排当前 50 行**（Langfuse 服务端 `orderBy`）；③ 翻页无窗口冻结（Langfuse `pinOnLeavingFirstPage`），持续写入时会重复/漏行；④ 无行内 IO 列与 peek 预览（Langfuse 列表每行能看输入/输出首行，且点行开侧面板不离开列表）。

6. **虚拟化参数对比（可直接调）**

   | 参数 | Langfuse | 我们 |
   |---|---|---|
   | 虚拟化阈值 | `virtualizationThreshold: 350` | `VIRTUAL_THRESHOLD = 120` |
   | 行高 | `collapsed: 28` / `expanded: 150` | `ROW_H = 26`（单一行高） |
   | 缩进 | `maxIndentDepth: 5`，`indentPx: 12` | `d*14`（无深度上限） |
   | 预取 | `rootMargin: 100px`，`debounceMs: 250` | 无（一次性返回全部 span） |
   | 批量取数并发 | `concurrency: 10` | 无（单次 ≤5000 span） |
   | 大字段下载阈值 | `downloadThreshold: 350` | 无 |
   | IO 字符串截断 | 见 `useMarkdownRenderCharacterLimit`（未验证） | `STR_CAP = 2000` |

7. **平台治理我们有意不追**（RBAC/sharing/media/folders/dashboards/skills/ai-gateway/batch-exports ≈ 20+ 人日），但其中 **`public-api` 的 API Key 管理**是低成本高价值（我们密钥页还是 disabled 占位）。

## 追平路线（按"结构性收益 / 人日"排序）

| 序 | 事项 | 人日 | 依据 |
|---|---|---|---|
| 1 | **Eval templates + JobConfiguration**（模板 CRUD + `{{var}}` 映射 + filter/sampling + 运行日志 + 试跑） | 4–5 | 02 章 §1–§2 |
| 2 | **DatasetItem 补字段 + items API + 从链路加入 + 版本化（可先不做版本）** | 2–3 | 03 章 §1 |
| 3 | **Prompt labels（production/latest）+ config + commitMessage** | 1.5–2 | 03 章 §3 |
| 4 | **链路列表：分页/排序/列进 URL + 翻页冻结窗口** | 1 | 01 章 §1 |
| 5 | **monitor 重命名 + 指标阈值监控（view/filters/metric + 双阈值 + 严重度）** | 2–3 | 00 章 Monitor |
| 6 | **automations（trigger→action，多目标）** | 2–3 | 00 章 Automation |
| 7 | 模型定义（matchPattern/pricingTiers/unit/tokenizer） | 3–4 | 03 章 §5 |
| 8 | API Key 管理页 | 1 | 03 章 §7 |
| 9 | AnnotationQueue 锁 + 逐条导航 + 判定回写评分 | 1.5 | 02 章 §6 |
| 10 | Score analytics 分布/相关（直方图 + 两评估器相关） | 2 | 02 章 §4 |
