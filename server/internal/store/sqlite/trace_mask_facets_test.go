package sqlite

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func TestTraceKindMaskAndFacetsFields(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	a1 := span("t1", "a1", "", model.KindAgent, now-3000, 2000, 0)
	a1.Service, a1.Agent, a1.Model = "svc-a", "AgentA", ""
	l1 := span("t1", "l1", "a1", model.KindLLM, now-2500, 1000, 0.01)
	l1.Service, l1.Agent, l1.Model = "svc-a", "AgentA", "gpt-4o"
	x1 := span("t1", "x1", "a1", model.KindTool, now-1200, 200, 0)
	x1.Service, x1.Agent, x1.Model = "svc-a", "AgentA", ""

	a2 := span("t2", "a2", "", model.KindAgent, now-2000, 1000, 0)
	a2.Service, a2.Agent, a2.Model = "svc-b", "AgentB", ""
	l2 := span("t2", "l2", "a2", model.KindLLM, now-1800, 800, 0.02)
	l2.Service, l2.Agent, l2.Model, l2.Status = "svc-b", "AgentB", "qwen-max", model.StatusError
	l2.ErrorMsg = "boom"

	if err := db.InsertSpans(ctx, []*model.Span{a1, l1, x1, a2, l2}); err != nil {
		t.Fatalf("insert: %v", err)
	}
	f := store.Filter{Tenant: "default", Env: "prod", FromMs: now - 60_000, ToMs: now, Limit: 10}

	// kind 过滤必须基于 traces.kind_mask，而不是静默忽略或在新数据上漏掉。
	for kind, want := range map[string]int{"llm": 2, "tool": 1, "agent": 2} {
		f.Kind = kind
		_, total, err := db.ListTraces(ctx, f)
		if err != nil {
			t.Fatalf("list kind=%s: %v", kind, err)
		}
		if int(total) != want {
			t.Errorf("kind=%s total = %d, want %d", kind, total, want)
		}
	}
	f.Kind = ""

	// 只返回请求的维度，不把其它维度也扫出来。
	got, err := db.TracesFacetsFields(ctx, f, []string{"service", "model"})
	if err != nil {
		t.Fatalf("facets fields: %v", err)
	}
	if len(got) != 2 || got[0].Field != "service" || got[1].Field != "model" {
		t.Fatalf("facets fields = %+v, want service+model", got)
	}
	svc := map[string]int64{}
	for _, it := range got[0].Items {
		svc[it.Value] = it.Count
	}
	if svc["svc-a"] != 1 || svc["svc-b"] != 1 {
		t.Errorf("service facet = %+v", got[0].Items)
	}
	models := map[string]int64{}
	for _, it := range got[1].Items {
		models[it.Value] = it.Count
	}
	if models["gpt-4o"] != 1 || models["qwen-max"] != 1 {
		t.Errorf("model facet = %+v", got[1].Items)
	}

	// 单维 fields=namespace 与旧的 8 维输出口径一致：返回 namespace 且只返回它。
	ns, err := db.TracesFacetsFields(ctx, f, []string{"namespace"})
	if err != nil {
		t.Fatalf("facets namespace: %v", err)
	}
	if len(ns) != 1 || ns[0].Field != "namespace" {
		t.Fatalf("namespace facets = %+v", ns)
	}
	if len(ns[0].Items) != 1 || ns[0].Items[0].Count != 2 {
		t.Errorf("namespace items = %+v, want count 2", ns[0].Items)
	}
}

// 老库升级：kind_mask 列被补上且历史 span 回填；之后再按 kind 过滤必须对。
func TestTraceKindMaskMigrationBackfill(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old-kind.db")
	db, err := Open(path, 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	ctx := context.Background()
	now := time.Now().UnixMilli()
	rows := []*model.Span{
		span("old-t1", "old-l1", "", model.KindLLM, now-1000, 500, 0),
		span("old-t2", "old-x2", "", model.KindTool, now-1000, 500, 0),
	}
	if err := db.InsertSpans(ctx, rows); err != nil {
		t.Fatalf("insert: %v", err)
	}
	// 模拟升级前老数据：没有 kind_mask 回填标记，mask 全 0。
	if _, err := db.w.Exec(`UPDATE traces SET kind_mask = 0`); err != nil {
		t.Fatalf("clear masks: %v", err)
	}
	if _, err := db.w.Exec(`DELETE FROM meta WHERE k = 'trace_kind_mask_v1'`); err != nil {
		t.Fatalf("clear meta: %v", err)
	}
	db.Close()

	db2, err := Open(path, 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer db2.Close()
	f := store.Filter{Tenant: "default", Env: "prod", FromMs: now - 60_000, ToMs: now, Limit: 10}
	for kind, want := range map[string]int64{"llm": 1, "tool": 1} {
		f.Kind = kind
		_, total, err := db2.ListTraces(ctx, f)
		if err != nil {
			t.Fatalf("list after migration kind=%s: %v", kind, err)
		}
		if total != want {
			t.Errorf("after migration kind=%s total = %d, want %d", kind, total, want)
		}
	}
}
