// Package metricquery contains the execution-side subset of Grafana's
// Prometheus data query contract. It deliberately has no independent query
// language: PromQuery.Expr is PromQL and expression targets use Grafana's
// __expr__ datasource shape.
package metricquery

const (
	DataSourcePrometheus = "prometheus"
	DataSourceExpression = "__expr__"

	MaxExpressionBytes = 8 << 10
	MaxQueries         = 8
	MaxTargets         = 10
	MaxPanels          = 24
	MaxSeries          = 200
	MaxPanelSeries     = 100
	MaxDataPoints      = 500
	MinDataPoints      = 50
	HardMaxDataPoints  = 2000
	MaxInspectWindowMs = 30 * 60 * 1000
)

// DatasourceRef matches Grafana's DataSourceRef shape stored in panel
// targets and Explore queries.
type DatasourceRef struct {
	Type string `json:"type,omitempty"`
	UID  string `json:"uid,omitempty"`
}

// PromQuery is the Grafana Prometheus target shape used by panel JSON,
// Explore state, Saved Views and the platform query endpoint. Builder and
// Code are editor modes over the same Expr field; there is no second wire
// representation.
type PromQuery struct {
	RefID           string         `json:"refId"`
	Datasource      *DatasourceRef `json:"datasource,omitempty"`
	Expr            string         `json:"expr"`
	Range           bool           `json:"range,omitempty"`
	Instant         bool           `json:"instant,omitempty"`
	RangeAndInstant bool           `json:"rangeAndInstant,omitempty"`
	Format          string         `json:"format,omitempty"`
	LegendFormat    string         `json:"legendFormat,omitempty"`
	EditorMode      string         `json:"editorMode,omitempty"`
	Exemplar        bool           `json:"exemplar,omitempty"`
	Hinting         bool           `json:"hinting,omitempty"`
	Interval        string         `json:"interval,omitempty"`
	IntervalMs      int64          `json:"intervalMs,omitempty"`
	MaxDataPoints   int            `json:"maxDataPoints,omitempty"`
	Hide            bool           `json:"hide,omitempty"`
	Disabled        bool           `json:"disabled,omitempty"`

	// Grafana server-side expression target fields. Only type "math" is
	// supported by this platform, and only when datasource is __expr__.
	Type       string `json:"type,omitempty"`
	Expression string `json:"expression,omitempty"`
}

func (q PromQuery) IsExpression() bool {
	if q.Datasource != nil && q.Datasource.Type == DataSourceExpression {
		return true
	}
	return q.Type != "" && stringsTrim(q.Expression) != ""
}

func (q PromQuery) SourceType() string {
	if q.Datasource == nil {
		return ""
	}
	return q.Datasource.Type
}

func stringsTrim(v string) string {
	for len(v) > 0 && (v[0] == ' ' || v[0] == '\t' || v[0] == '\n' || v[0] == '\r') {
		v = v[1:]
	}
	for len(v) > 0 {
		n := len(v) - 1
		if v[n] == ' ' || v[n] == '\t' || v[n] == '\n' || v[n] == '\r' {
			v = v[:n]
			continue
		}
		break
	}
	return v
}

// VarValue preserves Grafana's scoped variable conventions. Multi values
// interpolate as a Prometheus regex alternation.
type VarValue struct {
	Values []string `json:"values"`
	Text   []string `json:"text,omitempty"`
	Multi  bool     `json:"multi,omitempty"`
}

// QueryRequest is the execution envelope for a batch of targets. Field names
// intentionally follow Grafana's DataQueryRequest where the HTTP API has a
// direct equivalent.
type QueryRequest struct {
	RequestID     string              `json:"requestId,omitempty"`
	From          int64               `json:"from"`
	To            int64               `json:"to"`
	IntervalMs    int64               `json:"intervalMs,omitempty"`
	MaxDataPoints int                 `json:"maxDataPoints,omitempty"`
	ScopedVars    map[string]VarValue `json:"scopedVars,omitempty"`
	Targets       []PromQuery         `json:"targets"`
}

type PlanContext struct {
	FromMs        int64
	ToMs          int64
	IntervalMs    int64
	MaxDataPoints int
	SeriesLimit   int
}

// PlannedQuery is an execution plan, not a new query protocol. It only adds
// limits and effective timing to the original PromQuery expression.
type PlannedQuery struct {
	RefID          string
	Expr           string
	FromMs         int64
	ToMs           int64
	StepMs         int64
	MaxDataPoints  int
	SeriesLimit    int
	Instant        bool
	Expression     bool
	ExpressionType string
	OriginalTarget PromQuery
	Warnings       []string
}

type Series struct {
	RefID  string            `json:"refId,omitempty"`
	Name   string            `json:"name,omitempty"`
	Labels map[string]string `json:"labels"`
	Points [][2]any          `json:"points"`
}

type QueryError struct {
	Status  int    `json:"status"`
	Message string `json:"message"`
}

type ResultMeta struct {
	Source          string `json:"source"`
	EffectiveStepMs int64  `json:"effectiveStepMs,omitempty"`
	SeriesReturned  int    `json:"seriesReturned"`
	SeriesLimit     int    `json:"seriesLimit"`
	DataPoints      int    `json:"dataPoints"`
	Truncated       bool   `json:"truncated"`
	Deduped         bool   `json:"deduped"`
	DurationMs      int64  `json:"durationMs"`
}

type QueryResult struct {
	RefID    string      `json:"refId"`
	State    string      `json:"state"` // done | empty | error | cancelled
	Type     string      `json:"type"`  // series | scalar
	Series   []Series    `json:"series"`
	Scalar   *float64    `json:"scalar"`
	Warnings []string    `json:"warnings"`
	Error    *QueryError `json:"error"`
	Meta     ResultMeta  `json:"meta"`
}

func EmptyResult(refID string) QueryResult {
	return QueryResult{
		RefID:    refID,
		State:    "empty",
		Type:     "series",
		Series:   []Series{},
		Warnings: []string{},
		Meta:     ResultMeta{Source: DataSourcePrometheus, SeriesLimit: MaxSeries},
	}
}

func ErrorResult(refID string, status int, message string, durationMs int64) QueryResult {
	r := EmptyResult(refID)
	r.State = "error"
	r.Error = &QueryError{Status: status, Message: message}
	r.Meta.DurationMs = durationMs
	return r
}
