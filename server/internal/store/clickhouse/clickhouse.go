// Package clickhouse implements store.Store on top of ClickHouse's HTTP
// interface (no CGO dependency).
//
// Reads are served from the AggregatingMergeTree rollups (metrics_1m /
// trace_1m / tool_1m / sessions_1m), which are fed by materialized views in
// schema/single.sql (embedded). The writer only appends raw spans.
package clickhouse

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/obsplatform/obs/server/internal/config"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

type DB struct {
	addrs    []string
	db       string
	user     string
	pass     string
	client   *http.Client
	mu       sync.Mutex
	nextAddr int
}

// Open connects to ClickHouse and verifies the schema is present.
func Open(cfg config.StorageConfig) (*DB, error) {
	ch := cfg.ClickHouse
	if len(ch.Addrs) == 0 {
		return nil, fmt.Errorf("clickhouse.addrs is empty")
	}
	d := &DB{
		addrs: ch.Addrs, db: ch.Database, user: ch.Username, pass: ch.Password,
		client: &http.Client{Timeout: 60 * time.Second,
			Transport: &http.Transport{MaxIdleConnsPerHost: 16, DisableKeepAlives: false}},
	}
	if d.db == "" {
		d.db = "obs"
	}
	if d.user == "" {
		d.user = "default"
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	var n int64
	if err := d.queryOne(ctx, "SELECT count() FROM system.tables WHERE database = {db:String} AND name = 'spans'",
		[]arg{{"db", "String", d.db}}, &n); err != nil {
		return nil, fmt.Errorf("clickhouse ping: %w", err)
	}
	if n == 0 {
		if !ch.AutoSchema {
			return nil, fmt.Errorf("clickhouse database %q has no spans table; apply internal/store/clickhouse/schema/cluster.sql", d.db)
		}
		// Bootstrap the single-node DDL so a bare ClickHouse container is enough
		// (no host bind-mount of SQL files). Idempotent: IF NOT EXISTS everywhere.
		if err := d.applySchema(ctx); err != nil {
			return nil, err
		}
	}
	return d, nil
}

func (d *DB) Close() error { return nil }

// ---------------------------------------------------------------------------
// HTTP + parameter plumbing
// ---------------------------------------------------------------------------

type arg struct {
	name, typ string
	val       string
}

// q is a tiny SQL builder that emits ClickHouse named parameters.
type q struct {
	sb   strings.Builder
	args []arg
}

func (b *q) String() string { return b.sb.String() }

func (b *q) s(v string) string {
	name := fmt.Sprintf("p%d", len(b.args))
	b.args = append(b.args, arg{name, "String", v})
	return "{" + name + ":String}"
}

func (b *q) i(v int64) string {
	name := fmt.Sprintf("p%d", len(b.args))
	b.args = append(b.args, arg{name, "Int64", strconv.FormatInt(v, 10)})
	return "{" + name + ":Int64}"
}

func (b *q) f(v float64) string {
	name := fmt.Sprintf("p%d", len(b.args))
	b.args = append(b.args, arg{name, "Float64", strconv.FormatFloat(v, 'f', -1, 64)})
	return "{" + name + ":Float64}"
}

func (b *q) write(s string) { b.sb.WriteString(s) }

func (b *q) argsList() []arg { return b.args }

func (d *DB) pickAddr() string {
	d.mu.Lock()
	defer d.mu.Unlock()
	a := d.addrs[d.nextAddr%len(d.addrs)]
	d.nextAddr++
	return a
}

func (d *DB) post(ctx context.Context, sql string, args []arg) ([]byte, error) {
	u, err := url.Parse("http://" + d.pickAddr() + "/")
	if err != nil {
		return nil, err
	}
	vals := u.Query()
	vals.Set("database", d.db)
	for _, a := range args {
		vals.Set("param_"+a.name, a.val)
	}
	u.RawQuery = vals.Encode()
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, u.String(), bytes.NewBufferString(sql))
	if err != nil {
		return nil, err
	}
	req.Header.Set("X-ClickHouse-User", d.user)
	if d.pass != "" {
		req.Header.Set("X-ClickHouse-Key", d.pass)
	}
	req.Header.Set("Content-Type", "text/plain")
	resp, err := d.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 64<<20))
	if resp.StatusCode != 200 {
		return nil, fmt.Errorf("clickhouse %d: %s", resp.StatusCode, strings.TrimSpace(string(body)))
	}
	return body, nil
}

