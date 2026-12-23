package doris

import (
	"context"
	"database/sql"
	"fmt"
	"log"
	"strconv"
	"strings"
	"time"
)

// histEdges 与 SQLite 后端保持一致（ms）：b0=<25 … b14=<409600，b15=>=409600。
var histEdges = []float64{25, 50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600, 51200, 102400, 204800, 409600}

func histColumns(expr string) string {
	var b strings.Builder
	fmt.Fprintf(&b, "SUM(CASE WHEN %s < %g THEN 1 ELSE 0 END) AS b0", expr, histEdges[0])
	for i := 1; i < len(histEdges); i++ {
		fmt.Fprintf(&b, ", SUM(CASE WHEN %s >= %g AND %s < %g THEN 1 ELSE 0 END) AS b%d",
			expr, histEdges[i-1], expr, histEdges[i], i)
	}
	fmt.Fprintf(&b, ", SUM(CASE WHEN %s >= %g THEN 1 ELSE 0 END) AS b15", expr, histEdges[len(histEdges)-1])
	return b.String()
}

const histCols = "b0,b1,b2,b3,b4,b5,b6,b7,b8,b9,b10,b11,b12,b13,b14,b15"

func floorMinute(ms int64) int64 { return ms / 60000 * 60000 }

// Rollup 把 fromMs..toMs 的整分钟补算到 5 张聚合表（单飞、幂等）。
func (d *DB) Rollup(ctx context.Context, _, toMs int64) error {
	d.rollupMu.Lock()
	defer d.rollupMu.Unlock()

	now := floorMinute(time.Now().UnixMilli())
	if toMs == 0 || toMs > now {
		toMs = now
	}
	wm, err := d.watermark(ctx)
	if err != nil {
		return err
	}
	start := wm
	if start > 0 {
		start += 60000 // 水位是「已完成的最后一分钟」，从下一分钟开始
	} else {
		start = toMs - 60*60*1000 // 空库先回填最近 1 小时
	}
	if start < 0 {
		start = 0
	}
	processed := 0
	for b := floorMinute(start); b < toMs; b += 60000 {
		if processed >= 240 {
			break
		}
		if err := d.rollupBucket(ctx, b); err != nil {
			return err
		}
		processed++
	}
	return nil
}

// RefreshRecent 重算最近 N 分钟（迟到 span / 重复投递修正）。
func (d *DB) RefreshRecent(ctx context.Context, minutes int) {
	if minutes <= 0 {
		minutes = 10
	}
	d.rollupMu.Lock()
	defer d.rollupMu.Unlock()
	to := floorMinute(time.Now().UnixMilli())
	for b := to - int64(minutes)*60000; b < to; b += 60000 {
		if err := d.rollupBucket(ctx, b); err != nil {
			log.Printf("rollup: RefreshRecent %d: %v", b, err)
			return
		}
	}
}

// RollupLag 返回当前分钟与水位之差（毫秒）。
func (d *DB) RollupLag(ctx context.Context) int64 {
	wm, err := d.watermark(ctx)
	if err != nil {
		return 0
	}
	if wm == 0 {
		// 没水位但已有明细：说明 rollup 从未跑过，不能报「0 健康」。
		var n int64
		if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM `spans`").Scan(&n); err == nil && n > 0 {
			return 24 * 3600 * 1000
		}
		return 0
	}
	now := floorMinute(time.Now().UnixMilli())
	if wm >= now {
		return 0
	}
	return now - wm
}

func (d *DB) watermark(ctx context.Context) (int64, error) {
	var v string
	err := d.db.QueryRowContext(ctx, "SELECT `v` FROM `meta` WHERE `k`='rollup_watermark'").Scan(&v)
	if err == nil {
		if n, e := strconv.ParseInt(v, 10, 64); e == nil {
			return n, nil
		}
	}
	if err != nil && err != sql.ErrNoRows {
		return 0, fmt.Errorf("doris: rollup watermark: %w", err)
	}
	// 兼容旧库：没有 meta 水位时退回 MAX(rollup_minute)。
	var wm int64
	if err := d.db.QueryRowContext(ctx, "SELECT IFNULL(MAX(`bucket_ms`),0) FROM `rollup_minute`").Scan(&wm); err != nil {
		return 0, fmt.Errorf("doris: rollup watermark: %w", err)
	}
	return wm, nil
}

