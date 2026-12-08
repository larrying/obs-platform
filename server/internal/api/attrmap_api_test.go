package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/attrmap"
	"github.com/obsplatform/obs/server/internal/config"
)

// decodeAttrMapping 把响应解成 GET/POST 的视图形状。
func decodeAttrMapping(t *testing.T, body []byte) attrMappingView {
	t.Helper()
	var view attrMappingView
	if err := json.Unmarshal(body, &view); err != nil {
		t.Fatalf("decode attr-mapping view: %v (%s)", err, body)
	}
	return view
}

// 保存 → 读回：整份文档替换，target 白名单随响应下发（页面下拉框直接用）。
func TestAttrMappingSaveAndLoad(t *testing.T) {
	s := newControlTestServer(t)

	// 新实例的默认态：空配置 + 白名单，前端据此渲染空列表而不是报错
	rec := controlRequest(t, s.handleAttrMapping, http.MethodGet, "/api/v1/attr-mapping", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d: %s", rec.Code, rec.Body.String())
	}
	view := decodeAttrMapping(t, rec.Body.Bytes())
	if view.Groups == nil || len(view.Groups) != 0 {
		t.Fatalf("fresh groups = %+v, want empty array", view.Groups)
	}
	if len(view.Targets) != len(attrmap.Targets) || view.Targets[0] != "model" {
		t.Fatalf("targets = %v, want the attrmap whitelist", view.Targets)
	}

	body := `{"groups":[
		{"id":"","name":"  团队 A  ","enabled":true,"rules":[
			{"source":"  llm.model ","target":"model","transform":"lower","fallback":"gen_ai.request.model"}
		]},
		{"id":"g2","name":"兜底","enabled":false,"rules":[{"source":"ml_app","target":"app"}]}
	]}`
	rec = controlRequest(t, s.handleAttrMapping, http.MethodPost, "/api/v1/attr-mapping", body, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("POST status = %d: %s", rec.Code, rec.Body.String())
	}
	saved := decodeAttrMapping(t, rec.Body.Bytes())
	if len(saved.Groups) != 2 || saved.Groups[0].Name != "团队 A" {
		t.Fatalf("saved groups = %+v, want trimmed names", saved.Groups)
	}
	if saved.Groups[0].ID == "" {
		t.Error("new group must get a generated id")
	}
	if rule := saved.Groups[0].Rules[0]; rule.Source != "llm.model" || rule.Transform != "lower" || rule.Fallback != "gen_ai.request.model" {
		t.Errorf("saved rule = %+v", rule)
	}

	// 读回的是刚才写的那份（整体替换、不再拼接旧配置）
	rec = controlRequest(t, s.handleAttrMapping, http.MethodGet, "/api/v1/attr-mapping", "", nil)
	reloaded := decodeAttrMapping(t, rec.Body.Bytes())
	if len(reloaded.Groups) != 2 || reloaded.Groups[1].ID != "g2" || reloaded.Groups[1].Enabled {
		t.Fatalf("reloaded groups = %+v", reloaded.Groups)
	}
}

// 非法文档一律 400 + 中文原因，页面原样展示；合法的 400 不能变成 500。
func TestAttrMappingSaveRejectsBadDocuments(t *testing.T) {
	s := newControlTestServer(t)

	cases := []struct {
		name string
		body string
		want string
	}{
		{"target 不在白名单", `{"groups":[{"name":"g","enabled":true,"rules":[{"source":"llm.model","target":"modle"}]}]}`, "不在白名单内"},
		{"source 为空", `{"groups":[{"name":"g","enabled":true,"rules":[{"source":"","target":"model"}]}]}`, "缺少 source"},
		{"同组重复 target", `{"groups":[{"name":"g","enabled":true,"rules":[
			{"source":"a","target":"model"},{"source":"b","target":"model"}]}]}`, "重复"},
		{"坏 JSON", `{"groups":[`, "invalid body"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			rec := controlRequest(t, s.handleAttrMapping, http.MethodPost, "/api/v1/attr-mapping", c.body, nil)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400: %s", rec.Code, rec.Body.String())
			}
			var errBody struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &errBody); err != nil {
				t.Fatalf("decode error body: %v", err)
			}
			if !strings.Contains(errBody.Error, c.want) {
				t.Fatalf("error = %q, want it to mention %q", errBody.Error, c.want)
			}
		})
	}
}

// 控制面不可用时 POST 明确 503：映射必须落盘，不能只改内存。
func TestAttrMappingSaveRequiresControlPlane(t *testing.T) {
	s := &Server{}
	rec := controlRequest(t, s.handleAttrMapping, http.MethodPost, "/api/v1/attr-mapping",
		`{"groups":[{"name":"g","enabled":true,"rules":[{"source":"llm.model","target":"model"}]}]}`, nil)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503: %s", rec.Code, rec.Body.String())
	}
	// GET 仍然可用：空配置比 503 更接近事实
	rec = controlRequest(t, s.handleAttrMapping, http.MethodGet, "/api/v1/attr-mapping", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d: %s", rec.Code, rec.Body.String())
	}
	if view := decodeAttrMapping(t, rec.Body.Bytes()); len(view.Groups) != 0 {
		t.Fatalf("GET without control plane = %+v, want empty groups", view.Groups)
	}
}

