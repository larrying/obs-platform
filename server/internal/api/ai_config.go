package api

import (
	"context"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/ai"
	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/cost"
)

// AI 配置页：GET 显示运行中的配置，POST 保存并立刻切换。
// 配置落控制面 setting 'ai_config'（AIConfig 文档），重启后由
// applyPersistedRuntimeConfig 恢复，不用改 YAML 再发版。

// aiConfigDoc 是持久化文档。APIKey 只在写入时出现：页面不会回显密钥，
// 读接口只给 api_key_set 布尔值。
type aiConfigDoc struct {
	Enabled bool   `json:"enabled"`
	BaseURL string `json:"base_url"`
	Model   string `json:"model"`
	APIKey  string `json:"api_key,omitempty"`
}

func (s *Server) handleAIConfig(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 200, s.aiConfigView())
		return
	}
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	var body struct {
		Enabled bool   `json:"enabled"`
		BaseURL string `json:"base_url"`
		Model   string `json:"model"`
		APIKey  string `json:"api_key"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "invalid body: "+err.Error())
		return
	}
	doc := aiConfigDoc{
		Enabled: body.Enabled,
		BaseURL: strings.TrimSpace(body.BaseURL),
		Model:   strings.TrimSpace(body.Model),
		APIKey:  strings.TrimSpace(body.APIKey),
	}
	// 空 key 沿用已保存的密钥：编辑 base_url/model 时页面拿不到旧密钥，
	// 不能因此把配置清空。
	if doc.APIKey == "" {
		doc.APIKey = s.cfg.AI.APIKey
	}
	if doc.Enabled && (doc.BaseURL == "" || doc.Model == "" || doc.APIKey == "") {
		writeErr(w, 400, "启用 AI 需要 base_url、model 与 api_key")
		return
	}
	if err := s.ctl.SetJSONSetting(r.Context(), control.SettingAIConfig, doc); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	s.applyAIConfig(doc)
	writeJSON(w, 200, s.aiConfigView())
}

// aiConfigView is what the page reads: the running configuration, never the key.
func (s *Server) aiConfigView() map[string]any {
	return map[string]any{
		"enabled":     s.ai != nil && s.cfg.AI.Enabled,
		"base_url":    s.cfg.AI.BaseURL,
		"model":       s.cfg.AI.Model,
		"api_key_set": s.cfg.AI.APIKey != "",
	}
}

// applyAIConfig makes the document the running configuration. Every handler
// reads s.cfg.AI.*, so updating it and rebuilding the client is the whole
// switch (same shapes New() builds from YAML).
func (s *Server) applyAIConfig(doc aiConfigDoc) {
	s.cfg.AI.Enabled = doc.Enabled
	s.cfg.AI.BaseURL = doc.BaseURL
	s.cfg.AI.Model = doc.Model
	s.cfg.AI.APIKey = doc.APIKey
	s.ai = nil
	if !doc.Enabled {
		return
	}
	clientCfg := ai.Config{
		BaseURL: doc.BaseURL, Model: doc.Model, APIKey: doc.APIKey,
		SessionID: s.cfg.AI.SessionID, Timeout: s.cfg.AI.Timeout,
		MaxOutputTokens: s.cfg.AI.MaxOutputTokens, ThinkingDisabled: s.cfg.AI.ThinkingDisabled,
	}
	if clientCfg.Enabled() {
		s.ai = ai.New(clientCfg)
	}
}

// handleAITest runs the smallest possible completion (10s cap) so the page can
// prove endpoint/key/model work before users depend on them. It never returns a
// non-200: "not configured" is an answer, not a crash. The token budget is small
// but not tiny: reasoning models return empty content below ~32 tokens.
func (s *Server) handleAITest(w http.ResponseWriter, r *http.Request) {
	if s.ai == nil || !s.cfg.AI.Enabled {
		writeJSON(w, 200, map[string]any{"ok": false, "latency_ms": 0, "error": "AI 未启用或配置不完整"})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	start := time.Now()
	res, err := s.ai.CompleteWithToolsMax(ctx, []ai.Message{
		{Role: "system", Content: "健康检查。只回复一个词：pong"},
		{Role: "user", Content: "ping"},
	}, nil, 64)
	latency := time.Since(start).Milliseconds()
	if err != nil {
		writeJSON(w, 200, map[string]any{"ok": false, "latency_ms": latency, "error": err.Error()})
		return
	}
	writeJSON(w, 200, map[string]any{
		"ok": true, "latency_ms": latency, "error": "",
		"model": res.Model, "reply": truncate(res.Content, 80),
	})
}

// applyPersistedRuntimeConfig restores the runtime-editable documents (prices,
// AI config, topic rules, PII rules) after the control plane opens, for the same
// reason alert_webhook and the evaluator configs are restored in New(): a
// restart must not silently revert what the UI saved to YAML/defaults.
// Every step logs and continues — a corrupt document must never block startup.
func (s *Server) applyPersistedRuntimeConfig(ctx context.Context) {
	if s.ctl == nil {
		return
	}
	// classify() 的规则来源：注册加载器即可，10s 缓存由 topic_rules.go 负责。
	ctl := s.ctl
	setTopicRulesSource(func(ctx context.Context) ([]TopicRule, bool) {
		var rules []TopicRule
		if ok, err := ctl.GetJSONSetting(ctx, control.SettingTopicRules, &rules); err != nil || !ok || len(rules) == 0 {
			return nil, false
		}
		return rules, true
	})

	// 价目表存的是模型定义文档；cost.Model 的 UnmarshalJSON 同时吃旧的
	// [输入,输出] 元组，所以老控制面数据不需要迁移。
	var prices map[string]cost.Model
	if ok, err := ctl.GetJSONSetting(ctx, control.SettingPrices, &prices); err != nil {
		log.Printf("restore prices: %v", err)
	} else if ok && len(prices) > 0 {
		s.costs.SetModels(prices)
	}

	var aiDoc aiConfigDoc
	if ok, err := ctl.GetJSONSetting(ctx, control.SettingAIConfig, &aiDoc); err != nil {
		log.Printf("restore ai config: %v", err)
	} else if ok {
		s.applyAIConfig(aiDoc)
	}

	var piiDoc piiRulesDoc
	if ok, err := ctl.GetJSONSetting(ctx, control.SettingPIIRules, &piiDoc); err != nil {
		log.Printf("restore pii rules: %v", err)
	} else if ok {
		if err := s.applyPIIRules(piiDoc); err != nil {
			log.Printf("restore pii rules: %v", err)
		}
	}
}
