package ingest

import (
	"encoding/json"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
)

// 用真实形态的 OTLP/JSON 校验方言兼容：这些键少一个，用户就会看到“发了但没数据”。
func parseOne(t *testing.T, spanAttrs map[string]any, statusCode int, events []model.Event) *model.Span {
	t.Helper()
	return parseOneRes(t, spanAttrs, map[string]any{"service.name": "svc"}, statusCode, events)
}

func parseOneRes(t *testing.T, spanAttrs, resAttrs map[string]any, statusCode int, events []model.Event) *model.Span {
	t.Helper()
	attrs := []map[string]any{}
	for k, v := range spanAttrs {
		attrs = append(attrs, map[string]any{"key": k, "value": anyValueJSON(v)})
	}
	res := []map[string]any{}
	for k, v := range resAttrs {
		res = append(res, map[string]any{"key": k, "value": anyValueJSON(v)})
	}
	body := map[string]any{"resourceSpans": []any{map[string]any{
		"resource": map[string]any{"attributes": res},
		"scopeSpans": []any{map[string]any{"spans": []any{map[string]any{
			"traceId": "11111111111111111111111111111111", "spanId": "aaaaaaaaaaaaaaa1",
			"name": "span", "kind": 1, "startTimeUnixNano": "1000000000", "endTimeUnixNano": "2000000000",
			"attributes": attrs, "status": map[string]any{"code": statusCode},
		}}}},
	}}}
	sp := body["resourceSpans"].([]any)[0].(map[string]any)["scopeSpans"].([]any)[0].(map[string]any)["spans"].([]any)[0].(map[string]any)
	if len(events) > 0 {
		evs := make([]any, 0, len(events))
		for _, ev := range events {
			evAttrs := []any{}
			for k, v := range ev.Attributes {
				evAttrs = append(evAttrs, map[string]any{"key": k, "value": anyValueJSON(v)})
			}
			evs = append(evs, map[string]any{
				"name": ev.Name, "timeUnixNano": "2000000000", "attributes": evAttrs,
			})
		}
		sp["events"] = evs
	}
	b, _ := json.Marshal(body)
	spans, err := ParseOTLPJSON(b, "default", "prod", time.Now())
	if err != nil || len(spans) != 1 {
		t.Fatalf("parse: %v spans=%d", err, len(spans))
	}
	return spans[0]
}

func anyValueJSON(v any) map[string]any {
	switch t := v.(type) {
	case string:
		return map[string]any{"stringValue": t}
	case int:
		return map[string]any{"intValue": itoa(int64(t))}
	case float64:
		return map[string]any{"doubleValue": t}
	case []any:
		vals := make([]any, 0, len(t))
		for _, x := range t {
			vals = append(vals, anyValueJSON(x))
		}
		return map[string]any{"arrayValue": map[string]any{"values": vals}}
	}
	return map[string]any{"stringValue": ""}
}

func TestVercelAndOpenInferenceAliases(t *testing.T) {
	s := parseOne(t, map[string]any{
		"ai.model.id":                    "gpt-4o-mini", // Vercel v5
		"ai.usage.promptTokens":          120,           // Vercel v4
		"ai.usage.completionTokens":      30,
		"ai.response.finishReason":       "length",
		"gen_ai.response.finish_reasons": []any{"length"},
	}, 0, nil)
	if s.Model != "gpt-4o-mini" || s.InputTokens != 120 || s.OutputTokens != 30 {
		t.Fatalf("vercel alias: model=%q in=%d out=%d", s.Model, s.InputTokens, s.OutputTokens)
	}
	if s.FinishReason != "length" {
		t.Fatalf("finish reason = %q", s.FinishReason)
	}

	oi := parseOne(t, map[string]any{
		"openinference.span.kind":    "LLM",
		"llm.model_name":             "claude-3-5-sonnet",
		"llm.token_count.prompt":     88,
		"llm.token_count.completion": 12,
	}, 0, nil)
	if oi.Kind != model.KindLLM || oi.Model != "claude-3-5-sonnet" || oi.InputTokens != 88 {
		t.Fatalf("openinference: kind=%v model=%q in=%d", oi.Kind, oi.Model, oi.InputTokens)
	}
}

func TestAgentFromSpanAttrsAndEnvAlias(t *testing.T) {
	s := parseOne(t, map[string]any{"gen_ai.agent.name": "SupportAgent"}, 0, nil)
	if s.Agent != "SupportAgent" {
		t.Fatalf("agent=%q", s.Agent)
	}
}

