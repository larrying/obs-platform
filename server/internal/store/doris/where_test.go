package doris

import (
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/store"
)

func TestTraceKindUsesSpanSubquery(t *testing.T) {
	d := &DB{}
	w, args := d.whereTraces(store.Filter{Tenant: "t", Kind: "llm"})
	if !strings.Contains(w, "`trace_id` IN (SELECT `trace_id` FROM `spans`") {
		t.Fatalf("kind filter did not use spans subquery: %s", w)
	}
	found := false
	for _, a := range args {
		if a == "llm" {
			found = true
		}
	}
	if !found {
		t.Fatalf("kind arg missing: %#v", args)
	}
	if strings.Contains(w, "`kind` IN") {
		t.Fatalf("traces has no kind column, got: %s", w)
	}
}
