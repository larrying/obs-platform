package eval

import (
	"fmt"
	"regexp"
	"strings"
	"sync"

	"github.com/obsplatform/obs/server/internal/model"
)

// EvalTemplate is an editable LLM-as-judge prompt: the prompt text, the trace
// variables it interpolates and the shape of its verdict. Templates are stored
// as one JSON document in the control plane (control.SettingEvalTemplates), so
// editing a prompt needs no schema migration.
type EvalTemplate struct {
	ID          string             `json:"id"`
	Name        string             `json:"name"`
	Version     int                `json:"version"`
	Prompt      string             `json:"prompt"`
	Vars        []string           `json:"vars"`
	OutputKind  string             `json:"output_kind"` // numeric|boolean|categorical
	Categories  []TemplateCategory `json:"categories,omitempty"`
	Model       string             `json:"model,omitempty"`
	ModelParams map[string]any     `json:"model_params,omitempty"`
	Description string             `json:"description,omitempty"`
	Enabled     bool               `json:"enabled"`
}

// TemplateCategory is one allowed verdict label and the score it stands for
// (output_kind=categorical only).
type TemplateCategory struct {
	Label string  `json:"label"`
	Value float64 `json:"value"`
}

// TemplateVariables is the closed set of trace-derived variables a prompt may
// interpolate. A prompt can only read these: there is no expression language,
// so a template can never reach arbitrary span attributes (or the DB).
var TemplateVariables = []string{
	"input", "output", "tools", "model", "error", "trace_name", "service", "app",
}

var templateVarRe = regexp.MustCompile(`\{\{([A-Za-z0-9_]+)\}\}`)

func isTemplateVariable(name string) bool {
	for _, v := range TemplateVariables {
		if v == name {
			return true
		}
	}
	return false
}

