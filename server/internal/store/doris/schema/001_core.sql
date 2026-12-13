-- Doris 4.1 核心表（P1 骨架）。完整 22 张表在 P7 补齐；这里只覆盖
-- spans / traces / sessions / rollup 水位 / meta。
-- 注意：MoW 表的分区列必须在 UNIQUE KEY 内（实测约束），
-- 因此 spans 的键是 (tenant, trace_id, span_id, start_ms)。

CREATE TABLE IF NOT EXISTS `meta` (
  `k` VARCHAR(128) NOT NULL,
  `v` STRING NOT NULL
) UNIQUE KEY(`k`)
DISTRIBUTED BY HASH(`k`) BUCKETS 1
PROPERTIES('enable_unique_key_merge_on_write' = 'true');

CREATE TABLE IF NOT EXISTS `spans` (
  `tenant` VARCHAR(64) NOT NULL,
  `trace_id` VARCHAR(64) NOT NULL,
  `span_id` VARCHAR(64) NOT NULL,
  `start_ms` BIGINT NOT NULL,
  `env` VARCHAR(32) NOT NULL DEFAULT 'prod',
  `namespace` VARCHAR(64) NOT NULL DEFAULT '',
  `team` VARCHAR(64) NOT NULL DEFAULT '',
  `parent_id` VARCHAR(64) NOT NULL DEFAULT '',
  `session_id` VARCHAR(128) NOT NULL DEFAULT '',
  `user_id` VARCHAR(128) NOT NULL DEFAULT '',
  `service` VARCHAR(128) NOT NULL DEFAULT '',
  `agent` VARCHAR(255) NOT NULL DEFAULT '',
  `agent_id` VARCHAR(128) NOT NULL DEFAULT '',
  `agent_type` VARCHAR(32) NOT NULL DEFAULT '',
  `app` VARCHAR(255) NOT NULL DEFAULT '',
  `name` VARCHAR(255) NOT NULL DEFAULT '',
  `kind` VARCHAR(32) NOT NULL DEFAULT 'other',
  `span_kind` VARCHAR(32) NOT NULL DEFAULT '',
  `end_ms` BIGINT NOT NULL DEFAULT 0,
  `duration_ms` BIGINT NOT NULL DEFAULT 0,
  `status` VARCHAR(16) NOT NULL DEFAULT 'unset',
  `error_type` VARCHAR(255) NOT NULL DEFAULT '',
  `error_msg` STRING NOT NULL DEFAULT '',
  `gen_ai_system` VARCHAR(64) NOT NULL DEFAULT '',
  `model` VARCHAR(128) NOT NULL DEFAULT '',
  `input_tokens` BIGINT NOT NULL DEFAULT 0,
  `output_tokens` BIGINT NOT NULL DEFAULT 0,
  `cost_usd` DOUBLE NOT NULL DEFAULT 0,
  `finish_reason` VARCHAR(64) NOT NULL DEFAULT '',
  `tool_name` VARCHAR(255) NOT NULL DEFAULT '',
  `prompt_name` VARCHAR(255) NOT NULL DEFAULT '',
  `prompt_version` VARCHAR(64) NOT NULL DEFAULT '',
  `retry_count` INT NOT NULL DEFAULT 0,
  `cache_hit` INT NOT NULL DEFAULT 0,
  `attrs` VARIANT,
  `input_preview` STRING NOT NULL DEFAULT '',
  `output_preview` STRING NOT NULL DEFAULT '',
  `events` STRING NOT NULL DEFAULT '[]',
  `ingested_ms` BIGINT NOT NULL DEFAULT 0
) UNIQUE KEY(`tenant`, `trace_id`, `span_id`, `start_ms`)
DISTRIBUTED BY HASH(`trace_id`) BUCKETS 8
PROPERTIES('enable_unique_key_merge_on_write' = 'true');

CREATE TABLE IF NOT EXISTS `traces` (
  `tenant` VARCHAR(64) NOT NULL,
  `trace_id` VARCHAR(64) NOT NULL,
  `env` VARCHAR(32) NOT NULL DEFAULT 'prod',
  `namespace` VARCHAR(64) NOT NULL DEFAULT '',
  `team` VARCHAR(64) NOT NULL DEFAULT '',
  `service` VARCHAR(128) NOT NULL DEFAULT '',
  `agent` VARCHAR(255) NOT NULL DEFAULT '',
  `agent_id` VARCHAR(128) NOT NULL DEFAULT '',
  `agent_type` VARCHAR(32) NOT NULL DEFAULT '',
  `app` VARCHAR(255) NOT NULL DEFAULT '',
  `name` VARCHAR(255) NOT NULL DEFAULT '',
  `session_id` VARCHAR(128) NOT NULL DEFAULT '',
  `user_id` VARCHAR(128) NOT NULL DEFAULT '',
  `start_ms` BIGINT NOT NULL DEFAULT 0,
  `end_ms` BIGINT NOT NULL DEFAULT 0,
  `duration_ms` BIGINT NOT NULL DEFAULT 0,
  `span_count` BIGINT NOT NULL DEFAULT 0,
  `error_count` BIGINT NOT NULL DEFAULT 0,
  `input_tokens` BIGINT NOT NULL DEFAULT 0,
  `output_tokens` BIGINT NOT NULL DEFAULT 0,
  `cost_usd` DOUBLE NOT NULL DEFAULT 0,
  `status` VARCHAR(16) NOT NULL DEFAULT 'unset',
  `models` STRING NOT NULL DEFAULT '',
  `tools` STRING NOT NULL DEFAULT '',
  `is_root` INT NOT NULL DEFAULT 0,
  `updated_ms` BIGINT NOT NULL DEFAULT 0
) UNIQUE KEY(`tenant`, `trace_id`)
DISTRIBUTED BY HASH(`trace_id`) BUCKETS 8
PROPERTIES('enable_unique_key_merge_on_write' = 'true');

