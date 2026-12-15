package api

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/ai"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// ---------------------------------------------------------------------------
// AI troubleshooting assistant (P0: explain a problem / alert / trace)
// ---------------------------------------------------------------------------

const aiSystemPrompt = `你是 Obs 的排障分析师，面向 LLM/Agent 可观测平台的值班工程师。

你会收到一份 JSON「上下文包」，里面是后端已经算好的事实：症状指标、影响实体（份额 = 该实体出现在多少条失败链路中）、错误族、异常聚类（含失败 span 属性/堆栈）、慢 span 热点、服务依赖、相关告警/问题，以及若干采样链路。

你的任务：给出**可执行的结案报告**，而不是泛泛而谈。

硬性规则（违反则输出无效）：
1. 数字只能来自上下文包，禁止自己估算或编造；引用数字时保持原样。
2. 每条结论都要在 evidence_refs 里列出上下文包提供的 ref（形如 trace:xxx、span:trace:span、problem:id、alert:id、service:name、tool:name、model:name、error:类型、query:xxx）。
3. 证据不足时 verdict 必须是 "inconclusive"，并在 unknowns 里写清缺什么数据（例如"没有部署变更记录"）。
4. 先给最可能的根因（root_cause），再给 2-4 条假设，明确每条是 supported / refuted / unknown。
5. 建议动作必须具体可执行（查哪条链路、跑什么查询、改什么配置、回滚哪个版本），不要写"进一步排查"。
6. 全部用简体中文。严格控制篇幅（总输出 ≤ 1200 token）：
   headline ≤ 60 字；hypotheses 最多 3 条（每条 ≤ 60 字）；next_actions 最多 3 条（每条 ≤ 40 字）；
   citations 最多 6 条；unknowns 最多 3 条；不要复述上下文包。
7. 先输出 JSON 本体，不要在 JSON 前后写任何解释文字或代码块标记。

只输出一个 JSON 对象（不要 markdown 代码块），结构：
{
  "verdict": "root_cause|contributing|inconclusive",
  "confidence": 0.0-1.0,
  "headline": "一句话结论",
  "root_cause": {"entity_type":"service|tool|model|error|config","entity":"...","mechanism":"...","evidence_refs":["..."]},
  "impact": "影响面",
  "hypotheses": [{"statement":"...","status":"supported|refuted|unknown","evidence_refs":["..."],"next_check":"..."}],
  "next_actions": [{"kind":"inspect|query|fix|rollback|mute","label":"...","target":"...","expected_effect":"..."}],
  "unknowns": ["..."],
  "citations": [{"ref":"...","label":"..."}]
}`

// aiPack is the deterministic context sent to the model.
type aiPack struct {
	Target  map[string]any `json:"target"`
	Symptom map[string]any `json:"symptom"`
	Impact  []any          `json:"impact"`
	Errors  []any          `json:"errors"`
	Slow    []any          `json:"slow_spans"`
	Deps    map[string]any `json:"dependency"`
	Related map[string]any `json:"related"`
	Samples []any          `json:"samples"`
	Meta    map[string]any `json:"meta"`

	refs map[string]bool
}

func newAIPack() *aiPack {
	return &aiPack{refs: map[string]bool{}}
}

func (p *aiPack) ref(r string) string {
	if r != "" {
		p.refs[r] = true
	}
	return r
}

func (p *aiPack) refsList() []string {
	out := make([]string, 0, len(p.refs))
	for r := range p.refs {
		out = append(out, r)
	}
	return out
}

// handleAIMeta tells the UI whether to render the AI entry points.
func (s *Server) handleAIMeta(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"enabled":     s.ai != nil && s.cfg.AI.Enabled,
		"model":       s.cfg.AI.Model,
		"base_url":    s.cfg.AI.BaseURL,
		"data_policy": s.cfg.AI.DataPolicy,
		"provider":    s.cfg.AI.Provider,
	})
}

