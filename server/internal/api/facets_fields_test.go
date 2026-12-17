package api

import (
	"strings"
	"testing"
)

func TestTraceFacetFieldsFromQuery(t *testing.T) {
	all := len(traceFacetFields)
	if got, err := traceFacetFieldsFromQuery(""); err != nil || len(got) != all {
		t.Fatalf("empty = %v, %v; want all %d", got, err, all)
	}
	got, err := traceFacetFieldsFromQuery(" namespace , model,namespace ")
	if err != nil {
		t.Fatalf("valid: %v", err)
	}
	if len(got) != 2 || got[0] != "namespace" || got[1] != "model" {
		t.Fatalf("valid = %v, want [namespace model]", got)
	}
	_, err = traceFacetFieldsFromQuery("namespace,nope")
	if err == nil {
		t.Fatal("unknown field should error")
	}
	if !strings.Contains(err.Error(), "nope") || !strings.Contains(err.Error(), "namespace") {
		t.Fatalf("unknown field error = %q", err)
	}
}
