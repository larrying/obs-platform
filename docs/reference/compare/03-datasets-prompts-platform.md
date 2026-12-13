# 平台治理域源码级对比（datasets / experiments / prompts / playground / models / monitors / automations / 平台治理 13 项）

- 参考：`/tmp/refs/langfuse` @ `e812de0`（下文 `L:` 指该仓库根，`web/src/...`）
- 我方：`/home/admin/obs-platform` @ `5e2a1da`（下文直接给仓库内相对路径）
- 只读对比，未修改任何仓库文件。标 `未验证` 的条目表示未在源码中逐行确认（多为生成代码/缺失目录）。

> 读取方法说明：该 langfuse 检出 3914 个 `web/src/features` 文件里有 2644 个不在工作区（稀疏检出），因此引用一律通过 `git show HEAD:<path>` 读提交内容；行号均为提交内容行号。

---

## 0. 结论速览

| # | 特性 | 状态 | 与我们最大的结构性差距 | 追平估时 |
|---|---|---|---|---|
| 1 | datasets | ✗ 缺（仅"快照 + CSV 导入"壳） | 数据集条目**不可见、不可编辑、不参与评估**：item 只有 `{input,expected}` 两字段，无 GET items 路由，`runExperiment` 只遍历 `Dataset.TraceIDs` | 3–4 人日 |
| 2 | experiments | ◐ 部分（对比有了，运行模型错了） | 无 baseline 概念、无图表、无运行配置校验；"实验"不调用模型、不消费数据集条目，只对历史链路跑规则评估器 | 3 人日 |
| 3 | prompts | ◐ 部分（版本+使用量有了） | 无 `labels` / `config` / `tags` / `commitMessage` / 文件夹 / 真 diff（现为双栏并排）/ 依赖图 | 2.5 人日 |
| 4 | playground | ◐ 部分（单窗口真跑） | 无多窗口并排、无 messages 数组、无保存回 Prompt / 存数据集 / 打分闭环 | 2 人日 |
| 5 | models | ✗ 缺（只有 in/out 两档浮点价目表） | 无 `matchPattern` / `pricingTiers` / `unit` / `tokenizer` / `usageType` / 组织级作用域 | 4 人日 |
| 6 | monitors / automations | ◐ 部分（监控器≠告警，两套东西） | monitor 无阈值/严重度/图表预览/动作绑定；automation 无事件源触发器（prompt 变更→webhook）、无 Slack/PagerDuty/GitHub 动作（现有 webhook + 企微/钉钉）、无连续失败自动停用（执行记录我们有，且带 `attempt`/`payload` 可重投） | 3–5 人日 |
| 7 | 平台治理 13 项 | 见 §7 | RBAC / sharing / media / tags / folders / dashboards / skills / ai-gateway / batch-* 基本为"无" | 合计 20+ 人日 |

---

## 1. datasets

### 1.1 对象模型对照

| 字段 | Langfuse | 我们 | 结论 |
|---|---|---|---|
| Dataset.id / projectId / name | `L:packages/shared/prisma/schema.prisma:1053-1083`（`id, projectId, name, createdAt, updatedAt`） | `server/internal/control/store.go:33-42`（`ID, Name, Query, FromMs, ToMs, Size, TraceIDs[], CreatedMs`） | ◐ 名字对得上，但语义不同：我们是"按查询+时间窗快照出的 trace id 列表"，Langfuse 是"手工/批量灌入的条目容器" |
| Dataset.description / metadata | 同上 `:1057-1058` | 无 | ✗ |
| Dataset.inputSchema / expectedOutputSchema | 同上 `:1070-1071`（JSON Schema） | 无 | ✗ |
| Dataset.remoteExperiment* | 同上 `:1059-1069`（`remoteExperimentUrl/Payload/Enabled/SecretKey/DisplaySecretKey/RequestHeaders`） | 无 | ✗（远程实验触发器） |
| DatasetItem.input / expectedOutput / metadata | 同上 `:1089-1091` | `server/internal/control/store.go:257-263`：只有 `Input string` / `Expected string`（**无 metadata、无 JSON 类型，纯字符串**） | ✗ 字段级缺失 |
| DatasetItem.sourceTraceId / sourceObservationId | 同上 `:1092-1093` + 索引 `:1106-1107` | 无（我们反过来：`Dataset.TraceIDs` 是数据集级，不是条目级） | ✗ "从 trace 加入"无法表达来源 |
| DatasetItem.status | 同上 `:1088`（`ACTIVE｜ARCHIVED`，枚举 `:1114-1117`） | 无 | ✗ |
| DatasetItem 版本列 | 同上 `:1098-1101`（`validFrom / validTo / isDeleted`），主键 `@@id([id, projectId, validFrom])` `:1103` | 无 | ✗ 无版本历史 |
| DatasetRuns（运行历史） | 同上 `:1119-1136`（`id, projectId, name, description, metadata, datasetId`，`@@unique([datasetId, projectId, name])`） | 无 | ✗ |
| 条目存储方式 | Postgres 表 `dataset_items` | `control.Store.DatasetItems` 把整批条目塞进 `settings` 表的一个 JSON 文档：`dataset_items:<datasetId>`（`server/internal/control/store.go:265,268-276`） | ◐ 能存，但没有单条寻址能力（改一条要读改写整个数组） |

### 1.2 UI / 交互对照

