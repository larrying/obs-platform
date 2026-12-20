package doris

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 聚合读侧：Overview / Series / SpanSeries。
//
// 双轨读法：窗口能被已完成的分钟桶覆盖时读 *_1m 聚合表（trace_1m 是链路口径，
// metrics_1m 是 span 口径，tool_1m 只有工具维度），覆盖不到的尾部用 traces/spans
// 明细补齐；聚合表表达不了的过滤条件（team/app/user/session/trace/text/数值阈值）
// 一律回退明细或明确报错，绝不把过滤条件静默丢掉——按智能体筛完还是全站数字，
// 比慢一点糟得多。
const (
	// overviewDetailCap / seriesDetailCap 是明细回退的窗口上限（对齐 SQLite 的
	// 31 天 / 6 小时）：长窗口扫明细会让 Doris BE 直接超时，宁可返回「实际区间」，
	// 由前端的曲线副标题如实标出，也不假装是整窗。
	overviewDetailCap = 31 * 24 * 3600_000
	seriesDetailCap   = 6 * 3600_000
	// tailDetailCap 限制「rollup 还没覆盖到的尾巴」的明细窗口：rollup 停更超过
	// 一天属于故障，由 RollupLag 告警处理，不在查询侧把集群拖死。
	tailDetailCap = 24 * 3600_000
	// exactPctWindow 之内用 traces 明细的最近秩算精确分位；更长的窗口只能靠
	// 16 桶直方图插值（近似，已成 API 契约的一部分）。
	exactPctWindow = 24 * 3600_000
)

// errRollupInapplicable 表示 *_1m 聚合表无法表达当前查询（维度缺失或窗口未被
// rollup 覆盖），调用方应回退到明细路径。
var errRollupInapplicable = errors.New("doris: rollup 无法表达当前查询")

// errNoRollupCoverage 表示窗口内还没有可信的分钟桶（rollup 没跑过/停更/桶不齐）。
// SpanSeries 只有聚合表一条路，遇到这种情况必须明确报错而不是返回空曲线。
var errNoRollupCoverage = errors.New("doris: SpanSeries 依赖 1 分钟聚合表，当前窗口还没有 rollup 覆盖（检查 rollup worker 与 RollupLag）")

// 各聚合表能表达的维度：key 是查询语言里的字段名，value 是表里的列名。
var (
	rollupSpanDims = map[string]string{
		"tenant": "tenant", "env": "env", "namespace": "namespace", "service": "service",
		"agent": "agent", "kind": "kind", "model": "model", "provider": "provider",
		"prompt": "prompt", "status": "status",
	}
	rollupTraceDims = map[string]string{
		"tenant": "tenant", "env": "env", "namespace": "namespace",
		"service": "service", "status": "status",
	}
	rollupToolDims = map[string]string{
		"tenant": "tenant", "env": "env", "tool": "tool",
	}
)

// spanSeriesDims 是 SpanSeries 允许的 groupBy 白名单（与 API/前端一致）。
var spanSeriesDims = map[string]string{
	"model": "model", "agent": "agent", "kind": "kind", "service": "service",
	"provider": "provider", "prompt": "prompt", "status": "status",
	"namespace": "namespace", "env": "env", "tenant": "tenant", "tool": "tool",
}

// ---------------------------------------------------------------------------
// Overview
// ---------------------------------------------------------------------------

// Overview 与 SQLite 同口径：Traces/Errors/AvgMs 是链路口径，Spans/SpanErrors
// 是 span 口径，Tokens/CostUSD 取链路汇总（traces.input_tokens 是链路内 span 之和，
// 与 span 口径相等，不会重复计数）。
func (d *DB) Overview(ctx context.Context, f store.Filter) (*model.Overview, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	o, err := d.overviewRollup(ctx, f)
	if errors.Is(err, errRollupInapplicable) {
		o, err = d.overviewDetail(ctx, clampDetailWindow(f, overviewDetailCap))
	}
	if err != nil {
		return nil, err
	}
	// 直方图只有 16 个桶，桶内线性插值会算出超过真实最大值的结果（实测一批 5s
	// 链路在 /overview?from=30d 得到 p95=6240：5s 落在 [3200,6400) 桶内 frac=0.95，
	// 3200+3200*0.95）。所以 ≤24h 一律用 traces 明细的最近秩覆盖，保证概览 p95 与
	// 服务/应用行一致；>24h 仍用 pctFromHist（超过 24h 的明细排序会把 BE 拖死，
	// 这是与 SQLite 一致的既定口径，长窗口的 6240 是近似值而不是 bug）。
	// 覆盖放在两条路径之后：整窗明细已跑完（rollup 路径的尾部也在
	// overviewRollup→appendOverviewTail 里补过了），且之后再无代码写 P50/P95/P99。
	if f.ToMs-f.FromMs <= exactPctWindow {
		if p50, p95, p99, perr := d.tracePercentiles(ctx, f); perr == nil && p95 > 0 {
			o.P50, o.P95, o.P99 = p50, p95, p99
		}
	}
	d.fillOverviewExtras(ctx, o, f)
	return o, nil
}

