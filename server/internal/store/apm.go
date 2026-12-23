package store

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"errors"
	"fmt"
	"sort"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
)

// FunnelVersionConflict is returned when a funnel update targets a stale
// version. API maps it to HTTP 409 with current_version.
type FunnelVersionConflict struct {
	CurrentVersion int
}

func (e *FunnelVersionConflict) Error() string {
	return fmt.Sprintf("funnel version conflict: current=%d", e.CurrentVersion)
}

var ErrFunnelNotFound = errors.New("funnel not found")

type FunnelStep struct {
	ID             string         `json:"id,omitempty"`
	StepOrder      int            `json:"step_order"`
	Name           string         `json:"name,omitempty"`
	Description    string         `json:"description,omitempty"`
	ServiceName    string         `json:"service_name"`
	SpanName       string         `json:"span_name"`
	Filters        map[string]any `json:"filters,omitempty"`
	LatencyPointer string         `json:"latency_pointer"`
	LatencyType    string         `json:"latency_type,omitempty"`
	HasErrors      bool           `json:"has_errors"`
}

type Funnel struct {
	FunnelID    string       `json:"funnel_id"`
	Tenant      string       `json:"tenant,omitempty"`
	FunnelName  string       `json:"funnel_name"`
	Description string       `json:"description,omitempty"`
	Tags        []string     `json:"tags,omitempty"`
	Steps       []FunnelStep `json:"steps"`
	Version     int          `json:"version"`
	CreatedAt   int64        `json:"created_at"`
	UpdatedAt   int64        `json:"updated_at"`
	CreatedBy   string       `json:"created_by"`
	UpdatedBy   string       `json:"updated_by"`
}

type ExceptionGroup struct {
	GroupID          string `json:"group_id"`
	ExceptionType    string `json:"exception_type"`
	ExceptionMessage string `json:"exception_message"`
	Service          string `json:"service"`
	SpanName         string `json:"span_name,omitempty"`
	Count            int64  `json:"count"`
	FirstSeenMs      int64  `json:"first_seen_ms"`
	LastSeenMs       int64  `json:"last_seen_ms"`
	ErrorID          string `json:"error_id,omitempty"`
	TimestampMs      int64  `json:"timestamp_ms,omitempty"`
	SampleTraceID    string `json:"sample_trace_id,omitempty"`
	SampleSpanID     string `json:"sample_span_id,omitempty"`
}

type ExceptionEvent struct {
	GroupID          string         `json:"group_id"`
	ErrorID          string         `json:"error_id"`
	TimestampMs      int64          `json:"timestamp_ms"`
	ExceptionType    string         `json:"exception_type"`
	ExceptionMessage string         `json:"exception_message"`
	Service          string         `json:"service"`
	SpanName         string         `json:"span_name,omitempty"`
	TraceID          string         `json:"trace_id"`
	SpanID           string         `json:"span_id"`
	Attributes       map[string]any `json:"attributes,omitempty"`
	Events           []model.Event  `json:"events,omitempty"`
	StackTrace       string         `json:"stack_trace,omitempty"`
	Status           string         `json:"status,omitempty"`
}

type ExceptionNeighbors struct {
	PrevErrorID   string `json:"prev_error_id,omitempty"`
	PrevTimestamp int64  `json:"prev_timestamp_ms,omitempty"`
	NextErrorID   string `json:"next_error_id,omitempty"`
	NextTimestamp int64  `json:"next_timestamp_ms,omitempty"`
}

type DependencyEdge struct {
	Parent    string  `json:"parent"`
	Child     string  `json:"child"`
	Kind      string  `json:"kind"`
	Calls     int64   `json:"call_count"`
	Errors    int64   `json:"errors"`
	ErrorRate float64 `json:"error_rate"`
	P99Ms     float64 `json:"p99_ms"`
}

