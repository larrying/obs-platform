package sqlite

// schemaSQL is the SQLite schema. It implements the store.Store contract
// column-for-column so query code can be shared with the Doris backend.
//
// Design notes:
//   - spans is append-only; rowid table + secondary indexes (time-first
//     access pattern), never WITHOUT ROWID (avoids random insert cost).
//   - traces and sessions are incrementally rolled up during insert, so the
//     list views never aggregate raw spans.
//   - attrs/events are JSON text; previews are truncated at ingest.
const schemaSQL = `
CREATE TABLE IF NOT EXISTS spans (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  tenant        TEXT    NOT NULL DEFAULT 'default',
  env           TEXT    NOT NULL DEFAULT 'prod',
  namespace        TEXT    NOT NULL DEFAULT '',
  team          TEXT    NOT NULL DEFAULT '',
  trace_id      TEXT    NOT NULL,
  span_id       TEXT    NOT NULL,
  parent_id     TEXT    NOT NULL DEFAULT '',
  session_id    TEXT    NOT NULL DEFAULT '',
  user_id       TEXT    NOT NULL DEFAULT '',
  service       TEXT    NOT NULL DEFAULT '',
  agent         TEXT    NOT NULL DEFAULT '',
  agent_id      TEXT    NOT NULL DEFAULT '',
  name          TEXT    NOT NULL DEFAULT '',
  kind          TEXT    NOT NULL DEFAULT 'other',
  span_kind     TEXT    NOT NULL DEFAULT '',
  is_root       INTEGER NOT NULL DEFAULT 0,
  is_entry_point INTEGER NOT NULL DEFAULT 0,
  start_ms      INTEGER NOT NULL,
  end_ms        INTEGER NOT NULL,
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  status        TEXT    NOT NULL DEFAULT 'unset',
  error_type    TEXT    NOT NULL DEFAULT '',
  error_msg     TEXT    NOT NULL DEFAULT '',
  gen_ai_system TEXT    NOT NULL DEFAULT '',
  model         TEXT    NOT NULL DEFAULT '',
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL    NOT NULL DEFAULT 0,
  finish_reason TEXT    NOT NULL DEFAULT '',
  tool_name     TEXT    NOT NULL DEFAULT '',
  prompt_name   TEXT    NOT NULL DEFAULT '',
  prompt_version TEXT   NOT NULL DEFAULT '',
  retry_count   INTEGER NOT NULL DEFAULT 0,
  cache_hit     INTEGER NOT NULL DEFAULT 0,
  attrs         TEXT    NOT NULL DEFAULT '{}',
  input_preview TEXT    NOT NULL DEFAULT '',
  output_preview TEXT   NOT NULL DEFAULT '',
  events        TEXT    NOT NULL DEFAULT '[]',
  ingested_ms   INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_spans_id ON spans(trace_id, span_id);
CREATE INDEX IF NOT EXISTS ix_spans_start     ON spans(start_ms);
CREATE INDEX IF NOT EXISTS ix_spans_namespace   ON spans(namespace, start_ms);
CREATE INDEX IF NOT EXISTS ix_spans_trace     ON spans(trace_id);
CREATE INDEX IF NOT EXISTS ix_spans_trace_start ON spans(trace_id, start_ms);
-- 链路过滤/预览按 trace_id + tenant(+kind/tool) 命中，避免 N 条链路反复扫
-- 全表 kind 索引形成 O(N^2)；键集查询必须覆盖 trace_id/tenant 前缀。
CREATE INDEX IF NOT EXISTS ix_spans_trace_kind ON spans(trace_id, tenant, kind, start_ms DESC);
CREATE INDEX IF NOT EXISTS ix_spans_trace_tool ON spans(trace_id, tenant, tool_name, start_ms DESC);
CREATE INDEX IF NOT EXISTS ix_spans_session   ON spans(session_id);
CREATE INDEX IF NOT EXISTS ix_spans_service   ON spans(service, start_ms);
CREATE INDEX IF NOT EXISTS ix_spans_kind      ON spans(kind, start_ms);
CREATE INDEX IF NOT EXISTS ix_spans_model     ON spans(model, start_ms);
CREATE INDEX IF NOT EXISTS ix_spans_ingested  ON spans(ingested_ms);
-- Partial index: error clustering scans only failing spans, which are a small
-- fraction of the table; without this a 3h TopErrors query full-scans 2M rows.
CREATE INDEX IF NOT EXISTS ix_spans_errors    ON spans(status, start_ms) WHERE status='error';

CREATE TABLE IF NOT EXISTS traces (
  trace_id      TEXT    PRIMARY KEY,
  tenant        TEXT    NOT NULL DEFAULT 'default',
  env           TEXT    NOT NULL DEFAULT 'prod',
  namespace        TEXT    NOT NULL DEFAULT '',
  team          TEXT    NOT NULL DEFAULT '',
  service       TEXT    NOT NULL DEFAULT '',
  agent         TEXT    NOT NULL DEFAULT '',
  agent_id      TEXT    NOT NULL DEFAULT '',
  name          TEXT    NOT NULL DEFAULT '',
  session_id    TEXT    NOT NULL DEFAULT '',
  user_id       TEXT    NOT NULL DEFAULT '',
  start_ms      INTEGER NOT NULL,
  end_ms        INTEGER NOT NULL,
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  span_count    INTEGER NOT NULL DEFAULT 0,
  error_count   INTEGER NOT NULL DEFAULT 0,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL    NOT NULL DEFAULT 0,
  status        TEXT    NOT NULL DEFAULT 'unset',
  models        TEXT    NOT NULL DEFAULT '',
  tools         TEXT    NOT NULL DEFAULT '',
  -- 位掩码：llm=1 tool=2 agent=4 chain=8 retriever=16 embedding=32 other=64。
  -- 链路列表按 kind:llm 过滤时直接命中部分索引，不再对每条 trace 做 EXISTS。
  kind_mask     INTEGER NOT NULL DEFAULT 0,
  is_root       INTEGER NOT NULL DEFAULT 0,
  updated_ms    INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_traces_namespace   ON traces(namespace, start_ms);
CREATE INDEX IF NOT EXISTS ix_traces_start    ON traces(start_ms);
CREATE INDEX IF NOT EXISTS ix_traces_service  ON traces(service, start_ms);
CREATE INDEX IF NOT EXISTS ix_traces_session  ON traces(session_id);
CREATE INDEX IF NOT EXISTS ix_traces_status   ON traces(status, start_ms);
-- 时间窗语义是 end_ms >= from AND start_ms <= to；只有 start_ms 索引时
-- 上界 open（start_ms <= now）会扫完整段历史。end_ms 范围从 from 开始，
-- 24h 查询只扫描最近 24h 的行。
CREATE INDEX IF NOT EXISTS ix_traces_end      ON traces(end_ms);
CREATE INDEX IF NOT EXISTS ix_traces_namespace_end ON traces(namespace, end_ms);
CREATE INDEX IF NOT EXISTS ix_traces_service_end   ON traces(service, end_ms);
CREATE INDEX IF NOT EXISTS ix_traces_status_end    ON traces(status, end_ms);
CREATE INDEX IF NOT EXISTS ix_traces_llm_ns_end ON traces(namespace, end_ms) WHERE (kind_mask & 1) <> 0;
CREATE INDEX IF NOT EXISTS ix_traces_llm_end    ON traces(end_ms) WHERE (kind_mask & 1) <> 0;
-- Hotspot sampling sorts a window by duration; without this it filesorts every
-- trace in the window.
CREATE INDEX IF NOT EXISTS ix_traces_duration ON traces(duration_ms);

-- Error clustering rollup (minute granularity). Raw GROUP BY over error_message
-- costs seconds on millions of spans; the analyzer and root-cause engine need
-- this on every scan.
CREATE TABLE IF NOT EXISTS error_1m (
  bucket_ms INTEGER NOT NULL,
  tenant TEXT, error_type TEXT, error_msg TEXT, service TEXT, tool TEXT,
  cnt INTEGER, first_ms INTEGER, last_ms INTEGER,
  sample_trace TEXT, sample_span TEXT, cost REAL,
  PRIMARY KEY(bucket_ms, tenant, error_type, error_msg, service, tool)
);
CREATE INDEX IF NOT EXISTS ix_error_1m_bucket ON error_1m(bucket_ms);

-- Which minutes the rollup worker has processed (even when empty). Makes the
-- "is this window served by rollups?" check O(minutes) instead of scanning all
-- raw spans again.
CREATE TABLE IF NOT EXISTS rollup_minute (bucket_ms INTEGER PRIMARY KEY);

-- Service → tool/model edges, minute granularity (topology page).
CREATE TABLE IF NOT EXISTS edge_1m (
  bucket_ms INTEGER NOT NULL, tenant TEXT, service TEXT, kind TEXT, target TEXT,
  cnt INTEGER, errors INTEGER, cost REAL,
  PRIMARY KEY(bucket_ms, tenant, service, kind, target)
);
CREATE INDEX IF NOT EXISTS ix_edge_1m_bucket ON edge_1m(bucket_ms);
CREATE INDEX IF NOT EXISTS ix_traces_cost     ON traces(cost_usd);

CREATE TABLE IF NOT EXISTS sessions (
  tenant        TEXT    NOT NULL DEFAULT 'default',
  session_id    TEXT    NOT NULL,
  user_id       TEXT    NOT NULL DEFAULT '',
  agent         TEXT    NOT NULL DEFAULT '',
  start_ms      INTEGER NOT NULL,
  end_ms        INTEGER NOT NULL,
  turns         INTEGER NOT NULL DEFAULT 0,
  traces        INTEGER NOT NULL DEFAULT 0,
  error_count   INTEGER NOT NULL DEFAULT 0,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL    NOT NULL DEFAULT 0,
  satisfaction  REAL    NOT NULL DEFAULT -1,
  updated_ms    INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (tenant, session_id)
);
CREATE INDEX IF NOT EXISTS ix_sessions_start ON sessions(start_ms);

CREATE TABLE IF NOT EXISTS problems (
  id            TEXT PRIMARY KEY,
  tenant        TEXT NOT NULL DEFAULT 'default',
  service       TEXT NOT NULL DEFAULT '',
  title         TEXT NOT NULL,
  severity      TEXT NOT NULL DEFAULT 'warning',
  status        TEXT NOT NULL DEFAULT 'open',
  root_cause    TEXT NOT NULL DEFAULT '',
  impact        TEXT NOT NULL DEFAULT '',
  evidence      TEXT NOT NULL DEFAULT '{}',
  suggestion    TEXT NOT NULL DEFAULT '',
  first_ms      INTEGER NOT NULL,
  last_ms       INTEGER NOT NULL,
  count         INTEGER NOT NULL DEFAULT 0,
  cost_impact   REAL NOT NULL DEFAULT 0,
  assignee      TEXT NOT NULL DEFAULT '',
  category      TEXT NOT NULL DEFAULT '',
  root_entity   TEXT NOT NULL DEFAULT '',
  impacted      TEXT NOT NULL DEFAULT '[]',
  events        TEXT NOT NULL DEFAULT '[]',
  duration_ms   INTEGER NOT NULL DEFAULT 0,
  closed_ms     INTEGER NOT NULL DEFAULT 0,
  frequent      INTEGER NOT NULL DEFAULT 1,
  ignore_until_ms INTEGER NOT NULL DEFAULT 0,
  ignore_reason TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_problems_time ON problems(last_ms);

CREATE TABLE IF NOT EXISTS ai_investigations (
  id TEXT PRIMARY KEY,
  tenant TEXT NOT NULL DEFAULT 'default',
  kind TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'ok',
  verdict TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 0,
  pack_hash TEXT NOT NULL DEFAULT '',
  input_json TEXT NOT NULL DEFAULT '{}',
  output_json TEXT NOT NULL DEFAULT '{}',
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  error TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_ai_created ON ai_investigations(created_ms);

-- 平台自己的模型账单（copilot 问答、评估 judge）。刻意不写进 spans：
-- 那是我们的成本，不是租户流量，混在一起会让租户成本对不上。
CREATE TABLE IF NOT EXISTS ai_token_spend (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms      INTEGER NOT NULL,
  caller     TEXT    NOT NULL DEFAULT '',
  model      TEXT    NOT NULL DEFAULT '',
  tokens_in  INTEGER NOT NULL DEFAULT 0,
  tokens_out INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_ai_spend_ts ON ai_token_spend(ts_ms);

CREATE TABLE IF NOT EXISTS eval_runs (
  id          TEXT PRIMARY KEY,
  tenant      TEXT NOT NULL DEFAULT 'default',
  evaluator   TEXT NOT NULL,
  target      TEXT NOT NULL DEFAULT 'span',
  status      TEXT NOT NULL DEFAULT 'running',
  total       INTEGER NOT NULL DEFAULT 0,
  passed      INTEGER NOT NULL DEFAULT 0,
  avg_score   REAL NOT NULL DEFAULT 0,
  config      TEXT NOT NULL DEFAULT '{}',
  started_ms  INTEGER NOT NULL,
  finished_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alert_deliveries (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  alert_id    TEXT NOT NULL DEFAULT '',
  fingerprint TEXT NOT NULL DEFAULT '',
  event       TEXT NOT NULL DEFAULT '',
  attempt     INTEGER NOT NULL DEFAULT 1,
  code        INTEGER NOT NULL DEFAULT 0,
  error       TEXT NOT NULL DEFAULT '',
  ts_ms       INTEGER NOT NULL,
  payload     TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_delivery_ts ON alert_deliveries(ts_ms);

CREATE TABLE IF NOT EXISTS eval_scores (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id     TEXT NOT NULL,
  trace_id   TEXT NOT NULL DEFAULT '',
  span_id    TEXT NOT NULL DEFAULT '',
  evaluator  TEXT NOT NULL,
  score      REAL NOT NULL DEFAULT 0,
  label      TEXT NOT NULL DEFAULT '',
  reasoning  TEXT NOT NULL DEFAULT '',
  source     TEXT NOT NULL DEFAULT 'judge',
  ts_ms      INTEGER NOT NULL,
  threshold  REAL NOT NULL DEFAULT 0.7,
  service    TEXT NOT NULL DEFAULT '',
  agent      TEXT NOT NULL DEFAULT '',
  model      TEXT NOT NULL DEFAULT '',
  prompt_version TEXT NOT NULL DEFAULT '',
  namespace  TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_scores_trace ON eval_scores(trace_id);
CREATE INDEX IF NOT EXISTS ix_scores_namespace ON eval_scores(namespace, ts_ms);
-- 评分记录页按时间倒序翻页：没有这个索引时 14 万行要做全表排序。
CREATE INDEX IF NOT EXISTS ix_scores_ts ON eval_scores(ts_ms);
CREATE INDEX IF NOT EXISTS ix_scores_evaluator ON eval_scores(evaluator, ts_ms);
CREATE INDEX IF NOT EXISTS ix_scores_run   ON eval_scores(run_id);

CREATE TABLE IF NOT EXISTS prompts (
  name       TEXT NOT NULL,
  version    TEXT NOT NULL,
  tenant     TEXT NOT NULL DEFAULT 'default',
  content    TEXT NOT NULL DEFAULT '',
  model      TEXT NOT NULL DEFAULT '',
  labels     TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (tenant, name, version)
);

CREATE TABLE IF NOT EXISTS datasets (
  id          TEXT PRIMARY KEY,
  tenant      TEXT NOT NULL DEFAULT 'default',
  name        TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  items       INTEGER NOT NULL DEFAULT 0,
  created_ms  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS dataset_items (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  dataset_id  TEXT NOT NULL,
  input       TEXT NOT NULL DEFAULT '',
  expected    TEXT NOT NULL DEFAULT '',
  meta        TEXT NOT NULL DEFAULT '{}',
  source      TEXT NOT NULL DEFAULT 'prod',
  trace_id    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_items_dataset ON dataset_items(dataset_id);

CREATE TABLE IF NOT EXISTS experiments (
  id          TEXT PRIMARY KEY,
  tenant      TEXT NOT NULL DEFAULT 'default',
  dataset_id  TEXT NOT NULL DEFAULT '',
  name        TEXT NOT NULL,
  variant     TEXT NOT NULL DEFAULT '',
  status      TEXT NOT NULL DEFAULT 'running',
  metrics     TEXT NOT NULL DEFAULT '{}',
  created_ms  INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS alert_rules (
  id         TEXT PRIMARY KEY,
  tenant     TEXT NOT NULL DEFAULT 'default',
  name       TEXT NOT NULL,
  expr       TEXT NOT NULL,
  metric     TEXT NOT NULL DEFAULT 'error_rate',
  comparator TEXT NOT NULL DEFAULT '>',
  threshold  REAL NOT NULL DEFAULT 0,
  window_s   INTEGER NOT NULL DEFAULT 300,
  for_s      INTEGER NOT NULL DEFAULT 0,
  severity   TEXT NOT NULL DEFAULT 'warning',
  scope      TEXT NOT NULL DEFAULT '{}',
  channels   TEXT NOT NULL DEFAULT '[]',
  enabled    INTEGER NOT NULL DEFAULT 1,
  channel    TEXT NOT NULL DEFAULT '',
  group_by   TEXT NOT NULL DEFAULT '',
  no_data    TEXT NOT NULL DEFAULT '',
  last_fired_ms INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS alerts (
  id         TEXT PRIMARY KEY,
  rule_id    TEXT NOT NULL DEFAULT '',
  rule_name  TEXT NOT NULL DEFAULT '',
  tenant     TEXT NOT NULL DEFAULT 'default',
  title      TEXT NOT NULL,
  severity   TEXT NOT NULL DEFAULT 'warning',
  status     TEXT NOT NULL DEFAULT 'open',
  value      REAL NOT NULL DEFAULT 0,
  threshold  REAL NOT NULL DEFAULT 0,
  message    TEXT NOT NULL DEFAULT '',
  started_ms INTEGER NOT NULL,
  ended_ms   INTEGER NOT NULL DEFAULT 0,
  silenced   INTEGER NOT NULL DEFAULT 0,
  notified   INTEGER NOT NULL DEFAULT 0,
  grp        TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_alerts_start ON alerts(started_ms);
CREATE INDEX IF NOT EXISTS ix_alerts_status ON alerts(status);

CREATE TABLE IF NOT EXISTS alert_channels (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  type         TEXT NOT NULL DEFAULT 'webhook',
  config       TEXT NOT NULL DEFAULT '{}',
  enabled      INTEGER NOT NULL DEFAULT 1,
  created_ms   INTEGER NOT NULL DEFAULT 0,
  last_sent_ms INTEGER NOT NULL DEFAULT 0,
  last_error   TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS silences (
  id          TEXT PRIMARY KEY,
  matchers    TEXT NOT NULL DEFAULT '{}',
  start_ms    INTEGER NOT NULL,
  end_ms      INTEGER NOT NULL,
  comment     TEXT NOT NULL DEFAULT '',
  creator     TEXT NOT NULL DEFAULT '',
  created_ms  INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS ix_silences_window ON silences(start_ms, end_ms);

CREATE TABLE IF NOT EXISTS api_keys (
  id          TEXT PRIMARY KEY,
  tenant      TEXT NOT NULL DEFAULT 'default',
  name        TEXT NOT NULL,
  prefix      TEXT NOT NULL,
  hash        TEXT NOT NULL,
  role        TEXT NOT NULL DEFAULT 'dev',
  created_ms  INTEGER NOT NULL,
  last_used_ms INTEGER NOT NULL DEFAULT 0,
  revoked     INTEGER NOT NULL DEFAULT 0
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_apikey_hash ON api_keys(hash);

CREATE TABLE IF NOT EXISTS tenants (
  id           TEXT PRIMARY KEY,
  name         TEXT NOT NULL,
  quota_spans_per_sec INTEGER NOT NULL DEFAULT 0,
  retention_days INTEGER NOT NULL DEFAULT 30,
  created_ms   INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  ts_ms   INTEGER NOT NULL,
  user    TEXT NOT NULL DEFAULT '',
  role    TEXT NOT NULL DEFAULT '',
  action  TEXT NOT NULL,
  target  TEXT NOT NULL DEFAULT '',
  detail  TEXT NOT NULL DEFAULT '',
  ip      TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_audit_ts ON audit_log(ts_ms);

CREATE TABLE IF NOT EXISTS meta (
  k TEXT PRIMARY KEY,
  v TEXT NOT NULL DEFAULT ''
);

-- 标签（B2）：一条记录可有多个标签，target_type 决定目标表
-- （trace 对应 traces.trace_id，prompt 对应控制面的 prompt name，
-- dataset 对应 dataset id）。主键就是「同一对象同一标签只有一行」，
-- 重复打标签因此是一条 DO NOTHING 的幂等写，不需要先查后写。
-- 这是新增表，不是 ALTER：老库在下次 Open 时建出来，旧列一字不动。
CREATE TABLE IF NOT EXISTS object_tags (
  target_type TEXT NOT NULL,
  target_id   TEXT NOT NULL,
  tag         TEXT NOT NULL,
  created_ms  INTEGER NOT NULL,
  created_by  TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (target_type, target_id, tag)
);
CREATE INDEX IF NOT EXISTS ix_tags_tag ON object_tags(tag, target_type);
`

