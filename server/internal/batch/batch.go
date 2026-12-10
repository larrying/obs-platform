// Package batch 是批量动作的任务骨架：一次请求 → 一个后台任务 → 可轮询的状态 + 结果。
//
// 为什么不在请求里做完：删 2000 条链路的 span（可能上万行）在 SQLite 上是一个秒级
// 写事务，浏览器和网关会先超时。任务表只在内存里、最多留 MaxJobs 个：批量动作是
// 用户的一次性操作，进程重启后把旧任务报成"已完成"比丢掉它更糟。
package batch

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"
)

// 批量动作名。前端按这三个值提交，API 层按它们分派。
const (
	ActionTraceDelete = "trace_delete" // 删链路（traces + spans + eval_scores + annotation_items）
	ActionScoreDelete = "score_delete" // 按评估器/时间窗删评分行
	ActionTraceExport = "trace_export" // 导出 CSV
)

// 一次批量动作的上限。超限由 API 返回 400（而不是建一个注定失败的 job）：
// 用户少勾几条、收窄窗口就能过。
const (
	MaxTraceIDs = 2000
	MaxScoreIDs = 10000
	// MaxRows 是导出结果在内存里的行数上限，超出后 Job.Truncated 置位。
	MaxRows = 5000
	// MaxJobs 是内存里保留的任务数，超出挤掉最旧的。
	MaxJobs = 50

	// maxTraceIDLen is a sanity bound on one id: trace ids are 32 hex chars,
	// anything wildly longer is a client bug and must not be stored verbatim.
	maxTraceIDLen = 128
)

// Status 是批量任务的状态机：queued → running → completed | partial | failed。
type Status string

const (
	StatusQueued    Status = "queued"
	StatusRunning   Status = "running"
	StatusCompleted Status = "completed"
	// StatusPartial 表示任务跑完了但有一部分没成功：用户必须同时看到 done 与 failed，
	// 否则"删了一半"会被当成全部删掉。
	StatusPartial Status = "partial"
	StatusFailed  Status = "failed"
)

// Terminal 报告任务是否已结束（前端据此停止轮询）。
func (s Status) Terminal() bool {
	return s == StatusCompleted || s == StatusPartial || s == StatusFailed
}

// NormalizeTraceIDs 去掉空白、重复项和非法 id，并拦住超过 MaxTraceIDs 的集合。
// 批量动作的 id 来自前端勾选，重复项很常见；去重后按原顺序保留，
// 这样 Total 就是用户真正勾的数量。
func NormalizeTraceIDs(ids []string) ([]string, error) {
	out := make([]string, 0, len(ids))
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		id = strings.TrimSpace(id)
		if id == "" || len(id) > maxTraceIDLen {
			continue
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	if len(out) > MaxTraceIDs {
		return nil, fmt.Errorf("一次最多处理 %d 条链路（收到 %d 条）", MaxTraceIDs, len(out))
	}
	return out, nil
}

// NormalizeScoreIDs 是 NormalizeTraceIDs 的评分版：评分按行 id 删，重复 id 是
// 前端分页叠加的常见产物，必须去重（否则 failed 计数会翻倍）。
func NormalizeScoreIDs(ids []int64) ([]int64, error) {
	out := make([]int64, 0, len(ids))
	seen := make(map[int64]bool, len(ids))
	for _, id := range ids {
		if id <= 0 || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	if len(out) > MaxScoreIDs {
		return nil, fmt.Errorf("一次最多处理 %d 条评分（收到 %d 条）", MaxScoreIDs, len(out))
	}
	return out, nil
}

// Job 是可轮询的批量任务。字段由任务 goroutine 写、由 HTTP 请求 goroutine 读，
// 所以写要经方法（内部锁），读要经 Snapshot（或 JSON 编码，MarshalJSON 会加锁）。
type Job struct {
	mu sync.Mutex

	ID     string
	Action string
	Status Status
	// Total 是本次动作计划处理的条数；Done/Failed 是已处理/未处理成功的条数。
	Total, Done, Failed int
	Error               string
	CreatedMs           int64
	FinishedMs          int64
	// 导出结果：Header + Rows（最多 MaxRows 行），超过上限时 Truncated 为真。
	// 轮询响应里不带 Rows（5000 行会让"看进度"变成"下载一遍"），CSV 走 /download。
	Rows      [][]string
	Header    []string
	Truncated bool
}

// Snapshot 是任务在某一刻的只读副本：下载接口用它拿 Header/Rows，
// 状态判断用它拿一致的一组计数（Done/Failed/Status 必须来自同一次加锁）。
type Snapshot struct {
	ID         string     `json:"id"`
	Action     string     `json:"action"`
	Status     Status     `json:"status"`
	Total      int        `json:"total"`
	Done       int        `json:"done"`
	Failed     int        `json:"failed"`
	Error      string     `json:"error,omitempty"`
	CreatedMs  int64      `json:"created_ms"`
	FinishedMs int64      `json:"finished_ms"`
	Truncated  bool       `json:"truncated"`
	Header     []string   `json:"-"`
	Rows       [][]string `json:"-"`
}

// MarshalJSON 只输出进度字段：Rows 由下载接口流式给出。
func (j *Job) MarshalJSON() ([]byte, error) {
	s := j.Snapshot()
	type progress struct {
		ID         string `json:"id"`
		Action     string `json:"action"`
		Status     Status `json:"status"`
		Total      int    `json:"total"`
		Done       int    `json:"done"`
		Failed     int    `json:"failed"`
		Error      string `json:"error,omitempty"`
		CreatedMs  int64  `json:"created_ms"`
		FinishedMs int64  `json:"finished_ms"`
		Truncated  bool   `json:"truncated"`
	}
	return json.Marshal(progress{
		ID: s.ID, Action: s.Action, Status: s.Status, Total: s.Total, Done: s.Done,
		Failed: s.Failed, Error: s.Error, CreatedMs: s.CreatedMs,
		FinishedMs: s.FinishedMs, Truncated: s.Truncated,
	})
}

// Snapshot 复制一份当前状态。Rows 只做浅拷贝：行一旦追加就不再修改。
func (j *Job) Snapshot() Snapshot {
	j.mu.Lock()
	defer j.mu.Unlock()
	return Snapshot{
		ID: j.ID, Action: j.Action, Status: j.Status,
		Total: j.Total, Done: j.Done, Failed: j.Failed, Error: j.Error,
		CreatedMs: j.CreatedMs, FinishedMs: j.FinishedMs, Truncated: j.Truncated,
		Header: append([]string(nil), j.Header...),
		Rows:   append([][]string(nil), j.Rows...),
	}
}

// SetTotal 记录计划处理量（动作函数在解析出 id 列表后调用）。
func (j *Job) SetTotal(n int) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.Total = n
}

// SetProgress 覆盖式写入进度：分批动作每批结束时报告累计值，
// 不用增量就不会因为重试/跳批把 Done 加多。
func (j *Job) SetProgress(done, failed int) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.Done = done
	j.Failed = failed
}

