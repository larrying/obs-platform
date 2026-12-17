package sqlite

import (
	"fmt"
	"strings"

	"github.com/obsplatform/obs/server/internal/store"
)

// Column maps for the two base tables.
var spanLeafCols = map[string]string{
	"service": "service", "app": "app", "agent": "agent", "kind": "kind", "model": "model",
	"tool": "tool_name", "status": "status", "env": "env", "tenant": "tenant",
	"team": "team", "user": "user_id", "session": "session_id",
	"trace": "trace_id", "name": "name", "prompt": "prompt_name",
	"provider": "gen_ai_system", "finish_reason": "finish_reason",
}

var traceLeafCols = map[string]string{
	"service": "service", "app": "app", "agent": "agent", "status": "status", "env": "env",
	"tenant": "tenant", "team": "team", "user": "user_id", "session": "session_id",
	"trace": "trace_id", "name": "name", "model": "models",
}

// Fields that only exist on spans: on a trace query they are evaluated with an
// EXISTS subquery against the trace's spans.
var traceSpanOnly = map[string]string{
	"kind": "kind", "tool": "tool_name", "prompt": "prompt_name",
	"provider": "gen_ai_system", "finish_reason": "finish_reason",
}

func numericCol(field, alias string) (string, bool) {
	p := ""
	if alias != "" {
		p = alias + "."
	}
	switch field {
	case "duration":
		return p + "duration_ms", true
	case "cost":
		return p + "cost_usd", true
	case "tokens":
		return "(" + p + "input_tokens+" + p + "output_tokens)", true
	}
	return "", false
}

// renderExpr renders a predicate tree for the spans table.
func renderExpr(e *store.Expr) (string, []any) {
	if e == nil {
		return "1=1", nil
	}
	switch e.Op {
	case store.OpAnd, store.OpOr:
		parts := make([]string, 0, len(e.Kids))
		var args []any
		for _, k := range e.Kids {
			s, a := renderExpr(k)
			parts = append(parts, "("+s+")")
			args = append(args, a...)
		}
		op := " AND "
		if e.Op == store.OpOr {
			op = " OR "
		}
		return strings.Join(parts, op), args
	case store.OpNot:
		if len(e.Kids) == 0 {
			return "1=1", nil
		}
		s, a := renderExpr(e.Kids[0])
		return "NOT (" + s + ")", a
	case store.OpLeaf:
		return renderLeafSpan(e.Leaf)
	}
	return "1=1", nil
}

