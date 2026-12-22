package api

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
	dashpkg "github.com/obsplatform/obs/server/internal/dashboard"
	"github.com/obsplatform/obs/server/internal/store"
)

func (s *Server) dashboardRoutes() {
	s.mux.HandleFunc("GET /api/v1/platform/dashboards", s.handleDashboards)
	s.mux.HandleFunc("POST /api/v1/platform/dashboards", s.handleDashboards)
	s.mux.HandleFunc("GET /api/v1/platform/dashboards/related", s.handleRelatedDashboards)
	s.mux.HandleFunc("POST /api/v1/platform/dashboards/import", s.handleImportDashboard)
	s.mux.HandleFunc("POST /api/v1/platform/dashboards/query", s.handleDashboardQuery)
	s.mux.HandleFunc("POST /api/v1/platform/dashboards/variables/query", s.handleDashboardVariableQuery)
	s.mux.HandleFunc("GET /api/v1/platform/dashboards/{uid}", s.handleDashboardByID)
	s.mux.HandleFunc("PUT /api/v1/platform/dashboards/{uid}", s.handleDashboardByID)
	s.mux.HandleFunc("DELETE /api/v1/platform/dashboards/{uid}", s.handleDashboardByID)
	s.mux.HandleFunc("GET /api/v1/platform/dashboards/{uid}/export", s.handleDashboardExport)
	s.mux.HandleFunc("PUT /api/v1/platform/dashboards/{uid}/star", s.handleDashboardStar)
	s.mux.HandleFunc("DELETE /api/v1/platform/dashboards/{uid}/star", s.handleDashboardStar)
	s.mux.HandleFunc("POST /api/v1/platform/dashboards/{uid}/clone", s.handleDashboardClone)
	s.mux.HandleFunc("GET /api/v1/platform/dashboards/{uid}/versions", s.handleDashboardVersions)
	s.mux.HandleFunc("GET /api/v1/platform/dashboards/{uid}/versions/{version}", s.handleDashboardVersion)
	s.mux.HandleFunc("POST /api/v1/platform/dashboards/{uid}/versions/{version}/restore", s.handleDashboardRestore)
	s.mux.HandleFunc("PUT /api/v1/platform/dashboards/{uid}/links", s.handleDashboardLinks)
	s.mux.HandleFunc("POST /api/v1/platform/dashboards/{uid}/default", s.handleDashboardDefault)
	s.mux.HandleFunc("DELETE /api/v1/platform/dashboards/{uid}/default", s.handleDashboardDefault)
}

