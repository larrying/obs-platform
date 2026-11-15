# OTLP 接入兼容矩阵

> 目标：**任意 OpenTelemetry SDK 只改 endpoint，不改代码、不加中间件**，30 秒内数据出现在「链路」页。
>
> 本文是可验收的承诺清单，不是愿景。

## 1. 支持的协议组合

OTLP 规范定义 2 种传输 × 2 种编码，服务器 SHOULD 全支持。AgentObs 全部实现：

| 传输 | 编码 | 端口 | 路径 / 方法 | 状态 |
| --- | --- | --- | --- | --- |
| HTTP | protobuf | `4318` | `POST /v1/traces` | ✅ |
| HTTP | JSON | `4318` | `POST /v1/traces` | ✅ |
| gRPC | protobuf | `4317` | `/opentelemetry.proto.collector.trace.v1.TraceService/Export` | ✅ |
| HTTP | protobuf + `Content-Encoding: gzip` | `4318` | `POST /v1/traces` | ✅ |
| gRPC | 逐帧 gzip（`grpc-encoding: gzip`） | `4317` | 同上 | ✅ |

辅助能力：

| 能力 | 说明 |
| --- | --- |
| 枚举双写兼容 | `{"kind":"SPAN_KIND_CLIENT"}`（规范写法）与 `{"kind":3}` 都接受 |
| 数字字段宽松 | `"startTimeUnixNano":"1700000000000000000"` 与 `1700000000000000000` 都接受 |
| `partial_success` | 被拒的 span 通过 `ExportTraceServiceResponse.partial_success` 回报，SDK 会打警告而不是静默丢弃 |
| 背压 | HTTP `429 + Retry-After: 1`；gRPC `RESOURCE_EXHAUSTED(8)` + `grpc-retry-pushback-ms`，SDK 会退避重试 |
| 认证 | `Authorization: Bearer <key>` 或 `X-API-Key`，可直接用 `OTEL_EXPORTER_OTLP_HEADERS` 传 |
| 多租户 | `X-AgentObs-Tenant` / `X-AgentObs-Env` 头，或 resource 属性 `agentobs.tenant` / `deployment.environment` |

## 2. 各语言最小片段（照抄即可）

所有片段都假设 AgentObs 在 `agentobs.internal:4317`（gRPC）与 `:4318`（HTTP）。

### Python

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://agentobs.internal:4317   # 默认就是 grpc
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

### Java（Agent，零代码）

```bash
java -javaagent:opentelemetry-javaagent.jar \
     -Dotel.exporter.otlp.endpoint=http://agentobs.internal:4317 \
     -Dotel.service.name=support-agent -jar app.jar
```

### Go

```go
exp, _ := otlptracehttp.New(ctx,
    otlptracehttp.WithEndpoint("agentobs.internal:4318"),
    otlptracehttp.WithInsecure(),
)
// 或者 grpc：
//   otlptracegrpc.New(ctx, otlptracegrpc.WithEndpoint("agentobs.internal:4317"), otlptracegrpc.WithInsecure())
```

### Node / JavaScript

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://agentobs.internal:4318
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
```

### .NET

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://agentobs.internal:4317
export OTEL_EXPORTER_OTLP_PROTOCOL=grpc
```

### Ruby

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT=http://agentobs.internal:4318/v1/traces
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
```

### 已有 OTel Collector 的集群

Collector 只要把 exporter 指过来即可，不用改任何 SDK：

```yaml
exporters:
  otlphttp/agentobs:
    endpoint: http://agentobs-ingest:4318
  # 或
  otlp/agentobs:
    endpoint: agentobs-ingest:4317
    tls: { insecure: true }
service:
  pipelines:
    traces:
      exporters: [otlp/agentobs]
```

## 3. 自证：怎么一条命令确认

```bash
# 服务端自检（页面「接入管道 → OTLP 接入自检」按钮同一接口）
curl -sX POST localhost:8686/api/v1/ingest/selftest | jq

# 独立一致性测试：用 google protobuf 运行时构造真实报文，grpcio 充当真实客户端
python3 scripts/otel-conformance.py \
  --base http://localhost:8686 \
  --http http://localhost:4318 \
  --grpc localhost:4317
