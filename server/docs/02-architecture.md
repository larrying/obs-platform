# 架构说明

## 1. 四种运行角色

| role | 职责 | 状态 | 依赖 |
|---|---|---|---|
| `all` | 本地验证：接入 + 查询 + 诊断 | 有状态（SQLite） | 无 |
| `ingest` | 接收 OTLP/JSON，校验/脱敏/成本/采样，产出到 Kafka | **无状态** | Kafka |
| `writer` | 消费 Kafka，批量写 ClickHouse | 有状态消费位点 | Kafka + CH |
| `query` | REST + UI + LDAP 认证 + 诊断 | **无状态** | CH |

同一个镜像，通过 `--role` 与配置区分。**本地与生产共用同一套 handler、查询语句与 UI**，
唯一差异是 `storage` 与 `bus` 驱动。

## 2. 写入路径

```
HTTP handler
  └─ 解析（OTLP JSON / 原生 JSON）
      └─ 规范化（Normalize：时间、状态、截断 preview）
          └─ Pipeline.Enqueue（按 trace_id 哈希到 N 个分片）
              ├─ 令牌桶限流（可选）
              ├─ 内容采样（错误链路始终保留）
              ├─ PII 脱敏（正则）
              └─ 入队（非阻塞）
                   ├─ 成功 → worker 批量聚合 → Store.InsertSpans
                   └─ 队列满 → 落盘 spool → 后台回放（跨重启）
```

关键点：

- **非阻塞**：HTTP 请求不会因为下游慢而变慢；这是"观测系统不拖垮 Agent"的底线。
- **幂等**：`POST` 重试不会重复计数——`InsertSpans` 用唯一索引 `(trace_id, span_id)`
  做 `INSERT OR IGNORE`，只有真正插入的行才参与 trace/session 汇总。
- **批量**：每个分片 worker 累积 `batch_rows` 或等待 `batch_interval` 后单事务提交。
- **spool**：队列打满时按批次写 JSONL，后台每 5s 回放；进程崩溃不丢数据。

## 3. 数据模型

```
spans ──(trace_id)──► traces ──(session_id)──► sessions
  │                     │
  └─ kind: agent/llm/tool/retriever/chain/embedding
```

- `spans`：只追加，按时间索引；属性列（model/tokens/cost/tool/...）独立成列，
  避免在热路径上解析 JSON。
- `traces`：写入时增量汇总（MIN(start)、MAX(end)、SUM(tokens/cost)、错误计数），
  列表页不扫原始 span。
- `sessions`：按 `session_id` 聚合多轮，服务业务视角（轮次、成本、满意度）。

字段遵循 OTel GenAI 语义约定：
`gen_ai.system`、`gen_ai.request.model`、`gen_ai.usage.input_tokens`、
`gen_ai.usage.output_tokens`、`gen_ai.response.finish_reasons`、`gen_ai.tool.name`、`gen_ai.prompt.name/version`。

## 4. 查询路径

```
REST handler
  ├─ query.Parse(query)  → store.Filter（字段/短语/否定/比较/时间范围）
  ├─ Store.ListTraces / ListSpans / Overview / Series / Breakdown / Facets
  └─ 响应 JSON（UI 直接渲染）
```

- 分页用 `LIMIT/OFFSET`，但 UI 只允许翻页（keyset 分页在 ClickHouse 实现中启用）。
- `Series` 用 SQL 窗口函数计算分位数；ClickHouse 侧换成 `quantile()`。
- `Breakdown` 只接受白名单字段（防注入），见 `store.BreakdownFields`。

## 5. 诊断引擎

每 60s 扫描最近 10 分钟，规则：

| 规则 | 条件 | 级别 |
|---|---|---|
| 工具失败率 | 单个工具失败率 ≥ 20% 且调用 ≥ 20 | critical |
| 工具变慢 | 单工具 P95 ≥ 2500ms | warning |
| 延迟回归 | 当前 P95 > 上窗口 2 倍且增量 > 500ms | warning |
| 成本暴涨 | 成本 > 上窗口 2.5 倍 | warning |
| 输出截断 | `finish_reason=length` 占比 ≥ 8% | warning |
| 整体错误率 | ≥ 10% | critical |

问题卡固定四段：**根因 / 影响 / 证据 / 建议动作**（对齐 Dynatrace Problems 与 Datadog Insights）。
同一规则+对象的问题会合并（`upsert`），不会刷屏。

## 6. 前端

- 原生 ES Module + SVG 图表，`go:embed` 进二进制，零 npm/零构建。
- 交互对齐 Datadog：
  - 全局查询栏贯穿所有页面，条件写入 URL（可分享）
  - 左侧 facet 面板（点击即追加 `field:value`）
  - 时间直方图点击即框选时间窗
  - 表格行点击打开右侧 peek 抽屉（Overview / Input-Output / Errors / Evaluations / Attributes）
- 瀑布图对齐 Dynatrace PurePath：按 kind 着色、self-time 深色、关键路径描边、瓶颈标记。

## 7. 安全

- 认证：`none`（本地）/ `apikey` / `ldap`（Basic + HMAC 签名 Cookie）
- 授权：`admin/platform/ops/dev`，report 层强制（导出、审计、配置）
- 脱敏：入库前正则替换，命中不落原文
- 审计：所有非 GET 与导出类 GET 写 `audit_log`
- 传输：生产由 Ingress/NLB 终止 TLS；服务间建议 mTLS（Service Mesh）
