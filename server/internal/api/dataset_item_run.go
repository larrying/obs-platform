package api

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/ai"
	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/eval"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 数据集条目「跑一次模型再评估」（P0-3 第 5 点）。
//
// 纯文本条目（CSV 导入）没有链路，规则评估器无从下手：先用 item.input 当
// user 消息真跑一次模型，把输出/耗时/成本存回条目，再用这份输出回放规则
// 评估器并把分数写进 eval_scores（trace_id 用合成 id `ds_<datasetId>_<itemId>`，
// source=dataset），于是「先跑模型再评估」也有可查的评分记录。
//
//	POST /api/v1/datasets/{id}/items/{itemId}/run

const (
	// 与 worker 的 run_id 区分开：同一张 eval_scores 表里要能一眼看出这条分
	// 是「数据集条目跑模型」产出的，不是定时任务跑的。
	datasetItemRunID = "dataset-item"
	datasetItemModel = "dataset"
)

func (s *Server) handleDatasetItemRun(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "control plane unavailable")
		return
	}
	dsID, itemID := r.PathValue("id"), r.PathValue("itemId")
	if _, err := s.ctl.GetDataset(r.Context(), dsID); err != nil {
		writeErr(w, http.StatusNotFound, "dataset not found")
		return
	}
	item, err := s.ctl.DatasetItemByID(r.Context(), dsID, itemID)
	if err != nil {
		writeErr(w, http.StatusNotFound, err.Error())
		return
	}
	// 来自链路的条目不需要（也不该）再跑一次模型：它的真实输出已经在链路里，
	// 实验直接重放规则评估器即可。跑模型只会得到一条和线上对不上的分数。
	if strings.TrimSpace(item.SourceTraceID) != "" {
		writeErr(w, http.StatusBadRequest, "该条目来自链路，直接重放评估即可（实验会回放它的真实输出），无需跑模型")
		return
	}
	if strings.TrimSpace(item.Input) == "" {
		writeErr(w, http.StatusBadRequest, "条目 input 为空：先补上输入再跑模型")
		return
	}
	if s.ai == nil || !s.cfg.AI.Enabled || strings.TrimSpace(s.cfg.AI.BaseURL) == "" ||
		strings.TrimSpace(s.cfg.AI.APIKey) == "" {
		writeErr(w, http.StatusServiceUnavailable,
			"模型未配置：纯文本条目需要先调用一次模型才能评估。请先在「AI 模型设置」填写服务地址、模型与 API Key，然后重试。")
		return
	}
	modelName := strings.TrimSpace(s.cfg.AI.Model)
	if modelName == "" {
		writeErr(w, http.StatusBadRequest, "模型名未填写：请先在「AI 模型设置」补上模型名称。")
		return
	}

	client := ai.New(ai.Config{
		BaseURL: s.cfg.AI.BaseURL, Model: modelName, APIKey: s.cfg.AI.APIKey,
		SessionID: s.cfg.AI.SessionID, Timeout: playgroundTimeout,
		MaxOutputTokens: playgroundDefaultMaxTokens, Temperature: playgroundDefaultTemp,
		ThinkingDisabled: s.cfg.AI.ThinkingDisabled,
	})
	ctx, cancel := context.WithTimeout(r.Context(), playgroundTimeout)
	defer cancel()
	start := time.Now()
	// input 整体就是 user 消息：条目测的是「这条样本从模型那儿该得到什么」，
	// 不塞 system 提示词，否则输出与线上对不上。
	res, err := client.CompleteWithToolsMax(ctx, []ai.Message{{Role: "user", Content: item.Input}}, nil, playgroundDefaultMaxTokens)
	latency := time.Since(start).Milliseconds()
	if err != nil {
		writeErr(w, http.StatusBadGateway, "模型调用失败："+redactSecret(err.Error(), s.cfg.AI.APIKey))
		return
	}
	var costUSD float64
	if s.costs != nil {
		costUSD = s.costs.Compute(res.Model, int64(res.PromptTok), int64(res.OutputTok))
	}
	item.LastOutput = res.Content
	item.LastRunMs = latency
	item.LastCostUSD = round6(costUSD)
	item.RunHistory = append([]control.DatasetItemRun{{
		TsMs: time.Now().UnixMilli(), Output: res.Content, Model: res.Model,
		LatencyMs: latency, CostUSD: round6(costUSD),
	}}, item.RunHistory...)
	if len(item.RunHistory) > 20 {
		item.RunHistory = item.RunHistory[:20]
	}
	// 先落库再评估：模型已经花过钱了，不能因为后面的评分环节出错把输出丢掉。
	saved, err := s.ctl.SaveDatasetItem(r.Context(), dsID, *item)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "模型已返回但回写条目失败："+err.Error())
		return
	}

	traceID := datasetItemTraceID(dsID, item.ID)
	detail := datasetItemTraceDetail(traceID, item, res, latency, s.cfg.AI.Model)
	scores, errs := s.datasetItemScores(r.Context(), traceID, detail)
	if len(scores) > 0 {
		if err := s.st.SaveEvalScores(r.Context(), scores); err != nil {
			writeErr(w, http.StatusInternalServerError, "模型已返回但写入评分失败："+err.Error())
			return
		}
	}
	type scoreView struct {
		Evaluator string  `json:"evaluator"`
		Score     float64 `json:"score"`
		Label     string  `json:"label"`
		Reasoning string  `json:"reasoning"`
	}
	view := make([]scoreView, 0, len(scores))
	for _, sc := range scores {
		view = append(view, scoreView{Evaluator: sc.Evaluator, Score: sc.Score, Label: sc.Label, Reasoning: sc.Reasoning})
	}
	warnings := []string{}
	if strings.TrimSpace(res.Content) == "" {
		warnings = append(warnings, "模型返回了空内容（可能 max_tokens 太小或被思考占用），评分参考价值有限")
	}
	warnings = append(warnings, errs...)
	writeJSON(w, http.StatusOK, map[string]any{
		"item": saved, "output": res.Content, "model": res.Model,
		"latency_ms": latency, "cost_usd": round6(costUSD),
		"trace_id": traceID, "scores": view, "warnings": warnings,
	})
}

