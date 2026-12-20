package doris

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

// ListTraces 从 traces（由写入侧从 spans 派生）读链路列表。
//
// 分页：多取一行（LIMIT limit+1）探测是否还有下一页，写回 f.HasMore；返回的切片
// 仍截到 limit 条。这是必要的——接口没有 hasMore 返回值，handler 只能靠 hasMore
// 决定要不要给 next_cursor，否则末页也会返回一个指向末尾的假游标（再翻一页是空）。
func (d *DB) ListTraces(ctx context.Context, f store.Filter) ([]model.TraceSummary, int64, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, 0, err
	}
	if err := guardListWindow(f); err != nil {
		return nil, 0, err
	}
	if f.Limit <= 0 || f.Limit > 500 {
		f.Limit = 50
	}
	w, args := d.whereTraces(f)

	var total int64
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM `traces` WHERE "+w, args...).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("doris: count traces: %w", err)
	}

	dir := "DESC"
	cmp := "<"
	if f.DescSet && !f.Desc {
		dir = "ASC"
		cmp = ">"
	}
	order := "`start_ms`"
	switch f.OrderBy {
	case "duration_ms", "cost_usd", "start_ms":
		order = "`" + f.OrderBy + "`"
	}
	if f.Cursor != "" {
		if ms, id, ok := store.DecodeCursor(f.Cursor); ok {
			w += " AND (`start_ms` " + cmp + " ? OR (`start_ms` = ? AND `trace_id` " + cmp + " ?))"
			args = append(args, ms, ms, id)
			f.Offset = 0
		}
	}
	q := "SELECT `tenant`,`env`,`namespace`,`trace_id`,`service`,`agent`,`agent_id`,`agent_type`," +
		"COALESCE(NULLIF(`app`,''),`service`),`app_id`,`app_mode`,`name`,`session_id`,`user_id`,`start_ms`,`end_ms`,`duration_ms`," +
		"`span_count`,`error_count`,`input_tokens`,`output_tokens`,`cost_usd`,`status`,`models`,`tools` " +
		"FROM `traces` WHERE " + w + " ORDER BY " + order + " " + dir + ", `trace_id` " + dir +
		fmt.Sprintf(" LIMIT %d OFFSET %d", f.Limit+1, f.Offset)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, 0, fmt.Errorf("doris: list traces: %w", err)
	}
	defer rows.Close()

	out := make([]model.TraceSummary, 0, f.Limit)
	for rows.Next() {
		var t model.TraceSummary
		var status, models, tools string
		if err := rows.Scan(&t.Tenant, &t.Env, &t.Namespace, &t.TraceID, &t.Service, &t.Agent, &t.AgentID,
			&t.AgentType, &t.App, &t.AppID, &t.AppMode, &t.Name, &t.SessionID, &t.UserID, &t.StartMs, &t.EndMs, &t.DurationMs,
			&t.SpanCount, &t.ErrorCount, &t.InputTokens, &t.OutputTokens, &t.CostUSD, &status, &models, &tools); err != nil {
			return nil, 0, fmt.Errorf("doris: scan trace: %w", err)
		}
		t.Status = model.Status(status)
		t.Models = splitList(models)
		t.Tools = splitList(tools)
		out = append(out, t)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	// 多取的那一行只用来判断有没有下一页，不进返回值。
	more := pageHasMore(len(out), f.Limit)
	if more {
		out = out[:f.Limit]
	}
	if f.HasMore != nil {
		*f.HasMore = more
	}
	if f.Preview && len(out) > 0 {
		d.fillTracePreviews(ctx, out)
	}
	return out, total, nil
}

