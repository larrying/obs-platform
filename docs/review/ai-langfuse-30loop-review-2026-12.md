# AI 可观测 × Langfuse 源码级：30 轮 Review（2026-12-19）

- 对照对象：Langfuse 源码本地 checkout `/tmp/langfuse`（commit `8c2cdc7`，2026-12-18）：`web/src/features/{traces,sessions,scores,score-analytics,evals,agents,playground,prompts,datasets,corrections,media,automations}` 与 `web/src/features/traces/components/IOPreview/`。
- 范围：AI 可观测菜单全部页面 + 依赖读接口 + 平台里的 AI 接入指南/成本/模型定义；不新增产品功能。
- 数据验证：新增 `scripts/test/ai-3format-accuracy.py`（OTel GenAI / Dify→Phoenix / Langfuse v3 三方言，独立空实例），最终 **203/203 passed**；另加 3 个 Go 回归测试。

## 30 轮记录

| # | 轮次范围 | 对照 / 检查 | 发现 → 处理 | 证据 |
|---|---|---|---|---|
| 1 | 三方言基准：OTel GenAI | 4 链路/10 span 手算数据，逐个核对 `/applications` `/traces` `/traces/{id}` `/sessions` `/breakdown` `/platform/cost` `/errors/top` `/prompts` `/evaluations/scores` `/agents` | 发现 `/overview?query=service:…` 的 `sessions` 不随筛选收窄（全站 6 而非 2）→ 修复 SQLite raw/rollup + Doris（见 Loop 28） | `ai-3format-accuracy.py` 概览/流量断言 |
| 2 | 三方言：Dify → Phoenix | resource `openinference.project.name`、`metadata` JSON（app_id/app_name/workspace_name/conversation_id/from_end_user_id/app_mode/node_id/level/status_message）、`llm.token_count.*`、`retrieval.documents`、节点 metadata app_name 不冒充智能体、metadata level=ERROR（status 仍 OK） | 解析数字全部正确；接入指南缺 Dify metadata 说明 → Loop 23 补文档 | 187 条方言断言全过（循环 1 后扩到 203） |
| 3 | 三方言：Langfuse v3 | `langfuse.observation.type/model.name/usage_details/cost_details/completion_start_time/level/input/output`、`prompt.name/version`、`trace.tags`、EVALUATOR/GUARDRAIL 不计 LLM | `cost_details` 不采纳、TTFT=400ms、token 解析、level=ERROR 均正确；无改动 | `ai-3format-accuracy.py` + `dialect-check.py` 32/32 |
| 4 | 多 LLM span 链路预览 | Langfuse 会话对话视图/链路列表同时展示首问与末答；检查 `/traces?preview=1`、`/sessions/{id}.previews` | 发现前后端只取「同一条（最后/第一条）LLM span」的输入+输出：输入在第一条、最终回答在最后一条时一侧显示 `—`。修复 SQLite `ListTraces` 子查询（最早非空输入 + 最晚非空输出）、Doris `fillTracePreviews`、`handleSessionDetail` 聚合；新增 `TestTracePreviewCombinesFirstInputAndLastOutput` 与三方言多 span 断言（+6） | `ai-3format-accuracy.py` 203/203；Go 测试通过 |
| 5 | 评分列表过滤与 total | `/evaluations/scores?evaluator=truncated&failed=1` 的 `total` 必须与过滤后一致 | 发现 `EvalScoresCount` 忽略 `evaluator/failedOnly`，total 是未过滤总数 → 接口/store 接口/SQLite/Doris 全改签名并同步过滤；新增 `TestEvalScoresCountMatchesFilters` 与三方言断言（+3） | `ai-3format-accuracy.py` 203/203；Go 测试通过 |
| 6 | LLM 应用页 | 排序/分页/KPI/空态/行内「链路·成本·评估」；对照 Langfuse Agents/Traces 表格密度 | 无新缺陷（`ui-ai-pagination`、`ui-ai-sweep` 覆盖）；KPI 与接口汇总一致 | `ui-ai-pagination`、`ui-ai-sweep` |
| 7 | LLM 链路列表 | 表头宽度/模型列省略/hover 全文；对照 Langfuse `TracesTable` | 发现 `Token 入/出`（78<83）在 1440 被裁、`错误`（38<42）在 1100 被裁、模型 78px 过窄 → `LLM_COL_W` 调为 88/104/140/60/84/66/46/96，表头/入口/模型补 `title`；`ui-ai-sweep` 增表头不裁断言 | `ui-ai-sweep` 全过；DOM 裁切审计 0 |
| 8 | 链路详情 IO 预览头 | 对照 Langfuse `IOPreview.tsx` + `ViewModeToggle.tsx` | 发现右栏 420px 时分段器被裁成「Markd」，且显示 `没有 gen_ai.input.messages，用 Markdown 视图` 内部属性名 → 删属性名提示、tooltip 用户向、头部可换行、`.io-seg` 缩内边距（1440 单行完整显示）；`ui-ai-review` 增 2 条断言 | `ui-ai-review` 通过；DOM 检查 seg 不裁 |
| 9 | 链路详情结构化消息 | OTel `gen_ai.input/output.messages` 气泡、system prompt 折叠、对话/Markdown/JSON 三视图、复制 | 用 OTel 自造数据实测气泡「用户/助手」渲染正确；无新缺陷 | OTel 截图 `/tmp/ai-shots3/otel-trace-final.png` |
| 10 | 链路详情各视图与 span 侧栏 | 瀑布/Span 列表/统计/火焰图/拓扑图/评估/评论；概览/属性/事件/关联 span/输入输出/评分/评论 | 自动化点击全 tab：无报错、无横向溢出、无裁切；「事件」空态文案明确说明非加载失败 | `stateaudit.mjs` 0 告警 |
| 11 | 会话列表 | 服务端搜索/筛选/分页/空态清筛选/行点击；对照 Langfuse Sessions | 无新缺陷；筛选/分页全走 URL 与服务端 | `ui-ai-review`、`ui-ai-pagination`、`ui-llm` |
| 12 | 会话详情 | 对话视图/只看异常轮次/KPI/失败轮次/轮次时间轴/链路明细 | 发现开「只看异常轮次」后顶部 KPI（轮次/成本/Token/错误）跟着变成子集，且 0 条时误报「可能已被留存策略清理」→ KPI 固定用全会话 `allTurns`；空态改「没有异常轮次（关闭查看全部）」并提供按钮；`ui-ai-review` 增回归断言 | `ui-ai-review` 通过；test-env 截图复查 |
| 13 | 评估页（评估器） | KPI 卡/通过率趋势/评估器表/立即评估/配置抽屉；对照 Langfuse EvaluatorTable/Form | 清理抽屉内 schema 字段名：`作业配置`→`评估配置`，`采样 sampling（%）/延迟 delay（分钟）/过滤 filter/时间范围 time_scope/只提交改动过的字段`→中文用户向；给「通过线」输入补 `aria-label`；testid 不变 | `ui-eval-loop` 通过 |
| 14 | 评分记录 tab | 应用/Agent 筛选、行抽屉、通过语义（`src/lib/scores.ts`）、提示问 AI | 无新缺陷；通过/未通过判定与 KPI 同口径 | `ui-ai-review`、`ui-flows2` |
| 15 | 评分分析 | 对照 Langfuse `ScoresAnalyticsPage`/`ScoreAnalyticsDashboard`；多选、A/B 互斥、阈值写 URL、混淆矩阵/相关/明细 | 发现 1440 下相关性/混淆矩阵卡片副标题被截成半句 → 缩为「同链路配对」「行 = A 判定，列 = B 判定；分数 ≥ t 记为通过」；`ui-ai-review` 增副标题不截断言 | `ui-ai-review` 通过；DOM 审计 0 |
| 16 | 评分维度 | 空态/新建编辑弹窗/校验（touched 后才亮红）/归档/整表保存 | 检查弹窗字段与归档状态，无缺陷（`ui-ai-pagination` 覆盖空名校验） | `ui-ai-pagination` |
| 17 | Prompt 与实验（Prompt） | 文件夹树增删改/归属、labels/production、版本对比、依赖徽标、使用量表；对照 Langfuse PromptsPage/PromptDetail | 发现 Prompt 与实验页顶部仍显示全局「N 条评分」（与当前页无关）→ `mergedTab` 时移除；表头/表格在 1440/1100 无裁切 | Prompt 页截图 + `ui-plan5`/`ui-flows2` |
| 18 | 实验与数据集 | 数据集列表/条目抽屉（编辑/删除/跑一次/从链路加入）/CSV 导入导出/新建实验/实验对比 | DOM 与截图审计：无溢出/无裁切/无 console error；现有交互测试通过 | `ui-flows2`、`ui-plan5`、`ui-batch-labels-pg` |
| 19 | Playground | 单次/对比、Prompt 版本填充、变量识别、预设保存、从链路带入；对照 Langfuse Playground | 无模板时引导文案「兼容端点」略技术 → 改「模型服务与密钥」；模式切换/运行栏在 1100 仍可用 | `ui-plan3`、`ui-batch-labels-pg`、截图 |
| 20 | 标注队列 | 队列筛选/状态 seg/KPI/进度条/下一条领取锁/指派/判定回写；对照 Langfuse annotation-queues | 发现队列列直接显示后端 `default` → 映射「默认队列」；队列下拉缺可访问名 → 补 `aria-label/title`；同步更新 `ui-annotations-flow` 断言 | `ui-annotations-flow` 30/30、`ui-annotations` 5/5 |
| 21 | 模型定义 | 对照 Langfuse Models/UpsertModelForm：匹配模式测试、新建/编辑/删除、分档 | 清理编辑弹窗内部字段文案：`分档（pricingTiers）`→`分档计价`、`cache_read $/1M`→`缓存读取价 $/1M`、`per_1m_tokens（美元 / 百万 token）`→`每百万 token（USD / 1M）`（value 不变） | `ui-ai-review` 模型 CRUD 断言通过 |
| 22 | 成本与用量 | Agent/模型/服务/应用/命名空间切换、趋势、价目表编辑 | 发现 `(unknown)` 直接显示为表格与「最贵」KPI、脚注「上报的 span 还没有 team 属性…」偏内部 → 展示「未归属」（下钻 key 不变）并改写脚注；维度/价目表交互正常 | test-env 成本页复查 + `ui-flows2` |
| 23 | AI 接入指南（平台） | 对照 `server/internal/ingest/otlp.go` 实际读取键 | 发现三处代码片段与矩阵把 provider 旧键写成 `gen_ai.namespace`（平台只认 `gen_ai.provider.name` / 旧 `gen_ai.system`）→ 全部改为 `gen_ai.provider.name`；Phoenix 失败标记补 `metadata level=ERROR/status_message`；新增「智能体/类型」行与 Dify metadata 说明 | `grep gen_ai.namespace` 清零；与 otlp.go 常量核对 |
| 24 | 无障碍/可访问名 | 全 AI 页面扫描无 text/aria-label/title 的按钮、无标签输入、重复 id | 评估器「通过线」输入、标注队列下拉缺可访问名 → 补 `aria-label/title`；其余按钮/输入均有可读名，无重复 id | `a11y.mjs` 0 条告警 |
| 25 | 深色 / 对比度 | `ui-contrast` AI 9 页 × 浅/深色 | 146 条量化全 PASS（0 FAIL / 0 WARN）；ECharts 画布文字 6 条按设计跳过 | `/tmp/contrast2.log`（终检重跑见下） |
| 26 | 1100 窄屏 / 响应式 | 1440/1100/深色 × 13 个 AI 页（含详情页，test-env 富数据）扫描横向溢出与控件裁切 | 修复 Loop 7 后无横向溢出、无可见控件/表头/IO 分段器裁切；链路详情 ≤1180 自动上下堆叠 | `audit2.mjs` 0 输出 |
| 27 | 开发向文案/内部术语清理 | 扫描 AI 页面/组件可见字符串中的内部名词（schema/字段名/属性名/整表/兼容端点/上报 span 等） | 已清理 IO 属性名提示、模型定义/编辑、评估配置抽屉、成本脚注、Playground 引导、链路详情 Playground 禁用提示（`没有 input_preview / gen_ai.prompt`→用户向） | 文案 grep 复查；`tsc` 通过 |
| 28 | SQLite + Doris 双实现一致性 | 新增/修改的 Store 路径按 AGENTS 红线双实现 | `needsTraceSessionScope`（SQLite）与 `sessionScopeViaTraces`（Doris）同口径；`fillTracePreviews` Doris 与 SQLite 子查询同口径；`EvalScoresCount` 两端都加 evaluator/failed；`ListSessions` SQLite 补 env、Doris 补 env/agent；`go build ./...`、`go test ./server/...` 通过 | Go 测试 3 个新增 + 既有全部 |
| 29 | 回归套件 | 静态门 + AI UI 套件 + 对比度 + 三方言脚本 | `go build ./...`、`go test ./server/...`、`npx tsc --noEmit` 全过；`ai-3format-accuracy.py` 203/203；AI 相关 UI 套件见下表 | 见「终检结果」 |
| 30 | 构建与部署终检 | `./scripts/rebuild.sh` → 重建前端/二进制 → 重建 Docker 镜像 → `docker compose up -d` | 构建成功、容器 healthy、新 bundle 上线（`/api/v1/envs`、`/healthz`、`/readyz`、资产 200）；仓库无临时产物 | `docker compose ps`、`git status` |

