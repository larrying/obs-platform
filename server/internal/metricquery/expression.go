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

var exprRefRe = regexp.MustCompile(`\$([A-Za-z][A-Za-z0-9]*)`)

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
	name        string
	labels      map[string]string
	values      map[int64]float64
	nulls       map[int64]bool
	scalarValue *float64
	nullScalar  bool
}

func (s scalarSeries) isScalar() bool { return s.scalarValue != nil || s.nullScalar }

func scalarNumber(s scalarSeries) float64 {
	if s.scalarValue == nil {
		return 0
	}
	return *s.scalarValue
}

type mathValue interface {
	resolve(map[string][]Series) ([]scalarSeries, error)
}

type numberValue struct{ value float64 }

func (v numberValue) resolve(map[string][]Series) ([]scalarSeries, error) {
	x := v.value
	return []scalarSeries{{
		name:        strconv.FormatFloat(x, 'g', -1, 64),
		labels:      map[string]string{},
		values:      map[int64]float64{},
		nulls:       map[int64]bool{},
		scalarValue: &x,
	}}, nil
}

type nullValue struct{}

func (nullValue) resolve(map[string][]Series) ([]scalarSeries, error) {
	return []scalarSeries{{name: "null", labels: map[string]string{}, values: map[int64]float64{}, nulls: map[int64]bool{}, nullScalar: true}}, nil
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
		out = append(out, scalarSeries{name: s.Name, labels: cloneLabels(s.Labels), values: vals, nulls: map[int64]bool{}})
	}
	return out, nil
}

type unaryValue struct {
	op   string
	expr mathValue
}

func (v unaryValue) resolve(inputs map[string][]Series) ([]scalarSeries, error) {
	in, err := v.expr.resolve(inputs)
	if err != nil {
		return nil, err
	}
	out := make([]scalarSeries, 0, len(in))
	for _, s := range in {
		result := scalarSeries{name: v.op + "(" + s.name + ")", labels: cloneLabels(s.labels), values: map[int64]float64{}, nulls: map[int64]bool{}}
		if s.isScalar() {
			if s.nullScalar {
				result.nullScalar = true
			} else {
				val, isNull := unaryPoint(v.op, *s.scalarValue, false)
				if isNull {
					result.nullScalar = true
				} else {
					result.scalarValue = &val
				}
			}
		} else {
			for ts, lv := range s.values {
				val, isNull := unaryPoint(v.op, lv, s.nulls[ts])
				if isNull {
					result.nulls[ts] = true
				} else {
					result.values[ts] = val
				}
			}
			for ts := range s.nulls {
				if _, ok := s.values[ts]; !ok {
					result.nulls[ts] = true
				}
			}
		}
		out = append(out, result)
	}
	return out, nil
}

type functionValue struct {
	name string
	args []mathValue
}

func (v functionValue) resolve(inputs map[string][]Series) ([]scalarSeries, error) {
	args := make([][]scalarSeries, 0, len(v.args))
	for _, arg := range v.args {
		resolved, err := arg.resolve(inputs)
		if err != nil {
			return nil, err
		}
		args = append(args, resolved)
	}
	if len(args) == 0 {
		return evalZeroArgFunction(v.name)
	}
	if len(args) != 1 {
		return nil, &Error{Status: http.StatusBadRequest, Message: fmt.Sprintf("函数 %s 只支持 1 个参数", v.name)}
	}
	in := args[0]
	out := make([]scalarSeries, 0, len(in))
	for _, s := range in {
		result := scalarSeries{name: v.name + "(" + s.name + ")", labels: cloneLabels(s.labels), values: map[int64]float64{}, nulls: map[int64]bool{}}
		if s.isScalar() {
			val, isNull, ok := evalFunctionPoint(v.name, scalarNumber(s), s.nullScalar)
			if !ok {
				return nil, &Error{Status: http.StatusBadRequest, Message: "未知函数：" + v.name}
			}
			if isNull {
				result.nullScalar = true
			} else {
				result.scalarValue = &val
			}
		} else {
			seen := map[int64]bool{}
			for ts, lv := range s.values {
				seen[ts] = true
				val, isNull, ok := evalFunctionPoint(v.name, lv, s.nulls[ts])
				if !ok {
					return nil, &Error{Status: http.StatusBadRequest, Message: "未知函数：" + v.name}
				}
				if isNull {
					result.nulls[ts] = true
				} else {
					result.values[ts] = val
				}
			}
			for ts := range s.nulls {
				if seen[ts] {
					continue
				}
				val, isNull, ok := evalFunctionPoint(v.name, 0, true)
				if !ok {
					return nil, &Error{Status: http.StatusBadRequest, Message: "未知函数：" + v.name}
				}
				if isNull {
					result.nulls[ts] = true
				} else {
					result.values[ts] = val
				}
			}
		}
		out = append(out, result)
	}
	return out, nil
}