func (s *Server) handleDashboards(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	switch r.Method {
	case http.MethodGet:
		if !requireControl(w, r, dashboardRead) {
			return
		}
		q := r.URL.Query()
		limit := queryInt(r, "limit", 50)
		offset := queryInt(r, "offset", 0)
		items, total, err := s.ctl.ListDashboardsFiltered(r.Context(), control.DashboardListFilter{
			Query: q.Get("q"), Tag: q.Get("tag"),
			Starred:    q.Get("starred") == "1" || q.Get("starred") == "true",
			Datasource: q.Get("datasource_type"), PanelType: q.Get("panel_type"),
			CreatedBy: q.Get("created_by"), Sort: q.Get("sort"), Order: q.Get("order"),
			UserID: userOf(r).User, Limit: limit, Offset: offset,
		})
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "读取仪表盘列表失败："+err.Error())
			return
		}
		facets, facetErr := s.ctl.ListDashboardFacets(r.Context())
		if facetErr != nil {
			writeErr(w, http.StatusInternalServerError, "读取仪表盘筛选项失败："+facetErr.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"items": items, "total": total, "limit": clampInt(limit, 1, 100), "offset": maxInt(offset, 0),
			"facets": facets,
		})
	case http.MethodPost:
		if !requireControl(w, r, dashboardWrite) {
			return
		}
		var body map[string]any
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
			return
		}
		doc, _ := body["doc"].(map[string]any)
		if doc == nil {
			doc = map[string]any{"schemaVersion": dashpkg.ClassicSchemaVersion, "panels": []any{}}
		}
		title := strings.TrimSpace(asStringValue(body["title"]))
		if title == "" {
			title = "未命名仪表盘"
		}
		desc := asStringValue(body["description"])
		tags := anyStringSlice(body["tags"])
		doc["title"], doc["description"], doc["tags"] = title, desc, tags
		rec, err := s.ctl.CreateDashboard(r.Context(), doc, title, desc, tags, userOf(r).User)
		if err != nil {
			if errors.Is(err, control.ErrDashboardExists) {
				writeJSON(w, http.StatusConflict, map[string]any{
					"error": "仪表盘 UID 已存在：" + asStringValue(doc["uid"]),
					"code":  "already-exists",
				})
				return
			}
			writeErr(w, http.StatusInternalServerError, "创建仪表盘失败："+err.Error())
			return
		}
		s.auditDashboard(r, "dashboard.create", rec.UID, "version=1")
		writeJSON(w, http.StatusCreated, map[string]any{"dashboard": rec})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleDashboardByID(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	uid := strings.TrimSpace(r.PathValue("uid"))
	switch r.Method {
	case http.MethodGet:
		if !requireControl(w, r, dashboardRead) {
			return
		}
		rec, err := s.ctl.GetDashboard(r.Context(), uid)
		if errors.Is(err, control.ErrDashboardNotFound) {
			writeErr(w, http.StatusNotFound, "仪表盘不存在："+uid)
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "读取仪表盘失败："+err.Error())
			return
		}
		links, _ := s.ctl.ListDashboardLinks(r.Context(), uid)
		starred, _ := s.ctl.IsDashboardStarred(r.Context(), uid, userOf(r).User)
		writeJSON(w, http.StatusOK, map[string]any{"dashboard": rec, "links": links, "starred": starred})
	case http.MethodPut:
		if !requireControl(w, r, dashboardWrite) {
			return
		}
		var body map[string]any
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
			return
		}
		doc, version := extractDashboardPayload(body)
		if doc == nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error": "缺少 dashboard 文档", "code": "invalid", "causes": []string{"dashboard 文档缺失"},
			})
			return
		}
		if version <= 0 {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error": "缺少 dashboard version（请先 GET 当前版本）", "code": "invalid",
				"causes": []string{"version 必须大于 0"},
			})
			return
		}
		doc["uid"] = uid
		title := asStringValue(doc["title"])
		desc := asStringValue(doc["description"])
		tags := anyStringSlice(doc["tags"])
		message := asStringValue(body["message"])
		rec, err := s.ctl.UpdateDashboardWithMessage(r.Context(), uid, version, doc, title, desc, tags, userOf(r).User, message)
		if errors.Is(err, control.ErrDashboardNotFound) {
			writeJSON(w, http.StatusNotFound, map[string]any{
				"error": "仪表盘不存在：" + uid, "code": "not-found",
			})
			return
		}
		var conflict *control.DashboardVersionConflict
		if errors.As(err, &conflict) {
			causes := []string{fmt.Sprintf("当前服务端版本为 v%d", conflict.CurrentVersion)}
			writeJSON(w, http.StatusConflict, map[string]any{
				"error": "仪表盘已被其他会话修改", "code": "version-mismatch",
				"status": "version-mismatch", "current_version": conflict.CurrentVersion,
				"causes": causes,
			})
			return
		}
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{
				"error": "保存仪表盘失败：" + err.Error(), "code": "invalid",
				"causes": []string{err.Error()},
			})
			return
		}
		s.auditDashboard(r, "dashboard.update", uid, "version="+strconv.Itoa(rec.Version))
		writeJSON(w, http.StatusOK, map[string]any{"dashboard": rec})
	case http.MethodDelete:
		if !requireControl(w, r, dashboardWrite) {
			return
		}
		err := s.ctl.DeleteDashboard(r.Context(), uid)
		if errors.Is(err, control.ErrDashboardNotFound) {
			writeErr(w, http.StatusNotFound, "仪表盘不存在："+uid)
			return
		}
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "删除仪表盘失败："+err.Error())
			return
		}
		s.auditDashboard(r, "dashboard.delete", uid, "")
		writeJSON(w, http.StatusOK, map[string]any{"deleted": uid})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleImportDashboard(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardImport) {
		return
	}
	rawBody, err := io.ReadAll(io.LimitReader(r.Body, dashpkg.MaxImportBytes+1))
	if err != nil {
		writeErr(w, http.StatusBadRequest, "读取导入内容失败："+err.Error())
		return
	}
	if len(rawBody) > dashpkg.MaxImportBytes {
		writeErr(w, http.StatusRequestEntityTooLarge, "导入 JSON 不能超过 2 MiB")
		return
	}
	rawDashboard, explicitLinks, bodyDryRun, bodyConflict, err := parseImportEnvelope(rawBody)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	imported, err := dashpkg.ImportJSON(rawDashboard)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	q := r.URL.Query()
	dryRun := bodyDryRun || q.Get("dryRun") == "1" || q.Get("dryRun") == "true"
	onConflict := strings.ToLower(strings.TrimSpace(q.Get("onConflict")))
	if onConflict == "" {
		onConflict = strings.ToLower(strings.TrimSpace(bodyConflict))
	}
	if onConflict == "" {
		onConflict = "error"
	}
	if onConflict != "error" && onConflict != "overwrite" && onConflict != "clone" {
		writeErr(w, http.StatusBadRequest, "onConflict 只支持 error / overwrite / clone")
		return
	}
	links := explicitLinks
	if len(links) == 0 {
		links = linksFromComponents(imported.Report.Components)
	}
	for _, l := range links {
		if !dashpkg.IsValidComponent(l.Kind, l.Component) {
			writeErr(w, http.StatusBadRequest, "不支持关联的组件："+l.Kind+"/"+l.Component)
			return
		}
	}

	existing, getErr := s.ctl.GetDashboard(r.Context(), imported.Report.UID)
	exists := getErr == nil
	if getErr != nil && !errors.Is(getErr, control.ErrDashboardNotFound) {
		writeErr(w, http.StatusInternalServerError, "检查仪表盘冲突失败："+getErr.Error())
		return
	}
	if dryRun {
		writeJSON(w, http.StatusOK, map[string]any{
			"report": imported.Report, "conflict": exists, "dry_run": true,
			"existing_version": existing.Version,
		})
		return
	}
	if exists && onConflict == "error" {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error": "仪表盘 UID 已存在，请选择 overwrite 或 clone",
			"code":  "already-exists",
			"uid":   imported.Report.UID, "current_version": existing.Version,
		})
		return
	}
	if exists && onConflict == "clone" {
		newUID := dashpkg.NewUID()
		imported.Doc["uid"] = newUID
		title := asStringValue(imported.Doc["title"])
		if len([]rune(title)) > 44 {
			title = string([]rune(title)[:44])
		}
		title += "（副本）"
		imported.Doc["title"] = title
		imported.Report.UID = newUID
		imported.Report.Title = title
		exists = false
	}

	var rec control.DashboardRecord
	title := asStringValue(imported.Doc["title"])
	desc := asStringValue(imported.Doc["description"])
	tags := anyStringSlice(imported.Doc["tags"])
	if exists && onConflict == "overwrite" {
		rec, err = s.ctl.UpdateDashboard(r.Context(), imported.Report.UID, existing.Version,
			imported.Doc, title, desc, tags, userOf(r).User)
	} else {
		rec, err = s.ctl.CreateDashboard(r.Context(), imported.Doc, title, desc, tags, userOf(r).User)
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存导入仪表盘失败："+err.Error())
		return
	}
	if err := s.ctl.ReplaceDashboardLinks(r.Context(), rec.UID, links, userOf(r).User); err != nil {
		writeErr(w, http.StatusInternalServerError, "保存组件关联失败："+err.Error())
		return
	}
	s.auditDashboard(r, "dashboard.import", rec.UID,
		"warnings="+strconv.Itoa(len(imported.Report.Warnings))+" blocked="+strconv.Itoa(len(imported.Report.Blocked)))
	writeJSON(w, http.StatusCreated, map[string]any{
		"dashboard": rec, "report": imported.Report, "links": links, "overwritten": exists && onConflict == "overwrite",
	})
}

