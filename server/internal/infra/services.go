package infra

import (
	"context"
	"sort"
)

// ---------------------------------------------------------------------------
// 数据库 / 中间件：GET /api/v1/infra/db、GET /api/v1/infra/middleware
// ---------------------------------------------------------------------------
//
// 两个端点形状完全一样（同一套字段、同一套口径），区别只是引擎清单：/db 列
// postgres、mysql，/middleware 列 redis、kafka。枚举一律靠各引擎的"存在性指标"
// （pg_up / mysql_up / redis_up / kafka_brokers）：有序列 = 监控里确实采到了这个实例。
//
// 字段缺失给 null 而不是 0：某引擎没有 qps 指标（或 exporter 没开）时，页面应该
// 显示"—"，而不是一个看起来"0 QPS、很健康"的假数值。

// engineSpec 描述一种引擎：每个字段是一条 PromQL，空串表示该引擎没有这项指标
// （对应字段恒为 null）。
type engineSpec struct {
	engine string
	// up 是枚举表达式，值用来判定状态。
	up string
	// counted 表示 up 指标是"计数型"：kafka_brokers 的值是 broker 个数，>0 即 up；
	// 否则按 1=up / 0=down 解释。
	counted bool

	qps     string // 每秒请求/事务数
	conns   string // 当前连接数
	p95     string // 请求延迟 p95（毫秒）
	hitRate string // 命中率（百分比）
	lag     string // 复制/消费滞后
}

// databaseEngines 是 /api/v1/infra/db 的引擎清单。
var databaseEngines = []engineSpec{
	{
		engine: "postgres",
		up:     `pg_up`,
		// qps = 每秒提交 + 每秒回滚（都算一次事务），排除 template 库。
		qps: `sum by (instance) (rate(pg_stat_database_xact_commit{datname!~"template.*"}[5m])) + sum by (instance) (rate(pg_stat_database_xact_rollback{datname!~"template.*"}[5m]))`,
		// conns = 各库后端连接数之和（pg_stat_database_numbackends）。
		conns: `sum by (instance) (pg_stat_database_numbackends{datname!~"template.*"})`,
		// p95 需要 query 耗时直方图；postgres_exporter 默认不带，公司监控里没有
		// pg_query_duration_seconds_bucket 时该字段为 null。
		p95: `1000 * histogram_quantile(0.95, sum by (instance, le) (rate(pg_query_duration_seconds_bucket[5m])))`,
		// 命中率 = 缓存命中块 / (命中 + 读盘)。
		hitRate: `100 * sum by (instance) (rate(pg_stat_database_blks_hit[5m])) / (sum by (instance) (rate(pg_stat_database_blks_hit[5m])) + sum by (instance) (rate(pg_stat_database_blks_read[5m])))`,
		// 复制滞后（秒）；主库上没有这个指标 → null。
		lag: `max by (instance) (pg_replication_lag_seconds)`,
	},
	{
		engine: "mysql",
		up:     `mysql_up`,
		qps:    `sum by (instance) (rate(mysql_global_status_queries[5m]))`,
		conns:  `max by (instance) (mysql_global_status_threads_connected)`,
		p95:    `1000 * histogram_quantile(0.95, sum by (instance, le) (rate(mysql_query_duration_seconds_bucket[5m])))`,
		// 命中率 = 1 − 从磁盘读 / 全部请求（InnoDB buffer pool）。
		hitRate: `100 * (1 - sum by (instance) (rate(mysql_global_status_innodb_buffer_pool_reads[5m])) / sum by (instance) (rate(mysql_global_status_innodb_buffer_pool_read_requests[5m])))`,
		// 主从延迟（秒）；主库上 → null。
		lag: `max by (instance) (mysql_slave_status_seconds_behind_master)`,
	},
}

// middlewareEngines 是 /api/v1/infra/middleware 的引擎清单。
var middlewareEngines = []engineSpec{
	{
		engine: "redis",
		up:     `redis_up`,
		qps:    `sum by (instance) (rate(redis_commands_processed_total[5m]))`,
		conns:  `max by (instance) (redis_connected_clients)`,
		p95:    `1000 * histogram_quantile(0.95, sum by (instance, le) (rate(redis_command_duration_seconds_bucket[5m])))`,
		// 命中率 = 命中 / (命中 + 未命中)。
		hitRate: `100 * sum by (instance) (rate(redis_keyspace_hits_total[5m])) / (sum by (instance) (rate(redis_keyspace_hits_total[5m])) + sum by (instance) (rate(redis_keyspace_misses_total[5m])))`,
		// redis 没有统一口径的"主从延迟秒数"指标，lag 恒为 null（不猜一个近似的）。
	},
	{
		engine: "kafka",
		up:     `kafka_brokers`,
		// counted：kafka_brokers 是 broker 个数（3 也是健康），不是 0/1。
		counted: true,
		qps:     `sum by (instance) (rate(kafka_server_brokertopicmetrics_messages_in_total[5m]))`,
		conns:   `sum by (instance) (kafka_server_socket_server_metrics_connection_count)`,
		p95:     `1000 * histogram_quantile(0.95, sum by (instance, le) (rate(kafka_request_duration_seconds_bucket[5m])))`,
		// 消费滞后：按 consumer group 汇总到实例上。
		lag: `sum by (instance) (kafka_consumergroup_lag)`,
	},
}

