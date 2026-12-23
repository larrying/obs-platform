package api

import (
	"context"
	"log"
	"net/http"
	"os"
	"sort"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// ServiceNode is one node of the service map: a service, tool or model with the
// KPIs an operator needs before drilling in.
type ServiceNode struct {
	ID        string  `json:"id"`
	Kind      string  `json:"kind"` // service|tool|model
	Name      string  `json:"name"`
	Requests  int64   `json:"requests"`
	Errors    int64   `json:"errors"`
	ErrorRate float64 `json:"error_rate"`
	P95Ms     float64 `json:"p95_ms"`
	CostUSD   float64 `json:"cost_usd"`
	Tier      int     `json:"tier"` // 0 = entry, 1 = downstream service, 2 = tool/model
	Upstream  int     `json:"upstream"`
	Downstrm  int     `json:"downstream"`
}

// ServiceEdge is a call relation between two nodes.
type ServiceEdge struct {
	From   string  `json:"from"`
	To     string  `json:"to"`
	Kind   string  `json:"kind"` // call|tool|model
	Count  int64   `json:"count"`
	Errors int64   `json:"errors"`
	Rate   float64 `json:"error_rate"`
	P99Ms  float64 `json:"p99_ms,omitempty"`
}

// ServiceMap is the payload of the topology page.
type ServiceMap struct {
	FromMs   int64         `json:"from_ms"`
	ToMs     int64         `json:"to_ms"`
	Nodes    []ServiceNode `json:"nodes"`
	Edges    []ServiceEdge `json:"edges"`
	Note     string        `json:"note,omitempty"`
	Degraded bool          `json:"degraded"`
}

// handleServiceMap builds a Smartscape-like map: services → services (from
// sampled cross-service spans) plus services → tools/models (from the rollup).
func (s *Server) handleServiceMap(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if f.ToMs > time.Now().UnixMilli() {
		f.ToMs = time.Now().UnixMilli()
	}
	body := s.cachedResponse("servicemap|"+r.URL.RequestURI(), 20*time.Second, func() any {
		return s.buildServiceMap(r.Context(), f)
	})
	if body == nil {
		writeErr(w, 500, "servicemap failed")
		return
	}
	writeJSON(w, 200, body)
}

func (s *Server) buildServiceMap(ctx context.Context, f store.Filter) any {
	out := ServiceMap{FromMs: f.FromMs, ToMs: f.ToMs, Nodes: []ServiceNode{}, Edges: []ServiceEdge{}}
	nodes := map[string]*ServiceNode{}
	node := func(kind, name string) *ServiceNode {
		id := kind + ":" + name
		n, ok := nodes[id]
		if !ok {
			n = &ServiceNode{ID: id, Kind: kind, Name: name}
			nodes[id] = n
		}
		return n
	}

	// Node KPIs come from the rollups (accurate for the whole window).
	for _, kind := range []string{"service", "tool", "model"} {
		rows, _ := s.st.Breakdown(ctx, f, kind)
		for _, row := range rows {
			if row.Key == "" || row.Key == "(unknown)" || row.Key == "(none)" {
				continue
			}
			n := node(kind, row.Key)
			n.Requests += row.Count
			n.Errors += row.Errors
			n.CostUSD += row.CostUSD
			if row.P95 > n.P95Ms {
				n.P95Ms = row.P95
			}
		}
	}
	// NOTE: 节点计数还会被后面的边兜底，所以 ErrorRate 必须放在兜底之后统一算，
	// 否则只有边数据的节点会以 error_rate=0 画成绿色（假健康）。

	// Service → tool/model edges from the pre-aggregated table.
	if edges, err := s.st.Edges(ctx, f); err == nil {
		for _, e := range edges {
			from := node("service", e.From)
			to := node(e.Kind, e.To)
			if to.Requests == 0 {
				to.Requests = e.Count
				to.Errors = e.Errors
			}
			out.Edges = append(out.Edges, ServiceEdge{
				From: from.ID, To: to.ID, Kind: e.Kind, Count: e.Count, Errors: e.Errors,
				Rate: round1(safeRate(e.Errors, e.Count)),
			})
			from.Downstrm++
			to.Upstream++
		}
	}

	// 兜底完成后再统一计算错误率，节点颜色才与边上的 error 一致
	for _, n := range nodes {
		if n.Requests > 0 {
			n.ErrorRate = round1(float64(n.Errors) / float64(n.Requests) * 100)
		}
	}

	// Service → service edges: prefer APMStore (service_dependency_1m rollup),
	// fall back to sampled trace spans for stores without APM capability.
	gf := f
	gf.OrderBy, gf.Desc = "start_ms", true
	var deps []store.DependencyEdge
	var depErr error
	type depMeta interface {
		ServiceDependenciesWithMeta(ctx context.Context, f store.Filter, sample int) ([]store.DependencyEdge, bool, error)
	}
	if m, ok := s.st.(depMeta); ok {
		var deg bool
		deps, deg, depErr = m.ServiceDependenciesWithMeta(ctx, gf, 300)
		out.Degraded = deg
		if deg {
			out.Note = "服务地图降级：dependency rollup 无数据，已回退全窗口 span 扫描"
		}
	} else if as, ok := s.st.(store.APMStore); ok {
		deps, depErr = as.ServiceDependencies(ctx, gf, 300)
		out.Degraded = true
	} else {
		out.Degraded = true
		var pairs []svcPair
		pairs, depErr = s.sampleServiceEdges(ctx, gf, 300)
		for _, p := range pairs {
			deps = append(deps, store.DependencyEdge{Parent: p.From, Child: p.To, Kind: "call", Calls: p.Count, Errors: p.Errors, ErrorRate: safeRate(p.Errors, p.Count)})
		}
	}
	if depErr == nil {
		for _, p := range deps {
			if p.Parent == "" || p.Child == "" || p.Parent == p.Child {
				continue
			}
			from := node("service", p.Parent)
			to := node("service", p.Child)
			kind := p.Kind
			if kind == "" {
				kind = "call"
			}
			out.Edges = append(out.Edges, ServiceEdge{
				From: from.ID, To: to.ID, Kind: kind, Count: p.Calls, Errors: p.Errors,
				Rate: round1(safeRate(p.Errors, p.Calls)), P99Ms: p.P99Ms,
			})
			from.Downstrm++
			to.Upstream++
		}
		if len(out.Edges) > 0 && !out.Degraded {
			out.Note = "服务间调用来自 service_dependency_1m rollup（缺失时回退全窗口 span 扫描）；工具/模型为全窗口聚合"
		}
	}

	for _, n := range nodes {
		switch {
		case n.Kind != "service":
			n.Tier = 2
		case n.Upstream == 0:
			n.Tier = 0
		default:
			n.Tier = 1
		}
		out.Nodes = append(out.Nodes, *n)
	}
	sort.Slice(out.Nodes, func(i, j int) bool {
		if out.Nodes[i].Tier != out.Nodes[j].Tier {
			return out.Nodes[i].Tier < out.Nodes[j].Tier
		}
		return out.Nodes[i].Requests > out.Nodes[j].Requests
	})
	return out
}

type svcPair struct {
	From, To      string
	Count, Errors int64
}

// sampleServiceEdges derives service→service call pairs from sampled traces.
func (s *Server) sampleServiceEdges(ctx context.Context, f store.Filter, sample int) ([]svcPair, error) {
	traces, _, err := s.st.ListTraces(ctx, f)
	if err != nil {
		_ = err
		return nil, err
	}

	if len(traces) > sample {
		traces = traces[:sample]
	}
	ids := make([]string, 0, len(traces))
	for _, t := range traces {
		ids = append(ids, t.TraceID)
	}
	if len(ids) == 0 {
		return nil, nil
	}
	spans, err := s.st.SpansByTraceIDs(ctx, ids)
	if err != nil {
		_ = err
		return nil, err
	}

	byTrace := map[string][]*model.Span{}
	defer func() {}()
	for _, sp := range spans {
		byTrace[sp.TraceID] = append(byTrace[sp.TraceID], sp)
	}
	agg := map[string]*svcPair{}
	for _, list := range byTrace {
		byID := map[string]*model.Span{}
		for _, sp := range list {
			byID[sp.SpanID] = sp
		}
		for _, sp := range list {
			parent := byID[sp.ParentID]
			if parent == nil || parent.Service == "" || sp.Service == "" || parent.Service == sp.Service {
				continue
			}
			key := parent.Service + "|" + sp.Service
			p, ok := agg[key]
			if !ok {
				p = &svcPair{From: parent.Service, To: sp.Service}
				agg[key] = p
			}
			p.Count++
			if sp.Status == "error" {
				p.Errors++
			}
		}
	}
	if os.Getenv("OBS_DEBUG_MAP") == "1" {
		log.Printf("servicemap: traces=%d spans=%d byTrace=%d pairs=%d", len(traces), len(spans), len(byTrace), len(agg))
	}
	out := make([]svcPair, 0, len(agg))
	for _, p := range agg {
		out = append(out, *p)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Count > out[j].Count })
	if len(out) > 60 {
		out = out[:60]
	}
	return out, nil
}

func safeRate(errs, total int64) float64 {
	if total == 0 {
		return 0
	}
	return float64(errs) / float64(total) * 100
}
