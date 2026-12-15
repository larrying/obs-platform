package api

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// Hypothesis is one ranked explanation of a symptom.
type Hypothesis struct {
	Rank       int            `json:"rank"`
	Kind       string         `json:"kind"`
	Title      string         `json:"title"`
	Detail     string         `json:"detail"`
	Confidence float64        `json:"confidence"`
	Evidence   map[string]any `json:"evidence"`
	Query      string         `json:"query"`
	TraceID    string         `json:"trace_id"`
	SpanID     string         `json:"span_id"`
}

// RootCause is the automatic diagnosis for a window (problem or alert).
type RootCause struct {
	FromMs     int64                `json:"from_ms"`
	ToMs       int64                `json:"to_ms"`
	Symptom    string               `json:"symptom"`
	Category   string               `json:"category"`
	Severity   string               `json:"severity"`
	Summary    string               `json:"summary"`
	RootEntity *EntityRef           `json:"root_entity"`
	Path       []PathNode           `json:"path"`
	Impact     []ImpactedEntityView `json:"impact"`
	Baseline   *BaselineSeries      `json:"baseline"`
	Requests   int64                `json:"requests"`
	Errors     int64                `json:"errors"`
	Hypotheses []Hypothesis         `json:"hypotheses"`
	FirstBad   *FirstBad            `json:"first_bad"`
	Drills     []Drill              `json:"drills"`
}

type FirstBad struct {
	TraceID   string `json:"trace_id"`
	SpanID    string `json:"span_id"`
	StartMs   int64  `json:"start_ms"`
	ErrorType string `json:"error_type"`
	Service   string `json:"service"`
}

type Drill struct {
	Label string `json:"label"`
	Query string `json:"query"`
}

// handleRootCause exposes the diagnosis engine for an arbitrary window.
func (s *Server) handleRootCause(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, s.rootCause(r.Context(), f))
}

// rootCause compares the window with the previous equal window and ranks the
// concrete subjects (error type / tool / operation / model) that explain the
// change. No ML: every score is traceable back to counts.
func (s *Server) rootCause(ctx context.Context, f store.Filter) RootCause {
	if now := time.Now().UnixMilli(); f.ToMs > now {
		f.ToMs = now
	}
	key := fmt.Sprintf("%d|%d|%s|%s|%s", f.FromMs, f.ToMs, f.Service, f.Tool, f.Status)
	if v, ok := s.rcCache.Load(key); ok {
		if c := v.(cachedRootCause); time.Since(c.at) < 20*time.Second {
			return c.rc
		}
	}
	rc := s.rootCauseUncached(ctx, f)
	// Never cache a degraded result (deadline hit mid-way): it would be served
	// to the UI as "no impact" and hide the real diagnosis for the TTL.
	if len(rc.Impact) > 0 || rc.Symptom != "unknown" {
		s.rcCache.Store(key, cachedRootCause{at: time.Now(), rc: rc})
	}
	return rc
}

