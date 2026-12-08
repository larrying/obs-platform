package cost

// SetModels replaces the whole price table with parsed model definitions
// (POST /api/v1/prices, and the control-plane restore at startup).
//
// The UI edits the table as one document, so this is a replace and not a merge:
// a model the operator removed must stop being priced, otherwise the running
// server and the persisted JSON disagree in a way nobody can see from the page.
func (t *Table) SetModels(models map[string]Model) {
	next := make(map[string]Model, len(models))
	for model, def := range models {
		model = normalizeKey(model)
		if model == "" {
			continue
		}
		def.Normalize()
		next[model] = def
	}
	t.mu.Lock()
	t.models = next
	t.mu.Unlock()
}

// SetAll replaces the whole table from legacy [input, output] tuples (config
// default table, tests). It is the tuple form of SetModels.
func (t *Table) SetAll(prices map[string][2]float64) {
	next := make(map[string]Model, len(prices))
	for model, p := range prices {
		model = normalizeKey(model)
		if model == "" {
			continue
		}
		next[model] = Model{Input: p[0], Output: p[1], Unit: UnitPer1MTokens}
	}
	t.mu.Lock()
	t.models = next
	t.mu.Unlock()
}