## 终检结果（Loop 29–30）

- `go build ./...`：通过
- `go test ./server/...`：通过（新增 `TestOverviewSessionsRespectsFilter`、`TestEvalScoresCountMatchesFilters`、`TestTracePreviewCombinesFirstInputAndLastOutput`）
- `npx tsc --noEmit`：0 error
- `scripts/test/ai-3format-accuracy.py`（独立空实例 :18710）：**203/203 passed**（含一轮 60s RefreshRecent 等待，避免 backdated 数据在 raw→rollup 切换瞬间抖动）
- `scripts/test/dialect-check.py`：32/32 passed
- UI 套件（`/tmp/suite30.log`）：`ui-ai-review 33/33`、`ui-ai-pagination 18/18`、`ui-ai-sweep 38/38`、`ui-llm 17/17`、`ui-eval-loop 15/15`、`ui-annotations-flow 30/30`、`ui-annotations 5/5`、`ui-flows2 15/15`、`ui-plan3 20/20`、`ui-plan5 8/8`、`ui-batch-labels-pg 14/14`、`ui-nav 37/37`
- `ui-contrast`（AI 9 页 × 浅/深）：146/146 PASS（0 FAIL / 0 WARN；6 条 ECharts 画布文字按设计跳过）
- DOM 裁切/溢出/console 审计（1440/1100/深色，13 页）：0 告警
- 测试环境说明：`scripts/dev-env.sh`（gitignored）配置 `OBS_ENVS` 指向 :18792，供 `ui-ai-pagination`/`ui-ai-sweep` 使用 test 环境数据