// handleAIExplain builds a context pack, asks the model, validates the verdict
// (citations must exist) and persists the investigation.
func (s *Server) handleAIExplain(w http.ResponseWriter, r *http.Request) {
	if s.ai == nil || !s.cfg.AI.Enabled {
		writeErr(w, 503, "AI analysis is not configured (set ai.enabled and OBS_AI_KEY)")
		return
	}
	var body struct {
		Kind string `json:"kind"`
		ID   string `json:"id"`
		Deep bool   `json:"deep"` // use the slower reasoning model
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil {
		writeErr(w, 400, "invalid body")
		return
	}
	body.Kind = strings.ToLower(strings.TrimSpace(body.Kind))
	ctx := r.Context()
	var pack *aiPack
	var err error
	switch body.Kind {
	case "problem":
		pack, err = s.aiPackProblem(ctx, body.ID)
	case "alert":
		pack, err = s.aiPackAlert(ctx, body.ID)
	case "trace":
		pack, err = s.aiPackTrace(ctx, body.ID)
	default:
		writeErr(w, 400, "kind must be problem|alert|trace")
		return
	}
	if err != nil {
		writeErr(w, 404, err.Error())
		return
	}

	packJSON, _ := json.Marshal(pack)
	sum := sha256.Sum256(packJSON)
	inv := &store.AIInvestigation{
		ID:        fmt.Sprintf("ai_%d", time.Now().UnixMilli()),
		Tenant:    "default",
		Kind:      body.Kind,
		Target:    body.ID,
		Model:     s.cfg.AI.Model,
		Status:    "ok",
		PackHash:  hex.EncodeToString(sum[:8]),
		InputJSON: string(packJSON),
		CreatedMs: time.Now().UnixMilli(),
		CreatedBy: userOf(r).User,
	}

	userMsg := "上下文包：\n" + string(packJSON) + "\n\n请按系统提示输出 JSON。"
	client := s.ai
	if body.Deep && s.aiDeep != nil {
		client = s.aiDeep
	}
	res, err := client.Complete(ctx, aiSystemPrompt, userMsg, true)
	if err != nil {
		inv.Status = "error"
		inv.Error = err.Error()
		_ = s.st.SaveAIInvestigation(ctx, inv)
		writeErr(w, 502, err.Error())
		return
	}
	inv.PromptTokens, inv.OutputTokens = res.PromptTok, res.OutputTok
	inv.LatencyMs = res.LatencyMs
	if res.FinishReason == "length" {
		log.Printf("ai: output hit the token limit (%d tokens)", res.OutputTok)
	}

	verdict, verr := ai.ParseVerdict(res.Content)
	if verr == nil {
		verr = verdict.Validate(pack.refs)
	}
	if verr != nil {
		// One self-repair attempt: tell the model exactly what was wrong.
		reason := verr.Error()
		if strings.TrimSpace(res.Content) == "" {
			reason = "上一次返回为空（思考占满了输出预算）"
		}
		retryMsg := userMsg + "\n\n上一次输出不可用：" + reason +
			"\n请更简洁：headline ≤ 40 字，hypotheses ≤ 2 条，next_actions ≤ 2 条，直接输出 JSON 本体。"
		if res2, err2 := client.Complete(ctx, aiSystemPrompt, retryMsg, true); err2 == nil {
			inv.PromptTokens += res2.PromptTok
			inv.OutputTokens += res2.OutputTok
			inv.LatencyMs += res2.LatencyMs
			if v2, e2 := ai.ParseVerdict(res2.Content); e2 == nil && v2.Validate(pack.refs) == nil {
				verdict, verr = v2, nil
			}
		}
	}
	if verr != nil {
		inv.Status = "invalid"
		inv.Error = verr.Error()
		inv.OutputJSON = res.Content
		_ = s.st.SaveAIInvestigation(ctx, inv)
		writeErr(w, 422, "模型输出未通过校验: "+verr.Error())
		return
	}
	out, _ := json.Marshal(verdict)
	inv.OutputJSON = string(out)
	inv.Verdict = verdict.Verdict
	inv.Confidence = verdict.Confidence
	if err := s.st.SaveAIInvestigation(ctx, inv); err != nil {
		log.Printf("ai: save investigation: %v", err)
	}
	writeJSON(w, 200, map[string]any{
		"investigation_id": inv.ID,
		"verdict":          verdict,
		"meta": map[string]any{
			"model": res.Model, "prompt_tokens": inv.PromptTokens, "output_tokens": inv.OutputTokens,
			"latency_ms": inv.LatencyMs, "data_policy": s.cfg.AI.DataPolicy, "pack_hash": inv.PackHash,
		},
		"refs": pack.refsList(),
	})
}

func (s *Server) handleAIInvestigations(w http.ResponseWriter, r *http.Request) {
	list, err := s.st.ListAIInvestigations(r.Context(), 50)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if list == nil {
		list = []store.AIInvestigation{}
	}
	writeJSON(w, 200, map[string]any{"investigations": list})
}

func (s *Server) handleAIInvestigation(w http.ResponseWriter, r *http.Request) {
	inv, err := s.st.GetAIInvestigation(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, 404, "investigation not found")
		return
	}
	writeJSON(w, 200, map[string]any{"investigation": inv})
}

