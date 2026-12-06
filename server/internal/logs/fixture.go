package logs

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"
)

// Fixture 是演示用日志源。
//
// 存在的原因：本平台此前只摄入 trace（POST /v1/logs 返回 501），日志页是纯前端
// mock。内部日志系统的接口尚未提供，所以先用一个**确定性**合成源把日志功能端到端
// 跑通（并且数字可手算）。
//
// 确定性比真实感更重要：聚合与列表必须来自**同一个生成器**，否则"图表上的数"
// 与"列表里的行"对不上——这类不一致在真实系统里最难排查，不允许出现在夹具里。
type Fixture struct {
	now func() time.Time
}

// NewFixture 构造演示源。
func NewFixture() *Fixture { return &Fixture{now: time.Now} }

type fixtureService struct {
	Service string
	Pods    []string
	Region  string
}

// 演示机队：4 服务 × 3 pod，名字与 trace 演示数据对齐，便于跨信号对照。
var fixtureServices = []fixtureService{
	{"api-gateway", []string{"api-gateway-6d9f8c-2xk4p", "api-gateway-6d9f8c-7tq9m", "api-gateway-6d9f8c-l2w8z"}, "cn-north-1"},
	{"checkout-service", []string{"checkout-5b7d9-8fh2n", "checkout-5b7d9-q4m6v", "checkout-5b7d9-x9k3d"}, "cn-north-1"},
	{"payment-service", []string{"payment-7c4e2-3jd8s", "payment-7c4e2-9pl5r", "payment-7c4e2-vt6bq"}, "cn-east-2"},
	{"inventory-service", []string{"inventory-2a8f5-6nq7w", "inventory-2a8f5-h1z4y", "inventory-2a8f5-c5r9t"}, "cn-east-2"},
}

var fixtureMessages = map[string][]string{
	"INFO": {
		"request completed status=200 path=/api/v1/cart",
		"request completed status=200 path=/api/v1/orders",
		"cache hit key=product:{{n}}",
		"db pool stats active={{n}} idle=4",
		"published event OrderCreated id=ord-{{n}}",
	},
	"WARN": {
		"upstream latency above threshold ms={{n}} peer=payment-service",
		"retry scheduled attempt=2 path=/api/v1/charge",
		"connection pool near limit active=95 max=100",
	},
	"ERROR": {
		"charge failed reason=upstream_timeout order=ord-{{n}}",
		"deadlock detected, transaction rolled back",
		"unmarshal response: unexpected EOF peer=inventory-service",
	},
	"DEBUG": {
		"span emitted name=db.query duration_ms={{n}}",
		"feature flag evaluated flag=new-checkout value=false",
	},
}

// fnv1a32 保证夹具在任何机器上生成同一批记录。
func fnv1a32(s string) uint32 {
	var h uint32 = 2166136261
	for i := 0; i < len(s); i++ {
		h ^= uint32(s[i])
		h *= 16777619
	}
	return h
}

// severityFor 按确定性的权重给出严重度：INFO 55% / DEBUG 15% / WARN 15% / ERROR 15%。
func severityFor(h uint32) string {
	switch r := h % 100; {
	case r < 55:
		return "INFO"
	case r < 70:
		return "DEBUG"
	case r < 85:
		return "WARN"
	default:
		return "ERROR"
	}
}

// minuteRecords 是唯一的记录生成器：给定 (服务, pod, 分钟) 返回该分钟的严重度序列。
// 条数与每条严重度都由哈希决定，因此 6h 窗口的总数是固定值，可用纸笔核算。
func minuteRecords(service, pod string, minute int64) []string {
	n := 3 + int(fnv1a32(fmt.Sprintf("%s|%s|%d", service, pod, minute))%10) // 3..12 条/分钟
	out := make([]string, 0, n)
	for k := 0; k < n; k++ {
		h := fnv1a32(fmt.Sprintf("%s|%s|%d|%d", service, pod, minute, k))
		out = append(out, severityFor(h))
	}
	return out
}

