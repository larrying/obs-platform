# Lane 2 源码级对比：评估层（evals / score-configs / score-analytics / scores / annotation-queues / comments）

- 参考源码：`/tmp/refs/langfuse`（commit e812de0，**仅 components/hooks 子树**：`@langfuse/shared`、`features/*/lib`、`features/*/utils`、`features/*/types` 未随包检出）
- 我方：`/home/admin/obs-platform`（HEAD 5e2a1da）
- 方法：只读对照两侧源码，逐项记录「参考文件:行 → 数据模型字段与交互/算法 → 我方文件:行 → 结论 → 追平最小改动」
- 标注约定：`未验证` = 该实现位于未检出的 `@langfuse/shared` / `features/*/lib` / `prisma` schema，只有调用点可证；`推断` = 由调用点反推、未读实现

---

## 0. 总览

| # | 能力域 | Langfuse 形态 | 我方形态 | 差距 | 性价比最高的追平动作 |
|---|---|---|---|---|---|
| 1 | Eval templates | 模板实体（版本化、LLM-as-judge / Code 双类型、`{{var}}` + outputDefinition schema、试跑、日志） | 8 个硬编码评估器（`Catalog`），prompt 写死在 `evaluators.go:210/216` | **结构性**（无模板实体） | 建 `eval_templates`(id,name,version,prompt,vars,output_kind,categories,…) + 变量映射 JSON，worker 渲染 |
| 2 | Eval configs | target/filter/sampling/delay/timeScope/status/scoreName/variableMapping 全可配 | `{name, enabled, threshold, scale}` | **大**（无过滤/采样/暂停） | per-evaluator 规则文档进 settings JSON，worker 判定前过滤+哈希采样 |
| 3 | Score configs | 4 类型（含 TEXT）、min/max、categories(label+int value)、description、归档/恢复、dataType 不可变 | `scoreScale{kind,min,max,categories[]}`，无 description/归档/不可变 | **中** | 加 `archived`/`description`；kind 变更加 409 保护 |
| 4 | Score analytics | 双分对比：统计量(mean/std/mode)+pearson/spearman/mae/rmse+混淆矩阵+分布直方图+热力图+采样披露 | 单维通过率趋势（6 个 group_by） | **大**（维度完全不同的产品） | 加 `/evaluations/distribution`（直方图）与 `/evaluations/compare`（两评估器相关） |
| 5 | Scores 录入 | 表单即 score config 驱动、blur 保存、乐观更新、已保存不可改、双人（trace+observation）同表单 | `ManualScoreForm` 单条提交，重复提交产生多条 | **中** | create 改 upsert（同 trace/span/evaluator/source=human 覆盖） |
| 6 | Annotation queues | 队列对象（scoreConfigs/sessionView/assignments）+ 逐条导航 + `fetchAndLockNext` 锁 + complete | 队列=字符串；只有列表/指派/判定，判定**不回写评分** | **大** | 判定写回 human 评分；`GET /annotations` 加 `after` 游标做逐条导航 |
| 7 | Comments | 任意对象类型、markdown、@提及、reactions、作者/权限删除、内联锚点 | JSON setting 存 `{entity:{id:[{id,body,author,created_ms}]}}`，仅 trace/score，无权限校验 | **中** | 删除加作者校验（1 处）；PUT 编辑 + updated_ms |

---

## 1. Eval templates

### 1.1 参考侧要点（Langfuse）

| 能力 | 文件:行 | 字段 / 机制 / 算法 |
|---|---|---|
| 模板类型枚举 | `features/evals/components/EvalTemplateTypeSelector.tsx:55-57` | `EvalTemplateType.LLM_AS_JUDGE` \| `EvalTemplateType.CODE`；选中值在 code 时退化为 `sourceCodeLanguage` |
| Code 子语言 | `EvalTemplateTypeSelector.tsx:117-141` | `EvalTemplateSourceCodeLanguage.TYPESCRIPT` / `PYTHON`；Python tab 只在 `supportedSourceCodeLanguages.includes(PYTHON)` 时出现；切换 language 时用 `sourceCodeDraftsRef` 保留各自的草稿（`handleTemplateTypeSelection:59-92`） |
| 模板字段 | `EvalTemplateForm.tsx:83`、`:520-536` | `name`、`prompt`、`vars`、`outputDefinition`、`type`、`sourceCode`、`sourceCodeLanguage`、`provider`、`model`、`modelParams`、`version`（由服务端递增） |
| 变量提取（`{{var}}`） | `EvalTemplateForm.tsx:359-362` | `extractVariables(promptValue).filter(getIsCharOrUnderscore)` → mustache 风格 `{{input}}`，变量名限字符/下划线；`vars` 与 prompt 一起存 |
| 输出 schema（三选一） | `EvalTemplateForm.tsx:501-518` | `createNumericEvalOutputDefinition` / `createBooleanEvalOutputDefinition` / `createCategoricalEvalOutputDefinition`，入参均为 `{scoreDescription, reasoningDescription, (categories, shouldAllowMultipleMatches)}` |
| 输出 schema 字段语义 | `EvalTemplateForm.tsx:952-1000`（文案） | `reasoningDescription` = "explain its evaluation … prompted **before** the score is returned to allow for chain-of-thought"；`scoreDescription` = 分数/布尔/分类的选择指令 |
| 分类必须穷举 + 多值 | `EvalTemplateForm.tsx:855-890`、`:917-945` | 文案 "Categories must be exhaustive"（`:861`）；`shouldAllowMultipleMatches` 勾选后 "One score will be created for each selected match"（`:939-941`）；切到 CATEGORICAL 时 `replace(Array(MinimumCategoricalCategoryCount))` 预填空行（`:804-814`） |
| 输出 schema 反解 | `EvalTemplateForm.tsx:148-172` | `toOutputDefinitionFormValues`：`PersistedEvalOutputDefinitionSchema.parse` → `resolvePersistedEvalOutputDefinition` → 表单值；非 CATEGORICAL 强制 `shouldAllowMultipleMatches=false` |
| 模型绑定 | `EvalTemplateForm.tsx:663-745`、`:679-735`；`default-eval-model-setup.tsx:60-80` | 每模板二选一：`shouldUseDefaultModel` 或自定义 `provider/model/modelParams`；默认模型是 **project 级** `defaultLlmModel.upsertDefaultModel({provider, adapter, model, modelParams})` |
| 版本/克隆 | `EvalTemplateForm.tsx:404-420`、`:492` | `getCreateTemplateIntent()` → `{intent:"new-version",sourceTemplateId}` \| `{intent:"clone",cloneSourceId}` \| `{intent:"new"}`；重名拦截走 `allTemplates` 里同名最高 version（`:366-402`） |
| 变量映射（config 侧） | `VariableMappingCard.tsx:355-470`、`:601-700` | 每个 `{{var}}` 一行：`{templateVariable, langfuseObject, objectName, selectedColumnId, jsonSelector}`；`langfuseObject` 取值来自 `availableTraceEvalVariables`（trace/observation/score/…），`selectedColumnId` 是该对象的字段（`availableColumns`） |
| JSON path 选择器 | `VariableMappingCard.tsx:588-641`、`:700-745` | 仅当 `fieldHasJsonSelectorOption(selectedColumnId)` 时出现 `jsonSelector` 输入框，"Use JsonPath syntax to select from a JSON object"；`getJsonPathCompatibilityWarning` 做兼容告警 |
| 变量映射同步 | `VariableMappingCard.tsx:335-345`、`:415-424` | `useVariableMappingSync({templateVars, currentMapping})` → `{inSync, added, removed}`；不同步时编辑态给 Banner 提示 |
| Prompt 预览 | `EvaluationPromptPreview.tsx:13-25`、`:80+` | 按变量序号轮转 5 种颜色（`VARIABLE_COLORS`/`getVariableColor`）渲染替换后的 prompt；>1000 字符截断 |
| 模板列表 | `EvalsTemplateTable.tsx:380-420`、`:430-440` | 列：name / type（`TemplateTypeBadge`→ "LLM-as-judge"｜"TypeScript"｜"Python"）/ resultType / maintainer（Langfuse vs User）/ latestCreatedAt / usageCount / latestVersion / id / actions；`showClone = !isUserMaintained && !isCodeTemplate`，`showEditAndDelete = isUserMaintained` |
| 模板详情 | `EvalTemplateDetail.tsx:186-232`、`:234-262` | 右侧 SidePanel = 同名模板的**版本历史**（`allTemplatesForName` 按 version 降序，`index===0` 标 active）；只有 `template.data?.projectId` 非空（用户自建）才可编辑，Langfuse 内置只读 |
| Code 模板编辑器 | `CodeEvalTemplateFormBody.tsx:66`、`:374-390`、`:485` | CodeMirror + 语言特定 hover docs（`getCodeEvalHoverDocs`）+ 补全（`getCodeEvalCompletionExtension`）+ ruff 格式化（`formatPythonCodeEvalSourceWithRuff`）；`ctx` 变量高亮并提示函数契约文档 |
| 试跑（code） | `CodeEvalTestRunCard.tsx:96-115`、`:238-290`、`:305-345` | `api.evals.testRunCodeEval({projectId, evalTemplateId, target, mapping, scoreName, observationId, traceId, startTime})`；输入预览与真实 payload 一致 `{observation:{input,output,metadata,toolCalls}, experiment:{itemExpectedOutput,itemMetadata}}`；输出 `{scores:[{dataType,value,…}], executionTraceId}` → 可点开执行链路；`BOOLEAN` 的 `value===1` 转 true（`:340-352`） |
| 试跑错误分类 | `CodeEvalTestRunCard.tsx:356-390` | `getCodeEvalErrorCategory`: `PAYLOAD_TOO_LARGE\|RESULT_TOO_LARGE\|SOURCE_TOO_LARGE\|TIMEOUT\|OUT_OF_MEMORY`→resource_limit，`LAMBDA_CONCURRENCY_LIMIT`→rate_limit，`INVALID_RESULT\|INVALID_SOURCE\|UNSUPPORTED_RUNTIME\|USER_CODE_ERROR`→user_input，其余 internal |
| 执行日志 | `EvalLogTable.tsx:44-58`、`:108-262` | `JobExecutionRow{status, scoreName, scoreValue, scoreComment, scoreMetadata, startTime, endTime, traceId, executionTraceId, templateId, evaluatorId, error}`；`scoreValue = stringValue ?? value`（`:240-246`） |
| 执行状态集 | `EvalLogTable.tsx:36-42` | `JobExecutionStatus.COMPLETED/ERROR/PENDING/CANCELLED/DELAYED` → UI status `completed/error/pending/cancelled/delayed` |
| 日志过滤 | `EvalLogTable.tsx:82-100`、`:104-112` | `evalLogFilterConfig` + `EVAL_LOGS_FIELD_REGISTRY`，按 `jobConfigurationId` 收窄到某一评估器 |

