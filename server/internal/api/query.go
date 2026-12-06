package api

import (
	"net/http"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/logs"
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

type queryRequest struct {
	Signal       string             `json:"signal"`       // logs | metrics | traces
	From         int64              `json:"from"`         // ms epoch，含
	To           int64              `json:"to"`           // ms epoch，不含
	Filter       string             `json:"filter"`       // 过滤 DSL
	GroupBy      []string           `json:"groupBy"`      // 分组维度
	Aggregations []queryAggregation `json:"aggregations"` // 聚合
	Step         string             `json:"step"`         // "60s"/"5m"；空=整窗
	Limit        int                `json:"limit"`        // rows / 分组数上限
	Order        string             `json:"order"`        // desc（默认）| asc
	RequestType  string             `json:"requestType"`  // scalar | series | rows（可省，按 step/limit 推断）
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
	Type   string             `json:"type"`
	Value  int64              `json:"value,omitempty"`
	Series []querySeriesPoint `json:"series,omitempty"`
	Rows   []logs.Record      `json:"rows,omitempty"`
	Next   string             `json:"nextCursor,omitempty"`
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
	case "metrics", "traces":
		// 明确回答"未接入"，不给一个看起来成功的空结果。
		writeErr(w, http.StatusNotImplemented,
			"signal="+req.Signal+" 的统一查询尚未接入（当前仅 logs）；该信号继续走各自的分页接口")
	default:
		writeErr(w, http.StatusBadRequest, "未知 signal："+req.Signal+"（可选 logs|metrics|traces）")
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
		rows, err := src.Rows(r.Context(), q)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "日志查询失败："+err.Error())
			return
		}
		if rows == nil {
			rows = []logs.Record{}
		}
		writeJSON(w, 200, queryResponse{
			Type:  "rows",
			Rows:  rows,
			Stats: queryStats{RowsScanned: int64(len(rows)), DurationMs: time.Since(began).Milliseconds()},
		})

	case "series":
		// 时间序列走"分桶 + 分组"的聚合，一次调用拿全所有分组。
		rows, err := src.Aggregate(r.Context(), q)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "日志聚合失败："+err.Error())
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
		writeJSON(w, 200, queryResponse{
			Type:   "series",
			Series: series,
			Stats:  queryStats{RowsScanned: scanned, DurationMs: time.Since(began).Milliseconds(), StepMs: stepMs},
		})

	default: // scalar
		rows, err := src.Aggregate(r.Context(), q)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "日志聚合失败："+err.Error())
			return
		}
		var total int64
		for _, row := range rows {
			total += row.Count
		}
		writeJSON(w, 200, queryResponse{
			Type:  "scalar",
			Value: total,
			Stats: queryStats{RowsScanned: total, DurationMs: time.Since(began).Milliseconds()},
		})
	}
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
