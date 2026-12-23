// Package api exposes the REST surface and serves the embedded UI.
package api

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"io/fs"
	"log"
	"net"
	"net/http"
	"net/http/pprof"
	"os"
	"sort"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
	_ "time/tzdata"

	"github.com/obsplatform/obs/server/internal/ai"
	"github.com/obsplatform/obs/server/internal/alert"
	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/cost"
	"github.com/obsplatform/obs/server/internal/eval"
	"github.com/obsplatform/obs/server/internal/ingest"
	"github.com/obsplatform/obs/server/internal/logs"
	"github.com/obsplatform/obs/server/internal/logstore"
	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"
	webassets "github.com/obsplatform/obs/server/web"
)

// Server wires config, storage, the ingest pipeline and the HTTP mux.
type Server struct {
	webhookMu       sync.RWMutex
	webhookCfg      alert.WebhookConfig
	webhook         *alert.WebhookSender
	cfg             *config.Config
	st              store.Store
	pipe            *ingest.Pipeline
	costs           *cost.Table
	mux             *http.ServeMux
	started         time.Time
	version         string
	ephemeralSecret []byte
	engine          *alert.Engine
	notifier        *alert.Notifier
	eval            *eval.Worker
	rcCache         sync.Map       // key -> cachedRootCause
	srcTests        sync.Map       // data source id -> last test result
	nsCache         namespaceCache // service → namespace 映射（10s 缓存）
	respCache       sync.Map       // url -> cachedPayload (dashboard aggregates)
	respCacheSize   atomic.Int64   // 条目数（近似）
	respCacheBytes  atomic.Int64   // 已缓存字节数（序列化后）
	ai              *ai.Client
	aiDeep          *ai.Client
	ctl             *control.Store
	logs            logs.Source
}

// cachedPayload is a short-lived HTTP response cache for dashboard aggregates.
type cachedPayload struct {
	at   time.Time
	body any
	size int // 序列化后字节数，用于全局字节封顶
}

// cachedResponse serves a dashboard aggregate from memory for ttl. Dashboards
// re-request the same aggregate on every navigation/tab switch; without this a
// cold SQLite page cache makes the overview take tens of seconds.
// respCache 是"按 URL 缓存聚合结果"的内存缓存。两个维度都必须封顶：
//   - 条数：URL 带时间窗与筛选，键空间无界；
//   - **字节数**：一条 overview/series 在大窗口下可能是几 MB，512 条就能顶到 GB 级。
//
// 实测 3.5GB 机器上 obs RSS 涨到 1.51GB 被内核 OOM 杀掉（go_heap 只有几 MB 时也一样），
// 这是最可疑的一处，所以：单条 > 256KB 不缓存；总字节 > 48MB 时先清过期、再清最旧。
const (
	respCacheMax     = 64
	respCacheMaxItem = 256 << 10 // 256 KiB
	respCacheMaxSize = 48 << 20  // 48 MiB
)

func (s *Server) cachedResponse(key string, ttl time.Duration, build func() any) any {
	now := time.Now()
	if v, ok := s.respCache.Load(key); ok {
		if c := v.(cachedPayload); now.Sub(c.at) < ttl {
			return c.body
		}
	}
	body := build()
	// 先量体积再决定缓存不缓存：大对象缓存起来，只是把内存留给下一次 OOM。
	size := 0
	if raw, err := json.Marshal(body); err == nil {
		size = len(raw)
	}
	if size > respCacheMaxItem {
		return body
	}
	s.respCache.Store(key, cachedPayload{at: now, body: body, size: size})
	total := s.respCacheBytes.Add(int64(size))
	if n := s.respCacheSize.Add(1); n > respCacheMax || total > respCacheMaxSize {
		type entry struct {
			key string
			at  time.Time
			sz  int
		}
		live := make([]entry, 0, n)
		s.respCache.Range(func(k, v any) bool {
			c, ok := v.(cachedPayload)
			if !ok {
				return true
			}
			if now.Sub(c.at) >= ttl {
				s.respCache.Delete(k)
				s.respCacheBytes.Add(-int64(c.size))
				s.respCacheSize.Add(-1)
				return true
			}
			live = append(live, entry{k.(string), c.at, c.size})
			return true
		})
		sort.Slice(live, func(i, j int) bool { return live[i].at.Before(live[j].at) })
		for _, it := range live {
			if s.respCacheSize.Load() <= respCacheMax/2 && s.respCacheBytes.Load() <= respCacheMaxSize/2 {
				break
			}
			s.respCache.Delete(it.key)
			s.respCacheBytes.Add(-int64(it.sz))
			s.respCacheSize.Add(-1)
		}
	}
	return body
}

// cachedRootCause memoizes the diagnosis: the UI opens several panels that each
// need it, and recomputing per panel costs seconds on large windows.
type cachedRootCause struct {
	at time.Time
	rc RootCause
}

// SetEval wires the evaluation worker.
func (s *Server) SetEval(w *eval.Worker) { s.eval = w }

// SetAlerting wires the rule engine and notifier (called from main).
func (s *Server) SetAlerting(e *alert.Engine, n *alert.Notifier) {
	s.engine, s.notifier = e, n
	e.OnAlert = s.dispatchAutomations // 自动化（E2）：新建告警 → webhook
}

