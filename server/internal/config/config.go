// Package config loads Obs configuration from YAML with environment
// overrides. A single binary runs in three shapes:
//
//	standalone (local validation): --role=all --storage=sqlite --bus=memory
//	ingest tier  (production):     --role=ingest --bus=kafka
//	query tier   (production):     --role=query --storage=clickhouse
//	writer tier  (production):     --role=writer --bus=kafka --storage=clickhouse
//
// The same code paths are used in every shape; only values differ.
package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

// Config is the root configuration document.
type Config struct {
	Role string `yaml:"role"` // all | ingest | query | writer

	HTTP      HTTPConfig      `yaml:"http"`
	Ingest    IngestConfig    `yaml:"ingest"`
	Storage   StorageConfig   `yaml:"storage"`
	Bus       BusConfig       `yaml:"bus"`
	Auth      AuthConfig      `yaml:"auth"`
	Retention RetentionConfig `yaml:"retention"`
	Sampling  SamplingConfig  `yaml:"sampling"`
	Eval      EvalConfig      `yaml:"eval"`
	AI        AIConfig        `yaml:"ai"`
	Sources   SourcesConfig   `yaml:"sources"`
	LogStore  LogStoreConfig  `yaml:"logstore"`
	// Envs 是多环境门户的静态清单（dev/test/prod 各自独立部署、网络隔离）。
	// 门户按 ?env= 把读/写请求转发到对应实例；本实例自己的名字见 EnvName。
	Envs    []EnvConfig `yaml:"envs"`
	EnvName string      `yaml:"env_name"`
	// EnvLabel 是本实例环境的展示名（如「生产环境」），id 仍是 EnvName
	EnvLabel string `yaml:"env_label"`
	// DemoSeed 首次启动且库为空时灌演示数据（docker compose 默认打开）
	DemoSeed bool `yaml:"demo_seed"`
}

// EnvConfig 描述一个环境的上游实例。
// Token 只从环境变量/配置文件读取，不进数据库、不进 git。
type EnvConfig struct {
	Name      string `yaml:"name" json:"name"`
	Label     string `yaml:"label" json:"label"`
	BaseURL   string `yaml:"base_url" json:"base_url"`
	Token     string `yaml:"token" json:"-"`
	TokenEnv  string `yaml:"token_env" json:"-"`
	TimeoutMs int    `yaml:"timeout_ms" json:"-"`
	Readonly  bool   `yaml:"readonly" json:"readonly"`
}

// LogStoreConfig 是外部日志源（obs-v1 方言）的连接参数，OBS_LOGSTORE=internal 时生效。
// 只做能连上真实日志系统所必需的四项：地址、凭据、超时、单页上限。
type LogStoreConfig struct {
	// API 是 obs-v1 基地址，例：http://logs.internal:8080。为空即“未配置”，
	// 调用方必须退回“没有日志源”（EmptySource），不能假装接上了。
	API string `yaml:"api"`
	// Token 走 Authorization: Bearer。只从配置文件/环境变量读，不进数据库、不进日志。
	Token string `yaml:"token"`
	// Timeout 是单次请求超时（默认 6s）；上游慢不能拖垮页面。
	Timeout time.Duration `yaml:"timeout"`
	// PageMax 是单页条数上限（默认 1000），超过的 limit 会被夹到它。
	PageMax int `yaml:"page_max"`
}

// SourcesConfig lists the external systems the platform reads from. Empty
// means "not configured": the data source page reports it honestly instead of
// pretending the integration is live.
type SourcesConfig struct {
	PrometheusURL    string `yaml:"prometheus_url"`
	SkyWalkingURL    string `yaml:"skywalking_url"`
	DorisAddr        string `yaml:"doris_addr"`
	ElasticsearchURL string `yaml:"elasticsearch_url"`
}

// AIConfig configures the LLM assistant (explain / investigate / copilot).
// Provider is any OpenAI-compatible endpoint so an on-prem model can be used.
type AIConfig struct {
	Enabled          bool          `yaml:"enabled"`
	Provider         string        `yaml:"provider"` // openai_compatible | opencode_go
	BaseURL          string        `yaml:"base_url"`
	Model            string        `yaml:"model"`
	APIKey           string        `yaml:"api_key"`
	APIKeyEnv        string        `yaml:"api_key_env"`
	SessionID        string        `yaml:"session_id"`
	DataPolicy       string        `yaml:"data_policy"` // L0 | L1 | L2
	Timeout          time.Duration `yaml:"timeout"`
	MaxOutputTokens  int           `yaml:"max_output_tokens"`
	ThinkingDisabled bool          `yaml:"thinking_disabled"`
	AutoInvestigate  bool          `yaml:"auto_investigate"`
	AllowActions     bool          `yaml:"allow_actions"`
	SampleTraces     int           `yaml:"sample_traces"`
}

