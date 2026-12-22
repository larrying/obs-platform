package dashboard

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestImportKafkaDashboardDetectsComponentAndStripsInputs(t *testing.T) {
	raw := []byte(`{
	  "title":"Kafka Overview",
	  "uid":"kafka-overview",
	  "schemaVersion":39,
	  "tags":["kafka","prod"],
	  "__inputs":[{"name":"DS_PROMETHEUS","type":"datasource"}],
	  "templating":{"list":[{"name":"cluster","type":"query","query":"label_values(kafka_brokers, cluster)"}]},
	  "panels":[
	    {
	      "id":1,
	      "type":"timeseries",
	      "title":"Brokers",
	      "datasource":{"type":"prometheus","uid":"${DS_PROMETHEUS}"},
	      "gridPos":{"x":0,"y":0,"w":12,"h":8},
	      "targets":[
	        {"refId":"A","expr":"sum(kafka_brokers)","legendFormat":"brokers"},
	        {"refId":"B","expr":"sum(rate(kafka_server_brokertopicmetrics_messages_in_total[5m]))"}
	      ]
	    }
	  ]
	}`)
	got, err := ImportJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	if got.Report.UID != "kafka-overview" || got.Report.Title != "Kafka Overview" {
		t.Fatalf("report = %+v", got.Report)
	}
	if len(got.Report.Components) != 1 || got.Report.Components[0] != (ComponentRef{
		Kind: "middleware", Component: "kafka", Relation: "auto", Role: "related",
	}) {
		t.Fatalf("components = %+v", got.Report.Components)
	}
	if _, ok := got.Doc["__inputs"]; ok {
		t.Fatal("__inputs was not stripped")
	}
	if int(asFloat(got.Doc["schemaVersion"])) != ClassicSchemaVersion {
		t.Fatalf("schemaVersion = %v", got.Doc["schemaVersion"])
	}
	panels := got.Doc["panels"].([]any)
	panel := panels[0].(map[string]any)
	ds := panel["datasource"].(map[string]any)
	if ds["uid"] != "prometheus" || ds["type"] != "prometheus" {
		t.Fatalf("datasource = %#v", ds)
	}

	exported := ExportJSON(got.Doc)
	if _, ok := exported["x_obs"]; ok {
		t.Fatal("ExportJSON leaked x_obs")
	}
	if _, ok := exported["__inputs"]; ok {
		t.Fatal("ExportJSON leaked __inputs")
	}
	if exported["title"] != "Kafka Overview" {
		t.Fatalf("export title = %#v", exported["title"])
	}
}

func TestImportRejectsInvalidDocuments(t *testing.T) {
	cases := []struct {
		name string
		raw  string
		want string
	}{
		{"bad json", `{`, "不是合法 JSON"},
		{"missing title", `{"schemaVersion":42,"panels":[]}`, "title 不能为空"},
		{"tags type", `{"title":"x","tags":"x"}`, "tags 必须是字符串数组"},
		{"tag long", `{"title":"x","tags":["` + strings.Repeat("x", 51) + `"]}`, "超过 50"},
		{"v2", `{"apiVersion":"dashboard.grafana.app/v2","title":"x"}`, "V2 Kubernetes"},
		{"new schema", `{"title":"x","schemaVersion":43}`, "高于当前支持"},
		{"bad uid", `{"title":"x","uid":"has space"}`, "uid 非法"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := ImportJSON([]byte(tc.raw))
			if err == nil || !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("err = %v, want contains %q", err, tc.want)
			}
		})
	}
}

