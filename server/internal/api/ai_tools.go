package api

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/ai"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// aiToolResult is what a tool returns to the model: a compact JSON payload plus
// the refs it introduces (so the model can cite them and validation passes).
type aiToolResult struct {
	Payload any
	Refs    []string
	Summary string // one line for the UI step list
}

// aiTools returns the read-only tool set. Tools query the store directly: no
// HTTP hop, and every call is bounded and audited by the agent loop.
func nowMs() int64 { return time.Now().UnixMilli() }

func (s *Server) aiTools(pack *aiPack) []ai.Tool {
	str := map[string]any{"type": "string"}
	num := map[string]any{"type": "number"}

	// schema builds the JSON-Schema for a tool's parameters.
	//
	// `required` must always serialise as an array: a nil []string marshals to
	// null, and strict OpenAI-compatible gateways reject the whole request with
	//
	//   Tool 0 function has invalid 'parameters' schema: None is not of type
	//   'array' Failed validating 'type' in metaschema
	//
	// (opencode.ai tolerates it, an internal one-api / vLLM gateway does not).
	schema := func(props map[string]any, required ...string) map[string]any {
		return map[string]any{
			"type":       "object",
			"properties": props,
			"required":   append([]string{}, required...), // never nil -> always []
		}
	}
	tool := func(name, desc string, params map[string]any) ai.Tool {
		t := ai.Tool{Type: "function"}
		t.Function.Name = name
		t.Function.Description = desc
		t.Function.Parameters = params
		return t
	}

	return []ai.Tool{
		tool("query_traces",
			"按条件列出链路（时间窗内），返回 trace_id/服务/耗时/错误数。用于找最慢或最近的失败链路。",
			schema(map[string]any{
				"service": str, "status": str, "tool": str, "model": str,
				"hours": num, "limit": num, "order": str,
			})),
		tool("get_trace",
			"取一条链路的 span 树（含耗时、自身耗时、状态、错误、工具/模型、输入输出摘要）。",
			schema(map[string]any{"trace_id": str}, "trace_id")),
		tool("top_errors",
			"按错误类型+消息聚合失败 span，返回次数、首次/最近、服务/工具/模型、样例 trace/span。",
			schema(map[string]any{"service": str, "tool": str, "hours": num, "limit": num})),
		tool("breakdown",
			"按维度聚合（service|tool|model|status），返回请求数/错误数/错误率/P95/成本。",
			schema(map[string]any{"field": str, "hours": num}, "field")),
		tool("service_map",
			"服务依赖图（一跳）：服务→服务/工具/模型的调用量与错误率。",
			schema(map[string]any{"hours": num})),
		tool("baseline_series",
			"指标时间序列 + 上一等长窗口基线（error_rate|p95|cost|tokens），用于判断劣化起点。",
			schema(map[string]any{"metric": str, "hours": num, "service": str}, "metric")),
	}
}

