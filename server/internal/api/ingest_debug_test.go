package api

import (
	"encoding/json"
	"net/http"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/config"
)

func TestIngestParseInvalidJSONReturnsChineseHint(t *testing.T) {
	s := &Server{cfg: config.Default()}
	rec := controlRequest(t, s.handleIngestParse, http.MethodPost, "/api/v1/ingest/parse",
		`{"body":"not-json","content_type":"application/json"}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", rec.Code, rec.Body.String())
	}
	var out struct {
		Errors []string `json:"errors"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatal(err)
	}
	if len(out.Errors) != 1 {
		t.Fatalf("want 1 error, got %+v", out.Errors)
	}
	msg := out.Errors[0]
	if strings.Contains(msg, "skipThreeBytes") || strings.Contains(msg, "otlp/json:") {
		t.Fatalf("raw decoder internals leaked: %q", msg)
	}
	if !strings.Contains(msg, "OTLP/JSON 格式不合法") {
		t.Fatalf("want Chinese format hint, got %q", msg)
	}
}
