package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"

	dashpkg "github.com/obsplatform/obs/server/internal/dashboard"
	"github.com/obsplatform/obs/server/internal/metricquery"
	"github.com/obsplatform/obs/server/internal/metrics"
)

const (
	dashMaxExprBytes  = metricquery.MaxExpressionBytes
	dashMaxPanels     = metricquery.MaxPanels
	dashMaxTargets    = metricquery.MaxTargets
	dashMaxSeries     = metricquery.MaxPanelSeries
	dashQueryTimeout  = 10 * time.Second
	dashQueryParallel = 4
)

type dashboardQueryRequest struct {
	From   int64                       `json:"from"`
	To     int64                       `json:"to"`
	Vars   map[string]dashpkg.VarValue `json:"vars"`
	Panels []dashboardQueryPanel       `json:"panels"`
}

type dashboardQueryPanel struct {
	ID            string            `json:"id"`
	Targets       []dashboardTarget `json:"targets"`
	From          int64             `json:"from"`
	To            int64             `json:"to"`
	CompareFrom   int64             `json:"compareFrom"`
	CompareTo     int64             `json:"compareTo"`
	MaxDataPoints int               `json:"maxDataPoints"`
	MinInterval   string            `json:"minInterval"`
	Step          string            `json:"step"`
}

// dashboardTarget is an alias, not a second structure: dashboards store and
// send Grafana PromQuery targets verbatim.
type dashboardTarget = metricquery.PromQuery

type dashboardQueryError struct {
	Status  int    `json:"status"`
	Message string `json:"message"`
}

type dashboardSeriesResponse struct {
	RefID  string            `json:"refId"`
	Name   string            `json:"name"`
	Labels map[string]string `json:"labels"`
	Points [][2]any          `json:"points"`
}

type dashboardQueryMeta struct {
	EffectiveStepMs int64 `json:"effectiveStepMs"`
	SeriesReturned  int   `json:"seriesReturned"`
	SeriesLimit     int   `json:"seriesLimit"`
	Truncated       bool  `json:"truncated"`
	Deduped         bool  `json:"deduped"`
	DurationMs      int64 `json:"durationMs"`
}

type dashboardPanelResult struct {
	State    string                    `json:"state"`
	Series   []dashboardSeriesResponse `json:"series"`
	Warnings []string                  `json:"warnings"`
	Error    *dashboardQueryError      `json:"error"`
	Meta     dashboardQueryMeta        `json:"meta"`
}

func (s *Server) handleDashboardQuery(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, dashboardRead) {
		return
	}
	var req dashboardQueryRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	if req.To <= req.From {
		writeErr(w, http.StatusBadRequest, "时间范围非法：to 必须大于 from")
		return
	}
	if len(req.Panels) == 0 {
		writeErr(w, http.StatusBadRequest, "panels 不能为空")
		return
	}
	if len(req.Panels) > dashMaxPanels {
		writeErr(w, http.StatusBadRequest, "单次最多查询 24 个面板")
		return
	}
	seenPanels := map[string]bool{}
	for _, panel := range req.Panels {
		if strings.TrimSpace(panel.ID) == "" {
			writeErr(w, http.StatusBadRequest, "面板缺少 id")
			return
		}
		if seenPanels[panel.ID] {
			writeErr(w, http.StatusBadRequest, "面板 id 重复："+panel.ID)
			return
		}
		seenPanels[panel.ID] = true
		if (panel.From != 0 || panel.To != 0) && (panel.From <= 0 || panel.To <= panel.From) {
			writeErr(w, http.StatusBadRequest, "面板 "+panel.ID+" 的时间覆盖非法")
			return
		}
		if (panel.CompareFrom != 0 || panel.CompareTo != 0) &&
			(panel.CompareFrom <= 0 || panel.CompareTo <= panel.CompareFrom) {
			writeErr(w, http.StatusBadRequest, "面板 "+panel.ID+" 的 Compare 时间窗非法")
			return
		}
		if len(panel.Targets) > dashMaxTargets {
			writeErr(w, http.StatusBadRequest, "面板 "+panel.ID+" targets 超过 10 个")
			return
		}
		exprCount := 0
		for _, target := range panel.Targets {
			if target.IsExpression() {
				exprCount++
			}
		}
		if exprCount > metricquery.MaxQueries {
			writeErr(w, http.StatusBadRequest, "面板 "+panel.ID+" 表达式超过 8 个")
			return
		}
		if _, err := metricquery.ValidateExpressionTargets(panel.Targets); err != nil {
			writeMetricQueryPlanErr(w, err)
			return
		}
	}
	src, err := newMetricsSourceFromEnv(s.cfg)
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), dashQueryTimeout)
	defer cancel()
	started := time.Now()
	results := executeDashboardQueries(ctx, src, req)
	writeJSON(w, http.StatusOK, map[string]any{
		"results": results,
		"tookMs":  time.Since(started).Milliseconds(),
	})
}

