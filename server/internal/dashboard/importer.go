// Package dashboard converts Grafana classic dashboard JSON into the platform's
// control-plane document and detects which infrastructure components it references.
package dashboard

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	MaxImportBytes = 2 << 20
	// Grafana's classic dashboard schema. V2 Kubernetes resources are deliberately
	// rejected: we preserve classic JSON and never pretend to implement a plugin
	// platform.
	ClassicSchemaVersion = 42
)

var (
	uidPattern          = regexp.MustCompile(`^[A-Za-z0-9_-]{1,64}$`)
	metricNameRe        = regexp.MustCompile(`[A-Za-z_:][A-Za-z0-9_:]*`)
	formulaPunctRe      = regexp.MustCompile(`[^A-Za-z0-9_:]+`)
	supportedPanels     = map[string]bool{"row": true, "timeseries": true, "stat": true, "table": true, "text": true, "gauge": true, "bargauge": true, "piechart": true, "barchart": true, "histogram": true, "heatmap": true}
	supportedTransforms = map[string]bool{
		"organize": true, "renameByRegex": true, "filterFieldsByName": true,
		"merge": true, "calculateField": true,
	}
	panelTypeAliases = map[string]string{"singlestat": "stat", "graph": "timeseries", "table-old": "table"}
)

// ComponentRef is a dashboard -> infrastructure component relation. It is kept
// outside the exported Grafana JSON in dashboard_component_links.
type ComponentRef struct {
	Kind      string `json:"kind"`
	Component string `json:"component"`
	Relation  string `json:"relation,omitempty"`
	Role      string `json:"role,omitempty"`
}

type ImportWarning struct {
	Path    string `json:"path"`
	Code    string `json:"code"`
	Message string `json:"message"`
}

type ImportReport struct {
	UID        string          `json:"uid"`
	Title      string          `json:"title"`
	Applied    map[string]int  `json:"applied"`
	Warnings   []ImportWarning `json:"warnings"`
	Blocked    []ImportWarning `json:"blocked"`
	Components []ComponentRef  `json:"components"`
}

type Imported struct {
	Doc    map[string]any
	Report ImportReport
}

