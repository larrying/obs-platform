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
