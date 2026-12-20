package api

import (
	"context"
	"encoding/json"
	"math"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/cost"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func TestCostBreakdownFiltersAppAcrossDimensions(t *testing.T) {
	s, db := newBatchServer(t)
	s.costs = cost.New(nil)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	base := now - 2*60_000
	from, to := base-60_000, base+60_000

	spans := []*model.Span{
		{
			Tenant: "default", Env: "prod", Namespace: "ns-a", TraceID: "trace-a", SpanID: "root-a",
			Service: "svc-a", Agent: "AgentA", App: "App A", Name: "agent.run", Kind: model.KindAgent,
			StartMs: base, EndMs: base + 1000, DurationMs: 1000, Status: model.StatusOK,
		},
		{
			Tenant: "default", Env: "prod", Namespace: "ns-a", TraceID: "trace-a", SpanID: "llm-a",
			ParentID: "root-a", Service: "svc-a", Agent: "AgentA", Name: "llm.chat", Kind: model.KindLLM,
			StartMs: base + 100, EndMs: base + 900, DurationMs: 800, Status: model.StatusOK,
			Model: "model-a", InputTokens: 100, OutputTokens: 50, CostUSD: 0.01,
		},
		{
			Tenant: "default", Env: "prod", Namespace: "ns-b", TraceID: "trace-b", SpanID: "root-b",
			Service: "svc-b", Agent: "AgentB", App: "App B", Name: "agent.run", Kind: model.KindAgent,
			StartMs: base + 2000, EndMs: base + 3000, DurationMs: 1000, Status: model.StatusOK,
		},
		{
			Tenant: "default", Env: "prod", Namespace: "ns-b", TraceID: "trace-b", SpanID: "llm-b",
			ParentID: "root-b", Service: "svc-b", Agent: "AgentB", Name: "llm.chat", Kind: model.KindLLM,
			StartMs: base + 2100, EndMs: base + 2900, DurationMs: 800, Status: model.StatusOK,
			Model: "model-b", InputTokens: 200, OutputTokens: 100, CostUSD: 0.02,
		},
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert spans: %v", err)
	}
	if err := db.Rollup(ctx, from, to); err != nil {
		t.Fatalf("rollup: %v", err)
	}

	values := url.Values{}
	values.Set("from", strconv.FormatInt(from, 10))
	values.Set("to", strconv.FormatInt(to, 10))
	values.Set("app", "App A")
	req := httptest.NewRequest(http.MethodGet, "/api/v1/platform/cost?"+values.Encode(), nil)
	rec := httptest.NewRecorder()
	s.handleCostBreakdown(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var got struct {
		TotalCostUSD float64              `json:"total_cost_usd"`
		ByModel      []model.BreakdownRow `json:"by_model"`
		ByService    []model.BreakdownRow `json:"by_service"`
		ByAgent      []model.BreakdownRow `json:"by_agent"`
		ByApp        []store.AppStat      `json:"by_app"`
		ByNamespace  []model.BreakdownRow `json:"by_namespace"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if math.Abs(got.TotalCostUSD-0.01) > 1e-9 {
		t.Errorf("total_cost_usd = %v, want 0.01 (only App A)", got.TotalCostUSD)
	}
	if len(got.ByModel) != 1 || got.ByModel[0].Key != "model-a" {
		t.Errorf("by_model = %+v, want only model-a", got.ByModel)
	}
	if len(got.ByService) != 1 || got.ByService[0].Key != "svc-a" {
		t.Errorf("by_service = %+v, want only svc-a", got.ByService)
	}
	if len(got.ByAgent) != 1 || got.ByAgent[0].Key != "AgentA" {
		t.Errorf("by_agent = %+v, want only AgentA", got.ByAgent)
	}
	if len(got.ByApp) != 1 || got.ByApp[0].App != "App A" {
		t.Errorf("by_app = %+v, want only App A", got.ByApp)
	}
	if len(got.ByNamespace) != 1 || got.ByNamespace[0].Key != "ns-a" {
		t.Errorf("by_namespace = %+v, want only ns-a", got.ByNamespace)
	}

	pts, err := db.Series(ctx, store.Filter{FromMs: from, ToMs: to, App: "App A"}, 60_000)
	if err != nil {
		t.Fatalf("series: %v", err)
	}
	var seriesCost float64
	for _, p := range pts {
		seriesCost += p.CostUSD
	}
	if math.Abs(seriesCost-0.01) > 1e-9 {
		t.Errorf("series cost = %v, want 0.01 (only App A)", seriesCost)
	}

	spans, total, err := db.ListSpans(ctx, store.Filter{FromMs: from, ToMs: to, App: "App A", Limit: 50})
	if err != nil {
		t.Fatalf("list spans: %v", err)
	}
	if total != 2 || len(spans) != 2 {
		t.Errorf("app filter spans total=%d len=%d, want 2 (root + child of App A)", total, len(spans))
	}
}
