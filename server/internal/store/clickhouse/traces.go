package clickhouse

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// ---------------------------------------------------------------------------
// 链路级读写（ClickHouse）
//
// spans 是明细；链路列表 / 应用清单 / 系统维度 / 分面全部读 traces 表
// （应用层按 trace 聚合后 upsert），避免每次对亿级 spans 做 GROUP BY trace_id。
// traces 是 ReplacingMergeTree(version)，读用 FINAL 拿最新版本。
// ---------------------------------------------------------------------------

const traceColumns = `tenant, env, system, trace_id, service, agent, app, name, session_id, user_id,
start_ms, end_ms, duration_ms, span_count, error_count, input_tokens, output_tokens,
cost_usd, status, models, tools, version`

// traceWhere 把 Filter 落到 traces 表（只含 traces 表拥有的维度）。
func traceWhere(b *q, f store.Filter) {
	b.write(" WHERE start_ms >= " + b.i(f.FromMs) + " AND start_ms <= " + b.i(f.ToMs))
	if f.Tenant != "" {
		b.write(" AND tenant = " + b.s(f.Tenant))
	}
	if f.Env != "" {
		b.write(" AND env = " + b.s(f.Env))
	}
	if f.System != "" {
		if f.System == "-" {
			b.write(" AND system = " + b.s(""))
		} else {
			b.write(" AND system = " + b.s(f.System))
		}
	}
	if f.Service != "" {
		b.write(" AND service = " + b.s(f.Service))
	}
	if f.Agent != "" {
		b.write(" AND agent = " + b.s(f.Agent))
	}
	if f.App != "" {
		b.write(" AND app = " + b.s(f.App))
	}
	if f.Status != "" {
		b.write(" AND status = " + b.s(f.Status))
	}
}