type dashPlan struct {
	panelIndex int
	plan       metricquery.PlannedQuery
	preError   error
}

type dashJob struct {
	plan    metricquery.PlannedQuery
	series  []metricquery.Series
	err     error
	elapsed time.Duration
	used    int
}

func executeDashboardQueries(ctx context.Context, src metrics.Source, req dashboardQueryRequest) map[string]dashboardPanelResult {
	out := make(map[string]dashboardPanelResult, len(req.Panels))
	allPlans := make([]dashPlan, 0)

	for pi, panel := range req.Panels {
		panelFrom, panelTo := dashboardPanelRange(req, panel)
		step := dashboardEffectiveStep(panelFrom, panelTo, panel)
		out[panel.ID] = dashboardPanelResult{
			State: "empty", Series: []dashboardSeriesResponse{}, Warnings: []string{},
			Meta: dashboardQueryMeta{EffectiveStepMs: step, SeriesLimit: dashMaxSeries},
		}
		planTarget := func(target dashboardTarget, from, to, effectiveStep int64) {
			planned := dashPlan{panelIndex: pi, plan: metricquery.PlannedQuery{RefID: target.RefID, OriginalTarget: target}}
			if target.IsExpression() {
				planned.plan.Expression = true
				planned.plan.Expr = target.Expression
				allPlans = append(allPlans, planned)
				return
			}
			expr, err := dashpkg.InterpolatePromQL(target.Expr, dashpkg.InterpolationContext{
				FromMs: from, ToMs: to, StepMs: effectiveStep, Vars: req.Vars,
			})
			if err != nil {
				planned.preError = err
				allPlans = append(allPlans, planned)
				return
			}
			target.Expr = expr
			plan, err := metricquery.Plan(target, metricquery.PlanContext{
				FromMs: from, ToMs: to, IntervalMs: effectiveStep,
				MaxDataPoints: panel.MaxDataPoints, SeriesLimit: dashMaxSeries,
			})
			planned.plan = plan
			planned.preError = err
			allPlans = append(allPlans, planned)
		}
		for _, target := range panel.Targets {
			if target.Disabled {
				continue
			}
			planTarget(target, panelFrom, panelTo, step)
			if panel.CompareTo > panel.CompareFrom && !target.IsExpression() {
				compareTarget := target
				compareTarget.RefID = target.RefID + "__compare"
				if strings.TrimSpace(compareTarget.LegendFormat) == "" {
					compareTarget.LegendFormat = target.RefID + " previous"
				} else {
					compareTarget.LegendFormat += " (previous)"
				}
				planTarget(compareTarget, panel.CompareFrom, panel.CompareTo, step)
			}
		}
	}

	type jobKey struct {
		expr    string
		instant bool
		step    int64
		fromMs  int64
		toMs    int64
	}
	jobs := []dashJob{}
	index := map[jobKey]int{}
	planJob := make([]int, len(allPlans))
	for i := range planJob {
		planJob[i] = -1
	}
	for i, p := range allPlans {
		if p.preError != nil || p.plan.Expression {
			continue
		}
		key := jobKey{
			expr: p.plan.Expr, instant: p.plan.Instant, step: p.plan.StepMs,
			fromMs: p.plan.FromMs, toMs: p.plan.ToMs,
		}
		idx, ok := index[key]
		if !ok {
			idx = len(jobs)
			index[key] = idx
			jobs = append(jobs, dashJob{plan: p.plan, used: 1})
		} else {
			jobs[idx].used++
		}
		planJob[i] = idx
	}

	sem := make(chan struct{}, dashQueryParallel)
	var wg sync.WaitGroup
	for i := range jobs {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			select {
			case sem <- struct{}{}:
				defer func() { <-sem }()
			case <-ctx.Done():
				jobs[idx].err = ctx.Err()
				return
			}
			started := time.Now()
			var raw []metrics.Series
			var err error
			if jobs[idx].plan.Instant {
				raw, err = src.Instant(ctx, metrics.Query{
					Expr: jobs[idx].plan.Expr, FromMs: jobs[idx].plan.FromMs, ToMs: jobs[idx].plan.ToMs,
				})
			} else {
				raw, err = src.Range(ctx, metrics.Query{
					Expr: jobs[idx].plan.Expr, FromMs: jobs[idx].plan.FromMs,
					ToMs: jobs[idx].plan.ToMs, StepMs: jobs[idx].plan.StepMs,
				})
			}
			jobs[idx].elapsed = time.Since(started)
			jobs[idx].err = err
			if err == nil {
				outSeries := make([]metricquery.Series, 0, len(raw))
				for _, s := range raw {
					outSeries = append(outSeries, metricquery.Series{Labels: s.Labels, Points: s.Points})
				}
				jobs[idx].series = outSeries
			}
		}(i)
	}
	wg.Wait()

	deduped := false
	for _, job := range jobs {
		if job.used > 1 {
			deduped = true
		}
	}
	panelSeries := make(map[int]map[string][]metricquery.Series, len(req.Panels))
	for pi := range req.Panels {
		panelSeries[pi] = map[string][]metricquery.Series{}
	}
	for i, p := range allPlans {
		panel := req.Panels[p.panelIndex]
		res := out[panel.ID]
		if p.preError != nil {
			appendPanelError(&res, planErrorStatus(p.preError), p.preError.Error(), p.plan.RefID)
			out[panel.ID] = res
			continue
		}
		target := p.plan.OriginalTarget
		if p.plan.Expression {
			continue
		}
		job := jobs[planJob[i]]
		if job.err != nil {
			status, message := metricExecutionError(job.err)
			appendPanelError(&res, status, message, target.RefID)
			res.Meta.DurationMs = max64(res.Meta.DurationMs, job.elapsed.Milliseconds())
			out[panel.ID] = res
			continue
		}
		if len(res.Series) >= dashMaxSeries {
			res.Meta.Truncated = true
			out[panel.ID] = res
			continue
		}
		normalized := make([]metricquery.Series, 0, len(job.series))
		for _, s := range job.series {
			name := renderDashboardLegend(target, s.Labels, target.RefID)
			item := metricquery.Series{RefID: target.RefID, Name: name, Labels: s.Labels, Points: s.Points}
			normalized = append(normalized, item)
			if len(res.Series) >= dashMaxSeries {
				res.Meta.Truncated = true
				break
			}
			res.Series = append(res.Series, dashboardSeriesResponse{
				RefID: target.RefID, Name: name, Labels: s.Labels, Points: s.Points,
			})
		}
		if len(normalized) > 0 {
			panelSeries[p.panelIndex][target.RefID] = normalized
		}
		res.Meta.SeriesReturned = len(res.Series)
		res.Meta.Deduped = deduped
		res.Meta.DurationMs = max64(res.Meta.DurationMs, job.elapsed.Milliseconds())
		if len(res.Series) > 0 {
			res.State = "done"
		}
		out[panel.ID] = res
	}

	orderedExpressionPlans := make([]dashPlan, 0)
	for panelIndex, panel := range req.Panels {
		ordered, _ := metricquery.OrderExpressionTargets(panel.Targets)
		for _, target := range ordered {
			if !target.IsExpression() {
				continue
			}
			for _, candidate := range allPlans {
				if candidate.panelIndex == panelIndex &&
					candidate.plan.Expression &&
					candidate.plan.RefID == target.RefID {
					orderedExpressionPlans = append(orderedExpressionPlans, candidate)
					break
				}
			}
		}
	}
	for _, p := range orderedExpressionPlans {
		panel := req.Panels[p.panelIndex]
		res := out[panel.ID]
		started := time.Now()
		values, err := metricquery.EvaluateMath(p.plan.Expr, panelSeries[p.panelIndex])
		if err != nil {
			status := http.StatusBadRequest
			var qe *metricquery.Error
			if errors.As(err, &qe) {
				status = qe.Status
			}
			appendPanelError(&res, status, err.Error(), p.plan.RefID)
			out[panel.ID] = res
			continue
		}
		for _, item := range values {
			item.RefID = p.plan.RefID
			if item.Name == "" {
				item.Name = p.plan.OriginalTarget.LegendFormat
			}
			panelSeries[p.panelIndex][p.plan.RefID] = append(panelSeries[p.panelIndex][p.plan.RefID], item)
			if len(res.Series) >= dashMaxSeries {
				res.Meta.Truncated = true
				break
			}
			res.Series = append(res.Series, dashboardSeriesResponse{
				RefID: item.RefID, Name: item.Name, Labels: item.Labels, Points: item.Points,
			})
		}
		res.Meta.SeriesReturned = len(res.Series)
		res.Meta.DurationMs = max64(res.Meta.DurationMs, time.Since(started).Milliseconds())
		if len(res.Series) > 0 {
			res.State = "done"
		}
		out[panel.ID] = res
	}

	for _, panel := range req.Panels {
		res := out[panel.ID]
		if len(res.Series) > 0 {
			res.State = "done"
			res.Error = nil
		} else if res.Error != nil {
			res.State = "error"
		} else {
			res.State = "empty"
		}
		out[panel.ID] = res
	}
	return out
}