| # | Langfuse 文件:行 | 对象字段 / 交互 | 我们 文件:行 | 结论 | 追平最小改动 |
|---|---|---|---|---|---|
| 1 | `L:web/src/features/datasets/components/CreateDatasetDialogContent.tsx:22-40`；`DatasetForm.tsx:93-114` | 新建数据集表单字段：`name`、`description`、`metadata`(JSON 校验)、`inputSchema`、`expectedOutputSchema`（`jsonSchemaStringValidator` 在 `:76-91`，`isValidJSONSchema`）；支持 `folderPrefix`（`:9-11` `CreateDatasetTarget = {type:"root"}｜{type:"folder",prefix}`） | `src/pages/quality.tsx:558-576`（"新建数据集"弹窗：`name` + `query`，按钮文案"按 {win} 采样"）；后端 `server/internal/api/control.go:122-187`（POST body `name/query/from_ms/to_ms/limit/errors_only`） | ◐ 表单可建，但我们**只能按窗口采样建集**，不能手工建空集；无 description/metadata/schema | 后端 `POST /datasets` 增加 `mode:"manual"`（不采样，直接建空集）+ `description`/`metadata` 两列；前端弹窗加"手动创建 / 按窗口采样"二选一 |
| 2 | `L:.../CsvUploadDialog.tsx:36-61` → `UploadDatasetCsv` → `PreviewCsvImport.tsx:153-284` | CSV 导入是**两阶段**：先本地解析预览（`parseCsvClient`/`parseColumns`，见 `hooks/useCsvImport.ts:9-12`），再拖拽列映射，最后分块提交 `api.datasets.createManyDatasetItems`（`hooks/useCsvImport.ts:81`） | `src/pages/quality.tsx:474-503`（一个 textarea + 一个 file input，无预览）；后端 `control.go:213-251`（`{"csv": "<整段文本>"}`）、解析器 `control.go:253-298` | ✗ 差一个数量级：无预览、无列映射、无分块、无行级错误定位 | 最小版：前端 `POST /datasets/{id}/items/preview` 先返回 `columns[]`（`name/samples/inferredType`），勾选 input/expected/metadata 列后再 import；后端 `parseDatasetCSV` 改为接受 `{input_col, expected_col, metadata_col}` |
| 3 | `L:.../lib/csv/types.ts:1-35` | 映射模型：`FieldMappingType.{FREEFORM,SCHEMA}`、`FreeformField{columns:CsvColumnPreview[]}`、`SchemaField{entries:[{key,columns}]}`、`CsvMapping{input, expectedOutput, metadata}`、`ColumnType = string｜number｜boolean｜null｜json｜array｜unknown｜mixed` | 无（等价物只有 `control.go:262-272` 的表头白名单） | ✗ | 同上；`ColumnType` 推断前端可 20 行实现（全为 number→number，`{`/`[` 开头 try parse→json/array，空→null，混合→mixed） |
| 4 | `L:.../components/MappingCard.tsx:1-80`（`useDraggable`/`useDroppable`，`SchemaKeyDropZone`/`FreeformDropZone`） | 拖拽把 CSV 列拖到 input/expectedOutput/metadata（schema 模式下拖到具体 JSON key）；`:250-256` "Force Objects" 开关（单列映射时包成 `{"col":"val"}`，`wrapSingleColumn`） | 无 | ✗ | 不追平拖拽：用三个 `<select>` 选列即可覆盖 90% 场景，成本 0.5 人日 |
| 5 | `L:.../components/PreviewCsvImport.tsx:227-229`（`CsvImportValidationError`）、`useCsvImport.ts:18-21`（`MIN_CHUNK_SIZE=1 / CHUNK_START_SIZE=50 / DELAY_BETWEEN_CHUNKS=100ms / MAX_PAYLOAD_SIZE=500KB`） | 导入进度条（`:271-281`）+ 分块 + 校验错误清单 | `src/pages/quality.tsx:491-501`（只显示 `imported/skipped/errors` 三个数）；后端 `control.go:242-249` 返回同三字段，错误上限 `maxErrs=10`（`control.go:277`） | ◐ 结果回显够用，无进度、无分块（大文件会超时） | 前端按行切块循环调用现有接口即可，无需改后端 |
| 6 | `L:.../components/NewDatasetItemForm.tsx:382-383`（提交时带 `sourceTraceId: props.traceId, sourceObservationId: props.observationId`）；`DatasetItemFields.tsx:14-18`（`DatasetItemFormValues {input, expectedOutput, metadata}`） | 手工新建/编辑条目，可携带来源 trace/observation | 无（没有任何"新建条目"入口） | ✗ | 需先有 `POST /datasets/{id}/items` + `GET /datasets/{id}/items`，见 §1.3 |
| 7 | `L:.../components/EditDatasetItemDialog.tsx:34-46`（`formSchema` 对 input/expectedOutput/metadata 做 `isValidDatasetJson` 校验）；`DatasetItemField.tsx:24-50`（单字段编辑器：CodeMirror + schema 错误 + 媒体附件按钮） | 条目就地编辑，逐字段 JSON 校验 + 媒体附件 | 无 | ✗ | 同上；编辑单独一条需要条目 `id`，见 §1.3 |
| 8 | `L:.../components/NewDatasetItemFromExistingObjectDialogController.tsx:14-45`（`DatasetItemDialogState {traceId, observationId, fromDatasetId, datasetId, input, output, metadata}`）；`DatasetItemsTable.tsx:325-328`（列 `source: {traceId, observationId}`） | "从 trace/observation 加入数据集"：把 trace 的 input/output 预填为 input/expectedOutput，并记住来源可跳回 | 无（只有整窗快照） | ✗ | "从 trace 加入"= `POST /datasets/{id}/items` 带 `source_trace_id`；前端在 `src/pages/trace.tsx` 加一个按钮即可 |
| 9 | `L:.../components/DatasetActionMenu.tsx:35-81` | 数据集行操作：`Edit` / `Duplicate` / `Delete` / `Manage Evaluators`（4 项，权限不足时换锁图标 `LockIcon`） | `src/pages/quality.tsx:369-374`（只有"导入 CSV"一个按钮）；后端 `control.go:189-208` 有 `DELETE /datasets/{id}` 但**前端没接** | ◐ 有接口无入口 | 最小：行操作加"删除"（`DELETE /datasets/{id}` 已存在）；`Duplicate` 后端 10 行（复制 `Dataset` 行 + 复制 items JSON） |
| 10 | `L:.../components/DatasetRunsTable.tsx:1-45`（列：run 名/时间/条目数/指标聚合，`useColumnVisibility`/`useColumnOrder`/行选择批量删）；`DatasetRunItemsByRunTable.tsx`、`DatasetRunItemsByItemTable.tsx`、`DatasetCompareRunsTable.tsx`（多 run 对比）、`lib/calculateBaselineDiff.ts`、`lib/computeScoreDiffs.ts` | 数据集维度看"这个数据集跑过哪些 run"，以及 run 之间/条目之间的逐条 diff | 无；`src/pages/experiment.tsx` 只做实验之间的指标对比（见 §2） | ✗ | 若实验=run（见 §2 建议），则 `GET /datasets/{id}/experiments` 复用 `handleExperiments` 的列表 + 过滤 `dataset_id`，前端在数据集展开行里列出，0.5 人日 |
| 11 | `L:.../components/AnnotationPanel.tsx:15-32`（`useActiveCell()` → `activeCell.{traceId,observationId,scoreAggregates}`）、`:80-90`（`AnnotationForm scoreTarget {type:"trace", traceId, observationId}`） | 数据集表格右栏=标注面板：选中一格链路就开始打分/评论（数据集充当标注队列视图） | 我们的标注队列在另一条线：`server/internal/api/annotations.go:13-60`、`control/store.go:527-670`（`EnqueueAnnotation/ListAnnotations/DecideAnnotation`），页面 `src/pages/annotations.tsx`；数据集表格里没有入口 | ◐ 能力有、位置不对 | 数据集展开行加"加入标注队列"按钮，调现有 `POST /api/v1/annotations`；0.5 人日 |
| 12 | `L:.../components/DatasetVersionHistoryPanel.tsx` + `hooks/useDatasetVersion.tsx` + `DatasetVersionWarningBanner.tsx` | 条目版本历史（依赖 `validFrom/validTo`），历史版本只读 + 顶部提示"你正在看历史版本" | 无 | ✗ | 不建议追平（需改表结构），标注"不做" |
| 13 | `L:.../components/DatasetSchemaInput.tsx`、`DatasetSchemaHoverCard.tsx`、`DatasetSchemaValidationError.tsx`、`hooks/useDatasetItemValidation.ts` | JSON Schema 校验条目：保存时校验，表格里字段级报错 | 无 | ✗ | 建议暂不追平（与 §1.3 的条目改造绑定，可以后置） |
| 14 | 无（Langfuse 数据集不按查询采样） | — | `control.go:122-187`（采样建集：`query.Parse` + `ListTraces` + `SaveDataset{TraceIDs}`）、`src/pages/quality.tsx:356-376` | ✅ 我们多出的能力（Langfuse 需要手动灌条目） | 保留；但要在 UI 上把"采样型数据集"和"条目型数据集"区分开，否则用户在 §2 会困惑为什么 CSV 条目跑不出结果 |

### 1.3 本域最大缺口（datasets）

我们有一条**断链**：

1. `handleDatasetItemsImport`（`control.go:213-251`）把 `(input, expected)` 写进 `DatasetItem`（`control/store.go:260-263`）；
2. 但 `runExperiment`（`control.go:374-480`）只遍历 `d.TraceIDs`（`control.go:424`），**从来不读 `DatasetItems`**；
3. 也没有 `GET /datasets/{id}/items`（路由表 `server/internal/api/api.go:586-591` 只有 `GET/POST /datasets`、`GET/DELETE /datasets/{id}`、`POST /datasets/{id}/items/import`）。

结果：CSV 导入的条目进了库，用户既看不到、也改不了、也评估不了 —— `src/pages/experiment.tsx:182-183` 的空态文案（"CSV 导入的样本……所以条数为 0"）正是这个断链的自白。

**追平最小改动（按顺序）**
1. `GET /api/v1/datasets/{id}/items`（读 `DatasetItems`，带 `?limit=&offset=`）+ 前端数据集展开行表格（input/expected 两列 + 来源）。约 0.5 人日。
2. `POST /api/v1/datasets/{id}/items`（单条新增，带 `source_trace_id`）+ `PATCH /api/v1/datasets/{id}/items/{idx}` / `DELETE`（现有 JSON 数组存储下用下标寻址即可，不必改表）。约 1 人日。
3. 实验支持"条目型"数据集：`runExperiment` 增加分支——若 `d.TraceIDs` 为空且有 `DatasetItems`，则对每个 item 走"渲染 prompt → 调模型 → 拿 output 与 `Expected` 对比（LLM judge）"。这是 §2 的核心，约 1.5 人日。

---

## 2. experiments

### 2.1 运行模型对照

| 维度 | Langfuse | 我们 | 结论 |
|---|---|---|---|
| 一次实验是什么 | 一条 `DatasetRuns`（prisma `:1119-1136`）：`{name, description, metadata, datasetId}` + N 条 run item（每条指向一个 `DatasetItem`，携带实际 output/trace）；由 `api.experiments.createExperiment`（`L:web/src/features/experiments/components/MultiStepExperimentForm.tsx:261`）在服务端编排 | `control.Experiment`（`control/store.go:44-58`）：`{ID, Name, DatasetID, Dataset, PromptName, PromptVer, Model, Evaluators[], Status, Error, Results(json), CreatedMs, FinishedMs}` | ◐ 概念近似；我们**没有 run item**，所以无法"逐条目对比"，只有 `Results.rows[]`（按 trace 一行） |
| 运行方式 | 真跑：按 prompt+model 逐条生成，再跑 evaluators（可远端触发 `remoteExperimentUrl`） | **不调模型**：`runExperiment` 用 `eval.RuleEvaluators(3000)` 对**历史链路**重放规则评估器（`control.go:390-397,424-447`），`Results.note` 明写"不调用模型"（`control.go:470-474`） | ✗ 名不副实：这是"链路回放打分"，不是"prompt 变体 A/B" |
| 变量 | `CreateExperiment` 含 `promptId`（→ 具体版本）、`datasetId`、`runName`、`name`（`MultiStepExperimentForm.tsx:165-184`） | `POST /experiments` body：`name, dataset_id, prompt_name, prompt_version, model, evaluators[]`（`control.go:311-359`；前端 `src/pages/quality.tsx:505-532` 只提交前 5 个，`evaluators` 不传） | ◐ 参数够用，但**只支持单变体**（没有 variant matrix / 多 prompt 并行） |
| 配置校验 | `api.experiments.validateConfig`（`MultiStepExperimentForm.tsx:273-282`）在提交前校验 (prompt,dataset) 组合 | 无（提交即跑，失败了才在 `Status:"failed"` + `Error` 里看到，`control.go:378-382`） | ✗ |
| 分步表单 | 5 步：`PromptModelStep / DatasetStep / EvaluatorsStep / ExperimentDetailsStep / ReviewStep`（`MultiStepExperimentForm.tsx:47-52`） | 单弹窗 4 个字段（`quality.tsx:505-532`） | ◐ 一步式对我们够用 |

### 2.2 baseline / 对比 / 图表

