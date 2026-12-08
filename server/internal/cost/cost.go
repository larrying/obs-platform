// Package cost computes per-span spend from a configurable price table.
package cost

import (
	"strings"
	"sync"
)

// Table maps a model match pattern (a name prefix) to a Model definition.
type Table struct {
	mu     sync.RWMutex
	models map[string]Model
}

func New(prices map[string][2]float64) *Table {
	t := &Table{models: map[string]Model{}}
	for model, p := range prices {
		t.models[normalizeKey(model)] = Model{Input: p[0], Output: p[1], Unit: UnitPer1MTokens}
	}
	return t
}

// Match kinds reported by Match, so the UI can explain why a name resolved.
const (
	MatchExact  = "exact"
	MatchPrefix = "prefix"
	MatchTail   = "default"
	MatchNone   = "none"
)

// Match reports which definition a model name resolves to. The models page uses
// it to answer "gpt-4o-2024-08-06 命中哪条定义" with the same rules the ingest
// path uses, instead of re-implementing prefix matching in the browser.
type Match struct {
	Model      string `json:"model"`
	Resolved   string `json:"resolved"`
	Kind       string `json:"kind"`
	Definition *Model `json:"definition,omitempty"`
}

// Match resolves a model name the same way Price does.
func (t *Table) Match(model string) Match {
	t.mu.RLock()
	defer t.mu.RUnlock()
	m := normalizeKey(model)
	key, kind := t.resolve(m)
	out := Match{Model: strings.TrimSpace(model), Resolved: key, Kind: kind}
	if key != "" {
		def := t.models[key]
		out.Definition = &def
	}
	return out
}

// resolve returns the winning key and how it won: exact name, longest prefix,
// or the "default" fallback. Callers must hold the lock.
func (t *Table) resolve(m string) (string, string) {
	if _, ok := t.models[m]; ok {
		return m, MatchExact
	}
	best := ""
	for k := range t.models {
		if k == "default" {
			continue
		}
		if strings.HasPrefix(m, k) && len(k) > len(best) {
			best = k
		}
	}
	if best != "" {
		return best, MatchPrefix
	}
	if _, ok := t.models["default"]; ok {
		return "default", MatchTail
	}
	return "", MatchNone
}

// Price returns the base price for a model, falling back to the longest
// matching prefix (so "gpt-4o-2024-08-06" resolves to "gpt-4o") and finally
// "default". Tiered models report their first band, which is what a call with
// no token counts would be billed at.
func (t *Table) Price(model string) (float64, float64) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	key, _ := t.resolve(normalizeKey(model))
	if key == "" {
		return 0, 0
	}
	def := t.models[key]
	return def.Input, def.Output
}

// PriceFor returns the price that applies to a call with the given token counts:
// the first tier whose up_to_tokens covers input+output tokens (nil = tail
// tier). Without tiers it is exactly Price, so historical cost is unchanged.
func (t *Table) PriceFor(model string, inputTokens, outputTokens int) (float64, float64) {
	t.mu.RLock()
	defer t.mu.RUnlock()
	key, _ := t.resolve(normalizeKey(model))
	if key == "" {
		return 0, 0
	}
	def := t.models[key]
	return def.priceFor(int64(inputTokens) + int64(outputTokens))
}

// Compute returns the USD cost of a call.
func (t *Table) Compute(model string, in, out int64) float64 {
	if in == 0 && out == 0 {
		return 0
	}
	pi, po := t.PriceFor(model, int(in), int(out))
	return (float64(in)*pi + float64(out)*po) / 1_000_000
}

// Set overrides a price at runtime (platform API).
func (t *Table) Set(model string, in, out float64) {
	t.mu.Lock()
	defer t.mu.Unlock()
	t.models[normalizeKey(model)] = Model{Input: in, Output: out, Unit: UnitPer1MTokens}
}

// Snapshot returns a copy of the base prices for the UI and /meta.
func (t *Table) Snapshot() map[string][2]float64 {
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := make(map[string][2]float64, len(t.models))
	for k, v := range t.models {
		out[k] = [2]float64{v.Input, v.Output}
	}
	return out
}

// Definitions returns a copy of the full model definitions (unit, tiers, cache
// price included) — the document the models page edits.
func (t *Table) Definitions() map[string]Model {
	t.mu.RLock()
	defer t.mu.RUnlock()
	out := make(map[string]Model, len(t.models))
	for k, v := range t.models {
		if len(v.Tiers) > 0 {
			v.Tiers = append([]Tier(nil), v.Tiers...)
		}
		out[k] = v
	}
	return out
}