### 1.2 我方现状

| 能力 | 文件:行 | 实际实现 |
|---|---|---|
| 评估器清单 | `server/internal/eval/evaluators.go:31-40` | `var Catalog = []CatalogEntry{…}` 8 条硬编码：`truncated/empty_answer/tool_failure/tool_args_invalid/pii_leak/latency`（rule，target=trace）+ `quality/hallucination`（llm，target=span，默认 disabled） |
| 清单结构 | `evaluators.go:16-24` | `CatalogEntry{Name, Kind(rule\|llm), Target(span\|trace), Description, Threshold, Enabled}` —— 无 prompt、无 vars、无 outputDefinition、无 model、无 version |
| LLM prompt | `evaluators.go:206-219` | `llmJudge{name, judge, namespace}`：`quality` 的 namespace 在 `:210`，`hallucination` 在 `:216`，都是 Go 字符串常量，**唯一**的"模板" |
| 变量机制 | `evaluators.go:239-273`（`promptParts`） | 无 `{{var}}`、无 json path。固定三元组：`user` = 第一个 LLM span 的 `InputPreview`（截 800 字），`answer` = 最后一个 LLM span 的 `OutputPreview`（截 1200 字），`contextText` = 前 8 个 tool span 的 `ToolName → OutputPreview(300)`；拼成固定中文输入 `evaluators.go:230-231` |
| 输出解析 | `server/internal/eval/judge.go:77-158` | `Judge.Score` → OpenAI 兼容 `/chat/completions`；`parseVerdict`（`:130-158`）容错 markdown fence/多余文本，字段只有 `{score,label,reason}`；`score>1` 视为百分制除以 100，钳到 [0,1]；`label` 空则 `labelFor(score)`（`:160-168`：≥0.85 good / ≥0.7 acceptable / ≥0.4 weak / 其余 bad） |
| 分类输出 | — | **不存在**：LLM judge 只会返回 0–1 连续分；`scale.kind=categorical` 只影响 UI 与人工评分折算，自动评分永远给数值 |
| 试跑 | `server/internal/api/eval.go:277-302`（`handleEvalRun`） | 没有单样本试跑：`RunOnceLimit(n)` 对全部评估器跑一批真实 trace（`worker.go:118-123`），无法"拿一条 trace 试一个 prompt" |
| 日志 | `server/internal/store/store.go`（`EvalRun`）+ `worker.go:203-206`、`:275-282` | `EvalRun{ID, Tenant, Evaluator, Target, Status(running\|done), StartedMs, FinishedMs, Total, Passed, AvgScore, Config json{kind,mode}}`；无 per-execution 记录（Langfuse 是每 trace 一条 JobExecution），失败只在 `Summary.Errors[]` 里（`worker.go:284-286` 只 log 第一条） |
| 版本化 | — | 不存在；prompt 改动即全局生效，无历史 |

### 1.3 结论

1. **我们的"评估器"= Langfuse 的「template + config」两层的合并体**，且模板层被 Go 常量取代：`CatalogEntry` 同时充当模板元数据与运行配置（`evaluators.go:17-25` vs `EvalTemplateForm.tsx:520-536`）。
2. **变量映射机制完全缺失**：Langfuse 是"模板 `{{var}}` ↔ 目标对象字段（+可选 json path）"的可视化映射（`VariableMappingCard.tsx:355-470`），我们是写死的 `promptParts` 三元组。这意味着我们**不能评估"任意一条 trace 的任意字段"**，只能评估固定的 input/output/tools。
3. **输出 schema 是最大语义差**：Langfuse 模板创建时就把 `scoreDataType` 定死（numeric/boolean/categorical，`shouldAllowMultipleMatches` 决定一条可产多分），LLM 的 system prompt 由 `scoreDescription`/`reasoningDescription` 拼装；我们的 `scale` 只在 UI/人工评分侧生效，**LLM judge 的 prompt 与 label 词表都写死，scale 改了也不会影响 judge 行为**（`evaluators.go:210/216` 里的 `"good|acceptable|weak|bad"` vs `eval.go:171-176` 的 scale）。
4. **试跑缺失是日常迭代的最大摩擦**：Langfuse 有 per-sample preview + test run（`CodeEvalTestRunCard.tsx:96-115`），我们的"运行评估"要跑一批、等 60s tick、再回看评分记录。

### 1.4 追平最小改动

按"一次改动能拿到最多价值"排序，**不必先做整套模板 CRUD**：

1. **让 prompt 可配（最小闭环，1 张表 + 3 处改动）**
   - 新表 `eval_templates(id TEXT PK, name TEXT, version INTEGER, kind TEXT /* llm|code */, prompt TEXT, vars TEXT /* json []string */, output_kind TEXT /* numeric|boolean|categorical */, score_desc TEXT, reasoning_desc TEXT, categories TEXT /* json */, allow_multi INTEGER, model TEXT, created_ms INTEGER)`（放 control store，与 `evaluator_configs` 同库：`server/internal/control/store.go:104`）。
   - `server/internal/eval/evaluators.go:206-219`：`llmJudge.system` 由模板行拼装 —— `namespace = prompt + score_desc + reasoning_desc`，label 词表按 `output_kind` 从模板取（categorical 时用 `categories`）。
   - `judge.parseVerdict`（`judge.go:130-158`）在 `output_kind=categorical` 时按 categories 校验 label，非法则回退 `labelFor`；`allow_multi` 时返回多条（需把 `Result` 拆成 `[]Result`）。
2. **加 `{{var}}` 变量映射（复用现有 `Attrs`/`InputPreview`）**
   - 模板 `vars` + 映射 JSON `{var: "span.output" | "span.input" | "trace.attr.<k>" | "tool.output"}`；渲染函数替换 `evaluators.go:230-231` 的固定中文壳。
   - 映射语法先只支持窄集合（`evaluators.go:239-273` 已经能取到的三类），**不要**先做 Langfuse 的 `langfuseObject × selectedColumnId × jsonSelector` 三维（`VariableMappingCard.tsx:601-700`），那是随对象模型规模增长的。
3. **加单样本试跑（约 40 行）**
   - `POST /api/v1/evaluations/test-run {evaluator, trace_id, span_id?, template_id?}`：复用 `worker.run` 里的单 trace 分支（`worker.go:228-268`），返回 `Result` + 渲染后的 prompt；不写 `eval_scores`。
   - 前端在 `src/pages/quality.tsx` 评估器行加「试跑」按钮，弹窗输入 trace_id → 显示 prompt 与实际回复。

---

## 2. Eval configs

### 2.1 参考侧要点（Langfuse）

| 字段 / 行为 | 文件:行 | 说明 |
|---|---|---|
| config 提交载荷 | `features/evals/components/InnerEvaluatorForm.tsx:697-740` | 创建：`{target, evalTemplateId, scoreName, filter, mapping, sampling, delay, timeScope, status}`；更新：`{delay, filter, variableMapping, sampling, scoreName, timeScope, status}` |
| 默认值 | `InnerEvaluatorForm.tsx:467-495` | `scoreName` 默认 = `<模板名>`；`sampling` 默认 **1**；`delay` 默认 **30**（秒），提交时 `*1000` 转毫秒（`:697`）；`timeScope` 默认 `["NEW"]`；`runOnLive` 默认 true → `status=ACTIVE` |
| timeScope | `InnerEvaluatorForm.tsx:623-641`、`:725`/`:738` | `["NEW"]` \| `["EXISTING"]` \| 两者；现代 target 一律强制 `["NEW"]`（`isModern ? ["NEW"] : values.timeScope`）。`["EXISTING"]` 表示"只跑历史、不跑新数据"（回填） |
| 目标过滤 | `InnerEvaluatorForm.tsx:470-479`、`:620-660` | `filter` 是 `singleFilterList`（过滤器三元组数组）；默认值按 target 分派：trace → `DEFAULT_TRACE_FILTER`（排除 internal 环境），observation → `DEFAULT_OBSERVATION_FILTER`（`type=GENERATION`）；未填满的过滤字段报 "Please fill out all filter fields"（`:643-645`） |
| 采样率 | `features/evals/v2/components/Rules/RuleSetup/components/RuleSamplingSection.tsx:9-16`、`:29-39` | `sampling ∈ [SAMPLING_SLIDER_MIN, 1]`，step `SAMPLING_SLIDER_STEP`，UI 以百分比显示；文案 "Set the percentage of matching observations this rule evaluates" |
| 规则作用域 | `RuleFilterStep.tsx:30-80` | `targetObject` 二选一：`EvalTargetObject.EVENT`（observation）或 trace 转录；**创建后固定**（`scopeLocked = mode==='edit' \|\| lockScope`，"Scope is fixed after creation"） |
| 启停 | `DeactivateEvalConfigDialogController.tsx:48-70`、`:88-94` | `evals.updateEvalJob({config:{status: ACTIVE\|INACTIVE}})`；`disabled` 三条件：`!hasAccess`、legacy 目标且 `!allowLegacy`（reactivation is a one-way door）、`timeScope === ["EXISTING"]` |
| 状态集 | `EvaluatorTable.tsx:94-100` | `status: ["ACTIVE","PAUSED","INACTIVE"]`（PAUSED 是采样率降级/告警触发后的中间态，具体写入方未验证） |
| 绑定模板 | `InnerEvaluatorForm.tsx:524`、`EvalsTemplateTable.tsx:400-420` | 一个 config 绑一个 template id；"Use Evaluator" 按钮从模板行跳到 `/evals/legacy/new?evaluator=<id>` |
| 预估 | `RuleEvaluatorsStep.tsx:60-80`、`useEvalTargetCount` | 命中数预估 + `useRuleCostEstimate` 成本预估（页面显示 `usdFormatter`） |

