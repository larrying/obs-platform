package sqlite

import (
	"context"
	"fmt"
	"time"

	"github.com/agentobs/obs-platform/server/internal/store"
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