func (s *Server) rootCauseUncached(ctx context.Context, f store.Filter) RootCause {
	span := f.ToMs - f.FromMs
	if span <= 0 {
		span = 3600_000
	}
	base := f
	base.ToMs = f.FromMs
	base.FromMs = f.FromMs - span

	cur, errCurOv := s.st.Overview(ctx, f)
	prev, errPrevOv := s.st.Overview(ctx, base)
	rc := RootCause{FromMs: f.FromMs, ToMs: f.ToMs,
		Path: []PathNode{}, Impact: []ImpactedEntityView{}, Hypotheses: []Hypothesis{}, Drills: []Drill{}}
	if errCurOv != nil || cur == nil {
		// Minimize damage: still rank error families and degraded tools below.
		rc.Symptom = "unknown"
		rc.Summary = "指标聚合超时，仅基于错误聚类与工具/模型拆分给出候选"
		cur = &model.Overview{}
	}
	if errPrevOv != nil || prev == nil {
		prev = &model.Overview{}
	}

	// ── symptom ────────────────────────────────────────────────────────────
	dErr := cur.ErrorRate - prev.ErrorRate
	dP95 := cur.P95 - prev.P95
	switch {
	case dErr >= 2 && cur.ErrorRate >= 5:
		rc.Symptom = "error_rate"
		rc.Summary = fmt.Sprintf("错误率 %.1f%%（上周期 %.1f%%，+%.1fpp），%d/%d 条链路失败",
			cur.ErrorRate, prev.ErrorRate, dErr, cur.Errors, cur.Traces)
	case dP95 > 0 && prev.P95 > 0 && dP95 > prev.P95*0.5:
		rc.Symptom = "latency"
		rc.Summary = fmt.Sprintf("P95 %.0fms（上周期 %.0fms，+%.0fms）", cur.P95, prev.P95, dP95)
	case cur.CostUSD > prev.CostUSD*1.5 && cur.CostUSD-prev.CostUSD > 0.5:
		rc.Symptom = "cost"
		rc.Summary = fmt.Sprintf("成本 %.2f USD（上周期 %.2f USD）", cur.CostUSD, prev.CostUSD)
	default:
		rc.Symptom = "error_rate"
		rc.Summary = fmt.Sprintf("错误率 %.1f%%（%d/%d 失败），P95 %.0fms", cur.ErrorRate, cur.Errors, cur.Traces, cur.P95)
	}

	// ── error families (type + message prefix) ─────────────────────────────
	errCur, _ := s.st.TopErrors(ctx, f, 8)
	errPrev, _ := s.st.TopErrors(ctx, base, 8)
	prevErr := map[string]int64{}
	for _, e := range errPrev {
		prevErr[e.Type+"|"+e.Message] = e.Count
	}
	var totalExcess int64
	type errScore struct {
		g      store.ErrorGroup
		excess int64
		score  float64
	}
	var errs []errScore
	for _, e := range errCur {
		excess := e.Count - prevErr[e.Type+"|"+e.Message]
		if excess < 0 {
			excess = 0
		}
		totalExcess += excess
		errs = append(errs, errScore{g: e, excess: excess})
	}
	for i := range errs {
		if totalExcess > 0 {
			errs[i].score = float64(errs[i].excess) / float64(totalExcess)
		}
	}
	// Rank by excess first; when both windows look the same (steady-state
	// failures) fall back to absolute share so the dominant error still shows.
	sort.SliceStable(errs, func(i, j int) bool {
		if errs[i].excess != errs[j].excess {
			return errs[i].excess > errs[j].excess
		}
		return errs[i].g.Count > errs[j].g.Count
	})

	var hyps []Hypothesis
	for _, e := range errs {
		if e.g.Count == 0 {
			continue
		}
		share := 0.0
		denom := cur.SpanErrors
		if denom <= 0 {
			denom = cur.Errors
		}
		if denom > 0 {
			share = math.Min(100, float64(e.g.Count)/float64(denom)*100)
		}
		deltaText := ""
		if e.excess > 0 {
			deltaText = fmt.Sprintf("，较上周期 +%d", e.excess)
		}
		h := Hypothesis{
			Kind:  "error_family",
			Title: fmt.Sprintf("%s：%s", e.g.Type, truncateStr(e.g.Message, 60)),
			Detail: fmt.Sprintf("窗口内 %d 次失败 span（占失败 span 的 %.0f%%）%s；服务 %s%s",
				e.g.Count, share, deltaText, e.g.Service, toolSuffix(e.g.Tool)),
			Confidence: clamp01(0.45 + math.Max(e.score, share/100)*0.5),
			Evidence: map[string]any{
				"type": e.g.Type, "message": e.g.Message, "count": e.g.Count,
				"baseline_count": prevErr[e.g.Type+"|"+e.g.Message], "share_pct": round1(share),
				"service": e.g.Service, "tool": e.g.Tool, "cost_usd": e.g.CostUSD,
			},
			Query:   "status:error",
			TraceID: e.g.TraceID,
		}
		// pinpoint the failing span inside the sample trace
		if e.g.TraceID != "" {
			if d, err := s.st.GetTrace(ctx, "", e.g.TraceID); err == nil {
				if sp := matchingErrorSpan(d.Spans, e.g.Type, e.g.Message); sp != nil {
					h.SpanID = sp.SpanID
					if sp.ToolName != "" {
						h.Query = "status:error tool:" + sp.ToolName
					} else if sp.Service != "" {
						h.Query = "status:error service:" + sp.Service
					}
				}
			}
		}
		hyps = append(hyps, h)
		if len(hyps) >= 3 {
			break
		}
	}

	// ── causal graph + impact table ────────────────────────────────────────
	// Sampling sorts traces by duration; keep that window small (recent
	// behaviour is what matters) or the sort dominates the request.
	gf := f
	if gf.ToMs-gf.FromMs > 30*60_000 {
		gf.FromMs = gf.ToMs - 30*60_000
	}
	gf.Limit = 150
	g := s.buildCausalGraph(ctx, gf, 150)
	rc.Impact = s.impactTable(ctx, f, base, g, EntityRef{})
	if rc.Impact == nil {
		rc.Impact = []ImpactedEntityView{}
	}

	// Pick the root entity: an anomalous leaf (tool/model) explains the symptom
	// directly; otherwise the service with the largest anomaly share.
	root := EntityRef{}
	var bestLeaf, bestSvc *ImpactedEntityView
	for i := range rc.Impact {
		e := &rc.Impact[i]
		if e.Type == "tool" || e.Type == "model" {
			if bestLeaf == nil || e.Share > bestLeaf.Share {
				bestLeaf = e
			}
		}
		if e.Type == "service" {
			if bestSvc == nil || e.Share > bestSvc.Share {
				bestSvc = e
			}
		}
	}
	if bestLeaf != nil && bestLeaf.Share >= 20 {
		root = EntityRef{Type: bestLeaf.Type, Name: bestLeaf.Name}
		bestLeaf.IsRoot = true
		if bestSvc != nil {
			bestSvc.IsRoot = false
		}
	} else if bestSvc != nil {
		root = EntityRef{Type: bestSvc.Type, Name: bestSvc.Name}
		bestSvc.IsRoot = true
	}
	if root.Name != "" {
		rc.RootEntity = &root
		// The entry point is the busiest service that is not the root itself.
		entry := root
		if root.Type != "service" {
			bestEntry := ""
			bestCount := int64(0)
			for _, e := range rc.Impact {
				if e.Type == "service" && e.Requests > bestCount {
					bestEntry, bestCount = e.Name, e.Requests
				}
			}
			if bestEntry != "" {
				entry = EntityRef{Type: "service", Name: bestEntry}
			}
		}
		rc.Path = g.pathToRoot(entry, root)
	}

	// ── evidence with baseline band ────────────────────────────────────────
	rc.Baseline = s.baselineSeries(ctx, f, base)

	// ── first bad occurrence ───────────────────────────────────────────────
	if len(errs) > 0 && errs[0].g.TraceID != "" {
		fb := &FirstBad{TraceID: errs[0].g.TraceID, StartMs: errs[0].g.FirstMs,
			ErrorType: errs[0].g.Type, Service: errs[0].g.Service}
		if d, err := s.st.GetTrace(ctx, "", errs[0].g.TraceID); err == nil {
			if sp := matchingErrorSpan(d.Spans, errs[0].g.Type, errs[0].g.Message); sp != nil {
				fb.SpanID = sp.SpanID
			}
		}
		rc.FirstBad = fb
	}

	// ── tool degradation ───────────────────────────────────────────────────
	toolsCur, _ := s.st.Breakdown(ctx, f, "tool")
	toolsPrev, _ := s.st.Breakdown(ctx, base, "tool")
	prevTool := map[string]model.BreakdownRow{}
	for _, t := range toolsPrev {
		prevTool[t.Key] = t
	}
	var toolHyps []Hypothesis
	for _, t := range toolsCur {
		if t.Count < 10 {
			continue
		}
		p := prevTool[t.Key]
		rate := float64(t.Errors) / float64(t.Count) * 100
		baseRate := 0.0
		if p.Count > 0 {
			baseRate = float64(p.Errors) / float64(p.Count) * 100
		}
		delta := rate - baseRate
		latencyDelta := t.P95 - p.P95
		if delta < 5 && (p.P95 == 0 || latencyDelta < p.P95) {
			continue
		}
		kind, title, detail, conf := "tool_failure", "", "", 0.5
		if delta >= 5 {
			title = fmt.Sprintf("工具 %s 失败率 %.0f%%（上周期 %.0f%%）", t.Key, rate, baseRate)
			detail = fmt.Sprintf("%d 次调用 / %d 次失败；P95 %.0fms", t.Count, t.Errors, t.P95)
			conf = clamp01(0.5 + delta/40)
		} else {
			kind = "tool_latency"
			title = fmt.Sprintf("工具 %s 变慢：P95 %.0fms（上周期 %.0fms）", t.Key, t.P95, p.P95)
			detail = fmt.Sprintf("%d 次调用；平均 %.0fms", t.Count, t.AvgMs)
			conf = clamp01(0.45 + latencyDelta/5000)
		}
		toolHyps = append(toolHyps, Hypothesis{
			Kind: kind, Title: title, Detail: detail, Confidence: conf,
			Evidence: map[string]any{"tool": t.Key, "count": t.Count, "errors": t.Errors,
				"error_rate_pct": round1(rate), "baseline_rate_pct": round1(baseRate),
				"p95_ms": t.P95, "baseline_p95_ms": p.P95},
			Query: "tool:" + t.Key,
		})
	}
	sort.SliceStable(toolHyps, func(i, j int) bool { return toolHyps[i].Confidence > toolHyps[j].Confidence })
	if len(toolHyps) > 2 {
		toolHyps = toolHyps[:2]
	}
	hyps = append(hyps, toolHyps...)

	// ── model degradation ──────────────────────────────────────────────────
	modelsCur, _ := s.st.Breakdown(ctx, f, "model")
	modelsPrev, _ := s.st.Breakdown(ctx, base, "model")
	prevModel := map[string]model.BreakdownRow{}
	for _, m := range modelsPrev {
		prevModel[m.Key] = m
	}
	var modelHyps []Hypothesis
	for _, m := range modelsCur {
		if m.Count < 10 || m.P95 < 1000 {
			continue
		}
		p := prevModel[m.Key]
		if p.P95 > 0 && m.P95 < p.P95*1.5 {
			continue
		}
		modelHyps = append(modelHyps, Hypothesis{
			Kind:       "model_latency",
			Title:      fmt.Sprintf("模型 %s 变慢：P95 %.1fs（上周期 %.1fs）", m.Key, m.P95/1000, p.P95/1000),
			Detail:     fmt.Sprintf("%d 次调用；平均 %.1fs；成本 %.2f USD", m.Count, m.AvgMs/1000, m.CostUSD),
			Confidence: clamp01(0.4 + (m.P95-p.P95)/10000),
			Evidence: map[string]any{"model": m.Key, "p95_ms": m.P95, "baseline_p95_ms": p.P95,
				"count": m.Count, "cost_usd": m.CostUSD},
			Query: "model:" + m.Key,
		})
	}
	sort.SliceStable(modelHyps, func(i, j int) bool { return modelHyps[i].Confidence > modelHyps[j].Confidence })
	if len(modelHyps) > 1 {
		modelHyps = modelHyps[:1]
	}
	hyps = append(hyps, modelHyps...)

	// Operation-level (self time) detail lives on the trace/hotspot pages; the
	// problem view stays at entity granularity to keep the diagnosis fast.

	// rank + renumber
	sort.SliceStable(hyps, func(i, j int) bool { return hyps[i].Confidence > hyps[j].Confidence })
	if len(hyps) > 5 {
		hyps = hyps[:5]
	}
	for i := range hyps {
		hyps[i].Rank = i + 1
	}
	rc.Requests = cur.Traces
	rc.Errors = cur.Errors
	if hyps == nil {
		hyps = []Hypothesis{}
	}
	rc.Hypotheses = hyps
	rc.Category = map[string]string{"error_rate": "errors", "latency": "slowdowns",
		"cost": "resource", "unknown": "errors"}[rc.Symptom]
	if rc.Category == "" {
		rc.Category = "errors"
	}
	rc.Severity = "warning"
	if cur.ErrorRate >= 15 || (prev.P95 > 0 && cur.P95 > prev.P95*2) {
		rc.Severity = "critical"
	}
	rc.Drills = []Drill{
		{Label: "错误链路", Query: "status:error"},
		{Label: "慢链路 >3s", Query: "duration:>3000"},
		{Label: "工具错误", Query: "kind:tool status:error"},
	}
	return rc
}

