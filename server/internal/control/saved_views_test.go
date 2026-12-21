package control

import (
	"context"
	"errors"
	"path/filepath"
	"testing"
)

func TestSavedViewCRUDScopesStarAndVersionConflict(t *testing.T) {
	ctx := context.Background()
	store, err := Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })

	created, err := store.CreateSavedView(ctx, SavedView{
		Name: "Mine", Source: "prometheus", Visibility: "private",
		QueryPayload: map[string]any{"queries": []any{map[string]any{"refId": "A"}}},
		TimeSettings: map[string]any{"win": "6h"}, Tags: []string{"kafka", "kafka"},
	}, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if created.Version != 1 || created.CreatedBy != "alice" || len(created.Tags) != 1 {
		t.Fatalf("created = %+v", created)
	}
	updated, err := store.UpdateSavedView(ctx, SavedView{
		ID: created.ID, Name: "Shared", Source: "prometheus", Visibility: "shared",
		QueryPayload: created.QueryPayload, TimeSettings: created.TimeSettings,
	}, 1, "alice")
	if err != nil {
		t.Fatal(err)
	}
	if updated.Version != 2 || updated.Visibility != "shared" {
		t.Fatalf("updated = %+v", updated)
	}
	_, err = store.UpdateSavedView(ctx, updated, 1, "alice")
	var conflict *SavedViewVersionConflict
	if !errors.As(err, &conflict) || conflict.CurrentVersion != 2 {
		t.Fatalf("err=%v want conflict version=2", err)
	}
	if err := store.SetSavedViewStar(ctx, created.ID, "bob", true); err != nil {
		t.Fatal(err)
	}
	shared, total, err := store.ListSavedViews(ctx, SavedViewListFilter{UserID: "bob", Scope: "shared"})
	if err != nil {
		t.Fatal(err)
	}
	if total != 1 || len(shared) != 1 || !shared[0].Starred {
		t.Fatalf("shared=%+v total=%d", shared, total)
	}
	mine, total, err := store.ListSavedViews(ctx, SavedViewListFilter{UserID: "alice", Scope: "mine"})
	if err != nil {
		t.Fatal(err)
	}
	if total != 1 || len(mine) != 1 || mine[0].ID != created.ID {
		t.Fatalf("mine=%+v total=%d", mine, total)
	}
	if err := store.DeleteSavedView(ctx, created.ID); err != nil {
		t.Fatal(err)
	}
	if _, err := store.GetSavedView(ctx, created.ID, "alice"); !errors.Is(err, ErrSavedViewNotFound) {
		t.Fatalf("get deleted err=%v", err)
	}
}