CREATE TABLE IF NOT EXISTS `sessions` (
  `tenant` VARCHAR(64) NOT NULL,
  `session_id` VARCHAR(128) NOT NULL,
  `user_id` VARCHAR(128) NOT NULL DEFAULT '',
  `agent` VARCHAR(255) NOT NULL DEFAULT '',
  `type` VARCHAR(32) NOT NULL DEFAULT '',
  `start_ms` BIGINT NOT NULL DEFAULT 0,
  `end_ms` BIGINT NOT NULL DEFAULT 0,
  `turns` BIGINT NOT NULL DEFAULT 0,
  `traces` BIGINT NOT NULL DEFAULT 0,
  `error_count` BIGINT NOT NULL DEFAULT 0,
  `input_tokens` BIGINT NOT NULL DEFAULT 0,
  `output_tokens` BIGINT NOT NULL DEFAULT 0,
  `cost_usd` DOUBLE NOT NULL DEFAULT 0,
  `satisfaction` DOUBLE NOT NULL DEFAULT -1,
  `updated_ms` BIGINT NOT NULL DEFAULT 0
) UNIQUE KEY(`tenant`, `session_id`)
DISTRIBUTED BY HASH(`session_id`) BUCKETS 4
PROPERTIES('enable_unique_key_merge_on_write' = 'true');

CREATE TABLE IF NOT EXISTS `rollup_minute` (
  `bucket_ms` BIGINT NOT NULL
) UNIQUE KEY(`bucket_ms`)
DISTRIBUTED BY HASH(`bucket_ms`) BUCKETS 1
PROPERTIES('enable_unique_key_merge_on_write' = 'true');

-- 指标 rollup：Aggregate Key（导入即合并，等价于 ClickHouse 的
-- AggregatingMergeTree）。必须只从「已去重的 spans」生成；重放前先删桶。
CREATE TABLE IF NOT EXISTS metrics_1m (
  bucket_ms BIGINT NOT NULL,
  tenant VARCHAR(64) NOT NULL,
  env VARCHAR(32) NOT NULL,
  `namespace` VARCHAR(64) NOT NULL,
  service VARCHAR(128) NOT NULL,
  agent VARCHAR(255) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  model VARCHAR(128) NOT NULL,
  provider VARCHAR(64) NOT NULL,
  prompt VARCHAR(255) NOT NULL,
  status VARCHAR(16) NOT NULL,
  cnt BIGINT SUM,
  errors BIGINT SUM,
  sum_dur BIGINT SUM,
  sum_in BIGINT SUM,
  sum_out BIGINT SUM,
  cost DOUBLE SUM,
  b0 BIGINT SUM, b1 BIGINT SUM, b2 BIGINT SUM, b3 BIGINT SUM,
  b4 BIGINT SUM, b5 BIGINT SUM, b6 BIGINT SUM, b7 BIGINT SUM,
  b8 BIGINT SUM, b9 BIGINT SUM, b10 BIGINT SUM, b11 BIGINT SUM,
  b12 BIGINT SUM, b13 BIGINT SUM, b14 BIGINT SUM, b15 BIGINT SUM
) AGGREGATE KEY(`bucket_ms`, `tenant`, `env`, `namespace`, `service`, `agent`, `kind`, `model`, `provider`, `prompt`, `status`)
DISTRIBUTED BY HASH(service) BUCKETS 4;

