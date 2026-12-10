package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"
)

// ---------------------------------------------------------------------------
// Prompt 依赖（C2）：正文里的 {{> name@version}}
//
// 解析规则、保存时的三条校验（自引用 / 缺失 / 成环）和读侧 deps 接口都断言在这里。
// 每个用例都自己建它要的版本，"正常通过" 与 "被拒" 的差别只在正文里的那一行引用。
// ---------------------------------------------------------------------------

// savePrompt 打一次 POST /api/v1/prompts（走带依赖校验的入口，也就是线上那条路）。
func savePrompt(t *testing.T, s *Server, name, version, body string) (int, []byte) {
	t.Helper()
	payload, err := json.Marshal(map[string]any{"name": name, "version": version, "body": body})
	if err != nil {
		t.Fatalf("marshal prompt: %v", err)
	}
	rec := controlRequest(t, s.handlePromptSave, http.MethodPost, "/api/v1/prompts", string(payload), nil)
	return rec.Code, rec.Body.Bytes()
}

func mustSavePrompt(t *testing.T, s *Server, name, version, body string) {
	t.Helper()
	if code, resp := savePrompt(t, s, name, version, body); code != http.StatusOK {
		t.Fatalf("save %s@%s status = %d, want 200（%s）", name, version, code, resp)
	}
}

