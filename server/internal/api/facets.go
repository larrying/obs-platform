package api

import (
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/logs"
	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"
)

// ---------------------------------------------------------------------------
// POST /api/v1/facets —— 多字段一次聚合的分类统计（facets 侧栏）
// ---------------------------------------------------------------------------
//
// 为什么单独一个端点：侧栏一屏要同时展示 5 个字段的 Top N。逐个字段发
// /api/v1/query 是 5 次往返（每次都要 decode/过滤/渲染一遍），这里一次请求
// 内串行跑完所有字段，前端拿到直接画。
//
// 与既有的 GET /api/v1/facets 不是同一套契约：那个是 store 层的旧分面
// （链路/错误页在用，按 trace/span 口径），这个是 logs.Source 的聚合口径
// （哪个日志后端接进来都自动可用）。同一路径不同方法，互不影响。
//
// 字段白名单按信号固定，见 docs/product/design-system.md §3.2。

// facetFields 是日志侧栏允许的字段（顺序即 fields 缺省时的默认顺序）。
var facetFields = []string{
	"severity", "service", "host", "pod", "region",
	"http.status_code", "http.method", "http.route", "body",
}

const (
	facetsMaxFields         = 12 // 一次请求最多统计多少个字段
	facetsDefaultFieldCount = 5  // fields 为空时取白名单前 5 个
	facetsDefaultValueLimit = 5  // limit 为空时每个字段默认 Top5
)

type facetsRequest struct {
	Signal  string   `json:"signal"`  // 目前只有 logs
	From    int64    `json:"from"`    // ms epoch，含
	To      int64    `json:"to"`      // ms epoch，不含
	Filter  string   `json:"filter"`  // 与 /api/v1/query 同一套过滤 DSL
	Service string   `json:"service"` // 便捷参数：等价于 filter 里追加 service:<值>（与链路页同一口径）
	Fields  []string `json:"fields"`  // 字段名，按请求顺序出列；空=默认白名单前 5
	Limit   int      `json:"limit"`   // 每个字段返回多少个值（默认 5）
}

// facetsValue 是某个字段的一个取值及其命中行数。
type facetsValue struct {
	Value string `json:"value"`
	Count int64  `json:"count"`
}

// facetsField 是一个字段的分类结果：Top N 的取值 + 其余。
type facetsField struct {
	Name   string        `json:"name"`
	Values []facetsValue `json:"values"`
	// OtherCount = 该字段总行数 - 已返回 values 的 count 之和。
	// 因此它同时包含被 limit 截掉的取值和空值（空值不占 values 的位置）。
	OtherCount int64 `json:"otherCount"`
	// Truncated 表示还有取值没返回（otherCount 里不只有空值）。
	Truncated bool `json:"truncated"`
}

type facetsResponse struct {
	Fields []facetsField `json:"fields"`
	Stats  queryStats    `json:"stats"`
}

