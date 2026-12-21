package api

import (
	"context"
	"errors"
	"net/http"
	"sort"
	"strings"
	"sync"
	"time"

	dashpkg "github.com/obsplatform/obs/server/internal/dashboard"
	"github.com/obsplatform/obs/server/internal/metricquery"
	"github.com/obsplatform/obs/server/internal/metrics"
)

const metricTargetsTimeout = 15 * time.Second

type metricPlanJob struct {
	plan    metricquery.PlannedQuery
	series  []metricquery.Series
	err     error
	elapsed time.Duration
	used    int
}

func (s *Server) queryMetricTargets(w http.ResponseWriter, r *http.Request, req queryRequest, began time.Time) {
	base := make([]metricquery.PromQuery, 0, len(req.Targets))
	expressions := make([]metricquery.PromQuery, 0, len(req.Targets))
	for _, target := range req.Targets {
		if target.Disabled {
			continue
		}
		if target.Hide && strings.TrimSpace(target.Expression) == "" && strings.TrimSpace(target.Expr) == "" {
			continue
		}
		if target.IsExpression() {
			expressions = append(expressions, target)
		} else {
			base = append(base, target)
		}
	}
	if len(base) > metricquery.MaxQueries {
		writeErr(w, http.StatusBadRequest, "单次最多 8 条 PromQL 查询")
		return
	}
	if len(expressions) > metricquery.MaxQueries {
		writeErr(w, http.StatusBadRequest, "单次最多 8 条表达式")
		return
	}
	if len(base)+len(expressions) == 0 {
		writeErr(w, http.StatusBadRequest, "targets 不能为空")
		return
	}
	if _, err := metricquery.ValidateExpressionTargets(req.Targets); err != nil {
		writeMetricQueryPlanErr(w, err)
		return
	}

	vars := make(map[string]dashpkg.VarValue, len(req.ScopedVars))
	for name, v := range req.ScopedVars {
		vars[name] = dashpkg.VarValue{Values: v.Values, Multi: v.Multi}
	}

	ctx, cancel := context.WithTimeout(r.Context(), metricTargetsTimeout)
	defer cancel()
	plans := make([]metricquery.PlannedQuery, 0, len(base))
	preErrors := map[string]metricquery.QueryResult{}
	firstErr := error(nil)
	for _, target := range base {
		expr, err := dashpkg.InterpolatePromQL(target.Expr, dashpkg.InterpolationContext{
			FromMs: req.From, ToMs: req.To, StepMs: req.IntervalMs, Vars: vars,
		})
		if err != nil {
			preErrors[target.RefID] = metricquery.ErrorResult(target.RefID, http.StatusBadRequest, err.Error(), 0)
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		target.Expr = expr
		intervalMs := req.IntervalMs
		if target.IntervalMs > 0 {
			intervalMs = target.IntervalMs
		} else if target.Interval != "" {
			if d, parseErr := metricquery.ParseDurationMs(target.Interval); parseErr == nil {
				intervalMs = d
			}
		}
		plan, planErr := metricquery.Plan(target, metricquery.PlanContext{
			FromMs: req.From, ToMs: req.To, IntervalMs: intervalMs,
			MaxDataPoints: req.MaxDataPoints, SeriesLimit: metricquery.MaxSeries,
		})
		if planErr != nil {
			preErrors[target.RefID] = metricquery.ErrorResult(
				target.RefID, planErrorStatus(planErr), planErr.Error(), 0)
			if firstErr == nil {
				firstErr = planErr
			}
			continue
		}
		plans = append(plans, plan)
	}
	if len(plans) == 0 && len(expressions) == 0 {
		if firstErr != nil {
			writeMetricQueryPlanErr(w, firstErr)
			return
		}
		writeErr(w, http.StatusBadRequest, "没有可执行的 query target")
		return
	}

	src, err := newMetricsSourceFromEnv(s.cfg)
	if err != nil {
		writeMetricsErr(w, err)
		return
	}

	type cacheKey struct {
		expr    string
		instant bool
		stepMs  int64
	}
	jobs := make([]metricPlanJob, 0, len(plans))
	jobIndex := map[cacheKey]int{}
	panelJobs := make([]int, len(plans))
	for i, plan := range plans {
		key := cacheKey{expr: plan.Expr, instant: plan.Instant, stepMs: plan.StepMs}
		idx, ok := jobIndex[key]
		if !ok {
			idx = len(jobs)
			jobIndex[key] = idx
			jobs = append(jobs, metricPlanJob{plan: plan, used: 1})
		} else {
			jobs[idx].used++
		}
		panelJobs[i] = idx
	}

	sem := make(chan struct{}, 4)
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
			start := time.Now()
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
			jobs[idx].elapsed = time.Since(start)
			jobs[idx].err = err
			if err == nil {
				out := make([]metricquery.Series, 0, len(raw))
				for _, item := range raw {
					out = append(out, metricquery.Series{Labels: item.Labels, Points: item.Points})
				}
				jobs[idx].series = out
			}
		}(i)
	}
	wg.Wait()

	results := map[string]metricquery.QueryResult{}
	for ref, result := range preErrors {
		results[ref] = result
	}
	seriesByRef := map[string][]metricquery.Series{}
	for i, plan := range plans {
		job := jobs[panelJobs[i]]
		if job.err != nil {
			status, message := metricExecutionError(job.err)
			results[plan.RefID] = metricquery.ErrorResult(plan.RefID, status, message, job.elapsed.Milliseconds())
			continue
		}
		normalizedSeries := make([]metricquery.Series, 0, len(job.series))
		for _, item := range job.series {
			name := renderPromLegend(plan.OriginalTarget.LegendFormat, item.Labels, plan.RefID)
			normalizedSeries = append(normalizedSeries, metricquery.Series{
				RefID: plan.RefID, Name: name, Labels: item.Labels, Points: item.Points,
			})
		}
		result := metricquery.Normalize(plan.RefID, normalizedSeries, plan.SeriesLimit,
			job.used > 1, job.elapsed.Milliseconds())
		result.Meta.EffectiveStepMs = plan.StepMs
		result.Warnings = append(result.Warnings, plan.Warnings...)
		results[plan.RefID] = result
		seriesByRef[plan.RefID] = normalizedSeries
	}

	// Evaluate Grafana __expr__ math targets after base targets and in
	// dependency order, so F2 referencing F1 works regardless of declaration.
	orderedExpressions, _ := metricquery.OrderExpressionTargets(req.Targets)
	for _, exprTarget := range orderedExpressions {
		started := time.Now()
		plan, err := metricquery.Plan(exprTarget, metricquery.PlanContext{
			FromMs: req.From, ToMs: req.To, IntervalMs: req.IntervalMs,
			MaxDataPoints: req.MaxDataPoints, SeriesLimit: metricquery.MaxSeries,
		})
		if err != nil {
			results[exprTarget.RefID] = metricquery.ErrorResult(exprTarget.RefID, planErrorStatus(err), err.Error(), 0)
			continue
		}
		series, err := metricquery.EvaluateMath(plan.Expr, seriesByRef)
		if err != nil {
			status := http.StatusBadRequest
			var qe *metricquery.Error
			if errors.As(err, &qe) {
				status = qe.Status
			}
			results[exprTarget.RefID] = metricquery.ErrorResult(exprTarget.RefID, status, err.Error(), time.Since(started).Milliseconds())
			continue
		}
		for i := range series {
			if series[i].Name == "" {
				series[i].Name = exprTarget.LegendFormat
			}
			series[i].RefID = exprTarget.RefID
		}
		result := metricquery.Normalize(exprTarget.RefID, series, metricquery.MaxSeries, false, time.Since(started).Milliseconds())
		result.Meta.EffectiveStepMs = plan.StepMs
		results[exprTarget.RefID] = result
		seriesByRef[exprTarget.RefID] = series
	}

	writeJSON(w, http.StatusOK, map[string]any{
		"results": results,
		"tookMs":  time.Since(began).Milliseconds(),
	})
}

func planErrorStatus(err error) int {
	var qe *metricquery.Error
	if errors.As(err, &qe) && qe.Status >= 400 {
		return qe.Status
	}
	return http.StatusBadRequest
}

func metricExecutionError(err error) (int, string) {
	if errors.Is(err, context.DeadlineExceeded) {
		return http.StatusGatewayTimeout, "Prometheus 查询超时"
	}
	if errors.Is(err, context.Canceled) {
		return 499, "查询已取消"
	}
	var me *metrics.Error
	if errors.As(err, &me) {
		return me.Status, me.Error()
	}
	return http.StatusBadGateway, err.Error()
}

func renderPromLegend(format string, labels map[string]string, fallback string) string {
	format = strings.TrimSpace(format)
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
