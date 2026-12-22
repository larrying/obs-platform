package metrics

import (
	"context"
	"errors"
	"strconv"
	"sync"
	"time"
)

const DefaultMaxConcurrency = 16
const metadataCacheTTL = 60 * time.Second

// GuardedSource applies a process-wide Prometheus concurrency budget and
// coalesces identical in-flight reads. Completed results are not retained.
type GuardedSource struct {
	src     Source
	sem     chan struct{}
	mu      sync.Mutex
	flights map[flightKey]*flightCall
	cacheMu sync.Mutex
	catalog map[string]cachedCatalogPage
	labels  map[string]cachedMetricDetail
}

type flightKey struct {
	instant bool
	expr    string
	fromMs  int64
	toMs    int64
	stepMs  int64
}

type flightCall struct {
	done     chan struct{}
	result   []Series
	err      error
	cancel   context.CancelFunc
	waiters  int
	finished bool
}

type cachedCatalogPage struct {
	at     time.Time
	result CatalogPageResult
}

type cachedMetricDetail struct {
	at     time.Time
	result MetricDetail
}

func NewGuardedSource(src Source, maxConcurrency int) *GuardedSource {
	if maxConcurrency <= 0 {
		maxConcurrency = DefaultMaxConcurrency
	}
	return &GuardedSource{
		src:     src,
		sem:     make(chan struct{}, maxConcurrency),
		flights: map[flightKey]*flightCall{},
		catalog: map[string]cachedCatalogPage{},
		labels:  map[string]cachedMetricDetail{},
	}
}

func (g *GuardedSource) Instant(ctx context.Context, q Query) ([]Series, error) {
	key := flightKey{instant: true, expr: q.Expr, toMs: q.ToMs}
	return g.run(ctx, key, func(opCtx context.Context) ([]Series, error) {
		return g.src.Instant(opCtx, q)
	})
}

func (g *GuardedSource) Range(ctx context.Context, q Query) ([]Series, error) {
	key := flightKey{
		expr: q.Expr, fromMs: q.FromMs, toMs: q.ToMs, stepMs: q.StepMs,
	}
	return g.run(ctx, key, func(opCtx context.Context) ([]Series, error) {
		return g.src.Range(opCtx, q)
	})
}

func (g *GuardedSource) run(
	ctx context.Context,
	key flightKey,
	call func(context.Context) ([]Series, error),
) ([]Series, error) {
	g.mu.Lock()
	flight := g.flights[key]
	if flight != nil {
		flight.waiters++
		g.mu.Unlock()
		return g.wait(ctx, key, flight)
	}

	// A shared request must survive one caller cancelling while another caller
	// still waits. Reference counting cancels the upstream read once nobody is
	// left, while preserving values already present on the first caller's ctx.
	opCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
	flight = &flightCall{
		done:    make(chan struct{}),
		cancel:  cancel,
		waiters: 1,
	}
	g.flights[key] = flight
	g.mu.Unlock()

	go func() {
		select {
		case g.sem <- struct{}{}:
			defer func() { <-g.sem }()
		case <-opCtx.Done():
			g.finish(key, flight, nil, opCtx.Err())
			return
		}
		result, err := call(opCtx)
		g.finish(key, flight, result, err)
	}()

	return g.wait(ctx, key, flight)
}

func (g *GuardedSource) wait(
	ctx context.Context,
	key flightKey,
	flight *flightCall,
) ([]Series, error) {
	select {
	case <-flight.done:
		return flight.result, flight.err
	case <-ctx.Done():
		g.mu.Lock()
		flight.waiters--
		if flight.waiters == 0 && !flight.finished {
			flight.cancel()
			// Prevent a new caller from joining an already-cancelled flight
			// before the goroutine finishes and removes it.
			if g.flights[key] == flight {
				delete(g.flights, key)
			}
		}
		g.mu.Unlock()
		return nil, ctx.Err()
	}
}

func (g *GuardedSource) finish(
	key flightKey,
	flight *flightCall,
	result []Series,
	err error,
) {
	g.mu.Lock()
	flight.result = result
	flight.err = err
	flight.finished = true
	if g.flights[key] == flight {
		delete(g.flights, key)
	}
	close(flight.done)
	g.mu.Unlock()
	flight.cancel()
}

// Cataloger keeps metadata discovery available after the source is guarded.
func (g *GuardedSource) Catalog(ctx context.Context) (CatalogResult, error) {
	cat, ok := g.src.(Cataloger)
	if !ok {
		return CatalogResult{}, errors.New("当前指标后端不支持指标目录")
	}
	return cat.Catalog(ctx)
}

func (g *GuardedSource) LabelDetail(ctx context.Context, metric string) (MetricDetail, error) {
	cat, ok := g.src.(Cataloger)
	if !ok {
		return MetricDetail{}, errors.New("当前指标后端不支持指标目录")
	}
	now := time.Now()
	g.cacheMu.Lock()
	if cached, ok := g.labels[metric]; ok && now.Sub(cached.at) < metadataCacheTTL {
		result := cached.result
		g.cacheMu.Unlock()
		return result, nil
	}
	g.cacheMu.Unlock()
	result, err := cat.LabelDetail(ctx, metric)
	if err != nil {
		return MetricDetail{}, err
	}
	g.cacheMu.Lock()
	g.labels[metric] = cachedMetricDetail{at: now, result: result}
	g.cacheMu.Unlock()
	return result, nil
}

func (g *GuardedSource) CatalogPage(
	ctx context.Context,
	req CatalogPageRequest,
) (CatalogPageResult, error) {
	pager, ok := g.src.(CatalogPager)
	if !ok {
		return CatalogPageResult{}, errors.New("当前指标后端不支持分页目录")
	}
	key := req.Query + "\x00" + req.Type + "\x00" + req.Unit + "\x00" + req.Sort + "\x00" +
		req.Order + "\x00" + strconv.Itoa(req.Limit) + "\x00" + strconv.Itoa(req.Offset)
	now := time.Now()
	g.cacheMu.Lock()
	if cached, ok := g.catalog[key]; ok && now.Sub(cached.at) < metadataCacheTTL {
		result := cached.result
		g.cacheMu.Unlock()
		return result, nil
	}
	g.cacheMu.Unlock()
	result, err := pager.CatalogPage(ctx, req)
	if err != nil {
		return CatalogPageResult{}, err
	}
	g.cacheMu.Lock()
	if len(g.catalog) >= 128 {
		for cacheKey, cached := range g.catalog {
			if now.Sub(cached.at) >= metadataCacheTTL {
				delete(g.catalog, cacheKey)
			}
		}
		if len(g.catalog) >= 128 {
			g.catalog = map[string]cachedCatalogPage{}
		}
	}
	g.catalog[key] = cachedCatalogPage{at: now, result: result}
	g.cacheMu.Unlock()
	return result, nil
}

func (g *GuardedSource) Capabilities(ctx context.Context) CatalogCapabilities {
	pager, ok := g.src.(CatalogPager)
	if !ok {
		return CatalogCapabilities{}
	}
	return pager.Capabilities(ctx)
}

// MetricStats forwards the optional per-metric statistics capability.
func (g *GuardedSource) MetricStats(ctx context.Context, metric string) (MetricStats, bool, error) {
	provider, ok := g.src.(StatsProvider)
	if !ok {
		return MetricStats{}, false, nil
	}
	return provider.MetricStats(ctx, metric)
}

var _ Source = (*GuardedSource)(nil)
var _ Cataloger = (*GuardedSource)(nil)
var _ CatalogPager = (*GuardedSource)(nil)
var _ StatsProvider = (*GuardedSource)(nil)
