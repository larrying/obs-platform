package api

import (
	"context"
	"encoding/json"
	"fmt"
	"math"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// experimentPassThreshold is the per-score pass bar. control.go's runExperiment
// hard-codes the same 0.7 when it rolls up per-evaluator pass rates, so the run
// level pass_rate here and the evaluator table on the detail page agree.
const experimentPassThreshold = 0.7

// maxCompareExperiments caps the comparison: more columns than this cannot be
// read in one table anyway, and each id costs one results decode + one trace read.
const maxCompareExperiments = 4

// experimentResults mirrors the JSON runExperiment stores in Experiment.Results.
type experimentResults struct {
	Items      int `json:"items"`
	Evaluators []struct {
		Name     string  `json:"name"`
		Count    int     `json:"count"`
		Passed   int     `json:"passed"`
		PassRate float64 `json:"pass_rate"`
	} `json:"evaluators"`
	Rows []struct {
		// ItemID 是 Results 里唯一能把一条结果对回数据集条目的钥匙（input/expected
		// 存在条目里，不在 Results 里），对比表按它把左右两侧的同一道题对齐。
		ItemID  string             `json:"item_id"`
		TraceID string             `json:"trace_id"`
		Service string             `json:"service"`
		Status  string             `json:"status"`
		Scores  map[string]float64 `json:"scores"`
	} `json:"rows"`
}

// experimentSummary is one column of the comparison table.
type experimentSummary struct {
	Items    int     `json:"items"`
	PassRate float64 `json:"pass_rate"`
	AvgScore float64 `json:"avg_score"`
	P95Ms    int64   `json:"p95_ms"`
	CostUSD  float64 `json:"cost_usd"`
	Tokens   int64   `json:"tokens"`
}

// experimentCompareRow 是逐条结果的一个单元格。缺的字段是 null 而不是 0/空串：
// 「没跑到」和「0 分」、「没有输出」和「输出是空字符串」在对比页上必须是两件事。
//
// Latency / Cost 来自回放的那条历史链路（实验不重新调模型，跑的是存下来的输出），
// 所以它们是链路的耗时与成本，不是本次实验的开销。
type experimentCompareRow struct {
	ItemID   string   `json:"item_id"`
	TraceID  string   `json:"trace_id,omitempty"`
	Input    *string  `json:"input"`
	Expected *string  `json:"expected"`
	Output   *string  `json:"output"`
	Score    *float64 `json:"score"`
	Latency  *float64 `json:"latency"`
	Cost     *float64 `json:"cost"`
}

// experimentAggregate 是逐条口径的聚合（对比页顶部的 KPI 用它），算法见
// compareRowsOf：一条的分数是它各评估器分数的均值，≥ experimentPassThreshold 记通过。
// 它和 Summary 不是同一口径：Summary 按「评估器 × 条」聚合（实验详情页的指标表在用），
// 两者刻意并存而不是合并成一个数，否则页面上的 KPI 会和详情页的通过率悄悄对不上。
type experimentAggregate struct {
	Rows       int      `json:"rows"`
	AvgScore   *float64 `json:"avg_score"`
	PassRate   *float64 `json:"pass_rate"`
	AvgLatency *float64 `json:"avg_latency"`
	TotalCost  *float64 `json:"total_cost"`
}

type experimentCompareRun struct {
	ID        string                 `json:"id"`
	Name      string                 `json:"name"`
	DatasetID string                 `json:"dataset_id"`
	CreatedMs int64                  `json:"created_ms"`
	Status    string                 `json:"status"`
	Summary   experimentSummary      `json:"summary"`
	Rows      []experimentCompareRow `json:"rows"`
	Agg       experimentAggregate    `json:"agg"`
}

// handleExperimentsCompare implements
// GET /api/v1/experiments/compare?ids=exp_a,exp_b.
//
// 缺失的 id 不编造数据：它们从 runs 里跳过，同时列在 missing 里，页面可以提示
// “某个实验已被删除”，而不是渲染一列 0。
func (s *Server) handleExperimentsCompare(w http.ResponseWriter, r *http.Request) {
	ids, err := parseCompareIDs(r.URL.Query().Get("ids"))
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	runs := make([]experimentCompareRun, 0, len(ids))
	missing := make([]string, 0)
	for _, id := range ids {
		e, err := s.ctl.GetExperiment(r.Context(), id)
		if err != nil || e == nil {
			missing = append(missing, id)
			continue
		}
		runs = append(runs, s.compareRunOf(r.Context(), *e))
	}
	writeJSON(w, 200, map[string]any{
		"runs":      runs,
		"missing":   missing,
		"threshold": experimentPassThreshold,
	})
}

func parseCompareIDs(raw string) ([]string, error) {
	var out []string
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		id := strings.TrimSpace(part)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("ids 必填：/api/v1/experiments/compare?ids=exp_a,exp_b")
	}
	if len(out) > maxCompareExperiments {
		return nil, fmt.Errorf("ids 最多 %d 个", maxCompareExperiments)
	}
	return out, nil
}

