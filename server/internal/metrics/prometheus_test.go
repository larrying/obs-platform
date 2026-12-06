package metrics

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// mustSource 用给定的 handler 起一个假 Prometheus，并返回指向它的 Source。
func mustSource(t *testing.T, h http.HandlerFunc) Source {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	src, err := NewPrometheus(PrometheusConfig{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewPrometheus: %v", err)
	}
	return src
}

// Prometheus 的 matrix 必须变成 series：labels 去掉 __name__，时间戳换成毫秒，
// 值是 float（"2.5" → 2.5）。
func TestPrometheusRangeMatrixToSeries(t *testing.T) {
	var gotPath, gotMethod string
	var form map[string]string
	src := mustSource(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath, gotMethod = r.URL.Path, r.Method
		r.ParseForm()
		form = map[string]string{}
		for k := range r.PostForm {
			form[k] = r.PostForm.Get(k)
		}
		w.Header().Set("Content-Type", "application/json")
		w.Write([]byte(`{"status":"success","data":{"resultType":"matrix","result":[
			{"metric":{"__name__":"http_requests_total","job":"api","instance":"10.0.0.1:9100"},
			 "values":[[1700000000,"1"],[1700000060.5,"2.5"],[1700000120,"NaN"]]}
		]}}`))
	})

	series, err := src.Range(context.Background(), Query{
		Expr:   "sum by (job) (rate(http_requests_total[5m]))",
		FromMs: 1699999000000, ToMs: 1700000200000, StepMs: 60000,
	})
	if err != nil {
		t.Fatalf("Range: %v", err)
	}
	if gotPath != "/api/v1/query_range" || gotMethod != http.MethodPost {
		t.Errorf("request = %s %s, want POST /api/v1/query_range", gotMethod, gotPath)
	}
	if form["query"] != "sum by (job) (rate(http_requests_total[5m]))" {
		t.Errorf("query form = %q", form["query"])
	}
	if form["start"] != "1699999000.000" || form["end"] != "1700000200.000" || form["step"] != "60.000" {
		t.Errorf("window form = %v, want start/end/step in seconds", form)
	}
	if len(series) != 1 {
		t.Fatalf("series = %+v, want 1", series)
	}
	s := series[0]
	if _, ok := s.Labels["__name__"]; ok {
		t.Errorf("labels still carry __name__: %v", s.Labels)
	}
	if s.Labels["job"] != "api" || s.Labels["instance"] != "10.0.0.1:9100" {
		t.Errorf("labels = %v", s.Labels)
	}
	// NaN 不写进 JSON，直接丢弃：3 个点里剩 2 个有效点。
	if len(s.Points) != 2 {
		t.Fatalf("points = %v, want 2 (NaN dropped)", s.Points)
	}
	if ts, ok := s.Points[0][0].(int64); !ok || ts != 1700000000000 {
		t.Errorf("point[0] ts = %#v, want 1700000000000", s.Points[0][0])
	}
	if v, ok := s.Points[0][1].(float64); !ok || v != 1 {
		t.Errorf("point[0] value = %#v, want 1", s.Points[0][1])
	}
	if ts, _ := s.Points[1][0].(int64); ts != 1700000060500 {
		t.Errorf("point[1] ts = %d, want 1700000060500 (毫秒精度保留)", ts)
	}
	if v, _ := s.Points[1][1].(float64); v != 2.5 {
		t.Errorf("point[1] value = %v, want 2.5", v)
	}
}

