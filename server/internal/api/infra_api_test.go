package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"testing"

	"github.com/obsplatform/obs/server/internal/config"
)

// ---------------------------------------------------------------------------
// 基础设施只读聚合端点（/api/v1/infra/*）
// ---------------------------------------------------------------------------
//
// 所有测试都打一个假的 Prometheus：它不是"随便返回点什么"，而是按表达式查表返回
// 固定样本，所以下面每一行断言都是在核对"表达式 → 字段"的手算结果（例如 cpu 表达式
// 返回 12.5 就必须出现在 cpu_pct=12.5，不是随便一个非零值）。

// 下面这些常量是 internal/infra 里口径的逐字副本：表达式一旦被改动，测试会立刻
// 失败，而不是悄悄改掉页面上数字的含义。
const (
	tHostUpT    = `up{job=~"node.*"%s}`
	tHostUnameT = `node_uname_info{%s}`
	tHostCPUT   = `100 * (1 - avg by (instance) (rate(node_cpu_seconds_total{mode="idle"%s}[5m])))`
	tHostMemT   = `100 * (1 - node_memory_MemAvailable_bytes{%s} / node_memory_MemTotal_bytes{%s})`
	tHostDiskT  = `max by (instance) (100 * (1 - node_filesystem_avail_bytes{fstype!~"tmpfs|overlay"%s} / node_filesystem_size_bytes{fstype!~"tmpfs|overlay"%s}))`
	tHostNetInT = `sum by (instance) (rate(node_network_receive_bytes_total{device!~"lo|veth.*|docker.*|br-.*"%s}[5m]))`
	tHostNetOT  = `sum by (instance) (rate(node_network_transmit_bytes_total{device!~"lo|veth.*|docker.*|br-.*"%s}[5m]))`

	tContainerInfo     = `kube_pod_container_info{container!=""}`
	tContainerCPU      = `sum by (container, pod, namespace) (rate(container_cpu_usage_seconds_total{container!=""}[5m]))`
	tContainerMem      = `sum by (container, pod, namespace) (container_memory_working_set_bytes{container!=""})`
	tContainerRestarts = `sum by (container, pod, namespace) (kube_pod_container_status_restarts_total)`
	tContainerUptime   = `time() - max by (container, pod, namespace) (container_start_time_seconds{container!=""})`
	tContainerNode     = `max by (namespace, pod, node) (kube_pod_info)`
	tContainerRunning  = `sum by (container, pod, namespace) (kube_pod_container_status_running)`
	tContainerWaiting  = `sum by (container, pod, namespace) (kube_pod_container_status_waiting)`

	tPostgresUp      = `pg_up`
	tPostgresQPS     = `sum by (instance) (rate(pg_stat_database_xact_commit{datname!~"template.*"}[5m])) + sum by (instance) (rate(pg_stat_database_xact_rollback{datname!~"template.*"}[5m]))`
	tPostgresConns   = `sum by (instance) (pg_stat_database_numbackends{datname!~"template.*"})`
	tPostgresHitRate = `100 * sum by (instance) (rate(pg_stat_database_blks_hit[5m])) / (sum by (instance) (rate(pg_stat_database_blks_hit[5m])) + sum by (instance) (rate(pg_stat_database_blks_read[5m])))`
	tMySQLUp         = `mysql_up`
	tRedisUp         = `redis_up`
	tRedisQPS        = `sum by (instance) (rate(redis_commands_processed_total[5m]))`
	tRedisHitRate    = `100 * sum by (instance) (rate(redis_keyspace_hits_total[5m])) / (sum by (instance) (rate(redis_keyspace_hits_total[5m])) + sum by (instance) (rate(redis_keyspace_misses_total[5m])))`
	tKafkaUp         = `kafka_brokers`
	tKafkaLag        = `sum by (instance) (kafka_consumergroup_lag)`
)

// 窗口两端都对齐到整分钟：parseRange 会把显式 from/to 吸附到分钟边界，
// 用对齐的值可以让断言直接比较"查询用的时刻"。
const (
	tFrom = int64(1700000040000)
	tTo   = int64(1700000100000)
)