// upsertTraces 按 trace 聚合后写一行（与 SQLite 的 upsertTraceSQL 同口径）。
func (d *DB) upsertTraces(ctx context.Context, spans []*model.Span) error {
	type agg struct {
		t       model.TraceSummary
		models  map[string]struct{}
		tools   map[string]struct{}
		version int64
	}
	by := map[string]*agg{}
	for _, s := range spans {
		a := by[s.TraceID]
		if a == nil {
			a = &agg{t: model.TraceSummary{
				Tenant: s.Tenant, Env: s.Env, System: s.System, TraceID: s.TraceID,
				Service: s.Service, Agent: s.Agent, App: s.App, Name: s.Name,
				SessionID: s.SessionID, UserID: s.UserID, StartMs: s.StartMs, EndMs: s.EndMs,
			}, models: map[string]struct{}{}, tools: map[string]struct{}{}}
			by[s.TraceID] = a
		}
		if a.t.StartMs == 0 || s.StartMs < a.t.StartMs {
			a.t.StartMs = s.StartMs
		}
		if s.EndMs > a.t.EndMs {
			a.t.EndMs = s.EndMs
		}
		a.t.SpanCount++
		if s.Status == model.StatusError {
			a.t.ErrorCount++
		}
		a.t.InputTokens += s.InputTokens
		a.t.OutputTokens += s.OutputTokens
		a.t.CostUSD += s.CostUSD
		if a.t.System == "" && s.System != "" {
			a.t.System = s.System
		}
		if a.t.App == "" && s.App != "" {
			a.t.App = s.App
		}
		if s.Model != "" {
			a.models[s.Model] = struct{}{}
		}
		if s.ToolName != "" {
			a.tools[s.ToolName] = struct{}{}
		}
		if s.IsRoot() {
			a.t.Service, a.t.Agent, a.t.Name = s.Service, s.Agent, s.Name
			a.t.SessionID, a.t.UserID = s.SessionID, s.UserID
			a.t.Tenant, a.t.Env = s.Tenant, s.Env
			if s.System != "" {
				a.t.System = s.System
			}
			if s.App != "" {
				a.t.App = s.App
			}
		}
		if s.IngestedMs > a.version {
			a.version = s.IngestedMs
		}
	}
	if len(by) == 0 {
		return nil
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, a := range by {
		if a.t.EndMs <= a.t.StartMs {
			a.t.EndMs = a.t.StartMs + 1
		}
		dur := a.t.EndMs - a.t.StartMs
		status := string(a.t.Status)
		if a.t.ErrorCount > 0 {
			status = "error"
		} else if status == "" || status == "unset" {
			status = "ok"
		}
		row := map[string]any{
			"tenant": a.t.Tenant, "env": a.t.Env, "system": a.t.System, "trace_id": a.t.TraceID,
			"service": a.t.Service, "agent": a.t.Agent, "app": a.t.App, "name": a.t.Name,
			"session_id": a.t.SessionID, "user_id": a.t.UserID,
			"start_ms": a.t.StartMs, "end_ms": a.t.EndMs, "duration_ms": dur,
			"span_count": a.t.SpanCount, "error_count": a.t.ErrorCount,
			"input_tokens": a.t.InputTokens, "output_tokens": a.t.OutputTokens,
			"cost_usd": a.t.CostUSD, "status": status,
			"models": joinKeys(a.models), "tools": joinKeys(a.tools), "version": a.version,
		}
		if err := enc.Encode(row); err != nil {
			return err
		}
	}
	sql := fmt.Sprintf("INSERT INTO traces (%s) SETTINGS async_insert=1, wait_for_async_insert=1 FORMAT JSONEachRow\n%s",
		traceColumns, buf.String())
	_, err := d.post(ctx, sql, nil)
	return err
}

func joinKeys(m map[string]struct{}) string {
	if len(m) == 0 {
		return ""
	}
	ks := make([]string, 0, len(m))
	for k := range m {
		ks = append(ks, k)
	}
	sort.Strings(ks)
	return strings.Join(ks, ",")
}

// traceRows 从 traces 表按时间倒序取链路（FINAL 去重）。
func (d *DB) traceRows(ctx context.Context, f store.Filter, limit, offset int) ([]model.TraceSummary, int64, error) {
	if limit <= 0 {
		limit = 50
	}
	cb := &q{}
	cb.write("SELECT count() AS n FROM traces FINAL")
	traceWhere(cb, f)
	var total int64
	if err := d.queryOne(ctx, cb.String(), cb.argsList(), &total); err != nil {
		return nil, 0, err
	}
	b := &q{}
	b.write("SELECT " + traceColumns + " FROM traces FINAL")
	traceWhere(b, f)
	dir := "DESC"
	if f.DescSet && !f.Desc {
		dir = "ASC"
	}
	b.write(fmt.Sprintf(" ORDER BY start_ms %s LIMIT %d OFFSET %d", dir, limit, offset))
	out := make([]model.TraceSummary, 0, limit)
	err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		var t model.TraceSummary
		t.Tenant = rawString(row, "tenant")
		t.Env = rawString(row, "env")
		t.System = rawString(row, "system")
		t.TraceID = rawString(row, "trace_id")
		t.Service = rawString(row, "service")
		t.Agent = rawString(row, "agent")
		t.App = rawString(row, "app")
		t.Name = rawString(row, "name")
		t.SessionID = rawString(row, "session_id")
		t.UserID = rawString(row, "user_id")
		t.StartMs = rawInt(row, "start_ms")
		t.EndMs = rawInt(row, "end_ms")
		t.DurationMs = rawInt(row, "duration_ms")
		t.SpanCount = rawInt(row, "span_count")
		t.ErrorCount = rawInt(row, "error_count")
		t.InputTokens = rawInt(row, "input_tokens")
		t.OutputTokens = rawInt(row, "output_tokens")
		t.CostUSD = rawFloat(row, "cost_usd")
		t.Status = model.Status(rawString(row, "status"))
		if ms := rawString(row, "models"); ms != "" {
			t.Models = strings.Split(ms, ",")
		}
		if ts := rawString(row, "tools"); ts != "" {
			t.Tools = strings.Split(ts, ",")
		}
		out = append(out, t)
		return nil
	})
	return out, total, err
}

