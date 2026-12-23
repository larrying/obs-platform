package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// Dify Phoenix 根 span 的 openinference.span.kind 是 chain，不是 agent。
// /breakdown?field=agent 原来只统计 kind='agent' 的 span，Dify 数据恒为空；
// 现在与 /agents、/analytics 一致，按 traces 聚合（一个智能体一行）。
func TestBreakdownAgentUsesTraceAttribution(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	root := span("dify-t1", "root", "", model.KindChain, now-2000, 1800, 0)
	root.Agent = "fallback-agent"
	root.AgentID = "fallback-agent"
	root.Service = "dify-svc"
	child := span("dify-t1", "llm", "root", model.KindLLM, now-1900, 1500, 0.0012)
	child.Agent = "fallback-agent"
	child.AgentID = "fallback-agent"
	child.Service = "dify-svc"
	if err := db.InsertSpans(ctx, []*model.Span{root, child}); err != nil {
		t.Fatalf("insert: %v", err)
	}

	f := store.Filter{FromMs: now - 3600_000, ToMs: now + 60_000}
	for _, tc := range []struct {
		name string
		rows func() ([]model.BreakdownRow, error)
	}{
		{"span-breakdown", func() ([]model.BreakdownRow, error) { return db.Breakdown(ctx, f, "agent") }},
		{"trace-breakdown", func() ([]model.BreakdownRow, error) { return db.TracesBreakdown(ctx, f, "agent", 10) }},
	} {
		rows, err := tc.rows()
		if err != nil {
			t.Fatalf("%s: %v", tc.name, err)
		}
		if len(rows) != 1 || rows[0].Key != "fallback-agent" || rows[0].Count != 1 {
			t.Fatalf("%s: want one fallback-agent trace row, got %+v", tc.name, rows)
		}
	}
}
