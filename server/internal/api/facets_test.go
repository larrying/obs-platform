package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/ingest"
	"github.com/obsplatform/obs/server/internal/logs"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

// fakeLogSource 用一张 "字段 → 取值 → 行数" 的表冒充日志后端。
//
// Aggregate 故意把一个取值拆成两个时间桶返回：Source 在 StepMs=0 时仍可能按
// 分钟分桶（fixture 就是这样），handler 必须把桶加起来，否则每个取值会出现
// 好几行、计数只有一小截。
type fakeLogSource struct {
	counts map[string]map[string]int64 // 字段 → 取值 → 行数
	calls  int                         // Aggregate 被调用次数
	fields []string                    // 每次调用收到的 GroupBy[0]，按调用顺序
}

func (f *fakeLogSource) Aggregate(_ context.Context, q logs.Query) ([]logs.Row, error) {
	f.calls++
	field := ""
	if len(q.GroupBy) == 1 {
		field = q.GroupBy[0]
	}
	f.fields = append(f.fields, field)
	var rows []logs.Row
	for value, count := range f.counts[field] {
		half := count / 2
		rows = append(rows,
			logs.Row{Group: map[string]string{field: value}, Count: half},
			logs.Row{Group: map[string]string{field: value}, Count: count - half},
		)
	}
	return rows, nil
}

func (f *fakeLogSource) Rows(context.Context, logs.Query) ([]logs.Record, error) { return nil, nil }
func (f *fakeLogSource) Fields(context.Context) ([]logs.Field, error)            { return nil, nil }
func (f *fakeLogSource) Context(context.Context, string, int, int) ([]logs.Record, error) {
	return nil, nil
}

// newFacetFake 是侧栏的典型窗口：service 有 6 个正常值 + 54 行没有 service。
func newFacetFake() *fakeLogSource {
	return &fakeLogSource{counts: map[string]map[string]int64{
		"service": {
			"api-gateway": 412, "checkout": 88, "search": 40,
			"auth": 12, "billing": 7, "cart": 3, "": 54,
		},
		"severity": {"INFO": 90, "ERROR": 30, "WARN": 10},
		"host":     {"cn-north-1-node-1": 5, "cn-north-1-node-2": 6},
		"pod":      {"api-gateway-0": 2},
		"region":   {"cn-north-1": 11},
	}}
}

// facetsResp 是响应体的线上形状（不用 facetsResponse 解码，避免 handler 的
// JSON tag 写错时测试跟着一起错）。
type facetsResp struct {
	Fields []struct {
		Name   string `json:"name"`
		Values []struct {
			Value string `json:"value"`
			Count int64  `json:"count"`
		} `json:"values"`
		OtherCount int64 `json:"otherCount"`
		Truncated  bool  `json:"truncated"`
	} `json:"fields"`
	Stats struct {
		RowsScanned int64 `json:"rowsScanned"`
		DurationMs  int64 `json:"durationMs"`
	} `json:"stats"`
}

func postFacets(t *testing.T, src logs.Source, body string) *httptest.ResponseRecorder {
	t.Helper()
	s := &Server{logs: src}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/facets", strings.NewReader(body))
	rec := httptest.NewRecorder()
	s.handleFacetsMulti(rec, req)
	return rec
}

func decodeFacets(t *testing.T, rec *httptest.ResponseRecorder) facetsResp {
	t.Helper()
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", rec.Code, rec.Body.String())
	}
	var resp facetsResp
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	return resp
}

func facetsErrMessage(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var resp struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode error body: %v (%s)", err, rec.Body.String())
	}
	if resp.Error == "" {
		t.Fatalf("error body is empty: %s", rec.Body.String())
	}
	return resp.Error
}

// values 按 count 降序；没传 limit 时每个字段取 Top5，其余进 otherCount。
func TestFacetsSortsValuesByCountDescAndDefaultsLimit(t *testing.T) {
	src := newFacetFake()
	resp := decodeFacets(t, postFacets(t, src,
		`{"signal":"logs","from":1000,"to":2000,"fields":["service"]}`))

	if len(resp.Fields) != 1 {
		t.Fatalf("fields = %d, want 1", len(resp.Fields))
	}
	f := resp.Fields[0]
	if f.Name != "service" {
		t.Errorf("field name = %q, want service", f.Name)
	}
	want := []struct {
		value string
		count int64
	}{
		{"api-gateway", 412}, {"checkout", 88}, {"search", 40}, {"auth", 12}, {"billing", 7},
	}
	if len(f.Values) != len(want) {
		t.Fatalf("values = %+v, want %d entries", f.Values, len(want))
	}
	for i, w := range want {
		if f.Values[i].Value != w.value || f.Values[i].Count != w.count {
			t.Errorf("values[%d] = %+v, want {%s %d}", i, f.Values[i], w.value, w.count)
		}
	}
	// 总行数 616 = 6 个值 + 空值 54；返回 559，其余 = 54（空值）+ 3（cart 被截断）
	if f.OtherCount != 57 {
		t.Errorf("otherCount = %d, want 57", f.OtherCount)
	}
	if !f.Truncated {
		t.Error("truncated = false, want true（cart 没被返回）")
	}
	if resp.Stats.RowsScanned != 616 {
		t.Errorf("stats.rowsScanned = %d, want 616", resp.Stats.RowsScanned)
	}
	// 一个字段一次聚合，且只用一个 Source 实例
	if src.calls != 1 || len(src.fields) != 1 || src.fields[0] != "service" {
		t.Errorf("aggregate calls = %d fields = %v, want 1 call on [service]", src.calls, src.fields)
	}
}

