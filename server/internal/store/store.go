// Package store defines the storage contract shared by every backend.
// The SQLite driver (standalone validation) and the ClickHouse driver
// (production) implement the same interface, so handlers never branch on
// the backend.
package store

import (
	"context"
	"errors"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
)

var ErrNotFound = errors.New("not found")

// ErrEvalScoreNoID is returned by backends whose eval_scores cannot be addressed
// by a row id (ClickHouse keys the table by evaluator+ts_ms), so the API can say
// "not supported here" instead of pretending the score does not exist.
var ErrEvalScoreNoID = errors.New("eval_scores has no row id on this backend")

// Filter is the universal query filter. It is produced by the query-language
// parser (see internal/query) and consumed by every Store implementation.
type Filter struct {
	Tenant string
	Env    string
	// System 是业务系统（S支付平台…），与 service/app 是不同的维度。
	System string
	Team   string

	Service string
	Agent   string
	App     string
	Kind    string
	Model   string
	Tool    string
	Status  string
	UserID  string
	Session string
	TraceID string
	SpanID  string
	// TraceIDs restricts the scan to an explicit trace set (topic / dataset
	// drill-down). Emitted as an IN clause: an equivalent OR chain of 200 terms
	// took 4.5s, this is a single index lookup.
	TraceIDs []string

	// Preview asks ListTraces to also fill input/output excerpts (two correlated
	// subqueries per row). Off by default: pages that don't show prompts must not
	// pay for it.
	Preview bool
	// Text is a case-insensitive substring match over name and previews.
	Text string
	// ExcludeText removes rows containing any of these substrings.
	ExcludeText []string
	// Exclude applies field-level negation (-status:error). Keyed by the
	// canonical field name used in the query language.
	Exclude map[string][]string

	MinDurationMs int64
	MaxDurationMs int64
	MinCost       float64
	MinTokens     int64

	// Score filters traces by an eval score: a trace matches when any of its
	// eval_scores rows falls in the range ("any score >= 0.8"). ScoreName
	// restricts that to one evaluator; empty means any evaluator. The bounds are
	// pointers because "not set" and 0 are different filters (an NPS or
	// similarity score can legitimately be 0).
	ScoreName string
	ScoreMin  *float64
	ScoreMax  *float64

	// Session-scoped refinements. They are read by ListSessions only, and they
	// are applied to the same aggregate the list returns (turns/cost/errors are
	// session totals), so a filtered list and its total can never disagree.
	MinTurns int64
	HasError bool
	// SessionText is a case-insensitive substring match over session_id,
	// user_id and agent.
	SessionText string

	FromMs int64
	ToMs   int64

	Limit  int
	Offset int
	// ForceRaw disables the pre-aggregation path (diagnostics/verification).
	ForceRaw bool
	// Expr is set when the query uses OR / NOT / wildcards.
	Expr *Expr
	// In holds same-field OR alternatives that can use IN (...) and still run
	// on the pre-aggregated rollups (e.g. service:a OR service:b).
	In map[string][]string
	// OrderBy is a whitelisted column: start_ms | duration_ms | cost_usd.
	OrderBy string
	Desc    bool
	// DescSet 表示调用方显式指定了方向；未指定时列表默认按时间倒序。
	DescSet bool
}

// Normalize applies safe defaults so query code never has to.
func (f *Filter) Normalize() {
	if f.ToMs == 0 {
		f.ToMs = time.Now().UnixMilli()
	}
	if f.FromMs == 0 {
		f.FromMs = f.ToMs - 3600_000
	}
	if f.Limit <= 0 || f.Limit > 1000 {
		f.Limit = 50
	}
	if f.Offset < 0 {
		f.Offset = 0
	}
	_ = f.DescSet
	switch f.OrderBy {
	case "duration_ms", "cost_usd", "span_count":
	default:
		f.OrderBy = "start_ms"
	}
}

// ExprOp is a boolean operator in the predicate tree.
type ExprOp string

const (
	OpAnd  ExprOp = "and"
	OpOr   ExprOp = "or"
	OpNot  ExprOp = "not"
	OpLeaf ExprOp = "leaf"
)

