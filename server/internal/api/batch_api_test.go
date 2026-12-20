package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/batch"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

// newBatchServer 起一个只有数据面的 Server：批量动作不碰控制面。
func newBatchServer(t *testing.T) (*Server, *sqlite.DB) {
	t.Helper()
	db, err := sqlite.Open(filepath.Join(t.TempDir(), "obs.db"), 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return &Server{st: db}, db
}

// seedTraces 灌 n 条链路（每条一个 span + 一条评分），返回 trace id。
func seedTraces(t *testing.T, db *sqlite.DB, extras ...string) []string {
	t.Helper()
	now := time.Now().UnixMilli()
	spans := make([]*model.Span, 0, len(extras)+1)
	for i, id := range extras {
		spans = append(spans, &model.Span{
			Tenant: "default", Env: "prod", TraceID: id, SpanID: "s" + strconv.Itoa(i),
			Service: "svc-batch", Name: "chat-" + id, Kind: model.KindAgent,
			StartMs: now - int64(1000*(i+1)), EndMs: now - int64(1000*i), DurationMs: 1000,
			Status: model.StatusOK, InputTokens: 100, OutputTokens: 50, CostUSD: 0.01,
		})
	}
	if err := db.InsertSpans(t.Context(), spans); err != nil {
		t.Fatalf("insert spans: %v", err)
	}
	scores := make([]store.EvalScore, 0, len(extras))
	for _, id := range extras {
		scores = append(scores, store.EvalScore{
			RunID: "run1", TraceID: id, Evaluator: "correctness",
			Score: 0.2, Source: "judge", TsMs: now - 500,
		})
	}
	if err := db.SaveEvalScores(t.Context(), scores); err != nil {
		t.Fatalf("save scores: %v", err)
	}
	return extras
}

// waitJob 轮询 GET /api/v1/batch/{id} 到终态（前端就是这么用的）。
func waitJob(t *testing.T, s *Server, id string) batch.Snapshot {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) {
		req := httptest.NewRequest(http.MethodGet, "/api/v1/batch/"+id, nil)
		req.SetPathValue("id", id)
		rec := httptest.NewRecorder()
		s.handleBatchJob(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("GET job status = %d; body = %s", rec.Code, rec.Body.String())
		}
		var got struct {
			Job batch.Snapshot `json:"job"`
		}
		if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if got.Job.Status.Terminal() {
			return got.Job
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("任务 %s 没有在 5s 内结束", id)
	return batch.Snapshot{}
}

// postBatch 发一次批量动作，返回响应。
func postBatch(t *testing.T, s *Server, body string, query string) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, "/api/v1/batch"+query, strings.NewReader(body))
	rec := httptest.NewRecorder()
	s.handleBatch(rec, req)
	return rec
}