// ImportJSON validates the useful Grafana V1 subset, performs the small set of
// safe migrations we can explain to a user, and leaves unknown plugin fields in
// place for round-trip export.
func ImportJSON(raw []byte) (Imported, error) {
	if len(raw) == 0 {
		return Imported{}, fmt.Errorf("导入内容不能为空")
	}
	if len(raw) > MaxImportBytes {
		return Imported{}, fmt.Errorf("导入 JSON 不能超过 %d MiB", MaxImportBytes>>20)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		return Imported{}, fmt.Errorf("不是合法 JSON：%w", err)
	}
	if doc == nil {
		return Imported{}, fmt.Errorf("仪表盘 JSON 必须是对象")
	}
	if strings.TrimSpace(asString(doc["apiVersion"])) != "" {
		return Imported{}, fmt.Errorf("暂不支持 Grafana V2 Kubernetes 资源，请在 Grafana 中导出经典 Dashboard JSON")
	}

	report := ImportReport{
		Applied:    map[string]int{},
		Warnings:   []ImportWarning{},
		Blocked:    []ImportWarning{},
		Components: []ComponentRef{},
	}
	title := strings.TrimSpace(asString(doc["title"]))
	if title == "" {
		return Imported{}, fmt.Errorf("仪表盘 title 不能为空")
	}
	report.Title = title

	tags, err := normalizeTags(doc["tags"])
	if err != nil {
		return Imported{}, err
	}
	doc["tags"] = tags

	uid := strings.TrimSpace(asString(doc["uid"]))
	if uid == "" {
		uid = randomUID()
		report.Warnings = append(report.Warnings, ImportWarning{
			Path: "uid", Code: "uid_generated",
			Message: "JSON 没有 uid，已生成 " + uid,
		})
	} else if !uidPattern.MatchString(uid) {
		return Imported{}, fmt.Errorf("uid 非法：只允许 1-64 位字母、数字、下划线和连字符")
	}
	doc["uid"] = uid
	report.UID = uid

	if v, ok := asInt(doc["schemaVersion"]); ok && v > ClassicSchemaVersion {
		return Imported{}, fmt.Errorf("schemaVersion=%d 高于当前支持的 %d", v, ClassicSchemaVersion)
	}
	doc["schemaVersion"] = ClassicSchemaVersion
	doc["editable"] = boolDefault(doc["editable"], true)
	delete(doc, "__inputs")
	delete(doc, "__elements")
	delete(doc, "__requires")

	rawPanels, ok := doc["panels"].([]any)
	if doc["panels"] != nil && !ok {
		return Imported{}, fmt.Errorf("panels 必须是数组")
	}
	if rawPanels == nil {
		rawPanels = []any{}
	}
	if rows, ok := doc["rows"].([]any); ok && len(rows) > 0 {
		rawPanels = append(rawPanels, angularRowsToPanels(rows)...)
		delete(doc, "rows")
		report.Warnings = append(report.Warnings, ImportWarning{
			Path: "rows", Code: "rows_flattened",
			Message: "旧式 rows 已展平为 Grafana row panel，原面板配置已保留",
		})
	}
	usedIDs := map[int]bool{}
	nextID := 1
	nextY := 0
	panels, applied, blocked := normalizePanels(rawPanels, "panels", usedIDs, &nextID, &nextY, &report)
	doc["panels"] = panels
	report.Applied["panels"] = applied

	// Signature uses somewhat older top-level shapes. Normalize enough to keep
	// rendering predictable without trying to implement Grafana's plugin layer.
	if sig, ok := doc["templating"].(map[string]any); ok {
		if list, ok := sig["list"].([]any); ok {
			report.Applied["variables"] = len(list)
		}
	}
	if _, ok := doc["description"]; !ok {
		doc["description"] = ""
	}

	report.Components = DetectComponents(doc)
	report.Blocked = blocked
	obs, _ := doc["x_obs"].(map[string]any)
	if obs == nil {
		obs = map[string]any{}
	}
	obs["importedFrom"] = "grafana-v1"
	obs["importWarnings"] = report.Warnings
	doc["x_obs"] = obs

	return Imported{Doc: doc, Report: report}, nil
}

