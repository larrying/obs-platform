package doris

import (
	"fmt"
	"strings"

	"github.com/obsplatform/obs/server/internal/store"
)

// where 构造 Doris WHERE 子句（不含 WHERE 关键字），列名统一反引号。
// 不支持的复杂表达式（Expr / score 过滤）由调用方显式拒绝，避免静默忽略过滤条件。
func (d *DB) whereTraces(f store.Filter) (string, []any) {
	var c []string
	var args []any
	add := func(cond string, vs ...any) {
		c = append(c, cond)
		args = append(args, vs...)
	}
	eq := func(col, v string) {
		if v != "" {
			add("`"+col+"` = ?", v)
		}
	}
	eq("tenant", f.Tenant)
	eq("env", f.Env)
	eq("namespace", f.Namespace)
	eq("team", f.Team)
	eq("service", f.Service)
	eq("agent", f.Agent)
	eq("app", f.App)
	eq("status", f.Status)
	eq("user_id", f.UserID)
	eq("session_id", f.Session)
	eq("trace_id", f.TraceID)
	if f.Model != "" {
		add("`models` LIKE ?", "%"+escapeLike(f.Model)+"%")
	}
	if f.Tool != "" {
		add("`tools` LIKE ?", "%"+escapeLike(f.Tool)+"%")
	}
	// 指定 trace_id 时忽略时间窗：详情页按 id 取全量 span，不受默认 1h 窗口影响。
	// 时间窗与 SQLite 统一为「交集」语义：与窗口有交集的 trace/span 都命中
	// （窗口开始前已开始、窗口结束后才结束的跨窗口对象也要算进来）。
	if f.TraceID == "" && len(f.TraceIDs) == 0 {
		if f.FromMs > 0 {
			add("`end_ms` >= ?", f.FromMs)
		}
		if f.ToMs > 0 {
			add("`start_ms` <= ?", f.ToMs)
		}
	}
	if f.MinDurationMs > 0 {
		add("`duration_ms` >= ?", f.MinDurationMs)
	}
	if f.MaxDurationMs > 0 {
		add("`duration_ms` <= ?", f.MaxDurationMs)
	}
	if f.MinCost > 0 {
		add("`cost_usd` >= ?", f.MinCost)
	}
	if f.MinTokens > 0 {
		add("(`input_tokens` + `output_tokens`) >= ?", f.MinTokens)
	}
	if f.Text != "" {
		q := "%" + escapeLike(f.Text) + "%"
		add("(`name` LIKE ? OR `models` LIKE ? OR `tools` LIKE ?)", q, q, q)
	}
	for _, t := range f.ExcludeText {
		if t != "" {
			q := "%" + escapeLike(t) + "%"
			add("NOT (`name` LIKE ? OR `models` LIKE ? OR `tools` LIKE ?)", q, q, q)
		}
	}
	if f.Kind != "" {
		sub := "SELECT `trace_id` FROM `spans` WHERE `kind` = ?"
		args2 := []any{f.Kind}
		if f.Tenant != "" {
			sub += " AND `tenant` = ?"
			args2 = append(args2, f.Tenant)
		}
		add("`trace_id` IN ("+sub+")", args2...)
	}
	if len(f.TraceIDs) > 0 {
		add("`trace_id` IN ("+placeholders(len(f.TraceIDs))+")", anySlice(f.TraceIDs)...)
	}
	if vals, ok := f.In["kind"]; ok && len(vals) > 0 {
		sub := "SELECT `trace_id` FROM `spans` WHERE `kind` IN (" + placeholders(len(vals)) + ")"
		ia := anySlice(vals)
		if f.Tenant != "" {
			sub += " AND `tenant` = ?"
			ia = append(ia, f.Tenant)
		}
		add("`trace_id` IN ("+sub+")", ia...)
	}
	for field, vals := range f.In {
		col, ok := traceCol(field)
		if !ok || len(vals) == 0 {
			continue
		}
		add("`"+col+"` IN ("+placeholders(len(vals))+")", anySlice(vals)...)
	}
	for field, vals := range f.Exclude {
		col, ok := traceCol(field)
		if !ok || len(vals) == 0 {
			continue
		}
		add("`"+col+"` NOT IN ("+placeholders(len(vals))+")", anySlice(vals)...)
	}
	if len(c) == 0 {
		return "1=1", nil
	}
	return strings.Join(c, " AND "), args
}

