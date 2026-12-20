package sqlite

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log"
	"math"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// Duration histogram edges (ms). 16 buckets: b0 = <25ms … b15 = >=204800ms.
// Percentiles are reconstructed from these counters, so a dashboard query
// reads a few thousand rollup rows instead of millions of spans. This is what
// keeps memory flat and made the old full-scan window functions unnecessary.
var histEdges = []float64{25, 50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600, 51200, 102400, 204800, 409600}

func histSelect(prefix string) string {
	var b strings.Builder
	b.WriteString(fmt.Sprintf("SUM(CASE WHEN %sduration_ms < %g THEN 1 ELSE 0 END)", prefix, histEdges[0]))
	for i := 1; i < len(histEdges); i++ {
		b.WriteString(fmt.Sprintf(",\n SUM(CASE WHEN %sduration_ms >= %g AND %sduration_ms < %g THEN 1 ELSE 0 END)",
			prefix, histEdges[i-1], prefix, histEdges[i]))
	}
	b.WriteString(fmt.Sprintf(",\n SUM(CASE WHEN %sduration_ms >= %g THEN 1 ELSE 0 END)", prefix, histEdges[len(histEdges)-1]))
	return b.String()
}

const histCols = "b0,b1,b2,b3,b4,b5,b6,b7,b8,b9,b10,b11,b12,b13,b14,b15"

// Rollup incrementally aggregates complete minutes into metrics_1m/tool_1m.
// It is idempotent per minute (delete+insert inside one transaction) and
// bounded per call so it never holds a long write transaction.
// Rollup advances the pre-aggregation watermark. Work is bounded per call so
// it can run from a request or the background worker without long stalls.
func (d *DB) Rollup(ctx context.Context, _, toMs int64) error {
	d.rollupMu.Lock()
	defer d.rollupMu.Unlock()
	return d.rollupLocked(ctx, toMs, 60)
}

// RepairGaps finds the earliest minute that has spans but no rollup row and
// rewinds the watermark there. Expensive: run at startup and every few minutes
// from the background worker, never from a request.
func (d *DB) RepairGaps(ctx context.Context) {
	d.rollupMu.Lock()
	defer d.rollupMu.Unlock()
	nowMin := floorMinute(time.Now().UnixMilli())
	// Bounded lookback: a 24h gap scan holds rollupMu for seconds and starves
	// live requests. Deeper history is covered by rollup_minute + backfill.
	from := nowMin - 30*60_000
	if minSeen, _ := d.metaInt(ctx, "rollup_min_seen"); minSeen > 0 && minSeen > from {
		from = minSeen
	}
	if gap := d.firstGap(ctx, from, nowMin); gap > 0 {
		_ = d.setWatermark(ctx, gap)
	}
}

func (d *DB) rollupLocked(ctx context.Context, toMs int64, maxMinutes int) error {
	wm, err := d.watermark(ctx)
	if err != nil {
		return err
	}
	var minStart sql.NullInt64
	if err := d.r.QueryRowContext(ctx, "SELECT MIN(start_ms) FROM spans").Scan(&minStart); err != nil {
		return err
	}
	if !minStart.Valid {
		return nil
	}
	ms := floorMinute(minStart.Int64)
	minSeen, _ := d.metaInt(ctx, "rollup_min_seen")
	if minSeen == 0 || ms < minSeen {
		// Older data than we have ever seen (import/backfill): restart there.
		if wm == 0 || ms < wm {
			wm = ms
		}
		_ = d.setMetaInt(ctx, "rollup_min_seen", ms)
	}
	if wm == 0 {
		wm = ms
	}
	nowMin := floorMinute(toMs)
	end := nowMin + 60000 // include the current partial minute
	if end <= wm {
		return nil
	}
	// Always refresh the last few minutes: spans arrive late and the current
	// minute is still filling up.
	if tail := nowMin - 4*60000; wm > tail {
		wm = tail
	}
	if maxMinutes <= 0 {
		maxMinutes = 60
	}
	if end-wm > int64(maxMinutes)*60000 {
		end = wm + int64(maxMinutes)*60000
	}
	for cur := wm; cur < end; cur += 60000 {
		if err := d.rollupMinute(ctx, cur, cur+60000); err != nil {
			return err
		}
	}
	newWM := end
	if newWM > nowMin {
		newWM = nowMin
	}
	return d.setWatermark(ctx, newWM)
}

func floorMinute(ms int64) int64 { return (ms / 60000) * 60000 }