func appendPanelError(res *dashboardPanelResult, status int, message, refID string) {
	if refID != "" {
		res.Warnings = append(res.Warnings, refID+"："+message)
	} else {
		res.Warnings = append(res.Warnings, message)
	}
	if res.Error == nil {
		res.Error = &dashboardQueryError{Status: status, Message: message}
	}
}

func dashboardPanelRange(req dashboardQueryRequest, panel dashboardQueryPanel) (int64, int64) {
	if panel.From > 0 && panel.To > panel.From {
		return panel.From, panel.To
	}
	return req.From, req.To
}

func dashboardEffectiveStep(from, to int64, panel dashboardQueryPanel) int64 {
	span := to - from
	step := metricAutoStep(span)
	if v, err := parseStep(panel.MinInterval); err == nil && v > step {
		step = v
	}
	maxDP := panel.MaxDataPoints
	if maxDP <= 0 {
		maxDP = metricquery.MaxDataPoints
	}
	if maxDP < metricquery.MinDataPoints {
		maxDP = metricquery.MinDataPoints
	}
	if maxDP > metricquery.HardMaxDataPoints {
		maxDP = metricquery.HardMaxDataPoints
	}
	budget := ((span + int64(maxDP) - 1) / int64(maxDP)) / 1000 * 1000
	if budget > step {
		step = budget
	}
	if s := strings.TrimSpace(panel.Step); s != "" && s != "auto" {
		if v, err := parseStep(s); err == nil && v > 0 {
			step = v
		}
	}
	if step < 1000 {
		step = 1000
	}
	return step
}

