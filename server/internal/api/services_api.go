package api

import (
	"context"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"
)

// ---------------------------------------------------------------------------
// 服务页（SigNoz 的 Service Overview / DB Call / External 三个 tab）
// ---------------------------------------------------------------------------
//
//	GET /api/v1/services/{name}/metrics?from=&to=&apdex_t_ms=
//	→ {name, window:{from,to}, rps, error_rate_pct, p50_ms, p90_ms, p99_ms,
//	   apdex, apdex_t_ms, total}
//
//	GET /api/v1/services/{name}/calls?from=&to=&kind=external|db
//	→ {kind, rows:[{target, count, error_rate_pct, p99_ms, p50_ms}], total}
//
// 两个接口都只读我们自己的 traces 存储（traces / spans 明细），不经过 Prometheus，
// 也不要求 SDK 先上报 span metrics：SigNoz 那套 signoz_latency_* / signoz_db_latency_*
// 需要额外的 span-metrics connector，我们直接从链路明细算，接入即有数。
//
// 与统一查询（POST /api/v1/query）的分工：服务页要的是"一个服务 + 一个固定口径"的
// 现成卡片，页面不该为了画 6 个数字拼 6 次查询；统一查询负责任意分组/过滤的探索。
// 口径必须一致，所以两者复用同一批常量与最近秩分位数（traceNearestRank、
// traceScanPageSize、traceScanMaxRows），不各自发明一套。

const (
	// serviceApdexDefaultTMs 是 SigNoz 的默认 Apdex 阈值 T=500ms（前端
	// ApDexApplication 设置页可改；这里用请求参数覆盖，不引入 settings 表）。
	serviceApdexDefaultTMs = 500.0
	// serviceCallScanPageSize 是 spans 分页大小：store 的 ListSpans 上限是 5000。
	serviceCallScanPageSize = 5000
	// serviceCallScanMaxRows 是一次 calls 聚合能扫的 span 上限，与链路聚合同一个量级。
	// 超了明确 400 让调用方缩小窗口，绝不静默截断（少掉的那个 target 没人看得出来）。
	serviceCallScanMaxRows = 200_000
	// serviceCallUnknownTarget 是 db.system 缺失时的归并值：db 调用必须留在结果里
	// （丢掉等于屏幕上的调用数比真实少），但也不能猜一个具体数据库。
	serviceCallUnknownTarget = "unknown"
)

const (
	serviceCallKindExternal = "external"
	serviceCallKindDB       = "db"
)

// serviceCallKinds 是 calls 支持的 kind，顺序即错误提示里的顺序。
var serviceCallKinds = []string{serviceCallKindExternal, serviceCallKindDB}

// serviceWindow 是响应里回显的时间窗（ms epoch，含 from、含 to）。
type serviceWindow struct {
	From int64 `json:"from"`
	To   int64 `json:"to"`
}

// serviceMetricsResponse 是服务概览的响应：字段名对齐 SigNoz Service Overview 的
// 那几张卡（rps / error% / p50 / p90 / p99 / apdex）。
type serviceMetricsResponse struct {
	Name         string        `json:"name"`
	Window       serviceWindow `json:"window"`
	RPS          float64       `json:"rps"`
	ErrorRatePct float64       `json:"error_rate_pct"`
	P50Ms        float64       `json:"p50_ms"`
	P90Ms        float64       `json:"p90_ms"`
	P99Ms        float64       `json:"p99_ms"`
	Apdex        float64       `json:"apdex"`
	ApdexTMs     float64       `json:"apdex_t_ms"`
	Total        int64         `json:"total"`
	Errors       int64         `json:"errors"`
	// Overview aggregates: RED time series, dependencies, cost/token/LLM totals and warnings.
	Series       []serviceOverviewSeriesPoint `json:"series"`
	Dependencies []serviceOverviewDependency  `json:"dependencies"`
	CostUSD      float64                      `json:"cost_usd"`
	Tokens       int64                        `json:"tokens"`
	TokensIn     int64                        `json:"tokens_in"`
	TokensOut    int64                        `json:"tokens_out"`
	LLMCalls     int64                        `json:"llm_calls"`
	Warnings     []string                     `json:"warnings"`
}

