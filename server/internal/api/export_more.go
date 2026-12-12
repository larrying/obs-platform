package api

import (
	"context"
	"encoding/csv"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// GET /api/v1/export/sessions.csv —— 会话分析导出（图 4 的"导出"按钮）。
func (s *Server) handleExportSessions(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	f.Limit = 1000
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	rows, _, err := s.st.ListSessions(ctx, f)
	if err != nil {
		writeErr(w, http.StatusGatewayTimeout, "导出超时：请缩小时间范围")
		return
	}
	s.auditExport(r, "sessions.csv", len(rows))
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="obs-sessions.csv"`)
	cw := csv.NewWriter(w)
	defer cw.Flush()
	_ = cw.Write([]string{"session_id", "type", "status", "user_id", "agent", "start_time", "end_time",
		"duration_ms", "turns", "traces", "error_count", "input_tokens", "output_tokens", "cost_usd"})
	for _, x := range rows {
		_ = cw.Write([]string{
			x.SessionID, x.Type, x.Status, x.UserID, x.Agent,
			time.UnixMilli(x.StartMs).Format(time.RFC3339), time.UnixMilli(x.EndMs).Format(time.RFC3339),
			strconv.FormatInt(x.EndMs-x.StartMs, 10), strconv.FormatInt(x.Turns, 10),
			strconv.FormatInt(x.Traces, 10), strconv.FormatInt(x.ErrorCount, 10),
			strconv.FormatInt(x.InputTokens, 10), strconv.FormatInt(x.OutputTokens, 10),
			fmt.Sprintf("%.6f", x.CostUSD),
		})
	}
}

// GET /api/v1/export/models.csv —— 模型调用统计导出（图 6 的统计表）。
func (s *Server) handleExportModels(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 20*time.Second)
	defer cancel()
	rows, err := s.st.Breakdown(ctx, f, "model")
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	s.auditExport(r, "models.csv", len(rows))
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="obs-models.csv"`)
	cw := csv.NewWriter(w)
	defer cw.Flush()
	_ = cw.Write([]string{"model", "calls", "errors", "success_rate", "avg_ms", "p95_ms",
		"tokens_in", "tokens_out", "tokens", "cost_usd"})
	for _, x := range rows {
		rate := ""
		if x.Count > 0 {
			rate = fmt.Sprintf("%.2f", float64(x.Count-x.Errors)/float64(x.Count)*100)
		}
		_ = cw.Write([]string{
			x.Key, strconv.FormatInt(x.Count, 10), strconv.FormatInt(x.Errors, 10), rate,
			fmt.Sprintf("%.0f", x.AvgMs), fmt.Sprintf("%.0f", x.P95),
			strconv.FormatInt(x.TokensIn, 10), strconv.FormatInt(x.TokensOut, 10),
			strconv.FormatInt(x.Tokens, 10), fmt.Sprintf("%.6f", x.CostUSD),
		})
	}
}

// auditExport 记一条审计（导出是可回溯的动作）。
func (s *Server) auditExport(r *http.Request, target string, rows int) {
	p := userOf(r)
	_ = s.st.AppendAudit(r.Context(), &store.AuditEntry{
		TsMs: time.Now().UnixMilli(), User: p.User, Role: p.Role,
		Action: "export", Target: target,
		Detail: fmt.Sprintf("rows=%d query=%s", rows, strings.TrimSpace(r.URL.RawQuery)), IP: clientIP(r),
	})
}