func TestExceptionEventMarksError(t *testing.T) {
	s := parseOne(t, map[string]any{"gen_ai.request.model": "gpt-4o"}, 0, []model.Event{{
		Name: "exception", TimeMs: time.Now().UnixMilli(),
		Attributes: map[string]any{"exception.type": "RateLimitError", "exception.message": "429"},
	}})
	if s.Status != model.StatusError || s.ErrorType != "RateLimitError" {
		t.Fatalf("status=%v type=%q", s.Status, s.ErrorType)
	}
}

func itoa(v int64) string {
	if v == 0 {
		return "0"
	}
	neg := v < 0
	if neg {
		v = -v
	}
	var b []byte
	for v > 0 {
		b = append([]byte{byte('0' + v%10)}, b...)
		v /= 10
	}
	if neg {
		b = append([]byte{'-'}, b...)
	}
	return string(b)
}

// Langfuse（v3 OTLP）属性：GENERATION→llm、session/user、ERROR 级别→失败、
// langfuse.observation.input/output→预览。
func TestLangfuseAttributes(t *testing.T) {
	attrs := map[string]any{
		"langfuse.observation.type":   "GENERATION",
		"langfuse.observation.level":  "ERROR",
		"langfuse.session.id":         "lf-sess-1",
		"langfuse.user.id":            "lf-user-1",
		"langfuse.environment":        "prod",
		"langfuse.prompt.name":        "refund-bot",
		"langfuse.prompt.version":     "v3",
		"langfuse.observation.input":  "用户：怎么退款",
		"langfuse.observation.output": "已受理",
		"gen_ai.request.model":        "gpt-4o",
		"gen_ai.usage.input_tokens":   120,
		"gen_ai.usage.output_tokens":  30,
	}
	s := parseOne(t, attrs, 0, nil)
	if s.Kind != model.KindLLM {
		t.Fatalf("kind = %v, want llm", s.Kind)
	}
	if s.SessionID != "lf-sess-1" || s.UserID != "lf-user-1" {
		t.Fatalf("session/user = %q/%q", s.SessionID, s.UserID)
	}
	if s.Status != model.StatusError {
		t.Fatalf("status = %v, want error (level=ERROR)", s.Status)
	}
	if s.PromptName != "refund-bot" || s.PromptVersion != "v3" {
		t.Fatalf("prompt = %q/%q", s.PromptName, s.PromptVersion)
	}
	if s.InputPreview == "" || s.OutputPreview == "" {
		t.Fatalf("preview empty: %q/%q", s.InputPreview, s.OutputPreview)
	}
	if s.Model != "gpt-4o" || s.InputTokens != 120 || s.OutputTokens != 30 {
		t.Fatalf("model/tokens = %q/%d/%d", s.Model, s.InputTokens, s.OutputTokens)
	}

}

// Langfuse v4 的模型名只出现在 observation 上（不写 gen_ai.request.model）；
// evaluator/guardrail 观察不是 LLM 调用，不能计入 token/成本。
func TestLangfuseModelAndObservationKinds(t *testing.T) {
	s := parseOne(t, map[string]any{
		"langfuse.observation.type":       "GENERATION",
		"langfuse.observation.model.name": "claude-3-5-sonnet",
		"langfuse.version":                "release-42",
	}, 0, nil)
	if s.Model != "claude-3-5-sonnet" {
		t.Fatalf("model = %q, want langfuse.observation.model.name", s.Model)
	}
	if s.Kind != model.KindLLM {
		t.Fatalf("kind = %v", s.Kind)
	}

	for typ, want := range map[string]model.SpanKind{
		"EVALUATOR": model.KindChain,
		"GUARDRAIL": model.KindChain,
		"RETRIEVER": model.KindRetriever,
		"EMBEDDING": model.KindEmbedding,
	} {
		sp := parseOne(t, map[string]any{"openinference.span.kind": typ}, 0, nil)
		if sp.Kind != want {
			t.Fatalf("%s → kind %v, want %v", typ, sp.Kind, want)
		}
	}
}

