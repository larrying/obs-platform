// Package sqlite implements store.Store on top of SQLite (pure-Go driver).
//
// Concurrency model: one writer connection (all writes serialized by a
// single writer goroutine in the ingest tier) and N read connections. WAL
// mode lets readers proceed while a batch is being committed.
package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"log"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
	_ "modernc.org/sqlite"
)

type DB struct {
	w        *sql.DB
	r        *sql.DB
	path     string
	rollupMu sync.Mutex
	lastGap  atomic.Int64 // unix ms of the last gap scan
	tsMu     sync.Mutex
	tsCache  []store.TableStat
	tsAt     time.Time
	tbMu     sync.Mutex
	tbCache  map[string]int64
	tbAt     time.Time
	covMu    sync.Mutex
	coverage map[[2]int64]coverageEntry
}

// Open creates (or opens) the database and applies the schema.
// placeholders builds "?,?,?" for an IN clause.
func placeholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

// toAny widens a string slice for variadic args.
func toAny(v []string) []any {
	out := make([]any, len(v))
	for i, x := range v {
		out[i] = x
	}
	return out
}

func Open(path string, readConns, cacheKiB int, busy time.Duration) (*DB, error) {
	if readConns < 1 {
		readConns = 4
	}
	dsn := fmt.Sprintf("file:%s?_pragma=journal_mode(WAL)&_pragma=synchronous(NORMAL)&_pragma=busy_timeout(%d)&_pragma=temp_store(FILE)&_pragma=cache_size(-%d)&_pragma=mmap_size(67108864)&_pragma=foreign_keys(1)&_pragma=threads(2)",
		path, busy.Milliseconds(), cacheKiB)
	w, err := sql.Open("sqlite", dsn)
	if err != nil {
		return nil, err
	}
	w.SetMaxOpenConns(1) // single writer: avoids SQLITE_BUSY storms
	w.SetMaxIdleConns(1)
	w.SetConnMaxLifetime(0)
	// 轻量迁移：老库没有 app 列（Datadog 的 ml_app）时补上，
	// 否则下面的 CREATE INDEX ON spans(app) 会直接失败。
	for _, m := range []string{
		"ALTER TABLE spans ADD COLUMN app TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE traces ADD COLUMN app TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE eval_scores ADD COLUMN app TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE spans ADD COLUMN namespace TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE traces ADD COLUMN namespace TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE eval_scores ADD COLUMN namespace TEXT NOT NULL DEFAULT ''",
		// span_kind 是后加的列（OTel 的 span kind，老数据为空 = 采集端当时没落库）。
		"ALTER TABLE spans ADD COLUMN span_kind TEXT NOT NULL DEFAULT ''",
		// trace 口径的平均耗时以前只能给 0（rollup 只有直方图桶）。
		"ALTER TABLE trace_1m ADD COLUMN sum_dur INTEGER NOT NULL DEFAULT 0",
		// 智能体实体（Dify app_id）与类型（workflow/chatflow/agent）
		"ALTER TABLE spans ADD COLUMN agent_id TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE spans ADD COLUMN agent_type TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE traces ADD COLUMN agent_id TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE traces ADD COLUMN agent_type TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE sessions ADD COLUMN type TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE traces ADD COLUMN kind_mask INTEGER NOT NULL DEFAULT 0",
	} {
		_, _ = w.Exec(m) // 列已存在时报错，忽略
	}
	// rollup 表加了 namespace 维度后，历史汇总行没有这个值（全空）→ 按命名空间过滤会得 0。
	// 用一次性标记做自愈：清空两张汇总表 + 回退水位，让后台 worker 从 spans 重建。
	var migrated string
	_ = w.QueryRow(`SELECT v FROM meta WHERE k='rollup_system_v1'`).Scan(&migrated)
	if migrated != "1" {
		_, _ = w.Exec("DELETE FROM metrics_1m")
		_, _ = w.Exec("DELETE FROM trace_1m")
		_, _ = w.Exec("DELETE FROM meta WHERE k IN ('rollup_watermark','rollup_min_seen')")
		_, _ = w.Exec(`INSERT INTO meta(k,v) VALUES('rollup_system_v1','1')
			ON CONFLICT(k) DO UPDATE SET v='1'`)
	}
	if _, err := w.Exec(schemaSQL); err != nil {
		w.Close()
		return nil, fmt.Errorf("apply schema: %w", err)
	}
	// 一次性回填 trace 的 kind_mask，并建立 LLM 部分索引（新库空表，成本为 0）。
	// 分 kind 做 IN 更新，幂等且不会把已有位清掉；7 次都是按 ix_spans_kind 扫描。
	var kindMigrated string
	_ = w.QueryRow(`SELECT v FROM meta WHERE k='trace_kind_mask_v1'`).Scan(&kindMigrated)
	if kindMigrated != "1" {
		for _, km := range []struct {
			kind string
			bit  int64
		}{
			{"llm", 1}, {"tool", 2}, {"agent", 4}, {"chain", 8},
			{"retriever", 16}, {"embedding", 32}, {"other", 64},
		} {
			if _, err := w.Exec(`UPDATE traces SET kind_mask = kind_mask | ?
				WHERE trace_id IN (SELECT trace_id FROM spans WHERE kind = ?)`, km.bit, km.kind); err != nil {
				w.Close()
				return nil, fmt.Errorf("backfill trace kind_mask(%s): %w", km.kind, err)
			}
		}
		if _, err := w.Exec(`INSERT INTO meta(k,v) VALUES('trace_kind_mask_v1','1')
			ON CONFLICT(k) DO UPDATE SET v='1'`); err != nil {
			w.Close()
			return nil, fmt.Errorf("mark trace kind_mask: %w", err)
		}
	}
	if _, err := w.Exec(`CREATE INDEX IF NOT EXISTS ix_traces_llm_ns_end ON traces(namespace, end_ms) WHERE (kind_mask & 1) <> 0;
		CREATE INDEX IF NOT EXISTS ix_traces_llm_end ON traces(end_ms) WHERE (kind_mask & 1) <> 0`); err != nil {
		w.Close()
		return nil, fmt.Errorf("apply trace partial indexes: %w", err)
	}
	// 一次性回填：老评分记录的 app 为空（列是后加的），
	// 不补的话「按应用过滤评分」永远是 0 条，和 /applications 的通过率对不上。
	var pending int64
	_ = w.QueryRow(`SELECT COUNT(*) FROM eval_scores WHERE app=''`).Scan(&pending)
	if pending > 0 {
		if _, err := w.Exec(`UPDATE eval_scores SET app = COALESCE(
			(SELECT NULLIF(t.app,'') FROM traces t WHERE t.trace_id = eval_scores.trace_id), '')
			WHERE app=''`); err != nil {
			return nil, fmt.Errorf("backfill eval app: %w", err)
		}
	}
	// 一次性回填智能体字段（agent_id/agent_type），然后打标记：
	// 新数据由 ingest 直接写入，只有历史行需要补。
	var agentMigrated string
	_ = w.QueryRow(`SELECT v FROM meta WHERE k='agent_fields_v1'`).Scan(&agentMigrated)
	if agentMigrated != "1" {
		_, _ = w.Exec(`UPDATE spans SET agent_type = CASE
			WHEN lower(name) LIKE 'workflow%' THEN 'workflow'
			WHEN lower(name) LIKE 'message%' THEN 'chatflow'
			WHEN lower(name) LIKE '%agent%' OR kind='agent' THEN 'agent'
			ELSE '' END
			WHERE agent_type=''`)
		_, _ = w.Exec(`UPDATE spans SET agent_id = COALESCE(
			NULLIF(json_extract(attrs,'$.dify.app_id'),''),
			NULLIF(json_extract(json_extract(attrs,'$.metadata'),'$.app_id'),''), '')
			WHERE agent_id=''`)
		_, _ = w.Exec(`UPDATE traces SET agent_id = COALESCE(
			(SELECT NULLIF(s.agent_id,'') FROM spans s WHERE s.trace_id=traces.trace_id AND s.agent_id<>'' LIMIT 1), agent_id)
			WHERE agent_id=''`)
		_, _ = w.Exec(`UPDATE traces SET agent_type = COALESCE(
			(SELECT NULLIF(s.agent_type,'') FROM spans s WHERE s.trace_id=traces.trace_id AND s.agent_type<>'' LIMIT 1), agent_type)
			WHERE agent_type=''`)
		_, _ = w.Exec(`UPDATE sessions SET type = COALESCE(
			(SELECT NULLIF(t.agent_type,'') FROM traces t WHERE t.session_id=sessions.session_id AND t.agent_type<>'' LIMIT 1), type)
			WHERE type=''`)
		_, _ = w.Exec(`INSERT INTO meta(k,v) VALUES('agent_fields_v1','1') ON CONFLICT(k) DO UPDATE SET v='1'`)
	}
	// Rollup schema migrations: rollups are derived data, so dropping and
	// rebuilding them is always safe. This must run *before* metricsSchema is
	// applied (an old table may lack columns referenced by the new indexes).
	var ver string
	_ = w.QueryRow("SELECT v FROM meta WHERE k='schema_version'").Scan(&ver)
	if ver != "4" {
		if _, err := w.Exec("DROP TABLE IF EXISTS metrics_1m; DROP TABLE IF EXISTS tool_1m; DROP TABLE IF EXISTS trace_1m; DELETE FROM meta WHERE k='rollup_watermark';"); err != nil {
			w.Close()
			return nil, fmt.Errorf("migrate rollups: %w", err)
		}
	}
	migrateAlertColumns(w)
	migrateProblemColumns(w)
	if db, ok := any(nil).(*DB); ok {
		_ = db
	}
	if _, err := w.Exec(metricsSchema); err != nil {
		w.Close()
		return nil, fmt.Errorf("apply rollup schema: %w", err)
	}
	if ver != "4" {
		if _, err := w.Exec("INSERT INTO meta(k,v) VALUES('schema_version','4') ON CONFLICT(k) DO UPDATE SET v=excluded.v"); err != nil {
			w.Close()
			return nil, err
		}
	}
	// IMPORTANT: SQLite page cache is per connection. Giving every reader the
	// full cache would multiply memory by the pool size (the cause of a real
	// OOM incident). Writer gets the big cache; readers get a small one.
	readCacheKiB := cacheKiB / 8
	if readCacheKiB < 2048 {
		readCacheKiB = 2048
	}
	if readCacheKiB > 65536 {
		readCacheKiB = 65536
	}
	// Readers get a memory-mapped file and a larger page cache: with a 1.5GB
	// database, cold dashboard queries otherwise spend seconds in page faults.
	rdsn := fmt.Sprintf("file:%s?_pragma=busy_timeout(%d)&_pragma=query_only(1)&_pragma=temp_store(MEMORY)&_pragma=cache_size(-%d)&_pragma=mmap_size(67108864)",
		path, busy.Milliseconds(), readCacheKiB)
	r, err := sql.Open("sqlite", rdsn)
	if err != nil {
		w.Close()
		return nil, err
	}
	r.SetMaxOpenConns(readConns)
	r.SetMaxIdleConns(readConns)
	db := &DB{w: w, r: r, path: path, coverage: map[[2]int64]coverageEntry{}}
	db.loadTableStatsSnapshot(context.Background())
	return db, nil
}

