package metrics

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"sort"
)

// 指标目录：/api/v1/metrics/catalog 与 /api/v1/metrics/{name}/metadata 的数据来源。
//
// 目录不是查询：它读的是 Prometheus 的元数据端点（label __name__ 的取值 + metadata
// + labels），不跑 PromQL。因此这里没有 Query/Series，只有"名字 → 元数据"和
// "名字 → label 取值"两种形状。

const (
	// CatalogLimit 是一次目录最多返回的指标数。公司里上万指标很常见，全量下发会让
	// 指标页首屏传几 MB、搜索框第一次输入就卡住；超出时按名字排序取前 CatalogLimit
	// 个，并把 truncated 置真，前端据此提示"用搜索缩小范围"。
	CatalogLimit = 5000
	// LabelValuesLimit 是单个 label 最多返回的取值数：进程 id、trace id 这类高基数
	// 标签的取值可能上万，目录里只需要看几个代表值。
	LabelValuesLimit = 50
)

// 指标名规则与 Prometheus 表达式一致。名字会被拼进 /api/v1/label/<name>/values 的
// 路径和 {__name__="…"} 表达式里，不校验就等于允许路径穿越与表达式注入。
var metricNamePattern = regexp.MustCompile(`^[a-zA-Z_:][a-zA-Z0-9_:]*$`)

// labelNamePattern 同理：label 名来自上游 commonLabels，也要拼进路径。
var labelNamePattern = regexp.MustCompile(`^[a-zA-Z_][a-zA-Z0-9_]*$`)

// ValidMetricName 判断指标名是否合法（Prometheus 指标名规则）。
func ValidMetricName(name string) bool { return metricNamePattern.MatchString(name) }

// MetricMeta 是目录里的一条指标。Type/Help/Unit 来自 /api/v1/metadata，缺失时为空
// 字符串——"后端没提供类型"和"这条指标不存在"是两件事，不能因此报错。
type MetricMeta struct {
	Name string `json:"name"`
	Type string `json:"type"` // counter | gauge | histogram | summary
	Help string `json:"help"`
	Unit string `json:"unit"`
}

// CatalogResult 是一次目录查询的结果。
//
// Truncated 与 Metrics 分开返回：截断标记决定页面的提示文案与"是否还要继续搜"，
// 折在切片里（例如多返回一个哨兵元素）会让调用方误把它当成指标。
type CatalogResult struct {
	Metrics   []MetricMeta `json:"metrics"`
	Truncated bool         `json:"truncated"`
}

// MetricLabel 是一个 label 及其取值（最多 LabelValuesLimit 个）。
type MetricLabel struct {
	Name   string   `json:"name"`
	Values []string `json:"values"`
}

// MetricDetail 是单个指标的元数据 + label 取值。
type MetricDetail struct {
	Name   string        `json:"name"`
	Type   string        `json:"type"`
	Help   string        `json:"help"`
	Unit   string        `json:"unit"`
	Labels []MetricLabel `json:"labels"`
}

// Cataloger 是指标目录能力。它单独成一个接口而不是塞进 Source：Source 是"执行查询"，
// 目录是"发现指标"，只有支持元数据端点的后端才实现得了。
type Cataloger interface {
	Catalog(ctx context.Context) (CatalogResult, error)
	LabelDetail(ctx context.Context, metric string) (MetricDetail, error)
}

// promMetricMeta 是 /api/v1/metadata 里一条指标的一项元数据。
type promMetricMeta struct {
	Type string `json:"type"`
	Help string `json:"help"`
	Unit string `json:"unit"`
}

// Catalog 拉取指标目录：先取全部指标名，再合并 metadata 的 type/help/unit。
//
// metadata 是纯增强：后端没开 scraping 的 metadata 支持时该端点返回空对象，某些
// 网关甚至直接 404 —— 这两种情况都只让 type/unit 留空，目录本身照常返回。
func (p *prometheus) Catalog(ctx context.Context) (CatalogResult, error) {
	var names []string
	if err := p.getData(ctx, "/api/v1/label/__name__/values", nil, &names); err != nil {
		return CatalogResult{}, err
	}
	meta := map[string][]promMetricMeta{}
	_ = p.getData(ctx, "/api/v1/metadata", nil, &meta)

	// 先排序再截断：截断结果必须是确定的（字母序前 N 个），否则每次刷新页面看到的
	// 目录都不一样，翻页/对比都没法做。
	sort.Strings(names)
	out := CatalogResult{Metrics: make([]MetricMeta, 0, len(names))}
	if len(names) > CatalogLimit {
		names = names[:CatalogLimit]
		out.Truncated = true
	}
	for _, name := range names {
		m := MetricMeta{Name: name}
		if entries := meta[name]; len(entries) > 0 {
			// 同名多条（Prometheus 允许按 target 各报一条）取第一条：目录只需要一个
			// 代表值，展开每条 target 的 metadata 是另一个页面的事。
			m.Type, m.Help, m.Unit = entries[0].Type, entries[0].Help, entries[0].Unit
		}
		out.Metrics = append(out.Metrics, m)
	}
	return out, nil
}

// LabelDetail 返回一个指标的 label 名与取值。
//
// 用 /api/v1/labels + /api/v1/label/<name>/values 而不是 /api/v1/series：/series 会把
// 这个指标**每个 label 组合的整条序列**都返回，上万分基的指标一次几 MB，而目录页只
// 需要"有哪些 label、各自有哪些值"。两个端点都带 match[]，结果限定在这个指标上，
// 不会把全库的 label 值混进来。
func (p *prometheus) LabelDetail(ctx context.Context, metric string) (MetricDetail, error) {
	if !ValidMetricName(metric) {
		return MetricDetail{}, &Error{Status: http.StatusBadRequest, Msg: "非法指标名：" + metric}
	}
	detail := MetricDetail{Name: metric, Labels: []MetricLabel{}}

	// match[] 里只有校验过的名字，没有引号/花括号，不会被当成表达式改写。
	match := url.Values{"match[]": {`{__name__="` + metric + `"}`}}

	// metadata 的 metric 参数是官方支持的服务端过滤；不认识这个参数的后端会返回
	// 全量 metadata，下面的按名字查表两种都能命中。
	meta := map[string][]promMetricMeta{}
	if err := p.getData(ctx, "/api/v1/metadata", url.Values{"metric": {metric}}, &meta); err == nil {
		if entries := meta[metric]; len(entries) > 0 {
			detail.Type, detail.Help, detail.Unit = entries[0].Type, entries[0].Help, entries[0].Unit
		}
	}

	var names []string
	if err := p.getData(ctx, "/api/v1/labels", match, &names); err != nil {
		return MetricDetail{}, err
	}
	sort.Strings(names)
	for _, name := range names {
		// __name__ 是指标名本身，不是维度；非标准名字拼不进路径，直接跳过 ——
		// 两者都不该出现在"这个指标有哪些 label"里。
		if name == "__name__" || !labelNamePattern.MatchString(name) {
			continue
		}
		var values []string
		path := "/api/v1/label/" + url.PathEscape(name) + "/values"
		if err := p.getData(ctx, path, match, &values); err != nil {
			return MetricDetail{}, err
		}
		sort.Strings(values)
		if len(values) > LabelValuesLimit {
			values = values[:LabelValuesLimit]
		}
		if values == nil {
			values = []string{}
		}
		detail.Labels = append(detail.Labels, MetricLabel{Name: name, Values: values})
	}
	return detail, nil
}
