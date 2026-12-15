package api

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestParseRangeRejectsUnparseableBounds(t *testing.T) {
	for _, q := range []string{"from=x", "to=x"} {
		r := httptest.NewRequest(http.MethodGet, "/api/v1/traces?"+q, nil)
		if _, _, err := parseRange(r); err == nil {
			t.Fatalf("%s: expected error", q)
		}
	}
}

func TestParseRangeRelativeTo(t *testing.T) {
	r := httptest.NewRequest(http.MethodGet, "/api/v1/traces?from=30d&to=1d", nil)
	from, to, err := parseRange(r)
	if err != nil {
		t.Fatal(err)
	}
	now := time.Now().UnixMilli()
	if to < now-25*3600_000 || to > now-23*3600_000 {
		t.Fatalf("to=%d not ~1d ago", to)
	}
	if from > to || to-from != 30*86400_000 {
		t.Fatalf("from=%d to=%d span=%d", from, to, to-from)
	}
}

func TestTracesResponseEchoesAppliedLimit(t *testing.T) {
	s := newTracesServer()
	r := httptest.NewRequest(http.MethodGet, "/api/v1/traces?limit=abc&from=1h", nil)
	w := httptest.NewRecorder()
	s.handleTraces(w, r)
	if w.Code != http.StatusOK {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
	if !strings.Contains(w.Body.String(), `"limit":50`) {
		t.Fatalf("body=%s, want applied limit 50", w.Body.String())
	}
}

func TestSeriesRejectsBadStep(t *testing.T) {
	for _, v := range []string{"0", "-1", "1", "999999999999", "abc"} {
		s := newTracesServer()
		r := httptest.NewRequest(http.MethodGet, "/api/v1/series?from=1h&step_ms="+v, nil)
		w := httptest.NewRecorder()
		s.handleSeries(w, r)
		if w.Code != http.StatusBadRequest {
			t.Fatalf("step_ms=%s status=%d body=%s", v, w.Code, w.Body.String())
		}
	}
}

func TestProblemsRejectsBadStatus(t *testing.T) {
	s := newTracesServer()
	r := httptest.NewRequest(http.MethodGet, "/api/v1/problems?from=1h&status=evil", nil)
	w := httptest.NewRecorder()
	s.handleProblems(w, r)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("status=%d body=%s", w.Code, w.Body.String())
	}
}
