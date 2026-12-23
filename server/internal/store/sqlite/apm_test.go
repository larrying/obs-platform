package sqlite

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func TestAPMFunnelStoreLifecycleAndVersionConflict(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	f := &store.Funnel{
		FunnelID: "fn_test", FunnelName: "Checkout", Description: "buy flow",
		Tags: []string{"pay"}, Steps: []store.FunnelStep{{StepOrder: 1, ServiceName: "shop", SpanName: "checkout"}},
		Version: 1, CreatedAt: 100, UpdatedAt: 100, CreatedBy: "alice", UpdatedBy: "alice",
	}
	if err := db.CreateFunnel(ctx, f); err != nil {
		t.Fatal(err)
	}
	got, err := db.GetFunnel(ctx, "", "fn_test")
	if err != nil || got.FunnelName != "Checkout" || len(got.Steps) != 1 {
		t.Fatalf("get = %+v err=%v", got, err)
	}
	list, total, err := db.ListFunnels(ctx, "", "check", "name", "asc", 10, 0)
	if err != nil || total != 1 || len(list) != 1 {
		t.Fatalf("list total=%d len=%d err=%v", total, len(list), err)
	}
	// stale expected version must not overwrite
	got.FunnelName = "stale"
	if _, err := db.UpdateFunnel(ctx, got, 99); err == nil {
		t.Fatal("expected version conflict")
	} else {
		var conflict *store.FunnelVersionConflict
		if !errors.As(err, &conflict) || conflict.CurrentVersion != 1 {
			t.Fatalf("err=%v", err)
		}
	}
	got.FunnelName = "Checkout v2"
	got.UpdatedAt = 200
	upd, err := db.UpdateFunnel(ctx, got, 1)
	if err != nil || upd.Version != 2 || upd.FunnelName != "Checkout v2" {
		t.Fatalf("update=%+v err=%v", upd, err)
	}
	if err := db.DeleteFunnel(ctx, "", "fn_test"); err != nil {
		t.Fatal(err)
	}
	if _, err := db.GetFunnel(ctx, "", "fn_test"); !errors.Is(err, store.ErrFunnelNotFound) {
		t.Fatalf("deleted get err=%v", err)
	}
}

