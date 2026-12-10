// Package alert implements threshold rules, silence windows and notifications.
package alert

import (
	"context"
	"fmt"
	"log"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

type Engine struct {
	st       store.Store
	notifier *Notifier
	webhook  *WebhookSender
	interval time.Duration
	// OnAlert 在“新建告警”时被异步调用（自动化 E2 的触发点）。只在新行诞生时
	// 调一次：已存在的告警每轮都会 UPSERT 刷新值，那不是新事件。
	// nil 表示没接（不改变引擎原有行为）。
	OnAlert    func(context.Context, *store.Alert)
	pending    map[string]int64  // ruleID -> breach start (ms)
	open       map[string]string // ruleID -> alert ID
	recovering map[string]int64  // ruleID -> first non-breach time (hysteresis)
	started    map[string]int64  // ruleID -> alert start (preserved across refreshes)
	// muted 记录“人已手工关闭”的 key：指标恢复前不再重开，避免和内部告警平台
	// 的生命周期打架（平台侧已 resolved，我们却又 fire 一次）。
	muted map[string]bool
}

func New(st store.Store, n *Notifier) *Engine {
	return &Engine{st: st, notifier: n, interval: 30 * time.Second,
		muted:      map[string]bool{},
		pending:    map[string]int64{},
		open:       map[string]string{},
		recovering: map[string]int64{},
		started:    map[string]int64{}}
}

// SeedDefaults installs a usable baseline rule set on a fresh install: an
// alerts page with no rules is a dead end for a new operator.
//
// Rules are seeded one by one (not "only when the table is empty"): a new
// default must reach installations that already have the older set, and an
// operator's edits to existing rules must survive a restart, so only missing
// IDs are inserted.
func (e *Engine) SeedDefaults(ctx context.Context) {
	existing, err := e.st.AlertRules(ctx, "")
	if err != nil {
		return
	}
	have := make(map[string]bool, len(existing))
	for i := range existing {
		have[existing[i].ID] = true
	}
	defaults := []store.AlertRule{
		{ID: "rule_error_rate", Name: "错误率过高", Metric: "error_rate", Comparator: ">",
			Threshold: 15, WindowS: 300, ForS: 60, Severity: "critical", Enabled: true,
			Scope: map[string]string{}},
		{ID: "rule_p95", Name: "P95 延迟劣化", Metric: "p95_latency", Comparator: ">",
			Threshold: 6000, WindowS: 300, ForS: 60, Severity: "warning", Enabled: true,
			Scope: map[string]string{}},
		{ID: "rule_tool_err", Name: "工具失败率过高", Metric: "tool_error_rate", Comparator: ">",
			Threshold: 20, WindowS: 300, ForS: 60, Severity: "critical", Enabled: true,
			Scope: map[string]string{}},
		{ID: "rule_cost", Name: "成本异常增长", Metric: "cost", Comparator: ">",
			Threshold: 60, WindowS: 900, ForS: 120, Severity: "warning", Enabled: true,
			Scope: map[string]string{}},
	}
	defaults = append(defaults, aiDefaultRules...)
	added := 0
	for i := range defaults {
		r := &defaults[i]
		if have[r.ID] {
			continue
		}
		r.Tenant = "default"
		if err := e.st.SaveAlertRule(ctx, r); err != nil {
			log.Printf("alert: seed rule %s: %v", r.ID, err)
			continue
		}
		added++
	}
	if added > 0 {
		log.Printf("alert: seeded %d default rules", added)
	}
}

func (e *Engine) Run(ctx context.Context) {
	t := time.NewTicker(e.interval)
	defer t.Stop()
	e.SeedDefaults(ctx)
	e.hydrate(ctx)
	e.Evaluate(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			e.Evaluate(ctx)
		}
	}
}

// hydrate adopts alerts that are already open (e.g. after a restart) instead of
// creating a duplicate every time the process starts. The adopt key is
// (ruleID|group) — NOT RuleID alone, which would close sibling groups of the
// same multi-alert rule and make them look recovered.
func (e *Engine) hydrate(ctx context.Context) {
	// 之前只捞 open：重启后 ack 的告警会被当成不存在，下一轮评估重新开单并再通知。
	// 现在把 ack 的一并纳入（SaveAlert 的 UPSERT 已保证 open 不覆盖 ack）。
	alerts, err := e.st.Alerts(ctx, "all", 500)
	if err != nil {
		return
	}
	newest := map[string]*store.Alert{}
	for i := range alerts {
		a := &alerts[i]
		if a.Status != "open" && a.Status != "ack" && a.Status != "nodata" {
			continue
		}
		key := a.RuleID
		if a.Group != "" {
			key = a.RuleID + "|" + a.Group
		}
		if cur, ok := newest[key]; !ok || a.StartedMs > cur.StartedMs {
			newest[key] = a
		}
	}
	for key, a := range newest {
		e.open[key] = a.ID
		e.started[key] = a.StartedMs
	}
}

