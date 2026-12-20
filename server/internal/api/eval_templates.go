package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/eval"
	"github.com/obsplatform/obs/server/internal/model"
)

// 评估模板（P0-1，仅 LLM-as-judge）：模板 = 可编辑 prompt + 变量 + 输出类型。
// 文档存在控制面的一个 JSON setting 里（control.SettingEvalTemplates），不建表：
// 模板是用户编辑的版本化文档，不是关系数据。

// evalTemplates reads the template document and pushes it into the worker's live
// registry, so a prompt edit applies on the next eval tick without a restart.
// A control plane that never stored templates answers with the two built-ins,
// which are verbatim the prompts the judge used to hardcode.
func (s *Server) evalTemplates(ctx context.Context) ([]eval.EvalTemplate, error) {
	list := []eval.EvalTemplate{}
	if s.ctl != nil {
		ok, err := s.ctl.GetJSONSetting(ctx, control.SettingEvalTemplates, &list)
		if err != nil {
			return nil, err
		}
		if !ok {
			list = eval.DefaultTemplates()
		}
	} else {
		list = eval.DefaultTemplates()
	}
	if list == nil {
		list = []eval.EvalTemplate{}
	}
	eval.SetTemplateRegistry(list)
	return list, nil
}

func (s *Server) saveEvalTemplates(ctx context.Context, list []eval.EvalTemplate) error {
	if s.ctl != nil {
		if err := s.ctl.SetJSONSetting(ctx, control.SettingEvalTemplates, list); err != nil {
			return err
		}
	}
	eval.SetTemplateRegistry(list)
	return nil
}

func newEvalTemplateID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return "tpl_" + hex.EncodeToString(b)
}

// handleEvalTemplates serves GET (list) and POST (create / new version).
func (s *Server) handleEvalTemplates(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if r.Method != http.MethodPost {
		list, err := s.evalTemplates(ctx)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"templates": list})
		return
	}
	// enabled is a pointer so "not sent" keeps the template enabled; the zero
	// value of the embedded struct would otherwise silently disable it.
	var body struct {
		eval.EvalTemplate
		Enabled *bool `json:"enabled"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	t := body.EvalTemplate
	t.Enabled = true
	if body.Enabled != nil {
		t.Enabled = *body.Enabled
	}
	list, err := s.evalTemplates(ctx)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	// 同名 POST 就是“新版本”：版本号自增、id 不变（列表里不会出现两条同名模板）。
	idx := -1
	if t.ID != "" {
		for i, cur := range list {
			if cur.ID == t.ID {
				idx = i
				break
			}
		}
		if idx < 0 {
			writeErr(w, 404, "模板不存在："+t.ID)
			return
		}
	} else {
		name := strings.TrimSpace(t.Name)
		for i, cur := range list {
			if cur.Name == name {
				idx = i
				break
			}
		}
	}
	if idx >= 0 {
		t.Version = list[idx].Version + 1
		if t.ID == "" {
			t.ID = list[idx].ID
		}
	} else {
		t.Version = 1
		if t.ID == "" {
			t.ID = newEvalTemplateID()
		}
	}
	if err := eval.NormalizeTemplate(&t); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if idx >= 0 {
		list[idx] = t
	} else {
		list = append(list, t)
	}
	if err := s.saveEvalTemplates(ctx, list); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"template": t, "templates": list})
}

func (s *Server) handleEvalTemplateByID(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id := r.PathValue("id")
	list, err := s.evalTemplates(ctx)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	rest := make([]eval.EvalTemplate, 0, len(list))
	found := false
	for _, t := range list {
		if t.ID == id {
			found = true
			continue
		}
		rest = append(rest, t)
	}
	if !found {
		writeErr(w, 404, "模板不存在："+id)
		return
	}
	if err := s.saveEvalTemplates(ctx, rest); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"deleted": id, "templates": rest})
}

// handleEvalTemplatePreview renders a template against a real trace (or a
// synthetic sample) and, when an eval judge model is configured, runs it once
// so the UI can show the verdict before saving/binding the template.
//
// POST /api/v1/eval-templates/test
// {"template": {...}, "trace_id": "optional"}
func (s *Server) handleEvalTemplateTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, 405, "method not allowed")
		return
	}
	var body struct {
		Template eval.EvalTemplate `json:"template"`
		TraceID  string            `json:"trace_id"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	t := body.Template
	if err := eval.NormalizeTemplate(&t); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	detail := &model.TraceDetail{
		Summary: model.TraceSummary{
			TraceID: "sample-trace", Name: "chat", Service: "sample-service",
			App: "sample-app", Models: []string{"gpt-4o"}, Status: model.StatusOK,
		},
		Spans: []*model.Span{{
			SpanID: "sample-span", Name: "llm.chat", Kind: model.KindLLM,
			Model:         "gpt-4o",
			InputPreview:  "用户：帮我查一下订单 A1024 的退款进度",
			OutputPreview: "订单 A1024 已受理退款，预计 3 个工作日到账。",
			Status:        model.StatusOK,
		}},
	}
	if id := strings.TrimSpace(body.TraceID); id != "" {
		got, err := s.st.GetTrace(r.Context(), "default", id)
		if err != nil {
			writeErr(w, 404, "链路不存在："+id)
			return
		}
		detail = got
	}
	system, user := eval.RenderJudgePrompt(t, detail)
	out := map[string]any{
		"template": t, "system": system, "user": user,
		"trace_id": detail.Summary.TraceID,
	}
	// 配置了 judge 模型才真的跑分；未配置时只回渲染结果并说明原因（不编造分数）。
	judgeCfg := eval.JudgeConfig{
		BaseURL: s.cfg.Eval.Judge.BaseURL, Model: s.cfg.Eval.Judge.Model,
		APIKey: s.cfg.Eval.Judge.APIKey, SessionID: s.cfg.Eval.Judge.SessionID,
		Timeout: s.cfg.Eval.Judge.Timeout, Mock: s.cfg.Eval.Judge.Mock,
	}
	if judgeCfg.Enabled() {
		j := eval.NewJudge(judgeCfg)
		score, label, reasoning, err := j.Score(r.Context(), system, user)
		if err != nil {
			out["judge_error"] = err.Error()
		} else {
			out["score"], out["label"], out["reasoning"] = score, label, reasoning
		}
	} else {
		out["judge_error"] = "未配置评估模型（OBS_AI_* / eval.judge），仅展示渲染后的评审提示词"
	}
	writeJSON(w, 200, out)
}