func New(cfg *config.Config, st store.Store, pipe *ingest.Pipeline, costs *cost.Table, version string) *Server {
	s := &Server{cfg: cfg, st: st, pipe: pipe, costs: costs, started: time.Now(), version: version,
		ephemeralSecret: mustRandom(32)}
	if cfg.AI.Enabled {
		clientCfg := ai.Config{
			BaseURL: cfg.AI.BaseURL, Model: cfg.AI.Model, APIKey: cfg.AI.APIKey,
			SessionID: cfg.AI.SessionID, Timeout: cfg.AI.Timeout,
			MaxOutputTokens: cfg.AI.MaxOutputTokens, ThinkingDisabled: cfg.AI.ThinkingDisabled,
		}
		if clientCfg.Enabled() {
			s.ai = ai.New(clientCfg)
		}
	}
	// Control plane (prompts / datasets / experiments) lives beside the span
	// store so it works with both SQLite and Doris.
	ctlPath := cfg.Storage.SQLite.Path
	if ctlPath == "" {
		ctlPath = "data/obs.db"
	}
	if ctl, err := control.Open(ctlPath + ".control"); err == nil {
		s.ctl = ctl
		// 告警投递配置持久化在控制面：重启后不能退回“未配置”，否则规则触发了也不发事件
		if v, ok := ctl.GetSetting(context.Background(), "alert_webhook"); ok && v != "" {
			var wc alert.WebhookConfig
			if json.Unmarshal([]byte(v), &wc) == nil {
				s.webhookCfg = wc
			}
		}
		// 载入持久化的评估器开关与阈值：重启后 UI 与 worker 的判定保持一致
		if confs, err := ctl.EvaluatorConfigs(context.Background()); err == nil && len(confs) > 0 {
			entries := make([]eval.CatalogEntry, 0, len(confs))
			for name, v := range confs {
				entries = append(entries, eval.CatalogEntry{Name: name, Enabled: v[0] == 1, Threshold: v[1]})
			}
			eval.Apply(entries)
		}
	} else {
		log.Printf("control plane unavailable: %v", err)
	}
	// 运行期可编辑的配置（价格表 / AI / 话题规则 / PII 规则）同样从控制面恢复：
	// 不恢复的话，重启后页面里的修改会被 YAML 默认值悄悄覆盖。
	s.applyPersistedRuntimeConfig(context.Background())
	// 日志源：fixture（确定性演示）或 internal（内部日志系统，接口未到位）。
	// 统一查询入口 /api/v1/query 与日志页都读这里，换实现不改调用方。
	switch strings.ToLower(strings.TrimSpace(os.Getenv("OBS_LOGSTORE"))) {
	case "internal":
		// 真日志源（obs-v1 方言）。未配 API 就如实回退到“没有日志”，并说明原因。
		st, err := logstore.New(logstore.Config{API: cfg.LogStore.API, Token: cfg.LogStore.Token, Timeout: cfg.LogStore.Timeout, PageMax: cfg.LogStore.PageMax})
		if err == nil {
			s.logs = st
			log.Printf("logs: %s", st.Describe())
			break
		}
		log.Printf("logs: OBS_LOGSTORE=internal 但日志源不可用（%v）→ 日志查询返回空", err)
		s.logs = logs.EmptySource{}
	default:
		s.logs = logs.NewFixture()
	}
	s.mux = http.NewServeMux()
	s.routes()
	return s
}

// SetWebhookConfig wires the outbound alert webhook (called from main).
func (s *Server) SetWebhookConfig(cfg alert.WebhookConfig) {
	s.webhookMu.Lock()
	s.webhookCfg = cfg
	s.webhookMu.Unlock()
}

// WebhookConfigSnapshot is read on every delivery so UI edits apply without a restart.
func (s *Server) WebhookConfigSnapshot() alert.WebhookConfig { return s.webhookConfig() }

// AttachWebhook lets the alert engine emit to the same sender the API exposes.
func (s *Server) AttachWebhook(w *alert.WebhookSender) { s.webhook = w }

func (s *Server) Handler() http.Handler {
	var h http.Handler = s.mux
	h = timeoutMiddleware(h, 25*time.Second)
	h = s.auth(h)
	h = s.audit(h)
	h = gzipMiddleware(h)
	h = corsMiddleware(h, s.cfg.HTTP.CORSOrigins)
	h = recoverMiddleware(h)
	h = logMiddleware(h)
	return h
}

// ---------------------------------------------------------------------------
// middleware
// ---------------------------------------------------------------------------

type ctxKey string

const (
	ctxUser string = "user"
	ctxRole string = "role"
)

type principal struct {
	User string
	Role string
}

func roleOf(r *http.Request) string {
	if p, ok := r.Context().Value(ctxKey(ctxRole)).(principal); ok {
		return p.Role
	}
	return "anonymous"
}

func userOf(r *http.Request) principal {
	if p, ok := r.Context().Value(ctxKey(ctxUser)).(principal); ok {
		return p
	}
	return principal{User: "anonymous", Role: "anonymous"}
}

func (s *Server) auth(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// Probes and metrics must stay unauthenticated: Kubernetes liveness /
		// readiness and Prometheus scraping would otherwise break.
		switch r.URL.Path {
		case "/healthz", "/readyz", "/metrics":
			next.ServeHTTP(w, r)
			return
		}
		// API 服务级鉴权：配置了 token 就要求 X-Obs-Token，
		// 空则保持单机行为（不校验）。放在用户认证之前，服务调用方不需要冒充用户。
		if tok := s.cfg.Ingest.Token; tok != "" && strings.HasPrefix(r.URL.Path, "/api/") {
			if r.Header.Get("X-Obs-Token") != tok {
				http.Error(w, "invalid or missing X-Obs-Token", http.StatusUnauthorized)
				return
			}
			ctx := context.WithValue(r.Context(), ctxKey(ctxRole), principal{User: "portal", Role: "admin"})
			next.ServeHTTP(w, r.WithContext(ctx))
			return
		}
		// The SPA shell and its assets are public; the API behind them is not.
		// (OTLP gRPC runs on its own grpc.Server with its own auth interceptor.)
		if !strings.HasPrefix(r.URL.Path, "/api/") &&
			!strings.HasPrefix(r.URL.Path, "/v1/") {
			next.ServeHTTP(w, r)
			return
		}
		// Ingest endpoints authenticate with an API key; the UI uses a session
		// cookie (LDAP mode) or the local admin token.
		if strings.HasPrefix(r.URL.Path, "/v1/") || strings.HasPrefix(r.URL.Path, "/api/v1/ingest") {
			p := principal{User: "ingest", Role: "platform"}
			if s.cfg.Auth.Mode == "apikey" || s.cfg.Auth.Mode == "ldap" {
				key := extractKey(r)
				if key == "" {
					http.Error(w, "missing API key", http.StatusUnauthorized)
					return
				}
				if s.cfg.Auth.BootstrapAdminToken != "" && key == s.cfg.Auth.BootstrapAdminToken {
					p = principal{User: "ingest", Role: "platform"}
				} else if !s.validKey(key) {
					http.Error(w, "invalid API key", http.StatusUnauthorized)
					return
				}
			}
			ctx := context.WithValue(r.Context(), ctxKey(ctxUser), p)
			next.ServeHTTP(w, r.WithContext(ctx))
			return
		}

		p := principal{User: "local", Role: "admin"}
		switch s.cfg.Auth.Mode {
		case "none":
			// local validation: full access
		case "apikey":
			if key := extractKey(r); key != "" && (key == s.cfg.Auth.BootstrapAdminToken || s.validKey(key)) {
				p = principal{User: "api", Role: "admin"}
			} else if c, err := r.Cookie("obs_session"); err == nil && c.Value != "" {
				u, role, err := s.verifySession(c.Value)
				if err != nil {
					http.Error(w, "invalid session", http.StatusUnauthorized)
					return
				}
				p = principal{User: u, Role: role}
			} else {
				w.Header().Set("WWW-Authenticate", `Basic realm="obs"`)
				http.Error(w, "authentication required", http.StatusUnauthorized)
				return
			}
		case "ldap":
			if c, err := r.Cookie("obs_session"); err == nil && c.Value != "" {
				u, role, err := s.verifySession(c.Value)
				if err != nil {
					http.Error(w, "invalid session", http.StatusUnauthorized)
					return
				}
				p = principal{User: u, Role: role}
			} else {
				u, pw, ok := r.BasicAuth()
				if !ok {
					w.Header().Set("WWW-Authenticate", `Basic realm="obs"`)
					http.Error(w, "authentication required", http.StatusUnauthorized)
					return
				}
				role, err := s.ldapBind(u, pw)
				if err != nil {
					http.Error(w, "invalid credentials", http.StatusUnauthorized)
					return
				}
				p = principal{User: u, Role: role}
			}
		}
		ctx := context.WithValue(r.Context(), ctxKey(ctxUser), p)
		ctx = context.WithValue(ctx, ctxKey(ctxRole), p)
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func extractKey(r *http.Request) string {
	if k := r.Header.Get("X-API-Key"); k != "" {
		return k
	}
	auth := r.Header.Get("Authorization")
	if strings.HasPrefix(strings.ToLower(auth), "bearer ") {
		return strings.TrimSpace(auth[7:])
	}
	return ""
}

func (s *Server) validKey(key string) bool {
	// Keys are stored hashed; the in-memory bootstrap key is the only one
	// available in standalone mode. DB-backed keys are checked in enterprise
	// deployments via the api_keys table.
	if s.cfg.Auth.BootstrapAdminToken == "" {
		return false
	}
	sum := sha256.Sum256([]byte(key))
	want := sha256.Sum256([]byte(s.cfg.Auth.BootstrapAdminToken))
	return hex.EncodeToString(sum[:]) == hex.EncodeToString(want[:])
}

func (s *Server) audit(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(w, r)
		// Ingest is high-volume and not an auditable "user action"; skip it.
		if strings.HasPrefix(r.URL.Path, "/api/v1/ingest") || strings.HasPrefix(r.URL.Path, "/v1/") {
			return
		}
		if !strings.HasPrefix(r.URL.Path, "/api/v1/") || r.Method == http.MethodGet && !strings.Contains(r.URL.RawQuery, "export=1") {
			return
		}
		p := userOf(r)
		_ = s.st.AppendAudit(r.Context(), &store.AuditEntry{
			TsMs: time.Now().UnixMilli(), User: p.User, Role: p.Role,
			Action: r.Method, Target: r.URL.Path,
			Detail: r.URL.RawQuery, IP: clientIP(r),
		})
	})
}

