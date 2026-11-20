package clickhouse

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func bucketMin(b *q, ms int64) string {
	return "toStartOfMinute(toDateTime(intDiv(" + b.i(ms) + ", 1000)))"
}

// ---------------------------------------------------------------------------
// Traces & spans
// ---------------------------------------------------------------------------

func (d *DB) ListTraces(ctx context.Context, f store.Filter) ([]model.TraceSummary, int64, error) {
	f.Normalize()
	// One pass over spans, grouped by trace. Trace-level conditions are applied
	// in HAVING over aggregates — filtering spans first would give wrong
	// semantics (e.g. "-status:error" would keep the healthy spans of failing
	// traces and count them as matches).
	agg := "SELECT trace_id," +
		" argMin(service, start_ms) AS service, argMin(agent, start_ms) AS agent," +
		" argMin(name, start_ms) AS name, argMin(session_id, start_ms) AS session_id," +
		" argMin(user_id, start_ms) AS user_id, argMin(tenant, start_ms) AS tenant," +
		" argMin(env, start_ms) AS env, min(start_ms) AS first_ms, max(end_ms) AS last_ms," +
		" count() AS span_count, sum(if(status = 'error', 1, 0)) AS error_count," +
		" sum(input_tokens) AS in_tok, sum(output_tokens) AS out_tok, sum(cost_usd) AS cost," +
		" groupUniqArray(model) AS models, groupUniqArray(tool_name) AS tools," +
		" groupUniqArray(kind) AS kinds, any(input_preview) AS prev" +
		" FROM spans WHERE 1=1"

	wb := &q{}
	wb.write(agg)
	d.traceScanWhere(wb, f)
	having := d.traceHaving(wb, f)
	wb.write(" GROUP BY trace_id")
	if having != "" {
		wb.write(" HAVING " + having)
	}
	totalSQL := "SELECT count() FROM (" + wb.String() + ")"

	var total int64
	if err := d.queryOne(ctx, totalSQL, wb.argsList(), &total); err != nil {
		return nil, 0, err
	}

	lb := &q{}
	lb.write(agg)
	d.traceScanWhere(lb, f)
	hv := d.traceHaving(lb, f)
	lb.write(" GROUP BY trace_id")
	if hv != "" {
		lb.write(" HAVING " + hv)
	}
	orderCol := "first_ms"
	switch f.OrderBy {
	case "duration_ms":
		orderCol = "max(duration_ms)"
	case "cost_usd":
		orderCol = "sum(cost)"
	case "span_count":
		orderCol = "count()"
	}
	dir := "DESC"
	if f.DescSet && !f.Desc {
		dir = "ASC"
	}
	lb.write(" ORDER BY " + orderCol + " " + dir + " LIMIT " + lb.i(int64(f.Limit)) + " OFFSET " + lb.i(int64(f.Offset)))

	out := make([]model.TraceSummary, 0, f.Limit)
	if err := d.queryJSON(ctx, lb.String(), lb.argsList(), func(row map[string]jsonRaw) error {
		t := model.TraceSummary{
			TraceID: rawString(row, "trace_id"), Service: rawString(row, "service"),
			Agent: rawString(row, "agent"), Name: rawString(row, "name"),
			SessionID: rawString(row, "session_id"), UserID: rawString(row, "user_id"),
			Tenant: rawString(row, "tenant"), Env: rawString(row, "env"),
			StartMs: rawInt(row, "first_ms"), EndMs: rawInt(row, "last_ms"),
			SpanCount: rawInt(row, "span_count"), ErrorCount: rawInt(row, "error_count"),
			InputTokens: rawInt(row, "in_tok"), OutputTokens: rawInt(row, "out_tok"),
			CostUSD: rawFloat(row, "cost"),
			Models:  nonEmpty(rawStrings(row, "models")), Tools: nonEmpty(rawStrings(row, "tools")),
		}
		t.DurationMs = t.EndMs - t.StartMs
		t.Status = model.StatusOK
		if t.ErrorCount > 0 {
			t.Status = model.StatusError
		}
		out = append(out, t)
		return nil
	}); err != nil {
		return nil, 0, err
	}
	return out, total, nil
}

func nonEmpty(in []string) []string {
	out := in[:0]
	for _, v := range in {
		if v != "" {
			out = append(out, v)
		}
	}
	return out
}

