package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/control"
	dashpkg "github.com/obsplatform/obs/server/internal/dashboard"
	"github.com/obsplatform/obs/server/internal/metricquery"
	"github.com/obsplatform/obs/server/internal/metrics"
)

func newDashboardTestServer(t *testing.T) *Server {
	t.Helper()
	cfg := config.Default()
	cfg.Sources.PrometheusURL = "http://prom.example"
	ctl, err := control.Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ctl.Close() })
	s := &Server{cfg: cfg, ctl: ctl, mux: http.NewServeMux()}
	s.dashboardRoutes()
	return s
}

func requestAs(r *http.Request, user, role string) *http.Request {
	ctx := context.WithValue(r.Context(), ctxKey(ctxUser), principal{User: user, Role: role})
	return r.WithContext(ctx)
}

func testKafkaDashboardJSON() string {
	return `{
	  "title":"Kafka Overview",
	  "uid":"kafka-overview",
	  "schemaVersion":42,
	  "tags":["kafka","prod"],
	  "panels":[
	    {
	      "id":1,
	      "type":"timeseries",
	      "title":"Brokers",
	      "gridPos":{"x":0,"y":0,"w":12,"h":8},
	      "targets":[{"refId":"A","expr":"sum(kafka_brokers)"}]
	    }
	  ]
	}`
}

func TestDashboardImportDryRunThenCreateAndLinkKafka(t *testing.T) {
	s := newDashboardTestServer(t)
	req := requestAs(httptest.NewRequest(http.MethodPost, "/api/v1/platform/dashboards/import?dryRun=1",
		strings.NewReader(testKafkaDashboardJSON())), "alice", "admin")
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("dry run status=%d body=%s", rec.Code, rec.Body.String())
	}
	var preview struct {
		Report   dashpkg.ImportReport `json:"report"`
		Conflict bool                 `json:"conflict"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &preview); err != nil {
		t.Fatal(err)
	}
	if preview.Conflict || preview.Report.UID != "kafka-overview" {
		t.Fatalf("preview = %+v", preview)
	}
	if len(preview.Report.Components) != 1 || preview.Report.Components[0].Component != "kafka" {
		t.Fatalf("components = %+v", preview.Report.Components)
	}
	if _, err := s.ctl.GetDashboard(context.Background(), "kafka-overview"); !errors.Is(err, control.ErrDashboardNotFound) {
		t.Fatalf("dry run wrote dashboard: %v", err)
	}

	req = requestAs(httptest.NewRequest(http.MethodPost, "/api/v1/platform/dashboards/import",
		strings.NewReader(testKafkaDashboardJSON())), "alice", "admin")
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("import status=%d body=%s", rec.Code, rec.Body.String())
	}

	req = requestAs(httptest.NewRequest(http.MethodGet,
		"/api/v1/platform/dashboards/related?kind=middleware&component=kafka", nil), "alice", "admin")
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("related status=%d body=%s", rec.Code, rec.Body.String())
	}
	var related struct {
		Items []control.RelatedDashboard `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &related); err != nil {
		t.Fatal(err)
	}
	if len(related.Items) != 1 || related.Items[0].UID != "kafka-overview" {
		t.Fatalf("related = %+v", related.Items)
	}
}

func TestDashboardImportRejectsUnknownLinkBeforeWriting(t *testing.T) {
	s := newDashboardTestServer(t)
	body := map[string]any{
		"dashboard": json.RawMessage(testKafkaDashboardJSON()),
		"links": []map[string]any{
			{"kind": "middleware", "component": "not-real", "relation": "manual", "role": "related"},
		},
	}
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatal(err)
	}
	req := requestAs(httptest.NewRequest(http.MethodPost, "/api/v1/platform/dashboards/import",
		strings.NewReader(string(raw))), "alice", "admin")
	rec := httptest.NewRecorder()
	s.handleImportDashboard(rec, req)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", rec.Code, rec.Body.String())
	}
	if _, err := s.ctl.GetDashboard(context.Background(), "kafka-overview"); !errors.Is(err, control.ErrDashboardNotFound) {
		t.Fatalf("invalid import left a dashboard behind: %v", err)
	}
}

func TestDashboardRBACBlocksServiceAndDevWrites(t *testing.T) {
	s := newDashboardTestServer(t)
	for _, tc := range []struct {
		name, user, role string
		method, path     string
	}{
		{"dev create", "dana", "dev", http.MethodPost, "/api/v1/platform/dashboards"},
		{"ops import", "oscar", "ops", http.MethodPost, "/api/v1/platform/dashboards/import"},
		{"api service import", "api", "admin", http.MethodPost, "/api/v1/platform/dashboards/import"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			body := `{"title":"x"}`
			if strings.Contains(tc.path, "/import") {
				body = testKafkaDashboardJSON()
			}
			req := requestAs(httptest.NewRequest(tc.method, tc.path, strings.NewReader(body)), tc.user, tc.role)
			rec := httptest.NewRecorder()
			s.mux.ServeHTTP(rec, req)
			if rec.Code != http.StatusForbidden {
				t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
			}
		})
	}
	req := requestAs(httptest.NewRequest(http.MethodGet, "/api/v1/platform/dashboards", nil), "dana", "dev")
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("dev list status=%d body=%s", rec.Code, rec.Body.String())
	}
}

