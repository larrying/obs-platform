package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// EvalScoresCount 必须和 EvalScores 用同一组过滤条件（含 evaluator / failedOnly），
// 否则 /evaluations/scores?evaluator=…&failed=1 的 total 是未过滤总数，与列表对不上。
func TestEvalScoresCountMatchesFilters(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	scores := []store.EvalScore{
		{RunID: "r1", TraceID: "t1", Evaluator: "latency", Score: 1, Label: "ok", Threshold: 0.5, TsMs: now - 3000},
		{RunID: "r1", TraceID: "t2", Evaluator: "latency", Score: 0.4, Label: "slow", Threshold: 0.5, TsMs: now - 2000},
		{RunID: "r2", TraceID: "t2", Evaluator: "pii_leak", Score: 0.05, Label: "pii", Threshold: 0.9, TsMs: now - 1000},
	}
	if err := db.SaveEvalScores(ctx, scores); err != nil {
		t.Fatalf("save: %v", err)
	}
	from, to := now-60_000, now+60_000
	cases := []struct {
		name       string
		evaluator  string
		failedOnly bool
		want       int64
	}{
		{"all", "", false, 3},
		{"failed all", "", true, 2},
		{"one evaluator", "latency", false, 2},
		{"one evaluator failed", "latency", true, 1},
		{"other evaluator failed", "pii_leak", true, 1},
		{"unknown evaluator", "nope", false, 0},
	}
	for _, c := range cases {
		got, err := db.EvalScoresCount(ctx, c.evaluator, c.failedOnly, from, to, "", "", "")
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if got != c.want {
			t.Fatalf("%s: count=%d, want %d", c.name, got, c.want)
		}
		list, err := db.EvalScores(ctx, c.evaluator, c.failedOnly, from, to, 100, "", "", "")
		if err != nil {
			t.Fatalf("%s list: %v", c.name, err)
		}
		if int64(len(list)) != int64(c.want) {
			t.Fatalf("%s: list=%d count=%d disagree", c.name, len(list), got)
		}
	}
}
