package logs

import (
	"context"
	"testing"
)

// 游标分页的不变式：逐页拉完 == 一次性拉一页（5000 条），且 id 不重复、顺序不倒退。
//
// 为什么必须证明"逐页拼接 == 一次性拉取"：日志页每页只拉 500 条（前端上限），
// 一旦分页用了 offset，同窗口里新写入的记录会把窗口往后顶一位，用户就会看到
// 重复行、或者某些行永远翻不到。这个用例把"不重复、不遗漏"钉死。
func TestFixtureCursorPagination(t *testing.T) {
	src := NewFixture()
	ctx := context.Background()
	// 3 分钟窗口：304 条（无过滤）/ 46 条（ERROR）。limit 选成正好 3 页。
	window := func() Query {
		return Query{FromMs: 1_740_000_000_000, ToMs: 1_740_000_000_000 + 3*60_000}
	}

	cases := []struct {
		name  string
		q     Query
		limit int
		want  int // 期望页数
		total int
	}{
		{"全部日志", window(), 110, 3, 304},
		{"带 filter", func() Query { q := window(); q.Filter = `severity='ERROR'`; return q }(), 20, 3, 46},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			oneshot := c.q
			oneshot.Limit = 5000
			all, err := src.Rows(ctx, oneshot)
			if err != nil {
				t.Fatalf("oneshot: %v", err)
			}
			if len(all) != c.total {
				t.Fatalf("一次性拉取 %d 条，期望 %d（窗口/夹具变了就要更新本用例）", len(all), c.total)
			}

			var concat []Record
			seen := map[string]bool{}
			cursor := ""
			for page := 1; ; page++ {
				q := c.q
				q.Limit = c.limit
				q.Cursor = cursor
				res, err := src.RowsPage(ctx, q)
				if err != nil {
					t.Fatalf("page %d: %v", page, err)
				}
				if page == c.want {
					if res.NextCursor != "" {
						t.Fatalf("第 %d 页（末页）仍给了 nextCursor=%q", page, res.NextCursor)
					}
				} else if res.NextCursor == "" {
					t.Fatalf("第 %d 页就到底了，期望 %d 页", page, c.want)
				}
				for _, r := range res.Records {
					if seen[r.ID] {
						t.Fatalf("记录 %s 在分页结果里重复出现", r.ID)
					}
					seen[r.ID] = true
				}
				concat = append(concat, res.Records...)
				cursor = res.NextCursor
				if cursor == "" {
					if page != c.want {
						t.Fatalf("共 %d 页，期望 %d 页", page, c.want)
					}
					break
				}
				if page > c.want+1 {
					t.Fatalf("翻页没有终止（第 %d 页仍在给游标）", page)
				}
			}

			if len(concat) != len(all) {
				t.Fatalf("逐页总数 %d ≠ 一次性拉取 %d", len(concat), len(all))
			}
			// 拼接结果必须与一次性拉取逐条相同（同序），否则"翻页看得全"也是假的。
			for i := range all {
				if concat[i].ID != all[i].ID || concat[i].TimestampMs != all[i].TimestampMs {
					t.Fatalf("第 %d 条不一致：paged=%s/%d oneshot=%s/%d",
						i, concat[i].ID, concat[i].TimestampMs, all[i].ID, all[i].TimestampMs)
				}
			}
			// 顺序：时间严格不增，同毫秒内 id 降序（keyset 的位置定义）。
			for i := 1; i < len(concat); i++ {
				prev, cur := concat[i-1], concat[i]
				if prev.TimestampMs < cur.TimestampMs {
					t.Fatalf("第 %d 条时间倒退：%d < %d", i, prev.TimestampMs, cur.TimestampMs)
				}
				if prev.TimestampMs == cur.TimestampMs && prev.ID <= cur.ID {
					t.Fatalf("同毫秒内 id 未降序：%s <= %s", prev.ID, cur.ID)
				}
			}
			t.Logf("%s：%d 页 × %d 条 → 拼接 %d 条；一次性拉取 %d 条；重复 0", c.name, c.want, c.limit, len(concat), len(all))
		})
	}
}

// 坏游标是用户输入问题（上层翻译成 400），不能被当成"第一页"静默从头再拉。
func TestFixtureRejectsBadCursor(t *testing.T) {
	src := NewFixture()
	for _, bad := range []string{"abc", "123:", ":id", "0:id", "-5:id"} {
		_, err := src.RowsPage(context.Background(), Query{
			FromMs: 1_740_000_000_000, ToMs: 1_740_000_000_000 + 60_000, Limit: 10, Cursor: bad,
		})
		if err == nil {
			t.Fatalf("cursor=%q 应报错", bad)
		}
		if !IsQueryError(err) {
			t.Fatalf("cursor=%q 的错误不是 QueryError（会回 500）：%v", bad, err)
		}
	}
}