func normalizePanels(raw []any, path string, usedIDs map[int]bool, nextID *int, nextY *int, report *ImportReport) ([]any, int, []ImportWarning) {
	out := make([]any, 0, len(raw))
	blocked := []ImportWarning{}
	for i, item := range raw {
		p, ok := item.(map[string]any)
		if !ok {
			report.Warnings = append(report.Warnings, ImportWarning{
				Path: path + "[" + strconv.Itoa(i) + "]", Code: "panel_not_object",
				Message: "面板不是对象，已忽略",
			})
			continue
		}
		p = cloneMap(p)
		panelPath := path + "[" + strconv.Itoa(i) + "]"

		id, ok := asInt(p["id"])
		if !ok || id <= 0 || usedIDs[id] {
			id = *nextID
			for usedIDs[id] {
				id++
			}
			p["id"] = id
			report.Warnings = append(report.Warnings, ImportWarning{
				Path: panelPath + ".id", Code: "panel_id_regenerated",
				Message: fmt.Sprintf("面板 id 缺失或重复，已改为 %d", id),
			})
		}
		usedIDs[id] = true
		if id >= *nextID {
			*nextID = id + 1
		}

		originalType := strings.TrimSpace(asString(p["type"]))
		typ := originalType
		if alias, ok := panelTypeAliases[typ]; ok {
			p["type"] = alias
			report.Warnings = append(report.Warnings, ImportWarning{
				Path: panelPath + ".type", Code: "panel_migrated",
				Message: fmt.Sprintf("%s 已迁移为 %s", typ, alias),
			})
			typ = alias
		}
		normalizeLegacyPanelFields(p, originalType)
		if typ == "" {
			typ = "text"
			p["type"] = typ
		}
		if typ != "row" && !supportedPanels[typ] {
			report.Warnings = append(report.Warnings, ImportWarning{
				Path: panelPath + ".type", Code: "unsupported_type",
				Message: fmt.Sprintf("暂不支持面板类型 %q；原 JSON 会保留，页面显示未支持占位", typ),
			})
		}

		if p["gridPos"] == nil {
			p["gridPos"] = map[string]any{"x": 0, "y": *nextY, "w": 12, "h": 8}
			*nextY += 8
		} else if g, ok := p["gridPos"].(map[string]any); ok {
			g = normalizeGridPos(g, typ, *nextY)
			p["gridPos"] = g
			if typ != "row" {
				*nextY = maxInt(*nextY, int(asFloat(g["y"]))+int(asFloat(g["h"])))
			}
		} else {
			return out, len(out), append(blocked, ImportWarning{Path: panelPath + ".gridPos", Code: "invalid_grid_pos", Message: "gridPos 必须是对象"})
		}

		normalizeDatasourceRef(p, "datasource", panelPath+".datasource", report)
		if targets, ok := p["targets"].([]any); ok {
			for ti, target := range targets {
				if tm, ok := target.(map[string]any); ok {
					tm = cloneMap(tm)
					normalizeDatasourceRef(tm, "datasource", fmt.Sprintf("%s.targets[%d].datasource", panelPath, ti), report)
					targets[ti] = tm
				}
			}
			p["targets"] = targets
		}
		if trs, ok := p["transformations"].([]any); ok && len(trs) > 0 {
			for ti, item := range trs {
				transformation, _ := item.(map[string]any)
				id := strings.TrimSpace(asString(transformation["id"]))
				if supportedTransforms[id] {
					report.Applied["transformations"]++
					continue
				}
				report.Warnings = append(report.Warnings, ImportWarning{
					Path:    fmt.Sprintf("%s.transformations[%d]", panelPath, ti),
					Code:    "transformations_not_supported",
					Message: fmt.Sprintf("不支持的 Grafana transformation %q；该面板会明确阻塞，原始配置仍会保留", id),
				})
			}
		}
		if nested, ok := p["panels"].([]any); ok {
			norm, _, nestedBlocked := normalizePanels(nested, panelPath+".panels", usedIDs, nextID, nextY, report)
			p["panels"] = norm
			blocked = append(blocked, nestedBlocked...)
		}
		if typ == "row" {
			report.Applied["rows"]++
		}
		out = append(out, p)
	}
	return out, len(out), blocked
}

func angularRowsToPanels(rows []any) []any {
	out := make([]any, 0, len(rows))
	for i, item := range rows {
		row, ok := item.(map[string]any)
		if !ok {
			continue
		}
		row = cloneMap(row)
		title := strings.TrimSpace(asString(row["title"]))
		if title == "" {
			title = fmt.Sprintf("Row %d", i+1)
		}
		panel := map[string]any{
			"type":      "row",
			"title":     title,
			"collapsed": boolDefault(row["collapse"], false),
			"panels":    []any{},
		}
		if children, ok := row["panels"].([]any); ok {
			panel["panels"] = children
		}
		out = append(out, panel)
	}
	return out
}

func normalizeLegacyPanelFields(panel map[string]any, originalType string) {
	if hideFrom, ok := panel["hideFrom"].(map[string]any); ok {
		if hidden, _ := hideFrom["viz"].(bool); hidden {
			hideFrom["tooltip"] = true
		}
	}
	if originalType == "table-old" {
		displayMode := strings.TrimSpace(asString(panel["displayMode"]))
		if displayMode == "" {
			return
		}
		options, _ := panel["options"].(map[string]any)
		if options == nil {
			options = map[string]any{}
		} else {
			options = cloneMap(options)
		}
		if options["cellOptions"] == nil {
			options["cellOptions"] = map[string]any{"type": displayMode}
		}
		panel["options"] = options
	}
}