// RepairGaps 找到「有 spans 但没进 rollup」的最早分钟，把水位回拨到它之前。
// 下一次 Rollup tick 会从该分钟开始补算（单次最多 240 分钟）。
func (d *DB) RepairGaps(ctx context.Context) {
	d.rollupMu.Lock()
	defer d.rollupMu.Unlock()
	wm, err := d.watermark(ctx)
	if err != nil || wm == 0 {
		return
	}
	var gap int64
	err = d.db.QueryRowContext(ctx,
		"SELECT MIN(b) FROM (SELECT FLOOR(`start_ms`/60000)*60000 AS b FROM `spans` GROUP BY b) t "+
			"WHERE b < ? AND b NOT IN (SELECT `bucket_ms` FROM `rollup_minute`)", wm).Scan(&gap)
	if err == nil && gap > 0 {
		if err := d.setWatermark(ctx, gap-60000); err != nil {
			log.Printf("rollup: RepairGaps rewind: %v", err)
			return
		}
		log.Printf("rollup: gap at %d, watermark rewound to %d", gap, gap-60000)
	}
}

func (d *DB) setWatermark(ctx context.Context, ms int64) error {
	_, err := d.db.ExecContext(ctx,
		"INSERT INTO `meta` (`k`,`v`) VALUES ('rollup_watermark', ?)", strconv.FormatInt(ms, 10))
	return err
}

