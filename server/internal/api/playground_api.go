package api

import "net/http"

// Prompt Playground（A5）：用选定 prompt 版本 + 变量直接跑一次模型，返回原始输出。
// 路由在 api.go 注册；实现由后续提交补齐。
func (s *Server) handlePlaygroundRun(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotImplemented, "playground: 正在实现（A5）")
}
