package api

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"strconv"
	"time"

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
		"evaluators": s.evaluatorCatalog(),
		"runs":       runs,
		"stats":      stats,
		"recent":     recent,
		"judge":      s.evalInfo(),
	})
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
	if r.Method == http.MethodPost {
		var body struct {
			Name      string  `json:"name"`
			Enabled   bool    `json:"enabled"`
			Threshold float64 `json:"threshold"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if body.Name == "" {
			writeErr(w, 400, "name is required")
			return
		}
		if body.Threshold <= 0 || body.Threshold > 1 {
			writeErr(w, 400, "threshold 必须在 (0,1] 之间")
			return
		}
		eval.SetConfig(body.Name, body.Enabled, body.Threshold)
		if s.ctl != nil {
			_ = s.ctl.SaveEvaluatorConfig(r.Context(), body.Name, body.Enabled, body.Threshold)
		}
		writeJSON(w, 200, map[string]any{"evaluators": s.evaluatorCatalog()})
		return
	}
	writeJSON(w, 200, map[string]any{"evaluators": s.evaluatorCatalog()})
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