// rollupBucket 重算一个整分钟：先删 5 张表的该桶，再 INSERT ... SELECT。
// 中途失败水位不前进，下一轮重做整桶；DELETE + 重插在 Doris 4.1 已实测可用。
func (d *DB) rollupBucket(ctx context.Context, bucket int64) error {
	to := bucket + 60000
	bs := strconv.FormatInt(bucket, 10)
	del := func(table string) error {
		if _, err := d.db.ExecContext(ctx, "DELETE FROM `"+table+"` WHERE `bucket_ms` = "+bs); err != nil {
			return fmt.Errorf("doris: rollup delete %s: %w", table, err)
		}
		return nil
	}

	// 每张表「删完立刻插」，把空窗从 5 张表缩短到单表单桶。
	if err := del("metrics_1m"); err != nil {
		return err
	}
	metricsSQL := fmt.Sprintf(
		"INSERT INTO `metrics_1m` (`bucket_ms`,`tenant`,`env`,`namespace`,`service`,`agent`,`kind`,`model`,`provider`,`prompt`,`status`,"+
			"`cnt`,`errors`,`sum_dur`,`sum_in`,`sum_out`,`cost`,"+histCols+") "+
			"SELECT %d, `tenant`,`env`,`namespace`,`service`,`agent`,`kind`,`model`,`gen_ai_system`,`prompt_name`,`status`,"+
			"COUNT(*), SUM(CASE WHEN `status`='error' THEN 1 ELSE 0 END), "+
			"SUM(`duration_ms`), SUM(`input_tokens`), SUM(`output_tokens`), SUM(`cost_usd`), "+
			"%s FROM `spans` WHERE `start_ms` >= %d AND `start_ms` < %d "+
			"GROUP BY `tenant`,`env`,`namespace`,`service`,`agent`,`kind`,`model`,`gen_ai_system`,`prompt_name`,`status`",
		bucket, histColumns("`duration_ms`"), bucket, to)
	if _, err := d.db.ExecContext(ctx, metricsSQL); err != nil {
		return fmt.Errorf("doris: rollup metrics_1m: %w", err)
	}

	if err := del("trace_1m"); err != nil {
		return err
	}
	traceSQL := fmt.Sprintf(
		"INSERT INTO `trace_1m` (`bucket_ms`,`tenant`,`env`,`namespace`,`service`,`status`,`cnt`,`errors`,`sum_in`,`sum_out`,`sum_dur`,`cost`,"+histCols+") "+
			"SELECT %d, `tenant`,`env`,`namespace`,`service`,`status`,"+
			"COUNT(*), SUM(CASE WHEN `error_count` > 0 THEN 1 ELSE 0 END), "+
			"SUM(`input_tokens`), SUM(`output_tokens`), SUM(`duration_ms`), SUM(`cost_usd`), "+
			"%s FROM `traces` WHERE `start_ms` >= %d AND `start_ms` < %d "+
			"GROUP BY `tenant`,`env`,`namespace`,`service`,`status`",
		bucket, histColumns("`duration_ms`"), bucket, to)
	if _, err := d.db.ExecContext(ctx, traceSQL); err != nil {
		return fmt.Errorf("doris: rollup trace_1m: %w", err)
	}

	if err := del("error_1m"); err != nil {
		return err
	}
	errSQL := fmt.Sprintf(
		"INSERT INTO `error_1m` (`bucket_ms`,`tenant`,`error_type`,`error_msg`,`service`,`tool`,`cnt`,`first_ms`,`last_ms`,`sample_trace`,`sample_span`,`cost`) "+
			"SELECT %d, `tenant`, "+
			"COALESCE(NULLIF(`error_type`,''),'(unknown)'), "+
			"SUBSTR(COALESCE(NULLIF(`error_msg`,''),'(no message)'),1,80), "+
			"`service`, COALESCE(`tool_name`,''), COUNT(*), MIN(`start_ms`), MAX(`start_ms`), "+
			"MIN(`trace_id`), MIN(`span_id`), SUM(`cost_usd`) "+
			"FROM `spans` WHERE `status`='error' AND `start_ms` >= %d AND `start_ms` < %d "+
			"GROUP BY `tenant`, COALESCE(NULLIF(`error_type`,''),'(unknown)'), "+
			"SUBSTR(COALESCE(NULLIF(`error_msg`,''),'(no message)'),1,80), `service`, COALESCE(`tool_name`,'')",
		bucket, bucket, to)
	if _, err := d.db.ExecContext(ctx, errSQL); err != nil {
		return fmt.Errorf("doris: rollup error_1m: %w", err)
	}

	if err := del("edge_1m"); err != nil {
		return err
	}
	edgeSQL := fmt.Sprintf(
		"INSERT INTO `edge_1m` (`bucket_ms`,`tenant`,`service`,`kind`,`target`,`cnt`,`errors`,`cost`) "+
			"SELECT %d, `tenant`,`service`,`kind`,`target`, COUNT(*), "+
			"SUM(CASE WHEN `status`='error' THEN 1 ELSE 0 END), SUM(`cost_usd`) FROM ("+
			"SELECT `tenant`,`service`,`status`,`cost_usd`, "+
			"CASE WHEN `model` <> '' THEN 'model' ELSE 'tool' END AS `kind`, "+
			"CASE WHEN `model` <> '' THEN `model` ELSE `tool_name` END AS `target` "+
			"FROM `spans` WHERE `start_ms` >= %d AND `start_ms` < %d "+
			"AND ((`kind`='tool' AND `tool_name` <> '') OR `model` <> '')"+
			") x GROUP BY `tenant`,`service`,`kind`,`target`",
		bucket, bucket, to)
	if _, err := d.db.ExecContext(ctx, edgeSQL); err != nil {
		return fmt.Errorf("doris: rollup edge_1m: %w", err)
	}

	if err := del("tool_1m"); err != nil {
		return err
	}
	toolSQL := fmt.Sprintf(
		"INSERT INTO `tool_1m` (`bucket_ms`,`tenant`,`env`,`tool`,`cnt`,`errors`,`sum_dur`,`cost`,"+histCols+") "+
			"SELECT %d, `tenant`,`env`,`tool_name`, COUNT(*), "+
			"SUM(CASE WHEN `status`='error' THEN 1 ELSE 0 END), SUM(`duration_ms`), SUM(`cost_usd`), "+
			"%s FROM `spans` WHERE `kind`='tool' AND `tool_name` <> '' AND `start_ms` >= %d AND `start_ms` < %d "+
			"GROUP BY `tenant`,`env`,`tool_name`",
		bucket, histColumns("`duration_ms`"), bucket, to)
	if _, err := d.db.ExecContext(ctx, toolSQL); err != nil {
		return fmt.Errorf("doris: rollup tool_1m: %w", err)
	}

	if err := d.rollupAPMBucket(ctx, bucket); err != nil {
		return fmt.Errorf("doris: rollup apm: %w", err)
	}

	if _, err := d.db.ExecContext(ctx,
		"INSERT INTO `rollup_minute` (`bucket_ms`) VALUES ("+bs+")"); err != nil {
		return fmt.Errorf("doris: rollup watermark row: %w", err)
	}
	if err := d.setWatermark(ctx, bucket); err != nil {
		return fmt.Errorf("doris: rollup watermark: %w", err)
	}
	return nil
}
