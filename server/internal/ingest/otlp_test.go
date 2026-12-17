package ingest

import (
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
)

const sample = `{
  "resourceSpans": [{
    "resource": {"attributes": [
      {"key":"service.name","value":{"stringValue":"cs-agent"}},
      {"key":"deployment.environment","value":{"stringValue":"prod"}},
      {"key":"agent.name","value":{"stringValue":"SupportAgent"}}
    ]},
    "scopeSpans": [{
      "spans": [
        {
          "traceId": "0af7651916cd43dd8448eb211c80319c",
          "spanId": "b7ad6b7169203331",
          "parentSpanId": "00f067aa0ba902b7",
          "name": "llm.chat",
          "startTimeUnixNano": "1793800000000000000",
          "endTimeUnixNano": "1793800001500000000",
          "status": {"code": 2, "message": "upstream timeout"},
          "attributes": [
            {"key":"gen_ai.system","value":{"stringValue":"openai"}},
            {"key":"gen_ai.request.model","value":{"stringValue":"gpt-4o"}},
            {"key":"gen_ai.usage.input_tokens","value":{"intValue":"1200"}},
            {"key":"gen_ai.usage.output_tokens","value":{"intValue":"300"}},
            {"key":"gen_ai.response.finish_reasons","value":{"stringValue":"stop"}},
            {"key":"session.id","value":{"stringValue":"sess-1"}},
            {"key":"input.value","value":{"stringValue":"我要退款"}}
          ]
        }
      ]
    }]
  }]
}`

func TestParseOTLP(t *testing.T) {
	spans, err := ParseOTLPJSON([]byte(sample), "acme", "prod", time.Now())
	if err != nil {
		t.Fatalf("parse: %v", err)
	}
	if len(spans) != 1 {
		t.Fatalf("want 1 span, got %d", len(spans))
	}
	s := spans[0]
	if s.Service != "cs-agent" || s.Agent != "SupportAgent" {
		t.Fatalf("resource attrs not mapped: %+v", s)
	}
	if s.Kind != model.KindLLM {
		t.Fatalf("kind = %s", s.Kind)
	}
	if s.Model != "gpt-4o" || s.InputTokens != 1200 || s.OutputTokens != 300 {
		t.Fatalf("gen_ai attrs not mapped: %+v", s)
	}
	if s.Status != model.StatusError || s.ErrorMsg != "upstream timeout" {
		t.Fatalf("status not mapped: %+v", s)
	}
	if s.SessionID != "sess-1" || s.InputPreview != "我要退款" {
		t.Fatalf("session/preview not mapped: %+v", s)
	}
	if s.DurationMs != 1500 {
		t.Fatalf("duration = %d", s.DurationMs)
	}
}

func TestInferKindTool(t *testing.T) {
	spans, err := ParseSpansJSON([]byte(`[{"trace_id":"t1","span_id":"s1","name":"tool.search","attributes":{"tool.name":"search"}}]`), "t", "prod", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if spans[0].Kind != model.KindTool {
		t.Fatalf("kind = %s", spans[0].Kind)
	}
}

func TestRedactor(t *testing.T) {
	r := NewRedactor()
	in := "联系我 13800138000 / user@corp.com, key sk-abcdefghijklmnop123456"
	out := r.Apply(in)
	for _, bad := range []string{"13800138000", "user@corp.com", "sk-abcdefghijklmnop123456"} {
		if contains(out, bad) {
			t.Fatalf("not redacted: %s -> %s", bad, out)
		}
	}
}

func contains(s, sub string) bool {
	return len(s) >= len(sub) && (func() bool {
		for i := 0; i+len(sub) <= len(s); i++ {
			if s[i:i+len(sub)] == sub {
				return true
			}
		}
		return false
	})()
}

func TestMessagesPreviewSystemRole(t *testing.T) {
	v := []any{map[string]any{"role": "system", "content": "你是助手"}, map[string]any{"role": "assistant", "content": "ok"}}
	if got := messagesPreview(v, []string{"user", "human", "system"}); got != "你是助手" {
		t.Fatalf("system role preview = %q", got)
	}
}
