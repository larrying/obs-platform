package api

import (
	"context"
	"net/http"
	"sort"
	"strings"

	"github.com/agentobs/obs-platform/server/internal/model"
	"github.com/agentobs/obs-platform/server/internal/store"
)

// Hotspot is one aggregated bottleneck (Dynatrace "Hotspots"): total exclusive
// time attributed to an operation/tool/model/service across sampled traces.
type Hotspot struct {
	Key     string  `json:"key"`
	Kind    string  `json:"kind"`
	SelfMs  int64   `json:"self_ms"`
	Count   int64   `json:"count"`
	AvgMs   float64 `json:"avg_ms"`
	MaxMs   int64   `json:"max_ms"`
	Errors  int64   `json:"errors"`
	Cost    float64 `json:"cost"`
	Share   float64 `json:"share"`
	Service string  `json:"service"`
}

func (s *Server) handleHotspots(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	limit := 120
	if v := r.URL.Query().Get("traces"); v != "" {
		if n := atoiSafe(v); n > 0 && n <= 500 {
			limit = n
		}
	}
	out, totalSelf := s.computeHotspots(r.Context(), f, limit)
	writeJSON(w, 200, map[string]any{
		"hotspots": out, "total_self_ms": totalSelf, "traces": limit,
	})
}

func (s *Server) computeHotspots(ctx context.Context, f store.Filter, sample int) (map[string][]Hotspot, int64) {
	// Sampling sorts traces by duration; keep the window bounded so the sort
	// stays inside the request budget on large datasets.
	if f.ToMs-f.FromMs > 30*60_000 {
		f.FromMs = f.ToMs - 30*60_000
	}
	// Prefer slow traces: that is where exclusive time concentrates.
	tf := f
	tf.OrderBy, tf.Desc, tf.Limit = "duration_ms", true, sample
	traces, _, err := s.st.ListTraces(ctx, tf)
	if err != nil || len(traces) == 0 {
		return map[string][]Hotspot{}, 0
	}
	ids := make([]string, 0, len(traces))
	for _, t := range traces {
		ids = append(ids, t.TraceID)
	}
	spans, err := s.st.SpansByTraceIDs(ctx, ids)
	if err != nil {
		return map[string][]Hotspot{}, 0
	}
	byTrace := map[string][]*model.Span{}
	for _, sp := range spans {
		byTrace[sp.TraceID] = append(byTrace[sp.TraceID], sp)
	}

	type agg struct {
		selfMs, count, errors int64
		maxMs                 int64
		cost                  float64
		service               string
	}
	groups := map[string]map[string]*agg{
		"operation": {}, "tool": {}, "model": {}, "service": {},
	}
	var totalSelf int64
	add := func(group, key, service string, self int64, sp *model.Span) {
		m := groups[group]
		a := m[key]
		if a == nil {
			a = &agg{service: service}
			m[key] = a
		}
		a.selfMs += self
		a.count++
		if sp.Status == model.StatusError {
			a.errors++
		}
		if self > a.maxMs {
			a.maxMs = self
		}
		a.cost += sp.CostUSD
		totalSelf += self
		// totalSelf is per group-add, so divide later; to keep it simple we
		// compute share against the "operation" sum below.
	}

	for tid, spans := range byTrace {
		_ = tid
		self, _, _ := model.ComputeTraceDetail(spans)
		for _, sp := range spans {
			st := self[sp.SpanID]
			if st <= 0 {
				continue
			}
			op := sp.Service + " · " + sp.Name
			add("operation", op, sp.Service, st, sp)
			if sp.ToolName != "" {
				add("tool", sp.ToolName, sp.Service, st, sp)
			}
			if sp.Model != "" {
				add("model", sp.Model, sp.Service, st, sp)
			}
			add("service", sp.Service, sp.Service, st, sp)
		}
	}
	// Only the operation grouping contributes to the denominator (spans are
	// counted once there).
	var opTotal int64
	for _, a := range groups["operation"] {
		opTotal += a.selfMs
	}
	out := map[string][]Hotspot{}
	for group, m := range groups {
		rows := make([]Hotspot, 0, len(m))
		for key, a := range m {
			h := Hotspot{
				Key: key, Kind: group, SelfMs: a.selfMs, Count: a.count,
				MaxMs: a.maxMs, Errors: a.errors, Cost: a.cost, Service: a.service,
			}
			if a.count > 0 {
				h.AvgMs = float64(a.selfMs) / float64(a.count)
			}
			if opTotal > 0 {
				h.Share = float64(a.selfMs) / float64(opTotal) * 100
			}
			rows = append(rows, h)
		}
		sort.Slice(rows, func(i, j int) bool { return rows[i].SelfMs > rows[j].SelfMs })
		if len(rows) > 15 {
			rows = rows[:15]
		}
		out[group] = rows
	}
	return out, opTotal
}

// Topology of service -> tool / service -> model calls (Smartscape-lite).
type TopoNode struct {
	ID     string  `json:"id"`
	Kind   string  `json:"kind"` // service|tool|model
	Count  int64   `json:"count"`
	Errors int64   `json:"errors"`
	Cost   float64 `json:"cost"`
	Rate   float64 `json:"rate"`
}

func (s *Server) handleTopology(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// The edge aggregation groups every tool/model span in the window; keep the
	// window recent so the page stays interactive on large datasets.
	if f.ToMs-f.FromMs > 30*60_000 {
		f.FromMs = f.ToMs - 30*60_000
	}
	edges, err := s.st.Edges(r.Context(), f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	nodes := map[string]*TopoNode{}
	upsert := func(id, kind string, e store.Edge) {
		n := nodes[id]
		if n == nil {
			n = &TopoNode{ID: id, Kind: kind}
			nodes[id] = n
		}
		n.Count += e.Count
		n.Errors += e.Errors
		n.Cost += e.Cost
	}
	for _, e := range edges {
		upsert(e.From, "service", e)
		upsert(e.To, e.Kind, e)
	}
	out := make([]TopoNode, 0, len(nodes))
	for _, n := range nodes {
		if n.Count > 0 {
			n.Rate = float64(n.Errors) / float64(n.Count) * 100
		}
		out = append(out, *n)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Count > out[j].Count })
	writeJSON(w, 200, map[string]any{"nodes": out, "edges": edges})
}

func atoiSafe(s string) int {
	n := 0
	for _, c := range s {
		if c < '0' || c > '9' {
			return n
		}
		n = n*10 + int(c-'0')
	}
	return n
}

var _ = strings.TrimSpace
