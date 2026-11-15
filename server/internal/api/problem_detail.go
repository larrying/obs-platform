package api

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"os"
	"sort"
	"strings"
	"time"

	"github.com/agentobs/obs-platform/server/internal/model"
	"github.com/agentobs/obs-platform/server/internal/store"
)

// ProblemContext is what the UI needs to drill from a problem into evidence:
// the window, the affected dimensions, sample traces and error clusters —
// all pre-filtered so the operator does not have to re-enter anything.
type ProblemContext struct {
	Problem   store.Problem         `json:"problem"`
	RootCause RootCause             `json:"root_cause"`
	Window    map[string]int64      `json:"window"`
	Series    []model.TimePoint     `json:"series"`
	Impact    []model.BreakdownRow  `json:"impact"`   // by service/model/tool
	Traces    []model.TraceSummary  `json:"traces"`
	Errors    []store.ErrorGroup    `json:"errors"`
	Exceptions []ExceptionCluster   `json:"exceptions"`
	Queries   map[string]string     `json:"queries"`  // ready-to-use drill filters
}

func (s *Server) handleProblemDetail(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	list, err := s.st.Problems(ctx, store.Filter{Status: ""})
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	var p *store.Problem
	for i := range list {
		if list[i].ID == id {
			p = &list[i]
			break
		}
	}
	if p == nil {
		writeErr(w, 404, "problem not found")
		return
	}
	writeJSON(w, 200, s.problemContext(ctx, p))
}

func (s *Server) problemContext(ctx context.Context, p *store.Problem) ProblemContext {
	if v, ok := s.respCache.Load("problemctx|" + p.ID); ok {
		if c := v.(cachedPayload); time.Since(c.at) < 8*time.Second {
			return c.body.(ProblemContext)
		}
	}
	pc := s.problemContextUncached(ctx, p)
	// Never cache a degraded build (deadline hit mid-way): the UI would show
	// "no impact" for the whole TTL.
	if ctx.Err() == nil {
		s.respCache.Store("problemctx|"+p.ID, cachedPayload{at: time.Now(), body: pc})
	}
	return pc
}

func (s *Server) problemContextUncached(ctx context.Context, p *store.Problem) ProblemContext {
	dbg := os.Getenv("AGENTOBS_DEBUG_TIMING") == "1"
	t0 := time.Now()
	mark := func(name string) {
		if dbg {
			log.Printf("problemContext %s: %dms", name, time.Since(t0).Milliseconds())
		}
	}
	// Dynatrace-style scope: the problem carries an affected entity + window.
	// Bound it: an auto-detected problem can stay open for days, and the drawer
	// only needs the recent state to be useful (older history is a click away).
	first := p.FirstMs
	if first < p.LastMs-3*3600_000 {
		first = p.LastMs - 3*3600_000
	}
	from := first - 5*60_000
	to := p.LastMs + 5*60_000
	// Never ask for the future: a window ending after "now" fails rollup
	// coverage and silently falls back to a raw scan (seconds per query).
	if now := time.Now().UnixMilli(); to > now {
		to = now
	}
	if from <= 0 {
		from = time.Now().Add(-time.Hour).UnixMilli()
	}
	if to <= from {
		to = from + 3600_000
	}
	f := store.Filter{FromMs: from, ToMs: to, Limit: 50}
	// Clustered problems carry a synthetic scope ("family:<hash>"); filtering by
	// it would match no spans and blank out the whole impact section.
	if p.Service != "" && p.Service != "all" && !strings.HasPrefix(p.Service, "family:") {
		f.Service = p.Service
	}

	series, _ := s.st.Series(ctx, f, 60_000)
	byService, _ := s.st.Breakdown(ctx, f, "service")
	byModel, _ := s.st.Breakdown(ctx, f, "model")
	byTool, _ := s.st.Breakdown(ctx, f, "tool")
	impact := append(append([]model.BreakdownRow{}, byService...), byModel...)
	impact = append(impact, byTool...)
	if len(impact) > 12 {
		impact = impact[:12]
	}

	// Error traces first, then the slowest ones.
	errF := f
	errF.Status = "error"
	errF.OrderBy, errF.Desc = "start_ms", true
	errTraces, _, _ := s.st.ListTraces(ctx, errF)
	slowF := f
	// Sorting by duration over a multi-hour window means scanning every trace;
	// the recent slowest traces are the useful sample anyway.
	if slowF.ToMs-slowF.FromMs > 30*60_000 {
		slowF.FromMs = slowF.ToMs - 30*60_000
	}
	slowF.OrderBy, slowF.Desc = "duration_ms", true
	slowTraces, _, _ := s.st.ListTraces(ctx, slowF)
	mark("traces")
	traces := append(errTraces, slowTraces...)
	seen := map[string]bool{}
	uniq := traces[:0]
	for _, t := range traces {
		if seen[t.TraceID] {
			continue
		}
		seen[t.TraceID] = true
		uniq = append(uniq, t)
		if len(uniq) >= 8 {
			break
		}
	}
	traces = uniq

	errs, _ := s.st.TopErrors(ctx, f, 6)
	mark("errors")

	q := map[string]string{
		"errors": "status:error",
		"slow":   "duration:>3000",
	}
	if f.Service != "" {
		q["errors"] = "service:" + f.Service + " status:error"
		q["slow"] = "service:" + f.Service + " duration:>3000"
	}

	// Always append the "last update" marker: stored events only carry "open".
	if strings.Contains(p.Events, "\"open\"") && !strings.Contains(p.Events, "\"update\"") && p.LastMs > p.FirstMs {
		var evs []store.ProblemEvent
		if err := json.Unmarshal([]byte(p.Events), &evs); err == nil {
			evs = append(evs, store.ProblemEvent{TsMs: p.LastMs, Kind: "update",
				Message: fmt.Sprintf("最近一次命中（累计 %d 次）", p.Count)})
			if b, err := json.Marshal(evs); err == nil {
				p.Events = string(b)
			}
		}
	}
	// Timeline is chronological in the UI; synthesized events are appended, so
	// normalise the order here (stable: equal timestamps keep append order).
	normalizeEvents := func() {
		var evs []store.ProblemEvent
		if err := json.Unmarshal([]byte(p.Events), &evs); err != nil || len(evs) < 2 {
			return
		}
		sort.SliceStable(evs, func(i, j int) bool { return evs[i].TsMs < evs[j].TsMs })
		if b, err := json.Marshal(evs); err == nil {
			p.Events = string(b)
		}
	}

	// Synthesize the timeline when the stored events are empty (older rows).
	if strings.TrimSpace(p.Events) == "" || p.Events == "[]" {
		evs := []store.ProblemEvent{{TsMs: p.FirstMs, Kind: "open", Message: p.Title}}
		if p.LastMs > p.FirstMs {
			evs = append(evs, store.ProblemEvent{TsMs: p.LastMs, Kind: "update",
				Message: fmt.Sprintf("最近一次命中（累计 %d 次）", p.Count)})
		}
		if p.ClosedMs > 0 {
			evs = append(evs, store.ProblemEvent{TsMs: p.ClosedMs, Kind: "recovery", Message: "自动关闭"})
		}
		if b, err := json.Marshal(evs); err == nil {
			p.Events = string(b)
		}
	}
	normalizeEvents()

	// Root-cause analysis uses a bounded window ending at the problem: a
	// 24h problem window would make the hotspot sampling both slow and noisy.
	rcf := f
	mark("pre-rootcause")
	rc := s.rootCause(ctx, rcf)
	mark("rootcause")
	return ProblemContext{
		Problem:   *p,
		RootCause: rc,
		Window:  map[string]int64{"from_ms": from, "to_ms": to},
		Series:  series,
		Impact:  impact,
		Traces:  traces,
		Errors:  errs,
		Exceptions: s.exceptionClusters(ctx, f, 12),
		Queries: q,
	}
}

