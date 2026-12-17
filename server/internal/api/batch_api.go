package api

import (
	"context"
	"encoding/csv"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/batch"
	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"
)

// 批量动作（B1）：选中一批链路/评分 → 一个后台任务 → 轮询状态 → 下载结果。
//
// 任务表是进程级的单例而不是 Server 的字段：它是"一次请求的副产品"，
// 没有跨实例查看的需求，也不该混进控制面。进程重启后旧任务消失（404），
// 前端把它当"过期"处理即可。
var batchJobs = batch.NewManager()

// batchStore 是批量动作需要的最小存储能力。只有 SQLite 实现：
// 有的后端 eval_scores 没有行 id（键是 evaluator+ts_ms），"按 id 删评分"
// 在那一边不存在。所以它不从 store.Store 长出来——否则另一个后端会被迫实现一个
// 用不上的方法，而接口里的空实现比明确的"不支持"更难查。
type batchStore interface {
	// DeleteTraces 删给定链路的全部落地数据（traces/spans/eval_scores/annotations）。
	// deleted 是从 traces 真正删掉的行数，failed 是没删掉的 id 数。
	DeleteTraces(ctx context.Context, traceIDs []string) (deleted, failed int, err error)
	// ScoreIDsInWindow 列出窗口内（可按评估器/命名空间收窄）的评分行 id。
	ScoreIDsInWindow(ctx context.Context, evaluator string, fromMs, toMs int64, namespace string, limit int) ([]int64, error)
	// DeleteScoresByIDs 按行 id 分批删评分。
	DeleteScoresByIDs(ctx context.Context, ids []int64) (deleted, failed int, err error)
}

// batchRequest 是 POST /api/v1/batch 的请求体。
// filter 与 /api/v1/traces 用同一个 query DSL（同一个 query.Parse），
// 所以在链路上能拼出来的筛选，批量动作都能直接用。
type batchRequest struct {
	Action    string   `json:"action"`
	Filter    string   `json:"filter"`
	From      int64    `json:"from"`
	To        int64    `json:"to"`
	TraceIDs  []string `json:"trace_ids"`
	Evaluator string   `json:"evaluator"`
}

// exportHeader 是导出 CSV 的列。与链路表格的一屏字段对齐：
// 链路详情（span 瀑布）不进 CSV，那是详情页的事情。
var exportHeader = []string{
	"trace_id", "service", "name", "start_ms", "duration_ms",
	"error_count", "input_tokens", "output_tokens", "cost_usd",
}

// exportPage 是一次 ListTraces 读多少条。store.Filter.Normalize 把单次上限压在
// 1000 行，分批读既绕开它，也让 Truncated 的判断按真实行数走。
const exportPage = 1000

// POST /api/v1/batch
func (s *Server) handleBatch(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, http.StatusMethodNotAllowed, "批量动作只支持 POST")
		return
	}
	var body batchRequest
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "请求体不是合法 JSON："+err.Error())
		return
	}
	st, ok := s.st.(batchStore)
	if !ok {
		writeErr(w, http.StatusNotImplemented, "当前存储后端不支持批量动作（需要可按 id 删除的 SQLite 后端）")
		return
	}
	switch body.Action {
	case batch.ActionTraceDelete:
		s.enqueueTraceDelete(w, r, st, body)
	case batch.ActionScoreDelete:
		s.enqueueScoreDelete(w, r, st, body)
	case batch.ActionTraceExport:
		s.enqueueTraceExport(w, r, body)
	default:
		writeErr(w, http.StatusBadRequest,
			"未知批量动作："+body.Action+"（可选 trace_delete|score_delete|trace_export）")
	}
}

// GET /api/v1/batch/{id}
func (s *Server) handleBatchJob(w http.ResponseWriter, r *http.Request) {
	job := batchJobs.Get(strings.TrimSpace(r.PathValue("id")))
	if job == nil {
		writeErr(w, http.StatusNotFound,
			"任务不存在或已过期（进程内只保留最近 "+strconv.Itoa(batch.MaxJobs)+" 个任务）")
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"job": job})
}