func metricAutoStep(spanMs int64) int64 {
	switch {
	case spanMs <= 3600_000:
		return 30_000
	case spanMs <= 6*3600_000:
		return 60_000
	case spanMs <= 24*3600_000:
		return 5 * 60_000
	case spanMs <= 7*86400_000:
		return 15 * 60_000
	default:
		return 60 * 60_000
	}
}

func renderDashboardLegend(t dashboardTarget, labels map[string]string, fallback string) string {
	format := strings.TrimSpace(t.LegendFormat)
	if format == "" {
		format = fallback
	}
	for k, v := range labels {
		format = strings.ReplaceAll(format, "{{"+k+"}}", v)
		format = strings.ReplaceAll(format, "{{."+k+"}}", v)
	}
	if strings.Contains(format, "{{") {
		keys := make([]string, 0, len(labels))
		for k := range labels {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		parts := make([]string, 0, len(keys))
		for _, k := range keys {
			parts = append(parts, k+"="+labels[k])
		}
		if len(parts) > 0 {
			return fallback + " {" + strings.Join(parts, ", ") + "}"
		}
		return fallback
	}
	return format
}

var (
	varNamesRe  = regexp.MustCompile(`^label_names\(\s*([A-Za-z_:][A-Za-z0-9_:]*)\s*\)$`)
	varValsRe   = regexp.MustCompile(`^label_values\(\s*([A-Za-z_:][A-Za-z0-9_:]*)\s*,\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)$`)
	varQueryRef = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)(?::[a-z]+)?\}|\[\[([A-Za-z_][A-Za-z0-9_]*)(?::[a-z]+)?\]\]|\$([A-Za-z_][A-Za-z0-9_]*)`)
)

func (s *Server) handleDashboardVariableQuery(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, dashboardRead) {
		return
	}
	var body struct {
		Query string                      `json:"query"`
		Vars  map[string]dashpkg.VarValue `json:"vars"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	query := strings.TrimSpace(body.Query)
	query, err := interpolateVariableQuery(query, body.Vars)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	var metric, label string
	if m := varNamesRe.FindStringSubmatch(query); m != nil {
		metric = m[1]
	} else if m := varValsRe.FindStringSubmatch(query); m != nil {
		metric, label = m[1], m[2]
	} else {
		writeErr(w, http.StatusBadRequest, "变量查询只支持 label_names(metric) 或 label_values(metric, label)")
		return
	}
	src, err := newMetricsSourceFromEnv(s.cfg)
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	cat, ok := src.(metrics.Cataloger)
	if !ok {
		writeErr(w, http.StatusNotImplemented, "当前指标后端不支持变量查询")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	detail, err := cat.LabelDetail(ctx, metric)
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	values := make([]string, 0)
	if label == "" {
		for _, item := range detail.Labels {
			values = append(values, item.Name)
		}
	} else {
		for _, item := range detail.Labels {
			if item.Name == label {
				values = append(values, item.Values...)
				break
			}
		}
	}
	values = uniqueSortedStrings(values)
	truncated := len(values) > 1000
	if truncated {
		values = values[:1000]
	}
	writeJSON(w, http.StatusOK, map[string]any{"values": values, "truncated": truncated})
}