| # | Langfuse 文件:行 | 对象字段 / 交互 | 我们 文件:行 | 结论 | 追平最小改动 |
|---|---|---|---|---|---|
| 1 | `L:web/src/features/experiments/components/ExperimentBaselineControls.tsx:15-16,41-56` | **baseline 选择**：`baselineId` + `baselineName`；候选项**按 `datasetId` 分组**（`NO_DATASET_KEY` 兜底），只有同 dataset 的 run 才能当 baseline | `src/pages/experiment.tsx:126-129`（"对比另一个实验…"下拉，**不做 dataset 过滤**，可以选到不同数据集导致误比） | ◐ 少一层约束 | 纯前端：`others` 加 `dataset_id` 过滤（后端 `GET /experiments` 已返回 `dataset_id`）。0.2 人日 |
| 2 | `L:.../ConnectedExperimentComparisonSelect.tsx:72-108` | 对比选择器：`availableExperimentNames` 里**排除 baseline 自身**（`:76`），并按 baseline 的 dataset 自动推荐"同数据集最新 run"（`:98-108`） | `src/pages/experiment.tsx:173-192`（`<select multiple>` 最多 3 个；后端 `experiments_compare.go:33` `maxCompareExperiments = 4` 含自身） | ◐ 功能等价，体验粗糙（多选 select） | 换成"勾选行 + 固定列"，或至少排除自身并显示 dataset 名 |
| 3 | `L:.../components/ExperimentChartsLayout.tsx:24-60` | 图表布局：`PANEL_IDS = ["charts","table"]` 可拖拽分栏（`ResizablePanelGroup`），槽位上限 `MAX_EXPERIMENT_CHARTS = 4`（`L:web/src/features/experiments/constants/charts.ts:9`），内置 4 个基础槽位：成本（`EXPERIMENT_COST_WIDGET_CONFIG`，`metrics:[{measure:"totalCost",agg:"sum"}]`，`:80-84`）、时延（`:86-90`）、数值分数（`:109-117`）、分类分数（`:119-127`），每槽的 x 轴实体维度是 `experimentName` 或 `datasetRunId`（`:101-107`） | 无图表（`src/pages/experiment.tsx` 全是 `<Table>`） | ✗ | 复用我们已有的 `<Chart>`（`src/ui.tsx`）画 `Results.rows[].scores` 的时间/分布即可；0.5 人日 |
| 4 | `L:.../components/ExperimentOverviewPanel.tsx`、`ExperimentMetricStrip.tsx`、`ExperimentMetricStrip` 消费 `scoreCoverage`、`MetricOption` | 顶部指标条（KPI strip）：覆盖率 / 均分 / 通过率，随选中 run 切换 | `src/pages/experiment.tsx:118-123`（4 个 `Kpi`：数据集 / Prompt / 模型 / 样本） | ◐ 有，但缺"分数覆盖率 / 均分" | 后端 `compareSummaryOf` 已算 `pass_rate/avg_score/items`（`experiments_compare.go:150-181`），把它也用在本页 KPI 上，0.2 人日 |
| 5 | `L:.../lib/calculateBaselineDiff.ts`、`computeScoreDiffs.ts`、`DatasetCompareRunsTable.tsx` | 逐条目 diff：baseline vs 本次，同一 `datasetItemId` 的分数差 + 输出差（`DiffLabel`、`DatasetItemDiffView`） | `src/pages/experiment.tsx:193-208`（逐条结果只显示单次平均分，无 diff） | ✗ | 需要 run item 概念（§2.1），故与 §1.3-3 合并做 |
| 6 | `L:.../components/RemoteExperimentTriggerModal.tsx`、`RemoteExperimentUpsertForm.tsx`、`ExperimentMetadataSection.tsx` | 远端实验（把 dataset + payload 打到用户自己的 URL）+ 实验 metadata 编辑 | 无 | ✗ | 标注"不做"（我们是自建平台） |
| 7 | `L:.../hooks/useExperimentCharts.ts`、`useExperimentResultsState.ts`、`useExperimentItemsScoreCache.ts` | 图表/结果的客户端状态与缓存（`useExperimentItemsScoreCache` 带 `.clienttest`） | 无 | ✗ | 不追平 |

### 2.3 我们的对比接口（值得保留的部分）

`server/internal/api/experiments_compare.go` 是**我们比 Langfuse 干净**的地方，值得保留并作为 baseline 能力的底座：

- `experimentPassThreshold = 0.7`（`:24`）与 `control.go` 的 `res.Score >= 0.7`（`:441`）同口径——注释里已声明这层耦合（`:20-23`）；
- `maxCompareExperiments = 4`（`:33`）；
- `missing[]`：被删除的 id 不渲染成 0（`:74-90`）——比 Langfuse 的静默跳过好；
- `compareSummaryOf`（`:118-181`）从 `Results.rows[].scores` 反算 `pass_rate/avg_score`，再回读 trace 补 `p95_ms/cost_usd/tokens`（`:187-215`）。

缺的只是"baseline"这个语义和一个图表：建议**不引入 Langfuse 的 DatasetRuns 模型**，而是给 `control.Experiment` 加两列 `BaselineID string`、`Variant string`，前端把 `cmpIds` 的第一个当作 baseline 即可。

---

## 3. prompts

### 3.1 字段对照

| 字段 | Langfuse `L:packages/shared/prisma/schema.prisma:1213-1240` | 我们 `server/internal/control/store.go:22-31` | 结论 |
|---|---|---|---|
| `id` | `String @default(cuid())` | `ID string` | ✅ |
| `name` / `version` | `name String` / `version Int` + `@@unique([projectId, name, version])` | `Name string` / `Version string` + SQL `UNIQUE(name, version)`（`control/store.go:88-93`） | ◐ 版本号是**字符串**（任意 `v1`），Langfuse 是自增 `Int` |
| `prompt`（正文） | `Json`（text 类型存 string，chat 类型存 messages 数组） | `Body string` | ✗ 只支持纯文本，不支持 chat messages |
| `type` | `String @default("text")`（text / chat） | 无 | ✗ |
| `config` | `Json @default("{}")`（model 参数：temperature 等） | 无（只有一个 `Model string`） | ✗ |
| `tags` | `String[]` + GIN 索引 | 无 | ✗ |
| `labels` | `String[]`（`production` / `latest` / 自定义） | 无 | ✗ **最重要的缺失**：SDK 取 prompt 靠 label，不靠 version |
| `commitMessage` | `String?` | 无（有 `Notes string`，语义接近但不展示为提交说明） | ◐ |
| `createdBy` / `createdAt` | `createdBy String` / `createdAt` | `CreatedBy string` / `CreatedMs int64` | ✅ |
| `isActive` | `Boolean? @map("is_active")`（**已废弃**，注释 `:1227`：用 `production` label 替代） | 无 | ✅ 我们跳过这个历史包袱是好事 |
| PromptDependency | `:1242-1260`（`parentId, childName, childLabel, childVersion`） | 无 | ✗ prompt 组合/继承 |
| PromptProtectedLabels | `:1262-1272`（`@@unique([projectId, label])`） | 无 | ✗ |

### 3.2 UI / 交互

| # | Langfuse 文件:行 | 对象字段 / 交互 | 我们 文件:行 | 结论 | 追平最小改动 |
|---|---|---|---|---|---|
| 1 | `L:web/src/features/prompts/components/NewPrompt.tsx:48-73` | "Prompt 不可变"心智模型：新建即"新版本"，面包屑 `Prompts › {name} › New version`，顶部文案 "Prompts are immutable in Langfuse" | `src/pages/quality.tsx:534-556`（弹窗：`名称 / 版本 / 模板内容`，手填版本号） | ◐ 同样是"每次新建版本"，但我们让用户**手填版本号**（容易重复/跳号） | 后端 `SavePrompt` 在 `Version == ""` 时取 `max(version)+1`（`control/store.go:162-179` 附近），前端版本框留空即"自动下一个"，0.3 人日 |
| 2 | `L:.../PromptDetail.tsx:276-289` | 每个 label 生成一段 SDK 调用示例（`getPythonCode(name, version, sortedLabels)` / `getJsCode`，`production` 排最前） | 无 | ✗ | 纯前端 30 行：`langfuse.get_prompt("name", label="…")` 模板字符串 |
| 3 | `L:.../PromptDetail.tsx:689-698` | 4 个 tab：`linked-generations`（关联生成）/ `prompt` / `config` / `use-prompt` | `src/pages/quality.tsx:396-449`（单一表格：名称/版本/调用/错误/成本/状态） | ◐ 我们是"列表视角"，Langfuse 是"详情视角" | 加一个 Drawer：点版本行 → 正文 + 调用的 trace 列表（`GET /traces?query=prompt_version:...` 已支持） |
| 4 | `L:.../PromptVersionDiffDialogContent.tsx:20-46`（`createSmartDiff`：text 类型直接比 string，chat 类型把 messages 序列化后逐 message 比） | **真 diff 视图**（`DiffViewer`，左右统一着色） | `src/pages/quality.tsx:405-434`：两个 `<select>` 选 A/B，然后**双栏 `<pre>` 并排** | ✗ 这不是 diff，是并排预览 | 引入 `diff` 库（或 `src/ui.tsx` 里 40 行 LCS），把 `[diffA,diffB]` 区改成行级 +/- 染色。0.5 人日 |
| 5 | `L:.../PromptDetail.tsx:295-300`（`extractVariables`）、`PromptVariableListPreview.tsx` | 变量提取 + 变量清单预览 | `src/pages/playground.tsx:10-17`（`VAR_RE = /\{\{\s*([\w.\-]+)\s*\}\}/g`）——**在 playground 里有，在 prompt 管理页没有** | ◐ | 把 `varsIn` 提到 `src/ui.tsx` 共用，prompt 列表加一列"变量"。0.2 人日 |
| 6 | `L:.../PromptDetail.tsx:413-450` | 面包屑含**文件夹路径**（`?folder=`），标题旁 `TagPromptDetailsPopover`（标签编辑） | 无 | ✗ | 见 §7 folders / tag |
| 7 | `L:.../ProtectedLabelsSettings.tsx`、`DeletePromptVersionDialogController.tsx`、`DuplicatePromptButton.tsx`、`DeleteFolder.tsx`、`DuplicateFolderButton.tsx` | 受保护标签（`production` 不可随意删）、版本删除、prompt 复制、文件夹复制/删除 | 我们只有 `DELETE /prompts/{name}/{version}`（`control.go:106-118`，路由 `api.go:585`），**前端未接** | ◐ 接口有、UI 无，且无保护 | 前端在版本行加删除；后端 `handlePromptDelete` 加一句"`production` 版本禁止删除"（0.3 人日） |
| 8 | `L:.../ImportPromptsButtonDialogController.tsx`、`ExportPromptsDialogController.tsx` | prompt 批量导入/导出（YAML/JSON） | 无 | ✗ | 0.5 人日（`GET /prompts/export` + `POST /prompts/import`，复用现有 `control.Prompt`） |
| 9 | `L:.../PromptTable.tsx`（表格列/文件夹树/批量选择，`未验证`具体列定义） | 列表页：文件夹树 + 标签筛选 + 名称搜索 | `quality.tsx:435-444`（按 name 聚合的扁平表） | ◐ | 保留 |
| 10 | 无（Langfuse 的 prompt 使用量在 `linked-generations` tab 里按生成查） | — | `server/internal/api/control.go:24-104`：按 name 聚合 `Versions/Count/Errors/AvgMs/CostUSD/Unused`，来源 `store.PromptUsage`（`server/internal/store/store.go:362-371,591-592`） | ✅ 我们更强：直接从 span 流量统计"这个 prompt 版本被调用了多少次/多少钱/有没有报错"，Langfuse 需要点进 tab 看 | 保留；建议把 `Unused` 从"未注册"改成"已注册但零调用"两态（现文案 `quality.tsx:442` 把两者混在一起） |

