package metrics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
)

// mustCataloger 起一个假 Prometheus 并返回指向它的 Cataloger。
func mustCataloger(t *testing.T, h http.HandlerFunc) Cataloger {
	t.Helper()
	srv := httptest.NewServer(h)
	t.Cleanup(srv.Close)
	src, err := NewPrometheus(PrometheusConfig{BaseURL: srv.URL})
	if err != nil {
		t.Fatalf("NewPrometheus: %v", err)
	}
	c, ok := src.(Cataloger)
	if !ok {
		t.Fatalf("%T 未实现 Cataloger", src)
	}
	return c
}

// 目录 = label __name__ 的取值（排序）+ /api/v1/metadata 的 type/help/unit。
// 两个端点都用 GET：目录没有表达式要传，不需要 POST form。
func TestCatalogMergesMetadata(t *testing.T) {
	var paths []string
	cat := mustCataloger(t, func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("%s method = %s, want GET", r.URL.Path, r.Method)
		}
		paths = append(paths, r.URL.Path)
		switch r.URL.Path {
		case "/api/v1/label/__name__/values":
			w.Write([]byte(`{"status":"success","data":["http_requests_total","process_start_time_seconds","up"]}`))
		case "/api/v1/metadata":
			w.Write([]byte(`{"status":"success","data":{
				"http_requests_total":[{"type":"counter","help":"total requests","unit":""}],
				"up":[{"type":"gauge","help":"target up","unit":""}]}}`))
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
		}
	})

	res, err := cat.Catalog(context.Background())
	if err != nil {
		t.Fatalf("Catalog: %v", err)
	}
	if len(paths) != 2 || paths[0] != "/api/v1/label/__name__/values" || paths[1] != "/api/v1/metadata" {
		t.Errorf("paths = %v", paths)
	}
	got := make([]string, 0, len(res.Metrics))
	for _, m := range res.Metrics {
		got = append(got, m.Name)
	}
	// metadata 返回顺序无关，目录必须按名字排序。
	if strings.Join(got, ",") != "http_requests_total,process_start_time_seconds,up" {
		t.Fatalf("names = %v, want sorted", got)
	}
	first := res.Metrics[0]
	if first.Type != "counter" || first.Help != "total requests" || first.Unit != "" {
		t.Errorf("http_requests_total meta = %+v", first)
	}
	// 没有 metadata 的指标：名字照常返回，type/help/unit 留空。
	if m := res.Metrics[1]; m.Name != "process_start_time_seconds" || m.Type != "" || m.Unit != "" {
		t.Errorf("process_start_time_seconds meta = %+v, want empty type/unit", m)
	}
	if res.Truncated {
		t.Errorf("truncated = true, want false")
	}
}

// metadata 端点返回 data:null（未开启 metadata 的后端很常见）时不能报错：
// 目录页要能看到指标名，只是没有类型。
func TestCatalogMetadataMissingIsNotAnError(t *testing.T) {
	cat := mustCataloger(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/label/__name__/values":
			w.Write([]byte(`{"status":"success","data":["up"]}`))
		case "/api/v1/metadata":
			w.Write([]byte(`{"status":"success","data":null}`))
		}
	})

	res, err := cat.Catalog(context.Background())
	if err != nil {
		t.Fatalf("Catalog: %v", err)
	}
	if len(res.Metrics) != 1 || res.Metrics[0].Name != "up" {
		t.Fatalf("metrics = %+v", res.Metrics)
	}
	if res.Metrics[0].Type != "" || res.Metrics[0].Unit != "" || res.Metrics[0].Help != "" {
		t.Errorf("meta = %+v, want all empty", res.Metrics[0])
	}
}

// metadata 端点直接 500 也不该让整页目录失败：它是纯增强信息。
func TestCatalogMetadataUpstreamErrorIsTolerated(t *testing.T) {
	cat := mustCataloger(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/metadata" {
			w.WriteHeader(http.StatusInternalServerError)
			w.Write([]byte(`{"status":"error","errorType":"internal","error":"metadata unavailable"}`))
			return
		}
		w.Write([]byte(`{"status":"success","data":["up"]}`))
	})

	res, err := cat.Catalog(context.Background())
	if err != nil {
		t.Fatalf("Catalog: %v", err)
	}
	if len(res.Metrics) != 1 || res.Metrics[0].Type != "" {
		t.Errorf("metrics = %+v", res.Metrics)
	}
}

