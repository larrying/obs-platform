package doris

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/rand"
	"strings"
	"sync/atomic"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// problemColumns 同时用作 SELECT 列表和 INSERT 列清单，顺序必须与
// problemArgs / scanProblemRow 一致（schema/001_core.sql 的 problems 表）。
const problemColumns = "`id`,`tenant`,`service`,`title`,`severity`,`status`,`root_cause`," +
	"`impact`,`evidence`,`suggestion`,`first_ms`,`last_ms`,`count`,`cost_impact`,`assignee`," +
	"`category`,`root_entity`,`impacted`,`events`,`duration_ms`,`closed_ms`,`frequent`," +
	"`ignore_until_ms`,`ignore_reason`"

const problemColumnsN = 24

// problemLimit 与 SQLite 的 Problems 对齐：异常板一次最多 200 条。
const problemLimit = 200

// problemArgs 按 problemColumns 的顺序展开整行。
func problemArgs(p *store.Problem) []any {
	return []any{
		p.ID, p.Tenant, p.Service, p.Title, p.Severity, p.Status, p.RootCause,
		p.Impact, p.Evidence, p.Suggestion, p.FirstMs, p.LastMs, p.Count, p.CostImpact, p.Assignee,
		p.Category, p.RootEntity, p.Impacted, p.Events, p.DurationMs, p.ClosedMs, p.Frequent,
		p.IgnoreUntilMs, p.IgnoreReason,
	}
}

func scanProblemRow(sc interface{ Scan(dest ...any) error }) (store.Problem, error) {
	var p store.Problem
	err := sc.Scan(&p.ID, &p.Tenant, &p.Service, &p.Title, &p.Severity, &p.Status,
		&p.RootCause, &p.Impact, &p.Evidence, &p.Suggestion, &p.FirstMs, &p.LastMs,
		&p.Count, &p.CostImpact, &p.Assignee, &p.Category, &p.RootEntity, &p.Impacted,
		&p.Events, &p.DurationMs, &p.ClosedMs, &p.Frequent, &p.IgnoreUntilMs, &p.IgnoreReason)
	return p, err
}

// loadProblem 读一行的完整快照。Doris 的 problems 是 Unique Key 表，没有
// 「UPDATE 只改一列」的语义（UPDATE 只能按 key 定位且逐列覆盖），所以所有单列
// 变更都走「读快照 → 整行覆盖」，这里提供读快照的唯一入口。
func (d *DB) loadProblem(ctx context.Context, id string) (store.Problem, error) {
	q := "SELECT " + problemColumns + " FROM `problems` WHERE `id` = ? LIMIT 1"
	p, err := scanProblemRow(d.db.QueryRowContext(ctx, q, id))
	if errors.Is(err, sql.ErrNoRows) {
		return store.Problem{}, store.ErrNotFound
	}
	if err != nil {
		return store.Problem{}, fmt.Errorf("doris: load problem %s: %w", id, err)
	}
	return p, nil
}

// saveProblem 整行覆盖写（Unique Key MoW 同 id 即 last-write-wins）。
// 不做重试：读改写的一致性由调用方的 d.retry 包裹整个「读 → 改 → 写」保证，
// 只重试写会把重试前读到的事件覆盖回去（丢掉并发追加的条目）。
func (d *DB) saveProblem(ctx context.Context, p *store.Problem) error {
	q := "INSERT INTO `problems` (" + problemColumns + ") VALUES (" + placeholders(problemColumnsN) + ")"
	if _, err := d.db.ExecContext(ctx, q, problemArgs(p)...); err != nil {
		return fmt.Errorf("doris: save problem %s: %w", p.ID, err)
	}
	return nil
}

// newProblemID 给没有 id 的问题补主键（prob_<unixms>_<rand>）。分析器通常自带
// <rule>:<scope> 形式的稳定 id，这里只兜底手工创建的问题。
func newProblemID() string {
	return fmt.Sprintf("prob_%d_%06x", time.Now().UnixMilli(), rand.Intn(1<<24))
}

// decodeProblemEvents 解析 timeline JSON；空串 / NULL / 坏 JSON 一律当空时间线，
// 让「追加一条事件」永远能成功（坏数据不该阻塞写入）。
func decodeProblemEvents(raw string) []store.ProblemEvent {
	raw = strings.TrimSpace(raw)
	if raw == "" {
		return []store.ProblemEvent{}
	}
	var evs []store.ProblemEvent
	if err := json.Unmarshal([]byte(raw), &evs); err != nil || evs == nil {
		return []store.ProblemEvent{}
	}
	return evs
}

func encodeProblemEvents(evs []store.ProblemEvent) (string, error) {
	if evs == nil {
		evs = []store.ProblemEvent{}
	}
	b, err := json.Marshal(evs)
	if err != nil {
		return "", fmt.Errorf("doris: encode problem events: %w", err)
	}
	return string(b), nil
}

