package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/metrics"
)

// newMetricsServer 构造带路由的最小 Server：指标目录的两个端点是 HTTP 层的能力，
// 需要经过 mux 才能覆盖 {name} 路径参数与 404/400 的边界。
func newMetricsServer(t *testing.T, promURL string) *Server {
	t.Helper()
	cfg := config.Default()
	cfg.Sources.PrometheusURL = promURL
	s := &Server{cfg: cfg, mux: http.NewServeMux()}
	s.routes()
	return s
}

func getMetrics(t *testing.T, s *Server, path string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, path, nil)
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	return rec
}

// mockPromCatalog 是一个只有元数据端点的假 Prometheus（目录页只会打到这三个路径）。
func mockPromCatalog(t *testing.T, names []string, metadata string) *httptest.Server {
	t.Helper()
	namesBody, err := json.Marshal(map[string]any{"status": "success", "data": names})
	if err != nil {
		t.Fatalf("marshal names: %v", err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/api/v1/label/__name__/values":
			w.Write(namesBody)
		case r.URL.Path == "/api/v1/metadata":
			w.Write([]byte(metadata))
		case r.URL.Path == "/api/v1/labels":
			w.Write([]byte(`{"status":"success","data":["__name__","job","instance"]}`))
		case strings.HasPrefix(r.URL.Path, "/api/v1/label/") && strings.HasSuffix(r.URL.Path, "/values"):
			label := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/api/v1/label/"), "/values")
			switch label {
			case "job":
				w.Write([]byte(`{"status":"success","data":["api","worker"]}`))
			default:
				w.Write([]byte(`{"status":"success","data":["10.0.0.1:9100","10.0.0.2:9100"]}`))
			}
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
			w.Write([]byte(`{"status":"success","data":{}}`))
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

const catalogMetadata = `{"status":"success","data":{
	"http_requests_total":[{"type":"counter","help":"total requests","unit":""}],
	"process_cpu_seconds_total":[{"type":"counter","help":"cpu","unit":"seconds"}],
	"up":[{"type":"gauge","help":"target up","unit":""}]}}`

// 未配置数据源：503 + 与 /api/v1/query 完全一致的文案（复用 writeMetricsErr）。
func TestMetricsCatalogNotConfigured(t *testing.T) {
	t.Setenv("PROM_URL", "")
	t.Setenv("PROM_TOKEN", "")
	t.Setenv("PROM_USER", "")
	t.Setenv("PROM_PASS", "")

	rec := getMetrics(t, newMetricsServer(t, ""), "/api/v1/metrics/catalog")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503; body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if want := "指标数据源未配置：请设置 PROM_URL（Prometheus 协议）"; resp.Error != want {
		t.Errorf("error = %q, want %q", resp.Error, want)
	}
}

// 目录响应固定带 source=prometheus；q 与 type 都在服务端过滤（截断之后不会再有
// 机会在前端筛全量）。
func TestMetricsCatalogFiltersOnServerSide(t *testing.T) {
	prom := mockPromCatalog(t, []string{"up", "http_requests_total", "process_cpu_seconds_total"}, catalogMetadata)
	s := newMetricsServer(t, prom.URL)

	rec := getMetrics(t, s, "/api/v1/metrics/catalog")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var all struct {
		Metrics []struct {
			Name string `json:"name"`
			Type string `json:"type"`
			Help string `json:"help"`
			Unit string `json:"unit"`
		} `json:"metrics"`
		Source    string `json:"source"`
		Truncated bool   `json:"truncated"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &all); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if all.Source != "prometheus" {
		t.Errorf("source = %q, want prometheus", all.Source)
	}
	if all.Truncated {
		t.Errorf("truncated = true, want false")
	}
	if len(all.Metrics) != 3 {
		t.Fatalf("metrics = %+v, want 3", all.Metrics)
	}
	// 名字排序 + metadata 合并且类型/单位/帮助都带出来。
	if all.Metrics[0].Name != "http_requests_total" || all.Metrics[0].Type != "counter" || all.Metrics[0].Help != "total requests" {
		t.Errorf("metrics[0] = %+v", all.Metrics[0])
	}
	if all.Metrics[2].Name != "up" || all.Metrics[2].Type != "gauge" {
		t.Errorf("metrics[2] = %+v", all.Metrics[2])
	}

	// q=子串（大小写不敏感）
	recQ := getMetrics(t, s, "/api/v1/metrics/catalog?q=TOTAL")
	var qResp struct {
		Metrics []struct {
			Name string `json:"name"`
		} `json:"metrics"`
	}
	if err := json.Unmarshal(recQ.Body.Bytes(), &qResp); err != nil {
		t.Fatalf("decode q: %v (%s)", err, recQ.Body.String())
	}
	if len(qResp.Metrics) != 2 {
		t.Fatalf("q=TOTAL metrics = %+v, want 2 (http_requests_total, process_cpu_seconds_total)", qResp.Metrics)
	}

	// type=counter：只剩两条 counter。
	recT := getMetrics(t, s, "/api/v1/metrics/catalog?type=counter")
	var tResp struct {
		Metrics []struct {
			Name string `json:"name"`
			Type string `json:"type"`
		} `json:"metrics"`
	}
	if err := json.Unmarshal(recT.Body.Bytes(), &tResp); err != nil {
		t.Fatalf("decode type: %v (%s)", err, recT.Body.String())
	}
	if len(tResp.Metrics) != 2 {
		t.Fatalf("type=counter metrics = %+v, want 2", tResp.Metrics)
	}
	for _, m := range tResp.Metrics {
		if m.Type != "counter" {
			t.Errorf("metrics include non-counter: %+v", m)
		}
	}

	// q 与 type 同时给：交集。
	recBoth := getMetrics(t, s, "/api/v1/metrics/catalog?q=http&type=counter")
	var bothResp struct {
		Metrics []struct {
			Name string `json:"name"`
		} `json:"metrics"`
	}
	if err := json.Unmarshal(recBoth.Body.Bytes(), &bothResp); err != nil {
		t.Fatalf("decode both: %v (%s)", err, recBoth.Body.String())
	}
	if len(bothResp.Metrics) != 1 || bothResp.Metrics[0].Name != "http_requests_total" {
		t.Errorf("q=http&type=counter = %+v", bothResp.Metrics)
	}
}

func TestMetricsCatalogAppliesOverlayDisplayFields(t *testing.T) {
	prom := mockPromCatalog(t, []string{"http_requests_total"}, catalogMetadata)
	s := newMetricsServer(t, prom.URL)
	ctl, err := control.Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ctl.Close() })
	s.ctl = ctl
	description, unit := "业务请求总数", "req"
	if _, err := ctl.UpsertMetricOverlay(t.Context(), control.MetricOverlay{
		Source: "prometheus", Metric: "http_requests_total",
		Description: &description, Unit: &unit,
	}, "alice"); err != nil {
		t.Fatal(err)
	}

	rec := getMetrics(t, s, "/api/v1/metrics/catalog?q=http")
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var response struct {
		Metrics []struct {
			Name string `json:"name"`
			Help string `json:"help"`
			Unit string `json:"unit"`
		} `json:"metrics"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &response); err != nil {
		t.Fatal(err)
	}
	if len(response.Metrics) != 1 ||
		response.Metrics[0].Help != description ||
		response.Metrics[0].Unit != unit {
		t.Fatalf("catalog overlay = %+v", response.Metrics)
	}
}

// 完整目录超过内存截断上限时，服务端分页仍然可以访问后面的指标。
func TestMetricsCatalogTruncated(t *testing.T) {
	names := make([]string, 0, metrics.CatalogLimit+1)
	for i := 0; i <= metrics.CatalogLimit; i++ {
		names = append(names, fmt.Sprintf("metric_%05d", i))
	}
	prom := mockPromCatalog(t, names, `{"status":"success","data":{}}`)
	s := newMetricsServer(t, prom.URL)

	rec := getMetrics(t, s, "/api/v1/metrics/catalog")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Metrics   []metrics.MetricMeta `json:"metrics"`
		Truncated bool                 `json:"truncated"`
		Total     int                  `json:"total"`
		Limit     int                  `json:"limit"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !resp.Truncated {
		t.Errorf("truncated = false, want true")
	}
	if len(resp.Metrics) != 50 || resp.Total != len(names) || resp.Limit != 50 {
		t.Errorf("page = len:%d total:%d limit:%d, want 50/%d/50", len(resp.Metrics), resp.Total, resp.Limit, len(names))
	}

	// A name beyond CatalogLimit must still be searchable server-side.
	last := names[len(names)-1]
	recSearch := getMetrics(t, s, "/api/v1/metrics/catalog?q="+last)
	var searchResp struct {
		Metrics []metrics.MetricMeta `json:"metrics"`
		Total   int                  `json:"total"`
	}
	if err := json.Unmarshal(recSearch.Body.Bytes(), &searchResp); err != nil {
		t.Fatalf("decode search: %v", err)
	}
	if searchResp.Total != 1 || len(searchResp.Metrics) != 1 || searchResp.Metrics[0].Name != last {
		t.Errorf("search beyond CatalogLimit = %+v, want %q", searchResp, last)
	}
}

// GET /api/v1/metrics/{name}/metadata → {name,type,help,unit,labels:[{name,values}]}
func TestMetricsMetadataRoute(t *testing.T) {
	prom := mockPromCatalog(t, []string{"up", "http_requests_total"}, catalogMetadata)
	s := newMetricsServer(t, prom.URL)

	rec := getMetrics(t, s, "/api/v1/metrics/http_requests_total/metadata")
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Name   string `json:"name"`
		Type   string `json:"type"`
		Help   string `json:"help"`
		Unit   string `json:"unit"`
		Labels []struct {
			Name   string   `json:"name"`
			Values []string `json:"values"`
		} `json:"labels"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if resp.Name != "http_requests_total" || resp.Type != "counter" || resp.Help != "total requests" || resp.Unit != "" {
		t.Errorf("resp = %+v", resp)
	}
	if len(resp.Labels) != 2 {
		t.Fatalf("labels = %+v, want job+instance", resp.Labels)
	}
	if resp.Labels[0].Name != "instance" || resp.Labels[1].Name != "job" {
		t.Errorf("label order = %+v, want sorted (instance, job)", resp.Labels)
	}
	if got := strings.Join(resp.Labels[1].Values, ","); got != "api,worker" {
		t.Errorf("job values = %q", got)
	}
}

// 非法指标名：400，且一个请求都不发给后端（名字会被拼进路径与 match[]）。
func TestMetricsMetadataRejectsInvalidName(t *testing.T) {
	var calls int32
	prom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		w.Write([]byte(`{"status":"success","data":[]}`))
	}))
	t.Cleanup(prom.Close)
	s := newMetricsServer(t, prom.URL)

	// %7B = {，%22 = "：模拟注入尝试。
	rec := getMetrics(t, s, "/api/v1/metrics/up%7Bjob%3D%22a%22%7D/metadata")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
	}
	if n := atomic.LoadInt32(&calls); n != 0 {
		t.Errorf("upstream calls = %d, want 0", n)
	}
}

// 未配置数据源时详情端点同样 503，文案与 /api/v1/query 一致。
func TestMetricsMetadataNotConfigured(t *testing.T) {
	t.Setenv("PROM_URL", "")
	s := newMetricsServer(t, "")

	rec := getMetrics(t, s, "/api/v1/metrics/up/metadata")
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503; body = %s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if want := "指标数据源未配置：请设置 PROM_URL（Prometheus 协议）"; resp.Error != want {
		t.Errorf("error = %q, want %q", resp.Error, want)
	}
}

// 后端不可用：502（不是 404，也不是空目录）。
func TestMetricsCatalogUpstreamError(t *testing.T) {
	prom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusInternalServerError)
		w.Write([]byte(`{"status":"error","errorType":"internal","error":"boom"}`))
	}))
	t.Cleanup(prom.Close)

	rec := getMetrics(t, newMetricsServer(t, prom.URL), "/api/v1/metrics/catalog")
	if rec.Code != http.StatusBadGateway {
		t.Fatalf("status = %d, want 502; body = %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "boom") {
		t.Errorf("body = %s, 上游原文丢失", rec.Body.String())
	}
}
