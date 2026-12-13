// Package query implements the search-bar language used across the UI.
//
// Grammar:
//
//	or      := and ( "OR" and )*
//	and     := unary ( "AND"? unary )*
//	unary   := "-" unary | "(" or ")" | term
//	term    := field (":" | ":>" | ":>=" | ":<" | ":<=") value | quoted | word
//
// Examples:
//
//	service:chat env:prod status:error
//	(service:cs-agent OR service:sales-copilot) status:error
//	model:gpt-4* duration:>3000
//	@cost:>=0.01 "退款" -"test"
package query

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/obsplatform/obs/server/internal/store"
)

// ---------------- lexer ----------------

type tokKind int

const (
	tWord tokKind = iota
	tPhrase
	tLParen
	tRParen
	tMinus
	tAnd
	tOr
)

type token struct {
	kind tokKind
	text string
}

func lex(s string) ([]token, error) {
	var out []token
	i := 0
	for i < len(s) {
		c := s[i]
		switch {
		case c == ' ' || c == '\t' || c == '\n':
			i++
		case c == '(':
			out = append(out, token{tLParen, "("})
			i++
		case c == ')':
			out = append(out, token{tRParen, ")"})
			i++
		case c == '"':
			j := i + 1
			var b strings.Builder
			for j < len(s) && s[j] != '"' {
				if s[j] == '\\' && j+1 < len(s) {
					j++
				}
				b.WriteByte(s[j])
				j++
			}
			if j >= len(s) {
				return nil, fmt.Errorf("unterminated quote")
			}
			out = append(out, token{tPhrase, b.String()})
			i = j + 1
		case c == '-' && (i == 0 || s[i-1] == ' ' || s[i-1] == '('):
			out = append(out, token{tMinus, "-"})
			i++
		default:
			j := i
			// Datadog 区间 [lo TO hi] 内部有空格，必须整体吃进一个 token
			for j < len(s) && s[j] != ' ' && s[j] != '(' && s[j] != ')' && s[j] != '"' {
				if s[j] == '[' {
					for j < len(s) && s[j] != ']' {
						j++
					}
					if j < len(s) {
						j++
					}
					break
				}
				j++
			}
			w := s[i:j]
			switch strings.ToUpper(w) {
			case "AND":
				out = append(out, token{tAnd, w})
			case "OR":
				out = append(out, token{tOr, w})
			case "NOT":
				out = append(out, token{tMinus, w})
			default:
				out = append(out, token{tWord, w})
			}
			i = j
		}
	}
	return out, nil
}

// ---------------- parser ----------------

type parser struct {
	toks []token
	pos  int
}

func (p *parser) peek() *token {
	if p.pos < len(p.toks) {
		return &p.toks[p.pos]
	}
	return nil
}

func (p *parser) next() *token {
	t := p.peek()
	if t != nil {
		p.pos++
	}
	return t
}

func (p *parser) parseOr() (*store.Expr, error) {
	left, err := p.parseAnd()
	if err != nil {
		return nil, err
	}
	for {
		t := p.peek()
		if t == nil || t.kind != tOr {
			return left, nil
		}
		p.next()
		right, err := p.parseAnd()
		if err != nil {
			return nil, err
		}
		left = &store.Expr{Op: store.OpOr, Kids: []*store.Expr{left, right}}
	}
}

func (p *parser) parseAnd() (*store.Expr, error) {
	left, err := p.parseUnary()
	if err != nil {
		return nil, err
	}
	for {
		t := p.peek()
		if t == nil || t.kind == tRParen || t.kind == tOr {
			return left, nil
		}
		if t.kind == tAnd {
			p.next()
		}
		right, err := p.parseUnary()
		if err != nil {
			return nil, err
		}
		left = &store.Expr{Op: store.OpAnd, Kids: []*store.Expr{left, right}}
	}
}

func (p *parser) parseUnary() (*store.Expr, error) {
	t := p.peek()
	if t == nil {
		return nil, fmt.Errorf("unexpected end of query")
	}
	if t.kind == tMinus {
		p.next()
		inner, err := p.parseUnary()
		if err != nil {
			return nil, err
		}
		return &store.Expr{Op: store.OpNot, Kids: []*store.Expr{inner}}, nil
	}
	if t.kind == tLParen {
		p.next()
		inner, err := p.parseOr()
		if err != nil {
			return nil, err
		}
		if nt := p.peek(); nt == nil || nt.kind != tRParen {
			return nil, fmt.Errorf("missing )")
		}
		p.next()
		return inner, nil
	}
	return p.parseTerm()
}

