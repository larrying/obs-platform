# agentobs → obs-platform 迁入方案（预留位，M4 执行）

> 结论先说：**agentobs 不是被替换，是被降级成一个领域包 + 一个 local 数据源。**
> 它的 trace 存储、OTLP 接入、告警/分析器、Copilot 工具框架都是平台级资产，直接搬；
> 只有 UI 与 span-only 的数据模型要重写。

## 1. 定位

| | agentobs（现在） | obs-platform（迁入后） |
|---|---|---|
| 角色 | 独立产品，span-only | `agent` 领域包 + `local` 数据源之一 |
| 数据 | 自己存 trace | 存在同一个 trace 存储，`source='agentobs'` 打标 |
| UI | 自带 19 路由 SPA | 复刻为 6 个页面，复用平台组件（瀑布/表格/图表/抽屉） |
| 依赖 | 独立二进制 | 仍可独立运行（灰度期），也可挂到平台下 |

## 2. 数据面迁移

```
agentobs SQLite (data/agentobs.db, 实测 1.99GB)
  ├─ spans / traces / sessions   → platform traces 表 + source='agentobs'
  ├─ eval_runs / eval_scores     → platform evaluations（并入质量域）
  ├─ prompts / datasets / experiments → platform 控制面（并入质量域）
  ├─ problems / alerts / silences     → platform 告警域（**直接成为平台通用**，不止 Agent 用）
  └─ audit_log / api_keys             → platform 平台域
```

迁移脚本（`tools/migrate-agentobs`）要求：
1. **只读**打开旧库，不修改；导出为 NDJSON；
2. 保留原始 `trace_id/span_id`，加 `source='agentobs'` 与 `imported_at`；
3. `gen_ai.*` 属性原样保留（否则 Agent 页面全废）；
4. 幂等：重复跑不产生重复行（按 `(source, trace_id, span_id)` 去重）；
5. 跑完输出对账：行数、时间范围、缺失属性统计。

## 3. 代码面迁移（按价值排序）

| 优先级 | agentobs 模块 | 去处 | 方式 | 备注 |
|---|---|---|---|---|
| P0 | `internal/ingest`（OTLP 全协议 + 幂等 + 8 分片 + spool + 背压） | `server/ingest/` | 直接搬 | 全项目最难写的部分，别重写 |
| P0 | `internal/store/sqlite` 的 rollup 水位线框架 | `server/store/` | 搬 + 桶定义参数化 | 现在按 duration_ms 设计，指标信号要换桶 |
| P1 | `internal/alert`（状态机/静默/渠道/去重） | `server/alert/` | 直接搬 | 迁入后服务**所有领域**，不只 Agent |
| P1 | `internal/analyzer` + rootcause v2 | `server/analyzer/` | 搬 | 规则要扩到中间件/DB/主机 |
| P1 | `internal/ai`（Copilot SSE + tool 框架） | `server/ai/` | 搬 | tool 里加 `query_logs` / `query_metrics` |
| P2 | `cmd/sim` 演示流量生成器 | `tools/sim/` | 搬 | 给 mock 与 demo 用 |
| P2 | `internal/eval` / `internal/control` | `server/quality/` | 搬 | 控制面与数据面分离的模式保留 |
| P3 | `internal/store/clickhouse` | `server/store/ch/` | 先放一放 | 无实机验证，等 trace 量上来再说 |
| — | 19 路由前端 | `src/pages/agent/*` | **重写** | 原生 JS → React，交互范式照搬 |

## 4. API 兼容

灰度期必须让**现有 SDK / 脚本 / 定时任务不断**：

- 平台 BFF 保留 agentobs 的路由子集：`/api/v1/{traces,traces/{id},spans,sessions,overview,problems,evaluations,prompts,cost,audit}`
- OTLP 端口保持 `4317/4318` 语义不变（同一个 ingest 组件）
- 新增字段只加不改（`source`、`imported_at`、`origin`）
- 兼容层只做路由转发 + 字段补齐，**不复制业务逻辑**（否则两套逻辑必然漂移）

## 5. 阶段与时序

| 步骤 | 内容 | 前置 | 验收 |
|---|---|---|---|
| M3 | OTel trace 落库（`source='otel'`） | 平台 trace 存储就绪 | 一条真实 OTel trace 能开瀑布图 |
| M4-a | 搬 P0/P1 后端（ingest/store/alert/analyzer/ai） | M3 | `go build` + 契约测试 + 旧库能读 |
| M4-b | 数据迁移脚本 + 对账 | M4-a | 行数/时间范围/属性命中率对得上 |
| M4-c | 6 个 Agent 页面（复用平台组件） | M4-b | 页面功能对齐 agentobs，视觉统一 |
| M4-d | API 兼容层 + 灰度（双跑一周） | M4-c | 老脚本零改动通过；对不上可一键回退 |
| M5 | 告警/问题页提升为平台通用（探针/中间件/DB 都能用） | M4-c | 中间件告警走同一套引擎 |

## 6. 风险

| 风险 | 处理 |
|---|---|
| 2GB 历史数据迁移失败 | 迁移只读、幂等、可重跑；先在副本上跑通再动真库 |
| `gen_ai.*` 属性丢失导致 Agent 页面废掉 | 迁移脚本对账里专门统计属性命中率，低于 99% 视为失败 |
| 两套 UI 长期并存（灰度变永久） | 灰度期定死 2 周，到点要么切要么砍 |
| 旧 API 兼容层变成第二个业务实现 | 兼容层只允许“转发 + 补字段”，禁止写查询逻辑 |
| 告警引擎从 Agent 语义扩到平台语义 | 先加 `Scope` 维度（signal/domain），规则表不动 |
