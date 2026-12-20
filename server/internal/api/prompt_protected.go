package api

import (
	"context"
	"net/http"
	"strings"
)

// 受保护 Prompt labels（P2，对齐 Langfuse PromptProtectedLabels）：被保护的 label 不允许在
// UI/API 中直接移动指针（例如 production 误操作），需先解除保护。配置存在控制面 JSON setting。
const settingPromptProtected = "obs_prompt_protected_labels"

func (s *Server) loadPromptProtected(ctx context.Context) (map[string][]string, error) {
	doc := map[string][]string{}
	if s.ctl == nil {
		return doc, nil
	}
	if _, err := s.ctl.GetJSONSetting(ctx, settingPromptProtected, &doc); err != nil {
		return nil, err
	}
	if doc == nil {
		doc = map[string][]string{}
	}
	return doc, nil
}

func (s *Server) savePromptProtected(ctx context.Context, doc map[string][]string) error {
	if s.ctl == nil {
		return nil
	}
	return s.ctl.SetJSONSetting(ctx, settingPromptProtected, doc)
}

// prunePromptProtected 在 Prompt 的最后一个版本被删掉后移除它的保护配置，
// 否则以后重新创建同名 Prompt 会继承早已不存在的保护设置。
func (s *Server) prunePromptProtected(ctx context.Context, name string) error {
	doc, err := s.loadPromptProtected(ctx)
	if err != nil {
		return err
	}
	if _, ok := doc[name]; !ok {
		return nil
	}
	list, err := s.ctl.ListPrompts(ctx)
	if err != nil {
		return err
	}
	for _, p := range list {
		if p.Name == name {
			return nil
		}
	}
	delete(doc, name)
	return s.savePromptProtected(ctx, doc)
}

// GET/POST /api/v1/prompt-protected-labels
// GET  → {"labels":{"<prompt>":["production"]}}
// POST → {"name":"x","labels":["production"]}（全量替换该 prompt 的保护列表；空数组=解除全部）
func (s *Server) handlePromptProtectedLabels(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	doc, err := s.loadPromptProtected(ctx)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if r.Method == http.MethodGet {
		writeJSON(w, 200, map[string]any{"labels": doc})
		return
	}
	if r.Method != http.MethodPost {
		writeErr(w, 405, "method not allowed")
		return
	}
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	var body struct {
		Name   string   `json:"name"`
		Labels []string `json:"labels"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	name := strings.TrimSpace(body.Name)
	if name == "" {
		writeErr(w, 400, "name 必填")
		return
	}
	seen := map[string]bool{}
	out := make([]string, 0, len(body.Labels))
	for _, l := range body.Labels {
		l = strings.TrimSpace(l)
		if l == "" || seen[l] {
			continue
		}
		if strings.ContainsAny(l, " \t\r\n") {
			writeErr(w, 400, "label 不能含空白字符")
			return
		}
		seen[l] = true
		out = append(out, l)
	}
	if len(out) == 0 {
		delete(doc, name)
	} else {
		doc[name] = out
	}
	if err := s.savePromptProtected(ctx, doc); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"labels": doc})
}

// promptLabelProtected reports whether moving `label` for prompt `name` is blocked.
// Moving to the version that already holds the label is always allowed (no-op).
func (s *Server) promptLabelProtected(ctx context.Context, name, label, targetVersion string) (bool, error) {
	doc, err := s.loadPromptProtected(ctx)
	if err != nil {
		return false, err
	}
	protected := false
	for _, l := range doc[name] {
		if l == label {
			protected = true
			break
		}
	}
	if !protected {
		return false, nil
	}
	list, err := s.ctl.ListPrompts(ctx)
	if err != nil {
		return false, err
	}
	for _, p := range list {
		if p.Name == name && p.Version == targetVersion && promptHasLabel(p, label) {
			return false, nil // 已指向目标版本：幂等 no-op 不拦
		}
	}
	return true, nil
}