func normalizeGridPos(g map[string]any, panelType string, fallbackY int) map[string]any {
	x := clampInt(int(asFloat(g["x"])), 0, 23)
	w := clampInt(int(asFloat(g["w"])), 1, 24-x)
	h := clampInt(int(asFloat(g["h"])), 1, 100)
	y := clampInt(int(asFloat(g["y"])), 0, 100000)
	if y == 0 && fallbackY > 0 && x == 0 && w <= 12 {
		y = fallbackY
	}
	if panelType == "row" {
		x, w, h = 0, 24, 1
	}
	return map[string]any{"x": x, "y": y, "w": w, "h": h}
}

func normalizeDatasourceRef(panel map[string]any, key, path string, report *ImportReport) {
	v, exists := panel[key]
	if !exists || v == nil {
		return
	}
	switch x := v.(type) {
	case string:
		s := strings.TrimSpace(x)
		if s == "" || s == "default" || s == "prometheus" || strings.HasPrefix(s, "${DS_") {
			panel[key] = map[string]any{"type": "prometheus", "uid": "prometheus"}
			return
		}
		report.Warnings = append(report.Warnings, ImportWarning{
			Path: path, Code: "unknown_datasource",
			Message: fmt.Sprintf("数据源 %q 未注册；面板将显示明确阻塞原因", s),
		})
	case map[string]any:
		x = cloneMap(x)
		uid := strings.TrimSpace(asString(x["uid"]))
		typ := strings.TrimSpace(asString(x["type"]))
		if uid == "" || uid == "default" || uid == "prometheus" || strings.HasPrefix(uid, "${DS_") {
			x["type"], x["uid"] = "prometheus", "prometheus"
		} else if typ == "" && (uid == "prometheus") {
			x["type"] = "prometheus"
		}
		panel[key] = x
	}
}

func normalizeTags(v any) ([]string, error) {
	if v == nil {
		return []string{}, nil
	}
	arr, ok := v.([]any)
	if !ok {
		if vals, ok := v.([]string); ok {
			arr = make([]any, len(vals))
			for i := range vals {
				arr[i] = vals[i]
			}
		} else {
			return nil, fmt.Errorf("tags 必须是字符串数组")
		}
	}
	out := make([]string, 0, len(arr))
	for _, item := range arr {
		s, ok := item.(string)
		if !ok {
			return nil, fmt.Errorf("tags 必须是字符串数组")
		}
		s = strings.TrimSpace(s)
		if len([]rune(s)) > 50 {
			return nil, fmt.Errorf("tag %q 超过 50 个字符", s)
		}
		if s != "" {
			out = append(out, s)
		}
	}
	return out, nil
}

// DetectComponents uses metric families, not dashboard titles. A title saying
// "Kafka" with no Kafka metrics must not create a component link.
func DetectComponents(doc map[string]any) []ComponentRef {
	hits := map[ComponentRef]int{}
	walkPanels(doc["panels"], func(p map[string]any) {
		targets, _ := p["targets"].([]any)
		for _, item := range targets {
			tm, _ := item.(map[string]any)
			expr := asString(tm["expr"])
			for _, name := range metricNames(expr) {
				for _, ref := range identifyMetric(name) {
					hits[ref]++
				}
			}
		}
	})
	out := make([]ComponentRef, 0, len(hits))
	for ref, n := range hits {
		if n <= 0 {
			continue
		}
		ref.Relation = "auto"
		ref.Role = "related"
		out = append(out, ref)
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Kind != out[j].Kind {
			return out[i].Kind < out[j].Kind
		}
		return out[i].Component < out[j].Component
	})
	return out
}

func walkPanels(v any, fn func(map[string]any)) {
	arr, _ := v.([]any)
	for _, item := range arr {
		p, ok := item.(map[string]any)
		if !ok {
			continue
		}
		fn(p)
		if nested, ok := p["panels"]; ok {
			walkPanels(nested, fn)
		}
	}
}

func metricNames(expr string) []string {
	expr = formulaPunctRe.ReplaceAllString(expr, " ")
	raw := metricNameRe.FindAllString(expr, -1)
	out := make([]string, 0, len(raw))
	seen := map[string]bool{}
	// PromQL functions sit in the same token stream; only keep names that match
	// known exporter families, which naturally rejects sum/rate/by/on/le.
	for _, name := range raw {
		if seen[name] {
			continue
		}
		seen[name] = true
		out = append(out, name)
	}
	return out
}

