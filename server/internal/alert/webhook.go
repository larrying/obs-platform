package alert

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// WebhookConfig points at the company's internal alerting platform. Obs does
// not do routing/escalation/on-call itself: it emits one event per state change
// and the platform owns grouping, paging and notifications.
type WebhookConfig struct {
	Enabled bool   `json:"enabled"`
	URL     string `json:"url"`
	Secret  string `json:"secret"`
	Tenant  string `json:"tenant"`
	BaseURL string `json:"base_url"` // used to build deep links back into Obs
}

// WebhookPayload is the delivery contract (schema_version 1).
type WebhookPayload struct {
	SchemaVersion int               `json:"schema_version"`
	Event         string            `json:"event"`       // firing|updated|resolved|nodata|test
	EventID       string            `json:"event_id"`    // idempotency key
	Fingerprint   string            `json:"fingerprint"` // stable per rule+group
	Tenant        string            `json:"tenant"`
	OccurredAt    int64             `json:"occurred_at"`
	Rule          WebhookRule       `json:"rule"`
	Group         string            `json:"group,omitempty"`
	Status        string            `json:"status"` // open|nodata|closed
	Value         float64           `json:"value"`
	Unit          string            `json:"unit,omitempty"`
	StartedAt     int64             `json:"started_at"`
	ResolvedAt    int64             `json:"resolved_at,omitempty"`
	DurationS     int64             `json:"duration_s,omitempty"`
	Labels        map[string]string `json:"labels,omitempty"`
	Links         map[string]string `json:"links,omitempty"`
	Text          string            `json:"text,omitempty"`
}

type WebhookRule struct {
	ID         string  `json:"id"`
	Name       string  `json:"name"`
	Severity   string  `json:"severity"`
	Metric     string  `json:"metric"`
	Comparator string  `json:"comparator"`
	Threshold  float64 `json:"threshold"`
	WindowS    int     `json:"window_s"`
	ForS       int     `json:"for_s"`
	GroupBy    string  `json:"group_by,omitempty"`
}

// WebhookSender delivers payloads with bounded retries and records every
// attempt so an operator can see failures and re-send by hand.
type WebhookSender struct {
	st     store.Store
	cfg    func() WebhookConfig
	client *http.Client
}

func NewWebhookSender(st store.Store, cfg func() WebhookConfig) *WebhookSender {
	return &WebhookSender{st: st, cfg: cfg, client: &http.Client{
		Timeout:   10 * time.Second,
		Transport: &http.Transport{DisableKeepAlives: true},
	}}
}

// BuildPayload maps an alert to the external contract.
func BuildPayload(cfg WebhookConfig, r *store.AlertRule, a *store.Alert, phase string, now int64) WebhookPayload {
	fp := r.ID
	if a.Group != "" {
		fp += "|" + a.Group
	}
	ev := phase
	switch phase {
	case "firing":
		ev = "firing"
	case "resolved":
		ev = "resolved"
	case "nodata":
		ev = "nodata"
	case "test":
		ev = "test"
	default:
		ev = "updated"
	}
	p := WebhookPayload{
		SchemaVersion: 1,
		Event:         ev,
		EventID:       fmt.Sprintf("%s:%s:%d", fp, ev, now/1000),
		Fingerprint:   fp,
		Tenant:        r.Tenant,
		OccurredAt:    now,
		Rule: WebhookRule{
			ID: r.ID, Name: r.Name, Severity: r.Severity, Metric: r.Metric,
			Comparator: r.Comparator, Threshold: r.Threshold, WindowS: r.WindowS,
			ForS: r.ForS, GroupBy: r.GroupBy,
		},
		Group:     a.Group,
		Status:    a.Status,
		Value:     a.Value,
		Unit:      unitOf(r.Metric),
		StartedAt: a.StartedMs,
		Text:      a.Message,
		Labels: map[string]string{
			"service": pickLabel(r.Scope["service"]), "model": pickLabel(r.Scope["model"]),
			"tool": pickLabel(r.Scope["tool"]), "severity": r.Severity,
			"source": "obs-platform",
		},
	}
	if a.Group != "" {
		p.Labels[r.GroupBy] = a.Group
	}
	if ev == "resolved" {
		p.ResolvedAt = a.EndedMs
		if a.EndedMs > a.StartedMs {
			p.DurationS = (a.EndedMs - a.StartedMs) / 1000
		}
	}
	if cfg.BaseURL != "" {
		p.Links = map[string]string{
			"alert": cfg.BaseURL + "/#/alerts/" + a.ID,
			"rule":  cfg.BaseURL + "/#/alerts?tab=rules",
		}
		if a.Group != "" {
			p.Links["traces"] = cfg.BaseURL + "/#/traces?query=" + r.Metric
		}
	}
	return p
}

