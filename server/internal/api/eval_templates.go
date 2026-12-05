package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/eval"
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
