package scorecfg

import (
	"context"
	"errors"
	"fmt"
	"path/filepath"
	"reflect"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/control"
)

// 数值维度的范围必须 min < max：反了就是「每次打分都落在区间外」，
// 保存时拦下来，而不是等评估器跑出越界分才发现。错误信息要给页面直接展示。
func TestNormalizeRejectsReversedNumericRange(t *testing.T) {
	_, err := Normalize([]Config{{Name: "准确性", Kind: KindNumeric, Min: 5, Max: 1}})
	if err == nil {
		t.Fatal("reversed range must be rejected")
	}
	if !strings.Contains(err.Error(), "min 必须小于 max") {
		t.Fatalf("error = %q, want it to explain min < max", err.Error())
	}
}

// 分类维度只有一个选项等于布尔：评估器永远打同一个标签，统计上什么都没测到。
func TestNormalizeRejectsSingleCategoryOption(t *testing.T) {
	_, err := Normalize([]Config{{Name: "语气", Kind: KindCategorical, Categories: []string{"友好", "  "}}})
	if err == nil {
		t.Fatal("single option must be rejected")
	}
	if !strings.Contains(err.Error(), "至少需要 2 个选项") {
		t.Fatalf("error = %q, want it to mention the two-option minimum", err.Error())
	}
}

// 维度名全局唯一：同名两条会让评分落在哪一条上取决于遍历顺序。
func TestNormalizeRejectsDuplicateName(t *testing.T) {
	_, err := Normalize([]Config{
		{Name: "准确性", Kind: KindBoolean},
		{Name: " 准确性 ", Kind: KindNumeric, Min: 0, Max: 10},
	})
	if err == nil {
		t.Fatal("duplicate name must be rejected")
	}
	if want := "评分维度「准确性」已存在"; err.Error() != want {
		t.Fatalf("error = %q, want %q", err.Error(), want)
	}
}

func TestNormalizeRejectsUnknownKind(t *testing.T) {
	_, err := Normalize([]Config{{Name: "相关性", Kind: "text"}})
	if err == nil {
		t.Fatal("unknown kind must be rejected")
	}
	if !strings.Contains(err.Error(), "不支持") || !strings.Contains(err.Error(), "categorical") {
		t.Fatalf("error = %q, want it to list the supported kinds", err.Error())
	}

	// 类型留空是另一个说法（页面还没选类型），不能提示成一个空字符串的类型
	_, err = Normalize([]Config{{Name: "相关性"}})
	if err == nil || !strings.Contains(err.Error(), "缺少类型") {
		t.Fatalf("empty kind error = %v, want 缺少类型", err)
	}
}

// 正常保存：顺序原样保持（页面按这份顺序展示），数值维度不给范围时默认 0~1。
func TestNormalizeKeepsOrderAndNumericDefaults(t *testing.T) {
	got, err := Normalize([]Config{
		{Name: " 有益性 ", Kind: KindNumeric, Description: " 回答是否有用 "},
		{Name: "语气", Kind: KindCategorical, Categories: []string{" 友好 ", "中性", ""}},
		{Name: "合规", Kind: KindBoolean, Min: 3, Max: 9, Categories: []string{"是", "否"}},
	})
	if err != nil {
		t.Fatalf("Normalize: %v", err)
	}
	if names := []string{got[0].Name, got[1].Name, got[2].Name}; !reflect.DeepEqual(names, []string{"有益性", "语气", "合规"}) {
		t.Fatalf("names = %v, want submission order", names)
	}
	if got[0].Min != 0 || got[0].Max != 1 {
		t.Errorf("numeric defaults = %g ~ %g, want 0 ~ 1", got[0].Min, got[0].Max)
	}
	if got[0].Description != "回答是否有用" {
		t.Errorf("description = %q, want it trimmed", got[0].Description)
	}
	if !reflect.DeepEqual(got[1].Categories, []string{"友好", "中性"}) {
		t.Errorf("categories = %v, want trimmed options without blanks", got[1].Categories)
	}
	// 布尔维度不接受范围与选项：留着它们只会让人以为「布尔还有 min/max」
	if b := got[2]; b.Min != 0 || b.Max != 0 || len(b.Categories) != 0 {
		t.Errorf("boolean = %+v, want min/max/categories dropped", b)
	}
}

