## 用 OTel / Phoenix / Dify Phoenix / Langfuse v4 接入

平台吃标准 OTLP，并按四种来源格式解析。业务上只保留两维：

- **服务 `service`**：业务应用身份；
- **智能体 `agent`**：执行主体。

不再有独立的 `app` / `app_id` / `app_mode` / `agent_type` 维度。下表以 `server/internal/ingest/otlp.go` 的实际映射为准。

| 属性 | OTel GenAI | Phoenix 原生 | Dify Phoenix | Langfuse v4 | → 平台字段 |
|---|---|---|---|---|---|
| 服务（resource） | `service.name` | `service.name`；缺失时可兜底 `openinference.project.name` | **`resource.instance_id`** | `service.name` | `service` |
| 应用 / 应用模式 | 不单独解析 | 不单独解析 | `metadata.app_name` / `app_mode` 只保留原始值，不进入维度 | 不单独解析 | 无 |
| 智能体 | `gen_ai.agent.name` · `agent.name`（span 或 resource） | `agent.name` · `gen_ai.agent.name`（Span） | **`metadata.app_id`**（Span；缺省回退 `resource.openinference.project.name`） | `agent.name` · `gen_ai.agent.name` · `lc_agent_name`（含 `attributes.*` 形式） | `agent` |
| 智能体 ID | `gen_ai.agent.id` · `agent.id` | `agent.id` · `gen_ai.agent.id` | **`metadata.app_id`**（缺省回退 `resource.openinference.project.name`） | `gen_ai.agent.id` · `agent.id`（可选） | `agent_id` |
| 命名空间（resource） | `service.namespace` · `obs.namespace` · `sys` | `service.namespace` | `service.namespace` · `obs.namespace` | `service.namespace` | `namespace` |
| 环境（resource） | `deployment.environment.name` · `deployment.environment` | 同左 | 同左 | `langfuse.environment` | `env` |
| span 类型 | `gen_ai.operation.name`（chat→llm / execute_tool→tool / invoke_agent→agent / retrieve→retriever）；`obs.span_kind` 可显式覆盖 | `openinference.span.kind`（LLM/TOOL/AGENT/CHAIN/RETRIEVER/EMBEDDING；RERANKER→retriever） | 同 Phoenix | `langfuse.observation.type`（generation→llm、tool、agent、chain；span/event→chain，evaluator/guardrail→chain） | `kind` |
| 模型 | `gen_ai.request.model` · `gen_ai.response.model` | `llm.model_name`（`embedding.model_name`） | 同 Phoenix | `langfuse.observation.model.name` | `model` |
| 供应商 | `gen_ai.provider.name`（旧 `gen_ai.system`） | `llm.provider` | 同 Phoenix | — | `gen_ai_system` |
| 输入 token | `gen_ai.usage.input_tokens`（旧 `gen_ai.usage.prompt_tokens`） | `llm.token_count.prompt` | 同 Phoenix | `langfuse.observation.usage_details` → input | `input_tokens` |
| 输出 token | `gen_ai.usage.output_tokens`（旧 `gen_ai.usage.completion_tokens`） | `llm.token_count.completion` | 同 Phoenix | `usage_details` → output | `output_tokens` |
| 总 token | — | `llm.token_count.total`（仅出入都为 0 时整体计入输入） | 同 Phoenix | `usage_details` → total（同上口径） | `input_tokens` |
| 缓存读 | `gen_ai.usage.cache_read.input_tokens`（旧 `gen_ai.usage.cached_tokens` · `cache_read.input_tokens`） | — | — | — | `cache_hit` |
| 缓存写 | `gen_ai.usage.cache_creation.input_tokens`（旧 `gen_ai.usage.cache_creation_input_tokens` · `cache_creation.input_tokens`；并入输入 token） | — | — | — | `input_tokens` + `cache_hit` |
| 结束原因 | `gen_ai.response.finish_reasons`（也认单数 `finish_reason`） | `llm.finish_reason` | 同 Phoenix | — | `finish_reason` |
| 工具名 | `gen_ai.tool.name` | `tool.name` | 同 Phoenix | — | `tool_name` |
| 输入预览 | `gen_ai.input.messages` · `gen_ai.prompt.0.content` · 旧 `gen_ai.prompt` | `input.value` · `llm.input` · `retrieval.documents` 首篇 | 同 Phoenix | `langfuse.observation.input` | `input_preview` |
| 输出预览 | `gen_ai.output.messages` · `gen_ai.completion.0.content` · 旧 `gen_ai.completion` | `output.value` · `llm.output` | 同 Phoenix | `langfuse.observation.output` | `output_preview` |
| 会话 | `gen_ai.conversation.id`（旧 `session.id` · `conversation.id`） | `session.id` | `metadata.conversation_id` | `session.id`（兼容 `langfuse.session.id`） | `session_id` |
| 用户 | `gen_ai.user.id`（旧 `user.id` · `enduser.id`） | `user.id` | `metadata.from_end_user_id` | `user.id`（兼容 `langfuse.user.id`） | `user_id` |
| 失败标记 | OTLP `status.code=2` · `error.type` · `exception` 事件 | OTLP status / exception | 同左；另认 `metadata.level=ERROR` + `status_message` | `langfuse.observation.level=ERROR` | `status=error` |
| Prompt 归因 | `gen_ai.prompt.name` · `gen_ai.prompt.version` | `llm.prompt_template.version` | 同 Phoenix | `langfuse.observation.prompt.name` · `langfuse.observation.prompt.version`（兼容旧 `langfuse.prompt.*`） | `prompt_name` / `prompt_version` |
| 成本 | `obs.cost_usd` · `llm.cost` | — | — | `langfuse.observation.cost_details`（不采纳） | `cost_usd`（按价目表算） |
| 标签 | — | — | — | `langfuse.trace.tags`（逗号连接） | `attributes: tags` |
| 首字延迟 | — | — | — | `langfuse.observation.completion_start_time` − span 开始 | `attributes: ttft_ms` |
| 检索文档 | — | `retrieval.documents`（数量 + 首篇摘要） | 同 Phoenix | — | `attributes: retrieval.documents.count` |