type serviceOverviewSeriesPoint struct {
	TsMs   int64   `json:"ts_ms"`
	Count  int64   `json:"count"`
	Errors int64   `json:"errors"`
	P50Ms  float64 `json:"p50_ms"`
	P95Ms  float64 `json:"p95_ms"`
	P99Ms  float64 `json:"p99_ms"`
}

type serviceOverviewDependency struct {
	Direction string  `json:"direction"` // upstream|downstream
	Service   string  `json:"service"`
	Count     int64   `json:"count"`
	Errors    int64   `json:"errors"`
	ErrorRate float64 `json:"error_rate"`
	P99Ms     float64 `json:"p99_ms"`
}

// serviceCallRow 是一个调用目标在窗口内的汇总。
// target：external 是 peer.service/rpc.service/net.peer.name 的第一个非空值，
// db 是 db.system（缺失时为 "unknown"）。
type serviceCallRow struct {
	Target       string  `json:"target"`
	Count        int64   `json:"count"`
	ErrorRatePct float64 `json:"error_rate_pct"`
	P99Ms        float64 `json:"p99_ms"`
	P50Ms        float64 `json:"p50_ms"`
}

type serviceCallsResponse struct {
	Kind  string           `json:"kind"`
	Rows  []serviceCallRow `json:"rows"`
	Total int64            `json:"total"`
}

// handleServiceMetrics 返回一个服务的概览指标。
//
// 请求窗口用项目统一的 parseRange（支持 from=1h / RFC3339 / epoch ms），非法窗口是
// 400；服务名下没有任何链路是 404；服务存在但窗口内没有请求是 200 + 全 0 —— 这三种
// 情况在页面上含义完全不同，不能混成一个空响应。
func (s *Server) handleServiceMetrics(w http.ResponseWriter, r *http.Request) {
	if s.st == nil {
		writeErr(w, http.StatusServiceUnavailable, "服务指标不可用：进程内没有 traces 存储")
		return
	}
	name := strings.TrimSpace(r.PathValue("name"))
	if name == "" {
		writeErr(w, http.StatusBadRequest, "服务名不能为空：GET /api/v1/services/{name}/metrics")
		return
	}
	from, to, err := parseRange(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "时间窗非法：to 必须大于 from（from/to 支持 epoch 毫秒、RFC3339 或 1h/30m 这类相对窗口）")
		return
	}
	namespace := strings.TrimSpace(r.URL.Query().Get("namespace"))
	tMs, err := serviceApdexT(r.URL.Query().Get("apdex_t_ms"))
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	ctx := r.Context()
	exists, err := s.serviceExists(ctx, name)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "服务查询失败："+err.Error())
		return
	}
	if !exists {
		writeErr(w, http.StatusNotFound, "服务不存在："+name+"（该服务名下没有任何链路；服务清单见 /api/v1/services）")
		return
	}
	scan, err := s.scanServiceTraces(ctx, name, from, to, namespace, r)
	if err != nil {
		writeTracesErr(w, err)
		return
	}
	resp := serviceMetricsResponse{
		Name:     name,
		Window:   serviceWindow{From: from, To: to},
		ApdexTMs: tMs,
		Total:    scan.requests,
		P50Ms:    traceNearestRank(scan.durs, 50),
		P90Ms:    traceNearestRank(scan.durs, 90),
		P99Ms:    traceNearestRank(scan.durs, 99),
		Apdex:    serviceApdex(scan.durs, tMs),
	}
	if win := to - from; win > 0 {
		resp.RPS = float64(scan.requests) / (float64(win) / 1000)
	}
	if scan.requests > 0 {
		resp.ErrorRatePct = float64(scan.errors) / float64(scan.requests) * 100
	}
	if len(resp.Warnings) == 0 {
		resp.Warnings = []string{}
	}
	resp.Errors = scan.errors
	resp.CostUSD = scan.costUSD
	resp.TokensIn = scan.tokensIn
	resp.TokensOut = scan.tokensOut
	resp.Tokens = scan.tokensIn + scan.tokensOut
	resp.LLMCalls = scan.llmCalls
	resp.Series = make([]serviceOverviewSeriesPoint, 0, len(scan.series))
	keys := make([]int64, 0, len(scan.series))
	for k := range scan.series {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i] < keys[j] })
	for _, k := range keys {
		durs := append([]int64(nil), scan.series[k]...)
		resp.Series = append(resp.Series, serviceOverviewSeriesPoint{
			TsMs: k, Count: int64(len(durs)), Errors: scan.seriesErr[k],
			P50Ms: traceNearestRank(durs, 50), P95Ms: traceNearestRank(durs, 95), P99Ms: traceNearestRank(durs, 99),
		})
	}
	// Dependencies from the same APM dependency rollup/full collector.
	df := store.Filter{FromMs: from, ToMs: to, Namespace: namespace, Service: name, Limit: 50000}
	type depMeta interface {
		ServiceDependenciesWithMeta(ctx context.Context, f store.Filter, sample int) ([]store.DependencyEdge, bool, error)
	}
	var deps []store.DependencyEdge
	degraded := false
	if m, ok := s.st.(depMeta); ok {
		deps, degraded, err = m.ServiceDependenciesWithMeta(ctx, df, 300)
	} else if as, ok := s.st.(store.APMStore); ok {
		deps, err = as.ServiceDependencies(ctx, df, 300)
		degraded = true
	}
	if err != nil {
		resp.Warnings = append(resp.Warnings, "依赖查询失败："+err.Error())
	} else if degraded {
		resp.Warnings = append(resp.Warnings, "依赖数据使用全窗口 span 扫描（dependency rollup 暂无数据）")
	}
	resp.Dependencies = []serviceOverviewDependency{}
	for _, d := range deps {
		switch {
		case d.Parent == name:
			resp.Dependencies = append(resp.Dependencies, serviceOverviewDependency{Direction: "downstream", Service: d.Child, Count: d.Calls, Errors: d.Errors, ErrorRate: d.ErrorRate, P99Ms: d.P99Ms})
		case d.Child == name:
			resp.Dependencies = append(resp.Dependencies, serviceOverviewDependency{Direction: "upstream", Service: d.Parent, Count: d.Calls, Errors: d.Errors, ErrorRate: d.ErrorRate, P99Ms: d.P99Ms})
		}
	}
	sort.Slice(resp.Dependencies, func(i, j int) bool { return resp.Dependencies[i].Count > resp.Dependencies[j].Count })
	writeJSON(w, http.StatusOK, resp)
}

