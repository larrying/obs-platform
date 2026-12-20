# AI 可观测：三方言数据准确性 + Langfuse 源码级优化（三轮 review，2026-12-19）

- 对照对象：Langfuse 源码本地 checkout（`/tmp/langfuse`，commit `8c2cdc7`，2026-12-18），重点文件：
  - `web/src/features/traces/components/IOPreview/IOPreview.tsx`、`components/ViewModeToggle.tsx`、`components/IOPreview/IOPreviewPretty.tsx`
  - `web/src/features/traces/components/` 的 Trace 详情头/预览、`features/sessions/`
  - `web/src/features/scores/ScoresAnalyticsPage.tsx` + `features/score-analytics/components/`（Statistics / Timeline / Distribution / Heatmap 四卡）
  - `web/src/features/evals/components/{EvaluatorTable,EvaluatorForm,EvalTemplateForm,EvalLogTable,TestRunCard}.tsx`、`evals/pages/{TemplatesPage,NewTemplatesPage,EvaluatorsPage}.tsx`
  - `web/src/features/agents/AgentsPage.tsx` + `components/{AgentGallery,AgentDetail,AgentSplitView}.tsx`
  - `web/src/features/corrections/`、`web/src/features/media/`、`web/src/features/playground/page/components/{Messages,SaveToPromptButton,StructuredOutputSchemaSection}.tsx`、`web/src/features/datasets/`、`web/src/features/prompts/PromptMetricsPage.tsx`
- 范围：AI 可观测菜单全部页面（LLM 应用、LLM 链路列表/详情、会话列表/详情、评估、评分分析、评分维度、Prompt 与实验、Playground、标注队列），以及它们依赖的 `/applications`、`/traces`、`/sessions`、`/overview`、`/series`、`/breakdown`、`/evaluations/scores`、`/prompts`、`/platform/cost`、`/agents`、`/errors/top` 等读接口。
- 约束：不新增产品功能；先验证数据准确性，再做样式/交互对齐；重点缺失功能只记录并在交付说明里列出。

## 一、三方言数据准确性验证

### 1. 自造数据与脚本

新增可重复执行的 `scripts/test/ai-3format-accuracy.py`：同一份语义数据用三种真实上报形态各发一遍——

| 方言 | 形态要点 |
|---|---|
| OTel GenAI | `gen_ai.operation.name=invoke_agent/chat/execute_tool/retrieve`、`gen_ai.input/output.messages`（结构化数组）、`gen_ai.usage.*` + `cache_creation_input_tokens`、`gen_ai.prompt.name/version`、OTLP status=2 |
| Dify → Phoenix | resource 只有 `openinference.project.name`（Dify project）、`openinference.span.kind`、`metadata` JSON（`app_id/app_name/workspace_name/conversation_id/from_end_user_id/app_mode/node_id/level/status_message`）、`llm.token_count.*`、`llm.prompt_template.version`、`retrieval.documents`、`tool.parameters`；错误写在节点 metadata `level=ERROR` 而 span status=OK |
| Langfuse v3 | `langfuse.observation.type`（AGENT/GENERATION/TOOL/RETRIEVER）、`langfuse.session.id/user.id/prompt.name/prompt.version`、`langfuse.observation.model.name/usage_details/cost_details/completion_start_time/level`、`langfuse.trace.tags`、`langfuse.observation.input/output` |

每种方言 4 条链路 / 10 个 span（可手算）：
- T0 `gpt-4o` in=100 out=50，tool(`lookup_order` 合法 JSON 入参)，dur=1500，ok
- T1 `qwen-max` in=200 out=100，retriever(2 篇文档)，dur=1200，ERROR
- T2 `claude-3-5-sonnet` in=100 out=50（OTel 拆 70 + cache write 30），dur=900，ok
- T3 `gpt-4o` in=300 out=120，finish_reason=length（截断），dur=1000，ok
- 合计：4 链路 / 10 span / 1 错误（25%）/ token 700+320=1020 / 模型 2·1·1 / 会话 2 个各 2 轮 / prompt v1×2 v2×2

断言覆盖 AI 可观测所有依赖读接口（194 条断言）：