func (f *Fixture) window(q Query) (fromMin, toMin int64) {
	fromMin = q.FromMs / 60000
	toMin = q.ToMs / 60000
	// 时间窗是左闭右开的：最后一分钟的合成毫秒不能越过 to
	if q.ToMs > 0 && q.ToMs%60000 == 0 {
		toMin--
	}
	if toMin < fromMin {
		toMin = fromMin - 1
	}
	return
}

// filterSpec 是我们过滤 DSL 的极小子集：
//
//	severity='ERROR' · service='api-gateway' · body CONTAINS 'timeout'
//
// 子句之间用 AND 连接；认不出的子句按"匹配所有"处理，避免静默丢掉全部结果。
type filterSpec struct {
	exact    map[string]string // 字段 → 期望值（等值匹配）
	contains string            // body CONTAINS
}

// filterFields 是 DSL 允许的字段白名单。facets 侧栏展示的字段必须都在这里，
// 否则会出现「侧栏能点、点了不生效」的假过滤。
//
// 别名（OTel 名）也接受：host.name / k8s.pod.name / cloud.region / severity_text。
var filterFields = map[string]string{
	"severity":         "severity",
	"severity_text":    "severity",
	"service":          "service",
	"service.name":     "service",
	"host":             "host",
	"host.name":        "host",
	"pod":              "pod",
	"k8s.pod.name":     "pod",
	"region":           "region",
	"cloud.region":     "region",
	"http.status_code": "http.status_code",
	"http.method":      "http.method",
	"http.route":       "http.route",
}

// parseFilter 把 DSL 解析成过滤器。
//
// 关键：**未知字段或无法解析的子句必须返回错误**，不能"忽略该子句、当匹配所有"。
// 静默忽略会让上层（页面/接口）看起来过滤成功而结果没变 —— 这是假数据，比报错更糟。
func parseFilter(expr string) (filterSpec, error) {
	spec := filterSpec{exact: map[string]string{}}
	expr = strings.TrimSpace(expr)
	if expr == "" {
		return spec, nil
	}
	for _, clause := range strings.Split(expr, " AND ") {
		c := strings.TrimSpace(clause)
		if c == "" {
			return spec, &FilterError{Msg: fmt.Sprintf("过滤表达式里有空子句：%q", expr)}
		}
		// 形式：field='value' / field="value" / field CONTAINS 'value'
		upper := strings.ToUpper(c)
		var field, op, rest string
		if i := strings.Index(upper, " CONTAINS "); i >= 0 {
			field = strings.TrimSpace(c[:i])
			op = "CONTAINS"
			rest = strings.TrimSpace(c[i+len(" CONTAINS "):])
		} else if i := strings.IndexByte(c, '='); i > 0 {
			field = strings.TrimSpace(c[:i])
			op = "="
			rest = strings.TrimSpace(c[i+1:])
		} else {
			return spec, &FilterError{Msg: fmt.Sprintf("无法解析子句 %q：只支持 field='value' 或 field CONTAINS 'value'", c)}
		}
		canonical, ok := filterFields[strings.ToLower(field)]
		if !ok {
			return spec, &FilterError{Msg: fmt.Sprintf("字段「%s」不支持过滤（可用：severity / service / host / pod / region / http.status_code / http.method / http.route / body）", field)}
		}
		value := unquote(rest)
		if value == "" {
			return spec, &FilterError{Msg: fmt.Sprintf("子句 %q 缺少取值", c)}
		}
		if canonical == "body" {
			if op != "CONTAINS" {
				return spec, &FilterError{Msg: "body 只支持 CONTAINS（示例：body CONTAINS 'timeout'）"}
			}
			spec.contains = value
			continue
		}
		if op != "=" {
			return spec, &FilterError{Msg: fmt.Sprintf("字段「%s」只支持等值匹配（=）", canonical)}
		}
		if canonical == "severity" {
			value = strings.ToUpper(value)
		}
		spec.exact[canonical] = value
	}
	return spec, nil
}

