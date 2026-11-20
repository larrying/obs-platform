package api

import (
	"bytes"
	"context"
	"io"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/obsplatform/obs/server/internal/config"
)

// ---------------------------------------------------------------------------
// 多环境门户（S3）
//
// 三个环境（dev/test/prod）各自独立部署、网络隔离，数据互不可见。
// 门户不做“WHERE env=?”过滤，而是把请求转发到对应实例 —— 混环境在结构上不可能。
// 只有一条例外：本实例自己的环境（env_name）走本地直连，避免自己代理自己。
// ---------------------------------------------------------------------------

type envState struct {
	mu    sync.RWMutex
	probe map[string]envProbe
}

type envProbe struct {
	Reachable bool  `json:"reachable"`
	LatencyMs int64 `json:"latency_ms"`
	AtMs      int64 `json:"at_ms"`
}

func (s *Server) envByName(name string) (config.EnvConfig, bool) {
	for _, e := range s.cfg.Envs {
		if e.Name == name {
			return e, true
		}
	}
	return config.EnvConfig{}, false
}

func (s *Server) localEnvLabel() string {
	if s.cfg.EnvLabel != "" {
		return s.cfg.EnvLabel
	}
	for _, e := range s.cfg.Envs {
		if e.Name == s.localEnvName() && e.Label != "" {
			return e.Label
		}
	}
	return s.localEnvName()
}

func (s *Server) localEnvName() string {
	if s.cfg.EnvName != "" {
		return s.cfg.EnvName
	}
	return "prod"
}

// GET /api/v1/envs — 门户可选环境清单 + 可达性（顶栏切换器用）
func (s *Server) handleEnvs(w http.ResponseWriter, r *http.Request) {
	local := s.localEnvName()
	out := make([]map[string]any, 0, len(s.cfg.Envs)+1)
	// 本实例永远在列表里（单机部署时就是唯一一项）
	out = append(out, map[string]any{
		"name": local, "label": s.localEnvLabel(), "base_url": "local", "local": true, "readonly": false,
		"reachable": true, "latency_ms": 0,
	})
	now := time.Now().UnixMilli()
	for _, e := range s.cfg.Envs {
		if e.Name == local {
			continue
		}
		p := s.probeEnv(r.Context(), e)
		label := e.Label
		if label == "" {
			label = e.Name
		}
		out = append(out, map[string]any{
			"name": e.Name, "label": label, "base_url": e.BaseURL, "local": false,
			"readonly": e.Readonly, "reachable": p.Reachable,
			"latency_ms": p.LatencyMs, "checked_at_ms": now,
		})
	}
	writeJSON(w, 200, map[string]any{"envs": out, "current": local})
}

// probeEnv 探测上游可达性（/healthz），结果缓存 15s，避免每次切环境都打一遍。
func (s *Server) probeEnv(ctx context.Context, e config.EnvConfig) envProbe {
	s.envState.mu.RLock()
	if p, ok := s.envState.probe[e.Name]; ok && time.Now().UnixMilli()-p.AtMs < 15_000 {
		s.envState.mu.RUnlock()
		return p
	}
	s.envState.mu.RUnlock()
	to := time.Duration(e.TimeoutMs) * time.Millisecond
	if to <= 0 {
		to = 2500 * time.Millisecond
	}
	cctx, cancel := context.WithTimeout(ctx, to)
	defer cancel()
	start := time.Now()
	req, err := http.NewRequestWithContext(cctx, http.MethodGet, strings.TrimRight(e.BaseURL, "/")+"/healthz", nil)
	ok := false
	if err == nil {
		if resp, err := (&http.Client{Timeout: to}).Do(req); err == nil {
			ok = resp.StatusCode == 200
			_, _ = io.Copy(io.Discard, resp.Body)
			resp.Body.Close()
		}
	}
	p := envProbe{Reachable: ok, LatencyMs: time.Since(start).Milliseconds(), AtMs: time.Now().UnixMilli()}
	s.envState.mu.Lock()
	if s.envState.probe == nil {
		s.envState.probe = map[string]envProbe{}
	}
	s.envState.probe[e.Name] = p
	s.envState.mu.Unlock()
	return p
}

// proxyToEnv 把请求转发到指定环境。query 里的 env 参数会剔除（上游不认识）。
func (s *Server) proxyToEnv(w http.ResponseWriter, r *http.Request, e config.EnvConfig) {
	to := time.Duration(e.TimeoutMs) * time.Millisecond
	if to <= 0 {
		to = 2500 * time.Millisecond
	}
	body, _ := io.ReadAll(io.LimitReader(r.Body, 32<<20))
	q := r.URL.Query()
	q.Del("env")
	target := strings.TrimRight(e.BaseURL, "/") + r.URL.Path
	if len(q) > 0 {
		target += "?" + q.Encode()
	}
	ctx, cancel := context.WithTimeout(r.Context(), to)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, r.Method, target, bytes.NewReader(body))
	if err != nil {
		writeErr(w, 502, "环境 "+e.Name+" 请求构造失败："+err.Error())
		return
	}
	for k, vs := range r.Header {
		if k == "Host" || k == "Connection" {
			continue
		}
		for _, v := range vs {
			req.Header.Add(k, v)
		}
	}
	token := e.Token
	if token == "" && e.TokenEnv != "" {
		token = getenv(e.TokenEnv)
	}
	if token != "" {
		req.Header.Set("X-Obs-Token", token)
	}
	req.Header.Set("X-Obs-Portal", s.localEnvName())
	resp, err := (&http.Client{Timeout: to}).Do(req)
	if err != nil {
		// 环境不可达时给可照做的错误（不要伪装成 500）
		writeErr(w, http.StatusServiceUnavailable,
			"环境 "+e.Name+" 不可达（"+e.BaseURL+"）："+err.Error())
		return
	}
	defer resp.Body.Close()
	for k, vs := range resp.Header {
		if strings.EqualFold(k, "Content-Length") || strings.EqualFold(k, "Transfer-Encoding") {
			continue
		}
		for _, v := range vs {
			w.Header().Add(k, v)
		}
	}
	w.Header().Set("X-Obs-Env", e.Name)
	w.WriteHeader(resp.StatusCode)
	_, _ = io.Copy(w, resp.Body)
}

func getenv(k string) string {
	return osGetenv(k)
}

// envRoute 在一次请求里决定“本地直连”还是“转发到某个环境”。
// 返回 handled=true 表示已经写完响应。
func (s *Server) envRoute(w http.ResponseWriter, r *http.Request) bool {
	name := r.URL.Query().Get("env")
	if name == "" || name == s.localEnvName() {
		return false
	}
	e, ok := s.envByName(name)
	if !ok {
		writeErr(w, 400, "未配置的环境："+name)
		return true
	}
	s.proxyToEnv(w, r, e)
	return true
}

// 供测试替换（避免在 envs.go 里直接耦合 os）
var osGetenv = os.Getenv

// envOf 返回这次请求真正作用的环境（审计用）。
func envOf(r *http.Request, local string) string {
	if v := r.URL.Query().Get("env"); v != "" {
		return v
	}
	return local
}
