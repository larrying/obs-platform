package sqlite

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func newDB(t *testing.T) *DB {
	t.Helper()
	db, err := Open(filepath.Join(t.TempDir(), "test.db"), 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return db
}

func span(traceID, spanID, parent string, kind model.SpanKind, start int64, dur int64, cost float64) *model.Span {
	return &model.Span{
		Tenant: "default", Env: "prod", TraceID: traceID, SpanID: spanID, ParentID: parent,
		SessionID: "s1", UserID: "u1", Service: "cs-agent", Agent: "SupportAgent",
		Name: "span-" + spanID, Kind: kind, StartMs: start, EndMs: start + dur,
		DurationMs: dur, Status: model.StatusOK, InputTokens: 100, OutputTokens: 50,
		CostUSD: cost, Model: "gpt-4o", ToolName: func() string {
			if kind == model.KindTool {
				return "search"
			}
			return ""
		}(),
	}
}

func TestInsertAndQuery(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	spans := []*model.Span{
		span("t1", "r1", "", model.KindAgent, now-3000, 3000, 0),
		span("t1", "l1", "r1", model.KindLLM, now-2800, 2000, 0.02),
		span("t1", "x1", "r1", model.KindTool, now-800, 500, 0),
		span("t2", "r2", "", model.KindAgent, now-2000, 1500, 0.01),
		span("t2", "l2", "r2", model.KindLLM, now-1900, 1400, 0.03),
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert: %v", err)
	}

	// Idempotency: re-delivering the same batch must not double count.
	if err := db.InsertSpans(ctx, spans[:2]); err != nil {
		t.Fatalf("re-insert: %v", err)
	}

	f := store.Filter{FromMs: now - 60_000, ToMs: now, Limit: 10}
	traces, total, err := db.ListTraces(ctx, f)
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if total != 2 || len(traces) != 2 {
		t.Fatalf("want 2 traces, got total=%d len=%d", total, len(traces))
	}
	for _, tr := range traces {
		if tr.TraceID == "t1" && (tr.SpanCount != 3 || tr.InputTokens != 300) {
			t.Fatalf("t1 rollup wrong: %+v", tr)
		}
	}

	d, err := db.GetTrace(ctx, "default", "t1")
	if err != nil {
		t.Fatalf("detail: %v", err)
	}
	if len(d.Spans) != 3 {
		t.Fatalf("want 3 spans, got %d", len(d.Spans))
	}
	if d.Summary.DurationMs != 3000 {
		t.Fatalf("duration = %d", d.Summary.DurationMs)
	}
	if d.SelfTimeMs["r1"] != 500 { // 3000 - (2000 + 500)
		t.Fatalf("self time r1 = %d", d.SelfTimeMs["r1"])
	}
	if d.Bottleneck == "" {
		t.Fatal("bottleneck not computed")
	}

	ov, err := db.Overview(ctx, f)
	if err != nil {
		t.Fatalf("overview: %v", err)
	}
	if ov.Traces != 2 || ov.Spans != 5 {
		t.Fatalf("overview wrong: %+v", ov)
	}
	if ov.CostUSD < 0.059 || ov.CostUSD > 0.061 {
		t.Fatalf("cost = %v", ov.CostUSD)
	}

	rows, err := db.Breakdown(ctx, f, "model")
	if err != nil {
		t.Fatalf("breakdown: %v", err)
	}
	// 模型维度只统计「真正调用模型」的 span：这里是 2 个 llm span，
	// 不是 5 个（agent 根 span 也带 model，数进去会翻倍）。
	if len(rows) != 1 || rows[0].Key != "gpt-4o" || rows[0].Count != 2 {
		t.Fatalf("breakdown wrong: %+v", rows)
	}
	if rows[0].TokensIn != 200 || rows[0].TokensOut != 100 {
		t.Fatalf("token split wrong: in=%d out=%d", rows[0].TokensIn, rows[0].TokensOut)
	}

	facets, err := db.Facets(ctx, f)
	if err != nil {
		t.Fatalf("facets: %v", err)
	}
	if len(facets) == 0 {
		t.Fatal("no facets")
	}

	series, err := db.Series(ctx, f, 60_000)
	if err != nil {
		t.Fatalf("series: %v", err)
	}
	if len(series) == 0 {
		t.Fatal("no series")
	}
}

func TestGetTraceSummaryUsesTraceRow(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	root := span("tn1", "r1", "", model.KindAgent, now-2000, 2000, 0)
	root.Namespace = "ns-test"
	root.App = "app-test"
	root.AgentID = "agent-id-1"
	root.AgentType = "workflow"
	child := span("tn1", "l1", "r1", model.KindLLM, now-1800, 1000, 0.01)
	if err := db.InsertSpans(ctx, []*model.Span{root, child}); err != nil {
		t.Fatalf("insert: %v", err)
	}
	list, _, err := db.ListTraces(ctx, store.Filter{FromMs: now - 60_000, ToMs: now, Limit: 10})
	if err != nil || len(list) != 1 {
		t.Fatalf("list: %v %d", err, len(list))
	}
	det, err := db.GetTrace(ctx, "default", "tn1")
	if err != nil {
		t.Fatalf("detail: %v", err)
	}
	for _, got := range []struct {
		name      string
		got, want string
	}{
		{"namespace", det.Summary.Namespace, "ns-test"},
		{"app", det.Summary.App, "app-test"},
		{"agent_id", det.Summary.AgentID, "agent-id-1"},
		{"agent_type", det.Summary.AgentType, "workflow"},
	} {
		if got.got != got.want {
			t.Errorf("%s = %q, want %q", got.name, got.got, got.want)
		}
	}
	if det.Summary.SpanCount != 2 || det.Summary.DurationMs != list[0].DurationMs ||
		det.Summary.InputTokens != list[0].InputTokens || det.Summary.OutputTokens != list[0].OutputTokens {
		t.Errorf("summary mismatch: detail=%+v list=%+v", det.Summary, list[0])
	}
}
