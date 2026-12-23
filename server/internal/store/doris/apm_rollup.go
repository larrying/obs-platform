package doris

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// rollupAPMBucket recomputes service_dependency_1m and exception_groups_1m for
// one minute bucket. Doris MOW primary keys make DELETE + INSERT idempotent.
func (d *DB) rollupAPMBucket(ctx context.Context, bucket int64) error {
	to := bucket + 60_000
	bs := fmt.Sprintf("%d", bucket)
	if _, err := d.db.ExecContext(ctx, "DELETE FROM `service_dependency_1m` WHERE `bucket_ms`="+bs); err != nil {
		return fmt.Errorf("doris: delete service_dependency_1m: %w", err)
	}
	if _, err := d.db.ExecContext(ctx, "DELETE FROM `exception_groups_1m` WHERE `bucket_ms`="+bs); err != nil {
		return fmt.Errorf("doris: delete exception_groups_1m: %w", err)
	}

	rows, err := d.db.QueryContext(ctx, "SELECT c.`tenant`, c.`env`, c.`namespace`, p.`service`, c.`service`, c.`status`, c.`duration_ms` "+
		"FROM `spans` c JOIN `spans` p ON p.`tenant`=c.`tenant` AND p.`trace_id`=c.`trace_id` AND p.`span_id`=c.`parent_id` "+
		"WHERE c.`start_ms`>=? AND c.`start_ms`<? AND p.`service`<>'' AND c.`service`<>'' AND p.`service`<>c.`service`", bucket, to)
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
		if _, err := d.db.ExecContext(ctx, "INSERT INTO `service_dependency_1m` (`bucket_ms`,`tenant`,`env`,`namespace`,`parent_service`,`child_service`,`kind`,`calls`,`errors`,`sum_duration_ms`,`p99_ms`,`updated_ms`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
			bucket, k.tenant, k.env, k.ns, k.parent, k.child, "call", a.calls, a.errors, a.sum, p99, now); err != nil {
			return err
		}
	}

	erows, err := d.db.QueryContext(ctx, "SELECT `tenant`,`env`,`namespace`,`trace_id`,`span_id`,`start_ms`,`service`,`name`,`status`,`error_type`,`error_msg`,`attrs`,`events` FROM `spans` WHERE `start_ms`>=? AND `start_ms`<? AND `status`='error'", bucket, to)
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
		var tenant, env, ns, traceID, spanID, service, name, status, errType, errMsg string
		var attrsRaw, eventsRaw any
		var start int64
		if err := erows.Scan(&tenant, &env, &ns, &traceID, &spanID, &start, &service, &name, &status, &errType, &errMsg, &attrsRaw, &eventsRaw); err != nil {
			erows.Close()
			return err
		}
		sp := &model.Span{Tenant: tenant, Env: env, Namespace: ns, TraceID: traceID, SpanID: spanID, StartMs: start, Service: service, Name: name, Status: model.Status(status), ErrorType: errType, ErrorMsg: errMsg}
		if b, ok := attrsRaw.([]byte); ok && len(b) > 0 {
			_ = json.Unmarshal(b, &sp.Attrs)
		}
		if s, ok := attrsRaw.(string); ok && strings.TrimSpace(s) != "" {
			_ = json.Unmarshal([]byte(s), &sp.Attrs)
		}
		if b, ok := eventsRaw.([]byte); ok && len(b) > 0 {
			_ = json.Unmarshal(b, &sp.Events)
		}
		ev := store.ExceptionEventFromSpan(sp)
		k := excKey{tenant, env, ns, ev.GroupID}
		a := groups[k]
		if a == nil {
			a = &excAgg{tenant: tenant, env: env, ns: ns, g: store.ExceptionGroup{GroupID: ev.GroupID, ExceptionType: ev.ExceptionType, ExceptionMessage: ev.ExceptionMessage, Service: ev.Service, SpanName: ev.SpanName, FirstSeenMs: ev.TimestampMs, LastSeenMs: ev.TimestampMs, ErrorID: ev.ErrorID, TimestampMs: ev.TimestampMs, SampleTraceID: ev.TraceID, SampleSpanID: ev.SpanID}}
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
		if _, err := d.db.ExecContext(ctx, "INSERT INTO `exception_groups_1m` (`bucket_ms`,`tenant`,`env`,`namespace`,`group_id`,`service`,`span_name`,`exception_type`,`exception_message`,`count`,`first_seen_ms`,`last_seen_ms`,`sample_trace_id`,`sample_span_id`,`sample_error_id`,`updated_ms`) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
			bucket, a.tenant, a.env, a.ns, a.g.GroupID, a.g.Service, a.g.SpanName, a.g.ExceptionType, a.g.ExceptionMessage, a.g.Count, a.g.FirstSeenMs, a.g.LastSeenMs, a.g.SampleTraceID, a.g.SampleSpanID, a.g.ErrorID, now); err != nil {
			return err
		}
	}
	return nil
}

func (d *DB) refreshAPMRollups(ctx context.Context, fromMs, toMs int64) {
	if toMs < fromMs {
		return
	}
	start := floorMinute(fromMs)
	end := floorMinute(toMs)
	if end-start > 240*60_000 {
		return
	}
	for cur := start; cur <= end; cur += 60_000 {
		_ = d.rollupAPMBucket(ctx, cur)
	}
}
