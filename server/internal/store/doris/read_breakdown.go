package doris

import (
	"context"
	"database/sql"
	"fmt"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 本文件实现两种口径的分组聚合：
//   - Breakdown：span 口径（metrics_1m 预聚合 / spans 明细）
//   - TracesBreakdown：trace 口径（trace_1m 预聚合 / traces 明细）
//   - Agents / AgentBreakdown：智能体清单与成本（traces 明细，一个智能体一组链路）
//
// 所有查询都只在 rollup 水位覆盖到窗口末尾时才读聚合表，否则回退明细并钳制窗口：
// 聚合表是分钟粒度，未覆盖的尾部静默丢掉会表现为“有明细但分组为空”。

// bdSpanCols 是 span 口径允许的分组字段（对应 spans 列名）。
// metrics_1m 没有 app 列，app 维度只能走 spans 明细。
var bdSpanCols = map[string]string{
	"service":   "service",
	"app":       "app",
	"agent":     "agent",
	"model":     "model",
	"kind":      "kind",
	"status":    "status",
	"namespace": "namespace",
	"env":       "env",
	"tenant":    "tenant",
	"provider":  "gen_ai_system",
	"prompt":    "prompt_name",
	"tool":      "tool_name",
}

// bdTraceCols 是 trace 口径允许的分组字段（对应 traces 列名）。
// trace_1m 没有 app/agent 列，这两个维度只能走 traces 明细。
var bdTraceCols = map[string]string{
	"service":   "service",
	"status":    "status",
	"namespace": "namespace",
	"env":       "env",
	"tenant":    "tenant",
	"app":       "app",
	"agent":     "agent",
}

// bdRollupCols 是 metrics_1m 上可直接等值/IN 过滤与分组的列名。
// 键必须与 Filter.In/Exclude 的字段名一致；不在这里的字段一律回退明细，
// 绝不静默忽略过滤条件。
var bdRollupCols = map[string]string{
	"tenant":    "tenant",
	"env":       "env",
	"namespace": "namespace",
	"service":   "service",
	"agent":     "agent",
	"model":     "model",
	"kind":      "kind",
	"status":    "status",
	"provider":  "provider",
	"prompt":    "prompt",
}

// bdTraceRollupCols 是 trace_1m 上存在的列（维度比 metrics_1m 少）。
var bdTraceRollupCols = map[string]string{
	"tenant":    "tenant",
	"env":       "env",
	"namespace": "namespace",
	"service":   "service",
	"status":    "status",
}

// bdZeroHist 让 traces 明细查询与 bdScanRows 的列序保持一致（明细没有预聚合桶）。
const bdZeroHist = "0,0,0,0,0,0,0,0,0,0,0,0,0,0,0,0"

const bdAgentAppExpr = "COALESCE(NULLIF(`app`,''),`service`)"

const bdAgentKeyExpr = "COALESCE(NULLIF(`agent_id`,''), NULLIF(`agent`,''), '(unknown)')"

// Breakdown 按 span 口径聚合一个维度。
func (d *DB) Breakdown(ctx context.Context, f store.Filter, field string) ([]model.BreakdownRow, error) {
	col, ok := bdSpanCols[field]
	if !ok {
		return nil, fmt.Errorf("doris: unsupported breakdown field %q", field)
	}
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	kindCond, kindArgs := bdKindCond(f, field)
	emptyCond := ""
	if bdDropEmpty(field) {
		emptyCond = " AND `" + col + "` <> ''"
	}

	var rows []model.BreakdownRow
	if col != "app" && d.bdRollupReady(ctx, f) {
		var err error
		rows, err = d.breakdownRollup(ctx, f, field, kindCond, kindArgs)
		if err != nil {
			return nil, err
		}
	}
	if rows == nil {
		var err error
		rows, err = d.breakdownRaw(ctx, bdClamp(f, 6*3600_000), col, kindCond, kindArgs, emptyCond)
		if err != nil {
			return nil, err
		}
	}
	// 直方图只能给近似分位：短窗口用明细的最近秩覆盖，避免桶内插值超过真实最大值。
	if f.ToMs-f.FromMs <= 24*3600_000 && len(rows) > 0 {
		if exact, err := d.bdExactP95Spans(ctx, bdClamp(f, 24*3600_000), col, kindCond, kindArgs, emptyCond); err == nil {
			for i := range rows {
				if v, ok := exact[rows[i].Key]; ok {
					rows[i].P95 = v
				}
			}
		}
	}
	return rows, nil
}

// breakdownRollup 读预聚合表；过滤条件无法表达时返回 nil（调用方回退明细）。
func (d *DB) breakdownRollup(ctx context.Context, f store.Filter, field, kindCond string, kindArgs []any) ([]model.BreakdownRow, error) {
	if field == "tool" {
		w, args, ok := bdToolRollupWhere(f)
		if !ok {
			return nil, nil
		}
		// tool_1m 没有 token 列：工具本身不产 token，in/out 用 0 占位以保持列序。
		q := "SELECT COALESCE(NULLIF(`tool`,''),'(unknown)') k, COALESCE(SUM(`cnt`),0), " +
			"COALESCE(SUM(`errors`),0), COALESCE(SUM(`sum_dur`),0), 0, 0, COALESCE(SUM(`cost`),0), " +
			histCols + " FROM `tool_1m` WHERE " + w + " AND `tool` <> '' GROUP BY k ORDER BY 2 DESC LIMIT 50"
		return d.bdQuery(ctx, q, args, "breakdown tool")
	}
	col, ok := bdRollupCols[field]
	if !ok {
		return nil, nil
	}
	w, args, ok := bdMetricsRollupWhere(f)
	if !ok {
		return nil, nil
	}
	w += kindCond
	args = append(args, kindArgs...)
	if bdDropEmpty(field) {
		w += " AND `" + col + "` <> ''"
	}
	q := fmt.Sprintf("SELECT COALESCE(NULLIF(`%s`,''),'(unknown)') k, COALESCE(SUM(`cnt`),0), "+
		"COALESCE(SUM(`errors`),0), COALESCE(SUM(`sum_dur`),0), COALESCE(SUM(`sum_in`),0), "+
		"COALESCE(SUM(`sum_out`),0), COALESCE(SUM(`cost`),0), %s FROM `metrics_1m` WHERE %s "+
		"GROUP BY k ORDER BY 2 DESC LIMIT 50", col, histCols, w)
	return d.bdQuery(ctx, q, args, "breakdown")
}

// breakdownRaw 扫 spans 明细（rollup 未覆盖或维度不在聚合表里）。
func (d *DB) breakdownRaw(ctx context.Context, f store.Filter, col, kindCond string, kindArgs []any, emptyCond string) ([]model.BreakdownRow, error) {
	w, args := d.whereSpans(f)
	w += kindCond
	args = append(args, kindArgs...)
	w += emptyCond
	// 单趟扫描 + 16 桶直方图：不排序、不用窗口函数，几十万行也能保持内存平坦。
	q := "SELECT COALESCE(NULLIF(`" + col + "`,''),'(unknown)') k, COUNT(*), " +
		"COALESCE(SUM(CASE WHEN `status`='error' THEN 1 ELSE 0 END),0), " +
		"COALESCE(SUM(`duration_ms`),0), COALESCE(SUM(`input_tokens`),0), " +
		"COALESCE(SUM(`output_tokens`),0), COALESCE(SUM(`cost_usd`),0), " +
		histColumns("`duration_ms`") + " FROM `spans` WHERE " + w + " GROUP BY k ORDER BY 2 DESC LIMIT 50"
	return d.bdQuery(ctx, q, args, "breakdown spans")
}

// TracesBreakdown 按 trace 口径聚合一个维度：一条链路算一次请求，
// 不会被子 span 稀释错误率（服务页/成本页的 RED 数字）。
func (d *DB) TracesBreakdown(ctx context.Context, f store.Filter, field string, limit int) ([]model.BreakdownRow, error) {
	col, ok := bdTraceCols[field]
	if !ok {
		return nil, fmt.Errorf("doris: unsupported trace breakdown field %q", field)
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}

	var rows []model.BreakdownRow
	if col != "app" && col != "agent" && d.bdRollupReady(ctx, f) {
		var err error
		rows, err = d.tracesBreakdownRollup(ctx, f, col, limit)
		if err != nil {
			return nil, err
		}
		if rows != nil && f.ToMs-f.FromMs <= 31*86400_000 {
			// 老数据补列前 sum_dur 为 0：用明细 AVG 回填，不把平均耗时留成 0。
			if avg, err := d.bdExactAvgTraces(ctx, bdClamp(f, 31*86400_000), col); err == nil {
				for i := range rows {
					if rows[i].AvgMs > 0 {
						continue
					}
					if v, ok := avg[rows[i].Key]; ok {
						rows[i].AvgMs = v
					}
				}
			}
		}
	}
	if rows == nil {
		var err error
		rows, err = d.tracesBreakdownRaw(ctx, bdClamp(f, 24*3600_000), col, limit)
		if err != nil {
			return nil, err
		}
	}
	// trace_1m 只有直方图桶：短窗口用 traces 明细算精确最近秩分位。
	if f.ToMs-f.FromMs <= 24*3600_000 && len(rows) > 0 {
		if exact, err := d.bdExactP95Traces(ctx, bdClamp(f, 24*3600_000), field); err == nil {
			for i := range rows {
				if v, ok := exact[rows[i].Key]; ok {
					rows[i].P95 = v
				}
			}
		}
	}
	return rows, nil
}

// tracesBreakdownRollup 读 trace_1m；过滤条件无法表达时返回 nil（回退明细）。
func (d *DB) tracesBreakdownRollup(ctx context.Context, f store.Filter, col string, limit int) ([]model.BreakdownRow, error) {
	w, args, ok := bdTraceRollupWhere(f)
	if !ok {
		return nil, nil
	}
	q := fmt.Sprintf("SELECT COALESCE(NULLIF(`%s`,''),'(unknown)') k, COALESCE(SUM(`cnt`),0), "+
		"COALESCE(SUM(`errors`),0), COALESCE(SUM(`sum_dur`),0), COALESCE(SUM(`sum_in`),0), "+
		"COALESCE(SUM(`sum_out`),0), COALESCE(SUM(`cost`),0), %s FROM `trace_1m` WHERE %s "+
		"GROUP BY k ORDER BY 2 DESC LIMIT %d", col, histCols, w, limit)
	return d.bdQuery(ctx, q, args, "traces breakdown")
}

// tracesBreakdownRaw 扫 traces 明细。
func (d *DB) tracesBreakdownRaw(ctx context.Context, f store.Filter, col string, limit int) ([]model.BreakdownRow, error) {
	w, args := d.whereTraces(f)
	q := fmt.Sprintf("SELECT COALESCE(NULLIF(`%s`,''),'(unknown)') k, COUNT(*), "+
		"COALESCE(SUM(CASE WHEN `error_count` > 0 THEN 1 ELSE 0 END),0), "+
		"COALESCE(SUM(`duration_ms`),0), COALESCE(SUM(`input_tokens`),0), "+
		"COALESCE(SUM(`output_tokens`),0), COALESCE(SUM(`cost_usd`),0), %s "+
		"FROM `traces` WHERE %s GROUP BY k ORDER BY 2 DESC LIMIT %d", col, bdZeroHist, w, limit)
	return d.bdQuery(ctx, q, args, "traces breakdown detail")
}

// Agents 聚合智能体清单（trace 口径）：智能体 = (namespace, app, agent_id) 的一组链路。
// 同名 agent 出现在两个应用/命名空间下必须是两行，否则量会被合并。
func (d *DB) Agents(ctx context.Context, f store.Filter, typ string, q string, includeUnknown bool, limit int, offset int) ([]store.AgentSummary, int64, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	if offset < 0 {
		offset = 0
	}
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, 0, err
	}
	f = bdClamp(f, 31*86400_000)
	w, wargs := d.whereTraces(f)

	// active：最近 1 小时内有链路的智能体（与列表页绿点一致）。
	activeSince := f.ToMs - 3600_000
	inner := "SELECT COALESCE(MAX(`agent_id`),'') id, " +
		"COALESCE(MAX(NULLIF(`agent`,'')),'(unknown)') name, " + bdAgentAppExpr + " app, " +
		"`namespace` AS ns, MAX(`env`) env, COUNT(*) requests, " +
		"COALESCE(SUM(CASE WHEN `error_count` > 0 THEN 1 ELSE 0 END),0) errors, " +
		"COALESCE(SUM(`input_tokens`),0) tin, COALESCE(SUM(`output_tokens`),0) tout, " +
		"COALESCE(SUM(`duration_ms`),0) dur, COUNT(DISTINCT NULLIF(`session_id`,'')) sessions, " +
		"MAX(`end_ms`) last_ms, " +
		"SUM(CASE WHEN LOWER(`name`) LIKE 'workflow%' THEN 1 ELSE 0 END) wf, " +
		"SUM(CASE WHEN LOWER(`name`) LIKE 'message%' THEN 1 ELSE 0 END) msg, " +
		"SUM(CASE WHEN LOWER(`name`) LIKE '%agent%' THEN 1 ELSE 0 END) ag, " +
		"SUM(CASE WHEN `start_ms` >= ? THEN 1 ELSE 0 END) active " +
		"FROM `traces` WHERE " + w +
		" GROUP BY ns, " + bdAgentAppExpr + ", " + bdAgentKeyExpr
	typeExpr := "CASE WHEN wf > 0 THEN 'workflow' WHEN msg > 0 THEN 'chatflow' WHEN ag > 0 THEN 'agent' ELSE '' END"

	// 过滤条件在 Go 侧拼：避免 Doris 对 `? = ''` 的参数类型推断失败。
	var filters []string
	var fargs []any
	if typ != "" {
		filters = append(filters, typeExpr+" = ?")
		fargs = append(fargs, typ)
	}
	if q != "" {
		pattern := "%" + escapeLike(q) + "%"
		filters = append(filters, "(name LIKE ? OR app LIKE ?)")
		fargs = append(fargs, pattern, pattern)
	}
	if !includeUnknown {
		filters = append(filters, "name <> '(unknown)'")
	}
	wherePart := ""
	if len(filters) > 0 {
		wherePart = " WHERE " + strings.Join(filters, " AND ")
	}

	baseArgs := append([]any{activeSince}, wargs...)
	queryArgs := append(append([]any{}, baseArgs...), fargs...)
	pageSQL := "SELECT id, name, app, ns, env, requests, errors, tin, tout, dur, sessions, last_ms, " +
		typeExpr + " atype, active FROM (" + inner + ") x" + wherePart +
		" ORDER BY requests DESC, name LIMIT " + fmt.Sprint(limit) + " OFFSET " + fmt.Sprint(offset)
	rows, err := d.db.QueryContext(ctx, pageSQL, queryArgs...)
	if err != nil {
		return nil, 0, fmt.Errorf("doris: list agents: %w", err)
	}
	out, err := scanAgentRows(rows)
	if err != nil {
		return nil, 0, fmt.Errorf("doris: list agents: %w", err)
	}

	// total 用独立 COUNT：翻页翻过头时也有真实总数。
	countSQL := "SELECT COUNT(*) FROM (" + inner + ") x" + wherePart
	var total int64
	if err := d.db.QueryRowContext(ctx, countSQL, queryArgs...).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("doris: count agents: %w", err)
	}

	// p95：窗口不大时按 traces 明细算精确最近秩（与 Breakdown 同一套口径）。
	if f.ToMs-f.FromMs <= 24*3600_000 && len(out) > 0 {
		if p95, err := d.bdAgentP95(ctx, bdClamp(f, 24*3600_000)); err == nil {
			for i := range out {
				out[i].P95Ms = p95[out[i].Namespace+"\x00"+out[i].App+"\x00"+out[i].Name]
			}
		}
	}
	return out, total, nil
}

