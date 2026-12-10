package api

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
)

// ---------------------------------------------------------------------------
// Prompt 依赖（C2）：正文里可以引用另一个版本 `{{> name@version}}`
//
// 引用只存在于正文里，存储格式不变。保存时校验三件事：被引用者存在、不是自引用、
// 不成环（DFS，环要给出路径）。读侧 GET .../deps 把「引用到但还没建」的列出来，
// 前端据此给「去创建」。
// ---------------------------------------------------------------------------

// promptDepRe 抓 {{> name@version}}：名字里不能有空白/大括号/@，版本到空白或
// 右括号为止（允许 v1.2 / 2026-05-01 这类带点带横线的版本号）。
var promptDepRe = regexp.MustCompile(`\{\{>\s*([^\s{}@>]+)@([^\s{}]+?)\s*\}\}`)

type promptDep struct {
	Name    string `json:"name"`
	Version string `json:"version"`
}

func promptDepKey(name, version string) string { return name + "@" + version }

// parsePromptDeps 按出现顺序返回正文里的引用（同一个引用只算一次）。
func parsePromptDeps(body string) []promptDep {
	matches := promptDepRe.FindAllStringSubmatch(body, -1)
	out := make([]promptDep, 0, len(matches))
	seen := make(map[string]bool, len(matches))
	for _, m := range matches {
		d := promptDep{Name: strings.TrimSpace(m[1]), Version: strings.TrimSpace(m[2])}
		if d.Name == "" || d.Version == "" || seen[promptDepKey(d.Name, d.Version)] {
			continue
		}
		seen[promptDepKey(d.Name, d.Version)] = true
		out = append(out, d)
	}
	return out
}

func promptDepKeys(deps []promptDep) []string {
	out := make([]string, 0, len(deps))
	for _, d := range deps {
		out = append(out, promptDepKey(d.Name, d.Version))
	}
	return out
}

// promptDepGraph 是「name@version → 它引用到的 name@version」。只包含存过的版本；
// 指向缺失版本的边留着但不参与 DFS（缺失单独报错）。
type promptDepGraph map[string][]string

// cycleFrom 从 start 出发找一条回到 start 的路径，返回 [start, …, start]；
// 没有环返回 nil。onPath 同时防住「环在别处」时的无限递归。
func (g promptDepGraph) cycleFrom(start string) []string {
	onPath := map[string]bool{start: true}
	var walk func(node string, path []string) []string
	walk = func(node string, path []string) []string {
		for _, dep := range g[node] {
			if dep == start {
				return append(append([]string{}, path...), dep)
			}
			if onPath[dep] {
				continue
			}
			onPath[dep] = true
			if got := walk(dep, append(append([]string{}, path...), dep)); got != nil {
				return got
			}
			onPath[dep] = false
		}
		return nil
	}
	return walk(start, []string{start})
}

// promptDepGraphOf 用已存的全部版本建图，(name, version) 的边换成 body 里写的，
// 这样「准备保存的这一版」能参与成环判断。
func (s *Server) promptDepGraphOf(ctx context.Context, name, version, body string) (promptDepGraph, map[string]bool, error) {
	list, err := s.ctl.ListPrompts(ctx)
	if err != nil {
		return nil, nil, err
	}
	graph := promptDepGraph{}
	exists := map[string]bool{}
	for _, p := range list {
		key := promptDepKey(p.Name, p.Version)
		graph[key] = promptDepKeys(parsePromptDeps(p.Body))
		exists[key] = true
	}
	start := promptDepKey(name, version)
	graph[start] = promptDepKeys(parsePromptDeps(body))
	exists[start] = true
	return graph, exists, nil
}

// validatePromptDeps 是保存前的校验，返回的错误直接当 400 文案给用户看。
func (s *Server) validatePromptDeps(ctx context.Context, name, version, body string) error {
	graph, exists, err := s.promptDepGraphOf(ctx, name, version, body)
	if err != nil {
		return err
	}
	start := promptDepKey(name, version)
	// 先查自引用和缺失：边不全的时候谈成环没有意义。
	for _, dep := range parsePromptDeps(body) {
		key := promptDepKey(dep.Name, dep.Version)
		if key == start {
			return fmt.Errorf("不能自引用：%s", key)
		}
		if !exists[key] {
			return fmt.Errorf("依赖不存在：%s", key)
		}
	}
	if path := graph.cycleFrom(start); len(path) > 0 {
		return fmt.Errorf("依赖成环：%s", strings.Join(path, " → "))
	}
	return nil
}

// handlePromptSave 是 POST /api/v1/prompts 的入口：先做 C2 的依赖校验，再把请求
// 原样交回既有的保存逻辑（handlePrompts 同时服务 GET，所以这里包一层而不动它）。
// 带 set_label 的请求只移动发布指针、不改正文，不参与校验。
func (s *Server) handlePromptSave(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		s.handlePrompts(w, r) // 交给原 handler 统一回 503 / 空列表
		return
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 1<<20))
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	r.Body = io.NopCloser(bytes.NewReader(raw))
	var req promptSaveReq
	if err := decodeJSON(r, &req); err != nil {
		// 解码失败让原 handler 报它自己的错，这里的包装不改变旧行为。
		r.Body = io.NopCloser(bytes.NewReader(raw))
		s.handlePrompts(w, r)
		return
	}
	name, version := strings.TrimSpace(req.Name), promptVersion(req.Version)
	if strings.TrimSpace(req.SetLabel) == "" && name != "" && version != "" {
		if err := s.validatePromptDeps(r.Context(), name, version, req.Body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
	}
	r.Body = io.NopCloser(bytes.NewReader(raw))
	s.handlePrompts(w, r)
}

// handlePromptDeps 是 GET /api/v1/prompts/{name}/{version}/deps：
// deps 是引用到且已存在的版本，missing 是引用到但还没有正文的版本（前端给「去创建」）。
func (s *Server) handlePromptDeps(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	name, version := r.PathValue("name"), r.PathValue("version")
	p, err := s.ctl.PromptVersion(r.Context(), name, version)
	if errors.Is(err, control.ErrPromptNotFound) {
		writeErr(w, 404, err.Error())
		return
	}
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	_, exists, err := s.promptDepGraphOf(r.Context(), name, version, p.Body)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	deps, missing := []promptDep{}, []promptDep{}
	for _, dep := range parsePromptDeps(p.Body) {
		if exists[promptDepKey(dep.Name, dep.Version)] {
			deps = append(deps, dep)
			continue
		}
		missing = append(missing, dep)
	}
	writeJSON(w, 200, map[string]any{"deps": deps, "missing": missing})
}
