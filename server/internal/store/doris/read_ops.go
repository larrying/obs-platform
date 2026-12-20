package doris

import (
	"context"
	"fmt"
	"sort"
	"strings"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// TraceDistribution 返回 trace 耗时的 16 桶分布（与 SQLite histEdges 一致）。
func (d *DB) TraceDistribution(ctx context.Context, f store.Filter) ([]store.HistBucket, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	w, args := d.whereTraces(f)
	var sums, errSums []string
	for i := 0; i < 16; i++ {
		var lo, hi float64
		if i > 0 {
			lo = histEdges[i-1]
		}
		if i < len(histEdges) {
			hi = histEdges[i]
		}
		var cond string
		if i == 0 {
			cond = fmt.Sprintf("`duration_ms` < %g", hi)
		} else if i < len(histEdges) {
			cond = fmt.Sprintf("`duration_ms` >= %g AND `duration_ms` < %g", lo, hi)
		} else {
			cond = fmt.Sprintf("`duration_ms` >= %g", lo)
		}
		sums = append(sums, "COALESCE(SUM(CASE WHEN "+cond+" THEN 1 ELSE 0 END),0)")
		errSums = append(errSums, "COALESCE(SUM(CASE WHEN `status`='error' AND ("+cond+") THEN 1 ELSE 0 END),0)")
	}
	q := "SELECT " + strings.Join(sums, ",") + "," + strings.Join(errSums, ",") + " FROM `traces` WHERE " + w
	vals := make([]int64, 32)
	ptrs := make([]any, 32)
	for i := range vals {
		ptrs[i] = &vals[i]
	}
	if err := d.db.QueryRowContext(ctx, q, args...).Scan(ptrs...); err != nil {
		return nil, fmt.Errorf("doris: trace distribution: %w", err)
	}
	out := make([]store.HistBucket, 16)
	for i := 0; i < 16; i++ {
		var to float64
		if i < len(histEdges) {
			to = histEdges[i]
		} else {
			to = 0 // 溢出桶不设上限
		}
		from := 0.0
		if i > 0 {
			from = histEdges[i-1]
		}
		out[i] = store.HistBucket{FromMs: from, ToMs: to, Count: vals[i], Errors: vals[16+i]}
	}
	return out, nil
}

// Edges 返回 service → tool/model 的调用边（span 口径）。
func (d *DB) Edges(ctx context.Context, f store.Filter) ([]store.Edge, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	w, args := d.whereSpans(f)
	out := make([]store.Edge, 0, 32)
	for _, q := range []struct {
		kind, toCol, cond string
	}{
		{"tool", "`tool_name`", "`kind`='tool' AND `tool_name` <> ''"},
		{"model", "`model`", "`kind`='llm' AND `model` <> ''"},
	} {
		sql := "SELECT `service` AS s, " + q.toCol + " AS t, COUNT(*) AS c, " +
			"COALESCE(SUM(CASE WHEN `status`='error' THEN 1 ELSE 0 END),0) AS e, " +
			"COALESCE(SUM(`cost_usd`),0) AS cost FROM `spans` WHERE " + q.cond + " AND " + w +
			" GROUP BY `service`, " + q.toCol + " ORDER BY c DESC LIMIT 200"
		rows, err := d.db.QueryContext(ctx, sql, args...)
		if err != nil {
			return nil, fmt.Errorf("doris: edges %s: %w", q.kind, err)
		}
		for rows.Next() {
			e := store.Edge{Kind: q.kind}
			if err := rows.Scan(&e.From, &e.To, &e.Count, &e.Errors, &e.Cost); err != nil {
				rows.Close()
				return nil, err
			}
			out = append(out, e)
		}
		rows.Close()
	}
	return out, nil
}

// TopErrors 返回错误聚类（type/message/service），limit 默认 10、上限 50。
func (d *DB) TopErrors(ctx context.Context, f store.Filter, limit int) ([]store.ErrorGroup, error) {
	if limit <= 0 || limit > 50 {
		limit = 10
	}
	f.Status = ""
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	w, args := d.whereSpans(f)
	q := "SELECT COALESCE(NULLIF(`error_type`,''),'(unknown)'), " +
		"SUBSTR(COALESCE(NULLIF(`error_msg`,''),'(no message)'),1,80), " +
		"COUNT(*), MIN(`start_ms`), MAX(`start_ms`), MIN(`trace_id`), MAX(`service`), MAX(`tool_name`), " +
		"COALESCE(SUM(`cost_usd`),0) FROM `spans` WHERE `status`='error' AND " + w +
		" GROUP BY COALESCE(NULLIF(`error_type`,''),'(unknown)'), " +
		"SUBSTR(COALESCE(NULLIF(`error_msg`,''),'(no message)'),1,80), `service` " +
		"ORDER BY 3 DESC LIMIT " + fmt.Sprint(limit)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: top errors: %w", err)
	}
	defer rows.Close()
	var out []store.ErrorGroup
	for rows.Next() {
		var g store.ErrorGroup
		if err := rows.Scan(&g.Type, &g.Message, &g.Count, &g.FirstMs, &g.LastMs,
			&g.TraceID, &g.Service, &g.Tool, &g.CostUSD); err != nil {
			return nil, err
		}
		out = append(out, g)
	}
	return out, rows.Err()
}

