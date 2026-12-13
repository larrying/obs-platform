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

// funnelFakeStore 只实现漏斗用到的那两个方法（ListTraces / ListSpans），
// 其余由 embed 的 nil 接口提供 —— 顺手依赖别的查询会立刻 panic，而不是悄悄读到零值。
//
// 语义照抄 sqlite 的 whereTraces / whereSpans：与窗口有交集即命中，扁平字段过滤生效，
// 分页按 Limit/Offset 生效，order/desc 只影响行序（漏斗不在乎行序，但样本要最近优先）。
type funnelFakeStore struct {
	store.Store
	traces  []model.TraceSummary
	spans   []*model.Span
	nFilter int // 收到的存储查询次数：参数校验失败时必须是 0
}

func (f *funnelFakeStore) ListTraces(_ context.Context, fl store.Filter) ([]model.TraceSummary, int64, error) {
	f.nFilter++
	limit := fl.Limit
	if limit <= 0 || limit > 1000 {
		limit = 50
	}
	var hit []model.TraceSummary
	for _, tr := range f.traces {
		if tr.EndMs < fl.FromMs || tr.StartMs > fl.ToMs {
			continue
		}
		if fl.Service != "" && tr.Service != fl.Service {
			continue
		}
		hit = append(hit, tr)
	}
	total := int64(len(hit))
	// 默认（未显式升序）按 start_ms 倒序，与 ListTraces 的默认一致。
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

func (f *funnelFakeStore) ListSpans(_ context.Context, fl store.Filter) ([]*model.Span, int64, error) {
	f.nFilter++
	limit := fl.Limit
	if limit <= 0 || limit > 5000 {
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

// funnelBaseMs 是测试窗口起点（整分钟，和链路预聚合的 1m 桶对齐）。
const funnelBaseMs int64 = 1_700_000_040_000

const funnelWindow = 10 * 60_000

// mkFunnelSpan 造一个「属于某条 trace、某服务」的 span。
func mkFunnelSpan(traceID, spanID, service string, startMs int64) *model.Span {
	return &model.Span{
		Tenant: "default", Env: "prod", Namespace: "S支付平台",
		TraceID: traceID, SpanID: spanID,
		Service: service, Name: service + " op",
		Kind:    model.KindAgent,
		StartMs: startMs,
		EndMs:   startMs + 40,
		Status:  model.StatusOK,
	}
}

// funnelTrace 造一条链路汇总行（漏斗只读它的 trace_id / start_ms / 展示字段）。
func funnelTrace(id string, startMs int64) model.TraceSummary {
	return model.TraceSummary{
		Tenant: "default", Env: "prod", Namespace: "S支付平台",
		TraceID:    id,
		Service:    "api-gateway",
		StartMs:    startMs,
		EndMs:      startMs + 900,
		DurationMs: 900,
		SpanCount:  3,
		Status:     model.StatusOK,
	}
}

// funnelFixture 是手算用例的三条链路：
//
//	A = 网关 + 支付          （走到第 2 步）
//	B = 只有网关             （只走到第 1 步）
//	C = 网关 + 支付 + 库存    （走到第 2 步，第 3 步没走）
//
// 于是 steps=网关→支付 的 count = [3, 2]，conversion = [1, 2/3=0.667]。
func funnelFixture() *funnelFakeStore {
	return &funnelFakeStore{
		traces: []model.TraceSummary{
			funnelTrace("A", funnelBaseMs+10_000),
			funnelTrace("B", funnelBaseMs+20_000),
			funnelTrace("C", funnelBaseMs+30_000),
		},
		spans: []*model.Span{
			mkFunnelSpan("A", "a1", "api-gateway", funnelBaseMs+10_000),
			mkFunnelSpan("A", "a2", "payment-service", funnelBaseMs+10_100),
			mkFunnelSpan("B", "b1", "api-gateway", funnelBaseMs+20_000),
			mkFunnelSpan("C", "c1", "api-gateway", funnelBaseMs+30_000),
			mkFunnelSpan("C", "c2", "payment-service", funnelBaseMs+30_100),
			mkFunnelSpan("C", "c3", "inventory-service", funnelBaseMs+30_200),
		},
	}
}

func getFunnel(t *testing.T, s *Server, query string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodGet, "/api/v1/traces/funnel?"+query, nil)
	rec := httptest.NewRecorder()
	s.handleTraceFunnel(rec, req)
	return rec
}

func decodeFunnel(t *testing.T, rec *httptest.ResponseRecorder) funnelResponse {
	t.Helper()
	var resp funnelResponse
	if err := json.Unmarshal(rec.Body.Bytes(), &resp); err != nil {
		t.Fatalf("decode: %v (%s)", err, rec.Body.String())
	}
	return resp
}

// funnelWindowParams 返回手算用例的 from/to（窗口覆盖全部三条链路）。
func funnelWindowParams() string {
	return "from=1700000040000&to=1700000640000"
}

func funnelStepsJSON(t *testing.T, raw string) string {
	t.Helper()
	return "steps=" + strings.ReplaceAll(raw, " ", "")
}

// 手算用例：A/B/C 三条链路、两步漏斗（网关 → 支付）→ count=[3,2]、
// conversion=[1,0.667]，且第 1 步的样本里有 A/B/C、第 2 步只有 A/C。
func TestTraceFunnelHandComputedCounts(t *testing.T) {
	st := funnelFixture()
	s := &Server{st: st}
	steps := funnelStepsJSON(t, `[{"name":"入口","filter":"service:api-gateway"},{"name":"调支付","filter":"service:payment-service"}]`)

	rec := getFunnel(t, s, funnelWindowParams()+"&"+steps)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", rec.Code, rec.Body.String())
	}
	resp := decodeFunnel(t, rec)
	if len(resp.Steps) != 2 {
		t.Fatalf("len(steps) = %d, want 2", len(resp.Steps))
	}
	if resp.Total != 3 {
		t.Errorf("total = %d, want 3（进入漏斗的链路数 = 第一步 count）", resp.Total)
	}
	if got := resp.Steps[0].Count; got != 3 {
		t.Errorf("第 1 步 count = %d, want 3（A/B/C 都有网关 span）", got)
	}
	if got := resp.Steps[1].Count; got != 2 {
		t.Errorf("第 2 步 count = %d, want 2（只有 A/C 调了支付）", got)
	}
	if got := resp.Steps[0].Conversion; got != 1 {
		t.Errorf("第 1 步 conversion = %v, want 1", got)
	}
	// 2/3 = 0.666666…，保留 3 位 → 0.667（页面上是 66.7%）。
	if got := resp.Steps[1].Conversion; got != 0.667 {
		t.Errorf("第 2 步 conversion = %v, want 0.667", got)
	}

	// 每步的样本：右侧列表要能点进链路详情，所以必须是链路行本身（trace_id 可辨）。
	firstIDs := funnelSampleIDs(resp.Steps[0].Traces)
	if len(firstIDs) != 3 {
		t.Errorf("第 1 步样本 = %v, want 3 条（A/B/C）", firstIDs)
	}
	secondIDs := funnelSampleIDs(resp.Steps[1].Traces)
	if len(secondIDs) != 2 || secondIDs[0] != "C" || secondIDs[1] != "A" {
		t.Errorf("第 2 步样本 = %v, want [C A]（A/C，按 start_ms 倒序取最近的）", secondIDs)
	}
	if got := resp.Steps[1].Traces[0].DurationMs; got != 900 {
		t.Errorf("样本行 duration_ms = %d, want 900（与 /api/v1/traces 同源）", got)
	}
}

// 三步漏斗（网关 → 支付 → 库存）：C 走到第 3 步，A 走到第 2 步，B 只走第 1 步
// → count = [3, 2, 1]，conversion = [1, 0.667, 0.333]。
func TestTraceFunnelThreeSteps(t *testing.T) {
	s := &Server{st: funnelFixture()}
	steps := funnelStepsJSON(t, `[{"name":"入口","filter":"service:api-gateway"},`+
		`{"name":"调支付","filter":"service:payment-service"},`+
		`{"name":"扣库存","filter":"service:inventory-service"}]`)

	rec := getFunnel(t, s, funnelWindowParams()+"&"+steps)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", rec.Code, rec.Body.String())
	}
	resp := decodeFunnel(t, rec)
	counts := funnelCounts(resp)
	if len(counts) != 3 || counts[0] != 3 || counts[1] != 2 || counts[2] != 1 {
		t.Fatalf("count = %v, want [3 2 1]", counts)
	}
	if got := resp.Steps[2].Conversion; got != 0.333 {
		t.Errorf("第 3 步 conversion = %v, want 0.333（1/3）", got)
	}
	// 不变式：count 必须单调不增（第 i 步是第 i-1 步的子集）。若这里失败，说明有一步
	// 统计时没有继承前面的步 —— 那正是「转化率 > 100%」这类假数字的来源。
	for i := 1; i < len(counts); i++ {
		if counts[i] > counts[i-1] {
			t.Fatalf("count 在第 %d 步上升了：%v（漏斗必须单调不增）", i+1, counts)
		}
	}
}