// metricsSchema is appended to schemaSQL: it holds the pre-aggregated rollups
// that dashboards read instead of scanning raw spans. This is what keeps
// memory flat and p95 query latency in the low milliseconds.
const metricsSchema = `
CREATE TABLE IF NOT EXISTS metrics_1m (
  bucket_ms  INTEGER NOT NULL,
  tenant     TEXT NOT NULL DEFAULT 'default',
  env        TEXT NOT NULL DEFAULT 'prod',
  namespace     TEXT NOT NULL DEFAULT '',
  service    TEXT NOT NULL DEFAULT '',
  agent      TEXT NOT NULL DEFAULT '',
  kind       TEXT NOT NULL DEFAULT 'other',
  model      TEXT NOT NULL DEFAULT '',
  provider   TEXT NOT NULL DEFAULT '',
  prompt     TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'unset',
  cnt        INTEGER NOT NULL DEFAULT 0,
  errors     INTEGER NOT NULL DEFAULT 0,
  sum_dur    INTEGER NOT NULL DEFAULT 0,
  sum_in     INTEGER NOT NULL DEFAULT 0,
  sum_out    INTEGER NOT NULL DEFAULT 0,
  cost       REAL    NOT NULL DEFAULT 0,
  b0 INTEGER NOT NULL DEFAULT 0,  b1 INTEGER NOT NULL DEFAULT 0,
  b2 INTEGER NOT NULL DEFAULT 0,  b3 INTEGER NOT NULL DEFAULT 0,
  b4 INTEGER NOT NULL DEFAULT 0,  b5 INTEGER NOT NULL DEFAULT 0,
  b6 INTEGER NOT NULL DEFAULT 0,  b7 INTEGER NOT NULL DEFAULT 0,
  b8 INTEGER NOT NULL DEFAULT 0,  b9 INTEGER NOT NULL DEFAULT 0,
  b10 INTEGER NOT NULL DEFAULT 0, b11 INTEGER NOT NULL DEFAULT 0,
  b12 INTEGER NOT NULL DEFAULT 0, b13 INTEGER NOT NULL DEFAULT 0,
  b14 INTEGER NOT NULL DEFAULT 0, b15 INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ms, tenant, env, service, agent, kind, model, provider, prompt, status)
);
CREATE INDEX IF NOT EXISTS ix_m1_time ON metrics_1m(bucket_ms);
CREATE INDEX IF NOT EXISTS ix_m1_service ON metrics_1m(service, bucket_ms);
CREATE INDEX IF NOT EXISTS ix_m1_agent ON metrics_1m(agent, bucket_ms);
CREATE INDEX IF NOT EXISTS ix_m1_model ON metrics_1m(model, bucket_ms);

CREATE TABLE IF NOT EXISTS tool_1m (
  bucket_ms INTEGER NOT NULL,
  tenant    TEXT NOT NULL DEFAULT 'default',
  env       TEXT NOT NULL DEFAULT 'prod',
  tool      TEXT NOT NULL DEFAULT '',
  cnt       INTEGER NOT NULL DEFAULT 0,
  errors    INTEGER NOT NULL DEFAULT 0,
  sum_dur   INTEGER NOT NULL DEFAULT 0,
  cost      REAL    NOT NULL DEFAULT 0,
  b0 INTEGER NOT NULL DEFAULT 0,  b1 INTEGER NOT NULL DEFAULT 0,
  b2 INTEGER NOT NULL DEFAULT 0,  b3 INTEGER NOT NULL DEFAULT 0,
  b4 INTEGER NOT NULL DEFAULT 0,  b5 INTEGER NOT NULL DEFAULT 0,
  b6 INTEGER NOT NULL DEFAULT 0,  b7 INTEGER NOT NULL DEFAULT 0,
  b8 INTEGER NOT NULL DEFAULT 0,  b9 INTEGER NOT NULL DEFAULT 0,
  b10 INTEGER NOT NULL DEFAULT 0, b11 INTEGER NOT NULL DEFAULT 0,
  b12 INTEGER NOT NULL DEFAULT 0, b13 INTEGER NOT NULL DEFAULT 0,
  b14 INTEGER NOT NULL DEFAULT 0, b15 INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ms, tenant, env, tool)
);
CREATE INDEX IF NOT EXISTS ix_tool1_time ON tool_1m(bucket_ms);

-- Trace-level rollup: one row per (minute, tenant, env, service, status).
-- Dashboards use this for request counts / error rate / trace latency so they
-- never scan the traces table.
CREATE TABLE IF NOT EXISTS trace_1m (
  bucket_ms INTEGER NOT NULL,
  tenant    TEXT NOT NULL DEFAULT 'default',
  env       TEXT NOT NULL DEFAULT 'prod',
  namespace    TEXT NOT NULL DEFAULT '',
  service   TEXT NOT NULL DEFAULT '',
  status    TEXT NOT NULL DEFAULT 'unset',
  cnt       INTEGER NOT NULL DEFAULT 0,
  errors    INTEGER NOT NULL DEFAULT 0,
  sum_in    INTEGER NOT NULL DEFAULT 0,
  sum_out   INTEGER NOT NULL DEFAULT 0,
  sum_dur   INTEGER NOT NULL DEFAULT 0,
  cost      REAL    NOT NULL DEFAULT 0,
  b0 INTEGER NOT NULL DEFAULT 0,  b1 INTEGER NOT NULL DEFAULT 0,
  b2 INTEGER NOT NULL DEFAULT 0,  b3 INTEGER NOT NULL DEFAULT 0,
  b4 INTEGER NOT NULL DEFAULT 0,  b5 INTEGER NOT NULL DEFAULT 0,
  b6 INTEGER NOT NULL DEFAULT 0,  b7 INTEGER NOT NULL DEFAULT 0,
  b8 INTEGER NOT NULL DEFAULT 0,  b9 INTEGER NOT NULL DEFAULT 0,
  b10 INTEGER NOT NULL DEFAULT 0, b11 INTEGER NOT NULL DEFAULT 0,
  b12 INTEGER NOT NULL DEFAULT 0, b13 INTEGER NOT NULL DEFAULT 0,
  b14 INTEGER NOT NULL DEFAULT 0, b15 INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ms, tenant, env, service, status)
);
CREATE INDEX IF NOT EXISTS ix_trace1_time ON trace_1m(bucket_ms);

-- APM: persisted trace funnels (definitions; analytics is computed on read).
CREATE TABLE IF NOT EXISTS trace_funnels (
  id            TEXT PRIMARY KEY,
  tenant        TEXT NOT NULL DEFAULT 'default',
  funnel_name   TEXT NOT NULL,
  description   TEXT NOT NULL DEFAULT '',
  tags_json     TEXT NOT NULL DEFAULT '[]',
  steps_json    TEXT NOT NULL DEFAULT '[]',
  version       INTEGER NOT NULL DEFAULT 1,
  created_at_ms INTEGER NOT NULL DEFAULT 0,
  updated_at_ms INTEGER NOT NULL DEFAULT 0,
  created_by    TEXT NOT NULL DEFAULT '',
  updated_by    TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS ix_trace_funnels_tenant_updated ON trace_funnels(tenant, updated_at_ms DESC);

-- APM: minute service-to-service/tool/model dependency rollup (service map).
CREATE TABLE IF NOT EXISTS service_dependency_1m (
  bucket_ms      INTEGER NOT NULL,
  tenant         TEXT NOT NULL DEFAULT 'default',
  env            TEXT NOT NULL DEFAULT 'prod',
  namespace      TEXT NOT NULL DEFAULT '',
  parent_service TEXT NOT NULL DEFAULT '',
  child_service  TEXT NOT NULL DEFAULT '',
  kind           TEXT NOT NULL DEFAULT 'call',
  calls          INTEGER NOT NULL DEFAULT 0,
  errors         INTEGER NOT NULL DEFAULT 0,
  sum_duration_ms INTEGER NOT NULL DEFAULT 0,
  p99_ms         REAL NOT NULL DEFAULT 0,
  updated_ms     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ms, tenant, env, namespace, parent_service, child_service, kind)
);
CREATE INDEX IF NOT EXISTS ix_service_dependency_parent ON service_dependency_1m(tenant, parent_service, bucket_ms);
CREATE INDEX IF NOT EXISTS ix_service_dependency_child  ON service_dependency_1m(tenant, child_service, bucket_ms);

-- APM: minute exception group rollup (exceptions list/count).
CREATE TABLE IF NOT EXISTS exception_groups_1m (
  bucket_ms       INTEGER NOT NULL,
  tenant          TEXT NOT NULL DEFAULT 'default',
  env             TEXT NOT NULL DEFAULT 'prod',
  namespace       TEXT NOT NULL DEFAULT '',
  group_id        TEXT NOT NULL,
  service         TEXT NOT NULL DEFAULT '',
  span_name       TEXT NOT NULL DEFAULT '',
  exception_type  TEXT NOT NULL DEFAULT '',
  exception_message TEXT NOT NULL DEFAULT '',
  count           INTEGER NOT NULL DEFAULT 0,
  first_seen_ms   INTEGER NOT NULL DEFAULT 0,
  last_seen_ms    INTEGER NOT NULL DEFAULT 0,
  sample_trace_id TEXT NOT NULL DEFAULT '',
  sample_span_id  TEXT NOT NULL DEFAULT '',
  sample_error_id TEXT NOT NULL DEFAULT '',
  updated_ms      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (bucket_ms, tenant, env, namespace, group_id)
);
CREATE INDEX IF NOT EXISTS ix_exception_groups_last ON exception_groups_1m(tenant, last_seen_ms DESC);
CREATE INDEX IF NOT EXISTS ix_exception_groups_service ON exception_groups_1m(tenant, service, last_seen_ms DESC);
`
