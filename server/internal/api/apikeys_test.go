package api

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/control"
)

// newControlTestServer 给只依赖控制面的 API（评论 / 密钥）用：数据面可以缺省，
// 控制面必须是真的 SQLite，否则“明文不落库”这类断言测不到。
func newControlTestServer(t *testing.T) *Server {
	t.Helper()
	ctl, err := control.Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatalf("control.Open: %v", err)
	}
	t.Cleanup(func() { _ = ctl.Close() })
	return &Server{ctl: ctl}
}

// controlRequest 直接调 handler（不经过 mux），pathValues 补 PathValue。
func controlRequest(t *testing.T, h http.HandlerFunc, method, target, body string, pathValues map[string]string) *httptest.ResponseRecorder {
	t.Helper()
	var req *http.Request
	if body == "" {
		req = httptest.NewRequest(method, target, nil)
	} else {
		req = httptest.NewRequest(method, target, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
	}
	for k, v := range pathValues {
		req.SetPathValue(k, v)
	}
	rec := httptest.NewRecorder()
	h(rec, req)
	return rec
}

// 密钥明文只在创建响应里出现一次：列表只有前 8 位前缀 + sha256 前 16 位，
// 控制面文档里也只有 sha256，没有可回显的明文。
func TestAPIKeysSecretShownOnce(t *testing.T) {
	s := newControlTestServer(t)

	rec := controlRequest(t, s.handleAPIKeys, http.MethodPost, "/api/v1/api-keys", `{"name":"ci-writer"}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Key    apiKeyView `json:"key"`
		Secret string     `json:"secret"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	if !strings.HasPrefix(created.Secret, "obs_") || len(created.Secret) != 52 {
		t.Fatalf("secret = %q, want obs_ + 48 hex", created.Secret)
	}
	// id 不能由明文片段拼出来，否则列表等于泄漏密钥的一部分
	if strings.Contains(created.Key.ID, created.Secret[len(created.Secret)-8:]) {
		t.Errorf("id %q must not embed the secret", created.Key.ID)
	}
	if created.Key.Prefix != created.Secret[:8] {
		t.Errorf("prefix = %q, want first 8 chars %q", created.Key.Prefix, created.Secret[:8])
	}
	sum := sha256.Sum256([]byte(created.Secret))
	wantHash := hex.EncodeToString(sum[:])
	if created.Key.HashPrefix != wantHash[:16] {
		t.Errorf("hash_prefix = %q, want %q", created.Key.HashPrefix, wantHash[:16])
	}
	if created.Key.Status != "active" || created.Key.Name != "ci-writer" {
		t.Errorf("key view = %+v", created.Key)
	}

	// 列表：不回明文，也不回完整 sha256
	rec = controlRequest(t, s.handleAPIKeys, http.MethodGet, "/api/v1/api-keys", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d", rec.Code)
	}
	body := rec.Body.String()
	if strings.Contains(body, created.Secret) {
		t.Errorf("list leaked the secret: %s", body)
	}
	if strings.Contains(body, wantHash) {
		t.Errorf("list leaked the full hash: %s", body)
	}
	var list struct {
		Keys  []apiKeyView `json:"keys"`
		Total int          `json:"total"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if list.Total != 1 || len(list.Keys) != 1 || list.Keys[0].HashPrefix != wantHash[:16] {
		t.Fatalf("list = %+v", list)
	}

	// 控制面文档：只存 sha256 与前缀，明文不在里面
	var stored []apiKey
	if _, err := s.ctl.GetJSONSetting(t.Context(), settingAPIKeys, &stored); err != nil {
		t.Fatalf("read setting: %v", err)
	}
	if len(stored) != 1 || stored[0].Hash != wantHash || stored[0].Hash == created.Secret {
		t.Fatalf("stored = %+v", stored)
	}
	var raw string
	if v, ok := s.ctl.GetSetting(t.Context(), settingAPIKeys); ok {
		raw = v
	}
	if strings.Contains(raw, created.Secret) {
		t.Errorf("stored document contains the plaintext secret")
	}

	// 删除后列表为空，再删一次是 404（别让页面以为删掉了）
	rec = controlRequest(t, s.handleAPIKeys, http.MethodDelete, "/api/v1/api-keys/"+created.Key.ID, "", map[string]string{"id": created.Key.ID})
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status = %d, body = %s", rec.Code, rec.Body.String())
	}
	rec = controlRequest(t, s.handleAPIKeys, http.MethodGet, "/api/v1/api-keys", "", nil)
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatalf("decode list after delete: %v", err)
	}
	if list.Total != 0 || len(list.Keys) != 0 {
		t.Errorf("list after delete = %+v", list)
	}
	rec = controlRequest(t, s.handleAPIKeys, http.MethodDelete, "/api/v1/api-keys/"+created.Key.ID, "", map[string]string{"id": created.Key.ID})
	if rec.Code != http.StatusNotFound {
		t.Errorf("second delete status = %d, want 404", rec.Code)
	}
}

// 名称为空要 400：没有名字的密钥在列表里无法区分。
func TestAPIKeysCreateRequiresName(t *testing.T) {
	s := newControlTestServer(t)
	rec := controlRequest(t, s.handleAPIKeys, http.MethodPost, "/api/v1/api-keys", `{"name":"   "}`, nil)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
}
