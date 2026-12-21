// Package components defines the fixed infrastructure component catalog.
// Every KPI, instance column and instance series shares the same MetricSpec
// query so overview and instance pages cannot drift.
package components

import (
	"fmt"
	"regexp"
	"sort"
	"strings"
)

type MetricSpec struct {
	ID    string `json:"id"`
	Label string `json:"label"`
	Unit  string `json:"unit"`
	Query string `json:"query"`
	Agg   string `json:"agg"`
}

type ComponentSpec struct {
	ID             string       `json:"id"`
	Kind           string       `json:"kind"`
	DisplayName    string       `json:"display_name"`
	Exporter       string       `json:"exporter"`
	PresenceQuery  string       `json:"presence_query"`
	InstanceLabel  string       `json:"instance_label"`
	Overview       []MetricSpec `json:"overview"`
	InstanceCols   []MetricSpec `json:"instance_cols"`
	InstanceSeries []MetricSpec `json:"instance_series"`
}

var (
	registry   map[string]map[string]ComponentSpec
	instanceRe = regexp.MustCompile(`^[A-Za-z0-9._:/-]{1,200}$`)
)

func init() {
	registry = map[string]map[string]ComponentSpec{
		"host": {
			"linux": {
				ID: "linux", Kind: "host", DisplayName: "Linux 主机", Exporter: "node_exporter",
				PresenceQuery: `up{job=~".*node.*"}`, InstanceLabel: "instance",
				Overview: []MetricSpec{
					{ID: "cpu", Label: "CPU 使用率", Unit: "percent", Agg: "avg", Query: `100 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100`},
					{ID: "memory", Label: "内存使用率", Unit: "percent", Agg: "avg", Query: `100 * (1 - sum(node_memory_MemAvailable_bytes) / sum(node_memory_MemTotal_bytes))`},
					{ID: "disk", Label: "磁盘使用率", Unit: "percent", Agg: "avg", Query: `100 * (1 - sum(node_filesystem_avail_bytes) / sum(node_filesystem_size_bytes))`},
					{ID: "load1", Label: "1 分钟负载", Unit: "short", Agg: "avg", Query: `avg(node_load1)`},
				},
				InstanceCols: []MetricSpec{
					{ID: "cpu_by_instance", Label: "CPU", Unit: "percent", Agg: "avg", Query: `100 - avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])) * 100`},
					{ID: "memory_by_instance", Label: "内存", Unit: "percent", Agg: "avg", Query: `100 * (1 - sum by (instance) (node_memory_MemAvailable_bytes) / sum by (instance) (node_memory_MemTotal_bytes))`},
				},
				InstanceSeries: []MetricSpec{
					{ID: "cpu_series", Label: "CPU 使用率", Unit: "percent", Agg: "avg", Query: `100 - avg by (instance) (rate(node_cpu_seconds_total{mode="idle",instance="${instance}"}[5m])) * 100`},
					{ID: "memory_series", Label: "内存使用率", Unit: "percent", Agg: "avg", Query: `100 * (1 - sum by (instance) (node_memory_MemAvailable_bytes{instance="${instance}"}) / sum by (instance) (node_memory_MemTotal_bytes{instance="${instance}"}))`},
					{ID: "load1_series", Label: "1 分钟负载", Unit: "short", Agg: "avg", Query: `avg by (instance) (node_load1{instance="${instance}"})`},
				},
			},
		},
		"container": {
			"kubernetes": {
				ID: "kubernetes", Kind: "container", DisplayName: "Kubernetes 容器", Exporter: "cAdvisor / kube-state-metrics",
				PresenceQuery: `container_last_seen{container!=""}`, InstanceLabel: "container",
				Overview: []MetricSpec{
					{ID: "running", Label: "运行中容器", Unit: "short", Agg: "sum", Query: `count(container_last_seen{state="running",container!=""})`},
					{ID: "cpu", Label: "CPU 使用率", Unit: "percent", Agg: "sum", Query: `100 * sum(rate(container_cpu_usage_seconds_total{container!=""}[5m]))`},
					{ID: "memory", Label: "内存使用量", Unit: "bytes", Agg: "sum", Query: `sum(container_memory_working_set_bytes{container!=""})`},
				},
				InstanceCols: []MetricSpec{
					{ID: "cpu_by_container", Label: "CPU", Unit: "percent", Agg: "sum", Query: `100 * sum by (container) (rate(container_cpu_usage_seconds_total{container!=""}[5m]))`},
					{ID: "memory_by_container", Label: "内存", Unit: "bytes", Agg: "sum", Query: `sum by (container) (container_memory_working_set_bytes{container!=""})`},
					{ID: "restarts_by_container", Label: "重启", Unit: "short", Agg: "sum", Query: `sum by (container) (increase(kube_pod_container_status_restarts_total{container!=""}[5m]))`},
				},
				InstanceSeries: []MetricSpec{
					{ID: "cpu_series", Label: "CPU 使用率", Unit: "percent", Agg: "sum", Query: `100 * sum by (container) (rate(container_cpu_usage_seconds_total{container!="",container="${instance}"}[5m]))`},
					{ID: "memory_series", Label: "内存使用量", Unit: "bytes", Agg: "sum", Query: `sum by (container) (container_memory_working_set_bytes{container!="",container="${instance}"})`},
				},
			},
		},
		"db": {
			"postgres": {
				ID: "postgres", Kind: "db", DisplayName: "PostgreSQL", Exporter: "postgres_exporter",
				PresenceQuery: `pg_up`, InstanceLabel: "instance",
				Overview: []MetricSpec{
					{ID: "connections", Label: "连接数", Unit: "short", Agg: "sum", Query: `sum(pg_stat_activity_count)`},
					{ID: "commits", Label: "提交速率", Unit: "reqps", Agg: "sum", Query: `sum(rate(pg_stat_database_xact_commit[5m]))`},
					{ID: "rollbacks", Label: "回滚速率", Unit: "reqps", Agg: "sum", Query: `sum(rate(pg_stat_database_xact_rollback[5m]))`},
					{ID: "cache_hit", Label: "缓存命中率", Unit: "percentunit", Agg: "avg", Query: `sum(rate(pg_stat_database_blks_hit[5m])) / clamp_min(sum(rate(pg_stat_database_blks_hit[5m])) + sum(rate(pg_stat_database_blks_read[5m])), 1e-9)`},
				},
				InstanceCols: []MetricSpec{
					{ID: "connections_by_instance", Label: "连接", Unit: "short", Agg: "sum", Query: `sum by (instance) (pg_stat_activity_count)`},
					{ID: "commits_by_instance", Label: "提交/秒", Unit: "reqps", Agg: "sum", Query: `sum by (instance) (rate(pg_stat_database_xact_commit[5m]))`},
				},
				InstanceSeries: []MetricSpec{
					{ID: "connections_series", Label: "连接数", Unit: "short", Agg: "sum", Query: `sum by (instance) (pg_stat_activity_count{instance="${instance}"})`},
					{ID: "commits_series", Label: "提交速率", Unit: "reqps", Agg: "sum", Query: `sum by (instance) (rate(pg_stat_database_xact_commit{instance="${instance}"}[5m]))`},
				},
			},
			"mysql": {
				ID: "mysql", Kind: "db", DisplayName: "MySQL", Exporter: "mysqld_exporter",
				PresenceQuery: `mysql_up`, InstanceLabel: "instance",
				Overview: []MetricSpec{
					{ID: "up", Label: "在线实例", Unit: "short", Agg: "sum", Query: `sum(mysql_up)`},
					{ID: "threads", Label: "连接线程", Unit: "short", Agg: "sum", Query: `sum(mysql_global_status_threads_connected)`},
					{ID: "qps", Label: "查询速率", Unit: "reqps", Agg: "sum", Query: `sum(rate(mysql_global_status_queries[5m]))`},
					{ID: "slow", Label: "慢查询速率", Unit: "reqps", Agg: "sum", Query: `sum(rate(mysql_global_status_slow_queries[5m]))`},
				},
				InstanceCols: []MetricSpec{
					{ID: "threads_by_instance", Label: "连接", Unit: "short", Agg: "sum", Query: `sum by (instance) (mysql_global_status_threads_connected)`},
					{ID: "qps_by_instance", Label: "QPS", Unit: "reqps", Agg: "sum", Query: `sum by (instance) (rate(mysql_global_status_queries[5m]))`},
				},
				InstanceSeries: []MetricSpec{
					{ID: "threads_series", Label: "连接线程", Unit: "short", Agg: "sum", Query: `sum by (instance) (mysql_global_status_threads_connected{instance="${instance}"})`},
					{ID: "qps_series", Label: "查询速率", Unit: "reqps", Agg: "sum", Query: `sum by (instance) (rate(mysql_global_status_queries{instance="${instance}"}[5m]))`},
				},
			},
		},
		"middleware": {
			"redis": {
				ID: "redis", Kind: "middleware", DisplayName: "Redis", Exporter: "redis_exporter",
				PresenceQuery: `redis_up`, InstanceLabel: "instance",
				Overview: []MetricSpec{
					{ID: "clients", Label: "连接客户端", Unit: "short", Agg: "sum", Query: `sum(redis_connected_clients)`},
					{ID: "ops", Label: "命令速率", Unit: "reqps", Agg: "sum", Query: `sum(rate(redis_commands_processed_total[5m]))`},
					{ID: "memory", Label: "内存使用率", Unit: "percentunit", Agg: "avg", Query: `sum(redis_memory_used_bytes) / clamp_min(sum(redis_memory_max_bytes), 1)`},
				},
				InstanceCols: []MetricSpec{
					{ID: "clients_by_instance", Label: "客户端", Unit: "short", Agg: "sum", Query: `sum by (instance) (redis_connected_clients)`},
					{ID: "ops_by_instance", Label: "命令/秒", Unit: "reqps", Agg: "sum", Query: `sum by (instance) (rate(redis_commands_processed_total[5m]))`},
				},
				InstanceSeries: []MetricSpec{
					{ID: "clients_series", Label: "客户端数", Unit: "short", Agg: "sum", Query: `sum by (instance) (redis_connected_clients{instance="${instance}"})`},
					{ID: "ops_series", Label: "命令速率", Unit: "reqps", Agg: "sum", Query: `sum by (instance) (rate(redis_commands_processed_total{instance="${instance}"}[5m]))`},
				},
			},
			"kafka": {
				ID: "kafka", Kind: "middleware", DisplayName: "Kafka", Exporter: "kafka_exporter",
				PresenceQuery: `kafka_brokers`, InstanceLabel: "instance",
				Overview: []MetricSpec{
					{ID: "brokers", Label: "Broker", Unit: "short", Agg: "sum", Query: `sum(kafka_brokers)`},
					{ID: "messages", Label: "消息速率", Unit: "reqps", Agg: "sum", Query: `sum(rate(kafka_server_brokertopicmetrics_messages_in_total[5m]))`},
					{ID: "lag", Label: "消费积压", Unit: "short", Agg: "sum", Query: `sum(kafka_consumergroup_lag)`},
				},
				InstanceCols: []MetricSpec{
					{ID: "messages_by_instance", Label: "消息/秒", Unit: "reqps", Agg: "sum", Query: `sum by (instance) (rate(kafka_server_brokertopicmetrics_messages_in_total[5m]))`},
					{ID: "lag_by_instance", Label: "消费积压", Unit: "short", Agg: "sum", Query: `sum by (instance) (kafka_consumergroup_lag)`},
				},
				InstanceSeries: []MetricSpec{
					{ID: "messages_series", Label: "消息速率", Unit: "reqps", Agg: "sum", Query: `sum by (instance) (rate(kafka_server_brokertopicmetrics_messages_in_total{instance="${instance}"}[5m]))`},
					{ID: "lag_series", Label: "消费积压", Unit: "short", Agg: "sum", Query: `sum by (instance) (kafka_consumergroup_lag{instance="${instance}"})`},
				},
			},
		},
	}
}

