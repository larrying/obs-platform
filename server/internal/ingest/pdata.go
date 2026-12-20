package ingest

import (
	"encoding/hex"
	"fmt"
	"time"

	"go.opentelemetry.io/collector/pdata/pcommon"
	"go.opentelemetry.io/collector/pdata/ptrace"

	"github.com/obsplatform/obs/server/internal/model"
)

// ---------------------------------------------------------------------------
// OTLP/JSON decoding.
//
// Uses the reference implementation from the OpenTelemetry Collector (pdata).
// It is the only official OTLP/JSON codec: plain protojson would decode
// trace_id/span_id as base64 (the protobuf JSON mapping) while OTLP mandates
// hex, silently corrupting every id.
// ---------------------------------------------------------------------------

// ParseOTLPJSON decodes an OTLP/JSON ExportTraceServiceRequest into spans.
func ParseOTLPJSON(body []byte, tenant, env string, now time.Time) ([]*model.Span, error) {
	var u ptrace.JSONUnmarshaler
	td, err := u.UnmarshalTraces(body)
	if err != nil {
		return nil, fmt.Errorf("otlp/json: %w", err)
	}
	return SpansFromPData(td, tenant, env, now), nil
}

// ParseOTLPJSONProto decodes OTLP/protobuf through the same reference
// implementation (kept next to the JSON variant for symmetry in tests).
func ParseOTLPJSONProto(body []byte, tenant, env string, now time.Time) ([]*model.Span, error) {
	var u ptrace.ProtoUnmarshaler
	td, err := u.UnmarshalTraces(body)
	if err != nil {
		return nil, fmt.Errorf("otlp/protobuf: %w", err)
	}
	return SpansFromPData(td, tenant, env, now), nil
}

// SpansFromPData maps the Collector's data model onto the storage model.
func SpansFromPData(td ptrace.Traces, tenant, env string, now time.Time) []*model.Span {
	var out []*model.Span
	rss := td.ResourceSpans()
	for i := 0; i < rss.Len(); i++ {
		rs := rss.At(i)
		res := map[string]any{}
		rs.Resource().Attributes().Range(func(k string, v pcommon.Value) bool {
			if k != "" {
				res[k] = valueOf(v, 0)
			}
			return true
		})
		sss := rs.ScopeSpans()
		for j := 0; j < sss.Len(); j++ {
			spans := sss.At(j).Spans()
			for k := 0; k < spans.Len(); k++ {
				out = append(out, buildSpan(rawFromPData(spans.At(k)), res, tenant, env, now))
			}
		}
	}
	return out
}

func rawFromPData(sp ptrace.Span) rawSpan {
	raw := rawSpan{
		TraceID:    idHex(sp.TraceID()),
		SpanID:     spanIDHex(sp.SpanID()),
		ParentID:   spanIDHex(sp.ParentSpanID()),
		Name:       sp.Name(),
		Kind:       int(sp.Kind()),
		StartNs:    uint64(sp.StartTimestamp()),
		EndNs:      uint64(sp.EndTimestamp()),
		StatusCode: int(sp.Status().Code()),
		StatusMsg:  sp.Status().Message(),
		Attrs:      map[string]any{},
	}
	sp.Attributes().Range(func(k string, v pcommon.Value) bool {
		if k != "" {
			raw.Attrs[k] = valueOf(v, 0)
		}
		return true
	})
	events := sp.Events()
	for i := 0; i < events.Len(); i++ {
		ev := events.At(i)
		e := model.Event{Name: ev.Name(), TimeMs: int64(uint64(ev.Timestamp()) / 1_000_000)}
		if ev.Attributes().Len() > 0 {
			e.Attributes = map[string]any{}
			ev.Attributes().Range(func(k string, v pcommon.Value) bool {
				if k != "" {
					e.Attributes[k] = valueOf(v, 0)
				}
				return true
			})
		}
		raw.Events = append(raw.Events, e)
	}
	return raw
}

// idHex renders a 16-byte trace id. All-zero ids mean "absent" in OTLP, and the
// pipeline rejects spans without ids, so they become "" here.
func idHex(id pcommon.TraceID) string { return hexOf(id[:]) }

// spanIDHex is the 8-byte variant.
func spanIDHex(id pcommon.SpanID) string { return hexOf(id[:]) }

func hexOf(b []byte) string {
	for _, x := range b {
		if x != 0 {
			return hex.EncodeToString(b)
		}
	}
	return ""
}

// valueOf flattens a pcommon.Value. Nesting is capped so a hostile payload
// cannot drive unbounded recursion.
func valueOf(v pcommon.Value, depth int) any {
	budget := 4096
	return valueOfBudget(v, depth, &budget)
}

// valueOfBudget flattens nested AnyValue with a node budget so deeper structures
// (e.g. OpenAI-style content parts: messages[].content[].image_url.url is 5 levels
// deep) survive while a hostile payload still cannot blow up memory.
func valueOfBudget(v pcommon.Value, depth int, budget *int) any {
	if depth > 16 || *budget <= 0 {
		return nil
	}
	*budget--
	switch v.Type() {
	case pcommon.ValueTypeStr:
		return v.Str()
	case pcommon.ValueTypeBool:
		return v.Bool()
	case pcommon.ValueTypeInt:
		return v.Int()
	case pcommon.ValueTypeDouble:
		return v.Double()
	case pcommon.ValueTypeBytes:
		return hex.EncodeToString(v.Bytes().AsRaw())
	case pcommon.ValueTypeSlice:
		s := v.Slice()
		n := s.Len()
		if n > 64 {
			n = 64
		}
		out := make([]any, 0, n)
		for i := 0; i < n; i++ {
			out = append(out, valueOfBudget(s.At(i), depth+1, budget))
		}
		return out
	case pcommon.ValueTypeMap:
		m := v.Map()
		out := make(map[string]any, m.Len())
		m.Range(func(k string, item pcommon.Value) bool {
			if len(out) >= 64 {
				return false
			}
			out[k] = valueOfBudget(item, depth+1, budget)
			return true
		})
		return out
	}
	return nil
}
