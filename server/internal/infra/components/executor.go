package components

import (
	"context"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"sync"

	"github.com/obsplatform/obs/server/internal/metrics"
)

type KPI struct {
	ID    string   `json:"id"`
	Label string   `json:"label"`
	Unit  string   `json:"unit"`
	Query string   `json:"query"`
	Value *float64 `json:"value"`
}

type InstanceRow struct {
	ID     string              `json:"id"`
	Labels map[string]string   `json:"labels"`
	Values map[string]*float64 `json:"values"`
}

type SeriesResult struct {
	ID    string           `json:"id"`
	Label string           `json:"label"`
	Unit  string           `json:"unit"`
	Query string           `json:"query"`
	Data  []metrics.Series `json:"data"`
}

type Executor struct {
	src metrics.Source
	sem chan struct{}
}

func NewExecutor(src metrics.Source) *Executor {
	return &Executor{src: src, sem: make(chan struct{}, 4)}
}

func (e *Executor) Presence(ctx context.Context, spec ComponentSpec, to int64) (bool, []string, error) {
	series, err := e.instant(ctx, spec.PresenceQuery, to)
	if err != nil {
		return false, nil, err
	}
	names := map[string]bool{}
	for _, item := range series {
		name := item.Labels[spec.InstanceLabel]
		if name == "" {
			name = item.Labels["instance"]
		}
		if name != "" {
			names[name] = true
		}
	}
	if len(names) == 0 && len(series) > 0 {
		return true, []string{}, nil
	}
	out := make([]string, 0, len(names))
	for name := range names {
		out = append(out, name)
	}
	sort.Strings(out)
	return len(out) > 0, out, nil
}

func (e *Executor) Overview(ctx context.Context, spec ComponentSpec, to int64) ([]KPI, error) {
	out := make([]KPI, len(spec.Overview))
	var wg sync.WaitGroup
	for i, metric := range spec.Overview {
		wg.Add(1)
		go func(idx int, m MetricSpec) {
			defer wg.Done()
			out[idx] = KPI{ID: m.ID, Label: m.Label, Unit: m.Unit, Query: m.Query}
			series, err := e.instant(ctx, m.Query, to)
			if err == nil && len(series) > 0 {
				if v, ok := lastValue(series[0]); ok {
					out[idx].Value = &v
				}
			}
		}(i, metric)
	}
	wg.Wait()
	return out, nil
}

// OverviewSeries evaluates the same overview MetricSpecs over the selected
// range. KPI values and the summary chart therefore share query definitions.
func (e *Executor) OverviewSeries(
	ctx context.Context,
	spec ComponentSpec,
	from, to, stepMs int64,
) ([]SeriesResult, error) {
	out := make([]SeriesResult, len(spec.Overview))
	var wg sync.WaitGroup
	for i, metric := range spec.Overview {
		wg.Add(1)
		go func(idx int, m MetricSpec) {
			defer wg.Done()
			result := SeriesResult{ID: m.ID, Label: m.Label, Unit: m.Unit, Query: m.Query}
			result.Data, _ = e.rangeQuery(ctx, m.Query, from, to, stepMs)
			if result.Data == nil {
				result.Data = []metrics.Series{}
			}
			out[idx] = result
		}(i, metric)
	}
	wg.Wait()
	return out, nil
}

