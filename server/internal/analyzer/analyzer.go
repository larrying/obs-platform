// Package analyzer implements the automatic diagnostic engine: it turns
// metric anomalies into Problem cards with root cause, impact, evidence and a
// suggested action (equivalent to Datadog Insights / Dynatrace Problems).
package analyzer

import (
	"context"
	"crypto/sha1"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log"
	"math"
	"os"
	"sort"
	"sync"
	"strings"
	"time"

	"github.com/agentobs/obs-platform/server/internal/model"
	"github.com/agentobs/obs-platform/server/internal/store"
)

type Analyzer struct {
	st       store.Store
	interval time.Duration
	window   time.Duration

	// Per-tool error families are stable for minutes; caching them keeps the
	// scan cheap when many tools fail at once.
	mu       sync.Mutex
	errCache map[string]cachedToolError
}

type cachedToolError struct {
	at time.Time
	g  store.ErrorGroup
	ok bool
}

func New(st store.Store) *Analyzer {
	return &Analyzer{st: st, interval: 60 * time.Second, window: 30 * time.Minute,
		errCache: map[string]cachedToolError{}}
}

func (a *Analyzer) Run(ctx context.Context) {
	t := time.NewTicker(a.interval)
	defer t.Stop()
	a.scan(ctx)
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			a.scan(ctx)
		}
	}
}