// ListSessions 读 sessions 聚合表；namespace/service/app 通过 traces 反查。
func (d *DB) ListSessions(ctx context.Context, f store.Filter) ([]model.Session, int64, error) {
	f.Normalize()
	if f.Limit <= 0 || f.Limit > 500 {
		f.Limit = 50
	}
	var cond []string
	var args []any
	if f.Tenant != "" {
		cond = append(cond, "`tenant` = ?")
		args = append(args, f.Tenant)
	}
	if f.UserID != "" {
		cond = append(cond, "`user_id` = ?")
		args = append(args, f.UserID)
	}
	if f.Session != "" {
		cond = append(cond, "`session_id` = ?")
		args = append(args, f.Session)
	}
	if f.FromMs > 0 {
		cond = append(cond, "`end_ms` >= ?")
		args = append(args, f.FromMs)
	}
	if f.ToMs > 0 {
		cond = append(cond, "`start_ms` < ?")
		args = append(args, f.ToMs)
	}
	// 会话表已反范式化 namespace/env/service/app，直接过滤（老数据为空则落空）。
	if f.Env != "" {
		cond = append(cond, "`env` = ?")
		args = append(args, f.Env)
	}
	if f.Agent != "" {
		cond = append(cond, "`agent` = ?")
		args = append(args, f.Agent)
	}
	if f.Namespace != "" {
		cond = append(cond, "`namespace` = ?")
		args = append(args, f.Namespace)
	}
	if f.Service != "" {
		cond = append(cond, "`service` = ?")
		args = append(args, f.Service)
	}
	if f.App != "" {
		cond = append(cond, "`app` = ?")
		args = append(args, f.App)
	}
	if f.Status != "" {
		if f.Status == "error" {
			cond = append(cond, "`error_count` > 0")
		} else {
			cond = append(cond, "`error_count` = 0")
		}
	}
	where := "1=1"
	if len(cond) > 0 {
		where = strings.Join(cond, " AND ")
	}
	var total int64
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM `sessions` WHERE "+where, args...).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("doris: count sessions: %w", err)
	}
	q := "SELECT `tenant`,`session_id`,`user_id`,`agent`,`type`,`start_ms`,`end_ms`,`turns`,`traces`," +
		"`error_count`,`input_tokens`,`output_tokens`,`cost_usd`,`satisfaction` FROM `sessions` WHERE " + where +
		" ORDER BY `start_ms` DESC LIMIT " + fmt.Sprint(f.Limit) + " OFFSET " + fmt.Sprint(f.Offset)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, 0, fmt.Errorf("doris: list sessions: %w", err)
	}
	defer rows.Close()
	out := make([]model.Session, 0, f.Limit)
	for rows.Next() {
		var s model.Session
		if err := rows.Scan(&s.Tenant, &s.SessionID, &s.UserID, &s.Agent, &s.Type, &s.StartMs, &s.EndMs,
			&s.Turns, &s.Traces, &s.ErrorCount, &s.InputTokens, &s.OutputTokens, &s.CostUSD, &s.Satisfaction); err != nil {
			return nil, 0, fmt.Errorf("doris: scan session: %w", err)
		}
		if s.ErrorCount > 0 {
			s.Status = "error"
		} else {
			s.Status = "ok"
		}
		out = append(out, s)
	}
	return out, total, rows.Err()
}