// Evaluate runs every enabled rule once (also exposed via the API for testing).
// Evaluate 按当前时钟评估一次。
func (e *Engine) Evaluate(ctx context.Context) { e.EvaluateAt(ctx, time.Now().UnixMilli()) }

// EvaluateAt 允许指定“现在”，用于回放历史数据或演示（数据末尾早于当前时间时仍能看到告警）。
func (e *Engine) EvaluateAt(ctx context.Context, now int64) {
	rules, err := e.st.AlertRules(ctx, "")
	if err != nil {
		log.Printf("alert: load rules: %v", err)
		return
	}
	for i := range rules {
		r := &rules[i]
		if !r.Enabled {
			continue
		}
		// multi-alert：按 group_by 拆成多个独立告警（每组的 key 带组值）
		if r.GroupBy != "" {
			for _, g := range e.measureGroups(ctx, r, now) {
				e.evaluateOne(ctx, r, now, g.group, g.val, g.unit, g.hasData)
			}
			continue
		}
		val, unit, hasData, err := e.measure(ctx, r, now)
		if err != nil {
			log.Printf("alert: measure %s: %v", r.Name, err)
			continue
		}
		e.evaluateOne(ctx, r, now, "", val, unit, hasData)
	}
}

// evaluateOne 评估单个（规则 × 分组）的告警状态机。
func (e *Engine) evaluateOne(ctx context.Context, r *store.AlertRule, now int64, group string, val float64, unit string, hasData bool) {
	key := r.ID
	title := fmt.Sprintf("%s · %s %s%s", r.Name, r.Metric, r.Comparator, trimNum(r.Threshold))
	if group != "" {
		key = r.ID + "|" + group
		title = fmt.Sprintf("%s [%s=%s]", title, r.GroupBy, group)
	}
	{
		// NO DATA：窗口内没数据时按规则策略处理，默认显式标 “无数据”，
		// 绝不静默当成“已恢复”（服务断流被当成 OK 是最危险的漏报）。
		if !hasData {
			switch r.NoData {
			case "ok":
				// 当作正常，走下面的关闭逻辑
			case "zero":
				val, hasData = 0, true
			default:
				if id, ok := e.open[key]; ok {
					// SaveAlert 的 UPSERT 已经保护 ack/closed；这里只要不把 status 硬写回 open
					_ = e.st.SaveAlert(ctx, &store.Alert{ID: id, RuleID: r.ID, RuleName: r.Name,
						Tenant: r.Tenant, Title: title, Severity: r.Severity, Status: "nodata",
						Message:   fmt.Sprintf("窗口 %ds 内没有数据", r.WindowS),
						Threshold: r.Threshold, StartedMs: e.started[key], Group: group,
						Silenced: e.isSilenced(ctx, r, now)})
					if r.NoData == "nodata_notify" {
						e.notify(ctx, r, &store.Alert{ID: id, RuleID: r.ID, RuleName: r.Name,
							Tenant: r.Tenant, Title: title, Severity: r.Severity, Status: "nodata",
							Message: "窗口内没有数据", Group: group}, "nodata")
					}
				} else {
					alertID := fmt.Sprintf("al_%d_%s%s", now, r.ID, groupSuffix(group))
					a := &store.Alert{ID: alertID, RuleID: r.ID, RuleName: r.Name, Tenant: r.Tenant,
						Title: title, Severity: r.Severity, Status: "nodata",
						Message:   fmt.Sprintf("窗口 %ds 内没有数据", r.WindowS),
						Threshold: r.Threshold, StartedMs: now, Group: group}
					a.Silenced = e.isSilenced(ctx, r, now)
					if err := e.st.SaveAlert(ctx, a); err == nil {
						e.open[key] = alertID
						e.started[key] = now
						e.fireOnAlert(ctx, a)
						if r.NoData == "nodata_notify" {
							e.notify(ctx, r, a, "nodata")
						}
					}
				}
				return
			}
		}
		breach := compare(val, r.Comparator, r.Threshold)
		if e.muted[key] {
			if !breach {
				delete(e.muted, key) // 恢复了，下次再越界可以正常告警
			}
			return
		}
		if !breach {
			delete(e.pending, key)
			if id, ok := e.open[key]; ok {
				_ = e.st.UpdateAlertStatus(ctx, id, "closed")
				delete(e.open, key)
				delete(e.started, key)
				e.notify(ctx, r, &store.Alert{ID: id, RuleID: r.ID, RuleName: r.Name,
					Tenant: r.Tenant, Title: title, Severity: r.Severity, Status: "closed",
					Value: val, Threshold: r.Threshold, StartedMs: now, EndedMs: now, Group: group}, "resolved")
			}
			return
		}
		start, ok := e.pending[key]
		if !ok {
			e.pending[key] = now
			start = now
		}
		if int64(r.ForS)*1000 > 0 && now-start < int64(r.ForS)*1000 {
			return // still in the "for" period
		}
		if id, firing := e.open[key]; firing {
			// Already firing: refresh value and re-evaluate silence (a silence
			// created after the alert started must still take effect).
			_ = e.st.SaveAlert(ctx, &store.Alert{ID: id, RuleID: r.ID, RuleName: r.Name,
				Tenant: r.Tenant, Title: title, Severity: r.Severity, Status: "open",
				Message: fmt.Sprintf("当前值 %s%s，阈值 %s%s", trimNum(val), unit, r.Comparator, trimNum(r.Threshold)),
				Value:   val, Threshold: r.Threshold, StartedMs: e.started[key],
				Group: group, Silenced: e.isSilenced(ctx, r, now)})
			return
		}
		alertID := fmt.Sprintf("al_%d_%s%s", now, r.ID, groupSuffix(group))
		a := &store.Alert{
			ID: alertID, RuleID: r.ID, RuleName: r.Name, Tenant: r.Tenant,
			Title: title, Severity: r.Severity, Status: "open",
			Message: fmt.Sprintf("当前值 %s%s，阈值 %s%s，窗口 %ds", trimNum(val), unit, r.Comparator, trimNum(r.Threshold), r.WindowS),
			Value:   val, Threshold: r.Threshold, StartedMs: now, Group: group,
		}
		a.Silenced = e.isSilenced(ctx, r, now)
		if err := e.st.SaveAlert(ctx, a); err != nil {
			log.Printf("alert: save: %v", err)
			return
		}
		e.open[key] = alertID
		e.started[key] = now
		e.notify(ctx, r, a, "firing")
		e.fireOnAlert(ctx, a)
	}
}

