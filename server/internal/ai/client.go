// Package ai talks to an OpenAI-compatible chat endpoint and turns a
// deterministic ContextPack into a structured, citation-checked verdict.
package ai

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// Config points at any OpenAI-compatible chat endpoint.
type Config struct {
	ThinkingDisabled bool
	BaseURL          string
	Model            string
	APIKey           string
	SessionID        string
	Timeout          time.Duration
	MaxOutputTokens  int
	Temperature      float64
}

func (c Config) Enabled() bool { return c.BaseURL != "" && c.APIKey != "" && c.Model != "" }

// Client is a minimal chat-completions client (no SDK dependency).
type Client struct {
	cfg  Config
	http *http.Client
}

func New(cfg Config) *Client {
	if cfg.Timeout <= 0 {
		cfg.Timeout = 90 * time.Second
	}
	if cfg.MaxOutputTokens <= 0 {
		cfg.MaxOutputTokens = 2000
	}
	if cfg.SessionID == "" {
		cfg.SessionID = "agentobs-ai"
	}
	return &Client{cfg: cfg, http: &http.Client{Timeout: cfg.Timeout}}
}

// Result is one completion plus the bookkeeping the UI shows in the footer.
type Result struct {
	Content      string
	Reasoning    string
	Model        string
	FinishReason string
	PromptTok    int
	OutputTok    int
	LatencyMs    int64
	ToolCalls    []ToolCall
}

type chatRequest struct {
	Model       string            `json:"model"`
	Messages    []message         `json:"messages"`
	Thinking    map[string]string `json:"thinking,omitempty"`
	Temperature float64           `json:"temperature"`
	MaxTokens   int               `json:"max_tokens,omitempty"`
	ResponseFmt *respFormat       `json:"response_format,omitempty"`
	Tools       []Tool            `json:"tools,omitempty"`
	ToolChoice  string            `json:"tool_choice,omitempty"`
}

type respFormat struct {
	Type string `json:"type"`
}

type message struct {
	Role       string     `json:"role"`
	Content    string     `json:"content"`
	ToolCalls  []ToolCall `json:"tool_calls,omitempty"`
	ToolCallID string     `json:"tool_call_id,omitempty"`
	Name       string     `json:"name,omitempty"`
}

// Message is one turn of a tool-using conversation.
type Message struct {
	Role       string
	Content    string
	ToolCalls  []ToolCall
	ToolCallID string
	Name       string
}

// ToolCall is a model request to invoke one function.
type ToolCall struct {
	ID       string       `json:"id"`
	Type     string       `json:"type"`
	Function ToolFunction `json:"function"`
}

// ToolFunction is the callable part of a tool call / tool definition.
type ToolFunction struct {
	Name      string `json:"name"`
	Arguments string `json:"arguments"`
}

// Tool is a function the model may call (OpenAI "tools" schema).
type Tool struct {
	Type     string `json:"type"`
	Function struct {
		Name        string         `json:"name"`
		Description string         `json:"description"`
		Parameters  map[string]any `json:"parameters"`
	} `json:"function"`
}

type chatResponse struct {
	Model   string `json:"model"`
	Choices []struct {
		FinishReason string `json:"finish_reason"`
		Message      struct {
			Content   string     `json:"content"`
			Reasoning string     `json:"reasoning_content"`
			ToolCalls []ToolCall `json:"tool_calls"`
		} `json:"message"`
	} `json:"choices"`
	Usage struct {
		PromptTokens int `json:"prompt_tokens"`
		OutputTokens int `json:"completion_tokens"`
	} `json:"usage"`
	Error *struct {
		Message string `json:"message"`
	} `json:"error"`
}

// Complete runs one chat completion. JSON mode is requested but not required:
// callers parse the JSON object out of the reply (models sometimes wrap it).
// Model reports the configured model name (shown in the UI footer).
func (c *Client) Model() string { return c.cfg.Model }