// ---------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------

// Problems 返回异常板列表。过滤放 where：tenant / status / service / 最近出现
// 时间窗（last_ms）/ Text（标题、服务、根因、影响面的子串匹配）。
func (d *DB) Problems(ctx context.Context, f store.Filter) ([]store.Problem, error) {
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	d.expireIgnoredProblems(ctx)

	var c []string
	var args []any
	add := func(cond string, vs ...any) {
		c = append(c, cond)
		args = append(args, vs...)
	}
	if f.Tenant != "" {
		add("`tenant` = ?", f.Tenant)
	}
	if f.Status != "" {
		add("`status` = ?", f.Status)
	}
	if f.Service != "" {
		add("`service` = ?", f.Service)
	}
	// 时间窗按「最近一次出现」过滤：切 1h / 7d 必须真的看到不同的问题集合
	if f.FromMs > 0 {
		add("`last_ms` >= ?", f.FromMs)
	}
	if f.ToMs > 0 {
		add("`last_ms` <= ?", f.ToMs)
	}
	if t := strings.TrimSpace(f.Text); t != "" {
		like := "%" + escapeLike(t) + "%"
		add("(`title` LIKE ? OR `service` LIKE ? OR `root_cause` LIKE ? OR `impact` LIKE ?)",
			like, like, like, like)
	}

	w := "1=1"
	if len(c) > 0 {
		w = strings.Join(c, " AND ")
	}
	q := "SELECT " + problemColumns + " FROM `problems` WHERE " + w +
		" ORDER BY `last_ms` DESC LIMIT " + fmt.Sprint(problemLimit)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: problems: %w", err)
	}
	defer rows.Close()
	out := make([]store.Problem, 0, 32)
	for rows.Next() {
		p, err := scanProblemRow(rows)
		if err != nil {
			return nil, fmt.Errorf("doris: scan problem: %w", err)
		}
		out = append(out, p)
	}
	return out, rows.Err()
}

// expireIgnoredProblems 到点自动解除忽略（Datadog 的 "Ignore for 24h" 语义）。
// 先 SELECT 出到期的行再逐行整行覆盖；失败只记日志——忽略到期是视图纠偏，
// 不该让异常页 500（与 SQLite 一样吞掉这里的错误）。
func (d *DB) expireIgnoredProblems(ctx context.Context) {
	now := time.Now().UnixMilli()
	q := "SELECT " + problemColumns + " FROM `problems` WHERE `status` = 'ignored'" +
		" AND `ignore_until_ms` > 0 AND `ignore_until_ms` < ? LIMIT 500"
	rows, err := d.db.QueryContext(ctx, q, now)
	if err != nil {
		log.Printf("doris: expire ignored problems: %v", err)
		return
	}
	var due []store.Problem
	for rows.Next() {
		p, err := scanProblemRow(rows)
		if err != nil {
			log.Printf("doris: scan ignored problem: %v", err)
			break
		}
		due = append(due, p)
	}
	if err := rows.Err(); err != nil {
		log.Printf("doris: expire ignored problems: %v", err)
	}
	rows.Close()

	for i := range due {
		p := &due[i]
		p.Status = "open"
		p.IgnoreUntilMs = 0
		if err := d.saveProblem(ctx, p); err != nil {
			log.Printf("doris: reopen ignored problem %s: %v", p.ID, err)
		}
	}
}

// ---------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------