// ---------------------------------------------------------------------------
// Context packs
// ---------------------------------------------------------------------------

// aiPackFor builds the context pack for any supported target kind.
func (s *Server) aiPackFor(ctx context.Context, kind, id string) (*aiPack, error) {
	switch kind {
	case "problem":
		return s.aiPackProblem(ctx, id)
	case "alert":
		return s.aiPackAlert(ctx, id)
	case "trace":
		return s.aiPackTrace(ctx, id)
	}
	return nil, fmt.Errorf("unsupported kind %q", kind)
}

func (s *Server) aiPackProblem(ctx context.Context, id string) (*aiPack, error) {
	list, err := s.st.Problems(ctx, store.Filter{Status: ""})
	if err != nil {
		return nil, err
	}
	var p *store.Problem
	for i := range list {
		if list[i].ID == id {
			p = &list[i]
			break
		}
	}
	if p == nil {
		return nil, fmt.Errorf("problem %s not found", id)
	}
	pc := s.problemContext(ctx, p)
	pack := newAIPack()
	pack.Target = map[string]any{
		"kind": "problem", "id": pack.ref("problem:" + p.ID), "title": p.Title,
		"severity": p.Severity, "status": p.Status, "category": p.Category,
		"first_ms": p.FirstMs, "last_ms": p.LastMs, "frequent": p.Frequent,
		"root_cause_hint": p.RootCause, "suggestion": p.Suggestion,
	}
	if rc := pc.RootCause; rc.Symptom != "" {
		pack.Symptom = map[string]any{
			"metric": rc.Symptom, "summary": rc.Summary,
			"requests": rc.Requests, "errors": rc.Errors, "window_ms": rc.ToMs - rc.FromMs,
			"category": rc.Category, "severity": rc.Severity,
		}
		if rc.Baseline != nil {
			pack.Symptom["baseline_metric"] = rc.Baseline.Metric
			if len(rc.Baseline.Current) > 0 {
				pack.Symptom["baseline_points"] = len(rc.Baseline.Current)
			}
		}
	}
	pack.Impact = s.aiImpact(pc.RootCause.Impact)
	for i, e := range pc.Exceptions {
		if i >= 6 {
			break
		}
		pack.Errors = append(pack.Errors, map[string]any{
			"ref":     pack.ref("error:" + e.Type),
			"type":    e.Type,
			"message": s.aiText(e.Message, 600),
			"count":   e.Count, "service": e.Service, "tool": e.Tool, "model": e.Model,
			"first_ms": e.FirstMs, "last_ms": e.LastMs,
			"sample_trace": pack.ref("trace:" + e.TraceID),
			"sample_span":  pack.ref("span:" + e.TraceID + ":" + e.SpanID),
			"stack":        s.aiText(e.StackTrace, 1200),
			"attributes":   e.Attributes,
		})
	}
	for i, h := range pc.RootCause.Hypotheses {
		if i >= 4 {
			break
		}
		pack.Slow = append(pack.Slow, map[string]any{
			"title": h.Title, "detail": h.Detail, "confidence": h.Confidence,
			"kind": h.Kind, "trace": pack.ref("trace:" + h.TraceID), "query": pack.ref("query:" + h.Query),
		})
	}
	pack.Deps, pack.Related = s.aiGraphAndRelated(ctx, pack, pc.RootCause.FromMs, pc.RootCause.ToMs, p.Service)
	pack.Samples = s.aiSamples(ctx, pack, pc.Traces)
	pack.Meta = s.aiMeta(pc.RootCause.FromMs, pc.RootCause.ToMs, "problem")
	return pack, nil
}

