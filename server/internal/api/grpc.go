package api

import (
	"context"
	"strings"
	"time"

	collectorv1 "go.opentelemetry.io/proto/otlp/collector/trace/v1"
	"google.golang.org/grpc"
	"google.golang.org/grpc/codes"
	// Registers the gzip decompressor. Without this blank import grpc-go answers
	// UNIMPLEMENTED for any request using grpc-encoding: gzip, which is exactly
	// what the OTel Collector sends.
	_ "google.golang.org/grpc/encoding/gzip"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"

	"github.com/obsplatform/obs/server/internal/ingest"
)

// ---------------------------------------------------------------------------
// OTLP/gRPC TraceService.
//
// grpc-go owns HTTP/2 framing, compression negotiation and trailers; we only
// map the decoded request onto the pipeline. This replaced a hand-rolled h2c
// implementation once the module proxy became reachable.
// ---------------------------------------------------------------------------

type traceServiceServer struct {
	collectorv1.UnimplementedTraceServiceServer
	s *Server
}

// Export implements the single OTLP RPC.
func (t *traceServiceServer) Export(ctx context.Context, req *collectorv1.ExportTraceServiceRequest) (*collectorv1.ExportTraceServiceResponse, error) {
	tenant, env := "default", "prod"
	if md, ok := metadata.FromIncomingContext(ctx); ok {
		if v := firstMetadata(md, "x-obs-tenant"); v != "" {
			tenant = v
		}
		if v := firstMetadata(md, "x-obs-env"); v != "" {
			env = v
		}
	}

	count := 0
	for _, rs := range req.GetResourceSpans() {
		for _, ss := range rs.GetScopeSpans() {
			count += len(ss.GetSpans())
		}
	}
	if count > t.s.cfg.Ingest.MaxSpansPerRequest {
		return nil, status.Errorf(codes.InvalidArgument, "too many spans in one request (%d)", count)
	}

	spans := ingest.SpansFromOTLP(req, tenant, env, time.Now())
	t.s.applyNamespaceDefaults(context.Background(), spans)
	res := t.s.pipe.Enqueue(spans)

	// RESOURCE_EXHAUSTED is the retryable code; exporters back off and resend.
	if res.Retryable() {
		return nil, status.Errorf(codes.ResourceExhausted, "ingest temporarily unavailable (%s)", res.String())
	}

	resp := &collectorv1.ExportTraceServiceResponse{}
	if res.Rejected > 0 {
		resp.PartialSuccess = &collectorv1.ExportTracePartialSuccess{
			RejectedSpans: int64(res.Rejected),
			ErrorMessage:  "some spans were rejected (missing trace/span id)",
		}
	}
	return resp, nil
}

func firstMetadata(md metadata.MD, key string) string {
	if v := md.Get(key); len(v) > 0 {
		return v[0]
	}
	return ""
}

// grpcAuth enforces the same API-key rule as the HTTP ingest endpoints, so
// enabling apikey/LDAP auth does not silently leave the gRPC port open.
func (s *Server) grpcAuth(ctx context.Context, req any, _ *grpc.UnaryServerInfo, handler grpc.UnaryHandler) (any, error) {
	if s.cfg.Auth.Mode != "apikey" && s.cfg.Auth.Mode != "ldap" {
		return handler(ctx, req)
	}
	md, _ := metadata.FromIncomingContext(ctx)
	key := firstMetadata(md, "x-api-key")
	if key == "" {
		if auth := firstMetadata(md, "authorization"); strings.HasPrefix(strings.ToLower(auth), "bearer ") {
			key = strings.TrimSpace(auth[7:])
		}
	}
	if key == "" {
		return nil, status.Error(codes.Unauthenticated, "missing API key")
	}
	if s.cfg.Auth.BootstrapAdminToken != "" && key == s.cfg.Auth.BootstrapAdminToken {
		return handler(ctx, req)
	}
	if !s.validKey(key) {
		return nil, status.Error(codes.Unauthenticated, "invalid API key")
	}
	return handler(ctx, req)
}

// NewGRPCServer builds the OTLP gRPC server (unary Export only).
func (s *Server) NewGRPCServer() *grpc.Server {
	srv := grpc.NewServer(
		grpc.MaxRecvMsgSize(int(s.cfg.HTTP.MaxBodyBytes)),
		grpc.UnaryInterceptor(s.grpcAuth),
	)
	collectorv1.RegisterTraceServiceServer(srv, &traceServiceServer{s: s})
	return srv
}