// SessionTraces 返回一个会话下的链路。
func (d *DB) SessionTraces(ctx context.Context, tenant, sessionID string, f store.Filter) ([]model.TraceSummary, error) {
	f.Tenant = tenant
	f.Session = sessionID
	f.Limit = 500
	f.Offset = 0
	traces, _, err := d.ListTraces(ctx, f)
	return traces, err
}

var spanFacetFields = []string{"service", "status", "kind", "model", "agent", "app", "namespace", "env", "tool", "provider"}
var traceFacetFields = []string{"service", "status", "namespace", "env", "agent", "app", "model", "tool"}

// Facets 返回 span 维度的分面（每个字段一组 Top 值）。
func (d *DB) Facets(ctx context.Context, f store.Filter) ([]store.Facet, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	w, args := d.whereSpans(f)
	out := make([]store.Facet, 0, len(spanFacetFields))
	for _, field := range spanFacetFields {
		col, ok := spanCol(field)
		if !ok {
			continue
		}
		items, err := d.facetItems(ctx, "`spans`", col, field, w, args)
		if err != nil {
			return nil, err
		}
		out = append(out, store.Facet{Field: field, Items: items})
	}
	markOutliers(out)
	return out, nil
}

// TracesFacets 返回 trace 维度的分面。
func (d *DB) TracesFacets(ctx context.Context, f store.Filter) ([]store.Facet, error) {
	return d.tracesFacetsFields(ctx, f, traceFacetFields)
}

// TracesFacetsFields 只统计请求的维度；Doris 周期表只支持 traceFacetFields
// 里的维度，未支持的（model/tool）按旧行为跳过。
func (d *DB) TracesFacetsFields(ctx context.Context, f store.Filter, fields []string) ([]store.Facet, error) {
	if len(fields) == 0 {
		fields = traceFacetFields
	}
	set := make(map[string]bool, len(fields))
	for _, fld := range fields {
		set[fld] = true
	}
	all := make([]string, 0, len(traceFacetFields))
	for _, fld := range traceFacetFields {
		if set[fld] {
			all = append(all, fld)
		}
	}
	return d.tracesFacetsFields(ctx, f, all)
}

// tracesFacetsFields 计算给定 trace 维度的分面（model/tool 走多重值拆分）。
func (d *DB) tracesFacetsFields(ctx context.Context, f store.Filter, fields []string) ([]store.Facet, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	w, args := d.whereTraces(f)
	out := make([]store.Facet, 0, len(fields))
	for _, field := range fields {
		if field == "model" || field == "tool" {
			fc, err := d.traceMultiFacet(ctx, f, field)
			if err != nil {
				return nil, err
			}
			out = append(out, fc)
			continue
		}
		col, ok := traceCol(field)
		if !ok {
			continue
		}
		items, err := d.facetItems(ctx, "`traces`", col, field, w, args)
		if err != nil {
			return nil, err
		}
		out = append(out, store.Facet{Field: field, Items: items})
	}
	markOutliers(out)
	return out, nil
}

