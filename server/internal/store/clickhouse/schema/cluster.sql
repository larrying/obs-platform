-- obs production schema (ClickHouse).
-- Design goals: 30-day retention for span metadata, 7-day retention for
-- prompt/completion payloads (column-level TTL), and 1-minute rollups that
-- dashboards read instead of raw spans.

CREATE DATABASE IF NOT EXISTS obs ON CLUSTER {cluster};

-- ---------------------------------------------------------------------------
-- Raw spans
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS obs.spans ON CLUSTER {cluster}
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
    span_kind       LowCardinality(String) DEFAULT '',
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
    attrs           String CODEC(ZSTD(3)),
    -- Content is the expensive part: keep 7 days hot, then drop the column
    -- value (metadata survives until the 30-day partition TTL).
    input_preview   String CODEC(ZSTD(3)) TTL toDateTime(start_ms / 1000) + INTERVAL 7 DAY,
    output_preview  String CODEC(ZSTD(3)) TTL toDateTime(start_ms / 1000) + INTERVAL 7 DAY,
    events          String CODEC(ZSTD(3)) TTL toDateTime(start_ms / 1000) + INTERVAL 7 DAY,
    ingested_ms     Int64
)
ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/obs/spans', '{replica}')
PARTITION BY toDate(start_ms / 1000)
ORDER BY (tenant, service, start_ms, trace_id, span_id)
TTL toDateTime(start_ms / 1000) + INTERVAL 30 DAY TO VOLUME 'cold'
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1;

-- Deduplicate retries at the storage layer.
ALTER TABLE obs.spans ON CLUSTER {cluster}
    ADD INDEX IF NOT EXISTS ix_trace trace_id TYPE bloom_filter GRANULARITY 4;

CREATE TABLE IF NOT EXISTS obs.spans_all ON CLUSTER {cluster}
AS obs.spans
ENGINE = Distributed('{cluster}', obs, spans, cityHash64(tenant, trace_id));

-- ---------------------------------------------------------------------------
-- Trace and session rollups (written by the writer tier)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS obs.traces ON CLUSTER {cluster}
(
    tenant LowCardinality(String), env LowCardinality(String), team LowCardinality(String),
    trace_id String, service LowCardinality(String), agent LowCardinality(String),
    name LowCardinality(String), session_id String, user_id String,
    start_ms Int64, end_ms Int64, duration_ms Int64,
    span_count Int64, error_count Int64,
    input_tokens Int64, output_tokens Int64, cost_usd Float64,
    status LowCardinality(String), models String, tools String,
    is_root UInt8, updated_ms Int64
)
ENGINE = ReplicatedReplacingMergeTree('/clickhouse/tables/{shard}/obs/traces', '{replica}', updated_ms)
PARTITION BY toDate(start_ms / 1000)
ORDER BY (tenant, trace_id)
TTL toDateTime(start_ms / 1000) + INTERVAL 30 DAY;

CREATE TABLE IF NOT EXISTS obs.traces_all ON CLUSTER {cluster}
AS obs.traces ENGINE = Distributed('{cluster}', obs, traces, cityHash64(tenant, trace_id));

CREATE TABLE IF NOT EXISTS obs.sessions ON CLUSTER {cluster}
(
    tenant LowCardinality(String), session_id String, user_id String, agent LowCardinality(String),
    start_ms Int64, end_ms Int64, turns Int64, traces Int64, error_count Int64,
    input_tokens Int64, output_tokens Int64, cost_usd Float64, satisfaction Float64, updated_ms Int64
)
ENGINE = ReplicatedReplacingMergeTree('/clickhouse/tables/{shard}/obs/sessions', '{replica}', updated_ms)
PARTITION BY toDate(start_ms / 1000)
ORDER BY (tenant, session_id)
TTL toDateTime(start_ms / 1000) + INTERVAL 30 DAY;

CREATE TABLE IF NOT EXISTS obs.sessions_all ON CLUSTER {cluster}
AS obs.sessions ENGINE = Distributed('{cluster}', obs, sessions, cityHash64(tenant, session_id));

-- ---------------------------------------------------------------------------
-- 1-minute rollups via materialized view (dashboards read only this)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS obs.metrics_1m ON CLUSTER {cluster}
(
    bucket DateTime,
    tenant LowCardinality(String),
    service LowCardinality(String),
    agent LowCardinality(String),
    kind LowCardinality(String),
    model LowCardinality(String),
    status LowCardinality(String),
    count SimpleAggregateFunction(sum, UInt64),
    errors SimpleAggregateFunction(sum, UInt64),
    sum_dur SimpleAggregateFunction(sum, UInt64),
    sum_in SimpleAggregateFunction(sum, UInt64),
    sum_out SimpleAggregateFunction(sum, UInt64),
    cost SimpleAggregateFunction(sum, Float64),
    p50 AggregateFunction(quantile(0.5), UInt64),
    p95 AggregateFunction(quantile(0.95), UInt64),
    p99 AggregateFunction(quantile(0.99), UInt64)
)
ENGINE = ReplicatedAggregatingMergeTree('/clickhouse/tables/{shard}/obs/metrics_1m', '{replica}')
PARTITION BY toDate(bucket)
ORDER BY (tenant, service, agent, kind, model, status, bucket)
TTL bucket + INTERVAL 400 DAY;

