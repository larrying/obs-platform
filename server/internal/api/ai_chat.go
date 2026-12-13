package api

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/ai"
	"github.com/obsplatform/obs/server/internal/cost"
	"github.com/obsplatform/obs/server/internal/store"
)

// aiChatSystemPrompt drives the persistent assistant: conversational, but it
// must answer from the context pack and cite refs (same rule as investigations).
const aiChatSystemPrompt = `你是 Obs 的可观测助手，嵌在值班工程师当前页面的右侧面板里。

你会收到：
1) 当前页面的上下文（路由、筛选、时间窗，可能还有具体问题/告警/链路）；
2) 一份后端算好的数据包（症状、影响实体、错误聚类、依赖、基线）；
3) 用户的追问。

规则：
- 回答用简体中文，先给结论（1-2 句），再给依据；总长度尽量 ≤ 200 字，除非用户要求详细。
- 数字只能来自数据包或工具返回；不要估算。
- 需要更多证据时调用只读工具（最多 6 次）。
- 每条关键结论在 refs 里给出数据包/工具返回的 ref（trace:… span:… service:… tool:… model:… error:… query:…）。
- 证据不足就直说"当前数据不足以判断"，并说明缺什么。
- 只输出一个 JSON 对象（不要 markdown 代码块）：
{"answer":"回答正文（可用换行）","refs":["..."],"followups":["建议的下一句追问，最多 3 条"]}`

type aiChatRequest struct {
	Question string   `json:"q"`
	Route    string   `json:"route"`
	Query    string   `json:"filter"`
	FromMs   int64    `json:"from_ms"`
	ToMs     int64    `json:"to_ms"`
	Kind     string   `json:"kind"` // optional: problem|alert|trace
	ID       string   `json:"id"`
	History  []aiTurn `json:"history"`
}

type aiTurn struct {
	Role    string `json:"role"`
	Content string `json:"content"`
}

type aiChatAnswer struct {
	Answer    string   `json:"answer"`
	Refs      []string `json:"refs"`
	Followups []string `json:"followups"`
}

// handleAIStatus reports whether Copilot is usable without touching the model.
// The panel checks this before opening the SSE stream: probing /ai/chat itself
// would run a full completion just to learn that AI is disabled.
func (s *Server) handleAIStatus(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"enabled":  s.ai != nil && s.cfg.AI.Enabled,
		"model":    s.cfg.AI.Model,
		"policy":   s.cfg.AI.DataPolicy,
		"base_url": s.cfg.AI.BaseURL,
	})
}

// selfCost is GET /api/v1/platform/self-cost: the tokens and money Obs spent on
// its own model calls (copilot assistant, eval judge), not the tenants'.
type selfCost struct {
	FromMs    int64            `json:"from_ms"`
	ToMs      int64            `json:"to_ms"`
	TokensIn  int64            `json:"tokens_in"`
	TokensOut int64            `json:"tokens_out"`
	CostUSD   float64          `json:"cost_usd"`
	ByCaller  []selfCostCaller `json:"by_caller"`
}

type selfCostCaller struct {
	Caller    string  `json:"caller"`
	Calls     int64   `json:"calls"`
	TokensIn  int64   `json:"tokens_in"`
	TokensOut int64   `json:"tokens_out"`
	CostUSD   float64 `json:"cost_usd"`
}

// buildSelfCost prices the stored (caller, model) buckets with the same table
// span cost uses and folds them per caller. Cost is not stored: a price change
// must re-price history instead of leaving stale dollars behind.
func buildSelfCost(rows []store.AITokenSpendRow, prices *cost.Table, fromMs, toMs int64) selfCost {
	out := selfCost{FromMs: fromMs, ToMs: toMs, ByCaller: []selfCostCaller{}}
	idx := make(map[string]int, len(rows))
	for _, row := range rows {
		var usd float64
		if prices != nil {
			usd = prices.Compute(row.Model, row.TokensIn, row.TokensOut)
		}
		out.TokensIn += row.TokensIn
		out.TokensOut += row.TokensOut
		out.CostUSD += usd
		i, ok := idx[row.Caller]
		if !ok {
			i = len(out.ByCaller)
			idx[row.Caller] = i
			out.ByCaller = append(out.ByCaller, selfCostCaller{Caller: row.Caller})
		}
		c := &out.ByCaller[i]
		c.Calls += row.Calls
		c.TokensIn += row.TokensIn
		c.TokensOut += row.TokensOut
		c.CostUSD += usd
	}
	out.CostUSD = round6(out.CostUSD)
	for i := range out.ByCaller {
		out.ByCaller[i].CostUSD = round6(out.ByCaller[i].CostUSD)
	}
	return out
}