// compareRunOf 把一条实验摊成对比页要的三块：老口径的 summary、逐条的 rows、
// 逐条口径的 agg。链路只读一次（Preview 打开，逐条要输出），三条数据同源。
func (s *Server) compareRunOf(ctx context.Context, e control.Experiment) experimentCompareRun {
	var res experimentResults
	if len(e.Results) > 0 {
		_ = json.Unmarshal(e.Results, &res)
	}
	traces := s.experimentTraces(ctx, experimentResultTraceIDs(res))
	rows, agg := s.compareRowsOf(ctx, e, res, traces)
	return experimentCompareRun{
		ID: e.ID, Name: e.Name, DatasetID: e.DatasetID,
		CreatedMs: e.CreatedMs, Status: e.Status,
		Summary: compareSummaryOf(res, traces), Rows: rows, Agg: agg,
	}
}

// compareSummaryOf derives the summary from what the run stored. Scores come
// from Results (rows[].scores); latency / cost / tokens are not in Results, so
// they come from the trace rows the experiment replayed.
func compareSummaryOf(res experimentResults, traces map[string]model.TraceSummary) experimentSummary {
	out := experimentSummary{Items: res.Items}
	if out.Items == 0 {
		out.Items = len(res.Rows)
	}
	scores := make([]float64, 0, len(res.Rows)*4)
	passed := 0
	for _, row := range res.Rows {
		for _, sc := range row.Scores {
			scores = append(scores, sc)
			if sc >= experimentPassThreshold {
				passed++
			}
		}
	}
	if len(scores) > 0 {
		sum := 0.0
		for _, v := range scores {
			sum += v
		}
		out.PassRate = round2x(float64(passed) / float64(len(scores)))
		out.AvgScore = round2x(sum / float64(len(scores)))
	}
	durations := make([]int64, 0, len(traces))
	var cost float64
	var tokens int64
	for _, t := range traces {
		durations = append(durations, t.DurationMs)
		cost += t.CostUSD
		tokens += t.InputTokens + t.OutputTokens
	}
	out.P95Ms = p95Int64(durations)
	out.CostUSD = round6(cost)
	out.Tokens = tokens
	return out
}

