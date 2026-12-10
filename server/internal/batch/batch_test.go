package batch

import (
	"context"
	"errors"
	"strconv"
	"strings"
	"testing"
	"time"
)

// waitTerminal 轮询任务到终态。批量任务是异步的，测试不能 sleep 猜时间。
func waitTerminal(t *testing.T, j *Job) Snapshot {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		if s := j.Snapshot(); s.Status.Terminal() {
			return s
		}
		time.Sleep(2 * time.Millisecond)
	}
	t.Fatalf("任务没有在 5s 内结束: %+v", j.Snapshot())
	return Snapshot{}
}

// 状态机：queued → running → completed / failed / partial。
// 三个用例共用一个动作函数骨架：先在 running 里改计数，再由返回值决定终态。
func TestManagerStateMachine(t *testing.T) {
	tests := []struct {
		name   string
		run    func(j *Job) error
		status Status
		done   int
		failed int
		errNot bool // 终态必须带原因
	}{
		{
			name: "全部成功是 completed",
			run: func(j *Job) error {
				j.SetTotal(10)
				j.SetProgress(10, 0)
				return nil
			},
			status: StatusCompleted, done: 10,
		},
		{
			name: "报错是 failed",
			run: func(j *Job) error {
				j.SetTotal(10)
				return errors.New("database is locked")
			},
			status: StatusFailed, errNot: true,
		},
		{
			name: "成功一部分是 partial",
			run: func(j *Job) error {
				j.SetTotal(5)
				j.SetProgress(3, 2)
				return nil
			},
			status: StatusPartial, done: 3, failed: 2, errNot: true,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			m := NewManager()
			started := make(chan struct{})
			gate := make(chan struct{})
			j := m.Enqueue(ActionTraceDelete, func(ctx context.Context, j *Job) error {
				close(started)
				<-gate // 卡住动作函数，让测试能观察到 running
				return tc.run(j)
			})
			if s := j.Snapshot(); s.Status != StatusQueued && s.Status != StatusRunning {
				t.Fatalf("刚入队的状态应是 queued/running, got %q", s.Status)
			}
			<-started
			if s := j.Snapshot(); s.Status != StatusRunning {
				t.Fatalf("动作函数执行中的状态应是 running, got %q", s.Status)
			}
			close(gate)
			s := waitTerminal(t, j)
			if s.Status != tc.status {
				t.Fatalf("终态 = %q, want %q（%+v）", s.Status, tc.status, s)
			}
			if s.Done != tc.done || s.Failed != tc.failed {
				t.Fatalf("done/failed = %d/%d, want %d/%d", s.Done, s.Failed, tc.done, tc.failed)
			}
			if tc.errNot && strings.TrimSpace(s.Error) == "" {
				t.Fatalf("失败/部分完成必须给出原因, got %+v", s)
			}
			if s.FinishedMs == 0 {
				t.Fatalf("终态必须带结束时间, got %+v", s)
			}
			if m.Get(j.ID) != j {
				t.Fatalf("Get 应能取回同一个任务")
			}
		})
	}
}

// 上限校验：2001 个 id 必须被拦下（API 层把它翻成 400）。
func TestNormalizeTraceIDsRejectsOverLimit(t *testing.T) {
	ids := make([]string, MaxTraceIDs)
	for i := range ids {
		ids[i] = "t" + strconv.Itoa(i)
	}
	if _, err := NormalizeTraceIDs(ids); err != nil {
		t.Fatalf("%d 条应当允许, got %v", MaxTraceIDs, err)
	}
	over := append(ids, "t-2001")
	got, err := NormalizeTraceIDs(over)
	if err == nil {
		t.Fatalf("%d 条必须被拦下, got %d 条", MaxTraceIDs+1, len(got))
	}
	if !strings.Contains(err.Error(), strconv.Itoa(MaxTraceIDs)) {
		t.Fatalf("错误信息要给出上限 %d: %v", MaxTraceIDs, err)
	}

	scores := make([]int64, MaxScoreIDs+1)
	for i := range scores {
		scores[i] = int64(i + 1)
	}
	if _, err := NormalizeScoreIDs(scores); err == nil {
		t.Fatalf("%d 条评分必须被拦下", MaxScoreIDs+1)
	}
}

// 去重：前端分页叠加会重复提交同一个 id，不去重会让 Done 大于实际用户勾选数。
func TestNormalizeTraceIDsDedupesAndTrims(t *testing.T) {
	got, err := NormalizeTraceIDs([]string{" a ", "a", "", "b", "  "})
	if err != nil {
		t.Fatal(err)
	}
	if len(got) != 2 || got[0] != "a" || got[1] != "b" {
		t.Fatalf("去重/去空白后应是 [a b], got %v", got)
	}
}

// 导出结果封顶：第 5001 行开始不再收，Truncated 必须置位（内存不能无界）。
func TestJobAddRowCapsRows(t *testing.T) {
	j := &Job{Status: StatusRunning}
	j.SetHeader([]string{"trace_id"})
	for i := 0; i < MaxRows; i++ {
		if !j.AddRow([]string{"t"}) {
			t.Fatalf("第 %d 行应当收下", i+1)
		}
	}
	if j.AddRow([]string{"t"}) {
		t.Fatalf("超过 %d 行后必须拒绝", MaxRows)
	}
	s := j.Snapshot()
	if len(s.Rows) != MaxRows {
		t.Fatalf("Rows = %d, want %d", len(s.Rows), MaxRows)
	}
	if !s.Truncated {
		t.Fatalf("截断后 Truncated 必须为真")
	}
}

// 任务表只留 MaxJobs 个：第 51 个任务把最旧的挤掉（否则一个长跑进程会一直吃内存）。
func TestManagerEvictsOldestJob(t *testing.T) {
	m := NewManager()
	made := make([]string, 0, MaxJobs+1)
	for i := 0; i < MaxJobs+1; i++ {
		j := m.Enqueue(ActionTraceExport, func(ctx context.Context, j *Job) error { return nil })
		made = append(made, j.ID)
	}
	// 等异步任务收尾，避免测试结束时留下跑着的 goroutine 干扰下一次断言
	time.Sleep(10 * time.Millisecond)
	m.mu.Lock()
	kept := len(m.jobs)
	m.mu.Unlock()
	if kept != MaxJobs {
		t.Fatalf("内存里应只留 %d 个任务, got %d", MaxJobs, kept)
	}
	if m.Get(made[0]) != nil {
		t.Fatalf("最旧的任务应被挤掉: %s", made[0])
	}
	if m.Get(made[MaxJobs]) == nil {
		t.Fatalf("最新的任务必须还在: %s", made[MaxJobs])
	}
}

// JSON 只带进度：Rows 不进轮询响应（否则"看进度"等于每次下载一遍 CSV）。
func TestJobJSONOmitsRows(t *testing.T) {
	j := &Job{ID: "bj_1", Action: ActionTraceExport, Status: StatusRunning}
	j.SetHeader([]string{"trace_id"})
	j.AddRow([]string{"t1"})
	raw, err := j.MarshalJSON()
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "t1") {
		t.Fatalf("轮询响应不应包含导出内容: %s", raw)
	}
	if !strings.Contains(string(raw), `"status":"running"`) {
		t.Fatalf("轮询响应必须带状态: %s", raw)
	}
}