func renderLeafSpan(l *store.Leaf) (string, []any) {
	if l == nil {
		return "1=1", nil
	}
	if col, ok := numericCol(l.Field, ""); ok {
		op := map[string]string{"eq": "=", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[l.Cmp]
		if op == "" {
			op = "="
		}
		return col + " " + op + " ?", []any{l.Num}
	}
	if l.Field == "text" || l.Field == "name" {
		if l.Field == "name" {
			return likeClause("name", l), likeArgs(l)
		}
		return "(lower(name) LIKE ? OR lower(input_preview) LIKE ? OR lower(output_preview) LIKE ? OR lower(error_msg) LIKE ?)",
			[]any{pattern(l), pattern(l), pattern(l), pattern(l)}
	}
	// span 属性（@field）：简单键走 json_extract；带点的键（gen_ai.request.model）
	// modernc 的 JSON 路径引号解析不支持，退化为 attrs 文本匹配，精度足够区分键值对。
	if strings.HasPrefix(l.Field, "attr.") {
		key := strings.ReplaceAll(strings.TrimPrefix(l.Field, "attr."), "\"", "")
		simple := key != "" && !strings.ContainsAny(key, ".[]*")
		if simple {
			path := "$." + key
			// 先用 instr 在原文里挡掉不含该键的行：json_extract 每行都要解析 JSON，
			// 而 instr 只是子串比较（500k span 的宽窗口上差一个数量级）。
			pre := `"` + key + `"`
			if l.HasNum {
				op := map[string]string{"eq": "=", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[l.Cmp]
				if op == "" {
					op = "="
				}
				return "(instr(attrs, ?) > 0 AND CAST(json_extract(attrs, ?) AS REAL) " + op + " ?)", []any{pre, path, l.Num}
			}
			return "(instr(attrs, ?) > 0 AND lower(COALESCE(json_extract(attrs, ?),'')) LIKE ?)", []any{pre, path, pattern(l)}
		}
		if l.HasNum {
			op := map[string]string{"eq": "=", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[l.Cmp]
			if op == "" {
				op = "="
			}
			// 数值属性：取出该键后面的数字再比较（文本里形如 "key":123）
			return "CAST(substr(attrs, instr(attrs, ?) + length(?) + 1) AS REAL) " + op + " ?",
				[]any{"\"" + key + "\":", "\"" + key + "\":", l.Num}
		}
		// JSON 里字符串值带引号："key":"value"
		return "lower(attrs) LIKE ?", []any{"%" + `"` + strings.ToLower(key) + `":"` + strings.Trim(pattern(l), "%") + "%"}
	}
	col, ok := spanLeafCols[l.Field]
	if !ok {
		return "(lower(name) LIKE ? OR lower(input_preview) LIKE ?)", []any{pattern(l), pattern(l)}
	}
	return likeClause(col, l), likeArgs(l)
}

// scoreBoundsOf turns a leaf comparison into the inclusive [min,max] pair that
// scoreExists consumes. > and < are treated as >= / <= on purpose: a score
// threshold in the UI is "at least / at most" and eval scores are dense floats.
func scoreBoundsOf(cmp string, num float64) (*float64, *float64) {
	n := num
	switch cmp {
	case "gt", "gte":
		return &n, nil
	case "lt", "lte":
		return nil, &n
	}
	return &n, &n
}

func likeClause(col string, l *store.Leaf) string {
	if l.Cmp == "like" {
		return "lower(" + col + ") LIKE ?"
	}
	return "lower(" + col + ") = lower(?)"
}

func likeArgs(l *store.Leaf) []any { return []any{pattern(l)} }

// pattern turns a Datadog-style wildcard value into a SQL LIKE pattern.
func pattern(l *store.Leaf) string {
	v := strings.ToLower(l.Value)
	if l.Cmp != "like" {
		return v
	}
	v = strings.ReplaceAll(v, "*", "%")
	if !strings.HasPrefix(v, "%") {
		v = "%" + v
	}
	if !strings.HasSuffix(v, "%") {
		v += "%"
	}
	return v
}

// renderTraceExpr renders a predicate tree for the traces table. Span-only
// fields become an EXISTS subquery so `kind:tool` works on a trace query.
func renderTraceExpr(e *store.Expr) (string, []any) {
	if e == nil {
		return "1=1", nil
	}
	switch e.Op {
	case store.OpAnd, store.OpOr:
		parts := make([]string, 0, len(e.Kids))
		var args []any
		for _, k := range e.Kids {
			s, a := renderTraceExpr(k)
			parts = append(parts, "("+s+")")
			args = append(args, a...)
		}
		op := " AND "
		if e.Op == store.OpOr {
			op = " OR "
		}
		return strings.Join(parts, op), args
	case store.OpNot:
		if len(e.Kids) == 0 {
			return "1=1", nil
		}
		s, a := renderTraceExpr(e.Kids[0])
		return "NOT (" + s + ")", a
	case store.OpLeaf:
		return renderLeafTrace(e.Leaf)
	}
	return "1=1", nil
}

func renderLeafTrace(l *store.Leaf) (string, []any) {
	if l == nil {
		return "1=1", nil
	}
	if col, ok := numericCol(l.Field, ""); ok {
		op := map[string]string{"eq": "=", "gt": ">", "gte": ">=", "lt": "<", "lte": "<="}[l.Cmp]
		if op == "" {
			op = "="
		}
		return col + " " + op + " ?", []any{l.Num}
	}
	// 评分叶子（score:>=0.8 OR score:accuracy:0.5 这类保留在表达式树里的情况）：
	// 与 whereTraces 的拍平路径共用同一段 EXISTS，不能退化成全文匹配。
	if l.Field == "score" {
		min, max := scoreBoundsOf(l.Cmp, l.Num)
		return scoreExists(l.Value, min, max)
	}
	if l.Field == "text" {
		// 全文（Langfuse 的 "content" 搜索范围在 trace 层的等价物）：
		// 链路名 + 服务名 + 任一 span 的输入/输出预览。
		// 这一层不能只搜 name —— 用户搜「退款」时，命中的永远是 prompt/completion，
		// 而不是 "agent.run" 这种名字（实测旧实现搜 退款 = 0 条，看起来像搜索坏了）。
		pat := pattern(l)
		return "(lower(name) LIKE ? OR lower(service) LIKE ? OR EXISTS (" +
				"SELECT 1 FROM spans s INDEXED BY ix_spans_trace_kind WHERE s.trace_id = traces.trace_id AND s.tenant = traces.tenant AND " +
				"(lower(s.input_preview) LIKE ? OR lower(s.output_preview) LIKE ?)))",
			[]any{pat, pat, pat, pat}
	}
	// span 属性（@field）：走 span 的 EXISTS 子查询（不静默退化成全文）
	if strings.HasPrefix(l.Field, "attr.") {
		s, a := renderLeafSpan(l)
		return "EXISTS (SELECT 1 FROM spans s INDEXED BY ix_spans_trace_kind WHERE s.trace_id = traces.trace_id AND s.tenant = traces.tenant AND " + s + ")", a
	}
	// kind 是高频过滤：已知 kind 直接用 traces.kind_mask（位掩码/部分索引），
	// 只有 wildcard 或未知取值才回退到 span EXISTS。
	if l.Field == "kind" && (l.Cmp == "" || l.Cmp == "eq" || l.Cmp == "=") {
		if bit := spanKindMask(l.Value); bit != 0 {
			return fmt.Sprintf("(kind_mask & %d) <> 0", bit), nil
		}
	}
	if col, ok := traceSpanOnly[l.Field]; ok {
		s, a := renderLeafSpan(l)
		idx := "ix_spans_trace_kind"
		if l.Field == "tool" {
			idx = "ix_spans_trace_tool"
		}
		return "EXISTS (SELECT 1 FROM spans s INDEXED BY " + idx + " WHERE s.trace_id = traces.trace_id AND s.tenant = traces.tenant AND " +
			strings.ReplaceAll(s, col, "s."+col) + ")", a
	}
	col, ok := traceLeafCols[l.Field]
	if !ok {
		return "lower(name) LIKE ?", []any{pattern(l)}
	}
	if l.Field == "model" {
		return "lower(models) LIKE ?", []any{pattern(l)}
	}
	return likeClause(col, l), likeArgs(l)
}

var _ = fmt.Sprintf
