package api

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
)

func (s *Server) savedViewRoutes() {
	s.mux.HandleFunc("GET /api/v1/saved-views", s.handleSavedViews)
	s.mux.HandleFunc("POST /api/v1/saved-views", s.handleSavedViews)
	s.mux.HandleFunc("GET /api/v1/saved-views/{id}", s.handleSavedView)
	s.mux.HandleFunc("PUT /api/v1/saved-views/{id}", s.handleSavedView)
	s.mux.HandleFunc("DELETE /api/v1/saved-views/{id}", s.handleSavedView)
	s.mux.HandleFunc("POST /api/v1/saved-views/{id}/clone", s.handleSavedViewClone)
	s.mux.HandleFunc("PUT /api/v1/saved-views/{id}/star", s.handleSavedViewStar)
	s.mux.HandleFunc("DELETE /api/v1/saved-views/{id}/star", s.handleSavedViewStar)
}

func (s *Server) handleSavedViews(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	switch r.Method {
	case http.MethodGet:
		if !requireControl(w, r, savedViewRead) {
			return
		}
		q := r.URL.Query()
		limit := clampInt(queryInt(r, "limit", 50), 1, 100)
		offset := maxInt(queryInt(r, "offset", 0), 0)
		items, total, err := s.ctl.ListSavedViews(r.Context(), control.SavedViewListFilter{
			UserID: userOf(r).User, Source: q.Get("source"), Scope: q.Get("scope"),
			Query: q.Get("q"), Starred: q.Get("starred") == "1" || q.Get("starred") == "true",
			Limit: limit, Offset: offset,
		})
		if err != nil {
			writeErr(w, http.StatusInternalServerError, "读取 Saved Views 失败："+err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"items": items, "total": total, "limit": limit, "offset": offset,
		})
	case http.MethodPost:
		if !requireControl(w, r, savedViewWrite) {
			return
		}
		var body control.SavedView
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
			return
		}
		if err := authorizeSavedViewVisibility(r, body.Visibility); err != nil {
			writeErr(w, http.StatusForbidden, err.Error())
			return
		}
		body.CreatedBy, body.UpdatedBy = "", ""
		created, err := s.ctl.CreateSavedView(r.Context(), body, userOf(r).User)
		if err != nil {
			writeErr(w, http.StatusBadRequest, "创建 Saved View 失败："+err.Error())
			return
		}
		s.auditDashboard(r, "saved_view.create", created.ID,
			"visibility="+created.Visibility+" version=1")
		writeJSON(w, http.StatusCreated, map[string]any{"view": created})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleSavedView(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "缺少 Saved View id")
		return
	}
	action := savedViewRead
	if r.Method == http.MethodPut || r.Method == http.MethodDelete {
		action = savedViewWrite
	}
	if !requireControl(w, r, action) {
		return
	}
	current, err := s.ctl.GetSavedView(r.Context(), id, userOf(r).User)
	if errors.Is(err, control.ErrSavedViewNotFound) {
		writeErr(w, http.StatusNotFound, "Saved View 不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Saved View 失败")
		return
	}
	if !savedViewVisibleTo(current, userOf(r).User) {
		// Do not echo the name on an authorization failure.
		writeErr(w, http.StatusForbidden, "无权访问该 Saved View")
		return
	}
	switch r.Method {
	case http.MethodGet:
		writeJSON(w, http.StatusOK, map[string]any{"view": current})
	case http.MethodPut:
		if !ownedByUser(current, userOf(r).User) {
			writeErr(w, http.StatusForbidden, "只能修改自己创建的 Saved View")
			return
		}
		var body control.SavedView
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
			return
		}
		if body.Version <= 0 {
			writeErr(w, http.StatusBadRequest, "缺少 version")
			return
		}
		if err := authorizeSavedViewVisibility(r, body.Visibility); err != nil {
			writeErr(w, http.StatusForbidden, err.Error())
			return
		}
		body.ID = id
		if strings.TrimSpace(body.Source) == "" {
			body.Source = current.Source
		}
		updated, err := s.ctl.UpdateSavedView(r.Context(), body, body.Version, userOf(r).User)
		if conflict := (*control.SavedViewVersionConflict)(nil); errors.As(err, &conflict) {
			writeJSON(w, http.StatusConflict, map[string]any{
				"error": "Saved View 已被其他会话修改", "current_version": conflict.CurrentVersion,
			})
			return
		}
		if err != nil {
			writeErr(w, http.StatusBadRequest, "更新 Saved View 失败："+err.Error())
			return
		}
		s.auditDashboard(r, "saved_view.update", id,
			"visibility="+updated.Visibility+" version="+strconv.Itoa(updated.Version))
		writeJSON(w, http.StatusOK, map[string]any{"view": updated})
	case http.MethodDelete:
		if !ownedByUser(current, userOf(r).User) {
			writeErr(w, http.StatusForbidden, "只能删除自己创建的 Saved View")
			return
		}
		if err := s.ctl.DeleteSavedView(r.Context(), id); err != nil {
			writeErr(w, http.StatusInternalServerError, "删除 Saved View 失败："+err.Error())
			return
		}
		s.auditDashboard(r, "saved_view.delete", id, "")
		writeJSON(w, http.StatusOK, map[string]any{"deleted": id})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