// overviewRollup 读 trace_1m/metrics_1m 已覆盖的部分，再用明细补上尾巴。
// trace_1m 没有 span_count，所以 Spans/SpanErrors 来自 metrics_1m（按 start_ms 计数）。
func (d *DB) overviewRollup(ctx context.Context, f store.Filter) (*model.Overview, error) {
	from, to, err := d.rollupCoverage(ctx, f.FromMs, f.ToMs)
	if err != nil {
		return nil, err
	}
	// 概览是整窗数字：聚合区间没盖住窗口起点时必须走明细，否则 KPI 会少算前半段。
	if !rollupFullWindow(f.FromMs, from) || from >= to {
		return nil, errRollupInapplicable
	}
	spanW, spanArgs, ok := rollupWhere(f, rollupSpanDims, from, to)
	if !ok {
		return nil, errRollupInapplicable
	}
	// trace_1m 没有 agent/model/kind/app/team：按这些维度收窄时整窗走明细，
	// 否则概览会返回全量（按智能体筛完仍是全站数字）。
	traceW, traceArgs, ok := rollupWhere(f, rollupTraceDims, from, to)
	if !ok {
		return nil, errRollupInapplicable
	}

	o := &model.Overview{FromMs: f.FromMs, ToMs: f.ToMs}
	q := "SELECT COALESCE(SUM(`cnt`),0), COALESCE(SUM(`errors`),0) FROM `metrics_1m` WHERE " + spanW
	if err := d.db.QueryRowContext(ctx, q, spanArgs...).Scan(&o.Spans, &o.SpanErrors); err != nil {
		return nil, fmt.Errorf("doris: overview metrics_1m: %w", err)
	}

	var inTok, outTok, sumDur int64
	q = "SELECT COALESCE(SUM(`cnt`),0), COALESCE(SUM(`errors`),0), COALESCE(SUM(`sum_in`),0), " +
		"COALESCE(SUM(`sum_out`),0), COALESCE(SUM(`cost`),0), COALESCE(SUM(`sum_dur`),0) " +
		"FROM `trace_1m` WHERE " + traceW
	if err := d.db.QueryRowContext(ctx, q, traceArgs...).Scan(
		&o.Traces, &o.Errors, &inTok, &outTok, &o.CostUSD, &sumDur); err != nil {
		return nil, fmt.Errorf("doris: overview trace_1m: %w", err)
	}

	counts, err := d.histCounts(ctx, "SELECT "+sumHistCols()+" FROM `trace_1m` WHERE "+traceW, traceArgs...)
	if err != nil {
		return nil, fmt.Errorf("doris: overview histogram: %w", err)
	}
	o.P50 = pctFromHist(counts, 0.50)
	o.P95 = pctFromHist(counts, 0.95)
	o.P99 = pctFromHist(counts, 0.99)

	o.Tokens = inTok + outTok
	if o.Traces > 0 {
		o.AvgMs = float64(sumDur) / float64(o.Traces)
		o.ErrorRate = float64(o.Errors) / float64(o.Traces) * 100
		o.SuccessRate = 100 - o.ErrorRate
		o.AvgCost = o.CostUSD / float64(o.Traces)
	} else if o.Spans > 0 {
		// 没有链路行时（只有 span 的窗口）用 span 口径兜住错误率，避免 0/0。
		o.ErrorRate = float64(o.SpanErrors) / float64(o.Spans) * 100
		o.SuccessRate = 100 - o.ErrorRate
	}

	if err := d.appendOverviewTail(ctx, o, f, to); err != nil {
		return nil, err
	}
	return o, nil
}

// appendOverviewTail 用 traces/spans 明细补上 rollup 还没覆盖的尾巴（通常就是
// 当前这一分钟）：否则刚发完请求的人在首页看到的是少一截的 KPI。
func (d *DB) appendOverviewTail(ctx context.Context, o *model.Overview, f store.Filter, from int64) error {
	if from >= f.ToMs {
		return nil
	}
	if f.ToMs-from > tailDetailCap {
		from = f.ToMs - tailDetailCap
	}
	tail := f
	tail.FromMs, tail.ToMs = from, f.ToMs

	tw, targs := d.whereTraces(tail)
	var cnt, errs, inTok, outTok, sumDur int64
	var tailCost float64
	q := "SELECT COUNT(*), COALESCE(SUM(CASE WHEN `error_count` > 0 THEN 1 ELSE 0 END),0), " +
		"COALESCE(SUM(`input_tokens`),0), COALESCE(SUM(`output_tokens`),0), " +
		"COALESCE(SUM(`cost_usd`),0), COALESCE(SUM(`duration_ms`),0) FROM `traces` WHERE " + tw
	if err := d.db.QueryRowContext(ctx, q, targs...).Scan(&cnt, &errs, &inTok, &outTok, &tailCost, &sumDur); err != nil {
		return fmt.Errorf("doris: overview tail traces: %w", err)
	}

	// span 数/错误数按 start_ms 计（与 metrics_1m 的 cnt 同口径），不用
	// traces.span_count：那会把跨窗口边界的链路整条的 span 都算进尾巴。
	sw, sargs := d.whereSpans(tail)
	var tailSpans, tailSpanErrs int64
	q = "SELECT COUNT(*), COALESCE(SUM(CASE WHEN `status` = 'error' THEN 1 ELSE 0 END),0) FROM `spans` WHERE " + sw
	if err := d.db.QueryRowContext(ctx, q, sargs...).Scan(&tailSpans, &tailSpanErrs); err != nil {
		return fmt.Errorf("doris: overview tail spans: %w", err)
	}

	o.Spans += tailSpans
	o.SpanErrors += tailSpanErrs
	if cnt == 0 {
		return nil
	}
	// 平均值必须按「旧样本数 × 旧均值 + 尾部总和」重算：尾巴里的慢请求
	// 若只累加计数会漏掉。
	prev := o.Traces
	o.Traces += cnt
	o.Errors += errs
	o.Tokens += inTok + outTok
	o.CostUSD += tailCost
	o.AvgMs = (o.AvgMs*float64(prev) + float64(sumDur)) / float64(o.Traces)
	o.ErrorRate = float64(o.Errors) / float64(o.Traces) * 100
	o.SuccessRate = 100 - o.ErrorRate
	o.AvgCost = o.CostUSD / float64(o.Traces)
	return nil
}

