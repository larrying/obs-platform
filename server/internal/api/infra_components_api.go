package api

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/obsplatform/obs/server/internal/infra/components"
)

const infraComponentTimeout = 6 * time.Second

func (s *Server) infraComponentRoutes() {
	s.mux.HandleFunc("GET /api/v1/infra/{kind}", s.handleInfraComponents)
	s.mux.HandleFunc("GET /api/v1/infra/{kind}/{component}/overview", s.handleInfraComponentOverview)
	s.mux.HandleFunc("GET /api/v1/infra/{kind}/{component}/instances", s.handleInfraComponentInstances)
	s.mux.HandleFunc("GET /api/v1/infra/{kind}/{component}/instances/{instance}/series", s.handleInfraComponentSeries)
}

func normalizeInfraRegistryKind(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "host":
		return "host"
	case "container":
		return "container"
	case "db":
		return "db"
	case "middleware":
		return "middleware"
	default:
		return ""
	}
}

func (s *Server) infraComponentExecutor(w http.ResponseWriter, r *http.Request) (*components.Executor, context.Context, context.CancelFunc, bool) {
	src, err := newMetricsSourceFromEnv(s.cfg)
	if err != nil {
		writeMetricsErr(w, err)
		return nil, nil, nil, false
	}
	ctx, cancel := context.WithTimeout(r.Context(), infraComponentTimeout)
	return components.NewExecutor(src), ctx, cancel, true
}

func (s *Server) handleInfraComponents(w http.ResponseWriter, r *http.Request) {
	kind := normalizeInfraRegistryKind(r.PathValue("kind"))
	if kind == "" {
		writeErr(w, http.StatusNotFound, "未知基础设施类型")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"kind": kind, "source": "prometheus", "components": components.List(kind),
	})
}

func (s *Server) handleInfraComponentOverview(w http.ResponseWriter, r *http.Request) {
	kind := normalizeInfraRegistryKind(r.PathValue("kind"))
	component := strings.ToLower(strings.TrimSpace(r.PathValue("component")))
	spec, ok := components.Get(kind, component)
	if !ok {
		writeErr(w, http.StatusNotFound, "未知基础设施组件")
		return
	}
	from, to, err := parseRange(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "时间范围不合法："+err.Error())
		return
	}
	exec, ctx, cancel, ok := s.infraComponentExecutor(w, r)
	if !ok {
		return
	}
	defer cancel()

	var connected bool
	var instances []components.InstanceRow
	var kpis []components.KPI
	var wg sync.WaitGroup
	var overviewSeries []components.SeriesResult
	wg.Add(4)
	go func() {
		defer wg.Done()
		connected, _, _ = exec.Presence(ctx, spec, to)
	}()
	go func() {
		defer wg.Done()
		kpis, _ = exec.Overview(ctx, spec, to)
	}()
	go func() {
		defer wg.Done()
		instances, _ = exec.Instances(ctx, spec, to, strings.TrimSpace(r.URL.Query().Get("q")))
	}()
	go func() {
		defer wg.Done()
		overviewSeries, _ = exec.OverviewSeries(ctx, spec, from, to, stepFor(from, to))
	}()
	wg.Wait()
	top := instances
	if len(top) > 10 {
		top = top[:10]
	}
	message := ""
	if !connected {
		message = "未检测到 " + spec.Exporter + " 指标；请确认 exporter 已接入并由 Prometheus 抓取"
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"kind": spec.Kind, "component": spec.ID, "display_name": spec.DisplayName,
		"exporter": spec.Exporter, "connected": connected,
		"presence": map[string]any{"query": spec.PresenceQuery, "supported": true, "message": message},
		"spec":     spec, "kpis": kpis, "overview_series": overviewSeries,
		"top_instances": top, "instance_count": len(instances),
	})
}

func (s *Server) handleInfraComponentInstances(w http.ResponseWriter, r *http.Request) {
	kind := normalizeInfraRegistryKind(r.PathValue("kind"))
	component := strings.ToLower(strings.TrimSpace(r.PathValue("component")))
	spec, ok := components.Get(kind, component)
	if !ok {
		writeErr(w, http.StatusNotFound, "未知基础设施组件")
		return
	}
	_, to, err := parseRange(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "时间范围不合法："+err.Error())
		return
	}
	exec, ctx, cancel, ok := s.infraComponentExecutor(w, r)
	if !ok {
		return
	}
	defer cancel()
	rows, err := exec.Instances(ctx, spec, to, strings.TrimSpace(r.URL.Query().Get("q")))
	if err != nil {
		writeInfraComponentErr(w, err)
		return
	}
	status := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("status")))
	if status != "" && status != "up" {
		// Instances are discovered from the presence query at ToMs, so every
		// returned row is currently up. Unknown/down rows are not fabricated.
		rows = []components.InstanceRow{}
	}
	limit := clampInt(queryInt(r, "limit", 50), 1, 500)
	offset := maxInt(queryInt(r, "offset", 0), 0)
	total := len(rows)
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"kind": spec.Kind, "component": spec.ID, "items": rows[offset:end],
		"total": total, "limit": limit, "offset": offset,
	})
}

func (s *Server) handleInfraComponentSeries(w http.ResponseWriter, r *http.Request) {
	kind := normalizeInfraRegistryKind(r.PathValue("kind"))
	component := strings.ToLower(strings.TrimSpace(r.PathValue("component")))
	spec, ok := components.Get(kind, component)
	if !ok {
		writeErr(w, http.StatusNotFound, "未知基础设施组件")
		return
	}
	instance := strings.TrimSpace(r.PathValue("instance"))
	if !components.ValidInstanceName(instance) {
		writeErr(w, http.StatusBadRequest, "非法实例名")
		return
	}
	from, to, err := parseRange(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "时间范围不合法："+err.Error())
		return
	}
	exec, ctx, cancel, ok := s.infraComponentExecutor(w, r)
	if !ok {
		return
	}
	defer cancel()
	step := stepFor(from, to)
	series, err := exec.InstanceSeries(ctx, spec, instance, from, to, step)
	if err != nil {
		writeInfraComponentErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"kind": spec.Kind, "component": spec.ID, "instance": instance,
		"from": from, "to": to, "step_ms": step, "series": series,
	})
}

func writeInfraComponentErr(w http.ResponseWriter, err error) {
	if errors.Is(err, context.DeadlineExceeded) {
		writeErr(w, http.StatusGatewayTimeout, "基础设施指标查询超时")
		return
	}
	writeErr(w, http.StatusBadGateway, "基础设施指标查询失败："+err.Error())
}
