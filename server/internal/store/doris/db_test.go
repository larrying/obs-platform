package doris

import "testing"

func TestSplitStatements(t *testing.T) {
	raw := "-- comment\nCREATE TABLE a (x INT);\n\n-- another\nCREATE TABLE b (y INT);\n"
	got := splitStatements(raw)
	if len(got) != 2 {
		t.Fatalf("got %d statements, want 2: %#v", len(got), got)
	}
	if got[0] != "CREATE TABLE a (x INT)" || got[1] != "CREATE TABLE b (y INT)" {
		t.Fatalf("unexpected statements: %#v", got)
	}
}

func TestCoreSchemaHasNoSemicolonsInLiterals(t *testing.T) {
	raw, err := coreSchema.ReadFile("schema/001_core.sql")
	if err != nil {
		t.Fatal(err)
	}
	// 分号只作为语句分隔符出现：DDL 的默认值里不应包含 ';'。
	for _, stmt := range splitStatements(string(raw)) {
		if want := "CREATE TABLE IF NOT EXISTS"; len(stmt) < len(want) || stmt[:len(want)] != want {
			t.Fatalf("statement does not start with %q: %.40q", want, stmt)
		}
	}
}
