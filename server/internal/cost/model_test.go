package cost

import (
	"encoding/json"
	"testing"
)

// decode models the wire/control-plane path: the prices document is a JSON
// object whose values are either legacy tuples or model definitions.
func decode(t *testing.T, doc string) map[string]Model {
	t.Helper()
	var prices map[string]Model
	if err := json.Unmarshal([]byte(doc), &prices); err != nil {
		t.Fatalf("decode %s: %v", doc, err)
	}
	return prices
}

func prepare(t *testing.T, prices map[string]Model) *Table {
	t.Helper()
	for name, def := range prices {
		def.Normalize()
		if err := def.Validate(); err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		prices[name] = def
	}
	tbl := New(nil)
	tbl.SetModels(prices)
	return tbl
}

// 旧形态（[输入, 输出] 元组）必须继续可用：现有 YAML 默认表、控制面里的老
// JSON 文档、POST /prices 的老调用方都不迁移。
func TestLegacyTupleShape(t *testing.T) {
	tbl := prepare(t, decode(t, `{"gpt-4o":[2.5,10],"gpt-4o-mini":[0.15,0.6],"default":[0.5,1.5]}`))

	if pi, po := tbl.Price("gpt-4o"); pi != 2.5 || po != 10 {
		t.Fatalf("Price(gpt-4o) = %v/%v, want 2.5/10", pi, po)
	}
	// 最长前缀匹配不变：带日期的型号落到 gpt-4o-mini 而不是 gpt-4o。
	if pi, po := tbl.Price("gpt-4o-mini-2024-07-18"); pi != 0.15 || po != 0.6 {
		t.Fatalf("Price(gpt-4o-mini-2024-07-18) = %v/%v, want 0.15/0.6", pi, po)
	}
	// 没有分档时 PriceFor 与 Price 完全一致。
	if pi, po := tbl.PriceFor("gpt-4o", 1234, 567); pi != 2.5 || po != 10 {
		t.Fatalf("PriceFor(gpt-4o) = %v/%v, want 2.5/10", pi, po)
	}
	// 成本口径 = 旧行为：(1000*2.5 + 500*10)/1e6
	if got := tbl.Compute("gpt-4o", 1000, 500); got != 0.0075 {
		t.Fatalf("Compute(gpt-4o, 1000, 500) = %v, want 0.0075", got)
	}
	// 未定义型号仍然落 default。
	if got := tbl.Compute("unknown-model", 1000, 1000); got != 0.002 {
		t.Fatalf("Compute(unknown-model) = %v, want 0.002", got)
	}
}

// 新形态：对象定义（unit / cache_read / tiers）。
func TestObjectShape(t *testing.T) {
	tbl := prepare(t, decode(t, `{"gpt-4o":{"input":2.5,"output":10,"cache_read":1.25,"unit":"per_1m_tokens",
		"tiers":[{"up_to_tokens":128000,"input":2.5,"output":10},{"up_to_tokens":null,"input":5,"output":20}]}}`))

	defs := tbl.Definitions()
	def, ok := defs["gpt-4o"]
	if !ok {
		t.Fatalf("definitions missing gpt-4o: %+v", defs)
	}
	if def.Unit != UnitPer1MTokens || def.CacheRead != 1.25 || len(def.Tiers) != 2 {
		t.Fatalf("definition = %+v", def)
	}
	if def.Tiers[1].UpToTokens != nil {
		t.Fatalf("tail tier must have nil up_to_tokens, got %v", *def.Tiers[1].UpToTokens)
	}
	// 模型名来自 map 的 key，最长前缀匹配照旧。
	if pi, po := tbl.Price("gpt-4o-2024-08-06"); pi != 2.5 || po != 10 {
		t.Fatalf("Price(gpt-4o-2024-08-06) = %v/%v, want first band 2.5/10", pi, po)
	}
}

// 分档命中：第一个 up_to_tokens >= 总 token 的档。
func TestTierSelection(t *testing.T) {
	tbl := prepare(t, decode(t, `{"gpt-4o":{"input":2.5,"output":10,
		"tiers":[{"up_to_tokens":128000,"input":2.5,"output":10},{"up_to_tokens":null,"input":5,"output":20}]}}`))
	cases := []struct {
		name    string
		in, out int
		pi, po  float64
	}{
		{"小调用落第一档", 1000, 100, 2.5, 10},
		{"恰好等于档位上限仍算第一档", 128000, 0, 2.5, 10},
		{"超过上限落第二档（按输入+输出总 token 选档）", 150000, 50000, 5, 20},
		{"只有输出也计入总量", 0, 200000, 5, 20},
		{"尾部档接住超大调用", 4000000, 4000000, 5, 20},
	}
	for _, c := range cases {
		pi, po := tbl.PriceFor("gpt-4o", c.in, c.out)
		if pi != c.pi || po != c.po {
			t.Errorf("%s: PriceFor(%d,%d) = %v/%v, want %v/%v", c.name, c.in, c.out, pi, po, c.pi, c.po)
		}
	}

	// 手算：20 万 token（15 万输入 + 5 万输出）命中第二档 5/20 →
	// 150000*5/1e6 + 50000*20/1e6 = 0.75 + 1.0 = 1.75 USD
	if got := tbl.Compute("gpt-4o", 150000, 50000); got != 1.75 {
		t.Fatalf("Compute(gpt-4o, 150k, 50k) = %v, want 1.75", got)
	}
	// 旧口径对照：同样 token 若走基础价会是 1.375 USD，说明分档真的生效了。
	if got := tbl.Compute("gpt-4o", 128000, 0); got != 0.32 {
		t.Fatalf("Compute(gpt-4o, 128k, 0) = %v, want 0.32", got)
	}
}

