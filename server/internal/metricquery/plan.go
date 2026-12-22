package metricquery

import (
	"net/http"
	"strconv"
	"strings"
	"time"
)

type Error struct {
	Status  int
	Message string
}

func (e *Error) Error() string { return e.Message }

// Plan applies resource limits to a Grafana PromQuery without changing its
// meaning. Builder/Code mode selection remains entirely a frontend concern.
func Plan(q PromQuery, ctx PlanContext) (PlannedQuery, error) {
	if ctx.ToMs <= ctx.FromMs {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "时间范围非法：to 必须大于 from"}
	}
	if stringsTrim(q.RefID) == "" {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "target 缺少 refId"}
	}
	maxDP := q.MaxDataPoints
	if maxDP <= 0 {
		maxDP = ctx.MaxDataPoints
	}
	if maxDP <= 0 {
		maxDP = MaxDataPoints
	}
	if maxDP < MinDataPoints || maxDP > HardMaxDataPoints {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "maxDataPoints 必须在 50 到 2000 之间"}
	}
	minInterval := ctx.IntervalMs
	if q.IntervalMs > 0 {
		minInterval = q.IntervalMs
	} else if q.Interval != "" {
		d, err := ParseDurationMs(q.Interval)
		if err != nil {
			return PlannedQuery{}, err
		}
		if d > minInterval {
			minInterval = d
		}
	}
	stepMs, err := EffectiveStep(ctx.FromMs, ctx.ToMs, minInterval, maxDP)
	if err != nil {
		return PlannedQuery{}, err
	}
	limit := ctx.SeriesLimit
	if limit <= 0 {
		limit = MaxSeries
	}
	if q.IsExpression() {
		if !strings.EqualFold(stringsTrim(q.Type), "math") {
			return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "表达式 target 目前只支持 Grafana math 类型"}
		}
		expr := stringsTrim(q.Expression)
		if expr == "" {
			return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "表达式 target 缺少 expression"}
		}
		if len(expr) > MaxExpressionBytes {
			return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "表达式超过 8 KiB"}
		}
		return PlannedQuery{
			RefID: q.RefID, Expr: expr, FromMs: ctx.FromMs, ToMs: ctx.ToMs,
			StepMs: stepMs, MaxDataPoints: maxDP, SeriesLimit: limit,
			Expression: true, ExpressionType: strings.ToLower(stringsTrim(q.Type)),
			OriginalTarget: q, Warnings: []string{},
		}, nil
	}

	dsType := strings.ToLower(stringsTrim(q.SourceType()))
	if dsType != "" && dsType != DataSourcePrometheus {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "当前只支持 Prometheus 数据源：" + dsType}
	}
	if q.RangeAndInstant {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "rangeAndInstant 暂不支持，请拆成 range 与 instant 两个 target"}
	}
	if q.Exemplar {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "exemplar 暂不支持"}
	}
	if q.Hinting {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "hinting 暂不支持"}
	}
	if format := strings.ToLower(stringsTrim(q.Format)); format != "" && format != "time_series" && format != "series" {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "format 只支持 time_series/series：" + q.Format}
	}
	expr := stringsTrim(q.Expr)
	if expr == "" {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "target " + q.RefID + " 缺少 PromQL expr"}
	}
	if len(expr) > MaxExpressionBytes {
		return PlannedQuery{}, &Error{Status: http.StatusBadRequest, Message: "PromQL 表达式超过 8 KiB"}
	}
	instant := q.Instant && !q.Range
	return PlannedQuery{
		RefID: q.RefID, Expr: expr, FromMs: ctx.FromMs, ToMs: ctx.ToMs,
		StepMs: stepMs, MaxDataPoints: maxDP, SeriesLimit: limit, Instant: instant,
		OriginalTarget: q, Warnings: []string{},
	}, nil
}

// EffectiveStep uses the same provider-friendly ladder described by the
// product spec. It is deterministic and bounded by maxDataPoints.
func EffectiveStep(fromMs, toMs, minIntervalMs int64, maxDataPoints int) (int64, error) {
	span := toMs - fromMs
	if span <= 0 {
		return 0, &Error{Status: http.StatusBadRequest, Message: "时间范围非法"}
	}
	step := stepForSpan(span)
	if minIntervalMs > step {
		step = minIntervalMs
	}
	if maxDataPoints <= 0 {
		maxDataPoints = MaxDataPoints
	}
	needed := ceilStep(span / int64(maxDataPoints))
	if needed > step {
		step = needed
	}
	if step < 1000 {
		step = 1000
	}
	return step, nil
}

func stepForSpan(spanMs int64) int64 {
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
		return time.Hour.Milliseconds()
	}
}

func ceilStep(ms int64) int64 {
	units := []int64{1000, 5_000, 10_000, 15_000, 30_000, 60_000, 5 * 60_000, 15 * 60_000, 3600_000}
	for _, u := range units {
		if ms <= u {
			return u
		}
	}
	return ((ms + 59_999) / 60_000) * 60_000
}

func ParseDurationMs(raw string) (int64, error) {
	raw = strings.ToLower(stringsTrim(raw))
	if raw == "" {
		return 0, nil
	}
	if n, err := strconv.ParseInt(raw, 10, 64); err == nil {
		if n <= 0 {
			return 0, &Error{Status: http.StatusBadRequest, Message: "interval 必须大于 0"}
		}
		return n, nil
	}
	if strings.HasSuffix(raw, "ms") {
		n, err := strconv.ParseInt(strings.TrimSuffix(raw, "ms"), 10, 64)
		if err != nil || n <= 0 {
			return 0, &Error{Status: http.StatusBadRequest, Message: "非法 interval：" + raw}
		}
		return n, nil
	}
	i := 0
	for i < len(raw) && ((raw[i] >= '0' && raw[i] <= '9') || raw[i] == '.') {
		i++
	}
	if i == 0 || i == len(raw) {
		return 0, &Error{Status: http.StatusBadRequest, Message: "非法 interval：" + raw}
	}
	n, err := strconv.ParseFloat(raw[:i], 64)
	if err != nil || n <= 0 {
		return 0, &Error{Status: http.StatusBadRequest, Message: "非法 interval：" + raw}
	}
	var factor float64
	switch raw[i:] {
	case "s":
		factor = 1000
	case "m":
		factor = 60_000
	case "h":
		factor = 3600_000
	case "d":
		factor = 24 * 3600_000
	default:
		return 0, &Error{Status: http.StatusBadRequest, Message: "interval 只支持 s / m / h / d"}
	}
	return int64(n * factor), nil
}

func Normalize(refID string, series []Series, limit int, deduped bool, durationMs int64) QueryResult {
	if limit <= 0 {
		limit = MaxSeries
	}
	out := EmptyResult(refID)
	out.Meta.SeriesLimit = limit
	out.Meta.Deduped = deduped
	out.Meta.DurationMs = durationMs
	truncated := false
	if len(series) > limit {
		series = series[:limit]
		truncated = true
	}
	out.Series = make([]Series, 0, len(series))
	for _, s := range series {
		labels := make(map[string]string, len(s.Labels))
		for k, v := range s.Labels {
			labels[k] = v
		}
		points := append([][2]any{}, s.Points...)
		out.Meta.DataPoints += len(points)
		out.Series = append(out.Series, Series{RefID: s.RefID, Name: s.Name, Labels: labels, Points: points})
	}
	out.Meta.SeriesReturned = len(out.Series)
	out.Meta.Truncated = truncated
	if len(out.Series) > 0 {
		out.State = "done"
	}
	return out
}
