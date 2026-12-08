package attrmap

import (
	"context"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/control"
)

// 一条规则命中后，后面的规则不能再改这个 target —— 组顺序就是优先级：
// 上面是团队自己的具体字段，下面是通用兜底。
func TestMapFirstHitWins(t *testing.T) {
	groups := []Group{
		{ID: "g1", Name: "团队 A", Enabled: true, Rules: []Rule{
			{Source: "llm.model", Target: "model"},
		}},
		{ID: "g2", Name: "兜底", Enabled: true, Rules: []Rule{
			{Source: "gen_ai.request.model", Target: "model"},
			{Source: "gen_ai.usage.prompt_tokens", Target: "prompt_tokens"},
		}},
	}
	attrs := map[string]any{
		"llm.model":                      "gpt-4o",
		"gen_ai.request.model":           "claude-3-5-sonnet",
		"gen_ai.usage.prompt_tokens":     float64(1200),
		"gen_ai.usage.completion_tokens": float64(80),
	}

	got := Map(groups, attrs)

	want := map[string]string{"model": "gpt-4o", "prompt_tokens": "1200"}
	if !reflect.DeepEqual(got.Mapped, want) {
		t.Errorf("mapped = %v, want %v", got.Mapped, want)
	}
	// 命中记录按文档顺序（组 → 规则），页面用它渲染"谁提供了这个字段"
	wantHits := []Hit{
		{Source: "llm.model", Target: "model", Value: "gpt-4o", RuleGroup: "团队 A"},
		{Source: "gen_ai.usage.prompt_tokens", Target: "prompt_tokens", Value: "1200", RuleGroup: "兜底"},
	}
	if !reflect.DeepEqual(got.Hits, wantHits) {
		t.Errorf("hits = %+v, want %+v", got.Hits, wantHits)
	}
}

// transform 是「一条规则一个动作」：lower 只转小写、trim 只去首尾空白，
// 需要两者都做就配两条规则（先 trim 的那条会先命中）。
func TestMapTransform(t *testing.T) {
	groups := []Group{{ID: "g1", Name: "转换", Enabled: true, Rules: []Rule{
		{Source: "Model", Target: "model", Transform: TransformLower},
		{Source: "Team", Target: "app", Transform: TransformTrim},
	}}}
	got := Map(groups, map[string]any{"Model": "  GPT-4o ", "Team": "  billing-svc  "})

	if v := got.Mapped["model"]; v != "  gpt-4o " {
		t.Errorf("model = %q, want lower only (spaces kept)", v)
	}
	if v := got.Mapped["app"]; v != "billing-svc" {
		t.Errorf("app = %q, want trimmed", v)
	}
}

// fallback 是备用属性名（不是常量兜底值）：source 缺失或值为空白时改用它。
func TestMapFallback(t *testing.T) {
	groups := []Group{{ID: "g1", Name: "兼容 Phoenix", Enabled: true, Rules: []Rule{
		{Source: "llm.model", Target: "model", Fallback: "gen_ai.request.model"},
	}}}
	got := Map(groups, map[string]any{"gen_ai.request.model": "claude-3-5-sonnet"})
	if v := got.Mapped["model"]; v != "claude-3-5-sonnet" {
		t.Fatalf("model = %q, want fallback value", v)
	}
	if len(got.Hits) != 1 || got.Hits[0].Source != "gen_ai.request.model" {
		t.Fatalf("hits = %+v, want hit reported on the fallback key", got.Hits)
	}

	// source 存在但只有空白：trim 的语义上等于没值，fallback 仍然命中
	got = Map(groups, map[string]any{"llm.model": "   ", "gen_ai.request.model": "gemini-2.0"})
	if v := got.Mapped["model"]; v != "gemini-2.0" {
		t.Fatalf("model = %q, want fallback after blank source", v)
	}

	// source 有值就轮不到 fallback
	got = Map(groups, map[string]any{"llm.model": "gpt-4o", "gen_ai.request.model": "claude-3-5-sonnet"})
	if v := got.Mapped["model"]; v != "gpt-4o" {
		t.Fatalf("model = %q, want primary source", v)
	}
}

// 未命中的规则什么都不输出（不是空串），停用的组整组不参与。
func TestMapMissAndDisabledGroup(t *testing.T) {
	groups := []Group{
		{ID: "off", Name: "停用的组", Enabled: false, Rules: []Rule{
			{Source: "custom.model", Target: "model"},
		}},
		{ID: "on", Name: "启用的组", Enabled: true, Rules: []Rule{
			{Source: "gen_ai.request.model", Target: "model"},
			{Source: "", Target: "provider"}, // 草稿里的半行规则：直接跳过
		}},
	}
	got := Map(groups, map[string]any{"service.name": "checkout"})

	if len(got.Mapped) != 0 {
		t.Errorf("mapped = %v, want empty", got.Mapped)
	}
	if got.Hits == nil || len(got.Hits) != 0 {
		t.Errorf("hits = %+v, want empty non-nil slice", got.Hits)
	}

	// 停用的组即使能命中也不生效
	got = Map(groups, map[string]any{"custom.model": "gpt-4o"})
	if len(got.Mapped) != 0 {
		t.Errorf("disabled group produced mapped = %v", got.Mapped)
	}
}

