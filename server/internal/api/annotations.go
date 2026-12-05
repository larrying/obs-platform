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
		writeJSON(w, 200, map[string]any{"items": []any{}, "queues": []any{}, "progress": annotationProgress{}})
		return
	}
	switch r.Method {
	case http.MethodPost:
		var body control.AnnotationItem
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		// 带 id（且没有 trace_id）表示改现有样本：指派/取消复核人。
		if strings.TrimSpace(body.ID) != "" && strings.TrimSpace(body.TraceID) == "" {
			it, err := s.ctl.AssignAnnotation(r.Context(), strings.TrimSpace(body.ID), body.Assignee)
			if err != nil {
				writeErr(w, 400, err.Error())
				return
			}
			writeJSON(w, 200, map[string]any{"item": it})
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
		// 进度针对当前 queue 的全集（不受 status 影响）：筛到「已通过」时进度条
		// 不能变成 100%，否则看不出这队到底还有多少没复核。
		prog := annotationProgress{Total: len(all)}
		for _, it := range all {
			switch it.Status {
			case "pass":
				prog.Pass++
			case "fail":
				prog.Fail++
			default:
				prog.Pending++
			}
		}
		writeJSON(w, 200, map[string]any{"items": items, "queues": stats, "progress": prog})
	}
}

// annotationProgress is the queue-wide pass/fail split the page renders as a
// progress bar (total = pending + pass + fail).
type annotationProgress struct {
	Total   int `json:"total"`
	Pending int `json:"pending"`
	Pass    int `json:"pass"`
	Fail    int `json:"fail"`
}

// handleAnnotationsBatch enqueues many traces in one call (the bulk action in the
// trace list). A trace already queued in the same queue is skipped instead of
// being reset to pending by the upsert.
func (s *Server) handleAnnotationsBatch(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "控制面未启用")
		return
	}
	var body struct {
		TraceIDs []string `json:"trace_ids"`
		Queue    string   `json:"queue"`
		Reason   string   `json:"reason"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	queue := strings.TrimSpace(body.Queue)
	if queue == "" {
		writeErr(w, 400, "queue 必填")
		return
	}
	if len(body.TraceIDs) == 0 {
		writeErr(w, 400, "trace_ids 不能为空")
		return
	}
	if len(body.TraceIDs) > 500 {
		writeErr(w, 400, "trace_ids 最多 500 条")
		return
	}
	ctx := r.Context()
	by := userOf(r).User
	enqueued, skipped := 0, 0
	for _, id := range body.TraceIDs {
		tid := strings.TrimSpace(id)
		if tid == "" {
			skipped++
			continue
		}
		exists, err := s.ctl.HasAnnotation(ctx, queue, tid)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if exists {
			skipped++
			continue
		}
		if _, err := s.ctl.EnqueueAnnotation(ctx, control.AnnotationItem{Queue: queue, TraceID: tid, Reason: body.Reason}, by); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		enqueued++
	}
	writeJSON(w, 200, map[string]any{"enqueued": enqueued, "skipped": skipped})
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