| 功能面 | 核对接口 | 关键手算值 |
|---|---|---|
| LLM 应用 | `/applications?llm=1` | 请求 4/错误 1/25%、avg 1150/p95 1500、token 700/320/1020、成本按价目表=0.00471、会话 2、模型 3、评分 18 条通过 17 |
| LLM 链路列表 | `/traces?preview=1` | 4 条、默认倒序、会话/用户归属、输入输出预览含“怎么退款/已受理”、成本/耗时/token |
| 链路详情 | `/traces/{id}` | span 数 3/3/2/2、kind=llm/tool/retriever、模型、prompt_version、token/成本、TTFT=400ms（Langfuse）、cache 合并（OTel）、错误数 1、retrieval.documents.count=2 |
| 会话列表/详情 | `/sessions`、`/sessions/{id}` | 2 个会话、各 2 轮 2 链路、token 300+150 / 400+170、错误 1/0、成本、user/agent、详情预览 |
| 模型/成本/错误 | `/breakdown?field=model&scope=span`、`/platform/cost`、`/errors/top` | 模型 2/1/1、token 570/300/150、逐模型成本、by_app/by_service 请求=4 成本=0.00471、错误明细 1 条 |
| Prompt 使用量 | `/prompts` | otel+langfuse 两方言汇总 count=8 errors=2 成本=2×0.00471；Phoenix 的 `llm.prompt_template.version` 落到 span 但不误挂 prompt 名 |
| 规则评估 | `/evaluations/scores` | 18 条/方言（4 通用 + 带工具链路多 tool_failure/tool_args_invalid）、通过 17、仅 T3 truncated=0.15 失败、model/prompt_version/app/agent 归因正确 |
| 智能体 | `/agents` | otel/dify 请求 4 错误 1 token 1020 app 归属；langfuse 走 agent.name 别名 |
| 概览 + 流量曲线 | `/overview?query=service:…`、`/series` | traces 4/spans 10/sessions 2/errors 1/span_errors 1/tokens 1020/p50 1000/p95 1500/p99 1500/error_rate 25%；series 汇总 10 span/1 错误/1020 token/成本一致 |
| 三方言横向一致 | 以上汇总签名 | requests/errors/error_rate/avg/p95/tokens/cost/sessions/models/evals 完全一致 |

### 2. 发现并修复的真 bug：概览「会话数」不跟随筛选

首次跑三方言断言时发现：`/overview?from=1h&query=service:<svc>` 的 `traces/spans/tokens/cost/p95` 都收窄了，但 `sessions` 对三种方言都返回 6（全站会话语义），正确应为 2。

根因：
- SQLite `overviewRollup` 的会话查询只有 `WHERE start_ms>=? AND start_ms<=?`，完全忽略 tenant/env/namespace/service/app/model/query；
- SQLite `overviewRaw` 会话分支只对 `App/Model/Agent` 收窄，`Service/Namespace/Env` 仍返回全站；时间窗语义还是 `start_ms` 而非与 `/sessions` 一致的区间相交；
- Doris `fillOverviewExtras` 同一条件分支（`App/Model/Agent`）漏掉其余维度；
- `ListSessions` 的 SQLite 版没有按 `env` 收窄、Doris 版没有 `env`/`agent` 收窄（单实例库里混多环境时 `/sessions?env=` 不生效）。

修复：
- `server/internal/store/sqlite/rollup.go`：新增 `needsTraceSessionScope(f)`；概览会话数在带任何筛选维度时用 `whereTraces(f)` 反查 `session_id`，否则用 `end_ms>=? AND start_ms<=?`（+tenant）。
- `server/internal/store/sqlite/sqlite.go`：`overviewRaw` 复用同一判断；`ListSessions` 增加 `env` 反向过滤。
- `server/internal/store/doris/read_agg.go`：新增同口径 `sessionScopeViaTraces(f)`，`fillOverviewExtras` 改为全维度反查；时间窗改为 `end_ms>=? AND start_ms<=?`。
- `server/internal/store/doris/read_ops.go`：`ListSessions` 补 `env`、`agent` 过滤。
- 回归断言：`server/internal/store/sqlite/overview_sessions_test.go` 的 `TestOverviewSessionsRespectsFilter` 覆盖 raw 与 rollup 两条路径的 service/namespace/env/app/model/agent 收窄和 `/sessions?env=`；`scripts/test/ai-3format-accuracy.py` 增加概览 + 流量曲线断言。

