package api

import (
	"context"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/agentobs/obs-platform/server/internal/ai"
	"github.com/agentobs/obs-platform/server/internal/store"
)

// aiStep is one tool invocation in an investigation (rendered as a timeline).
type aiStep struct {
	Index      int            `json:"index"`
	Tool       string         `json:"tool"`
	Args       map[string]any `json:"args"`
	Summary    string         `json:"summary"`
	Refs       []string       `json:"refs,omitempty"`
	DurationMs int64          `json:"duration_ms"`
	Error      string         `json:"error,omitempty"`
}

// sseWriter emits server-sent events; the UI renders steps as they happen
// (Datadog-style investigation timeline).
type sseWriter struct {
	w  http.ResponseWriter
	fl http.Flusher
}

func newSSE(w http.ResponseWriter) *sseWriter {
	h := w.Header()
	h.Set("Content-Type", "text/event-stream; charset=utf-8")
	h.Set("Cache-Control", "no-cache, no-transform")
	h.Set("Connection", "keep-alive")
	h.Set("X-Accel-Buffering", "no")
	fl, _ := w.(http.Flusher)
	if fl != nil {
		fl.Flush()
	}
	return &sseWriter{w: w, fl: fl}
}

func (s *sseWriter) send(event string, v any) {
	b, err := json.Marshal(v)
	if err != nil {
		return
	}
	fmt.Fprintf(s.w, "event: %s\ndata: %s\n\n", event, b)
	if s.fl != nil {
		s.fl.Flush()
	}
}