// GET /api/v1/batch/{id}/download —— 导出任务的 CSV。
func (s *Server) handleBatchDownload(w http.ResponseWriter, r *http.Request) {
	job := batchJobs.Get(strings.TrimSpace(r.PathValue("id")))
	if job == nil {
		writeErr(w, http.StatusNotFound,
			"任务不存在或已过期（进程内只保留最近 "+strconv.Itoa(batch.MaxJobs)+" 个任务）")
		return
	}
	snap := job.Snapshot()
	if snap.Action != batch.ActionTraceExport {
		writeErr(w, http.StatusConflict,
			"只有导出任务能下载（当前任务是 "+snap.Action+"）")
		return
	}
	if snap.Status != batch.StatusCompleted {
		writeErr(w, http.StatusConflict,
			"任务还没成功完成（状态："+string(snap.Status)+"），不能下载")
		return
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", `attachment; filename="obs-traces-`+snap.ID+`.csv"`)
	w.Header().Set("Cache-Control", "no-store")
	cw := csv.NewWriter(w)
	if err := cw.Write(snap.Header); err != nil {
		return // 头已经写出去了，只能停下
	}
	if err := cw.WriteAll(snap.Rows); err != nil {
		return
	}
}

// enqueueTraceDelete 校验参数后把删除交给后台任务。
func (s *Server) enqueueTraceDelete(w http.ResponseWriter, r *http.Request, st batchStore, body batchRequest) {
	ids, err := batch.NormalizeTraceIDs(body.TraceIDs)
	if err != nil {
		// 上限校验在 batch 包里（NormalizeTraceIDs），错误文本已经是中文原因
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	// filter 的语法错误要在请求里就 400：等任务跑起来才失败，用户会以为已经在删了。
	f, err := s.batchTraceFilter(r, body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(ids) == 0 && !batchWindowed(body) {
		writeErr(w, http.StatusBadRequest,
			"trace_delete 需要 trace_ids，或带 from/to 的 filter（按筛选删除必须显式给时间窗）")
		return
	}
	job := batchJobs.Enqueue(batch.ActionTraceDelete, func(ctx context.Context, j *batch.Job) error {
		traceIDs := ids
		if len(traceIDs) == 0 {
			// 按筛选删除：解析 id 是查询，属于耗时步骤，放任务里做
			resolved, err := s.batchResolveTraceIDs(ctx, f, batch.MaxTraceIDs)
			if err != nil {
				return fmt.Errorf("解析待删链路失败：%w", err)
			}
			traceIDs = resolved
		}
		j.SetTotal(len(traceIDs))
		if len(traceIDs) == 0 {
			return nil
		}
		deleted, failed, err := st.DeleteTraces(ctx, traceIDs)
		j.SetProgress(deleted, failed)
		if err != nil {
			return fmt.Errorf("链路删除未全部成功：%w", err)
		}
		return nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"job": job})
}

// enqueueScoreDelete 校验参数后把评分删除交给后台任务。
func (s *Server) enqueueScoreDelete(w http.ResponseWriter, r *http.Request, st batchStore, body batchRequest) {
	evaluator := strings.TrimSpace(body.Evaluator)
	if evaluator == "" && !batchWindowed(body) {
		writeErr(w, http.StatusBadRequest,
			"score_delete 需要 evaluator，或显式的 from/to 时间窗（避免一次删掉全部评分）")
		return
	}
	ns := strings.TrimSpace(r.URL.Query().Get("namespace"))
	// 上限必须在请求里判定（400），所以 id 列表同步取：这是一条带索引的
	// LIMIT 查询（上限+1 条用来判断超限），毫秒级；耗时的是删除，交给任务。
	ids, err := st.ScoreIDsInWindow(r.Context(), evaluator, body.From, body.To, ns, batch.MaxScoreIDs+1)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, "读取待删评分失败："+err.Error())
		return
	}
	if len(ids) > batch.MaxScoreIDs {
		writeErr(w, http.StatusBadRequest,
			"一次最多删除 "+strconv.Itoa(batch.MaxScoreIDs)+" 条评分（当前条件命中更多），请指定评估器或收窄时间窗")
		return
	}
	job := batchJobs.Enqueue(batch.ActionScoreDelete, func(ctx context.Context, j *batch.Job) error {
		j.SetTotal(len(ids))
		if len(ids) == 0 {
			return nil
		}
		deleted, failed, err := st.DeleteScoresByIDs(ctx, ids)
		j.SetProgress(deleted, failed)
		if err != nil {
			return fmt.Errorf("评分删除未全部成功：%w", err)
		}
		return nil
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"job": job})
}

// enqueueTraceExport 导出 CSV（最多 batch.MaxRows 行，超出置 Truncated）。
func (s *Server) enqueueTraceExport(w http.ResponseWriter, r *http.Request, body batchRequest) {
	ids, err := batch.NormalizeTraceIDs(body.TraceIDs)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	f, err := s.batchTraceFilter(r, body)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(ids) == 0 && !batchWindowed(body) {
		writeErr(w, http.StatusBadRequest,
			"trace_export 需要 trace_ids，或带 from/to 的 filter（按筛选导出必须显式给时间窗）")
		return
	}
	job := batchJobs.Enqueue(batch.ActionTraceExport, func(ctx context.Context, j *batch.Job) error {
		traceIDs := ids
		if len(traceIDs) == 0 {
			resolved, err := s.batchResolveTraceIDs(ctx, f, batch.MaxTraceIDs)
			if err != nil {
				return fmt.Errorf("解析待导出链路失败：%w", err)
			}
			traceIDs = resolved
		} else {
			// 显式 id：把时间窗放开。whereTraces 永远带 end_ms/start_ms 条件，
			// 不清掉窗口的话"导出三天前勾中的链路"会导出一张只有表头的 CSV。
			f.FromMs, f.ToMs = 1, time.Now().UnixMilli()+86400_000
		}
		return s.batchWriteTraceRows(ctx, j, f, traceIDs)
	})
	writeJSON(w, http.StatusAccepted, map[string]any{"job": job})
}

// batchWriteTraceRows 按 exportPage 个 id 一页读链路并写进任务结果。
// 行数上限由 Job.AddRow 兜（到达上限就停止继续读，内存封顶）。
func (s *Server) batchWriteTraceRows(ctx context.Context, j *batch.Job, f store.Filter, ids []string) error {
	j.SetHeader(exportHeader)
	j.SetTotal(len(ids))
	f.Preview = false // 导出不需要 prompt 摘要（那是两条相关子查询）
	written := 0
	for start := 0; start < len(ids); start += exportPage {
		end := min(start+exportPage, len(ids))
		f.TraceIDs = ids[start:end]
		f.Limit = exportPage
		f.Offset = 0
		rows, _, err := s.st.ListTraces(ctx, f)
		if err != nil {
			return fmt.Errorf("读取待导出链路失败：%w", err)
		}
		for _, t := range rows {
			if !j.AddRow(exportRow(t)) {
				return nil // 到 MaxRows 上限，Truncated 已置位
			}
			written++
		}
		j.SetProgress(written, 0)
	}
	return nil
}

// exportRow 把一条链路摊成 CSV 的一行，列顺序与 exportHeader 一一对应。
func exportRow(t model.TraceSummary) []string {
	return []string{
		t.TraceID, t.Service, t.Name,
		strconv.FormatInt(t.StartMs, 10), strconv.FormatInt(t.DurationMs, 10),
		strconv.FormatInt(t.ErrorCount, 10),
		strconv.FormatInt(t.InputTokens, 10), strconv.FormatInt(t.OutputTokens, 10),
		strconv.FormatFloat(t.CostUSD, 'f', 6, 64),
	}
}

// batchTraceFilter 把请求体的 filter DSL + 时间窗翻成 store.Filter。
// 作用域（tenant/env/namespace/team）与其它接口一致取自 URL 查询参数：
// 多环境门户转发时会自动带上，批量动作不能因为换了个入口就越权删到别的命名空间。
func (s *Server) batchTraceFilter(r *http.Request, body batchRequest) (store.Filter, error) {
	f, err := query.Parse(body.Filter, store.Filter{FromMs: body.From, ToMs: body.To})
	if err != nil {
		return f, fmt.Errorf("filter 不是合法的查询表达式：%v", err)
	}
	q := r.URL.Query()
	if v := strings.TrimSpace(q.Get("tenant")); v != "" {
		f.Tenant = v
	}
	if v := strings.TrimSpace(q.Get("env")); v != "" {
		f.Env = v
	}
	if v := strings.TrimSpace(q.Get("namespace")); v != "" {
		f.Namespace = v
	}
	// Perspective scoping 与 filter() 同一条规矩：dev 只看自己的团队。
	if p := userOf(r); p.Role == "dev" {
		if team := q.Get("team"); team != "" {
			f.Team = team
		}
	}
	return f, nil
}

// batchResolveTraceIDs 把 filter 落成 id 列表（最多 limit 条）。
// 分页读是因为 store.Filter.Normalize 把单次上限压在 1000 行；按时间倒序取前 N 条，
// 语义就是"对这次筛选看到的那批链路生效"（和列表第一屏同一顺序）。
func (s *Server) batchResolveTraceIDs(ctx context.Context, f store.Filter, limit int) ([]string, error) {
	f.OrderBy = "start_ms"
	f.Desc = true
	f.DescSet = true
	f.Limit = 1000
	f.Offset = 0
	ids := make([]string, 0, min(limit, 256))
	for len(ids) < limit {
		rows, total, err := s.st.ListTraces(ctx, f)
		if err != nil {
			return nil, err
		}
		for _, t := range rows {
			if len(ids) >= limit {
				break
			}
			ids = append(ids, t.TraceID)
		}
		if len(rows) < f.Limit || int64(f.Offset+len(rows)) >= total {
			break
		}
		f.Offset += len(rows)
	}
	return ids, nil
}

// batchWindowed 报告请求是否给了可用的时间窗（按筛选执行时必须显式给）。
func batchWindowed(body batchRequest) bool {
	return body.From > 0 && body.To > body.From
}