// EvalConfig controls the evaluation worker and the LLM judge.
type EvalConfig struct {
	Enabled         bool          `yaml:"enabled"`
	Interval        time.Duration `yaml:"interval"`
	Lookback        time.Duration `yaml:"lookback"`
	BatchSize       int           `yaml:"batch_size"`
	MaxPerDay       int           `yaml:"max_per_day"`
	SlowThresholdMs int64         `yaml:"slow_threshold_ms"`
	// SamplePercent 评估采样率（1–100）：只对哈希落在此范围的链路打分，0/100 表示不采样。
	SamplePercent int `yaml:"sample_percent"`
	Judge           struct {
		BaseURL   string        `yaml:"base_url"`
		Model     string        `yaml:"model"`
		APIKey    string        `yaml:"api_key"`
		SessionID string        `yaml:"session_id"`
		Timeout   time.Duration `yaml:"timeout"`
		Mock      bool          `yaml:"mock"`
		MaxPerRun int           `yaml:"max_per_run"`
	} `yaml:"judge"`
}

type HTTPConfig struct {
	Addr        string        `yaml:"addr"`
	ReadTimeout time.Duration `yaml:"read_timeout"`
	// DocsEnabled 暴露 /docs 与 /api/v1/openapi.json（内网默认开，公网部署可关）
	DocsEnabled     bool          `yaml:"docs_enabled"`
	WriteTimeout    time.Duration `yaml:"write_timeout"`
	MaxBodyBytes    int64         `yaml:"max_body_bytes"`
	EnableGzip      bool          `yaml:"enable_gzip"`
	CORSOrigins     []string      `yaml:"cors_origins"`
	TrustedProxies  []string      `yaml:"trusted_proxies"`
	StaticDir       string        `yaml:"static_dir"` // empty => embedded assets
	DevReloadAssets bool          `yaml:"dev_reload_assets"`
}

type IngestConfig struct {
	// Token 是门户到上游的服务级凭证（X-Obs-Token）。空 = 不校验（单机兼容）。
	Token string `yaml:"token"`
	// OTLPAddr serves /v1/traces and /v1/logs (OTLP/HTTP, protobuf or JSON).
	OTLPAddr string `yaml:"otlp_addr"`
	// GRPCAddr serves the OTLP TraceService over gRPC (HTTP/2 cleartext). This
	// is what Python / Java / .NET exporters talk to by default.
	GRPCAddr string `yaml:"grpc_addr"`
	// Shards is the number of in-process ingest queues.
	Shards int `yaml:"shards"`
	// QueueSize is the per-shard channel capacity.
	QueueSize int `yaml:"queue_size"`
	// BatchRows / BatchInterval control flush behaviour.
	BatchRows     int           `yaml:"batch_rows"`
	BatchInterval time.Duration `yaml:"batch_interval"`
	// MaxSpansPerRequest guards against a single giant payload.
	MaxSpansPerRequest int `yaml:"max_spans_per_request"`
	// RateLimitPerSecond is the global token bucket (0 = unlimited).
	RateLimitPerSecond int `yaml:"rate_limit_per_second"`
	// SpoolDir persists overflow batches so a crash does not lose data.
	SpoolDir string `yaml:"spool_dir"`
	// SpoolMaxMB caps the disk fallback. Without a cap a store that cannot keep
	// up lets the spool grow until the data volume is full — and then neither
	// SQLite nor ClickHouse can write. Exceeding it is reported as backpressure
	// (429 / RESOURCE_EXHAUSTED) so the SDK retries instead of losing data here.
	SpoolMaxMB int `yaml:"spool_max_mb"`
	// CostTable maps model name -> USD per 1M input/output tokens.
	CostTable map[string][2]float64 `yaml:"cost_table"`
}