func (s *Server) aiPackAlert(ctx context.Context, id string) (*aiPack, error) {
	alerts, err := s.st.Alerts(ctx, "all", 500)
	if err != nil {
		return nil, err
	}
	var a *store.Alert
	for i := range alerts {
		if alerts[i].ID == id {
			a = &alerts[i]
			break
		}
	}
	if a == nil {
		return nil, fmt.Errorf("alert %s not found", id)
	}
	rules, _ := s.st.AlertRules(ctx, "")
	var rule *store.AlertRule
	for i := range rules {
		if rules[i].ID == a.RuleID {
			rule = &rules[i]
		}
	}
	from := a.StartedMs - 10*60_000
	if from <= 0 {
		from = time.Now().Add(-time.Hour).UnixMilli()
	}
	to := time.Now().UnixMilli()
	f := store.Filter{FromMs: from, ToMs: to, Limit: 50}
	if rule != nil {
		f.Service, f.Model, f.Tool = rule.Scope["service"], rule.Scope["model"], rule.Scope["tool"]
	}
	series, _ := s.st.Series(ctx, f, 60_000)
	ov, _ := s.st.Overview(ctx, f)

	pack := newAIPack()
	pack.Target = map[string]any{
		"kind": "alert", "id": pack.ref("alert:" + a.ID), "title": a.Title,
		"severity": a.Severity, "status": a.Status, "message": a.Message,
		"value": a.Value, "threshold": a.Threshold, "started_ms": a.StartedMs,
	}
	if rule != nil {
		pack.Target["rule"] = map[string]any{
			"name": rule.Name, "metric": rule.Metric, "comparator": rule.Comparator,
			"threshold": rule.Threshold, "window_s": rule.WindowS, "for_s": rule.ForS,
			"scope": rule.Scope,
		}
	}
	pack.Symptom = map[string]any{
		"metric": ruleMetric(rule), "current": a.Value, "threshold": a.Threshold,
		"requests": ov.Traces, "errors": ov.Errors, "error_rate": round1(ov.ErrorRate),
		"p95_ms": ov.P95, "window_ms": to - from,
	}
	// Compact metric series so the model can see the shape (not just one value).
	var pts [][]float64
	for i, s := range series {
		if i%5 != 0 && i != len(series)-1 {
			continue
		}
		pts = append(pts, []float64{float64(s.TsMs), pickMetric(ruleMetric(rule), s)})
	}
	pack.Symptom["series"] = pts
	pack.Impact = s.aiImpactFromBreakdown(ctx, f)
	pack.Errors = s.aiErrors(ctx, f, pack, 5)
	pack.Deps, pack.Related = s.aiGraphAndRelated(ctx, pack, from, to, f.Service)
	pack.Samples = s.aiSamples(ctx, pack, nil)
	pack.Meta = s.aiMeta(from, to, "alert")
	return pack, nil
}

func ruleMetric(r *store.AlertRule) string {
	if r == nil {
		return "error_rate"
	}
	return r.Metric
}

func pickMetric(metric string, p model.TimePoint) float64 {
	switch metric {
	case "p95_latency":
		return p.P95
	case "cost":
		return p.CostUSD
	case "tool_error_rate", "error_rate":
		if p.Count > 0 {
			return float64(p.Errors) / float64(p.Count) * 100
		}
		return 0
	}
	return float64(p.Errors)
}

