package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// fakeTraceStore 只实现 traces 车道用到的那两个方法：ListTraces / ListSpans。其余方法由
// embed 的 nil 接口提供（真被调用会 panic），这样测试一旦顺手依赖别的查询会立刻炸掉，而
// 不是悄悄读到零值。
type fakeTraceStore struct {
	store.Store
	traces  []model.TraceSummary
	spans   []*model.Span
	last    store.Filter
	nFilter int // 收到的过滤条件次数：参数校验失败时应当是 0
}

func (f *fakeTraceStore) ListTraces(_ context.Context, fl store.Filter) ([]model.TraceSummary, int64, error) {
	f.nFilter++
	f.last = fl
	limit := fl.Limit
	if limit <= 0 || limit > 1000 { // 复刻 store.Filter.Normalize 的钳制
		limit = 50
	}
	// 窗口语义与 sqlite 的 whereTraces 一致：与窗口有交集（end>=from && start<=to）
	// 就算命中；扁平字段过滤也照抄，用来验证 filter 真的传到了存储层。
	var hit []model.TraceSummary
	for _, tr := range f.traces {
		if tr.EndMs < fl.FromMs || tr.StartMs > fl.ToMs {
			continue
		}
		if fl.Service != "" && tr.Service != fl.Service {
			continue
		}
		if fl.Status != "" && string(tr.Status) != fl.Status {
			continue
		}
		if fl.Namespace != "" && tr.Namespace != fl.Namespace {
			continue
		}
		hit = append(hit, tr)
	}
	total := int64(len(hit))
	if !fl.DescSet || fl.Desc {
		for i := 0; i < len(hit); i++ {
			for j := i + 1; j < len(hit); j++ {
				if hit[j].StartMs > hit[i].StartMs {
					hit[i], hit[j] = hit[j], hit[i]
				}
			}
		}
	}
	offset := fl.Offset
	if offset > len(hit) {
		offset = len(hit)
	}
	hit = hit[offset:]
	if len(hit) > limit {
		hit = hit[:limit]
	}
	return hit, total, nil
}

// traceBaseMs 是测试窗口起点，对齐到整分钟（链路预聚合的最小粒度）。
const traceBaseMs int64 = 1_700_000_040_000

// traceWindow 是多数用例用的 4 分钟窗口（4 个 1m 桶）。
const traceWindow = 4 * 60_000

// ListSpans 供服务调用的 external/db 聚合用：窗口语义与扁平字段过滤照抄 sqlite 的 whereSpans。
func (f *fakeTraceStore) ListSpans(_ context.Context, fl store.Filter) ([]*model.Span, int64, error) {
	f.nFilter++
	f.last = fl
	limit := fl.Limit
	if limit <= 0 || limit > 5000 { // 复刻 ListSpans 的钳制
		limit = 500
	}
	var hit []*model.Span
	for _, sp := range f.spans {
		if sp.EndMs < fl.FromMs || sp.StartMs > fl.ToMs {
			continue
		}
		if fl.Service != "" && sp.Service != fl.Service {
			continue
		}
		if fl.Namespace != "" && sp.Namespace != fl.Namespace {
			continue
		}
		hit = append(hit, sp)
	}
	total := int64(len(hit))
	offset := fl.Offset
	if offset > len(hit) {
		offset = len(hit)
	}
	hit = hit[offset:]
	if len(hit) > limit {
		hit = hit[:limit]
	}
	return hit, total, nil
}

func (f *fakeTraceStore) Problems(_ context.Context, fl store.Filter) ([]store.Problem, error) {
	f.nFilter++
	f.last = fl
	var out []store.Problem
	for _, tr := range f.traces {
		if fl.Service != "" && tr.Service != fl.Service {
			continue
		}
		if fl.Status != "" && tr.Status != model.Status(fl.Status) {
			continue
		}
		out = append(out, store.Problem{ID: tr.TraceID, Service: tr.Service, Status: string(tr.Status)})
	}
	return out, nil
}

func mkTrace(id string, service string, startMs, durMs int64, errorCount int64) model.TraceSummary {
	status := model.StatusOK
	if errorCount > 0 {
		status = model.StatusError
	}
	return model.TraceSummary{
		Tenant:     "default",
		Env:        "prod",
		Namespace:  "S支付平台",
		TraceID:    id,
		Service:    service,
		Agent:      "cs-agent",
		StartMs:    startMs,
		EndMs:      startMs + durMs,
		DurationMs: durMs,
		SpanCount:  2,
		ErrorCount: errorCount,
		Status:     status,
	}
}

func newTracesServer(traces ...model.TraceSummary) *Server {
	return &Server{st: &fakeTraceStore{traces: traces}}
}

func queryTraces(t *testing.T, s *Server, body string) (int, queryTracesResponse, string) {
	t.Helper()
	rec := postQuery(t, s, body)
	var resp queryTracesResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	return rec.Code, resp, rec.Body.String()
}

func seriesSum(t *testing.T, series []querySeriesPoint) float64 {
	t.Helper()
	var sum float64
	for _, s := range series {
		for _, p := range s.Points {
			v, ok := p[1].(float64)
			if !ok {
				t.Fatalf("点值不是数字：%v", p[1])
			}
			sum += v
		}
	}
	return sum
}

