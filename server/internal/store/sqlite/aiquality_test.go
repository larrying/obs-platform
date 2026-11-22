package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// The three AI-semantic alert signals must come out of the same window, and
// a row outside the window must not leak into it (an alert that fires on last
// week's data is worse than no alert).
func TestAIQualityStats(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	truncated := span("t1", "l1", "", model.KindLLM, now-3000, 1000, 0.01)
	truncated.FinishReason = "length"
	clean := span("t1", "l2", "", model.KindLLM, now-2000, 1000, 0.01)
	clean.FinishReason = "stop"
	leaky := span("t1", "l3", "", model.KindLLM, now-1000, 1000, 0.01)
	leaky.FinishReason = "stop"
	leaky.Attrs = map[string]any{"obs.pii_redacted": "email,cn_phone"}
	outside := span("t1", "l4", "", model.KindLLM, now-3600_000, 1000, 0.01)
	outside.FinishReason = "length"
	// A tool span with the attribute is still a PII fact: the redactor marked
	// the content, not a specific span kind.
	tool := span("t1", "x1", "", model.KindTool, now-1500, 100, 0)
	tool.Attrs = map[string]any{"obs.pii_redacted": "email"}
	if err := db.InsertSpans(ctx, []*model.Span{truncated, clean, leaky, outside, tool}); err != nil {
		t.Fatalf("insert: %v", err)
	}

	if err := db.SaveEvalScores(ctx, []store.EvalScore{
		{RunID: "r1", TraceID: "t1", Evaluator: "faithfulness", Score: 0.9, Threshold: 0.7, TsMs: now - 1000, Source: "rule"},
		{RunID: "r1", TraceID: "t2", Evaluator: "faithfulness", Score: 0.2, Threshold: 0.7, TsMs: now - 2000, Source: "rule"},
		{RunID: "r1", TraceID: "t3", Evaluator: "faithfulness", Score: 0.1, Threshold: 0.7, TsMs: now - 3600_000, Source: "rule"},
	}); err != nil {
		t.Fatalf("scores: %v", err)
	}

	got, err := db.AIQualityStats(ctx, store.Filter{FromMs: now - 60_000, ToMs: now})
	if err != nil {
		t.Fatalf("AIQualityStats: %v", err)
	}
	if got.EvalTotal != 2 || got.EvalPassed != 1 {
		t.Errorf("eval total/passed = %d/%d, want 2/1", got.EvalTotal, got.EvalPassed)
	}
	if got.LLMCalls != 3 || got.Truncated != 1 {
		t.Errorf("llm calls/truncated = %d/%d, want 3/1", got.LLMCalls, got.Truncated)
	}
	if got.PIISpans != 2 {
		t.Errorf("pii spans = %d, want 2", got.PIISpans)
	}
}

func TestAITokenSpendByCaller(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	for _, s := range []store.AITokenSpend{
		{Caller: store.CallerCopilotChat, Model: "gpt-4o-mini", TokensIn: 100, TokensOut: 20, TsMs: now - 2000},
		{Caller: store.CallerCopilotChat, Model: "gpt-4o-mini", TokensIn: 50, TokensOut: 10, TsMs: now - 1000},
		{Caller: store.CallerEvalJudge, Model: "gpt-4o", TokensIn: 300, TokensOut: 30, TsMs: now - 500},
		{Caller: store.CallerCopilotChat, Model: "gpt-4o-mini", TokensIn: 999, TokensOut: 999, TsMs: now - 7200_000},
	} {
		if err := db.RecordAITokenSpend(ctx, s); err != nil {
			t.Fatalf("record: %v", err)
		}
	}

	rows, err := db.AITokenSpendByCaller(ctx, now-60_000, now)
	if err != nil {
		t.Fatalf("by caller: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("rows = %d (%+v), want 2", len(rows), rows)
	}
	chat, judge := rows[0], rows[1]
	if chat.Caller != store.CallerCopilotChat || chat.Calls != 2 || chat.TokensIn != 150 || chat.TokensOut != 30 {
		t.Errorf("copilot row = %+v", chat)
	}
	if judge.Caller != store.CallerEvalJudge || judge.Calls != 1 || judge.TokensIn != 300 || judge.TokensOut != 30 {
		t.Errorf("judge row = %+v", judge)
	}
}
