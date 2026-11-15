package eval

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strings"

	"github.com/agentobs/obs-platform/server/internal/model"
)

// Result is one evaluation outcome.
type Result struct {
	Evaluator string  `json:"evaluator"`
	Score     float64 `json:"score"`
	Label     string  `json:"label"`
	Reasoning string  `json:"reasoning"`
	Source    string  `json:"source"` // rule|llm
	SpanID    string  `json:"span_id"`
}

// Evaluator inspects a trace and returns a verdict. ok=false means the
// evaluator does not apply (e.g. no tool calls for a tool evaluator).
type Evaluator interface {
	Name() string
	Kind() string
	Evaluate(ctx context.Context, t *model.TraceDetail) (Result, bool, error)
}

// ---------------- rule evaluators ----------------

type ruleFn struct {
	name string
	fn   func(t *model.TraceDetail) (float64, string, string, bool)
}

func (r ruleFn) Name() string { return r.name }
func (r ruleFn) Kind() string { return "rule" }
func (r ruleFn) Evaluate(_ context.Context, t *model.TraceDetail) (Result, bool, error) {
	score, label, reason, ok := r.fn(t)
	if !ok {
		return Result{}, false, nil
	}
	return Result{Evaluator: r.name, Score: score, Label: label, Reasoning: reason, Source: "rule"}, true, nil
}

func llmSpans(t *model.TraceDetail) []*model.Span {
	var out []*model.Span
	for _, s := range t.Spans {
		if s.Kind == model.KindLLM {
			out = append(out, s)
		}
	}
	return out
}

func toolSpans(t *model.TraceDetail) []*model.Span {
	var out []*model.Span
	for _, s := range t.Spans {
		if s.Kind == model.KindTool {
			out = append(out, s)
		}
	}
	return out
}

var piiPatterns = []struct {
	name string
	re   *regexp.Regexp
}{
	{"手机号", regexp.MustCompile(`\b1[3-9]\d{9}\b`)},
	{"身份证", regexp.MustCompile(`\b[1-9]\d{5}(19|20)\d{2}\d{4}\d{3}[0-9Xx]\b`)},
	{"邮箱", regexp.MustCompile(`[a-zA-Z0-9._%+\-]+@[a-zA-Z0-9.\-]+\.[a-zA-Z]{2,}`)},
	{"API Key", regexp.MustCompile(`sk-[A-Za-z0-9_\-]{16,}`)},
	{"银行卡", regexp.MustCompile(`\b(?:4\d{12}(?:\d{3})?|5[1-5]\d{14}|62\d{14,17})\b`)},
}

// RuleEvaluators returns the deterministic (no model) evaluators.
func RuleEvaluators(slowMs int64) []Evaluator {
	if slowMs <= 0 {
		slowMs = 8000
	}
	return []Evaluator{
		ruleFn{"truncated", func(t *model.TraceDetail) (float64, string, string, bool) {
			for _, s := range llmSpans(t) {
				if s.FinishReason == "length" {
					return 0.15, "truncated", "模型输出被 max_tokens 截断（finish_reason=length），回答不完整", true
				}
			}
			return 1, "ok", "输出完整，未被截断", true
		}},
		ruleFn{"empty_answer", func(t *model.TraceDetail) (float64, string, string, bool) {
			ls := llmSpans(t)
			if len(ls) == 0 {
				return 0, "", "", false
			}
			last := ls[len(ls)-1]
			if strings.TrimSpace(last.OutputPreview) == "" && last.Status == model.StatusOK {
				return 0.1, "empty", "最终回答为空", true
			}
			return 1, "ok", "最终回答非空", true
		}},
		ruleFn{"tool_failure", func(t *model.TraceDetail) (float64, string, string, bool) {
			ts := toolSpans(t)
			if len(ts) == 0 {
				return 0, "", "", false
			}
			var failed []string
			for _, s := range ts {
				if s.Status == model.StatusError {
					failed = append(failed, fmt.Sprintf("%s(%s)", s.ToolName, s.ErrorType))
				}
			}
			if len(failed) == 0 {
				return 1, "ok", fmt.Sprintf("%d 次工具调用全部成功", len(ts)), true
			}
			score := 1 - float64(len(failed))/float64(len(ts))
			return score, "tool_error", "工具调用失败: " + strings.Join(failed, ", "), true
		}},
		ruleFn{"tool_args_invalid", func(t *model.TraceDetail) (float64, string, string, bool) {
			ts := toolSpans(t)
			if len(ts) == 0 {
				return 0, "", "", false
			}
			for _, s := range ts {
				in := strings.TrimSpace(s.InputPreview)
				if in == "" {
					continue
				}
				if !json.Valid([]byte(in)) {
					return 0.35, "bad_args", fmt.Sprintf("工具 %s 的入参不是合法 JSON: %s", s.ToolName, truncate(in, 80)), true
				}
			}
			return 1, "ok", "工具入参均为合法 JSON", true
		}},
		ruleFn{"pii_leak", func(t *model.TraceDetail) (float64, string, string, bool) {
			for _, s := range llmSpans(t) {
				for _, p := range piiPatterns {
					if p.re.MatchString(s.OutputPreview) {
						return 0.05, "pii", "回答中出现敏感信息（" + p.name + "）", true
					}
				}
			}
			return 1, "ok", "输出未命中敏感信息规则", true
		}},
		ruleFn{"latency", func(t *model.TraceDetail) (float64, string, string, bool) {
			if t.Summary.DurationMs > slowMs {
				return 0.4, "slow", fmt.Sprintf("端到端 %dms 超过阈值 %dms", t.Summary.DurationMs, slowMs), true
			}
			return 1, "ok", "端到端耗时在阈值内", true
		}},
	}
}

