package sqlite

import (
	"context"
	"database/sql"
	"encoding/json"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// rebuildAPMRollupMinuteTx replaces the APM rollup rows for one minute bucket
// from the raw spans. It is called by the regular rollup worker and also by
// InsertSpans for the touched minutes so service map / exception lists never
// have to rely on a 300-trace sample.
func rebuildAPMRollupMinuteTx(ctx context.Context, tx *sql.Tx, from, to int64) error {
	if _, err := tx.ExecContext(ctx, `DELETE FROM service_dependency_1m WHERE bucket_ms=?`, from); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM exception_groups_1m WHERE bucket_ms=?`, from); err != nil {
		return err
	}

	// Service → service dependency edges (parent span service -> child span service).
	rows, err := tx.QueryContext(ctx, `SELECT c.tenant, c.env, COALESCE(c.namespace,''), p.service, c.service,
		c.status, c.duration_ms FROM spans c JOIN spans p ON p.tenant=c.tenant AND p.trace_id=c.trace_id AND p.span_id=c.parent_id
		WHERE c.start_ms>=? AND c.start_ms<? AND p.service<>'' AND c.service<>'' AND p.service<>c.service`, from, to)
	if err != nil {
		return err
	}
	type depKey struct{ tenant, env, ns, parent, child string }
	type depAgg struct {
		calls, errors, sum int64
		durs               []float64
	}
	deps := map[depKey]*depAgg{}
	for rows.Next() {
		var k depKey
		var status string
		var dur int64
		if err := rows.Scan(&k.tenant, &k.env, &k.ns, &k.parent, &k.child, &status, &dur); err != nil {
			rows.Close()
			return err
		}
		a := deps[k]
		if a == nil {
			a = &depAgg{}
			deps[k] = a
		}
		a.calls++
		if status == string(model.StatusError) {
			a.errors++
		}
		a.sum += dur
		a.durs = append(a.durs, float64(dur))
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return err
	}
	rows.Close()
	now := time.Now().UnixMilli()
	for k, a := range deps {
		sort.Float64s(a.durs)
		idx := int(float64(len(a.durs))*0.99+0.999999) - 1
		if idx < 0 {
			idx = 0
		}
		if idx >= len(a.durs) {
			idx = len(a.durs) - 1
		}
		p99 := 0.0
		if len(a.durs) > 0 {
			p99 = a.durs[idx]
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO service_dependency_1m
			(bucket_ms,tenant,env,namespace,parent_service,child_service,kind,calls,errors,sum_duration_ms,p99_ms,updated_ms)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, from, k.tenant, k.env, k.ns, k.parent, k.child, "call",
			a.calls, a.errors, a.sum, p99, now); err != nil {
			return err
		}
	}

	// Exception groups for the minute.
	erows, err := tx.QueryContext(ctx, `SELECT tenant, env, COALESCE(namespace,''), trace_id, span_id, start_ms,
		service, name, status, error_type, error_msg, attrs, events FROM spans
		WHERE start_ms>=? AND start_ms<? AND status='error'`, from, to)
	if err != nil {
		return err
	}
	type excKey struct{ tenant, env, ns, group string }
	type excAgg struct {
		g               store.ExceptionGroup
		tenant, env, ns string
	}
	groups := map[excKey]*excAgg{}
	for erows.Next() {
		var tenant, env, ns, traceID, spanID, service, name, status, errType, errMsg, attrsRaw, eventsRaw string
		var start int64
		if err := erows.Scan(&tenant, &env, &ns, &traceID, &spanID, &start, &service, &name, &status, &errType, &errMsg, &attrsRaw, &eventsRaw); err != nil {
			erows.Close()
			return err
		}
		sp := &model.Span{Tenant: tenant, Env: env, Namespace: ns, TraceID: traceID, SpanID: spanID,
			StartMs: start, Service: service, Name: name, Status: model.Status(status), ErrorType: errType, ErrorMsg: errMsg}
		if strings.TrimSpace(attrsRaw) != "" {
			_ = json.Unmarshal([]byte(attrsRaw), &sp.Attrs)
		}
		if strings.TrimSpace(eventsRaw) != "" {
			_ = json.Unmarshal([]byte(eventsRaw), &sp.Events)
		}
		ev := store.ExceptionEventFromSpan(sp)
		k := excKey{tenant, env, ns, ev.GroupID}
		a := groups[k]
		if a == nil {
			a = &excAgg{tenant: tenant, env: env, ns: ns, g: store.ExceptionGroup{
				GroupID: ev.GroupID, ExceptionType: ev.ExceptionType, ExceptionMessage: ev.ExceptionMessage,
				Service: ev.Service, SpanName: ev.SpanName,
				FirstSeenMs: ev.TimestampMs, LastSeenMs: ev.TimestampMs,
				ErrorID: ev.ErrorID, TimestampMs: ev.TimestampMs,
				SampleTraceID: ev.TraceID, SampleSpanID: ev.SpanID,
			}}
			groups[k] = a
		}
		a.g.Count++
		if ev.TimestampMs < a.g.FirstSeenMs {
			a.g.FirstSeenMs = ev.TimestampMs
		}
		if ev.TimestampMs >= a.g.LastSeenMs {
			a.g.LastSeenMs = ev.TimestampMs
			a.g.ErrorID = ev.ErrorID
			a.g.TimestampMs = ev.TimestampMs
			a.g.SampleTraceID = ev.TraceID
			a.g.SampleSpanID = ev.SpanID
		}
	}
	if err := erows.Err(); err != nil {
		erows.Close()
		return err
	}
	erows.Close()
	for _, a := range groups {
		if _, err := tx.ExecContext(ctx, `INSERT INTO exception_groups_1m
			(bucket_ms,tenant,env,namespace,group_id,service,span_name,exception_type,exception_message,count,first_seen_ms,last_seen_ms,sample_trace_id,sample_span_id,sample_error_id,updated_ms)
			VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, from, a.tenant, a.env, a.ns, a.g.GroupID, a.g.Service,
			a.g.SpanName, a.g.ExceptionType, a.g.ExceptionMessage, a.g.Count, a.g.FirstSeenMs, a.g.LastSeenMs,
			a.g.SampleTraceID, a.g.SampleSpanID, a.g.ErrorID, now); err != nil {
			return err
		}
	}
	return nil
}

// refreshAPMRollups updates APM rollup rows for the minutes touched by a write
// batch, so fresh traces are visible to map/exception queries immediately.
func (d *DB) refreshAPMRollups(ctx context.Context, fromMs, toMs int64) {
	if toMs < fromMs {
		return
	}
	start := floorMinute(fromMs)
	end := floorMinute(toMs)
	if end-start > 240*60_000 { // large backfill: regular Rollup worker handles it
		return
	}
	for cur := start; cur <= end; cur += 60_000 {
		tx, err := d.w.BeginTx(ctx, nil)
		if err != nil {
			return
		}
		if err := rebuildAPMRollupMinuteTx(ctx, tx, cur, cur+60_000); err != nil {
			_ = tx.Rollback()
			continue
		}
		_ = tx.Commit()
	}
}