// Expr is a boolean predicate tree produced by the query parser. It is only
// set for queries the flat filter cannot express (OR / NOT / wildcards).
type Expr struct {
	Op   ExprOp
	Kids []*Expr
	Leaf *Leaf
}

// Leaf is a single predicate.
type Leaf struct {
	Field  string // service|status|model|... |duration|cost|tokens|score|text
	Cmp    string // eq|like|gt|gte|lt|lte|text
	Value  string // score 叶子：评估器名（空 = 不限评估器）
	Num    float64
	HasNum bool
}

// ExprWithout returns a copy of the predicate tree with leaves on the given
// fields removed (used to compute a facet with its own filter excluded).
func ExprWithout(e *Expr, fields ...string) *Expr {
	if e == nil {
		return nil
	}
	drop := make(map[string]bool, len(fields))
	for _, f := range fields {
		drop[f] = true
	}
	var walk func(*Expr) *Expr
	walk = func(n *Expr) *Expr {
		if n == nil {
			return nil
		}
		switch n.Op {
		case OpLeaf:
			if n.Leaf != nil && drop[n.Leaf.Field] {
				return nil
			}
			return n
		case OpNot:
			if len(n.Kids) == 0 {
				return nil
			}
			k := walk(n.Kids[0])
			if k == nil {
				return nil
			}
			return &Expr{Op: OpNot, Kids: []*Expr{k}}
		default:
			kids := make([]*Expr, 0, len(n.Kids))
			for _, k := range n.Kids {
				if c := walk(k); c != nil {
					kids = append(kids, c)
				}
			}
			if len(kids) == 0 {
				return nil
			}
			if len(kids) == 1 {
				return kids[0]
			}
			return &Expr{Op: n.Op, Kids: kids}
		}
	}
	return walk(e)
}

// Facet is one value of a facet dimension plus its frequency.
type Facet struct {
	Field string      `json:"field"`
	Items []FacetItem `json:"items"`
}

type FacetItem struct {
	Value   string  `json:"value"`
	Count   int64   `json:"count"`
	Errors  int64   `json:"errors"`
	Rate    float64 `json:"rate"`    // error rate %
	Outlier bool    `json:"outlier"` // promoted to the OUTLIERS section
}

// TableStat is used by the platform view to show storage growth.
// AppStat 是一个 LLM 应用（ml_app）的请求级统计。
type AppStat struct {
	System       string   `json:"system"`
	App          string   `json:"app"`
	Requests     int64    `json:"requests"`
	Errors       int64    `json:"errors"`
	ErrorRate    float64  `json:"error_rate"`
	P95          float64  `json:"p95"`
	Tokens       int64    `json:"tokens"`
	Cost         float64  `json:"cost_usd"`
	Services     []string `json:"services,omitempty"`
	Models       []string `json:"models,omitempty"`
	Evals        int64    `json:"evals"`
	EvalPassed   int64    `json:"eval_passed"`
	EvalPassRate float64  `json:"eval_pass_rate"`
}

type TableStat struct {
	Name     string `json:"name"`
	Rows     int64  `json:"rows"`
	Bytes    int64  `json:"bytes"`
	OldestMs int64  `json:"oldest_ms"`
	NewestMs int64  `json:"newest_ms"`
}

// AuditEntry is one access-log record.
type AuditEntry struct {
	ID     int64  `json:"id"`
	TsMs   int64  `json:"ts_ms"`
	User   string `json:"user"`
	Role   string `json:"role"`
	Action string `json:"action"`
	Target string `json:"target"`
	Detail string `json:"detail"`
	IP     string `json:"ip"`
}

// HistBucket is one duration bucket of the trace latency distribution.
type HistBucket struct {
	FromMs float64 `json:"from_ms"`
	ToMs   float64 `json:"to_ms"`
	Count  int64   `json:"count"`
	Errors int64   `json:"errors"`
}

