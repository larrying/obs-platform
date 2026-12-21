package dashboard

import (
	"strings"
	"testing"
)

func TestInterpolatePromQLVariablesAndBuiltins(t *testing.T) {
	ctx := InterpolationContext{
		FromMs: 1700000000000,
		ToMs:   1700003600000,
		StepMs: 60000,
		Vars: map[string]VarValue{
			"service": {Values: []string{"api", `a"b`}, Multi: true},
			"job":     {Values: []string{"node-a", "node-b"}, Multi: true},
			"env":     {Values: []string{"prod"}},
		},
	}
	in := `sum by (service) (rate(http_requests_total{service=~"$service",job=~"${job:regex}",env="$env"}[$__interval]))`
	got, err := InterpolatePromQL(in, ctx)
	if err != nil {
		t.Fatal(err)
	}
	wantParts := []string{
		`service=~"api|a\"b"`,
		`job=~"node-a|node-b"`,
		`env="prod"`,
		`[60s]`,
	}
	for _, want := range wantParts {
		if !strings.Contains(got, want) {
			t.Fatalf("interpolated = %q, want contains %q", got, want)
		}
	}
}

func TestInterpolatePromQLRejectsMissingVariable(t *testing.T) {
	_, err := InterpolatePromQL(`up{job="$missing"}`, InterpolationContext{})
	if err == nil || !strings.Contains(err.Error(), `变量 "missing" 未提供值`) {
		t.Fatalf("err = %v", err)
	}
}

func TestInterpolatePromQLBracketsAndNumberContext(t *testing.T) {
	ctx := InterpolationContext{Vars: map[string]VarValue{
		"threshold": {Values: []string{"500"}},
		"cluster":   {Values: []string{"prod"}},
	}}
	got, err := InterpolatePromQL(`value > [[threshold]] and cluster="[[cluster]]"`, ctx)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(got, `value > 500`) || !strings.Contains(got, `cluster="prod"`) {
		t.Fatalf("got = %q", got)
	}
}
