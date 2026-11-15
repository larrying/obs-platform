package query

import (
	"testing"

	"github.com/agentobs/obs-platform/server/internal/store"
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
