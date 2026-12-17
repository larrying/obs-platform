package sqlite

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
)

// 批量动作的落地删除。与 retention.go 的分工：那边按时间窗裁剪（保留策略，
// 全局、可重复），这里按用户显式选的 id 删（一次性、精确、要求可解释）。

// deleteTraceBatch 是一条 SQL 里 id 的个数上限。1000 个 id 的 IN 列表在 SQLite 上
// 会退化成逐行探测；200 条一批既在参数上限内，也让失败的影响面可见：一批失败只丢
// 这一批，不会把已删的行一起回滚。
const deleteTraceBatch = 200

// deleteScoreBatch 同 deleteTraceBatch，评分行窄、单批可以大一些。
const deleteScoreBatch = 500

// traceKeyedTables 是按 trace_id 关联的表，删除顺序"先子后父"。
// annotation_items 属于控制面（另一个 SQLite 文件），同一个库里通常不存在：
// 是否存在在事务里查（见 existingTraceKeyedTables），缺表跳过而不是让整批失败。
var traceKeyedTables = []string{"spans", "eval_scores", "annotation_items", "traces"}

// DeleteTraces 按 trace_id 分批删链路及其从属数据。
//
// 返回（真正从 traces 删掉的行数, 没删掉的 id 数, 首个错误）。每批一个事务：
// 一批失败只回滚这一批、剩下的照跑，调用方据此把任务标成 partial 并告诉用户
// "删了 3 条、5 条没删"——比笼统报错有用，也比静默成功诚实。
//
// sessions 故意不删：会话是按 traces 聚合出来的视图，下次查询会用剩下的 span 重建；
// 在这里顺手删会话，会把同一会话里没被选中的链路一起从会话页抹掉。
func (d *DB) DeleteTraces(ctx context.Context, traceIDs []string) (int, int, error) {
	if len(traceIDs) == 0 {
		return 0, 0, nil
	}
	var deleted, failed int
	var firstErr error
	for start := 0; start < len(traceIDs); start += deleteTraceBatch {
		end := min(start+deleteTraceBatch, len(traceIDs))
		n, err := d.deleteTraceChunk(ctx, traceIDs[start:end])
		if err != nil {
			failed += end - start
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		deleted += n
	}
	return deleted, failed, firstErr
}

// deleteTraceChunk 在一个事务里删掉这批 id 在每张 trace 关联表里的行。
func (d *DB) deleteTraceChunk(ctx context.Context, ids []string) (int, error) {
	tx, err := d.w.BeginTx(ctx, nil)
	if err != nil {
		return 0, err
	}
	defer tx.Rollback()
	tables, err := existingTraceKeyedTables(ctx, tx)
	if err != nil {
		return 0, err
	}
	ph := placeholders(len(ids))
	args := toAny(ids)
	deleted := 0
	for _, table := range tables {
		res, err := tx.ExecContext(ctx, "DELETE FROM "+table+" WHERE trace_id IN ("+ph+")", args...)
		if err != nil {
			return 0, fmt.Errorf("删除 %s 失败: %w", table, err)
		}
		if table == "traces" {
			n, _ := res.RowsAffected()
			deleted = int(n)
		}
	}
	if err := tx.Commit(); err != nil {
		return 0, err
	}
	return deleted, nil
}

// existingTraceKeyedTables 返回库里真正存在的、按 trace_id 关联的表（保持白名单顺序）。
// 表名来自上面的常量列表，不拼接任何外部输入。
func existingTraceKeyedTables(ctx context.Context, tx *sql.Tx) ([]string, error) {
	rows, err := tx.QueryContext(ctx, `SELECT name FROM sqlite_master
		WHERE type='table' AND name IN ('spans','eval_scores','annotation_items','traces')`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	have := make(map[string]bool, len(traceKeyedTables))
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		have[name] = true
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]string, 0, len(traceKeyedTables))
	for _, table := range traceKeyedTables {
		if have[table] {
			out = append(out, table)
		}
	}
	return out, nil
}

// ScoreIDsInWindow 列出窗口内（可按评估器/命名空间收窄）的评分行 id，按时间倒序取前 limit 条。
// limit 由调用方给（批量删除传"上限+1"用来判断超限），而不是在这里封顶：
// 这个函数只负责"按条件取 id"，配额属于策略。
func (d *DB) ScoreIDsInWindow(ctx context.Context, evaluator string, fromMs, toMs int64, namespace string, limit int) ([]int64, error) {
	if limit <= 0 {
		return nil, nil
	}
	q := "SELECT id FROM eval_scores WHERE 1=1"
	args := []any{}
	if ev := strings.TrimSpace(evaluator); ev != "" {
		q += " AND evaluator = ?"
		args = append(args, ev)
	}
	if namespace != "" {
		q += " AND COALESCE(NULLIF(namespace,''),'') = ?"
		args = append(args, namespace)
	}
	if fromMs > 0 {
		q += " AND ts_ms >= ?"
		args = append(args, fromMs)
	}
	// 上界与 EvalScores 同一口径：只有 to > from 才当窗口用。
	if toMs > fromMs {
		q += " AND ts_ms < ?"
		args = append(args, toMs)
	}
	q += " ORDER BY ts_ms DESC LIMIT ?"
	args = append(args, limit)
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := make([]int64, 0, min(limit, 256))
	for rows.Next() {
		var id int64
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out = append(out, id)
	}
	return out, rows.Err()
}

// DeleteScoresByIDs 按行 id 分批删评分，返回（删掉的条数, 没删掉的条数, 首个错误）。
// 每批一条 DELETE ... IN (...)：单条语句本身就是一个事务，失败不会污染其它批。
func (d *DB) DeleteScoresByIDs(ctx context.Context, ids []int64) (int, int, error) {
	if len(ids) == 0 {
		return 0, 0, nil
	}
	var deleted, failed int
	var firstErr error
	for start := 0; start < len(ids); start += deleteScoreBatch {
		end := min(start+deleteScoreBatch, len(ids))
		chunk := ids[start:end]
		args := make([]any, len(chunk))
		for i, id := range chunk {
			args[i] = id
		}
		res, err := d.w.ExecContext(ctx, "DELETE FROM eval_scores WHERE id IN ("+placeholders(len(chunk))+")", args...)
		if err != nil {
			failed += len(chunk)
			if firstErr == nil {
				firstErr = err
			}
			continue
		}
		n, _ := res.RowsAffected()
		deleted += int(n)
	}
	return deleted, failed, firstErr
}
