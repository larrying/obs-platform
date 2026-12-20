package api

import (
	"context"
	"net/http"
	"sort"
	"strings"
	"time"
)

// 人工纠错（对齐 Langfuse Corrections）：对一条链路/span 的输入或输出保存人工修正文本。
// 配置存在控制面 JSON setting（与 prompts/monitors 同一种存法），不建关系表：
// 它是人工标注文档，量少且按 trace 读取。
const settingCorrections = "obs_corrections"
const correctionsCap = 2000

type outputCorrection struct {
	TraceID   string `json:"trace_id"`
	SpanID    string `json:"span_id,omitempty"`
	Field     string `json:"field"` // input | output
	Corrected string `json:"corrected"`
	Note      string `json:"note,omitempty"`
	UpdatedMs int64  `json:"updated_ms"`
}

func correctionKey(traceID, spanID, field string) string {
	return traceID + "\x1f" + spanID + "\x1f" + field
}

func (s *Server) loadCorrections(ctx context.Context) (map[string]outputCorrection, error) {
	doc := map[string]outputCorrection{}
	if s.ctl == nil {
		return doc, nil
	}
	if _, err := s.ctl.GetJSONSetting(ctx, settingCorrections, &doc); err != nil {
		return nil, err
	}
	if doc == nil {
		doc = map[string]outputCorrection{}
	}
	return doc, nil
}

func (s *Server) saveCorrections(ctx context.Context, doc map[string]outputCorrection) error {
	if s.ctl == nil {
		return nil
	}
	return s.ctl.SetJSONSetting(ctx, settingCorrections, doc)
}

// GET /api/v1/corrections?trace_id=…&span_id=…&field=output
// 返回该链路（或全部）的纠错列表，按更新时间倒序。
func (s *Server) handleCorrections(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	doc, err := s.loadCorrections(ctx)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	switch r.Method {
	case http.MethodGet:
		q := r.URL.Query()
		traceID, spanID, field := q.Get("trace_id"), q.Get("span_id"), q.Get("field")
		list := make([]outputCorrection, 0, len(doc))
		for _, c := range doc {
			if traceID != "" && c.TraceID != traceID {
				continue
			}
			if spanID != "" && c.SpanID != spanID {
				continue
			}
			if field != "" && c.Field != field {
				continue
			}
			list = append(list, c)
		}
		sort.Slice(list, func(i, j int) bool {
			if list[i].UpdatedMs != list[j].UpdatedMs {
				return list[i].UpdatedMs > list[j].UpdatedMs
			}
			return list[i].TraceID < list[j].TraceID
		})
		if len(list) > 500 {
			list = list[:500]
		}
		writeJSON(w, 200, map[string]any{"corrections": list, "total": len(list)})
	case http.MethodPost:
		var body outputCorrection
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		body.TraceID = strings.TrimSpace(body.TraceID)
		body.SpanID = strings.TrimSpace(body.SpanID)
		body.Field = strings.TrimSpace(strings.ToLower(body.Field))
		if body.Field == "" {
			body.Field = "output"
		}
		if body.TraceID == "" {
			writeErr(w, 400, "trace_id 必填")
			return
		}
		if body.Field != "input" && body.Field != "output" {
			writeErr(w, 400, "field 只支持 input / output")
			return
		}
		if strings.TrimSpace(body.Corrected) == "" {
			writeErr(w, 400, "纠错内容不能为空（要清除请用撤销）")
			return
		}
		if len(body.Corrected) > 8000 {
			writeErr(w, 400, "纠错内容最多 8000 字符")
			return
		}
		if len(body.Note) > 500 {
			writeErr(w, 400, "备注最多 500 字符")
			return
		}
		key := correctionKey(body.TraceID, body.SpanID, body.Field)
		if _, exists := doc[key]; !exists && len(doc) >= correctionsCap {
			writeErr(w, 400, "纠错记录已达上限，请先清理旧记录")
			return
		}
		body.UpdatedMs = time.Now().UnixMilli()
		doc[key] = body
		if err := s.saveCorrections(ctx, doc); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"correction": body})
	case http.MethodDelete:
		q := r.URL.Query()
		traceID := strings.TrimSpace(q.Get("trace_id"))
		if traceID == "" {
			writeErr(w, 400, "trace_id 必填")
			return
		}
		spanID := strings.TrimSpace(q.Get("span_id"))
		field := strings.TrimSpace(strings.ToLower(q.Get("field")))
		if field == "" {
			field = "output"
		}
		deleted := 0
		for key, c := range doc {
			if c.TraceID == traceID && c.SpanID == spanID && c.Field == field {
				delete(doc, key)
				deleted++
			}
		}
		if deleted > 0 {
			if err := s.saveCorrections(ctx, doc); err != nil {
				writeErr(w, 500, err.Error())
				return
			}
		}
		writeJSON(w, 200, map[string]any{"deleted": deleted > 0, "count": deleted})
	default:
		writeErr(w, 405, "method not allowed")
	}
}
