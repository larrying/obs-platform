package api

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func (s *Server) auditAPM(r *http.Request, action, target, detail string) {
	if s == nil || s.st == nil {
		return
	}
	p := userOf(r)
	_ = s.st.AppendAudit(r.Context(), &store.AuditEntry{
		TsMs: time.Now().UnixMilli(), User: p.User, Role: p.Role,
		Action: action, Target: target, Detail: detail, IP: clientIP(r),
	})
}

func (s *Server) apmStore(w http.ResponseWriter) (store.APMStore, bool) {
	as, ok := s.st.(store.APMStore)
	if !ok {
		writeErr(w, http.StatusServiceUnavailable, "当前存储后端未实现 APM 能力")
		return nil, false
	}
	return as, true
}

func apmTraceID(r *http.Request) string {
	if id := r.PathValue("traceId"); id != "" {
		return id
	}
	if id := r.PathValue("id"); id != "" {
		return id
	}
	return strings.TrimSpace(r.URL.Query().Get("trace_id"))
}

func (s *Server) loadApmTrace(r *http.Request, w http.ResponseWriter) (*model.TraceDetail, bool) {
	id := apmTraceID(r)
	if id == "" {
		writeErr(w, http.StatusBadRequest, "trace_id 不能为空")
		return nil, false
	}
	tenant := strings.TrimSpace(r.URL.Query().Get("tenant"))
	d, err := s.st.GetTrace(r.Context(), tenant, id)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "链路不存在："+id)
		return nil, false
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "链路查询失败："+err.Error())
		return nil, false
	}
	return d, true
}

func (s *Server) handleApmTraceSummary(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	d, ok := s.loadApmTrace(r, w)
	if !ok {
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"summary": d.Summary, "critical_path_ms": d.CriticalPathMs,
		"bottleneck": d.Bottleneck, "self_time_ms": d.SelfTimeMs,
	})
}

func (s *Server) handleApmTraceSpans(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	d, ok := s.loadApmTrace(r, w)
	if !ok {
		return
	}
	var body struct {
		View   string `json:"view"`
		Query  string `json:"query"`
		Limit  int    `json:"limit"`
		Offset int    `json:"offset"`
	}
	if r.Method == http.MethodPost {
		_ = decodeJSON(r, &body)
	}
	view := strings.TrimSpace(r.URL.Query().Get("view"))
	if body.View != "" {
		view = body.View
	}
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("query")))
	if body.Query != "" {
		q = strings.ToLower(strings.TrimSpace(body.Query))
	}
	limit := 100
	if v, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && v > 0 {
		limit = v
	}
	if body.Limit > 0 {
		limit = body.Limit
	}
	if limit > 500 {
		limit = 500
	}
	offset := 0
	if v, err := strconv.Atoi(r.URL.Query().Get("offset")); err == nil && v > 0 {
		offset = v
	}
	if body.Offset > 0 {
		offset = body.Offset
	}
	spans := make([]*model.Span, 0, len(d.Spans))
	for _, sp := range d.Spans {
		if sp == nil {
			continue
		}
		if view == "error" && sp.Status != model.StatusError {
			continue
		}
		if q != "" && !strings.Contains(strings.ToLower(sp.Name+" "+sp.Service+" "+sp.SpanID+" "+sp.ErrorMsg), q) {
			continue
		}
		spans = append(spans, sp)
	}
	total := len(spans)
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"spans": spans[offset:end], "total": total,
		"truncated": total >= 5000 && d.Summary.SpanCount > int64(total),
	})
}

func (s *Server) handleApmTraceSpan(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	d, ok := s.loadApmTrace(r, w)
	if !ok {
		return
	}
	spanID := r.PathValue("spanId")
	for _, sp := range d.Spans {
		if sp != nil && sp.SpanID == spanID {
			writeJSON(w, http.StatusOK, sp)
			return
		}
	}
	writeErr(w, http.StatusNotFound, "span 不存在："+spanID)
}