// AIInvestigation is one persisted AI analysis (audit + share + replay).
type AIInvestigation struct {
	ID           string  `json:"id"`
	Tenant       string  `json:"tenant"`
	Kind         string  `json:"kind"`   // problem|alert|trace|service
	Target       string  `json:"target"` // problem id / alert id / trace id / service
	Model        string  `json:"model"`
	Status       string  `json:"status"`  // ok|invalid|error
	Verdict      string  `json:"verdict"` // root_cause|contributing|inconclusive
	Confidence   float64 `json:"confidence"`
	PackHash     string  `json:"pack_hash"`
	InputJSON    string  `json:"input_json"`
	OutputJSON   string  `json:"output_json"`
	PromptTokens int     `json:"prompt_tokens"`
	OutputTokens int     `json:"output_tokens"`
	LatencyMs    int64   `json:"latency_ms"`
	Error        string  `json:"error"`
	CreatedMs    int64   `json:"created_ms"`
	CreatedBy    string  `json:"created_by"`
}

// AITokenSpend is one model call paid for by the platform itself (copilot
// chat, eval judge). It is booked apart from tenant traffic on purpose: what
// running Obs costs must never be attributed to a customer.
type AITokenSpend struct {
	Caller    string // CallerCopilotChat | CallerEvalJudge
	Model     string
	TokensIn  int64
	TokensOut int64
	TsMs      int64
}

// AITokenSpendRow is one (caller, model) bucket of the platform's own AI bill.
// Cost is not stored: it is priced on read with the same table used for spans.
type AITokenSpendRow struct {
	Caller    string `json:"caller"`
	Model     string `json:"model"`
	Calls     int64  `json:"calls"`
	TokensIn  int64  `json:"tokens_in"`
	TokensOut int64  `json:"tokens_out"`
}

// Callers of the platform's own model calls (self-cost attribution keys).
const (
	CallerCopilotChat = "copilot_chat"
	CallerEvalJudge   = "eval_judge"
)

// AIQualityStats is what the AI-semantic alert rules evaluate over one window:
// evaluation pass rate, spans the ingest redactor marked as PII, and LLM
// truncation. One aggregate per window keeps each rule to a single scan.
type AIQualityStats struct {
	EvalTotal  int64
	EvalPassed int64
	PIISpans   int64
	LLMCalls   int64
	Truncated  int64 // finish_reason = "length"
}

// Problem is an automatically detected issue (Datadog "Insights",
// Dynatrace "Problems").
type Problem struct {
	ID            string  `json:"id"`
	Tenant        string  `json:"tenant"`
	Service       string  `json:"service"`
	Title         string  `json:"title"`
	Severity      string  `json:"severity"` // info|warning|critical
	Status        string  `json:"status"`   // open|ack|ignored|closed
	IgnoreUntilMs int64   `json:"ignore_until_ms"`
	IgnoreReason  string  `json:"ignore_reason"`
	RootCause     string  `json:"root_cause"`
	Impact        string  `json:"impact"`
	Evidence      string  `json:"evidence"` // JSON
	Suggestion    string  `json:"suggestion"`
	FirstMs       int64   `json:"first_ms"`
	LastMs        int64   `json:"last_ms"`
	Count         int64   `json:"count"`
	CostImpact    float64 `json:"cost_impact"`
	Assignee      string  `json:"assignee"`

	// Dynatrace-style problem classification and impact model.
	Category   string `json:"category"`    // errors|slowdowns|resource|availability|quality
	RootEntity string `json:"root_entity"` // canonical root cause entity (service/tool/model)
	Impacted   string `json:"impacted"`    // JSON []ImpactedEntity
	Events     string `json:"events"`      // JSON []ProblemEvent
	DurationMs int64  `json:"duration_ms"`
	ClosedMs   int64  `json:"closed_ms"`
	Frequent   int64  `json:"frequent"` // times this pattern recurred
}

// ImpactedEntity is one Smartscape-like entity affected by a problem.
type ImpactedEntity struct {
	ID        string  `json:"id"`
	Type      string  `json:"type"` // service|tool|model|agent|frontend
	Name      string  `json:"name"`
	Issue     string  `json:"issue"`
	Events    int64   `json:"events"`
	IsRoot    bool    `json:"is_root"`
	ErrorRate float64 `json:"error_rate,omitempty"`
	P95Ms     float64 `json:"p95_ms,omitempty"`
}

