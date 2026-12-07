package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/logs"
)

// POST /api/v1/query（signal=logs, requestType=rows）的游标契约：
//   - 第一页不带 cursor；返回 nextCursor；
//   - 带上上一页的 nextCursor 取下一页，逐页拼接不重复、不遗漏；
//   - 最后一页 nextCursor 是空串（前端据此停止翻页）。
func TestQueryLogsCursorPagination(t *testing.T) {
	s := &Server{logs: logs.NewFixture()}
	const from, to = 1_740_000_000_000, 1_740_000_000_000 + 3*60_000
	// 这个窗口共 304 条，limit=110 → 正好 3 页。
	const limit = 110

	type page struct {
		Type  string        `json:"type"`
		Rows  []logs.Record `json:"rows"`
		Next  string        `json:"nextCursor"`
		Stats queryStats    `json:"stats"`
	}
	get := func(cursor string) (page, string) {
		t.Helper()
		body := `{"signal":"logs","from":` + itoa(from) + `,"to":` + itoa(to) +
			`,"limit":` + itoa(limit) + `,"requestType":"rows"`
		if cursor != "" {
			body += `,"cursor":"` + cursor + `"`
		}
		body += "}"
		rec := postQuery(t, s, body)
		if rec.Code != http.StatusOK {
			t.Fatalf("status = %d, body = %s", rec.Code, rec.Body.String())
		}
		var p page
		if err := json.Unmarshal(rec.Body.Bytes(), &p); err != nil {
			t.Fatalf("decode: %v (%s)", err, rec.Body.String())
		}
		return p, rec.Body.String()
	}

	var all []logs.Record
	seen := map[string]bool{}
	cursor := ""
	for i := 1; ; i++ {
		p, raw := get(cursor)
		if p.Type != "rows" {
			t.Fatalf("type = %q, want rows", p.Type)
		}
		if len(p.Rows) > limit {
			t.Fatalf("第 %d 页 %d 条，超过 limit %d", i, len(p.Rows), limit)
		}
		for _, r := range p.Rows {
			if seen[r.ID] {
				t.Fatalf("第 %d 页出现重复记录 %s", i, r.ID)
			}
			seen[r.ID] = true
		}
		all = append(all, p.Rows...)
		if p.Next == "" {
			if !strings.Contains(raw, `"nextCursor":""`) {
				t.Fatalf("末页应显式回空串 nextCursor（便于前端判断到底），body = %s", raw)
			}
			if i != 3 {
				t.Fatalf("共翻了 %d 页，期望 3 页", i)
			}
			break
		}
		if len(p.Rows) != limit {
			t.Fatalf("第 %d 页只有 %d 条却给了 nextCursor", i, len(p.Rows))
		}
		cursor = p.Next
		if i > 5 {
			t.Fatal("翻页没有终止")
		}
	}
	if len(all) != 304 {
		t.Fatalf("逐页拼接 %d 条，want 304（= 同窗口一次拉 5000 条的条数）", len(all))
	}
}

// 坏游标必须 400：静默当成第一页会让"翻页"看起来成功但内容原地不动。
func TestQueryLogsBadCursorIs400(t *testing.T) {
	s := &Server{logs: logs.NewFixture()}
	rec := postQuery(t, s, `{"signal":"logs","from":1740000000000,"to":1740000180000,"limit":10,`+
		`"requestType":"rows","cursor":"not-a-cursor"}`)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400; body = %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "游标") {
		t.Fatalf("body = %s, want 提示游标非法", rec.Body.String())
	}
}

// itoa 只在测试里拼 JSON 用。
func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	var buf [20]byte
	i := len(buf)
	for v > 0 {
		i--
		buf[i] = byte('0' + v%10)
		v /= 10
	}
	return string(buf[i:])
}