// rows 的第一屏条数必须与 total 一致（否则"共 N 条"和表格对不上）：
// total 是窗口内的命中数，行数是 limit 之后的条数。
func TestQueryTracesRowsMatchesTotal(t *testing.T) {
	tr := []model.TraceSummary{
		mkTrace("t1", "svc-a", traceBaseMs, 1200, 0),
		mkTrace("t2", "svc-a", traceBaseMs+30_000, 2100, 1),
		mkTrace("t3", "svc-b", traceBaseMs+70_000, 900, 0),
		mkTrace("t4", "svc-b", traceBaseMs+130_000, 2900, 1),
		mkTrace("t5", "svc-c", traceBaseMs+150_000, 400, 0),
		mkTrace("t6", "svc-a", traceBaseMs+190_000, 800, 0),
		mkTrace("t7", "svc-c", traceBaseMs+210_000, 1500, 0),
	}
	s := newTracesServer(tr...)

	code, resp, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"rows","limit":3}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if resp.Type != "rows" {
		t.Errorf("type = %q, want rows", resp.Type)
	}
	if resp.Total != 7 {
		t.Errorf("total = %d, want 7（窗口内全部命中数，不是本页条数）", resp.Total)
	}
	if len(resp.Rows) != 3 {
		t.Errorf("len(rows) = %d, want 3（limit=3）", len(resp.Rows))
	}
	// 第二页的字段必须是链路行本身（与 /api/v1/traces 的 traces[] 同源）。
	if got := resp.Rows[0].DurationMs; got != 1500 {
		t.Errorf("首行 duration_ms = %d, want 1500（默认按 start_ms 倒序）", got)
	}
	if got := resp.Rows[0].TraceID; got != "t7" {
		t.Errorf("首行 trace_id = %q, want t7", got)
	}

	// limit 上限 500：超过就钳到 500，不拒绝（列表页只有一个"最多 500"的约定）。
	code, _, body = queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"rows","limit":9000}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if got := s.st.(*fakeTraceStore).last.Limit; got != traceRowsMaxLimit {
		t.Errorf("store limit = %d, want %d", got, traceRowsMaxLimit)
	}

	// 不指定 order 时按时间倒序；asc 必须真的翻过来。
	code, resp, body = queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"rows","limit":2,"order":"asc"}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if got := resp.Rows[0].TraceID; got != "t1" {
		t.Errorf("asc 首行 trace_id = %q, want t1", got)
	}

	// filter 必须一路传到存储层（这里 service:svc-b → t3、t4 两条）。
	code, resp, body = queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"rows","filter":"service:svc-b"}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if resp.Total != 2 {
		t.Errorf("total = %d, want 2（service:svc-b 命中 t3/t4）", resp.Total)
	}
}

// series 各桶之和必须等于 scalar 的命中数：同一份明细、同一套过滤，两个数字不一致
// 就是页面上的 KPI 和图表在互相打脸。
func TestQueryTracesSeriesSumEqualsScalar(t *testing.T) {
	tr := []model.TraceSummary{
		mkTrace("t1", "svc-a", traceBaseMs+10_000, 1000, 0),
		mkTrace("t2", "svc-b", traceBaseMs+50_000, 1200, 1),
		mkTrace("t3", "svc-a", traceBaseMs+70_000, 900, 0),
		mkTrace("t4", "svc-b", traceBaseMs+130_000, 2000, 0),
		mkTrace("t5", "svc-b", traceBaseMs+150_000, 3000, 1),
		mkTrace("t6", "svc-a", traceBaseMs+200_000, 700, 0),
	}
	s := newTracesServer(tr...)

	code, series, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"series","step":"1m"}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if series.Type != "series" {
		t.Errorf("type = %q, want series", series.Type)
	}
	if series.Stats.StepMs != 60_000 {
		t.Errorf("stats.stepMs = %d, want 60000", series.Stats.StepMs)
	}
	// 默认按 service 分组，且每个分组的标签就是 service。
	labels := map[string]bool{}
	for _, sp := range series.Series {
		labels[sp.Labels["service"]] = true
	}
	if len(series.Series) != 2 || !labels["svc-a"] || !labels["svc-b"] {
		t.Fatalf("series 分组 = %v, want 两条（svc-a/svc-b）", series.Series)
	}
	sum := seriesSum(t, series.Series)
	if sum != 6 {
		t.Errorf("series 之和 = %v, want 6", sum)
	}

	// 点必须是 [桶起点 epoch ms, v]：给桶下标的话图和外部的下钻都对不上时间。
	wantPoints := map[string][][2]float64{
		"svc-a": {{1700000040000, 1}, {1700000100000, 1}, {1700000220000, 1}},
		"svc-b": {{1700000040000, 1}, {1700000160000, 2}},
	}
	for _, sp := range series.Series {
		name := sp.Labels["service"]
		want := wantPoints[name]
		if len(sp.Points) != len(want) {
			t.Fatalf("%s 的点 = %v, want %v", name, sp.Points, want)
		}
		for i, p := range sp.Points {
			ts, _ := p[0].(float64)
			v, _ := p[1].(float64)
			if ts != want[i][0] || v != want[i][1] {
				t.Errorf("%s 第 %d 点 = [%v %v], want [%v %v]", name, i, ts, v, want[i][0], want[i][1])
			}
		}
	}

	code, scalar, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"scalar"}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if scalar.Type != "scalar" {
		t.Errorf("type = %q, want scalar", scalar.Type)
	}
	if scalar.Value != sum {
		t.Errorf("scalar = %v, series 之和 = %v，两者必须相等", scalar.Value, sum)
	}
	if scalar.Value != 6 {
		t.Errorf("scalar = %v, want 6", scalar.Value)
	}
}

