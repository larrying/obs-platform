package api

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
	"sort"
	"strings"

	"github.com/agentobs/obs-platform/server/internal/model"
	"github.com/agentobs/obs-platform/server/internal/store"
)

// ExceptionCluster is one aggregated failure signature, the way Dynatrace's
// exception analysis groups stack traces.
type ExceptionCluster struct {
	Type       string            `json:"type"`
	Message    string            `json:"message"`
	Count      int64             `json:"count"`
	FirstMs    int64             `json:"first_ms"`
	LastMs     int64             `json:"last_ms"`
	Service    string            `json:"service"`
	Tool       string            `json:"tool"`
	Model      string            `json:"model"`
	TraceID    string            `json:"trace_id"`
	SpanID     string            `json:"span_id"`
	SpanName   string            `json:"span_name"`
	StackTrace string            `json:"stack_trace,omitempty"`
	Attributes map[string]string `json:"attributes,omitempty"`
	// Triaged helps responders hide noise clusters.
	Triaged bool `json:"triaged"`
}

// handleExceptions powers the exception-analysis view for a window.
func (s *Server) handleExceptions(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"clusters": s.exceptionClusters(r.Context(), f, 20)})
}

// exceptionClusters groups failures by type + message and enriches each group
// with the concrete failing span (attributes, stack) so the operator can act
// without opening a trace first.
func (s *Server) exceptionClusters(ctx context.Context, f store.Filter, limit int) []ExceptionCluster {
	groups, err := s.st.TopErrors(ctx, f, limit)
	if err != nil {
		return nil
	}
	out := make([]ExceptionCluster, 0, len(groups))
	// One span fetch for every sample trace instead of one GetTrace per cluster
	// (12 clusters used to mean 12 round trips on the detail page).
	ids := make([]string, 0, len(groups))
	for _, g := range groups {
		if g.TraceID != "" {
			ids = append(ids, g.TraceID)
		}
	}
	byTrace := map[string][]*model.Span{}
	if len(ids) > 0 {
		if spans, err := s.st.SpansByTraceIDs(ctx, ids); err == nil {
			for _, sp := range spans {
				byTrace[sp.TraceID] = append(byTrace[sp.TraceID], sp)
			}
		}
	}
	for _, g := range groups {
		c := ExceptionCluster{
			Type: g.Type, Message: g.Message, Count: g.Count,
			FirstMs: g.FirstMs, LastMs: g.LastMs, Service: g.Service,
			Tool: g.Tool, TraceID: g.TraceID,
		}
		if g.TraceID != "" {
			if spans := byTrace[g.TraceID]; len(spans) > 0 {
				if sp := matchingErrorSpan(spans, g.Type, g.Message); sp != nil {
					c.SpanID, c.SpanName = sp.SpanID, sp.Name
					if sp.Service != "" {
						c.Service = sp.Service
					}
					if sp.ToolName != "" {
						c.Tool = sp.ToolName
					}
					if sp.Model != "" {
						c.Model = sp.Model
					}
					c.Attributes = pickAttrs(sp, 10)
					c.StackTrace = stackOf(sp)
				}
			}
		}
		out = append(out, c)
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Count > out[j].Count })
	return out
}

// pickAttrs keeps the attributes that usually explain a failure.
func pickAttrs(sp *model.Span, max int) map[string]string {
	attrs := sp.Attrs
	if len(attrs) == 0 {
		return nil
	}
	priority := []string{"error", "status_code", "http.status_code", "rpc.grpc.status_code",
		"tool", "model", "provider", "retry", "attempt", "input_tokens", "finish_reason"}
	out := map[string]string{}
	for _, k := range priority {
		if v, ok := attrs[k]; ok {
			if s := attrString(v); s != "" {
				out[k] = truncateStr(s, 120)
			}
		}
	}
	keys := make([]string, 0, len(attrs))
	for k := range attrs {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if len(out) >= max {
			break
		}
		if _, ok := out[k]; ok {
			continue
		}
		if strings.Contains(strings.ToLower(k), "key") || strings.Contains(strings.ToLower(k), "secret") {
			continue
		}
		if s := attrString(attrs[k]); s != "" {
			out[k] = truncateStr(s, 120)
		}
	}
	return out
}

// stackOf returns a stack trace if the span carries one.
func stackOf(sp *model.Span) string {
	for _, k := range []string{"error.stack", "exception.stacktrace", "stack", "stacktrace"} {
		if v, ok := sp.Attrs[k]; ok {
			if s := attrString(v); s != "" {
				return truncateStr(s, 4000)
			}
		}
	}
	return ""
}

// attrString renders an arbitrary attribute value for display.
func attrString(v any) string {
	switch t := v.(type) {
	case nil:
		return ""
	case string:
		return t
	case float64:
		return strconv.FormatFloat(t, 'f', -1, 64)
	case bool:
		if t {
			return "true"
		}
		return "false"
	default:
		b, _ := json.Marshal(t)
		return string(b)
	}
}
