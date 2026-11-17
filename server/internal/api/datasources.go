package api

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// 数据源页：内部只对接 5 类。这里不做“集成市场”，每个数据源都必须能回答两个问题：
// 1) 现在通不通（真的发一次请求 / 真的读一次库，不是恒真的绿灯）
// 2) 原始数据长什么样（真的取样本，取不到就说取不到）

type dataSource struct {
	ID         string   `json:"id"`
	Name       string   `json:"name"`
	Kind       string   `json:"kind"`
	Proto      string   `json:"proto"`
	Endpoint   string   `json:"endpoint"`
	Configured bool     `json:"configured"`
	Builtin    bool     `json:"builtin"`
	EnvHint    string   `json:"env_hint"`
	Signals    []string `json:"signals"`
	Coverage   int      `json:"coverage"`
	LastSyncMs int64    `json:"last_sync_ms"`
	Note       string   `json:"note"`
	// LastTest 是最近一次“测试连接”的结果：页面刷新后仍然能看到上次的结论，
	// 而不是每次进页面都从零开始猜。
	LastTest *sourceTestResult `json:"last_test,omitempty"`
}

type sourceTestResult struct {
	ID        string `json:"id"`
	OK        bool   `json:"ok"`
	LatencyMs int64  `json:"latency_ms"`
	CheckedAt int64  `json:"checked_at"`
	Detail    string `json:"detail"`
	Hint      string `json:"hint,omitempty"`
}

// catalog 描述“有哪些数据源、各自的端点和环境变量”。端点为空即未配置。
func (s *Server) catalog() []dataSource {
	src := s.cfg.Sources
	out := []dataSource{
		{
			ID: "otel", Name: "OpenTelemetry", Kind: "链路",
			Proto:    "OTLP/HTTP :" + portOf(s.cfg.Ingest.OTLPAddr) + " · OTLP/gRPC :" + portOf(s.cfg.Ingest.GRPCAddr),
			Endpoint: "/v1/traces", Configured: true, Builtin: true,
			Signals:  []string{"spans", "span events", "resource attrs"},
			Coverage: 100, Note: "LLM 链路的主通道（gen_ai.* 语义约定）",
		},
		{
			ID: "prometheus", Name: "Prometheus", Kind: "指标",
			Proto: "HTTP / PromQL", Endpoint: src.PrometheusURL, Configured: src.PrometheusURL != "",
			EnvHint: "OBS_PROM_URL",
			Signals: []string{"node_*", "process_*", "http_*"},
			Note:    "中间件/数据库/主机三页的指标来源",
		},
		{
			ID: "skywalking", Name: "SkyWalking", Kind: "链路",
			Proto: "OAP GraphQL / OTLP 兼容", Endpoint: src.SkyWalkingURL, Configured: src.SkyWalkingURL != "",
			EnvHint: "OBS_SKYWALKING_URL",
			Signals: []string{"traces", "service map"},
			Note:    "存量 Java 服务走 SkyWalking，接入后合并进服务地图",
		},
		{
			ID: "doris", Name: "Doris", Kind: "日志",
			Proto: "MySQL 协议", Endpoint: src.DorisAddr, Configured: src.DorisAddr != "",
			EnvHint: "OBS_DORIS_ADDR",
			Signals: []string{"app logs", "access logs"},
			Note:    "高吞吐日志主库，按天分区",
		},
		{
			ID: "elasticsearch", Name: "Elasticsearch", Kind: "日志",
			Proto: "HTTP / _search", Endpoint: src.ElasticsearchURL, Configured: src.ElasticsearchURL != "",
			EnvHint: "OBS_ES_URL",
			Signals: []string{"app logs"},
			Note:    "存量索引，只读查询",
		},
	}
	for i := range out {
		if v, ok := s.srcTests.Load(out[i].ID); ok {
			r := v.(sourceTestResult)
			out[i].LastTest = &r
		}
	}
	// OTel 的“最近同步/覆盖率”来自真实入库数据，其余数据源在测试时才探测。
	if st, err := s.st.Overview(context.Background(), store.Filter{FromMs: time.Now().Add(-time.Hour).UnixMilli(), ToMs: time.Now().UnixMilli()}); err == nil {
		for i := range out {
			if out[i].ID == "otel" {
				out[i].LastSyncMs = time.Now().UnixMilli()
				if st.Traces == 0 {
					out[i].Coverage = 0
					out[i].LastSyncMs = 0
				}
			}
		}
	}
	return out
}

