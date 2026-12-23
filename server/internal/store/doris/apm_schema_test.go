package doris

import (
	"strings"
	"testing"
)

func TestCoreSchemaContainsAPMTablesAndCanonicalColumns(t *testing.T) {
	raw, err := coreSchema.ReadFile("schema/001_core.sql")
	if err != nil {
		t.Fatal(err)
	}
	s := string(raw)
	for _, want := range []string{
		"CREATE TABLE IF NOT EXISTS `trace_funnels`",
		"CREATE TABLE IF NOT EXISTS `service_dependency_1m`",
		"CREATE TABLE IF NOT EXISTS `exception_groups_1m`",
		"`is_root` INT NOT NULL DEFAULT 0",
		"`is_entry_point` TINYINT NOT NULL DEFAULT 0",
		"`kind_mask` INT NOT NULL DEFAULT 0",
	} {
		if !strings.Contains(s, want) {
			t.Fatalf("schema missing %q", want)
		}
	}
}
