package api

import (
	"context"
	"encoding/csv"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"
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

// handleDashboards lists/saves/deletes saved dashboards. Widget data is fetched
// by the client from /series and /analytics so numbers stay identical to the
// explorers (a dashboard that disagrees with the trace list is worse than none).
func (s *Server) handleDashboards(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeJSON(w, 200, map[string]any{"dashboards": []any{}})
		return
	}
	switch r.Method {
	case http.MethodPost:
		var body control.Dashboard
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if strings.TrimSpace(body.Name) == "" {
			writeErr(w, 400, "name is required")
			return
		}
		saved, err := s.ctl.SaveDashboard(r.Context(), body)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"dashboard": saved})
	case http.MethodDelete:
		if err := s.ctl.DeleteDashboard(r.Context(), r.URL.Query().Get("id")); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	default:
		list, err := s.ctl.ListDashboards(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"dashboards": list})
	}
}

// handleSLOs lists/creates/deletes named SLOs and returns live status, error
// budget and multi-window burn rate (Datadog's SLO overview page).
func (s *Server) handleSLOs(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeJSON(w, 200, map[string]any{"slos": []any{}})
		return
	}
	switch r.Method {
	case http.MethodPost:
		var body control.SLO
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if strings.TrimSpace(body.Name) == "" {
			writeErr(w, 400, "name is required")
			return
		}
		if body.Target >= 100 || body.Target <= 0 {
			writeErr(w, 400, "target 必须小于 100%")
			return
		}
		body.Enabled = true
		saved, err := s.ctl.SaveSLO(r.Context(), body)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"slo": saved})
	case http.MethodDelete:
		if err := s.ctl.DeleteSLO(r.Context(), r.URL.Query().Get("id")); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	default:
		list, err := s.ctl.ListSLOs(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		type sloStatus struct {
			control.SLO
			Status       string            `json:"status"`
			Availability float64           `json:"availability"`
			Requests     int64             `json:"requests"`
			Errors       int64             `json:"errors"`
			BudgetLeft   float64           `json:"budget_left_pct"`
			Burn1h       float64           `json:"burn_1h"`
			Burn6h       float64           `json:"burn_6h"`
			Burn1d       float64           `json:"burn_1d"`
			Series       []model.TimePoint `json:"series"`
		}
		out := make([]sloStatus, 0, len(list))
		now := time.Now().UnixMilli()
		for _, x := range list {
			st := sloStatus{SLO: x}
			f := store.Filter{Tenant: x.Tenant, Service: x.Service,
				FromMs: now - int64(x.WindowDays)*86400_000, ToMs: now}
			if x.Query != "" {
				if parsed, err := query.Parse(x.Query, f); err == nil {
					f = parsed
				}
			}
			if slo, err := s.st.SLO(r.Context(), f, x.Target); err == nil {
				st.Availability, st.Requests, st.Errors = slo.Availability, slo.Requests, slo.Errors
				st.BudgetLeft = slo.BudgetLeftPct
			}
			// 多窗口燃烧率：错误率 ÷ 允许错误率（>1 表示预算以 N 倍速度消耗）
			burn := func(ms int64) float64 {
				bf := f
				bf.FromMs, bf.ToMs = now-ms, now
				o, err := s.st.Overview(r.Context(), bf)
				allowed := 100 - x.Target
				if err != nil || o.Traces == 0 || allowed <= 0 {
					return 0
				}
				return o.ErrorRate / allowed
			}
			st.Burn1h, st.Burn6h, st.Burn1d = burn(3600_000), burn(6*3600_000), burn(86400_000)
			switch {
			case st.Requests == 0:
				st.Status = "nodata"
			case st.BudgetLeft <= 0:
				st.Status = "breached"
			case st.BudgetLeft < 25 || st.Burn1h > 2:
				st.Status = "warning"
			default:
				st.Status = "ok"
			}
			if pts, err := s.st.Series(r.Context(), f, 300_000); err == nil {
				if len(pts) > 90 {
					pts = pts[len(pts)-90:]
				}
				st.Series = pts
			}
			out = append(out, st)
		}
		writeJSON(w, 200, map[string]any{"slos": out})
	}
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
	w.Header().Set("Content-Disposition", `attachment; filename="obs-traces.csv"`)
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