// scanAgentRows 消费 Agents 的分页结果；空结果返回非 nil 切片（JSON 里是 [] 而不是 null）。
func scanAgentRows(rows *sql.Rows) ([]store.AgentSummary, error) {
	defer rows.Close()
	out := []store.AgentSummary{}
	for rows.Next() {
		var a store.AgentSummary
		var sumDur, active int64
		if err := rows.Scan(&a.ID, &a.Name, &a.App, &a.Namespace, &a.Env, &a.Requests, &a.Errors,
			&a.TokensIn, &a.TokensOut, &sumDur, &a.Sessions, &a.LastSeenMs, &a.Type, &active); err != nil {
			return nil, err
		}
		a.Tokens = a.TokensIn + a.TokensOut
		if a.Requests > 0 {
			a.AvgMs = float64(sumDur) / float64(a.Requests)
			a.SuccessRate = float64(a.Requests-a.Errors) / float64(a.Requests) * 100
		}
		a.Active = active > 0
		out = append(out, a)
	}
	return out, rows.Err()
}

// AgentBreakdown 按链路归属聚合 agent：token/成本来自整条链路，
// 而不是 agent 根 span（根 span 上没有 token，按 span 聚合会全是 0）。
func (d *DB) AgentBreakdown(ctx context.Context, f store.Filter) ([]model.BreakdownRow, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	f = bdClamp(f, 24*3600_000)
	w, args := d.whereTraces(f)
	q := "SELECT COALESCE(NULLIF(`agent`,''),'(unknown)') k, COUNT(*), " +
		"COALESCE(SUM(CASE WHEN `error_count` > 0 THEN 1 ELSE 0 END),0), " +
		"COALESCE(SUM(`duration_ms`),0), COALESCE(SUM(`input_tokens`),0), " +
		"COALESCE(SUM(`output_tokens`),0), COALESCE(SUM(`cost_usd`),0), " + bdZeroHist +
		" FROM `traces` WHERE " + w + " GROUP BY k ORDER BY 2 DESC LIMIT 50"
	rows, err := d.bdQuery(ctx, q, args, "agent breakdown")
	if err != nil {
		return nil, err
	}
	if len(rows) > 0 {
		if exact, err := d.bdExactP95Traces(ctx, f, "agent"); err == nil {
			for i := range rows {
				if v, ok := exact[rows[i].Key]; ok {
					rows[i].P95 = v
				}
			}
		}
	}
	return rows, nil
}

