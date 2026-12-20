package ingest

import (
	"encoding/json"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	semconv "go.opentelemetry.io/otel/semconv/v1.40.0"

	"github.com/obsplatform/obs/server/internal/model"
)

// ---------------------------------------------------------------------------
// OTLP/HTTP JSON decoding
//
// Reference: https://opentelemetry.io/docs/specs/otlp/#json-protobuf-encoding
// We accept the canonical shape plus a few lenient aliases used by vendor SDKs.
// ---------------------------------------------------------------------------

// rawSpan is the encoding-independent part of an OTLP span, shared by the JSON
// and protobuf decoders so both produce identical model.Span values.
type rawSpan struct {
	TraceID, SpanID, ParentID string
	Name                      string
	Kind                      int
	StartNs, EndNs            uint64
	Attrs                     map[string]any
	Events                    []model.Event
	StatusCode                int
	StatusMsg                 string
}

// otelSpanKind 把 OTLP 的 SpanKind 枚举值换成 OTel 的枚举名（小写），
// unspecified(0) 以及越界值都归空串（见 model.SpanKind* 的注释）。
func otelSpanKind(k int) string {
	switch k {
	case 1:
		return model.SpanKindInternal
	case 2:
		return model.SpanKindServer
	case 3:
		return model.SpanKindClient
	case 4:
		return model.SpanKindProducer
	case 5:
		return model.SpanKindConsumer
	}
	return ""
}

// buildSpan turns the neutral representation into the stored model.
// agentName 从 span 属性取 agent（真实 SDK 通常放 span 上），再退回 resource。
func agentName(spanAttrs, res map[string]any) string {
	for _, k := range []string{
		"gen_ai.agent.name", "agent.name", "ai.agent.name", "openinference.span.agent",
		"attributes.gen_ai.agent.name", "attributes.agent.name", "lc_agent_name",
	} {
		if v := attrStr(spanAttrs, k); v != "" {
			return v
		}
	}
	for _, k := range []string{"gen_ai.agent.name", "agent.name", "attributes.gen_ai.agent.name", "attributes.agent.name", "lc_agent_name"} {
		if v := str(res, k, ""); v != "" {
			return v
		}
	}
	return ""
}

// appName 只读取显式应用属性：ml_app → gen_ai.app.name → app.name → ai.app.name。
// Dify metadata.app_name 与 service 兜底由 buildSpan 统一处理，避免把 agent 名当应用。
func appName(spanAttrs, res map[string]any) string {
	for _, k := range []string{"ml_app", "gen_ai.app.name", "app.name", "ai.app.name"} {
		if v := attrStr(spanAttrs, k); v != "" {
			return v
		}
	}
	for _, k := range []string{"ml_app", "gen_ai.app.name", "app.name", "ai.app.name"} {
		if v := str(res, k, ""); v != "" {
			return v
		}
	}
	return ""
}

// phoenixMeta 解析 OpenInference/Phoenix 的 `metadata` 属性（JSON 字符串）。
//
// Dify 的 Phoenix exporter（api/providers/trace/trace-arize-phoenix）把业务上下文全部塞在
// 这个 JSON 里：app_id / app_name（= Dify 应用名，也就是用户看到的「智能体」）/
// workspace_name / tenant_id / conversation_id / user_id / level / status_message。
// 不解析它，Dify 的接入就只剩 span 名字，看不到业务对象。
func phoenixMeta(spanAttrs map[string]any) map[string]any {
	for _, k := range []string{"metadata", "llm.metadata"} {
		switch v := spanAttrs[k].(type) {
		case map[string]any:
			return v
		case string:
			if strings.TrimSpace(v) == "" {
				continue
			}
			var m map[string]any
			if json.Unmarshal([]byte(v), &m) == nil {
				return m
			}
		}
	}
	return nil
}

// metaStr 从 metadata 里取字符串（数字按十进制转字符串）。
func metaStr(meta map[string]any, keys ...string) string {
	for _, k := range keys {
		switch v := meta[k].(type) {
		case string:
			if v != "" {
				return v
			}
		case float64:
			return strconv.FormatFloat(v, 'f', -1, 64)
		case int64:
			return strconv.FormatInt(v, 10)
		case bool:
			return strconv.FormatBool(v)
		}
	}
	return ""
}

// namespaceName 取命名空间（S支付平台 / S动卡空间）。
// 优先级：obs.namespace（显式覆盖）> service.namespace（OTel 标准）> sys。
// 都缺失时留空，交给 service→namespace 映射表补齐；绝不从服务名猜测。
func namespaceName(res map[string]any) string {
	for _, k := range []string{"obs.namespace", "service.namespace", "sys"} {
		if v := str(res, k, ""); v != "" {
			return v
		}
	}
	return ""
}

