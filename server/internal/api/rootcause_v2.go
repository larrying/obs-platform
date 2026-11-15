package api

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/agentobs/obs-platform/server/internal/model"
	"github.com/agentobs/obs-platform/server/internal/store"
)

// EntityRef identifies one Smartscape-like node (service, tool, model, agent).
type EntityRef struct {
	Type string `json:"type"`
	Name string `json:"name"`
}

// PathNode is one node of the "visual resolution path": how the symptom
// propagated from the entry point to the root cause entity.
type PathNode struct {
	Type      string  `json:"type"`
	Name      string  `json:"name"`
	State     string  `json:"state"` // root|impacted|related
	ErrorRate float64 `json:"error_rate"`
	P95Ms     float64 `json:"p95_ms"`
	Requests  int64   `json:"requests"`
	Detail    string  `json:"detail"`
}

// ImpactedEntityView is one row of the Dynatrace-style Impact table.
type ImpactedEntityView struct {
	Type      string  `json:"type"`
	Name      string  `json:"name"`
	Issue     string  `json:"issue"`
	ErrorRate float64 `json:"error_rate"`
	P95Ms     float64 `json:"p95_ms"`
	Requests  int64   `json:"requests"`
	Errors    int64   `json:"errors"`
	IsRoot    bool    `json:"is_root"`
	Share     float64 `json:"share"` // share of failing traces containing it
}

// BaselineSeries is the evidence chart with its auto baseline: Dynatrace shows
// the abnormal metric against a learned band, not against a flat threshold.
type BaselineSeries struct {
	Metric   string       `json:"metric"`
	Current  []TimePointJ `json:"current"`
	Baseline []TimePointJ `json:"baseline"`
	BandLow  []TimePointJ `json:"band_low"`
	BandHigh []TimePointJ `json:"band_high"`
}

type TimePointJ struct {
	Ts int64   `json:"ts_ms"`
	V  float64 `json:"v"`
}

// causalGraph is a service/tool/model call graph sampled from traces.
type causalGraph struct {
	nodes       map[string]*graphNode // key = type|name
	edges       map[string]map[string]int64
	totalFailed int64
}

type graphNode struct {
	Type     string
	Name     string
	Requests int64
	Errors   int64
	P95Ms    float64
	DurSum   int64
	// FailedTraces counts failing traces that contain this node: the share of
	// the incident it can explain (Dynatrace "impact coverage").
	FailedTraces int64
	Traces       map[string]bool
}

func newCausalGraph() *causalGraph {
	return &causalGraph{nodes: map[string]*graphNode{}, edges: map[string]map[string]int64{}}
}

func nodeKey(typ, name string) string { return typ + "|" + name }

func (g *causalGraph) touch(typ, name string) *graphNode {
	k := nodeKey(typ, name)
	n, ok := g.nodes[k]
	if !ok {
		n = &graphNode{Type: typ, Name: name, Traces: map[string]bool{}}
		g.nodes[k] = n
	}
	return n
}

