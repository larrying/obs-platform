
## 用 Phoenix / Langfuse 的 SDK 直接接入

我们吃标准 OTLP，并且内置了对两家属性方言的兼容（**不需要改我们的代码，也不需要转换数据**）：

下表以 `server/internal/ingest/otlp.go` 的实际映射为准（页面 `/llm/onboarding` 上的「方言矩阵」是同一张表）。
每格写的是「该方言下平台真的会读的键」；`—` = 该方言不发这个键。

| 属性 | OTel gen_ai | Phoenix（OpenInference） | Langfuse v3 | → 平台字段 |
|---|---|---|---|---|
| 服务（resource） | `service.name` | `service.name` | `service.name` | `service` |
| 应用（业务维度） | `ml_app` · `gen_ai.app.name` · `app.name` · `ai.app.name`（resource 或 span） | 非节点 `metadata.app_name`（`metadata.app_id`） | —（未上报应用字段时按 service 归并；不采纳 project） | `app`（`app_id`） |
| 应用模式 | — | 非节点 `metadata.app_mode`（`advanced-chat`→`chatflow`、`agent-chat`→`agent`、`completion`/`text-generation`→`text-generation`） | — | `app_mode`（独立于 `agent_type`） |
| 智能体（真实执行单元） | `gen_ai.agent.name` · `agent.name` · `ai.agent.name` | Span `openinference.span.agent` / `gen_ai.agent.name`；非节点 `metadata.agent_name` / `metadata.agent.name` | `agent.name` · `gen_ai.agent.name` · `attributes.agent.name` · `attributes.gen_ai.agent.name` · `lc_agent_name` | `agent` |
| 智能体 ID | `gen_ai.agent.id` · `agent.id` · `ai.agent.id` | 非节点 `metadata.agent_id` / `metadata.agent.id` | `gen_ai.agent.id` · `agent.id` · `ai.agent.id`（Span） | `agent_id` |
| 智能体类型 | `gen_ai.agent.type` · `agent.type` · `ai.agent.type` · `agent_type` | 非节点真实 `metadata.agent_type` / `agent.type` / `gen_ai.agent.type`（`app_mode` 绝不写入） | `gen_ai.agent.type` / `agent.type` / `agent_type`；`kind=agent` 且未上报时补 `agent` | `agent_type` |
| 命名空间（resource） | `service.namespace` · `obs.namespace` · `sys` | `service.namespace` | `service.namespace` | `namespace` |
| 环境（resource） | `deployment.environment.name` · `deployment.environment` | `deployment.environment.name` | `langfuse.environment` | `env` |
| span 类型 | `gen_ai.operation.name`（chat→llm / execute_tool→tool / invoke_agent→agent / embed→embedding）；`obs.span_kind` 可显式覆盖 | `openinference.span.kind`（LLM/TOOL/AGENT/CHAIN/RETRIEVER/EMBEDDING；RERANKER→retriever） | `langfuse.observation.type`（generation→llm、tool、agent、chain；span/event→chain，evaluator/guardrail→chain） | `kind` |
| 模型 | `gen_ai.request.model` · `gen_ai.response.model` | `llm.model_name`（`embedding.model_name`） | `langfuse.observation.model.name` | `model` |
| 供应商 | `gen_ai.provider.name`（旧 `gen_ai.system`） | `llm.provider` | — | `gen_ai_system` |
| 输入 token | `gen_ai.usage.input_tokens`（旧 `gen_ai.usage.prompt_tokens`） | `llm.token_count.prompt` | `langfuse.observation.usage_details` → input | `input_tokens` |
| 输出 token | `gen_ai.usage.output_tokens`（旧 `gen_ai.usage.completion_tokens`） | `llm.token_count.completion` | `usage_details` → output | `output_tokens` |
| 总 token | — | `llm.token_count.total`（仅出入都为 0 时整体计入输入） | `usage_details` → total（同上口径） | `input_tokens` |
| 缓存读 | `gen_ai.usage.cache_read.input_tokens`（旧 `gen_ai.usage.cached_tokens` · `cache_read.input_tokens`） | — | — | `cache_hit` |
| 缓存写 | `gen_ai.usage.cache_creation.input_tokens`（旧 `gen_ai.usage.cache_creation_input_tokens` · `cache_creation.input_tokens`；并入输入 token） | — | — | `input_tokens` + `cache_hit` |
| 结束原因 | `gen_ai.response.finish_reasons`（也认单数 `finish_reason`） | — | — | `finish_reason` |
| 工具名 | `gen_ai.tool.name` | `tool.name` | — | `tool_name` |
| 输入预览 | `gen_ai.input.messages` · `gen_ai.prompt.0.content` · 旧 `gen_ai.prompt` | `input.value` · `llm.input` · `retrieval.documents` 首篇 | `langfuse.observation.input` | `input_preview` |
| 输出预览 | `gen_ai.output.messages` · `gen_ai.completion.0.content` · 旧 `gen_ai.completion` | `output.value` · `llm.output` | `langfuse.observation.output` | `output_preview` |
| 会话 | `gen_ai.conversation.id`（旧 `session.id` · `conversation.id` · `ml_app.session_id`） | `session.id` | `langfuse.session.id` | `session_id` |
| 用户 | `gen_ai.user.id`（旧 `user.id` · `enduser.id` · `ml_app.user_id`） | `user.id` | `langfuse.user.id` | `user_id` |
| 失败标记 | OTLP `status.code=2` · `error.type` · `exception` 事件 | 同左（OTLP status / exception） | `langfuse.observation.level=ERROR` | `status=error` |
| Prompt 归因 | `gen_ai.prompt.name` · `gen_ai.prompt.version` | `llm.prompt_template.version` | `langfuse.prompt.name` · `langfuse.prompt.version` | `prompt_name` / `prompt_version` |
| 成本 | `obs.cost_usd` · `llm.cost` | — | `langfuse.observation.cost_details`（不采纳） | `cost_usd`（按价目表算） |
| 标签 | — | — | `langfuse.trace.tags`（逗号连接） | `attributes: tags` |
| 首字延迟 | — | — | `langfuse.observation.completion_start_time` − span 开始 | `attributes: ttft_ms` |
| 检索文档 | — | `retrieval.documents`（数量 + 首篇摘要） | — | `attributes: retrieval.documents.count` |