func pickLabel(v string) string {
	if v == "" {
		return "all"
	}
	return v
}

func unitOf(metric string) string {
	switch metric {
	case "error_rate", "tool_error_rate", "slo_burn":
		return "%"
	case "p95_latency":
		return "ms"
	case "cost":
		return "USD"
	}
	return ""
}

// Send posts one payload with retries (1s/4s/16s). Every attempt is logged; the
// last error is returned so the engine can log it.
func (w *WebhookSender) Send(ctx context.Context, p WebhookPayload) error {
	cfg := w.cfg()
	if !cfg.Enabled || cfg.URL == "" {
		return nil
	}
	body, err := json.Marshal(p)
	if err != nil {
		return err
	}
	var lastErr error
	for attempt := 1; attempt <= 3; attempt++ {
		code, err := w.post(ctx, cfg, body, p.EventID)
		rec := store.WebhookDelivery{
			AlertID: p.EventID, Fingerprint: p.Fingerprint, Event: p.Event,
			Attempt: attempt, Code: code, TsMs: time.Now().UnixMilli(), Payload: string(body),
		}
		if err != nil {
			rec.Error = err.Error()
			lastErr = err
		}
		_ = w.st.SaveWebhookDelivery(ctx, rec)
		if err == nil && code >= 200 && code < 300 {
			return nil
		}
		if attempt < 3 {
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Duration(attempt*attempt) * time.Second):
			}
		}
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("webhook: non-2xx response")
	}
	log.Printf("webhook: delivery failed for %s: %v", p.EventID, lastErr)
	return lastErr
}

func (w *WebhookSender) post(ctx context.Context, cfg WebhookConfig, body []byte, eventID string) (int, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, cfg.URL, bytes.NewReader(body))
	if err != nil {
		return 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "obs-platform-webhook/1")
	req.Header.Set("X-Obs-Event-Id", eventID)
	req.Header.Set("X-Obs-Event", "alert")
	if cfg.Secret != "" {
		mac := hmac.New(sha256.New, []byte(cfg.Secret))
		mac.Write(body)
		req.Header.Set("X-Obs-Signature", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	}
	resp, err := w.client.Do(req)
	if err != nil {
		return 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, fmt.Errorf("webhook: %s", strings.TrimSpace(resp.Status))
	}
	return resp.StatusCode, nil
}

// Resend replays a stored payload verbatim (manual retry from the UI).
func (w *WebhookSender) Resend(ctx context.Context, body []byte, eventID string) error {
	cfg := w.cfg()
	if !cfg.Enabled || cfg.URL == "" {
		return fmt.Errorf("webhook 未启用")
	}
	code, err := w.post(ctx, cfg, body, eventID)
	rec := store.WebhookDelivery{AlertID: eventID, Event: "resend", Attempt: 1, Code: code, TsMs: time.Now().UnixMilli(), Payload: string(body)}
	if err != nil {
		rec.Error = err.Error()
	}
	_ = w.st.SaveWebhookDelivery(ctx, rec)
	return err
}

// Test sends a synthetic event so the operator can verify the endpoint.
func (w *WebhookSender) Test(ctx context.Context) error {
	now := time.Now().UnixMilli()
	r := &store.AlertRule{ID: "test", Name: "投递测试", Severity: "info", Metric: "error_rate", Comparator: ">", Threshold: 5, WindowS: 300, Tenant: "default"}
	a := &store.Alert{ID: "test", Title: "Obs 投递测试", Status: "open", Value: 1, StartedMs: now, Message: "这是一条测试事件，收到即表示 webhook 配置正确。"}
	return w.Send(ctx, BuildPayload(w.cfg(), r, a, "test", now))
}
