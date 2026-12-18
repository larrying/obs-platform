package store

import "sort"

// SortAppStats orders an application list in one place so SQLite, Doris and the
// fallback test store agree on every sortable column, including tie-breakers.
// Unknown keys fall back to requests descending.
func SortAppStats(apps []AppStat, key string, desc bool) {
	if key == "" {
		key = "requests"
		desc = true
	}
	val := func(a AppStat) float64 {
		switch key {
		case "error_rate":
			return a.ErrorRate
		case "p95":
			return a.P95
		case "tokens":
			return float64(a.Tokens)
		case "cost_usd":
			return a.Cost
		default:
			return float64(a.Requests)
		}
	}
	sort.SliceStable(apps, func(i, j int) bool {
		vi, vj := val(apps[i]), val(apps[j])
		if vi != vj {
			if desc {
				return vi > vj
			}
			return vi < vj
		}
		if apps[i].Namespace != apps[j].Namespace {
			return apps[i].Namespace < apps[j].Namespace
		}
		return apps[i].App < apps[j].App
	})
}
