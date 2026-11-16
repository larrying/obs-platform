package eval

import "sync"

// Live evaluator configuration: which evaluators run and what score counts as
// a pass. Kept in memory (cheap to read on every evaluated trace) and mirrored
// to the control DB by the API so it survives restarts.
type evaluatorConfig struct {
	mu        sync.RWMutex
	enabled   map[string]bool
	threshold map[string]float64
}

var cfg = func() *evaluatorConfig {
	c := &evaluatorConfig{enabled: map[string]bool{}, threshold: map[string]float64{}}
	for _, e := range Catalog {
		c.enabled[e.Name] = e.Enabled
		c.threshold[e.Name] = e.Threshold
	}
	return c
}()

// Enabled reports whether an evaluator should run.
func Enabled(name string) bool {
	cfg.mu.RLock()
	defer cfg.mu.RUnlock()
	v, ok := cfg.enabled[name]
	if !ok {
		return true // unknown/custom evaluators run unless explicitly disabled
	}
	return v
}

// Threshold returns the pass threshold for an evaluator.
func Threshold(name string) float64 {
	cfg.mu.RLock()
	defer cfg.mu.RUnlock()
	if v, ok := cfg.threshold[name]; ok && v > 0 {
		return v
	}
	if v, ok := DefaultThresholds[name]; ok {
		return v
	}
	return 0.7
}

// SetConfig updates enabled/threshold for one evaluator.
func SetConfig(name string, enabled bool, threshold float64) {
	cfg.mu.Lock()
	defer cfg.mu.Unlock()
	cfg.enabled[name] = enabled
	if threshold > 0 {
		cfg.threshold[name] = threshold
	}
}

// Snapshot returns the catalog with live config applied — the UI must list
// exactly what the worker runs.
func Snapshot(judgeEnabled bool) []CatalogEntry {
	out := make([]CatalogEntry, 0, len(Catalog))
	for _, e := range Catalog {
		if e.Kind == "llm" && !judgeEnabled {
			// 没接模型时不列 judge 评估器：列了也永远不产出分数
			continue
		}
		e.Threshold = Threshold(e.Name)
		e.Enabled = Enabled(e.Name)
		out = append(out, e)
	}
	return out
}

// Apply loads persisted config (name→enabled/threshold) into the live map.
func Apply(entries []CatalogEntry) {
	for _, e := range entries {
		SetConfig(e.Name, e.Enabled, e.Threshold)
	}
}