func buildSpan(sp rawSpan, res map[string]any, tenant, env string, now time.Time) *model.Span {
	s := &model.Span{
		Tenant:   str(res, "obs.tenant", tenant),
		Env:      firstNonEmpty(str(res, "deployment.environment.name", ""), str(res, "deployment.environment", str(res, "langfuse.environment", str(res, "obs.env", env)))),
		TraceID:  sp.TraceID,
		SpanID:   sp.SpanID,
		ParentID: sp.ParentID,
		// Phoenix 的 resource 里没有 service.name，只有 openinference.project.name
		// （Dify 的 project 名，例如 dify-application-platform-gudaofuwu）。
		// 不回退的话 Dify 的数据会全部落在 unknown 服务下。
		Service:    firstNonEmpty(str(res, "service.name", ""), str(res, "openinference.project.name", "")),
		Namespace:  namespaceName(res),
		Agent:      agentName(sp.Attrs, res),
		Name:       sp.Name,
		SpanKind:   otelSpanKind(sp.Kind),
		StartMs:    int64(sp.StartNs / 1_000_000),
		EndMs:      int64(sp.EndNs / 1_000_000),
		Attrs:      map[string]any{},
		IngestedMs: now.UnixMilli(),
	}
	for k, v := range res {
		s.Attrs["resource."+k] = v
	}
	for k, v := range sp.Attrs {
		s.Attrs[k] = v
	}
	// 有一批方言属性没有对应列，也不该为它们加列（加列等于把方言固化成 schema）：
	// gen_ai.request.max_tokens / temperature / top_p / gen_ai.response.id、
	// Phoenix 的 llm.invocation_parameters / llm.prompt_template.template /
	// tool.parameters / input.mime_type / output.mime_type 全部原样留在 attributes
	// （键名不改），前端属性 tab 直接展示。
	// 有些 SDK 把 service.namespace 写成 span 属性（而不是 resource），同样认
	if s.Namespace == "" {
		s.Namespace = firstNonEmpty(attrStr(s.Attrs, "obs.namespace"), attrStr(s.Attrs, "service.namespace"), attrStr(s.Attrs, "sys"))
	}
	s.Namespace = normalizeNamespace(s.Namespace)
	applyGenAIAttrs(s)
	if s.AgentID == "" {
		s.AgentID = firstNonEmpty(attrStr(s.Attrs, "gen_ai.agent.id"), attrStr(s.Attrs, "agent.id"), attrStr(s.Attrs, "ai.agent.id"))
	}
	if s.AgentType == "" {
		s.AgentType = normalizeAgentType(attrStr(s.Attrs, "gen_ai.agent.type"), attrStr(s.Attrs, "agent.type"),
			attrStr(s.Attrs, "ai.agent.type"), attrStr(s.Attrs, "agent_type"))
	}
	if s.AppID == "" {
		s.AppID = firstNonEmpty(attrStr(s.Attrs, "dify.app_id"), attrStr(s.Attrs, "dify.app.id"), attrStr(s.Attrs, "app.id"))
	}
	// Phoenix/Dify：span 上还有一个 dify_project_name（根 span 才有）
	if s.Service == "" {
		s.Service = attrStr(s.Attrs, "dify_project_name")
	}
	if s.Service == "" {
		s.Service = "unknown"
	}
	metaErr := false
	metaApp := ""
	if meta := phoenixMeta(s.Attrs); meta != nil {
		// 陷阱：Dify 的**节点** span 里也有 app_name，但那是 node_execution.title（节点标题），
		// 不是应用名。节点 metadata 带 node_id，根/实体 span 带 trace_entity_type——据此区分。
		isNode := metaStr(meta, "node_id") != ""
		if !isNode {
			// Dify 实体 span：app_* 是业务应用维度，不再冒充 agent。
			if s.AppID == "" {
				s.AppID = metaStr(meta, "app_id", "app.id")
			}
			if s.AppMode == "" {
				s.AppMode = normalizeAppMode(metaStr(meta, "app_mode", "app_type", "mode"))
			}
			if metaApp == "" {
				metaApp = metaStr(meta, "app_name", "app.name")
			}
		}
		// 节点 metadata.app_name 是节点标题，不参与 app/agent；但真实 agent 标识
		// 无论在根 span 还是节点 span 上都应进入 agent 字段。
		if s.Agent == "" {
			s.Agent = metaStr(meta, "agent_name", "agent.name", "gen_ai.agent.name")
		}
		if s.AgentID == "" {
			s.AgentID = metaStr(meta, "agent_id", "agent.id", "gen_ai.agent.id")
		}
		if s.AgentType == "" {
			s.AgentType = normalizeAgentType(metaStr(meta, "agent_type", "agent.type", "gen_ai.agent.type"))
		}
		if s.SessionID == "" {
			s.SessionID = metaStr(meta, "conversation_id", "trace_session_id", "conversation.id")
		}
		if s.UserID == "" {
			s.UserID = metaStr(meta, "from_end_user_id", "end_user_id", "user_id", "from_account_id")
		}
		// 把这几个键提升成一等属性，前端属性页与 agents 聚合都用得到。
		for _, kv := range []struct{ key, val string }{
			{"dify.app_id", metaStr(meta, "app_id")},
			{"dify.app_name", func() string {
				if isNode {
					return ""
				}
				return metaStr(meta, "app_name")
			}()},
			{"dify.app_mode", normalizeAppMode(metaStr(meta, "app_mode"))},
			{"dify.workspace_name", metaStr(meta, "workspace_name")},
			{"dify.trace_entity_type", metaStr(meta, "trace_entity_type")},
		} {
			if kv.val != "" {
				s.Attrs[kv.key] = kv.val
			}
		}
		// Dify 的失败同时写在 level / status 上：level=ERROR 是显式失败声明，
		// 即使 span 的 status 是 OK（节点内部捕获后仍标记 error）也要按失败处理。
		if lvl := strings.ToUpper(metaStr(meta, "level")); lvl == "ERROR" {
			metaErr = true
			if s.ErrorMsg == "" {
				s.ErrorMsg = metaStr(meta, "status_message")
			}
		}
	}
	// 真实 agent 且 span kind=agent 时补一个通用 type；否则不凭空编造类型。
	if s.Agent != "" {
		if s.AgentType == "" && s.Kind == model.KindAgent {
			s.AgentType = "agent"
		}
	} else {
		s.AgentID = ""
		s.AgentType = ""
	}
	if s.StartMs == 0 {
		s.StartMs = now.UnixMilli()
	}
	if s.EndMs == 0 {
		s.EndMs = s.StartMs
	}
	explicitApp := appName(sp.Attrs, res)
	switch {
	case explicitApp != "":
		s.App = explicitApp
	case metaApp != "":
		s.App = metaApp
	default:
		s.App = s.Service
	}
	switch sp.StatusCode {
	case 2:
		s.Status = model.StatusError
		s.ErrorMsg = sp.StatusMsg
	case 1:
		s.Status = model.StatusOK
	default:
		s.Status = model.StatusUnset
	}
	if t := str(s.Attrs, "error.type", ""); t != "" {
		s.ErrorType = t
		s.Status = model.StatusError
	}
	// 真实 SDK 常把失败写在 span event（exception.type/message），而 status 仍是 unset。
	s.Events = append(s.Events, sp.Events...)
	for _, ev := range s.Events {
		if strings.EqualFold(ev.Name, "exception") || strings.Contains(strings.ToLower(ev.Name), "exception") {
			t := attrAny(ev.Attributes, "exception.type")
			if t == "" {
				t = attrAny(ev.Attributes, "error.type")
			}
			if s.ErrorType == "" {
				s.ErrorType = t
			}
			if s.ErrorMsg == "" {
				s.ErrorMsg = attrAny(ev.Attributes, "exception.message")
			}
			// 有 exception 事件就标红（与 Datadog 一致）；SDK 把异常吞掉重试的情况
			// 仍会保留事件本身，排障时能看到。
			s.Status = model.StatusError
			break
		}
	}
	// metadata 显式声明失败：span status 已是 OK 也要标红（Dify 节点内部捕获异常时如此）
	if metaErr && s.Status != model.StatusError {
		s.Status = model.StatusError
	}
	s.Normalize(now)
	return s
}

