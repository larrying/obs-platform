package doris

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strings"

	"github.com/obsplatform/obs/server/internal/store"
)

var _ store.APMStore = (*DB)(nil)

func apmTenant(v string) string {
	if strings.TrimSpace(v) == "" {
		return "default"
	}
	return v
}

func (d *DB) CreateFunnel(ctx context.Context, f *store.Funnel) error {
	if f == nil {
		return errors.New("funnel is nil")
	}
	f.Tenant = apmTenant(f.Tenant)
	stepsJSON, _ := json.Marshal(f.Steps)
	tagsJSON, _ := json.Marshal(f.Tags)
	if f.Version <= 0 {
		f.Version = 1
	}
	_, err := d.db.ExecContext(ctx, "INSERT INTO `trace_funnels` "+
		"(`id`,`tenant`,`funnel_name`,`description`,`tags_json`,`steps_json`,`version`,`created_at_ms`,`updated_at_ms`,`created_by`,`updated_by`) "+
		"VALUES (?,?,?,?,?,?,?,?,?,?,?)",
		f.FunnelID, f.Tenant, f.FunnelName, f.Description, string(tagsJSON), string(stepsJSON),
		f.Version, f.CreatedAt, f.UpdatedAt, f.CreatedBy, f.UpdatedBy)
	return err
}

func scanDorisFunnel(row interface{ Scan(...any) error }) (*store.Funnel, error) {
	var f store.Funnel
	var tagsJSON, stepsJSON string
	if err := row.Scan(&f.FunnelID, &f.Tenant, &f.FunnelName, &f.Description, &tagsJSON, &stepsJSON,
		&f.Version, &f.CreatedAt, &f.UpdatedAt, &f.CreatedBy, &f.UpdatedBy); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return nil, store.ErrFunnelNotFound
		}
		return nil, err
	}
	_ = json.Unmarshal([]byte(tagsJSON), &f.Tags)
	_ = json.Unmarshal([]byte(stepsJSON), &f.Steps)
	if f.Steps == nil {
		f.Steps = []store.FunnelStep{}
	}
	if f.Tags == nil {
		f.Tags = []string{}
	}
	return &f, nil
}

func (d *DB) GetFunnel(ctx context.Context, tenant, id string) (*store.Funnel, error) {
	tenant = apmTenant(tenant)
	row := d.db.QueryRowContext(ctx, "SELECT `id`,`tenant`,`funnel_name`,`description`,`tags_json`,`steps_json`,`version`,"+
		"`created_at_ms`,`updated_at_ms`,`created_by`,`updated_by` FROM `trace_funnels` WHERE `tenant`=? AND `id`=?", tenant, id)
	return scanDorisFunnel(row)
}