// round6 keeps sub-cent spend readable (a copilot turn costs fractions of a
// cent, so two decimals would flatten every figure to 0.00).
func round6(v float64) float64 { return math.Round(v*1e6) / 1e6 }

// handleSelfCost reports the platform's own AI bill over the last 24h (or
// ?hours=N). Separate from /api/v1/platform/cost, which answers “what do my
// tenants' traces cost”.
func (s *Server) handleSelfCost(w http.ResponseWriter, r *http.Request) {
	now := time.Now().UnixMilli()
	from := now - 24*3600_000
	if v := r.URL.Query().Get("hours"); v != "" {
		if h, err := strconv.Atoi(v); err == nil && h > 0 && h <= 24*30 {
			from = now - int64(h)*3600_000
		}
	}
	rows, err := s.st.AITokenSpendByCaller(r.Context(), from, now)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, buildSelfCost(rows, s.costs, from, now))
}

// recordCopilotSpend books one assistant model call to the platform's own AI
// spend. The request context is detached: the answer is already on the wire
// when we write, and a stream the client closed must not lose paid tokens.
func (s *Server) recordCopilotSpend(ctx context.Context, model string, tokensIn, tokensOut int) {
	if tokensIn == 0 && tokensOut == 0 {
		return
	}
	if model == "" {
		model = s.cfg.AI.Model
	}
	_ = s.st.RecordAITokenSpend(context.WithoutCancel(ctx), store.AITokenSpend{
		Caller: store.CallerCopilotChat, Model: model,
		TokensIn: int64(tokensIn), TokensOut: int64(tokensOut),
		TsMs: time.Now().UnixMilli(),
	})
}

// handleAIChat streams one assistant turn (SSE): step_start/step_end while it
// queries, then "answer" with text + refs, then "done".
func (s *Server) handleAIChat(w http.ResponseWriter, r *http.Request) {
	if s.ai == nil || !s.cfg.AI.Enabled {
		writeErr(w, 503, "AI is not configured")
		return
	}
	// format=json collapses the SSE stream into one JSON body (CLI / e2e / SDK).
	var cap *captureWriter
	if r.URL.Query().Get("format") == "json" {
		cap = &captureWriter{}
		real := w
		w = cap
		defer func() { writeChatJSON(real, cap.buf.String()) }()
	}
	var req aiChatRequest
	if q := r.URL.Query().Get("payload"); q != "" {
		_ = json.Unmarshal([]byte(q), &req)
	}
	if strings.TrimSpace(req.Question) == "" {
		writeErr(w, 400, "q is required")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 170*time.Second)
	defer cancel()

	f := store.Filter{FromMs: req.FromMs, ToMs: req.ToMs}
	if f.ToMs <= 0 || f.FromMs <= 0 || f.ToMs <= f.FromMs {
		f.ToMs = time.Now().UnixMilli()
		f.FromMs = f.ToMs - 3*3600_000
	}
	if req.Kind != "" && req.ID != "" {
		var pack *aiPack
		var err error
		switch req.Kind {
		case "problem":
			pack, err = s.aiPackProblem(ctx, req.ID)
		case "alert":
			pack, err = s.aiPackAlert(ctx, req.ID)
		case "trace":
			pack, err = s.aiPackTrace(ctx, req.ID)
		}
		if err == nil && pack != nil {
			s.runChat(ctx, w, r, req, pack, f)
			return
		}
	}
	pack := s.aiPackPage(ctx, f, req.Route, req.Query)
	s.runChat(ctx, w, r, req, pack, f)
}

// captureWriter buffers the SSE stream so it can be returned as JSON.
type captureWriter struct {
	h   http.Header
	buf bytes.Buffer
}

func (c *captureWriter) Header() http.Header {
	if c.h == nil {
		c.h = http.Header{}
	}
	return c.h
}
func (c *captureWriter) Write(p []byte) (int, error) { return c.buf.Write(p) }
func (c *captureWriter) WriteHeader(int)             {}
func (c *captureWriter) Flush()                      {}

