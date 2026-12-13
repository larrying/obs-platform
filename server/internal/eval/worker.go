package eval

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"log"
	"strings"
	"sync"
	"time"

	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"

	"github.com/obsplatform/obs/server/internal/model"
)

// Config controls sampling and budget.
type Config struct {
	Enabled         bool          `yaml:"enabled"`
	Interval        time.Duration `yaml:"interval"`
	Lookback        time.Duration `yaml:"lookback"`
	BatchSize       int           `yaml:"batch_size"`
	MaxPerDay       int           `yaml:"max_per_day"`
	Concurrency     int           `yaml:"concurrency"`
	SlowThresholdMs int64         `yaml:"slow_threshold_ms"`
	SamplePercent   int           `yaml:"sample_percent"`
}

func (c *Config) defaults() {
	if c.Interval <= 0 {
		c.Interval = 60 * time.Second
	}
	if c.Lookback <= 0 {
		c.Lookback = 15 * time.Minute
	}
	if c.BatchSize <= 0 {
		c.BatchSize = 10
	}
	if c.Concurrency <= 0 {
		c.Concurrency = 2
	}
	if c.SamplePercent <= 0 || c.SamplePercent > 100 {
		c.SamplePercent = 100
	}
	if c.MaxPerDay <= 0 {
		c.MaxPerDay = 500
	}
}

// traceSamplePercent 把 trace_id 稳定映射到 0..99（与 ingest 的 hashPercent 同算法族）。
func traceSamplePercent(id string) int {
	h := uint32(2166136261)
	for i := 0; i < len(id); i++ {
		h ^= uint32(id[i])
		h *= 16777619
	}
	return int(h % 100)
}

// EvaluatorOptions is the per-evaluator job configuration (Langfuse calls it a
// JobConfiguration): which traces the evaluator sees, how many, how late, and
// which template its judge renders. The control plane stores it as one JSON
// document (control.SettingEvaluatorOptions) because evaluator_configs has no
// columns for it and its schema is frozen.
type EvaluatorOptions struct {
	TemplateID string `json:"template_id,omitempty"`
	Filter     string `json:"filter,omitempty"`   // search-bar DSL, same parser as the UI
	Sampling   int    `json:"sampling,omitempty"` // 1-100, overrides Config.SamplePercent
	DelayMs    int64  `json:"delay_ms,omitempty"` // only judge traces that started this long ago
	TimeScope  string `json:"time_scope,omitempty"`
	// ScoreName 是“这条评估器产出的分数叫什么”，目前只做存储与回显：
	// 评分行的 evaluator 列同时是去重键（TracesForEvalFresh 按它 join eval_scores
	// 过滤已评分的链路），改名字会让同一条链路每个 tick 都重评一次，所以 worker
	// 写完名字前需要先把去重键与展示名拆开。
	ScoreName string `json:"score_name,omitempty"`
}

var evalOptions = struct {
	mu sync.RWMutex
	m  map[string]EvaluatorOptions
}{m: map[string]EvaluatorOptions{}}

// EvaluatorOptionsFor returns the live options of one evaluator (zero value =
// current default behaviour).
func EvaluatorOptionsFor(name string) EvaluatorOptions {
	evalOptions.mu.RLock()
	defer evalOptions.mu.RUnlock()
	return evalOptions.m[name]
}

// SetEvaluatorOptions applies one evaluator's options to the live worker.
func SetEvaluatorOptions(name string, o EvaluatorOptions) {
	evalOptions.mu.Lock()
	evalOptions.m[name] = o
	evalOptions.mu.Unlock()
}

// SetEvaluatorOptionsMap replaces the whole live map (the control-plane document
// is the source of truth, so a removed entry must disappear here too).
func SetEvaluatorOptionsMap(m map[string]EvaluatorOptions) {
	cp := make(map[string]EvaluatorOptions, len(m))
	for k, v := range m {
		cp[k] = v
	}
	evalOptions.mu.Lock()
	evalOptions.m = cp
	evalOptions.mu.Unlock()
}

type Worker struct {
	st      store.Store
	cfg     Config
	judge   *Judge
	rules   []Evaluator
	judges  []Evaluator
	mu      sync.Mutex
	running bool
	usedDay int
	dayKey  string
}

