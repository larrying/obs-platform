// Package logstore 是外部日志系统（obs-v1 方言）的 HTTP 适配器。
//
// 为什么需要它：日志页此前只有确定性夹具（logs.Fixture），内部日志系统的真数据
// 一条也读不到。obs-v1 是给内部日志服务定的契约（GET /v1/logs、
// /v1/logs/aggregate、/v1/logs/fields、/v1/logs/{id}/context、/health），
// 本包把 logs.Query 翻译成 HTTP 请求、把响应翻译回 logs.Record / logs.Row，
// 于是列表、分面、上下文、导出全部零改动就能查到真数据。
//
// 错误映射（改页面行为之前先看这里）：
//
//	上游 400        → *logs.FilterError         上层回 400（过滤字段/时间窗不被接受）
//	上游 401 / 403  → 普通 error「日志源鉴权失败，检查 OBS_LOG_TOKEN」
//	上游 429        → 先按 Retry-After 重试一次（仅 GET）；仍是 429 则 error 带 retry_after
//	超时 / 连不上   → 普通 error「日志源不可达（endpoint=…）」
//	其余 4xx / 5xx  → 普通 error「日志源返回 HTTP N：…」
//
// 任何非 2xx 都不返回空列表：空列表的含义是"这个时间窗内没有日志"，
// 源不可用时页面必须报错，否则用户会把"日志系统挂了"读成"这段时间没有日志"。
package logstore

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/logs"
)

// dialect 是本适配器实现的方言名，出现在启动日志里。
const dialect = "obs-v1"

const (
	defaultTimeout = 6 * time.Second
	defaultPageMax = 1000
	// probeTimeout 是启动探测的预算：上游不可达时不能把 obs 的启动拖过 3s
	// （日志系统升级期间整个平台还是得起来，探测失败只是日志说清楚）。
	probeTimeout = 3 * time.Second
	// maxBodyBytes 是单个响应的读取上限：一页日志在大字段下可以很大，但必须有天花板。
	maxBodyBytes = 32 << 20
	// maxRetryWait 是 429 重试前的最长等待：一次页面加载会并发多个请求，
	// 等太久只会撞上 API 层 25s 超时，不如让用户看到"被限流了"。
	maxRetryWait = 2 * time.Second
)

// Config 是 obs-v1 日志源的连接参数。
type Config struct {
	// API 是基地址，例：http://logs.internal:8080（可带路径前缀，尾斜杠会被去掉）。
	API string
	// Token 非空时用 Authorization: Bearer（只从配置/环境变量来，不进日志、不进数据库）。
	Token string
	// Timeout 是单次 HTTP 请求超时，0 = 6s。
	Timeout time.Duration
	// PageMax 是单页条数上限，0 = 1000。调用方要的 Limit 超过它会被夹到它：
	// 上游按 limit 预分配，一个 limit=100000 的上下文反查能把对方打爆，更多数据靠游标翻页。
	PageMax int
}

// Store 实现 logs.Source + logs.CursorSource + logs.FieldAggregator。
type Store struct {
	base    string
	token   string
	pageMax int
	http    *http.Client

	probeOK     bool
	probeDetail string
}

// 三个接口必须同时成立：页面靠 CursorSource 翻页、靠 FieldAggregator 一次算分面。
var (
	_ logs.Source          = (*Store)(nil)
	_ logs.CursorSource    = (*Store)(nil)
	_ logs.FieldAggregator = (*Store)(nil)
)

