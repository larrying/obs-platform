package sqlite

import (
	"context"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// The ai_token_spend table is created by schemaSQL (CREATE TABLE IF NOT
// EXISTS), which runs on every Open, so an existing database picks it up on
// the next start without an ALTER TABLE step.

func (d *DB) RecordAITokenSpend(ctx context.Context, s store.AITokenSpend) error {
	ts := s.TsMs
	if ts == 0 {
		ts = time.Now().UnixMilli()
	}
	_, err := d.w.ExecContext(ctx, `INSERT INTO ai_token_spend (ts_ms, caller, model, tokens_in, tokens_out)
		VALUES (?,?,?,?,?)`, ts, s.Caller, s.Model, s.TokensIn, s.TokensOut)
	return err
}

func (d *DB) AITokenSpendByCaller(ctx context.Context, fromMs, toMs int64) ([]store.AITokenSpendRow, error) {
	rows, err := d.r.QueryContext(ctx, `SELECT caller, model, COUNT(*),
		COALESCE(SUM(tokens_in),0), COALESCE(SUM(tokens_out),0)
		FROM ai_token_spend WHERE ts_ms >= ? AND ts_ms < ?
		GROUP BY caller, model ORDER BY caller, model`, fromMs, toMs)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.AITokenSpendRow
	for rows.Next() {
		var r store.AITokenSpendRow
		if err := rows.Scan(&r.Caller, &r.Model, &r.Calls, &r.TokensIn, &r.TokensOut); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// AIQualityStats aggregates the AI-semantic alert signals in one window.
// eval_scores carries no tenant column (the control plane scores by
// app/namespace/service), so only the scopes it has are applied there.
func (d *DB) AIQualityStats(ctx context.Context, f store.Filter) (store.AIQualityStats, error) {
	var out store.AIQualityStats

	q := `SELECT COUNT(*), COALESCE(SUM(CASE WHEN score >= COALESCE(NULLIF(threshold,0),0.7)
		THEN 1 ELSE 0 END),0) FROM eval_scores WHERE ts_ms >= ? AND ts_ms < ?`
	args := []any{f.FromMs, f.ToMs}
	if f.Service != "" {
		q += " AND service = ?"
		args = append(args, f.Service)
	}
	if f.App != "" {
		q += " AND app = ?"
		args = append(args, f.App)
	}
	if f.Namespace != "" && f.Namespace != "-" {
		q += " AND namespace = ?"
		args = append(args, f.Namespace)
	}
	if err := d.r.QueryRowContext(ctx, q, args...).Scan(&out.EvalTotal, &out.EvalPassed); err != nil {
		return out, err
	}

	// PII: the ingest redactor records which kinds it masked on
	// obs.pii_redacted (see ingest.Pipeline.enrich), so presence is the fact.
	w, wargs := whereSpans(clampRaw(f, 31*86400_000))
	if err := d.r.QueryRowContext(ctx, `SELECT COUNT(*) FROM spans WHERE `+w+
		` AND attrs LIKE '%"obs.pii_redacted"%'`, wargs...).Scan(&out.PIISpans); err != nil {
		return out, err
	}

	llm := f
	llm.Kind = "llm"
	w, wargs = whereSpans(clampRaw(llm, 31*86400_000))
	if err := d.r.QueryRowContext(ctx, `SELECT COUNT(*),
		COALESCE(SUM(CASE WHEN finish_reason = 'length' THEN 1 ELSE 0 END),0)
		FROM spans WHERE `+w, wargs...).Scan(&out.LLMCalls, &out.Truncated); err != nil {
		return out, err
	}
	return out, nil
}