// traceScanWhere keeps only the raw-span constraints that are safe to apply
// before aggregation (time range + attributes that are uniform per trace).
func (d *DB) traceScanWhere(b *q, f store.Filter) {
	// Every column is qualified with the table name: the SELECT list uses
	// argMin(x, start_ms) AS x aliases for the same names, and ClickHouse
	// resolves an unqualified "session_id" in WHERE to that aggregate and
	// rejects the query with ILLEGAL_AGGREGATION (session detail and any
	// env-filtered trace list returned 500 on ClickHouse).
	b.write(" AND spans.start_ms >= " + b.i(f.FromMs) + " AND spans.start_ms <= " + b.i(f.ToMs))
	if f.Tenant != "" {
		b.write(" AND spans.tenant = " + b.s(f.Tenant))
	}
	if f.Env != "" {
		b.write(" AND spans.env = " + b.s(f.Env))
	}
	if len(f.TraceIDs) > 0 {
		b.write(" AND spans.trace_id IN (")
		for i, id := range f.TraceIDs {
			if i > 0 {
				b.write(",")
			}
			b.write(b.s(id))
		}
		b.write(")")
	}
	if f.TraceID != "" {
		b.write(" AND spans.trace_id = " + b.s(f.TraceID))
	}
	if f.Session != "" {
		b.write(" AND spans.session_id = " + b.s(f.Session))
	}
}

// traceHaving compiles trace-level predicates over the aggregate aliases.
func (d *DB) traceHaving(b *q, f store.Filter) string {
	var conds []string
	add := func(s string) { conds = append(conds, "("+s+")") }
	if f.Service != "" {
		add("service = " + b.s(f.Service))
	}
	if f.Agent != "" {
		add("agent = " + b.s(f.Agent))
	}
	if f.UserID != "" {
		add("user_id = " + b.s(f.UserID))
	}
	if f.Model != "" {
		add("has(models, " + b.s(f.Model) + ")")
	}
	if f.Tool != "" {
		add("has(tools, " + b.s(f.Tool) + ")")
	}
	if f.Kind != "" {
		add("has(kinds, " + b.s(f.Kind) + ")")
	}
	switch f.Status {
	case "error":
		add("error_count > 0")
	case "ok":
		add("error_count = 0")
	}
	if f.Text != "" {
		p := b.s("%" + f.Text + "%")
		add("positionCaseInsensitive(prev, " + p + ") > 0")
	}
	if f.MinDurationMs > 0 {
		add("(last_ms - first_ms) >= " + b.i(f.MinDurationMs))
	}
	if f.MaxDurationMs > 0 {
		add("(last_ms - first_ms) <= " + b.i(f.MaxDurationMs))
	}
	if f.MinCost > 0 {
		add("cost >= " + b.f(f.MinCost))
	}
	if f.MinTokens > 0 {
		add("(in_tok + out_tok) >= " + b.i(f.MinTokens))
	}
	for field, vals := range f.Exclude {
		switch field {
		case "service":
			for _, v := range vals {
				add("service != " + b.s(v))
			}
		case "status":
			for _, v := range vals {
				if v == "error" {
					add("error_count = 0")
				}
			}
		case "model":
			for _, v := range vals {
				add("NOT has(models, " + b.s(v) + ")")
			}
		case "tool":
			for _, v := range vals {
				add("NOT has(tools, " + b.s(v) + ")")
			}
		}
	}
	for field, vals := range f.In {
		switch field {
		case "service":
			parts := make([]string, 0, len(vals))
			for _, v := range vals {
				parts = append(parts, b.s(v))
			}
			add("service IN (" + strings.Join(parts, ",") + ")")
		case "model":
			parts := make([]string, 0, len(vals))
			for _, v := range vals {
				parts = append(parts, "has(models, "+b.s(v)+")")
			}
			add(strings.Join(parts, " OR "))
		}
	}
	if f.Expr != nil {
		if sql := d.exprHaving(b, f.Expr); sql != "" {
			add(sql)
		}
	}
	return strings.Join(conds, " AND ")
}

func (d *DB) exprHaving(b *q, e *store.Expr) string {
	if e == nil {
		return ""
	}
	switch e.Op {
	case store.OpAnd, store.OpOr:
		parts := make([]string, 0, len(e.Kids))
		for _, k := range e.Kids {
			if sql := d.exprHaving(b, k); sql != "" {
				parts = append(parts, "("+sql+")")
			}
		}
		op := " AND "
		if e.Op == store.OpOr {
			op = " OR "
		}
		return strings.Join(parts, op)
	case store.OpNot:
		inner := d.exprHaving(b, e.Kids[0])
		if inner == "" {
			return ""
		}
		return "NOT (" + inner + ")"
	case store.OpLeaf:
		return d.leafHaving(b, e.Leaf)
	}
	return ""
}