---

## 4. playground

| # | Langfuse 文件:行 | 对象字段 / 交互 | 我们 文件:行 | 结论 | 追平最小改动 |
|---|---|---|---|---|---|
| 1 | `L:web/src/features/playground/page/components/MultiWindowPlayground.tsx:42-52,93-100,144-272` | **多窗口并排**：`windowState.windowIds[]`，每窗口独立 prompt+params+输出，支持"从某窗口复制一个新窗口"（`handleCopyWindow`）、单窗口关闭/复制 | `src/pages/playground.tsx:148-187`（右侧单一输出区，只能跑一次看一次） | ✗ 无双模型对比 | 前端 1 人日：`runs: {key, model, temp, maxTokens, result}[]` 数组 + 网格渲染，每次"运行"append 一格；后端 `/playground/run` 已支持任意 model，无需改 |
| 2 | `L:.../page/types.ts:37-40`（`PlaygroundCache {messages, modelParams}`）、`:31-35`（`PlaygroundSourcePrompt {name, version, initialMessagesFingerprint}`） | 缓存结构：消息数组 + 模型参数 + "来自哪个 prompt"（含 fingerprint，改了正文会提示脱离源 prompt） | `src/pages/playground.tsx:24-29`（`pick/body/vars/model/temp/maxTokens` 平铺 state，不持久化） | ◐ 无持久化、无"已修改"提示 | 加 `localStorage` 快照（10 行）+ 与 `pick` 的 body 比较显示"已脱离源版本" |
| 3 | `L:.../page/components/Messages.tsx`、`MessagePlaceholders.tsx`、`MessagePlaceholderComponent.tsx` | **messages 数组**编辑（namespace/user/assistant 多轮 + placeholder 填充），chat 型 prompt 的核心 | `src/pages/playground.tsx:105-109`（单 textarea）；后端 `playground_api.go:88-90` 明确"模板整体就是 user 消息，不塞 namespace 提示词" | ✗ 结构性差异（我们只能测单轮 user） | 后端加 `messages: [{role, content}]`，`ai.Client.CompleteWithToolsMax` 已接受 `[]ai.Message`；前端加消息列表。1 人日 |
| 4 | `L:.../hooks/useModelParams.ts:305-360`（`getDefaultAdapterParams`：`temperature{0}/maxTemperature{2}/max_tokens{4096}/top_p{1}/maxReasoningTokens{0}/providerOptions{}`，Anthropic `maxTemperature{1}`）；`:252-292`（切 provider 时重算参数上限，`temperature` 取 `min(prev, maxTemperature)`） | 模型参数集：`temperature / max_temperature / max_tokens / top_p / maxReasoningTokens / providerOptions` + 每参数的 `enabled` 开关 + 按 adapter 的默认值与上限 | `src/pages/playground.tsx:131-137`（`模型 / 温度 / 最大 token` 三个输入）；后端 `playground_api.go:19-24`（`playgroundDefaultMaxTokens=512 / playgroundMaxTokensLimit=8192 / playgroundDefaultTemp=0.2`），校验 `temp 0~2`（`:65-68`） | ◐ 只有 2 个参数、无 `top_p`、无 `enabled` 语义（"留空 = 用平台默认"） | 后端 body 加 `top_p *float64`（`ai.Config` 需透传）；前端加一行 `top_p`。0.3 人日 |
| 5 | `L:.../components/ConfigurationDropdowns.tsx`、`StructuredOutputSchemaSection.tsx`、`CreateOrEditLLMSchemaDialog.tsx`、`CreateOrEditLLMToolDialog.tsx` | 结构化输出 schema、工具定义（function calling）、工具 schema 复用 | 无（`playground_api.go` 调 `CompleteWithToolsMax(ctx, msgs, nil, maxTokens)`，第二参恒为 nil） | ✗ | 建议后置：`ai.Tool` 结构已存在（`ai_tools.go` 在用），接一个 `tools` 字段即可，1 人日 |
| 6 | `L:.../components/SaveToPromptButton.tsx:47-142` | "Save as new prompt version"：从 playground 直接落成 prompt 新版本 | 无（只能回 `quality?tab=prompts` 手动新建） | ✗ 闭环缺口 | 复用 `POST /prompts`：前端按钮把 `body`+`model`+`temp` 提交。0.3 人日 |
| 7 | `L:.../components/JumpToPlaygroundMenu.tsx`、`JumpToPlaygroundDropdownMenuController.tsx` | 从 trace/生成详情"带到 playground"（预填输入） | 无 | ✗ | 0.5 人日（trace 详情加"在 Playground 打开"按钮，query 带 body） |
| 8 | 无直接对应（Langfuse 有 dataset 加入路径走 batch-actions / `AddObservationsToDatasetDialog`） | 把 playground 结果存成数据集条目 | 无 | ✗ | 与 §1.3-2 合并：有了 `POST /datasets/{id}/items` 后加"存为数据集条目"，0.3 人日 |
| 9 | 无 | — | `src/pages/playground.tsx:171-179`（`warnings` 渲染）、`playground_api.go:118-135`（`renderPromptVars`：未填变量原样保留 + warning） | ✅ 我们更好：把"模板没渲染对"和"模型答得不好"分开（注释 `:118-119` 明写这条设计） | 保留 |

---

## 5. models

### 5.1 字段对照

| 字段 | Langfuse `L:packages/shared/prisma/schema.prisma:1339-1369`（`model Model`） | 我们 | 结论 |
|---|---|---|---|
| 作用域 | `scope ModelScope`（`LANGFUSE｜ORGANIZATION｜PROJECT`）+ `projectId?` + `organizationId?`，有 check 约束保证"恰好一个 owner 列" | 无作用域：`cost.Table.prices map[string][2]float64`（`server/internal/cost/cost.go:9-13`） | ✗ |
| 模型名 | `modelName` | map 的 key | ✅ |
| 匹配规则 | `matchPattern`（正则，项目 > 组织 > Langfuse 默认，见 `L:web/src/features/models/components/ModelsSettings.tsx:11-17` 的优先级文案） | `Table.Price` 的**最长前缀匹配** + `default` 兜底（`cost/cost.go:22-48`） | ◐ 前缀匹配能覆盖 90% 场景，但无法表达排除/精确/复杂模式 |
| 价格 | `inputPrice / outputPrice / totalPrice`（legacy 三列）+ `Price[]`（见下） | `[2]float64{inputPerMillion, outputPerMillion}`（`cost/cost.go:9`、`cost.tsx:121-133`） | ◐ 只有"每百万 token 双向"一种计价 |
| `unit` | `String?`：`TOKENS｜CHARACTERS｜MILLISECONDS｜SECONDS｜REQUESTS｜IMAGES`（`:1360` 注释）；UI `L:web/src/features/models/components/PriceUnitSelector.tsx:20-48` + `hooks/usePriceUnitMultiplier.ts` | 无（隐含 TOKENS 且是"每百万"） | ✗ |
| `tokenizerId` / `tokenizerConfig` | `String?`（`openai｜claude`，见 `L:web/src/features/models/validation.ts:18`）/ `Json?` | 无 | ✗ |
| `startDate` | `DateTime?` + `@@unique([projectId, modelName, startDate, unit])`（`:1366`） | 无版本化价格（改一次全历史口径都变） | ✗ **这是准确性隐患**：调价后历史成本会重算 |
| usageType 维度 | `Price { usageType String, price Decimal }`（`:1378-1394`，`@@unique([modelId, usageType, pricingTierId])`）——`input/output/cache_read/cache_creation/…` 任意 key（`validation.ts:16` `UsageTypeSchema = z.string()`，注释说明"收窄会让 public API 写入的行不可读"） | 无（写死 index 0/1） | ✗ |
| 定价阶梯 | `PricingTier { name, isDefault, priority, conditions Json }`（`:1396-1414`）+ `Price.pricingTierId` | 无 | ✗ |
| 阶梯条件 | `L:packages/shared/src/features/model-pricing/validation.ts:60-81`：`PricingTierUsageConditionSchema {usageDetailPattern(正则), operator: gt｜gte｜lt｜lte｜eq｜neq, value, caseSensitive}`；`PricingTierAttributeConditionSchema {source: model_parameters｜metadata, key, operator:"in", values[]}` | 无 | ✗ |
| 正则安全 | 同文件 `:13-39` `validateRegexPattern`：长度 ≤200、语法检查、`safe-regex2` 防灾难性回溯 | 无（我们根本没有正则） | ✗（值得抄的一点） |
| UI 表单/校验 | `L:web/src/features/models/validation.ts:65-107`：`GetModelResultSchema`（`id/scope/projectId/modelName/matchPattern/tokenizerConfig/tokenizerId/pricingTiers[]`）、`UpsertModelFieldsSchema`（`modelId, modelName, matchPattern, tokenizerId(None→null), tokenizerConfig, pricingTiers`）、`TestModelMatchInputSchema`（`:112-118`，`modelName/usageDetails/modelParameters/metadata` 用来"试算这条规则命中哪个阶梯"） | `server/internal/api/prices_api.go:15-41`（`GET/POST /prices`，body `{"prices": {model: [in, out]}}`）+ `normalizePrices`（`:45-58`：非空、非负） | ✗ 差一个量级 |

