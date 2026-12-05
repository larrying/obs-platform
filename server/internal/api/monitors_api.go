package api

import (
	"context"
	"fmt"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/eval"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// 监控器（A11）：Langfuse monitors 的等价物 —— 一个「筛选条件 + 评估器集合」，
// 对新链路批量跑评估。存储走控制面 JSON setting（不建表、不改 schema）：
//
//	obs_monitors = [ {id,name,query,every_minutes,evaluators,enabled,last_run_ms,last_result}, ... ]
//
// 平台自己不在 handler 里起常驻 goroutine：定时触发由外部 cron 调
// POST /api/v1/monitors/{id}/run（例如 `*/15 * * * * curl -fsS -X POST
// localhost:18700/api/v1/monitors/<id>/run`）。handler 只做一次性、有上限的执行：
// 「多久跑一次」只是一份配置，进程重启不会改变调度，也不需要常驻 goroutine。
const settingMonitors = "obs_monitors"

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
	N      int `json:"n"`      // 本轮实际评估的链路数
	Scored int `json:"scored"` // 写入的评分条数（一条链路 × 多个评估器）
	Errors int `json:"errors"` // 失败次数（取链路失败 / 评估器报错）
}

type monitor struct {
	ID           string             `json:"id"`
	Name         string             `json:"name"`
	Query        string             `json:"query"`
	EveryMinutes int                `json:"every_minutes"`
	Evaluators   []string           `json:"evaluators"`
	Enabled      bool               `json:"enabled"`
	LastRunMs    int64              `json:"last_run_ms"`
	LastResult   *monitorLastResult `json:"last_result,omitempty"`
}

// GET    /api/v1/monitors
// POST   /api/v1/monitors  {name,query,every_minutes,evaluators,enabled,id?}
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
			ID           string   `json:"id"`
			Name         string   `json:"name"`
			Query        string   `json:"query"`
			EveryMinutes int      `json:"every_minutes"`
			Evaluators   []string `json:"evaluators"`
			Enabled      *bool    `json:"enabled"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, http.StatusBadRequest, "invalid body: "+err.Error())
			return
		}
		body.ID = strings.TrimSpace(body.ID)
		body.Name = strings.TrimSpace(body.Name)
		body.Query = strings.TrimSpace(body.Query)
		if body.Name == "" {
			writeErr(w, http.StatusBadRequest, "name 不能为空")
			return
		}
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
		// query 用同一套 DSL 解析器校验：写错到运行时才暴露的话，用户看到的是
		// “监控器一条都没评”，而不是保存时一句 400。
		if body.Query != "" {
			if _, err := s.filter(monitorRequest(r.Context(), monitor{Query: body.Query}, 60)); err != nil {
				writeErr(w, http.StatusBadRequest, "query 解析失败："+err.Error())
				return
			}
		}
		m := monitor{
			ID: body.ID, Name: body.Name, Query: body.Query,
			EveryMinutes: body.EveryMinutes, Evaluators: evs, Enabled: true,
		}
		if body.Enabled != nil {
			m.Enabled = *body.Enabled
		}
		list := s.loadMonitors(r)
		idx := -1
		for i := range list {
			if (m.ID != "" && list[i].ID == m.ID) || list[i].Name == m.Name {
				idx = i
				break
			}
		}
		if idx >= 0 {
			// 幂等更新：重复 POST 不能堆出一串同名监控器，也不能丢掉历史结果
			m.ID = list[idx].ID
			m.LastRunMs = list[idx].LastRunMs
			m.LastResult = list[idx].LastResult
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
		App: tr.App, System: tr.System,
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

func (s *Server) loadMonitors(r *http.Request) []monitor {
	list := []monitor{}
	if s.ctl == nil {
		return list
	}
	_, _ = s.ctl.GetJSONSetting(r.Context(), settingMonitors, &list)
	if list == nil {
		list = []monitor{}
	}
	return list
}

func (s *Server) saveMonitors(ctx context.Context, list []monitor) error {
	if list == nil {
		list = []monitor{}
	}
	return s.ctl.SetJSONSetting(ctx, settingMonitors, list)
}