// SetHeader 定义导出 CSV 的列。
func (j *Job) SetHeader(header []string) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.Header = append([]string(nil), header...)
}

// AddRow 追加一行导出结果，到 MaxRows 后置 Truncated 并返回 false：
// 调用方据此停止继续读数据（内存封顶比"读完再截断"诚实，也更快）。
func (j *Job) AddRow(row []string) bool {
	j.mu.Lock()
	defer j.mu.Unlock()
	if len(j.Rows) >= MaxRows {
		j.Truncated = true
		return false
	}
	j.Rows = append(j.Rows, row)
	return true
}

// setStatus 内部用：任务不会从终态回到 running。
func (j *Job) setStatus(s Status) {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.Status = s
}

// finish 把 Done/Failed 折算成终态。
//
//	无失败、无错误        → completed
//	成功一部分且有失败     → partial（用户要知道"删了 3 条、5 条没删"）
//	全失败或有错误         → failed
func (j *Job) finish(err error) {
	j.mu.Lock()
	defer j.mu.Unlock()
	if err != nil {
		j.Error = err.Error()
	}
	switch {
	case j.Failed > 0 && j.Done > 0:
		j.Status = StatusPartial
		if j.Error == "" {
			j.Error = fmt.Sprintf("部分完成：%d 条未处理", j.Failed)
		}
	case j.Failed > 0 || err != nil:
		j.Status = StatusFailed
		if j.Error == "" {
			j.Error = fmt.Sprintf("%d 条未处理", j.Failed)
		}
	default:
		j.Status = StatusCompleted
	}
	j.FinishedMs = time.Now().UnixMilli()
}

// Manager 是进程内的任务表。零值不可用，用 NewManager。
type Manager struct {
	mu    sync.Mutex
	jobs  map[string]*Job
	order []string // 创建顺序，用于挤掉最旧的任务
}

// NewManager 建一个空的任务表。
func NewManager() *Manager {
	return &Manager{jobs: make(map[string]*Job, MaxJobs), order: make([]string, 0, MaxJobs)}
}

// Enqueue 建任务并异步执行 fn。fn 拿到的是任务的写入口（SetTotal/SetProgress/
// AddRow）；返回值决定终态。HTTP 请求返回后任务继续跑，所以 fn 用的是与请求
// 脱钩的 context：连接断了也要把删除跑完，回滚一半比删完更糟。
func (m *Manager) Enqueue(action string, fn func(ctx context.Context, j *Job) error) *Job {
	j := &Job{ID: newJobID(), Action: action, Status: StatusQueued, CreatedMs: time.Now().UnixMilli()}
	m.add(j)
	go func() {
		j.setStatus(StatusRunning)
		j.finish(fn(context.Background(), j))
	}()
	return j
}

// Get 返回任务（不存在返回 nil，API 层翻成 404）。
func (m *Manager) Get(id string) *Job {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.jobs[id]
}

// add 登记任务并挤掉最旧的一个，保持内存里最多 MaxJobs 个。
func (m *Manager) add(j *Job) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for len(m.order) >= MaxJobs {
		oldest := m.order[0]
		m.order = m.order[1:]
		delete(m.jobs, oldest)
	}
	m.jobs[j.ID] = j
	m.order = append(m.order, j.ID)
}

// newJobID 用时间戳 + 3 字节随机数：时间戳让日志里能按时间排序，
// 随机数保证同一毫秒内的并发提交不撞号。
func newJobID() string {
	var b [3]byte
	_, _ = rand.Read(b[:])
	return fmt.Sprintf("bj_%d_%s", time.Now().UnixMilli(), hex.EncodeToString(b[:]))
}
