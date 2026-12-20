package api

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/model"
)

// traceItemInput 从链路里取一条可读的样本输入：摘要 → 第一个带预览的 span →
// 链路名/服务名。演示数据与部分旧数据的摘要预览是空的，而条目的 input 不能空
// （纯文本条目要靠它跑模型，抽屉里也要看得见测的是什么）。
func traceItemInput(td *model.TraceDetail) string {
	if v := strings.TrimSpace(td.Summary.PreviewIn); v != "" {
		return v
	}
	for _, sp := range td.Spans {
		if v := strings.TrimSpace(sp.InputPreview); v != "" {
			return v
		}
	}
	if v := strings.TrimSpace(td.Summary.Name); v != "" {
		return v
	}
	return strings.TrimSpace(td.Summary.Service)
}

// traceSummaryItem 把采样到的链路摘要转成数据集条目。采样接口一次拿最多 50 条
// 摘要；摘要里已经带了最相关 LLM span 的输入/输出预览，直接落成条目，避免
// 抽屉打开是空的、导入 CSV 后 size 又从采样数掉成 CSV 条数。
func traceSummaryItem(t model.TraceSummary) control.DatasetItem {
	input := strings.TrimSpace(t.PreviewIn)
	if input == "" {
		input = strings.TrimSpace(t.Name)
	}
	if input == "" {
		input = strings.TrimSpace(t.Service)
	}
	if input == "" {
		input = "trace " + t.TraceID
	}
	return control.DatasetItem{
		Input:         input,
		Expected:      strings.TrimSpace(t.PreviewOut),
		SourceTraceID: t.TraceID,
	}
}

func datasetItemFromDetail(tid string, td *model.TraceDetail) control.DatasetItem {
	it := control.DatasetItem{SourceTraceID: tid, Input: "trace " + tid}
	if td == nil {
		return it
	}
	it.Input = traceItemInput(td)
	if it.Input == "" {
		it.Input = "trace " + tid
	}
	it.Expected = strings.TrimSpace(td.Summary.PreviewOut)
	if len(td.Spans) > 0 {
		it.SourceSpanID = td.Spans[0].SpanID
	}
	return it
}

// 数据集条目 CRUD（P0-3）：CSV 导入之外，条目要可见、可编辑、可来自链路。
//
//	GET    /api/v1/datasets/{id}/items              → {items, total, active, archived}
//	POST   /api/v1/datasets/{id}/items              → 新增（可带 source_trace_id 从链路加入）
//	PATCH  /api/v1/datasets/{id}/items/{itemId}     → 改 input/expected/metadata/status
//	DELETE /api/v1/datasets/{id}/items/{itemId}     → 软删（status=archived）
//
// 「跑一次模型再评估」在 dataset_item_run.go。

func (s *Server) handleDatasetItems(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "control plane unavailable")
		return
	}
	dsID := r.PathValue("id")
	ds, err := s.ctl.GetDataset(r.Context(), dsID)
	if err != nil {
		writeErr(w, http.StatusNotFound, "dataset not found")
		return
	}
	if r.Method == http.MethodPost {
		s.createDatasetItem(w, r, dsID)
		return
	}
	status := strings.TrimSpace(r.URL.Query().Get("status"))
	items, err := s.ctl.DatasetItems(r.Context(), dsID)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	// 旧数据集只冻结了 trace_ids、没有条目行：首次打开条目抽屉时按链路补齐。
	// 已存在（含归档）条目的 source_trace_id 记在 have 里，避免把删掉的样本复活。
	if len(ds.TraceIDs) > 0 {
		have := map[string]bool{}
		for _, it := range items {
			if it.SourceTraceID != "" {
				have[it.SourceTraceID] = true
			}
		}
		legacy := make([]control.DatasetItem, 0)
		for _, tid := range ds.TraceIDs {
			if tid == "" || have[tid] {
				continue
			}
			have[tid] = true
			var td *model.TraceDetail
			if got, gerr := s.st.GetTrace(r.Context(), "default", tid); gerr == nil {
				td = got
			}
			legacy = append(legacy, datasetItemFromDetail(tid, td))
		}
		if len(legacy) > 0 {
			if _, aerr := s.ctl.AddDatasetItems(r.Context(), dsID, legacy); aerr == nil {
				if refreshed, ierr := s.ctl.DatasetItems(r.Context(), dsID); ierr == nil {
					items = refreshed
				}
			}
		}
	}
	active, archived := 0, 0
	out := make([]control.DatasetItem, 0, len(items))
	for _, it := range items {
		if it.Status == control.DatasetItemArchived {
			archived++
		} else {
			active++
		}
		// 默认连 archived 一起返回：抽屉要能看出「这条是被删掉的」，
		// 而不是删完从列表里凭空消失。
		if status != "" && it.Status != status {
			continue
		}
		out = append(out, it)
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"items": out, "total": len(out), "active": active, "archived": archived,
	})
}