func (p *parser) parseTerm() (*store.Expr, error) {
	t := p.next()
	if t == nil {
		return nil, fmt.Errorf("unexpected end of query")
	}
	switch t.kind {
	case tPhrase:
		return &store.Expr{Op: store.OpLeaf, Leaf: &store.Leaf{Field: "text", Cmp: "text", Value: t.text}}, nil
	case tWord:
		// field:"quoted value"
		if strings.HasSuffix(t.text, ":") && p.peek() != nil && p.peek().kind == tPhrase {
			val := p.next().text
			return termExpr(strings.TrimSuffix(t.text, ":"), val)
		}
		return parseWord(t.text)
	default:
		return nil, fmt.Errorf("unexpected token %q", t.text)
	}
}

func parseWord(w string) (*store.Expr, error) {
	i := strings.Index(w, ":")
	if i <= 0 {
		return &store.Expr{Op: store.OpLeaf, Leaf: &store.Leaf{Field: "text", Cmp: "text", Value: w}}, nil
	}
	return termExpr(w[:i], w[i+1:])
}

func termExpr(field, val string) (*store.Expr, error) {
	if val == "" {
		return nil, fmt.Errorf("empty value for %q", field)
	}
	// Datadog 区间语法：duration:[100 TO 500] / @cost:[0.01 TO 1]
	if strings.HasPrefix(val, "[") && strings.HasSuffix(val, "]") {
		body := strings.TrimSuffix(strings.TrimPrefix(val, "["), "]")
		parts := strings.SplitN(body, " TO ", 2)
		if len(parts) != 2 {
			return nil, fmt.Errorf("range must look like [lo TO hi]")
		}
		lo, hi := strings.TrimSpace(parts[0]), strings.TrimSpace(parts[1])
		loE, err := termExpr(field, ">="+lo)
		if err != nil {
			return nil, err
		}
		hiE, err := termExpr(field, "<="+hi)
		if err != nil {
			return nil, err
		}
		return &store.Expr{Op: store.OpAnd, Kids: []*store.Expr{loE, hiE}}, nil
	}
	// 评分过滤：score:[评估器名:]操作符值（score:>=0.8 / score:accuracy:>0.5 / score:accuracy:pass）。
	// 两段只写比较符 = 该链路任意一条评分满足即可；三段再多限一个评估器。
	// 放在区间语法之后，score:[0.5 TO 0.8] 递归回来时才能落到这里。
	if f := canonical(field); f == "score" {
		return scoreExpr(val)
	}
	f := canonical(field)
	leaf := &store.Leaf{Field: f, Value: val}
	switch {
	case strings.HasPrefix(val, ">="):
		leaf.Cmp, leaf.Value = "gte", strings.TrimPrefix(val, ">=")
	case strings.HasPrefix(val, "<="):
		leaf.Cmp, leaf.Value = "lte", strings.TrimPrefix(val, "<=")
	case strings.HasPrefix(val, ">"):
		leaf.Cmp, leaf.Value = "gt", strings.TrimPrefix(val, ">")
	case strings.HasPrefix(val, "<"):
		leaf.Cmp, leaf.Value = "lt", strings.TrimPrefix(val, "<")
	case strings.Contains(val, "*"):
		leaf.Cmp = "like"
	default:
		leaf.Cmp = "eq"
	}
	if f == "text" {
		leaf.Cmp = "text"
	}
	if strings.HasPrefix(f, "attr.") {
		// 属性值能解析成数字就按数值比较（@http.status_code:[400 TO 499]）
		v := strings.TrimSuffix(leaf.Value, "ms")
		if n, err := strconv.ParseFloat(v, 64); err == nil {
			leaf.Value, leaf.Num, leaf.HasNum = v, n, true
		}
	}
	if isNumericField(f) {
		leaf.Value = strings.TrimSuffix(leaf.Value, "ms")
		n, err := strconv.ParseFloat(leaf.Value, 64)
		if err != nil {
			return nil, fmt.Errorf("invalid number %q for %s", leaf.Value, field)
		}
		leaf.Num, leaf.HasNum = n, true
	}
	return &store.Expr{Op: store.OpLeaf, Leaf: leaf}, nil
}

func isNumericField(f string) bool {
	switch f {
	case "duration", "cost", "tokens":
		return true
	}
	return false
}