func clientIP(r *http.Request) string {
	if xff := r.Header.Get("X-Forwarded-For"); xff != "" {
		return strings.TrimSpace(strings.Split(xff, ",")[0])
	}
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// timeoutMiddleware bounds every request so a pathological query can never
// pin a connection (and memory) indefinitely.
func timeoutMiddleware(next http.Handler, d time.Duration) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/") {
			next.ServeHTTP(w, r)
			return
		}
		timeout := d
		// LLM calls legitimately take longer than a dashboard query.
		if strings.HasPrefix(r.URL.Path, "/api/v1/ai/") {
			timeout = 180 * time.Second
		}
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}

func recoverMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		defer func() {
			if rec := recover(); rec != nil {
				log.Printf("panic %s %s: %v", r.Method, r.URL.Path, rec)
				writeErr(w, http.StatusInternalServerError, "internal error")
			}
		}()
		next.ServeHTTP(w, r)
	})
}

func logMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		sw := &statusWriter{ResponseWriter: w, status: 200}
		next.ServeHTTP(sw, r)
		if !strings.HasPrefix(r.URL.Path, "/ui/") && !strings.HasSuffix(r.URL.Path, ".js") &&
			!strings.HasSuffix(r.URL.Path, ".css") && r.URL.Path != "/" {
			log.Printf("%s %s %d %s", r.Method, r.URL.Path, sw.status, time.Since(start).Round(time.Microsecond))
		}
	})
}

type statusWriter struct {
	http.ResponseWriter
	status int
}

func (w *statusWriter) WriteHeader(code int) { w.status = code; w.ResponseWriter.WriteHeader(code) }

func (w *statusWriter) Write(b []byte) (int, error) {
	if w.status == 0 {
		w.status = 200
	}
	return w.ResponseWriter.Write(b)
}

func corsMiddleware(next http.Handler, origins []string) http.Handler {
	allow := map[string]bool{}
	for _, o := range origins {
		allow[o] = true
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if o := r.Header.Get("Origin"); o != "" && (allow[o] || allow["*"]) {
			w.Header().Set("Access-Control-Allow-Origin", o)
			w.Header().Set("Vary", "Origin")
			w.Header().Set("Access-Control-Allow-Headers", "Content-Type,Authorization,X-API-Key,X-Perspective,X-Obs-Token")
			w.Header().Set("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS")
		}
		if r.Method == http.MethodOptions {
			w.WriteHeader(http.StatusNoContent)
			return
		}
		next.ServeHTTP(w, r)
	})
}

func gzipMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.Contains(r.Header.Get("Accept-Encoding"), "gzip") {
			next.ServeHTTP(w, r)
			return
		}
		w.Header().Add("Vary", "Accept-Encoding")
		w.Header().Set("Content-Encoding", "gzip")
		gz := gzip.NewWriter(w)
		defer gz.Close()
		next.ServeHTTP(&gzipWriter{ResponseWriter: w, w: gz}, r)
	})
}

type gzipWriter struct {
	http.ResponseWriter
	w io.Writer
}

func (g *gzipWriter) Write(b []byte) (int, error) { return g.w.Write(b) }
func (g *gzipWriter) Flush() {
	_ = gzipFlush(g.w)
	if f, ok := g.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}
func (g *gzipWriter) Unwrap() http.ResponseWriter { return g.ResponseWriter }

func gzipFlush(w io.Writer) error {
	if f, ok := w.(interface{ Flush() error }); ok {
		return f.Flush()
	}
	return nil
}

// ---------------------------------------------------------------------------
// routing
// ---------------------------------------------------------------------------