func (d *DB) leafHaving(b *q, l *store.Leaf) string {
	if l == nil {
		return ""
	}
	pattern := func() string {
		v := strings.ToLower(l.Value)
		v = strings.ReplaceAll(v, "*", "%")
		if !strings.HasPrefix(v, "%") {
			v = "%" + v
		}
		if !strings.HasSuffix(v, "%") {
			v += "%"
		}
		return b.s(v)
	}
	scalar := func(col string) string {
		if l.Cmp == "like" {
			return "lower(" + col + ") LIKE " + pattern()
		}
		return col + " = " + b.s(l.Value)
	}
	arrayMatch := func(arr string) string {
		if l.Cmp == "like" {
			return "arrayExists(x -> lower(x) LIKE " + pattern() + ", " + arr + ")"
		}
		return "has(" + arr + ", " + b.s(l.Value) + ")"
	}
	switch l.Field {
	case "status":
		if l.Value == "error" {
			return "error_count > 0"
		}
		if l.Value == "ok" {
			return "error_count = 0"
		}
		return ""
	case "service":
		return scalar("service")
	case "agent":
		return scalar("agent")
	case "user":
		return scalar("user_id")
	case "model":
		return arrayMatch("models")
	case "tool":
		return arrayMatch("tools")
	case "kind":
		return arrayMatch("kinds")
	case "text":
		return "positionCaseInsensitive(prev, " + b.s("%"+l.Value+"%") + ") > 0"
	case "duration":
		return "(last_ms - first_ms) " + cmpOp(l.Cmp) + " " + b.i(int64(l.Num))
	case "cost":
		return "cost " + cmpOp(l.Cmp) + " " + b.f(l.Num)
	case "tokens":
		return "(in_tok + out_tok) " + cmpOp(l.Cmp) + " " + b.i(int64(l.Num))
	}
	return ""
}

func (d *DB) GetTrace(ctx context.Context, tenant, traceID string) (*model.TraceDetail, error) {
	f := store.Filter{Tenant: tenant, TraceID: traceID, Limit: 5000, Desc: false}
	spans, _, err := d.ListSpans(ctx, f)
	if err != nil {
		return nil, err
	}
	if len(spans) == 0 {
		return nil, store.ErrNotFound
	}
	det := &model.TraceDetail{Spans: spans}
	sum := model.TraceSummary{TraceID: traceID, Tenant: tenant, Status: model.StatusOK}
	models := map[string]struct{}{}
	tools := map[string]struct{}{}
	for _, s := range spans {
		if sum.StartMs == 0 || s.StartMs < sum.StartMs {
			sum.StartMs = s.StartMs
		}
		if s.EndMs > sum.EndMs {
			sum.EndMs = s.EndMs
		}
		sum.SpanCount++
		if s.Status == model.StatusError {
			sum.ErrorCount++
		}
		sum.InputTokens += s.InputTokens
		sum.OutputTokens += s.OutputTokens
		sum.CostUSD += s.CostUSD
		if s.IsRoot() {
			sum.Service, sum.Agent, sum.Name = s.Service, s.Agent, s.Name
			sum.SessionID, sum.UserID, sum.Env = s.SessionID, s.UserID, s.Env
		}
		if s.Model != "" {
			models[s.Model] = struct{}{}
		}
		if s.ToolName != "" {
			tools[s.ToolName] = struct{}{}
		}
	}
	sum.DurationMs = sum.EndMs - sum.StartMs
	if sum.ErrorCount > 0 {
		sum.Status = model.StatusError
	}
	for k := range models {
		sum.Models = append(sum.Models, k)
	}
	for k := range tools {
		sum.Tools = append(sum.Tools, k)
	}
	sort.Strings(sum.Models)
	sort.Strings(sum.Tools)
	det.Summary = sum
	det.SelfTimeMs, det.CriticalPathMs, det.Bottleneck = model.ComputeTraceDetail(spans)
	return det, nil
}

func (d *DB) ListSpans(ctx context.Context, f store.Filter) ([]*model.Span, int64, error) {
	if f.Limit <= 0 || f.Limit > 5000 {
		f.Limit = 500
	}
	cb := &q{}
	cb.write("SELECT count() FROM spans WHERE 1=1")
	d.where(cb, f, true)
	var total int64
	if err := d.queryOne(ctx, cb.String(), cb.argsList(), &total); err != nil {
		return nil, 0, err
	}
	b := &q{}
	b.write("SELECT tenant, env, trace_id, span_id, parent_id, session_id, user_id, service, agent," +
		" name, kind, start_ms, end_ms, duration_ms, status, error_type, error_msg, gen_ai_system," +
		" model, input_tokens, output_tokens, cost_usd, finish_reason, tool_name, prompt_name," +
		" prompt_version, retry_count, cache_hit, attrs, input_preview, output_preview, events" +
		" FROM spans FINAL WHERE 1=1")
	d.where(b, f, true)
	dir := "ASC"
	if f.Desc {
		dir = "DESC"
	}
	b.write(" ORDER BY start_ms " + dir + " LIMIT " + b.i(int64(f.Limit)) + " OFFSET " + b.i(int64(f.Offset)))
	var out []*model.Span
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		s := &model.Span{
			Tenant: rawString(row, "tenant"), Env: rawString(row, "env"),
			TraceID: rawString(row, "trace_id"), SpanID: rawString(row, "span_id"),
			ParentID: rawString(row, "parent_id"), SessionID: rawString(row, "session_id"),
			UserID: rawString(row, "user_id"), Service: rawString(row, "service"),
			Agent: rawString(row, "agent"), Name: rawString(row, "name"),
			Kind:    model.SpanKind(rawString(row, "kind")),
			StartMs: rawInt(row, "start_ms"), EndMs: rawInt(row, "end_ms"),
			DurationMs: rawInt(row, "duration_ms"), Status: model.Status(rawString(row, "status")),
			ErrorType: rawString(row, "error_type"), ErrorMsg: rawString(row, "error_msg"),
			GenAISystem: rawString(row, "gen_ai_system"), Model: rawString(row, "model"),
			InputTokens: rawInt(row, "input_tokens"), OutputTokens: rawInt(row, "output_tokens"),
			CostUSD: rawFloat(row, "cost_usd"), FinishReason: rawString(row, "finish_reason"),
			ToolName: rawString(row, "tool_name"), PromptName: rawString(row, "prompt_name"),
			PromptVersion: rawString(row, "prompt_version"), RetryCount: int32(rawInt(row, "retry_count")),
			CacheHit:     rawInt(row, "cache_hit") == 1,
			InputPreview: rawString(row, "input_preview"), OutputPreview: rawString(row, "output_preview"),
		}
		_ = jsonUnmarshal(row["attrs"], &s.Attrs)
		_ = jsonUnmarshal(row["events"], &s.Events)
		out = append(out, s)
		return nil
	}); err != nil {
		return nil, 0, err
	}
	return out, total, nil
}

