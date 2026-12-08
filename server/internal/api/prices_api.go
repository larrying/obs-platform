package api

import (
	"fmt"
	"net/http"
	"sort"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/cost"
)

// 价格表：GET 返回当前生效的表，POST 整体替换并立即生效。
// 它同时决定入库时的成本计算与 /platform/cost 的口径，所以必须落控制面：
// 否则重启后页面里的调价会被 YAML 默认值悄悄覆盖。
//
// 文档形态对齐 Langfuse 的模型定义（unit / cache_read / pricingTiers），同时
// 继续接受旧的 `{"gpt-4o":[2.5,10]}` 元组，老配置和老调用方都不用改。

func (s *Server) handlePrices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		out := pricesDocument(s.costs)
		// ?match=<model>：用后端自己的匹配规则回答"这个名字命中哪条定义"，
		// 免得前端重写一套最长前缀匹配、两边慢慢跑偏。
		if name := strings.TrimSpace(r.URL.Query().Get("match")); name != "" {
			out["match"] = s.costs.Match(name)
		}
		writeJSON(w, 200, out)
		return
	}
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	var body struct {
		Prices map[string]cost.Model `json:"prices"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "invalid body: "+err.Error())
		return
	}
	if err := normalizePrices(body.Prices); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.ctl.SetJSONSetting(r.Context(), control.SettingPrices, body.Prices); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	s.costs.SetModels(body.Prices)
	writeJSON(w, 200, pricesDocument(s.costs))
}

// pricesDocument 同时给出两种视图：models 是完整定义（模型定义页编辑的对象），
// prices 是每百万 token 的 [输入, 输出] 元组（成本页、/meta、老调用方仍在用）。
func pricesDocument(t *cost.Table) map[string]any {
	return map[string]any{
		"prices": t.Snapshot(),
		"models": t.Definitions(),
	}
}

// normalizePrices rejects entries the engine cannot use, so a typo shows up as a
// 400 on save instead of a model silently costing 0. It normalizes in place
// (unit default, tier order), which is why the map is passed by reference.
func normalizePrices(prices map[string]cost.Model) error {
	if len(prices) == 0 {
		return fmt.Errorf("prices 不能为空")
	}
	// 按名字排序遍历：多个坏条目时，先报哪个由文档顺序决定，不随 map 随机。
	names := make([]string, 0, len(prices))
	for model := range prices {
		names = append(names, model)
	}
	sort.Strings(names)
	for _, model := range names {
		if strings.TrimSpace(model) == "" {
			return fmt.Errorf("model 名不能为空")
		}
		def := prices[model]
		def.Normalize()
		if err := def.Validate(); err != nil {
			return fmt.Errorf("%s: %w", model, err)
		}
		prices[model] = def
	}
	return nil
}
