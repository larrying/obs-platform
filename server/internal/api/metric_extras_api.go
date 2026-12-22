package api

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/metricquery"
	"github.com/obsplatform/obs/server/internal/metrics"
)

func (s *Server) metricExtraRoutes() {
	s.mux.HandleFunc("PUT /api/v1/metrics/{name}/overlay", s.handleMetricOverlay)
	s.mux.HandleFunc("DELETE /api/v1/metrics/{name}/overlay", s.handleMetricOverlay)
	s.mux.HandleFunc("GET /api/v1/metrics/{name}/stats", s.handleMetricStats)
	s.mux.HandleFunc("GET /api/v1/metrics/{name}/references", s.handleMetricReferences)
	s.mux.HandleFunc("POST /api/v1/metrics/inspect", s.handleMetricInspect)
}

func (s *Server) handleMetricOverlay(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, overlayWrite) {
		return
	}
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	name := r.PathValue("name")
	if !metrics.ValidMetricName(name) {
		writeErr(w, http.StatusBadRequest, "非法指标名："+name)
		return
	}
	switch r.Method {
	case http.MethodPut:
		var body struct {
			Description            *string `json:"description"`
			Unit                   *string `json:"unit"`
			Alias                  *string `json:"alias"`
			PreferredVisualization *string `json:"preferred_visualization"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
			return
		}
		if strings.TrimSpace(deref(body.Description)) == "" &&
			strings.TrimSpace(deref(body.Unit)) == "" &&
			strings.TrimSpace(deref(body.Alias)) == "" &&
			strings.TrimSpace(deref(body.PreferredVisualization)) == "" {
			writeErr(w, http.StatusBadRequest, "覆盖层至少需要 description/unit/alias/preferred_visualization 之一")
			return
		}
		overlay, err := s.ctl.UpsertMetricOverlay(r.Context(), control.MetricOverlay{
			Source: "prometheus", Metric: name,
			Description: trimPtr(body.Description), Unit: trimPtr(body.Unit),
			Alias: trimPtr(body.Alias), PreferredVisualization: trimPtr(body.PreferredVisualization),
		}, userOf(r).User)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "保存指标覆盖层失败："+err.Error())
			return
		}
		s.auditDashboard(r, "metric.overlay.update", name, "source=prometheus")
		writeJSON(w, http.StatusOK, map[string]any{"overlay": overlay})
	case http.MethodDelete:
		err := s.ctl.DeleteMetricOverlay(r.Context(), "prometheus", name)
		if errors.Is(err, control.ErrMetricOverlayNotFound) {
			writeErr(w, http.StatusNotFound, "该指标没有平台覆盖层")
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "删除指标覆盖层失败："+err.Error())
			return
		}
		s.auditDashboard(r, "metric.overlay.delete", name, "source=prometheus")
		writeJSON(w, http.StatusOK, map[string]any{"deleted": name})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func deref(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}

func trimPtr(v *string) *string {
	if v == nil {
		return nil
	}
	s := strings.TrimSpace(*v)
	if s == "" {
		return nil
	}
	if len(s) > 2000 {
		s = string([]rune(s)[:2000])
	}
	return &s
}

func (s *Server) handleMetricStats(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, metricsRead) {
		return
	}
	name := r.PathValue("name")
	if !metrics.ValidMetricName(name) {
		writeErr(w, http.StatusBadRequest, "非法指标名："+name)
		return
	}
	stats, supported, reason := metrics.MetricStats{}, false, "当前 Prometheus 数据源不提供 samples / timeseries / last received 统计"
	if src, err := newMetricsSourceFromEnv(s.cfg); err == nil {
		stats, supported, reason = metricStatsForSource(r.Context(), src, name)
	} else {
		reason = err.Error()
	}
	writeJSON(w, http.StatusOK, metricStatsPayload(name, stats, supported, reason))
}

func metricStatsPayload(name string, stats metrics.MetricStats, supported bool, reason string) map[string]any {
	resp := map[string]any{
		"metric":       name,
		"supported":    supported,
		"reason":       reason,
		"capabilities": metrics.CatalogCapabilities{Search: true, Stats: supported, Temporality: false},
	}
	if supported {
		resp["samples"] = stats.Samples
		resp["series"] = stats.Series
		resp["last_received_ms"] = stats.LastReceivedMs
	}
	return resp
}

func metricStatsForSource(ctx context.Context, src metrics.Source, name string) (metrics.MetricStats, bool, string) {
	provider, ok := src.(metrics.StatsProvider)
	if !ok {
		return metrics.MetricStats{}, false, "当前 Prometheus 数据源不提供 samples / timeseries / last received 统计"
	}
	stats, supported, err := provider.MetricStats(ctx, name)
	if err != nil {
		return metrics.MetricStats{}, false, "读取指标统计失败：" + err.Error()
	}
	if !supported {
		return metrics.MetricStats{}, false, "当前 Prometheus 数据源不提供 samples / timeseries / last received 统计"
	}
	return stats, true, ""
}

func (s *Server) handleMetricReferences(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, metricsRead) {
		return
	}
	name := r.PathValue("name")
	if !metrics.ValidMetricName(name) {
		writeErr(w, http.StatusBadRequest, "非法指标名："+name)
		return
	}
	dashboards := []control.DashboardReference{}
	if s.ctl != nil {
		var err error
		dashboards, err = s.ctl.DashboardReferences(r.Context(), name)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "查询仪表盘引用失败："+err.Error())
			return
		}
	}
	alerts := []map[string]any{}
	for _, m := range s.loadMonitors(r) {
		if m.Kind != monitorKindMetric {
			continue
		}
		if strings.EqualFold(strings.TrimSpace(m.Metric), name) {
			alerts = append(alerts, map[string]any{
				"id": m.ID, "name": m.Name, "kind": m.Kind, "enabled": m.Enabled,
			})
		}
	}
	truncated := len(dashboards) > 50 || len(alerts) > 50
	if len(dashboards) > 50 {
		dashboards = dashboards[:50]
	}
	if len(alerts) > 50 {
		alerts = alerts[:50]
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"metric": name, "dashboards": dashboards, "alerts": alerts, "truncated": truncated,
	})
}

func (s *Server) handleMetricInspect(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, metricsRead) {
		return
	}
	var body struct {
		Target metricquery.PromQuery `json:"target"`
		From   int64                 `json:"from"`
		To     int64                 `json:"to"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	if body.To-body.From > metricquery.MaxInspectWindowMs {
		writeErr(w, http.StatusBadRequest, "Inspect 时间窗最多 30 分钟")
		return
	}
	plan, err := metricquery.Plan(body.Target, metricquery.PlanContext{
		FromMs: body.From, ToMs: body.To, SeriesLimit: 50, MaxDataPoints: 500,
	})
	if err != nil {
		writeMetricQueryPlanErr(w, err)
		return
	}
	src, err := newMetricsSourceFromEnv(s.cfg)
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()
	started := time.Now()
	series, err := src.Range(ctx, metrics.Query{
		Expr: plan.Expr, FromMs: plan.FromMs, ToMs: plan.ToMs, StepMs: plan.StepMs,
	})
	if err != nil {
		writeMetricsErr(w, err)
		return
	}
	normalized := make([]metricquery.Series, 0, len(series))
	for _, item := range series {
		pts := item.Points
		if len(pts) > 5000 {
			pts = pts[:5000]
		}
		normalized = append(normalized, metricquery.Series{Labels: item.Labels, Points: pts})
	}
	result := metricquery.Normalize(plan.RefID, normalized, 50, false, time.Since(started).Milliseconds())
	if len(series) > 50 {
		result.Meta.Truncated = true
	}
	result.Meta.EffectiveStepMs = plan.StepMs
	writeJSON(w, http.StatusOK, map[string]any{"result": result, "query": plan.Expr, "stepMs": plan.StepMs})
}

func writeMetricQueryPlanErr(w http.ResponseWriter, err error) {
	var qe *metricquery.Error
	if errors.As(err, &qe) {
		writeErr(w, qe.Status, qe.Message)
		return
	}
	writeErr(w, http.StatusBadRequest, err.Error())
}