### 3. 运行方式与结果

独立空实例（避免污染依赖“20 条链路”的确定性套件，命令见 `docs/ops/testing.md`）：

```bash
go build -o bin/obs ./server/cmd/obs
rm -rf /tmp/ai3-verify && mkdir -p /tmp/ai3-verify
OBS_SQLITE_PATH=/tmp/ai3-verify/obs.db OBS_INGEST_SPOOL_DIR=/tmp/ai3-verify/spool \
  setsid nohup ./bin/obs --addr=:18710 --otlp-addr=:14330 --grpc-addr=:14331 \
  >/tmp/ai3-verify/server.log 2>&1 </dev/null &
OTLP=http://127.0.0.1:14330 OBS=http://127.0.0.1:18710 \
  python3 scripts/test/ai-3format-accuracy.py
```

结果：**194/194 passed**（修复前概览会话断言失败；修复后通过）。

## 二、三轮 Review Loop

### Loop 1：逐页看 AI 可观测（1440/1100/深色）—静态裁切与开发向文案

方法：Playwright 截图 + DOM 裁切审计（`scrollWidth > clientWidth` 的按钮/表头/分段器/卡片副标题），并把发现对照 Langfuse 源码行为。

| 发现 | Langfuse 源码对照 | 修复 |
|---|---|---|
| 链路详情右栏 IO 预览（约 420px）头部把三视图切换裁成「Markd」，且显示 `（没有 gen_ai.input.messages，用 Markdown 视图）` 开发向属性名 | `IOPreview/IOPreview.tsx` + `components/ViewModeToggle.tsx` 的 Tab 切换始终完整显示、不暴露内部属性名 | `src/components/IOPreview.tsx`：删除属性名提示，tooltip 改用户向；头部 `flexWrap` + `.io-seg` 收紧内边距（`styles.css`），1440 下「标题/字数/三视图/复制」单行放得下，更窄时才整体折行 |
| LLM 链路表头「Token 入/出」（78<83）在 1440 被裁，「错误」（38<42）在 1100 被裁；模型列 78px 把 `claude-3-5-sonnet` 截成 `claude-3-...` | Langfuse `TracesTable` 默认列按内容留宽、长值 hover 看全文 | `TraceTableView.tsx`：LLM 列宽调整为 88/104/**140**/60/**84**/66/**46**/**96**，表头/入口/模型单元格补 `title` |
| 评分分析两张并排卡片副标题被截成「同一条链路…」「行 = A「empty_answer」判定，列 = …」 | `ScoresAnalyticsPage.tsx` / `ScoreAnalyticsDashboard` 卡片头简洁、信息在卡内 | `CorrelationPanel.tsx` 副标题缩为「同链路配对」，`ConfusionPanel.tsx` 缩为「行 = A 判定，列 = B 判定；分数 ≥ t 记为通过」 |
| 模型定义 KPI 脚注「保存时整表替换」是内部实现文案；Prompt 与实验页顶部还显示「N 条评分」与当前页无关 | Langfuse `Models` / `PromptsPage` 头部只展示与该页有关的信息 | `models.tsx` foot 改「生效中的计价规则」；`quality.tsx` `mergedTab` 时 TitlesRow 不再显示评分数 |

### Loop 2：交互与语义复查—数据口径 + 文案/标签一致性