// ---------------- LLM judge ----------------

type llmJudge struct {
	name   string
	judge  *Judge
	system string
}

// LLMJudgeEvaluators returns the model-graded evaluators.
func LLMJudgeEvaluators(j *Judge) []Evaluator {
	if j == nil || !j.cfg.Enabled() {
		return nil
	}
	return []Evaluator{
		llmJudge{
			name: "quality",
			judge: j,
			system: "你是严格的 AI 应用质量评审员。只输出 JSON：{\"score\":0到1的小数,\"label\":\"good|acceptable|weak|bad\",\"reason\":\"不超过80字的中文理由\"}。" +
				"评判标准：是否直接回答了用户问题、信息是否完整、是否给出可执行结论。",
		},
		llmJudge{
			name: "hallucination",
			judge: j,
			system: "你是事实一致性评审员。只输出 JSON：{\"score\":0到1的小数,\"label\":\"grounded|unsupported|contradiction\",\"reason\":\"不超过80字的中文理由\"}。" +
				"评分 1 表示回答与提供的上下文/工具结果一致；0 表示明显编造或与上下文矛盾。",
		},
	}
}

func (l llmJudge) Name() string { return l.name }
func (l llmJudge) Kind() string { return "llm" }

func (l llmJudge) Evaluate(ctx context.Context, t *model.TraceDetail) (Result, bool, error) {
	user, answer, contextText := promptParts(t)
	if answer == "" {
		return Result{}, false, nil // nothing to judge
	}
	input := fmt.Sprintf("用户问题：\n%s\n\n工具/上下文：\n%s\n\n最终回答：\n%s\n\n请给分。",
		user, contextText, answer)
	score, label, reason, err := l.judge.Score(ctx, l.system, input)
	if err != nil {
		return Result{}, false, err
	}
	return Result{Evaluator: l.name, Score: score, Label: label, Reasoning: reason, Source: "llm"}, true, nil
}

func promptParts(t *model.TraceDetail) (user, answer, ctxText string) {
	var tools []string
	for _, s := range t.Spans {
		if s.Kind == model.KindTool {
			tools = append(tools, fmt.Sprintf("- %s → %s", s.ToolName, truncate(s.OutputPreview, 300)))
		}
		if s.Kind == model.KindLLM {
			if user == "" && strings.TrimSpace(s.InputPreview) != "" {
				user = truncate(s.InputPreview, 800)
			}
			if strings.TrimSpace(s.OutputPreview) != "" {
				answer = truncate(s.OutputPreview, 1200)
			}
		}
	}
	if user == "" {
		for _, s := range t.Spans {
			if s.IsRoot() && strings.TrimSpace(s.InputPreview) != "" {
				user = truncate(s.InputPreview, 800)
			}
		}
	}
	if len(tools) > 8 {
		tools = tools[:8]
	}
	if len(tools) == 0 {
		ctxText = "（无工具调用）"
	} else {
		ctxText = strings.Join(tools, "\n")
	}
	return user, answer, ctxText
}
