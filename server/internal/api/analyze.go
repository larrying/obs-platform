package api

import (
	"math"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/agentobs/obs-platform/server/internal/model"
	"github.com/agentobs/obs-platform/server/internal/store"
)

// DimDelta is one group-by value compared against the baseline window.
// This is the backend for "Analyze this spike" (Datadog) / multidimensional
// analysis (Dynatrace): it ranks dimensions by how much they explain the
// change, so the operator can narrow down with one click.
type DimDelta struct {
	Key          string  `json:"key"`
	Count        int64   `json:"count"`
	Errors       int64   `json:"errors"`
	ErrorRate    float64 `json:"error_rate"`
	P95          float64 `json:"p95"`
	Cost         float64 `json:"cost"`
	BaseCount    int64   `json:"base_count"`
	BaseErrRate  float64 `json:"base_error_rate"`
	BaseP95      float64 `json:"base_p95"`
	ErrDelta     float64 `json:"err_delta"`    // percentage points
	P95Delta     float64 `json:"p95_delta"`    // ms
	CostDelta    float64 `json:"cost_delta"`   // USD
	Impact       float64 `json:"impact"`       // ranking score
	NewGroup     bool    `json:"new_group"`
	Suggestion   string  `json:"suggestion"`
}

type DimResult struct {
	Field string     `json:"field"`
	Rows  []DimDelta `json:"rows"`
}

// handleAnalyze compares a window against the immediately preceding window and
// returns ranked contributors per dimension plus concrete filter suggestions.
func (s *Server) handleAnalyze(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	ctx := r.Context()
	span := f.ToMs - f.FromMs
	if span <= 0 {
		span = 3600_000
	}
	base := f
	base.ToMs = f.FromMs
	base.FromMs = f.FromMs - span

	cur, err := s.st.Overview(ctx, f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	prev, _ := s.st.Overview(ctx, base)

	fields := []string{"service", "model", "tool", "status", "kind", "provider"}
	// Respect a group_by override from the UI.
	if gb := r.URL.Query().Get("group_by"); gb != "" {
		fields = strings.Split(gb, ",")
	}

	out := make([]DimResult, 0, len(fields))
	suggestions := make([]map[string]string, 0, 8)
	for _, field := range fields {
		rows, err := s.st.Breakdown(ctx, f, field)
		if err != nil {
			continue
		}
		baseRows, _ := s.st.Breakdown(ctx, base, field)
		baseIdx := map[string]model.BreakdownRow{}
		for _, b := range baseRows {
			baseIdx[b.Key] = b
		}
		seen := map[string]bool{}
		deltas := make([]DimDelta, 0, len(rows))
		for _, row := range rows {
			seen[row.Key] = true
			b := baseIdx[row.Key]
			d := compareRows(row, b)
			d.Suggestion = suggest(field, row, b, d)
			if d.Suggestion != "" && len(suggestions) < 8 {
				suggestions = append(suggestions, map[string]string{
					"field": field, "key": row.Key, "reason": d.Suggestion,
					"filter": field + ":" + row.Key,
				})
			}
			deltas = append(deltas, d)
		}
		// Groups that disappeared in the current window are also interesting
		// (e.g. a model stopped being called).
		for _, b := range baseRows {
			if seen[b.Key] {
				continue
			}
			d := compareRows(model.BreakdownRow{Key: b.Key}, b)
			deltas = append(deltas, d)
		}
		sort.SliceStable(deltas, func(i, j int) bool { return deltas[i].Impact > deltas[j].Impact })
		if len(deltas) > 8 {
			deltas = deltas[:8]
		}
		out = append(out, DimResult{Field: field, Rows: deltas})
	}

	writeJSON(w, 200, map[string]any{
		"window":      map[string]int64{"from_ms": f.FromMs, "to_ms": f.ToMs},
		"baseline":    map[string]int64{"from_ms": base.FromMs, "to_ms": base.ToMs},
		"current":     cur,
		"previous":    prev,
		"dims":        out,
		"suggestions": suggestions,
	})
}

func compareRows(cur, base model.BreakdownRow) DimDelta {
	d := DimDelta{
		Key: cur.Key, Count: cur.Count, Errors: cur.Errors, P95: cur.P95, Cost: cur.CostUSD,
		BaseCount: base.Count, BaseP95: base.P95,
	}
	if cur.Count > 0 {
		d.ErrorRate = float64(cur.Errors) / float64(cur.Count) * 100
	}
	if base.Count > 0 {
		d.BaseErrRate = float64(base.Errors) / float64(base.Count) * 100
	}
	d.ErrDelta = d.ErrorRate - d.BaseErrRate
	d.P95Delta = d.P95 - d.BaseP95
	d.CostDelta = d.Cost - base.CostUSD
	d.NewGroup = base.Count == 0 && cur.Count > 0

	// Impact: error-rate swings dominate, then latency, then cost spikes.
	impact := math.Abs(d.ErrDelta)*3 + math.Abs(d.P95Delta)/500
	if d.BaseP95 > 0 && d.P95 > d.BaseP95*2 {
		impact += 4
	}
	if d.NewGroup && cur.Count > 5 {
		impact += 2
	}
	d.Impact = math.Round(impact*100) / 100
	return d
}

func suggest(field string, cur, base model.BreakdownRow, d DimDelta) string {
	switch {
	case cur.Count >= 10 && d.ErrorRate >= 25:
		return "错误率偏高，建议只看该维度"
	case d.BaseCount >= 10 && d.ErrDelta >= 10:
		return "错误率较上一周期上升，优先排查"
	case d.BaseP95 > 0 && d.P95 >= d.BaseP95*2 && d.P95 > 500:
		return "延迟较上一周期翻倍"
	case d.NewGroup && cur.Count >= 10:
		return "上一周期不存在，新增来源"
	}
	return ""
}

// handleTopErrors groups failures by type + message prefix (Datadog error
// tracking / Dynatrace failure hotspots).
func (s *Server) handleTopErrors(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	rows, err := s.st.TopErrors(r.Context(), f, 10)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if rows == nil {
		rows = []store.ErrorGroup{}
	}
	writeJSON(w, 200, map[string]any{"errors": rows, "from_ms": f.FromMs, "to_ms": f.ToMs})
}

var _ = time.Now
