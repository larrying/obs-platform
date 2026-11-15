package clickhouse

import (
	"strings"
	"testing"
)

func TestEmbeddedSchemaParses(t *testing.T) {
	stmts := splitStatements(singleSchema)
	if len(stmts) < 10 {
		t.Fatalf("expected the full DDL, got %d statements", len(stmts))
	}
	if !strings.HasPrefix(stmts[0], "CREATE DATABASE IF NOT EXISTS") {
		t.Errorf("first statement = %q", stmts[0][:40])
	}
	for _, s := range stmts {
		if strings.Contains(s, "--") {
			// A comment inside a statement would break the naive splitter.
			t.Errorf("comment leaked into a statement: %q", s[:40])
		}
		if strings.Contains(s, "'") && strings.Contains(s, ";") {
			t.Errorf("semicolon inside a string literal: %q", s[:60])
		}
	}
	// Every statement must be idempotent: the DDL runs on each empty start.
	for _, s := range stmts {
		up := strings.ToUpper(s)
		if !strings.Contains(up, "IF NOT EXISTS") && !strings.HasPrefix(up, "ALTER TABLE") {
			t.Errorf("statement is not idempotent: %q", s[:60])
		}
	}
}