// traceMultiFacet 统计 traces 的 model / tool：Doris 的 traces 表没有独立的
// model/tool 列，只有 models/tools 两个逗号拼接列（与 SQLite 同一份写入语义）。
// 不依赖 Doris 的数组表函数（不同版本差异大），拉回 (models, tools, status) 后在
// Go 里拆分聚合；traces 查询本身有窗口上限，字段集合与 SQLite 的 facets 一致。
func (d *DB) traceMultiFacet(ctx context.Context, f store.Filter, field string) (store.Facet, error) {
	col := "models"
	if field == "tool" {
		col = "tools"
	}
	w, args := d.whereTraces(f)
	q := "SELECT `" + col + "`, `status` FROM `traces` WHERE " + w
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return store.Facet{}, fmt.Errorf("doris: facet %s: %w", field, err)
	}
	defer rows.Close()
	type agg struct {
		count, errors int64
	}
	acc := map[string]*agg{}
	for rows.Next() {
		var raw, status string
		if err := rows.Scan(&raw, &status); err != nil {
			return store.Facet{}, err
		}
		for _, v := range splitList(raw) {
			a := acc[v]
			if a == nil {
				a = &agg{}
				acc[v] = a
			}
			a.count++
			if status == "error" {
				a.errors++
			}
		}
	}
	if err := rows.Err(); err != nil {
		return store.Facet{}, err
	}
	items := make([]store.FacetItem, 0, len(acc))
	for v, a := range acc {
		items = append(items, store.FacetItem{Value: v, Count: a.count, Errors: a.errors})
	}
	sort.Slice(items, func(i, j int) bool {
		if items[i].Count != items[j].Count {
			return items[i].Count > items[j].Count
		}
		return items[i].Value < items[j].Value
	})
	if len(items) > 50 {
		items = items[:50]
	}
	return store.Facet{Field: field, Items: items}, nil
}

// Facet 返回单个字段的分面。
func (d *DB) Facet(ctx context.Context, f store.Filter, field string) (store.Facet, error) {
	col, ok := spanCol(field)
	if !ok {
		return store.Facet{}, fmt.Errorf("doris: unsupported facet field %q", field)
	}
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return store.Facet{}, err
	}
	w, args := d.whereSpans(f)
	items, err := d.facetItems(ctx, "`spans`", col, field, w, args)
	if err != nil {
		return store.Facet{}, err
	}
	fs := []store.Facet{{Field: field, Items: items}}
	markOutliers(fs)
	return fs[0], nil
}

// facetKeySQL 返回分面取值的表达式。空值哨兵与 SQLite 一致：namespace 用 '-'
// 表示未归属命名空间（前端 shell.tsx 按 '-' 显示「未归属命名空间」），其余字段
// 用 '(none)'。列名由调用方从 spanCol/traceCol 白名单取得，不接受用户输入。
func facetKeySQL(col string) string {
	if col == "namespace" {
		return "COALESCE(NULLIF(`namespace`,''),'-')"
	}
	return "COALESCE(NULLIF(`" + col + "`,''),'(none)')"
}

// markOutliers 把错误率显著高于该字段均值的取值标成 Outlier（前端的 OUTLIERS
// 分组），与 SQLite 的 markOutliers 同口径：样本数 ≥20 才参与，错误率 ≥5% 且
// ≥ 该字段均值的两倍。样本不足 20 的取值与 SQLite 一样不算 Rate（留 0）。
func markOutliers(facets []store.Facet) {
	for fi := range facets {
		var total, errs int64
		for _, it := range facets[fi].Items {
			total += it.Count
			errs += it.Errors
		}
		if total == 0 {
			continue
		}
		base := float64(errs) / float64(total) * 100
		for i := range facets[fi].Items {
			it := &facets[fi].Items[i]
			if it.Count < 20 {
				continue
			}
			it.Rate = float64(it.Errors) / float64(it.Count) * 100
			if it.Rate >= 5 && it.Rate >= base*2 {
				it.Outlier = true
			}
		}
	}
}

func (d *DB) facetItems(ctx context.Context, table, col, field, where string, args []any) ([]store.FacetItem, error) {
	q := "SELECT " + facetKeySQL(col) + " AS k, COUNT(*) AS c, " +
		"COALESCE(SUM(CASE WHEN `status`='error' THEN 1 ELSE 0 END),0) AS e FROM " + table +
		" WHERE " + where + " GROUP BY k ORDER BY c DESC LIMIT 50"
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: facet %s: %w", field, err)
	}
	defer rows.Close()
	var out []store.FacetItem
	for rows.Next() {
		var it store.FacetItem
		if err := rows.Scan(&it.Value, &it.Count, &it.Errors); err != nil {
			return nil, err
		}
		out = append(out, it)
	}
	return out, rows.Err()
}
