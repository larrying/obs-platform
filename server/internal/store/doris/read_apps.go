package doris

import (
	"context"
	"fmt"
	"log"
	"sort"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 应用主键是 (namespace, app)：两个命名空间里同名的应用必须是两行，否则会把两边
// 的调用/成本合成一行（用户看到的数字就错了）。app 为空的老数据回退 service。
const (
	appNamespaceExpr = "COALESCE(NULLIF(`namespace`,''),'')"
	appKeyExpr       = "COALESCE(NULLIF(`app`,''),`service`)"
)

// appExactP95WindowMs 是「精确 p95」的窗口上限：与 SQLite 后端/应用页一致取 24h。
// 更长的窗口改用 16 桶直方图插值（pctFromHist），不为分位数排序几十天明细。
const appExactP95WindowMs = 24 * 3600 * 1000

// appStatKey 拼出 AppStat 的内存索引键；SQL 侧用两个分组列返回，避免在 Doris
// 里拼字符串（CONCAT + 不可见分隔符在 Doris 字符串函数上易踩兼容性）。
func appStatKey(namespace, app string) string { return namespace + "\x1f" + app }

// Applications 按应用聚合请求级指标（链路口径：一条 trace 一行）。
// 字段与 store.AppStat 对齐；平均值、错误率由请求数现算，p95 见下方的两段口径。
//
// trace_1m 没有 app/agent 维度，这一页始终读 traces 明细（与 SQLite 后端同一份
// 口径，两个后端的应用页数字不会打架）：一次聚合 + 一次 p95。
func (d *DB) Applications(ctx context.Context, f store.Filter) ([]store.AppStat, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	w, args := d.whereTraces(f)
	// active_agents 是「最近 1 小时有过活动的智能体」，与查询窗口长度无关。
	activeCutoff := f.ToMs - 3600_000
	q := "SELECT " + appNamespaceExpr + " AS ns, " + appKeyExpr + " AS k, COUNT(*) AS req, " +
		"COALESCE(SUM(CASE WHEN `error_count` > 0 THEN 1 ELSE 0 END),0) AS errs, " +
		"COALESCE(SUM(`input_tokens`),0), COALESCE(SUM(`output_tokens`),0), " +
		"COALESCE(SUM(`cost_usd`),0), COALESCE(SUM(`duration_ms`),0) AS sum_dur, " +
		"COUNT(DISTINCT NULLIF(`session_id`,'')) AS sessions, " +
		"COUNT(DISTINCT COALESCE(NULLIF(`agent_id`,''),NULLIF(`agent`,''))) AS agents, " +
		"COUNT(DISTINCT CASE WHEN `start_ms` >= ? THEN COALESCE(NULLIF(`agent_id`,''),NULLIF(`agent`,'')) END) AS active_agents, " +
		"COALESCE(GROUP_CONCAT(DISTINCT NULLIF(`service`,'')),'') AS services, " +
		"COALESCE(GROUP_CONCAT(DISTINCT NULLIF(`models`,'')),'') AS models, " +
		"COALESCE(GROUP_CONCAT(DISTINCT NULLIF(`app_mode`,'')),'') AS app_modes " +
		"FROM `traces` WHERE " + w +
		" GROUP BY ns, k ORDER BY req DESC LIMIT 200"
	rows, err := d.db.QueryContext(ctx, q, append([]any{activeCutoff}, args...)...)
	if err != nil {
		return nil, fmt.Errorf("doris: applications: %w", err)
	}
	defer rows.Close()

	out := []store.AppStat{}
	index := map[string]int{}
	for rows.Next() {
		var a store.AppStat
		var sumDur int64
		var services, models, appModes string
		if err := rows.Scan(&a.Namespace, &a.App, &a.Requests, &a.Errors, &a.TokensIn, &a.TokensOut,
			&a.Cost, &sumDur, &a.Sessions, &a.AgentCount, &a.ActiveAgents, &services, &models, &appModes); err != nil {
			return nil, fmt.Errorf("doris: scan application: %w", err)
		}
		a.Tokens = a.TokensIn + a.TokensOut
		if a.Requests > 0 {
			a.AvgMs = float64(sumDur) / float64(a.Requests)
			a.ErrorRate = float64(a.Errors) / float64(a.Requests) * 100
		}
		// GROUP_CONCAT 展开成 service 列表（models 列本身是逗号串，与写入侧一致）。
		a.Services = splitList(services)
		a.Models = splitList(models)
		a.AppModes = splitList(appModes)
		sort.Strings(a.AppModes)
		index[appStatKey(a.Namespace, a.App)] = len(out)
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, fmt.Errorf("doris: applications: %w", err)
	}

	// p95 与上表的请求数/错误数必须同窗口：短窗口用明细窗口函数取精确值
	// （p95 决定用户判断，直方图插值会把 2.1s 报成 1.5s），长窗口退回插值。
	fill := func(p95 map[string]float64) {
		for k, v := range p95 {
			if i, ok := index[k]; ok {
				out[i].P95 = v
			}
		}
	}
	if f.FromMs > 0 && f.ToMs-f.FromMs <= appExactP95WindowMs {
		exact, err := d.appP95Exact(ctx, f)
		if err != nil {
			// p95 失败不影响请求数/错误数：页面仍可用，但要留下可见痕迹。
			log.Printf("doris: applications exact p95: %v", err)
		}
		fill(exact)
	} else {
		hist, err := d.appP95Hist(ctx, f)
		if err != nil {
			log.Printf("doris: applications hist p95: %v", err)
		}
		fill(hist)
	}
	// 评估通过率（Evals/EvalPassed/EvalPassRate）留给 eval_scores 表落地后补：
	// Doris 侧 eval 表还没有（占位接口仍返回 errNotImplemented），这里不编造 0 通过率。
	return out, nil
}

// ListApplications 是应用清单的分页版（Doris 兼容路径）。
// Doris 的 Applications 仍受原有 LIMIT 200 约束；在窗口内应用数不超过该上限时，
// 分页/total/summary 与 SQLite 完全同口径。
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
	apps, err := d.Applications(ctx, f)
	if err != nil {
		return nil, err
	}
	apps = store.FilterAppStats(apps, f.AppText)
	if llmOnly {
		filtered := apps[:0]
		for _, a := range apps {
			if len(a.Models) > 0 || a.Tokens > 0 {
				filtered = append(filtered, a)
			}
		}
		apps = filtered
	}
	store.SortAppStats(apps, sortKey, desc)
	list := &store.AppList{Applications: []store.AppStat{}, Total: int64(len(apps))}
	for _, a := range apps {
		list.Summary.Requests += a.Requests
		list.Summary.TokensIn += a.TokensIn
		list.Summary.TokensOut += a.TokensOut
		list.Summary.Tokens += a.Tokens
		list.Summary.Cost += a.Cost
		list.Summary.Evals += a.Evals
		list.Summary.EvalPassed += a.EvalPassed
	}
	if list.Summary.Evals > 0 {
		list.Summary.EvalPassRate = float64(list.Summary.EvalPassed) / float64(list.Summary.Evals) * 100
	}
	if offset < len(apps) {
		end := offset + limit
		if end > len(apps) {
			end = len(apps)
		}
		list.Applications = apps[offset:end]
	}
	return list, nil
}

