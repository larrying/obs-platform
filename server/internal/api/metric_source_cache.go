package api

import (
	"crypto/sha256"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync"

	"github.com/obsplatform/obs/server/internal/metrics"
)

const promMaxConcurrencyEnv = "OBS_PROM_MAX_CONCURRENCY"

var metricSourceCache sync.Map // config digest + concurrency -> *metrics.GuardedSource

func sharedMetricsSource(baseURL, token, user, pass string) (metrics.Source, error) {
	raw, err := metrics.NewPrometheus(metrics.PrometheusConfig{
		BaseURL: baseURL,
		Token:   token,
		User:    user,
		Pass:    pass,
	})
	if err != nil {
		return nil, err
	}
	maxConcurrency := promMaxConcurrency()
	digest := sha256.Sum256([]byte(strings.Join(
		[]string{baseURL, token, user, pass},
		"\x00",
	)))
	key := fmt.Sprintf("%x:%d", digest, maxConcurrency)
	if cached, ok := metricSourceCache.Load(key); ok {
		return cached.(metrics.Source), nil
	}
	guarded := metrics.NewGuardedSource(raw, maxConcurrency)
	actual, _ := metricSourceCache.LoadOrStore(key, guarded)
	return actual.(metrics.Source), nil
}

func promMaxConcurrency() int {
	raw := strings.TrimSpace(os.Getenv(promMaxConcurrencyEnv))
	if raw == "" {
		return metrics.DefaultMaxConcurrency
	}
	n, err := strconv.Atoi(raw)
	if err != nil || n <= 0 {
		return metrics.DefaultMaxConcurrency
	}
	if n > 128 {
		return 128
	}
	return n
}