除上表外还认这些别名：`llm.model_name` · `llm.token_count.*` · `llm.provider` · `llm.finish_reason`、`usage.prompt_tokens/completion_tokens`、
`ai.model.id` · `ai.usage.inputTokens` · `ai.operationId`（Vercel AI SDK）、`tool_name` · `prompt_name`。

### 1) 只改导出端点

```bash
# Phoenix / OpenInference 的 SDK
export OTEL_EXPORTER_OTLP_ENDPOINT=http://<obs-host>:14320
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf   # 或 json

# Langfuse SDK（v3 起支持 OTLP 直出）
export LANGFUSE_OTEL_ENDPOINT=http://<obs-host>:14320
export LANGFUSE_HOST=http://<obs-host>:14320        # 有的版本读这个
```

### 2) 必须配的两件事（否则数字会"看起来对、其实不对"）

1. **命名空间归属**：Phoenix / Langfuse 默认没有 `service.namespace`，`namespace` 来自数据侧 `service.namespace` / `obs.namespace` 或平台映射表：

   ```bash
   curl -X POST http://<obs-host>:18700/api/v1/service-namespaces \
     -H 'Content-Type: application/json' \
     -d '{"service":"your-service-name","namespace":"<命名空间 id>"}'
   ```
2. **应用维度**：OTel 自带 `ml_app` / `gen_ai.app.name`，Dify 非节点 metadata 自带 `app_name` / `app_id`，都会直接落成应用；Langfuse 没有应用字段，默认按 service 归并。若希望同一 service 归到业务应用，可配置 `service → app` 映射表：

   ```bash
   curl -X POST http://<obs-host>:18700/api/v1/service-apps \
     -H 'Content-Type: application/json' \
     -d '{"service":"your-service-name","app":"退款助手"}'
   ```