// overviewDetail 是整窗明细回退：traces 出请求级指标，spans 出 span 级错误数。
// 聚合表没有 agent/app/model/team 等维度，或窗口未被 rollup 覆盖时走这里。
func (d *DB) overviewDetail(ctx context.Context, f store.Filter) (*model.Overview, error) {
	o := &model.Overview{FromMs: f.FromMs, ToMs: f.ToMs}
	w, args := d.whereTraces(f)
	var errs, inTok, outTok, sumDur int64
	q := "SELECT COUNT(*), COALESCE(SUM(CASE WHEN `error_count` > 0 THEN 1 ELSE 0 END),0), " +
		"COALESCE(SUM(`input_tokens`),0), COALESCE(SUM(`output_tokens`),0), COALESCE(SUM(`cost_usd`),0), " +
		"COALESCE(SUM(`span_count`),0), COALESCE(SUM(`duration_ms`),0) FROM `traces` WHERE " + w
	if err := d.db.QueryRowContext(ctx, q, args...).Scan(
		&o.Traces, &errs, &inTok, &outTok, &o.CostUSD, &o.Spans, &sumDur); err != nil {
		return nil, fmt.Errorf("doris: overview traces: %w", err)
	}
	o.Errors = errs
	o.Tokens = inTok + outTok
	if o.Traces > 0 {
		o.AvgMs = float64(sumDur) / float64(o.Traces)
		o.ErrorRate = float64(o.Errors) / float64(o.Traces) * 100
		o.SuccessRate = 100 - o.ErrorRate
		o.AvgCost = o.CostUSD / float64(o.Traces)
	}

	counts, err := d.histCounts(ctx, "SELECT "+histColumns("`duration_ms`")+" FROM `traces` WHERE "+w, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: overview histogram: %w", err)
	}
	o.P50 = pctFromHist(counts, 0.50)
	o.P95 = pctFromHist(counts, 0.95)
	o.P99 = pctFromHist(counts, 0.99)

	sw, sargs := d.whereSpans(f)
	q = "SELECT COALESCE(SUM(CASE WHEN `status` = 'error' THEN 1 ELSE 0 END),0) FROM `spans` WHERE " + sw
	if err := d.db.QueryRowContext(ctx, q, sargs...).Scan(&o.SpanErrors); err != nil {
		return nil, fmt.Errorf("doris: overview span errors: %w", err)
	}
	if o.Traces == 0 && o.Spans > 0 {
		o.ErrorRate = float64(o.SpanErrors) / float64(o.Spans) * 100
		o.SuccessRate = 100 - o.ErrorRate
	}
	return o, nil
}

// fillOverviewExtras 补会话数与工具成功率。这两个 KPI 与主指标不同源，失败只降级
// 为 0（与 SQLite 一致），不让整个概览 500。
func (d *DB) fillOverviewExtras(ctx context.Context, o *model.Overview, f store.Filter) {
	if sessionScopeViaTraces(f) {
		// 任何超出会话表直接维度的筛选都要用 traces 反查 session_id（与 SQLite 同口径）：
		// 否则按服务/命名空间/应用筛完，概览「会话数」还是全站数字。
		tw, targs := d.whereTraces(f)
		_ = d.db.QueryRowContext(ctx,
			"SELECT COUNT(DISTINCT `session_id`), COALESCE(AVG(`turns`),0) FROM `sessions` WHERE `session_id` IN "+
				"(SELECT `session_id` FROM `traces` WHERE "+tw+" AND `session_id` <> '')",
			targs...).Scan(&o.Sessions, &o.AvgTurns)
	} else {
		w := "`end_ms` >= ? AND `start_ms` <= ?"
		args := []any{f.FromMs, f.ToMs}
		if f.Tenant != "" {
			w += " AND `tenant` = ?"
			args = append(args, f.Tenant)
		}
		_ = d.db.QueryRowContext(ctx,
			"SELECT COUNT(*), COALESCE(AVG(`turns`),0) FROM `sessions` WHERE "+w, args...).
			Scan(&o.Sessions, &o.AvgTurns)
	}

	sw, sargs := d.whereSpans(f)
	var toolOK, toolAll int64
	_ = d.db.QueryRowContext(ctx,
		"SELECT COALESCE(SUM(CASE WHEN `status` = 'ok' THEN 1 ELSE 0 END),0), COUNT(*) "+
			"FROM `spans` WHERE `kind` = 'tool' AND "+sw, sargs...).Scan(&toolOK, &toolAll)
	if toolAll > 0 {
		o.ToolSuccessRate = float64(toolOK) / float64(toolAll) * 100
	}
}

