package api

import (
	"context"
	"net/http"
	"strconv"
	"strings"

	"github.com/obsplatform/obs/server/internal/store"
)

// GET /api/v1/applications：LLM 应用清单（Datadog 的 ml_app 维度）。
// 只做“有哪些应用、各自量级与质量”，排障/成本/评估各自回对应页面。
//
// 分页：?limit=&offset=（默认 50，上限 500）；?llm=1 只返回有模型或 token 的 LLM 应用，
// 并在分页前过滤，保证 total 与页面「共 N 个应用」一致（旧调用不带 llm 时行为不变）。
func (s *Server) handleApplications(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	// ?namespace= 是应用清单的常用筛选（命名空间是应用上面的层级）
	if v := r.URL.Query().Get("namespace"); v != "" && f.Namespace == "" {
		f.Namespace = v
	}
	// ?q= 在应用聚合之后匹配 app / namespace / service / model；
	// 与页内搜索一致，避免把应用内只命中某个 prompt 的部分流量当成整个应用。
	f.AppText = strings.TrimSpace(r.URL.Query().Get("q"))
	// 分页上限 500（与其它列表页一致）：Filter.Normalize 会把 >1000 直接回退成默认 50，
	// 这里按原始 limit 先夹到 500，保证 9999 的真实回显是 500 而不是 50。
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		if n, convErr := strconv.Atoi(raw); convErr == nil && n > 500 {
			f.Limit = 500
		}
	}
	f.Normalize()
	llmOnly := r.URL.Query().Get("llm") == "1"
	sortKey := strings.TrimSpace(r.URL.Query().Get("sort"))
	if sortKey == "" {
		sortKey = "requests"
	}
	switch sortKey {
	case "requests", "error_rate", "p95", "tokens", "cost_usd":
	default:
		writeErr(w, 400, "sort 只能是 requests/error_rate/p95/tokens/cost_usd")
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

	// 可选扩展接口：不塞进 store.Store（避免让测试替身和其它后端被迫实现）。
	type appLister interface {
		ListApplications(context.Context, store.Filter, int, int, bool, string, bool) (*store.AppList, error)
	}
	var list *store.AppList
	if l, ok := s.st.(appLister); ok {
		list, err = l.ListApplications(r.Context(), f, f.Limit, f.Offset, llmOnly, sortKey, desc)
	} else {
		list, err = s.fallbackApplications(r.Context(), f, llmOnly, sortKey, desc)
	}
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if list == nil {
		list = &store.AppList{Applications: []store.AppStat{}}
	}
	if list.Applications == nil {
		list.Applications = []store.AppStat{}
	}
	writeJSON(w, 200, map[string]any{
		"applications": list.Applications,
		"total":        list.Total,
		"limit":        f.Limit,
		"offset":       f.Offset,
		"summary":      list.Summary,
		"sort":         sortKey,
		"dir":          dir,
	})
}

// fallbackApplications 兼容只实现 Applications 的 store（测试替身/旧后端）：
// 切片与汇总在这里补齐，返回形状与分页接口一致。
func (s *Server) fallbackApplications(ctx context.Context, f store.Filter, llmOnly bool, sortKey string, desc bool) (*store.AppList, error) {
	apps, err := s.st.Applications(ctx, f)
	if err != nil {
		return nil, err
	}
	apps = store.FilterAppStats(apps, f.AppText)
	if llmOnly {
		filtered := apps[:0]
		for _, a := range apps {
			if len(a.Models) > 0 || a.Tokens > 0 {
				filtered = append(filtered, a)
			}
		}
		apps = filtered
	}
	store.SortAppStats(apps, sortKey, desc)
	list := &store.AppList{Applications: []store.AppStat{}, Total: int64(len(apps))}
	for _, a := range apps {
		list.Summary.Requests += a.Requests
		list.Summary.TokensIn += a.TokensIn
		list.Summary.TokensOut += a.TokensOut
		list.Summary.Tokens += a.Tokens
		list.Summary.Cost += a.Cost
		list.Summary.Evals += a.Evals
		list.Summary.EvalPassed += a.EvalPassed
	}
	if list.Summary.Evals > 0 {
		list.Summary.EvalPassRate = float64(list.Summary.EvalPassed) / float64(list.Summary.Evals) * 100
	}
	if f.Offset < len(apps) {
		end := f.Offset + f.Limit
		if end > len(apps) {
			end = len(apps)
		}
		list.Applications = apps[f.Offset:end]
	}
	return list, nil
}