// UpsertProblem 写入一次检测结果。表是 Unique Key，所以「更新」是先读现有行、
// 合并后整行覆盖：
//   - first_ms 不动（否则 duration 会被重置），last_ms 取较大值；
//   - 复现次数取本次、成本累加、状态回到 open 并清 closed_ms；
//   - timeline 只追加不覆盖：重开追加 open，久未更新追加 update；
//   - 24h 内重新出现算复发，frequent+1；
//   - assignee / tenant / 忽略窗口保留原值（人工作出的分诊结论不该被检测覆盖）。
func (d *DB) UpsertProblem(ctx context.Context, p *store.Problem) error {
	if p == nil {
		return errors.New("doris: upsert problem: nil")
	}
	if p.ID == "" {
		p.ID = newProblemID()
	}

	return d.retry(ctx, func() error {
		prev, err := d.loadProblem(ctx, p.ID)
		if errors.Is(err, store.ErrNotFound) {
			// 首次出现：整行写入。Events 为空时给一条 open，保证时间线可渲染。
			fresh := *p
			if strings.TrimSpace(fresh.Events) == "" {
				ts := fresh.FirstMs
				if ts == 0 {
					ts = fresh.LastMs
				}
				evs, encErr := encodeProblemEvents([]store.ProblemEvent{{
					TsMs: ts, Kind: "open", Message: fresh.Title,
				}})
				if encErr != nil {
					return encErr
				}
				fresh.Events = evs
			}
			return d.saveProblem(ctx, &fresh)
		}
		if err != nil {
			return err
		}

		next := prev
		next.Status = "open"
		next.ClosedMs = 0
		if p.LastMs > next.LastMs {
			next.LastMs = p.LastMs
		}
		next.Count = p.Count
		next.CostImpact = prev.CostImpact + p.CostImpact
		next.Severity = p.Severity
		next.Title = p.Title
		next.Service = p.Service
		next.RootCause = p.RootCause
		next.Impact = p.Impact
		next.Evidence = p.Evidence
		next.Suggestion = p.Suggestion
		next.Category = p.Category
		next.RootEntity = p.RootEntity
		next.Impacted = p.Impacted
		next.DurationMs = next.LastMs - next.FirstMs
		if next.DurationMs < 0 {
			next.DurationMs = 0
		}

		evs := decodeProblemEvents(prev.Events)
		switch {
		case prev.Status == "closed":
			evs = append(evs, store.ProblemEvent{TsMs: p.LastMs, Kind: "open", Message: p.Title})
		case p.LastMs-prev.LastMs > 3600_000:
			evs = append(evs, store.ProblemEvent{TsMs: p.LastMs, Kind: "update", Message: p.Title})
		}
		encoded, err := encodeProblemEvents(evs)
		if err != nil {
			return err
		}
		next.Events = encoded

		if prev.Status == "closed" && prev.ClosedMs > 0 && p.LastMs-prev.ClosedMs < 86_400_000 {
			next.Frequent = prev.Frequent + 1
		}
		return d.saveProblem(ctx, &next)
	})
}

// SetProblemStatus 变更状态：closed 时同时记录关闭时间与持续时长。
func (d *DB) SetProblemStatus(ctx context.Context, id, status string, atMs int64) error {
	return d.retry(ctx, func() error {
		p, err := d.loadProblem(ctx, id)
		if err != nil {
			return err
		}
		p.Status = status
		if status == "closed" {
			p.ClosedMs = atMs
			if dur := atMs - p.FirstMs; dur > 0 {
				p.DurationMs = dur
			} else {
				p.DurationMs = 0
			}
		}
		return d.saveProblem(ctx, &p)
	})
}

// SetProblemIgnore 落库忽略窗口与原因（到期后由 Problems 自动解除）。
func (d *DB) SetProblemIgnore(ctx context.Context, id string, untilMs int64, reason string) error {
	return d.retry(ctx, func() error {
		p, err := d.loadProblem(ctx, id)
		if err != nil {
			return err
		}
		p.IgnoreUntilMs = untilMs
		p.IgnoreReason = reason
		return d.saveProblem(ctx, &p)
	})
}

// SetProblemAssignee 设置分诊负责人。
func (d *DB) SetProblemAssignee(ctx context.Context, id, assignee string) error {
	return d.retry(ctx, func() error {
		p, err := d.loadProblem(ctx, id)
		if err != nil {
			return err
		}
		p.Assignee = assignee
		return d.saveProblem(ctx, &p)
	})
}

// AppendProblemEvent 往时间线追加一条事件。events 是 JSON 字符串列，Doris 没有
// 跨语句事务，所以这是「读 → 追加 → 整行覆盖」；重试会重新读一次，避免把并发
// 追加的条目覆盖回去。
func (d *DB) AppendProblemEvent(ctx context.Context, id string, ev store.ProblemEvent) error {
	return d.retry(ctx, func() error {
		p, err := d.loadProblem(ctx, id)
		if err != nil {
			return err
		}
		evs := append(decodeProblemEvents(p.Events), ev)
		encoded, err := encodeProblemEvents(evs)
		if err != nil {
			return err
		}
		p.Events = encoded
		return d.saveProblem(ctx, &p)
	})
}