// tracePercentiles 用窗口函数算链路耗时的精确分位（最近秩），与 SQLite percentiles 同口径。
// 秩比较用乘法（rn*100 <= n*p+99）而不是整数除法：Doris 的整数除法语义随版本
// 有过差异，乘法没有歧义（这与 read_breakdown.go 的 bdExactP95* 一致）。
func (d *DB) tracePercentiles(ctx context.Context, f store.Filter) (float64, float64, float64, error) {
	w, args := d.whereTraces(f)
	q := "WITH x AS (SELECT `duration_ms` AS v, ROW_NUMBER() OVER (ORDER BY `duration_ms`) AS rn, " +
		"COUNT(*) OVER () AS n FROM `traces` WHERE " + w + ") " +
		"SELECT MAX(CASE WHEN rn * 100 <= n * 50 + 99 THEN v END), " +
		"MAX(CASE WHEN rn * 100 <= n * 95 + 99 THEN v END), " +
		"MAX(CASE WHEN rn * 100 <= n * 99 + 99 THEN v END) FROM x"
	var v50, v95, v99 sql.NullInt64
	if err := d.db.QueryRowContext(ctx, q, args...).Scan(&v50, &v95, &v99); err != nil {
		return 0, 0, 0, fmt.Errorf("doris: trace percentiles: %w", err)
	}
	return float64(v50.Int64), float64(v95.Int64), float64(v99.Int64), nil
}

// ---------------------------------------------------------------------------
// Series
// ---------------------------------------------------------------------------

// Series 是 span 口径的时序（一个桶 = 桶内的 span 数），数据来自 metrics_1m。
func (d *DB) Series(ctx context.Context, f store.Filter, stepMs int64) ([]model.TimePoint, error) {
	return d.series(ctx, f, stepMs, false)
}

// SeriesTraces 是 scope=trace 的时序（一个桶 = 桶内的链路数），数据来自 trace_1m。
// 服务页的 RED 图要按链路口径，否则 KPI 写 12 条链路、图里 36 个请求。
// 它是 handler 用类型断言探测的可选接口（不在 store.Store 里）。
func (d *DB) SeriesTraces(ctx context.Context, f store.Filter, stepMs int64) ([]model.TimePoint, error) {
	return d.series(ctx, f, stepMs, true)
}

func (d *DB) series(ctx context.Context, f store.Filter, stepMs int64, traceScope bool) ([]model.TimePoint, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	if stepMs < 60_000 {
		stepMs = 60_000
	}
	table, dims, detailTable := "metrics_1m", rollupSpanDims, "spans"
	if traceScope {
		table, dims, detailTable = "trace_1m", rollupTraceDims, "traces"
	}
	from, to, err := d.rollupCoverage(ctx, f.FromMs, f.ToMs)
	if err != nil {
		return nil, err
	}
	if rollupFullWindow(f.FromMs, from) && from < to {
		buckets, rerr := d.seriesRollupBuckets(ctx, table, dims, f, from, to, stepMs)
		if rerr == nil {
			if tailFrom := to; tailFrom < f.ToMs {
				if f.ToMs-tailFrom > tailDetailCap {
					tailFrom = f.ToMs - tailDetailCap
				}
				tail := f
				tail.FromMs, tail.ToMs = tailFrom, f.ToMs
				if derr := d.seriesDetailBuckets(ctx, buckets, detailTable, tail, stepMs); derr != nil {
					return nil, derr
				}
			}
			return seriesPoints(buckets), nil
		}
		if !errors.Is(rerr, errRollupInapplicable) {
			return nil, rerr
		}
	}
	// 聚合表表达不了过滤条件，或窗口没被 rollup 覆盖：整窗回退明细。
	return d.seriesDetail(ctx, detailTable, clampDetailWindow(f, seriesDetailCap), stepMs)
}

// seriesRollupBuckets 从 metrics_1m / trace_1m 按 stepMs 分桶读 [from, to)。
// 两张聚合表的分桶列同名（cnt/errors/sum_in/sum_out/sum_dur/cost/b0..b15），
// 所以能共用一条 SQL；table 由调用方从固定白名单选择，不接受用户输入。
func (d *DB) seriesRollupBuckets(ctx context.Context, table string, dims map[string]string, f store.Filter, from, to, stepMs int64) (map[int64]*seriesBucket, error) {
	w, args, ok := rollupWhere(f, dims, from, to)
	if !ok {
		return nil, errRollupInapplicable
	}
	// 分桶表达式在 SELECT / GROUP BY / ORDER BY 里重复出现（不用别名分组）:
	// Doris 对 GROUP BY 别名的支持随版本变化，表达式分组没有歧义。
	b := bucketSQL("bucket_ms", stepMs)
	q := fmt.Sprintf("SELECT %s AS b, COALESCE(SUM(`cnt`),0), COALESCE(SUM(`errors`),0), "+
		"COALESCE(SUM(`sum_in`),0) + COALESCE(SUM(`sum_out`),0), COALESCE(SUM(`cost`),0), "+
		"COALESCE(SUM(`sum_dur`),0), %s FROM `%s` WHERE %s GROUP BY %s ORDER BY %s",
		b, sumHistCols(), table, w, b, b)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: series %s: %w", table, err)
	}
	defer rows.Close()
	buckets := make(map[int64]*seriesBucket, 64)
	for rows.Next() {
		var ts, cnt, errs, tokens, sumDur int64
		var cost float64
		hist := make([]int64, 16)
		dest := []any{&ts, &cnt, &errs, &tokens, &cost, &sumDur}
		dest = append(dest, histPtrs(hist)...)
		if err := rows.Scan(dest...); err != nil {
			return nil, fmt.Errorf("doris: scan series %s: %w", table, err)
		}
		bucketAt(buckets, ts).add(cnt, errs, tokens, sumDur, cost, hist)
	}
	return buckets, rows.Err()
}