// otherCount = 总行数 - 已返回 values 的 count 之和（limit 越小，其余越多）。
func TestFacetsOtherCountCoversTruncatedValues(t *testing.T) {
	resp := decodeFacets(t, postFacets(t, newFacetFake(),
		`{"signal":"logs","from":1000,"to":2000,"fields":["severity"],"limit":2}`))

	f := resp.Fields[0]
	if len(f.Values) != 2 {
		t.Fatalf("values = %+v, want 2 entries", f.Values)
	}
	if f.Values[0].Value != "INFO" || f.Values[0].Count != 90 {
		t.Errorf("values[0] = %+v, want {INFO 90}", f.Values[0])
	}
	if f.Values[1].Value != "ERROR" || f.Values[1].Count != 30 {
		t.Errorf("values[1] = %+v, want {ERROR 30}", f.Values[1])
	}
	// 130 - (90+30) = 10（WARN）
	if f.OtherCount != 10 {
		t.Errorf("otherCount = %d, want 10", f.OtherCount)
	}
	if !f.Truncated {
		t.Error("truncated = false, want true")
	}
}

// 空字符串值不占 values 的位置，只进 otherCount（否则"未分类"会排第一）。
func TestFacetsEmptyValueCountsAsOther(t *testing.T) {
	resp := decodeFacets(t, postFacets(t, newFacetFake(),
		`{"signal":"logs","from":1000,"to":2000,"fields":["service"],"limit":10}`))

	f := resp.Fields[0]
	if len(f.Values) != 6 {
		t.Fatalf("values = %+v, want 6 non-empty values", f.Values)
	}
	for _, v := range f.Values {
		if strings.TrimSpace(v.Value) == "" {
			t.Fatalf("empty value leaked into values: %+v", f.Values)
		}
	}
	if f.OtherCount != 54 {
		t.Errorf("otherCount = %d, want 54（全部空值）", f.OtherCount)
	}
	if f.Truncated {
		t.Error("truncated = true, want false（6 个值已全部返回）")
	}
}

// fields 为空走默认白名单前 5 个，且每个字段各一次聚合（串行、不并发）。
func TestFacetsDefaultsToFirstFiveFields(t *testing.T) {
	src := newFacetFake()
	resp := decodeFacets(t, postFacets(t, src, `{"signal":"logs","from":1000,"to":2000}`))

	want := []string{"severity", "service", "host", "pod", "region"}
	if len(resp.Fields) != len(want) {
		t.Fatalf("fields = %d, want %d", len(resp.Fields), len(want))
	}
	for i, name := range want {
		if resp.Fields[i].Name != name {
			t.Errorf("fields[%d].name = %q, want %q", i, resp.Fields[i].Name, name)
		}
	}
	if src.calls != len(want) {
		t.Errorf("aggregate calls = %d, want %d", src.calls, len(want))
	}
	if strings.Join(src.fields, ",") != strings.Join(want, ",") {
		t.Errorf("groupBy fields = %v, want %v", src.fields, want)
	}
}

