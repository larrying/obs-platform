package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"net/url"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

func newAPMTestServer(t *testing.T) (*Server, *sqlite.DB) {
	t.Helper()
	db, err := sqlite.Open(filepath.Join(t.TempDir(), "obs.db"), 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = db.Close() })
	s := &Server{cfg: config.Default(), st: db, mux: http.NewServeMux()}
	s.routes()
	return s, db
}

func apmCall(t *testing.T, s *Server, user, role, method, path, body string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	req = requestAs(req, user, role)
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	return rec
}

func seedAPMSpans(t *testing.T, db *sqlite.DB) (base int64) {
	t.Helper()
	now := time.Now().UnixMilli()
	base = now - 10*60_000
	mk := func(traceID, spanID, parent string, start, dur int64, svc, name string, spanKind string, status model.Status, errType, errMsg string, attrs map[string]any) *model.Span {
		return &model.Span{
			Tenant: "default", Env: "prod", Namespace: "ns1", TraceID: traceID, SpanID: spanID, ParentID: parent,
			Service: svc, Agent: "agent", Name: name, Kind: model.KindOther, SpanKind: spanKind, StartMs: start, EndMs: start + dur, DurationMs: dur,
			Status: status, ErrorType: errType, ErrorMsg: errMsg, Attrs: attrs,
		}
	}
	spans := []*model.Span{
		// happy trace: api entry -> inventory call + db call
		mk("tr-ok", "s-root", "", base, 100, "api", "GET /orders", model.SpanKindServer, model.StatusOK, "", "", nil),
		mk("tr-ok", "s-inv", "s-root", base+20, 40, "inventory", "GET /stock", model.SpanKindClient, model.StatusOK, "", "", map[string]any{"peer.service": "inventory"}),
		mk("tr-ok", "s-db", "s-root", base+60, 20, "api", "SELECT orders", model.SpanKindClient, model.StatusOK, "", "", map[string]any{"db.system": "postgres"}),
		// slow/error trace
		mk("tr-err", "e-root", "", base+200, 300, "api", "GET /orders", model.SpanKindServer, model.StatusError, "TimeoutError", "upstream timed out", nil),
		mk("tr-err", "e-child", "e-root", base+220, 100, "api", "GET /orders", model.SpanKindClient, model.StatusError, "TimeoutError", "upstream  timed out", map[string]any{"exception.stacktrace": "stack line 1\nstack line 2"}),
		// another error for exception grouping + neighbors
		mk("tr-err2", "e2-root", "", base+900, 80, "api", "GET /orders", model.SpanKindServer, model.StatusError, "TimeoutError", "upstream timed out", nil),
		// funnel trace A: step1 ends at +100, step2 starts at +50 => not ordered when step1 pointer=end
		mk("tr-funnel-a", "a-1", "", base+2000, 100, "shop", "checkout", model.SpanKindServer, model.StatusOK, "", "", nil),
		mk("tr-funnel-a", "a-2", "a-1", base+2050, 30, "shop", "pay", model.SpanKindClient, model.StatusOK, "", "", nil),
		// funnel trace B: step1 ends at +30, step2 starts at +45 => ordered
		mk("tr-funnel-b", "b-1", "", base+2200, 30, "shop", "checkout", model.SpanKindServer, model.StatusOK, "", "", nil),
		mk("tr-funnel-b", "b-2", "b-1", base+2245, 20, "shop", "pay", model.SpanKindClient, model.StatusOK, "", "", nil),
	}
	if err := db.InsertSpans(context.Background(), spans); err != nil {
		t.Fatalf("insert spans: %v", err)
	}
	return base
}

func decodeBody(t *testing.T, rec *httptest.ResponseRecorder, out any) {
	t.Helper()
	if err := json.Unmarshal(rec.Body.Bytes(), out); err != nil {
		t.Fatalf("decode %s: %v", rec.Body.String(), err)
	}
}

