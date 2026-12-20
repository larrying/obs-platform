package api

import (
	"testing"

	"github.com/obsplatform/obs/server/internal/store"
)

func TestUnsupportedProblemFilter(t *testing.T) {
	cases := []struct {
		name string
		f    store.Filter
		want string
	}{
		{"empty", store.Filter{}, ""},
		{"env", store.Filter{Env: "prod"}, "env"},
		{"namespace", store.Filter{Namespace: "ns-1"}, "namespace"},
		{"app", store.Filter{App: "app-a"}, "app"},
		{"agent", store.Filter{Agent: "bot"}, "agent"},
		{"team", store.Filter{Team: "t1"}, "team"},
		{"model", store.Filter{Model: "gpt-4o"}, "model"},
		{"kind", store.Filter{Kind: "llm"}, "kind"},
		{"tool", store.Filter{Tool: "search"}, "tool"},
		{"user", store.Filter{UserID: "u1"}, "user"},
		{"session", store.Filter{Session: "s1"}, "session"},
		{"duration", store.Filter{MinDurationMs: 100}, "duration"},
		{"cost", store.Filter{MinCost: 0.1}, "cost"},
		{"tokens", store.Filter{MinTokens: 10}, "tokens"},
		{"in", store.Filter{In: map[string][]string{"status": {"open"}}}, "in/exclude"},
		{"exclude", store.Filter{Exclude: map[string][]string{"status": {"open"}}}, "in/exclude"},
	}
	for _, tc := range cases {
		if got := unsupportedProblemFilter(tc.f); got != tc.want {
			t.Errorf("%s: got %q, want %q", tc.name, got, tc.want)
		}
	}
}