// APMStore is the optional APM capability set. It is implemented by both
// SQLite and Doris; keeping it separate from Store avoids forcing unrelated
// test doubles to grow APM methods while still guaranteeing dual backends.
type APMStore interface {
	CreateFunnel(ctx context.Context, f *Funnel) error
	GetFunnel(ctx context.Context, tenant, id string) (*Funnel, error)
	ListFunnels(ctx context.Context, tenant, q, sortKey, dir string, limit, offset int) ([]*Funnel, int64, error)
	UpdateFunnel(ctx context.Context, f *Funnel, expectedVersion int) (*Funnel, error)
	DeleteFunnel(ctx context.Context, tenant, id string) error

	ListExceptionGroups(ctx context.Context, tenant string, f Filter, q, service, exceptionType, sortKey, order string, limit, offset int) ([]ExceptionGroup, int64, error)
	CountExceptionGroups(ctx context.Context, tenant string, f Filter, q, service, exceptionType string) (int64, error)
	GetExceptionEvent(ctx context.Context, tenant, traceID, spanID string) (*ExceptionEvent, error)
	GetGroupExceptionEvent(ctx context.Context, tenant, groupID string) (*ExceptionEvent, error)
	NeighborExceptionEvents(ctx context.Context, tenant, groupID string, f Filter, timestamp int64, errorID string) (*ExceptionNeighbors, error)
	ServiceDependencies(ctx context.Context, f Filter, sample int) ([]DependencyEdge, error)
}

type spanLister interface {
	ListSpans(context.Context, Filter) ([]*model.Span, int64, error)
}

type dependencyLister interface {
	ListTraces(context.Context, Filter) ([]model.TraceSummary, int64, error)
	SpansByTraceIDs(context.Context, []string) ([]*model.Span, error)
}

func ExceptionGroupID(service, spanName, exceptionType, message string) string {
	// Normalize the message so repeated errors with a few whitespace differences
	// group together while preserving the (type, service, span) identity.
	msg := strings.Join(strings.Fields(strings.TrimSpace(message)), " ")
	sum := sha1.Sum([]byte(service + "\x00" + spanName + "\x00" + exceptionType + "\x00" + msg))
	return hex.EncodeToString(sum[:])[:16]
}

func ErrorIDFor(traceID, spanID string) string {
	return traceID + ":" + spanID
}

func StackTraceOf(attrs map[string]any) string {
	for _, k := range []string{"exception.stacktrace", "error.stack", "stacktrace", "stack_trace", "error.stacktrace"} {
		if v, ok := attrs[k]; ok {
			if s, ok := v.(string); ok && strings.TrimSpace(s) != "" {
				return s
			}
		}
	}
	return ""
}

func ExceptionEventFromSpan(sp *model.Span) *ExceptionEvent {
	typ := strings.TrimSpace(sp.ErrorType)
	if typ == "" {
		typ = "Error"
	}
	msg := strings.TrimSpace(sp.ErrorMsg)
	if msg == "" && sp.Attrs != nil {
		if v, ok := sp.Attrs["exception.message"].(string); ok {
			msg = v
		}
	}
	if msg == "" {
		msg = "未提供错误消息"
	}
	service := sp.Service
	if service == "" {
		service = "(unknown)"
	}
	ev := &ExceptionEvent{
		GroupID:          ExceptionGroupID(service, sp.Name, typ, msg),
		ErrorID:          ErrorIDFor(sp.TraceID, sp.SpanID),
		TimestampMs:      sp.StartMs,
		ExceptionType:    typ,
		ExceptionMessage: msg,
		Service:          service,
		SpanName:         sp.Name,
		TraceID:          sp.TraceID,
		SpanID:           sp.SpanID,
		Attributes:       sp.Attrs,
		Events:           sp.Events,
		StackTrace:       StackTraceOf(sp.Attrs),
		Status:           string(sp.Status),
	}
	return ev
}

