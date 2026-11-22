package alert

// The AI-semantic rules judge model output quality rather than traffic health:
// a service can be fast, cheap and error-free while every answer is wrong,
// leaked or cut off. They are seeded next to the four threshold defaults so a
// fresh install watches quality from the start.

import (
	"context"
	"fmt"

	"github.com/obsplatform/obs/server/internal/store"
)

// aiDefaultRules 是默认的 AI 语义规则（指标口径见 measureAIQuality）。
var aiDefaultRules = []store.AlertRule{
	{ID: "rule_low_score_rate", Name: "评分通过率过低", Metric: "low_score_rate", Comparator: "<",
		Threshold: 70, WindowS: 1800, ForS: 60, Severity: "warning", Enabled: true,
		Scope: map[string]string{}},
	{ID: "rule_pii_leak_rate", Name: "回答出现敏感信息", Metric: "pii_leak_rate", Comparator: ">",
		Threshold: 0, WindowS: 1800, ForS: 0, Severity: "critical", Enabled: true,
		Scope: map[string]string{}},
	{ID: "rule_truncation_rate", Name: "输出截断率过高", Metric: "truncation_rate", Comparator: ">",
		Threshold: 5, WindowS: 1800, ForS: 60, Severity: "warning", Enabled: true,
		Scope: map[string]string{}},
}

// measureAIQuality 把三个 AI 语义指标折成引擎要的（值、单位、有无数据）。
// “有没有数据”很关键：窗口内一条评分都没有时不能算通过率 0%（那会误报）。
func (e *Engine) measureAIQuality(ctx context.Context, r *store.AlertRule, f store.Filter) (float64, string, bool, error) {
	s, err := e.st.AIQualityStats(ctx, f)
	if err != nil {
		return 0, "", false, err
	}
	switch r.Metric {
	case "low_score_rate":
		if s.EvalTotal == 0 {
			return 0, "%", false, nil
		}
		return float64(s.EvalPassed) / float64(s.EvalTotal) * 100, "%", true, nil
	case "pii_leak_rate":
		// 计数类指标：0 条也是有效数据（干净就是干净），所以 hasData 恒真。
		return float64(s.PIISpans), " 条", true, nil
	case "truncation_rate":
		if s.LLMCalls == 0 {
			return 0, "%", false, nil
		}
		return float64(s.Truncated) / float64(s.LLMCalls) * 100, "%", true, nil
	}
	return 0, "", false, fmt.Errorf("unknown AI metric %q", r.Metric)
}