// p95 必须用最近秩（ceiling rank），不能插值：每组 2 条链路时 p95 就是最大值。
// 插值会给出 2045 / 2805 —— 数据里根本不存在的耗时。
func TestQueryTracesP95UsesNearestRank(t *testing.T) {
	tr := []model.TraceSummary{
		mkTrace("a1", "svc-a", traceBaseMs+10_000, 1000, 0),
		mkTrace("a2", "svc-a", traceBaseMs+40_000, 2100, 0),
		mkTrace("b1", "svc-b", traceBaseMs+80_000, 1000, 0),
		mkTrace("b2", "svc-b", traceBaseMs+110_000, 2900, 0),
	}
	s := newTracesServer(tr...)

	code, resp, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"series","step":"5m",
		  "groupBy":["service"],"aggregations":[{"fn":"p95"}]}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	got := map[string]float64{}
	for _, sp := range resp.Series {
		if len(sp.Points) != 1 {
			t.Fatalf("分组 %v 的点数 = %d, want 1（5m 窗口只有一个桶）", sp.Labels, len(sp.Points))
		}
		got[sp.Labels["service"]] = sp.Points[0][1].(float64)
	}
	if got["svc-a"] != 2100 {
		t.Errorf("svc-a p95 = %v, want 2100（最近秩取第 2 条，不是插值的 2045）", got["svc-a"])
	}
	if got["svc-b"] != 2900 {
		t.Errorf("svc-b p95 = %v, want 2900（最近秩取第 2 条，不是插值的 2805）", got["svc-b"])
	}

	// 同一个聚合也用于单值：KPI 卡片的 p95 与图上的线同口径。
	code, scalar, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"scalar","aggregations":[{"fn":"p95"}]}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	// 4 条链路：rank = ceil(0.95*4) = 4 → 最大值 2900。
	if scalar.Value != 2900 {
		t.Errorf("scalar p95 = %v, want 2900", scalar.Value)
	}
}

// error_rate 是"错误链路数 / 命中链路数"，百分数（与 Overview/ServiceStat 一致）。
func TestQueryTracesSeriesErrorRate(t *testing.T) {
	tr := []model.TraceSummary{
		mkTrace("t1", "svc-a", traceBaseMs+10_000, 100, 0),
		mkTrace("t2", "svc-a", traceBaseMs+20_000, 100, 1),
		mkTrace("t3", "svc-a", traceBaseMs+30_000, 100, 0),
		mkTrace("t4", "svc-a", traceBaseMs+40_000, 100, 1),
	}
	s := newTracesServer(tr...)

	code, resp, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"series","step":"5m",
		  "aggregations":[{"fn":"error_rate"}]}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if len(resp.Series) != 1 || len(resp.Series[0].Points) != 1 {
		t.Fatalf("series = %+v, want 一条线一个点", resp.Series)
	}
	if got := resp.Series[0].Points[0][1].(float64); got != 50 {
		t.Errorf("error_rate = %v, want 50（4 条里 2 条错误，按百分数）", got)
	}
}

// 参数不合法必须 400 并说清支持什么，而且**不能先打存储**：静默降级或先扫一遍再说
// 都会让"查询成功但数字不对"变成常态。
func TestQueryTracesRejectsUnsupported(t *testing.T) {
	const window = `"signal":"traces","from":1700000040000,"to":1700000280000`
	cases := []struct {
		name string
		body string
		want string
	}{
		{
			name: "聚合",
			body: `{` + window + `,"requestType":"series","step":"1m","aggregations":[{"fn":"sum"}]}`,
			want: "count error_rate p95 p99 avg max",
		},
		{
			name: "多个聚合",
			body: `{` + window + `,"requestType":"series","step":"1m","aggregations":[{"fn":"count"},{"fn":"p95"}]}`,
			want: "一次只支持一个聚合",
		},
		{
			name: "分组维度",
			body: `{` + window + `,"requestType":"series","step":"1m","groupBy":["severity"]}`,
			want: "支持：service namespace env status tenant agent model",
		},
		{
			name: "filter 字段",
			body: `{` + window + `,"requestType":"rows","filter":"severity:error"}`,
			want: `不支持按 "severity" 过滤`,
		},
		{
			name: "series 缺 step",
			body: `{` + window + `,"requestType":"series"}`,
			want: "step",
		},
		{
			name: "rows 带分组",
			body: `{` + window + `,"requestType":"rows","groupBy":["service"]}`,
			want: "不接受 groupBy",
		},
		{
			name: "未知 requestType",
			body: `{` + window + `,"requestType":"table"}`,
			want: "未知 requestType",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s := newTracesServer(mkTrace("t1", "svc-a", traceBaseMs+10_000, 100, 0))
			rec := postQuery(t, s, c.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
			}
			var resp struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("decode: %v (%s)", err, rec.Body.String())
			}
			if !strings.Contains(resp.Error, c.want) {
				t.Errorf("error = %s, 未包含 %q", resp.Error, c.want)
			}
			if n := s.st.(*fakeTraceStore).nFilter; n != 0 {
				t.Errorf("存储被调用了 %d 次，参数校验应当先拒绝", n)
			}
		})
	}
}

// ---------------------------------------------------------------------------
// series 的聚合扩展（p99 / avg / max + field 校验）与 having
// ---------------------------------------------------------------------------