// FilterExceptionGroups applies the list filters shared by rollup and fallback.
func FilterExceptionGroups(groups []ExceptionGroup, q, service, exceptionType string) []ExceptionGroup {
	return FilterExceptionGroupsByTags(groups, q, service, exceptionType, nil)
}

// FilterExceptionGroupsByTags adds AND tag matching (tags match against
// type/message/service/span text; unknown tags match nothing).
func FilterExceptionGroupsByTags(groups []ExceptionGroup, q, service, exceptionType string, tags []string) []ExceptionGroup {
	needle := strings.ToLower(strings.TrimSpace(q))
	svc := strings.TrimSpace(service)
	typ := strings.TrimSpace(exceptionType)
	want := make([]string, 0, len(tags))
	for _, t := range tags {
		if t = strings.ToLower(strings.TrimSpace(t)); t != "" {
			want = append(want, t)
		}
	}
	out := make([]ExceptionGroup, 0, len(groups))
	for _, g := range groups {
		if svc != "" && !strings.EqualFold(g.Service, svc) {
			continue
		}
		if typ != "" && !strings.EqualFold(g.ExceptionType, typ) {
			continue
		}
		hay := strings.ToLower(g.ExceptionType + " " + g.ExceptionMessage + " " + g.Service + " " + g.SpanName)
		if needle != "" && !strings.Contains(hay, needle) {
			continue
		}
		ok := true
		for _, tag := range want {
			if !strings.Contains(hay, tag) {
				ok = false
				break
			}
		}
		if !ok {
			continue
		}
		out = append(out, g)
	}
	return out
}

// SortExceptionGroups orders groups by count / first_seen / last_seen.
func SortExceptionGroups(groups []ExceptionGroup, sortKey, order string) {
	desc := !strings.EqualFold(strings.TrimSpace(order), "asc")
	key := strings.ToLower(strings.TrimSpace(sortKey))
	if key == "" {
		key = "count"
		desc = true
	}
	val := func(g ExceptionGroup) int64 {
		switch key {
		case "first_seen", "first", "first_seen_ms":
			return g.FirstSeenMs
		case "last_seen", "last", "last_seen_ms":
			return g.LastSeenMs
		default:
			return g.Count
		}
	}
	sort.SliceStable(groups, func(i, j int) bool {
		vi, vj := val(groups[i]), val(groups[j])
		if vi != vj {
			if desc {
				return vi > vj
			}
			return vi < vj
		}
		if groups[i].LastSeenMs != groups[j].LastSeenMs {
			return groups[i].LastSeenMs > groups[j].LastSeenMs
		}
		return groups[i].GroupID < groups[j].GroupID
	})
}

// PaginateExceptionGroups slices groups with the standard limit clamp (50 default, 200 max).
func PaginateExceptionGroups(groups []ExceptionGroup, limit, offset int) ([]ExceptionGroup, int64) {
	total := int64(len(groups))
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}
	if offset >= len(groups) {
		return []ExceptionGroup{}, total
	}
	end := offset + limit
	if end > len(groups) {
		end = len(groups)
	}
	return groups[offset:end], total
}

// CollectExceptionGroups scans error spans and groups them deterministically.
// It is shared by both backends so SQLite and Doris produce byte-identical
// group ids/counts for the same fixture.
func CollectExceptionGroups(ctx context.Context, l spanLister, tenant string, f Filter, q, service, exceptionType string, limit, offset int) ([]ExceptionGroup, int64, error) {
	return CollectExceptionGroupsSorted(ctx, l, tenant, f, q, service, exceptionType, "count", "desc", limit, offset)
}

