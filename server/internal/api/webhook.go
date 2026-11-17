package api

import (
	"encoding/json"
	"net/http"
	"strconv"
	"time"

	"github.com/obsplatform/obs/server/internal/alert"
)

// handleWebhookConfig exposes the single outbound integration: the company's
// internal alerting platform. Everything else (routing, on-call, notifications)
// is owned by that platform, not by Obs.
func (s *Server) handleWebhookConfig(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		var body struct {
			Enabled bool   `json:"enabled"`
			URL     string `json:"url"`
			Secret  string `json:"secret"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		s.webhookMu.Lock()
		s.webhookCfg.Enabled = body.Enabled
		if body.URL != "" {
			s.webhookCfg.URL = body.URL
		}
		s.webhookCfg.Secret = body.Secret
		cfg := s.webhookCfg
		s.webhookMu.Unlock()
		if s.ctl != nil {
			if b, err := json.Marshal(cfg); err == nil {
				_ = s.ctl.SetSetting(r.Context(), "alert_webhook", string(b))
			}
		}
		writeJSON(w, 200, map[string]any{"webhook": redactWebhook(cfg)})
	default:
		writeJSON(w, 200, map[string]any{"webhook": redactWebhook(s.webhookConfig())})
	}
}

func redactWebhook(c alert.WebhookConfig) map[string]any {
	return map[string]any{
		"enabled": c.Enabled, "url": c.URL, "base_url": c.BaseURL,
		// 只回显是否已设置，避免把密钥回传给前端
		"secret_set": c.Secret != "",
	}
}

func (s *Server) webhookConfig() alert.WebhookConfig {
	s.webhookMu.RLock()
	defer s.webhookMu.RUnlock()
	return s.webhookCfg
}

// handleWebhookTest sends a synthetic event through the real delivery path.
func (s *Server) handleWebhookTest(w http.ResponseWriter, r *http.Request) {
	if s.webhook == nil {
		writeErr(w, 503, "webhook sender not configured")
		return
	}
	if err := s.webhook.Test(r.Context()); err != nil {
		writeErr(w, 502, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "at": time.Now().UnixMilli()})
}

// handleAlertDeliveries lists the delivery log (failures are visible here).
func (s *Server) handleAlertDeliveries(w http.ResponseWriter, r *http.Request) {
	limit := 100
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= 500 {
			limit = n
		}
	}
	list, err := s.st.ListWebhookDeliveries(r.Context(), limit)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"deliveries": list})
}

// handleDeliveryResend replays a stored payload by id (manual retry).
func (s *Server) handleDeliveryResend(w http.ResponseWriter, r *http.Request) {
	if s.webhook == nil {
		writeErr(w, 503, "webhook sender not configured")
		return
	}
	id, _ := strconv.ParseInt(r.PathValue("id"), 10, 64)
	list, err := s.st.ListWebhookDeliveries(r.Context(), 500)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	for _, d := range list {
		if d.ID != id {
			continue
		}
		var p alert.WebhookPayload
		if err := json.Unmarshal([]byte(d.Payload), &p); err != nil {
			writeErr(w, 400, "stored payload is not valid JSON")
			return
		}
		if err := s.webhook.Resend(r.Context(), []byte(d.Payload), p.EventID+"-resend"); err != nil {
			writeErr(w, 502, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	writeErr(w, 404, "delivery not found")
}