### 2.2 我方现状

| 字段 / 行为 | 文件:行 | 说明 |
|---|---|---|
| 提交载荷 | `server/internal/api/eval.go:116-167` | `{name, enabled, threshold, scale}` —— 只有 4 个字段 |
| 校验 | `eval.go:129-137` | `name` 非空；`threshold ∈ (0,1]`；`scale` 走 `normalizeScale`（`eval.go:232-262`） |
| 持久化 | `server/internal/control/store.go:436-445` | 表 `evaluator_configs(name TEXT PK, enabled INTEGER, threshold REAL)`（`store.go:104-106`）；scale 存 `settings` JSON，key `SettingEvaluatorScales="evaluator_scales"`（`store.go:491-493`） |
| 运行时生效 | `server/internal/eval/config.go:24-45`、`worker.go:151-153` | `Enabled(name)` 跳过未启用评估器；`Threshold(name)` 决定 pass |
| 采样 | `worker.go:26`、`:33-46`、`cmd/obs/main.go:161` | `Config.SamplePercent` 字段存在、`defaults()` 里校验，**但 `run()` 从不读取**（`grep SamplePercent` 只有 4 处，均在赋值/默认值）；`main.go:161` 硬编码 `SamplePercent: 100`；`EvalConfig`（`config.go:88-104`）里根本没有 `sample_percent` yaml 字段 |
| 时间窗 | `worker.go:21-24`、`:142`、`:160-168` | 全局 `Lookback`（默认 15min）+"最近 3 分钟优先"双队列（`TracesForEvalFresh` + `TracesForEvalOldest`），注释 `worker.go:157-162` 说明"3 分钟以外没轮到的属于抽样丢弃" |
| 目标过滤 | `evaluators.go:32-39` | 只有静态 `Target: "trace"` / `"span"`，**无按 service/app/namespace/kind 的过滤**；worker 只过滤"有 LLM 调用的 trace"（`worker.go:190-193` 通过 `len(tr.Models)==0` 判空） |
| 暂停/回填 | — | 只有 `enabled` 二态，无 PAUSED、无 "只跑历史"（EXISTING）模式 |
| 成本/命中预估 | — | 不存在（LLM judge 有日预算 `MaxPerDay`，`worker.go:300-315`，是预算不是预估） |

### 2.3 结论

1. Langfuse 的 config 是**规则对象**（target + filter + sampling + delay + timeScope + status + template + mapping），我们的 config 是**开关 + 阈值**。差距不在字段数量，而在"哪些数据被评估"这件事完全没有表达能力。
2. **`SamplePercent` 是死配置**（`worker.go:26` 定义、`main.go:161` 传 100、`run()` 不用）—— 这既是差距也是隐患：读代码的人会以为能配采样率。当前实际采样策略是"batch 窗口内取新+取旧"，隐含丢弃（注释自认）。
3. `delay` 概念缺失：Langfuse 默认等 30s（`InnerEvaluatorForm.tsx:483-485`）让 trace 落齐再评；我们是 `Lookback` 窗口内的快照，晚到的 span 不会再触发重评。

### 2.4 追平最小改动

1. **删除或实现 `SamplePercent`（二选一，必须先定）**
   - 实现：在 `worker.go:183-196` 的 `addPick` 里对 `tr.TraceID` 做稳定哈希采样，阈值取 `w.cfg.SamplePercent`。复用 `ingest/pipeline.go:249-250` 的 `hashPercent(traceID) < pct` 模式（同一套哈希，跨模块一致）；`EvalConfig` 加 `SamplePercent int \`yaml:"sample_percent"\``，`main.go:161` 改传 `cfg.Eval.SamplePercent`。
2. **per-evaluator 过滤 + 采样（1 个 JSON 文档 + 1 个过滤函数）**
   - 新 key `SettingEvaluatorRules = "evaluator_rules"`，文档形态：
     ```json
     {"quality": {"services": ["checkout"], "apps": [], "kinds": ["llm"], "sample_percent": 20,
                  "lookback_ms": 900000, "min_duration_ms": 0, "status": "active"}}
     ```
   - `worker.go` 在 `TracesForEvalOldest/Fresh` 之后、`GetTrace` 之前加 `ruleMatch(ev.Name(), tr)`（`TraceSummary` 已有 `Service/App/System/Agent/Models` 字段，`worker.go:262-268` 已在用），不改 store 接口。
   - `handleEvaluatorConfigs`（`eval.go:116-167`）扩一个可选 `rules` 字段，读写同一 JSON；前端 `src/pages/quality.tsx:298` 的「评分类型」列旁加一行设置入口。
3. **加 `status: paused`（1 个字段）**
   - 语义区别：`enabled=false` = 库里不显示该评估器（`config.go:24-32` 的 `Enabled` 表 + `Snapshot` 过滤）；`paused` = 显示但 worker 跳过。`CatalogEntry` 加 `Paused bool`，`worker.go:151-153` 判断改成 `if !Enabled || Paused`。
4. **明确不做**：`timeScope=EXISTING` 回填、`delay` 等待、成本预估。前两者要在 ingest 侧挂队列才能正确，属于 Lane 之外的架构改动。

---

## 3. Score configs

### 3.1 参考侧要点（Langfuse）

| 字段 / 行为 | 文件:行 | 说明 |
|---|---|---|
| 数据类型 | `features/score-configs/components/UpsertScoreConfigDialogContent.tsx:176-178` | `Object.values(ScoreDataTypeEnum).filter(v => v !== "CORRECTION")` → `NUMERIC / CATEGORICAL / BOOLEAN / TEXT`（TEXT 由 `isTextDataType` 分支证明，`:118-121`） |
| dataType 不可变 | `UpsertScoreConfigDialogContent.tsx:107-110`、`:157` | 编辑态对话框文案 "Data type cannot be changed after creation"；`SelectInput disabled={mode === "edit"}` |
| 字段集 | `UpsertScoreConfigDialogContent.tsx:113-360` | `name`（trimEnd on blur）、`dataType`、`minValue`/`maxValue`（仅 numeric，留空 = undefined）、`categories[{label, value:int}]`、`description`（可选 Textarea） |
| 切换类型的字段清理 | `UpsertScoreConfigDialogContent.tsx:150-176` | numeric → 清 categories；TEXT → 清 categories+min+max；BOOLEAN → `replace([{True,1},{False,0}])`；CATEGORICAL → `replace([{label:"",value:0}])` |
| 分类 value 语义 | `UpsertScoreConfigDialogContent.tsx:216-224` | value 只读/disabled，DocPopup："how the category label is mapped to an integer value internally" |
| 分类增删规则 | `UpsertScoreConfigDialogContent.tsx:280-320` | 新增 `{label:"", value: max(existing)+1}`（首个 0）；删除按钮 `disabled={index === 0 \|\| index !== fields.length - 1}`（**只能删最后一行、第一行不可删**）；BOOLEAN 的 label `readOnly` |
| 校验 | `UpsertScoreConfigDialogContent.tsx:83-90` | `zodResolver(createConfigSchema\|updateConfigSchema)` + `validateScoreConfigUpsertFormInput(values)`（后者返回错误字符串）——两个 schema 函数体在 `features/score-configs/lib/`，**未验证**具体规则 |
| 项目级 + 影响面 | `ScoreConfigSettings.tsx:8-20`、`UpsertScoreConfigDialogContent.tsx:104-110` | "Score configs define which scores are available for annotation and API/SDK scoring"，"Changes affect future scoring wherever it is used" |
| 归档/恢复 | `ArchiveScoreConfigDialogController.tsx:59-75`、`:45-56` | `scoreConfigs.update({id, isArchived: !isArchived})`；文案："Historic scores will still be shown and can be deleted. You can restore your config at any point." |
| 归档后的可用性 | `AnnotationScoreRow.tsx:352`、`:395` | `disabled={config.isArchived \|\| locked}` —— 归档配置在标注表单里禁用但仍展示历史值 |
| 内联加分类 | `scores/components/AddScoreCategoryDialog.tsx:50-72` | `scoreConfigs.appendCategory({id, label})` → 成功后 invalidate `scoreConfigs` + `annotationQueues`，回调 `onCategoryAdded(label, value)` 立刻选中新分类 |
| 权限 | `CreateScoreConfigDialogController.tsx:37-42` | scope `scoreConfigs:CUD` |
| 使用标记 | `scores/hooks/useEmptyConfigs.ts`（`emptySelectedConfigIds`） | 被"清空/未使用"标记的 config 单独存储（`ArchiveScoreConfigDialogController.tsx:35`、`:66-68`） |

### 3.2 我方现状（A1 实现）