// bdQuery 执行分组聚合查询并按统一的列序组装结果行。
func (d *DB) bdQuery(ctx context.Context, q string, args []any, label string) ([]model.BreakdownRow, error) {
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: %s: %w", label, err)
	}
	out, err := bdScanRows(rows)
	if err != nil {
		return nil, fmt.Errorf("doris: %s scan: %w", label, err)
	}
	return out, nil
}

// bdScanRows 消费 (key,count,errors,sum_dur,tokens_in,tokens_out,cost,b0..b15) 列序，
// 并补上 tokens 合计、平均耗时、直方图 p95 与占比。
func bdScanRows(rows *sql.Rows) ([]model.BreakdownRow, error) {
	defer rows.Close()
	out := []model.BreakdownRow{}
	var total int64
	for rows.Next() {
		var r model.BreakdownRow
		var sumDur, tokensIn, tokensOut int64
		counts := make([]int64, 16)
		dest := []any{&r.Key, &r.Count, &r.Errors, &sumDur, &tokensIn, &tokensOut, &r.CostUSD}
		for i := range counts {
			dest = append(dest, &counts[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		r.TokensIn, r.TokensOut = tokensIn, tokensOut
		r.Tokens = tokensIn + tokensOut
		if r.Count > 0 {
			r.AvgMs = float64(sumDur) / float64(r.Count)
		}
		r.P95 = pctFromHist(counts, 0.95)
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

// bdKindCond 给「只在模型调用上才有意义」的维度补 kind 收窄：
// agent 根 span 也带 model，不排除会把同一次调用数两遍；embedding 的 kind
// 在不同 SDK 里是 emb/embedding/other，因此用白名单而不是黑名单。
// 查询本身已经限定 kind 时不再叠加，否则两个条件互斥、结果恒空。
func bdKindCond(f store.Filter, field string) (string, []any) {
	if f.Kind != "" {
		return "", nil
	}
	var kinds []string
	switch field {
	case "model", "prompt", "provider":
		kinds = []string{"llm", "emb", "embedding", "rerank", "other"}
	case "tool":
		kinds = []string{"tool"}
	case "agent":
		kinds = []string{"agent"}
	default:
		return "", nil
	}
	return " AND `kind` IN (" + placeholders(len(kinds)) + ")", anySlice(kinds)
}

// bdDropEmpty：该维度为空时不该出现 (unknown) 噪声行（没有 model 的 span 不是
// “未知模型的调用”，它根本没有模型）。
func bdDropEmpty(field string) bool {
	switch field {
	case "model", "prompt", "provider", "tool", "agent":
		return true
	}
	return false
}

// bdClamp 把窗口收窄到 maxWindow（明细回退时的护栏，避免扫全表）。
func bdClamp(f store.Filter, maxWindow int64) store.Filter {
	if f.ToMs-f.FromMs > maxWindow {
		f.FromMs = f.ToMs - maxWindow
	}
	return f
}

// bdRollupReady 判断窗口是否已被 rollup 覆盖：水位必须到窗口末尾的前一分钟，
// 且这段分钟的桶必须齐全（有缺口说明回填未到/正在修复）。
// 覆盖不足宁可回退明细，也不要让“有明细但分组为空/只统计最后两分钟”。
func (d *DB) bdRollupReady(ctx context.Context, f store.Filter) bool {
	if f.ToMs-f.FromMs > 31*86400_000 {
		return false
	}
	from, to := floorMinute(f.FromMs), floorMinute(f.ToMs)
	if to <= from {
		return false
	}
	fence, err := d.rollupFence(ctx)
	if err != nil || fence <= 0 || fence < to-60_000 {
		return false
	}
	// rollupBucket 只在五张聚合表写完后才写 rollup_minute：桶齐全才敢用聚合值。
	var n, first int64
	if err := d.db.QueryRowContext(ctx,
		"SELECT COUNT(DISTINCT `bucket_ms`), IFNULL(MIN(`bucket_ms`),0) FROM `rollup_minute` "+
			"WHERE `bucket_ms` >= ? AND `bucket_ms` < ?", from, to).Scan(&n, &first); err != nil {
		return false
	}
	return first == from && n == (to-from)/60000
}

// bdFlatOnlyReject：这些过滤只存在于明细表（或需要跨表 EXISTS），聚合表无法表达。
func bdFlatOnlyReject(f store.Filter) bool {
	return f.ForceRaw || f.Team != "" || f.Tool != "" || f.UserID != "" || f.Session != "" ||
		f.TraceID != "" || f.SpanID != "" || len(f.TraceIDs) > 0 || f.Text != "" ||
		len(f.ExcludeText) > 0 || f.Expr != nil || f.ScoreName != "" ||
		f.ScoreMin != nil || f.ScoreMax != nil || f.MinDurationMs > 0 ||
		f.MaxDurationMs > 0 || f.MinCost > 0 || f.MinTokens > 0
}

// bdInExclude 把 In/Exclude 翻译到聚合表列；出现聚合表没有的字段直接判不可用。
func bdInExclude(cond []string, args []any, f store.Filter, cols map[string]string) ([]string, []any, bool) {
	for field, vals := range f.In {
		col, ok := cols[field]
		if !ok {
			return nil, nil, false
		}
		if len(vals) == 0 {
			continue
		}
		cond = append(cond, "`"+col+"` IN ("+placeholders(len(vals))+")")
		args = append(args, anySlice(vals)...)
	}
	for field, vals := range f.Exclude {
		col, ok := cols[field]
		if !ok {
			return nil, nil, false
		}
		if len(vals) == 0 {
			continue
		}
		cond = append(cond, "`"+col+"` NOT IN ("+placeholders(len(vals))+")")
		args = append(args, anySlice(vals)...)
	}
	return cond, args, true
}

// bdMetricsRollupWhere 构造 metrics_1m 的 WHERE；不可表达时 ok=false。
func bdMetricsRollupWhere(f store.Filter) (string, []any, bool) {
	if bdFlatOnlyReject(f) || f.App != "" {
		return "", nil, false
	}
	c := []string{"`bucket_ms` >= ?", "`bucket_ms` < ?"}
	a := []any{floorMinute(f.FromMs), floorMinute(f.ToMs)}
	for _, eq := range []struct{ col, val string }{
		{"tenant", f.Tenant}, {"env", f.Env}, {"namespace", f.Namespace},
		{"service", f.Service}, {"agent", f.Agent}, {"kind", f.Kind},
		{"model", f.Model}, {"status", f.Status},
	} {
		if eq.val != "" {
			c = append(c, "`"+eq.col+"` = ?")
			a = append(a, eq.val)
		}
	}
	c, a, ok := bdInExclude(c, a, f, bdRollupCols)
	if !ok {
		return "", nil, false
	}
	return strings.Join(c, " AND "), a, true
}

// bdTraceRollupWhere 构造 trace_1m 的 WHERE；维度比 metrics_1m 更少。
func bdTraceRollupWhere(f store.Filter) (string, []any, bool) {
	if bdFlatOnlyReject(f) || f.App != "" || f.Agent != "" || f.Kind != "" || f.Model != "" {
		return "", nil, false
	}
	c := []string{"`bucket_ms` >= ?", "`bucket_ms` < ?"}
	a := []any{floorMinute(f.FromMs), floorMinute(f.ToMs)}
	for _, eq := range []struct{ col, val string }{
		{"tenant", f.Tenant}, {"env", f.Env}, {"namespace", f.Namespace},
		{"service", f.Service}, {"status", f.Status},
	} {
		if eq.val != "" {
			c = append(c, "`"+eq.col+"` = ?")
			a = append(a, eq.val)
		}
	}
	c, a, ok := bdInExclude(c, a, f, bdTraceRollupCols)
	if !ok {
		return "", nil, false
	}
	return strings.Join(c, " AND "), a, true
}

// bdToolRollupWhere 构造 tool_1m 的 WHERE。该表只有 tenant/env/tool 三个可过滤维度，
// 其他条件（service/namespace/状态/IN…）一律回退 spans 明细，避免静默算成全量。
func bdToolRollupWhere(f store.Filter) (string, []any, bool) {
	if bdFlatOnlyReject(f) || f.App != "" || f.Service != "" || f.Namespace != "" ||
		f.Agent != "" || f.Kind != "" || f.Model != "" || f.Status != "" ||
		len(f.In) > 0 || len(f.Exclude) > 0 {
		return "", nil, false
	}
	c := []string{"`bucket_ms` >= ?", "`bucket_ms` < ?"}
	a := []any{floorMinute(f.FromMs), floorMinute(f.ToMs)}
	if f.Tenant != "" {
		c = append(c, "`tenant` = ?")
		a = append(a, f.Tenant)
	}
	if f.Env != "" {
		c = append(c, "`env` = ?")
		a = append(a, f.Env)
	}
	if f.Tool != "" {
		c = append(c, "`tool` = ?")
		a = append(a, f.Tool)
	}
	return strings.Join(c, " AND "), a, true
}

// bdExactP95Spans：按 spans 明细算 95 分位（最近秩，等价 rn <= ceil(n*95/100)）。
func (d *DB) bdExactP95Spans(ctx context.Context, f store.Filter, col, kindCond string, kindArgs []any, emptyCond string) (map[string]float64, error) {
	w, args := d.whereSpans(f)
	w += kindCond
	args = append(args, kindArgs...)
	w += emptyCond
	q := fmt.Sprintf("WITH x AS (SELECT COALESCE(NULLIF(`%s`,''),'(unknown)') k, `duration_ms` v, "+
		"ROW_NUMBER() OVER (PARTITION BY `%s` ORDER BY `duration_ms`) rn, "+
		"COUNT(*) OVER (PARTITION BY `%s`) n FROM `spans` WHERE %s) "+
		"SELECT k, MAX(CASE WHEN rn * 100 <= n * 95 + 99 THEN v END) FROM x GROUP BY k",
		col, col, col, w)
	return d.bdScanP95(ctx, q, args)
}

// bdExactP95Traces：按 traces 明细算 95 分位（trace_1m 只有直方图桶，插值会失真）。
func (d *DB) bdExactP95Traces(ctx context.Context, f store.Filter, field string) (map[string]float64, error) {
	col, ok := bdTraceCols[field]
	if !ok {
		return nil, fmt.Errorf("doris: unsupported trace breakdown field %q", field)
	}
	w, args := d.whereTraces(f)
	q := fmt.Sprintf("WITH x AS (SELECT COALESCE(NULLIF(`%s`,''),'(unknown)') k, `duration_ms` v, "+
		"ROW_NUMBER() OVER (PARTITION BY `%s` ORDER BY `duration_ms`) rn, "+
		"COUNT(*) OVER (PARTITION BY `%s`) n FROM `traces` WHERE %s) "+
		"SELECT k, MAX(CASE WHEN rn * 100 <= n * 95 + 99 THEN v END) FROM x GROUP BY k",
		col, col, col, w)
	return d.bdScanP95(ctx, q, args)
}

func (d *DB) bdScanP95(ctx context.Context, q string, args []any) (map[string]float64, error) {
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: exact p95: %w", err)
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var k string
		var v sql.NullInt64
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		if v.Valid {
			out[k] = float64(v.Int64)
		}
	}
	return out, rows.Err()
}

// bdExactAvgTraces：按 traces 明细算平均耗时（顺序聚合，不排序），
// 用于回填补列前 sum_dur=0 的聚合行。
func (d *DB) bdExactAvgTraces(ctx context.Context, f store.Filter, col string) (map[string]float64, error) {
	w, args := d.whereTraces(f)
	q := fmt.Sprintf("SELECT COALESCE(NULLIF(`%s`,''),'(unknown)') k, AVG(`duration_ms`) "+
		"FROM `traces` WHERE %s GROUP BY k", col, w)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: exact avg: %w", err)
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var k string
		var v sql.NullFloat64
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		if v.Valid {
			out[k] = v.Float64
		}
	}
	return out, rows.Err()
}

// bdAgentP95 按 (namespace, app, agent) 算精确 95 分位，键用 \x00 连接。
func (d *DB) bdAgentP95(ctx context.Context, f store.Filter) (map[string]float64, error) {
	w, args := d.whereTraces(f)
	key := "`namespace`, " + bdAgentAppExpr + ", " + bdAgentKeyExpr
	q := "WITH x AS (SELECT `namespace` ns, " + bdAgentAppExpr + " app, " + bdAgentKeyExpr + " ag, " +
		"`duration_ms` v, ROW_NUMBER() OVER (PARTITION BY " + key + " ORDER BY `duration_ms`) rn, " +
		"COUNT(*) OVER (PARTITION BY " + key + ") n FROM `traces` WHERE " + w + ") " +
		"SELECT ns, app, ag, MAX(CASE WHEN rn * 100 <= n * 95 + 99 THEN v END) FROM x GROUP BY ns, app, ag"
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: agent p95: %w", err)
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var ns, app, ag string
		var v sql.NullInt64
		if err := rows.Scan(&ns, &app, &ag, &v); err != nil {
			return nil, err
		}
		if v.Valid {
			out[ns+"\x00"+app+"\x00"+ag] = float64(v.Int64)
		}
	}
	return out, rows.Err()
}
