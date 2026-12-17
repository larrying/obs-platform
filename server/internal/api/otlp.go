package api

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"strconv"
	"strings"
	"time"

	collectorv1 "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"

	"github.com/obsplatform/obs/server/internal/ingest"
	"github.com/obsplatform/obs/server/internal/model"
)

// ---------------------------------------------------------------------------
// OTLP ingest: HTTP (protobuf + JSON, gzip) and gRPC (h2c, unary Export).
//
// Every official SDK defaults to OTLP/protobuf, and Python/Java/.NET default to
// gRPC on :4317. Both transports funnel into the same enqueue path so the
// pipeline sees one shape of work.
// ---------------------------------------------------------------------------

const (
	// maxDecodedBytes bounds a gzip/deflate request body after inflation: a
	// 16 MB compressed payload can otherwise expand to gigabytes.
	maxDecodedBytes = 64 << 20
)

var (
	errBodyTooLarge = errors.New("request body too large")
	errEncoding     = errors.New("unsupported content-encoding")
)

// otlpEncoding maps a Content-Type to the wire encoding we should decode.
// Returns "" for anything we do not understand.
func otlpEncoding(ct string) string {
	ct = strings.ToLower(strings.TrimSpace(strings.SplitN(ct, ";", 2)[0]))
	switch ct {
	case "application/x-protobuf", "application/protobuf", "application/vnd.google.protobuf":
		return "protobuf"
	case "application/json":
		return "json"
	}
	return ""
}