// New 构造适配器并做一次启动探测。
//
// 只对"配置本身不能用"返回错误（未配 API / 地址非法）——那是部署问题，调用方应
// 退回 EmptySource 并在启动日志里说明。上游此刻不可达不算构造失败：探测结果记在
// 字段里由 Probe() 暴露，源恢复后无需重启进程。
func New(cfg Config) (*Store, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.API), "/")
	if base == "" {
		return nil, errors.New("日志源未配置：设置 OBS_LOG_API（例：http://logs.internal:8080）")
	}
	if u, err := url.Parse(base); err != nil || u.Scheme == "" || u.Host == "" {
		return nil, fmt.Errorf("日志源地址非法（OBS_LOG_API=%q）：需要 http(s)://host[:port]", cfg.API)
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = defaultTimeout
	}
	pageMax := cfg.PageMax
	if pageMax <= 0 {
		pageMax = defaultPageMax
	}
	s := &Store{
		base:    base,
		token:   strings.TrimSpace(cfg.Token),
		pageMax: pageMax,
		http:    &http.Client{Timeout: timeout},
	}
	ctx, cancel := context.WithTimeout(context.Background(), min(timeout, probeTimeout))
	defer cancel()
	s.probeOK, s.probeDetail = s.probe(ctx)
	return s, nil
}

// Probe 返回启动探测结果。ok=false 时 detail 是原因（中文，可直接进日志）。
func (s *Store) Probe() (ok bool, detail string) { return s.probeOK, s.probeDetail }

// Describe 是启动日志里那一行的内容（dialect / endpoint / probe 一次给全）。
// 集中在这里生成，避免每个调用方各拼一份、漏掉 detail 后只看到 probe=fail。
func (s *Store) Describe() string {
	line := "dialect=" + dialect + " endpoint=" + s.base
	if s.probeOK {
		return line + " probe=ok"
	}
	return line + " probe=fail(" + s.probeDetail + ")"
}

// probe 调 /health，确认对端确实是 obs-v1 日志源。
func (s *Store) probe(ctx context.Context) (bool, string) {
	var h struct {
		OK bool `json:"ok"`
	}
	if err := s.do(ctx, "/health", nil, &h); err != nil {
		return false, err.Error()
	}
	if !h.OK {
		return false, "health 返回 ok=false"
	}
	return true, ""
}

// ---------------------------------------------------------------------------
// HTTP 传输与错误翻译
// ---------------------------------------------------------------------------

// upstreamError 保留上游状态码/错误体/Retry-After，由 translate 统一翻译成上层
// 能识别的错误（FilterError 等）。原始状态码必须留着：400 与 500 的处理完全不同。
type upstreamError struct {
	status     int
	retryAfter string
	msg        string
}

func (e *upstreamError) Error() string {
	return "日志源返回 HTTP " + strconv.Itoa(e.status) + "：" + e.msg
}

// retryDelay 解析 Retry-After（秒），上限 maxRetryWait。
func (e *upstreamError) retryDelay() time.Duration {
	n, err := strconv.Atoi(strings.TrimSpace(e.retryAfter))
	if err != nil || n <= 0 {
		return 0
	}
	if d := time.Duration(n) * time.Second; d < maxRetryWait {
		return d
	}
	return maxRetryWait
}

func (e *upstreamError) retryAfterText() string {
	if strings.TrimSpace(e.retryAfter) == "" {
		return "未提供"
	}
	return e.retryAfter + "s"
}

// unreachableError 表示请求根本没拿到响应（连不上、超时、被取消）。
type unreachableError struct {
	endpoint string
	err      error
}

func (e *unreachableError) Error() string { return e.err.Error() }
func (e *unreachableError) Unwrap() error { return e.err }

// do = get + 错误翻译。所有公开查询都走这里，保证映射只有一份实现。
func (s *Store) do(ctx context.Context, path string, query url.Values, out any) error {
	return s.translate(s.get(ctx, path, query, out))
}

// get 执行 GET，遇到 429 按 Retry-After 退避后**只重试一次**。
// 只重试 GET：本适配器的所有端点都是查询（幂等），重试不会重复写入。
func (s *Store) get(ctx context.Context, path string, query url.Values, out any) error {
	err := s.getOnce(ctx, path, query, out)
	var ue *upstreamError
	if !errors.As(err, &ue) || ue.status != http.StatusTooManyRequests {
		return err
	}
	if !sleepCtx(ctx, ue.retryDelay()) {
		return err
	}
	return s.getOnce(ctx, path, query, out)
}