// queryJSON streams rows in JSONEachRow format.
func (d *DB) queryJSON(ctx context.Context, sql string, args []arg, fn func(row map[string]json.RawMessage) error) error {
	body, err := d.post(ctx, sql+" FORMAT JSONEachRow", args)
	if err != nil {
		return err
	}
	dec := json.NewDecoder(bytes.NewReader(body))
	for {
		row := map[string]json.RawMessage{}
		if err := dec.Decode(&row); err == io.EOF {
			return nil
		} else if err != nil {
			return err
		}
		if err := fn(row); err != nil {
			return err
		}
	}
}

// queryOne scans a single row positionally using TSVRaw, which preserves column
// order (JSON objects do not).
func (d *DB) queryOne(ctx context.Context, sql string, args []arg, scan ...any) error {
	body, err := d.post(ctx, sql+" FORMAT TSVRaw", args)
	if err != nil {
		return err
	}
	line := strings.TrimRight(string(body), "\n")
	if line == "" {
		return fmt.Errorf("no rows")
	}
	fields := strings.Split(line, "\t")
	for i, dst := range scan {
		val := ""
		if i < len(fields) {
			val = fields[i]
		}
		if val == "\\N" {
			val = ""
		}
		switch p := dst.(type) {
		case *int64:
			if val == "" {
				*p = 0
				continue
			}
			n, err := strconv.ParseInt(val, 10, 64)
			if err != nil {
				f, ferr := strconv.ParseFloat(val, 64)
				if ferr != nil {
					return fmt.Errorf("scan int %q: %w", val, err)
				}
				n = int64(f)
			}
			*p = n
		case *uint64:
			n, _ := strconv.ParseUint(val, 10, 64)
			*p = n
		case *float64:
			if val == "" {
				*p = 0
				continue
			}
			f, err := strconv.ParseFloat(val, 64)
			if err != nil {
				// ClickHouse emits NaN/inf for aggregates over empty sets.
				if strings.EqualFold(val, "nan") || strings.Contains(strings.ToLower(val), "inf") {
					*p = 0
					continue
				}
				return fmt.Errorf("scan float %q: %w", val, err)
			}
			*p = finite(f)
		case *string:
			*p = val
		default:
			return fmt.Errorf("unsupported scan target %T", dst)
		}
	}
	return nil
}

type jsonRaw = json.RawMessage

func jsonUnmarshal(raw json.RawMessage, dst any) error {
	if len(raw) == 0 {
		return nil
	}
	return json.Unmarshal(raw, dst)
}

func rawString(m map[string]json.RawMessage, k string) string {
	var s string
	_ = json.Unmarshal(m[k], &s)
	return s
}

func rawInt(m map[string]json.RawMessage, k string) int64 {
	raw := m[k]
	if len(raw) == 0 {
		return 0
	}
	// ClickHouse serialises UInt64/Int64 as strings in JSONEachRow.
	var str string
	if err := json.Unmarshal(raw, &str); err == nil {
		n, _ := strconv.ParseInt(str, 10, 64)
		if n == 0 {
			if f, ferr := strconv.ParseFloat(str, 64); ferr == nil {
				return int64(f)
			}
		}
		return n
	}
	var n int64
	if err := json.Unmarshal(raw, &n); err == nil {
		return n
	}
	var f float64
	_ = json.Unmarshal(raw, &f)
	return int64(f)
}

// finite guards against NaN/Inf from ClickHouse aggregates (empty windows
// return NaN for quantileMerge, which breaks JSON encoding).
func finite(v float64) float64 {
	if math.IsNaN(v) || math.IsInf(v, 0) {
		return 0
	}
	return v
}

func rawFloat(m map[string]json.RawMessage, k string) float64 {
	var f float64
	if err := json.Unmarshal(m[k], &f); err != nil {
		var n int64
		_ = json.Unmarshal(m[k], &n)
		return float64(n)
	}
	return finite(f)
}

func rawStrings(m map[string]json.RawMessage, k string) []string {
	var out []string
	_ = json.Unmarshal(m[k], &out)
	return out
}

// ---------------------------------------------------------------------------
// Write path
// ---------------------------------------------------------------------------