func evalZeroArgFunction(name string) ([]scalarSeries, error) {
	switch strings.ToLower(name) {
	case "nan":
		return numberValue{value: math.NaN()}.resolve(nil)
	case "inf":
		return numberValue{value: math.Inf(1)}.resolve(nil)
	case "infn":
		return numberValue{value: math.Inf(-1)}.resolve(nil)
	case "null":
		return nullValue{}.resolve(nil)
	default:
		return nil, &Error{Status: http.StatusBadRequest, Message: "未知函数：" + name}
	}
}

func evalFunctionPoint(name string, v float64, isNull bool) (float64, bool, bool) {
	switch strings.ToLower(name) {
	case "abs":
		if isNull {
			return 0, true, true
		}
		return math.Abs(v), false, true
	case "log":
		if isNull {
			return 0, true, true
		}
		return math.Log(v), false, true
	case "round":
		if isNull {
			return 0, true, true
		}
		return math.Round(v), false, true
	case "ceil":
		if isNull {
			return 0, true, true
		}
		return math.Ceil(v), false, true
	case "floor":
		if isNull {
			return 0, true, true
		}
		return math.Floor(v), false, true
	case "is_nan":
		if isNull {
			return 0, false, true
		}
		if math.IsNaN(v) {
			return 1, false, true
		}
		return 0, false, true
	case "is_null":
		if isNull {
			return 1, false, true
		}
		return 0, false, true
	case "is_inf":
		if isNull {
			return 0, false, true
		}
		if math.IsInf(v, 0) {
			return 1, false, true
		}
		return 0, false, true
	case "is_number":
		if isNull || math.IsNaN(v) {
			return 0, false, true
		}
		return 1, false, true
	}
	return 0, false, false
}