func portOf(addr string) string {
	if i := strings.LastIndex(addr, ":"); i >= 0 {
		return addr[i+1:]
	}
	return addr
}

func (s *Server) findSource(id string) (dataSource, bool) {
	for _, d := range s.catalog() {
		if d.ID == id {
			return d, true
		}
	}
	return dataSource{}, false
}

// handleDataSources 列出数据源及其实时状态。
func (s *Server) handleDataSources(w http.ResponseWriter, r *http.Request) {
	list := s.catalog()
	for i := range list {
		if list[i].ID == "otel" {
			// 有 span 才算真的通：没数据时不要给绿灯。
			if list[i].LastSyncMs > 0 {
				list[i].Coverage = 100
			}
		}
	}
	writeJSON(w, 200, map[string]any{"sources": list})
}

// handleDataSourceTest 真的去探一次：OTel 读自己的入库水位，其余发 HTTP/TCP。
func (s *Server) handleDataSourceTest(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	src, ok := s.findSource(id)
	if !ok {
		writeErr(w, 404, "unknown data source")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 5*time.Second)
	defer cancel()

	start := time.Now()
	res := sourceTestResult{ID: id, CheckedAt: time.Now().UnixMilli()}
	switch id {
	case "otel":
		f := store.Filter{FromMs: time.Now().Add(-15 * time.Minute).UnixMilli(), ToMs: time.Now().UnixMilli(), Limit: 1, Desc: true, DescSet: true}
		spans, total, err := s.st.ListSpans(ctx, f)
		res.LatencyMs = time.Since(start).Milliseconds()
		if err != nil {
			res.Detail = "读取入库数据失败：" + err.Error()
			break
		}
		if total == 0 || len(spans) == 0 {
			res.Detail = "近 15 分钟没有 span 入库（端口在监听，但没有数据）"
			res.Hint = "发一条 OTLP 再试：curl -XPOST localhost:" + portOf(s.cfg.Ingest.OTLPAddr) + "/v1/traces -d @trace.json"
			break
		}
		last := time.UnixMilli(spans[0].StartMs)
		res.OK = true
		res.Detail = fmt.Sprintf("近 15 分钟入库正常，最新 span %s（%s · %s）",
			last.Format("15:04:05"), spans[0].Service, spans[0].Name)
	default:
		if !src.Configured {
			res.Detail = "未配置端点"
			res.Hint = "设置 " + src.EnvHint + " 后重启，例：" + exampleEndpoint(id)
			break
		}
		err := probe(ctx, id, src.Endpoint)
		res.LatencyMs = time.Since(start).Milliseconds()
		if err != nil {
			res.Detail = "连接失败：" + err.Error()
			break
		}
		res.OK = true
		res.Detail = fmt.Sprintf("%s 可达（%dms）", endpointHost(src.Endpoint), res.LatencyMs)
	}
	s.srcTests.Store(id, res)
	writeJSON(w, 200, res)
}

func exampleEndpoint(id string) string {
	switch id {
	case "prometheus":
		return "OBS_PROM_URL=http://prometheus.monitoring:9090"
	case "skywalking":
		return "OBS_SKYWALKING_URL=http://skywalking-oap:12800"
	case "doris":
		return "OBS_DORIS_ADDR=doris-fe:9030"
	case "elasticsearch":
		return "OBS_ES_URL=http://es:9200"
	}
	return ""
}

func endpointHost(raw string) string {
	if u, err := url.Parse(raw); err == nil && u.Host != "" {
		return u.Host
	}
	return raw
}