func (a *Analyzer) scan(ctx context.Context) {
	now := time.Now()
	to := now.UnixMilli()
	from := to - a.window.Milliseconds()
	prevFrom := from - a.window.Milliseconds()
	f := store.Filter{FromMs: from, ToMs: to, Limit: 1000}
	fp := store.Filter{FromMs: prevFrom, ToMs: from, Limit: 1000}

	// Rule 1: tool failure spike (baseline-aware, Davis style: a 18% failure
	// rate is noise if the tool always fails 18% of the time).
	tools, err := a.st.Breakdown(ctx, f, "tool")
	prevTools, _ := a.st.Breakdown(ctx, fp, "tool")
	prevToolRate := map[string]float64{}
	prevToolP95 := map[string]float64{}
	for _, t := range prevTools {
		if t.Count > 0 {
			prevToolRate[t.Key] = float64(t.Errors) / float64(t.Count) * 100
		}
		prevToolP95[t.Key] = t.P95
	}
	if os.Getenv("AGENTOBS_DEBUG_ANALYZER") == "1" {
		log.Printf("analyzer scan: tools=%d from=%d to=%d", len(tools), from, to)
	}
	if err == nil {
		// Cluster first: when several tools fail with the same error family, it
		// is one incident (an upstream 503), not N problems. Dynatrace merges
		// connected anomalies into a single problem with many affected entities.
		type toolFail struct {
			tool          string
			rate          float64
			count, errors int64
			group         store.ErrorGroup
			hasGroup      bool
		}
		families := map[string][]toolFail{}
		for _, t := range tools {
			if t.Key == "(unknown)" || t.Count < 20 {
				continue
			}
			rate := float64(t.Errors) / float64(t.Count) * 100
			base := prevToolRate[t.Key]
			// Absolute floor 10% (a tool failing 1 in 10 calls is an incident)
			// or a clear jump over its own baseline.
			if rate < 10 || !(rate > base*1.5+2 || rate >= 12) {
				continue
			}
			tf := toolFail{tool: t.Key, rate: rate, count: t.Count, errors: t.Errors}
			if g, ok := a.topErrorForTool(ctx, f, t.Key); ok {
				tf.group, tf.hasGroup = g, true
			}
			key := "other"
			if tf.hasGroup {
				key = tf.group.Type + "|" + truncate(tf.group.Message, 40)
			}
			families[key] = append(families[key], tf)
		}
		emitted := 0
		for key, list := range families {
			if emitted >= 5 {
				break
			}
			emitted++
			var totalCalls, totalErr int64
			toolNames := make([]string, 0, len(list))
			impacted := make([]store.ImpactedEntity, 0, len(list))
			for _, tf := range list {
				totalCalls += tf.count
				totalErr += tf.errors
				toolNames = append(toolNames, tf.tool)
				impacted = append(impacted, store.ImpactedEntity{
					ID: "tool:" + tf.tool, Type: "tool", Name: tf.tool,
					Issue: fmt.Sprintf("失败率 %.0f%%（%d/%d）", tf.rate, tf.errors, tf.count),
					Events: tf.errors, ErrorRate: math.Round(tf.rate*10) / 10,
				})
			}
			sort.Strings(toolNames)
			scope := list[0].tool
			title := fmt.Sprintf("工具 %s 失败率 %.0f%%", scope, list[0].rate)
			cause := "工具调用失败集中在单个工具，通常是下游接口不可用或入参校验失败"
			ev := map[string]any{"tool": scope, "error_rate": list[0].rate, "count": totalCalls}
			if len(list) > 1 {
				scope = "family:" + shortHash(key)
				title = fmt.Sprintf("%d 个工具同时失败：%s", len(list), familyLabel(key))
				cause = fmt.Sprintf("同一类错误波及 %d 个工具（%s），说明是共享下游不可用，而不是单个工具的问题",
					len(list), strings.Join(toolNames, " / "))
				ev["tools"] = toolNames
				ev["tool_count"] = len(list)
			}
			if list[0].hasGroup {
				g := list[0].group
				ev["error_type"] = g.Type
				ev["error_msg"] = g.Message
				ev["sample_trace_id"] = g.TraceID
				ev["sample_service"] = g.Service
				if len(list) == 1 {
					cause = fmt.Sprintf("%s：%s（窗口内 %d 次）。失败集中在该工具的同一类错误上，先查它依赖的下游",
						g.Type, truncate(g.Message, 80), g.Count)
				}
			}
			a.emitImpacted(ctx, "tool_failure", scope, "critical", title, cause,
				fmt.Sprintf("窗口内 %d 次调用、%d 次失败（%d 个工具）", totalCalls, totalErr, len(list)),
				ev, "检查共享下游的可用性（同一 5xx/超时通常来自同一个依赖）；对比最近一次发布",
				float64(totalCalls), impacted)
		}
	}
	// Rule 1b: a tool became slow (tail latency), even if it still succeeds.
	if err == nil {
		for _, t := range tools {
			if t.Key == "(unknown)" || t.Count < 20 || t.P95 < 1500 {
				continue
			}
			if base := prevToolP95[t.Key]; base > 0 && t.P95 < base*1.4 {
				continue
			}
			a.emit(ctx, "tool_slow", t.Key, "warning",
				fmt.Sprintf("工具 %s P95 达 %.0fms", t.Key, t.P95),
				"工具尾延迟劣化，通常是下游限流/超时重试；会直接拖长整个任务耗时",
				fmt.Sprintf("窗口内 %d 次调用，平均 %.0fms，P95 %.0fms", t.Count, t.AvgMs, t.P95),
				map[string]any{"tool": t.Key, "p95_ms": t.P95, "count": t.Count},
				"检查该工具依赖的超时与连接池配置；必要时加缓存或降级", float64(t.Count))
		}
	}

	// Rule 2: latency regression (p95 vs previous window).
	cur, err := a.st.Overview(ctx, f)
	prev, errPrev := a.st.Overview(ctx, fp)
	if err == nil {
		err2 := errPrev
		if err2 == nil && prev.Traces > 10 && cur.Traces > 10 {
			if prev.P95 > 0 && cur.P95 > prev.P95*2 && cur.P95-prev.P95 > 500 {
				a.emit(ctx, "latency", "all", "warning",
					fmt.Sprintf("P95 延迟从 %.0fms 升到 %.0fms", prev.P95, cur.P95),
					"延迟翻倍且与基线显著偏离，优先怀疑模型侧耗时或工具超时重试",
					fmt.Sprintf("当前窗口 p95=%.0fms，上一窗口 p95=%.0fms", cur.P95, prev.P95),
					map[string]any{"p95_now": cur.P95, "p95_prev": prev.P95},
					"下钻最慢 trace 的瓶颈 span；检查模型供应商状态页与超时配置",
					float64(cur.Traces))
			}
			if prev.CostUSD >= 0.1 && cur.CostUSD > prev.CostUSD*2.5 && cur.CostUSD-prev.CostUSD > 0.5 {
				a.emit(ctx, "cost", "all", "warning",
					fmt.Sprintf("成本从 $%.2f 升到 $%.2f（10 分钟窗口）", prev.CostUSD, cur.CostUSD),
					"成本增速远超流量增速，通常是重试风暴或长上下文导致 token 激增",
					fmt.Sprintf("成本 %.2f -> %.2f USD，trace 数 %d -> %d", prev.CostUSD, cur.CostUSD, prev.Traces, cur.Traces),
					map[string]any{"cost_now": cur.CostUSD, "cost_prev": prev.CostUSD},
					"按模型/Agent 拆分成本，检查是否存在失效重试或 Prompt 膨胀",
					float64(cur.Traces))
			}
		}
	}

	// Rule 3: truncated responses (finish_reason=length).
	if rows, err := a.st.Breakdown(ctx, f, "finish_reason"); err == nil {
		var total int64
		for _, r := range rows {
			total += r.Count
		}
		for _, r := range rows {
			if r.Key == "length" && total > 50 {
				rate := float64(r.Count) / float64(total) * 100
				if rate >= 8 {
					a.emit(ctx, "truncation", "all", "warning",
						fmt.Sprintf("%.0f%% 的模型响应被截断（finish_reason=length）", rate),
						"输出 token 达到上限，答案不完整会直接拉低任务完成率",
						fmt.Sprintf("%d/%d 次调用被截断", r.Count, total),
						map[string]any{"truncated": r.Count, "total": total},
						"提高 max_tokens 或要求模型先给结论再展开；检查是否误把长文档塞进上下文",
						float64(r.Count))
				}
			}
		}
	}

	// Rule 4: high error rate overall.
	if cur != nil && cur.Traces > 20 && cur.ErrorRate >= 8 {
		cause := "错误率超过 10% 阈值，属于用户可感知的故障"
		ev := map[string]any{"error_rate": cur.ErrorRate}
		if groups, err := a.st.TopErrors(ctx, f, 3); err == nil && len(groups) > 0 {
			g := groups[0]
			// TopErrors counts failed SPANS: divide by the span-level total,
			// otherwise the share exceeds 100%.
			denom := cur.SpanErrors
			if denom <= 0 {
				denom = cur.Errors
			}
			share := 0.0
			if denom > 0 {
				share = math.Min(100, float64(g.Count)/float64(denom)*100)
			}
			cause = fmt.Sprintf("%s：%s 占失败 span 的 %.0f%%（窗口内 %d 次），集中在服务 %s，先从这里下钻",
				g.Type, truncate(g.Message, 80), share, g.Count, g.Service)
			ev["error_type"] = g.Type
			ev["error_msg"] = g.Message
			ev["error_count"] = g.Count
			ev["share_pct"] = share
			ev["sample_trace_id"] = g.TraceID
			ev["sample_service"] = g.Service
		}
		a.emit(ctx, "error_rate", "all", "critical",
			fmt.Sprintf("整体错误率 %.1f%%", cur.ErrorRate),
			cause,
			fmt.Sprintf("%d/%d 个 trace 失败", cur.Errors, cur.Traces),
			ev,
			"按错误类型分组定位主因；检查最近配置/模型变更",
			float64(cur.Errors))
	}

	// Housekeeping: close what stopped happening.
	a.closeStale(ctx)
}

