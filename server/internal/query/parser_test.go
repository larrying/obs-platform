package query

import (
	"testing"

	"github.com/obsplatform/obs/server/internal/store"
)

func TestParseSimpleProjectsToFlat(t *testing.T) {
	f, err := Parse(`service:cs-agent status:error "退款"`, store.Filter{FromMs: 1, ToMs: 2})
	if err != nil {
		t.Fatal(err)
	}
	if f.Service != "cs-agent" || f.Status != "error" || f.Text != "退款" {
		t.Fatalf("flat projection wrong: %+v", f)
	}
	if f.Expr != nil {
		t.Fatal("simple AND should not keep a predicate tree")
	}
}

func TestParseOr(t *testing.T) {
	f, err := Parse(`(service:cs-agent OR service:sales-copilot) status:error`, store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	// Same-field OR becomes an IN list, so the rollup fast path still works.
	if f.Expr != nil {
		t.Fatalf("same-field OR should project to IN, got tree %+v", f.Expr)
	}
	if len(f.In["service"]) != 2 || f.Status != "error" {
		t.Fatalf("projection wrong: %+v", f)
	}
}

func TestParseOrPrecedence(t *testing.T) {
	// a OR b AND c  ==  a OR (b AND c)
	f, err := Parse(`service:a OR service:b model:x`, store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	if f.Expr.Op != store.OpOr {
		t.Fatalf("want OR root, got %s", f.Expr.Op)
	}
	right := f.Expr.Kids[1]
	if right.Op != store.OpAnd {
		t.Fatalf("want AND on the right, got %s", right.Op)
	}
}

func TestParseMixedOrKeepsTree(t *testing.T) {
	// OR across different fields cannot be an IN list -> keep the tree.
	f, err := Parse(`service:a OR model:b`, store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	if f.Expr == nil || f.Expr.Op != store.OpOr {
		t.Fatalf("want OR tree, got %+v", f.Expr)
	}
}

func TestParseWildcard(t *testing.T) {
	f, err := Parse(`service:web*`, store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	if f.Expr == nil || f.Expr.Leaf.Cmp != "like" {
		t.Fatalf("want like leaf, got %+v", f.Expr)
	}
	if f.Service != "" {
		t.Fatal("wildcard must not project onto the flat filter")
	}
}

func TestParseNegation(t *testing.T) {
	f, err := Parse(`-status:error`, store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	if f.Expr == nil || f.Expr.Op != store.OpNot {
		t.Fatalf("want NOT, got %+v", f.Expr)
	}
}

func TestParseNumeric(t *testing.T) {
	f, err := Parse(`duration:>3000 @cost:>=0.01 tokens:>1000`, store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	leaves := flattenAnd(f.Expr)
	if len(leaves) != 3 {
		t.Fatalf("want 3 numeric leaves, got %+v", f.Expr)
	}
	for _, l := range leaves {
		if !l.HasNum {
			t.Fatalf("numeric leaf lost its number: %+v", l)
		}
	}
}

func TestParseQuoted(t *testing.T) {
	f, err := Parse(`name:"退款 申请"`, store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	if f.Expr == nil || f.Expr.Leaf.Value != "退款 申请" {
		t.Fatalf("quoted value wrong: %+v", f.Expr)
	}
}

func TestParseErrors(t *testing.T) {
	for _, q := range []string{`(service:a`, `"unterminated`, `duration:>abc`, `service:`} {
		if _, err := Parse(q, store.Filter{}); err == nil {
			t.Fatalf("expected error for %q", q)
		}
	}
}

// 评分过滤的解析规则：score:[评估器名:]操作符值 → ScoreName / ScoreMin / ScoreMax。
func TestParseScoreFilter(t *testing.T) {
	cases := []struct {
		q    string
		name string
		min  *float64
		max  *float64
	}{
		{"score:>=0.8", "", ptr(0.8), nil},
		{"score:accuracy:>=0.8", "accuracy", ptr(0.8), nil},
		{"score:accuracy:0.5", "accuracy", ptr(0.5), ptr(0.5)},
		{"score:<0.3", "", nil, ptr(0.3)},
		{"score:accuracy:pass", "accuracy", ptr(1), ptr(1)},
		{"score:fail", "", ptr(0), ptr(0)},
		{"score:[0.2 TO 0.9]", "", ptr(0.2), ptr(0.9)},
	}
	for _, c := range cases {
		f, err := Parse(c.q, store.Filter{})
		if err != nil {
			t.Fatalf("%s: %v", c.q, err)
		}
		if f.ScoreName != c.name || !samePtr(f.ScoreMin, c.min) || !samePtr(f.ScoreMax, c.max) {
			t.Fatalf("%s → name=%q min=%v max=%v, want name=%q min=%v max=%v",
				c.q, f.ScoreName, deref(f.ScoreMin), deref(f.ScoreMax), c.name, deref(c.min), deref(c.max))
		}
	}
}

// score 叶子拍平之后必须真的落到 Filter 上：过滤被静默丢掉（kind 那次）时，
// 「按评分筛链路」会变成「列出全部链路」，用户看不出来。
func TestParseScoreProjectsOntoFilter(t *testing.T) {
	f, err := Parse(`service:pay-agent score:>0.5`, store.Filter{})
	if err != nil {
		t.Fatal(err)
	}
	if f.Service != "pay-agent" {
		t.Fatalf("service lost: %+v", f)
	}
	if f.ScoreMin == nil || *f.ScoreMin != 0.5 || f.ScoreMax != nil {
		t.Fatalf("score:>0.5 must land on Filter.ScoreMin, got min=%v max=%v", deref(f.ScoreMin), deref(f.ScoreMax))
	}
	if f.Expr != nil {
		t.Fatalf("flat projection should clear the tree, got %+v", f.Expr)
	}
}

// 两个不同评估器（或一个不限评估器 + 一个具名）无法用单一区间表达：必须保留表达式树，
// 让 whereTraces 渲染成两个 EXISTS 条件，而不是丢掉其中一个。
func TestParseScoreMixedEvaluatorsKeepTree(t *testing.T) {
	for _, q := range []string{`score:>=0.8 score:accuracy:>0.9`, `score:accuracy:>0.7 score:toxicity:<0.1`} {
		f, err := Parse(q, store.Filter{})
		if err != nil {
			t.Fatalf("%s: %v", q, err)
		}
		if f.Expr == nil {
			t.Fatalf("%s: expected the predicate tree to survive, got %+v", q, f)
		}
		if f.ScoreMin != nil || f.ScoreMax != nil {
			t.Fatalf("%s: mixed evaluators must not collapse into one range: %+v", q, f)
		}
	}
}

func TestParseScoreErrors(t *testing.T) {
	_, err := Parse(`score:>=abc`, store.Filter{})
	if err == nil || err.Error() != `score 的值必须是数字，收到 "abc"` {
		t.Fatalf("want the Chinese number error, got %v", err)
	}
	for _, q := range []string{`score:`, `score:accuracy:`} {
		if _, err := Parse(q, store.Filter{}); err == nil {
			t.Fatalf("expected error for %q", q)
		}
	}
}

func ptr(v float64) *float64 { return &v }

func deref(p *float64) any {
	if p == nil {
		return nil
	}
	return *p
}

func samePtr(a, b *float64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