// p99 / avg / max 与 count 共用同一份明细、同一套分组：分位数一律最近秩。
func TestQueryTracesSeriesAggregationsExtended(t *testing.T) {
	tr := []model.TraceSummary{
		mkTrace("t1", "svc-a", traceBaseMs+10_000, 1000, 0),
		mkTrace("t2", "svc-a", traceBaseMs+40_000, 2100, 0),
		mkTrace("t3", "svc-a", traceBaseMs+70_000, 5000, 0),
		mkTrace("t4", "svc-b", traceBaseMs+100_000, 900, 0),
	}
	s := newTracesServer(tr...)

	cases := []struct {
		agg  string
		want map[string]float64
	}{
		// svc-a 三条：n=3 时 p99 的 rank = ceil(0.99*3) = 3 → 5000（不做插值）。
		{"p99", map[string]float64{"svc-a": 5000, "svc-b": 900}},
		{"max", map[string]float64{"svc-a": 5000, "svc-b": 900}},
		{"avg", map[string]float64{"svc-a": 2700, "svc-b": 900}},
	}
	for _, c := range cases {
		t.Run(c.agg, func(t *testing.T) {
			code, resp, body := queryTraces(t, s,
				`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"series","step":"5m",
				  "aggregations":[{"fn":"`+c.agg+`","field":"duration_ms"}]}`)
			if code != http.StatusOK {
				t.Fatalf("status = %d, want 200; body = %s", code, body)
			}
			got := map[string]float64{}
			for _, sp := range resp.Series {
				if len(sp.Points) != 1 {
					t.Fatalf("分组 %v 的点数 = %d, want 1", sp.Labels, len(sp.Points))
				}
				got[sp.Labels["service"]] = sp.Points[0][1].(float64)
			}
			for name, want := range c.want {
				if got[name] != want {
					t.Errorf("%s %s = %v, want %v", name, c.agg, got[name], want)
				}
			}
		})
	}
}