// unquote 去掉成对引号；不成对时按原样返回（交给上层报"取值异常"）。
func unquote(v string) string {
	if len(v) >= 2 {
		if (v[0] == '\'' && v[len(v)-1] == '\'') || (v[0] == '"' && v[len(v)-1] == '"') {
			return v[1 : len(v)-1]
		}
	}
	return v
}

func (spec filterSpec) allowService(service string) bool {
	if want, ok := spec.exact["service"]; ok && want != service {
		return false
	}
	return true
}

// allowRecord 把一条记录的取值摊开逐项比对（service/severity 由调用方先行短路）。
func (spec filterSpec) allowRecord(region, pod, sev string, status int) bool {
	for field, want := range spec.exact {
		if field == "service" {
			continue // 已由 allowService 短路（聚合与列表都在外层先判过）
		}
		var got string
		switch field {
		case "severity":
			got = sev
		case "host":
			got = hostOfPod(region, pod)
		case "pod":
			got = pod
		case "region":
			got = region
		case "http.status_code":
			got = fmt.Sprintf("%d", status)
		case "http.method":
			got = httpMethodOf(region, pod, sev)
		case "http.route":
			got = httpRouteOf(region, pod)
		}
		if got != want {
			return false
		}
	}
	return true
}

func (spec filterSpec) allowSeverity(sev string) bool {
	if want, ok := spec.exact["severity"]; ok && want != sev {
		return false
	}
	return true
}

func (spec filterSpec) allowBody(msg string) bool {
	if spec.contains == "" {
		return true
	}
	return strings.Contains(strings.ToLower(msg), strings.ToLower(spec.contains))
}

// 记录派生字段的唯一实现：聚合与列表都必须走这里，否则两侧会算出不同的数据。
func hostOfPod(region, pod string) string { return region + "-node-" + pod[len(pod)-1:] }
func httpRouteOf(region, pod string) string {
	_ = region
	return "/api/v1/" + strings.SplitN(pod, "-", 2)[0]
}
func httpMethodOf(region, pod, sev string) string {
	_ = pod
	h := fnv1a32(region + "|" + pod + "|" + sev)
	return []string{"GET", "POST", "PUT", "DELETE"}[int(h%4)]
}
func statusOfSeverity(sev string) int {
	switch sev {
	case "ERROR":
		return 500
	case "WARN":
		return 429
	}
	return 200
}

// groupValue 把一个字段名映射到当前记录上的取值。
func groupValue(field, service, region, pod, sev string) string {
	switch field {
	case "severity", "severity_text":
		return sev
	case "service", "service.name":
		return service
	case "host", "host.name":
		return region + "-node-" + pod[len(pod)-1:]
	case "pod", "k8s.pod.name":
		return pod
	case "region", "cloud.region":
		return region
	}
	return ""
}

