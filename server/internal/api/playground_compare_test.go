package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/obsplatform/obs/server/internal/ai"
	"github.com/obsplatform/obs/server/internal/config"
)

// playgroundAITestServer 是“已配置模型”的 Server：对比接口在分发前会检查
// AI 配置（未配置 → 503），测试不连真端点，所以只把配置填成合法的样子。
// s.ai 也建一个（不建就直接判未配置），但被测路径都走 playgroundRunOneFn 假实现，
// 所以它永远记不住到网络。
func playgroundAITestServer() *Server {
	cfg := config.Config{AI: config.AIConfig{
		Enabled: true, BaseURL: "http://ai.invalid/v1", Model: "gpt-4o", APIKey: "sk-test-secret",
	}}
	return &Server{cfg: &cfg, ai: ai.New(ai.Config{
		BaseURL: cfg.AI.BaseURL, Model: cfg.AI.Model, APIKey: cfg.AI.APIKey,
	})}
}

// stubPlaygroundRunOne 换掉真调用：单测不打真网络，也不需要任何 key。
// 返回的 map 记录每个模型实际收到的渲染后 prompt，用来断言三列吃的是同一份输入。
func stubPlaygroundRunOne(t *testing.T, fn func(ctx context.Context, model string, temperature float64, maxTokens int, rendered string) (playgroundRunResult, error)) {
	t.Helper()
	prev := playgroundRunOneFn
	playgroundRunOneFn = func(s *Server, ctx context.Context, model string, temperature float64, maxTokens int, rendered string) (playgroundRunResult, error) {
		return fn(ctx, model, temperature, maxTokens, rendered)
	}
	t.Cleanup(func() { playgroundRunOneFn = prev })
}

// decodePlaygroundErr 读 writeErr 的 {"error":…} 形状。
func decodePlaygroundErr(t *testing.T, body []byte) string {
	t.Helper()
	var v struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(body, &v); err != nil {
		t.Fatalf("decode error body %q: %v", string(body), err)
	}
	return v.Error
}

// 1 个都不给 / 超过 3 个都是 400，且提示是能照着做的中文。
func TestPlaygroundCompareRejectsRunCount(t *testing.T) {
	s := playgroundAITestServer()
	stubPlaygroundRunOne(t, func(context.Context, string, float64, int, string) (playgroundRunResult, error) {
		t.Error("runs 数量非法时不该调用模型")
		return playgroundRunResult{}, nil
	})

	cases := []struct {
		name string
		body string
		want string
	}{
		{"none", `{"prompt":"hi {{a}}","vars":{"a":"x"},"runs":[]}`, "至少一个模型"},
		{"four", `{"prompt":"hi","runs":[{"model":"a"},{"model":"b"},{"model":"c"},{"model":"d"}]}`, "一次最多对比 3 个模型"},
	}
	for _, c := range cases {
		rec := controlRequest(t, s.handlePlaygroundCompare, http.MethodPost, "/api/v1/playground/compare", c.body, nil)
		if rec.Code != http.StatusBadRequest {
			t.Fatalf("%s: status = %d, want 400 (%s)", c.name, rec.Code, rec.Body.String())
		}
		if msg := decodePlaygroundErr(t, rec.Body.Bytes()); !strings.Contains(msg, c.want) {
			t.Errorf("%s: error = %q, want contains %q", c.name, msg, c.want)
		}
	}
}