// fillTracePreviews 取每条链路的输入/输出摘要：输入用最早一条有输入的 llm span，
// 输出用最晚一条有输出的 llm span（与 SQLite ListTraces 同口径——一条链路里常有多条
// LLM 调用，输入在第一条、最终回答在最后一条；只取同一条会缺一侧）。
// 不用相关子查询：Doris 对相关标量子查询支持有限，批量 IN + Go 端挑选更稳。
func (d *DB) fillTracePreviews(ctx context.Context, rows []model.TraceSummary) {
	ids := make([]string, 0, len(rows))
	for _, t := range rows {
		ids = append(ids, t.TraceID)
	}
	type pv struct {
		in, out       string
		hasIn, hasOut bool
	}
	got := make(map[string]pv, len(ids))
	for start := 0; start < len(ids); start += deriveChunkIDs {
		end := start + deriveChunkIDs
		if end > len(ids) {
			end = len(ids)
		}
		chunk := ids[start:end]
		// 租户护栏：preview 查询必须限定租户，防止跨租户互读。
		q := "SELECT `trace_id`,`input_preview`,`output_preview` FROM `spans` WHERE `tenant`=? AND `kind`='llm' AND `trace_id` IN (" +
			placeholders(len(chunk)) + ") ORDER BY `start_ms` ASC"
		rs, err := d.db.QueryContext(ctx, q, append([]any{rows[0].Tenant}, anySlice(chunk)...)...)
		if err != nil {
			return
		}
		for rs.Next() {
			var id string
			var in, out sql.NullString
			if err := rs.Scan(&id, &in, &out); err != nil {
				continue
			}
			p := got[id]
			// 升序遍历：输入只取第一条非空（最早），输出持续覆盖（最晚非空）
			if !p.hasIn && strings.TrimSpace(in.String) != "" {
				p.in, p.hasIn = in.String, true
			}
			if strings.TrimSpace(out.String) != "" {
				p.out, p.hasOut = out.String, true
			}
			got[id] = p
		}
		rs.Close()
	}
	for i := range rows {
		if p, ok := got[rows[i].TraceID]; ok {
			rows[i].PreviewIn = p.in
			rows[i].PreviewOut = p.out
		}
	}
}

// ListSpans 读 span 明细。
//
// 分页同 ListTraces：多取一行探测下一页（hasMore 写回 f.HasMore），返回的切片截到 limit。
func (d *DB) ListSpans(ctx context.Context, f store.Filter) ([]*model.Span, int64, error) {
	f.Normalize()
	if err := unsupportedFilter(f); err != nil {
		return nil, 0, err
	}
	if err := guardListWindow(f); err != nil {
		return nil, 0, err
	}
	if f.Limit <= 0 || f.Limit > 5000 {
		f.Limit = 500
	}
	w, args := d.whereSpans(f)

	var total int64
	if err := d.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM `spans` WHERE "+w, args...).Scan(&total); err != nil {
		return nil, 0, fmt.Errorf("doris: count spans: %w", err)
	}
	dir := "ASC"
	cmp := ">"
	if f.Desc {
		dir = "DESC"
		cmp = "<"
	}
	if f.Cursor != "" {
		if ms, id, ok := store.DecodeCursor(f.Cursor); ok {
			w += " AND (`start_ms` " + cmp + " ? OR (`start_ms` = ? AND `span_id` " + cmp + " ?))"
			args = append(args, ms, ms, id)
			f.Offset = 0
		}
	}
	q := "SELECT `tenant`,`env`,`namespace`,`trace_id`,`span_id`,`parent_id`,`session_id`,`user_id`," +
		"`service`,`agent`,`agent_id`,`agent_type`,`app`,`app_id`,`app_mode`,`name`,`kind`,`span_kind`,`start_ms`,`end_ms`,`duration_ms`," +
		"`status`,`error_type`,`error_msg`,`gen_ai_system`,`model`,`input_tokens`,`output_tokens`,`cost_usd`," +
		"`finish_reason`,`tool_name`,`prompt_name`,`prompt_version`,`retry_count`,`cache_hit`,`attrs`," +
		"`input_preview`,`output_preview`,`events` FROM `spans` WHERE " + w +
		" ORDER BY `start_ms` " + dir + ", `span_id` " + dir + fmt.Sprintf(" LIMIT %d OFFSET %d", f.Limit+1, f.Offset)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, 0, fmt.Errorf("doris: list spans: %w", err)
	}
	defer rows.Close()
	out := make([]*model.Span, 0, f.Limit)
	for rows.Next() {
		s := &model.Span{}
		var status, kind, attrs, events string
		var cacheHit int
		if err := rows.Scan(&s.Tenant, &s.Env, &s.Namespace, &s.TraceID, &s.SpanID, &s.ParentID, &s.SessionID,
			&s.UserID, &s.Service, &s.Agent, &s.AgentID, &s.AgentType, &s.App, &s.AppID, &s.AppMode, &s.Name, &kind, &s.SpanKind,
			&s.StartMs, &s.EndMs, &s.DurationMs, &status, &s.ErrorType, &s.ErrorMsg, &s.GenAISystem,
			&s.Model, &s.InputTokens, &s.OutputTokens, &s.CostUSD, &s.FinishReason, &s.ToolName,
			&s.PromptName, &s.PromptVersion, &s.RetryCount, &cacheHit, &attrs,
			&s.InputPreview, &s.OutputPreview, &events); err != nil {
			return nil, 0, fmt.Errorf("doris: scan span: %w", err)
		}
		s.Kind = model.SpanKind(kind)
		s.Status = model.Status(status)
		s.CacheHit = cacheHit == 1
		_ = json.Unmarshal([]byte(attrs), &s.Attrs)
		_ = json.Unmarshal([]byte(events), &s.Events)
		out = append(out, s)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	// 多取的那一行只用来判断有没有下一页，不进返回值。
	more := pageHasMore(len(out), f.Limit)
	if more {
		out = out[:f.Limit]
	}
	if f.HasMore != nil {
		*f.HasMore = more
	}
	return out, total, nil
}

