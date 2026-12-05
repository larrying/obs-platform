package api

import "net/http"

// 数据集条目「跑一次模型再评估」（P0-3 第 5 点）。
// 本文件由主会话建为占位，实现由 Lane B 直接替换（文件所有权已转交）。
func (s *Server) handleDatasetItemRun(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotImplemented, "dataset item run: 实现中（P0-3）")
}
