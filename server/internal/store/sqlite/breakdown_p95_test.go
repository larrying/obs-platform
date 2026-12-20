package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// B-05/D-36：namespace 分组此前回退成 16 个全 0 的直方图桶，P95 恒为 0。
// 24h 窗口内应走明细精确 P95（最近秩），与同一批链路的 duration 分布对得上。
func TestTracesBreakdownNamespaceP95NotZero(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	base := now - 10*60_000

	var spans []*model.Span
	n := 0
	for _, d := range []int64{100, 200, 300, 400, 500} {
		n++
		sp := span("ns-trace", "s"+string(rune('0'+n)), "", model.KindOther, base+int64(n)*1000, d, 0)
		sp.Service = "svc-a"
		sp.Namespace = "ns-alpha"
		spans = append(spans, sp)
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert: %v", err)
	}
	rows, err := db.TracesBreakdown(ctx, store.Filter{FromMs: now - 3600_000, ToMs: now, Limit: 10}, "namespace", 10)
	if err != nil {
		t.Fatalf("TracesBreakdown: %v", err)
	}
	if len(rows) == 0 {
		t.Fatalf("no rows")
	}
	var got *model.BreakdownRow
	for i := range rows {
		if rows[i].Key == "ns-alpha" {
			got = &rows[i]
		}
	}
	if got == nil {
		t.Fatalf("ns-alpha missing: %+v", rows)
	}
	if got.P95 != 4500 {
		t.Errorf("namespace P95 = %v, want 500 (最近秩 n=5 rank=5)", got.P95)
	}
}