// test 接口：hits 按「组顺序 → 规则顺序」返回，已经命中的 target 不会被后面的规则改写；
// 页面用 hits 的顺序渲染"命中来源"列表。
func TestAttrMappingTestHitsOrder(t *testing.T) {
	s := newControlTestServer(t)

	body := `{
		"attributes":{"llm.model":"GPT-4o","gen_ai.request.model":"claude-3-5-sonnet","ml_app":"checkout"},
		"groups":[
			{"id":"g1","name":"团队 A","enabled":true,"rules":[
				{"source":"llm.model","target":"model","transform":"lower"},
				{"source":"absent.key","target":"provider"}
			]},
			{"id":"g2","name":"兜底","enabled":true,"rules":[
				{"source":"gen_ai.request.model","target":"model"},
				{"source":"ml_app","target":"app"}
			]}
		]
	}`
	rec := controlRequest(t, s.handleAttrMappingTest, http.MethodPost, "/api/v1/attr-mapping/test", body, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	var view attrMappingTestView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode test view: %v", err)
	}
	if view.Mapped["model"] != "gpt-4o" {
		t.Errorf("mapped.model = %q, want first hit lowered", view.Mapped["model"])
	}
	if view.Mapped["app"] != "checkout" {
		t.Errorf("mapped.app = %q", view.Mapped["app"])
	}
	if _, ok := view.Mapped["provider"]; ok {
		t.Errorf("unmatched rule must not emit a value: %v", view.Mapped)
	}
	want := []attrmap.Hit{
		{Source: "llm.model", Target: "model", Value: "gpt-4o", RuleGroup: "团队 A"},
		{Source: "ml_app", Target: "app", Value: "checkout", RuleGroup: "兜底"},
	}
	if len(view.Hits) != len(want) {
		t.Fatalf("hits = %+v, want %+v", view.Hits, want)
	}
	for i, w := range want {
		if view.Hits[i] != w {
			t.Errorf("hit[%d] = %+v, want %+v", i, view.Hits[i], w)
		}
	}
}

// 没传 groups 时用已保存的配置（Test tab 打开但还没改过的场景）；传了空数组就是用空草稿。
func TestAttrMappingTestUsesSavedGroupsWhenOmitted(t *testing.T) {
	s := newControlTestServer(t)

	saved := `{"groups":[{"id":"g1","name":"团队 A","enabled":true,"rules":[{"source":"llm.model","target":"model"}]}]}`
	if rec := controlRequest(t, s.handleAttrMapping, http.MethodPost, "/api/v1/attr-mapping", saved, nil); rec.Code != http.StatusOK {
		t.Fatalf("seed status = %d: %s", rec.Code, rec.Body.String())
	}

	rec := controlRequest(t, s.handleAttrMappingTest, http.MethodPost, "/api/v1/attr-mapping/test",
		`{"attributes":{"llm.model":"gpt-4o"}}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d: %s", rec.Code, rec.Body.String())
	}
	var view attrMappingTestView
	if err := json.Unmarshal(rec.Body.Bytes(), &view); err != nil {
		t.Fatalf("decode test view: %v", err)
	}
	if view.Mapped["model"] != "gpt-4o" {
		t.Fatalf("mapped = %v, want the saved group applied", view.Mapped)
	}

	rec = controlRequest(t, s.handleAttrMappingTest, http.MethodPost, "/api/v1/attr-mapping/test",
		`{"attributes":{"llm.model":"gpt-4o"},"groups":[]}`, nil)
	var draftView attrMappingTestView
	if err := json.Unmarshal(rec.Body.Bytes(), &draftView); err != nil {
		t.Fatalf("decode test view: %v", err)
	}
	if len(draftView.Mapped) != 0 {
		t.Fatalf("mapped = %v, want empty draft to map nothing", draftView.Mapped)
	}
}

func TestAttrMappingTestRequiresAttributes(t *testing.T) {
	s := newControlTestServer(t)
	rec := controlRequest(t, s.handleAttrMappingTest, http.MethodPost, "/api/v1/attr-mapping/test", `{"groups":[]}`, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400: %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "attributes 必填") {
		t.Fatalf("body = %s", rec.Body.String())
	}
}

// 路由注册：三个端点必须真的挂在 mux 上。SPA 的兜底 "/" 会把拼错的路径
// 变成一份 200 的 index.html，所以这里断言的是"回的是映射 JSON"。
func TestAttrMappingRoutesRegistered(t *testing.T) {
	s := newControlTestServer(t)
	s.mux = http.NewServeMux()
	s.cfg = &config.Config{}
	s.routes()

	for _, c := range []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/v1/attr-mapping", ""},
		{http.MethodPost, "/api/v1/attr-mapping", `{"groups":[]}`},
		{http.MethodPost, "/api/v1/attr-mapping/test", `{"attributes":{"llm.model":"gpt-4o"}}`},
	} {
		var req *http.Request
		if c.body == "" {
			req = httptest.NewRequest(c.method, c.path, nil)
		} else {
			req = httptest.NewRequest(c.method, c.path, strings.NewReader(c.body))
		}
		rec := httptest.NewRecorder()
		s.mux.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("%s %s = %d: %s", c.method, c.path, rec.Code, rec.Body.String())
		}
		if ct := rec.Header().Get("Content-Type"); !strings.Contains(ct, "json") {
			t.Fatalf("%s %s content-type = %q, want the mapping JSON (route not registered?)", c.method, c.path, ct)
		}
	}
}