type dashFakeSource struct {
	calls atomic.Int32
}

func (f *dashFakeSource) Instant(context.Context, metrics.Query) ([]metrics.Series, error) {
	return nil, errors.New("not used")
}

func (f *dashFakeSource) Range(_ context.Context, q metrics.Query) ([]metrics.Series, error) {
	f.calls.Add(1)
	if strings.Contains(q.Expr, "bad_metric") {
		return nil, &metrics.Error{Status: 400, Type: "bad_data", Msg: "unknown metric"}
	}
	return []metrics.Series{{
		Labels: map[string]string{"cluster": "prod"},
		Points: [][2]any{{int64(1700000000000), 3.0}},
	}}, nil
}

func TestExecuteDashboardQueriesDedupesAndIsolatesPanelErrors(t *testing.T) {
	src := &dashFakeSource{}
	req := dashboardQueryRequest{
		From: 1700000000000, To: 1700000600000,
		Panels: []dashboardQueryPanel{
			{ID: "p1", Targets: []dashboardTarget{{RefID: "A", Expr: `sum(kafka_brokers)`}}},
			{ID: "p2", Targets: []dashboardTarget{{RefID: "A", Expr: `sum(kafka_brokers)`}}},
			{ID: "bad", Targets: []dashboardTarget{{RefID: "A", Expr: `bad_metric`}}},
		},
	}
	got := executeDashboardQueries(context.Background(), src, req)
	if src.calls.Load() != 2 {
		t.Fatalf("calls = %d, want 2 (one duplicate deduped)", src.calls.Load())
	}
	if got["p1"].State != "done" || got["p2"].State != "done" || !got["p1"].Meta.Deduped {
		t.Fatalf("results = %+v", got)
	}
	if got["bad"].State != "error" || got["bad"].Error == nil || got["bad"].Error.Status != 400 {
		t.Fatalf("bad result = %+v", got["bad"])
	}
}

func TestExecuteDashboardQueriesOrdersFormulaDependencies(t *testing.T) {
	src := &dashFakeSource{}
	exprDS := &metricquery.DatasourceRef{Type: "__expr__", UID: "__expr__"}
	req := dashboardQueryRequest{
		From: 1700000000000, To: 1700000600000,
		Panels: []dashboardQueryPanel{{
			ID: "p1",
			Targets: []dashboardTarget{
				{RefID: "F2", Datasource: exprDS, Type: "math", Expression: "$F1 + 1"},
				{RefID: "F1", Datasource: exprDS, Type: "math", Expression: "$A * 2"},
				{RefID: "A", Expr: "sum(kafka_brokers)"},
			},
		}},
	}
	got := executeDashboardQueries(context.Background(), src, req)
	panel := got["p1"]
	if panel.State != "done" || len(panel.Series) < 2 {
		t.Fatalf("panel = %+v", panel)
	}
	refs := map[string]bool{}
	for _, series := range panel.Series {
		refs[series.RefID] = true
	}
	if !refs["A"] || !refs["F1"] || !refs["F2"] {
		t.Fatalf("series refs = %+v", refs)
	}
}

type rangeRecordingSource struct {
	mu      sync.Mutex
	queries []metrics.Query
}

func (s *rangeRecordingSource) Instant(_ context.Context, q metrics.Query) ([]metrics.Series, error) {
	s.mu.Lock()
	s.queries = append(s.queries, q)
	s.mu.Unlock()
	return []metrics.Series{{Points: [][2]any{{q.ToMs, 1.0}}}}, nil
}

func (s *rangeRecordingSource) Range(_ context.Context, q metrics.Query) ([]metrics.Series, error) {
	s.mu.Lock()
	s.queries = append(s.queries, q)
	s.mu.Unlock()
	return []metrics.Series{{Labels: map[string]string{"cluster": "main"}, Points: [][2]any{{q.ToMs, 3.0}}}}, nil
}

