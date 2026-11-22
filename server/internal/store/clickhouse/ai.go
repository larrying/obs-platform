package clickhouse

import (
	"context"

	"github.com/obsplatform/obs/server/internal/store"
)

// The platform's own AI spend has no ClickHouse table yet, so recording is a
// no-op and the report returns zeros. Keeping the methods (instead of failing)
// means GET /api/v1/platform/self-cost answers with the same shape on both
// backends rather than 404-ing or 500-ing on ClickHouse.
func (d *DB) RecordAITokenSpend(ctx context.Context, s store.AITokenSpend) error { return nil }

func (d *DB) AITokenSpendByCaller(ctx context.Context, fromMs, toMs int64) ([]store.AITokenSpendRow, error) {
	return nil, nil
}

// AIQualityStats aggregates the AI-semantic alert signals in one window.
// eval_scores has no tenant column, so only the scopes it has are applied.
func (d *DB) AIQualityStats(ctx context.Context, f store.Filter) (store.AIQualityStats, error) {
	var out store.AIQualityStats

	b := &q{}
	b.write("SELECT count() AS c, countIf(score >= if(threshold = 0, 0.7, threshold)) AS p" +
		" FROM eval_scores WHERE ts_ms >= " + b.i(f.FromMs) + " AND ts_ms < " + b.i(f.ToMs))
	if f.Service != "" {
		b.write(" AND service = " + b.s(f.Service))
	}
	if f.App != "" {
		b.write(" AND app = " + b.s(f.App))
	}
	if f.System != "" && f.System != "-" {
		b.write(" AND system = " + b.s(f.System))
	}
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out.EvalTotal, out.EvalPassed = rawInt(row, "c"), rawInt(row, "p")
		return nil
	}); err != nil {
		return out, err
	}

	s := &q{}
	s.write("SELECT countIf(kind = 'llm') AS llm," +
		" countIf(kind = 'llm' AND finish_reason = 'length') AS trunc," +
		" countIf(position(attrs, '\"obs.pii_redacted\"') > 0) AS pii FROM spans WHERE 1 = 1")
	d.where(s, f, true)
	if err := d.queryJSON(ctx, s.String(), s.argsList(), func(row map[string]jsonRaw) error {
		out.LLMCalls, out.Truncated, out.PIISpans = rawInt(row, "llm"), rawInt(row, "trunc"), rawInt(row, "pii")
		return nil
	}); err != nil {
		return out, err
	}
	return out, nil
}