// 同一步 filter 重复两次（网关 → 网关）：第 2 步的 count 与第 1 步相同。
// 这条钉住「count 允许相等（filter 相同）、但绝不允许上升」的语义。
func TestTraceFunnelCountNeverIncreases(t *testing.T) {
	s := &Server{st: funnelFixture()}
	steps := funnelStepsJSON(t, `[{"name":"网关","filter":"service:api-gateway"},`+
		`{"name":"还是网关","filter":"service:api-gateway"}]`)
	rec := getFunnel(t, s, funnelWindowParams()+"&"+steps)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", rec.Code, rec.Body.String())
	}
	resp := decodeFunnel(t, rec)
	if counts := funnelCounts(resp); counts[0] != 3 || counts[1] != 3 {
		t.Fatalf("count = %v, want [3 3]", counts)
	}
}

// 空窗口：total=0、每步 count=0、conversion=0（不是 NaN，也不是 100%）。
func TestTraceFunnelEmptyWindow(t *testing.T) {
	s := &Server{st: &funnelFakeStore{}}
	steps := funnelStepsJSON(t, `[{"name":"入口","filter":"service:api-gateway"},`+
		`{"name":"调支付","filter":"service:payment-service"}]`)
	rec := getFunnel(t, s, funnelWindowParams()+"&"+steps)
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200; body = %s", rec.Code, rec.Body.String())
	}
	resp := decodeFunnel(t, rec)
	if resp.Total != 0 {
		t.Errorf("total = %d, want 0", resp.Total)
	}
	for i, st := range resp.Steps {
		if st.Count != 0 || st.Conversion != 0 {
			t.Errorf("第 %d 步 count/conversion = %d/%v, want 0/0", i+1, st.Count, st.Conversion)
		}
		if st.Traces == nil {
			t.Errorf("第 %d 步 traces = nil, want []（JSON 里必须是数组，不能是 null）", i+1)
		}
	}
}

