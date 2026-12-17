package api

import "net/http"

// GET /api/v1/applications：LLM 应用清单（Datadog 的 ml_app 维度）。
// 只做“有哪些应用、各自量级与质量”，排障/成本/评估各自回对应页面。
func (s *Server) handleApplications(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// ?namespace= 是应用清单的常用筛选（命名空间是应用上面的层级）
	if v := r.URL.Query().Get("namespace"); v != "" && f.Namespace == "" {
		f.Namespace = v
	}
	apps, err := s.st.Applications(r.Context(), f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"applications": apps})
}
