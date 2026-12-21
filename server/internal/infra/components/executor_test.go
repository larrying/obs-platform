package components

import (
	"context"
	"strings"
	"sync"
	"testing"

	"github.com/obsplatform/obs/server/internal/metrics"
)

type recordingSource struct {
	mu      sync.Mutex
	queries []string
}

func (s *recordingSource) Instant(_ context.Context, q metrics.Query) ([]metrics.Series, error) {
	s.record(q.Expr)
	return []metrics.Series{{
		Labels: map[string]string{"instance": "db-1"},
		Points: [][2]any{{int64(1000), 12.0}},
	}}, nil
}

func (s *recordingSource) Range(_ context.Context, q metrics.Query) ([]metrics.Series, error) {
	s.record(q.Expr)
	return []metrics.Series{{
		Labels: map[string]string{"instance": "db-1"},
		Points: [][2]any{{int64(1000), 12.0}, {int64(1060), 13.0}},
	}}, nil
}

func (s *recordingSource) record(query string) {
	s.mu.Lock()
	s.queries = append(s.queries, query)
	s.mu.Unlock()
}

func TestOverviewSeriesUsesSameMetricSpecsAsKPI(t *testing.T) {
	spec, ok := Get("db", "postgres")
	if !ok {
		t.Fatal("postgres component missing")
	}
	src := &recordingSource{}
	exec := NewExecutor(src)

	kpis, err := exec.Overview(context.Background(), spec, 60_000)
	if err != nil {
		t.Fatal(err)
	}
	series, err := exec.OverviewSeries(context.Background(), spec, 0, 60_000, 15_000)
	if err != nil {
		t.Fatal(err)
	}
	if len(kpis) != len(spec.Overview) || len(series) != len(spec.Overview) {
		t.Fatalf("kpis=%d series=%d spec=%d", len(kpis), len(series), len(spec.Overview))
	}
	src.mu.Lock()
	defer src.mu.Unlock()
	for _, wanted := range spec.Overview {
		count := 0
		for _, query := range src.queries {
			if query == wanted.Query {
				count++
			}
		}
		if count < 2 {
			t.Fatalf("overview query %q used by KPI and trend: calls=%d", wanted.Query, count)
		}
	}
}

func TestInstanceSeriesSubstitutesEscapedInstance(t *testing.T) {
	spec, ok := Get("host", "linux")
	if !ok {
		t.Fatal("linux component missing")
	}
	src := &recordingSource{}
	exec := NewExecutor(src)
	result, err := exec.InstanceSeries(
		context.Background(), spec, `node"a`, 0, 60_000, 15_000,
	)
	if err != nil {
		t.Fatal(err)
	}
	if len(result) == 0 || len(result) > 8 {
		t.Fatalf("result count = %d", len(result))
	}
	for _, item := range result {
		if strings.Contains(item.Query, "${instance}") {
			t.Fatalf("placeholder left in query: %s", item.Query)
		}
		if !strings.Contains(item.Query, `instance="node\"a"`) {
			t.Fatalf("escaped instance missing from query: %s", item.Query)
		}
		if len(item.Data) == 0 {
			t.Fatalf("series %s returned no data", item.ID)
		}
	}
}