type StorageConfig struct {
	Driver string `yaml:"driver"` // sqlite | clickhouse

	SQLite struct {
		Path        string        `yaml:"path"`
		BusyTimeout time.Duration `yaml:"busy_timeout"`
		ReadConns   int           `yaml:"read_conns"`
		CacheKiB    int           `yaml:"cache_kib"`
	} `yaml:"sqlite"`

	ClickHouse struct {
		Addrs []string `yaml:"addrs"`
		// AutoSchema applies the embedded single-node DDL when the database is
		// empty. Cluster setups use ReplicatedMergeTree and should turn it off.
		AutoSchema bool   `yaml:"auto_schema"`
		Database   string `yaml:"database"`
		Username   string `yaml:"username"`
		Password   string `yaml:"password"`
		// Cluster is the ClickHouse cluster name used by ON CLUSTER / Distributed.
		Cluster      string `yaml:"cluster"`
		AsyncInsert  bool   `yaml:"async_insert"`
		MaxOpenConns int    `yaml:"max_open_conns"`
	} `yaml:"clickhouse"`
}

type BusConfig struct {
	Driver string `yaml:"driver"` // memory | kafka
	Kafka  struct {
		Brokers     []string      `yaml:"brokers"`
		Topic       string        `yaml:"topic"`
		Group       string        `yaml:"group"`
		BatchSize   int           `yaml:"batch_size"`
		Linger      time.Duration `yaml:"linger"`
		Compression string        `yaml:"compression"`
	} `yaml:"kafka"`
}

type AuthConfig struct {
	// Mode: none | apikey | ldap
	Mode string `yaml:"mode"`
	// BootstrapAdminToken is only used when mode=apikey and the DB is empty.
	BootstrapAdminToken string     `yaml:"bootstrap_admin_token"`
	LDAP                LDAPConfig `yaml:"ldap"`
	SessionSecret       string     `yaml:"session_secret"`
	// RoleMapping maps LDAP group DN -> role.
	RoleMapping map[string]string `yaml:"role_mapping"`
}

type LDAPConfig struct {
	URL          string `yaml:"url"`
	BindDN       string `yaml:"bind_dn"`
	BindPassword string `yaml:"bind_password"`
	BaseDN       string `yaml:"base_dn"`
	UserFilter   string `yaml:"user_filter"`
	GroupFilter  string `yaml:"group_filter"`
	StartTLS     bool   `yaml:"start_tls"`
}

type RetentionConfig struct {
	// MetadataDays is the hot retention for span metadata (default 30).
	MetadataDays int `yaml:"metadata_days"`
	// ContentDays is the hot retention for prompt/completion payloads (7).
	ContentDays int `yaml:"content_days"`
	// Keep is the raw-data window as a duration string ("3h", "7d"). When set it
	// wins over metadata_days: the retention worker and `obs prune` both use it.
	// Demo boxes keep 3h so a long-running sim cannot push queries into the slow
	// regime again (we hit 25s /facets twice at ~2M and ~16M spans).
	Keep string `yaml:"keep"`
	// Archive enables moving expired content to object storage.
	Archive     bool `yaml:"archive"`
	ObjectStore struct {
		Endpoint string `yaml:"endpoint"`
		Bucket   string `yaml:"bucket"`
		Region   string `yaml:"region"`
		Prefix   string `yaml:"prefix"`
	} `yaml:"object_store"`
}

type SamplingConfig struct {
	// HeadPercent is the percentage of successful traces kept in full.
	HeadPercent int `yaml:"head_percent"`
	// AlwaysKeepErrors keeps every failing trace regardless of head sampling.
	AlwaysKeepErrors bool `yaml:"always_keep_errors"`
	// SlowThresholdMs keeps traces slower than this value.
	SlowThresholdMs int64 `yaml:"slow_threshold_ms"`
}

