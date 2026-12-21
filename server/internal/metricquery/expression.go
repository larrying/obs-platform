package metricquery

import (
	"fmt"
	"math"
	"net/http"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var exprRefRe = regexp.MustCompile(`\$([A-Z][A-Z0-9]*)`)

// ValidateExpressionTargets validates Grafana __expr__ math targets and their
// references. Formula targets are stored exactly as Grafana stores server-side
// expressions; no separate FormulaSpec is introduced.
func ValidateExpressionTargets(targets []PromQuery) ([]string, error) {
	ids := map[string]bool{}
	for _, q := range targets {
		if stringsTrim(q.RefID) == "" {
			return nil, &Error{Status: http.StatusBadRequest, Message: "target 缺少 refId"}
		}
		if ids[q.RefID] {
			return nil, &Error{Status: http.StatusBadRequest, Message: "refId 重复：" + q.RefID}
		}
		ids[q.RefID] = true
	}
	exprs := map[string]PromQuery{}
	for _, q := range targets {
		if q.IsExpression() {
			exprs[q.RefID] = q
		}
	}
	visiting := map[string]bool{}
	done := map[string]bool{}
	var visit func(string) error
	visit = func(id string) error {
		if visiting[id] {
			return &Error{Status: http.StatusBadRequest, Message: "表达式存在循环引用：" + id}
		}
		if done[id] {
			return nil
		}
		q, ok := exprs[id]
		if !ok {
			return nil
		}
		visiting[id] = true
		for _, m := range exprRefRe.FindAllStringSubmatch(q.Expression, -1) {
			ref := m[1]
			if !ids[ref] {
				return &Error{Status: http.StatusBadRequest, Message: id + " 引用了不存在的 refId " + ref}
			}
			if err := visit(ref); err != nil {
				return err
			}
		}
		delete(visiting, id)
		done[id] = true
		return nil
	}
	for id := range exprs {
		if err := visit(id); err != nil {
			return nil, err
		}
	}
	return []string{"表达式 target 使用 Grafana math / __expr__ 形态"}, nil
}

// OrderExpressionTargets returns expression targets in dependency order while
// preserving declaration order among independent formulas.
func OrderExpressionTargets(targets []PromQuery) ([]PromQuery, error) {
	if _, err := ValidateExpressionTargets(targets); err != nil {
		return nil, err
	}
	byID := make(map[string]PromQuery, len(targets))
	expressions := make([]PromQuery, 0)
	for _, target := range targets {
		byID[target.RefID] = target
		if target.IsExpression() {
			expressions = append(expressions, target)
		}
	}
	done := map[string]bool{}
	var out []PromQuery
	var visit func(string)
	visit = func(id string) {
		if done[id] {
			return
		}
		target, ok := byID[id]
		if !ok || !target.IsExpression() {
			return
		}
		for _, match := range exprRefRe.FindAllStringSubmatch(target.Expression, -1) {
			visit(match[1])
		}
		done[id] = true
		out = append(out, target)
	}
	for _, target := range expressions {
		visit(target.RefID)
	}
	return out, nil
}

type scalarSeries struct {
	name   string
	labels map[string]string
	values map[int64]float64
	scalar *float64
}

type mathValue interface {
	resolve(map[string][]Series) ([]scalarSeries, error)
}

type numberValue struct{ value float64 }

func (v numberValue) resolve(map[string][]Series) ([]scalarSeries, error) {
	x := v.value
	return []scalarSeries{{name: strconv.FormatFloat(x, 'g', -1, 64), labels: map[string]string{}, values: map[int64]float64{}, scalar: &x}}, nil
}

type refValue struct{ id string }

func (v refValue) resolve(inputs map[string][]Series) ([]scalarSeries, error) {
	in := inputs[v.id]
	if len(in) == 0 {
		return nil, &Error{Status: http.StatusBadRequest, Message: "表达式引用的 " + v.id + " 没有结果"}
	}
	out := make([]scalarSeries, 0, len(in))
	for _, s := range in {
		vals := map[int64]float64{}
		for _, pt := range s.Points {
			ts, ok1 := pt[0].(int64)
			val, ok2 := pt[1].(float64)
			if ok1 && ok2 {
				vals[ts] = val
			}
		}
		out = append(out, scalarSeries{name: s.Name, labels: cloneLabels(s.Labels), values: vals})
	}
	return out, nil
}

type binaryValue struct {
	op          byte
	left, right mathValue
}

func (v binaryValue) resolve(inputs map[string][]Series) ([]scalarSeries, error) {
	lv, err := v.left.resolve(inputs)
	if err != nil {
		return nil, err
	}
	rv, err := v.right.resolve(inputs)
	if err != nil {
		return nil, err
	}
	out := []scalarSeries{}
	for _, left := range lv {
		for _, right := range rv {
			s := scalarSeries{
				name:   left.name + " " + string(v.op) + " " + right.name,
				labels: cloneLabels(left.labels), values: map[int64]float64{},
			}
			switch {
			case left.scalar != nil && right.scalar != nil:
				if val, ok := calculate(v.op, *left.scalar, *right.scalar); ok && finite(val) {
					s.scalar = &val
				}
			case left.scalar != nil:
				for ts, rv := range right.values {
					if val, ok := calculate(v.op, *left.scalar, rv); ok && finite(val) {
						s.values[ts] = val
					}
				}
			case right.scalar != nil:
				for ts, lv := range left.values {
					if val, ok := calculate(v.op, lv, *right.scalar); ok && finite(val) {
						s.values[ts] = val
					}
				}
			default:
				for ts, lv := range left.values {
					rv, ok := right.values[ts]
					if !ok {
						continue
					}
					if val, ok := calculate(v.op, lv, rv); ok && finite(val) {
						s.values[ts] = val
					}
				}
			}
			if s.scalar != nil || len(s.values) > 0 {
				out = append(out, s)
			}
		}
	}
	return out, nil
}

func EvaluateMath(expression string, inputs map[string][]Series) ([]Series, error) {
	p := &expressionParser{src: stringsTrim(expression)}
	value, err := p.parseExpression()
	if err != nil {
		return nil, err
	}
	p.space()
	if p.pos != len(p.src) {
		return nil, &Error{Status: http.StatusBadRequest, Message: fmt.Sprintf("表达式第 %d 个字符无法解析", p.pos+1)}
	}
	values, err := value.resolve(inputs)
	if err != nil {
		return nil, err
	}
	out := make([]Series, 0, len(values))
	for _, s := range values {
		points := make([][2]any, 0, len(s.values))
		if s.scalar != nil {
			points = append(points, [2]any{int64(0), *s.scalar})
		} else {
			for ts, val := range s.values {
				points = append(points, [2]any{ts, val})
			}
			sort.Slice(points, func(i, j int) bool { return points[i][0].(int64) < points[j][0].(int64) })
		}
		out = append(out, Series{Name: s.name, Labels: s.labels, Points: points})
	}
	return out, nil
}

func finite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

func calculate(op byte, a, b float64) (float64, bool) {
	switch op {
	case '+':
		return a + b, true
	case '-':
		return a - b, true
	case '*':
		return a * b, true
	case '/':
		if b == 0 {
			return 0, false
		}
		return a / b, true
	}
	return 0, false
}

func cloneLabels(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

type expressionParser struct {
	src string
	pos int
}

func (p *expressionParser) parseExpression() (mathValue, error) {
	left, err := p.parseTerm()
	if err != nil {
		return nil, err
	}
	for {
		p.space()
		if p.pos >= len(p.src) || (p.src[p.pos] != '+' && p.src[p.pos] != '-') {
			return left, nil
		}
		op := p.src[p.pos]
		p.pos++
		right, err := p.parseTerm()
		if err != nil {
			return nil, err
		}
		left = binaryValue{op: op, left: left, right: right}
	}
}

func (p *expressionParser) parseTerm() (mathValue, error) {
	left, err := p.parseFactor()
	if err != nil {
		return nil, err
	}
	for {
		p.space()
		if p.pos >= len(p.src) || (p.src[p.pos] != '*' && p.src[p.pos] != '/') {
			return left, nil
		}
		op := p.src[p.pos]
		p.pos++
		right, err := p.parseFactor()
		if err != nil {
			return nil, err
		}
		left = binaryValue{op: op, left: left, right: right}
	}
}

func (p *expressionParser) parseFactor() (mathValue, error) {
	p.space()
	if p.pos >= len(p.src) {
		return nil, &Error{Status: http.StatusBadRequest, Message: "表达式不完整"}
	}
	if p.src[p.pos] == '(' {
		p.pos++
		v, err := p.parseExpression()
		if err != nil {
			return nil, err
		}
		p.space()
		if p.pos >= len(p.src) || p.src[p.pos] != ')' {
			return nil, &Error{Status: http.StatusBadRequest, Message: "表达式缺少右括号"}
		}
		p.pos++
		return v, nil
	}
	if p.src[p.pos] == '$' {
		start := p.pos
		p.pos++
		for p.pos < len(p.src) && ((p.src[p.pos] >= 'A' && p.src[p.pos] <= 'Z') || (p.src[p.pos] >= '0' && p.src[p.pos] <= '9')) {
			p.pos++
		}
		if p.pos-start == 1 {
			return nil, &Error{Status: http.StatusBadRequest, Message: "表达式缺少 refId"}
		}
		return refValue{id: p.src[start+1 : p.pos]}, nil
	}
	start := p.pos
	if p.src[p.pos] == '+' || p.src[p.pos] == '-' {
		p.pos++
	}
	for p.pos < len(p.src) && ((p.src[p.pos] >= '0' && p.src[p.pos] <= '9') || p.src[p.pos] == '.') {
		p.pos++
	}
	if p.pos == start || (p.pos == start+1 && (p.src[start] == '+' || p.src[start] == '-')) {
		return nil, &Error{Status: http.StatusBadRequest, Message: "表达式需要数字或 $refId"}
	}
	n, err := strconv.ParseFloat(p.src[start:p.pos], 64)
	if err != nil {
		return nil, &Error{Status: http.StatusBadRequest, Message: "表达式数字非法：" + p.src[start:p.pos]}
	}
	return numberValue{value: n}, nil
}

func (p *expressionParser) space() {
	for p.pos < len(p.src) && (p.src[p.pos] == ' ' || p.src[p.pos] == '\t' || p.src[p.pos] == '\n' || p.src[p.pos] == '\r') {
		p.pos++
	}
}

// Keep strings imported for older Go versions where parser paths are built
// conditionally.
var _ = strings.Builder{}
