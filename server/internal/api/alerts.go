package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"time"

	"github.com/obsplatform/obs/server/internal/alert"
	"github.com/obsplatform/obs/server/internal/store"
)

func newID(prefix string) string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return prefix + hex.EncodeToString(b)
}

func (s *Server) handleAlertRules(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		items, err := s.st.AlertRules(r.Context(), r.URL.Query().Get("tenant"))
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		// ?service= 只返回 scope.service 命中（或规则未限定服务）的规则：
		// 告警页下钻到某个服务时，不该继续显示别的服务的规则。
		if svc := r.URL.Query().Get("service"); svc != "" {
			kept := items[:0]
			for _, it := range items {
				if it.Scope == nil || it.Scope["service"] == "" || it.Scope["service"] == svc {
					kept = append(kept, it)
				}
			}
			items = kept
		}
		if items == nil {
			items = []store.AlertRule{}
		}
		for i := range items {
			if items[i].Channels == nil {
				items[i].Channels = []string{}
			}
		}
		writeJSON(w, 200, map[string]any{"rules": items})
	case http.MethodPost:
		var rule store.AlertRule
		if err := decodeJSON(r, &rule); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if rule.ID == "" {
			rule.ID = newID("rule_")
		}
		if rule.Tenant == "" {
			rule.Tenant = "default"
		}
		if rule.Comparator == "" {
			rule.Comparator = ">"
		}
		if rule.WindowS <= 0 {
			rule.WindowS = 300
		}
		if rule.Severity == "" {
			rule.Severity = "warning"
		}
		if err := s.st.SaveAlertRule(r.Context(), &rule); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, rule)
	default:
		writeErr(w, 405, "method not allowed")
	}
}

func (s *Server) handleAlertRuleByID(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if r.Method == http.MethodDelete {
		if err := s.st.DeleteAlertRule(r.Context(), id); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	writeErr(w, 405, "method not allowed")
}

func (s *Server) handleAlerts(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	items, err := s.st.AlertsInWindow(r.Context(), r.URL.Query().Get("status"), 200, f.FromMs, f.ToMs)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if items == nil {
		items = []store.Alert{}
	}
	writeJSON(w, 200, map[string]any{"alerts": items})
}

func (s *Server) handleAlertAction(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	action := r.PathValue("action")
	status := map[string]string{"ack": "ack", "close": "closed", "reopen": "open"}[action]
	if status == "" {
		writeErr(w, 400, "unknown action")
		return
	}
	if err := s.st.UpdateAlertStatus(r.Context(), id, status); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "status": status})
}

func (s *Server) handleChannels(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		items, err := s.st.Channels(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if items == nil {
			items = []store.Channel{}
		}
		writeJSON(w, 200, map[string]any{"channels": items})
	case http.MethodPost:
		var c store.Channel
		if err := decodeJSON(r, &c); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if c.ID == "" {
			c.ID = newID("ch_")
		}
		if c.Type == "" {
			c.Type = "webhook"
		}
		c.CreatedMs = time.Now().UnixMilli()
		c.Enabled = true
		if err := s.st.SaveChannel(r.Context(), &c); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, c)
	default:
		writeErr(w, 405, "method not allowed")
	}
}

func (s *Server) handleChannelByID(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	switch r.Method {
	case http.MethodDelete:
		if err := s.st.DeleteChannel(r.Context(), id); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
	case http.MethodPost: // /test
		list, err := s.st.Channels(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		for _, c := range list {
			if c.ID == id {
				if s.notifier == nil {
					writeErr(w, 503, "notifier not initialised")
					return
				}
				if err := s.notifier.Test(r.Context(), c); err != nil {
					writeErr(w, 502, err.Error())
					return
				}
				writeJSON(w, 200, map[string]any{"ok": true})
				return
			}
		}
		writeErr(w, 404, "channel not found")
	default:
		writeErr(w, 405, "method not allowed")
	}
}

func (s *Server) handleSilences(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodGet:
		items, err := s.st.Silences(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if items == nil {
			items = []store.Silence{}
		}
		writeJSON(w, 200, map[string]any{"silences": items})
	case http.MethodPost:
		var si store.Silence
		if err := decodeJSON(r, &si); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if si.ID == "" {
			si.ID = newID("sil_")
		}
		if si.StartMs == 0 {
			si.StartMs = time.Now().UnixMilli()
		}
		if si.EndMs <= si.StartMs {
			si.EndMs = si.StartMs + 3600_000
		}
		if p := userOf(r); si.Creator == "" {
			si.Creator = p.User
		}
		si.CreatedMs = time.Now().UnixMilli()
		if err := s.st.SaveSilence(r.Context(), &si); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, si)
	default:
		writeErr(w, 405, "method not allowed")
	}
}

