package cost

import (
	"bytes"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// UnitPer1MTokens 是成本引擎唯一认识的计价单位：美元 / 百万 token。
// 定义里带着它是为了让从 Langfuse 抄来的定义（TOKENS / CHARACTERS / ...）
// 在保存时就报错，而不是被当成"每百万 token"静默算错钱。
const UnitPer1MTokens = "per_1m_tokens"

// Tier 是按 token 量分档的一档价格。TotalTokens <= UpToTokens 时命中；
// UpToTokens 为 nil 表示尾部档（不设上限，永远命中）。
type Tier struct {
	UpToTokens *int64  `json:"up_to_tokens"`
	Input      float64 `json:"input"`
	Output     float64 `json:"output"`
}

// Model 是价目表里的一条模型定义。它同时承担两种入参形态：
//   - 旧：`[2.5, 10]`（每百万 token 的输入 / 输出价，见 UnmarshalJSON）
//   - 新：`{"input":2.5,"output":10,"cache_read":1.25,"unit":"per_1m_tokens","tiers":[...]}`
//
// Input / Output 是"不设分档"时的单价；有 tiers 时它们是展示用的基础价
// （Normalize 在两者都为 0 时用第一档填充，避免 UI 出现一条全 0 的定义）。
type Model struct {
	Input     float64 `json:"input"`
	Output    float64 `json:"output"`
	CacheRead float64 `json:"cache_read,omitempty"`
	Unit      string  `json:"unit,omitempty"`
	Tiers     []Tier  `json:"tiers,omitempty"`
}

// modelFields 是 Model 去掉方法后的影子类型，供 UnmarshalJSON 复用字段解析
// 而不递归调用自己。
type modelFields Model

// UnmarshalJSON 让同一份 prices 文档既能读旧数组形态也能读新对象形态，
// 所以老配置（YAML 默认表、控制面里已存的 JSON）不需要迁移即可继续工作。
func (m *Model) UnmarshalJSON(b []byte) error {
	b = bytes.TrimSpace(b)
	if len(b) > 0 && b[0] == '[' {
		var pair []float64
		if err := json.Unmarshal(b, &pair); err != nil {
			return fmt.Errorf("价格须为 [输入, 输出] 或对象形态: %w", err)
		}
		if len(pair) != 2 {
			return fmt.Errorf("价格须为 [输入, 输出] 两个数，实际 %d 个", len(pair))
		}
		*m = Model{Input: pair[0], Output: pair[1]}
		return nil
	}
	var obj modelFields
	if err := json.Unmarshal(b, &obj); err != nil {
		return fmt.Errorf("价格须为 [输入, 输出] 或对象形态: %w", err)
	}
	*m = Model(obj)
	return nil
}

// Normalize 把定义补成引擎可以直接用的大小写/顺序：单位缺省为 per_1m_tokens，
// 档按 UpToTokens 升序（尾部档排最后），基础价缺省取第一档。
func (m *Model) Normalize() {
	if m.Unit == "" {
		m.Unit = UnitPer1MTokens
	}
	if len(m.Tiers) > 0 {
		sort.SliceStable(m.Tiers, func(i, j int) bool {
			a, b := m.Tiers[i].UpToTokens, m.Tiers[j].UpToTokens
			if a == nil {
				return false
			}
			if b == nil {
				return true
			}
			return *a < *b
		})
		if m.Input == 0 && m.Output == 0 {
			m.Input, m.Output = m.Tiers[0].Input, m.Tiers[0].Output
		}
	}
}

// Validate 拒绝引擎算不了的（或会被静默算错钱的）定义，让错误在保存时变成 400。
func (m Model) Validate() error {
	if m.Input < 0 || m.Output < 0 {
		return fmt.Errorf("价格不能为负")
	}
	if m.CacheRead < 0 {
		return fmt.Errorf("cache_read 价格不能为负")
	}
	if m.Unit != "" && m.Unit != UnitPer1MTokens {
		return fmt.Errorf("不支持的计价单位 %q（只支持 %s）", m.Unit, UnitPer1MTokens)
	}
	var prev *int64
	for i, t := range m.Tiers {
		if t.Input < 0 || t.Output < 0 {
			return fmt.Errorf("第 %d 档价格不能为负", i+1)
		}
		if t.UpToTokens == nil {
			continue
		}
		if *t.UpToTokens <= 0 {
			return fmt.Errorf("第 %d 档 up_to_tokens 必须大于 0", i+1)
		}
		if prev != nil && *t.UpToTokens <= *prev {
			return fmt.Errorf("第 %d 档 up_to_tokens 必须递增", i+1)
		}
		prev = t.UpToTokens
	}
	// 尾部档缺失时，超过最大档的调用没有价格可用；宁可保存失败也不静默算 0。
	if len(m.Tiers) > 0 && m.Tiers[len(m.Tiers)-1].UpToTokens != nil {
		return fmt.Errorf("最后一档必须不设上限（up_to_tokens=null）")
	}
	return nil
}

// priceFor 按"第一个 up_to_tokens >= totalTokens 的档"选价（nil 为尾部档）。
// 分档按总 token（输入 + 输出）选，与 Langfuse 的 pricingTier 按 usageDetails
// 累计取档一致；没有分档时直接用基础价。
func (m Model) priceFor(totalTokens int64) (float64, float64) {
	for i := range m.Tiers {
		t := &m.Tiers[i]
		if t.UpToTokens == nil || totalTokens <= *t.UpToTokens {
			return t.Input, t.Output
		}
	}
	return m.Input, m.Output
}

// normalizeKey 统一 model / matchPattern 的键形态（大小写、空白）。
func normalizeKey(k string) string {
	return strings.ToLower(strings.TrimSpace(k))
}
