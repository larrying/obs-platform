package logs

import (
	"context"
	"testing"
)

// 固定窗口 [60000ms, 120000ms] 覆盖第 1、2 分钟。
// 断言"同一查询结果稳定 + 分组之和 = 总数 = 分桶之和"，
// 这三条成立，页面上的数字就能被手算核对。
func TestFixtureDeterministic(t *testing.T) {
	src := NewFixture()
	q := Query{FromMs: 60_000, ToMs: 120_000}

	rows, err := src.Aggregate(context.Background(), q)
	if err != nil {
		t.Fatalf("Aggregate: %v", err)
	}
	var total int64
	for _, r := range rows {
		total += r.Count
	}
	if total <= 0 {
		t.Fatalf("窗口内应有日志，得到 %d", total)
	}

	again, _ := src.Aggregate(context.Background(), q)
	var total2 int64
	for _, r := range again {
		total2 += r.Count
	}
	if total != total2 {
		t.Fatalf("同查询两次结果不一致：%d vs %d", total, total2)
	}

	// 分组之和
	grouped, _ := src.Aggregate(context.Background(), Query{FromMs: 60_000, ToMs: 120_000, GroupBy: []string{"severity"}})
	var sum int64
	for _, r := range grouped {
		sum += r.Count
	}
	if sum != total {
		t.Fatalf("分组之和 %d ≠ 总数 %d", sum, total)
	}

	// 分桶之和
	bucketed, _ := src.Aggregate(context.Background(), Query{FromMs: 60_000, ToMs: 120_000, StepMs: 60_000})
	var bsum int64
	for _, r := range bucketed {
		bsum += r.Count
	}
	if bsum != total {
		t.Fatalf("分桶之和 %d ≠ 总数 %d", bsum, total)
	}
}

// 过滤必须真的生效，否则界面上的筛选是假的。
func TestFixtureFilter(t *testing.T) {
	src := NewFixture()
	base := Query{FromMs: 60_000, ToMs: 3_600_000}
	sum := func(q Query) int64 {
		rows, _ := src.Aggregate(context.Background(), q)
		var n int64
		for _, r := range rows {
			n += r.Count
		}
		return n
	}
	all := sum(base)
	errOnly := sum(Query{FromMs: base.FromMs, ToMs: base.ToMs, Filter: `severity='ERROR'`})
	if errOnly == 0 || errOnly >= all {
		t.Fatalf("severity 过滤未生效：ERROR %d / 全部 %d", errOnly, all)
	}
	svc := sum(Query{FromMs: base.FromMs, ToMs: base.ToMs, Filter: `service='payment-service'`})
	if svc == 0 || svc >= all {
		t.Fatalf("service 过滤未生效：%d / %d", svc, all)
	}
	// raw 行：时间落在窗口内、字段齐全
	recs, err := src.Rows(context.Background(), Query{FromMs: base.FromMs, ToMs: base.ToMs, Limit: 20})
	if err != nil {
		t.Fatalf("Rows: %v", err)
	}
	if len(recs) == 0 || len(recs) > 20 {
		t.Fatalf("Limit 未生效：%d 行", len(recs))
	}
	for _, r := range recs {
		if r.TimestampMs < base.FromMs || r.TimestampMs >= base.ToMs {
			t.Fatalf("raw 行时间越界：%d", r.TimestampMs)
		}
		if r.Body == "" || r.Resource["service"] == "" {
			t.Fatalf("raw 行缺字段：%+v", r)
		}
	}
	// 上下文：以某条为锚点，前后各取 2 条
	anchor := recs[0]
	ctxRows, _ := src.Context(context.Background(), anchor.ID, 2, 2)
	if len(ctxRows) == 0 {
		t.Fatalf("上下文为空")
	}
	found := false
	for _, r := range ctxRows {
		if r.ID == anchor.ID {
			found = true
		}
	}
	if !found {
		t.Fatalf("上下文里没有锚点自身")
	}
	if len(ctxRows) > 5 {
		t.Fatalf("上下文超过 before+after+1：%d", len(ctxRows))
	}
}