| 字段 / 行为 | 文件:行 | 说明 |
|---|---|---|
| 数据结构 | `server/internal/api/eval.go:171-176` | `scoreScale{Kind: numeric\|categorical\|boolean, Min *float64, Max *float64, Categories []string}` |
| 校验/规范化 | `eval.go:232-262`（`normalizeScale`） | boolean → 清空 min/max/categories；categorical → 去空、必须非空；numeric → min/max 默认 0/1 且 `max>min`；其他 kind 报错 |
| 持久化 | `eval.go:205-215` + `control/store.go:491-493` | `settings.evaluator_scales` JSON：`{name: scoreScale}`（key 是评估器名，**不是**独立 config id） |
| 默认值 | `eval.go:187-203` | `defaultScales`：`pii_leak/tool_failure/tool_args_invalid/empty_answer/truncated` → boolean；`latency` → numeric 0–1；其余 numeric 0–1 |
| 读取 | `eval.go:216-227`（`evaluatorViews`） | catalog × persisted scale，缺失回退默认 |
| UI | `src/pages/quality.tsx:38-86`（`ScaleEditor`） | 三选 kind 下拉 + numeric 时 min/max 两个输入 + categorical 时**逗号分隔**一个输入框；`dirty` 后点保存才提交，且每次提交带全字段（`quality.tsx:26-35`） |
| 校验前置 | `quality.tsx:52-55` | numeric 需 min<max；categorical 至少一值 |
| 消费方 | `server/internal/api/manual_score.go:194-244` | `manualScoreValue`（`:194-210`）：categorical/boolean 以 label 为准（label 优先于数字）；`categoryScore`（`:216-232`）把第 i 个分类折算成 `1 - i/(n-1)`（首=1、末=0、线性），boolean 无分类时接受 `true/false` |
| 前端折算 | `src/pages/trace.tsx:92-105` | `ordinal()` 与后端同公式；numeric 用 `labelForScore` 生成 label |

### 3.3 结论