func (s *Server) handleFacetsMulti(w http.ResponseWriter, r *http.Request) {
	began := time.Now()
	var req facetsRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	// service 是便捷参数：并入 filter，保证与链路页/日志页同一口径。
	// 两种 DSL 的写法不同（实测）：链路用裸值 service:llm-bot，日志源要求 service='llm-bot'。
	if req.Service != "" {
		clause := " service:" + req.Service
		if req.Signal == "logs" {
			clause = " service='" + strings.ReplaceAll(req.Service, "'", "''") + "'"
		}
		req.Filter = strings.TrimSpace(req.Filter + clause)
	}
	if req.To <= req.From {
		writeErr(w, http.StatusBadRequest, "时间范围非法：to 必须大于 from")
		return
	}

	switch req.Signal {
	case "logs":
		// 继续
	case "traces":
		// 链路侧栏：一次扫描 traces 表算 8 个维度（store.TracesFacets），
		// 计数口径与「链路列表的行数」一致（按 trace 计数，不是按 span）。
		s.handleTracesFacets(w, r, req, began)
		return
	case "":
		writeErr(w, http.StatusBadRequest, "缺少 signal：可选 logs")
		return
	default:
		writeErr(w, http.StatusBadRequest, "未知 signal："+req.Signal+"（可选 logs）")
		return
	}

	fields, err := facetsRequestFields(req.Fields)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	limit := req.Limit
	if limit <= 0 {
		limit = facetsDefaultValueLimit
	}

	// 一个请求只取一次 Source 实例：所有字段串行跑在同一个实例上。
	// 实现可能复用同一条 SQLite 连接，并发读写会互相阻塞/报错。
	src := s.logSource()
	out := make([]facetsField, 0, len(fields))
	var rowsScanned int64

	// 快路径：Source 支持一次扫描多字段时，只扫一遍。
	// 逐字段扫在 6h 窗口 × 8 字段下会在 3.5GB 机器上把 obs 顶到 1.5GB 被内核杀
	// （pprof 热点在 fixture 的逐记录分配），所以这条路不是"优化"，是必需。
	if multi, ok := src.(logs.FieldAggregator); ok {
		byField, err := multi.AggregateFields(r.Context(), logs.Query{
			FromMs: req.From,
			ToMs:   req.To,
			Filter: req.Filter,
		}, fields)
		if err != nil {
			writeFacetsErr(w, err)
			return
		}
		for _, field := range fields {
			entry, total := buildFacetsField(field, byField[field], limit)
			out = append(out, entry)
			if rowsScanned == 0 {
				rowsScanned = total
			}
		}
	} else {
		for i, field := range fields {
			rows, err := src.Aggregate(r.Context(), logs.Query{
				FromMs:  req.From,
				ToMs:    req.To,
				Filter:  req.Filter,
				GroupBy: []string{field},
			})
			if err != nil {
				writeFacetsErr(w, err)
				return
			}
			entry, total := buildFacetsField(field, rows, limit)
			out = append(out, entry)
			if i == 0 {
				rowsScanned = total
			}
		}
	}

	writeJSON(w, 200, facetsResponse{
		Fields: out,
		Stats:  queryStats{RowsScanned: rowsScanned, DurationMs: time.Since(began).Milliseconds()},
	})
}