// writeChatJSON turns the buffered SSE events into {answer,steps,meta}|{error}.
func writeChatJSON(w http.ResponseWriter, stream string) {
	out := map[string]any{}
	var steps []aiStep
	for _, block := range strings.Split(stream, "\n\n") {
		var name, data string
		for _, line := range strings.Split(block, "\n") {
			if v, ok := strings.CutPrefix(line, "event: "); ok {
				name = v
			} else if v, ok := strings.CutPrefix(line, "data: "); ok {
				data = v
			}
		}
		if name == "" || data == "" {
			continue
		}
		var payload map[string]any
		_ = json.Unmarshal([]byte(data), &payload)
		switch name {
		case "answer":
			out["answer"] = payload["answer"]
			out["meta"] = payload["meta"]
		case "error":
			out["error"] = payload["message"]
		case "step_end":
			var st aiStep
			b, _ := json.Marshal(payload)
			_ = json.Unmarshal(b, &st)
			steps = append(steps, st)
		}
	}
	out["steps"] = steps
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(out)
}

func (s *Server) runChat(ctx context.Context, w http.ResponseWriter, r *http.Request, req aiChatRequest, pack *aiPack, f store.Filter) {
	sse := newSSE(w)
	emit := sse.send
	started := time.Now()
	emit("start", map[string]any{"route": req.Route, "model": s.cfg.AI.Model})

	// Compact history: the panel is session-only, so a few turns is enough.
	var msgs []ai.Message
	msgs = append(msgs, ai.Message{Role: "namespace", Content: aiChatSystemPrompt})
	msgs = append(msgs, ai.Message{Role: "user", Content: "当前页面上下文：\n" + mustJSON(map[string]any{
		"route": req.Route, "filter": req.Query,
		"window": map[string]int64{"from_ms": f.FromMs, "to_ms": f.ToMs},
	}) + "\n\n数据包：\n" + mustJSON(pack)})
	for i, h := range req.History {
		if i >= 8 {
			break
		}
		if h.Role == "user" || h.Role == "assistant" {
			msgs = append(msgs, ai.Message{Role: h.Role, Content: h.Content})
		}
	}
	msgs = append(msgs, ai.Message{Role: "user", Content: req.Question})

	tools := s.aiTools(pack)
	var steps []aiStep
	promptTok, outputTok := 0, 0
	// Some gateways return the model's answer in reasoning_content with an empty
	// content field (thinking models that burned the budget). Start a bit above
	// the configured cap and double it on retry.
	tokenBudget := 0
	inv := &store.AIInvestigation{
		ID: fmt.Sprintf("chat_%d", time.Now().UnixMilli()), Tenant: "default",
		Kind: "chat", Target: req.Route, Model: s.ai.Model(),
		Status: "ok", CreatedMs: time.Now().UnixMilli(), CreatedBy: userOf(r).User,
	}

	for i := 0; i < 6; i++ {
		if ctx.Err() != nil {
			emit("error", map[string]any{"message": "回答超时", "steps": steps})
			return
		}
		callCtx, cancel := context.WithTimeout(ctx, 90*time.Second)
		res, err := s.ai.CompleteWithToolsMax(callCtx, msgs, tools, tokenBudget)
		cancel()
		if err != nil {
			emit("error", map[string]any{"message": err.Error(), "steps": steps})
			return
		}
		promptTok += res.PromptTok
		outputTok += res.OutputTok
		s.recordCopilotSpend(ctx, res.Model, res.PromptTok, res.OutputTok)

		if len(res.ToolCalls) == 0 {
			content := res.Content
			if strings.TrimSpace(content) == "" && strings.TrimSpace(res.Reasoning) != "" {
				content = res.Reasoning
			}
			ans, verr := parseChatAnswer(content, pack)
			if verr != nil {
				// Retry once with a bigger output budget: hitting max_tokens
				// mid-JSON is the most common cause of "unexpected end of JSON
				// input", and the same budget would fail the same way.
				if tokenBudget == 0 {
					tokenBudget = maxInt(s.ai.MaxOutputTokens()*2, 2048)
				}
				msgs = append(msgs, ai.Message{Role: "assistant", Content: res.Content},
					ai.Message{Role: "user", Content: "输出不合法：" + verr.Error() + "。请只说结论，并只输出一个 JSON 对象本体（不要 markdown、不要推理过程）。"})
				if res2, err2 := s.ai.CompleteWithToolsMax(ctx, msgs, nil, tokenBudget); err2 == nil {
					promptTok += res2.PromptTok
					outputTok += res2.OutputTok
					s.recordCopilotSpend(ctx, res2.Model, res2.PromptTok, res2.OutputTok)
					if a2, e2 := parseChatAnswer(res2.Content, pack); e2 == nil {
						ans, verr = a2, nil
					}
				}
			}
			if verr != nil {
				emit("error", map[string]any{"message": chatErrorHint(verr, res.FinishReason, s.cfg.AI.MaxOutputTokens), "steps": steps})
				return
			}
			inv.Status = "ok"
			inv.OutputJSON = mustJSON(map[string]any{"answer": ans, "steps": steps})
			inv.InputJSON = mustJSON(pack)
			inv.PromptTokens, inv.OutputTokens = promptTok, outputTok
			inv.LatencyMs = time.Since(started).Milliseconds()
			_ = s.st.SaveAIInvestigation(ctx, inv)
			emit("answer", map[string]any{
				"answer": ans, "steps": steps,
				// 模型模式下也要给"可以直接做"：由引用与当前路由推导，确定性、不会瞎编
				"actions": deriveChatActions(req, ans),
				"meta": map[string]any{"model": res.Model, "prompt_tokens": promptTok,
					"output_tokens": outputTok, "latency_ms": inv.LatencyMs},
			})
			emit("done", map[string]any{"ok": true})
			return
		}
		msgs = append(msgs, ai.Message{Role: "assistant", ToolCalls: res.ToolCalls})
		for _, tc := range res.ToolCalls {
			var args map[string]any
			_ = json.Unmarshal([]byte(tc.Function.Arguments), &args)
			if args == nil {
				args = map[string]any{}
			}
			step := aiStep{Index: len(steps) + 1, Tool: tc.Function.Name, Args: args}
			emit("step_start", step)
			t0 := time.Now()
			toolCtx, tcancel := context.WithTimeout(ctx, 15*time.Second)
			out, terr := s.runAITool(toolCtx, pack, tc.Function.Name, args)
			tcancel()
			step.DurationMs = time.Since(t0).Milliseconds()
			if terr != nil {
				step.Error = terr.Error()
				msgs = append(msgs, ai.Message{Role: "tool", ToolCallID: tc.ID, Name: tc.Function.Name,
					Content: mustJSON(map[string]any{"error": terr.Error()})})
			} else {
				step.Summary = out.Summary
				step.Refs = sortRefs(out.Refs)
				msgs = append(msgs, ai.Message{Role: "tool", ToolCallID: tc.ID, Name: tc.Function.Name,
					Content: mustJSON(out.Payload)})
			}
			steps = append(steps, step)
			emit("step_end", step)
		}
	}
	emit("error", map[string]any{"message": "工具调用达到上限，请把问题拆小一点再问", "steps": steps})
}