| 维度 | Langfuse | 我方 | 结论 |
|---|---|---|---|
| 类型覆盖 | NUMERIC/CATEGORICAL/BOOLEAN/**TEXT** | numeric/categorical/boolean | 缺 TEXT（自由文本评语）；`CORRECTION` 双方都没有 → 不算差距 |
| 分类建模 | `{label: string, value: int}`，value 自动递增、UI 只读 | `[]string`，靠**数组顺序**折算 0–1 | 语义等价但脆弱：重排 categories 等于改历史分数含义；Langfuse 的 value 与 label 解耦，重排无影响 |
| dataType 不可变 | 编辑态禁用 + 文案 | **可随时改**（`quality.tsx:68` 下拉永远可编辑） | 真实风险：numeric→categorical 后历史分数的 label 语义失效 |
| min/max | 可选（null 表示无界），前端做 `min/max` 原生约束 + `validateNumericInput` | 必填 0–1（默认），且**与原始分数轴无关**（所有分都归一到 [0,1]，`eval.go:250-255`） | 我方为"统一通过率轴"做了取舍（`manual_score.go:191-193` 注释），Langfuse 保留原生量表。**不建议追平**，除非要展示原始分 |
| description | 有（Textarea，进 tooltip：`AnnotationQueueDetails.tsx:96-100`） | 无 | 缺 |
| 归档/恢复 | 有，历史分数保留、标注表单禁用 | 无 | 缺。现在"停用某评分类型"只能靠把 kind 改掉 |
| 一 config 一 id | 有（`configId`），score 通过 configId 引用 | 无，key = 评估器名 | 结构性；短期不值得改（评估器名已是天然唯一键） |
| 内联加分类 | 标注表单里直接追加分类（`AddScoreCategoryDialog`） | 无（要去评估页改逗号串） | 缺，摩擦点 |

### 3.4 追平最小改动

1. **dataType 不可变保护（~15 行，最高优先）**
   - `handleEvaluatorConfigs`（`eval.go:139-152`）：若 `scales[name]` 已存在且 `Kind != sc.Kind`，先查该评估器是否已有评分（`store.EvalScores(ctx, name, false, 0, 0, 1, "", "")` 已存在，见 `eval.go:335` 调用点），有则 `writeErr(w, 409, "评分类型不能修改：已有 N 条评分")`。
2. **加 `description` + `archived`**
   - `scoreScale`（`eval.go:171-176`）加 `Description string \`json:"description,omitempty"\`` 与 `Archived bool \`json:"archived,omitempty"\``；`normalizeScale` 不动（两者与 kind 无关）。
   - `manual_score.go:181-188`（`manualEvaluator`）在 `Archived` 时返回 `false` 并在错误里说明"该评分类型已归档"，前端 `trace.tsx:142` 下拉自然不再列。
   - `quality.tsx` `ScaleEditor`（`:38-86`）加一个 archive 勾选 + 描述输入，复用现有 `saveEvaluatorConfig` 全字段提交（已带全字段，无需改协议）。
3. **categories 顺序稳定性（低成本高收益）**
   - 不引入 `{label,value}` 结构（会动 4 处消费方）。改为在 `normalizeScale` categorical 分支里**去重**并保持首次出现顺序，同时在 `quality.tsx:52-55` 保存时提示"顺序即分值高低（首项=1.00，末项=0.00）"。
4. **不做**：TEXT 类型（需 score 存储加 `string_value` 列，跨 sqlite/clickhouse 两后端迁移）、archived 后历史分数清理、`emptySelectedConfigIds` 类"未使用标记"。

---

## 4. Score analytics

### 4.1 参考侧要点（Langfuse）

**主链路 `score-analytics`（双分对比）**

| 能力 | 文件:行 | 字段 / 算法 |
|---|---|---|
| 查询参数 | `features/score-analytics/hooks/useScoreAnalyticsQuery.ts:38-52`、`:44-45` | `{projectId, score1:{name,dataType,source}, score2?, fromTimestamp, toTimestamp, interval, objectType: all\|trace\|session\|observation\|dataset_run, nBins=10}` |
| 模式判定 | `useScoreAnalyticsQuery.ts:200-203`、`:228-236` | `score2 === undefined ? "single" : "two"`；single 时把 score1 同时作为 score2 传给后端（`:230`） |
| 统计量 | `useScoreAnalyticsQuery.ts:55-61` | `ScoreStatistics{total, mean, std, mode:{category,count}, modePercentage}` |
| 对比统计量 | `useScoreAnalyticsQuery.ts:66-81` | `ComparisonStatistics{matchedCount, pearsonCorrelation, spearmanCorrelation, mae, rmse, confusionMatrix[{rowCategory,colCategory,count}]}` |
| 分布 | `useScoreAnalyticsQuery.ts:87-130` | 三套 bin：`individual1`(min1/max1)、`individual2`(min2/max2)、`global`(global_min/global_max)；matched/unmatched 分开；categorical 走 `fillDistributionBins` 补零（`:308-380`），boolean 走 `buildBooleanDistribution` 归一 "true/1"→True（`:262-290`） |
| 时间序列 | `useScoreAnalyticsQuery.ts:132-141` | numeric: `{all, matched}`；categorical: `{score1, score2, score1Matched, score2Matched, all, allMatched}`（all 是合并后带命名空间前缀的分类） |
| 空桶填充 | `useScoreAnalyticsQuery.ts:9-10`（`fillTimeSeriesGaps`/`fillCategoricalTimeSeriesGaps`） | 时间轴缺口补 0，避免折线断开 |
| 采样元数据 | `useScoreAnalyticsQuery.ts:135-155` | `SamplingMetadata{isSampled, samplingMethod:"none"\|"hash"\|"limit", samplingRate, estimatedTotalMatches, actualSampleSize, samplingExpression("cityHash64(...) % 100 < 10"), preflightEstimates{score1Count,score2Count,estimatedMatchedCount}, adaptiveFinal{usedFinal,reason}}` |
| 采样披露 UI | `SamplingDetailsHoverCard.tsx:80-100` | 显示 `(samplingRate*100).toFixed(1)% (hash-based)`；`adaptiveFinal.usedFinal ? "Enabled" : "Skipped for performance"`；脚注 "Hash-based sampling ensures consistent, repeatable results" |
| 大数据提示 | `ScoreAnalyticsDashboard.tsx:35-55` | `estimatedMatchedCount > 100_000` 或估算超 1.5s → `ScoreAnalyticsNoticeBanner variant="loading"/"sampled"`；banner 文案带精确采样率与估算量（`ScoreAnalyticsNoticeBanner.tsx:55-63`） |
| 布局/卡片 | `ScoreAnalyticsDashboard.tsx:56-124` | 2×2：StatisticsCard / TimelineChartCard / DistributionCard(按 dataType 路由 Numeric\|Categorical\|Boolean) / HeatmapCard |
| 头部控件 | `ScoreAnalyticsHeader.tsx:60-110` | score1 必选、score2 可选（清空 score1 时连带清 score2，`:53-60`）；`ObjectTypeFilter`；`TimeRangePicker`（`DASHBOARD_AGGREGATION_OPTIONS`）；beta 标记 |
| 分类型可对比性 | `ScoreAnalyticsHeader.tsx:96-102` | score2 的 `filterByDataType={compatibleScore2DataTypes}` —— 只允许同类型分对比 |

**`scores-chart-view`（表格内的图表视图，另一条链路）**

| 能力 | 文件:行 | 说明 |
|---|---|---|
| View 选择 | `components/DatasetSelect.tsx:20-24` | `numeric` / `boolean` / `categorical` 三个底层视图（`scores-numeric`…） |
| Metric | `components/MetricSelect.tsx:26-32` | 选项由 `getScoreMetricsForDataset(dataset)` 决定 —— "numeric 可 count 或 average；categorical/text 只能 count"（注释 `:19-22`） |
| Aggregation | `components/AggregationSelect.tsx:22-40` | 由 `getScoreMetric(metric, dataset).aggregations` 决定，`AGGREGATION_LABELS` 出标签，`options.length<=1` 时禁用 |
| Breakdown | `components/BreakdownSelect.tsx:33-52` | 维度 = 该 dataset 视图声明的真实维度（`getScoreDimensionsForDataset`）；时间序列时隐藏 `highCardinality` 维度，"the server rejects that combination with a 422" |
| 查询构造 | `fns/scoreChartConfig.ts`（`buildScoresChartQuery`）、`ScoresChartView.tsx:55-70` | 走 `dashboard.executeQuery`（与 dashboard widget 同一读路径）；`mapLegacyUiTableFilterToView` 把表格过滤映射到视图维度，无对应维度则静默丢弃 |
| URL 状态 | `hooks/useScoresChartViewState.ts:35-105` | `scoresView`(table\|chart)、`scoresChartDataset/Metric/Agg/Type/Breakdown`，全部经 `coerceScoreChartConfig` 归一 |
| 加入仪表盘 | `ScoresChartView.tsx:100-110` | `scoreChartConfigToWidgetInput` + `AddToDashboardButton` |

### 4.2 我方现状

| 能力 | 文件:行 | 说明 |
|---|---|---|
| 唯一分析端点 | `server/internal/api/eval.go:61-100`（`handleEvalSeries`） | `GET /api/v1/evaluations/series?group_by=&from=&to=&step_ms=` |
| group_by 白名单 | `server/internal/store/store.go:413-424`（`EvalGroupColumn`） | `evaluator` \| `all` \| `model` \| `prompt_version` \| `app` \| **`namespace`**（六维）；`all` 复用 evaluator 列后在 `MergeEvalGroups` 折叠 |
| 分桶 SQL | `server/internal/store/sqlite/eval.go:529-557` | `SELECT (ts_ms/?)*? AS b, COALESCE(NULLIF(<col>,''),'(unknown)') AS k, COUNT(*), SUM(CASE WHEN score >= COALESCE(NULLIF(threshold,0),0.7) THEN 1 ELSE 0 END), SUM(score) FROM eval_scores WHERE ts_ms >= ? AND ts_ms < ? GROUP BY b,k ORDER BY b` |
| 聚合口径 | 同上 + `store.go:426-469`（`MergeEvalGroups`/`fillEvalAvg`） | 每桶每 group 输出 `{key, count, passed, avg}`；`avg` 在 all 折叠时按 `sum(score)/count` 加权（`EvalGroupRow.Sum` 存在就是为了"不平均平均数"，`store.go:396-405`） |
| step 下限 | `eval.go:79-90` | `step_ms` 最小 60s |
| 缓存 | — | 无缓存，每次查询直打 store |
| 前端趋势图 | `src/pages/quality.tsx:115-134`（`toPassRateSeries`）、`:261-275` | 每个 evaluator 一条**通过率 %** 线（`passed/count*100`）；`count==0` 的桶不落点；只有 1 个点时改柱状（`:270-272`） |
| 回退 | `quality.tsx:261-263`、`:196-207` | 新接口失败则退回 `/evaluations` 内嵌的 `series`（单线 `通过率 %`）；`seriesErr` 只显示，不阻塞页面 |
| KPI | `quality.tsx:229-236` | `stats` 前 4 名：通过率 + 条数 + 均分（`EvalStats`，`eval.go:23`） |
| 评分明细 | `quality.tsx:334-352` | 按 evaluator 的分数表（含 `service/agent/model/prompt_version/trace_id`），行色 `score < threshold` |

### 4.3 结论

| 维度 | Langfuse | 我方 | 结论 |
|---|---|---|---|
| 产品定位 | **两个分数的对比分析**（相关性、一致性、分布、热力图），回答"两个评估器一致吗/哪个更严" | **一个通过率的趋势**，回答"哪个评估器在退化、退在哪个维度" | 目标不同。我方的 6 维归因（含 `prompt_version`）Langfuse 在 `score-analytics` 里**没有**对应物 → 这是我们的相对优势，不要为对齐而删 |
| 分布/直方图 | 三套 bin（individual×2 + global）+ matched/unmatched | 无 | 缺；对"分数是不是都在 0.5 附近堆着"这类问题无从回答 |
| 相关性 | pearson / spearman / MAE / RMSE / 混淆矩阵 | 无 | 缺；人工 vs 自动一致性评估做不了 |
| 分类型展示 | numeric/categorical/boolean 三套分布卡片 | 只有通过率（所有 scale 都归一到 [0,1]） | 我方分类评估器的分类分布被折叠成一个通过率，**信息丢失** |
| 采样披露 | hash 采样率 + 估算量 + adaptive FINAL 决策全披露 | 全量扫描（`EvalSeriesByGroup` 无采样） | **不算差距**：我们没有采样就不需要披露；但 `worker` 端的丢弃（`worker.go:157-162`）会在 UI 上体现为"评分太少"，缺少解释入口 |
| 图表交互 | URL 驱动 dataset/metric/agg/breakdown + 加入仪表盘 | 固定一条折线 + 单点柱状兜底 | 缺；但这是 UI 层，`/evaluations/series` 的 `group_by` 已经能支撑前端做 Breakdown（缺的是 metric/agg 选择） |

### 4.4 追平最小改动

按"补齐信息缺口"而非"复制 Langfuse 的对比分析"来做：

1. **加分类分布（最高价值，~60 行）**
   - `GET /api/v1/evaluations/distribution?evaluator=&bins=10`：一条 SQL 按 `label` 分组（分类/布尔）或按 `(score*?)/?` 分桶（数值）：
     ```sql
     SELECT label, COUNT(*) FROM eval_scores
     WHERE evaluator=? AND ts_ms>=? AND ts_ms<? GROUP BY label ORDER BY COUNT(*) DESC
     ```
   - 复用 `EvalGroupColumn` 的白名单思路（列名不能拼用户输入）。前端在 `quality.tsx:268` 的「通过率趋势」卡旁加一个横向条形图。**只做 label 分组这一种**，不做 matched/unmatched。
2. **加双评估器一致性（可选，~80 行）**
   - `GET /api/v1/evaluations/compare?a=&b=&join_key=trace_id`：按 `(trace_id, span_id)` 内连接两评估器分数，返回 `{matched, pearson, mae, agree_rate}`（`agree_rate` = 两阈值判定一致的占比，比 pearson 更贴合我们的 [0,1] 语义）。
   - 不要做 spearman/混淆矩阵/三套 bin —— `useScoreAnalyticsQuery.ts:87-130` 那套 binning 是为 Langfuse 的原生量表服务的，我们的分数已经在 [0,1]。
3. **前端把 `group_by` 暴露出来（~20 行）**
   - `quality.tsx:201` 现在硬编码 `group_by: 'evaluator'`；加一个下拉（`evaluator/model/prompt_version/app/namespace/all`）复用同一端点 + `toPassRateSeries`，即可获得 Langfuse `BreakdownSelect` 的核心能力。
4. **不做**：采样披露（无采样）、加入仪表盘（我方 dashboard widget 体系不同）。

---

## 5. Scores 录入（人工评分）

### 5.1 参考侧要点（Langfuse）

| 能力 | 文件:行 | 字段 / 机制 |
|---|---|---|
| 表单由 score config 驱动 | `features/scores/components/AnnotationForm.tsx:120-200`（`targets`/`configControl.configs`）、`AnnotationPanelContent.tsx:94-107` | 每个 target（trace / observation / session）带自己的 config 列表，逐 config 一行 |
| 数值输入 | `AnnotationScoreRow.tsx:371-410` | `type="number"` + 原生 `min`/`max` 镜像 config 范围 + `step="any"`（保留小数）；`onInput → actions.validateNumericInput`，`onBlur → actions.saveNumeric` |
| 文本输入 | `AnnotationScoreRow.tsx:344-370` | `Textarea maxLength={TEXT_SCORE_MAX_LENGTH}`，`onBlur → actions.saveText` |
| 分类输入 | `CategoricalScoreInput.tsx:30-38`、`:90-190` | `shouldUseCombobox`：分类数 >3 或（>1 且任一 label 长于 `CHAR_CUTOFF=6`）→ 可搜索 combobox；否则 Tabs + 数字快捷键 `1-9`（`DIGIT_SHORTCUTS`，`:19`，实际渲染于 `:140`） |
| 内联加分类 | `CategoricalScoreInput.tsx:62-70`、`:164-175` | `canAddCategory = hasConfigCudAccess && isCategoricalDataType && !config.isArchived && !disabled`；combobox 的 `callToActionOption` 文案由 `getAddCategoryActionLabel(query, existingLabels)` 生成 |
| 过期分类处理 | `CategoricalScoreInput.tsx:78-86`、`AnnotationScoreRow.tsx:188-191` | `categories[{...,isOutdated}]`；过期项 disabled 并显示 `(value)`；`enrichCategoryOptionsWithStaleScoreValue` 把历史分数里已不在 config 的 label 补进选项 |
| 逐分评论 | `AnnotationScoreRow.tsx:57-135`（`CommentField`） | 每个分数可带 comment，独立"Save Changes / Discard Changes"（**与分数值分离保存**：`onSave(comment)`） |
| 保存时机 | `AnnotationScoreRow.tsx:378-410`；`AnnotationQueueItemPage.tsx:245-270` | 数值/文本在 blur 时保存；完整流程要 flush 焦点输入 + 待保存 comment 后再 complete（`commentFlushRef.current.flushPendingComments()`） |
| 乐观更新 | `hooks/useScoreMutations.ts:19-140` | create：`cacheSetColumn({name,dataType,source:"ANNOTATION"})` + `cacheSet(id, …)`，`onError → cacheRollbackSet`；update：先取 `cacheGet`，有则合并、无则整条写，回滚时"有快照恢复快照，无快照 = DB 已有故 rollbackSet"；delete：`cacheDelete` + `cacheRollbackDelete`。三种都 `showErrorToast(..., classifyTrpcToastError(err,"score.create"))` |
| 已保存不可改 | `AnnotationScoreRow.tsx:196`、`:260` | `const locked = editsDisabled && !isScoreUnsaved(score.id)`；注释 "Saved scores in this project are immutable; new scores stay editable"（`:156-158`） |
| 来源标记 | `useScoreMutations.ts:36`、`:53`；`ScoreRow.tsx:138` | create 时硬写 `source:"ANNOTATION"`；详情行显示 `Source`；列标签 `name (source.toLowerCase())`（`useScoreColumns.ts:53`） |
| 双人/双层标注 | `DualAnnotationContent.tsx:38-60` | 当 `data.companionTrace && target.observationId` 时，**同一表单**里同时准备 observation 目标与 trace 目标（`prepareCombinedAnnotationTargets([observation, trace])`） |
| 键盘 | `scores/hooks/useAnnotationKeyboard.ts`；`AnnotationQueueItemPage.tsx:300-330` | ↑/↓ 行间移动、⌘/Ctrl+Enter 完成、`?` 快捷键帮助；数字键选分类 |
| 权限 | `AnnotationForm.tsx:60-80`（`useScoreEditsDisabled`） | 项目级/环境级编辑禁用 |

### 5.2 我方现状（A13）

| 能力 | 文件:行 | 说明 |
|---|---|---|
| 端点 | `server/internal/api/manual_score.go:27-36`（`handleManualScores`） | `GET /api/v1/scores?trace_id=[&span_id=]`、`POST /api/v1/scores`、`DELETE /api/v1/scores?id=` |
| 提交载荷 | `manual_score.go:39-46` | `{trace_id, span_id, evaluator, score *float64, label, reasoning}` |
| 校验 | `manual_score.go:51-86` | trace_id/evaluator 必填；评估器必须在 catalog 中（`manualEvaluator:181-188`）；`manualScoreValue:194-210` 按 scale 解析（label 优先）；trace 必须存在；span_id 必须属于该 trace |
| 写入 | `manual_score.go:87-96` | `store.EvalScore{RunID:"manual", Source:"human", Threshold: ev.Threshold, Service/App/System/Agent/Model/PromptVersion: traceAttribution(...)}` |
| 归因 | `manual_score.go:251-292`（`traceAttribution`） | 根 span 给 service/app/namespace/agent；被评 span（或最后一个 LLM span）给 model/prompt_version —— 与 worker 同规则（`worker.go:236-256`） |
| 回读 id | `manual_score.go:100-111` | 为拿自增 id 回读 `ScoresForTrace` 并按 `(source,evaluator,ts_ms,span_id)` 匹配；注释说明"不要把回读结果整体覆盖回去" |
| 删除 | `manual_score.go:140-175` | 只允许 `source=human`；ClickHouse 后端返回 501（`ErrEvalScoreNoID`） |
| 前端表单 | `src/pages/trace.tsx:55-185`（`ManualScoreForm`） | 评估器下拉（显示 scale 类型）、numeric 滑块+数字、categorical 下拉、boolean 是/否按钮或下拉、备注输入（`maxLength={500}` 硬编码在 `trace.tsx:171`，但**后端无长度校验**，`manual_score.go:89` 只 `TrimSpace(body.Reasoning)`） |
| 折算 | `trace.tsx:92-105` | `ordinal()`：首项=1、末项=0、线性；boolean 无分类时发 `true/false` |
| 列表/撤销 | `trace.tsx:653-706`（评论 tab）之外的 evals tab；`agentApi.deleteScore`（`src/data/agentApi.ts:406`） | 有按 id 删除能力 |

### 5.3 结论

| 维度 | Langfuse | 我方 | 结论 |
|---|---|---|---|
| 表单形态 | 表单由 config 列表驱动（每 config 一行 + 独立评论 + 分类内联新增） | 一次一条（选评估器 → 打分 → 提交） | 我方形态适合"逐条按需打分"，但**同一 trace 打多个评估器要重复操作**；Langfuse 一次看全 |
| 保存语义 | 一条 score 一个 id，**编辑 = update，已保存不可改**（`AnnotationScoreRow.tsx:196`） | 每次提交 = **新 INSERT**（`manual_score.go:96` 无条件 `SaveEvalScores`） | **真实缺陷**：同一 (trace, span, evaluator) 重复提交会产生多条人工分，污染 `count`/`pass rate`/趋势图。删除只能靠前端拿 id 撤销 |
| 乐观更新 | 三 mutation 全部乐观 + 回滚（`useScoreMutations.ts:19-140`） | 无：提交后 `onSaved()` → `reloadEvals()` 重取（`trace.tsx:117`） | 缺，但影响小（单条、同步等待） |
| 评论/理由 | 与分数分离保存、可清空、可丢弃 | 一个 `reasoning` 字段随分数一起提交，提交后清空 | 语义够用；缺"编辑已有理由" |
| 多值 | `shouldAllowMultipleMatches` → 一条模板产多分 | 单值 | 与 1.3 同源（无模板层）；人工侧暂不需要 |
| 双人标注 | observation + trace 同表单（`DualAnnotationContent.tsx:38-60`） | 无 | 缺；但需要 trace 详情能同时挂两级目标才有意义 |
| 错误 501 处理 | — | `trace.tsx:130`、`:119` 对 501 有专门文案 | 我方更贴合"后端未就绪"的现实，保留 |
| 权限 | `useScoreEditsDisabled` + `scoreConfigs:CUD` | 无（任何人可给任何 span 打分/删分） | 缺；取决于我方是否有用户概念（`userOf(r).User` 有值但只用于 author） |

### 5.4 追平最小改动

1. **create → upsert（消除重复分，最高优先，~25 行）**
   - `store.Store` 加 `EvalScoreByKey(ctx, traceID, spanID, evaluator, source) (*EvalScore, error)`（sqlite 一条 `SELECT ... LIMIT 1`；clickhouse 返回 `ErrEvalScoreNoID` 保持现有语义）。
   - `createManualScore`（`manual_score.go:82` 之后、`:87` 构造 `EvalScore` 之前）先查，命中则 `DeleteEvalScore(old)` + `SaveEvalScores(new)`（复用现有两个方法，避免新写 UPDATE SQL）；响应里带上 `replaced: true`。
   - 前端 `trace.tsx:113-117` 的成功 toast 区分"新增/已更新"。
2. **备注长度校验（1 行）**
   - `manual_score.go:63` 之前（`name == ""` 校验之后）加 `if utf8.RuneCountInString(body.Reasoning) > 500 { writeErr(w, 400, "备注最多 500 字") }`，与 `trace.tsx:171` 的 `maxLength={500}` 对齐（现在前端限制可被绕过）。
3. **同一 trace 批量打分（可选）**
   - 把 `ManualScoreForm`（`trace.tsx:55`）改成遍历 `evs` 渲染多行（每行一个评估器 + 一个提交按钮），复用现有 POST。这是纯前端改动，收益是消灭"换下拉再提交"的重复操作。
4. **不做**：乐观更新（单条同步提交，收益小）、双人标注（依赖 trace/observation 双层标注的产品设计）。

---

## 6. Annotation queues

### 6.1 参考侧要点（Langfuse）

| 能力 | 文件:行 | 字段 / 机制 |
|---|---|---|
| 队列对象 | `features/annotation-queues/components/AnnotationQueueFormDialogContent.tsx:51-56`、`:167-200` | `CreateQueueWithAssignments = {name, description?, scoreConfigIds[], sessionViewId?, newAssignmentUserIds[]}`；创建时 `scoreConfigIds` 至少 1 项（`.min(1,"Add or create at least one score config.")`），编辑时降为 `z.array(z.string())`（`:73-76`） |
| 重名拦截 | `AnnotationQueueFormDialogContent.tsx:76-90` | `queueNames.includes(values.name)` 且非"编辑自身"→ "Queue name already exists." |
| 队列列表行 | `AnnotationQueuesTable.tsx:44-52`、`:140-165` | `RowData{key:{id,name}, description, countCompletedItems, countPendingItems, scoreConfigs:[{id,name,dataType}], createdAt, isAssigned}`；scoreConfigs 单元格用 `getScoreDataTypeIcon(dataType)` 前缀 |
| 队列详情侧栏 | `AnnotationQueueDetails.tsx:20-40`、`:80-120` | `describeScoreField`：NUMERIC → `Numeric · min to max` / `≥ min` / `≤ max` / `Numeric`；CATEGORICAL → `Categorical · N options`；BOOLEAN → `Boolean · True / False`；TEXT → `Text`；归档项打 `Archived` 徽标；>8 个 config 时出现搜索框 |
| 队列内评分字段 | `AnnotationQueueDetails.tsx` + `AnnotationQueueScoreConfigEditor.tsx` + `QueueScoreConfigFields.tsx` | 队列声明"标注者要填哪些 config"，标注页按此渲染表单 |
| 条目状态 | `AnnotationQueueItemsTable.tsx:358-370` | `AnnotationQueueStatus.PENDING \| COMPLETED` → UI `pending/completed`；另有 `completedAt` 列（`:405`） |
| 逐条导航 | `AnnotationQueueItemNav.tsx:1-28` | `DetailPageNav{currentId, listKey:"annotationQueueItems:<queueId>", path:/…/items/<id>?singleItem=true}`；`DetailPageNav` 提供上一条/下一条 |
| 取下一个（加锁） | `AnnotationQueueItemPage.tsx:96-113` | `api.annotationQueues.fetchAndLockNext({queueId, projectId, seenItemIds})` → 返回 `item` 且带 `lockedByUser:{name}`；同一 queue 不会被两个标注者拿到同一条 |
| 进度 | `AnnotationQueueItemPage.tsx:196-205` | `seenItemIds = history.map(i=>i.id)`；`unseenPendingItemCountByQueueId({queueId, seenItemIds})`；`totalItems = seen.length + (exhausted?0:unseen)` |
| 完成 | `AnnotationQueueItemPage.tsx:218-235`、`:262-300` | `complete({itemId})`；完成前先 flush 待保存的评论与焦点输入（`flushPendingComments`），失败抛 `AnnotationScoreSaveError` |
| 键盘 | `AnnotationQueueItemPage.tsx:300-345` | ⌘/Ctrl+Enter = 完成并下一个；`?` = 快捷键表；前进前后有 `isTransitioning` 门禁防连按跳过未看条目 |
| 加入队列 | `AddTracesToAnnotationQueueSelectDialogContent.tsx:20-44`、`:58-72` | 批量 action：目标队列下拉（含"新建队列"入口）、`batchActionState: checking \| inProgress \| ready`；支持 trace/observation 批量加入 |
| 负责人 | `AnnotationQueueFormDialogContent.tsx:186-205`；`hooks/useQueueUserAssignments.ts:8-60` | `newAssignmentUserIds`（创建/编辑时设）；`annotationQueueAssignments.byQueueId` 读、`annotationQueueAssignments.delete` 移除；权限 `annotationQueueAssignments:read/CUD` |
| 权限 | 多处 | `annotationQueues:CUD`（`AnnotationQueueItemPage.tsx:204-207`） |

### 6.2 我方现状

| 能力 | 文件:行 | 说明 |
|---|---|---|
| 数据模型 | `server/internal/control/store.go:527-542`（`AnnotationItem`） | `{id, tenant, queue, trace_id, service, evaluator, score, reason, status: pending\|pass\|fail, assignee, created_ms, decided_ms, decided_by, note}` |
| 表 | `store.go:135-143` | `annotation_items(id PK, tenant, queue, trace_id, service, evaluator, score, reason, status, created_ms, decided_ms, decided_by, note, UNIQUE(queue,trace_id))` |
| 入队 | `store.go:593-618`（`EnqueueAnnotation`） | `ON CONFLICT(queue,trace_id) DO UPDATE SET score, reason, status='pending', created_ms, decided_ms=0, decided_by='', note=''`（`:612-614`）—— **重复入队会把已复核样本重置为 pending** |
| 指派 | `store.go:544-552`（`SettingAnnotationAssignees="annotation_assignees"`） | 表无 assignee 列 → settings JSON `{itemID: user}`；`ListAnnotations` 先取映射再开 rows（`:620-651`，注释说明单连接死锁风险） |
| 列表 + 统计 | `server/internal/api/annotations.go:13-96` | 返回 `{items, queues:[{queue,pending,done,total}], progress:{total,pending,pass,fail}}`；统计基于"全部状态"（`:47-53` 注释解释为什么） |
| 批量入队 | `annotations.go:110-162` | `{trace_ids[], queue, reason}`，上限 500，已存在则 `skipped`（用 `HasAnnotation` 先查，`store.go:569`） |
| 判定 | `annotations.go:164-183` + `store.go:653-663`（`DecideAnnotation`） | 只更新 `status/note/decided_ms/decided_by` |
| 前端 | `src/pages/annotations.tsx` | 队列下拉（`QUEUE_LABEL` 硬编码 3 个队列名，`:9-11`）、状态 seg、三段进度条（`:112-140`）、样本表（链路/队列/服务/分数/原因/状态/**就地指派**/入队时间/通过·判失败）、备注输入（`:178-181`） |

