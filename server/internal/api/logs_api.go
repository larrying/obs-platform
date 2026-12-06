package api

import (
	"net/http"
	"strconv"
)

// GET /api/v1/logs/fields —— 字段字典（查询条的补全与筛选下拉都用它）
func (s *Server) handleLogFields(w http.ResponseWriter, r *http.Request) {
	fields, err := s.logSource().Fields(r.Context())
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "字段字典获取失败："+err.Error())
		return
	}
	if fields == nil {
		fields = nil
	}
	writeJSON(w, 200, map[string]any{"fields": fields})
}

// GET /api/v1/logs/{id}/context?before=10&after=10 —— 同来源前后 N 条
func (s *Server) handleLogContext(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	if id == "" {
		writeErr(w, http.StatusBadRequest, "缺少日志 id")
		return
	}
	before := queryInt(r, "before", 10)
	after := queryInt(r, "after", 10)
	if before < 0 || before > 100 || after < 0 || after > 100 {
		writeErr(w, http.StatusBadRequest, "before/after 必须在 0..100 之间")
		return
	}
	rows, err := s.logSource().Context(r.Context(), id, before, after)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "上下文查询失败："+err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"rows": rows, "id": id, "before": before, "after": after})
}

func queryInt(r *http.Request, key string, def int) int {
	v := r.URL.Query().Get(key)
	if v == "" {
		return def
	}
	n, err := strconv.Atoi(v)
	if err != nil {
		return def
	}
	return n
}
