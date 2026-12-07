package logstore

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/obsplatform/obs/server/internal/logs"
)

// obsV1 is a minimal obs-v1 server used by the tests: real wire shapes, real
// query params, so the adapter is exercised against the contract rather than
// against a mock that already agrees with it.
type obsV1 struct {
	t *testing.T

	mu       sync.Mutex
	requests []*http.Request
	// pages is served by /v1/logs keyed by cursor ("" = first page).
	pages map[string]rowsResponse
	// aggregateRows is served by /v1/logs/aggregate.
	aggregateRows []wireAggregateRow
	// contextRows is served by /v1/logs/{id}/context.
	contextRows []wireRow
	// fail, when set, decides the response for non-/health paths.
	fail func(w http.ResponseWriter, r *http.Request) bool
	// failHealth makes /health go through fail too (probe-failure tests).
	failHealth bool
	// hits counts requests per path.
	hits sync.Map
}

func newObsV1(t *testing.T) *obsV1 {
	return &obsV1{t: t, pages: map[string]rowsResponse{}}
}

func (o *obsV1) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if n, _ := o.hits.LoadOrStore(r.URL.Path, new(int32)); n != nil {
		atomic.AddInt32(n.(*int32), 1)
	}
	o.mu.Lock()
	o.requests = append(o.requests, r)
	o.mu.Unlock()

	if r.URL.Path == "/health" {
		if o.failHealth && o.fail != nil && o.fail(w, r) {
			return
		}
		writeWire(w, map[string]any{"ok": true, "version": "test"})
		return
	}
	if o.fail != nil && o.fail(w, r) {
		return
	}
	switch {
	case r.URL.Path == "/v1/logs":
		page, ok := o.pages[r.URL.Query().Get("cursor")]
		if !ok {
			http.Error(w, `{"error":"bad cursor"}`, http.StatusBadRequest)
			return
		}
		writeWire(w, page)
	case r.URL.Path == "/v1/logs/aggregate":
		writeWire(w, aggregateResponse{Rows: o.aggregateRows})
	case r.URL.Path == "/v1/logs/fields":
		writeWire(w, fieldsResponse{Fields: []logs.Field{
			{Name: "severity", Type: "string"},
			{Name: "http.status_code", Type: "number"},
		}})
	case strings.HasSuffix(r.URL.Path, "/context"):
		writeWire(w, contextResponse{Rows: o.contextRows})
	default:
		http.Error(w, `{"error":"not found"}`, http.StatusNotFound)
	}
}

func writeWire(w http.ResponseWriter, body any) {
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(body)
}

func (o *obsV1) count(path string) int {
	v, ok := o.hits.Load(path)
	if !ok {
		return 0
	}
	return int(atomic.LoadInt32(v.(*int32)))
}

func (o *obsV1) lastRequest(path string) *http.Request {
	o.mu.Lock()
	defer o.mu.Unlock()
	for i := len(o.requests) - 1; i >= 0; i-- {
		if o.requests[i].URL.Path == path {
			return o.requests[i]
		}
	}
	return nil
}

func newObsV1Server(o *obsV1) *httptest.Server { return httptest.NewServer(o) }

func (o *obsV1) newStore(t *testing.T, cfg Config) *Store {
	t.Helper()
	srv := newObsV1Server(o)
	t.Cleanup(srv.Close)
	if cfg.API == "" {
		cfg.API = srv.URL
	}
	st, err := New(cfg)
	if err != nil {
		t.Fatalf("New(%+v): %v", cfg, err)
	}
	return st
}

func row(id string, ts int64, body string) wireRow {
	return wireRow{
		ID: id, TsMs: ts, Severity: "ERROR", SeverityNumber: 17, Body: body,
		TraceID:    "trace-" + id,
		Attributes: map[string]any{"http.status_code": float64(500)},
		Resource:   map[string]string{"service": "api-gateway"},
	}
}