// handleAlertContext gives the same drill-down for one alert.
func (s *Server) handleAlertContext(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	ctx := r.Context()
	alerts, err := s.st.Alerts(ctx, "all", 500)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	var a *store.Alert
	for i := range alerts {
		if alerts[i].ID == id {
			a = &alerts[i]
			break
		}
	}
	if a == nil {
		writeErr(w, 404, "alert not found")
		return
	}
	rules, _ := s.st.AlertRules(ctx, "")
	var rule *store.AlertRule
	for i := range rules {
		if rules[i].ID == a.RuleID {
			rule = &rules[i]
			break
		}
	}
	from := a.StartedMs - 10*60_000
	if from <= 0 {
		from = time.Now().Add(-time.Hour).UnixMilli()
	}
	to := time.Now().UnixMilli()
	if a.EndedMs > 0 && a.EndedMs < to {
		to = a.EndedMs + 5*60_000
	}
	f := store.Filter{FromMs: from, ToMs: to, Limit: 50}
	if rule != nil {
		f.Service = rule.Scope["service"]
		f.Model = rule.Scope["model"]
		f.Tool = rule.Scope["tool"]
	}
	series, _ := s.st.Series(ctx, f, 60_000)
	byService, _ := s.st.Breakdown(ctx, f, "service")
	slowF := f
	// Sorting by duration over a multi-hour window means scanning every trace;
	// the recent slowest traces are the useful sample anyway.
	if slowF.ToMs-slowF.FromMs > 30*60_000 {
		slowF.FromMs = slowF.ToMs - 30*60_000
	}
	slowF.OrderBy, slowF.Desc = "duration_ms", true
	traces, _, _ := s.st.ListTraces(ctx, slowF)
	if len(traces) > 8 {
		traces = traces[:8]
	}
	errs, _ := s.st.TopErrors(ctx, f, 6)
	q := "status:error"
	if f.Service != "" {
		q = "service:" + f.Service + " status:error"
	}
	// Related problems: same scope or overlapping window. This is the "alert →
	// problem → root cause" hop Dynatrace/Datadog both make one click.
	var related []store.Problem
	if probs, err := s.st.Problems(ctx, store.Filter{Status: ""}); err == nil {
		for _, p := range probs {
			if p.Status == "closed" && a.EndedMs > 0 && p.LastMs < a.StartedMs-3600_000 {
				continue
			}
			scopeMatch := (rule != nil && (p.Service == rule.Scope["service"] || rule.Scope["service"] == "")) ||
				p.RootEntity == "service:"+rule.Scope["service"]
			timeMatch := p.LastMs >= a.StartedMs-3600_000 && p.FirstMs <= time.Now().UnixMilli()
			if scopeMatch && timeMatch {
				related = append(related, p)
			}
			if len(related) >= 5 {
				break
			}
		}
	}
	writeJSON(w, 200, map[string]any{
		"alert": a, "rule": rule, "related_problems": related,
		"root_cause": s.rootCause(ctx, func() store.Filter {
			rcf := f
			if rcf.ToMs-rcf.FromMs > 3*3600_000 {
				rcf.FromMs = rcf.ToMs - 3*3600_000
			}
			return rcf
		}()),
		"window": map[string]int64{"from_ms": from, "to_ms": to},
		"series": series, "impact": byService, "traces": traces, "errors": errs,
		"queries": map[string]string{"errors": q},
	})
}
