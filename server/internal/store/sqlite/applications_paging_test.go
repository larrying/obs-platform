package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func TestListApplicationsPagingAndSort(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	base := time.Now().UnixMilli() - 60_000
	var spans []*model.Span
	add := func(ns, app, traceID string, start, dur, in, out int64, cost float64, mdl string, errs int) {
		st := model.StatusOK
		if errs > 0 {
			st = model.StatusError
		}
		spans = append(spans, &model.Span{
			Tenant: "default", Env: "prod", Namespace: ns, TraceID: traceID, SpanID: "s" + traceID,
			Service: "svc-" + app, App: app, Name: "chat", Kind: model.KindLLM,
			StartMs: start, EndMs: start + dur, DurationMs: dur, Status: st,
			InputTokens: in, OutputTokens: out, CostUSD: cost, Model: mdl,
		})
	}
	add("ns1", "alpha", "ta1", base, 100, 10, 5, 0.1, "gpt-4o", 0)
	add("ns1", "alpha", "ta2", base+10, 200, 10, 5, 0.1, "gpt-4o", 1)
	add("ns1", "alpha", "ta3", base+20, 300, 10, 5, 0.1, "gpt-4o", 0)
	add("ns1", "beta", "tb1", base, 500, 20, 10, 0.5, "gpt-4o", 0)
	add("ns1", "beta", "tb2", base+10, 700, 20, 10, 0.5, "gpt-4o", 0)
	add("ns1", "gamma", "tg1", base, 900, 100, 0, 1.0, "", 0)
	add("ns1", "plain", "tp1", base, 50, 0, 0, 0.2, "", 0) // 普通服务，不应进 LLM 应用
	add("ns2", "delta", "td1", base, 400, 5, 5, 0.4, "qwen-max", 1)
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert: %v", err)
	}
	f := store.Filter{FromMs: base - 3600_000, ToMs: base + 3600_000}

	got, err := db.ListApplications(ctx, f, 2, 0, true, "p95", true)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if got.Total != 4 || len(got.Applications) != 2 {
		t.Fatalf("page1 total=%d len=%d, want 4/2", got.Total, len(got.Applications))
	}
	if got.Applications[0].App != "gamma" || got.Applications[1].App != "beta" {
		t.Fatalf("p95 desc page1 = %s,%s", got.Applications[0].App, got.Applications[1].App)
	}
	if got.Applications[0].P95 != 900 || got.Applications[1].P95 != 700 {
		t.Fatalf("p95 = %v,%v, want 900,700", got.Applications[0].P95, got.Applications[1].P95)
	}
	if got.Summary.Requests != 7 || got.Summary.Tokens != 215 {
		t.Fatalf("summary = %+v, want requests=7 tokens=215", got.Summary)
	}

	page2, err := db.ListApplications(ctx, f, 2, 2, true, "p95", true)
	if err != nil {
		t.Fatalf("list page2: %v", err)
	}
	if page2.Total != 4 || len(page2.Applications) != 2 ||
		page2.Applications[0].App != "delta" || page2.Applications[1].App != "alpha" {
		t.Fatalf("p95 desc page2 = %+v", page2.Applications)
	}
	if page2.Summary.Requests != got.Summary.Requests {
		t.Fatalf("summary changed across pages: %+v vs %+v", page2.Summary, got.Summary)
	}

	asc, err := db.ListApplications(ctx, f, 2, 0, true, "tokens", false)
	if err != nil {
		t.Fatalf("tokens asc: %v", err)
	}
	if asc.Applications[0].App != "delta" || asc.Applications[1].App != "alpha" {
		t.Fatalf("tokens asc page1 = %s,%s", asc.Applications[0].App, asc.Applications[1].App)
	}

	scoped := f
	scoped.Namespace = "ns1"
	ns, err := db.ListApplications(ctx, scoped, 10, 0, true, "requests", false)
	if err != nil {
		t.Fatalf("namespace: %v", err)
	}
	if ns.Total != 3 || len(ns.Applications) != 3 || ns.Summary.Requests != 6 {
		t.Fatalf("namespace filter total=%d len=%d summary=%+v", ns.Total, len(ns.Applications), ns.Summary)
	}

	searched := f
	searched.AppText = "QWEN"
	q, err := db.ListApplications(ctx, searched, 10, 0, true, "requests", true)
	if err != nil {
		t.Fatalf("search: %v", err)
	}
	if q.Total != 1 || len(q.Applications) != 1 || q.Applications[0].App != "delta" || q.Summary.Requests != 1 {
		t.Fatalf("app search total=%d apps=%+v summary=%+v", q.Total, q.Applications, q.Summary)
	}

	beyond, err := db.ListApplications(ctx, f, 10, 99, true, "requests", true)
	if err != nil {
		t.Fatalf("beyond: %v", err)
	}
	if beyond.Total != 4 || len(beyond.Applications) != 0 || beyond.Summary.Requests != 7 {
		t.Fatalf("beyond page total=%d len=%d summary=%+v", beyond.Total, len(beyond.Applications), beyond.Summary)
	}
}