// matchingErrorSpan finds the failing leaf span that carries a given error.
func matchingErrorSpan(spans []*model.Span, typ, msg string) *model.Span {
	prefix := truncateStr(msg, 24)
	var exact, loose []*model.Span
	for _, s := range spans {
		if s.Status != model.StatusError {
			continue
		}
		hasErrChild := false
		for _, c := range spans {
			if c.ParentID == s.SpanID && c.Status == model.StatusError {
				hasErrChild = true
				break
			}
		}
		if hasErrChild {
			continue
		}
		if s.ErrorType == typ {
			exact = append(exact, s)
		} else if msg != "" && strings.Contains(s.ErrorMsg, strings.TrimSuffix(prefix, "…")) {
			loose = append(loose, s)
		}
	}
	pick := exact
	if len(pick) == 0 {
		pick = loose
	}
	if len(pick) == 0 {
		return firstErrorSpan(spans)
	}
	sort.SliceStable(pick, func(i, j int) bool { return pick[i].StartMs < pick[j].StartMs })
	return pick[0]
}

func opQuery(key string) string {
	if i := strings.Index(key, " · "); i > 0 {
		return "service:" + key[:i]
	}
	return "duration:>1000"
}

// firstErrorSpan returns the deepest error span (no failing children) — the
// closest thing to a root cause inside one trace.
func firstErrorSpan(spans []*model.Span) *model.Span {
	byID := map[string]*model.Span{}
	for _, s := range spans {
		byID[s.SpanID] = s
	}
	var candidates []*model.Span
	for _, s := range spans {
		if s.Status != model.StatusError {
			continue
		}
		hasErrChild := false
		for _, c := range spans {
			if c.ParentID == s.SpanID && c.Status == model.StatusError {
				hasErrChild = true
				break
			}
		}
		if !hasErrChild {
			candidates = append(candidates, s)
		}
	}
	if len(candidates) == 0 {
		return nil
	}
	// earliest failing leaf wins
	sort.SliceStable(candidates, func(i, j int) bool { return candidates[i].StartMs < candidates[j].StartMs })
	return candidates[0]
}

