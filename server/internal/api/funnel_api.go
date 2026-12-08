package api

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"
)

// ---------------------------------------------------------------------------
// GET /api/v1/traces/funnel —— 多步链路漏斗（对齐 SigNoz Trace Funnel 的核心价值）
// ---------------------------------------------------------------------------
//
// 语义（每一步回答「多少条链路走到这里」）：
//
//	steps = [{"name":"入口","filter":"service:api-gateway"},
//	         {"name":"调支付","filter":"service:payment-service"}]
//
//	一条 trace 在第 N 步「进入」，当且仅当
//	  (a) 它包含至少一个满足第 N 步 filter 的 span，且
//	  (b) 它已经满足第 1..N-1 步（同一 trace、按 steps 的顺序）。
//	→ {"steps":[{"name":"入口","count":3,"conversion":1,"traces":[…]},
//	            {"name":"调支付","count":2,"conversion":0.667,"traces":[…]}, …],"total":3}
//
// 顺序是**步骤顺序**，不是 span 时间顺序：第 N 步只要求前 N-1 步在同一 trace 里出现过，
// 不要求匹配 span 的 start_ms 递增。这是 SigNoz 漏斗的口径，也是唯一能让 count 单调
// 不增（count[i] ⊆ count[i-1]）的口径 —— 每一步的集合都是上一步集合的子集，因此
// 「第 2 步比第 1 步还多」这种不可能的数字在实现层面就构造不出来。
//
// 为什么不用一条 SQL 一次算完：把 8 个 filter 拍平成一句多路 EXISTS 等于在本文件里
// 重新实现一套查询引擎（每个 filter 可能是 OR/NOT/属性/区间），而 store 的
// whereSpans 已经理解 query.Parse 的全部语义。反过来「先把窗口内的 span 明细全读进
// 内存、再自己匹配」同样不行：既要把 DSL 再实现一遍，又会在宽窗口下 OOM。这里改成：
//
//	1) 一次 ListTraces 探针拿到窗口内链路总数（超上限立刻 400，不做无谓的重活）；
//	2) 每一步一次 ListSpans（带该步 filter）→ 该步命中的 trace_id 集合；
//	3) 一次 ListTraces 分页扫描，对每条链路算「连续命中的最长前缀步数」，
//	   顺带为每一步留最近的 funnelSampleLimit 条样本（右侧列表要能点进链路详情）。
//
// 成本是 2 + N 次查询流（数链路 1 次、每步扫 span 1 次、链路分页扫描 1 次；N = 步数 ≤ 8），
// 内存只留每步的 trace_id 集合与样本 —— 读 span 明细在宽窗口下就是 OOM。
//
// 上限一律显式报 400 而不是静默截断：漏斗第一步的总量被截掉一截时，图上的转化率
// 反而「更好看」，这种错没人能靠肉眼发现。

const (
	// funnelMinSteps / funnelMaxSteps：一步的漏斗没有转化率，九步的漏斗没人看得完。
	funnelMinSteps = 2
	funnelMaxSteps = 8
	// funnelMaxTraces 是单次漏斗能处理的链路上限。超过就报 400 让调用方缩窗口：
	// 漏斗必须一条链路一条链路地判定，50k 条已是 1+N 次全窗扫描的合理上界。
	funnelMaxTraces = 50_000
	// funnelTracePageSize 是链路扫描的分页大小：1000 是 store.Filter.Normalize 的上限。
	funnelTracePageSize = 1000
	// funnelSpanPageSize 是单步 span 扫描的分页大小（ListSpans 上限 5000，取 1000 控内存）。
	funnelSpanPageSize = 1000
	// funnelMaxStepSpans 是单步 filter 命中的 span 上限。一条链路约有 5~10 个 span，
	// 50k 条链路对应 500k 个 span；再多就该缩窗口或给这一步加更精确的 filter。
	funnelMaxStepSpans = 500_000
	// funnelSampleLimit 是每一步返回多少条链路样本（右侧列表只列最近的这些）。
	funnelSampleLimit = 50
)

// funnelStepRequest 是 steps 参数里的一步（只有真正需要用户填的两个字段）。
type funnelStepRequest struct {
	Name   string `json:"name"`
	Filter string `json:"filter"`
}

// funnelStep 是校验通过后的一步：filter 已解析成 store.Filter，直接可查 span。
type funnelStep struct {
	Name   string
	Filter string
	Spec   store.Filter
}

