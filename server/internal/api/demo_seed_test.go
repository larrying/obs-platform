package api

import (
	"testing"
	"time"
)

func TestBuildDemoSpansUsesInstanceEnv(t *testing.T) {
	spans := buildDemoSpans(time.Now(), "test")
	if len(spans) == 0 {
		t.Fatal("expected demo spans")
	}
	for _, s := range spans {
		if s.Env != "test" {
			t.Fatalf("demo span env = %q, want test", s.Env)
		}
	}
}

func TestBuildDemoSpansDefaultsToProd(t *testing.T) {
	spans := buildDemoSpans(time.Now(), "")
	if len(spans) == 0 {
		t.Fatal("expected demo spans")
	}
	for _, s := range spans {
		if s.Env != "prod" {
			t.Fatalf("demo span env = %q, want prod fallback", s.Env)
		}
	}
}
