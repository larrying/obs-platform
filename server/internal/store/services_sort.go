package store

import (
	"sort"
	"strings"
)

// FilterServiceStats returns the aggregated services matching q. Matching is
// case-insensitive over service, namespace and models; an empty q keeps every
// row unchanged.
func FilterServiceStats(rows []ServiceStat, q string) []ServiceStat {
	q = strings.ToLower(strings.TrimSpace(q))
	if q == "" {
		return rows
	}
	out := make([]ServiceStat, 0, len(rows))
	for _, s := range rows {
		hay := strings.ToLower(s.Service + "\x00" + s.Namespace + "\x00" +
			strings.Join(s.Models, "\x00"))
		if strings.Contains(hay, q) {
			out = append(out, s)
		}
	}
	return out
}

// SortServiceStats orders a service list in one place so SQLite, Doris and the
// fallback test store agree on every sortable column, including tie-breakers.
// Unknown keys fall back to requests descending.
func SortServiceStats(rows []ServiceStat, key string, desc bool) {
	if key == "" {
		key = "requests"
		desc = true
	}
	if key == "name" {
		sort.SliceStable(rows, func(i, j int) bool {
			if rows[i].Service != rows[j].Service {
				if desc {
					return rows[i].Service > rows[j].Service
				}
				return rows[i].Service < rows[j].Service
			}
			return rows[i].Namespace < rows[j].Namespace
		})
		return
	}
	val := func(s ServiceStat) float64 {
		switch key {
		case "error_rate":
			return s.ErrorRate
		case "p95":
			return s.P95
		case "tokens":
			return float64(s.Tokens)
		case "cost_usd":
			return s.Cost
		default:
			return float64(s.Requests)
		}
	}
	sort.SliceStable(rows, func(i, j int) bool {
		vi, vj := val(rows[i]), val(rows[j])
		if vi != vj {
			if desc {
				return vi > vj
			}
			return vi < vj
		}
		if rows[i].Namespace != rows[j].Namespace {
			return rows[i].Namespace < rows[j].Namespace
		}
		return rows[i].Service < rows[j].Service
	})
}
