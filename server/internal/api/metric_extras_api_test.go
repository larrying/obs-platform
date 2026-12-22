package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/metricquery"
	"github.com/obsplatform/obs/server/internal/metrics"
)

type statsFakeSource struct {
	stats metrics.MetricStats
	ok    bool
	err   error
}

func (statsFakeSource) Instant(context.Context, metrics.Query) ([]metrics.Series, error) {
	return nil, nil
}
func (statsFakeSource) Range(context.Context, metrics.Query) ([]metrics.Series, error) {
	return nil, nil
}
func (f statsFakeSource) MetricStats(context.Context, string) (metrics.MetricStats, bool, error) {
	return f.stats, f.ok, f.err
}

func TestMetricStatsForSourceCapabilityBranches(t *testing.T) {
	ctx := context.Background()
	supportedConn := statsFakeSource{ok: true, stats: metrics.MetricStats{Samples: 1234567, Series: 42, LastReceivedMs: 1700000000000}}
	stats, ok, reason := metricStatsForSource(ctx, supportedConn, "up")
	if !ok || reason != "" || stats.Samples != 1234567 || stats.Series != 42 || stats.LastReceivedMs != 1700000000000 {
		t.Fatalf("supported branch = stats %+v ok=%v reason=%q", stats, ok, reason)
	}
	payload := metricStatsPayload("up", stats, ok, reason)
	if payload["supported"] != true || payload["samples"] != int64(1234567) || payload["series"] != int64(42) || payload["last_received_ms"] != int64(1700000000000) {
		t.Fatalf("supported payload = %+v", payload)
	}
	caps, _ := payload["capabilities"].(metrics.CatalogCapabilities)
	if !caps.Search || !caps.Stats || caps.Temporality {
		t.Fatalf("supported capabilities = %+v", caps)
	}

	unsupported := statsFakeSource{}
	stats, ok, reason = metricStatsForSource(ctx, unsupported, "up")
	if ok || stats != (metrics.MetricStats{}) || reason == "" {
		t.Fatalf("unsupported branch = stats %+v ok=%v reason=%q", stats, ok, reason)
	}
	unsupportedPayload := metricStatsPayload("up", stats, ok, reason)
	if unsupportedPayload["supported"] != false {
		t.Fatalf("unsupported supported = %v", unsupportedPayload["supported"])
	}
	if _, has := unsupportedPayload["samples"]; has {
		t.Fatalf("unsupported payload leaked samples: %+v", unsupportedPayload)
	}
	caps, _ = unsupportedPayload["capabilities"].(metrics.CatalogCapabilities)
	if caps.Stats {
		t.Fatalf("unsupported capabilities = %+v", caps)
	}
}

func TestMetricStatsEndpointUnsupportedPrometheus(t *testing.T) {
	prom := mockPromCatalog(t, []string{"up"}, `{"status":"success","data":{"up":[{"type":"gauge"}]}}`)
	s := newMetricsServer(t, prom.URL)
	rec := getMetrics(t, s, "/api/v1/metrics/up/stats")
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Supported    bool                        `json:"supported"`
		Reason       string                      `json:"reason"`
		Capabilities metrics.CatalogCapabilities `json:"capabilities"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if resp.Supported || resp.Capabilities.Stats || !resp.Capabilities.Search || resp.Reason == "" {
		t.Fatalf("stats response = %+v", resp)
	}
}

func mockPromRange(t *testing.T, seriesCount, pointsPerSeries int) *httptest.Server {
	t.Helper()
	base := time.Date(2026, 1, 1, 0, 0, 0, 0, time.UTC).Unix()
	result := make([]map[string]any, 0, seriesCount)
	for i := 0; i < seriesCount; i++ {
		values := make([][2]any, 0, pointsPerSeries)
		for j := 0; j < pointsPerSeries; j++ {
			values = append(values, [2]any{base + int64(j), "1"})
		}
		result = append(result, map[string]any{
			"metric": map[string]string{"job": fmt.Sprintf("job-%d", i)},
			"values": values,
		})
	}
	body, err := json.Marshal(map[string]any{
		"status": "success",
		"data":   map[string]any{"resultType": "matrix", "result": result},
	})
	if err != nil {
		t.Fatal(err)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/query_range":
			_, _ = w.Write(body)
		default:
			http.Error(w, "unexpected path "+r.URL.Path, http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func postInspect(t *testing.T, s *Server, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/metrics/inspect", strings.NewReader(body))
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	return rec
}

func TestMetricInspectRejectsOver30MinWindow(t *testing.T) {
	const from, to = int64(1700000000000), int64(1700000000000) + metricquery.MaxInspectWindowMs + 1
	body := fmt.Sprintf(`{"target":{"refId":"I","expr":"up","range":true},"from":%d,"to":%d}`, from, to)
	rec := postInspect(t, newMetricsServer(t, "http://127.0.0.1:1"), body)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d want 400; body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "最多 30 分钟") {
		t.Fatalf("body = %s", rec.Body.String())
	}
}

func TestMetricInspectTruncatesSeriesAndPoints(t *testing.T) {
	const from, to = int64(1700000000000), int64(1700000000000) + 60_000
	body := fmt.Sprintf(`{"target":{"refId":"I","expr":"up","range":true},"from":%d,"to":%d}`, from, to)

	prom := mockPromRange(t, 60, 2)
	rec := postInspect(t, newMetricsServer(t, prom.URL), body)
	if rec.Code != http.StatusOK {
		t.Fatalf("series truncate status=%d body=%s", rec.Code, rec.Body.String())
	}
	var resp struct {
		Result metricquery.QueryResult `json:"result"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode series: %v", err)
	}
	if !resp.Result.Meta.Truncated || len(resp.Result.Series) != 50 {
		t.Fatalf("series truncate = truncated %v series %d", resp.Result.Meta.Truncated, len(resp.Result.Series))
	}

	promPoints := mockPromRange(t, 1, 5001)
	rec = postInspect(t, newMetricsServer(t, promPoints.URL), body)
	if rec.Code != http.StatusOK {
		t.Fatalf("points truncate status=%d body=%s", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode points: %v", err)
	}
	if len(resp.Result.Series) != 1 || len(resp.Result.Series[0].Points) != 5000 {
		t.Fatalf("points truncate = series %d points %d", len(resp.Result.Series), len(resp.Result.Series[0].Points))
	}
}

func TestMetricInspectPromQLErrorReturns400(t *testing.T) {
	prom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"status":"error","errorType":"bad_data","error":"parse error"}`))
	}))
	t.Cleanup(prom.Close)
	const from, to = int64(1700000000000), int64(1700000000000) + 60_000
	body := fmt.Sprintf(`{"target":{"refId":"I","expr":"up{","range":true},"from":%d,"to":%d}`, from, to)
	rec := postInspect(t, newMetricsServer(t, prom.URL), body)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status=%d want 400; body=%s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "PromQL") {
		t.Fatalf("body = %s", rec.Body.String())
	}
}