var (
	errEmptyAnswer     = fmt.Errorf("模型返回内容为空")
	errTruncatedAnswer = fmt.Errorf("模型输出被截断（JSON 没有写完）")
)

func parseChatAnswer(content string, pack *aiPack) (*aiChatAnswer, error) {
	if strings.TrimSpace(content) == "" {
		return nil, errEmptyAnswer
	}
	// A truncated JSON cannot be parsed, but the text we already have is often
	// the whole answer. Close the open string/braces and try again before
	// giving up: an operator would rather see a slightly clipped answer than
	// "unexpected end of JSON input".
	candidates := ai.ExtractJSONCandidates(content)
	if rep := ai.RepairTruncatedJSON(content); rep != content {
		candidates = append(candidates, rep)
	}
	raw := candidates
	var lastErr error
	for _, cand := range raw {
		var a aiChatAnswer
		if err := json.Unmarshal([]byte(cand), &a); err != nil {
			lastErr = err
			continue
		}
		if strings.TrimSpace(a.Answer) == "" {
			continue
		}
		// Keep only refs that actually exist: the UI turns them into chips.
		kept := make([]string, 0, len(a.Refs))
		for _, ref := range a.Refs {
			if pack.refs[ref] {
				kept = append(kept, ref)
			}
		}
		a.Refs = kept
		return &a, nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no JSON object found")
	}
	return nil, lastErr
}