type binaryValue struct {
	op          string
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
	appendPair := func(left, right scalarSeries) {
		s := scalarSeries{
			name:   left.name + " " + v.op + " " + right.name,
			labels: cloneLabels(left.labels),
			values: map[int64]float64{},
			nulls:  map[int64]bool{},
		}
		leftScalar, rightScalar := left.isScalar(), right.isScalar()
		switch {
		case leftScalar && rightScalar:
			val, isNull, ok := binaryPoint(v.op, scalarNumber(left), left.nullScalar, scalarNumber(right), right.nullScalar)
			if ok && !isNull {
				s.scalarValue = &val
			} else if ok && isNull {
				s.nullScalar = true
			}
		case leftScalar:
			for ts, rv := range right.values {
				val, isNull, ok := binaryPoint(v.op, scalarNumber(left), left.nullScalar, rv, right.nulls[ts])
				if !ok {
					continue
				}
				if isNull {
					s.nulls[ts] = true
				} else {
					s.values[ts] = val
				}
			}
			for ts := range right.nulls {
				if _, ok := right.values[ts]; !ok {
					val, isNull, ok := binaryPoint(v.op, scalarNumber(left), left.nullScalar, 0, true)
					if ok && isNull {
						s.nulls[ts] = true
					} else if ok {
						s.values[ts] = val
					}
				}
			}
		case rightScalar:
			for ts, lv := range left.values {
				val, isNull, ok := binaryPoint(v.op, lv, left.nulls[ts], scalarNumber(right), right.nullScalar)
				if !ok {
					continue
				}
				if isNull {
					s.nulls[ts] = true
				} else {
					s.values[ts] = val
				}
			}
			for ts := range left.nulls {
				if _, ok := left.values[ts]; !ok {
					val, isNull, ok := binaryPoint(v.op, 0, true, scalarNumber(right), right.nullScalar)
					if ok && isNull {
						s.nulls[ts] = true
					} else if ok {
						s.values[ts] = val
					}
				}
			}
		default:
			for ts, lv := range left.values {
				if rv, ok := right.values[ts]; ok {
					val, isNull, ok := binaryPoint(v.op, lv, left.nulls[ts], rv, right.nulls[ts])
					if ok {
						if isNull {
							s.nulls[ts] = true
						} else {
							s.values[ts] = val
						}
					}
				} else if right.nulls[ts] {
					if _, isNull, ok := binaryPoint(v.op, lv, left.nulls[ts], 0, true); ok && isNull {
						s.nulls[ts] = true
					}
				}
			}
			for ts := range right.values {
				if _, ok := left.values[ts]; !ok {
					if _, isNull, ok := binaryPoint(v.op, 0, true, right.values[ts], right.nulls[ts]); ok && isNull {
						s.nulls[ts] = true
					}
				}
			}
		}
		if s.isScalar() || len(s.values) > 0 || len(s.nulls) > 0 {
			out = append(out, s)
		}
	}

	if len(lv) == 0 || len(rv) == 0 {
		return []scalarSeries{}, nil
	}
	if !lv[0].isScalar() && !rv[0].isScalar() {
		rightByLabels := make(map[string]scalarSeries, len(rv))
		for _, right := range rv {
			rightByLabels[labelSignature(right.labels)] = right
		}
		matched := map[string]bool{}
		for _, left := range lv {
			key := labelSignature(left.labels)
			if right, ok := rightByLabels[key]; ok {
				appendPair(left, right)
				matched[key] = true
			}
		}
		if len(matched) > 0 {
			for _, left := range lv {
				if !matched[labelSignature(left.labels)] {
					for _, right := range rv {
						appendPair(left, right)
					}
				}
			}
			return out, nil
		}
	}

	for _, left := range lv {
		for _, right := range rv {
			appendPair(left, right)
		}
	}
	return out, nil
}

