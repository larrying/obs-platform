package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/eval"
	"github.com/obsplatform/obs/server/internal/store"
)

func (s *Server) handleEvaluationsPage(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	runs, err := s.st.EvalRuns(ctx, 30)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	stats, _ := s.st.EvalStats(ctx, time.Now().Add(-30*24*time.Hour).UnixMilli(), r.URL.Query().Get("system"))
	recent, _ := s.st.RecentScores(ctx, 30)
	if runs == nil {
		runs = []store.EvalRun{}
	}
	if stats == nil {
		stats = []store.EvalEvaluatorStat{}
	}
	if recent == nil {
		recent = []store.EvalScore{}
	}
	// Pass-rate trend over the page's window (bucketed), not the last N runs.
	f, _ := s.filter(r)
	step := int64(300_000)
	if f.ToMs-f.FromMs <= 3600_000 {
		step = 60_000
	}
	series, _ := s.st.EvalSeries(ctx, f.FromMs, f.ToMs, step)
	if series == nil {
		series = []store.EvalPoint{}
	}
	writeJSON(w, 200, map[string]any{
		"series":     series,
		"evaluators": s.evaluatorViews(ctx),
		"runs":       runs,
		"stats":      stats,
		"recent":     recent,
		"judge":      s.evalInfo(),
	})
}

// handleEvalSeries is the trend endpoint: pass rate per evaluator (or for the
// whole set), optionally split by an attribution column (model / prompt_version /
// app / system) so a regression can be pinned on "which model got worse"
// instead of on the global average. The series embedded in /evaluations could not
// be broken down and collapsed to a single point when scores shared a timestamp.
func (s *Server) handleEvalSeries(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	q := r.URL.Query()
	groupBy := q.Get("group_by")
	if groupBy == "" {
		groupBy = "evaluator"
	}
	// 白名单与列名映射都在 store.EvalGroupColumn：group_by 会被拼进 SQL 列名，
	// 不能在 handler 里另写一份判断。
	if _, ok := store.EvalGroupColumn(groupBy); !ok {
		writeErr(w, 400, "group_by 只能是 evaluator / all / model / prompt_version / app / system")
		return
	}
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	stepMs := int64(60_000)
	if v := q.Get("step_ms"); v != "" {
		n, err := strconv.ParseInt(v, 10, 64)
		if err != nil || n <= 0 {
			writeErr(w, 400, "step_ms 必须是毫秒正整数")
			return
		}
		stepMs = n
	}
	if stepMs < 60_000 {
		stepMs = 60_000
	}
	points, err := s.st.EvalSeriesByGroup(ctx, f.FromMs, f.ToMs, stepMs, groupBy)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if points == nil {
		points = []store.EvalGroupPoint{}
	}
	writeJSON(w, 200, map[string]any{"group_by": groupBy, "step_ms": stepMs, "points": points})
}

// evaluatorCatalog is what the worker actually runs (judge entries only when a
// model is configured), so the UI never lists an evaluator that can't produce.
func (s *Server) evaluatorCatalog() []eval.CatalogEntry {
	// 只有真的接上模型（judge 模式为 llm）时才列 judge 评估器
	judgeOn := false
	if s.eval != nil && s.eval.Enabled() {
		switch s.eval.Mode() {
		case "llm", "hybrid":
			judgeOn = true
		}
	}
	return eval.Snapshot(judgeOn)
}