// applyGenAIAttrs maps OTel GenAI semantic conventions (and the older
// Datadog/OpenAI attribute names) onto first-class columns.
func applyGenAIAttrs(s *model.Span) {
	get := func(keys ...attribute.Key) string {
		for _, k := range keys {
			if v, ok := s.Attrs[string(k)]; ok {
				switch t := v.(type) {
				case string:
					if t != "" {
						return t
					}
				case int64:
					return strconv.FormatInt(t, 10)
				case float64:
					return strconv.FormatFloat(t, 'f', -1, 64)
				case []any:
					// finish_reasons 是数组（OTel 语义约定），取第一个非空元素
					for _, it := range t {
						if str, ok := it.(string); ok && str != "" {
							return str
						}
					}
				case []string:
					for _, str := range t {
						if str != "" {
							return str
						}
					}
				}
			}
		}
		return ""
	}
	getInt := func(keys ...attribute.Key) int64 {
		for _, k := range keys {
			if v, ok := s.Attrs[string(k)]; ok {
				switch t := v.(type) {
				case int64:
					return t
				case float64:
					return int64(t)
				case string:
					if n, err := strconv.ParseInt(t, 10, 64); err == nil {
						return n
					}
				}
			}
		}
		return 0
	}

	// Canonical keys come from the official semantic conventions (semconv).
	// The alternatives behind them are vendor dialects we still accept: drafts
	// of the GenAI conventions (gen_ai.system, gen_ai.usage.prompt_tokens),
	// OpenLLMetry (llm.*) and Datadog/OpenAI (usage.prompt_tokens).
	s.GenAISystem = get(semconv.GenAIProviderNameKey, aGenAISystemLegacy, aLLMProvider)
	s.Model = get(semconv.GenAIRequestModelKey, semconv.GenAIResponseModelKey, aLLMModel, aLLMModelName, aAIModelID, aLangfuseModel, aEmbeddingModelName)
	s.InputTokens = getInt(semconv.GenAIUsageInputTokensKey, aGenAIUsagePromptTokens, aLLMUsagePromptTokens,
		aUsagePromptTokens, aLLMTokenPrompt, aAIUsageInput, aAIUsagePromptTokens)
	s.OutputTokens = getInt(semconv.GenAIUsageOutputTokensKey, aGenAIUsageCompletionTokens, aLLMUsageCompletionTokens,
		aUsageCompletionTokens, aLLMTokenCompletion, aAIUsageOutput, aAIUsageCompletionTokens)
	// langfuse.observation.usage_details 是 JSON 字符串（Langfuse SDK 的默认写法）：
	// 不解析的话，这类接入的 token 全是 0，成本和上下文规模都看不见。
	if s.InputTokens == 0 || s.OutputTokens == 0 {
		in, out := langfuseUsage(get(aLangfuseUsageDetails))
		if s.InputTokens == 0 {
			s.InputTokens = in
		}
		if s.OutputTokens == 0 {
			s.OutputTokens = out
		}
	}
	// Phoenix/OpenInference 只报 llm.token_count.total 时拆不出输入/输出（没有比例
	// 信息）：仅当两者都为 0 才把 total 整体计入输入 token —— 成本按输入价算，
	// 宁可口径偏保守，也不让这次调用在 token/成本上完全消失。
	if s.InputTokens == 0 && s.OutputTokens == 0 {
		s.InputTokens = getInt(aLLMTokenTotal)
	}
	s.FinishReason = get(semconv.GenAIResponseFinishReasonsKey, aGenAIResponseFinishReason, aLLMFinishReason, aAIResponseFinishReason)
	s.ToolName = get(semconv.GenAIToolNameKey, aToolName, aToolNameLegacy, aAIToolName)
	s.PromptName = get(semconv.GenAIPromptNameKey, aPromptName, aPromptNameLegacy, aLangfusePrompt)
	s.PromptVersion = get(aGenAIPromptVersion, aPromptVersion, aLLMPromptTemplateVer, aLangfusePromptVer)
	s.SessionID = get(semconv.GenAIConversationIDKey, aSessionID, aConversationID, aMLAppSessionID, aLangfuseSession)
	s.UserID = get(aUserID, aEnduserID, aGenAIUserID, aMLAppUserID, aLangfuseUser)
	// OTel 的 gen_ai.input.messages/output.messages 是结构化数组，
	// 不是字符串；get() 取不到，导致很多 SDK 的输入/输出预览是空的。

	// 结构化 messages 优先：工具入参（gen_ai.tool.call.arguments）只作为最后兜底，
	// 否则 LLM span 的“输入”会显示成一段 JSON 参数。
	s.InputPreview = firstNonEmpty(
		messagesPreview(s.Attrs["gen_ai.input.messages"], []string{"user", "human", "system"}),
		get(aGenAIPrompt0Content, aInputValue, aLLMInput),
		get(aGenAIPromptLegacy), // OTel 1.27 之前存量 SDK 的整段 gen_ai.prompt
		get(aInput, semconv.GenAIToolCallArgumentsKey))
	s.OutputPreview = firstNonEmpty(
		messagesPreview(s.Attrs["gen_ai.output.messages"], []string{"assistant", "ai", "model"}),
		get(aGenAICompletion0Content, aOutputValue, aLLMOutput, aAIResponseText),
		get(aGenAICompletionLegacy), // 同上的 gen_ai.completion
		get(aOutput, semconv.GenAIToolCallResultKey))
	// Phoenix 的 RAG 链路把检索结果放在 retrieval.documents（JSON 数组）：文档数
	// 写进 attributes 供属性 tab 展示，首篇摘要给输入预览兜底（已有 input.value 时不动）。
	if n, first := retrievalDocs(s.Attrs[string(aRetrievalDocuments)]); n > 0 {
		s.Attrs["retrieval.documents.count"] = n
		if s.InputPreview == "" {
			s.InputPreview = first
		}
	}
	// Langfuse 标签是字符串数组，属性 tab 只展示标量：统一存成逗号连接的 tags。
	if tags := attrStrings(s.Attrs[string(aLangfuseTags)]); len(tags) > 0 {
		s.Attrs["tags"] = strings.Join(tags, ",")
	}
	// 首字延迟 = completion_start_time − span 开始时间。
	if cs := langfuseTimeMs(get(aLangfuseCompletionStart)); cs > 0 && s.StartMs > 0 && cs >= s.StartMs {
		s.Attrs["ttft_ms"] = cs - s.StartMs
	}
	s.CostUSD = parseFloat(get(aObsCostUSD, aLLMCost))
	// langfuse.observation.cost_details 故意不采纳：平台成本一律按价目表
	// （model × tokens）计算。SDK 自算值带着它自己的价目版本，采纳会让同一模型
	// 在不同接入方算出不同单价、无法横向比较；该属性仍原样留在 attributes 里可查。

	// Anthropic 语义：gen_ai.usage.input_tokens 只含「未命中缓存」的部分，缓存写
	// （cache_creation_input_tokens）是额外的输入 token。以前整段丢弃 → 缓存写的
	// token 既不计成本也不算上下文规模。这里并入输入，并当作缓存命中（与 cache_read
	// 的判定保持一致）。
	if cc := getInt(semconv.GenAIUsageCacheCreationInputTokensKey, aGenAIUsageCacheCreationLegacy, aCacheCreationTokens); cc > 0 {
		s.InputTokens += cc
		s.CacheHit = true
	}
	if get(semconv.GenAIUsageCacheReadInputTokensKey, aGenAIUsageCachedTokens, aCacheReadInputTokens) != "" {
		s.CacheHit = true
	}
	switch strings.ToLower(get(aObsSpanKind)) {
	case "llm":
		s.Kind = model.KindLLM
	case "tool":
		s.Kind = model.KindTool
	case "agent":
		s.Kind = model.KindAgent
	case "retriever":
		s.Kind = model.KindRetriever
	case "chain":
		s.Kind = model.KindChain
	case "embedding":
		s.Kind = model.KindEmbedding
	default:
		// inferKind works on plain strings; adapt so it can keep its signature.
		s.Kind = inferKind(s, func(keys ...string) string {
			out := make([]attribute.Key, len(keys))
			for i, k := range keys {
				out[i] = attribute.Key(k)
			}
			return get(out...)
		})
	}
}