func TestAPMExceptionStoreGroupingNeighborsAndDependencyEdges(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := (time.Now().UnixMilli()/60000)*60000 + 1000
	mk := func(trace, span, parent, svc, name string, start, dur int64, status model.Status, errType, errMsg string) *model.Span {
		return &model.Span{
			Tenant: "default", Env: "prod", Namespace: "ns1", TraceID: trace, SpanID: span, ParentID: parent,
			Service: svc, Name: name, Kind: model.KindOther, StartMs: start, EndMs: start + dur, DurationMs: dur,
			Status: status, ErrorType: errType, ErrorMsg: errMsg,
		}
	}
	spans := []*model.Span{
		mk("t1", "s1", "", "api", "GET /x", now, 100, model.StatusError, "Boom", "bad  thing"),
		mk("t1", "s2", "s1", "db", "SELECT", now+10, 20, model.StatusError, "Boom", "bad thing"),
		mk("t2", "s3", "", "api", "GET /x", now+1000, 60, model.StatusError, "Boom", "bad thing"),
		mk("t3", "s4", "", "api", "GET /y", now+2000, 50, model.StatusOK, "", ""),
		mk("t3", "s5", "s4", "inventory", "GET /stock", now+2010, 20, model.StatusOK, "", ""),
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatal(err)
	}
	// InsertSpans must materialize the APM rollup tables, not just raw spans.
	var depN, excN int
	if err := db.r.QueryRowContext(ctx, `SELECT COUNT(*) FROM service_dependency_1m`).Scan(&depN); err != nil || depN == 0 {
		t.Fatalf("service_dependency_1m not populated: n=%d err=%v", depN, err)
	}
	if err := db.r.QueryRowContext(ctx, `SELECT COUNT(*) FROM exception_groups_1m`).Scan(&excN); err != nil || excN == 0 {
		t.Fatalf("exception_groups_1m not populated: n=%d err=%v", excN, err)
	}
	f := store.Filter{FromMs: now - 1000, ToMs: now + 5000}
	groups, total, err := db.ListExceptionGroups(ctx, "default", f, "", "", "", "count", "desc", 10, 0)
	if err != nil || total != 2 || len(groups) != 2 {
		t.Fatalf("groups total=%d len=%d err=%v", total, len(groups), err)
	}
	var boom *store.ExceptionGroup
	for i := range groups {
		if groups[i].ExceptionType == "Boom" && groups[i].Service == "api" {
			boom = &groups[i]
		}
	}
	if boom == nil || boom.Count != 2 || boom.Service != "api" {
		t.Fatalf("boom group=%+v", boom)
	}
	// Rollup list supports sort order + tag filtering against the same groups.
	asc, _, err := db.ListExceptionGroups(ctx, "default", f, "", "", "", "last_seen", "asc", 10, 0)
	if err != nil || len(asc) != 2 || asc[0].ExceptionType != "Boom" {
		t.Fatalf("sorted rollup list=%+v err=%v", asc, err)
	}
	tagged, totalTagged, err := db.ListExceptionGroups(ctx, "default", store.Filter{FromMs: f.FromMs, ToMs: f.ToMs, Tags: []string{"api"}}, "", "", "", "count", "desc", 10, 0)
	if err != nil || totalTagged != 1 || len(tagged) != 1 {
		t.Fatalf("tag filtered groups total=%d items=%+v err=%v", totalTagged, tagged, err)
	}
	cnt, err := db.CountExceptionGroups(ctx, "default", f, "api", "", "")
	if err != nil || cnt != 1 {
		t.Fatalf("filtered count=%d err=%v", cnt, err)
	}
	ev, err := db.GetGroupExceptionEvent(ctx, "default", boom.GroupID)
	if err != nil || ev.ErrorID != "t2:s3" || ev.Service != "api" {
		t.Fatalf("group event=%+v err=%v", ev, err)
	}
	one, err := db.GetExceptionEvent(ctx, "default", "t1", "s2")
	if err != nil || one.ExceptionMessage != "bad thing" {
		t.Fatalf("event=%+v err=%v", one, err)
	}
	// neighbors for the api/GET /x group: t1:s1 < t2:s3 only one pair
	nb, err := db.NeighborExceptionEvents(ctx, "default", boom.GroupID, f, now, "t1:s1")
	if err != nil || nb.NextErrorID != "t2:s3" {
		t.Fatalf("neighbors=%+v err=%v", nb, err)
	}
	edges, err := db.ServiceDependencies(ctx, f, 300)
	if err != nil || len(edges) == 0 {
		t.Fatalf("edges=%+v err=%v", edges, err)
	}
	found := false
	for _, e := range edges {
		if e.Parent == "api" && e.Child == "db" {
			found = true
		}
	}
	if !found {
		t.Fatalf("missing api->db edge: %+v", edges)
	}
}

func TestAPMServiceDependenciesReadsRollup(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	if _, err := db.w.ExecContext(ctx, `INSERT INTO service_dependency_1m
		(bucket_ms,tenant,env,namespace,parent_service,child_service,kind,calls,errors,sum_duration_ms,p99_ms,updated_ms)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, now/60000*60000, "default", "prod", "", "rollup-api", "rollup-db", "call", 7, 2, 700, 99.5, now); err != nil {
		t.Fatal(err)
	}
	edges, err := db.ServiceDependencies(ctx, store.Filter{FromMs: now - 3600_000, ToMs: now + 60_000}, 300)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range edges {
		if e.Parent == "rollup-api" && e.Child == "rollup-db" {
			if e.Calls != 7 || e.Errors != 2 || e.P99Ms != 99.5 || e.ErrorRate < 28 || e.ErrorRate > 29 {
				t.Fatalf("rollup edge = %+v", e)
			}
			return
		}
	}
	t.Fatalf("rollup edge missing: %+v", edges)
}