// appP95Exact 在明细上用窗口函数算精确 p95（最近秩法，与 SQLite 后端同口径：
// 第 ceil(n*0.95) 个 duration_ms）。比较写成 rn*100 <= n*95+99 而不是
// CEIL(n*0.95)：Doris 的 `/` 返回浮点，整数乘法比较才能避免 0.95 的精度误差。
func (d *DB) appP95Exact(ctx context.Context, f store.Filter) (map[string]float64, error) {
	w, args := d.whereTraces(f)
	q := "WITH x AS (SELECT " + appNamespaceExpr + " AS ns, " + appKeyExpr + " AS k, " +
		"`duration_ms` AS v, " +
		"ROW_NUMBER() OVER (PARTITION BY " + appNamespaceExpr + ", " + appKeyExpr + " ORDER BY `duration_ms`) AS rn, " +
		"COUNT(*) OVER (PARTITION BY " + appNamespaceExpr + ", " + appKeyExpr + ") AS n " +
		"FROM `traces` WHERE " + w + ") " +
		"SELECT ns, k, MAX(CASE WHEN rn * 100 <= n * 95 + 99 THEN v END) AS p95 FROM x GROUP BY ns, k"
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: app p95 exact: %w", err)
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var ns, k string
		var p95 float64
		if err := rows.Scan(&ns, &k, &p95); err != nil {
			return nil, err
		}
		out[appStatKey(ns, k)] = p95
	}
	return out, rows.Err()
}