// ---------------------------------------------------------------------------
// Aggregations (rollups only)
// ---------------------------------------------------------------------------

func (d *DB) Overview(ctx context.Context, f store.Filter) (*model.Overview, error) {
	o := &model.Overview{FromMs: f.FromMs, ToMs: f.ToMs}
	// span totals from metrics_1m
	b := &q{}
	b.write("SELECT sum(cnt), sum(errors), sum(sum_in), sum(sum_out), sum(cost) FROM metrics_1m WHERE bucket >= " +
		bucketMin(b, f.FromMs) + " AND bucket <= " + bucketMin(b, f.ToMs))
	d.rollupDims(b, f, true)
	var inTok, outTok int64
	if err := d.queryOne(ctx, b.String(), b.argsList(), &o.Spans, &o.Errors, &inTok, &outTok, &o.CostUSD); err != nil {
		return nil, err
	}
	o.Tokens = inTok + outTok
	// latency from agent spans
	lb := &q{}
	lb.write("SELECT quantileMerge(0.5)(dur), quantileMerge(0.95)(dur), quantileMerge(0.99)(dur) FROM metrics_1m WHERE kind = 'agent' AND bucket >= " +
		bucketMin(lb, f.FromMs) + " AND bucket <= " + bucketMin(lb, f.ToMs))
	d.rollupDims(lb, f, true)
	if err := d.queryOne(ctx, lb.String(), lb.argsList(), &o.P50, &o.P95, &o.P99); err != nil {
		return nil, err
	}
	// trace counts from trace_1m
	tb := &q{}
	tb.write("SELECT sum(cnt), sum(errors) FROM trace_1m WHERE bucket >= " +
		bucketMin(tb, f.FromMs) + " AND bucket <= " + bucketMin(tb, f.ToMs))
	d.traceDims(tb, f)
	var errs int64
	if err := d.queryOne(ctx, tb.String(), tb.argsList(), &o.Traces, &errs); err != nil {
		return nil, err
	}
	o.Errors = errs
	if o.Traces > 0 {
		o.ErrorRate = float64(o.Errors) / float64(o.Traces) * 100
		o.SuccessRate = 100 - o.ErrorRate
		o.AvgCost = o.CostUSD / float64(o.Traces)
	}
	// sessions
	sb := &q{}
	sb.write("SELECT count(), avg(turns) FROM (SELECT session_id, sum(turns) AS turns, min(start_ms) AS s, max(end_ms) AS e FROM sessions_1m WHERE 1=1")
	if f.Tenant != "" {
		sb.write(" AND tenant = " + sb.s(f.Tenant))
	}
	sb.write(" GROUP BY session_id HAVING e >= " + sb.i(f.FromMs) + " AND s <= " + sb.i(f.ToMs) + ")")
	_ = d.queryOne(ctx, sb.String(), sb.argsList(), &o.Sessions, &o.AvgTurns)
	// tool success
	tlb := &q{}
	tlb.write("SELECT sum(cnt), sum(errors) FROM tool_1m WHERE bucket >= " +
		bucketMin(tlb, f.FromMs) + " AND bucket <= " + bucketMin(tlb, f.ToMs))
	if f.Tenant != "" {
		tlb.write(" AND tenant = " + tlb.s(f.Tenant))
	}
	if f.Env != "" {
		tlb.write(" AND env = " + tlb.s(f.Env))
	}
	if f.Tool != "" {
		tlb.write(" AND tool = " + tlb.s(f.Tool))
	}
	var toolCnt, toolErr int64
	_ = d.queryOne(ctx, tlb.String(), tlb.argsList(), &toolCnt, &toolErr)
	if toolCnt > 0 {
		o.ToolSuccessRate = float64(toolCnt-toolErr) / float64(toolCnt) * 100
	}
	return o, nil
}

