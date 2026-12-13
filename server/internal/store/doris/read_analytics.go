package doris

import (
	"context"
	"fmt"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// Analytics 是通用分组查询：≤2 个维度 + 一个指标。走 spans 明细（通用、正确），
// 需要大窗口性能时上层会先用 Breakdown/Series 的 rollup 路径。
func (d *DB) Analytics(ctx context.Context, f store.Filter, dims []string, metric string) ([]model.BreakdownRow, error) {
	if len(dims) == 0 {
		return nil, fmt.Errorf("group_by is required")
	}
	if len(dims) > 2 {
		dims = dims[:2]
	}
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	f = clampDetailWindow(f, 6*3600_000)
	cols := make([]string, 0, len(dims))
	for _, dim := range dims {
		c, ok := spanCol(strings.ToLower(dim))
		if !ok {
			return nil, fmt.Errorf("doris: unsupported group_by %q", dim)
		}
		cols = append(cols, c)
	}
	w, args := d.whereSpans(f)

	exprs := make([]string, len(cols))
	groupBy := make([]string, len(cols))
	for i, c := range cols {
		exprs[i] = "COALESCE(NULLIF(`" + c + "`,''),'(unknown)')"
		groupBy[i] = exprs[i]
	}
	q := fmt.Sprintf("SELECT %s, COUNT(*), COALESCE(SUM(CASE WHEN `status`='error' THEN 1 ELSE 0 END),0), "+
		"COALESCE(SUM(`duration_ms`),0), COALESCE(SUM(`input_tokens`),0), COALESCE(SUM(`output_tokens`),0), "+
		"COALESCE(SUM(`cost_usd`),0), %s FROM `spans` WHERE %s GROUP BY %s ORDER BY 2 DESC LIMIT 100",
		strings.Join(exprs, ", "), histColumns("`duration_ms`"), w, strings.Join(groupBy, ", "))
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: analytics: %w", err)
	}
	defer rows.Close()

	var out []model.BreakdownRow
	var total int64
	for rows.Next() {
		var keys [2]string
		var cnt, errs, sumDur, tin, tout int64
		var cost float64
		hist := make([]int64, 16)
		dest := []any{&keys[0]}
		if len(cols) == 2 {
			dest = append(dest, &keys[1])
		}
		dest = append(dest, &cnt, &errs, &sumDur, &tin, &tout, &cost)
		dest = append(dest, histPtrs(hist)...)
		if err := rows.Scan(dest...); err != nil {
			return nil, fmt.Errorf("doris: scan analytics: %w", err)
		}
		r := model.BreakdownRow{Key: keys[0], Count: cnt, Errors: errs,
			TokensIn: tin, TokensOut: tout, Tokens: tin + tout, CostUSD: cost}
		if len(cols) == 2 {
			r.Key = keys[0] + " / " + keys[1]
		}
		if cnt > 0 {
			r.AvgMs = float64(sumDur) / float64(cnt)
		}
		r.P95 = pctFromHist(hist, 0.95)
		out = append(out, r)
		total += cnt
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