### 6.3 结论

| 维度 | Langfuse | 我方 | 结论 |
|---|---|---|---|
| 队列是不是对象 | 是（name/description/scoreConfigs/sessionView/assignments） | 否：`queue` 就是 items 里的一个字符串，前端硬编码 3 个标签（`annotations.tsx:9-11`） | **结构性缺口**。无法回答"这个队列要标注哪些字段""谁负责" |
| 派生字段 | `countCompletedItems/countPendingItems/isAssigned` 在队列行 | `queues:[{pending,done,total}]` 每次 GET 现算 | 我方够用（`annotations.go:54-81` 已把统计放后端），但**队列无法声明评分字段** |
| 状态语义 | PENDING / COMPLETED（完成 ≠ 通过/不通过，判定写在 score 上） | pending / **pass / fail**（判定直接改 item 状态） | 语义混叠：Langfuse 用 score 表达结论、用 complete 表达"我看过了"；我们用状态同时表达两者，导致"看过但没结论"无法表示 |
| 判定回写评分 | 队列的 scoreConfigs + 标注表单 → 真实 score（source=ANNOTATION） | **不回写**：`DecideAnnotation` 只改 item（`store.go:653-663`），全仓 `SaveEvalScores` 调用点只有 `worker.go:270` 附近、`manual_score.go:96`、`monitors_api.go:329` | **UI 与实现不一致**：`annotations.tsx:114` 写"结论以 human 来源写回评分"、`:186` "判定会写入审计，并以 human 来源回写评分"，但实际没有评分落库。这既是文档债也是功能缺口 |
| 逐条导航 | `fetchAndLockNext` + ItemNav + 键盘 | 只有列表；点行跳链路后要回列表再点下一条 | 缺；这是标注效率的核心（Langfuse 的 `lockedByUser` 保证多人不撞单） |
| 并发保护 | 加锁（`lockedByUser`） | 无；`ON CONFLICT` 还会重置已复核条目 | 缺，且现有 upsert 有**数据丢失风险** |
| 指派 | 队列级负责人（多对多）+ 条目无单独指派人 | 条目级单个 assignee 字符串（无校验、无用户表） | 形态不同；我方更简单，但没有"谁负责这个队列"的概念 |
| 权限 | `annotationQueues:CUD` / `annotationQueueAssignments:*` | 无 | 缺 |