func clamp01(v float64) float64 {
	if v < 0.05 {
		return 0.05
	}
	if v > 0.98 {
		return 0.98
	}
	return round2(v)
}
func round1(v float64) float64 { return float64(int(v*10+0.5)) / 10 }
func round2(v float64) float64 { return float64(int(v*100+0.5)) / 100 }
func truncateStr(s string, n int) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
func toolSuffix(tool string) string {
	if tool == "" {
		return ""
	}
	return " · 工具 " + tool
}
func msStr(v int64) string {
	if v >= 60000 {
		return fmt.Sprintf("%.1fm", float64(v)/60000)
	}
	if v >= 1000 {
		return fmt.Sprintf("%.1fs", float64(v)/1000)
	}
	return fmt.Sprintf("%dms", v)
}

// baselineSeries returns the metric that best explains the symptom together
// with its previous-window baseline (Dynatrace draws this as a band).
func (s *Server) baselineSeries(ctx context.Context, f, base store.Filter) *BaselineSeries {
	step := int64(60_000)
	if f.ToMs-f.FromMs > 6*3600_000 {
		step = 300_000
	}
	cur, err := s.st.Series(ctx, f, step)
	if err != nil || len(cur) == 0 {
		return nil
	}
	prev, _ := s.st.Series(ctx, base, step)
	bs := &BaselineSeries{Metric: "errors"}
	// Align the baseline by offset so both series share the same x axis.
	off := f.FromMs - base.FromMs
	prevAt := map[int64]float64{}
	for _, p := range prev {
		prevAt[p.TsMs+off] = float64(p.Errors)
	}
	for _, p := range cur {
		bs.Current = append(bs.Current, TimePointJ{Ts: p.TsMs, V: float64(p.Errors)})
		v, ok := prevAt[p.TsMs]
		if !ok {
			v = 0
		}
		bs.Baseline = append(bs.Baseline, TimePointJ{Ts: p.TsMs, V: v})
		// Simple learned band: baseline ± 50% (min width 1) marks normal range.
		low, high := v*0.5-1, v*1.5+1
		if low < 0 {
			low = 0
		}
		bs.BandLow = append(bs.BandLow, TimePointJ{Ts: p.TsMs, V: low})
		bs.BandHigh = append(bs.BandHigh, TimePointJ{Ts: p.TsMs, V: high})
	}
	return bs
}
