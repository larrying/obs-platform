package api

import (
	"context"
	"encoding/csv"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/agentobs/obs-platform/server/internal/model"
	"github.com/agentobs/obs-platform/server/internal/store"
)

// handleAnalytics powers the explorer's "Analyze" / Top List view: group by one
// or two dimensions and rank by a chosen metric (Datadog Analytics parity).
func (s *Server) handleAnalytics(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	raw := r.URL.Query().Get("group_by")
	if raw == "" {
		raw = "service"
	}
	dims := strings.Split(raw, ",")
	metric := r.URL.Query().Get("metric")
	rows, err := s.st.Analytics(r.Context(), f, dims, metric)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if rows == nil {
		rows = []model.BreakdownRow{}
	}
	writeJSON(w, 200, map[string]any{"group_by": dims, "metric": metric, "rows": rows})
}

func (s *Server) handleSLO(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	target := 99.0
	if v := r.URL.Query().Get("target"); v != "" {
		if n, err := strconv.ParseFloat(v, 64); err == nil {
			target = n
		}
	}
	st, err := s.st.SLO(r.Context(), f, target)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, st)
}

// handleExport streams traces as CSV. Exports are audited (RBAC-sensitive).
func (s *Server) handleExport(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// Bound both rows and time: exporting a huge window must not pin a worker
	// (ClickHouse groups over raw spans for the trace list).
	f.Limit = 1000
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	traces, _, err := s.st.ListTraces(ctx, f)
	if err != nil {
		writeErr(w, http.StatusGatewayTimeout, "export timed out; narrow the time range")
		return
	}
	p := userOf(r)
	_ = s.st.AppendAudit(r.Context(), &store.AuditEntry{
		TsMs: time.Now().UnixMilli(), User: p.User, Role: p.Role,
		Action: "export", Target: "traces.csv",
		Detail: fmt.Sprintf("rows=%d query=%s", len(traces), r.URL.RawQuery), IP: clientIP(r),
	})
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="agentobs-traces.csv"`)
	cw := csv.NewWriter(w)
	defer cw.Flush()
	_ = cw.Write([]string{"trace_id", "start_time", "service", "agent", "name", "session_id",
		"user_id", "duration_ms", "span_count", "error_count", "input_tokens", "output_tokens",
		"cost_usd", "status", "models", "tools"})
	for _, t := range traces {
		_ = cw.Write([]string{
			t.TraceID, time.UnixMilli(t.StartMs).Format(time.RFC3339), t.Service, t.Agent,
			t.Name, t.SessionID, t.UserID, strconv.FormatInt(t.DurationMs, 10),
			strconv.FormatInt(t.SpanCount, 10), strconv.FormatInt(t.ErrorCount, 10),
			strconv.FormatInt(t.InputTokens, 10), strconv.FormatInt(t.OutputTokens, 10),
			fmt.Sprintf("%.6f", t.CostUSD), string(t.Status),
			strings.Join(t.Models, "|"), strings.Join(t.Tools, "|"),
		})
	}
}