// buildCausalGraph samples traces in the window and derives the service →
// (tool|model) → service call graph with per-node error and latency stats.
func (s *Server) buildCausalGraph(ctx context.Context, f store.Filter, sample int) *causalGraph {
	g := newCausalGraph()
	traces, _, err := s.st.ListTraces(ctx, f)
	if err != nil {
		return g
	}
	if len(traces) > sample {
		traces = traces[:sample]
	}
	ids := make([]string, 0, len(traces))
	for _, t := range traces {
		ids = append(ids, t.TraceID)
	}
	spans, err := s.st.SpansByTraceIDs(ctx, ids)
	if err != nil {
		return g
	}
	byTrace := map[string][]*model.Span{}
	for _, sp := range spans {
		byTrace[sp.TraceID] = append(byTrace[sp.TraceID], sp)
	}
	totalFailed := int64(0)
	failedTrace := map[string]bool{}
	for _, list := range byTrace {
		for _, sp := range list {
			if sp.Status == model.StatusError {
				failedTrace[sp.TraceID] = true
				totalFailed++
				break
			}
		}
	}
	{
	}
	for _, list := range byTrace {
		byID := map[string]*model.Span{}
		touched := map[string]bool{}
		for _, sp := range list {
			byID[sp.SpanID] = sp
			typ, name := spanEntity(sp)
			n := g.touch(typ, name)
			n.Requests++
			n.DurSum += sp.DurationMs
			n.Traces[sp.TraceID] = true
			if float64(sp.DurationMs) > n.P95Ms {
				n.P95Ms = float64(sp.DurationMs) // max as a coarse tail proxy
			}
			if sp.Status == model.StatusError {
				n.Errors++
			}
			touched[nodeKey(typ, name)] = true
		}
		for _, sp := range list {
			parent := byID[sp.ParentID]
			if parent == nil {
				continue
			}
			pt, pn := spanEntity(parent)
			ct, cn := spanEntity(sp)
			if pt == ct && pn == cn {
				continue
			}
			from := nodeKey(pt, pn)
			if g.edges[from] == nil {
				g.edges[from] = map[string]int64{}
			}
			g.edges[from][nodeKey(ct, cn)]++
		}
		if len(list) > 0 && failedTrace[list[0].TraceID] {
			for k := range touched {
				if n := g.nodes[k]; n != nil {
					n.FailedTraces++
				}
			}
		}
	}
	g.totalFailed = totalFailed
	return g
}

// spanEntity maps a span to the entity it represents.
func spanEntity(sp *model.Span) (string, string) {
	switch {
	case sp.ToolName != "":
		return "tool", sp.ToolName
	case sp.Model != "":
		return "model", sp.Model
	case sp.Kind == model.KindLLM:
		return "model", "(default)"
	case sp.Service != "":
		return "service", sp.Service
	default:
		return "service", "(unknown)"
	}
}

// pathToRoot walks the graph from the entry service towards the root entity,
// following the strongest failing edges (Dynatrace "visual resolution path").
func (g *causalGraph) pathToRoot(entry, root EntityRef) []PathNode {
	start := nodeKey("service", entry.Name)
	if _, ok := g.nodes[start]; !ok {
		if _, ok := g.nodes[nodeKey(entry.Type, entry.Name)]; !ok {
			return []PathNode{{Type: entry.Type, Name: entry.Name, State: "impacted"}}
		}
	}
	target := nodeKey(root.Type, root.Name)
	// BFS shortest path over edges, preferring edges with more traffic.
	type step struct{ key string }
	prev := map[string]string{start: ""}
	queue := []string{start}
	found := start == target
	for len(queue) > 0 && !found {
		next := []string{}
		for _, cur := range queue {
			kids := g.edges[cur]
			keys := make([]string, 0, len(kids))
			for k := range kids {
				keys = append(keys, k)
			}
			sort.Slice(keys, func(i, j int) bool { return kids[keys[i]] > kids[keys[j]] })
			for _, k := range keys {
				if _, seen := prev[k]; seen {
					continue
				}
				prev[k] = cur
				if k == target {
					found = true
					break
				}
				next = append(next, k)
			}
			if found {
				break
			}
		}
		queue = next
	}
	var keys []string
	if found {
		for k := target; k != ""; k = prev[k] {
			keys = append([]string{k}, keys...)
			if prev[k] == "" {
				break
			}
		}
	} else {
		keys = []string{start, target}
	}
	out := make([]PathNode, 0, len(keys))
	for i, k := range keys {
		n := g.nodes[k]
		if n == nil {
			parts := strings.SplitN(k, "|", 2)
			n = &graphNode{Type: parts[0], Name: parts[1]}
		}
		state := "impacted"
		if i == len(keys)-1 {
			state = "root"
		}
		rate, p95 := 0.0, n.P95Ms
		if n.Requests > 0 {
			rate = float64(n.Errors) / float64(n.Requests) * 100
			p95 = float64(n.DurSum) / float64(n.Requests)
		}
		out = append(out, PathNode{
			Type: n.Type, Name: n.Name, State: state,
			ErrorRate: round1(rate), P95Ms: round1(p95), Requests: n.Requests,
			Detail: fmt.Sprintf("%d 次调用 · %d 次失败", n.Requests, n.Errors),
		})
	}
	return out
}