### 6.4 追平最小改动

按"先修不一致，再补对象"排序：

1. **判定时写回 human 评分（修 UI/实现不一致，~30 行）**
   - `handleAnnotationDecide`（`annotations.go:164`）在 `DecideAnnotation` 成功后，若 item 有 `Evaluator` 且 `TraceID` 非空，复用 `createManualScore` 的构造（`manual_score.go:51-96`）：`label = pass ? "pass" : "fail"`、`score = 1/0`、`reasoning = note`、`source = "human"`、`run_id = "annotation:"+item.ID`。`pass` 视作该评估器量表的最高档（categorical 用 `sc.Categories[0]`，数值用 1.0）——通过 `categoryScore` 反查，避免硬编码。
   - 这样 human 评分才真正进趋势图，也才和「人工评分」（第 5 节）共用一条通道。
2. **入队不重置已复核条目（~5 行）**
   - `store.go:612-614` 的 `DO UPDATE` 去掉 `status='pending', decided_ms=0, decided_by='', note=''`，改为 `DO NOTHING`（`handleAnnotationsBatch` 已经用 `HasAnnotation` 过滤，`EnqueueAnnotation` 的 upsert 是第二道保险，不该破坏已有结论）。
3. **队列对象化（最小形态，1 个 JSON 文档 + 2 个端点）**
   - `SettingAnnotationQueues = "annotation_queues"`，文档 `{name: {description, evaluators[], created_ms}}`。`GET /api/v1/annotations/queues` 返回队列定义 + 现算统计（合并 `annotations.go:54-81` 的 byQ）；`POST /api/v1/annotations/queues` 创建/改名。**不建表**，与 `SettingEvaluatorScales` 同模式（`control/store.go:491-493` 已有先例）。
   - 前端 `annotations.tsx:9-11` 的 `QUEUE_LABEL` 改为读该端点。
4. **加"下一条"（~25 行）**
   - `GET /api/v1/annotations?queue=&status=pending&after=<created_ms>&limit=1`：`ListAnnotations`（`store.go:620-651`）已按 `created_ms DESC` 排序，加一个 `AND created_ms < ?` 即可。前端在判定成功后用该端点取下一跳。
5. **不做**：加锁（`lockedByUser`）、队列级 user assignments、session 视图、键盘快捷键体系。这些需要用户体系与真实并发，收益/成本比低于上面 4 项。

---

## 7. Comments

### 7.1 参考侧要点（Langfuse）

| 能力 | 文件:行 | 字段 / 机制 |
|---|---|---|
| 挂载对象 | `CommentComposer.tsx:8`、`:31-40` | `CommentObjectType`（trace/observation/session/prompt…，枚举在 `@langfuse/shared`，**未验证**完整成员）；`{projectId, objectId, objectType, objectStartTime?}` |
| 创建载荷 | `CommentComposer.tsx:108-120` | `{content, projectId, objectId, objectType, objectStartTime?, dataField?, path?, rangeStart?, rangeEnd?}` —— 后 4 项是**内联评论锚点**（选中 JSON 字段里的文本） |
| 校验 | `CommentComposer.tsx:77-80` | `zodResolver(CreateCommentData)`（`@langfuse/shared`，未验证具体规则；前端只额外限制 `content.trim()` 非空，`:255`） |
| @提及编码 | `CommentComposer.tsx:122-130` | 插入 markdown：`` `@[${displayName}](${MENTION_USER_PREFIX}${userId}) ` ``；`MENTION_USER_PREFIX` 在 `comments/lib/mentionParser`（未验证取值） |
| 提及自动补全 | `CommentComposer.tsx:72-76`、`:205-240`；`MentionAutocomplete.tsx` | 依赖 `projectMembers:read`（`hasMembersReadAccess`），`useMentionAutocomplete` 提供 `{users, showDropdown, mentionStartPos, selectedIndex}`；↑/↓/Enter/Tab 选择，Esc 关闭（捕获阶段拦截，`:84-94`） |
| Markdown 渲染 | `CommentCard.tsx:66-70` | `MarkdownView{markdown: content}` |
| 作者/时间 | `CommentCard.tsx:27-37`；`CommentConversation.tsx:166-180` | `authorUserId/authorUserName/authorUserImage`；时间用 `getRelativeTimestampFromNow(createdAt)`；`isOwnComment` 控制左右对齐与 "You" 标签 |
| 内联锚点展示 | `CommentConversation.tsx:182-196` | `comment.dataField && comment.path.length>0` → Badge（`dataField.toUpperCase()`）+ `humanizeJsonPath(path[0])`（`$`→`(root)`，`[0]`→`.0`，`.`→` › `） |
| 删除权限 | `CommentConversation.tsx:196-215` | `hasWriteAccess && currentUserId === comment.authorUserId` 才显示删除；`window.confirm` 后 `comments.delete({commentId, projectId, objectId, objectType})` |
| 反应 | `CommentConversation.tsx:57-70`、`:216-240` | `commentReactions.add/remove({projectId, commentId, emoji})`，成功后 invalidate `listForComment`；`hasWriteAccess` 才可点 |
| 无编辑 | `CommentConversation.tsx` 全文件无 edit 动作；`CommentCard` 只有 `actions`/`footer` 插槽 | 删除 + 重发是唯一修改路径（`comments.update` 是否存在**未验证**） |
| 乐观更新 | `CommentConversation.tsx:53-56`、`:58-70` | **没有**乐观更新：所有 mutation 的 `onSuccess` 都走 `onCommentChange()` 重取或 invalidate |
| 会话内搜索 | `CommentConversation.tsx:124-160` | 前端过滤 `content`，显示 `N of M comments`（`aria-live`） |
| 深链高亮 | `CommentConversation.tsx:39-43`、`:170-178` | URL hash `#comment-<id>` → `highlightedCommentId`，`CommentCard` 用 `ring-primary-accent` 高亮；滚动到该条 |
| 组件族 | `CommentOverlayHost` / `CommentOverlayState` / `InlineCommentBubble` / `CommentableJsonView` / `hooks/useTextSelection` / `hooks/useCommentedPaths` | 完整的"JSON 视图内联评论"体系：选中文本 → 气泡 → 带 `path/rangeStart/rangeEnd` 的评论（`CommentableJsonView.tsx`、`InlineCommentBubble.tsx`） |

