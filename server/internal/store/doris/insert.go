package doris

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
)

// spanColumns 的顺序必须与 insertSpans 里的值顺序、以及 schema/001_core.sql 对齐。
var spanColumns = []string{
	"tenant", "trace_id", "span_id", "start_ms", "env", "namespace", "team",
	"parent_id", "session_id", "user_id", "service", "agent", "agent_id",
	"agent_type", "app", "app_id", "app_mode", "name", "kind", "span_kind", "end_ms", "duration_ms",
	"status", "error_type", "error_msg", "gen_ai_system", "model",
	"input_tokens", "output_tokens", "cost_usd", "finish_reason", "tool_name",
	"prompt_name", "prompt_version", "retry_count", "cache_hit", "attrs",
	"input_preview", "output_preview", "events", "ingested_ms",
}

const (
	insertChunkRows = 500 // 单条 INSERT 的行数；500×41=20500 个占位符，安全上限内
	deriveChunkIDs  = 200 // 一次 WHERE trace_id IN (...) 的 id 数
)

// InsertSpans writes spans idempotently (Unique Key MoW) and then re-derives the
// touched traces/sessions. 派生而不是“累加”，所以重复投递不会把 trace 计数翻倍；
// traces/sessions 的写入是整行覆盖（Unique Key），天然幂等。
func (d *DB) InsertSpans(ctx context.Context, spans []*model.Span) error {
	if len(spans) == 0 {
		return nil
	}
	rows := dedupeSpans(spans)
	if len(rows) == 0 {
		return nil
	}

	for start := 0; start < len(rows); start += insertChunkRows {
		end := start + insertChunkRows
		if end > len(rows) {
			end = len(rows)
		}
		if err := d.retry(ctx, func() error {
			return d.insertSpanChunk(ctx, rows[start:end])
		}); err != nil {
			return err
		}
	}

	// 派生 traces/sessions：按 batch 内涉及的 trace 重算。
	// 高并发下这是热点；P2 会把它换成有界队列 + 单飞 flush（见 deriver.go 计划），
	// 当前同步实现优先保证「写完即可见 + 幂等」。
	return d.deriveRolls(ctx, rows)
}

func dedupeSpans(in []*model.Span) []*model.Span {
	out := make([]*model.Span, 0, len(in))
	seen := make(map[string]int, len(in))
	for _, s := range in {
		if s == nil || s.TraceID == "" || s.SpanID == "" {
			continue
		}
		key := s.Tenant + "\x00" + s.TraceID + "\x00" + s.SpanID
		if i, ok := seen[key]; ok {
			out[i] = s // 同批重复投递：保留最后一条
			continue
		}
		seen[key] = len(out)
		out = append(out, s)
	}
	return out
}

func (d *DB) insertSpanChunk(ctx context.Context, spans []*model.Span) error {
	ph := make([]string, 0, len(spans))
	args := make([]any, 0, len(spans)*len(spanColumns))
	one := "(" + strings.TrimSuffix(strings.Repeat("?,", len(spanColumns)), ",") + ")"
	for _, s := range spans {
		ph = append(ph, one)
		attrs, _ := json.Marshal(s.Attrs)
		if len(attrs) == 0 {
			attrs = []byte("{}")
		}
		events, _ := json.Marshal(s.Events)
		if len(events) == 0 {
			events = []byte("[]")
		}
		cacheHit := 0
		if s.CacheHit {
			cacheHit = 1
		}
		args = append(args,
			s.Tenant, s.TraceID, s.SpanID, s.StartMs, s.Env, s.Namespace, attrString(s.Attrs, "team"),
			s.ParentID, s.SessionID, s.UserID, s.Service, s.Agent, s.AgentID,
			s.AgentType, s.App, s.AppID, s.AppMode, s.Name, string(s.Kind), s.SpanKind, s.EndMs, s.DurationMs,
			string(s.Status), s.ErrorType, s.ErrorMsg, s.GenAISystem, s.Model,
			s.InputTokens, s.OutputTokens, s.CostUSD, s.FinishReason, s.ToolName,
			s.PromptName, s.PromptVersion, s.RetryCount, cacheHit, string(attrs),
			s.InputPreview, s.OutputPreview, string(events), s.IngestedMs,
		)
	}
	query := "INSERT INTO `spans` (`" + strings.Join(spanColumns, "`,`") + "`) VALUES " + strings.Join(ph, ",")
	_, err := d.db.ExecContext(ctx, query, args...)
	if err != nil {
		return fmt.Errorf("doris: insert spans（%d 行）: %w", len(spans), err)
	}
	return nil
}