func CollectExceptionGroupsSorted(ctx context.Context, l spanLister, tenant string, f Filter, q, service, exceptionType, sortKey, order string, limit, offset int) ([]ExceptionGroup, int64, error) {
	ff := f
	ff.Tenant = tenant
	ff.Status = string(model.StatusError)
	ff.Normalize()
	if ff.ToMs <= 0 {
		ff.ToMs = 4_000_000_000_000 // far future default for unit fixtures
	}
	if ff.FromMs <= 0 {
		ff.FromMs = 0
	}
	targetService := strings.TrimSpace(service)
	if targetService != "" {
		ff.Service = targetService
	}
	targetType := strings.TrimSpace(exceptionType)
	needle := strings.ToLower(strings.TrimSpace(q))
	groups := map[string]*ExceptionGroup{}
	const pageSize = 1000
	var totalScanned int64
	for off := 0; off < 200000; off += pageSize {
		ff.Limit = pageSize
		ff.Offset = off
		ff.OrderBy = "start_ms"
		ff.Desc = true
		ff.DescSet = true
		spans, total, err := l.ListSpans(ctx, ff)
		if err != nil {
			return nil, 0, err
		}
		for _, sp := range spans {
			if sp == nil {
				continue
			}
			ev := ExceptionEventFromSpan(sp)
			if targetType != "" && !strings.EqualFold(ev.ExceptionType, targetType) {
				continue
			}
			hay := strings.ToLower(ev.ExceptionType + " " + ev.ExceptionMessage + " " + ev.Service + " " + ev.SpanName)
			if needle != "" && !strings.Contains(hay, needle) {
				continue
			}
			tagOK := true
			for _, tag := range f.Tags {
				if tag = strings.ToLower(strings.TrimSpace(tag)); tag != "" && !strings.Contains(hay, tag) {
					tagOK = false
					break
				}
			}
			if !tagOK {
				continue
			}
			g, ok := groups[ev.GroupID]
			if !ok {
				g = &ExceptionGroup{
					GroupID: ev.GroupID, ExceptionType: ev.ExceptionType, ExceptionMessage: ev.ExceptionMessage,
					Service: ev.Service, SpanName: ev.SpanName,
					FirstSeenMs: ev.TimestampMs, LastSeenMs: ev.TimestampMs,
					ErrorID: ev.ErrorID, TimestampMs: ev.TimestampMs,
					SampleTraceID: ev.TraceID, SampleSpanID: ev.SpanID,
				}
				groups[ev.GroupID] = g
			}
			g.Count++
			if ev.TimestampMs < g.FirstSeenMs {
				g.FirstSeenMs = ev.TimestampMs
			}
			if ev.TimestampMs > g.LastSeenMs || g.ErrorID == "" {
				g.LastSeenMs = ev.TimestampMs
				g.ErrorID = ev.ErrorID
				g.TimestampMs = ev.TimestampMs
				g.SampleTraceID = ev.TraceID
				g.SampleSpanID = ev.SpanID
			}
		}
		totalScanned += int64(len(spans))
		if len(spans) < pageSize || totalScanned >= total {
			break
		}
	}
	out := make([]ExceptionGroup, 0, len(groups))
	for _, g := range groups {
		out = append(out, *g)
	}
	SortExceptionGroups(out, sortKey, order)
	page, total := PaginateExceptionGroups(out, limit, offset)
	return page, total, nil
}

func CollectGroupExceptionEvent(ctx context.Context, l spanLister, tenant, groupID string) (*ExceptionEvent, error) {
	ff := Filter{Tenant: tenant, Status: string(model.StatusError), FromMs: 0, ToMs: 4_000_000_000_000}
	for off := 0; off < 200000; off += 1000 {
		ff.Limit = 1000
		ff.Offset = off
		ff.OrderBy = "start_ms"
		ff.Desc = true
		ff.DescSet = true
		spans, total, err := l.ListSpans(ctx, ff)
		if err != nil {
			return nil, err
		}
		for _, sp := range spans {
			if sp == nil {
				continue
			}
			ev := ExceptionEventFromSpan(sp)
			if ev.GroupID == groupID {
				return ev, nil
			}
		}
		if len(spans) < 1000 || int64(off+len(spans)) >= total {
			break
		}
	}
	return nil, ErrNotFound
}

