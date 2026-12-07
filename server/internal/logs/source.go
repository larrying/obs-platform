// Package logs 提供统一的日志查询抽象。
//
// 背景：本平台此前只摄入 trace（POST /v1/logs 返回 501），日志页全是前端 mock。
// 要做到"发一条 OTLP 数据、日志相关功能端到端可用"，必须先有真实的日志源。
// 内部日志系统的接口尚未提供，所以这里先定义 Source 接口 + 确定性 fixture 实现；
// 接口到位后新增一个 internal 实现即可，调用方（/api/v1/query）不用改。
package logs

import (
	"context"
	"errors"
)

// Query 是一次日志查询。所有字段都可缺省，缺省即"不限"。
type Query struct {
	FromMs int64 // 含
	ToMs   int64 // 不含
	// Filter 是我们自己的过滤 DSL，例如 severity='ERROR' AND service='api-gateway'。
	// 语法由各 Source 实现自行解释：fixture 支持等值/包含/AND，
	// 内部日志系统可以直接翻译成它自己的查询语言。
	Filter  string
	GroupBy []string // 字段名，按顺序出列
	// StepMs > 0 表示按时间分桶（时间序列）；= 0 表示整窗一个值。
	StepMs int64
	// Limit 限制返回行数（Rows）或分组数（Aggregate）。
	Limit int
	// Cursor 是上一页返回的 Page.NextCursor（空串 = 第一页）。
	// 分页用 (timestamp_ms, id) 做 keyset，不用 offset：日志是边写边读的，
	// offset 会随着新行插入而重复或漏行。游标只在**同一窗口 + 同一 filter**下有意义。
	Cursor string
}

// Record 是一条日志，字段名沿用 OTel 日志数据模型，方便和 trace 关联。
type Record struct {
	ID             string            `json:"id"`
	TimestampMs    int64             `json:"timestamp_ms"`
	SeverityText   string            `json:"severity"`
	SeverityNumber int32             `json:"severity_number"`
	Body           string            `json:"body"`
	TraceID        string            `json:"trace_id,omitempty"`
	SpanID         string            `json:"span_id,omitempty"`
	Attributes     map[string]any    `json:"attributes,omitempty"` // 记录级属性（string/int64/float64/bool）
	Resource       map[string]string `json:"resource,omitempty"`   // 资源属性（字符串）
}

// Row 是一行聚合结果：分桶时间 + 分组维度 + 计数。
type Row struct {
	BucketMs int64             `json:"bucket_ms"`
	Group    map[string]string `json:"group"`
	Count    int64             `json:"count"`
}

// Page 是一页记录（新→旧）加上下一页游标。
// NextCursor 为空串表示没有下一页（不能因为“这页刚好取满”就认为还有：
// 那样前端会多拉一次空页，而“翻到最后一页”和“后端没实现游标”就分不清了）。
type Page struct {
	Records    []Record
	NextCursor string
}

// CursorSource 是可选能力：支持游标分页的源一次返回一页**并且**告诉调用方
// 还有没有下一页（Query.Cursor 进来，Page.NextCursor 出去）。
//
// 为什么不是改 Source.Rows 的签名：Rows 只返回记录，调用方无法区分
// “刚好取满最后一页”和“后面还有”，只能返回一个永远非空的游标，前端就得多拉
// 一次空页才知道到底了。游标是这个源的能力，不是所有源都实现得了。
type CursorSource interface {
	RowsPage(ctx context.Context, q Query) (Page, error)
}

// Source 是日志后端。Aggregate 与 Rows 接收同一个 Query，
// 保证"图表上的数"与"列表里的行"描述的是同一批记录。
type Source interface {
	Aggregate(ctx context.Context, q Query) ([]Row, error)
	Rows(ctx context.Context, q Query) ([]Record, error)
	// Fields 返回可用于筛选/分组的字段字典。
	Fields(ctx context.Context) ([]Field, error)
	// Context 返回某条日志前后各 n 条（同一来源，按时间序）。
	Context(ctx context.Context, id string, before, after int) ([]Record, error)
}

// FilterError 表示过滤表达式本身有问题（字段不支持、语法坏）。
// 上层应把它翻译成 400，而不是 500 —— 这类错误是用户输入问题，不是服务故障。
type FilterError struct{ Msg string }

func (e *FilterError) Error() string { return e.Msg }

// IsFilterError 判断错误是否为过滤表达式错误。
func IsFilterError(err error) bool {
	var fe *FilterError
	return errors.As(err, &fe)
}

// FieldAggregator 是可选能力：一次扫描把多个字段的聚合一起算出来。
// facets 侧栏要 5~8 个字段，逐字段调 Aggregate 会把同一个时间窗重复扫 5~8 遍——
// 在 3.5GB 机器上这是压垮 obs 的主因（一次性请求就能产生几十万次分配）。
type FieldAggregator interface {
	AggregateFields(ctx context.Context, q Query, fields []string) (map[string][]Row, error)
}

// Field 是字段字典的一项。
type Field struct {
	Name string `json:"name"`
	Type string `json:"type"` // string | number | bool
}

// EmptySource 在没有任何日志源时使用：如实回答"没有日志"。
type EmptySource struct{}

func (EmptySource) Aggregate(context.Context, Query) ([]Row, error)             { return nil, nil }
func (EmptySource) Rows(context.Context, Query) ([]Record, error)               { return nil, nil }
func (EmptySource) Fields(context.Context) ([]Field, error)                     { return nil, nil }
func (EmptySource) Context(context.Context, string, int, int) ([]Record, error) { return nil, nil }
