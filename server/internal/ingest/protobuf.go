package ingest

import (
	"encoding/hex"
	"fmt"
	"time"

	collectorv1 "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	commonv1 "go.opentelemetry.io/proto/otlp/common/v1"
	tracev1 "go.opentelemetry.io/proto/otlp/trace/v1"
	"google.golang.org/protobuf/proto"

	"github.com/agentobs/obs-platform/server/internal/model"
)

// ---------------------------------------------------------------------------
// OTLP/protobuf decoding.
//
// The wire format is decoded by the generated opentelemetry-proto types (the
// same code every SDK ships), so field numbers, wire types and unknown-field
// handling are guaranteed to match the spec. Only the mapping to our own model
// lives here.
//
// Note: OTLP/JSON is NOT handled by protojson. OTLP encodes trace_id/span_id as
// *hex*, while the protobuf JSON mapping says bytes are base64 — protojson would
// silently mis-decode every id. The hand-written JSON parser in otlp.go keeps
// the hex convention and accepts the numeric/string variations real SDKs emit.
// ---------------------------------------------------------------------------

// ParseOTLPProto converts an OTLP/protobuf ExportTraceServiceRequest into spans.
func ParseOTLPProto(body []byte, tenant, env string, now time.Time) ([]*model.Span, error) {
	var req collectorv1.ExportTraceServiceRequest
	// DiscardUnknown keeps us forward compatible: a newer SDK adding fields
	// must not make the whole batch fail.
	if err := (proto.UnmarshalOptions{DiscardUnknown: true}).Unmarshal(body, &req); err != nil {
		return nil, fmt.Errorf("otlp/protobuf: %w", err)
	}
	return SpansFromOTLP(&req, tenant, env, now), nil
}

// SpansFromOTLP maps a decoded request onto the storage model. Shared by the
// HTTP and gRPC entry points.
func SpansFromOTLP(req *collectorv1.ExportTraceServiceRequest, tenant, env string, now time.Time) []*model.Span {
	if req == nil {
		return nil
	}
	var out []*model.Span
	for _, rs := range req.GetResourceSpans() {
		res := map[string]any{}
		for _, kv := range rs.GetResource().GetAttributes() {
			if k := kv.GetKey(); k != "" {
				res[k] = anyValue(kv.GetValue())
			}
		}
		for _, ss := range rs.GetScopeSpans() {
			for _, sp := range ss.GetSpans() {
				out = append(out, buildSpan(rawFromProto(sp), res, tenant, env, now))
			}
		}
	}
	return out
}

func rawFromProto(sp *tracev1.Span) rawSpan {
	raw := rawSpan{
		TraceID:    hex.EncodeToString(sp.GetTraceId()),
		SpanID:     hex.EncodeToString(sp.GetSpanId()),
		ParentID:   hex.EncodeToString(sp.GetParentSpanId()),
		Name:       sp.GetName(),
		Kind:       int(sp.GetKind()),
		StartNs:    sp.GetStartTimeUnixNano(),
		EndNs:      sp.GetEndTimeUnixNano(),
		StatusCode: int(sp.GetStatus().GetCode()),
		StatusMsg:  sp.GetStatus().GetMessage(),
		Attrs:      make(map[string]any, len(sp.GetAttributes())),
	}
	for _, kv := range sp.GetAttributes() {
		if k := kv.GetKey(); k != "" {
			raw.Attrs[k] = anyValue(kv.GetValue())
		}
	}
	for _, ev := range sp.GetEvents() {
		e := model.Event{Name: ev.GetName(), TimeMs: int64(ev.GetTimeUnixNano() / 1_000_000)}
		if attrs := ev.GetAttributes(); len(attrs) > 0 {
			e.Attributes = make(map[string]any, len(attrs))
			for _, kv := range attrs {
				if k := kv.GetKey(); k != "" {
					e.Attributes[k] = anyValue(kv.GetValue())
				}
			}
		}
		raw.Events = append(raw.Events, e)
	}
	return raw
}

// anyValue flattens the AnyValue oneof. Nested arrays / kvlists are capped so a
// hostile payload cannot drive unbounded recursion.
func anyValue(v *commonv1.AnyValue) any {
	if v == nil {
		return nil
	}
	switch t := v.GetValue().(type) {
	case *commonv1.AnyValue_StringValue:
		return t.StringValue
	case *commonv1.AnyValue_BoolValue:
		return t.BoolValue
	case *commonv1.AnyValue_IntValue:
		return t.IntValue
	case *commonv1.AnyValue_DoubleValue:
		return t.DoubleValue
	case *commonv1.AnyValue_BytesValue:
		return hex.EncodeToString(t.BytesValue)
	case *commonv1.AnyValue_ArrayValue:
		vals := t.ArrayValue.GetValues()
		if len(vals) > 64 {
			vals = vals[:64]
		}
		out := make([]any, 0, len(vals))
		for _, item := range vals {
			out = append(out, anyValue(item))
		}
		return out
	case *commonv1.AnyValue_KvlistValue:
		kvs := t.KvlistValue.GetValues()
		if len(kvs) > 64 {
			kvs = kvs[:64]
		}
		out := make(map[string]any, len(kvs))
		for _, kv := range kvs {
			if k := kv.GetKey(); k != "" {
				out[k] = anyValue(kv.GetValue())
			}
		}
		return out
	}
	return nil
}

// EncodeOTLPResponse builds an ExportTraceServiceResponse. A fully accepted
// batch yields the empty message (zero bytes), which is what SDKs expect on
// success; rejections are reported via partial_success so the client logs them
// instead of assuming everything landed.
func EncodeOTLPResponse(rejected int64, msg string) []byte {
	if rejected <= 0 && msg == "" {
		return nil
	}
	resp := &collectorv1.ExportTraceServiceResponse{
		PartialSuccess: &collectorv1.ExportTracePartialSuccess{
			RejectedSpans: rejected,
			ErrorMessage:  msg,
		},
	}
	b, err := proto.Marshal(resp)
	if err != nil {
		return nil
	}
	return b
}