// 取名端点失败就是失败：连名字都拿不到时不能返回一个"空目录"，那会被页面当成
// "这个环境没有指标"。
func TestCatalogNamesUpstreamError(t *testing.T) {
	cat := mustCataloger(t, func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusServiceUnavailable)
		w.Write([]byte(`{"status":"error","errorType":"unavailable","error":"backend down"}`))
	})

	_, err := cat.Catalog(context.Background())
	if err == nil {
		t.Fatal("want error")
	}
	var pe *Error
	if !errors.As(err, &pe) || pe.Status != http.StatusServiceUnavailable {
		t.Fatalf("err = %v, want *Error with 503", err)
	}
}

// 上万指标必须截断：名字排序后取前 CatalogLimit 个，并置 truncated。
func TestCatalogTruncatesAtLimit(t *testing.T) {
	names := make([]string, 0, CatalogLimit+1)
	for i := 0; i <= CatalogLimit; i++ {
		names = append(names, fmt.Sprintf("metric_%05d", i))
	}
	body, _ := json.Marshal(map[string]any{"status": "success", "data": names})

	cat := mustCataloger(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/api/v1/label/__name__/values" {
			w.Write(body)
			return
		}
		w.Write([]byte(`{"status":"success","data":{}}`))
	})

	res, err := cat.Catalog(context.Background())
	if err != nil {
		t.Fatalf("Catalog: %v", err)
	}
	if !res.Truncated {
		t.Errorf("truncated = false, want true")
	}
	if len(res.Metrics) != CatalogLimit {
		t.Fatalf("len = %d, want %d", len(res.Metrics), CatalogLimit)
	}
	if res.Metrics[0].Name != "metric_00000" || res.Metrics[CatalogLimit-1].Name != fmt.Sprintf("metric_%05d", CatalogLimit-1) {
		t.Errorf("truncated window = %q..%q", res.Metrics[0].Name, res.Metrics[CatalogLimit-1].Name)
	}
}

// 单指标详情：label 名来自 /api/v1/labels（带 match[]），取值来自
// /api/v1/label/<name>/values（同样带 match[]，结果限定在这个指标上），
// 每个 label 最多 LabelValuesLimit 个值，__name__ 不进 label 列表。
func TestLabelDetailLabelsAndValues(t *testing.T) {
	var labelsMatch, jobMatch, metadataMetric string
	many := make([]string, 0, LabelValuesLimit+10)
	for i := 0; i < LabelValuesLimit+10; i++ {
		many = append(many, fmt.Sprintf("v%03d", i))
	}
	manyBody, _ := json.Marshal(map[string]any{"status": "success", "data": many})

	cat := mustCataloger(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/metadata":
			metadataMetric = r.URL.Query().Get("metric")
			w.Write([]byte(`{"status":"success","data":{
				"http_requests_total":[{"type":"counter","help":"total requests","unit":"requests"}]}}`))
		case "/api/v1/labels":
			labelsMatch = r.URL.Query().Get("match[]")
			w.Write([]byte(`{"status":"success","data":["__name__","job","path"]}`))
		case "/api/v1/label/job/values":
			jobMatch = r.URL.Query().Get("match[]")
			w.Write([]byte(`{"status":"success","data":["api","worker"]}`))
		case "/api/v1/label/path/values":
			w.Write(manyBody)
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
		}
	})

	detail, err := cat.LabelDetail(context.Background(), "http_requests_total")
	if err != nil {
		t.Fatalf("LabelDetail: %v", err)
	}
	if want := `{__name__="http_requests_total"}`; labelsMatch != want || jobMatch != want {
		t.Errorf("match[] = %q / %q, want %q", labelsMatch, jobMatch, want)
	}
	if metadataMetric != "http_requests_total" {
		t.Errorf("metadata metric param = %q", metadataMetric)
	}
	if detail.Name != "http_requests_total" || detail.Type != "counter" || detail.Help != "total requests" || detail.Unit != "requests" {
		t.Errorf("detail = %+v", detail)
	}
	if len(detail.Labels) != 2 {
		t.Fatalf("labels = %+v, want job+path (__name__ skipped)", detail.Labels)
	}
	// label 名排序后返回：job 在 path 前，顺序稳定。
	if detail.Labels[0].Name != "job" || strings.Join(detail.Labels[0].Values, ",") != "api,worker" {
		t.Errorf("job label = %+v", detail.Labels[0])
	}
	if got := len(detail.Labels[1].Values); got != LabelValuesLimit {
		t.Errorf("path values = %d, want capped at %d", got, LabelValuesLimit)
	}
	if detail.Labels[1].ValueCount != LabelValuesLimit+10 {
		t.Errorf("path value_count = %d, want %d", detail.Labels[1].ValueCount, LabelValuesLimit+10)
	}
}