// seriesDetail 是整窗明细回退（table 只能是 spans/traces）。
func (d *DB) seriesDetail(ctx context.Context, table string, f store.Filter, stepMs int64) ([]model.TimePoint, error) {
	buckets := make(map[int64]*seriesBucket, 64)
	if err := d.seriesDetailBuckets(ctx, buckets, table, f, stepMs); err != nil {
		return nil, err
	}
	return seriesPoints(buckets), nil
}

// seriesDetailBuckets 把明细按 stepMs 分桶累加进 buckets：聚合区间与明细尾巴
// 可能落到同一个 x 轴点（step 不是整分钟倍数时），所以按 ts 合并而不是覆盖。
func (d *DB) seriesDetailBuckets(ctx context.Context, buckets map[int64]*seriesBucket, table string, f store.Filter, stepMs int64) error {
	errCond := "`status` = 'error'"
	var w string
	var args []any
	if table == "traces" {
		w, args = d.whereTraces(f)
		errCond = "`error_count` > 0"
	} else {
		w, args = d.whereSpans(f)
	}
	b := bucketSQL("start_ms", stepMs)
	q := fmt.Sprintf("SELECT %s AS b, COUNT(*), "+
		"COALESCE(SUM(CASE WHEN %s THEN 1 ELSE 0 END),0), "+
		"COALESCE(SUM(`input_tokens`),0) + COALESCE(SUM(`output_tokens`),0), "+
		"COALESCE(SUM(`cost_usd`),0), COALESCE(SUM(`duration_ms`),0), %s FROM `%s` WHERE %s GROUP BY %s ORDER BY %s",
		b, errCond, histColumns("`duration_ms`"), table, w, b, b)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return fmt.Errorf("doris: series detail %s: %w", table, err)
	}
	defer rows.Close()
	for rows.Next() {
		var ts, cnt, errs, tokens, sumDur int64
		var cost float64
		hist := make([]int64, 16)
		dest := []any{&ts, &cnt, &errs, &tokens, &cost, &sumDur}
		dest = append(dest, histPtrs(hist)...)
		if err := rows.Scan(dest...); err != nil {
			return fmt.Errorf("doris: scan series detail: %w", err)
		}
		bucketAt(buckets, ts).add(cnt, errs, tokens, sumDur, cost, hist)
	}
	return rows.Err()
}

// seriesBucket 是一个 x 轴点的累加状态：分位要等直方图桶合并后再插值，
// 所以不能只留 TimePoint。
type seriesBucket struct {
	ts     int64
	count  int64
	errors int64
	tokens int64
	cost   float64
	sumDur int64
	hist   []int64
}

func bucketAt(buckets map[int64]*seriesBucket, ts int64) *seriesBucket {
	b := buckets[ts]
	if b == nil {
		b = &seriesBucket{ts: ts, hist: make([]int64, 16)}
		buckets[ts] = b
	}
	return b
}

func (b *seriesBucket) add(count, errs, tokens, sumDur int64, cost float64, hist []int64) {
	b.count += count
	b.errors += errs
	b.tokens += tokens
	b.cost += cost
	b.sumDur += sumDur
	for i := 0; i < len(b.hist) && i < len(hist); i++ {
		b.hist[i] += hist[i]
	}
}

func (b *seriesBucket) point() model.TimePoint {
	p := model.TimePoint{TsMs: b.ts, Count: b.count, Errors: b.errors, Tokens: b.tokens, CostUSD: b.cost}
	if b.count > 0 {
		p.AvgMs = float64(b.sumDur) / float64(b.count)
	}
	p.P50 = pctFromHist(b.hist, 0.50)
	p.P95 = pctFromHist(b.hist, 0.95)
	p.P99 = pctFromHist(b.hist, 0.99)
	return p
}

func seriesPoints(buckets map[int64]*seriesBucket) []model.TimePoint {
	out := make([]model.TimePoint, 0, len(buckets))
	for _, b := range buckets {
		out = append(out, b.point())
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TsMs < out[j].TsMs })
	return out
}

// ---------------------------------------------------------------------------
// SpanSeries
// ---------------------------------------------------------------------------