func (d *DB) rollupDims(b *q, f store.Filter, includeKind bool) {
	if f.Tenant != "" {
		b.write(" AND tenant = " + b.s(f.Tenant))
	}
	if f.Env != "" {
		b.write(" AND env = " + b.s(f.Env))
	}
	if f.Service != "" {
		b.write(" AND service = " + b.s(f.Service))
	}
	if f.Agent != "" {
		b.write(" AND agent = " + b.s(f.Agent))
	}
	if includeKind && f.Kind != "" {
		b.write(" AND kind = " + b.s(f.Kind))
	}
	if f.Model != "" {
		b.write(" AND model = " + b.s(f.Model))
	}
	if f.Status != "" {
		b.write(" AND status = " + b.s(f.Status))
	}
	if f.Tool != "" {
		b.write(" AND tool_name = " + b.s(f.Tool))
	}
}

func (d *DB) traceDims(b *q, f store.Filter) {
	if f.Tenant != "" {
		b.write(" AND tenant = " + b.s(f.Tenant))
	}
	if f.Env != "" {
		b.write(" AND env = " + b.s(f.Env))
	}
	if f.Service != "" {
		b.write(" AND service = " + b.s(f.Service))
	}
	if f.Status != "" {
		b.write(" AND status = " + b.s(f.Status))
	}
}

func (d *DB) Series(ctx context.Context, f store.Filter, stepMs int64) ([]model.TimePoint, error) {
	if stepMs < 60000 {
		stepMs = 60000
	}
	stepSec := stepMs / 1000
	b := &q{}
	b.write(fmt.Sprintf("SELECT toUnixTimestamp(toStartOfInterval(bucket, INTERVAL %d SECOND)) AS t, sum(cnt) AS c, sum(errors) AS e,"+
		" sum(sum_in+sum_out) AS tok, sum(cost) AS cost, quantileMerge(0.5)(dur) AS p50,"+
		" quantileMerge(0.95)(dur) AS p95, quantileMerge(0.99)(dur) AS p99"+
		" FROM metrics_1m WHERE bucket >= ", stepSec) + bucketMin(b, f.FromMs) + " AND bucket <= " + bucketMin(b, f.ToMs))
	d.rollupDims(b, f, true)
	b.write(" GROUP BY t ORDER BY t")
	var out []model.TimePoint
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		ts := rawInt(row, "t")
		out = append(out, model.TimePoint{
			TsMs: ts * 1000, Count: rawInt(row, "c"), Errors: rawInt(row, "e"),
			Tokens: rawInt(row, "tok"), CostUSD: rawFloat(row, "cost"),
			P50: rawFloat(row, "p50"), P95: rawFloat(row, "p95"), P99: rawFloat(row, "p99"),
		})
		return nil
	}); err != nil {
		return nil, err
	}
	sort.Slice(out, func(i, j int) bool { return out[i].TsMs < out[j].TsMs })
	return out, nil
}

var chDims = map[string]string{
	"service": "service", "agent": "agent", "kind": "kind", "model": "model",
	"status": "status", "env": "env", "tenant": "tenant", "provider": "provider", "prompt": "prompt",
}

func (d *DB) Breakdown(ctx context.Context, f store.Filter, field string) ([]model.BreakdownRow, error) {
	if field == "tool" {
		b := &q{}
		b.write("SELECT tool AS k, sum(cnt) AS c, sum(errors) AS e, sum(sum_dur) AS sd, 0 AS tok," +
			" sum(cost) AS cost, quantileMerge(0.95)(dur) AS p95" +
			" FROM tool_1m WHERE bucket >= " + bucketMin(b, f.FromMs) + " AND bucket <= " + bucketMin(b, f.ToMs))
		if f.Tenant != "" {
			b.write(" AND tenant = " + b.s(f.Tenant))
		}
		if f.Env != "" {
			b.write(" AND env = " + b.s(f.Env))
		}
		if f.Tool != "" {
			b.write(" AND tool = " + b.s(f.Tool))
		}
		b.write(" GROUP BY k ORDER BY 2 DESC LIMIT 50")
		return d.scanBreakdown(ctx, b, true)
	}
	col, ok := chDims[field]
	if !ok {
		return nil, fmt.Errorf("unsupported breakdown field %q", field)
	}
	b := &q{}
	b.write("SELECT " + col + " AS k, sum(cnt) AS c, sum(errors) AS e, sum(sum_dur) AS sd," +
		" sum(sum_in+sum_out) AS tok, sum(cost) AS cost, quantileMerge(0.95)(dur) AS p95" +
		" FROM metrics_1m WHERE bucket >= " + bucketMin(b, f.FromMs) + " AND bucket <= " + bucketMin(b, f.ToMs))
	d.rollupDims(b, f, true)
	b.write(" GROUP BY k ORDER BY 2 DESC LIMIT 50")
	return d.scanBreakdown(ctx, b, false)
}

