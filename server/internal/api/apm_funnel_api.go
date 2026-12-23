package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func newAPMID(prefix string) string {
	b := make([]byte, 8)
	_, _ = rand.Read(b)
	return prefix + "_" + hex.EncodeToString(b)
}

func funnelStepDSL(st store.FunnelStep) string {
	parts := make([]string, 0, 6)
	quote := func(v string) string {
		v = strings.TrimSpace(v)
		if v == "" {
			return `""`
		}
		if strings.ContainsAny(v, " \t\"'()") {
			return `"` + strings.ReplaceAll(v, `"`, `\"`) + `"`
		}
		return v
	}
	if strings.TrimSpace(st.ServiceName) != "" {
		parts = append(parts, "service:"+quote(st.ServiceName))
	}
	if strings.TrimSpace(st.SpanName) != "" {
		parts = append(parts, "name:"+quote(st.SpanName))
	}
	if st.Filters != nil {
		rawItems, _ := st.Filters["items"].([]any)
		for _, raw := range rawItems {
			item, _ := raw.(map[string]any)
			key := strings.TrimSpace(asStringValue(item["key"]))
			op := strings.ToLower(strings.TrimSpace(asStringValue(item["op"])))
			if key == "" {
				continue
			}
			val := item["value"]
			switch v := val.(type) {
			case []any:
				vals := make([]string, 0, len(v))
				for _, x := range v {
					if s := asStringValue(x); s != "" {
						vals = append(vals, s)
					}
				}
				if len(vals) == 0 {
					continue
				}
				clauses := make([]string, 0, len(vals))
				for _, s := range vals {
					clauses = append(clauses, key+":"+quote(s))
				}
				expr := strings.Join(clauses, " OR ")
				if op == "not_in" || op == "not in" {
					parts = append(parts, "-("+expr+")")
				} else {
					parts = append(parts, "("+expr+")")
				}
			default:
				s := asStringValue(v)
				if s == "" {
					continue
				}
				switch op {
				case "!=", "not_in", "not in", "not":
					parts = append(parts, "-"+key+":"+quote(s))
				case "contains":
					parts = append(parts, key+":"+quote(s))
				default:
					parts = append(parts, key+":"+quote(s))
				}
			}
		}
	}
	return strings.Join(parts, " ")
}

func normalizeFunnelSteps(steps []store.FunnelStep) []store.FunnelStep {
	out := make([]store.FunnelStep, len(steps))
	for i, st := range steps {
		st.StepOrder = i + 1
		if st.ID == "" {
			st.ID = newAPMID("fs")
		}
		if st.LatencyPointer != "end" {
			st.LatencyPointer = "start"
		}
		if st.LatencyType != "" && st.LatencyType != "p90" && st.LatencyType != "p95" && st.LatencyType != "p99" {
			st.LatencyType = ""
		}
		if st.Filters == nil {
			st.Filters = map[string]any{"op": "and", "items": []any{}}
		}
		out[i] = st
	}
	return out
}

func validateFunnelSteps(steps []store.FunnelStep, requireFields bool) error {
	if len(steps) < 2 || len(steps) > 8 {
		return traceBadRequest("漏斗需要 2..8 步，当前 %d 步", len(steps))
	}
	seen := map[string]bool{}
	for i, st := range steps {
		svc := strings.TrimSpace(st.ServiceName)
		span := strings.TrimSpace(st.SpanName)
		if requireFields && svc == "" {
			return traceBadRequest("第 %d 步缺少 service_name", i+1)
		}
		if requireFields && span == "" {
			return traceBadRequest("第 %d 步缺少 span_name", i+1)
		}
		if st.LatencyPointer != "" && st.LatencyPointer != "start" && st.LatencyPointer != "end" {
			return traceBadRequest("第 %d 步 latency_pointer 只能是 start 或 end", i+1)
		}
		if st.LatencyType != "" && st.LatencyType != "p90" && st.LatencyType != "p95" && st.LatencyType != "p99" {
			return traceBadRequest("第 %d 步 latency_type 只能是 p90/p95/p99", i+1)
		}
		if svc != "" || span != "" {
			key := svc + "\x00" + span + "\x00" + funnelStepDSL(st)
			if seen[key] {
				return traceBadRequest("第 %d 步与前面步骤重复（相同 service/span/filters）", i+1)
			}
			seen[key] = true
		}
	}
	return nil
}