// funnelStepResult 是响应里的一步。traces 是最新的 funnelSampleLimit 条样本，
// 与 GET /api/v1/traces 的 traces[] 同源（同一个 model.TraceSummary），页面复用同一个渲染器。
type funnelStepResult struct {
	Name       string               `json:"name"`
	Filter     string               `json:"filter"`
	Count      int                  `json:"count"`
	Conversion float64              `json:"conversion"` // count / count[0]，保留 3 位
	Traces     []model.TraceSummary `json:"traces"`
}

type funnelResponse struct {
	Steps []funnelStepResult `json:"steps"`
	Total int                `json:"total"` // 第一步的 count：进入漏斗的链路数
}

// handleTraceFunnel 处理 GET /api/v1/traces/funnel?from=&to=&steps=<json>。
func (s *Server) handleTraceFunnel(w http.ResponseWriter, r *http.Request) {
	from, to, err := parseRange(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest, "时间范围不合法：from 必须早于 to（可用毫秒时间戳、RFC3339，from 还支持 3h/7d 这类相对窗口）")
		return
	}
	steps, err := parseFunnelSteps(r.URL.Query().Get("steps"), from, to)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	resp, err := s.buildFunnel(r.Context(), from, to, steps)
	if err != nil {
		// 命中过多 / step 太细是调用方该改请求（400），其余是存储故障（500）。
		writeTracesErr(w, err)
		return
	}
	writeJSON(w, http.StatusOK, resp)
}

// parseFunnelSteps 校验并解析 steps 参数。所有失败都是「改请求就能解决」的 400 中文原因。
func parseFunnelSteps(raw string, from, to int64) ([]funnelStep, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return nil, fmt.Errorf("缺少 steps 参数：需要 %d..%d 步的 JSON 数组，例如 "+
			`[{"name":"入口","filter":"service:api-gateway"},{"name":"调支付","filter":"service:payment-service"}]`,
			funnelMinSteps, funnelMaxSteps)
	}
	var req []funnelStepRequest
	if err := json.Unmarshal([]byte(raw), &req); err != nil {
		return nil, fmt.Errorf("steps 不是合法的 JSON 数组：%v", err)
	}
	if len(req) < funnelMinSteps || len(req) > funnelMaxSteps {
		return nil, fmt.Errorf("steps 需要 %d..%d 步，收到 %d 步", funnelMinSteps, funnelMaxSteps, len(req))
	}
	out := make([]funnelStep, len(req))
	for i, st := range req {
		name := strings.TrimSpace(st.Name)
		if name == "" {
			name = fmt.Sprintf("第 %d 步", i+1)
		}
		f, err := parseFunnelFilter(st.Filter, from, to)
		if err != nil {
			return nil, fmt.Errorf("第 %d 步（%s）的 filter 不合法：%v", i+1, name, err)
		}
		out[i] = funnelStep{Name: name, Filter: strings.TrimSpace(st.Filter), Spec: f}
	}
	return out, nil
}

// parseFunnelFilter 把一步的 filter DSL 解析成 store.Filter（窗口继承漏斗窗口）。
//
// 先过 checkTraceFilterFields 再 Parse：query 解析器对未知字段会**静默降级成全文搜索**
// （foo:bar → name LIKE '%foo:bar%'），漏斗会给出一个看起来成功、实际是「名字里带
// foo:bar 的 span」的转化率。宁可 400 报「不支持按 foo 过滤」，也不发一个会骗人的查询。
func parseFunnelFilter(dsl string, from, to int64) (store.Filter, error) {
	base := store.Filter{FromMs: from, ToMs: to}
	dsl = strings.TrimSpace(dsl)
	if err := checkTraceFilterFields(dsl); err != nil {
		return base, err
	}
	f, err := query.Parse(dsl, base)
	if err != nil {
		return base, fmt.Errorf("不是合法的查询表达式：%v", err)
	}
	return f, nil
}

