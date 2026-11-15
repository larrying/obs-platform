package clickhouse

import (
	"context"
	_ "embed"
	"fmt"
	"strings"
)

// Single-node DDL ships inside the binary so a plain `docker compose up` can
// bootstrap ClickHouse without bind-mounting SQL from the host. Cluster
// deployments (ReplicatedMergeTree + ON CLUSTER) still apply schema/cluster.sql
// by hand and set auto_schema=false.
//
//go:embed schema/single.sql
var singleSchema string

// applySchema runs the embedded single-node DDL statement by statement.
// Statements are idempotent (CREATE ... IF NOT EXISTS), so this is safe on every
// start; it only runs when the spans table is missing.
func (d *DB) applySchema(ctx context.Context) error {
	for _, stmt := range splitStatements(singleSchema) {
		if _, err := d.post(ctx, stmt, nil); err != nil {
			return fmt.Errorf("apply schema: %w", err)
		}
	}
	return nil
}

// splitStatements cuts the DDL on top-level semicolons and drops `--` comments.
// The embedded file has no semicolons inside string literals, which the test
// suite asserts.
func splitStatements(sql string) []string {
	var out []string
	var b strings.Builder
	for _, line := range strings.Split(sql, "\n") {
		if t := strings.TrimSpace(line); strings.HasPrefix(t, "--") || t == "" {
			continue
		}
		b.WriteString(line)
		b.WriteString("\n")
	}
	for _, chunk := range strings.Split(b.String(), ";") {
		if s := strings.TrimSpace(chunk); s != "" {
			out = append(out, s)
		}
	}
	return out
}