func (s *Server) handleApmTraceThread(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	d, ok := s.loadApmTrace(r, w)
	if !ok {
		return
	}
	limit := 100
	if v, err := strconv.Atoi(r.URL.Query().Get("limit")); err == nil && v > 0 {
		limit = v
	}
	if limit > 500 {
		limit = 500
	}
	offset := 0
	if v, err := strconv.Atoi(r.URL.Query().Get("cursor")); err == nil && v > 0 {
		offset = v
	}
	spanID := r.URL.Query().Get("spanId")
	spans := make([]*model.Span, 0, len(d.Spans))
	for _, sp := range d.Spans {
		if sp == nil {
			continue
		}
		switch strings.ToLower(string(sp.Kind)) {
		case "llm", "tool", "agent", "chain", "retriever", "embedding":
			spans = append(spans, sp)
		}
	}
	sort.SliceStable(spans, func(i, j int) bool { return spans[i].StartMs < spans[j].StartMs })
	total := len(spans)
	if spanID != "" {
		for i, sp := range spans {
			if sp.SpanID == spanID {
				offset = i
				break
			}
		}
	}
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	resp := map[string]any{"items": spans[offset:end], "total": total}
	if end < total {
		resp["next_cursor"] = strconv.Itoa(end)
	}
	writeJSON(w, http.StatusOK, resp)
}

func (s *Server) handleApmTraceHighlights(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	d, ok := s.loadApmTrace(r, w)
	if !ok {
		return
	}
	type svcAgg struct {
		Service  string      `json:"service"`
		Spans    int         `json:"spans"`
		Errors   int         `json:"errors"`
		Duration int64       `json:"duration_ms"`
		First    *model.Span `json:"first_span,omitempty"`
	}
	bySvc := map[string]*svcAgg{}
	top := make([]*model.Span, 0, len(d.Spans))
	for _, sp := range d.Spans {
		if sp == nil {
			continue
		}
		a := bySvc[sp.Service]
		if a == nil {
			a = &svcAgg{Service: sp.Service, First: sp}
			bySvc[sp.Service] = a
		}
		a.Spans++
		if sp.Status == model.StatusError {
			a.Errors++
		}
		a.Duration += sp.DurationMs
		top = append(top, sp)
	}
	sort.SliceStable(top, func(i, j int) bool { return top[i].DurationMs > top[j].DurationMs })
	if len(top) > 10 {
		top = top[:10]
	}
	services := make([]*svcAgg, 0, len(bySvc))
	for _, a := range bySvc {
		services = append(services, a)
	}
	sort.SliceStable(services, func(i, j int) bool { return services[i].Duration > services[j].Duration })
	writeJSON(w, http.StatusOK, map[string]any{
		"summary": d.Summary, "services": services, "top_spans": top,
	})
}

func (s *Server) handleApmServiceOperations(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	name := strings.TrimSpace(r.PathValue("name"))
	if name == "" {
		writeErr(w, http.StatusBadRequest, "服务名不能为空")
		return
	}
	from, to, err := parseRange(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "时间窗非法")
		return
	}
	f := store.Filter{FromMs: from, ToMs: to, Service: name, Namespace: strings.TrimSpace(r.URL.Query().Get("namespace"))}
	rows, err := s.st.Analytics(r.Context(), f, []string{"name"}, "")
	if err != nil {
		writeTracesErr(w, err)
		return
	}
	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		rate := 0.0
		if row.Count > 0 {
			rate = float64(row.Errors) / float64(row.Count) * 100
		}
		items = append(items, map[string]any{
			"name": row.Key, "count": row.Count, "error_count": row.Errors,
			"error_rate": rate, "p50_ms": row.AvgMs, "p95_ms": row.P95, "p99_ms": row.P95,
			"avg_ms": row.AvgMs, "tokens": row.Tokens, "cost_usd": row.CostUSD,
		})
	}
	sort.SliceStable(items, func(i, j int) bool {
		return items[i]["p95_ms"].(float64) > items[j]["p95_ms"].(float64)
	})
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

func parseApmTime(v any) int64 {
	switch t := v.(type) {
	case float64:
		return int64(t)
	case int:
		return int64(t)
	case int64:
		return t
	case json.Number:
		n, _ := t.Int64()
		return n
	case string:
		s := strings.TrimSpace(t)
		if s == "" {
			return 0
		}
		if n, err := strconv.ParseInt(s, 10, 64); err == nil {
			return n
		}
		if tm, err := time.Parse(time.RFC3339, s); err == nil {
			return tm.UnixMilli()
		}
		if strings.HasSuffix(s, "d") {
			if n, err := strconv.ParseFloat(strings.TrimSuffix(s, "d"), 64); err == nil && n > 0 {
				return time.Now().Add(-time.Duration(n * float64(24*time.Hour))).UnixMilli()
			}
		}
		if d, err := time.ParseDuration(s); err == nil {
			return time.Now().Add(-d).UnixMilli()
		}
	}
	return 0
}

