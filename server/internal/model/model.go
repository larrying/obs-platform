// Package model defines the core data model of Obs.
//
// The schema follows the OpenTelemetry GenAI semantic conventions
// (gen_ai.system, gen_ai.request.model, gen_ai.usage.*,
// gen_ai.response.finish_reasons) and extends them with the fields needed for
// cost accounting, quality evaluation and multi-tenant operation.
package model

import (
	"strings"
	"time"
)

// SpanKind classifies an agent span. Values map onto the "agent execution"
// model rather than plain RPC tracing.
type SpanKind string

const (
	KindAgent     SpanKind = "agent"
	KindLLM       SpanKind = "llm"
	KindTool      SpanKind = "tool"
	KindRetriever SpanKind = "retriever"
	KindEmbedding SpanKind = "embedding"
	KindChain     SpanKind = "chain"
	KindOther     SpanKind = "other"
)

// OTel span kind 的枚举名（小写）。它描述的是 span 在调用链里的**角色**
// （谁发起、谁被调），与上面的 SpanKind 是两件事：后者是 genai 语义
// （agent/llm/tool），由属性推断；前者是采集端直接给的，判定客户端出站调用时
// 以它为准。空串表示采集端没给（OTLP unspecified 也归空），不要写占位值：
// 占位值会让"非空即权威"的判定把没给值当成给了值。
const (
	SpanKindInternal = "internal"
	SpanKindServer   = "server"
	SpanKindClient   = "client"
	SpanKindProducer = "producer"
	SpanKindConsumer = "consumer"
)

// Status mirrors OTLP status codes.
type Status string

const (
	StatusUnset Status = "unset"
	StatusOK    Status = "ok"
	StatusError Status = "error"
)

// Event is a span event (tool output, guardrail trip, retry, ...).
type Event struct {
	Name       string         `json:"name"`
	TimeMs     int64          `json:"time_ms"`
	Attributes map[string]any `json:"attributes,omitempty"`
}

// Span is a single unit of agent work: an LLM call, a tool invocation, a
// retrieval step or a nested agent/chain.
type Span struct {
	Tenant string `json:"tenant"`
	Env    string `json:"env"`
	// Namespace 是命名空间（如「S支付平台」「S动卡空间」），来自 obs.namespace /
	// service.namespace / sys，缺失时由 service→namespace 映射表补齐。
	Namespace string `json:"namespace"`
	TraceID   string `json:"trace_id"`
	SpanID    string `json:"span_id"`
	ParentID  string `json:"parent_span_id"`

	SessionID string `json:"session_id"`
	UserID    string `json:"user_id"`

	Service string `json:"service"`
	Agent   string `json:"agent"`
	// AgentID/AgentType 只描述真实执行单元（agent），不从应用名或应用模式推导。
	AgentID   string `json:"agent_id"`
	AgentType string `json:"agent_type"`
	// App/AppID/AppMode 描述业务应用本身：App 是应用名（ml_app / Dify app_name），
	// AppID 保留稳定的应用 ID（Dify app_id），AppMode 是规范化后的应用模式
	// （workflow/chatflow/agent/text-generation）；三者都不冒充 agent 字段。
	App     string   `json:"app"`
	AppID   string   `json:"app_id"`
	AppMode string   `json:"app_mode"`
	Name    string   `json:"name"`
	Kind    SpanKind `json:"kind"`
	// SpanKind 是 OTel 的 span kind（internal/server/client/producer/consumer），
	// 来自 OTLP 的 SpanKind 字段，采集端没给时为空串。
	SpanKind string `json:"span_kind"`

	StartMs    int64 `json:"start_ms"`
	EndMs      int64 `json:"end_ms"`
	DurationMs int64 `json:"duration_ms"`

	Status    Status `json:"status"`
	ErrorType string `json:"error_type"`
	ErrorMsg  string `json:"error_msg"`

	// LLM specifics.
	GenAISystem  string  `json:"gen_ai_system"`
	Model        string  `json:"model"`
	InputTokens  int64   `json:"input_tokens"`
	OutputTokens int64   `json:"output_tokens"`
	CostUSD      float64 `json:"cost_usd"`
	FinishReason string  `json:"finish_reason"`

	// Tool / prompt specifics.
	ToolName      string `json:"tool_name"`
	PromptName    string `json:"prompt_name"`
	PromptVersion string `json:"prompt_version"`

	RetryCount int32 `json:"retry_count"`
	CacheHit   bool  `json:"cache_hit"`

	Attrs         map[string]any `json:"attributes,omitempty"`
	InputPreview  string         `json:"input_preview"`
	OutputPreview string         `json:"output_preview"`
	Events        []Event        `json:"events,omitempty"`

	// IngestedMs is set by the server, never by the client.
	IngestedMs int64 `json:"ingested_ms,omitempty"`
}

