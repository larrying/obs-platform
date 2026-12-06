package api

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/infra"
	"github.com/obsplatform/obs/server/internal/metrics"
)

// ---------------------------------------------------------------------------
// 基础设施只读聚合端点（主机 / 容器 / 数据库 / 中间件共四个页面、五个 URL）
// ---------------------------------------------------------------------------
//
//	GET /api/v1/infra/hosts?from=&to=
//	GET /api/v1/infra/hosts/{name}?from=&to=
//	GET /api/v1/infra/containers?from=&to=&namespace=&workload=
//	GET /api/v1/infra/db?from=&to=
//	GET /api/v1/infra/middleware?from=&to=
//
// 数据全部来自公司既有采集系统的 Prometheus 协议端点：本平台不接入、不存储这些
// 指标，这里只做"翻译 + 归并"（口径在 internal/infra 里，表达式旁边写了算法）。
// 数据源配置、鉴权、未配置时的 503 文案完全复用 /api/v1/query 那一套
// （newMetricsSourceFromEnv / writeMetricsErr），不另起一套配置。
//
// 时间窗用统一的 parseRange（支持 from=3h 相对窗口与显式毫秒时间戳），聚合取值
// 时刻是窗口右端 to。

const (
	// infraTimeout 是单个聚合请求在 ctx 上的截止时间。一个列表要跑十几个小查询，
	// 6s 足够；它比全局 25s 的中间件更紧，是因为这些页面是首屏：上游卡住时应该
	// 尽快给出 502，而不是让前端等满 25s 再显示错误。
	infraTimeout = 6 * time.Second
	// infraSource 固定 prometheus：本平台只有 Prometheus 协议这一种指标后端。
	infraSource = "prometheus"
)

// infraRoutes 注册基础设施的五个端点。api.go 的 routes() 里调用一次即可。
func (s *Server) infraRoutes() {
	s.mux.HandleFunc("GET /api/v1/infra/hosts", s.handleInfraHosts)
	s.mux.HandleFunc("GET /api/v1/infra/hosts/{name}", s.handleInfraHostDetail)
	s.mux.HandleFunc("GET /api/v1/infra/containers", s.handleInfraContainers)
	s.mux.HandleFunc("GET /api/v1/infra/db", s.handleInfraDB)
	s.mux.HandleFunc("GET /api/v1/infra/middleware", s.handleInfraMiddleware)
}

// 三个列表端点共用的外壳：source 固定 prometheus，total 与 len(rows) 一致
// （前端不需要自己数）。rows 永远是数组（没有数据时是 []，不是 null）。
type infraHostsResponse struct {
	Source string          `json:"source"`
	Total  int             `json:"total"`
	Rows   []infra.HostRow `json:"rows"`
}

type infraContainersResponse struct {
	Source string               `json:"source"`
	Total  int                  `json:"total"`
	Rows   []infra.ContainerRow `json:"rows"`
}

type infraServicesResponse struct {
	Source string             `json:"source"`
	Total  int                `json:"total"`
	Rows   []infra.ServiceRow `json:"rows"`
}

// infraCall 是一个聚合请求的公共前置结果。
type infraCall struct {
	client   *infra.Client
	ctx      context.Context
	cancel   context.CancelFunc
	from, to int64
}

// beginInfra 处理五个端点共同的准备工作：解析时间窗、构造指标源、在 ctx 上设超时。
// 任一步失败时响应已经写好，调用方直接 return（不要重复写响应）。
//
// 指标源一个请求只构造一次并复用给该请求的全部查询：每次查询都新建客户端会
// 各建一个 http.Client（每次重新建连），也是不必要的资源浪费。
func (s *Server) beginInfra(w http.ResponseWriter, r *http.Request) (*infraCall, bool) {
	from, to, err := parseRange(r)
	if err != nil {
		writeErr(w, http.StatusBadRequest,
			"时间范围不合法：to 必须大于 from（from 支持相对窗口，例如 from=3h）")
		return nil, false
	}
	src, err := newMetricsSourceFromEnv(s.cfg)
	if err != nil {
		// 未配置 → 503 + 与 /api/v1/query 一致的中文文案。
		writeMetricsErr(w, err)
		return nil, false
	}
	ctx, cancel := context.WithTimeout(r.Context(), infraTimeout)
	return &infraCall{client: infra.NewClient(src), ctx: ctx, cancel: cancel, from: from, to: to}, true
}