// ProblemEvent is one entry of the problem timeline (open, update, recovery,
// annotation). Dynatrace models these as events linked to the problem.
type ProblemEvent struct {
	TsMs    int64  `json:"ts_ms"`
	Kind    string `json:"kind"` // open|update|recovery|annotation|deployment
	Message string `json:"message"`
	Actor   string `json:"actor,omitempty"`
}

// Store is the contract. Implementations: sqlite, clickhouse.
// PromptUsageRow is the runtime footprint of one prompt version.
type PromptUsageRow struct {
	Name    string  `json:"name"`
	Version string  `json:"version"`
	Count   int64   `json:"count"`
	Errors  int64   `json:"errors"`
	AvgMs   float64 `json:"avg_ms"`
	CostUSD float64 `json:"cost_usd"`
	Tokens  int64   `json:"tokens"`
}

// EvalPoint is one time bucket of evaluation results (pass rate over time).
type EvalPoint struct {
	TsMs   int64   `json:"ts_ms"`
	Count  int64   `json:"count"`
	Passed int64   `json:"passed"`
	Avg    float64 `json:"avg_score"`
}

// EvalGroup is one line of a bucketed trend: an evaluator name, or the single
// "all" line when the caller collapsed the groups.
type EvalGroup struct {
	Key    string  `json:"key"`
	Count  int64   `json:"count"`
	Passed int64   `json:"passed"`
	Avg    float64 `json:"avg"`
}

// EvalGroupPoint is one time bucket of the evaluation trend, split per group.
type EvalGroupPoint struct {
	TsMs   int64       `json:"ts_ms"`
	Groups []EvalGroup `json:"groups"`
}

// EvalGroupRow is one (bucket, evaluator) aggregation as read from the store,
// before the group_by=all fold. Sum carries sum(score) so a merged group keeps a
// weighted mean instead of averaging the averages.
type EvalGroupRow struct {
	TsMs   int64
	Key    string
	Count  int64
	Passed int64
	Sum    float64
}

// EvalGroupColumn maps a /evaluations/series group_by value onto the eval_scores
// column the trend splits on, and reports whether that value is allowed. The
// whitelist lives here because both backends splice the column into SQL: a
// caller-supplied column name must never reach the query text unchecked.
// "evaluator" and "all" both split on the evaluator column — "all" is folded
// into a single line afterwards by MergeEvalGroups.
func EvalGroupColumn(groupBy string) (string, bool) {
	switch groupBy {
	case "evaluator", "all":
		return "evaluator", true
	case "model", "prompt_version", "app", "system":
		return groupBy, true
	}
	return "", false
}

// MergeEvalGroups folds per-evaluator rows into bucketed points; groupBy="all"
// collapses every evaluator of a bucket into one "all" line. Rows must be
// ordered by bucket.
func MergeEvalGroups(rows []EvalGroupRow, groupBy string) []EvalGroupPoint {
	out := make([]EvalGroupPoint, 0, len(rows))
	var idx map[string]int
	var sums map[string]float64
	var cur int64
	for _, r := range rows {
		key := r.Key
		if groupBy == "all" {
			key = "all"
		}
		if len(out) == 0 || r.TsMs != cur {
			if len(out) > 0 {
				fillEvalAvg(&out[len(out)-1], sums)
			}
			cur = r.TsMs
			idx = map[string]int{}
			sums = map[string]float64{}
			out = append(out, EvalGroupPoint{TsMs: r.TsMs, Groups: []EvalGroup{}})
		}
		p := &out[len(out)-1]
		i, ok := idx[key]
		if !ok {
			i = len(p.Groups)
			p.Groups = append(p.Groups, EvalGroup{Key: key})
			idx[key] = i
		}
		p.Groups[i].Count += r.Count
		p.Groups[i].Passed += r.Passed
		sums[key] += r.Sum
	}
	if len(out) > 0 {
		fillEvalAvg(&out[len(out)-1], sums)
	}
	return out
}

// fillEvalAvg turns the summed scores of one bucket into weighted means.
func fillEvalAvg(p *EvalGroupPoint, sums map[string]float64) {
	for i := range p.Groups {
		if p.Groups[i].Count > 0 {
			p.Groups[i].Avg = sums[p.Groups[i].Key] / float64(p.Groups[i].Count)
		}
	}
}

