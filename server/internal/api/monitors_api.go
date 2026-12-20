package api

import (
	"context"
	"fmt"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/eval"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 监控器（A11）：一个端点、两种语义（用 kind 区分，接口路径不变）：
//
//	kind=eval_schedule（默认）——「筛选条件 + 评估器集合」，对新链路批量跑评估。
//	kind=metric       ——「视图 + 筛选 + 指标 + 阈值」，算一个聚合值并与阈值比。
//
// 前者是「评估计划」，后者才是真正的指标监控。存储走控制面 JSON setting
// （不建表、不改 schema）：
//
//	obs_monitors = [ {id,kind,name,query,every_minutes,evaluators,...}, ... ]
//
// 平台自己不在 handler 里起常驻 goroutine：定时触发由外部 cron 调
// POST /api/v1/monitors/{id}/run（例如 `*/15 * * * * curl -fsS -X POST
// localhost:18700/api/v1/monitors/<id>/run`）。handler 只做一次性、有上限的执行：
// 「多久跑一次」只是一份配置，进程重启不会改变调度，也不需要常驻 goroutine。
const settingMonitors = "obs_monitors"

// 监控器的两种语义：eval_schedule 是历史行为，metric 是新增的指标阈值监控。
const (
	monitorKindEvalSchedule = "eval_schedule"
	monitorKindMetric       = "metric"
)

// 单次 /run 的预算：候选池 200 条、最多评估 50 条。
// 规则评估器是内存计算，50 条 GetTrace + 评分在秒级完成；不设上限时一个宽窗口
// 查询会把请求拖到浏览器超时。候选池比 50 大是因为池里多数链路可能已被评估过。
const (
	monitorPoolLimit   = 200
	monitorRunLimit    = 50
	monitorEvalTimeout = 60 * time.Second
)

// monitorLastResult 是最近一次 /run 的摘要，随监控器一起存进 setting（重启后还在）。
type monitorLastResult struct {
	Matched int `json:"matched"` // 过滤条件匹配到的链路数（含已评分被跳过的）
	N       int `json:"n"`       // 本轮实际评估的链路数
	Scored  int `json:"scored"`  // 写入的评分条数（一条链路 × 多个评估器）
	Errors  int `json:"errors"`  // 失败次数（取链路失败 / 评估器报错）
}

// monitorHistoryPoint 是一次运行的快照，用于列表里的趋势预览（Langfuse monitor 的
// 图表历史等价能力：最近 50 次的值/严重度/匹配数，重启后仍保留在 setting 里）。
type monitorHistoryPoint struct {
	TsMs     int64    `json:"ts_ms"`
	Value    *float64 `json:"value,omitempty"`
	Severity string   `json:"severity,omitempty"` // ok|warning|alert（metrics）
	Matched  int      `json:"matched,omitempty"`
	N        int      `json:"n,omitempty"`
	Scored   int      `json:"scored,omitempty"`
	Errors   int      `json:"errors,omitempty"`
	NoData   bool     `json:"no_data,omitempty"`
}

const monitorHistoryLimit = 50

type monitor struct {
	ID   string `json:"id"`
	Kind string `json:"kind"` // eval_schedule | metric
	Name string `json:"name"`

	// 评估计划（kind=eval_schedule）
	Query        string   `json:"query,omitempty"`
	EveryMinutes int      `json:"every_minutes,omitempty"`
	Evaluators   []string `json:"evaluators,omitempty"`

	// 指标监控（kind=metric）
	View string `json:"view,omitempty"` // traces | spans
	// 评分类指标（metric=score_avg / score_pass_rate）只看这个评估器的分；空=所有评估器
	Evaluator        string   `json:"evaluator,omitempty"`
	Metric           string   `json:"metric,omitempty"`
	WindowMinutes    int      `json:"window_minutes,omitempty"`
	AlertThreshold   *float64 `json:"alert_threshold,omitempty"`
	WarningThreshold *float64 `json:"warning_threshold,omitempty"`
	Comparator       string   `json:"comparator,omitempty"`

	Enabled    bool               `json:"enabled"`
	LastRunMs  int64              `json:"last_run_ms"`
	LastResult *monitorLastResult `json:"last_result,omitempty"`
	// 指标监控的最近一次结论：列表行直接显示值与严重度颜色。
	LastValue      *float64 `json:"last_value,omitempty"`
	LastSeverity   string   `json:"last_severity,omitempty"` // ok|warning|alert
	AlertStartedMs int64    `json:"alert_started_ms,omitempty"`
	// History 最近 50 次运行（时间倒序），供监控器趋势图/历史表使用。
	History []monitorHistoryPoint `json:"history,omitempty"`
}

func appendMonitorHistory(history []monitorHistoryPoint, p monitorHistoryPoint) []monitorHistoryPoint {
	history = append(history, p)
	if len(history) > monitorHistoryLimit {
		history = history[len(history)-monitorHistoryLimit:]
	}
	return history
}

// GET    /api/v1/monitors
// POST   /api/v1/monitors  {kind?,name,query,every_minutes,evaluators,enabled,id?}
//
//	{kind:"metric",name,view,filter,metric,window_minutes,
//	 alert_threshold,warning_threshold?,comparator,enabled}
//
// DELETE /api/v1/monitors?id=
//
// POST 是整体替换而不是局部补丁：字段缺失按默认值落库（enabled=true、
// every_minutes=5、evaluators=当前启用的全部），同名或同 id 则更新那一条。
func (s *Server) handleMonitors(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "control plane unavailable")
		return
	}
	switch r.Method {
	case http.MethodGet:
		list := s.loadMonitors(r)
		writeJSON(w, http.StatusOK, map[string]any{"monitors": list, "total": len(list)})
	case http.MethodPost:
		var body struct {
			ID   string `json:"id"`
			Kind string `json:"kind"`
			Name string `json:"name"`

			Query        string   `json:"query"`
			Filter       string   `json:"filter"` // metric 监控的 DSL 字段名（与 query 同义）
			EveryMinutes int      `json:"every_minutes"`
			Evaluators   []string `json:"evaluators"`

			View             string   `json:"view"`
			Metric           string   `json:"metric"`
			Evaluator        string   `json:"evaluator"`
			WindowMinutes    int      `json:"window_minutes"`
			AlertThreshold   *float64 `json:"alert_threshold"`
			WarningThreshold *float64 `json:"warning_threshold"`
			Comparator       string   `json:"comparator"`

			Enabled *bool `json:"enabled"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid body: "+err.Error())
			return
		}
		body.ID = strings.TrimSpace(body.ID)
		body.Name = strings.TrimSpace(body.Name)
		body.Query = strings.TrimSpace(body.Query)
		if body.Query == "" {
			// 指标监控按指标语义叫 filter，入库仍用 query：一个字段一种存法。
			body.Query = strings.TrimSpace(body.Filter)
		}
		if body.Name == "" {
			writeErr(w, http.StatusBadRequest, "name 不能为空")
			return
		}
		list := s.loadMonitors(r)
		idx := -1
		for i := range list {
			if (body.ID != "" && list[i].ID == body.ID) || list[i].Name == body.Name {
				idx = i
				break
			}
		}
		// kind 推断顺序：显式指定 > 沿用已有那条 > 带 metric 字段即指标监控 > 评估计划。
		// 最后一档保证老客户端（不带 kind 的 POST）行为完全不变。
		kind := strings.TrimSpace(body.Kind)
		if kind == "" {
			switch {
			case idx >= 0 && list[idx].Kind != "":
				kind = list[idx].Kind
			case strings.TrimSpace(body.Metric) != "":
				kind = monitorKindMetric
			default:
				kind = monitorKindEvalSchedule
			}
		}
		if kind != monitorKindEvalSchedule && kind != monitorKindMetric {
			writeErr(w, http.StatusBadRequest, "kind 只能是 eval_schedule（评估计划）/ metric（指标监控）")
			return
		}
		if idx >= 0 && list[idx].Kind != "" && list[idx].Kind != kind {
			writeErr(w, http.StatusConflict, "监控器「"+list[idx].Name+"」的类型已是 "+list[idx].Kind+"，创建后不可修改；请新建一个")
			return
		}
		// query 用同一套 DSL 解析器校验：写错到运行时才暴露的话，用户看到的是
		// “监控器一条都没评”，而不是保存时一句 400。
		if body.Query != "" {
			if _, err := s.filter(monitorRequest(r.Context(), monitor{Query: body.Query}, 60)); err != nil {
				writeErr(w, http.StatusBadRequest, "query 解析失败："+err.Error())
				return
			}
		}
		m := monitor{ID: body.ID, Kind: kind, Name: body.Name, Query: body.Query, Enabled: true}
		if body.Enabled != nil {
			m.Enabled = *body.Enabled
		}
		if kind == monitorKindMetric {
			m.Evaluator = strings.TrimSpace(body.Evaluator)
			if err := normalizeMetricMonitor(&m, body.View, body.Metric, body.WindowMinutes,
				body.AlertThreshold, body.WarningThreshold, body.Comparator); err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
		} else {
			if body.EveryMinutes == 0 {
				body.EveryMinutes = 5 // 不写就取最小值；1~4 分钟属于非法配置
			}
			if body.EveryMinutes < 5 {
				writeErr(w, http.StatusBadRequest, "every_minutes 必须 ≥ 5 分钟")
				return
			}
			if body.EveryMinutes > 24*60 {
				writeErr(w, http.StatusBadRequest, "every_minutes 不能超过 1440（一天）")
				return
			}
			evs, err := normalizeMonitorEvaluators(body.Evaluators)
			if err != nil {
				writeErr(w, http.StatusBadRequest, err.Error())
				return
			}
			m.EveryMinutes, m.Evaluators = body.EveryMinutes, evs
		}
		if idx >= 0 {
			// 幂等更新：重复 POST 不能堆出一串同名监控器，也不能丢掉历史结果
			prev := list[idx]
			m.ID = prev.ID
			m.LastRunMs = prev.LastRunMs
			m.LastResult = prev.LastResult
			m.LastValue = prev.LastValue
			m.LastSeverity = prev.LastSeverity
			m.AlertStartedMs = prev.AlertStartedMs
			m.History = prev.History
			list[idx] = m
		} else {
			if m.ID == "" {
				m.ID = newMonitorID()
			}
			list = append(list, m)
		}
		if err := s.saveMonitors(r.Context(), list); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"monitor": m, "total": len(list)})
	case http.MethodDelete:
		id := strings.TrimSpace(r.URL.Query().Get("id"))
		if id == "" {
			writeErr(w, http.StatusBadRequest, "id 不能为空")
			return
		}
		list := s.loadMonitors(r)
		out := make([]monitor, 0, len(list))
		found := false
		for _, m := range list {
			if m.ID == id {
				found = true
				continue
			}
			out = append(out, m)
		}
		if !found {
			writeErr(w, http.StatusNotFound, "monitor not found: "+id)
			return
		}
		if err := s.saveMonitors(r.Context(), out); err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"deleted": id, "total": len(out)})
	default:
		writeErr(w, http.StatusMethodNotAllowed, "method not allowed")
	}
}

// POST /api/v1/monitors/{id}/run[?since_minutes=60]
// 立刻跑一轮：对「过去 since_minutes 内、还没被这些评估器打过分、匹配 query」
// 的链路评估，最多 50 条，结果与耗时回写监控器。
func (s *Server) handleMonitorRun(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "control plane unavailable")
		return
	}
	id := strings.TrimSpace(r.PathValue("id"))
	if id == "" {
		writeErr(w, http.StatusBadRequest, "id 不能为空")
		return
	}
	list := s.loadMonitors(r)
	idx := -1
	for i := range list {
		if list[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		writeErr(w, http.StatusNotFound, "monitor not found: "+id)
		return
	}
	if list[idx].Kind == monitorKindMetric {
		start := time.Now()
		res, messages := s.runMetricMonitor(r.Context(), &list[idx], time.Now().UnixMilli())
		took := time.Since(start).Milliseconds()
		list[idx].LastRunMs = time.Now().UnixMilli()
		if res.HasData {
			// 没数据时不覆盖上一轮的最近值/严重度：否则列表会显示一个假的“0 正常”。
			list[idx].LastValue = &res.Value
			list[idx].LastSeverity = res.Severity
		}
		hp := monitorHistoryPoint{TsMs: list[idx].LastRunMs, Severity: res.Severity, NoData: !res.HasData}
		if res.HasData {
			v := res.Value
			hp.Value = &v
		}
		list[idx].History = appendMonitorHistory(list[idx].History, hp)
		if err := s.saveMonitors(r.Context(), list); err != nil {
			messages = append(messages, "保存监控器结果失败："+err.Error())
		}
		writeJSON(w, http.StatusOK, map[string]any{
			"monitor_id": id, "kind": monitorKindMetric, "view": list[idx].View, "metric": list[idx].Metric,
			"value": res.Value, "threshold": res.Threshold, "severity": res.Severity,
			"matched": res.Severity != metricSeverityOK, "no_data": !res.HasData,
			"took_ms": took, "messages": messages,
		})
		return
	}
	sinceMinutes := 60
	if v := r.URL.Query().Get("since_minutes"); v != "" {
		n, err := strconv.Atoi(v)
		if err != nil || n <= 0 || n > 24*60 {
			writeErr(w, http.StatusBadRequest, "since_minutes 必须是 1~1440 的整数（分钟）")
			return
		}
		sinceMinutes = n
	}
	start := time.Now()
	res, messages := s.runMonitor(r.Context(), list[idx], sinceMinutes)
	took := time.Since(start).Milliseconds()
	list[idx].LastRunMs = time.Now().UnixMilli()
	list[idx].LastResult = &res
	list[idx].History = appendMonitorHistory(list[idx].History, monitorHistoryPoint{
		TsMs: list[idx].LastRunMs, Matched: res.Matched, N: res.N, Scored: res.Scored, Errors: res.Errors,
	})
	if err := s.saveMonitors(r.Context(), list); err != nil {
		messages = append(messages, "保存监控器结果失败："+err.Error())
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"monitor_id": id, "matched": res.Matched, "n": res.N, "scored": res.Scored, "errors": res.Errors,
		"took_ms": took, "messages": messages,
	})
}

// runMonitor 是一轮「选链 → 评分 → 落库」。它不做任何权限/视角限制：监控器是
// 全局配置，按 cron 跑，没有当前用户。（需要按视角过滤时把它写进 monitor.query。）
func (s *Server) runMonitor(ctx context.Context, m monitor, sinceMinutes int) (monitorLastResult, []string) {
	res := monitorLastResult{}
	var messages []string
	addMsg := func(msg string) {
		if len(messages) < 5 {
			messages = append(messages, msg)
		}
	}

	f, err := s.filter(monitorRequest(ctx, m, sinceMinutes))
	if err != nil {
		addMsg("query 解析失败：" + err.Error())
		return res, messages
	}
	f.Preview = false // 评估不需要 prompt 摘要，省掉两条相关子查询
	f.Limit = monitorPoolLimit
	pool, _, err := s.st.ListTraces(ctx, f)
	if err != nil {
		addMsg("取候选链路失败：" + err.Error())
		return res, messages
	}
	if len(pool) == 0 {
		return res, messages
	}

	evs, evMsgs := s.monitorEvaluators(m.Evaluators)
	for _, msg := range evMsgs {
		addMsg(msg)
	}
	if len(evs) == 0 {
		return res, messages
	}

	// 候选池已评分情况一次性取回：按链路逐条查会产生 200 次查询。
	ids := make([]string, 0, len(pool))
	for _, tr := range pool {
		ids = append(ids, tr.TraceID)
	}
	existing, err := s.st.ScoresForTraces(ctx, ids)
	if err != nil {
		addMsg("读取已有评分失败：" + err.Error())
	}
	scoredBy := make(map[string]map[string]bool, len(existing))
	for _, sc := range existing {
		if scoredBy[sc.TraceID] == nil {
			scoredBy[sc.TraceID] = map[string]bool{}
		}
		scoredBy[sc.TraceID][sc.Evaluator] = true
	}

	runID := fmt.Sprintf("monitor:%s:%d", m.ID, time.Now().UnixMilli())
	// 评估用带截止时间的 ctx（LLM 评审器可能很慢），保存用外层 ctx：
	// 超时前已经算出来的评分必须落库，不能因为最后一秒超时全丢。
	evalCtx, cancel := context.WithTimeout(ctx, monitorEvalTimeout)
	defer cancel()

	res.Matched = len(pool)
	var scores []store.EvalScore
	for _, tr := range pool {
		if res.N >= monitorRunLimit {
			break
		}
		if evalCtx.Err() != nil {
			addMsg("评估超时（" + monitorEvalTimeout.String() + "），本轮只处理了部分链路")
			break
		}
		// 「未被这些评估器打过分」按评估器逐个判断：已经给过分的那个跳过，
		// 免得每轮 /run 重复写同一批分数，同时不牺牲“新加的评估器要回补历史”。
		pending := make([]eval.Evaluator, 0, len(evs))
		for _, ev := range evs {
			if !scoredBy[tr.TraceID][ev.Name()] {
				pending = append(pending, ev)
			}
		}
		if len(pending) == 0 {
			continue
		}
		detail, err := s.st.GetTrace(ctx, tr.Tenant, tr.TraceID)
		if err != nil {
			res.Errors++
			addMsg(tr.TraceID + ": " + err.Error())
			continue
		}
		res.N++
		for _, ev := range pending {
			if evalCtx.Err() != nil {
				break
			}
			sc, ok, err := scoreTrace(evalCtx, runID, ev, detail, tr)
			if err != nil {
				res.Errors++
				addMsg(ev.Name() + " " + tr.TraceID + ": " + err.Error())
				continue
			}
			if !ok {
				continue // 评估器对该链路不适用（例如没有工具调用）
			}
			scores = append(scores, sc)
			res.Scored++
		}
	}
	if len(scores) > 0 {
		if err := s.st.SaveEvalScores(ctx, scores); err != nil {
			res.Errors++
			res.Scored = 0
			addMsg("保存评分失败：" + err.Error())
		}
	}
	return res, messages
}

// scoreTrace 用一个评估器给一条链路打分，并补上归因字段（服务/agent/模型/
// prompt 版本）。口径与 eval worker 一致：没有归因列的评分在评估页上无法按
// 服务/模型切开，只能看总分。
func scoreTrace(ctx context.Context, runID string, ev eval.Evaluator, detail *model.TraceDetail, tr model.TraceSummary) (store.EvalScore, bool, error) {
	res, ok, err := ev.Evaluate(ctx, detail)
	if err != nil || !ok {
		return store.EvalScore{}, false, err
	}
	spanID := res.SpanID
	if spanID == "" {
		// 规则评估器只针对 trace 级；为让 UI 能做 span 级归属，落到“最可能的
		// 关注 span”（最后一个 llm span，否则根 span）。
		for i := len(detail.Spans) - 1; i >= 0; i-- {
			if detail.Spans[i].Kind == model.KindLLM {
				spanID = detail.Spans[i].SpanID
				break
			}
		}
	}
	if spanID == "" && len(detail.Spans) > 0 {
		spanID = detail.Spans[0].SpanID
	}
	var modelName, promptVer string
	for _, sp := range detail.Spans {
		if sp.SpanID == spanID {
			modelName, promptVer = sp.Model, sp.PromptVersion
			break
		}
	}
	return store.EvalScore{
		RunID: runID, TraceID: tr.TraceID, SpanID: spanID,
		Evaluator: res.Evaluator, Score: res.Score, Label: res.Label,
		Reasoning: res.Reasoning, Source: res.Source,
		TsMs:    time.Now().UnixMilli(),
		Service: tr.Service, Agent: tr.Agent, Model: modelName,
		PromptVersion: promptVer, Threshold: eval.Threshold(res.Evaluator),
		App: tr.App, Namespace: tr.Namespace,
	}, true, nil
}

// monitorEvaluators 按名字装配评估器实例。规则评估器随时可用；LLM 评审器
// （quality/hallucination）需要 eval.Judge —— 未配置时只返回一条可操作提示，
// 不用 500 打断整轮（其余评估器照常出分）。
func (s *Server) monitorEvaluators(names []string) ([]eval.Evaluator, []string) {
	byName := map[string]eval.Evaluator{}
	for _, ev := range eval.RuleEvaluators(s.cfg.Eval.SlowThresholdMs) {
		byName[ev.Name()] = ev
	}
	var messages []string
	needJudge := false
	for _, name := range names {
		if _, ok := byName[name]; !ok {
			needJudge = true
			break
		}
	}
	if needJudge {
		judgeCfg := eval.JudgeConfig{
			BaseURL: s.cfg.Eval.Judge.BaseURL, Model: s.cfg.Eval.Judge.Model,
			APIKey: s.cfg.Eval.Judge.APIKey, SessionID: s.cfg.Eval.Judge.SessionID,
			Timeout: s.cfg.Eval.Judge.Timeout, Mock: s.cfg.Eval.Judge.Mock,
		}
		if judgeCfg.Enabled() {
			judge := eval.NewJudge(judgeCfg)
			// 评审器的 token 是平台自己付的钱，记进 self-cost 台账（与 worker 一致）。
			judge.SetUsage(func(model string, tokensIn, tokensOut int64) {
				_ = s.st.RecordAITokenSpend(context.Background(), store.AITokenSpend{
					Caller: store.CallerEvalJudge, Model: model,
					TokensIn: tokensIn, TokensOut: tokensOut, TsMs: time.Now().UnixMilli(),
				})
			})
			for _, ev := range eval.LLMJudgeEvaluators(judge) {
				byName[ev.Name()] = ev
			}
		}
	}
	out := make([]eval.Evaluator, 0, len(names))
	for _, name := range names {
		ev, ok := byName[name]
		if !ok {
			messages = append(messages, name+"：LLM 评审器未启用（需配置 eval.judge 的 base_url/api_key），本轮跳过")
			continue
		}
		out = append(out, ev)
	}
	return out, messages
}

// normalizeMonitorEvaluators 校验评估器名（必须来自 eval.Catalog）并去重；
// 空列表取当前启用的全部。拼错的评估器只会让监控器静默地不评分，所以这里
// 直接 400 把可选值列出来。
func normalizeMonitorEvaluators(in []string) ([]string, error) {
	known := make(map[string]bool, len(eval.Catalog))
	var names []string
	for _, e := range eval.Catalog {
		known[e.Name] = true
		names = append(names, e.Name)
	}
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, name := range in {
		name = strings.TrimSpace(name)
		if name == "" {
			continue
		}
		if !known[name] {
			return nil, fmt.Errorf("未知评估器 %q（可选：%s）", name, strings.Join(names, ", "))
		}
		if seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	if len(out) == 0 {
		for _, e := range eval.Catalog {
			if eval.Enabled(e.Name) {
				out = append(out, e.Name)
			}
		}
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("没有可用的评估器：请先在评估页启用至少一个")
	}
	return out, nil
}

// monitorRequest 把监控器的 DSL + 时间窗塞进一个临时请求，复用 s.filter：
// 查询语言解析、窗口对齐、参数白名单都只有一份实现，监控器与列表页因此不会
// 对同一句 query 给出不同结果。
func monitorRequest(ctx context.Context, m monitor, sinceMinutes int) *http.Request {
	q := url.Values{}
	q.Set("from", strconv.Itoa(sinceMinutes)+"m")
	if qs := strings.TrimSpace(m.Query); qs != "" {
		q.Set("query", qs)
	}
	req := &http.Request{
		Method: http.MethodGet,
		URL:    &url.URL{Path: "/api/v1/monitors/run", RawQuery: q.Encode()},
	}
	return req.WithContext(ctx)
}

func newMonitorID() string {
	return "mon_" + strconv.FormatInt(time.Now().UnixNano(), 36)
}

// 指标监控的严重度。warning 是接近阈值、alert 是跨过阈值，ok 是正常。
const (
	metricSeverityOK      = "ok"
	metricSeverityWarning = "warning"
	metricSeverityAlert   = "alert"
)

// normalizeMetricMonitor 校验并补全指标监控字段。阈值必须显式给：默认值无从猜，
// 而 *float64 能区分“没给”和“给了 0”（error_rate > 0 是合法配置）。
func normalizeMetricMonitor(m *monitor, view, metric string, windowMinutes int, alert, warning *float64, comparator string) error {
	m.View = strings.TrimSpace(view)
	if m.View == "" {
		m.View = "traces"
	}
	if m.View != "traces" && m.View != "spans" {
		return fmt.Errorf("view 只能是 traces / spans")
	}
	m.Metric = strings.TrimSpace(metric)
	switch m.Metric {
	case "count", "error_rate", "p95_ms", "cost_usd", "score_avg", "score_pass_rate":
	default:
		return fmt.Errorf("metric 只能是 count / error_rate / p95_ms / cost_usd / score_avg / score_pass_rate")
	}
	if (m.Metric == "score_avg" || m.Metric == "score_pass_rate") && m.View != "traces" {
		return fmt.Errorf("评分类指标请用 view=traces（评分按链路归属，不按 span）")
	}
	if m.View == "spans" && m.Metric == "p95_ms" {
		// span 级 P95 没有现成聚合（Breakdown 只给每个分组自己的 P95，合成一个是错的），
		// 与其给个假数，不如在保存时就说清楚。
		return fmt.Errorf("view=spans 暂不支持 p95_ms（延迟请看链路口径 view=traces）")
	}
	if windowMinutes == 0 {
		windowMinutes = 15
	}
	if windowMinutes < 1 || windowMinutes > 24*60 {
		return fmt.Errorf("window_minutes 必须是 1~1440 的整数（分钟）")
	}
	m.WindowMinutes = windowMinutes
	if alert == nil {
		return fmt.Errorf("alert_threshold 必填：没有阈值就不知道何时该告")
	}
	m.Comparator = strings.TrimSpace(comparator)
	if m.Comparator == "" {
		m.Comparator = ">"
	}
	if m.Comparator != ">" && m.Comparator != "<" {
		return fmt.Errorf("comparator 只能是 > 或 <")
	}
	m.AlertThreshold, m.WarningThreshold = alert, warning
	if warning != nil {
		// 预警必须比告警先一步被跨过，否则“预警”永远不会出现。
		if m.Comparator == ">" && !(*warning < *alert) {
			return fmt.Errorf("comparator=> 时 warning_threshold 必须小于 alert_threshold")
		}
		if m.Comparator == "<" && !(*warning > *alert) {
			return fmt.Errorf("comparator=< 时 warning_threshold 必须大于 alert_threshold")
		}
	}
	return nil
}

// metricRunResult 是一轮指标监控的结论（也是 /run 的回包主体）。
// Threshold 是实际用于判定的那条线（ok/warning 时为预警线，alert 时为告警线）。
// HasData=false 表示窗口内一条数据也没有：调用方不能拿它当“指标为 0”。
type metricRunResult struct {
	Value     float64
	Threshold float64
	Severity  string
	HasData   bool
}

// runMetricMonitor 算一次指标、定严重度，越界则写进 alerts。写告警用的是规则
// 告警同一个落库路径（store.SaveAlert，alert.RuleID 用 monitor:<id> 前缀区分）——
// 这样监控器的告警会和指标规则告警一起出现在告警页/事件页，不需要第二张表。
func (s *Server) runMetricMonitor(ctx context.Context, m *monitor, nowMs int64) (metricRunResult, []string) {
	var messages []string
	addMsg := func(msg string) {
		if len(messages) < 5 {
			messages = append(messages, msg)
		}
	}
	res := metricRunResult{Severity: metricSeverityOK}
	if m.AlertThreshold != nil {
		res.Threshold = *m.AlertThreshold
	}
	value, hasData, err := s.monitorMetricValue(ctx, *m)
	if err != nil {
		addMsg("计算指标失败：" + err.Error())
		return res, messages
	}
	res.Value, res.HasData = value, hasData
	// 窗口内没数据不算越界：把“断流”当成 0 会静默漏报，干脆保持 ok 并在消息里说清。
	if !hasData {
		addMsg("窗口内没有数据，本轮不判定")
		return res, messages
	}
	switch {
	case compareMetric(value, m.Comparator, *m.AlertThreshold):
		res.Severity = metricSeverityAlert
	case m.WarningThreshold != nil && compareMetric(value, m.Comparator, *m.WarningThreshold):
		res.Severity = metricSeverityWarning
		res.Threshold = *m.WarningThreshold
	}
	alertID := monitorAlertID(m.ID)
	if res.Severity == metricSeverityOK {
		// 恢复正常：把之前开的告警关掉（UpdateAlertStatus 对不存在的 id 是空操作）。
		if m.AlertStartedMs > 0 {
			if err := s.st.UpdateAlertStatus(ctx, alertID, "closed"); err != nil {
				addMsg("关闭告警失败：" + err.Error())
			}
			m.AlertStartedMs = 0
		}
		return res, messages
	}
	// opened 区分“这一轮新开了告警”和“同一条告警被刷新值”：监控器的告警 id 是
	// 固定的一条行，自动化只应在告警诞生时触发一次。
	opened := m.AlertStartedMs == 0
	if opened {
		m.AlertStartedMs = nowMs
	}
	severity := "warning"
	if res.Severity == metricSeverityAlert {
		severity = "critical"
	}
	a := &store.Alert{
		ID: alertID, RuleID: "monitor:" + m.ID, RuleName: m.Name, Tenant: "default",
		Title:    fmt.Sprintf("%s · %s %s %s", m.Name, m.Metric, m.Comparator, formatMetricNum(res.Threshold)),
		Severity: severity, Status: "open",
		Message: fmt.Sprintf("当前值 %s，阈值 %s%s，窗口 %d 分钟（%s/%s）",
			formatMetricNum(value), m.Comparator, formatMetricNum(res.Threshold), m.WindowMinutes, m.View, m.Metric),
		Value: value, Threshold: res.Threshold, StartedMs: m.AlertStartedMs,
	}
	if err := s.st.SaveAlert(ctx, a); err != nil {
		addMsg("写告警失败：" + err.Error())
	} else if opened {
		s.dispatchAutomations(ctx, a) // 自动化触发点（非阻塞）：monitor 巡检不走 alert.Engine
	}
	return res, messages
}

// monitorAlertID 固定到每个监控器一条告警行：Store.SaveAlert 是 UPSERT（且不会把
// 已 ack/closed 的行重新拉回 open），同一件事不会每次 /run 都堆一条新告警。
func monitorAlertID(monitorID string) string {
	return "al_mon_" + monitorID
}

// compareMetric 与 alert 包的比较口径一致：v 与阈值按 comparator 比较。
func compareMetric(v float64, comparator string, threshold float64) bool {
	if comparator == "<" {
		return v < threshold
	}
	return v > threshold
}

// formatMetricNum 是告警文案里的数字格式：整数不带小数点，其余保留两位。
func formatMetricNum(v float64) string {
	if v == math.Trunc(v) && math.Abs(v) < 1e15 {
		return strconv.FormatFloat(v, 'f', 0, 64)
	}
	return strconv.FormatFloat(v, 'f', 2, 64)
}

// monitorMetricValue 用现有聚合算指标（不新建查询）：
//
//	view=traces → store.Overview（与概览页 / 告警引擎同一口径）
//	view=spans  → store.Breakdown(service) 求和（span 级 count/errors/cost）
//
// hasData=false 表示窗口内一条都没有，调用方必须把它和“指标为 0”区分开。
func (s *Server) monitorMetricValue(ctx context.Context, m monitor) (float64, bool, error) {
	window := m.WindowMinutes
	if window <= 0 {
		window = 15
	}
	now := nowMs()
	fromMs := now - int64(window)*60_000
	toMs := now
	f, err := s.filter(monitorRequest(ctx, monitor{Query: m.Query}, window))
	if err != nil {
		return 0, false, err
	}
	f.Preview = false
	// 评分类指标：不查 traces，直接汇总 eval_scores（口径见 store.ScoreAggregate）
	if m.Metric == "score_avg" || m.Metric == "score_pass_rate" {
		o, err := s.st.Overview(ctx, f)
		if err != nil {
			return 0, false, err
		}
		if o.Traces == 0 {
			return 0, false, nil
		}
		// 用类型断言拿聚合能力：store.Store 是公共接口，别的车道正在改它，
		// 这里不新增接口方法（避免跨车道冲突），SQLite 实现了就直接用。
		agg, ok := s.st.(interface {
			ScoreAggregate(context.Context, string, int64, int64, []string) (int64, float64, int64, error)
		})
		if !ok {
			return 0, false, fmt.Errorf("当前存储不支持评分聚合")
		}
		n, avg, passed, err := agg.ScoreAggregate(ctx, m.Evaluator, fromMs, toMs, nil)
		if err != nil {
			return 0, false, err
		}
		if n == 0 {
			return 0, false, nil
		}
		if m.Metric == "score_avg" {
			return avg, true, nil
		}
		return float64(passed) / float64(n) * 100, true, nil
	}
	if m.View == "spans" {
		rows, err := s.st.Breakdown(ctx, f, "service")
		if err != nil {
			return 0, false, err
		}
		var total, errs int64
		var cost float64
		for _, r := range rows {
			total += r.Count
			errs += r.Errors
			cost += r.CostUSD
		}
		switch m.Metric {
		case "count":
			return float64(total), total > 0, nil
		case "error_rate":
			if total == 0 {
				return 0, false, nil
			}
			return float64(errs) / float64(total) * 100, true, nil
		case "cost_usd":
			return cost, total > 0, nil
		}
		return 0, false, fmt.Errorf("view=spans 不支持 metric=%s", m.Metric)
	}
	o, err := s.st.Overview(ctx, f)
	if err != nil {
		return 0, false, err
	}
	switch m.Metric {
	case "count":
		return float64(o.Traces), o.Traces > 0, nil
	case "error_rate":
		if o.Traces == 0 {
			return 0, false, nil
		}
		return o.ErrorRate, true, nil
	case "p95_ms":
		return o.P95, o.Traces > 0, nil
	case "cost_usd":
		return o.CostUSD, o.Traces > 0, nil
	}
	return 0, false, fmt.Errorf("未知指标 %q", m.Metric)
}

func (s *Server) loadMonitors(r *http.Request) []monitor {
	list := []monitor{}
	if s.ctl == nil {
		return list
	}
	_, _ = s.ctl.GetJSONSetting(r.Context(), settingMonitors, &list)
	if list == nil {
		list = []monitor{}
	}
	for i := range list {
		if list[i].Kind == "" {
			// 这次改造前存的监控器都是评估计划：不写回默认值就会在列表里变成空 kind。
			list[i].Kind = monitorKindEvalSchedule
		}
	}
	return list
}

func (s *Server) saveMonitors(ctx context.Context, list []monitor) error {
	if list == nil {
		list = []monitor{}
	}
	return s.ctl.SetJSONSetting(ctx, settingMonitors, list)
}
