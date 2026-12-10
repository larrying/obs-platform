package sqlite

import (
	"context"
	"strings"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 评分过滤必须真的进 SQL：拍平后的 ScoreMin/ScoreMax 由 whereTraces 用
// eval_scores 上的 EXISTS 消费。漏掉（kind 那次）时条件是静默消失的，
// 列表会变成「全部链路」而用户看不出来。
func TestWhereTracesScoreExists(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	cases := []struct {
		name string
		f    store.Filter
		want []string
		args []any
	}{
		{
			name: "min only, any evaluator",
			f:    store.Filter{ScoreMin: f(0.8)},
			want: []string{"EXISTS (SELECT 1 FROM eval_scores es WHERE es.trace_id = traces.trace_id AND es.score >= ?)"},
			args: []any{0.8},
		},
		{
			name: "named evaluator + min",
			f:    store.Filter{ScoreName: "accuracy", ScoreMin: f(0.8)},
			want: []string{"es.evaluator = ? AND es.score >= ?"},
			args: []any{"accuracy", 0.8},
		},
		{
			name: "both bounds use BETWEEN",
			f:    store.Filter{ScoreName: "accuracy", ScoreMin: f(0.5), ScoreMax: f(0.9)},
			want: []string{"es.evaluator = ? AND es.score BETWEEN ? AND ?"},
			args: []any{"accuracy", 0.5, 0.9},
		},
		{
			name: "max only",
			f:    store.Filter{ScoreMax: f(0.3)},
			want: []string{"es.score <= ?"},
			args: []any{0.3},
		},
	}
	for _, c := range cases {
		w, args := whereTraces(c.f)
		for _, want := range c.want {
			if !strings.Contains(w, want) {
				t.Fatalf("%s: where = %s, want it to contain %s", c.name, w, want)
			}
		}
		// 一条链路可能有多条评分：JOIN 会放大行数并让 COUNT/分页失真
		if strings.Contains(w, "JOIN eval_scores") {
			t.Fatalf("%s: score filter must not JOIN eval_scores: %s", c.name, w)
		}
		got := args[len(args)-len(c.args):]
		for i := range c.args {
			if got[i] != c.args[i] {
				t.Fatalf("%s: args tail = %v, want %v", c.name, got, c.args)
			}
		}
	}
}

// 保留在表达式树里的评分叶子（不同评估器 / OR / 否定）也必须渲染成同一段 EXISTS，
// 不能退化成 `lower(name) LIKE ?` 这种静默错的全文匹配。
func TestWhereTracesScoreLeafInTree(t *testing.T) {
	n := 0.9
	f := store.Filter{Expr: &store.Expr{Op: store.OpLeaf, Leaf: &store.Leaf{
		Field: "score", Cmp: "gt", Value: "accuracy", Num: n, HasNum: true,
	}}}
	w, args := whereTraces(f)
	if !strings.Contains(w, "EXISTS (SELECT 1 FROM eval_scores es") {
		t.Fatalf("score leaf fell back to a non-score condition: %s", w)
	}
	if !strings.Contains(w, "es.evaluator = ? AND es.score >= ?") {
		t.Fatalf("score leaf lost its evaluator/threshold: %s", w)
	}
	if len(args) < 2 || args[len(args)-2] != "accuracy" || args[len(args)-1] != n {
		t.Fatalf("args = %v, want a tail of [accuracy 0.9]", args)
	}
}

// 端到端：只有分数落在区间内的链路才会被列出来，限评估器时别的评估器的高分不算。
func TestListTracesScoreFilter(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	spans := []*model.Span{
		span("t1", "r1", "", model.KindAgent, now-3000, 3000, 0),
		span("t2", "r2", "", model.KindAgent, now-2000, 1500, 0),
		span("t3", "r3", "", model.KindAgent, now-1000, 900, 0),
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert: %v", err)
	}
	scores := []store.EvalScore{
		{RunID: "run1", TraceID: "t1", Evaluator: "accuracy", Score: 0.9, TsMs: now - 500},
		{RunID: "run1", TraceID: "t2", Evaluator: "accuracy", Score: 0.4, TsMs: now - 500},
		{RunID: "run1", TraceID: "t3", Evaluator: "toxicity", Score: 0.95, TsMs: now - 500},
	}
	if err := db.SaveEvalScores(ctx, scores); err != nil {
		t.Fatalf("save scores: %v", err)
	}

	list := func(f store.Filter) []string {
		f.FromMs, f.ToMs, f.Limit = now-60_000, now, 50
		traces, total, err := db.ListTraces(ctx, f)
		if err != nil {
			t.Fatalf("list traces: %v", err)
		}
		if int(total) != len(traces) {
			t.Fatalf("total %d != rows %d", total, len(traces))
		}
		out := make([]string, 0, len(traces))
		for _, tr := range traces {
			out = append(out, tr.TraceID)
		}
		return out
	}

	// 不限评估器：t1(0.9) 和 t3(0.95) 都够 0.8，t2(0.4) 不够。
	if got := list(store.Filter{ScoreMin: floatPtr(0.8)}); strings.Join(got, ",") != "t1,t3" && strings.Join(got, ",") != "t3,t1" {
		t.Fatalf("score:>=0.8 → %v, want t1 and t3", got)
	}
	// 限评估器：toxicity 的 0.95 不再算进 accuracy。
	if got := list(store.Filter{ScoreName: "accuracy", ScoreMin: floatPtr(0.8)}); len(got) != 1 || got[0] != "t1" {
		t.Fatalf("score:accuracy:>=0.8 → %v, want only t1", got)
	}
	// 区间：只有 t2 落在 0.3..0.5。
	if got := list(store.Filter{ScoreMin: floatPtr(0.3), ScoreMax: floatPtr(0.5)}); len(got) != 1 || got[0] != "t2" {
		t.Fatalf("score:[0.3 TO 0.5] → %v, want only t2", got)
	}
}

func floatPtr(v float64) *float64 { return &v }