// Default returns a standalone, zero-dependency configuration suitable for
// local validation (this is what `obs` uses with no config file).
func Default() *Config {
	c := &Config{Role: "all"}
	c.HTTP.Addr = ":8686"
	c.HTTP.DocsEnabled = true
	c.HTTP.ReadTimeout = 30 * time.Second
	// 180s: the Copilot SSE stream may run up to 170s (ai_chat.go). A shorter
	// write timeout cuts the stream mid-answer and the panel reports
	// "连接中断（可能超时）".
	c.HTTP.WriteTimeout = 180 * time.Second
	c.HTTP.MaxBodyBytes = 16 << 20
	c.HTTP.EnableGzip = true

	c.Ingest.OTLPAddr = ":4318"
	c.Ingest.GRPCAddr = ":4317"
	c.Ingest.Shards = 8
	c.Ingest.QueueSize = 20000
	c.Ingest.BatchRows = 2000
	c.Ingest.BatchInterval = 500 * time.Millisecond
	c.Ingest.MaxSpansPerRequest = 20000
	c.Ingest.RateLimitPerSecond = 0
	c.Ingest.SpoolDir = "./data/spool"
	c.Ingest.SpoolMaxMB = 2048
	c.Ingest.CostTable = DefaultCostTable()

	c.Storage.Driver = "sqlite"
	c.Storage.SQLite.Path = "./data/obs.db"
	c.Storage.SQLite.BusyTimeout = 10 * time.Second
	// 3.5GB 机器：4 个读连接 × 32MB 页缓存 + 256MB mmap 实测把 RSS 顶到 1.5GB，
	// 叠加浏览器测试进程后内核会 OOM 杀 obs。默认降到 2 连接 × 16MB；
	// 大机器用 OBS_SQLITE_READ_CONNS / OBS_SQLITE_CACHE_KIB 调回去。
	c.Storage.SQLite.ReadConns = 2
	c.Storage.SQLite.CacheKiB = 16 * 1024

	c.Storage.ClickHouse.Database = "obs"
	c.Storage.ClickHouse.AutoSchema = true
	c.Storage.ClickHouse.Username = "default"
	c.Storage.ClickHouse.Cluster = "obs_cluster"
	c.Storage.ClickHouse.AsyncInsert = true
	c.Storage.ClickHouse.MaxOpenConns = 16

	c.Bus.Driver = "memory"
	c.Bus.Kafka.Topic = "obs.spans"
	c.Bus.Kafka.Group = "obs-writer"
	c.Bus.Kafka.BatchSize = 5000
	c.Bus.Kafka.Linger = 100 * time.Millisecond
	c.Bus.Kafka.Compression = "zstd"

	c.Auth.Mode = "none"

	c.Retention.MetadataDays = 30
	c.Retention.ContentDays = 7

	c.Eval.Enabled = true
	c.Eval.Interval = 15 * time.Second
	c.Eval.Lookback = 6 * time.Hour
	c.Eval.BatchSize = 50
	c.Eval.MaxPerDay = 500
	c.Eval.SlowThresholdMs = 8000
	c.Eval.SamplePercent = 100
	c.Eval.Judge.SessionID = "obs-eval"
	c.Eval.Judge.Timeout = 25 * time.Second
	c.Sampling.HeadPercent = 100
	c.Sampling.AlwaysKeepErrors = true
	c.Sampling.SlowThresholdMs = 0

	// 日志源默认值：6s 足够一次正常查询，太短会让慢窗口假超时；
	// 单页 1000 条是列表页一次能画完的量级，更多靠游标翻页。
	c.LogStore.Timeout = 6 * time.Second
	c.LogStore.PageMax = 1000
	return c
}

// DefaultCostTable is a conservative USD per 1M tokens price list. Operators
// override it via config; unknown models fall back to the "default" entry.
func DefaultCostTable() map[string][2]float64 {
	return map[string][2]float64{
		"default":                {0.5, 1.5},
		"gpt-4o":                 {2.5, 10},
		"gpt-4o-mini":            {0.15, 0.6},
		"gpt-4.1":                {2, 8},
		"claude-3-5-sonnet":      {3, 15},
		"claude-3-7-sonnet":      {3, 15},
		"qwen-max":               {1.6, 6.4},
		"qwen-plus":              {0.4, 1.2},
		"deepseek-chat":          {0.27, 1.1},
		"deepseek-r1":            {0.55, 2.19},
		"glm-4-plus":             {0.7, 0.7},
		"hunyuan-turbo":          {0.8, 2},
		"text-embedding-3-small": {0.02, 0},
	}
}

// Load reads path (optional) and applies environment overrides.
func Load(path string) (*Config, error) {
	c := Default()
	if path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("read config: %w", err)
		}
		if err := yaml.Unmarshal(b, c); err != nil {
			return nil, fmt.Errorf("parse config: %w", err)
		}
	}
	c.applyEnv()
	if err := c.Validate(); err != nil {
		return nil, err
	}
	return c, nil
}

