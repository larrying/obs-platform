package api

import (
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

// ---------------------------------------------------------------------------
// D1：实验绑定 Prompt 版本
// ---------------------------------------------------------------------------

// 带 prompt_name + prompt_version 创建的实验，列表与详情都要回显；没绑定的实验
// 两个字段必须是 null（不是空字符串）：页面靠 null 说「未绑定」。
func TestExperimentPromptBindingEchoed(t *testing.T) {
	s, d := newDatasetServer(t)

	body := fmt.Sprintf(`{"name":"回归 · 绑定版","dataset_id":%q,"prompt_name":"support-billing","prompt_version":"v2"}`, d.ID)
	rec := controlRequest(t, s.handleExperiments, http.MethodPost, "/api/v1/experiments", body, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Experiment struct {
			ID string `json:"id"`
		} `json:"experiment"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode create: %v", err)
	}
	boundID := created.Experiment.ID

	// 第二个实验不绑定：同一份断言里对照，避免「都回显成 v2」这种假通过。
	rec = controlRequest(t, s.handleExperiments, http.MethodPost, "/api/v1/experiments",
		fmt.Sprintf(`{"name":"回归 · 未绑定","dataset_id":%q}`, d.ID), nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("create unbound status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var created2 struct {
		Experiment struct {
			ID string `json:"id"`
		} `json:"experiment"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created2); err != nil {
		t.Fatalf("decode create unbound: %v", err)
	}
	unboundID := created2.Experiment.ID

	// 列表：两条各自回显自己绑定的版本
	rec = controlRequest(t, s.handleExperiments, http.MethodGet, "/api/v1/experiments", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var list struct {
		Experiments []map[string]any `json:"experiments"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	byID := map[string]map[string]any{}
	for _, e := range list.Experiments {
		byID[fmt.Sprint(e["id"])] = e
	}
	assertPromptFields(t, "list/绑定", byID[boundID], "support-billing", "v2")
	assertPromptFields(t, "list/未绑定", byID[unboundID], "", "")

	// 详情：单条也一样
	for name, tc := range map[string]struct {
		id     string
		prompt string
		ver    string
	}{
		"detail/绑定":  {boundID, "support-billing", "v2"},
		"detail/未绑定": {unboundID, "", ""},
	} {
		rec = controlRequest(t, s.handleExperimentByID, http.MethodGet, "/api/v1/experiments/"+tc.id, "",
			map[string]string{"id": tc.id})
		if rec.Code != http.StatusOK {
			t.Fatalf("%s status = %d, body = %s", name, rec.Code, rec.Body.String())
		}
		var one struct {
			Experiment map[string]any `json:"experiment"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &one); err != nil {
			t.Fatalf("%s decode: %v", name, err)
		}
		assertPromptFields(t, name, one.Experiment, tc.prompt, tc.ver)
	}
}

// assertPromptFields 断言回显的绑定信息：空期望值必须是 JSON null，而不是 ""。
func assertPromptFields(t *testing.T, label string, e map[string]any, wantName, wantVer string) {
	t.Helper()
	if e == nil {
		t.Fatalf("%s: 响应里没有这条实验", label)
	}
	for field, want := range map[string]string{"prompt_name": wantName, "prompt_version": wantVer} {
		got, ok := e[field]
		if !ok {
			t.Fatalf("%s: 缺少字段 %s（%v）", label, field, e)
		}
		if want == "" {
			if got != nil {
				t.Errorf("%s: %s = %#v, want null（未绑定不能是空字符串）", label, field, got)
			}
			continue
		}
		if got != want {
			t.Errorf("%s: %s = %#v, want %q", label, field, got, want)
		}
	}
}

// ---------------------------------------------------------------------------
// D2：对比视图的逐条结果与聚合
// ---------------------------------------------------------------------------

// 两条手算：
//
//	条目 A（input=退款怎么申请, expected=点退款按钮）落在 trace-aaa 上：链路 100ms / $0.001，
//	  分数 {accuracy:0.9, relevance:0.5} → 该条 0.70（≥0.7 记通过）
//	条目 B（input=发票呢, expected 空）没有链路（trace-gone 已被删）：分数 {accuracy:0.4} → 0.40
//
// 聚合：avg_score=(0.70+0.40)/2=0.55，pass_rate=1/2=0.50，
// avg_latency=100（只有 A 有耗时），total_cost=0.001（只有 A 有成本）。
// 逐条里缺的东西必须是 null：B 的 output/latency/cost、B 的 expected。
func TestExperimentsCompareRowsAndAggregate(t *testing.T) {
	db, err := sqlite.Open(filepath.Join(t.TempDir(), "obs.db"), 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	ctl, err := control.Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		t.Fatalf("control.Open: %v", err)
	}
	t.Cleanup(func() { _ = ctl.Close() })
	s := &Server{st: db, ctl: ctl}

	now := time.Now().UnixMilli()
	if err := db.InsertSpans(t.Context(), []*model.Span{{
		Tenant: "default", Env: "prod", TraceID: "trace-aaa", SpanID: "span-aaa-1",
		Service: "support-bot", Name: "chat", Kind: model.KindLLM,
		StartMs: now - 2000, EndMs: now - 1900, DurationMs: 100,
		Status: model.StatusOK, CostUSD: 0.001, InputTokens: 10, OutputTokens: 5,
		InputPreview: "退款怎么申请", OutputPreview: "点退款按钮", IngestedMs: now,
	}}); err != nil {
		t.Fatalf("InsertSpans: %v", err)
	}

	d, err := ctl.SaveDataset(t.Context(), control.Dataset{Name: "对比数据集"})
	if err != nil {
		t.Fatalf("SaveDataset: %v", err)
	}
	if _, err := ctl.AddDatasetItems(t.Context(), d.ID, []control.DatasetItem{
		{Input: "退款怎么申请", Expected: "点退款按钮"},
		{Input: "发票呢"},
	}); err != nil {
		t.Fatalf("AddDatasetItems: %v", err)
	}
	items, err := ctl.DatasetItems(t.Context(), d.ID)
	if err != nil {
		t.Fatalf("DatasetItems: %v", err)
	}
	if len(items) != 2 {
		t.Fatalf("items = %d, want 2", len(items))
	}

	results, err := json.Marshal(map[string]any{
		"items": 2,
		"rows": []map[string]any{
			{"item_id": items[0].ID, "trace_id": "trace-aaa", "service": "support-bot", "status": "ok",
				"scores": map[string]float64{"accuracy": 0.9, "relevance": 0.5}},
			{"item_id": items[1].ID, "trace_id": "trace-gone", "status": "ok",
				"scores": map[string]float64{"accuracy": 0.4}},
		},
	})
	if err != nil {
		t.Fatalf("marshal results: %v", err)
	}
	exp, err := ctl.SaveExperiment(t.Context(), control.Experiment{
		Name: "回归 A", DatasetID: d.ID, Status: "done", Results: results,
	})
	if err != nil {
		t.Fatalf("SaveExperiment: %v", err)
	}

	rec := controlRequest(t, s.handleExperimentsCompare, http.MethodGet, "/api/v1/experiments/compare?ids="+exp.ID, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("compare status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Runs []struct {
			ID  string `json:"id"`
			Agg struct {
				Rows       int      `json:"rows"`
				AvgScore   *float64 `json:"avg_score"`
				PassRate   *float64 `json:"pass_rate"`
				AvgLatency *float64 `json:"avg_latency"`
				TotalCost  *float64 `json:"total_cost"`
			} `json:"agg"`
			Rows []struct {
				ItemID   string   `json:"item_id"`
				Input    *string  `json:"input"`
				Expected *string  `json:"expected"`
				Output   *string  `json:"output"`
				Score    *float64 `json:"score"`
				Latency  *float64 `json:"latency"`
				Cost     *float64 `json:"cost"`
			} `json:"rows"`
		} `json:"runs"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode compare: %v\n%s", err, rec.Body.String())
	}
	if len(got.Runs) != 1 {
		t.Fatalf("runs = %d, want 1", len(got.Runs))
	}
	run := got.Runs[0]
	if len(run.Rows) != 2 {
		t.Fatalf("rows = %d, want 2", len(run.Rows))
	}

	type wantRow struct {
		itemID   string
		input    string
		expected *string
		output   *string
		score    float64
		latency  *float64
		cost     *float64
	}
	str := func(v string) *string { return &v }
	num := func(v float64) *float64 { return &v }
	want := []wantRow{
		{items[0].ID, "退款怎么申请", str("点退款按钮"), str("点退款按钮"), 0.70, num(100), num(0.001)},
		{items[1].ID, "发票呢", nil, nil, 0.40, nil, nil},
	}
	for i, w := range want {
		row := run.Rows[i]
		if row.ItemID != w.itemID {
			t.Errorf("第 %d 条 item_id = %q, want %q", i+1, row.ItemID, w.itemID)
		}
		if row.Input == nil || *row.Input != w.input {
			t.Errorf("第 %d 条 input = %v, want %q", i+1, derefStr(row.Input), w.input)
		}
		for _, f := range []struct {
			name string
			got  *string
			want *string
		}{
			{"expected", row.Expected, w.expected},
			{"output", row.Output, w.output},
		} {
			if !sameStrPtr(f.got, f.want) {
				t.Errorf("第 %d 条 %s = %s, want %s", i+1, f.name, showStr(f.got), showStr(f.want))
			}
		}
		if row.Score == nil || math.Abs(*row.Score-w.score) > 1e-9 {
			t.Errorf("第 %d 条 score = %v, want %.2f", i+1, row.Score, w.score)
		}
		for _, f := range []struct {
			name string
			got  *float64
			want *float64
		}{
			{"latency", row.Latency, w.latency},
			{"cost", row.Cost, w.cost},
		} {
			if !sameNumPtr(f.got, f.want) {
				t.Errorf("第 %d 条 %s = %s, want %s", i+1, f.name, showNum(f.got), showNum(f.want))
			}
		}
	}

	// 聚合：先对手算值，再对逐条值（KPI 与表格必须同源）
	if run.Agg.Rows != 2 {
		t.Errorf("agg.rows = %d, want 2", run.Agg.Rows)
	}
	assertNumPtr(t, "avg_score", run.Agg.AvgScore, 0.55)
	assertNumPtr(t, "pass_rate", run.Agg.PassRate, 0.50)
	assertNumPtr(t, "avg_latency", run.Agg.AvgLatency, 100)
	assertNumPtr(t, "total_cost", run.Agg.TotalCost, 0.001)

	var scoreSum, latencySum, costSum float64
	var scored, timed, costed, passed int
	for _, row := range run.Rows {
		if row.Score != nil {
			scoreSum += *row.Score
			scored++
			if *row.Score >= experimentPassThreshold {
				passed++
			}
		}
		if row.Latency != nil {
			latencySum += *row.Latency
			timed++
		}
		if row.Cost != nil {
			costSum += *row.Cost
			costed++
		}
	}
	if scored == 0 || timed == 0 || costed == 0 {
		t.Fatalf("逐条里缺值：scored=%d timed=%d costed=%d", scored, timed, costed)
	}
	assertNumPtr(t, "avg_score(逐条)", run.Agg.AvgScore, scoreSum/float64(scored))
	assertNumPtr(t, "pass_rate(逐条)", run.Agg.PassRate, float64(passed)/float64(scored))
	assertNumPtr(t, "avg_latency(逐条)", run.Agg.AvgLatency, latencySum/float64(timed))
	assertNumPtr(t, "total_cost(逐条)", run.Agg.TotalCost, costSum/float64(costed))
}

func assertNumPtr(t *testing.T, name string, got *float64, want float64) {
	t.Helper()
	if got == nil {
		t.Fatalf("%s = null, want %.4f", name, want)
	}
	if math.Abs(*got-want) > 1e-6 {
		t.Errorf("%s = %.6f, want %.6f", name, *got, want)
	}
}

func sameStrPtr(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}

func sameNumPtr(a, b *float64) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return math.Abs(*a-*b) < 1e-9
}

func derefStr(p *string) string {
	if p == nil {
		return "<null>"
	}
	return *p
}

func showStr(p *string) string {
	if p == nil {
		return "null"
	}
	return fmt.Sprintf("%q", *p)
}

func showNum(p *float64) string {
	if p == nil {
		return "null"
	}
	return strings.TrimRight(strings.TrimRight(fmt.Sprintf("%.6f", *p), "0"), ".")
}
