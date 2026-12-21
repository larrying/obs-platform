package dashboard

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// VarValue is the already-resolved value of a dashboard variable. Multi keeps
// the Grafana convention that a multi-value variable is interpolated as a
// regex-style alternation.
type VarValue struct {
	Values []string `json:"values"`
	Multi  bool     `json:"multi,omitempty"`
}

type InterpolationContext struct {
	FromMs int64
	ToMs   int64
	StepMs int64
	Vars   map[string]VarValue
}

var promVarRe = regexp.MustCompile(`\$\{([A-Za-z_][A-Za-z0-9_]*)(?::([a-z]+))?\}|\[\[([A-Za-z_][A-Za-z0-9_]*)(?::([a-z]+))?\]\]|\$([A-Za-z_][A-Za-z0-9_]*)`)

// InterpolatePromQL mirrors the useful subset of Grafana's template
// interpolation without concatenating unescaped arbitrary strings. Values are
// escaped for the quote context in which the placeholder appears.
func InterpolatePromQL(expr string, ctx InterpolationContext) (string, error) {
	var b strings.Builder
	inDouble := false
	inBacktick := false
	escaped := false
	last := 0
	matches := promVarRe.FindAllStringSubmatchIndex(expr, -1)
	for _, m := range matches {
		between := expr[last:m[0]]
		b.WriteString(between)
		for _, r := range between {
			switch {
			case escaped:
				escaped = false
			case r == '\\' && inDouble:
				escaped = true
			case r == '"' && !inBacktick:
				inDouble = !inDouble
			case r == '`' && !inDouble:
				inBacktick = !inBacktick
			}
		}
		full := expr[m[0]:m[1]]
		name := firstSubmatch(expr, m, 1, 3, 5)
		format := firstSubmatch(expr, m, 2, 4)
		if name == "" {
			b.WriteString(full)
			last = m[1]
			continue
		}
		value, ok, err := interpolationValue(name, format, ctx)
		if err != nil {
			return "", err
		}
		if !ok {
			b.WriteString(full)
			last = m[1]
			continue
		}
		if strings.HasPrefix(name, "__") {
			b.WriteString(value)
		} else if format == "regex" {
			if inDouble {
				b.WriteString(promDoubleQuoteEscape(value))
			} else {
				b.WriteString(value)
			}
		} else if inDouble {
			b.WriteString(promDoubleQuoteEscape(value))
		} else if isBarePromValue(value) {
			b.WriteString(value)
		} else {
			b.WriteString(`"` + promDoubleQuoteEscape(value) + `"`)
		}
		last = m[1]
	}
	b.WriteString(expr[last:])
	return b.String(), nil
}

func interpolationValue(name, format string, ctx InterpolationContext) (string, bool, error) {
	switch name {
	case "__from":
		return strconv.FormatInt(ctx.FromMs, 10), true, nil
	case "__to":
		return strconv.FormatInt(ctx.ToMs, 10), true, nil
	case "__interval":
		if ctx.StepMs <= 0 {
			return "", false, fmt.Errorf("$__interval 需要非零 step")
		}
		return strconv.FormatInt(ctx.StepMs/1000, 10) + "s", true, nil
	case "__interval_ms":
		if ctx.StepMs <= 0 {
			return "", false, fmt.Errorf("$__interval_ms 需要非零 step")
		}
		return strconv.FormatInt(ctx.StepMs, 10), true, nil
	}
	v, ok := ctx.Vars[name]
	if !ok {
		return "", false, fmt.Errorf("变量 %q 未提供值", name)
	}
	if len(v.Values) == 0 {
		return "", false, fmt.Errorf("变量 %q 没有可用值", name)
	}
	if len(v.Values) == 1 {
		return v.Values[0], true, nil
	}
	switch format {
	case "regex", "pipe":
		parts := make([]string, len(v.Values))
		for i, x := range v.Values {
			parts[i] = regexEscape(x)
		}
		return strings.Join(parts, "|"), true, nil
	case "csv":
		return strings.Join(v.Values, ","), true, nil
	}
	if v.Multi {
		parts := make([]string, len(v.Values))
		for i, x := range v.Values {
			parts[i] = regexEscape(x)
		}
		return strings.Join(parts, "|"), true, nil
	}
	return strings.Join(v.Values, "|"), true, nil
}

func firstSubmatch(expr string, indexes []int, groups ...int) string {
	for _, g := range groups {
		a, b := indexes[g*2], indexes[g*2+1]
		if a >= 0 && b >= 0 {
			return expr[a:b]
		}
	}
	return ""
}

func promDoubleQuoteEscape(s string) string {
	s = strings.ReplaceAll(s, `\`, `\\`)
	s = strings.ReplaceAll(s, `"`, `\"`)
	s = strings.ReplaceAll(s, "\n", `\n`)
	return s
}

func isBarePromValue(s string) bool {
	switch strings.ToLower(strings.TrimSpace(s)) {
	case "true", "false", "nan", "inf", "+inf", "-inf":
		return true
	}
	if _, err := strconv.ParseFloat(strings.TrimSpace(s), 64); err == nil {
		return true
	}
	return false
}

func regexEscape(s string) string {
	const meta = `\.+*?()|[]{}^$`
	var b strings.Builder
	for _, r := range s {
		if strings.ContainsRune(meta, r) {
			b.WriteByte('\\')
		}
		b.WriteRune(r)
	}
	return b.String()
}