// Attribute names we accept on top of the official semantic conventions:
// earlier drafts of the GenAI conventions and vendor dialects (OpenLLMetry,
// Datadog/OpenAI, Obs' own extras).
const (
	aGenAISystemLegacy          = attribute.Key("gen_ai.system") // pre-1.37 name of gen_ai.provider.name
	aLLMProvider                = attribute.Key("llm.provider")
	aLLMModel                   = attribute.Key("llm.model")
	aGenAIUsagePromptTokens     = attribute.Key("gen_ai.usage.prompt_tokens")
	aGenAIUsageCompletionTokens = attribute.Key("gen_ai.usage.completion_tokens")
	aLLMUsagePromptTokens       = attribute.Key("llm.usage.prompt_tokens")
	aLLMUsageCompletionTokens   = attribute.Key("llm.usage.completion_tokens")
	aUsagePromptTokens          = attribute.Key("usage.prompt_tokens")
	aUsageCompletionTokens      = attribute.Key("usage.completion_tokens")
	aGenAIResponseFinishReason  = attribute.Key("gen_ai.response.finish_reason")
	aLLMFinishReason            = attribute.Key("llm.finish_reason")
	aToolName                   = attribute.Key("tool.name")
	aToolNameLegacy             = attribute.Key("tool_name")
	aPromptName                 = attribute.Key("prompt.name")
	aPromptNameLegacy           = attribute.Key("prompt_name")
	aGenAIPromptVersion         = attribute.Key("gen_ai.prompt.version")
	aPromptVersion              = attribute.Key("prompt.version")
	aSessionID                  = attribute.Key("session.id")
	aConversationID             = attribute.Key("conversation.id")
	aMLAppSessionID             = attribute.Key("ml_app.session_id")
	aUserID                     = attribute.Key("user.id")
	aEnduserID                  = attribute.Key("enduser.id")
	aGenAIUserID                = attribute.Key("gen_ai.user.id")
	aMLAppUserID                = attribute.Key("ml_app.user_id")
	aGenAIPrompt0Content        = attribute.Key("gen_ai.prompt.0.content")
	aGenAICompletion0Content    = attribute.Key("gen_ai.completion.0.content")
	// OTel 1.27 之前的键（大量存量 SDK 还在用）：整段 prompt/completion 字符串
	aGenAIPromptLegacy      = attribute.Key("gen_ai.prompt")
	aGenAICompletionLegacy  = attribute.Key("gen_ai.completion")
	aLLMInput               = attribute.Key("llm.input")
	aLLMOutput              = attribute.Key("llm.output")
	aInputValue             = attribute.Key("input.value") // OpenInference / GenAI tool payload
	aOutputValue            = attribute.Key("output.value")
	aInput                  = attribute.Key("input")
	aOutput                 = attribute.Key("output")
	aObsCostUSD             = attribute.Key("obs.cost_usd")
	aLLMCost                = attribute.Key("llm.cost")
	aGenAIUsageCachedTokens = attribute.Key("gen_ai.usage.cached_tokens")
	aCacheReadInputTokens   = attribute.Key("cache_read.input_tokens")
	aObsSpanKind            = attribute.Key("obs.span_kind")
	// OpenInference（Python/TS 生态常见）与 Vercel AI SDK 的方言
	aLLMModelName          = attribute.Key("llm.model_name")
	aLLMTokenPrompt        = attribute.Key("llm.token_count.prompt")
	aLLMTokenCompletion    = attribute.Key("llm.token_count.completion")
	aOpenInferenceSpanKind = attribute.Key("openinference.span.kind")
	// Langfuse（v3 OTLP）私有属性：会话/用户/观测类型/级别/输入输出/环境/prompt
	aLangfuseSession    = attribute.Key("langfuse.session.id")
	aLangfuseUser       = attribute.Key("langfuse.user.id")
	aLangfuseType       = attribute.Key("langfuse.observation.type")
	aLangfuseLevel      = attribute.Key("langfuse.observation.level")
	aLangfuseInput      = attribute.Key("langfuse.observation.input")
	aLangfuseOutput     = attribute.Key("langfuse.observation.output")
	aLangfuseEnv        = attribute.Key("langfuse.environment")
	aLangfusePrompt     = attribute.Key("langfuse.prompt.name")
	aLangfusePromptVer  = attribute.Key("langfuse.prompt.version")
	aLangfuseModel      = attribute.Key("langfuse.observation.model.name")
	aLangfuseVersion    = attribute.Key("langfuse.version")
	aAIModelID          = attribute.Key("ai.model.id")
	aAIUsageInput       = attribute.Key("ai.usage.inputTokens")
	aAIUsageOutput      = attribute.Key("ai.usage.outputTokens")
	aAIOperationID      = attribute.Key("ai.operationId")
	aAIToolName         = attribute.Key("ai.toolCall.name")
	aSystemInstructions = attribute.Key("gen_ai.system_instructions")
	// Vercel AI SDK v4 的键名（与 v5 的 ai.usage.inputTokens 不同）
	aAIUsagePromptTokens     = attribute.Key("ai.usage.promptTokens")
	aAIUsageCompletionTokens = attribute.Key("ai.usage.completionTokens")
	aAIResponseFinishReason  = attribute.Key("ai.response.finishReason")
	aAIResponseText          = attribute.Key("ai.response.text")
	aCacheCreationTokens     = attribute.Key("cache_creation.input_tokens")
	// gen_ai.usage.cache_creation_input_tokens 是 OTel 1.37 之前的写法（Anthropic 缓存写）
	aGenAIUsageCacheCreationLegacy = attribute.Key("gen_ai.usage.cache_creation_input_tokens")
	// Phoenix / OpenInference 的新属性
	aLLMTokenTotal        = attribute.Key("llm.token_count.total")
	aLLMPromptTemplateVer = attribute.Key("llm.prompt_template.version")
	aEmbeddingModelName   = attribute.Key("embedding.model_name")
	aRetrievalDocuments   = attribute.Key("retrieval.documents")
	// Langfuse SDK 的私有属性：用量明细 / 标签 / 首字时间
	aLangfuseUsageDetails    = attribute.Key("langfuse.observation.usage_details")
	aLangfuseTags            = attribute.Key("langfuse.trace.tags")
	aLangfuseCompletionStart = attribute.Key("langfuse.observation.completion_start_time")
)