func decodeApmBody(r *http.Request) map[string]any {
	out := map[string]any{}
	if r.Body == nil {
		return out
	}
	_ = json.NewDecoder(r.Body).Decode(&out)
	return out
}

func apmFilterFromBody(body map[string]any) store.Filter {
	now := time.Now().UnixMilli()
	to := parseApmTime(body["to"])
	if to == 0 {
		to = now
	}
	from := parseApmTime(body["from"])
	if from == 0 {
		from = to - 3600_000
	}
	return store.Filter{
		FromMs: from, ToMs: to,
		Namespace: strings.TrimSpace(asStringValue(body["namespace"])),
		Tenant:    strings.TrimSpace(asStringValue(body["tenant"])),
	}
}

func (s *Server) handleApmServiceMapQuery(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	body := decodeApmBody(r)
	f := store.Filter{
		FromMs: parseApmTime(body["from"]), ToMs: parseApmTime(body["to"]),
		Namespace: strings.TrimSpace(asStringValue(body["namespace"])),
		Tenant:    strings.TrimSpace(asStringValue(body["tenant"])),
	}
	if f.ToMs == 0 {
		f.ToMs = time.Now().UnixMilli()
	}
	if f.FromMs == 0 {
		f.FromMs = f.ToMs - 3600_000
	}
	if f.ToMs <= f.FromMs {
		writeErr(w, http.StatusBadRequest, "时间范围非法：to 必须大于 from")
		return
	}
	if flt := strings.TrimSpace(asStringValue(body["filter"])); flt != "" {
		parsed, err := parseFunnelFilter(flt, f.FromMs, f.ToMs)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if f.Namespace != "" {
			parsed.Namespace = f.Namespace
		}
		if f.Tenant != "" {
			parsed.Tenant = f.Tenant
		}
		f = parsed
	}
	if f.ToMs > time.Now().UnixMilli() {
		f.ToMs = time.Now().UnixMilli()
	}
	out := s.buildServiceMap(r.Context(), f)
	if m, ok := out.(ServiceMap); ok {
		writeJSON(w, http.StatusOK, m)
		return
	}
	writeJSON(w, http.StatusOK, out)
}

func (s *Server) handleApmExceptionsList(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	body := decodeApmBody(r)
	f := apmFilterFromBody(body)
	q := strings.TrimSpace(asStringValue(body["q"]))
	service := strings.TrimSpace(asStringValue(body["service"]))
	etype := strings.TrimSpace(asStringValue(body["exceptionType"]))
	if etype == "" {
		etype = strings.TrimSpace(asStringValue(body["type"]))
	}
	limit, offset := 50, 0
	if v, err := strconv.Atoi(asStringValue(body["limit"])); err == nil && v > 0 {
		limit = v
	}
	if v, err := strconv.Atoi(asStringValue(body["offset"])); err == nil && v > 0 {
		offset = v
	}
	var tags []string
	switch tv := body["tags"].(type) {
	case []any:
		for _, x := range tv {
			if t := strings.TrimSpace(asStringValue(x)); t != "" {
				tags = append(tags, t)
			}
		}
	case string:
		for _, t := range strings.Split(tv, ",") {
			if t = strings.TrimSpace(t); t != "" {
				tags = append(tags, t)
			}
		}
	}
	f.Tags = tags
	sortKey := strings.TrimSpace(asStringValue(body["sort"]))
	if sortKey == "" {
		sortKey = strings.TrimSpace(asStringValue(body["orderParam"]))
	}
	order := strings.TrimSpace(asStringValue(body["order"]))
	if order == "" {
		order = strings.TrimSpace(asStringValue(body["dir"]))
	}
	// tags filter (comma-separated or array) matches type/message/service text; unknown tags are ignored safely.
	items, total, err := as.ListExceptionGroups(r.Context(), f.Tenant, f, q, service, etype, sortKey, order, limit, offset)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items, "total": total, "page": offset/limit + 1, "size": limit,
	})
}

func (s *Server) handleApmExceptionsCount(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	body := decodeApmBody(r)
	f := apmFilterFromBody(body)
	q := strings.TrimSpace(asStringValue(body["q"]))
	service := strings.TrimSpace(asStringValue(body["service"]))
	etype := strings.TrimSpace(asStringValue(body["exceptionType"]))
	count, err := as.CountExceptionGroups(r.Context(), f.Tenant, f, q, service, etype)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"count": count})
}

