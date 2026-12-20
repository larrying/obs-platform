package api

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

// ---------------------------------------------------------------------------
// POST /api/v1/query，signal=traces —— 链路信号接入统一查询
// ---------------------------------------------------------------------------
//
// APM 的链路页/服务页要的视图（表格、时间序列、KPI 单值）和日志、指标是同一套形状。
// traces 如果只保留 GET /api/v1/traces 那套分页接口，页面就得为它单独维护一套查询
// 拼装；所以它接进同一个信封：
//
//	{ signal:'traces', from, to, filter, groupBy[], aggregations[], step, limit, order, requestType }
//
// 三个 requestType 的口径：
//
//	rows   一条链路一行，字段与 GET /api/v1/traces 的 traces[] 完全一致（同一个
//	       ListTraces），limit 上限 500，total 是窗口内的命中数（"共 N 条"）。
//	series 按 groupBy（默认 service）分组、按 step 分桶，points=[[ts, v]]；
//	       聚合支持 count / error_rate / p95 / p99 / avg / max（field 只能是
//	       duration_ms），可用 having 过滤分组汇总值（见 queryHaving）。
//	scalar 整窗一个值（默认 count 命中数），用于 KPI 卡片。
//
// 数据只来自我们自己的 traces 表（store.ListTraces），不经过 Prometheus，也不经过
// 日志源。
//
// 为什么 series/scalar 是"扫链路明细 + 内存里分桶"，而不是直接用 trace_1m 预聚合
// （store.TracesBreakdown）：
//   - TracesBreakdown 的 WHERE 只由 5 个扁平字段拼出来（sqlite rollup.go:
//     traceRollupWhere 只认 tenant/env/namespace/service/status），filter 里的
//     duration:>2000、kind:、全文搜索、OR/NOT 全被**静默丢掉**。列表按
//     duration:>2000 过滤出 12 条、图表却画全量 5000 条 —— 这种"看起来成功、数字
//     不对"的结果比报错更难发现。
//   - ListTraces 的 whereTraces 认全部 filter 字段，因此 rows/series/scalar 对同一个
//     filter 的解释完全一致：series 各桶之和 == scalar 的命中数 == rows 的 total。
//     这个等式是构造出来的，不是碰巧对上的。
//
// 代价：一次聚合最多扫 traceScanMaxRows 条链路明细（每页 1000 条，只保留当前页，内存
// 峰值是一页 + 每桶时长数组）。超过上限就明确报 400 让调用方缩小窗口/加过滤条件——
// 绝不静默截断，否则图上少掉的那一截没人看得出来。

const (
	// traceRowsDefaultLimit 与 /api/v1/traces 的默认页大小一致。
	traceRowsDefaultLimit = 50
	// traceRowsMaxLimit：统一查询里链路行一次最多 500 行（列表是给人看的，不是导出）。
	traceRowsMaxLimit = 500
	// traceScanPageSize 是聚合时的分页大小；store.Filter.Normalize 的上限是 1000。
	traceScanPageSize = 1000
	// traceScanMaxRows 是 series/scalar 单次聚合能扫的链路上限。与 platform 的
	// ObservedServiceNamespaces（LIMIT 200000）同一量级：再大就该缩小时间窗了。
	traceScanMaxRows = 200_000
	// traceMaxBuckets 限制一条时间序列的点数：step 太小会生成上万点，图和响应都受不了。
	traceMaxBuckets = 2000
	// traceDefaultGroup 是 series 不给 groupBy 时的默认分组维度。
	traceDefaultGroup = "service"
	// traceNoGroupValue 与 store 分面/分组里 COALESCE(NULLIF(x,''),'(unknown)') 一致。
	traceNoGroupValue = "(unknown)"
)

// 聚合函数名。count 与分位数对应列表/服务页已有的口径，error_rate 是
// "错误链路数 / 命中链路数"（百分数，与 Overview.ErrorRate、AppStat.ErrorRate 同一
// 写法）。分位数一律最近秩（traceNearestRank），不插值。
//
// avg 是给服务页/外部调用页的对照值（SigNoz 的 avg duration），但**排障仍看 p95/p99**：
// 平均值会被长尾拍平，图上一条平坦的 avg 线掩盖不了 p99 已经翻了 3 倍。
const (
	traceAggCount     = "count"
	traceAggErrorRate = "error_rate"
	traceAggP95       = "p95"
	traceAggP99       = "p99"
	traceAggAvg       = "avg"
	traceAggMax       = "max"
)

