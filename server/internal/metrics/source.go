// Package metrics 提供统一的指标查询抽象。
//
// 本平台不负责指标接入与存储：采集与存储由公司既有的监控系统承担，这里只做
// "把 /api/v1/query 的 signal=metrics 翻译成对既有数据源的查询"。当前唯一实现是
// Prometheus 协议（prometheus.go），以后接别的后端也只加实现，不改调用方。
package metrics

import (
	"context"
	"errors"
)

// Query 是一次指标查询。
//
// Expr 是后端自己的表达式语言（Prometheus 即 PromQL）：本包**不解析、不改写**它 ——
// 维度、聚合、by()、rate() 全在表达式里，所以这里没有 groupBy/aggregations 字段。
type Query struct {
	Expr   string
	FromMs int64 // 含，range 查询的起点
	ToMs   int64 // 含，instant 查询的取值时刻
	// StepMs 是 range 查询的分辨率；0 表示这是一次 instant（单点）查询。
	StepMs int64
}

// Series 是一条时间序列。Points 用二元数组 [ts_ms, value]：
// 与 /api/v1/query 响应里的 series.points 同构，图表直接吃，且体积比对象小一半。
type Series struct {
	Labels map[string]string `json:"labels"`
	Points [][2]any          `json:"points"` // [int64 毫秒时间戳, float64 值]
}

// Source 是指标后端。
type Source interface {
	// Instant 在 Query.ToMs 时刻取一次值（Prometheus /api/v1/query）。
	Instant(ctx context.Context, q Query) ([]Series, error)
	// Range 在 [FromMs, ToMs] 上按 StepMs 取序列（Prometheus /api/v1/query_range）。
	Range(ctx context.Context, q Query) ([]Series, error)
}

// ErrUnavailable 表示指标数据源未配置。调用方据此返回 503 而不是一个"看起来成功的
// 空结果"——没配置和"配了但没有数据"是两件事，前端要给的操作也不一样。
// 错误文案就是 /api/v1/query 的 503 响应体。
type ErrUnavailable struct{}

func (ErrUnavailable) Error() string {
	return "指标数据源未配置：请设置 PROM_URL（Prometheus 协议）"
}

// IsUnavailable 判断 err 是否表示"没有配置指标数据源"。
func IsUnavailable(err error) bool {
	var u ErrUnavailable
	return errors.As(err, &u)
}
