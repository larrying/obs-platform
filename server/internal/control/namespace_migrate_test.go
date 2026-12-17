package control

import (
	"context"
	"path/filepath"
	"testing"
)

func TestMigrateNamespaceReferences(t *testing.T) {
	s, err := Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ctx := context.Background()
	if _, err := s.EnsureNamespace(ctx, "默认系统", "auto"); err != nil {
		t.Fatal(err)
	}
	if _, err := s.EnsureNamespace(ctx, "默认命名空间", "auto"); err != nil {
		t.Fatal(err)
	}
	if err := s.UpsertServiceNamespace(ctx, "legacy-svc", "默认系统", "imported"); err != nil {
		t.Fatal(err)
	}
	if err := s.MigrateNamespaceReferences(ctx, "默认系统", "默认命名空间"); err != nil {
		t.Fatal(err)
	}
	list, err := s.ListNamespaces(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, ns := range list {
		if ns.Name == "默认系统" {
			t.Fatalf("legacy namespace still present: %+v", list)
		}
	}
	m, err := s.ServiceNamespaceMap(ctx)
	if err != nil {
		t.Fatal(err)
	}
	if m["legacy-svc"] != "默认命名空间" {
		t.Fatalf("service map = %+v", m)
	}
}
