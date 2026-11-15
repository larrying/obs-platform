# 接入指南（Instrumentation）

**任意 OpenTelemetry SDK 只改一个 endpoint 就能接入**，不需要改业务代码，也不需要中间加 Collector。

完整的协议矩阵、各语言片段和故障对照见 [docs/12-otel-compatibility.md](12-otel-compatibility.md)。本页只讲最短路径。

## 1. 30 秒接入（推荐）

认准两个端口：

| 你的 SDK | 指向 | 环境变量 |
| --- | --- | --- |
| Python / Java / .NET / 大多数发行版 | `:4317`（gRPC） | `OTEL_EXPORTER_OTLP_ENDPOINT=http://agentobs:4317` |
| Go / Node / Rust | `:4318`（HTTP protobuf） | `OTEL_EXPORTER_OTLP_ENDPOINT=http://agentobs:4318` |

Python 示例：

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://agentobs:4317
export OTEL_SERVICE_NAME=support-agent
```

```python
from opentelemetry import trace
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import BatchSpanProcessor
from opentelemetry.exporter.otlp.proto.grpc.trace_exporter import OTLPSpanExporter

trace.set_tracer_provider(TracerProvider())
trace.get_tracer_provider().add_span_processor(BatchSpanProcessor(OTLPSpanExporter()))
```

Java Agent（零代码）：

```bash
java -javaagent:opentelemetry-javaagent.jar \
     -Dotel.exporter.otlp.endpoint=http://agentobs:4317 \
     -Dotel.service.name=support-agent -jar app.jar
```

## 2. 给 span 打上 GenAI 语义属性

接入通了之后，AgentObs 靠 OTel GenAI 语义约定把属性映射成模型 / token / 成本 / 工具：

```python
span.set_attribute("gen_ai.system", "openai")
span.set_attribute("gen_ai.request.model", "gpt-4o")
span.set_attribute("gen_ai.usage.input_tokens", resp.usage.prompt_tokens)
span.set_attribute("gen_ai.usage.output_tokens", resp.usage.completion_tokens)
span.set_attribute("gen_ai.response.finish_reasons", resp.choices[0].finish_reason)
span.set_attribute("session.id", session_id)
span.set_attribute("user.id", user_id)
span.set_attribute("gen_ai.prompt.name", "support.refund")
span.set_attribute("gen_ai.prompt.version", "v3")
```

工具调用：

```python
with tracer.start_as_current_span("tool.search_orders") as s:
    s.set_attribute("gen_ai.tool.name", "search_orders")
    s.set_attribute("input.value", json.dumps(args))
    s.set_attribute("output.value", json.dumps(result))
```

## 3. LangChain / LlamaIndex / LangGraph

用官方 OpenTelemetry instrumentation，指向同一个 endpoint 即可：

```python
from openinference.instrumentation.langchain import LangChainInstrumentor
LangChainInstrumentor().instrument(tracer_provider=trace.get_tracer_provider())
```

框架产生的 span 会自动带 `gen_ai.*` / `llm.*` 属性，AgentObs 识别
`agent / chain / llm / tool / retriever` 类型并计算成本。

## 4. 原生 JSON（不想引入 OTel）

```bash
curl -X POST localhost:8686/api/v1/ingest/spans \
  -H 'Content-Type: application/json' \
  -d '[{
    "tenant":"cs","env":"prod","trace_id":"t-1","span_id":"s-1","parent_span_id":"",
    "session_id":"sess-1","user_id":"u-1",
    "service":"cs-agent","agent":"SupportAgent","name":"agent.run","kind":"agent",
    "start_ms": 1793800000000, "end_ms": 1793800003200, "status":"ok",
    "input_preview":"我要退款"
  },
  {
    "tenant":"cs","env":"prod","trace_id":"t-1","span_id":"s-2","parent_span_id":"s-1",
    "service":"cs-agent","agent":"SupportAgent","name":"llm.chat","kind":"llm",
    "start_ms":1793800000100,"end_ms":1793800002100,"status":"ok",
    "model":"gpt-4o","gen_ai_system":"openai",
    "input_tokens":1200,"output_tokens":300,"finish_reason":"stop",
    "input_preview":"我要退款","output_preview":"已为您提交退款申请"
  }]'
```

`kind` 可省略，服务端会根据 `model` / `tool.name` / 名称前缀推断。

## 5. 采样与成本

- 内容字段默认全存（`sampling.head_percent: 100`）；生产建议 5%：
  元数据 100% 保留，只有采样链路带 prompt/completion。
- 错误链路（status=error）**永远保留内容**，便于复盘。
- 成本由服务端按 `ingest.cost_table` 计算，支持前缀匹配
  （`gpt-4o-2024-08-06` → `gpt-4o`），未知模型落到 `default`。

## 6. 多租户

- HTTP 头：`X-AgentObs-Tenant`、`X-AgentObs-Env`
- 或 resource 属性：`agentobs.tenant`、`deployment.environment`
- 每个租户可在 `tenants` 表配置配额与保留期。
- SDK 侧也可以直接用 `OTEL_RESOURCE_ATTRIBUTES=agentobs.tenant=cs,deployment.environment=prod`。

## 7. 验证接入

三种方法，任选其一：

```bash
# ① 页面：接入管道 → 「OTLP 接入自检」（走真实 protobuf + gzip + gRPC）
# ② 接口
curl -sX POST localhost:8686/api/v1/ingest/selftest | jq '.ok, .total'

# ③ 独立一致性测试（用 google protobuf 造报文，grpcio 当真实客户端）
python3 scripts/otel-conformance.py

# 数据是否落库
curl -s 'localhost:8686/api/v1/traces?from=15m&limit=3' | jq '.total'
curl -s localhost:8686/api/v1/meta | jq '.storage,.bus'
```

排障对照表见 [docs/12-otel-compatibility.md §4](12-otel-compatibility.md)。
