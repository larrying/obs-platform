package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// ---------------- alert rules ----------------

func (d *DB) AlertRules(ctx context.Context, tenant string) ([]store.AlertRule, error) {
	q := `SELECT id, tenant, name, COALESCE(metric,'error_rate'), COALESCE(comparator,'>'),
		threshold, COALESCE(window_s,300), COALESCE(for_s,0), severity,
		COALESCE(scope,'{}'), COALESCE(channels,'[]'), enabled, COALESCE(last_fired_ms,0),
		COALESCE(group_by,''), COALESCE(no_data,'')
		FROM alert_rules`
	args := []any{}
	if tenant != "" {
		q += " WHERE tenant = ?"
		args = append(args, tenant)
	}
	q += " ORDER BY name"
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.AlertRule
	for rows.Next() {
		var r store.AlertRule
		var scope, chans string
		var enabled int
		if err := rows.Scan(&r.ID, &r.Tenant, &r.Name, &r.Metric, &r.Comparator, &r.Threshold,
			&r.WindowS, &r.ForS, &r.Severity, &scope, &chans, &enabled, &r.LastFiredMs,
			&r.GroupBy, &r.NoData); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(scope), &r.Scope)
		_ = json.Unmarshal([]byte(chans), &r.Channels)
		r.Enabled = enabled == 1
		out = append(out, r)
	}
	return out, rows.Err()
}

func (d *DB) SaveAlertRule(ctx context.Context, r *store.AlertRule) error {
	scope, _ := json.Marshal(r.Scope)
	chans, _ := json.Marshal(r.Channels)
	enabled := 0
	if r.Enabled {
		enabled = 1
	}
	_, err := d.w.ExecContext(ctx, `INSERT INTO alert_rules
		(id, tenant, name, expr, threshold, window_s, severity, enabled, channel, last_fired_ms,
		 metric, comparator, for_s, scope, channels, group_by, no_data)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
		 name=excluded.name, metric=excluded.metric, comparator=excluded.comparator,
		 threshold=excluded.threshold, window_s=excluded.window_s, for_s=excluded.for_s,
		 severity=excluded.severity, scope=excluded.scope, channels=excluded.channels,
		 enabled=excluded.enabled, group_by=excluded.group_by, no_data=excluded.no_data`,
		r.ID, r.Tenant, r.Name, r.Metric, r.Threshold, r.WindowS, r.Severity, enabled, "",
		r.LastFiredMs, r.Metric, r.Comparator, r.ForS, string(scope), string(chans), r.GroupBy, r.NoData)
	return err
}

func (d *DB) DeleteAlertRule(ctx context.Context, id string) error {
	_, err := d.w.ExecContext(ctx, "DELETE FROM alert_rules WHERE id = ?", id)
	return err
}

// ---------------- alerts ----------------

func (d *DB) Alerts(ctx context.Context, status string, limit int) ([]store.Alert, error) {
	return d.AlertsInWindow(ctx, status, limit, 0, 0)
}

// AlertsInWindow 按 started_ms 过滤，供 UI 的时间窗使用。
func (d *DB) AlertsInWindow(ctx context.Context, status string, limit int, fromMs, toMs int64) ([]store.Alert, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	q := `SELECT id, COALESCE(rule_id,''), COALESCE(rule_name,''), tenant, title, severity,
		status, COALESCE(message,''), COALESCE(value,0), COALESCE(threshold,0),
		started_ms, COALESCE(ended_ms,0), COALESCE(silenced,0), COALESCE(notified,0),
		COALESCE(grp,'')
		FROM alerts`
	args := []any{}
	var where []string
	if fromMs > 0 {
		where = append(where, "started_ms >= ?")
		args = append(args, fromMs)
	}
	if toMs > 0 {
		where = append(where, "started_ms <= ?")
		args = append(args, toMs)
	}
	if status != "" && status != "all" {
		where = append(where, "status = ?")
		args = append(args, status)
	}
	if len(where) > 0 {
		q += " WHERE " + strings.Join(where, " AND ")
	}
	q += " ORDER BY started_ms DESC LIMIT ?"
	args = append(args, limit)
	rows, err := d.r.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.Alert
	for rows.Next() {
		var a store.Alert
		var silenced, notified int
		if err := rows.Scan(&a.ID, &a.RuleID, &a.RuleName, &a.Tenant, &a.Title, &a.Severity,
			&a.Status, &a.Message, &a.Value, &a.Threshold, &a.StartedMs, &a.EndedMs,
			&silenced, &notified, &a.Group); err != nil {
			return nil, err
		}
		a.Silenced = silenced == 1
		a.Notified = notified == 1
		out = append(out, a)
	}
	return out, rows.Err()
}

