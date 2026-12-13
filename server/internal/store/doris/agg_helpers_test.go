package doris

import (
	"testing"

	"github.com/obsplatform/obs/server/internal/store"
)

func TestPctFromHist(t *testing.T) {
	// 100 个值全部落在 [100,200) 桶（i=2）：p95 应插值到该桶内。
	counts := make([]int64, 16)
	counts[3] = 100
	got := pctFromHist(counts, 0.95)
	if got < 100 || got >= 200 {
		t.Fatalf("p95 = %v, want in [100,200)", got)
	}
	if pctFromHist(make([]int64, 16), 0.95) != 0 {
		t.Fatal("empty histogram should return 0")
	}
}

func TestGuardListWindow(t *testing.T) {
	day := int64(24 * 3600 * 1000)
	if err := guardListWindow(store.Filter{FromMs: 0, ToMs: 31 * day}); err == nil {
		t.Fatal("31d unfiltered list should be rejected")
	}
	if err := guardListWindow(store.Filter{FromMs: 0, ToMs: 31 * day, Service: "svc"}); err != nil {
		t.Fatalf("filtered list should pass: %v", err)
	}
	if err := guardListWindow(store.Filter{FromMs: 0, ToMs: 31 * day, TraceID: "t"}); err != nil {
		t.Fatalf("trace detail should pass: %v", err)
	}
}