func inferKind(s *model.Span, get func(...string) string) model.SpanKind {
	if s.ToolName != "" || strings.HasPrefix(strings.ToLower(s.Name), "tool") || strings.HasPrefix(strings.ToLower(s.Name), "execute_tool") {
		return model.KindTool
	}
	// gen_ai.operation.name 决定 span 类型：invoke_agent / execute_tool / chat…
	// 之前所有带该属性的 span 都判成 LLM，导致 agent 根 span 不是 Agent，
	// 会话轮次永远为 0、服务类型判定也跟着错。
	switch strings.ToLower(get(string(aOpenInferenceSpanKind), string(aLangfuseType))) {
	case "agent":
		return model.KindAgent
	case "tool":
		return model.KindTool
	case "llm", "generation":
		return model.KindLLM
	case "chain":
		return model.KindChain
	case "retriever":
		return model.KindRetriever
	case "embedding":
		return model.KindEmbedding
	case "reranker", "rerank":
		return model.KindRetriever // Phoenix reranker 无独立 kind，归检索
	case "evaluator", "guardrail":
		return model.KindChain // Langfuse 的 evaluator/guardrail 观察：归链（不计 LLM 调用）
	case "span", "event", "tool_call", "agent_run":
		// Langfuse 显式声明“非 generation 观察”。必须在此终止推断：否则下面
		// “有 model 就判 llm”的兜底会把父 span 也算成一次 LLM 调用（token/成本翻倍）。
		if strings.ToLower(get(string(aAIOperationID))) == "ai.tool-call" || s.ToolName != "" {
			return model.KindTool
		}
		return model.KindChain
	}
	switch strings.ToLower(get(string(aAIOperationID))) {
	case "ai.generate-text", "ai.stream-text", "ai.generate-object", "ai.stream-object":
		return model.KindLLM
	case "ai.generate-text.tool", "ai.tool-call":
		return model.KindTool
	}
	if op := strings.ToLower(get("gen_ai.operation.name")); op != "" {
		switch {
		case strings.Contains(op, "agent"):
			return model.KindAgent
		case strings.Contains(op, "tool"):
			return model.KindTool
		case strings.Contains(op, "embed"):
			return model.KindEmbedding
		case strings.Contains(op, "retriev"):
			return model.KindRetriever
		case strings.Contains(op, "chat"), strings.Contains(op, "completion"),
			strings.Contains(op, "generate"), strings.Contains(op, "llm"):
			return model.KindLLM
		}
	}
	if s.Model != "" || s.InputTokens > 0 || s.OutputTokens > 0 ||
		get("llm.request.type") != "" {
		if strings.Contains(strings.ToLower(get("llm.request.type")), "embed") {
			return model.KindEmbedding
		}
		return model.KindLLM
	}
	low := strings.ToLower(s.Name)
	switch {
	case strings.HasPrefix(low, "retriev") || strings.Contains(low, "vector_search") || strings.Contains(low, "vectorstore"):
		return model.KindRetriever
	case strings.HasPrefix(low, "agent") || strings.Contains(low, "agent.run"):
		return model.KindAgent
	case strings.HasPrefix(low, "chain") || strings.HasPrefix(low, "workflow") || strings.HasPrefix(low, "graph"):
		return model.KindChain
	case strings.HasPrefix(low, "llm") || strings.Contains(low, "completion") || strings.Contains(low, "chat"):
		return model.KindLLM
	case strings.HasPrefix(low, "embed"):
		return model.KindEmbedding
	}
	return model.KindOther
}

