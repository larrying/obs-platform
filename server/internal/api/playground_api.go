package api

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/ai"
)

// Prompt Playground（A5）：把一段模板（可含 {{var}}）按变量渲染后直接跑一次
// 模型，返回原始输出 / token / 成本，是 prompt 迭代的闭环入口。
// 多模型对比（C3）与保存配置（C4）在 playground_compare.go，跑模型的逻辑都走
// 本文件的 playgroundRunOne。
const (
	playgroundDefaultMaxTokens = 512
	playgroundMaxTokensLimit   = 8192
	playgroundDefaultTemp      = 0.2
	playgroundTimeout          = 60 * time.Second
	// 空返回几乎总是 max_tokens 太小，单跑和对比给同一句提示，避免两处口径不一致
	playgroundEmptyOutputWarning = "模型返回了空内容（可能是 max_tokens 太小或被思考占用），调大 max_tokens 后重试"
	playgroundModelCallErrPrefix = "模型调用失败："
)

// playgroundRunResult 是一次模型调用的完整结果。单跑与多模型对比共用同一份形状：
// 对比要并排列出耗时 / token / 成本，两处各算一遍迟早会算出不同的数。
type playgroundRunResult struct {
	Model        string          `json:"model"`
	Output       string          `json:"output"`
	LatencyMS    int64           `json:"latency_ms"`
	Usage        playgroundUsage `json:"usage"`
	CostUSD      float64         `json:"cost_usd"`
	Warnings     []string        `json:"warnings"`
	FinishReason string          `json:"finish_reason,omitempty"`
}

type playgroundUsage struct {
	InputTokens  int `json:"input_tokens"`
	OutputTokens int `json:"output_tokens"`
}

// playgroundRunOneFn 是「跑一个模型」唯一的接缝：单跑、对比、单测都走它。
// 测试里换成假实现，就不会真的发 HTTP 请求（也不需要任何 key）。
var playgroundRunOneFn = (*Server).playgroundRunOne

// playgroundRunOne 用一次性的 ai.Client 跑一个模型，返回原始输出 / token / 成本。
// 失败时也带上模型名与耗时：对比里那一列仍然要显示“哪个模型、跑了多久才失败”。
func (s *Server) playgroundRunOne(ctx context.Context, model string, temperature float64, maxTokens int, rendered string) (playgroundRunResult, error) {
	out := playgroundRunResult{Model: model, Warnings: []string{}}
	// 每次现建客户端：模型名、temperature、max_tokens 都是单次调用的参数，而
	// ai.Client 把它们烤进了构造配置里；复用同一个客户端就无法按次覆盖。
	client := ai.New(ai.Config{
		BaseURL: s.cfg.AI.BaseURL, Model: model, APIKey: s.cfg.AI.APIKey,
		SessionID: s.cfg.AI.SessionID, Timeout: playgroundTimeout,
		MaxOutputTokens: maxTokens, Temperature: temperature,
		ThinkingDisabled: s.cfg.AI.ThinkingDisabled,
	})
	ctx, cancel := context.WithTimeout(ctx, playgroundTimeout)
	defer cancel()
	start := time.Now()
	// 模板整体就是 user 消息：playground 只试跑“用户这一侧”的 prompt，
	// 不塞 system 提示词，否则调出来的输出与线上对不上。
	res, err := client.CompleteWithToolsMax(ctx, []ai.Message{{Role: "user", Content: rendered}}, nil, maxTokens)
	out.LatencyMS = time.Since(start).Milliseconds()
	if err != nil {
		return out, err
	}
	out.Model = res.Model
	out.Output = res.Content
	out.FinishReason = res.FinishReason
	out.Usage = playgroundUsage{InputTokens: res.PromptTok, OutputTokens: res.OutputTok}
	if s.costs != nil {
		out.CostUSD = round6(s.costs.Compute(res.Model, int64(res.PromptTok), int64(res.OutputTok)))
	}
	return out, nil
}