// having 只按"每个分组在整窗上的汇总值"过滤：过滤后分组数 ≤ 未过滤，且过滤只是丢分组，
// 不会改动留下的分组的分桶点（所以 count 口径下过滤后各点之和 ≤ scalar 的命中数）。
func TestQueryTracesHavingFiltersGroups(t *testing.T) {
	tr := []model.TraceSummary{
		mkTrace("a1", "svc-a", traceBaseMs+10_000, 1000, 0),
		mkTrace("a2", "svc-a", traceBaseMs+70_000, 1200, 0),
		mkTrace("a3", "svc-a", traceBaseMs+130_000, 1400, 0),
		mkTrace("b1", "svc-b", traceBaseMs+20_000, 5000, 0),
		mkTrace("c1", "svc-c", traceBaseMs+40_000, 800, 0),
	}
	s := newTracesServer(tr...)

	// 未过滤：三个分组。
	code, all, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"series","step":"1m"}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if len(all.Series) != 3 {
		t.Fatalf("未过滤分组数 = %d, want 3", len(all.Series))
	}
	allSum := seriesSum(t, all.Series)
	if allSum != 5 {
		t.Fatalf("未过滤 series 之和 = %v, want 5", allSum)
	}

	// having: count >= 3 → 只剩 svc-a（3 条）。
	code, filtered, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"series","step":"1m",
		  "having":{"op":">=","value":3}}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if len(filtered.Series) > len(all.Series) {
		t.Fatalf("过滤后分组数 = %d，未过滤 = %d：having 只能减少分组", len(filtered.Series), len(all.Series))
	}
	if len(filtered.Series) != 1 || filtered.Series[0].Labels["service"] != "svc-a" {
		t.Fatalf("过滤后分组 = %+v, want 只剩 svc-a", filtered.Series)
	}
	if got := seriesSum(t, filtered.Series); got != 3 {
		t.Errorf("过滤后 series 之和 = %v, want 3（Svc-a 三条链路）", got)
	}
	// 留下的分组的分桶点必须是原样的：1m 桶里 a1@0'、a2@1'、a3@2' 各一个。
	if n := len(filtered.Series[0].Points); n != 3 {
		t.Errorf("svc-a 点数 = %d, want 3（过滤只丢分组，不改时间点）", n)
	}

	// 同一份数据换成 p99 口径：having p99 > 1000 只留 svc-b（5000），
	// svc-a 的 p99 是 1400 也在里面 —— 用 >1500 才能把 svc-a 去掉。
	code, byP99, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"series","step":"1m",
		  "aggregations":[{"fn":"p99"}],"having":{"op":">","value":1500}}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if len(byP99.Series) != 1 || byP99.Series[0].Labels["service"] != "svc-b" {
		t.Fatalf("p99 having 分组 = %+v, want 只剩 svc-b", byP99.Series)
	}

	// having 与 scalar 的等式：没有被过滤掉的分组时，过滤结果的计数之和必须等于
	// 同一查询的 scalar 总数。
	code, kept, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"series","step":"1m",
		  "having":{"op":">","value":0}}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	code, scalar, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"scalar"}`)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if got := seriesSum(t, kept.Series); got != scalar.Value {
		t.Errorf("having 未过滤任何分组时 series 之和 = %v, scalar = %v，两者必须相等", got, scalar.Value)
	}
}

// having 语法错 / 聚合字段不支持 / having 用在 rows|scalar 上都必须 400，并且**先拒绝、
// 不先打存储**：静默忽略 having 会让页面显示"全部服务"，而调用方以为已经过滤过。
func TestQueryTracesRejectsBadHavingAndAggregations(t *testing.T) {
	const window = `"signal":"traces","from":1700000040000,"to":1700000280000`
	cases := []struct {
		name string
		body string
		want string
	}{
		{
			name: "having 运算符",
			body: `{` + window + `,"requestType":"series","step":"1m","having":{"op":"==","value":1}}`,
			want: "having.op 不支持",
		},
		{
			name: "having 缺 value",
			body: `{` + window + `,"requestType":"series","step":"1m","having":{"op":">"}}`,
			want: "having.value 必须是数字",
		},
		{
			name: "having 挂在 rows",
			body: `{` + window + `,"requestType":"rows","having":{"op":">","value":1}}`,
			want: "不接受 having",
		},
		{
			name: "having 挂在 scalar",
			body: `{` + window + `,"requestType":"scalar","having":{"op":">","value":1}}`,
			want: "having 过滤的是 series",
		},
		{
			name: "不支持的聚合字段",
			body: `{` + window + `,"requestType":"series","step":"1m","aggregations":[{"fn":"avg","field":"cost_usd"}]}`,
			want: "可用字段：duration_ms",
		},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s := newTracesServer(mkTrace("t1", "svc-a", traceBaseMs+10_000, 100, 0))
			rec := postQuery(t, s, c.body)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
			}
			var resp struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
				t.Fatalf("decode: %v (%s)", err, rec.Body.String())
			}
			if !strings.Contains(resp.Error, c.want) {
				t.Errorf("error = %s, 未包含 %q", resp.Error, c.want)
			}
			if n := s.st.(*fakeTraceStore).nFilter; n != 0 {
				t.Errorf("存储被调用了 %d 次，参数校验应当先拒绝", n)
			}
		})
	}
}

// ---------------------------------------------------------------------------
// 服务页：GET /api/v1/services/{name}/metrics 与 /calls
// ---------------------------------------------------------------------------

// serviceQueryWindow 是服务页用例统一的时间窗（与 testWindow 同源：traceBaseMs 起 4 分钟）。
const serviceQueryWindow = "from=1700000040000&to=1700000280000"

// mkSpan 造一条调用 span；attrs 直接进 model.Span.Attrs（存储里就是 JSON 列）。
func mkSpan(id, service string, startMs, durMs int64, status model.Status, attrs map[string]any) *model.Span {
	return &model.Span{
		Tenant:     "default",
		Env:        "prod",
		Namespace:  "S支付平台",
		TraceID:    "tr-" + id,
		SpanID:     id,
		ParentID:   "root",
		Service:    service,
		Name:       "call." + id,
		Kind:       model.KindOther,
		StartMs:    startMs,
		EndMs:      startMs + durMs,
		DurationMs: durMs,
		Status:     status,
		Attrs:      attrs,
	}
}

func getServiceMetrics(t *testing.T, s *Server, name, query string) (int, serviceMetricsResponse, string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/services/"+name+"/metrics?"+query, nil)
	req.SetPathValue("name", name)
	rec := httptest.NewRecorder()
	s.handleServiceMetrics(rec, req)
	var resp serviceMetricsResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	return rec.Code, resp, rec.Body.String()
}

func getServiceCalls(t *testing.T, s *Server, name, query string) (int, serviceCallsResponse, string) {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/services/"+name+"/calls?"+query, nil)
	req.SetPathValue("name", name)
	rec := httptest.NewRecorder()
	s.handleServiceCalls(rec, req)
	var resp serviceCallsResponse
	_ = json.Unmarshal(rec.Body.Bytes(), &resp)
	return rec.Code, resp, rec.Body.String()
}

// Apdex 与分位数必须能用手算复核（这里就是注释里那 4 条链路）：
//
//	耗时 200 / 500 / 900 / 2400，T=500 → satisfied=2（200,500），tolerating=1（900<=2000），
//	frustrated=1（2400>2000）→ apdex = (2 + 1/2)/4 = 0.625
//	p50（n=4, rank=2）= 500，p90（rank=4）= 2400，p99（rank=4）= 2400（最近秩，不插值）
func TestServiceMetricsApdexAndPercentiles(t *testing.T) {
	tr := []model.TraceSummary{
		mkTrace("t1", "svc-a", traceBaseMs+10_000, 200, 0),
		mkTrace("t2", "svc-a", traceBaseMs+40_000, 500, 0),
		mkTrace("t3", "svc-a", traceBaseMs+70_000, 900, 0),
		mkTrace("t4", "svc-a", traceBaseMs+100_000, 2400, 1), // 错误链路 → error_rate 25%
		mkTrace("x1", "svc-b", traceBaseMs+20_000, 9_999, 0),
	}
	s := newTracesServer(tr...)

	code, resp, body := getServiceMetrics(t, s, "svc-a", serviceQueryWindow)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if resp.Name != "svc-a" {
		t.Errorf("name = %q, want svc-a", resp.Name)
	}
	if resp.Window.From != traceBaseMs || resp.Window.To != traceBaseMs+traceWindow {
		t.Errorf("window = %+v, want {from:%d to:%d}", resp.Window, traceBaseMs, traceBaseMs+traceWindow)
	}
	if resp.Total != 4 {
		t.Errorf("total = %d, want 4（只看 svc-a 的链路）", resp.Total)
	}
	if resp.ApdexTMs != 500 {
		t.Errorf("apdex_t_ms = %v, want 500（默认阈值）", resp.ApdexTMs)
	}
	if resp.Apdex != 0.625 {
		t.Errorf("apdex = %v, want 0.625（(2+1/2)/4）", resp.Apdex)
	}
	if resp.P50Ms != 500 {
		t.Errorf("p50_ms = %v, want 500", resp.P50Ms)
	}
	if resp.P90Ms != 2400 {
		t.Errorf("p90_ms = %v, want 2400", resp.P90Ms)
	}
	if resp.P99Ms != 2400 {
		t.Errorf("p99_ms = %v, want 2400（最近秩取第 4 条）", resp.P99Ms)
	}
	if resp.ErrorRatePct != 25 {
		t.Errorf("error_rate_pct = %v, want 25（4 条里 1 条错误）", resp.ErrorRatePct)
	}
	// 4 条请求 / 240s = 0.01666... rps
	if diff := resp.RPS - 4.0/240.0; diff > 1e-9 || diff < -1e-9 {
		t.Errorf("rps = %v, want %v", resp.RPS, 4.0/240.0)
	}

	// 阈值是参数：T=1000 → satisfied=3（200,500,900），tolerating=1（2400<=4000）
	// → apdex = (3 + 1/2)/4 = 0.875。
	code, resp, body = getServiceMetrics(t, s, "svc-a", serviceQueryWindow+"&apdex_t_ms=1000")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if resp.ApdexTMs != 1000 || resp.Apdex != 0.875 {
		t.Errorf("apdex_t_ms=%v apdex=%v, want 1000 / 0.875", resp.ApdexTMs, resp.Apdex)
	}
}

// 服务不存在必须 404（中文），服务存在但窗口内没请求必须 200 + 零值：两者的页面含义
// 完全不同（"服务名拼错" vs "这段时间没流量"）。
func TestServiceMetricsNotFoundAndEmptyWindow(t *testing.T) {
	tr := []model.TraceSummary{
		mkTrace("t1", "svc-a", traceBaseMs+10_000, 200, 0),
	}
	s := newTracesServer(tr...)

	code, _, body := getServiceMetrics(t, s, "svc-typo", serviceQueryWindow)
	if code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404; body = %s", code, body)
	}
	var errResp struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal([]byte(body), &errResp); err != nil {
		t.Fatalf("decode: %v (%s)", err, body)
	}
	if !strings.Contains(errResp.Error, "服务不存在") || !strings.Contains(errResp.Error, "svc-typo") {
		t.Errorf("error = %s, want 中文 404 且带服务名", errResp.Error)
	}

	// 窗口在数据之后 1 小时：服务存在 → 200，所有指标为 0（不能是 NaN/null）。
	code, resp, body := getServiceMetrics(t, s, "svc-a",
		"from=1700003880000&to=1700004120000")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if resp.Total != 0 || resp.Apdex != 0 || resp.P99Ms != 0 || resp.RPS != 0 || resp.ErrorRatePct != 0 {
		t.Errorf("空窗口 = %+v, want 全 0", resp)
	}
}

// 非法时间窗 / 非法 apdex_t_ms 必须 400，且不先打存储。
func TestServiceMetricsRejectsBadParams(t *testing.T) {
	cases := []struct {
		name  string
		query string
		want  string
	}{
		{"时间窗", "from=1700000040000&to=1700000040000", "时间窗非法"},
		{"apdex 阈值为 0", serviceQueryWindow + "&apdex_t_ms=0", "apdex_t_ms"},
		{"apdex 阈值非数字", serviceQueryWindow + "&apdex_t_ms=abc", "apdex_t_ms"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			s := newTracesServer(mkTrace("t1", "svc-a", traceBaseMs+10_000, 200, 0))
			code, _, body := getServiceMetrics(t, s, "svc-a", c.query)
			if code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body = %s", code, body)
			}
			if !strings.Contains(body, c.want) {
				t.Errorf("body = %s, 未包含 %q", body, c.want)
			}
			if n := s.st.(*fakeTraceStore).nFilter; n != 0 {
				t.Errorf("存储被调用了 %d 次，参数校验应当先拒绝", n)
			}
		})
	}
}

// external 口径：peer.service → rpc.service → net.peer.name 的第一个非空值，且必须是
// 客户端侧 span（属性里显式写了 span.kind 时以它为准）。
func TestServiceCallsExternal(t *testing.T) {
	spans := []*model.Span{
		mkSpan("e1", "svc-a", traceBaseMs+10_000, 200, model.StatusOK,
			map[string]any{"peer.service": "pay-api"}),
		mkSpan("e2", "svc-a", traceBaseMs+20_000, 300, model.StatusError,
			map[string]any{"peer.service": "pay-api"}),
		mkSpan("e3", "svc-a", traceBaseMs+30_000, 100, model.StatusOK,
			map[string]any{"rpc.service": "order.OrderService", "span.kind": "client"}),
		// 显式 span.kind=server：即使带 net.peer.name / peer.service 也不算外部调用。
		mkSpan("e4", "svc-a", traceBaseMs+40_000, 100, model.StatusOK,
			map[string]any{"net.peer.name": "cache.local", "span.kind": "server"}),
		mkSpan("e5", "svc-a", traceBaseMs+50_000, 100, model.StatusOK,
			map[string]any{"peer.service": "pay-api", "otel.span_kind": "SERVER"}),
		// 没有任何调用属性：不是 external。
		mkSpan("e6", "svc-a", traceBaseMs+60_000, 100, model.StatusOK, nil),
		// 别的服务的 span：不在结果里。
		mkSpan("e7", "svc-b", traceBaseMs+70_000, 100, model.StatusOK,
			map[string]any{"peer.service": "other-api"}),
	}
	s := &Server{st: &fakeTraceStore{spans: spans}}

	code, resp, body := getServiceCalls(t, s, "svc-a", serviceQueryWindow+"&kind=external")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if resp.Kind != serviceCallKindExternal {
		t.Errorf("kind = %q, want external", resp.Kind)
	}
	if resp.Total != 3 {
		t.Errorf("total = %d, want 3（e1/e2/e3；e4/e5 被 span.kind=server 排除）", resp.Total)
	}
	if len(resp.Rows) != 2 {
		t.Fatalf("rows = %+v, want 2 个 target", resp.Rows)
	}
	// 调用量降序：pay-api(2) 在前。
	if resp.Rows[0].Target != "pay-api" || resp.Rows[0].Count != 2 {
		t.Errorf("首行 = %+v, want pay-api count 2", resp.Rows[0])
	}
	// n=2 时 p99 的 rank = 2 → 300（最近秩），p50 的 rank = 1 → 200。
	if resp.Rows[0].P99Ms != 300 || resp.Rows[0].P50Ms != 200 {
		t.Errorf("pay-api p99/p50 = %v/%v, want 300/200", resp.Rows[0].P99Ms, resp.Rows[0].P50Ms)
	}
	if resp.Rows[0].ErrorRatePct != 50 {
		t.Errorf("pay-api error_rate_pct = %v, want 50（2 次里 1 次错误）", resp.Rows[0].ErrorRatePct)
	}
	if resp.Rows[1].Target != "order.OrderService" || resp.Rows[1].Count != 1 {
		t.Errorf("第二行 = %+v, want order.OrderService count 1", resp.Rows[1])
	}
	// 服务名与窗口必须真的传到存储层。
	if last := s.st.(*fakeTraceStore).last; last.Service != "svc-a" ||
		last.FromMs != traceBaseMs || last.ToMs != traceBaseMs+traceWindow {
		t.Errorf("store filter = %+v, want service=svc-a window=[%d,%d]", last, traceBaseMs, traceBaseMs+traceWindow)
	}
}

// db 口径：db.system 作 target；缺失时归 unknown（不丢），非 db span 不能算进来。
func TestServiceCallsDatabase(t *testing.T) {
	spans := []*model.Span{
		mkSpan("d1", "svc-a", traceBaseMs+10_000, 30, model.StatusError,
			map[string]any{"db.system": "postgresql", "db.statement": "select 1"}),
		mkSpan("d2", "svc-a", traceBaseMs+20_000, 20, model.StatusOK,
			map[string]any{"db.system": "postgresql", "db.operation": "SELECT"}),
		mkSpan("d3", "svc-a", traceBaseMs+30_000, 10, model.StatusOK,
			map[string]any{"db.system": "mysql"}),
		// 只有 db.statement、没有 db.system：不能丢，也不能猜一个具体数据库。
		mkSpan("d4", "svc-a", traceBaseMs+40_000, 5, model.StatusOK,
			map[string]any{"db.statement": "SELECT 1"}),
		// 普通 span：不是 db 调用。
		mkSpan("d5", "svc-a", traceBaseMs+50_000, 5, model.StatusOK,
			map[string]any{"peer.service": "pay-api"}),
	}
	s := &Server{st: &fakeTraceStore{spans: spans}}

	code, resp, body := getServiceCalls(t, s, "svc-a", serviceQueryWindow+"&kind=db")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if resp.Total != 4 {
		t.Errorf("total = %d, want 4（d1..d4；d5 不是 db）", resp.Total)
	}
	got := map[string]serviceCallRow{}
	for _, row := range resp.Rows {
		got[row.Target] = row
	}
	if r := got["postgresql"]; r.Count != 2 || r.P99Ms != 30 || r.P50Ms != 20 || r.ErrorRatePct != 50 {
		t.Errorf("postgresql = %+v, want count 2 p99 30 p50 20 err 50", r)
	}
	if r := got["mysql"]; r.Count != 1 || r.P99Ms != 10 {
		t.Errorf("mysql = %+v, want count 1 p99 10", r)
	}
	if r, ok := got[serviceCallUnknownTarget]; !ok || r.Count != 1 || r.P99Ms != 5 {
		t.Errorf("unknown = %+v (存在=%v), want count 1 p99 5（d4 缺 db.system）", r, ok)
	}
}

// 没有任何匹配时 rows 必须是 []（不是 null）：页面要能画出空表。
func TestServiceCallsNoMatchReturnsEmptyRows(t *testing.T) {
	spans := []*model.Span{
		mkSpan("n1", "svc-a", traceBaseMs+10_000, 10, model.StatusOK, map[string]any{"foo": "bar"}),
	}
	s := &Server{st: &fakeTraceStore{spans: spans}}

	for _, kind := range serviceCallKinds {
		code, resp, body := getServiceCalls(t, s, "svc-a", serviceQueryWindow+"&kind="+kind)
		if code != http.StatusOK {
			t.Fatalf("kind=%s status = %d, want 200; body = %s", kind, code, body)
		}
		if resp.Rows == nil || len(resp.Rows) != 0 {
			t.Errorf("kind=%s rows = %#v, want 空切片", kind, resp.Rows)
		}
		if resp.Total != 0 {
			t.Errorf("kind=%s total = %d, want 0", kind, resp.Total)
		}
		if !strings.Contains(body, `"rows":[]`) {
			t.Errorf("kind=%s body = %s, want 字面量 \"rows\":[]（不是 null）", kind, body)
		}
	}
}

// kind 只接受 external|db，错误信息要给可用项；参数错不先打存储。
func TestServiceCallsRejectsBadKind(t *testing.T) {
	for _, query := range []string{"&kind=queue", ""} {
		s := &Server{st: &fakeTraceStore{
			spans: []*model.Span{mkSpan("n1", "svc-a", traceBaseMs+10_000, 10, model.StatusOK, nil)},
		}}
		code, _, body := getServiceCalls(t, s, "svc-a", serviceQueryWindow+query)
		if code != http.StatusBadRequest {
			t.Fatalf("query=%q status = %d, want 400; body = %s", query, code, body)
		}
		if !strings.Contains(body, "external db") {
			t.Errorf("query=%q body = %s, want 列出可用项 external db", query, body)
		}
		if n := s.st.(*fakeTraceStore).nFilter; n != 0 {
			t.Errorf("query=%q 存储被调用了 %d 次，参数校验应当先拒绝", query, n)
		}
	}
}

func TestQueryTracesRowsOffsetPagination(t *testing.T) {
	tr := []model.TraceSummary{
		mkTrace("t1", "svc-a", traceBaseMs, 1000, 0),
		mkTrace("t2", "svc-a", traceBaseMs+30_000, 2000, 0),
		mkTrace("t3", "svc-a", traceBaseMs+60_000, 3000, 0),
		mkTrace("t4", "svc-a", traceBaseMs+90_000, 4000, 0),
		mkTrace("t5", "svc-a", traceBaseMs+120_000, 5000, 0),
	}
	s := newTracesServer(tr...)
	code, page1, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"rows","limit":2}`)
	if code != http.StatusOK {
		t.Fatalf("page1 status=%d body=%s", code, body)
	}
	code, page2, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"rows","limit":2,"offset":2}`)
	if code != http.StatusOK {
		t.Fatalf("page2 status=%d body=%s", code, body)
	}
	if page1.Total != 5 || page2.Total != 5 || len(page2.Rows) != 2 {
		t.Fatalf("paging totals: %+v", page2)
	}
	if page2.Limit != 2 || page2.Offset != 2 {
		t.Fatalf("echo limit/offset = %d/%d, want 2/2", page2.Limit, page2.Offset)
	}
	if page1.Rows[0].TraceID != "t5" || page1.Rows[1].TraceID != "t4" ||
		page2.Rows[0].TraceID != "t3" || page2.Rows[1].TraceID != "t2" {
		t.Fatalf("ordering wrong: p1=%s,%s p2=%s,%s", page1.Rows[0].TraceID, page1.Rows[1].TraceID, page2.Rows[0].TraceID, page2.Rows[1].TraceID)
	}
	// 两页不能有重复行；最后一页不足 limit 但 total 仍为全量。
	code, page3, body := queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"rows","limit":2,"offset":4}`)
	if code != http.StatusOK || len(page3.Rows) != 1 || page3.Rows[0].TraceID != "t1" {
		t.Fatalf("page3 status=%d rows=%+v body=%s", code, page3.Rows, body)
	}
	code, _, body = queryTraces(t, s,
		`{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"rows","limit":2,"offset":-1}`)
	if code != http.StatusBadRequest || !strings.Contains(body, "offset 不能为负数") {
		t.Fatalf("negative offset status=%d body=%s", code, body)
	}
}