### 5.2 UI / 组织级

| # | Langfuse 文件:行 | 交互 | 我们 文件:行 | 结论 | 追平最小改动 |
|---|---|---|---|---|---|
| 1 | `L:.../models/components/ModelsSettings.tsx:6-27` | 项目级模型定义列表 + 顶部"匹配优先级"说明（project → organization → Langfuse default） | `src/pages/cost.tsx:117-151`（"价目表"卡片，可编辑 in/out 两个数，`priceEdit` 开关） | ◐ 位置在成本页而非设置页；无优先级概念 | 把价目表移到 `settings` 或保留但改标题为"模型定价" |
| 2 | `L:.../components/OrganizationModelsSettings.tsx:4-23` | 组织级模型定义（对组织内所有项目生效，项目级仍优先） | 无组织概念 | ✗ | 不做（我们是单租户平台） |
| 3 | `L:.../components/EditModelButton.tsx:9-33`、`CloneModelButton.tsx:10-31`、`UpsertModelFormDialog/*` | 编辑 / 克隆（把 Langfuse 默认模型复制成本项目定义） | 我们只能直接改价目表数字（`cost.tsx:138-147`） | ◐ 改价已有；无"克隆内置默认" | 内置默认价目表已在 `cost.New(prices)`，加一个"恢复默认"按钮即可（0.2 人日） |
| 4 | `L:.../components/PricingSection/components/{TierAccordionItem,TierPriceEditor,TierConditionsEditor,TierPrefillButtons}.tsx` | 阶梯编辑器：accordion 分组、每阶梯可加条件行、预填常用条件 | 无 | ✗ | 见下"最小可行阶梯" |
| 5 | `L:.../components/PricePreview.tsx`、`hooks/usePriceUnitMultiplier.ts` | 价格预览（输入 token 数 → 算出钱）+ 单价单位倍数 | `server/internal/cost/cost.go:50-57`（`Compute(model, in, out)`） | ◐ 后端有计算，前端无预览 | 成本页加一行"试算：输入 1000 tok = $x"，0.2 人日 |
| 6 | `L:.../components/DeleteModelButton.tsx`、`ProvidedModelNameCell.tsx`、`hooks/useModelDefinitionApi.ts:30-40`（`api.models.upsert` / `api.organizationModels.upsert`） | 删除 / "这个名字由 X 提供"单元格 / upsert 语义 | 无删除（`POST /prices` 是整体替换 `cost.Table.SetAll`，`cost/table.go:10-21`，删掉某 key 即不再计费） | ◐ 整体替换已能表达删除 | 保留 |

### 5.3 追平取舍

Langfuse 的模型/定价体系（scope × matchPattern × usageType × pricingTier × condition）是一个**完整的价格引擎**；我们的是"两数表"。全量追平 ≈4 人日且需要新表。**建议的最小可行路线**：

1. 把 `map[string][2]float64` 升级为 `map[string]ModelPrice`，其中 `ModelPrice{Match string; Unit string; Prices map[string]float64}`（`usageType → 每 unit 单价`），`Table.Price` 保持"最长 Match 前缀"语义不变 —— 向后兼容现有 JSON（数值数组按 `["input","output"]` 解析）。1 人日。
2. `usageType` 至少支持 `input / output / cache_read / cache_creation`（与我们已有的 `Span.InputTokens/OutputTokens` 对齐，需要 store 侧先有 cache token 字段 `未验证`）。
3. `pricingTiers` 与 `matchPattern` 正则**不做**，在文档里标注差异。

---

## 6. monitors / automations

### 6.1 monitor 对象对照

| 字段 | Langfuse `L:packages/shared/src/features/monitors/types.ts:253-296`（`MonitorSchema`） | 我们 `server/internal/api/monitors_api.go:45-54`（`type monitor`） | 结论 |
|---|---|---|---|
| `id / name / tags` | `id, name(max 200), tags(string[] max 20, each ≤60)` | `ID, Name` | ◐ 无 tags |
| `projectId` | ✅ | 无（单租户） | — |
| 查询配置 | `view: MonitorViewSchema` = `viewsV2`（`:140-143`，取值 `observations｜scores-numeric｜scores-categorical｜scores-boolean｜billable-units`，**不含 traces**，见 `L:packages/shared/src/features/query/types.ts:126-146`）、`filters: MonitorFiltersSchema`（`singleFilterList`，`:38`）、`metric: MetricSchema`（**对象** `{measure, aggregation}`，见 `MonitorForm.tsx:102` `{measure:"count", aggregation:"count"}`） | `Query string`（我们自己的 query DSL，`monitorRequest` → `s.filter(...)`，`monitors_api.go:468-480`） | ◐ 用 DSL 字符串代替结构化 view+filters+metric，表达力够但无法区分 traces/observations/scores |
| 窗口 | `window: MonitorWindowSchema` = `5m｜10m｜15m｜30m｜1h｜2h｜4h｜1d｜2d｜1w`（`:69-81`，`windowToMs` `:84-107`） | `EveryMinutes int`（5~1440，校验在 `monitors_api.go:91-101`） | ◐ 语义不同：Langfuse 是"评估窗口"，我们是"cron 间隔" |
| 阈值 | `thresholdOperator: MonitorThresholdOperator` = `GT｜GTE｜LT｜LTE｜EQ｜NEQ`（prisma 枚举 `:2498-2505`）、`alertThreshold: number`（必填，`:269`）、`warningThreshold: number?`（`:270`），带 `validateThresholdOrder`（`:191-207`，`isValidThresholdOrder.ts`） | 无（我们的 monitor 不是阈值告警，是"批量跑评估器"） | ✗ |
| 严重度 | `severity: MonitorSeverity` = `PAUSED｜UNKNOWN｜NO_DATA｜OK｜WARNING｜ALERT`（prisma 枚举 `:2515-2522`，`:285` 默认 `UNKNOWN`）+ `severityChangedAt`、`alertedAt` | 无 | ✗ |
| 状态机 | `status: ACTIVE｜PAUSED`（`:290`，`MonitorWriteStatusSchema` `:50-54`）+ 调度器状态 `nextRunAt / lastPublishedAt / lastClaimedAt / lastCompletedAt`（`:291-294`） | `Enabled bool` + `LastRunMs` + `LastResult{Matched,N,Scored,Errors}`（`monitors_api.go:38-43,52-53`） | ◐ 我们只有"开关 + 上次结果" |
| 无数据策略 | `noData: MonitorNoDataSchema`（5 种：`SUBSTITUTE_ZERO｜SUBSTITUTE_OK｜LAST_SEVERITY｜SHOW_NO_DATA｜NOTIFY_NO_DATA{intervalMinutes}`，`:163-188`） | 无 | ✗ |
| 重复通知 | `renotify: OFF｜EVERY{intervalMinutes 1..10080}`（`:150-161`） | 无 | ✗ |
| 动作绑定 | `triggerIds: string[]`（`:282`，"至少一个"由 `validateAtLeastOneTrigger` `:209-221` 强制） | 无（monitor 只写评分，不通知） | ✗ |
| 告警载荷 | `MonitorAlertSchema`（`:303-324`）：`monitorId, projectId, permalink, dataPermalink, message{title,body}, severity, timestamp, fromTimestamp, toTimestamp, view, filters, window, monitorName, metric, metricValue, thresholdOperator, alertThreshold, warningThreshold, alertedAt` | 我们告警走另一条线：`server/internal/alert/webhook.go:31-49` `WebhookPayload`（`schema_version, event(firing｜updated｜resolved｜nodata｜test), event_id, fingerprint, tenant, occurred_at, rule{...}, group, status, value, unit, started_at, resolved_at, duration_s, labels, links, text`） | ◐ 各有胜场：我们的 `fingerprint/event_id` 幂等键和 `schema_version` 比 Langfuse 更适合对接内部平台；Langfuse 的 `permalink + dataPermalink`（跳到"触发窗口的数据表"）比我们的 `links` 更实用 |
| 评估抖动补偿 | `monitorEvaluationOffsetMs = 30 * 1000`（`:18`，把查询窗口后移 30s 以避开 events 表写入延迟） | 无（直接查最新 rollup） | ✗ 值得抄 |
| 调度 | `packages/shared/src/features/monitors/scheduler/scheduler.ts`、`processor/processor.ts`、`applyStateMachine.ts`、`computeSeverity.ts`、`isBreaching.ts`（均有 `.test.ts`） | 无内置调度：外部 cron `POST /monitors/{id}/run`（`monitors_api.go:22-25` 注释明示），单次上限 `monitorPoolLimit=200 / monitorRunLimit=50 / monitorEvalTimeout=60s`（`:31-35`） | ◐ 我们的"无状态 + 外部 cron"是合理取舍（重启不丢调度），但没有 `for`（持续时间）语义 |