// traceAggNames 是支持的全部聚合，顺序即错误提示里的顺序。
var traceAggNames = []string{traceAggCount, traceAggErrorRate, traceAggP95, traceAggP99, traceAggAvg, traceAggMax}

const traceAggFieldDuration = "duration_ms"

// traceAggFields 是聚合能作用在的字段：链路/调用只有耗时是数值，其它列
// （tokens/cost）属于不同页面，硬塞进来会让 "avg:cost_usd" 静默算出耗时均值。
var traceAggFields = []string{traceAggFieldDuration}

// traceGroupNames 是 series 支持的分组维度，顺序即错误提示里的顺序。
// 只取 TraceSummary 上真实存在的列：Rollup 里没有的维度硬查会静默变成 (unknown)。
var traceGroupNames = []string{"service", "namespace", "env", "status", "tenant", "agent", "app", "model"}

// traceFilterFields 是 filter DSL 里 traces 支持的字段名（含 query 包的同义写法）。
//
// 为什么要在解析前先挡一道：query 解析器对**未知字段会静默降级成全文搜索**
// （foo:bar 变成 name LIKE '%foo:bar%'），查询看起来成功、数字却是错的。前端
// （src/data/logs.ts）对日志也做了同一件事：宁可报错，也不发一个会骗人的查询。
var traceFilterFields = []string{
	"service", "svc", "agent", "app", "ml_app", "application",
	"kind", "span.kind", "model", "tool", "tool.name",
	"status", "namespace", "sys", "namespace", "biz", "domain",
	"env", "environment", "tenant", "team",
	"user", "user.id", "enduser.id", "session", "session.id", "trace", "trace_id",
	"name", "prompt", "prompt.name", "provider", "gen_ai.system", "finish_reason",
	"duration", "duration_ms", "cost", "cost_usd", "tokens", "total_tokens",
	"score",
}

// queryTracesResponse 是 signal=traces 的响应信封。
//
// 字段名与 queryResponse 对齐（type/value/series/stats），只多一个 total：链路行必须
// 能显示"命中多少条"，否则表格没法说清"这 500 行是全部还是第一页"。
// rows 用 model.TraceSummary 而不是 logs.Record：一条链路一行，字段必须和
// GET /api/v1/traces 的 traces[] 一模一样，页面才能用同一个渲染器。
type queryTracesResponse struct {
	Type   string               `json:"type"`
	Value  float64              `json:"value"`
	Series []querySeriesPoint   `json:"series"`
	Rows   []model.TraceSummary `json:"rows"`
	// Scores：rows 视角附带每条链路的评分摘要（avg/n/passed），键是 trace_id。
	// 只在这一屏的行范围内查（≤500），没有评分的链路不出现（不用 0 冒充）。
	Scores map[string]any `json:"scores,omitempty"`
	Total  int64          `json:"total"`
	// Limit/Offset 只在 rows 响应里出现：前端据此确认分页位置（offset=0 省略）。
	Limit  int        `json:"limit,omitempty"`
	Offset int        `json:"offset,omitempty"`
	Stats  queryStats `json:"stats"`
}

// normalize 把 nil 切片换成空切片：JSON 里始终是 []，前端不用判 undefined。
func (r *queryTracesResponse) normalize() {
	if r.Series == nil {
		r.Series = []querySeriesPoint{}
	}
	if r.Rows == nil {
		r.Rows = []model.TraceSummary{}
	}
}

