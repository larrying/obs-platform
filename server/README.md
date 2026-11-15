# AgentObs · Agent 可观测平台

对标 **Datadog Agent Observability**（原 LLM Observability）与 **Dynatrace**，面向 AI Agent / LLM 应用
的生产级可观测系统：**看清每一次 Agent 决策 —— 可追踪、可解释、可优化**。

- 单二进制、零外部依赖即可本地跑通（SQLite + 内存总线）
- 生产形态：K8s + ClickHouse + Kafka + LDAP，水平扩展
- 三个视角：**开发 / 运维 / 平台**，权限在 API 层强制
- **OTLP 全协议接入**：HTTP（protobuf / JSON，支持 gzip）+ gRPC（`:4317`），
  任何 OpenTelemetry SDK 只改 endpoint 即可，零代码零中间件（协议矩阵见 [docs/12](docs/12-otel-compatibility.md)）

---

## 1. 快速开始（本地验证，1 分钟）

```bash
make build          # 产出 bin/agentobs 与 bin/sim（静态二进制，CGO_ENABLED=0）
make demo           # 起服务(:8686) + OTLP/HTTP(:4318) + OTLP/gRPC(:4317) + 灌 3 小时演示流量
# 打开 http://localhost:8686
```

用 ClickHouse 跑同一套（本地已起 CK 时）：

```bash
AGENTOBS_STORAGE=clickhouse AGENTOBS_CH_ADDRS=127.0.0.1:8123 \
AGENTOBS_CH_PASSWORD=agentobs ./bin/agentobs --addr=:8787 --otlp-addr=:4320
./scripts/e2e.sh http://localhost:8787     # 同一份 80 项断言
```

或手动：

```bash
./bin/agentobs --addr=:8686 --otlp-addr=:4318 &
./bin/sim -url http://localhost:8686 -rate 10 -backfill 3h
```

接一个真实的 SDK（改个 endpoint 就行）：

```bash
# Python / Java / .NET 默认走 gRPC
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4317
# Go / Node 走 HTTP protobuf
export OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318
export OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf
```

推一条真实链路（OTLP/HTTP JSON）：

```bash
curl -s localhost:4318/v1/traces -H 'Content-Type: application/json' -d @examples/trace.json
```

自检（走真实 protobuf + gzip + gRPC）：

```bash
curl -sX POST localhost:8686/api/v1/ingest/selftest | jq '.ok, .total'
python3 scripts/otel-conformance.py      # 独立一致性测试（12 项）
```

---

## 2. 三个视角

| 视角 | 首页 | 回答什么问题 | 导航 |
|---|---|---|---|
| **开发 Dev** | 链路 | 这一次为什么答错/慢/贵？改 Prompt 有没有变好？ | 链路 · 会话 · 话题 · 评估 · 实验 · Prompt |
| **运维 Ops** | 概览 | 现在健不健康？哪里在炸？影响多少人？ | 概览 · 链路 · 问题 · 会话 · 话题 · 评估 |
| **平台 Platform** | 管道 | 管道扛得住吗？谁在烧钱？数据合规吗？ | 管道 · 资产目录 · 存储 · 成本 · 审计 |

角色：`admin` > `platform` > `ops` > `dev`。`dev` 默认只能看自己团队的 trace；导出与配置修改受控并写审计。

---

## 3. 交互（对齐 Datadog / Dynatrace）

- **⌘K 命令面板**：跳页面、套用筛选条件、直接跳到 trace；`/` 聚焦查询，`g o/t/p` 快速跳转，`?` 帮助
- **链路页**：可移除/可排除的筛选 chips、facet 搜索与 **OUTLIERS** 分区（Alt+点击排除）、
  点击表头排序、**列自定义**（自动保存）、**保存视图**、**LIVE 实时流**（3s）、
  时间直方图**拖选缩放**、**分组分析 / Top List**（1–2 维 + 任意指标）、**CSV 导出**（审计）
- **链路详情**：span 树**折叠/展开**、链路内**搜索**、瀑布图**放大/缩小/适应**、
  span **深链**（`?span=`）、复制 span JSON、关键路径与瓶颈标记
- **概览**：图表**点击下钻**到对应时间窗、图例点击隐藏、**SLO 与错误预算**卡、数据新鲜度指示
- 全局：骨架屏加载、面包屑、自动刷新、空状态引导