// runAITool executes one tool call with a hard timeout and returns a result
// whose payload is small enough to keep the conversation compact.
func (s *Server) runAITool(ctx context.Context, pack *aiPack, name string, args map[string]any) (aiToolResult, error) {
	hours := numArg(args, "hours", 3)
	if hours <= 0 || hours > 24 {
		hours = 3
	}
	to := nowMs()
	from := to - int64(hours*3600*1000)
	f := store.Filter{FromMs: from, ToMs: to, Limit: 20}
	if v := strArg(args, "service"); v != "" {
		f.Service = v
	}
	if v := strArg(args, "tool"); v != "" {
		f.Tool = v
	}
	if v := strArg(args, "model"); v != "" {
		f.Model = v
	}
	if v := strArg(args, "status"); v != "" {
		f.Status = v
	}

	switch name {
	case "query_traces":
		limit := int(numArg(args, "limit", 8))
		if limit <= 0 || limit > 20 {
			limit = 8
		}
		f.Limit = limit
		f.OrderBy = "start_ms"
		f.Desc = true
		if strings.Contains(strArg(args, "order"), "duration") {
			f.OrderBy = "duration_ms"
		}
		traces, total, err := s.st.ListTraces(ctx, f)
		if err != nil {
			return aiToolResult{}, err
		}
		rows := make([]any, 0, len(traces))
		var refs []string
		for _, t := range traces {
			ref := "trace:" + t.TraceID
			pack.refs[ref] = true
			refs = append(refs, ref)
			rows = append(rows, map[string]any{
				"trace": ref, "service": t.Service, "start_ms": t.StartMs, "duration_ms": t.DurationMs,
				"errors": t.ErrorCount, "spans": t.SpanCount, "cost_usd": round2(t.CostUSD), "status": t.Status,
			})
		}
		return aiToolResult{Payload: map[string]any{"total": total, "traces": rows}, Refs: refs,
			Summary: fmt.Sprintf("%d 条链路（共 %d）", len(rows), total)}, nil

	case "get_trace":
		id := refID(strArg(args, "trace_id"))
		if id == "" {
			return aiToolResult{}, fmt.Errorf("trace_id is required")
		}
		d, err := s.st.GetTrace(ctx, "", id)
		if err != nil {
			return aiToolResult{}, err
		}
		spans := make([]any, 0, len(d.Spans))
		for i, sp := range d.Spans {
			if i >= 14 {
				break
			}
			ref := "span:" + id + ":" + sp.SpanID
			pack.refs[ref] = true
			spans = append(spans, map[string]any{
				"ref": ref, "name": sp.Name, "kind": sp.Kind, "service": sp.Service,
				"duration_ms": sp.DurationMs, "self_ms": d.SelfTimeMs[sp.SpanID],
				"status": sp.Status, "error_type": sp.ErrorType,
				"error_msg": s.aiText(sp.ErrorMsg, 300), "tool": sp.ToolName, "model": sp.Model,
				"input": s.aiText(sp.InputPreview, 300), "output": s.aiText(sp.OutputPreview, 200),
			})
		}
		ref := "trace:" + id
		pack.refs[ref] = true
		return aiToolResult{
			Payload: map[string]any{
				"trace": ref, "service": d.Summary.Service, "duration_ms": d.Summary.DurationMs,
				"critical_path_ms": d.CriticalPathMs, "bottleneck": d.Bottleneck, "spans": spans,
			},
			Refs:    []string{ref},
			Summary: fmt.Sprintf("%s · %d spans · 关键路径 %dms", d.Summary.Service, len(d.Spans), d.CriticalPathMs),
		}, nil

	case "top_errors":
		limit := int(numArg(args, "limit", 5))
		if limit <= 0 || limit > 10 {
			limit = 5
		}
		clusters := s.exceptionClusters(ctx, f, limit)
		rows := make([]any, 0, len(clusters))
		var refs []string
		for _, c := range clusters {
			ref := "error:" + c.Type
			pack.refs[ref] = true
			refs = append(refs, ref)
			row := map[string]any{
				"ref": ref, "type": c.Type, "message": s.aiText(c.Message, 300), "count": c.Count,
				"service": c.Service, "tool": c.Tool, "model": c.Model,
				"first_ms": c.FirstMs, "last_ms": c.LastMs,
			}
			if c.TraceID != "" {
				tref := "trace:" + c.TraceID
				sref := "span:" + c.TraceID + ":" + c.SpanID
				pack.refs[tref], pack.refs[sref] = true, true
				row["sample_trace"], row["sample_span"] = tref, sref
				refs = append(refs, tref)
			}
			rows = append(rows, row)
		}
		summary := "无错误"
		if len(rows) > 0 {
			summary = fmt.Sprintf("%d 类错误，最大 %v 次", len(rows), rows[0].(map[string]any)["count"])
		}
		return aiToolResult{Payload: map[string]any{"clusters": rows}, Refs: refs, Summary: summary}, nil

	case "breakdown":
		field := strArg(args, "field")
		switch field {
		case "service", "tool", "model", "status":
		default:
			return aiToolResult{}, fmt.Errorf("field must be service|tool|model|status")
		}
		rows, err := s.st.Breakdown(ctx, f, field)
		if err != nil {
			return aiToolResult{}, err
		}
		out := make([]any, 0, len(rows))
		var refs []string
		for i, r := range rows {
			if i >= 8 {
				break
			}
			ref := field + ":" + r.Key
			if field == "status" {
				ref = ""
			}
			if ref != "" {
				pack.refs[ref] = true
				refs = append(refs, ref)
			}
			rate := 0.0
			if r.Count > 0 {
				rate = float64(r.Errors) / float64(r.Count) * 100
			}
			out = append(out, map[string]any{
				"ref": ref, "key": r.Key, "requests": r.Count, "errors": r.Errors,
				"error_rate": round1(rate), "p95_ms": r.P95, "cost_usd": round2(r.CostUSD),
			})
		}
		return aiToolResult{Payload: map[string]any{"field": field, "rows": out}, Refs: refs,
			Summary: fmt.Sprintf("%s 维度 %d 行", field, len(out))}, nil

	case "service_map":
		sm, _ := s.buildServiceMap(ctx, f).(ServiceMap)
		nodes := make([]any, 0, len(sm.Nodes))
		var refs []string
		for i, n := range sm.Nodes {
			if i >= 10 {
				break
			}
			ref := n.Kind + ":" + n.Name
			pack.refs[ref] = true
			refs = append(refs, ref)
			nodes = append(nodes, map[string]any{
				"ref": ref, "kind": n.Kind, "name": n.Name, "requests": n.Requests,
				"error_rate": n.ErrorRate, "p95_ms": n.P95Ms, "tier": n.Tier,
			})
		}
		return aiToolResult{Payload: map[string]any{"nodes": nodes, "edges": sm.Edges}, Refs: refs,
			Summary: fmt.Sprintf("%d 节点 / %d 边", len(nodes), len(sm.Edges))}, nil

	case "baseline_series":
		metric := strArg(args, "metric")
		step := int64(300_000)
		cur, err := s.st.Series(ctx, f, step)
		if err != nil {
			return aiToolResult{}, err
		}
		prevF := f
		prevF.ToMs = f.FromMs
		prevF.FromMs = f.FromMs - (f.ToMs - f.FromMs)
		prev, _ := s.st.Series(ctx, prevF, step)
		pick := func(p model.TimePoint) float64 {
			switch metric {
			case "p95":
				return p.P95
			case "cost":
				return p.CostUSD
			case "tokens":
				return float64(p.Tokens)
			default:
				if p.Count > 0 {
					return float64(p.Errors) / float64(p.Count) * 100
				}
				return 0
			}
		}
		compact := func(pts []model.TimePoint) []any {
			out := make([]any, 0, 24)
			for i, p := range pts {
				if len(pts) > 24 && i%2 == 1 {
					continue
				}
				out = append(out, []any{p.TsMs, round2(pick(p))})
			}
			return out
		}
		curPts, prevPts := compact(cur), compact(prev)
		// simple stats for the model
		stats := func(pts []model.TimePoint) map[string]float64 {
			if len(pts) == 0 {
				return map[string]float64{"max": 0, "avg": 0}
			}
			max, sum := 0.0, 0.0
			for _, p := range pts {
				v := pick(p)
				sum += v
				if v > max {
					max = v
				}
			}
			return map[string]float64{"max": round2(max), "avg": round2(sum / float64(len(pts)))}
		}
		return aiToolResult{
			Payload: map[string]any{
				"metric": metric, "current": curPts, "baseline": prevPts,
				"current_stats": stats(cur), "baseline_stats": stats(prev),
			},
			Summary: fmt.Sprintf("%s：当前 max %.2f / 基线 max %.2f", metric, stats(cur)["max"], stats(prev)["max"]),
		}, nil
	}
	return aiToolResult{}, fmt.Errorf("unknown tool %q", name)
}