func (s *Server) queryTraces(w http.ResponseWriter, r *http.Request, req queryRequest, stepMs int64, began time.Time) {
	if s.st == nil {
		writeErr(w, http.StatusServiceUnavailable, "链路查询不可用：进程内没有 traces 存储")
		return
	}

	kind := req.RequestType
	if kind == "" {
		// 与 logs 同一套推断：有 limit 且不分组 → 明细行；有 step → 时间序列；否则单值。
		switch {
		case req.Limit > 0 && len(req.GroupBy) == 0:
			kind = "rows"
		case stepMs > 0:
			kind = "series"
		default:
			kind = "scalar"
		}
	}

	switch kind {
	case "rows":
		if len(req.GroupBy) > 0 {
			writeErr(w, http.StatusBadRequest,
				"requestType=rows 是链路明细行，不接受 groupBy；分组时间序列请用 requestType=series")
			return
		}
		if len(req.Aggregations) > 0 {
			writeErr(w, http.StatusBadRequest,
				"requestType=rows 是链路明细行，不接受 aggregations；命中数见响应的 total，聚合曲线请用 requestType=series")
			return
		}
		if req.Having != nil {
			writeErr(w, http.StatusBadRequest,
				"requestType=rows 是链路明细行，没有分组汇总值，不接受 having；过滤行请用 filter（例如 duration:>2000）")
			return
		}
		s.queryTraceRows(w, r, req, began)

	case "series":
		group, err := traceGroupField(req.GroupBy)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		agg, err := traceAggregation(req.Aggregations)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		h, err := traceHaving(req.Having)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		if stepMs <= 0 {
			writeErr(w, http.StatusBadRequest,
				"链路时间序列需要 step（示例 60s / 5m）：没有 step 无法确定图表分辨率；单值请用 requestType=scalar")
			return
		}
		s.queryTraceSeries(w, r, req, stepMs, group, agg, h, began)

	case "scalar":
		if len(req.GroupBy) > 0 {
			writeErr(w, http.StatusBadRequest,
				"requestType=scalar 是一个数，不接受 groupBy；按服务/命名空间的曲线请用 requestType=series")
			return
		}
		if req.Having != nil {
			writeErr(w, http.StatusBadRequest,
				"having 过滤的是 series 的每个分组汇总值；scalar 本身就是一个值，请直接把阈值写在 filter 里（例如 duration:>2000）")
			return
		}
		agg, err := traceAggregation(req.Aggregations)
		if err != nil {
			writeErr(w, http.StatusBadRequest, err.Error())
			return
		}
		// step 对单值没有意义（显式 scalar 优先），这里按整窗一个桶算。
		s.queryTraceScalar(w, r, req, agg, began)

	default:
		writeErr(w, http.StatusBadRequest,
			"未知 requestType："+kind+"（可选 rows|series|scalar）")
	}
}

// queryTraceRows 返回链路明细行：字段与 GET /api/v1/traces 的 traces[] 一致，
// 同一套 ListTraces（排序/过滤/limit/offset），并带 total 让页面能显示总命中数。
func (s *Server) queryTraceRows(w http.ResponseWriter, r *http.Request, req queryRequest, began time.Time) {
	if req.Offset < 0 {
		writeErr(w, http.StatusBadRequest, "offset 不能为负数（分页偏移从 0 开始）")
		return
	}
	limit := req.Limit
	if limit <= 0 {
		limit = traceRowsDefaultLimit
	}
	if limit > traceRowsMaxLimit {
		limit = traceRowsMaxLimit
	}
	f, err := traceFilter(req, limit)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	f.Offset = req.Offset
	// 明细行是唯一需要输入/输出摘要的地方（Langfuse 的 trace 列表核心列就是 input/output）。
	// 两条相关子查询，靠 ix_spans_trace 走索引，limit ≤ 500 可控。
	f.Preview = true
	rows, total, err := s.st.ListTraces(r.Context(), f)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "链路查询失败："+err.Error())
		return
	}
	if rows == nil {
		rows = []model.TraceSummary{}
	}
	resp := queryTracesResponse{
		Type:   "rows",
		Rows:   rows,
		Total:  total,
		Limit:  limit,
		Offset: req.Offset,
		Stats:  queryStats{RowsScanned: int64(len(rows)), DurationMs: time.Since(began).Milliseconds()},
	}
	// 评分列：批量一次 IN 查询（store 实现了才用；别为它扩公共接口）
	if agg, ok := s.st.(interface {
		ScoreSummaryForTraces(context.Context, []string) (map[string]sqlite.TraceScore, error)
	}); ok && len(rows) > 0 {
		ids := make([]string, 0, len(rows))
		for _, r := range rows {
			ids = append(ids, r.TraceID)
		}
		if m, err := agg.ScoreSummaryForTraces(r.Context(), ids); err == nil && len(m) > 0 {
			out := make(map[string]any, len(m))
			for k, v := range m {
				out[k] = v
			}
			resp.Scores = out
		}
	}
	resp.normalize()
	writeJSON(w, 200, resp)
}