// TestRowsPageCursorPassthrough: 游标必须原样进出，两页拼接后与一次大 limit 等价。
func TestRowsPageCursorPassthrough(t *testing.T) {
	o := newObsV1(t)
	o.pages[""] = rowsResponse{Rows: []wireRow{row("a", 2000, "second"), row("b", 1000, "first")}, NextCursor: "c1"}
	o.pages["c1"] = rowsResponse{Rows: []wireRow{row("c", 500, "third")}, NextCursor: ""}
	st := o.newStore(t, Config{})

	q := logs.Query{FromMs: 1, ToMs: 2, Filter: "severity='ERROR'", Limit: 2}
	p1, err := st.RowsPage(context.Background(), q)
	if err != nil {
		t.Fatalf("RowsPage page1: %v", err)
	}
	if p1.NextCursor != "c1" {
		t.Fatalf("NextCursor = %q, want c1", p1.NextCursor)
	}
	if len(p1.Records) != 2 || p1.Records[0].ID != "a" || p1.Records[0].TimestampMs != 2000 {
		t.Fatalf("page1 records = %+v", p1.Records)
	}
	// ts_ms → timestamp_ms 必须翻译对（两套名字只翻译一次）。
	if p1.Records[0].SeverityText != "ERROR" || p1.Records[0].SeverityNumber != 17 {
		t.Fatalf("severity not translated: %+v", p1.Records[0])
	}
	if p1.Records[0].Resource["service"] != "api-gateway" || p1.Records[0].TraceID != "trace-a" {
		t.Fatalf("resource/trace not translated: %+v", p1.Records[0])
	}

	q.Cursor = p1.NextCursor
	p2, err := st.RowsPage(context.Background(), q)
	if err != nil {
		t.Fatalf("RowsPage page2: %v", err)
	}
	if p2.NextCursor != "" {
		t.Fatalf("last page NextCursor = %q, want empty", p2.NextCursor)
	}
	if len(p2.Records) != 1 || p2.Records[0].ID != "c" {
		t.Fatalf("page2 records = %+v", p2.Records)
	}

	first := o.lastRequest("/v1/logs")
	if got := first.URL.Query().Get("cursor"); got != "c1" {
		t.Fatalf("cursor param = %q, want c1", got)
	}
	if got := first.URL.Query().Get("limit"); got != "2" {
		t.Fatalf("limit param = %q, want 2", got)
	}
	if got := first.URL.Query().Get("filter"); got != "severity='ERROR'" {
		t.Fatalf("filter param = %q", got)
	}
	if got := first.URL.Query().Get("from_ms"); got != "1" {
		t.Fatalf("from_ms param = %q", got)
	}
}

// TestRowsLimitClampedToPageMax: 巨大 limit 必须被夹到 page_max（否则上游会被打爆）。
func TestRowsLimitClampedToPageMax(t *testing.T) {
	o := newObsV1(t)
	o.pages[""] = rowsResponse{}
	st := o.newStore(t, Config{PageMax: 50})

	if _, err := st.Rows(context.Background(), logs.Query{FromMs: 1, ToMs: 2, Limit: 100000}); err != nil {
		t.Fatalf("Rows: %v", err)
	}
	if got := o.lastRequest("/v1/logs").URL.Query().Get("limit"); got != "50" {
		t.Fatalf("limit param = %q, want 50", got)
	}
}