// B-03：服务页前端传上来的 namespace 必须真的落到 store.Filter，不能只筛选数。
// 同一服务在两个 namespace 下的指标要分开；不传 namespace 时不过滤。
func TestServiceMetricsAppliesNamespace(t *testing.T) {
	a := mkTrace("n1", "svc-a", traceBaseMs+10_000, 200, 0)
	a.Namespace = "ns-1"
	b := mkTrace("n2", "svc-a", traceBaseMs+20_000, 800, 1)
	b.Namespace = "ns-2"
	c := mkTrace("n3", "svc-b", traceBaseMs+30_000, 100, 0)
	c.Namespace = "ns-1"
	s := newTracesServer(a, b, c)

	code, resp, body := getServiceMetrics(t, s, "svc-a", serviceQueryWindow+"&namespace=ns-1")
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", code, body)
	}
	if resp.Total != 1 || resp.P99Ms != 200 {
		t.Errorf("ns-1 total/p99 = %d/%v, want 1/200 (body=%s)", resp.Total, resp.P99Ms, body)
	}

	code, resp, _ = getServiceMetrics(t, s, "svc-a", serviceQueryWindow+"&namespace=ns-2")
	if code != http.StatusOK || resp.Total != 1 || resp.ErrorRatePct != 100 {
		t.Errorf("ns-2 = %d total=%d err=%.1f, want 200/1/100", code, resp.Total, resp.ErrorRatePct)
	}

	code, resp, _ = getServiceMetrics(t, s, "svc-a", serviceQueryWindow)
	if code != http.StatusOK || resp.Total != 2 {
		t.Errorf("no namespace = %d total=%d, want 200/2", code, resp.Total)
	}
}