func (d *DB) SaveAlert(ctx context.Context, a *store.Alert) error {
	silenced, notified := 0, 0
	if a.Silenced {
		silenced = 1
	}
	if a.Notified {
		notified = 1
	}
	_, err := d.w.ExecContext(ctx, `INSERT INTO alerts
		(id, rule_id, rule_name, tenant, title, severity, status, value, threshold, message,
		 started_ms, ended_ms, silenced, notified, grp)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET
		 value=excluded.value, threshold=excluded.threshold,
		 message=CASE WHEN excluded.message = '' THEN alerts.message ELSE excluded.message END,
		 ended_ms=excluded.ended_ms, silenced=excluded.silenced, notified=excluded.notified,
		 status=CASE WHEN alerts.status IN ('ack','closed') AND excluded.status IN ('open','nodata')
		             THEN alerts.status ELSE excluded.status END`,
		a.ID, a.RuleID, a.RuleName, a.Tenant, a.Title, a.Severity, a.Status, a.Value, a.Threshold,
		a.Message, a.StartedMs, a.EndedMs, silenced, notified, a.Group)
	return err
}

func (d *DB) UpdateAlertStatus(ctx context.Context, id, status string) error {
	if status != "open" && status != "ack" && status != "closed" && status != "nodata" {
		return fmt.Errorf("invalid status %q", status)
	}
	end := int64(0)
	if status == "closed" {
		end = time.Now().UnixMilli()
	}
	_, err := d.w.ExecContext(ctx,
		"UPDATE alerts SET status = ?, ended_ms = CASE WHEN ? > 0 THEN ? ELSE ended_ms END WHERE id = ?",
		status, end, end, id)
	return err
}

// ---------------- alert history ----------------

// alertHistoryWhere 拼告警历史的过滤条件（行查询与总数查询共用，两者永远不会不一致）。
func alertHistoryWhere(q store.AlertHistoryQuery) (string, []any) {
	var where []string
	args := []any{}
	if q.FromMs > 0 {
		where = append(where, "a.started_ms >= ?")
		args = append(args, q.FromMs)
	}
	if q.ToMs > 0 {
		where = append(where, "a.started_ms <= ?")
		args = append(args, q.ToMs)
	}
	if q.Status != "" && q.Status != "all" {
		where = append(where, "a.status = ?")
		args = append(args, q.Status)
	}
	if sevs := splitCSV(q.Severity); len(sevs) > 0 {
		ph := make([]string, len(sevs))
		for i, s := range sevs {
			ph[i] = "?"
			args = append(args, s)
		}
		where = append(where, "a.severity IN ("+strings.Join(ph, ",")+")")
	}
	if len(where) == 0 {
		return "", args
	}
	return " WHERE " + strings.Join(where, " AND "), args
}