## 仍缺的 Langfuse 重要功能（已记录，本轮不新增）

| 优先级 | 功能 | Langfuse 源码依据 | 我们现状 |
|---|---|---|---|
| P0 | 可编程评估：LLM-as-judge 模板编辑、变量映射、试跑、运行日志、Code evaluator | `web/src/features/evals/pages/{TemplatesPage,NewTemplatesPage}.tsx`、`components/{EvalTemplateForm,CodeEvalTemplateFormBody,EvalLogTable,EvalTestRunCard}.tsx` | 后端已有 `/eval-templates` GET/POST/DELETE 与 evaluator-configs `template_id`，UI 无模板管理/绑定/试跑/日志；只有 6 内置规则 + 2 内置 judge |
| P1 | Agents 专页：智能体画廊、详情、周期对比、Split View | `web/src/features/agents/AgentsPage.tsx`、`components/{AgentGallery,AgentDetail,AgentSplitView}.tsx` | 有 `/api/v1/agents` 与 agent 字段，无独立菜单页/详情/对比 |
| P1 | Corrections 输出纠错 + Media 多模态预览 | `web/src/features/corrections/`、`web/src/features/media/`、`IOPreview.tsx` 的 `media/outputCorrection` props | IOPreview 仅把非文本 part 显示为 `[type]` 占位 |
| P1 | 评分分析 V2 四卡完整版：统计摘要、时间趋势、分布、热力图 | `web/src/features/scores/ScoresAnalyticsPage.tsx`、`features/score-analytics/components/*Card.tsx` | 已有分布直方图、两评估器相关、混淆矩阵、明细表；缺统计摘要卡/时间趋势/热力图 |
| P2 | Playground：多轮 Messages 编辑、结构化输出 Schema、工具配置、保存为 Prompt 版本 | `web/src/features/playground/page/components/{Messages,StructuredOutputSchemaSection,CreateOrEditLLMToolDialog,SaveToPromptButton}.tsx` | 已有单模板 + `{{变量}}` + 单次/多模型对比 + 预设 |
| P2 | Prompt 详情/指标页、受保护 labels、导入导出/复制文件夹；数据集版本化与运行历史/对比图表 | `web/src/features/prompts/{PromptDetail,PromptMetricsPage,ProtectedLabelsSettings}.tsx`；`web/src/features/datasets/{DatasetRunPage,DatasetCompareChartsPage}.tsx` | 已有 Prompt labels/文件夹/依赖/diff/使用量汇总、数据集条目抽屉 + 实验对比 |
| P2 | Automations 动作编排 | `web/src/features/automations/` | 后端有 `/api/v1/automations`，前端无入口 |

