package api

import (
	"context"
	"errors"
	"net/http"
	"os"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/logs"
	"github.com/obsplatform/obs/server/internal/metrics"
)

// ---------------------------------------------------------------------------
// POST /api/v1/query —— 全站唯一的查询入口
// ---------------------------------------------------------------------------
//
// 为什么不直接照搬 SigNoz 的 /api/v5/query_range：
//   - 那是 CompositeQuery（builder_query/formula/promql + having/limitBy/functions/
//     secondaryAggregations…），实现一遍要几天，而且**每吸收一个新页面就要再补一节**；
//   - 前端代码允许改，所以"零改动"没有收益，只剩长期维护两套契约的成本；
//   - Langfuse 走 tRPC，我们本来就要重写它的数据调用 —— 两边一致对待更简单。
//
// 契约只有 9 个字段，覆盖 logs/metrics/traces 的列表、表格、时间序列三类视图：
//
//	{ signal, from, to, filter, groupBy[], aggregations[], step, limit, order }
//
// 响应三选一（type 字段）：
//
//	scalar   { value, stats }
//	series   { series:[{labels, points:[[ts,v],…]}], stats }
//	rows     { rows:[…], nextCursor, stats }
//
// 加新能力（例如 having、多查询）时改这一个结构体，而不是新增一个平行契约。
//
// signal=metrics 与 logs 的区别：本平台不存指标，metrics 分支只把请求翻译成对既有
// 数据源（Prometheus 协议）的查询，filter 里放的是后端原生表达式（PromQL）。

type queryRequest struct {
	Signal       string             `json:"signal"`       // logs | metrics | traces | spans
	From         int64              `json:"from"`         // ms epoch，含
	To           int64              `json:"to"`           // ms epoch，不含
	Filter       string             `json:"filter"`       // 过滤 DSL
	GroupBy      []string           `json:"groupBy"`      // 分组维度
	Aggregations []queryAggregation `json:"aggregations"` // 聚合
	Step         string             `json:"step"`         // "60s"/"5m"；空=整窗
	Limit        int                `json:"limit"`        // rows / 分组数上限
	Offset       int                `json:"offset"`       // traces rows 的偏移（分页用，>=0）
	// Order 双语义：时间序（desc|asc）或列名（start_ms|duration_ms|cost_usd|span_count）。
	// 列名排序目前只有 traces 支持；logs/metrics 传列名会 400。
	Order string `json:"order"`
	// Cursor 是上一页 rows 响应里的 nextCursor（logs 专用，空串 = 第一页）。
	// 它是 keyset 游标而不是 offset：日志边写边读，offset 翻页会重复或漏行。
	Cursor      string       `json:"cursor"`
	Dir         string       `json:"dir"`         // asc|desc，仅列名排序时使用
	RequestType string       `json:"requestType"` // scalar | series | rows（可省，按 step/limit 推断）
	Having      *queryHaving `json:"having"`      // traces series：对每个分组的整窗汇总值过滤（类型在 query_traces.go）
	// Metrics 仅 signal=spans 使用：每个分桶返回哪些指标（count/errors/avg_ms/p95_ms/
	// tokens_in/tokens_out/tokens/cost_usd）。缺省 ["count"]。
	Metrics []string `json:"metrics"`
}

type queryAggregation struct {
	Fn    string `json:"fn"`    // count | p95 | avg | sum | max | min
	Field string `json:"field"` // fn=count 时忽略
}

type queryStats struct {
	RowsScanned int64 `json:"rowsScanned"`
	DurationMs  int64 `json:"durationMs"`
	StepMs      int64 `json:"stepMs,omitempty"`
}

type querySeriesPoint struct {
	// 用二元数组而不是对象：图表直接吃，且体积小一半（6h×11 分组实测省 40KB）。
	Labels map[string]string `json:"labels"`
	Points [][2]any          `json:"points"`
}

type queryResponse struct {
	Type string `json:"type"`
	// Value 是 float64 而不是整数：指标的单值（错误率、耗时、QPS）天生是小数，
	// 用整数会把 0.023 截成 0。日志的计数是整数，编码出来仍是 5 而不是 5.0。
	// Value 不带 omitempty：0 是合法结果（"命中 0 条"），省略字段会让前端
	// 分不清"0"和"后端没给这个字段"。
	Value  float64            `json:"value"`
	Series []querySeriesPoint `json:"series"`
	Rows   []logs.Record      `json:"rows"`
	Next   string             `json:"nextCursor"`
	Stats  queryStats         `json:"stats"`
}