func interpolateVariableQuery(query string, vars map[string]dashpkg.VarValue) (string, error) {
	matches := varQueryRef.FindAllStringSubmatchIndex(query, -1)
	if len(matches) == 0 {
		return query, nil
	}
	var out strings.Builder
	last := 0
	for _, indexes := range matches {
		out.WriteString(query[last:indexes[0]])
		name := ""
		for _, group := range []int{1, 2, 3} {
			if indexes[group*2] >= 0 {
				name = query[indexes[group*2]:indexes[group*2+1]]
				break
			}
		}
		if name == "" || strings.HasPrefix(name, "__") {
			return "", fmt.Errorf("变量查询不支持该占位符：%s", query[indexes[0]:indexes[1]])
		}
		value, ok := vars[name]
		if !ok || len(value.Values) == 0 {
			return "", fmt.Errorf("变量 %q 未提供值", name)
		}
		if len(value.Values) != 1 {
			return "", fmt.Errorf("变量 %q 在变量查询中必须是单值", name)
		}
		out.WriteString(value.Values[0])
		last = indexes[1]
	}
	out.WriteString(query[last:])
	return out.String(), nil
}

func uniqueSortedStrings(values []string) []string {
	seen := make(map[string]bool, len(values))
	out := make([]string, 0, len(values))
	for _, value := range values {
		value = strings.TrimSpace(value)
		if value == "" || seen[value] {
			continue
		}
		seen[value] = true
		out = append(out, value)
	}
	sort.Strings(out)
	return out
}
