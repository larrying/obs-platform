// Package doris implements store.Store on the Apache Doris analytics cluster
// (MySQL protocol). Control-plane data (prompts/datasets/settings/...) stays in
// SQLite (see internal/control); this package only serves the analytics plane.
//
// P1 骨架：连接、方言入口、核心 DDL 与全量接口占位。P2 起按计划把占位
// 方法逐组替换为真实实现（写入 → 列表/详情 → 聚合 → 评估 → 运维对象）。
package doris

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"embed"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/go-sql-driver/mysql"

	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/store"
)

//go:embed schema/001_core.sql
var coreSchema embed.FS

// DB is the Doris-backed analytics store.
type DB struct {
	db  *sql.DB
	dsn string

	// rollupMu 让分钟批单飞（对齐 SQLite 的 rollupMu）；写入侧不持有它。
	rollupMu sync.Mutex
}

var _ store.Store = (*DB)(nil)

// Open connects to the configured Doris FE (MySQL protocol) and optionally
// applies the embedded core schema. It fails fast: a wrong DSN, unreachable FE,
// or missing database should stop the process instead of serving 500s.
func Open(cfg config.StorageConfig) (*DB, error) {
	dsn := strings.TrimSpace(cfg.Doris.DSN)
	if dsn == "" {
		return nil, errors.New("doris: 未配置 OBS_DORIS_DSN（格式 user:pass@tcp(host:9030)/db?parseTime=true）")
	}
	mysqlCfg, err := mysql.ParseDSN(dsn)
	if err != nil {
		return nil, fmt.Errorf("doris: parse dsn: %w", err)
	}
	base, err := mysql.NewConnector(mysqlCfg)
	if err != nil {
		return nil, fmt.Errorf("doris: connector: %w", err)
	}
	var connector driver.Connector = base
	var init []string
	if n := cfg.Doris.ExecMemLimitBytes; n > 0 {
		init = append(init, fmt.Sprintf("SET exec_mem_limit=%d", n))
	}
	if n := cfg.Doris.ParallelTasks; n > 0 {
		init = append(init, fmt.Sprintf("SET parallel_pipeline_task_num=%d", n))
	}
	if n := cfg.Doris.QueryTimeoutSec; n > 0 {
		init = append(init, fmt.Sprintf("SET query_timeout=%d", n))
	}
	if len(init) > 0 {
		connector = &initConnector{base: base, stmts: init}
	}
	db := sql.OpenDB(connector)
	maxOpen := cfg.Doris.MaxOpenConns
	if maxOpen <= 0 {
		maxOpen = 8
	}
	db.SetMaxOpenConns(maxOpen)
	db.SetMaxIdleConns(maxOpen)
	db.SetConnMaxLifetime(30 * time.Minute)
	db.SetConnMaxIdleTime(5 * time.Minute)

	ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancel()
	if err := db.PingContext(ctx); err != nil {
		db.Close()
		return nil, fmt.Errorf("doris: ping（检查 FE 地址/账号/库是否存在）: %w", err)
	}
	d := &DB{db: db, dsn: dsn}
	if cfg.Doris.AutoSchema {
		// 已有表就跳过 DDL：既避免每次启动都跑 20+ 条 CREATE，也避免 FE 忙时
		// 把建表超时误判成启动失败。
		if !d.schemaReady(ctx) {
			schemaCtx, cancel := context.WithTimeout(context.Background(), 90*time.Second)
			defer cancel()
			if err := d.ApplySchema(schemaCtx); err != nil {
				db.Close()
				return nil, err
			}
		}
		migrateCtx, cancel := context.WithTimeout(context.Background(), 60*time.Second)
		defer cancel()
		if err := d.migrateCoreSchema(migrateCtx); err != nil {
			db.Close()
			return nil, err
		}
	}
	// 分区必须每次启动维护：跨天后要补新分区。失败只记日志，不阻塞启动。
	if cfg.Doris.AutoSchema {
		d.ensurePartitions(ctx)
	}
	return d, nil
}

// Close releases the connection pool.
func (d *DB) Close() error { return d.db.Close() }

// Ping reports whether the FE/BE pair still answers.
func (d *DB) Ping(ctx context.Context) error { return d.db.PingContext(ctx) }

