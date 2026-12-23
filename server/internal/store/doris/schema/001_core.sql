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
  `name` VARCHAR(255) NOT NULL DEFAULT '',
  `kind` VARCHAR(32) NOT NULL DEFAULT 'other',
  `span_kind` VARCHAR(32) NOT NULL DEFAULT '',
  `is_root` TINYINT NOT NULL DEFAULT 0,
  `is_entry_point` TINYINT NOT NULL DEFAULT 0,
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
  `ingested_ms` BIGINT NOT NULL DEFAULT 0,
  INDEX idx_trace (trace_id) USING INVERTED,
  INDEX idx_name (name) USING INVERTED PROPERTIES("parser"="chinese"),
  INDEX idx_input (input_preview) USING INVERTED PROPERTIES("parser"="chinese"),
  INDEX idx_output (output_preview) USING INVERTED PROPERTIES("parser"="chinese"),
  INDEX idx_error (error_msg) USING INVERTED PROPERTIES("parser"="chinese")
) UNIQUE KEY(`tenant`, `trace_id`, `span_id`, `start_ms`)
PARTITION BY RANGE(`start_ms`)()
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
  `kind_mask` INT NOT NULL DEFAULT 0,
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
  `start_ms` BIGINT NOT NULL DEFAULT 0,
  `end_ms` BIGINT NOT NULL DEFAULT 0,
  `turns` BIGINT NOT NULL DEFAULT 0,
  `traces` BIGINT NOT NULL DEFAULT 0,
  `error_count` BIGINT NOT NULL DEFAULT 0,
  `input_tokens` BIGINT NOT NULL DEFAULT 0,
  `output_tokens` BIGINT NOT NULL DEFAULT 0,
  `cost_usd` DOUBLE NOT NULL DEFAULT 0,
  `satisfaction` DOUBLE NOT NULL DEFAULT -1,
  `updated_ms` BIGINT NOT NULL DEFAULT 0,
  `namespace` VARCHAR(64) NOT NULL DEFAULT '',
  `env` VARCHAR(32) NOT NULL DEFAULT '',
  `service` VARCHAR(128) NOT NULL DEFAULT ''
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
PARTITION BY RANGE(`bucket_ms`)()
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
PARTITION BY RANGE(`bucket_ms`)()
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
PARTITION BY RANGE(`bucket_ms`)()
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
PARTITION BY RANGE(`bucket_ms`)()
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
PARTITION BY RANGE(`bucket_ms`)()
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
  `namespace` VARCHAR(64) NOT NULL,
  `threshold` DOUBLE NOT NULL,
  `service` VARCHAR(128) NOT NULL,
  `agent` VARCHAR(255) NOT NULL,
  `model` VARCHAR(128) NOT NULL,
  `prompt_version` VARCHAR(64) NOT NULL
) UNIQUE KEY(`id`)
DISTRIBUTED BY HASH(`id`) BUCKETS 4
PROPERTIES('enable_unique_key_merge_on_write'='true');