// facetsRequestFields 校验并规范化请求里的字段列表：
// 空白名字段视为非法（拼错了不该静默变成"全量"）；重复字段只统计一次。
func facetsRequestFields(requested []string) ([]string, error) {
	if len(requested) == 0 {
		return facetFields[:facetsDefaultFieldCount], nil
	}
	if len(requested) > facetsMaxFields {
		return nil, fmt.Errorf("fields 最多 %d 个，收到 %d 个", facetsMaxFields, len(requested))
	}
	out := make([]string, 0, len(requested))
	seen := make(map[string]bool, len(requested))
	for _, name := range requested {
		name = strings.TrimSpace(name)
		if !facetsFieldAllowed(name) {
			return nil, fmt.Errorf("字段 %q 不能用于分类统计，可用字段：%s",
				name, strings.Join(facetFields, " / "))
		}
		if seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out, nil
}

func facetsFieldAllowed(name string) bool {
	for _, f := range facetFields {
		if f == name {
			return true
		}
	}
	return false
}

// buildFacetsField 把一个字段的聚合行整理成"Top N + 其余 N"，同时返回该字段总行数。
//
// 聚合行可能是"每个时间桶一行"（Source 实现在 StepMs=0 时仍按分钟分桶），
// 所以先按取值把 count 加起来，再排序，不能假设一行就是一个取值。
//
// 空值（含纯空白）不进 values：这类取值往往是"没这个属性"，一旦参与排序
// 常常排第一，侧栏第一屏就全成了"未分类"。
func buildFacetsField(name string, rows []logs.Row, limit int) (facetsField, int64) {
	counts := make(map[string]int64, len(rows))
	var total int64
	for _, row := range rows {
		counts[row.Group[name]] += row.Count
		total += row.Count
	}

	values := make([]facetsValue, 0, len(counts))
	for value, count := range counts {
		if count <= 0 {
			continue
		}
		if strings.TrimSpace(value) == "" {
			// 空值不占 values 位置：下面算 otherCount 时会自动落进"其余"。
			continue
		}
		values = append(values, facetsValue{Value: value, Count: count})
	}
	sort.Slice(values, func(i, j int) bool {
		if values[i].Count != values[j].Count {
			return values[i].Count > values[j].Count
		}
		return values[i].Value < values[j].Value // 计数相同按取值升序，保证两次请求顺序一致
	})

	truncated := len(values) > limit
	if truncated {
		values = values[:limit]
	}

	field := facetsField{Name: name, Values: values, OtherCount: total, Truncated: truncated}
	for _, v := range values {
		field.OtherCount -= v.Count
	}
	return field, total
}

// writeFacetsErr 区分两类错误：过滤表达式/窗口参数问题回 400（用户可改），
// 其余（源不可用）才回 500。让页面能就地报错而不是显示"服务故障"。
func writeFacetsErr(w http.ResponseWriter, err error) {
	if logs.IsFilterError(err) || logs.IsQueryError(err) {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeErr(w, http.StatusInternalServerError, "分类统计失败："+err.Error())
}

// traceFacetFields 是链路侧栏允许的字段（与 store.TracesFacets 的维度同名）。
var traceFacetFields = []string{"service", "namespace", "app", "agent", "env", "status", "model", "tool"}

// traceFacetFieldsFromQuery parses GET /api/v1/facets?scope=trace&fields=namespace.
func traceFacetFieldsFromQuery(raw string) ([]string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return traceFacetFields, nil
	}
	allowed := make(map[string]bool, len(traceFacetFields))
	for _, f := range traceFacetFields {
		allowed[f] = true
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(traceFacetFields))
	for _, part := range strings.Split(raw, ",") {
		f := strings.TrimSpace(part)
		if f == "" {
			continue
		}
		if !allowed[f] {
			return nil, fmt.Errorf("traces 不支持字段 %q；可选：%s", f, strings.Join(traceFacetFields, " / "))
		}
		if !seen[f] {
			seen[f] = true
			out = append(out, f)
		}
	}
	if len(out) == 0 {
		return traceFacetFields, nil
	}
	if len(out) > facetsMaxFields {
		return nil, fmt.Errorf("一次最多统计 %d 个字段（收到 %d 个）", facetsMaxFields, len(out))
	}
	return out, nil
}

// handleTracesFacets 给链路页的 facets 侧栏提供数据。
// 口径：一个取值 count = 命中该取值的**链路条数**（与列表行数一致），不是 span 数。
func (s *Server) handleTracesFacets(w http.ResponseWriter, r *http.Request, req facetsRequest, began time.Time) {
	fields := req.Fields
	if len(fields) == 0 {
		fields = traceFacetFields[:5]
	}
	if len(fields) > facetsMaxFields {
		writeErr(w, http.StatusBadRequest, fmt.Sprintf("一次最多统计 %d 个字段（收到 %d 个）", facetsMaxFields, len(fields)))
		return
	}
	allowed := make(map[string]bool, len(traceFacetFields))
	for _, f := range traceFacetFields {
		allowed[f] = true
	}
	for _, f := range fields {
		if !allowed[f] {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("traces 不支持字段 %q；可选：%s", f, strings.Join(traceFacetFields, " / ")))
			return
		}
	}
	limit := req.Limit
	if limit <= 0 {
		limit = facetsDefaultValueLimit
	}
	base := store.Filter{FromMs: req.From, ToMs: req.To}
	f, err := query.Parse(req.Filter, base)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "filter 不是合法的查询表达式："+err.Error())
		return
	}
	all, err := s.st.TracesFacetsFields(r.Context(), f, fields)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "分类统计失败："+err.Error())
		return
	}
	byField := make(map[string]store.Facet, len(all))
	for _, fc := range all {
		byField[fc.Field] = fc
	}
	out := make([]facetsField, 0, len(fields))
	var scanned int64
	for _, name := range fields {
		fc := byField[name]
		vals := make([]facetsValue, 0, limit)
		var total, shown int64
		for _, it := range fc.Items {
			total += it.Count
			if len(vals) < limit {
				vals = append(vals, facetsValue{Value: it.Value, Count: it.Count})
				shown += it.Count
			}
		}
		out = append(out, facetsField{Name: name, Values: vals, OtherCount: total - shown, Truncated: total > shown})
		if scanned == 0 {
			scanned = total
		}
	}
	writeJSON(w, http.StatusOK, facetsResponse{Fields: out, Stats: queryStats{RowsScanned: scanned, DurationMs: time.Since(began).Milliseconds()}})
}
