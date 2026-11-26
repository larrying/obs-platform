
## 用 Phoenix / Langfuse 的 SDK 直接接入

我们吃标准 OTLP，并且内置了对两家属性方言的兼容（**不需要改我们的代码，也不需要转换数据**）：

| 方言 | 支持的属性 | 平台落点 |
|---|---|---|
| **GenAI semconv**（基线） | `gen_ai.operation.name`、`gen_ai.request.model`、`gen_ai.usage.*`、`gen_ai.conversation.id`、`gen_ai.input/output.messages` | 类型 / 模型 / Token / 会话 / 输入输出预览 |
| **Phoenix（OpenInference）** | `openinference.span.kind`（LLM/TOOL/AGENT/CHAIN/RETRIEVER）、`llm.model_name`、`llm.token_count.prompt/completion`、`session.id`、`user.id`、`input.value`/`output.value` | 同上 |
| **Langfuse（v3 OTLP）** | `langfuse.observation.type`（GENERATION→LLM）、`.level`（ERROR→失败）、`.input/.output`→预览、`langfuse.session.id`、`langfuse.user.id`、`langfuse.prompt.name/version`、`langfuse.environment` | 同上 + 失败状态 + Prompt 归因 |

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

1. **业务系统归属**：两家都没有 `ml_app` / `service.namespace`，`system` 只会来自平台映射表：

   ```bash
   curl -X POST http://<obs-host>:18700/api/v1/service-systems \
     -H 'Content-Type: application/json' \
     -d '{"service":"your-service-name","system":"<系统 id>"}'
   ```
2. **应用维度**：同理，用 `service → app` 映射表把服务归到一个应用（否则应用名会退化成服务名）：

   ```bash
   curl -X POST http://<obs-host>:18700/api/v1/service-apps \
     -H 'Content-Type: application/json' \
     -d '{"service":"your-service-name","app":"退款助手"}'
   ```

### 3) 明确不采纳的东西

- **不采纳 Langfuse 自带 cost**：成本一律用平台价目表（`/api/v1/prices`）计算，避免同一链路两个成本口径；
- **不采纳 Langfuse 的 project / Phoenix 的 project_name 作为系统**：`system` 只来自上面的映射表。

### 4) 自检

```bash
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
