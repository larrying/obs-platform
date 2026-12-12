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
	// 读链路级表（应用层已按 trace 聚合），不再对 spans 做 GROUP BY：
	// 后者在亿级数据下是秒级→分钟级的差别，而且容易把 span 数当成链路数。
	return d.traceRows(ctx, f, f.Limit, f.Offset)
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
	if f.System != "" {
		if f.System == "-" {
			b.write(" AND spans.system = " + b.s(""))
		} else {
			b.write(" AND spans.system = " + b.s(f.System))
		}
	}
	if f.App != "" {
		b.write(" AND spans.app = " + b.s(f.App))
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
		if sum.System == "" && s.System != "" {
			sum.System = s.System
		}
		if sum.App == "" && s.App != "" {
			sum.App = s.App
		}
		if sum.Tenant == "" && s.Tenant != "" {
			sum.Tenant = s.Tenant
		}
		if s.IsRoot() {
			sum.Service, sum.Agent, sum.Name = s.Service, s.Agent, s.Name
			sum.SessionID, sum.UserID, sum.Env = s.SessionID, s.UserID, s.Env
			if s.System != "" {
				sum.System = s.System
			}
			if s.App != "" {
				sum.App = s.App
			}
			if s.Tenant != "" {
				sum.Tenant = s.Tenant
			}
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
	b.write("SELECT tenant, env, system, app, trace_id, span_id, parent_id, session_id, user_id, service, agent," +
		" name, kind, span_kind, start_ms, end_ms, duration_ms, status, error_type, error_msg, gen_ai_system," +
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
			System: rawString(row, "system"), App: rawString(row, "app"),
			TraceID: rawString(row, "trace_id"), SpanID: rawString(row, "span_id"),
			ParentID: rawString(row, "parent_id"), SessionID: rawString(row, "session_id"),
			UserID: rawString(row, "user_id"), Service: rawString(row, "service"),
			Agent: rawString(row, "agent"), Name: rawString(row, "name"),
			Kind:     model.SpanKind(rawString(row, "kind")),
			SpanKind: rawString(row, "span_kind"),
			StartMs:  rawInt(row, "start_ms"), EndMs: rawInt(row, "end_ms"),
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
	// span 总量来自 metrics_1m（span 口径）
	b := &q{}
	b.write("SELECT sum(cnt) FROM metrics_1m WHERE bucket >= " + bucketMin(b, f.FromMs) + " AND bucket <= " + bucketMin(b, f.ToMs))
	d.rollupDims(b, f, true)
	if err := d.queryOne(ctx, b.String(), b.argsList(), &o.Spans); err != nil {
		return nil, err
	}
	// 链路/错误/token/成本/分位来自 traces（链路口径，与 SQLite 一致）
	tb := &q{}
	tb.write("SELECT count() AS c, countIf(error_count > 0) AS e, sum(input_tokens + output_tokens) AS tok," +
		" sum(cost_usd) AS cost," +
		" arrayElement(arraySort(groupArray(duration_ms)), toUInt32(ceil(0.50 * count()))) AS p50," +
		" arrayElement(arraySort(groupArray(duration_ms)), toUInt32(ceil(0.95 * count()))) AS p95," +
		" arrayElement(arraySort(groupArray(duration_ms)), toUInt32(ceil(0.99 * count()))) AS p99 FROM traces FINAL")
	traceWhere(tb, f)
	var traces, errs int64
	if err := d.queryJSON(ctx, tb.String(), tb.argsList(), func(row map[string]jsonRaw) error {
		traces = rawInt(row, "c")
		errs = rawInt(row, "e")
		o.Tokens = rawInt(row, "tok")
		o.CostUSD = rawFloat(row, "cost")
		o.P50 = rawFloat(row, "p50")
		o.P95 = rawFloat(row, "p95")
		o.P99 = rawFloat(row, "p99")
		return nil
	}); err != nil {
		return nil, err
	}
	o.Traces = traces
	o.Errors = errs
	if traces > 0 {
		o.ErrorRate = float64(errs) / float64(traces) * 100
	}
	// 会话数 = 窗口内不同 session_id 的链路数（与 SQLite 同口径）
	sb := &q{}
	sb.write("SELECT uniqExact(session_id) AS n FROM traces FINAL")
	traceWhere(sb, f)
	sb.write(" AND session_id != ''")
	var sess int64
	_ = d.queryJSON(ctx, sb.String(), sb.argsList(), func(row map[string]jsonRaw) error {
		sess = rawInt(row, "n")
		return nil
	})
	o.Sessions = sess
	return o, nil
}

func (d *DB) rollupDims(b *q, f store.Filter, includeKind bool) {
	if f.Tenant != "" {
		b.write(" AND tenant = " + b.s(f.Tenant))
	}
	if f.Env != "" {
		b.write(" AND env = " + b.s(f.Env))
	}
	// system/app 是 AI 可观测的作用域维度，rollup 查询必须带上，
	// 否则切系统后趋势/分组仍是全部系统的数字。
	if f.System != "" {
		if f.System == "-" {
			b.write(" AND system = " + b.s(""))
		} else {
			b.write(" AND system = " + b.s(f.System))
		}
	}
	if f.App != "" {
		b.write(" AND app = " + b.s(f.App))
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
	// system/app 是 AI 可观测的作用域维度，rollup 查询必须带上，
	// 否则切系统后趋势/分组仍是全部系统的数字。
	if f.System != "" {
		if f.System == "-" {
			b.write(" AND system = " + b.s(""))
		} else {
			b.write(" AND system = " + b.s(f.System))
		}
	}
	if f.App != "" {
		b.write(" AND app = " + b.s(f.App))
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
		" sum(sum_in+sum_out) AS tok, sum(cost) AS cost, quantileExactMerge(0.5)(dur) AS p50,"+
		" quantileExactMerge(0.95)(dur95) AS p95, quantileExactMerge(0.99)(dur) AS p99"+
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
	// 维度自带类型语义：按 model/prompt 分组只统计 LLM 调用（根 span 也带 model，
	// 不过滤会把 8 次调用算成 16 次）。
	if f.Kind == "" {
		switch field {
		case "model", "prompt":
			f.Kind = "llm"
		}
	}
	if field == "tool" {
		b := &q{}
		b.write("SELECT tool AS k, sum(cnt) AS c, sum(errors) AS e, sum(sum_dur) AS sd, 0 AS tok," +
			" sum(cost) AS cost, quantileExactMerge(0.95)(dur95) AS p95" +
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
		" sum(sum_in+sum_out) AS tok, sum(cost) AS cost, quantileExactMerge(0.95)(dur95) AS p95" +
		" FROM metrics_1m WHERE bucket >= " + bucketMin(b, f.FromMs) + " AND bucket <= " + bucketMin(b, f.ToMs))
	d.rollupDims(b, f, true)
	b.write(" GROUP BY k ORDER BY 2 DESC LIMIT 50")
	rows, err := d.scanBreakdown(ctx, b, false)
	if err != nil {
		return nil, err
	}
	// p95 用 spans 的最近秩覆盖：CH 的 quantileExact 是 0.95*(n-1) 插值，
	// 与 SQLite 的 ceil(0.95n) 最近秩会差一档（2700 vs 2600）。
	pb := &q{}
	pb.write("SELECT " + col + " AS k, arrayElement(arraySort(groupArray(duration_ms))," +
		" toUInt32(ceil(0.95 * count()))) AS p95 FROM spans WHERE start_ms >= " + pb.i(f.FromMs) +
		" AND start_ms <= " + pb.i(f.ToMs))
	d.rollupDims(pb, f, true)
	pb.write(" GROUP BY k")
	byKey := map[string]float64{}
	_ = d.queryJSON(ctx, pb.String(), pb.argsList(), func(row map[string]jsonRaw) error {
		byKey[rawString(row, "k")] = rawFloat(row, "p95")
		return nil
	})
	for i := range rows {
		if v, ok := byKey[rows[i].Key]; ok {
			rows[i].P95 = v
		}
	}
	return rows, nil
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
	if f.Kind == "" && (field == "model" || field == "prompt") {
		f.Kind = "llm"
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
	// 维度自带类型语义：按 model/prompt 分组只算 LLM 调用，按 tool 只算工具调用。
	// 否则根 span 也带 model，会把同一次调用算两遍（8 条链路显示 16 次）。
	if f.Kind == "" {
		for _, d0 := range dims {
			switch strings.ToLower(d0) {
			case "model", "prompt":
				b.write("")
				f.Kind = "llm"
			case "tool":
				f.Kind = "tool"
			}
		}
	}
	b.write("SELECT " + strings.Join(cols, ", ") + ", sum(cnt) AS c, sum(errors) AS e, sum(sum_dur) AS sd," +
		" sum(sum_in+sum_out) AS tok, sum(cost) AS cost," +
		" quantileExactMerge(0.95)(dur95) AS p95" +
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
		r.P95 = rawFloat(row, "p95")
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
	// 会话从 traces 聚合：token/成本/错误都在链路行上（sessions_1m 的 MV
	// 只能看到带 session_id 的根 span，子 span 的 token 会丢）。
	b.write("SELECT session_id, any(user_id) AS user_id, any(agent) AS agent," +
		" min(start_ms) AS s, max(end_ms) AS e, count() AS turns, count() AS traces," +
		" countIf(error_count > 0) AS errors, sum(input_tokens) AS sum_in," +
		" sum(output_tokens) AS sum_out, sum(cost_usd) AS cost" +
		" FROM traces FINAL WHERE session_id != ''")
	if f.Tenant != "" {
		b.write(" AND tenant = " + b.s(f.Tenant))
	}
	if f.System != "" {
		if f.System == "-" {
			b.write(" AND system = " + b.s(""))
		} else {
			b.write(" AND system = " + b.s(f.System))
		}
	}
	b.write(" GROUP BY session_id HAVING e >= " + b.i(f.FromMs) + " AND s <= " + b.i(f.ToMs))
	// 会话级筛选必须与列表的聚合口径一致：turns/cost/errors/时长都是 GROUP BY 之后的
	// 会话总值，所以写在 HAVING 里（放在 WHERE 会把其他链路的轮次/成本漏掉）。
	if f.MinTurns > 0 {
		b.write(" AND toInt64(turns) >= " + b.i(f.MinTurns))
	}
	if f.HasError {
		b.write(" AND toInt64(errors) > 0")
	}
	if f.MinCost > 0 {
		b.write(" AND cost >= " + b.f(f.MinCost))
	}
	if f.MinDurationMs > 0 {
		b.write(" AND e - s >= " + b.i(f.MinDurationMs))
	}
	if f.SessionText != "" {
		b.write(" AND (positionCaseInsensitive(session_id, " + b.s(f.SessionText) + ") > 0" +
			" OR positionCaseInsensitive(any(user_id), " + b.s(f.SessionText) + ") > 0" +
			" OR positionCaseInsensitive(toString(any(agent)), " + b.s(f.SessionText) + ") > 0)")
	}
	// user_id / agent 在 traces 里是普通 String 列（两个 schema 都是），聚合用 any()。
	if f.UserID != "" {
		b.write(" AND any(user_id) = " + b.s(f.UserID))
	}
	if f.Agent != "" {
		b.write(" AND any(agent) = " + b.s(f.Agent))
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
	return d.tracesBreakdown(ctx, f, field, limit)
}

// TracesFacets counts traces per facet value. ClickHouse 上直接按 traces 表扫，
// 语义与 SQLite 实现一致（一次调用只算一条链路，不按 span 重复计数）。
func (d *DB) TracesFacets(ctx context.Context, f store.Filter) ([]store.Facet, error) {
	// 链路口径分面：读 traces 表（一行一条链路），维度覆盖 AI 可观测需要的全部字段。
	// 之前只给 service/status，是因为在 spans 上分组会把 3 个 span 算成 3 条链路。
	fields := []string{"service", "system", "app", "agent", "env", "status", "model", "tool"}
	out := make([]store.Facet, 0, len(fields))
	for _, fld := range fields {
		b := &q{}
		col := "service"
		switch fld {
		case "model":
			col = "arrayJoin(splitByChar(',', models))"
		case "tool":
			col = "arrayJoin(splitByChar(',', tools))"
		default:
			col = fld
		}
		b.write("SELECT " + col + " AS v, count() AS c, countIf(error_count > 0) AS e FROM traces FINAL")
		traceWhere(b, f)
		b.write(" GROUP BY v HAVING v != '' ORDER BY c DESC LIMIT 20")
		fcs, err := d.scanFacet(ctx, b, fld)
		if err != nil || len(fcs) == 0 {
			continue
		}
		if len(fcs[0].Items) > 0 {
			out = append(out, fcs[0])
		}
	}
	return out, nil
}

func (d *DB) AgentBreakdown(ctx context.Context, f store.Filter) ([]model.BreakdownRow, error) {
	return d.tracesBreakdown(ctx, f, "agent", 100)
}

// Applications：ClickHouse 侧按 app 聚合（app 列在 CH 里由 span 属性派生，
// 未派生时按 service 兜底）。评估通过率暂不聚合，前端会显示「—」。
func (d *DB) Applications(ctx context.Context, f store.Filter) ([]store.AppStat, error) {
	apps, err := d.applicationsFromTraces(ctx, f)
	if err != nil {
		return nil, err
	}
	// 评估通过率：eval_scores 通过 trace_id 归属到应用
	b := &q{}
	b.write("SELECT t.system AS sys, t.app AS a, count() AS n," +
		" countIf(s.score >= s.threshold) AS passed" +
		" FROM eval_scores s INNER JOIN traces t FINAL ON t.trace_id = s.trace_id")
	b.write(" WHERE s.ts_ms >= " + b.i(f.FromMs) + " AND s.ts_ms <= " + b.i(f.ToMs))
	if f.System != "" && f.System != "-" {
		b.write(" AND t.system = " + b.s(f.System))
	}
	b.write(" GROUP BY sys, a")
	idx := map[string]int{}
	for i, a := range apps {
		idx[a.System+"\x1f"+a.App] = i
	}
	err = d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		k := rawString(row, "sys") + "\x1f" + rawString(row, "a")
		if i, ok := idx[k]; ok {
			apps[i].Evals = rawInt(row, "n")
			apps[i].EvalPassed = rawInt(row, "passed")
			if apps[i].Evals > 0 {
				apps[i].EvalPassRate = float64(apps[i].EvalPassed) / float64(apps[i].Evals) * 100
			}
		}
		return nil
	})
	if err != nil {
		return apps, nil // 评估表问题不影响应用清单
	}
	return apps, nil
}

func (d *DB) ObservedServiceSystems(ctx context.Context, f store.Filter) ([]store.SvcSys, error) {
	return nil, nil
}


// Agents 在 ClickHouse 后端复用 AgentBreakdown（CH 已停用，保留实现以满足接口）。
func (d *DB) Agents(ctx context.Context, f store.Filter, typ, q string, includeUnknown bool, limit, offset int) ([]store.AgentSummary, int64, error) {
	rows, err := d.AgentBreakdown(ctx, f)
	if err != nil {
		return nil, 0, err
	}
	out := make([]store.AgentSummary, 0, len(rows))
	for _, r := range rows {
		if typ != "" && r.Key == "" {
			continue
		}
		a := store.AgentSummary{Name: r.Key, App: r.Key, Requests: r.Count, Errors: r.Errors,
			TokensIn: r.TokensIn, TokensOut: r.TokensOut, Tokens: r.Tokens, AvgMs: r.AvgMs, P95Ms: r.P95,
			Active: r.Count > 0}
		if r.Count > 0 {
			a.SuccessRate = float64(r.Count-r.Errors) / float64(r.Count) * 100
		}
		out = append(out, a)
	}
	return out, int64(len(out)), nil
}


// SpanSeries 在 ClickHouse 后端未实现（CH 已停用，仅满足接口）。
func (d *DB) SpanSeries(ctx context.Context, f store.Filter, groupBy []string, stepMs int64) ([]store.SpanSeriesRow, error) {
	return nil, fmt.Errorf("span series not supported on clickhouse backend")
}
