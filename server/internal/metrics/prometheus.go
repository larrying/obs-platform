package metrics

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
)

// Prometheus 协议的实现：只做协议翻译（PromQL → HTTP → Series），不缓存、不落库。
// 用 POST + form body 而不是 GET：PromQL 表达式可能很长，GET 会撞 URL 长度上限
// （网关常见 8KB），而且 POST 是 Prometheus 官方推荐的写法。
// 例外是元数据端点（catalog.go 用到的 label values / labels / metadata）：它们没有
// 表达式，参数只有 match[] / metric，走 GET + query string。

// PrometheusConfig 是 Prometheus 协议后端的连接参数。
type PrometheusConfig struct {
	BaseURL string // 例：http://prometheus.monitoring:9090
	// Token 非空时用 Authorization: Bearer（Cortex / Mimir / Thanos 常见）。
	Token string
	// User 非空时用 Basic Auth；Token 与 User 同时存在时以 Bearer 优先。
	User    string
	Pass    string
	Timeout time.Duration // 0 = 15s
}

type prometheus struct {
	base  string
	token string
	user  string
	pass  string
	http  *http.Client
}

// NewPrometheus 构造 Prometheus 协议客户端。
// BaseURL 为空时返回 ErrUnavailable：未配置就是未配置，不要造一个永远返回空序列的假源。
func NewPrometheus(cfg PrometheusConfig) (Source, error) {
	base := strings.TrimRight(strings.TrimSpace(cfg.BaseURL), "/")
	if base == "" {
		return nil, ErrUnavailable{}
	}
	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 15 * time.Second
	}
	return &prometheus{
		base:  base,
		token: strings.TrimSpace(cfg.Token),
		user:  cfg.User,
		pass:  cfg.Pass,
		http:  &http.Client{Timeout: timeout},
	}, nil
}

func (p *prometheus) Instant(ctx context.Context, q Query) ([]Series, error) {
	form := url.Values{"query": {q.Expr}}
	if q.ToMs > 0 {
		form.Set("time", seconds(q.ToMs))
	}
	return p.do(ctx, "/api/v1/query", form)
}

func (p *prometheus) Range(ctx context.Context, q Query) ([]Series, error) {
	if q.StepMs <= 0 {
		// 调用方（/api/v1/query）已经拦过；这里再拦一次，避免误用直接拿到一个 0 步长查询。
		return nil, fmt.Errorf("指标 range 查询缺少 step：无法确定图表分辨率")
	}
	form := url.Values{
		"query": {q.Expr},
		"start": {seconds(q.FromMs)},
		"end":   {seconds(q.ToMs)},
		"step":  {seconds(q.StepMs)},
	}
	return p.do(ctx, "/api/v1/query_range", form)
}

