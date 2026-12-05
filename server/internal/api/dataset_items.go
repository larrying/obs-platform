package api

import "net/http"

// 数据集条目 CRUD（P0-3）：CSV 导入之外，条目要可见、可编辑、可来自链路。
func (s *Server) handleDatasetItems(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotImplemented, "dataset items: 实现中（P0-3）")
}

func (s *Server) handleDatasetItemByID(w http.ResponseWriter, r *http.Request) {
	writeErr(w, http.StatusNotImplemented, "dataset item: 实现中（P0-3）")
}