// 单列失败不影响其它列：失败那列 ok=false + 中文原因，成功那列照常带耗时/token/成本；
// 两列吃的是同一份渲染后的 prompt，顺序与请求里的 runs 一致。
func TestPlaygroundCompareIsolatesModelFailures(t *testing.T) {
	s := playgroundAITestServer()
	var mu sync.Mutex
	seen := map[string]string{}
	stubPlaygroundRunOne(t, func(_ context.Context, model string, temp float64, maxTokens int, rendered string) (playgroundRunResult, error) {
		mu.Lock()
		seen[model] = rendered
		mu.Unlock()
		if model == "broken-model" {
			return playgroundRunResult{Model: model, LatencyMS: 7}, fmt.Errorf("upstream 500: %s", "boom")
		}
		return playgroundRunResult{
			Model: model, Output: "answer from " + model, LatencyMS: 12,
			Usage:    playgroundUsage{InputTokens: 11, OutputTokens: 22},
			CostUSD:  0.001234,
			Warnings: []string{},
		}, nil
	})

	rec := controlRequest(t, s.handlePlaygroundCompare, http.MethodPost, "/api/v1/playground/compare",
		`{"prompt":"你好 {{a}}","vars":{"a":"zoe","unused":"x"},"runs":[{"model":"gpt-4o","temperature":0.5,"max_tokens":128},{"model":"broken-model"}]}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200 (%s)", rec.Code, rec.Body.String())
	}
	var out struct {
		Results []playgroundCompareItem `json:"results"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(out.Results) != 2 {
		t.Fatalf("results = %+v, want 2", out.Results)
	}
	ok, bad := out.Results[0], out.Results[1]
	if ok.Model != "gpt-4o" || !ok.OK || ok.Output != "answer from gpt-4o" {
		t.Errorf("first column = %+v", ok)
	}
	if ok.LatencyMS != 12 || ok.Usage.InputTokens != 11 || ok.Usage.OutputTokens != 22 || ok.CostUSD != 0.001234 {
		t.Errorf("first column metrics = %+v", ok)
	}
	if bad.Model != "broken-model" || bad.OK {
		t.Errorf("second column = %+v", bad)
	}
	if !strings.Contains(bad.Error, "模型调用失败") || !strings.Contains(bad.Error, "boom") {
		t.Errorf("second column error = %q", bad.Error)
	}
	if bad.LatencyMS != 7 {
		t.Errorf("second column latency = %d, want 7", bad.LatencyMS)
	}
	if ok.Warnings == nil || bad.Warnings == nil {
		t.Errorf("warnings must be [] not null: %+v / %+v", ok.Warnings, bad.Warnings)
	}
	// 变量只渲染一次：两列拿到的 prompt 必须完全相同（未提供的变量原样保留）
	if seen["gpt-4o"] != "你好 zoe" || seen["broken-model"] != seen["gpt-4o"] {
		t.Errorf("rendered prompts = %+v", seen)
	}
}

// 密钥回显在 provider 的报错里时，对比列也必须脱敏。
func TestPlaygroundCompareRedactsAPIKey(t *testing.T) {
	s := playgroundAITestServer()
	stubPlaygroundRunOne(t, func(_ context.Context, model string, _ float64, _ int, _ string) (playgroundRunResult, error) {
		return playgroundRunResult{Model: model}, fmt.Errorf("401 invalid api key sk-test-secret")
	})
	rec := controlRequest(t, s.handlePlaygroundCompare, http.MethodPost, "/api/v1/playground/compare",
		`{"prompt":"hi","runs":[{"model":"gpt-4o"}]}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d (%s)", rec.Code, rec.Body.String())
	}
	body := rec.Body.String()
	if strings.Contains(body, "sk-test-secret") {
		t.Errorf("compare response leaked the api key: %s", body)
	}
	if !strings.Contains(body, "***") {
		t.Errorf("expected redacted key in response: %s", body)
	}
}

// 未配置模型是 503 + 中文引导（与单跑一致），不是 500/400。
func TestPlaygroundCompareNeedsAIConfig(t *testing.T) {
	s := &Server{cfg: &config.Config{}}
	stubPlaygroundRunOne(t, func(context.Context, string, float64, int, string) (playgroundRunResult, error) {
		t.Error("未配置模型时不该调用模型")
		return playgroundRunResult{}, nil
	})
	rec := controlRequest(t, s.handlePlaygroundCompare, http.MethodPost, "/api/v1/playground/compare",
		`{"prompt":"hi","runs":[{"model":"gpt-4o"}]}`, nil)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("status = %d, want 503 (%s)", rec.Code, rec.Body.String())
	}
	if msg := decodePlaygroundErr(t, rec.Body.Bytes()); !strings.Contains(msg, "模型未配置") {
		t.Errorf("error = %q", msg)
	}
}

func postPlaygroundPreset(t *testing.T, s *Server, body string) *httptest.ResponseRecorder {
	t.Helper()
	return controlRequest(t, s.handlePlaygroundPresets, http.MethodPost, "/api/v1/playground/presets", body, nil)
}

// 重名 400；带 id 更新自己（名字不变）不算重名，且更新后仍是一条。
func TestPlaygroundPresetsRejectsDuplicateName(t *testing.T) {
	s := newControlTestServer(t)

	rec := postPlaygroundPreset(t, s, `{"name":"日常对比","prompt":"hi {{a}}","vars":{"a":"x"},"runs":[{"model":"gpt-4o"}]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var saved struct {
		Presets []playgroundPreset `json:"presets"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &saved); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	if len(saved.Presets) != 1 || saved.Presets[0].ID == "" || saved.Presets[0].CreatedMS == 0 {
		t.Fatalf("created presets = %+v", saved.Presets)
	}
	id := saved.Presets[0].ID

	rec = postPlaygroundPreset(t, s, `{"name":"日常对比","runs":[]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("duplicate status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
	if msg := decodePlaygroundErr(t, rec.Body.Bytes()); !strings.Contains(msg, "预设名称已存在") {
		t.Errorf("duplicate error = %q", msg)
	}

	rec = postPlaygroundPreset(t, s, `{"id":"`+id+`","name":"日常对比","prompt":"改过的","runs":[{"model":"gpt-4o"},{"model":"deepseek-chat"}]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("update status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var updated struct {
		Presets []playgroundPreset `json:"presets"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &updated); err != nil {
		t.Fatalf("decode update: %v", err)
	}
	if len(updated.Presets) != 1 {
		t.Fatalf("update must replace the same preset, got %+v", updated.Presets)
	}
	got := updated.Presets[0]
	if got.ID != id || got.Prompt != "改过的" || len(got.Runs) != 2 || got.Runs[1].Model != "deepseek-chat" {
		t.Errorf("updated preset = %+v", got)
	}
	if got.CreatedMS != saved.Presets[0].CreatedMS {
		t.Errorf("created_ms changed on update: %d → %d", saved.Presets[0].CreatedMS, got.CreatedMS)
	}

	// 列表接口读到的就是刚存下的那一条
	rec = controlRequest(t, s.handlePlaygroundPresets, http.MethodGet, "/api/v1/playground/presets", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d (%s)", rec.Code, rec.Body.String())
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &updated); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if len(updated.Presets) != 1 || updated.Presets[0].Prompt != "改过的" {
		t.Errorf("listed presets = %+v", updated.Presets)
	}
}

// 名称必填、长度上限 64：没有名字的预设在列表里无法区分。
func TestPlaygroundPresetsValidatesName(t *testing.T) {
	s := newControlTestServer(t)
	rec := postPlaygroundPreset(t, s, `{"name":"   ","runs":[]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("empty name status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
	rec = postPlaygroundPreset(t, s, `{"name":"`+strings.Repeat("长", playgroundPresetNameMaxLen+1)+`","runs":[]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("long name status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
	if msg := decodePlaygroundErr(t, rec.Body.Bytes()); !strings.Contains(msg, "最长 64") {
		t.Errorf("long name error = %q", msg)
	}
}

// 超过 50 条 400；但带 id 更新已有那条仍然允许（覆盖不该被条数卡住）。
func TestPlaygroundPresetsRejectsBeyondLimit(t *testing.T) {
	s := newControlTestServer(t)
	seed := make([]playgroundPreset, playgroundPresetsMax)
	for i := range seed {
		seed[i] = playgroundPreset{ID: fmt.Sprintf("pgp_%02d", i), Name: fmt.Sprintf("预设 %02d", i), Runs: []playgroundRunIn{}}
	}
	if err := s.ctl.SetJSONSetting(t.Context(), playgroundPresetsSettingKey, seed); err != nil {
		t.Fatalf("seed presets: %v", err)
	}

	rec := postPlaygroundPreset(t, s, `{"name":"第 51 个","runs":[]}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400 (%s)", rec.Code, rec.Body.String())
	}
	if msg := decodePlaygroundErr(t, rec.Body.Bytes()); !strings.Contains(msg, "最多保存 50 个预设") {
		t.Errorf("limit error = %q", msg)
	}

	rec = postPlaygroundPreset(t, s, `{"id":"pgp_07","name":"预设 07 改","runs":[]}`)
	if rec.Code != http.StatusOK {
		t.Fatalf("update at limit status = %d, want 200 (%s)", rec.Code, rec.Body.String())
	}
	list, err := s.playgroundPresets(t.Context())
	if err != nil {
		t.Fatalf("read presets: %v", err)
	}
	if len(list) != playgroundPresetsMax {
		t.Errorf("presets = %d, want %d", len(list), playgroundPresetsMax)
	}
}

// 没有控制面：GET 给空列表（页面照常画），POST 503 中文（保存不了就直说）。
func TestPlaygroundPresetsWithoutControlPlane(t *testing.T) {
	s := &Server{}
	rec := controlRequest(t, s.handlePlaygroundPresets, http.MethodGet, "/api/v1/playground/presets", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d (%s)", rec.Code, rec.Body.String())
	}
	var list struct {
		Presets []playgroundPreset `json:"presets"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	if list.Presets == nil || len(list.Presets) != 0 {
		t.Errorf("presets = %+v, want empty array", list.Presets)
	}

	rec = postPlaygroundPreset(t, s, `{"name":"x","runs":[]}`)
	if rec.Code != http.StatusServiceUnavailable {
		t.Fatalf("save status = %d, want 503 (%s)", rec.Code, rec.Body.String())
	}
	if msg := decodePlaygroundErr(t, rec.Body.Bytes()); !strings.Contains(msg, "控制面") {
		t.Errorf("save error = %q", msg)
	}
}