// deriveRolls 用 spans 重算 trace/session 行。重算而非累加是刻意的：
// 重复投递、跨批到达、乱序都收敛到同一结果（INV-2/INV-4）。
type tenantKey struct {
	tenant string
	id     string
}

func (d *DB) deriveRolls(ctx context.Context, spans []*model.Span) error {
	touched := make(map[tenantKey]struct{}, len(spans))
	for _, s := range spans {
		touched[tenantKey{s.Tenant, s.TraceID}] = struct{}{}
	}
	byTenant := make(map[string][]string)
	for k := range touched {
		byTenant[k.tenant] = append(byTenant[k.tenant], k.id)
	}

	sessionKeys := make(map[tenantKey]struct{})
	for tenant, ids := range byTenant {
		sort.Strings(ids)
		for start := 0; start < len(ids); start += deriveChunkIDs {
			end := start + deriveChunkIDs
			if end > len(ids) {
				end = len(ids)
			}
			aggs, err := d.loadTraceAggs(ctx, tenant, ids[start:end])
			if err != nil {
				return err
			}
			if err := d.upsertTraces(ctx, aggs); err != nil {
				return err
			}
			for _, a := range aggs {
				if a.sessionID != "" {
					sessionKeys[tenantKey{a.tenant, a.sessionID}] = struct{}{}
				}
			}
		}
	}
	if err := d.deriveSessions(ctx, sessionKeys); err != nil {
		return err
	}
	return nil
}

type traceAgg struct {
	tenant, env, namespace, team, service, agent, agentID, agentType, app, appID, appMode, name string
	sessionID, userID                                                                           string
	startMs, endMs                                                                              int64
	spans, errors                                                                               int64
	inTok, outTok                                                                               int64
	cost                                                                                        float64
	status                                                                                      string
	models, tools                                                                               map[string]struct{}
	isRoot                                                                                      int
	traceID                                                                                     string
}

func (d *DB) loadTraceAggs(ctx context.Context, tenant string, traceIDs []string) ([]*traceAgg, error) {
	ph := strings.TrimSuffix(strings.Repeat("?,", len(traceIDs)), ",")
	query := "SELECT `tenant`,`trace_id`,`env`,`namespace`,`service`,`agent`,`agent_id`,`agent_type`,`app`,`app_id`,`app_mode`,`name`," +
		"`session_id`,`user_id`,`start_ms`,`end_ms`,`status`,`model`,`tool_name`,`input_tokens`,`output_tokens`," +
		"`cost_usd`,`parent_id`,`team` FROM `spans` WHERE `tenant`=? AND `trace_id` IN (" + ph + ") ORDER BY `start_ms` ASC"
	args := make([]any, 0, len(traceIDs)+1)
	args = append(args, tenant)
	for _, id := range traceIDs {
		args = append(args, id)
	}
	rows, err := d.db.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: load trace spans: %w", err)
	}
	defer rows.Close()

	byTrace := make(map[string]*traceAgg, len(traceIDs))
	for rows.Next() {
		var (
			s                                                                                model.Span
			team                                                                             sql.NullString
			parent, status                                                                   string
			sessionID, userID, service, agent, agentID, agentType, app, appID, appMode, name string
			namespace, env                                                                   string
		)
		if err := rows.Scan(&s.Tenant, &s.TraceID, &env, &namespace, &service, &agent, &agentID, &agentType,
			&app, &appID, &appMode, &name, &sessionID, &userID, &s.StartMs, &s.EndMs, &status, &s.Model, &s.ToolName,
			&s.InputTokens, &s.OutputTokens, &s.CostUSD, &parent, &team); err != nil {
			return nil, fmt.Errorf("doris: scan trace span: %w", err)
		}
		s.Env, s.Namespace, s.Service, s.Agent, s.AgentID, s.AgentType = env, namespace, service, agent, agentID, agentType
		s.App, s.AppID, s.AppMode, s.Name, s.SessionID, s.UserID, s.ParentID = app, appID, appMode, name, sessionID, userID, parent
		s.Status = model.Status(status)

		a := byTrace[s.TraceID]
		if a == nil {
			a = &traceAgg{
				tenant: s.Tenant, traceID: s.TraceID, env: s.Env, namespace: s.Namespace, team: team.String,
				service: s.Service, agent: s.Agent, agentID: s.AgentID, agentType: s.AgentType,
				app: s.App, appID: s.AppID, appMode: s.AppMode, name: s.Name, sessionID: s.SessionID, userID: s.UserID,
				startMs: s.StartMs, endMs: s.EndMs, status: status,
				models: map[string]struct{}{}, tools: map[string]struct{}{},
			}
			byTrace[s.TraceID] = a
		}
		// 与 SQLite 的聚合规则一致：任意 span 可提供，根 span 非空时覆盖。
		if s.StartMs < a.startMs {
			a.startMs = s.StartMs
		}
		if s.EndMs > a.endMs {
			a.endMs = s.EndMs
		}
		a.spans++
		if status == string(model.StatusError) {
			a.errors++
			a.status = "error"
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
		if a.appID == "" && s.AppID != "" {
			a.appID = s.AppID
		}
		if a.appMode == "" && s.AppMode != "" {
			a.appMode = s.AppMode
		}
		if a.sessionID == "" && s.SessionID != "" {
			a.sessionID = s.SessionID
		}
		if a.userID == "" && s.UserID != "" {
			a.userID = s.UserID
		}
		if a.namespace == "" && s.Namespace != "" {
			a.namespace = s.Namespace
		}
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
			if s.AppID != "" {
				a.appID = s.AppID
			}
			if s.AppMode != "" {
				a.appMode = s.AppMode
			}
			a.sessionID, a.userID = s.SessionID, s.UserID
			a.tenant, a.env = s.Tenant, s.Env
			if s.Namespace != "" {
				a.namespace = s.Namespace
			}
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	out := make([]*traceAgg, 0, len(byTrace))
	for _, a := range byTrace {
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].traceID < out[j].traceID })
	return out, nil
}