// do 执行一次 POST form 查询（/api/v1/query、/api/v1/query_range）。
func (p *prometheus) do(ctx context.Context, path string, form url.Values) ([]Series, error) {
	req, err := p.newRequest(ctx, http.MethodPost, path, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	data, err := p.send(req)
	if err != nil {
		return nil, err
	}
	return decodeSeries(data)
}

// newRequest 构造一次带鉴权的请求。鉴权只有一份实现：Bearer 优先、其次 Basic ——
// 查询端点与目录端点共用，避免两处各写一遍后慢慢漂移。
func (p *prometheus) newRequest(ctx context.Context, method, path string, body io.Reader) (*http.Request, error) {
	req, err := http.NewRequestWithContext(ctx, method, p.base+path, body)
	if err != nil {
		return nil, err
	}
	// 显式要 JSON：不带 Accept 时部分网关会协商到 protobuf 或 OpenMetrics。
	req.Header.Set("Accept", "application/json")
	if p.token != "" {
		req.Header.Set("Authorization", "Bearer "+p.token)
	} else if p.user != "" {
		req.SetBasicAuth(p.user, p.pass)
	}
	return req, nil
}

// send 执行请求并返回响应里的 data 字段；HTTP 4xx/5xx 与 status=error（可能出现在
// HTTP 200 上）都翻译成 *Error，状态码保留上游值。
func (p *prometheus) send(req *http.Request) (json.RawMessage, error) {
	resp, err := p.http.Do(req)
	if err != nil {
		return nil, fmt.Errorf("请求 Prometheus 失败：%w", err)
	}
	defer resp.Body.Close()
	// 32MB 上限：range 响应可以很大，但不能无上限读进内存。
	body, err := io.ReadAll(io.LimitReader(resp.Body, 32<<20))
	if err != nil {
		return nil, fmt.Errorf("读取 Prometheus 响应失败：%w", err)
	}

	var pr promResponse
	if err := json.Unmarshal(body, &pr); err != nil {
		return nil, &Error{Status: resp.StatusCode, Msg: "响应不是合法的 Prometheus JSON（HTTP " + strconv.Itoa(resp.StatusCode) + "）"}
	}
	// 上游错误要原样透传：status=error 也可能出现在 HTTP 200 上，两种都当失败。
	if resp.StatusCode >= 400 || pr.Status == "error" {
		status := resp.StatusCode
		if status < 400 {
			status = http.StatusBadGateway
		}
		return nil, &Error{Status: status, Type: pr.ErrorType, Msg: pr.Error}
	}
	return pr.Data, nil
}

// getData 发一次 GET 请求并把 data 解到 out。元数据端点（label values / labels /
// metadata）只带 query 参数，用 GET；鉴权、响应体上限与错误翻译和查询端点完全一致。
// data 为 null 时视为"后端没有这项信息"，out 保持不变且不报错。
func (p *prometheus) getData(ctx context.Context, path string, query url.Values, out any) error {
	req, err := p.newRequest(ctx, http.MethodGet, path, nil)
	if err != nil {
		return err
	}
	if len(query) > 0 {
		req.URL.RawQuery = query.Encode()
	}
	data, err := p.send(req)
	if err != nil {
		return err
	}
	if out == nil || len(data) == 0 || string(data) == "null" {
		return nil
	}
	if err := json.Unmarshal(data, out); err != nil {
		return &Error{Status: http.StatusBadGateway, Msg: "data 字段不合法：" + err.Error()}
	}
	return nil
}

// Error 是 Prometheus 返回的错误。Status 保留上游 HTTP 状态码：调用方靠它区分
// "表达式写错了"（400 / bad_data，属于客户端问题）和"后端不可用"（5xx）。
type Error struct {
	Status int
	Type   string // errorType：bad_data / timeout / execution / internal …
	Msg    string
}

func (e *Error) Error() string {
	switch {
	case e.Msg != "" && e.Type != "":
		return "Prometheus 返回 " + e.Type + "：" + e.Msg
	case e.Msg != "":
		return "Prometheus 返回错误：" + e.Msg
	default:
		return "Prometheus 返回 HTTP " + strconv.Itoa(e.Status)
	}
}

type promResponse struct {
	Status    string          `json:"status"`
	ErrorType string          `json:"errorType"`
	Error     string          `json:"error"`
	Data      json.RawMessage `json:"data"`
}

type promData struct {
	ResultType string       `json:"resultType"` // matrix | vector | scalar | string
	Result     []promSample `json:"result"`
}

type promSample struct {
	Metric map[string]string `json:"metric"`
	Value  *[2]any           `json:"value"`  // vector / scalar：单个 [ts, "v"]
	Values [][2]any          `json:"values"` // matrix：[[ts, "v"], …]
}

// decodeSeries 把 Prometheus 的 data.result 转成 Series。
func decodeSeries(raw json.RawMessage) ([]Series, error) {
	if len(raw) == 0 {
		return []Series{}, nil
	}
	var d promData
	if err := json.Unmarshal(raw, &d); err != nil {
		return nil, &Error{Status: http.StatusBadGateway, Msg: "data 字段不合法：" + err.Error()}
	}
	out := make([]Series, 0, len(d.Result))
	for _, s := range d.Result {
		labels := make(map[string]string, len(s.Metric))
		for k, v := range s.Metric {
			if k == "__name__" {
				// 指标名不是维度：它的语义已经写在表达式里，留在 labels 里会让
				// 每条序列的标签集无谓地多一项，图例也会重复显示指标名。
				continue
			}
			labels[k] = v
		}
		points := make([][2]any, 0, len(s.Values)+1)
		for _, v := range s.Values {
			if pt, ok := point(v); ok {
				points = append(points, pt)
			}
		}
		if s.Value != nil {
			if pt, ok := point(*s.Value); ok {
				points = append(points, pt)
			}
		}
		out = append(out, Series{Labels: labels, Points: points})
	}
	return out, nil
}

// point 把 Prometheus 的 [unix 秒, "值"] 转成 [毫秒, float64]。
// NaN / ±Inf 是 Prometheus 表示"这一步没有数据"的方式，写不进 JSON，直接丢掉：
// 图上留空，而不是给一个 0 假数据点。
func point(v [2]any) ([2]any, bool) {
	ts, ok := v[0].(float64)
	if !ok {
		return [2]any{}, false
	}
	raw, ok := v[1].(string)
	if !ok {
		return [2]any{}, false
	}
	f, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsNaN(f) || math.IsInf(f, 0) {
		return [2]any{}, false
	}
	return [2]any{int64(ts * 1000), f}, true
}

// seconds 把毫秒转成 Prometheus 接受的 unix 秒（保留毫秒精度）。
func seconds(ms int64) string {
	return strconv.FormatFloat(float64(ms)/1000, 'f', 3, 64)
}