## 4. 功能对照（Datadog / Dynatrace → AgentObs）

| 能力 | Datadog / Dynatrace | 本仓库 |
|---|---|---|
| 链路列表（prompt-response 对） | Agent Observability > Traces | `/traces` + facet 面板 |
| 统一查询语法 | `service:x @attr:>=20 -"y"` | 自研解析器（字段/短语/否定/比较），见 `internal/query` |
| 瀑布图 / PurePath | Flame graph / PurePath | 自绘 SVG 瀑布，self-time 着色 + 关键路径 + 瓶颈标记 |
| Span 详情侧栏 | Overview / Input-Output / Errors / Evaluations | 同名四个 tab，另加 Events / Attributes |
| 开箱运维看板 | Operational Insights | 概览页 6 KPI + 6 图表 + 问题卡 |
| 话题聚类 | Patterns | 规则分类器（可替换为 embedding），两层意图树 |
| 自动诊断 | Insights / Davis Problems | 规则引擎产出「根因/影响/证据/建议」 |
| 在线评估 | Managed evaluators + LLM-judge | ✅ 规则型 6 个 + LLM judge 2 个（quality / hallucination），采样 worker + 分数落库 + 页面 |
| 离线实验 | Offline Experiments | 数据集/实验表结构 + API 占位 |
| Prompt 管理 | Prompt Management | 版本表 + 链路关联字段 |
| 成本 | 按 span 计费 | 价目表 + 模型/Agent/租户三向分摊 |
| SLO / 告警 | Monitors / SLO | 告警规则表 + 问题状态机（open/ack） |
| 敏感数据 | Sensitive Data Scanner | 采集端正则脱敏（邮箱/手机/身份证/银行卡/API Key/JWT） |
| 审计 | Audit Trail | `audit_log` + 平台页 |
| 多租户 | Org/Team | `tenant` 列 + 租户配额表 |
| 查询语言 | DQL / `AND OR () *` | `AND`/`OR`/括号/`-`/通配符/数值比较/短语；同字段 OR 走 `IN` 快路径 |
| 告警 | Dynatrace alerting profile / Datadog monitors | 规则（5 种指标）+ 窗口/持续时间 + 通道（webhook/企微/钉钉）+ 静默/维护窗口 + Ack/Close |
| SLO / 错误预算 | Dynatrace SLO app / Datadog SLO | 概览页 SLO 卡（可用性、预算、燃尽率） |

> 完整三方对照（含 Dynatrace 的 Grail/DQL、Smartscape、Davis、fieldsets）见
> **`docs/07-competitive-gap.md`**，其中列出了 P0/P1/P2 差距与本次改动。

---

## 5. 架构

```
                ┌──────────── 采集 ────────────┐
Agent/SDK ──OTLP/HTTP──►  agentobs-ingest (无状态, HPA)
curl/自研 ──JSON──────►        │
                               ├─ 校验/脱敏/成本/内容采样
                               └─► Kafka(agentobs.spans, zstd)
                                         │
                                 agentobs-writer (消费)
                                         │ 批量异步写
                                         ▼
              ClickHouse 集群 (ReplicatedMergeTree, 30d TTL → 对象存储)
                                         │
                                 agentobs-query (无状态, HPA)
                                         │
                                    Web UI / REST / LDAP
```

本地形态：`--role=all --storage=sqlite --bus=memory`，**同一份代码、同一套接口**。

目录：

```
cmd/agentobs        服务入口（all/ingest/query/writer 四角色）
cmd/sim             合成流量 + 压测
internal/api        HTTP 路由、中间件、RBAC、LDAP
internal/ingest     分片队列、批处理、背压、spool、OTLP 解析、脱敏
internal/store      存储接口 + SQLite 实现（ClickHouse 同构）
internal/query      查询语言解析
internal/analyzer   自动诊断规则引擎
internal/cost       模型价目表与成本计算
web/static          内嵌 UI（原生 JS + SVG，无构建链）
internal/store/clickhouse/schema
                     建表 DDL（随二进制内嵌，单节点自动建表）
deploy/helm         K8s chart（ingest/query/writer 三 Deployment）
```

---

## 6. 生产部署

