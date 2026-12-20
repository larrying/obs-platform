package api

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/obsplatform/obs/server/internal/store"
)

// handleAgents 是「智能体清单」的只读聚合：只统计带真实 agent 标识的执行单元，
// 与链路页同口径，一行 = (命名空间, 应用, 智能体)；Dify 应用模式不冒充智能体类型。
func (s *Server) handleAgents(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	qs := r.URL.Query()
	limit, _ := strconv.Atoi(qs.Get("limit"))
	offset, _ := strconv.Atoi(qs.Get("offset"))
	// limit 夹紧并回显真实值：之前 9999 原样回显、-5 也回显，调用方会以为拿到了 9999 条。
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	if offset < 0 {
		offset = 0
	}
	typ := strings.TrimSpace(qs.Get("type"))
	switch typ {
	case "", "workflow", "chatflow", "agent":
	default:
		writeErr(w, http.StatusBadRequest, "type 只支持 workflow / chatflow / agent")
		return
	}
	includeUnknown := qs.Get("include_unknown") == "1"
	rows, total, err := s.st.Agents(r.Context(), f, typ, strings.TrimSpace(qs.Get("q")), includeUnknown, limit, offset)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "智能体聚合失败："+err.Error())
		return
	}
	if rows == nil {
		rows = []store.AgentSummary{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"agents": rows, "total": total, "limit": limit, "offset": offset,
	})
}