// IsRoot reports whether the span is the entry point of a trace.
func (s *Span) IsRoot() bool { return s.ParentID == "" }

// Normalize fills in defaults and enforces invariants so that downstream
// code never has to special-case missing values.
func (s *Span) Normalize(now time.Time) {
	if s.Tenant == "" {
		s.Tenant = "default"
	}
	if s.Env == "" {
		s.Env = "prod"
	}
	if s.Kind == "" {
		s.Kind = KindOther
	}
	if s.Status == "" {
		s.Status = StatusUnset
	}
	// Langfuse 把输入输出放在 langfuse.observation.input/output（trace 级在 trace.*）：
	// 不补这一段，接入 Langfuse 的链路在列表/瀑布里看不到 prompt 与回答。
	if s.Attrs != nil {
		if s.InputPreview == "" {
			for _, k := range []string{"langfuse.observation.input", "langfuse.trace.input"} {
				if v, ok := s.Attrs[k].(string); ok && v != "" {
					s.InputPreview = v
					break
				}
			}
		}
		if s.OutputPreview == "" {
			for _, k := range []string{"langfuse.observation.output", "langfuse.trace.output"} {
				if v, ok := s.Attrs[k].(string); ok && v != "" {
					s.OutputPreview = v
					break
				}
			}
		}
	}
	// Langfuse 用 observation.level 表达失败（ERROR/WARNING/DEFAULT）：
	// 不映射的话，Langfuse 接入的失败链路在错误率里永远是 0。
	if s.Status != StatusError && s.Attrs != nil {
		if lv, ok := s.Attrs["langfuse.observation.level"].(string); ok && strings.EqualFold(lv, "error") {
			s.Status = StatusError
			if s.ErrorType == "" {
				s.ErrorType = "langfuse_error"
			}
		}
	}
	if s.StartMs == 0 {
		s.StartMs = now.UnixMilli()
	}
	if s.EndMs < s.StartMs {
		s.EndMs = s.StartMs
	}
	s.DurationMs = s.EndMs - s.StartMs
	if s.IngestedMs == 0 {
		s.IngestedMs = now.UnixMilli()
	}
	if len(s.InputPreview) > 4096 {
		s.InputPreview = s.InputPreview[:4096]
	}
	if len(s.OutputPreview) > 4096 {
		s.OutputPreview = s.OutputPreview[:4096]
	}
}

// TraceSummary is the trace-level rollup used by the list views.
type TraceSummary struct {
	Tenant       string   `json:"tenant"`
	Env          string   `json:"env"`
	Namespace    string   `json:"namespace"`
	TraceID      string   `json:"trace_id"`
	Service      string   `json:"service"`
	Agent        string   `json:"agent"`
	AgentID      string   `json:"agent_id"`
	AgentType    string   `json:"agent_type"`
	App          string   `json:"app"`
	AppID        string   `json:"app_id"`
	AppMode      string   `json:"app_mode"`
	Name         string   `json:"name"`
	SessionID    string   `json:"session_id"`
	UserID       string   `json:"user_id"`
	StartMs      int64    `json:"start_ms"`
	EndMs        int64    `json:"end_ms"`
	DurationMs   int64    `json:"duration_ms"`
	SpanCount    int64    `json:"span_count"`
	ErrorCount   int64    `json:"error_count"`
	InputTokens  int64    `json:"input_tokens"`
	OutputTokens int64    `json:"output_tokens"`
	CostUSD      float64  `json:"cost_usd"`
	Status       Status   `json:"status"`
	Models       []string `json:"models"`
	Tools        []string `json:"tools"`
	// PreviewIn/PreviewOut 是这条链路里“最相关的一个 llm span”的输入/输出摘要。
	// LLM 观测的列表页如果没有这两列，看一句 prompt 就得进瀑布，等于没有列表。
	PreviewIn  string `json:"preview_in,omitempty"`
	PreviewOut string `json:"preview_out,omitempty"`
}

// TraceDetail contains the full waterfall plus derived aggregates.
type TraceDetail struct {
	Summary TraceSummary `json:"summary"`
	Spans   []*Span      `json:"spans"`
	// CriticalPathMs is the wall-clock time of the slowest root-to-leaf path,
	// i.e. the part of the trace that actually gates latency.
	CriticalPathMs int64 `json:"critical_path_ms"`
	// SelfTimeMs per span id: duration minus children durations.
	SelfTimeMs map[string]int64 `json:"self_time_ms"`
	// Bottleneck is the span id that contributes most self time.
	Bottleneck string `json:"bottleneck"`
}

