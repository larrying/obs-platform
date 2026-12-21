package sqlite

import (
	"context"
	"sort"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// Services 按服务聚合请求级指标：调用、错误、p95、Token、成本、模型和评估通过率。
func (d *DB) Services(ctx context.Context, f store.Filter) ([]store.ServiceStat, error) {
	w, args := whereTraces(f)
	// 服务主键是 (namespace, service)：两个命名空间里的同名服务必须分开。
	q := `SELECT COALESCE(NULLIF(namespace,''),'') sys, service k, COUNT(*),
		COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0),
		COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cost_usd),0),
		COALESCE(SUM(duration_ms),0),
		COUNT(DISTINCT NULLIF(session_id,'')),
		COUNT(DISTINCT COALESCE(NULLIF(agent_id,''), NULLIF(agent,''))),
		COUNT(DISTINCT CASE WHEN start_ms >= ? THEN COALESCE(NULLIF(agent_id,''), NULLIF(agent,'')) END),
		GROUP_CONCAT(DISTINCT models)
		FROM traces WHERE ` + w + ` GROUP BY sys, k ORDER BY 3 DESC LIMIT 200`
	nowMs := f.ToMs
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	qargs := append([]any{nowMs - 3600_000}, args...)
	rows, err := d.r.QueryContext(ctx, q, qargs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.ServiceStat{}
	index := map[string]int{}
	for rows.Next() {
		var s store.ServiceStat
		var models string
		var sumDur int64
		if err := rows.Scan(&s.Namespace, &s.Service, &s.Requests, &s.Errors, &s.TokensIn, &s.TokensOut,
			&s.Cost, &sumDur, &s.Sessions, &s.AgentCount, &s.ActiveAgents, &models); err != nil {
			return nil, err
		}
		s.Tokens = s.TokensIn + s.TokensOut
		if s.Requests > 0 {
			s.AvgMs = float64(sumDur) / float64(s.Requests)
			s.ErrorRate = float64(s.Errors) / float64(s.Requests) * 100
		}
		s.Models = splitNonEmpty(models)
		index[s.Namespace+"\x1f"+s.Service] = len(out)
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// 精确 p95（按服务）；口径与上面的请求数/错误数使用同一个时间窗。
	pw, pargs := whereTraces(f)
	pq := `WITH x AS (
		SELECT COALESCE(NULLIF(namespace,''),'')||char(31)||service k, duration_ms v,
		       ROW_NUMBER() OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'')||char(31)||service ORDER BY duration_ms) rn,
		       COUNT(*) OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'')||char(31)||service) n
		FROM traces WHERE ` + pw + `
	) SELECT k, MAX(CASE WHEN rn <= (n*95+99)/100 THEN v END) FROM x GROUP BY k`
	if prows, err := d.r.QueryContext(ctx, pq, pargs...); err == nil {
		for prows.Next() {
			var k string
			var v *float64
			if err := prows.Scan(&k, &v); err == nil && v != nil {
				if i, ok := index[k]; ok {
					out[i].P95 = *v
				}
			}
		}
		prows.Close()
	}

	// 评估通过率：eval_scores 通过 trace 归属到服务。
	eq := `SELECT COALESCE(NULLIF(t.namespace,''),'')||char(31)||t.service k, COUNT(*),
		SUM(CASE WHEN s.score >= COALESCE(NULLIF(s.threshold,0),0.7) THEN 1 ELSE 0 END)
		FROM eval_scores s JOIN traces t ON t.trace_id = s.trace_id
		WHERE s.ts_ms >= ? AND s.ts_ms <= ? GROUP BY k`
	if erows, err := d.r.QueryContext(ctx, eq, f.FromMs, f.ToMs); err == nil {
		for erows.Next() {
			var k string
			var total, passed int64
			if err := erows.Scan(&k, &total, &passed); err == nil {
				if i, ok := index[k]; ok {
					out[i].Evals = total
					out[i].EvalPassed = passed
					if total > 0 {
						out[i].EvalPassRate = float64(passed) / float64(total) * 100
					}
				}
			}
		}
		erows.Close()
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].Requests > out[j].Requests })
	return out, nil
}

// ListServices 是服务清单的分页版：先按整窗聚合出全部匹配服务（可按 LLM 口径
// 过滤），再在内存里截取当前页。返回的 total 是所有匹配服务数，summary 是整窗
// 汇总（分页时 KPI 不能跟着当前页跳）。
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
	w, args := whereTraces(f)
	nowMs := f.ToMs
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	llmCond := ""
	if llmOnly {
		llmCond = " HAVING COALESCE(SUM(input_tokens),0)+COALESCE(SUM(output_tokens),0) > 0" +
			" OR SUM(CASE WHEN COALESCE(models,'') <> '' THEN 1 ELSE 0 END) > 0"
	}
	q := `SELECT COALESCE(NULLIF(namespace,''),'') sys, service k, COUNT(*),
		COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0),
		COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cost_usd),0),
		COALESCE(SUM(duration_ms),0),
		COUNT(DISTINCT NULLIF(session_id,'')),
		COUNT(DISTINCT COALESCE(NULLIF(agent_id,''), NULLIF(agent,''))),
		COUNT(DISTINCT CASE WHEN start_ms >= ? THEN COALESCE(NULLIF(agent_id,''), NULLIF(agent,'')) END),
		GROUP_CONCAT(DISTINCT models)
		FROM traces WHERE ` + w + ` GROUP BY sys, k` + llmCond + ` ORDER BY 3 DESC, sys ASC, k ASC`
	qargs := append([]any{nowMs - 3600_000}, args...)
	rows, err := d.r.QueryContext(ctx, q, qargs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.ServiceStat{}
	for rows.Next() {
		var s store.ServiceStat
		var models string
		var sumDur int64
		if err := rows.Scan(&s.Namespace, &s.Service, &s.Requests, &s.Errors, &s.TokensIn, &s.TokensOut,
			&s.Cost, &sumDur, &s.Sessions, &s.AgentCount, &s.ActiveAgents, &models); err != nil {
			return nil, err
		}
		s.Tokens = s.TokensIn + s.TokensOut
		if s.Requests > 0 {
			s.AvgMs = float64(sumDur) / float64(s.Requests)
			s.ErrorRate = float64(s.Errors) / float64(s.Requests) * 100
		}
		s.Models = splitNonEmpty(models)
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out = store.FilterServiceStats(out, f.ServiceText)

	// 精确 p95：与 Services 同一口径，在排序和分页前补齐。
	pw, pargs := whereTraces(f)
	pq := `WITH x AS (
		SELECT COALESCE(NULLIF(namespace,''),'')||char(31)||service k, duration_ms v,
		       ROW_NUMBER() OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'')||char(31)||service ORDER BY duration_ms) rn,
		       COUNT(*) OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'')||char(31)||service) n
		FROM traces WHERE ` + pw + `
	) SELECT k, MAX(CASE WHEN rn <= (n*95+99)/100 THEN v END) FROM x GROUP BY k`
	allIdx := make(map[string]int, len(out))
	for i, s := range out {
		allIdx[s.Namespace+"\x1f"+s.Service] = i
	}
	if prows, err := d.r.QueryContext(ctx, pq, pargs...); err == nil {
		for prows.Next() {
			var k string
			var v *float64
			if err := prows.Scan(&k, &v); err == nil && v != nil {
				if i, ok := allIdx[k]; ok {
					out[i].P95 = *v
				}
			}
		}
		procsErr := prows.Err()
		prows.Close()
		if procsErr != nil {
			return nil, procsErr
		}
	}

	list := &store.ServiceList{Services: []store.ServiceStat{}, Total: int64(len(out))}
	allIndex := make(map[string]bool, len(out))
	for _, s := range out {
		k := s.Namespace + "\x1f" + s.Service
		allIndex[k] = true
		list.Summary.Requests += s.Requests
		list.Summary.TokensIn += s.TokensIn
		list.Summary.TokensOut += s.TokensOut
		list.Summary.Tokens += s.Tokens
		list.Summary.Cost += s.Cost
	}

	store.SortServiceStats(out, sortKey, desc)
	pageIndex := map[string]int{}
	if offset < len(out) {
		end := offset + limit
		if end > len(out) {
			end = len(out)
		}
		page := out[offset:end]
		list.Services = page
		for i, s := range page {
			pageIndex[s.Namespace+"\x1f"+s.Service] = i
		}
	}

	// 评估通过率：同一筛选窗口下的 eval_scores；整窗 summary 与当前页共用一次查询。
	eq := `SELECT COALESCE(NULLIF(t.namespace,''),'')||char(31)||t.service k, COUNT(*),
		SUM(CASE WHEN s.score >= COALESCE(NULLIF(s.threshold,0),0.7) THEN 1 ELSE 0 END)
		FROM eval_scores s JOIN (SELECT * FROM traces WHERE ` + w + `) t ON t.trace_id = s.trace_id
		WHERE s.ts_ms >= ? AND s.ts_ms <= ? GROUP BY k`
	eargs := append(append([]any{}, args...), f.FromMs, f.ToMs)
	if erows, err := d.r.QueryContext(ctx, eq, eargs...); err == nil {
		for erows.Next() {
			var k string
			var total, passed int64
			if err := erows.Scan(&k, &total, &passed); err == nil && allIndex[k] {
				list.Summary.Evals += total
				list.Summary.EvalPassed += passed
				if i, ok := pageIndex[k]; ok {
					list.Services[i].Evals = total
					list.Services[i].EvalPassed = passed
					if total > 0 {
						list.Services[i].EvalPassRate = float64(passed) / float64(total) * 100
					}
				}
			}
		}
		_ = erows.Err()
		erows.Close()
	}
	if list.Summary.Evals > 0 {
		list.Summary.EvalPassRate = float64(list.Summary.EvalPassed) / float64(list.Summary.Evals) * 100
	}
	return list, nil
}

// ObservedServiceNamespaces 返回窗口内观测到的 service → namespace 归属（链路口径）。
func (d *DB) ObservedServiceNamespaces(ctx context.Context, f store.Filter) ([]store.SvcNamespace, error) {
	w, args := whereTraces(f)
	q := `SELECT service, COALESCE(NULLIF(namespace,''),'') sys, COUNT(*)
		FROM traces WHERE ` + w + ` GROUP BY service, sys ORDER BY 3 DESC LIMIT 500`
	nowMs := f.ToMs
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	qargs := append([]any{nowMs - 3600_000}, args...)
	rows, err := d.r.QueryContext(ctx, q, qargs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.SvcNamespace{}
	for rows.Next() {
		var s store.SvcNamespace
		if err := rows.Scan(&s.Service, &s.Namespace, &s.Requests); err == nil {
			out = append(out, s)
		}
	}
	return out, rows.Err()
}