func CollectExceptionNeighbors(ctx context.Context, l spanLister, tenant, groupID string, timestamp int64, errorID string) (*ExceptionNeighbors, error) {
	// Scan the group's events in a wide window and find the nearest event
	// strictly before/after the current event. The group id is recomputed from
	// every span so no separate event table is required.
	ff := Filter{Tenant: tenant, Status: string(model.StatusError), FromMs: 0, ToMs: 4_000_000_000_000}
	type item struct {
		ts int64
		id string
	}
	var items []item
	for off := 0; off < 200000; off += 1000 {
		ff.Limit = 1000
		ff.Offset = off
		ff.OrderBy = "start_ms"
		ff.Desc = false
		ff.DescSet = true
		spans, total, err := l.ListSpans(ctx, ff)
		if err != nil {
			return nil, err
		}
		for _, sp := range spans {
			if sp == nil || sp.TraceID == "" || sp.SpanID == "" {
				continue
			}
			ev := ExceptionEventFromSpan(sp)
			if ev.GroupID != groupID {
				continue
			}
			items = append(items, item{ts: ev.TimestampMs, id: ev.ErrorID})
		}
		if len(spans) < 1000 || int64(off+len(spans)) >= total {
			break
		}
	}
	sort.SliceStable(items, func(i, j int) bool {
		if items[i].ts != items[j].ts {
			return items[i].ts < items[j].ts
		}
		return items[i].id < items[j].id
	})
	out := &ExceptionNeighbors{}
	for i, it := range items {
		if it.id == errorID || (errorID == "" && it.ts == timestamp) {
			if i > 0 {
				out.PrevErrorID = items[i-1].id
				out.PrevTimestamp = items[i-1].ts
			}
			if i+1 < len(items) {
				out.NextErrorID = items[i+1].id
				out.NextTimestamp = items[i+1].ts
			}
			break
		}
	}
	return out, nil
}

func p99Float(vals []float64) float64 {
	if len(vals) == 0 {
		return 0
	}
	sort.Float64s(vals)
	idx := int(float64(len(vals))*0.99+0.999999) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(vals) {
		idx = len(vals) - 1
	}
	return vals[idx]
}

// CollectServiceDependencies derives cross-service edges from trace spans.
func CollectServiceDependencies(ctx context.Context, l dependencyLister, f Filter, sample int) ([]DependencyEdge, error) {
	if sample <= 0 {
		sample = 300
	}
	ff := f
	ff.Limit = sample
	ff.OrderBy = "start_ms"
	ff.Desc = true
	ff.DescSet = true
	traces, _, err := l.ListTraces(ctx, ff)
	if err != nil {
		return nil, err
	}
	if len(traces) > sample {
		traces = traces[:sample]
	}
	ids := make([]string, 0, len(traces))
	for _, tr := range traces {
		ids = append(ids, tr.TraceID)
	}
	if len(ids) == 0 {
		return []DependencyEdge{}, nil
	}
	spans, err := l.SpansByTraceIDs(ctx, ids)
	if err != nil {
		return nil, err
	}
	type edgeAgg struct {
		calls  int64
		errors int64
		durs   []float64
	}
	byTrace := map[string][]*model.Span{}
	for _, sp := range spans {
		byTrace[sp.TraceID] = append(byTrace[sp.TraceID], sp)
	}
	aggs := map[string]*edgeAgg{}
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
			a := aggs[key]
			if a == nil {
				a = &edgeAgg{}
				aggs[key] = a
			}
			a.calls++
			if sp.Status == model.StatusError {
				a.errors++
			}
			a.durs = append(a.durs, float64(sp.DurationMs))
		}
	}
	out := make([]DependencyEdge, 0, len(aggs))
	for key, a := range aggs {
		parts := strings.SplitN(key, "|", 2)
		rate := 0.0
		if a.calls > 0 {
			rate = float64(a.errors) / float64(a.calls) * 100
		}
		out = append(out, DependencyEdge{
			Parent: parts[0], Child: parts[1], Kind: "call",
			Calls: a.calls, Errors: a.errors, ErrorRate: rate,
			P99Ms: p99Float(a.durs),
		})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Calls != out[j].Calls {
			return out[i].Calls > out[j].Calls
		}
		return out[i].Parent+out[i].Child < out[j].Parent+out[j].Child
	})
	return out, nil
}

