package api

import (
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
)

func (s *Server) handleDashboardStar(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardRead) {
		return
	}
	uid := strings.TrimSpace(r.PathValue("uid"))
	starred := r.Method == http.MethodPut
	if err := s.ctl.SetDashboardStar(r.Context(), uid, userOf(r).User, starred); err != nil {
		if errors.Is(err, control.ErrDashboardNotFound) {
			writeErr(w, http.StatusNotFound, "仪表盘不存在："+uid)
			return
		}
		writeErr(w, http.StatusInternalServerError, "更新仪表盘收藏失败："+err.Error())
		return
	}
	if starred {
		s.auditDashboard(r, "dashboard.star", uid, "")
	} else {
		s.auditDashboard(r, "dashboard.unstar", uid, "")
	}
	writeJSON(w, http.StatusOK, map[string]any{"starred": starred})
}

func (s *Server) handleDashboardClone(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardWrite) {
		return
	}
	source := strings.TrimSpace(r.PathValue("uid"))
	rec, err := s.ctl.CloneDashboard(r.Context(), source, userOf(r).User)
	if errors.Is(err, control.ErrDashboardNotFound) {
		writeErr(w, http.StatusNotFound, "仪表盘不存在："+source)
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "复制仪表盘失败："+err.Error())
		return
	}
	s.auditDashboard(r, "dashboard.clone", rec.UID, "source="+source)
	writeJSON(w, http.StatusCreated, map[string]any{"dashboard": rec})
}

func (s *Server) handleDashboardVersions(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardRead) {
		return
	}
	uid := strings.TrimSpace(r.PathValue("uid"))
	if _, err := s.ctl.GetDashboard(r.Context(), uid); err != nil {
		if errors.Is(err, control.ErrDashboardNotFound) {
			writeErr(w, http.StatusNotFound, "仪表盘不存在："+uid)
			return
		}
		writeErr(w, http.StatusInternalServerError, "读取仪表盘失败："+err.Error())
		return
	}
	limit := clampInt(queryInt(r, "limit", 50), 1, 100)
	offset := maxInt(queryInt(r, "offset", 0), 0)
	items, total, err := s.ctl.ListDashboardVersions(r.Context(), uid, limit, offset)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取版本历史失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": items, "total": total, "limit": limit, "offset": offset,
	})
}

func (s *Server) handleDashboardVersion(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardRead) {
		return
	}
	uid := strings.TrimSpace(r.PathValue("uid"))
	version, err := strconv.Atoi(r.PathValue("version"))
	if err != nil || version <= 0 {
		writeErr(w, http.StatusBadRequest, "version 必须是正整数")
		return
	}
	rec, err := s.ctl.GetDashboardVersion(r.Context(), uid, version)
	if errors.Is(err, control.ErrDashboardNotFound) {
		writeErr(w, http.StatusNotFound, "仪表盘版本不存在")
		return
	}
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取仪表盘版本失败："+err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"version": rec})
}

func (s *Server) handleDashboardRestore(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "控制面不可用")
		return
	}
	if !requireControl(w, r, dashboardWrite) {
		return
	}
	uid := strings.TrimSpace(r.PathValue("uid"))
	oldVersion, err := strconv.Atoi(r.PathValue("version"))
	if err != nil || oldVersion <= 0 {
		writeErr(w, http.StatusBadRequest, "version 必须是正整数")
		return
	}
	var body struct {
		Version int `json:"version"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	if body.Version <= 0 {
		writeErr(w, http.StatusBadRequest, "缺少当前仪表盘 version")
		return
	}
	rec, err := s.ctl.RestoreDashboardVersion(r.Context(), uid, oldVersion, body.Version, userOf(r).User)
	if errors.Is(err, control.ErrDashboardNotFound) {
		writeErr(w, http.StatusNotFound, "仪表盘或版本不存在")
		return
	}
	var conflict *control.DashboardVersionConflict
	if errors.As(err, &conflict) {
		writeJSON(w, http.StatusConflict, map[string]any{
			"error": "仪表盘已被其他会话修改", "current_version": conflict.CurrentVersion,
		})
		return
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, "恢复版本失败："+err.Error())
		return
	}
	s.auditDashboard(r, "dashboard.version.restore", uid,
		"from="+strconv.Itoa(oldVersion)+" to="+strconv.Itoa(rec.Version))
	writeJSON(w, http.StatusOK, map[string]any{"dashboard": rec})
}