// chatErrorHint turns a parse failure into something an operator can act on.
// "unexpected end of JSON input" on its own says nothing about the cause.
func chatErrorHint(err error, finishReason string, maxTok int) string {
	switch {
	case errors.Is(err, errEmptyAnswer):
		return fmt.Sprintf("模型没有返回内容（finish_reason=%q）。常见原因：输出被 max_tokens(%d) 用尽，或该模型只输出推理过程不输出正文。把 OBS_AI_MAX_TOKENS 调到 2048 以上，或换一个支持 JSON 输出的模型。", finishReason, maxTok)
	case errors.Is(err, errTruncatedAnswer) || strings.Contains(err.Error(), "unexpected end of JSON input"):
		return fmt.Sprintf("模型输出被截断，JSON 没写完（finish_reason=%q，max_tokens=%d）。把 OBS_AI_MAX_TOKENS 调大，或让它少说一点。", finishReason, maxTok)
	default:
		return "回答格式不正确: " + err.Error()
	}
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

// aiPackPage builds a context pack for a page (no specific entity): the same
// symptoms/impact/errors/deps an operator sees on screen.
func (s *Server) aiPackPage(ctx context.Context, f store.Filter, route, query string) *aiPack {
	pack := newAIPack()
	ov, _ := s.st.Overview(ctx, f)
	pack.Target = map[string]any{"kind": "page", "route": route, "filter": query}
	if ov != nil {
		pack.Symptom = map[string]any{
			"requests": ov.Traces, "errors": ov.Errors, "error_rate": round1(ov.ErrorRate),
			"p95_ms": ov.P95, "p50_ms": ov.P50, "cost_usd": round2(ov.CostUSD),
			"window_ms": f.ToMs - f.FromMs, "metric_definition": "trace 级：errors/traces",
		}
	}
	pack.Impact = s.aiImpactFromBreakdown(ctx, f)
	pack.Errors = s.aiErrors(ctx, f, pack, 5)
	pack.Deps, pack.Related = s.aiGraphAndRelated(ctx, pack, f.FromMs, f.ToMs, f.Service)
	pack.Samples = s.aiSamples(ctx, pack, nil)
	pack.Meta = s.aiMeta(f.FromMs, f.ToMs, "page")
	return pack
}

// deriveChatActions 把“答案里的引用 + 当前页面”映射成可执行入口。
// 只做确定性的导航/查询应用，以及一个安全写操作（加入标注队列），
// 不让模型自己编造 URL 或写操作。
func deriveChatActions(req aiChatRequest, ans *aiChatAnswer) []map[string]any {
	out := []map[string]any{}
	seen := map[string]bool{}
	add := func(label, to string) {
		if label == "" || to == "" || seen[label] {
			return
		}
		seen[label] = true
		out = append(out, map[string]any{"label": label, "to": to})
	}
	for _, ref := range ans.Refs {
		switch {
		case strings.HasPrefix(ref, "trace:"):
			id := strings.TrimPrefix(ref, "trace:")
			add("打开这条链路", "/trace/"+id)
			// LLM 上下文里顺带给出“加入标注队列”这个安全写操作
			if (req.Kind == "trace" || strings.Contains(req.Route, "llm") || strings.Contains(req.Route, "traces")) && !hasAction(out, "加入标注队列") {
				out = append(out, map[string]any{"label": "加入标注队列", "kind": "enqueue_annotation", "queue": "q_refund", "trace_id": id})
			}
		case strings.HasPrefix(ref, "problem:"):
			add("打开这个问题", "/problems/"+strings.TrimPrefix(ref, "problem:"))
		case strings.HasPrefix(ref, "alert:"):
			add("打开这条告警", "/alerts/"+strings.TrimPrefix(ref, "alert:"))
		}
	}
	// 当前对象就是一条链路时，即使模型没在 refs 里引用它，也要给
	// 「打开这条链路 / 加入标注队列」——否则同一问题两次回答的按钮会不一样。
	if len(req.ID) == 32 && isHex(req.ID) && (req.Kind == "trace" || strings.Contains(req.Route, "trace") || strings.Contains(req.Route, "llm")) {
		add("打开这条链路", "/trace/"+req.ID)
		if !hasAction(out, "加入标注队列") {
			out = append(out, map[string]any{"label": "加入标注队列", "kind": "enqueue_annotation", "queue": "q_refund", "trace_id": req.ID})
		}
	}
	if strings.Contains(req.Route, "llm") || req.Kind == "trace" {
		add("按模型看分布", "/llm/traces?group=model")
	}
	if strings.Contains(req.Route, "problem") || strings.Contains(req.Route, "overview") {
		add("看错误链路", "/traces?query="+url.QueryEscape("status:error"))
	}
	if strings.Contains(req.Route, "cost") {
		add("看成本拆分", "/cost")
	}
	return out
}

func isHex(s string) bool {
	for _, r := range s {
		if !((r >= '0' && r <= '9') || (r >= 'a' && r <= 'f') || (r >= 'A' && r <= 'F')) {
			return false
		}
	}
	return true
}

func hasAction(list []map[string]any, label string) bool {
	for _, a := range list {
		if a["label"] == label {
			return true
		}
	}
	return false
}
