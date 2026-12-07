package logstore

import (
	"context"
	"net/url"
	"sort"
	"strconv"

	"github.com/obsplatform/obs/server/internal/logs"
)

// wire* 类型只在本包内使用：obs-v1 的字段名（ts_ms / next_cursor）与
// logs.Record（timestamp_ms）不同，翻译只做一次，别让页面去猜两套名字。

type wireRow struct {
	ID             string            `json:"id"`
	TsMs           int64             `json:"ts_ms"`
	Severity       string            `json:"severity"`
	SeverityNumber int32             `json:"severity_number"`
	Body           string            `json:"body"`
	TraceID        string            `json:"trace_id"`
	SpanID         string            `json:"span_id"`
	Attributes     map[string]any    `json:"attributes"`
	Resource       map[string]string `json:"resource"`
}

func (w wireRow) record() logs.Record {
	return logs.Record{
		ID:             w.ID,
		TimestampMs:    w.TsMs,
		SeverityText:   w.Severity,
		SeverityNumber: w.SeverityNumber,
		Body:           w.Body,
		TraceID:        w.TraceID,
		SpanID:         w.SpanID,
		Attributes:     w.Attributes,
		Resource:       w.Resource,
	}
}

type rowsResponse struct {
	Rows       []wireRow `json:"rows"`
	NextCursor string    `json:"next_cursor"`
}

type aggregateResponse struct {
	Rows []wireAggregateRow `json:"rows"`
}

type wireAggregateRow struct {
	BucketMs int64             `json:"bucket_ms"`
	Group    map[string]string `json:"group"`
	Count    int64             `json:"count"`
}

type fieldsResponse struct {
	Fields []logs.Field `json:"fields"`
}

type contextResponse struct {
	Rows []wireRow `json:"rows"`
}

// RowsPage 取一页记录（新→旧由上游负责：契约规定了顺序，这里不重排）。
//
// 游标原样透传：Query.Cursor → cursor，响应 next_cursor → Page.NextCursor。
// 不解析也不重编——keyset 的编码方式归上游所有，我们一解析就绑死在某个版本上。
func (s *Store) RowsPage(ctx context.Context, q logs.Query) (logs.Page, error) {
	v := url.Values{}
	setWindow(v, q)
	if q.Filter != "" {
		v.Set("filter", q.Filter)
	}
	if q.Cursor != "" {
		v.Set("cursor", q.Cursor)
	}
	v.Set("limit", strconv.Itoa(s.pageLimit(q.Limit)))

	var resp rowsResponse
	if err := s.do(ctx, "/v1/logs", v, &resp); err != nil {
		return logs.Page{}, err
	}
	page := logs.Page{NextCursor: resp.NextCursor}
	if len(resp.Rows) > 0 {
		page.Records = make([]logs.Record, 0, len(resp.Rows))
		for _, w := range resp.Rows {
			page.Records = append(page.Records, w.record())
		}
	}
	return page, nil
}

// Rows 只返回记录；需要"还有没有下一页"用 RowsPage（CursorSource）。
func (s *Store) Rows(ctx context.Context, q logs.Query) ([]logs.Record, error) {
	page, err := s.RowsPage(ctx, q)
	return page.Records, err
}

// pageLimit 夹住 limit：调用方没给就用上限，给多了夹到上限。要更多数据就翻页，
// 靠一个巨大 limit 一次拉完会把上游内存打爆（上下文反查最容易踩到）。
func (s *Store) pageLimit(limit int) int {
	if limit <= 0 || limit > s.pageMax {
		return s.pageMax
	}
	return limit
}

func setWindow(v url.Values, q logs.Query) {
	v.Set("from_ms", strconv.FormatInt(q.FromMs, 10))
	v.Set("to_ms", strconv.FormatInt(q.ToMs, 10))
}

// Aggregate 返回聚合行。StepMs=0 时上游按整窗出一个桶（step_ms 显式传 0，
// 让"整窗"是请求里写明的语义，而不是靠上游的缺省值）；
// GroupBy 多值 = 多维分组（行里的 group 会带上所有这些字段）。
func (s *Store) Aggregate(ctx context.Context, q logs.Query) ([]logs.Row, error) {
	return s.aggregate(ctx, q, q.GroupBy)
}

