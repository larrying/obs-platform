package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 一条链路里两次 LLM 调用：第一次带用户输入（无输出），最后一次带最终回答（无输入）。
// 预览必须分别取「最早有输入」与「最晚有输出」，不能只取同一条 span 导致一侧为空。
func TestTracePreviewCombinesFirstInputAndLastOutput(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	base := time.Now().UnixMilli() - 60_000
	spans := []*model.Span{
		{Tenant: "default", Env: "prod", TraceID: "t-multi", SpanID: "s-a", Service: "svc", Kind: model.KindLLM,
			Name: "llm.chat", StartMs: base, EndMs: base + 100, DurationMs: 100, Status: model.StatusOK,
			InputPreview: "用户问题：怎么退款", Model: "gpt-4o"},
		{Tenant: "default", Env: "prod", TraceID: "t-multi", SpanID: "s-b", Service: "svc", Kind: model.KindLLM,
			Name: "llm.chat.final", StartMs: base + 200, EndMs: base + 300, DurationMs: 100, Status: model.StatusOK,
			OutputPreview: "最终回答：已受理", Model: "gpt-4o"},
	}
	if err := db.InsertSpans(ctx, spans); err != nil {
		t.Fatalf("insert: %v", err)
	}
	got, _, err := db.ListTraces(ctx, store.Filter{
		FromMs: base - 60_000, ToMs: base + 3600_000, Preview: true, Limit: 10,
	})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("traces=%d, want 1", len(got))
	}
	if got[0].PreviewIn != "用户问题：怎么退款" || got[0].PreviewOut != "最终回答：已受理" {
		t.Fatalf("preview in=%q out=%q", got[0].PreviewIn, got[0].PreviewOut)
	}
}