// scoreExpr 解析 `score:[评估器名:]操作符值`。评估器名保留在 Leaf.Value 上，
// 阈值放 Leaf.Num；比较符缺省为等值。pass/fail 按 label 语义映射成 1/0。
func scoreExpr(val string) (*store.Expr, error) {
	name, rest := "", val
	if i := strings.LastIndex(val, ":"); i >= 0 {
		name, rest = strings.TrimSpace(val[:i]), val[i+1:]
	}
	cmp := "eq"
	switch {
	case strings.HasPrefix(rest, ">="):
		cmp, rest = "gte", strings.TrimPrefix(rest, ">=")
	case strings.HasPrefix(rest, "<="):
		cmp, rest = "lte", strings.TrimPrefix(rest, "<=")
	case strings.HasPrefix(rest, ">"):
		cmp, rest = "gt", strings.TrimPrefix(rest, ">")
	case strings.HasPrefix(rest, "<"):
		cmp, rest = "lt", strings.TrimPrefix(rest, "<")
	}
	raw := strings.TrimSpace(rest)
	num := 0.0
	switch strings.ToLower(raw) {
	case "pass":
		num = 1
	case "fail":
		num = 0
	default:
		n, err := strconv.ParseFloat(raw, 64)
		if err != nil {
			return nil, fmt.Errorf("score 的值必须是数字，收到 %q", raw)
		}
		num = n
	}
	return &store.Expr{Op: store.OpLeaf, Leaf: &store.Leaf{
		Field: "score", Cmp: cmp, Value: name, Num: num, HasNum: true,
	}}, nil
}

// canonical maps query synonyms onto canonical field names.
func canonical(f string) string {
	// @ 开头是 span 属性（Datadog 语义）：@http.status_code → attr.http.status_code
	if strings.HasPrefix(strings.TrimSpace(f), "@") {
		name := strings.TrimPrefix(strings.ToLower(strings.TrimSpace(f)), "@")
		name = strings.ReplaceAll(name, ":", ".")
		switch name {
		case "duration", "duration_ms":
			return "duration"
		case "cost", "cost_usd":
			return "cost"
		case "tokens", "total_tokens":
			return "tokens"
		}
		return "attr." + name
	}
	switch strings.ToLower(f) {
	case "service", "svc":
		return "service"
	case "agent":
		return "agent"
	case "app", "ml_app", "application":
		return "app"
	case "kind", "span.kind":
		return "kind"
	case "model":
		return "model"
	case "tool", "tool.name":
		return "tool"
	case "status":
		return "status"
	case "namespace", "ns", "sys", "biz", "domain":
		return "namespace"
	case "env", "environment":
		return "env"
	case "tenant":
		return "tenant"
	case "team":
		return "team"
	case "user", "user.id", "enduser.id":
		return "user"
	case "session", "session.id":
		return "session"
	case "trace", "trace_id":
		return "trace"
	case "name":
		return "name"
	case "prompt", "prompt.name":
		return "prompt"
	case "provider", "gen_ai.system":
		return "provider"
	case "finish_reason":
		return "finish_reason"
	case "duration", "duration_ms", "@duration":
		return "duration"
	case "cost", "cost_usd", "@cost":
		return "cost"
	case "tokens", "total_tokens", "@tokens":
		return "tokens"
	case "score":
		return "score"
	}
	return "text"
}

// ---------------- public API ----------------

// Parse converts a query string into a store.Filter. Simple AND-only queries
// are also projected onto the flat fields so the pre-aggregation fast path can
// be used; anything with OR / NOT / wildcards keeps a predicate tree.
func Parse(s string, base store.Filter) (store.Filter, error) {
	f := base
	s = strings.TrimSpace(s)
	if s == "" {
		return f, nil
	}
	toks, err := lex(s)
	if err != nil {
		return f, err
	}
	p := &parser{toks: toks}
	expr, err := p.parseOr()
	if err != nil {
		return f, err
	}
	if p.pos != len(p.toks) {
		return f, fmt.Errorf("unexpected token %q", p.toks[p.pos].text)
	}
	f.Expr = expr
	projectFlat(&f)
	return f, nil
}

// rollupInFields are dimensions that the pre-aggregation can express as IN().
var rollupInFields = map[string]bool{
	"service": true, "agent": true, "kind": true, "model": true, "tool": true,
	"status": true, "env": true, "tenant": true, "prompt": true, "provider": true,
}