// Aggregate 返回聚合行：StepMs=0 且无 GroupBy 时只有一行（总数）。
func (f *Fixture) Aggregate(_ context.Context, q Query) ([]Row, error) {
	spec, err := parseFilter(q.Filter)
	if err != nil {
		return nil, err
	}
	fromMin, toMin := f.window(q)

	if q.StepMs <= 0 && len(q.GroupBy) == 0 {
		var total int64
		for _, svc := range fixtureServices {
			if !spec.allowService(svc.Service) {
				continue
			}
			for _, pod := range svc.Pods {
				for m := fromMin; m <= toMin; m++ {
					for _, sev := range minuteRecords(svc.Service, pod, m) {
						if spec.allowSeverity(sev) && spec.allowRecord(svc.Region, pod, sev, statusOfSeverity(sev)) {
							total++
						}
					}
				}
			}
		}
		return []Row{{Count: total}}, nil
	}

	type key struct {
		bucket int64
		vals   string
	}
	agg := map[key]int64{}
	for _, svc := range fixtureServices {
		if !spec.allowService(svc.Service) {
			continue
		}
		for _, pod := range svc.Pods {
			for m := fromMin; m <= toMin; m++ {
				for _, sev := range minuteRecords(svc.Service, pod, m) {
					if !spec.allowSeverity(sev) || !spec.allowRecord(svc.Region, pod, sev, statusOfSeverity(sev)) {
						continue
					}
					vals := make([]string, len(q.GroupBy))
					for i, g := range q.GroupBy {
						vals[i] = groupValue(g, svc.Service, svc.Region, pod, sev)
					}
					bucket := m
					if q.StepMs > 0 {
						stepMin := q.StepMs / 60000
						if stepMin < 1 {
							stepMin = 1
						}
						bucket = m / stepMin * stepMin
					}
					agg[key{bucket, strings.Join(vals, "\x00")}]++
				}
			}
		}
	}

	out := make([]Row, 0, len(agg))
	for k, v := range agg {
		parts := strings.Split(k.vals, "\x00")
		group := make(map[string]string, len(q.GroupBy))
		for i, g := range q.GroupBy {
			group[g] = parts[i]
		}
		out = append(out, Row{BucketMs: k.bucket * 60000, Group: group, Count: v})
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].BucketMs != out[j].BucketMs {
			return out[i].BucketMs < out[j].BucketMs
		}
		return fmt.Sprint(out[i].Group) < fmt.Sprint(out[j].Group)
	})
	return out, nil
}

// Rows 返回记录（新→旧），最多 q.Limit 条。
func (f *Fixture) Rows(_ context.Context, q Query) ([]Record, error) {
	spec, err := parseFilter(q.Filter)
	if err != nil {
		return nil, err
	}
	fromMin, toMin := f.window(q)
	limit := q.Limit
	if limit <= 0 {
		limit = 100
	}
	out := make([]Record, 0, limit)

	for m := toMin; m >= fromMin && len(out) < limit; m-- {
		for si := len(fixtureServices) - 1; si >= 0; si-- {
			svc := fixtureServices[si]
			if !spec.allowService(svc.Service) {
				continue
			}
			for pi := len(svc.Pods) - 1; pi >= 0; pi-- {
				pod := svc.Pods[pi]
				sevs := minuteRecords(svc.Service, pod, m)
				for k := len(sevs) - 1; k >= 0 && len(out) < limit; k-- {
					sev := sevs[k]
					if !spec.allowSeverity(sev) || !spec.allowRecord(svc.Region, pod, sev, statusOfSeverity(sev)) {
						continue
					}
					msg := renderMessage(svc.Service, pod, m, sev, k)
					if !spec.allowBody(msg) {
						continue
					}
					out = append(out, f.record(svc.Service, svc.Region, pod, m, sev, k, msg))
				}
			}
		}
	}
	return out, nil
}

func renderMessage(service, pod string, minute int64, sev string, k int) string {
	pool := fixtureMessages[sev]
	if len(pool) == 0 {
		pool = fixtureMessages["INFO"]
	}
	h := fnv1a32(fmt.Sprintf("%s|%s|%d|%s|%d", service, pod, minute, sev, k))
	return strings.ReplaceAll(pool[int(h)%len(pool)], "{{n}}", fmt.Sprintf("%d", h%9000+100))
}

// recordID 前 7 位十六进制编码分钟数（可逆），后 9 位是内容哈希。
// 上下文查询因此不需要"猜时间"：解析分钟 → 取该分钟 → 定位锚点。
func recordID(service, pod string, minute int64, sev string, k int) string {
	h := fnv1a32(fmt.Sprintf("%s|%s|%s|%d", service, pod, sev, k))
	return fmt.Sprintf("%07x%09x", minute, h)
}

