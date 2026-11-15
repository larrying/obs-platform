package ingest

import (
	"encoding/hex"
	"strings"
	"testing"
	"time"
)

// goldenRequest was produced by google's protobuf runtime from the official
// OTLP field numbers (see scripts/otel-conformance.py), i.e. it is byte-for-byte
// what a real SDK sends — not something our own encoder produced.
const goldenRequest = "0ac4020a470a1c0a0c736572766963652e6e616d65120c0a0a676f6c64656e2d7376630a270a166465706c6f796d656e742e656e7669726f6e6d656e74120d0a0b636f6e666f726d616e636512f8010a190a106f74656c2d636f6e666f726d616e63651205312e302e3012da010a1000112233445566778899aabbccddeeff120801020304050607082a086c6c6d2e6368617430033900002a36fe9c97174100b1324ffe9c97174a190a0d67656e5f61692e73797374656d12080a066f70656e61694a200a1467656e5f61692e726571756573742e6d6f64656c12080a066770742d346f4a200a1967656e5f61692e75736167652e696e7075745f746f6b656e73120318b0094a210a1a67656e5f61692e75736167652e6f75747075745f746f6b656e73120318ac025a180900f38fea24ade618120d67656e5f61692e63686f6963657a021801"

func TestParseOTLPProtoGolden(t *testing.T) {
	body, err := hex.DecodeString(goldenRequest)
	if err != nil {
		t.Fatal(err)
	}
	spans, err := ParseOTLPProto(body, "tenant-x", "env-fallback", time.UnixMilli(1700000000500))
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(spans) != 1 {
		t.Fatalf("want 1 span, got %d", len(spans))
	}
	s := spans[0]

	if s.Service != "golden-svc" {
		t.Errorf("service = %q", s.Service)
	}
	if s.Env != "conformance" {
		t.Errorf("env = %q (resource attribute should win)", s.Env)
	}
	if s.Tenant != "tenant-x" {
		t.Errorf("tenant = %q", s.Tenant)
	}
	if s.TraceID != "00112233445566778899aabbccddeeff" {
		t.Errorf("trace_id = %q", s.TraceID)
	}
	if s.SpanID != "0102030405060708" {
		t.Errorf("span_id = %q", s.SpanID)
	}
	if s.Name != "llm.chat" {
		t.Errorf("name = %q", s.Name)
	}
	if s.StartMs != 1700000000000 || s.EndMs != 1700000000420 {
		t.Errorf("times = %d..%d", s.StartMs, s.EndMs)
	}
	if s.DurationMs != 420 {
		t.Errorf("duration = %d", s.DurationMs)
	}
	if s.Model != "gpt-4o" {
		t.Errorf("model = %q", s.Model)
	}
	if s.InputTokens != 1200 || s.OutputTokens != 300 {
		t.Errorf("tokens = %d/%d", s.InputTokens, s.OutputTokens)
	}
	if s.Kind != "llm" {
		t.Errorf("kind = %q", s.Kind)
	}
	if s.Status != "ok" {
		t.Errorf("status = %q", s.Status)
	}
	if len(s.Events) != 1 || s.Events[0].Name != "gen_ai.choice" {
		t.Errorf("events = %+v", s.Events)
	}
}

func TestParseOTLPProtoTruncated(t *testing.T) {
	cases := [][]byte{
		{0xff, 0xff, 0xff, 0xff},
		{0x0a, 0x10, 0x0a, 0x02},
		{0x0a},
		{0x0a, 0x03, 0x0a, 0x05}, // inner length beyond buffer
		{0x0a, 0x02, 0x12, 0x09}, // nested field claims more bytes than remain
	}
	for i, c := range cases {
		if _, err := ParseOTLPProto(c, "t", "e", time.Now()); err == nil {
			t.Errorf("case %d: expected an error, got none", i)
		}
	}
}