type Store interface {
	// Write path.
	InsertSpans(ctx context.Context, spans []*model.Span) error

	// Read path.
	ListTraces(ctx context.Context, f Filter) ([]model.TraceSummary, int64, error)
	GetTrace(ctx context.Context, tenant, traceID string) (*model.TraceDetail, error)
	ListSpans(ctx context.Context, f Filter) ([]*model.Span, int64, error)
	Overview(ctx context.Context, f Filter) (*model.Overview, error)
	Series(ctx context.Context, f Filter, stepMs int64) ([]model.TimePoint, error)
	Breakdown(ctx context.Context, f Filter, field string) ([]model.BreakdownRow, error)
	// TracesBreakdown aggregates requests (traces), not spans: service RED
	// metrics must not be diluted by child spans.
	TracesBreakdown(ctx context.Context, f Filter, field string, limit int) ([]model.BreakdownRow, error)
	// AgentBreakdown aggregates traces by agent (tokens/cost attributed to the
	// whole trace, not to a single span). Span-level agent breakdown reports 0
	// cost because the agent root span carries no tokens.
	AgentBreakdown(ctx context.Context, f Filter) ([]model.BreakdownRow, error)
	Facets(ctx context.Context, f Filter) ([]Facet, error)
	// TracesFacets counts traces per facet value (the trace explorer lists
	// traces, so facet counts must match the rows the user will see).
	TracesFacets(ctx context.Context, f Filter) ([]Facet, error)
	// TraceDistribution buckets trace durations (log scale) for the latency
	// histogram in the trace explorer.
	TraceDistribution(ctx context.Context, f Filter) ([]HistBucket, error)
	// Facet computes one dimension only (cheap path for the facet matrix).
	Facet(ctx context.Context, f Filter, field string) (Facet, error)
	// Analytics groups by up to two dimensions and returns the requested metric.
	Analytics(ctx context.Context, f Filter, dims []string, metric string) ([]model.BreakdownRow, error)
	// SLO computes availability and error budget for a window.
	SLO(ctx context.Context, f Filter, target float64) (*model.SLOStatus, error)
	// ListSessions returns session aggregates; Filter.MinTurns/HasError/
	// MinCost/MinDurationMs/UserID/SessionText narrow the set of sessions
	// before paging, so the returned total matches the rows.
	ListSessions(ctx context.Context, f Filter) ([]model.Session, int64, error)
	SessionTraces(ctx context.Context, tenant, sessionID string, f Filter) ([]model.TraceSummary, error)

	// Applications 按应用（ml_app）聚合请求级指标 + 评估通过率。
	Applications(ctx context.Context, f Filter) ([]AppStat, error)
	// ObservedServiceSystems 观测到的 service → system 归属（链路口径）。
	ObservedServiceSystems(ctx context.Context, f Filter) ([]SvcSys, error)

	// Platform.
	TableStats(ctx context.Context) ([]TableStat, error)
	Problems(ctx context.Context, f Filter) ([]Problem, error)

	// Evaluation.
	SaveEvalRun(ctx context.Context, r *EvalRun) error
	EvalRuns(ctx context.Context, limit int) ([]EvalRun, error)
	SaveEvalScores(ctx context.Context, list []EvalScore) error
	// EvalSeries buckets evaluation scores over time (pass rate trend).
	EvalSeries(ctx context.Context, fromMs, toMs, stepMs int64) ([]EvalPoint, error)
	// EvalSeriesByGroup buckets scores per evaluator (groupBy "evaluator") or into
	// the single "all" line; a score passes when it reaches its own threshold.
	EvalSeriesByGroup(ctx context.Context, fromMs, toMs, stepMs int64, groupBy string) ([]EvalGroupPoint, error)
	// EvalScores lists scores for one evaluator (failedOnly = score < threshold).
	EvalScores(ctx context.Context, evaluator string, failedOnly bool, fromMs, toMs int64, limit int, app, system string) ([]EvalScore, error)
	// EvalScoresCount counts scores in a window (so the page can say "120 条"
	// instead of silently showing the first 100).
	EvalScoresCount(ctx context.Context, fromMs, toMs int64, app, system string) (int64, error)
	ScoresForTrace(ctx context.Context, traceID string) ([]EvalScore, error)
	// EvalScoreByID loads one score row by its id. ClickHouse's eval_scores has
	// no id column (it is keyed by evaluator+ts_ms), so it answers
	// ErrEvalScoreNoID there and DELETE-by-id is a SQLite-only path.
	EvalScoreByID(ctx context.Context, id int64) (*EvalScore, error)
	// DeleteEvalScore removes one score row. SQLite keys on the row id; ClickHouse
	// deletes the row matching the score's identity because it has none.
	DeleteEvalScore(ctx context.Context, s EvalScore) error
	EvalStats(ctx context.Context, fromMs int64, system string) ([]EvalEvaluatorStat, error)
	RecentScores(ctx context.Context, limit int) ([]EvalScore, error)
	// SpansByTraceIDs loads spans for a bounded trace set (hotspot analysis).
	SpansByTraceIDs(ctx context.Context, ids []string) ([]*model.Span, error)
	// Edges returns service->tool and service->model call relationships.
	Edges(ctx context.Context, f Filter) ([]Edge, error)
	// TopErrors groups failures by type + message prefix.
	TopErrors(ctx context.Context, f Filter, limit int) ([]ErrorGroup, error)
	// TracesForEval returns traces without a score for the given evaluator.
	TracesForEval(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error)
	// TracesForEvalOldest drains the backlog: high ingest rates otherwise push
	// older unscored traces out of the newest-N window forever (starvation).
	TracesForEvalOldest(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error)
	// TracesForEvalFresh covers the recent window, putting traces that have no
	// score at all first: a trace you just sent must not wait behind a backlog.
	TracesForEvalFresh(ctx context.Context, evaluator string, fromMs int64, limit int) ([]model.TraceSummary, error)

	// Alerting.
	AlertRules(ctx context.Context, tenant string) ([]AlertRule, error)
	SaveAlertRule(ctx context.Context, r *AlertRule) error
	DeleteAlertRule(ctx context.Context, id string) error
	Alerts(ctx context.Context, status string, limit int) ([]Alert, error)
	// AlertsInWindow 同 Alerts，但按 started_ms 限定时间窗（from/to <= 0 表示不限）。
	AlertsInWindow(ctx context.Context, status string, limit int, fromMs, toMs int64) ([]Alert, error)
	SaveAlert(ctx context.Context, a *Alert) error
	UpdateAlertStatus(ctx context.Context, id, status string) error
	Channels(ctx context.Context) ([]Channel, error)
	SaveChannel(ctx context.Context, c *Channel) error
	DeleteChannel(ctx context.Context, id string) error
	MarkChannelResult(ctx context.Context, id string, when int64, errMsg string) error
	Silences(ctx context.Context) ([]Silence, error)
	SaveSilence(ctx context.Context, s *Silence) error
	DeleteSilence(ctx context.Context, id string) error
	UpsertProblem(ctx context.Context, p *Problem) error
	// Prune enforces the retention policy (metadata/content days).
	Prune(ctx context.Context, metadataDays, contentDays int) error
	// PruneKeep deletes raw data older than keepMs (hour granularity), trims the
	// rollups, optionally VACUUMs, and reports what it did. It never touches the
	// control plane (alerts/problems/SLOs/dashboards/prompts live elsewhere).
	PruneKeep(ctx context.Context, keepMs int64, vacuum, dryRun bool) (PruneReport, error)
	// ScoresForTraces loads evaluation scores for a set of traces (session view).
	ScoresForTraces(ctx context.Context, traceIDs []string) ([]EvalScore, error)
	// Webhook delivery log (internal alerting platform hand-off).
	SaveWebhookDelivery(ctx context.Context, d WebhookDelivery) error
	ListWebhookDeliveries(ctx context.Context, limit int) ([]WebhookDelivery, error)
	// Pre-aggregation maintenance (SQLite implements; ClickHouse no-ops).
	Rollup(ctx context.Context, fromMs, toMs int64) error
	RepairGaps(ctx context.Context)
	RefreshRecent(ctx context.Context, minutes int)
	BackfillErrors(ctx context.Context)
	RollupLag(ctx context.Context) int64
	VerifyRollup(ctx context.Context, hours int) int
	// PromptUsage aggregates span traffic per registered prompt version.
	PromptUsage(ctx context.Context, f Filter) ([]PromptUsageRow, error)
	// AI investigations (assistive analysis records).
	SaveAIInvestigation(ctx context.Context, inv *AIInvestigation) error
	GetAIInvestigation(ctx context.Context, id string) (*AIInvestigation, error)
	ListAIInvestigations(ctx context.Context, limit int) ([]AIInvestigation, error)
	// RecordAITokenSpend books one platform-paid model call (copilot chat, eval
	// judge); AITokenSpendByCaller aggregates them per (caller, model).
	RecordAITokenSpend(ctx context.Context, s AITokenSpend) error
	AITokenSpendByCaller(ctx context.Context, fromMs, toMs int64) ([]AITokenSpendRow, error)
	// AIQualityStats aggregates the signals behind the AI-semantic alert rules
	// (eval pass rate, PII-redacted spans, LLM truncation).
	AIQualityStats(ctx context.Context, f Filter) (AIQualityStats, error)

	// SetProblemStatus transitions a problem (ack/close) and records the time.
	SetProblemStatus(ctx context.Context, id, status string, atMs int64) error
	SetProblemIgnore(ctx context.Context, id string, untilMs int64, reason string) error
	SetProblemAssignee(ctx context.Context, id, assignee string) error
	// AppendProblemEvent appends one timeline event (annotation, comment...).
	AppendProblemEvent(ctx context.Context, id string, ev ProblemEvent) error
	// CloseStaleProblems auto-closes problems not observed since olderThanMs.
	// Returns the number of rows closed.
	CloseStaleProblems(ctx context.Context, olderThanMs int64) (int64, error)

	// Audit.
	AppendAudit(ctx context.Context, e *AuditEntry) error
	AuditLog(ctx context.Context, f Filter) ([]AuditEntry, error)

	Close() error
}