func TestAPMRoutesServicesTracesAndLegacyRemoved(t *testing.T) {
	s, db := newAPMTestServer(t)
	base := seedAPMSpans(t, db)
	q := url.Values{"from": {time.UnixMilli(base - 60_000).Format(time.RFC3339)}, "to": {time.UnixMilli(base + 10*60_000).Format(time.RFC3339)}}
	qs := q.Encode()

	// services list supports search/type/sort/paging and rejects unknown sort.
	rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/services?"+qs+"&q=api&sort=name&dir=asc", "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"service":"api"`) {
		t.Fatalf("services status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/services?from=1h&sort=nope", ""); rec.Code != 400 {
		t.Fatalf("bad sort status=%d want 400 body=%s", rec.Code, rec.Body.String())
	}
	rec = apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/services/api/overview?"+qs, "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"total":3`) || !strings.Contains(rec.Body.String(), `"series"`) || !strings.Contains(rec.Body.String(), `"cost_usd"`) || !strings.Contains(rec.Body.String(), `"warnings"`) {
		t.Fatalf("overview status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/services/api/operations?"+qs, ""); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"GET /orders"`) {
		t.Fatalf("operations status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/services/api/calls?"+qs+"&kind=db", ""); rec.Code != 200 || !strings.Contains(rec.Body.String(), "postgres") {
		t.Fatalf("calls status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/services/api/calls?"+qs+"&kind=nope", ""); rec.Code != 400 {
		t.Fatalf("calls bad kind status=%d", rec.Code)
	}

	// trace detail, summary, span pagination, span detail, thread, highlights
	rec = apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/traces/tr-ok?"+qs, "")
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), "s-inv") {
		t.Fatalf("trace detail status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/traces/tr-ok/summary", ""); rec.Code != 200 || !strings.Contains(rec.Body.String(), "critical_path_ms") {
		t.Fatalf("summary status=%d body=%s", rec.Code, rec.Body.String())
	}
	rec = apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/traces/tr-ok/spans?limit=1&offset=1", "")
	if rec.Code != 200 {
		t.Fatalf("spans status=%d body=%s", rec.Code, rec.Body.String())
	}
	var spansResp struct {
		Spans []model.Span `json:"spans"`
		Total int          `json:"total"`
	}
	decodeBody(t, rec, &spansResp)
	if spansResp.Total != 3 || len(spansResp.Spans) != 1 {
		t.Fatalf("spans page = total %d len %d", spansResp.Total, len(spansResp.Spans))
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/traces/tr-ok/spans/s-inv", ""); rec.Code != 200 || !strings.Contains(rec.Body.String(), "GET /stock") {
		t.Fatalf("span detail status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/traces/missing", ""); rec.Code != 404 {
		t.Fatalf("missing trace status=%d want 404", rec.Code)
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/traces/tr-ok/thread", ""); rec.Code != 200 {
		t.Fatalf("thread status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/traces/tr-ok/highlights", ""); rec.Code != 200 {
		t.Fatalf("highlights status=%d body=%s", rec.Code, rec.Body.String())
	}

	// old APM APIs are gone (404 JSON envelope).
	for _, p := range []string{"/api/v1/traces", "/api/v1/services", "/api/v1/servicemap", "/api/v1/topology", "/api/v1/traces/funnel"} {
		rec := apmCall(t, s, "dana", "dev", http.MethodGet, p+"?from=1h", "")
		if rec.Code != 404 {
			t.Fatalf("legacy %s status=%d want 404", p, rec.Code)
		}
	}
}

func TestAPMQueryUnknownFilterFieldIs400(t *testing.T) {
	s, _ := newAPMTestServer(t)
	body := `{"signal":"traces","from":1,"to":2,"requestType":"scalar","filter":"bogus:1"}`
	rec := apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/query", body)
	if rec.Code != 400 || !strings.Contains(rec.Body.String(), "不支持") {
		t.Fatalf("unknown filter status=%d body=%s", rec.Code, rec.Body.String())
	}
	body = `{"signal":"spans","from":1,"to":2,"requestType":"scalar","filter":"bogus:1"}`
	rec = apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/query", body)
	if rec.Code != 400 {
		t.Fatalf("spans unknown filter status=%d body=%s", rec.Code, rec.Body.String())
	}
}

func TestAPMFunnelLifecycleAnalyticsAndAudit(t *testing.T) {
	s, db := newAPMTestServer(t)
	base := seedAPMSpans(t, db)

	// reader can list but not create; ops can create and audit is recorded.
	if rec := apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/funnels", `{"funnel_name":"blocked"}`); rec.Code != 403 {
		t.Fatalf("dev create status=%d want 403", rec.Code)
	}
	rec := apmCall(t, s, "oscar", "ops", http.MethodPost, "/api/v1/apm/funnels", `{"funnel_name":"Checkout"}`)
	if rec.Code != 201 {
		t.Fatalf("create status=%d body=%s", rec.Code, rec.Body.String())
	}
	var created struct {
		FunnelID string       `json:"funnel_id"`
		Funnel   store.Funnel `json:"funnel"`
	}
	decodeBody(t, rec, &created)
	if created.FunnelID == "" || created.Funnel.Version != 1 {
		t.Fatalf("created = %+v", created)
	}
	fid := created.FunnelID
	stepsBody := `{"version":1,"steps":[
		{"step_order":1,"name":"entry","service_name":"shop","span_name":"checkout","latency_pointer":"end","has_errors":false},
		{"step_order":2,"name":"pay","service_name":"shop","span_name":"pay","latency_pointer":"start","latency_type":"p95","has_errors":false}
	]}`
	rec = apmCall(t, s, "oscar", "ops", http.MethodPut, "/api/v1/apm/funnels/"+fid+"/steps", stepsBody)
	if rec.Code != 200 {
		t.Fatalf("update steps status=%d body=%s", rec.Code, rec.Body.String())
	}
	// stale version -> structured 409 with current_version
	rec = apmCall(t, s, "oscar", "ops", http.MethodPut, "/api/v1/apm/funnels/"+fid+"/steps", stepsBody)
	if rec.Code != 409 || !strings.Contains(rec.Body.String(), `"current_version":2`) {
		t.Fatalf("conflict status=%d body=%s", rec.Code, rec.Body.String())
	}
	// validation errors: 1 step, duplicate, bad pointer/type
	for _, bad := range []string{
		`{"steps":[{"service_name":"shop","span_name":"checkout"}]}`,
		`{"steps":[{"service_name":"shop","span_name":"checkout"},{"service_name":"shop","span_name":"checkout"}]}`,
		`{"steps":[{"service_name":"shop","span_name":"checkout","latency_pointer":"middle"},{"service_name":"shop","span_name":"pay"}]}`,
		`{"steps":[{"service_name":"shop","span_name":"checkout"},{"service_name":"shop","span_name":"pay","latency_type":"p50"}]}`,
	} {
		rec := apmCall(t, s, "oscar", "ops", http.MethodPut, "/api/v1/apm/funnels/"+fid+"/steps", bad)
		if rec.Code != 400 {
			t.Fatalf("invalid steps %s status=%d want 400 body=%s", bad, rec.Code, rec.Body.String())
		}
	}
	// analytics: only trace B has t2 > t1 when step1 uses end pointer.
	from := strconv.FormatInt(base+1500, 10)
	to := strconv.FormatInt(base+3000, 10)
	rec = apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/funnels/"+fid+"/analytics/overview",
		`{"from":"`+from+`","to":"`+to+`"}`)
	if rec.Code != 200 {
		t.Fatalf("analytics status=%d body=%s", rec.Code, rec.Body.String())
	}
	var ana struct {
		Total int64 `json:"total"`
		Steps []struct {
			Count int64 `json:"count"`
		} `json:"steps"`
	}
	decodeBody(t, rec, &ana)
	if ana.Total != 2 || len(ana.Steps) != 2 || ana.Steps[0].Count != 2 || ana.Steps[1].Count != 1 {
		t.Fatalf("time ordered analytics = %+v body=%s", ana, rec.Body.String())
	}
	// list search, get, validate, delete + 404
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/funnels?q=check", ""); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"total":1`) {
		t.Fatalf("list status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/funnels/"+fid, ""); rec.Code != 200 {
		t.Fatalf("get status=%d", rec.Code)
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/funnels/"+fid+"/analytics/validate", `{}`); rec.Code != 200 || !strings.Contains(rec.Body.String(), `"valid":true`) {
		t.Fatalf("validate status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "oscar", "ops", http.MethodDelete, "/api/v1/apm/funnels/"+fid, ""); rec.Code != 200 {
		t.Fatalf("delete status=%d", rec.Code)
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/funnels/"+fid, ""); rec.Code != 404 {
		t.Fatalf("deleted get status=%d want 404", rec.Code)
	}
	audit, err := db.AuditLog(context.Background(), store.Filter{Tenant: "default", Limit: 20})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, a := range audit {
		if a.Action == "apm.funnel.create" {
			found = true
		}
	}
	if !found {
		t.Fatalf("expected funnel create audit, got %+v", audit)
	}
}

func TestAPMExceptionsAndServiceMap(t *testing.T) {
	s, db := newAPMTestServer(t)
	base := seedAPMSpans(t, db)
	from := time.UnixMilli(base - 60_000).Format(time.RFC3339)
	to := time.UnixMilli(base + 10*60_000).Format(time.RFC3339)
	body := `{"from":"` + from + `","to":"` + to + `"}`
	rec := apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/exceptions/list", body)
	if rec.Code != 200 {
		t.Fatalf("exceptions list status=%d body=%s", rec.Code, rec.Body.String())
	}
	var list struct {
		Items []store.ExceptionGroup `json:"items"`
		Total int64                  `json:"total"`
	}
	decodeBody(t, rec, &list)
	if list.Total != 1 || len(list.Items) != 1 {
		t.Fatalf("exception groups = %+v", list)
	}
	var timeout *store.ExceptionGroup
	for i := range list.Items {
		if list.Items[i].ExceptionType == "TimeoutError" {
			timeout = &list.Items[i]
		}
	}
	if timeout == nil {
		t.Fatalf("no TimeoutError group in %+v", list.Items)
	}
	// message whitespace normalization groups "upstream timed out" + "upstream  timed out"
	if timeout.Count != 3 {
		t.Fatalf("TimeoutError count=%d want 3", timeout.Count)
	}
	cnt := apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/exceptions/count", body)
	if cnt.Code != 200 || !strings.Contains(cnt.Body.String(), `"count":1`) {
		t.Fatalf("count status=%d body=%s", cnt.Code, cnt.Body.String())
	}
	// sort + tags are honored on the same list path.
	tagBody := `{"from":"` + from + `","to":"` + to + `","tags":["api"],"sort":"first_seen","order":"asc"}`
	tagRec := apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/exceptions/list", tagBody)
	if tagRec.Code != 200 || !strings.Contains(tagRec.Body.String(), `"service":"api"`) || strings.Contains(tagRec.Body.String(), `"service":"inventory"`) {
		t.Fatalf("tag filter status=%d body=%s", tagRec.Code, tagRec.Body.String())
	}
	ascRec := apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/exceptions/list", `{"from":"`+from+`","to":"`+to+`","sort":"last_seen","order":"asc"}`)
	if ascRec.Code != 200 {
		t.Fatalf("sort list status=%d body=%s", ascRec.Code, ascRec.Body.String())
	}
	// timestamp deep-link selects the nearest group event.
	t0 := strconv.FormatInt(base+900, 10)
	tRec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/exceptions/groups/"+timeout.GroupID+"?timestamp="+t0, "")
	if tRec.Code != 200 {
		t.Fatalf("timestamp group status=%d body=%s", tRec.Code, tRec.Body.String())
	}
	grp := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/exceptions/groups/"+timeout.GroupID, "")
	if grp.Code != 200 || !strings.Contains(grp.Body.String(), "TimeoutError") {
		t.Fatalf("group detail status=%d body=%s", grp.Code, grp.Body.String())
	}
	if ev := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/exceptions/events/tr-err:e-child", ""); ev.Code != 200 || !strings.Contains(ev.Body.String(), "stack line 1") {
		t.Fatalf("event detail status=%d body=%s", ev.Code, ev.Body.String())
	}
	nb := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/exceptions/events/tr-err:e-child/neighbors?groupId="+timeout.GroupID, "")
	if nb.Code != 200 {
		t.Fatalf("neighbors status=%d body=%s", nb.Code, nb.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodGet, "/api/v1/apm/exceptions/groups/nope", ""); rec.Code != 404 {
		t.Fatalf("missing group status=%d want 404", rec.Code)
	}
	// service map query returns nodes/edges from seeded cross-service spans
	rec = apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/service-map/query", body)
	if rec.Code != 200 {
		t.Fatalf("service map status=%d body=%s", rec.Code, rec.Body.String())
	}
	var m struct {
		Nodes []any `json:"nodes"`
		Edges []any `json:"edges"`
	}
	decodeBody(t, rec, &m)
	if len(m.Nodes) == 0 || len(m.Edges) == 0 {
		t.Fatalf("service map nodes=%d edges=%d body=%s", len(m.Nodes), len(m.Edges), rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/service-map/query", `{"from":2,"to":1}`); rec.Code != 400 {
		t.Fatalf("bad map range status=%d want 400", rec.Code)
	}
}

func TestAPMPermissionsServiceTokenReadOnlyAndServiceTypeAudit(t *testing.T) {
	s, db := newAPMTestServer(t)
	// service credential is read-only
	if rec := apmCall(t, s, "api", "admin", http.MethodGet, "/api/v1/apm/services?from=1h", ""); rec.Code != 200 {
		t.Fatalf("service read status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "api", "admin", http.MethodPost, "/api/v1/apm/funnels", `{"funnel_name":"blocked"}`); rec.Code != 403 {
		t.Fatalf("service write status=%d want 403 body=%s", rec.Code, rec.Body.String())
	}
	if rec := apmCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/apm/service-types", `{"name":"svc","type":"llm"}`); rec.Code != 403 {
		t.Fatalf("dev service type write status=%d want 403", rec.Code)
	}
	if rec := apmCall(t, s, "oscar", "ops", http.MethodPost, "/api/v1/apm/service-types", `{"name":"svc","type":"llm"}`); rec.Code != 403 {
		t.Fatalf("ops service type write status=%d want 403", rec.Code)
	}
	if rec := apmCall(t, s, "alice", "admin", http.MethodPost, "/api/v1/apm/service-types", `{"name":"svc","type":"llm"}`); rec.Code != 200 {
		t.Fatalf("admin service type write status=%d body=%s", rec.Code, rec.Body.String())
	}
	audit, err := db.AuditLog(context.Background(), store.Filter{Limit: 50})
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, a := range audit {
		if a.Action == "apm.service_type.update" {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing service_type audit: %+v", audit)
	}
}