// SpanSeries 按 step 分桶聚合 span 级指标（模型/智能体/工具曲线）。返回的是
// 扁平行（每行 = 一个桶 × 一组 labels），由 API 层组装成 series[].points 对象数组。
// 数据只来自 metrics_1m / tool_1m，不扫明细：span 级曲线的粒度就是 1 分钟桶。
func (d *DB) SpanSeries(ctx context.Context, f store.Filter, groupBy []string, stepMs int64) ([]store.SpanSeriesRow, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	if stepMs < 60_000 {
		stepMs = 60_000
	}
	cols := make([]string, 0, len(groupBy))
	byTool := false
	for _, g := range groupBy {
		col, ok := spanSeriesDims[strings.ToLower(strings.TrimSpace(g))]
		if !ok {
			return nil, fmt.Errorf("doris: 不支持的 span groupBy %q（可选 model/agent/kind/service/provider/prompt/status/namespace/env/tenant/tool）", g)
		}
		if col == "tool" {
			byTool = true
		}
		cols = append(cols, col)
	}
	if byTool {
		// tool_1m 只有 tenant/env/tool 三列，组合维度表达不了。
		if len(cols) > 1 {
			return nil, errors.New("doris: tool 维度不能与其他维度组合（tool_1m 只按 tenant/env/tool 聚合）")
		}
		return d.spanSeriesTool(ctx, f, stepMs)
	}

	from, to, err := d.rollupCoverage(ctx, f.FromMs, f.ToMs)
	if err != nil {
		return nil, err
	}
	if from >= to {
		return nil, errNoRollupCoverage
	}
	// 这里不要求整窗覆盖：span 曲线缺开头几个桶只是曲线短一截（横坐标本来就
	// 从第一个桶开始），比整张图报错好；但一条都没有时必须明确报错。
	w, args, ok := rollupWhere(f, rollupSpanDims, from, to)
	if !ok {
		return nil, errors.New("doris: SpanSeries 只支持 tenant/env/namespace/service/agent/kind/model/provider/prompt/status 过滤；" +
			"当前条件含 team/app/user/session/trace/text 或数值阈值（这类过滤需要扫明细，span 曲线不支持）")
	}
	// model/prompt/provider 只统计真正承载该属性的 span：agent 根 span 也带 model，
	// 不排除会把同一次调用数两遍（8 → 16），且会冒出一堆 model=(unknown) 的行。
	for _, c := range cols {
		if c != "model" && c != "prompt" && c != "provider" {
			continue
		}
		if cond, cargs := kindCondFor(f, c); cond != "" {
			w += cond
			args = append(args, cargs...)
		}
		w += " AND `" + c + "` <> ''"
		break
	}

	bucketExpr := bucketSQL("bucket_ms", stepMs)
	sel := make([]string, 0, len(cols)+8)
	group := make([]string, 0, len(cols)+1)
	sel = append(sel, bucketExpr)
	group = append(group, bucketExpr)
	for i, c := range cols {
		// 空维度不产生 (unknown) 噪声行的判断在 kindCondFor/`<> ''` 里，
		// 这里只把空串标签统一成 (unknown)，与 SQLite 的标签口径一致。
		e := fmt.Sprintf("COALESCE(NULLIF(`%s`,''),'(unknown)')", c)
		sel = append(sel, fmt.Sprintf("%s AS g%d", e, i))
		group = append(group, e)
	}
	sel = append(sel, "COALESCE(SUM(`cnt`),0)", "COALESCE(SUM(`errors`),0)", "COALESCE(SUM(`sum_dur`),0)",
		"COALESCE(SUM(`sum_in`),0)", "COALESCE(SUM(`sum_out`),0)", "COALESCE(SUM(`cost`),0)", sumHistCols())
	q := fmt.Sprintf("SELECT %s FROM `metrics_1m` WHERE %s GROUP BY %s ORDER BY %s",
		strings.Join(sel, ", "), w, strings.Join(group, ", "), bucketExpr)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: span series: %w", err)
	}
	defer rows.Close()

	out := make([]store.SpanSeriesRow, 0, 256)
	for rows.Next() {
		var ts, cnt, errs, sumDur, inTok, outTok int64
		var cost float64
		labels := make([]string, len(cols))
		hist := make([]int64, 16)
		dest := []any{&ts}
		for i := range labels {
			dest = append(dest, &labels[i])
		}
		dest = append(dest, &cnt, &errs, &sumDur, &inTok, &outTok, &cost)
		dest = append(dest, histPtrs(hist)...)
		if err := rows.Scan(dest...); err != nil {
			return nil, fmt.Errorf("doris: scan span series: %w", err)
		}
		r := store.SpanSeriesRow{
			Labels:    make(map[string]string, len(cols)),
			BucketMs:  ts,
			Count:     cnt,
			Errors:    errs,
			TokensIn:  inTok,
			TokensOut: outTok,
			CostUSD:   cost,
		}
		for i, c := range cols {
			r.Labels[c] = labels[i]
		}
		if cnt > 0 {
			r.AvgMs = float64(sumDur) / float64(cnt)
		}
		r.P95 = pctFromHist(hist, 0.95)
		out = append(out, r)
	}
	return out, rows.Err()
}