func identifyMetric(name string) []ComponentRef {
	low := strings.ToLower(name)
	has := func(prefixes ...string) bool {
		for _, p := range prefixes {
			if strings.HasPrefix(low, p) {
				return true
			}
		}
		return false
	}
	switch {
	case has("kafka_"):
		return []ComponentRef{{Kind: "middleware", Component: "kafka"}}
	case has("redis_"):
		return []ComponentRef{{Kind: "middleware", Component: "redis"}}
	case has("pg_"):
		return []ComponentRef{{Kind: "db", Component: "postgres"}}
	case has("mysql_"):
		return []ComponentRef{{Kind: "db", Component: "mysql"}}
	case has("mongodb_", "mongo_"):
		return []ComponentRef{{Kind: "db", Component: "mongodb"}}
	case has("clickhouse_"):
		return []ComponentRef{{Kind: "db", Component: "clickhouse"}}
	case has("doris_"):
		return []ComponentRef{{Kind: "db", Component: "doris"}}
	case has("node_"):
		return []ComponentRef{{Kind: "host", Component: "linux"}}
	case has("container_", "kube_pod_container_"):
		return []ComponentRef{{Kind: "container", Component: "kubernetes"}}
	case has("nginx_"):
		return []ComponentRef{{Kind: "middleware", Component: "nginx"}}
	case has("elasticsearch_", "elasticsearch_cluster_"):
		return []ComponentRef{{Kind: "middleware", Component: "elasticsearch"}}
	case has("rabbitmq_"):
		return []ComponentRef{{Kind: "middleware", Component: "rabbitmq"}}
	}
	return nil
}

// ExportJSON returns a clean Grafana V1-shaped document. Platform-only x_obs
// metadata is removed; unknown plugin fields that survived import stay intact.
func ExportJSON(doc map[string]any) map[string]any {
	out := cloneMap(doc)
	delete(out, "x_obs")
	delete(out, "__inputs")
	delete(out, "__elements")
	delete(out, "__requires")
	out["schemaVersion"] = ClassicSchemaVersion
	return out
}

func IsValidComponent(kind, component string) bool {
	known := map[string]map[string]bool{
		"host":       {"linux": true},
		"container":  {"kubernetes": true},
		"db":         {"postgres": true, "mysql": true, "mongodb": true, "clickhouse": true, "doris": true, "sqlserver": true, "oracle": true},
		"middleware": {"redis": true, "kafka": true, "nginx": true, "elasticsearch": true, "rabbitmq": true, "zookeeper": true, "etcd": true},
	}
	return known[kind][component]
}

func NewUID() string { return randomUID() }

func randomUID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return fmt.Sprintf("dash_%d", time.Now().UnixNano())
	}
	return "dash_" + hex.EncodeToString(b[:])
}

func cloneMap(in map[string]any) map[string]any {
	raw, _ := json.Marshal(in)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = map[string]any{}
	}
	return out
}

func asString(v any) string {
	if s, ok := v.(string); ok {
		return s
	}
	return ""
}

func asFloat(v any) float64 {
	switch x := v.(type) {
	case float64:
		return x
	case float32:
		return float64(x)
	case int:
		return float64(x)
	case int64:
		return float64(x)
	case json.Number:
		f, _ := x.Float64()
		return f
	case string:
		f, _ := strconv.ParseFloat(strings.TrimSpace(x), 64)
		return f
	default:
		return 0
	}
}

func asInt(v any) (int, bool) {
	f := asFloat(v)
	i := int(f)
	return i, i == int(f)
}

func boolDefault(v any, fallback bool) bool {
	if b, ok := v.(bool); ok {
		return b
	}
	return fallback
}

func clampInt(v, lo, hi int) int {
	if v < lo {
		return lo
	}
	if v > hi {
		return hi
	}
	return v
}

func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}
