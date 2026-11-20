package sqlite

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// Prune enforces the retention policy without long write transactions.
//
//  1. content columns (previews/events/attrs) are cleared after contentDays
//  2. whole spans/traces/sessions are deleted after metadataDays
//  3. rollups are dropped one day after the metadata horizon
//
// Deletes are batched (5k rows) so WAL does not balloon.
func (d *DB) Prune(ctx context.Context, metadataDays, contentDays int) error {
	now := time.Now().UnixMilli()
	if contentDays > 0 {
		contentCutoff := now - int64(contentDays)*86400_000
		for {
			res, err := d.w.ExecContext(ctx, `UPDATE spans
				SET input_preview='', output_preview='', events='[]', attrs='{}'
				WHERE id IN (SELECT id FROM spans WHERE start_ms < ? AND
					(input_preview<>'' OR output_preview<>'' OR events<>'[]' OR attrs<>'{}')
					LIMIT 5000)`, contentCutoff)
			if err != nil {
				return fmt.Errorf("prune content: %w", err)
			}
			if n, _ := res.RowsAffected(); n == 0 {
				break
			}
		}
	}
	if metadataDays > 0 {
		cutoff := now - int64(metadataDays)*86400_000
		for _, q := range []string{
			"DELETE FROM spans WHERE id IN (SELECT id FROM spans WHERE start_ms < ? LIMIT 5000)",
			"DELETE FROM traces WHERE trace_id IN (SELECT trace_id FROM traces WHERE start_ms < ? LIMIT 5000)",
			"DELETE FROM sessions WHERE session_id IN (SELECT session_id FROM sessions WHERE start_ms < ? LIMIT 5000)",
		} {
			for {
				res, err := d.w.ExecContext(ctx, q, cutoff)
				if err != nil {
					return fmt.Errorf("prune metadata: %w", err)
				}
				if n, _ := res.RowsAffected(); n == 0 {
					break
				}
				select {
				case <-ctx.Done():
					return ctx.Err()
				default:
				}
			}
		}
		// Rollups live one day longer than raw metadata (cheap, small).
		if _, err := d.w.ExecContext(ctx, "DELETE FROM metrics_1m WHERE bucket_ms < ?", cutoff-int64(86400_000)); err != nil {
			return err
		}
		if _, err := d.w.ExecContext(ctx, "DELETE FROM tool_1m WHERE bucket_ms < ?", cutoff-int64(86400_000)); err != nil {
			return err
		}
	}
	// Keep the file from growing forever after mass deletes.
	if _, err := d.w.ExecContext(ctx, "PRAGMA incremental_vacuum(2000)"); err != nil {
		_ = err // best effort
	}
	return nil
}

var _ store.Store = (*DB)(nil)

