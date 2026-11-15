// Package cost computes per-span spend from a configurable price table.
package cost

import (
	"strings"
	"sync"
)

// Table maps a model name to [inputPerMillion, outputPerMillion] USD.
type Table struct {
	mu     sync.RWMutex
	prices map[string][2]float64
}

func New(prices map[string][2]float64) *Table {
	if prices == nil {
		prices = map[string][2]float64{}
	}
	return &Table{prices: prices}
}

// Price returns the price for a model, falling back to the longest matching
// prefix (so "gpt-4o-2024-08-06" resolves to "gpt-4o") and finally "default".
func (t *Table) Price(model string) (float64, float64) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	m := strings.ToLower(strings.TrimSpace(model))
	if p, ok := t.prices[m]; ok {
		return p[0], p[1]
	}
	best := ""
	for k := range t.prices {
		if k == "default" {
			continue
		}
		if strings.HasPrefix(m, k) && len(k) > len(best) {
			best = k
		}
	}
	if best != "" {
		p := t.prices[best]
		return p[0], p[1]
	}
	if p, ok := t.prices["default"]; ok {
		return p[0], p[1]
	}
	return 0, 0
}

// Compute returns the USD cost of a call.
func (t *Table) Compute(model string, in, out int64) float64 {
	if in == 0 && out == 0 {
		return 0
	}
	pi, po := t.Price(model)
	return (float64(in)*pi + float64(out)*po) / 1_000_000
}

// Set overrides a price at runtime (platform API).
func (t *Table) Set(model string, in, out float64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.prices[strings.ToLower(model)] = [2]float64{in, out}
}

// Snapshot returns a copy for the UI.
func (t *Table) Snapshot() map[string][2]float64 {
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := make(map[string][2]float64, len(t.prices))
	for k, v := range t.prices {
		out[k] = v
	}
	return out
}