func (c *Config) applyEnv() {
	if v := os.Getenv("OBS_ROLE"); v != "" {
		c.Role = v
	}
	if v := os.Getenv("OBS_DOCS_ENABLED"); v != "" {
		c.HTTP.DocsEnabled = v == "1" || v == "true"
	}
	if v := os.Getenv("OBS_HTTP_ADDR"); v != "" {
		c.HTTP.Addr = v
	}
	if v := os.Getenv("OBS_OTLP_ADDR"); v != "" {
		c.Ingest.OTLPAddr = v
	}
	if v := os.Getenv("OBS_GRPC_ADDR"); v != "" {
		c.Ingest.GRPCAddr = v
	}
	if v := os.Getenv("OBS_STORAGE"); v != "" {
		c.Storage.Driver = v
	}
	if v := os.Getenv("OBS_SQLITE_PATH"); v != "" {
		c.Storage.SQLite.Path = v
	}
	if v := os.Getenv("OBS_CH_ADDRS"); v != "" {
		c.Storage.ClickHouse.Addrs = strings.Split(v, ",")
	}
	if v := os.Getenv("OBS_CH_PASSWORD"); v != "" {
		c.Storage.ClickHouse.Password = v
	}
	if v := os.Getenv("OBS_CH_DATABASE"); v != "" {
		c.Storage.ClickHouse.Database = v
	}
	if v := os.Getenv("OBS_CH_USER"); v != "" {
		c.Storage.ClickHouse.Username = v
	}
	if v := os.Getenv("OBS_CH_AUTO_SCHEMA"); v != "" {
		c.Storage.ClickHouse.AutoSchema = v == "1" || v == "true"
	}
	if v := os.Getenv("OBS_RETENTION_METADATA_DAYS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			c.Retention.MetadataDays = n
		}
	}
	if v := os.Getenv("OBS_RETENTION_KEEP"); v != "" {
		c.Retention.Keep = v
	}
	if v := os.Getenv("OBS_RETENTION_CONTENT_DAYS"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			c.Retention.ContentDays = n
		}
	}
	// 本实例所属环境名（用于门户自报与不一致守卫）
	if v := os.Getenv("OBS_TOKEN"); v != "" {
		c.Ingest.Token = v
	}
	if v := os.Getenv("OBS_ENV_NAME"); v != "" {
		c.EnvName = v
	}
	if v := os.Getenv("OBS_ENV_LABEL"); v != "" {
		c.EnvLabel = v
	}
	if v := os.Getenv("OBS_DEMO_SEED"); v == "1" || v == "true" {
		c.DemoSeed = true
	}
	// 门户的上游清单：OBS_ENVS="dev=http://10.0.0.1:18700#tok,test=http://...#tok,prod=http://..."
	if v := os.Getenv("OBS_ENVS"); v != "" {
		for _, part := range strings.Split(v, ",") {
			part = strings.TrimSpace(part)
			if part == "" {
				continue
			}
			name, rest, ok := strings.Cut(part, "=")
			if !ok {
				continue
			}
			name = strings.TrimSpace(name)
			e := EnvConfig{BaseURL: strings.TrimSpace(rest), TimeoutMs: 2500}
			// name[:label] —— id 用 ASCII，label 是给人看的中文
			if id, label, hasLabel := strings.Cut(name, ":"); hasLabel {
				e.Name, e.Label = strings.TrimSpace(id), strings.TrimSpace(label)
			} else {
				e.Name = name
			}
			if u, tok, hasTok := strings.Cut(e.BaseURL, "#"); hasTok {
				e.BaseURL, e.Token = strings.TrimSpace(u), tok
			}
			c.Envs = append(c.Envs, e)
		}
	}
	if v := os.Getenv("OBS_PROM_URL"); v != "" {
		c.Sources.PrometheusURL = v
	}
	if v := os.Getenv("OBS_SKYWALKING_URL"); v != "" {
		c.Sources.SkyWalkingURL = v
	}
	if v := os.Getenv("OBS_DORIS_ADDR"); v != "" {
		c.Sources.DorisAddr = v
	}
	if v := os.Getenv("OBS_ES_URL"); v != "" {
		c.Sources.ElasticsearchURL = v
	}
	if v := os.Getenv("OBS_LOG_API"); v != "" {
		c.LogStore.API = v
	}
	if v := os.Getenv("OBS_LOG_TOKEN"); v != "" {
		c.LogStore.Token = v
	}
	if v := os.Getenv("OBS_LOG_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil && d > 0 {
			c.LogStore.Timeout = d
		}
	}
	if v := os.Getenv("OBS_LOG_PAGE_MAX"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			c.LogStore.PageMax = n
		}
	}
	if v := os.Getenv("OBS_AI_ENABLED"); v != "" {
		c.AI.Enabled = v == "1" || v == "true"
	}
	if v := os.Getenv("OBS_AI_BASE_URL"); v != "" {
		c.AI.BaseURL = v
	}
	if v := os.Getenv("OBS_AI_MODEL"); v != "" {
		c.AI.Model = v
	}
	if v := os.Getenv("OBS_AI_KEY"); v != "" {
		c.AI.APIKey = v
	}
	if v := os.Getenv("OBS_AI_POLICY"); v != "" {
		c.AI.DataPolicy = v
	}
	if v := os.Getenv("OBS_AI_SESSION"); v != "" {
		c.AI.SessionID = v
	}
	// Tuning knobs that a container deployment may want without mounting a
	// config file. The mounted config.yaml covers everything else; these mirror
	// the fields operators actually change on day one.
	for _, e := range []struct {
		key string
		dst *int
	}{
		{"OBS_INGEST_SHARDS", &c.Ingest.Shards},
		{"OBS_INGEST_QUEUE_SIZE", &c.Ingest.QueueSize},
		{"OBS_INGEST_BATCH_ROWS", &c.Ingest.BatchRows},
		{"OBS_INGEST_MAX_SPANS", &c.Ingest.MaxSpansPerRequest},
		{"OBS_SQLITE_READ_CONNS", &c.Storage.SQLite.ReadConns},
		{"OBS_SQLITE_CACHE_KIB", &c.Storage.SQLite.CacheKiB},
		{"OBS_SAMPLING_HEAD_PERCENT", &c.Sampling.HeadPercent},
		{"OBS_AI_MAX_TOKENS", &c.AI.MaxOutputTokens},
	} {
		if v := os.Getenv(e.key); v != "" {
			if n, err := strconv.Atoi(v); err == nil {
				*e.dst = n
			}
		}
	}
	if v := os.Getenv("OBS_HTTP_MAX_BODY_BYTES"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			c.HTTP.MaxBodyBytes = n
		}
	}
	if v := os.Getenv("OBS_INGEST_SPOOL_DIR"); v != "" {
		c.Ingest.SpoolDir = v
	}
	if v := os.Getenv("OBS_AI_TIMEOUT"); v != "" {
		if d, err := time.ParseDuration(v); err == nil {
			c.AI.Timeout = d
		}
	}
	if v := os.Getenv("OBS_SAMPLING_SLOW_MS"); v != "" {
		if n, err := strconv.ParseInt(v, 10, 64); err == nil {
			c.Sampling.SlowThresholdMs = n
		}
	}
	if v := os.Getenv("OBS_BUS"); v != "" {
		c.Bus.Driver = v
	}
	if v := os.Getenv("OBS_KAFKA_BROKERS"); v != "" {
		c.Bus.Kafka.Brokers = strings.Split(v, ",")
	}
	if v := os.Getenv("OBS_AUTH_MODE"); v != "" {
		c.Auth.Mode = v
	}
	if v := os.Getenv("OBS_BOOTSTRAP_ADMIN_TOKEN"); v != "" {
		c.Auth.BootstrapAdminToken = v
	}
	if v := os.Getenv("OBS_LDAP_URL"); v != "" {
		c.Auth.LDAP.URL = v
	}
	if v := os.Getenv("OBS_LDAP_BIND_DN"); v != "" {
		c.Auth.LDAP.BindDN = v
	}
	if v := os.Getenv("OBS_LDAP_BIND_PASSWORD"); v != "" {
		c.Auth.LDAP.BindPassword = v
	}
	if v := os.Getenv("OBS_LDAP_BASE_DN"); v != "" {
		c.Auth.LDAP.BaseDN = v
	}
	if v := os.Getenv("OBS_SESSION_SECRET"); v != "" {
		c.Auth.SessionSecret = v
	}
	if v := os.Getenv("OBS_JUDGE_BASE_URL"); v != "" {
		c.Eval.Judge.BaseURL = v
	}
	if v := os.Getenv("OBS_JUDGE_MODEL"); v != "" {
		c.Eval.Judge.Model = v
	}
	if v := os.Getenv("OBS_JUDGE_API_KEY"); v != "" {
		c.Eval.Judge.APIKey = v
	}
	if v := os.Getenv("OBS_JUDGE_MOCK"); v == "1" || v == "true" {
		c.Eval.Judge.Mock = true
	}
	if v := os.Getenv("OBS_EVAL_ENABLED"); v == "0" || v == "false" {
		c.Eval.Enabled = false
	}
	if v := os.Getenv("OBS_EVAL_LOOKBACK_MIN"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			c.Eval.Lookback = time.Duration(n) * time.Minute
		}
	}
	if v := os.Getenv("OBS_EVAL_BATCH"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			c.Eval.BatchSize = n
		}
	}
	if v := os.Getenv("OBS_EVAL_SAMPLE_PERCENT"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 1 && n <= 100 {
			c.Eval.SamplePercent = n
		}
	}
	if v := os.Getenv("OBS_EVAL_MAX_PER_DAY"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			c.Eval.MaxPerDay = n
		}
	}
	if v := os.Getenv("OBS_RATE_LIMIT"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			c.Ingest.RateLimitPerSecond = n
		}
	}
}