// compareRowsOf 把逐条结果补成页面能直接对比的行：输入/期望来自数据集条目，
// 输出/耗时/成本来自回放的那条链路，分数取这条各评估器分数的均值。任何一环缺失
// 就是 null（不补 0）：一个用 0 分/0ms 占位的表格会让人得出相反结论。
//
// 聚合值按同一份逐条数据算，所以「KPI 上的平均分」永远等于表格里各条分数的均值；
// 只对“有值的行”求平均（缺耗时的行不把平均耗时拉低）。
func (s *Server) compareRowsOf(ctx context.Context, e control.Experiment, res experimentResults, traces map[string]model.TraceSummary) ([]experimentCompareRow, experimentAggregate) {
	items := map[string]control.DatasetItem{}
	if e.DatasetID != "" && s.ctl != nil {
		if list, err := s.ctl.DatasetItems(ctx, e.DatasetID); err == nil {
			for _, it := range list {
				items[it.ID] = it
			}
		}
	}
	rows := make([]experimentCompareRow, 0, len(res.Rows))
	var scoreSum, latencySum, costSum float64
	scored, passed, timed, costed := 0, 0, 0, 0
	for _, r := range res.Rows {
		row := experimentCompareRow{ItemID: r.ItemID, TraceID: r.TraceID}
		if it, ok := items[r.ItemID]; ok {
			row.Input = nonEmptyText(it.Input)
			row.Expected = nonEmptyText(it.Expected)
		}
		if t, ok := traces[r.TraceID]; ok {
			row.Output = nonEmptyText(t.PreviewOut)
			lat := float64(t.DurationMs)
			row.Latency = &lat
			cost := t.CostUSD
			row.Cost = &cost
			latencySum += lat
			timed++
			costSum += cost
			costed++
		}
		if len(r.Scores) > 0 {
			sum := 0.0
			for _, sc := range r.Scores {
				sum += sc
			}
			score := round2x(sum / float64(len(r.Scores)))
			row.Score = &score
			scoreSum += score
			scored++
			if score >= experimentPassThreshold {
				passed++
			}
		}
		rows = append(rows, row)
	}
	agg := experimentAggregate{Rows: len(rows)}
	if scored > 0 {
		avg := round2x(scoreSum / float64(scored))
		rate := round2x(float64(passed) / float64(scored))
		agg.AvgScore, agg.PassRate = &avg, &rate
	}
	if timed > 0 {
		v := round2x(latencySum / float64(timed))
		agg.AvgLatency = &v
	}
	if costed > 0 {
		v := round6(costSum)
		agg.TotalCost = &v
	}
	return rows, agg
}

// experimentTraces reads the replayed traces in one query, keyed by trace id. The
// window is opened to the full history because dataset traces are frozen from
// arbitrary windows; trace_ids is what narrows the scan. Preview is on because
// the comparison table shows the output each item produced.
func (s *Server) experimentTraces(ctx context.Context, ids []string) map[string]model.TraceSummary {
	if len(ids) == 0 || s.st == nil {
		return nil
	}
	f := store.Filter{TraceIDs: ids, FromMs: 1, ToMs: time.Now().UnixMilli(), Limit: len(ids), Preview: true}
	if f.Limit < 1 {
		f.Limit = 1
	}
	rows, _, err := s.st.ListTraces(ctx, f)
	if err != nil {
		return nil
	}
	out := make(map[string]model.TraceSummary, len(rows))
	for _, t := range rows {
		out[t.TraceID] = t
	}
	return out
}

// experimentResultTraceIDs 收集非空 trace_id（去重：IN 子句里重复的 id 只多花参数）。
func experimentResultTraceIDs(res experimentResults) []string {
	seen := make(map[string]bool, len(res.Rows))
	out := make([]string, 0, len(res.Rows))
	for _, r := range res.Rows {
		if r.TraceID == "" || seen[r.TraceID] {
			continue
		}
		seen[r.TraceID] = true
		out = append(out, r.TraceID)
	}
	return out
}

// nonEmptyText 把空文本转成 null：「这条没有期望输出」和「期望输出是空串」在对比表里
// 不该显示成同一个格子（前者能用 tooltip 说明缺失，后者就是空）。
func nonEmptyText(v string) *string {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	out := v
	return &out
}

func p95Int64(vals []int64) int64 {
	if len(vals) == 0 {
		return 0
	}
	sort.Slice(vals, func(i, j int) bool { return vals[i] < vals[j] })
	idx := int(math.Ceil(float64(len(vals))*0.95)) - 1
	if idx < 0 {
		idx = 0
	}
	if idx >= len(vals) {
		idx = len(vals) - 1
	}
	return vals[idx]
}
