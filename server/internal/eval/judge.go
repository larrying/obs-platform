// Package eval implements rule-based and LLM-as-judge evaluations.
package eval

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// JudgeConfig points at any OpenAI-compatible chat endpoint.
// OpenCode Go needs the extra x-opencode-session header.
type JudgeConfig struct {
	BaseURL      string        `yaml:"base_url"`
	Model        string        `yaml:"model"`
	APIKey       string        `yaml:"api_key"`
	SessionID    string        `yaml:"session_id"`
	Timeout      time.Duration `yaml:"timeout"`
	Mock         bool          `yaml:"mock"`
	MaxPerRun    int           `yaml:"max_per_run"`
	Temperature  float64       `yaml:"temperature"`
}

func (c JudgeConfig) Enabled() bool { return c.Mock || (c.BaseURL != "" && c.APIKey != "") }

type Judge struct {
	cfg     JudgeConfig
	client  *http.Client
	onUsage func(model string, tokensIn, tokensOut int64)
}

func NewJudge(cfg JudgeConfig) *Judge {
	if cfg.Timeout <= 0 {
		cfg.Timeout = 25 * time.Second
	}
	if cfg.SessionID == "" {
		cfg.SessionID = "obs-eval"
	}
	return &Judge{cfg: cfg, client: &http.Client{Timeout: cfg.Timeout}}
}

// SetUsage wires the token accounting for judge calls. The judge is a model
// call the platform pays for itself, so its usage must land in the self-cost
// ledger next to the copilot assistant's.
func (j *Judge) SetUsage(fn func(model string, tokensIn, tokensOut int64)) { j.onUsage = fn }

type chatReq struct {
	Model       string    `json:"model"`
	Messages    []chatMsg `json:"messages"`
	Temperature float64   `json:"temperature"`
}
type chatMsg struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}
type chatResp struct {
	Choices []struct {
		Message struct {
			Content string `json:"content"`
		} `json:"message"`
	} `json:"choices"`
	Usage struct {
		PromptTokens     int `json:"prompt_tokens"`
		CompletionTokens int `json:"completion_tokens"`
	} `json:"usage"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

// Score asks the model for a JSON verdict {score, label, reason}.
func (j *Judge) Score(ctx context.Context, system, user string) (float64, string, string, error) {
	if j.cfg.Mock {
		// Deterministic pseudo-score so the pipeline/UI can be exercised offline.
		h := sha256.Sum256([]byte(user))
		score := 0.35 + float64(h[0]%60)/100.0
		label := "mock-good"
		if score < 0.6 {
			label = "mock-weak"
		}
		return score, label, fmt.Sprintf("mock judge (bucket %d)", h[1]%10), nil
	}
	body, _ := json.Marshal(chatReq{
		Model: j.cfg.Model,
		Messages: []chatMsg{
			{Role: "system", Content: system},
			{Role: "user", Content: user},
		},
		Temperature: j.cfg.Temperature,
	})
	url := strings.TrimRight(j.cfg.BaseURL, "/") + "/chat/completions"
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return 0, "", "", err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Authorization", "Bearer "+j.cfg.APIKey)
	req.Header.Set("x-opencode-session", j.cfg.SessionID)
	resp, err := j.client.Do(req)
	if err != nil {
		return 0, "", "", err
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode != 200 {
		return 0, "", "", fmt.Errorf("judge %d: %s", resp.StatusCode, strings.TrimSpace(string(raw)))
	}
	var cr chatResp
	if err := json.Unmarshal(raw, &cr); err != nil {
		return 0, "", "", err
	}
	if cr.Error != nil {
		return 0, "", "", fmt.Errorf("judge: %s", cr.Error.Message)
	}
	if len(cr.Choices) == 0 {
		return 0, "", "", fmt.Errorf("judge: empty response")
	}
	if j.onUsage != nil {
		j.onUsage(j.cfg.Model, int64(cr.Usage.PromptTokens), int64(cr.Usage.CompletionTokens))
	}
	return parseVerdict(cr.Choices[0].Message.Content)
}

// parseVerdict tolerates markdown fences and extra prose around the JSON.
func parseVerdict(s string) (float64, string, string, error) {
	s = strings.TrimSpace(s)
	if i := strings.Index(s, "{"); i >= 0 {
		if j := strings.LastIndex(s, "}"); j > i {
			s = s[i : j+1]
		}
	}
	var v struct {
		Score  float64 `json:"score"`
		Label  string  `json:"label"`
		Reason string  `json:"reason"`
	}
	if err := json.Unmarshal([]byte(s), &v); err != nil {
		return 0, "", "", fmt.Errorf("judge verdict is not JSON: %s", truncate(s, 160))
	}
	if v.Score > 1 {
		v.Score = v.Score / 100
	}
	if v.Score < 0 {
		v.Score = 0
	}
	if v.Score > 1 {
		v.Score = 1
	}
	if v.Label == "" {
		v.Label = labelFor(v.Score)
	}
	return v.Score, v.Label, v.Reason, nil
}

func labelFor(score float64) string {
	switch {
	case score >= 0.85:
		return "good"
	case score >= 0.7:
		return "acceptable"
	case score >= 0.4:
		return "weak"
	}
	return "bad"
}

func truncate(s string, n int) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// Config returns a copy (for the API's read-only view).
func (j *Judge) Config() JudgeConfig {
	c := j.cfg
	c.APIKey = ""
	return c
}