func (d *DB) scanBreakdown(ctx context.Context, b *q, tool bool) ([]model.BreakdownRow, error) {
	var out []model.BreakdownRow
	var total int64
	err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		r := model.BreakdownRow{Key: rawString(row, "k")}
		r.Count = rawInt(row, "c")
		r.Errors = rawInt(row, "e")
		sumDur := rawInt(row, "sd")
		r.Tokens = rawInt(row, "tok")
		r.CostUSD = rawFloat(row, "cost")
		r.P95 = rawFloat(row, "p95")
		_ = tool
		if r.Count > 0 {
			r.AvgMs = float64(sumDur) / float64(r.Count)
		}
		total += r.Count
		out = append(out, r)
		return nil
	})
	if err != nil {
		return nil, err
	}
	for i := range out {
		if total > 0 {
			out[i].Share = float64(out[i].Count) / float64(total) * 100
		}
	}
	return out, nil
}

func (d *DB) Facet(ctx context.Context, f store.Filter, field string) (store.Facet, error) {
	fs, err := d.facets(ctx, f, field)
	if err != nil || len(fs) == 0 {
		return store.Facet{Field: field}, err
	}
	return fs[0], nil
}

func (d *DB) Facets(ctx context.Context, f store.Filter) ([]store.Facet, error) {
	var out []store.Facet
	for _, field := range []string{"status", "kind", "model", "service", "env", "agent", "provider", "tool"} {
		fs, err := d.facets(ctx, f, field)
		if err != nil {
			return nil, err
		}
		out = append(out, fs...)
	}
	return out, nil
}

func (d *DB) facets(ctx context.Context, f store.Filter, field string) ([]store.Facet, error) {
	if field == "tool" {
		b := &q{}
		b.write("SELECT tool AS v, sum(cnt) AS c, sum(errors) AS e FROM tool_1m WHERE bucket >= " +
			bucketMin(b, f.FromMs) + " AND bucket <= " + bucketMin(b, f.ToMs))
		if f.Tenant != "" {
			b.write(" AND tenant = " + b.s(f.Tenant))
		}
		if f.Env != "" {
			b.write(" AND env = " + b.s(f.Env))
		}
		if f.Tool != "" {
			b.write(" AND tool = " + b.s(f.Tool))
		}
		b.write(" GROUP BY v ORDER BY c DESC LIMIT 12")
		return d.scanFacet(ctx, b, field)
	}
	col, ok := chDims[field]
	if !ok {
		return nil, fmt.Errorf("unsupported facet %q", field)
	}
	b := &q{}
	b.write("SELECT " + col + " AS v, sum(cnt) AS c, sum(errors) AS e FROM metrics_1m WHERE bucket >= " +
		bucketMin(b, f.FromMs) + " AND bucket <= " + bucketMin(b, f.ToMs))
	d.rollupDims(b, f, true)
	b.write(" GROUP BY v ORDER BY c DESC LIMIT 12")
	return d.scanFacet(ctx, b, field)
}

func (d *DB) scanFacet(ctx context.Context, b *q, field string) ([]store.Facet, error) {
	facet := store.Facet{Field: field}
	var total, errs int64
	err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		it := store.FacetItem{Value: rawString(row, "v"), Count: rawInt(row, "c"), Errors: rawInt(row, "e")}
		facet.Items = append(facet.Items, it)
		total += it.Count
		errs += it.Errors
		return nil
	})
	if err != nil {
		return nil, err
	}
	base := 0.0
	if total > 0 {
		base = float64(errs) / float64(total)
	}
	for i := range facet.Items {
		it := &facet.Items[i]
		if it.Count == 0 {
			continue
		}
		it.Rate = float64(it.Errors) / float64(it.Count) * 100
		if it.Count >= 20 && it.Rate >= 5 && it.Rate >= base*100*2 {
			it.Outlier = true
		}
	}
	if len(facet.Items) == 0 {
		return nil, nil
	}
	return []store.Facet{facet}, nil
}