func (d *DB) ListFunnels(ctx context.Context, tenant, q, sortKey, dir string, limit, offset int) ([]*store.Funnel, int64, error) {
	tenant = apmTenant(tenant)
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}
	where := "`tenant`=?"
	args := []any{tenant}
	if s := strings.TrimSpace(q); s != "" {
		where += " AND (lower(`funnel_name`) LIKE ? OR lower(`description`) LIKE ?)"
		like := "%" + strings.ToLower(s) + "%"
		args = append(args, like, like)
	}
	var total int64
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM `trace_funnels` WHERE "+where, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	order := "`updated_at_ms`"
	switch strings.ToLower(strings.TrimSpace(sortKey)) {
	case "created_at":
		order = "`created_at_ms`"
	case "name", "funnel_name":
		order = "lower(`funnel_name`)"
	}
	if strings.EqualFold(dir, "asc") {
		order += " ASC"
	} else {
		order += " DESC"
	}
	rows, err := d.db.QueryContext(ctx, "SELECT `id`,`tenant`,`funnel_name`,`description`,`tags_json`,`steps_json`,`version`,"+
		"`created_at_ms`,`updated_at_ms`,`created_by`,`updated_by` FROM `trace_funnels` WHERE "+where+
		" ORDER BY "+order+" LIMIT ? OFFSET ?", append(args, limit, offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []*store.Funnel{}
	for rows.Next() {
		f, err := scanDorisFunnel(rows)
		if err != nil {
			return nil, 0, err
		}
		out = append(out, f)
	}
	return out, total, rows.Err()
}

func (d *DB) UpdateFunnel(ctx context.Context, f *store.Funnel, expectedVersion int) (*store.Funnel, error) {
	if f == nil {
		return nil, errors.New("funnel is nil")
	}
	f.Tenant = apmTenant(f.Tenant)
	if expectedVersion <= 0 {
		expectedVersion = f.Version
	}
	stepsJSON, _ := json.Marshal(f.Steps)
	tagsJSON, _ := json.Marshal(f.Tags)
	// Doris MOW does not expose "where version=?" optimistic update with a
	// reliable affected-rows count via every proxy; read-check-write is used.
	current, err := d.GetFunnel(ctx, f.Tenant, f.FunnelID)
	if errors.Is(err, store.ErrFunnelNotFound) {
		return nil, store.ErrFunnelNotFound
	}
	if err != nil {
		return nil, err
	}
	if current.Version != expectedVersion {
		return nil, &store.FunnelVersionConflict{CurrentVersion: current.Version}
	}
	_, err = d.db.ExecContext(ctx, "INSERT INTO `trace_funnels` (`id`,`tenant`,`funnel_name`,`description`,`tags_json`,`steps_json`,`version`,"+
		"`created_at_ms`,`updated_at_ms`,`created_by`,`updated_by`) VALUES (?,?,?,?,?,?,?,?,?,?,?)",
		f.FunnelID, f.Tenant, f.FunnelName, f.Description, string(tagsJSON), string(stepsJSON),
		expectedVersion+1, current.CreatedAt, f.UpdatedAt, current.CreatedBy, f.UpdatedBy)
	if err != nil {
		return nil, fmt.Errorf("doris: update funnel: %w", err)
	}
	return d.GetFunnel(ctx, f.Tenant, f.FunnelID)
}

func (d *DB) DeleteFunnel(ctx context.Context, tenant, id string) error {
	tenant = apmTenant(tenant)
	if _, err := d.GetFunnel(ctx, tenant, id); err != nil {
		return err
	}
	_, err := d.db.ExecContext(ctx, "DELETE FROM `trace_funnels` WHERE `tenant`=? AND `id`=?", tenant, id)
	return err
}

func (d *DB) ListExceptionGroups(ctx context.Context, tenant string, f store.Filter, q, service, exceptionType, sortKey, order string, limit, offset int) ([]store.ExceptionGroup, int64, error) {
	tenant = apmTenant(tenant)
	if groups, ok := d.exceptionGroupsFromRollup(ctx, tenant, f); ok {
		filtered := store.FilterExceptionGroupsByTags(groups, q, service, exceptionType, f.Tags)
		store.SortExceptionGroups(filtered, sortKey, order)
		page, total := store.PaginateExceptionGroups(filtered, limit, offset)
		return page, total, nil
	}
	return store.CollectExceptionGroupsSorted(ctx, d, tenant, f, q, service, exceptionType, sortKey, order, limit, offset)
}

func (d *DB) exceptionGroupsFromRollup(ctx context.Context, tenant string, f store.Filter) ([]store.ExceptionGroup, bool) {
	from, to := f.FromMs, f.ToMs
	if from <= 0 {
		from = 0
	}
	if to <= 0 {
		to = 4_000_000_000_000
	}
	where := "`tenant`=? AND `bucket_ms`>=? AND `bucket_ms`<=?"
	args := []any{tenant, from - 60_000, to}
	if f.Env != "" {
		where += " AND `env`=?"
		args = append(args, f.Env)
	}
	if f.Namespace != "" {
		where += " AND `namespace`=?"
		args = append(args, f.Namespace)
	}
	var n int64
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM `exception_groups_1m` WHERE "+where, args...).Scan(&n); err != nil || n == 0 {
		return nil, false
	}
	rows, err := d.db.QueryContext(ctx, "SELECT `group_id`,`exception_type`,`exception_message`,`service`,`span_name`,"+
		"SUM(`count`),MIN(`first_seen_ms`),MAX(`last_seen_ms`),MAX(`sample_trace_id`),MAX(`sample_span_id`),MAX(`sample_error_id`) "+
		"FROM `exception_groups_1m` WHERE "+where+" GROUP BY `group_id`,`exception_type`,`exception_message`,`service`,`span_name`", args...)
	if err != nil {
		return nil, false
	}
	defer rows.Close()
	out := []store.ExceptionGroup{}
	for rows.Next() {
		var g store.ExceptionGroup
		if err := rows.Scan(&g.GroupID, &g.ExceptionType, &g.ExceptionMessage, &g.Service, &g.SpanName,
			&g.Count, &g.FirstSeenMs, &g.LastSeenMs, &g.SampleTraceID, &g.SampleSpanID, &g.ErrorID); err != nil {
			return nil, false
		}
		g.TimestampMs = g.LastSeenMs
		out = append(out, g)
	}
	if rows.Err() != nil {
		return nil, false
	}
	return out, true
}

