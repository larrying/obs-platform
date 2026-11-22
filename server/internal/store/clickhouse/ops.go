package clickhouse

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

func (d *DB) insertRows(ctx context.Context, table string, cols string, rows []any) error {
	if len(rows) == 0 {
		return nil
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, r := range rows {
		if err := enc.Encode(r); err != nil {
			return err
		}
	}
	sql := fmt.Sprintf("INSERT INTO %s (%s) FORMAT JSONEachRow\n%s", table, cols, buf.String())
	_, err := d.post(ctx, sql, nil)
	return err
}

func (d *DB) deleteByID(ctx context.Context, table, id string) error {
	b := &q{}
	sql := "ALTER TABLE " + table + " DELETE WHERE id = " + b.s(id)
	_, err := d.post(ctx, sql, b.argsList())
	return err
}

// ---------------------------------------------------------------------------
// Problems (Insights)
// ---------------------------------------------------------------------------

func (d *DB) Problems(ctx context.Context, f store.Filter) ([]store.Problem, error) {
	b := &q{}
	b.write("SELECT id, tenant, service, title, severity, status, root_cause, impact, evidence," +
		" suggestion, first_ms, last_ms, count, cost_impact, assignee, category, root_entity," +
		" impacted, events, duration_ms, closed_ms, frequent FROM problems FINAL WHERE 1=1")
	if f.Tenant != "" {
		b.write(" AND tenant = " + b.s(f.Tenant))
	}
	if f.Status != "" {
		b.write(" AND status = " + b.s(f.Status))
	}
	b.write(" ORDER BY last_ms DESC LIMIT 200")
	var out []store.Problem
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.Problem{
			ID: rawString(row, "id"), Tenant: rawString(row, "tenant"), Service: rawString(row, "service"),
			Title: rawString(row, "title"), Severity: rawString(row, "severity"), Status: rawString(row, "status"),
			RootCause: rawString(row, "root_cause"), Impact: rawString(row, "impact"),
			Evidence: rawString(row, "evidence"), Suggestion: rawString(row, "suggestion"),
			FirstMs: rawInt(row, "first_ms"), LastMs: rawInt(row, "last_ms"),
			Count: rawInt(row, "count"), CostImpact: rawFloat(row, "cost_impact"),
			Assignee: rawString(row, "assignee"),
			Category: rawString(row, "category"), RootEntity: rawString(row, "root_entity"),
			Impacted: rawString(row, "impacted"), Events: rawString(row, "events"),
			DurationMs: rawInt(row, "duration_ms"), ClosedMs: rawInt(row, "closed_ms"),
			Frequent: rawInt(row, "frequent"),
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

// SetProblemIgnore is a no-op for the ClickHouse driver (problems live in SQLite).
func (d *DB) SetProblemIgnore(ctx context.Context, id string, untilMs int64, reason string) error {
	return nil
}

// SetProblemAssignee is a no-op for the ClickHouse driver.
func (d *DB) SetProblemAssignee(ctx context.Context, id, assignee string) error { return nil }

// SetProblemStatus rewrites the problem row with the new status (Replacing).
func (d *DB) SetProblemStatus(ctx context.Context, id, status string, atMs int64) error {
	list, err := d.Problems(ctx, store.Filter{})
	if err != nil {
		return err
	}
	for i := range list {
		if list[i].ID != id {
			continue
		}
		p := list[i]
		p.Status = status
		if status == "closed" {
			p.ClosedMs = atMs
			p.DurationMs = atMs - p.FirstMs
		}
		return d.UpsertProblem(ctx, &p)
	}
	return nil
}

// AppendProblemEvent rewrites the row with one more timeline event.
func (d *DB) AppendProblemEvent(ctx context.Context, id string, ev store.ProblemEvent) error {
	list, err := d.Problems(ctx, store.Filter{})
	if err != nil {
		return err
	}
	for i := range list {
		if list[i].ID != id {
			continue
		}
		p := list[i]
		var evs []store.ProblemEvent
		_ = json.Unmarshal([]byte(p.Events), &evs)
		evs = append(evs, ev)
		b, _ := json.Marshal(evs)
		p.Events = string(b)
		return d.UpsertProblem(ctx, &p)
	}
	return nil
}

// BackfillErrors is a no-op: ClickHouse scans raw spans fast enough.
func (d *DB) BackfillErrors(ctx context.Context) {}

// CloseStaleProblems closes problems that stopped being detected.
func (d *DB) CloseStaleProblems(ctx context.Context, olderThanMs int64) (int64, error) {
	// Mutation (async) — the problems table is small, so this is cheap.
	sql := "ALTER TABLE problems UPDATE status='closed' WHERE status='open' AND last_ms < " +
		fmt.Sprintf("%d", olderThanMs) + " SETTINGS mutations_sync=0"
	if _, err := d.post(ctx, sql, nil); err != nil {
		return 0, err
	}
	return 0, nil
}

func (d *DB) UpsertProblem(ctx context.Context, p *store.Problem) error {
	row := map[string]any{
		"id": p.ID, "tenant": p.Tenant, "service": p.Service, "title": p.Title,
		"severity": p.Severity, "status": p.Status, "root_cause": p.RootCause,
		"impact": p.Impact, "evidence": p.Evidence, "suggestion": p.Suggestion,
		"first_ms": p.FirstMs, "last_ms": p.LastMs, "count": p.Count,
		"cost_impact": p.CostImpact, "assignee": p.Assignee,
		"category": p.Category, "root_entity": p.RootEntity, "impacted": p.Impacted,
		"events": p.Events, "duration_ms": p.DurationMs, "closed_ms": p.ClosedMs,
		"frequent": p.Frequent,
	}
	return d.insertRows(ctx, "problems",
		"id,tenant,service,title,severity,status,root_cause,impact,evidence,suggestion,first_ms,last_ms,count,cost_impact,assignee,category,root_entity,impacted,events,duration_ms,closed_ms,frequent",
		[]any{row})
}

// ---------------------------------------------------------------------------
// Audit
// ---------------------------------------------------------------------------

func (d *DB) AppendAudit(ctx context.Context, e *store.AuditEntry) error {
	row := map[string]any{"ts_ms": e.TsMs, "user": e.User, "role": e.Role,
		"action": e.Action, "target": e.Target, "detail": e.Detail, "ip": e.IP}
	return d.insertRows(ctx, "audit_log", "ts_ms,user,role,action,target,detail,ip", []any{row})
}

func (d *DB) AuditLog(ctx context.Context, f store.Filter) ([]store.AuditEntry, error) {
	b := &q{}
	b.write("SELECT ts_ms, user, role, action, target, detail, ip FROM audit_log WHERE ts_ms >= " +
		b.i(f.FromMs) + " AND ts_ms <= " + b.i(f.ToMs) + " ORDER BY ts_ms DESC LIMIT " + b.i(int64(f.Limit)))
	var out []store.AuditEntry
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.AuditEntry{
			TsMs: rawInt(row, "ts_ms"), User: rawString(row, "user"), Role: rawString(row, "role"),
			Action: rawString(row, "action"), Target: rawString(row, "target"),
			Detail: rawString(row, "detail"), IP: rawString(row, "ip"),
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------------------------------------------------------------------------
// Alerting
// ---------------------------------------------------------------------------

func (d *DB) AlertRules(ctx context.Context, tenant string) ([]store.AlertRule, error) {
	b := &q{}
	b.write("SELECT id, tenant, name, metric, comparator, threshold, window_s, for_s, severity," +
		" scope, channels, enabled, last_fired_ms FROM alert_rules FINAL WHERE 1=1")
	if tenant != "" {
		b.write(" AND tenant = " + b.s(tenant))
	}
	b.write(" ORDER BY name")
	var out []store.AlertRule
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		r := store.AlertRule{
			ID: rawString(row, "id"), Tenant: rawString(row, "tenant"), Name: rawString(row, "name"),
			Metric: rawString(row, "metric"), Comparator: rawString(row, "comparator"),
			Threshold: rawFloat(row, "threshold"), WindowS: int(rawInt(row, "window_s")),
			ForS: int(rawInt(row, "for_s")), Severity: rawString(row, "severity"),
			Enabled: rawInt(row, "enabled") == 1, LastFiredMs: rawInt(row, "last_fired_ms"),
		}
		_ = jsonUnmarshal(row["scope"], &r.Scope)
		_ = jsonUnmarshal(row["channels"], &r.Channels)
		out = append(out, r)
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) SaveAlertRule(ctx context.Context, r *store.AlertRule) error {
	scope, _ := json.Marshal(r.Scope)
	chans, _ := json.Marshal(r.Channels)
	enabled := 0
	if r.Enabled {
		enabled = 1
	}
	row := map[string]any{
		"id": r.ID, "tenant": r.Tenant, "name": r.Name, "metric": r.Metric,
		"comparator": r.Comparator, "threshold": r.Threshold, "window_s": r.WindowS,
		"for_s": r.ForS, "severity": r.Severity, "scope": string(scope),
		"channels": string(chans), "enabled": enabled, "last_fired_ms": r.LastFiredMs,
		"updated_ms": time.Now().UnixMilli(),
	}
	return d.insertRows(ctx, "alert_rules",
		"id,tenant,name,metric,comparator,threshold,window_s,for_s,severity,scope,channels,enabled,last_fired_ms,updated_ms",
		[]any{row})
}

func (d *DB) DeleteAlertRule(ctx context.Context, id string) error {
	return d.deleteByID(ctx, "alert_rules", id)
}

// AlertsInWindow 在 ClickHouse 驱动上暂不支持窗口过滤，退化为全量（与 Alerts 等价）。
func (d *DB) AlertsInWindow(ctx context.Context, status string, limit int, fromMs, toMs int64) ([]store.Alert, error) {
	return d.Alerts(ctx, status, limit)
}

func (d *DB) Alerts(ctx context.Context, status string, limit int) ([]store.Alert, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	b := &q{}
	b.write("SELECT id, rule_id, rule_name, tenant, title, severity, status, message, value, threshold," +
		" started_ms, ended_ms, silenced, notified FROM alerts FINAL WHERE 1=1")
	if status != "" && status != "all" {
		b.write(" AND status = " + b.s(status))
	}
	b.write(" ORDER BY started_ms DESC LIMIT " + b.i(int64(limit)))
	var out []store.Alert
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.Alert{
			ID: rawString(row, "id"), RuleID: rawString(row, "rule_id"), RuleName: rawString(row, "rule_name"),
			Tenant: rawString(row, "tenant"), Title: rawString(row, "title"), Severity: rawString(row, "severity"),
			Status: rawString(row, "status"), Message: rawString(row, "message"),
			Value: rawFloat(row, "value"), Threshold: rawFloat(row, "threshold"),
			StartedMs: rawInt(row, "started_ms"), EndedMs: rawInt(row, "ended_ms"),
			Silenced: rawInt(row, "silenced") == 1, Notified: rawInt(row, "notified") == 1,
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) SaveAlert(ctx context.Context, a *store.Alert) error {
	silenced, notified := 0, 0
	if a.Silenced {
		silenced = 1
	}
	if a.Notified {
		notified = 1
	}
	row := map[string]any{
		"id": a.ID, "rule_id": a.RuleID, "rule_name": a.RuleName, "tenant": a.Tenant,
		"title": a.Title, "severity": a.Severity, "status": a.Status, "message": a.Message,
		"value": a.Value, "threshold": a.Threshold, "started_ms": a.StartedMs,
		"ended_ms": a.EndedMs, "silenced": silenced, "notified": notified,
		"updated_ms": time.Now().UnixMilli(),
	}
	return d.insertRows(ctx, "alerts",
		"id,rule_id,rule_name,tenant,title,severity,status,message,value,threshold,started_ms,ended_ms,silenced,notified,updated_ms",
		[]any{row})
}

// UpdateAlertStatus reads the current row (FINAL) and re-inserts it with the
// new status; ReplacingMergeTree keeps the newest version.
func (d *DB) UpdateAlertStatus(ctx context.Context, id, status string) error {
	if status != "open" && status != "ack" && status != "closed" {
		return fmt.Errorf("invalid status %q", status)
	}
	b := &q{}
	b.write("SELECT id, rule_id, rule_name, tenant, title, severity, status, message, value, threshold," +
		" started_ms, ended_ms, silenced, notified FROM alerts FINAL WHERE id = " + b.s(id) + " LIMIT 1")
	var a store.Alert
	found := false
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		found = true
		a = store.Alert{
			ID: rawString(row, "id"), RuleID: rawString(row, "rule_id"), RuleName: rawString(row, "rule_name"),
			Tenant: rawString(row, "tenant"), Title: rawString(row, "title"), Severity: rawString(row, "severity"),
			Status: rawString(row, "status"), Message: rawString(row, "message"),
			Value: rawFloat(row, "value"), Threshold: rawFloat(row, "threshold"),
			StartedMs: rawInt(row, "started_ms"), EndedMs: rawInt(row, "ended_ms"),
			Silenced: rawInt(row, "silenced") == 1, Notified: rawInt(row, "notified") == 1,
		}
		return nil
	}); err != nil {
		return err
	}
	if !found {
		return store.ErrNotFound
	}
	a.Status = status
	if status == "closed" {
		a.EndedMs = time.Now().UnixMilli()
	}
	return d.SaveAlert(ctx, &a)
}

func (d *DB) Channels(ctx context.Context) ([]store.Channel, error) {
	b := &q{}
	b.write("SELECT id, name, type, config, enabled, created_ms, last_sent_ms, last_error FROM alert_channels FINAL ORDER BY name")
	var out []store.Channel
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		c := store.Channel{
			ID: rawString(row, "id"), Name: rawString(row, "name"), Type: rawString(row, "type"),
			Enabled: rawInt(row, "enabled") == 1, CreatedMs: rawInt(row, "created_ms"),
			LastSentMs: rawInt(row, "last_sent_ms"), LastError: rawString(row, "last_error"),
		}
		_ = jsonUnmarshal(row["config"], &c.Config)
		out = append(out, c)
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) SaveChannel(ctx context.Context, c *store.Channel) error {
	cfg, _ := json.Marshal(c.Config)
	enabled := 0
	if c.Enabled {
		enabled = 1
	}
	row := map[string]any{"id": c.ID, "name": c.Name, "type": c.Type, "config": string(cfg),
		"enabled": enabled, "created_ms": c.CreatedMs, "last_sent_ms": c.LastSentMs,
		"last_error": c.LastError, "updated_ms": time.Now().UnixMilli()}
	return d.insertRows(ctx, "alert_channels",
		"id,name,type,config,enabled,created_ms,last_sent_ms,last_error,updated_ms", []any{row})
}

func (d *DB) DeleteChannel(ctx context.Context, id string) error {
	return d.deleteByID(ctx, "alert_channels", id)
}

func (d *DB) MarkChannelResult(ctx context.Context, id string, when int64, errMsg string) error {
	list, err := d.Channels(ctx)
	if err != nil {
		return err
	}
	for _, c := range list {
		if c.ID == id {
			c.LastSentMs = when
			c.LastError = errMsg
			return d.SaveChannel(ctx, &c)
		}
	}
	return nil
}

func (d *DB) Silences(ctx context.Context) ([]store.Silence, error) {
	b := &q{}
	b.write("SELECT id, matchers, start_ms, end_ms, comment, creator, created_ms FROM silences FINAL ORDER BY start_ms DESC")
	var out []store.Silence
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		s := store.Silence{
			ID: rawString(row, "id"), StartMs: rawInt(row, "start_ms"), EndMs: rawInt(row, "end_ms"),
			Comment: rawString(row, "comment"), Creator: rawString(row, "creator"),
			CreatedMs: rawInt(row, "created_ms"),
		}
		_ = jsonUnmarshal(row["matchers"], &s.Matchers)
		out = append(out, s)
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) SaveSilence(ctx context.Context, s *store.Silence) error {
	m, _ := json.Marshal(s.Matchers)
	row := map[string]any{"id": s.ID, "matchers": string(m), "start_ms": s.StartMs,
		"end_ms": s.EndMs, "comment": s.Comment, "creator": s.Creator,
		"created_ms": s.CreatedMs, "updated_ms": time.Now().UnixMilli()}
	return d.insertRows(ctx, "silences",
		"id,matchers,start_ms,end_ms,comment,creator,created_ms,updated_ms", []any{row})
}

func (d *DB) DeleteSilence(ctx context.Context, id string) error {
	return d.deleteByID(ctx, "silences", id)
}

// TraceDistribution buckets the window's trace durations.
func (d *DB) TraceDistribution(ctx context.Context, f store.Filter) ([]store.HistBucket, error) {
	edges := []float64{0, 25, 50, 100, 200, 400, 800, 1600, 3200, 6400, 12800, 25600, 51200, 102400, 204800, 409600, 1e9}
	// ClickHouse has no trace-level table: ListTraces aggregates spans by
	// trace_id at query time, so the histogram must do the same. The old query
	// read "FROM traces", a table that only exists in the SQLite schema, so the
	// endpoint returned 500 on every ClickHouse deployment.
	var parts []string
	for i := 0; i < 16; i++ {
		parts = append(parts, fmt.Sprintf(
			"countIf(d >= %v AND d < %v) AS c%d", edges[i], edges[i+1], i))
		parts = append(parts, fmt.Sprintf(
			"countIf(d >= %v AND d < %v AND f > 0) AS e%d", edges[i], edges[i+1], i))
	}
	wb := &q{}
	wb.write("SELECT " + strings.Join(parts, ",") + " FROM (" +
		"SELECT trace_id, (max(end_ms) - min(start_ms)) AS d, max(if(status = 'error', 1, 0)) AS f" +
		" FROM spans WHERE start_ms >= " + wb.i(f.FromMs) + " AND start_ms <= " + wb.i(f.ToMs))
	if f.Tenant != "" {
		wb.write(" AND tenant = " + wb.s(f.Tenant))
	}
	if f.Service != "" {
		wb.write(" AND service = " + wb.s(f.Service))
	}
	wb.write(" GROUP BY trace_id)")
	var out []store.HistBucket
	if err := d.queryJSON(ctx, wb.String(), wb.argsList(), func(row map[string]jsonRaw) error {
		for i := 0; i < 16; i++ {
			out = append(out, store.HistBucket{
				FromMs: edges[i], ToMs: edges[i+1],
				Count:  rawInt(row, fmt.Sprintf("c%d", i)),
				Errors: rawInt(row, fmt.Sprintf("e%d", i)),
			})
		}
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

// ---------------------------------------------------------------------------
// AI investigations
// ---------------------------------------------------------------------------

func (d *DB) SaveAIInvestigation(ctx context.Context, inv *store.AIInvestigation) error {
	row := map[string]any{
		"id": inv.ID, "tenant": inv.Tenant, "kind": inv.Kind, "target": inv.Target,
		"model": inv.Model, "status": inv.Status, "verdict": inv.Verdict,
		"confidence": inv.Confidence, "pack_hash": inv.PackHash,
		"input_json": inv.InputJSON, "output_json": inv.OutputJSON,
		"prompt_tokens": inv.PromptTokens, "output_tokens": inv.OutputTokens,
		"latency_ms": inv.LatencyMs, "error": inv.Error, "created_ms": inv.CreatedMs,
		"created_by": inv.CreatedBy,
	}
	return d.insertRows(ctx, "ai_investigations",
		"id,tenant,kind,target,model,status,verdict,confidence,pack_hash,input_json,output_json,prompt_tokens,output_tokens,latency_ms,error,created_ms,created_by",
		[]any{row})
}

func (d *DB) GetAIInvestigation(ctx context.Context, id string) (*store.AIInvestigation, error) {
	b := &q{}
	b.write("SELECT id, tenant, kind, target, model, status, verdict, confidence, pack_hash, input_json, output_json," +
		" prompt_tokens, output_tokens, latency_ms, error, created_ms, created_by FROM ai_investigations FINAL" +
		" WHERE id = " + b.s(id) + " LIMIT 1")
	var out *store.AIInvestigation
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = &store.AIInvestigation{
			ID: rawString(row, "id"), Tenant: rawString(row, "tenant"), Kind: rawString(row, "kind"),
			Target: rawString(row, "target"), Model: rawString(row, "model"), Status: rawString(row, "status"),
			Verdict: rawString(row, "verdict"), Confidence: rawFloat(row, "confidence"),
			PackHash: rawString(row, "pack_hash"), InputJSON: rawString(row, "input_json"),
			OutputJSON: rawString(row, "output_json"), PromptTokens: int(rawInt(row, "prompt_tokens")),
			OutputTokens: int(rawInt(row, "output_tokens")), LatencyMs: rawInt(row, "latency_ms"),
			Error: rawString(row, "error"), CreatedMs: rawInt(row, "created_ms"),
			CreatedBy: rawString(row, "created_by"),
		}
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

func (d *DB) ListAIInvestigations(ctx context.Context, limit int) ([]store.AIInvestigation, error) {
	if limit <= 0 || limit > 200 {
		limit = 30
	}
	b := &q{}
	b.write("SELECT id, kind, target, model, status, verdict, confidence, created_ms," +
		" prompt_tokens, output_tokens, latency_ms, error FROM ai_investigations FINAL" +
		" ORDER BY created_ms DESC LIMIT " + b.i(int64(limit)))
	var out []store.AIInvestigation
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.AIInvestigation{
			ID: rawString(row, "id"), Kind: rawString(row, "kind"), Target: rawString(row, "target"),
			Model: rawString(row, "model"), Status: rawString(row, "status"),
			Verdict: rawString(row, "verdict"), Confidence: rawFloat(row, "confidence"),
			CreatedMs: rawInt(row, "created_ms"), PromptTokens: int(rawInt(row, "prompt_tokens")),
			OutputTokens: int(rawInt(row, "output_tokens")), LatencyMs: rawInt(row, "latency_ms"),
			Error: rawString(row, "error"),
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

// PromptUsage groups span traffic by prompt name/version (ClickHouse).
func (d *DB) PromptUsage(ctx context.Context, f store.Filter) ([]store.PromptUsageRow, error) {
	b := &q{}
	b.write("SELECT prompt_name, prompt_version, count() AS cnt, countIf(status='error') AS errs," +
		" avg(duration_ms) AS avg_ms, sum(cost_usd) AS cost, sum(input_tokens+output_tokens) AS tokens" +
		" FROM obs.spans WHERE prompt_name <> '' AND start_ms >= " + b.i(f.FromMs) +
		" AND start_ms < " + b.i(f.ToMs))
	if f.Service != "" {
		b.write(" AND service = " + b.s(f.Service))
	}
	b.write(" GROUP BY prompt_name, prompt_version ORDER BY cnt DESC LIMIT 200")
	var out []store.PromptUsageRow
	err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.PromptUsageRow{
			Name: rawString(row, "prompt_name"), Version: rawString(row, "prompt_version"),
			Count: rawInt(row, "cnt"), Errors: rawInt(row, "errs"),
			AvgMs: rawFloat(row, "avg_ms"), CostUSD: rawFloat(row, "cost"), Tokens: rawInt(row, "tokens"),
		})
		return nil
	})
	return out, err
}

// VerifyRollup is a no-op on ClickHouse (ReplacingMergeTree merges rows).
func (d *DB) VerifyRollup(ctx context.Context, hours int) int { return 0 }

// SaveWebhookDelivery / ListWebhookDeliveries live in SQLite (control-plane
// style data); the ClickHouse driver keeps them in memory-free no-ops.
func (d *DB) SaveWebhookDelivery(ctx context.Context, w store.WebhookDelivery) error {
	rows := []any{map[string]any{
		"id": w.ID, "alert_id": w.AlertID, "fingerprint": w.Fingerprint, "event": w.Event,
		"attempt": w.Attempt, "code": w.Code, "error": w.Error, "ts_ms": w.TsMs, "payload": w.Payload,
	}}
	return d.insertRows(ctx, "webhook_deliveries",
		"id,alert_id,fingerprint,event,attempt,code,error,ts_ms,payload", rows)
}

func (d *DB) ListWebhookDeliveries(ctx context.Context, limit int) ([]store.WebhookDelivery, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	b := &q{}
	b.write("SELECT id, alert_id, fingerprint, event, attempt, code, error, ts_ms, payload" +
		" FROM webhook_deliveries ORDER BY ts_ms DESC LIMIT " + b.i(int64(limit)))
	out := []store.WebhookDelivery{}
	err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.WebhookDelivery{
			ID: rawInt(row, "id"), AlertID: rawString(row, "alert_id"),
			Fingerprint: rawString(row, "fingerprint"), Event: rawString(row, "event"),
			Attempt: int(rawInt(row, "attempt")), Code: int(rawInt(row, "code")),
			Error: rawString(row, "error"), TsMs: rawInt(row, "ts_ms"),
			Payload: rawString(row, "payload"),
		})
		return nil
	})
	return out, err
}

// ApplyRetention 把保留期落到 CH 的 TTL 上（schema 里的 TTL 是默认值）。
func (d *DB) ApplyRetention(ctx context.Context, contentDays, metaDays int) error {
	if contentDays <= 0 {
		contentDays = 7
	}
	if metaDays <= 0 {
		metaDays = 30
	}
	stmts := []string{
		fmt.Sprintf("ALTER TABLE obs.spans MODIFY TTL toDateTime(start_ms / 1000) + INTERVAL %d DAY", metaDays),
		fmt.Sprintf("ALTER TABLE obs.spans MODIFY COLUMN input_preview String DEFAULT '' CODEC(ZSTD(3)) TTL toDateTime(start_ms / 1000) + INTERVAL %d DAY", contentDays),
		fmt.Sprintf("ALTER TABLE obs.spans MODIFY COLUMN output_preview String DEFAULT '' CODEC(ZSTD(3)) TTL toDateTime(start_ms / 1000) + INTERVAL %d DAY", contentDays),
		fmt.Sprintf("ALTER TABLE obs.spans MODIFY COLUMN events String DEFAULT '[]' CODEC(ZSTD(3)) TTL toDateTime(start_ms / 1000) + INTERVAL %d DAY", contentDays),
		fmt.Sprintf("ALTER TABLE obs.traces MODIFY TTL toDateTime(start_ms / 1000) + INTERVAL %d DAY", metaDays),
		fmt.Sprintf("ALTER TABLE obs.eval_scores MODIFY TTL toDateTime(ts_ms / 1000) + INTERVAL %d DAY", metaDays),
	}
	for _, s := range stmts {
		if _, err := d.post(ctx, s, nil); err != nil {
			return err
		}
	}
	return nil
}