| 发现 | 依据 | 修复 |
|---|---|---|
| 概览「会话数」不随 service/namespace/env/app/model 筛选收窄（见上节） | 三方言断言：3 个方言筛选后 sessions 都是全站 6，而不是 2；与 `/sessions` 列表口径冲突 | SQLite raw/rollup + Doris + ListSessions 修复，并加 Go 回归测试与 Python 三方言概览/曲线断言 |
| 评估器配置抽屉暴露 schema 字段名（`采样 sampling（%）`/`延迟 delay（分钟）`/`过滤 filter`/`时间范围 time_scope`/`回填未启用`/`只提交改动过的字段`/标题「作业配置」） | Langfuse `EvaluatorForm` / `InnerEvaluatorForm` 用户向字段与说明 | `quality.tsx` 改为「采样比例 / 延迟评估（分钟）/ 过滤条件 / 评估范围（仅实时新链路）/ 只保存改动过的项 / 评估配置 · …」，testid 不变 |
| 成本页把后端空维度占位值直接显示为 `(unknown)`（表格 + 「最贵」KPI）；脚注「上报的 span 还没有 team 属性…」偏开发向 | 成本页用户向表达 | `cost.tsx`：Agent 维度 `(unknown)/空` 展示为「未归属」（下钻仍用原 key）；foot 改「当前数据没有携带团队信息，因此暂不展示『团队』维度。」 |
| 标注队列 `default` 队列直接显示原始 id | 队列概念用可读名称 | `annotations.tsx` 增加 `default → 默认队列` 映射 |
| Playground 无模型引导写「配置兼容端点与密钥」 | 用户向引导 | `playground.tsx` 改「配置模型服务与密钥」 |

### Loop 3：终检—构建、单测、全量 AI 套件、对比度、窄屏/深色

| 检查 | 结果 |
|---|---|
| `go build ./...` / `go test ./server/...` | 通过（含新增 `TestOverviewSessionsRespectsFilter`） |
| `npx tsc --noEmit` | 0 error |
| `./scripts/rebuild.sh` | 成功（前端产物 + 二进制 + 主实例 :18700） |
| `scripts/test/ai-3format-accuracy.py`（独立 :18710） | **194/194 passed** |
| `scripts/test/dialect-check.py`（属性方言 32 项） | 32/32（见下“证据”说明） |
| `ui-ai-review` | 32/32（新增 IO 无属性名提示、三视图不裁、评分卡片副标题不截断 3 条断言） |
| `ui-ai-sweep` | 38/38（新增 LLM 表头不裁切断言） |
| `ui-ai-pagination` | 18/18 |
| `ui-llm` / `ui-eval-loop` / `ui-annotations-flow` / `ui-annotations` | 17/17 · 15/15 · 30/30 · 5/5 |
| `ui-flows2` / `ui-plan3` / `ui-plan5` / `ui-batch-labels-pg` / `ui-nav` | 15/15 · 20/20 · 8/8 · 14/14 · 37/37 |
| `ui-contrast`（AI 9 页 × 浅/深） | 146/146 PASS（0 FAIL，14 条按设计跳过） |
| DOM 裁切审计（1440/1100/深色 × AI 13 页，test-env 富数据） | 无横向溢出、无可交互控件/表头裁切、无 console error |
| 截图复查 | `/tmp/ai-shots3/`（1440 浅/深、1100、OTel 结构化对话气泡、会话详情、评分分析等） |

> 说明：`dialect-check.py` / `semconv-equiv*.py` 在基线阶段对 fresh 主实例跑过（32/32、13/13、41/41）；本轮新增的三方言脚本做了更完整的端到端核对（194 条）。`ui-ai-review` 中新增的评分卡片副标题断言会检查 `.card-sub` 的 `scrollWidth <= clientWidth + 2`（1440 下）。

## 三、Langfuse 有而我们没有的重要功能（已记录，本轮不新增）