// migrateProblemColumns adds the Dynatrace-style impact/classification fields.
func migrateProblemColumns(w *sql.DB) {
	for _, stmt := range []string{
		"ALTER TABLE problems ADD COLUMN category TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE problems ADD COLUMN root_entity TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE problems ADD COLUMN impacted TEXT NOT NULL DEFAULT '[]'",
		"ALTER TABLE problems ADD COLUMN events TEXT NOT NULL DEFAULT '[]'",
		"ALTER TABLE problems ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE problems ADD COLUMN closed_ms INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE problems ADD COLUMN frequent INTEGER NOT NULL DEFAULT 1",
	} {
		if _, err := w.Exec(stmt); err != nil && !strings.Contains(err.Error(), "duplicate column") {
			log.Printf("migrate problems: %v", err)
		}
	}
}

func migrateAlertColumns(w *sql.DB) {
	stmts := []string{
		"ALTER TABLE alert_rules ADD COLUMN metric TEXT NOT NULL DEFAULT 'error_rate'",
		"ALTER TABLE alert_rules ADD COLUMN comparator TEXT NOT NULL DEFAULT '>'",
		"ALTER TABLE alert_rules ADD COLUMN for_s INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE alert_rules ADD COLUMN scope TEXT NOT NULL DEFAULT '{}'",
		"ALTER TABLE alert_rules ADD COLUMN channels TEXT NOT NULL DEFAULT '[]'",
		"ALTER TABLE alert_rules ADD COLUMN group_by TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE alert_rules ADD COLUMN no_data TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE alerts ADD COLUMN rule_name TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE alerts ADD COLUMN grp TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE eval_scores ADD COLUMN threshold REAL NOT NULL DEFAULT 0.7",
		"ALTER TABLE eval_scores ADD COLUMN service TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE eval_scores ADD COLUMN agent TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE eval_scores ADD COLUMN model TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE eval_scores ADD COLUMN prompt_version TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE problems ADD COLUMN ignore_until_ms INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE problems ADD COLUMN ignore_reason TEXT NOT NULL DEFAULT ''",
		"ALTER TABLE alerts ADD COLUMN threshold REAL NOT NULL DEFAULT 0",
		"ALTER TABLE alerts ADD COLUMN silenced INTEGER NOT NULL DEFAULT 0",
		"ALTER TABLE alerts ADD COLUMN notified INTEGER NOT NULL DEFAULT 0",
	}
	for _, q := range stmts {
		_, _ = w.Exec(q)
	}
}

func (d *DB) Close() error {
	if d.r != nil {
		d.r.Close()
	}
	return d.w.Close()
}

// MigrateNamespaceAliases 把历史命名空间值（旧兜底名/旧 id/空串）改写为新的
// 默认命名空间 id。旧版摄入把「默认系统」作为原始字符串落在明细/聚合表里，
// 新版按稳定 id（ns_xxx）查询，不迁移会导致历史链路在默认命名空间下不可见。
func (d *DB) MigrateNamespaceAliases(ctx context.Context, aliases []string, target string) error {
	if target == "" || len(aliases) == 0 {
		return nil
	}
	tx, err := d.w.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	ph := placeholders(len(aliases))
	args := append([]any{target}, toAny(aliases)...)
	for _, tbl := range []string{"spans", "traces", "eval_scores", "metrics_1m", "trace_1m"} {
		q := fmt.Sprintf("UPDATE %s SET namespace = ? WHERE namespace IN (%s)", tbl, ph)
		if _, err := tx.ExecContext(ctx, q, args...); err != nil {
			return err
		}
	}
	return tx.Commit()
}

// ---------------------------------------------------------------------------
// Write path
// ---------------------------------------------------------------------------

const insertSpanSQL = `INSERT OR IGNORE INTO spans (
 tenant, env, namespace, team, trace_id, span_id, parent_id, session_id, user_id,
 service, agent, agent_id, agent_type, app, name, kind, span_kind, start_ms, end_ms, duration_ms, status,
 error_type, error_msg, gen_ai_system, model, input_tokens, output_tokens,
 cost_usd, finish_reason, tool_name, prompt_name, prompt_version,
 retry_count, cache_hit, attrs, input_preview, output_preview, events, ingested_ms
) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`

const upsertTraceSQL = `INSERT INTO traces (
 trace_id, tenant, env, namespace, team, service, agent, agent_id, agent_type, app, name, session_id, user_id,
 start_ms, end_ms, duration_ms, span_count, error_count, input_tokens,
 output_tokens, cost_usd, status, models, tools, kind_mask, is_root, updated_ms
) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(trace_id) DO UPDATE SET
 start_ms     = MIN(traces.start_ms, excluded.start_ms),
 end_ms       = MAX(traces.end_ms, excluded.end_ms),
 duration_ms  = MAX(traces.end_ms, excluded.end_ms) - MIN(traces.start_ms, excluded.start_ms),
 span_count   = traces.span_count + excluded.span_count,
 error_count  = traces.error_count + excluded.error_count,
 input_tokens = traces.input_tokens + excluded.input_tokens,
 output_tokens= traces.output_tokens + excluded.output_tokens,
 cost_usd     = traces.cost_usd + excluded.cost_usd,
 status       = CASE WHEN traces.status='error' OR excluded.status='error' THEN 'error'
                     WHEN traces.status='unset' THEN excluded.status ELSE traces.status END,
 models       = CASE WHEN excluded.models='' THEN traces.models
                     WHEN traces.models='' THEN excluded.models
                     WHEN instr(traces.models, excluded.models)>0 THEN traces.models
                     ELSE traces.models || ',' || excluded.models END,
 tools        = CASE WHEN excluded.tools='' THEN traces.tools
                     WHEN traces.tools='' THEN excluded.tools
                     WHEN instr(traces.tools, excluded.tools)>0 THEN traces.tools
                     ELSE traces.tools || ',' || excluded.tools END,
 kind_mask    = traces.kind_mask | excluded.kind_mask,
 namespace       = CASE WHEN excluded.namespace<>'' THEN excluded.namespace ELSE traces.namespace END,
 service      = CASE WHEN excluded.is_root=1 THEN excluded.service ELSE traces.service END,
 agent        = CASE
                     WHEN excluded.is_root=1 THEN COALESCE(NULLIF(excluded.agent,''), traces.agent)
                     WHEN traces.agent='' AND excluded.agent<>'' THEN excluded.agent
                     ELSE traces.agent END,
 agent_id     = CASE WHEN COALESCE(excluded.agent_id,'')<>'' THEN excluded.agent_id ELSE traces.agent_id END,
 agent_type   = CASE WHEN COALESCE(excluded.agent_type,'')<>'' THEN excluded.agent_type ELSE traces.agent_type END,
 name         = CASE WHEN excluded.is_root=1 THEN excluded.name ELSE traces.name END,
 session_id   = CASE WHEN excluded.session_id<>'' THEN excluded.session_id ELSE traces.session_id END,
 user_id      = CASE WHEN excluded.user_id<>'' THEN excluded.user_id ELSE traces.user_id END,
 is_root      = MAX(traces.is_root, excluded.is_root),
 updated_ms   = excluded.updated_ms`

const upsertSessionSQL = `INSERT INTO sessions (
 tenant, session_id, user_id, agent, type, start_ms, end_ms, turns, traces,
 error_count, input_tokens, output_tokens, cost_usd, updated_ms
) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)
ON CONFLICT(tenant, session_id) DO UPDATE SET
 start_ms     = MIN(sessions.start_ms, excluded.start_ms),
 end_ms       = MAX(sessions.end_ms, excluded.end_ms),
 turns        = sessions.turns + excluded.turns,
 traces       = sessions.traces + excluded.traces,
 error_count  = sessions.error_count + excluded.error_count,
 input_tokens = sessions.input_tokens + excluded.input_tokens,
 output_tokens= sessions.output_tokens + excluded.output_tokens,
 cost_usd     = sessions.cost_usd + excluded.cost_usd,
 user_id      = CASE WHEN excluded.user_id<>'' THEN excluded.user_id ELSE sessions.user_id END,
 agent        = CASE WHEN excluded.agent<>'' THEN excluded.agent ELSE sessions.agent END,
 type         = CASE WHEN excluded.type<>'' THEN excluded.type ELSE sessions.type END,
 updated_ms   = excluded.updated_ms`

type traceAgg struct {
	tenant, env, namespace, team, service, agent, agentID, agentType, app, name, sessionID, userID string
	startMs, endMs                                                                                 int64
	spans, errors                                                                                  int64
	inTok, outTok                                                                                  int64
	cost                                                                                           float64
	status                                                                                         string
	models, tools                                                                                  map[string]struct{}
	kindMask                                                                                       int64
	isRoot                                                                                         int
}

type sessionAgg struct {
	tenant, sessionID, userID, agent, typ string
	startMs, endMs                        int64
	turns, traces, errors                 int64
	inTok, outTok                         int64
	cost                                  float64
}