// 响应形状（POST 202 / GET 200 / download）与 trace_delete 端到端。
func TestBatchTraceDeleteEndToEnd(t *testing.T) {
	s, db := newBatchServer(t)
	seedTraces(t, db, "t-batch-del-1", "t-batch-del-2", "t-batch-keep")

	rec := postBatch(t, s, `{"action":"trace_delete","trace_ids":["t-batch-del-1","t-batch-del-2"]}`, "")
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Job batch.Snapshot `json:"job"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if !strings.HasPrefix(created.Job.ID, "bj_") {
		t.Fatalf("任务 id 应以 bj_ 开头, got %q", created.Job.ID)
	}
	if created.Job.Action != batch.ActionTraceDelete {
		t.Fatalf("action = %q", created.Job.Action)
	}

	done := waitJob(t, s, created.Job.ID)
	if done.Status != batch.StatusCompleted {
		t.Fatalf("status = %q (%+v)", done.Status, done)
	}
	if done.Total != 2 || done.Done != 2 || done.Failed != 0 {
		t.Fatalf("total/done/failed = %d/%d/%d, want 2/2/0", done.Total, done.Done, done.Failed)
	}

	// 数据面：选中的链路连同 span/评分一起没了，没选中的还在
	deleted := []string{"t-batch-del-1", "t-batch-del-2"}
	if spans, err := db.SpansByTraceIDs(t.Context(), deleted); err != nil {
		t.Fatal(err)
	} else if len(spans) != 0 {
		t.Fatalf("spans 里还剩 %d 行", len(spans))
	}
	if scores, err := db.ScoresForTraces(t.Context(), deleted); err != nil {
		t.Fatal(err)
	} else if len(scores) != 0 {
		t.Fatalf("eval_scores 里还剩 %d 行", len(scores))
	}
	if traces, total, err := db.ListTraces(t.Context(), store.Filter{
		FromMs: nowMs() - 60_000, ToMs: nowMs() + 60_000, TraceIDs: deleted, Limit: 10,
	}); err != nil {
		t.Fatal(err)
	} else if total != 0 || len(traces) != 0 {
		t.Fatalf("traces 里还剩 %d 行", len(traces))
	}
	if kept, total, err := db.ListTraces(t.Context(), store.Filter{
		FromMs: nowMs() - 60_000, ToMs: nowMs() + 60_000, TraceIDs: []string{"t-batch-keep"}, Limit: 10,
	}); err != nil {
		t.Fatal(err)
	} else if total != 1 || len(kept) != 1 {
		t.Fatalf("没选中的链路被删了 (total=%d)", total)
	}

	// 不存在的任务 404（前端据此把"进程重启"当过期处理）
	req := httptest.NewRequest(http.MethodGet, "/api/v1/batch/bj_nope", nil)
	req.SetPathValue("id", "bj_nope")
	rec2 := httptest.NewRecorder()
	s.handleBatchJob(rec2, req)
	if rec2.Code != http.StatusNotFound {
		t.Fatalf("未知任务 status = %d, want 404", rec2.Code)
	}
	if !strings.Contains(rec2.Body.String(), "任务不存在") {
		t.Fatalf("404 要给中文原因: %s", rec2.Body.String())
	}
}

// 上限校验：2001 个 id → 400 中文（不是把任务建起来再失败）。
func TestBatchTraceDeleteRejectsOverLimit(t *testing.T) {
	s, _ := newBatchServer(t)
	ids := make([]string, batch.MaxTraceIDs+1)
	for i := range ids {
		ids[i] = `"t-` + strconv.Itoa(i) + `"`
	}
	rec := postBatch(t, s, `{"action":"trace_delete","trace_ids":[`+strings.Join(ids, ",")+`]}`, "")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	if !strings.Contains(rec.Body.String(), "一次最多处理") {
		t.Fatalf("400 要给中文原因: %s", rec.Body.String())
	}
}

// 未知动作 / 缺参数 / 非法 DSL 都是 400 中文，不落任务。
func TestBatchRejectsBadRequests(t *testing.T) {
	s, _ := newBatchServer(t)
	cases := []struct {
		name string
		body string
		want string
	}{
		{"未知动作", `{"action":"nuke"}`, "未知批量动作"},
		{"删除缺 trace_ids 与时间窗", `{"action":"trace_delete"}`, "需要 trace_ids"},
		{"导出缺 trace_ids 与时间窗", `{"action":"trace_export"}`, "需要 trace_ids"},
		{"非法 DSL", `{"action":"trace_delete","filter":"service:","from":1,"to":2}`, "filter 不是合法的查询表达式"},
		{"评分删除无收窄", `{"action":"score_delete"}`, "需要 evaluator"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := postBatch(t, s, tc.body, "")
			if rec.Code != http.StatusBadRequest {
				t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
			}
			if !strings.Contains(rec.Body.String(), tc.want) {
				t.Fatalf("body = %s, want it to contain %q", rec.Body.String(), tc.want)
			}
		})
	}
}

// trace_export：任务完成 → download 给出 CSV（列与 exportHeader 一致）与
// 正确的 Content-Disposition；非导出任务下载是 409。
func TestBatchTraceExportDownload(t *testing.T) {
	s, db := newBatchServer(t)
	seedTraces(t, db, "t-export-1", "t-export-2")

	rec := postBatch(t, s, `{"action":"trace_export","trace_ids":["t-export-1","t-export-2"]}`, "")
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Job batch.Snapshot `json:"job"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	done := waitJob(t, s, created.Job.ID)
	if done.Status != batch.StatusCompleted || done.Done != 2 {
		t.Fatalf("导出任务 = %+v, want completed/2", done)
	}
	if done.Truncated {
		t.Fatalf("2 行不该被截断")
	}

	req := httptest.NewRequest(http.MethodGet, "/api/v1/batch/"+created.Job.ID+"/download", nil)
	req.SetPathValue("id", created.Job.ID)
	dl := httptest.NewRecorder()
	s.handleBatchDownload(dl, req)
	if dl.Code != http.StatusOK {
		t.Fatalf("download status = %d; body = %s", dl.Code, dl.Body.String())
	}
	if ct := dl.Header().Get("Content-Type"); !strings.Contains(ct, "text/csv") {
		t.Fatalf("Content-Type = %q", ct)
	}
	if cd := dl.Header().Get("Content-Disposition"); !strings.Contains(cd, "attachment") {
		t.Fatalf("Content-Disposition = %q", cd)
	}
	lines := strings.Split(strings.TrimSpace(dl.Body.String()), "\n")
	if len(lines) != 3 {
		t.Fatalf("CSV 应是表头 + 2 行, got %d 行: %q", len(lines), dl.Body.String())
	}
	if got, want := strings.TrimSpace(lines[0]), strings.Join(exportHeader, ","); got != want {
		t.Fatalf("表头 = %q, want %q", got, want)
	}
	if !strings.Contains(dl.Body.String(), "t-export-1") || !strings.Contains(dl.Body.String(), "svc-batch") {
		t.Fatalf("CSV 缺行内容: %s", dl.Body.String())
	}

	// 删除任务不能下载：409 + 中文原因
	delRec := postBatch(t, s, `{"action":"trace_delete","trace_ids":["t-export-1"]}`, "")
	var delJob struct {
		Job batch.Snapshot `json:"job"`
	}
	if err := json.Unmarshal(delRec.Body.Bytes(), &delJob); err != nil {
		t.Fatalf("decode delete job: %v", err)
	}
	waitJob(t, s, delJob.Job.ID)
	req2 := httptest.NewRequest(http.MethodGet, "/api/v1/batch/"+delJob.Job.ID+"/download", nil)
	req2.SetPathValue("id", delJob.Job.ID)
	conflict := httptest.NewRecorder()
	s.handleBatchDownload(conflict, req2)
	if conflict.Code != http.StatusConflict {
		t.Fatalf("非导出任务下载 status = %d, want 409", conflict.Code)
	}
	if !strings.Contains(conflict.Body.String(), "只有导出任务能下载") {
		t.Fatalf("409 要给中文原因: %s", conflict.Body.String())
	}
}

