package query

import (
	"testing"

	"github.com/obsplatform/obs/server/internal/store"
)

// Datadog 语义：@field 指的是 span 属性，不能退化成全文搜索（否则过滤会被静默忽略）。
func TestParseAttributeAndRange(t *testing.T) {
	f, err := Parse(`@gen_ai.prompt.name:support-refund service:cs-agent`, store.Filter{})
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if f.Expr == nil {
		t.Fatal("@field 必须保留在表达式树里")
	}
	// 带属性条件时不能投影成 flat（否则属性会被丢），service 应留在树里
	foundService := false
	found := false
	var walk func(e *store.Expr)
	walk = func(e *store.Expr) {
		if e == nil {
			return
		}
		if e.Leaf != nil && e.Leaf.Field == "attr.gen_ai.prompt.name" {
			found = true
		}
		if e.Leaf != nil && e.Leaf.Field == "service" && e.Leaf.Value == "cs-agent" {
			foundService = true
		}
		for _, k := range e.Kids {
			walk(k)
		}
	}
	walk(f.Expr)
	if !found {
		t.Fatalf("属性叶子丢失: %+v", f.Expr)
	}
	if !foundService {
		t.Fatalf("service 叶子丢失: %+v", f.Expr)
	}

	r, err := Parse(`duration:[100 TO 200]`, store.Filter{})
	if err != nil {
		t.Fatalf("range parse: %v", err)
	}
	if r.Expr == nil || r.Expr.Op != store.OpAnd || len(r.Expr.Kids) != 2 {
		t.Fatalf("区间语法应变成 AND 两片: %+v", r.Expr)
	}
}