-- 运维对象：problems / alerts / AI 审计 / 应用审计。全部 Unique Key。
CREATE TABLE IF NOT EXISTS `problems` (
  `id` VARCHAR(64) NOT NULL,
  `tenant` VARCHAR(64) NOT NULL,
  `service` VARCHAR(128) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `severity` VARCHAR(32) NOT NULL,
  `status` VARCHAR(32) NOT NULL,
  `root_cause` STRING NOT NULL,
  `impact` STRING NOT NULL,
  `evidence` STRING NOT NULL,
  `suggestion` STRING NOT NULL,
  `first_ms` BIGINT NOT NULL,
  `last_ms` BIGINT NOT NULL,
  `count` BIGINT NOT NULL,
  `cost_impact` DOUBLE NOT NULL,
  `assignee` VARCHAR(128) NOT NULL,
  `category` VARCHAR(64) NOT NULL,
  `root_entity` VARCHAR(255) NOT NULL,
  `impacted` STRING NOT NULL,
  `events` STRING NOT NULL,
  `duration_ms` BIGINT NOT NULL,
  `closed_ms` BIGINT NOT NULL,
  `frequent` BIGINT NOT NULL,
  `ignore_until_ms` BIGINT NOT NULL,
  `ignore_reason` VARCHAR(255) NOT NULL
) UNIQUE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `alert_rules` (
  `id` VARCHAR(64) NOT NULL,
  `tenant` VARCHAR(64) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `expr` STRING NOT NULL,
  `threshold` DOUBLE NOT NULL,
  `window_s` BIGINT NOT NULL,
  `severity` VARCHAR(32) NOT NULL,
  `enabled` BIGINT NOT NULL,
  `channel` VARCHAR(64) NOT NULL,
  `last_fired_ms` BIGINT NOT NULL,
  `metric` VARCHAR(64) NOT NULL,
  `comparator` VARCHAR(8) NOT NULL,
  `for_s` BIGINT NOT NULL,
  `scope` STRING NOT NULL,
  `channels` STRING NOT NULL,
  `group_by` VARCHAR(32) NOT NULL,
  `no_data` VARCHAR(32) NOT NULL
) UNIQUE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `alerts` (
  `id` VARCHAR(64) NOT NULL,
  `rule_id` VARCHAR(64) NOT NULL,
  `tenant` VARCHAR(64) NOT NULL,
  `title` VARCHAR(255) NOT NULL,
  `severity` VARCHAR(32) NOT NULL,
  `status` VARCHAR(32) NOT NULL,
  `value` DOUBLE NOT NULL,
  `threshold` DOUBLE NOT NULL,
  `message` STRING NOT NULL,
  `started_ms` BIGINT NOT NULL,
  `ended_ms` BIGINT NOT NULL,
  `rule_name` VARCHAR(255) NOT NULL,
  `grp` VARCHAR(255) NOT NULL,
  `silenced` BIGINT NOT NULL,
  `notified` BIGINT NOT NULL
) UNIQUE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `alert_channels` (
  `id` VARCHAR(64) NOT NULL,
  `name` VARCHAR(255) NOT NULL,
  `type` VARCHAR(32) NOT NULL,
  `config` STRING NOT NULL,
  `enabled` BIGINT NOT NULL,
  `created_ms` BIGINT NOT NULL,
  `last_sent_ms` BIGINT NOT NULL,
  `last_error` STRING NOT NULL
) UNIQUE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `silences` (
  `id` VARCHAR(64) NOT NULL,
  `matchers` STRING NOT NULL,
  `start_ms` BIGINT NOT NULL,
  `end_ms` BIGINT NOT NULL,
  `comment` STRING NOT NULL,
  `creator` VARCHAR(128) NOT NULL,
  `created_ms` BIGINT NOT NULL
) UNIQUE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `alert_deliveries` (
  `id` BIGINT NOT NULL,
  `alert_id` VARCHAR(64) NOT NULL,
  `fingerprint` VARCHAR(64) NOT NULL,
  `event` VARCHAR(32) NOT NULL,
  `attempt` BIGINT NOT NULL,
  `code` BIGINT NOT NULL,
  `error` STRING NOT NULL,
  `ts_ms` BIGINT NOT NULL,
  `payload` STRING NOT NULL
) UNIQUE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `ai_investigations` (
  `id` VARCHAR(64) NOT NULL,
  `tenant` VARCHAR(64) NOT NULL,
  `kind` VARCHAR(32) NOT NULL,
  `target` VARCHAR(255) NOT NULL,
  `model` VARCHAR(128) NOT NULL,
  `status` VARCHAR(32) NOT NULL,
  `verdict` STRING NOT NULL,
  `confidence` DOUBLE NOT NULL,
  `pack_hash` VARCHAR(64) NOT NULL,
  `input_json` STRING NOT NULL,
  `output_json` STRING NOT NULL,
  `prompt_tokens` BIGINT NOT NULL,
  `output_tokens` BIGINT NOT NULL,
  `latency_ms` BIGINT NOT NULL,
  `error` STRING NOT NULL,
  `created_ms` BIGINT NOT NULL,
  `created_by` VARCHAR(128) NOT NULL
) UNIQUE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `ai_token_spend` (
  `id` BIGINT NOT NULL,
  `ts_ms` BIGINT NOT NULL,
  `caller` VARCHAR(128) NOT NULL,
  `model` VARCHAR(128) NOT NULL,
  `tokens_in` BIGINT NOT NULL,
  `tokens_out` BIGINT NOT NULL
) UNIQUE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `audit_log` (
  `id` BIGINT NOT NULL,
  `ts_ms` BIGINT NOT NULL,
  `user` VARCHAR(128) NOT NULL,
  `role` VARCHAR(32) NOT NULL,
  `action` VARCHAR(128) NOT NULL,
  `target` VARCHAR(255) NOT NULL,
  `detail` STRING NOT NULL,
  `ip` VARCHAR(64) NOT NULL
) UNIQUE KEY(`id`) DISTRIBUTED BY HASH(`id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `object_tags` (
  `target_type` VARCHAR(32) NOT NULL,
  `target_id` VARCHAR(128) NOT NULL,
  `tag` VARCHAR(32) NOT NULL,
  `created_ms` BIGINT NOT NULL,
  `created_by` VARCHAR(128) NOT NULL
) UNIQUE KEY(`target_type`, `target_id`, `tag`)
DISTRIBUTED BY HASH(`target_id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `trace_funnels` (
  `id` VARCHAR(64) NOT NULL,
  `tenant` VARCHAR(64) NOT NULL DEFAULT 'default',
  `funnel_name` VARCHAR(255) NOT NULL,
  `description` STRING NOT NULL DEFAULT '',
  `tags_json` STRING NOT NULL DEFAULT '[]',
  `steps_json` STRING NOT NULL DEFAULT '[]',
  `version` INT NOT NULL DEFAULT 1,
  `created_at_ms` BIGINT NOT NULL DEFAULT 0,
  `updated_at_ms` BIGINT NOT NULL DEFAULT 0,
  `created_by` VARCHAR(128) NOT NULL DEFAULT '',
  `updated_by` VARCHAR(128) NOT NULL DEFAULT ''
) UNIQUE KEY(`tenant`, `id`)
DISTRIBUTED BY HASH(`id`) BUCKETS 1
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `service_dependency_1m` (
  `bucket_ms` BIGINT NOT NULL,
  `tenant` VARCHAR(64) NOT NULL DEFAULT 'default',
  `env` VARCHAR(32) NOT NULL DEFAULT 'prod',
  `namespace` VARCHAR(64) NOT NULL DEFAULT '',
  `parent_service` VARCHAR(128) NOT NULL DEFAULT '',
  `child_service` VARCHAR(128) NOT NULL DEFAULT '',
  `kind` VARCHAR(32) NOT NULL DEFAULT 'call',
  `calls` BIGINT NOT NULL DEFAULT 0,
  `errors` BIGINT NOT NULL DEFAULT 0,
  `sum_duration_ms` BIGINT NOT NULL DEFAULT 0,
  `p99_ms` DOUBLE NOT NULL DEFAULT 0,
  `updated_ms` BIGINT NOT NULL DEFAULT 0
) UNIQUE KEY(`bucket_ms`, `tenant`, `env`, `namespace`, `parent_service`, `child_service`, `kind`)
DISTRIBUTED BY HASH(`parent_service`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');

CREATE TABLE IF NOT EXISTS `exception_groups_1m` (
  `bucket_ms` BIGINT NOT NULL,
  `tenant` VARCHAR(64) NOT NULL DEFAULT 'default',
  `env` VARCHAR(32) NOT NULL DEFAULT 'prod',
  `namespace` VARCHAR(64) NOT NULL DEFAULT '',
  `group_id` VARCHAR(64) NOT NULL,
  `service` VARCHAR(128) NOT NULL DEFAULT '',
  `span_name` VARCHAR(255) NOT NULL DEFAULT '',
  `exception_type` VARCHAR(255) NOT NULL DEFAULT '',
  `exception_message` STRING NOT NULL DEFAULT '',
  `count` BIGINT NOT NULL DEFAULT 0,
  `first_seen_ms` BIGINT NOT NULL DEFAULT 0,
  `last_seen_ms` BIGINT NOT NULL DEFAULT 0,
  `sample_trace_id` VARCHAR(64) NOT NULL DEFAULT '',
  `sample_span_id` VARCHAR(64) NOT NULL DEFAULT '',
  `sample_error_id` VARCHAR(128) NOT NULL DEFAULT '',
  `updated_ms` BIGINT NOT NULL DEFAULT 0
) UNIQUE KEY(`bucket_ms`, `tenant`, `env`, `namespace`, `group_id`)
DISTRIBUTED BY HASH(`group_id`) BUCKETS 2
PROPERTIES('enable_unique_key_merge_on_write'='true');