// buildFunnel 算出每一步的进入链路数与样本。
func (s *Server) buildFunnel(ctx context.Context, from, to int64, steps []funnelStep) (*funnelResponse, error) {
	total, err := s.countFunnelTraces(ctx, from, to)
	if err != nil {
		return nil, err
	}
	if total == 0 {
		return funnelResult(steps, make([]int, len(steps)), make([][]model.TraceSummary, len(steps))), nil
	}
	// 每一步命中的 trace_id 集合。count[i] 与样本都从这份集合 + 链路扫描推出来，
	// 因此「某步比上一步多」在实现上不可能出现（第 i 步只会统计已经通过第 i-1 步的链路）。
	matched := make([]map[string]struct{}, len(steps))
	for i := range steps {
		ids, err := s.scanFunnelStepTraces(ctx, steps[i])
		if err != nil {
			return nil, err
		}
		matched[i] = ids
	}
	counts := make([]int, len(steps))
	samples := make([][]model.TraceSummary, len(steps))
	for offset := 0; ; offset += funnelTracePageSize {
		f := store.Filter{
			FromMs: from, ToMs: to,
			Limit: funnelTracePageSize, Offset: offset,
			OrderBy: "start_ms", Desc: true, DescSet: true,
		}
		rows, windowTotal, err := s.st.ListTraces(ctx, f)
		if err != nil {
			return nil, err
		}
		for _, tr := range rows {
			depth := 0
			for depth < len(steps) {
				if _, ok := matched[depth][tr.TraceID]; !ok {
					break
				}
				depth++
			}
			for i := 0; i < depth; i++ {
				counts[i]++
				if len(samples[i]) < funnelSampleLimit {
					samples[i] = append(samples[i], tr)
				}
			}
		}
		if len(rows) < funnelTracePageSize || int64(offset)+int64(len(rows)) >= windowTotal {
			break
		}
	}
	return funnelResult(steps, counts, samples), nil
}

// countFunnelTraces 只取窗口内的链路总数（ListTraces 的 total 就来自 COUNT(*)），
// 用来在扫描 span 之前就把「窗口太大」挡掉。
func (s *Server) countFunnelTraces(ctx context.Context, from, to int64) (int64, error) {
	_, total, err := s.st.ListTraces(ctx, store.Filter{FromMs: from, ToMs: to, Limit: 1})
	if err != nil {
		return 0, err
	}
	if total > funnelMaxTraces {
		return 0, traceBadRequest("窗口内命中 %d 条链路，超过漏斗单次上限 %d：请缩小时间窗，或先按服务/状态过滤",
			total, funnelMaxTraces)
	}
	return total, nil
}

// scanFunnelStepTraces 返回「含有满足该步 filter 的 span」的 trace_id 集合。
func (s *Server) scanFunnelStepTraces(ctx context.Context, step funnelStep) (map[string]struct{}, error) {
	ids := make(map[string]struct{})
	for offset := 0; ; offset += funnelSpanPageSize {
		f := step.Spec
		f.Limit = funnelSpanPageSize
		f.Offset = offset
		spans, total, err := s.st.ListSpans(ctx, f)
		if err != nil {
			return nil, err
		}
		if offset == 0 && total > funnelMaxStepSpans {
			return nil, traceBadRequest("第「%s」步（%s）在窗口内命中 %d 个 span，超过单步上限 %d：请缩小时间窗或给这一步加更精确的 filter",
				step.Name, step.Filter, total, funnelMaxStepSpans)
		}
		for _, sp := range spans {
			ids[sp.TraceID] = struct{}{}
		}
		if len(spans) < funnelSpanPageSize || int64(offset)+int64(len(spans)) >= total {
			break
		}
	}
	return ids, nil
}

// funnelResult 组装响应：conversion 一律 count[i]/count[0]（保留 3 位），
// count[0] 为 0 时给 0 而不是 NaN —— 前端拿到 null/NaN 会画出一根 100% 的假柱子。
func funnelResult(steps []funnelStep, counts []int, samples [][]model.TraceSummary) *funnelResponse {
	total := counts[0]
	out := funnelResponse{Steps: make([]funnelStepResult, len(steps)), Total: total}
	for i, st := range steps {
		conv := 0.0
		if total > 0 {
			conv = funnelRound3(float64(counts[i]) / float64(total))
		}
		traces := samples[i]
		if traces == nil {
			traces = []model.TraceSummary{}
		}
		out.Steps[i] = funnelStepResult{
			Name:       st.Name,
			Filter:     st.Filter,
			Count:      counts[i],
			Conversion: conv,
			Traces:     traces,
		}
	}
	return &out
}

// funnelRound3 把比值保留 3 位小数（0.666666… → 0.667，对应页面上的 66.7%）。
func funnelRound3(v float64) float64 { return math.Round(v*1000) / 1000 }