// closeStale auto-closes problems that haven't been re-detected for 3 windows.
func (a *Analyzer) closeStale(ctx context.Context) {
	cutoff := time.Now().Add(-3 * a.window).UnixMilli()
	if n, err := a.st.CloseStaleProblems(ctx, cutoff); err == nil && n > 0 {
		log.Printf("analyzer: auto-closed %d stale problems", n)
	}
}

// emitImpacted is emit plus the affected-entity list (problem clustering).
func (a *Analyzer) emitImpacted(ctx context.Context, rule, scope, severity, title, cause, impact string,
	evidence map[string]any, suggestion string, count float64, impacted []store.ImpactedEntity) {
	ev, _ := json.Marshal(evidence)
	imp, _ := json.Marshal(impacted)
	now := time.Now()
	category := "errors"
	rootName := scope
	rootType := "tool"
	if v, ok := evidence["error_type"].(string); ok && v != "" && strings.HasPrefix(scope, "family:") {
		rootType, rootName = "error", v
	}
	events, _ := json.Marshal([]store.ProblemEvent{{TsMs: now.UnixMilli(), Kind: "open", Message: title}})
	p := &store.Problem{
		ID: fmt.Sprintf("%s:%s", rule, scope), Tenant: "default", Service: scope,
		Title: title, Severity: severity, Status: "open",
		RootCause: cause, Impact: impact, Evidence: string(ev), Suggestion: suggestion,
		FirstMs: now.UnixMilli(), LastMs: now.UnixMilli(), Count: int64(count),
		Category: category, RootEntity: rootType + ":" + rootName,
		Impacted: string(imp), Events: string(events), Frequent: 1,
	}
	if err := a.st.UpsertProblem(ctx, p); err != nil {
		log.Printf("analyzer: upsert problem: %v", err)
	}
}

