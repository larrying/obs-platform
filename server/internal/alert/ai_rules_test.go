package alert

import (
	"context"
	"path/filepath"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

func newTestEngine(t *testing.T) (*Engine, store.Store) {
	t.Helper()
	db, err := sqlite.Open(filepath.Join(t.TempDir(), "alert.db"), 2, 4096, 5*time.Second)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return New(db, nil), db
}

// A fresh install must ship the AI-semantic rules next to the four threshold
// rules, and a second seed pass must not duplicate or overwrite them.
func TestSeedDefaultsIncludesAIRules(t *testing.T) {
	e, st := newTestEngine(t)
	ctx := context.Background()

	e.SeedDefaults(ctx)
	rules, err := st.AlertRules(ctx, "")
	if err != nil {
		t.Fatalf("rules: %v", err)
	}
	if len(rules) != 7 {
		t.Fatalf("seeded %d rules, want 7", len(rules))
	}
	byID := map[string]store.AlertRule{}
	for _, r := range rules {
		byID[r.ID] = r
	}
	for _, want := range []struct {
		id         string
		metric     string
		comparator string
		threshold  float64
	}{
		{"rule_low_score_rate", "low_score_rate", "<", 70},
		{"rule_pii_leak_rate", "pii_leak_rate", ">", 0},
		{"rule_truncation_rate", "truncation_rate", ">", 5},
	} {
		r, ok := byID[want.id]
		if !ok {
			t.Fatalf("rule %s not seeded (got %v)", want.id, byID)
		}
		if r.Metric != want.metric || r.Comparator != want.comparator || r.Threshold != want.threshold {
			t.Errorf("%s = %s %s %v, want %s %s %v", want.id,
				r.Metric, r.Comparator, r.Threshold, want.metric, want.comparator, want.threshold)
		}
		if r.WindowS != 1800 || !r.Enabled {
			t.Errorf("%s window/enabled = %d/%v, want 1800/true", want.id, r.WindowS, r.Enabled)
		}
	}

	e.SeedDefaults(ctx)
	if again, _ := st.AlertRules(ctx, ""); len(again) != 7 {
		t.Errorf("second seed pass produced %d rules, want 7", len(again))
	}
}

// Existing installations already hold the four threshold rules; the new AI
// rules must still appear (that is what makes the upgrade visible in the UI).
func TestSeedDefaultsAddsMissingRulesToExistingInstall(t *testing.T) {
	e, st := newTestEngine(t)
	ctx := context.Background()
	old := store.AlertRule{ID: "rule_error_rate", Tenant: "default", Name: "错误率过高",
		Metric: "error_rate", Comparator: ">", Threshold: 30, WindowS: 300, Enabled: true,
		Scope: map[string]string{}}
	if err := st.SaveAlertRule(ctx, &old); err != nil {
		t.Fatalf("save existing rule: %v", err)
	}

	e.SeedDefaults(ctx)
	rules, _ := st.AlertRules(ctx, "")
	if len(rules) != 7 {
		t.Fatalf("rules = %d, want 7", len(rules))
	}
	for _, r := range rules {
		// The operator's own threshold must survive the seed pass.
		if r.ID == "rule_error_rate" && r.Threshold != 30 {
			t.Errorf("existing rule was overwritten: threshold = %v, want 30", r.Threshold)
		}
	}
}

func TestMeasureAIQuality(t *testing.T) {
	e, st := newTestEngine(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	truncated := &model.Span{Tenant: "default", Env: "prod", TraceID: "t1", SpanID: "l1",
		Service: "llm-bot", Kind: model.KindLLM, StartMs: now - 3000, EndMs: now - 2000,
		DurationMs: 1000, Status: model.StatusOK, FinishReason: "length", Model: "gpt-4o"}
	clean := *truncated
	clean.SpanID, clean.FinishReason = "l2", "stop"
	clean.Attrs = map[string]any{"obs.pii_redacted": "email"}
	if err := st.InsertSpans(ctx, []*model.Span{truncated, &clean}); err != nil {
		t.Fatalf("insert spans: %v", err)
	}
	if err := st.SaveEvalScores(ctx, []store.EvalScore{
		{RunID: "r1", TraceID: "t1", Evaluator: "faithfulness", Score: 0.9, Threshold: 0.7, TsMs: now - 2000},
		{RunID: "r1", TraceID: "t2", Evaluator: "faithfulness", Score: 0.1, Threshold: 0.7, TsMs: now - 2000},
		{RunID: "r1", TraceID: "t3", Evaluator: "faithfulness", Score: 0.1, Threshold: 0.7, TsMs: now - 2000},
		{RunID: "r1", TraceID: "t4", Evaluator: "faithfulness", Score: 0.1, Threshold: 0.7, TsMs: now - 2000},
	}); err != nil {
		t.Fatalf("scores: %v", err)
	}

	cases := []struct {
		metric string
		want   float64
		has    bool
	}{
		{"low_score_rate", 25, true},  // 1 of 4 passed
		{"pii_leak_rate", 1, true},    // one span marked by the redactor
		{"truncation_rate", 50, true}, // 1 of 2 llm calls hit max_tokens
	}
	for _, c := range cases {
		r := &store.AlertRule{Tenant: "default", Metric: c.metric, Comparator: ">", Threshold: 0, WindowS: 1800}
		val, _, has, err := e.measure(ctx, r, now)
		if err != nil {
			t.Fatalf("%s: %v", c.metric, err)
		}
		if val != c.want || has != c.has {
			t.Errorf("%s = %v (hasData=%v), want %v (hasData=%v)", c.metric, val, has, c.want, c.has)
		}
	}

	// An empty window must report "no data" for the pass-rate metric: 0% pass
	// rate would fire every rule on an installation that has not evaluated yet.
	empty := &store.AlertRule{Tenant: "default", Metric: "low_score_rate", Comparator: "<", Threshold: 70, WindowS: 1800}
	if _, _, has, err := e.measure(ctx, empty, now+86_400_000); err != nil || has {
		t.Errorf("empty window: hasData=%v err=%v, want false/nil", has, err)
	}
}
