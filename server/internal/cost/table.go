package cost

import "strings"

// SetAll replaces the whole price table (POST /api/v1/prices).
//
// The UI edits the table as one document, so this is a replace and not a merge:
// a model the operator removed must stop being priced, otherwise the running
// server and the persisted JSON disagree in a way nobody can see from the page.
func (t *Table) SetAll(prices map[string][2]float64) {
	next := make(map[string][2]float64, len(prices))
	for model, p := range prices {
		model = strings.ToLower(strings.TrimSpace(model))
		if model == "" {
			continue
		}
		next[model] = p
	}
	t.mu.Lock()
	t.prices = next
	t.mu.Unlock()
}