func splitErrorID(errorID string) (traceID, spanID string) {
	errorID = strings.TrimSpace(errorID)
	if i := strings.LastIndex(errorID, ":"); i > 0 {
		return errorID[:i], errorID[i+1:]
	}
	return "", ""
}

func (s *Server) handleApmExceptionGroup(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	tenant := strings.TrimSpace(r.URL.Query().Get("tenant"))
	groupID := r.PathValue("groupId")
	if eid := strings.TrimSpace(r.URL.Query().Get("errorId")); eid != "" {
		tid, sid := splitErrorID(eid)
		if tid != "" && sid != "" {
			ev, err := as.GetExceptionEvent(r.Context(), tenant, tid, sid)
			if err == nil {
				writeJSON(w, http.StatusOK, ev)
				return
			}
			if !errors.Is(err, store.ErrNotFound) {
				writeErr(w, http.StatusInternalServerError, err.Error())
				return
			}
		}
	}
	var ev *store.ExceptionEvent
	var err error
	if ts, e := strconv.ParseInt(strings.TrimSpace(r.URL.Query().Get("timestamp")), 10, 64); e == nil && ts > 0 {
		type atGetter interface {
			GetGroupExceptionEventAt(ctx context.Context, tenant, groupID string, timestamp int64) (*store.ExceptionEvent, error)
		}
		if g, ok := as.(atGetter); ok {
			ev, err = g.GetGroupExceptionEventAt(r.Context(), tenant, groupID, ts)
		} else {
			ev, err = as.GetGroupExceptionEvent(r.Context(), tenant, groupID)
		}
	} else {
		ev, err = as.GetGroupExceptionEvent(r.Context(), tenant, groupID)
	}
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "异常不存在："+groupID)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ev)
}

func (s *Server) handleApmExceptionEvent(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	tid, sid := splitErrorID(r.PathValue("errorId"))
	if tid == "" || sid == "" {
		writeErr(w, http.StatusBadRequest, "errorId 格式必须为 trace_id:span_id")
		return
	}
	ev, err := as.GetExceptionEvent(r.Context(), strings.TrimSpace(r.URL.Query().Get("tenant")), tid, sid)
	if errors.Is(err, store.ErrNotFound) {
		writeErr(w, http.StatusNotFound, "异常事件不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, ev)
}

func (s *Server) handleApmExceptionNeighbors(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	as, ok := s.apmStore(w)
	if !ok {
		return
	}
	errorID := r.PathValue("errorId")
	tid, sid := splitErrorID(errorID)
	if tid == "" || sid == "" {
		writeErr(w, http.StatusBadRequest, "errorId 格式必须为 trace_id:span_id")
		return
	}
	tenant := strings.TrimSpace(r.URL.Query().Get("tenant"))
	groupID := strings.TrimSpace(r.URL.Query().Get("groupId"))
	var ts int64
	if v, err := strconv.ParseInt(r.URL.Query().Get("timestamp"), 10, 64); err == nil {
		ts = v
	}
	if groupID == "" {
		if ev, err := as.GetExceptionEvent(r.Context(), tenant, tid, sid); err == nil {
			groupID = ev.GroupID
			ts = ev.TimestampMs
		}
	}
	if groupID == "" {
		writeErr(w, http.StatusNotFound, "异常分组不存在")
		return
	}
	nb, err := as.NeighborExceptionEvents(r.Context(), tenant, groupID, store.Filter{}, ts, errorID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, nb)
}

// handleApmTraceFunnelList etc. are in apm_funnel_api.go.

var _ = context.Background

// POST /api/v1/apm/traces/facets — the APM namespaced traces facets endpoint.
// It shares the exact trace-row-count facet implementation with /api/v1/facets
// so counts and list totals stay consistent, while APM pages use only /apm/*.
func (s *Server) handleApmTracesFacets(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, apmRead) {
		return
	}
	began := time.Now()
	var req facetsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	if req.To <= req.From {
		writeErr(w, http.StatusBadRequest, "时间范围非法：to 必须大于 from")
		return
	}
	if len(req.Fields) == 0 {
		req.Fields = []string{"service", "status", "namespace", "agent", "model"}
	}
	s.handleTracesFacets(w, r, req, began)
}