// Validate rejects configurations that cannot work, early and loudly.
func (c *Config) Validate() error {
	switch c.Role {
	case "all", "ingest", "query", "writer":
	default:
		return fmt.Errorf("unknown role %q (want all|ingest|query|writer)", c.Role)
	}
	switch c.Storage.Driver {
	case "sqlite":
		if c.Role == "ingest" {
			// ingest is stateless in production; a local sqlite is only valid
			// for the all-in-one shape.
			return fmt.Errorf("role=ingest requires bus=kafka and stateless storage")
		}
	case "clickhouse":
		if len(c.Storage.ClickHouse.Addrs) == 0 {
			return fmt.Errorf("storage=clickhouse requires storage.clickhouse.addrs")
		}
	default:
		return fmt.Errorf("unknown storage driver %q", c.Storage.Driver)
	}
	switch c.Bus.Driver {
	case "memory":
	case "kafka":
		// The Kafka bus is configured but not implemented: there is no producer
		// or consumer, so a split ingest/writer deployment would silently write
		// nowhere. Fail loudly instead.
		return fmt.Errorf("bus.driver=kafka is not implemented yet; use bus.driver=memory with --role=all")
	default:
		return fmt.Errorf("unknown bus driver %q", c.Bus.Driver)
	}
	if c.Bus.Driver == "kafka" && len(c.Bus.Kafka.Brokers) == 0 {
		return fmt.Errorf("bus=kafka requires bus.kafka.brokers")
	}
	if c.Role == "ingest" && c.Bus.Driver != "kafka" {
		return fmt.Errorf("role=ingest requires bus=kafka")
	}
	if c.Retention.MetadataDays < 1 && c.Retention.Keep == "" {
		return fmt.Errorf("retention.metadata_days must be >= 1 (or set retention.keep)")
	}
	if c.Retention.Keep != "" {
		if _, ok := ParseKeep(c.Retention.Keep); !ok {
			return fmt.Errorf("retention.keep must look like 3h / 90m / 7d, got %q", c.Retention.Keep)
		}
	}
	if c.Ingest.Shards < 1 || c.Ingest.QueueSize < 128 {
		return fmt.Errorf("ingest shards/queue_size too small")
	}
	// Archiving to object storage is documented but not implemented: Prune only
	// deletes expired content. Turning it on used to look successful while
	// nothing was archived (and the data was still gone after content_days).
	if c.Retention.Archive {
		return fmt.Errorf("retention.archive is not implemented yet (Prune deletes expired content instead of archiving it); set retention.archive=false or raise retention.content_days")
	}
	return nil
}

// ParseKeep parses "15m" / "3h" / "7d" into milliseconds.
func ParseKeep(s string) (int64, bool) {
	s = strings.TrimSpace(strings.ToLower(s))
	if s == "" {
		return 0, false
	}
	unit := s[len(s)-1]
	num := s[:len(s)-1]
	v, err := strconv.ParseFloat(num, 64)
	if err != nil || v <= 0 {
		return 0, false
	}
	switch unit {
	case 'm':
		return int64(v * 60_000), true
	case 'h':
		return int64(v * 3600_000), true
	case 'd':
		return int64(v * 86400_000), true
	}
	return 0, false
}

// KeepMs returns the configured raw-data window in ms (0 = use days).
func (c RetentionConfig) KeepMs() int64 {
	if c.Keep == "" {
		return 0
	}
	if ms, ok := ParseKeep(c.Keep); ok {
		return ms
	}
	return 0
}