| 优先级 | 功能 | Langfuse 源码依据 | 我们现状 / 差距 |
|---|---|---|---|
| P0 | 可编程评估：LLM-as-judge 模板编辑、变量映射、试跑、运行日志；Code evaluator | `web/src/features/evals/pages/TemplatesPage.tsx`、`NewTemplatesPage.tsx`、`components/EvalTemplateForm.tsx`、`CodeEvalTemplateFormBody.tsx`、`EvalLogTable.tsx`、`EvalTestRunCard.tsx` | 后端已有 `/eval-templates` GET/POST/DELETE、evaluator-configs 支持 `template_id`，但 UI 没有模板管理/绑定/试跑/运行日志；只有 6 个内置规则 + 2 个内置 judge |
| P1 | Agents 专页：智能体画廊、详情、周期对比、Split View | `web/src/features/agents/AgentsPage.tsx`、`components/AgentGallery.tsx`、`AgentDetail.tsx`、`AgentSplitView.tsx` | 有 `/api/v1/agents` 聚合接口与链路/应用上的 agent 字段，但没有「智能体」菜单页/详情/对比 |
| P1 | 输出纠错（Corrections）与多模态 Media 预览 | `web/src/features/corrections/`、`web/src/features/media/`、`IOPreview/IOPreview.tsx` 的 `media`/`outputCorrection` props | IOPreview 只把非文本 part 显示为 `[type]` 占位；不能看图片/音频，也不能对输出做纠错标注 |
| P1 | 评分分析 V2 完整四卡：统计摘要、时间趋势、分布、热力图 | `web/src/features/scores/ScoresAnalyticsPage.tsx`、`features/score-analytics/components/ScoreAnalyticsDashboard`（StatisticsCard/TimelineChartCard/DistributionChartCard/HeatmapCard） | 我们已有分布直方图、两评估器相关散点、混淆矩阵、明细表；缺统计摘要卡、时间趋势、热力图 |
| P2 | Playground 多轮 Messages 编辑、结构化输出 Schema、工具配置、保存为 Prompt 版本 | `web/src/features/playground/page/components/Messages.tsx`、`StructuredOutputSchemaSection.tsx`、`CreateOrEditLLMToolDialog.tsx`、`SaveToPromptButton.tsx` | 我们是「单模板正文 + {{变量}} + 单次/多模型对比 + 预设」；不能编辑 system/user/assistant 多轮消息、不能存为新 Prompt 版本 |
| P2 | Prompt 详情与指标页、受保护 labels、导入导出/复制文件夹；数据集版本化与运行历史/对比图表 | `web/src/features/prompts/PromptDetail.tsx`、`PromptMetricsPage.tsx`、`ProtectedLabelsSettings.tsx`；`web/src/features/datasets/DatasetRunPage.tsx`、`DatasetCompareChartsPage.tsx` | 我们已有 Prompt labels/文件夹/依赖/diff/使用量汇总与数据集条目抽屉 + 实验对比；缺独立 Prompt 详情指标页/受保护 label/条目版本化/数据集运行历史图表 |
| P2 | Automations（评估/事件触发动作编排） | `web/src/features/automations/` | 后端有 `/api/v1/automations` 接口，前端无入口；当前主要靠评估计划 + 告警 webhook |

## 四、本轮文件

- 数据准确性：`scripts/test/ai-3format-accuracy.py`（新增）、`server/internal/store/sqlite/overview_sessions_test.go`（新增）
- 后端修复：`server/internal/store/sqlite/{rollup.go,sqlite.go}`、`server/internal/store/doris/{read_agg.go,read_ops.go}`
- 前端（AI 可观测）：`src/components/IOPreview.tsx`、`src/styles.css`、`src/components/traces/TraceTableView.tsx`、`src/components/score-analytics/{CorrelationPanel,ConfusionPanel}.tsx`、`src/pages/{quality,models,cost,annotations,playground}.tsx`
- 测试：`scripts/test/{ui-ai-review,ui-ai-sweep,ui-annotations-flow}.mjs`
- 文档：`docs/ops/testing.md`、`docs/review/ai-3format-langfuse-review-2026-12.md`
- 构建产物：`server/web/ui/{build.txt,index.html,assets/}`（`assets/` 不入库）
- 本地测试辅助（gitignored，不提交）：`scripts/dev-env.sh`（指向 fresh_reset 的 test 实例 :18792）

## 五、边界与风险

- 环境变量/多环境门户：本地 `scripts/dev-env.sh` 配了 `OBS_ENVS` 指向 :18792，`ui-ai-pagination`/`ui-ai-sweep` 才按 test 环境数据断言；这是既有测试前提（dev-env.sh 在 .gitignore 中），未改动产品逻辑。
- 分钟 rollup 与评估 worker 有 15–60s 延迟；三方言脚本用轮询等待（最长 180s），不会读到半成品就断言。
- 三方言语义差异保留：Phoenix/OpenInference 没有 prompt 名（只有版本），不强行归并到 `/prompts` 的按名统计；Langfuse 的 `cost_details` 不采纳（成本统一按价目表），本次脚本专门断言了按价目表成本一致。
- 未新增后端 AI 功能；上面列出的 Langfuse 重要缺口需要单独立项（尤其评估模板 UI 与 Agents 页）。
