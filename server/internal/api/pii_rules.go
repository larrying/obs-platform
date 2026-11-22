package api

import (
	"context"
	"fmt"
	"net/http"
	"regexp"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/ingest"
)

// PII 规则：入库前的脱敏词表。默认三类（手机号 / 身份证 / 银行卡），
// 存控制面 setting 'pii_rules'，保存后立刻换掉 ingest 的规则集。

type PIIPattern struct {
	Name  string `json:"name"`
	Regex string `json:"regex"`
}

// piiRulesDoc is the persisted document. Enabled is the master switch: off means
// stored span previews are no longer redacted at all.
type piiRulesDoc struct {
	Patterns []PIIPattern `json:"patterns"`
	Enabled  bool         `json:"enabled"`
}

// contactRuleNames are the built-in rules the document owns: its default
// patterns cover exactly these three, so leaving them in the built-in set as
// well would redact first and make an edit look like it did nothing.
var contactRuleNames = map[string]bool{"cn_phone": true, "cn_id": true, "bank_card": true}

// defaultPIIPatterns is the default document content: 手机号 / 身份证 / 银行卡.
func defaultPIIPatterns() []PIIPattern {
	return []PIIPattern{
		{"手机号", `\b1[3-9]\d{9}\b`},
		{"身份证", `\b[1-9]\d{5}(19|20)\d{2}(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])\d{3}[0-9Xx]\b`},
		{"银行卡", `\b(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|62\d{14,17})\b`},
	}
}

func defaultPIIRules() piiRulesDoc {
	return piiRulesDoc{Patterns: defaultPIIPatterns(), Enabled: true}
}

func (s *Server) handlePIIRules(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 200, s.piiRules(r.Context()))
		return
	}
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	var body piiRulesDoc
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "invalid body: "+err.Error())
		return
	}
	doc, err := normalizePIIRules(body)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.ctl.SetJSONSetting(r.Context(), control.SettingPIIRules, doc); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	// 先编译校验再落库，非法正则永远不会进到 ingest 热路径。
	if err := s.applyPIIRules(doc); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	writeJSON(w, 200, doc)
}

// piiRules returns the persisted document, or the defaults when the operator
// never saved one (the redactor then keeps its built-in rules untouched).
func (s *Server) piiRules(ctx context.Context) piiRulesDoc {
	if s.ctl != nil {
		var doc piiRulesDoc
		if ok, err := s.ctl.GetJSONSetting(ctx, control.SettingPIIRules, &doc); ok && err == nil && len(doc.Patterns) > 0 {
			return doc
		}
	}
	return defaultPIIRules()
}

// applyPIIRules pushes the document into the running ingest pipeline.
func (s *Server) applyPIIRules(doc piiRulesDoc) error {
	rules, err := piiRuleSet(doc)
	if err != nil {
		return err
	}
	if s.pipe != nil {
		s.pipe.SetRedactorRules(rules)
	}
	return nil
}

// piiRuleSet builds the rule list the redactor runs. The operator document owns
// the contact-data rules it ships defaults for, while the remaining built-ins
// (email / API keys / JWT / bearer) always stay: saving a PII pattern must never
// be able to turn secret redaction off.
func piiRuleSet(doc piiRulesDoc) ([]ingest.RedactRule, error) {
	if !doc.Enabled {
		return nil, nil
	}
	owned := make(map[string]bool, len(doc.Patterns))
	rules := make([]ingest.RedactRule, 0, len(doc.Patterns)+8)
	for _, r := range ingest.DefaultRedactRules() {
		if contactRuleNames[r.Name] {
			continue
		}
		rules = append(rules, r)
	}
	for _, p := range doc.Patterns {
		name := strings.TrimSpace(p.Name)
		if name == "" {
			return nil, fmt.Errorf("pattern name 必填")
		}
		if owned[name] {
			return nil, fmt.Errorf("pattern 重名: %s", name)
		}
		re, err := regexp.Compile(p.Regex)
		if err != nil {
			return nil, fmt.Errorf("%s 正则无效: %w", name, err)
		}
		owned[name] = true
		rules = append(rules, ingest.RedactRule{Name: name, Re: re, Repl: "[" + name + "]"})
	}
	return rules, nil
}

// normalizePIIRules validates a submitted document: every regex must compile and
// names must be unique, so a typo is a 400 on save instead of a redactor that
// silently matches nothing.
func normalizePIIRules(in piiRulesDoc) (piiRulesDoc, error) {
	out := piiRulesDoc{Enabled: in.Enabled, Patterns: make([]PIIPattern, 0, len(in.Patterns))}
	seen := make(map[string]bool, len(in.Patterns))
	for _, p := range in.Patterns {
		name := strings.TrimSpace(p.Name)
		if name == "" {
			return out, fmt.Errorf("pattern name 必填")
		}
		if seen[name] {
			return out, fmt.Errorf("pattern 重名: %s", name)
		}
		seen[name] = true
		expr := strings.TrimSpace(p.Regex)
		if expr == "" {
			return out, fmt.Errorf("%s 需要 regex", name)
		}
		if _, err := regexp.Compile(expr); err != nil {
			return out, fmt.Errorf("%s 正则无效: %w", name, err)
		}
		out.Patterns = append(out.Patterns, PIIPattern{Name: name, Regex: expr})
	}
	if out.Enabled && len(out.Patterns) == 0 {
		return out, fmt.Errorf("启用脱敏至少需要一条 pattern")
	}
	return out, nil
}