// ExtractTemplateVars returns the {{var}} names a prompt uses, in first-use
// order and de-duplicated. The name alphabet is [A-Za-z0-9_], so braces used
// for anything else (JSON bodies, code blocks) stay literal.
func ExtractTemplateVars(prompt string) []string {
	var out []string
	seen := map[string]bool{}
	for _, m := range templateVarRe.FindAllStringSubmatch(prompt, -1) {
		name := m[1]
		if seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

// MergeTemplateVars merges the caller's declared vars with the ones extracted
// from the prompt and rejects unknown names, so a typo fails at save time
// instead of silently interpolating an empty string.
func MergeTemplateVars(declared, extracted []string) ([]string, error) {
	out := make([]string, 0, len(declared)+len(extracted))
	seen := map[string]bool{}
	for _, list := range [][]string{declared, extracted} {
		for _, v := range list {
			v = strings.TrimSpace(v)
			if v == "" || seen[v] {
				continue
			}
			if !isTemplateVariable(v) {
				return nil, fmt.Errorf("不支持的模板变量 %q（只允许 %s）",
					v, strings.Join(TemplateVariables, " / "))
			}
			seen[v] = true
			out = append(out, v)
		}
	}
	return out, nil
}

// NormalizeTemplate validates a template in place: name/prompt required, the
// output kind and its categories consistent, vars merged with the prompt.
func NormalizeTemplate(t *EvalTemplate) error {
	t.Name = strings.TrimSpace(t.Name)
	if t.Name == "" {
		return fmt.Errorf("name 必填")
	}
	if strings.TrimSpace(t.Prompt) == "" {
		return fmt.Errorf("prompt 必填")
	}
	switch t.OutputKind {
	case "":
		t.OutputKind = "numeric"
	case "numeric", "boolean":
		t.Categories = nil
	case "categorical":
		cats := make([]TemplateCategory, 0, len(t.Categories))
		for _, c := range t.Categories {
			c.Label = strings.TrimSpace(c.Label)
			if c.Label == "" {
				return fmt.Errorf("categories.label 不能为空")
			}
			cats = append(cats, c)
		}
		if len(cats) == 0 {
			return fmt.Errorf("output_kind=categorical 时必须给出非空的 categories")
		}
		t.Categories = cats
	default:
		return fmt.Errorf("output_kind 只能是 numeric / categorical / boolean")
	}
	vars, err := MergeTemplateVars(t.Vars, ExtractTemplateVars(t.Prompt))
	if err != nil {
		return err
	}
	t.Vars = vars
	if t.Version <= 0 {
		t.Version = 1
	}
	return nil
}

// Built-in template ids. The two judge evaluators the worker used to hardcode
// are the initial content of the control-plane document, so a fresh install
// grades exactly as before while the prompts become editable.
const (
	TemplateIDQuality       = "tpl_quality"
	TemplateIDHallucination = "tpl_hallucination"
)

// DefaultTemplates are the seed documents; the prompts are verbatim the ones
// that were hardcoded in evaluators.go, so the default verdict is unchanged.
func DefaultTemplates() []EvalTemplate {
	return []EvalTemplate{{
		ID: TemplateIDQuality, Name: "quality", Version: 1,
		Prompt: "你是严格的 AI 应用质量评审员。只输出 JSON：{\"score\":0到1的小数,\"label\":\"good|acceptable|weak|bad\",\"reason\":\"不超过80字的中文理由\"}。" +
			"评判标准：是否直接回答了用户问题、信息是否完整、是否给出可执行结论。",
		Vars:        []string{},
		OutputKind:  "numeric",
		Description: "整体回答质量（LLM-as-judge）",
		Enabled:     true,
	}, {
		ID: TemplateIDHallucination, Name: "hallucination", Version: 1,
		Prompt: "你是事实一致性评审员。只输出 JSON：{\"score\":0到1的小数,\"label\":\"grounded|unsupported|contradiction\",\"reason\":\"不超过80字的中文理由\"}。" +
			"评分 1 表示回答与提供的上下文/工具结果一致；0 表示明显编造或与上下文矛盾。",
		Vars:       []string{},
		OutputKind: "categorical",
		Categories: []TemplateCategory{
			{Label: "grounded", Value: 1},
			{Label: "unsupported", Value: 0.5},
			{Label: "contradiction", Value: 0},
		},
		Description: "与上下文矛盾的内容（LLM-as-judge）",
		Enabled:     true,
	}}
}

// The worker reads the live registry on every run, so a prompt edit applies to
// the next tick without a restart. The API pushes the control-plane document
// after every read/write (see control.SettingEvalTemplates).
var templateReg = struct {
	mu   sync.RWMutex
	list []EvalTemplate
}{list: DefaultTemplates()}

// SetTemplateRegistry replaces the live template list.
func SetTemplateRegistry(list []EvalTemplate) {
	if list == nil {
		list = []EvalTemplate{}
	}
	templateReg.mu.Lock()
	templateReg.list = list
	templateReg.mu.Unlock()
}

// Templates returns a snapshot of the live template list.
func Templates() []EvalTemplate {
	templateReg.mu.RLock()
	defer templateReg.mu.RUnlock()
	out := make([]EvalTemplate, len(templateReg.list))
	copy(out, templateReg.list)
	return out
}

// TemplateByID looks a template up by id.
func TemplateByID(id string) (EvalTemplate, bool) {
	if id == "" {
		return EvalTemplate{}, false
	}
	for _, t := range Templates() {
		if t.ID == id {
			return t, true
		}
	}
	return EvalTemplate{}, false
}

func templateByName(name string) (EvalTemplate, bool) {
	if name == "" {
		return EvalTemplate{}, false
	}
	for _, t := range Templates() {
		if t.Name == name {
			return t, true
		}
	}
	return EvalTemplate{}, false
}

// TemplateVarValues pulls the variable values out of one trace. The previews
// use the same truncation as the legacy judge prompt, so a template that only
// interpolates {{input}}/{{output}} sees exactly what the hardcoded judge saw.
func TemplateVarValues(t *model.TraceDetail) map[string]string {
	user, answer, ctxText := promptParts(t)
	out := map[string]string{
		"input":      user,
		"output":     answer,
		"tools":      ctxText,
		"trace_name": t.Summary.Name,
		"service":    t.Summary.Service,
		"app":        t.Summary.App,
	}
	for _, s := range t.Spans {
		if s.Kind == model.KindLLM && s.Model != "" {
			out["model"] = s.Model
		}
		if out["error"] == "" && s.Status == model.StatusError {
			out["error"] = strings.TrimSpace(s.ErrorType + " " + s.ErrorMsg)
		}
	}
	return out
}

// RenderTemplate substitutes {{var}} with the trace value. Unknown names are
// left as-is: NormalizeTemplate rejects them at save time, so this only shows
// up for a prompt that bypassed validation.
func RenderTemplate(prompt string, vars map[string]string) string {
	return templateVarRe.ReplaceAllStringFunc(prompt, func(m string) string {
		name := templateVarRe.FindStringSubmatch(m)[1]
		if v, ok := vars[name]; ok {
			return v
		}
		return m
	})
}

// RenderJudgePrompt turns a template plus a trace into the judge's messages.
//
// A template without vars keeps the legacy user message verbatim, which is why
// the built-in prompts behave exactly like the hardcoded ones; a template that
// declares vars gets one labelled block per var instead.
func RenderJudgePrompt(tmpl EvalTemplate, t *model.TraceDetail) (system, user string) {
	vars := TemplateVarValues(t)
	system = RenderTemplate(tmpl.Prompt, vars)
	if len(tmpl.Vars) == 0 {
		userText, answer, ctxText := promptParts(t)
		return system, fmt.Sprintf("用户问题：\n%s\n\n工具/上下文：\n%s\n\n最终回答：\n%s\n\n请给分。",
			userText, ctxText, answer)
	}
	var b strings.Builder
	for _, v := range tmpl.Vars {
		value := vars[v]
		if value == "" {
			value = "（无）"
		}
		fmt.Fprintf(&b, "%s：\n%s\n\n", v, value)
	}
	b.WriteString("请给分。")
	return system, b.String()
}