// projectFlat fills the legacy flat fields when the tree is a pure conjunction
// of equality leaves (plus same-field OR groups, which become IN lists), and
// drops the tree in that case (rollup friendly).
func projectFlat(f *store.Filter) {
	if f.Expr == nil {
		return
	}
	// Split the top-level conjunction into child expressions (OR groups stay
	// intact so they can become IN lists).
	var kids []*store.Expr
	var split func(*store.Expr)
	split = func(n *store.Expr) {
		if n.Op == store.OpAnd {
			for _, k := range n.Kids {
				split(k)
			}
			return
		}
		kids = append(kids, n)
	}
	split(f.Expr)
	// score 叶子拍平到 ScoreMin/ScoreMax/ScoreName（whereTraces 用 eval_scores 的
	// EXISTS 子查询消费它们）。拍平之后必须真的落到 Filter 上，否则
	// `score:>=0.8` 会被静默忽略（kind 就是在 whereTraces 里被丢掉过）。
	score, hasScore, scoreOK := scoreRange(kids)
	if hasScore && !scoreOK {
		return // 多个评估器 / 拍不平的约束：交给表达式树
	}
	var orGroups []*store.Expr
	for _, k := range kids {
		if k.Op == store.OpLeaf && k.Leaf != nil && k.Leaf.Field == "score" {
			continue
		}
		if k.Op == store.OpLeaf && (k.Leaf.Cmp == "eq" || k.Leaf.Cmp == "text") {
			continue
		}
		if k.Op == store.OpOr {
			orGroups = append(orGroups, k)
			continue
		}
		return
	}
	// Same-field OR -> IN
	for _, or := range orGroups {
		vals, field, ok := sameFieldEq(or)
		if !ok || !rollupInFields[field] {
			return
		}
		if f.In == nil {
			f.In = map[string][]string{}
		}
		f.In[field] = append(f.In[field], vals...)
	}
	for _, k := range kids {
		if k.Op != store.OpLeaf || k.Leaf == nil || k.Leaf.Field == "score" {
			continue
		}
		l := k.Leaf
		switch l.Field {
		case "service":
			f.Service = l.Value
		case "agent":
			f.Agent = l.Value
		case "app":
			f.App = l.Value
		case "kind":
			f.Kind = l.Value
		case "model":
			f.Model = l.Value
		case "tool":
			f.Tool = l.Value
		case "status":
			f.Status = l.Value
		case "env":
			f.Env = l.Value
		case "namespace":
			f.Namespace = l.Value
		case "tenant":
			f.Tenant = l.Value
		case "team":
			f.Team = l.Value
		case "user":
			f.UserID = l.Value
		case "session":
			f.Session = l.Value
		case "trace":
			f.TraceID = l.Value
		case "text":
			if f.Text == "" {
				f.Text = l.Value
			} else {
				f.Text += " " + l.Value
			}
		default:
			return // has a field the flat filter cannot express
		}
	}
	if hasScore {
		f.ScoreName, f.ScoreMin, f.ScoreMax = score.name, score.min, score.max
	}
	f.Expr = nil
}

// scoreRange folds the score leaves of one conjunction into a single range:
// two bounds on the same side tighten to the stricter one, and `=` becomes
// min=max. ok is false when the leaves cannot share one range (two different
// evaluators, e.g. `score:>=0.8 score:accuracy:>0.9`), so the caller keeps the
// predicate tree instead of silently dropping a condition.
func scoreRange(kids []*store.Expr) (r scoreBounds, found, ok bool) {
	ok = true
	var named bool
	for _, k := range kids {
		if k.Op != store.OpLeaf || k.Leaf == nil || k.Leaf.Field != "score" {
			continue
		}
		l := k.Leaf
		if !named {
			r.name, named = l.Value, true
		} else if l.Value != r.name {
			return r, true, false
		}
		n := l.Num
		switch l.Cmp {
		case "gt", "gte":
			if r.min == nil || n > *r.min {
				r.min = &n
			}
		case "lt", "lte":
			if r.max == nil || n < *r.max {
				r.max = &n
			}
		case "eq":
			if r.min == nil || n > *r.min {
				r.min = &n
			}
			if r.max == nil || n < *r.max {
				r.max = &n
			}
		default:
			return r, true, false
		}
		found = true
	}
	return r, found, ok
}

type scoreBounds struct {
	name string
	min  *float64
	max  *float64
}

// sameFieldEq returns the values of an OR where every branch is an equality
// leaf on the same field.
func sameFieldEq(e *store.Expr) ([]string, string, bool) {
	var out []string
	var field string
	var walk func(*store.Expr) bool
	walk = func(n *store.Expr) bool {
		if n == nil {
			return false
		}
		if n.Op == store.OpLeaf {
			if n.Leaf == nil || n.Leaf.Cmp != "eq" {
				return false
			}
			if field == "" {
				field = n.Leaf.Field
			} else if field != n.Leaf.Field {
				return false
			}
			out = append(out, n.Leaf.Value)
			return true
		}
		if n.Op != store.OpOr {
			return false
		}
		for _, k := range n.Kids {
			if !walk(k) {
				return false
			}
		}
		return true
	}
	if !walk(e) || field == "" {
		return nil, "", false
	}
	return out, field, true
}

func flattenAnd(e *store.Expr) []*store.Leaf {
	if e == nil {
		return nil
	}
	switch e.Op {
	case store.OpLeaf:
		return []*store.Leaf{e.Leaf}
	case store.OpAnd:
		var out []*store.Leaf
		for _, k := range e.Kids {
			l := flattenAnd(k)
			if l == nil {
				return nil
			}
			out = append(out, l...)
		}
		return out
	}
	return nil
}