func labelSignature(labels map[string]string) string {
	if len(labels) == 0 {
		return ""
	}
	keys := make([]string, 0, len(labels))
	for k := range labels {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	var b strings.Builder
	for _, k := range keys {
		b.WriteString(k)
		b.WriteByte('=')
		b.WriteString(labels[k])
		b.WriteByte('\x00')
	}
	return b.String()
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
	if len(values) == 0 {
		return nil, &Error{Status: http.StatusBadRequest, Message: "表达式没有结果"}
	}
	out := make([]Series, 0, len(values))
	for _, s := range values {
		points := make([][2]any, 0, len(s.values))
		if s.isScalar() {
			if !s.nullScalar && s.scalarValue != nil && finite(*s.scalarValue) {
				points = append(points, [2]any{int64(0), *s.scalarValue})
			}
		} else {
			for ts, val := range s.values {
				if !finite(val) {
					continue
				}
				points = append(points, [2]any{ts, val})
			}
			for ts := range s.nulls {
				if _, exists := s.values[ts]; exists {
					continue
				}
				// Null values are represented as 0 only when consumed by explicit
				// is_null/is_nan functions; raw null points stay omitted so JSON
				// charts do not invent data.
				_ = ts
			}
			sort.Slice(points, func(i, j int) bool { return points[i][0].(int64) < points[j][0].(int64) })
		}
		if len(points) > 0 {
			out = append(out, Series{Name: s.name, Labels: s.labels, Points: points})
		}
	}
	return out, nil
}

func finite(v float64) bool {
	return !math.IsNaN(v) && !math.IsInf(v, 0)
}

func unaryPoint(op string, v float64, isNull bool) (float64, bool) {
	if op == "!" {
		if isNull {
			return 0, true
		}
		if !math.IsNaN(v) && v != 0 {
			return 0, false
		}
		return 1, false
	}
	if isNull {
		return 0, true
	}
	switch op {
	case "-":
		return -v, false
	case "+":
		return v, false
	}
	return 0, true
}

func truthy(v float64, isNull bool) bool {
	return !isNull && !math.IsNaN(v) && v != 0
}

func binaryPoint(op string, a float64, aNull bool, b float64, bNull bool) (float64, bool, bool) {
	switch op {
	case "&&":
		if aNull || bNull {
			return 0, true, true
		}
		if truthy(a, false) && truthy(b, false) {
			return 1, false, true
		}
		return 0, false, true
	case "||":
		if aNull || bNull {
			return 0, true, true
		}
		if truthy(a, false) || truthy(b, false) {
			return 1, false, true
		}
		return 0, false, true
	case "==":
		if aNull || bNull {
			return 0, true, true
		}
		if a == b {
			return 1, false, true
		}
		return 0, false, true
	case "!=":
		if aNull || bNull {
			return 0, true, true
		}
		if a != b {
			return 1, false, true
		}
		return 0, false, true
	case ">", ">=", "<", "<=":
		if aNull || bNull {
			return 0, true, true
		}
		switch op {
		case ">":
			if a > b {
				return 1, false, true
			}
		case ">=":
			if a >= b {
				return 1, false, true
			}
		case "<":
			if a < b {
				return 1, false, true
			}
		case "<=":
			if a <= b {
				return 1, false, true
			}
		}
		return 0, false, true
	}
	if aNull || bNull {
		return 0, true, true
	}
	switch op {
	case "+":
		return a + b, false, true
	case "-":
		return a - b, false, true
	case "*":
		return a * b, false, true
	case "/":
		return a / b, false, true
	case "%":
		if b == 0 {
			return math.NaN(), false, true
		}
		return math.Mod(a, b), false, true
	case "**":
		return math.Pow(a, b), false, true
	}
	return 0, false, false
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
	return p.parseOr()
}

func (p *expressionParser) parseOr() (mathValue, error) {
	left, err := p.parseAnd()
	if err != nil {
		return nil, err
	}
	for {
		p.space()
		if !strings.HasPrefix(p.src[p.pos:], "||") {
			return left, nil
		}
		p.pos += 2
		right, err := p.parseAnd()
		if err != nil {
			return nil, err
		}
		left = binaryValue{op: "||", left: left, right: right}
	}
}

func (p *expressionParser) parseAnd() (mathValue, error) {
	left, err := p.parseComparison()
	if err != nil {
		return nil, err
	}
	for {
		p.space()
		if !strings.HasPrefix(p.src[p.pos:], "&&") {
			return left, nil
		}
		p.pos += 2
		right, err := p.parseComparison()
		if err != nil {
			return nil, err
		}
		left = binaryValue{op: "&&", left: left, right: right}
	}
}

func (p *expressionParser) parseComparison() (mathValue, error) {
	left, err := p.parseAdd()
	if err != nil {
		return nil, err
	}
	for {
		p.space()
		op := ""
		for _, candidate := range []string{"==", "!=", ">=", "<=", ">", "<"} {
			if strings.HasPrefix(p.src[p.pos:], candidate) {
				op = candidate
				break
			}
		}
		if op == "" {
			return left, nil
		}
		p.pos += len(op)
		right, err := p.parseAdd()
		if err != nil {
			return nil, err
		}
		left = binaryValue{op: op, left: left, right: right}
	}
}

func (p *expressionParser) parseAdd() (mathValue, error) {
	left, err := p.parseMul()
	if err != nil {
		return nil, err
	}
	for {
		p.space()
		if p.pos >= len(p.src) || (p.src[p.pos] != '+' && p.src[p.pos] != '-') {
			return left, nil
		}
		op := string(p.src[p.pos])
		p.pos++
		right, err := p.parseMul()
		if err != nil {
			return nil, err
		}
		left = binaryValue{op: op, left: left, right: right}
	}
}

func (p *expressionParser) parseMul() (mathValue, error) {
	left, err := p.parsePower()
	if err != nil {
		return nil, err
	}
	for {
		p.space()
		if p.pos >= len(p.src) || (p.src[p.pos] != '*' && p.src[p.pos] != '/' && p.src[p.pos] != '%') {
			return left, nil
		}
		if strings.HasPrefix(p.src[p.pos:], "**") {
			return left, nil
		}
		op := string(p.src[p.pos])
		p.pos++
		right, err := p.parsePower()
		if err != nil {
			return nil, err
		}
		left = binaryValue{op: op, left: left, right: right}
	}
}

func (p *expressionParser) parsePower() (mathValue, error) {
	left, err := p.parseUnary()
	if err != nil {
		return nil, err
	}
	p.space()
	if strings.HasPrefix(p.src[p.pos:], "**") {
		p.pos += 2
		right, err := p.parsePower()
		if err != nil {
			return nil, err
		}
		return binaryValue{op: "**", left: left, right: right}, nil
	}
	return left, nil
}

func (p *expressionParser) parseUnary() (mathValue, error) {
	p.space()
	if p.pos < len(p.src) {
		op := ""
		switch p.src[p.pos] {
		case '!':
			op = "!"
		case '-':
			op = "-"
		case '+':
			op = "+"
		}
		if op != "" {
			p.pos++
			inner, err := p.parseUnary()
			if err != nil {
				return nil, err
			}
			return unaryValue{op: op, expr: inner}, nil
		}
	}
	return p.parsePrimary()
}

func (p *expressionParser) parsePrimary() (mathValue, error) {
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
		for p.pos < len(p.src) && (isAlphaNum(p.src[p.pos])) {
			p.pos++
		}
		if p.pos-start == 1 {
			return nil, &Error{Status: http.StatusBadRequest, Message: "表达式缺少 refId"}
		}
		ref := p.src[start+1 : p.pos]
		if !isAlpha(ref[0]) {
			return nil, &Error{Status: http.StatusBadRequest, Message: "非法 refId：" + ref}
		}
		return refValue{id: ref}, nil
	}
	if isAlpha(p.src[p.pos]) || p.src[p.pos] == '_' {
		start := p.pos
		p.pos++
		for p.pos < len(p.src) && (isAlphaNum(p.src[p.pos]) || p.src[p.pos] == '_') {
			p.pos++
		}
		name := p.src[start:p.pos]
		p.space()
		args := []mathValue{}
		if p.pos < len(p.src) && p.src[p.pos] == '(' {
			p.pos++
			p.space()
			if p.pos < len(p.src) && p.src[p.pos] == ')' {
				p.pos++
			} else {
				for {
					arg, err := p.parseExpression()
					if err != nil {
						return nil, err
					}
					args = append(args, arg)
					p.space()
					if p.pos < len(p.src) && p.src[p.pos] == ',' {
						p.pos++
						continue
					}
					if p.pos >= len(p.src) || p.src[p.pos] != ')' {
						return nil, &Error{Status: http.StatusBadRequest, Message: "函数 " + name + " 缺少右括号"}
					}
					p.pos++
					break
				}
			}
		}
		return functionValue{name: name, args: args}, nil
	}
	start := p.pos
	for p.pos < len(p.src) && ((p.src[p.pos] >= '0' && p.src[p.pos] <= '9') || p.src[p.pos] == '.') {
		p.pos++
	}
	if p.pos == start {
		return nil, &Error{Status: http.StatusBadRequest, Message: "表达式需要数字、函数或 refId"}
	}
	n, err := strconv.ParseFloat(p.src[start:p.pos], 64)
	if err != nil {
		return nil, &Error{Status: http.StatusBadRequest, Message: "表达式数字非法：" + p.src[start:p.pos]}
	}
	return numberValue{value: n}, nil
}

func isAlpha(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func isAlphaNum(c byte) bool {
	return isAlpha(c) || (c >= '0' && c <= '9')
}

func (p *expressionParser) space() {
	for p.pos < len(p.src) && (p.src[p.pos] == ' ' || p.src[p.pos] == '\t' || p.src[p.pos] == '\n' || p.src[p.pos] == '\r') {
		p.pos++
	}
}