func (s *Server) handleSavedViewClone(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, savedViewWrite) {
		return
	}
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	source, err := s.ctl.GetSavedView(r.Context(), r.PathValue("id"), userOf(r).User)
	if errors.Is(err, control.ErrSavedViewNotFound) {
		writeErr(w, http.StatusNotFound, "Saved View 不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Saved View 失败")
		return
	}
	if !savedViewVisibleTo(source, userOf(r).User) {
		writeErr(w, http.StatusForbidden, "无权访问该 Saved View")
		return
	}
	source.ID = ""
	source.Name += "（副本）"
	source.Visibility = "private"
	source.Version = 0
	source.CreatedBy, source.UpdatedBy = "", ""
	created, err := s.ctl.CreateSavedView(r.Context(), source, userOf(r).User)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "复制 Saved View 失败："+err.Error())
		return
	}
	s.auditDashboard(r, "saved_view.clone", created.ID, "source="+r.PathValue("id"))
	writeJSON(w, http.StatusCreated, map[string]any{"view": created})
}

func (s *Server) handleSavedViewStar(w http.ResponseWriter, r *http.Request) {
	if !requireControl(w, r, savedViewRead) {
		return
	}
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	view, err := s.ctl.GetSavedView(r.Context(), r.PathValue("id"), userOf(r).User)
	if errors.Is(err, control.ErrSavedViewNotFound) {
		writeErr(w, http.StatusNotFound, "Saved View 不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取 Saved View 失败")
		return
	}
	if !savedViewVisibleTo(view, userOf(r).User) {
		writeErr(w, http.StatusForbidden, "无权访问该 Saved View")
		return
	}
	starred := r.Method == http.MethodPut
	if err := s.ctl.SetSavedViewStar(r.Context(), view.ID, userOf(r).User, starred); err != nil {
		writeErr(w, http.StatusInternalServerError, "更新收藏状态失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"starred": starred})
}

func authorizeSavedViewVisibility(r *http.Request, visibility string) error {
	if !strings.EqualFold(strings.TrimSpace(visibility), "shared") {
		return nil
	}
	ok, reason := canControl(r, savedViewShare)
	if !ok {
		return errors.New(reason)
	}
	return nil
}

func savedViewVisibleTo(v control.SavedView, user string) bool {
	return ownedByUser(v, user) || strings.EqualFold(v.Visibility, "shared")
}

func ownedByUser(v control.SavedView, user string) bool {
	return strings.EqualFold(strings.TrimSpace(v.CreatedBy), strings.TrimSpace(user))
}
