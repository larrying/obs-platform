package api

import (
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 人工评分（A13）：把人工打的数值/分类分写进 eval_scores（source=human），与
// 规则/LLM 评估器同表、同量表、同阈值口径，所以它直接进趋势图和 KPI，不需要
// 第二套统计。
//
//	GET    /api/v1/scores?trace_id=[&span_id=]  读该链路/span 的全部评分
//	POST   /api/v1/scores                       {trace_id,span_id,evaluator,score,label,reasoning}
//	DELETE /api/v1/scores?id=<score id>         只允许删人工评分（source=human）
const (
	manualRunID   = "manual"
	manualScoreBy = "human"
)

func (s *Server) handleManualScores(w http.ResponseWriter, r *http.Request) {
	switch r.Method {
	case http.MethodPost:
		s.createManualScore(w, r)
	case http.MethodDelete:
		s.deleteManualScore(w, r)
	default:
		s.listManualScores(w, r)
	}
}

func (s *Server) createManualScore(w http.ResponseWriter, r *http.Request) {
	var body struct {
		TraceID   string   `json:"trace_id"`
		SpanID    string   `json:"span_id"`
		Evaluator string   `json:"evaluator"`
		Score     *float64 `json:"score"`
		Label     string   `json:"label"`
		Reasoning string   `json:"reasoning"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	traceID := strings.TrimSpace(body.TraceID)
	spanID := strings.TrimSpace(body.SpanID)
	name := strings.TrimSpace(body.Evaluator)
	label := strings.TrimSpace(body.Label)
	if traceID == "" {
		writeErr(w, 400, "trace_id 必填")
		return
	}
	if name == "" {
		writeErr(w, 400, "evaluator 必填")
		return
	}
	ev, ok := s.manualEvaluator(r, name)
	if !ok {
		writeErr(w, 400, "未知评估器 "+name+"（名单见 /api/v1/evaluator-configs）")
		return
	}
	score, err := manualScoreValue(ev.Scale, label, body.Score)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	d, err := s.st.GetTrace(r.Context(), r.URL.Query().Get("tenant"), traceID)
	if err == store.ErrNotFound {
		writeErr(w, 400, "trace 不存在: "+traceID)
		return
	}
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	attr, ok := traceAttribution(d, spanID)
	if !ok {
		writeErr(w, 400, "span_id 不属于该 trace: "+spanID)
		return
	}
	sc := store.EvalScore{
		RunID: manualRunID, TraceID: traceID, SpanID: spanID, Evaluator: ev.Name,
		Score: score, Label: label, Reasoning: strings.TrimSpace(body.Reasoning),
		Source: manualScoreBy, TsMs: time.Now().UnixMilli(),
		Service: attr.Service, App: attr.App, System: attr.System, Agent: attr.Agent,
		Model: attr.Model, PromptVersion: attr.PromptVersion,
		// 阈值取该评估器当前配置：人工分和自动分要在同一条通过线上比。
		Threshold: ev.Threshold,
	}
	if err := s.st.SaveEvalScores(r.Context(), []store.EvalScore{sc}); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	// 回读一次只为拿自增 id：DELETE 按 id 定位，前端拿到响应就能撤销这一条。
	// 只取 id，不要把回读结果整体覆盖回去：ScoresForTrace 不选 app/system，
	// 整行覆盖会让刚写入的归因字段在响应里凭空变空。
	if list, err := s.st.ScoresForTrace(r.Context(), traceID); err == nil {
		for _, x := range list {
			if x.Source == manualScoreBy && x.Evaluator == sc.Evaluator &&
				x.TsMs == sc.TsMs && x.SpanID == sc.SpanID {
				sc.ID = x.ID
				break
			}
		}
	}
	writeJSON(w, 200, map[string]any{"score": sc})
}

func (s *Server) listManualScores(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	traceID := strings.TrimSpace(q.Get("trace_id"))
	if traceID == "" {
		writeErr(w, 400, "trace_id 必填")
		return
	}
	scores, err := s.st.ScoresForTrace(r.Context(), traceID)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	spanID := strings.TrimSpace(q.Get("span_id"))
	out := make([]store.EvalScore, 0, len(scores))
	for _, sc := range scores {
		if spanID != "" && sc.SpanID != spanID {
			continue
		}
		out = append(out, sc)
	}
	writeJSON(w, 200, map[string]any{
		"trace_id": traceID, "span_id": spanID, "scores": out, "total": len(out),
	})
}

func (s *Server) deleteManualScore(w http.ResponseWriter, r *http.Request) {
	raw := strings.TrimSpace(r.URL.Query().Get("id"))
	if raw == "" {
		writeErr(w, 400, "id 必填")
		return
	}
	id, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || id <= 0 {
		writeErr(w, 400, "id 必须是正整数")
		return
	}
	sc, err := s.st.EvalScoreByID(r.Context(), id)
	if errors.Is(err, store.ErrEvalScoreNoID) {
		// ClickHouse 的 eval_scores 没有行 id：不能假装“评分不存在”。
		writeErr(w, 501, "当前存储后端不支持按 id 删除评分（ClickHouse 的 eval_scores 没有行 id）")
		return
	}
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if sc == nil {
		writeErr(w, 404, "评分不存在: id="+raw)
		return
	}
	// 规则/LLM 分数是评估记录的一部分，删掉会让趋势图与历史不一致，只放人工分。
	if sc.Source != manualScoreBy {
		writeErr(w, 400, "只能删除人工评分（source=human），该评分 source="+sc.Source)
		return
	}
	if err := s.st.DeleteEvalScore(r.Context(), *sc); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"deleted": sc.ID, "trace_id": sc.TraceID})
}

// manualEvaluator resolves the scored evaluator from the live catalog. Only a
// registered evaluator can be scored by hand: an unknown name would land in
// eval_scores without a threshold or a scale, and would then pollute the
// per-evaluator pass rate.
func (s *Server) manualEvaluator(r *http.Request, name string) (evaluatorView, bool) {
	for _, e := range s.evaluatorViews(r.Context()) {
		if e.Name == name {
			return e, true
		}
	}
	return evaluatorView{}, false
}

// manualScoreValue resolves the stored score from the evaluator's scale. A
// categorical/boolean evaluator is scored by its label (the label wins, so the
// number and the label can never disagree); a numeric one takes the number the
// user typed. Everything ends up on [0,1] — pass rate stays a single axis.
func manualScoreValue(sc scoreScale, label string, score *float64) (float64, error) {
	if sc.Kind == "categorical" || sc.Kind == "boolean" {
		if label != "" {
			return categoryScore(sc, label)
		}
		if score == nil {
			return 0, fmt.Errorf("该评估器是 %s 量表，label 必填", sc.Kind)
		}
	}
	if score == nil {
		return 0, fmt.Errorf("score 必填")
	}
	if *score < 0 || *score > 1 {
		return 0, fmt.Errorf("score 必须在 [0,1] 之间，收到 %v", *score)
	}
	return *score, nil
}

// categoryScore maps a categorical/boolean label onto [0,1]: the category's own
// value wins — a categorical scale carries an explicit 0..1 per category, and the
// legacy string[] form was already converted into the same positional spread
// (first = 1, last = 0) when it was read, so both forms go through one path.
// A boolean evaluator without configured categories accepts true/false.
func categoryScore(sc scoreScale, label string) (float64, error) {
	cats := sc.Categories
	if sc.Kind == "boolean" && len(cats) == 0 {
		cats = []scoreCategory{{Label: "true", Value: 1}, {Label: "false", Value: 0}}
	}
	want := strings.TrimSpace(label)
	for _, c := range cats {
		if strings.EqualFold(strings.TrimSpace(c.Label), want) {
			return c.Value, nil
		}
	}
	labels := make([]string, 0, len(cats))
	for _, c := range cats {
		labels = append(labels, c.Label)
	}
	return 0, fmt.Errorf("label %q 不是该评估器的取值（可选：%s）", label, strings.Join(labels, " / "))
}

// scoreAttribution is what a score inherits from its trace. Without it a score
// can only be read as a global average — never split by service/model/prompt,
// which is exactly what the evaluation trend now does (group_by=model|...).
type scoreAttribution struct {
	Service       string
	App           string
	System        string
	Agent         string
	Model         string
	PromptVersion string
}

// traceAttribution fills the attribution for a score on spanID ("" = trace
// level). The root span names the trace's service/app/system/agent; the scored
// span — or, for a trace-level score, the last LLM span (same rule as the
// evaluation worker) — names the model and prompt version. The second result is
// false when an explicit spanID is not part of the trace.
func traceAttribution(d *model.TraceDetail, spanID string) (scoreAttribution, bool) {
	var a scoreAttribution
	var target *model.Span
	for _, sp := range d.Spans {
		if sp.IsRoot() {
			a.Service, a.App, a.System, a.Agent = sp.Service, sp.App, sp.System, sp.Agent
		}
		if spanID != "" && sp.SpanID == spanID {
			target = sp
		}
	}
	if spanID != "" && target == nil {
		return a, false
	}
	if target == nil {
		for i := len(d.Spans) - 1; i >= 0; i-- {
			if d.Spans[i].Kind == model.KindLLM {
				target = d.Spans[i]
				break
			}
		}
	}
	if target == nil && len(d.Spans) > 0 {
		target = d.Spans[0]
	}
	if target != nil {
		a.Model, a.PromptVersion = target.Model, target.PromptVersion
		if a.Service == "" {
			a.Service = target.Service
		}
		if a.App == "" {
			a.App = target.App
		}
		if a.System == "" {
			a.System = target.System
		}
		if a.Agent == "" {
			a.Agent = target.Agent
		}
	}
	return a, true
}
