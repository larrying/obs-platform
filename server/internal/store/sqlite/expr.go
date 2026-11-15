package sqlite

import (
	"fmt"
	"strings"

	"github.com/agentobs/obs-platform/server/internal/store"
)

// Column maps for the two base tables.
var spanLeafCols = map[string]string{
	"service": "service", "agent": "agent", "kind": "kind", "model": "model",
	"tool": "tool_name", "status": "status", "env": "env", "tenant": "tenant",
	"team": "team", "user": "user_id", "session": "session_id",
	"trace": "trace_id", "name": "name", "prompt": "prompt_name",
	"provider": "gen_ai_system", "finish_reason": "finish_reason",
}

var traceLeafCols = map[string]string{
	"service": "service", "agent": "agent", "status": "status", "env": "env",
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
	col, ok := spanLeafCols[l.Field]
	if !ok {
		return "(lower(name) LIKE ? OR lower(input_preview) LIKE ?)", []any{pattern(l), pattern(l)}
	}
	return likeClause(col, l), likeArgs(l)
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
	if l.Field == "text" {
		return "lower(name) LIKE ?", []any{pattern(l)}
	}
	if col, ok := traceSpanOnly[l.Field]; ok {
		s, a := renderLeafSpan(l)
		return "EXISTS (SELECT 1 FROM spans s WHERE s.trace_id = traces.trace_id AND " +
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