### 6.2 monitor UI

| # | Langfuse 文件:行 | 交互 | 我们 文件:行 | 结论 | 追平最小改动 |
|---|---|---|---|---|---|
| 1 | `L:.../monitors/components/MonitorForm.tsx:92-111`（`createDefaults`：`view:"observations", filters:[], metric:{measure:"count",aggregation:"count"}, window:"5m", thresholdOperator:GT, warningThreshold:null, noData:{mode:SUBSTITUTE_ZERO}, renotify:{mode:"OFF"}, tags:[], triggerIds, status:ACTIVE`）、`:114-130`（`monitorToDefaults`） | 新建/编辑 monitor 表单 + 表单↔对象映射 | `src/pages/monitors.tsx:21`（`emptyForm = {name, query, every_minutes:"15", evaluators:[], enabled:true}`）、`:99-115`（`save`）、`:21-22` 类型派生 | ◐ 字段少但表单可用；无"编辑"（只能开关/删除/新建） | 加"编辑"（复用 `POST /monitors` 的幂等更新语义，带 `id`），0.3 人日 |
| 2 | `L:.../monitors/components/MonitorChartPreview.tsx:32-60` | **表单内实时图表预览**：`getMonitorPreviewRange(window, now)` 取 20 个完整桶，画时间序列 + 阈值带（alert/warning） | 无 | ✗ 体验关键项：用户写完 query 不知道会选中多少数据 | 加"预览"按钮 → 调 `GET /traces?query=...&from=...` 拿 count/时序，用 `<Chart>` 画。0.5 人日 |
| 3 | `L:.../monitors/components/MonitorAutomationsPanel.tsx:32-55` | monitor 上勾选要触发的 automation（`api.automations.getAutomations {eventSource: TriggerEventSource.Monitor}`） | 无 | ✗ | 见 6.4 |
| 4 | `L:.../monitors/components/MonitorsTable.tsx`、`MonitorRowActions`、`MonitorSeverityBadge.tsx`、`MonitorMetricDefinition.tsx`、`MonitorPagePermissions.tsx` | 列表（严重度徽标 / 上次评估值 / 行操作按权限禁用） | `src/pages/monitors.tsx:117-228`（表格：名称/查询/间隔/评估器/上次结果/操作） | ◐ 没有严重度（我们没有这个概念），行操作有 | 保留 |
| 5 | `L:.../monitors/components/MonitorsOnboarding.tsx`（+ `.clienttest.tsx`） | 空态引导 | `src/pages/monitors.tsx` 空态（`Empty`） | ✅ 等价 | 保留 |

### 6.3 automations 对象对照

| 字段 | Langfuse `L:packages/shared/src/domain/automations.ts` | 我们 | 结论 |
|---|---|---|---|
| `AutomationDomain` | `:54-59`：`{id, name, trigger: TriggerDomain, action: ActionDomain}` | `server/internal/store/alerts.go:4-20` `AlertRule{ID, Tenant, Name, Metric, Comparator, Threshold, WindowS, ForS, Severity, Scope, Channels[], GroupBy, NoData, Enabled, LastFiredMs}` + `:42-51` `Channel{ID, Name, Type, Config, Enabled, CreatedMs, LastSentMs, LastError}` | ◐ 两套模型：Langfuse = "事件源触发器 + 动作"；我们 = "阈值规则 + 通道列表" |
| 触发源 | `TriggerEventSource = prompt｜skill｜monitor｜project-notification`（`:9-17`）、`EventActionSchema = created｜updated｜deleted`（`:19`） | 无（我们的触发只有 metric 阈值，`alert.Engine`） | ✗ **这是最大的架构差异**：他们有"对象变更事件"（prompt 更新就发 webhook），我们没有 |
| 项目通知事件 | `ProjectNotificationEventTypeSchema = blob-export-failed｜posthog-export-failed｜evaluator-blocked`（`:36-40`） | 无 | ✗ |
| 动作类型 | `ActionTypeSchema = WEBHOOK｜SLACK｜GITHUB_DISPATCH｜PAGERDUTY`（`:69-74`） | `Channel.Type ∈ webhook｜wecom｜dingtalk｜email`（`notifier.go:92-120`，`email` 直接返回 `not implemented`，`notifier.go:117-118`） | ◐ 我们有 IM（企业微信/钉钉），他们有 Slack/PagerDuty/GitHub；**互补** |
| webhook 动作配置 | `:86-96` `WebhookActionConfigSchema {type, url, headers(legacy), requestHeaders: Record<string,{secret:boolean, value:string}>, displayHeaders, apiVersion: {prompt｜skill｜monitor｜project-notification: "v1"}, secretKey, displaySecretKey, lastFailingExecutionId}` | `alert.WebhookConfig {Enabled, URL, Secret, Tenant, BaseURL}`（`webhook.go:22-28`）+ 通道级 `Config map[string]string{url, secret, to,...}`（`alerts.go:46`） | ◐ 他们有"每个 header 是否密文 + 显示时打码"（`secret/display*` 双字段模式，全仓通用），我们只有一个 `secret` 做 HMAC 签名 | 值得抄：`Config` 支持 `headers`，密文写入、列表只回 `display_*` |
| 签名 | 由 `WebhookSecretDialog.tsx` 管理 `secretKey` | `X-Obs-Signature`（`src/pages/alerts.tsx:347` 文案；实现 `webhook.go` HMAC-SHA256） | ✅ 等价 |
| 执行记录 | `L:.../automations/components/AutomationExecutionsTable.tsx:19-36`：`status: COMPLETED｜ERROR｜PENDING｜CANCELLED`，列 `sourceId/input/output/error/createdAt/startedAt/duration` | `store.WebhookDelivery{ID, AlertID, Fingerprint, Event, Attempt, Code, Error, TsMs, Payload}`（`server/internal/store/store.go:665-675`）+ `GET /alert-deliveries` + `POST /alert-deliveries/{id}/resend`（`api.go:533-534`，`webhook.go:73-80`） | ✅ 我们等价甚至更细（有 `attempt` 与 `payload`，可手工人重投） |
| 连续失败自动停用 | `L:.../automations/components/AutomationFailureBanner.tsx:8-23`："This automation was automatically disabled due to at least N consecutive webhook failures"（`failureCount`） | 无自动停用；只有 `Channel.LastError`（`alerts.go:50`）+ `MarkChannelResult`（`notifier.go:56`） | ✗ 值得补：连续 N 次失败 → `Enabled=false` + 顶部 banner |
| 删除/详情 | `DeleteAutomationDialogController.tsx`、`AutomationDetails.tsx`、`AutomationButton.tsx`、`AutomationsPage.tsx`、`AutomationSidebar.tsx` | `src/pages/alerts.tsx`（规则 CRUD + 通道 CRUD + 投递日志 tab） | ◐ |

### 6.4 本域追平最小改动

我们的问题是**两套东西没打通**：`monitors`（跑评估器，不通知）与 `alerts`（阈值告警，不跑评估器）。真正需要的最小闭环：

1. `monitor` 加 `Channels []string` 与 `MinPassRate float64`：`runMonitor` 结束时若 `pass_rate < MinPassRate` 则复用 `alert.Notifier.Send` 发一次事件（`notifier.go:32-59`）。这样"监控器"才真的能告警。约 0.5 人日。
2. `monitor` 表单加"预览"（见 6.2-2），0.5 人日。
3. monitor 加 `Severity`（`info｜warning｜critical`，复用 `alert.Store` 已有的三档）+ 列表徽标。0.3 人日。
4. 通道补 `Slack`（incoming webhook 格式，20 行）与 `PagerDuty Events v2`（15 行），补齐 `notifier.go:92-120` 的 switch。0.5 人日。
5. 通道连续失败自动停用 + UI banner（复用 `LastError`，需加 `FailStreak int`）。0.3 人日。

`triggerIds`/事件源（prompt 变更触发 webhook）**建议不做**：这是 Langfuse 多产品线联动的需求，我们是单产品。

---

## 7. 平台治理（每项一行结论）