CREATE TABLE IF NOT EXISTS trace_1m (
  bucket_ms BIGINT NOT NULL,
  tenant VARCHAR(64) NOT NULL,
  env VARCHAR(32) NOT NULL,
  `namespace` VARCHAR(64) NOT NULL,
  service VARCHAR(128) NOT NULL,
  status VARCHAR(16) NOT NULL,
  cnt BIGINT SUM,
  errors BIGINT SUM,
  sum_in BIGINT SUM,
  sum_out BIGINT SUM,
  sum_dur BIGINT SUM,
  cost DOUBLE SUM,
  b0 BIGINT SUM, b1 BIGINT SUM, b2 BIGINT SUM, b3 BIGINT SUM,
  b4 BIGINT SUM, b5 BIGINT SUM, b6 BIGINT SUM, b7 BIGINT SUM,
  b8 BIGINT SUM, b9 BIGINT SUM, b10 BIGINT SUM, b11 BIGINT SUM,
  b12 BIGINT SUM, b13 BIGINT SUM, b14 BIGINT SUM, b15 BIGINT SUM
) AGGREGATE KEY(`bucket_ms`, `tenant`, `env`, `namespace`, `service`, `status`)
DISTRIBUTED BY HASH(service) BUCKETS 4;

CREATE TABLE IF NOT EXISTS tool_1m (
  bucket_ms BIGINT NOT NULL,
  tenant VARCHAR(64) NOT NULL,
  env VARCHAR(32) NOT NULL,
  tool VARCHAR(255) NOT NULL,
  cnt BIGINT SUM,
  errors BIGINT SUM,
  sum_dur BIGINT SUM,
  cost DOUBLE SUM,
  b0 BIGINT SUM, b1 BIGINT SUM, b2 BIGINT SUM, b3 BIGINT SUM,
  b4 BIGINT SUM, b5 BIGINT SUM, b6 BIGINT SUM, b7 BIGINT SUM,
  b8 BIGINT SUM, b9 BIGINT SUM, b10 BIGINT SUM, b11 BIGINT SUM,
  b12 BIGINT SUM, b13 BIGINT SUM, b14 BIGINT SUM, b15 BIGINT SUM
) AGGREGATE KEY(bucket_ms, tenant, env, tool)
DISTRIBUTED BY HASH(tool) BUCKETS 4;

CREATE TABLE IF NOT EXISTS `error_1m` (
  `bucket_ms` BIGINT NOT NULL,
  `tenant` VARCHAR(64) NOT NULL,
  `error_type` VARCHAR(255) NOT NULL,
  `error_msg` VARCHAR(255) NOT NULL,
  `service` VARCHAR(128) NOT NULL,
  `tool` VARCHAR(255) NOT NULL,
  `cnt` BIGINT SUM,
  `first_ms` BIGINT MIN,
  `last_ms` BIGINT MAX,
  `sample_trace` VARCHAR(64) MIN,
  `sample_span` VARCHAR(64) MIN,
  `cost` DOUBLE SUM
) AGGREGATE KEY(`bucket_ms`, `tenant`, `error_type`, `error_msg`, `service`, `tool`)
DISTRIBUTED BY HASH(`service`) BUCKETS 4;

CREATE TABLE IF NOT EXISTS `edge_1m` (
  `bucket_ms` BIGINT NOT NULL,
  `tenant` VARCHAR(64) NOT NULL,
  `service` VARCHAR(128) NOT NULL,
  `kind` VARCHAR(16) NOT NULL,
  `target` VARCHAR(255) NOT NULL,
  `cnt` BIGINT SUM,
  `errors` BIGINT SUM,
  `cost` DOUBLE SUM
) AGGREGATE KEY(`bucket_ms`, `tenant`, `service`, `kind`, `target`)
DISTRIBUTED BY HASH(`service`) BUCKETS 4;

-- 评估：run 元数据 + 评分明细。id 由应用生成（Doris 自增在批量写入下不好回读）。
CREATE TABLE IF NOT EXISTS `eval_runs` (
  `id` VARCHAR(64) NOT NULL,
  `tenant` VARCHAR(64) NOT NULL,
  `evaluator` VARCHAR(128) NOT NULL,
  `target` VARCHAR(32) NOT NULL,
  `status` VARCHAR(32) NOT NULL,
  `total` BIGINT NOT NULL,
  `passed` BIGINT NOT NULL,
  `avg_score` DOUBLE NOT NULL,
  `config` STRING NOT NULL,
  `started_ms` BIGINT NOT NULL,
  `finished_ms` BIGINT NOT NULL
) UNIQUE KEY(`id`)
DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `eval_scores` (
  `id` BIGINT NOT NULL,
  `run_id` VARCHAR(64) NOT NULL,
  `trace_id` VARCHAR(64) NOT NULL,
  `span_id` VARCHAR(64) NOT NULL,
  `evaluator` VARCHAR(128) NOT NULL,
  `score` DOUBLE NOT NULL,
  `label` VARCHAR(64) NOT NULL,
  `reasoning` STRING NOT NULL,
  `source` VARCHAR(32) NOT NULL,
  `ts_ms` BIGINT NOT NULL,
  `app` VARCHAR(255) NOT NULL,
  `namespace` VARCHAR(64) NOT NULL
) UNIQUE KEY(`id`)
DISTRIBUTED BY HASH(`id`) BUCKETS 4
PROPERTIES('enable_unique_key_merge_on_write'='true');