func (s *Server) handleQuery(w http.ResponseWriter, r *http.Request) {
	began := time.Now()
	var req queryRequest
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	if req.To <= req.From {
		writeErr(w, http.StatusBadRequest, "时间范围非法：to 必须大于 from")
		return
	}
	stepMs, err := parseStep(req.Step)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}

	switch req.Signal {
	case "logs":
		s.queryLogs(w, r, req, stepMs, began)
	case "metrics":
		s.queryMetrics(w, r, req, stepMs, began)
	case "traces":
		s.queryTraces(w, r, req, stepMs, began)
	case "spans":
		s.querySpans(w, r, req, stepMs, began)
	default:
		writeErr(w, http.StatusBadRequest, "未知 signal："+req.Signal+"（可选 logs|metrics|traces|spans）")
	}
}

func (s *Server) queryLogs(w http.ResponseWriter, r *http.Request, req queryRequest, stepMs int64, began time.Time) {
	q := logs.Query{
		FromMs:  req.From,
		ToMs:    req.To,
		Filter:  req.Filter,
		GroupBy: req.GroupBy,
		StepMs:  stepMs,
		Limit:   req.Limit,
		Cursor:  req.Cursor,
	}
	src := s.logSource()
	kind := req.RequestType
	if kind == "" {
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
		rows, next, err := logRows(r.Context(), src, q)
		if err != nil {
			writeLogErr(w, "日志查询失败", err)
			return
		}
		if rows == nil {
			rows = []logs.Record{}
		}
		// nextCursor 为空串 = 没有下一页。前端据此停止翻页，而不是"取回空页再停"。
		writeJSON(w, 200, queryResponse{
			Type:  "rows",
			Rows:  rows,
			Next:  next,
			Stats: queryStats{RowsScanned: int64(len(rows)), DurationMs: time.Since(began).Milliseconds()},
		})

	case "series":
		// 时间序列走"分桶 + 分组"的聚合，一次调用拿全所有分组。
		rows, err := src.Aggregate(r.Context(), q)
		if err != nil {
			writeLogErr(w, "日志聚合失败", err)
			return
		}
		series := make([]querySeriesPoint, 0, len(rows))
		index := map[string]int{}
		for _, row := range rows {
			key := labelsKey(row.Group)
			i, ok := index[key]
			if !ok {
				i = len(series)
				index[key] = i
				series = append(series, querySeriesPoint{Labels: row.Group})
			}
			series[i].Points = append(series[i].Points, [2]any{row.BucketMs, row.Count})
		}
		var scanned int64
		for _, row := range rows {
			scanned += row.Count
		}
		if series == nil {
			series = []querySeriesPoint{}
		}
		writeJSON(w, 200, queryResponse{
			Type:   "series",
			Series: series,
			Stats:  queryStats{RowsScanned: scanned, DurationMs: time.Since(began).Milliseconds(), StepMs: stepMs},
		})

	default: // scalar
		rows, err := src.Aggregate(r.Context(), q)
		if err != nil {
			writeLogErr(w, "日志聚合失败", err)
			return
		}
		var total int64
		for _, row := range rows {
			total += row.Count
		}
		writeJSON(w, 200, queryResponse{
			Type:  "scalar",
			Value: float64(total),
			Stats: queryStats{RowsScanned: total, DurationMs: time.Since(began).Milliseconds()},
		})
	}
}

// logRows 取一页日志。支持游标的源（fixture）直接给出 nextCursor；
// 只实现 logs.Source 的源退化为"一页 + 无游标"，但绝不会返回半个游标 ——
// 没有游标能力的源给不出 keyset 位置，编一个假游标会让前端重复拉同一页。
func logRows(ctx context.Context, src logs.Source, q logs.Query) ([]logs.Record, string, error) {
	if cs, ok := src.(logs.CursorSource); ok {
		page, err := cs.RowsPage(ctx, q)
		return page.Records, page.NextCursor, err
	}
	rows, err := src.Rows(ctx, q)
	return rows, "", err
}