func (d *DB) rollupMinute(ctx context.Context, from, to int64) error {
	tx, err := d.w.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(ctx, "DELETE FROM metrics_1m WHERE bucket_ms = ?", from); err != nil {
		return err
	}
	spansSQL := fmt.Sprintf(`
INSERT INTO metrics_1m (bucket_ms, tenant, env, namespace, service, agent, kind, model, provider, prompt, status,
  cnt, errors, sum_dur, sum_in, sum_out, cost, %s)
SELECT ?, tenant, env, namespace, service, agent, kind, model, gen_ai_system, prompt_name, status,
  COUNT(*), SUM(CASE WHEN status='error' THEN 1 ELSE 0 END),
  SUM(duration_ms), SUM(input_tokens), SUM(output_tokens), SUM(cost_usd), %s
FROM spans WHERE start_ms >= ? AND start_ms < ?
GROUP BY tenant, env, namespace, service, agent, kind, model, gen_ai_system, prompt_name, status`,
		histCols, histSelect(""))
	if _, err := tx.ExecContext(ctx, spansSQL, from, from, to); err != nil {
		return fmt.Errorf("rollup spans %d: %w", from, err)
	}

	if _, err := tx.ExecContext(ctx, "DELETE FROM trace_1m WHERE bucket_ms = ?", from); err != nil {
		return err
	}
	traceSQL := fmt.Sprintf(`
INSERT INTO trace_1m (bucket_ms, tenant, env, namespace, service, status, cnt, errors, sum_in, sum_out, sum_dur, cost, %s)
SELECT ?, tenant, env, namespace, service, status, COUNT(*),
  SUM(CASE WHEN error_count > 0 THEN 1 ELSE 0 END),
  SUM(input_tokens), SUM(output_tokens), SUM(duration_ms), SUM(cost_usd), %s
FROM traces WHERE start_ms >= ? AND start_ms < ?
GROUP BY tenant, env, namespace, service, status`, histCols, histSelect(""))
	if _, err := tx.ExecContext(ctx, traceSQL, from, from, to); err != nil {
		return fmt.Errorf("rollup traces %d: %w", from, err)
	}

	if _, err := tx.ExecContext(ctx, "DELETE FROM error_1m WHERE bucket_ms = ?", from); err != nil {
		return err
	}
	errSQL := `
INSERT INTO error_1m (bucket_ms, tenant, error_type, error_msg, service, tool,
  cnt, first_ms, last_ms, sample_trace, sample_span, cost)
SELECT ?, tenant, COALESCE(NULLIF(error_type,''),'(unknown)'),
  substr(COALESCE(NULLIF(error_msg,''),'(no message)'),1,80),
  service, COALESCE(tool_name,''), COUNT(*), MIN(start_ms), MAX(start_ms),
  MIN(trace_id), MIN(span_id), SUM(cost_usd)
FROM spans WHERE status='error' AND start_ms >= ? AND start_ms < ?
GROUP BY 2,3,4,5,6`
	if _, err := tx.ExecContext(ctx, errSQL, from, from, to); err != nil {
		return fmt.Errorf("rollup errors %d: %w", from, err)
	}

	if _, err := tx.ExecContext(ctx, "DELETE FROM edge_1m WHERE bucket_ms = ?", from); err != nil {
		return err
	}
	edgeSQL := `
INSERT INTO edge_1m (bucket_ms, tenant, service, kind, target, cnt, errors, cost)
SELECT ?, tenant, service, CASE WHEN model <> '' THEN 'model' ELSE 'tool' END,
  CASE WHEN model <> '' THEN model ELSE tool_name END,
  COUNT(*), SUM(CASE WHEN status='error' THEN 1 ELSE 0 END), SUM(cost_usd)
FROM spans
WHERE start_ms >= ? AND start_ms < ?
  AND ((kind='tool' AND tool_name <> '') OR model <> '')
GROUP BY 2,3,4,5`
	if _, err := tx.ExecContext(ctx, edgeSQL, from, from, to); err != nil {
		return fmt.Errorf("rollup edges %d: %w", from, err)
	}

	if _, err := tx.ExecContext(ctx, "DELETE FROM tool_1m WHERE bucket_ms = ?", from); err != nil {
		return err
	}
	toolSQL := fmt.Sprintf(`
INSERT INTO tool_1m (bucket_ms, tenant, env, tool, cnt, errors, sum_dur, cost, %s)
SELECT ?, tenant, env, tool_name, COUNT(*), SUM(CASE WHEN status='error' THEN 1 ELSE 0 END),
  SUM(duration_ms), SUM(cost_usd), %s
FROM spans WHERE kind='tool' AND tool_name <> '' AND start_ms >= ? AND start_ms < ?
GROUP BY tenant, env, tool_name`, histCols, histSelect(""))
	if _, err := tx.ExecContext(ctx, toolSQL, from, from, to); err != nil {
		return fmt.Errorf("rollup tools %d: %w", from, err)
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if _, err := d.w.ExecContext(ctx,
		"INSERT OR IGNORE INTO rollup_minute(bucket_ms) VALUES(?)", from); err != nil {
		log.Printf("rollup minute marker: %v", err)
	}
	if wm, _ := d.metaInt(ctx, "error_wm"); to > wm {
		_ = d.setMetaInt(ctx, "error_wm", to)
	}
	return nil
}

// BackfillErrors populates error_1m for history that predates the table. Runs
// once at startup (guarded by a meta flag) so long-window error queries do not
// full-scan raw spans.
func (d *DB) BackfillErrors(ctx context.Context) {
	// Seed the processed-minute marker from rollups written before it existed.
	// This must run even when the error backfill is already done.
	if seeded, _ := d.metaInt(ctx, "rollup_minute_seeded"); seeded != 1 {
		if _, err := d.w.ExecContext(ctx,
			"INSERT OR IGNORE INTO rollup_minute(bucket_ms) SELECT DISTINCT bucket_ms FROM metrics_1m"); err != nil {
			log.Printf("seed rollup_minute: %v", err)
		} else {
			_ = d.setMetaInt(ctx, "rollup_minute_seeded", 1)
		}
	}
	// One-time backfill of the topology edges (same pass over history).
	if done, _ := d.metaInt(ctx, "edge_backfill_done"); done != 1 {
		var mn, mx sql.NullInt64
		if err := d.r.QueryRowContext(ctx,
			"SELECT MIN(start_ms), MAX(start_ms) FROM spans WHERE kind IN ('tool','llm')").Scan(&mn, &mx); err == nil && mn.Valid && mx.Valid {
			// Only the recent tail: deeper history is served by the raw path.
			start := mn.Int64
			if cutoff := time.Now().Add(-6 * time.Hour).UnixMilli(); start < cutoff {
				start = cutoff
			}
			for cur := floorMinute(start); cur < mx.Int64; cur += 3600_000 {
				if _, err := d.w.ExecContext(ctx, `
INSERT OR REPLACE INTO edge_1m (bucket_ms, tenant, service, kind, target, cnt, errors, cost)
SELECT (start_ms/60000)*60000, tenant, service,
  CASE WHEN model <> '' THEN 'model' ELSE 'tool' END,
  CASE WHEN model <> '' THEN model ELSE tool_name END,
  COUNT(*), SUM(CASE WHEN status='error' THEN 1 ELSE 0 END), SUM(cost_usd)
FROM spans WHERE start_ms >= ? AND start_ms < ?
  AND ((kind='tool' AND tool_name <> '') OR model <> '')
GROUP BY 1,2,3,4,5`, cur, cur+3600_000); err != nil {
					log.Printf("backfill edges at %d: %v", cur, err)
					return
				}
			}
			_ = d.setMetaInt(ctx, "edge_backfill_done", 1)
		}
	}
	if done, _ := d.metaInt(ctx, "error_backfill_done"); done == 1 {
		return
	}
	var minMs, maxMs sql.NullInt64
	if err := d.r.QueryRowContext(ctx,
		"SELECT MIN(start_ms), MAX(start_ms) FROM spans WHERE status='error'").Scan(&minMs, &maxMs); err != nil {
		return
	}
	if !minMs.Valid || !maxMs.Valid {
		_ = d.setMetaInt(ctx, "error_backfill_done", 1)
		return
	}
	const chunk = 3600_000
	for cur := floorMinute(minMs.Int64); cur < maxMs.Int64; cur += chunk {
		next := cur + chunk
		_, err := d.w.ExecContext(ctx, `
INSERT OR REPLACE INTO error_1m (bucket_ms, tenant, error_type, error_msg, service, tool,
  cnt, first_ms, last_ms, sample_trace, sample_span, cost)
SELECT (start_ms/60000)*60000, tenant, COALESCE(NULLIF(error_type,''),'(unknown)'),
  substr(COALESCE(NULLIF(error_msg,''),'(no message)'),1,80),
  service, COALESCE(tool_name,''), COUNT(*), MIN(start_ms), MAX(start_ms),
  MIN(trace_id), MIN(span_id), SUM(cost_usd)
FROM spans WHERE status='error' AND start_ms >= ? AND start_ms < ?
GROUP BY 1,2,3,4,5,6`, cur, next)
		if err != nil {
			log.Printf("backfill errors at %d: %v", cur, err)
			return
		}
		_ = d.setMetaInt(ctx, "error_wm", next)
	}
	_ = d.setMetaInt(ctx, "error_backfill_done", 1)
}

// errorRollupCovers reports whether error_1m is complete up to toMs.
func (d *DB) errorRollupCovers(ctx context.Context, toMs int64) bool {
	wm, _ := d.metaInt(ctx, "error_wm")
	return wm >= toMs
}

// RollupLag returns milliseconds between the watermark and the current minute.
func (d *DB) RollupLag(ctx context.Context) int64 {
	wm, err := d.watermark(ctx)
	if err != nil {
		return 0
	}
	now := floorMinute(time.Now().UnixMilli())
	if wm >= now {
		return 0
	}
	return now - wm
}

func (d *DB) metaInt(ctx context.Context, key string) (int64, error) {
	var v string
	err := d.r.QueryRowContext(ctx, "SELECT v FROM meta WHERE k=?", key).Scan(&v)
	if err == sql.ErrNoRows {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	var n int64
	fmt.Sscanf(v, "%d", &n)
	return n, nil
}

func (d *DB) setMetaInt(ctx context.Context, key string, v int64) error {
	_, err := d.w.ExecContext(ctx,
		"INSERT INTO meta(k,v) VALUES(?,?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
		key, fmt.Sprintf("%d", v))
	return err
}

func (d *DB) watermark(ctx context.Context) (int64, error) {
	var v string
	err := d.r.QueryRowContext(ctx, "SELECT v FROM meta WHERE k='rollup_watermark'").Scan(&v)
	if err == sql.ErrNoRows {
		return 0, nil
	}
	if err != nil {
		return 0, err
	}
	var n int64
	fmt.Sscanf(v, "%d", &n)
	return n, nil
}

func (d *DB) setWatermark(ctx context.Context, ms int64) error {
	_, err := d.w.ExecContext(ctx,
		"INSERT INTO meta(k,v) VALUES('rollup_watermark',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v",
		fmt.Sprintf("%d", ms))
	return err
}

// hasRollup reports whether the requested window is covered by pre-aggregated
// rows. If not (fresh install, or data newer than the last rollup), callers
// fall back to the raw path with a clamped window.
type coverageEntry struct {
	ok bool
	at time.Time
}

func (d *DB) hasRollup(ctx context.Context, from, to int64) bool {
	key := [2]int64{floorMinute(from), floorMinute(to)}
	d.covMu.Lock()
	if e, ok := d.coverage[key]; ok && time.Since(e.at) < 5*time.Second {
		d.covMu.Unlock()
		return e.ok
	}
	d.covMu.Unlock()
	ok := d.computeCoverage(ctx, from, to)
	d.covMu.Lock()
	if len(d.coverage) > 256 {
		d.coverage = map[[2]int64]coverageEntry{}
	}
	d.coverage[key] = coverageEntry{ok: ok, at: time.Now()}
	d.covMu.Unlock()
	return ok
}

func (d *DB) computeCoverage(ctx context.Context, from, to int64) bool {
	// The rollup worker advances a single watermark sequentially and RepairGaps
	// rewinds it whenever a hole appears. So "watermark >= end of window" is a
	// cheap and sufficient proof that every minute in the window was processed
	// (once with data, once without). Counting minutes in rollup_minute was
	// wrong: idle minutes are processed but legitimately have no rows.
	wm, err := d.watermark(ctx)
	if err != nil || wm <= 0 {
		return false
	}
	hi := floorMinute(to)
	// 必须覆盖到窗口末尾（允许最后一分钟未完成）：只要 wm>lo 就算“可用”时，
	// 刚入库的几分钟会让 6h 窗口的 KPI/曲线只统计最后两分钟 —— 表现为
	// “链路有数据，概览却是 0”。覆盖不足宁可回退 raw（小数据量下毫秒级）。
	return wm >= hi-60_000
}

// fillGaps rolls up at most maxMinutes missing minutes. Used by the request
// path so a handful of holes never forces a full raw scan.
func (d *DB) fillGaps(ctx context.Context, from, to int64, maxMinutes int) int {
	filled := 0
	for filled < maxMinutes {
		gap := d.firstGap(ctx, from, to)
		if gap <= 0 {
			break
		}
		if err := d.rollupMinute(ctx, gap, gap+60000); err != nil {
			break
		}
		filled++
	}
	return filled
}

// firstGap returns the earliest minute that has spans but no rollup row,
// within [from, to). 0 means "no gap".
func (d *DB) firstGap(ctx context.Context, from, to int64) int64 {
	// Both sides MUST use the same minute boundary, otherwise the first
	// partial minute of every window looks like a hole (real bug we hit).
	fromMin := floorMinute(from)
	var m sql.NullInt64
	q := `SELECT MIN(m) FROM (
		SELECT DISTINCT (start_ms/60000)*60000 AS m FROM spans
		 WHERE start_ms >= ? AND start_ms < ?
		EXCEPT
		SELECT bucket_ms FROM rollup_minute WHERE bucket_ms >= ?
	)`
	if err := d.r.QueryRowContext(ctx, q, fromMin, floorMinute(to), fromMin).Scan(&m); err != nil || !m.Valid {
		return 0
	}
	return m.Int64
}

// canRollup rejects filters that the rollup key cannot express.

// rollupSafeExpr 判断表达式是否可完全由 rollup 维度表达（AND + eq/in 于 rollupColumns）。
// 用来让带查询的分面/序列也能走预聚合，而不是退化成百万行 raw 扫描。
func rollupSafeExpr(e *store.Expr) bool {
	if e == nil {
		return true
	}
	switch e.Op {
	case store.OpAnd:
		for _, k := range e.Kids {
			if !rollupSafeExpr(k) {
				return false
			}
		}
		return true
	case store.OpOr:
		// 同字段的 eq 组合可降级为 IN，交给上层；这里保守地取所有 kid 都必须 safe
		for _, k := range e.Kids {
			if !rollupSafeExpr(k) {
				return false
			}
		}
		return true
	}
	l := e.Leaf
	if l == nil {
		return false
	}
	if _, ok := rollupColumns[l.Field]; !ok {
		return false
	}
	return l.Cmp == "eq" || l.Cmp == "in"
}

// rollupExprCond 把查询表达式翻译成 rollup 表上的 SQL 条件。
// 只支持 rollup 维度上的等值/IN/否定与 AND/同字段 OR；其余（duration/cost/文本等）返回 false，
// 调用方会退回 raw 路径。
func rollupExprCond(e *store.Expr, cols map[string]string) (string, []any, bool) {
	if e == nil {
		return "", nil, true
	}
	switch e.Op {
	case store.OpAnd:
		var parts []string
		var args []any
		for _, k := range e.Kids {
			c, a, ok := rollupExprCond(k, cols)
			if !ok {
				return "", nil, false
			}
			if c != "" {
				parts = append(parts, c)
				args = append(args, a...)
			}
		}
		if len(parts) == 0 {
			return "", nil, true
		}
		return "(" + strings.Join(parts, " AND ") + ")", args, true
	case store.OpOr:
		// 同一个字段的多个 eq 才能降级成 IN；跨字段 OR 在 rollup 上无法表达
		var field string
		var vals []string
		for _, k := range e.Kids {
			if k.Leaf == nil || k.Leaf.Cmp != "eq" {
				return "", nil, false
			}
			if field == "" {
				field = k.Leaf.Field
			} else if field != k.Leaf.Field {
				return "", nil, false
			}
			vals = append(vals, k.Leaf.Value)
		}
		col, ok := cols[field]
		if !ok || len(vals) == 0 {
			return "", nil, false
		}
		ph := make([]string, len(vals))
		args := make([]any, len(vals))
		for i, v := range vals {
			ph[i] = "?"
			args[i] = v
		}
		return col + " IN (" + strings.Join(ph, ",") + ")", args, true
	}
	l := e.Leaf
	if l == nil {
		return "", nil, false
	}
	col, ok := cols[l.Field]
	if !ok {
		return "", nil, false
	}
	switch l.Cmp {
	case "eq":
		return col + " = ?", []any{l.Value}, true
	case "in":
		return col + " = ?", []any{l.Value}, true
	default:
		return "", nil, false
	}
}

// rollupWhereFor 按目标表的列构造 where；返回 ok=false 表示该表无法表达当前过滤条件
// （例如 tool_1m 没有 status/service 列），调用方应跳过该维度而不是退化成全表扫。
func rollupWhereFor(f store.Filter, table string, cols map[string]string) (string, []any, bool) {
	// rollup 表没有 app 列：带 app 的过滤不能走预聚合，否则会静默算成全站。
	if f.App != "" {
		return "", nil, false
	}
	ok := func(field string) bool {
		if field == "tool" {
			return table == "tool_1m"
		}
		if table == "tool_1m" {
			return false
		}
		_, has := cols[field]
		return has
	}
	base, args := rollupWhere(store.Filter{
		Tenant: f.Tenant, Env: f.Env,
		Service: pick(f.Service, ok("service")), Agent: pick(f.Agent, ok("agent")),
		Kind: pick(f.Kind, ok("kind")), Model: pick(f.Model, ok("model")),
		Status: pick(f.Status, ok("status")), Tool: pick(f.Tool, ok("tool")),
		FromMs: f.FromMs, ToMs: f.ToMs,
	})
	// 无法表达的过滤 → 该维度计算会失真，直接跳过
	if (f.Service != "" && !ok("service")) || (f.Agent != "" && !ok("agent")) ||
		(f.Kind != "" && !ok("kind")) || (f.Model != "" && !ok("model")) ||
		(f.Status != "" && !ok("status")) || (f.Tool != "" && !ok("tool")) {
		return "", nil, false
	}
	if c, a, okc := rollupExprCond(f.Expr, cols); okc {
		if c != "" {
			return base + " AND " + c, append(args, a...), true
		}
		return base, args, true
	}
	return "", nil, false
}

func pick(v string, ok bool) string {
	if !ok {
		return ""
	}
	return v
}

// rollupWhereFull = 基础条件 + 表达式条件；不可翻译时 ok=false。
func rollupWhereFull(f store.Filter, cols map[string]string) (string, []any, bool) {
	if f.App != "" {
		return "", nil, false
	}
	base, args := rollupWhere(f)
	c, a, ok := rollupExprCond(f.Expr, cols)
	if !ok {
		return "", nil, false
	}
	if c == "" {
		return base, args, true
	}
	return base + " AND " + c, append(args, a...), true
}

// rollupExprSafe 判断 f 的表达式能否完全落到 rollup 维度上。
func rollupExprSafe(f store.Filter) bool {
	if f.Expr == nil {
		return true
	}
	_, _, ok := rollupExprCond(f.Expr, rollupColumns)
	return ok
}

func canRollup(f store.Filter) bool {
	if f.ForceRaw {
		return false
	}
	// rollup 表没有 app 列：带 app 的过滤必须回退 raw，否则成本/曲线会算成全站。
	if f.App != "" {
		return false
	}
	// rollup 表没有 team 列：带 team 的过滤必须回退 raw，否则会静默算成全租户
	if f.Team != "" {
		return false
	}
	// rollup 表也没有 eval_scores：评分过滤拍平到 ScoreMin/ScoreMax 后 Expr 为 nil，
	// 不在这里挡一下，曲线/分面会按全量算，而同一个 query 的表格是按评分过滤的。
	if f.ScoreMin != nil || f.ScoreMax != nil {
		return false
	}
	if f.Expr != nil && !rollupExprSafe(f) {
		return false
	}
	for field := range f.In {
		if _, ok := rollupColumns[field]; !ok {
			return false
		}
	}
	for field := range f.Exclude {
		if _, ok := rollupExcludeCols[field]; !ok {
			return false
		}
	}
	if f.UserID != "" || f.Session != "" || f.TraceID != "" || f.SpanID != "" ||
		f.Text != "" || len(f.ExcludeText) > 0 || f.Tool != "" || f.MinDurationMs > 0 ||
		f.MaxDurationMs > 0 || f.MinCost > 0 || f.MinTokens > 0 {
		return false
	}
	return f.ToMs-f.FromMs <= 31*86400_000
}

// pctFromHist estimates a percentile from cumulative histogram counters.
func pctFromHist(counts []int64, p float64) float64 {
	var total int64
	for _, c := range counts {
		total += c
	}
	if total == 0 {
		return 0
	}
	target := float64(total) * p
	var cum float64
	for i, c := range counts {
		if c == 0 {
			continue
		}
		next := cum + float64(c)
		if next >= target {
			lo := 0.0
			if i > 0 {
				lo = histEdges[i-1]
			}
			hi := 0.0
			if i < len(histEdges) {
				hi = histEdges[i]
			} else {
				hi = lo * 2
			}
			frac := (target - cum) / float64(c)
			if frac < 0 {
				frac = 0
			}
			if frac > 1 {
				frac = 1
			}
			return math.Round(lo + (hi-lo)*frac)
		}
		cum = next
	}
	return histEdges[len(histEdges)-1]
}

func clampRaw(f store.Filter, maxWindow int64) store.Filter {
	if f.ToMs-f.FromMs > maxWindow {
		f.FromMs = f.ToMs - maxWindow
	}
	return f
}

// ---------------------------------------------------------------------------
// Dispatchers: rollup first, raw fallback with a clamped window
// ---------------------------------------------------------------------------

func (d *DB) Series(ctx context.Context, f store.Filter, stepMs int64) ([]model.TimePoint, error) {
	d.ensureRollup(ctx, f.ToMs)
	if canRollup(f) && d.hasRollup(ctx, f.FromMs, f.ToMs) {
		if pts, err := d.seriesRollup(ctx, f, stepMs); err == nil {
			return pts, nil
		}
	}
	// 明细回退覆盖到 6 小时：再长就要扫几百万行，请求会超时。
	// 覆盖不足时由前端在图表副标题里如实标出「曲线实际区间」，不假装是整窗。
	return d.seriesRaw(ctx, clampRaw(f, 6*3600_000), stepMs)
}

// rollupFresh 表示 rollup 已经推进到窗口所在的这一分钟：否则最近一分钟的数据
// 还只在明细里，KPI/曲线会“少一截”（发完请求看不到自己的那条）。
func (d *DB) rollupFresh(ctx context.Context, to int64) bool {
	wm, err := d.watermark(ctx)
	if err != nil || wm <= 0 {
		return false
	}
	return wm >= floorMinute(to)
}

func (d *DB) Overview(ctx context.Context, f store.Filter) (*model.Overview, error) {
	d.ensureRollup(ctx, f.ToMs)
	// trace_1m 没有 agent/app/model 维度：按它们收窄时必须走明细，
	// 否则概览会返回全量（按智能体筛完仍是全站数字）。
	scoped := f.Agent != "" || f.App != "" || f.Model != ""
	if !scoped && canRollup(f) && d.hasRollup(ctx, f.FromMs, f.ToMs) {
		if o, err := d.overviewRollup(ctx, f); err == nil {
			o, _ = d.appendRollupTail(ctx, o, f)
			// 概览的 p95 是链路级，直方图插值会偏大；窗口不大时用精确值覆盖。
			if f.ToMs-f.FromMs <= 24*3600_000 {
				tw, targs := whereTraces(clampRaw(f, 24*3600_000))
				if p50, p95, p99, err := d.percentiles(ctx, tw, targs); err == nil && p95 > 0 {
					o.P50, o.P95, o.P99 = p50, p95, p99
				}
			}
			return o, nil
		}
	}
	return d.overviewRaw(ctx, clampRaw(f, 31*86400_000))
}

func (d *DB) Breakdown(ctx context.Context, f store.Filter, field string) ([]model.BreakdownRow, error) {
	d.ensureRollup(ctx, f.ToMs)
	var rows []model.BreakdownRow
	var err error
	if canRollup(f) && d.hasRollup(ctx, f.FromMs, f.ToMs) {
		if r, ok := d.breakdownRollup(ctx, f, field); ok {
			rows = r
		}
	}
	if rows == nil {
		rows, err = d.breakdownRaw(ctx, clampRaw(f, 6*3600_000), field)
		if err != nil {
			return nil, err
		}
	}
	if rows == nil {
		rows = []model.BreakdownRow{}
	}
	// 直方图阈值只能给近似值：16 个桶在 2.5s~5s 这一档里插值会算出 3086ms，
	// 而真实最大值才 2900ms。窗口不大时直接用窗口函数算精确值。
	if f.ToMs-f.FromMs <= 24*3600_000 {
		if exact, e := d.exactP95(ctx, clampRaw(f, 24*3600_000), field); e == nil {
			for i := range rows {
				if v, ok := exact[rows[i].Key]; ok {
					rows[i].P95 = v
				}
			}
		}
	}
	return rows, nil
}

// exactP95 用窗口函数算每个取值的 95 分位（最近秩），比直方图插值准确。
// 只按 key 分组，不排序：SQLite 上 30 万行约 0.3–0.6s，页面本来就有 5s 缓存。
func (d *DB) exactP95(ctx context.Context, f store.Filter, field string) (map[string]float64, error) {
	col, ok := store.BreakdownFields[field]
	if !ok || col == "" {
		return nil, fmt.Errorf("unsupported breakdown field %q", field)
	}
	w, args := whereSpans(f)
	if cond, cargs := kindCond(f, field); cond != "" {
		w += cond
		args = append(args, cargs...)
	}
	if dropIfNotApplicable(field) {
		w += " AND " + col + " <> ''"
	}
	q := fmt.Sprintf(`WITH x AS (
		SELECT COALESCE(NULLIF(%s,''),'(unknown)') k, duration_ms v,
		       ROW_NUMBER() OVER (PARTITION BY %s ORDER BY duration_ms) rn,
		       COUNT(*) OVER (PARTITION BY %s) n
		FROM spans WHERE %s
	) SELECT k, MAX(CASE WHEN rn <= (n*95+99)/100 THEN v END) FROM x GROUP BY k`, col, col, col, w)
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var k string
		var v *float64
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		if v != nil {
			out[k] = *v
		}
	}
	return out, rows.Err()
}

func (d *DB) Facets(ctx context.Context, f store.Filter) ([]store.Facet, error) {
	d.ensureRollup(ctx, f.ToMs)
	// 查询若只是 rollup 维度上的等值/IN，就把它从 Expr 上摘掉，改用简单字段走预聚合。
	if f.Expr != nil && rollupSafeExpr(f.Expr) {
		f.Expr = nil
	}
	if canRollup(f) && d.hasRollup(ctx, f.FromMs, f.ToMs) {
		if facets, ok := d.facetsRollup(ctx, f); ok {
			return facets, nil
		}
		log.Printf("facets: rollup failed, falling back (from=%d to=%d)", f.FromMs, f.ToMs)
	} else {
		log.Printf("facets: skip rollup canRollup=%v hasRollup=%v window=%dh", canRollup(f), d.hasRollup(ctx, f.FromMs, f.ToMs), (f.ToMs-f.FromMs)/3600000)
	}
	// rollup 没跟上时，退回到“rollup 已覆盖的那段”：分面只需要各取值的相对大小，
	// 用最近被覆盖的 1 小时远比扫百万行 raw 快（原来这里是 10–20s，页面直接超时）。
	if canRollup(f) {
		if wm, err := d.watermark(ctx); err == nil && wm > 0 {
			to := f.ToMs
			if wm < to {
				to = wm
			}
			from := to - 3600_000
			if from < f.FromMs {
				from = f.FromMs
			}
			if to-from >= 60_000 {
				rf := f
				rf.FromMs, rf.ToMs = from, to
				if facets, ok := d.facetsRollup(ctx, rf); ok && len(facets) > 0 {
					return facets, nil
				}
			}
		}
	}
	// 带查询时 raw 分面要扫百万行；压到最近 10 分钟样本，仍能回答“哪个取值占主导”。
	if f.Expr != nil {
		return d.facetsRaw(ctx, clampRaw(f, 10*60_000))
	}
	return d.facetsRaw(ctx, clampRaw(f, 30*60_000))
}

// ---------------------------------------------------------------------------
// Rollup-backed implementations
// ---------------------------------------------------------------------------

func rollupWhere(f store.Filter) (string, []any) {
	c := []string{"bucket_ms >= ?", "bucket_ms < ?"}
	a := []any{floorMinute(f.FromMs), floorMinute(f.ToMs)}
	if f.Tenant != "" {
		c = append(c, "tenant = ?")
		a = append(a, f.Tenant)
	}
	if f.Env != "" {
		c = append(c, "env = ?")
		a = append(a, f.Env)
	}
	if f.Namespace != "" {
		if f.Namespace == "-" {
			c = append(c, "COALESCE(namespace,'') = ?")
			a = append(a, "")
		} else {
			c = append(c, "namespace = ?")
			a = append(a, f.Namespace)
		}
	}
	if f.Service != "" {
		c = append(c, "service = ?")
		a = append(a, f.Service)
	}
	if f.Agent != "" {
		c = append(c, "agent = ?")
		a = append(a, f.Agent)
	}
	if f.Kind != "" {
		c = append(c, "kind = ?")
		a = append(a, f.Kind)
	}
	if f.Model != "" {
		c = append(c, "model = ?")
		a = append(a, f.Model)
	}
	if f.Status != "" {
		c = append(c, "status = ?")
		a = append(a, f.Status)
	}
	for field, vals := range f.In {
		col, ok := rollupColumns[field]
		if !ok || col == "" || len(vals) == 0 {
			continue
		}
		ph := make([]string, len(vals))
		for i, v := range vals {
			ph[i] = "?"
			a = append(a, v)
		}
		c = append(c, col+" IN ("+strings.Join(ph, ",")+")")
	}
	c, a = applyExclude(c, a, f, rollupExcludeCols)
	return strings.Join(c, " AND "), a
}

var rollupExcludeCols = map[string]string{
	"status": "status", "service": "service", "agent": "agent", "kind": "kind",
	"model": "model", "env": "env", "tenant": "tenant", "prompt": "prompt",
	"provider": "provider",
}

func (d *DB) seriesRollup(ctx context.Context, f store.Filter, stepMs int64) ([]model.TimePoint, error) {
	if stepMs < 60000 {
		stepMs = 60000
	}
	w, args, ok := rollupWhereFull(f, rollupColumns)
	if !ok {
		return nil, errRollupUnsupported
	}
	q := fmt.Sprintf(`SELECT (bucket_ms/?)*? b, SUM(cnt), SUM(errors), SUM(sum_in+sum_out), SUM(cost), %s
		FROM metrics_1m WHERE %s GROUP BY b ORDER BY b`,
		histSelect(""), w)
	// histSelect uses duration_ms, so build manual sums for the rollup columns.
	q = fmt.Sprintf(`SELECT (bucket_ms/?)*? b, SUM(cnt), SUM(errors), SUM(sum_in+sum_out), SUM(cost),
		SUM(sum_dur), %s FROM metrics_1m WHERE %s GROUP BY b ORDER BY b`, sumCols(""), w)
	a := []any{stepMs, stepMs}
	a = append(a, args...)
	rows, err := d.r.QueryContext(ctx, q, a...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.TimePoint
	for rows.Next() {
		var ts, cnt, errs, tok, sumDur int64
		var cost float64
		counts := make([]int64, 16)
		dest := []any{&ts, &cnt, &errs, &tok, &cost, &sumDur}
		for i := range counts {
			dest = append(dest, &counts[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		avg := 0.0
		if cnt > 0 {
			avg = float64(sumDur) / float64(cnt)
		}
		out = append(out, model.TimePoint{
			TsMs: ts, Count: cnt, Errors: errs, Tokens: tok, CostUSD: cost, AvgMs: avg,
			P50: pctFromHist(counts, 0.50), P95: pctFromHist(counts, 0.95), P99: pctFromHist(counts, 0.99),
		})
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TsMs < out[j].TsMs })
	return out, rows.Err()
}

// coalesceSumCols is sumCols with NULL-safe aggregates (empty windows).
func coalesceSumCols() string {
	parts := make([]string, 0, 16)
	for i := 0; i < 16; i++ {
		parts = append(parts, fmt.Sprintf("COALESCE(SUM(b%d),0)", i))
	}
	return strings.Join(parts, ",")
}

func sumCols(_ string) string {
	parts := make([]string, 0, 16)
	for i := 0; i < 16; i++ {
		parts = append(parts, fmt.Sprintf("SUM(b%d)", i))
	}
	return strings.Join(parts, ",")
}

func (d *DB) overviewRollup(ctx context.Context, f store.Filter) (*model.Overview, error) {
	o := &model.Overview{FromMs: f.FromMs, ToMs: f.ToMs}
	w, args := rollupWhere(f)

	// Span-level totals + latency histogram from agent spans (≈ trace latency).
	// Every aggregate is COALESCEd: an empty window returns NULL, which would
	// otherwise fail the scan (and silently break alert evaluation).
	q := fmt.Sprintf(`SELECT COALESCE(SUM(cnt),0), COALESCE(SUM(errors),0),
		COALESCE(SUM(sum_in),0), COALESCE(SUM(sum_out),0), COALESCE(SUM(cost),0), %s
		FROM metrics_1m WHERE %s`, coalesceSumCols(), w)
	var cnt, errs, inTok, outTok int64
	var cost float64
	counts := make([]int64, 16)
	dest := []any{&cnt, &errs, &inTok, &outTok, &cost}
	for i := range counts {
		dest = append(dest, &counts[i])
	}
	if err := d.r.QueryRowContext(ctx, q, args...).Scan(dest...); err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	o.Spans = cnt
	// Errors = failed TRACES (what the UI shows next to the error rate);
	// SpanErrors keeps the failed-span count for span-level views.
	o.SpanErrors = errs
	o.Tokens = inTok + outTok
	o.CostUSD = cost

	qAgent := fmt.Sprintf(`SELECT %s FROM metrics_1m WHERE %s AND kind='agent'`, coalesceSumCols(), w)
	counts = make([]int64, 16)
	dest = dest[:0]
	for i := range counts {
		dest = append(dest, &counts[i])
	}
	if err := d.r.QueryRowContext(ctx, qAgent, args...).Scan(dest...); err != nil && err != sql.ErrNoRows {
		return nil, err
	}
	o.P50 = pctFromHist(counts, 0.50)
	o.P95 = pctFromHist(counts, 0.95)
	o.P99 = pctFromHist(counts, 0.99)

	// Trace-level totals from trace_1m (never scans the traces table).
	tw, targs := traceRollupWhere(f)
	qTrace := fmt.Sprintf(`SELECT COALESCE(SUM(cnt),0), COALESCE(SUM(errors),0), COALESCE(SUM(sum_in),0),
		COALESCE(SUM(sum_out),0), COALESCE(SUM(cost),0), COALESCE(SUM(sum_dur),0), %s FROM trace_1m WHERE %s`, sumCols(""), tw)
	var trIn, trOut int64
	var trCost float64
	countsTrace := make([]int64, 16)
	var trDur int64
	destT := []any{&o.Traces, &o.Errors, &trIn, &trOut, &trCost, &trDur}
	for i := range countsTrace {
		destT = append(destT, &countsTrace[i])
	}
	_ = d.r.QueryRowContext(ctx, qTrace, targs...).Scan(destT...)
	if o.Traces > 0 {
		o.AvgMs = float64(trDur) / float64(o.Traces)
		o.ErrorRate = float64(o.Errors) / float64(o.Traces) * 100
		o.SuccessRate = 100 - o.ErrorRate
	} else if o.Spans > 0 {
		o.ErrorRate = float64(o.SpanErrors) / float64(o.Spans) * 100
		o.SuccessRate = 100 - o.ErrorRate
	}
	if o.Traces > 0 {
		o.AvgCost = o.CostUSD / float64(o.Traces)
	}

	// Sessions (indexed small table)：只要带了会话表表达不了的筛选（env/namespace/service/app/
	// model/agent/query…），必须用 traces 反查 session_id —— 之前这里只按时间过滤，切命名空间或
	// 按服务看概览时「会话数」仍是全站数字（/sessions 列表却已收窄，两个页面互相打架）。
	if needsTraceSessionScope(f) {
		sw, sargs := whereTraces(f)
		_ = d.r.QueryRowContext(ctx,
			"SELECT COUNT(DISTINCT session_id), COALESCE(AVG(turns),0) FROM sessions WHERE session_id IN "+
				"(SELECT session_id FROM traces WHERE "+sw+" AND session_id <> '')", sargs...).
			Scan(&o.Sessions, &o.AvgTurns)
	} else {
		w := "end_ms >= ? AND start_ms <= ?"
		args := []any{f.FromMs, f.ToMs}
		if f.Tenant != "" {
			w += " AND tenant = ?"
			args = append(args, f.Tenant)
		}
		_ = d.r.QueryRowContext(ctx,
			"SELECT COUNT(*), COALESCE(AVG(turns),0) FROM sessions WHERE "+w, args...).
			Scan(&o.Sessions, &o.AvgTurns)
	}

	// Tool success rate from tool_1m.
	tw2, targs2 := toolWhere(f)
	var toolCnt, toolErr int64
	_ = d.r.QueryRowContext(ctx,
		"SELECT COALESCE(SUM(cnt),0), COALESCE(SUM(errors),0) FROM tool_1m WHERE "+tw2, targs2...).
		Scan(&toolCnt, &toolErr)
	if toolCnt > 0 {
		o.ToolSuccessRate = float64(toolCnt-toolErr) / float64(toolCnt) * 100
	}
	return o, nil
}

// needsTraceSessionScope reports whether f narrows traces beyond time/tenant, so a
// session count has to go through traces (sessions table only has tenant/time/user/
// agent/type columns; env/namespace/service/app/model/query live on traces).
func needsTraceSessionScope(f store.Filter) bool {
	return f.Env != "" || f.Namespace != "" || f.Team != "" || f.Service != "" || f.Agent != "" ||
		f.App != "" || f.Kind != "" || f.Model != "" || f.Tool != "" || f.Status != "" ||
		f.UserID != "" || f.Session != "" || f.TraceID != "" || f.SpanID != "" ||
		len(f.TraceIDs) > 0 || f.Text != "" || len(f.ExcludeText) > 0 || len(f.Exclude) > 0 ||
		f.MinDurationMs > 0 || f.MaxDurationMs > 0 || f.MinCost > 0 || f.MinTokens > 0 ||
		f.ScoreName != "" || f.ScoreMin != nil || f.ScoreMax != nil || f.Expr != nil || len(f.In) > 0
}

// traceRollupWhere builds the filter for trace_1m (fewer dimensions).
func traceRollupWhere(f store.Filter) (string, []any) {
	c := []string{"bucket_ms >= ?", "bucket_ms < ?"}
	a := []any{floorMinute(f.FromMs), floorMinute(f.ToMs)}
	if f.Tenant != "" {
		c = append(c, "tenant = ?")
		a = append(a, f.Tenant)
	}
	if f.Env != "" {
		c = append(c, "env = ?")
		a = append(a, f.Env)
	}
	if f.Namespace != "" {
		if f.Namespace == "-" {
			c = append(c, "COALESCE(namespace,'') = ?")
			a = append(a, "")
		} else {
			c = append(c, "namespace = ?")
			a = append(a, f.Namespace)
		}
	}
	if f.Service != "" {
		c = append(c, "service = ?")
		a = append(a, f.Service)
	}
	if f.Status != "" {
		c = append(c, "status = ?")
		a = append(a, f.Status)
	}
	return strings.Join(c, " AND "), a
}

func toolWhere(f store.Filter) (string, []any) {
	c := []string{"bucket_ms >= ?", "bucket_ms < ?"}
	a := []any{floorMinute(f.FromMs), floorMinute(f.ToMs)}
	if f.Tenant != "" {
		c = append(c, "tenant = ?")
		a = append(a, f.Tenant)
	}
	if f.Env != "" {
		c = append(c, "env = ?")
		a = append(a, f.Env)
	}
	if f.Tool != "" {
		c = append(c, "tool = ?")
		a = append(a, f.Tool)
	}
	return strings.Join(c, " AND "), a
}

var errRollupUnsupported = errors.New("rollup: unsupported expression")

var rollupColumns = map[string]string{
	"model": "model", "service": "service", "kind": "kind", "status": "status",
	"tenant": "tenant", "env": "env", "provider": "provider", "prompt": "prompt", "agent": "agent",
	"namespace": "namespace",
}

func (d *DB) breakdownRollup(ctx context.Context, f store.Filter, field string) ([]model.BreakdownRow, bool) {
	if field == "tool" {
		w, args := toolWhere(f)
		// tool_1m has no token columns, but scanBreakdown expects the same
		// column order as the metrics_1m query (key,count,errors,dur,tokens,cost,
		// 16 histogram buckets) — the missing token column made every scan fail
		// and the catalog's 工具 tab came back empty.
		// tool_1m 没有 token 列：in/out 用 0 占位（工具本身不产 token）
		q := fmt.Sprintf(`SELECT COALESCE(NULLIF(tool,''),'(unknown)') k, SUM(cnt), SUM(errors),
			SUM(sum_dur), 0, 0, SUM(cost), %s FROM tool_1m WHERE %s GROUP BY k ORDER BY 2 DESC LIMIT 50`,
			sumCols(""), w)
		return d.scanBreakdown(ctx, q, args), true
	}
	col, ok := rollupColumns[field]
	if !ok || col == "" {
		return nil, false
	}
	w, args := rollupWhere(f)
	if cond, cargs := kindCond(f, field); cond != "" {
		w += cond
		args = append(args, cargs...)
	}
	if dropIfNotApplicable(field) {
		w += " AND " + col + " <> ''"
	}
	q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(unknown)') k, SUM(cnt), SUM(errors),
		SUM(sum_dur), SUM(sum_in), SUM(sum_out), SUM(cost), %s
		FROM metrics_1m WHERE %s GROUP BY k ORDER BY 2 DESC LIMIT 50`, col, sumCols(""), w)
	return d.scanBreakdown(ctx, q, args), true
}

func (d *DB) scanBreakdown(ctx context.Context, q string, args []any) []model.BreakdownRow {
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil
	}
	defer rows.Close()
	var out []model.BreakdownRow
	var total int64
	for rows.Next() {
		var r model.BreakdownRow
		var cnt, errs, sumDur, tokens, tokensIn, tokensOut int64
		var cost float64
		counts := make([]int64, 16)
		dest := []any{&r.Key, &cnt, &errs, &sumDur, &tokensIn, &tokensOut, &cost}
		for i := range counts {
			dest = append(dest, &counts[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return out
		}
		r.Count, r.Errors, r.CostUSD = cnt, errs, cost
		r.TokensIn, r.TokensOut = tokensIn, tokensOut
		r.Tokens = tokensIn + tokensOut
		_ = tokens
		if cnt > 0 {
			r.AvgMs = float64(sumDur) / float64(cnt)
		}
		r.P95 = pctFromHist(counts, 0.95)
		total += cnt
		out = append(out, r)
	}
	for i := range out {
		if total > 0 {
			out[i].Share = float64(out[i].Count) / float64(total) * 100
		}
	}
	return out
}

// Facet computes a single facet dimension.
func (d *DB) Facet(ctx context.Context, f store.Filter, field string) (store.Facet, error) {
	d.ensureRollup(ctx, f.ToMs)
	if canRollup(f) && d.hasRollup(ctx, f.FromMs, f.ToMs) {
		fs, ok := d.facetsRollup(ctx, f, field)
		if ok && len(fs) > 0 {
			return fs[0], nil
		}
	}
	fs, err := d.facetsRaw(ctx, clampRaw(f, 24*3600_000))
	if err != nil {
		return store.Facet{}, err
	}
	for _, x := range fs {
		if x.Field == field {
			return x, nil
		}
	}
	return store.Facet{Field: field}, nil
}

func (d *DB) facetsRollup(ctx context.Context, f store.Filter, only ...string) ([]store.Facet, bool) {
	fields := []struct{ name, col, table string }{
		{"status", "status", "metrics_1m"}, {"kind", "kind", "metrics_1m"},
		{"model", "model", "metrics_1m"}, {"service", "service", "metrics_1m"},
		{"env", "env", "metrics_1m"}, {"agent", "agent", "metrics_1m"}, {"provider", "provider", "metrics_1m"},
		{"tool", "tool", "tool_1m"},
	}
	var out []store.Facet
	for _, fld := range fields {
		if len(only) > 0 && fld.name != only[0] {
			continue
		}
		w, args, okw := rollupWhereFor(f, fld.table, rollupColumns)
		if !okw {
			continue // 该表无法表达当前过滤条件，跳过而不是失真计数
		}
		if cond, cargs := kindCond(f, fld.name); cond != "" {
			w += cond
			args = append(args, cargs...)
		}
		if dropIfNotApplicable(fld.name) {
			w += " AND " + fld.col + " <> ''"
		}
		q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(none)') v, SUM(cnt) c, SUM(errors) e
			FROM %s WHERE %s GROUP BY v ORDER BY c DESC LIMIT 12`, fld.col, fld.table, w)
		rows, err := d.r.QueryContext(ctx, q, args...)
		if err != nil {
			return nil, false
		}
		facet := store.Facet{Field: fld.name}
		for rows.Next() {
			var it store.FacetItem
			if err := rows.Scan(&it.Value, &it.Count, &it.Errors); err != nil {
				rows.Close()
				return nil, false
			}
			facet.Items = append(facet.Items, it)
		}
		rows.Close()
		if len(facet.Items) > 0 {
			out = append(out, facet)
		}
	}
	markOutliers(out)
	return out, true
}

// markOutliers promotes facet values whose error rate is far above the field's
// average (Datadog's "OUTLIERS" section).
func markOutliers(facets []store.Facet) {
	for fi := range facets {
		var total, errs int64
		for _, it := range facets[fi].Items {
			total += it.Count
			errs += it.Errors
		}
		if total == 0 {
			continue
		}
		base := float64(errs) / float64(total)
		for i := range facets[fi].Items {
			it := &facets[fi].Items[i]
			if it.Count < 20 {
				continue
			}
			it.Rate = float64(it.Errors) / float64(it.Count) * 100
			if it.Rate >= 5 && it.Rate >= base*100*2 {
				it.Outlier = true
			}
		}
	}
}

// ensureRollup makes dashboards correct even right after a bulk import: if the
// watermark is behind the requested window, catch up synchronously (bounded),
// then serve from pre-aggregated rows. A mutex prevents a thundering herd when
// many dashboards load at once.
func (d *DB) ensureRollup(ctx context.Context, toMs int64) {
	wm, err := d.watermark(ctx)
	if err != nil {
		return
	}
	nowMin := floorMinute(toMs)
	lag := nowMin - wm
	if lag <= 60000 || lag > 15*60000 {
		return // up to date, or too far behind to fix inside a request
	}
	if !d.rollupMu.TryLock() {
		return
	}
	defer d.rollupMu.Unlock()
	// Only refresh the last few minutes here; hole filling is the background
	// worker's job (doing it per request made every dashboard load ~1s).
	if wm, _ := d.watermark(ctx); floorMinute(toMs)-wm > 60000 {
		_ = d.rollupLocked(ctx, toMs, 2)
	}
}

// TraceDistribution returns the 16-bucket latency histogram for the window.
func (d *DB) TraceDistribution(ctx context.Context, f store.Filter) ([]store.HistBucket, error) {
	d.ensureRollup(ctx, f.ToMs)
	if canRollup(f) && d.hasRollup(ctx, f.FromMs, f.ToMs) {
		sums := make([]string, 16)
		errSums := make([]string, 16)
		for i := 0; i < 16; i++ {
			sums[i] = fmt.Sprintf("COALESCE(SUM(b%d),0)", i)
			errSums[i] = fmt.Sprintf("COALESCE(SUM(CASE WHEN status='error' THEN b%d ELSE 0 END),0)", i)
		}
		q := "SELECT " + strings.Join(sums, ",") + "," + strings.Join(errSums, ",") +
			" FROM trace_1m WHERE bucket_ms >= ? AND bucket_ms < ?"
		args := []any{floorMinute(f.FromMs), floorMinute(f.ToMs)}
		if f.Tenant != "" {
			q += " AND tenant = ?"
			args = append(args, f.Tenant)
		}
		if f.Service != "" {
			q += " AND service = ?"
			args = append(args, f.Service)
		}
		var vals []int64
		vals = make([]int64, 32)
		ptrs := make([]any, 32)
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		if err := d.r.QueryRowContext(ctx, q, args...).Scan(ptrs...); err != nil {
			return nil, err
		}
		out := make([]store.HistBucket, 16)
		for i := 0; i < 16; i++ {
			out[i] = store.HistBucket{
				FromMs: bucketFrom(i), ToMs: bucketTo(i),
				Count: vals[i], Errors: vals[16+i],
			}
		}
		return out, nil
	}
	// Raw fallback: one pass with a CASE expression.
	w, args := whereTraces(f)
	var caseSQL strings.Builder
	caseSQL.WriteString("SELECT ")
	for i := 0; i < 16; i++ {
		if i > 0 {
			caseSQL.WriteString(",")
		}
		caseSQL.WriteString(fmt.Sprintf(
			"SUM(CASE WHEN duration_ms >= %.0f AND duration_ms < %.0f THEN 1 ELSE 0 END),", bucketFrom(i), bucketTo(i)))
		caseSQL.WriteString(fmt.Sprintf(
			"SUM(CASE WHEN duration_ms >= %.0f AND duration_ms < %.0f AND status='error' THEN 1 ELSE 0 END)", bucketFrom(i), bucketTo(i)))
	}
	caseSQL.WriteString(" FROM traces WHERE " + w)
	vals := make([]int64, 32)
	ptrs := make([]any, 32)
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	if err := d.r.QueryRowContext(ctx, caseSQL.String(), args...).Scan(ptrs...); err != nil {
		return nil, err
	}
	out := make([]store.HistBucket, 16)
	for i := 0; i < 16; i++ {
		out[i] = store.HistBucket{FromMs: bucketFrom(i), ToMs: bucketTo(i), Count: vals[i*2], Errors: vals[i*2+1]}
	}
	return out, nil
}

func bucketFrom(i int) float64 {
	if i == 0 {
		return 0
	}
	return histEdges[i-1]
}

func bucketTo(i int) float64 {
	if i >= len(histEdges) {
		return 1e9
	}
	return histEdges[i]
}

// PromptUsage groups span traffic by prompt name (rollup) with a raw fallback.
func (d *DB) PromptUsage(ctx context.Context, f store.Filter) ([]store.PromptUsageRow, error) {
	// 版本号只在明细里：rollup 按 prompt 名聚合，用它会丢掉 v1/v2，
	// 页面上就变成“Prompt 版本有 1 个，但列表里没有任何版本”。
	f = clampRaw(f, 24*3600_000)
	q := `SELECT prompt_name, prompt_version, COUNT(*),
		SUM(CASE WHEN status='error' THEN 1 ELSE 0 END),
		AVG(duration_ms), SUM(cost_usd), SUM(input_tokens+output_tokens)
		FROM spans WHERE prompt_name <> '' AND start_ms >= ? AND start_ms < ?`
	args := []any{f.FromMs, f.ToMs}
	if f.Service != "" {
		q += " AND service = ?"
		args = append(args, f.Service)
	}
	q += " GROUP BY prompt_name, prompt_version ORDER BY 3 DESC LIMIT 200"
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.PromptUsageRow
	for rows.Next() {
		var r store.PromptUsageRow
		if err := rows.Scan(&r.Name, &r.Version, &r.Count, &r.Errors, &r.AvgMs, &r.CostUSD, &r.Tokens); err == nil {
			out = append(out, r)
		}
	}
	return out, rows.Err()
}

// VerifyRollup recomputes minutes whose raw and aggregated counts differ.
func (d *DB) VerifyRollup(ctx context.Context, hours int) int {
	if hours <= 0 || hours > 48 {
		hours = 6
	}
	from := floorMinute(time.Now().Add(-time.Duration(hours) * time.Hour).UnixMilli())
	q := `WITH raw AS (
			SELECT (start_ms/60000)*60000 AS m, COUNT(*) AS c FROM traces
			 WHERE start_ms >= ? GROUP BY m
		), roll AS (
			SELECT bucket_ms AS m, SUM(cnt) AS c FROM trace_1m
			 WHERE bucket_ms >= ? GROUP BY bucket_ms
		)
		SELECT raw.m FROM raw LEFT JOIN roll ON raw.m = roll.m
		 WHERE raw.c <> COALESCE(roll.c, 0) LIMIT 500`
	rows, err := d.r.QueryContext(ctx, q, from, from)
	if err != nil {
		return 0
	}
	var minutes []int64
	for rows.Next() {
		var m int64
		if err := rows.Scan(&m); err == nil {
			minutes = append(minutes, m)
		}
	}
	rows.Close()
	if len(minutes) == 0 {
		return 0
	}
	d.rollupMu.Lock()
	defer d.rollupMu.Unlock()
	fixed := 0
	for _, m := range minutes {
		if ctx.Err() != nil {
			break
		}
		if err := d.rollupMinute(ctx, m, m+60_000); err == nil {
			fixed++
		}
	}
	if fixed > 0 {
		log.Printf("rollup: repaired %d minutes (raw/rollup mismatch)", fixed)
	}
	return fixed
}

// RefreshRecent recomputes the last N minutes: spans arrive late and the
// current minute keeps filling up, so the tail must be re-aggregated.
func (d *DB) RefreshRecent(ctx context.Context, minutes int) {
	if minutes <= 0 {
		minutes = 10
	}
	d.rollupMu.Lock()
	defer d.rollupMu.Unlock()
	now := floorMinute(time.Now().UnixMilli())
	for m := now - int64(minutes)*60000; m <= now; m += 60000 {
		if ctx.Err() != nil {
			return
		}
		_ = d.rollupMinute(ctx, m, m+60000)
	}
}

// appendRollupTail 把「rollup 还没覆盖到的最后一分钟」用明细补上，
// 否则刚发完请求的人会在首页看到少一条（rollup 只处理完整分钟）。
func (d *DB) appendRollupTail(ctx context.Context, o *model.Overview, f store.Filter) (*model.Overview, error) {
	wm, err := d.watermark(ctx)
	if err != nil || wm <= 0 {
		return o, nil
	}
	// 尾巴从「rollup 实际写到的最晚分钟」之后开始：只用 wm 会与刚写入的
	// 桶重叠（overviewRollup 读的是当前表，可能已经包含 wm 之后的分钟）。
	var maxBucket sql.NullInt64
	_ = d.r.QueryRowContext(ctx, "SELECT MAX(bucket_ms) FROM trace_1m").Scan(&maxBucket)
	from := wm
	if maxBucket.Valid && maxBucket.Int64+60000 > from {
		from = maxBucket.Int64 + 60000
	}
	if from < f.FromMs {
		from = f.FromMs
	}
	if from >= f.ToMs {
		return o, nil
	}
	tail := f
	tail.FromMs = from
	w, args := whereTraces(tail)
	var cnt, errs, spans int64
	var tok int64
	var cost, tailDur float64
	if err := d.r.QueryRowContext(ctx,
		"SELECT COUNT(*), COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0), COALESCE(SUM(span_count),0), COALESCE(SUM(input_tokens+output_tokens),0), COALESCE(SUM(cost_usd),0), COALESCE(SUM(duration_ms),0) FROM traces WHERE "+w, args...).
		Scan(&cnt, &errs, &spans, &tok, &cost, &tailDur); err != nil {
		return o, nil
	}
	if cnt == 0 {
		return o, nil
	}
	o.Traces += cnt
	o.Errors += errs
	o.Spans += spans
	o.Tokens += tok
	o.CostUSD += cost
	if o.Traces > 0 {
		// tailDur 是明细尾部的总时长，必须一起算进平均（否则最近一分钟的慢请求被漏掉）。
		o.AvgMs = (o.AvgMs*float64(o.Traces-cnt) + tailDur) / float64(o.Traces)
		o.ErrorRate = float64(o.Errors) / float64(o.Traces) * 100
	}
	return o, nil
}

// kindForField 返回“这个维度只在某类 span 上有意义”的 kind。
//
// 没有它就会出现典型的口径错误：agent 根 span 也带 gen_ai.request.model，
// 于是 model 分面把同一次调用数了两遍（8 次调用显示成 16），
// tool/agent 同理。维度是属性时，统计口径应当是“承载该属性的 span”。
func kindForField(field string) string {
	switch field {
	// model / prompt / provider 只在「真正调用模型」的 span 上统计。
	// 之前 model 不过滤：agent 根 span 也带 gen_ai.request.model，同一次调用被数了两遍
	// （8 次调用显示成 16），且与 /analytics 的 8/7/5 口径打架。
	//
	// 但要排除的只是「非模型调用」：agent 根 / tool / retrieval / chain。
	// embedding 的 kind 在不同 SDK 里是 emb / embedding / other（Dify 演示数据就是 other），
	// 所以用白名单会把 embedding 的 token 丢掉（实测少 1780 token）。
	case "model", "prompt", "provider":
		return "llm,emb,embedding,rerank,other"
	case "tool":
		return "tool"
	case "agent":
		return "agent"
	}
	return ""
}

// dropIfNotApplicable 表示该维度为空时不该出现 (none) 这类噪声行：
// 没有 model 的 span 不是“未知模型的调用”，它根本没有模型。
func dropIfNotApplicable(field string) bool {
	switch field {
	case "model", "prompt", "provider", "tool", "agent":
		return true
	}
	return false
}

// kindCond 与 fieldCond 相同，但查询本身已经限定了 kind 时不再叠加：
// 例如 `kind:llm` 下按 agent 分组，若再加 kind='agent' 就变成互斥条件、结果恒空。
func kindCond(f store.Filter, field string) (string, []any) {
	if f.Kind != "" {
		return "", nil
	}
	return fieldCond(field, "")
}

// fieldCond 返回附加到 WHERE 上的 kind 条件（空维度返回空串）。
func fieldCond(field string, alias string) (string, []any) {
	k := kindForField(field)
	if k == "" {
		return "", nil
	}
	p := ""
	if alias != "" {
		p = alias + "."
	}
	if strings.Contains(k, ",") {
		parts := strings.Split(k, ",")
		ph := make([]string, len(parts))
		args := make([]any, len(parts))
		for i, x := range parts {
			ph[i] = "?"
			args[i] = x
		}
		return " AND " + p + "kind IN (" + strings.Join(ph, ",") + ")", args
	}
	return " AND " + p + "kind = ?", []any{k}
}

// TracesFacets counts *traces* per facet value, not spans.
//
// 链路列表里一行就是一条链路，分面数字必须是“点了这个过滤能看到多少行”。
// 用 span 口径会出现“服务 llm-bot 36”但列表只有 12 行的对不上号
// （3 个 span/链路），这正是用户报的“计算不准确”。
func (d *DB) TracesFacets(ctx context.Context, f store.Filter) ([]store.Facet, error) {
	return d.TracesFacetsFields(ctx, f, []string{"service", "namespace", "app", "agent", "env", "status", "model", "tool"})
}

// TracesFacetsFields 只统计调用方要的维度：链路侧栏按 fields 请求，
// 壳层选默认命名空间只需要 namespace，不能再扫/聚合另外 7 维。
func (d *DB) TracesFacetsFields(ctx context.Context, f store.Filter, fields []string) ([]store.Facet, error) {
	f.Normalize()
	if len(fields) == 0 {
		fields = []string{"service", "namespace", "app", "agent", "env", "status", "model", "tool"}
	}
	w, args := whereTraces(f)
	// 单维度给 SQL 聚合（壳层只要 namespace，可走索引，不必把整张结果集拉回 Go）。
	if len(fields) == 1 {
		field := fields[0]
		var fc store.Facet
		var err error
		switch field {
		case "service", "namespace", "app", "agent", "env", "status":
			fc, err = d.traceFacetScalar(ctx, field, w, args)
		case "model", "tool":
			col := "models"
			if field == "tool" {
				col = "tools"
			}
			fc, err = d.traceFacetSplit(ctx, field, col, w, args)
		default:
			return nil, nil
		}
		if err != nil {
			return nil, err
		}
		if len(fc.Items) == 0 {
			return nil, nil
		}
		out := []store.Facet{fc}
		markOutliers(out)
		return out, nil
	}
	return d.traceFacetsOnePass(ctx, fields, w, args)
}

// traceFacetsOnePass 一次顺序扫描算全部请求维度。
// 每个维度各跑一条 GROUP BY 会全表扫 8 遍（实测 30 万条 3.3s），
// 单遍流式聚合把这里压到几百毫秒；且没有旧的 LIMIT 200000 漏数。
func (d *DB) traceFacetsOnePass(ctx context.Context, fields []string, where string, args []any) ([]store.Facet, error) {
	want := make(map[string]bool, len(fields))
	for _, f := range fields {
		if f == "service" || f == "namespace" || f == "app" || f == "agent" || f == "env" || f == "status" || f == "model" || f == "tool" {
			want[f] = true
		}
	}
	type item struct{ count, errors int64 }
	acc := make(map[string]map[string]*item, len(fields))
	for f := range want {
		acc[f] = map[string]*item{}
	}
	add := func(field, value string, isErr bool) {
		if value == "" || !want[field] {
			return
		}
		m := acc[field]
		it := m[value]
		if it == nil {
			it = &item{}
			m[value] = it
		}
		it.count++
		if isErr {
			it.errors++
		}
	}
	rows, err := d.r.QueryContext(ctx, `SELECT service, COALESCE(NULLIF(namespace,''),'-'),
		COALESCE(NULLIF(app,''), service), agent, env, status, models, tools
		FROM traces WHERE `+where, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var svc, ns, app, agent, env, status, models, tools string
		if err := rows.Scan(&svc, &ns, &app, &agent, &env, &status, &models, &tools); err != nil {
			return nil, err
		}
		isErr := status == "error"
		add("service", svc, isErr)
		add("namespace", ns, isErr)
		add("app", app, isErr)
		add("agent", agent, isErr)
		add("env", env, isErr)
		add("status", status, isErr)
		if want["model"] {
			for _, m := range splitNonEmpty(models) {
				add("model", m, isErr)
			}
		}
		if want["tool"] {
			for _, t := range splitNonEmpty(tools) {
				add("tool", t, isErr)
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]store.Facet, 0, len(fields))
	seen := map[string]bool{}
	for _, field := range fields {
		if seen[field] || !want[field] {
			continue
		}
		seen[field] = true
		fc := store.Facet{Field: field}
		for v, it := range acc[field] {
			fc.Items = append(fc.Items, store.FacetItem{Value: v, Count: it.count, Errors: it.errors})
		}
		sort.Slice(fc.Items, func(i, j int) bool {
			if fc.Items[i].Count != fc.Items[j].Count {
				return fc.Items[i].Count > fc.Items[j].Count
			}
			return fc.Items[i].Value < fc.Items[j].Value
		})
		if len(fc.Items) > 12 {
			fc.Items = fc.Items[:12]
		}
		if len(fc.Items) > 0 {
			out = append(out, fc)
		}
	}
	markOutliers(out)
	return out, nil
}

func (d *DB) scanFacetRows(ctx context.Context, field, q string, args []any) (store.Facet, error) {
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return store.Facet{}, err
	}
	defer rows.Close()
	fc := store.Facet{Field: field}
	for rows.Next() {
		var it store.FacetItem
		if err := rows.Scan(&it.Value, &it.Count, &it.Errors); err != nil {
			return store.Facet{}, err
		}
		fc.Items = append(fc.Items, it)
	}
	return fc, rows.Err()
}

func (d *DB) traceFacetScalar(ctx context.Context, field, where string, args []any) (store.Facet, error) {
	expr := map[string]string{
		"service":   "service",
		"namespace": "COALESCE(NULLIF(namespace,''),'-')",
		"app":       "COALESCE(NULLIF(app,''), service)",
		"agent":     "agent",
		"env":       "env",
		"status":    "status",
	}[field]
	q := fmt.Sprintf(`SELECT %s AS v, COUNT(*),
		COALESCE(SUM(CASE WHEN status='error' THEN 1 ELSE 0 END),0)
		FROM traces WHERE %s GROUP BY v HAVING v <> '' ORDER BY 2 DESC LIMIT 12`, expr, where)
	return d.scanFacetRows(ctx, field, q, args)
}

// traceFacetSplit 用递归 CTE 把 models/tools 的逗号串展开成行：与旧实现
// splitNonEmpty 的计数口径一致（同一链路对同一取值只计一次），但不再把
// 原始行拉进 Go、也不再受 200000 行静态上限影响。
func (d *DB) traceFacetSplit(ctx context.Context, field, col, where string, args []any) (store.Facet, error) {
	q := fmt.Sprintf(`WITH RECURSIVE split(val, rest, is_err) AS (
		SELECT '', %s || ',', CASE WHEN status='error' THEN 1 ELSE 0 END
		FROM traces WHERE %s
		UNION ALL
		SELECT substr(rest, 1, instr(rest, ',') - 1), substr(rest, instr(rest, ',') + 1), is_err
		FROM split WHERE rest <> ''
	) SELECT val, COUNT(*), COALESCE(SUM(is_err),0)
	FROM split WHERE val <> '' GROUP BY val ORDER BY 2 DESC LIMIT 12`, col, where)
	return d.scanFacetRows(ctx, field, q, args)
}

// exactAvgTraces 按 traces 明细算平均耗时（单次顺序聚合，不排序）。
// 只支持 traces 表上真实存在的列；不在表里的维度直接返回空，由调用方保留 0。
func (d *DB) exactAvgTraces(ctx context.Context, f store.Filter, field string) (map[string]float64, error) {
	col, ok := map[string]string{
		"service": "service", "env": "env", "status": "status",
		"tenant": "tenant", "app": "app", "agent": "agent", "namespace": "namespace",
	}[field]
	if !ok {
		return nil, fmt.Errorf("unsupported trace breakdown field %q", field)
	}
	w, args := whereTraces(clampRaw(f, 31*86400_000))
	q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(unknown)') k,
		AVG(duration_ms) FROM traces WHERE %s GROUP BY k`, col, w)
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var k string
		var avg float64
		if err := rows.Scan(&k, &avg); err != nil {
			return nil, err
		}
		out[k] = avg
	}
	return out, rows.Err()
}

// exactP95Traces 按 traces 明细算 95 分位（最近秩），用于 trace 口径的 breakdown。
// trace_1m 只有直方图桶，插值会落在桶内任意位置（可能超过真实最大值）。
func (d *DB) exactP95Traces(ctx context.Context, f store.Filter, field string) (map[string]float64, error) {
	col, ok := map[string]string{"service": "service", "env": "env", "status": "status",
		"tenant": "tenant", "app": "app", "namespace": "namespace"}[field]
	if !ok {
		return nil, fmt.Errorf("unsupported trace breakdown field %q", field)
	}
	w, args := whereTraces(f)
	q := fmt.Sprintf(`WITH x AS (
		SELECT COALESCE(NULLIF(%s,''),'(unknown)') k, duration_ms v,
		       ROW_NUMBER() OVER (PARTITION BY %s ORDER BY duration_ms) rn,
		       COUNT(*) OVER (PARTITION BY %s) n
		FROM traces WHERE %s
	) SELECT k, MAX(CASE WHEN rn <= (n*95+99)/100 THEN v END) FROM x GROUP BY k`, col, col, col, w)
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]float64{}
	for rows.Next() {
		var k string
		var v *float64
		if err := rows.Scan(&k, &v); err != nil {
			return nil, err
		}
		if v != nil {
			out[k] = *v
		}
	}
	return out, rows.Err()
}

// SeriesTraces 是「按链路」的时间序列（服务页 RED 图用）。
// Series 走 span 口径：一个 3-span 的链路会算 3 次请求，
// 而页面上 KPI 写的是 12 条链路，图里却显示 36 —— 用户会当成算错。
// 这里用 traces 表 + 窗口函数算精确分位，和列表/KPI 同一口径。
func (d *DB) SeriesTraces(ctx context.Context, f store.Filter, stepMs int64) ([]model.TimePoint, error) {
	if stepMs < 60000 {
		stepMs = 60000
	}
	w, args := whereTraces(clampRaw(f, 6*3600_000))
	q := `WITH x AS (
		SELECT (start_ms/?)*? b, duration_ms v, error_count ec,
		       input_tokens+output_tokens tk, cost_usd c,
		       ROW_NUMBER() OVER (PARTITION BY (start_ms/?)*? ORDER BY duration_ms) rn,
		       COUNT(*) OVER (PARTITION BY (start_ms/?)*? ) n
		FROM traces WHERE ` + w + `
	) SELECT b, COUNT(*), SUM(CASE WHEN ec>0 THEN 1 ELSE 0 END), SUM(tk), SUM(c),
		MAX(CASE WHEN rn <= (n*50+99)/100 THEN v END),
		MAX(CASE WHEN rn <= (n*95+99)/100 THEN v END),
		MAX(CASE WHEN rn <= (n*99+99)/100 THEN v END)
		FROM x GROUP BY b ORDER BY b`
	a := []any{stepMs, stepMs, stepMs, stepMs, stepMs, stepMs}
	a = append(a, args...)
	rows, err := d.r.QueryContext(ctx, q, a...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.TimePoint
	for rows.Next() {
		var p model.TimePoint
		var p50, p95, p99 *float64
		if err := rows.Scan(&p.TsMs, &p.Count, &p.Errors, &p.Tokens, &p.CostUSD, &p50, &p95, &p99); err != nil {
			return nil, err
		}
		if p50 != nil {
			p.P50 = *p50
		}
		if p95 != nil {
			p.P95 = *p95
		}
		if p99 != nil {
			p.P99 = *p99
		}
		out = append(out, p)
	}
	return out, rows.Err()
}
