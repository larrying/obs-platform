package doris

import (
	"context"
	"fmt"
	"log"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

const (
	serviceNamespaceExpr = "COALESCE(NULLIF(`namespace`,''),'')"
	serviceKeyExpr       = "`service`"
)

const serviceExactP95WindowMs = 24 * 3600 * 1000

func serviceStatKey(namespace, service string) string { return namespace + "\x1f" + service }

// Services 按服务聚合请求级指标（链路口径：一条 trace 一行）。
func (d *DB) Services(ctx context.Context, f store.Filter) ([]store.ServiceStat, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	w, args := d.whereTraces(f)
	activeCutoff := f.ToMs - 3600_000
	q := "SELECT " + serviceNamespaceExpr + " AS ns, " + serviceKeyExpr + " AS k, COUNT(*) AS req, " +
		"COALESCE(SUM(CASE WHEN `error_count` > 0 THEN 1 ELSE 0 END),0) AS errs, " +
		"COALESCE(SUM(`input_tokens`),0), COALESCE(SUM(`output_tokens`),0), " +
		"COALESCE(SUM(`cost_usd`),0), COALESCE(SUM(`duration_ms`),0) AS sum_dur, " +
		"COUNT(DISTINCT NULLIF(`session_id`,'')) AS sessions, " +
		"COUNT(DISTINCT COALESCE(NULLIF(`agent_id`,''),NULLIF(`agent`,''))) AS agents, " +
		"COUNT(DISTINCT CASE WHEN `start_ms` >= ? THEN COALESCE(NULLIF(`agent_id`,''),NULLIF(`agent`,'')) END) AS active_agents, " +
		"COALESCE(GROUP_CONCAT(DISTINCT NULLIF(`models`,'')),'') AS models " +
		"FROM `traces` WHERE " + w +
		" GROUP BY ns, k ORDER BY req DESC LIMIT 200"
	rows, err := d.db.QueryContext(ctx, q, append([]any{activeCutoff}, args...)...)
	if err != nil {
		return nil, fmt.Errorf("doris: services: %w", err)
	}
	defer rows.Close()

	out := []store.ServiceStat{}
	index := map[string]int{}
	for rows.Next() {
		var s store.ServiceStat
		var sumDur int64
		var models string
		if err := rows.Scan(&s.Namespace, &s.Service, &s.Requests, &s.Errors, &s.TokensIn, &s.TokensOut,
			&s.Cost, &sumDur, &s.Sessions, &s.AgentCount, &s.ActiveAgents, &models); err != nil {
			return nil, fmt.Errorf("doris: scan service: %w", err)
		}
		s.Tokens = s.TokensIn + s.TokensOut
		if s.Requests > 0 {
			s.AvgMs = float64(sumDur) / float64(s.Requests)
			s.ErrorRate = float64(s.Errors) / float64(s.Requests) * 100
		}
		s.Models = splitList(models)
		index[serviceStatKey(s.Namespace, s.Service)] = len(out)
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("doris: services: %w", err)
	}

	fill := func(p95 map[string]float64) {
		for k, v := range p95 {
			if i, ok := index[k]; ok {
				out[i].P95 = v
			}
		}
	}
	if f.FromMs > 0 && f.ToMs-f.FromMs <= serviceExactP95WindowMs {
		exact, err := d.serviceP95Exact(ctx, f)
		if err != nil {
			log.Printf("doris: services exact p95: %v", err)
		}
		fill(exact)
	} else {
		hist, err := d.serviceP95Hist(ctx, f)
		if err != nil {
			log.Printf("doris: services hist p95: %v", err)
		}
		fill(hist)
	}
	return out, nil
}

// ListServices 是服务清单的分页版（Doris 兼容路径）。
func (d *DB) ListServices(ctx context.Context, f store.Filter, limit, offset int, llmOnly bool, sortKey string, desc bool) (*store.ServiceList, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 500 {
		limit = 500
	}
	if offset < 0 {
		offset = 0
	}
	rows, err := d.Services(ctx, f)
	if err != nil {
		return nil, err
	}
	rows = store.FilterServiceStats(rows, f.ServiceText)
	if llmOnly {
		filtered := rows[:0]
		for _, s := range rows {
			if len(s.Models) > 0 || s.Tokens > 0 {
				filtered = append(filtered, s)
			}
		}
		rows = filtered
	}
	store.SortServiceStats(rows, sortKey, desc)
	list := &store.ServiceList{Services: []store.ServiceStat{}, Total: int64(len(rows))}
	for _, s := range rows {
		list.Summary.Requests += s.Requests
		list.Summary.TokensIn += s.TokensIn
		list.Summary.TokensOut += s.TokensOut
		list.Summary.Tokens += s.Tokens
		list.Summary.Cost += s.Cost
		list.Summary.Evals += s.Evals
		list.Summary.EvalPassed += s.EvalPassed
	}
	if list.Summary.Evals > 0 {
		list.Summary.EvalPassRate = float64(list.Summary.EvalPassed) / float64(list.Summary.Evals) * 100
	}
	if offset < len(rows) {
		end := offset + limit
		if end > len(rows) {
			end = len(rows)
		}
		list.Services = rows[offset:end]
	}
	return list, nil
}

func (d *DB) serviceP95Exact(ctx context.Context, f store.Filter) (map[string]float64, error) {
	w, args := d.whereTraces(f)
	q := "WITH x AS (SELECT " + serviceNamespaceExpr + " AS ns, " + serviceKeyExpr + " AS k, " +
		"`duration_ms` AS v, " +
		"ROW_NUMBER() OVER (PARTITION BY " + serviceNamespaceExpr + ", " + serviceKeyExpr + " ORDER BY `duration_ms`) AS rn, " +
		"COUNT(*) OVER (PARTITION BY " + serviceNamespaceExpr + ", " + serviceKeyExpr + ") AS n " +
		"FROM `traces` WHERE " + w + ") " +
		"SELECT ns, k, MAX(CASE WHEN rn * 100 <= n * 95 + 99 THEN v END) AS p95 FROM x GROUP BY ns, k"
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: service p95 exact: %w", err)
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var ns, k string
		var p95 float64
		if err := rows.Scan(&ns, &k, &p95); err != nil {
			return nil, err
		}
		out[serviceStatKey(ns, k)] = p95
	}
	return out, rows.Err()
}

