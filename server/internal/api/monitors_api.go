package api

import "net/http"

// 监控器（A11）：按 filter + 评估器列表定时对新链路跑评估。
// 路由在 api.go 注册；实现由后续提交补齐。
func (s *Server) handleMonitors(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotImplemented, "monitors: 正在实现（A11）")
}

func (s *Server) handleMonitorRun(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotImplemented, "monitor run: 正在实现（A11）")
}