// writeInfraErr 把聚合查询的错误翻译成 HTTP 状态：未配置 → 503（复用统一文案），
// 其余上游故障 → 502。
//
// 不复用 writeMetricsErr 的 400 分支：这里的 PromQL 是本平台自己写的固定表达式，
// 用户没有表达式可改，上游返回 bad_data 只可能是指标/上游的问题，报 400 会把用户
// 引到错误的方向（页面会提示"表达式写错了"，而用户根本没写表达式）。
func writeInfraErr(w http.ResponseWriter, prefix string, err error) {
	if metrics.IsUnavailable(err) {
		writeMetricsErr(w, err)
		return
	}
	writeErr(w, http.StatusBadGateway, prefix+"："+err.Error())
}

// GET /api/v1/infra/hosts
func (s *Server) handleInfraHosts(w http.ResponseWriter, r *http.Request) {
	call, ok := s.beginInfra(w, r)
	if !ok {
		return
	}
	defer call.cancel()
	rows, err := call.client.Hosts(call.ctx, call.to)
	if err != nil {
		writeInfraErr(w, "主机聚合失败", err)
		return
	}
	writeJSON(w, http.StatusOK, infraHostsResponse{Source: infraSource, Total: len(rows), Rows: rows})
}

// GET /api/v1/infra/hosts/{name}
func (s *Server) handleInfraHostDetail(w http.ResponseWriter, r *http.Request) {
	name := r.PathValue("name")
	if !infra.ValidInstanceName(name) {
		writeErr(w, http.StatusBadRequest,
			"非法主机名："+name+"（只允许 [A-Za-z0-9._:-]，形如 10.0.0.1:9100）")
		return
	}
	call, ok := s.beginInfra(w, r)
	if !ok {
		return
	}
	defer call.cancel()
	// 折线分辨率沿用全站口径（stepFor）：详情页没有 step 入参，不能让前端自己算。
	detail, err := call.client.Host(call.ctx, name, call.from, call.to, stepFor(call.from, call.to))
	if err != nil {
		writeInfraErr(w, "主机详情查询失败", err)
		return
	}
	writeJSON(w, http.StatusOK, detail)
}

// GET /api/v1/infra/containers
func (s *Server) handleInfraContainers(w http.ResponseWriter, r *http.Request) {
	call, ok := s.beginInfra(w, r)
	if !ok {
		return
	}
	defer call.cancel()
	q := r.URL.Query()
	rows, err := call.client.Containers(call.ctx, call.to,
		strings.TrimSpace(q.Get("namespace")), strings.TrimSpace(q.Get("workload")))
	if err != nil {
		writeInfraErr(w, "容器聚合失败", err)
		return
	}
	writeJSON(w, http.StatusOK, infraContainersResponse{Source: infraSource, Total: len(rows), Rows: rows})
}

// GET /api/v1/infra/db
func (s *Server) handleInfraDB(w http.ResponseWriter, r *http.Request) {
	s.serveInfraServices(w, r, "数据库聚合失败", (*infra.Client).Database)
}

// GET /api/v1/infra/middleware
func (s *Server) handleInfraMiddleware(w http.ResponseWriter, r *http.Request) {
	s.serveInfraServices(w, r, "中间件聚合失败", (*infra.Client).Middleware)
}

// serveInfraServices 是两个服务列表端点的共同实现：它们的响应形状与错误处理完全
// 一样，差别只在引擎清单（方法值传进来）。
func (s *Server) serveInfraServices(w http.ResponseWriter, r *http.Request, prefix string,
	load func(*infra.Client, context.Context, int64) ([]infra.ServiceRow, error)) {
	call, ok := s.beginInfra(w, r)
	if !ok {
		return
	}
	defer call.cancel()
	rows, err := load(call.client, call.ctx, call.to)
	if err != nil {
		writeInfraErr(w, prefix, err)
		return
	}
	writeJSON(w, http.StatusOK, infraServicesResponse{Source: infraSource, Total: len(rows), Rows: rows})
}
