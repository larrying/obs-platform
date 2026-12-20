package sqlite

import (
	"context"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// Applications 按“应用”（Datadog 的 ml_app）聚合请求级指标：
// 调用、错误、p95、Token、成本、涉及的 service/model，以及评估通过率。
// 老数据 app 为空时按 service 兜底。
func (d *DB) Applications(ctx context.Context, f store.Filter) ([]store.AppStat, error) {
	w, args := whereTraces(f)
	// 应用主键是 (namespace, app)：两个命名空间里都叫 support-bot 的应用必须是两行，
	// 否则会把两边的调用/成本/评估合成一个（用户看到的数字就错了）。
	q := `SELECT COALESCE(NULLIF(namespace,''),'') sys, COALESCE(NULLIF(app,''), service) k, COUNT(*),
		COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0),
		COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cost_usd),0),
		COALESCE(SUM(duration_ms),0),
		COUNT(DISTINCT NULLIF(session_id,'')),
		COUNT(DISTINCT COALESCE(NULLIF(agent_id,''), NULLIF(agent,''))),
		COUNT(DISTINCT CASE WHEN start_ms >= ? THEN COALESCE(NULLIF(agent_id,''), NULLIF(agent,'')) END),
		GROUP_CONCAT(DISTINCT service), GROUP_CONCAT(DISTINCT models),
		COALESCE(GROUP_CONCAT(DISTINCT NULLIF(app_mode,'')),'')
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
	out := []store.AppStat{}
	index := map[string]int{}
	for rows.Next() {
		var a store.AppStat
		var services, models, appModes string
		var sumDur int64
		if err := rows.Scan(&a.Namespace, &a.App, &a.Requests, &a.Errors, &a.TokensIn, &a.TokensOut,
			&a.Cost, &sumDur, &a.Sessions, &a.AgentCount, &a.ActiveAgents, &services, &models, &appModes); err != nil {
			return nil, err
		}
		a.Tokens = a.TokensIn + a.TokensOut
		if a.Requests > 0 {
			a.AvgMs = float64(sumDur) / float64(a.Requests)
		}
		a.Services = splitNonEmpty(services)
		a.Models = splitNonEmpty(models)
		a.AppModes = splitNonEmpty(appModes)
		sort.Strings(a.AppModes)
		if a.Requests > 0 {
			a.ErrorRate = float64(a.Errors) / float64(a.Requests) * 100
		}
		index[a.Namespace+"\x1f"+a.App] = len(out)
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	// 精确 p95（按应用）
	// p95 必须和同屏的「请求数/错误数」用同一个时间窗：早先这里 clamp 到 24h，
	// 选 7 天时 p95 只代表最近一天（与计数口径不一致，数字对不上接口）。
	pw, pargs := whereTraces(f)
	pq := `WITH x AS (
		SELECT COALESCE(NULLIF(namespace,''),'')||char(31)||COALESCE(NULLIF(app,''), service) k, duration_ms v,
		       ROW_NUMBER() OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'')||char(31)||COALESCE(NULLIF(app,''), service) ORDER BY duration_ms) rn,
		       COUNT(*) OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'')||char(31)||COALESCE(NULLIF(app,''), service)) n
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

	// 评估通过率：eval_scores 通过 trace 归属到应用
	eq := `SELECT COALESCE(NULLIF(t.namespace,''),'')||char(31)||COALESCE(NULLIF(t.app,''), t.service) k, COUNT(*),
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
	_ = strings.TrimSpace
	return out, nil
}

// ListApplications 是应用清单的分页版：先按整窗聚合出全部匹配应用（可按 LLM 口径
// 过滤），再在内存里截取当前页。返回的 total 是所有匹配应用数，summary 是整窗
// 汇总（分页时 KPI 不能跟着当前页跳）。筛选/排序与 Applications 保持同一口径。
func (d *DB) ListApplications(ctx context.Context, f store.Filter, limit, offset int, llmOnly bool, sortKey string, desc bool) (*store.AppList, error) {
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
		// 与页面原来的客户端口径一致：有模型，或有 token，才算 LLM 应用；
		// 否则只是普通服务（app 回退成了 service 名）。必须在分页前过滤。
		llmCond = " HAVING COALESCE(SUM(input_tokens),0)+COALESCE(SUM(output_tokens),0) > 0" +
			" OR SUM(CASE WHEN COALESCE(models,'') <> '' THEN 1 ELSE 0 END) > 0"
	}
	q := `SELECT COALESCE(NULLIF(namespace,''),'') sys, COALESCE(NULLIF(app,''), service) k, COUNT(*),
		COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0),
		COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0), COALESCE(SUM(cost_usd),0),
		COALESCE(SUM(duration_ms),0),
		COUNT(DISTINCT NULLIF(session_id,'')),
		COUNT(DISTINCT COALESCE(NULLIF(agent_id,''), NULLIF(agent,''))),
		COUNT(DISTINCT CASE WHEN start_ms >= ? THEN COALESCE(NULLIF(agent_id,''), NULLIF(agent,'')) END),
		GROUP_CONCAT(DISTINCT service), GROUP_CONCAT(DISTINCT models),
		COALESCE(GROUP_CONCAT(DISTINCT NULLIF(app_mode,'')),'')
		FROM traces WHERE ` + w + ` GROUP BY sys, k` + llmCond + ` ORDER BY 3 DESC, sys ASC, k ASC`
	qargs := append([]any{nowMs - 3600_000}, args...)
	rows, err := d.r.QueryContext(ctx, q, qargs...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.AppStat{}
	for rows.Next() {
		var a store.AppStat
		var services, models, appModes string
		var sumDur int64
		if err := rows.Scan(&a.Namespace, &a.App, &a.Requests, &a.Errors, &a.TokensIn, &a.TokensOut,
			&a.Cost, &sumDur, &a.Sessions, &a.AgentCount, &a.ActiveAgents, &services, &models, &appModes); err != nil {
			return nil, err
		}
		a.Tokens = a.TokensIn + a.TokensOut
		if a.Requests > 0 {
			a.AvgMs = float64(sumDur) / float64(a.Requests)
			a.ErrorRate = float64(a.Errors) / float64(a.Requests) * 100
		}
		a.Services = splitNonEmpty(services)
		a.Models = splitNonEmpty(models)
		a.AppModes = splitNonEmpty(appModes)
		sort.Strings(a.AppModes)
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out = store.FilterAppStats(out, f.AppText)

	// 精确 p95：按整窗聚合后的全部应用算，排序（尤其是 sort=p95）和分页前都要有值。
	// 口径与 Applications 相同，避免第 2 页排序结果与第 1 页不一致。
	pw, pargs := whereTraces(f)
	pq := `WITH x AS (
		SELECT COALESCE(NULLIF(namespace,''),'')||char(31)||COALESCE(NULLIF(app,''), service) k, duration_ms v,
		       ROW_NUMBER() OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'')||char(31)||COALESCE(NULLIF(app,''), service) ORDER BY duration_ms) rn,
		       COUNT(*) OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'')||char(31)||COALESCE(NULLIF(app,''), service)) n
		FROM traces WHERE ` + pw + `
	) SELECT k, MAX(CASE WHEN rn <= (n*95+99)/100 THEN v END) FROM x GROUP BY k`
	allIdx := make(map[string]int, len(out))
	for i, a := range out {
		allIdx[a.Namespace+"\x1f"+a.App] = i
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

	list := &store.AppList{Applications: []store.AppStat{}, Total: int64(len(out))}
	allIndex := make(map[string]bool, len(out))
	for _, a := range out {
		k := a.Namespace + "\x1f" + a.App
		allIndex[k] = true
		list.Summary.Requests += a.Requests
		list.Summary.TokensIn += a.TokensIn
		list.Summary.TokensOut += a.TokensOut
		list.Summary.Tokens += a.Tokens
		list.Summary.Cost += a.Cost
	}

	store.SortAppStats(out, sortKey, desc)
	pageIndex := map[string]int{}
	if offset < len(out) {
		end := offset + limit
		if end > len(out) {
			end = len(out)
		}
		page := out[offset:end]
		list.Applications = page
		for i, a := range page {
			pageIndex[a.Namespace+"\x1f"+a.App] = i
		}
	}

	// 评估通过率：同一筛选窗口下的 eval_scores；整窗 summary 与当前页共用一次查询。
	eq := `SELECT COALESCE(NULLIF(t.namespace,''),'')||char(31)||COALESCE(NULLIF(t.app,''), t.service) k, COUNT(*),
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
					list.Applications[i].Evals = total
					list.Applications[i].EvalPassed = passed
					if total > 0 {
						list.Applications[i].EvalPassRate = float64(passed) / float64(total) * 100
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
// 服务列表要显示“这个服务属于哪个命名空间”，映射表只覆盖手工配置的服务，
// 这里以实际数据为准；一个服务出现多个命名空间时全部返回，由 UI 决定如何提示。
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
