package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/obsplatform/obs/server/internal/ingest"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"

	"github.com/obsplatform/obs/server/web"
)

func (s *Server) handleReady(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()
	if _, _, err := s.st.ListTraces(ctx, store.Filter{FromMs: 1, ToMs: 2, Limit: 1}); err != nil {
		writeErr(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ready": true})
}

func (s *Server) handleMetrics(w http.ResponseWriter, r *http.Request) {
	st := s.pipe.Stats()
	w.Header().Set("Content-Type", "text/plain; version=0.0.4")
	fmt.Fprintf(w, "# HELP obs_ingest_accepted_spans_total Accepted spans.\n")
	fmt.Fprintf(w, "# TYPE obs_ingest_accepted_spans_total counter\nobs_ingest_accepted_spans_total %d\n", st.AcceptedSpans)
	fmt.Fprintf(w, "# TYPE obs_ingest_rejected_spans_total counter\nobs_ingest_rejected_spans_total %d\n", st.RejectedSpans)
	fmt.Fprintf(w, "# TYPE obs_ingest_dropped_spans_total counter\nobs_ingest_dropped_spans_total %d\n", st.DroppedSpans)
	fmt.Fprintf(w, "# TYPE obs_ingest_queue_depth gauge\nobs_ingest_queue_depth %d\n", st.QueueDepth)
	fmt.Fprintf(w, "# TYPE obs_ingest_qps gauge\nobs_ingest_qps %f\n", st.IngestQPS)
	fmt.Fprintf(w, "# TYPE obs_ingest_flush_ms gauge\nobs_ingest_flush_ms %f\n", st.FlushLatencyMs)
	fmt.Fprintf(w, "# TYPE obs_ingest_rate_limited_total counter\nobs_ingest_rate_limited_total %d\n", st.RateLimited)
	fmt.Fprintf(w, "# TYPE obs_build_info gauge\nobs_build_info{version=%q} 1\n", s.version)
	var ms runtime.MemStats
	runtime.ReadMemStats(&ms)
	fmt.Fprintf(w, "# TYPE obs_go_heap_bytes gauge\nobs_go_heap_bytes %d\n", ms.HeapAlloc)
	fmt.Fprintf(w, "# TYPE obs_go_sys_bytes gauge\nobs_go_sys_bytes %d\n", ms.Sys)
	fmt.Fprintf(w, "# TYPE obs_go_gc_total counter\nobs_go_gc_total %d\n", ms.NumGC)
	// 进程 RSS：Go heap 之外的占用（cgo/SQLite/线程栈）只能从这里看出来。
	// 3.5GB 机器上 obs 曾 growth 到 1.5GB 被内核杀，而 go_heap 只有几十 MB，
	// 说明问题在 off-heap —— 这个指标是下次排查的唯一证据。
	if rss, err := processRSSBytes(); err == nil {
		fmt.Fprintf(w, "# TYPE obs_process_rss_bytes gauge\nobs_process_rss_bytes %d\n", rss)
	}
}

func (s *Server) handleNativeIngest(w http.ResponseWriter, r *http.Request) {
	body, err := io.ReadAll(io.LimitReader(r.Body, s.cfg.HTTP.MaxBodyBytes))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	tenant := firstNonEmpty(r.Header.Get("X-Obs-Tenant"), "default")
	env := firstNonEmpty(r.Header.Get("X-Obs-Env"), "prod")
	spans, err := ingest.ParseSpansJSON(body, tenant, env, time.Now())
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	s.applyNamespaceDefaults(r.Context(), spans)
	res := s.pipe.Enqueue(spans)
	out := map[string]any{
		"accepted":     res.Accepted + res.Spooled,
		"rejected":     res.Rejected,
		"rate_limited": res.RateLimited,
		"dropped":      res.Dropped,
	}
	if res.Retryable() {
		w.Header().Set("Retry-After", "1")
		out["retryable"] = true
		writeJSON(w, http.StatusTooManyRequests, out)
		return
	}
	writeJSON(w, 200, out)
}

func (s *Server) handleMeta(w http.ResponseWriter, r *http.Request) {
	p := userOf(r)
	costs := map[string]string{}
	for k, v := range s.costs.Snapshot() {
		costs[k] = fmt.Sprintf("%g/%g", v[0], v[1])
	}
	uiBuild := ""
	if b, err := web.FS.ReadFile("ui/build.txt"); err == nil {
		uiBuild = strings.TrimSpace(string(b))
	}
	permissions := map[string]bool{}
	for _, action := range []dashboardAction{
		metricsRead, dashboardRead, dashboardWrite, dashboardImport, dashboardExport,
		savedViewRead, savedViewWrite, savedViewShare, overlayWrite,
	} {
		ok, _ := canControl(r, action)
		permissions[string(action)] = ok
	}
	principalKind := "user"
	switch strings.ToLower(strings.TrimSpace(p.User)) {
	case "anonymous":
		principalKind = "anonymous"
	case "api", "portal", "ingest":
		principalKind = "service"
	}
	writeJSON(w, 200, map[string]any{
		"version":        s.version,
		"ui_build":       uiBuild,
		"user":           p.User,
		"role":           p.Role,
		"principal_kind": principalKind,
		"permissions":    permissions,
		"perspectives":   []string{"dev", "ops", "platform"},
		"storage":        s.cfg.Storage.Driver,
		"bus":            s.cfg.Bus.Driver,
		"role_mode":      s.cfg.Role,
		"uptime_s":       int64(time.Since(s.started).Seconds()),
		"cost_table":     costs,
		"retention": map[string]int{
			"metadata_days": s.cfg.Retention.MetadataDays,
			"content_days":  s.cfg.Retention.ContentDays,
		},
		"rollup_lag_ms": s.st.RollupLag(r.Context()),
	})
}

// handleOverview returns everything the landing dashboard needs in one call.
func (s *Server) handleOverview(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// Dashboard aggregate: memoize briefly (5s) so switching pages/tabs does not
	// re-run eight queries against a cold page cache.
	body := s.cachedResponse("overview|"+r.URL.RequestURI(), 5*time.Second, func() any {
		return s.buildOverview(r.Context(), f)
	})
	if body == nil {
		writeErr(w, 500, "overview failed")
		return
	}
	writeJSON(w, 200, body)
}

// trimPartialTail drops the trailing bucket that is still filling up.
//
// Series buckets are minute-aligned and the window end is rounded up, so the
// last point always covers a partial interval: every chart ended with a sharp
// dip and the legend reported a fraction of the real value (P50 420ms in the
// legend while the page header said 4.42s). Plotting only complete buckets is
// both honest and stable; live data shows up at most one bucket later.
func trimPartialTail(pts []model.TimePoint, stepMs, now int64) []model.TimePoint {
	if stepMs <= 0 {
		return pts
	}
	for len(pts) > 1 {
		last := pts[len(pts)-1]
		if last.TsMs+stepMs <= now {
			break
		}
		pts = pts[:len(pts)-1]
	}
	return pts
}

func (s *Server) buildOverview(ctx context.Context, f store.Filter) any {
	ov, err := s.st.Overview(ctx, f)
	if err != nil {
		return nil
	}
	step := stepFor(f.FromMs, f.ToMs)
	series, _ := s.st.Series(ctx, f, step)
	series = trimPartialTail(series, step, time.Now().UnixMilli())
	if series == nil {
		series = []model.TimePoint{}
	}
	// Model/tool breakdowns are only meaningful on spans that actually have
	// them; otherwise the "(unknown)" bucket dominates the chart.
	fModel := f
	if f.Expr == nil {
		fModel.Kind = "llm"
	}
	byModel, _ := s.st.Breakdown(ctx, fModel, "model")
	byKind, _ := s.st.Breakdown(ctx, f, "kind")
	byTool, _ := s.st.Breakdown(ctx, f, "tool")
	byStatus, _ := s.st.Breakdown(ctx, f, "status")
	byModel = dropUnknown(byModel)
	byTool = dropUnknown(byTool)
	problems, _ := s.st.Problems(ctx, store.Filter{Tenant: f.Tenant, Status: "open"})
	if problems == nil {
		problems = []store.Problem{}
	}
	if len(problems) > 5 {
		problems = problems[:5]
	}
	return map[string]any{
		"overview":  ov,
		"series":    series,
		"step_ms":   step,
		"by_model":  byModel,
		"by_kind":   byKind,
		"by_tool":   byTool,
		"by_status": byStatus,
		"problems":  problems,
	}
}

func (s *Server) handleTraces(w http.ResponseWriter, r *http.Request) {
	// 未知字段必须报错：`nope:1` 被静默忽略时，用户会以为“这个条件没有结果”。
	// 只校验显式 field:value（裸词是全文，@attr 是 span 属性，都不在字段白名单里）。
	if q := r.URL.Query().Get("query"); q != "" {
		if err := checkTraceFilterFields(q); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	f.Normalize()
	hasMore := false
	f.HasMore = &hasMore
	items, total, err := s.st.ListTraces(r.Context(), f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	resp := map[string]any{"traces": items, "total": total, "limit": f.Limit, "offset": f.Offset}
	if hasMore && len(items) > 0 {
		last := items[len(items)-1]
		resp["next_cursor"] = store.EncodeCursor(last.StartMs, last.TraceID)
	}
	writeJSON(w, 200, resp)
}

func (s *Server) handleTraceDetail(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		id = r.PathValue("traceId")
	}
	tenant := r.URL.Query().Get("tenant")
	d, err := s.st.GetTrace(r.Context(), tenant, id)
	if err == store.ErrNotFound {
		writeErr(w, 404, "trace not found")
		return
	}
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, d)
}

func (s *Server) handleSpans(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	hasMore := false
	f.HasMore = &hasMore
	items, total, err := s.st.ListSpans(r.Context(), f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if items == nil {
		items = []*model.Span{}
	}
	resp := map[string]any{"spans": items, "total": total}
	if hasMore && len(items) > 0 {
		last := items[len(items)-1]
		resp["next_cursor"] = store.EncodeCursor(last.StartMs, last.SpanID)
	}
	writeJSON(w, 200, resp)
}

func (s *Server) handleSeries(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	step := stepFor(f.FromMs, f.ToMs)
	if v := r.URL.Query().Get("step_ms"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 60_000 || n > 24*3600_000 {
			writeErr(w, 400, "step_ms 必须是 60000 到 86400000 之间的整数（毫秒）")
			return
		}
		step = n
	}
	body := s.cachedResponse("series|"+r.URL.RequestURI(), 5*time.Second, func() any {
		// A transient SQLITE_BUSY (checkpoint during heavy ingest) used to paint
		// every chart red with a 500; retry once, then degrade to an empty
		// series so the page still renders.
		for attempt := 0; attempt < 2; attempt++ {
			var pts []model.TimePoint
			var err error
			if r.URL.Query().Get("scope") == "trace" {
				// 服务页的 RED 图要按链路口径，和 KPI 一致
				if ts, ok := s.st.(interface {
					SeriesTraces(context.Context, store.Filter, int64) ([]model.TimePoint, error)
				}); ok {
					pts, err = ts.SeriesTraces(r.Context(), f, step)
				} else {
					pts, err = s.st.Series(r.Context(), f, step)
				}
			} else {
				pts, err = s.st.Series(r.Context(), f, step)
			}
			if err == nil {
				pts = trimPartialTail(pts, step, time.Now().UnixMilli())
				if pts == nil {
					pts = []model.TimePoint{}
				}
				return pts
			}
			if attempt == 0 {
				time.Sleep(120 * time.Millisecond)
				continue
			}
			log.Printf("series query failed: %v", err)
		}
		return []model.TimePoint{}
	})
	if body == nil {
		writeErr(w, 500, "series failed")
		return
	}
	writeJSON(w, 200, map[string]any{"series": body, "step_ms": step})
}

func (s *Server) handleBreakdown(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	field := r.URL.Query().Get("field")
	if field == "" {
		field = "model"
	}
	var breakdownErr error
	body := s.cachedResponse("breakdown|"+r.URL.RequestURI(), 5*time.Second, func() any {
		var rows []model.BreakdownRow
		var err error
		if r.URL.Query().Get("scope") == "trace" {
			rows, err = s.st.TracesBreakdown(r.Context(), f, field, 200)
		} else {
			rows, err = s.st.Breakdown(r.Context(), f, field)
		}
		if err != nil {
			// 把真实原因带出去：之前统一返回 "breakdown failed"，
			// 「trace 维度不支持 model」这种可修的错误看起来像服务端挂了。
			breakdownErr = err
			return nil
		}
		return rows
	})
	if body == nil {
		if breakdownErr != nil {
			writeErr(w, 400, "分类统计不支持该维度："+breakdownErr.Error())
			return
		}
		writeErr(w, 400, "breakdown failed")
		return
	}
	writeJSON(w, 200, map[string]any{"field": field, "rows": body})
}

// handleTraceDistribution serves the latency histogram of the trace explorer:
// Datadog-style log-scale duration buckets that can be brushed to filter.
func (s *Server) handleTraceDistribution(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	body := s.cachedResponse("dist|"+r.URL.RequestURI(), 5*time.Second, func() any {
		// Same treatment as /series: a transient backend error (concurrent
		// queries on a small node) used to paint the histogram red. Retry once.
		for attempt := 0; attempt < 2; attempt++ {
			buckets, err := s.st.TraceDistribution(r.Context(), f)
			if err == nil {
				return buckets
			}
			if attempt == 0 {
				time.Sleep(120 * time.Millisecond)
				continue
			}
			log.Printf("distribution query failed: %v", err)
		}
		return nil
	})
	if body == nil {
		writeErr(w, 500, "distribution failed")
		return
	}
	writeJSON(w, 200, map[string]any{"buckets": body})
}

func (s *Server) handleFacets(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if r.URL.Query().Get("scope") == "trace" {
		// 链路列表一行 = 一条链路：分面数字必须是“点进去能看到多少行”。
		// span 口径会把一次调用数 3 遍（agent/llm/tool 各一个 span）。
		fields, err := traceFacetFieldsFromQuery(r.URL.Query().Get("fields"))
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		fs, err := s.st.TracesFacetsFields(r.Context(), f, fields)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"facets": fs, "scope": "trace"})
		return
	}
	// Each facet is computed with its own dimension unfiltered, otherwise a
	// query like `status:error` would collapse the status facet to one value.
	m := newFacetMatrix(r.Context(), s.st, f)
	writeJSON(w, 200, map[string]any{"facets": m})
}

func (s *Server) handleSessions(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// 会话筛选参数（均可选）：user / q / min_turns / min_cost / has_error /
	// min_duration_ms。它们作用在会话聚合行上，返回结构与 total 不变。
	if err := sessionFilterFromQuery(r, &f); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	items, total, err := s.st.ListSessions(r.Context(), f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if items == nil {
		// 空窗口返回 [] 而不是 null：前端 sessions.map() 拿到 null 直接崩。
		items = []model.Session{}
	}
	writeJSON(w, 200, map[string]any{"sessions": items, "total": total})
}

// sessionFilterFromQuery reads the session-level filters the list UI exposes (and
// that scripts drive directly). Numbers must parse and flags must be 0/1: a
// typo'd value silently listing everything would look like a broken filter.
func sessionFilterFromQuery(r *http.Request, f *store.Filter) error {
	qs := r.URL.Query()
	if v := strings.TrimSpace(qs.Get("user")); v != "" {
		f.UserID = v
	}
	if v := strings.TrimSpace(qs.Get("q")); v != "" {
		f.SessionText = v
	}
	if v := qs.Get("min_turns"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 0 {
			return fmt.Errorf("min_turns 必须是非负整数")
		}
		f.MinTurns = n
	}
	if v := qs.Get("min_cost"); v != "" {
		x, err := strconv.ParseFloat(v, 64)
		if err != nil || x < 0 {
			return fmt.Errorf("min_cost 必须是非负数")
		}
		f.MinCost = x
	}
	if v := qs.Get("min_duration_ms"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n < 0 {
			return fmt.Errorf("min_duration_ms 必须是非负整数")
		}
		f.MinDurationMs = n
	}
	if v := qs.Get("has_error"); v != "" {
		switch v {
		case "1", "true":
			f.HasError = true
		case "0", "false":
			f.HasError = false
		default:
			return fmt.Errorf("has_error 只能是 0 或 1")
		}
	}
	return nil
}

func (s *Server) handleSessionDetail(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		id = r.PathValue("traceId")
	}
	tenant := r.URL.Query().Get("tenant")
	if tenant == "" {
		tenant = "default"
	}
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	f.Tenant = tenant
	traces, err := s.st.SessionTraces(r.Context(), tenant, id, f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	// 每轮的评估分数：LLMObs 的会话视图要能看出“哪一轮被评估器判失败”，
	// 而不是只给一条链路列表。
	scores := map[string][]store.EvalScore{}
	if ids := traceIDs(traces, 200); len(ids) > 0 {
		if rows, err := s.st.ScoresForTraces(r.Context(), ids); err == nil {
			for _, sc := range rows {
				scores[sc.TraceID] = append(scores[sc.TraceID], sc)
			}
		}
	}
	// 每轮的输入/输出预览：会话“对话视图”（Langfuse SessionMessages 的等价）依赖它。
	// 用 traces 的 id 列表反查 LLM span（两个后端都支持 TraceIDs 过滤），避免 N+1 次
	// /traces/{id} 请求。输入取最早一条有输入的 llm span、输出取最晚一条有输出的 llm span：
	// 一条链路里常有「主模型调用（带用户问题）+ 收尾/改写调用（带最终回答）」，只取第一条会让
	// 对话视图显示「答 —」。
	previews := map[string]map[string]string{}
	if ids := traceIDs(traces, 200); len(ids) > 0 {
		pf := f
		pf.Tenant = tenant
		pf.TraceIDs = ids
		pf.Kind = "llm"
		pf.Limit = 1000
		if spans, _, err := s.st.ListSpans(r.Context(), pf); err == nil {
			type pv struct {
				in, out       string
				inMs, outMs   int64
				hasIn, hasOut bool
			}
			acc := map[string]*pv{}
			for _, sp := range spans {
				p := acc[sp.TraceID]
				if p == nil {
					p = &pv{}
					acc[sp.TraceID] = p
				}
				// 按 start_ms 取最早非空输入 / 最晚非空输出（不依赖 ListSpans 的排序方向：
				// 调用方带 desc 时 ListSpans 会倒序返回）。
				if strings.TrimSpace(sp.InputPreview) != "" && (!p.hasIn || sp.StartMs < p.inMs) {
					p.in, p.inMs, p.hasIn = sp.InputPreview, sp.StartMs, true
				}
				if strings.TrimSpace(sp.OutputPreview) != "" && (!p.hasOut || sp.StartMs >= p.outMs) {
					p.out, p.outMs, p.hasOut = sp.OutputPreview, sp.StartMs, true
				}
			}
			for id, p := range acc {
				if p.hasIn || p.hasOut {
					previews[id] = map[string]string{"in": p.in, "out": p.out}
				}
			}
		}
	}
	writeJSON(w, 200, map[string]any{"session_id": id, "traces": traces, "scores": scores, "previews": previews})
}

func traceIDs(traces []model.TraceSummary, limit int) []string {
	if len(traces) > limit {
		traces = traces[:limit]
	}
	out := make([]string, 0, len(traces))
	for _, t := range traces {
		out = append(out, t.TraceID)
	}
	return out
}

func (s *Server) handleProblems(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// Problems 表只有 tenant/status/service/时间/文本这几列：其它维度（env/namespace/
	// agent/team/model/kind/...）无法作用到 SQL 上。与其静默返回全量、让用户以为
	// 过滤生效（B-08），不如显式 400 告诉调用方这些条件不支持。
	// 全局命名空间下拉会把 namespace 自动附带到每个请求上；problems 表没有该列，
	// 自动附带时静默忽略（并在响应里标 scope_ignored），只有显式 query/field 写了
	// 不可应用的维度才 400，避免静默丢弃用户明确输入的过滤条件。
	scopeIgnored := f.Namespace != "" && r.URL.Query().Get("namespace") != ""
	f.Namespace = ""
	if bad := unsupportedProblemFilter(f); bad != "" {
		writeErr(w, 400, "problems 不支持按 "+bad+" 过滤（可选：tenant / status / service / from / to / q / query 文本）")
		return
	}
	status := r.URL.Query().Get("status")
	if status != "" && status != "open" && status != "ignored" && status != "closed" {
		writeErr(w, 400, "status 只能是 open/ignored/closed 或不传")
		return
	}
	f.Status = status
	items, err := s.st.Problems(r.Context(), f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if items == nil {
		items = []store.Problem{}
	}
	resp := map[string]any{"problems": items}
	if scopeIgnored {
		resp["scope_ignored"] = []string{"namespace"}
	}
	writeJSON(w, 200, resp)
}

// unsupportedProblemFilter 返回第一个 problems 表无法应用的过滤维度名（空串表示都可应用）。
func unsupportedProblemFilter(f store.Filter) string {
	switch {
	case f.Env != "":
		return "env"
	case f.Namespace != "":
		return "namespace"
	case f.Agent != "":
		return "agent"
	case f.Team != "":
		return "team"
	case f.Model != "":
		return "model"
	case f.Kind != "":
		return "kind"
	case f.Tool != "":
		return "tool"
	case f.UserID != "":
		return "user"
	case f.Session != "":
		return "session"
	case f.MinDurationMs > 0 || f.MaxDurationMs > 0:
		return "duration"
	case f.MinCost > 0:
		return "cost"
	case f.MinTokens > 0:
		return "tokens"
	case len(f.In) > 0 || len(f.Exclude) > 0:
		return "in/exclude"
	}
	return ""
}

// handleIgnoreProblem snoozes an issue (Datadog "Ignore for…"): the issue stays
// visible but is filtered out of the default view until the window expires.
func (s *Server) handleIgnoreProblem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		id = r.PathValue("traceId")
	}
	var body struct {
		Minutes int    `json:"minutes"`
		Reason  string `json:"reason"`
		Until   int64  `json:"until_ms"`
	}
	_ = decodeJSON(r, &body)
	until := body.Until
	if until == 0 {
		m := body.Minutes
		if m <= 0 {
			m = 60
		}
		until = time.Now().UnixMilli() + int64(m)*60_000
	}
	if err := s.st.SetProblemStatus(r.Context(), id, "ignored", time.Now().UnixMilli()); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if err := s.st.SetProblemIgnore(r.Context(), id, until, body.Reason); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	_ = s.st.AppendProblemEvent(r.Context(), id, store.ProblemEvent{
		TsMs: time.Now().UnixMilli(), Kind: "annotation", Actor: userOf(r).User,
		Message: fmt.Sprintf("忽略到 %s：%s", time.UnixMilli(until).Format("01-02 15:04"), body.Reason),
	})
	writeJSON(w, 200, map[string]any{"ok": true, "until_ms": until})
}

// handleAssignProblem sets the issue owner (Datadog triage assignee).
func (s *Server) handleAssignProblem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		id = r.PathValue("traceId")
	}
	var body struct {
		Assignee string `json:"assignee"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.st.SetProblemAssignee(r.Context(), id, body.Assignee); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	_ = s.st.AppendProblemEvent(r.Context(), id, store.ProblemEvent{
		TsMs: time.Now().UnixMilli(), Kind: "annotation", Actor: userOf(r).User,
		Message: "指派给 " + body.Assignee,
	})
	writeJSON(w, 200, map[string]any{"ok": true})
}

func (s *Server) handleAckProblem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		id = r.PathValue("traceId")
	}
	now := time.Now().UnixMilli()
	if err := s.st.SetProblemStatus(r.Context(), id, "ack", now); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	_ = s.st.AppendProblemEvent(r.Context(), id, store.ProblemEvent{
		TsMs: now, Kind: "annotation", Actor: userOf(r).User, Message: "标记为已确认",
	})
	writeJSON(w, 200, map[string]any{"ok": true})
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

// newFacetMatrix computes each facet dimension with its own filter removed.
func newFacetMatrix(ctx context.Context, st store.Store, f store.Filter) []store.Facet {
	type dim struct {
		name  string
		clear func(*store.Filter)
	}
	dims := []dim{
		{"status", func(x *store.Filter) {
			x.Status = ""
			delete(x.Exclude, "status")
			x.Expr = store.ExprWithout(x.Expr, "status")
		}},
		{"kind", func(x *store.Filter) {
			x.Kind = ""
			delete(x.Exclude, "kind")
			x.Expr = store.ExprWithout(x.Expr, "kind")
		}},
		{"model", func(x *store.Filter) {
			x.Model = ""
			delete(x.Exclude, "model")
			x.Expr = store.ExprWithout(x.Expr, "model")
		}},
		{"tool", func(x *store.Filter) {
			x.Tool = ""
			delete(x.Exclude, "tool")
			x.Expr = store.ExprWithout(x.Expr, "tool")
		}},
		{"service", func(x *store.Filter) {
			x.Service = ""
			delete(x.Exclude, "service")
			x.Expr = store.ExprWithout(x.Expr, "service")
		}},
		{"env", func(x *store.Filter) { x.Env = ""; delete(x.Exclude, "env"); x.Expr = store.ExprWithout(x.Expr, "env") }},
		{"agent", func(x *store.Filter) {
			x.Agent = ""
			delete(x.Exclude, "agent")
			x.Expr = store.ExprWithout(x.Expr, "agent")
		}},
	}
	// 带查询时只算 3 个关键维度、并把窗口压到 1 小时：否则每个维度都要扫几百万行，
	// 一次请求 20s+，前端必然超时。计数会随之变化，这正是分面要回答的问题。
	// 注意：分面目前恒按窗口全量计算（7 维并行）。带 query 时仍会走同一路径，
	// 百万级 span 下需 10–20s，超过前端查询预算；因此前端不传 query（见 known-issues.md）。
	out := make([]store.Facet, len(dims))
	var wg sync.WaitGroup
	for i, d := range dims {
		wg.Add(1)
		go func(i int, d dim) {
			defer wg.Done()
			ff := f
			if len(f.Exclude) > 0 {
				cp := make(map[string][]string, len(f.Exclude))
				for k, v := range f.Exclude {
					cp[k] = v
				}
				ff.Exclude = cp
			}
			d.clear(&ff)
			fa, err := st.Facet(ctx, ff, d.name)
			if err != nil {
				return
			}
			out[i] = fa
		}(i, d)
	}
	wg.Wait()
	res := make([]store.Facet, 0, len(dims))
	for _, fa := range out {
		if len(fa.Items) > 0 {
			res = append(res, fa)
		}
	}
	return res
}

// dropUnknown removes the synthetic empty bucket from breakdown results.
func dropUnknown(rows []model.BreakdownRow) []model.BreakdownRow {
	out := rows[:0]
	for _, r := range rows {
		if r.Key == "(unknown)" || r.Key == "(none)" || r.Key == "" {
			continue
		}
		out = append(out, r)
	}
	return out
}

func pct(a, b int64) float64 {
	if b == 0 {
		return 0
	}
	return float64(a) / float64(b) * 100
}

func max64(a, b int64) int64 {
	if a > b {
		return a
	}
	return b
}

func truncate(s string, n int) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// handleCommentProblem adds an annotation (a comment) to the problem timeline,
// the way Dynatrace lets responders annotate an incident.
func (s *Server) handleCommentProblem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		id = r.PathValue("traceId")
	}
	var body struct {
		Text string `json:"text"`
	}
	if err := json.NewDecoder(r.Body).Decode(&body); err != nil || strings.TrimSpace(body.Text) == "" {
		writeErr(w, 400, "text is required")
		return
	}
	ev := store.ProblemEvent{TsMs: time.Now().UnixMilli(), Kind: "annotation",
		Actor: userOf(r).User, Message: strings.TrimSpace(body.Text)}
	if err := s.st.AppendProblemEvent(r.Context(), id, ev); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true, "event": ev})
}

// handleCloseProblem closes a problem with an optional resolution comment.
func (s *Server) handleCloseProblem(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		id = r.PathValue("traceId")
	}
	var body struct {
		Comment string `json:"comment"`
	}
	_ = json.NewDecoder(r.Body).Decode(&body)
	now := time.Now().UnixMilli()
	if err := s.st.SetProblemStatus(r.Context(), id, "closed", now); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	msg := "手动关闭"
	if c := strings.TrimSpace(body.Comment); c != "" {
		msg = "手动关闭：" + c
	}
	_ = s.st.AppendProblemEvent(r.Context(), id, store.ProblemEvent{
		TsMs: now, Kind: "recovery", Actor: userOf(r).User, Message: msg})
	writeJSON(w, 200, map[string]any{"ok": true})
}

// processRSSBytes 读 /proc/self/statm 的第二个字段（resident pages）换算成字节。
// Linux-only；读不到时返回错误，调用方跳过该指标（不影响 /metrics 的其余内容）。
func processRSSBytes() (uint64, error) {
	data, err := os.ReadFile("/proc/self/statm")
	if err != nil {
		return 0, err
	}
	fields := strings.Fields(string(data))
	if len(fields) < 2 {
		return 0, fmt.Errorf("statm 字段不足：%q", data)
	}
	pages, err := strconv.ParseUint(fields[1], 10, 64)
	if err != nil {
		return 0, err
	}
	return pages * uint64(os.Getpagesize()), nil
}