// InsertSpans writes a batch atomically and updates the trace/session rolls.
func (d *DB) InsertSpans(ctx context.Context, spans []*model.Span) error {
	if len(spans) == 0 {
		return nil
	}
	tx, err := d.w.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()

	ins, err := tx.PrepareContext(ctx, insertSpanSQL)
	if err != nil {
		return err
	}
	defer ins.Close()

	traces := make(map[string]*traceAgg, len(spans)/4+1)
	sessions := make(map[string]*sessionAgg)

	for _, s := range spans {
		attrs, _ := json.Marshal(s.Attrs)
		events, _ := json.Marshal(s.Events)
		cacheHit := 0
		if s.CacheHit {
			cacheHit = 1
		}
		res, err := ins.ExecContext(ctx,
			s.Tenant, s.Env, s.Namespace, attrString(s.Attrs, "team"), s.TraceID, s.SpanID, s.ParentID,
			s.SessionID, s.UserID, s.Service, s.Agent, s.AgentID, s.AgentType, s.App, s.Name, string(s.Kind), s.SpanKind,
			s.StartMs, s.EndMs, s.DurationMs, string(s.Status),
			s.ErrorType, s.ErrorMsg, s.GenAISystem, s.Model, s.InputTokens, s.OutputTokens,
			s.CostUSD, s.FinishReason, s.ToolName, s.PromptName, s.PromptVersion,
			s.RetryCount, cacheHit, string(attrs), s.InputPreview, s.OutputPreview,
			string(events), s.IngestedMs,
		)
		if err != nil {
			return fmt.Errorf("insert span %s: %w", s.SpanID, err)
		}
		if n, _ := res.RowsAffected(); n == 0 {
			continue // duplicate delivery: do not double count rollups
		}

		a := traces[s.TraceID]
		if a == nil {
			a = &traceAgg{
				tenant: s.Tenant, env: s.Env, namespace: s.Namespace, team: attrString(s.Attrs, "team"),
				service: s.Service, agent: s.Agent, agentID: s.AgentID, agentType: s.AgentType, app: s.App, name: s.Name,
				sessionID: s.SessionID, userID: s.UserID,
				startMs: s.StartMs, endMs: s.EndMs, status: string(s.Status),
				models: map[string]struct{}{}, tools: map[string]struct{}{},
			}
			traces[s.TraceID] = a
		}
		a.kindMask |= spanKindMask(string(s.Kind))
		if s.StartMs < a.startMs {
			a.startMs = s.StartMs
		}
		if s.EndMs > a.endMs {
			a.endMs = s.EndMs
		}
		a.spans++
		if s.Status == model.StatusError {
			a.errors++
		}
		a.inTok += s.InputTokens
		a.outTok += s.OutputTokens
		a.cost += s.CostUSD
		if s.Model != "" {
			a.models[s.Model] = struct{}{}
		}
		if s.ToolName != "" {
			a.tools[s.ToolName] = struct{}{}
		}
		if a.app == "" && s.App != "" {
			a.app = s.App
		}
		// 会话/用户常常只挂在子 span 上（gen_ai.conversation.id 在 agent.run，
		// 根 span 是 HTTP server span 什么都没有）。只在 is_root 时取，会让
		// 链路行的「会话」列永远是空、`session:` 过滤失效，而会话页却能看到数据 ——
		// 同一个事实两处不一致。这里补一个「任意 span 都能提供」的兜底，根 span 优先覆盖。
		if a.sessionID == "" && s.SessionID != "" {
			a.sessionID = s.SessionID
		}
		if a.userID == "" && s.UserID != "" {
			a.userID = s.UserID
		}
		if a.namespace == "" && s.Namespace != "" {
			a.namespace = s.Namespace
		}
		// agent 与 session 同理：很多 SDK 只把 gen_ai.agent.name 放在 agent.run 子 span 上，
		// 根 span 是 HTTP server span。只在 is_root 时取会把 agent 清空（实测 Dify demo）。
		if a.agent == "" && s.Agent != "" {
			a.agent = s.Agent
		}
		if a.agentID == "" && s.AgentID != "" {
			a.agentID = s.AgentID
		}
		if a.agentType == "" && s.AgentType != "" {
			a.agentType = s.AgentType
		}
		if s.IsRoot() {
			a.isRoot = 1
			if s.Service != "" {
				a.service = s.Service
			}
			if s.Agent != "" {
				a.agent = s.Agent
			}
			if s.AgentID != "" {
				a.agentID = s.AgentID
			}
			if s.AgentType != "" {
				a.agentType = s.AgentType
			}
			a.name = s.Name
			if s.App != "" {
				a.app = s.App
			}
			a.sessionID, a.userID = s.SessionID, s.UserID
			a.tenant, a.env = s.Tenant, s.Env
			if s.Namespace != "" {
				a.namespace = s.Namespace
			}
		}
		if s.Status == model.StatusError {
			a.status = "error"
		}

	}

	// 会话归属按“链路”决定：SDK 通常只把 gen_ai.conversation.id 放在根 span
	// 或 resource 上，子 span 没有会话 id。之前每个 span 各自判断 session，
	// 结果会话的 token/成本永远是 0（llm span 没带 session id 就被丢掉）。
	traceSession := make(map[string]string, len(traces))
	for _, s := range spans {
		if s.SessionID != "" && (traceSession[s.TraceID] == "" || s.IsRoot()) {
			traceSession[s.TraceID] = s.SessionID
		}
	}
	for _, s := range spans {
		sid := s.SessionID
		if sid == "" {
			sid = traceSession[s.TraceID]
		}
		if sid == "" {
			continue
		}
		sa := sessions[s.Tenant+"|"+sid]
		if sa == nil {
			sa = &sessionAgg{tenant: s.Tenant, sessionID: sid, userID: s.UserID,
				agent: s.Agent, typ: s.AgentType, startMs: s.StartMs, endMs: s.EndMs}
			sessions[s.Tenant+"|"+sid] = sa
		}
		if s.StartMs < sa.startMs {
			sa.startMs = s.StartMs
		}
		if s.EndMs > sa.endMs {
			sa.endMs = s.EndMs
		}
		if s.IsRoot() {
			// 一次 turn = 一个根 span（链路的第一个 span）。
			sa.turns++
			sa.traces++
			if s.UserID != "" {
				sa.userID = s.UserID
			}
			if s.Agent != "" {
				sa.agent = s.Agent
			}
			if s.AgentType != "" {
				sa.typ = s.AgentType
			}
		}
		sa.inTok += s.InputTokens
		sa.outTok += s.OutputTokens
		sa.cost += s.CostUSD
	}

	ut, err := tx.PrepareContext(ctx, upsertTraceSQL)
	if err != nil {
		return err
	}
	defer ut.Close()
	now := time.Now().UnixMilli()
	for id, a := range traces {
		status := a.status
		if a.errors > 0 {
			status = "error"
		} else if status == "unset" {
			status = "ok"
		}
		if _, err := ut.ExecContext(ctx, id, a.tenant, a.env, a.namespace, a.team, a.service, a.agent,
			a.agentID, a.agentType, a.app,
			a.name, a.sessionID, a.userID, a.startMs, a.endMs, a.endMs-a.startMs,
			a.spans, a.errors, a.inTok, a.outTok, a.cost, status,
			strings.Join(keys(a.models), ","), strings.Join(keys(a.tools), ","),
			a.kindMask, a.isRoot, now); err != nil {
			return fmt.Errorf("upsert trace %s: %w", id, err)
		}
	}

	us, err := tx.PrepareContext(ctx, upsertSessionSQL)
	if err != nil {
		return err
	}
	defer us.Close()
	// 会话错误数 = 该会话里有 error span 的链路数（会话 map 已在上一步填好）。
	// 原来只在根 span 上判断错误，LLM/工具子 span 报错时会话永远 0 错误。
	for id, a := range traces {
		if a.errors == 0 {
			continue
		}
		if sid := traceSession[id]; sid != "" {
			if sa := sessions[a.tenant+"|"+sid]; sa != nil {
				sa.errors++
			}
		}
	}
	for _, s := range sessions {
		if s.traces == 0 {
			s.traces = 1
		}
		if _, err := us.ExecContext(ctx, s.tenant, s.sessionID, s.userID, s.agent, s.typ,
			s.startMs, s.endMs, s.turns, s.traces, s.errors, s.inTok, s.outTok, s.cost, now); err != nil {
			return fmt.Errorf("upsert session %s: %w", s.sessionID, err)
		}
	}
	return tx.Commit()
}

func keys(m map[string]struct{}) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}