func (s *Server) aiPackTrace(ctx context.Context, traceID string) (*aiPack, error) {
	d, err := s.st.GetTrace(ctx, "", traceID)
	if err != nil {
		return nil, fmt.Errorf("trace %s not found", traceID)
	}
	pack := newAIPack()
	sum := d.Summary
	pack.Target = map[string]any{
		"kind": "trace", "id": pack.ref("trace:" + traceID), "service": sum.Service,
		"agent": sum.Agent, "start_ms": sum.StartMs, "duration_ms": sum.DurationMs,
		"spans": sum.SpanCount, "errors": sum.ErrorCount, "cost_usd": sum.CostUSD,
	}
	pack.Symptom = map[string]any{
		"metric": "trace", "duration_ms": sum.DurationMs,
		"critical_path_ms": d.CriticalPathMs, "bottleneck": d.Bottleneck,
	}
	var spans []any
	for i, sp := range d.Spans {
		if i >= 12 {
			break
		}
		spans = append(spans, map[string]any{
			"ref":  pack.ref("span:" + traceID + ":" + sp.SpanID),
			"name": sp.Name, "kind": sp.Kind, "service": sp.Service, "status": sp.Status,
			"start_ms": sp.StartMs, "duration_ms": sp.DurationMs,
			"self_ms": d.SelfTimeMs[sp.SpanID],
			"tool":    sp.ToolName, "model": sp.Model,
			"error_type": sp.ErrorType, "error_msg": s.aiText(sp.ErrorMsg, 600),
			"input":  s.aiText(sp.InputPreview, 1500),
			"output": s.aiText(sp.OutputPreview, 1500),
			"attrs":  sp.Attrs,
		})
	}
	pack.Samples = []any{map[string]any{"trace": pack.ref("trace:" + traceID), "spans": spans}}
	pack.Deps, pack.Related = s.aiGraphAndRelated(ctx, pack, sum.StartMs-1800_000, sum.StartMs+1800_000, sum.Service)
	pack.Meta = s.aiMeta(sum.StartMs-1800_000, sum.StartMs+1800_000, "trace")
	return pack, nil
}

// ---------------------------------------------------------------------------
// Pack helpers
// ---------------------------------------------------------------------------

func (s *Server) aiMeta(from, to int64, kind string) map[string]any {
	return map[string]any{
		"data_policy": s.cfg.AI.DataPolicy, "generated_ms": time.Now().UnixMilli(),
		"window": map[string]int64{"from_ms": from, "to_ms": to}, "target_kind": kind,
	}
}

func (s *Server) aiText(v string, max int) string {
	if v == "" {
		return ""
	}
	if s.cfg.AI.DataPolicy == "L0" {
		return "" // aggregate-only mode: no raw text leaves the box
	}
	if len(v) > max {
		return v[:max] + "…"
	}
	return v
}

func (s *Server) aiImpact(rows []ImpactedEntityView) []any {
	out := make([]any, 0, len(rows))
	for i, e := range rows {
		if i >= 8 {
			break
		}
		ref := "service:" + e.Name
		if e.Type != "service" {
			ref = e.Type + ":" + e.Name
		}
		out = append(out, map[string]any{
			"ref": ref, "type": e.Type, "name": e.Name, "issue": e.Issue,
			"error_rate": e.ErrorRate, "p95_ms": e.P95Ms, "requests": e.Requests,
			"errors": e.Errors, "share_pct": e.Share, "is_root": e.IsRoot,
		})
	}
	return out
}

func (s *Server) aiImpactFromBreakdown(ctx context.Context, f store.Filter) []any {
	var out []any
	for _, kind := range []string{"service", "tool", "model"} {
		rows, _ := s.st.Breakdown(ctx, f, kind)
		for i, r := range rows {
			if i >= 4 {
				break
			}
			rate := 0.0
			if r.Count > 0 {
				rate = float64(r.Errors) / float64(r.Count) * 100
			}
			out = append(out, map[string]any{
				"ref": kind + ":" + r.Key, "type": kind, "name": r.Key,
				"requests": r.Count, "errors": r.Errors, "error_rate": round1(rate), "p95_ms": r.P95,
			})
		}
	}
	return out
}

func (s *Server) aiErrors(ctx context.Context, f store.Filter, pack *aiPack, limit int) []any {
	clusters := s.exceptionClusters(ctx, f, limit)
	out := make([]any, 0, len(clusters))
	for _, e := range clusters {
		out = append(out, map[string]any{
			"ref": pack.ref("error:" + e.Type), "type": e.Type,
			"message": s.aiText(e.Message, 600), "count": e.Count,
			"service": e.Service, "tool": e.Tool, "model": e.Model,
			"sample_trace": pack.ref("trace:" + e.TraceID),
			"sample_span":  pack.ref("span:" + e.TraceID + ":" + e.SpanID),
			"stack":        s.aiText(e.StackTrace, 1200), "attributes": e.Attributes,
		})
	}
	return out
}