// datasetItemTraceID 是纯文本条目的合成链路 id：条目没有真链路，但评分记录
// 必须有 trace_id 才能落到 eval_scores 并按链路回查。
func datasetItemTraceID(datasetID, itemID string) string {
	return "ds_" + datasetID + "_" + itemID
}

// datasetItemTraceDetail 把「条目 input + 模型输出」拼成一条最小链路，好让
// 现成的规则评估器（截断/空回答/PII/延迟）原样复用到纯文本条目上，而不是
// 为数据集再造一套评估逻辑。
func datasetItemTraceDetail(traceID string, item *control.DatasetItem, res *ai.Result, latencyMs int64, requestedModel string) *model.TraceDetail {
	now := time.Now().UnixMilli()
	modelName := res.Model
	if strings.TrimSpace(modelName) == "" {
		modelName = requestedModel
	}
	span := &model.Span{
		Tenant: "default", TraceID: traceID, SpanID: traceID + "-1",
		Name: "dataset-item", Kind: model.KindLLM,
		StartMs: now, EndMs: now + latencyMs, DurationMs: latencyMs,
		Status: model.StatusOK, Model: modelName,
		InputTokens: int64(res.PromptTok), OutputTokens: int64(res.OutputTok),
		FinishReason:  res.FinishReason,
		InputPreview:  item.Input,
		OutputPreview: res.Content,
		Attrs:         map[string]any{"obs.source": "dataset", "obs.dataset_item": item.ID},
	}
	return &model.TraceDetail{
		Summary: model.TraceSummary{
			Tenant: "default", TraceID: traceID, Name: "dataset-item",
			StartMs: now, EndMs: now + latencyMs, DurationMs: latencyMs,
			SpanCount: 1, InputTokens: int64(res.PromptTok), OutputTokens: int64(res.OutputTok),
			Status: model.StatusOK, Models: []string{modelName},
			PreviewIn: item.Input, PreviewOut: res.Content,
		},
		Spans: []*model.Span{span},
	}
}

// datasetItemScores 用规则评估器给这次输出打分，返回可直接写库的行。
// 阈值取评估器当前配置（与 worker / 人工评分同一条通过线）。
func (s *Server) datasetItemScores(ctx context.Context, traceID string, detail *model.TraceDetail) ([]store.EvalScore, []string) {
	thresholds := map[string]float64{}
	for _, e := range s.evaluatorCatalog() {
		thresholds[e.Name] = e.Threshold
	}
	now := time.Now().UnixMilli()
	var out []store.EvalScore
	var errs []string
	for _, ev := range eval.RuleEvaluators(3000) {
		res, ok, err := ev.Evaluate(ctx, detail)
		if err != nil {
			errs = append(errs, "评估器 "+ev.Name()+" 出错："+err.Error())
			continue
		}
		if !ok {
			continue // 该评估器不适用（例如没有工具调用）
		}
		th := thresholds[ev.Name()]
		if th <= 0 {
			th = eval.DefaultThresholds[ev.Name()]
		}
		out = append(out, store.EvalScore{
			RunID: datasetItemRunID, TraceID: traceID, SpanID: "",
			Evaluator: res.Evaluator, Score: res.Score, Label: res.Label,
			Reasoning: res.Reasoning, Source: datasetItemModel, TsMs: now, Threshold: th,
		})
	}
	return out, errs
}
