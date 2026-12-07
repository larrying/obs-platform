package sqlite

import (
	"context"
	"database/sql"
	"path/filepath"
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

// 老库（spans 表没有 span_kind 列）重开时必须被 ALTER TABLE 补上：
// 补不上就是整批写入失败，而不是"少了一列"。
func TestSpanKindColumnMigrated(t *testing.T) {
	path := filepath.Join(t.TempDir(), "old.db")
	db, err := Open(path, 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("open: %v", err)
	}
	if _, err := db.w.Exec("ALTER TABLE spans DROP COLUMN span_kind"); err != nil {
		t.Fatalf("simulate old schema: %v", err)
	}
	db.Close()

	// 列不在了：这一步失败才说明我们真的在测迁移
	raw, err := sql.Open("sqlite", "file:"+path)
	if err != nil {
		t.Fatalf("reopen raw: %v", err)
	}
	if _, err := raw.Exec(`INSERT INTO spans (trace_id, span_id, service, name, start_ms, end_ms, ingested_ms)
		VALUES ('old1','o1','svc','x',1,2,1)`); err != nil {
		t.Fatalf("insert into old schema: %v", err)
	}
	raw.Close()

	reopened, err := Open(path, 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	defer reopened.Close()

	ctx := context.Background()
	s := span("mig1", "m1", "", model.KindOther, 10, 5, 0)
	s.SpanKind = model.SpanKindClient
	if err := reopened.InsertSpans(ctx, []*model.Span{s}); err != nil {
		t.Fatalf("insert after migration: %v", err)
	}
	rows, _, err := reopened.ListSpans(ctx, store.Filter{FromMs: 1, ToMs: 1000, Limit: 10})
	if err != nil {
		t.Fatalf("list after migration: %v", err)
	}
	var found bool
	for _, sp := range rows {
		if sp.SpanID == "m1" && sp.SpanKind == model.SpanKindClient {
			found = true
		}
	}
	if !found {
		t.Fatalf("migrated span_kind not read back: %+v", rows)
	}
}