// CompleteWithTools runs one chat completion with optional function calling.
// It is the same transport as Complete, kept separate so the single-shot path
// stays simple (no tools, no tool_choice).
func (c *Client) CompleteWithTools(ctx context.Context, msgs []Message, tools []Tool) (*Result, error) {
	return c.CompleteWithToolsMax(ctx, msgs, tools, 0)
}

// CompleteWithToolsMax is CompleteWithTools with a per-call output token cap.
// maxTokens <= 0 keeps the configured value; the chat loop raises it when a
// model returns empty/truncated content because it burned the budget first.
func (c *Client) CompleteWithToolsMax(ctx context.Context, msgs []Message, tools []Tool, maxTokens int) (*Result, error) {
	wire := make([]message, 0, len(msgs))
	for _, m := range msgs {
		wire = append(wire, message{
			Role: m.Role, Content: m.Content,
			ToolCalls: m.ToolCalls, ToolCallID: m.ToolCallID, Name: m.Name,
		})
	}
	maxTok := c.cfg.MaxOutputTokens
	if maxTokens > 0 {
		maxTok = maxTokens
	}
	req := chatRequest{
		Model:       c.cfg.Model,
		Temperature: c.cfg.Temperature,
		MaxTokens:   maxTok,
		Messages:    wire,
		Tools:       tools,
	}
	if len(tools) > 0 {
		req.ToolChoice = "auto"
	}
	if c.cfg.ThinkingDisabled {
		// Reasoning models spend the whole budget thinking and return an empty
		// content field; every OpenAI-compatible gateway we target accepts this.
		req.Thinking = map[string]string{"type": "disabled"}
	}
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	url := strings.TrimRight(c.cfg.BaseURL, "/") + "/chat/completions"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+c.cfg.APIKey)
	httpReq.Header.Set("x-opencode-session", c.cfg.SessionID)
	httpReq.Header.Set("User-Agent", "agentobs/1.0 (+ai-analysis)")

	start := time.Now()
	resp, err := c.http.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("ai request: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 8<<20))
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("ai HTTP %d: %s", resp.StatusCode, truncate(strings.TrimSpace(string(raw)), 300))
	}
	var cr chatResponse
	if err := json.Unmarshal(raw, &cr); err != nil {
		return nil, fmt.Errorf("ai decode: %w", err)
	}
	if cr.Error != nil {
		return nil, fmt.Errorf("ai: %s", cr.Error.Message)
	}
	if len(cr.Choices) == 0 {
		return nil, fmt.Errorf("ai: empty response")
	}
	ch := cr.Choices[0]
	return &Result{
		Content:      ch.Message.Content,
		Reasoning:    ch.Message.Reasoning,
		FinishReason: ch.FinishReason,
		Model:        firstNonEmpty(cr.Model, c.cfg.Model),
		PromptTok:    cr.Usage.PromptTokens,
		OutputTok:    cr.Usage.OutputTokens,
		LatencyMs:    time.Since(start).Milliseconds(),
		ToolCalls:    ch.Message.ToolCalls,
	}, nil
}

