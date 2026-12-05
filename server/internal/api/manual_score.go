package api

import "net/http"

// 人工评分（A13）：把一个数值或分类评价值写进 eval_scores（source=human）。
// 路由在 api.go 注册；实现由后续提交补齐（先保证编译与 501 语义清晰）。
func (s *Server) handleManualScores(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotImplemented, "manual scores: 正在实现（A13）")
}