func (s *Server) createDatasetItem(w http.ResponseWriter, r *http.Request, dsID string) {
	var body struct {
		Input         string            `json:"input"`
		Expected      string            `json:"expected"`
		Metadata      map[string]string `json:"metadata"`
		SourceTraceID string            `json:"source_trace_id"`
		SourceSpanID  string            `json:"source_span_id"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	item := control.DatasetItem{
		Input:         strings.TrimSpace(body.Input),
		Expected:      strings.TrimSpace(body.Expected),
		Metadata:      body.Metadata,
		SourceTraceID: strings.TrimSpace(body.SourceTraceID),
		SourceSpanID:  strings.TrimSpace(body.SourceSpanID),
	}
	if item.SourceTraceID != "" {
		// 从链路加入时只给 trace_id 就够：input/expected 用链路里的真实输入输出，
		// 否则新条目在抽屉里是两列空白，还得手抄一遍。
		td, err := s.st.GetTrace(r.Context(), "default", item.SourceTraceID)
		if err != nil || td == nil {
			writeErr(w, http.StatusBadRequest, "trace 不存在: "+item.SourceTraceID)
			return
		}
		if item.Input == "" {
			item.Input = traceItemInput(td)
		}
		if item.Expected == "" {
			item.Expected = strings.TrimSpace(td.Summary.PreviewOut)
		}
		if item.SourceSpanID == "" && len(td.Spans) > 0 {
			item.SourceSpanID = td.Spans[0].SpanID
		}
	}
	if item.Input == "" {
		writeErr(w, http.StatusBadRequest, "input 不能为空（从链路加入时也可以直接给 source_trace_id，输入会从链路里取）")
		return
	}
	saved, err := s.ctl.AddDatasetItem(r.Context(), dsID, item)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"item": saved})
}

func (s *Server) handleDatasetItemByID(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "control plane unavailable")
		return
	}
	dsID, itemID := r.PathValue("id"), r.PathValue("itemId")
	if _, err := s.ctl.GetDataset(r.Context(), dsID); err != nil {
		writeErr(w, http.StatusNotFound, "dataset not found")
		return
	}
	cur, err := s.ctl.DatasetItemByID(r.Context(), dsID, itemID)
	if err != nil {
		writeErr(w, http.StatusNotFound, err.Error())
		return
	}
	switch r.Method {
	case http.MethodDelete:
		it, err := s.ctl.ArchiveDatasetItem(r.Context(), dsID, itemID)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"item": it, "deleted": true})
	case http.MethodPatch:
		s.patchDatasetItem(w, r, dsID, *cur)
	default:
		writeErr(w, http.StatusMethodNotAllowed, "只支持 PATCH / DELETE")
	}
}

func (s *Server) patchDatasetItem(w http.ResponseWriter, r *http.Request, dsID string, cur control.DatasetItem) {
	// 指针字段：没传就不改。PATCH 用整体覆盖语义的话，只想删一条 metadata
	// 就会把 input/expected 一起清空。
	var body struct {
		Input    *string            `json:"input"`
		Expected *string            `json:"expected"`
		Metadata *map[string]string `json:"metadata"`
		Status   *string            `json:"status"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	it := cur
	if body.Input != nil {
		it.Input = strings.TrimSpace(*body.Input)
	}
	if body.Expected != nil {
		it.Expected = strings.TrimSpace(*body.Expected)
	}
	if body.Metadata != nil {
		it.Metadata = *body.Metadata
	}
	if body.Status != nil {
		st := strings.TrimSpace(*body.Status)
		if st != control.DatasetItemActive && st != control.DatasetItemArchived {
			writeErr(w, http.StatusBadRequest, "status 只能是 active 或 archived")
			return
		}
		it.Status = st
	}
	if strings.TrimSpace(it.Input) == "" {
		writeErr(w, http.StatusBadRequest, "input 不能为空")
		return
	}
	// 内容/元数据/状态有变化才升版本，纯 no-op PATCH 不产生假版本号。
	if it.Input != cur.Input || it.Expected != cur.Expected || it.Status != cur.Status ||
		fmt.Sprint(it.Metadata) != fmt.Sprint(cur.Metadata) {
		if it.Version <= 0 {
			it.Version = 1
		}
		it.Version++
	}
	saved, err := s.ctl.SaveDatasetItem(r.Context(), dsID, it)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"item": saved})
}