// 非法 filter / 步数不合法 / steps 不是 JSON：一律 400 中文原因，且**不查存储**
// （校验在查询之前，错请求不该打出 50k 条链路的扫描）。
func TestTraceFunnelRejectsBadRequests(t *testing.T) {
	cases := []struct {
		name  string
		query string
		want  string
	}{
		{
			name:  "未知字段",
			query: funnelWindowParams() + "&steps=" + `[{"name":"入口","filter":"foo:bar"},{"name":"支付","filter":"service:payment-service"}]`,
			want:  "不支持按",
		},
		{
			name:  "表达式语法错",
			query: funnelWindowParams() + "&steps=" + `[{"name":"入口","filter":"service:"},{"name":"支付","filter":"service:payment-service"}]`,
			want:  "filter 不合法",
		},
		{
			name:  "只有一步",
			query: funnelWindowParams() + "&steps=" + `[{"name":"入口","filter":"service:api-gateway"}]`,
			want:  "需要 2..8 步",
		},
		{
			name:  "九步",
			query: funnelWindowParams() + "&steps=" + nineSteps(),
			want:  "需要 2..8 步",
		},
		{
			name:  "不是 JSON",
			query: funnelWindowParams() + "&steps=api-gateway",
			want:  "不是合法的 JSON 数组",
		},
		{
			name:  "缺 steps",
			query: funnelWindowParams(),
			want:  "缺少 steps 参数",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			st := funnelFixture()
			s := &Server{st: st}
			rec := getFunnel(t, s, tc.query)
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
			}
			var body struct {
				Error string `json:"error"`
			}
			if err := json.Unmarshal(rec.Body.Bytes(), &body); err != nil {
				t.Fatalf("decode: %v (%s)", err, rec.Body.String())
			}
			if !strings.Contains(body.Error, tc.want) {
				t.Errorf("error = %q, want 含 %q", body.Error, tc.want)
			}
			if st.nFilter != 0 {
				t.Errorf("非法请求查了 %d 次存储，want 0（校验必须在查询之前）", st.nFilter)
			}
		})
	}
}

