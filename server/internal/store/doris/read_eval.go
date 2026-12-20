package doris

import (
	"context"
	"database/sql"
	"fmt"
	"sort"
	"strings"
	"sync/atomic"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 评估读写（eval_runs / eval_scores）。
//
// eval_scores 是 Unique Key 表（MoW），没有自增列：行 id 由应用生成
// （毫秒时间戳 * 1000 + 批内序号），既能按 id 删也能按 id 排序；批量写就是
// 普通 INSERT，同一个 id 重复投递被合并，所以重试幂等（对齐 INV-1）。
//
// 表结构（schema/001_core.sql）只有 evaluator/app/namespace 三个归因列，
// 没有 threshold/service/agent/model/prompt_version，因此：
//   - 通过线统一按默认 0.7（与 SQLite 的 COALESCE(NULLIF(threshold,0),0.7) 同值）；
//   - service 过滤用 traces 反查（与 ListSessions 的维度反查同一手法）；
//   - 按 model/prompt_version 分组无法表达，明确报错而不是编造 "(unknown)"。

// evalDefaultThreshold 是表里没有 threshold 列时唯一可用的通过线。
const evalDefaultThreshold = 0.7

// evalScoreChunkRows：单条 INSERT 的行数上限（500 × 12 列 = 6000 个占位符）。
const evalScoreChunkRows = 500

// evalScoreColumns 同时用作 INSERT 列清单和 SELECT 列表；改动必须与
// SaveEvalScores 的 args 顺序、scanEvalScore 的 Scan 顺序保持一致。
const evalScoreColumns = "`id`,`run_id`,`trace_id`,`span_id`,`evaluator`,`score`," +
	"`label`,`reasoning`,`source`,`ts_ms`,`app`,`namespace`,`threshold`,`service`,`agent`,`model`,`prompt_version`"

// evalScoreIDSeq 让同进程内的多批写入 id 严格递增：只靠 UnixMilli()*1000 时，
// 同一毫秒的两个批次（评估 worker 与人工评分并发）会写出同一段 id，Unique Key
// 会把它们合并成一行，等于静默丢分。
var evalScoreIDSeq atomic.Int64

// nextEvalScoreIDBase 返回本批第一行的 id：起点是 UnixMilli()*1000，但保证大于
// 上一次分配的末尾，因此 id 单调递增、按 id 排序等于按写入顺序。
func nextEvalScoreIDBase(n int64) int64 {
	base := time.Now().UnixMilli() * 1000
	for {
		prev := evalScoreIDSeq.Load()
		if base <= prev {
			base = prev + 1
		}
		if evalScoreIDSeq.CompareAndSwap(prev, base+n-1) {
			return base
		}
	}
}

// scanEvalScore 读一行 eval_scores。Threshold 只能填默认通过线（表里没有
// threshold 列）；Service/Agent/Model/PromptVersion 在 Doris 侧不存在，留空。
func scanEvalScore(sc interface{ Scan(dest ...any) error }) (store.EvalScore, error) {
	var s store.EvalScore
	if err := sc.Scan(&s.ID, &s.RunID, &s.TraceID, &s.SpanID, &s.Evaluator, &s.Score,
		&s.Label, &s.Reasoning, &s.Source, &s.TsMs, &s.App, &s.Namespace,
		&s.Threshold, &s.Service, &s.Agent, &s.Model, &s.PromptVersion); err != nil {
		return s, err
	}
	if s.Threshold <= 0 {
		s.Threshold = evalDefaultThreshold
	}
	return s, nil
}

// ---------------------------------------------------------------------------
// Runs
// ---------------------------------------------------------------------------

// SaveEvalRun 整行覆盖写 run：MoW 表对同一 id 的重复写入是 last-write-wins，
// 调用方（评估 worker）每次提交的都带完整 run 行，与 SQLite 的 upsert 结果一致。
func (d *DB) SaveEvalRun(ctx context.Context, r *store.EvalRun) error {
	q := "INSERT INTO `eval_runs` (`id`,`tenant`,`evaluator`,`target`,`status`,`total`," +
		"`passed`,`avg_score`,`config`,`started_ms`,`finished_ms`) VALUES (?,?,?,?,?,?,?,?,?,?,?)"
	return d.retry(ctx, func() error {
		_, err := d.db.ExecContext(ctx, q, r.ID, r.Tenant, r.Evaluator, r.Target, r.Status,
			r.Total, r.Passed, r.AvgScore, r.Config, r.StartedMs, r.FinishedMs)
		if err != nil {
			return fmt.Errorf("doris: save eval run %s: %w", r.ID, err)
		}
		return nil
	})
}

// EvalRuns 返回最近的 run（评估页的历史列表）。
func (d *DB) EvalRuns(ctx context.Context, limit int) ([]store.EvalRun, error) {
	if limit <= 0 {
		limit = 50
	}
	q := "SELECT `id`,`tenant`,`evaluator`,`target`,`status`,`total`,`passed`,`avg_score`," +
		"`config`,`started_ms`,`finished_ms` FROM `eval_runs` ORDER BY `started_ms` DESC LIMIT " + fmt.Sprint(limit)
	rows, err := d.db.QueryContext(ctx, q)
	if err != nil {
		return nil, fmt.Errorf("doris: eval runs: %w", err)
	}
	defer rows.Close()
	out := make([]store.EvalRun, 0, limit)
	for rows.Next() {
		var r store.EvalRun
		if err := rows.Scan(&r.ID, &r.Tenant, &r.Evaluator, &r.Target, &r.Status, &r.Total,
			&r.Passed, &r.AvgScore, &r.Config, &r.StartedMs, &r.FinishedMs); err != nil {
			return nil, fmt.Errorf("doris: scan eval run: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// Scores (write)
// ---------------------------------------------------------------------------

// SaveEvalScores 批量写入评分。id 应用生成（见 nextEvalScoreIDBase），TsMs 缺省
// 补当前时间，与 SQLite 的写入口径一致；同批内按序号递增，所以 id 顺序即批次顺序。
func (d *DB) SaveEvalScores(ctx context.Context, list []store.EvalScore) error {
	if len(list) == 0 {
		return nil
	}
	now := time.Now().UnixMilli()
	base := nextEvalScoreIDBase(int64(len(list)))
	one := "(" + placeholders(17) + ")"
	for start := 0; start < len(list); start += evalScoreChunkRows {
		end := start + evalScoreChunkRows
		if end > len(list) {
			end = len(list)
		}
		ph := make([]string, 0, end-start)
		args := make([]any, 0, (end-start)*17)
		for i, s := range list[start:end] {
			ts := s.TsMs
			if ts == 0 {
				ts = now
			}
			th := s.Threshold
			if th <= 0 {
				th = evalDefaultThreshold
			}
			ph = append(ph, one)
			args = append(args, base+int64(start+i), s.RunID, s.TraceID, s.SpanID, s.Evaluator,
				s.Score, s.Label, s.Reasoning, s.Source, ts, s.App, s.Namespace,
				th, s.Service, s.Agent, s.Model, s.PromptVersion)
		}
		q := "INSERT INTO `eval_scores` (" + evalScoreColumns + ") VALUES " + strings.Join(ph, ",")
		// 重试安全：同 id 重放会被 Unique Key 合并（不新增行、不改内容）。
		if err := d.retry(ctx, func() error {
			_, err := d.db.ExecContext(ctx, q, args...)
			if err != nil {
				return fmt.Errorf("doris: insert eval scores（%d 行）: %w", end-start, err)
			}
			return nil
		}); err != nil {
			return err
		}
	}
	return nil
}

// ---------------------------------------------------------------------------
// Scores (read)
// ---------------------------------------------------------------------------

// EvalScores 列一个评估器的评分明细（failedOnly = 低于通过线）。
// 时间窗/app/namespace/service 与 SQLite 逐条对齐；service 使用写入时归因列。
func (d *DB) EvalScores(ctx context.Context, evaluator string, failedOnly bool, fromMs, toMs int64, limit int, app, system, service string) ([]store.EvalScore, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	q := "SELECT " + evalScoreColumns + " FROM `eval_scores` WHERE 1=1"
	args := make([]any, 0, 8)
	if app != "" {
		q += " AND `app` = ?"
		args = append(args, app)
	}
	if system != "" {
		// 接口参数名是历史遗留的 system（业务维度已改名为 namespace），列名以库为准。
		q += " AND `namespace` = ?"
		args = append(args, system)
	}
	if service != "" {
		q += " AND `service` = ?"
		args = append(args, service)
	}
	if fromMs > 0 {
		q += " AND `ts_ms` >= ?"
		args = append(args, fromMs)
	}
	if toMs > fromMs {
		q += " AND `ts_ms` < ?"
		args = append(args, toMs)
	}
	if evaluator != "" {
		q += " AND `evaluator` = ?"
		args = append(args, evaluator)
	}
	if failedOnly {
		// SQLite 是 score < COALESCE(NULLIF(threshold,0),0.7)；Doris 没有 threshold 列，
		// 只能落在同一个默认通过线上。
		q += " AND `score` < IFNULL(NULLIF(`threshold`,0)," + fmt.Sprintf("%g", evalDefaultThreshold) + ")"
	}
	q += " ORDER BY `ts_ms` DESC LIMIT " + fmt.Sprint(limit)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: eval scores: %w", err)
	}
	defer rows.Close()
	out := make([]store.EvalScore, 0, limit)
	for rows.Next() {
		s, err := scanEvalScore(rows)
		if err != nil {
			return nil, fmt.Errorf("doris: scan eval score: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// EvalScoresCount 返回窗口内的评分条数（页面要说“窗口内 N 条”，而不是默认 limit）。
// 过滤条件必须与 EvalScores 完全一致（除 evaluator/failedOnly 外），否则
// 列表条数与总数对不上。
func (d *DB) EvalScoresCount(ctx context.Context, evaluator string, failedOnly bool, fromMs, toMs int64, app, system, service string) (int64, error) {
	q := "SELECT COUNT(*) FROM `eval_scores` WHERE 1=1"
	args := make([]any, 0, 8)
	if app != "" {
		q += " AND `app` = ?"
		args = append(args, app)
	}
	if system != "" {
		q += " AND `namespace` = ?"
		args = append(args, system)
	}
	if service != "" {
		q += " AND `service` = ?"
		args = append(args, service)
	}
	if fromMs > 0 {
		q += " AND `ts_ms` >= ?"
		args = append(args, fromMs)
	}
	if toMs > fromMs {
		q += " AND `ts_ms` < ?"
		args = append(args, toMs)
	}
	if evaluator != "" {
		q += " AND `evaluator` = ?"
		args = append(args, evaluator)
	}
	if failedOnly {
		q += " AND `score` < IFNULL(NULLIF(`threshold`,0)," + fmt.Sprintf("%g", evalDefaultThreshold) + ")"
	}
	var n int64
	if err := d.db.QueryRowContext(ctx, q, args...).Scan(&n); err != nil {
		return 0, fmt.Errorf("doris: count eval scores: %w", err)
	}
	return n, nil
}

// ScoresForTrace 读一条链路的全部评分（UI 的分数表要按时间倒序）。
func (d *DB) ScoresForTrace(ctx context.Context, traceID string) ([]store.EvalScore, error) {
	q := "SELECT " + evalScoreColumns + " FROM `eval_scores` WHERE `trace_id` = ? ORDER BY `ts_ms` DESC"
	rows, err := d.db.QueryContext(ctx, q, traceID)
	if err != nil {
		return nil, fmt.Errorf("doris: scores for trace: %w", err)
	}
	defer rows.Close()
	out := make([]store.EvalScore, 0, 8)
	for rows.Next() {
		s, err := scanEvalScore(rows)
		if err != nil {
			return nil, fmt.Errorf("doris: scan eval score: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// ScoresForTraces 批量取一组链路的评分（会话时间线）。按 deriveChunkIDs 分片，
// 避免一条 IN 里塞进上千个 id；跨片结果在 Go 端按时间倒序合并并截到 2000 条
// （与 SQLite 的单条查询同上限）。
func (d *DB) ScoresForTraces(ctx context.Context, traceIDs []string) ([]store.EvalScore, error) {
	const maxScores = 2000
	if len(traceIDs) == 0 {
		return nil, nil
	}
	out := make([]store.EvalScore, 0, 64)
	for start := 0; start < len(traceIDs); start += deriveChunkIDs {
		end := start + deriveChunkIDs
		if end > len(traceIDs) {
			end = len(traceIDs)
		}
		chunk := traceIDs[start:end]
		q := "SELECT " + evalScoreColumns + " FROM `eval_scores` WHERE `trace_id` IN (" +
			placeholders(len(chunk)) + ") ORDER BY `ts_ms` DESC"
		rows, err := d.db.QueryContext(ctx, q, anySlice(chunk)...)
		if err != nil {
			return nil, fmt.Errorf("doris: scores for traces: %w", err)
		}
		for rows.Next() {
			s, serr := scanEvalScore(rows)
			if serr != nil {
				rows.Close()
				return nil, fmt.Errorf("doris: scan eval score: %w", serr)
			}
			out = append(out, s)
		}
		if err := rows.Err(); err != nil {
			rows.Close()
			return nil, err
		}
		rows.Close()
	}
	sort.SliceStable(out, func(i, j int) bool { return out[i].TsMs > out[j].TsMs })
	if len(out) > maxScores {
		out = out[:maxScores]
	}
	return out, nil
}

// EvalScoreByID 按行 id 读一条评分（人工评分删除前要校验 source 与 trace）。
func (d *DB) EvalScoreByID(ctx context.Context, id int64) (*store.EvalScore, error) {
	q := "SELECT " + evalScoreColumns + " FROM `eval_scores` WHERE `id` = ?"
	s, err := scanEvalScore(d.db.QueryRowContext(ctx, q, id))
	if err == sql.ErrNoRows {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("doris: eval score by id: %w", err)
	}
	return &s, nil
}

// DeleteEvalScore 按行 id 删除。source='human' 的护栏与 SQLite 一致：规则/LLM
// 评分是评估记录的一部分，删掉会让趋势图与历史对不上。
func (d *DB) DeleteEvalScore(ctx context.Context, s store.EvalScore) error {
	if _, err := d.db.ExecContext(ctx,
		"DELETE FROM `eval_scores` WHERE `id` = ? AND `source` = 'human'", s.ID); err != nil {
		return fmt.Errorf("doris: delete eval score %d: %w", s.ID, err)
	}
	return nil
}

// EvalStats 按评估器聚合窗口内的评分（评估页顶部的每评估器 KPI）。
func (d *DB) EvalStats(ctx context.Context, fromMs int64, system string) ([]store.EvalEvaluatorStat, error) {
	q := "SELECT `evaluator`, COUNT(*), " +
		"COALESCE(SUM(CASE WHEN `score` >= IFNULL(NULLIF(`threshold`,0)," + fmt.Sprintf("%g", evalDefaultThreshold) + ") THEN 1 ELSE 0 END),0), " +
		"COALESCE(AVG(`score`),0), COALESCE(MAX(`ts_ms`),0) " +
		"FROM `eval_scores` WHERE `ts_ms` >= ?"
	args := []any{fromMs}
	if system != "" {
		q += " AND `namespace` = ?"
		args = append(args, system)
	}
	q += " GROUP BY `evaluator` ORDER BY COUNT(*) DESC"
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: eval stats: %w", err)
	}
	defer rows.Close()
	out := make([]store.EvalEvaluatorStat, 0, 16)
	for rows.Next() {
		var s store.EvalEvaluatorStat
		if err := rows.Scan(&s.Evaluator, &s.Count, &s.Passed, &s.AvgScore, &s.LastMs); err != nil {
			return nil, fmt.Errorf("doris: scan eval stat: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// RecentScores 读最近写入的评分。
func (d *DB) RecentScores(ctx context.Context, limit int) ([]store.EvalScore, error) {
	if limit <= 0 {
		limit = 50
	}
	q := "SELECT " + evalScoreColumns + " FROM `eval_scores` ORDER BY `ts_ms` DESC LIMIT " + fmt.Sprint(limit)
	rows, err := d.db.QueryContext(ctx, q)
	if err != nil {
		return nil, fmt.Errorf("doris: recent scores: %w", err)
	}
	defer rows.Close()
	out := make([]store.EvalScore, 0, limit)
	for rows.Next() {
		s, err := scanEvalScore(rows)
		if err != nil {
			return nil, fmt.Errorf("doris: scan eval score: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// Series
// ---------------------------------------------------------------------------

// EvalSeries 是整体通过率的时序：与 SQLite 一样折成单一的 "all" 线。
func (d *DB) EvalSeries(ctx context.Context, fromMs, toMs, stepMs int64) ([]store.EvalPoint, error) {
	groups, err := d.EvalSeriesByGroup(ctx, fromMs, toMs, stepMs, "all")
	if err != nil {
		return nil, err
	}
	out := make([]store.EvalPoint, 0, len(groups))
	for _, p := range groups {
		pt := store.EvalPoint{TsMs: p.TsMs}
		if len(p.Groups) > 0 {
			pt.Count, pt.Passed, pt.Avg = p.Groups[0].Count, p.Groups[0].Passed, p.Groups[0].Avg
		}
		out = append(out, pt)
	}
	return out, nil
}

// EvalSeriesByGroup 按 stepMs 分桶，再按归因列切分（groupBy=all 折叠成一条线）。
// 与 SQLite 同口径：score >= 通过线算通过，SUM(score) 交给 store.MergeEvalGroups
// 算加权均值；空值归到 "(unknown)"，老数据不会从图上消失。
func (d *DB) EvalSeriesByGroup(ctx context.Context, fromMs, toMs, stepMs int64, groupBy string) ([]store.EvalGroupPoint, error) {
	if stepMs < 60000 {
		stepMs = 60000
	}
	col, ok := store.EvalGroupColumn(groupBy)
	if !ok {
		col = "evaluator"
	}
	if !evalGroupColumnAvailable(col) {
		return nil, fmt.Errorf("doris: eval_scores 没有 %s 列，无法按 %s 分组（可用 evaluator/all/app/namespace）", col, groupBy)
	}
	// 先 CAST 再乘：Doris 的 `/` 对整数操作数返回 DECIMAL，若先乘回 stepMs 再
	// CAST，小数精度会让结果还原成原始毫秒（等于不分桶）。先把商截断成整数
	// 再乘，两种除法语义下都是 floor。表达式在 SELECT/GROUP BY/ORDER BY 里重复
	// 写：Doris 对 GROUP BY 别名的支持随版本变化。
	bucket := fmt.Sprintf("CAST(`ts_ms` - (`ts_ms` %% %d) AS BIGINT)", stepMs)
	key := "COALESCE(NULLIF(`" + col + "`,''),'(unknown)')"
	q := fmt.Sprintf("SELECT %s AS b, %s AS k, COUNT(*), "+
		"COALESCE(SUM(CASE WHEN `score` >= IFNULL(NULLIF(`threshold`,0),%g) THEN 1 ELSE 0 END),0), COALESCE(SUM(`score`),0) "+
		"FROM `eval_scores` WHERE `ts_ms` >= ? AND `ts_ms` < ? "+
		"GROUP BY %s, %s ORDER BY %s", bucket, key, evalDefaultThreshold, bucket, key, bucket)
	rows, err := d.db.QueryContext(ctx, q, fromMs, toMs)
	if err != nil {
		return nil, fmt.Errorf("doris: eval series by group: %w", err)
	}
	defer rows.Close()
	raw := make([]store.EvalGroupRow, 0, 64)
	for rows.Next() {
		var r store.EvalGroupRow
		if err := rows.Scan(&r.TsMs, &r.Key, &r.Count, &r.Passed, &r.Sum); err != nil {
			return nil, fmt.Errorf("doris: scan eval group: %w", err)
		}
		raw = append(raw, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return store.MergeEvalGroups(raw, groupBy), nil
}

// evalGroupColumnAvailable 报告 eval_scores 是否真有这个归因列。分组列来自
// store.EvalGroupColumn 的白名单，但 model/prompt_version 在这个表里不存在，
// 拼进 SQL 会变成 1054 Unknown column —— 提前报明确错误。
func evalGroupColumnAvailable(col string) bool {
	switch col {
	case "evaluator", "app", "namespace":
		return true
	}
	return false
}

// ---------------------------------------------------------------------------
// Evaluation queue
// ---------------------------------------------------------------------------

// TracesForEval 返回该评估器还没有评分的链路（评估队列，新→旧）。
func (d *DB) TracesForEval(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error) {
	return d.tracesForEval(ctx, evaluator, fromMs, limit, "DESC")
}

// TracesForEvalOldest 取最久未评分的链路，用于清积压（旧→新）。
func (d *DB) TracesForEvalOldest(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error) {
	return d.tracesForEval(ctx, evaluator, fromMs, limit, "ASC")
}

// TracesForEvalFresh 覆盖“刚发进来的数据”：与积压队列（升序）配合，两头都不饿死。
func (d *DB) TracesForEvalFresh(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error) {
	return d.tracesForEval(ctx, evaluator, fromMs, limit, "DESC")
}

// tracesForEval 与 SQLite 同一条 SQL 的 Doris 版：traces LEFT JOIN eval_scores，
// 只留该评估器没有评分行的链路。时间窗复用 whereTraces，别在这里长第二套过滤
// 语义；因为只给 FromMs，条件里不会出现与 eval_scores 同名的列。
func (d *DB) tracesForEval(ctx context.Context, evaluator string, fromMs int64, limit int, dir string) ([]model.TraceSummary, error) {
	if limit <= 0 {
		limit = 20
	}
	if dir != "ASC" { // 方向只来自上面的三个方法，白名单化以免拼进 SQL
		dir = "DESC"
	}
	w, wargs := d.whereTraces(store.Filter{FromMs: fromMs})
	q := "SELECT t.`tenant`,t.`env`,t.`namespace`,t.`trace_id`,t.`service`,t.`agent`," +
		"t.`agent_id`,t.`agent_type`,COALESCE(NULLIF(t.`app`,''),t.`service`),t.`name`," +
		"t.`session_id`,t.`user_id`,t.`start_ms`,t.`end_ms`,t.`duration_ms`,t.`span_count`," +
		"t.`error_count`,t.`input_tokens`,t.`output_tokens`,t.`cost_usd`,t.`status`,t.`models`,t.`tools` " +
		"FROM `traces` t LEFT JOIN `eval_scores` s ON s.`trace_id` = t.`trace_id` " +
		"AND s.`evaluator` = ? WHERE " + w + " AND s.`id` IS NULL " +
		"ORDER BY t.`start_ms` " + dir + " LIMIT " + fmt.Sprint(limit)
	args := append([]any{evaluator}, wargs...)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: traces for eval: %w", err)
	}
	defer rows.Close()
	out := make([]model.TraceSummary, 0, limit)
	for rows.Next() {
		var t model.TraceSummary
		var status, models, tools string
		if err := rows.Scan(&t.Tenant, &t.Env, &t.Namespace, &t.TraceID, &t.Service, &t.Agent,
			&t.AgentID, &t.AgentType, &t.App, &t.Name, &t.SessionID, &t.UserID, &t.StartMs,
			&t.EndMs, &t.DurationMs, &t.SpanCount, &t.ErrorCount, &t.InputTokens,
			&t.OutputTokens, &t.CostUSD, &status, &models, &tools); err != nil {
			return nil, fmt.Errorf("doris: scan traces for eval: %w", err)
		}
		t.Status = model.Status(status)
		t.Models = splitList(models)
		t.Tools = splitList(tools)
		out = append(out, t)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// Prompt usage
// ---------------------------------------------------------------------------

// PromptUsage 聚合 prompt 维度的流量。版本号只存在明细里（metrics_1m 的
// `prompt` 列只有名字，没有 prompt_version），用聚合表会让页面上出现一个
// Version="" 的“未注册版本”，所以按 SQLite 的口径读 spans 明细，窗口同样
// 收窄到 24 小时，避免长窗口扫明细。
func (d *DB) PromptUsage(ctx context.Context, f store.Filter) ([]store.PromptUsageRow, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	f = clampDetailWindow(f, 24*3600_000)
	w, args := d.whereSpans(f)
	q := "SELECT `prompt_name`,`prompt_version`,COUNT(*), " +
		"COALESCE(SUM(CASE WHEN `status` = 'error' THEN 1 ELSE 0 END),0), " +
		"COALESCE(AVG(`duration_ms`),0), COALESCE(SUM(`cost_usd`),0), " +
		"COALESCE(SUM(`input_tokens` + `output_tokens`),0) FROM `spans` " +
		"WHERE `prompt_name` <> '' AND " + w +
		" GROUP BY `prompt_name`,`prompt_version` ORDER BY COUNT(*) DESC LIMIT 200"
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: prompt usage: %w", err)
	}
	defer rows.Close()
	out := make([]store.PromptUsageRow, 0, 32)
	for rows.Next() {
		var r store.PromptUsageRow
		if err := rows.Scan(&r.Name, &r.Version, &r.Count, &r.Errors, &r.AvgMs,
			&r.CostUSD, &r.Tokens); err != nil {
			return nil, fmt.Errorf("doris: scan prompt usage: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