// probe 是“真的连一下”：Prometheus/ES 走各自的健康端点，SkyWalking/Doris 至少确认端口可连。
func probe(ctx context.Context, id, endpoint string) error {
	switch id {
	case "prometheus":
		return httpProbe(ctx, strings.TrimRight(endpoint, "/")+"/-/ready")
	case "elasticsearch":
		return httpProbe(ctx, strings.TrimRight(endpoint, "/")+"/_cluster/health")
	case "skywalking":
		u := strings.TrimRight(endpoint, "/") + "/graphql"
		return httpProbe(ctx, u)
	default:
		addr := endpoint
		if u, err := url.Parse(endpoint); err == nil && u.Host != "" {
			addr = u.Host
		}
		if !strings.Contains(addr, ":") {
			addr += ":9030"
		}
		d := net.Dialer{Timeout: 3 * time.Second}
		c, err := d.DialContext(ctx, "tcp", addr)
		if err != nil {
			return err
		}
		return c.Close()
	}
}

func httpProbe(ctx context.Context, u string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return err
	}
	resp, err := (&http.Client{Timeout: 4 * time.Second}).Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	if resp.StatusCode >= 400 {
		return fmt.Errorf("HTTP %d", resp.StatusCode)
	}
	return nil
}

// handleDataSourceRaw 返回“原始数据样本”：OTel 给真实 span，其余数据源未接入时如实说明。
func (s *Server) handleDataSourceRaw(w http.ResponseWriter, r *http.Request) {
	id := r.PathValue("id")
	src, ok := s.findSource(id)
	if !ok {
		writeErr(w, 404, "unknown data source")
		return
	}
	limit := 20
	if v := r.URL.Query().Get("limit"); v != "" {
		if n, err := strconv.Atoi(v); err == nil && n > 0 {
			limit = n
		}
	}
	if limit > 100 {
		limit = 100
	}
	if id != "otel" {
		writeJSON(w, 200, map[string]any{
			"id": id, "rows": []any{}, "columns": []string{},
			"note": "未接入：配置 " + src.EnvHint + " 后这里会显示 " + src.Name + " 的原始记录",
		})
		return
	}
	// 直接用明细表：这是“原始数据”页，不做任何聚合。
	f := store.Filter{
		FromMs: time.Now().Add(-30 * time.Minute).UnixMilli(),
		ToMs:   time.Now().UnixMilli(),
		Limit:  limit,
		// 原始数据默认最新在前：第一行应该就是刚发生的那条。
		Desc: true, DescSet: true,
	}
	spans, total, err := s.st.ListSpans(r.Context(), f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	type row struct {
		Time     int64             `json:"time_ms"`
		TraceID  string            `json:"trace_id"`
		SpanID   string            `json:"span_id"`
		Service  string            `json:"service"`
		Name     string            `json:"name"`
		Kind     string            `json:"kind"`
		Model    string            `json:"model,omitempty"`
		Duration int64             `json:"duration_ms"`
		Status   string            `json:"status"`
		Attrs    map[string]any    `json:"attributes,omitempty"`
		Extra    map[string]string `json:"-"`
	}
	rows := make([]row, 0, len(spans))
	for _, sp := range spans {
		attrs := sp.Attrs
		if len(attrs) > 6 {
			// 原始页展示前 6 个属性即可，完整内容在链路详情里。
			keys := make([]string, 0, len(attrs))
			for k := range attrs {
				keys = append(keys, k)
			}
			sort.Strings(keys)
			small := make(map[string]any, 6)
			for _, k := range keys[:6] {
				small[k] = attrs[k]
			}
			attrs = small
		}
		rows = append(rows, row{
			Time: sp.StartMs, TraceID: sp.TraceID, SpanID: sp.SpanID,
			Service: sp.Service, Name: sp.Name, Kind: string(sp.Kind),
			Model: sp.Model, Duration: sp.DurationMs, Status: string(sp.Status), Attrs: attrs,
		})
	}
	writeJSON(w, 200, map[string]any{
		"id": id, "rows": rows, "total": total, "limit": limit,
		"columns": []string{"time_ms", "service", "name", "kind", "model", "duration_ms", "status", "attributes"},
		"note":    "最近 30 分钟的 span 样本（明细表，未聚合）",
	})
}

// 让静态检查知道 encoding/json 仍在使用（writeJSON 在同包内）。
var _ = json.Marshal
