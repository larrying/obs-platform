package clickhouse

import (
	"context"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func (d *DB) SaveEvalRun(ctx context.Context, r *store.EvalRun) error {
	row := map[string]any{
		"id": r.ID, "tenant": r.Tenant, "evaluator": r.Evaluator, "target": r.Target,
		"status": r.Status, "total": r.Total, "passed": r.Passed, "avg_score": r.AvgScore,
		"config": r.Config, "started_ms": r.StartedMs, "finished_ms": r.FinishedMs,
		"updated_ms": time.Now().UnixMilli(),
	}
	return d.insertRows(ctx, "eval_runs",
		"id,tenant,evaluator,target,status,total,passed,avg_score,config,started_ms,finished_ms,updated_ms",
		[]any{row})
}

func (d *DB) EvalRuns(ctx context.Context, limit int) ([]store.EvalRun, error) {
	if limit <= 0 {
		limit = 50
	}
	b := &q{}
	b.write("SELECT id, tenant, evaluator, target, status, total, passed, avg_score, config," +
		" started_ms, finished_ms FROM eval_runs FINAL ORDER BY started_ms DESC LIMIT " + b.i(int64(limit)))
	var out []store.EvalRun
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.EvalRun{
			ID: rawString(row, "id"), Tenant: rawString(row, "tenant"),
			Evaluator: rawString(row, "evaluator"), Target: rawString(row, "target"),
			Status: rawString(row, "status"), Total: rawInt(row, "total"), Passed: rawInt(row, "passed"),
			AvgScore: rawFloat(row, "avg_score"), Config: rawString(row, "config"),
			StartedMs: rawInt(row, "started_ms"), FinishedMs: rawInt(row, "finished_ms"),
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) SaveEvalScores(ctx context.Context, list []store.EvalScore) error {
	if len(list) == 0 {
		return nil
	}
	rows := make([]any, 0, len(list))
	for _, s := range list {
		ts := s.TsMs
		if ts == 0 {
			ts = time.Now().UnixMilli()
		}
		rows = append(rows, map[string]any{
			"run_id": s.RunID, "trace_id": s.TraceID, "span_id": s.SpanID,
			"evaluator": s.Evaluator, "score": s.Score, "label": s.Label,
			"reasoning": s.Reasoning, "source": s.Source, "ts_ms": ts,
			"threshold": s.Threshold, "service": s.Service, "agent": s.Agent,
			"model": s.Model, "prompt_version": s.PromptVersion,
			"app": s.App, "system": s.System,
		})
	}
	return d.insertRows(ctx, "eval_scores",
		"run_id,trace_id,span_id,evaluator,score,label,reasoning,source,ts_ms,"+
			"threshold,service,agent,model,prompt_version,app,system", rows)
}

func (d *DB) ScoresForTrace(ctx context.Context, traceID string) ([]store.EvalScore, error) {
	b := &q{}
	b.write("SELECT run_id, trace_id, span_id, evaluator, score, label, reasoning, source, ts_ms," +
		" threshold, service, agent, model, prompt_version, app, system" +
		" FROM eval_scores WHERE trace_id = " + b.s(traceID) + " ORDER BY ts_ms DESC LIMIT 100")
	return d.scanScores(ctx, b)
}

// EvalScoreByID has no ClickHouse equivalent: obs.eval_scores is a MergeTree
// keyed by evaluator+ts_ms with no id column, so a row cannot be addressed by id
// there. DeleteEvalScore takes the score's identity instead.
func (d *DB) EvalScoreByID(ctx context.Context, id int64) (*store.EvalScore, error) {
	return nil, store.ErrEvalScoreNoID
}

// DeleteEvalScore removes the row matching the score's identity instead of an id
// (ClickHouse has none). Synchronous mutation: the caller re-reads right after,
// and an async delete would still show the score and look like a failed DELETE.
func (d *DB) DeleteEvalScore(ctx context.Context, s store.EvalScore) error {
	b := &q{}
	sql := "ALTER TABLE obs.eval_scores DELETE WHERE trace_id = " + b.s(s.TraceID) +
		" AND span_id = " + b.s(s.SpanID) + " AND evaluator = " + b.s(s.Evaluator) +
		" AND ts_ms = " + b.i(s.TsMs) + " AND source = 'human' SETTINGS mutations_sync=1"
	_, err := d.post(ctx, sql, b.argsList())
	return err
}

func (d *DB) RecentScores(ctx context.Context, limit int) ([]store.EvalScore, error) {
	if limit <= 0 {
		limit = 50
	}
	b := &q{}
	b.write("SELECT run_id, trace_id, span_id, evaluator, score, label, reasoning, source, ts_ms" +
		" FROM eval_scores ORDER BY ts_ms DESC LIMIT " + b.i(int64(limit)))
	return d.scanScores(ctx, b)
}

func (d *DB) scanScores(ctx context.Context, b *q) ([]store.EvalScore, error) {
	var out []store.EvalScore
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.EvalScore{
			RunID: rawString(row, "run_id"), TraceID: rawString(row, "trace_id"),
			SpanID: rawString(row, "span_id"), Evaluator: rawString(row, "evaluator"),
			Score: rawFloat(row, "score"), Label: rawString(row, "label"),
			Reasoning: rawString(row, "reasoning"), Source: rawString(row, "source"),
			TsMs:      rawInt(row, "ts_ms"),
			Threshold: rawFloat(row, "threshold"), Service: rawString(row, "service"),
			Agent: rawString(row, "agent"), Model: rawString(row, "model"),
			PromptVersion: rawString(row, "prompt_version"), App: rawString(row, "app"),
			System: rawString(row, "system"),
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) EvalStats(ctx context.Context, fromMs int64, system string) ([]store.EvalEvaluatorStat, error) {
	b := &q{}
	b.write("SELECT evaluator, count() AS c, countIf(score >= 0.7) AS p, avg(score) AS a, max(ts_ms) AS last" +
		" FROM eval_scores WHERE ts_ms >= " + b.i(fromMs) + " GROUP BY evaluator ORDER BY c DESC")
	var out []store.EvalEvaluatorStat
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.EvalEvaluatorStat{
			Evaluator: rawString(row, "evaluator"), Count: rawInt(row, "c"),
			Passed: rawInt(row, "p"), AvgScore: rawFloat(row, "a"), LastMs: rawInt(row, "last"),
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) TracesForEval(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error) {
	return d.tracesForEval(ctx, evaluator, fromMs, limit, "DESC")
}

// TracesForEvalFresh 在 ClickHouse 上退化为“最新优先”（没有 Join 计数排序，
// 排序代价比 SQLite 高）。积压由 TracesForEvalOldest 负责，仍不会饿死。
func (d *DB) TracesForEvalFresh(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error) {
	return d.tracesForEval(ctx, evaluator, fromMs, limit, "DESC")
}

// TracesForEvalOldest 取最久未评分的链路，用于清积压（见 store 接口注释）。
func (d *DB) TracesForEvalOldest(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error) {
	return d.tracesForEval(ctx, evaluator, fromMs, limit, "ASC")
}

func (d *DB) tracesForEval(ctx context.Context, evaluator string, fromMs int64, limit int, dir string) ([]model.TraceSummary, error) {
	if limit <= 0 {
		limit = 20
	}
	b := &q{}
	b.write("SELECT trace_id, argMin(service, start_ms) AS service, argMin(agent, start_ms) AS agent," +
		" argMin(app, start_ms) AS app, argMin(system, start_ms) AS system," +
		" argMin(model, start_ms) AS model_one, argMin(prompt_version, start_ms) AS pv_one," +
		" argMin(name, start_ms) AS name, argMin(session_id, start_ms) AS session_id," +
		" argMin(user_id, start_ms) AS user_id, argMin(tenant, start_ms) AS tenant, argMin(env, start_ms) AS env," +
		" min(start_ms) AS first_ms, max(end_ms) AS last_ms, count() AS span_count," +
		" sum(if(status = 'error', 1, 0)) AS error_count, sum(input_tokens) AS in_tok," +
		" sum(output_tokens) AS out_tok, sum(cost_usd) AS cost, groupUniqArray(model) AS models," +
		" groupUniqArray(tool_name) AS tools FROM spans WHERE start_ms >= " + b.i(fromMs) +
		" AND trace_id NOT IN (SELECT trace_id FROM eval_scores WHERE evaluator = " + b.s(evaluator) + ")" +
		" GROUP BY trace_id ORDER BY first_ms " + dir + " LIMIT " + b.i(int64(limit)))
	var out []model.TraceSummary
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		t := model.TraceSummary{
			TraceID: rawString(row, "trace_id"), Service: rawString(row, "service"),
			Agent: rawString(row, "agent"), Name: rawString(row, "name"),
			SessionID: rawString(row, "session_id"), UserID: rawString(row, "user_id"),
			Tenant: rawString(row, "tenant"), Env: rawString(row, "env"),
			System: rawString(row, "system"), App: rawString(row, "app"),
			StartMs: rawInt(row, "first_ms"), EndMs: rawInt(row, "last_ms"),
			SpanCount: rawInt(row, "span_count"), ErrorCount: rawInt(row, "error_count"),
			InputTokens: rawInt(row, "in_tok"), OutputTokens: rawInt(row, "out_tok"),
			CostUSD: rawFloat(row, "cost"), Models: nonEmpty(rawStrings(row, "models")),
			Tools: nonEmpty(rawStrings(row, "tools")),
		}
		t.DurationMs = t.EndMs - t.StartMs
		if t.Models == nil {
			if m := rawString(row, "model"); m != "" {
				t.Models = []string{m}
			}
		}
		out = append(out, t)
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) TopErrors(ctx context.Context, f store.Filter, limit int) ([]store.ErrorGroup, error) {
	if limit <= 0 || limit > 50 {
		limit = 10
	}
	b := &q{}
	b.write("SELECT if(error_type = '', '(unknown)', error_type) AS t," +
		" substring(if(error_msg = '', '(no message)', error_msg), 1, 80) AS m," +
		" count() AS c, min(start_ms) AS first, max(start_ms) AS last," +
		" argMin(trace_id, start_ms) AS tid, service AS svc, any(tool_name) AS tool," +
		" sum(cost_usd) AS cost FROM spans WHERE status = 'error'")
	d.where(b, f, true)
	// 错误归属到具体服务（any(service) 会把同错误跨服务的归属吞成一行）
	b.write(" GROUP BY t, m, service ORDER BY c DESC LIMIT " + b.i(int64(limit)))
	var out []store.ErrorGroup
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.ErrorGroup{
			Type: rawString(row, "t"), Message: rawString(row, "m"), Count: rawInt(row, "c"),
			FirstMs: rawInt(row, "first"), LastMs: rawInt(row, "last"), TraceID: rawString(row, "tid"),
			Service: rawString(row, "svc"), Tool: rawString(row, "tool"), CostUSD: rawFloat(row, "cost"),
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) SpansByTraceIDs(ctx context.Context, ids []string) ([]*model.Span, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	b := &q{}
	b.write("SELECT tenant, env, trace_id, span_id, parent_id, session_id, user_id, service, agent," +
		" name, kind, span_kind, start_ms, end_ms, duration_ms, status, error_type, error_msg, gen_ai_system," +
		" model, input_tokens, output_tokens, cost_usd, finish_reason, tool_name, prompt_name," +
		" prompt_version, retry_count, cache_hit, attrs, input_preview, output_preview, events" +
		" FROM spans FINAL WHERE trace_id IN (")
	parts := make([]string, len(ids))
	for i, id := range ids {
		parts[i] = b.s(id)
	}
	b.write(strings.Join(parts, ",") + ") ORDER BY trace_id, start_ms LIMIT 20000")
	var out []*model.Span
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		s := &model.Span{
			Tenant: rawString(row, "tenant"), Env: rawString(row, "env"),
			System: rawString(row, "system"), App: rawString(row, "app"),
			TraceID: rawString(row, "trace_id"), SpanID: rawString(row, "span_id"),
			ParentID: rawString(row, "parent_id"), SessionID: rawString(row, "session_id"),
			UserID: rawString(row, "user_id"), Service: rawString(row, "service"),
			Agent: rawString(row, "agent"), Name: rawString(row, "name"),
			Kind:     model.SpanKind(rawString(row, "kind")),
			SpanKind: rawString(row, "span_kind"),
			StartMs:  rawInt(row, "start_ms"), EndMs: rawInt(row, "end_ms"),
			DurationMs: rawInt(row, "duration_ms"), Status: model.Status(rawString(row, "status")),
			GenAISystem: rawString(row, "gen_ai_system"), Model: rawString(row, "model"),
			InputTokens: rawInt(row, "input_tokens"), OutputTokens: rawInt(row, "output_tokens"),
			CostUSD: rawFloat(row, "cost_usd"), ToolName: rawString(row, "tool_name"),
			FinishReason: rawString(row, "finish_reason"),
		}
		out = append(out, s)
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) Edges(ctx context.Context, f store.Filter) ([]store.Edge, error) {
	out := make([]store.Edge, 0, 32)
	// Tools: spans are the only place that has (service, tool) pairs.
	tb := &q{}
	tb.write("SELECT service AS s, tool_name AS t, count() AS c, countIf(status='error') AS e, sum(cost_usd) AS cost" +
		" FROM spans WHERE kind='tool' AND tool_name <> '' AND start_ms >= " + tb.i(f.FromMs) +
		" AND start_ms <= " + tb.i(f.ToMs))
	if f.Tenant != "" {
		tb.write(" AND tenant = " + tb.s(f.Tenant))
	}
	tb.write(" GROUP BY s, t ORDER BY c DESC LIMIT 200")
	if err := d.queryJSON(ctx, tb.String(), tb.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.Edge{Kind: "tool", From: rawString(row, "s"), To: rawString(row, "t"),
			Count: rawInt(row, "c"), Errors: rawInt(row, "e"), Cost: rawFloat(row, "cost")})
		return nil
	}); err != nil {
		return nil, err
	}
	// Models: rollups already have (service, model).
	mb := &q{}
	mb.write("SELECT service AS s, model AS t, sum(cnt) AS c, sum(errors) AS e, sum(cost) AS cost" +
		" FROM metrics_1m WHERE kind='llm' AND model <> '' AND bucket >= " + bucketMin(mb, f.FromMs) +
		" AND bucket <= " + bucketMin(mb, f.ToMs))
	if f.Tenant != "" {
		mb.write(" AND tenant = " + mb.s(f.Tenant))
	}
	mb.write(" GROUP BY s, t ORDER BY c DESC LIMIT 200")
	if err := d.queryJSON(ctx, mb.String(), mb.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.Edge{Kind: "model", From: rawString(row, "s"), To: rawString(row, "t"),
			Count: rawInt(row, "c"), Errors: rawInt(row, "e"), Cost: rawFloat(row, "cost")})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

// EvalScores lists scores for one evaluator (ClickHouse).
func (d *DB) EvalScores(ctx context.Context, evaluator string, failedOnly bool, fromMs, toMs int64, limit int, app, system, service string) ([]store.EvalScore, error) {
	if limit <= 0 {
		limit = 100
	}
	if limit > 500 {
		limit = 500
	}
	b := &q{}
	b.write("SELECT run_id, trace_id, span_id, evaluator, score, label, reasoning, source, ts_ms," +
		" threshold, service, agent, model, prompt_version, app, system FROM obs.eval_scores")
	var where []string
	if fromMs > 0 {
		where = append(where, "ts_ms >= "+b.i(fromMs))
	}
	if toMs > fromMs {
		where = append(where, "ts_ms < "+b.i(toMs))
	}
	if evaluator != "" {
		where = append(where, "evaluator = "+b.s(evaluator))
	}
	if failedOnly {
		where = append(where, "score < 0.7")
	}
	if app != "" {
		where = append(where, "app = "+b.s(app))
	}
	if system != "" && system != "-" {
		where = append(where, "system = "+b.s(system))
	}
	if len(where) > 0 {
		b.write(" WHERE " + strings.Join(where, " AND "))
	}
	b.write(" ORDER BY ts_ms DESC LIMIT " + b.i(int64(limit)))
	return d.scanScores(ctx, b)
}

// EvalSeries buckets evaluation scores over time (ClickHouse).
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
// line) on ClickHouse. intDiv is the dialect's floor bucket: toStartOfInterval
// only accepts time units, not an arbitrary step in milliseconds. groupBy=model|
// prompt_version|app|system splits the same buckets by that attribution column
// (empty values → "(unknown)" instead of disappearing from the chart).
func (d *DB) EvalSeriesByGroup(ctx context.Context, fromMs, toMs, stepMs int64, groupBy string) ([]store.EvalGroupPoint, error) {
	if stepMs < 60000 {
		stepMs = 60000
	}
	col, ok := store.EvalGroupColumn(groupBy)
	if !ok {
		col = "evaluator"
	}
	b := &q{}
	b.write("SELECT intDiv(ts_ms, " + b.i(stepMs) + ") * " + b.i(stepMs) + " AS b," +
		" if(empty(" + col + "), '(unknown)', " + col + ") AS k," +
		" count() AS c, countIf(score >= ifNull(nullIf(threshold, 0), 0.7)) AS p, sum(score) AS s" +
		" FROM obs.eval_scores WHERE ts_ms >= " + b.i(fromMs) + " AND ts_ms < " + b.i(toMs) +
		" GROUP BY b, k ORDER BY b")
	var raw []store.EvalGroupRow
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		raw = append(raw, store.EvalGroupRow{
			TsMs: rawInt(row, "b"), Key: rawString(row, "k"),
			Count: rawInt(row, "c"), Passed: rawInt(row, "p"), Sum: rawFloat(row, "s"),
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return store.MergeEvalGroups(raw, groupBy), nil
}

// ScoresForTraces is a best-effort batch read on ClickHouse.
func (d *DB) ScoresForTraces(ctx context.Context, traceIDs []string) ([]store.EvalScore, error) {
	if len(traceIDs) == 0 {
		return nil, nil
	}
	var out []store.EvalScore
	for _, id := range traceIDs {
		if sc, err := d.ScoresForTrace(ctx, id); err == nil {
			out = append(out, sc...)
		}
	}
	return out, nil
}

// EvalScoresCount counts scores in a window (ClickHouse).
func (d *DB) EvalScoresCount(ctx context.Context, fromMs, toMs int64, app, system, service string) (int64, error) {
	b := &q{}
	b.write("SELECT count() AS c FROM obs.eval_scores WHERE 1=1")
	if fromMs > 0 {
		b.write(" AND ts_ms >= " + b.i(fromMs))
	}
	if toMs > fromMs {
		b.write(" AND ts_ms < " + b.i(toMs))
	}
	if app != "" {
		b.write(" AND app = " + b.s(app))
	}
	if system != "" && system != "-" {
		b.write(" AND system = " + b.s(system))
	}
	var n int64
	err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		n = rawInt(row, "c")
		return nil
	})
	return n, err
}
