package doris

import (
	"context"
	"database/sql"
	"fmt"
	"math/rand"
	"sync/atomic"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// AI 审计读数（ai_investigations / ai_token_spend）与 AI 语义告警的聚合。
//
// 两张表都是 Unique Key（MoW）且没有自增列：
//   - ai_investigations 按 id 整行覆盖（同 id 后到者胜），id 为空时由本文件生成；
//   - ai_token_spend 的 id 由应用生成（见 nextAITokenSpendID），写入即追加。
//
// 平台自己的模型账单刻意不写进 spans（见 store.AITokenSpend 的注释）：那是我们的
// 成本，不是租户流量，所以成本聚合读 ai_token_spend 而不是 spans。

// investigationColumns 同时用作 INSERT 列清单和 SELECT 列表；改动必须与
// SaveAIInvestigation 的 args 顺序、scanInvestigation 的 Scan 顺序保持一致。
const investigationColumns = "`id`,`tenant`,`kind`,`target`,`model`,`status`,`verdict`," +
	"`confidence`,`pack_hash`,`input_json`,`output_json`,`prompt_tokens`,`output_tokens`," +
	"`latency_ms`,`error`,`created_ms`,`created_by`"

const investigationColumnCount = 17

// newInvestigationID 生成 inv_<unixms><6 位随机十六进制>。同一毫秒内的并发分析
// （copilot 问答与智能分析同时落库）只靠时间戳会撞同一个主键：MoW 表会把撞车的
// 两行静默合并，等于丢一条审计记录。
func newInvestigationID() string {
	return fmt.Sprintf("inv_%d%06x", time.Now().UnixMilli(), rand.Intn(1<<24))
}

func scanInvestigation(sc interface{ Scan(dest ...any) error }) (store.AIInvestigation, error) {
	var inv store.AIInvestigation
	err := sc.Scan(&inv.ID, &inv.Tenant, &inv.Kind, &inv.Target, &inv.Model, &inv.Status,
		&inv.Verdict, &inv.Confidence, &inv.PackHash, &inv.InputJSON, &inv.OutputJSON,
		&inv.PromptTokens, &inv.OutputTokens, &inv.LatencyMs, &inv.Error, &inv.CreatedMs, &inv.CreatedBy)
	return inv, err
}

// SaveAIInvestigation 整行覆盖写一次分析：MoW 表对同一 id 的重复写入是
// last-write-wins，与 SQLite 的整行写入结果一致（调用方每次提交的都是完整行）。
// id 为空时补一个：api 层正常会带 id，这里兜住直接调 store 的调用方。
func (d *DB) SaveAIInvestigation(ctx context.Context, inv *store.AIInvestigation) error {
	if inv == nil {
		return fmt.Errorf("doris: save ai investigation: nil investigation")
	}
	if inv.ID == "" {
		inv.ID = newInvestigationID()
	}
	q := "INSERT INTO `ai_investigations` (" + investigationColumns + ") VALUES (" +
		placeholders(investigationColumnCount) + ")"
	return d.retry(ctx, func() error {
		_, err := d.db.ExecContext(ctx, q, inv.ID, inv.Tenant, inv.Kind, inv.Target, inv.Model,
			inv.Status, inv.Verdict, inv.Confidence, inv.PackHash, inv.InputJSON, inv.OutputJSON,
			inv.PromptTokens, inv.OutputTokens, inv.LatencyMs, inv.Error, inv.CreatedMs, inv.CreatedBy)
		if err != nil {
			return fmt.Errorf("doris: save ai investigation %s: %w", inv.ID, err)
		}
		return nil
	})
}

// GetAIInvestigation 按 id 读一次分析（详情页要完整 pack/output）。
func (d *DB) GetAIInvestigation(ctx context.Context, id string) (*store.AIInvestigation, error) {
	inv, err := scanInvestigation(d.db.QueryRowContext(ctx,
		"SELECT "+investigationColumns+" FROM `ai_investigations` WHERE `id` = ?", id))
	if err == sql.ErrNoRows {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("doris: get ai investigation %s: %w", id, err)
	}
	return &inv, nil
}

// ListAIInvestigations 返回最近的分析（审计页列表）。只带概要列：input/output
// 可能到几十 KB，详情页再按 id 取。
func (d *DB) ListAIInvestigations(ctx context.Context, limit int) ([]store.AIInvestigation, error) {
	if limit <= 0 || limit > 200 {
		limit = 30
	}
	q := "SELECT `id`,`tenant`,`kind`,`target`,`model`,`status`,`verdict`,`confidence`," +
		"`created_ms`,`prompt_tokens`,`output_tokens`,`latency_ms`,`error` " +
		"FROM `ai_investigations` ORDER BY `created_ms` DESC LIMIT " + fmt.Sprint(limit)
	rows, err := d.db.QueryContext(ctx, q)
	if err != nil {
		return nil, fmt.Errorf("doris: list ai investigations: %w", err)
	}
	defer rows.Close()
	out := make([]store.AIInvestigation, 0, limit)
	for rows.Next() {
		var inv store.AIInvestigation
		if err := rows.Scan(&inv.ID, &inv.Tenant, &inv.Kind, &inv.Target, &inv.Model,
			&inv.Status, &inv.Verdict, &inv.Confidence, &inv.CreatedMs, &inv.PromptTokens,
			&inv.OutputTokens, &inv.LatencyMs, &inv.Error); err != nil {
			return nil, fmt.Errorf("doris: scan ai investigation: %w", err)
		}
		out = append(out, inv)
	}
	return out, rows.Err()
}

// aiSpendIDSeq 让同一毫秒内的多笔账单 id 严格递增：id 撞车会被 Unique Key 合并成
// 一行，少记的那笔账单在成本页上表现为「花了更少的钱」。
var aiSpendIDSeq atomic.Int64

// nextAITokenSpendID 返回本笔账单的行 id：UnixMilli()*1000 + 进程内序号。
// 左移 3 位后同一毫秒可容纳 1000 笔，再叠进程序号保证同毫秒并发也不撞。
func nextAITokenSpendID() int64 {
	base := time.Now().UnixMilli() * 1000
	for {
		prev := aiSpendIDSeq.Load()
		if base <= prev {
			base = prev + 1
		}
		if aiSpendIDSeq.CompareAndSwap(prev, base) {
			return base
		}
	}
}

// RecordAITokenSpend 追加一笔平台自付的模型调用（copilot 问答、评估 judge）。
// id 只生成一次，重试沿用同一个 id，所以 d.retry 的重放不会多记一行。
func (d *DB) RecordAITokenSpend(ctx context.Context, s store.AITokenSpend) error {
	ts := s.TsMs
	if ts == 0 {
		ts = time.Now().UnixMilli()
	}
	id := nextAITokenSpendID()
	return d.retry(ctx, func() error {
		_, err := d.db.ExecContext(ctx, "INSERT INTO `ai_token_spend` "+
			"(`id`,`ts_ms`,`caller`,`model`,`tokens_in`,`tokens_out`) VALUES (?,?,?,?,?,?)",
			id, ts, s.Caller, s.Model, s.TokensIn, s.TokensOut)
		if err != nil {
			return fmt.Errorf("doris: record ai token spend %d: %w", id, err)
		}
		return nil
	})
}

// AITokenSpendByCaller 按 (caller, model) 聚合窗口内的账单，与 SQLite 同口径：
// 排序按 caller/model 而不是金额，分组顺序稳定，前端折出的总账单不会因金额变化
// 而换行。
func (d *DB) AITokenSpendByCaller(ctx context.Context, fromMs, toMs int64) ([]store.AITokenSpendRow, error) {
	q := "SELECT `caller`,`model`,COUNT(*),COALESCE(SUM(`tokens_in`),0),COALESCE(SUM(`tokens_out`),0) " +
		"FROM `ai_token_spend` WHERE `ts_ms` >= ? AND `ts_ms` < ? " +
		"GROUP BY `caller`,`model` ORDER BY `caller`,`model`"
	rows, err := d.db.QueryContext(ctx, q, fromMs, toMs)
	if err != nil {
		return nil, fmt.Errorf("doris: ai token spend by caller: %w", err)
	}
	defer rows.Close()
	out := make([]store.AITokenSpendRow, 0, 8)
	for rows.Next() {
		var r store.AITokenSpendRow
		if err := rows.Scan(&r.Caller, &r.Model, &r.Calls, &r.TokensIn, &r.TokensOut); err != nil {
			return nil, fmt.Errorf("doris: scan ai token spend: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// AIQualityStats 聚合窗口内的三个 AI 语义信号，与 SQLite 逐条对齐：
//   - eval_scores 的条数与通过数：Doris 侧没有 threshold 列，通过线只能用默认值
//     （与 SQLite 的 COALESCE(NULLIF(threshold,0),0.7) 同值，见 evalDefaultThreshold）；
//   - 被 ingest 脱敏过的 span（obs.pii_redacted 属性存在即事实）；
//   - LLM span 的截断（finish_reason = 'length'）。
//
// spans 两处明细扫描与 SQLite 一样收窄到 31 天：告警规则不会按 90 天窗口开。
func (d *DB) AIQualityStats(ctx context.Context, f store.Filter) (store.AIQualityStats, error) {
	var out store.AIQualityStats
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return out, err
	}

	q := fmt.Sprintf("SELECT COUNT(*), COALESCE(SUM(CASE WHEN `score` >= %g THEN 1 ELSE 0 END),0) "+
		"FROM `eval_scores` WHERE `ts_ms` >= ? AND `ts_ms` < ?", evalDefaultThreshold)
	args := []any{f.FromMs, f.ToMs}
	if f.App != "" {
		q += " AND `app` = ?"
		args = append(args, f.App)
	}
	if f.Namespace != "" && f.Namespace != "-" {
		q += " AND `namespace` = ?"
		args = append(args, f.Namespace)
	}
	// eval_scores 没有 service 列：用 trace 的归属服务反查（与 EvalScores 同一手法）。
	if f.Service != "" {
		q += " AND `trace_id` IN (SELECT `trace_id` FROM `traces` WHERE `service` = ?)"
		args = append(args, f.Service)
	}
	if err := d.db.QueryRowContext(ctx, q, args...).Scan(&out.EvalTotal, &out.EvalPassed); err != nil {
		return out, fmt.Errorf("doris: ai quality eval stats: %w", err)
	}

	// PII：ingest redactor 把脱敏种类写在 obs.pii_redacted 上（见
	// ingest.Pipeline.enrich），属性存在即事实。attrs 是 VARIANT，先 CAST 成
	// STRING 再按 JSON 文本匹配，与 SQLite 的 attrs LIKE '%"obs.pii_redacted"%' 同口径。
	pii := clampDetailWindow(f, 31*86400_000)
	w, wargs := d.whereSpans(pii)
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM `spans` WHERE "+w+
		" AND CAST(`attrs` AS STRING) LIKE '%\"obs.pii_redacted\"%'", wargs...).Scan(&out.PIISpans); err != nil {
		return out, fmt.Errorf("doris: ai quality pii spans: %w", err)
	}

	llm := clampDetailWindow(f, 31*86400_000)
	llm.Kind = "llm"
	lw, largs := d.whereSpans(llm)
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*), "+
		"COALESCE(SUM(CASE WHEN `finish_reason` = 'length' THEN 1 ELSE 0 END),0) "+
		"FROM `spans` WHERE "+lw, largs...).Scan(&out.LLMCalls, &out.Truncated); err != nil {
		return out, fmt.Errorf("doris: ai quality llm calls: %w", err)
	}
	return out, nil
}
