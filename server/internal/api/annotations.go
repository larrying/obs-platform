package api

import (
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
)

// 标注队列：LLM 链路里的样本入队 / 复核结论回写。
// 之前这一整页是示例数据、按钮只弹 toast；现在是最小可用闭环。

func (s *Server) handleAnnotations(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeJSON(w, 200, map[string]any{"items": []any{}, "queues": []any{}})
		return
	}
	switch r.Method {
	case http.MethodPost:
		var body control.AnnotationItem
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		it, err := s.ctl.EnqueueAnnotation(r.Context(), body, userOf(r).User)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"item": it})
	default:
		items, err := s.ctl.ListAnnotations(r.Context(), r.URL.Query().Get("queue"), r.URL.Query().Get("status"))
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		// 队列统计必须基于“全部状态”，否则筛到「待复核」时 KPI 会显示共 0 条，
		// 明明已经复核过的样本像凭空消失。
		all, err := s.ctl.ListAnnotations(r.Context(), r.URL.Query().Get("queue"), "all")
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		// 队列统计：前端要显示"每队还剩多少"，不要让它自己从样本里猜
		type stat struct {
			Queue   string `json:"queue"`
			Pending int    `json:"pending"`
			Done    int    `json:"done"`
			Total   int    `json:"total"`
		}
		byQ := map[string]*stat{}
		order := []string{}
		for _, it := range all {
			st := byQ[it.Queue]
			if st == nil {
				st = &stat{Queue: it.Queue}
				byQ[it.Queue] = st
				order = append(order, it.Queue)
			}
			st.Total++
			if it.Status == "pending" {
				st.Pending++
			} else {
				st.Done++
			}
		}
		stats := make([]*stat, 0, len(order))
		for _, q := range order {
			stats = append(stats, byQ[q])
		}
		writeJSON(w, 200, map[string]any{"items": items, "queues": stats})
	}
}

func (s *Server) handleAnnotationDecide(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "控制面未启用")
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	var body struct {
		Decision string `json:"decision"`
		Note     string `json:"note"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	it, err := s.ctl.DecideAnnotation(r.Context(), id, body.Decision, body.Note, userOf(r).User)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"item": it})
}