func (a *Analyzer) emit(ctx context.Context, rule, scope, severity, title, cause, impact string, evidence map[string]any, suggestion string, count float64) {
	ev, _ := json.Marshal(evidence)
	now := time.Now()
	category := map[string]string{
		"error_rate": "errors", "tool_failure": "errors",
		"latency": "slowdowns", "tool_slow": "slowdowns",
		"cost": "resource", "truncation": "quality",
	}[rule]
	if category == "" {
		category = "errors"
	}
	rootType, rootName := "service", scope
	switch rule {
	case "tool_failure", "tool_slow":
		rootType = "tool"
	case "error_rate", "latency", "cost", "truncation":
		if v, ok := evidence["service"].(string); ok && v != "" {
			rootName = v
		} else {
			rootName = "all"
		}
	}
	if v, ok := evidence["tool"].(string); ok && v != "" && rootType == "tool" {
		rootName = v
	}
	events, _ := json.Marshal([]store.ProblemEvent{
		{TsMs: now.UnixMilli(), Kind: "open", Message: title},
	})
	p := &store.Problem{
		Category:   category,
		RootEntity: rootType + ":" + rootName,
		Events:     string(events),
		DurationMs: 0,
		Frequent:   1,
		ID:        fmt.Sprintf("%s:%s", rule, scope),
		Tenant:    "default",
		Service:   scope,
		Title:     title,
		Severity:  severity,
		Status:    "open",
		RootCause: cause,
		Impact:    impact,
		Evidence:  string(ev),
		Suggestion: suggestion,
		FirstMs:   now.UnixMilli(),
		LastMs:    now.UnixMilli(),
		Count:     int64(count),
	}
	if err := a.st.UpsertProblem(ctx, p); err != nil {
		log.Printf("analyzer: upsert problem: %v", err)
	}
	_ = model.StatusOK
}

// topErrorForTool finds the dominant error family for one tool, so the problem
// card can name the concrete failure instead of a generic hint.
func (a *Analyzer) topErrorForTool(ctx context.Context, f store.Filter, tool string) (store.ErrorGroup, bool) {
	// Scope the aggregation to this tool, otherwise MAX(tool_name) over a mixed
	// group returns an unrelated tool and we never match.
	a.mu.Lock()
	if c, ok := a.errCache[tool]; ok && time.Since(c.at) < 5*time.Minute {
		a.mu.Unlock()
		return c.g, c.ok
	}
	a.mu.Unlock()
	ff := f
	ff.Tool = tool
	groups, err := a.st.TopErrors(ctx, ff, 5)
	a.mu.Lock()
	defer a.mu.Unlock()
	if err != nil {
		a.errCache[tool] = cachedToolError{at: time.Now(), ok: false}
		return store.ErrorGroup{}, false
	}
	for _, g := range groups {
		if g.Tool == tool {
			a.errCache[tool] = cachedToolError{at: time.Now(), g: g, ok: true}
			return g, true
		}
	}
	if len(groups) > 0 {
		a.errCache[tool] = cachedToolError{at: time.Now(), g: groups[0], ok: true}
		return groups[0], true
	}
	a.errCache[tool] = cachedToolError{at: time.Now(), ok: false}
	return store.ErrorGroup{}, false
}

// shortHash keeps a stable problem id for an error family.
func shortHash(s string) string {
	h := sha1.Sum([]byte(s))
	return hex.EncodeToString(h[:4])
}

// familyLabel renders "ToolExecutionError|upstream returned 503..." as a short
// human label for the problem title.
func familyLabel(key string) string {
	parts := strings.SplitN(key, "|", 2)
	if len(parts) == 0 || parts[0] == "other" {
		return "同类错误"
	}
	if len(parts) == 1 {
		return parts[0]
	}
	msg := parts[1]
	if i := strings.Index(msg, ":"); i > 0 {
		msg = msg[:i]
	}
	msg = strings.TrimSpace(strings.TrimRight(truncate(msg, 32), "…"))
	return parts[0] + " · " + msg
}

func truncate(s string, n int) string {
	s = strings.ReplaceAll(s, "\n", " ")
	if len(s) <= n {
		return s
	}
	return s[:n] + "…"
}
