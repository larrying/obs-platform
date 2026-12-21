package api

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/obsplatform/obs/server/internal/config"
)

func newInfraComponentTestServer(t *testing.T, promURL string) *Server {
	t.Helper()
	cfg := config.Default()
	cfg.Sources.PrometheusURL = promURL
	s := &Server{cfg: cfg, mux: http.NewServeMux()}
	s.infraComponentRoutes()
	return s
}

func infraMockProm(t *testing.T) *httptest.Server {
	t.Helper()
	write := func(w http.ResponseWriter, matrix bool) {
		w.Header().Set("Content-Type", "application/json")
		if matrix {
			_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"matrix","result":[
				{"metric":{"instance":"node-1"},"values":[[1700000000,"1"],[1700000060,"2"]]}
			]}}`)
			return
		}
		_, _ = io.WriteString(w, `{"status":"success","data":{"resultType":"vector","result":[
			{"metric":{"instance":"node-1","job":"node"},"value":[1700000000,"1"]}
		]}}`)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		switch r.URL.Path {
		case "/api/v1/query":
			write(w, false)
		case "/api/v1/query_range":
			write(w, true)
		default:
			t.Errorf("unexpected Prometheus path %q", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestInfraComponentRegistryAndCanonicalRoutes(t *testing.T) {
	s := newInfraComponentTestServer(t, infraMockProm(t).URL)
	ok := func(path string) *httptest.ResponseRecorder {
		rec := httptest.NewRecorder()
		s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, path, nil))
		if rec.Code != http.StatusOK {
			t.Fatalf("GET %s status=%d body=%s", path, rec.Code, rec.Body.String())
		}
		return rec
	}

	registry := ok("/api/v1/infra/host")
	var registryBody struct {
		Kind       string `json:"kind"`
		Components []struct {
			ID string `json:"id"`
		} `json:"components"`
	}
	if err := json.Unmarshal(registry.Body.Bytes(), &registryBody); err != nil {
		t.Fatal(err)
	}
	if registryBody.Kind != "host" || len(registryBody.Components) != 1 || registryBody.Components[0].ID != "linux" {
		t.Fatalf("registry = %+v", registryBody)
	}

	overview := ok("/api/v1/infra/host/linux/overview?from=6h")
	var overviewBody struct {
		Connected bool `json:"connected"`
		KPIs      []struct {
			Value *float64 `json:"value"`
		} `json:"kpis"`
		OverviewSeries []struct {
			Data []struct {
				Labels map[string]string `json:"labels"`
				Points [][2]any          `json:"points"`
			} `json:"data"`
		} `json:"overview_series"`
		Spec struct {
			InstanceCols []struct {
				ID string `json:"id"`
			} `json:"instance_cols"`
		} `json:"spec"`
	}
	if err := json.Unmarshal(overview.Body.Bytes(), &overviewBody); err != nil {
		t.Fatal(err)
	}
	if !overviewBody.Connected || len(overviewBody.KPIs) < 3 ||
		len(overviewBody.OverviewSeries) != len(overviewBody.KPIs) ||
		len(overviewBody.Spec.InstanceCols) == 0 {
		t.Fatalf("overview = %+v", overviewBody)
	}

	instances := ok("/api/v1/infra/host/linux/instances?from=6h&limit=5")
	var instanceBody struct {
		Total int `json:"total"`
		Items []struct {
			ID    string              `json:"id"`
			Value map[string]*float64 `json:"values"`
		} `json:"items"`
	}
	if err := json.Unmarshal(instances.Body.Bytes(), &instanceBody); err != nil {
		t.Fatal(err)
	}
	if instanceBody.Total != 1 || len(instanceBody.Items) != 1 || instanceBody.Items[0].ID != "node-1" {
		t.Fatalf("instances = %+v", instanceBody)
	}

	series := ok("/api/v1/infra/host/linux/instances/node-1/series?from=6h")
	var seriesBody struct {
		StepMs int64 `json:"step_ms"`
		Series []struct {
			ID   string `json:"id"`
			Data []any  `json:"data"`
		} `json:"series"`
	}
	if err := json.Unmarshal(series.Body.Bytes(), &seriesBody); err != nil {
		t.Fatal(err)
	}
	if seriesBody.StepMs <= 0 || len(seriesBody.Series) == 0 || len(seriesBody.Series[0].Data) == 0 {
		t.Fatalf("series = %+v", seriesBody)
	}

	for _, old := range []string{"/api/v1/infra/hosts", "/api/v1/infra/containers"} {
		rec := httptest.NewRecorder()
		s.mux.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, old, nil))
		if rec.Code != http.StatusNotFound {
			t.Fatalf("old alias %s status=%d body=%s", old, rec.Code, rec.Body.String())
		}
	}
}