// ParseSpansJSON decodes the native Obs span format (also used by the
// synthetic generator and the CLI).
func ParseSpansJSON(body []byte, tenant, env string, now time.Time) ([]*model.Span, error) {
	var batch []*model.Span
	if err := json.Unmarshal(body, &batch); err != nil {
		// Accept the common wrapper shapes too: {"spans": [...]} / {"data": [...]}.
		var wrapped struct {
			Spans []*model.Span `json:"spans"`
			Data  []*model.Span `json:"data"`
		}
		if err2 := json.Unmarshal(body, &wrapped); err2 == nil && (len(wrapped.Spans) > 0 || len(wrapped.Data) > 0) {
			batch = append(wrapped.Spans, wrapped.Data...)
		} else {
			var one model.Span
			if err3 := json.Unmarshal(body, &one); err3 != nil {
				return nil, fmt.Errorf("invalid span JSON: %w", err)
			}
			batch = []*model.Span{&one}
		}
	}
	for _, s := range batch {
		if s.Kind == "" && s.Attrs != nil {
			// Native clients may only send attributes; fill the first-class
			// columns without clobbering values they already set.
			s.ToolName = firstNonEmpty(s.ToolName, attrStr(s.Attrs, "gen_ai.tool.name"), attrStr(s.Attrs, "tool.name"))
			s.Model = firstNonEmpty(s.Model, attrStr(s.Attrs, "gen_ai.request.model"), attrStr(s.Attrs, "gen_ai.response.model"))
			s.PromptName = firstNonEmpty(s.PromptName, attrStr(s.Attrs, "gen_ai.prompt.name"))
			// OTel 的 gen_ai.input.messages/output.messages 是结构化数组，
			// 不是字符串；get() 取不到，导致很多 SDK 的输入/输出预览是空的。
			if s.InputPreview == "" {
				s.InputPreview = messagesPreview(s.Attrs["gen_ai.input.messages"], []string{"user", "human", "system"})
			}
			if s.OutputPreview == "" {
				s.OutputPreview = messagesPreview(s.Attrs["gen_ai.output.messages"], []string{"assistant", "ai", "model"})
			}
			s.InputPreview = firstNonEmpty(s.InputPreview, attrStr(s.Attrs, "input"), attrStr(s.Attrs, "gen_ai.input.messages"), attrStr(s.Attrs, string(aLangfuseInput)))
			s.OutputPreview = firstNonEmpty(s.OutputPreview, attrStr(s.Attrs, "output"), attrStr(s.Attrs, "gen_ai.output.messages"), attrStr(s.Attrs, string(aLangfuseOutput)))
			s.Kind = inferKind(s, func(keys ...string) string {
				for _, k := range keys {
					if v := attrStr(s.Attrs, k); v != "" {
						return v
					}
				}
				return ""
			})
		}
		if s.Tenant == "" {
			s.Tenant = tenant
		}
		if s.Env == "" {
			s.Env = env
		}
		if s.Namespace == "" {
			s.Namespace = firstNonEmpty(attrStr(s.Attrs, "obs.namespace"), attrStr(s.Attrs, "service.namespace"), attrStr(s.Attrs, "sys"))
		}
		s.Namespace = normalizeNamespace(s.Namespace)
		// Langfuse 用 observation.level 表达失败（ERROR/WARNING/DEFAULT）
		if strings.EqualFold(attrStr(s.Attrs, string(aLangfuseLevel)), "error") && s.Status != model.StatusError {
			s.Status = model.StatusError
			if s.ErrorType == "" {
				s.ErrorType = "langfuse_error"
			}
		}
		s.Normalize(now)
	}
	return batch, nil
}

