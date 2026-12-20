package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func (d *DB) SaveEvalRun(ctx context.Context, r *store.EvalRun) error {
	_, err := d.w.ExecContext(ctx, `INSERT INTO eval_runs
		(id, tenant, evaluator, target, status, total, passed, avg_score, config, started_ms, finished_ms)
		VALUES (?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET status=excluded.status, total=excluded.total,
		 passed=excluded.passed, avg_score=excluded.avg_score, finished_ms=excluded.finished_ms`,
		r.ID, r.Tenant, r.Evaluator, r.Target, r.Status, r.Total, r.Passed, r.AvgScore,
		r.Config, r.StartedMs, r.FinishedMs)
	return err
}

func (d *DB) EvalRuns(ctx context.Context, limit int) ([]store.EvalRun, error) {
	if limit <= 0 {
		limit = 50
	}
	rows, err := d.r.QueryContext(ctx, `SELECT id, tenant, evaluator, target, status, total, passed,
		avg_score, config, started_ms, finished_ms FROM eval_runs ORDER BY started_ms DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.EvalRun
	for rows.Next() {
		var r store.EvalRun
		if err := rows.Scan(&r.ID, &r.Tenant, &r.Evaluator, &r.Target, &r.Status, &r.Total,
			&r.Passed, &r.AvgScore, &r.Config, &r.StartedMs, &r.FinishedMs); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

func (d *DB) SaveEvalScores(ctx context.Context, list []store.EvalScore) error {
	if len(list) == 0 {
		return nil
	}
	tx, err := d.w.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	st, err := tx.PrepareContext(ctx, `INSERT INTO eval_scores
		(run_id, trace_id, span_id, evaluator, score, label, reasoning, source, ts_ms,
		 threshold, service, agent, model, prompt_version, app, namespace)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
	if err != nil {
		return err
	}
	defer st.Close()
	for _, s := range list {
		if s.TsMs == 0 {
			s.TsMs = time.Now().UnixMilli()
		}
		th := s.Threshold
		if th <= 0 {
			th = 0.7
		}
		if _, err := st.ExecContext(ctx, s.RunID, s.TraceID, s.SpanID, s.Evaluator,
			s.Score, s.Label, s.Reasoning, s.Source, s.TsMs,
			th, s.Service, s.Agent, s.Model, s.PromptVersion, s.App, s.Namespace); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// TraceScore 是链路级别的评分摘要（avg/n/passed）。
type TraceScore struct {
	N      int64   `json:"n"`
	Avg    float64 `json:"avg"`
	Passed int64   `json:"passed"`
}

// ScoreSummaryForTraces 批量取每条链路的评分摘要，给链路表的「评分」列用。
// 一次 IN 查询（≤500 个 id）；没有评分的链路不出现在 map 里（不要用 0 冒充「评了 0 分」）。
func (d *DB) ScoreSummaryForTraces(ctx context.Context, traceIDs []string) (map[string]TraceScore, error) {
	out := map[string]TraceScore{}
	if len(traceIDs) == 0 {
		return out, nil
	}
	ph := ""
	args := make([]any, 0, len(traceIDs))
	for i, id := range traceIDs {
		if i > 0 {
			ph += ","
		}
		ph += "?"
		args = append(args, id)
	}
	q := `SELECT trace_id, COUNT(*), AVG(score),
		SUM(CASE WHEN label='pass' OR score >= 0.5 THEN 1 ELSE 0 END)
		FROM eval_scores WHERE trace_id IN (` + ph + `) GROUP BY trace_id`
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var id string
		var v TraceScore
		if err := rows.Scan(&id, &v.N, &v.Avg, &v.Passed); err != nil {
			return nil, err
		}
		out[id] = v
	}
	return out, rows.Err()
}

func (d *DB) ScoresForTrace(ctx context.Context, traceID string) ([]store.EvalScore, error) {
	// 归因列必须一起选：UI 的分数表要显示 service/agent/model/prompt_version。
	rows, err := d.r.QueryContext(ctx, `SELECT id, run_id, trace_id, span_id, evaluator, score,
		label, reasoning, source, ts_ms, COALESCE(NULLIF(threshold,0),0.7),
		COALESCE(service,''), COALESCE(agent,''), COALESCE(model,''), COALESCE(prompt_version,'')
		FROM eval_scores WHERE trace_id = ? ORDER BY ts_ms DESC`, traceID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.EvalScore
	for rows.Next() {
		var s store.EvalScore
		if err := rows.Scan(&s.ID, &s.RunID, &s.TraceID, &s.SpanID, &s.Evaluator, &s.Score,
			&s.Label, &s.Reasoning, &s.Source, &s.TsMs, &s.Threshold, &s.Service,
			&s.Agent, &s.Model, &s.PromptVersion); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// EvalScoreByID loads one score by its row id (manual-score DELETE needs the
// row's source and trace before removing it).
func (d *DB) EvalScoreByID(ctx context.Context, id int64) (*store.EvalScore, error) {
	var s store.EvalScore
	err := d.r.QueryRowContext(ctx, `SELECT id, run_id, trace_id, span_id, evaluator, score,
		label, reasoning, source, ts_ms, COALESCE(NULLIF(threshold,0),0.7),
		COALESCE(service,''), COALESCE(agent,''), COALESCE(model,''), COALESCE(prompt_version,''),
		COALESCE(app,''), COALESCE(namespace,'')
		FROM eval_scores WHERE id = ?`, id).Scan(&s.ID, &s.RunID, &s.TraceID, &s.SpanID,
		&s.Evaluator, &s.Score, &s.Label, &s.Reasoning, &s.Source, &s.TsMs, &s.Threshold,
		&s.Service, &s.Agent, &s.Model, &s.PromptVersion, &s.App, &s.Namespace)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &s, nil
}

// DeleteEvalScore removes one score row. The source='human' guard is repeated in
// SQL: a single mis-checked handler must not be able to drop a rule/judge score.
func (d *DB) DeleteEvalScore(ctx context.Context, s store.EvalScore) error {
	_, err := d.w.ExecContext(ctx, `DELETE FROM eval_scores WHERE id = ? AND source = 'human'`, s.ID)
	return err
}

// EvalStats aggregates per evaluator over a window.
func (d *DB) EvalStats(ctx context.Context, fromMs int64, namespace string) ([]store.EvalEvaluatorStat, error) {
	q := `SELECT evaluator, COUNT(*),
		SUM(CASE WHEN score >= threshold THEN 1 ELSE 0 END), AVG(score), MAX(ts_ms)
		FROM eval_scores WHERE ts_ms >= ?`
	args := []any{fromMs}
	if namespace != "" {
		q += " AND COALESCE(NULLIF(namespace,''),'') = ?"
		args = append(args, namespace)
	}
	q += " GROUP BY evaluator ORDER BY COUNT(*) DESC"
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.EvalEvaluatorStat
	for rows.Next() {
		var s store.EvalEvaluatorStat
		if err := rows.Scan(&s.Evaluator, &s.Count, &s.Passed, &s.AvgScore, &s.LastMs); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func (d *DB) RecentScores(ctx context.Context, limit int) ([]store.EvalScore, error) {
	if limit <= 0 {
		limit = 50
	}
	// 归因列必须一起查出来：之前 SELECT 漏了 threshold/service/agent/model/prompt_version，
	// 评分记录页因此永远显示“—”，看着像没写入。
	rows, err := d.r.QueryContext(ctx, `SELECT id, run_id, trace_id, span_id, evaluator, score,
		label, reasoning, source, ts_ms, COALESCE(NULLIF(threshold,0),0.7), COALESCE(service,''),
		COALESCE(agent,''), COALESCE(model,''), COALESCE(prompt_version,'')
		FROM eval_scores ORDER BY ts_ms DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.EvalScore
	for rows.Next() {
		var s store.EvalScore
		if err := rows.Scan(&s.ID, &s.RunID, &s.TraceID, &s.SpanID, &s.Evaluator, &s.Score,
			&s.Label, &s.Reasoning, &s.Source, &s.TsMs, &s.Threshold, &s.Service,
			&s.Agent, &s.Model, &s.PromptVersion); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func (d *DB) TracesForEval(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error) {
	return d.tracesForEval(ctx, evaluator, fromMs, limit, "DESC")
}

// TracesForEvalOldest 取最久未评分的链路，用于清积压。
func (d *DB) TracesForEvalOldest(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error) {
	return d.tracesForEval(ctx, evaluator, fromMs, limit, "ASC")
}

// TracesForEvalFresh 负责“刚发进来的数据”：窗口内的链路按时间倒序取。
// 与积压（TracesForEvalOldest，升序）配合，两头都不会饿死。
func (d *DB) TracesForEvalFresh(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error) {
	return d.tracesForEval(ctx, evaluator, fromMs, limit, "DESC")
}

func (d *DB) tracesForEval(ctx context.Context, evaluator string, fromMs int64, limit int, dir string) ([]model.TraceSummary, error) {
	if limit <= 0 {
		limit = 20
	}
	rows, err := d.r.QueryContext(ctx, `SELECT t.tenant, t.env, t.namespace, t.trace_id, t.service, t.agent, t.name,
		t.session_id, t.user_id, t.start_ms, t.end_ms, t.duration_ms, t.span_count, t.error_count,
		t.input_tokens, t.output_tokens, t.cost_usd, t.status, t.models, t.tools, t.app
		FROM traces t
		LEFT JOIN eval_scores s ON s.trace_id = t.trace_id AND s.evaluator = ?
		WHERE t.start_ms >= ? AND s.id IS NULL
		ORDER BY t.start_ms `+dir+` LIMIT ?`, evaluator, fromMs, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	return scanEvalTraces(rows)
}

func scanEvalTraces(rows interface {
	Next() bool
	Scan(dest ...any) error
	Err() error
}) ([]model.TraceSummary, error) {
	var out []model.TraceSummary
	for rows.Next() {
		var t model.TraceSummary
		var models, tools string
		if err := rows.Scan(&t.Tenant, &t.Env, &t.Namespace, &t.TraceID, &t.Service, &t.Agent, &t.Name,
			&t.SessionID, &t.UserID, &t.StartMs, &t.EndMs, &t.DurationMs, &t.SpanCount,
			&t.ErrorCount, &t.InputTokens, &t.OutputTokens, &t.CostUSD, &t.Status, &models, &tools, &t.App); err != nil {
			return nil, err
		}
		t.Models = splitNonEmpty(models)
		t.Tools = splitNonEmpty(tools)
		out = append(out, t)
	}
	return out, rows.Err()
}

// TopErrors groups failures by type + message prefix.
func (d *DB) TopErrors(ctx context.Context, f store.Filter, limit int) ([]store.ErrorGroup, error) {
	if limit <= 0 || limit > 50 {
		limit = 10
	}
	f.Status = ""
	// Fast path: pre-aggregated error minutes. Falls back to raw spans when the
	// filter cannot be expressed on the rollup or coverage is incomplete.
	if canRollup(f) && d.errorRollupCovers(ctx, f.ToMs) {
		return d.topErrorsRollup(ctx, f, limit)
	}
	w, args := whereSpans(f)
	q := `SELECT COALESCE(NULLIF(error_type,''),'(unknown)') AS t,
		substr(COALESCE(NULLIF(error_msg,''),'(no message)'),1,80) AS m,
		COUNT(*) AS c, MIN(start_ms) AS first, MAX(start_ms) AS last,
		MIN(trace_id) AS tid, MAX(service) AS svc, MAX(tool_name) AS tool, SUM(cost_usd) AS cost
		FROM spans WHERE status='error' AND ` + w + `
		GROUP BY t, m, service ORDER BY c DESC LIMIT ?`
	rows, err := d.r.QueryContext(ctx, q, append(args, limit)...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.ErrorGroup
	for rows.Next() {
		var g store.ErrorGroup
		if err := rows.Scan(&g.Type, &g.Message, &g.Count, &g.FirstMs, &g.LastMs,
			&g.TraceID, &g.Service, &g.Tool, &g.CostUSD); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

func (d *DB) topErrorsRollup(ctx context.Context, f store.Filter, limit int) ([]store.ErrorGroup, error) {
	var cond []string
	var args []any
	cond = append(cond, "bucket_ms >= ?", "bucket_ms < ?")
	args = append(args, floorMinute(f.FromMs), f.ToMs)
	if f.Tenant != "" {
		cond = append(cond, "tenant = ?")
		args = append(args, f.Tenant)
	}
	if f.Service != "" {
		cond = append(cond, "service = ?")
		args = append(args, f.Service)
	}
	if f.Tool != "" {
		cond = append(cond, "tool = ?")
		args = append(args, f.Tool)
	}
	q := `SELECT error_type AS t, error_msg AS m, SUM(cnt) AS c,
		MIN(first_ms) AS first, MAX(last_ms) AS last,
		MIN(sample_trace) AS tid, MAX(service) AS svc, MAX(tool) AS tool, SUM(cost) AS cost
		FROM error_1m WHERE ` + strings.Join(cond, " AND ") + `
		GROUP BY t, m, service ORDER BY c DESC LIMIT ?`
	args = append(args, limit)
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.ErrorGroup
	for rows.Next() {
		var g store.ErrorGroup
		if err := rows.Scan(&g.Type, &g.Message, &g.Count, &g.FirstMs, &g.LastMs,
			&g.TraceID, &g.Service, &g.Tool, &g.CostUSD); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// SpansByTraceIDs loads all spans for the given traces.
func (d *DB) SpansByTraceIDs(ctx context.Context, ids []string) ([]*model.Span, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	ph := make([]string, len(ids))
	args := make([]any, len(ids))
	for i, id := range ids {
		ph[i] = "?"
		args[i] = id
	}
	q := `SELECT tenant, env, namespace, trace_id, span_id, parent_id, session_id, user_id, service, agent,
		name, kind, span_kind, start_ms, end_ms, duration_ms, status, error_type, error_msg, gen_ai_system,
		model, input_tokens, output_tokens, cost_usd, finish_reason, tool_name, prompt_name,
		prompt_version, retry_count, cache_hit, attrs, input_preview, output_preview, events
		FROM spans WHERE trace_id IN (` + strings.Join(ph, ",") + `) ORDER BY trace_id, start_ms`
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []*model.Span
	for rows.Next() {
		s := &model.Span{}
		var attrs, events string
		var cacheHit int
		if err := rows.Scan(&s.Tenant, &s.Env, &s.Namespace, &s.TraceID, &s.SpanID, &s.ParentID, &s.SessionID,
			&s.UserID, &s.Service, &s.Agent, &s.Name, &s.Kind, &s.SpanKind, &s.StartMs, &s.EndMs,
			&s.DurationMs, &s.Status, &s.ErrorType, &s.ErrorMsg, &s.GenAISystem, &s.Model,
			&s.InputTokens, &s.OutputTokens, &s.CostUSD, &s.FinishReason, &s.ToolName,
			&s.PromptName, &s.PromptVersion, &s.RetryCount, &cacheHit, &attrs,
			&s.InputPreview, &s.OutputPreview, &events); err != nil {
			return nil, err
		}
		s.CacheHit = cacheHit == 1
		_ = json.Unmarshal([]byte(attrs), &s.Attrs)
		_ = json.Unmarshal([]byte(events), &s.Events)
		out = append(out, s)
	}
	return out, rows.Err()
}

// Edges returns service->tool and service->model relationships.
func (d *DB) Edges(ctx context.Context, f store.Filter) ([]store.Edge, error) {
	if canRollup(f) && d.hasRollup(ctx, f.FromMs, f.ToMs) {
		if edges, err := d.edgesRollup(ctx, f); err == nil && len(edges) > 0 {
			return edges, nil
		}
	}
	w, args := whereSpans(f)
	out := make([]store.Edge, 0, 32)
	for _, q := range []struct{ kind, toCol, cond string }{
		{"tool", "tool_name", "kind = 'tool' AND tool_name <> ''"},
		{"model", "model", "kind = 'llm' AND model <> ''"},
	} {
		sql := `SELECT service AS s, ` + q.toCol + ` AS t, COUNT(*) AS c,
			SUM(CASE WHEN status='error' THEN 1 ELSE 0 END) AS e, SUM(cost_usd) AS cost
			FROM spans WHERE ` + q.cond + ` AND ` + w + ` GROUP BY s, t ORDER BY c DESC LIMIT 200`
		rows, err := d.r.QueryContext(ctx, sql, args...)
		if err != nil {
			return nil, err
		}
		for rows.Next() {
			var e store.Edge
			e.Kind = q.kind
			if err := rows.Scan(&e.From, &e.To, &e.Count, &e.Errors, &e.Cost); err != nil {
				rows.Close()
				return nil, err
			}
			out = append(out, e)
		}
		rows.Close()
	}
	return out, nil
}

// edgesRollup reads the pre-aggregated service → tool/model edges.
func (d *DB) edgesRollup(ctx context.Context, f store.Filter) ([]store.Edge, error) {
	c := []string{"bucket_ms >= ?", "bucket_ms < ?"}
	a := []any{floorMinute(f.FromMs), floorMinute(f.ToMs)}
	if f.Tenant != "" {
		c = append(c, "tenant = ?")
		a = append(a, f.Tenant)
	}
	if f.Service != "" {
		c = append(c, "service = ?")
		a = append(a, f.Service)
	}
	q := `SELECT service, kind, target, SUM(cnt), SUM(errors), SUM(cost)
		FROM edge_1m WHERE ` + strings.Join(c, " AND ") + `
		GROUP BY service, kind, target ORDER BY SUM(cnt) DESC LIMIT 200`
	rows, err := d.r.QueryContext(ctx, q, a...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.Edge
	for rows.Next() {
		var e store.Edge
		var svc string
		if err := rows.Scan(&svc, &e.Kind, &e.To, &e.Count, &e.Errors, &e.Cost); err != nil {
			return nil, err
		}
		e.From = svc
		out = append(out, e)
	}
	return out, rows.Err()
}

// EvalScores lists scores for one evaluator (failedOnly = score < 0.7).
func (d *DB) EvalScores(ctx context.Context, evaluator string, failedOnly bool, fromMs, toMs int64, limit int, app, namespace, service string) ([]store.EvalScore, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	q := `SELECT run_id, trace_id, span_id, evaluator, score, label, reasoning, source, ts_ms,
		COALESCE(NULLIF(threshold,0),0.7), COALESCE(service,''), COALESCE(agent,''),
		COALESCE(model,''), COALESCE(prompt_version,''), COALESCE(app,''), COALESCE(namespace,'')
		FROM eval_scores WHERE 1=1`
	args := []any{}
	// 评估页按应用过滤（LLM 应用的评估通过率要能下钻到具体评分）
	if app != "" {
		q += " AND COALESCE(NULLIF(app,''),'') = ?"
		args = append(args, app)
	}
	if namespace != "" {
		q += " AND COALESCE(NULLIF(namespace,''),'') = ?"
		args = append(args, namespace)
	}
	// 服务筛选：评分行本身带 service 列（评估器写入时归因到链路服务）
	if service != "" {
		q += " AND COALESCE(NULLIF(service,''),'') = ?"
		args = append(args, service)
	}
	// 时间窗必须生效：之前忽略 from，页面显示的是“全库最新 100 条”，
	// 和页面上选的时间窗对不上（用户看到 100 条，实际窗口内 120 条）。
	if fromMs > 0 {
		q += " AND ts_ms >= ?"
		args = append(args, fromMs)
	}
	// 上界也要生效：只看 from 时，选“3 天前的 10 分钟”仍会返回现在的评分。
	if toMs > fromMs {
		q += " AND ts_ms < ?"
		args = append(args, toMs)
	}
	if evaluator != "" {
		q += " AND evaluator = ?"
		args = append(args, evaluator)
	}
	if failedOnly {
		q += " AND score < COALESCE(NULLIF(threshold,0),0.7)"
	}
	q += " ORDER BY ts_ms DESC LIMIT ?"
	args = append(args, limit)
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.EvalScore
	for rows.Next() {
		var s store.EvalScore
		if err := rows.Scan(&s.RunID, &s.TraceID, &s.SpanID, &s.Evaluator, &s.Score, &s.Label,
			&s.Reasoning, &s.Source, &s.TsMs, &s.Threshold, &s.Service, &s.Agent, &s.Model, &s.PromptVersion, &s.App, &s.Namespace); err == nil {
			out = append(out, s)
		}
	}
	return out, rows.Err()
}

// EvalScoresCount 返回窗口内的评分条数（页面要能说“窗口内 120 条”，
// 而不是把默认 limit 100 当成总数）。
func (d *DB) EvalScoresCount(ctx context.Context, evaluator string, failedOnly bool, fromMs, toMs int64, app, namespace, service string) (int64, error) {
	q := "SELECT COUNT(*) FROM eval_scores WHERE 1=1"
	args := []any{}
	if app != "" {
		q += " AND COALESCE(NULLIF(app,''),'') = ?"
		args = append(args, app)
	}
	if namespace != "" {
		q += " AND COALESCE(NULLIF(namespace,''),'') = ?"
		args = append(args, namespace)
	}
	if service != "" {
		q += " AND COALESCE(NULLIF(service,''),'') = ?"
		args = append(args, service)
	}
	if fromMs > 0 {
		q += " AND ts_ms >= ?"
		args = append(args, fromMs)
	}
	if toMs > fromMs {
		q += " AND ts_ms < ?"
		args = append(args, toMs)
	}
	// 与 EvalScores 保持同一组过滤条件：否则 ?evaluator= / ?failed=1 时 total
	// 仍是未过滤的总数，前端「窗口内 N 条」和列表条数对不上。
	if evaluator != "" {
		q += " AND evaluator = ?"
		args = append(args, evaluator)
	}
	if failedOnly {
		q += " AND score < COALESCE(NULLIF(threshold,0),0.7)"
	}
	var n int64
	err := d.r.QueryRowContext(ctx, q, args...).Scan(&n)
	return n, err
}

// EvalSeries buckets evaluation scores into fixed-width time buckets so the
// evaluations page can plot a trend over the selected window instead of the
// last N runs (7 evaluators per minute meant the chart showed ~4 minutes).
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

// EvalSeriesByGroup buckets scores per evaluator (or into the single "all"
// line) so the trend can be broken down instead of collapsing every evaluator
// into one pass rate. A score passes at its own threshold: latency and PII do
// not share a cut-off. groupBy=model|prompt_version|app|namespace splits the same
// buckets by that attribution column instead (empty values → "(unknown)":
// scores written before the column existed must not vanish from the chart).
func (d *DB) EvalSeriesByGroup(ctx context.Context, fromMs, toMs, stepMs int64, groupBy string) ([]store.EvalGroupPoint, error) {
	if stepMs < 60000 {
		stepMs = 60000
	}
	col, ok := store.EvalGroupColumn(groupBy)
	if !ok {
		col = "evaluator"
	}
	q := `SELECT (ts_ms/?)*? AS b, COALESCE(NULLIF(` + col + `,''),'(unknown)') AS k, COUNT(*),
		SUM(CASE WHEN score >= COALESCE(NULLIF(threshold,0),0.7) THEN 1 ELSE 0 END), SUM(score)
		FROM eval_scores WHERE ts_ms >= ? AND ts_ms < ?
		GROUP BY b, k ORDER BY b`
	rows, err := d.r.QueryContext(ctx, q, stepMs, stepMs, fromMs, toMs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var raw []store.EvalGroupRow
	for rows.Next() {
		var r store.EvalGroupRow
		if err := rows.Scan(&r.TsMs, &r.Key, &r.Count, &r.Passed, &r.Sum); err == nil {
			raw = append(raw, r)
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	return store.MergeEvalGroups(raw, groupBy), nil
}

// ScoresForTraces batches the per-trace scores used by the session timeline.
func (d *DB) ScoresForTraces(ctx context.Context, traceIDs []string) ([]store.EvalScore, error) {
	if len(traceIDs) == 0 {
		return nil, nil
	}
	ph := make([]string, len(traceIDs))
	args := make([]any, len(traceIDs))
	for i, id := range traceIDs {
		ph[i] = "?"
		args[i] = id
	}
	q := `SELECT run_id, trace_id, span_id, evaluator, score, label, reasoning, source, ts_ms,
		COALESCE(NULLIF(threshold,0),0.7), COALESCE(service,''), COALESCE(agent,''),
		COALESCE(model,''), COALESCE(prompt_version,'')
		FROM eval_scores WHERE trace_id IN (` + strings.Join(ph, ",") + `) ORDER BY ts_ms DESC LIMIT 2000`
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.EvalScore
	for rows.Next() {
		var s store.EvalScore
		if err := rows.Scan(&s.RunID, &s.TraceID, &s.SpanID, &s.Evaluator, &s.Score, &s.Label,
			&s.Reasoning, &s.Source, &s.TsMs, &s.Threshold, &s.Service, &s.Agent, &s.Model, &s.PromptVersion); err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}
