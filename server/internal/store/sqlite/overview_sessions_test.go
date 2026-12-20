package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 概览「会话数」必须跟着筛选维度收窄（service / namespace / env / app / model …），
// 否则切命名空间或按服务看概览时显示的仍是全站会话数，与 /sessions 列表不一致。
// 两条读路径（raw 与 rollup）都要覆盖。
func TestOverviewSessionsRespectsFilter(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	base := (now/60000)*60000 - 5*60000 // 5 分钟前整分，rollup 可覆盖
	add := func(traceID, spanID, svc, ns, env, app, modelName, session, user string, start int64, status model.Status) {
		sp := &model.Span{
			Tenant: "default", Env: env, Namespace: ns, TraceID: traceID, SpanID: spanID,
			Service: svc, App: app, Model: modelName, Agent: "agent-" + svc,
			SessionID: session, UserID: user, Name: "chat", Kind: model.KindLLM,
			StartMs: start, EndMs: start + 500, DurationMs: 500, Status: status,
			InputTokens: 10, OutputTokens: 5, CostUSD: 0.01,
		}
		if err := db.InsertSpans(ctx, []*model.Span{sp}); err != nil {
			t.Fatalf("insert span: %v", err)
		}
	}
	// 服务 A：2 个会话（s1 两条链路、s2 一条），命名空间 ns-a，env prod
	add("ta1", "sa1", "svc-a", "ns-a", "prod", "app-a", "gpt-4o", "sess-a1", "u1", base, model.StatusOK)
	add("ta2", "sa2", "svc-a", "ns-a", "prod", "app-a", "gpt-4o", "sess-a1", "u1", base+1000, model.StatusError)
	add("ta3", "sa3", "svc-a", "ns-a", "prod", "app-a", "gpt-4o", "sess-a2", "u2", base+2000, model.StatusOK)
	// 服务 B：1 个会话，命名空间 ns-b，env test（同库里混环境）
	add("tb1", "sb1", "svc-b", "ns-b", "test", "app-b", "qwen-max", "sess-b1", "u3", base, model.StatusOK)

	check := func(stage string) {
		t.Helper()
		f0 := store.Filter{FromMs: base - 60_000, ToMs: base + 3600_000}
		all, err := db.Overview(ctx, f0)
		if err != nil {
			t.Fatalf("%s overview all: %v", stage, err)
		}
		if all.Sessions != 3 || all.AvgTurns != 4.0/3.0 {
			t.Fatalf("%s all sessions=%d avg_turns=%v, want 3 / 4/3", stage, all.Sessions, all.AvgTurns)
		}
		cases := []struct {
			name  string
			patch func(*store.Filter)
			want  int64
		}{
			{"service", func(f *store.Filter) { f.Service = "svc-a" }, 2},
			{"namespace", func(f *store.Filter) { f.Namespace = "ns-a" }, 2},
			{"env", func(f *store.Filter) { f.Env = "test" }, 1},
			{"app", func(f *store.Filter) { f.App = "app-b" }, 1},
			{"model", func(f *store.Filter) { f.Model = "gpt-4o" }, 2},
			{"agent", func(f *store.Filter) { f.Agent = "agent-svc-a" }, 2},
		}
		for _, c := range cases {
			f := f0
			c.patch(&f)
			o, err := db.Overview(ctx, f)
			if err != nil {
				t.Fatalf("%s overview %s: %v", stage, c.name, err)
			}
			if o.Sessions != c.want {
				t.Fatalf("%s filter %s: sessions=%d, want %d", stage, c.name, o.Sessions, c.want)
			}
		}
	}
	check("raw")
	if err := db.Rollup(ctx, 0, now); err != nil {
		t.Fatalf("rollup: %v", err)
	}
	check("rollup")

	// /sessions 列表按 env 过滤也要生效（单实例库里混多环境）
	list, total, err := db.ListSessions(ctx, store.Filter{
		FromMs: base - 60_000, ToMs: base + 3600_000, Env: "test",
	})
	if err != nil {
		t.Fatalf("list sessions by env: %v", err)
	}
	if total != 1 || len(list) != 1 || list[0].SessionID != "sess-b1" {
		t.Fatalf("sessions env=test total=%d list=%+v", total, list)
	}
}
