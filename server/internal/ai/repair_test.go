package ai

import (
	"encoding/json"
	"testing"
)

func TestRepairTruncatedJSON(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"truncated mid-string", `{"answer": "错误率升到 17%`, `{"answer": "错误率升到 17%"}`},
		{"truncated mid-key", `{"answer": "x", "refs": ["service:cs`, `{"answer": "x", "refs": ["service:cs"]}`},
		{"balanced untouched", `{"answer":"ok"}`, `{"answer":"ok"}`},
		{"fenced balanced", "```json\n{\"answer\":\"ok\"}\n```", "```json\n{\"answer\":\"ok\"}\n```"},
		{"trailing backslash", `{"answer": "abc\`, `{"answer": "abc"}`},
	}
	for _, c := range cases {
		got := RepairTruncatedJSON(c.in)
		if got != c.want {
			t.Errorf("%s:\n got %q\nwant %q", c.name, got, c.want)
			continue
		}
		if c.name != "fenced balanced" {
			if !json.Valid([]byte(got)) {
				t.Errorf("%s: repaired value is not valid JSON: %q", c.name, got)
			}
		}
	}
}

func TestRepairThenParse(t *testing.T) {
	// A model that hit max_tokens in the middle of the answer.
	truncated := `{"answer": "整体错误率 17%，主要来自 sales-copilot 的 gpt-4o-mini 超时`
	rep := RepairTruncatedJSON(truncated)
	var v struct{ Answer string }
	if err := json.Unmarshal([]byte(rep), &v); err != nil {
		t.Fatalf("repaired JSON still invalid: %v (%q)", err, rep)
	}
	if v.Answer == "" {
		t.Errorf("answer lost: %#v", v)
	}
}
