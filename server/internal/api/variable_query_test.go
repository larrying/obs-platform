package api

import (
	"testing"

	dashpkg "github.com/obsplatform/obs/server/internal/dashboard"
)

func TestInterpolateVariableQueryUsesWhitelistedDependencies(t *testing.T) {
	got, err := interpolateVariableQuery(`label_values($metric, cluster)`, map[string]dashpkg.VarValue{
		"metric": {Values: []string{"kafka_brokers"}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if got != `label_values(kafka_brokers, cluster)` || varValsRe.FindStringSubmatch(got) == nil {
		t.Fatalf("interpolated = %q", got)
	}

	injected, err := interpolateVariableQuery(`label_values($metric, cluster)`, map[string]dashpkg.VarValue{
		"metric": {Values: []string{"x) or up("}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if varValsRe.FindStringSubmatch(injected) != nil {
		t.Fatalf("injection unexpectedly matched whitelist: %q", injected)
	}
}

func TestInterpolateVariableQueryRejectsMissingAndMultiValues(t *testing.T) {
	if _, err := interpolateVariableQuery(`label_names($metric)`, nil); err == nil {
		t.Fatal("missing variable should fail")
	}
	if _, err := interpolateVariableQuery(`label_names($metric)`, map[string]dashpkg.VarValue{
		"metric": {Values: []string{"a", "b"}},
	}); err == nil {
		t.Fatal("multi-valued identifier should fail")
	}
}