### 3) 三方言边界（避免把应用/模式误当智能体）

- **应用 ≠ 智能体**：应用是业务视角（应用清单），智能体是真实执行单元（智能体清单）。只有显式 agent 标识才进智能体清单；应用名、Dify `metadata.app_name`、Langfuse project 都不会冒充智能体。
- **Dify 节点 span 特例**：`metadata.node_id` 非空表示节点 span，其中的 `metadata.app_name` 是节点标题（如「LLM 节点」「知识检索节点」），不写入应用或智能体；节点里若有真实 `metadata.agent_name` / `agent_id` / `agent_type`，仍按真实 agent 字段识别。
- **Dify `app_mode` 独立**：`metadata.app_mode` 规范化后只进应用模式（`app_mode` / `app_modes`），不推断 `agent_type`，也不影响智能体类型筛选。
- **Langfuse 应用回退**：Langfuse v3 没有业务应用字段，未配置 `service → app` 映射时应用名回退为 service；页面会明确显示“未上报应用字段时按服务归并”。

### 4) 明确不采纳 / 不支持的东西

- **不采纳 Langfuse 自带 cost**：`langfuse.observation.cost_details` 一律不用，成本用平台价目表（`/api/v1/prices`）按 model × tokens 算，避免同一链路两个成本口径；属性仍原样留在 `attributes` 里可查；
- **不采纳 Langfuse 的 project / Phoenix 的 project_name 作为命名空间**：`namespace` 只来自 resource 的 `service.namespace` / `obs.namespace` / `sys`，或下面的 service→namespace 映射表；
- **不采纳 Dify 节点 `metadata.app_name` 作为应用/智能体**，也不把 `metadata.app_mode` 写成 `agent_type`；
- **不加列的方言属性**：`gen_ai.request.max_tokens` / `temperature` / `top_p` / `gen_ai.response.id`、Phoenix 的 `llm.invocation_parameters` / `llm.prompt_template.template` / `tool.parameters` / `input.mime_type` / `output.mime_type` 全部原样留在 `attributes`（键名不改），不参与任何指标计算 —— 加列等于把某一家的方言固化成 schema；
- **不支持 logs / metrics 信号**：见下一节（HTTP 501 / gRPC Unimplemented）。

### 5) 自检

```bash
# 干跑：把一段 OTLP/JSON 原文交给真实的解码器，看每个 span 会被认成什么（不写库）
curl -s -X POST http://<obs-host>:18700/api/v1/ingest/parse \
  -H 'Content-Type: application/json' \
  -d '{"body": "{\"resourceSpans\":[...]}", "content_type": "application/json"}'
# → {"spans":[{name,kind,model,input_tokens,output_tokens,input_preview,output_preview,app,app_id,app_mode,agent,agent_id,agent_type,namespace,session_id,status}],"errors":[]}
# 解不出来时同样是 200 + errors:[原因]，（页面：/llm/onboarding「粘贴样本，看看会被解析成什么」）

# 发一份三种方言的对照数据，并断言平台数字一致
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

SDK 配置里务必显式关掉，否则采集器会持续重试：

```python
# Python
from opentelemetry.sdk._logs import LoggingHandler  # 不要启用
# 只注册 trace exporter：BatchSpanProcessor(OTLPSpanExporter(endpoint="…/v1/traces"))
```

```bash
# Collector（只保留 traces pipeline，删掉 logs/metrics 的 exporter 段）
```

发送 logs/metrics 会拿到明确的 501，不会"发出去了但查不到数据"。