| 特性 | Langfuse 文件:行 | 关键对象/交互 | 我们 文件:行 | 结论 |
|---|---|---|---|---|
| `public-api`（API Key） | `L:packages/shared/prisma/schema.prisma:259-299`（`ApiKey{note, publicKey, hashedSecretKey, fastHashedSecretKey, displaySecretKey, lastUsedAt, expiresAt, scope: PROJECT｜ORGANIZATION, isInAppAgentKey, createdByUserId, userId}`）；`L:web/src/features/public-api/components/ApiKeyCreateDialogContent.tsx:35-47`（`ApiKeyCreateValues {name, role?, expiresAt}`，`:40` `apiKeyRoleOrder = ["ADMIN","VIEWER","MEMBER"]`，scope 由 `:102` `apiKeyRolesForScope(scope)` 决定可选角色） | 创建/列表/吊销 + 每 key 绑定角色与过期时间；密文只显示一次（`ApiKeyDetailContent`） | `server/internal/api/platform.go:227-232`（`handleKeyInfo` 只回 `{mode, note}`，note 写"rotate via POST /api/v1/ingest/keys（enterprise build）"——**该路由不存在**）；`server/internal/api/api.go:325-334`（`validKey` 只比对 `cfg.Auth.BootstrapAdminToken` 的 SHA-256） | ✗ 缺：无 key CRUD、无 scope、无角色、无过期、无 lastUsed。**追平最小改动**：建 `api_keys` 表（`control` 库即可）+ `GET/POST/DELETE /api/v1/keys`，`auth` 中间件把 `validKey` 换成查表（带 `lastUsedAt` 异步更新）。1.5 人日 |
| `rbac`（角色矩阵） | `L:packages/shared/src/features/rbac/projectAccessRights.ts:3-70+`（`projectScopes` 字符串矩阵：`alerts:CUD｜alerts:read｜datasets:CUD｜models:CUD｜media:create｜objects:tag｜…`）、`systemRoleAccessRights.ts`、`effectiveAccess.ts`、`web/src/features/rbac/authorize.ts:27-43`（`authorize(ctx, tenant, action, resource)`，多个 policy 取交集）、`RolePermissionList.tsx`/`RolePermissionPopup.tsx`（UI 展示"这个角色能做什么"） | 角色 × 资源 × 动作 三元组授权，前端有可视化的"权限清单"弹层 | `server/internal/config/config.go:189-195`（`auth.mode / bootstrap_admin_token / role_mapping: LDAP group DN → role`）；`server/internal/api/api.go:203-217`（`roleOf/userOf`）；`:788-791`（**唯一的**角色分支：`p.Role == "dev"` 时只设 `f.Team`，不拦写操作）；`src/pages/access.tsx:41,75-78`（只展示"鉴权模式/可写角色"两个 Kpi） | ✗ 我们的"RBAC"实际是 LDAP 组→角色名映射，**没有任何写操作鉴权**（任何登录用户可 DELETE prompt/dataset）。**追平最小改动**：在 `server/internal/api` 加 `requireRole(r, "admin")` 并在写路由（`control.go` 所有 POST/DELETE、`monitors_api.go` POST/DELETE、`prices_api.go` POST、`alerts.go` 写）逐一调用，返回 403；前端按 `role` 隐藏按钮。1 人日 |
| `sharing`（公开链接） | `L:web/src/features/sharing/components/PublicShareDialogController.tsx:19-60`（`kind: "trace"｜"session"`，二次确认 + "改为邀请同事"替代路径）；数据侧 `schema.prisma:932` `public Boolean @default(false)`；组织开关 `:138-140` `publicSharingDisabled` | trace/session 置 `public=true` 后生成免登录链接；分享前弹窗确认，并提供"邀请同事（Viewer）"替代 | 无（无 `public` 字段、无分享路由、无 `public_sharing_disabled` 开关；`src/pages/trace.tsx` 无分享按钮） | ✗ 缺。**追平最小改动**：`GET /api/v1/share/trace/{id}?token=`（HMAC 签名 token，复用 `s.signSession` 的 HMAC 手法，`auth.go:36-68`）+ 只读 HTML/JSON 视图；不做"公开即免登录"的整页 SPA。1 人日 |
| `media`（附件） | `L:packages/shared/src/domain/media.ts:1-54`（`MediaContentType` 54 种 MIME：图片/音频/视频/PDF/Office/zip/parquet…）+ `:56+` `MediaFileExtension`；存储 `L:packages/shared/prisma/schema.prisma:2067-2086`（`Media{sha256Hash, uploadedAt, uploadHttpStatus, uploadHttpError, bucketPath, bucketName, contentType, contentLength}`，`@@unique([projectId, sha256Hash])` 内容寻址）+ 关联表 `TraceMedia :2095-2107`、`ObservationMedia :2109-2121`、`DatasetItemMedia :2123+`，关联原因枚举 `MediaAssociationOrigin = UNKNOWN｜CLIENT_UPLOAD｜INGESTION_MEDIA_EXTRACTION｜INGESTION_FIELD_OVERFLOW`（`:2088-2093`）；`web/src/features/media/server/mediaService.ts`、`getMediaStorageClient.ts`、`constants/mediaDownloadUnavailableMessage.ts`、`hooks/useMediaPeek.ts`、`fns/getSignedUrlState.ts`；`web/src/features/datasets/hooks/useDatasetItemMediaUpload.ts`、`DatasetItemMediaAttachments.tsx` | 附件上传到 blob storage、条目字段里插引用标记、预览/下载走签名 URL、dataset item 的 input/output 可含媒体；ingest 时自动抽取 media（`INGESTION_MEDIA_EXTRACTION`） | 无（`grep -ri "multipart\|attachment\|upload"` 只有 `analytics.go:189` 的 CSV 下载头；ingest 不解析 `data:` URL） | ✗ 缺。**建议不做**（需要对象存储依赖）；折中：ingest 时把 `data:` URL 落成本地 `data/media/<sha256>` 并在 span 详情里内联渲染图片，0.5 人日只覆盖"看得到图" |
| `batch-actions`（批量操作） | 表 `L:packages/shared/prisma/schema.prisma:2036-2060`（`BatchAction{userId, actionType, tableName, status, finishedAt, query Json, config Json?, totalCount, processedCount, failedCount, log}`，含可恢复的"最后完成的游标"列）；`L:web/src/features/batch-actions/components/BatchActionsSettingsPage.tsx:6-29`（"异步后台批量操作"）；`BatchActionsTable/BatchActionsTable.tsx`；子流程 `AddObservationsToDatasetDialog/*`（`DatasetMappingEditor` / `MappingStep` / `StatusStep` / `submitDatasetBatch.ts` / `prepareDatasetMapping.ts`）、`RunEvaluationDialog/*`（`EvaluatorSelectionStep` / `EvaluatorMappingStep` / `EstimatedCostRow`） | 表格多选 → 提交异步任务 → "Batch Actions" 页看进度；支持"批量加入数据集"和"批量跑评估"（含成本预估） | `server/internal/api/api.go` 无批量路由；`src/pages/traces.tsx`、`llmtraces.tsx` 无多选；最接近的是 `POST /api/v1/annotations/batch`（`api.go:619`，`annotations.go`）与 `src/pages/annotations.tsx` | ✗ 缺。**追平最小改动**：不建任务表，直接同步批量——`POST /datasets/{id}/items/batch {trace_ids[]}`（复用 `AddDatasetItems`）+ 前端表格多选，0.5 人日覆盖最高频场景（"把这 20 条链路存成数据集"） |
| `batch-exports`（异步导出） | 表 `L:packages/shared/prisma/schema.prisma:2012-2034`（`BatchExport{userId, finishedAt, expiresAt, name, status, query Json, format, url?, log?}`）；`L:web/src/features/batch-exports/components/BatchExportsSettingsPage.tsx:6-29`（"导出异步处理，过期前可下载，邮件通知"）；`server/batchExport.ts`、`batchExportFileKey.ts`、`getBatchExportStorageClient.ts` | 后台导出到对象存储 + 过期清理 + 邮件通知 | `GET /api/v1/export/traces.csv`（`api.go:542` → `analytics.go:182-195`，同步流式 CSV，带 `Content-Disposition`） | ◐ 有同步导出，无任务化/无过期/无通知。**追平最小改动**：不加任务表；给导出加 `format=jsonl&limit=` 与"按窗口分段"（前端翻页拉），0.3 人日 |
| `tag`（标签） | `L:web/src/features/tag/components/TagManager.tsx:17-60`（`itemName: "prompt"｜"trace"｜"alert"`、`tags/allTags/mutateTags`、`allowTagRemoval`、`triggerButton`）；`TagInput.tsx`、`TagList.tsx`、`TagCommandItem.tsx`、`TagPromptPopover.tsx`、`hooks/useTagManager.tsx`；存储：`Prompt.tags String[]`（`schema.prisma:1229`）、`Monitor.tags`（monitors types `:281`） | 通用标签组件（cmdk 自动补全 + 可建新标签），prompt/trace/alert/monitor 共用 | 无（`store.Filter`（`server/internal/store/store.go:24-90`）无 `Tags` 字段；`control.Prompt` 无 tags） | ✗ 缺，且是**跨域基础件**。**追平最小改动**：`Prompt`/`Monitor` 各加 `Tags []string`（JSON 列）+ 一个 `TagInput` 组件（`src/ui.tsx`，输入即建标签）+ query DSL 支持 `tag:xxx`。1 人日 |
| `groups`（用户组） | `L:web/src/features/groups/components/GroupsSettings.tsx`、`ProjectGroupsSettings.tsx`、`CreateGroupDialog.tsx`、`GroupRoleDialog.tsx`、`GroupMemberList.tsx`、`groupRoles.ts`、`hooks/useCreateGroup.ts` | 组织级用户组 + 项目级角色授予（组成员 → 角色） | 无（只有 LDAP `role_mapping`，`config.go:194-195`） | ✗ 缺。**建议不做**（我们的组来自 LDAP，`ldapBind` 已从 `memberOf` 解析角色，`auth.go:121-131`） |
| `folders`（文件夹） | `L:web/src/features/folders/utils.ts:6-21`（`createBreadcrumbItems(path)` 按 `/` 切段、`buildFullPath(cur, name)`）；`FolderBreadcrumb.tsx`、`hooks/useFolderPagination.ts`；`CreateDatasetDialogContent.tsx:9-11`（`folderPrefix`）、`PromptDetail.tsx:425-434`（面包屑带 `?folder=`） | 文件夹是**名字前缀**（`a/b/c`），不建表；面包屑可点 | 无 | ✗ 缺，但实现极轻（靠前缀，无表）。**追平最小改动**：`Prompt`/`Dataset` 的 `Name` 允许含 `/`，列表页按前缀折叠成树 + 面包屑。0.5 人日 |
| `dashboard` | `L:packages/shared/prisma/schema.prisma:2209-2231`（`Dashboard{createdBy, updatedBy, projectId?, name, description, definition Json, filters Json}`，`:2229` `homeDashboardProjects Project[] @relation("ProjectHomeDashboard")` 决定项目首页）；`web/src/features/dashboard/DashboardDetailPage.tsx`、`DashboardsPage.tsx`、`NewDashboardPage.tsx`、`components/DashboardTable/*`、`components/CloneDashboardDialog.tsx`、`EditDialogDashboardContent.tsx`、`HomeDashboardSelect.tsx` | 自定义 dashboard：`definition` JSON 存栅格布局，`filters` 全局过滤，可 clone、可设为项目首页 | `server/internal/control/store.go:107-110`（**建了 `dashboards` 表**：`id, tenant, name, description, widgets, created_ms, updated_ms`）但 `:428-432` 注释写"Widget data is resolved on the client from the same /series and /analytics endpoints"，**全仓无任何 dashboard 的 handler/路由/页面**（`api.go` 路由表无 `dashboards`；`src/pages` 无 dashboard 页） | ✗ **死代码**：表建了、注释写了、功能没做。**追平最小改动**：要么删表（诚实），要么补 `GET/POST/DELETE /api/v1/dashboards` + `src/pages/dashboard.tsx`（widgets 已被 `/series`、`/analytics` 支撑）。1.5 人日 |
| `widgets` | `L:packages/shared/prisma/schema.prisma:2255-2281`（`DashboardWidget{name, description, view, dimensions Json, metrics Json, filters Json, chartType, chartConfig Json, definition Json?, revision Int}`）+ `:2243-2253` `DashboardWidgetChartType = LINE_TIME_SERIES｜AREA_TIME_SERIES｜BAR_TIME_SERIES｜HORIZONTAL_BAR｜VERTICAL_BAR｜PIE｜NUMBER｜HISTOGRAM｜PIVOT_TABLE`；`web/src/features/widgets/WidgetsPage.tsx`、`NewWidgetPage.tsx`、`EditWidgetPage.tsx`、`chart-library/*`（`useLineChartTimeSeries`、`useAreaChartTimeSeries`、`useHistogramChart`、`usePieChart`、`usePivotTable`、`prepareDenseSeries`、`seriesColors`、`useLargeDatasetGuard`、`downloadChartDataCsv`） | 可复用图表组件库 + widget 定义（view/dimensions/metrics/filters/chartType/chartConfig） | `src/ui.tsx` 的 `<Chart>`（仅折线）+ `src/pages/metrics-explorer.tsx`、`src/pages/overview.tsx` 内联图表；无 widget 定义模型 | ◐ 图表能画，无"widget 作为一等对象"。**追平最小改动**：把 `Chart` 扩出 `bar/pie/number` 三型（`src/ui.tsx`，0.5 人日），widget 定义复用 `${dashboard}.widgets` JSON（见上一行） |
| `chart-view` | `L:web/src/features/chart-view/ChartViewPanel.tsx`、`ChartCanvas.tsx`、`ConfigControls.tsx`、`ViewModeToggle.tsx`、`AddToDashboardButton.tsx`、`lib/buildChartQuery.ts`、`lib/chartConfigToWidget.ts`、`lib/chartFilterCompatibility.ts`、`vocab.ts`、`types.ts` | 探索页右侧"图表视图"：同一份过滤条件切换 Table ↔ Chart，一键"加到 Dashboard"（`chartConfigToWidget` 做格式转换） | `src/pages/metrics-explorer.tsx`（有自己的图/表切换），但**没有可复用的 chart-view 面板**，也不能"加到 Dashboard"（无 dashboard） | ◐ 形态相近，无复用层。**追平最小改动**：`AddToDashboardButton` 依赖 dashboard 落地，后置 |
| `skills` | `L:packages/shared/prisma/schema.prisma:1274-1298`（`Skill{createdBy, name, description, frontmatter Json, version Int, tags[], labels[], commitMessage}`）+ `:1300-1320` `SkillFile{skillId, …}`；`web/src/features/skills/*`（`SkillEditor`、`SkillFileDiff`、`ImportSkillsDialog`、`InstallSkillDialog`、`CliSkillImportInstructions`、`SkillAnalytics`、`actions/{createSkillVersion,importSkillFiles,saveSkillLabels,saveSkillTags}`） | 带文件的"技能包"（SKILL.md + 附件），版本化、可 diff、可从 CLI 导入、可安装 | 无 | ✗ 缺，且概念跨度大。**建议不做**（与我们的"评估器/规则"体系不同源） |
| `ai-gateway` | `L:packages/shared/prisma/schema.prisma:429-437`（`GatewayApiKeyAssociation{apiKeyId, metadata, allowedModels: 模型模式数组，`*` 通配 / `-` 排除，null=全允许}`）+ `:285-287`（`gatewaySpendLimits`、`gatewayGuardrailAssignments`、`gatewayModelAccessPolicyAssignments`）+ `:439-444`（`GatewaySpendLimitScope = API_KEY｜USER｜GROUP`）；`web/src/features/ai-gateway/components/*`（`AllowedModelsPreview`、`ConnectionSelect`、`ConnectionTestStatus`、`CreateGatewayApiKeyDialogController`、`GatewayAnalyticsPage`、`GatewayUnpricedUsageAlert`） | 把 Langfuse 当作 **OpenAI 兼容网关**：多 provider 连接池、按 key 限模型/限花费/加护栏，并出网关侧分析（含"未定价用量"告警） | `server/internal/api/ai.go`（`s.ai` / `s.aiDeep` 两个 `ai.Client`，`api.go:104-124` 从 `cfg.AI` 构造）、`server/internal/api/ai_config.go`（`GET/POST /api/v1/ai/config`，单连接 `base_url/model/api_key`）、`src/pages/aisettings.tsx` | ✗ 缺（没有多连接、没有对外网关端点、没有 key 级限流/限模型）。我们的 `/v1/traces` 是**被**上报端，不是**代理**端。**建议不做** |
| `in-app-agent` | `L:web/src/features/in-app-agent/*`（`ControlledInAppAgentWindow`、`InAppAgentExecution`、`InAppAgentQuestionnaireCard`、`InAppAgentPendingToolApproval`（prisma `:243`）、`InAppAgentRun`/`InAppAgentEvent`/`InAppAgentConversation`（prisma `:240-243`）、`isInAppAgentKey`（prisma `:270`）） | 应用内 AI 助手：会话/事件/run 持久化、工具调用**需人工批准**、问卷式澄清 | `src/components/Copilot.tsx`（SSE 流式 + `getCopilotFacts` 上下文感知 + 离线分析兜底）、`src/components/AskAI.tsx`（局部"问这条"）、`server/internal/api/ai_agent.go`（`aiStep` 时间线 + `sseWriter`，`ai_agent.go:18-45`）、`ai_tools.go`（只读工具集 + JSON-Schema `required` 必须是数组的坑，`ai_tools.go:36-45`）、`ai_chat.go`、investigations 持久化（`store.SaveAIInvestigation`，`store.go:594-596`） | ✅ 形态对齐（会话 + 工具时间线 + 上下文注入）。**我们缺**：工具调用的人工批准闸门（Langfuse 的 `InAppAgentPendingToolApproval`）、问卷式澄清卡。我们更好：**离线兜底**（无模型时走规则分析，`Copilot.tsx:1` 注释）与只读工具集（无越权风险） |