// appP95Hist 用 16 桶直方图插值估算 p95：长窗口不做排序，只扫一次聚合。
func (d *DB) appP95Hist(ctx context.Context, f store.Filter) (map[string]float64, error) {
	w, args := d.whereTraces(f)
	q := "SELECT " + appNamespaceExpr + " AS ns, " + appKeyExpr + " AS k, " +
		histColumns("`duration_ms`") + " FROM `traces` WHERE " + w +
		" GROUP BY " + appNamespaceExpr + ", " + appKeyExpr
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: app p95 hist: %w", err)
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
		out[appStatKey(ns, k)] = pctFromHist(counts, 0.95)
	}
	return out, rows.Err()
}

// ObservedServiceNamespaces 返回窗口内观测到的 service → namespace 归属
// （链路口径）。映射表只覆盖手工配置的服务，服务列表要显示「这个服务属于哪个
// 命名空间」必须以实际数据为准；一个服务出现在多个命名空间下时全部返回，由 UI 提示。
func (d *DB) ObservedServiceNamespaces(ctx context.Context, f store.Filter) ([]store.SvcNamespace, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	w, args := d.whereTraces(f)
	q := "SELECT `service`, " + appNamespaceExpr + " AS ns, COUNT(*) AS req FROM `traces` WHERE " + w +
		" GROUP BY `service`, " + appNamespaceExpr + " ORDER BY req DESC LIMIT 500"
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

// SLO 计算可用性与错误预算（链路口径，字段与 model.SLOStatus 一致）。
// 优先读 trace_1m；窗口跨过 rollup 水位、筛选项依赖 trace_1m 没有的列、或该窗口
// 还没进 rollup（新建 SLO / 刚重启）时回退 traces 明细，避免「没接上」的假 0。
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
	// 没数据时不能给出「预算 100%」又「已破线」的矛盾结论：统一按无数据处理。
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

	// 1h 短窗燃烧率：1 = 恰好按允许的速度在烧。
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

// sloCounts 返回窗口内的请求数/错误数：rollup 覆盖且过滤条件可用时读 trace_1m，
// 否则（以及 rollup 该窗口为 0 行时）数 traces 明细。
func (d *DB) sloCounts(ctx context.Context, f store.Filter, fence int64) (int64, int64, error) {
	if w, args, ok := sloRollupWhere(f, fence); ok {
		var req, errs int64
		if err := d.db.QueryRowContext(ctx,
			"SELECT COALESCE(SUM(`cnt`),0), COALESCE(SUM(`errors`),0) FROM `trace_1m` WHERE "+w, args...).
			Scan(&req, &errs); err != nil {
			return 0, 0, fmt.Errorf("doris: slo rollup sums: %w", err)
		}
		// rollup 是分钟粒度：新建 SLO 的这一分钟可能还没进 trace_1m，0 行时用明细兜一次。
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

// sloRollupWhere 把筛选项翻译成 trace_1m 的 WHERE；ok=false 表示该过滤依赖
// trace_1m 没有的列（app/agent/user/trace/文本…）或窗口跨过水位，调用方必须回退明细。
// 只统计「完整分钟」：部分分钟不进 rollup，硬取会把窗口边界外的请求算进来。
func sloRollupWhere(f store.Filter, fence int64) (string, []any, bool) {
	if f.Team != "" || f.Agent != "" || f.App != "" || f.Kind != "" || f.Model != "" || f.Tool != "" ||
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

// ceilMinuteMs 把起始时间抬到下一个整分钟：rollup 只有完整分钟。
func ceilMinuteMs(ms int64) int64 {
	if ms <= 0 {
		return 0
	}
	if ms%60000 == 0 {
		return ms
	}
	return (ms/60000 + 1) * 60000
}
