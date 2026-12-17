package sqlite

import (
	"context"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// countSQL 是测试里"这张表还剩几行"的统一入口。
func countSQL(t *testing.T, db *DB, q string, args ...any) int {
	t.Helper()
	var n int
	if err := db.r.QueryRowContext(context.Background(), q, args...).Scan(&n); err != nil {
		t.Fatalf("count %q: %v", q, err)
	}
	return n
}

// trace_delete 端到端：2 条链路各有 span + 评分，删掉之后 traces / spans /
// eval_scores / annotation_items 四张表里都没有它们了，没被选中的链路一字不动。
func TestDeleteTracesRemovesTraceKeyedTables(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	if err := db.InsertSpans(ctx, []*model.Span{
		span("t-del-1", "r1", "", model.KindAgent, now-3000, 1200, 0.01),
		span("t-del-2", "r2", "", model.KindAgent, now-2000, 900, 0.02),
		span("t-keep", "r3", "", model.KindAgent, now-1000, 800, 0.03),
	}); err != nil {
		t.Fatalf("insert spans: %v", err)
	}
	if err := db.SaveEvalScores(ctx, []store.EvalScore{
		{RunID: "run1", TraceID: "t-del-1", Evaluator: "correctness", Score: 0.9, Source: "judge", TsMs: now - 2500},
		{RunID: "run1", TraceID: "t-del-2", Evaluator: "correctness", Score: 0.4, Source: "judge", TsMs: now - 1500},
		{RunID: "run1", TraceID: "t-keep", Evaluator: "correctness", Score: 0.8, Source: "judge", TsMs: now - 500},
	}); err != nil {
		t.Fatalf("save scores: %v", err)
	}
	// 标注在控制面（另一个库）里，本库里通常不存在这张表。这里手工建一张同名表，
	// 验证"存在即一起删"：同一个库里的标注不能变成指向已删链路的孤儿行。
	if _, err := db.w.ExecContext(ctx, `CREATE TABLE annotation_items (
		id TEXT PRIMARY KEY, queue TEXT NOT NULL DEFAULT '', trace_id TEXT NOT NULL,
		status TEXT NOT NULL DEFAULT 'pending', created_ms INTEGER NOT NULL DEFAULT 0)`); err != nil {
		t.Fatalf("create annotation_items: %v", err)
	}
	for _, row := range []struct{ id, trace string }{
		{"a1", "t-del-1"}, {"a2", "t-del-2"}, {"a3", "t-keep"},
	} {
		if _, err := db.w.ExecContext(ctx,
			`INSERT INTO annotation_items(id, queue, trace_id, created_ms) VALUES(?, '默认队列', ?, ?)`,
			row.id, row.trace, now); err != nil {
			t.Fatalf("insert annotation %s: %v", row.id, err)
		}
	}

	deleted, failed, err := db.DeleteTraces(ctx, []string{"t-del-1", "t-del-2"})
	if err != nil {
		t.Fatalf("delete: %v", err)
	}
	if deleted != 2 || failed != 0 {
		t.Fatalf("deleted/failed = %d/%d, want 2/0", deleted, failed)
	}

	if n := countSQL(t, db, `SELECT COUNT(*) FROM traces WHERE trace_id IN ('t-del-1','t-del-2')`); n != 0 {
		t.Fatalf("traces 里还剩 %d 行", n)
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM spans WHERE trace_id IN ('t-del-1','t-del-2')`); n != 0 {
		t.Fatalf("spans 里还剩 %d 行", n)
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM eval_scores WHERE trace_id IN ('t-del-1','t-del-2')`); n != 0 {
		t.Fatalf("eval_scores 里还剩 %d 行", n)
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM annotation_items WHERE trace_id IN ('t-del-1','t-del-2')`); n != 0 {
		t.Fatalf("annotation_items 里还剩 %d 行", n)
	}

	// 没被选中的链路必须一字不动（含它的评分与标注）
	if n := countSQL(t, db, `SELECT COUNT(*) FROM traces WHERE trace_id='t-keep'`); n != 1 {
		t.Fatalf("t-keep 的 traces 行被删了")
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM spans WHERE trace_id='t-keep'`); n != 1 {
		t.Fatalf("t-keep 的 spans 行被删了")
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM eval_scores WHERE trace_id='t-keep'`); n != 1 {
		t.Fatalf("t-keep 的评分被删了")
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM annotation_items`); n != 1 {
		t.Fatalf("annotation_items 应只剩 t-keep 那条, got %d", n)
	}
	// 列表接口是最终口径：只剩 1 条链路
	traces, total, err := db.ListTraces(ctx, store.Filter{FromMs: now - 60_000, ToMs: now + 60_000, Limit: 10})
	if err != nil {
		t.Fatalf("list: %v", err)
	}
	if total != 1 || len(traces) != 1 || traces[0].TraceID != "t-keep" {
		t.Fatalf("应只剩 t-keep, got total=%d traces=%+v", total, traces)
	}
}

// 本库里没有 annotation_items（控制面在另一个文件）时，删除不能因为"缺表"失败。
func TestDeleteTracesWithoutAnnotationTable(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	if err := db.InsertSpans(ctx, []*model.Span{
		span("t-del", "r1", "", model.KindAgent, now-2000, 1000, 0.01),
		span("t-keep", "r2", "", model.KindAgent, now-1000, 900, 0.02),
	}); err != nil {
		t.Fatalf("insert: %v", err)
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='annotation_items'`); n != 0 {
		t.Fatalf("这个测试要求库里本来没有 annotation_items")
	}
	deleted, failed, err := db.DeleteTraces(ctx, []string{"t-del"})
	if err != nil || deleted != 1 || failed != 0 {
		t.Fatalf("deleted/failed/err = %d/%d/%v, want 1/0/nil", deleted, failed, err)
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM traces WHERE trace_id='t-del'`); n != 0 {
		t.Fatalf("t-del 没被删掉")
	}
}

// A5 的后端路径：按 evaluator + 窗口取 id，再按 id 删；不在窗口/不在评估器范围的评分必须留下。
func TestScoreIDsInWindowAndDeleteByIDs(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()
	if err := db.SaveEvalScores(ctx, []store.EvalScore{
		{RunID: "run1", TraceID: "t1", Evaluator: "correctness", Score: 0.1, Source: "judge", TsMs: now - 5000, Namespace: "S1"},
		{RunID: "run1", TraceID: "t2", Evaluator: "correctness", Score: 0.2, Source: "judge", TsMs: now - 4000, Namespace: "S1"},
		{RunID: "run1", TraceID: "t3", Evaluator: "helpfulness", Score: 0.9, Source: "judge", TsMs: now - 3000, Namespace: "S1"},
		{RunID: "run1", TraceID: "t4", Evaluator: "correctness", Score: 0.9, Source: "judge", TsMs: now - 600_000, Namespace: "S1"},
	}); err != nil {
		t.Fatalf("save scores: %v", err)
	}

	ids, err := db.ScoreIDsInWindow(ctx, "correctness", now-10_000, now, "S1", 100)
	if err != nil {
		t.Fatalf("ids: %v", err)
	}
	if len(ids) != 2 {
		t.Fatalf("窗口内 correctness 应有 2 条, got %v", ids)
	}
	deleted, failed, err := db.DeleteScoresByIDs(ctx, ids)
	if err != nil || deleted != 2 || failed != 0 {
		t.Fatalf("deleted/failed/err = %d/%d/%v, want 2/0/nil", deleted, failed, err)
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM eval_scores`); n != 2 {
		t.Fatalf("应只剩窗口外/其它评估器的 2 条, got %d", n)
	}
	// 命名空间作用域外的一条都不该被选中
	if got, err := db.ScoreIDsInWindow(ctx, "correctness", now-10_000, now, "S2", 100); err != nil || len(got) != 0 {
		t.Fatalf("其它命名空间不应命中: %v %v", got, err)
	}
}