// Langfuse 的 observation.type=SPAN + model 属性：不能推断成 LLM
// （父 span 被算成 LLM 调用会让 token/成本翻倍）。
func TestLangfuseNonGenerationStaysChain(t *testing.T) {
	for _, typ := range []string{"SPAN", "EVENT"} {
		s := parseOne(t, map[string]any{
			"langfuse.observation.type":  typ,
			"gen_ai.request.model":       "gpt-4o",
			"gen_ai.usage.input_tokens":  100,
			"gen_ai.usage.output_tokens": 50,
		}, 0, nil)
		if s.Kind == model.KindLLM {
			t.Fatalf("%s with model must not be llm, got %v", typ, s.Kind)
		}
	}
	// 有 tool.name 的 SPAN 才是 tool
	s := parseOne(t, map[string]any{
		"langfuse.observation.type": "SPAN",
		"gen_ai.tool.name":          "lookup_order",
	}, 0, nil)
	if s.Kind != model.KindTool {
		t.Fatalf("SPAN + tool.name → %v, want tool", s.Kind)
	}
}

// OTel 1.27 之前的存量 SDK 只发整段 gen_ai.prompt / gen_ai.completion（不是
// messages 数组、也不是 gen_ai.prompt.0.content）：不认这两个键，LLM 的输入/输出
// 预览就是空的，话题聚类永远「未分类」。
// 同时钉住缓存写（Anthropic gen_ai.usage.cache_creation_input_tokens）与四个
// 无对应列的请求/响应参数（它们只该进 attributes，不该加 DB 列）。
func TestOTelLegacyPromptCompletion(t *testing.T) {
	s := parseOne(t, map[string]any{
		"gen_ai.request.model":                     "gpt-4o",
		"gen_ai.prompt":                            "用户：帮我把这张卡挂失",
		"gen_ai.completion":                        "已挂失，新卡 3 个工作日寄到",
		"gen_ai.usage.input_tokens":                70, // Anthropic 只把「未命中缓存」记在这里
		"gen_ai.usage.cache_creation_input_tokens": 30,
		"gen_ai.request.max_tokens":                256,
		"gen_ai.request.temperature":               0.2,
		"gen_ai.request.top_p":                     0.9,
		"gen_ai.response.id":                       "resp_abc123",
	}, 0, nil)
	if s.InputPreview != "用户：帮我把这张卡挂失" || s.OutputPreview != "已挂失，新卡 3 个工作日寄到" {
		t.Fatalf("legacy gen_ai.prompt/completion 未用于预览: %q/%q", s.InputPreview, s.OutputPreview)
	}
	// 70 未命中 + 30 缓存写 = 100 输入 token
	if s.InputTokens != 100 || s.OutputTokens != 0 {
		t.Fatalf("tokens = %d/%d, want 100/0（缓存写应并入输入）", s.InputTokens, s.OutputTokens)
	}
	if !s.CacheHit {
		t.Fatal("cache creation 应标记 cache_hit（与 cache_read 一致）")
	}
	for _, k := range []string{"gen_ai.request.max_tokens", "gen_ai.request.temperature",
		"gen_ai.request.top_p", "gen_ai.response.id"} {
		if _, ok := s.Attrs[k]; !ok {
			t.Fatalf("attributes 丢了 %q: %v", k, s.Attrs)
		}
	}
}

// Phoenix/OpenInference 的 RAG 与 prompt 属性：total token、调用参数、prompt 模板
// 版本、检索文档、embedding 模型、工具参数、mime type。
func TestPhoenixExtras(t *testing.T) {
	s := parseOne(t, map[string]any{
		"openinference.span.kind":      "CHAIN",
		"llm.token_count.total":        300, // 没有 prompt/completion：整体计入输入
		"llm.invocation_parameters":    `{"temperature":0.3,"max_tokens":256}`,
		"llm.prompt_template.template": "退款助手：{{q}}",
		"llm.prompt_template.version":  "v7",
		"retrieval.documents": `[{"document.summary":"退款政策第 3 条：7 天无理由"},` +
			`{"document.summary":"运费规则"}]`,
		"embedding.model_name": "text-embedding-3-small",
		"tool.parameters":      `{"order_id":"A1001"}`,
		"input.mime_type":      "application/json",
		"output.mime_type":     "text/plain",
	}, 0, nil)
	if s.InputTokens != 300 || s.OutputTokens != 0 {
		t.Fatalf("token_count.total 未兜底: %d/%d, want 300/0", s.InputTokens, s.OutputTokens)
	}
	if s.PromptVersion != "v7" {
		t.Fatalf("prompt_version = %q, want v7", s.PromptVersion)
	}
	if s.Model != "text-embedding-3-small" {
		t.Fatalf("model = %q, want embedding.model_name 兜底", s.Model)
	}
	if n, ok := s.Attrs["retrieval.documents.count"].(int); !ok || n != 2 {
		t.Fatalf("retrieval.documents.count = %v, want 2", s.Attrs["retrieval.documents.count"])
	}
	if s.InputPreview != "退款政策第 3 条：7 天无理由" {
		t.Fatalf("input_preview = %q, want 首篇文档摘要兜底", s.InputPreview)
	}
	for _, k := range []string{"llm.invocation_parameters", "llm.prompt_template.template",
		"tool.parameters", "input.mime_type", "output.mime_type"} {
		if _, ok := s.Attrs[k]; !ok {
			t.Fatalf("attributes 丢了 %q: %v", k, s.Attrs)
		}
	}
}