---

## 8. 追平优先级（按 ROI 排序）

| 优先级 | 事项 | 域 | 估时 | 理由 |
|---|---|---|---|---|
| P0 | `GET/POST/PATCH/DELETE /datasets/{id}/items` + 数据集展开条目表 | datasets | 1.5 人日 | 修断链：CSV 导入的数据现在"进得去出不来"，是可用性 bug |
| P0 | 实验支持条目型数据集（渲染 prompt → 调模型 → 比对 expected） | experiments | 1.5 人日 | 让"实验"名副其实；也是 §1.3 断链的另一端 |
| P1 | 写操作鉴权 `requireRole` | rbac | 1 人日 | 现在任何登录用户可删除任何 prompt/dataset/monitor |
| P1 | prompt `labels` + 自动版本号 + 真 diff | prompts | 1.5 人日 | SDK 取 prompt 靠 label；双栏并排不是 diff |
| P1 | monitor 接通知通道 + 表单图表预览 | monitors | 1 人日 | 监控器不通知=半个功能；写 query 无预览=盲配 |
| P2 | playground 多窗口并排 + 保存回 prompt | playground | 1.3 人日 | 迭代闭环的最后一段 |
| P2 | 价格表升级到 `usageType` 维度 + cache token 计价 | models | 1 人日 | 成本准确性（现在 cache 命中按全额 input 计费） |
| P2 | dashboard 落地（或删表） | dashboard | 1.5 人日 | 现状是"表建了、路由没有"的死代码 |
| P3 | 标签 + 文件夹（前缀式） | tag/folders | 1.5 人日 | 跨域基础件，先做 `TagInput` 组件 |
| P3 | 通道补 Slack / PagerDuty + 连续失败自动停用 | automations | 0.8 人日 | 补齐 `notifier.go` 的 switch |
| — | media / skills / ai-gateway / sharing / groups | — | — | 建议明确标注"不做"并在文档里写理由 |

---

## 9. 未验证清单

| 项 | 原因 |
|---|---|
| `L:web/src/features/prompts/components/PromptTable.tsx` 的完整列定义 | 仅抽查，未逐行 |
| 我方 `Span` 是否已有 cache token 字段（用于 `cache_read` 计价） | 未查 `server/internal/model` / `store` 的 span 列 |
| `L:web/src/features/dashboard/README.md` 中关于 `definition` JSON 结构的约定 | 未打开 |