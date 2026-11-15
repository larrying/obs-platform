# 状态与 Roadmap

## 已完成（本地已验证）

| 模块 | 证明 |
|---|---|
| OTLP/HTTP + 原生 JSON 接入 | `internal/ingest/otlp_test.go`、`curl examples/trace.json` |
| 背压 / 限流 / 磁盘 spool / 幂等写入 | `internal/ingest/pipeline.go`、`InsertSpans` 唯一索引 |
| 查询语言 | `internal/query/parser_test.go` |
| SQLite 存储（span/trace/session/问题/审计） | `internal/store/sqlite/sqlite_test.go` |
| 三视角 UI（概览/链路/瀑布/会话/话题/问题/平台/审计） | `web/static`（浏览器实机截图验证） |
| 自动诊断（6 条规则） | `internal/analyzer`，本地灌流量后可见问题卡 |
| PII 脱敏 | `internal/ingest` 正则规则 + 单测 |
| LDAP 认证 + 角色映射 | `internal/api/auth.go`（需真实目录联调） |
| Prometheus 指标 / 健康检查 | `/metrics` `/healthz` `/readyz` |
| Docker / Helm / CH 表结构 | `Dockerfile` `deploy/` |

## 待接入（接口已定，按此实现即可）

### 1. ClickHouse 驱动（最高优先级）

实现 `store.Store`（`internal/store/clickhouse/`），与 SQLite 同构。差异点只有三处：

| 能力 | SQLite | ClickHouse |
|---|---|---|
| 时间分桶 | `(start_ms/?)*?` | `toStartOfInterval(toDateTime(start_ms/1000), INTERVAL ? SECOND)` |
| 分位数 | 窗口函数 `ROW_NUMBER()` | `quantile(0.95)(duration_ms)` |
| 写入 | 事务批量 INSERT | `INSERT ... FORMAT JSONEachRow` + `async_insert=1` |

建议：
- 明细查询走 `spans_all`（Distributed），仪表盘走 `metrics_1m`（物化视图）。
- 用 `SETTINGS max_execution_time=10, max_threads=8` 防止慢查询拖垮集群。
- 写入幂等由 `ReplacingMergeTree` + 查询期 `FINAL`/`uniq` 保证。

### 2. Kafka 生产/消费

- 生产者（ingest）：`segmentio/kafka-go` 或 `franz-go`；按 `trace_id` 做 key 保证同链路同分区。
- 消费者（writer）：消费组 `agentobs-writer`，批量 5000 条或 1s，写 CH。
- 位点提交在 CH 写入成功之后（至少一次），依赖 `ReplacingMergeTree` 去重。

### 3. 评估 worker

- 在线：按采样率拉取 span → 调用 Judge（外部 LLM HTTP API）→ 写 `eval_scores`。
- 离线：数据集 + 任务函数 + 评估器 → `experiments` 表，对比指标。
- 复用 `Evaluator` 定义（`internal/api/platform.go`）。

### 4. 其他

- 对象存储归档 worker（7 天后的内容字段 → Parquet → OSS/S3）
- 告警通知渠道（Webhook / 企业微信 / 邮件）
- SLO 与错误预算页面
- 分页 keyset 化（避免深翻页 `OFFSET`）
- 多租户配额强制（ingest 层按 tenant 限流）

## 接口兼容约定

- `store.Store` 的方法签名不再变更；新增能力用新方法 + 默认实现。
- API 响应保持向后兼容：只加字段，不改名。
- UI 只依赖 REST，不依赖具体存储。

---

## 附：三轮 review 发现并修复的问题（2026-11-05）

### 第一轮：静态审查（架构 / 内存 / 正确性）

| # | 问题 | 影响 | 修复 |
|---|---|---|---|
| 1 | SQLite `cache_size` 按**每连接**生效，读池 8 × 128MB | 实测 RSS 1.27GB，被 OOM Kill | 写 32MB / 读 2–16MB，读连接 4 个，`temp_store=FILE` |
| 2 | 仪表盘用窗口函数扫全量 spans | 3h 查询 12s、内存尖峰 | 新增 `metrics_1m` / `tool_1m` 预聚合 + 16 桶直方图分位数，查询 30ms |
| 3 | Overview 把 `SUM(input_tokens)` 扫进 `Tokens` 两次 | Token 数被输出值覆盖 | 分开扫描后相加 |
| 4 | `agent` 不在预聚合维度里 | 资产目录页退化为全表扫描（4.8s） | 加入 rollup key + 迁移（v2） |
| 5 | 无留存清理 | 数据只增不减 | `Prune()` 分批清理内容列/元数据 + 每小时执行 |
| 6 | 无查询超时 | 慢查询可长期占用连接 | 25s 中间件超时 + UI 25s abort |

### 第二轮：API / 数据正确性 E2E

