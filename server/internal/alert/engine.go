// Package alert implements threshold rules, silence windows and notifications.
package alert

import (
	"context"
	"fmt"
	"log"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

type Engine struct {
	st         store.Store
	notifier   *Notifier
	interval   time.Duration
	pending    map[string]int64  // ruleID -> breach start (ms)
	open       map[string]string // ruleID -> alert ID
	recovering map[string]int64  // ruleID -> first non-breach time (hysteresis)
	started    map[string]int64  // ruleID -> alert start (preserved across refreshes)
}

func New(st store.Store, n *Notifier) *Engine {
	return &Engine{st: st, notifier: n, interval: 30 * time.Second,
		pending:    map[string]int64{},
		open:       map[string]string{},
		recovering: map[string]int64{},
		started:    map[string]int64{}}
}

// SeedDefaults installs a usable baseline rule set on a fresh install: an
// alerts page with no rules is a dead end for a new operator.
func (e *Engine) SeedDefaults(ctx context.Context) {
	rules, err := e.st.AlertRules(ctx, "")
	if err != nil || len(rules) > 0 {
		return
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
	for i := range defaults {
		defaults[i].Tenant = "default"
		if err := e.st.SaveAlertRule(ctx, &defaults[i]); err != nil {
			log.Printf("alert: seed rule %s: %v", defaults[i].ID, err)
		}
	}
	log.Printf("alert: seeded %d default rules", len(defaults))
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
// creating a duplicate every time the process starts. Older duplicates for the
// same rule are closed.
func (e *Engine) hydrate(ctx context.Context) {
	alerts, err := e.st.Alerts(ctx, "open", 500)
	if err != nil {
		return
	}
	newest := map[string]*store.Alert{}
	for i := range alerts {
		a := &alerts[i]
		if cur, ok := newest[a.RuleID]; !ok || a.StartedMs > cur.StartedMs {
			newest[a.RuleID] = a
		}
	}
	for i := range alerts {
		a := &alerts[i]
		if newest[a.RuleID] != nil && newest[a.RuleID].ID != a.ID {
			_ = e.st.UpdateAlertStatus(ctx, a.ID, "closed")
		}
	}
	for ruleID, a := range newest {
		e.open[ruleID] = a.ID
		e.started[ruleID] = a.StartedMs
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
		val, unit, err := e.measure(ctx, r, now)
		if err != nil {
			log.Printf("alert: measure %s: %v", r.Name, err)
			continue
		}
		breach := compare(val, r.Comparator, r.Threshold)
		if !breach {
			if start, ok := e.pending[r.ID]; ok {
				delete(e.pending, r.ID)
				_ = start
			}
			if id, ok := e.open[r.ID]; ok {
				_ = e.st.UpdateAlertStatus(ctx, id, "closed")
				delete(e.open, r.ID)
				delete(e.started, r.ID)
				e.notify(ctx, r, &store.Alert{ID: id, RuleID: r.ID, RuleName: r.Name,
					Tenant: r.Tenant, Title: r.Name, Severity: r.Severity, Status: "closed",
					Value: val, Threshold: r.Threshold, StartedMs: now, EndedMs: now}, "resolved")
			}
			continue
		}
		start, ok := e.pending[r.ID]
		if !ok {
			e.pending[r.ID] = now
			start = now
		}
		if int64(r.ForS)*1000 > 0 && now-start < int64(r.ForS)*1000 {
			continue // still in the "for" period
		}
		title := fmt.Sprintf("%s · %s %s%s", r.Name, r.Metric, r.Comparator, trimNum(r.Threshold))
		if id, firing := e.open[r.ID]; firing {
			// Already firing: refresh value and re-evaluate silence (a silence
			// created after the alert started must still take effect).
			_ = e.st.SaveAlert(ctx, &store.Alert{ID: id, RuleID: r.ID, RuleName: r.Name,
				Tenant: r.Tenant, Title: title, Severity: r.Severity, Status: "open",
				Message: fmt.Sprintf("当前值 %s%s，阈值 %s%s", trimNum(val), unit, r.Comparator, trimNum(r.Threshold)),
				Value:   val, Threshold: r.Threshold, StartedMs: e.started[r.ID],
				Silenced: e.isSilenced(ctx, r, now)})
			continue
		}
		alertID := fmt.Sprintf("al_%d_%s", now, r.ID)
		a := &store.Alert{
			ID: alertID, RuleID: r.ID, RuleName: r.Name, Tenant: r.Tenant,
			Title: title, Severity: r.Severity, Status: "open",
			Message: fmt.Sprintf("当前值 %s%s，阈值 %s%s，窗口 %ds", trimNum(val), unit, r.Comparator, trimNum(r.Threshold), r.WindowS),
			Value:   val, Threshold: r.Threshold, StartedMs: now,
		}
		a.Silenced = e.isSilenced(ctx, r, now)
		if err := e.st.SaveAlert(ctx, a); err != nil {
			log.Printf("alert: save: %v", err)
			continue
		}
		e.open[r.ID] = alertID
		e.started[r.ID] = now
		e.notify(ctx, r, a, "firing")
	}
}

func (e *Engine) measure(ctx context.Context, r *store.AlertRule, now int64) (float64, string, error) {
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
	case "error_rate":
		o, err := e.st.Overview(ctx, f)
		if err != nil {
			return 0, "", err
		}
		return o.ErrorRate, "%", nil
	case "p95_latency":
		o, err := e.st.Overview(ctx, f)
		if err != nil {
			return 0, "", err
		}
		return o.P95, "ms", nil
	case "cost":
		o, err := e.st.Overview(ctx, f)
		if err != nil {
			return 0, "", err
		}
		return o.CostUSD, " USD", nil
	case "requests":
		o, err := e.st.Overview(ctx, f)
		if err != nil {
			return 0, "", err
		}
		return float64(o.Traces), "", nil
	case "tool_error_rate":
		rows, err := e.st.Breakdown(ctx, f, "tool")
		if err != nil {
			return 0, "", err
		}
		var total, errs int64
		for _, x := range rows {
			total += x.Count
			errs += x.Errors
		}
		if total == 0 {
			return 0, "%", nil
		}
		return float64(errs) / float64(total) * 100, "%", nil
	}
	return 0, "", fmt.Errorf("unknown metric %q", r.Metric)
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

func (e *Engine) notify(ctx context.Context, r *store.AlertRule, a *store.Alert, phase string) {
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