func TestNormalizeRejectsDuplicateCategoryOption(t *testing.T) {
	_, err := Normalize([]Config{{Name: "语气", Kind: KindCategorical, Categories: []string{"友好", "中性", "友好"}}})
	if err == nil || !strings.Contains(err.Error(), "重复") {
		t.Fatalf("error = %v, want duplicate option rejected", err)
	}
}

// 上限与名称长度：页面上的输入框不做硬限制，落盘前必须挡住。
func TestNormalizeEnforcesLimits(t *testing.T) {
	tooMany := make([]Config, MaxConfigs+1)
	for i := range tooMany {
		tooMany[i] = Config{Name: fmt.Sprintf("维度%d", i), Kind: KindBoolean}
	}
	if _, err := Normalize(tooMany); err == nil || !strings.Contains(err.Error(), "最多") {
		t.Fatalf("error = %v, want the %d-dimension limit", err, MaxConfigs)
	}
	long := Config{Name: strings.Repeat("长", MaxNameChars+1), Kind: KindBoolean}
	if _, err := Normalize([]Config{long}); err == nil || !strings.Contains(err.Error(), "超过") {
		t.Fatalf("error = %v, want the %d-character limit", err, MaxNameChars)
	}
}

func testControl(t *testing.T) *control.Store {
	t.Helper()
	ctl, err := control.Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatalf("control.Open: %v", err)
	}
	t.Cleanup(func() { _ = ctl.Close() })
	return ctl
}

// 没配过时是空数组（不是 nil、不是错误）：页面据此渲染空列表。
func TestLoadEmptyDocument(t *testing.T) {
	ctl := testControl(t)
	got, err := Load(context.Background(), ctl)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if got == nil || len(got) != 0 {
		t.Fatalf("configs = %v, want an empty non-nil slice", got)
	}
	// 控制面缺失时读也要能返回空列表（只读页面不至于 503）
	if got, err := Load(context.Background(), nil); err != nil || got == nil {
		t.Fatalf("Load(nil ctl) = %v, %v; want empty slice", got, err)
	}
}

// 保存 → 读回：整份替换、顺序保持；落盘的字段与页面提交的一致。
func TestSaveLoadRoundTrip(t *testing.T) {
	ctl := testControl(t)
	ctx := context.Background()
	saved, err := Normalize([]Config{
		{Name: "准确性", Kind: KindNumeric, Min: 0, Max: 10, Description: "答案是否正确"},
		{Name: "语气", Kind: KindCategorical, Categories: []string{"友好", "中性", "生硬"}},
		{Name: "合规", Kind: KindBoolean, Archived: true, CreatedMs: 1700000000000},
	})
	if err != nil {
		t.Fatalf("Normalize: %v", err)
	}
	if err := Save(ctx, ctl, saved); err != nil {
		t.Fatalf("Save: %v", err)
	}
	got, err := Load(ctx, ctl)
	if err != nil {
		t.Fatalf("Load: %v", err)
	}
	if !reflect.DeepEqual(got, saved) {
		t.Fatalf("reloaded = %+v, want %+v", got, saved)
	}

	// 全量替换：删掉一行再存，读回来就只剩这一行
	if err := Save(ctx, ctl, []Config{{Name: "合规", Kind: KindBoolean}}); err != nil {
		t.Fatalf("Save replacement: %v", err)
	}
	got, err = Load(ctx, ctl)
	if err != nil {
		t.Fatalf("Load after replacement: %v", err)
	}
	if len(got) != 1 || got[0].Name != "合规" {
		t.Fatalf("configs = %+v, want the replaced single config", got)
	}
}

// 控制面不可用时保存必须报错（ErrNoControl → API 503），不能假装成功。
func TestSaveRequiresControlPlane(t *testing.T) {
	err := Save(context.Background(), nil, []Config{{Name: "准确性", Kind: KindBoolean}})
	if err == nil || !errors.Is(err, ErrNoControl) {
		t.Fatalf("err = %v, want ErrNoControl", err)
	}
}
