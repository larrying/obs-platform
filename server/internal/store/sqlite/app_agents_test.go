package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func TestApplicationsAggregateAppModes(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	base := time.Now().UnixMilli() - 60_000
	spans := []*model.Span{
		{
			Tenant: "default", Env: "prod", Namespace: "ns1", TraceID: "mode-1", SpanID: "s1",
			Service: "dify-demo", App: "Refund Bot", AppID: "app-1", AppMode: "workflow",
			Name: "workflow_run", Kind: model.KindChain, StartMs: base, EndMs: base + 100,
			DurationMs: 100, Status: model.StatusOK,
		},
		{
			Tenant: "default", Env: "prod", Namespace: "ns1", TraceID: "mode-2", SpanID: "s2",
			Service: "dify-demo", App: "Refund Bot", AppID: "app-1", AppMode: "chatflow",
			Name: "message", Kind: model.KindChain, StartMs: base + 10, EndMs: base + 120,
			DurationMs: 110, Status: model.StatusOK,
		},
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert: %v", err)
	}
	f := store.Filter{FromMs: base - 3600_000, ToMs: base + 3600_000}
	apps, err := db.Applications(ctx, f)
	if err != nil {
		t.Fatalf("applications: %v", err)
	}
	if len(apps) != 1 || len(apps[0].AppModes) != 2 ||
		apps[0].AppModes[0] != "chatflow" || apps[0].AppModes[1] != "workflow" {
		t.Fatalf("app modes = %+v", apps)
	}
	list, err := db.ListApplications(ctx, f, 10, 0, false, "requests", true)
	if err != nil {
		t.Fatalf("list applications: %v", err)
	}
	if len(list.Applications) != 1 || len(list.Applications[0].AppModes) != 2 {
		t.Fatalf("list app modes = %+v", list.Applications)
	}
}

func TestAgentsOnlyIncludeRealAgentsAndUseStoredType(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	base := time.Now().UnixMilli() - 60_000
	newTrace := func(ns, traceID, app, appMode, agent, agentID, agentType, rootName string) *model.Span {
		return &model.Span{
			Tenant: "default", Env: "prod", Namespace: ns, TraceID: traceID, SpanID: "s-" + traceID,
			Service: "svc", App: app, AppMode: appMode, Agent: agent, AgentID: agentID, AgentType: agentType,
			Name: rootName, Kind: model.KindChain, StartMs: base, EndMs: base + 100,
			DurationMs: 100, Status: model.StatusOK,
		}
	}
	spans := []*model.Span{
		// Dify 应用只有应用维度，没有真实 agent：不得进入智能体清单。
		newTrace("ns1", "dify-app", "Refund Bot", "agent", "", "", "", "workflow_run"),
		// 真实 agent 的类型只取落库 agent_type，不能从根 span 名或 app_mode 推导。
		newTrace("ns1", "real-1", "Refund Bot", "agent", "Worker", "", "", "workflow_run"),
		// 同名 agent 在另一个命名空间必须独立成行，且保留真实 agent_type。
		newTrace("ns2", "real-2", "Refund Bot", "chatflow", "Worker", "", "custom", "message"),
		newTrace("ns1", "real-3", "Refund Bot", "chatflow", "Researcher", "", "agent", "message"),
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert: %v", err)
	}
	f := store.Filter{FromMs: base - 3600_000, ToMs: base + 3600_000}
	rows, total, err := db.Agents(ctx, f, "", "", false, 20, 0)
	if err != nil {
		t.Fatalf("agents: %v", err)
	}
	if total != 3 || len(rows) != 3 {
		t.Fatalf("agents total=%d rows=%+v, want 3 real agents", total, rows)
	}
	got := map[string]store.AgentSummary{}
	for _, row := range rows {
		got[row.Namespace+"|"+row.Name] = row
	}
	if _, ok := got["ns1|(unknown)"]; ok {
		t.Fatalf("application-only trace leaked into agents: %+v", rows)
	}
	if row := got["ns1|Worker"]; row.Type != "" || row.AppMode != "agent" {
		t.Fatalf("ns1 Worker type/app_mode = %q/%q, want empty/agent", row.Type, row.AppMode)
	}
	if row := got["ns2|Worker"]; row.Type != "custom" || row.AppMode != "chatflow" {
		t.Fatalf("ns2 Worker type/app_mode = %q/%q, want custom/chatflow", row.Type, row.AppMode)
	}
	if row := got["ns1|Researcher"]; row.Type != "agent" {
		t.Fatalf("Researcher type = %q, want agent", row.Type)
	}
}