func (s *Server) handleDashboardExport(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardExport) {
		return
	}
	uid := strings.TrimSpace(r.PathValue("uid"))
	rec, err := s.ctl.GetDashboard(r.Context(), uid)
	if errors.Is(err, control.ErrDashboardNotFound) {
		writeErr(w, http.StatusNotFound, "仪表盘不存在："+uid)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取仪表盘失败："+err.Error())
		return
	}
	exported := dashpkg.ExportJSON(rec.Doc)
	s.auditDashboard(r, "dashboard.export", uid, "format=grafana-v1")
	if r.URL.Query().Get("raw") == "1" {
		raw, _ := json.MarshalIndent(exported, "", "  ")
		w.Header().Set("Content-Type", "text/plain; charset=utf-8")
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write(raw)
		return
	}
	writeJSON(w, http.StatusOK, exported)
}

func (s *Server) handleDashboardLinks(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardWrite) {
		return
	}
	uid := strings.TrimSpace(r.PathValue("uid"))
	var body struct {
		Links []control.DashboardComponentLink `json:"links"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	for i := range body.Links {
		body.Links[i].Kind = strings.TrimSpace(body.Links[i].Kind)
		body.Links[i].Component = strings.TrimSpace(body.Links[i].Component)
		if !dashpkg.IsValidComponent(body.Links[i].Kind, body.Links[i].Component) {
			writeErr(w, http.StatusBadRequest, "不支持关联的组件："+body.Links[i].Kind+"/"+body.Links[i].Component)
			return
		}
	}
	err := s.ctl.ReplaceDashboardLinks(r.Context(), uid, body.Links, userOf(r).User)
	if errors.Is(err, control.ErrDashboardNotFound) {
		writeErr(w, http.StatusNotFound, "仪表盘不存在："+uid)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "保存组件关联失败："+err.Error())
		return
	}
	s.auditDashboard(r, "dashboard.links", uid, "links="+strconv.Itoa(len(body.Links)))
	links, _ := s.ctl.ListDashboardLinks(r.Context(), uid)
	writeJSON(w, http.StatusOK, map[string]any{"links": links})
}

func (s *Server) handleDashboardDefault(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardWrite) {
		return
	}
	uid := strings.TrimSpace(r.PathValue("uid"))
	if r.Method == http.MethodDelete {
		kind := strings.TrimSpace(r.URL.Query().Get("kind"))
		component := strings.TrimSpace(r.URL.Query().Get("component"))
		if !dashpkg.IsValidComponent(kind, component) {
			writeErr(w, http.StatusBadRequest, "组件不存在")
			return
		}
		if err := s.ctl.DeleteDefaultDashboard(r.Context(), kind, component); err != nil {
			writeErr(w, http.StatusInternalServerError, "清除默认仪表盘失败："+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"cleared": true})
		return
	}
	var body struct {
		Kind      string `json:"kind"`
		Component string `json:"component"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	if !dashpkg.IsValidComponent(body.Kind, body.Component) {
		writeErr(w, http.StatusBadRequest, "组件不存在")
		return
	}
	if err := s.ctl.SetDefaultDashboard(r.Context(), body.Kind, body.Component, uid, userOf(r).User); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	s.auditDashboard(r, "dashboard.default", uid, body.Kind+"/"+body.Component)
	writeJSON(w, http.StatusOK, map[string]any{"default": uid, "kind": body.Kind, "component": body.Component})
}