func TestServiceCallsAppliesNamespace(t *testing.T) {
	spans := []*model.Span{
		mkSpan("d1", "svc-a", traceBaseMs+10_000, 30, model.StatusOK, map[string]any{"db.system": "postgresql", "db.statement": "select 1"}),
		mkSpan("d2", "svc-a", traceBaseMs+20_000, 50, model.StatusOK, map[string]any{"db.system": "mysql"}),
	}
	spans[0].Namespace = "ns-1"
	spans[1].Namespace = "ns-2"
	s := &Server{st: &fakeTraceStore{spans: spans}}

	code, resp, body := getServiceCalls(t, s, "svc-a", serviceQueryWindow+"&kind=db&namespace=ns-1")
	if code != http.StatusOK || resp.Total != 1 || len(resp.Rows) != 1 || resp.Rows[0].Target != "postgresql" {
		t.Errorf("ns-1 = %d %+v (body=%s), want only postgresql", code, resp, body)
	}
}

// B-09/D-31：前端 APM timeseries 的 TRACE_GROUPS 含 model，后端必须接受并按链路
// 的 models（逗号串）取首个模型分组，不能 400。空模型归 (unknown)。
func TestQueryTracesSeriesGroupByModel(t *testing.T) {
	a := mkTrace("m1", "svc-a", traceBaseMs+10_000, 100, 0)
	a.Models = []string{"gpt-4o"}
	b := mkTrace("m2", "svc-a", traceBaseMs+20_000, 200, 0)
	b.Models = []string{"deepseek"}
	c := mkTrace("m3", "svc-a", traceBaseMs+30_000, 300, 0)
	code, resp, body := queryTraces(t, newTracesServer(a, b, c), `{"signal":"traces","from":1700000040000,"to":1700000280000,"requestType":"series","step":"1m","groupBy":["model"]}`)
	if code != 200 {
		t.Fatalf("status = %d, body = %s", code, body)
	}
	got := map[string]bool{}
	for _, s := range resp.Series {
		got[s.Labels["model"]] = true
	}
	for _, want := range []string{"gpt-4o", "deepseek", "(unknown)"} {
		if !got[want] {
			t.Errorf("series missing group %q: %+v", want, got)
		}
	}
}
