package api

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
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
	Metrics      []metrics.MetricMeta        `json:"metrics"`
	Source       string                      `json:"source"`
	Truncated    bool                        `json:"truncated"`
	Total        int                         `json:"total"`
	Limit        int                         `json:"limit"`
	Offset       int                         `json:"offset"`
	Units        []string                    `json:"units,omitempty"`
	Capabilities metrics.CatalogCapabilities `json:"capabilities"`
}

// GET /api/v1/metrics/catalog?q=&type=
//
// 过滤放在服务端：目录本身有 CatalogLimit 截断，前端拉全量再筛会筛不到被截掉的
// 指标，而且上万个名字传一次就是几 MB。q 是大小写不敏感的子串匹配，type 是
// metadata 里的类型（counter/gauge/histogram/summary）。
func (s *Server) handleMetricsCatalog(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, metricsRead) {
		return
	}
	cat, ok := s.metricsCataloger(w)
	if !ok {
		return
	}
	q := r.URL.Query()
	limit := queryInt(r, "limit", 50)
	offset := queryInt(r, "offset", 0)
	pageReq := metrics.CatalogPageRequest{
		Query: q.Get("q"), Type: q.Get("type"), Unit: q.Get("unit"), Sort: q.Get("sort"), Order: q.Get("order"),
		Limit: limit, Offset: offset,
	}
	if pager, ok := cat.(metrics.CatalogPager); ok {
		page, err := pager.CatalogPage(r.Context(), pageReq)
		if err != nil {
			writeMetricsErr(w, err)
			return
		}
		items, err := s.applyMetricOverlays(r.Context(), page.Metrics)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "读取指标显示覆盖层失败："+err.Error())
			return
		}
		writeJSON(w, 200, metricsCatalogResponse{
			Metrics: items, Source: "prometheus", Truncated: page.Truncated,
			Total: page.Total, Limit: clampInt(limit, 1, 100), Offset: maxInt(offset, 0),
			Units: page.Units, Capabilities: page.Capabilities,
		})
		return
	}
	res, err := cat.Catalog(r.Context())
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	query := strings.ToLower(strings.TrimSpace(pageReq.Query))
	typ := strings.ToLower(strings.TrimSpace(pageReq.Type))
	unit := strings.ToLower(strings.TrimSpace(pageReq.Unit))
	out := make([]metrics.MetricMeta, 0, len(res.Metrics))
	for _, m := range res.Metrics {
		if query != "" && !strings.Contains(strings.ToLower(m.Name), query) {
			continue
		}
		if typ != "" && strings.ToLower(m.Type) != typ {
			continue
		}
		if unit != "" && strings.ToLower(strings.TrimSpace(m.Unit)) != unit {
			continue
		}
		out = append(out, m)
	}
	total := len(out)
	if offset > total {
		offset = total
	}
	end := offset + clampInt(limit, 1, 100)
	if end > total {
		end = total
	}
	items, err := s.applyMetricOverlays(r.Context(), out[offset:end])
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取指标显示覆盖层失败："+err.Error())
		return
	}
	writeJSON(w, 200, metricsCatalogResponse{
		Metrics: items, Source: "prometheus", Truncated: res.Truncated || end < total,
		Total: total, Limit: clampInt(limit, 1, 100), Offset: maxInt(offset, 0),
		Capabilities: metrics.CatalogCapabilities{Search: true},
	})
}

func (s *Server) applyMetricOverlays(ctx context.Context, items []metrics.MetricMeta) ([]metrics.MetricMeta, error) {
	if s.ctl == nil || len(items) == 0 {
		return items, nil
	}
	overlays, err := s.ctl.ListMetricOverlays(ctx, "prometheus")
	if err != nil {
		return nil, err
	}
	byMetric := make(map[string]control.MetricOverlay, len(overlays))
	for _, overlay := range overlays {
		byMetric[overlay.Metric] = overlay
	}
	out := make([]metrics.MetricMeta, len(items))
	copy(out, items)
	for i := range out {
		overlay, ok := byMetric[out[i].Name]
		if !ok {
			continue
		}
		if overlay.Description != nil {
			out[i].Help = *overlay.Description
		}
		if overlay.Unit != nil {
			out[i].Unit = *overlay.Unit
		}
	}
	return out, nil
}

// GET /api/v1/metrics/{name}/metadata
//
// 名字先校验再打到后端：非法名字（带引号、斜杠、花括号）会被拼进路径与 match[]，
// 必须在这里拦住，而不是指望上游报错。
func (s *Server) handleMetricMetadata(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, metricsRead) {
		return
	}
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
	response := metricMetadataResponse{
		Name: detail.Name, Type: detail.Type, Help: detail.Help, Unit: detail.Unit, Labels: detail.Labels,
		Source:    metricMetadataSource{Type: detail.Type, Help: detail.Help, Unit: detail.Unit, Labels: detail.Labels},
		Effective: metricMetadataSource{Type: detail.Type, Help: detail.Help, Unit: detail.Unit, Labels: detail.Labels},
	}
	if s.ctl != nil {
		overlay, err := s.ctl.GetMetricOverlay(r.Context(), "prometheus", name)
		if err == nil {
			response.Overlay = &overlay
			if overlay.Description != nil {
				response.Effective.Help = *overlay.Description
				response.Help = *overlay.Description
			}
			if overlay.Unit != nil {
				response.Effective.Unit = *overlay.Unit
				response.Unit = *overlay.Unit
			}
			response.Effective.Alias = overlay.Alias
			response.Effective.PreferredVisualization = overlay.PreferredVisualization
		} else if !errors.Is(err, control.ErrMetricOverlayNotFound) {
			writeErr(w, http.StatusInternalServerError, "读取指标显示覆盖层失败："+err.Error())
			return
		}
	}
	writeJSON(w, 200, response)
}

type metricMetadataSource struct {
	Type                   string                `json:"type"`
	Help                   string                `json:"help"`
	Unit                   string                `json:"unit"`
	Alias                  *string               `json:"alias,omitempty"`
	PreferredVisualization *string               `json:"preferred_visualization,omitempty"`
	Labels                 []metrics.MetricLabel `json:"labels,omitempty"`
}

type metricMetadataResponse struct {
	Name      string                 `json:"name"`
	Type      string                 `json:"type"`
	Help      string                 `json:"help"`
	Unit      string                 `json:"unit"`
	Labels    []metrics.MetricLabel  `json:"labels"`
	Source    metricMetadataSource   `json:"source"`
	Overlay   *control.MetricOverlay `json:"overlay,omitempty"`
	Effective metricMetadataSource   `json:"effective"`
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
