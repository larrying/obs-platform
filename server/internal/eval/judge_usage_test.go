package eval

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

// newJudgeServer is an OpenAI-compatible endpoint that reports usage, which is
// what the self-cost ledger needs from every judge call.
func newJudgeServer(t *testing.T) *httptest.Server {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		if len(body) == 0 {
			t.Errorf("empty judge request")
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"choices":[{"message":{"content":"{\"score\":0.9,\"label\":\"good\",\"reason\":\"ok\"}"}}],`+
			`"usage":{"prompt_tokens":321,"completion_tokens":45}}`)
	}))
	t.Cleanup(srv.Close)
	return srv
}

func TestJudgeReportsUsage(t *testing.T) {
	srv := newJudgeServer(t)
	j := NewJudge(JudgeConfig{BaseURL: srv.URL, Model: "judge-mini", APIKey: "k"})
	var gotModel string
	var gotIn, gotOut int64
	j.SetUsage(func(model string, in, out int64) { gotModel, gotIn, gotOut = model, in, out })

	score, _, _, err := j.Score(context.Background(), "sys", "user")
	if err != nil {
		t.Fatalf("score: %v", err)
	}
	if score != 0.9 {
		t.Errorf("score = %v, want 0.9", score)
	}
	if gotModel != "judge-mini" || gotIn != 321 || gotOut != 45 {
		t.Errorf("usage = %q %d/%d, want judge-mini 321/45", gotModel, gotIn, gotOut)
	}
}

// The worker is what connects the judge to the platform's ledger; a judge the
// worker never saw must not silently bill the tenant tables either.
func TestWorkerBooksJudgeSpendToLedger(t *testing.T) {
	st, err := sqlite.Open(filepath.Join(t.TempDir(), "ledger.db"), 2, 4096, 5*time.Second)
	if err != nil {
		t.Fatalf("open store: %v", err)
	}
	t.Cleanup(func() { st.Close() })

	srv := newJudgeServer(t)
	j := NewJudge(JudgeConfig{BaseURL: srv.URL, Model: "judge-mini", APIKey: "k"})
	NewWorker(st, Config{Enabled: true}, j)

	now := time.Now().UnixMilli()
	if _, _, _, err := j.Score(context.Background(), "sys", "user"); err != nil {
		t.Fatalf("score: %v", err)
	}
	rows, err := st.AITokenSpendByCaller(context.Background(), now-60_000, time.Now().UnixMilli()+1)
	if err != nil {
		t.Fatalf("by caller: %v", err)
	}
	if len(rows) != 1 {
		t.Fatalf("rows = %d (%+v), want 1", len(rows), rows)
	}
	got := rows[0]
	if got.Caller != store.CallerEvalJudge || got.Calls != 1 || got.TokensIn != 321 || got.TokensOut != 45 {
		t.Errorf("ledger row = %+v", got)
	}
}
