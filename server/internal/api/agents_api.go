package api

import (
	"net/http"
	"strconv"
	"strings"

	"github.com/obsplatform/obs/server/internal/store"
)

// handleAgents 是「智能体清单」（Dify 的 App 维度）的只读聚合：
// 与链路页同口径，一行 = (应用, 智能体)。
func (s *Server) handleAgents(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	qs := r.URL.Query()
	limit, _ := strconv.Atoi(qs.Get("limit"))
	offset, _ := strconv.Atoi(qs.Get("offset"))
	typ := strings.TrimSpace(qs.Get("type"))
	switch typ {
	case "", "workflow", "chatflow", "agent":
	default:
		writeErr(w, http.StatusBadRequest, "type 只支持 workflow / chatflow / agent")
		return
	}
	rows, total, err := s.st.Agents(r.Context(), f, typ, strings.TrimSpace(qs.Get("q")), limit, offset)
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