func (c *Client) Complete(ctx context.Context, system, user string, jsonMode bool) (*Result, error) {
	req := chatRequest{
		Model:       c.cfg.Model,
		Temperature: c.cfg.Temperature,
		MaxTokens:   c.cfg.MaxOutputTokens,
		Messages: []message{
			{Role: "system", Content: system},
			{Role: "user", Content: user},
		},
	}
	// response_format is intentionally not sent: several OpenAI-compatible
	// gateways truncate or reject it for reasoning models. We extract JSON from
	// the text instead.
	_ = jsonMode
	body, err := json.Marshal(req)
	if err != nil {
		return nil, err
	}
	url := strings.TrimRight(c.cfg.BaseURL, "/") + "/chat/completions"
	httpReq, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return nil, err
	}
	httpReq.Header.Set("Content-Type", "application/json")
	httpReq.Header.Set("Authorization", "Bearer "+c.cfg.APIKey)
	httpReq.Header.Set("x-opencode-session", c.cfg.SessionID)
	httpReq.Header.Set("User-Agent", "agentobs/1.0 (+ai-analysis)")

	start := time.Now()
	resp, err := c.http.Do(httpReq)
	if err != nil {
		return nil, fmt.Errorf("ai request: %w", err)
	}
	defer resp.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("ai HTTP %d: %s", resp.StatusCode, truncate(strings.TrimSpace(string(raw)), 300))
	}
	var cr chatResponse
	if err := json.Unmarshal(raw, &cr); err != nil {
		return nil, fmt.Errorf("ai decode: %w", err)
	}
	if cr.Error != nil {
		return nil, fmt.Errorf("ai: %s", cr.Error.Message)
	}
	if len(cr.Choices) == 0 {
		return nil, fmt.Errorf("ai: empty response")
	}
	content := cr.Choices[0].Message.Content
	reasoning := cr.Choices[0].Message.Reasoning
	if strings.TrimSpace(content) == "" && strings.Contains(reasoning, "{") {
		// Reasoning-only replies happen when the token budget is spent on
		// thinking; fall back to the JSON the model drafted in its reasoning.
		content = reasoning
	}
	return &Result{
		FinishReason: cr.Choices[0].FinishReason,
		Content:      content,
		Reasoning:    reasoning,
		Model:        firstNonEmpty(cr.Model, c.cfg.Model),
		PromptTok:    cr.Usage.PromptTokens,
		OutputTok:    cr.Usage.OutputTokens,
		LatencyMs:    time.Since(start).Milliseconds(),
	}, nil
}

func firstNonEmpty(v ...string) string {
	for _, s := range v {
		if s != "" {
			return s
		}
	}
	return ""
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

// ExtractJSONCandidates returns every balanced {...} object found in the reply,
// longest first. Models sometimes emit a fragment plus a fenced full answer, so
// callers try each candidate until one parses and validates.
func ExtractJSONCandidates(s string) []string {
	var out []string
	depth := 0
	start := -1
	inStr := false
	esc := false
	for i, r := range s {
		if inStr {
			if esc {
				esc = false
			} else if r == '\\' {
				esc = true
			} else if r == '"' {
				inStr = false
			}
			continue
		}
		switch r {
		case '"':
			inStr = true
		case '{':
			if depth == 0 {
				start = i
			}
			depth++
		case '}':
			if depth > 0 {
				depth--
				if depth == 0 && start >= 0 {
					out = append(out, s[start:i+1])
					start = -1
				}
			}
		}
	}
	// Longest first: the complete object beats an incidental fragment.
	for i := 0; i < len(out); i++ {
		for j := i + 1; j < len(out); j++ {
			if len(out[j]) > len(out[i]) {
				out[i], out[j] = out[j], out[i]
			}
		}
	}
	if len(out) == 0 {
		out = append(out, s)
	}
	return out
}

// MaxOutputTokens reports the configured output token cap (for error hints).
func (c *Client) MaxOutputTokens() int { return c.cfg.MaxOutputTokens }

// RepairTruncatedJSON closes an unterminated string and the brackets left open
// by an output that hit max_tokens. Callers try the repaired text before
// giving up: a clipped answer beats "unexpected end of JSON input".
func RepairTruncatedJSON(s string) string {
	start := strings.IndexAny(s, "{[")
	if start < 0 {
		return s
	}
	body := s[start:]
	var stack []rune
	inStr, esc := false, false
	for _, r := range body {
		if inStr {
			if esc {
				esc = false
			} else if r == '\\' {
				esc = true
			} else if r == '"' {
				inStr = false
			}
			continue
		}
		switch r {
		case '"':
			inStr = true
		case '{', '[':
			stack = append(stack, r)
		case '}', ']':
			if len(stack) > 0 {
				stack = stack[:len(stack)-1]
			}
		}
	}
	if !inStr && len(stack) == 0 {
		return s // already balanced
	}
	out := body
	if inStr {
		if esc { // trailing backslash cannot be escaped away
			out = strings.TrimSuffix(out, "\\")
		}
		out += `"`
	}
	for i := len(stack) - 1; i >= 0; i-- {
		if stack[i] == '{' {
			out += "}"
		} else {
			out += "]"
		}
	}
	return out
}