// CloseStaleProblems 自动关闭停止被检测到的问题：没有它，板上会堆满几小时前
// 就已经修好的异常。先 SELECT 出 last_ms 早于阈值的未关闭问题，再逐行覆盖为
// closed 并追加一条 recovery 事件；返回实际写入的行数。
func (d *DB) CloseStaleProblems(ctx context.Context, olderThanMs int64) (int64, error) {
	now := time.Now().UnixMilli()
	q := "SELECT " + problemColumns + " FROM `problems` WHERE `status` <> 'closed'" +
		" AND `last_ms` < ? LIMIT 1000"
	rows, err := d.db.QueryContext(ctx, q, olderThanMs)
	if err != nil {
		return 0, fmt.Errorf("doris: stale problems: %w", err)
	}
	var stale []store.Problem
	for rows.Next() {
		p, err := scanProblemRow(rows)
		if err != nil {
			rows.Close()
			return 0, fmt.Errorf("doris: scan stale problem: %w", err)
		}
		stale = append(stale, p)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return 0, fmt.Errorf("doris: stale problems: %w", err)
	}

	var closed int64
	for i := range stale {
		p := &stale[i]
		evs := append(decodeProblemEvents(p.Events), store.ProblemEvent{
			TsMs: now, Kind: "recovery", Message: "自动关闭：恢复或不再检测到",
		})
		encoded, encErr := encodeProblemEvents(evs)
		if encErr != nil {
			return closed, encErr
		}
		p.Events = encoded
		p.Status = "closed"
		p.ClosedMs = now
		if dur := p.LastMs - p.FirstMs; dur > 0 {
			p.DurationMs = dur
		} else {
			p.DurationMs = 0
		}
		if saveErr := d.saveProblem(ctx, p); saveErr != nil {
			return closed, saveErr
		}
		closed++
	}
	return closed, nil
}

// ---------------------------------------------------------------------------
// Audit log
// ---------------------------------------------------------------------------

// auditIDSeq 让 audit_log.id 在进程内严格递增。表的主键是 BIGINT 且由应用生成，
// 只靠 UnixMilli()*1000 时同一毫秒的两条审计会撞 id，Unique Key 会把它们合并成
// 一条（等于静默丢审计）。起点是 UnixMilli()*1000，保证 id 随时间单调。
var auditIDSeq atomic.Int64

func nextAuditID() int64 {
	for {
		prev := auditIDSeq.Load()
		id := time.Now().UnixMilli() * 1000
		if id <= prev {
			id = prev + 1
		}
		if auditIDSeq.CompareAndSwap(prev, id) {
			return id
		}
	}
}

// AppendAudit 追加一条访问审计。只追加不修改：审计记录没有「更新」语义。
func (d *DB) AppendAudit(ctx context.Context, e *store.AuditEntry) error {
	if e == nil {
		return errors.New("doris: append audit: nil")
	}
	if e.ID == 0 {
		e.ID = nextAuditID()
	}
	q := "INSERT INTO `audit_log` (`id`,`ts_ms`,`user`,`role`,`action`,`target`,`detail`,`ip`)" +
		" VALUES (" + placeholders(8) + ")"
	return d.retry(ctx, func() error {
		_, err := d.db.ExecContext(ctx, q, e.ID, e.TsMs, e.User, e.Role, e.Action, e.Target, e.Detail, e.IP)
		if err != nil {
			return fmt.Errorf("doris: append audit %d: %w", e.ID, err)
		}
		return nil
	})
}

// AuditLog 按时间窗 + Text（user/role/action/target/detail 子串）读审计。
// audit_log 表没有 tenant 列，租户隔离不在这一层（与 SQLite 一致）。
func (d *DB) AuditLog(ctx context.Context, f store.Filter) ([]store.AuditEntry, error) {
	if err := unsupportedFilter(f); err != nil {
		return nil, err
	}
	f.Normalize()

	var c []string
	var args []any
	add := func(cond string, vs ...any) {
		c = append(c, cond)
		args = append(args, vs...)
	}
	if f.FromMs > 0 {
		add("`ts_ms` >= ?", f.FromMs)
	}
	if f.ToMs > 0 {
		add("`ts_ms` <= ?", f.ToMs)
	}
	if t := strings.TrimSpace(f.Text); t != "" {
		like := "%" + escapeLike(t) + "%"
		add("(`user` LIKE ? OR `role` LIKE ? OR `action` LIKE ? OR `target` LIKE ? OR `detail` LIKE ?)",
			like, like, like, like, like)
	}
	w := "1=1"
	if len(c) > 0 {
		w = strings.Join(c, " AND ")
	}

	q := "SELECT `id`,`ts_ms`,`user`,`role`,`action`,`target`,`detail`,`ip` FROM `audit_log`" +
		" WHERE " + w + " ORDER BY `ts_ms` DESC LIMIT " + fmt.Sprint(f.Limit) +
		" OFFSET " + fmt.Sprint(f.Offset)
	rows, err := d.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, fmt.Errorf("doris: audit log: %w", err)
	}
	defer rows.Close()
	out := make([]store.AuditEntry, 0, f.Limit)
	for rows.Next() {
		var e store.AuditEntry
		if err := rows.Scan(&e.ID, &e.TsMs, &e.User, &e.Role, &e.Action, &e.Target, &e.Detail, &e.IP); err != nil {
			return nil, fmt.Errorf("doris: scan audit entry: %w", err)
		}
		out = append(out, e)
	}
	return out, rows.Err()
}