// mockProm 记录每个表达式被调了几次（用来证明"一个请求内不重复枚举"），
// 并按表达式查表返回固定的 data.result。
type mockProm struct {
	mu      sync.Mutex
	instant map[string]int
	ranges  map[string]int
	steps   map[string]string // range 表达式 → step 参数
}

func (m *mockProm) instantCalls(expr string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.instant[expr]
}

func (m *mockProm) rangeCalls(expr string) int {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.ranges[expr]
}

func (m *mockProm) stepOf(expr string) string {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.steps[expr]
}

// writePromResult 写一个 Prometheus 成功响应；表里没有的表达式返回空结果
// （"这个指标不存在"不是错误，Prometheus 也是这么回的）。
func writePromResult(w http.ResponseWriter, resultJSON string) {
	if resultJSON == "" {
		resultJSON = "[]"
	}
	w.Header().Set("Content-Type", "application/json")
	_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":`+resultJSON+`}}`)
}

// newInfraServer 构造带 infra 路由的最小 Server：cfg.Sources.PrometheusURL 就是
// 指标源的注入点，不用起 store / ingest。
func newInfraServer(t *testing.T, promURL string) *Server {
	t.Helper()
	cfg := config.Default()
	cfg.Sources.PrometheusURL = promURL
	s := &Server{cfg: cfg, mux: http.NewServeMux()}
	s.infraRoutes()
	return s
}

