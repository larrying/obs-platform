package api

import (
	"net/http"
	"strings"
)

type dashboardAction string

const (
	metricsRead       dashboardAction = "metrics:read"
	dashboardRead     dashboardAction = "dashboard:read"
	dashboardWrite    dashboardAction = "dashboard:write"
	dashboardImport   dashboardAction = "dashboard:import"
	dashboardExport   dashboardAction = "dashboard:export"
	savedViewRead     dashboardAction = "saved_view:read"
	savedViewWrite    dashboardAction = "saved_view:write"
	savedViewShare    dashboardAction = "saved_view:share"
	overlayWrite      dashboardAction = "metric_overlay:write"
	apmRead           dashboardAction = "apm:read"
	apmFunnelWrite    dashboardAction = "apm:funnel:write"
	apmExceptionWrite dashboardAction = "apm:exception:write"
	serviceTypeWrite  dashboardAction = "service_type:write"
)

// canControl checks the small action table used by dashboards and metric
// overlays. Service/API-key principals are read-only until key scopes exist:
// being an admin-role API credential must not silently grant control-plane
// writes.
func canControl(r *http.Request, action dashboardAction) (bool, string) {
	p := userOf(r)
	role := strings.ToLower(strings.TrimSpace(p.Role))
	user := strings.ToLower(strings.TrimSpace(p.User))
	service := user == "api" || user == "portal" || user == "ingest"
	if service {
		if action == dashboardRead || action == metricsRead || action == savedViewRead || action == apmRead {
			return true, ""
		}
		return false, "服务凭证默认只读；当前尚未配置控制面 action scopes"
	}
	switch action {
	case metricsRead:
		switch role {
		case "admin", "platform", "ops", "dev", "anonymous":
			return true, ""
		}
	case dashboardRead:
		switch role {
		case "admin", "platform", "ops", "dev", "anonymous":
			return true, ""
		}
	case dashboardWrite:
		switch role {
		case "admin", "platform", "ops":
			return true, ""
		}
	case dashboardImport:
		switch role {
		case "admin", "platform":
			return true, ""
		}
	case dashboardExport:
		switch role {
		case "admin", "platform", "ops":
			return true, ""
		}
	case savedViewRead:
		switch role {
		case "admin", "platform", "ops", "dev", "anonymous":
			return true, ""
		}
	case savedViewWrite:
		// Ownership is checked on the object by the Saved View API. A role
		// merely being authenticated is sufficient to write its own views.
		switch role {
		case "admin", "platform", "ops", "dev":
			return true, ""
		}
	case savedViewShare:
		switch role {
		case "admin", "platform", "ops":
			return true, ""
		}
	case overlayWrite:
		switch role {
		case "admin", "platform":
			return true, ""
		}
	case apmRead:
		switch role {
		case "admin", "platform", "ops", "dev", "anonymous":
			return true, ""
		}
	case apmFunnelWrite, apmExceptionWrite:
		switch role {
		case "admin", "platform", "ops":
			return true, ""
		}
	case serviceTypeWrite:
		switch role {
		case "admin", "platform":
			return true, ""
		}
	}
	return false, "当前角色无权执行 " + string(action)
}

func requireControl(w http.ResponseWriter, r *http.Request, action dashboardAction) bool {
	ok, reason := canControl(r, action)
	if !ok {
		writeErr(w, http.StatusForbidden, reason)
	}
	return ok
}
