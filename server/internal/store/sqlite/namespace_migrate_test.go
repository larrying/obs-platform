package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func TestMigrateNamespaceAliases(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	mk := func(id, ns string) *model.Span {
		sp := span("mig-"+id, id, "", model.KindOther, now-1000, 100, 0)
		sp.Namespace = ns
		return sp
	}
	if err := db.InsertSpans(ctx, []*model.Span{
		mk("s1", "默认系统"),
		mk("s2", "ns_old_legacy"),
		mk("s3", ""),
		mk("s4", "ns_keep"),
	}); err != nil {
		t.Fatal(err)
	}
	if err := db.MigrateNamespaceAliases(ctx, []string{"默认系统", "ns_old_legacy", ""}, "ns_new_default"); err != nil {
		t.Fatal(err)
	}
	rows, _, err := db.ListSpans(ctx, store.Filter{FromMs: now - 60_000, ToMs: now, Limit: 10})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 4 {
		t.Fatalf("rows=%d", len(rows))
	}
	for _, r := range rows {
		if r.SpanID == "s4" {
			if r.Namespace != "ns_keep" {
				t.Fatalf("kept namespace changed: %+v", r)
			}
		} else if r.Namespace != "ns_new_default" {
			t.Fatalf("span %s namespace = %q", r.SpanID, r.Namespace)
		}
	}
}