func (s *Server) handleApmFunnelsList(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	limit, offset := 50, 0
	if v, err := strconv.Atoi(r.URL.Query().Get("size")); err == nil && v > 0 {
		limit = v
	}
	if v, err := strconv.Atoi(r.URL.Query().Get("page")); err == nil && v > 1 {
		offset = (v - 1) * limit
	}
	if v, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && v > 0 {
		limit = v
	}
	if v, err := strconv.Atoi(r.URL.Query().Get("offset")); err == nil && v > 0 {
		offset = v
	}
	items, total, err := as.ListFunnels(r.Context(), "", r.URL.Query().Get("q"),
		r.URL.Query().Get("sort"), r.URL.Query().Get("dir"), limit, offset)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items, "total": total, "page": offset/limit + 1, "size": limit,
	})
}

func (s *Server) handleApmFunnelsCreate(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmFunnelWrite) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	var body struct {
		FunnelName  string             `json:"funnel_name"`
		Name        string             `json:"name"`
		Description string             `json:"description"`
		Tags        []string           `json:"tags"`
		Steps       []store.FunnelStep `json:"steps"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	name := strings.TrimSpace(body.FunnelName)
	if name == "" {
		name = strings.TrimSpace(body.Name)
	}
	if name == "" {
		writeErr(w, http.StatusBadRequest, "funnel_name 不能为空")
		return
	}
	if len([]rune(name)) > 120 {
		writeErr(w, http.StatusBadRequest, "funnel_name 过长（最多 120 字符）")
		return
	}
	steps := body.Steps
	if len(steps) == 0 {
		steps = []store.FunnelStep{
			{StepOrder: 1, Name: "第 1 步", LatencyPointer: "start", Filters: map[string]any{"op": "and", "items": []any{}}},
			{StepOrder: 2, Name: "第 2 步", LatencyPointer: "end", LatencyType: "p95", Filters: map[string]any{"op": "and", "items": []any{}}},
		}
	}
	if err := validateFunnelSteps(steps, false); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	now := time.Now().UnixMilli()
	p := userOf(r)
	f := &store.Funnel{
		FunnelID: newAPMID("fn"), FunnelName: name, Description: strings.TrimSpace(body.Description),
		Tags: body.Tags, Steps: normalizeFunnelSteps(steps), Version: 1,
		CreatedAt: now, UpdatedAt: now, CreatedBy: p.User, UpdatedBy: p.User,
	}
	if f.Tags == nil {
		f.Tags = []string{}
	}
	if err := as.CreateFunnel(r.Context(), f); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.auditAPM(r, "apm.funnel.create", f.FunnelID, f.FunnelName)
	writeJSON(w, http.StatusCreated, map[string]any{"funnel_id": f.FunnelID, "funnel": f})
}

func (s *Server) handleApmFunnelGet(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	f, err := as.GetFunnel(r.Context(), "", r.PathValue("funnelId"))
	if errors.Is(err, store.ErrFunnelNotFound) {
		writeErr(w, http.StatusNotFound, "漏斗不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, f)
}

func (s *Server) handleApmFunnelUpdate(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmFunnelWrite) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	id := r.PathValue("funnelId")
	cur, err := as.GetFunnel(r.Context(), "", id)
	if errors.Is(err, store.ErrFunnelNotFound) {
		writeErr(w, http.StatusNotFound, "漏斗不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	var body struct {
		FunnelName  string   `json:"funnel_name"`
		Name        string   `json:"name"`
		Description string   `json:"description"`
		Tags        []string `json:"tags"`
		Version     int      `json:"version"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	expected := body.Version
	if expected <= 0 {
		expected = cur.Version
	}
	if n := strings.TrimSpace(body.FunnelName); n != "" {
		cur.FunnelName = n
	} else if n := strings.TrimSpace(body.Name); n != "" {
		cur.FunnelName = n
	}
	if body.Description != "" {
		cur.Description = body.Description
	}
	if body.Tags != nil {
		cur.Tags = body.Tags
	}
	cur.UpdatedAt = time.Now().UnixMilli()
	cur.UpdatedBy = userOf(r).User
	updated, err := as.UpdateFunnel(r.Context(), cur, expected)
	if conflict := (*store.FunnelVersionConflict)(nil); errors.As(err, &conflict) {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error": "funnel version conflict", "code": "conflict",
			"current_version": conflict.CurrentVersion,
		})
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.auditAPM(r, "apm.funnel.update", id, updated.FunnelName)
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleApmFunnelSteps(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmFunnelWrite) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	id := r.PathValue("funnelId")
	cur, err := as.GetFunnel(r.Context(), "", id)
	if errors.Is(err, store.ErrFunnelNotFound) {
		writeErr(w, http.StatusNotFound, "漏斗不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	var body struct {
		Steps   []store.FunnelStep `json:"steps"`
		Version int                `json:"version"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := validateFunnelSteps(body.Steps, true); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	expected := body.Version
	if expected <= 0 {
		expected = cur.Version
	}
	cur.Steps = normalizeFunnelSteps(body.Steps)
	cur.UpdatedAt = time.Now().UnixMilli()
	cur.UpdatedBy = userOf(r).User
	updated, err := as.UpdateFunnel(r.Context(), cur, expected)
	if conflict := (*store.FunnelVersionConflict)(nil); errors.As(err, &conflict) {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error": "funnel version conflict", "code": "conflict",
			"current_version": conflict.CurrentVersion,
		})
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.auditAPM(r, "apm.funnel.steps_update", id, fmt.Sprintf("%d steps", len(updated.Steps)))
	writeJSON(w, http.StatusOK, updated)
}

func (s *Server) handleApmFunnelDelete(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmFunnelWrite) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	id := r.PathValue("funnelId")
	if err := as.DeleteFunnel(r.Context(), "", id); errors.Is(err, store.ErrFunnelNotFound) {
		writeErr(w, http.StatusNotFound, "漏斗不存在")
		return
	} else if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	s.auditAPM(r, "apm.funnel.delete", id, "")
	writeJSON(w, http.StatusOK, map[string]any{"deleted": true, "funnel_id": id})
}

type apmFunnelStepResult struct {
	StepOrder      int     `json:"step_order"`
	Name           string  `json:"name"`
	ServiceName    string  `json:"service_name"`
	SpanName       string  `json:"span_name"`
	Count          int64   `json:"count"`
	Conversion     float64 `json:"conversion"`
	ConversionRate float64 `json:"conversion_rate"`
	ErrorCount     int64   `json:"error_count"`
	LatencyType    string  `json:"latency_type,omitempty"`
	LatencyMs      float64 `json:"latency_ms,omitempty"`
	LatencyP99Ms   float64 `json:"latency_p99_ms,omitempty"`
}

type apmFunnelTransition struct {
	FromOrder      int     `json:"from_order"`
	ToOrder        int     `json:"to_order"`
	Conversion     float64 `json:"conversion"`
	ConversionRate float64 `json:"conversion_rate"`
	AvgDurationMs  float64 `json:"avg_duration_ms"`
	LatencyType    string  `json:"latency_type,omitempty"`
	LatencyMs      float64 `json:"latency_ms,omitempty"`
	ErrorRate      float64 `json:"error_rate"`
}

type apmFunnelAnalytics struct {
	Total          int64                 `json:"total"`
	FromMs         int64                 `json:"from_ms"`
	ToMs           int64                 `json:"to_ms"`
	ConversionRate float64               `json:"conversion_rate"`
	AvgDurationMs  float64               `json:"avg_duration_ms"`
	LatencyP99Ms   float64               `json:"latency_p99_ms"`
	ErrorCount     int64                 `json:"error_count"`
	Steps          []apmFunnelStepResult `json:"steps"`
	Transitions    []apmFunnelTransition `json:"transitions"`
	SlowestTraces  []model.TraceSummary  `json:"slowest_traces"`
	ErrorTraces    []model.TraceSummary  `json:"error_traces"`
}

func pctOf(n, total int64) float64 {
	if total <= 0 {
		return 0
	}
	return math.Round(float64(n)/float64(total)*1000) / 10
}

func p99Ints(vals []int64) float64 {
	if len(vals) == 0 {
		return 0
	}
	sort.Slice(vals, func(i, j int) bool { return vals[i] < vals[j] })
	idx := int(math.Ceil(0.99*float64(len(vals)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(vals) {
		idx = len(vals) - 1
	}
	return float64(vals[idx])
}

func percentileInts(vals []int64, pct float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	s := append([]int64(nil), vals...)
	sort.Slice(s, func(i, j int) bool { return s[i] < s[j] })
	idx := int(math.Ceil(pct/100*float64(len(s)))) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(s) {
		idx = len(s) - 1
	}
	return float64(s[idx])
}

func funnelLatencyBounds(st store.FunnelStep) (string, float64) {
	typ := strings.ToLower(strings.TrimSpace(st.LatencyType))
	if typ == "" {
		typ = "p95"
	}
	switch typ {
	case "p90":
		return typ, 90
	case "p99":
		return typ, 99
	default:
		return "p95", 95
	}
}

func (s *Server) buildApmFunnelAnalytics(ctx context.Context, f store.Filter, steps []store.FunnelStep) (*apmFunnelAnalytics, error) {
	if len(steps) < 2 || len(steps) > 8 {
		return nil, traceBadRequest("漏斗需要 2..8 步")
	}
	// Read trace summaries in the window (bounded to 50k, same cap as design).
	type stepHit struct {
		ts  int64
		err bool
	}
	hits := make([]map[string]stepHit, len(steps))
	for i, st := range steps {
		dsl := funnelStepDSL(st)
		sf, err := parseFunnelFilter(dsl, f.FromMs, f.ToMs)
		if err != nil {
			return nil, fmt.Errorf("第 %d 步 filter 不合法：%w", i+1, err)
		}
		sf.Tenant = f.Tenant
		if f.Namespace != "" {
			sf.Namespace = f.Namespace
		}
		sf.Status = ""
		if st.HasErrors {
			sf.Status = string(model.StatusError)
		}
		hits[i] = map[string]stepHit{}
		var scanned int64
		for off := 0; off < 500000; off += 1000 {
			sf.Limit = 1000
			sf.Offset = off
			spans, total, err := s.st.ListSpans(ctx, sf)
			if err != nil {
				return nil, err
			}
			for _, sp := range spans {
				if sp == nil {
					continue
				}
				if st.SpanName != "" && sp.Name != st.SpanName {
					continue
				}
				if st.ServiceName != "" && sp.Service != st.ServiceName {
					continue
				}
				ts := sp.StartMs
				if st.LatencyPointer == "end" {
					ts = sp.EndMs
				}
				hit, ok := hits[i][sp.TraceID]
				isErr := sp.Status == model.StatusError
				if !ok || ts < hit.ts {
					hits[i][sp.TraceID] = stepHit{ts: ts, err: isErr}
				} else if isErr && !hit.err {
					hit.err = true
					hits[i][sp.TraceID] = hit
				}
			}
			scanned += int64(len(spans))
			if len(spans) < 1000 || scanned >= total {
				break
			}
			if scanned > 500000 {
				return nil, traceBadRequest("漏斗第 %d 步命中 span 超过上限 500000，请缩小窗口或增加过滤", i+1)
			}
		}
	}
	traces := make([]model.TraceSummary, 0, 1024)
	traceMap := map[string]model.TraceSummary{}
	for off := 0; off < 50000; off += 1000 {
		tf := f
		tf.Limit = 1000
		tf.Offset = off
		tf.OrderBy = "start_ms"
		tf.Desc = true
		tf.DescSet = true
		rows, total, err := s.st.ListTraces(ctx, tf)
		if err != nil {
			return nil, err
		}
		for _, tr := range rows {
			traces = append(traces, tr)
			traceMap[tr.TraceID] = tr
			if len(traces) > 50000 {
				return nil, traceBadRequest("窗口内链路超过漏斗上限 50000，请缩小时间窗或增加过滤")
			}
		}
		if len(rows) < 1000 || int64(off+len(rows)) >= total {
			break
		}
	}
	counts := make([]int64, len(steps))
	errCounts := make([]int64, len(steps))
	type sampleBag struct {
		items []model.TraceSummary
		seen  map[string]bool
	}
	samples := make([]sampleBag, len(steps))
	for i := range samples {
		samples[i] = sampleBag{seen: map[string]bool{}}
	}
	type completed struct {
		tr       model.TraceSummary
		duration int64
		errSteps int
	}
	completions := make([]completed, 0)
	traceErrors := []model.TraceSummary{}
	firstTime := make([]int64, 0)
	lastTime := make([]int64, 0)
	latencyByStep := make([][]int64, len(steps))
	for _, tr := range traces {
		prev := int64(0)
		depth := 0
		errSteps := 0
		first, last := int64(0), int64(0)
		for i := range steps {
			hit, ok := hits[i][tr.TraceID]
			if !ok {
				break
			}
			if prev > 0 && hit.ts <= prev {
				break
			}
			if i > 0 && prev > 0 {
				latencyByStep[i] = append(latencyByStep[i], hit.ts-prev)
			}
			prev = hit.ts
			if depth == 0 {
				first = hit.ts
			}
			last = hit.ts
			depth++
			if hit.err {
				errSteps++
			}
		}
		for i := 0; i < depth; i++ {
			counts[i]++
			if _, ok := hits[i][tr.TraceID]; ok && hits[i][tr.TraceID].err {
				errCounts[i]++
			}
			if len(samples[i].items) < 50 && !samples[i].seen[tr.TraceID] {
				samples[i].items = append(samples[i].items, tr)
				samples[i].seen[tr.TraceID] = true
			}
		}
		if errSteps > 0 {
			traceErrors = append(traceErrors, tr)
		}
		if depth == len(steps) {
			d := last - first
			completions = append(completions, completed{tr: tr, duration: d, errSteps: errSteps})
			firstTime = append(firstTime, first)
			lastTime = append(lastTime, last)
		}
	}
	total := int64(0)
	if len(counts) > 0 {
		total = counts[0]
	}
	res := &apmFunnelAnalytics{
		Total: total, FromMs: f.FromMs, ToMs: f.ToMs,
		Steps:         make([]apmFunnelStepResult, len(steps)),
		Transitions:   make([]apmFunnelTransition, 0, len(steps)-1),
		SlowestTraces: []model.TraceSummary{}, ErrorTraces: []model.TraceSummary{},
	}
	var totalErr int64
	for i, st := range steps {
		cr := pctOf(counts[i], total)
		if i == 0 {
			cr = 100
			if total == 0 {
				cr = 0
			}
		}
		latType, latPct := funnelLatencyBounds(st)
		latVal := percentileInts(latencyByStep[i], latPct)
		res.Steps[i] = apmFunnelStepResult{
			StepOrder: i + 1, Name: st.Name, ServiceName: st.ServiceName, SpanName: st.SpanName,
			Count: counts[i], Conversion: cr, ConversionRate: cr, ErrorCount: errCounts[i],
			LatencyType: latType, LatencyMs: latVal, LatencyP99Ms: latVal,
		}
		totalErr += errCounts[i]
		if i > 0 {
			conv := pctOf(counts[i], counts[i-1])
			errRate := pctOf(errCounts[i], counts[i])
			avg := 0.0
			if vals := latencyByStep[i]; len(vals) > 0 {
				var sum int64
				for _, v := range vals {
					sum += v
				}
				avg = float64(sum) / float64(len(vals))
			}
			res.Transitions = append(res.Transitions, apmFunnelTransition{
				FromOrder: i, ToOrder: i + 1, Conversion: conv, ConversionRate: conv,
				AvgDurationMs: avg, LatencyType: latType, LatencyMs: latVal, ErrorRate: errRate,
			})
		}
	}
	res.ErrorCount = totalErr
	res.ConversionRate = pctOf(counts[len(counts)-1], total)
	if len(completions) > 0 {
		var sum int64
		durs := make([]int64, 0, len(completions))
		for _, c := range completions {
			sum += c.duration
			durs = append(durs, c.duration)
		}
		res.AvgDurationMs = float64(sum) / float64(len(completions))
		res.LatencyP99Ms = p99Ints(durs)
		sort.SliceStable(completions, func(i, j int) bool { return completions[i].duration > completions[j].duration })
		limit := 5
		if len(completions) < limit {
			limit = len(completions)
		}
		for _, c := range completions[:limit] {
			res.SlowestTraces = append(res.SlowestTraces, c.tr)
		}
	}
	sort.SliceStable(traceErrors, func(i, j int) bool { return traceErrors[i].ErrorCount > traceErrors[j].ErrorCount })
	if len(traceErrors) > 10 {
		traceErrors = traceErrors[:10]
	}
	res.ErrorTraces = traceErrors
	return res, nil
}

func (s *Server) handleApmFunnelAnalytics(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	id := r.PathValue("funnelId")
	cur, err := as.GetFunnel(r.Context(), "", id)
	if errors.Is(err, store.ErrFunnelNotFound) {
		writeErr(w, http.StatusNotFound, "漏斗不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	body := decodeApmBody(r)
	f := apmFilterFromBody(body)
	if f.ToMs <= f.FromMs {
		writeErr(w, http.StatusBadRequest, "时间范围非法：to 必须大于 from")
		return
	}
	steps := cur.Steps
	if raw, ok := body["steps"].([]any); ok && len(raw) > 0 {
		// Allow analyzing unsaved draft steps for validate/preview; they are
		// validated with the same rules as persistence.
		b, _ := json.Marshal(raw)
		var draft []store.FunnelStep
		if json.Unmarshal(b, &draft) == nil && len(draft) > 0 {
			if err := validateFunnelSteps(draft, true); err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			steps = normalizeFunnelSteps(draft)
		}
	}
	res, err := s.buildApmFunnelAnalytics(r.Context(), f, steps)
	if err != nil {
		writeTracesErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, res)
}

func (s *Server) handleApmFunnelValidate(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	id := r.PathValue("funnelId")
	cur, err := as.GetFunnel(r.Context(), "", id)
	if errors.Is(err, store.ErrFunnelNotFound) {
		writeErr(w, http.StatusNotFound, "漏斗不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	body := decodeApmBody(r)
	steps := cur.Steps
	if raw, ok := body["steps"].([]any); ok && len(raw) > 0 {
		b, _ := json.Marshal(raw)
		var draft []store.FunnelStep
		if json.Unmarshal(b, &draft) == nil && len(draft) > 0 {
			steps = draft
		}
	}
	if err := validateFunnelSteps(steps, true); err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"valid": false, "warnings": []string{}, "error": err.Error()})
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"valid": true, "warnings": []string{}, "steps": normalizeFunnelSteps(steps)})
}

// ---- permissions for APM service-types write ----
func (s *Server) handleApmServiceTypes(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		if !requireControl(w, r, serviceTypeWrite) {
			return
		}
	} else if !requireControl(w, r, apmRead) {
		return
	}
	s.handleServiceTypes(w, r)
	if r.Method == http.MethodPost {
		s.auditAPM(r, "apm.service_type.update", "service-types", "")
	}
}
