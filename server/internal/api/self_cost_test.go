package api

import (
	"testing"

	"github.com/obsplatform/obs/server/internal/cost"
	"github.com/obsplatform/obs/server/internal/store"
)

// self-cost must price each (caller, model) bucket with the platform price
// table and fold the buckets per caller, keeping the totals consistent.
func TestBuildSelfCost(t *testing.T) {
	prices := cost.New(map[string][2]float64{
		"gpt-4o-mini": {0.15, 0.6},
		"default":     {1, 2},
	})
	rows := []store.AITokenSpendRow{
		{Caller: store.CallerCopilotChat, Model: "gpt-4o-mini", Calls: 2, TokensIn: 1000, TokensOut: 500},
		{Caller: store.CallerCopilotChat, Model: "other-model", Calls: 1, TokensIn: 100, TokensOut: 100},
		{Caller: store.CallerEvalJudge, Model: "gpt-4o-mini", Calls: 3, TokensIn: 4000, TokensOut: 400},
	}

	got := buildSelfCost(rows, prices, 1000, 2000)
	if got.FromMs != 1000 || got.ToMs != 2000 {
		t.Errorf("window = %d..%d", got.FromMs, got.ToMs)
	}
	if got.TokensIn != 5100 || got.TokensOut != 1000 {
		t.Errorf("totals = %d/%d, want 5100/1000", got.TokensIn, got.TokensOut)
	}
	// copilot: (1000*0.15 + 500*0.6)/1e6 + (100*1 + 100*2)/1e6 = 0.00075
	// judge:   (4000*0.15 + 400*0.6)/1e6                     = 0.00084
	if want := 0.00159; got.CostUSD != want {
		t.Errorf("cost = %v, want %v", got.CostUSD, want)
	}
	if len(got.ByCaller) != 2 {
		t.Fatalf("by_caller = %+v, want 2 callers", got.ByCaller)
	}
	chat, judge := got.ByCaller[0], got.ByCaller[1]
	if chat.Caller != store.CallerCopilotChat || chat.Calls != 3 || chat.TokensIn != 1100 ||
		chat.TokensOut != 600 || chat.CostUSD != 0.00075 {
		t.Errorf("copilot bucket = %+v", chat)
	}
	if judge.Caller != store.CallerEvalJudge || judge.Calls != 3 || judge.TokensIn != 4000 ||
		judge.TokensOut != 400 || judge.CostUSD != 0.00084 {
		t.Errorf("judge bucket = %+v", judge)
	}
}

// No stored rows (or a backend without the ledger, e.g. ClickHouse) must still
// answer with zeros and an empty list, not null.
func TestBuildSelfCostEmpty(t *testing.T) {
	got := buildSelfCost(nil, nil, 0, 0)
	if got.ByCaller == nil {
		t.Errorf("by_caller must be an empty array, not null")
	}
	if got.TokensIn != 0 || got.TokensOut != 0 || got.CostUSD != 0 {
		t.Errorf("empty report = %+v", got)
	}
	if len(got.ByCaller) != 0 {
		t.Errorf("by_caller = %+v, want empty", got.ByCaller)
	}
}