// readDecodedBody reads the request body, transparently inflating gzip/deflate.
func readDecodedBody(r *http.Request, limit int64) ([]byte, error) {
	var rd io.Reader = r.Body
	switch strings.ToLower(strings.TrimSpace(r.Header.Get("Content-Encoding"))) {
	case "", "identity":
	case "gzip", "x-gzip":
		zr, err := gzip.NewReader(r.Body)
		if err != nil {
			return nil, fmt.Errorf("gzip: %w", err)
		}
		defer zr.Close()
		rd = zr
	case "deflate":
		zr, err := zlib.NewReader(r.Body)
		if err != nil {
			return nil, fmt.Errorf("deflate: %w", err)
		}
		defer zr.Close()
		rd = zr
	default:
		return nil, errEncoding
	}
	if limit > maxDecodedBytes {
		limit = maxDecodedBytes
	}
	b, err := io.ReadAll(io.LimitReader(rd, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(b)) > limit {
		return nil, errBodyTooLarge
	}
	return b, nil
}

// handleOTLPHTTP serves /v1/traces, /v1/logs, /v1/metrics and the legacy
// /api/v1/ingest/otlp alias.
func (s *Server) handleOTLPHTTP(w http.ResponseWriter, r *http.Request) {
	switch r.URL.Path {
	case "/v1/logs", "/v1/metrics":
		// Silently returning 200 here would be the worst outcome: exporters
		// would keep shipping data that vanishes. Be explicit instead.
		// 本平台只接收链路（OTLP traces）；日志/指标由公司既有系统采集，平台只做只读查询。
		// 这里必须明确拒绝而不是 200：否则 exporter 会一直往一个不存数据的地方发。
		writeErr(w, http.StatusNotImplemented,
			"本平台只接收链路数据（traces）：请把 traces exporter 指向 /v1/traces，并关闭 logs/metrics exporter；"+
				"日志与指标请继续送到公司既有系统，平台通过 /api/v1/query 只读查询")
		return
	}
	enc := otlpEncoding(r.Header.Get("Content-Type"))
	if enc == "" {
		writeErr(w, http.StatusUnsupportedMediaType,
			"unsupported Content-Type; use application/x-protobuf or application/json")
		return
	}
	body, err := readDecodedBody(r, s.cfg.HTTP.MaxBodyBytes)
	if err != nil {
		switch {
		case errors.Is(err, errEncoding):
			writeErr(w, http.StatusUnsupportedMediaType, err.Error())
		case errors.Is(err, errBodyTooLarge):
			writeErr(w, http.StatusRequestEntityTooLarge, err.Error())
		default:
			writeErr(w, http.StatusBadRequest, err.Error())
		}
		return
	}

	tenant := firstNonEmptyStr(r.Header.Get("X-Obs-Tenant"), "default")
	env := firstNonEmptyStr(r.Header.Get("X-Obs-Env"), "prod")

	var spans []*model.Span
	if enc == "protobuf" {
		spans, err = ingest.ParseOTLPProto(body, tenant, env, time.Now())
	} else {
		spans, err = ingest.ParseOTLPJSON(body, tenant, env, time.Now())
	}
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(spans) > s.cfg.Ingest.MaxSpansPerRequest {
		writeErr(w, http.StatusRequestEntityTooLarge, "too many spans in one request")
		return
	}
	// 没有 obs.namespace / service.namespace 的服务，用平台映射表补命名空间
	s.applyNamespaceDefaults(r.Context(), spans)
	res := s.pipe.Enqueue(spans)
	s.recordOTLPResult(w, res, enc)
}

// recordOTLPResult writes the OTLP-level response for an HTTP request.
func (s *Server) recordOTLPResult(w http.ResponseWriter, res ingest.EnqueueResult, enc string) {
	w.Header().Set("X-Obs-Accepted", strconv.Itoa(res.Accepted+res.Spooled))
	w.Header().Set("X-Obs-Rejected", strconv.Itoa(res.Rejected+res.RateLimited+res.Dropped))

	// Backpressure must be visible to the SDK: 429 is retryable, a 200 is not.
	if res.Retryable() {
		w.Header().Set("Retry-After", "1")
		msg := fmt.Sprintf("ingest temporarily unavailable (%s)", res.String())
		if enc == "protobuf" {
			// Not an OTLP message: keep the reason readable, the SDK only looks
			// at the status code and Retry-After.
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.WriteHeader(http.StatusTooManyRequests)
			_, _ = w.Write([]byte(msg + "\n"))
			return
		}
		writeErr(w, http.StatusTooManyRequests, msg)
		return
	}

	rejected := int64(res.Rejected)
	if enc == "protobuf" {
		w.Header().Set("Content-Type", "application/x-protobuf")
		w.WriteHeader(http.StatusOK)
		payload := ingest.EncodeOTLPResponse(rejected, "")
		if len(payload) > 0 {
			_, _ = w.Write(payload)
		}
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if rejected > 0 {
		_ = json.NewEncoder(w).Encode(map[string]any{
			"partialSuccess": map[string]any{
				"rejectedSpans": rejected,
				"errorMessage":  "some spans were rejected (missing trace/span id)",
			},
		})
		return
	}
	_, _ = w.Write([]byte("{}"))
}

// ---------------------------------------------------------------------------
// gRPC (unary Export over HTTP/2 cleartext)
// ---------------------------------------------------------------------------

// handleOTLPGRPC implements the OTLP TraceService.Export method. We speak just
// enough gRPC: one unary call, length-prefixed frames, status in trailers.

// GRPCHandler wraps the regular handler for the gRPC listener so unknown
// methods answer with UNIMPLEMENTED instead of an HTTP 404 (which grpc-go maps
// to the confusing UNKNOWN status).

// writeGRPCStatus replies with a non-zero gRPC status and no message body.

// compressedFrameFlags returns the compressed-flag of each gRPC frame.

// percentEncodeGRPCMessage follows the gRPC spec for non-ASCII status messages.

func firstNonEmptyStr(vals ...string) string {
	for _, v := range vals {
		if v != "" {
			return v
		}
	}
	return ""
}

// ---------------------------------------------------------------------------
// Self-test: prove the real OTLP paths work, from the server itself.
// ---------------------------------------------------------------------------

type selftestResult struct {
	Protocol string `json:"protocol"`
	Target   string `json:"target"`
	OK       bool   `json:"ok"`
	Detail   string `json:"detail"`
}

// handleIngestSelftest exercises every OTLP path we advertise and reports the
// outcome. The old "send test trace" button posted native JSON, so a green
// check said nothing about whether an SDK could actually connect.
func (s *Server) handleIngestSelftest(w http.ResponseWriter, r *http.Request) {
	results := []selftestResult{
		s.selftestHTTP("OTLP/HTTP protobuf + gzip", s.cfg.Ingest.OTLPAddr, true),
		s.selftestHTTP("OTLP/HTTP JSON", s.cfg.Ingest.OTLPAddr, false),
		s.selftestGRPC(s.cfg.Ingest.GRPCAddr),
	}
	ok := 0
	for _, res := range results {
		if res.OK {
			ok++
		}
	}
	writeJSON(w, 200, map[string]any{"results": results, "ok": ok, "total": len(results)})
}

func (s *Server) selftestHTTP(name, addr string, protobuf bool) selftestResult {
	res := selftestResult{Protocol: name}
	if addr == "" || addr == s.cfg.HTTP.Addr {
		res.Detail = "OTLP/HTTP listener not enabled (same port as the UI)"
		return res
	}
	target := "http://" + dialableAddr(addr) + "/v1/traces"
	res.Target = target

	span := ingest.SelftestSpan("selftest-http")
	var body []byte
	var contentType string
	if protobuf {
		body = span.ProtobufRequest()
		body = gzipBytes(body)
		contentType = "application/x-protobuf"
	} else {
		body = span.JSONRequest()
		contentType = "application/json"
	}
	req, err := http.NewRequest(http.MethodPost, target, bytes.NewReader(body))
	if err != nil {
		res.Detail = err.Error()
		return res
	}
	req.Header.Set("Content-Type", contentType)
	if protobuf {
		req.Header.Set("Content-Encoding", "gzip")
	}
	client := &http.Client{Timeout: 5 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		res.Detail = err.Error()
		return res
	}
	defer resp.Body.Close()
	rb, _ := io.ReadAll(io.LimitReader(resp.Body, 4096))
	ok := resp.StatusCode == http.StatusOK
	res.OK = ok
	res.Detail = fmt.Sprintf("HTTP %d · accepted=%s · body=%s", resp.StatusCode,
		resp.Header.Get("X-Obs-Accepted"), truncateStr(string(rb), 120))
	return res
}

func (s *Server) selftestGRPC(addr string) selftestResult {
	res := selftestResult{Protocol: "OTLP/gRPC (protobuf over h2c)"}
	if addr == "" {
		res.Detail = "gRPC listener not enabled"
		return res
	}
	target := dialableAddr(addr)
	res.Target = target

	// Use the real gRPC client: same code path every SDK uses.
	conn, err := grpc.NewClient(target, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		res.Detail = err.Error()
		return res
	}
	defer conn.Close()

	span := ingest.SelftestSpan("selftest-grpc")
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	resp, err := collectorv1.NewTraceServiceClient(conn).Export(ctx, span.ProtoRequest())
	if err != nil {
		res.Detail = err.Error()
		return res
	}
	res.OK = true
	res.Detail = fmt.Sprintf("grpc-status=0 · rejected_spans=%d", resp.GetPartialSuccess().GetRejectedSpans())
	return res
}

// dialableAddr turns ":4318" into "127.0.0.1:4318" (and "0.0.0.0:4318" too).
func dialableAddr(addr string) string {
	host, port, err := net.SplitHostPort(addr)
	if err != nil {
		return addr
	}
	if host == "" || host == "0.0.0.0" || host == "::" {
		host = "127.0.0.1"
	}
	return net.JoinHostPort(host, port)
}

func gzipBytes(b []byte) []byte {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	_, _ = zw.Write(b)
	_ = zw.Close()
	return buf.Bytes()
}