type spanRow struct {
	Tenant        string  `json:"tenant"`
	Env           string  `json:"env"`
	System        string  `json:"system"`
	App           string  `json:"app"`
	Team          string  `json:"team"`
	TraceID       string  `json:"trace_id"`
	SpanID        string  `json:"span_id"`
	ParentID      string  `json:"parent_id"`
	SessionID     string  `json:"session_id"`
	UserID        string  `json:"user_id"`
	Service       string  `json:"service"`
	Agent         string  `json:"agent"`
	Name          string  `json:"name"`
	Kind          string  `json:"kind"`
	SpanKind      string  `json:"span_kind"`
	StartMs       int64   `json:"start_ms"`
	EndMs         int64   `json:"end_ms"`
	DurationMs    int64   `json:"duration_ms"`
	Status        string  `json:"status"`
	ErrorType     string  `json:"error_type"`
	ErrorMsg      string  `json:"error_msg"`
	GenAISystem   string  `json:"gen_ai_system"`
	Model         string  `json:"model"`
	InputTokens   int64   `json:"input_tokens"`
	OutputTokens  int64   `json:"output_tokens"`
	CostUSD       float64 `json:"cost_usd"`
	FinishReason  string  `json:"finish_reason"`
	ToolName      string  `json:"tool_name"`
	PromptName    string  `json:"prompt_name"`
	PromptVersion string  `json:"prompt_version"`
	RetryCount    int32   `json:"retry_count"`
	CacheHit      uint8   `json:"cache_hit"`
	Attrs         string  `json:"attrs"`
	InputPreview  string  `json:"input_preview"`
	OutputPreview string  `json:"output_preview"`
	Events        string  `json:"events"`
	IngestedMs    int64   `json:"ingested_ms"`
}

const spanColumns = "tenant, env, system, app, team, trace_id, span_id, parent_id, session_id, user_id, service, agent, name, kind, span_kind, start_ms, end_ms, duration_ms, status, error_type, error_msg, gen_ai_system, model, input_tokens, output_tokens, cost_usd, finish_reason, tool_name, prompt_name, prompt_version, retry_count, cache_hit, attrs, input_preview, output_preview, events, ingested_ms"

// spanRow 的 json tag 必须与 spanColumns 一一对应：FORMAT JSONEachRow 按列名取
// JSON 字段，哪边少一个都会丢列（历史上丢的就是后加的列）。

