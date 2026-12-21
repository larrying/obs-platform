package control

import (
	"context"
	"errors"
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