// cache_read 缺失不是错误（旧文档、只关心 input/output 的模型都没有它）。
func TestCacheReadMissing(t *testing.T) {
	tbl := prepare(t, decode(t, `{"claude-3-5-sonnet":{"input":3,"output":15}}`))
	def := tbl.Definitions()["claude-3-5-sonnet"]
	if def.CacheRead != 0 {
		t.Fatalf("cache_read = %v, want 0", def.CacheRead)
	}
	if def.Unit != UnitPer1MTokens {
		t.Fatalf("unit = %q, want %q", def.Unit, UnitPer1MTokens)
	}
	if got := tbl.Compute("claude-3-5-sonnet", 1000, 1000); got != 0.018 {
		t.Fatalf("Compute = %v, want 0.018", got)
	}
}

// 非法 JSON：保存时就得 400，而不是把某些模型静默算成 0。
func TestInvalidShape(t *testing.T) {
	bad := []string{
		`{"gpt-4o":"oops"}`,
		`{"gpt-4o":[2.5]}`,
		`{"gpt-4o":{"input":"2.5"}}`,
		`{"gpt-4o":{"tiers":"flat"}}`,
		`{"gpt-4o":{"tiers":[{"up_to_tokens":"128k"}]}}`,
	}
	for _, doc := range bad {
		var prices map[string]Model
		if err := json.Unmarshal([]byte(doc), &prices); err == nil {
			t.Errorf("expected decode error for %s, got %+v", doc, prices)
		}
	}
}

// 解析过关但引擎用不了的定义（缺尾部档、单位不认识、负价）也要被 Validate 拦住。
func TestValidateRejectsUnusableDefinitions(t *testing.T) {
	bad := []string{
		`{"input":2.5,"output":10,"tiers":[{"up_to_tokens":128000,"input":2.5,"output":10}]}`,
		`{"input":2.5,"output":10,"unit":"per_token"}`,
		`{"input":-1,"output":10}`,
		`{"input":2.5,"output":10,"cache_read":-0.5}`,
		`{"input":1,"output":2,"tiers":[{"up_to_tokens":1000,"input":1,"output":2},{"up_to_tokens":1000,"input":1,"output":2},{"up_to_tokens":null,"input":3,"output":4}]}`,
	}
	for _, doc := range bad {
		var def Model
		if err := json.Unmarshal([]byte(doc), &def); err != nil {
			t.Fatalf("decode %s: %v", doc, err)
		}
		def.Normalize()
		if err := def.Validate(); err == nil {
			t.Errorf("expected validation error for %s", doc)
		}
	}
}

// 分档顺序不信任入参：Normalize 按 up_to_tokens 升序、尾部档排最后。
func TestNormalizeSortsTiers(t *testing.T) {
	var def Model
	if err := json.Unmarshal([]byte(`{"input":0,"output":0,"tiers":[
		{"up_to_tokens":null,"input":5,"output":20},
		{"up_to_tokens":128000,"input":2.5,"output":10}]}`), &def); err != nil {
		t.Fatal(err)
	}
	def.Normalize()
	if err := def.Validate(); err != nil {
		t.Fatalf("normalize+validate: %v", err)
	}
	if def.Tiers[0].UpToTokens == nil || *def.Tiers[0].UpToTokens != 128000 {
		t.Fatalf("tiers[0] = %+v, want up_to_tokens 128000", def.Tiers[0])
	}
	// 基础价缺省取第一档，UI 上不会出现一条 0 价定义。
	if def.Input != 2.5 || def.Output != 10 {
		t.Fatalf("base price = %v/%v, want 2.5/10", def.Input, def.Output)
	}
}

// Match 是模型定义页"按名称测试匹配"的数据来源，规则必须与 Price 一致。
func TestMatchReportsHowNameResolved(t *testing.T) {
	tbl := prepare(t, decode(t, `{"gpt-4o":[2.5,10],"gpt-4o-mini":[0.15,0.6],"default":[0.5,1.5]}`))
	cases := []struct{ name, resolved, kind string }{
		{"gpt-4o", "gpt-4o", MatchExact},
		{"GPT-4o-2024-08-06", "gpt-4o", MatchPrefix},
		{"qwen-max", "default", MatchTail},
		// 空名字与旧实现一致：什么都不命中时落到 default。
		{"", "default", MatchTail},
	}
	for _, c := range cases {
		got := tbl.Match(c.name)
		if got.Resolved != c.resolved || got.Kind != c.kind {
			t.Errorf("Match(%q) = %s/%s, want %s/%s", c.name, got.Resolved, got.Kind, c.resolved, c.kind)
		}
	}
	if m := tbl.Match("gpt-4o-2024-08-06"); m.Definition == nil || m.Definition.Input != 2.5 {
		t.Errorf("Match(gpt-4o-2024-08-06) definition = %+v", m.Definition)
	}
}

// 不带 default 的价目表：什么都不命中时分为 none，价格 0（与旧实现一致）。
func TestNoMatchWithoutDefault(t *testing.T) {
	tbl := prepare(t, decode(t, `{"gpt-4o":[2.5,10]}`))
	if got := tbl.Match("qwen-max"); got.Kind != MatchNone || got.Definition != nil {
		t.Fatalf("Match(qwen-max) = %+v, want none", got)
	}
	if pi, po := tbl.PriceFor("qwen-max", 1000, 1000); pi != 0 || po != 0 {
		t.Fatalf("PriceFor(qwen-max) = %v/%v, want 0/0", pi, po)
	}
	if got := tbl.Compute("qwen-max", 1000, 1000); got != 0 {
		t.Fatalf("Compute(qwen-max) = %v, want 0", got)
	}
}