| # | 问题 | 影响 | 修复 |
|---|---|---|---|
| 7 | `-status:error` 被当作全文排除 | 分区校验不成立（4687+60001≠60001） | `Filter.Exclude` 字段级否定，raw/rollup 两条路径都支持 |
| 8 | self-time 用「父耗时 − 子耗时之和」 | 子 span 并行/重叠时出现负值、总和大于父耗时 | 改为子区间**并集**裁剪，恒 ≤ 父耗时 |
| 9 | 会话按 `start_ms` 过滤 | 长会话在窗口内「消失」（sessions=0） | 改为区间重叠语义 `end_ms>=from AND start_ms<=to` |
| 10 | 工具 breakdown 少返回一列 | 工具健康度面板空白 | 补 tokens 列 |
| 11 | 分析器在流量骤降时误报「成本暴涨 1916%」 | 假告警 | 要求双窗口 ≥20 trace 且流量不低于 50% |
| 12 | 模拟器父子时间不嵌套 | 数据本身不满足树约束 | `chain.plan` 包住其 LLM 子调用 |

### 第三轮：部署 / 运行时 E2E

| # | 问题 | 影响 | 修复 |
|---|---|---|---|
| 13 | `/healthz`、`/readyz`、`/metrics` 被鉴权拦截 | K8s 探针失败 → Pod 反复重启 | 探针与指标始终放行 |
| 14 | `bootstrap_admin_token` 没有环境变量入口 | 无法在容器里配置 | 新增 `AGENTOBS_BOOTSTRAP_ADMIN_TOKEN` |
| 15 | 多个 supervisor 叠加 | 端口冲突、2s 一次崩溃循环（实测 263 次） | `flock` 单实例 + 指数退避 + 启动失败返回非 0 |
| 16 | 批量导入后仪表盘少算 | 新建数据集首屏数字偏小 | 查询时 `ensureRollup()` 同步补齐（互斥，防击穿） |
| 17 | 时间框选后 `to` 未进 URL | 切页丢失自定义区间 | URL 保留 `to` + 下拉显示「自定义时间段」 |
| 18 | ingest 请求写审计日志 | 高吞吐下写放大 | 审计排除 `/api/v1/ingest` 与 `/v1/*` |

### 验证结果（本机 2C3G，35 万 span）

```
API 契约 30 项 / 错误路径 3 项 / 数据正确性 8 项 / 延迟 6 项
写入与幂等 2 项 / 并发 60 请求 / 内存 / 13 个页面渲染
→ 63 项全部通过

overview(3h)  30ms      series(3h)   15ms      facets(3h)  30ms
catalog(3h)   66ms      traces(3h)   10ms      30d 查询     <100ms
常驻内存      约 150MB（200 次连续查询后）
```

复现命令：`make demo && make e2e`

---

## 附二：界面/性能第二轮（2026-11-05 下午）

### 界面（对齐 Datadog/Dynatrace 的交互范式）

| 新增 | 说明 |
|---|---|
| ⌘K 命令面板 | 跳页面 / 套用 facet / 直接打开 trace；`/` 聚焦查询、`g o/t/p` 跳转、`?` 帮助 |
| 面包屑 + 筛选 chips | 条件可移除、可一键切换为排除（`-`） |
| Facet 搜索 / OUTLIERS / 排除 | Alt+点击排除；每个维度按“去掉自身条件”计算，不再自过滤 |
| 表头排序 / 列自定义 / 保存视图 | 列选择与视图存 localStorage |
| LIVE 实时流 | 3 秒轮询最近 5 分钟，前端增量替换 |
| 分组分析 / Top List | 1–2 维分组 + 6 种指标，带占比条与错误率热力 |
| 直方图拖选缩放 | 框选时间窗、点选单桶、一键退出缩放 |
| CSV 导出 | 后端流式导出并写审计 |
| 瀑布图折叠/搜索/缩放/深链 | `?span=` 深链、复制 span JSON、关键路径与瓶颈 |
| SLO 与错误预算卡 | 可用性 / 预算剩余 / 1h 燃尽率 |
| 骨架屏、数据新鲜度 | 首屏不再白屏；显示 rollup 延迟 |

### 本轮修复的正确性/性能问题

| # | 问题 | 影响 | 修复 |
|---|---|---|---|
| 21 | rollup 每次都用 MIN(start_ms) 回退水位 | 每 15s 重算全部历史，CPU 64% | 记录 min_seen，仅新出现更早数据时回退 |
| 22 | 缺口检测两侧边界不一致（原始 from vs 取整分钟） | **每个窗口的边界分钟都被判为缺口** → 永远走 raw 全表扫描 | 两侧统一 floorMinute |
| 23 | 无新流量时尾部检查以 wall-clock 比较 | 空闲后误判 rollup 不完整 | 以“最后一条 span”为尾部基准 |
| 24 | hasRollup 无缓存 | 一次页面渲染重复 EXCEPT 扫描 | 5s 覆盖缓存 |
| 25 | Facet 自过滤 | `status:error` 下 status facet 只剩一个值 | 每维度去掉自身条件 |
| 26 | Facet 矩阵 8×8 查询放大 | facets 26s | 新增单维度 `Facet()` |
| 27 | raw 回退仍用窗口函数 | 6h/30d 查询 20s+ | 全部改为 16 桶直方图单遍扫描 |
| 28 | 请求内做 60 分钟 rollup | 首屏 20s+ | 请求只补 2 分钟尾部；缺口交给后台 |

