package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/obsplatform/obs/server/internal/config"
)

// newQueryServer 构造只用于 /api/v1/query 的最小 Server：cfg 里的
// Sources.PrometheusURL 就是指标后端的注入点（不用起整个 store/ingest）。
func newQueryServer(promURL string) *Server {
	cfg := config.Default()
	cfg.Sources.PrometheusURL = promURL
	return &Server{cfg: cfg}
}

func postQuery(t *testing.T, s *Server, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/query", strings.NewReader(body))
	rec := httptest.NewRecorder()
	s.handleQuery(rec, req)
	return rec
}

// 未配置指标数据源必须回 503 + 可执行的中文提示：空结果会被页面当成"这段时间没数据"，
// 用户永远想不到是没配置。
func TestQueryMetricsNotConfigured(t *testing.T) {
	t.Setenv("PROM_URL", "")
	t.Setenv("PROM_TOKEN", "")
	t.Setenv("PROM_USER", "")
	t.Setenv("PROM_PASS", "")

	rec := postQuery(t, newQueryServer(""), `{"signal":"metrics","from":1000,"to":2000,"filter":"up"}`)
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

// requestType=scalar 走 instant（/api/v1/query），响应是 scalar 而不是 series。
func TestQueryMetricsScalarUsesInstant(t *testing.T) {
	t.Setenv("PROM_URL", "")
	t.Setenv("PROM_TOKEN", "")

	var instantCalls, rangeCalls int32
	prom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/query":
			atomic.AddInt32(&instantCalls, 1)
			w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[
				{"metric":{"__name__":"up","job":"api"},"value":[1700000200,"0.5"]}]}}`))
		case "/api/v1/query_range":
			atomic.AddInt32(&rangeCalls, 1)
			w.Write([]byte(`{"status":"success","data":{"resultType":"matrix","result":[]}}`))
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
		}
	}))
	defer prom.Close()

	rec := postQuery(t, newQueryServer(prom.URL),
		`{"signal":"metrics","from":1700000000000,"to":1700000200000,"filter":"sum(up)","requestType":"scalar"}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", rec.Code, rec.Body.String())
	}
	if got := atomic.LoadInt32(&instantCalls); got != 1 {
		t.Errorf("instant calls = %d, want 1", got)
	}
	if got := atomic.LoadInt32(&rangeCalls); got != 0 {
		t.Errorf("range calls = %d, want 0 (scalar 不该走 query_range)", got)
	}
	var resp queryResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	if resp.Type != "scalar" {
		t.Errorf("type = %q, want scalar", resp.Type)
	}
	if resp.Value != 0.5 {
		t.Errorf("value = %v, want 0.5（浮点不能被截断）", resp.Value)
	}
}

// series 没有 step 就没法确定分辨率：400 并说清楚要什么，不能悄悄用默认步长。
func TestQueryMetricsSeriesRequiresStep(t *testing.T) {
	t.Setenv("PROM_URL", "")

	var calls int32
	prom := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		w.Write([]byte(`{"status":"success","data":{"resultType":"matrix","result":[]}}`))
	}))
	defer prom.Close()

	rec := postQuery(t, newQueryServer(prom.URL),
		`{"signal":"metrics","from":1700000000000,"to":1700000200000,"filter":"rate(up[5m])","requestType":"series"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "step") {
		t.Errorf("body = %s, 未说明缺 step", rec.Body.String())
	}
	if got := atomic.LoadInt32(&calls); got != 0 {
		t.Errorf("upstream calls = %d, want 0（参数校验不该先打后端）", got)
	}
}