func NewWorker(st store.Store, cfg Config, j *Judge) *Worker {
	cfg.defaults()
	w := &Worker{st: st, cfg: cfg, judge: j}
	w.rules = RuleEvaluators(cfg.SlowThresholdMs)
	if j != nil {
		w.judges = LLMJudgeEvaluators(j)
		// Judge tokens are the platform's own AI bill (not tenant traffic):
		// book them so /api/v1/platform/self-cost can report it.
		j.SetUsage(func(model string, tokensIn, tokensOut int64) {
			_ = st.RecordAITokenSpend(context.Background(), store.AITokenSpend{
				Caller: store.CallerEvalJudge, Model: model,
				TokensIn: tokensIn, TokensOut: tokensOut, TsMs: time.Now().UnixMilli(),
			})
		})
	}
	return w
}

func (w *Worker) Run(ctx context.Context) {
	if !w.cfg.Enabled {
		return
	}
	t := time.NewTicker(w.cfg.Interval)
	defer t.Stop()
	w.RunOnce(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			w.RunOnce(ctx)
		}
	}
}

// Summary is returned by the API after a manual run.
type Summary struct {
	Runs      []store.EvalRun `json:"runs"`
	Scored    int             `json:"scored"`
	Errors    []string        `json:"errors,omitempty"`
	JudgeMode string          `json:"judge_mode"` // mock|llm|rules-only
}

func (w *Worker) Enabled() bool { return w.cfg.Enabled }
func (w *Worker) Mode() string  { return w.mode() }
func (w *Worker) Model() string {
	if w.judge == nil {
		return ""
	}
	return w.judge.cfg.Model
}
func (w *Worker) BaseURL() string {
	if w.judge == nil {
		return ""
	}
	return w.judge.cfg.BaseURL
}

// RunOnce evaluates the default batch size.
func (w *Worker) RunOnce(ctx context.Context) Summary { return w.run(ctx, w.cfg.BatchSize) }

// RunOnceLimit runs with an explicit batch size (used by the API button).
func (w *Worker) RunOnceLimit(ctx context.Context, n int) Summary {
	if n <= 0 || n > 50 {
		n = 10
	}
	return w.run(ctx, n)
}

