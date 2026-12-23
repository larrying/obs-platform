package api

import (
	"context"
	"net/http"
	"sort"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// SpanDelta is one operation's current-vs-healthy comparison.
type SpanDelta struct {
	Name       string  `json:"name"`
	Kind       string  `json:"kind"`
	Service    string  `json:"service"`
	CurMs      float64 `json:"cur_ms"`
	BaseMs     float64 `json:"base_ms"`
	DeltaMs    float64 `json:"delta_ms"`
	DeltaPct   float64 `json:"delta_pct"`
	CurStatus  string  `json:"cur_status"`
	BaseStatus string  `json:"base_status"`
	CurRef     string  `json:"cur_ref"`
	BaseRef    string  `json:"base_ref"`
}

// TraceBaseline compares a trace with a healthy trace of the same service: the
// answer to "why is this one slow" that a waterfall alone cannot give.
type TraceBaseline struct {
	Current  model.TraceSummary  `json:"current"`
	Healthy  *model.TraceSummary `json:"healthy,omitempty"`
	DeltaPct float64             `json:"delta_pct"`
	Spans    []SpanDelta         `json:"spans"`
	Note     string              `json:"note,omitempty"`
}

func (s *Server) handleTraceBaseline(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		id = r.PathValue("traceId")
	}
	ctx := r.Context()
	d, err := s.st.GetTrace(ctx, "", id)
	if err != nil {
		writeErr(w, 404, "trace not found")
		return
	}
	out := TraceBaseline{Current: d.Summary}
	// Healthy peer: same service, status ok, smallest duration in ±2h.
	f := store.Filter{
		FromMs: d.Summary.StartMs - 2*3600_000, ToMs: d.Summary.StartMs + 2*3600_000,
		Service: d.Summary.Service, Status: "ok", Limit: 5,
		OrderBy: "duration_ms", Desc: false,
	}
	peers, _, err := s.st.ListTraces(ctx, f)
	if err != nil || len(peers) == 0 {
		out.Note = "同一服务在 ±2h 内没有成功链路可作对照"
		writeJSON(w, 200, out)
		return
	}
	var peer *model.TraceSummary
	for i := range peers {
		if peers[i].TraceID != id {
			peer = &peers[i]
			break
		}
	}
	if peer == nil {
		out.Note = "没有找到可对照的健康链路"
		writeJSON(w, 200, out)
		return
	}
	out.Healthy = peer
	if peer.DurationMs > 0 {
		out.DeltaPct = round1((float64(d.Summary.DurationMs)/float64(peer.DurationMs) - 1) * 100)
	}
	bd, err := s.st.GetTrace(ctx, "", peer.TraceID)
	if err != nil {
		out.Note = "健康链路详情读取失败"
		writeJSON(w, 200, out)
		return
	}

	type key struct{ name, kind, service string }
	agg := func(det *model.TraceDetail) map[key][]*model.Span {
		m := map[key][]*model.Span{}
		for _, sp := range det.Spans {
			k := key{sp.Name, string(sp.Kind), sp.Service}
			m[k] = append(m[k], sp)
		}
		return m
	}
	cur, base := agg(d), agg(bd)
	seen := map[key]bool{}
	var keys []key
	for k := range cur {
		keys = append(keys, k)
		seen[k] = true
	}
	for k := range base {
		if !seen[k] {
			keys = append(keys, k)
		}
	}
	avg := func(list []*model.Span) (float64, string) {
		if len(list) == 0 {
			return 0, ""
		}
		sum := 0.0
		status := "ok"
		for _, sp := range list {
			sum += float64(sp.DurationMs)
			if sp.Status == model.StatusError {
				status = "error"
			}
		}
		return sum / float64(len(list)), status
	}
	for _, k := range keys {
		cms, cs := avg(cur[k])
		bms, bs := avg(base[k])
		delta := cms - bms
		pct := 0.0
		if bms > 0 {
			pct = round1((cms/bms - 1) * 100)
		}
		sd := SpanDelta{
			Name: k.name, Kind: k.kind, Service: k.service,
			CurMs: round1(cms), BaseMs: round1(bms), DeltaMs: round1(delta), DeltaPct: pct,
			CurStatus: cs, BaseStatus: bs,
		}
		if len(cur[k]) > 0 {
			sd.CurRef = "span:" + id + ":" + cur[k][0].SpanID
		}
		if len(base[k]) > 0 {
			sd.BaseRef = "span:" + peer.TraceID + ":" + base[k][0].SpanID
		}
		out.Spans = append(out.Spans, sd)
	}
	sort.SliceStable(out.Spans, func(i, j int) bool { return out.Spans[i].DeltaMs > out.Spans[j].DeltaMs })
	if len(out.Spans) > 12 {
		out.Spans = out.Spans[:12]
	}
	if out.Note == "" {
		out.Note = "对照：同服务 ±2h 内最快的成功链路"
	}
	writeJSON(w, 200, out)
}

// keep time import used when the file grows (timestamps in notes).
var _ = time.Now
var _ = context.Background