```bash
# 1) ClickHouse 建表
clickhouse-client --queries-file internal/store/clickhouse/schema/cluster.sql

# 2) 渲染三个角色的配置
cp config.example.yaml config.yaml   # 修改 storage=clickhouse, bus=kafka

# 3) K8s
helm upgrade --install agentobs deploy/helm/agentobs \
  -f deploy/helm/agentobs/values.yaml \
  --set kafka.brokers[0]=kafka-0:9092 \
  --set clickhouse.addrs[0]=clickhouse-0:8123
```

Helm 会分别创建 `ingest`（HPA，暴露 4318）、`query`（HPA，暴露 8686 + Ingress）、`writer`
三个 Deployment，同一镜像不同 `--role`。

无 K8s 时：Docker（`Dockerfile` / `deploy/compose/`）或直接用 `scripts/serve.sh` 守护二进制。

---

## 7. 容量（30 天留存）

单 span 元数据压缩后约 180B；内容字段只保留采样链路（默认 5%，7 天）。

| 档位 | span/s | ClickHouse | Kafka | ingest | query |
|---|---|---|---|---|---|
| 中 | 10k | 4 节点 | 3 broker / 48 分区 | 2 | 2 |
| 大 | 50k | 12 节点 | 5 / 96 | 4 | 3 |
| 超大 | 100k | 18 节点 | 9 / 192 | 8 | 4 |

详见 `docs/04-capacity-and-operations.md`。

---

## 7.5 评估（Judge）

```bash
# 本地验证：mock judge，不调用外部模型
cat > .judge.env <<'EOF'
AGENTOBS_JUDGE_MOCK=1
AGENTOBS_EVAL_LOOKBACK_MIN=1440
EOF
chmod 600 .judge.env

# 接真实模型（任何 OpenAI 兼容端点）
cat > .judge.env <<'EOF'
AGENTOBS_JUDGE_BASE_URL=https://opencode.ai/zen/go/v1
AGENTOBS_JUDGE_MODEL=deepseek-v4-flash
AGENTOBS_JUDGE_API_KEY=sk-...
EOF
```

评估器：`truncated` / `empty_answer` / `tool_failure` / `tool_args_invalid` / `pii_leak` /
`latency`（规则）+ `quality` / `hallucination`（LLM judge，需模型）。
采样 worker 每 60s 取未评估链路，预算按天封顶；分数写入 `eval_scores`，
页面与链路 Evaluations tab 直接展示。

## 8. 关键设计决定

1. **接入永不阻塞**：队列满 → 落盘 spool → 后台回放；限流返回 429。观测系统抖动不能传导给 Agent。
2. **三层数据**：元数据 30 天（CH 列存 + TTL）、内容 7 天（列级 TTL 后转对象存储）、错误链路 100% 保留。
3. **预聚合优先**：仪表盘读 `metrics_1m` 物化视图，明细只服务下钻。
4. **单写多读**：SQLite 模式单写连接 + N 读连接；ClickHouse 模式异步批量写。
5. **UI 零构建**：`go:embed` 内嵌，内网无 npm 也能交付。

---

## 8. 当前状态（诚实说明）

| 模块 | 状态 |
|---|---|
| 接入 / 存储 / 查询 / 三视角 UI / 诊断 / 脱敏 / 审计 / 压测 | ✅ 可运行，本地已验证 |
| SQLite 驱动 | ✅ 完整实现 + 单测 |
| ClickHouse 驱动 | ✅ 完整实现（`internal/store/clickhouse`）：写入 / 明细 / 4 个 rollup 聚合 / SLO / 分析 / 告警 CRUD；单机 CK **26.4** 上 E2E 58 项 + UI smoke 20 条路由全过（原生 SQLite 同样全过） |
| Kafka 生产/消费 | ⚠️ 配置与拓扑就绪；consumer 待接入（当前 ingest→CH 直写，async_insert 削峰） |
| 在线评估 worker / 离线实验执行器 | ⚠️ 数据结构与 API 就绪，执行器待实现 |
| LDAP 登录 | ✅ 已实现（含角色映射），需真实目录联调 |

Roadmap 与接口约定见 `docs/06-roadmap.md`。

---

## 10. 开发

```bash
make test        # 单测（query/ingest/store）
make bench       # 基准
make vendor      # 生成 vendor/，内网离线构建
make offline     # 使用 vendor 构建
make docker      # 多阶段构建 → distroless 镜像
```

## 文档

- [部署方式梳理](docs/11-deployment.md)（可用形态 / 未实现部分 / 落地路径）