func (d *DB) CountExceptionGroups(ctx context.Context, tenant string, f store.Filter, q, service, exceptionType string) (int64, error) {
	_, total, err := d.ListExceptionGroups(ctx, tenant, f, q, service, exceptionType, "count", "desc", 1, 0)
	return total, err
}

func (d *DB) GetExceptionEvent(ctx context.Context, tenant, traceID, spanID string) (*store.ExceptionEvent, error) {
	if strings.TrimSpace(tenant) == "" {
		tenant = "default"
	}
	if strings.TrimSpace(traceID) == "" {
		return nil, store.ErrNotFound
	}
	ff := store.Filter{Tenant: tenant, TraceID: traceID, SpanID: spanID, FromMs: 0, ToMs: 4_000_000_000_000, Limit: 10}
	spans, _, err := d.ListSpans(ctx, ff)
	if err != nil {
		return nil, err
	}
	for _, sp := range spans {
		if sp == nil || sp.TraceID != traceID || sp.SpanID != spanID {
			continue
		}
		return store.ExceptionEventFromSpan(sp), nil
	}
	return nil, store.ErrNotFound
}

func (d *DB) GetGroupExceptionEvent(ctx context.Context, tenant, groupID string) (*store.ExceptionEvent, error) {
	return store.CollectGroupExceptionEvent(ctx, d, apmTenant(tenant), groupID)
}

func (d *DB) GetGroupExceptionEventAt(ctx context.Context, tenant, groupID string, timestamp int64) (*store.ExceptionEvent, error) {
	return store.CollectGroupExceptionEventAt(ctx, d, apmTenant(tenant), groupID, timestamp)
}

func (d *DB) NeighborExceptionEvents(ctx context.Context, tenant, groupID string, f store.Filter, timestamp int64, errorID string) (*store.ExceptionNeighbors, error) {
	return store.CollectExceptionNeighbors(ctx, d, apmTenant(tenant), groupID, timestamp, errorID)
}

func (d *DB) ServiceDependencies(ctx context.Context, f store.Filter, sample int) ([]store.DependencyEdge, error) {
	edges, _, err := d.serviceDependenciesMeta(ctx, f, sample)
	return edges, err
}

func (d *DB) ServiceDependenciesWithMeta(ctx context.Context, f store.Filter, sample int) ([]store.DependencyEdge, bool, error) {
	return d.serviceDependenciesMeta(ctx, f, sample)
}

func (d *DB) serviceDependenciesMeta(ctx context.Context, f store.Filter, sample int) ([]store.DependencyEdge, bool, error) {
	tenant := apmTenant(f.Tenant)
	from, to := f.FromMs, f.ToMs
	if from <= 0 {
		from = 0
	}
	if to <= 0 {
		to = 4_000_000_000_000
	}
	where := "`tenant`=? AND `bucket_ms`>=? AND `bucket_ms`<=?"
	args := []any{tenant, from, to}
	if f.Namespace != "" {
		where += " AND `namespace`=?"
		args = append(args, f.Namespace)
	}
	if f.Env != "" {
		where += " AND `env`=?"
		args = append(args, f.Env)
	}
	rows, err := d.db.QueryContext(ctx, "SELECT `parent_service`,`child_service`,`kind`,SUM(`calls`),SUM(`errors`),"+
		"COALESCE(MAX(`p99_ms`),0) FROM `service_dependency_1m` WHERE "+where+
		" GROUP BY `parent_service`,`child_service`,`kind`", args...)
	if err == nil {
		defer rows.Close()
		out := []store.DependencyEdge{}
		for rows.Next() {
			var e store.DependencyEdge
			if err := rows.Scan(&e.Parent, &e.Child, &e.Kind, &e.Calls, &e.Errors, &e.P99Ms); err != nil {
				edges, err := store.CollectServiceDependenciesFull(ctx, d, f)
				return edges, true, err
			}
			if e.Calls > 0 {
				e.ErrorRate = float64(e.Errors) / float64(e.Calls) * 100
			}
			out = append(out, e)
		}
		if err := rows.Err(); err != nil {
			edges, err := store.CollectServiceDependenciesFull(ctx, d, f)
			return edges, true, err
		}
		if len(out) > 0 {
			return out, false, nil
		}
	}
	edges, err := store.CollectServiceDependenciesFull(ctx, d, f)
	return edges, true, err
}
