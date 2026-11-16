package store

// AlertRule is a threshold rule evaluated against the rollups.
type AlertRule struct {
	ID          string            `json:"id"`
	Tenant      string            `json:"tenant"`
	Name        string            `json:"name"`
	Metric      string            `json:"metric"`     // error_rate|p95_latency|cost|tool_error_rate
	Comparator  string            `json:"comparator"` // > >= < <=
	Threshold   float64           `json:"threshold"`
	WindowS     int               `json:"window_s"`
	ForS        int               `json:"for_s"`    // how long the breach must persist
	Severity    string            `json:"severity"` // info|warning|critical
	Scope       map[string]string `json:"scope"`    // service/model/tool/tenant
	Channels    []string          `json:"channels"` // channel ids
	GroupBy     string            `json:"group_by"` // multi-alert: service|model|tool|agent
	NoData      string            `json:"no_data"`  // zero|last|nodata|nodata_notify|ok
	Enabled     bool              `json:"enabled"`
	LastFiredMs int64             `json:"last_fired_ms"`
}

// Alert is one firing/resolved event.
type Alert struct {
	ID        string  `json:"id"`
	RuleID    string  `json:"rule_id"`
	RuleName  string  `json:"rule_name"`
	Tenant    string  `json:"tenant"`
	Title     string  `json:"title"`
	Severity  string  `json:"severity"`
	Status    string  `json:"status"` // open|ack|closed
	Message   string  `json:"message"`
	Value     float64 `json:"value"`
	Threshold float64 `json:"threshold"`
	StartedMs int64   `json:"started_ms"`
	EndedMs   int64   `json:"ended_ms"`
	Silenced  bool    `json:"silenced"`
	Notified  bool    `json:"notified"`
	Group     string  `json:"group"` // multi-alert 的分组值
}

// Channel is a notification target (webhook / wecom / dingtalk / email).
type Channel struct {
	ID         string            `json:"id"`
	Name       string            `json:"name"`
	Type       string            `json:"type"`
	Config     map[string]string `json:"config"` // url, secret, to, ...
	Enabled    bool              `json:"enabled"`
	CreatedMs  int64             `json:"created_ms"`
	LastSentMs int64             `json:"last_sent_ms"`
	LastError  string            `json:"last_error"`
}

// Silence suppresses notifications matching the matchers within a time window
// (maintenance windows are just silences with a broad matcher).
type Silence struct {
	ID        string            `json:"id"`
	Matchers  map[string]string `json:"matchers"` // severity|rule_id|service|tenant
	StartMs   int64             `json:"start_ms"`
	EndMs     int64             `json:"end_ms"`
	Comment   string            `json:"comment"`
	Creator   string            `json:"creator"`
	CreatedMs int64             `json:"created_ms"`
}
