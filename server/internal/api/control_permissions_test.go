package api

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/store"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

func newControlPermissionServer(t *testing.T) (*Server, *sqlite.DB) {
	t.Helper()
	db, err := sqlite.Open(filepath.Join(t.TempDir(), "obs.db"), 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatal(err)
	}
	ctl, err := control.Open(filepath.Join(t.TempDir(), "control.db"))
	if err != nil {
		_ = db.Close()
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = ctl.Close()
		_ = db.Close()
	})
	s := &Server{
		cfg: config.Default(), st: db, ctl: ctl, mux: http.NewServeMux(),
	}
	s.dashboardRoutes()
	s.savedViewRoutes()
	s.metricExtraRoutes()
	return s, db
}

func controlCall(
	t *testing.T,
	s *Server,
	user, role, method, path, body string,
) *httptest.ResponseRecorder {
	t.Helper()
	req := requestAs(httptest.NewRequest(method, path, strings.NewReader(body)), user, role)
	req.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	s.mux.ServeHTTP(rec, req)
	return rec
}

func TestControlPermissionMatrixSavedViewsAndAudit(t *testing.T) {
	s, db := newControlPermissionServer(t)

	// Dashboard lifecycle: admin create, ops update, service read-only.
	create := controlCall(t, s, "alice", "admin", http.MethodPost,
		"/api/v1/platform/dashboards",
		`{"title":"RBAC dashboard","doc":{"schemaVersion":42,"panels":[]}}`)
	if create.Code != http.StatusCreated {
		t.Fatalf("create status=%d body=%s", create.Code, create.Body.String())
	}
	var created struct {
		Dashboard control.DashboardRecord `json:"dashboard"`
	}
	if err := json.Unmarshal(create.Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	uid := created.Dashboard.UID
	update := controlCall(t, s, "oscar", "ops", http.MethodPut,
		"/api/v1/platform/dashboards/"+uid,
		`{"version":1,"message":"ops update","dashboard":{"uid":"`+uid+`","title":"Updated","schemaVersion":42,"panels":[]}}`)
	if update.Code != http.StatusOK {
		t.Fatalf("ops update status=%d body=%s", update.Code, update.Body.String())
	}
	if rec := controlCall(t, s, "dana", "dev", http.MethodPost,
		"/api/v1/platform/dashboards", `{"title":"blocked"}`); rec.Code != http.StatusForbidden {
		t.Fatalf("dev create status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := controlCall(t, s, "oscar", "ops", http.MethodPost,
		"/api/v1/platform/dashboards/import", `{"title":"blocked"}`); rec.Code != http.StatusForbidden {
		t.Fatalf("ops import status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := controlCall(t, s, "dana", "dev", http.MethodGet,
		"/api/v1/platform/dashboards/"+uid+"/export", ""); rec.Code != http.StatusForbidden {
		t.Fatalf("dev export status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := controlCall(t, s, "portal", "admin", http.MethodPost,
		"/api/v1/platform/dashboards", `{"title":"service blocked"}`); rec.Code != http.StatusForbidden {
		t.Fatalf("service create status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Star, clone, export, import and restore each expose the expected action.
	if rec := controlCall(t, s, "alice", "admin", http.MethodPut,
		"/api/v1/platform/dashboards/"+uid+"/star", ""); rec.Code != http.StatusOK {
		t.Fatalf("star status=%d body=%s", rec.Code, rec.Body.String())
	}
	clone := controlCall(t, s, "alice", "admin", http.MethodPost,
		"/api/v1/platform/dashboards/"+uid+"/clone", "")
	if clone.Code != http.StatusCreated {
		t.Fatalf("clone status=%d body=%s", clone.Code, clone.Body.String())
	}
	if rec := controlCall(t, s, "alice", "admin", http.MethodGet,
		"/api/v1/platform/dashboards/"+uid+"/export", ""); rec.Code != http.StatusOK {
		t.Fatalf("export status=%d body=%s", rec.Code, rec.Body.String())
	}
	restore := controlCall(t, s, "alice", "admin", http.MethodPost,
		"/api/v1/platform/dashboards/"+uid+"/versions/1/restore", `{"version":2}`)
	if restore.Code != http.StatusOK {
		t.Fatalf("restore status=%d body=%s", restore.Code, restore.Body.String())
	}
	imported := controlCall(t, s, "alice", "admin", http.MethodPost,
		"/api/v1/platform/dashboards/import?onConflict=clone",
		`{"title":"Imported RBAC","schemaVersion":42,"panels":[]}`)
	if imported.Code != http.StatusCreated {
		t.Fatalf("admin import status=%d body=%s", imported.Code, imported.Body.String())
	}

	// Overlay is admin/platform only; service credentials remain read-only.
	overlayBody := `{"description":"platform description","unit":"req"}`
	if rec := controlCall(t, s, "oscar", "ops", http.MethodPut,
		"/api/v1/metrics/http_requests_total/overlay", overlayBody); rec.Code != http.StatusForbidden {
		t.Fatalf("ops overlay status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := controlCall(t, s, "portal", "admin", http.MethodPut,
		"/api/v1/metrics/http_requests_total/overlay", overlayBody); rec.Code != http.StatusForbidden {
		t.Fatalf("service overlay status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := controlCall(t, s, "alice", "admin", http.MethodPut,
		"/api/v1/metrics/http_requests_total/overlay", overlayBody); rec.Code != http.StatusOK {
		t.Fatalf("admin overlay status=%d body=%s", rec.Code, rec.Body.String())
	}

	// Saved View ownership: dev writes own private view, cannot share it,
	// another dev cannot read it, while admin may create a readable shared view.
	own := controlCall(t, s, "dana", "dev", http.MethodPost, "/api/v1/saved-views",
		`{"name":"Dana view","source":"prometheus","visibility":"private","query_payload":{"queries":[]},"time_settings":{}}`)
	if own.Code != http.StatusCreated {
		t.Fatalf("dev saved view create status=%d body=%s", own.Code, own.Body.String())
	}
	var ownResp struct {
		View control.SavedView `json:"view"`
	}
	_ = json.Unmarshal(own.Body.Bytes(), &ownResp)
	share := controlCall(t, s, "dana", "dev", http.MethodPut,
		"/api/v1/saved-views/"+ownResp.View.ID,
		`{"name":"Dana view","source":"prometheus","visibility":"shared","version":1,"query_payload":{"queries":[]},"time_settings":{}}`)
	if share.Code != http.StatusForbidden {
		t.Fatalf("dev share status=%d body=%s", share.Code, share.Body.String())
	}
	if rec := controlCall(t, s, "dev2", "dev", http.MethodGet,
		"/api/v1/saved-views/"+ownResp.View.ID, ""); rec.Code != http.StatusForbidden {
		t.Fatalf("private saved view leaked status=%d body=%s", rec.Code, rec.Body.String())
	} else if strings.Contains(rec.Body.String(), "Dana view") {
		t.Fatalf("private saved view leaked its name: %s", rec.Body.String())
	}
	shared := controlCall(t, s, "alice", "admin", http.MethodPost, "/api/v1/saved-views",
		`{"name":"Shared view","source":"prometheus","visibility":"shared","query_payload":{"queries":[]},"time_settings":{}}`)
	if shared.Code != http.StatusCreated {
		t.Fatalf("shared create status=%d body=%s", shared.Code, shared.Body.String())
	}
	var sharedResp struct {
		View control.SavedView `json:"view"`
	}
	_ = json.Unmarshal(shared.Body.Bytes(), &sharedResp)
	if rec := controlCall(t, s, "dev2", "dev", http.MethodGet,
		"/api/v1/saved-views/"+sharedResp.View.ID, ""); rec.Code != http.StatusOK {
		t.Fatalf("shared view read status=%d body=%s", rec.Code, rec.Body.String())
	}
	if rec := controlCall(t, s, "dev2", "dev", http.MethodPost,
		"/api/v1/saved-views/"+sharedResp.View.ID+"/clone", ""); rec.Code != http.StatusCreated {
		t.Fatalf("shared view clone status=%d body=%s", rec.Code, rec.Body.String())
	}

	now := time.Now().UnixMilli()
	audits, err := db.AuditLog(context.Background(), store.Filter{
		FromMs: now - 3600_000, ToMs: now + 1000, Limit: 1000,
	})
	if err != nil {
		t.Fatal(err)
	}
	actions := map[string]bool{}
	for _, entry := range audits {
		actions[entry.Action] = true
	}
	for _, wanted := range []string{
		"dashboard.create", "dashboard.update", "dashboard.star",
		"dashboard.clone", "dashboard.export", "dashboard.import",
		"dashboard.version.restore", "metric.overlay.update",
		"saved_view.create", "saved_view.clone",
	} {
		if !actions[wanted] {
			t.Errorf("missing audit action %q; got %#v", wanted, actions)
		}
	}
}