// 不在白名单的字段必须 400，并列出可用字段（不静默忽略、也不返回空分组）。
func TestFacetsRejectsFieldOutsideWhitelist(t *testing.T) {
	src := newFacetFake()
	rec := postFacets(t, src, `{"signal":"logs","from":1000,"to":2000,"fields":["nope"]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
	}
	msg := facetsErrMessage(t, rec)
	if !strings.Contains(msg, `"nope"`) || !strings.Contains(msg, "可用字段") {
		t.Errorf("error = %q, want it to name the field and list available fields", msg)
	}
	if !strings.Contains(msg, "http.status_code") {
		t.Errorf("error = %q, want the whitelist to be listed", msg)
	}
	if src.calls != 0 {
		t.Errorf("aggregate calls = %d, want 0", src.calls)
	}
}

// 最多 12 个字段，超了直接 400（不是截断后静默少统计几个）。
func TestFacetsRejectsTooManyFields(t *testing.T) {
	fields := []string{
		"severity", "service", "host", "pod", "region",
		"http.status_code", "http.method", "http.route", "body",
		"severity", "service", "host", "pod",
	}
	body := `{"signal":"logs","from":1000,"to":2000,"fields":["` + strings.Join(fields, `","`) + `"]}`
	src := newFacetFake()
	rec := postFacets(t, src, body)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
	}
	if msg := facetsErrMessage(t, rec); !strings.Contains(msg, "最多 12 个") {
		t.Errorf("error = %q, want it to state the 12-field cap", msg)
	}
	if src.calls != 0 {
		t.Errorf("aggregate calls = %d, want 0", src.calls)
	}
}

// to<=from 是非法时间窗：先报错，不要白跑 5 次聚合。
func TestFacetsRejectsInvalidWindow(t *testing.T) {
	src := newFacetFake()
	rec := postFacets(t, src, `{"signal":"logs","from":2000,"to":2000,"fields":["service"]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
	}
	if msg := facetsErrMessage(t, rec); !strings.Contains(msg, "to 必须大于 from") {
		t.Errorf("error = %q, want the range error", msg)
	}
	if src.calls != 0 {
		t.Errorf("aggregate calls = %d, want 0", src.calls)
	}
}

// traces 还没接：501 + 中文说明，不给一个看起来成功的空结果。
// 链路 facets：口径是「按 trace 计数」，且必须支持信号 traces（此前是 501，
// 前端侧栏只能自动收起）。这里用真实 SQLite 灌两条 trace 验证计数与字段过滤。
func TestFacetsTracesCountsTraces(t *testing.T) {
	db, err := sqlite.Open(filepath.Join(t.TempDir(), "obs.db"), 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { db.Close() })

	now := time.Now().UnixMilli()
	ns := func(off int64) string { return strconv.FormatInt((now+off)*1_000_000, 10) }
	// 两条 trace：都在 svc-a，一条带 model，一条是 error
	spans := []string{
		`{"traceId":"11111111111111111111111111111111","spanId":"1111111111111111","name":"chat","kind":1,
		  "startTimeUnixNano":"` + ns(-3000) + `","endTimeUnixNano":"` + ns(-2000) + `",
		  "attributes":[{"key":"gen_ai.request.model","value":{"stringValue":"gpt-4o"}}]}`,
		`{"traceId":"22222222222222222222222222222222","spanId":"2222222222222222","name":"chat","kind":1,
		  "startTimeUnixNano":"` + ns(-2000) + `","endTimeUnixNano":"` + ns(-1000) + `",
		  "status":{"code":"STATUS_CODE_ERROR"},"attributes":[]}`,
	}
	body := `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"svc-facet"}}]},
		"scopeSpans":[{"spans":[` + strings.Join(spans, ",") + `]}]}]}`
	parsed, err := ingest.ParseOTLPJSON([]byte(body), "default", "prod", time.UnixMilli(now))
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if err := db.InsertSpans(t.Context(), parsed); err != nil {
		t.Fatalf("insert: %v", err)
	}

	s := &Server{st: db}
	req := httptest.NewRequest(http.MethodPost, "/api/v1/facets",
		strings.NewReader(`{"signal":"traces","from":`+strconv.FormatInt(now-60_000, 10)+`,"to":`+strconv.FormatInt(now+60_000, 10)+`,
			"fields":["service","model","status"],"limit":10}`))
	rec := httptest.NewRecorder()
	s.handleFacetsMulti(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var got facetsResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	byName := map[string]facetsField{}
	for _, f := range got.Fields {
		byName[f.Name] = f
	}
	// service：2 条 trace 都算，count=2（按 trace 计数，不是 span）
	if v := byName["service"].Values; len(v) != 1 || v[0].Value != "svc-facet" || v[0].Count != 2 {
		t.Fatalf("service facet = %+v, want svc-facet:2", v)
	}
	// model：只有第一条带模型
	if v := byName["model"].Values; len(v) != 1 || v[0].Value != "gpt-4o" || v[0].Count != 1 {
		t.Fatalf("model facet = %+v, want gpt-4o:1", v)
	}
	// 白名单外字段 → 400
	bad := httptest.NewRequest(http.MethodPost, "/api/v1/facets",
		strings.NewReader(`{"signal":"traces","from":1,"to":2,"fields":["nope"]}`))
	badRec := httptest.NewRecorder()
	s.handleFacetsMulti(badRec, bad)
	if badRec.Code != http.StatusBadRequest {
		t.Fatalf("unknown field status = %d, want 400; body = %s", badRec.Code, badRec.Body.String())
	}
}