// Applications：按 (system, app) 聚合，链路口径（不再是 span 口径）。
func (d *DB) applicationsFromTraces(ctx context.Context, f store.Filter) ([]store.AppStat, error) {
	b := &q{}
	b.write("SELECT system AS sys, app AS a, count() AS req, countIf(error_count > 0) AS errs," +
		" sum(input_tokens + output_tokens) AS tok, sum(cost_usd) AS cost," +
		" arrayElement(arraySort(groupArray(duration_ms)), toUInt32(ceil(0.95 * count()))) AS p95," +
		" groupUniqArray(service) AS svcs, groupUniqArray(models) AS mds" +
		" FROM traces FINAL")
	traceWhere(b, f)
	b.write(" GROUP BY sys, a ORDER BY req DESC LIMIT 200")
	out := []store.AppStat{}
	err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		a := store.AppStat{
			System: rawString(row, "sys"), App: rawString(row, "a"),
			Requests: rawInt(row, "req"), Errors: rawInt(row, "errs"),
			Tokens: rawInt(row, "tok"), Cost: rawFloat(row, "cost"),
			P95: rawFloat(row, "p95"),
		}
		a.Services = rawStrings(row, "svcs")
		for _, m := range rawStrings(row, "mds") {
			for _, one := range strings.Split(m, ",") {
				if one != "" {
					a.Models = append(a.Models, one)
				}
			}
		}
		if a.Requests > 0 {
			a.ErrorRate = float64(a.Errors) / float64(a.Requests) * 100
		}
		out = append(out, a)
		return nil
	})
	return out, err
}

// ObservedServiceSystems：服务 → 系统归属（从 traces 实际观测）。
func (d *DB) observedServiceSystems(ctx context.Context, f store.Filter) ([]store.SvcSys, error) {
	b := &q{}
	b.write("SELECT service AS s, system AS sy, count() AS n FROM traces FINAL")
	traceWhere(b, f)
	b.write(" GROUP BY s, sy ORDER BY n DESC LIMIT 500")
	out := []store.SvcSys{}
	err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		out = append(out, store.SvcSys{
			Service: rawString(row, "s"), System: rawString(row, "sy"), Requests: rawInt(row, "n"),
		})
		return nil
	})
	return out, err
}

// tracesBreakdown：按 traces 表聚合某个维度（service/system/app/agent/env/status）。
// 成本/调用数都是链路口径；p95 用最近秩（与 SQLite 的 ceil(0.95n) 一致）。
func (d *DB) tracesBreakdown(ctx context.Context, f store.Filter, field string, limit int) ([]model.BreakdownRow, error) {
	col, ok := map[string]string{
		"service": "service", "system": "system", "app": "app",
		"agent": "agent", "env": "env", "status": "status",
	}[strings.ToLower(field)]
	if !ok {
		return nil, fmt.Errorf("unsupported trace breakdown field %q", field)
	}
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	b := &q{}
	b.write("SELECT " + col + " AS k, count() AS c, countIf(error_count > 0) AS e," +
		" sum(input_tokens + output_tokens) AS tok, sum(cost_usd) AS cost," +
		" arrayElement(arraySort(groupArray(duration_ms)), toUInt32(ceil(0.95 * count()))) AS p95" +
		" FROM traces FINAL")
	traceWhere(b, f)
	b.write(fmt.Sprintf(" GROUP BY k ORDER BY c DESC LIMIT %d", limit))
	out := []model.BreakdownRow{}
	err := d.queryJSON(ctx, b.String(), b.argsList(), func(row map[string]jsonRaw) error {
		n := rawInt(row, "c")
		r := model.BreakdownRow{
			Key: rawString(row, "k"), Count: n, Errors: rawInt(row, "e"),
			Tokens: rawInt(row, "tok"), CostUSD: rawFloat(row, "cost"), P95: rawFloat(row, "p95"),
		}
		out = append(out, r)
		return nil
	})
	// 占比必须和明细一起算：成本页/服务页的「占比」列在 CH 上曾全是 0.0%
	var total int64
	for i := range out {
		total += out[i].Count
	}
	if total > 0 {
		for i := range out {
			out[i].Share = float64(out[i].Count) / float64(total) * 100
		}
	}
	return out, err
}