// 指标名会被拼进路径和 {__name__="…"} 表达式，非法名字必须在校验处就被拒，
// 且一个请求都不该发到后端。
func TestLabelDetailRejectsInvalidMetricName(t *testing.T) {
	var calls int32
	cat := mustCataloger(t, func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&calls, 1)
		w.Write([]byte(`{"status":"success","data":[]}`))
	})

	bad := []string{
		`up"} or vector(1) or {__name__="x`,
		"up/../../api/v1/admin",
		"up{job=\"a\"}",
		"",
		"1_leading_digit",
		"up\n__name__",
	}
	for _, name := range bad {
		if _, err := cat.LabelDetail(context.Background(), name); err == nil {
			t.Errorf("LabelDetail(%q) 应该报错", name)
		}
	}
	if n := atomic.LoadInt32(&calls); n != 0 {
		t.Errorf("upstream calls = %d, want 0（非法名字不允许打到后端）", n)
	}

	// 合法名字的边界：字母/下划线/冒号开头，后面允许数字。
	for _, name := range []string{"up", "_internal", ":recorded_rule", "a1_2:3"} {
		if !ValidMetricName(name) {
			t.Errorf("ValidMetricName(%q) = false, want true", name)
		}
	}
}

// 目录端点复用查询端点的鉴权：Bearer 也要出现在 GET 上，否则带鉴权的 Mimir/Cortex
// 会直接 401。
func TestCatalogUsesConfiguredAuth(t *testing.T) {
	var auths []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		auths = append(auths, r.Header.Get("Authorization"))
		if r.URL.Path == "/api/v1/label/__name__/values" {
			w.Write([]byte(`{"status":"success","data":["up"]}`))
			return
		}
		w.Write([]byte(`{"status":"success","data":{}}`))
	}))
	t.Cleanup(srv.Close)
	src, err := NewPrometheus(PrometheusConfig{BaseURL: srv.URL, Token: "secret"})
	if err != nil {
		t.Fatal(err)
	}
	cat := src.(Cataloger)
	if _, err := cat.Catalog(context.Background()); err != nil {
		t.Fatalf("Catalog: %v", err)
	}
	if len(auths) != 2 {
		t.Fatalf("auths = %v, want 2 requests", auths)
	}
	for _, a := range auths {
		if a != "Bearer secret" {
			t.Errorf("auth = %q, want Bearer secret", a)
		}
	}
}

// 未配置数据源仍是 ErrUnavailable 这一种可识别错误（API 层据此回 503），
// 目录能力不改变这一点。
func TestCatalogUnavailableSource(t *testing.T) {
	_, err := NewPrometheus(PrometheusConfig{})
	if err == nil || !IsUnavailable(err) {
		t.Fatalf("err = %v, want ErrUnavailable", err)
	}
}

func TestCatalogPageUnitFilterAndUnits(t *testing.T) {
	cat := mustCataloger(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/v1/label/__name__/values":
			w.Write([]byte(`{"status":"success","data":["http_requests_total","process_cpu_seconds_total","up"]}`))
		case "/api/v1/metadata":
			w.Write([]byte(`{"status":"success","data":{
				"http_requests_total":[{"type":"counter","help":"requests","unit":""}],
				"process_cpu_seconds_total":[{"type":"counter","help":"cpu","unit":"seconds"}],
				"up":[{"type":"gauge","help":"up","unit":""}]}}`))
		default:
			t.Errorf("unexpected path %q", r.URL.Path)
		}
	})
	pager, ok := cat.(CatalogPager)
	if !ok {
		t.Fatal("Cataloger does not implement CatalogPager")
	}
	page, err := pager.CatalogPage(context.Background(), CatalogPageRequest{Unit: "seconds", Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	if page.Total != 1 || len(page.Metrics) != 1 || page.Metrics[0].Name != "process_cpu_seconds_total" {
		t.Fatalf("unit filter = %+v", page)
	}
	if got := strings.Join(page.Units, ","); got != "seconds" {
		t.Fatalf("units = %q, want seconds", got)
	}
}
