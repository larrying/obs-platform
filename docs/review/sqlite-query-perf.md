# SQLite 链路查询优化（LLM 24h 超时）

## 现象

内部测试环境使用默认 SQLite（`data/obs.db`），AI 可观测 → LLM 链路按最近 24h 查询超时。
本地用 20 万 traces / 40 万 spans（横跨 30 天）和 28 万 traces / 57 万 spans（24h 内）两套造数做了基准。

## 根因（读代码 + EXPLAIN QUERY PLAN + 计时确认）

1. **时间窗只有 start_ms 索引，没有 end_ms**。链路重叠窗口条件是 `end_ms >= from AND start_ms <= to`，
   规划器走 `ix_traces_start` 只能把上界当范围，`end_ms >= from` 只能在回表后过滤：
   数据库历史越长，24h 查询扫描越多。已有 `ix_traces_namespace(namespace,start_ms)` 等索引都以 start_ms 收尾。
2. **`kind:llm` 每个 trace 一次 spans 关联 EXISTS**，没有 `(trace_id,tenant,kind,start_ms)` 复合索引；
   且关联子查询没有带 tenant。新链路还要两次按 trace_id 查 preview（先扫该 trace 所有 span 再排序）。
3. **链路 facets 是 `SELECT ... FROM traces WHERE ... LIMIT 200000` 拉回 Go 聚合**：
   - 超过 20 万条后的分面计数静默缺失；
   - 路由壳层为了给“默认命名空间”取一个值，每次页面加载都会拉 8 个维度的全量分面
     （`/api/v1/facets?from=24h&scope=trace&raw=1&query=kind:llm`），即使页面只要 namespace。
4. 若按维度分别跑 SQL GROUP BY，会全表扫 8 遍，实测 24h 14 万条 LLM 链路 facets 3.3s。

## 本次修改

- `traces` 新增 `kind_mask` 位图（llm=1 tool=2 agent=4 chain=8 retriever=16 embedding=32 other=64），
  ingest/upsert 时与 spans 同步累加；老库首次 Open 按 spans.kind 回填一次（`meta.trace_kind_mask_v1`）。
- 新索引：
  - `spans`: `ix_spans_trace_kind(trace_id,tenant,kind,start_ms DESC)`、`ix_spans_trace_tool(trace_id,tenant,tool_name,start_ms DESC)`
  - `traces`: `end_ms` 族（`ix_traces_end`、`ix_traces_namespace_end`、`ix_traces_service_end`、`ix_traces_status_end`）
  - 部分索引：`ix_traces_llm_ns_end(namespace,end_ms) WHERE (kind_mask & 1) <> 0`、
    `ix_traces_llm_end(end_ms) WHERE (kind_mask & 1) <> 0`
- `whereTraces` / `expr.go`：已知 kind 用 `kind_mask & N`（可命中部分索引），未知 kind 才回退 EXISTS；
  text/attr/tool EXISTS 以及 ListTraces 的两个 preview 子查询强制走 `ix_spans_trace_*` 并带 `tenant=traces.tenant`。
- `TracesFacetsFields`：
  - 新增 Store 接口方法和 GET `/api/v1/facets?scope=trace&fields=...`；
  - 壳层默认命名空间请求只带 `fields=namespace`，不再白算 7 个维度；
  - 多字段走**一次顺序扫描 + Go 聚合**（没有 20 万条截断），单字段仍走 SQL 聚合；
  - Doris 后端同签名实现，保留其原有支持字段集合。
- 兼容：旧库/新库均可用；首次启动多花的是一次性回填/建索引。

## 实测（本机/合成数据，非内部生产数据）

- 30 天数据（20 万 traces / 40 万 spans，24h 命中 6667 条）：
  - `ListTraces`（含 preview，limit 50）：**88–102 ms**
  - facets 单维 namespace：**12–15 ms**；全 8 维：**34–35 ms**
  - 首次 Open 回填 + 建索引：**7.2 s**（一次性）
- 24h 内 14.3 万 LLM 链路 / 28.5 万 traces：
  - facets 全 8 维：**3.3 s → 0.80–0.85 s**
  - 全部链路 facets：**4.9 s → 1.2–1.3 s**
- 回归：`./scripts/check.sh --changed --fresh` 失败 0（6 个 UI 套件）、`api-ui-consumer 91/91`。
  新增单测：`TestTraceKindMaskAndFacetsFields`、`TestTraceKindMaskMigrationBackfill`、`TestTraceFacetFieldsFromQuery`。

## 如果内网仍慢

1. 先看数据规模：`SELECT COUNT(*) FROM traces WHERE end_ms>=... AND start_ms<=...`；SQLite 精确 COUNT 本身在百万级/24h 也会到秒级。
2. 确认新版本已启动且 `ix_traces_llm_end`/`kind_mask` 已建：`sqlite3 data/obs.db ".schema traces"`。
3. 首次迁移会阻塞启动几秒到几十秒（与历史 spans 数成正比），建议升级窗口在低峰执行并预留磁盘空间（新索引会增大 DB 文件）。
4. 进一步方向（本次未做）：动态缩短默认保留期/按时间清理旧 traces；对大租户按时间归档；避免首页每次都做精确 COUNT（可用近似/延迟统计）。