func (s *Server) handleRelatedDashboards(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardRead) {
		return
	}
	kind := strings.TrimSpace(r.URL.Query().Get("kind"))
	component := strings.TrimSpace(r.URL.Query().Get("component"))
	if kind == "" {
		writeErr(w, http.StatusBadRequest, "缺少 kind")
		return
	}
	validKind := kind == "host" || kind == "container" || kind == "db" || kind == "middleware"
	if !validKind {
		writeErr(w, http.StatusBadRequest, "未知基础设施类型："+kind)
		return
	}
	if component != "" && !dashpkg.IsValidComponent(kind, component) {
		writeErr(w, http.StatusBadRequest, "组件不存在："+kind+"/"+component)
		return
	}
	items, err := s.ctl.ListRelatedDashboards(r.Context(), kind, component)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取相关仪表盘失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"items": items, "total": len(items)})
}

func parseImportEnvelope(raw []byte) (dashboardRaw []byte, links []control.DashboardComponentLink, dryRun bool, onConflict string, err error) {
	var obj map[string]any
	if err := json.Unmarshal(raw, &obj); err != nil {
		return nil, nil, false, "", errors.New("不是合法 JSON：" + err.Error())
	}
	if nested, ok := obj["dashboard"]; ok {
		if _, isObj := nested.(map[string]any); !isObj {
			return nil, nil, false, "", errors.New("dashboard 字段必须是对象")
		}
		dashboardRaw, err = json.Marshal(nested)
		if err != nil {
			return nil, nil, false, "", err
		}
		dryRun, _ = obj["dryRun"].(bool)
		onConflict, _ = obj["onConflict"].(string)
		if arr, ok := obj["links"].([]any); ok {
			for _, item := range arr {
				m, _ := item.(map[string]any)
				l := control.DashboardComponentLink{
					Kind: asStringValue(m["kind"]), Component: asStringValue(m["component"]),
					Relation: asStringValue(m["relation"]), Role: asStringValue(m["role"]),
				}
				if l.Relation == "" {
					l.Relation = "manual"
				}
				if l.Role == "" {
					l.Role = "primary"
				}
				links = append(links, l)
			}
		}
		return dashboardRaw, links, dryRun, onConflict, nil
	}
	return raw, nil, false, "", nil
}