## 本轮代码/文档改动

- 后端：`server/internal/store/{store.go}`、`server/internal/store/sqlite/{sqlite.go,rollup.go,eval.go}`、`server/internal/store/doris/{read_traces.go,read_agg.go,read_ops.go,read_eval.go}`、`server/internal/api/{handlers.go,eval.go}`
- Go 测试：`server/internal/store/sqlite/{overview_sessions_test.go,eval_scores_count_test.go,trace_preview_test.go}`、`server/internal/api/batch_api_test.go`（签名同步）
- 前端：`src/components/IOPreview.tsx`、`src/styles.css`、`src/components/traces/TraceTableView.tsx`、`src/components/score-analytics/{CorrelationPanel,ConfusionPanel}.tsx`、`src/components/models/ModelEditor.tsx`、`src/pages/{quality,models,cost,annotations,playground,session,trace,llmonboarding}.tsx`
- 测试：`scripts/test/{ai-3format-accuracy.py,ui-ai-review.mjs,ui-ai-sweep.mjs,ui-annotations-flow.mjs}`
- 文档：`docs/ops/testing.md`、本文件、`docs/review/ai-3format-langfuse-review-2026-12.md`（上一轮 3-loop 记录）

## 边界与风险

- 多环境：本地 `scripts/dev-env.sh`（gitignored）配置 `OBS_ENVS` 指向 :18792；`ui-ai-pagination`/`ui-ai-sweep` 依赖该 test 环境数据，这是既有测试前提。
- 分钟 rollup 与评估 worker 有 15–60s 延迟；三方言脚本轮询等待（≤180s），避免半成品断言。
- 方言差异保留：Phoenix 无 prompt 名（只有版本）不强行归入 `/prompts` 按名统计；Langfuse `cost_details` 不采纳，统一按价目表计费。
- 本轮未新增产品功能；上表 Langfuse 重要缺口需另行立项。