func (d *DB) upsertTraces(ctx context.Context, aggs []*traceAgg) error {
	if len(aggs) == 0 {
		return nil
	}
	now := time.Now().UnixMilli()
	cols := []string{"tenant", "trace_id", "env", "namespace", "team", "service", "agent", "agent_id",
		"agent_type", "app", "app_id", "app_mode", "name", "session_id", "user_id", "start_ms", "end_ms", "duration_ms",
		"span_count", "error_count", "input_tokens", "output_tokens", "cost_usd", "status",
		"models", "tools", "is_root", "updated_ms"}
	ph := make([]string, 0, len(aggs))
	args := make([]any, 0, len(aggs)*len(cols))
	for _, a := range aggs {
		ph = append(ph, "("+strings.TrimSuffix(strings.Repeat("?,", len(cols)), ",")+")")
		dur := a.endMs - a.startMs
		if dur < 0 {
			dur = 0
		}
		args = append(args, a.tenant, a.traceID, a.env, a.namespace, a.team, a.service, a.agent, a.agentID,
			a.agentType, a.app, a.appID, a.appMode, a.name, a.sessionID, a.userID, a.startMs, a.endMs, dur,
			a.spans, a.errors, a.inTok, a.outTok, a.cost, a.status,
			joinSet(a.models), joinSet(a.tools), a.isRoot, now)
	}
	query := "INSERT INTO `traces` (`" + strings.Join(cols, "`,`") + "`) VALUES " + strings.Join(ph, ",")
	if _, err := d.db.ExecContext(ctx, query, args...); err != nil {
		return fmt.Errorf("doris: upsert traces（%d 行）: %w", len(aggs), err)
	}
	return nil
}

func (d *DB) deriveSessions(ctx context.Context, keys map[tenantKey]struct{}) error {
	if len(keys) == 0 {
		return nil
	}
	byTenant := make(map[string][]string)
	for k := range keys {
		byTenant[k.tenant] = append(byTenant[k.tenant], k.id)
	}
	now := time.Now().UnixMilli()
	for tenant, ids := range byTenant {
		sort.Strings(ids)
		for start := 0; start < len(ids); start += deriveChunkIDs {
			end := start + deriveChunkIDs
			if end > len(ids) {
				end = len(ids)
			}
			if err := d.deriveSessionChunk(ctx, tenant, ids[start:end], now); err != nil {
				return err
			}
		}
	}
	return nil
}

