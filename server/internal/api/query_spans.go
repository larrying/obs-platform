package api

import (
	"net/http"
	"strconv"
	"strings"
	"time"
)

// POST /api/v1/query {signal:"spans"} —— span 级时间序列（模型/智能体/工具曲线）。
//
// 与 traces 分支的区别：traces 的一条曲线 = 每个桶里的链路数；spans 的一条曲线 =
// 每个桶里的「模型调用 / 工具调用」等 span 指标，支持 count/errors/avg/p95/tokens/cost。
// 数据来自 metrics_1m（1 分钟 rollup），不扫明细。
type spanMetricSpec struct {
	key string
}

var spanMetricKeys = map[string]bool{
	"count": true, "errors": true, "avg_ms": true, "p95_ms": true,
	"tokens_in": true, "tokens_out": true, "tokens": true, "cost_usd": true,
}

type spanSeriesPointOut struct {
	Labels map[string]string `json:"labels"`
	Points []map[string]any  `json:"points"`
}

func (s *Server) querySpans(w http.ResponseWriter, r *http.Request, req queryRequest, stepMs int64, began time.Time) {
	if s.st == nil {
		writeErr(w, http.StatusServiceUnavailable, "span 查询不可用：进程内没有 traces 存储")
		return
	}
	kind := req.RequestType
	if kind == "" {
		if stepMs > 0 {
			kind = "series"
		} else {
			kind = "scalar"
		}
	}
	if kind == "rows" {
		writeErr(w, http.StatusBadRequest,
			"signal=spans 只支持 series|scalar（明细行请用 signal=traces 或 GET /api/v1/traces）")
		return
	}
	// 指标白名单：拼错的指标名会让整条曲线静默为空，直接 400 更省事。
	metrics := req.Metrics
	if len(metrics) == 0 {
		metrics = []string{"count"}
	}
	for _, m := range metrics {
		if !spanMetricKeys[m] {
			writeErr(w, http.StatusBadRequest,
				"未知 metric："+m+"（可选 count|errors|avg_ms|p95_ms|tokens_in|tokens_out|tokens|cost_usd）")
			return
		}
	}
	f, err := traceFilter(req, 0)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if kind == "series" && stepMs <= 0 {
		writeErr(w, http.StatusBadRequest,
			"span 时间序列需要 step（示例 60s / 5m）：没有 step 无法确定图表分辨率")
		return
	}
	// 90 天护栏：与 GET 路径一致，避免一个 URL 打穿 rollup 全表。
	if req.To-req.From > 90*24*3600_000 {
		writeErr(w, http.StatusBadRequest, "时间窗超过 90 天：请缩小 from/to（护栏与 GET /api/v1/traces 一致）")
		return
	}
	// groupBy 去重：重复维度会生成重复 SQL 别名（model, model → 报 sqlite 语法错）。
	seen := map[string]bool{}
	dedup := req.GroupBy[:0]
	spanGroupFields := map[string]bool{"service": true, "agent": true, "model": true, "kind": true, "tool": true, "status": true, "namespace": true, "env": true}
	for _, g := range req.GroupBy {
		k := strings.ToLower(strings.TrimSpace(g))
		if k == "" || seen[k] {
			continue
		}
		if !spanGroupFields[k] {
			writeErr(w, http.StatusBadRequest, "spans 不支持按 "+strconv.Quote(g)+" 分组；支持：service agent model kind tool status namespace env")
			return
		}
		seen[k] = true
		dedup = append(dedup, k)
	}
	req.GroupBy = dedup
	if kind == "series" && len(req.GroupBy) > 2 {
		writeErr(w, http.StatusBadRequest, "groupBy 最多 2 个维度（再多曲线画不清，也拖慢聚合）")
		return
	}
	if kind == "scalar" && len(req.GroupBy) > 0 {
		writeErr(w, http.StatusBadRequest, "requestType=scalar 是一个数，不接受 groupBy；分组曲线请用 requestType=series")
		return
	}
	if kind == "scalar" {
		// 整窗一个桶：step=窗口长度，然后按维度合并。
		stepMs = req.To - req.From
		if stepMs < 60_000 {
			stepMs = 60_000
		}
	}
	rows, err := s.st.SpanSeries(r.Context(), f, req.GroupBy, stepMs)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	// 按 labels 归并成多条曲线
	type acc struct {
		labels map[string]string
		points []map[string]any
	}
	order := []string{}
	byKey := map[string]*acc{}
	for _, row := range rows {
		key := labelsKeyOf(row.Labels)
		a := byKey[key]
		if a == nil {
			a = &acc{labels: row.Labels}
			byKey[key] = a
			order = append(order, key)
		}
		p := map[string]any{"ts_ms": row.BucketMs}
		for _, m := range metrics {
			switch m {
			case "count":
				p["count"] = row.Count
			case "errors":
				p["errors"] = row.Errors
			case "avg_ms":
				p["avg_ms"] = row.AvgMs
			case "p95_ms":
				p["p95_ms"] = row.P95
			case "tokens_in":
				p["tokens_in"] = row.TokensIn
			case "tokens_out":
				p["tokens_out"] = row.TokensOut
			case "tokens":
				p["tokens"] = row.TokensIn + row.TokensOut
			case "cost_usd":
				p["cost_usd"] = row.CostUSD
			}
		}
		a.points = append(a.points, p)
	}
	if kind == "scalar" {
		var total float64
		for _, key := range order {
			for _, p := range byKey[key].points {
				if v, ok := p[metrics[0]].(float64); ok {
					total += v
				} else if v, ok := p[metrics[0]].(int64); ok {
					total += float64(v)
				}
			}
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"type": "scalar", "value": total, "metric": metrics[0],
			"stats": queryStats{DurationMs: time.Since(began).Milliseconds()},
		})
		return
	}
	out := make([]spanSeriesPointOut, 0, len(order))
	for _, key := range order {
		out = append(out, spanSeriesPointOut{Labels: byKey[key].labels, Points: byKey[key].points})
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"type": "series", "series": out,
		"stats": queryStats{StepMs: stepMs, DurationMs: time.Since(began).Milliseconds()},
	})
}

// labelsKeyOf 生成稳定 key（维度顺序固定：按 key 排序，避免 groupBy 顺序不同产生重复曲线）。
func labelsKeyOf(m map[string]string) string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	// 维度很少（≤2），插入排序足够
	for i := 1; i < len(keys); i++ {
		for j := i; j > 0 && keys[j] < keys[j-1]; j-- {
			keys[j], keys[j-1] = keys[j-1], keys[j]
		}
	}
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k)
		b.WriteByte(0x1f)
		b.WriteString(m[k])
		b.WriteByte(0x1e)
	}
	return b.String()
}