func attrString(attrs map[string]any, k string) string {
	if attrs == nil {
		return ""
	}
	if v, ok := attrs[k]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

// ---------------------------------------------------------------------------
// Query path
// ---------------------------------------------------------------------------

func whereSpans(f store.Filter) (string, []any) {
	var c []string
	var a []any
	add := func(expr string, v any) { c = append(c, expr); a = append(a, v) }
	// 会话是跨时间的对象：只要和窗口有交集就应出现（end_ms >= from AND start_ms <= to）。
	// 之前只按 start_ms 过滤，窗口开始时已经在进行的会话会被整条漏掉。
	c = append(c, "end_ms >= ? AND start_ms <= ?")
	a = append(a, f.FromMs, f.ToMs)
	if f.Tenant != "" {
		add("tenant = ?", f.Tenant)
	}
	if f.Env != "" {
		add("env = ?", f.Env)
	}
	if f.Namespace != "" {
		if f.Namespace == "-" {
			add("COALESCE(namespace,'') = ?", "") // “未归属”哨兵：查没有命名空间归属的数据
		} else {
			add("namespace = ?", f.Namespace)
		}
	}
	if f.Team != "" {
		add("team = ?", f.Team)
	}
	if f.Service != "" {
		add("service = ?", f.Service)
	}
	if f.App != "" {
		// 老数据 app 为空：按 service 兜底，保证 ml_app:svc 仍能查到历史
		c = append(c, "COALESCE(NULLIF(app,''), service) = ?")
		a = append(a, f.App)
	}
	if f.Agent != "" {
		add("agent = ?", f.Agent)
	}
	if f.Kind != "" {
		add("kind = ?", f.Kind)
	}
	if f.Model != "" {
		add("model = ?", f.Model)
	}
	if f.Tool != "" {
		add("tool_name = ?", f.Tool)
	}
	if f.Status != "" {
		add("status = ?", f.Status)
	}
	if f.UserID != "" {
		add("user_id = ?", f.UserID)
	}
	if f.Session != "" {
		add("session_id = ?", f.Session)
	}
	if f.TraceID != "" {
		add("trace_id = ?", f.TraceID)
	}
	if len(f.TraceIDs) > 0 {
		c = append(c, "trace_id IN ("+placeholders(len(f.TraceIDs))+")")
		a = append(a, toAny(f.TraceIDs)...)
	}
	if f.SpanID != "" {
		add("span_id = ?", f.SpanID)
	}
	if f.Text != "" {
		c = append(c, "(lower(name) LIKE ? OR lower(input_preview) LIKE ? OR lower(output_preview) LIKE ? OR lower(error_msg) LIKE ?)")
		t := "%" + strings.ToLower(f.Text) + "%"
		a = append(a, t, t, t, t)
	}
	for _, ex := range f.ExcludeText {
		c = append(c, "(lower(name) NOT LIKE ? AND lower(input_preview) NOT LIKE ? AND lower(output_preview) NOT LIKE ?)")
		t := "%" + strings.ToLower(ex) + "%"
		a = append(a, t, t, t)
	}
	if f.MinDurationMs > 0 {
		add("duration_ms >= ?", f.MinDurationMs)
	}
	if f.MaxDurationMs > 0 {
		add("duration_ms <= ?", f.MaxDurationMs)
	}
	if f.MinCost > 0 {
		add("cost_usd >= ?", f.MinCost)
	}
	if f.MinTokens > 0 {
		add("(input_tokens+output_tokens) >= ?", f.MinTokens)
	}
	if f.Expr != nil {
		sql, eargs := renderExpr(f.Expr)
		c = append(c, "("+sql+")")
		a = append(a, eargs...)
	}
	for field, vals := range f.In {
		col, ok := spanLeafCols[field]
		if !ok || len(vals) == 0 {
			continue
		}
		ph := make([]string, len(vals))
		for i, v := range vals {
			ph[i] = "?"
			a = append(a, strings.ToLower(v))
		}
		c = append(c, "lower("+col+") IN ("+strings.Join(ph, ",")+")")
	}
	c, a = applyExclude(c, a, f, spanExcludeCols)
	return strings.Join(c, " AND "), a
}

// spanExcludeCols whitelists columns usable with `-field:value`.
var spanExcludeCols = map[string]string{
	"status": "status", "service": "service", "agent": "agent", "kind": "kind",
	"model": "model", "tool": "tool_name", "env": "env", "tenant": "tenant",
	"user": "user_id", "prompt": "prompt_name", "provider": "gen_ai_system",
	"finish_reason": "finish_reason",
}

var traceExcludeCols = map[string]string{
	"status": "status", "service": "service", "agent": "agent", "env": "env",
	"tenant": "tenant", "user": "user_id",
}

// applyExclude appends `col NOT IN (?,…)` clauses for negated fields.
func applyExclude(c []string, a []any, f store.Filter, allowed map[string]string) ([]string, []any) {
	for field, vals := range f.Exclude {
		col, ok := allowed[field]
		if !ok || len(vals) == 0 {
			continue
		}
		ph := make([]string, len(vals))
		for i, v := range vals {
			ph[i] = "?"
			a = append(a, v)
		}
		// COALESCE: a NULL/empty column must satisfy "not in" (a bare NOT IN
		// evaluates to NULL and silently drops those rows, breaking the
		// partition arithmetic: status:error + -status:error != total).
		c = append(c, "COALESCE("+col+",'') NOT IN ("+strings.Join(ph, ",")+")")
	}
	return c, a
}

func spanKindMask(kind string) int64 {
	switch model.SpanKind(kind) {
	case model.KindLLM:
		return 1
	case model.KindTool:
		return 2
	case model.KindAgent:
		return 4
	case model.KindChain:
		return 8
	case model.KindRetriever:
		return 16
	case model.KindEmbedding:
		return 32
	case model.KindOther:
		return 64
	}
	return 0
}

func whereTraces(f store.Filter) (string, []any) {
	var c []string
	var a []any
	add := func(expr string, v any) { c = append(c, expr); a = append(a, v) }
	// 会话是跨时间的对象：只要和窗口有交集就应出现（end_ms >= from AND start_ms <= to）。
	// 之前只按 start_ms 过滤，窗口开始时已经在进行的会话会被整条漏掉。
	c = append(c, "end_ms >= ? AND start_ms <= ?")
	a = append(a, f.FromMs, f.ToMs)
	if f.Tenant != "" {
		add("tenant = ?", f.Tenant)
	}
	if f.Env != "" {
		add("env = ?", f.Env)
	}
	if f.Namespace != "" {
		if f.Namespace == "-" {
			add("COALESCE(namespace,'') = ?", "") // “未归属”哨兵：查没有命名空间归属的数据
		} else {
			add("namespace = ?", f.Namespace)
		}
	}
	if f.Team != "" {
		add("team = ?", f.Team)
	}
	if f.Service != "" {
		add("service = ?", f.Service)
	}
	if f.App != "" {
		// 老数据 app 为空：按 service 兜底，保证 ml_app:svc 仍能查到历史
		c = append(c, "COALESCE(NULLIF(app,''), service) = ?")
		a = append(a, f.App)
	}
	if f.Agent != "" {
		add("agent = ?", f.Agent)
	}
	if f.Status != "" {
		add("status = ?", f.Status)
	}
	if f.UserID != "" {
		add("user_id = ?", f.UserID)
	}
	if f.Session != "" {
		add("session_id = ?", f.Session)
	}
	if f.TraceID != "" {
		add("trace_id = ?", f.TraceID)
	}
	if len(f.TraceIDs) > 0 {
		c = append(c, "trace_id IN ("+placeholders(len(f.TraceIDs))+")")
		a = append(a, toAny(f.TraceIDs)...)
	}
	if f.Model != "" {
		add("instr(models, ?) > 0", f.Model)
	}
	// kind / tool 是 span 级字段，traces 表没有这两列。
	// 之前只在 whereSpans 里处理，whereTraces 完全忽略 —— `kind:llm` 这种
	// 最常见的过滤会被静默丢掉（数据里只有 LLM 链路时看不出来，一旦混入标准
	// 服务链路，"LLM 视图"就会把全部链路都列出来）。这里补 EXISTS 子查询。
	if f.Kind != "" {
		if bit := spanKindMask(f.Kind); bit != 0 {
			c = append(c, fmt.Sprintf("(kind_mask & %d) <> 0", bit))
		} else {
			c = append(c, "EXISTS (SELECT 1 FROM spans s INDEXED BY ix_spans_trace_kind WHERE s.trace_id = traces.trace_id AND s.tenant = traces.tenant AND s.kind = ?)")
			a = append(a, f.Kind)
		}
	}
	if f.Tool != "" {
		c = append(c, "EXISTS (SELECT 1 FROM spans s INDEXED BY ix_spans_trace_tool WHERE s.trace_id = traces.trace_id AND s.tenant = traces.tenant AND s.tool_name = ?)")
		a = append(a, f.Tool)
	}
	// 评分过滤：一条链路可以有多条 eval_scores 行，所以用 EXISTS 而不是 JOIN
	// （JOIN 会把一条链路放大成多行，COUNT/分页会跟着变）。
	// ix_scores_trace 能直接把 EXISTS 落到 trace_id 上。
	if f.ScoreMin != nil || f.ScoreMax != nil {
		sql, sargs := scoreExists(f.ScoreName, f.ScoreMin, f.ScoreMax)
		c = append(c, sql)
		a = append(a, sargs...)
	}
	if f.MinDurationMs > 0 {
		add("duration_ms >= ?", f.MinDurationMs)
	}
	if f.MaxDurationMs > 0 {
		add("duration_ms <= ?", f.MaxDurationMs)
	}
	if f.MinCost > 0 {
		add("cost_usd >= ?", f.MinCost)
	}
	if f.MinTokens > 0 {
		add("(input_tokens+output_tokens) >= ?", f.MinTokens)
	}
	if f.Text != "" {
		// 全文搜索必须覆盖输入/输出：用户搜「退款」命中的是 prompt/completion，
		// 不是 "agent.run" 这种 span 名。只搜 name 时这类查询恒为 0 条，看起来像搜索坏了。
		t := "%" + strings.ToLower(f.Text) + "%"
		c = append(c, "(lower(name) LIKE ? OR lower(service) LIKE ? OR EXISTS (SELECT 1 FROM spans s INDEXED BY ix_spans_trace_kind "+
			"WHERE s.trace_id = traces.trace_id AND s.tenant = traces.tenant AND (lower(s.input_preview) LIKE ? OR lower(s.output_preview) LIKE ?)))")
		a = append(a, t, t, t, t)
	}
	for _, ex := range f.ExcludeText {
		add("lower(name) NOT LIKE ?", "%"+strings.ToLower(ex)+"%")
	}
	if f.Expr != nil {
		sql, eargs := renderTraceExpr(f.Expr)
		c = append(c, "("+sql+")")
		a = append(a, eargs...)
	}
	for field, vals := range f.In {
		col, ok := traceLeafCols[field]
		if !ok || len(vals) == 0 {
			continue
		}
		ph := make([]string, 0, len(vals))
		for _, v := range vals {
			if field == "model" {
				ph = append(ph, "lower(models) LIKE ?")
				a = append(a, "%"+strings.ToLower(v)+"%")
			} else {
				ph = append(ph, "lower("+col+") = ?")
				a = append(a, strings.ToLower(v))
			}
		}
		c = append(c, "("+strings.Join(ph, " OR ")+")")
	}
	c, a = applyExclude(c, a, f, traceExcludeCols)
	return strings.Join(c, " AND "), a
}

// scoreExists builds the eval_scores EXISTS clause used by both the flat score
// filter (whereTraces) and score leaves kept in a predicate tree (OR/NOT).
// name 为空表示不限评估器：该链路任意一条评分落在区间内即可。
func scoreExists(name string, min, max *float64) (string, []any) {
	q := "EXISTS (SELECT 1 FROM eval_scores es WHERE es.trace_id = traces.trace_id"
	var a []any
	if name != "" {
		q += " AND es.evaluator = ?"
		a = append(a, name)
	}
	switch {
	case min != nil && max != nil:
		q += " AND es.score BETWEEN ? AND ?"
		a = append(a, *min, *max)
	case min != nil:
		q += " AND es.score >= ?"
		a = append(a, *min)
	case max != nil:
		q += " AND es.score <= ?"
		a = append(a, *max)
	}
	return q + ")", a
}

func (d *DB) ListTraces(ctx context.Context, f store.Filter) ([]model.TraceSummary, int64, error) {
	f.Normalize()
	w, args := whereTraces(f)
	var total int64
	if err := d.r.QueryRowContext(ctx, "SELECT COUNT(*) FROM traces WHERE "+w, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	// 默认按时间倒序：列表的第一屏必须是“刚刚发生”的链路。
	// 只有显式 desc=0（f.DescSet 为 true 且 Desc 为 false）才升序。
	dir := "DESC"
	if f.DescSet && !f.Desc {
		dir = "ASC"
	}
	// 预览列（可选）：取这条链路里最后一个 llm span 的输入/输出。
	// 默认不查：两个相关子查询会让“宽窗口 + 无索引过滤”的调用慢一个数量级。
	preview := ""
	if f.Preview {
		preview = `,
		COALESCE((SELECT substr(s.input_preview,1,160) FROM spans s INDEXED BY ix_spans_trace_kind
			WHERE s.trace_id = traces.trace_id AND s.tenant = traces.tenant AND s.kind = 'llm'
			ORDER BY s.start_ms DESC LIMIT 1), ''),
		COALESCE((SELECT substr(s.output_preview,1,160) FROM spans s INDEXED BY ix_spans_trace_kind
			WHERE s.trace_id = traces.trace_id AND s.tenant = traces.tenant AND s.kind = 'llm'
			ORDER BY s.start_ms DESC LIMIT 1), '')`
	}
	q := fmt.Sprintf(`SELECT tenant, env, namespace, trace_id, service, agent, agent_id, agent_type, COALESCE(NULLIF(app,''), service), name, session_id, user_id,
		start_ms, end_ms, duration_ms, span_count, error_count, input_tokens, output_tokens,
		cost_usd, status, models, tools%s
		FROM traces WHERE %s ORDER BY %s %s LIMIT ? OFFSET ?`, preview,
		w, f.OrderBy, dir)
	rows, err := d.r.QueryContext(ctx, q, append(args, f.Limit, f.Offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := make([]model.TraceSummary, 0, f.Limit)
	for rows.Next() {
		var t model.TraceSummary
		var models, tools string
		dest := []any{&t.Tenant, &t.Env, &t.Namespace, &t.TraceID, &t.Service, &t.Agent, &t.AgentID, &t.AgentType, &t.App, &t.Name,
			&t.SessionID, &t.UserID, &t.StartMs, &t.EndMs, &t.DurationMs, &t.SpanCount,
			&t.ErrorCount, &t.InputTokens, &t.OutputTokens, &t.CostUSD, &t.Status,
			&models, &tools}
		if f.Preview {
			dest = append(dest, &t.PreviewIn, &t.PreviewOut)
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, 0, err
		}
		t.Models = splitNonEmpty(models)
		t.Tools = splitNonEmpty(tools)
		out = append(out, t)
	}
	return out, total, rows.Err()
}

func splitNonEmpty(s string) []string {
	if s == "" {
		return nil
	}
	return strings.Split(s, ",")
}

func (d *DB) traceRowSummary(ctx context.Context, tenant, traceID string) (*model.TraceSummary, error) {
	var t model.TraceSummary
	var status, models, tools string
	err := d.r.QueryRowContext(ctx, `SELECT tenant, env, namespace, trace_id, service, agent, agent_id, agent_type,
		COALESCE(NULLIF(app,''), service), name, session_id, user_id, start_ms, end_ms, duration_ms,
		span_count, error_count, input_tokens, output_tokens, cost_usd, status, models, tools
		FROM traces WHERE tenant = ? AND trace_id = ? LIMIT 1`, tenant, traceID).Scan(
		&t.Tenant, &t.Env, &t.Namespace, &t.TraceID, &t.Service, &t.Agent, &t.AgentID, &t.AgentType,
		&t.App, &t.Name, &t.SessionID, &t.UserID, &t.StartMs, &t.EndMs, &t.DurationMs,
		&t.SpanCount, &t.ErrorCount, &t.InputTokens, &t.OutputTokens, &t.CostUSD, &status, &models, &tools)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	t.Status = model.Status(status)
	t.Models = splitNonEmpty(models)
	t.Tools = splitNonEmpty(tools)
	return &t, nil
}

func (d *DB) GetTrace(ctx context.Context, tenant, traceID string) (*model.TraceDetail, error) {
	// 详情按 trace_id 查时必须限定租户：没传 tenant 时使用默认租户，
	// 不能把不同租户的同 trace_id span 混在一起。
	if tenant == "" {
		tenant = "default"
	}
	f := store.Filter{Tenant: tenant, TraceID: traceID, FromMs: 0, ToMs: time.Now().UnixMilli() + 86400_000}
	// 明细页专用上限：默认 500 会把超大链路静默截半（实测 1501 span 只回 500）。
	// 上限再高由前端虚拟滚动承接；> 上限时前端展示截断提示。
	f.Limit = 5000
	spans, total, err := d.ListSpans(ctx, f)
	if err != nil {
		return nil, err
	}
	if len(spans) == 0 {
		return nil, store.ErrNotFound
	}
	det := &model.TraceDetail{Spans: spans}
	// 以 traces 表的汇总行为准：span 明细最多取 5000 条，超大链路从明细现算
	// token/cost/error 会失真；同时该行才有 namespace/app/agent_id/agent_type
	// 等完整归属字段。旧库尚未生成 traces 行时才回退到 span 汇总。
	rowSum, err := d.traceRowSummary(ctx, tenant, traceID)
	if err != nil {
		return nil, err
	}
	var sum model.TraceSummary
	if rowSum != nil {
		sum = *rowSum
		if sum.SpanCount == 0 {
			sum.SpanCount = total
		}
	} else {
		sum = model.TraceSummary{TraceID: traceID, Tenant: tenant, Status: model.StatusOK, SpanCount: total}
		models := map[string]struct{}{}
		tools := map[string]struct{}{}
		for _, sp := range spans {
			if sum.StartMs == 0 || sp.StartMs < sum.StartMs {
				sum.StartMs = sp.StartMs
			}
			if sp.EndMs > sum.EndMs {
				sum.EndMs = sp.EndMs
			}
			if sp.Status == model.StatusError {
				sum.ErrorCount++
			}
			sum.InputTokens += sp.InputTokens
			sum.OutputTokens += sp.OutputTokens
			sum.CostUSD += sp.CostUSD
			// 任意 span 可兜底归属字段；根 span 非空时覆盖。
			if sum.Namespace == "" && sp.Namespace != "" {
				sum.Namespace = sp.Namespace
			}
			if sum.App == "" && sp.App != "" {
				sum.App = sp.App
			}
			if sum.Agent == "" && sp.Agent != "" {
				sum.Agent = sp.Agent
			}
			if sum.AgentID == "" && sp.AgentID != "" {
				sum.AgentID = sp.AgentID
			}
			if sum.AgentType == "" && sp.AgentType != "" {
				sum.AgentType = sp.AgentType
			}
			if sp.IsRoot() {
				if sp.Service != "" {
					sum.Service = sp.Service
				}
				if sp.Agent != "" {
					sum.Agent = sp.Agent
				}
				if sp.Name != "" {
					sum.Name = sp.Name
				}
				if sp.SessionID != "" {
					sum.SessionID = sp.SessionID
				}
				if sp.UserID != "" {
					sum.UserID = sp.UserID
				}
				if sp.Env != "" {
					sum.Env = sp.Env
				}
				if sp.Namespace != "" {
					sum.Namespace = sp.Namespace
				}
				if sp.App != "" {
					sum.App = sp.App
				}
				if sp.AgentID != "" {
					sum.AgentID = sp.AgentID
				}
				if sp.AgentType != "" {
					sum.AgentType = sp.AgentType
				}
			}
			if sp.Model != "" {
				models[sp.Model] = struct{}{}
			}
			if sp.ToolName != "" {
				tools[sp.ToolName] = struct{}{}
			}
		}
		sum.DurationMs = sum.EndMs - sum.StartMs
		if sum.App == "" {
			sum.App = sum.Service
		}
		if sum.ErrorCount > 0 {
			sum.Status = model.StatusError
		}
		sum.Models = keys(models)
		sum.Tools = keys(tools)
	}
	det.Summary = sum
	det.SelfTimeMs, det.CriticalPathMs, det.Bottleneck = model.ComputeTraceDetail(spans)
	return det, nil
}

// coveredByChildren returns how much of the span's [start,end] window is
// covered by its children (union of intervals, clipped).
func coveredByChildren(parent *model.Span, iv [][2]int64) int64 {
	if len(iv) == 0 {
		return 0
	}
	clipped := make([][2]int64, 0, len(iv))
	for _, x := range iv {
		lo, hi := x[0], x[1]
		if lo < parent.StartMs {
			lo = parent.StartMs
		}
		if hi > parent.EndMs {
			hi = parent.EndMs
		}
		if hi > lo {
			clipped = append(clipped, [2]int64{lo, hi})
		}
	}
	sort.Slice(clipped, func(i, j int) bool { return clipped[i][0] < clipped[j][0] })
	var covered int64
	curLo, curHi := clipped[0][0], clipped[0][1]
	for _, x := range clipped[1:] {
		if x[0] <= curHi {
			if x[1] > curHi {
				curHi = x[1]
			}
			continue
		}
		covered += curHi - curLo
		curLo, curHi = x[0], x[1]
	}
	covered += curHi - curLo
	return covered
}

// criticalPath returns the longest root-to-leaf chain measured in self time,
// plus the span that contributes the most self time (the bottleneck).
func criticalPath(spans []*model.Span, self map[string]int64) (int64, string) {
	byID := make(map[string]*model.Span, len(spans))
	for _, s := range spans {
		byID[s.SpanID] = s
	}
	memo := map[string]int64{}
	var walk func(id string) int64
	walk = func(id string) int64 {
		if v, ok := memo[id]; ok {
			return v
		}
		s := byID[id]
		if s == nil {
			return 0
		}
		best := int64(0)
		for _, c := range spans {
			if c.ParentID == id {
				if v := walk(c.SpanID); v > best {
					best = v
				}
			}
		}
		memo[id] = self[id] + best
		return memo[id]
	}
	var total int64
	var bottleneck string
	var maxSelf int64
	for _, s := range spans {
		if s.ParentID == "" || byID[s.ParentID] == nil {
			if v := walk(s.SpanID); v > total {
				total = v
			}
		}
		if self[s.SpanID] > maxSelf {
			maxSelf = self[s.SpanID]
			bottleneck = s.SpanID
		}
	}
	return total, bottleneck
}

func (d *DB) ListSpans(ctx context.Context, f store.Filter) ([]*model.Span, int64, error) {
	if f.Limit <= 0 || f.Limit > 5000 {
		f.Limit = 500
	}
	w, args := whereSpans(f)
	var total int64
	if err := d.r.QueryRowContext(ctx, "SELECT COUNT(*) FROM spans WHERE "+w, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	dir := "ASC"
	if f.Desc {
		dir = "DESC"
	}
	q := `SELECT tenant, env, namespace, trace_id, span_id, parent_id, session_id, user_id, service, agent,
		name, kind, span_kind, start_ms, end_ms, duration_ms, status, error_type, error_msg, gen_ai_system,
		model, input_tokens, output_tokens, cost_usd, finish_reason, tool_name, prompt_name,
		prompt_version, retry_count, cache_hit, attrs, input_preview, output_preview, events
		FROM spans WHERE ` + w + ` ORDER BY start_ms ` + dir + ` LIMIT ? OFFSET ?`
	rows, err := d.r.QueryContext(ctx, q, append(args, f.Limit, f.Offset)...)
	if err != nil {
		return nil, 0, err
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
			return nil, 0, err
		}
		s.CacheHit = cacheHit == 1
		_ = json.Unmarshal([]byte(attrs), &s.Attrs)
		_ = json.Unmarshal([]byte(events), &s.Events)
		out = append(out, s)
	}
	return out, total, rows.Err()
}

func (d *DB) overviewRaw(ctx context.Context, f store.Filter) (*model.Overview, error) {
	w, args := whereTraces(f)
	o := &model.Overview{FromMs: f.FromMs, ToMs: f.ToMs}
	var errCount, inTok, outTok int64
	var sumDur int64
	err := d.r.QueryRowContext(ctx, `SELECT COUNT(*),
		COALESCE(SUM(CASE WHEN error_count>0 THEN 1 ELSE 0 END),0),
		COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
		COALESCE(SUM(cost_usd),0), COALESCE(SUM(span_count),0), COALESCE(SUM(duration_ms),0)
		FROM traces WHERE `+w, args...).Scan(&o.Traces, &errCount, &inTok, &outTok, &o.CostUSD, &o.Spans, &sumDur)
	o.Tokens = inTok + outTok
	if err != nil {
		return nil, err
	}
	o.Errors = errCount
	if o.Traces > 0 {
		o.AvgMs = float64(sumDur) / float64(o.Traces)
		o.ErrorRate = float64(o.Errors) / float64(o.Traces) * 100
		o.SuccessRate = 100 - o.ErrorRate
		o.AvgCost = o.CostUSD / float64(o.Traces)
	}
	histW, histArgs := whereTraces(f)
	histSQL := fmt.Sprintf(`SELECT %s FROM traces WHERE %s`, histSelect(""), histW)
	counts := make([]int64, 16)
	dest := make([]any, 0, 16)
	for i := range counts {
		dest = append(dest, &counts[i])
	}
	if err := d.r.QueryRowContext(ctx, histSQL, histArgs...).Scan(dest...); err == nil {
		o.P50 = pctFromHist(counts, 0.50)
		o.P95 = pctFromHist(counts, 0.95)
		o.P99 = pctFromHist(counts, 0.99)
	}
	// 直方图是插值（12 条链路能算出 3040ms，真实 2100ms）：滚动窗口不大时
	// 用明细精确分位覆盖，保证"概览 p95"与"应用/服务行 p95"一致。
	if f.ToMs-f.FromMs <= 24*3600_000 {
		if p50, p95, p99, err := d.percentiles(ctx, histW, histArgs); err == nil && p95 > 0 {
			o.P50, o.P95, o.P99 = p50, p95, p99
		}
	}

	// Session aggregates come from the (small) sessions table — never from a
	// DISTINCT over raw spans, which is what made the fallback pathological.
	sessWhere := "end_ms>=? AND start_ms<=?"
	sessArgs := []any{f.FromMs, f.ToMs}
	if f.Tenant != "" {
		sessWhere += " AND tenant=?"
		sessArgs = append(sessArgs, f.Tenant)
	}
	// 按 app/model/agent 收窄时会话数必须跟着收窄，否则概览的"会话数"与
	// 会话列表对不上（按应用筛完还是全站会话）。
	if f.App != "" || f.Model != "" || f.Agent != "" {
		sw, sargs := whereTraces(f)
		_ = d.r.QueryRowContext(ctx,
			"SELECT COUNT(DISTINCT session_id), COALESCE(AVG(turns),0) FROM sessions WHERE session_id IN (SELECT session_id FROM traces WHERE "+sw+" AND session_id <> '')",
			sargs...).Scan(&o.Sessions, &o.AvgTurns)
	} else {
		_ = d.r.QueryRowContext(ctx,
			"SELECT COUNT(*), COALESCE(AVG(turns),0) FROM sessions WHERE "+sessWhere,
			sessArgs...).Scan(&o.Sessions, &o.AvgTurns)
	}

	ws, argsS := whereSpans(f)
	var toolOK, toolAll int64
	_ = d.r.QueryRowContext(ctx, `SELECT
		COALESCE(SUM(CASE WHEN status='ok' THEN 1 ELSE 0 END),0), COUNT(*)
		FROM spans WHERE kind='tool' AND `+ws, argsS...).Scan(&toolOK, &toolAll)
	if toolAll > 0 {
		o.ToolSuccessRate = float64(toolOK) / float64(toolAll) * 100
	}
	return o, nil
}

func (d *DB) percentiles(ctx context.Context, w string, args []any) (float64, float64, float64, error) {
	q := `WITH x AS (
		SELECT duration_ms AS v, ROW_NUMBER() OVER (ORDER BY duration_ms) rn, COUNT(*) OVER () n
		FROM traces WHERE ` + w + `
	) SELECT COALESCE(MAX(CASE WHEN rn <= (n*50+99)/100 THEN v END),0),
	         COALESCE(MAX(CASE WHEN rn <= (n*95+99)/100 THEN v END),0),
	         COALESCE(MAX(CASE WHEN rn <= (n*99+99)/100 THEN v END),0) FROM x`
	var p50, p95, p99 float64
	err := d.r.QueryRowContext(ctx, q, args...).Scan(&p50, &p95, &p99)
	return p50, p95, p99, err
}

func (d *DB) seriesRaw(ctx context.Context, f store.Filter, stepMs int64) ([]model.TimePoint, error) {
	if stepMs <= 0 {
		stepMs = 60_000
	}
	w, args := whereSpans(f)
	q := fmt.Sprintf(`SELECT (start_ms/?)*? AS b, COUNT(*),
		COALESCE(SUM(CASE WHEN status='error' THEN 1 ELSE 0 END),0),
		COALESCE(SUM(input_tokens+output_tokens),0),
		COALESCE(SUM(cost_usd),0), COALESCE(SUM(duration_ms),0), %s
		FROM spans WHERE %s GROUP BY b ORDER BY b`, histSelect(""), w)
	a := []any{stepMs, stepMs}
	a = append(a, args...)
	rows, err := d.r.QueryContext(ctx, q, a...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.TimePoint
	for rows.Next() {
		var p model.TimePoint
		var sumDur int64
		counts := make([]int64, 16)
		dest := []any{&p.TsMs, &p.Count, &p.Errors, &p.Tokens, &p.CostUSD, &sumDur}
		for i := range counts {
			dest = append(dest, &counts[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		if p.Count > 0 {
			p.AvgMs = float64(sumDur) / float64(p.Count)
		}
		p.P50 = pctFromHist(counts, 0.50)
		p.P95 = pctFromHist(counts, 0.95)
		p.P99 = pctFromHist(counts, 0.99)
		out = append(out, p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TsMs < out[j].TsMs })
	return out, rows.Err()
}

func (d *DB) breakdownRaw(ctx context.Context, f store.Filter, field string) ([]model.BreakdownRow, error) {
	col, ok := store.BreakdownFields[field]
	if !ok {
		return nil, fmt.Errorf("unsupported breakdown field %q", field)
	}
	w, args := whereSpans(f)
	// 与 rollup 路径保持同一套维度口径：model/prompt/provider 只统计模型调用，
	// 且空值不产生 (unknown) 行。之前只有 rollup 路径加了这两个条件，
	// 走明细时同一次调用会被 agent 根 span 数两遍（8 → 16）。
	if cond, cargs := kindCond(f, field); cond != "" {
		w += cond
		args = append(args, cargs...)
	}
	if dropIfNotApplicable(field) {
		if col2, ok := store.BreakdownFields[field]; ok && col2 != "" {
			w += " AND " + col2 + " <> ''"
		}
	}
	// Single pass with a 16-bucket histogram: no sort, no window functions, so
	// this stays fast (and memory-flat) even over hundreds of thousands of rows.
	q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(unknown)') k, COUNT(*),
		COALESCE(SUM(CASE WHEN status='error' THEN 1 ELSE 0 END),0),
		COALESCE(SUM(duration_ms),0),
		COALESCE(SUM(input_tokens),0), COALESCE(SUM(output_tokens),0),
		COALESCE(SUM(cost_usd),0), %s
		FROM spans WHERE %s GROUP BY k ORDER BY 2 DESC LIMIT 50`, col, histSelect(""), w)
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []model.BreakdownRow
	var total int64
	for rows.Next() {
		var r model.BreakdownRow
		var sumDur int64
		counts := make([]int64, 16)
		dest := []any{&r.Key, &r.Count, &r.Errors, &sumDur, &r.TokensIn, &r.TokensOut, &r.CostUSD}
		for i := range counts {
			dest = append(dest, &counts[i])
		}
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		r.Tokens = r.TokensIn + r.TokensOut
		if r.Count > 0 {
			r.AvgMs = float64(sumDur) / float64(r.Count)
		}
		r.P95 = pctFromHist(counts, 0.95)
		total += r.Count
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	for i := range out {
		if total > 0 {
			out[i].Share = float64(out[i].Count) / float64(total) * 100
		}
	}
	return out, nil
}

func (d *DB) facetsRaw(ctx context.Context, f store.Filter) ([]store.Facet, error) {
	fields := []struct{ name, col string }{
		{"status", "status"}, {"kind", "kind"}, {"model", "model"},
		{"tool", "tool_name"}, {"service", "service"}, {"env", "env"},
		{"agent", "agent"}, {"provider", "gen_ai_system"},
	}
	var out []store.Facet
	for _, fld := range fields {
		q := fmt.Sprintf(`SELECT COALESCE(NULLIF(%s,''),'(none)') v, COUNT(*) c,
			COALESCE(SUM(CASE WHEN status='error' THEN 1 ELSE 0 END),0) e
			FROM spans WHERE %s GROUP BY v ORDER BY c DESC LIMIT 12`, fld.col, mustWhere(f))
		rows, err := d.r.QueryContext(ctx, q, mustArgs(f)...)
		if err != nil {
			return nil, err
		}
		facet := store.Facet{Field: fld.name}
		for rows.Next() {
			var it store.FacetItem
			if err := rows.Scan(&it.Value, &it.Count, &it.Errors); err != nil {
				rows.Close()
				return nil, err
			}
			facet.Items = append(facet.Items, it)
		}
		rows.Close()
		if len(facet.Items) > 0 {
			out = append(out, facet)
		}
	}
	markOutliers(out)
	return out, nil
}

func mustWhere(f store.Filter) string { w, _ := whereSpans(f); return w }
func mustArgs(f store.Filter) []any   { _, a := whereSpans(f); return a }

func (d *DB) ListSessions(ctx context.Context, f store.Filter) ([]model.Session, int64, error) {
	f.Normalize()
	var c []string
	var a []any
	// 会话是跨时间的对象：只要和窗口有交集就应出现（end_ms >= from AND start_ms <= to）。
	// 之前只按 start_ms 过滤，窗口开始时已经在进行的会话会被整条漏掉。
	c = append(c, "end_ms >= ? AND start_ms <= ?")
	a = append(a, f.FromMs, f.ToMs)
	if f.Tenant != "" {
		c = append(c, "tenant = ?")
		a = append(a, f.Tenant)
	}
	if f.UserID != "" {
		c = append(c, "user_id = ?")
		a = append(a, f.UserID)
	}
	if f.Agent != "" {
		c = append(c, "agent = ?")
		a = append(a, f.Agent)
	}
	// 命名空间作用域：sessions 表没有 namespace 列，用同一批链路的 session_id 反查，
	// 否则切命名空间后会话数/轮次仍是全局的（和链路/应用口径不一致）。
	if f.Namespace != "" {
		if f.Namespace == "-" {
			c = append(c, "session_id IN (SELECT DISTINCT session_id FROM traces WHERE COALESCE(namespace,'') = '' AND session_id <> '' AND tenant = sessions.tenant)")
		} else {
			c = append(c, "session_id IN (SELECT DISTINCT session_id FROM traces WHERE namespace = ? AND session_id <> '' AND tenant = sessions.tenant)")
			a = append(a, f.Namespace)
		}
	}
	// 应用筛选：sessions 表没有 app 列，同样用链路反查（口径与 /applications 一致）
	if f.App != "" {
		c = append(c, "session_id IN (SELECT DISTINCT session_id FROM traces WHERE app = ? AND session_id <> '' AND tenant = sessions.tenant)")
		a = append(a, f.App)
	}
	// 服务筛选：sessions 表没有 service 列，用同一批链路的 session_id 反查
	// （与上面的 namespace 同一套写法，否则 `?service=x` 会被静默忽略）。
	if f.Service != "" {
		c = append(c, "session_id IN (SELECT DISTINCT session_id FROM traces WHERE service = ? AND session_id <> '' AND tenant = sessions.tenant)")
		a = append(a, f.Service)
	}
	// 会话级筛选（最少轮次/含错误/最小成本/最短时长/文本）直接落在 sessions 的
	// 聚合列上：COUNT(*) 与列表用同一个 WHERE，避免“列表 5 条、总数 20”。
	if f.MinTurns > 0 {
		c = append(c, "turns >= ?")
		a = append(a, f.MinTurns)
	}
	if f.HasError {
		c = append(c, "error_count > 0")
	}
	if f.MinCost > 0 {
		c = append(c, "cost_usd >= ?")
		a = append(a, f.MinCost)
	}
	if f.MinDurationMs > 0 {
		c = append(c, "(end_ms - start_ms) >= ?")
		a = append(a, f.MinDurationMs)
	}
	if f.SessionText != "" {
		c = append(c, "(lower(session_id) LIKE ? OR lower(user_id) LIKE ? OR lower(agent) LIKE ?)")
		t := "%" + strings.ToLower(f.SessionText) + "%"
		a = append(a, t, t, t)
	}
	w := strings.Join(c, " AND ")
	var total int64
	if err := d.r.QueryRowContext(ctx, "SELECT COUNT(*) FROM sessions WHERE "+w, a...).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := d.r.QueryContext(ctx, `SELECT tenant, session_id, user_id, agent, type, start_ms, end_ms,
		turns, traces, error_count, input_tokens, output_tokens, cost_usd, satisfaction
		FROM sessions WHERE `+w+` ORDER BY start_ms DESC LIMIT ? OFFSET ?`, append(a, f.Limit, f.Offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	var out []model.Session
	for rows.Next() {
		var s model.Session
		if err := rows.Scan(&s.Tenant, &s.SessionID, &s.UserID, &s.Agent, &s.Type, &s.StartMs, &s.EndMs,
			&s.Turns, &s.Traces, &s.ErrorCount, &s.InputTokens, &s.OutputTokens, &s.CostUSD,
			&s.Satisfaction); err != nil {
			return nil, 0, err
		}
		// 状态是派生值：一个会话里只要有一条链路报错就是 error（口径与列表一致）。
		if s.ErrorCount > 0 {
			s.Status = "error"
		} else {
			s.Status = "normal"
		}
		out = append(out, s)
	}
	return out, total, rows.Err()
}

func (d *DB) SessionTraces(ctx context.Context, tenant, sessionID string, f store.Filter) ([]model.TraceSummary, error) {
	f.Tenant, f.Session = tenant, sessionID
	f.OrderBy, f.Desc = "start_ms", false
	t, _, err := d.ListTraces(ctx, f)
	return t, err
}

// TableStats reports per-table row counts and sizes. Counting 1M+ rows costs
// seconds, so the snapshot is persisted and refreshed in the background: the
// storage page must never block on it.
func (d *DB) TableStats(ctx context.Context) ([]store.TableStat, error) {
	d.tsMu.Lock()
	if d.tsCache != nil {
		out := d.tsCache
		stale := time.Since(d.tsAt) > 2*time.Minute
		d.tsMu.Unlock()
		if stale {
			go func() { _, _ = d.refreshTableStats(context.Background()) }()
		}
		return out, nil
	}
	d.tsMu.Unlock()
	return d.refreshTableStats(ctx)
}

// cachedTableBytes returns per-table on-disk bytes (data + indexes), or nil
// when the cache is cold/stale.
func (d *DB) cachedTableBytes() map[string]int64 {
	d.tbMu.Lock()
	defer d.tbMu.Unlock()
	if d.tbCache == nil || time.Since(d.tbAt) > 30*time.Minute {
		// Cold cache after a restart: reuse the last persisted scan.
		var raw string
		if err := d.r.QueryRow("SELECT v FROM meta WHERE k='table_bytes'").Scan(&raw); err == nil {
			var m map[string]int64
			if json.Unmarshal([]byte(raw), &m) == nil && len(m) > 0 {
				d.tbCache, d.tbAt = m, time.Now()
				return m
			}
		}
		return nil
	}
	return d.tbCache
}

// refreshTableBytes attributes every dbstat page to its owning table.
func (d *DB) refreshTableBytes(ctx context.Context) (map[string]int64, error) {
	owner := map[string]string{} // object name (table or index) -> table
	if rows, err := d.r.QueryContext(ctx, "SELECT name, tbl_name FROM sqlite_master WHERE type IN ('table','index')"); err == nil {
		for rows.Next() {
			var n, t string
			if rows.Scan(&n, &t) == nil {
				owner[n] = t
			}
		}
		rows.Close()
	}
	per := map[string]int64{}
	rows, err := d.r.QueryContext(ctx, "SELECT name, SUM(pgsize) FROM dbstat GROUP BY name")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var n string
		var b int64
		if rows.Scan(&n, &b) != nil {
			continue
		}
		t, ok := owner[n]
		if !ok {
			t = n
		}
		per[t] += b
	}
	d.tbMu.Lock()
	d.tbCache, d.tbAt = per, time.Now()
	d.tbMu.Unlock()
	if b, err := json.Marshal(per); err == nil {
		_, _ = d.w.ExecContext(ctx,
			"INSERT INTO meta(k,v) VALUES('table_bytes',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", string(b))
	}
	return per, rows.Err()
}

func (d *DB) refreshTableStats(ctx context.Context) ([]store.TableStat, error) {
	// Enumerate the real schema instead of a hardcoded list (rollup / alert /
	// ai tables were missing), and attribute index pages to their table via
	// dbstat.tbl_name — the old code split the file size evenly across six
	// tables, so every table claimed 173 MB.
	rows, err := d.r.QueryContext(ctx, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
	if err != nil {
		return nil, err
	}
	var names []string
	for rows.Next() {
		var n string
		if rows.Scan(&n) == nil {
			names = append(names, n)
		}
	}
	rows.Close()

	// dbstat has no tbl_name column in this driver build, and a full scan of a
	// 600 MB file takes ~16 s — so map index→table ourselves and cache the
	// result for 10 minutes, refreshing in the background.
	bytesByTable := d.cachedTableBytes()
	if bytesByTable == nil {
		go func() { _, _ = d.refreshTableBytes(context.Background()) }()
	}

	timeCols := []string{"start_ms", "bucket_ms", "ts_ms", "at_ms", "created_ms", "time_ms", "started_ms", "first_ms", "last_seen_ms"}
	var out []store.TableStat
	for _, t := range names {
		st := store.TableStat{Name: t, Bytes: bytesByTable[t]}
		if err := d.r.QueryRowContext(ctx, "SELECT COUNT(*) FROM \""+t+"\"").Scan(&st.Rows); err != nil {
			continue
		}
		for _, col := range timeCols {
			var min, max int64
			q := "SELECT COALESCE(MIN(\"" + col + "\"),0), COALESCE(MAX(\"" + col + "\"),0) FROM \"" + t + "\""
			if err := d.r.QueryRowContext(ctx, q).Scan(&min, &max); err == nil && max > 0 {
				st.OldestMs, st.NewestMs = min, max
				break
			}
		}
		out = append(out, st)
	}
	d.tsMu.Lock()
	d.tsCache, d.tsAt = out, time.Now()
	d.tsMu.Unlock()
	if b, err := json.Marshal(out); err == nil {
		_, _ = d.w.ExecContext(ctx,
			"INSERT INTO meta(k,v) VALUES('table_stats',?) ON CONFLICT(k) DO UPDATE SET v=excluded.v", string(b))
	}
	return out, nil
}

// loadTableStatsSnapshot restores the persisted snapshot so the first request
// after a restart is instant.
func (d *DB) loadTableStatsSnapshot(ctx context.Context) {
	var v string
	if err := d.r.QueryRowContext(ctx, "SELECT v FROM meta WHERE k='table_stats'").Scan(&v); err != nil || v == "" {
		return
	}
	var out []store.TableStat
	if err := json.Unmarshal([]byte(v), &out); err != nil || len(out) == 0 {
		return
	}
	d.tsMu.Lock()
	d.tsCache, d.tsAt = out, time.Now().Add(-3*time.Minute) // mark stale → refresh soon
	d.tsMu.Unlock()
}

func (d *DB) Problems(ctx context.Context, f store.Filter) ([]Problem, error) {
	// 到点自动解除忽略（Datadog 的 "Ignore for 24h" 语义）
	_, _ = d.w.ExecContext(ctx, `UPDATE problems SET status='open', ignore_until_ms=0
		WHERE status='ignored' AND ignore_until_ms > 0 AND ignore_until_ms < ?`, time.Now().UnixMilli())
	var c []string
	var a []any
	if f.Tenant != "" {
		c = append(c, "tenant = ?")
		a = append(a, f.Tenant)
	}
	if f.Status != "" {
		c = append(c, "status = ?")
		a = append(a, f.Status)
	}
	// 服务过滤：异常页与链路/服务页要能按同一个服务收窄（problems 表本身有 service 列）
	if f.Service != "" {
		c = append(c, "service = ?")
		a = append(a, f.Service)
	}
	// 时间窗按「最近一次出现」过滤：切 1h / 7d 必须真的看到不同的问题集合
	if f.FromMs > 0 {
		c = append(c, "last_ms >= ?")
		a = append(a, f.FromMs)
	}
	if f.ToMs > 0 {
		c = append(c, "last_ms <= ?")
		a = append(a, f.ToMs)
	}
	w := "1=1"
	if len(c) > 0 {
		w = strings.Join(c, " AND ")
	}
	rows, err := d.r.QueryContext(ctx, `SELECT id, tenant, service, title, severity, status,
		root_cause, impact, evidence, suggestion, first_ms, last_ms, count, cost_impact, assignee,
		category, root_entity, impacted, events, duration_ms, closed_ms, frequent,
		COALESCE(ignore_until_ms,0), COALESCE(ignore_reason,'')
		FROM problems WHERE `+w+` ORDER BY last_ms DESC LIMIT 200`, a...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Problem
	for rows.Next() {
		var p Problem
		if err := rows.Scan(&p.ID, &p.Tenant, &p.Service, &p.Title, &p.Severity, &p.Status,
			&p.RootCause, &p.Impact, &p.Evidence, &p.Suggestion, &p.FirstMs, &p.LastMs,
			&p.Count, &p.CostImpact, &p.Assignee,
			&p.Category, &p.RootEntity, &p.Impacted, &p.Events, &p.DurationMs, &p.ClosedMs, &p.Frequent,
			&p.IgnoreUntilMs, &p.IgnoreReason); err != nil {
			return nil, err
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

type Problem = store.Problem

// SetProblemStatus transitions a problem and closes it out with a timestamp.
func (d *DB) SetProblemStatus(ctx context.Context, id, status string, atMs int64) error {
	if status == "ignored" {
		_, err := d.w.ExecContext(ctx, `UPDATE problems SET status='ignored' WHERE id=?`, id)
		return err
	}
	if status == "closed" {
		_, err := d.w.ExecContext(ctx, `UPDATE problems SET status='closed', closed_ms=?,
			duration_ms=MAX(0, ?-first_ms) WHERE id=?`, atMs, atMs, id)
		return err
	}
	_, err := d.w.ExecContext(ctx, `UPDATE problems SET status=? WHERE id=?`, status, id)
	return err
}

// SetProblemIgnore stores the snooze window and reason.
func (d *DB) SetProblemIgnore(ctx context.Context, id string, untilMs int64, reason string) error {
	_, err := d.w.ExecContext(ctx, "UPDATE problems SET ignore_until_ms=?, ignore_reason=? WHERE id=?", untilMs, reason, id)
	return err
}

// SetProblemAssignee sets the triage owner.
func (d *DB) SetProblemAssignee(ctx context.Context, id, assignee string) error {
	_, err := d.w.ExecContext(ctx, "UPDATE problems SET assignee=? WHERE id=?", assignee, id)
	return err
}

// AppendProblemEvent pushes one event onto the problem timeline.
func (d *DB) AppendProblemEvent(ctx context.Context, id string, ev store.ProblemEvent) error {
	b, err := json.Marshal(ev)
	if err != nil {
		return err
	}
	_, err = d.w.ExecContext(ctx,
		`UPDATE problems SET events=json_insert(events,'$[#]',json(?)) WHERE id=?`, string(b), id)
	return err
}

// CloseStaleProblems closes problems that stopped being detected: without this
// the board fills with issues that were fixed hours ago.
func (d *DB) CloseStaleProblems(ctx context.Context, olderThanMs int64) (int64, error) {
	now := time.Now().UnixMilli()
	res, err := d.w.ExecContext(ctx,
		`UPDATE problems SET status='closed', closed_ms=?,
		 duration_ms=MAX(0, last_ms-first_ms),
		 events=json_insert(events, '$[#]', json_object('ts_ms', ?, 'kind', 'recovery',
		   'message', '自动关闭：恢复或不再检测到'))
		 WHERE status='open' AND last_ms < ?`, now, now, olderThanMs)
	if err != nil {
		return 0, err
	}
	n, _ := res.RowsAffected()
	return n, nil
}

func (d *DB) UpsertProblem(ctx context.Context, p *store.Problem) error {
	// Keep the original open/last-seen bookkeeping: an update must not move
	// first_ms forward (that would reset "duration"), and a closed problem must
	// reopen only when the detector sees it again.
	_, err := d.w.ExecContext(ctx, `INSERT INTO problems
		(id, tenant, service, title, severity, status, root_cause, impact, evidence, suggestion,
		 first_ms, last_ms, count, cost_impact, assignee,
		 category, root_entity, impacted, events, duration_ms, closed_ms, frequent)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
		 status='open',
		 closed_ms=0,
		 last_ms=MAX(problems.last_ms, excluded.last_ms),
		 count=excluded.count,
		 cost_impact=problems.cost_impact+excluded.cost_impact,
		 severity=excluded.severity,
		 title=excluded.title,
		 service=excluded.service,
		 root_cause=excluded.root_cause,
		 impact=excluded.impact,
		 evidence=excluded.evidence,
		 suggestion=excluded.suggestion,
		 category=excluded.category,
		 root_entity=excluded.root_entity,
		 impacted=excluded.impacted,
		 -- Keep the timeline history: reopening appends an "open", a long-running
		 -- problem appends an hourly "update"; never overwrite (it used to reset
		 -- the whole timeline on every scan).
		 events=CASE
		   WHEN problems.status='closed' THEN json_insert(problems.events,'$[#]',
		     json_object('ts_ms',excluded.last_ms,'kind','open','message',excluded.title))
		   WHEN excluded.last_ms-problems.last_ms > 3600000 THEN json_insert(problems.events,'$[#]',
		     json_object('ts_ms',excluded.last_ms,'kind','update','message',excluded.title))
		   ELSE problems.events END,
		 frequent=CASE
		   WHEN problems.status='closed' AND problems.closed_ms>0
		        AND excluded.last_ms-problems.closed_ms < 86400000
		   THEN problems.frequent+1 ELSE problems.frequent END,
		 duration_ms=excluded.last_ms-problems.first_ms`,
		p.ID, p.Tenant, p.Service, p.Title, p.Severity, p.Status, p.RootCause, p.Impact,
		p.Evidence, p.Suggestion, p.FirstMs, p.LastMs, p.Count, p.CostImpact, p.Assignee,
		p.Category, p.RootEntity, p.Impacted, p.Events, p.DurationMs, p.ClosedMs, p.Frequent)
	return err
}

func (d *DB) AppendAudit(ctx context.Context, e *store.AuditEntry) error {
	_, err := d.w.ExecContext(ctx, `INSERT INTO audit_log (ts_ms, user, role, action, target, detail, ip)
		VALUES (?,?,?,?,?,?,?)`, e.TsMs, e.User, e.Role, e.Action, e.Target, e.Detail, e.IP)
	return err
}

func (d *DB) AuditLog(ctx context.Context, f store.Filter) ([]store.AuditEntry, error) {
	f.Normalize()
	rows, err := d.r.QueryContext(ctx, `SELECT id, ts_ms, user, role, action, target, detail, ip
		FROM audit_log WHERE ts_ms>=? AND ts_ms<=? ORDER BY ts_ms DESC LIMIT ? OFFSET ?`,
		f.FromMs, f.ToMs, f.Limit, f.Offset)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.AuditEntry
	for rows.Next() {
		var e store.AuditEntry
		if err := rows.Scan(&e.ID, &e.TsMs, &e.User, &e.Role, &e.Action, &e.Target, &e.Detail, &e.IP); err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, rows.Err()
}

// ---------------------------------------------------------------------------
// AI investigations
// ---------------------------------------------------------------------------

func (d *DB) SaveAIInvestigation(ctx context.Context, inv *store.AIInvestigation) error {
	_, err := d.w.ExecContext(ctx, `INSERT INTO ai_investigations
		(id, tenant, kind, target, model, status, verdict, confidence, pack_hash,
		 input_json, output_json, prompt_tokens, output_tokens, latency_ms, error, created_ms, created_by)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
		inv.ID, inv.Tenant, inv.Kind, inv.Target, inv.Model, inv.Status, inv.Verdict,
		inv.Confidence, inv.PackHash, inv.InputJSON, inv.OutputJSON,
		inv.PromptTokens, inv.OutputTokens, inv.LatencyMs, inv.Error, inv.CreatedMs, inv.CreatedBy)
	return err
}

func (d *DB) GetAIInvestigation(ctx context.Context, id string) (*store.AIInvestigation, error) {
	row := d.r.QueryRowContext(ctx, `SELECT id, tenant, kind, target, model, status, verdict,
		confidence, pack_hash, input_json, output_json, prompt_tokens, output_tokens, latency_ms,
		error, created_ms, created_by FROM ai_investigations WHERE id = ?`, id)
	var inv store.AIInvestigation
	if err := row.Scan(&inv.ID, &inv.Tenant, &inv.Kind, &inv.Target, &inv.Model, &inv.Status,
		&inv.Verdict, &inv.Confidence, &inv.PackHash, &inv.InputJSON, &inv.OutputJSON,
		&inv.PromptTokens, &inv.OutputTokens, &inv.LatencyMs, &inv.Error, &inv.CreatedMs, &inv.CreatedBy); err != nil {
		return nil, err
	}
	return &inv, nil
}

func (d *DB) ListAIInvestigations(ctx context.Context, limit int) ([]store.AIInvestigation, error) {
	if limit <= 0 || limit > 200 {
		limit = 30
	}
	rows, err := d.r.QueryContext(ctx, `SELECT id, tenant, kind, target, model, status, verdict,
		confidence, created_ms, prompt_tokens, output_tokens, latency_ms, error
		FROM ai_investigations ORDER BY created_ms DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.AIInvestigation
	for rows.Next() {
		var inv store.AIInvestigation
		if err := rows.Scan(&inv.ID, &inv.Tenant, &inv.Kind, &inv.Target, &inv.Model, &inv.Status,
			&inv.Verdict, &inv.Confidence, &inv.CreatedMs, &inv.PromptTokens, &inv.OutputTokens,
			&inv.LatencyMs, &inv.Error); err != nil {
			return nil, err
		}
		out = append(out, inv)
	}
	return out, rows.Err()
}