// queryMetrics 处理 signal=metrics：把请求翻译成对既有指标数据源（Prometheus 协议）的查询。
//
// 三处与 logs 不同，都是因为有意的语义差异，不是遗漏：
//   - req.Filter 装的是**表达式**（Prometheus 即 PromQL），不是我们自己的过滤 DSL；
//   - groupBy 无意义：指标的维度由表达式的 by() 决定，两边都做分组会打架；
//   - rows 不可用：指标没有"原始行"，硬给空列表会让页面看起来"查询成功但没有数据"。
func (s *Server) queryMetrics(w http.ResponseWriter, r *http.Request, req queryRequest, stepMs int64, began time.Time) {
	expr := strings.TrimSpace(req.Filter)
	if expr == "" {
		writeErr(w, http.StatusBadRequest,
			"指标查询需要 PromQL 表达式：表达式放在 filter 字段，例如 rate(http_requests_total[5m])")
		return
	}
	if len(req.GroupBy) > 0 {
		writeErr(w, http.StatusBadRequest,
			"指标查询不支持 groupBy：指标的维度由 PromQL 的 by() 决定，请改写表达式（如 sum by (service) (…)）并清空 groupBy")
		return
	}

	kind := req.RequestType
	if kind == "" {
		// 与 logs 同一套推断：有 step 就是时间序列，否则是单值。
		if stepMs > 0 {
			kind = "series"
		} else {
			kind = "scalar"
		}
	}
	switch kind {
	case "scalar":
	case "series":
		if stepMs <= 0 {
			writeErr(w, http.StatusBadRequest,
				"指标时间序列需要 step（示例 60s / 5m）：没有 step 无法确定图表分辨率")
			return
		}
	case "rows":
		writeErr(w, http.StatusBadRequest,
			"指标没有原始行概念：requestType=rows 不可用，请用 series（图表）或 scalar（单值）")
		return
	default:
		writeErr(w, http.StatusBadRequest, "未知 requestType："+kind+"（可选 scalar|series）")
		return
	}

	src, err := newMetricsSourceFromEnv(s.cfg)
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	q := metrics.Query{Expr: expr, FromMs: req.From, ToMs: req.To, StepMs: stepMs}

	if kind == "series" {
		series, err := src.Range(r.Context(), q)
		if err != nil {
			writeMetricsErr(w, err)
			return
		}
		out, points := metricSeriesPoints(series)
		writeJSON(w, 200, queryResponse{
			Type:   "series",
			Series: out,
			Stats:  queryStats{RowsScanned: points, DurationMs: time.Since(began).Milliseconds(), StepMs: stepMs},
		})
		return
	}

	// scalar：instant 查询（在 to 时刻取一个值）。
	series, err := src.Instant(r.Context(), q)
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	if len(series) > 1 {
		// 表达式没有聚合到底（例如直接查 up）：不静默取第一条，如实返回多条序列，
		// 让页面提示用户加 sum()/by()，而不是显示一个和图表对不上的数。
		out, points := metricSeriesPoints(series)
		writeJSON(w, 200, queryResponse{
			Type:   "series",
			Series: out,
			Stats:  queryStats{RowsScanned: points, DurationMs: time.Since(began).Milliseconds()},
		})
		return
	}
	var value float64
	if len(series) == 1 && len(series[0].Points) > 0 {
		value, _ = series[0].Points[0][1].(float64)
	}
	writeJSON(w, 200, queryResponse{
		Type:  "scalar",
		Value: value,
		Stats: queryStats{DurationMs: time.Since(began).Milliseconds()},
	})
}

// metricSeriesPoints 把指标序列转成响应形状；同时统计点数，作为 stats.rowsScanned。
// 指标没有"扫描行数"这个概念，用点数代替：前端拿它判断"是不是真的没数据"，
// 恒为 0 的话看起来和未接入一样。
func metricSeriesPoints(series []metrics.Series) ([]querySeriesPoint, int64) {
	out := make([]querySeriesPoint, 0, len(series))
	var points int64
	for _, s := range series {
		pts := s.Points
		if pts == nil {
			pts = [][2]any{}
		}
		out = append(out, querySeriesPoint{Labels: s.Labels, Points: pts})
		points += int64(len(pts))
	}
	return out, points
}

