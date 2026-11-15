package ingest

import (
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"go.opentelemetry.io/otel/attribute"
	semconv "go.opentelemetry.io/otel/semconv/v1.40.0"

	"github.com/agentobs/obs-platform/server/internal/model"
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

// buildSpan turns the neutral representation into the stored model.
func buildSpan(sp rawSpan, res map[string]any, tenant, env string, now time.Time) *model.Span {
	s := &model.Span{
		Tenant:     str(res, "agentobs.tenant", tenant),
		Env:        str(res, "deployment.environment", str(res, "agentobs.env", env)),
		TraceID:    sp.TraceID,
		SpanID:     sp.SpanID,
		ParentID:   sp.ParentID,
		Service:    str(res, "service.name", "unknown"),
		Agent:      str(res, "agent.name", str(res, "gen_ai.agent.name", "")),
		Name:       sp.Name,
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
	applyGenAIAttrs(s)
	if s.StartMs == 0 {
		s.StartMs = now.UnixMilli()
	}
	if s.EndMs == 0 {
		s.EndMs = s.StartMs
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
	s.Events = append(s.Events, sp.Events...)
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
	s.Model = get(semconv.GenAIRequestModelKey, semconv.GenAIResponseModelKey, aLLMModel)
	s.InputTokens = getInt(semconv.GenAIUsageInputTokensKey, aGenAIUsagePromptTokens, aLLMUsagePromptTokens, aUsagePromptTokens)
	s.OutputTokens = getInt(semconv.GenAIUsageOutputTokensKey, aGenAIUsageCompletionTokens, aLLMUsageCompletionTokens, aUsageCompletionTokens)
	s.FinishReason = get(semconv.GenAIResponseFinishReasonsKey, aGenAIResponseFinishReason, aLLMFinishReason)
	s.ToolName = get(semconv.GenAIToolNameKey, aToolName, aToolNameLegacy)
	s.PromptName = get(semconv.GenAIPromptNameKey, aPromptName, aPromptNameLegacy)
	s.PromptVersion = get(aGenAIPromptVersion, aPromptVersion)
	s.SessionID = get(semconv.GenAIConversationIDKey, aSessionID, aConversationID, aMLAppSessionID)
	s.UserID = get(aUserID, aEnduserID, aGenAIUserID, aMLAppUserID)
	s.InputPreview = firstNonEmpty(
		get(aGenAIPrompt0Content, semconv.GenAIToolCallArgumentsKey, aInputValue, semconv.GenAIInputMessagesKey, aLLMInput),
		get(aInput))
	s.OutputPreview = firstNonEmpty(
		get(aGenAICompletion0Content, semconv.GenAIToolCallResultKey, aOutputValue, semconv.GenAIOutputMessagesKey, aLLMOutput),
		get(aOutput))
	s.CostUSD = parseFloat(get(aAgentObsCostUSD, aLLMCost))
	if get(semconv.GenAIUsageCacheReadInputTokensKey, aGenAIUsageCachedTokens, aCacheReadInputTokens) != "" {
		s.CacheHit = true
	}
	switch strings.ToLower(get(aAgentObsSpanKind)) {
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
// Datadog/OpenAI, AgentObs' own extras).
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
	aLLMInput                   = attribute.Key("llm.input")
	aLLMOutput                  = attribute.Key("llm.output")
	aInputValue                 = attribute.Key("input.value") // OpenInference / GenAI tool payload
	aOutputValue                = attribute.Key("output.value")
	aInput                      = attribute.Key("input")
	aOutput                     = attribute.Key("output")
	aAgentObsCostUSD            = attribute.Key("agentobs.cost_usd")
	aLLMCost                    = attribute.Key("llm.cost")
	aGenAIUsageCachedTokens     = attribute.Key("gen_ai.usage.cached_tokens")
	aCacheReadInputTokens       = attribute.Key("cache_read.input_tokens")
	aAgentObsSpanKind           = attribute.Key("agentobs.span_kind")
)

func inferKind(s *model.Span, get func(...string) string) model.SpanKind {
	if s.ToolName != "" || strings.HasPrefix(strings.ToLower(s.Name), "tool") || strings.HasPrefix(strings.ToLower(s.Name), "execute_tool") {
		return model.KindTool
	}
	if s.Model != "" || s.InputTokens > 0 || s.OutputTokens > 0 ||
		get("gen_ai.operation.name", "llm.request.type") != "" {
		op := strings.ToLower(get("gen_ai.operation.name", "llm.request.type"))
		if strings.Contains(op, "embed") {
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

// ParseSpansJSON decodes the native AgentObs span format (also used by the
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
			s.Model = firstNonEmpty(s.Model, attrStr(s.Attrs, "gen_ai.request.model"))
			s.PromptName = firstNonEmpty(s.PromptName, attrStr(s.Attrs, "gen_ai.prompt.name"))
			s.InputPreview = firstNonEmpty(s.InputPreview, attrStr(s.Attrs, "input"), attrStr(s.Attrs, "gen_ai.input.messages"))
			s.OutputPreview = firstNonEmpty(s.OutputPreview, attrStr(s.Attrs, "output"), attrStr(s.Attrs, "gen_ai.output.messages"))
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
		s.Normalize(now)
	}
	return batch, nil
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

// normID accepts hex, base64-ish and 0x-prefixed ids. OTLP/JSON mandates hex.
