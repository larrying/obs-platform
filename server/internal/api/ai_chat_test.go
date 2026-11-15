package api

import (
	"strings"
	"testing"
)

// These are the shapes real gateways return when the model does not produce a
// clean JSON object. Getting this wrong shows up as
// "回答格式不正确: unexpected end of JSON input", which tells an operator nothing.
func TestParseChatAnswerVariants(t *testing.T) {
	pack := &aiPack{refs: map[string]bool{"service:cs-agent": true}}

	ok := []struct{ name, content, want string }{
		{"canonical", `{"answer":"错误率 17%","refs":["service:cs-agent"]}`, "错误率 17%"},
		{"fenced", "```json\n{\"answer\":\"代码块里的回答\"}\n```", "代码块里的回答"},
		{"prose around json", `先看结论：{"answer":"夹在文字里的回答"} 以上。`, "夹在文字里的回答"},
		{"truncated", `{"answer": "被 max_tokens 截断的回答`, "被 max_tokens 截断的回答"},
	}
	for _, c := range ok {
		got, err := parseChatAnswer(c.content, pack)
		if err != nil {
			t.Errorf("%s: unexpected error %v", c.name, err)
			continue
		}
		if !strings.Contains(got.Answer, c.want) {
			t.Errorf("%s: answer = %q, want contains %q", c.name, got.Answer, c.want)
		}
	}
	// References that are not in the pack must be dropped (the UI renders chips).
	got, err := parseChatAnswer(`{"answer":"x","refs":["service:cs-agent","service:made-up"]}`, pack)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Refs) != 1 || got.Refs[0] != "service:cs-agent" {
		t.Errorf("refs = %v", got.Refs)
	}

	// Empty content is a distinct, actionable failure.
	if _, err := parseChatAnswer("   ", pack); err == nil {
		t.Fatal("empty content should fail")
	} else if !strings.Contains(chatErrorHint(err, "length", 900), "max_tokens") {
		t.Errorf("hint should mention max_tokens, got %q", chatErrorHint(err, "length", 900))
	}
}