// InsertSpans appends a batch. async_insert keeps the writer responsive while
// ClickHouse batches parts server-side.
func (d *DB) InsertSpans(ctx context.Context, spans []*model.Span) error {
	if len(spans) == 0 {
		return nil
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, s := range spans {
		attrs, _ := json.Marshal(s.Attrs)
		events, _ := json.Marshal(s.Events)
		cache := uint8(0)
		if s.CacheHit {
			cache = 1
		}
		row := spanRow{
			Tenant: s.Tenant, Env: s.Env, System: s.System, App: s.App, Team: attrStr(s.Attrs, "team"),
			TraceID: s.TraceID, SpanID: s.SpanID, ParentID: s.ParentID,
			SessionID: s.SessionID, UserID: s.UserID, Service: s.Service, Agent: s.Agent,
			Name: s.Name, Kind: string(s.Kind), SpanKind: s.SpanKind, StartMs: s.StartMs, EndMs: s.EndMs,
			DurationMs: s.DurationMs, Status: string(s.Status), ErrorType: s.ErrorType,
			ErrorMsg: s.ErrorMsg, GenAISystem: s.GenAISystem, Model: s.Model,
			InputTokens: s.InputTokens, OutputTokens: s.OutputTokens, CostUSD: s.CostUSD,
			FinishReason: s.FinishReason, ToolName: s.ToolName, PromptName: s.PromptName,
			PromptVersion: s.PromptVersion, RetryCount: s.RetryCount, CacheHit: cache,
			Attrs: string(attrs), InputPreview: s.InputPreview, OutputPreview: s.OutputPreview,
			Events: string(events), IngestedMs: s.IngestedMs,
		}
		if err := enc.Encode(row); err != nil {
			return err
		}
	}
	// wait_for_async_insert=1 makes writes visible immediately (dashboards stay
	// correct); async_insert_deduplicate drops byte-identical retries.
	sql := fmt.Sprintf("INSERT INTO spans (%s) SETTINGS async_insert=1, wait_for_async_insert=1, async_insert_deduplicate=1 FORMAT JSONEachRow\n%s", spanColumns, buf.String())
	_, err := d.post(ctx, sql, nil)
	if err != nil {
		// async_insert is not available on very old servers; retry synchronously.
		sql = fmt.Sprintf("INSERT INTO spans (%s) FORMAT JSONEachRow\n%s", spanColumns, buf.String())
		_, err = d.post(ctx, sql, nil)
	}
	if err != nil {
		return err
	}
	// 链路级聚合（列表/应用/系统/分面都读它）
	return d.upsertTraces(ctx, spans)
}

func attrStr(m map[string]any, k string) string {
	if m == nil {
		return ""
	}
	if v, ok := m[k].(string); ok {
		return v
	}
	return ""
}

// ClickHouse handles rollups (materialized views) and retention (TTL).
func (d *DB) Rollup(ctx context.Context, fromMs, toMs int64) error { return nil }
func (d *DB) RepairGaps(ctx context.Context)                       {}

// RefreshRecent is a no-op: ClickHouse merges on read.
func (d *DB) RefreshRecent(ctx context.Context, minutes int) {}
func (d *DB) Prune(ctx context.Context, metadataDays, contentDays int) error {
	return nil
}
func (d *DB) RollupLag(ctx context.Context) int64 { return 0 }

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

var spanCols = map[string]string{
	"service": "service", "agent": "agent", "kind": "kind", "model": "model",
	"tool": "tool_name", "status": "status", "env": "env", "tenant": "tenant",
	"team": "team", "user": "user_id", "session": "session_id",
	"trace": "trace_id", "name": "name", "prompt": "prompt_name",
	"provider": "gen_ai_system", "finish_reason": "finish_reason",
}

func (d *DB) where(b *q, f store.Filter, hasRange bool) {
	if hasRange && !(f.FromMs == 0 && f.ToMs == 0) {
		b.write(" AND start_ms >= " + b.i(f.FromMs) + " AND start_ms <= " + b.i(f.ToMs))
	}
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
	if f.App != "" {
		b.write(" AND app = " + b.s(f.App))
	}
	if f.Team != "" {
		b.write(" AND team = " + b.s(f.Team))
	}
	if f.Service != "" {
		b.write(" AND service = " + b.s(f.Service))
	}
	if f.Agent != "" {
		b.write(" AND agent = " + b.s(f.Agent))
	}
	if f.Kind != "" {
		b.write(" AND kind = " + b.s(f.Kind))
	}
	if f.Model != "" {
		b.write(" AND model = " + b.s(f.Model))
	}
	if f.Tool != "" {
		b.write(" AND tool_name = " + b.s(f.Tool))
	}
	if f.Status != "" {
		b.write(" AND status = " + b.s(f.Status))
	}
	if f.UserID != "" {
		b.write(" AND user_id = " + b.s(f.UserID))
	}
	if f.Session != "" {
		b.write(" AND session_id = " + b.s(f.Session))
	}
	if len(f.TraceIDs) > 0 {
		b.write(" AND trace_id IN (")
		for i, id := range f.TraceIDs {
			if i > 0 {
				b.write(",")
			}
			b.write(b.s(id))
		}
		b.write(")")
	}
	if f.TraceID != "" {
		b.write(" AND trace_id = " + b.s(f.TraceID))
	}
	if f.Text != "" {
		p := b.s("%" + strings.ToLower(f.Text) + "%")
		b.write(" AND (lower(name) LIKE " + p + " OR lower(input_preview) LIKE " + p +
			" OR lower(output_preview) LIKE " + p + " OR lower(error_msg) LIKE " + p + ")")
	}
	for _, ex := range f.ExcludeText {
		b.write(" AND lower(name) NOT LIKE " + b.s("%"+strings.ToLower(ex)+"%"))
	}
	if f.MinDurationMs > 0 {
		b.write(" AND duration_ms >= " + b.i(f.MinDurationMs))
	}
	if f.MaxDurationMs > 0 {
		b.write(" AND duration_ms <= " + b.i(f.MaxDurationMs))
	}
	if f.MinCost > 0 {
		b.write(" AND cost_usd >= " + b.f(f.MinCost))
	}
	if f.MinTokens > 0 {
		b.write(" AND input_tokens + output_tokens >= " + b.i(f.MinTokens))
	}
	for field, vals := range f.Exclude {
		col, ok := spanCols[field]
		if !ok || len(vals) == 0 {
			continue
		}
		parts := make([]string, 0, len(vals))
		for _, v := range vals {
			parts = append(parts, b.s(v))
		}
		b.write(" AND coalesce(" + col + ",'') NOT IN (" + strings.Join(parts, ",") + ")")
	}
	for field, vals := range f.In {
		col, ok := spanCols[field]
		if !ok || len(vals) == 0 {
			continue
		}
		parts := make([]string, 0, len(vals))
		for _, v := range vals {
			parts = append(parts, b.s(v))
		}
		b.write(" AND " + col + " IN (" + strings.Join(parts, ",") + ")")
	}
	if f.Expr != nil {
		sql := d.expr(b, f.Expr)
		b.write(" AND (" + sql + ")")
	}
}

func (d *DB) expr(b *q, e *store.Expr) string {
	if e == nil {
		return "1"
	}
	switch e.Op {
	case store.OpAnd, store.OpOr:
		parts := make([]string, 0, len(e.Kids))
		for _, k := range e.Kids {
			parts = append(parts, "("+d.expr(b, k)+")")
		}
		op := " AND "
		if e.Op == store.OpOr {
			op = " OR "
		}
		return strings.Join(parts, op)
	case store.OpNot:
		if len(e.Kids) == 0 {
			return "1"
		}
		return "NOT (" + d.expr(b, e.Kids[0]) + ")"
	case store.OpLeaf:
		return d.leaf(b, e.Leaf)
	}
	return "1"
}

func (d *DB) leaf(b *q, l *store.Leaf) string {
	if l == nil {
		return "1"
	}
	switch l.Field {
	case "duration":
		return "duration_ms " + cmpOp(l.Cmp) + " " + b.i(int64(l.Num))
	case "cost":
		return "cost_usd " + cmpOp(l.Cmp) + " " + b.f(l.Num)
	case "tokens":
		return "input_tokens + output_tokens " + cmpOp(l.Cmp) + " " + b.i(int64(l.Num))
	case "text":
		p := b.s("%" + strings.ToLower(l.Value) + "%")
		return "(lower(name) LIKE " + p + " OR lower(input_preview) LIKE " + p +
			" OR lower(output_preview) LIKE " + p + " OR lower(error_msg) LIKE " + p + ")"
	}
	col, ok := spanCols[l.Field]
	if !ok {
		p := b.s("%" + strings.ToLower(l.Value) + "%")
		return "(lower(name) LIKE " + p + " OR lower(input_preview) LIKE " + p + ")"
	}
	if l.Cmp == "like" {
		v := strings.ToLower(l.Value)
		v = strings.ReplaceAll(v, "*", "%")
		if !strings.HasPrefix(v, "%") {
			v = "%" + v
		}
		if !strings.HasSuffix(v, "%") {
			v += "%"
		}
		return "lower(" + col + ") LIKE " + b.s(v)
	}
	return "lower(" + col + ") = " + b.s(strings.ToLower(l.Value))
}

func cmpOp(c string) string {
	switch c {
	case "gt":
		return ">"
	case "gte":
		return ">="
	case "lt":
		return "<"
	case "lte":
		return "<="
	}
	return "="
}

// PruneKeep on ClickHouse drops whole partitions older than the window (the
// engine is day-partitioned, so the effective granularity is one day). Raw
// deletes are not attempted: dropping a partition is O(1) and does not bloat
// merges.
func (d *DB) PruneKeep(ctx context.Context, keepMs int64, vacuum, dryRun bool) (store.PruneReport, error) {
	start := time.Now()
	if keepMs <= 0 {
		keepMs = 3 * 3600_000
	}
	cutoff := time.Now().UnixMilli() - keepMs
	rep := store.PruneReport{KeepMs: keepMs, DryRun: dryRun}
	var spans, traces int64
	_ = d.queryOne(ctx, "SELECT count() FROM spans WHERE start_ms < "+itoa(cutoff), nil, &spans)
	_ = d.queryOne(ctx, "SELECT count() FROM traces WHERE start_ms < "+itoa(cutoff), nil, &traces)
	rep.Spans, rep.Traces = spans, traces
	if dryRun {
		rep.DurationMs = time.Since(start).Milliseconds()
		return rep, nil
	}
	// ALTER TABLE ... DROP PARTITION 需要具体分区名；这里用轻量 DELETE（mutation），
	// 由后台 merge 回收空间，语义与 SQLite 的按窗口裁剪一致。
	for _, q := range []string{
		"ALTER TABLE spans DELETE WHERE start_ms < " + itoa(cutoff),
		"ALTER TABLE traces DELETE WHERE start_ms < " + itoa(cutoff),
		"ALTER TABLE metrics_1m DELETE WHERE bucket_ms < " + itoa(cutoff),
		"ALTER TABLE trace_1m DELETE WHERE bucket_ms < " + itoa(cutoff),
		"ALTER TABLE tool_1m DELETE WHERE bucket_ms < " + itoa(cutoff),
	} {
		if _, err := d.post(ctx, q, nil); err != nil {
			return rep, err
		}
	}
	rep.DurationMs = time.Since(start).Milliseconds()
	return rep, nil
}

func itoa(v int64) string { return strconv.FormatInt(v, 10) }
