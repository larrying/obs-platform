// Package infra 把基础设施四个只读页面（主机 / 容器 / 数据库 / 中间件）需要的聚合
// 口径翻译成对公司既有指标系统（Prometheus 协议）的查询。
//
// 本平台不接入、也不存储这些指标：这里只有固定的 PromQL 表达式，以及"把多条序列
// 按 instance / 容器归并成一行"的合并逻辑，没有落库、没有缓存。每条口径都写在常量
// 旁边，可以直接拿到 Prometheus 控制台手算核对。
//
// 两条贯穿全包的约定：
//   - 指标缺失时字段给 null（*float64 指针），不是 0：0 QPS 和"没采到 QPS"是两件
//     不同的事，用 0 顶替会让页面把"没接入"显示成"很健康"。
//   - 枚举不到任何实例时返回空切片而不是 nil：JSON 里是 [] 而不是 null，前端不必
//     区分 null 与空数组。
package infra

import (
	"context"
	"regexp"
	"sort"
	"strings"

	"github.com/obsplatform/obs/server/internal/metrics"
)

// Client 用同一个 metrics.Source 实例跑一个页面的全部查询：一个请求只构造一次
// 客户端，不为"取 cpu""取内存"各新建一个源（那会各建一个 http.Client）。
type Client struct{ src metrics.Source }

// NewClient 包装一个已构造好的指标源（未配置时调用方已经拿到 ErrUnavailable）。
func NewClient(src metrics.Source) *Client { return &Client{src: src} }

// Point 是详情折线上的一点。
// 这里用对象 {ts,v} 而不是 /api/v1/query 的二元数组：基础设施页面的折线只有四条，
// 体积不是瓶颈，字段名让前端不必记位置。
type Point struct {
	TS int64   `json:"ts"`
	V  float64 `json:"v"`
}

// 状态取值。三个页面共用同一套词：主机 up/down，容器 running/pending/terminated。
const (
	statusUp         = "up"
	statusDown       = "down"
	statusRunning    = "running"
	statusPending    = "pending"
	statusTerminated = "terminated"
	statusUnknown    = "unknown"
)

// instanceNamePattern 是 instance 标签的合法形态（10.0.0.1:9100、node-a.internal）。
// 名字会被拼进 PromQL 的 instance="…" 匹配器，所以必须在这里拦住引号、反斜杠、
// 花括号 —— 否则 /api/v1/infra/hosts/{name} 就是一个表达式注入点。
var instanceNamePattern = regexp.MustCompile(`^[A-Za-z0-9._:-]+$`)

// ValidInstanceName 判断主机名（instance 标签值）是否合法。
func ValidInstanceName(name string) bool { return instanceNamePattern.MatchString(name) }

// instant 执行一次 instant 查询，取值时刻是 toMs（窗口右端）。
func (c *Client) instant(ctx context.Context, expr string, toMs int64) ([]metrics.Series, error) {
	return c.src.Instant(ctx, metrics.Query{Expr: expr, FromMs: toMs, ToMs: toMs})
}

// instantBy 执行一次 instant 查询并按 key 归并成 key → 值。
// 同一 key 出现多条序列时取最大值：正常情况 by() 已经保证唯一，这里只是不让
// 上游的重复序列把同一个字段覆盖成"最后一次迭代"的随机值。
func (c *Client) instantBy(ctx context.Context, expr string, toMs int64, key func(map[string]string) string) (map[string]float64, error) {
	series, err := c.instant(ctx, expr, toMs)
	if err != nil {
		return nil, err
	}
	out := make(map[string]float64, len(series))
	for _, s := range series {
		k := key(s.Labels)
		if k == "" {
			continue
		}
		v, ok := lastValue(s)
		if !ok {
			continue
		}
		if old, seen := out[k]; !seen || v > old {
			out[k] = v
		}
	}
	return out, nil
}

// firstLabels 返回第一条序列的标签：详情页用它拿 nodename / machine 之类的身份信息。
// 没有序列时返回 nil，调用方据此退化到别的枚举指标。
func (c *Client) firstLabels(ctx context.Context, expr string, toMs int64) (map[string]string, error) {
	series, err := c.instant(ctx, expr, toMs)
	if err != nil {
		return nil, err
	}
	if len(series) == 0 {
		return nil, nil
	}
	return series[0].Labels, nil
}

// rangePoints 执行一次 range 查询并把所有序列的点并成一条按时间升序的折线。
// 这里的表达式都带 by(instance)/by(container…) 聚合，正常情况下只返回一条序列；
// 真有多条（上游没按口径聚合）时并在一起，比悄悄丢掉几条更容易发现问题。
func (c *Client) rangePoints(ctx context.Context, expr string, fromMs, toMs, stepMs int64) ([]Point, error) {
	series, err := c.src.Range(ctx, metrics.Query{Expr: expr, FromMs: fromMs, ToMs: toMs, StepMs: stepMs})
	if err != nil {
		return nil, err
	}
	out := []Point{}
	for _, s := range series {
		out = append(out, pointsOf(s)...)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TS < out[j].TS })
	return out, nil
}

// lastValue 取一条序列的最后一点；NaN/±Inf 已经在 metrics 层丢掉，所以这里
// 拿到的都是可以写进 JSON 的数。
func lastValue(s metrics.Series) (float64, bool) {
	for i := len(s.Points) - 1; i >= 0; i-- {
		if v, ok := s.Points[i][1].(float64); ok {
			return v, true
		}
	}
	return 0, false
}

// pointsOf 把 metrics.Series 的 [ms, v] 二元数组转成 Point 对象。
func pointsOf(s metrics.Series) []Point {
	out := make([]Point, 0, len(s.Points))
	for _, p := range s.Points {
		ts, ok := p[0].(int64)
		if !ok {
			continue
		}
		v, ok := p[1].(float64)
		if !ok {
			continue
		}
		out = append(out, Point{TS: ts, V: v})
	}
	return out
}

// joinLabels 用 \x00 拼归并键：Pod / 容器名里不可能出现控制字符，分隔符不会与取值
// 冲突。任一必需标签为空时返回 false —— 没有身份的序列丢掉，比把一堆无名序列归到
// 同一个空键下更安全。
func joinLabels(labels map[string]string, names ...string) (string, bool) {
	var b strings.Builder
	for i, n := range names {
		v := labels[n]
		if v == "" {
			return "", false
		}
		if i > 0 {
			b.WriteByte(0)
		}
		b.WriteString(v)
	}
	return b.String(), true
}

// instanceOf 取序列的实例名：优先 instance，退化到 job。
// 主机列表的 name 与 /api/v1/infra/hosts/{name} 的 {name} 是同一个值。
func instanceOf(labels map[string]string) string {
	if v := labels["instance"]; v != "" {
		return v
	}
	return labels["job"]
}

// pick 把归并结果变成可空字段：key 不存在 → nil（JSON null），存在 → 指针。
func pick(m map[string]float64, key string) *float64 {
	v, ok := m[key]
	if !ok {
		return nil
	}
	return &v
}

// upStatus 把 up 类指标的值翻译成状态：1=up、0=down，其余（含没采到值）unknown。
func upStatus(v float64, ok bool) string {
	if !ok {
		return statusUnknown
	}
	switch v {
	case 1:
		return statusUp
	case 0:
		return statusDown
	}
	return statusUnknown
}