// fireOnAlert 异步触发告警创建回调。
//
// 必须异步 + recover：一个打不通的 webhook 不能拖住 30s 一轮的评估循环，
// 更不能把整个引擎带崩（回调里的 panic 会杀掉 tick goroutine）。
func (e *Engine) fireOnAlert(ctx context.Context, a *store.Alert) {
	if e.OnAlert == nil || a == nil {
		return
	}
	ctx = context.WithoutCancel(ctx)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("alert: OnAlert panic: %v", r)
			}
		}()
		e.OnAlert(ctx, a)
	}()
}

func groupSuffix(g string) string {
	if g == "" {
		return ""
	}
	return "_g_" + strings.NewReplacer("/", "_", " ", "_", ":", "_").Replace(g)
}

func (e *Engine) measure(ctx context.Context, r *store.AlertRule, now int64) (float64, string, bool, error) {
	window := int64(r.WindowS) * 1000
	if window <= 0 {
		window = 300_000
	}
	f := store.Filter{
		Tenant: r.Tenant, FromMs: now - window, ToMs: now,
		Service: r.Scope["service"], Model: r.Scope["model"], Tool: r.Scope["tool"],
		Agent: r.Scope["agent"], Team: r.Scope["team"],
	}
	switch r.Metric {
	case "error_rate", "p95_latency", "cost", "requests":
		o, err := e.st.Overview(ctx, f)
		if err != nil {
			return 0, "", false, err
		}
		has := o.Traces > 0
		switch r.Metric {
		case "error_rate":
			return o.ErrorRate, "%", has, nil
		case "p95_latency":
			return float64(o.P95), "ms", has, nil
		case "cost":
			return o.CostUSD, " USD", has, nil
		default:
			return float64(o.Traces), "", has, nil
		}
	case "tool_error_rate":
		rows, err := e.st.Breakdown(ctx, f, "tool")
		if err != nil {
			return 0, "", false, err
		}
		var total, errs int64
		for _, x := range rows {
			total += x.Count
			errs += x.Errors
		}
		if total == 0 {
			return 0, "%", false, nil
		}
		return float64(errs) / float64(total) * 100, "%", true, nil
	case "low_score_rate", "pii_leak_rate", "truncation_rate":
		return e.measureAIQuality(ctx, r, f)
	}
	return 0, "", false, fmt.Errorf("unknown metric %q", r.Metric)
}

// measureGroups 按 group_by 枚举分组并就地算出每组指标（一次 Breakdown，避免 N 次查询）。
type groupVal struct {
	group   string
	val     float64
	unit    string
	hasData bool
}

