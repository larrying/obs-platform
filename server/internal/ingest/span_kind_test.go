package ingest

import (
	"strconv"
	"testing"
	"time"

	collectorv1 "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	tracev1 "go.opentelemetry.io/proto/otlp/trace/v1"

	"github.com/obsplatform/obs/server/internal/model"
)

// spanKindJSON 用最小的 OTLP/JSON 造一条只关心 kind 的 span。
func spanKindJSON(kind string) []byte {
	return []byte(`{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"svc"}}]},` +
		`"scopeSpans":[{"spans":[{"traceId":"11111111111111111111111111111111","spanId":"aaaaaaaaaaaaaaa1",` +
		`"name":"outbound","kind":` + kind +
		`,"startTimeUnixNano":"1000000000","endTimeUnixNano":"2000000000"}]}]}]}`)
}

// span_kind 是 OTel 的 SpanKind 原样落库（小写枚举名），unspecified 归空串：
// 空串 = 采集端没给，判定外部调用时只有非空值才算权威证据（见
// model.SpanKind* 的注释与 api/services_api.go 的 serviceExternalTarget）。
func TestSpanKindMapped(t *testing.T) {
	cases := []struct {
		kind string // OTLP/JSON 里的 kind 值（数字或枚举名两种写法都合法）
		want string
	}{
		{"0", ""}, // SPAN_KIND_UNSPECIFIED
		{"1", model.SpanKindInternal},
		{"2", model.SpanKindServer},
		{"3", model.SpanKindClient},
		{"4", model.SpanKindProducer},
		{"5", model.SpanKindConsumer},
		// 越界值按"没给"处理：不要凭空造一个 kind
		{"9", ""},
		{`"SPAN_KIND_CLIENT"`, model.SpanKindClient},
		{`"SPAN_KIND_UNSPECIFIED"`, ""},
	}
	for _, c := range cases {
		spans, err := ParseOTLPJSON(spanKindJSON(c.kind), "t", "prod", time.UnixMilli(1700000000000))
		if err != nil {
			t.Fatalf("kind=%s: parse: %v", c.kind, err)
		}
		if len(spans) != 1 {
			t.Fatalf("kind=%s: want 1 span, got %d", c.kind, len(spans))
		}
		if got := spans[0].SpanKind; got != c.want {
			t.Errorf("kind=%s → span_kind=%q, want %q", c.kind, got, c.want)
		}
	}
}

// 两个解码器（OTLP/JSON 走 pdata，OTLP/protobuf 走生成的类型）必须给出同一个值：
// 同一批 SDK 换一个上报通道不该得到不同的 external 统计。
func TestSpanKindSameAcrossDecoders(t *testing.T) {
	req := &collectorv1.ExportTraceServiceRequest{ResourceSpans: []*tracev1.ResourceSpans{{
		ScopeSpans: []*tracev1.ScopeSpans{{Spans: []*tracev1.Span{{
			TraceId:           []byte{0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11, 0x11},
			SpanId:            []byte{0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xaa, 0xa1},
			Name:              "outbound",
			Kind:              tracev1.Span_SPAN_KIND_CLIENT,
			StartTimeUnixNano: 1_000_000_000,
			EndTimeUnixNano:   2_000_000_000,
		}}}},
	}}}
	fromProto := SpansFromOTLP(req, "t", "prod", time.UnixMilli(1700000000000))
	if len(fromProto) != 1 || fromProto[0].SpanKind != model.SpanKindClient {
		t.Fatalf("protobuf: %+v", fromProto)
	}
	fromJSON, err := ParseOTLPJSON(spanKindJSON(strconv.Itoa(int(tracev1.Span_SPAN_KIND_CLIENT))), "t", "prod", time.UnixMilli(1700000000000))
	if err != nil || len(fromJSON) != 1 {
		t.Fatalf("json: spans=%d err=%v", len(fromJSON), err)
	}
	if fromJSON[0].SpanKind != fromProto[0].SpanKind {
		t.Errorf("decoders disagree: json=%q proto=%q", fromJSON[0].SpanKind, fromProto[0].SpanKind)
	}
}