func extractDashboardPayload(body map[string]any) (map[string]any, int) {
	if inner, ok := body["dashboard"].(map[string]any); ok {
		return inner, intFromAny(body["version"])
	}
	return body, intFromAny(body["version"])
}

func linksFromComponents(refs []dashpkg.ComponentRef) []control.DashboardComponentLink {
	out := make([]control.DashboardComponentLink, 0, len(refs))
	for _, ref := range refs {
		relation := ref.Relation
		if relation == "" {
			relation = "auto"
		}
		role := ref.Role
		if role == "" {
			role = "related"
		}
		out = append(out, control.DashboardComponentLink{
			Kind: ref.Kind, Component: ref.Component, Relation: relation, Role: role,
		})
	}
	return out
}

func (s *Server) auditDashboard(r *http.Request, action, target, detail string) {
	if s == nil || s.st == nil {
		return
	}
	p := userOf(r)
	_ = s.st.AppendAudit(r.Context(), &store.AuditEntry{
		TsMs: time.Now().UnixMilli(), User: p.User, Role: p.Role,
		Action: action, Target: target, Detail: detail, IP: clientIP(r),
	})
}

func asStringValue(v any) string {
	s, _ := v.(string)
	return strings.TrimSpace(s)
}

func anyStringSlice(v any) []string {
	arr, _ := v.([]any)
	if vals, ok := v.([]string); ok {
		return vals
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		if s, ok := item.(string); ok && strings.TrimSpace(s) != "" {
			out = append(out, strings.TrimSpace(s))
		}
	}
	return out
}

func intFromAny(v any) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		return int(x)
	case json.Number:
		n, _ := x.Int64()
		return int(n)
	default:
		return 0
	}
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}
