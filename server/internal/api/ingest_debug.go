package api

import (
	"encoding/json"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/ingest"
)

// 摄入干跑（POST /api/v1/ingest/parse）：把一段 OTLP/JSON 原文丢进真实的解码 +
// 归属推导路径，返回「如果发出来会变成什么样」，不写库。
//
// 存在的理由：接入期最常见的问题不是发不出去，而是发出去以后 kind/token/应用名
// 都不对（属性名写错、模型写进 resource、忘了 service.name）。等到入库再去链路页里翻，
// 反馈链太长；这里一次看清每个 span 会被解析成什么。
type ingestParseRequest struct {
	Body        string `json:"body"`
	ContentType string `json:"content_type"`
}

// ingestParseSpan 只回传前端要展示的字段：不回吐整份 attributes（可能是提示词原文），
// 页面上的 80 字符截断在前端做，这里保持与入库值一致。
type ingestParseSpan struct {
	Name          string `json:"name"`
	Kind          string `json:"kind"`
	Model         string `json:"model"`
	InputTokens   int64  `json:"input_tokens"`
	OutputTokens  int64  `json:"output_tokens"`
	InputPreview  string `json:"input_preview"`
	OutputPreview string `json:"output_preview"`
	Service       string `json:"service"`
	Agent         string `json:"agent"`
	Namespace     string `json:"namespace"`
	SessionID     string `json:"session_id"`
	Status        string `json:"status"`
}

func (s *Server) handleIngestParse(w http.ResponseWriter, r *http.Request) {
	var req ingestParseRequest
	// 请求信封本身写错（不是 JSON、body 不是字符串）是客户端 bug，回 400；
	// 信封合法而内容解不出来一律回 200 + errors，干跑失败不是服务端故障。
	if err := json.NewDecoder(io.LimitReader(r.Body, s.cfg.HTTP.MaxBodyBytes)).Decode(&req); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid request body: "+err.Error())
		return
	}
	resp := map[string]any{"spans": []ingestParseSpan{}, "errors": []string{}}
	fail := func(msg string) {
		resp["errors"] = append(resp["errors"].([]string), msg)
		writeJSON(w, http.StatusOK, resp)
	}
	if strings.TrimSpace(req.Body) == "" {
		fail("body 为空：把要发的 OTLP/JSON 原文放进 body 字段")
		return
	}
	if ct := strings.TrimSpace(req.ContentType); ct != "" && !strings.HasPrefix(strings.ToLower(ct), "application/json") {
		// 只解 OTLP/JSON：protobuf 是二进制，放进 JSON 字符串里必然变形，
		// 与其给出误导性结果，不如直接说清楚。
		fail("content_type 只支持 application/json（干跑只解 OTLP/JSON）")
		return
	}
	// 与真实摄入同一套解码（pdata 的 OTLP/JSON unmarshaler，id 按 hex 解析）。
	spans, err := ingest.ParseOTLPJSON([]byte(req.Body), "default", "prod", time.Now())
	if err != nil {
		fail(ingestParseErrorMessage(err))
		return
	}
	if len(spans) == 0 {
		fail("OTLP/JSON 解析成功但没有任何 span：检查 resourceSpans[].scopeSpans[].spans 是否为空")
		return
	}
	// service→namespace 映射表是入库时补的（见 applyNamespaceDefaults）：
	// 干跑不补的话，namespace 永远显示为空，用户会以为配置没生效。
	s.applyNamespaceDefaults(r.Context(), spans)
	out := make([]ingestParseSpan, 0, len(spans))
	for _, sp := range spans {
		out = append(out, ingestParseSpan{
			Name:          sp.Name,
			Kind:          string(sp.Kind),
			Model:         sp.Model,
			InputTokens:   sp.InputTokens,
			OutputTokens:  sp.OutputTokens,
			InputPreview:  sp.InputPreview,
			OutputPreview: sp.OutputPreview,
			Service:       sp.Service,
			Agent:         sp.Agent,
			Namespace:     sp.Namespace,
			SessionID:     sp.SessionID,
			Status:        string(sp.Status),
		})
	}
	resp["spans"] = out
	writeJSON(w, http.StatusOK, resp)
}

// ingestParseErrorMessage 把解码器/Collector 的英文内部错误收敛成可操作的中文提示；
// 原始错误可能带 skipThreeBytes、字段路径等实现细节，不适合直接展示给接入用户。
func ingestParseErrorMessage(err error) string {
	raw := strings.ToLower(err.Error())
	switch {
	case strings.Contains(raw, "traceid") || strings.Contains(raw, "spanid"):
		return "OTLP/JSON 字段不合法：traceId 需 32 位十六进制、spanId 需 16 位十六进制"
	case strings.Contains(raw, "unknown field"):
		return "OTLP/JSON 含未知字段：请检查字段名拼写和大小写"
	default:
		return "OTLP/JSON 格式不合法：请检查括号、引号、逗号与字段类型"
	}
}