CREATE MATERIALIZED VIEW IF NOT EXISTS obs.metrics_1m_mv ON CLUSTER {cluster}
TO obs.metrics_1m AS
SELECT
    toStartOfMinute(toDateTime(start_ms / 1000)) AS bucket,
    tenant, service, agent, kind, model, status,
    count()                                        AS count,
    countIf(status = 'error')                      AS errors,
    sum(duration_ms)                               AS sum_dur,
    sum(input_tokens)                              AS sum_in,
    sum(output_tokens)                             AS sum_out,
    sum(cost_usd)                                  AS cost,
    quantileState(0.5)(duration_ms)                AS p50,
    quantileState(0.95)(duration_ms)               AS p95,
    quantileState(0.99)(duration_ms)               AS p99
FROM obs.spans
GROUP BY bucket, tenant, service, agent, kind, model, status;

-- Query example (rollup):
-- SELECT bucket, sum(count), sumMerge(p95)
-- FROM obs.metrics_1m
-- WHERE tenant='default' AND bucket >= now() - INTERVAL 1 HOUR
-- GROUP BY bucket ORDER BY bucket;

-- ---------------------------------------------------------------------------
-- Operational tables
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS obs.problems ON CLUSTER {cluster}
(
    id String, tenant LowCardinality(String), service LowCardinality(String),
    title String, severity LowCardinality(String), status LowCardinality(String),
    root_cause String, impact String, evidence String, suggestion String,
    first_ms Int64, last_ms Int64, count Int64, cost_impact Float64, assignee String,
    category LowCardinality(String), root_entity String, impacted String, events String,
    duration_ms Int64, closed_ms Int64, frequent Int64
)
ENGINE = ReplicatedReplacingMergeTree('/clickhouse/tables/{shard}/obs/problems', '{replica}', last_ms)
ORDER BY id;

CREATE TABLE IF NOT EXISTS obs.eval_scores ON CLUSTER {cluster}
(
    run_id String, trace_id String, span_id String, evaluator LowCardinality(String),
    score Float64, label LowCardinality(String), reasoning String,
    source LowCardinality(String), ts_ms Int64
)
ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/obs/eval_scores', '{replica}')
PARTITION BY toDate(ts_ms / 1000)
ORDER BY (evaluator, ts_ms, trace_id)
TTL toDateTime(ts_ms / 1000) + INTERVAL 180 DAY;

CREATE TABLE IF NOT EXISTS obs.audit_log ON CLUSTER {cluster}
(
    ts_ms Int64, user LowCardinality(String), role LowCardinality(String),
    action LowCardinality(String), target String, detail String, ip String
)
ENGINE = ReplicatedMergeTree('/clickhouse/tables/{shard}/obs/audit_log', '{replica}')
PARTITION BY toDate(ts_ms / 1000)
ORDER BY ts_ms
TTL toDateTime(ts_ms / 1000) + INTERVAL 365 DAY;

-- Cold volume (object storage) — configure in storage_configuration:
-- <disks><cold><type>s3</type><endpoint>...</endpoint></cold></disks>
-- <volumes><cold><disk>cold</disk></cold></volumes>


-- AI investigations: one row per analysis (audit + share + replay).
CREATE TABLE IF NOT EXISTS obs.ai_investigations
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
ALTER TABLE obs.problems ADD COLUMN IF NOT EXISTS category LowCardinality(String) DEFAULT '';
ALTER TABLE obs.problems ADD COLUMN IF NOT EXISTS root_entity String DEFAULT '';
ALTER TABLE obs.problems ADD COLUMN IF NOT EXISTS impacted String DEFAULT '[]';
ALTER TABLE obs.problems ADD COLUMN IF NOT EXISTS events String DEFAULT '[]';
ALTER TABLE obs.problems ADD COLUMN IF NOT EXISTS duration_ms Int64 DEFAULT 0;
ALTER TABLE obs.problems ADD COLUMN IF NOT EXISTS closed_ms Int64 DEFAULT 0;
ALTER TABLE obs.problems ADD COLUMN IF NOT EXISTS frequent Int64 DEFAULT 1;
ALTER TABLE obs.spans ADD COLUMN IF NOT EXISTS prompt_name LowCardinality(String) DEFAULT '';
ALTER TABLE obs.spans ADD COLUMN IF NOT EXISTS prompt_version LowCardinality(String) DEFAULT '';
-- OTel 的 span kind（internal/server/client/producer/consumer）；空 = 采集端没给。
ALTER TABLE obs.spans ADD COLUMN IF NOT EXISTS span_kind LowCardinality(String) DEFAULT '';
-- 原先这里对 obs.traces 做 ALTER，但 traces 表从未 CREATE，
-- 导致 auto_schema 在 26.x 上直接报 UNKNOWN_TABLE、容器起不来（已实测）。
-- 链路级表在「大规模 schema」里新增（traces + MV），届时再补这里的 ALTER。