func (s *Server) queryTraceSeries(w http.ResponseWriter, r *http.Request, req queryRequest, stepMs int64, group, agg string, h *queryHaving, began time.Time) {
	f, err := traceFilter(req, 0)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	series, total, err := s.collectTraceSeries(r.Context(), f, stepMs, group, agg, h)
	if err != nil {
		writeTracesErr(w, err)
		return
	}
	resp := queryTracesResponse{
		Type:   "series",
		Series: series,
		Stats:  queryStats{RowsScanned: total, DurationMs: time.Since(began).Milliseconds(), StepMs: stepMs},
	}
	resp.normalize()
	writeJSON(w, 200, resp)
}

func (s *Server) queryTraceScalar(w http.ResponseWriter, r *http.Request, req queryRequest, agg string, began time.Time) {
	f, err := traceFilter(req, 0)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	// 单值就是"不分组、整窗一个桶"的同一个聚合：因此 scalar 与 series 各桶之和必然相等。
	series, total, err := s.collectTraceSeries(r.Context(), f, 0, "", agg, nil)
	if err != nil {
		writeTracesErr(w, err)
		return
	}
	value := float64(total)
	if len(series) > 0 && len(series[0].Points) > 0 {
		value, _ = series[0].Points[0][1].(float64)
	}
	resp := queryTracesResponse{
		Type:  "scalar",
		Value: value,
		Stats: queryStats{RowsScanned: total, DurationMs: time.Since(began).Milliseconds()},
	}
	resp.normalize()
	writeJSON(w, 200, resp)
}

// writeTracesErr 把聚合阶段的错误翻译成状态码：命中太多/step 太细是调用方该改请求
// （400），其余是存储故障（500）。
func writeTracesErr(w http.ResponseWriter, err error) {
	var ce traceClientError
	if errors.As(err, &ce) {
		writeErr(w, http.StatusBadRequest, ce.msg)
		return
	}
	writeErr(w, http.StatusInternalServerError, "链路聚合失败："+err.Error())
}

// traceClientError 标记"改请求就能解决"的错误（命中过多、step 过细）。
type traceClientError struct{ msg string }

func (e traceClientError) Error() string { return e.msg }

func traceBadRequest(format string, args ...any) error {
	return traceClientError{msg: fmt.Sprintf(format, args...)}
}

// traceFilter 把时间窗 + filter DSL + order 翻译成 store.Filter。
func traceFilter(req queryRequest, limit int) (store.Filter, error) {
	base := store.Filter{FromMs: req.From, ToMs: req.To, Limit: limit}
	if err := checkTraceFilterFields(req.Filter); err != nil {
		return base, err
	}
	f, err := query.Parse(req.Filter, base)
	if err != nil {
		return base, fmt.Errorf("filter 不是合法的查询表达式：%v", err)
	}
	// 两种写法：
	//   order=desc|asc        → 时间序（列表默认）
	//   order=<列名>&dir=asc  → 按列排序（表格点列头用这个）
	order := strings.ToLower(strings.TrimSpace(req.Order))
	dir := strings.ToLower(strings.TrimSpace(req.Dir))
	switch order {
	case "", "desc", "asc":
		f.DescSet = true
		f.Desc = order != "asc"
	case "start_ms", "duration_ms", "cost_usd", "span_count":
		f.OrderBy = order
		f.DescSet = true
		switch dir {
		case "", "desc":
			f.Desc = true
		case "asc":
			f.Desc = false
		default:
			return f, fmt.Errorf("dir 只能是 asc 或 desc，收到 %q", req.Dir)
		}
	default:
		return f, fmt.Errorf("order 不支持 %q（可选 desc|asc，或列名 start_ms|duration_ms|cost_usd|span_count 配合 dir）", req.Order)
	}
	return f, nil
}

