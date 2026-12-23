# LLM 服务开箱即用（端到端验证）

目标：**只做一件事——把 OTLP 发到 `:14330`**，LLM 相关的每个页面立刻有数据、且数字对。

## 一条命令自检

```bash
./scripts/e2e-llm.sh          # 起干净实例 → 发 OTLP → 43 条断言 → 退出码
KEEP=1 ./scripts/e2e-llm.sh   # 保留实例（:18790）方便用浏览器看
```

断言覆盖：
链路列表 / 详情（span、bottleneck、token、prompt 版本、输入输出预览）/ 分面 / 分组 / 曲线 /
会话（轮次、详情）/ 话题聚类 / 评估（分数、归因、阈值、统计）/ Prompt / 数据集 / 实验 /
SLO / 看板（种子）/ 存储（保留窗口）/ **TTV**。

## TTV（实测）

| 阶段 | 实测 |
|---|---|
| `POST /v1/traces` 返回 | ~10ms（异步入队） |
| 链路可在 `/traces` 查到 | **0.48s**（批间隔 500ms） |
| 概览 / 曲线可读 | 0.01s（rollup 未覆盖时回退明细） |
| 自动评估出分 | **25s**（worker 30s 间隔、batch 50、lookback 6h） |

## 属性映射（决定“发了能不能看到”）

| 语义 | 我们接受的键 |
|---|---|
| 服务 | resource `service.name` |
| 环境 | `deployment.environment.name` / `deployment.environment` |
| Agent | span 或 resource：`gen_ai.agent.name` / `agent.name`；Dify Phoenix 固定 `metadata.app_id`（缺省回退 `resource.openinference.project.name`） |
| 模型 | `gen_ai.request.model` / `gen_ai.response.model` / `llm.model` / `llm.model_name` / `ai.model.id` |
| Token | `gen_ai.usage.input_tokens|output_tokens`、`gen_ai.usage.prompt_tokens|completion_tokens`、`llm.token_count.prompt|completion`、`ai.usage.inputTokens|outputTokens`、**v4** `ai.usage.promptTokens|completionTokens` |
| 结束原因 | `gen_ai.response.finish_reasons`（数组）/ `gen_ai.response.finish_reason` / `llm.finish_reason` / `ai.response.finishReason`；`length` 与 `max_tokens` 都算截断 |
| 工具 | `gen_ai.tool.name` / `tool.name` / `ai.toolCall.name` |
| 会话 / 用户 | `gen_ai.conversation.id` / `session.id` / `conversation.id`；`user.id` / `enduser.id` |
| span 类型 | `openinference.span.kind`、`ai.operationId`、`gen_ai.operation.name`（invoke_agent→agent、execute_tool→tool、chat→llm…），最后按 span 名推断 |
| 输入/输出 | 结构化 `gen_ai.input.messages` / `gen_ai.output.messages`（取 user / assistant 的 content）、`gen_ai.prompt.0.content`、`input.value` / `output.value` |
| 错误 | `status.code=2`、`error.type`、**span event `exception.type/message`**（SDK 常把异常只写事件） |

## 已知边界（有意为之）

- `cache_creation.input_tokens`、`gen_ai.system_instructions`、`gen_ai.evaluation.*` 只保留在 `attrs` 里，不进一级列；
- rollup 是 1 分钟粒度：刚发生的那一分钟可能还没进 `metrics_1m`，读路径会回退明细（短窗口毫秒级）；
- 评估器是规则型（judge 需配置模型），`rules-only` 模式下 `judge` 字段会如实标注。