func (d *DB) serviceP95Hist(ctx context.Context, f store.Filter) (map[string]float64, error) {
	w, args := d.whereTraces(f)
	q := "SELECT " + serviceNamespaceExpr + " AS ns, " + serviceKeyExpr + " AS k, " +
		histColumns("`duration_ms`") + " FROM `traces` WHERE " + w +
		" GROUP BY " + serviceNamespaceExpr + ", " + serviceKeyExpr
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: service p95 hist: %w", err)
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var ns, k string
		counts := make([]int64, 16)
		dest := make([]any, 0, 2+len(counts))
		dest = append(dest, &ns, &k)
		for i := range counts {
			dest = append(dest, &counts[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		out[serviceStatKey(ns, k)] = pctFromHist(counts, 0.95)
	}
	return out, rows.Err()
}

func (d *DB) ObservedServiceNamespaces(ctx context.Context, f store.Filter) ([]store.SvcNamespace, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	w, args := d.whereTraces(f)
	q := "SELECT `service`, " + serviceNamespaceExpr + " AS ns, COUNT(*) AS req FROM `traces` WHERE " + w +
		" GROUP BY `service`, " + serviceNamespaceExpr + " ORDER BY req DESC LIMIT 500"
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: observed service namespaces: %w", err)
	}
	defer rows.Close()
	out := []store.SvcNamespace{}
	for rows.Next() {
		var s store.SvcNamespace
		if err := rows.Scan(&s.Service, &s.Namespace, &s.Requests); err != nil {
			return nil, fmt.Errorf("doris: scan service namespace: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func (d *DB) SLO(ctx context.Context, f store.Filter, target float64) (*model.SLOStatus, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	if target <= 0 || target >= 100 {
		target = 99
	}
	fence, err := d.rollupFence(ctx)
	if err != nil {
		return nil, err
	}
	st := &model.SLOStatus{Target: target, WindowMs: f.ToMs - f.FromMs}
	st.Requests, st.Errors, err = d.sloCounts(ctx, f, fence)
	if err != nil {
		return nil, err
	}
	if st.Requests == 0 {
		return st, nil
	}
	st.Availability = float64(st.Requests-st.Errors) / float64(st.Requests) * 100
	st.AllowedBad = int64(float64(st.Requests) * (1 - target/100))
	st.BadEvents = st.Errors
	if st.AllowedBad > 0 {
		st.BudgetLeftPct = (1 - float64(st.BadEvents)/float64(st.AllowedBad)) * 100
	} else if st.Errors > 0 {
		st.BudgetLeftPct = -100
	} else {
		st.BudgetLeftPct = 100
	}
	st.ShortWindowMs = 3600_000
	shortF := f
	shortF.FromMs = f.ToMs - st.ShortWindowMs
	sc, se, err := d.sloCounts(ctx, shortF, fence)
	if err != nil {
		return nil, err
	}
	if sc > 0 {
		st.ShortAvail = float64(sc-se) / float64(sc) * 100
		if allowed := 1 - target/100; allowed > 0 {
			st.BurnRate = (float64(se) / float64(sc)) / allowed
		}
	}
	return st, nil
}

func (d *DB) sloCounts(ctx context.Context, f store.Filter, fence int64) (int64, int64, error) {
	if w, args, ok := sloRollupWhere(f, fence); ok {
		var req, errs int64
		if err := d.db.QueryRowContext(ctx,
			"SELECT COALESCE(SUM(`cnt`),0), COALESCE(SUM(`errors`),0) FROM `trace_1m` WHERE "+w, args...).
			Scan(&req, &errs); err != nil {
			return 0, 0, fmt.Errorf("doris: slo rollup sums: %w", err)
		}
		if req > 0 {
			return req, errs, nil
		}
	}
	w, args := d.whereTraces(f)
	var req, errs int64
	if err := d.db.QueryRowContext(ctx,
		"SELECT COUNT(*), COALESCE(SUM(CASE WHEN `error_count` > 0 THEN 1 ELSE 0 END),0) FROM `traces` WHERE "+w,
		args...).Scan(&req, &errs); err != nil {
		return 0, 0, fmt.Errorf("doris: slo detail counts: %w", err)
	}
	return req, errs, nil
}

func sloRollupWhere(f store.Filter, fence int64) (string, []any, bool) {
	if f.Team != "" || f.Agent != "" || f.Kind != "" || f.Model != "" || f.Tool != "" ||
		f.UserID != "" || f.Session != "" || f.TraceID != "" || f.SpanID != "" || len(f.TraceIDs) > 0 ||
		f.Text != "" || len(f.ExcludeText) > 0 || len(f.In) > 0 || len(f.Exclude) > 0 ||
		f.MinDurationMs > 0 || f.MaxDurationMs > 0 || f.MinCost > 0 || f.MinTokens > 0 {
		return "", nil, false
	}
	if fence <= 0 || f.FromMs <= 0 || f.ToMs <= 0 || f.ToMs > fence+60000 {
		return "", nil, false
	}
	from := ceilMinuteMs(f.FromMs)
	to := floorMinute(f.ToMs)
	if to <= from {
		return "", nil, false
	}
	var c []string
	var args []any
	eq := func(col, v string) {
		if v != "" {
			c = append(c, "`"+col+"` = ?")
			args = append(args, v)
		}
	}
	eq("tenant", f.Tenant)
	eq("env", f.Env)
	eq("namespace", f.Namespace)
	eq("service", f.Service)
	eq("status", f.Status)
	c = append(c, "`bucket_ms` >= ?", "`bucket_ms` < ?")
	args = append(args, from, to)
	return strings.Join(c, " AND "), args, true
}

func ceilMinuteMs(ms int64) int64 {
	if ms <= 0 {
		return 0
	}
	if ms%60000 == 0 {
		return ms
	}
	return (ms/60000 + 1) * 60000
}