// checkTraceFilterFields 在解析前按字段名白名单校验 filter DSL。
func checkTraceFilterFields(dsl string) error {
	for _, name := range filterFieldNames(dsl) {
		if strings.HasPrefix(name, "@") {
			continue // span 属性（@http.status_code:500）：按 span 的 EXISTS 子查询过滤
		}
		if !traceFilterFieldsSet[strings.ToLower(name)] {
			return fmt.Errorf("traces 不支持按 %q 过滤；支持：%s；span 属性用 @属性名，例如 @http.status_code:500",
				name, strings.Join(traceFilterFields, " "))
		}
	}
	return nil
}

var traceFilterFieldsSet = func() map[string]bool {
	m := make(map[string]bool, len(traceFilterFields))
	for _, f := range traceFilterFields {
		m[f] = true
	}
	return m
}()

// filterFieldNames 抽出 DSL 里 "field:value" 的字段名。
// 引号内的内容不算（"error: timeout" 是全文搜索），否定前缀 - 不算字段的一部分。
func filterFieldNames(dsl string) []string {
	var names []string
	for i := 0; i < len(dsl); {
		switch c := dsl[i]; {
		case c == ' ' || c == '\t' || c == '\n' || c == '(' || c == ')':
			i++
		case c == '"':
			i++
			for i < len(dsl) && dsl[i] != '"' {
				if dsl[i] == '\\' {
					i++
				}
				i++
			}
			i++
		default:
			start := i
			for i < len(dsl) && !strings.ContainsRune(" \t\n()\"", rune(dsl[i])) {
				i++
			}
			if name, ok := fieldNameOf(dsl[start:i]); ok {
				names = append(names, name)
			}
		}
	}
	return names
}

