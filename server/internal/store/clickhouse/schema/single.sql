-- AgentObs ClickHouse schema — single node (dev / validation).
-- Production uses schema.sql (ReplicatedMergeTree + ON CLUSTER).
--
-- Design:
--   * spans is append-only, ordered by (tenant, service, start_ms) for range
--     scans, with a projection ordered by trace_id for trace detail.
--   * dashboards never scan spans: three AggregatingMergeTree rollups are fed
--     by materialized views (1-minute buckets, quantile states for latency).
--   * trace/session lists also come from rollups, so no GROUP BY over raw spans.

CREATE DATABASE IF NOT EXISTS agentobs;

CREATE TABLE IF NOT EXISTS agentobs.spans
(
    tenant          LowCardinality(String) DEFAULT 'default',
    env             LowCardinality(String) DEFAULT 'prod',
    team            LowCardinality(String) DEFAULT '',
    trace_id        String,
    span_id         String,
    parent_id       String DEFAULT '',
    session_id      String DEFAULT '',
    user_id         String DEFAULT '',
    service         LowCardinality(String) DEFAULT '',
    agent           LowCardinality(String) DEFAULT '',
    name            LowCardinality(String) DEFAULT '',
    kind            LowCardinality(String) DEFAULT 'other',
    start_ms        Int64,
    end_ms          Int64,
    duration_ms     Int64,
    status          LowCardinality(String) DEFAULT 'unset',
    error_type      LowCardinality(String) DEFAULT '',
    error_msg       String DEFAULT '',
    gen_ai_system   LowCardinality(String) DEFAULT '',
    model           LowCardinality(String) DEFAULT '',
    input_tokens    Int64 DEFAULT 0,
    output_tokens   Int64 DEFAULT 0,
    cost_usd        Float64 DEFAULT 0,
    finish_reason   LowCardinality(String) DEFAULT '',
    tool_name       LowCardinality(String) DEFAULT '',
    prompt_name     LowCardinality(String) DEFAULT '',
    prompt_version  LowCardinality(String) DEFAULT '',
    retry_count     Int32 DEFAULT 0,
    cache_hit       UInt8 DEFAULT 0,
    attrs           String DEFAULT '{}' CODEC(ZSTD(3)),
    input_preview   String DEFAULT '' CODEC(ZSTD(3)) TTL toDateTime(start_ms / 1000) + INTERVAL 7 DAY,
    output_preview  String DEFAULT '' CODEC(ZSTD(3)) TTL toDateTime(start_ms / 1000) + INTERVAL 7 DAY,
    events          String DEFAULT '[]' CODEC(ZSTD(3)) TTL toDateTime(start_ms / 1000) + INTERVAL 7 DAY,
    ingested_ms     Int64
)
ENGINE = ReplacingMergeTree(ingested_ms)
PARTITION BY toDate(start_ms / 1000)
ORDER BY (tenant, trace_id, span_id)
TTL toDateTime(start_ms / 1000) + INTERVAL 30 DAY
SETTINGS index_granularity = 8192, deduplicate_merge_projection_mode = 'drop';

-- Time-range dashboards/queries use this projection instead of the primary key.
ALTER TABLE agentobs.spans ADD PROJECTION IF NOT EXISTS by_time (
    SELECT * ORDER BY (tenant, service, start_ms, trace_id)
);
ALTER TABLE agentobs.spans MATERIALIZE PROJECTION by_time;