// 窗口内链路超过 50k：400 + 建议缩窗口，而不是截断后给出一个偏小的总量。
func TestTraceFunnelTooManyTraces(t *testing.T) {
	st := &hugeTraceStore{}
	s := &Server{st: st}
	steps := funnelStepsJSON(t, `[{"name":"入口","filter":"service:api-gateway"},`+
		`{"name":"调支付","filter":"service:payment-service"}]`)
	rec := getFunnel(t, s, funnelWindowParams()+"&"+steps)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
	}
	var body struct {
		Error string `json:"error"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &body)
	if !strings.Contains(body.Error, "超过漏斗单次上限") || !strings.Contains(body.Error, "缩小时间窗") {
		t.Errorf("error = %q, want 含「超过漏斗单次上限」与「缩小时间窗」", body.Error)
	}
	if st.nSpans != 0 {
		t.Errorf("超上限后仍扫了 %d 次 span，want 0（先数链路再干活）", st.nSpans)
	}
}

// hugeTraceStore 报一个超过漏斗上限的链路总数（不真的造 5 万条行，
// 也不排序 5 万条 —— 那会把这条单测变成几秒的 O(n²)）。
type hugeTraceStore struct {
	store.Store
	nSpans int
}

func (h *hugeTraceStore) ListTraces(_ context.Context, _ store.Filter) ([]model.TraceSummary, int64, error) {
	total := int64(funnelMaxTraces + 1)
	return []model.TraceSummary{{TraceID: "t0", StartMs: funnelBaseMs, EndMs: funnelBaseMs + 100}}, total, nil
}

func (h *hugeTraceStore) ListSpans(_ context.Context, _ store.Filter) ([]*model.Span, int64, error) {
	h.nSpans++
	return nil, 0, nil
}

func funnelCounts(resp funnelResponse) []int {
	out := make([]int, len(resp.Steps))
	for i, st := range resp.Steps {
		out[i] = st.Count
	}
	return out
}

func funnelSampleIDs(traces []model.TraceSummary) []string {
	out := make([]string, len(traces))
	for i, tr := range traces {
		out[i] = tr.TraceID
	}
	return out
}

func nineSteps() string {
	var b strings.Builder
	b.WriteString("[")
	for i := 0; i < 9; i++ {
		if i > 0 {
			b.WriteString(",")
		}
		b.WriteString(`{"name":"s`)
		b.WriteString(string(rune('0' + i)))
		b.WriteString(`","filter":"service:api-gateway"}`)
	}
	b.WriteString("]")
	return b.String()
}
