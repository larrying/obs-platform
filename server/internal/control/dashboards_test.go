package control

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"testing"
)

func openDashboardTestStore(t *testing.T) *Store {
	t.Helper()
	s, err := Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	return s
}

func TestDashboardCRUDAndVersionConflict(t *testing.T) {
	ctx := context.Background()
	s := openDashboardTestStore(t)
	doc := map[string]any{
		"title": "Kafka", "uid": "kafka-overview", "schemaVersion": float64(42),
		"panels": []any{map[string]any{"id": float64(1), "type": "timeseries"}},
	}
	rec, err := s.CreateDashboard(ctx, doc, "Kafka", "desc", []string{"kafka"}, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if rec.Version != 1 || rec.UID != "kafka-overview" {
		t.Fatalf("created = %+v", rec)
	}

	got, err := s.GetDashboard(ctx, rec.UID)
	if err != nil {
		t.Fatal(err)
	}
	if got.Title != "Kafka" || got.Version != 1 || len(got.Tags) != 1 {
		t.Fatalf("got = %+v", got)
	}

	list, total, err := s.ListDashboards(ctx, "kaf", "kafka", 20, 0)
	if err != nil {
		t.Fatal(err)
	}
	if total != 1 || len(list) != 1 || list[0].PanelCount != 1 {
		t.Fatalf("list=%+v total=%d", list, total)
	}

	_, err = s.UpdateDashboard(ctx, rec.UID, 99, got.Doc, "Kafka 2", "", []string{"kafka"}, "bob")
	var conflict *DashboardVersionConflict
	if !errors.As(err, &conflict) || conflict.CurrentVersion != 1 {
		t.Fatalf("err = %v, want version conflict current=1", err)
	}
	updated, err := s.UpdateDashboard(ctx, rec.UID, 1, got.Doc, "Kafka 2", "updated", []string{"kafka"}, "bob")
	if err != nil {
		t.Fatal(err)
	}
	if updated.Version != 2 || updated.Title != "Kafka 2" {
		t.Fatalf("updated = %+v", updated)
	}
	if err := s.DeleteDashboard(ctx, rec.UID); err != nil {
		t.Fatal(err)
	}
	if _, err := s.GetDashboard(ctx, rec.UID); !errors.Is(err, ErrDashboardNotFound) {
		t.Fatalf("get after delete err = %v", err)
	}
}

func TestDashboardComponentLinksRelatedAndDefault(t *testing.T) {
	ctx := context.Background()
	s := openDashboardTestStore(t)
	rec, err := s.CreateDashboard(ctx, map[string]any{"title": "Kafka Overview", "uid": "kafka-overview"}, "", "", nil, "alice")
	if err != nil {
		t.Fatal(err)
	}
	links := []DashboardComponentLink{
		{Kind: "middleware", Component: "kafka", Relation: "auto", Role: "primary"},
		{Kind: "host", Component: "linux", Relation: "manual", Role: "related"},
	}
	if err := s.ReplaceDashboardLinks(ctx, rec.UID, links, "alice"); err != nil {
		t.Fatal(err)
	}
	gotLinks, err := s.ListDashboardLinks(ctx, rec.UID)
	if err != nil {
		t.Fatal(err)
	}
	if len(gotLinks) != 2 || gotLinks[0].Kind != "host" {
		t.Fatalf("links = %+v", gotLinks)
	}
	if err := s.SetDefaultDashboard(ctx, "middleware", "kafka", rec.UID, "alice"); err != nil {
		t.Fatal(err)
	}
	related, err := s.ListRelatedDashboards(ctx, "middleware", "kafka")
	if err != nil {
		t.Fatal(err)
	}
	if len(related) != 1 || related[0].UID != rec.UID || !related[0].IsDefault {
		t.Fatalf("related = %+v", related)
	}
	if related[0].Components[0].Kind != "middleware" || related[0].Components[0].Component != "kafka" {
		t.Fatalf("components = %+v", related[0].Components)
	}

	// Removing the link also clears the default; the dashboard itself remains.
	if err := s.ReplaceDashboardLinks(ctx, rec.UID, []DashboardComponentLink{
		{Kind: "host", Component: "linux"},
	}, "alice"); err != nil {
		t.Fatal(err)
	}
	related, err = s.ListRelatedDashboards(ctx, "middleware", "kafka")
	if err != nil {
		t.Fatal(err)
	}
	if len(related) != 0 {
		t.Fatalf("related after unlink = %+v", related)
	}
	if _, err := s.GetDashboard(ctx, rec.UID); err != nil {
		t.Fatalf("dashboard disappeared after unlink: %v", err)
	}
}

func TestDashboardVersionHistoryStarCloneAndRestore(t *testing.T) {
	ctx := context.Background()
	s := openDashboardTestStore(t)
	rec, err := s.CreateDashboard(ctx,
		map[string]any{"title": "Original", "uid": "history-demo", "schemaVersion": float64(42), "panels": []any{}},
		"Original", "", []string{"one"}, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.UpdateDashboardWithMessage(ctx, rec.UID, 1,
		map[string]any{"title": "Updated", "uid": rec.UID, "schemaVersion": float64(42), "panels": []any{}},
		"Updated", "changed", []string{"two"}, "bob", "second"); err != nil {
		t.Fatal(err)
	}
	items, total, err := s.ListDashboardVersions(ctx, rec.UID, 50, 0)
	if err != nil {
		t.Fatal(err)
	}
	if total != 2 || len(items) != 2 || items[0].Version != 2 || items[1].Version != 1 {
		t.Fatalf("versions total=%d items=%+v", total, items)
	}
	old, err := s.GetDashboardVersion(ctx, rec.UID, 1)
	if err != nil || old.Title != "Original" {
		t.Fatalf("version1 = %+v err=%v", old, err)
	}
	restored, err := s.RestoreDashboardVersion(ctx, rec.UID, 1, 2, "carol")
	if err != nil {
		t.Fatal(err)
	}
	if restored.Version != 3 || restored.Title != "Original" || restored.UpdatedBy != "carol" {
		t.Fatalf("restored = %+v", restored)
	}
	if _, total, _ = s.ListDashboardVersions(ctx, rec.UID, 50, 0); total != 3 {
		t.Fatalf("history was deleted by restore: total=%d", total)
	}
	if err := s.SetDashboardStar(ctx, rec.UID, "alice", true); err != nil {
		t.Fatal(err)
	}
	if starred, err := s.IsDashboardStarred(ctx, rec.UID, "alice"); err != nil || !starred {
		t.Fatalf("starred=%v err=%v", starred, err)
	}
	clone, err := s.CloneDashboard(ctx, rec.UID, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if clone.UID == rec.UID || clone.Version != 1 || clone.Title != "Original（副本）" {
		t.Fatalf("clone = %+v", clone)
	}
}

func TestInitSchemaDoesNotCreateLegacyDashboardsTable(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = s.Close() })
	var legacy, docs int
	if err := s.db.QueryRowContext(context.Background(),
		`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='dashboards'`).Scan(&legacy); err != nil {
		t.Fatal(err)
	}
	if legacy != 0 {
		t.Fatalf("legacy dashboards table still exists (count=%d)", legacy)
	}
	if err := s.db.QueryRowContext(context.Background(),
		`SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='dashboard_docs'`).Scan(&docs); err != nil {
		t.Fatal(err)
	}
	if docs != 1 {
		t.Fatalf("dashboard_docs table missing (count=%d)", docs)
	}
}

func TestListDashboardsFilteredAndFacets(t *testing.T) {
	ctx := context.Background()
	s := openDashboardTestStore(t)
	seed := []struct {
		uid, title, by string
		tags           []string
		doc            map[string]any
	}{
		{"d1", "Alpha", "alice", []string{"kafka", "prod"}, map[string]any{
			"uid": "d1", "title": "Alpha", "panels": []any{map[string]any{"type": "stat"}},
		}},
		{"d2", "Beta", "bob", []string{"redis"}, map[string]any{
			"uid": "d2", "title": "Beta", "panels": []any{
				map[string]any{"type": "timeseries", "datasource": map[string]any{"type": "prometheus"}},
			},
		}},
		{"d3", "Gamma", "alice", []string{"kafka"}, map[string]any{
			"uid": "d3", "title": "Gamma", "panels": []any{map[string]any{"type": "table"}},
		}},
	}
	for _, item := range seed {
		if _, err := s.CreateDashboard(ctx, item.doc, item.title, "", item.tags, item.by); err != nil {
			t.Fatal(err)
		}
	}
	items, total, err := s.ListDashboardsFiltered(ctx, DashboardListFilter{Query: "a", Sort: "title", Order: "asc", Limit: 1, Offset: 0})
	if err != nil {
		t.Fatal(err)
	}
	if total != 3 || len(items) != 1 || items[0].Title != "Alpha" {
		t.Fatalf("filtered total=%d items=%+v", total, items)
	}
	items, total, err = s.ListDashboardsFiltered(ctx, DashboardListFilter{Tag: "kafka", CreatedBy: "alice", Sort: "updated", Order: "desc"})
	if err != nil || total != 2 || len(items) != 2 {
		t.Fatalf("tag/creator total=%d items=%+v err=%v", total, items, err)
	}
	items, total, err = s.ListDashboardsFiltered(ctx, DashboardListFilter{Datasource: "prometheus"})
	if err != nil || total != 1 || items[0].UID != "d2" {
		t.Fatalf("datasource total=%d items=%+v err=%v", total, items, err)
	}
	items, total, err = s.ListDashboardsFiltered(ctx, DashboardListFilter{PanelType: "table"})
	if err != nil || total != 1 || items[0].UID != "d3" {
		t.Fatalf("panelType total=%d items=%+v err=%v", total, items, err)
	}
	facets, err := s.ListDashboardFacets(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if len(facets.Tags) != 3 || len(facets.Datasources) != 1 || len(facets.PanelTypes) != 3 || len(facets.Creators) != 2 {
		t.Fatalf("facets = %+v", facets)
	}
}

func TestListDashboardFacetsCompleteBeyondFirstHundred(t *testing.T) {
	ctx := context.Background()
	s := openDashboardTestStore(t)
	// 120 dashboards: the unique late facet values only appear after item 100.
	for i := 0; i < 120; i++ {
		uid := fmt.Sprintf("bulk-%03d", i)
		by := "creator-bulk"
		tags := []string{fmt.Sprintf("bulk-tag-%03d", i)}
		doc := map[string]any{
			"uid": uid, "title": fmt.Sprintf("Bulk %03d", i),
			"panels": []any{map[string]any{"type": "stat"}},
		}
		if i == 119 {
			by = "creator-late"
			tags = []string{"late-tag"}
			doc["panels"] = []any{map[string]any{
				"type": "heatmap",
				"datasource": map[string]any{"type": "doris-late"},
			}}
		}
		if _, err := s.CreateDashboard(ctx, doc, fmt.Sprintf("Bulk %03d", i), "", tags, by); err != nil {
			t.Fatal(err)
		}
	}
	// List pagination itself is capped at 100, but facets must aggregate all rows.
	items, total, err := s.ListDashboardsFiltered(ctx, DashboardListFilter{Limit: 100, Offset: 0})
	if err != nil {
		t.Fatal(err)
	}
	if total != 120 || len(items) != 100 {
		t.Fatalf("pagination total=%d items=%d", total, len(items))
	}
	facets, err := s.ListDashboardFacets(ctx)
	if err != nil {
		t.Fatal(err)
	}
	check := func(name string, values []string, want string) {
		t.Helper()
		for _, value := range values {
			if value == want {
				return
			}
		}
		t.Fatalf("facets.%s missing %q: %v", name, want, values)
	}
	check("tags", facets.Tags, "late-tag")
	check("tags", facets.Tags, "bulk-tag-000")
	check("datasources", facets.Datasources, "doris-late")
	check("panel_types", facets.PanelTypes, "heatmap")
	check("creators", facets.Creators, "creator-late")
}