func (w *Worker) run(ctx context.Context, batch int) Summary {
	w.mu.Lock()
	if w.running {
		w.mu.Unlock()
		return Summary{}
	}
	w.running = true
	w.mu.Unlock()
	defer func() { w.mu.Lock(); w.running = false; w.mu.Unlock() }()

	sum := Summary{JudgeMode: w.mode()}
	from := time.Now().Add(-w.cfg.Lookback).UnixMilli()

	evals := append([]Evaluator{}, w.rules...)
	budget := w.remainingBudget()
	if budget > 0 && len(w.judges) > 0 {
		// Only the first LLM judge runs in a batch when budget is tight.
		evals = append(evals, w.judges[:1]...)
	}

	for _, ev := range evals {
		if !Enabled(ev.Name()) {
			continue
		}
		// 每条评估器自己的作业配置（模板绑定 / filter / sampling / delay / time_scope）
		opts := EvaluatorOptionsFor(ev.Name())
		ev = w.bindTemplate(ev)
		// delay_ms：只评估已经“落地”足够久的链路，给上游写入留出迟到窗口。
		cutoffMs := time.Now().UnixMilli() - opts.DelayMs
		// filter：用与搜索框同一个 DSL 解析器圈出候选链路；解析失败不静默——
		// 配置里的非法 filter 已经在 API 层拦下，这里只报错并跳过这条评估器。
		var allowed map[string]bool
		if f := strings.TrimSpace(opts.Filter); f != "" {
			ids, err := w.filterTraceIDs(ctx, f, from, cutoffMs)
			if err != nil {
				sum.Errors = append(sum.Errors, ev.Name()+" filter: "+err.Error())
				continue
			}
			allowed = ids
		}
		// Pull a wider set and keep traces that actually have an LLM call —
		// evaluating health-check traces yields no signal.
		// 一半取最新（新数据立刻有结论），一半取最久未评分（清积压）。
		// 只取最新时，高吞吐会把旧链路永久挤出窗口；只取最旧时，刚发的一条要等很久。
		// 新数据：只处理最近 3 分钟，最新的先评（datadog 同样先保证“刚发生的”有结论）。
		// 3 分钟以外没轮到的属于抽样丢弃 —— 有界、可解释，且不会无限积压。
		// delay_ms 推迟了可评估的边界，窗口同步后移，否则大延迟会把新轨道全部滤空。
		recent := time.Now().Add(-3*time.Minute).UnixMilli() - opts.DelayMs
		if recent < from {
			recent = from
		}
		freshLimit := batch * 4
		if freshLimit < 1 {
			freshLimit = 1
		}
		fresh, err := w.st.TracesForEvalFresh(ctx, ev.Name(), recent, freshLimit)
		if err != nil {
			sum.Errors = append(sum.Errors, ev.Name()+": "+err.Error())
			continue
		}
		// 积压：窗口里最久未评分的，每 tick 清一批（与“新数据”互不遮挡）。
		// time_scope=new 表示“只看新数据，不回填历史”，跳过积压轨道。
		var oldest []model.TraceSummary
		if opts.TimeScope != "new" {
			oldest, err = w.st.TracesForEvalOldest(ctx, ev.Name(), from, batch/2+1)
			if err != nil {
				sum.Errors = append(sum.Errors, ev.Name()+": "+err.Error())
				continue
			}
		}
		seen := make(map[string]bool, len(fresh)+len(oldest))
		traces := make([]model.TraceSummary, 0, freshLimit)
		taken := 0
		addPick := func(list []model.TraceSummary, want int) {
			n := 0
			for _, tr := range list {
				if n >= want || taken >= batch*4 {
					return
				}
				if len(tr.Models) == 0 || seen[tr.TraceID] {
					continue
				}
				if tr.StartMs > cutoffMs {
					continue
				}
				if allowed != nil && !allowed[tr.TraceID] {
					continue
				}
				seen[tr.TraceID] = true
				traces = append(traces, tr)
				n++
				taken++
			}
		}
		addPick(fresh, freshLimit)
		addPick(oldest, batch)
		// 采样（对标 Langfuse JobConfiguration.sampling）：按 trace_id 稳定哈希取模，
		// 保证同一条链路每次判定一致；此前 SamplePercent 只是配置字段，run() 从不读取（死配置）。
		// 单条评估器配置了 sampling 时以它为准（更具体的配置胜过全局环境变量）。
		pct := w.cfg.SamplePercent
		if opts.Sampling > 0 {
			pct = opts.Sampling
		}
		if pct > 0 && pct < 100 {
			kept := traces[:0]
			for _, tr := range traces {
				if traceSamplePercent(tr.TraceID) < pct {
					kept = append(kept, tr)
				}
			}
			traces = kept
		}
		if len(traces) == 0 {
			continue
		}
		run := &store.EvalRun{
			ID: newRunID(), Tenant: "default", Evaluator: ev.Name(),
			Target: "trace", Status: "running", StartedMs: time.Now().UnixMilli(),
			Config: mustJSON(map[string]any{"kind": ev.Kind(), "mode": sum.JudgeMode}),
		}
		_ = w.st.SaveEvalRun(ctx, run)

		var scores []store.EvalScore
		var total, passed int
		var sumScore float64
		for _, tr := range traces {
			if ev.Kind() == "llm" && w.remainingBudget() <= 0 {
				break
			}
			detail, err := w.st.GetTrace(ctx, tr.Tenant, tr.TraceID)
			if err != nil {
				sum.Errors = append(sum.Errors, tr.TraceID+": "+err.Error())
				continue
			}
			res, ok, err := ev.Evaluate(ctx, detail)
			if err != nil {
				sum.Errors = append(sum.Errors, ev.Name()+" "+tr.TraceID+": "+err.Error())
				continue
			}
			if !ok {
				continue
			}
			if ev.Kind() == "llm" {
				w.consumeBudget()
			}
			// 评估器多数只针对 trace 级；为让 UI 能做 span 级归属，
			// 缺省时落到“最可能的关注 span”（最后一个 llm span，否则根 span）。
			spanID := res.SpanID
			if spanID == "" {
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
			// 归因字段：评分要能按服务/模型/prompt 版本切开，否则只是总分
			var modelName, promptVer string
			for _, sp := range detail.Spans {
				if sp.SpanID == spanID {
					modelName, promptVer = sp.Model, sp.PromptVersion
					break
				}
			}
			th := Threshold(res.Evaluator)
			scores = append(scores, store.EvalScore{
				RunID: run.ID, TraceID: tr.TraceID, SpanID: spanID,
				Evaluator: res.Evaluator, Score: res.Score, Label: res.Label,
				Reasoning: res.Reasoning, Source: res.Source,
				TsMs:    time.Now().UnixMilli(),
				Service: tr.Service, Agent: tr.Agent, Model: modelName,
				PromptVersion: promptVer, Threshold: th, App: tr.App, Namespace: tr.Namespace,
			})
			total++
			sumScore += res.Score
			if res.Score >= th {
				passed++
			}
		}
		if err := w.st.SaveEvalScores(ctx, scores); err != nil {
			sum.Errors = append(sum.Errors, "save "+ev.Name()+": "+err.Error())
		}
		run.Total = int64(total)
		run.Passed = int64(passed)
		if total > 0 {
			run.AvgScore = sumScore / float64(total)
		}
		run.Status = "done"
		run.FinishedMs = time.Now().UnixMilli()
		_ = w.st.SaveEvalRun(ctx, run)
		sum.Runs = append(sum.Runs, *run)
		sum.Scored += total
	}
	if len(sum.Errors) > 0 {
		log.Printf("eval worker: %d 个错误，首个：%s", len(sum.Errors), sum.Errors[0])
	}
	return sum
}

// bindTemplate swaps the built-in judge for the template-bound one. Resolution
// order: the config's template_id, then a template with the evaluator's name
// (that is how the two built-ins apply), then the built-in judge unchanged.
// A disabled or missing template falls back rather than silently stopping the
// evaluator.
func (w *Worker) bindTemplate(ev Evaluator) Evaluator {
	if ev.Kind() != "llm" || w.judge == nil {
		return ev
	}
	opts := EvaluatorOptionsFor(ev.Name())
	var (
		tmpl EvalTemplate
		ok   bool
	)
	if opts.TemplateID != "" {
		tmpl, ok = TemplateByID(opts.TemplateID)
	} else {
		tmpl, ok = templateByName(ev.Name())
	}
	if !ok || !tmpl.Enabled {
		return ev
	}
	return templateJudge{name: ev.Name(), judge: w.judge, tmpl: tmpl}
}

// filterTraceIDs 把配置里的 DSL 编译成候选链路集合。走同一套 query 解析器 +
// ListTraces，所以 filter 的语义与搜索框、API 的 ?query= 完全一致（不会出现
// “UI 筛得到、评估器筛不到” 两套规则）。
func (w *Worker) filterTraceIDs(ctx context.Context, dsl string, fromMs, toMs int64) (map[string]bool, error) {
	f, err := query.Parse(dsl, store.Filter{FromMs: fromMs, ToMs: toMs, Limit: 1000})
	if err != nil {
		return nil, err
	}
	traces, _, err := w.st.ListTraces(ctx, f)
	if err != nil {
		return nil, err
	}
	out := make(map[string]bool, len(traces))
	for _, tr := range traces {
		out[tr.TraceID] = true
	}
	return out, nil
}

func (w *Worker) mode() string {
	if w.judge == nil {
		return "rules-only"
	}
	if w.judge.cfg.Mock {
		return "mock"
	}
	return "llm"
}

// ---------------- daily LLM budget ----------------

func (w *Worker) remainingBudget() int {
	w.mu.Lock()
	defer w.mu.Unlock()
	key := time.Now().Format("2006-01-02")
	if key != w.dayKey {
		w.dayKey, w.usedDay = key, 0
	}
	if w.cfg.MaxPerDay <= 0 {
		return 1 << 30
	}
	return w.cfg.MaxPerDay - w.usedDay
}

func (w *Worker) consumeBudget() {
	w.mu.Lock()
	w.usedDay++
	w.mu.Unlock()
}

func newRunID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return "run_" + hex.EncodeToString(b)
}

func mustJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// LogStart announces the evaluation mode at boot.
func (w *Worker) LogStart() {
	if !w.cfg.Enabled {
		return
	}
	log.Printf("eval worker: mode=%s interval=%s batch=%d judges=%d budget/day=%d",
		w.mode(), w.cfg.Interval, w.cfg.BatchSize, len(w.judges), w.cfg.MaxPerDay)
}