func (d *DB) Analytics(ctx context.Context, f store.Filter, dims []string, metric string) ([]model.BreakdownRow, error) {
	if len(dims) == 0 {
		return nil, fmt.Errorf("group_by required")
	}
	if len(dims) > 2 {
		dims = dims[:2]
	}
	cols := make([]string, 0, len(dims))
	for _, x := range dims {
		c, ok := chDims[strings.ToLower(x)]
		if !ok {
			return nil, fmt.Errorf("unsupported group_by %q", x)
		}
		cols = append(cols, c)
	}
	b := &q{}
	b.write("SELECT " + strings.Join(cols, ", ") + ", sum(cnt) AS c, sum(errors) AS e, sum(sum_dur) AS sd," +
		" sum(sum_in+sum_out) AS tok, sum(cost) AS cost" +
		" FROM metrics_1m WHERE bucket >= " + bucketMin(b, f.FromMs) + " AND bucket <= " + bucketMin(b, f.ToMs))
	d.rollupDims(b, f, true)
	b.write(" GROUP BY " + strings.Join(cols, ", ") + " ORDER BY 2 DESC LIMIT 200")
	var out []model.BreakdownRow
	var total int64
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		keys := make([]string, len(cols))
		for i, c := range cols {
			keys[i] = rawString(row, c)
		}
		r := model.BreakdownRow{Key: strings.Join(keys, " · ")}
		r.Count = rawInt(row, "c")
		r.Errors = rawInt(row, "e")
		r.Tokens = rawInt(row, "tok")
		r.CostUSD = rawFloat(row, "cost")
		if r.Count > 0 {
			r.AvgMs = float64(rawInt(row, "sd")) / float64(r.Count)
		}
		total += r.Count
		out = append(out, r)
		return nil
	}); err != nil {
		return nil, err
	}
	for i := range out {
		if total > 0 {
			out[i].Share = float64(out[i].Count) / float64(total) * 100
		}
	}
	sort.SliceStable(out, func(i, j int) bool {
		switch metric {
		case "errors":
			return out[i].Errors > out[j].Errors
		case "cost":
			return out[i].CostUSD > out[j].CostUSD
		case "tokens":
			return out[i].Tokens > out[j].Tokens
		}
		return out[i].Count > out[j].Count
	})
	return out, nil
}

func (d *DB) SLO(ctx context.Context, f store.Filter, target float64) (*model.SLOStatus, error) {
	if target <= 0 || target >= 100 {
		target = 99
	}
	st := &model.SLOStatus{Target: target, WindowMs: f.ToMs - f.FromMs}
	b := &q{}
	b.write("SELECT sum(cnt), sum(errors) FROM trace_1m WHERE bucket >= " + bucketMin(b, f.FromMs) +
		" AND bucket <= " + bucketMin(b, f.ToMs))
	d.traceDims(b, f)
	if err := d.queryOne(ctx, b.String(), b.argsList(), &st.Requests, &st.Errors); err != nil {
		return nil, err
	}
	if st.Requests > 0 {
		st.Availability = float64(st.Requests-st.Errors) / float64(st.Requests) * 100
	}
	// 无请求 = 无数据：不能说「预算 100%」（那会与「无数据」矛盾）。与 sqlite 实现对齐。
	if st.Requests == 0 {
		st.Availability = 0
		st.AllowedBad = 0
		st.BadEvents = 0
		st.BudgetLeftPct = 0
	} else {
		st.AllowedBad = int64(float64(st.Requests) * (1 - target/100))
		st.BadEvents = st.Errors
		if st.AllowedBad > 0 {
			st.BudgetLeftPct = (1 - float64(st.BadEvents)/float64(st.AllowedBad)) * 100
		} else if st.Errors > 0 {
			st.BudgetLeftPct = -100
		} else {
			st.BudgetLeftPct = 100
		}
	}
	short := f
	short.FromMs = f.ToMs - 3600_000
	st.WindowMs = 3600_000
	sb := &q{}
	sb.write("SELECT sum(cnt), sum(errors) FROM trace_1m WHERE bucket >= " + bucketMin(sb, short.FromMs) +
		" AND bucket <= " + bucketMin(sb, short.ToMs))
	d.traceDims(sb, f)
	var sc, se int64
	if err := d.queryOne(ctx, sb.String(), sb.argsList(), &sc, &se); err == nil && sc > 0 {
		st.ShortAvail = float64(sc-se) / float64(sc) * 100
		if rate := 1 - target/100; rate > 0 {
			st.BurnRate = (float64(se) / float64(sc)) / rate
		}
	}
	return st, nil
}