// playgroundAIMissing 返回 503 的中文原因（空串 = 已配置）。
// 「还没配置」不是后端错误：接口一律回 503 + 一句能照着做的提示，而不是 500。
func (s *Server) playgroundAIMissing() string {
	if s.ai == nil || s.cfg == nil || !s.cfg.AI.Enabled || strings.TrimSpace(s.cfg.AI.BaseURL) == "" ||
		strings.TrimSpace(s.cfg.AI.APIKey) == "" {
		return "模型未配置：请在「设置 → AI 配置」填写 base_url / model / api_key 后重试" +
			"（或设置 OBS_AI_BASE_URL / OBS_AI_MODEL / OBS_AI_KEY 后重启服务）"
	}
	return ""
}

// POST /api/v1/playground/run
// {"prompt":"…{{name}}…","vars":{"name":"zoe"},"model":"可覆盖","temperature":0.2,"max_tokens":512}
func (s *Server) handlePlaygroundRun(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Prompt      string            `json:"prompt"`
		Vars        map[string]string `json:"vars"`
		Model       string            `json:"model"`
		Temperature *float64          `json:"temperature"`
		MaxTokens   int               `json:"max_tokens"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid body: "+err.Error())
		return
	}
	prompt := strings.TrimSpace(body.Prompt)
	if prompt == "" {
		writeErr(w, http.StatusBadRequest, "prompt 不能为空")
		return
	}
	if msg := s.playgroundAIMissing(); msg != "" {
		writeErr(w, http.StatusServiceUnavailable, msg)
		return
	}
	model := strings.TrimSpace(body.Model)
	if model == "" {
		model = s.cfg.AI.Model
	}
	if model == "" {
		writeErr(w, http.StatusBadRequest, "model 不能为空：请求里没指定，AI 配置里也没填")
		return
	}
	temp := playgroundDefaultTemp
	if body.Temperature != nil {
		temp = *body.Temperature
	}
	if temp < 0 || temp > 2 {
		writeErr(w, http.StatusBadRequest, "temperature 必须在 0~2 之间")
		return
	}
	maxTokens := body.MaxTokens
	if maxTokens == 0 {
		maxTokens = playgroundDefaultMaxTokens
	}
	if maxTokens < 1 || maxTokens > playgroundMaxTokensLimit {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("max_tokens 必须在 1~%d 之间", playgroundMaxTokensLimit))
		return
	}

	rendered, warnings := renderPromptVars(prompt, body.Vars)
	res, err := playgroundRunOneFn(s, r.Context(), model, temp, maxTokens, rendered)
	if err != nil {
		writeErr(w, http.StatusBadGateway, playgroundModelCallErrPrefix+redactSecret(err.Error(), s.cfg.AI.APIKey))
		return
	}
	if strings.TrimSpace(res.Output) == "" {
		warnings = append(warnings, playgroundEmptyOutputWarning)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"output":        res.Output,
		"model":         res.Model,
		"latency_ms":    res.LatencyMS,
		"usage":         map[string]any{"input_tokens": res.Usage.InputTokens, "output_tokens": res.Usage.OutputTokens},
		"cost_usd":      res.CostUSD,
		"warnings":      warnings,
		"finish_reason": res.FinishReason,
	})
}

// promptVarRe 只认 {{NAME}} 形态（允许空格与字母数字/下划线/点/连字符）：
// 与前端模板编辑器保持一致，避免误伤 {{ 这种普通文本。
var promptVarRe = regexp.MustCompile(`\{\{\s*([A-Za-z0-9_.\-]+)\s*\}\}`)

// renderPromptVars 替换 {{var}}：只替换提供了值的变量，未提供的原样保留并给出
// 警告 —— 在 playground 里“模板没渲染对”和“模型答得不好”必须是两件事。
func renderPromptVars(tpl string, vars map[string]string) (string, []string) {
	warnings := []string{}
	seen := map[string]bool{}
	out := promptVarRe.ReplaceAllStringFunc(tpl, func(match string) string {
		name := promptVarRe.FindStringSubmatch(match)[1]
		if v, ok := vars[name]; ok {
			return v
		}
		if !seen[name] {
			seen[name] = true
			warnings = append(warnings, "变量 {{"+name+"}} 未提供，已原样保留")
		}
		return match
	})
	return out, warnings
}

// redactSecret 保证错误透传时不泄露密钥：部分 provider 会在报错体里回显 key。
func redactSecret(msg, secret string) string {
	if strings.TrimSpace(secret) == "" {
		return msg
	}
	return strings.ReplaceAll(msg, secret, "***")
}
