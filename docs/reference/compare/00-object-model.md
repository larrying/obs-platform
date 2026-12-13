# 0. 对象模型（源码级，prisma schema 实证）

> Langfuse: `packages/shared/prisma/schema.prisma`（commit e812de0）
> 我们: `server/internal/store/*.go` + `server/internal/control/store.go`

## ScoreConfig（量表定义）

Langfuse（schema.prisma:940-961）：
```
id / projectId / name / dataType / isArchived
minValue Float? / maxValue Float? / categories Json? / description String?
enum ScoreConfigDataType { CATEGORICAL NUMERIC BOOLEAN TEXT }
```
我们（A1 落地）：`control.Store` JSON setting 里 `{kind: numeric|categorical|boolean, min?, max?, categories?[]}`，随 `evaluator-configs` 返回。
**差距**：缺 `TEXT` 类型；缺 `isArchived`（只能停用）；缺 `description`（用评估器自带说明代替）。

## EvalTemplate（评估模板）

Langfuse（schema.prisma:1464-1487）：
```
name / version / prompt String? / type EvalTemplateType(LLM_AS_JUDGE|CODE)
partner String?            // 生态模板（ragas 等）
model / provider / modelParams Json?
vars String[]              // 变量名列表
outputDefinition Json?     // 输出 schema
sourceCode String? / sourceCodeLanguage?   // 代码评估
```
我们：**无此对象**。对应能力是 `server/internal/eval/evaluators.go` 里编译进二进制的 6 个 `ruleFn` + 2 个 `llmJudge`（prompt 硬编码在 210/216 行），`vars` 概念不存在（judge 的输入由代码从 trace 里取）。

## JobConfiguration（评估配置：目标过滤 + 采样）

Langfuse（schema.prisma:1588-1618）：
```
jobType / status(ACTIVE) / blockedAt / blockReason / blockMessage
evalTemplateId / scoreName
filter Json            // 目标过滤（DSL/结构）
targetObject String    // trace | observation | session
variableMapping Json   // 模板变量 ← 对象字段 的映射
sampling Decimal       // 0..1 采样率
delay Int              // 延迟执行毫秒
timeScope String[] = ["NEW"]   // NEW | EXISTING
```
我们：`evaluator-configs` 只有 `{name, enabled, threshold, scale}` —— **无 filter / 无 sampling / 无 variableMapping / 无 delay / 无 timeScope**。

## Prompt

Langfuse（schema.prisma:1213-1240）：
```
prompt Json / name / version Int / type "text"|"chat" / config Json
tags String[] / labels String[] / commitMessage String?
PromptDependency { childName, childLabel, childVersion }   // prompt 引用其他 prompt
PromptProtectedLabels
```
我们（`control.Prompt`）：`{id, name, version, body, model, notes, created_by, created_ms}`。
**差距**：无 `labels`（production/latest）、无 `tags`、无 `config`（模型参数）、无 `commitMessage`、无 `PromptDependency`（组合 prompt）、无受保护 label。

## DatasetItem

Langfuse（schema.prisma:1085-1110）：
```
input Json? / expectedOutput Json? / metadata Json?
sourceTraceId? / sourceObservationId?      // 从链路/span 溯源
status DatasetStatus(ACTIVE|ARCHIVED)
validFrom / validTo / isDeleted            // 版本化（主键含 validFrom）
```
另有 `DatasetRuns { id, name, description, metadata, datasetId }` —— **run 是独立对象**，同一数据集可多次 run 并保留历史。
我们：`dataset_items` JSON 里 `{input/query, expected, name}`，**无 sourceTraceId、无版本化、无 DatasetRuns**（用 experiment 代替 run，但 experiment 绑定 dataset 后不保留 run 序列）。

## AnnotationQueue

Langfuse（schema.prisma:963-990）：
```
name / description / scoreConfigIds String[] / sessionViewId?
AnnotationQueueItem { objectId, objectType, status, lockedAt, lockedByUserId, ... }  // 有锁
AnnotationQueueAssignment { queueId, userId }                                        // 分配表
```
我们：`annotations` JSON（`{id, queue, trace_id, service, evaluator, score, reason, status, assignee, created_ms}`）。
**差距**：无 `scoreConfigIds`（队列不绑定量表）、无**锁定**（lockedAt/lockedBy 防两人同时复核）、无独立 assignment 表（只有单 assignee 字符串）、objectType 只支持 trace。

## Monitor（Langfuse 是**指标监控**，不是评估调度）

Langfuse（schema.prisma:2531-2580）：
```
view MonitorView / filters Json / metric Json          // 查询形状（同 DashboardWidget）
windowMs / cadenceMs
thresholdOperator / alertThreshold / warningThreshold   // 双阈值
severity(UNKNOWN) / severityChangedAt
noData Json / renotify Json
status / schedulerBatchId / nextRunAt / lastClaimedAt / lastCompletedAt
tags String[] / triggerIds String[] / alertedAt
```
我们（A11）：`{id, name, query, every_minutes, evaluators[], enabled, last_run_ms, last_result}` —— **语义不同**：
- Langfuse Monitor = 对某个指标做窗口阈值判断（Datadog 式），命中后交给 Automations；
- 我们的 "monitor" = **定时跑评估**（等价于 Langfuse 的 JobConfiguration + eval worker）。

## Automation

Langfuse（schema.prisma:2435-2470）：
```
Automation { name, triggerId, actionId }
enum ActionType { WEBHOOK SLACK GITHUB_DISPATCH PAGERDUTY }
AutomationExecution { automationId, triggerId, actionId, sourceId, status(COMPLETED|ERROR|PENDING|CANCELLED) }
```
我们：`alert_rules` + 单一 HMAC `webhook` 出口（`server/internal/alert/webhook.go`），有 `webhook_deliveries` 表记录投递。
**差距**：无"触发→动作"组合对象；无多目标（Slack/PagerDuty/GitHub）；无执行记录列表（只有投递记录）。

## Dashboard / DashboardWidget

Langfuse（schema.prisma:2209+ / 2255+）：看板 + 组件（query shape 与 Monitor 同源）。
我们：**已删除**（产品决策，不做自由看板）。