// handleServiceCalls 返回一个服务的出站调用（external / db 两个 tab）按 target 的汇总。
//
// 没有任何匹配时 rows 是 []（不是 null）：页面上"这个服务没有 DB 调用"必须能显示成
// 空表，而不是渲染报错。服务名也不单独判定存在与否（不存在的服务同样是空表）：本接口
// 回答的是"这个服务有没有出站调用"，与 metrics 的 404（服务不存在）是不同的问题。
func (s *Server) handleServiceCalls(w http.ResponseWriter, r *http.Request) {
	if s.st == nil {
		writeErr(w, http.StatusServiceUnavailable, "服务调用不可用：进程内没有 traces 存储")
		return
	}
	name := strings.TrimSpace(r.PathValue("name"))
	if name == "" {
		writeErr(w, http.StatusBadRequest, "服务名不能为空：GET /api/v1/services/{name}/calls")
		return
	}
	rawKind := r.URL.Query().Get("kind")
	kind := strings.ToLower(strings.TrimSpace(rawKind))
	if kind != serviceCallKindExternal && kind != serviceCallKindDB {
		writeErr(w, http.StatusBadRequest,
			"kind 不支持 "+strconv.Quote(rawKind)+"；可选："+strings.Join(serviceCallKinds, " "))
		return
	}
	from, to, err := parseRange(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "时间窗非法：to 必须大于 from（from/to 支持 epoch 毫秒、RFC3339 或 1h/30m 这类相对窗口）")
		return
	}
	namespace := strings.TrimSpace(r.URL.Query().Get("namespace"))
	rows, total, err := s.collectServiceCalls(r.Context(), name, from, to, kind, namespace, r)
	if err != nil {
		writeTracesErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, serviceCallsResponse{Kind: kind, Rows: rows, Total: total})
}