func splitCSV(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// alertHistorySelect 的列顺序与 scanAlertHistory 一致。alerts 表没有 service/namespace/env，
// 它们只能来自命中规则的 scope（规则被删了就是空串，不猜）。
const alertHistorySelect = `SELECT a.id, COALESCE(a.rule_id,''),
	COALESCE(NULLIF(a.rule_name,''), r.name, ''), a.severity, a.status,
	COALESCE(a.message,''), a.started_ms, COALESCE(a.ended_ms,0), COALESCE(r.scope,'{}')
	FROM alerts a LEFT JOIN alert_rules r ON r.id = a.rule_id`

func scanAlertHistory(rows *sql.Rows) ([]store.AlertHistoryRow, error) {
	out := []store.AlertHistoryRow{}
	for rows.Next() {
		var h store.AlertHistoryRow
		var scope string
		if err := rows.Scan(&h.ID, &h.RuleID, &h.RuleName, &h.Severity, &h.Status, &h.Message,
			&h.StartedMs, &h.ResolvedMs, &scope); err != nil {
			return nil, err
		}
		var m map[string]string
		if json.Unmarshal([]byte(scope), &m) == nil {
			h.Service, h.Namespace, h.Env = m["service"], m["namespace"], m["env"]
		}
		out = append(out, h)
	}
	return out, rows.Err()
}

// AlertHistory 按 started_ms 倒序返回告警历史，total 是同一组过滤条件下不受 limit 限制的总数。
func (d *DB) AlertHistory(ctx context.Context, q store.AlertHistoryQuery) ([]store.AlertHistoryRow, int, error) {
	if q.Limit <= 0 {
		q.Limit = 200
	}
	if q.Limit > 500 {
		q.Limit = 500
	}
	where, args := alertHistoryWhere(q)
	var total int
	if err := d.r.QueryRowContext(ctx, "SELECT COUNT(*) FROM alerts a"+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := d.r.QueryContext(ctx,
		alertHistorySelect+where+" ORDER BY a.started_ms DESC LIMIT ?", append(args, q.Limit)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	items, err := scanAlertHistory(rows)
	if err != nil {
		return nil, 0, err
	}
	return items, total, nil
}

// AlertHistoryByID 读一条告警历史；不存在时返回 store.ErrNotFound（handler 转 404）。
func (d *DB) AlertHistoryByID(ctx context.Context, id string) (*store.AlertHistoryRow, error) {
	rows, err := d.r.QueryContext(ctx, alertHistorySelect+" WHERE a.id = ?", id)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items, err := scanAlertHistory(rows)
	if err != nil {
		return nil, err
	}
	if len(items) == 0 {
		return nil, store.ErrNotFound
	}
	return &items[0], nil
}

// ---------------- channels ----------------

func (d *DB) Channels(ctx context.Context) ([]store.Channel, error) {
	rows, err := d.r.QueryContext(ctx, `SELECT id, name, type, COALESCE(config,'{}'), enabled,
		COALESCE(created_ms,0), COALESCE(last_sent_ms,0), COALESCE(last_error,'')
		FROM alert_channels ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.Channel
	for rows.Next() {
		var c store.Channel
		var cfg string
		var enabled int
		if err := rows.Scan(&c.ID, &c.Name, &c.Type, &cfg, &enabled, &c.CreatedMs, &c.LastSentMs, &c.LastError); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(cfg), &c.Config)
		c.Enabled = enabled == 1
		out = append(out, c)
	}
	return out, rows.Err()
}

func (d *DB) SaveChannel(ctx context.Context, c *store.Channel) error {
	cfg, _ := json.Marshal(c.Config)
	enabled := 0
	if c.Enabled {
		enabled = 1
	}
	_, err := d.w.ExecContext(ctx, `INSERT INTO alert_channels
		(id, name, type, config, enabled, created_ms)
		VALUES (?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, type=excluded.type,
		 config=excluded.config, enabled=excluded.enabled`,
		c.ID, c.Name, c.Type, string(cfg), enabled, c.CreatedMs)
	return err
}

func (d *DB) DeleteChannel(ctx context.Context, id string) error {
	_, err := d.w.ExecContext(ctx, "DELETE FROM alert_channels WHERE id = ?", id)
	return err
}

func (d *DB) MarkChannelResult(ctx context.Context, id string, when int64, errMsg string) error {
	_, err := d.w.ExecContext(ctx,
		"UPDATE alert_channels SET last_sent_ms = ?, last_error = ? WHERE id = ?", when, errMsg, id)
	return err
}

// ---------------- silences ----------------

func (d *DB) Silences(ctx context.Context) ([]store.Silence, error) {
	rows, err := d.r.QueryContext(ctx, `SELECT id, COALESCE(matchers,'{}'), start_ms, end_ms,
		COALESCE(comment,''), COALESCE(creator,''), COALESCE(created_ms,0)
		FROM silences ORDER BY start_ms DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []store.Silence
	for rows.Next() {
		var s store.Silence
		var m string
		if err := rows.Scan(&s.ID, &m, &s.StartMs, &s.EndMs, &s.Comment, &s.Creator, &s.CreatedMs); err != nil {
			return nil, err
		}
		_ = json.Unmarshal([]byte(m), &s.Matchers)
		out = append(out, s)
	}
	return out, rows.Err()
}

func (d *DB) SaveSilence(ctx context.Context, s *store.Silence) error {
	m, _ := json.Marshal(s.Matchers)
	_, err := d.w.ExecContext(ctx, `INSERT INTO silences
		(id, matchers, start_ms, end_ms, comment, creator, created_ms)
		VALUES (?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET matchers=excluded.matchers,
		 start_ms=excluded.start_ms, end_ms=excluded.end_ms, comment=excluded.comment`,
		s.ID, string(m), s.StartMs, s.EndMs, s.Comment, s.Creator, s.CreatedMs)
	return err
}

func (d *DB) DeleteSilence(ctx context.Context, id string) error {
	_, err := d.w.ExecContext(ctx, "DELETE FROM silences WHERE id = ?", id)
	return err
}

var _ = sql.ErrNoRows

// ---------------- webhook deliveries ----------------

func (d *DB) SaveWebhookDelivery(ctx context.Context, w store.WebhookDelivery) error {
	_, err := d.w.ExecContext(ctx, `INSERT INTO alert_deliveries
		(alert_id, fingerprint, event, attempt, code, error, ts_ms, payload)
		VALUES (?,?,?,?,?,?,?,?)`,
		w.AlertID, w.Fingerprint, w.Event, w.Attempt, w.Code, w.Error, w.TsMs, w.Payload)
	return err
}

func (d *DB) ListWebhookDeliveries(ctx context.Context, limit int) ([]store.WebhookDelivery, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := d.r.QueryContext(ctx, `SELECT id, alert_id, fingerprint, event, attempt, code,
		COALESCE(error,''), ts_ms FROM alert_deliveries ORDER BY id DESC LIMIT ?`, limit)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []store.WebhookDelivery{}
	for rows.Next() {
		var w store.WebhookDelivery
		if err := rows.Scan(&w.ID, &w.AlertID, &w.Fingerprint, &w.Event, &w.Attempt, &w.Code, &w.Error, &w.TsMs); err != nil {
			return nil, err
		}
		out = append(out, w)
	}
	return out, rows.Err()
}
