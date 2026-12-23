package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/eval"
	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"
)

func (s *Server) handleEvaluationsPage(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	runs, err := s.st.EvalRuns(ctx, 30)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	stats, _ := s.st.EvalStats(ctx, time.Now().Add(-30*24*time.Hour).UnixMilli(), r.URL.Query().Get("namespace"))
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
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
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
// service / namespace) so a regression can be pinned on "which model got worse"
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
		writeErr(w, 400, "group_by 只能是 evaluator / all / model / prompt_version / service / namespace")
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
		// 可选字段用指针：旧客户端（只改开关/阈值）不带 filter/sampling，不能把已存的
		// 作业配置重置成零值；显式传空串则是“清除”。
		var body struct {
			Name      string      `json:"name"`
			Enabled   bool        `json:"enabled"`
			Threshold float64     `json:"threshold"`
			Scale     *scoreScale `json:"scale"`

			TemplateID *string `json:"template_id"`
			Filter     *string `json:"filter"`
			Sampling   *int    `json:"sampling"`
			DelayMs    *int64  `json:"delay_ms"`
			TimeScope  *string `json:"time_scope"`
			ScoreName  *string `json:"score_name"`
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
		opts, err := s.mergeEvaluatorOptions(ctx, name, body.TemplateID, body.Filter, body.Sampling,
			body.DelayMs, body.TimeScope, body.ScoreName)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		scales := s.evaluatorScales(ctx)
		if body.Scale != nil {
			sc := *body.Scale
			// 量表一旦建好就锁死：同一个评估器换 kind，历史评分就再也无法解释
			// （一个 0.5 到底是“一般”还是“延迟比”没人说得准），所以改 kind 回 409。
			if prev, ok := scales[name]; ok && prev.Kind != "" && prev.Kind != sc.Kind {
				writeErr(w, 409, fmt.Sprintf("评估器 %s 的评分类型已是 %s，创建后不可修改；如需换量表请改用其它评估器", name, scaleKindLabel(prev.Kind)))
				return
			}
			if err := normalizeScale(&sc); err != nil {
				writeErr(w, 400, err.Error())
				return
			}
			if sc.Archived {
				// 已归档 = 不再参与评估：worker 只跑 enabled 的评估器，这里强制关掉，
				// 不留下“归档但仍启用”这种自相矛盾的状态。
				body.Enabled = false
			}
			scales[name] = sc
		}
		eval.SetConfig(name, body.Enabled, body.Threshold)
		eval.SetEvaluatorOptions(name, opts)
		if s.ctl != nil {
			if err := s.ctl.SaveEvaluatorConfig(ctx, name, body.Enabled, body.Threshold); err != nil {
				writeErr(w, 500, err.Error())
				return
			}
			// 作业配置单独存成 JSON 文档（evaluator_configs 没有这些列，表结构已冻结）
			optMap := s.evaluatorOptions(ctx)
			optMap[name] = opts
			if err := s.ctl.SetJSONSetting(ctx, control.SettingEvaluatorOptions, optMap); err != nil {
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
// a fixed category set, a boolean, or free text. Langfuse calls this a score
// config; it sits next to the evaluator config because both are edited on the
// same row.
type scoreScale struct {
	Kind string   `json:"kind"` // numeric|categorical|boolean|text
	Min  *float64 `json:"min,omitempty"`
	Max  *float64 `json:"max,omitempty"`
	// Categories 只对 categorical 有意义：每档带一个 0..1 的显式分值（不按位置猜）。
	// 老数据 / 老客户端的纯字符串数组由 UnmarshalJSON 按旧口径折算成 1…0。
	Categories  []scoreCategory `json:"categories,omitempty"`
	Description string          `json:"description,omitempty"`
	Archived    bool            `json:"archived,omitempty"`
}

// scoreCategory 是分类量表的一档：Label 给人看，Value 是它对应的 0..1 分值
// （分类量表也要参与通过率，所以每档必须有分值）。
type scoreCategory struct {
	Label string  `json:"label"`
	Value float64 `json:"value"`
}

// scoreKindLabels 是合法量表类型的中文名（错误信息与 UI 共用一份说法）。
var scoreKindLabels = map[string]string{
	"numeric":     "数值区间",
	"categorical": "分类",
	"boolean":     "布尔",
	"text":        "文本",
}

func scaleKindLabel(kind string) string {
	if l, ok := scoreKindLabels[kind]; ok {
		return kind + "（" + l + "）"
	}
	return kind
}

// UnmarshalJSON 兼容两种 categories 写法：新格式 [{label,value}]，以及老数据 /
// 老客户端的 ["好","一般","差"]。后者按旧口径折算成 1 → 0 的均分，历史评分的
// 含义不会因为换格式而变。
func (sc *scoreScale) UnmarshalJSON(b []byte) error {
	type wire struct {
		Kind        string          `json:"kind"`
		Min         *float64        `json:"min"`
		Max         *float64        `json:"max"`
		Categories  json.RawMessage `json:"categories"`
		Description string          `json:"description"`
		Archived    bool            `json:"archived"`
	}
	var w wire
	if err := json.Unmarshal(b, &w); err != nil {
		return err
	}
	sc.Kind, sc.Min, sc.Max, sc.Description, sc.Archived = w.Kind, w.Min, w.Max, w.Description, w.Archived
	sc.Categories = nil
	if len(w.Categories) == 0 || string(w.Categories) == "null" {
		return nil
	}
	cats, err := decodeScoreCategories(w.Categories)
	if err != nil {
		return err
	}
	sc.Categories = cats
	return nil
}

// decodeScoreCategories 先试 [{label,value}]（value 缺失时按旧位置口径补），
// 不匹配再试旧版 ["好","一般"]。
func decodeScoreCategories(raw json.RawMessage) ([]scoreCategory, error) {
	var objects []struct {
		Label string   `json:"label"`
		Value *float64 `json:"value"`
	}
	if err := json.Unmarshal(raw, &objects); err == nil {
		out := make([]scoreCategory, 0, len(objects))
		for i, o := range objects {
			c := scoreCategory{Label: o.Label}
			if o.Value != nil {
				c.Value = *o.Value
			} else {
				c.Value = legacyCategoryValue(i, len(objects))
			}
			out = append(out, c)
		}
		return out, nil
	}
	var labels []string
	if err := json.Unmarshal(raw, &labels); err != nil {
		return nil, fmt.Errorf("categories 要么是 [{label,value}]，要么是老格式的字符串数组")
	}
	out := make([]scoreCategory, 0, len(labels))
	for i, l := range labels {
		out = append(out, scoreCategory{Label: l, Value: legacyCategoryValue(i, len(labels))})
	}
	return out, nil
}

// legacyCategoryValue 是老 string[] 分类的位置分值：第一档 1（通过）、最后一档 0
// （不通过）、中间线性分布 —— 与 manual_score.go 的历史行为完全一致。
func legacyCategoryValue(i, n int) float64 {
	if n <= 1 {
		return 1
	}
	return 1 - float64(i)/float64(n-1)
}

// evaluatorView is the live catalog entry plus its score scale (the catalog type
// belongs to the worker and carries no scale) and its job configuration
// (template binding / filter / sampling / delay / time_scope / score_name).
type evaluatorView struct {
	eval.CatalogEntry
	Scale   scoreScale            `json:"scale"`
	Options eval.EvaluatorOptions `json:"options"`
	// Archived 提到顶层只为前端好读（置灰行）；唯一存储处是 Scale.Archived。
	Archived bool `json:"archived"`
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

// evaluatorOptions reads the persisted per-evaluator job configuration. It is a
// JSON document because evaluator_configs has no columns for filter/sampling/
// delay/time_scope and the table schema is frozen.
func (s *Server) evaluatorOptions(ctx context.Context) map[string]eval.EvaluatorOptions {
	out := map[string]eval.EvaluatorOptions{}
	if s.ctl != nil {
		_, _ = s.ctl.GetJSONSetting(ctx, control.SettingEvaluatorOptions, &out)
	}
	return out
}

// mergeEvaluatorOptions validates the optional job-config fields and merges them
// over what is already stored, so a POST that only flips `enabled` keeps the
// filter, and an explicit empty string clears one.
func (s *Server) mergeEvaluatorOptions(ctx context.Context, name string, templateID, filter *string,
	sampling *int, delayMs *int64, timeScope, scoreName *string) (eval.EvaluatorOptions, error) {
	opts := s.evaluatorOptions(ctx)[name]
	if filter != nil {
		f := strings.TrimSpace(*filter)
		if f != "" {
			// 用搜索框同一个 DSL 解析器校验，非法 filter 存不进去
			if _, err := query.Parse(f, store.Filter{}); err != nil {
				return opts, fmt.Errorf("filter 不合法：%v", err)
			}
		}
		opts.Filter = f
	}
	if sampling != nil {
		if *sampling != 0 && (*sampling < 1 || *sampling > 100) {
			return opts, fmt.Errorf("sampling 必须在 1-100 之间")
		}
		opts.Sampling = *sampling
	}
	if delayMs != nil {
		if *delayMs < 0 {
			return opts, fmt.Errorf("delay_ms 不能为负")
		}
		opts.DelayMs = *delayMs
	}
	if timeScope != nil {
		switch v := strings.TrimSpace(*timeScope); v {
		case "", "new", "existing":
			opts.TimeScope = v
		default:
			return opts, fmt.Errorf("time_scope 只能是 new / existing")
		}
	}
	if scoreName != nil {
		opts.ScoreName = strings.TrimSpace(*scoreName)
	}
	if templateID != nil {
		id := strings.TrimSpace(*templateID)
		if id != "" {
			templates, err := s.evalTemplates(ctx)
			if err != nil {
				return opts, err
			}
			found := false
			for _, t := range templates {
				if t.ID == id {
					found = true
					break
				}
			}
			if !found {
				return opts, fmt.Errorf("template_id 不存在：%s", id)
			}
		}
		opts.TemplateID = id
	}
	return opts, nil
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
	optsMap := s.evaluatorOptions(ctx)
	// 把持久化的作业配置推给 worker：重启后 worker 与页面第一次一致地读取它。
	eval.SetEvaluatorOptionsMap(optsMap)
	// 模板同理：读取评估页/配置页时重建模板寄存器，重启后的判分 prompt 与页面一致。
	_, _ = s.evalTemplates(ctx)
	cat := s.evaluatorCatalog()
	out := make([]evaluatorView, 0, len(cat))
	for _, e := range cat {
		sc, ok := persisted[e.Name]
		if !ok || sc.Kind == "" {
			sc = defaultScale(e.Name)
		}
		if sc.Archived {
			// 归档的评估器不参与评估：catalog 里保留（历史评分要能看懂），但不声称
			// 它还在跑 —— UI 据此置灰并禁止启用。
			e.Enabled = false
		}
		out = append(out, evaluatorView{CatalogEntry: e, Scale: sc, Options: optsMap[e.Name], Archived: sc.Archived})
	}
	return out
}

// normalizeScale validates one scale and drops the fields its kind cannot carry,
// so a categorical evaluator never comes back with a numeric range.
func normalizeScale(sc *scoreScale) error {
	sc.Description = strings.TrimSpace(sc.Description)
	if len([]rune(sc.Description)) > 200 {
		return fmt.Errorf("scale.description 最多 200 个字符")
	}
	switch sc.Kind {
	case "boolean":
		sc.Min, sc.Max, sc.Categories = nil, nil, nil
	case "text":
		// 文本量表不打分：只有 kind + description（自由文本记在 label 里）。
		sc.Min, sc.Max, sc.Categories = nil, nil, nil
	case "categorical":
		cats := make([]scoreCategory, 0, len(sc.Categories))
		seen := map[string]bool{}
		for _, c := range sc.Categories {
			label := strings.TrimSpace(c.Label)
			if label == "" {
				continue
			}
			if seen[label] {
				return fmt.Errorf("scale.categories 里的 %q 重复了", label)
			}
			seen[label] = true
			if c.Value < 0 || c.Value > 1 {
				return fmt.Errorf("分类 %q 的分值必须在 [0,1] 之间，收到 %v", label, c.Value)
			}
			cats = append(cats, scoreCategory{Label: label, Value: c.Value})
		}
		if len(cats) == 0 {
			return fmt.Errorf("scale.kind=categorical 时必须给出非空的 categories")
		}
		// 按分值从高到低存：显示顺序与“首档通过、末档不通过”的习惯一致。
		sort.SliceStable(cats, func(i, j int) bool { return cats[i].Value > cats[j].Value })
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
		return fmt.Errorf("scale.kind 只能是 numeric / categorical / boolean / text")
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
	if id == "" {
		id = r.PathValue("traceId")
	}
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
	if ferr != nil {
		writeErr(w, 400, ferr.Error())
		return
	}
	fromMs, toMs := f.FromMs, f.ToMs
	scores, err := s.st.EvalScores(r.Context(), ev, failed, fromMs, toMs, limit,
		r.URL.Query().Get("namespace"), r.URL.Query().Get("service"))
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if scores == nil {
		scores = []store.EvalScore{}
	}
	total, _ := s.st.EvalScoresCount(r.Context(), ev, failed, fromMs, toMs,
		r.URL.Query().Get("namespace"), r.URL.Query().Get("service"))
	writeJSON(w, 200, map[string]any{"scores": scores, "total": total, "evaluator": ev, "failed_only": failed})
}