// 模型会把 refs 原样当参数传回来（trace:xxx / span:trace:span）。
// 这里统一剥掉前缀，否则 get_trace 会拿 "trace:xxx" 去查，必然 not found。
func refID(v string) string {
	v = strings.TrimSpace(v)
	for _, p := range []string{"trace:", "problem:", "alert:", "session:", "error:", "span:"} {
		v = strings.TrimPrefix(v, p)
	}
	if i := strings.IndexByte(v, ':'); i > 0 {
		v = v[:i]
	}
	return v
}

func strArg(args map[string]any, k string) string {
	if v, ok := args[k].(string); ok {
		return v
	}
	return ""
}

func numArg(args map[string]any, k string, def float64) float64 {
	switch v := args[k].(type) {
	case float64:
		return v
	case int:
		return float64(v)
	case json.Number:
		f, _ := v.Float64()
		return f
	}
	return def
}

// aiToolPrompt describes the loop rules to the model.
const aiAgentSystemPrompt = aiSystemPrompt + `

你现在还可以调用只读工具来验证假设（函数调用）。规则：
1. 先用上下文包形成 1-3 个候选假设，再按需调用工具验证；工具返回的数字才是权威数字。
2. 最多调用 6 次；每次调用只查一个具体问题，参数尽量精确（service/tool/model/时间窗）。
3. 如果工具结果与上下文包冲突，以工具结果为准，并在 hypotheses 里更新状态。
4. 已经能给出结论时立刻停止调用工具，直接输出最终 JSON（结构同上）。
5. 只有引用工具结果时才允许使用工具返回的 ref。`

// sortRefs keeps UI output stable.
func sortRefs(refs []string) []string {
	sort.Strings(refs)
	return refs
}