// pageHasMore 根据「LIMIT limit+1」探到的行数判断是否还有下一页。
// 只有多出那一行才算有：刚好满 limit 条的末页不能给 next_cursor（再翻一页是空）。
func pageHasMore(rows, limit int) bool {
	return limit > 0 && rows > limit
}

func (d *DB) SpansByTraceIDs(ctx context.Context, ids []string) ([]*model.Span, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	// 租户护栏：按 trace 归属租户分组查询，防止跨租户 trace_id 撞名互读。
	ph := placeholders(len(ids))
	q := "SELECT `tenant`,`trace_id` FROM `traces` WHERE `trace_id` IN (" + ph + ")"
	rs, err := d.db.QueryContext(ctx, q, anySlice(ids)...)
	if err != nil {
		return nil, fmt.Errorf("doris: resolve tenants: %w", err)
	}
	groups := make(map[string][]string)
	for rs.Next() {
		var t, id string
		if err := rs.Scan(&t, &id); err != nil {
			rs.Close()
			return nil, err
		}
		groups[t] = append(groups[t], id)
	}
	rs.Close()
	if err := rs.Err(); err != nil {
		return nil, err
	}
	var out []*model.Span
	for tenant, tids := range groups {
		spans, _, err := d.ListSpans(ctx, store.Filter{Tenant: tenant, TraceIDs: tids, Limit: 5000})
		if err != nil {
			return nil, err
		}
		out = append(out, spans...)
	}
	return out, nil
}

func splitList(s string) []string {
	if s == "" {
		return nil
	}
	parts := strings.Split(s, ",")
	out := parts[:0]
	for _, p := range parts {
		if p != "" {
			out = append(out, p)
		}
	}
	return out
}

