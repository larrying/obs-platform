package api

import (
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/metrics"
)

// ---------------------------------------------------------------------------
// 指标目录：GET /api/v1/metrics/catalog、GET /api/v1/metrics/{name}/metadata
// ---------------------------------------------------------------------------
//
// 本平台不接入指标（采集与存储在既有监控系统里），所以这两个端点只把 Prometheus
// 协议的元数据端点翻译成页面要的形状：目录（搜索/下拉）与单指标详情（label 取值）。
// 数据源配置、鉴权与错误翻译全部复用 /api/v1/query 的那一套
// （newMetricsSourceFromEnv / writeMetricsErr），未配置一律 503。

// metricsCatalogResponse 是 /api/v1/metrics/catalog 的响应体。
// source 固定 prometheus：本平台只查询既有 Prometheus 协议端点。
type metricsCatalogResponse struct {
	Metrics   []metrics.MetricMeta `json:"metrics"`
	Source    string               `json:"source"`
	Truncated bool                 `json:"truncated"`
}

// GET /api/v1/metrics/catalog?q=&type=
//
// 过滤放在服务端：目录本身有 CatalogLimit 截断，前端拉全量再筛会筛不到被截掉的
// 指标，而且上万个名字传一次就是几 MB。q 是大小写不敏感的子串匹配，type 是
// metadata 里的类型（counter/gauge/histogram/summary）。
func (s *Server) handleMetricsCatalog(w http.ResponseWriter, r *http.Request) {
	cat, ok := s.metricsCataloger(w)
	if !ok {
		return
	}
	res, err := cat.Catalog(r.Context())
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	q := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("q")))
	typ := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("type")))
	out := make([]metrics.MetricMeta, 0, len(res.Metrics))
	for _, m := range res.Metrics {
		if q != "" && !strings.Contains(strings.ToLower(m.Name), q) {
			continue
		}
		if typ != "" && strings.ToLower(m.Type) != typ {
			continue
		}
		out = append(out, m)
	}
	writeJSON(w, 200, metricsCatalogResponse{Metrics: out, Source: "prometheus", Truncated: res.Truncated})
}

// GET /api/v1/metrics/{name}/metadata
//
// 名字先校验再打到后端：非法名字（带引号、斜杠、花括号）会被拼进路径与 match[]，
// 必须在这里拦住，而不是指望上游报错。
func (s *Server) handleMetricMetadata(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !metrics.ValidMetricName(name) {
		writeErr(w, http.StatusBadRequest,
			"非法指标名："+name+"（只允许 [a-zA-Z_:][a-zA-Z0-9_:]*）")
		return
	}
	cat, ok := s.metricsCataloger(w)
	if !ok {
		return
	}
	detail, err := cat.LabelDetail(r.Context(), name)
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	writeJSON(w, 200, detail)
}

// metricsCataloger 复用 /api/v1/query 的数据源构造与错误翻译：未配置 → 503
// （文案一致），配置了但后端不可用 → 502。
func (s *Server) metricsCataloger(w http.ResponseWriter) (metrics.Cataloger, bool) {
	src, err := newMetricsSourceFromEnv(s.cfg)
	if err != nil {
		writeMetricsErr(w, err)
		return nil, false
	}
	cat, ok := src.(metrics.Cataloger)
	if !ok {
		// 当前唯一的实现（Prometheus 协议）都有目录能力，这里只是接口断言兜底。
		writeErr(w, http.StatusNotImplemented, "当前指标后端不支持指标目录")
		return nil, false
	}
	return cat, true
}