// PruneKeep is the on-demand, hour-granular prune behind `obs prune`.
// It mirrors Prune() (batched deletes, no long write transaction) but:
//   - takes an explicit window (3h/6h/24h), not days
//   - also trims the pre-aggregation tables to the same window
//   - resets rollup bookkeeping so the worker does not re-scan deleted minutes
//   - can VACUUM to give the disk space back
//
// Control-plane data (alerts, problems, SLOs, dashboards, prompts, eval scores)
// is deliberately untouched: those are conclusions, not raw telemetry.
func (d *DB) PruneKeep(ctx context.Context, keepMs int64, vacuum, dryRun bool) (store.PruneReport, error) {
	start := time.Now()
	if keepMs <= 0 {
		keepMs = 3 * 3600_000
	}
	cutoff := time.Now().UnixMilli() - keepMs
	rep := store.PruneReport{KeepMs: keepMs, DryRun: dryRun}
	rep.BytesBefore = fileSize(d.path)

	count := func(q string) int64 {
		var n int64
		_ = d.r.QueryRowContext(ctx, q, cutoff).Scan(&n)
		return n
	}
	if dryRun {
		rep.Spans = count("SELECT COUNT(*) FROM spans WHERE start_ms < ?")
		rep.Traces = count("SELECT COUNT(*) FROM traces WHERE start_ms < ?")
		rep.Sessions = count("SELECT COUNT(*) FROM sessions WHERE start_ms < ?")
		rep.Metrics = count("SELECT COUNT(*) FROM metrics_1m WHERE bucket_ms < ?")
		rep.TraceRollup = count("SELECT COUNT(*) FROM trace_1m WHERE bucket_ms < ?")
		rep.ToolRollup = count("SELECT COUNT(*) FROM tool_1m WHERE bucket_ms < ?")
		rep.EvalScores = count("SELECT COUNT(*) FROM eval_scores WHERE ts_ms < ?")
		rep.BytesAfter = rep.BytesBefore
		rep.DurationMs = time.Since(start).Milliseconds()
		return rep, nil
	}

	del := func(q string) (int64, error) {
		var total int64
		for {
			res, err := d.w.ExecContext(ctx, q, cutoff)
			if err != nil {
				return total, err
			}
			n, _ := res.RowsAffected()
			total += n
			if n == 0 {
				return total, nil
			}
			select {
			case <-ctx.Done():
				return total, ctx.Err()
			default:
			}
		}
	}
	var err error
	if rep.Spans, err = del("DELETE FROM spans WHERE id IN (SELECT id FROM spans WHERE start_ms < ? LIMIT 5000)"); err != nil {
		return rep, fmt.Errorf("prune spans: %w", err)
	}
	if rep.Traces, err = del("DELETE FROM traces WHERE trace_id IN (SELECT trace_id FROM traces WHERE start_ms < ? LIMIT 5000)"); err != nil {
		return rep, fmt.Errorf("prune traces: %w", err)
	}
	if rep.Sessions, err = del("DELETE FROM sessions WHERE session_id IN (SELECT session_id FROM sessions WHERE start_ms < ? LIMIT 5000)"); err != nil {
		return rep, fmt.Errorf("prune sessions: %w", err)
	}
	if rep.Metrics, err = del("DELETE FROM metrics_1m WHERE bucket_ms IN (SELECT bucket_ms FROM metrics_1m WHERE bucket_ms < ? LIMIT 20000)"); err != nil {
		return rep, fmt.Errorf("prune metrics_1m: %w", err)
	}
	if rep.TraceRollup, err = del("DELETE FROM trace_1m WHERE bucket_ms IN (SELECT bucket_ms FROM trace_1m WHERE bucket_ms < ? LIMIT 20000)"); err != nil {
		return rep, fmt.Errorf("prune trace_1m: %w", err)
	}
	if rep.ToolRollup, err = del("DELETE FROM tool_1m WHERE bucket_ms IN (SELECT bucket_ms FROM tool_1m WHERE bucket_ms < ? LIMIT 20000)"); err != nil {
		return rep, fmt.Errorf("prune tool_1m: %w", err)
	}
	// 链路被裁掉后，评分记录还留着就会变成“孤儿分数”：
	// 评估页显示 240 条、当前数据其实只有 120 条，越积越离谱。
	if rep.EvalScores, err = del("DELETE FROM eval_scores WHERE id IN (SELECT id FROM eval_scores WHERE ts_ms < ? LIMIT 5000)"); err != nil {
		return rep, fmt.Errorf("prune eval_scores: %w", err)
	}
	// 孤儿评分：链路已经被裁掉（或历史遗留），但分数还在，评估页会凭空多出一倍。
	if n, err := d.w.ExecContext(ctx, `DELETE FROM eval_scores WHERE id IN (
		SELECT s.id FROM eval_scores s
		WHERE s.trace_id <> '' AND NOT EXISTS (SELECT 1 FROM traces t WHERE t.trace_id = s.trace_id)
		LIMIT 5000)`); err == nil {
		if k, _ := n.RowsAffected(); k > 0 {
			rep.EvalScores += k
		}
	}

	// rollup_min_seen 指向最早保留的分钟：否则 worker 会从已被删除的时间点开始补算
	var minSeen sql.NullInt64
	if err := d.r.QueryRowContext(ctx, "SELECT MIN(start_ms) FROM spans").Scan(&minSeen); err == nil {
		if minSeen.Valid {
			_ = d.setMetaInt(ctx, "rollup_min_seen", floorMinute(minSeen.Int64))
		} else {
			_, _ = d.w.ExecContext(ctx, "DELETE FROM meta WHERE k IN ('rollup_min_seen')")
		}
	}
	_, _ = d.w.ExecContext(ctx, "PRAGMA wal_checkpoint(TRUNCATE)")

	if vacuum {
		if _, err := d.w.ExecContext(ctx, "VACUUM"); err == nil {
			rep.Vacuumed = true
		}
	}
	rep.BytesAfter = fileSize(d.path)
	rep.DurationMs = time.Since(start).Milliseconds()
	return rep, nil
}

func fileSize(path string) int64 {
	if path == "" {
		return 0
	}
	var total int64
	for _, p := range []string{path, path + "-wal"} {
		if fi, err := os.Stat(p); err == nil {
			total += fi.Size()
		}
	}
	return total
}