### 7.2 我方现状

| 能力 | 文件:行 | 说明 |
|---|---|---|
| 存储 | `server/internal/api/comments.go:18`（`settingComments="obs_comments"`） | 控制面 `settings` 表里的一个 JSON 文档：`{"<entity>:<id>": [{id, body, author, created_ms}]}`（`comments.go:20-27`、`:27` 的 `commentKey`） |
| 记录结构 | `comments.go:20-25` | `comment{ID, Body, Author, CreatedMs}` —— 无 projectId/objectType/updatedMs/mentions/锚点 |
| 实体白名单 | `comments.go:78-81` | `entity ∈ {trace, score}` |
| 长度限制 | `comments.go:75-77` | `> 2000` rune 报错 |
| ID 生成 | `comments.go:85` | `"cm_" + time.Now().Format("20060102150405.000000")` |
| 读 | `comments.go:51-57` | `{comments:[], total}` |
| 写 | `comments.go:58-95` | read-modify-write：`loadComments` → append → `SetJSONSetting` 全量覆盖 |
| 删 | `comments.go:96-126` | 按 `comment_id` 过滤；**无作者/权限校验**（任何人可删任何评论） |
| 编辑 | — | 无（DELETE/POST 之外无 PUT） |
| 聚合列表 | `comments.go:127-141` | `PUT /api/v1/comments` 列出各实体评论数（按 count 降序），给徽标用 |
| 前端 | `src/pages/trace.tsx:203-207`、`:653-706` | trace 详情「评论」tab：单个输入框 + Enter/按钮发表、按时间倒序列表、`pre-wrap` 纯文本渲染（**无 markdown**）、每行一个「删除」按钮（对所有评论可见） |
| 乐观更新 | `trace.tsx:672`、`:682`、`:699` | 成功后就地改 state（append / filter），无失败回滚；失败只 toast |

### 7.3 结论

| 维度 | Langfuse | 我方 | 结论 |
|---|---|---|---|
| 数据模型 | 独立表（id/projectId/objectId/objectType/content/authorUserId/createdAt/updatedAt + 可选锚点） | settings JSON `{entity:id → [{id,body,author,created_ms}]}` | 我方是**已知取舍**（`comments.go:12-17` 注释 + `docs/product/known-issues.md`）。规模小可用，但两个真实风险：① 全量覆盖写导致并发丢评论；② 单文档随评论数线性膨胀 |
| 挂载范围 | 任意对象类型 | trace / score | 缺 observation 级（span）评论 —— 排查时最想评论的恰恰是某段 span |
| 删除权限 | 作者 + 有写权限 | **无任何校验** | **真实缺陷**（`comments.go:96-126`），任何人可删他人评论 |
| 编辑 | 无编辑 UI（是否存在 API 未验证） | 无 | 一致 |
| Markdown / @提及 / reactions | 三者都有 | 都无 | 缺；@提及需要用户体系，reactions 需要新存储模型 |
| 内联锚点评论 | 完整体系（`CommentableJsonView` + `useTextSelection` + `path/range`） | 无 | 缺，且是我方「属性树/JSON 视图」页面（`trace.tsx:581-600` 的 `JsonTree`）最有价值的补强点 |
| 失败处理 | 每处 mutation 都有 `onError` toast + 重取 | 就地改 state，无回滚 | 小差距；单条评论重取成本低，建议改成"成功后重取、失败不动机" |

### 7.4 追平最小改动

1. **删除权限校验（最高优先，~6 行）**
   - `comments.go:96-126` DELETE 分支：定位到目标评论后，`if c.Author != userOf(r).User && !isAdmin(userOf(r)) { writeErr(w, 403, "只能删除自己的评论") }`。前端 `trace.tsx:695-703` 同步按 `author === 当前用户` 决定是否渲染删除按钮。
2. **编辑支持（~25 行）**
   - `comment` 结构（`comments.go:20-25`）加 `UpdatedMs int64 \`json:"updated_ms,omitempty"\``；`PUT /api/v1/comments?entity=&id=&comment_id=` 加 body `{body}`（与现有 PUT 列表功能冲突 → 改为 `PATCH` 或 `PUT /api/v1/comments/{comment_id}`，走 `PathValue`）。
   - 前端 `trace.tsx:689-703` 每行加"编辑"→ 就地 textarea（复用 `cmtDraft` 模式）。
3. **并发写安全（~15 行，防御性）**
   - `loadComments`+`SetJSONSetting`（`comments.go:82-91`、`:102-122`）的 read-modify-write 换成 control store 上的原子 helper：`AppendComment(ctx, key, c)` / `RemoveComment(ctx, key, cid)`，在 store 内用单条 `UPDATE settings SET v=? WHERE k=?` 配合 `SELECT` 包在一个事务里（`control.Store` 已有 `db` 句柄，`store.go:442` 同款）。
4. **span 级评论（~10 行后端 + 前端复用）**
   - 实体白名单 `comments.go:78-81` 加 `"span"`；key 用 `span:<trace_id>:<span_id>`。前端把「评论」tab 从 trace 级复制到 span 详情（`trace.tsx:565` 附近已有 `spanTab` 机制）。
5. **不做**：@提及、reactions、内联锚点评论、markdown 渲染。前两者需要用户体系与实时协作；内联锚点是独立特性（Langfuse 用了 5 个组件 + 2 个 hook）。markdown 渲染可最后做（纯前端，`CommentCard` 用 `MarkdownView` 的等价物）。

---

## 8. 横向对比：改动的收益 / 成本

| 改动 | 涉及文件 | 估计规模 | 收益 | 建议 |
|---|---|---|---|---|
| 人工评分 create→upsert | `manual_score.go`、`store/{store,sqlite/eval}.go` | ~25 行 | 修数据污染（重复人工分进趋势图） | **P0** |
| 标注判定回写 human 评分 | `annotations.go` | ~30 行 | 修 UI/实现不一致 | **P0** |
| 评论删除权限 | `comments.go`、`trace.tsx` | ~10 行 | 修安全缺陷 | **P0** |
| 入队不重置已复核条目 | `control/store.go:612-614` | ~5 行 | 防数据丢失 | **P0** |
| scoreScale 加 `archived`/`description` + kind 不可变 | `eval.go`、`quality.tsx`、`manual_score.go` | ~40 行 | 补 score config 核心语义 | P1 |
| `SamplePercent` 实现（或删除） | `worker.go`、`config.go`、`main.go` | ~20 行 | 消除死配置 + 真采样能力 | P1 |
| 分类分布端点 + 前端条形图 | `eval.go`、`store/sqlite/eval.go`、`quality.tsx` | ~80 行 | 补 score analytics 最大信息缺口 | P1 |
| 单样本试跑 | `eval.go`、`worker.go`、`quality.tsx` | ~50 行 | 提升 prompt 迭代速度 | P1 |
| 队列对象化（JSON 文档） | `control/store.go`、`annotations.go`、`annotations.tsx` | ~60 行 | 补"队列要标什么" | P2 |
| 模板实体 + `{{var}}` + output schema | 新表 + `evaluators.go`、`judge.go`、`worker.go` | ~300 行 | 结构性对齐 Langfuse | P2（大） |
| 双分对比分析（pearson/MAE/热力图） | 新端点 + 新页面 | ~200 行 | 新增能力而非补缺 | P3 |

---

## 9. 未验证 / 需二次确认清单

| 项 | 原因 |
|---|---|
| `templateFormSchema`、`evalConfigFormSchema`、`singleFilterList` 的具体 zod 规则 | `web/src/features/evals/utils/*` 未随参考检出 |
| `createConfigSchema`/`updateConfigSchema`/`validateScoreConfigUpsertFormInput` 的校验细节 | `web/src/features/score-configs/lib/*` 未检出 |
| `ScoreDataTypeEnum` 完整成员、`ScoreSourceType` 成员、`CommentObjectType` 成员、`EvalTargetObject` 成员 | `@langfuse/shared` 未检出（仅能由调用点证明 `ANNOTATION`、"API/SDK 评分"、`TRACE/EVENT/EXPERIMENT`、`NUMERIC/BOOLEAN/CATEGORICAL/TEXT/CORRECTION`） |
| `MENTION_USER_PREFIX` 取值、mention 解析规则 | `features/comments/lib/mentionParser` 未检出 |
| `comments.update` 是否存在（Langfuse 是否有编辑 API） | 组件层无 edit 入口，服务端实现未检出 |
| `EvaluatorStatus.PAUSED` 的写入方（谁把 ACTIVE 变 PAUSED） | 只见读取（`EvaluatorTable.tsx:99`），写入在服务端 |
| `scoreAnalytics.getScoreComparisonAnalytics` 的 SQL 采样实现（`cityHash64` 表达式、adaptive FINAL） | 服务端未检出，仅见 `samplingExpression` 示例字符串 |
| `AnnotationQueueStatus` 是否还有除 PENDING/COMPLETED 外的成员 | 只见两个成员（`AnnotationQueueItemsTable.tsx:365-367`） |
| `EvalTemplate.vars` 是否允许 `{{a.b}}`、`{{a[0]}}` 形式 | `getIsCharOrUnderscore` 过滤表明只允许字符/下划线，但 `extractVariables` 实现未检出 |
| 我方 `EvalScores`（`store.EvalScores`）在 sqlite/clickhouse 上的 `limit=1` 行为 | 未读实现，仅按签名推断可用 |
| `docs/product/known-issues.md` 中关于 comments 存储的既有记载 | 文件存在性由 `comments.go:17` 注释指出，未逐条核对 |