func (s *Server) handleEvaluatorConfigs(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if r.Method == http.MethodPost {
		var body struct {
			Name      string      `json:"name"`
			Enabled   bool        `json:"enabled"`
			Threshold float64     `json:"threshold"`
			Scale     *scoreScale `json:"scale"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		name := strings.TrimSpace(body.Name)
		if name == "" {
			writeErr(w, 400, "name 必填")
			return
		}
		if body.Threshold <= 0 || body.Threshold > 1 {
			writeErr(w, 400, "threshold 必须在 (0,1] 之间")
			return
		}
		scales := s.evaluatorScales(ctx)
		if body.Scale != nil {
			sc := *body.Scale
			if err := normalizeScale(&sc); err != nil {
				writeErr(w, 400, err.Error())
				return
			}
			scales[name] = sc
		}
		eval.SetConfig(name, body.Enabled, body.Threshold)
		if s.ctl != nil {
			if err := s.ctl.SaveEvaluatorConfig(ctx, name, body.Enabled, body.Threshold); err != nil {
				writeErr(w, 500, err.Error())
				return
			}
			// scale 只在显式提交时写入：前端改开关/阈值也会带 scale，但老客户端不带，
			// 不能把已存的评分类型重置成默认值。
			if body.Scale != nil {
				if err := s.ctl.SetJSONSetting(ctx, control.SettingEvaluatorScales, scales); err != nil {
					writeErr(w, 500, err.Error())
					return
				}
			}
		}
		writeJSON(w, 200, map[string]any{"evaluators": s.evaluatorViews(ctx)})
		return
	}
	writeJSON(w, 200, map[string]any{"evaluators": s.evaluatorViews(ctx)})
}

// scoreScale tells the UI what a score means for one evaluator: a numeric range,
// a fixed category set, or a boolean. Langfuse calls this a score config; it sits
// next to the evaluator config because both are edited on the same row.
type scoreScale struct {
	Kind       string   `json:"kind"` // numeric|categorical|boolean
	Min        *float64 `json:"min,omitempty"`
	Max        *float64 `json:"max,omitempty"`
	Categories []string `json:"categories,omitempty"`
}

// evaluatorView is the live catalog entry plus its score scale (the catalog type
// belongs to the worker and carries no scale).
type evaluatorView struct {
	eval.CatalogEntry
	Scale scoreScale `json:"scale"`
}

func ratio(v float64) *float64 { return &v }

// defaultScales: the rule evaluators emit 0/1 verdicts except latency, which is
// a normalised duration ratio — the UI needs that to pick the right control.
var defaultScales = map[string]scoreScale{
	"pii_leak":          {Kind: "boolean"},
	"tool_failure":      {Kind: "boolean"},
	"tool_args_invalid": {Kind: "boolean"},
	"empty_answer":      {Kind: "boolean"},
	"truncated":         {Kind: "boolean"},
	"latency":           {Kind: "numeric", Min: ratio(0), Max: ratio(1)},
}

func defaultScale(name string) scoreScale {
	if sc, ok := defaultScales[name]; ok {
		return sc
	}
	return scoreScale{Kind: "numeric", Min: ratio(0), Max: ratio(1)}
}

// evaluatorScales reads the persisted scales from the control plane, so a restart
// keeps the configuration (the evaluator_configs table has no scale column).
func (s *Server) evaluatorScales(ctx context.Context) map[string]scoreScale {
	out := map[string]scoreScale{}
	if s.ctl != nil {
		_, _ = s.ctl.GetJSONSetting(ctx, control.SettingEvaluatorScales, &out)
	}
	return out
}

// evaluatorViews is the catalog with each evaluator's live scale applied.
func (s *Server) evaluatorViews(ctx context.Context) []evaluatorView {
	persisted := s.evaluatorScales(ctx)
	cat := s.evaluatorCatalog()
	out := make([]evaluatorView, 0, len(cat))
	for _, e := range cat {
		sc, ok := persisted[e.Name]
		if !ok || sc.Kind == "" {
			sc = defaultScale(e.Name)
		}
		out = append(out, evaluatorView{CatalogEntry: e, Scale: sc})
	}
	return out
}

// normalizeScale validates one scale and drops the fields its kind cannot carry,
// so a categorical evaluator never comes back with a numeric range.
func normalizeScale(sc *scoreScale) error {
	switch sc.Kind {
	case "boolean":
		sc.Min, sc.Max, sc.Categories = nil, nil, nil
	case "categorical":
		cats := make([]string, 0, len(sc.Categories))
		for _, c := range sc.Categories {
			if c = strings.TrimSpace(c); c != "" {
				cats = append(cats, c)
			}
		}
		if len(cats) == 0 {
			return fmt.Errorf("scale.kind=categorical 时必须给出非空的 categories")
		}
		sc.Categories, sc.Min, sc.Max = cats, nil, nil
	case "numeric":
		if sc.Min == nil {
			sc.Min = ratio(0)
		}
		if sc.Max == nil {
			sc.Max = ratio(1)
		}
		if *sc.Max <= *sc.Min {
			return fmt.Errorf("scale 的 max 必须大于 min")
		}
		sc.Categories = nil
	default:
		return fmt.Errorf("scale.kind 只能是 numeric / categorical / boolean")
	}
	return nil
}

func (s *Server) evalInfo() map[string]any {
	info := map[string]any{"mode": "rules-only", "enabled": false}
	if s.eval == nil {
		return info
	}
	return map[string]any{
		"enabled":  s.eval.Enabled(),
		"mode":     s.eval.Mode(),
		"model":    s.eval.Model(),
		"base_url": s.eval.BaseURL(),
	}
}

func (s *Server) handleEvalRun(w http.ResponseWriter, r *http.Request) {
	if s.eval == nil {
		writeErr(w, 503, "evaluation worker not running")
		return
	}
	// 接受 {"evaluator":"quality","from":"6h","limit":20}；不指定就用默认
	var body struct {
		Evaluator string `json:"evaluator"`
		From      string `json:"from"`
		Limit     int    `json:"limit"`
	}
	_ = json.NewDecoder(io.LimitReader(r.Body, 1<<16)).Decode(&body)
	n := 10
	if body.Limit > 0 && body.Limit <= 50 {
		n = body.Limit
	}
	if v := r.URL.Query().Get("limit"); v != "" {
		if x, err := strconv.Atoi(v); err == nil && x > 0 && x <= 50 {
			n = x
		}
	}
	ctx, cancel := context.WithTimeout(r.Context(), 60*time.Second)
	defer cancel()
	sum := s.eval.RunOnceLimit(ctx, n)
	writeJSON(w, 200, map[string]any{"sum": sum, "evaluator": body.Evaluator, "from": body.From, "limit": n})
}

func (s *Server) handleTraceEvals(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	scores, err := s.st.ScoresForTrace(r.Context(), id)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if scores == nil {
		scores = []store.EvalScore{}
	}
	writeJSON(w, 200, map[string]any{"trace_id": id, "scores": scores})
}

var _ = eval.Config{}

// handleEvalScores lists failing (or all) scores for one evaluator so the
// evaluation page can drill into concrete traces instead of a bare percentage.
func (s *Server) handleEvalScores(w http.ResponseWriter, r *http.Request) {
	ev := r.URL.Query().Get("evaluator")
	failed := r.URL.Query().Get("failed") == "1"
	limit := 100
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 && n <= 500 {
			limit = n
		}
	}
	f, ferr := s.filter(r)
	var fromMs, toMs int64
	if ferr == nil {
		fromMs, toMs = f.FromMs, f.ToMs
	}
	scores, err := s.st.EvalScores(r.Context(), ev, failed, fromMs, toMs, limit, r.URL.Query().Get("app"), r.URL.Query().Get("system"))
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if scores == nil {
		scores = []store.EvalScore{}
	}
	total, _ := s.st.EvalScoresCount(r.Context(), fromMs, toMs, r.URL.Query().Get("app"), r.URL.Query().Get("system"))
	writeJSON(w, 200, map[string]any{"scores": scores, "total": total, "evaluator": ev, "failed_only": failed})
}
