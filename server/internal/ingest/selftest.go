package ingest

import (
	"encoding/hex"
	"fmt"
	"math/rand"
	"time"

	collectorv1 "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonv1 "go.opentelemetry.io/proto/otlp/common/v1"
	resourcev1 "go.opentelemetry.io/proto/otlp/resource/v1"
	tracev1 "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"
)

// SelfTestSpan builds a single realistic OTLP span and encodes it the way a
// real SDK would: protobuf via the official generated types, and canonical
// OTLP/JSON (enum *names*, hex ids, uint64 as strings) for the JSON path.
// Used by the ingest self-test so a green check proves the advertised protocol
// works, not a hand-rolled native payload.
type SelfTestSpan struct {
	TraceID      string
	SpanID       string
	Service      string
	Name         string
	Model        string
	StartNs      uint64
	EndNs        uint64
	InputTokens  int64
	OutputTokens int64
}

// SelftestSpan returns a span whose service name is unique per run, so the
// caller can find it in the UI afterwards.
func SelftestSpan(prefix string) SelfTestSpan {
	now := time.Now()
	suffix := rand.Uint32()
	return SelfTestSpan{
		TraceID:      fmt.Sprintf("%016x%016x", now.UnixNano(), uint64(suffix)),
		SpanID:       fmt.Sprintf("%016x", uint64(now.UnixNano())^uint64(suffix)<<16),
		Service:      fmt.Sprintf("%s-%08x", prefix, suffix),
		Name:         "llm.chat",
		Model:        "gpt-4o",
		StartNs:      uint64(now.UnixNano()),
		EndNs:        uint64(now.Add(420 * time.Millisecond).UnixNano()),
		InputTokens:  1200,
		OutputTokens: 300,
	}
}

// ProtoRequest builds the OTLP request message (used by both the bytes encoder
// and the gRPC self-test).
func (s SelfTestSpan) ProtoRequest() *collectorv1.ExportTraceServiceRequest {
	traceID, _ := hex.DecodeString(s.TraceID)
	spanID, _ := hex.DecodeString(s.SpanID)

	return &collectorv1.ExportTraceServiceRequest{
		ResourceSpans: []*tracev1.ResourceSpans{{
			Resource: &resourcev1.Resource{Attributes: []*commonv1.KeyValue{
				kvString("service.name", s.Service),
				kvString("telemetry.sdk.language", "agentobs-selftest"),
			}},
			ScopeSpans: []*tracev1.ScopeSpans{{
				Scope: &commonv1.InstrumentationScope{Name: "agentobs.selftest", Version: "1.0.0"},
				Spans: []*tracev1.Span{{
					TraceId:           traceID,
					SpanId:            spanID,
					Name:              s.Name,
					Kind:              tracev1.Span_SPAN_KIND_CLIENT,
					StartTimeUnixNano: s.StartNs,
					EndTimeUnixNano:   s.EndNs,
					Attributes: []*commonv1.KeyValue{
						kvString("gen_ai.system", "openai"),
						kvString("gen_ai.request.model", s.Model),
						kvInt("gen_ai.usage.input_tokens", s.InputTokens),
						kvInt("gen_ai.usage.output_tokens", s.OutputTokens),
					},
					Status: &tracev1.Status{Code: tracev1.Status_STATUS_CODE_OK},
				}},
			}},
		}},
	}
}

// ProtobufRequest renders the span as serialized OTLP protobuf bytes.
func (s SelfTestSpan) ProtobufRequest() []byte {
	b, _ := proto.Marshal(s.ProtoRequest())
	return b
}

// JSONRequest renders the span as canonical OTLP/JSON. Ids are hex here, which
// is why protojson cannot be used for this direction (it expects base64 bytes).
func (s SelfTestSpan) JSONRequest() []byte {
	return []byte(fmt.Sprintf(`{"resourceSpans":[{"resource":{"attributes":[`+
		`{"key":"service.name","value":{"stringValue":%q}},`+
		`{"key":"telemetry.sdk.language","value":{"stringValue":"agentobs-selftest"}}]},`+
		`"scopeSpans":[{"scope":{"name":"agentobs.selftest"},"spans":[{"traceId":%q,"spanId":%q,`+
		`"name":%q,"kind":"SPAN_KIND_CLIENT",`+
		`"startTimeUnixNano":"%d","endTimeUnixNano":"%d",`+
		`"attributes":[`+
		`{"key":"gen_ai.system","value":{"stringValue":"openai"}},`+
		`{"key":"gen_ai.request.model","value":{"stringValue":%q}},`+
		`{"key":"gen_ai.usage.input_tokens","value":{"intValue":"%d"}},`+
		`{"key":"gen_ai.usage.output_tokens","value":{"intValue":"%d"}}],`+
		`"status":{"code":"STATUS_CODE_OK"}}]}]}]}`,
		s.Service, s.TraceID, s.SpanID, s.Name, s.StartNs, s.EndNs,
		s.Model, s.InputTokens, s.OutputTokens))
}

func kvString(key, val string) *commonv1.KeyValue {
	return &commonv1.KeyValue{Key: key, Value: &commonv1.AnyValue{
		Value: &commonv1.AnyValue_StringValue{StringValue: val},
	}}
}

func kvInt(key string, val int64) *commonv1.KeyValue {
	return &commonv1.KeyValue{Key: key, Value: &commonv1.AnyValue{
		Value: &commonv1.AnyValue_IntValue{IntValue: val},
	}}
}
