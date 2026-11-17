package ingest

import (
	"testing"

	"github.com/obsplatform/obs/server/internal/model"
)

// OTel 的 gen_ai.response.finish_reasons 是数组；存成 "['length']" 会让截断评估器失效。
func TestFinishReasonFromArray(t *testing.T) {
	s := &model.Span{Attrs: map[string]any{
		"gen_ai.response.finish_reasons": []any{"length"},
	}}
	applyGenAIAttrs(s)
	if s.FinishReason != "length" {
		t.Fatalf("finish_reason = %q, want length", s.FinishReason)
	}
}