func TestAggregateSendsGroupByAndStep(t *testing.T) {
	o := newObsV1(t)
	o.aggregateRows = []wireAggregateRow{
		{BucketMs: 60000, Group: map[string]string{"severity": "ERROR"}, Count: 3},
		{BucketMs: 120000, Group: map[string]string{"severity": "ERROR"}, Count: 4},
	}
	st := o.newStore(t, Config{})

	rows, err := st.Aggregate(context.Background(), logs.Query{
		FromMs: 1, ToMs: 2, Filter: "severity='ERROR'",
		GroupBy: []string{"severity"}, StepMs: 60000, Limit: 10,
	})
	if err != nil {
		t.Fatalf("Aggregate: %v", err)
	}
	if len(rows) != 2 || rows[0].BucketMs != 60000 || rows[0].Count != 3 {
		t.Fatalf("rows = %+v", rows)
	}
	if rows[0].Group["severity"] != "ERROR" {
		t.Fatalf("group = %+v", rows[0].Group)
	}
	q := o.lastRequest("/v1/logs/aggregate").URL.Query()
	if got := q["group_by"]; len(got) != 1 || got[0] != "severity" {
		t.Fatalf("group_by = %v", got)
	}
	if got := q.Get("step_ms"); got != "60000" {
		t.Fatalf("step_ms = %q", got)
	}
	if got := q.Get("limit"); got != "10" {
		t.Fatalf("limit = %q", got)
	}
}

// TestAggregateWholeWindowUsesStepZero: StepMs=0（整窗一个值）必须显式传 step_ms=0。
func TestAggregateWholeWindowUsesStepZero(t *testing.T) {
	o := newObsV1(t)
	st := o.newStore(t, Config{})
	if _, err := st.Aggregate(context.Background(), logs.Query{FromMs: 1, ToMs: 2}); err != nil {
		t.Fatalf("Aggregate: %v", err)
	}
	if got := o.lastRequest("/v1/logs/aggregate").URL.Query().Get("step_ms"); got != "0" {
		t.Fatalf("step_ms = %q, want 0", got)
	}
}

// TestAggregateFieldsFoldsRepeatedGroupBy: 多字段一次请求（group_by 可重复），
// 本地折叠后每个字段的计数之和必须等于多维组合计数之和。
func TestAggregateFieldsFoldsRepeatedGroupBy(t *testing.T) {
	o := newObsV1(t)
	// 多维组合：severity × service。折叠后 severity=ERROR 应为 2+5=7，service=api=2+1=3。
	o.aggregateRows = []wireAggregateRow{
		{BucketMs: 0, Group: map[string]string{"severity": "ERROR", "service": "api"}, Count: 2},
		{BucketMs: 0, Group: map[string]string{"severity": "ERROR", "service": "db"}, Count: 5},
		{BucketMs: 0, Group: map[string]string{"severity": "INFO", "service": "api"}, Count: 1},
	}
	st := o.newStore(t, Config{})

	byField, err := st.AggregateFields(context.Background(), logs.Query{FromMs: 1, ToMs: 2}, []string{"severity", "service"})
	if err != nil {
		t.Fatalf("AggregateFields: %v", err)
	}
	sev := byField["severity"]
	if len(sev) != 2 {
		t.Fatalf("severity rows = %+v", sev)
	}
	// 排序：ERROR 在 INFO 之前（同一桶内按取值升序）。
	if sev[0].Group["severity"] != "ERROR" || sev[0].Count != 7 {
		t.Fatalf("severity ERROR row = %+v, want count 7", sev[0])
	}
	if sev[1].Group["severity"] != "INFO" || sev[1].Count != 1 {
		t.Fatalf("severity INFO row = %+v", sev[1])
	}
	if got := len(byField["service"]); got != 2 {
		t.Fatalf("service rows = %+v", byField["service"])
	}
	q := o.lastRequest("/v1/logs/aggregate").URL.Query()
	if got := q["group_by"]; len(got) != 2 || got[0] != "severity" || got[1] != "service" {
		t.Fatalf("group_by = %v, want repeated [severity service]", got)
	}
}

func TestFields(t *testing.T) {
	o := newObsV1(t)
	st := o.newStore(t, Config{})
	fields, err := st.Fields(context.Background())
	if err != nil {
		t.Fatalf("Fields: %v", err)
	}
	if len(fields) != 2 || fields[1].Name != "http.status_code" || fields[1].Type != "number" {
		t.Fatalf("fields = %+v", fields)
	}
}