// Langfuse SAMPLING 之外的常见写法：usage_details（JSON 字符串）、trace.tags、
// completion_start_time。cost_details 明确不采纳（成本走价目表）。
func TestLangfuseUsageDetails(t *testing.T) {
	s := parseOne(t, map[string]any{
		"langfuse.observation.type":                  "GENERATION",
		"langfuse.observation.model.name":            "gpt-4o",
		"langfuse.observation.usage_details":         `{"input":120,"output":30,"total":150}`,
		"langfuse.observation.cost_details":          `{"total":0.99}`,
		"langfuse.trace.tags":                        []any{"refund", "vip"},
		"langfuse.observation.completion_start_time": "1970-01-01T00:00:01.500Z", // span 起点是 1000ms
	}, 0, nil)
	if s.InputTokens != 120 || s.OutputTokens != 30 {
		t.Fatalf("usage_details 未填充 token: %d/%d, want 120/30", s.InputTokens, s.OutputTokens)
	}
	if s.CostUSD != 0 {
		t.Fatalf("cost_usd = %v, cost_details 不应采纳（成本走价目表）", s.CostUSD)
	}
	if tags, _ := s.Attrs["tags"].(string); tags != "refund,vip" {
		t.Fatalf("tags = %v, want 逗号连接 refund,vip", s.Attrs["tags"])
	}
	if ms, _ := s.Attrs["ttft_ms"].(int64); ms != 500 {
		t.Fatalf("ttft_ms = %v, want 500（ISO8601 completion_start_time − start）", s.Attrs["ttft_ms"])
	}

	// OpenAI 风格的键名 + 毫秒时间戳
	s2 := parseOne(t, map[string]any{
		"langfuse.observation.type":                  "GENERATION",
		"langfuse.observation.usage_details":         `{"promptTokens":200,"completionTokens":40}`,
		"langfuse.observation.completion_start_time": 1750,
	}, 0, nil)
	if s2.InputTokens != 200 || s2.OutputTokens != 40 {
		t.Fatalf("promptTokens/completionTokens: %d/%d, want 200/40", s2.InputTokens, s2.OutputTokens)
	}
	if ms, _ := s2.Attrs["ttft_ms"].(int64); ms != 750 {
		t.Fatalf("ttft_ms = %v, want 750", s2.Attrs["ttft_ms"])
	}

	// 已有 gen_ai.usage.* 时 usage_details 不能覆盖（避免两处口径打架）
	s3 := parseOne(t, map[string]any{
		"gen_ai.usage.input_tokens":          120,
		"gen_ai.usage.output_tokens":         30,
		"langfuse.observation.usage_details": `{"input":999,"output":999}`,
	}, 0, nil)
	if s3.InputTokens != 120 || s3.OutputTokens != 30 {
		t.Fatalf("usage_details 覆盖了规范键: %d/%d, want 120/30", s3.InputTokens, s3.OutputTokens)
	}
}

