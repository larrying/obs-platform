package metrics

import (
	"context"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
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
	LabelValuesLimit = 100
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

type CatalogCapabilities struct {
	Search      bool `json:"search"`
	Stats       bool `json:"stats"`
	Temporality bool `json:"temporality"`
}

// MetricStats 是单个指标的统计值。只有实现 StatsProvider 的数据源才返回。
type MetricStats struct {
	Samples        int64 `json:"samples"`
	Series         int64 `json:"series"`
	LastReceivedMs int64 `json:"last_received_ms"`
}

// StatsProvider 是可选能力：标准 Prometheus 不提供按指标的
// samples / timeseries / last received 统计，接入支持的后端时实现该接口。
type StatsProvider interface {
	MetricStats(ctx context.Context, metric string) (MetricStats, bool, error)
}

type CatalogPageRequest struct {
	Query  string
	Type   string
	Unit   string
	Sort   string
	Order  string
	Limit  int
	Offset int
}

type CatalogPageResult struct {
	Metrics      []MetricMeta        `json:"metrics"`
	Total        int                 `json:"total"`
	Truncated    bool                `json:"truncated"`
	Units        []string            `json:"units,omitempty"`
	Capabilities CatalogCapabilities `json:"capabilities"`
}

// MetricLabel 是一个 label 及其取值（最多 LabelValuesLimit 个）。
type MetricLabel struct {
	Name       string   `json:"name"`
	Values     []string `json:"values"`
	ValueCount int      `json:"value_count"`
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

// CatalogPager is implemented when the source can search and paginate the
// complete metric-name set before truncating the HTTP response. Prometheus
// metadata is optional; missing type/help/unit stays empty instead of being
// guessed.
type CatalogPager interface {
	CatalogPage(ctx context.Context, req CatalogPageRequest) (CatalogPageResult, error)
	Capabilities(ctx context.Context) CatalogCapabilities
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
	all, err := p.catalogAll(ctx)
	if err != nil {
		return CatalogResult{}, err
	}
	out := CatalogResult{Metrics: make([]MetricMeta, 0, minInt(len(all), CatalogLimit))}
	if len(all) > CatalogLimit {
		all = all[:CatalogLimit]
		out.Truncated = true
	}
	out.Metrics = append(out.Metrics, all...)
	return out, nil
}

func (p *prometheus) catalogAll(ctx context.Context) ([]MetricMeta, error) {
	var names []string
	if err := p.getData(ctx, "/api/v1/label/__name__/values", nil, &names); err != nil {
		return nil, err
	}
	meta := map[string][]promMetricMeta{}
	_ = p.getData(ctx, "/api/v1/metadata", nil, &meta)
	sort.Strings(names)
	out := make([]MetricMeta, 0, len(names))
	seen := map[string]bool{}
	for _, name := range names {
		if seen[name] {
			continue
		}
		seen[name] = true
		m := MetricMeta{Name: name}
		if entries := meta[name]; len(entries) > 0 {
			m.Type, m.Help, m.Unit = entries[0].Type, entries[0].Help, entries[0].Unit
		}
		out = append(out, m)
	}
	return out, nil
}

func (p *prometheus) Capabilities(context.Context) CatalogCapabilities {
	return CatalogCapabilities{Search: true, Stats: false, Temporality: false}
}

func (p *prometheus) CatalogPage(ctx context.Context, req CatalogPageRequest) (CatalogPageResult, error) {
	all, err := p.catalogAll(ctx)
	if err != nil {
		return CatalogPageResult{}, err
	}
	q := strings.ToLower(strings.TrimSpace(req.Query))
	typ := strings.ToLower(strings.TrimSpace(req.Type))
	unit := strings.ToLower(strings.TrimSpace(req.Unit))
	unitSet := map[string]bool{}
	for _, m := range all {
		if u := strings.TrimSpace(m.Unit); u != "" {
			unitSet[u] = true
		}
	}
	units := make([]string, 0, len(unitSet))
	for u := range unitSet {
		units = append(units, u)
	}
	sort.Strings(units)
	filtered := make([]MetricMeta, 0, len(all))
	for _, m := range all {
		if q != "" && !strings.Contains(strings.ToLower(m.Name), q) &&
			!strings.Contains(strings.ToLower(m.Help), q) {
			continue
		}
		if typ != "" && strings.ToLower(m.Type) != typ {
			continue
		}
		if unit != "" && strings.ToLower(strings.TrimSpace(m.Unit)) != unit {
			continue
		}
		filtered = append(filtered, m)
	}
	sortKey := strings.ToLower(strings.TrimSpace(req.Sort))
	if sortKey == "" || sortKey == "samples" || sortKey == "series" {
		// Prometheus does not expose samples/timeseries as metadata. Sorting by
		// those unsupported statistics would imply data we do not have.
		sortKey = "name"
	}
	desc := strings.EqualFold(strings.TrimSpace(req.Order), "desc")
	sort.SliceStable(filtered, func(i, j int) bool {
		a, b := filtered[i], filtered[j]
		var less bool
		switch sortKey {
		case "type":
			less = strings.ToLower(a.Type) < strings.ToLower(b.Type)
		case "unit":
			less = strings.ToLower(a.Unit) < strings.ToLower(b.Unit)
		case "help":
			less = strings.ToLower(a.Help) < strings.ToLower(b.Help)
		default:
			less = strings.ToLower(a.Name) < strings.ToLower(b.Name)
		}
		if desc {
			return !less && a.Name != b.Name
		}
		return less
	})
	total := len(filtered)
	limit := req.Limit
	if limit <= 0 {
		limit = 50
	}
	if limit > 100 {
		limit = 100
	}
	offset := req.Offset
	if offset < 0 {
		offset = 0
	}
	if offset > total {
		offset = total
	}
	end := offset + limit
	if end > total {
		end = total
	}
	return CatalogPageResult{
		Metrics:      filtered[offset:end],
		Total:        total,
		Truncated:    end < total,
		Units:        units,
		Capabilities: CatalogCapabilities{Search: true, Stats: false, Temporality: false},
	}, nil
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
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
		count := len(values)
		if len(values) > LabelValuesLimit {
			values = values[:LabelValuesLimit]
		}
		if values == nil {
			values = []string{}
		}
		detail.Labels = append(detail.Labels, MetricLabel{Name: name, Values: values, ValueCount: count})
	}
	return detail, nil
}