// serviceApdexT 解析 apdex_t_ms（缺省 500ms，必须 > 0）。
func serviceApdexT(raw string) (float64, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return serviceApdexDefaultTMs, nil
	}
	v, err := strconv.ParseFloat(raw, 64)
	if err != nil || v <= 0 {
		return 0, traceBadRequest("apdex_t_ms 必须是大于 0 的数字（单位毫秒，缺省 %g）", serviceApdexDefaultTMs)
	}
	return v, nil
}

// serviceApdex 按 SigNoz 的口径算 Apdex（阈值 T，单位毫秒）：
//
//	satisfied  = duration <= T
//	tolerating = T < duration <= 4T
//	apdex      = (satisfied + tolerating/2) / total
//
// 手算例子（T=500ms，4T=2000ms，4 条链路耗时 200/500/900/2400ms）：
//
//	satisfied  = 200, 500        → 2
//	tolerating = 900             → 1（900 <= 2000）
//	frustrated = 2400            → 1（2400 > 2000）
//	apdex      = (2 + 1/2) / 4 = 0.625
//
// 窗口内没有请求时返回 0：没有数据不等于"满分"，返回 1 会让一个刚上线的服务在概览上
// 看起来完美。
func serviceApdex(durs []int64, tMs float64) float64 {
	if len(durs) == 0 || tMs <= 0 {
		return 0
	}
	tolerance := 4 * tMs
	var satisfied, tolerating int64
	for _, d := range durs {
		switch {
		case float64(d) <= tMs:
			satisfied++
		case float64(d) <= tolerance:
			tolerating++
		}
	}
	return (float64(satisfied) + float64(tolerating)/2) / float64(len(durs))
}

// serviceExists 判定服务是否存在：按**全量历史**查一条链路。
// 存在性不能只看窗口：窗口内没有请求是正常现象（200 + 零值），和"服务名拼错"（404）
// 是两件事。
func (s *Server) serviceExists(ctx context.Context, name string) (bool, error) {
	f := store.Filter{Service: name, FromMs: 1, ToMs: time.Now().UnixMilli() + time.Minute.Milliseconds(), Limit: 1}
	_, total, err := s.st.ListTraces(ctx, f)
	if err != nil {
		return false, err
	}
	return total > 0, nil
}

// serviceTraceScan 是一个服务在窗口内的链路分布（请求数 / 错误数 / 耗时全集）。
type serviceTraceScan struct {
	durs      []int64
	requests  int64
	errors    int64
	costUSD   float64
	tokensIn  int64
	tokensOut int64
	llmCalls  int64
	stepMs    int64
	series    map[int64][]int64
	seriesErr map[int64]int64
}

// serviceFilter 构造服务页扫描用的 store.Filter：把前端已经传上来的全局
// 维度（namespace 查询参数 + query DSL 里的其它条件）真正落到存储查询里，
// 不能只按 service 名扫。namespace 为空表示不按命名空间收窄。
func serviceFilter(r *http.Request, service string, fromMs, toMs int64, namespace string, offset, limit int) (store.Filter, error) {
	f := store.Filter{Service: service, Namespace: namespace, FromMs: fromMs, ToMs: toMs, Limit: limit, Offset: offset}
	if r != nil {
		q := strings.TrimSpace(r.URL.Query().Get("query"))
		if q != "" {
			parsed, err := query.Parse(q, store.Filter{FromMs: fromMs, ToMs: toMs})
			if err != nil {
				return f, traceBadRequest("query 无法解析：%s", err.Error())
			}
			parsed.FromMs, parsed.ToMs = fromMs, toMs
			if parsed.Service == "" {
				parsed.Service = service
			}
			if parsed.Namespace == "" {
				parsed.Namespace = namespace
			}
			parsed.Limit, parsed.Offset = limit, offset
			return parsed, nil
		}
	}
	return f, nil
}