// ServiceRow 是数据库 / 中间件列表的一行（两个端点共用）。
type ServiceRow struct {
	Name   string `json:"name"`   // instance 标签值
	Engine string `json:"engine"` // postgres | mysql | redis | kafka
	Status string `json:"status"` // up | down | unknown
	// 以下字段可空：null 表示该引擎没有这项指标，而不是 0。
	QPS          *float64 `json:"qps"`
	Conns        *float64 `json:"conns"`
	LatencyP95Ms *float64 `json:"latency_p95_ms"`
	HitRatePct   *float64 `json:"hit_rate_pct"`
	Lag          *float64 `json:"lag"`
}

// Database 返回数据库列表。
func (c *Client) Database(ctx context.Context, toMs int64) ([]ServiceRow, error) {
	return c.services(ctx, databaseEngines, toMs)
}

// Middleware 返回中间件列表。
func (c *Client) Middleware(ctx context.Context, toMs int64) ([]ServiceRow, error) {
	return c.services(ctx, middlewareEngines, toMs)
}

// services 按引擎清单逐个枚举实例、再逐字段补值。
//
// 查询次数 = Σ(1 + 有表达式的字段数)：prometheus 没有批量查询接口，一个字段一次
// 往返是这条路径的下限；每个引擎的表都很短（≤4 个引擎 × ≤6 个字段），一次请求
// 的量级是十几个小查询，远低于把整窗数据拉回来的开销。
func (c *Client) services(ctx context.Context, specs []engineSpec, toMs int64) ([]ServiceRow, error) {
	rows := []ServiceRow{}
	for _, spec := range specs {
		series, err := c.instant(ctx, spec.up, toMs)
		if err != nil {
			return nil, err
		}
		// instance → rows 下标：枚举与取值两侧都用 instance 归并。
		index := make(map[string]int, len(series))
		for _, s := range series {
			name := instanceOf(s.Labels)
			if name == "" {
				continue
			}
			if _, dup := index[name]; dup {
				continue
			}
			v, ok := lastValue(s)
			index[name] = len(rows)
			rows = append(rows, ServiceRow{Name: name, Engine: spec.engine, Status: engineStatus(v, ok, spec.counted)})
		}
		if len(index) == 0 {
			// 这个引擎在监控里一个实例都没有：跳过它的取值查询，一个往返都不多发。
			continue
		}
		fields := []struct {
			expr string
			set  func(*ServiceRow, float64)
		}{
			{spec.qps, func(r *ServiceRow, v float64) { r.QPS = &v }},
			{spec.conns, func(r *ServiceRow, v float64) { r.Conns = &v }},
			{spec.p95, func(r *ServiceRow, v float64) { r.LatencyP95Ms = &v }},
			{spec.hitRate, func(r *ServiceRow, v float64) { r.HitRatePct = &v }},
			{spec.lag, func(r *ServiceRow, v float64) { r.Lag = &v }},
		}
		for _, f := range fields {
			if f.expr == "" {
				continue
			}
			values, err := c.instantBy(ctx, f.expr, toMs, instanceOf)
			if err != nil {
				return nil, err
			}
			for name, v := range values {
				if i, ok := index[name]; ok {
					f.set(&rows[i], v)
				}
			}
		}
	}
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Engine != rows[j].Engine {
			return rows[i].Engine < rows[j].Engine
		}
		return rows[i].Name < rows[j].Name
	})
	return rows, nil
}

// engineStatus 判定数据库/中间件状态：counted 型指标（kafka_brokers）>0 即 up，
// 其余按 1=up / 0=down。
func engineStatus(v float64, ok bool, counted bool) string {
	if !ok {
		return statusUnknown
	}
	if counted {
		if v > 0 {
			return statusUp
		}
		return statusDown
	}
	return upStatus(v, true)
}
