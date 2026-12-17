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
		GROUP_CONCAT(DISTINCT service), GROUP_CONCAT(DISTINCT models)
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
		var services, models string
		var sumDur int64
		if err := rows.Scan(&a.Namespace, &a.App, &a.Requests, &a.Errors, &a.TokensIn, &a.TokensOut,
			&a.Cost, &sumDur, &a.Sessions, &a.AgentCount, &a.ActiveAgents, &services, &models); err != nil {
			return nil, err
		}
		a.Tokens = a.TokensIn + a.TokensOut
		if a.Requests > 0 {
			a.AvgMs = float64(sumDur) / float64(a.Requests)
		}
		a.Services = splitNonEmpty(services)
		a.Models = splitNonEmpty(models)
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
