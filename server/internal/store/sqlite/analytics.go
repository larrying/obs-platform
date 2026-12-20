package sqlite

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// Analytics implements multi-dimension group-by over the 1-minute rollups.
// This is the backend for the explorer's "Analyze / Top List" view.
func (d *DB) Analytics(ctx context.Context, f store.Filter, dims []string, metric string) ([]model.BreakdownRow, error) {
	d.ensureRollup(ctx, f.ToMs)
	if len(dims) == 0 {
		return nil, fmt.Errorf("group_by is required")
	}
	if len(dims) > 2 {
		dims = dims[:2]
	}
	// agent 维度按链路归属聚合：LLM span 上通常不带 agent 名，
	// 直接按 span 分组会全落到 (unknown)，token/成本也全为 0。
	if len(dims) == 1 && strings.ToLower(dims[0]) == "agent" {
		return d.AgentBreakdown(ctx, f)
	}
	cols := make([]string, 0, len(dims))
	for _, d0 := range dims {
		c, ok := rollupColumns[strings.ToLower(d0)]
		if !ok || c == "" {
			// rollup 没这个维度（例如 name/endpoint）：直接走明细，别报 400
			if _, rawOK := spanLeafCols[strings.ToLower(d0)]; rawOK {
				return d.analyticsRaw(ctx, clampRaw(f, 6*3600_000), dims, metric)
			}
			return nil, fmt.Errorf("unsupported group_by %q", d0)
		}
		cols = append(cols, c)
	}
	// 刚入库的前几秒 rollup 还没跟上：直接扫原始 span，别让“刚发完数据分组是空的”。
	if !d.hasRollup(ctx, f.FromMs, f.ToMs) {
		// 与 Series/Overview 一致：先尽量补齐最近几分钟，再对窗口做钳制，
		// 否则首次大批量导入会把整个窗口扫一遍并抢写锁。
		d.ensureRollup(ctx, f.ToMs)
		if rows, err := d.analyticsRaw(ctx, clampRaw(f, 6*3600_000), dims, metric); err == nil {
			return rows, nil
		}
	}
	w, args, ok := rollupWhereFull(f, rollupColumns)
	if !ok {
		// 表达式翻译不到 rollup（属性/范围条件）→ 走明细，而不是报 400。
		// 之前会在 rollup 追上来的那一刻把「本来能用的分组视图」变成错误。
		return d.analyticsRaw(ctx, clampRaw(f, 6*3600_000), dims, metric)
	}
	sel := make([]string, len(cols))
	for i, c := range cols {
		sel[i] = fmt.Sprintf("COALESCE(NULLIF(%s,''),'(unknown)')", c)
	}
	// 维度是 span 属性时（model/prompt/provider/tool/agent），口径必须是
	// “承载该属性的 span”。否则 service×model 会把 agent 根 span 也算一遍，
	// 8 次调用显示成 16 次、还多出一堆 (unknown)。
	for _, d0 := range dims {
		if cond, cargs := kindCond(f, strings.ToLower(d0)); cond != "" {
			w += cond
			args = append(args, cargs...)
			break
		}
	}
	q := fmt.Sprintf(`SELECT %s, SUM(cnt), SUM(errors), SUM(sum_dur), SUM(sum_in+sum_out), SUM(cost), %s
		FROM metrics_1m WHERE %s GROUP BY %s ORDER BY 2 DESC LIMIT 200`,
		strings.Join(sel, ","), sumCols(""), w, strings.Join(sel, ","))
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	out := make([]model.BreakdownRow, 0, 32)
	var total int64
	for rows.Next() {
		keys := make([]string, len(cols))
		dest := make([]any, 0, len(cols)+5+16)
		for i := range keys {
			dest = append(dest, &keys[i])
		}
		var cnt, errs, sumDur, tokens int64
		var cost float64
		counts := make([]int64, 16)
		dest = append(dest, &cnt, &errs, &sumDur, &tokens, &cost)
		for i := range counts {
			dest = append(dest, &counts[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		key := keys[0]
		if len(keys) > 1 {
			key += " · " + keys[1]
		}
		r := model.BreakdownRow{Key: key, Count: cnt, Errors: errs, Tokens: tokens, CostUSD: cost}
		if cnt > 0 {
			r.AvgMs = float64(sumDur) / float64(cnt)
		}
		r.P95 = pctFromHist(counts, 0.95)
		total += cnt
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		if total > 0 {
			out[i].Share = float64(out[i].Count) / float64(total) * 100
		}
	}
	// 分组表的 p95 之前只有直方图插值（12 条链路会算出 1.56s，真实 2.1s）。
	// 窗口不大时按明细算精确值——分组表就是拿来判断“哪个模型慢”的。
	if f.ToMs-f.FromMs <= 24*3600_000 {
		if exact, err := d.exactP95Dims(ctx, clampRaw(f, 24*3600_000), dims); err == nil {
			for i := range out {
				if v, ok := exact[out[i].Key]; ok {
					out[i].P95 = v
				}
			}
		}
	}
	sortRowsByMetric(out, metric)
	return out, nil
}

// exactP95Dims 按一到两个维度算精确 p95（最近秩），key 与 Analytics 的拼接规则一致。
func (d *DB) exactP95Dims(ctx context.Context, f store.Filter, dims []string) (map[string]float64, error) {
	cols := make([]string, 0, len(dims))
	for _, d0 := range dims {
		c, ok := spanLeafCols[strings.ToLower(d0)]
		if !ok || c == "" {
			return nil, fmt.Errorf("unsupported group_by %q", d0)
		}
		cols = append(cols, c)
	}
	w, args := whereSpans(f)
	for _, d0 := range dims {
		if cond, cargs := kindCond(f, strings.ToLower(d0)); cond != "" {
			w += cond
			args = append(args, cargs...)
			break
		}
	}
	part := strings.Join(cols, ", ")
	sel := make([]string, len(cols))
	for i, c := range cols {
		sel[i] = "COALESCE(NULLIF(" + c + ",''),'(unknown)')"
	}
	q := fmt.Sprintf(`WITH x AS (
		SELECT %s AS k1%s, duration_ms v,
		       ROW_NUMBER() OVER (PARTITION BY %s ORDER BY duration_ms) rn,
		       COUNT(*) OVER (PARTITION BY %s) n
		FROM spans WHERE %s
	) SELECT k1%s, MAX(CASE WHEN rn <= (n*95+99)/100 THEN v END) FROM x GROUP BY k1%s`,
		sel[0], func() string {
			if len(sel) > 1 {
				return ", " + sel[1] + " AS k2"
			}
			return ""
		}(), part, part, w,
		func() string {
			if len(sel) > 1 {
				return ", k2"
			}
			return ""
		}(),
		func() string {
			if len(sel) > 1 {
				return ", k2"
			}
			return ""
		}())
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var k1 string
		var k2 *string
		var v *float64
		var dest []any
		dest = append(dest, &k1)
		if len(cols) > 1 {
			dest = append(dest, &k2)
		}
		dest = append(dest, &v)
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		if v == nil {
			continue
		}
		key := k1
		if k2 != nil {
			key += " · " + *k2
		}
		out[key] = *v
	}
	return out, rows.Err()
}

func sortRowsByMetric(rows []model.BreakdownRow, metric string) {
	less := func(a, b model.BreakdownRow) bool { return a.Count > b.Count }
	switch metric {
	case "errors":
		less = func(a, b model.BreakdownRow) bool { return a.Errors > b.Errors }
	case "cost":
		less = func(a, b model.BreakdownRow) bool { return a.CostUSD > b.CostUSD }
	case "p95":
		less = func(a, b model.BreakdownRow) bool { return a.P95 > b.P95 }
	case "tokens":
		less = func(a, b model.BreakdownRow) bool { return a.Tokens > b.Tokens }
	case "error_rate":
		less = func(a, b model.BreakdownRow) bool {
			ra, rb := 0.0, 0.0
			if a.Count > 0 {
				ra = float64(a.Errors) / float64(a.Count)
			}
			if b.Count > 0 {
				rb = float64(b.Errors) / float64(b.Count)
			}
			return ra > rb
		}
	}
	sort.SliceStable(rows, func(i, j int) bool { return less(rows[i], rows[j]) })
}

// SLO computes availability and error budget from the trace rollups.
// TracesBreakdown aggregates the traces table (request-level RED), which is
// what a service page should show: one row per request, not per span. Span-level
// numbers dilute error rates on services with many child spans.
func (d *DB) TracesBreakdown(ctx context.Context, f store.Filter, field string, limit int) ([]model.BreakdownRow, error) {
	d.ensureRollup(ctx, f.ToMs)
	// namespace 不在 trace_1m 里（rollup 未加该维度），直接走 traces 明细，
	// 口径与 /applications 一致（链路级，不是 span 级）。
	if field == "namespace" {
		w, args := whereTraces(f)
		q := fmt.Sprintf(`SELECT COALESCE(NULLIF(namespace,''),'(unknown)') k, COUNT(*),
			SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END), COALESCE(SUM(duration_ms),0),
			SUM(input_tokens), SUM(output_tokens), SUM(cost_usd), %s
			FROM traces WHERE %s GROUP BY k ORDER BY 2 DESC LIMIT 100`,
			strings.Repeat("0,", 15)+"0", w)
		rows := d.scanBreakdown(ctx, q, args)
		if rows == nil {
			return []model.BreakdownRow{}, nil
		}
		// B-05/D-36：namespace 分组此前用 16 个全 0 的直方图占位，P95 恒为 0。
		// 24h 内走明细窗口函数算精确 P95（与 service/app 同一最近秩口径）。
		if f.ToMs-f.FromMs <= 24*3600_000 {
			if exact, err := d.exactP95Traces(ctx, clampRaw(f, 24*3600_000), "namespace"); err == nil {
				for i := range rows {
					if v, ok := exact[rows[i].Key]; ok {
						rows[i].P95 = v
					}
				}
			}
		}
		return rows, nil
	}
	if field == "app" {
		// app 不在 trace_1m 的维度里，但「按应用看请求量/耗时」是应用页的核心，
		// 走明细（与 /applications 同一份 traces 表，口径天然一致）。
		w, args := whereTraces(f)
		q := fmt.Sprintf(`SELECT COALESCE(NULLIF(app,''),'(unknown)') k, COUNT(*),
			COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0),
			COALESCE(SUM(duration_ms),0), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
			COALESCE(SUM(cost_usd),0), %s
			FROM traces WHERE %s GROUP BY k ORDER BY 2 DESC LIMIT 100`,
			strings.Repeat("0,", 15)+"0", w)
		rows := d.scanBreakdown(ctx, q, args)
		if rows == nil {
			rows = []model.BreakdownRow{}
		}
		// 直方图占位 0：应用页要真实 p95，窗口不大时按明细算精确值。
		if f.ToMs-f.FromMs <= 24*3600_000 {
			if exact, err := d.exactP95Traces(ctx, clampRaw(f, 24*3600_000), "app"); err == nil {
				for i := range rows {
					if v, ok := exact[rows[i].Key]; ok {
						rows[i].P95 = v
					}
				}
			}
		}
		return rows, nil
	}
	col, ok := map[string]string{"service": "service", "env": "env", "status": "status", "tenant": "tenant"}[field]
	if !ok {
		return nil, fmt.Errorf("unsupported trace breakdown field %q", field)
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	// app 不在 trace_1m 里：带 app 过滤时必须按 traces 明细聚合，否则服务维度会混入其他应用。
	if f.App != "" {
		w, args := whereTraces(clampRaw(f, 24*3600_000))
		q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(unknown)') k, COUNT(*),
			COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0),
			COALESCE(SUM(duration_ms),0), COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
			COALESCE(SUM(cost_usd),0), %s
			FROM traces WHERE %s GROUP BY k ORDER BY 2 DESC LIMIT %d`,
			col, strings.Repeat("0,", 15)+"0", w, limit)
		rows := d.scanBreakdown(ctx, q, args)
		if rows == nil {
			rows = []model.BreakdownRow{}
		}
		if f.ToMs-f.FromMs <= 24*3600_000 {
			if exact, err := d.exactP95Traces(ctx, clampRaw(f, 24*3600_000), field); err == nil {
				for i := range rows {
					if v, ok := exact[rows[i].Key]; ok {
						rows[i].P95 = v
					}
				}
			}
		}
		return rows, nil
	}
	w, args := traceRollupWhere(f)
	// trace_1m 没有 duration_ms，直方图桶已经算好（b0..b15），直接求和
	// scanBreakdown 期望 (key,count,errors,sum_dur,tokens,cost,16 桶)；trace_1m 没有
	// sum_dur，用 0 占位（平均耗时由 UI 从 p95 侧回避，不编造）。
	// trace_1m 之前没有 sum_dur（只有直方图桶），平均耗时只能给 0；本轮补列后
	// 新数据是精确和，老数据为 0 时下面再用明细 AVG 回填。
	q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(unknown)') k, SUM(cnt), SUM(errors),
		SUM(sum_dur), SUM(sum_in), SUM(sum_out), SUM(cost), %s
		FROM trace_1m WHERE %s GROUP BY k ORDER BY 2 DESC LIMIT %d`, col, histCols, w, limit)
	rows := d.scanBreakdown(ctx, q, args)
	if rows == nil {
		rows = []model.BreakdownRow{}
	}
	// 平均耗时：优先用 rollup 的 sum_dur；老数据（补列前写入）为 0，回退明细 AVG。
	// AVG 是一次顺序聚合（不像 p95 需要排序），窗口内全量扫描也可接受。
	if avg, err := d.exactAvgTraces(ctx, f, field); err == nil {
		for i := range rows {
			if rows[i].AvgMs > 0 {
				continue
			}
			if v, ok := avg[rows[i].Key]; ok {
				rows[i].AvgMs = v
			}
		}
	}
	// trace_1m 只有直方图桶：12 条链路插值出 1.56s，真实 95 分位是 2.1s。
	// 应用页的 p95 直接决定用户判断，窗口不大时按明细算精确值。
	if f.ToMs-f.FromMs <= 24*3600_000 {
		if exact, err := d.exactP95Traces(ctx, clampRaw(f, 24*3600_000), field); err == nil {
			for i := range rows {
				if v, ok := exact[rows[i].Key]; ok {
					rows[i].P95 = v
				}
			}
		}
	}
	return rows, nil
}

// AgentBreakdown 按链路归属聚合 agent：token/成本来自整条链路，
// 而不是 agent 根 span（根 span 上没有 token，之前"按 Agent 成本"全是 0）。
func (d *DB) AgentBreakdown(ctx context.Context, f store.Filter) ([]model.BreakdownRow, error) {
	w, args := whereTraces(clampRaw(f, 24*3600_000))
	q := `SELECT COALESCE(NULLIF(agent,''),'(unknown)') k, COUNT(*),
		COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0),
		COALESCE(SUM(duration_ms),0),
		COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
		COALESCE(SUM(cost_usd),0)
		FROM traces WHERE ` + w + ` GROUP BY k ORDER BY 2 DESC LIMIT 50`
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.BreakdownRow
	var total int64
	for rows.Next() {
		var r model.BreakdownRow
		var sumDur int64
		if err := rows.Scan(&r.Key, &r.Count, &r.Errors, &sumDur, &r.TokensIn, &r.TokensOut, &r.CostUSD); err != nil {
			return nil, err
		}
		r.Tokens = r.TokensIn + r.TokensOut
		if r.Count > 0 {
			r.AvgMs = float64(sumDur) / float64(r.Count)
		}
		total += r.Count
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		if total > 0 {
			out[i].Share = float64(out[i].Count) / float64(total) * 100
		}
	}
	return out, nil
}

func (d *DB) SLO(ctx context.Context, f store.Filter, target float64) (*model.SLOStatus, error) {
	d.ensureRollup(ctx, f.ToMs)
	if target <= 0 || target >= 100 {
		target = 99
	}
	st := &model.SLOStatus{Target: target, WindowMs: f.ToMs - f.FromMs}
	useRaw := f.App != "" || !d.hasRollup(ctx, f.FromMs, f.ToMs)
	if !useRaw {
		w, args := traceRollupWhere(f)
		if err := d.r.QueryRowContext(ctx,
			"SELECT COALESCE(SUM(cnt),0), COALESCE(SUM(errors),0) FROM trace_1m WHERE "+w, args...).
			Scan(&st.Requests, &st.Errors); err != nil {
			return nil, err
		}
		// rollup 是分钟粒度：刚接入的 SLO 可能这一分钟还没进 trace_1m。
		// 数到 0 时再用明细兜一次，避免“新建 SLO 立刻显示无数据”。
		useRaw = st.Requests == 0
	}
	if useRaw {
		// rollup 还没覆盖这个窗口（刚接入/刚重启）→ 直接数明细，
		// 否则新建的 SLO 会是 0 请求，看起来像“没接上”。
		w, args := whereTraces(f)
		if err := d.r.QueryRowContext(ctx,
			"SELECT COUNT(*), COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0) FROM traces WHERE "+w, args...).
			Scan(&st.Requests, &st.Errors); err != nil {
			return nil, err
		}
	}
	if st.Requests > 0 {
		st.Availability = float64(st.Requests-st.Errors) / float64(st.Requests) * 100
	}
	// 没数据时不能给出“预算 100%”又“已破线”的矛盾结论：统一按无数据处理。
	if st.Requests == 0 {
		st.Availability = 0
		st.AllowedBad = 0
		st.BadEvents = 0
		st.BudgetLeftPct = 0
		return st, nil
	}
	// Error budget: how many failures were allowed in this window.
	st.AllowedBad = int64(float64(st.Requests) * (1 - target/100))
	st.BadEvents = st.Errors
	if st.AllowedBad > 0 {
		st.BudgetLeftPct = (1 - float64(st.BadEvents)/float64(st.AllowedBad)) * 100
	} else if st.Errors > 0 {
		st.BudgetLeftPct = -100
	} else {
		st.BudgetLeftPct = 100
	}
	// Burn rate vs a 1h short window.
	st.ShortWindowMs = 3600_000
	shortF := f
	shortF.FromMs = f.ToMs - 3600_000
	var sc, se int64
	var shortErr error
	if f.App == "" {
		sw, sargs := traceRollupWhere(shortF)
		shortErr = d.r.QueryRowContext(ctx,
			"SELECT COALESCE(SUM(cnt),0), COALESCE(SUM(errors),0) FROM trace_1m WHERE "+sw, sargs...).
			Scan(&sc, &se)
	} else {
		sw, sargs := whereTraces(shortF)
		shortErr = d.r.QueryRowContext(ctx,
			"SELECT COUNT(*), COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0) FROM traces WHERE "+sw, sargs...).
			Scan(&sc, &se)
	}
	if shortErr == nil && sc > 0 {
		st.ShortAvail = float64(sc-se) / float64(sc) * 100
		allowedRate := 1 - target/100
		if allowedRate > 0 {
			st.BurnRate = (float64(se) / float64(sc)) / allowedRate
		}
	}
	return st, nil
}

// analyticsRaw is the fallback used before the 1-minute rollup covers the
// window (fresh installs, just-ingested traces). Same output shape as the
// rollup path so callers cannot tell which one served the request.
func (d *DB) analyticsRaw(ctx context.Context, f store.Filter, dims []string, metric string) ([]model.BreakdownRow, error) {
	cols := make([]string, 0, len(dims))
	for _, d0 := range dims {
		c, ok := spanLeafCols[strings.ToLower(d0)]
		if !ok || c == "" {
			return nil, fmt.Errorf("unsupported group_by %q", d0)
		}
		cols = append(cols, c)
	}
	w, args := whereSpans(f)
	for _, d0 := range dims {
		if cond, cargs := kindCond(f, strings.ToLower(d0)); cond != "" {
			w += cond
			args = append(args, cargs...)
			break
		}
	}
	sel := make([]string, len(cols))
	groupExpr := make([]string, len(cols))
	for i, c := range cols {
		sel[i] = fmt.Sprintf("COALESCE(NULLIF(%s,''),'(unknown)')", c)
		groupExpr[i] = "1"
	}
	q := fmt.Sprintf(`SELECT %s, COUNT(*), SUM(CASE WHEN status='error' THEN 1 ELSE 0 END),
		SUM(duration_ms), SUM(input_tokens+output_tokens), SUM(cost_usd)
		FROM spans WHERE %s GROUP BY %s ORDER BY 2 DESC LIMIT 200`,
		strings.Join(sel, ","), w, strings.Join(sel, ","))
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]model.BreakdownRow, 0, 32)
	var total int64
	type acc struct {
		key            string
		cnt, errs      int64
		sumDur, tokens int64
		cost           float64
	}
	tmp := []acc{}
	for rows.Next() {
		keys := make([]string, len(cols))
		dest := make([]any, 0, len(cols)+5)
		for i := range keys {
			dest = append(dest, &keys[i])
		}
		var a acc
		dest = append(dest, &a.cnt, &a.errs, &a.sumDur, &a.tokens, &a.cost)
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		a.key = strings.Join(keys, " · ")
		tmp = append(tmp, a)
		total += a.cnt
	}
	// 明细路径同样要给 p95：否则端点表/分组表里 p95 全是 0
	var exact map[string]float64
	if f.ToMs-f.FromMs <= 24*3600_000 {
		exact, _ = d.exactP95Dims(ctx, clampRaw(f, 24*3600_000), dims)
	}
	for _, a := range tmp {
		r := model.BreakdownRow{Key: a.key, Count: a.cnt, Errors: a.errs, Tokens: a.tokens, CostUSD: a.cost}
		if v, ok := exact[a.key]; ok {
			r.P95 = v
		}
		if a.cnt > 0 {
			r.AvgMs = float64(a.sumDur) / float64(a.cnt)
		}
		if total > 0 {
			r.Share = float64(a.cnt) / float64(total) * 100
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// Agents 聚合真实智能体执行单元（trace 口径，与链路页/应用页一致）：
//   - 只包含带真实 agent 标识的链路，不把 Dify 应用名/应用模式伪装成智能体
//   - requests/errors/tokens/耗时/会话：从 traces 表（一条链路一行）
//   - type：只读落库的真实 agent_type；应用模式单独放 app_mode
func (d *DB) Agents(ctx context.Context, f store.Filter, typ, q string, includeUnknown bool, limit, offset int) ([]store.AgentSummary, int64, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	if offset < 0 {
		offset = 0
	}
	w, args := whereTraces(clampRaw(f, 31*86400_000))
	// 智能体 = 「命名空间 + 应用 + 执行单元」的组合：同名 agent 出现在两个应用或
	// 命名空间下必须是两行，否则不同应用的量会被合并成一行。
	inner := `SELECT MAX(agent_id) id, COALESCE(MAX(NULLIF(agent,'')),'(unknown)') name,
		COALESCE(NULLIF(app,''),service) app, COALESCE(NULLIF(namespace,''),'') namespace, MAX(env) env,
		COALESCE(MAX(NULLIF(app_mode,'')),'') app_mode,
		COUNT(*) requests, SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END) errors,
		COALESCE(SUM(input_tokens),0) tin, COALESCE(SUM(output_tokens),0) tout,
		COALESCE(SUM(duration_ms),0) dur,
		COUNT(DISTINCT NULLIF(session_id,'')) sessions, MAX(end_ms) last_ms,
		COALESCE(MAX(NULLIF(agent_type,'')),'') atype,
		SUM(CASE WHEN start_ms >= ? THEN 1 ELSE 0 END) active
		FROM traces WHERE ` + w + ` AND (COALESCE(agent,'') <> '' OR COALESCE(agent_id,'') <> '')
		GROUP BY COALESCE(NULLIF(namespace,''),''), COALESCE(NULLIF(app,''),service),
			COALESCE(NULLIF(agent_id,''), NULLIF(agent,''), '(unknown)')`
	like := "%" + q + "%"
	// total 用窗口函数一次拿到（COUNT(*) OVER ()），避免 count 与分页两套参数错位。
	sqlQ := `SELECT COALESCE(id,''), name, app, namespace, env, app_mode, requests, errors, tin, tout, dur, sessions, last_ms,
		atype, active, COUNT(*) OVER () total FROM (` + inner + `) x
		WHERE (? = '' OR atype = ?) AND (? = '' OR name LIKE ? OR app LIKE ?)
		AND (? = 1 OR name <> '(unknown)')
		ORDER BY requests DESC, name ASC LIMIT ? OFFSET ?`
	nowMs := f.ToMs
	if nowMs <= 0 {
		nowMs = time.Now().UnixMilli()
	}
	// 占位符顺序：inner 的 active 条件（start_ms>=?）在 SELECT 列表里，比 WHERE 先出现。
	qargs := []any{nowMs - 3600_000}
	qargs = append(qargs, args...)
	qargs = append(qargs, typ, typ, q, like, like, includeUnknown, limit, offset)
	rows, err := d.r.QueryContext(ctx, sqlQ, qargs...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var out []store.AgentSummary
	var total int64
	for rows.Next() {
		var a store.AgentSummary
		var sumDur int64
		var active int64
		if err := rows.Scan(&a.ID, &a.Name, &a.App, &a.Namespace, &a.Env, &a.AppMode, &a.Requests, &a.Errors,
			&a.TokensIn, &a.TokensOut, &sumDur, &a.Sessions, &a.LastSeenMs, &a.Type, &active, &total); err != nil {
			return nil, 0, err
		}
		a.Tokens = a.TokensIn + a.TokensOut
		if a.Requests > 0 {
			a.AvgMs = float64(sumDur) / float64(a.Requests)
			a.SuccessRate = float64(a.Requests-a.Errors) / float64(a.Requests) * 100
		}
		a.Active = active > 0
		out = append(out, a)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	if out == nil {
		out = []store.AgentSummary{}
	}
	// 翻页翻过头时窗口函数没有行可返回，total 会变成 0；单独查一次总数。
	if len(out) == 0 && offset > 0 {
		cq := `SELECT COUNT(*) FROM (` + inner + `) x
			WHERE (? = '' OR atype = ?) AND (? = '' OR name LIKE ? OR app LIKE ?)
			AND (? = 1 OR name <> '(unknown)')`
		cargs := []any{nowMs - 3600_000}
		cargs = append(cargs, args...)
		cargs = append(cargs, typ, typ, q, like, like, includeUnknown)
		if err := d.r.QueryRowContext(ctx, cq, cargs...).Scan(&total); err != nil {
			return nil, 0, err
		}
	}
	// p95：按所选窗口的明细算精确值（与 breakdown 的服务行同一套最近秩）。
	if len(out) > 0 {
		if p95, err := d.agentP95(ctx, f); err == nil {
			for i := range out {
				out[i].P95Ms = p95[out[i].Namespace+"\x00"+out[i].App+"\x00"+out[i].Name]
			}
		}
	}
	return out, total, nil
}

// agentP95 按 (namespace, app, agent) 算精确 95 分位（最近秩）。
func (d *DB) agentP95(ctx context.Context, f store.Filter) (map[string]float64, error) {
	w, args := whereTraces(f)
	q := `WITH x AS (
		SELECT COALESCE(NULLIF(namespace,''),'') || char(0) || COALESCE(NULLIF(app,''),service) ||
		       char(0) || COALESCE(NULLIF(agent,''),'(unknown)') k,
		       duration_ms v,
		       ROW_NUMBER() OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'') || char(0) ||
		           COALESCE(NULLIF(app,''),service) || char(0) || COALESCE(NULLIF(agent,''),'(unknown)') ORDER BY duration_ms) rn,
		       COUNT(*) OVER (PARTITION BY COALESCE(NULLIF(namespace,''),'') || char(0) ||
		           COALESCE(NULLIF(app,''),service) || char(0) || COALESCE(NULLIF(agent,''),'(unknown)')) n
		FROM traces WHERE ` + w + ` AND (COALESCE(agent,'') <> '' OR COALESCE(agent_id,'') <> '')
	) SELECT k, MAX(CASE WHEN rn <= (n*95+99)/100 THEN v END) FROM x GROUP BY k`
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var k string
		var v float64
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		out[k] = v
	}
	return out, rows.Err()
}

// SpanSeriesRow 见 store.SpanSeriesRow（类型放接口包，避免实现包泄漏）。

// spanSeriesDims 是 metrics_1m 上可直接分组的维度。
var spanSeriesDims = map[string]string{
	"model": "model", "agent": "agent", "kind": "kind", "service": "service",
	"provider": "provider", "prompt": "prompt", "status": "status",
	"namespace": "namespace", "env": "env", "tenant": "tenant",
}

// SpanSeries 按 step 分桶聚合 span 级指标（模型/智能体/工具四张图的数据源）。
// groupBy 为空 = 不分组（一条总曲线）。tool 走 tool_1m（那张表没有 token 列）。
func (d *DB) SpanSeries(ctx context.Context, f store.Filter, groupBy []string, stepMs int64) ([]store.SpanSeriesRow, error) {
	if stepMs <= 0 {
		stepMs = 60_000
	}
	if stepMs < 60_000 {
		stepMs = 60_000
	}
	if len(groupBy) == 1 && strings.EqualFold(groupBy[0], "tool") {
		return d.spanSeriesTool(ctx, f, stepMs)
	}
	cols := make([]string, 0, len(groupBy))
	for _, g := range groupBy {
		c, ok := spanSeriesDims[strings.ToLower(g)]
		if !ok {
			return nil, fmt.Errorf("unsupported span groupBy %q（可选 model/agent/kind/service/provider/prompt/status/namespace/env/tenant/tool）", g)
		}
		cols = append(cols, c)
	}
	// 模型/提示词维度必须按 kind 收窄：agent 根 span 也带 model，不排除会把
	// 同一次调用数两遍（8 → 16），且三维分组里会冒出一堆 model=(unknown) 的行。
	w, args := rollupWhere(f)
	for _, c := range cols {
		if c != "model" && c != "prompt" && c != "provider" {
			continue
		}
		if cond, cargs := kindCond(f, c); cond != "" {
			w += cond
			args = append(args, cargs...)
		}
		w += " AND " + c + " <> ''"
		break
	}
	return d.spanSeriesQuery(ctx, w, args, cols, stepMs)
}

func (d *DB) spanSeriesQuery(ctx context.Context, w string, args []any, cols []string, stepMs int64) ([]store.SpanSeriesRow, error) {
	sel := make([]string, 0, len(cols)+8)
	group := make([]string, 0, len(cols)+1)
	sel = append(sel, fmt.Sprintf("(bucket_ms / %d) * %d AS b", stepMs, stepMs))
	group = append(group, "b")
	for _, c := range cols {
		sel = append(sel, fmt.Sprintf("COALESCE(NULLIF(%s,''),'(unknown)') AS %s", c, c))
		group = append(group, c)
	}
	sel = append(sel, "SUM(cnt)", "SUM(errors)", "SUM(sum_dur)",
		"SUM(sum_in)", "SUM(sum_out)", "SUM(cost)", sumCols(""))
	q := fmt.Sprintf(`SELECT %s FROM metrics_1m WHERE %s GROUP BY %s ORDER BY b`,
		strings.Join(sel, ", "), w, strings.Join(group, ", "))
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]store.SpanSeriesRow, 0, 256)
	for rows.Next() {
		r := store.SpanSeriesRow{Labels: map[string]string{}}
		dest := make([]any, 0, len(cols)+8+16)
		dest = append(dest, &r.BucketMs)
		vals := make([]string, len(cols))
		for i := range cols {
			dest = append(dest, &vals[i])
		}
		var sumDur int64
		dest = append(dest, &r.Count, &r.Errors, &sumDur, &r.TokensIn, &r.TokensOut, &r.CostUSD)
		hist := make([]int64, 16)
		for i := range hist {
			dest = append(dest, &hist[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		for i, c := range cols {
			r.Labels[c] = vals[i]
		}
		if r.Count > 0 {
			r.AvgMs = float64(sumDur) / float64(r.Count)
		}
		r.P95 = pctFromHist(hist, 0.95)
		out = append(out, r)
	}
	return out, rows.Err()
}

// spanSeriesTool 走 tool_1m：那张表没有 token 列（工具本身不产 token），
// 指标里的 tokens_in/out 恒为 0，与 breakdown 的 tool 分支保持一致。
func (d *DB) spanSeriesTool(ctx context.Context, f store.Filter, stepMs int64) ([]store.SpanSeriesRow, error) {
	w, args := toolWhere(f)
	q := fmt.Sprintf(`SELECT (bucket_ms / %d) * %d AS b, COALESCE(NULLIF(tool,''),'(unknown)'),
		SUM(cnt), SUM(errors), SUM(sum_dur), 0, 0, SUM(cost), %s
		FROM tool_1m WHERE %s GROUP BY b, tool ORDER BY b`,
		stepMs, stepMs, sumCols(""), w)
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]store.SpanSeriesRow, 0, 64)
	for rows.Next() {
		r := store.SpanSeriesRow{Labels: map[string]string{}}
		var tool string
		var sumDur int64
		hist := make([]int64, 16)
		dest := []any{&r.BucketMs, &tool, &r.Count, &r.Errors, &sumDur, &r.TokensIn, &r.TokensOut, &r.CostUSD}
		for i := range hist {
			dest = append(dest, &hist[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		r.Labels["tool"] = tool
		if r.Count > 0 {
			r.AvgMs = float64(sumDur) / float64(r.Count)
		}
		r.P95 = pctFromHist(hist, 0.95)
		out = append(out, r)
	}
	return out, rows.Err()
}
