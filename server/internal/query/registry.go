package query

import (
	"fmt"
	"sort"
	"strings"
)

// FieldRegistry is the single source of truth for which fields an APM filter
// DSL may reference. Keeping it in the query package lets traces, spans,
// service list and funnel steps share one validation rule instead of drifting
// separate whitelists.
type FieldRegistry struct {
	Name            string
	Fields          []string
	set             map[string]bool
	AllowAttributes bool
}

func NewFieldRegistry(name string, allowAttributes bool, fields ...string) *FieldRegistry {
	r := &FieldRegistry{Name: name, Fields: append([]string(nil), fields...), AllowAttributes: allowAttributes, set: make(map[string]bool, len(fields))}
	for _, f := range fields {
		r.set[strings.ToLower(strings.TrimSpace(f))] = true
	}
	seen := map[string]bool{}
	uniq := r.Fields[:0]
	for _, f := range r.Fields {
		k := strings.ToLower(strings.TrimSpace(f))
		if k == "" || seen[k] {
			continue
		}
		seen[k] = true
		uniq = append(uniq, k)
	}
	r.Fields = uniq
	sort.Strings(r.Fields)
	return r
}

func (r *FieldRegistry) Has(field string) bool {
	if r == nil {
		return false
	}
	f := strings.ToLower(strings.TrimSpace(field))
	if strings.HasPrefix(f, "@") {
		return r.AllowAttributes && len(f) > 1
	}
	return r.set[f]
}

// ValidateDSL extracts field:value tokens outside quotes and rejects unknown
// fields before parsing. Unknown fields must never silently degrade to full
// text search (that returns a successful-looking but wrong result).
func (r *FieldRegistry) ValidateDSL(dsl string) error {
	if r == nil {
		return nil
	}
	for _, name := range FilterFieldNames(dsl) {
		if r.Has(name) {
			continue
		}
		extra := ""
		if r.AllowAttributes {
			extra = "；span 属性用 @属性名，例如 @http.status_code:500"
		}
		return fmt.Errorf("%s 不支持按 %q 过滤；支持：%s%s", r.Name, name, strings.Join(r.Fields, " "), extra)
	}
	return nil
}

// FilterFieldNames extracts "field:value" field names from a DSL string.
// Quoted text is ignored, and a leading unary minus is not part of the field.
func FilterFieldNames(dsl string) []string {
	var names []string
	for i := 0; i < len(dsl); {
		switch c := dsl[i]; {
		case c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '(' || c == ')':
			i++
		case c == '"':
			i++
			for i < len(dsl) && dsl[i] != '"' {
				if dsl[i] == '\\' {
					i++
				}
				i++
			}
			if i < len(dsl) {
				i++
			}
		case c == '-' && (i == 0 || dsl[i-1] == ' ' || dsl[i-1] == '(' || dsl[i-1] == '\t' || dsl[i-1] == '\n'):
			i++
		default:
			start := i
			for i < len(dsl) && dsl[i] != ' ' && dsl[i] != '\t' && dsl[i] != '\n' && dsl[i] != '\r' && dsl[i] != '(' && dsl[i] != ')' {
				i++
			}
			tok := dsl[start:i]
			if j := strings.IndexByte(tok, ':'); j > 0 {
				names = append(names, tok[:j])
			}
		}
	}
	return names
}