func (d *DB) whereSpans(f store.Filter) (string, []any) {
	var c []string
	var args []any
	add := func(cond string, vs ...any) {
		c = append(c, cond)
		args = append(args, vs...)
	}
	eq := func(col, v string) {
		if v != "" {
			add("`"+col+"` = ?", v)
		}
	}
	eq("tenant", f.Tenant)
	eq("env", f.Env)
	eq("namespace", f.Namespace)
	eq("team", f.Team)
	eq("service", f.Service)
	eq("agent", f.Agent)
	if f.App != "" {
		// app 归属在链路根 span：过滤 span 时把同链路子 span 一并纳入。
		sub := "SELECT `trace_id` FROM `traces` WHERE COALESCE(NULLIF(`app`,''), `service`) = ?"
		sa := []any{f.App}
		if f.Tenant != "" {
			sub += " AND `tenant` = ?"
			sa = append(sa, f.Tenant)
		}
		add("(COALESCE(NULLIF(`app`,''), `service`) = ? OR `trace_id` IN ("+sub+"))", append(sa, f.App)...)
	}
	eq("kind", f.Kind)
	eq("model", f.Model)
	eq("tool_name", f.Tool)
	eq("status", f.Status)
	eq("user_id", f.UserID)
	eq("session_id", f.Session)
	eq("trace_id", f.TraceID)
	eq("span_id", f.SpanID)
	// 时间窗与 SQLite 统一为「交集」语义：与窗口有交集的 trace/span 都命中
	// （窗口开始前已开始、窗口结束后才结束的跨窗口对象也要算进来）。
	if f.TraceID == "" && len(f.TraceIDs) == 0 {
		if f.FromMs > 0 {
			add("`end_ms` >= ?", f.FromMs)
		}
		if f.ToMs > 0 {
			add("`start_ms` <= ?", f.ToMs)
		}
	}
	if f.MinDurationMs > 0 {
		add("`duration_ms` >= ?", f.MinDurationMs)
	}
	if f.MaxDurationMs > 0 {
		add("`duration_ms` <= ?", f.MaxDurationMs)
	}
	if f.MinCost > 0 {
		add("`cost_usd` >= ?", f.MinCost)
	}
	if f.MinTokens > 0 {
		add("(`input_tokens` + `output_tokens`) >= ?", f.MinTokens)
	}
	if f.Text != "" {
		q := "%" + escapeLike(f.Text) + "%"
		add("(`name` LIKE ? OR `input_preview` LIKE ? OR `output_preview` LIKE ? OR `error_msg` LIKE ?)", q, q, q, q)
	}
	for _, t := range f.ExcludeText {
		if t != "" {
			q := "%" + escapeLike(t) + "%"
			add("NOT (`name` LIKE ? OR `input_preview` LIKE ? OR `output_preview` LIKE ? OR `error_msg` LIKE ?)", q, q, q, q)
		}
	}
	if len(f.TraceIDs) > 0 {
		add("`trace_id` IN ("+placeholders(len(f.TraceIDs))+")", anySlice(f.TraceIDs)...)
	}
	for field, vals := range f.In {
		col, ok := spanCol(field)
		if !ok || len(vals) == 0 {
			continue
		}
		add("`"+col+"` IN ("+placeholders(len(vals))+")", anySlice(vals)...)
	}
	for field, vals := range f.Exclude {
		col, ok := spanCol(field)
		if !ok || len(vals) == 0 {
			continue
		}
		add("`"+col+"` NOT IN ("+placeholders(len(vals))+")", anySlice(vals)...)
	}
	if len(c) == 0 {
		return "1=1", nil
	}
	return strings.Join(c, " AND "), args
}

func traceCol(field string) (string, bool) {
	switch field {
	case "tenant", "env", "namespace", "team", "service", "agent", "agent_id", "agent_type",
		"app", "name", "session", "user", "status", "trace":
		if field == "session" {
			return "session_id", true
		}
		if field == "user" {
			return "user_id", true
		}
		if field == "trace" {
			return "trace_id", true
		}
		return field, true
	}
	return "", false
}

func spanCol(field string) (string, bool) {
	switch field {
	case "tenant", "env", "namespace", "team", "service", "agent", "agent_id", "agent_type",
		"app", "name", "kind", "model", "provider", "status", "session", "user", "trace", "span", "tool", "prompt":
		switch field {
		case "session":
			return "session_id", true
		case "user":
			return "user_id", true
		case "trace":
			return "trace_id", true
		case "span":
			return "span_id", true
		case "tool":
			return "tool_name", true
		case "provider":
			return "gen_ai_system", true
		case "prompt":
			return "prompt_name", true
		}
		return field, true
	}
	return "", false
}

func placeholders(n int) string {
	if n <= 0 {
		return ""
	}
	return strings.TrimSuffix(strings.Repeat("?,", n), ",")
}

func anySlice(in []string) []any {
	out := make([]any, len(in))
	for i, s := range in {
		out[i] = s
	}
	return out
}

func escapeLike(s string) string {
	// Doris LIKE 默认转义符是反斜杠；用户输入里的 % _ \ 需要转义，避免把过滤变成通配。
	r := strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
	return r.Replace(s)
}

func unsupportedFilter(f store.Filter) error {
	if f.Expr != nil {
		return fmt.Errorf("doris: 暂不支持 OR/NOT 复杂表达式（Expr），请拆成单字段过滤")
	}
	if f.ScoreName != "" || f.ScoreMin != nil || f.ScoreMax != nil {
		return fmt.Errorf("doris: 暂不支持 score 过滤（依赖 eval_scores EXISTS）")
	}
	return nil
}
