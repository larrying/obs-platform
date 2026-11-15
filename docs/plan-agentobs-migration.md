# 方案：agentobs 迁入 obs-platform（待审）

状态：**待 reviewer 审查**。作者自评为「修正版」，需外部质疑。

## 1. 背景与约束

- obs-platform：统一可观测平台，本体是「查询路由器 + 归一化层」。数据源现状：指标在 Prometheus（exporter 采集），链路在 SkyWalking（未来迁 OTel，并行期），日志在 Doris + ES 双写。
- 新项目后端：**0 行**（只有 Vite+React 前端 8 页 + mock 数据层）。
- agentobs：本地已有 Go 后端 **20,235 行**，26 张表，1.99GB / 292.7 万 span / 42.9 万 trace；依赖干净（modernc sqlite 纯 Go、grpc、otlp、ldap）。
- 人力：1 人。时间尺度：按周计。

## 2. 待审的核心主张

1. agentobs 适合做 obs-platform 的「local 引擎」，不适合做「查询层」。
2. **不应先迁**：应先把它当 remote 源挂进来（O0），等 source 维度与实体层落地后再迁代码（O1）。
3. **应砍掉 agentobs 的 6.9k 行 `/api/v1`**（占 34%），因为它服务的是旧前端 JSON 形状，迁移后只有兼容价值。
4. 本地引擎的必要性只有两条：Agent/LLM 数据无归宿；SW→OTel 过渡期双写对比。不需要自建 TSDB。
5. 迁入前 3 个硬前置：唯一键与 rollup key 加 source；`metrics_1m` 改名 `span_metrics_1m`；Store 接口冻结在 local 语义。

## 3. 四方案对比（作者结论：先 O0 后 O1）

| 方案 | 内容 | 工期 | 可回滚 |
|---|---|---|---|
| O0 | agentobs 当 remote 源，BFF 代理其 /api/v1 | 3–5 天 | 完全可逆 |
| O1 | 迁 ingest+store+model（约 11k 行），砍 v1 API | 5–7 天 + 2 天数据 | 中 |
| O2 | 全迁 20k 行 + /api/v1 兼容层（作者上一轮建议，已撤回） | 10–14 天 | 低 |
| O3 | 全迁 + 立刻上 ClickHouse | +2–3 周 | 很低 |

## 4. 推荐排期（修正版）

| 阶段 | 动作 | 工期 | 目的 |
|---|---|---|---|
| S0 | O0：agentobs 作为 remote 源接进 BFF，Agent 页用真实 API | 3–5 天 | 可回滚地验证 DataSource.origin=remote 抽象 |
| S1 | M1 联邦：Prom + SW + Doris/ES，只打通「服务详情」 | 1.5–2 周 | 产品主线（覆盖面最大） |
| S2 | M2 实体归一化 canonical service + source 维度 | 1 周 | 避免迁两次 |
| S3 | O1：迁 ingest+store+model，砍 v1 API，数据迁移对账 | 1 周 + 2 天 | 一个后端 |
| S4 | M3 OTel trace 落库（复用迁入的 ingest） | 1 周 | 过渡期双写 |

## 5. 作者已知的不确定点（希望被检验）

- agentobs 的 `/api/v1` 与 `:4317` 是否仍有外部消费者（决定 O1 能否砍 API）。
- 1.99GB 历史数据是否必须保留（若只是演示数据可重灌，省 2 天）。
- SQLite 在 OTel 全量 trace 下的容量上限（是否迁完立刻要 CH）。
- 20k 行只有 12 个测试文件，迁入后测试债如何兜。
- O0 期间会不会形成「两套后端永久并存」的组织惯性。