func Get(kind, component string) (ComponentSpec, bool) {
	spec, ok := registry[kind][component]
	return spec, ok
}

func List(kind string) []ComponentSpec {
	items := []ComponentSpec{}
	for _, spec := range registry[kind] {
		items = append(items, spec)
	}
	sort.Slice(items, func(i, j int) bool { return items[i].DisplayName < items[j].DisplayName })
	return items
}

func Validate() error {
	for kind, entries := range registry {
		for id, spec := range entries {
			if spec.ID != id || spec.Kind != kind {
				return fmt.Errorf("component registry key mismatch: %s/%s", kind, id)
			}
			if strings.TrimSpace(spec.PresenceQuery) == "" || strings.TrimSpace(spec.Exporter) == "" {
				return fmt.Errorf("%s/%s missing presence query or exporter", kind, id)
			}
			if len(spec.InstanceSeries) > 8 {
				return fmt.Errorf("%s/%s has %d instance series, max 8", kind, id, len(spec.InstanceSeries))
			}
			ids := map[string]bool{}
			for _, list := range [][]MetricSpec{spec.Overview, spec.InstanceCols, spec.InstanceSeries} {
				for _, metric := range list {
					if metric.ID == "" || metric.Label == "" || metric.Query == "" {
						return fmt.Errorf("%s/%s has incomplete metric spec", kind, id)
					}
					if ids[metric.ID] {
						return fmt.Errorf("%s/%s duplicate metric id %q", kind, id, metric.ID)
					}
					ids[metric.ID] = true
				}
			}
		}
	}
	return nil
}

func ValidInstanceName(name string) bool {
	return instanceRe.MatchString(strings.TrimSpace(name))
}
