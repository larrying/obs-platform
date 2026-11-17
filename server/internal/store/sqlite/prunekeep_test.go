package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// PruneKeep must delete raw telemetry older than the window, trim the rollups,
// and leave the control-plane rows (alerts) alone — a prune that eats alerts
// would silently erase the conclusions the page is built on.
func TestPruneKeepWindowAndBulkheads(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	// 3 天前的一条链路（应被删）+ 10 分钟前的一条（应保留）
	old := span("t-old", "s-old", "", model.KindAgent, now-72*3600_000, 1200, 0.01)
	cur := span("t-new", "s-new", "", model.KindAgent, now-10*60_000, 900, 0.02)
	if err := db.InsertSpans(ctx, []*model.Span{old, cur}); err != nil {
		t.Fatalf("insert: %v", err)
	}
	// 控制面：一条告警必须活下来
	if err := db.SaveAlert(ctx, &store.Alert{
		ID: "al_keep", RuleID: "r1", RuleName: "r", Tenant: "default",
		Title: "t", Severity: "warning", Status: "open", StartedMs: now - 72*3600_000,
	}); err != nil {
		t.Fatalf("alert: %v", err)
	}

	// dry-run 只报告不动手
	rep, err := db.PruneKeep(ctx, 3*3600_000, false, true)
	if err != nil {
		t.Fatalf("dry-run: %v", err)
	}
	if rep.Spans == 0 {
		t.Fatalf("dry-run 应该报告会删的 span 数: %+v", rep)
	}
	if o, err := db.Overview(ctx, store.Filter{FromMs: 0, ToMs: now}); err == nil && o.Spans != 2 {
		t.Fatalf("dry-run 不能真的删数据, spans=%d", o.Spans)
	}

	// 真删：只留 3 小时
	rep, err = db.PruneKeep(ctx, 3*3600_000, false, false)
	if err != nil {
		t.Fatalf("prune: %v", err)
	}
	if rep.Spans != 1 {
		t.Fatalf("应删 1 条 span, got %d (%+v)", rep.Spans, rep)
	}
	traces, _, err := db.ListTraces(ctx, store.Filter{})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(traces) != 1 || traces[0].TraceID != "t-new" {
		t.Fatalf("应只剩 t-new, got %+v", traces)
	}
	alerts, err := db.Alerts(ctx, "all", 10)
	if err != nil {
		t.Fatalf("alerts: %v", err)
	}
	if len(alerts) != 1 || alerts[0].ID != "al_keep" {
		t.Fatalf("告警被误删: %+v", alerts)
	}
}