// 单值面板走 instant：/api/v1/query + vector 结果 → 一条序列一个点。
func TestPrometheusInstantVectorToScalar(t *testing.T) {
	var gotPath, emitTime string
	src := mustSource(t, func(w http.ResponseWriter, r *http.Request) {
		gotPath = r.URL.Path
		r.ParseForm()
		emitTime = r.PostForm.Get("time")
		w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[
			{"metric":{"__name__":"up","job":"prometheus"},"value":[1700000200,"42.5"]}
		]}}`))
	})

	series, err := src.Instant(context.Background(), Query{Expr: "sum(up)", ToMs: 1700000200000})
	if err != nil {
		t.Fatalf("Instant: %v", err)
	}
	if gotPath != "/api/v1/query" {
		t.Errorf("path = %q, want /api/v1/query", gotPath)
	}
	if emitTime != "1700000200.000" {
		t.Errorf("time form = %q, want 1700000200.000", emitTime)
	}
	if len(series) != 1 || len(series[0].Points) != 1 {
		t.Fatalf("series = %+v, want 1 series with 1 point", series)
	}
	if v, _ := series[0].Points[0][1].(float64); v != 42.5 {
		t.Errorf("value = %v, want 42.5", v)
	}
	if _, ok := series[0].Labels["__name__"]; ok {
		t.Errorf("labels still carry __name__: %v", series[0].Labels)
	}
}

// 上游错误必须带状态码与原文透传：调用方才能把 bad_data 判成 400，而不是 500。
func TestPrometheusErrorPassthrough(t *testing.T) {
	src := mustSource(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusBadRequest)
		w.Write([]byte(`{"status":"error","errorType":"bad_data","error":"parse error: unexpected end of input"}`))
	})

	_, err := src.Instant(context.Background(), Query{Expr: "sum("})
	if err == nil {
		t.Fatal("want error")
	}
	var pe *Error
	if !errors.As(err, &pe) {
		t.Fatalf("err type = %T, want *Error", err)
	}
	if pe.Status != http.StatusBadRequest || pe.Type != "bad_data" {
		t.Errorf("err = %+v, want status 400 / bad_data", pe)
	}
	if !strings.Contains(err.Error(), "parse error: unexpected end of input") {
		t.Errorf("err text = %q, 上游原文丢失", err.Error())
	}
}

// 空结果是成功：返回空序列，不是错误，也不是 null。
func TestPrometheusEmptyResult(t *testing.T) {
	src := mustSource(t, func(w http.ResponseWriter, r *http.Request) {
		w.Write([]byte(`{"status":"success","data":{"resultType":"matrix","result":[]}}`))
	})

	series, err := src.Range(context.Background(), Query{Expr: "nonexistent_metric", FromMs: 1, ToMs: 2, StepMs: 1000})
	if err != nil {
		t.Fatalf("Range: %v", err)
	}
	if series == nil {
		t.Fatal("series must be an empty slice, not nil")
	}
	if len(series) != 0 {
		t.Errorf("series = %+v, want empty", series)
	}
}

// Bearer 优先于 Basic，两者都能过公司常见的网关。
func TestPrometheusAuthHeaders(t *testing.T) {
	var gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		w.Write([]byte(`{"status":"success","data":{"resultType":"vector","result":[]}}`))
	}))
	t.Cleanup(srv.Close)

	bearer, err := NewPrometheus(PrometheusConfig{BaseURL: srv.URL, Token: "secret", User: "u", Pass: "p"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bearer.Instant(context.Background(), Query{Expr: "up"}); err != nil {
		t.Fatal(err)
	}
	if gotAuth != "Bearer secret" {
		t.Errorf("auth = %q, want Bearer secret", gotAuth)
	}

	basic, err := NewPrometheus(PrometheusConfig{BaseURL: srv.URL, User: "u", Pass: "p"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := basic.Instant(context.Background(), Query{Expr: "up"}); err != nil {
		t.Fatal(err)
	}
	want := "Basic " + base64.StdEncoding.EncodeToString([]byte("u:p"))
	if gotAuth != want {
		t.Errorf("auth = %q, want %q", gotAuth, want)
	}
}

// 未配置数据源是可识别的一类错误（调用方据此回 503）。
func TestNewPrometheusUnavailable(t *testing.T) {
	_, err := NewPrometheus(PrometheusConfig{})
	if err == nil {
		t.Fatal("want ErrUnavailable")
	}
	if !IsUnavailable(err) {
		t.Fatalf("err = %T, want ErrUnavailable", err)
	}
	if got, want := err.Error(), "指标数据源未配置：请设置 PROM_URL（Prometheus 协议）"; got != want {
		t.Errorf("err = %q, want %q", got, want)
	}
}
