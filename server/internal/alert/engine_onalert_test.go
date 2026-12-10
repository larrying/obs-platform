package alert

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// ctxRecorder 收集 OnAlert 收到的告警（回调是异步的，所以用锁保护）。
type ctxRecorder struct {
	mu   sync.Mutex
	got  []*store.Alert
	cond *sync.Cond
}

func newCtxRecorder() *ctxRecorder {
	r := &ctxRecorder{}
	r.cond = sync.NewCond(&r.mu)
	return r
}

func (r *ctxRecorder) hook(_ context.Context, a *store.Alert) {
	r.mu.Lock()
	r.got = append(r.got, a)
	r.mu.Unlock()
	r.cond.Broadcast()
}

func (r *ctxRecorder) count() int {
	r.mu.Lock()
	defer r.mu.Unlock()
	return len(r.got)
}

// waitCount 等回调数达到 want（异步回调不能靠 sleep 猜时间）。
func (r *ctxRecorder) waitCount(t *testing.T, want int) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	go func() {
		time.Sleep(3 * time.Second)
		r.cond.Broadcast()
	}()
	r.mu.Lock()
	for len(r.got) < want && time.Now().Before(deadline) {
		r.cond.Wait()
	}
	r.mu.Unlock()
}

// OnAlert 只在“新建告警”时触发：同一规则下一轮只是刷新同一条告警，
// 不是新事件（否则下游每分钟都会收到一条重复的 firing）。
func TestEngineOnAlertFiresOnlyOnCreate(t *testing.T) {
	e, st := newTestEngine(t)
	ctx := context.Background()
	now := time.Now().UnixMilli()

	// 窗口内没有任何数据 + no_data 默认策略 → 第一轮产出 status=nodata 的新告警行，
	// 第二轮只是刷新同一行（不需要造 span，判定与时间无关，稳定）。
	if err := st.SaveAlertRule(ctx, &store.AlertRule{ID: "rule_err", Tenant: "default",
		Name: "错误率过高", Metric: "error_rate", Comparator: ">", Threshold: 15,
		WindowS: 300, Severity: "critical", Enabled: true}); err != nil {
		t.Fatalf("save rule: %v", err)
	}

	rec := newCtxRecorder()
	e.OnAlert = rec.hook

	e.EvaluateAt(ctx, now)
	rec.waitCount(t, 1)
	if got := rec.count(); got != 1 {
		t.Fatalf("首个告警应触发一次 OnAlert, got %d", got)
	}
	first := rec.got[0]
	if first.RuleID != "rule_err" || first.Severity != "critical" || first.Status != "nodata" {
		t.Fatalf("OnAlert 收到的告警 = %+v", first)
	}

	// 再评估两轮：同一条告警被刷新，不应再触发
	e.EvaluateAt(ctx, now+30_000)
	e.EvaluateAt(ctx, now+60_000)
	time.Sleep(150 * time.Millisecond)
	if got := rec.count(); got != 1 {
		t.Errorf("已存在的告警被刷新时不应再触发 OnAlert, got %d", got)
	}
}

// 回调里 panic 不能带走规则引擎（tick goroutine 死了等于告警全停）。
func TestEngineOnAlertPanicIsRecovered(t *testing.T) {
	e, st := newTestEngine(t)
	ctx := context.Background()
	if err := st.SaveAlertRule(ctx, &store.AlertRule{ID: "rule_panic", Tenant: "default",
		Name: "错误率过高", Metric: "error_rate", Comparator: ">", Threshold: 15,
		WindowS: 300, Severity: "critical", Enabled: true}); err != nil {
		t.Fatalf("save rule: %v", err)
	}
	done := make(chan struct{})
	e.OnAlert = func(context.Context, *store.Alert) {
		defer close(done)
		panic("webhook handler exploded")
	}
	e.EvaluateAt(ctx, time.Now().UnixMilli())
	select {
	case <-done:
	case <-time.After(3 * time.Second):
		t.Fatal("OnAlert 没有被调用")
	}
	// 引擎还活着：再评估一轮不会因为上一轮的 panic 崩掉
	e.EvaluateAt(ctx, time.Now().UnixMilli()+60_000)
}