// newMetricsSourceFromEnv 按配置与环境变量构造指标源。
//
// 端点复用 config.Sources.PrometheusURL（即 OBS_PROM_URL，数据源页读的也是这个字段）；
// 鉴权在 config 里没有对应字段，所以从环境变量读：
//   - PROM_TOKEN                  → Authorization: Bearer
//   - PROM_USER + PROM_PASS       → Basic Auth
//   - PROM_URL                    → 端点兜底（仅当配置为空时生效，方便只跑查询侧）
//
// 三者都没有就是无鉴权的内网 Prometheus，这在公司里是常态。
func newMetricsSourceFromEnv(cfg *config.Config) (metrics.Source, error) {
	baseURL := ""
	if cfg != nil {
		baseURL = cfg.Sources.PrometheusURL
	}
	if strings.TrimSpace(baseURL) == "" {
		baseURL = os.Getenv("PROM_URL")
	}
	return metrics.NewPrometheus(metrics.PrometheusConfig{
		BaseURL: baseURL,
		Token:   os.Getenv("PROM_TOKEN"),
		User:    os.Getenv("PROM_USER"),
		Pass:    os.Getenv("PROM_PASS"),
	})
}

// writeMetricsErr 把指标后端的错误翻译成 HTTP 状态：
// 未配置 → 503（不是空结果）；表达式写错（上游 400）→ 400；其余上游故障 → 502。
func writeMetricsErr(w http.ResponseWriter, err error) {
	if metrics.IsUnavailable(err) {
		writeErr(w, http.StatusServiceUnavailable, err.Error())
		return
	}
	var pe *metrics.Error
	if errors.As(err, &pe) && pe.Status == http.StatusBadRequest {
		writeErr(w, http.StatusBadRequest, "PromQL 表达式不合法："+pe.Msg)
		return
	}
	writeErr(w, http.StatusBadGateway, "指标查询失败："+err.Error())
}

// writeLogErr 把日志源的错误分成两类：
// 过滤表达式写错（字段不支持/语法坏）→ 400，让页面就地报错；
// 其余（源不可用等）→ 500。绝不能把 400 报成 500，否则用户会以为服务挂了。
func writeLogErr(w http.ResponseWriter, prefix string, err error) {
	if logs.IsQueryError(err) {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if logs.IsFilterError(err) {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	writeErr(w, http.StatusInternalServerError, prefix+"："+err.Error())
}

func labelsKey(labels map[string]string) string {
	if len(labels) == 0 {
		return ""
	}
	var b strings.Builder
	for _, k := range sortedKeys(labels) {
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(labels[k])
		b.WriteByte('\x00')
	}
	return b.String()
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	// 分组标签顺序必须稳定，否则 key 会抖动
	for i := 1; i < len(keys); i++ {
		for j := i; j > 0 && keys[j] < keys[j-1]; j-- {
			keys[j], keys[j-1] = keys[j-1], keys[j]
		}
	}
	return keys
}

// parseStep 接受 "60s"/"5m"/"1h" 或纯数字（秒）。
func parseStep(v string) (int64, error) {
	v = strings.TrimSpace(v)
	if v == "" {
		return 0, nil
	}
	if n, ok := atoi64(v); ok {
		return n * 1000, nil
	}
	unit := v[len(v)-1]
	num, ok := atoi64(v[:len(v)-1])
	if !ok || num <= 0 {
		return 0, errStep(v)
	}
	switch unit {
	case 's':
		return num * 1000, nil
	case 'm':
		return num * 60_000, nil
	case 'h':
		return num * 3_600_000, nil
	}
	return 0, errStep(v)
}

type stepError string

func (e stepError) Error() string {
	return "step 不合法：" + string(e) + "（示例 30s / 1m / 5m）"
}

func errStep(v string) error { return stepError(v) }

func atoi64(v string) (int64, bool) {
	if v == "" {
		return 0, false
	}
	var n int64
	for i := 0; i < len(v); i++ {
		if v[i] < '0' || v[i] > '9' {
			return 0, false
		}
		n = n*10 + int64(v[i]-'0')
		if n > 1<<40 {
			return 0, false
		}
	}
	return n, true
}

// logSource 返回当前配置的日志源（fixture 演示 / internal 内部系统）。
func (s *Server) logSource() logs.Source {
	if s.logs == nil {
		return logs.EmptySource{}
	}
	return s.logs
}