func (e *Executor) Instances(ctx context.Context, spec ComponentSpec, to int64, q string) ([]InstanceRow, error) {
	query := spec.PresenceQuery
	if q = strings.TrimSpace(q); q != "" {
		query = injectMatcher(query, spec.InstanceLabel, q)
	}
	series, err := e.instant(ctx, query, to)
	if err != nil {
		return nil, err
	}
	rows := map[string]*InstanceRow{}
	for _, item := range series {
		id := item.Labels[spec.InstanceLabel]
		if id == "" {
			id = item.Labels["instance"]
		}
		if id == "" {
			continue
		}
		rows[id] = &InstanceRow{ID: id, Labels: item.Labels, Values: map[string]*float64{}}
	}
	if len(rows) == 0 {
		return []InstanceRow{}, nil
	}
	cols := make([][]metrics.Series, len(spec.InstanceCols))
	colErr := make([]error, len(spec.InstanceCols))
	var wg sync.WaitGroup
	for i, metric := range spec.InstanceCols {
		wg.Add(1)
		go func(idx int, m MetricSpec) {
			defer wg.Done()
			cols[idx], colErr[idx] = e.instant(ctx, m.Query, to)
		}(i, metric)
	}
	wg.Wait()
	for i, metric := range spec.InstanceCols {
		if colErr[i] != nil {
			continue
		}
		for _, s := range cols[i] {
			id := s.Labels[spec.InstanceLabel]
			if id == "" {
				id = s.Labels["instance"]
			}
			row, ok := rows[id]
			if !ok {
				continue
			}
			if v, ok := lastValue(s); ok {
				vv := v
				row.Values[metric.ID] = &vv
			}
		}
	}
	out := make([]InstanceRow, 0, len(rows))
	for _, row := range rows {
		out = append(out, *row)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].ID < out[j].ID })
	return out, nil
}

func (e *Executor) InstanceSeries(ctx context.Context, spec ComponentSpec, instance string, from, to, stepMs int64) ([]SeriesResult, error) {
	out := make([]SeriesResult, len(spec.InstanceSeries))
	var wg sync.WaitGroup
	for i, metric := range spec.InstanceSeries {
		wg.Add(1)
		go func(idx int, m MetricSpec) {
			defer wg.Done()
			query := strings.ReplaceAll(m.Query, "${instance}", escapeLabel(instance))
			result := SeriesResult{ID: m.ID, Label: m.Label, Unit: m.Unit, Query: query}
			result.Data, _ = e.rangeQuery(ctx, query, from, to, stepMs)
			if result.Data == nil {
				result.Data = []metrics.Series{}
			}
			out[idx] = result
		}(i, metric)
	}
	wg.Wait()
	return out, nil
}

func (e *Executor) instant(ctx context.Context, expr string, to int64) ([]metrics.Series, error) {
	select {
	case e.sem <- struct{}{}:
		defer func() { <-e.sem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return e.src.Instant(ctx, metrics.Query{Expr: expr, FromMs: to, ToMs: to})
}

func (e *Executor) rangeQuery(ctx context.Context, expr string, from, to, step int64) ([]metrics.Series, error) {
	select {
	case e.sem <- struct{}{}:
		defer func() { <-e.sem }()
	case <-ctx.Done():
		return nil, ctx.Err()
	}
	return e.src.Range(ctx, metrics.Query{Expr: expr, FromMs: from, ToMs: to, StepMs: step})
}

func injectMatcher(query, label, q string) string {
	matcher := label + `=~"` + promRegexMatcher(q) + `"`
	open := strings.Index(query, "{")
	if open < 0 {
		return query + "{" + matcher + "}"
	}
	closeOffset := strings.Index(query[open:], "}")
	if closeOffset < 0 {
		return query
	}
	close := open + closeOffset
	inner := strings.TrimSpace(query[open+1 : close])
	if inner != "" {
		inner += ","
	}
	return query[:open+1] + inner + matcher + query[close:]
}

func promRegexMatcher(q string) string {
	escaped := regexp.QuoteMeta(q)
	escaped = strings.ReplaceAll(escaped, `\`, `\\`)
	escaped = strings.ReplaceAll(escaped, `"`, `\"`)
	return escaped
}

func escapeLabel(v string) string {
	v = strings.ReplaceAll(v, `\`, `\\`)
	v = strings.ReplaceAll(v, `"`, `\"`)
	v = strings.ReplaceAll(v, "\n", `\n`)
	return v
}

func lastValue(series metrics.Series) (float64, bool) {
	for i := len(series.Points) - 1; i >= 0; i-- {
		if v, ok := series.Points[i][1].(float64); ok {
			return v, true
		}
	}
	return 0, false
}

func ErrorText(spec ComponentSpec) string {
	return fmt.Sprintf("%s (%s): %s", spec.DisplayName, spec.Exporter, spec.PresenceQuery)
}
