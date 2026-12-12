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
  `system` VARCHAR(64) NOT NULL DEFAULT '',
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
  `system` VARCHAR(64) NOT NULL DEFAULT '',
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