// spanSeriesTool 走 tool_1m：那张表没有 token 列（工具本身不产 token），
// tokens_in/out 恒为 0，与 SQLite 的 tool 分支保持一致。
func (d *DB) spanSeriesTool(ctx context.Context, f store.Filter, stepMs int64) ([]store.SpanSeriesRow, error) {
	from, to, err := d.rollupCoverage(ctx, f.FromMs, f.ToMs)
	if err != nil {
		return nil, err
	}
	if from >= to {
		return nil, errNoRollupCoverage
	}
	w, args, ok := rollupWhere(f, rollupToolDims, from, to)
	if !ok {
		return nil, errors.New("doris: tool 维度只支持 tenant/env/tool 过滤（tool_1m 没有 service/agent/model/status 列）")
	}
	bucketExpr := bucketSQL("bucket_ms", stepMs)
	toolExpr := "COALESCE(NULLIF(`tool`,''),'(unknown)')"
	q := fmt.Sprintf("SELECT %s, %s, "+
		"COALESCE(SUM(`cnt`),0), COALESCE(SUM(`errors`),0), COALESCE(SUM(`sum_dur`),0), "+
		"COALESCE(SUM(`cost`),0), %s FROM `tool_1m` WHERE %s GROUP BY %s, %s ORDER BY %s",
		bucketExpr, toolExpr, sumHistCols(), w, bucketExpr, toolExpr, bucketExpr)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: tool series: %w", err)
	}
	defer rows.Close()

	out := make([]store.SpanSeriesRow, 0, 64)
	for rows.Next() {
		var ts, cnt, errs, sumDur int64
		var tool string
		var cost float64
		hist := make([]int64, 16)
		dest := []any{&ts, &tool, &cnt, &errs, &sumDur, &cost}
		dest = append(dest, histPtrs(hist)...)
		if err := rows.Scan(dest...); err != nil {
			return nil, fmt.Errorf("doris: scan tool series: %w", err)
		}
		r := store.SpanSeriesRow{
			Labels:   map[string]string{"tool": tool},
			BucketMs: ts,
			Count:    cnt,
			Errors:   errs,
			CostUSD:  cost,
		}
		if cnt > 0 {
			r.AvgMs = float64(sumDur) / float64(cnt)
		}
		r.P95 = pctFromHist(hist, 0.95)
		out = append(out, r)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// 公用
// ---------------------------------------------------------------------------

// rollupCoverage 返回窗口内「结束于 to、逐分钟齐全」的聚合区间 [from, to)。
// from 可能晚于窗口起点（最早的分钟还没回填或桶不齐）：需要整窗准确数字的调用方
// （Overview/Series）必须自己比对 from == floorMinute(f.FromMs)，不相等就回退明细；
// 只需要「尽量画出来」的调用方（SpanSeries）可以直接用这段。
// from >= to 表示没有任何可用区间。
func (d *DB) rollupCoverage(ctx context.Context, fromMs, toMs int64) (int64, int64, error) {
	fence, err := d.rollupFence(ctx)
	if err != nil {
		return 0, 0, err
	}
	if fence <= 0 {
		return 0, 0, nil
	}
	from := floorMinute(fromMs)
	to := fence + 60000
	if ft := floorMinute(toMs); ft < to {
		to = ft
	}
	if to <= from {
		return 0, 0, nil
	}
	// rollupBucket 只在 5 张表全部写完后才写 rollup_minute，所以「这段分钟齐全」
	// 才敢用聚合值；有缺口（回填未到/修复中）时回退明细，宁可慢也不给错数。
	var n, first int64
	if err := d.db.QueryRowContext(ctx,
		"SELECT COUNT(DISTINCT `bucket_ms`), IFNULL(MIN(`bucket_ms`),0) FROM `rollup_minute` "+
			"WHERE `bucket_ms` >= ? AND `bucket_ms` < ?", from, to).Scan(&n, &first); err != nil {
		return 0, 0, fmt.Errorf("doris: rollup coverage: %w", err)
	}
	if n == 0 {
		return 0, 0, nil
	}
	// n 个互不相同的分钟桶都落在 [start, to) 里（只有 n 个槽位），且最小的那个
	// 就是 start —— 后缀才真的逐分钟齐全；否则说明中间有洞，无法确定可信区间。
	start := to - n*60000
	if start < from {
		start = from
	}
	if first != start {
		return 0, 0, nil
	}
	return start, to, nil
}

// rollupFullWindow 判断聚合区间是否盖住整个请求窗口 [fromMs, toMs)。
func rollupFullWindow(fromMs int64, from int64) bool {
	return from > 0 && from == floorMinute(fromMs)
}

// rollupWhere 构造 *_1m 表的 WHERE 子句（不含 WHERE 关键字）。dims 是该表能表达的
// 维度（查询字段名 → 列名）；任何无法表达的过滤都返回 ok=false —— 调用方必须回退
// 明细或明确报错，不能静默丢掉过滤条件。
func rollupWhere(f store.Filter, dims map[string]string, from, to int64) (string, []any, bool) {
	cond := []string{"`bucket_ms` >= ?", "`bucket_ms` < ?"}
	args := []any{floorMinute(from), floorMinute(to)}
	eq := func(field, v string) bool {
		if v == "" {
			return true
		}
		col, ok := dims[field]
		if !ok {
			return false
		}
		cond = append(cond, "`"+col+"` = ?")
		args = append(args, v)
		return true
	}
	if f.Team != "" || f.App != "" || f.UserID != "" || f.Session != "" ||
		f.TraceID != "" || f.SpanID != "" || len(f.TraceIDs) > 0 ||
		f.Text != "" || len(f.ExcludeText) > 0 ||
		f.MinDurationMs > 0 || f.MaxDurationMs > 0 || f.MinCost > 0 || f.MinTokens > 0 ||
		f.ForceRaw {
		return "", nil, false
	}
	if !eq("tenant", f.Tenant) || !eq("env", f.Env) || !eq("namespace", f.Namespace) ||
		!eq("service", f.Service) || !eq("agent", f.Agent) || !eq("kind", f.Kind) ||
		!eq("model", f.Model) || !eq("status", f.Status) || !eq("tool", f.Tool) {
		return "", nil, false
	}
	for field, vals := range f.In {
		if len(vals) == 0 {
			continue
		}
		col, ok := dims[field]
		if !ok {
			return "", nil, false
		}
		cond = append(cond, "`"+col+"` IN ("+placeholders(len(vals))+")")
		args = append(args, anySlice(vals)...)
	}
	for field, vals := range f.Exclude {
		if len(vals) == 0 {
			continue
		}
		col, ok := dims[field]
		if !ok {
			return "", nil, false
		}
		cond = append(cond, "`"+col+"` NOT IN ("+placeholders(len(vals))+")")
		args = append(args, anySlice(vals)...)
	}
	return strings.Join(cond, " AND "), args, true
}

// kindCondFor 说明「该维度只在某类 span 上才有意义」，返回以 " AND " 开头的条件。
// 查询本身已限定了 kind 时不叠加（否则 kind:llm 下按 agent 分组会变成互斥、恒空）。
func kindCondFor(f store.Filter, field string) (string, []any) {
	if f.Kind != "" {
		return "", nil
	}
	switch field {
	case "model", "prompt", "provider":
		// embedding 的 kind 在不同 SDK 里是 emb/embedding/other，用窄白名单会丢 token。
		return " AND `kind` IN ('llm','emb','embedding','rerank','other')", nil
	case "tool":
		return " AND `kind` = 'tool'", nil
	case "agent":
		return " AND `kind` = 'agent'", nil
	}
	return "", nil
}

// bucketSQL 返回「按 stepMs 对齐」的分桶表达式，列名由调用方从固定白名单传入。
//
// 绝不能用 (col / step) * step：Doris 的 `/` 是浮点（或 DECIMAL）除法，
// (x/step)*step 等于 x 本身，分桶形同没有——/series?step_ms=60000 曾因此返回
// 未对齐的原始 start_ms（1797127766113）。取模在 BIGINT 上是整数运算，
// 与 SQLite 的整数除法 (start_ms/step)*step 完全等价，且对负偏移也安全（时间戳为正）。
func bucketSQL(col string, stepMs int64) string {
	return fmt.Sprintf("CAST(`%s` - (`%s` %% %d) AS BIGINT)", col, col, stepMs)
}

// sumHistCols 返回 16 个直方图桶的求和表达式。聚合表虽是 Aggregate Key（读时按
// key 合并），仍显式 SUM：同一个 x 轴点里的多行桶计数必须相加。
func sumHistCols() string {
	cols := strings.Split(histCols, ",")
	parts := make([]string, len(cols))
	for i, c := range cols {
		parts[i] = "COALESCE(SUM(`" + c + "`),0)"
	}
	return strings.Join(parts, ", ")
}

// histPtrs 把桶计数切片变成 Scan 目标列表（每个元素一个 *int64）。
func histPtrs(vals []int64) []any {
	ptrs := make([]any, len(vals))
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	return ptrs
}

// histCounts 读一行 16 个直方图桶。Doris 空窗口的 SUM 返回 NULL，用 NullInt64
// 兜住，否则一次空查询会让概览/曲线直接报错（SQLite 侧同一个坑靠 COALESCE 避开）。
func (d *DB) histCounts(ctx context.Context, q string, args ...any) ([]int64, error) {
	var raw [16]sql.NullInt64
	dest := make([]any, len(raw))
	for i := range raw {
		dest[i] = &raw[i]
	}
	if err := d.db.QueryRowContext(ctx, q, args...).Scan(dest...); err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	out := make([]int64, len(raw))
	for i := range raw {
		if raw[i].Valid {
			out[i] = raw[i].Int64
		}
	}
	return out, nil
}

// clampDetailWindow 把明细回退的窗口收窄到上限（保持右端 = 用户窗口右端）：
// 更长的明细扫描会让 Doris BE 超时，返回「实际区间」比返回整窗的假数更诚实。
func clampDetailWindow(f store.Filter, maxMs int64) store.Filter {
	if f.ToMs-f.FromMs > maxMs {
		f.FromMs = f.ToMs - maxMs
	}
	return f
}

// sessionScopeViaTraces mirrors sqlite.needsTraceSessionScope: any filter beyond
// tenant/time has to narrow sessions through traces (or sessions table columns
// that are still safe to apply directly: user/agent/session could be applied
// locally, but going through traces keeps one source of truth for all filters).
func sessionScopeViaTraces(f store.Filter) bool {
	return f.Env != "" || f.Namespace != "" || f.Team != "" || f.Service != "" || f.Agent != "" ||
		f.App != "" || f.Kind != "" || f.Model != "" || f.Tool != "" || f.Status != "" ||
		f.UserID != "" || f.Session != "" || f.TraceID != "" || f.SpanID != "" ||
		len(f.TraceIDs) > 0 || f.Text != "" || len(f.ExcludeText) > 0 || len(f.Exclude) > 0 ||
		f.MinDurationMs > 0 || f.MaxDurationMs > 0 || f.MinCost > 0 || f.MinTokens > 0 ||
		f.ScoreName != "" || f.ScoreMin != nil || f.ScoreMax != nil || f.Expr != nil || len(f.In) > 0
}