// fieldNameOf 判定一个 token 是不是 field:value，返回字段名。
func fieldNameOf(tok string) (string, bool) {
	tok = strings.TrimLeft(tok, "-")
	idx := strings.Index(tok, ":")
	if idx <= 0 {
		return "", false
	}
	name := tok[:idx]
	for i := 0; i < len(name); i++ {
		c := name[i]
		alphaNum := c == '_' || c == '.' || c == '-' || c == '@' ||
			(c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9')
		if !alphaNum {
			return "", false // 不是字段名（例如全文里的 http://foo）
		}
	}
	return name, true
}

// traceGroupField 校验并归一化 series 的分组维度。
func traceGroupField(groupBy []string) (string, error) {
	if len(groupBy) == 0 {
		return traceDefaultGroup, nil
	}
	if len(groupBy) > 1 {
		return "", traceBadRequest("traces 时间序列一次只支持一个分组维度（收到 %d 个：%s）；多个维度请分两次查询后叠加",
			len(groupBy), strings.Join(groupBy, ", "))
	}
	name := strings.ToLower(strings.TrimSpace(groupBy[0]))
	for _, g := range traceGroupNames {
		if name == g {
			return name, nil
		}
	}
	return "", traceBadRequest("traces 不支持按 %q 分组；支持：%s", groupBy[0], strings.Join(traceGroupNames, " "))
}

// traceAggregation 校验聚合函数与字段：fn ∈ count/error_rate/p95/p99/avg/max，field
// 只能是 duration_ms（缺省即是），一次一个聚合（响应里每个点是 [ts, v]，二元数组装不下
// 第二个指标）。
func traceAggregation(aggs []queryAggregation) (string, error) {
	if len(aggs) == 0 {
		return traceAggCount, nil
	}
	if len(aggs) > 1 {
		return "", traceBadRequest("traces 一次只支持一个聚合（收到 %d 个）；多个指标请分多次查询", len(aggs))
	}
	fn := strings.ToLower(strings.TrimSpace(aggs[0].Fn))
	if fn == "" {
		fn = traceAggCount
	}
	supported := false
	for _, name := range traceAggNames {
		if fn == name {
			supported = true
			break
		}
	}
	if !supported {
		return "", traceBadRequest("traces 不支持聚合 %q；支持：%s（field 可选：%s）",
			aggs[0].Fn, strings.Join(traceAggNames, " "), strings.Join(traceAggFields, " "))
	}
	// field 写错也必须拒绝：静默忽略会让 "avg:cost_usd" 算出耗时均值，
	// 页面上的数字看起来完全正常。
	if field := strings.ToLower(strings.TrimSpace(aggs[0].Field)); field != "" && field != traceAggFieldDuration {
		return "", traceBadRequest("traces 不支持按字段 %q 聚合；可用字段：%s（缺省即 %s）",
			aggs[0].Field, strings.Join(traceAggFields, " "), traceAggFieldDuration)
	}
	return fn, nil
}

// queryHaving 是 series 分组汇总值的过滤条件（对齐 SigNoz 的 having）。
//
// 口径：先把同一分组在**整窗**上的累加器合并成一个汇总值（用同一个 traceAggValue，
// 因此 having 看到的数与图上的聚合口径完全一致），再比较；不满足的分组整条线拿掉，
// 留下分组内的原始分桶点。因此过滤后的分组数一定 ≤ 未过滤的分组数。
//
// Value 用指针：{"op":">"} 这种缺 value 的写法必须报错，而不能当成阈值 0。
type queryHaving struct {
	Op    string   `json:"op"`    // > | >= | < | <=
	Value *float64 `json:"value"` // 与分组汇总值比较的阈值
}

// traceHavingOps 是支持的比较运算符，顺序即错误提示里的顺序。
var traceHavingOps = []string{">", ">=", "<", "<="}

// traceHaving 校验 having 语法；nil 表示不过滤。
func traceHaving(h *queryHaving) (*queryHaving, error) {
	if h == nil {
		return nil, nil
	}
	op := strings.TrimSpace(h.Op)
	ok := false
	for _, o := range traceHavingOps {
		if op == o {
			ok = true
			break
		}
	}
	if !ok {
		return nil, traceBadRequest("having.op 不支持 %q；支持：%s", h.Op, strings.Join(traceHavingOps, " "))
	}
	if h.Value == nil {
		return nil, traceBadRequest("having.value 必须是数字，例如 {\"op\":\">\",\"value\":100}")
	}
	return &queryHaving{Op: op, Value: h.Value}, nil
}

// traceHavingPass 判断一个分组在整窗上的汇总值是否满足 having。
func traceHavingPass(a *traceBucketAgg, agg string, h *queryHaving) bool {
	v := traceAggValue(a, agg)
	switch h.Op {
	case ">":
		return v > *h.Value
	case ">=":
		return v >= *h.Value
	case "<":
		return v < *h.Value
	default: // <=
		return v <= *h.Value
	}
}

// traceGroupsPassingHaving 把同一分组所有桶的累加器合并成"整窗汇总"再比较，
// 返回通过过滤的分组值集合。
func traceGroupsPassingHaving(acc map[traceBucketKey]*traceBucketAgg, agg string, h *queryHaving) map[string]bool {
	merged := map[string]*traceBucketAgg{}
	for k, a := range acc {
		m := merged[k.group]
		if m == nil {
			m = &traceBucketAgg{}
			merged[k.group] = m
		}
		m.count += a.count
		m.errors += a.errors
		m.durs = append(m.durs, a.durs...)
	}
	pass := make(map[string]bool, len(merged))
	for group, m := range merged {
		if traceHavingPass(m, agg, h) {
			pass[group] = true
		}
	}
	return pass
}

// traceSeriesKeepGroups 只保留通过 having 的分组（series 的每条线都带分组标签）。
func traceSeriesKeepGroups(series []querySeriesPoint, group string, keep map[string]bool) []querySeriesPoint {
	out := make([]querySeriesPoint, 0, len(series))
	for _, sp := range series {
		if keep[sp.Labels[group]] {
			out = append(out, sp)
		}
	}
	return out
}

// traceGroupValue 取链路在一个分组维度上的取值；空值记成 (unknown)，与 store 分面/
// 分组的 COALESCE(NULLIF(x, 空串)) 写法一致，避免空串在图上变成一条隐形线。
func traceGroupValue(field string, t model.TraceSummary) string {
	if field == "" {
		return "" // 不分组（scalar）：所有链路落进同一个单元
	}
	var v string
	switch field {
	case "namespace":
		v = t.Namespace
	case "env":
		v = t.Env
	case "status":
		v = string(t.Status)
	case "tenant":
		v = t.Tenant
	case "agent":
		v = t.Agent
	case "app":
		v = t.App
	case "model":
		// traces.models 是逗号拼接串（与 facet 拆分口径一致）：一条链路命中多个模型时，
		// 每个模型各算一次该链路，取第一个非空模型作为分组键（与前端 TRACE_GROUPS 对应）。
		if len(t.Models) > 0 {
			v = t.Models[0]
		}
	default: // service
		v = t.Service
	}
	if v == "" {
		return traceNoGroupValue
	}
	return v
}

// traceBucketAgg 是一个 (桶, 分组) 单元的累加器。
type traceBucketAgg struct {
	count  int64
	errors int64
	// durs 只在需要耗时统计的聚合（p95/p99/avg/max）时收集：最近秩分位数需要桶内
	// 全部时长，count/error_rate 不需要。
	durs []int64
}

// traceAggNeedsDurations 表示该聚合需要桶内每条链路的耗时。
func traceAggNeedsDurations(agg string) bool {
	return agg != traceAggCount && agg != traceAggErrorRate
}

// collectTraceSeries 扫一次窗口内的链路明细，按 step 分桶、按 group 分组，返回
// 每个分组一条时间序列和扫描到的链路总数（= 各桶计数之和 = scalar 的命中数）。
//
// group 为空表示不分组（scalar 用）；stepMs <= 0 表示整窗一个桶。
// h 非 nil 时只保留整窗汇总值满足 having 的分组（scanned 仍是过滤前的扫描数：
// stats 说的是“这次查询扫了多少行”，不是“留下了多少分组”）。
func (s *Server) collectTraceSeries(ctx context.Context, f store.Filter, stepMs int64, group, agg string, h *queryHaving) ([]querySeriesPoint, int64, error) {
	buckets, err := traceBucketCount(f.FromMs, f.ToMs, stepMs)
	if err != nil {
		return nil, 0, err
	}

	acc := map[traceBucketKey]*traceBucketAgg{}
	var scanned int64
	for offset := 0; ; offset += traceScanPageSize {
		page := f
		page.Limit = traceScanPageSize
		page.Offset = offset
		rows, total, err := s.st.ListTraces(ctx, page)
		if err != nil {
			return nil, 0, err
		}
		if offset == 0 && total > traceScanMaxRows {
			return nil, 0, traceBadRequest("命中 %d 条链路，超过单次聚合上限 %d：请缩小时间窗或加过滤条件（明细请用 requestType=rows）",
				total, traceScanMaxRows)
		}
		for _, t := range rows {
			key := traceBucketKey{
				bucket: traceBucketIndex(t.StartMs, f.FromMs, stepMs, buckets),
				group:  traceGroupValue(group, t),
			}
			a := acc[key]
			if a == nil {
				a = &traceBucketAgg{}
				acc[key] = a
			}
			a.count++
			// 错误链路的口径与 trace_1m/traces 的 "error_count>0" 一致（不是看 status
			// 文本），这样图上的错误率和列表里的错误数永远对得上。
			if t.ErrorCount > 0 {
				a.errors++
			}
			if traceAggNeedsDurations(agg) {
				a.durs = append(a.durs, t.DurationMs)
			}
			scanned++
		}
		if len(rows) < traceScanPageSize || int64(offset)+int64(len(rows)) >= total {
			break
		}
	}

	series := traceSeriesFromBuckets(acc, group, agg, f.FromMs, stepMs)
	if h != nil {
		series = traceSeriesKeepGroups(series, group, traceGroupsPassingHaving(acc, agg, h))
	}
	return series, scanned, nil
}

// traceBucketKey 是 (桶下标, 分组值) 聚合键。
type traceBucketKey struct {
	bucket int64
	group  string
}

// traceBucketCount 返回桶数；step<=0 时整窗一个桶。
func traceBucketCount(fromMs, toMs, stepMs int64) (int64, error) {
	if stepMs <= 0 {
		return 1, nil
	}
	n := (toMs - fromMs + stepMs - 1) / stepMs
	if n < 1 {
		n = 1
	}
	if n > traceMaxBuckets {
		return 0, traceBadRequest("step 太小：窗口内会生成 %d 个点（上限 %d），请放大 step 或缩小时间窗", n, traceMaxBuckets)
	}
	return n, nil
}

// traceBucketIndex 把链路的开始时间映射到桶下标并夹到窗口内。
// 夹取是有意的：窗口开始时已经在跑、或窗口末尾仍在跑的链路（store 用
// end_ms>=from AND start_ms<=to 判定命中）也必须落进某个桶，否则"各桶之和"会小于
// 命中数，图上就少一条链路。
func traceBucketIndex(startMs, fromMs, stepMs, buckets int64) int64 {
	if stepMs <= 0 || buckets <= 1 {
		return 0
	}
	i := (startMs - fromMs) / stepMs
	if i < 0 {
		return 0
	}
	if i >= buckets {
		return buckets - 1
	}
	return i
}

// traceSeriesFromBuckets 把累加器组织成响应形状：每个分组一条线，点是 [桶起点 ms, v]，
// 按时间升序。桶下标必须换算回 epoch 毫秒——图和下钻用的是绝对时间，给下标等于给
// 一个没有单位、也没法和其它信号对齐的数。
func traceSeriesFromBuckets(acc map[traceBucketKey]*traceBucketAgg, group, agg string, fromMs, stepMs int64) []querySeriesPoint {
	keys := make([]traceBucketKey, 0, len(acc))
	for k := range acc {
		keys = append(keys, k)
	}
	// 分组名、桶下标都参与排序：同一个请求的响应顺序必须稳定，否则图表配色会跳。
	sort.Slice(keys, func(i, j int) bool {
		if keys[i].group != keys[j].group {
			return keys[i].group < keys[j].group
		}
		return keys[i].bucket < keys[j].bucket
	})

	var series []querySeriesPoint
	for _, k := range keys {
		var labels map[string]string
		if group != "" {
			labels = map[string]string{group: k.group}
		}
		if n := len(series); n == 0 || labelsKey(series[n-1].Labels) != labelsKey(labels) {
			series = append(series, querySeriesPoint{Labels: labels})
		}
		series[len(series)-1].Points = append(series[len(series)-1].Points,
			[2]any{fromMs + k.bucket*stepMs, traceAggValue(acc[k], agg)})
	}
	if series == nil {
		series = []querySeriesPoint{}
	}
	return series
}

// traceAggValue 把一个 (桶, 分组) 的累加结果换算成图表取值。
func traceAggValue(a *traceBucketAgg, agg string) float64 {
	switch agg {
	case traceAggErrorRate:
		if a.count == 0 {
			return 0
		}
		return float64(a.errors) / float64(a.count) * 100
	case traceAggP95:
		return traceNearestRank(a.durs, 95)
	case traceAggP99:
		return traceNearestRank(a.durs, 99)
	case traceAggAvg:
		return traceMean(a.durs)
	case traceAggMax:
		return traceMax(a.durs)
	default:
		return float64(a.count)
	}
}

// traceNearestRank 返回 pct 分位（pct=50/90/95/99）：rank = ceil(pct/100 * n)，
// 取升序第 rank 个。与 store 里 exactP95 / exactP95Traces / SeriesTraces 的窗口函数
// 写法同一口径（rn <= (n*pct+99)/100），**不做桶内插值**：4 条链路里 p95 就是最大值，
// 插值会算出一个数据里根本不存在的耗时（12 条链路曾插出 1.56s、真实值 2.1s）。
// 会就地排序 durs（调用方传的都是一次性拷贝，不会动到存储层的顺序）。
func traceNearestRank(durs []int64, pct int) float64 {
	if len(durs) == 0 || pct <= 0 {
		return 0
	}
	sort.Slice(durs, func(i, j int) bool { return durs[i] < durs[j] })
	n := len(durs)
	rank := (n*pct + 99) / 100
	if rank < 1 {
		rank = 1
	}
	if rank > n {
		rank = n
	}
	return float64(durs[rank-1])
}

// traceMean 是耗时均值；没有样本时返回 0（JSON 里不能是 NaN）。
func traceMean(durs []int64) float64 {
	if len(durs) == 0 {
		return 0
	}
	var sum int64
	for _, d := range durs {
		sum += d
	}
	return float64(sum) / float64(len(durs))
}

// traceMax 是耗时最大值；没有样本时返回 0。
func traceMax(durs []int64) float64 {
	var max int64
	for _, d := range durs {
		if d > max {
			max = d
		}
	}
	return float64(max)
}