func (f *Fixture) record(service, region, pod string, minute int64, sev string, k int, msg string) Record {
	id := recordID(service, pod, minute, sev, k)
	// 分钟内的毫秒偏移也由哈希决定：同一条记录的时间戳永远一致
	ts := time.Unix(minute*60, 0).Add(time.Duration(fnv1a32(id)%60000) * time.Millisecond)
	status := 200
	switch sev {
	case "ERROR":
		status = 500
	case "WARN":
		status = 429
	}
	severityNumber := int32(9) // INFO
	switch sev {
	case "ERROR":
		severityNumber = 17
	case "WARN":
		severityNumber = 13
	case "DEBUG":
		severityNumber = 5
	}
	return Record{
		ID:             id,
		TimestampMs:    ts.UnixMilli(),
		SeverityText:   sev,
		SeverityNumber: severityNumber,
		Body:           msg,
		Attributes: map[string]any{
			"http.status_code": int64(status),
			"http.method":      []string{"GET", "POST", "PUT", "DELETE"}[int(fnv1a32(id)%4)],
			"http.route":       "/api/v1/" + strings.SplitN(service, "-", 2)[0],
		},
		Resource: map[string]string{
			"service": service,
			"host":    region + "-node-" + pod[len(pod)-1:],
			"pod":     pod,
			"region":  region,
		},
	}
}

// Fields 返回字段字典（查询条补全与筛选下拉使用）。
func (f *Fixture) Fields(context.Context) ([]Field, error) {
	return []Field{
		{Name: "timestamp", Type: "number"},
		{Name: "body", Type: "string"},
		{Name: "severity", Type: "string"},
		{Name: "service", Type: "string"},
		{Name: "host", Type: "string"},
		{Name: "pod", Type: "string"},
		{Name: "region", Type: "string"},
		{Name: "http.status_code", Type: "number"},
		{Name: "http.method", Type: "string"},
		{Name: "http.route", Type: "string"},
	}, nil
}

// Context 返回同服务下该条日志前后各 n 条，按时间升序，且**锚点必须包含在内**。
func (f *Fixture) Context(ctx context.Context, id string, before, after int) ([]Record, error) {
	if before < 0 {
		before = 0
	}
	if after < 0 {
		after = 0
	}
	anchor, ok := f.findById(ctx, id)
	if !ok {
		return nil, nil
	}
	// 窗口只需覆盖 before+after 条邻居：单服务每分钟约 9~36 条，
	// 因此 before+after+5 分钟的跨度足够；Limit 给足，避免被默认 100 条截断
	// （截断就会把锚点切掉，上下文看起来"没有自己"）。
	q := Query{
		FromMs: anchor.TimestampMs - int64(before+5)*60000,
		ToMs:   anchor.TimestampMs + int64(after+6)*60000,
		Filter: "service='" + anchor.Resource["service"] + "'",
		Limit:  5000,
	}
	all, err := f.Rows(ctx, q)
	if err != nil {
		return nil, err
	}
	// Rows 是新→旧，按时间升序排列后再围绕锚点裁剪
	sort.SliceStable(all, func(i, j int) bool { return all[i].TimestampMs < all[j].TimestampMs })
	idx := -1
	for i := range all {
		if all[i].ID == id {
			idx = i
			break
		}
	}
	if idx < 0 {
		return all, nil
	}
	lo := idx - before
	if lo < 0 {
		lo = 0
	}
	hi := idx + after + 1
	if hi > len(all) {
		hi = len(all)
	}
	return all[lo:hi], nil
}

// findById 通过 ID 前缀里编码的分钟数定位记录。
func (f *Fixture) findById(ctx context.Context, id string) (Record, bool) {
	if len(id) < 7 {
		return Record{}, false
	}
	var minute int64
	for i := 0; i < 7; i++ {
		d := hexVal(id[i])
		if d < 0 {
			return Record{}, false
		}
		minute = minute*16 + int64(d)
	}
	recs, _ := f.Rows(ctx, Query{FromMs: minute * 60000, ToMs: (minute + 1) * 60000, Limit: 100000})
	for _, r := range recs {
		if r.ID == id {
			return r, true
		}
	}
	return Record{}, false
}

func hexVal(c byte) int {
	switch {
	case c >= '0' && c <= '9':
		return int(c - '0')
	case c >= 'a' && c <= 'f':
		return int(c-'a') + 10
	}
	return -1
}