func (d *DB) deriveSessionChunk(ctx context.Context, tenant string, ids []string, now int64) error {
	ph := strings.TrimSuffix(strings.Repeat("?,", len(ids)), ",")
	query := "SELECT `tenant`,`session_id`,MAX(`user_id`),MAX(`agent`),MAX(`agent_type`),MIN(`start_ms`),MAX(`end_ms`)," +
		"SUM(`is_root`),COUNT(*),SUM(CASE WHEN `error_count`>0 THEN 1 ELSE 0 END)," +
		"SUM(`input_tokens`),SUM(`output_tokens`),SUM(`cost_usd`)," +
		"MAX(`namespace`),MAX(`env`),MAX(`service`),MAX(COALESCE(NULLIF(`app`,''),`service`)) FROM `traces` " +
		"WHERE `tenant`=? AND `session_id` IN (" + ph + ") GROUP BY `tenant`,`session_id`"
	args := make([]any, 0, len(ids)+1)
	args = append(args, tenant)
	for _, id := range ids {
		args = append(args, id)
	}
	rows, err := d.db.QueryContext(ctx, query, args...)
	if err != nil {
		return fmt.Errorf("doris: load session traces: %w", err)
	}
	defer rows.Close()

	type sess struct {
		tenant, id, user, agent, typ  string
		startMs, endMs, turns, traces int64
		errors, inTok, outTok         int64
		cost                          float64
		namespace, env, service, app  string
	}
	var out []sess
	for rows.Next() {
		var s sess
		if err := rows.Scan(&s.tenant, &s.id, &s.user, &s.agent, &s.typ, &s.startMs, &s.endMs,
			&s.turns, &s.traces, &s.errors, &s.inTok, &s.outTok, &s.cost,
			&s.namespace, &s.env, &s.service, &s.app); err != nil {
			return fmt.Errorf("doris: scan session: %w", err)
		}
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return err
	}
	if len(out) == 0 {
		return nil
	}
	cols := []string{"tenant", "session_id", "user_id", "agent", "type", "start_ms", "end_ms",
		"turns", "traces", "error_count", "input_tokens", "output_tokens", "cost_usd", "satisfaction", "updated_ms",
		"namespace", "env", "service", "app"}
	phs := make([]string, 0, len(out))
	vargs := make([]any, 0, len(out)*len(cols))
	for _, s := range out {
		phs = append(phs, "("+strings.TrimSuffix(strings.Repeat("?,", len(cols)), ",")+")")
		vargs = append(vargs, s.tenant, s.id, s.user, s.agent, s.typ, s.startMs, s.endMs,
			s.turns, s.traces, s.errors, s.inTok, s.outTok, s.cost, float64(-1), now,
			s.namespace, s.env, s.service, s.app)
	}
	ins := "INSERT INTO `sessions` (`" + strings.Join(cols, "`,`") + "`) VALUES " + strings.Join(phs, ",")
	if _, err := d.db.ExecContext(ctx, ins, vargs...); err != nil {
		return fmt.Errorf("doris: upsert sessions（%d 行）: %w", len(out), err)
	}
	return nil
}

func joinSet(m map[string]struct{}) string {
	if len(m) == 0 {
		return ""
	}
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return strings.Join(keys, ",")
}

func attrString(attrs map[string]any, key string) string {
	if attrs == nil {
		return ""
	}
	if v, ok := attrs[key]; ok {
		if s, ok := v.(string); ok {
			return s
		}
	}
	return ""
}

// retry 只重试瞬时错误：Overload/内存不足/连接抖动。SQL 语法/权限错误直接失败。
func (d *DB) retry(ctx context.Context, fn func() error) error {
	var err error
	for attempt := 0; attempt < 3; attempt++ {
		if err = fn(); err == nil {
			return nil
		}
		if !transient(err) || ctx.Err() != nil {
			return err
		}
		backoff := time.Duration(50*(1<<attempt)+rand.Intn(50)) * time.Millisecond
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(backoff):
		}
	}
	return err
}

func transient(err error) bool {
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}
	msg := strings.ToLower(err.Error())
	for _, s := range []string{"1105", "mem_limit", "too many", "overload", "timeout", "connection", "eof", "try again"} {
		if strings.Contains(msg, s) {
			return true
		}
	}
	return false
}
