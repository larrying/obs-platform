package doris

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"strings"
	"sync/atomic"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// 告警读写（alert_rules / alerts / alert_channels / silences / alert_deliveries）。
//
// 五张表都是 Unique Key + MoW、没有自增列，所以：
//   - 文本 id 由本文件生成（rule_/al_/ch_/sil_ + 毫秒时间戳 + 随机十六进制）。同一
//     毫秒内的两次创建只靠时间戳会撞主键，MoW 会把两行静默合并 = 丢一条规则/渠道；
//     alert_deliveries 的 BIGINT id 同理（见 nextWebhookDeliveryID）。
//   - SQLite 的 upsert 只覆盖「调用方拥有的列」，另一些列在冲突时保持旧值
//     （规则的 last_fired_ms、告警的 ack/closed 状态、渠道的 created_ms/last_sent_ms、
//     静默的 creator/created_ms）。Doris 的 MoW 是整行 last-write-wins，所以这些写
//     入口先按 id 读回旧行、合并后再整行写回；每个方法的注释标明了保留哪几列。
//     读回与写回之间没有事务（Doris 没有跨语句事务），两次并发写同一个 id 可能丢
//     一次更新；这些入口都是低频控制面操作（规则编辑、ack/close、一次发送结果），
//     换来的是与 SQLite 一致的字段语义。

// newAlertObjectID 返回 <prefix><unixms><6 位随机十六进制>。
func newAlertObjectID(prefix string) string {
	return fmt.Sprintf("%s%d%06x", prefix, time.Now().UnixMilli(), rand.Intn(1<<24))
}

// boolInt 把布尔列写成一个 BIGINT（表里没有 BOOLEAN，SQLite 侧也用 0/1）。
func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

// ---------------------------------------------------------------------------
// alert_rules
// ---------------------------------------------------------------------------

const (
	// alertRuleColumns 同时用作 SELECT 列表和 scanAlertRule 的 Scan 顺序。
	alertRuleColumns = "`id`,`tenant`,`name`,`metric`,`comparator`,`threshold`,`window_s`," +
		"`for_s`,`severity`,`scope`,`channels`,`enabled`,`last_fired_ms`,`group_by`,`no_data`"

	// alertRuleWriteColumns 额外带 expr/channel 两列：它们来自 P1 骨架时代的表结构，
	// 直接读表的旧查询还在看它们，所以把 metric 和首个渠道 ID 冗余写进去。
	alertRuleWriteColumns = "`id`,`tenant`,`name`,`expr`,`threshold`,`window_s`,`severity`," +
		"`enabled`,`channel`,`last_fired_ms`,`metric`,`comparator`,`for_s`,`scope`," +
		"`channels`,`group_by`,`no_data`"
	alertRuleWriteColumnCount = 17
)

func scanAlertRule(sc interface{ Scan(dest ...any) error }) (store.AlertRule, error) {
	var r store.AlertRule
	var scope, channels string
	var enabled int64
	if err := sc.Scan(&r.ID, &r.Tenant, &r.Name, &r.Metric, &r.Comparator, &r.Threshold,
		&r.WindowS, &r.ForS, &r.Severity, &scope, &channels, &enabled, &r.LastFiredMs,
		&r.GroupBy, &r.NoData); err != nil {
		return r, err
	}
	_ = json.Unmarshal([]byte(scope), &r.Scope)
	_ = json.Unmarshal([]byte(channels), &r.Channels)
	r.Enabled = enabled == 1
	return r, nil
}