func (s *Store) aggregate(ctx context.Context, q logs.Query, fields []string) ([]logs.Row, error) {
	v := url.Values{}
	setWindow(v, q)
	if q.Filter != "" {
		v.Set("filter", q.Filter)
	}
	for _, f := range fields {
		v.Add("group_by", f)
	}
	v.Set("step_ms", strconv.FormatInt(q.StepMs, 10))
	// limit 必须显式发：0 = 不截断（返回全部分组）。
	// 原因：facets/图表要自己算 TopN 和「其余 N」，如果让上游静默按默认 Top5 截断，
	// 我们拿到的分组和就不等于整窗行数，页面上的"命中数"与"分类统计"会互相矛盾。
	if q.Limit > 0 {
		v.Set("limit", strconv.Itoa(q.Limit))
	} else {
		v.Set("limit", "0")
	}

	var resp aggregateResponse
	if err := s.do(ctx, "/v1/logs/aggregate", v, &resp); err != nil {
		return nil, err
	}
	out := make([]logs.Row, 0, len(resp.Rows))
	for _, r := range resp.Rows {
		group := r.Group
		if group == nil {
			group = map[string]string{}
		}
		out = append(out, logs.Row{BucketMs: r.BucketMs, Group: group, Count: r.Count})
	}
	return out, nil
}

// AggregateFields 一次请求算出多个字段的分面（facets 侧栏）。
//
// 实现：把 fields 作为**重复的 group_by** 发给上游（一次扫描、多维分组），
// 再在本地按字段折叠成"每个字段自己的取值分布"。多维组合的行相加就是单字段计数，
// 所以折叠不丢数据，也不会与逐字段 Aggregate 的结果不一致（这是契约不变量 1）。
func (s *Store) AggregateFields(ctx context.Context, q logs.Query, fields []string) (map[string][]logs.Row, error) {
	// 去重：重复的 group_by 会让上游返回重复列，折叠时会双计。
	uniq := make([]string, 0, len(fields))
	seen := make(map[string]bool, len(fields))
	for _, f := range fields {
		if f == "" || seen[f] {
			continue
		}
		seen[f] = true
		uniq = append(uniq, f)
	}
	out := make(map[string][]logs.Row, len(uniq))
	if len(uniq) == 0 {
		return out, nil
	}

	rows, err := s.aggregate(ctx, q, uniq)
	if err != nil {
		return nil, err
	}

	type key struct {
		bucket int64
		value  string
	}
	aggs := make([]map[key]int64, len(uniq))
	for i := range aggs {
		aggs[i] = map[key]int64{}
	}
	for _, r := range rows {
		for i, f := range uniq {
			value, ok := r.Group[f]
			if !ok {
				// 上游没按该字段出列：不造一行空取值，那是假数据。
				continue
			}
			aggs[i][key{r.BucketMs, value}] += r.Count
		}
	}
	for i, f := range uniq {
		list := make([]logs.Row, 0, len(aggs[i]))
		for k, n := range aggs[i] {
			list = append(list, logs.Row{BucketMs: k.bucket, Group: map[string]string{f: k.value}, Count: n})
		}
		sort.Slice(list, func(a, b int) bool {
			if list[a].BucketMs != list[b].BucketMs {
				return list[a].BucketMs < list[b].BucketMs
			}
			return list[a].Group[f] < list[b].Group[f]
		})
		out[f] = list
	}
	return out, nil
}

// Fields 返回上游的字段字典（查询条补全与筛选下拉用）。
func (s *Store) Fields(ctx context.Context) ([]logs.Field, error) {
	var resp fieldsResponse
	if err := s.do(ctx, "/v1/logs/fields", nil, &resp); err != nil {
		return nil, err
	}
	if resp.Fields == nil {
		return []logs.Field{}, nil
	}
	return resp.Fields, nil
}

// Context 返回锚点前后各 n 条（顺序由上游负责，必须含锚点）。
// ID 要转义：日志 ID 里可能有 / 或空格，直接拼进 path 会打到别的路由上。
func (s *Store) Context(ctx context.Context, id string, before, after int) ([]logs.Record, error) {
	if before < 0 {
		before = 0
	}
	if after < 0 {
		after = 0
	}
	v := url.Values{
		"before": {strconv.Itoa(before)},
		"after":  {strconv.Itoa(after)},
	}
	var resp contextResponse
	if err := s.do(ctx, "/v1/logs/"+url.PathEscape(id)+"/context", v, &resp); err != nil {
		return nil, err
	}
	if len(resp.Rows) == 0 {
		return nil, nil
	}
	out := make([]logs.Record, 0, len(resp.Rows))
	for _, w := range resp.Rows {
		out = append(out, w.record())
	}
	return out, nil
}
