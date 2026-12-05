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

type experimentCompareRun struct {
	ID        string            `json:"id"`
	Name      string            `json:"name"`
	DatasetID string            `json:"dataset_id"`
	CreatedMs int64             `json:"created_ms"`
	Status    string            `json:"status"`
	Summary   experimentSummary `json:"summary"`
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
		runs = append(runs, experimentCompareRun{
			ID: e.ID, Name: e.Name, DatasetID: e.DatasetID,
			CreatedMs: e.CreatedMs, Status: e.Status,
			Summary: s.compareSummaryOf(r.Context(), *e),
		})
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

// compareSummaryOf derives the summary from what the run stored. Scores come
// from Results (rows[].scores); latency / cost / tokens are not in Results, so
// they are read back from the trace rows the experiment replayed.
func (s *Server) compareSummaryOf(ctx context.Context, e control.Experiment) experimentSummary {
	var res experimentResults
	if len(e.Results) > 0 {
		_ = json.Unmarshal(e.Results, &res)
	}
	out := experimentSummary{Items: res.Items}
	if out.Items == 0 {
		out.Items = len(res.Rows)
	}
	scores := make([]float64, 0, len(res.Rows)*4)
	traceIDs := make([]string, 0, len(res.Rows))
	passed := 0
	for _, row := range res.Rows {
		if row.TraceID != "" {
			traceIDs = append(traceIDs, row.TraceID)
		}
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
	durations, cost, tokens := s.experimentTraceStats(ctx, traceIDs)
	out.P95Ms = p95Int64(durations)
	out.CostUSD = round6(cost)
	out.Tokens = tokens
	return out
}

// experimentTraceStats reads the replayed traces in one query. The window is
// opened to the full history because dataset traces are frozen from arbitrary
// windows; trace_ids is what narrows the scan.
func (s *Server) experimentTraceStats(ctx context.Context, ids []string) ([]int64, float64, int64) {
	if len(ids) == 0 || s.st == nil {
		return nil, 0, 0
	}
	f := store.Filter{TraceIDs: ids, FromMs: 1, ToMs: time.Now().UnixMilli(), Limit: len(ids)}
	if f.Limit < 1 {
		f.Limit = 1
	}
	rows, _, err := s.st.ListTraces(ctx, f)
	if err != nil {
		return nil, 0, 0
	}
	durations := make([]int64, 0, len(rows))
	var cost float64
	var tokens int64
	for _, t := range rows {
		durations = append(durations, t.DurationMs)
		cost += t.CostUSD
		tokens += t.InputTokens + t.OutputTokens
	}
	return durations, cost, tokens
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
