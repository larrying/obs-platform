# API

Base: `http://<host>:8686`（UI 与 REST 同端口）；OTLP: `http://<host>:4318`

认证：`Authorization: Bearer <key>` 或 `X-API-Key: <key>`；LDAP 模式用 Basic 认证。
所有查询参数 `from` / `to` 支持 `15m`、`1h`、`24h`、RFC3339 或 epoch ms。

## 接入

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/traces` | OTLP/HTTP，`application/x-protobuf` 或 `application/json`，支持 `Content-Encoding: gzip/deflate` |
| POST | `:4317` `/opentelemetry.proto.collector.trace.v1.TraceService/Export` | OTLP/gRPC（h2c），支持逐帧 gzip |
| POST | `/v1/logs`、`/v1/metrics` | 返回 `501`：本平台只收 trace |
| POST | `/api/v1/ingest/spans` | 原生 span 数组，字段见 `internal/model.Span` |
| POST | `/api/v1/ingest/otlp` | `/v1/traces` 的别名 |
| POST | `/api/v1/ingest/selftest` | 用真实 OTLP 报文自检三条接入路径（protobuf+gzip / JSON / gRPC） |

```bash
curl -X POST localhost:4318/v1/traces -H 'Content-Type: application/json' \
  -H 'X-Obs Platform-Tenant: cs' -d @examples/trace.json
```

响应语义与 OTLP 规范一致：

- 成功 → `200`，protobuf 请求回 `ExportTraceServiceResponse`（全收则空消息）
- 部分拒收 → `200` + `partial_success.rejected_spans`
- 背压 → HTTP `429` + `Retry-After: 1`；gRPC `RESOURCE_EXHAUSTED(8)` + `grpc-retry-pushback-ms`
- 报文损坏 → `400`（gRPC `INVALID_ARGUMENT`）
- 编码不支持 → `415`

响应头 `X-Obs Platform-Accepted` / `X-Obs Platform-Rejected` 便于客户端观测。

## 查询

| 方法 | 路径 | 主要参数 | 返回 |
|---|---|---|---|
| GET | `/api/v1/overview` | query, from, to, env | KPI + series + 4 个 breakdown + problems |
| GET | `/api/v1/traces` | query, limit, offset, order | `{traces,total}` |
| GET | `/api/v1/traces/{id}` | tenant | `{summary,spans,critical_path_ms,self_time_ms,bottleneck}` |
| GET | `/api/v1/spans` | query, limit | `{spans,total}` |
| GET | `/api/v1/series` | step_ms | `{series:[{ts_ms,count,errors,p50,p95,p99,tokens,cost_usd}]}` |
| GET | `/api/v1/breakdown` | field=model\|tool\|service\|... | `{rows:[...]}` |
| GET | `/api/v1/facets` | query | 各维度计数 |
| GET | `/api/v1/sessions` | user, agent | `{sessions,total}` |
| GET | `/api/v1/sessions/{id}` | | 该会话的 trace 列表 |
| GET | `/api/v1/patterns` | query | 话题聚类 |
| GET | `/api/v1/problems` | status | 自动诊断问题 |
| POST | `/api/v1/problems/{id}/ack` | | 标记已确认 |

## 平台

| 方法 | 路径 | 说明 |
|---|---|---|
| GET | `/api/v1/platform/pipeline` | 管道指标 + 运行时配置 |
| GET | `/api/v1/platform/storage` | 表行数/体积/留存策略 |
| GET | `/api/v1/platform/cost` | 成本分摊（模型/Agent/租户）+ 价目表 |
| GET | `/api/v1/platform/catalog` | 服务/Agent/模型/工具/Prompt 目录 |
| GET | `/api/v1/platform/audit` | 审计日志 |
| GET | `/metrics` | Prometheus 文本 |
| GET | `/healthz` `/readyz` | 存活 / 就绪 |

## 查询语法

```
service:cs-agent env:prod status:error
model:gpt-4o duration:>3000 @cost:>=0.01
kind:tool tool:search_orders
"退款 申请" -"test" -status:ok
```

| 字段 | 含义 |
|---|---|
| `service` `agent` `kind` `model` `tool` `status` `env` `tenant` `team` `user` `session` `trace` | 精确匹配 |
| `duration` / `@duration` | 毫秒比较，支持 `>` `>=` `<` `<=` |
| `cost` / `@cost` | 美元比较 |
| `tokens` | 总 token 下限 |
| `"短语"` | 名称/输入/输出/错误信息子串 |
| `-term` | 排除 |