### 映射边界

- **Dify Phoenix 是特例**：服务固定取 `resource.instance_id`，不再读 `service.name` 或 `metadata.app_name`；智能体取 `metadata.app_id`，为空时回退 `resource.openinference.project.name`，不再用 `dify_project_name` / `metadata.agent_name` / `agent_type`。
- **Dify 节点 span**：`metadata.node_id` 非空只表示节点，`metadata.app_name` 是节点标题，不进入服务或智能体；`metadata.app_id`（空时取 `resource.openinference.project.name`）仍作为智能体 ID。`metadata` 原样保留。
- **`app_mode` 不参与任何平台字段**：Dify 原始 metadata 里有就原样保留，没有不补、不规范化、不展示。
- **智能体不分类型**：`openinference.span.kind=AGENT` 和 `langfuse.observation.type=AGENT` 只影响 `kind`（span 类型），不生成 `agent_type`。
- **Langfuse v4**：Prompt 的 canonical 键是 `langfuse.observation.prompt.name/version`；会话/用户 canonical 键是 `session.id` / `user.id`。平台同步读取这些键，旧 Langfuse Prompt 键仅作为同语义兼容。
- **Phoenix 原生**：`openinference.project.name` 只在 `service.name` 缺失时作为服务兜底；不能把 project 或 span 名当智能体。原生 Phoenix 要进入智能体维度必须显式上报 `agent.name` 或 `gen_ai.agent.name`。
- **Langfuse**：没有 `service` 时不会把 project 当业务应用；`service.name` 缺失则服务为空。

### 1) 只改导出端点

```bash
# Phoenix / OpenInference / Dify Phoenix
export OTEL_EXPORTER_OTLP_ENDPOINT=http://<obs-host>:14320
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf

# Langfuse v4 SDK（OTLP 直出）
export LANGFUSE_OTEL_ENDPOINT=http://<obs-host>:14320
```

### 2) 命名空间归属

没有上报 `service.namespace` / `obs.namespace` 时，可用 service → namespace 映射表补齐：

```bash
curl -X POST http://<obs-host>:18700/api/v1/service-namespaces \
  -H 'Content-Type: application/json' \
  -d '{"service":"your-service-name","namespace":"<命名空间 id>"}'
```

### 3) 明确不采纳 / 不支持

- **不采纳 Langfuse 自带 cost**：`langfuse.observation.cost_details` 一律不用，成本用平台价目表按 model × tokens 计算；属性仍保留在 `attributes` 中可查。
- **不把 project 当命名空间或应用**：`namespace` 只来自 `service.namespace` / `obs.namespace` / `sys` 或 service → namespace 映射；Dify Phoenix 的 `dify_project_name` 仅作为旧版方言识别标记，不作为智能体。
- **不采纳 Dify `metadata.app_name` / `app_mode` 作为平台维度**；`metadata.app_id` 作为智能体 ID，缺省回退 `resource.openinference.project.name`。
- **不新增方言列**：`gen_ai.request.max_tokens` / `temperature` / `top_p`、Phoenix 的 `llm.invocation_parameters` / `llm.prompt_template.template` / `tool.parameters`、`input.mime_type` / `output.mime_type` 原样留在 `attributes`。
- **不支持 logs / metrics 信号**：HTTP 返回 501，gRPC 返回 Unimplemented。

### 4) 自检

```bash
# 干跑：返回 service / agent / namespace / session 等平台最终字段
curl -s -X POST http://<obs-host>:18700/api/v1/ingest/parse \
  -H 'Content-Type: application/json' \
  -d '{"body":"{\"resourceSpans\":[...]}","content_type":"application/json"}'

# 语义等价：三种 OTel 方言共享 service / agent 口径
python3 scripts/demo/gt-semconv.py http://<obs-host>:14320 gen_ai gen_ai
python3 scripts/demo/gt-semconv.py http://<obs-host>:14320 phoenix phoenix
python3 scripts/demo/gt-semconv.py http://<obs-host>:14320 langfuse langfuse
python3 scripts/test/semconv-equiv.py http://<obs-host>:18700
```

## 只支持 traces 信号

本部署**只接收 traces**（`POST /v1/traces`、gRPC `:14321`）。日志与指标请关闭对应 exporter：

| 信号 | HTTP 行为 | gRPC 行为 |
|---|---|---|
| traces | `200` + `{"partialSuccess":{}}` | 正常接收 |
| logs | **`501`** `this deployment ingests traces only …` | `Unimplemented`（未注册 LogsService） |
| metrics | **`501`** 同上 | `Unimplemented`（未注册 MetricsService） |

发送 logs/metrics 会拿到明确的 501，不会出现“发出去了但查不到数据”。