// Dify Phoenix：服务固定取 resource.instance_id，智能体固定取 metadata.app_id（缺省回退 openinference.project.name）。
func TestDifyPhoenixInstanceAndProjectMapping(t *testing.T) {
	meta := `{"app_id":"54bf212a","app_name":"5G_企微话术推荐（20260918_1）","workspace_name":"支付平台",` +
		`"tenant_id":"t1","conversation_id":"conv-9","from_end_user_id":"ht_user_kzx",` +
		`"level":"ERROR","status_message":"workflow node failed","trace_entity_type":"workflow","app_mode":"advanced-chat"}`
	attrs := map[string]any{
		"openinference.span.kind": "CHAIN",
		"session.id":              "sess-from-attr",
		"dify_project_name":       "Sales Workflow",
		"metadata":                meta,
		"input.value":             `{"query":"查账单"}`,
		"output.value":            `{"answer":"您好"}`,
	}
	res := map[string]any{
		"service.name":               "should-not-win",
		"instance_id":                "dify-instance-1",
		"openinference.project.name": "dify-project",
	}
	sp := parseOneRes(t, attrs, res, 1, nil)
	if sp.Service != "dify-instance-1" {
		t.Fatalf("service = %q, want resource.instance_id", sp.Service)
	}
	if sp.Agent != "54bf212a" {
		t.Fatalf("agent = %q, want metadata.app_id", sp.Agent)
	}
	if sp.AgentID != "54bf212a" {
		t.Fatalf("dify agent id = %q, want metadata.app_id", sp.AgentID)
	}
	if sp.SessionID != "sess-from-attr" { // 属性优先，metadata 只做兜底
		t.Fatalf("session = %q", sp.SessionID)
	}
	if sp.UserID != "ht_user_kzx" {
		t.Fatalf("user = %q", sp.UserID)
	}
	if sp.Status != model.StatusError || sp.ErrorMsg != "workflow node failed" {
		t.Fatalf("status = %v msg=%q", sp.Status, sp.ErrorMsg)
	}
	if sp.Attrs["metadata"] != meta {
		t.Fatalf("raw metadata must be preserved, got %v", sp.Attrs["metadata"])
	}
	if _, ok := sp.Attrs["dify.app_mode"]; ok {
		t.Fatalf("app_mode must not be promoted: %v", sp.Attrs["dify.app_mode"])
	}
}

func TestDifyNodeMetadataUsesAppIDNotNodeTitle(t *testing.T) {
	meta := `{"node_id":"node-1","app_id":"old-app-id","app_name":"LLM 节点","app_mode":"agent"}`
	sp := parseOneRes(t, map[string]any{"metadata": meta}, map[string]any{
		"service.name": "should-not-win",
		"instance_id":  "dify-instance-2",
	}, 1, nil)
	if sp.Service != "dify-instance-2" {
		t.Fatalf("service = %q, want instance_id", sp.Service)
	}
	if sp.Agent != "old-app-id" || sp.AgentID != "old-app-id" {
		t.Fatalf("node metadata agent = name %q id %q, want app_id", sp.Agent, sp.AgentID)
	}
	if sp.Agent == "LLM 节点" {
		t.Fatalf("node title leaked into agent: %q", sp.Agent)
	}
	if sp.Attrs["metadata"] != meta {
		t.Fatalf("raw metadata must be preserved, got %v", sp.Attrs["metadata"])
	}
}

func TestDifyNodeIgnoresProjectNameAndAgentFields(t *testing.T) {
	meta := `{"node_id":"node-1","app_name":"LLM 节点","app_mode":"agent",` +
		`"agent_name":"SupportAgent","agent_id":"agent-1","agent_type":"custom"}`
	sp := parseOneRes(t, map[string]any{
		"metadata":          meta,
		"dify_project_name": "Support Project",
	}, map[string]any{"instance_id": "dify-instance-3"}, 1, nil)
	if sp.Service != "dify-instance-3" || sp.Agent != "" || sp.AgentID != "" {
		t.Fatalf("dify mapping = service %q agent %q id %q", sp.Service, sp.Agent, sp.AgentID)
	}
}

func TestDifyPhoenixAgentFallsBackToProjectName(t *testing.T) {
	res := map[string]any{
		"service.name":               "should-not-win",
		"instance_id":                "dify-instance-fallback",
		"openinference.project.name": "dify-project-fallback",
	}
	for _, attrs := range []map[string]any{
		{"metadata": `{"node_id":"node-1","app_id":"","app_name":"LLM 节点"}`},
		{},
	} {
		sp := parseOneRes(t, attrs, res, 1, nil)
		if sp.Service != "dify-instance-fallback" {
			t.Fatalf("service = %q, want instance_id", sp.Service)
		}
		if sp.Agent != "dify-project-fallback" || sp.AgentID != "dify-project-fallback" {
			t.Fatalf("agent = %q id = %q, want project fallback", sp.Agent, sp.AgentID)
		}
	}

	// metadata.app_id 非空时仍然优先于 project name。
	sp := parseOneRes(t, map[string]any{
		"metadata": `{"app_id":"app-123"}`,
	}, res, 1, nil)
	if sp.Agent != "app-123" || sp.AgentID != "app-123" {
		t.Fatalf("agent = %q id = %q, want metadata.app_id", sp.Agent, sp.AgentID)
	}
}

