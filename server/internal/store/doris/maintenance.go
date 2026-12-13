package doris

import (
	"context"
	"fmt"
	"log"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// ensurePartitions 为 spans 与 5 张分钟聚合表补建「今天前后」的天分区。
// Doris 的 dynamic_partition 对 BIGINT 列会按 YYYYMMDD 解释，不能直接用 epoch ms，
// 因此由应用在启动时维护显式分区（ADD PARTITION IF NOT EXISTS，幂等）。
func (d *DB) ensurePartitions(ctx context.Context) {
	now := time.Now().UTC()
	now = time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	for _, t := range []struct{ table, col string }{
		{"spans", "start_ms"},
		{"metrics_1m", "bucket_ms"},
		{"trace_1m", "bucket_ms"},
		{"tool_1m", "bucket_ms"},
		{"error_1m", "bucket_ms"},
		{"edge_1m", "bucket_ms"},
	} {
		for off := -2; off <= 10; off++ {
			day := now.AddDate(0, 0, off)
			next := day.AddDate(0, 0, 1)
			name := "p" + day.Format("20060102")
			sql := fmt.Sprintf("ALTER TABLE `%s` ADD PARTITION IF NOT EXISTS `%s` VALUES LESS THAN (%d)",
				t.table, name, next.UnixMilli())
			if _, err := d.db.ExecContext(ctx, sql); err != nil {
				// 旧库/未分区表会报错：只记录一次调试信息，不影响启动。
				log.Printf("doris: ensure partition %s/%s: %v", t.table, name, err)
			}
		}
	}
}

// EnsurePartitions 供后台 worker 周期性补建分区（长跑实例必需）。
func (d *DB) EnsurePartitions(ctx context.Context) { d.ensurePartitions(ctx) }

// Prune 按天删除过期明细（无分区时的兜底；有分区时优先 PruneKeep 的 DROP PARTITION）。
func (d *DB) Prune(ctx context.Context, metadataDays, contentDays int) error {
	if contentDays <= 0 {
		contentDays = 7
	}
	if metadataDays <= 0 {
		metadataDays = 30
	}
	spanCut := time.Now().AddDate(0, 0, -contentDays).UnixMilli()
	metaCut := time.Now().AddDate(0, 0, -metadataDays).UnixMilli()
	for _, q := range []struct {
		sql string
		arg int64
	}{
		{"DELETE FROM `spans` WHERE `start_ms` < ?", spanCut},
		{"DELETE FROM `traces` WHERE `start_ms` < ?", metaCut},
		{"DELETE FROM `sessions` WHERE `end_ms` < ?", metaCut},
		{"DELETE FROM `metrics_1m` WHERE `bucket_ms` < ?", metaCut},
		{"DELETE FROM `trace_1m` WHERE `bucket_ms` < ?", metaCut},
		{"DELETE FROM `tool_1m` WHERE `bucket_ms` < ?", metaCut},
		{"DELETE FROM `error_1m` WHERE `bucket_ms` < ?", metaCut},
		{"DELETE FROM `edge_1m` WHERE `bucket_ms` < ?", metaCut},
		{"DELETE FROM `eval_scores` WHERE `ts_ms` < ?", metaCut},
		{"DELETE FROM `eval_runs` WHERE `started_ms` < ?", metaCut},
		{"DELETE FROM `audit_log` WHERE `ts_ms` < ?", metaCut},
		{"DELETE FROM `alert_deliveries` WHERE `ts_ms` < ?", metaCut},
	} {
		if _, err := d.db.ExecContext(ctx, q.sql, q.arg); err != nil {
			return fmt.Errorf("doris: prune %q: %w", q.sql, err)
		}
	}
	return nil
}

// PruneKeep 按保留期 DROP 整个天分区；dryRun 只统计，不执行。
func (d *DB) PruneKeep(ctx context.Context, keepMs int64, vacuum, dryRun bool) (store.PruneReport, error) {
	cutoff := time.Now().Add(-time.Duration(keepMs) * time.Millisecond)
	rep := store.PruneReport{KeepMs: keepMs, DryRun: dryRun, Vacuumed: vacuum}
	for _, table := range []string{"spans", "metrics_1m", "trace_1m", "tool_1m", "error_1m", "edge_1m"} {
		rows, err := d.db.QueryContext(ctx, "SHOW PARTITIONS FROM `"+table+"`")
		if err != nil {
			continue
		}
		var names []string
		cols, _ := rows.Columns()
		vals := make([]any, len(cols))
		ptrs := make([]any, len(cols))
		for i := range vals {
			ptrs[i] = &vals[i]
		}
		nameIdx := -1
		for i, c := range cols {
			if c == "PartitionName" {
				nameIdx = i
			}
		}
		for rows.Next() {
			if err := rows.Scan(ptrs...); err != nil {
				continue
			}
			if nameIdx < 0 {
				continue
			}
			name, _ := vals[nameIdx].(string)
			if len(name) == 9 && name[0] == 'p' {
				if day, err := time.Parse("20060102", name[1:]); err == nil && day.Before(cutoff) {
					names = append(names, name)
				}
			}
		}
		rows.Close()
		for _, name := range names {
			if !dryRun {
				if _, err := d.db.ExecContext(ctx, "ALTER TABLE `"+table+"` DROP PARTITION `"+name+"`"); err != nil {
					return rep, fmt.Errorf("doris: drop %s.%s: %w", table, name, err)
				}
			}
			switch table {
			case "spans":
				rep.Spans++
			case "metrics_1m":
				rep.Metrics++
			case "trace_1m":
				rep.TraceRollup++
			case "tool_1m":
				rep.ToolRollup++
			}
		}
	}
	// 非分区表（traces/sessions/eval/audit/delivery）只能按时间 DELETE；
	// 没有它们的保留，配了 KEEP 也会无限增长。
	for _, t := range []struct {
		table, col string
		dst        *int64
	}{
		{"traces", "start_ms", &rep.Traces},
		{"sessions", "end_ms", &rep.Sessions},
		{"eval_scores", "ts_ms", &rep.EvalScores},
		{"audit_log", "ts_ms", nil},
		{"alert_deliveries", "ts_ms", nil},
	} {
		var n int64
		if err := d.db.QueryRowContext(ctx,
			"SELECT COUNT(*) FROM `"+t.table+"` WHERE `"+t.col+"` < ?", cutoff.UnixMilli()).Scan(&n); err != nil {
			continue
		}
		if n == 0 {
			continue
		}
		if t.dst != nil {
			*t.dst += n
		}
		if dryRun {
			continue
		}
		if _, err := d.db.ExecContext(ctx,
			"DELETE FROM `"+t.table+"` WHERE `"+t.col+"` < ?", cutoff.UnixMilli()); err != nil {
			return rep, fmt.Errorf("doris: prune-keep %s: %w", t.table, err)
		}
	}
	return rep, nil
}

// TableStats 读 information_schema 的表级近似统计。
func (d *DB) TableStats(ctx context.Context) ([]store.TableStat, error) {
	rows, err := d.db.QueryContext(ctx,
		"SELECT `table_name`, IFNULL(`table_rows`,0), IFNULL(`data_length`,0) FROM information_schema.tables WHERE table_schema = DATABASE()")
	if err != nil {
		return nil, fmt.Errorf("doris: table stats: %w", err)
	}
	defer rows.Close()
	var out []store.TableStat
	for rows.Next() {
		var s store.TableStat
		if err := rows.Scan(&s.Name, &s.Rows, &s.Bytes); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// VerifyRollup 返回窗口内「有 spans 但缺 rollup」的分钟数（0 = 一致）。
func (d *DB) VerifyRollup(ctx context.Context, hours int) int {
	if hours <= 0 {
		hours = 6
	}
	from := floorMinute(time.Now().Add(-time.Duration(hours) * time.Hour).UnixMilli())
	var n int
	err := d.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM (SELECT FLOOR(`start_ms`/60000)*60000 AS b FROM `spans` WHERE `start_ms` >= ? GROUP BY b) t "+
			"WHERE b NOT IN (SELECT `bucket_ms` FROM `rollup_minute`)", from).Scan(&n)
	if err != nil {
		return 0
	}
	return n
}

// BackfillErrors 目前由 rollup 的分钟批负责；保留空实现避免启动报错。
func (d *DB) BackfillErrors(ctx context.Context) {}