-- ---------------------------------------------------------------------------
-- 1-minute rollups (dashboards read only these)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agentobs.metrics_1m
(
    bucket     DateTime,
    tenant     LowCardinality(String),
    env        LowCardinality(String),
    service    LowCardinality(String),
    agent      LowCardinality(String),
    kind       LowCardinality(String),
    model      LowCardinality(String),
    provider   LowCardinality(String),
    prompt     LowCardinality(String),
    status     LowCardinality(String),
    cnt        SimpleAggregateFunction(sum, UInt64),
    errors     SimpleAggregateFunction(sum, UInt64),
    sum_dur    SimpleAggregateFunction(sum, Int64),
    sum_in     SimpleAggregateFunction(sum, Int64),
    sum_out    SimpleAggregateFunction(sum, Int64),
    cost       SimpleAggregateFunction(sum, Float64),
    dur        AggregateFunction(quantile(0.5), Int64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (tenant, service, agent, kind, model, provider, prompt, status, bucket)
TTL bucket + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS agentobs.metrics_1m_mv TO agentobs.metrics_1m AS
SELECT toStartOfMinute(toDateTime(start_ms / 1000)) AS bucket,
       tenant, env, service, agent, kind, model, gen_ai_system AS provider, prompt_name AS prompt, status,
       count() AS cnt, countIf(status = 'error') AS errors, sum(duration_ms) AS sum_dur,
       sum(input_tokens) AS sum_in, sum(output_tokens) AS sum_out, sum(cost_usd) AS cost,
       quantileState(0.5)(duration_ms) AS dur
FROM agentobs.spans GROUP BY bucket, tenant, env, service, agent, kind, model, provider, prompt, status;

CREATE TABLE IF NOT EXISTS agentobs.tool_1m
(
    bucket   DateTime,
    tenant   LowCardinality(String),
    env      LowCardinality(String),
    tool     LowCardinality(String),
    cnt      SimpleAggregateFunction(sum, UInt64),
    errors   SimpleAggregateFunction(sum, UInt64),
    sum_dur  SimpleAggregateFunction(sum, Int64),
    cost     SimpleAggregateFunction(sum, Float64),
    dur      AggregateFunction(quantile(0.5), Int64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (tenant, env, tool, bucket)
TTL bucket + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS agentobs.tool_1m_mv TO agentobs.tool_1m AS
SELECT toStartOfMinute(toDateTime(start_ms / 1000)) AS bucket, tenant, env, tool_name AS tool,
       count() AS cnt, countIf(status = 'error') AS errors, sum(duration_ms) AS sum_dur,
       sum(cost_usd) AS cost, quantileState(0.5)(duration_ms) AS dur
FROM agentobs.spans WHERE kind = 'tool' AND tool_name <> ''
GROUP BY bucket, tenant, env, tool;

CREATE TABLE IF NOT EXISTS agentobs.trace_1m
(
    bucket   DateTime,
    tenant   LowCardinality(String),
    env      LowCardinality(String),
    service  LowCardinality(String),
    status   LowCardinality(String),
    cnt      SimpleAggregateFunction(sum, UInt64),
    errors   SimpleAggregateFunction(sum, UInt64),
    sum_in   SimpleAggregateFunction(sum, Int64),
    sum_out  SimpleAggregateFunction(sum, Int64),
    cost     SimpleAggregateFunction(sum, Float64),
    dur      AggregateFunction(quantile(0.5), Int64)
)
ENGINE = AggregatingMergeTree
PARTITION BY toDate(bucket)
ORDER BY (tenant, env, service, status, bucket)
TTL bucket + INTERVAL 400 DAY;

-- One row per trace (root span = parent_id ''): trace list comes from here.
CREATE MATERIALIZED VIEW IF NOT EXISTS agentobs.trace_1m_mv TO agentobs.trace_1m AS
SELECT toStartOfMinute(toDateTime(start_ms / 1000)) AS bucket, tenant, env, service, status,
       count() AS cnt, countIf(status = 'error') AS errors,
       sum(input_tokens) AS sum_in, sum(output_tokens) AS sum_out, sum(cost_usd) AS cost,
       quantileState(0.5)(duration_ms) AS dur
FROM agentobs.spans WHERE parent_id = ''
GROUP BY bucket, tenant, env, service, status;

-- Session rollup (multi-turn view)
CREATE TABLE IF NOT EXISTS agentobs.sessions_1m
(
    tenant     LowCardinality(String),
    session_id String,
    user_id    AggregateFunction(any, String),
    agent      AggregateFunction(any, String),
    start_ms   SimpleAggregateFunction(min, Int64),
    end_ms     SimpleAggregateFunction(max, Int64),
    turns      SimpleAggregateFunction(sum, UInt64),
    traces     SimpleAggregateFunction(sum, UInt64),
    errors     SimpleAggregateFunction(sum, UInt64),
    sum_in     SimpleAggregateFunction(sum, Int64),
    sum_out    SimpleAggregateFunction(sum, Int64),
    cost       SimpleAggregateFunction(sum, Float64)
)
ENGINE = AggregatingMergeTree
ORDER BY (tenant, session_id)
TTL toDateTime(start_ms / 1000) + INTERVAL 30 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS agentobs.sessions_1m_mv TO agentobs.sessions_1m AS
SELECT tenant, session_id, anyState(user_id) AS user_id, anyState(agent) AS agent,
       min(start_ms) AS start_ms, max(end_ms) AS end_ms,
       sum(if(kind = 'agent' AND parent_id = '', 1, 0)) AS turns,
       sum(if(parent_id = '', 1, 0)) AS traces,
       sum(if(status = 'error', 1, 0)) AS errors,
       sum(input_tokens) AS sum_in, sum(output_tokens) AS sum_out, sum(cost_usd) AS cost
FROM agentobs.spans WHERE session_id <> ''
GROUP BY tenant, session_id;

-- ---------------------------------------------------------------------------
-- Operational tables
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS agentobs.problems
(
    id String, tenant LowCardinality(String), service LowCardinality(String),
    title String, severity LowCardinality(String), status LowCardinality(String),
    root_cause String, impact String, evidence String, suggestion String,
    first_ms Int64, last_ms Int64, count Int64, cost_impact Float64, assignee String,
    category LowCardinality(String), root_entity String, impacted String, events String,
    duration_ms Int64, closed_ms Int64, frequent Int64
)
ENGINE = ReplacingMergeTree(last_ms) ORDER BY id;

CREATE TABLE IF NOT EXISTS agentobs.audit_log
(
    ts_ms Int64, user LowCardinality(String), role LowCardinality(String),
    action LowCardinality(String), target String, detail String, ip String
)
ENGINE = MergeTree PARTITION BY toDate(ts_ms / 1000) ORDER BY ts_ms
TTL toDateTime(ts_ms / 1000) + INTERVAL 365 DAY;

CREATE TABLE IF NOT EXISTS agentobs.eval_runs
(
    id String, tenant LowCardinality(String), evaluator LowCardinality(String),
    target LowCardinality(String), status LowCardinality(String),
    total Int64, passed Int64, avg_score Float64, config String,
    started_ms Int64, finished_ms Int64, updated_ms Int64
)
ENGINE = ReplacingMergeTree(updated_ms) ORDER BY id;

CREATE TABLE IF NOT EXISTS agentobs.eval_scores
(
    run_id String, trace_id String, span_id String, evaluator LowCardinality(String),
    score Float64, label LowCardinality(String), reasoning String,
    source LowCardinality(String), ts_ms Int64
)
ENGINE = MergeTree PARTITION BY toDate(ts_ms / 1000) ORDER BY (evaluator, ts_ms);

CREATE TABLE IF NOT EXISTS agentobs.alert_rules
(
    id String, tenant LowCardinality(String), name String, metric LowCardinality(String),
    comparator LowCardinality(String), threshold Float64, window_s Int32, for_s Int32,
    severity LowCardinality(String), scope String, channels String, enabled UInt8,
    last_fired_ms Int64, updated_ms Int64
)
ENGINE = ReplacingMergeTree(updated_ms) ORDER BY id;

CREATE TABLE IF NOT EXISTS agentobs.alerts
(
    id String, rule_id String, rule_name String, tenant LowCardinality(String),
    title String, severity LowCardinality(String), status LowCardinality(String),
    message String, value Float64, threshold Float64, started_ms Int64, ended_ms Int64,
    silenced UInt8, notified UInt8, updated_ms Int64
)
ENGINE = ReplacingMergeTree(updated_ms) ORDER BY id;

CREATE TABLE IF NOT EXISTS agentobs.alert_channels
(
    id String, name String, type LowCardinality(String), config String, enabled UInt8,
    created_ms Int64, last_sent_ms Int64, last_error String, updated_ms Int64
)
ENGINE = ReplacingMergeTree(updated_ms) ORDER BY id;

CREATE TABLE IF NOT EXISTS agentobs.silences
(
    id String, matchers String, start_ms Int64, end_ms Int64, comment String,
    creator String, created_ms Int64, updated_ms Int64
)
ENGINE = ReplacingMergeTree(updated_ms) ORDER BY id;


-- AI investigations: one row per analysis (audit + share + replay).
CREATE TABLE IF NOT EXISTS agentobs.ai_investigations
(
    id String, tenant LowCardinality(String), kind LowCardinality(String), target String,
    model String, status LowCardinality(String), verdict LowCardinality(String),
    confidence Float64, pack_hash String, input_json String, output_json String,
    prompt_tokens Int32, output_tokens Int32, latency_ms Int64, error String,
    created_ms Int64, created_by String
)
ENGINE = ReplacingMergeTree(created_ms)
ORDER BY (tenant, created_ms, id);

-- ---------------------------------------------------------------------------
-- Upgrade path: CREATE TABLE IF NOT EXISTS never adds columns to an existing
-- table, so new fields must be applied explicitly. Keep this list append-only.
-- ---------------------------------------------------------------------------
ALTER TABLE agentobs.problems ADD COLUMN IF NOT EXISTS category LowCardinality(String) DEFAULT '';
ALTER TABLE agentobs.problems ADD COLUMN IF NOT EXISTS root_entity String DEFAULT '';
ALTER TABLE agentobs.problems ADD COLUMN IF NOT EXISTS impacted String DEFAULT '[]';
ALTER TABLE agentobs.problems ADD COLUMN IF NOT EXISTS events String DEFAULT '[]';
ALTER TABLE agentobs.problems ADD COLUMN IF NOT EXISTS duration_ms Int64 DEFAULT 0;
ALTER TABLE agentobs.problems ADD COLUMN IF NOT EXISTS closed_ms Int64 DEFAULT 0;
ALTER TABLE agentobs.problems ADD COLUMN IF NOT EXISTS frequent Int64 DEFAULT 1;
ALTER TABLE agentobs.spans ADD COLUMN IF NOT EXISTS prompt_name LowCardinality(String) DEFAULT '';
ALTER TABLE agentobs.spans ADD COLUMN IF NOT EXISTS prompt_version LowCardinality(String) DEFAULT '';
ALTER TABLE agentobs.traces ADD COLUMN IF NOT EXISTS kinds String DEFAULT '';
ALTER TABLE agentobs.traces ADD COLUMN IF NOT EXISTS prompts String DEFAULT '';