// CollectServiceDependenciesFull scans all spans in the window (bounded by
// 200k spans) and derives cross-service edges. It is the fallback when the
// minute rollup has no rows yet; no 300-trace sampling is used.
func CollectServiceDependenciesFull(ctx context.Context, l spanLister, f Filter) ([]DependencyEdge, error) {
	ff := f
	ff.Normalize()
	if ff.FromMs <= 0 {
		ff.FromMs = 0
	}
	if ff.ToMs <= 0 {
		ff.ToMs = 4_000_000_000_000
	}
	type edgeAgg struct {
		calls, errors int64
		durs          []float64
	}
	aggs := map[string]*edgeAgg{}
	byTrace := map[string][]*model.Span{}
	var scanned int64
	for off := 0; off < 200000; off += 1000 {
		ff.Limit = 1000
		ff.Offset = off
		spans, total, err := l.ListSpans(ctx, ff)
		if err != nil {
			return nil, err
		}
		for _, sp := range spans {
			if sp == nil {
				continue
			}
			byTrace[sp.TraceID] = append(byTrace[sp.TraceID], sp)
		}
		scanned += int64(len(spans))
		if len(spans) < 1000 || scanned >= total {
			break
		}
	}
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
			a := aggs[key]
			if a == nil {
				a = &edgeAgg{}
				aggs[key] = a
			}
			a.calls++
			if sp.Status == model.StatusError {
				a.errors++
			}
			a.durs = append(a.durs, float64(sp.DurationMs))
		}
	}
	out := make([]DependencyEdge, 0, len(aggs))
	for key, a := range aggs {
		parts := strings.SplitN(key, "|", 2)
		rate := 0.0
		if a.calls > 0 {
			rate = float64(a.errors) / float64(a.calls) * 100
		}
		out = append(out, DependencyEdge{Parent: parts[0], Child: parts[1], Kind: "call", Calls: a.calls, Errors: a.errors, ErrorRate: rate, P99Ms: p99Float(a.durs)})
	}
	sort.SliceStable(out, func(i, j int) bool {
		if out[i].Calls != out[j].Calls {
			return out[i].Calls > out[j].Calls
		}
		return out[i].Parent+out[i].Child < out[j].Parent+out[j].Child
	})
	return out, nil
}

// CollectGroupExceptionEventAt returns the group event closest to timestamp.
func CollectGroupExceptionEventAt(ctx context.Context, l spanLister, tenant, groupID string, timestamp int64) (*ExceptionEvent, error) {
	ff := Filter{Tenant: tenant, Status: string(model.StatusError), FromMs: 0, ToMs: 4_000_000_000_000}
	var best *ExceptionEvent
	var bestDiff int64
	for off := 0; off < 200000; off += 1000 {
		ff.Limit = 1000
		ff.Offset = off
		ff.OrderBy = "start_ms"
		ff.Desc = true
		ff.DescSet = true
		spans, total, err := l.ListSpans(ctx, ff)
		if err != nil {
			return nil, err
		}
		for _, sp := range spans {
			if sp == nil {
				continue
			}
			ev := ExceptionEventFromSpan(sp)
			if ev.GroupID != groupID {
				continue
			}
			diff := ev.TimestampMs - timestamp
			if diff < 0 {
				diff = -diff
			}
			if best == nil || diff < bestDiff {
				best, bestDiff = ev, diff
			}
		}
		if len(spans) < 1000 || int64(off+len(spans)) >= total {
			break
		}
	}
	if best == nil {
		return nil, ErrNotFound
	}
	return best, nil
}