// handleAIInvestigate runs a bounded agent loop with read-only tools and
// streams progress. GET so the browser can use EventSource.
func (s *Server) handleAIInvestigate(w http.ResponseWriter, r *http.Request) {
	if s.ai == nil || !s.cfg.AI.Enabled {
		writeErr(w, 503, "AI analysis is not configured")
		return
	}
	kind := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("kind")))
	id := strings.TrimSpace(r.URL.Query().Get("id"))
	deep := r.URL.Query().Get("deep") == "1"

	ctx, cancel := context.WithTimeout(r.Context(), 170*time.Second)
	defer cancel()

	pack, err := s.aiPackFor(ctx, kind, id)
	if err != nil {
		writeErr(w, 404, err.Error())
		return
	}
	sse := newSSE(w)
	started := time.Now()
	sse.send("start", map[string]any{"kind": kind, "id": id, "deep": deep, "model": s.cfg.AI.Model})

	client := s.ai
	if deep && s.aiDeep != nil {
		client = s.aiDeep
	}
	maxSteps := 6
	msgs := []ai.Message{
		{Role: "system", Content: aiAgentSystemPrompt},
		{Role: "user", Content: "上下文包：\n" + mustJSON(pack) + "\n\n请开始分析：先给候选假设，必要时调用工具验证，最后输出 JSON。"},
	}
	tools := s.aiTools(pack)
	var steps []aiStep
	var promptTok, outputTok int

	inv := &store.AIInvestigation{
		ID: fmt.Sprintf("ai_%d", time.Now().UnixMilli()), Tenant: "default",
		Kind: kind, Target: id, Model: client.Model(), Status: "ok",
		CreatedMs: time.Now().UnixMilli(), CreatedBy: userOf(r).User,
	}

	for i := 0; i < maxSteps; i++ {
		if ctx.Err() != nil {
			inv.Status = "error"
			inv.Error = "分析超时"
			sse.send("error", map[string]any{"message": "分析超时（170s）", "steps": steps})
			_ = s.st.SaveAIInvestigation(ctx, inv)
			return
		}
		callCtx, callCancel := context.WithTimeout(ctx, 60*time.Second)
		res, err := client.CompleteWithTools(callCtx, msgs, tools)
		callCancel()
		if err != nil {
			inv.Status = "error"
			inv.Error = err.Error()
			sse.send("error", map[string]any{"message": err.Error(), "steps": steps})
			_ = s.st.SaveAIInvestigation(ctx, inv)
			return
		}
		promptTok += res.PromptTok
		outputTok += res.OutputTok

		if len(res.ToolCalls) == 0 {
			verdict, verr := ai.ParseVerdict(res.Content)
			if verr == nil {
				verr = verdict.Validate(pack.refs)
			}
			if verr != nil {
				// One repair turn: no tools, ask for a valid JSON body only.
				msgs = append(msgs, ai.Message{Role: "assistant", Content: res.Content},
					ai.Message{Role: "user", Content: "输出不可用：" + verr.Error() +
						"。请只输出合法 JSON 本体，evidence_refs 必须来自上下文包或工具结果。"})
				res2, err2 := client.CompleteWithTools(ctx, msgs, nil)
				if err2 == nil {
					promptTok += res2.PromptTok
					outputTok += res2.OutputTok
					if v2, e2 := ai.ParseVerdict(res2.Content); e2 == nil && v2.Validate(pack.refs) == nil {
						verdict, verr = v2, nil
					}
				}
			}
			if verr != nil {
				inv.Status = "invalid"
				inv.Error = verr.Error()
				inv.OutputJSON = mustJSON(map[string]any{"steps": steps, "raw": res.Content})
				sse.send("error", map[string]any{"message": "模型输出未通过校验: " + verr.Error(), "steps": steps})
				_ = s.st.SaveAIInvestigation(ctx, inv)
				return
			}
			out := map[string]any{"verdict": verdict, "steps": steps}
			inv.Status = "ok"
			inv.Verdict = verdict.Verdict
			inv.Confidence = verdict.Confidence
			inv.OutputJSON = mustJSON(out)
			inv.InputJSON = mustJSON(pack)
			inv.PromptTokens, inv.OutputTokens = promptTok, outputTok
			inv.LatencyMs = time.Since(started).Milliseconds()
			_ = s.st.SaveAIInvestigation(ctx, inv)
			sse.send("verdict", map[string]any{
				"investigation_id": inv.ID, "verdict": verdict, "steps": steps,
				"meta": map[string]any{
					"model": res.Model, "prompt_tokens": promptTok, "output_tokens": outputTok,
					"latency_ms": inv.LatencyMs, "data_policy": s.cfg.AI.DataPolicy,
				},
			})
			sse.send("done", map[string]any{"ok": true})
			return
		}

		// Assistant turn with tool calls must be echoed back before results.
		msgs = append(msgs, ai.Message{Role: "assistant", ToolCalls: res.ToolCalls})
		for _, tc := range res.ToolCalls {
			var args map[string]any
			_ = json.Unmarshal([]byte(tc.Function.Arguments), &args)
			if args == nil {
				args = map[string]any{}
			}
			step := aiStep{Index: len(steps) + 1, Tool: tc.Function.Name, Args: args}
			sse.send("step_start", step)
			t0 := time.Now()
			toolCtx, toolCancel := context.WithTimeout(ctx, 15*time.Second)
			out, terr := s.runAITool(toolCtx, pack, tc.Function.Name, args)
			toolCancel()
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
			sse.send("step_end", step)
			log.Printf("ai: step %d %s %s (%dms)", step.Index, step.Tool, step.Error, step.DurationMs)
		}
		// keep the conversation compact: only the last two tool payloads stay
		// verbatim, older ones are summarized by the model's own notes.
	}

	// Budget exhausted: force a conclusion without tools.
	msgs = append(msgs, ai.Message{Role: "user", Content: "已达 6 次工具调用上限，请基于已有证据立即输出最终 JSON（无工具）。"})
	res, err := client.CompleteWithTools(ctx, msgs, nil)
	if err != nil {
		inv.Status = "error"
		inv.Error = err.Error()
		sse.send("error", map[string]any{"message": err.Error(), "steps": steps})
		_ = s.st.SaveAIInvestigation(ctx, inv)
		return
	}
	promptTok += res.PromptTok
	outputTok += res.OutputTok
	verdict, verr := ai.ParseVerdict(res.Content)
	if verr == nil {
		verr = verdict.Validate(pack.refs)
	}
	if verr != nil {
		inv.Status = "invalid"
		inv.Error = verr.Error()
		inv.OutputJSON = mustJSON(map[string]any{"steps": steps, "raw": res.Content})
		sse.send("error", map[string]any{"message": "模型输出未通过校验: " + verr.Error(), "steps": steps})
		_ = s.st.SaveAIInvestigation(ctx, inv)
		return
	}
	inv.Status = "ok"
	inv.Verdict = verdict.Verdict
	inv.Confidence = verdict.Confidence
	inv.OutputJSON = mustJSON(map[string]any{"verdict": verdict, "steps": steps})
	inv.InputJSON = mustJSON(pack)
	inv.PromptTokens, inv.OutputTokens = promptTok, outputTok
	inv.LatencyMs = time.Since(started).Milliseconds()
	_ = s.st.SaveAIInvestigation(ctx, inv)
	sse.send("verdict", map[string]any{
		"investigation_id": inv.ID, "verdict": verdict, "steps": steps,
		"meta": map[string]any{"model": res.Model, "prompt_tokens": promptTok,
			"output_tokens": outputTok, "latency_ms": inv.LatencyMs, "data_policy": s.cfg.AI.DataPolicy},
	})
	sse.send("done", map[string]any{"ok": true})
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}
