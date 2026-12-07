package logstore

import (
	"context"
	"net/http"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/logs"
)

// 错误映射是适配层的核心语义：上游的每个失败都必须变成页面能正确解释的错误，
// 绝不能变成"空结果"（页面会把空结果画成"这段时间没有日志"）。

// TestBadRequestBecomesFilterError: 上游 400 → *logs.FilterError（上层回 400）。
func TestBadRequestBecomesFilterError(t *testing.T) {
	o := newObsV1(t)
	o.fail = func(w http.ResponseWriter, r *http.Request) bool {
		w.WriteHeader(http.StatusBadRequest)
		_, _ = w.Write([]byte(`{"error":"unknown filter field: foo"}`))
		return true
	}
	st := o.newStore(t, Config{})

	rows, err := st.Rows(context.Background(), logs.Query{FromMs: 1, ToMs: 2, Filter: "foo='bar'"})
	if err == nil {
		t.Fatalf("Rows returned %v, nil error; want FilterError", rows)
	}
	if !logs.IsFilterError(err) {
		t.Fatalf("err = %v (%T), want *logs.FilterError", err, err)
	}
	if !strings.Contains(err.Error(), "unknown filter field") {
		t.Fatalf("FilterError Msg = %q, want 上游原因透传", err.Error())
	}
	// 聚合侧走同一条映射。
	if _, err := st.Aggregate(context.Background(), logs.Query{FromMs: 1, ToMs: 2, Filter: "foo='bar'"}); !logs.IsFilterError(err) {
		t.Fatalf("Aggregate err = %v, want *logs.FilterError", err)
	}
}

// TestUnauthorizedExplainsToken: 401/403 必须是"鉴权失败，检查 OBS_LOG_TOKEN"，
// 而不是一个看不出原因的 500。
func TestUnauthorizedExplainsToken(t *testing.T) {
	for _, status := range []int{http.StatusUnauthorized, http.StatusForbidden} {
		o := newObsV1(t)
		o.fail = func(w http.ResponseWriter, r *http.Request) bool {
			w.WriteHeader(status)
			return true
		}
		st := o.newStore(t, Config{})

		recs, err := st.Rows(context.Background(), logs.Query{FromMs: 1, ToMs: 2})
		if err == nil || len(recs) != 0 {
			t.Fatalf("HTTP %d: Rows = %v, %v; want error", status, recs, err)
		}
		if !strings.Contains(err.Error(), "日志源鉴权失败，检查 OBS_LOG_TOKEN") {
			t.Fatalf("HTTP %d: err = %q", status, err.Error())
		}
		if logs.IsFilterError(err) {
			t.Fatalf("HTTP %d: 鉴权失败不能当过滤错误", status)
		}
	}
}

// TestRateLimitedRetriesOnce: 429 只重试一次，重试成功后照常返回数据。
func TestRateLimitedRetriesOnce(t *testing.T) {
	o := newObsV1(t)
	o.pages[""] = rowsResponse{Rows: []wireRow{row("a", 1000, "after retry")}}
	var calls int32
	o.fail = func(w http.ResponseWriter, r *http.Request) bool {
		if atomic.AddInt32(&calls, 1) == 1 {
			w.Header().Set("Retry-After", "0")
			w.WriteHeader(http.StatusTooManyRequests)
			return true
		}
		return false
	}
	st := o.newStore(t, Config{})

	recs, err := st.Rows(context.Background(), logs.Query{FromMs: 1, ToMs: 2})
	if err != nil {
		t.Fatalf("Rows after retry: %v", err)
	}
	if len(recs) != 1 || recs[0].Body != "after retry" {
		t.Fatalf("records = %+v", recs)
	}
	if got := o.count("/v1/logs"); got != 2 {
		t.Fatalf("/v1/logs hits = %d, want 2 (1 + 1 retry)", got)
	}
}

// TestRateLimitedGivesUpAfterOneRetry: 仍然 429 时必须报错并带上 retry_after，
// 不能继续重试（每次页面加载都会涨成一串上游请求）。
func TestRateLimitedGivesUpAfterOneRetry(t *testing.T) {
	o := newObsV1(t)
	o.fail = func(w http.ResponseWriter, r *http.Request) bool {
		w.Header().Set("Retry-After", "1")
		w.WriteHeader(http.StatusTooManyRequests)
		return true
	}
	st := o.newStore(t, Config{})

	_, err := st.Rows(context.Background(), logs.Query{FromMs: 1, ToMs: 2})
	if err == nil {
		t.Fatal("Rows = nil error, want 限流错误")
	}
	if !strings.Contains(err.Error(), "日志源限流") || !strings.Contains(err.Error(), "retry_after=1s") {
		t.Fatalf("err = %q, want 限流 + retry_after", err.Error())
	}
	if got := o.count("/v1/logs"); got != 2 {
		t.Fatalf("/v1/logs hits = %d, want 2 (retry only once)", got)
	}
}

// TestTimeoutSaysUnreachable: 超时必须报"日志源不可达（endpoint=…）"并带上 endpoint。
func TestTimeoutSaysUnreachable(t *testing.T) {
	o := newObsV1(t)
	o.failHealth = true
	o.fail = func(w http.ResponseWriter, r *http.Request) bool {
		time.Sleep(80 * time.Millisecond)
		return false
	}
	srv := newObsV1Server(o)
	defer srv.Close()
	st, err := New(Config{API: srv.URL, Timeout: 20 * time.Millisecond})
	if err != nil {
		t.Fatalf("New: %v", err)
	}
	if ok, _ := st.Probe(); ok {
		t.Fatal("Probe() = true, want false（/health 也超时）")
	}

	recs, err := st.Rows(context.Background(), logs.Query{FromMs: 1, ToMs: 2})
	if err == nil || len(recs) != 0 {
		t.Fatalf("Rows = %v, %v; want 不可达错误", recs, err)
	}
	if !strings.Contains(err.Error(), "日志源不可达（endpoint="+srv.URL) {
		t.Fatalf("err = %q, want endpoint 提示", err.Error())
	}
}

// TestServerErrorIsNotAnEmptyPage: 5xx 与非法 JSON 都不能变成空列表。
func TestServerErrorIsNotAnEmptyPage(t *testing.T) {
	o := newObsV1(t)
	o.fail = func(w http.ResponseWriter, r *http.Request) bool {
		w.WriteHeader(http.StatusBadGateway)
		return true
	}
	st := o.newStore(t, Config{})
	if recs, err := st.Rows(context.Background(), logs.Query{FromMs: 1, ToMs: 2}); err == nil || len(recs) != 0 {
		t.Fatalf("Rows = %v, %v; want 502 错误", recs, err)
	} else if !strings.Contains(err.Error(), "日志源返回 HTTP 502") {
		t.Fatalf("err = %q", err.Error())
	}

	// 200 但响应体不是 obs-v1 JSON：同样报错（说明对端不是我们的方言，别把页面画成空）。
	broken := newObsV1(t)
	broken.fail = func(w http.ResponseWriter, r *http.Request) bool {
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte("<html>gateway login</html>"))
		return true
	}
	bs := broken.newStore(t, Config{})
	if _, err := bs.Rows(context.Background(), logs.Query{FromMs: 1, ToMs: 2}); err == nil {
		t.Fatal("Rows on non-JSON 200 = nil error, want 解析错误")
	}
}