func TestExecuteDashboardQueriesHonorsPanelTimeOverridesAndCompare(t *testing.T) {
	src := &rangeRecordingSource{}
	req := dashboardQueryRequest{
		From: 1_700_000_000_000, To: 1_700_003_600_000,
		Panels: []dashboardQueryPanel{{
			ID:   "p1",
			From: 1_700_001_800_000, To: 1_700_002_400_000,
			CompareFrom: 1_700_001_200_000, CompareTo: 1_700_001_800_000,
			Targets: []dashboardTarget{{RefID: "A", Expr: "kafka_brokers"}},
		}},
	}
	result := executeDashboardQueries(context.Background(), src, req)["p1"]
	if result.State != "done" || len(result.Series) != 2 {
		t.Fatalf("result = %+v", result)
	}
	refs := map[string]bool{}
	for _, series := range result.Series {
		refs[series.RefID] = true
	}
	if !refs["A"] || !refs["A__compare"] {
		t.Fatalf("refs = %+v", refs)
	}
	src.mu.Lock()
	defer src.mu.Unlock()
	if len(src.queries) != 2 {
		t.Fatalf("queries = %+v", src.queries)
	}
	seen := map[[2]int64]bool{}
	for _, q := range src.queries {
		seen[[2]int64{q.FromMs, q.ToMs}] = true
	}
	if !seen[[2]int64{req.Panels[0].From, req.Panels[0].To}] ||
		!seen[[2]int64{req.Panels[0].CompareFrom, req.Panels[0].CompareTo}] {
		t.Fatalf("range queries = %+v", src.queries)
	}
}

func TestDashboardEffectiveStepHonorsMinIntervalAndMaxPoints(t *testing.T) {
	step := dashboardEffectiveStep(1700000000000, 1700003600000, dashboardQueryPanel{
		MinInterval: "90s", MaxDataPoints: 50,
	})
	if step != 90_000 {
		t.Fatalf("step = %d, want 90s (minInterval wins over 1h/50-point budget)", step)
	}
	if step%1000 != 0 {
		t.Fatalf("step = %d, want millisecond-rounded second", step)
	}
}

func TestDashboardEffectiveStepStepOverridesAndDurationUnits(t *testing.T) {
	from, to := int64(1700000000000), int64(1700003600000)
	auto := dashboardEffectiveStep(from, to, dashboardQueryPanel{MinInterval: "90s", MaxDataPoints: 50})
	if auto != 90_000 {
		t.Fatalf("auto step = %d, want 90s", auto)
	}
	if got := dashboardEffectiveStep(from, to, dashboardQueryPanel{MinInterval: "90s", MaxDataPoints: 50, Step: "auto"}); got != auto {
		t.Fatalf("step=auto = %d, want %d", got, auto)
	}
	if got := dashboardEffectiveStep(from, to, dashboardQueryPanel{Step: "30000"}); got != 30_000 {
		t.Fatalf("numeric step 30000 = %d, want 30s in ms", got)
	}
	if got := dashboardEffectiveStep(from, to, dashboardQueryPanel{Step: "2m"}); got != 120_000 {
		t.Fatalf("step 2m = %d, want 120000", got)
	}
}

func TestDashboardSaveConflictAndDuplicateStructuredCodes(t *testing.T) {
	s := newDashboardTestServer(t)
	req := requestAs(httptest.NewRequest(http.MethodPost, "/api/v1/platform/dashboards",
		strings.NewReader(`{"title":"Structured","uid":"structured","doc":{"uid":"structured","title":"Structured","schemaVersion":42,"panels":[]}}`)), "alice", "admin")
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	if rec.Code != http.StatusCreated {
		t.Fatalf("create status=%d body=%s", rec.Code, rec.Body.String())
	}
	// Duplicate create -> already-exists
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, requestAs(httptest.NewRequest(http.MethodPost, "/api/v1/platform/dashboards",
		strings.NewReader(`{"title":"Structured","uid":"structured","doc":{"uid":"structured","title":"Structured"}}`)), "alice", "admin"))
	var dup struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &dup)
	if rec.Code != http.StatusConflict || dup.Code != "already-exists" {
		t.Fatalf("duplicate status=%d code=%q body=%s", rec.Code, dup.Code, rec.Body.String())
	}
	// Update with stale version -> version-mismatch + causes + current_version
	body := `{"version":99,"dashboard":{"uid":"structured","title":"Structured 2","schemaVersion":42,"panels":[]}}`
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, requestAs(httptest.NewRequest(http.MethodPut, "/api/v1/platform/dashboards/structured",
		strings.NewReader(body)), "alice", "admin"))
	var conflict struct {
		Code           string   `json:"code"`
		Status         string   `json:"status"`
		CurrentVersion int      `json:"current_version"`
		Causes         []string `json:"causes"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &conflict)
	if rec.Code != http.StatusConflict || conflict.Code != "version-mismatch" || conflict.Status != "version-mismatch" || conflict.CurrentVersion != 1 || len(conflict.Causes) == 0 {
		t.Fatalf("conflict status=%d body=%s parsed=%+v", rec.Code, rec.Body.String(), conflict)
	}
	// List includes server-side facets
	rec = httptest.NewRecorder()
	s.mux.ServeHTTP(rec, requestAs(httptest.NewRequest(http.MethodGet, "/api/v1/platform/dashboards?limit=1", nil), "alice", "admin"))
	var list struct {
		Facets control.DashboardFacets `json:"facets"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatal(err)
	}
	if len(list.Facets.Creators) == 0 {
		t.Fatalf("list facets missing: %s", rec.Body.String())
	}
}
