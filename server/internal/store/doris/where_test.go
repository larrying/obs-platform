package doris

import (
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/store"
)

func TestTraceKindUsesSpanSubquery(t *testing.T) {
	d := &DB{}
	w, args := d.whereTraces(store.Filter{Tenant: "t", Kind: "llm"})
	if !strings.Contains(w, "`trace_id` IN (SELECT `trace_id` FROM `spans`") {
		t.Fatalf("kind filter did not use spans subquery: %s", w)
	}
	found := false
	for _, a := range args {
		if a == "llm" {
			found = true
		}
	}
	if !found {
		t.Fatalf("kind arg missing: %#v", args)
	}
	if strings.Contains(w, "`kind` IN") {
		t.Fatalf("traces has no kind column, got: %s", w)
	}
}

func TestSpanAppFilterUsesTraceApp(t *testing.T) {
	d := &DB{}
	w, args := d.whereSpans(store.Filter{Tenant: "t", App: "App A"})
	if !strings.Contains(w, "`trace_id` IN (SELECT `trace_id` FROM `traces`") {
		t.Fatalf("span app filter did not include trace-level app: %s", w)
	}
	count := 0
	for _, a := range args {
		if a == "App A" {
			count++
		}
	}
	if count < 2 {
		t.Fatalf("app args = %#v, want both trace subquery and span fallback", args)
	}
}

// B-01：Doris 的 Trace/Span 时间窗谓词与 SQLite 统一为交集语义
// （end_ms >= from AND start_ms <= to），不再只按 start_ms 判窗口。
func TestTimeWindowUsesIntersectionSemantics(t *testing.T) {
	d := &DB{}
	wt, at := d.whereTraces(store.Filter{FromMs: 1000, ToMs: 2000})
	if !strings.Contains(wt, "`end_ms` >= ?") || !strings.Contains(wt, "`start_ms` <= ?") {
		t.Fatalf("traces window not intersection: %s", wt)
	}
	if len(at) != 2 || at[0] != int64(1000) || at[1] != int64(2000) {
		t.Fatalf("traces args = %#v", at)
	}
	ws, as := d.whereSpans(store.Filter{FromMs: 1000, ToMs: 2000})
	if !strings.Contains(ws, "`end_ms` >= ?") || !strings.Contains(ws, "`start_ms` <= ?") {
		t.Fatalf("spans window not intersection: %s", ws)
	}
	if len(as) != 2 {
		t.Fatalf("spans args = %#v", as)
	}
	if strings.Contains(wt, "`start_ms` < ?") || strings.Contains(ws, "`start_ms` < ?") {
		t.Fatalf("doris still uses start-only window: %s | %s", wt, ws)
	}
}
