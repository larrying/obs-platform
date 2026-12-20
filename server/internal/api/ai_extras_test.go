package api

import (
	"encoding/json"
	"github.com/obsplatform/obs/server/internal/config"
	"net/http"
	"strings"
	"testing"
)

func TestCorrectionsCRUD(t *testing.T) {
	s := newControlTestServer(t)
	rec := controlRequest(t, s.handleCorrections, http.MethodPost, "/api/v1/corrections",
		`{"trace_id":"trace-1","span_id":"span-1","field":"output","corrected":"fixed text","note":"typo"}`, nil)
	if rec.Code != 200 {
		t.Fatalf("create: %d %s", rec.Code, rec.Body.String())
	}
	rec = controlRequest(t, s.handleCorrections, http.MethodGet, "/api/v1/corrections?trace_id=trace-1", "", nil)
	if !strings.Contains(rec.Body.String(), "fixed text") {
		t.Fatalf("list missing correction: %s", rec.Body.String())
	}
	// invalid field / empty corrected are rejected
	if rec = controlRequest(t, s.handleCorrections, http.MethodPost, "/api/v1/corrections",
		`{"trace_id":"t","field":"other","corrected":"x"}`, nil); rec.Code != 400 {
		t.Fatalf("bad field status=%d", rec.Code)
	}
	rec = controlRequest(t, s.handleCorrections, http.MethodDelete, "/api/v1/corrections?trace_id=trace-1&span_id=span-1&field=output", "", nil)
	if rec.Code != 200 || !strings.Contains(rec.Body.String(), `"deleted":true`) {
		t.Fatalf("delete: %d %s", rec.Code, rec.Body.String())
	}
}

func TestPromptProtectedLabelsGuard(t *testing.T) {
	s := newControlTestServer(t)
	for _, v := range []string{"v1", "v2"} {
		rec := controlRequest(t, s.handlePrompts, http.MethodPost, "/api/v1/prompts",
			`{"name":"p-protect","version":"`+v+`","body":"hello"}`, nil)
		if rec.Code != 200 {
			t.Fatalf("create %s: %d %s", v, rec.Code, rec.Body.String())
		}
	}
	rec := controlRequest(t, s.handlePromptProtectedLabels, http.MethodPost, "/api/v1/prompt-protected-labels",
		`{"name":"p-protect","labels":["production"]}`, nil)
	if rec.Code != 200 {
		t.Fatalf("protect: %d %s", rec.Code, rec.Body.String())
	}
	blocked := controlRequest(t, s.handlePrompts, http.MethodPost, "/api/v1/prompts",
		`{"name":"p-protect","set_label":"production","version":"v2"}`, nil)
	if blocked.Code != 409 {
		t.Fatalf("protected move should 409, got %d %s", blocked.Code, blocked.Body.String())
	}
	// unprotect and retry succeeds
	controlRequest(t, s.handlePromptProtectedLabels, http.MethodPost, "/api/v1/prompt-protected-labels",
		`{"name":"p-protect","labels":[]}`, nil)
	ok := controlRequest(t, s.handlePrompts, http.MethodPost, "/api/v1/prompts",
		`{"name":"p-protect","set_label":"production","version":"v2"}`, nil)
	if ok.Code != 200 {
		t.Fatalf("unprotected move: %d %s", ok.Code, ok.Body.String())
	}
}

func TestPromptDeletePrunesProtectedLabel(t *testing.T) {
	s := newControlTestServer(t)
	for _, v := range []string{"v1", "v2"} {
		rec := controlRequest(t, s.handlePrompts, http.MethodPost, "/api/v1/prompts",
			`{"name":"delete-protected","version":"`+v+`","body":"hello"}`, nil)
		if rec.Code != 200 {
			t.Fatalf("create %s: %d %s", v, rec.Code, rec.Body.String())
		}
	}
	rec := controlRequest(t, s.handlePromptProtectedLabels, http.MethodPost, "/api/v1/prompt-protected-labels",
		`{"name":"delete-protected","labels":["production"]}`, nil)
	if rec.Code != 200 {
		t.Fatalf("protect: %d %s", rec.Code, rec.Body.String())
	}
	del := controlRequest(t, s.handlePromptDelete, http.MethodDelete, "/api/v1/prompts/delete-protected/v1", "",
		map[string]string{"name": "delete-protected", "version": "v1"})
	if del.Code != 200 {
		t.Fatalf("delete v1: %d %s", del.Code, del.Body.String())
	}
	doc, err := s.loadPromptProtected(t.Context())
	if err != nil || len(doc["delete-protected"]) != 1 {
		t.Fatalf("v2 仍在时应保留保护配置: doc=%v err=%v", doc, err)
	}
	del = controlRequest(t, s.handlePromptDelete, http.MethodDelete, "/api/v1/prompts/delete-protected/v2", "",
		map[string]string{"name": "delete-protected", "version": "v2"})
	if del.Code != 200 {
		t.Fatalf("delete v2: %d %s", del.Code, del.Body.String())
	}
	doc, err = s.loadPromptProtected(t.Context())
	if err != nil || len(doc["delete-protected"]) != 0 {
		t.Fatalf("最后一个版本删除后保护配置应清理: doc=%v err=%v", doc, err)
	}
}

func TestEvalTemplateTestRendersSample(t *testing.T) {
	s := &Server{cfg: &config.Config{}}
	rec := controlRequest(t, s.handleEvalTemplateTest, http.MethodPost, "/api/v1/eval-templates/test",
		`{"template":{"name":"t","prompt":"评审 {{output}}","output_kind":"numeric"}}`, nil)
	if rec.Code != 200 {
		t.Fatalf("status=%d %s", rec.Code, rec.Body.String())
	}
	var out struct {
		System     string `json:"system"`
		User       string `json:"user"`
		JudgeError string `json:"judge_error"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.System, "评审") || !strings.Contains(out.User, "订单 A1024") {
		t.Fatalf("rendered prompt wrong: %+v", out)
	}
	if out.JudgeError == "" {
		t.Fatalf("without judge model should explain judge_error")
	}
}

func TestPlaygroundMessagesAndToolsValidation(t *testing.T) {
	s := playgroundAITestServer()
	cases := []struct {
		body string
		want string
	}{
		{`{"messages":[{"role":"bad","content":"x"}]}`, "role 只能是"},
		{`{"messages":[{"role":"user","content":"   "}]}`, "内容不能为空"},
		{`{"messages":[{"role":"user","content":"hi"}],"tools":[{"type":"function","function":{"name":""}}]}`, "function.name"},
		{`{"messages":[{"role":"user","content":"hi"}],"tools":[{"type":"other"}]}`, "只支持 function"},
	}
	for _, c := range cases {
		rec := controlRequest(t, s.handlePlaygroundRun, http.MethodPost, "/api/v1/playground/run", c.body, nil)
		if rec.Code != 400 {
			t.Fatalf("want 400 for %s, got %d %s", c.body, rec.Code, rec.Body.String())
		}
		if msg := decodePlaygroundErr(t, rec.Body.Bytes()); !strings.Contains(msg, c.want) {
			t.Fatalf("error %q missing %q", msg, c.want)
		}
	}
}
