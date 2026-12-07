package api

import (
	"net/http"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/ingest"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

// span_kind 端到端：OTLP 带 kind → SQLite 的 span_kind 列 → /services/{name}/calls。
//
// 判定优先级（见 services_api.go 的 serviceExternalTarget）：
//  1. span_kind 非空 → 权威：只有 client 才算外部调用 / db 调用；
//  2. span_kind 为空（列上线前的老数据、或 SDK 没给）→ 才回退到属性证据。
//
// 这里刻意放了"kind=server 但带 peer.service / db.system"的 span：
// 如果权威判定没生效、回退条件写错（例如非空也走回退），这些 span 会混进统计。
func TestServiceCallsSpanKindAuthority(t *testing.T) {
	db, err := sqlite.Open(filepath.Join(t.TempDir(), "obs.db"), 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { db.Close() })

	now := time.Now().UnixMilli()
	startNs := strconv.FormatInt((now-30_000)*1_000_000, 10)
	endNs := strconv.FormatInt((now-29_000)*1_000_000, 10)
	// 每条的 spanId 必须不同（trace_id+span_id 是唯一键）。
	span := func(suffix, kind, attrs string) string {
		return `{"traceId":"00112233445566778899aabbccddee0` + suffix + `","spanId":"aaaaaaaaaaaaaa0` + suffix + `",
			"name":"call.` + suffix + `","kind":` + kind + `,
			"startTimeUnixNano":"` + startNs + `","endTimeUnixNano":"` + endNs + `",
			"attributes":[` + attrs + `]}`
	}
	peerAttr := func(target string) string {
		return `{"key":"peer.service","value":{"stringValue":"` + target + `"}}`
	}
	dbAttr := `{"key":"db.system","value":{"stringValue":"postgresql"}}`
	body := `{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"svc-sk"}}]},
		"scopeSpans":[{"spans":[` +
		span("1", `"SPAN_KIND_CLIENT"`, peerAttr("pay-api")) + `,` +
		span("2", `"SPAN_KIND_SERVER"`, peerAttr("pay-api")) + `,` +
		span("3", `"SPAN_KIND_CLIENT"`, dbAttr) + `,` +
		span("4", `"SPAN_KIND_SERVER"`, dbAttr) + `,` +
		// 老数据：采集端没给 span_kind → 仍然按属性证据判定（回退只在空值时使用）
		span("5", `0`, peerAttr("legacy-api")) +
		`]}]}]}`

	spans, err := ingest.ParseOTLPJSON([]byte(body), "default", "prod", time.UnixMilli(now))
	if err != nil {
		t.Fatalf("parse otlp: %v", err)
	}
	want := []string{"client", "server", "client", "server", ""}
	if len(spans) != len(want) {
		t.Fatalf("parsed %d spans, want %d", len(spans), len(want))
	}
	for i, s := range spans {
		if s.SpanKind != want[i] {
			t.Fatalf("span %d span_kind = %q, want %q", i, s.SpanKind, want[i])
		}
	}
	if err := db.InsertSpans(t.Context(), spans); err != nil {
		t.Fatalf("insert: %v", err)
	}

	s := &Server{st: db}
	win := "&from=" + strconv.FormatInt(now-60_000, 10) + "&to=" + strconv.FormatInt(now+60_000, 10)

	code, resp, raw := getServiceCalls(t, s, "svc-sk", "kind=external"+win)
	if code != http.StatusOK {
		t.Fatalf("external status = %d; body = %s", code, raw)
	}
	// pay-api 只有 kind=client 的那条；kind=server 的同名目标必须被排除。
	// legacy-api 没有 span_kind → 回退命中。
	if resp.Total != 2 {
		t.Fatalf("external total = %d, want 2（client→pay-api + 无 kind→legacy-api）; rows=%+v", resp.Total, resp.Rows)
	}
	got := map[string]int64{}
	for _, r := range resp.Rows {
		got[r.Target] = r.Count
	}
	if got["pay-api"] != 1 || got["legacy-api"] != 1 {
		t.Fatalf("external rows = %+v, want pay-api:1 legacy-api:1", resp.Rows)
	}

	code, resp, raw = getServiceCalls(t, s, "svc-sk", "kind=db"+win)
	if code != http.StatusOK {
		t.Fatalf("db status = %d; body = %s", code, raw)
	}
	if resp.Total != 1 || len(resp.Rows) != 1 || resp.Rows[0].Target != "postgresql" {
		t.Fatalf("db total = %d rows = %+v, want 只有 client 的 postgresql 一条", resp.Total, resp.Rows)
	}
}
