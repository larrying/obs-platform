package model

import "sort"

// ComputeTraceDetail derives self-time, critical path and bottleneck from a set
// of spans. Shared by every storage driver so the numbers are identical.
func ComputeTraceDetail(spans []*Span) (self map[string]int64, criticalPathMs int64, bottleneck string) {
	self = make(map[string]int64, len(spans))
	children := make(map[string][][2]int64, len(spans))
	for _, s := range spans {
		children[s.ParentID] = append(children[s.ParentID], [2]int64{s.StartMs, s.EndMs})
	}
	for _, s := range spans {
		self[s.SpanID] = s.DurationMs - coveredByChildren(s, children[s.SpanID])
		if self[s.SpanID] < 0 {
			self[s.SpanID] = 0
		}
	}
	byID := make(map[string]*Span, len(spans))
	for _, s := range spans {
		byID[s.SpanID] = s
	}
	memo := map[string]int64{}
	var walk func(id string) int64
	walk = func(id string) int64 {
		if v, ok := memo[id]; ok {
			return v
		}
		s := byID[id]
		if s == nil {
			return 0
		}
		best := int64(0)
		for _, c := range spans {
			if c.ParentID == id {
				if v := walk(c.SpanID); v > best {
					best = v
				}
			}
		}
		memo[id] = self[id] + best
		return memo[id]
	}
	var maxSelf int64
	for _, s := range spans {
		if s.ParentID == "" || byID[s.ParentID] == nil {
			if v := walk(s.SpanID); v > criticalPathMs {
				criticalPathMs = v
			}
		}
		if self[s.SpanID] > maxSelf {
			maxSelf = self[s.SpanID]
			bottleneck = s.SpanID
		}
	}
	return self, criticalPathMs, bottleneck
}

// coveredByChildren returns the union length of child intervals clipped to the
// parent window (overlaps counted once).
func coveredByChildren(parent *Span, iv [][2]int64) int64 {
	if len(iv) == 0 {
		return 0
	}
	clipped := make([][2]int64, 0, len(iv))
	for _, x := range iv {
		lo, hi := x[0], x[1]
		if lo < parent.StartMs {
			lo = parent.StartMs
		}
		if hi > parent.EndMs {
			hi = parent.EndMs
		}
		if hi > lo {
			clipped = append(clipped, [2]int64{lo, hi})
		}
	}
	if len(clipped) == 0 {
		return 0
	}
	sort.Slice(clipped, func(i, j int) bool { return clipped[i][0] < clipped[j][0] })
	var covered int64
	cur := clipped[0]
	for _, x := range clipped[1:] {
		if x[0] <= cur[1] {
			if x[1] > cur[1] {
				cur[1] = x[1]
			}
			continue
		}
		covered += cur[1] - cur[0]
		cur = x
	}
	covered += cur[1] - cur[0]
	return covered
}