func TestNormalizeAcceptsAndTrims(t *testing.T) {
	groups, err := Normalize([]Group{{ID: "", Name: "  团队 A  ", Enabled: true, Rules: []Rule{
		{Source: "  llm.model  ", Target: "  model ", Transform: " lower ", Fallback: "  gen_ai.request.model  "},
	}}})
	if err != nil {
		t.Fatalf("Normalize: %v", err)
	}
	if len(groups) != 1 {
		t.Fatalf("groups = %+v", groups)
	}
	if groups[0].ID == "" || !strings.HasPrefix(groups[0].ID, "g_") {
		t.Errorf("id = %q, want generated g_ prefixed id", groups[0].ID)
	}
	if groups[0].Name != "团队 A" {
		t.Errorf("name = %q, want trimmed", groups[0].Name)
	}
	want := Rule{Source: "llm.model", Target: "model", Transform: TransformLower, Fallback: "gen_ai.request.model"}
	if groups[0].Rules[0] != want {
		t.Errorf("rule = %+v, want %+v", groups[0].Rules[0], want)
	}
	if groups[0].Rules == nil {
		t.Error("rules must stay a non-nil slice for a JSON array")
	}
}

// 校验四类错误：target 越界、source 为空、超上限（组数 / 规则数）、同组重复 target。
// 错误信息是中文的，页面原样展示，所以断言的是"说清了哪一类问题"。
func TestNormalizeRejectsBadDocuments(t *testing.T) {
	tooManyGroups := make([]Group, 0, MaxGroups+1)
	for i := 0; i < MaxGroups+1; i++ {
		tooManyGroups = append(tooManyGroups, Group{Name: "g", Enabled: true, Rules: []Rule{{Source: "a", Target: "model"}}})
	}
	tooManyRules := make([]Rule, 0, MaxRulesPerGroup+1)
	for i := 0; i < MaxRulesPerGroup+1; i++ {
		tooManyRules = append(tooManyRules, Rule{Source: "x", Target: Targets[i%len(Targets)]})
	}

	cases := []struct {
		name string
		in   []Group
		want string
	}{
		{"组数超上限", tooManyGroups, "最多 8 个映射组"},
		{"规则数超上限", []Group{{Name: "大组", Enabled: true, Rules: tooManyRules}}, "最多 32 条规则"},
		{"target 不在白名单", []Group{{Name: "g", Enabled: true, Rules: []Rule{{Source: "llm.model", Target: "modle"}}}}, "不在白名单内"},
		{"source 为空", []Group{{Name: "g", Enabled: true, Rules: []Rule{{Source: "  ", Target: "model"}}}}, "缺少 source"},
		{"target 为空", []Group{{Name: "g", Enabled: true, Rules: []Rule{{Source: "llm.model"}}}}, "缺少 target"},
		{"同组重复 target", []Group{{Name: "g", Enabled: true, Rules: []Rule{
			{Source: "llm.model", Target: "model"},
			{Source: "gen_ai.request.model", Target: "model"},
		}}}, "重复"},
		{"transform 不支持", []Group{{Name: "g", Enabled: true, Rules: []Rule{
			{Source: "llm.model", Target: "model", Transform: "upper"},
		}}}, "不支持"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			if _, err := Normalize(c.in); err == nil {
				t.Fatalf("expected error containing %q, got nil", c.want)
			} else if !strings.Contains(err.Error(), c.want) {
				t.Fatalf("error = %q, want it to mention %q", err, c.want)
			}
		})
	}
}

// 控制面读写的往返：保存什么读回什么；没控制面 / 没保存过都是空配置而不是错误。
func TestStoreRoundTrip(t *testing.T) {
	ctx := context.Background()
	if doc := Load(ctx, nil); len(doc.Groups) != 0 || doc.Groups == nil {
		t.Fatalf("Load(nil) = %+v, want empty non-nil groups", doc)
	}

	ctl, err := control.Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatalf("control.Open: %v", err)
	}
	t.Cleanup(func() { _ = ctl.Close() })

	if doc := Load(ctx, ctl); len(doc.Groups) != 0 {
		t.Fatalf("fresh control plane = %+v, want empty config", doc)
	}

	groups, err := Normalize([]Group{{Name: "团队 A", Enabled: true, Rules: []Rule{
		{Source: "llm.model", Target: "model", Transform: TransformLower},
	}}})
	if err != nil {
		t.Fatalf("Normalize: %v", err)
	}
	if err := Save(ctx, ctl, groups); err != nil {
		t.Fatalf("Save: %v", err)
	}
	if doc := Load(ctx, ctl); !reflect.DeepEqual(doc.Groups, groups) {
		t.Fatalf("Load after Save = %+v, want %+v", doc.Groups, groups)
	}

	if err := Save(ctx, nil, groups); err != ErrNoControl {
		t.Fatalf("Save(nil) = %v, want ErrNoControl", err)
	}
}

// 页面新建但还没保存的组用 local-* 临时 id；落盘时必须换成稳定 id，
// 否则两个浏览器各自新建的组会撞 id（后续重命名/排序会改错组）。
func TestNormalizeReplacesLocalID(t *testing.T) {
	got, err := Normalize([]Group{{ID: "local-group-1", Name: "团队 A", Enabled: true, Rules: []Rule{{Source: "llm.model", Target: "model"}}}})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if strings.HasPrefix(got[0].ID, "local-") || got[0].ID == "" {
		t.Fatalf("local id 没有被替换：%q", got[0].ID)
	}
	// 已有的稳定 id 必须保持原样（前端靠它定位选中组）
	keep, _ := Normalize([]Group{{ID: "ga", Name: "x", Enabled: true, Rules: []Rule{{Source: "a", Target: "model"}}}})
	if keep[0].ID != "ga" {
		t.Fatalf("稳定 id 被改写：%q", keep[0].ID)
	}
}