func (s *Store) getOnce(ctx context.Context, path string, query url.Values, out any) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.base+path, nil)
	if err != nil {
		return fmt.Errorf("构造日志源请求失败：%w", err)
	}
	if len(query) > 0 {
		req.URL.RawQuery = query.Encode()
	}
	req.Header.Set("Accept", "application/json")
	if s.token != "" {
		req.Header.Set("Authorization", "Bearer "+s.token)
	}
	req.Header.Set("X-Obs-Request-Id", requestID(ctx))

	resp, err := s.http.Do(req)
	if err != nil {
		return &unreachableError{endpoint: s.base, err: err}
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxBodyBytes))
	if err != nil {
		return &unreachableError{endpoint: s.base, err: err}
	}
	if resp.StatusCode >= 400 {
		return &upstreamError{
			status:     resp.StatusCode,
			retryAfter: resp.Header.Get("Retry-After"),
			msg:        snippet(body),
		}
	}
	if out == nil {
		return nil
	}
	if err := json.Unmarshal(body, out); err != nil {
		// 200 但不是合法 JSON：当成上游故障，绝不能当成"没有数据"。
		return &upstreamError{status: http.StatusBadGateway, msg: "响应不是合法的 obs-v1 JSON：" + err.Error()}
	}
	return nil
}

// translate 把传输层错误翻译成上层认识的东西：400 → FilterError（页面就地报错），
// 鉴权/限流/不可达 → 明确的中文原因（而不是一个光秃秃的 "EOF"）。
func (s *Store) translate(err error) error {
	if err == nil {
		return nil
	}
	var ue *upstreamError
	if errors.As(err, &ue) {
		switch ue.status {
		case http.StatusBadRequest:
			return &logs.FilterError{Msg: "日志源拒绝了这个查询：" + ue.msg}
		case http.StatusUnauthorized, http.StatusForbidden:
			return fmt.Errorf("日志源鉴权失败，检查 OBS_LOG_TOKEN（HTTP %d）", ue.status)
		case http.StatusTooManyRequests:
			return fmt.Errorf("日志源限流（HTTP 429，retry_after=%s）", ue.retryAfterText())
		}
		return fmt.Errorf("日志源返回 HTTP %d：%s", ue.status, ue.msg)
	}
	var un *unreachableError
	if errors.As(err, &un) {
		return fmt.Errorf("日志源不可达（endpoint=%s）：%w", un.endpoint, un.err)
	}
	return err
}

// snippet 把上游错误体截断到 300 字节（多行/HTML 错误页直接进日志会刷屏）。
func snippet(b []byte) string {
	s := strings.TrimSpace(string(b))
	if s == "" {
		return "（空响应体）"
	}
	if len(s) > 300 {
		s = s[:300] + "…"
	}
	return s
}

func sleepCtx(ctx context.Context, d time.Duration) bool {
	if d <= 0 {
		return ctx.Err() == nil
	}
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}

// requestIDKey 是请求 ID 在 context 里的键。
type requestIDKey struct{}

// WithRequestID 把出站请求的 X-Obs-Request-Id 固定为 id。
// 排查"页面查不到日志"时，两边日志靠这个头对齐。
func WithRequestID(ctx context.Context, id string) context.Context {
	if id == "" {
		return ctx
	}
	return context.WithValue(ctx, requestIDKey{}, id)
}

// requestID 取 context 里的请求 ID，没有就生成一个（每跳都带，链路才连得上）。
func requestID(ctx context.Context) string {
	if id, ok := ctx.Value(requestIDKey{}).(string); ok && id != "" {
		return id
	}
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "obs-" + strconv.FormatInt(time.Now().UnixNano(), 36)
	}
	return "obs-" + hex.EncodeToString(b[:])
}