// impactTable merges rollup breakdowns with sampled trace coverage to produce
// the "affected entities" table plus the share of failing traces per entity.
func (s *Server) impactTable(ctx context.Context, f, base store.Filter, g *causalGraph, root EntityRef) []ImpactedEntityView {
	var out []ImpactedEntityView
	seen := map[string]bool{}
	add := func(typ string, row model.BreakdownRow, prev model.BreakdownRow, issue string) {
		if row.Count == 0 || row.Key == "" || row.Key == "(unknown)" {
			return
		}
		k := nodeKey(typ, row.Key)
		if seen[k] {
			return
		}
		seen[k] = true
		rate := float64(row.Errors) / float64(row.Count) * 100
		share := 0.0
		if n := g.nodes[k]; n != nil && g.totalFailed > 0 {
			// Share of failing traces that contain this entity.
			failed := int64(0)
			for _, sp := range n.Traces {
				_ = sp
			}
			failed = n.FailedTraces
			share = float64(failed) / float64(g.totalFailed) * 100
		}
		out = append(out, ImpactedEntityView{
			Type: typ, Name: row.Key, Issue: issue,
			ErrorRate: round1(rate), P95Ms: round1(row.P95), Requests: row.Count,
			Errors: row.Errors, IsRoot: typ == root.Type && row.Key == root.Name,
			Share: round1(share),
		})
	}
	byKey := func(rows []model.BreakdownRow) map[string]model.BreakdownRow {
		m := map[string]model.BreakdownRow{}
		for _, r := range rows {
			m[r.Key] = r
		}
		return m
	}
	for _, typ := range []string{"service", "tool", "model"} {
		cur, _ := s.st.Breakdown(ctx, f, typ)
		prevRows, _ := s.st.Breakdown(ctx, base, typ)
		prev := byKey(prevRows)
		for _, r := range cur {
			var issue string
			rate := float64(r.Errors) / max1(r.Count) * 100
			pr := prev[r.Key]
			pRate := 0.0
			if pr.Count > 0 {
				pRate = float64(pr.Errors) / float64(pr.Count) * 100
			}
			switch {
			case rate >= 5 && rate > pRate+2:
				issue = fmt.Sprintf("错误率 %.1f%%（上周期 %.1f%%）", rate, pRate)
			case pr.P95 > 200 && r.P95 > pr.P95*1.5:
				issue = fmt.Sprintf("响应变慢：P95 %.0fms（上周期 %.0fms）", r.P95, pr.P95)
			case rate >= 5:
				issue = fmt.Sprintf("持续错误：%.1f%% 失败", rate)
			case r.P95 > 2000:
				issue = fmt.Sprintf("尾延迟高：P95 %.0fms", r.P95)
			default:
				continue
			}
			add(typ, r, pr, issue)
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].IsRoot != out[j].IsRoot {
			return out[i].IsRoot
		}
		return out[i].Share > out[j].Share
	})
	// Keep the table actionable: only entities that are meaningfully affected.
	filtered := out[:0]
	for _, e := range out {
		if e.IsRoot || (e.Share >= 8 && e.Errors > 0) {
			filtered = append(filtered, e)
		}
	}
	out = filtered
	if len(out) > 8 {
		out = out[:8]
	}
	return out
}

func max1(v int64) float64 {
	if v <= 0 {
		return 1
	}
	return float64(v)
}