// GetTrace 返回链路详情：summary 从 spans 现算（与 SQLite 同口径），
// 自时间/关键路径复用 model.ComputeTraceDetail。
func (d *DB) traceRowSummary(ctx context.Context, tenant, traceID string) (*model.TraceSummary, error) {
	var t model.TraceSummary
	var status, models, tools string
	err := d.db.QueryRowContext(ctx,
		"SELECT `tenant`,`env`,`namespace`,`trace_id`,`service`,`agent`,`agent_id`,`agent_type`,"+
			"COALESCE(NULLIF(`app`,''),`service`),`app_id`,`app_mode`,`name`,`session_id`,`user_id`,`start_ms`,`end_ms`,`duration_ms`,"+
			"`span_count`,`error_count`,`input_tokens`,`output_tokens`,`cost_usd`,`status`,`models`,`tools` "+
			"FROM `traces` WHERE `tenant`=? AND `trace_id`=? LIMIT 1", tenant, traceID).Scan(
		&t.Tenant, &t.Env, &t.Namespace, &t.TraceID, &t.Service, &t.Agent, &t.AgentID, &t.AgentType,
		&t.App, &t.AppID, &t.AppMode, &t.Name, &t.SessionID, &t.UserID, &t.StartMs, &t.EndMs, &t.DurationMs,
		&t.SpanCount, &t.ErrorCount, &t.InputTokens, &t.OutputTokens, &t.CostUSD, &status, &models, &tools)
	if err == sql.ErrNoRows {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	t.Status = model.Status(status)
	t.Models = splitList(models)
	t.Tools = splitList(tools)
	return &t, nil
}

// GetTrace 返回链路详情：summary 优先取 traces 汇总行（避免超大链路截断失真），
// 旧数据缺行时再从 spans 现算；自时间/关键路径复用 model.ComputeTraceDetail。
func (d *DB) GetTrace(ctx context.Context, tenant, traceID string) (*model.TraceDetail, error) {
	if tenant == "" {
		tenant = "default"
	}
	f := store.Filter{Tenant: tenant, TraceID: traceID, Limit: 5000,
		FromMs: 0, ToMs: time.Now().UnixMilli() + 86400_000}
	spans, total, err := d.ListSpans(ctx, f)
	if err != nil {
		return nil, err
	}
	if len(spans) == 0 {
		return nil, store.ErrNotFound
	}
	det := &model.TraceDetail{Spans: spans}
	rowSum, err := d.traceRowSummary(ctx, tenant, traceID)
	if err != nil {
		return nil, err
	}
	var sum model.TraceSummary
	if rowSum != nil {
		sum = *rowSum
		if sum.SpanCount == 0 {
			sum.SpanCount = total
		}
	} else {
		sum = model.TraceSummary{TraceID: traceID, Tenant: tenant, Status: model.StatusOK, SpanCount: total}
		models := map[string]struct{}{}
		tools := map[string]struct{}{}
		for _, s := range spans {
			if sum.StartMs == 0 || s.StartMs < sum.StartMs {
				sum.StartMs = s.StartMs
			}
			if s.EndMs > sum.EndMs {
				sum.EndMs = s.EndMs
			}
			if s.Status == model.StatusError {
				sum.ErrorCount++
			}
			sum.InputTokens += s.InputTokens
			sum.OutputTokens += s.OutputTokens
			sum.CostUSD += s.CostUSD
			if sum.Namespace == "" && s.Namespace != "" {
				sum.Namespace = s.Namespace
			}
			if sum.App == "" && s.App != "" {
				sum.App = s.App
			}
			if sum.AppID == "" && s.AppID != "" {
				sum.AppID = s.AppID
			}
			if sum.AppMode == "" && s.AppMode != "" {
				sum.AppMode = s.AppMode
			}
			if sum.Agent == "" && s.Agent != "" {
				sum.Agent = s.Agent
			}
			if sum.AgentID == "" && s.AgentID != "" {
				sum.AgentID = s.AgentID
			}
			if sum.AgentType == "" && s.AgentType != "" {
				sum.AgentType = s.AgentType
			}
			if s.IsRoot() {
				if s.Service != "" {
					sum.Service = s.Service
				}
				if s.Agent != "" {
					sum.Agent = s.Agent
				}
				if s.Name != "" {
					sum.Name = s.Name
				}
				if s.SessionID != "" {
					sum.SessionID = s.SessionID
				}
				if s.UserID != "" {
					sum.UserID = s.UserID
				}
				if s.Env != "" {
					sum.Env = s.Env
				}
				if s.Namespace != "" {
					sum.Namespace = s.Namespace
				}
				if s.App != "" {
					sum.App = s.App
				}
				if s.AppID != "" {
					sum.AppID = s.AppID
				}
				if s.AppMode != "" {
					sum.AppMode = s.AppMode
				}
				if s.AgentID != "" {
					sum.AgentID = s.AgentID
				}
				if s.AgentType != "" {
					sum.AgentType = s.AgentType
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
		if sum.App == "" {
			sum.App = sum.Service
		}
		if sum.ErrorCount > 0 {
			sum.Status = model.StatusError
		}
		for m := range models {
			sum.Models = append(sum.Models, m)
		}
		for t := range tools {
			sum.Tools = append(sum.Tools, t)
		}
	}
	det.Summary = sum
	det.SelfTimeMs, det.CriticalPathMs, det.Bottleneck = model.ComputeTraceDetail(spans)
	return det, nil
}
