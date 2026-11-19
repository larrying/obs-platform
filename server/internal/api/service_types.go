package api

import (
	"net/http"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// 服务类型：GET 会先把"近 7 天观测到 model 调用的服务"落库，再返回全部类型。
// 这样分类与页面所选窗口无关，切换 1h/7d 不会再让服务在两菜单间跳动。
func (s *Server) handleServiceTypes(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeJSON(w, 200, map[string]any{"services": []any{}})
		return
	}
	if r.Method == http.MethodPost {
		var body struct {
			Name string `json:"name"`
			Type string `json:"type"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if body.Type != "llm" && body.Type != "standard" {
			writeErr(w, 400, "type 只能是 llm 或 standard")
			return
		}
		if err := s.ctl.UpsertServiceType(r.Context(), strings.TrimSpace(body.Name), body.Type, "manual", true); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
	}

	// 观测回填：近 7 天里出现过 model 的服务 → llm（不覆盖 manual）
	now := time.Now().UnixMilli()
	f := store.Filter{FromMs: now - 7*86400_000, ToMs: now}
	if rows, err := s.st.Analytics(r.Context(), f, []string{"service", "model"}, ""); err == nil {
		for _, row := range rows {
			svc, model, ok := strings.Cut(row.Key, " · ")
			if !ok || svc == "" || model == "" || model == "(unknown)" || model == "(none)" {
				continue
			}
			_ = s.ctl.UpsertServiceType(r.Context(), svc, "llm", "observed", false)
		}
	}
	list, err := s.ctl.ListServiceTypes(r.Context())
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"services": list})
}