// newMockProm 起一个假的 Prometheus。instant / ranged 的 key 是完整表达式，
// value 是 data.result 的 JSON 数组。
func newMockProm(t *testing.T, instant, ranged map[string]string) (*httptest.Server, *mockProm) {
	t.Helper()
	m := &mockProm{instant: map[string]int{}, ranges: map[string]int{}, steps: map[string]string{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if err := r.ParseForm(); err != nil {
			t.Errorf("parse form: %v", err)
		}
		expr := r.FormValue("query")
		switch r.URL.Path {
		case "/api/v1/query":
			m.mu.Lock()
			m.instant[expr]++
			m.mu.Unlock()
			writePromResult(w, instant[expr])
		case "/api/v1/query_range":
			m.mu.Lock()
			m.ranges[expr]++
			m.steps[expr] = r.FormValue("step")
			m.mu.Unlock()
			writePromResult(w, ranged[expr])
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(srv.Close)
	return srv, m
}

func isolateInfraPromEnv(t *testing.T) {
	t.Helper()
	t.Setenv("PROM_URL", "")
	t.Setenv("PROM_TOKEN", "")
	t.Setenv("PROM_USER", "")
	t.Setenv("PROM_PASS", "")
}

func infraURL(path, extra string) string {
	u := path + "?from=" + strconv.FormatInt(tFrom, 10) + "&to=" + strconv.FormatInt(tTo, 10)
	if extra != "" {
		u += "&" + extra
	}
	return u
}

func getInfra(t *testing.T, s *Server, path string) *httptest.ResponseRecorder {
	t.Helper()
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
	return rec
}

// hostExprFor 是 internal/infra 的主机表达式插槽在测试侧的同构写法：
// 列表页传空串（全部实例），详情页传 instance 标签值。
func hostExprFor(tmpl, instance string) string {
	if instance == "" {
		return strings.ReplaceAll(tmpl, "%s", "")
	}
	return strings.ReplaceAll(tmpl, "%s", `,instance="`+instance+`"`)
}

// 主机列表：cpu/mem/disk/net 按 instance 归并成一行，指标缺失的字段是 null 而不是 0；
// 枚举只做一次。
func TestInfraHostsAggregatesPerInstance(t *testing.T) {
	isolateInfraPromEnv(t)
	const (
		h1 = "10.0.0.1:9100"
		h2 = "10.0.0.2:9100"
	)
	prom, mock := newMockProm(t, map[string]string{
		hostExprFor(tHostUpT, ""): `[{"metric":{"instance":"` + h1 + `","job":"node","region":"cn-hangzhou"},"value":[1700000100,"1"]},
			{"metric":{"instance":"` + h2 + `","job":"node","region":"cn-beijing"},"value":[1700000100,"0"]}]`,
		hostExprFor(tHostCPUT, ""): `[{"metric":{"instance":"` + h1 + `"},"value":[1700000100,"12.5"]}]`,
		hostExprFor(tHostMemT, ""): `[{"metric":{"instance":"` + h1 + `"},"value":[1700000100,"75"]},
			{"metric":{"instance":"` + h2 + `"},"value":[1700000100,"50"]}]`,
		hostExprFor(tHostDiskT, ""): `[{"metric":{"instance":"` + h1 + `"},"value":[1700000100,"41.5"]},
			{"metric":{"instance":"` + h2 + `"},"value":[1700000100,"99.5"]}]`,
		hostExprFor(tHostNetInT, ""): `[{"metric":{"instance":"` + h1 + `"},"value":[1700000100,"1024"]},
			{"metric":{"instance":"` + h2 + `"},"value":[1700000100,"0"]}]`,
		hostExprFor(tHostNetOT, ""): `[{"metric":{"instance":"` + h1 + `"},"value":[1700000100,"2048"]},
			{"metric":{"instance":"` + h2 + `"},"value":[1700000100,"0"]}]`,
	}, nil)
	s := newInfraServer(t, prom.URL)

	rec := getInfra(t, s, infraURL("/api/v1/infra/hosts", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Source string `json:"source"`
		Total  int    `json:"total"`
		Rows   []struct {
			Name      string            `json:"name"`
			Status    string            `json:"status"`
			CPUPct    *float64          `json:"cpu_pct"`
			MemPct    *float64          `json:"mem_pct"`
			DiskPct   *float64          `json:"disk_pct"`
			NetInBps  *float64          `json:"net_in_bps"`
			NetOutBps *float64          `json:"net_out_bps"`
			Region    string            `json:"region"`
			Labels    map[string]string `json:"labels"`
		} `json:"rows"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if resp.Source != "prometheus" {
		t.Errorf("source = %q, want prometheus", resp.Source)
	}
	if resp.Total != 2 || len(resp.Rows) != 2 {
		t.Fatalf("total = %d, rows = %d, want 2/2 (%s)", resp.Total, len(resp.Rows), rec.Body.String())
	}
	// 按名字排序：10.0.0.1 在前。
	live, down := resp.Rows[0], resp.Rows[1]
	if live.Name != h1 || down.Name != h2 {
		t.Fatalf("rows order = %q,%q", live.Name, down.Name)
	}
	if live.Status != "up" || down.Status != "down" {
		t.Errorf("status = %q,%q want up,down", live.Status, down.Status)
	}
	if live.CPUPct == nil || *live.CPUPct != 12.5 {
		t.Errorf("cpu_pct = %v, want 12.5", live.CPUPct)
	}
	if live.MemPct == nil || *live.MemPct != 75 {
		t.Errorf("mem_pct = %v, want 75", live.MemPct)
	}
	if live.DiskPct == nil || *live.DiskPct != 41.5 {
		t.Errorf("disk_pct = %v, want 41.5", live.DiskPct)
	}
	if live.NetInBps == nil || *live.NetInBps != 1024 || live.NetOutBps == nil || *live.NetOutBps != 2048 {
		t.Errorf("net = %v/%v, want 1024/2048", live.NetInBps, live.NetOutBps)
	}
	if live.Region != "cn-hangzhou" {
		t.Errorf("region = %q, want cn-hangzhou", live.Region)
	}
	if live.Labels["job"] != "node" {
		t.Errorf("labels = %+v, want job=node", live.Labels)
	}
	// 没有 cpu 序列的机器：null 而不是 0（否则页面会显示"0% CPU，很空闲"）。
	if down.CPUPct != nil {
		t.Errorf("cpu_pct = %v, want null", *down.CPUPct)
	}
	if !strings.Contains(rec.Body.String(), `"cpu_pct":null`) {
		t.Errorf("body 里应有 cpu_pct:null：%s", rec.Body.String())
	}
	// 真的是 0（net_in=0）时不能变成 null：0 与"没数据"必须区分。
	if down.NetInBps == nil || *down.NetInBps != 0 {
		t.Errorf("net_in_bps = %v, want 0 (不是 null)", down.NetInBps)
	}
	// 枚举只做一次：一个列表请求不重复打 up。
	if n := mock.instantCalls(hostExprFor(tHostUpT, "")); n != 1 {
		t.Errorf("up 被查询 %d 次, want 1", n)
	}
}

// 没有数据时 rows 必须是 []：前端不该区分 null 与空数组。
func TestInfraListEndpointsReturnEmptyArrays(t *testing.T) {
	isolateInfraPromEnv(t)
	prom, _ := newMockProm(t, nil, nil)
	s := newInfraServer(t, prom.URL)

	for _, path := range []string{
		"/api/v1/infra/hosts",
		"/api/v1/infra/containers",
		"/api/v1/infra/db",
		"/api/v1/infra/middleware",
	} {
		rec := getInfra(t, s, infraURL(path, ""))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s status = %d; body = %s", path, rec.Code, rec.Body.String())
		}
		var resp struct {
			Total int               `json:"total"`
			Rows  []json.RawMessage `json:"rows"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("%s decode: %v (%s)", path, err, rec.Body.String())
		}
		if resp.Total != 0 || len(resp.Rows) != 0 {
			t.Errorf("%s total = %d, rows = %d, want 0/0", path, resp.Total, len(resp.Rows))
		}
		if !strings.Contains(rec.Body.String(), `"rows":[]`) {
			t.Errorf("%s body 里 rows 应是 []：%s", path, rec.Body.String())
		}
	}
}

// 未配置数据源：503 + 与 /api/v1/query 完全一致的可执行提示（不是空结果）。
func TestInfraNotConfiguredReturns503(t *testing.T) {
	isolateInfraPromEnv(t)
	s := newInfraServer(t, "")

	for _, path := range []string{
		"/api/v1/infra/hosts",
		"/api/v1/infra/hosts/10.0.0.1:9100",
		"/api/v1/infra/containers",
		"/api/v1/infra/db",
		"/api/v1/infra/middleware",
	} {
		rec := getInfra(t, s, infraURL(path, ""))
		if rec.Code != http.StatusServiceUnavailable {
			t.Fatalf("%s status = %d, want 503; body = %s", path, rec.Code, rec.Body.String())
		}
		var resp struct {
			Error string `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("%s decode: %v (%s)", path, err, rec.Body.String())
		}
		if want := "指标数据源未配置：请设置 PROM_URL（Prometheus 协议）"; resp.Error != want {
			t.Errorf("%s error = %q, want %q", path, resp.Error, want)
		}
	}
}

// 上游报错 → 502（不是 400、也不是 200+空结果）。
func TestInfraUpstreamFailureReturns502(t *testing.T) {
	isolateInfraPromEnv(t)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = io.WriteString(w, `{"status":"error","errorType":"internal","error":"storage exploded"}`)
	}))
	t.Cleanup(srv.Close)
	s := newInfraServer(t, srv.URL)

	for _, path := range []string{
		"/api/v1/infra/hosts",
		"/api/v1/infra/hosts/10.0.0.1:9100",
		"/api/v1/infra/containers",
		"/api/v1/infra/db",
		"/api/v1/infra/middleware",
	} {
		rec := getInfra(t, s, infraURL(path, ""))
		if rec.Code != http.StatusBadGateway {
			t.Fatalf("%s status = %d, want 502; body = %s", path, rec.Code, rec.Body.String())
		}
		var resp struct {
			Error string `json:"error"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("%s decode: %v (%s)", path, err, rec.Body.String())
		}
		if !strings.Contains(resp.Error, "storage exploded") {
			t.Errorf("%s error = %q，应透出上游原因", path, resp.Error)
		}
	}
}

// 主机详情：标签来自 node_uname_info，四条折线来自 range 查询，last_seen_ms 取
// 最后一个采样点；step 由 stepFor 决定（1 分钟窗口 → 60s）。
func TestInfraHostDetailSeries(t *testing.T) {
	isolateInfraPromEnv(t)
	const host = "10.0.0.1:9100"
	prom, mock := newMockProm(t, map[string]string{
		hostExprFor(tHostUnameT, host): `[{"metric":{"instance":"` + host + `","nodename":"node-a","machine":"x86_64"},"value":[1700000100,"1"]}]`,
	}, map[string]string{
		hostExprFor(tHostCPUT, host):   `[{"metric":{"instance":"` + host + `"},"values":[[1700000040,"10"],[1700000100,"20"]]}]`,
		hostExprFor(tHostMemT, host):   `[{"metric":{"instance":"` + host + `"},"values":[[1700000100,"50"]]}]`,
		hostExprFor(tHostDiskT, host):  `[{"metric":{"instance":"` + host + `"},"values":[[1700000100,"40"]]}]`,
		hostExprFor(tHostNetInT, host): `[{"metric":{"instance":"` + host + `"},"values":[[1700000100,"512"]]}]`,
	})
	s := newInfraServer(t, prom.URL)

	rec := getInfra(t, s, infraURL("/api/v1/infra/hosts/"+host, ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Name   string            `json:"name"`
		Labels map[string]string `json:"labels"`
		Last   int64             `json:"last_seen_ms"`
		Series struct {
			CPU []struct {
				TS int64   `json:"ts"`
				V  float64 `json:"v"`
			} `json:"cpu"`
			Mem []struct {
				TS int64   `json:"ts"`
				V  float64 `json:"v"`
			} `json:"mem"`
			Disk []struct {
				TS int64   `json:"ts"`
				V  float64 `json:"v"`
			} `json:"disk"`
			NetIn []struct {
				TS int64   `json:"ts"`
				V  float64 `json:"v"`
			} `json:"net_in"`
		} `json:"series"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if resp.Name != host {
		t.Errorf("name = %q, want %q", resp.Name, host)
	}
	if resp.Labels["nodename"] != "node-a" {
		t.Errorf("labels = %+v, want nodename=node-a", resp.Labels)
	}
	if resp.Last != 1700000100000 {
		t.Errorf("last_seen_ms = %d, want 1700000100000", resp.Last)
	}
	if len(resp.Series.CPU) != 2 || resp.Series.CPU[0].TS != 1700000040000 || resp.Series.CPU[1].V != 20 {
		t.Errorf("cpu series = %+v", resp.Series.CPU)
	}
	if len(resp.Series.Mem) != 1 || resp.Series.Mem[0].V != 50 {
		t.Errorf("mem series = %+v", resp.Series.Mem)
	}
	if len(resp.Series.Disk) != 1 || len(resp.Series.NetIn) != 1 || resp.Series.NetIn[0].V != 512 {
		t.Errorf("disk/net_in series = %+v / %+v", resp.Series.Disk, resp.Series.NetIn)
	}
	// 详情页的表达式必须带 instance 匹配器，否则会把整集群的机器并成一条线。
	if n := mock.rangeCalls(hostExprFor(tHostCPUT, host)); n != 1 {
		t.Errorf("cpu range 查询 %d 次, want 1", n)
	}
	if step := mock.stepOf(hostExprFor(tHostCPUT, host)); step != "60.000" {
		t.Errorf("step = %q, want 60.000（1 分钟窗口）", step)
	}
	if n := mock.rangeCalls(hostExprFor(tHostCPUT, "")); n != 0 {
		t.Errorf("不应再查无 instance 匹配器的 cpu 表达式（%d 次）", n)
	}
}

// 未知主机不是错误：空标签、空序列、last_seen_ms=0。
func TestInfraHostDetailUnknownHost(t *testing.T) {
	isolateInfraPromEnv(t)
	prom, _ := newMockProm(t, nil, nil)
	s := newInfraServer(t, prom.URL)

	rec := getInfra(t, s, infraURL("/api/v1/infra/hosts/ghost:9100", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Name   string            `json:"name"`
		Labels map[string]string `json:"labels"`
		Last   int64             `json:"last_seen_ms"`
		Series map[string][]any  `json:"series"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if resp.Name != "ghost:9100" || len(resp.Labels) != 0 || resp.Last != 0 {
		t.Errorf("resp = %+v", resp)
	}
	for _, key := range []string{"cpu", "mem", "disk", "net_in"} {
		if got, ok := resp.Series[key]; !ok || len(got) != 0 {
			t.Errorf("series[%s] = %v, want []", key, got)
		}
	}
	if !strings.Contains(rec.Body.String(), `"cpu":[]`) {
		t.Errorf("body 里 series.cpu 应是 []：%s", rec.Body.String())
	}
}

// 主机名会拼进 PromQL 的 instance="…" 匹配器：非法字符必须在入口拦住。
func TestInfraHostDetailRejectsIllegalName(t *testing.T) {
	isolateInfraPromEnv(t)
	prom, _ := newMockProm(t, nil, nil)
	s := newInfraServer(t, prom.URL)

	rec := getInfra(t, s, infraURL("/api/v1/infra/hosts/a%22b", ""))
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "非法主机名") {
		t.Errorf("body = %s", rec.Body.String())
	}
}

// 容器列表：一行一个容器，cpu/mem/restarts/uptime 按 (namespace,pod,container) 归并，
// status 由三个状态指标推出，node 来自 kube_pod_info，namespace/workload 在服务端过滤。
func TestInfraContainersAggregatesAndFilters(t *testing.T) {
	isolateInfraPromEnv(t)
	const (
		webPod     = "web-7d9f8b6c5-x2k9p"
		corednsPod = "coredns-5d78c9869d-abcde"
	)
	webKey := `{"namespace":"default","pod":"` + webPod + `","container":"`
	prom, mock := newMockProm(t, map[string]string{
		tContainerInfo: `[{"metric":` + webKey + `api"},"value":[1700000100,"1"]},
			{"metric":` + webKey + `sidecar"},"value":[1700000100,"1"]},
			{"metric":{"namespace":"kube-system","pod":"` + corednsPod + `","container":"coredns"},"value":[1700000100,"1"]}]`,
		tContainerNode: `[{"metric":{"namespace":"default","pod":"` + webPod + `","node":"node-a"},"value":[1700000100,"1"]},
			{"metric":{"namespace":"kube-system","pod":"` + corednsPod + `","node":"node-b"},"value":[1700000100,"1"]}]`,
		tContainerCPU: `[{"metric":` + webKey + `api"},"value":[1700000100,"0.25"]},
			{"metric":` + webKey + `sidecar"},"value":[1700000100,"0.05"]}]`,
		tContainerMem: `[{"metric":` + webKey + `api"},"value":[1700000100,"268435456"]},
			{"metric":` + webKey + `sidecar"},"value":[1700000100,"33554432"]}]`,
		tContainerRestarts: `[{"metric":` + webKey + `api"},"value":[1700000100,"3"]}]`,
		tContainerUptime:   `[{"metric":` + webKey + `api"},"value":[1700000100,"3600"]}]`,
		tContainerRunning: `[{"metric":` + webKey + `api"},"value":[1700000100,"1"]},
			{"metric":` + webKey + `sidecar"},"value":[1700000100,"1"]}]`,
		tContainerWaiting: `[{"metric":{"namespace":"kube-system","pod":"` + corednsPod + `","container":"coredns"},"value":[1700000100,"1"]}]`,
	}, nil)
	s := newInfraServer(t, prom.URL)

	type containerRow struct {
		Name      string   `json:"name"`
		Namespace string   `json:"namespace"`
		Workload  string   `json:"workload"`
		Node      string   `json:"node"`
		Status    string   `json:"status"`
		CPUCores  *float64 `json:"cpu_cores"`
		MemBytes  *float64 `json:"mem_bytes"`
		Restarts  *float64 `json:"restarts"`
		UptimeS   *float64 `json:"uptime_s"`
	}
	decode := func(t *testing.T, rec *httptest.ResponseRecorder) (int, []containerRow) {
		t.Helper()
		var resp struct {
			Total int            `json:"total"`
			Rows  []containerRow `json:"rows"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("decode: %v (%s)", err, rec.Body.String())
		}
		return resp.Total, resp.Rows
	}

	rec := getInfra(t, s, infraURL("/api/v1/infra/containers", ""))
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	total, rows := decode(t, rec)
	if total != 3 {
		t.Fatalf("total = %d, want 3 (%s)", total, rec.Body.String())
	}
	api := rows[0]
	if api.Name != "api" || api.Namespace != "default" || api.Workload != "web" || api.Node != "node-a" {
		t.Errorf("rows[0] = %+v", api)
	}
	if api.Status != "running" {
		t.Errorf("status = %q, want running", api.Status)
	}
	if api.CPUCores == nil || *api.CPUCores != 0.25 {
		t.Errorf("cpu_cores = %v, want 0.25", api.CPUCores)
	}
	if api.MemBytes == nil || *api.MemBytes != 268435456 {
		t.Errorf("mem_bytes = %v, want 268435456", api.MemBytes)
	}
	if api.Restarts == nil || *api.Restarts != 3 {
		t.Errorf("restarts = %v, want 3", api.Restarts)
	}
	if api.UptimeS == nil || *api.UptimeS != 3600 {
		t.Errorf("uptime_s = %v, want 3600", api.UptimeS)
	}
	// coredns：没有 cpu/mem/restarts/uptime 指标（null），并且处于 waiting。
	coredns := rows[2]
	if coredns.Name != "coredns" || coredns.Workload != "coredns" || coredns.Node != "node-b" {
		t.Errorf("rows[2] = %+v", coredns)
	}
	if coredns.Status != "pending" {
		t.Errorf("coredns status = %q, want pending", coredns.Status)
	}
	if coredns.CPUCores != nil || coredns.MemBytes != nil || coredns.Restarts != nil || coredns.UptimeS != nil {
		t.Errorf("coredns 数值字段应全为 null：%+v", coredns)
	}

	// ?workload=web：只留 web 的两个容器。
	recW := getInfra(t, s, infraURL("/api/v1/infra/containers", "workload=web"))
	if totalW, rowsW := decode(t, recW); totalW != 2 || len(rowsW) != 2 {
		t.Fatalf("workload=web total = %d, rows = %+v", totalW, rowsW)
	}
	// ?namespace=kube-system：只剩 coredns。
	recN := getInfra(t, s, infraURL("/api/v1/infra/containers", "namespace=kube-system"))
	if totalN, rowsN := decode(t, recN); totalN != 1 || rowsN[0].Name != "coredns" {
		t.Fatalf("namespace=kube-system total = %d, rows = %+v", totalN, rowsN)
	}
	// 枚举只做一次：三个请求各自一次，不因为要补多个字段而重复枚举。
	if n := mock.instantCalls(tContainerInfo); n != 3 {
		t.Errorf("kube_pod_container_info 查询 %d 次, want 3（每个请求一次）", n)
	}
}

// 数据库 / 中间件：两个端点形状一致，靠引擎清单区分；没有指标的字段是 null。
func TestInfraDatabaseAndMiddleware(t *testing.T) {
	isolateInfraPromEnv(t)
	const (
		pgInst    = "pg-primary:9187"
		mysqlInst = "mysql-a:9104"
		redisInst = "cache-a:9121"
		kafkaInst = "broker-a:9308"
	)
	prom, _ := newMockProm(t, map[string]string{
		tPostgresUp:      `[{"metric":{"instance":"` + pgInst + `"},"value":[1700000100,"1"]}]`,
		tPostgresQPS:     `[{"metric":{"instance":"` + pgInst + `"},"value":[1700000100,"100.5"]}]`,
		tPostgresConns:   `[{"metric":{"instance":"` + pgInst + `"},"value":[1700000100,"12"]}]`,
		tPostgresHitRate: `[{"metric":{"instance":"` + pgInst + `"},"value":[1700000100,"99.1"]}]`,
		tMySQLUp:         `[{"metric":{"instance":"` + mysqlInst + `"},"value":[1700000100,"0"]}]`,
		tRedisUp:         `[{"metric":{"instance":"` + redisInst + `"},"value":[1700000100,"1"]}]`,
		tRedisQPS:        `[{"metric":{"instance":"` + redisInst + `"},"value":[1700000100,"42"]}]`,
		tRedisHitRate:    `[{"metric":{"instance":"` + redisInst + `"},"value":[1700000100,"87.5"]}]`,
		tKafkaUp:         `[{"metric":{"instance":"` + kafkaInst + `"},"value":[1700000100,"3"]}]`,
		tKafkaLag:        `[{"metric":{"instance":"` + kafkaInst + `"},"value":[1700000100,"15"]}]`,
	}, nil)
	s := newInfraServer(t, prom.URL)

	type serviceRow struct {
		Name         string   `json:"name"`
		Engine       string   `json:"engine"`
		Status       string   `json:"status"`
		QPS          *float64 `json:"qps"`
		Conns        *float64 `json:"conns"`
		LatencyP95Ms *float64 `json:"latency_p95_ms"`
		HitRatePct   *float64 `json:"hit_rate_pct"`
		Lag          *float64 `json:"lag"`
	}
	load := func(t *testing.T, path string) (string, []serviceRow) {
		t.Helper()
		rec := getInfra(t, s, infraURL(path, ""))
		if rec.Code != http.StatusOK {
			t.Fatalf("%s status = %d; body = %s", path, rec.Code, rec.Body.String())
		}
		var resp struct {
			Source string       `json:"source"`
			Total  int          `json:"total"`
			Rows   []serviceRow `json:"rows"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
			t.Fatalf("%s decode: %v (%s)", path, err, rec.Body.String())
		}
		if resp.Total != len(resp.Rows) {
			t.Errorf("%s total = %d, rows = %d", path, resp.Total, len(resp.Rows))
		}
		return resp.Source, resp.Rows
	}

	source, dbRows := load(t, "/api/v1/infra/db")
	if source != "prometheus" {
		t.Errorf("source = %q, want prometheus", source)
	}
	if len(dbRows) != 2 {
		t.Fatalf("db rows = %+v, want 2", dbRows)
	}
	// 按 engine 排序：mysql 在 postgres 前。
	if dbRows[0].Engine != "mysql" || dbRows[1].Engine != "postgres" {
		t.Fatalf("db engines = %q,%q", dbRows[0].Engine, dbRows[1].Engine)
	}
	pg := dbRows[1]
	if pg.Name != pgInst || pg.Status != "up" {
		t.Errorf("postgres row = %+v", pg)
	}
	if pg.QPS == nil || *pg.QPS != 100.5 || pg.Conns == nil || *pg.Conns != 12 || pg.HitRatePct == nil || *pg.HitRatePct != 99.1 {
		t.Errorf("postgres 数值 = %+v", pg)
	}
	// 没有采集到 p95 / 复制滞后：null，而不是 0 —— 0ms 延迟和"没数据"不是一回事。
	if pg.LatencyP95Ms != nil || pg.Lag != nil {
		t.Errorf("postgres p95/lag 应为 null：%v / %v", pg.LatencyP95Ms, pg.Lag)
	}
	if dbRows[0].Status != "down" {
		t.Errorf("mysql status = %q, want down", dbRows[0].Status)
	}

	_, mwRows := load(t, "/api/v1/infra/middleware")
	if len(mwRows) != 2 {
		t.Fatalf("middleware rows = %+v, want 2", mwRows)
	}
	// 按 engine 排序：kafka 在 redis 前。
	kafka, redis := mwRows[0], mwRows[1]
	if kafka.Engine != "kafka" || redis.Engine != "redis" {
		t.Fatalf("middleware engines = %q,%q", kafka.Engine, redis.Engine)
	}
	// kafka_brokers=3 是计数型：3 个 broker 是健康，不是"up=3 所以异常"。
	if kafka.Name != kafkaInst || kafka.Status != "up" {
		t.Errorf("kafka row = %+v", kafka)
	}
	if kafka.Lag == nil || *kafka.Lag != 15 {
		t.Errorf("kafka lag = %v, want 15", kafka.Lag)
	}
	if kafka.QPS != nil || kafka.HitRatePct != nil {
		t.Errorf("kafka qps/hit_rate 应为 null：%v / %v", kafka.QPS, kafka.HitRatePct)
	}
	if redis.Status != "up" || redis.QPS == nil || *redis.QPS != 42 || redis.HitRatePct == nil || *redis.HitRatePct != 87.5 {
		t.Errorf("redis row = %+v", redis)
	}
	// redis 没有统一口径的主从延迟指标：lag 恒为 null。
	if redis.Lag != nil {
		t.Errorf("redis lag = %v, want null", *redis.Lag)
	}
}
