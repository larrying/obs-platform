package query

import (
	"strings"
	"testing"
)

func TestFieldRegistryRejectsUnknownAndAllowsAttributes(t *testing.T) {
	r := NewFieldRegistry("traces", true, "service", "status", "duration")
	if err := r.ValidateDSL(`service:api status:error duration:>100 @http.status_code:500 -"error: timeout"`); err != nil {
		t.Fatalf("valid filter rejected: %v", err)
	}
	if err := r.ValidateDSL(`servce:api`); err == nil || !strings.Contains(err.Error(), "servce") {
		t.Fatalf("unknown field should mention field, got %v", err)
	}
	noAttr := NewFieldRegistry("logs", false, "service")
	if err := noAttr.ValidateDSL(`@foo:1`); err == nil {
		t.Fatal("attribute should be rejected when not allowed")
	}
}

func TestFilterFieldNamesHandlesQuotesAndNegation(t *testing.T) {
	got := FilterFieldNames(`(service:api OR -status:error) "a:b" @db.system:postgres`)
	want := []string{"service", "status", "@db.system"}
	if len(got) != len(want) {
		t.Fatalf("names=%v want=%v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("names=%v want=%v", got, want)
		}
	}
}