func TestDifyMissingInstanceIDDoesNotFallbackToServiceName(t *testing.T) {
	sp := parseOne(t, map[string]any{
		"dify_project_name": "Support Project",
		"metadata":          `{"app_id":"app-123"}`,
	}, 1, nil)
	if sp.Service != "unknown" {
		t.Fatalf("service = %q, want unknown (no fallback to service.name)", sp.Service)
	}
	if sp.Agent != "app-123" || sp.AgentID != "app-123" {
		t.Fatalf("agent = %q id = %q, want metadata.app_id", sp.Agent, sp.AgentID)
	}
}

func TestOTelDoesNotReadDifyFields(t *testing.T) {
	sp := parseOne(t, map[string]any{
		"gen_ai.agent.name": "SupportAgent",
		"dify.app_id":       "must-not-be-used",
		"app_id":            "must-not-be-used",
		"metadata":          `{"app_id":"must-not-be-used","app_name":"Dify App","agent_name":"Should Not Win"}`,
	}, 1, nil)
	if sp.Service != "svc" || sp.Agent != "SupportAgent" {
		t.Fatalf("OTel mapping polluted by Dify fields: service=%q agent=%q", sp.Service, sp.Agent)
	}
}

func TestOTelInstanceIDDoesNotTriggerDifyMode(t *testing.T) {
	sp := parseOneRes(t, map[string]any{
		"gen_ai.agent.name": "SupportAgent",
	}, map[string]any{
		"service.name": "svc-otel",
		"instance_id":  "otel-pod-1",
	}, 1, nil)
	if sp.Service != "svc-otel" || sp.Agent != "SupportAgent" {
		t.Fatalf("generic OTel instance_id was treated as Dify: service=%q agent=%q", sp.Service, sp.Agent)
	}
}

func TestLangfuseAgentAliases(t *testing.T) {
	for _, key := range []string{
		"agent.name", "gen_ai.agent.name", "attributes.agent.name",
		"attributes.gen_ai.agent.name", "lc_agent_name",
	} {
		sp := parseOne(t, map[string]any{
			key:                         "Researcher",
			"langfuse.observation.type": "AGENT",
		}, 0, nil)
		if sp.Agent != "Researcher" {
			t.Fatalf("%s: agent=%q", key, sp.Agent)
		}
	}
}

func TestLangfuseV4PromptAttributes(t *testing.T) {
	sp := parseOne(t, map[string]any{
		"langfuse.observation.prompt.name":    "refund-bot",
		"langfuse.observation.prompt.version": "4",
		"langfuse.prompt.name":                "legacy",
		"langfuse.prompt.version":             "1",
	}, 0, nil)
	if sp.PromptName != "refund-bot" || sp.PromptVersion != "4" {
		t.Fatalf("prompt = %q/%q, want v4 canonical", sp.PromptName, sp.PromptVersion)
	}
	legacy := parseOne(t, map[string]any{
		"langfuse.prompt.name":    "legacy",
		"langfuse.prompt.version": "1",
	}, 0, nil)
	if legacy.PromptName != "legacy" || legacy.PromptVersion != "1" {
		t.Fatalf("legacy prompt = %q/%q", legacy.PromptName, legacy.PromptVersion)
	}
}

// 原生 Phoenix 只有 openinference.project.name 时用它作为 Service；
// 这不是 Dify 分支，Dify 必须使用 resource.instance_id。
func TestPhoenixProjectNameFallback(t *testing.T) {
	body := []byte(`{"resourceSpans":[{"resource":{"attributes":[
		{"key":"openinference.project.name","value":{"stringValue":"dify-application-platform-gudaofuwu"}}]},
		"scopeSpans":[{"spans":[{"traceId":"11111111111111111111111111111111","spanId":"aaaaaaaaaaaaaaa1",
		"name":"workflow_wr1","kind":1,"startTimeUnixNano":"1000000000","endTimeUnixNano":"2000000000",
		"attributes":[{"key":"agent.name","value":{"stringValue":"Researcher"}}],
		"status":{"code":1}}]}]}]}`)
	spans, err := ParseOTLPJSON(body, "default", "prod", time.Now())
	if err != nil || len(spans) != 1 {
		t.Fatalf("parse: %v %d", err, len(spans))
	}
	if got := spans[0].Service; got != "dify-application-platform-gudaofuwu" {
		t.Fatalf("service = %q, want project name", got)
	}
	if spans[0].Agent != "Researcher" {
		t.Fatalf("agent = %q, want Researcher", spans[0].Agent)
	}
}