// schemaReady 检查核心表是否已存在。
func (d *DB) schemaReady(ctx context.Context) bool {
	var n int
	err := d.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name IN ('spans','eval_scores')").Scan(&n)
	return err == nil && n == 2
}

// ApplySchema runs the embedded DDL statement by statement. Statements are
// idempotent (CREATE TABLE IF NOT EXISTS), so it is safe on every start.
func (d *DB) ApplySchema(ctx context.Context) error {
	raw, err := coreSchema.ReadFile("schema/001_core.sql")
	if err != nil {
		return fmt.Errorf("doris: read schema: %w", err)
	}
	for _, stmt := range splitStatements(string(raw)) {
		if _, err := d.db.ExecContext(ctx, stmt); err != nil {
			return fmt.Errorf("doris: apply schema: %w", err)
		}
	}
	return nil
}

type coreColumnMigration struct {
	table, column, ddl string
}

var coreColumnMigrations = []coreColumnMigration{
	{table: "spans", column: "app_id", ddl: "VARCHAR(128) NOT NULL DEFAULT ''"},
	{table: "spans", column: "app_mode", ddl: "VARCHAR(32) NOT NULL DEFAULT ''"},
	{table: "traces", column: "app_id", ddl: "VARCHAR(128) NOT NULL DEFAULT ''"},
	{table: "traces", column: "app_mode", ddl: "VARCHAR(32) NOT NULL DEFAULT ''"},
}

// migrateCoreSchema 给老表补新增列。Doris 的 CREATE TABLE IF NOT EXISTS 不会
// 修改已有表；ALTER ADD COLUMN 在部分版本还是异步任务，因此提交后再确认列真正出现。
func (d *DB) migrateCoreSchema(ctx context.Context) error {
	have, err := d.coreColumns(ctx)
	if err != nil {
		return fmt.Errorf("doris: inspect core columns: %w", err)
	}
	changed := false
	for _, m := range coreColumnMigrations {
		if have[m.table+"."+m.column] {
			continue
		}
		stmt := fmt.Sprintf("ALTER TABLE `%s` ADD COLUMN `%s` %s", m.table, m.column, m.ddl)
		if _, err := d.db.ExecContext(ctx, stmt); err != nil {
			// 并发启动时另一个实例可能已先补上同一列。
			now, checkErr := d.coreColumns(ctx)
			if checkErr == nil && now[m.table+"."+m.column] {
				continue
			}
			return fmt.Errorf("doris: add column %s.%s: %w", m.table, m.column, err)
		}
		changed = true
	}
	if !changed {
		return nil
	}
	ticker := time.NewTicker(500 * time.Millisecond)
	defer ticker.Stop()
	for {
		have, err = d.coreColumns(ctx)
		if err != nil {
			return fmt.Errorf("doris: verify core columns: %w", err)
		}
		allReady := true
		for _, m := range coreColumnMigrations {
			if !have[m.table+"."+m.column] {
				allReady = false
				break
			}
		}
		if allReady {
			return nil
		}
		select {
		case <-ctx.Done():
			return fmt.Errorf("doris: wait for core columns: %w", ctx.Err())
		case <-ticker.C:
		}
	}
}

func (d *DB) coreColumns(ctx context.Context) (map[string]bool, error) {
	rows, err := d.db.QueryContext(ctx,
		"SELECT table_name, column_name FROM information_schema.columns "+
			"WHERE table_schema = DATABASE() AND table_name IN ('spans','traces')")
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var table, column string
		if err := rows.Scan(&table, &column); err != nil {
			return nil, err
		}
		out[table+"."+column] = true
	}
	return out, rows.Err()
}

// splitStatements cuts DDL on top-level semicolons and drops `--` comments.
// The embedded file has no semicolons inside string literals (asserted in tests).
func splitStatements(sqlText string) []string {
	var lines []string
	for _, line := range strings.Split(sqlText, "\n") {
		t := strings.TrimSpace(line)
		if t == "" || strings.HasPrefix(t, "--") {
			continue
		}
		lines = append(lines, line)
	}
	var out []string
	for _, chunk := range strings.Split(strings.Join(lines, "\n"), ";") {
		if s := strings.TrimSpace(chunk); s != "" {
			out = append(out, s)
		}
	}
	return out
}