// score_delete（A5）端到端：按评估器删掉窗口内的评分，其它评估器/窗口保留。
func TestBatchScoreDeleteByEvaluator(t *testing.T) {
	s, db := newBatchServer(t)
	now := time.Now().UnixMilli()
	if err := db.SaveEvalScores(t.Context(), []store.EvalScore{
		{RunID: "run1", TraceID: "t-s1", Evaluator: "correctness", Score: 0.1, Source: "judge", TsMs: now - 1000},
		{RunID: "run1", TraceID: "t-s2", Evaluator: "correctness", Score: 0.2, Source: "judge", TsMs: now - 2000},
		{RunID: "run1", TraceID: "t-s3", Evaluator: "helpfulness", Score: 0.9, Source: "judge", TsMs: now - 1500},
	}); err != nil {
		t.Fatalf("save scores: %v", err)
	}
	body := `{"action":"score_delete","evaluator":"correctness","from":` +
		strconv.FormatInt(now-60_000, 10) + `,"to":` + strconv.FormatInt(now, 10) + `}`
	rec := postBatch(t, s, body, "")
	if rec.Code != http.StatusAccepted {
		t.Fatalf("status = %d; body = %s", rec.Code, rec.Body.String())
	}
	var created struct {
		Job batch.Snapshot `json:"job"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &created); err != nil {
		t.Fatalf("decode: %v", err)
	}
	done := waitJob(t, s, created.Job.ID)
	if done.Status != batch.StatusCompleted || done.Done != 2 {
		t.Fatalf("评分任务 = %+v, want completed/2", done)
	}
	n, err := db.EvalScoresCount(t.Context(), "", false, now-60_000, now+60_000, "", "", "")
	if err != nil {
		t.Fatal(err)
	}
	if n != 1 {
		t.Fatalf("应只剩 helpfulness 的 1 条, got %d", n)
	}
}