func TestContextEscapesIDAndReturnsRows(t *testing.T) {
	o := newObsV1(t)
	o.contextRows = []wireRow{row("x/1", 1000, "anchor")}
	st := o.newStore(t, Config{})

	recs, err := st.Context(context.Background(), "x/1", 5, 7)
	if err != nil {
		t.Fatalf("Context: %v", err)
	}
	if len(recs) != 1 || recs[0].Body != "anchor" {
		t.Fatalf("records = %+v", recs)
	}
	req := o.lastRequest("/v1/logs/x/1/context")
	if req == nil {
		t.Fatalf("id was not escaped into a single path segment: %v", o.requests)
	}
	q := req.URL.Query()
	if q.Get("before") != "5" || q.Get("after") != "7" {
		t.Fatalf("before/after = %q/%q", q.Get("before"), q.Get("after"))
	}
}

// TestRequestHeaders: 鉴权与请求 ID 必须每跳都带上。
func TestRequestHeaders(t *testing.T) {
	o := newObsV1(t)
	o.pages[""] = rowsResponse{}
	st := o.newStore(t, Config{Token: "s3cret"})

	ctx := WithRequestID(context.Background(), "req-42")
	if _, err := st.Rows(ctx, logs.Query{FromMs: 1, ToMs: 2}); err != nil {
		t.Fatalf("Rows: %v", err)
	}
	req := o.lastRequest("/v1/logs")
	if got := req.Header.Get("Authorization"); got != "Bearer s3cret" {
		t.Fatalf("Authorization = %q", got)
	}
	if got := req.Header.Get("X-Obs-Request-Id"); got != "req-42" {
		t.Fatalf("X-Obs-Request-Id = %q", got)
	}
	// 没有 context 请求 ID 时必须自己生成一个，不能发一个空头。
	if _, err := st.Rows(context.Background(), logs.Query{FromMs: 1, ToMs: 2}); err != nil {
		t.Fatalf("Rows: %v", err)
	}
	if got := o.lastRequest("/v1/logs").Header.Get("X-Obs-Request-Id"); !strings.HasPrefix(got, "obs-") {
		t.Fatalf("generated X-Obs-Request-Id = %q", got)
	}
}

func TestProbe(t *testing.T) {
	ok := newObsV1(t)
	st := ok.newStore(t, Config{})
	if good, detail := st.Probe(); !good || detail != "" {
		t.Fatalf("Probe() = %v, %q; want true, \"\"", good, detail)
	}
	if got := st.Describe(); !strings.Contains(got, "dialect=obs-v1") || !strings.Contains(got, "probe=ok") {
		t.Fatalf("Describe() = %q", got)
	}

	// /health 失败时 New 仍然成功（上游升级期间 obs 要能起来），但 Probe 必须报失败原因。
	o := newObsV1(t)
	o.failHealth = true
	o.fail = func(w http.ResponseWriter, r *http.Request) bool {
		http.Error(w, "boom", http.StatusInternalServerError)
		return true
	}
	bad := o.newStore(t, Config{})
	if good, detail := bad.Probe(); good || detail == "" {
		t.Fatalf("Probe() = %v, %q; want false with detail", good, detail)
	}
	if got := bad.Describe(); !strings.Contains(got, "probe=fail(") {
		t.Fatalf("Describe() = %q", got)
	}
}

// TestNewRequiresAPI: 未配置 API 时 New 报错，由调用方退回 EmptySource（不能假装有源）。
func TestNewRequiresAPI(t *testing.T) {
	if _, err := New(Config{}); err == nil {
		t.Fatal("New(Config{}) = nil error, want 未配置错误")
	}
	if _, err := New(Config{API: "logs.internal:8080"}); err == nil {
		t.Fatal("New(bad API) = nil error, want 地址非法错误")
	}
}