// AlertRules 列出规则（tenant 为空 = 全部租户），按 name 排序，与 SQLite 一致。
func (d *DB) AlertRules(ctx context.Context, tenant string) ([]store.AlertRule, error) {
	q := "SELECT " + alertRuleColumns + " FROM `alert_rules`"
	args := make([]any, 0, 1)
	if tenant != "" {
		q += " WHERE `tenant` = ?"
		args = append(args, tenant)
	}
	q += " ORDER BY `name`"
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: alert rules: %w", err)
	}
	defer rows.Close()
	out := make([]store.AlertRule, 0, 16)
	for rows.Next() {
		r, err := scanAlertRule(rows)
		if err != nil {
			return nil, fmt.Errorf("doris: scan alert rule: %w", err)
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// SaveAlertRule 整行覆盖写一条规则：规则编辑页提交的是完整行，所以除 last_fired_ms
// 之外全部按入参写。last_fired_ms 不归调用方所有——SQLite 的 upsert 也不覆盖它，
// 而 MoW 是整行覆盖，所以先读回旧值再写，免得每次编辑都假装「从没触发过」。
func (d *DB) SaveAlertRule(ctx context.Context, r *store.AlertRule) error {
	if r == nil {
		return fmt.Errorf("doris: save alert rule: nil rule")
	}
	if r.ID == "" {
		r.ID = newAlertObjectID("rule_")
	}
	var prevLastFired int64
	err := d.db.QueryRowContext(ctx,
		"SELECT `last_fired_ms` FROM `alert_rules` WHERE `id` = ?", r.ID).Scan(&prevLastFired)
	switch {
	case err == nil:
		r.LastFiredMs = prevLastFired
	case errors.Is(err, sql.ErrNoRows):
	default:
		return fmt.Errorf("doris: read alert rule %s: %w", r.ID, err)
	}
	scope, _ := json.Marshal(r.Scope)
	channels, _ := json.Marshal(r.Channels)
	firstChannel := ""
	if len(r.Channels) > 0 {
		firstChannel = r.Channels[0]
	}
	q := "INSERT INTO `alert_rules` (" + alertRuleWriteColumns + ") VALUES (" +
		placeholders(alertRuleWriteColumnCount) + ")"
	return d.retry(ctx, func() error {
		_, err := d.db.ExecContext(ctx, q, r.ID, r.Tenant, r.Name, r.Metric, r.Threshold,
			r.WindowS, r.Severity, boolInt(r.Enabled), firstChannel, r.LastFiredMs,
			r.Metric, r.Comparator, r.ForS, string(scope), string(channels), r.GroupBy, r.NoData)
		if err != nil {
			return fmt.Errorf("doris: save alert rule %s: %w", r.ID, err)
		}
		return nil
	})
}

// DeleteAlertRule 只删规则本身。已经发出的告警留在 alerts 里（审计痕迹），与 SQLite 一致。
func (d *DB) DeleteAlertRule(ctx context.Context, id string) error {
	if _, err := d.db.ExecContext(ctx, "DELETE FROM `alert_rules` WHERE `id` = ?", id); err != nil {
		return fmt.Errorf("doris: delete alert rule %s: %w", id, err)
	}
	return nil
}

// ---------------------------------------------------------------------------
// alerts
// ---------------------------------------------------------------------------

const (
	// alertColumns 同时用作 SELECT 列表、INSERT 列清单和 scanAlert 的 Scan 顺序，
	// alertArgs 的参数顺序必须与它一致。
	alertColumns = "`id`,`rule_id`,`rule_name`,`tenant`,`title`,`severity`,`status`," +
		"`message`,`value`,`threshold`,`started_ms`,`ended_ms`,`silenced`,`notified`,`grp`"
	alertColumnCount = 15
)

func scanAlert(sc interface{ Scan(dest ...any) error }) (store.Alert, error) {
	var a store.Alert
	var silenced, notified int64
	if err := sc.Scan(&a.ID, &a.RuleID, &a.RuleName, &a.Tenant, &a.Title, &a.Severity,
		&a.Status, &a.Message, &a.Value, &a.Threshold, &a.StartedMs, &a.EndedMs,
		&silenced, &notified, &a.Group); err != nil {
		return a, err
	}
	a.Silenced = silenced == 1
	a.Notified = notified == 1
	return a, nil
}

func alertArgs(a *store.Alert) []any {
	return []any{a.ID, a.RuleID, a.RuleName, a.Tenant, a.Title, a.Severity, a.Status,
		a.Message, a.Value, a.Threshold, a.StartedMs, a.EndedMs, boolInt(a.Silenced),
		boolInt(a.Notified), a.Group}
}

func (d *DB) writeAlert(ctx context.Context, a *store.Alert) error {
	q := "INSERT INTO `alerts` (" + alertColumns + ") VALUES (" +
		placeholders(alertColumnCount) + ")"
	return d.retry(ctx, func() error {
		if _, err := d.db.ExecContext(ctx, q, alertArgs(a)...); err != nil {
			return fmt.Errorf("doris: save alert %s: %w", a.ID, err)
		}
		return nil
	})
}

func (d *DB) alertByID(ctx context.Context, id string) (*store.Alert, error) {
	a, err := scanAlert(d.db.QueryRowContext(ctx,
		"SELECT "+alertColumns+" FROM `alerts` WHERE `id` = ?", id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("doris: alert %s: %w", id, err)
	}
	return &a, nil
}

// settledStatus 是用户已经处理过的终态（认可/关闭）。引擎下一轮发现仍然越界时会
// 再写一次 open，那不能把用户的操作顶回去。
func settledStatus(s string) bool { return s == "ack" || s == "closed" }

func firingStatus(s string) bool { return s == "open" || s == "nodata" }

// Alerts 按 status + limit 列告警（"all" / 空 = 不限状态），不限时间窗。
func (d *DB) Alerts(ctx context.Context, status string, limit int) ([]store.Alert, error) {
	return d.AlertsInWindow(ctx, status, limit, 0, 0)
}

// AlertsInWindow 同 Alerts，但按 started_ms 限定时间窗（from/to <= 0 表示不限），
// 按 started_ms 倒序。limit 不在 (0,500] 内时按 100 处理（SQLite 同口径）。
func (d *DB) AlertsInWindow(ctx context.Context, status string, limit int, fromMs, toMs int64) ([]store.Alert, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	q := "SELECT " + alertColumns + " FROM `alerts`"
	var cond []string
	args := make([]any, 0, 3)
	if fromMs > 0 {
		cond = append(cond, "`started_ms` >= ?")
		args = append(args, fromMs)
	}
	if toMs > 0 {
		cond = append(cond, "`started_ms` <= ?")
		args = append(args, toMs)
	}
	if status != "" && status != "all" {
		cond = append(cond, "`status` = ?")
		args = append(args, status)
	}
	if len(cond) > 0 {
		q += " WHERE " + strings.Join(cond, " AND ")
	}
	q += " ORDER BY `started_ms` DESC LIMIT " + fmt.Sprint(limit)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: alerts: %w", err)
	}
	defer rows.Close()
	out := make([]store.Alert, 0, limit)
	for rows.Next() {
		a, err := scanAlert(rows)
		if err != nil {
			return nil, fmt.Errorf("doris: scan alert: %w", err)
		}
		out = append(out, a)
	}
	return out, rows.Err()
}

// SaveAlert 写一条告警：行不存在时按入参整行插入，存在时按 SQLite 的 upsert 口径
// 只覆盖 value/threshold/message（非空时）/ended_ms/silenced/notified/status，其余列
// （rule_id/rule_name/tenant/title/severity/started_ms/grp）保持旧值——引擎的
// 「通知成功回写 notified」「关闭后回写 resolved」都只带少数字段过来。
func (d *DB) SaveAlert(ctx context.Context, a *store.Alert) error {
	if a == nil {
		return fmt.Errorf("doris: save alert: nil alert")
	}
	if a.ID == "" {
		a.ID = newAlertObjectID("al_")
	}
	row := *a
	prev, err := d.alertByID(ctx, a.ID)
	switch {
	case err == nil:
		row = *prev
		row.Value = a.Value
		row.Threshold = a.Threshold
		if a.Message != "" {
			row.Message = a.Message
		}
		row.EndedMs = a.EndedMs
		row.Silenced = a.Silenced
		row.Notified = a.Notified
		if !settledStatus(prev.Status) || !firingStatus(a.Status) {
			row.Status = a.Status
		}
	case errors.Is(err, store.ErrNotFound):
	default:
		return err
	}
	return d.writeAlert(ctx, &row)
}

// UpdateAlertStatus 只改状态（读改写）。关闭时同时落 ended_ms：SQLite 同口径，
// 否则告警历史里的恢复时间永远是 0。行不存在返回 nil——SQLite 的 UPDATE 命中
// 0 行也不报错，告警被删掉后点 ack 不该变成 500。
func (d *DB) UpdateAlertStatus(ctx context.Context, id, status string) error {
	switch status {
	case "open", "ack", "closed", "nodata":
	default:
		return fmt.Errorf("doris: update alert status: invalid status %q", status)
	}
	prev, err := d.alertByID(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	prev.Status = status
	if status == "closed" {
		prev.EndedMs = time.Now().UnixMilli()
	}
	return d.writeAlert(ctx, prev)
}

// ---------------------------------------------------------------------------
// alert_channels
// ---------------------------------------------------------------------------

const channelColumns = "`id`,`name`,`type`,`config`,`enabled`,`created_ms`," +
	"`last_sent_ms`,`last_error`"
const channelColumnCount = 8

func scanChannel(sc interface{ Scan(dest ...any) error }) (store.Channel, error) {
	var c store.Channel
	var cfg string
	var enabled int64
	if err := sc.Scan(&c.ID, &c.Name, &c.Type, &cfg, &enabled, &c.CreatedMs,
		&c.LastSentMs, &c.LastError); err != nil {
		return c, err
	}
	_ = json.Unmarshal([]byte(cfg), &c.Config)
	c.Enabled = enabled == 1
	return c, nil
}

func (d *DB) writeChannel(ctx context.Context, c *store.Channel) error {
	cfg, _ := json.Marshal(c.Config)
	q := "INSERT INTO `alert_channels` (" + channelColumns + ") VALUES (" +
		placeholders(channelColumnCount) + ")"
	return d.retry(ctx, func() error {
		if _, err := d.db.ExecContext(ctx, q, c.ID, c.Name, c.Type, string(cfg),
			boolInt(c.Enabled), c.CreatedMs, c.LastSentMs, c.LastError); err != nil {
			return fmt.Errorf("doris: save alert channel %s: %w", c.ID, err)
		}
		return nil
	})
}

func (d *DB) channelByID(ctx context.Context, id string) (*store.Channel, error) {
	c, err := scanChannel(d.db.QueryRowContext(ctx,
		"SELECT "+channelColumns+" FROM `alert_channels` WHERE `id` = ?", id))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, store.ErrNotFound
	}
	if err != nil {
		return nil, fmt.Errorf("doris: alert channel %s: %w", id, err)
	}
	return &c, nil
}

// Channels 列出全部通知渠道，按 name 排序。
func (d *DB) Channels(ctx context.Context) ([]store.Channel, error) {
	rows, err := d.db.QueryContext(ctx,
		"SELECT "+channelColumns+" FROM `alert_channels` ORDER BY `name`")
	if err != nil {
		return nil, fmt.Errorf("doris: alert channels: %w", err)
	}
	defer rows.Close()
	out := make([]store.Channel, 0, 8)
	for rows.Next() {
		c, err := scanChannel(rows)
		if err != nil {
			return nil, fmt.Errorf("doris: scan alert channel: %w", err)
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

// SaveChannel 写一个渠道：name/type/config/enabled 整行覆盖，created_ms/last_sent_ms/
// last_error 保留旧值——它们是投递侧的事实，编辑配置不能把它们清零（SQLite 的
// upsert 同样不覆盖这三列，而编辑页每次都会把 created_ms 重设成「现在」）。
func (d *DB) SaveChannel(ctx context.Context, c *store.Channel) error {
	if c == nil {
		return fmt.Errorf("doris: save alert channel: nil channel")
	}
	if c.ID == "" {
		c.ID = newAlertObjectID("ch_")
	}
	row := *c
	prev, err := d.channelByID(ctx, c.ID)
	switch {
	case err == nil:
		row.CreatedMs = prev.CreatedMs
		row.LastSentMs = prev.LastSentMs
		row.LastError = prev.LastError
	case errors.Is(err, store.ErrNotFound):
	default:
		return err
	}
	return d.writeChannel(ctx, &row)
}

// DeleteChannel 删渠道。规则里引用的渠道 ID 不做级联（SQLite 也不做）：删掉的渠道
// 只是发不出去，规则本身还要留着。
func (d *DB) DeleteChannel(ctx context.Context, id string) error {
	if _, err := d.db.ExecContext(ctx, "DELETE FROM `alert_channels` WHERE `id` = ?", id); err != nil {
		return fmt.Errorf("doris: delete alert channel %s: %w", id, err)
	}
	return nil
}

// MarkChannelResult 记录一次发送结果（读改写，只动 last_sent_ms / last_error）。
// 渠道在投递期间被删掉返回 nil：这不该让「发送失败」再报一次错。
func (d *DB) MarkChannelResult(ctx context.Context, id string, when int64, errMsg string) error {
	c, err := d.channelByID(ctx, id)
	if errors.Is(err, store.ErrNotFound) {
		return nil
	}
	if err != nil {
		return err
	}
	c.LastSentMs = when
	c.LastError = errMsg
	return d.writeChannel(ctx, c)
}

// ---------------------------------------------------------------------------
// silences
// ---------------------------------------------------------------------------

const silenceColumns = "`id`,`matchers`,`start_ms`,`end_ms`,`comment`,`creator`,`created_ms`"
const silenceColumnCount = 7

func scanSilence(sc interface{ Scan(dest ...any) error }) (store.Silence, error) {
	var s store.Silence
	var matchers string
	if err := sc.Scan(&s.ID, &matchers, &s.StartMs, &s.EndMs, &s.Comment, &s.Creator,
		&s.CreatedMs); err != nil {
		return s, err
	}
	_ = json.Unmarshal([]byte(matchers), &s.Matchers)
	return s, nil
}

func (d *DB) writeSilence(ctx context.Context, s *store.Silence) error {
	matchers, _ := json.Marshal(s.Matchers)
	q := "INSERT INTO `silences` (" + silenceColumns + ") VALUES (" +
		placeholders(silenceColumnCount) + ")"
	return d.retry(ctx, func() error {
		if _, err := d.db.ExecContext(ctx, q, s.ID, string(matchers), s.StartMs, s.EndMs,
			s.Comment, s.Creator, s.CreatedMs); err != nil {
			return fmt.Errorf("doris: save silence %s: %w", s.ID, err)
		}
		return nil
	})
}

// Silences 列出全部静默，按开始时间倒序（最近建的窗口在最上面）。
func (d *DB) Silences(ctx context.Context) ([]store.Silence, error) {
	rows, err := d.db.QueryContext(ctx,
		"SELECT "+silenceColumns+" FROM `silences` ORDER BY `start_ms` DESC")
	if err != nil {
		return nil, fmt.Errorf("doris: silences: %w", err)
	}
	defer rows.Close()
	out := make([]store.Silence, 0, 8)
	for rows.Next() {
		s, err := scanSilence(rows)
		if err != nil {
			return nil, fmt.Errorf("doris: scan silence: %w", err)
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

// SaveSilence 写一个静默：matchers/start_ms/end_ms/comment 覆盖，creator/created_ms
// 保留旧值（SQLite 的 upsert 同样不覆盖：「谁在什么时候建的」不能因为改结束时间而变）。
func (d *DB) SaveSilence(ctx context.Context, s *store.Silence) error {
	if s == nil {
		return fmt.Errorf("doris: save silence: nil silence")
	}
	if s.ID == "" {
		s.ID = newAlertObjectID("sil_")
	}
	row := *s
	prev, err := scanSilence(d.db.QueryRowContext(ctx,
		"SELECT "+silenceColumns+" FROM `silences` WHERE `id` = ?", s.ID))
	switch {
	case err == nil:
		row.Creator = prev.Creator
		row.CreatedMs = prev.CreatedMs
	case errors.Is(err, sql.ErrNoRows):
	default:
		return fmt.Errorf("doris: read silence %s: %w", s.ID, err)
	}
	return d.writeSilence(ctx, &row)
}

func (d *DB) DeleteSilence(ctx context.Context, id string) error {
	if _, err := d.db.ExecContext(ctx, "DELETE FROM `silences` WHERE `id` = ?", id); err != nil {
		return fmt.Errorf("doris: delete silence %s: %w", id, err)
	}
	return nil
}

// ---------------------------------------------------------------------------
// alert_deliveries
// ---------------------------------------------------------------------------

const webhookDeliveryColumns = "`id`,`alert_id`,`fingerprint`,`event`,`attempt`,`code`," +
	"`error`,`ts_ms`,`payload`"
const webhookDeliveryColumnCount = 9

// webhookDeliveryIDSeq 让同一毫秒内的多条投递 id 严格递增：id 撞车会被 Unique Key
// 合并成一行，丢掉的正好是「重试第 2 次」这种最需要留下的记录。
var webhookDeliveryIDSeq atomic.Int64

// nextWebhookDeliveryID 返回一条投递日志的行 id：UnixMilli()*1000 + 进程内序号
// （与 eval_scores / ai_token_spend 同一手法，左移 3 位后同一毫秒可容纳 1000 条）。
func nextWebhookDeliveryID() int64 {
	base := time.Now().UnixMilli() * 1000
	for {
		prev := webhookDeliveryIDSeq.Load()
		if base <= prev {
			base = prev + 1
		}
		if webhookDeliveryIDSeq.CompareAndSwap(prev, base) {
			return base
		}
	}
}

// SaveWebhookDelivery 只追加一条投递记录。id 总是由本文件生成：SQLite 侧那张表的
// id 是自增列，入参的 ID 从来不参与写入，Doris 侧要跟上同样的口径。
func (d *DB) SaveWebhookDelivery(ctx context.Context, w store.WebhookDelivery) error {
	id := nextWebhookDeliveryID()
	q := "INSERT INTO `alert_deliveries` (" + webhookDeliveryColumns + ") VALUES (" +
		placeholders(webhookDeliveryColumnCount) + ")"
	return d.retry(ctx, func() error {
		if _, err := d.db.ExecContext(ctx, q, id, w.AlertID, w.Fingerprint, w.Event,
			w.Attempt, w.Code, w.Error, w.TsMs, w.Payload); err != nil {
			return fmt.Errorf("doris: save webhook delivery %d: %w", id, err)
		}
		return nil
	})
}

// ListWebhookDeliveries 返回最近的投递记录（ts_ms 倒序）。payload 一并取出：投递日志
// 的用途就是「失败了看一眼再重发」，没有原始报文就没法重发。limit 不在 (0,500] 内
// 时按 100 处理（SQLite 同口径）。
func (d *DB) ListWebhookDeliveries(ctx context.Context, limit int) ([]store.WebhookDelivery, error) {
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	rows, err := d.db.QueryContext(ctx, "SELECT "+webhookDeliveryColumns+
		" FROM `alert_deliveries` ORDER BY `ts_ms` DESC LIMIT "+fmt.Sprint(limit))
	if err != nil {
		return nil, fmt.Errorf("doris: list webhook deliveries: %w", err)
	}
	defer rows.Close()
	out := make([]store.WebhookDelivery, 0, limit)
	for rows.Next() {
		var w store.WebhookDelivery
		if err := rows.Scan(&w.ID, &w.AlertID, &w.Fingerprint, &w.Event, &w.Attempt,
			&w.Code, &w.Error, &w.TsMs, &w.Payload); err != nil {
			return nil, fmt.Errorf("doris: scan webhook delivery: %w", err)
		}
		out = append(out, w)
	}
	return out, rows.Err()
}