// Whitelisted group-by columns. Anything outside this map is rejected.
var BreakdownFields = map[string]string{
	"service":       "service",
	"agent":         "agent",
	"kind":          "kind",
	"model":         "model",
	"tool":          "tool_name",
	"status":        "status",
	"env":           "env",
	"tenant":        "tenant",
	"team":          "team",
	"prompt":        "prompt_name",
	"provider":      "gen_ai_system",
	"finish_reason": "finish_reason",
	"user":          "user_id",
}

// PruneReport is what `obs prune` (and the retention worker) reports.
// SvcSys 是“某个服务在某个系统下”的观测结果。
type SvcSys struct {
	Service  string `json:"service"`
	System   string `json:"system"`
	Requests int64  `json:"requests"`
}

type PruneReport struct {
	KeepMs      int64 `json:"keep_ms"`
	Spans       int64 `json:"spans"`
	Traces      int64 `json:"traces"`
	Sessions    int64 `json:"sessions"`
	Metrics     int64 `json:"metrics_1m"`
	TraceRollup int64 `json:"trace_1m"`
	ToolRollup  int64 `json:"tool_1m"`
	EvalScores  int64 `json:"eval_scores"`
	BytesBefore int64 `json:"bytes_before"`
	BytesAfter  int64 `json:"bytes_after"`
	Vacuumed    bool  `json:"vacuumed"`
	DryRun      bool  `json:"dry_run"`
	DurationMs  int64 `json:"duration_ms"`
}

// WebhookDelivery is one attempt to deliver an alert event to the internal
// alerting platform. Kept so failures are visible and re-sendable.
type WebhookDelivery struct {
	ID          int64  `json:"id"`
	AlertID     string `json:"alert_id"`
	Fingerprint string `json:"fingerprint"`
	Event       string `json:"event"`
	Attempt     int    `json:"attempt"`
	Code        int    `json:"code"`
	Error       string `json:"error"`
	TsMs        int64  `json:"ts_ms"`
	Payload     string `json:"payload,omitempty"`
}
