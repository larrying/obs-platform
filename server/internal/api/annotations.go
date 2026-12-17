package api

import (
	"context"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 标注队列：LLM 链路里的样本入队 / 领取 / 复核结论回写。
// 之前这一整页是示例数据、按钮只弹 toast；现在是最小可用闭环。

// 判定回写评分用的评估器名。human_review 不在 eval.Catalog 里（worker 不产这个
// 分），所以不会和自动评估器的通过率混在一起；但它与其它评分同表、同 [0,1] 口径、
// 同阈值校验，直接进趋势图与 KPI。
const (
	humanReviewEvaluator = "human_review"
	humanReviewThreshold = 0.5
)

// annotationLockMu 串行化「领取下一条」：读锁 → 选样本 → 写锁不是原子的，
// 两个并发的 next=1 否则会抢到同一条样本。控制面是单进程单文件，进程内互斥足够。
var annotationLockMu sync.Mutex

// annotationView 是样本 + 「这条锁是不是我持有的」。前端据此区分“我锁定”与
// “他人锁定”，不用自己去猜当前用户名（鉴权模式不同，用户名只有后端知道）。
type annotationView struct {
	control.AnnotationItem
	LockedByMe bool `json:"locked_by_me"`
}

func annotationViewOf(it control.AnnotationItem, me string) annotationView {
	return annotationView{AnnotationItem: it, LockedByMe: it.LockedBy != "" && it.LockedBy == me}
}

func annotationViewsOf(items []control.AnnotationItem, me string) []annotationView {
	out := make([]annotationView, 0, len(items))
	for _, it := range items {
		out = append(out, annotationViewOf(it, me))
	}
	return out
}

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
			writeJSON(w, 200, map[string]any{"item": annotationViewOf(it, userOf(r).User)})
			return
		}
		it, err := s.ctl.EnqueueAnnotation(r.Context(), body, userOf(r).User)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"item": annotationViewOf(it, userOf(r).User)})
	default:
		q := r.URL.Query()
		me := userOf(r).User
		// next=1 领取下一条：锁定后返回 {item}，队列空了返回 {item:null}。
		if q.Get("next") != "" {
			annotationLockMu.Lock()
			it, ok, err := s.ctl.NextAnnotation(r.Context(), q.Get("queue"), me)
			annotationLockMu.Unlock()
			if err != nil {
				writeErr(w, 500, err.Error())
				return
			}
			if !ok {
				writeJSON(w, 200, map[string]any{"item": nil})
				return
			}
			writeJSON(w, 200, map[string]any{"item": annotationViewOf(it, me)})
			return
		}
		// after=<id> 是游标翻页：返回该条之后的 N 条，只读不锁。
		if after := strings.TrimSpace(q.Get("after")); after != "" {
			items, err := s.ctl.ListAnnotationsAfter(r.Context(), q.Get("queue"), after, queryLimit(q.Get("limit"), 50))
			if err != nil {
				writeErr(w, 400, err.Error())
				return
			}
			writeJSON(w, 200, map[string]any{"items": annotationViewsOf(items, me), "cursor": after})
			return
		}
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
		writeJSON(w, 200, map[string]any{"items": annotationViewsOf(items, me), "queues": stats, "progress": prog})
	}
}

// queryLimit 读 limit 参数（标注游标翻页用），缺省或非法时用 def，上限 500。
func queryLimit(raw string, def int) int {
	if raw == "" {
		return def
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return def
	}
	if n > 500 {
		return 500
	}
	return n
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
	resp := map[string]any{"item": annotationViewOf(it, userOf(r).User)}
	// 判定即回写评分：pass/fail 各对应 1/0，复核结论因此也能进趋势与 KPI。
	if it.Status == "pass" || it.Status == "fail" {
		if err := s.writeHumanReviewScore(r.Context(), it); err != nil {
			// 判定已落库，回写失败不能让复核人以为判定丢了：明说是哪一步失败。
			resp["score_warn"] = "判定已保存，但写回评分失败：" + err.Error()
		} else {
			resp["score_written"] = true
		}
	}
	writeJSON(w, 200, resp)
}

// writeHumanReviewScore 把复核结论写进 eval_scores：source=human、
// evaluator=human_review、score=1|0、label=pass|fail、threshold=0.5，并补上归因
// 字段（服务/app/命名空间/agent/模型/prompt 版本），否则这条分只能当全局平均看。
func (s *Server) writeHumanReviewScore(ctx context.Context, it control.AnnotationItem) error {
	d, err := s.st.GetTrace(ctx, it.Tenant, it.TraceID)
	if err != nil {
		return fmt.Errorf("读取链路 %s 失败：%w", it.TraceID, err)
	}
	// 与评估 worker 同一口径：落到最后一个 LLM span，没有就用根 span。
	spanID := ""
	for i := len(d.Spans) - 1; i >= 0; i-- {
		if d.Spans[i].Kind == model.KindLLM {
			spanID = d.Spans[i].SpanID
			break
		}
	}
	if spanID == "" && len(d.Spans) > 0 {
		spanID = d.Spans[0].SpanID
	}
	attr, _ := traceAttribution(d, spanID)
	score, label := 0.0, "fail"
	if it.Status == "pass" {
		score, label = 1, "pass"
	}
	reasoning := "人工复核（队列 " + it.Queue + "）"
	if note := strings.TrimSpace(it.Note); note != "" {
		reasoning += "：" + note
	}
	// 同一条链路重复复核（先 fail 再 pass）不该堆两条人工分：先删掉上一条。
	if old, err := s.st.ScoresForTrace(ctx, it.TraceID); err == nil {
		for _, x := range old {
			if x.Evaluator == humanReviewEvaluator && x.Source == manualScoreBy {
				_ = s.st.DeleteEvalScore(ctx, x)
			}
		}
	}
	return s.st.SaveEvalScores(ctx, []store.EvalScore{{
		RunID: "annotation:" + it.ID, TraceID: it.TraceID, SpanID: spanID,
		Evaluator: humanReviewEvaluator, Score: score, Label: label, Reasoning: reasoning,
		Source: manualScoreBy, TsMs: time.Now().UnixMilli(), Threshold: humanReviewThreshold,
		Service: attr.Service, App: attr.App, Namespace: attr.Namespace, Agent: attr.Agent,
		Model: attr.Model, PromptVersion: attr.PromptVersion,
	}})
}
