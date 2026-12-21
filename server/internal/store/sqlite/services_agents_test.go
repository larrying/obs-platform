package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func TestServicesAggregate(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	base := time.Now().UnixMilli() - 60_000
	spans := []*model.Span{
		{
			Tenant: "default", Env: "prod", Namespace: "ns1", TraceID: "mode-1", SpanID: "s1",
			Service: "dify-instance-1", Agent: "Refund Workflow",
			Name: "workflow_run", Kind: model.KindChain, StartMs: base, EndMs: base + 100,
			DurationMs: 100, Status: model.StatusOK,
		},
		{
			Tenant: "default", Env: "prod", Namespace: "ns1", TraceID: "mode-2", SpanID: "s2",
			Service: "dify-instance-1", Agent: "Support Chatflow",
			Name: "message", Kind: model.KindChain, StartMs: base + 10, EndMs: base + 120,
			DurationMs: 110, Status: model.StatusOK,
		},
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert: %v", err)
	}
	f := store.Filter{FromMs: base - 3600_000, ToMs: base + 3600_000}
	rows, err := db.Services(ctx, f)
	if err != nil {
		t.Fatalf("services: %v", err)
	}
	if len(rows) != 1 || rows[0].Service != "dify-instance-1" || rows[0].Requests != 2 || rows[0].AgentCount != 2 {
		t.Fatalf("services = %+v", rows)
	}
	list, err := db.ListServices(ctx, f, 10, 0, false, "requests", true)
	if err != nil {
		t.Fatalf("list services: %v", err)
	}
	if len(list.Services) != 1 || list.Services[0].Service != "dify-instance-1" || list.Total != 1 {
		t.Fatalf("list services = %+v", list)
	}
}

func TestAgentsGroupByNamespaceServiceAndAgent(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	base := time.Now().UnixMilli() - 60_000
	newTrace := func(ns, traceID, service, agent, agentID, rootName string) *model.Span {
		return &model.Span{
			Tenant: "default", Env: "prod", Namespace: ns, TraceID: traceID, SpanID: "s-" + traceID,
			Service: service, Agent: agent, AgentID: agentID,
			Name: rootName, Kind: model.KindChain, StartMs: base, EndMs: base + 100,
			DurationMs: 100, Status: model.StatusOK,
		}
	}
	spans := []*model.Span{
		// 只有服务、没有智能体：不得进入智能体清单。
		newTrace("ns1", "svc-only", "svc-a", "", "", "workflow_run"),
		newTrace("ns1", "real-1", "svc-a", "Worker", "", "workflow_run"),
		newTrace("ns2", "real-2", "svc-a", "Worker", "worker-ns2", "message"),
		newTrace("ns1", "real-3", "svc-b", "Worker", "", "message"),
		newTrace("ns1", "real-4", "svc-a", "Researcher", "", "message"),
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert: %v", err)
	}
	f := store.Filter{FromMs: base - 3600_000, ToMs: base + 3600_000}
	rows, total, err := db.Agents(ctx, f, "", false, 20, 0)
	if err != nil {
		t.Fatalf("agents: %v", err)
	}
	if total != 4 || len(rows) != 4 {
		t.Fatalf("agents total=%d rows=%+v, want 4", total, rows)
	}
	got := map[string]store.AgentSummary{}
	for _, row := range rows {
		got[row.Namespace+"|"+row.Service+"|"+row.Name] = row
	}
	if _, ok := got["ns1|svc-a|(unknown)"]; ok {
		t.Fatalf("service-only trace leaked into agents: %+v", rows)
	}
	if _, ok := got["ns1|svc-a|Worker"]; !ok {
		t.Fatalf("missing ns1/svc-a Worker: %+v", rows)
	}
	if _, ok := got["ns2|svc-a|Worker"]; !ok {
		t.Fatalf("same agent in another namespace must be a separate row: %+v", rows)
	}
	if _, ok := got["ns1|svc-b|Worker"]; !ok {
		t.Fatalf("same agent in another service must be a separate row: %+v", rows)
	}
	filtered, ftotal, err := db.Agents(ctx, f, "Researcher", false, 20, 0)
	if err != nil || ftotal != 1 || len(filtered) != 1 || filtered[0].Name != "Researcher" {
		t.Fatalf("agent search = %+v total=%d err=%v", filtered, ftotal, err)
	}
}