```

`scripts/otel-conformance.py` 覆盖：HTTP protobuf / gzip / 规范 JSON / 数字枚举 / gRPC / 落地校验 / 415 / 501 / partial_success，共 12 项。

## 4. 故障对照表

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `415 Unsupported Media Type` | Content-Type 不是 protobuf/JSON | 确认 `OTEL_EXPORTER_OTLP_PROTOCOL` |
| `400 otlp/protobuf: truncated message` | 报文损坏或代理改写了 body | 检查中间代理/Nginx 是否按文本处理 |
| `400 invalid OTLP JSON` | JSON 结构不符合 OTLP | 用 `scripts/otel-conformance.py` 对比 |
| `429` + `Retry-After` | 触发限流或队列满 | SDK 会自动重试；持续出现应扩容 ingest |
| gRPC `RESOURCE_EXHAUSTED(8)` | 同上（gRPC 版本） | 同上 |
| gRPC `UNIMPLEMENTED(12)` | 打到错误的方法/端口 | 确认端口 4317、路径 `/…TraceService/Export` |
| `501 Not Implemented` | 打了 `/v1/metrics` 或 `/v1/logs` | 本平台只收 trace，关掉这两个 exporter |
| 连接被拒 | 只监听了 8686 | 检查 `grpc_addr` / `otlp_addr` 配置 |
| 数据到了但没模型/成本 | 缺 `gen_ai.request.model` | 按 OTel GenAI 语义约定补属性（见 `docs/05`） |

## 5. 明确的非目标

| 项 | 原因 |
| --- | --- |
| OTLP metrics | 平台只做 Agent 可观测，指标由 `metrics_1m` 自聚合；照收会变成通用 TSDB |
| OTLP logs | 同上；当前返回 501 而不是静默 200 |
| Zipkin / Jaeger thrift | 生态萎缩，用户量小 |
| gRPC reflection / streaming | OTLP 只需 unary |

## 6. 实现要点（给维护者）

解码全部走官方实现，自己写的只有"OTLP → 业务模型"的映射：

| 方向 | 用的库 | 说明 |
| --- | --- | --- |
| OTLP/protobuf | `go.opentelemetry.io/proto/otlp` + `google.golang.org/protobuf` | `proto.Unmarshal` 成 `collector/trace/v1` 结构 |
| OTLP/JSON | `go.opentelemetry.io/collector/pdata`（`ptrace.JSONUnmarshaler`） | Collector 的参考实现，**正确按 hex 解 trace_id** |
| OTLP/gRPC | `google.golang.org/grpc` | `TraceServiceServer.Export`，HTTP/2、压缩协商、trailer、错误码都由库负责 |

几个容易踩的坑：

- **别用 `protojson` 解 OTLP/JSON**：protobuf 的 JSON 映射规定 `bytes` 是 base64，而 OTLP 规定
  `trace_id` / `span_id` 是 **hex**。用 protojson 不报错，但每个 id 都会被静默解成乱码。
  `pdata` 的 `JSONUnmarshaler` 才处理了这个偏差。
- **gRPC 必须 `import _ "google.golang.org/grpc/encoding/gzip"`**，否则任何带
  `grpc-encoding: gzip` 的请求（OTel Collector 默认就带）会回 `UNIMPLEMENTED`。
- **id 校验是严格的**：OTLP 要求 trace_id 16 字节、span_id 8 字节，`pdata` 不合法直接返回错误
  （整批 400）。这是好事——畸形 id 会把一条逻辑链路拆散。全零 id 视作"缺失"，交给
  `partial_success` 上报。
- 未知字段一律丢弃（`DiscardUnknown` / pdata 默认行为），上游加字段不会导致整批失败。
- 离线构建：模块已锁定在 `go.sum`；`GOPROXY=off` 依赖本地 module cache，
  Dockerfile 默认 `GOPROXY=https://goproxy.cn,direct` 在构建阶段拉取。
  完全隔离环境可用 `make vendor`（约 150 MB）后 `make offline`。
- 回归测试：`internal/ingest/otlp_proto_test.go` 用**外部编码器**产生的黄金字节做断言，
  避免"自己编码自己解码"的自证循环；`scripts/otel-conformance.py` 用 grpcio 当真实客户端。
