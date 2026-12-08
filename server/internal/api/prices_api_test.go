package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/cost"
)

// POST /api/v1/prices 的 body 必须同时吃两种形态：成本页发的是旧元组，
// 模型定义页发的是对象。这里直接测解码 + normalizePrices 这一段。
func TestNormalizePricesAcceptsBothShapes(t *testing.T) {
	var body struct {
		Prices map[string]cost.Model `json:"prices"`
	}
	doc := `{"prices":{
		"gpt-4o":[2.5,10],
		"gpt-4o-mini":{"input":0.15,"output":0.6,"cache_read":0.075,"unit":"per_1m_tokens",
			"tiers":[{"up_to_tokens":128000,"input":0.15,"output":0.6},{"up_to_tokens":null,"input":0.3,"output":1.2}]},
		"default":{"input":0.5,"output":1.5}
	}}`
	if err := json.Unmarshal([]byte(doc), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if err := normalizePrices(body.Prices); err != nil {
		t.Fatalf("normalize: %v", err)
	}
	if p := body.Prices["gpt-4o"]; p.Input != 2.5 || p.Output != 10 || len(p.Tiers) != 0 {
		t.Fatalf("legacy entry = %+v", p)
	}
	if p := body.Prices["gpt-4o-mini"]; len(p.Tiers) != 2 || p.CacheRead != 0.075 || p.Unit != cost.UnitPer1MTokens {
		t.Fatalf("object entry = %+v", p)
	}
	// 缺 unit 的对象形态：normalizePrices 补成 per_1m_tokens。
	if p := body.Prices["default"]; p.Unit != cost.UnitPer1MTokens {
		t.Fatalf("default entry unit = %q", p.Unit)
	}
}

func TestNormalizePricesRejectsBadDocuments(t *testing.T) {
	if err := normalizePrices(nil); err == nil {
		t.Error("empty document must be rejected")
	}
	cases := map[string]cost.Model{
		" ":                   {Input: 1},
		"gpt-4o":              {Input: -1, Output: 10},
		"claude-3-5-sonnet":   {Input: 3, Output: 15, Unit: "per_token"},
		"gpt-4o-without-tail": {Input: 1, Output: 2, Tiers: []cost.Tier{{UpToTokens: ptrInt64(1000)}}},
	}
	for name, def := range cases {
		if err := normalizePrices(map[string]cost.Model{name: def}); err == nil {
			t.Errorf("%s: expected error for %+v", name, def)
		}
	}
}

func ptrInt64(v int64) *int64 { return &v }

// GET /api/v1/prices 同时给两种视图：成本页读 prices 元组，模型定义页读 models。
func TestPricesDocumentExposesBothViews(t *testing.T) {
	tbl := cost.New(map[string][2]float64{"gpt-4o": {2.5, 10}})
	tbl.SetModels(map[string]cost.Model{
		"gpt-4o": {
			Input: 2.5, Output: 10, CacheRead: 1.25, Unit: cost.UnitPer1MTokens,
			Tiers: []cost.Tier{{UpToTokens: ptrInt64(128000), Input: 2.5, Output: 10}, {Input: 5, Output: 20}},
		},
	})
	doc := pricesDocument(tbl)
	prices, ok := doc["prices"].(map[string][2]float64)
	if !ok || prices["gpt-4o"] != [2]float64{2.5, 10} {
		t.Fatalf("prices view = %#v", doc["prices"])
	}
	models, ok := doc["models"].(map[string]cost.Model)
	if !ok {
		t.Fatalf("models view = %#v", doc["models"])
	}
	if def := models["gpt-4o"]; len(def.Tiers) != 2 || def.CacheRead != 1.25 {
		t.Fatalf("models[gpt-4o] = %+v", def)
	}
}

// GET /api/v1/prices?match=… 是模型定义页"按名称测试匹配"的数据来源：
// 它必须用后端同一套规则回答问题，前端不再复制一份最长前缀匹配。
func TestHandlePricesGetWithMatch(t *testing.T) {
	tbl := cost.New(map[string][2]float64{"gpt-4o": {2.5, 10}, "default": {0.5, 1.5}})
	s := &Server{costs: tbl}
	rec := httptest.NewRecorder()
	s.handlePrices(rec, httptest.NewRequest(http.MethodGet, "/api/v1/prices?match=gpt-4o-2024-08-06", nil))
	if rec.Code != 200 {
		t.Fatalf("GET /prices = %d: %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Prices map[string][2]float64 `json:"prices"`
		Models map[string]cost.Model `json:"models"`
		Match  *cost.Match           `json:"match"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if _, ok := body.Models["gpt-4o"]; !ok {
		t.Fatalf("models view missing gpt-4o: %+v", body.Models)
	}
	if body.Prices["gpt-4o"] != [2]float64{2.5, 10} {
		t.Fatalf("prices view = %+v", body.Prices)
	}
	if body.Match == nil || body.Match.Resolved != "gpt-4o" || body.Match.Kind != cost.MatchPrefix {
		t.Fatalf("match = %+v", body.Match)
	}
}

// 没有控制面时 POST 仍然明确 503：价格必须落盘，不能只改内存。
func TestHandlePricesPostRequiresControlPlane(t *testing.T) {
	s := &Server{costs: cost.New(nil)}
	rec := httptest.NewRecorder()
	body := `{"prices":{"gpt-4o":{"input":2.5,"output":10}}}`
	s.handlePrices(rec, httptest.NewRequest(http.MethodPost, "/api/v1/prices", strings.NewReader(body)))
	if rec.Code != 503 {
		t.Fatalf("POST /prices = %d: %s", rec.Code, rec.Body.String())
	}
}
