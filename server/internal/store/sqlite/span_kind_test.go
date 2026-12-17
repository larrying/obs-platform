package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// span_kind 必须端到端走通：插入 → ListSpans / SpansByTraceIDs / GetTrace 读回。
// 漏掉任何一段（尤其是 CH 的 insert 列清单）都会让外部调用判定静默退化成属性回退。
func TestSpanKindRoundTrip(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	client := span("sk1", "c1", "", model.KindOther, now-1000, 100, 0)
	client.Service = "api-gateway"
	client.SpanKind = model.SpanKindClient
	server := span("sk1", "s1", "c1", model.KindOther, now-900, 100, 0)
	server.Service = "api-gateway"
	server.SpanKind = model.SpanKindServer
	legacy := span("sk1", "l1", "c1", model.KindOther, now-800, 100, 0) // 老数据：没有 span_kind
	if err := db.InsertSpans(ctx, []*model.Span{client, server, legacy}); err != nil {
		t.Fatalf("insert: %v", err)
	}

	f := store.Filter{FromMs: now - 60_000, ToMs: now, Limit: 10}
	spans, _, err := db.ListSpans(ctx, f)
	if err != nil {
		t.Fatalf("list spans: %v", err)
	}
	got := map[string]string{}
	for _, s := range spans {
		got[s.SpanID] = s.SpanKind
	}
	if got["c1"] != model.SpanKindClient || got["s1"] != model.SpanKindServer || got["l1"] != "" {
		t.Fatalf("ListSpans span_kind = %+v", got)
	}

	byTrace, err := db.SpansByTraceIDs(ctx, []string{"sk1"})
	if err != nil {
		t.Fatalf("spans by trace: %v", err)
	}
	for _, s := range byTrace {
		if s.SpanID == "c1" && s.SpanKind != model.SpanKindClient {
			t.Fatalf("SpansByTraceIDs span_kind = %q", s.SpanKind)
		}
	}

	det, err := db.GetTrace(ctx, "default", "sk1")
	if err != nil {
		t.Fatalf("trace detail: %v", err)
	}
	for _, s := range det.Spans {
		if s.SpanID == "s1" && s.SpanKind != model.SpanKindServer {
			t.Fatalf("GetTrace span_kind = %q", s.SpanKind)
		}
	}
}