// attrAny 从 map 里取字符串（事件属性可能被解成 string/int）。
func attrAny(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	switch v := m[k].(type) {
	case string:
		return v
	case int64:
		return strconv.FormatInt(v, 10)
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	}
	return ""
}

func attrStr(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	switch v := m[k].(type) {
	case string:
		return v
	case int64:
		return strconv.FormatInt(v, 10)
	case float64:
		return strconv.FormatFloat(v, 'f', -1, 64)
	case []any:
		// OTel 的 finish_reasons 是数组；取第一个，否则会存成 "['length']"，
		// 后续截断评估器判不出来（FinishReason=="length" 永远不成立）。
		for _, it := range v {
			if str, ok := it.(string); ok && str != "" {
				return str
			}
		}
	case []string:
		for _, str := range v {
			if str != "" {
				return str
			}
		}
	}
	return ""
}

func str(m map[string]any, k, def string) string {
	if m == nil {
		return def
	}
	if v, ok := m[k]; ok {
		if s, ok := v.(string); ok && s != "" {
			return s
		}
	}
	return def
}

func firstNonEmpty(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

func parseFloat(s string) float64 {
	if s == "" {
		return 0
	}
	f, _ := strconv.ParseFloat(s, 64)
	return f
}

// langfuseUsage 解析 langfuse.observation.usage_details：Langfuse 发的是 JSON
// 字符串，键名既可能是 input/output/total，也可能是 OpenAI 风格的
// promptTokens/completionTokens。只有 total 时同 Phoenix 的口径：整体计入输入。
func langfuseUsage(raw string) (in, out int64) {
	if raw == "" {
		return 0, 0
	}
	var m map[string]any
	if err := json.Unmarshal([]byte(raw), &m); err != nil {
		return 0, 0
	}
	num := func(keys ...string) int64 {
		for _, k := range keys {
			switch t := m[k].(type) {
			case float64:
				return int64(t)
			case string:
				if n, err := strconv.ParseInt(t, 10, 64); err == nil {
					return n
				}
			}
		}
		return 0
	}
	in = num("input", "promptTokens", "prompt_tokens")
	out = num("output", "completionTokens", "completion_tokens")
	if in == 0 && out == 0 {
		in = num("total", "totalTokens")
	}
	return in, out
}

// langfuseTimeMs 解析 Langfuse 的时间戳写法：毫秒 epoch（数字或数字字符串）
// 或 RFC3339（SDK 的 completion_start_time 用 ISO8601）。
func langfuseTimeMs(v string) int64 {
	if v == "" {
		return 0
	}
	if n, err := strconv.ParseInt(v, 10, 64); err == nil {
		return n
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339} {
		if t, err := time.Parse(layout, v); err == nil {
			return t.UnixMilli()
		}
	}
	return 0
}

// attrStrings 把「字符串数组」属性统一成 []string：OTel 的 stringArray 落到这里
// 是 []any，而部分 SDK 发 JSON 数组字符串或逗号分隔串。
func attrStrings(v any) []string {
	switch t := v.(type) {
	case []any:
		out := make([]string, 0, len(t))
		for _, it := range t {
			if s, ok := it.(string); ok && s != "" {
				out = append(out, s)
			}
		}
		return out
	case []string:
		return t
	case string:
		if t == "" {
			return nil
		}
		var arr []string
		if json.Unmarshal([]byte(t), &arr) == nil {
			return arr
		}
		var parts []string
		for _, p := range strings.Split(t, ",") {
			if p = strings.TrimSpace(p); p != "" {
				parts = append(parts, p)
			}
		}
		return parts
	}
	return nil
}

// retrievalDocs 数 retrieval.documents 里的文档（Phoenix 发 JSON 数组字符串，
// 也接受结构化数组），并抽出首篇摘要（summary/content/text）供输入预览兜底。
func retrievalDocs(v any) (int, string) {
	var docs []map[string]any
	switch t := v.(type) {
	case string:
		if t == "" || json.Unmarshal([]byte(t), &docs) != nil {
			return 0, ""
		}
	case []any:
		for _, it := range t {
			if m, ok := it.(map[string]any); ok {
				docs = append(docs, m)
			}
		}
	}
	if len(docs) == 0 {
		return 0, ""
	}
	for _, k := range []string{"document.summary", "summary", "document.content", "content", "text"} {
		if str, ok := docs[0][k].(string); ok && str != "" {
			return len(docs), truncRunes(str, 240)
		}
	}
	return len(docs), ""
}

// normID accepts hex, base64-ish and 0x-prefixed ids. OTLP/JSON mandates hex.

// messagesPreview 从 gen_ai.input/output.messages 这类结构里抽出可读文本。
// 结构大致是 [{role, parts:[{type:"text", content:"..."}]}]，也兼容 content 为字符串。
func messagesPreview(v any, roles []string) string {
	list, ok := v.([]any)
	if !ok || len(list) == 0 {
		return ""
	}
	roleOf := func(m map[string]any) string {
		if r, ok := m["role"].(string); ok {
			return strings.ToLower(r)
		}
		return ""
	}
	pick := func(m map[string]any) string {
		if c, ok := m["content"].(string); ok && c != "" {
			return c
		}
		if parts, ok := m["parts"].([]any); ok {
			var b strings.Builder
			for _, p := range parts {
				pm, ok := p.(map[string]any)
				if !ok {
					continue
				}
				if c, ok := pm["content"].(string); ok && c != "" {
					if b.Len() > 0 {
						b.WriteString(" ")
					}
					b.WriteString(c)
				}
			}
			return b.String()
		}
		if t, ok := m["text"].(string); ok {
			return t
		}
		return ""
	}
	// 先找期望的角色（从后往前，取最新一条），没有就取最后一条有内容的
	for _, want := range roles {
		for i := len(list) - 1; i >= 0; i-- {
			if m, ok := list[i].(map[string]any); ok && roleOf(m) == want {
				if txt := pick(m); txt != "" {
					return truncRunes(txt, 240)
				}
			}
		}
	}
	for i := len(list) - 1; i >= 0; i-- {
		if m, ok := list[i].(map[string]any); ok {
			if txt := pick(m); txt != "" {
				return truncRunes(txt, 240)
			}
		}
	}
	return ""
}

func truncRunes(s string, n int) string {
	r := []rune(s)
	if len(r) <= n {
		return s
	}
	return string(r[:n]) + "…"
}

// normalizeNamespace 给"没有命名空间归属"的链路兜底。
//
// 为什么必须兜底：页面按命名空间作用域强制单选（不允许"全部命名空间"，否则跨命名空间求和不准）。
// 一条只带 service.name 的普通 OTLP trace 如果没有 obs.namespace / service.namespace，
// namespace 会是空串 —— 它不属于任何命名空间，用户默认视角永远看不到，会误以为"数据没进来"。
// 兜底值可用 OBS_DEFAULT_NAMESPACE 覆盖（例如公司只有一个命名空间时直接设成它）。
func normalizeNamespace(v string) string {
	if v = strings.TrimSpace(v); v != "" {
		return v
	}
	if d := strings.TrimSpace(os.Getenv("OBS_DEFAULT_NAMESPACE")); d != "" {
		return d
	}
	// 不在这里兜底「默认命名空间」：交给 API 层在 service→namespace 映射之后再兜底，
	// 否则空 namespace 会先被填成默认值，映射表永远不生效。
	return ""
}

// normalizeAppMode 把各版本 Dify 应用模式收敛成稳定值，供应用页展示与筛选。
// 这是应用自身的编排模式，不写进 agent_type。
func normalizeAppMode(v string) string {
	switch strings.ToLower(strings.TrimSpace(v)) {
	case "":
		return ""
	case "advanced-chat", "chatflow", "chat":
		return "chatflow"
	case "agent-chat":
		return "agent"
	case "completion", "text-generation":
		return "text-generation"
	case "workflow", "agent":
		return strings.ToLower(strings.TrimSpace(v))
	default:
		return strings.ToLower(strings.TrimSpace(v))
	}
}

// normalizeAgentType 只接受显式真实 agent 类型；不从 Dify 应用模式或根 span 名推导。
func normalizeAgentType(values ...string) string {
	for _, raw := range values {
		if v := strings.ToLower(strings.TrimSpace(raw)); v != "" {
			return v
		}
	}
	return ""
}