func (e *Engine) measureGroups(ctx context.Context, r *store.AlertRule, now int64) []groupVal {
	window := int64(r.WindowS) * 1000
	if window <= 0 {
		window = 300_000
	}
	f := store.Filter{Tenant: r.Tenant, FromMs: now - window, ToMs: now,
		Service: r.Scope["service"], Model: r.Scope["model"], Tool: r.Scope["tool"],
		Agent: r.Scope["agent"], Team: r.Scope["team"]}
	dim := r.GroupBy
	if dim != "service" && dim != "model" && dim != "tool" && dim != "agent" {
		dim = "service"
	}
	rows, err := e.st.Breakdown(ctx, f, dim)
	if err != nil {
		log.Printf("alert: group breakdown %s: %v", r.Name, err)
		return nil
	}
	out := make([]groupVal, 0, len(rows))
	for _, x := range rows {
		if x.Key == "" || x.Key == "(unknown)" {
			continue
		}
		var v float64
		var unit string
		switch r.Metric {
		case "error_rate", "tool_error_rate":
			if x.Count == 0 {
				continue
			}
			v, unit = float64(x.Errors)/float64(x.Count)*100, "%"
		case "p95_latency":
			v, unit = float64(x.P95), "ms"
		case "cost":
			v, unit = x.CostUSD, " USD"
		default:
			v, unit = float64(x.Count), ""
		}
		out = append(out, groupVal{group: x.Key, val: v, unit: unit, hasData: x.Count > 0})
	}
	return out
}

func (e *Engine) isSilenced(ctx context.Context, r *store.AlertRule, now int64) bool {
	list, err := e.st.Silences(ctx)
	if err != nil {
		return false
	}
	for _, s := range list {
		if now < s.StartMs || now > s.EndMs {
			continue
		}
		match := true
		for k, v := range s.Matchers {
			switch k {
			case "severity":
				match = match && r.Severity == v
			case "rule_id":
				match = match && r.ID == v
			case "service":
				match = match && (r.Scope["service"] == v || v == "*")
			case "tenant":
				match = match && (r.Tenant == v || v == "*")
			}
			if !match {
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

func (e *Engine) SetWebhook(w *WebhookSender) { e.webhook = w }

// ManualClose is called when an operator closes an alert from the UI: emit a
// resolved event (the internal platform closes its incident) and stay muted
// until the metric recovers, so we don't immediately re-fire.
func (e *Engine) ManualClose(ctx context.Context, alertID string) {
	for key, id := range e.open {
		if id != alertID {
			continue
		}
		delete(e.open, key)
		delete(e.started, key)
		e.muted[key] = true
		if r := e.ruleByKey(ctx, key); r != nil {
			e.notify(ctx, r, &store.Alert{ID: alertID, RuleID: r.ID, RuleName: r.Name,
				Tenant: r.Tenant, Title: r.Name, Severity: r.Severity, Status: "closed",
				Message: "操作员手工关闭", Threshold: r.Threshold,
				StartedMs: time.Now().UnixMilli(), EndedMs: time.Now().UnixMilli()}, "resolved")
		}
		return
	}
}

func (e *Engine) ruleByKey(ctx context.Context, key string) *store.AlertRule {
	ruleID := key
	if i := strings.IndexByte(key, '|'); i > 0 {
		ruleID = key[:i]
	}
	rules, err := e.st.AlertRules(ctx, "")
	if err != nil {
		return nil
	}
	for i := range rules {
		if rules[i].ID == ruleID {
			return &rules[i]
		}
	}
	return nil
}

func (e *Engine) notify(ctx context.Context, r *store.AlertRule, a *store.Alert, phase string) {
	// 内部告警平台是主出口：一条事件一个幂等键，分组/升级/值班由平台负责。
	if e.webhook != nil {
		_ = e.webhook.Send(ctx, BuildPayload(e.webhook.cfg(), r, a, phase, time.Now().UnixMilli()))
	}
	if a.Silenced {
		return
	}
	if e.notifier == nil || len(r.Channels) == 0 {
		return
	}
	if err := e.notifier.Send(ctx, r.Channels, r, a, phase); err != nil {
		log.Printf("alert: notify: %v", err)
		return
	}
	a.Notified = true
	_ = e.st.SaveAlert(ctx, a)
}

func compare(v float64, op string, t float64) bool {
	switch op {
	case ">":
		return v > t
	case ">=":
		return v >= t
	case "<":
		return v < t
	case "<=":
		return v <= t
	case "==", "=":
		return v == t
	}
	return v > t
}

func trimNum(v float64) string {
	if v == float64(int64(v)) {
		return fmt.Sprintf("%d", int64(v))
	}
	return fmt.Sprintf("%.2f", v)
}
