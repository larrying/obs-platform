package api

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// automationDoc 是 POST/GET 的线上形状：{"automations":[...],"total":n}。
type automationDoc struct {
	Automations []automation `json:"automations"`
	Total       int          `json:"total"`
}

// saveAutomations 走真实 handler 保存一批配置，返回落库后的文档（id 是服务端生成的）。
func saveAutomations(t *testing.T, s *Server, body string) automationDoc {
	t.Helper()
	rec := controlRequest(t, s.handleAutomations, http.MethodPost, "/api/v1/automations", body, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("save automations status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var doc automationDoc
	if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
		t.Fatalf("decode save response: %v", err)
	}
	if len(doc.Automations) == 0 || doc.Automations[0].ID == "" {
		t.Fatalf("保存后必须回填服务端生成的 id: %+v", doc.Automations)
	}
	return doc
}

// ftp:// 这类地址既发不出去，也等于把本地文件当出口：必须在保存时挡掉（400），
// 而不是等告警来了才在日志里报错。
func TestAutomationsRejectsNonHTTPURL(t *testing.T) {
	s := newControlTestServer(t)
	rec := controlRequest(t, s.handleAutomations, http.MethodPost, "/api/v1/automations",
		`{"automations":[{"name":"推群","enabled":true,"trigger":{"type":"alert"},`+
			`"action":{"type":"webhook","url":"ftp://example.com/hook"}}]}`, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("ftp url status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "http(s)") {
		t.Errorf("错误说明应指出要求 http(s): %s", rec.Body.String())
	}
	// 落库的文档必须还是空的：校验失败不能写一半
	rec = controlRequest(t, s.handleAutomations, http.MethodGet, "/api/v1/automations", "", nil)
	if got := strings.TrimSpace(rec.Body.String()); got != `{"automations":[]}` {
		t.Errorf("校验失败后文档应为空, got %s", got)
	}
}

// 名称必填：没有名字的自动化在列表里无法区分，也没法在日志里指名道姓。
func TestAutomationsRequiresName(t *testing.T) {
	s := newControlTestServer(t)
	rec := controlRequest(t, s.handleAutomations, http.MethodPost, "/api/v1/automations",
		`{"automations":[{"name":"   ","enabled":true,"trigger":{"type":"alert"},`+
			`"action":{"type":"webhook","url":"https://example.com/hook"}}]}`, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty name status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
}

// 上限 20 条：21 条必须 400，而不是默默截断（截断等于悄悄删用户的配置）。
func TestAutomationsCapTwenty(t *testing.T) {
	s := newControlTestServer(t)
	items := make([]string, 0, automationCap+1)
	for i := 0; i < automationCap+1; i++ {
		items = append(items, fmt.Sprintf(
			`{"name":"au-%d","enabled":true,"trigger":{"type":"alert"},`+
				`"action":{"type":"webhook","url":"https://example.com/%d"}}`, i, i))
	}
	rec := controlRequest(t, s.handleAutomations, http.MethodPost, "/api/v1/automations",
		`{"automations":[`+strings.Join(items, ",")+`]}`, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("%d 条 status = %d, want 400 (%s)", automationCap+1, rec.Code, rec.Body.String())
	}
	// 正好 20 条要能存下
	rec = controlRequest(t, s.handleAutomations, http.MethodPost, "/api/v1/automations",
		`{"automations":[`+strings.Join(items[:automationCap], ",")+`]}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("%d 条 status = %d, want 200 (%s)", automationCap, rec.Code, rec.Body.String())
	}
}

// 测试端点必须带着真的签名头发出去：X-Obs-Signature = sha256=HMAC-SHA256(secret, body)。
// 下游就是靠这个头判断“这条确实来自 Obs”，签名口径错了等于所有自动化都不能用。
func TestAutomationTestEndpointSignsPayload(t *testing.T) {
	type captured struct {
		sig     string
		team    string
		ctype   string
		body    []byte
		hasBody bool
	}
	got := make(chan captured, 1)
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		got <- captured{sig: r.Header.Get("X-Obs-Signature"), team: r.Header.Get("X-Team"),
			ctype: r.Header.Get("Content-Type"), body: body, hasBody: true}
		w.WriteHeader(http.StatusAccepted)
	}))
	t.Cleanup(fake.Close)

	s := newControlTestServer(t)
	doc := saveAutomations(t, s, fmt.Sprintf(
		`{"automations":[{"name":"P1 告警推群","enabled":true,`+
			`"trigger":{"type":"alert","severity":["critical"]},`+
			`"action":{"type":"webhook","url":%q,"secret":"s3cr3t","headers":{"X-Team":"sre"}}}]}`,
		fake.URL))
	id := doc.Automations[0].ID
	if !strings.HasPrefix(id, "au_") {
		t.Errorf("automation id = %q, want au_ 前缀", id)
	}

	rec := controlRequest(t, s.handleAutomationTest, http.MethodPost,
		"/api/v1/automations/"+id+"/test", "", map[string]string{"id": id})
	if rec.Code != http.StatusOK {
		t.Fatalf("test 端点 status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var out struct {
		OK         bool  `json:"ok"`
		StatusCode int   `json:"status_code"`
		DurationMs int64 `json:"duration_ms"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode test 响应: %v", err)
	}
	if out.StatusCode != http.StatusAccepted || !out.OK {
		t.Fatalf("test 响应 = %+v, want status_code 202 且 ok", out)
	}
	if out.DurationMs < 0 {
		t.Errorf("duration_ms = %d 不能为负", out.DurationMs)
	}

	select {
	case c := <-got:
		if !c.hasBody || len(c.body) == 0 {
			t.Fatal("下游没有收到请求体")
		}
		mac := hmac.New(sha256.New, []byte("s3cr3t"))
		mac.Write(c.body)
		want := "sha256=" + hex.EncodeToString(mac.Sum(nil))
		if c.sig != want {
			t.Errorf("X-Obs-Signature = %q, want %q", c.sig, want)
		}
		if c.team != "sre" {
			t.Errorf("自定义头 X-Team = %q, want sre", c.team)
		}
		if !strings.Contains(c.ctype, "application/json") {
			t.Errorf("Content-Type = %q, want application/json", c.ctype)
		}
		var ev automationEvent
		if err := json.Unmarshal(c.body, &ev); err != nil {
			t.Fatalf("测试事件不是 JSON: %v", err)
		}
		if ev.Event != "test" || ev.AlertID != "system:test" || ev.SchemaVersion != 1 {
			t.Errorf("测试事件负载 = %+v", ev)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("下游 3s 内没有收到测试事件")
	}
}

// 没有控制面时：GET 回空数组（页面能渲染“没配”），POST 回 503 中文。
func TestAutomationsWithoutControlPlane(t *testing.T) {
	s := &Server{}
	rec := controlRequest(t, s.handleAutomations, http.MethodGet, "/api/v1/automations", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET status = %d, want 200", rec.Code)
	}
	if got := strings.TrimSpace(rec.Body.String()); got != `{"automations":[]}` {
		t.Errorf("GET body = %s, want {\"automations\":[]}", got)
	}
	rec = controlRequest(t, s.handleAutomations, http.MethodPost, "/api/v1/automations",
		`{"automations":[]}`, nil)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("POST status = %d, want 503 (%s)", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "控制面") {
		t.Errorf("503 必须是中文说明: %s", rec.Body.String())
	}
}

// dispatch 的两道闸：同一 alert 30s 内只发一次；同一自动化每分钟最多 10 次，
// 超出的丢弃并计数（这里直接数到 6 次丢弃）。
func TestDispatchAutomationsDedupeAndRateLimit(t *testing.T) {
	var delivered atomic.Int64
	fake := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.Copy(io.Discard, r.Body)
		delivered.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	t.Cleanup(fake.Close)

	s := newControlTestServer(t)
	doc := saveAutomations(t, s, fmt.Sprintf(
		`{"automations":[{"name":"推群","enabled":true,"trigger":{"type":"alert"},`+
			`"action":{"type":"webhook","url":%q}}]}`, fake.URL))
	auID := doc.Automations[0].ID

	waitFor := func(n int64) bool {
		deadline := time.Now().Add(3 * time.Second)
		for time.Now().Before(deadline) {
			if delivered.Load() >= n {
				return true
			}
			time.Sleep(10 * time.Millisecond)
		}
		return delivered.Load() >= n
	}

	ctx := context.Background()
	alert := func(id string) *store.Alert {
		return &store.Alert{ID: id, RuleName: "错误率过高", Severity: "critical", Status: "open",
			StartedMs: time.Now().UnixMilli()}
	}

	// 去重：同一个 alert id 连发两次，只能出去一次
	s.dispatchAutomations(ctx, alert("al_dedupe"))
	s.dispatchAutomations(ctx, alert("al_dedupe"))
	if !waitFor(1) {
		t.Fatalf("第一次告警没有被投递（delivered=%d）", delivered.Load())
	}
	time.Sleep(200 * time.Millisecond)
	if got := delivered.Load(); got != 1 {
		t.Fatalf("同一 alert 重复 dispatch 后投递数 = %d, want 1", got)
	}

	// 频控：再发 15 条不同告警，总数仍只能到 10；其余 6 条被丢弃并计数
	for i := 0; i < 15; i++ {
		s.dispatchAutomations(ctx, alert(fmt.Sprintf("al_flood_%02d", i)))
	}
	if !waitFor(automationPerMinute) {
		t.Fatalf("频控内应投递 %d 条, got %d", automationPerMinute, delivered.Load())
	}
	time.Sleep(300 * time.Millisecond)
	if got := delivered.Load(); got != automationPerMinute {
		t.Errorf("投递数 = %d, want %d（超出上限必须丢弃）", got, automationPerMinute)
	}
	if got := automationsGuard.droppedCount(auID); got != 6 {
		t.Errorf("丢弃计数 = %d, want 6", got)
	}
}

// 没有控制面时 dispatch 是空操作：不能 panic，也不能挡住告警写入。
func TestDispatchAutomationsWithoutControlPlane(t *testing.T) {
	s := &Server{}
	s.dispatchAutomations(context.Background(), &store.Alert{ID: "al_no_control_plane"})
	time.Sleep(50 * time.Millisecond) // 后台 goroutine 里读不到配置就返回
}

// 触发条件：severity 为空 = 全级别；给了列表就只命中其中之一；停用的永不命中。
func TestAutomationMatchesSeverity(t *testing.T) {
	critical := &store.Alert{ID: "al_1", Severity: "critical"}
	warning := &store.Alert{ID: "al_2", Severity: "warning"}

	all := automation{ID: "au_all", Enabled: true}
	if !all.matches(critical) || !all.matches(warning) {
		t.Errorf("severity 为空应命中所有级别")
	}
	only := automation{ID: "au_crit", Enabled: true, Trigger: automationTrigger{Severity: []string{"critical"}}}
	if !only.matches(critical) || only.matches(warning) {
		t.Errorf("severity=[critical] 只应命中 critical")
	}
	off := automation{ID: "au_off", Enabled: false}
	if off.matches(critical) {
		t.Errorf("停用的自动化不应触发")
	}
}

// 事件负载：深链固定为 /#/alerts/<id>，规则名缺失时用告警行上的 rule_name 兜底。
func TestAutomationEventDeepLink(t *testing.T) {
	s := &Server{}
	a := &store.Alert{ID: "al_abc", RuleID: "", RuleName: "错误率过高", Severity: "critical",
		Status: "open", Message: "当前值 23% 阈值 > 15%"}
	ev := s.buildAutomationEvent(context.Background(), a, "alert", 1700000000000)
	if ev.DeepLink != "/#/alerts/al_abc" {
		t.Errorf("deep_link = %q", ev.DeepLink)
	}
	if ev.Rule.Name != "错误率过高" || ev.Event != "alert" || ev.TimeMs != 1700000000000 {
		t.Errorf("event = %+v", ev)
	}
	// 规则已删、scope 没有 service/namespace/env 时留空，不拿租户冒充环境
	if ev.Service != "" || ev.Namespace != "" || ev.Env != "" {
		t.Errorf("service/namespace/env 无来源时应为空: %+v", ev)
	}
}