// scanServiceTraces 分页扫窗口内该服务的链路明细。
// 以链路（trace）为单位：服务页的 RED 指标是"请求级"，被 span 摊薄会让同一个服务在
// 列表和概览上给出两个错误率（store.TracesBreakdown 的注释里同样约束）。
func (s *Server) scanServiceTraces(ctx context.Context, name string, fromMs, toMs int64, namespace string, r *http.Request) (serviceTraceScan, error) {
	var out serviceTraceScan
	for offset := 0; ; offset += traceScanPageSize {
		f, ferr := serviceFilter(r, name, fromMs, toMs, namespace, offset, traceScanPageSize)
		if ferr != nil {
			return out, ferr
		}
		rows, total, err := s.st.ListTraces(ctx, f)
		if err != nil {
			return out, err
		}
		if offset == 0 && total > traceScanMaxRows {
			return out, traceBadRequest("服务 %s 在窗口内命中 %d 条链路，超过单次聚合上限 %d：请缩小时间窗",
				name, total, traceScanMaxRows)
		}
		if out.stepMs <= 0 {
			win := toMs - fromMs
			switch {
			case win <= 3600_000:
				out.stepMs = 60_000
			case win <= 6*3600_000:
				out.stepMs = 5 * 60_000
			case win <= 24*3600_000:
				out.stepMs = 15 * 60_000
			default:
				out.stepMs = 60 * 60_000
			}
		}
		if out.series == nil {
			out.series = map[int64][]int64{}
			out.seriesErr = map[int64]int64{}
		}
		for _, t := range rows {
			out.durs = append(out.durs, t.DurationMs)
			out.requests++
			// 错误口径与 trace_1m/Overview 一致：error_count>0 即错误链路。
			if t.ErrorCount > 0 {
				out.errors++
			}
			out.costUSD += t.CostUSD
			out.tokensIn += t.InputTokens
			out.tokensOut += t.OutputTokens
			if t.InputTokens+t.OutputTokens > 0 || len(t.Models) > 0 {
				out.llmCalls++
			}
			bucket := (t.StartMs / out.stepMs) * out.stepMs
			out.series[bucket] = append(out.series[bucket], t.DurationMs)
			if t.ErrorCount > 0 {
				out.seriesErr[bucket]++
			}
		}
		if len(rows) < traceScanPageSize || int64(offset)+int64(len(rows)) >= total {
			break
		}
	}
	return out, nil
}

// collectServiceCalls 分页扫该服务的 span，按 target 汇总 count / 错误率 / p50 / p99。
// 服务调用是 span 级口径（DB/External 调用都发生在某个服务发出的 client span 上），
// 所以直接按 span.service 过滤 + 时间窗交集语义，和 Trace 口径的 /services/{name}/metrics
// 是两条独立的路径（SigNoz 的 Span 查询 / Span metrics 双路径同构）。
// total 是命中的调用次数（各 target 之和），不是 target 个数。
func (s *Server) collectServiceCalls(ctx context.Context, service string, fromMs, toMs int64, kind, namespace string, r *http.Request) ([]serviceCallRow, int64, error) {
	acc := map[string]*traceBucketAgg{}
	var total int64
	for offset := 0; ; offset += serviceCallScanPageSize {
		f, ferr := serviceFilter(r, service, fromMs, toMs, namespace, offset, serviceCallScanPageSize)
		if ferr != nil {
			return nil, 0, ferr
		}
		spans, count, err := s.st.ListSpans(ctx, f)
		if err != nil {
			return nil, 0, err
		}
		if offset == 0 && count > serviceCallScanMaxRows {
			return nil, 0, traceBadRequest("服务 %s 在窗口内命中 %d 个 span，超过单次聚合上限 %d：请缩小时间窗",
				service, count, serviceCallScanMaxRows)
		}
		for _, sp := range spans {
			target, ok := serviceCallTarget(kind, sp)
			if !ok {
				continue
			}
			a := acc[target]
			if a == nil {
				a = &traceBucketAgg{}
				acc[target] = a
			}
			a.count++
			if sp.Status == model.StatusError {
				a.errors++
			}
			a.durs = append(a.durs, sp.DurationMs)
			total++
		}
		if len(spans) < serviceCallScanPageSize || int64(offset)+int64(len(spans)) >= count {
			break
		}
	}
	rows := make([]serviceCallRow, 0, len(acc))
	for target, a := range acc {
		row := serviceCallRow{Target: target, Count: a.count}
		// 最近秩分位数与链路聚合同一口径（traceNearestRank），不插值：
		// 只有 2 次调用时 p99 就是最大值，插值会给出数据里不存在的耗时。
		row.P99Ms = traceNearestRank(a.durs, 99)
		row.P50Ms = traceNearestRank(a.durs, 50)
		if a.count > 0 {
			row.ErrorRatePct = float64(a.errors) / float64(a.count) * 100
		}
		rows = append(rows, row)
	}
	// 排序必须稳定：调用量降序 + target 升序，否则同一个请求两次刷新行序会跳。
	sort.Slice(rows, func(i, j int) bool {
		if rows[i].Count != rows[j].Count {
			return rows[i].Count > rows[j].Count
		}
		return rows[i].Target < rows[j].Target
	})
	return rows, total, nil
}