func (s *Server) routes() {
	// health & metrics
	// favicon：不提供时浏览器每次都会打一条 404，验收时容易被误判成真错误。
	s.mux.HandleFunc("GET /favicon.ico", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "image/svg+xml")
		w.Header().Set("Cache-Control", "public, max-age=86400")
		_, _ = w.Write([]byte(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="7" fill="#5b3fd6"/><circle cx="16" cy="16" r="6.5" fill="#fff"/></svg>`))
	})
	s.mux.HandleFunc("GET /healthz", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, 200, map[string]any{"ok": true, "version": s.version, "ui": "v5"})
	})
	s.mux.HandleFunc("GET /readyz", s.handleReady)
	s.mux.HandleFunc("GET /metrics", s.handleMetrics)
	// OBS_PPROF=1 才挂 pprof：排查内存/CPU 时用，默认不暴露（生产环境不应有调试端口）。
	if os.Getenv("OBS_PPROF") == "1" {
		s.mux.HandleFunc("GET /debug/pprof/", pprof.Index)
		s.mux.HandleFunc("GET /debug/pprof/cmdline", pprof.Cmdline)
		s.mux.HandleFunc("GET /debug/pprof/profile", pprof.Profile)
		s.mux.HandleFunc("GET /debug/pprof/symbol", pprof.Symbol)
		s.mux.HandleFunc("GET /debug/pprof/trace", pprof.Trace)
		log.Printf("pprof 已开启：/debug/pprof/（仅建议在本机排查时使用）")
	}

	// ingest: OTLP/HTTP (protobuf or JSON, gzip), OTLP/gRPC and the native format
	s.mux.HandleFunc("POST /v1/traces", s.handleOTLPHTTP)
	s.mux.HandleFunc("POST /v1/logs", s.handleOTLPHTTP)
	s.mux.HandleFunc("POST /v1/metrics", s.handleOTLPHTTP)
	s.mux.HandleFunc("POST /api/v1/ingest/otlp", s.handleOTLPHTTP)
	s.mux.HandleFunc("POST /api/v1/ingest/spans", s.handleNativeIngest)
	s.mux.HandleFunc("POST /api/v1/ingest/selftest", s.handleIngestSelftest)
	// 接入期最省时间的一步：先看一段样本会被解析成什么，再决定发不发。
	s.mux.HandleFunc("POST /api/v1/ingest/parse", s.handleIngestParse)

	// query
	// 兜底：/api/v1/ 下未注册的路径统一返回 JSON 404（含尾部斜杠的写法）。
	// Go 的 mux 默认返回纯文本 "404 page not found"，前端 res.json() 直接抛错。
	// 必须按方法注册：无方法的 "/api/v1/" 会和 "GET /"（SPA 兜底）冲突并直接 panic
	for _, m := range []string{"GET", "POST", "PUT", "PATCH", "DELETE"} {
		s.mux.HandleFunc(m+" /api/v1/", func(w http.ResponseWriter, r *http.Request) {
			writeErr(w, http.StatusNotFound, "接口不存在："+r.Method+" "+r.URL.Path+"（接口清单见 /api-reference）")
		})
	}
	s.mux.HandleFunc("GET /api/v1/openapi.json", s.handleOpenAPISpec)
	s.mux.HandleFunc("GET /api/v1/openapi.yaml", s.handleOpenAPISpec)
	// API 参考（Swagger UI）：/api-reference；/docs 302 到新地址
	s.mux.HandleFunc("GET /api-reference", s.handleDocs)
	s.mux.HandleFunc("GET /api-reference/", s.handleDocs)
	s.mux.HandleFunc("GET /docs", s.handleDocs)
	s.mux.HandleFunc("GET /docs/", s.handleDocs)
	s.mux.HandleFunc("GET /api/v1/meta", s.handleMeta)
	// Data sources: the page must be able to prove a source is reachable and
	// show what its raw data looks like, not just render a green badge.
	s.mux.HandleFunc("GET /api/v1/datasources", s.handleDataSources)
	s.mux.HandleFunc("POST /api/v1/datasources/{id}/test", s.handleDataSourceTest)
	s.mux.HandleFunc("GET /api/v1/datasources/{id}/raw", s.handleDataSourceRaw)
	s.mux.HandleFunc("GET /api/v1/overview", s.handleOverview)
	s.mux.HandleFunc("GET /api/v1/apm/services", s.handleServices)
	s.mux.HandleFunc("GET /api/v1/apm/service-types", s.handleApmServiceTypes)
	s.mux.HandleFunc("POST /api/v1/apm/service-types", s.handleApmServiceTypes)
	s.mux.HandleFunc("GET /api/v1/apm/services/{name}/overview", s.handleServiceMetrics)
	s.mux.HandleFunc("GET /api/v1/apm/services/{name}/operations", s.handleApmServiceOperations)
	s.mux.HandleFunc("GET /api/v1/apm/services/{name}/calls", s.handleServiceCalls)
	s.mux.HandleFunc("GET /api/v1/apm/traces", s.handleTraces)
	s.mux.HandleFunc("POST /api/v1/apm/traces/facets", s.handleApmTracesFacets)
	s.mux.HandleFunc("GET /api/v1/apm/traces/{traceId}", s.handleTraceDetail)
	s.mux.HandleFunc("GET /api/v1/apm/traces/{traceId}/summary", s.handleApmTraceSummary)
	s.mux.HandleFunc("GET /api/v1/apm/traces/{traceId}/spans", s.handleApmTraceSpans)
	s.mux.HandleFunc("POST /api/v1/apm/traces/{traceId}/spans", s.handleApmTraceSpans)
	s.mux.HandleFunc("GET /api/v1/apm/traces/{traceId}/spans/{spanId}", s.handleApmTraceSpan)
	s.mux.HandleFunc("GET /api/v1/apm/traces/{traceId}/thread", s.handleApmTraceThread)
	s.mux.HandleFunc("GET /api/v1/apm/traces/{traceId}/highlights", s.handleApmTraceHighlights)
	s.mux.HandleFunc("GET /api/v1/apm/traces/{traceId}/evaluations", s.handleTraceEvals)
	s.mux.HandleFunc("GET /api/v1/apm/traces/{traceId}/baseline", s.handleTraceBaseline)
	s.mux.HandleFunc("GET /api/v1/apm/funnels", s.handleApmFunnelsList)
	s.mux.HandleFunc("POST /api/v1/apm/funnels", s.handleApmFunnelsCreate)
	s.mux.HandleFunc("GET /api/v1/apm/funnels/{funnelId}", s.handleApmFunnelGet)
	s.mux.HandleFunc("PUT /api/v1/apm/funnels/{funnelId}", s.handleApmFunnelUpdate)
	s.mux.HandleFunc("PUT /api/v1/apm/funnels/{funnelId}/steps", s.handleApmFunnelSteps)
	s.mux.HandleFunc("DELETE /api/v1/apm/funnels/{funnelId}", s.handleApmFunnelDelete)
	s.mux.HandleFunc("POST /api/v1/apm/funnels/{funnelId}/analytics/overview", s.handleApmFunnelAnalytics)
	s.mux.HandleFunc("POST /api/v1/apm/funnels/{funnelId}/analytics/validate", s.handleApmFunnelValidate)
	s.mux.HandleFunc("POST /api/v1/apm/service-map/query", s.handleApmServiceMapQuery)
	s.mux.HandleFunc("POST /api/v1/apm/exceptions/list", s.handleApmExceptionsList)
	s.mux.HandleFunc("POST /api/v1/apm/exceptions/count", s.handleApmExceptionsCount)
	s.mux.HandleFunc("GET /api/v1/apm/exceptions/groups/{groupId}", s.handleApmExceptionGroup)
	s.mux.HandleFunc("GET /api/v1/apm/exceptions/events/{errorId}", s.handleApmExceptionEvent)
	s.mux.HandleFunc("GET /api/v1/apm/exceptions/events/{errorId}/neighbors", s.handleApmExceptionNeighbors)
	s.mux.HandleFunc("GET /api/v1/series", s.handleSeries)
	s.mux.HandleFunc("GET /api/v1/breakdown", s.handleBreakdown)
	s.mux.HandleFunc("GET /api/v1/facets", s.handleFacets)
	s.mux.HandleFunc("GET /api/v1/analytics", s.handleAnalytics)
	s.mux.HandleFunc("GET /api/v1/analyze", s.handleAnalyze)
	s.mux.HandleFunc("GET /api/v1/errors/top", s.handleTopErrors)
	s.mux.HandleFunc("GET /api/v1/hotspots", s.handleHotspots)
	s.mux.HandleFunc("GET /api/v1/rootcause", s.handleRootCause)
	s.mux.HandleFunc("GET /api/v1/slo", s.handleSLO)
	s.mux.HandleFunc("GET /api/v1/slos", s.handleSLOs)
	s.mux.HandleFunc("POST /api/v1/slos", s.handleSLOs)
	s.mux.HandleFunc("DELETE /api/v1/slos", s.handleSLOs)
	s.mux.HandleFunc("GET /api/v1/alert-rules", s.handleAlertRules)
	s.mux.HandleFunc("POST /api/v1/alert-rules", s.handleAlertRules)
	s.mux.HandleFunc("DELETE /api/v1/alert-rules/{id}", s.handleAlertRuleByID)
	s.mux.HandleFunc("GET /api/v1/alert-rules/{id}/simulate", s.handleAlertSimulate)
	s.mux.HandleFunc("GET /api/v1/alerts", s.handleAlerts)
	s.mux.HandleFunc("POST /api/v1/alerts/eval", s.handleAlertEval)
	s.mux.HandleFunc("POST /api/v1/alerts/{id}/{action}", s.handleAlertAction)
	s.mux.HandleFunc("GET /api/v1/webhook", s.handleWebhookConfig)
	s.mux.HandleFunc("POST /api/v1/webhook", s.handleWebhookConfig)
	s.mux.HandleFunc("POST /api/v1/webhook/test", s.handleWebhookTest)
	s.mux.HandleFunc("GET /api/v1/alert-deliveries", s.handleAlertDeliveries)
	s.mux.HandleFunc("POST /api/v1/alert-deliveries/{id}/resend", s.handleDeliveryResend)
	s.mux.HandleFunc("GET /api/v1/alert-channels", s.handleChannels)
	s.mux.HandleFunc("POST /api/v1/alert-channels", s.handleChannels)
	s.mux.HandleFunc("DELETE /api/v1/alert-channels/{id}", s.handleChannelByID)
	s.mux.HandleFunc("POST /api/v1/alert-channels/{id}/test", s.handleChannelByID)
	s.mux.HandleFunc("GET /api/v1/silences", s.handleSilences)
	s.mux.HandleFunc("POST /api/v1/silences", s.handleSilences)
	s.mux.HandleFunc("DELETE /api/v1/silences/{id}", s.handleSilenceByID)
	s.mux.HandleFunc("GET /api/v1/export/traces.csv", s.handleExport)
	s.mux.HandleFunc("GET /api/v1/export/sessions.csv", s.handleExportSessions)
	s.mux.HandleFunc("GET /api/v1/export/models.csv", s.handleExportModels)
	s.mux.HandleFunc("GET /api/v1/sessions", s.handleSessions)
	s.mux.HandleFunc("GET /api/v1/sessions/{id}", s.handleSessionDetail)
	s.mux.HandleFunc("GET /api/v1/problems", s.handleProblems)
	s.mux.HandleFunc("GET /api/v1/problems/{id}", s.handleProblemDetail)
	s.mux.HandleFunc("GET /api/v1/alerts/{id}/context", s.handleAlertContext)
	s.mux.HandleFunc("POST /api/v1/problems/{id}/ack", s.handleAckProblem)
	s.mux.HandleFunc("POST /api/v1/problems/{id}/comments", s.handleCommentProblem)
	s.mux.HandleFunc("POST /api/v1/problems/{id}/close", s.handleCloseProblem)
	s.mux.HandleFunc("POST /api/v1/problems/{id}/ignore", s.handleIgnoreProblem)
	s.mux.HandleFunc("POST /api/v1/problems/{id}/assign", s.handleAssignProblem)

	// platform
	s.dashboardRoutes()
	s.savedViewRoutes()
	s.mux.HandleFunc("GET /api/v1/platform/pipeline", s.handlePipeline)
	s.mux.HandleFunc("GET /api/v1/platform/storage", s.handleStorage)
	s.mux.HandleFunc("GET /api/v1/platform/cost", s.handleCostBreakdown)
	s.mux.HandleFunc("GET /api/v1/platform/catalog", s.handleCatalog)
	s.mux.HandleFunc("GET /api/v1/platform/audit", s.handleAudit)
	s.mux.HandleFunc("GET /api/v1/platform/self-cost", s.handleSelfCost)
	s.mux.HandleFunc("POST /api/v1/login", s.handleLogin)
	s.mux.HandleFunc("POST /api/v1/logout", s.handleLogout)
	s.mux.HandleFunc("GET /api/v1/keys", s.handleKeyInfo)
	// API Key 管理：列表 / 新建（明文只回一次）/ 删除
	s.mux.HandleFunc("GET /api/v1/api-keys", s.handleAPIKeys)
	s.mux.HandleFunc("POST /api/v1/api-keys", s.handleAPIKeys)
	s.mux.HandleFunc("DELETE /api/v1/api-keys/{id}", s.handleAPIKeys)

	// evaluation / prompt / experiment (read-only in this milestone)
	s.mux.HandleFunc("GET /api/v1/evaluators", s.handleEvaluators)
	s.mux.HandleFunc("GET /api/v1/evaluations", s.handleEvaluationsPage)
	s.mux.HandleFunc("GET /api/v1/evaluator-configs", s.handleEvaluatorConfigs)
	s.mux.HandleFunc("POST /api/v1/evaluator-configs", s.handleEvaluatorConfigs)
	s.mux.HandleFunc("POST /api/v1/evaluations/run", s.handleEvalRun)
	// Route lost during the source recovery: the handler existed but was never
	// registered, so 「与健康链路对比」 returned 404.
	s.mux.HandleFunc("GET /api/v1/prompts", s.handlePrompts)
	// AI assistant (explain / investigate / copilot)
	s.mux.HandleFunc("GET /api/v1/ai/meta", s.handleAIMeta)
	s.mux.HandleFunc("GET /api/v1/ai/status", s.handleAIStatus)
	s.mux.HandleFunc("GET /api/v1/ai/chat", s.handleAIChat)
	s.mux.HandleFunc("GET /api/v1/ai/investigations", s.handleAIInvestigations)
	s.mux.HandleFunc("GET /api/v1/ai/investigations/{id}", s.handleAIInvestigation)
	// Control plane: prompts / datasets / experiments
	s.mux.HandleFunc("POST /api/v1/prompts", s.handlePrompts)
	s.mux.HandleFunc("DELETE /api/v1/prompts/{name}/{version}", s.handlePromptDelete)
	s.mux.HandleFunc("GET /api/v1/datasets", s.handleDatasets)
	s.mux.HandleFunc("POST /api/v1/datasets", s.handleDatasets)
	s.mux.HandleFunc("GET /api/v1/datasets/{id}", s.handleDatasetByID)
	s.mux.HandleFunc("DELETE /api/v1/datasets/{id}", s.handleDatasetByID)
	// 数据集 CSV 导入：没有导入入口时数据集只能从已有链路冻出来
	s.mux.HandleFunc("POST /api/v1/datasets/{id}/items/import", s.handleDatasetItemsImport)
	s.mux.HandleFunc("POST /api/v1/experiments", s.handleExperiments)
	s.mux.HandleFunc("GET /api/v1/experiments/{id}", s.handleExperimentByID)
	s.mux.HandleFunc("GET /api/v1/evaluations/scores", s.handleEvalScores)
	// 标注队列：入队 / 列表 / 判定（人工复核结论回写）
	s.mux.HandleFunc("GET /api/v1/agents", s.handleAgents)
	s.mux.HandleFunc("GET /api/v1/namespaces", s.handleNamespaces)
	s.mux.HandleFunc("GET /api/v1/service-namespaces", s.handleServiceNamespaces)
	s.mux.HandleFunc("POST /api/v1/service-namespaces", s.handleServiceNamespaces)
	// P0-1 评估模板（仅 LLM-as-judge）
	// 人工纠错（Langfuse Corrections 等价）
	s.mux.HandleFunc("GET /api/v1/corrections", s.handleCorrections)
	s.mux.HandleFunc("POST /api/v1/corrections", s.handleCorrections)
	s.mux.HandleFunc("DELETE /api/v1/corrections", s.handleCorrections)
	// 受保护 Prompt labels（P2）
	s.mux.HandleFunc("GET /api/v1/prompt-protected-labels", s.handlePromptProtectedLabels)
	s.mux.HandleFunc("POST /api/v1/prompt-protected-labels", s.handlePromptProtectedLabels)
	s.mux.HandleFunc("GET /api/v1/eval-templates", s.handleEvalTemplates)
	s.mux.HandleFunc("POST /api/v1/eval-templates", s.handleEvalTemplates)
	s.mux.HandleFunc("POST /api/v1/eval-templates/test", s.handleEvalTemplateTest)
	s.mux.HandleFunc("DELETE /api/v1/eval-templates/{id}", s.handleEvalTemplateByID)
	// P0-3 数据集条目
	s.mux.HandleFunc("GET /api/v1/datasets/{id}/items", s.handleDatasetItems)
	s.mux.HandleFunc("POST /api/v1/datasets/{id}/items", s.handleDatasetItems)
	s.mux.HandleFunc("PATCH /api/v1/datasets/{id}/items/{itemId}", s.handleDatasetItemByID)
	s.mux.HandleFunc("POST /api/v1/datasets/{id}/items/{itemId}/run", s.handleDatasetItemRun)
	s.mux.HandleFunc("DELETE /api/v1/datasets/{id}/items/{itemId}", s.handleDatasetItemByID)
	s.mux.HandleFunc("GET /api/v1/scores", s.handleManualScores)
	s.mux.HandleFunc("POST /api/v1/scores", s.handleManualScores)
	s.mux.HandleFunc("DELETE /api/v1/scores", s.handleManualScores)
	s.mux.HandleFunc("GET /api/v1/monitors", s.handleMonitors)
	s.mux.HandleFunc("POST /api/v1/monitors", s.handleMonitors)
	s.mux.HandleFunc("DELETE /api/v1/monitors", s.handleMonitors)
	s.mux.HandleFunc("POST /api/v1/monitors/{id}/run", s.handleMonitorRun)
	s.mux.HandleFunc("POST /api/v1/playground/run", s.handlePlaygroundRun)
	s.mux.HandleFunc("POST /api/v1/batch", s.handleBatch)
	s.mux.HandleFunc("GET /api/v1/batch/{id}", s.handleBatchJob)
	s.mux.HandleFunc("GET /api/v1/batch/{id}/download", s.handleBatchDownload)
	// 自动化（E2，仅 webhook）：新建告警 → webhook；告警历史（E4）
	s.mux.HandleFunc("GET /api/v1/automations", s.handleAutomations)
	s.mux.HandleFunc("POST /api/v1/automations", s.handleAutomations)
	s.mux.HandleFunc("POST /api/v1/automations/{id}/test", s.handleAutomationTest)
	s.mux.HandleFunc("GET /api/v1/alert-history", s.handleAlertHistory)
	s.mux.HandleFunc("GET /api/v1/alert-history/{id}", s.handleAlertHistoryByID)
	// 标签（B2）与数据集 CSV（D3）
	s.mux.HandleFunc("GET /api/v1/tags", s.handleTags)
	s.mux.HandleFunc("POST /api/v1/tags", s.handleTags)
	s.mux.HandleFunc("DELETE /api/v1/tags", s.handleTags)
	s.mux.HandleFunc("GET /api/v1/tags/top", s.handleTagsTop)
	// 文件夹（B3）与 Prompt 依赖（C2）
	s.mux.HandleFunc("GET /api/v1/folders", s.handleFolders)
	s.mux.HandleFunc("POST /api/v1/folders", s.handleFolders)
	s.mux.HandleFunc("POST /api/v1/folders/assign", s.handleFolderAssign)
	s.mux.HandleFunc("GET /api/v1/prompts/{name}/{version}/deps", s.handlePromptDeps)
	s.mux.HandleFunc("GET /api/v1/datasets/{id}/export", s.handleDatasetExport)
	s.mux.HandleFunc("POST /api/v1/datasets/{id}/import", s.handleDatasetImport)
	s.mux.HandleFunc("POST /api/v1/playground/compare", s.handlePlaygroundCompare)
	s.mux.HandleFunc("GET /api/v1/playground/presets", s.handlePlaygroundPresets)
	s.mux.HandleFunc("POST /api/v1/playground/presets", s.handlePlaygroundPresets)
	s.mux.HandleFunc("GET /api/v1/comments", s.handleComments)
	s.mux.HandleFunc("POST /api/v1/comments", s.handleComments)
	s.mux.HandleFunc("DELETE /api/v1/comments", s.handleComments)
	s.mux.HandleFunc("PUT /api/v1/comments", s.handleComments)
	s.mux.HandleFunc("GET /api/v1/annotations", s.handleAnnotations)
	s.mux.HandleFunc("POST /api/v1/annotations", s.handleAnnotations)
	s.mux.HandleFunc("POST /api/v1/annotations/batch", s.handleAnnotationsBatch)
	s.mux.HandleFunc("POST /api/v1/annotations/{id}/decide", s.handleAnnotationDecide)
	// 评估趋势（按评估器分组）：/evaluations 里的 series 不能分组，且同毫秒评分只有 1 点
	s.mux.HandleFunc("GET /api/v1/evaluations/series", s.handleEvalSeries)
	s.mux.HandleFunc("POST /api/v1/platform/rollup/verify", s.handleRollupVerify)

	// 运行时编辑（持久化在控制面）：价格表 / AI 配置 / 话题规则 / PII 规则
	s.mux.HandleFunc("GET /api/v1/prices", s.handlePrices)
	s.mux.HandleFunc("POST /api/v1/prices", s.handlePrices)
	s.mux.HandleFunc("GET /api/v1/ai/config", s.handleAIConfig)
	s.mux.HandleFunc("POST /api/v1/ai/config", s.handleAIConfig)
	s.mux.HandleFunc("POST /api/v1/ai/test", s.handleAITest)
	s.mux.HandleFunc("GET /api/v1/pii-rules", s.handlePIIRules)
	s.mux.HandleFunc("POST /api/v1/pii-rules", s.handlePIIRules)
	// 属性映射：用户自定义「属性 → 平台统一字段」，并支持拿一条 span 的属性试映射。
	// 评分维度（Score Config）：评估器与人工评分复用的评分定义
	s.mux.HandleFunc("GET /api/v1/score-configs", s.handleScoreConfigs)
	s.mux.HandleFunc("POST /api/v1/score-configs", s.handleScoreConfigs)

	s.mux.HandleFunc("GET /api/v1/experiments", s.handleExperiments)
	// 实验对比（最多 4 个）：字面路径比 /experiments/{id} 更具体，ServeMux 会优先匹配。
	s.mux.HandleFunc("GET /api/v1/experiments/compare", s.handleExperimentsCompare)

	// 统一查询入口（融合体契约）：logs 与 metrics 已接入；traces 仍走各自分页接口，
	// 明确返回 501，不给看起来成功的空结果。
	s.mux.HandleFunc("POST /api/v1/query", s.handleQuery)
	// 多字段分类统计（facets 侧栏）：一次请求拿全部字段的取值+条数，
	// 否则 5 个字段就是 5 次往返。GET /api/v1/facets 是旧的单字段分面，两者不冲突。
	s.mux.HandleFunc("POST /api/v1/facets", s.handleFacetsMulti)
	// 指标目录：只读，数据来自公司已有采集系统（Prometheus 协议），本平台不接入不存储。
	s.mux.HandleFunc("GET /api/v1/metrics/catalog", s.handleMetricsCatalog)
	s.mux.HandleFunc("GET /api/v1/metrics/{name}/metadata", s.handleMetricMetadata)
	s.metricExtraRoutes()
	// 基础设施四页的只读聚合端点（主机/容器/数据库/中间件）：数据来自公司采集系统的
	// Prometheus 协议，本平台不接入不存储；未配置时统一 503 并说明原因。
	s.infraComponentRoutes()
	// 服务详情：Apdex/p50/p90/p99（SigNoz Service Overview 口径）+ 外部/数据库调用聚合。
	s.mux.HandleFunc("GET /api/v1/logs/fields", s.handleLogFields)
	s.mux.HandleFunc("GET /api/v1/logs/{id}/context", s.handleLogContext)

	// UI
	s.mountUI()
}

func (s *Server) mountUI() {
	var root fs.FS
	if s.cfg.HTTP.StaticDir != "" {
		root = os.DirFS(s.cfg.HTTP.StaticDir)
	} else {
		sub, err := fs.Sub(webassets.FS, "ui")
		if err != nil {
			log.Printf("embedded UI unavailable: %v", err)
			return
		}
		root = sub
	}
	fileServer := http.FileServer(http.FS(root))
	s.mux.HandleFunc("GET /", func(w http.ResponseWriter, r *http.Request) {
		// The SPA shell must never be cached: a stale shell paired with new JS
		// (or vice versa) shows up as a blank page. Assets revalidate instead.
		if r.URL.Path == "/" || strings.HasSuffix(r.URL.Path, ".html") {
			w.Header().Set("Cache-Control", "no-store, must-revalidate")
		} else {
			w.Header().Set("Cache-Control", "no-cache, must-revalidate")
		}
		if r.URL.Path == "/" {
			// Serve index.html directly: http.FileServer would 301 to "./"
			// which breaks the SPA entry point.
			data, err := fs.ReadFile(root, "index.html")
			if err != nil {
				http.Error(w, "ui not found", http.StatusNotFound)
				return
			}
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write(data)
			return
		}
		if s.cfg.HTTP.DevReloadAssets {
			w.Header().Set("Cache-Control", "no-store")
		}
		fileServer.ServeHTTP(w, r)
	})
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

func writeJSON(w http.ResponseWriter, code int, v any) {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(v); err != nil {
		// Never return an empty 200: encode first, then commit the status.
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.WriteHeader(http.StatusInternalServerError)
		_, _ = w.Write([]byte(`{"error":"encode response: ` + err.Error() + `"}` + "\n"))
		return
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(code)
	_, _ = w.Write(buf.Bytes())
}

func writeErr(w http.ResponseWriter, code int, msg string) {
	writeJSON(w, code, map[string]any{"error": msg})
}

func parseRange(r *http.Request) (int64, int64, error) {
	// Relative windows are snapped to the minute. "from=3h" used to mean
	// now-3h at the instant of each request, so two pages loaded a second apart
	// disagreed on the count (52,747 vs 52,539) even though both were right.
	// An explicit from/to epoch is left alone: that is a drill-down to an exact window.
	baseNow := time.Now().Truncate(time.Minute).Add(time.Minute)
	toStr, fromStr := r.URL.Query().Get("to"), r.URL.Query().Get("from")
	to := baseNow.UnixMilli()
	if toStr != "" {
		if v, err := strconv.ParseInt(toStr, 10, 64); err == nil {
			to = v
		} else if t, err := time.Parse(time.RFC3339, toStr); err == nil {
			to = t.UnixMilli()
		} else if d, ok := parseWindow(toStr); ok {
			// to=1d means one day ago; from=30d&to=1d is a 30-day window ending one day ago.
			to = baseNow.UnixMilli() - d
		} else {
			return 0, 0, fmt.Errorf("to 无法解析：%q（支持 epoch 毫秒、RFC3339 或 1h/30m/1d/1w）", toStr)
		}
	}
	from := to - 3600_000
	if fromStr != "" {
		if v, err := strconv.ParseInt(fromStr, 10, 64); err == nil {
			from = v
		} else if d, ok := parseWindow(fromStr); ok {
			from = to - d
		} else if t, err := time.Parse(time.RFC3339, fromStr); err == nil {
			from = t.UnixMilli()
		} else {
			return 0, 0, fmt.Errorf("from 无法解析：%q（支持 epoch 毫秒、RFC3339 或 1h/30m/1d/1w）", fromStr)
		}
	}
	// 显式 from/to 对齐到整分钟：rollup 是 1 分钟桶，窗口带秒时
	// “明细 5 条 / 分组 4 条”会打脸（边界那一桶被截掉一半）。
	// 向上取整结束时间，保证用户选的最后一秒一定被包含。
	if fromStr != "" || toStr != "" {
		from = from / 60_000 * 60_000
		if to%60_000 != 0 {
			to = to/60_000*60_000 + 60_000
		}
	}
	if from >= to {
		return 0, 0, fmt.Errorf("时间窗非法：to 必须大于 from（from/to 支持 epoch 毫秒、RFC3339 或 1h/30m/1d/1w）")
	}
	// 90 天护栏：/query 早就有，GET 路径一直没执行（文档里写了但代码没做）。
	// 后果是 `from=999d` 会真的去扫三年数据 —— 3.5GB 机器上直接 OOM。
	if maxSpan := int64(90 * 24 * 3600_000); to-from > maxSpan {
		days := float64(to-from) / float64(24*3600_000)
		return 0, 0, fmt.Errorf("时间窗最多 90 天（当前 %.1f 天）；请缩小 from/to 或分段查询", days)
	}
	return from, to, nil
}

// parseWindow accepts Go durations plus the d/w suffixes the UI presets use.
// time.ParseDuration rejects "7d", and the old code then silently kept the
// default one-hour window — the 7d/30d buttons showed 1h of data.
func parseWindow(s string) (int64, bool) {
	s = strings.TrimSpace(s)
	if s == "" {
		return 0, false
	}
	if n := len(s); n > 1 {
		unit := s[n-1]
		if unit == 'd' || unit == 'w' {
			if v, err := strconv.ParseFloat(s[:n-1], 64); err == nil {
				ms := v * 24 * 3600_000
				if unit == 'w' {
					ms *= 7
				}
				return int64(ms), true
			}
		}
	}
	if d, err := time.ParseDuration(s); err == nil {
		return d.Milliseconds(), true
	}
	return 0, false
}

func (s *Server) filter(r *http.Request) (store.Filter, error) {
	from, to, err := parseRange(r)
	if err != nil {
		return store.Filter{}, err
	}
	q := r.URL.Query().Get("query")
	if err := checkTraceFilterFields(q); err != nil {
		return store.Filter{}, err
	}
	f, err := query.Parse(q, store.Filter{FromMs: from, ToMs: to})
	if err != nil {
		return f, err
	}
	if r.URL.Query().Has("app") || r.URL.Query().Has("ml_app") {
		return f, fmt.Errorf("app 过滤已移除，请使用 service")
	}
	// Perspective scoping: dev users only see their own team unless admin.
	if p := userOf(r); p.Role == "dev" {
		if team := r.URL.Query().Get("team"); team != "" {
			f.Team = team
		}
	}
	if v := r.URL.Query().Get("tenant"); v != "" {
		f.Tenant = v
	}
	// Only the LLM list asks for prompt/completion excerpts (2 correlated
	// subqueries per row); everything else stays on the cheap path.
	f.Preview = r.URL.Query().Get("preview") == "1"
	f.Cursor = r.URL.Query().Get("cursor")
	// 字段-值查询（页面上的「选择查询字段 + 输入查询值」）：
	// ?field=status&value=error 等价于 query 里的 status:error。
	// 只支持精确匹配；模糊匹配走 q（会话）或 DSL 的 CONTAINS。
	// 注意：/breakdown 用 ?field= 表示分组维度，所以只有同时给了 value 才当作字段过滤，
	// 否则会把 ?field=model 误判成缺 value 并 400。
	if fld := strings.TrimSpace(r.URL.Query().Get("field")); fld != "" && r.URL.Query().Get("value") != "" {
		val := r.URL.Query().Get("value")
		if op := strings.ToLower(strings.TrimSpace(r.URL.Query().Get("op"))); op != "" && op != "eq" {
			return f, fmt.Errorf("op 只支持 eq（精确匹配）；模糊匹配请用 q 或 query 的 contains")
		}
		switch strings.ToLower(fld) {
		case "service":
			f.Service = val
		case "agent":
			f.Agent = val
		case "model":
			f.Model = val
		case "kind":
			f.Kind = val
		case "status":
			f.Status = val
		case "env":
			f.Env = val
		case "namespace":
			f.Namespace = val
		case "user":
			f.UserID = val
		case "session":
			f.Session = val
		case "trace":
			f.TraceID = val
		case "tool":
			f.Tool = val
		default:
			return f, fmt.Errorf("field=%s 不支持（可选 service/agent/model/kind/status/env/namespace/user/session/trace/tool）", fld)
		}
	}
	// Convenience params so scripts/clients don't have to build query strings.
	for _, kv := range []struct {
		name string
		dst  *string
	}{
		{"service", &f.Service}, {"tool", &f.Tool}, {"model", &f.Model},
		{"kind", &f.Kind}, {"status", &f.Status}, {"agent", &f.Agent}, {"env", &f.Env},
		{"namespace", &f.Namespace},
	} {
		if v := r.URL.Query().Get(kv.name); v != "" {
			*kv.dst = v
		}
	}
	// Explicit trace set (topic / dataset drill-down). Capped so a hostile URL
	// cannot build a million-term IN clause.
	if v := r.URL.Query().Get("trace_ids"); v != "" {
		for _, id := range strings.Split(v, ",") {
			if id = strings.TrimSpace(id); id != "" && len(f.TraceIDs) < 500 {
				f.TraceIDs = append(f.TraceIDs, id)
			}
		}
	}
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			// 上限 500，与 /query 的 rows 一致：之前 limit=100000 会被原样回显，
			// 前端以为拿到了 10 万条，实际 store 里又被 Normalize 降到 50 —— 两边对不上。
			if n > 500 {
				n = 500
			}
			if n < 1 {
				n = 1
			}
			f.Limit = n
		}
	}
	if v := r.URL.Query().Get("offset"); v != "" {
		if n, err := strconv.Atoi(v); err == nil {
			f.Offset = n
		}
	}
	if v := r.URL.Query().Get("order"); v != "" {
		f.OrderBy = v
	}
	if v := r.URL.Query().Get("desc"); v != "" {
		f.Desc = v != "0"
		f.DescSet = true
	}

	if r.URL.Query().Get("raw") == "1" {
		f.ForceRaw = true // bypass rollups (used by E2E consistency checks)
	}
	return f, nil
}

func stepFor(from, to int64) int64 {
	d := to - from
	switch {
	case d <= 15*60_000:
		return 60_000
	case d <= 2*3600_000:
		return 60_000
	case d <= 12*3600_000:
		return 5 * 60_000
	case d <= 3*86400_000:
		return 30 * 60_000
	default:
		return 3600_000
	}
}