func TestParseOTLPProtoSkipsUnknownFields(t *testing.T) {
	// Field 999, wire type 2, three bytes of junk, then a valid empty request.
	// A newer SDK adding fields must not break ingestion.
	body := []byte{0xba, 0x3e, 0x03, 1, 2, 3}
	spans, err := ParseOTLPProto(body, "t", "e", time.Now())
	if err != nil || len(spans) != 0 {
		t.Fatalf("spans=%d err=%v", len(spans), err)
	}
}

func TestOTLPJSONEnumNames(t *testing.T) {
	// Canonical proto3 JSON: enum names, uint64 as strings.
	body := []byte(`{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"json-svc"}}]},
		"scopeSpans":[{"spans":[{"traceId":"00112233445566778899aabbccddeeff","spanId":"0102030405060708",
		"name":"llm.chat","kind":"SPAN_KIND_CLIENT","startTimeUnixNano":"1700000000000000000",
		"endTimeUnixNano":"1700000000420000000",
		"attributes":[{"key":"gen_ai.request.model","value":{"stringValue":"gpt-4o"}},
		{"key":"gen_ai.usage.input_tokens","value":{"intValue":"1200"}}],
		"status":{"code":"STATUS_CODE_ERROR","message":"boom"}}]}]}]}`)
	spans, err := ParseOTLPJSON(body, "t", "e", time.UnixMilli(1700000000500))
	if err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(spans) != 1 {
		t.Fatalf("want 1 span, got %d", len(spans))
	}
	s := spans[0]
	if s.Service != "json-svc" || s.Model != "gpt-4o" || s.InputTokens != 1200 {
		t.Errorf("fields = %+v", s)
	}
	if s.Status != "error" || s.ErrorMsg != "boom" {
		t.Errorf("status = %q msg = %q", s.Status, s.ErrorMsg)
	}
}

func TestOTLPJSONNumericEnumsStillWork(t *testing.T) {
	body := []byte(`{"resourceSpans":[{"resource":{"attributes":[{"key":"service.name","value":{"stringValue":"n"}}]},
		"scopeSpans":[{"spans":[{"traceId":"00112233445566778899aabbccddeeff","spanId":"0102030405060708","name":"x","kind":3,
		"startTimeUnixNano":1700000000000000000,"endTimeUnixNano":1700000000100000000,
		"status":{"code":1}}]}]}]}`)
	spans, err := ParseOTLPJSON(body, "t", "e", time.UnixMilli(1700000000500))
	if err != nil || len(spans) != 1 {
		t.Fatalf("spans=%d err=%v", len(spans), err)
	}
	if spans[0].Status != "ok" {
		t.Errorf("status = %q", spans[0].Status)
	}
}

func TestEncodeOTLPResponse(t *testing.T) {
	if got := EncodeOTLPResponse(0, ""); len(got) != 0 {
		t.Errorf("clean batch should encode to an empty message, got %x", got)
	}
	got := EncodeOTLPResponse(3, "bad ids")
	// field 1 (partial_success), wire 2, then a nested message
	if len(got) < 4 || got[0] != 0x0a {
		t.Fatalf("unexpected encoding: %x", got)
	}
	if !strings.Contains(hex.EncodeToString(got), hex.EncodeToString([]byte("bad ids"))) {
		t.Errorf("message not embedded: %x", got)
	}
}

func TestSelfTestSpanRoundTrip(t *testing.T) {
	st := SelftestSpan("selftest")
	spans, err := ParseOTLPProto(st.ProtobufRequest(), "t", "e", time.Now())
	if err != nil || len(spans) != 1 {
		t.Fatalf("proto: spans=%d err=%v", len(spans), err)
	}
	if spans[0].Service != st.Service || spans[0].Model != "gpt-4o" || spans[0].InputTokens != 1200 {
		t.Errorf("proto fields = %+v", spans[0])
	}
	js, err := ParseOTLPJSON(st.JSONRequest(), "t", "e", time.Now())
	if err != nil || len(js) != 1 {
		t.Fatalf("json: spans=%d err=%v", len(js), err)
	}
	if js[0].Service != st.Service {
		t.Errorf("json service = %q", js[0].Service)
	}
}