func (s *Server) handleSilenceByID(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodDelete {
		writeErr(w, 405, "method not allowed")
		return
	}
	if err := s.st.DeleteSilence(r.Context(), r.PathValue("id")); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

// handleAlertSimulate replays a rule over the last N hours so the editor can
// show "what would have fired" before the rule is saved (Datadog's Evaluated
// Data preview). It never writes alerts or notifications.
func (s *Server) handleAlertSimulate(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	rules, err := s.st.AlertRules(r.Context(), "")
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	var rule *store.AlertRule
	for i := range rules {
		if rules[i].ID == id {
			rule = &rules[i]
			break
		}
	}
	if rule == nil {
		writeErr(w, 404, "rule not found")
		return
	}
	hours := 6
	if v := r.URL.Query().Get("hours"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n >= 1 && n <= 168 {
			hours = n
		}
	}
	now := time.Now().UnixMilli()
	// 让预览看到“有数据的那段”：数据可能滞后于当前时间
	if latest, err := s.latestTraceMs(r.Context()); err == nil && latest > 0 && now-latest > 5*60_000 {
		now = latest
	}
	step := int64(60_000)
	f := store.Filter{Tenant: rule.Tenant, FromMs: now - int64(hours)*3600_000, ToMs: now,
		Service: rule.Scope["service"], Model: rule.Scope["model"], Tool: rule.Scope["tool"],
		Agent: rule.Scope["agent"], Team: rule.Scope["team"]}
	pts, err := s.st.Series(r.Context(), f, step)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	type simPoint struct {
		TsMs     int64   `json:"ts_ms"`
		Value    float64 `json:"value"`
		Breach   bool    `json:"breach"`
		Alerting bool    `json:"alerting"` // 满足 for_s 之后
	}
	cmp := func(v float64) bool {
		switch rule.Comparator {
		case ">=":
			return v >= rule.Threshold
		case "<":
			return v < rule.Threshold
		case "<=":
			return v <= rule.Threshold
		default:
			return v > rule.Threshold
		}
	}
	out := make([]simPoint, 0, len(pts))
	windowSec := rule.ForS
	if windowSec <= 0 {
		windowSec = 0
	}
	var breachStart int64
	transitions, wouldNotify, noData := 0, 0, 0
	for _, p := range pts {
		var v float64
		has := p.Count > 0
		switch rule.Metric {
		case "error_rate", "tool_error_rate":
			if has {
				v = float64(p.Errors) / float64(p.Count) * 100
			}
		case "p95_latency":
			v = p.P95
		case "cost":
			v = p.CostUSD
		default:
			v = float64(p.Count)
		}
		if !has && rule.Metric != "cost" {
			noData++
		}
		b := has && cmp(v)
		alerting := false
		if b {
			if breachStart == 0 {
				breachStart = p.TsMs
			}
			alerting = p.TsMs-breachStart >= int64(windowSec)*1000
		} else {
			breachStart = 0
		}
		out = append(out, simPoint{TsMs: p.TsMs, Value: v, Breach: b, Alerting: alerting})
	}
	// 统计“会告警”的次数：alerting 从 false 变 true 记一次
	prev := false
	for _, p := range out {
		if p.Alerting && !prev {
			transitions++
			wouldNotify++
		}
		prev = p.Alerting
	}
	writeJSON(w, 200, map[string]any{
		"rule": rule, "points": out, "threshold": rule.Threshold,
		"transitions": transitions, "would_notify": wouldNotify,
		"no_data_minutes": noData, "window_hours": hours,
	})
}

// handleAlertEval runs the rule engine once (useful for tests and demos).
func (s *Server) handleAlertEval(w http.ResponseWriter, r *http.Request) {
	if s.engine == nil {
		writeErr(w, 503, "alert engine not running")
		return
	}
	now := time.Now().UnixMilli()
	if v := r.URL.Query().Get("at"); v != "" {
		if x, err := strconv.ParseInt(v, 10, 64); err == nil && x > 0 {
			now = x
		}
	} else if r.URL.Query().Get("anchor") == "latest" {
		// 用最新一条链路的时间当“现在”，回灌数据也能演示告警
		if latest, err := s.latestTraceMs(r.Context()); err == nil && latest > 0 {
			now = latest
		}
	}
	s.engine.EvaluateAt(r.Context(), now)
	writeJSON(w, 200, map[string]any{"ok": true, "at": now})
}

var _ = alert.New

// latestTraceMs 返回最新一条链路的时间，供“按最新数据评估”使用。
func (s *Server) latestTraceMs(ctx context.Context) (int64, error) {
	f := store.Filter{FromMs: 0, ToMs: time.Now().UnixMilli() + 3600_000, Limit: 1}
	list, _, err := s.st.ListTraces(ctx, f)
	if err != nil || len(list) == 0 {
		return 0, err
	}
	return list[0].StartMs + list[0].DurationMs, nil
}

// ---------------- 告警历史（E4） ----------------

// alertHistoryReader 是数据面的可选能力：alerts 表只有 SQLite 数据面有，
// 所以不塞进 store.Store 接口（那会逼每个后端写一份转发或空实现）。
// handler 用类型断言取，拿不到就 501 + 中文说明，绝不返回看起来成功的空列表。
type alertHistoryReader interface {
	AlertHistory(ctx context.Context, q store.AlertHistoryQuery) ([]store.AlertHistoryRow, int, error)
	AlertHistoryByID(ctx context.Context, id string) (*store.AlertHistoryRow, error)
}

// historyLimitMax 是单页上限：历史是“翻最近的”，一次 500 行已经够看，
// 再多只是把浏览器和 JSON 编码拖住（超出的请求归一到 500，不报错）。
const historyLimitMax = 500

// alertHistoryEvent 是详情抽屉里时间线的一行。
//
// 库里没有事件表：只能给出有据可查的事件——created（started_ms）与
// resolved（ended_ms > 0 时）。没有 ack 的时间戳，所以不编一个 ack 事件出来。
type alertHistoryEvent struct {
	TsMs int64  `json:"ts_ms"`
	Type string `json:"type"`
	Text string `json:"text"`
}

// GET /api/v1/alert-history?from=&to=&severity=&status=&limit=
//
//	→ {"items":[{id,rule_id,rule_name,severity,status,service,namespace,env,
//	             started_ms,resolved_ms,message}], "total":n}
//
// from/to 与其它页面同一套口径（支持 3h/绝对毫秒/RFC3339）；total 是同一组
// 过滤条件下、不受 limit 限制的总条数，页面用它区分“翻完了”和“被截断了”。
func (s *Server) handleAlertHistory(w http.ResponseWriter, r *http.Request) {
	rd, ok := s.st.(alertHistoryReader)
	if !ok {
		writeErr(w, 501, "当前数据面不支持告警历史（alerts 表只在 SQLite 数据面）")
		return
	}
	from, to, err := parseRange(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	limit := 200
	if v := r.URL.Query().Get("limit"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 {
			writeErr(w, 400, "limit 必须是正整数")
			return
		}
		limit = n
		if limit > historyLimitMax {
			limit = historyLimitMax
		}
	}
	items, total, err := rd.AlertHistory(r.Context(), store.AlertHistoryQuery{
		FromMs: from, ToMs: to,
		Severity: r.URL.Query().Get("severity"),
		Status:   r.URL.Query().Get("status"),
		Limit:    limit,
	})
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if items == nil {
		items = []store.AlertHistoryRow{}
	}
	writeJSON(w, 200, map[string]any{"items": items, "total": total})
}

// GET /api/v1/alert-history/{id} → {"alert":{...},"events":[{ts_ms,type,text}]}
func (s *Server) handleAlertHistoryByID(w http.ResponseWriter, r *http.Request) {
	rd, ok := s.st.(alertHistoryReader)
	if !ok {
		writeErr(w, 501, "当前数据面不支持告警历史（alerts 表只在 SQLite 数据面）")
		return
	}
	id := r.PathValue("id")
	row, err := rd.AlertHistoryByID(r.Context(), id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, 404, "告警不存在")
		return
	}
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	events := []alertHistoryEvent{{TsMs: row.StartedMs, Type: "created",
		Text: fmt.Sprintf("告警创建（%s）", row.RuleName)}}
	if row.ResolvedMs > 0 {
		events = append(events, alertHistoryEvent{TsMs: row.ResolvedMs, Type: "resolved",
			Text: fmt.Sprintf("已关闭，持续 %s", spanText(row.ResolvedMs-row.StartedMs))})
	}
	writeJSON(w, 200, map[string]any{"alert": row, "events": events})
}

// spanText 把持续时长写成页面上的口径（90s / 12m / 3h）。
func spanText(ms int64) string {
	if ms < 0 {
		return "—"
	}
	switch {
	case ms < 60_000:
		return strconv.FormatInt(ms/1000, 10) + "s"
	case ms < 3600_000:
		return strconv.FormatInt(ms/60_000, 10) + "m"
	default:
		return strconv.FormatInt(ms/3600_000, 10) + "h"
	}
}
