package metricquery

import "testing"

func TestGrafanaPromQueryPlan(t *testing.T) {
	q := PromQuery{
		RefID:      "A",
		Datasource: &DatasourceRef{Type: "prometheus", UID: "prometheus"},
		Expr:       `sum(rate(http_requests_total[5m]))`,
		EditorMode: "builder",
	}
	plan, err := Plan(q, PlanContext{
		FromMs:        1_700_000_000_000,
		ToMs:          1_700_000_000_000 + 24*3600_000,
		MaxDataPoints: 500,
	})
	if err != nil {
		t.Fatal(err)
	}
	if plan.Expr != q.Expr || plan.StepMs < 5*60_000 {
		t.Fatalf("unexpected plan: %#v", plan)
	}
	if _, err := Plan(PromQuery{RefID: "A", Expr: ""}, PlanContext{FromMs: 1, ToMs: 2}); err == nil {
		t.Fatal("empty expr must fail")
	}
}

func TestExpressionReferencesAndEvaluation(t *testing.T) {
	targets := []PromQuery{
		{RefID: "A", Expr: "up"},
		{RefID: "B", Expr: "up"},
		{RefID: "F1", Datasource: &DatasourceRef{Type: "__expr__"}, Type: "math", Expression: "$A / $B * 100"},
	}
	if _, err := ValidateExpressionTargets(targets); err != nil {
		t.Fatal(err)
	}
	series, err := EvaluateMath("$A / $B * 100", map[string][]Series{
		"A": {{Name: "a", Labels: map[string]string{"service": "api"}, Points: [][2]any{{int64(1000), 2.0}, {int64(2000), 4.0}}}},
		"B": {{Name: "b", Labels: map[string]string{"service": "api"}, Points: [][2]any{{int64(1000), 4.0}, {int64(2000), 8.0}}}},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(series) != 1 || len(series[0].Points) != 2 {
		t.Fatalf("unexpected formula result: %#v", series)
	}
	if got := series[0].Points[0][1].(float64); got != 50 {
		t.Fatalf("value = %v, want 50", got)
	}
}

func TestOrderExpressionTargetsResolvesDependencies(t *testing.T) {
	targets := []PromQuery{
		{RefID: "F2", Datasource: &DatasourceRef{Type: "__expr__"}, Type: "math", Expression: "$F1 + 2"},
		{RefID: "A", Expr: "up"},
		{RefID: "F1", Datasource: &DatasourceRef{Type: "__expr__"}, Type: "math", Expression: "$A * 2"},
	}
	ordered, err := OrderExpressionTargets(targets)
	if err != nil {
		t.Fatal(err)
	}
	if len(ordered) != 2 || ordered[0].RefID != "F1" || ordered[1].RefID != "F2" {
		t.Fatalf("ordered = %#v", ordered)
	}
}

func evalMathScalar(t *testing.T, expr string, inputs map[string][]Series) float64 {
	t.Helper()
	out, err := EvaluateMath(expr, inputs)
	if err != nil {
		t.Fatalf("EvaluateMath(%q): %v", expr, err)
	}
	if len(out) != 1 || len(out[0].Points) != 1 {
		t.Fatalf("EvaluateMath(%q) = %#v, want one point", expr, out)
	}
	return out[0].Points[0][1].(float64)
}

func TestExpressionMathFunctionsAndOperators(t *testing.T) {
	inputs := map[string][]Series{
		"A": {{Name: "a", Labels: map[string]string{"service": "api"}, Points: [][2]any{{int64(1000), 4.0}, {int64(2000), 9.0}}}},
		"a": {{Name: "a", Labels: map[string]string{"service": "api"}, Points: [][2]any{{int64(1000), 4.0}, {int64(2000), 9.0}}}},
		"B": {{Name: "b", Labels: map[string]string{"service": "api"}, Points: [][2]any{{int64(1000), 2.0}, {int64(2000), 3.0}}}},
	}
	if got := evalMathScalar(t, "abs(-3) + ceil(1.2) + floor(1.8) + round(1.6) + log(1)", nil); got != 8 {
		t.Fatalf("functions = %v, want 8", got)
	}
	cmpOut, err := EvaluateMath("$a > 1 && $A < 10", inputs)
	if err != nil || len(cmpOut) != 1 || len(cmpOut[0].Points) != 2 {
		t.Fatalf("lowercase ref + comparison/logical = %#v err=%v", cmpOut, err)
	}
	for _, pt := range cmpOut[0].Points {
		if pt[1].(float64) != 1 {
			t.Fatalf("comparison/logical point = %#v, want 1", pt)
		}
	}
	if got := evalMathScalar(t, "!0 && !(0 || 0)", nil); got != 1 {
		t.Fatalf("unary ! = %v, want 1", got)
	}
	if got := evalMathScalar(t, "-2 ** 2 + 7 % 3", nil); got != 5 {
		t.Fatalf("power/mod = %v, want 5", got)
	}
	if got := evalMathScalar(t, "is_nan(nan()) + is_null(null()) + is_inf(inf()) + is_inf(infn()) + is_number(1) + is_number(null())", nil); got != 5 {
		t.Fatalf("nan/null/inf helpers = %v, want 5", got)
	}
	if got := evalMathScalar(t, "is_inf(1 / 0) + is_nan(0 / 0)", nil); got != 2 {
		t.Fatalf("div-by-zero semantics = %v, want 2", got)
	}
	if got := evalMathScalar(t, "round(-1.6) == -2", nil); got != 1 {
		t.Fatalf("round negative = %v, want 1", got)
	}
	if got := evalMathScalar(t, "1 == 1 && 2 != 3 && 3 >= 3 && 4 > 3 && 2 <= 2 && 1 < 2", nil); got != 1 {
		t.Fatalf("comparison matrix = %v, want 1", got)
	}
}

func TestExpressionMathMatchesSeriesByLabels(t *testing.T) {
	out, err := EvaluateMath("$A + $B", map[string][]Series{
		"A": {
			{Name: "a1", Labels: map[string]string{"service": "api"}, Points: [][2]any{{int64(1000), 1.0}}},
			{Name: "a2", Labels: map[string]string{"service": "web"}, Points: [][2]any{{int64(1000), 2.0}}},
		},
		"B": {
			{Name: "b1", Labels: map[string]string{"service": "api"}, Points: [][2]any{{int64(1000), 10.0}}},
			{Name: "b2", Labels: map[string]string{"service": "web"}, Points: [][2]any{{int64(1000), 20.0}}},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(out) != 2 {
		t.Fatalf("matched series = %d, want 2: %#v", len(out), out)
	}
	values := map[string]float64{}
	for _, s := range out {
		values[s.Labels["service"]] = s.Points[0][1].(float64)
	}
	if values["api"] != 11 || values["web"] != 22 {
		t.Fatalf("matched values = %#v", values)
	}
}

func TestPlanRejectsUnsupportedCompatibilityFields(t *testing.T) {
	base := PromQuery{RefID: "A", Expr: "up", Range: true}
	cases := []struct {
		name string
		q    PromQuery
	}{
		{"rangeAndInstant", PromQuery{RefID: "A", Expr: "up", RangeAndInstant: true}},
		{"exemplar", PromQuery{RefID: "A", Expr: "up", Range: true, Exemplar: true}},
		{"hinting", PromQuery{RefID: "A", Expr: "up", Range: true, Hinting: true}},
		{"format", PromQuery{RefID: "A", Expr: "up", Range: true, Format: "table"}},
	}
	for _, tc := range cases {
		if _, err := Plan(tc.q, PlanContext{FromMs: 1_700_000_000_000, ToMs: 1_700_000_060_000}); err == nil {
			t.Fatalf("%s: want explicit error, got nil", tc.name)
		}
	}
	if _, err := Plan(PromQuery{RefID: "A", Expr: "up", Range: true, Format: "time_series"}, PlanContext{FromMs: 1_700_000_000_000, ToMs: 1_700_000_060_000}); err != nil {
		t.Fatalf("time_series format should work: %v", err)
	}
	_ = base
}
