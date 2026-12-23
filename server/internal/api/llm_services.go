package api

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"github.com/obsplatform/obs/server/internal/store"
)

// GET /api/v1/services：LLM 服务清单。
// 只做“有哪些服务、各自量级与质量”，排障/成本/评估各自回对应页面。
//
// 分页：?limit=&offset=（默认 50，上限 500）；?llm=1 只返回有模型或 token 的服务，
// 并在分页前过滤，保证 total 与页面「共 N 个服务」一致。
func (s *Server) handleServices(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if v := r.URL.Query().Get("namespace"); v != "" && f.Namespace == "" {
		f.Namespace = v
	}
	// q 在服务聚合之后匹配 service / namespace / model。
	f.ServiceText = strings.TrimSpace(r.URL.Query().Get("q"))
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, convErr := strconv.Atoi(raw); convErr == nil && n > 500 {
			f.Limit = 500
		}
	}
	f.Normalize()
	typ := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("type")))
	llmOnly := r.URL.Query().Get("llm") == "1" || typ == "llm"
	sortKey := strings.TrimSpace(r.URL.Query().Get("sort"))
	if sortKey == "" {
		sortKey = "requests"
	}
	switch sortKey {
	case "requests", "name", "error_rate", "p95", "tokens", "cost_usd":
	default:
		writeErr(w, 400, "sort 只能是 requests/name/error_rate/p95/tokens/cost_usd")
		return
	}
	dir := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("dir")))
	if dir == "" {
		dir = "desc"
	}
	if dir != "asc" && dir != "desc" {
		writeErr(w, 400, "dir 只能是 asc 或 desc")
		return
	}
	desc := dir == "desc"
	if typ == "standard" {
		f.Limit = 500
		f.Offset = 0
	}

	type serviceLister interface {
		ListServices(context.Context, store.Filter, int, int, bool, string, bool) (*store.ServiceList, error)
	}
	var list *store.ServiceList
	if l, ok := s.st.(serviceLister); ok {
		list, err = l.ListServices(r.Context(), f, f.Limit, f.Offset, llmOnly, sortKey, desc)
	} else {
		list, err = s.fallbackServices(r.Context(), f, llmOnly, sortKey, desc)
	}
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if list == nil {
		list = &store.ServiceList{Services: []store.ServiceStat{}}
	}
	if list.Services == nil {
		list.Services = []store.ServiceStat{}
	}
	if typ == "standard" {
		filtered := make([]store.ServiceStat, 0, len(list.Services))
		for _, row := range list.Services {
			if len(row.Models) == 0 && row.Tokens == 0 {
				filtered = append(filtered, row)
			}
		}
		list.Total = int64(len(filtered))
		start := f.Offset
		if start < 0 {
			start = 0
		}
		if start > len(filtered) {
			start = len(filtered)
		}
		end := start + f.Limit
		if end > len(filtered) {
			end = len(filtered)
		}
		list.Services = filtered[start:end]
		if f.Limit <= 0 {
			list.Services = filtered
		}
	}
	page := f.Offset/f.Limit + 1
	if f.Limit <= 0 {
		page = 1
	}
	facets := map[string]any{"types": map[string]int{"all": 0, "llm": 0, "standard": 0}}
	typeCounts := map[string]int{"all": 0, "llm": 0, "standard": 0}
	for _, row := range list.Services {
		typeCounts["all"]++
		if len(row.Models) > 0 || row.Tokens > 0 {
			typeCounts["llm"]++
		} else {
			typeCounts["standard"]++
		}
	}
	facets["types"] = typeCounts
	writeJSON(w, 200, map[string]any{
		"items":    list.Services,
		"services": list.Services,
		"total":    list.Total,
		"page":     page,
		"size":     f.Limit,
		"limit":    f.Limit,
		"offset":   f.Offset,
		"summary":  list.Summary,
		"facets":   facets,
		"sort":     sortKey,
		"dir":      dir,
	})
}

// fallbackServices 兼容只实现 Services 的 store。
func (s *Server) fallbackServices(ctx context.Context, f store.Filter, llmOnly bool, sortKey string, desc bool) (*store.ServiceList, error) {
	rows, err := s.st.Services(ctx, f)
	if err != nil {
		return nil, err
	}
	rows = store.FilterServiceStats(rows, f.ServiceText)
	if llmOnly {
		filtered := rows[:0]
		for _, row := range rows {
			if len(row.Models) > 0 || row.Tokens > 0 {
				filtered = append(filtered, row)
			}
		}
		rows = filtered
	}
	store.SortServiceStats(rows, sortKey, desc)
	list := &store.ServiceList{Services: []store.ServiceStat{}, Total: int64(len(rows))}
	for _, row := range rows {
		list.Summary.Requests += row.Requests
		list.Summary.TokensIn += row.TokensIn
		list.Summary.TokensOut += row.TokensOut
		list.Summary.Tokens += row.Tokens
		list.Summary.Cost += row.Cost
		list.Summary.Evals += row.Evals
		list.Summary.EvalPassed += row.EvalPassed
	}
	if list.Summary.Evals > 0 {
		list.Summary.EvalPassRate = float64(list.Summary.EvalPassed) / float64(list.Summary.Evals) * 100
	}
	if f.Offset < len(rows) {
		end := f.Offset + f.Limit
		if end > len(rows) {
			end = len(rows)
		}
		list.Services = rows[f.Offset:end]
	}
	return list, nil
}
