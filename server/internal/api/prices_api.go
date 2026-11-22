package api

import (
	"fmt"
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
)

// 价格表：GET 返回当前生效的表，POST 整体替换并立即生效。
// 它同时决定入库时的成本计算与 /platform/cost 的口径，所以必须落控制面：
// 否则重启后页面里的调价会被 YAML 默认值悄悄覆盖。

func (s *Server) handlePrices(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 200, map[string]any{"prices": s.costs.Snapshot()})
		return
	}
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	var body struct {
		Prices map[string][2]float64 `json:"prices"`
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
	s.costs.SetAll(body.Prices)
	writeJSON(w, 200, map[string]any{"prices": s.costs.Snapshot()})
}

// normalizePrices rejects entries the engine cannot use, so a typo shows up as a
// 400 on save instead of a model silently costing 0.
func normalizePrices(prices map[string][2]float64) error {
	if len(prices) == 0 {
		return fmt.Errorf("prices 不能为空")
	}
	for model, p := range prices {
		if strings.TrimSpace(model) == "" {
			return fmt.Errorf("model 名不能为空")
		}
		if p[0] < 0 || p[1] < 0 {
			return fmt.Errorf("价格不能为负: %s", model)
		}
	}
	return nil
}