### 结果

```
overview 6h   16.2s -> 165ms      facets 6h   26s -> 85ms
overview 1h   4.2s  -> 24ms       overview 30d 2.2s -> 15ms
rollup vs raw 偏差 < 0.5%（E2E 断言）
E2E: 70 项全部通过（含命令面板、CSV、SLO、rollup 一致性）
```

### 仍缺的 P0（下一轮必须先做）

1. 查询语言 `OR` / 括号 / 通配符（当前只有隐式 AND 与否定）
2. 告警通知渠道 + 静默 + 维护窗口
3. SLO 的创建/编辑（当前只有只读卡）
4. ClickHouse 驱动 + Kafka 消费（生产必经）

---

## 附三：P0 收口（2026-11-05 晚）

### 查询语言（补 OR / 括号 / 通配符）

- 词法 + 递归下降：`or := and ("OR" and)*`，`and := unary ("AND"? unary)*`，`unary := "-" unary | "(" or ")" | term`
- 通配符 `service:cs-*`、数值比较 `duration:>3000`、短语 `name:"退款 申请"`
- **同字段 OR 自动降为 IN**（`(service:a OR service:b)`），仍走预聚合：3h 概览 2.2s → **60ms**
- 跨字段 OR / NOT / 通配 走谓词树；trace 查询里 span-only 字段（kind/tool/prompt）用 `EXISTS` 子查询
- Facet 会从谓词树里去掉自身维度（`ExprWithout`），保持“不自过滤”

### 告警 + 通道 + 静默 / 维护窗口

| 能力 | 实现 |
|---|---|
| 规则 | `error_rate / p95_latency / cost / tool_error_rate / requests`，窗口 + 持续时间 + 范围（service/model/tool） |
| 状态机 | 持续 breach → firing；恢复 → closed；已触发只刷新值不重复通知 |
| 通道 | webhook / 企业微信 / 钉钉；测试按钮；记录 last_sent / last_error |
| 静默 | matcher（severity/rule/service/tenant）+ 时间窗；窗口内告警照常记录但标记 `silenced`，不发通知 |
| 事件 | ack / close；列表按状态过滤 |
| 评估 | 引擎每 30s 一次；`POST /api/v1/alerts/eval` 可手动触发（测试用） |

### 验证

- 单测：OR 分区、括号优先级、通配、否定、数值、错误输入
- E2E 新增第 9b/9c 节：规则触发 → 静默抑制 → ack；OR 分区精确（`a+b=c`）、通配命中、否定分区精确
- 端到端实测：webhook 收到 payload、静默后 `hook 条数不变`、`silenced=true`

---

## 附四：ClickHouse 驱动（已完成）

- 新增 `internal/store/clickhouse`（~1,400 行），实现完整 `store.Store`
- 读取全部走物化视图：`metrics_1m` / `tool_1m` / `trace_1m` / `sessions_1m`
- 写路径：`INSERT ... FORMAT JSONEachRow` + `async_insert=1, wait_for_async_insert=1`
- `spans` 使用 `ReplacingMergeTree(ingested_ms)`，主键含 `(tenant, trace_id, span_id)`，
  重复投递天然去重；`by_time` projection 加速时间范围扫描
- 告警 / 静默 / 审计 / 问题：`ReplacingMergeTree` + `FINAL` 读

### E2E 在 CH 上暴露并修复的问题

| # | 问题 | 修复 |
|---|---|---|
| 29 | **过滤语义错误**：先过滤 span 再按 trace 聚合，导致 `-status:error` 把错误 trace 的正常 span 也算进去 | 改为按 trace 聚合后 **HAVING** 过滤（把 leaf 编译到 `error_count` / `has(models,..)` / `last_ms-first_ms` 等聚合表达式） |
| 30 | `Int64/UInt64` 在 `JSONEachRow` 中被序列化为字符串 | 统一 `rawInt` 解析（字符串 → int → float 兜底），聚合列显式加别名避免 `sum(plus(...))` 漂移 |
| 31 | `DateTime` 同样被序列化为字符串 | `toUnixTimestamp(...) AS t` 输出数字时间戳 |
| 32 | 重复投递无法去重（CH 无唯一约束） | `ReplacingMergeTree` + 明细查询 `FINAL` |
| 33 | HAVING 里的通配符被当成等值 | `leafHaving` 支持 `LIKE` 与 `arrayExists` |
| 34 | 给 `ReplacingMergeTree` 加 projection 报错 | 表级 `deduplicate_merge_projection_mode='drop'` |

### 本地验证环境

- `docker run ... clickhouse/clickhouse-server:26.4`（限内存 1.2G + config.d 单文件挂载）
- schema：`deploy/clickhouse/schema-single.sql`
- `AGENTOBS_STORAGE=clickhouse ./bin/agentobs --addr=:8787`
- `./scripts/e2e.sh http://localhost:8787` → **80/80 通过**（含 13 个页面真实渲染）