// Session aggregates multi-turn interaction for business analysis.
type Session struct {
	Tenant    string `json:"tenant"`
	SessionID string `json:"session_id"`
	UserID    string `json:"user_id"`
	Agent     string `json:"agent"`
	// Type 是智能体类型（workflow/chatflow/agent）；Status 由 error_count 派生
	// （一个会话里只要有一条链路报错就是 error）。
	Type         string  `json:"type"`
	Status       string  `json:"status"`
	StartMs      int64   `json:"start_ms"`
	EndMs        int64   `json:"end_ms"`
	Turns        int64   `json:"turns"`
	Traces       int64   `json:"traces"`
	ErrorCount   int64   `json:"error_count"`
	InputTokens  int64   `json:"input_tokens"`
	OutputTokens int64   `json:"output_tokens"`
	CostUSD      float64 `json:"cost_usd"`
	// Satisfaction is derived from eval scores when available (-1 = unknown).
	Satisfaction float64 `json:"satisfaction"`
}

// TimePoint is one bucket of a time series.
type TimePoint struct {
	TsMs    int64   `json:"ts_ms"`
	Count   int64   `json:"count"`
	Errors  int64   `json:"errors"`
	AvgMs   float64 `json:"avg_ms"`
	P50     float64 `json:"p50"`
	P95     float64 `json:"p95"`
	P99     float64 `json:"p99"`
	Tokens  int64   `json:"tokens"`
	CostUSD float64 `json:"cost_usd"`
}

// Overview is the landing dashboard payload.
type Overview struct {
	FromMs   int64 `json:"from_ms"`
	ToMs     int64 `json:"to_ms"`
	Traces   int64 `json:"traces"`
	Spans    int64 `json:"spans"`
	Sessions int64 `json:"sessions"`
	// Errors = failed traces (trace level); SpanErrors = failed spans. Mixing
	// them produced a 77% "error rate" on a 22% incident.
	Errors     int64   `json:"errors"`
	SpanErrors int64   `json:"span_errors"`
	ErrorRate  float64 `json:"error_rate"`
	// AvgMs 是链路平均耗时（sum/count），与 p50/p95 互补：
	// "平均调用耗时" 是这类仪表盘的固定 KPI，拿 p95 顶替会让口径与明细对不上。
	AvgMs       float64 `json:"avg_ms"`
	P50         float64 `json:"p50"`
	P95         float64 `json:"p95"`
	P99         float64 `json:"p99"`
	Tokens      int64   `json:"tokens"`
	CostUSD     float64 `json:"cost_usd"`
	SuccessRate float64 `json:"success_rate"`
	// ToolSuccessRate / AvgTurns / AvgCost are task-level KPIs.
	ToolSuccessRate float64 `json:"tool_success_rate"`
	AvgTurns        float64 `json:"avg_turns"`
	AvgCost         float64 `json:"avg_cost"`
	CacheHitRate    float64 `json:"cache_hit_rate"`
}

// BreakdownRow is a generic group-by result (service, model, tool, ...).
type BreakdownRow struct {
	Key    string  `json:"key"`
	Count  int64   `json:"count"`
	Errors int64   `json:"errors"`
	AvgMs  float64 `json:"avg_ms"`
	P95    float64 `json:"p95"`
	Tokens int64   `json:"tokens"`
	// 输入/输出拆分：模型页与智能体页要分开展示（图 6 的两列），
	// 合计 tokens 保留，避免破坏既有调用方。
	TokensIn  int64   `json:"tokens_in"`
	TokensOut int64   `json:"tokens_out"`
	CostUSD   float64 `json:"cost_usd"`
	Share     float64 `json:"share"`
	Extra     string  `json:"extra,omitempty"`
}

// SLOStatus is the error-budget view of an availability objective.
type SLOStatus struct {
	Target        float64 `json:"target"` // e.g. 99.0
	WindowMs      int64   `json:"window_ms"`
	Requests      int64   `json:"requests"`
	Errors        int64   `json:"errors"`
	Availability  float64 `json:"availability"` // %
	BadEvents     int64   `json:"bad_events"`
	AllowedBad    int64   `json:"allowed_bad"`
	BudgetLeftPct float64 `json:"budget_left_pct"` // 100 = untouched, <0 = breached
	BurnRate      float64 `json:"burn_rate"`       // 1 = burning exactly as fast as allowed
	ShortWindowMs int64   `json:"short_window_ms"`
	ShortAvail    float64 `json:"short_availability"`
}

// PipelineStats describes the ingest pipeline health (platform view).
type PipelineStats struct {
	AcceptedSpans  int64   `json:"accepted_spans"`
	RejectedSpans  int64   `json:"rejected_spans"`
	QueueDepth     int64   `json:"queue_depth"`
	DroppedSpans   int64   `json:"dropped_spans"`
	FlushLatencyMs float64 `json:"flush_latency_ms"`
	IngestQPS      float64 `json:"ingest_qps"`
	RateLimited    int64   `json:"rate_limited"`
	SpoolBytes     int64   `json:"spool_bytes"`
	UptimeSeconds  int64   `json:"uptime_seconds"`
}
