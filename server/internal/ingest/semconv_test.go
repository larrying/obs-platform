package ingest

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
)

// 用真实形态的 OTLP/JSON 校验方言兼容：这些键少一个，用户就会看到“发了但没数据”。
func parseOne(t *testing.T, spanAttrs map[string]any, statusCode int, events []model.Event) *model.Span {
	t.Helper()
	attrs := []map[string]any{}
	for k, v := range spanAttrs {
		attrs = append(attrs, map[string]any{"key": k, "value": anyValueJSON(v)})
	}
	body := map[string]any{"resourceSpans": []any{map[string]any{
		"resource":   map[string]any{"attributes": []any{map[string]any{"key": "service.name", "value": map[string]any{"stringValue": "svc"}}}},
		"scopeSpans": []any{map[string]any{"spans": []any{map[string]any{
			"traceId": "11111111111111111111111111111111", "spanId": "aaaaaaaaaaaaaaa1",
			"name": "span", "kind": 1, "startTimeUnixNano": "1000000000", "endTimeUnixNano": "2000000000",
			"attributes": attrs, "status": map[string]any{"code": statusCode},
		}}}},
	}}}
	sp := body["resourceSpans"].([]any)[0].(map[string]any)["scopeSpans"].([]any)[0].(map[string]any)["spans"].([]any)[0].(map[string]any)
	if len(events) > 0 {
		evs := make([]any, 0, len(events))
		for _, ev := range events {
			evAttrs := []any{}
			for k, v := range ev.Attributes {
				evAttrs = append(evAttrs, map[string]any{"key": k, "value": anyValueJSON(v)})
			}
			evs = append(evs, map[string]any{
				"name": ev.Name, "timeUnixNano": "2000000000", "attributes": evAttrs,
			})
		}
		sp["events"] = evs
	}
	b, _ := json.Marshal(body)
	spans, err := ParseOTLPJSON(b, "default", "prod", time.Now())
	if err != nil || len(spans) != 1 {
		t.Fatalf("parse: %v spans=%d", err, len(spans))
	}
	return spans[0]
}

func anyValueJSON(v any) map[string]any {
	switch t := v.(type) {
	case string:
		return map[string]any{"stringValue": t}
	case int:
		return map[string]any{"intValue": itoa(int64(t))}
	case float64:
		return map[string]any{"doubleValue": t}
	case []any:
		vals := make([]any, 0, len(t))
		for _, x := range t {
			vals = append(vals, anyValueJSON(x))
		}
		return map[string]any{"arrayValue": map[string]any{"values": vals}}
	}
	return map[string]any{"stringValue": ""}
}

func TestVercelAndOpenInferenceAliases(t *testing.T) {
	s := parseOne(t, map[string]any{
		"ai.model.id":                   "gpt-4o-mini", // Vercel v5
		"ai.usage.promptTokens":         120,           // Vercel v4
		"ai.usage.completionTokens":      30,
		"ai.response.finishReason":      "length",
		"gen_ai.response.finish_reasons": []any{"length"},
	}, 0, nil)
	if s.Model != "gpt-4o-mini" || s.InputTokens != 120 || s.OutputTokens != 30 {
		t.Fatalf("vercel alias: model=%q in=%d out=%d", s.Model, s.InputTokens, s.OutputTokens)
	}
	if s.FinishReason != "length" {
		t.Fatalf("finish reason = %q", s.FinishReason)
	}

	oi := parseOne(t, map[string]any{
		"openinference.span.kind":   "LLM",
		"llm.model_name":            "claude-3-5-sonnet",
		"llm.token_count.prompt":    88,
		"llm.token_count.completion": 12,
	}, 0, nil)
	if oi.Kind != model.KindLLM || oi.Model != "claude-3-5-sonnet" || oi.InputTokens != 88 {
		t.Fatalf("openinference: kind=%v model=%q in=%d", oi.Kind, oi.Model, oi.InputTokens)
	}
}

func TestAgentFromSpanAttrsAndEnvAlias(t *testing.T) {
	s := parseOne(t, map[string]any{"gen_ai.agent.name": "SupportAgent"}, 0, nil)
	if s.Agent != "SupportAgent" {
		t.Fatalf("agent=%q", s.Agent)
	}
}

func TestExceptionEventMarksError(t *testing.T) {
	s := parseOne(t, map[string]any{"gen_ai.request.model": "gpt-4o"}, 0, []model.Event{{
		Name: "exception", TimeMs: time.Now().UnixMilli(),
		Attributes: map[string]any{"exception.type": "RateLimitError", "exception.message": "429"},
	}})
	if s.Status != model.StatusError || s.ErrorType != "RateLimitError" {
		t.Fatalf("status=%v type=%q", s.Status, s.ErrorType)
	}
}

func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var b []byte
	for v > 0 {
		b = append([]byte{byte('0' + v%10)}, b...)
		v /= 10
	}
	if neg {
		b = append([]byte{'-'}, b...)
	}
	return string(b)
}

// Langfuse（v3 OTLP）属性：GENERATION→llm、session/user、ERROR 级别→失败、
// langfuse.observation.input/output→预览。
func TestLangfuseAttributes(t *testing.T) {
	attrs := map[string]any{
		"langfuse.observation.type":  "GENERATION",
		"langfuse.observation.level": "ERROR",
		"langfuse.session.id":        "lf-sess-1",
		"langfuse.user.id":           "lf-user-1",
		"langfuse.environment":       "prod",
		"langfuse.prompt.name":       "refund-bot",
		"langfuse.prompt.version":    "v3",
		"langfuse.observation.input": "用户：怎么退款",
		"langfuse.observation.output": "已受理",
		"gen_ai.request.model":       "gpt-4o",
		"gen_ai.usage.input_tokens":  120,
		"gen_ai.usage.output_tokens": 30,
	}
	s := parseOne(t, attrs, 0, nil)
	if s.Kind != model.KindLLM {
		t.Fatalf("kind = %v, want llm", s.Kind)
	}
	if s.SessionID != "lf-sess-1" || s.UserID != "lf-user-1" {
		t.Fatalf("session/user = %q/%q", s.SessionID, s.UserID)
	}
	if s.Status != model.StatusError {
		t.Fatalf("status = %v, want error (level=ERROR)", s.Status)
	}
	if s.PromptName != "refund-bot" || s.PromptVersion != "v3" {
		t.Fatalf("prompt = %q/%q", s.PromptName, s.PromptVersion)
	}
	if s.InputPreview == "" || s.OutputPreview == "" {
		t.Fatalf("preview empty: %q/%q", s.InputPreview, s.OutputPreview)
	}
	if s.Model != "gpt-4o" || s.InputTokens != 120 || s.OutputTokens != 30 {
		t.Fatalf("model/tokens = %q/%d/%d", s.Model, s.InputTokens, s.OutputTokens)
	}

}
