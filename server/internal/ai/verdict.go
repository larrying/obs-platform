package ai

import (
	"encoding/json"
	"fmt"
	"strings"
)

// Verdict is the structured output. Every claim must cite a ref that exists in
// the ContextPack; the API rejects verdicts that do not.
type Verdict struct {
	Verdict     string       `json:"verdict"` // root_cause|contributing|inconclusive
	Confidence  float64      `json:"confidence"`
	Headline    string       `json:"headline"`
	RootCause   *RootCause   `json:"root_cause,omitempty"`
	Impact      string       `json:"impact,omitempty"`
	Hypotheses  []Hypothesis `json:"hypotheses"`
	NextActions []Action     `json:"next_actions"`
	Unknowns    []string     `json:"unknowns"`
	Citations   []Citation   `json:"citations"`
}

type RootCause struct {
	EntityType   string   `json:"entity_type"`
	Entity       string   `json:"entity"`
	Mechanism    string   `json:"mechanism"`
	EvidenceRefs []string `json:"evidence_refs"`
}

type Hypothesis struct {
	Statement    string   `json:"statement"`
	Status       string   `json:"status"` // supported|refuted|unknown
	EvidenceRefs []string `json:"evidence_refs"`
	NextCheck    string   `json:"next_check,omitempty"`
}

type Action struct {
	Kind           string `json:"kind"` // inspect|query|fix|rollback|mute
	Label          string `json:"label"`
	Target         string `json:"target,omitempty"`
	ExpectedEffect string `json:"expected_effect,omitempty"`
}

type Citation struct {
	Ref   string `json:"ref"`
	Label string `json:"label"`
}

// Validate enforces the contract: enum values, confidence range, at least one
// hypothesis, and every cited ref must exist in the pack.
func (v *Verdict) Validate(validRefs map[string]bool) error {
	switch v.Verdict {
	case "root_cause", "contributing", "inconclusive":
	default:
		return fmt.Errorf("verdict %q is not one of root_cause|contributing|inconclusive", v.Verdict)
	}
	if v.Confidence < 0 || v.Confidence > 1 {
		return fmt.Errorf("confidence %.2f outside [0,1]", v.Confidence)
	}
	if strings.TrimSpace(v.Headline) == "" {
		return fmt.Errorf("headline is empty")
	}
	if len(v.Hypotheses) == 0 {
		return fmt.Errorf("no hypotheses returned")
	}
	check := func(refs []string, where string) error {
		for _, r := range refs {
			if r == "" {
				continue
			}
			if !validRefs[r] {
				return fmt.Errorf("%s cites unknown ref %q", where, r)
			}
		}
		return nil
	}
	for i := range v.Hypotheses {
		h := &v.Hypotheses[i]
		switch h.Status {
		case "supported", "refuted", "unknown":
		default:
			return fmt.Errorf("hypothesis %d status %q invalid", i, h.Status)
		}
		if err := check(h.EvidenceRefs, fmt.Sprintf("hypothesis %d", i)); err != nil {
			return err
		}
	}
	if v.RootCause != nil {
		if err := check(v.RootCause.EvidenceRefs, "root_cause"); err != nil {
			return err
		}
	}
	if len(v.Headline) > 240 {
		v.Headline = v.Headline[:240]
	}
	return nil
}

// ParseVerdict decodes the model reply into a Verdict, trying every balanced
// JSON object in the text (providers may prepend a fragment or a fence).
func ParseVerdict(content string) (*Verdict, error) {
	var lastErr error
	for _, raw := range ExtractJSONCandidates(content) {
		var v Verdict
		if err := json.Unmarshal([]byte(raw), &v); err != nil {
			lastErr = err
			continue
		}
		if v.Verdict == "" && len(v.Hypotheses) == 0 {
			continue
		}
		return &v, nil
	}
	if lastErr == nil {
		lastErr = fmt.Errorf("no JSON object found")
	}
	return nil, fmt.Errorf("verdict is not valid JSON: %w", lastErr)
}
