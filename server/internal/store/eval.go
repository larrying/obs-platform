package store

// EvalRun records one batch of evaluations.
type EvalRun struct {
	ID         string  `json:"id"`
	Tenant     string  `json:"tenant"`
	Evaluator  string  `json:"evaluator"`
	Target     string  `json:"target"`
	Status     string  `json:"status"` // running|done|failed
	Total      int64   `json:"total"`
	Passed     int64   `json:"passed"`
	AvgScore   float64 `json:"avg_score"`
	Config     string  `json:"config"`
	StartedMs  int64   `json:"started_ms"`
	FinishedMs int64   `json:"finished_ms"`
}

// EvalScore is one evaluation result attached to a trace/span.
type EvalScore struct {
	ID        int64   `json:"id"`
	RunID     string  `json:"run_id"`
	TraceID   string  `json:"trace_id"`
	SpanID    string  `json:"span_id"`
	Evaluator string  `json:"evaluator"`
	Score     float64 `json:"score"`
	Label     string  `json:"label"`
	Reasoning string  `json:"reasoning"`
	Source    string  `json:"source"` // rule|llm|human|external
	TsMs      int64   `json:"ts_ms"`
	// 归因：一次评分要知道是哪个服务/模型/prompt 版本产出的，否则只能看总分
	Service       string `json:"service"`
	App           string `json:"app"`
	Namespace     string `json:"namespace"`
	Agent         string `json:"agent"`
	Model         string `json:"model"`
	PromptVersion string `json:"prompt_version"`
	// Threshold 是当时的通过线：UI 与 KPI 必须用同一口径
	Threshold float64 `json:"threshold"`
}

// EvalEvaluatorStat is the per-evaluator rollup used by the evaluation page.
type EvalEvaluatorStat struct {
	Evaluator string  `json:"evaluator"`
	Count     int64   `json:"count"`
	Passed    int64   `json:"passed"`
	AvgScore  float64 `json:"avg_score"`
	LastMs    int64   `json:"last_ms"`
}

// ErrorGroup is a clustered failure (type + message prefix).
type ErrorGroup struct {
	Type    string  `json:"type"`
	Message string  `json:"message"`
	Count   int64   `json:"count"`
	FirstMs int64   `json:"first_ms"`
	LastMs  int64   `json:"last_ms"`
	TraceID string  `json:"trace_id"`
	Service string  `json:"service"`
	Tool    string  `json:"tool"`
	CostUSD float64 `json:"cost_usd"`
}

// Edge is one call relationship used by the topology view.
type Edge struct {
	From   string  `json:"from"`
	To     string  `json:"to"`
	Kind   string  `json:"kind"` // tool|model
	Count  int64   `json:"count"`
	Errors int64   `json:"errors"`
	P95    float64 `json:"p95"`
	Cost   float64 `json:"cost"`
}