// serviceCallTarget 判定一个 span 属于哪个调用目标；不属于该 kind 返回 ok=false。
func serviceCallTarget(kind string, sp *model.Span) (string, bool) {
	switch kind {
	case serviceCallKindExternal:
		return serviceExternalTarget(sp)
	case serviceCallKindDB:
		return serviceDBTarget(sp)
	}
	return "", false
}

// serviceExternalTarget 取 external 调用的目标：peer.service → rpc.service →
// net.peer.name 的第一个非空值，且要求这是**客户端侧**的 span。
//
// 客户端判定（按约定的顺序写死，避免"看起来像 external 就算"）：
//  1. 权威：spans.span_kind（ingest 从 OTLP 的 SpanKind 落库）非空时以它为准，
//     必须等于 client（大小写不敏感），否则不算外部调用；
//  2. 回退：span_kind 为空（列上线前采集的老数据，或 SDK 没给）时按属性证据判定 ——
//     属性里显式写了 span.kind / span_kind / otel.span_kind 的话同样以它为准，
//     三个键都缺失时带 peer.service/rpc.service/net.peer.name 的 span 视为客户端调用
//     （semconv 里这些属性只出现在出站侧，服务端的入站 span 用的是 net.host.name /
//     server.address）。
func serviceExternalTarget(sp *model.Span) (string, bool) {
	target := firstNonEmpty(
		attrString(sp.Attrs["peer.service"]),
		attrString(sp.Attrs["rpc.service"]),
		attrString(sp.Attrs["net.peer.name"]),
	)
	if target == "" {
		return "", false
	}
	if sp.SpanKind != "" {
		return target, strings.EqualFold(sp.SpanKind, model.SpanKindClient)
	}
	if v, ok := explicitSpanKind(sp.Attrs); ok {
		return target, strings.EqualFold(v, model.SpanKindClient)
	}
	return target, true
}

// explicitSpanKind 读属性里显式的 OTel span kind（三个键按优先级）。
func explicitSpanKind(attrs map[string]any) (string, bool) {
	for _, k := range []string{"span.kind", "span_kind", "otel.span_kind"} {
		if v := strings.TrimSpace(attrString(attrs[k])); v != "" {
			return v, true
		}
	}
	return "", false
}

// serviceDBKeys 是"这个 span 确实在访问数据库"的证据（db 语义约定的客户端侧属性）。
// 只看 db.system 不够：不少 SDK 只发 db.statement / db.operation，丢掉它们等于把
// DB 调用凭空抹掉；但反过来也不能把不带任何 db.* 的普通 span 充成 db 调用。
var serviceDBKeys = []string{
	"db.system", "db.statement", "db.query.text", "db.operation", "db.name",
	"db.user", "db.connection_string", "db.redis.database_index",
}

// serviceDBTarget 取 db 调用的目标：有 db.system 就用它（postgresql/mysql/redis…），
// db.system 缺失时归到 "unknown"（不丢、也不假装成某个具体数据库）。
//
// db.* 属性是**必要条件**（没有这些属性的 span 不是 DB 调用）；span_kind 只用来
// 确认这是客户端出站调用：采集端给了 span kind 且不是 client（例如 SQL 层的
// server span）→ 不算。span_kind 为空时与 external 一样不作否定证据。
func serviceDBTarget(sp *model.Span) (string, bool) {
	isDB := false
	for _, k := range serviceDBKeys {
		if strings.TrimSpace(attrString(sp.Attrs[k])) != "" {
			isDB = true
			break
		}
	}
	if !isDB {
		return "", false
	}
	if sp.SpanKind != "" && !strings.EqualFold(sp.SpanKind, model.SpanKindClient) {
		return "", false
	}
	if sys := strings.TrimSpace(attrString(sp.Attrs["db.system"])); sys != "" {
		return sys, true
	}
	return serviceCallUnknownTarget, true
}