func TestImportMigratesAliasesClampsGridAndPreservesUnknown(t *testing.T) {
	raw := []byte(`{
	  "title":"Legacy",
	  "panels":[
	    {"id":3,"type":"singlestat","gridPos":{"x":20,"y":0,"w":8,"h":4},"targets":[]},
	    {"id":3,"type":"graph","gridPos":{"x":0,"y":4,"w":24,"h":8},"targets":[]},
	    {"type":"clock","gridPos":{"x":0,"y":12,"w":4,"h":3},"options":{"keep":"me"},
	     "transformations":[{"id":"organize","options":{}},{"id":"futureLookup","options":{}}],"targets":[]}
	  ]
	}`)
	got, err := ImportJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	if got.Report.UID == "" || got.Report.UID[:5] != "dash_" {
		t.Fatalf("generated uid = %q", got.Report.UID)
	}
	panels := got.Doc["panels"].([]any)
	if panels[0].(map[string]any)["type"] != "stat" {
		t.Fatalf("singlestat type = %#v", panels[0].(map[string]any)["type"])
	}
	if panels[1].(map[string]any)["type"] != "timeseries" {
		t.Fatalf("graph type = %#v", panels[1].(map[string]any)["type"])
	}
	if panels[1].(map[string]any)["id"] == panels[0].(map[string]any)["id"] {
		t.Fatal("duplicate panel id was not regenerated")
	}
	g := panels[0].(map[string]any)["gridPos"].(map[string]any)
	if asFloat(g["x"])+asFloat(g["w"]) > 24 {
		t.Fatalf("grid overflows: %#v", g)
	}
	unknown := panels[2].(map[string]any)
	if unknown["type"] != "clock" {
		t.Fatal("unknown panel type was not preserved")
	}
	if unknown["options"].(map[string]any)["keep"] != "me" {
		t.Fatal("unknown panel options were not preserved")
	}
	var hasTransformWarning bool
	for _, w := range got.Report.Warnings {
		if w.Code == "transformations_not_supported" {
			hasTransformWarning = true
			if !strings.HasSuffix(w.Path, ".transformations[1]") {
				t.Fatalf("known transformation was reported: %+v", w)
			}
		}
	}
	if !hasTransformWarning {
		t.Fatalf("warnings = %+v, want transformations warning", got.Report.Warnings)
	}
	encoded, _ := json.Marshal(ExportJSON(got.Doc))
	if !strings.Contains(string(encoded), `"clock"`) || !strings.Contains(string(encoded), `"keep":"me"`) {
		t.Fatalf("round trip lost unknown panel: %s", encoded)
	}
}

func TestImportAcceptsKnownTransformationsAndMigratesLegacyFields(t *testing.T) {
	raw := []byte(`{
	  "title":"Legacy rows",
	  "rows":[{
	    "title":"Old row",
	    "panels":[{
	      "type":"table-old",
	      "title":"Table",
	      "displayMode":"color-background",
	      "hideFrom":{"viz":true,"legend":false,"tooltip":false},
	      "transformations":[
	        {"id":"organize","options":{}},
	        {"id":"filterFieldsByName","options":{}}
	      ],
	      "targets":[]
	    }]
	  }]
	}`)
	got, err := ImportJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	panels := got.Doc["panels"].([]any)
	if len(panels) != 1 || panels[0].(map[string]any)["type"] != "row" {
		t.Fatalf("flattened rows = %#v", panels)
	}
	row := panels[0].(map[string]any)
	child := row["panels"].([]any)[0].(map[string]any)
	if child["type"] != "table" {
		t.Fatalf("legacy table type = %#v", child["type"])
	}
	hideFrom := child["hideFrom"].(map[string]any)
	if hideFrom["tooltip"] != true {
		t.Fatalf("hideFrom = %#v", hideFrom)
	}
	options := child["options"].(map[string]any)
	if options["cellOptions"].(map[string]any)["type"] != "color-background" {
		t.Fatalf("cellOptions = %#v", options["cellOptions"])
	}
	for _, warning := range got.Report.Warnings {
		if warning.Code == "transformations_not_supported" {
			t.Fatalf("known transformations should not warn: %+v", warning)
		}
	}
}

func TestDetectComponentsUsesMetricsNotTitle(t *testing.T) {
	doc := map[string]any{
		"title": "Kafka but actually hosts",
		"panels": []any{
			map[string]any{
				"type": "timeseries",
				"targets": []any{
					map[string]any{"expr": `100 * (1 - avg(rate(node_cpu_seconds_total{mode="idle"}[5m])))`},
				},
			},
		},
	}
	got := DetectComponents(doc)
	if len(got) != 1 || got[0].Kind != "host" || got[0].Component != "linux" {
		t.Fatalf("components = %+v", got)
	}
}

