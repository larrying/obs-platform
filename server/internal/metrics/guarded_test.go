package metrics

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type guardedFake struct {
	calls   atomic.Int32
	started chan struct{}
	release chan struct{}
}

func (f *guardedFake) Instant(context.Context, Query) ([]Series, error) {
	return nil, nil
}

func (f *guardedFake) Range(_ context.Context, _ Query) ([]Series, error) {
	if f.calls.Add(1) == 1 && f.started != nil {
		close(f.started)
	}
	if f.release != nil {
		<-f.release
	}
	return []Series{{Points: [][2]any{{int64(1), 2.0}}}}, nil
}

func TestGuardedSourceCoalescesInflightWithoutCaching(t *testing.T) {
	fake := &guardedFake{started: make(chan struct{}), release: make(chan struct{})}
	guarded := NewGuardedSource(fake, 4)
	q := Query{Expr: "sum(up)", FromMs: 1, ToMs: 2, StepMs: 1000}

	const callers = 6
	var wg sync.WaitGroup
	errs := make(chan error, callers)
	for range callers {
		wg.Add(1)
		go func() {
			defer wg.Done()
			series, err := guarded.Range(context.Background(), q)
			if err == nil && (len(series) != 1 || len(series[0].Points) != 1) {
				t.Errorf("unexpected series: %+v", series)
			}
			errs <- err
		}()
	}
	<-fake.started
	deadline := time.Now().Add(time.Second)
	for {
		guarded.mu.Lock()
		waiters := 0
		if flight := guarded.flights[flightKey{expr: q.Expr, fromMs: q.FromMs, toMs: q.ToMs, stepMs: q.StepMs}]; flight != nil {
			waiters = flight.waiters
		}
		guarded.mu.Unlock()
		if waiters == callers {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("only %d/%d callers joined the in-flight request", waiters, callers)
		}
		time.Sleep(time.Millisecond)
	}
	close(fake.release)
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatal(err)
		}
	}
	if got := fake.calls.Load(); got != 1 {
		t.Fatalf("in-flight calls = %d, want 1", got)
	}

	if _, err := guarded.Range(context.Background(), q); err != nil {
		t.Fatal(err)
	}
	if got := fake.calls.Load(); got != 2 {
		t.Fatalf("calls after completion = %d, want 2 (no result cache)", got)
	}
}

type concurrencyFake struct {
	active atomic.Int32
	max    atomic.Int32
	start  chan struct{}
	gate   chan struct{}
}

type cachedCatalogFake struct {
	catalogCalls atomic.Int32
	labelCalls   atomic.Int32
}

func (f *cachedCatalogFake) Instant(context.Context, Query) ([]Series, error) { return nil, nil }
func (f *cachedCatalogFake) Range(context.Context, Query) ([]Series, error)   { return nil, nil }
func (f *cachedCatalogFake) Catalog(context.Context) (CatalogResult, error) {
	return CatalogResult{}, nil
}
func (f *cachedCatalogFake) CatalogPage(context.Context, CatalogPageRequest) (CatalogPageResult, error) {
	f.catalogCalls.Add(1)
	return CatalogPageResult{Metrics: []MetricMeta{{Name: "up", Type: "gauge"}}, Total: 1}, nil
}
func (f *cachedCatalogFake) Capabilities(context.Context) CatalogCapabilities {
	return CatalogCapabilities{Search: true}
}
func (f *cachedCatalogFake) LabelDetail(context.Context, string) (MetricDetail, error) {
	f.labelCalls.Add(1)
	return MetricDetail{
		Name: "up", Type: "gauge", Labels: []MetricLabel{{Name: "job", Values: []string{"api"}}},
	}, nil
}

func (f *concurrencyFake) Instant(context.Context, Query) ([]Series, error) {
	return nil, nil
}

func (f *concurrencyFake) Range(context.Context, Query) ([]Series, error) {
	now := f.active.Add(1)
	for {
		old := f.max.Load()
		if now <= old || f.max.CompareAndSwap(old, now) {
			break
		}
	}
	f.start <- struct{}{}
	<-f.gate
	f.active.Add(-1)
	return []Series{}, nil
}

func TestGuardedSourceEnforcesProcessConcurrencyBudget(t *testing.T) {
	fake := &concurrencyFake{
		start: make(chan struct{}, 8),
		gate:  make(chan struct{}),
	}
	guarded := NewGuardedSource(fake, 2)
	var wg sync.WaitGroup
	for i := range 6 {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			_, _ = guarded.Range(context.Background(), Query{
				Expr: "metric_" + string(rune('a'+i)), ToMs: int64(i + 1), StepMs: 1000,
			})
		}(i)
	}

	for range 2 {
		select {
		case <-fake.start:
		case <-time.After(time.Second):
			t.Fatal("two calls did not reach the source")
		}
	}
	select {
	case <-fake.start:
		t.Fatal("more than two calls entered the source")
	case <-time.After(40 * time.Millisecond):
	}
	close(fake.gate)
	wg.Wait()
	if got := fake.max.Load(); got != 2 {
		t.Fatalf("max active = %d, want 2", got)
	}
}

func TestGuardedSourceCachesCatalogAndMetadata(t *testing.T) {
	fake := &cachedCatalogFake{}
	guarded := NewGuardedSource(fake, 2)
	req := CatalogPageRequest{Query: "up", Limit: 50}
	for range 2 {
		result, err := guarded.CatalogPage(context.Background(), req)
		if err != nil {
			t.Fatal(err)
		}
		if result.Total != 1 {
			t.Fatalf("result = %+v", result)
		}
	}
	if got := fake.catalogCalls.Load(); got != 1 {
		t.Fatalf("catalog calls = %d, want 1 within 60s TTL", got)
	}
	for range 2 {
		result, err := guarded.LabelDetail(context.Background(), "up")
		if err != nil {
			t.Fatal(err)
		}
		if len(result.Labels) != 1 {
			t.Fatalf("label result = %+v", result)
		}
	}
	if got := fake.labelCalls.Load(); got != 1 {
		t.Fatalf("label calls = %d, want 1 within 60s TTL", got)
	}
}

func TestGuardedSourceDoesNotJoinCancelledFlight(t *testing.T) {
	fake := &guardedFake{started: make(chan struct{}), release: make(chan struct{})}
	guarded := NewGuardedSource(fake, 4)
	q := Query{Expr: "sum(up)", FromMs: 1, ToMs: 2, StepMs: 1000}

	firstCtx, cancelFirst := context.WithCancel(context.Background())
	firstDone := make(chan error, 1)
	go func() {
		_, err := guarded.Range(firstCtx, q)
		firstDone <- err
	}()
	<-fake.started
	cancelFirst()
	<-firstDone

	// The cancelled flight must be detached immediately so a new request does
	// not join a dead operation and receive context.Canceled.
	deadline := time.Now().Add(time.Second)
	for {
		guarded.mu.Lock()
		_, still := guarded.flights[flightKey{expr: q.Expr, fromMs: q.FromMs, toMs: q.ToMs, stepMs: q.StepMs}]
		guarded.mu.Unlock()
		if !still {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("cancelled flight still present in map")
		}
		time.Sleep(time.Millisecond)
	}

	secondDone := make(chan error, 1)
	go func() {
		series, err := guarded.Range(context.Background(), q)
		if err == nil && (len(series) != 1 || len(series[0].Points) != 1) {
			err = context.Canceled
		}
		secondDone <- err
	}()
	close(fake.release)
	if err := <-secondDone; err != nil {
		t.Fatalf("new caller joined cancelled flight: %v", err)
	}
}