func promptDepsOf(t *testing.T, s *Server, name, version string) (deps, missing []promptDep) {
	t.Helper()
	rec := controlRequest(t, s.handlePromptDeps, http.MethodGet,
		"/api/v1/prompts/"+name+"/"+version+"/deps", "", map[string]string{"name": name, "version": version})
	if rec.Code != http.StatusOK {
		t.Fatalf("deps status = %d, want 200（%s）", rec.Code, rec.Body.String())
	}
	var out struct {
		Deps    []promptDep `json:"deps"`
		Missing []promptDep `json:"missing"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode deps: %v", err)
	}
	return out.Deps, out.Missing
}

func depKeys(deps []promptDep) []string {
	out := make([]string, 0, len(deps))
	for _, d := range deps {
		out = append(out, d.Name+"@"+d.Version)
	}
	return out
}

func sameKeys(got, want []string) bool {
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i] != want[i] {
			return false
		}
	}
	return true
}

// {{> n@v}} 的解析：允许括号内空白、版本带点/横线，重复引用只算一次，
// 变量占位 {{x}} 不算依赖。
func TestParsePromptDeps(t *testing.T) {
	body := "你是客服，先看 {{context}}。\n" +
		"{{> 退款政策@v2 }}\n" +
		"{{>billing-faq@2026-05-01}}\n" +
		"{{> 退款政策@v2 }}" // 重复引用

	got := depKeys(parsePromptDeps(body))
	want := []string{"退款政策@v2", "billing-faq@2026-05-01"}
	if !sameKeys(got, want) {
		t.Fatalf("parsePromptDeps = %v, want %v", got, want)
	}
	if n := len(parsePromptDeps("没有引用 {{name}}")); n != 0 {
		t.Fatalf("普通变量占位被当成依赖：%v", parsePromptDeps("没有引用 {{name}}"))
	}
}

// 自引用是 400：同一版引用自己一定是坏数据（渲染时无限展开）。
func TestPromptSaveSelfDepRejected(t *testing.T) {
	s := newControlTestServer(t)

	code, body := savePrompt(t, s, "loop", "v1", "前言 {{> loop@v1}} 后记")
	if code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "不能自引用：loop@v1") {
		t.Fatalf("error = %q, want 提到「不能自引用：loop@v1」", msg)
	}
	// 同名不同版本不是自引用（v2 引用 v1 是正常演进）。
	mustSavePrompt(t, s, "loop", "v1", "第一版正文")
	mustSavePrompt(t, s, "loop", "v2", "{{> loop@v1}}")
}

// A→B→A 成环是 400，且错误信息带出环路径（否则用户只知道“成环了”却不知道在哪）。
func TestPromptSaveCycleRejected(t *testing.T) {
	s := newControlTestServer(t)

	mustSavePrompt(t, s, "a", "v1", "A 的正文")
	mustSavePrompt(t, s, "b", "v1", "B 引用 {{> a@v1}}")

	code, body := savePrompt(t, s, "a", "v1", "A 引用 {{> b@v1}}")
	if code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400（%s）", code, body)
	}
	msg := httpErrMsg(t, body)
	if !strings.Contains(msg, "依赖成环") {
		t.Fatalf("error = %q, want 提到「依赖成环」", msg)
	}
	if !strings.Contains(msg, "a@v1 → b@v1 → a@v1") {
		t.Fatalf("error = %q, want 含环路径 a@v1 → b@v1 → a@v1", msg)
	}
	// 成环的保存必须整体失败：a@v1 的正文还是旧的。
	deps, missing := promptDepsOf(t, s, "a", "v1")
	if len(deps) != 0 || len(missing) != 0 {
		t.Fatalf("deps = %v / missing = %v, want 空（保存失败不能写进正文）", depKeys(deps), depKeys(missing))
	}
}

// 引用了没保存过的版本是 400，文案给出 name@version 才能照着去建。
func TestPromptSaveMissingDepRejected(t *testing.T) {
	s := newControlTestServer(t)

	code, body := savePrompt(t, s, "billing", "v1", "{{> 退款政策@v2}}")
	if code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "依赖不存在：退款政策@v2") {
		t.Fatalf("error = %q, want 提到「依赖不存在：退款政策@v2」", msg)
	}
}

// 正常的两层链（c → b → a）要能存下，并且 deps 接口按引用顺序列出来。
func TestPromptSaveChainedDepsOK(t *testing.T) {
	s := newControlTestServer(t)

	mustSavePrompt(t, s, "a", "v1", "最底层：只有变量 {{context}}")
	mustSavePrompt(t, s, "b", "v1", "中层：{{> a@v1}}")
	mustSavePrompt(t, s, "c", "v1", "顶层：{{> b@v1}}")

	deps, missing := promptDepsOf(t, s, "c", "v1")
	if !sameKeys(depKeys(deps), []string{"b@v1"}) {
		t.Fatalf("deps = %v, want [b@v1]", depKeys(deps))
	}
	if len(missing) != 0 {
		t.Fatalf("missing = %v, want 空", depKeys(missing))
	}
	deps, _ = promptDepsOf(t, s, "b", "v1")
	if !sameKeys(depKeys(deps), []string{"a@v1"}) {
		t.Fatalf("deps = %v, want [a@v1]", depKeys(deps))
	}
}

// 读侧把「引用到但还没建」的单列出来（依赖在保存之后被删掉的那条路），
// 前端据此给红色 + 「去创建」。
func TestPromptDepsEndpointListsMissing(t *testing.T) {
	s := newControlTestServer(t)

	mustSavePrompt(t, s, "a", "v1", "A 的正文")
	mustSavePrompt(t, s, "ghost", "v9", "会被删掉的正文")
	mustSavePrompt(t, s, "b", "v1", "{{> a@v1}} 与 {{> ghost@v9}}")

	// 引用者建好之后再删掉被引用者：deps 只剩存在的那个，另一个进 missing。
	rec := controlRequest(t, s.handlePromptDelete, http.MethodDelete, "/api/v1/prompts/ghost/v9", "",
		map[string]string{"name": "ghost", "version": "v9"})
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status = %d, want 200（%s）", rec.Code, rec.Body.String())
	}

	deps, missing := promptDepsOf(t, s, "b", "v1")
	if !sameKeys(depKeys(deps), []string{"a@v1"}) {
		t.Fatalf("deps = %v, want [a@v1]", depKeys(deps))
	}
	if !sameKeys(depKeys(missing), []string{"ghost@v9"}) {
		t.Fatalf("missing = %v, want [ghost@v9]", depKeys(missing))
	}

	// 不存在的版本没有依赖可言：404 而不是空 deps（空 deps 会被读成“没有任何依赖”）。
	rec = controlRequest(t, s.handlePromptDeps, http.MethodGet, "/api/v1/prompts/b/v7/deps", "",
		map[string]string{"name": "b", "version": "v7"})
	if rec.Code != http.StatusNotFound {
		t.Fatalf("unknown version status = %d, want 404（%s）", rec.Code, rec.Body.String())
	}
}

// 切 label 不改正文，所以也不能因为历史正文里的依赖被删掉就拦住发布。
func TestPromptSetLabelSkipsDepCheck(t *testing.T) {
	s := newControlTestServer(t)

	mustSavePrompt(t, s, "a", "v1", "会消失的正文")
	mustSavePrompt(t, s, "b", "v1", "{{> a@v1}}")
	rec := controlRequest(t, s.handlePromptDelete, http.MethodDelete, "/api/v1/prompts/a/v1", "",
		map[string]string{"name": "a", "version": "v1"})
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status = %d, want 200（%s）", rec.Code, rec.Body.String())
	}

	payload, _ := json.Marshal(map[string]any{"name": "b", "set_label": "production", "version": "v1"})
	rec = controlRequest(t, s.handlePromptSave, http.MethodPost, "/api/v1/prompts", string(payload), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("set_label status = %d, want 200（%s）", rec.Code, rec.Body.String())
	}
}