func TestImportReferenceFixtureReportsCleanAndRoundTrips(t *testing.T) {
	raw := []byte(`{
	  "title":"API 概览（示例）",
	  "uid":"api-overview-demo",
	  "schemaVersion":42,
	  "editable":true,
	  "time":{"from":"now-6h","to":"now"},
	  "refresh":"1m",
	  "__inputs":[{"name":"DS_PROMETHEUS","type":"datasource"}],
	  "templating":{"list":[{
	    "type":"query","name":"service","label":"服务","query":"label_values(up, job)",
	    "includeAll":true,"multi":true,"sort":1,"hide":0,"refresh":1
	  }]},
	  "panels":[
	    {"id":1,"type":"row","title":"服务","collapsed":false,"gridPos":{"x":0,"y":0,"w":24,"h":1},"panels":[]},
	    {
	      "id":2,"type":"timeseries","title":"请求速率",
	      "datasource":{"type":"prometheus","uid":"${DS_PROMETHEUS}"},
	      "gridPos":{"x":0,"y":1,"w":16,"h":8},
	      "targets":[{"refId":"A","expr":"sum(rate(http_requests_total{job=~\"$service\"}[5m]))","legendFormat":"{{job}}"}],
	      "fieldConfig":{"defaults":{"unit":"reqps","min":0,"thresholds":{"mode":"absolute","steps":[{"color":"green","value":null}]}},"overrides":[]},
	      "options":{"legend":{"displayMode":"list","placement":"bottom","calcs":["lastNotNull","max"]},"tooltip":{"mode":"multi","sort":"desc"}}
	    },
	    {
	      "id":3,"type":"stat","title":"在线实例",
	      "gridPos":{"x":16,"y":1,"w":8,"h":8},
	      "targets":[{"refId":"A","expr":"sum(up)"}],
	      "fieldConfig":{"defaults":{"unit":"none","thresholds":{"mode":"absolute","steps":[{"color":"red","value":null},{"color":"green","value":1}]}},"overrides":[]},
	      "options":{"colorMode":"value","graphMode":"area","textMode":"auto","justifyMode":"auto","orientation":"auto","reduceOptions":{"calcs":["lastNotNull"],"fields":"","values":false}}
	    }
	  ]
	}`)
	first, err := ImportJSON(raw)
	if err != nil {
		t.Fatal(err)
	}
	if len(first.Report.Warnings) != 0 || len(first.Report.Blocked) != 0 {
		t.Fatalf("reference fixture should import cleanly: warnings=%+v blocked=%+v", first.Report.Warnings, first.Report.Blocked)
	}
	if first.Report.Applied["panels"] != 3 || first.Report.Applied["rows"] != 1 ||
		first.Report.Applied["variables"] != 1 {
		t.Fatalf("applied = %#v", first.Report.Applied)
	}
	exported := ExportJSON(first.Doc)
	if _, ok := exported["x_obs"]; ok {
		t.Fatal("x_obs leaked into export")
	}
	encoded, err := json.Marshal(exported)
	if err != nil {
		t.Fatal(err)
	}
	second, err := ImportJSON(encoded)
	if err != nil {
		t.Fatal(err)
	}
	secondEncoded, err := json.Marshal(ExportJSON(second.Doc))
	if err != nil {
		t.Fatal(err)
	}
	if string(encoded) != string(secondEncoded) {
		t.Fatalf("export round trip drifted:\n%s\n---\n%s", encoded, secondEncoded)
	}
}

func TestImportInvalidGridPosKeepsSubsequentPanels(t *testing.T) {
	raw := map[string]any{
		"title": "gridpos", "uid": "gridpos-test", "schemaVersion": 42,
		"panels": []any{
			map[string]any{"id": 1, "type": "stat", "title": "bad", "gridPos": "not-an-object"},
			map[string]any{"id": 2, "type": "stat", "title": "good", "gridPos": map[string]any{"x": 0, "y": 0, "w": 12, "h": 6}},
		},
	}
	body, err := json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	got, err := ImportJSON(body)
	if err != nil {
		t.Fatal(err)
	}
	panels, _ := got.Doc["panels"].([]any)
	if len(panels) != 2 {
		t.Fatalf("panels = %d, want 2 (invalid gridPos must not drop later panels)", len(panels))
	}
	if len(got.Report.Blocked) == 0 || got.Report.Blocked[0].Code != "invalid_grid_pos" {
		t.Fatalf("blocked = %+v, want invalid_grid_pos", got.Report.Blocked)
	}
}

func TestIdentifyMetricAndValidComponentMatchRegistry(t *testing.T) {
	cases := map[string]string{
		"kafka_brokers": "kafka", "redis_up": "redis", "pg_up": "postgres",
		"mysql_up": "mysql", "node_load1": "linux", "container_cpu": "kubernetes",
	}
	for metric, want := range cases {
		refs := identifyMetric(metric)
		if len(refs) != 1 || refs[0].Component != want {
			t.Fatalf("identifyMetric(%q) = %+v, want %s", metric, refs, want)
		}
	}
	if refs := identifyMetric("mongodb_up"); len(refs) != 0 {
		t.Fatalf("unregistered mongodb component inferred: %+v", refs)
	}
	for _, bad := range [][2]string{{"db", "mongodb"}, {"db", "doris"}, {"middleware", "nginx"}, {"middleware", "rabbitmq"}} {
		if IsValidComponent(bad[0], bad[1]) {
			t.Fatalf("IsValidComponent(%q,%q) should be false (not in registry)", bad[0], bad[1])
		}
	}
}
