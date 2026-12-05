package api

import "net/http"

// 评估模板（P0-1，仅 LLM-as-judge）：模板 = 可编辑 prompt + 变量 + 输出类型。
// 路由在 api.go 注册；实现由车道补齐。
func (s *Server) handleEvalTemplates(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotImplemented, "eval templates: 实现中（P0-1）")
}

func (s *Server) handleEvalTemplateByID(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotImplemented, "eval template: 实现中（P0-1）")
}