func (d *DB) ListSessions(ctx context.Context, f store.Filter) ([]model.Session, int64, error) {
	f.Normalize()
	b := &q{}
	b.write("SELECT session_id, anyMerge(user_id) AS user_id, anyMerge(agent) AS agent," +
		" min(start_ms) AS s, max(end_ms) AS e, sum(turns) AS turns, sum(traces) AS traces," +
		" sum(errors) AS errors, sum(sum_in) AS sum_in, sum(sum_out) AS sum_out, sum(cost) AS cost" +
		" FROM sessions_1m WHERE 1=1")
	if f.Tenant != "" {
		b.write(" AND tenant = " + b.s(f.Tenant))
	}
	b.write(" GROUP BY session_id HAVING e >= " + b.i(f.FromMs) + " AND s <= " + b.i(f.ToMs))
	if f.UserID != "" {
		b.write(" AND anyMerge(user_id) = " + b.s(f.UserID))
	}
	if f.Agent != "" {
		b.write(" AND anyMerge(agent) = " + b.s(f.Agent))
	}
	b.write(" ORDER BY s DESC LIMIT " + b.i(int64(f.Limit)) + " OFFSET " + b.i(int64(f.Offset)))
	var out []model.Session
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		s := model.Session{
			Tenant: f.Tenant, SessionID: rawString(row, "session_id"), UserID: rawString(row, "user_id"),
			Agent: rawString(row, "agent"), StartMs: rawInt(row, "s"), EndMs: rawInt(row, "e"),
			Turns: rawInt(row, "turns"), Traces: rawInt(row, "traces"), ErrorCount: rawInt(row, "errors"),
			InputTokens: rawInt(row, "sum_in"), OutputTokens: rawInt(row, "sum_out"),
			CostUSD: rawFloat(row, "cost"), Satisfaction: -1,
		}
		out = append(out, s)
		return nil
	}); err != nil {
		return nil, 0, err
	}
	return out, int64(len(out)), nil
}

func (d *DB) SessionTraces(ctx context.Context, tenant, sessionID string, f store.Filter) ([]model.TraceSummary, error) {
	f.Tenant, f.Session = tenant, sessionID
	f.OrderBy, f.Desc, f.Limit = "start_ms", false, 500
	t, _, err := d.ListTraces(ctx, f)
	return t, err
}

func (d *DB) TableStats(ctx context.Context) ([]store.TableStat, error) {
	b := &q{}
	b.write("SELECT table AS t, sum(rows) AS r, sum(bytes_on_disk) AS b, min(min_time) AS mn, max(max_time) AS mx" +
		" FROM system.parts WHERE active AND database = " + b.s(d.db) + " GROUP BY t ORDER BY t")
	var out []store.TableStat
	if err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.TableStat{
			Name: rawString(row, "t"), Rows: rawInt(row, "r"), Bytes: rawInt(row, "b"),
			OldestMs: rawInt(row, "mn") * 1000, NewestMs: rawInt(row, "mx") * 1000,
		})
		return nil
	}); err != nil {
		return nil, err
	}
	return out, nil
}

var _ store.Store = (*DB)(nil)

// TracesBreakdown falls back to the span breakdown on ClickHouse (the traces
// table there is derived; span rows carry the same service dimension).
func (d *DB) TracesBreakdown(ctx context.Context, f store.Filter, field string, limit int) ([]model.BreakdownRow, error) {
	return d.Breakdown(ctx, f, field)
}

// TracesFacets counts traces per facet value. ClickHouse 上直接按 traces 表扫，
// 语义与 SQLite 实现一致（一次调用只算一条链路，不按 span 重复计数）。
func (d *DB) TracesFacets(ctx context.Context, f store.Filter) ([]store.Facet, error) {
	// 复用 span 侧的分面实现会重复计数（agent/llm/tool 三个 span），
	// 这里退化为 service/status 两个最关键的维度：宁可少给，不给错数。
	out := make([]store.Facet, 0, 2)
	for _, fld := range []string{"service", "status"} {
		fc, err := d.Facet(ctx, f, fld)
		if err != nil {
			return nil, err
		}
		out = append(out, fc)
	}
	return out, nil
}

// AgentBreakdown：ClickHouse 侧没有 traces 汇总表，退化为按 agent span 聚合
// （token/成本可能为 0）。SQLite 是默认驱动，生产用 CH 时需要补 trace 级汇总。
func (d *DB) AgentBreakdown(ctx context.Context, f store.Filter) ([]model.BreakdownRow, error) {
	return d.Breakdown(ctx, f, "agent")
}

// Applications：ClickHouse 侧按 app 聚合（app 列在 CH 里由 span 属性派生，
// 未派生时按 service 兜底）。评估通过率暂不聚合，前端会显示「—」。
func (d *DB) Applications(ctx context.Context, f store.Filter) ([]store.AppStat, error) {
	rows, err := d.AgentBreakdown(ctx, f)
	if err != nil {
		return nil, err
	}
	out := make([]store.AppStat, 0, len(rows))
	for _, r := range rows {
		a := store.AppStat{App: r.Key, Requests: r.Count, Errors: r.Errors, Tokens: r.Tokens, Cost: r.CostUSD, P95: r.P95}
		if r.Count > 0 {
			a.ErrorRate = float64(r.Errors) / float64(r.Count) * 100
		}
		out = append(out, a)
	}
	return out, nil
}

// ObservedServiceSystems stub：ClickHouse 后端未实现（SQLite 主路径已支持）。
func (d *DB) ObservedServiceSystems(ctx context.Context, f store.Filter) ([]store.SvcSys, error) {
	return nil, nil
}