// aiGraphAndRelated adds a one-hop dependency slice plus related problems and
// alerts (the "what else is going on" context an operator would check).
func (s *Server) aiGraphAndRelated(ctx context.Context, pack *aiPack, from, to int64, service string) (map[string]any, map[string]any) {
	gf := store.Filter{FromMs: from, ToMs: to, Service: service}
	graph := map[string]any{}
	if sm, ok := s.buildServiceMap(ctx, gf).(ServiceMap); ok {
		var nodes []any
		for i, n := range sm.Nodes {
			if i >= 10 {
				break
			}
			nodes = append(nodes, map[string]any{
				"ref": n.Kind + ":" + n.Name, "kind": n.Kind, "name": n.Name,
				"requests": n.Requests, "errors": n.Errors, "error_rate": n.ErrorRate,
				"p95_ms": n.P95Ms, "tier": n.Tier,
			})
		}
		var edges []any
		for i, e := range sm.Edges {
			if i >= 12 {
				break
			}
			edges = append(edges, map[string]any{
				"from": e.From, "to": e.To, "kind": e.Kind,
				"count": e.Count, "error_rate": e.Rate,
			})
		}
		graph = map[string]any{"nodes": nodes, "edges": edges, "note": sm.Note}
	}
	related := map[string]any{}
	if probs, err := s.st.Problems(ctx, store.Filter{}); err == nil {
		var list []any
		for _, p := range probs {
			if p.Status == "closed" || len(list) >= 5 {
				continue
			}
			list = append(list, map[string]any{
				"ref": "problem:" + p.ID, "title": p.Title, "severity": p.Severity,
				"status": p.Status, "root_entity": p.RootEntity, "last_ms": p.LastMs,
			})
		}
		related["problems"] = list
	}
	if alerts, err := s.st.Alerts(ctx, "open", 20); err == nil {
		var list []any
		for _, a := range alerts {
			if len(list) >= 5 {
				break
			}
			list = append(list, map[string]any{
				"ref": "alert:" + a.ID, "title": a.Title, "severity": a.Severity,
				"value": a.Value, "threshold": a.Threshold, "started_ms": a.StartedMs,
			})
		}
		related["alerts"] = list
	}
	return graph, related
}

// aiSamples loads up to N sample traces with span text (L2 policy).
func (s *Server) aiSamples(ctx context.Context, pack *aiPack, traces []model.TraceSummary) []any {
	limit := s.cfg.AI.SampleTraces
	if limit <= 0 || limit > 5 {
		limit = 3
	}
	// Fall back to the slowest traces of the same window when the caller has none.
	if len(traces) == 0 {
		list, _, err := s.st.ListTraces(ctx, store.Filter{FromMs: time.Now().Add(-3 * time.Hour).UnixMilli(),
			ToMs: time.Now().UnixMilli(), Limit: limit, OrderBy: "duration_ms", Desc: true})
		if err == nil {
			traces = list
		}
	}
	out := []any{}
	for i, t := range traces {
		if i >= limit {
			break
		}
		d, err := s.st.GetTrace(ctx, "", t.TraceID)
		if err != nil {
			continue
		}
		var spans []any
		for j, sp := range d.Spans {
			if j >= 10 {
				break
			}
			spans = append(spans, map[string]any{
				"name": sp.Name, "kind": sp.Kind, "service": sp.Service, "status": sp.Status,
				"duration_ms": sp.DurationMs, "tool": sp.ToolName, "model": sp.Model,
				"error_type": sp.ErrorType, "error_msg": s.aiText(sp.ErrorMsg, 400),
				"input":  s.aiText(sp.InputPreview, 1200),
				"output": s.aiText(sp.OutputPreview, 800),
			})
		}
		out = append(out, map[string]any{
			"trace": "trace:" + t.TraceID, "service": t.Service, "duration_ms": t.DurationMs,
			"errors": t.ErrorCount, "cost_usd": t.CostUSD, "spans": spans,
		})
	}
	return out
}
