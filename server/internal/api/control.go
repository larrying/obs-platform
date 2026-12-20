package api

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
	"github.com/obsplatform/obs/server/internal/eval"
	"github.com/obsplatform/obs/server/internal/query"
	"github.com/obsplatform/obs/server/internal/store"
)

// ---------------------------------------------------------------------------
// Prompts: registered prompt versions + their runtime footprint.
// ---------------------------------------------------------------------------

// promptSaveReq 是 POST /api/v1/prompts 的入参。同一个端点两个语义：
// 带 set_label 时只切 label（发布/回滚），否则整版保存。
// version 允许写成 3 或 "3"：UI 里的版本号既有 "v2" 也有递增数字。
type promptSaveReq struct {
	Name          string          `json:"name"`
	Version       json.RawMessage `json:"version"`
	Body          string          `json:"body"`
	Model         string          `json:"model"`
	Notes         string          `json:"notes"`
	Labels        []string        `json:"labels"`
	Tags          []string        `json:"tags"`
	Config        map[string]any  `json:"config"`
	CommitMessage string          `json:"commit_message"`
	SetLabel      string          `json:"set_label"`
}

// promptVersion 把 JSON 里的 version（字符串或数字）统一成 prompts 表里的字符串。
func promptVersion(raw json.RawMessage) string {
	if len(raw) == 0 {
		return ""
	}
	var s string
	if err := json.Unmarshal(raw, &s); err == nil {
		return strings.TrimSpace(s)
	}
	var n json.Number
	if err := json.Unmarshal(raw, &n); err == nil {
		return strings.TrimSpace(n.String())
	}
	return ""
}

func promptHasLabel(p control.Prompt, label string) bool {
	for _, l := range p.Labels {
		if l == label {
			return true
		}
	}
	return false
}

func (s *Server) handlePrompts(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		if s.ctl == nil {
			writeErr(w, 503, "control plane unavailable")
			return
		}
		var req promptSaveReq
		if err := decodeJSON(r, &req); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		version := promptVersion(req.Version)
		// {"name":"x","set_label":"production","version":3}：只移动 label 指针，
		// 不新建版本。版本不存在给 404，而不是默默造一个没有正文的版本。
		if label := strings.TrimSpace(req.SetLabel); label != "" {
			if blocked, perr := s.promptLabelProtected(r.Context(), req.Name, label, version); perr != nil {
				writeErr(w, 500, perr.Error())
				return
			} else if blocked {
				writeErr(w, 409, "label "+label+" 受保护：先在 Prompt 详情解除保护再移动指针")
				return
			}
			p, err := s.ctl.SetPromptLabel(r.Context(), req.Name, label, version)
			if errors.Is(err, control.ErrPromptNotFound) {
				writeErr(w, 404, err.Error())
				return
			}
			if err != nil {
				writeErr(w, 400, err.Error())
				return
			}
			writeJSON(w, 200, map[string]any{"prompt": p, "label": label})
			return
		}
		p, err := s.ctl.SavePrompt(r.Context(), control.Prompt{
			Name: req.Name, Version: version, Body: req.Body, Model: req.Model, Notes: req.Notes,
			Labels: req.Labels, Tags: req.Tags, Config: req.Config, CommitMessage: req.CommitMessage,
		}, userOf(r).User)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"prompt": p})
		return
	}
	if s.ctl == nil {
		writeJSON(w, 200, map[string]any{"prompts": []any{}, "usage": []any{}})
		return
	}
	list, err := s.ctl.ListPrompts(r.Context())
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	// ?name=x&label=production 解析 label 指针指向的版本（线上读 prompt、回滚都靠它）。
	// 只给 name 时返回这个 prompt 的全部版本。
	if name := strings.TrimSpace(r.URL.Query().Get("name")); name != "" {
		label := strings.TrimSpace(r.URL.Query().Get("label"))
		matched := []control.Prompt{}
		for _, p := range list {
			if p.Name != name {
				continue
			}
			if label != "" && !promptHasLabel(p, label) {
				continue
			}
			matched = append(matched, p)
		}
		if len(matched) == 0 {
			if label != "" {
				writeErr(w, 404, fmt.Sprintf("%s 没有指向任何版本的 label %s", name, label))
			} else {
				writeErr(w, 404, fmt.Sprintf("prompt %s 不存在", name))
			}
			return
		}
		if label != "" {
			writeJSON(w, 200, map[string]any{"prompt": matched[0], "label": label})
			return
		}
		writeJSON(w, 200, map[string]any{"prompts": matched})
		return
	}
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	usage, _ := s.st.PromptUsage(r.Context(), f)
	if usage == nil {
		usage = []store.PromptUsageRow{}
	}
	// Group versions by prompt name for the table.
	type agg struct {
		Name     string           `json:"name"`
		Versions []control.Prompt `json:"versions"`
		Count    int64            `json:"count"`
		Errors   int64            `json:"errors"`
		AvgMs    float64          `json:"avg_ms"`
		CostUSD  float64          `json:"cost_usd"`
		Unused   bool             `json:"unused"`
	}
	byName := map[string]*agg{}
	for _, p := range list {
		a := byName[p.Name]
		if a == nil {
			a = &agg{Name: p.Name}
			byName[p.Name] = a
		}
		a.Versions = append(a.Versions, p)
	}
	for _, u := range usage {
		a := byName[u.Name]
		if a == nil {
			a = &agg{Name: u.Name}
			byName[u.Name] = a
		}
		// 统计到使用量但没保存正文的版本也要列出来（标「未注册」），
		// 否则 tab 显示“Prompt 版本 1”而列表是空的。
		known := false
		for _, v := range a.Versions {
			if v.Version == u.Version {
				known = true
				break
			}
		}
		if !known {
			a.Versions = append(a.Versions, control.Prompt{
				Name: u.Name, Version: u.Version,
				Notes: "未注册：只统计到使用量，正文未保存",
			})
		}
		a.Count += u.Count
		a.Errors += u.Errors
		a.CostUSD += u.CostUSD
		if u.AvgMs > a.AvgMs {
			a.AvgMs = u.AvgMs
		}
	}
	out := make([]*agg, 0, len(byName))
	for _, a := range byName {
		a.Unused = a.Count == 0
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Count > out[j].Count })
	writeJSON(w, 200, map[string]any{"prompts": out, "usage": usage})
}

func (s *Server) handlePromptDelete(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	if err := s.ctl.DeletePrompt(r.Context(), r.PathValue("name"), r.PathValue("version")); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if err := s.prunePromptProtected(r.Context(), r.PathValue("name")); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"ok": true})
}

// ---------------------------------------------------------------------------
// Datasets: a frozen sample of traces used as experiment input.
// ---------------------------------------------------------------------------

func (s *Server) handleDatasets(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeJSON(w, 200, map[string]any{"datasets": []any{}})
		return
	}
	if r.Method == http.MethodPost {
		var body struct {
			Name       string `json:"name"`
			Query      string `json:"query"`
			FromMs     int64  `json:"from_ms"`
			ToMs       int64  `json:"to_ms"`
			Limit      int    `json:"limit"`
			ErrorsOnly bool   `json:"errors_only"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if body.Limit <= 0 || body.Limit > 200 {
			body.Limit = 50
		}
		f, err := s.filter(r)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if body.FromMs > 0 {
			f.FromMs = body.FromMs
		}
		if body.ToMs > 0 {
			f.ToMs = body.ToMs
		}
		f.Limit = body.Limit
		// 采样要生成可读、可回放的数据集条目；不带 Preview 时链路摘要只有
		// name=agent.run，条目输入会退化成“agent.run”。
		f.Preview = true
		if body.Query != "" {
			parsed, err := query.Parse(body.Query, store.Filter{FromMs: f.FromMs, ToMs: f.ToMs})
			if err == nil {
				parsed.FromMs, parsed.ToMs = f.FromMs, f.ToMs
				parsed.Limit = body.Limit
				f = parsed
			}
		}
		if body.ErrorsOnly {
			f.Status = "error"
		}
		traces, _, err := s.st.ListTraces(r.Context(), f)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		ids := make([]string, 0, len(traces))
		for _, t := range traces {
			ids = append(ids, t.TraceID)
		}
		d, err := s.ctl.SaveDataset(r.Context(), control.Dataset{
			Name: body.Name, Query: body.Query, FromMs: f.FromMs, ToMs: f.ToMs, TraceIDs: ids,
		})
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		// 采样结果同时物化成条目：数据集抽屉能看到、能编辑/归档，导入 CSV 后
		// size 才是「采样 + CSV」而不是只剩 CSV；实验也统一按条目跑。
		if len(traces) > 0 {
			items := make([]control.DatasetItem, 0, len(traces))
			for _, t := range traces {
				items = append(items, traceSummaryItem(t))
			}
			if _, aerr := s.ctl.AddDatasetItems(r.Context(), d.ID, items); aerr != nil {
				writeErr(w, 500, aerr.Error())
				return
			}
			if refreshed, gerr := s.ctl.GetDataset(r.Context(), d.ID); gerr == nil {
				d = *refreshed
			}
		}
		writeJSON(w, 200, map[string]any{"dataset": d})
		return
	}
	list, err := s.ctl.ListDatasets(r.Context())
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if list == nil {
		list = []control.Dataset{}
	}
	writeJSON(w, 200, map[string]any{"datasets": list})
}

func (s *Server) handleDatasetByID(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	id := r.PathValue("id")
	if r.Method == http.MethodDelete {
		if err := s.ctl.DeleteDataset(r.Context(), id); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"ok": true})
		return
	}
	d, err := s.ctl.GetDataset(r.Context(), id)
	if err != nil {
		writeErr(w, 404, "dataset not found")
		return
	}
	writeJSON(w, 200, map[string]any{"dataset": d})
}

// handleDatasetItemsImport loads (input, expected) pairs from CSV text: without a
// way to bring samples in, a dataset can only be produced out of stored traces.
func (s *Server) handleDatasetItemsImport(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	id := r.PathValue("id")
	if _, err := s.ctl.GetDataset(r.Context(), id); err != nil {
		writeErr(w, 404, "dataset not found")
		return
	}
	var body struct {
		CSV string `json:"csv"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if strings.TrimSpace(body.CSV) == "" {
		writeErr(w, 400, "csv 不能为空")
		return
	}
	items, skipped, errs, err := parseDatasetCSV(body.CSV)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if errs == nil {
		errs = []string{}
	}
	n, err := s.ctl.AddDatasetItems(r.Context(), id, items)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, map[string]any{"imported": n, "skipped": skipped, "errors": errs})
}

// parseDatasetCSV reads the header case-insensitively (input|query and
// expected|output|answer, the column names Langfuse-style exports use) and keeps
// going on a broken row: a bad line must not throw away the rest of the file.
func parseDatasetCSV(text string) (items []control.DatasetItem, skipped int, errs []string, err error) {
	// Excel 导出的 CSV 开头带 BOM，不去掉的话表头会变成 "\ufeffinput" 而认不出 input 列。
	text = strings.TrimPrefix(text, "\ufeff")
	rd := csv.NewReader(strings.NewReader(text))
	rd.FieldsPerRecord = -1 // 容忍缺列/多列，行级问题进 errors
	header, err := rd.Read()
	if err != nil {
		return nil, 0, nil, fmt.Errorf("读取 CSV 表头失败：%v", err)
	}
	inIdx, expIdx := -1, -1
	for i, h := range header {
		switch strings.ToLower(strings.TrimSpace(h)) {
		case "input", "query":
			if inIdx < 0 {
				inIdx = i
			}
		case "expected", "output", "answer":
			if expIdx < 0 {
				expIdx = i
			}
		}
	}
	if inIdx < 0 {
		return nil, 0, nil, fmt.Errorf("CSV 表头缺少 input（或 query）列")
	}
	const maxErrs = 10
	for {
		rec, rerr := rd.Read()
		if rerr == io.EOF {
			break
		}
		if rerr != nil {
			if len(errs) < maxErrs {
				errs = append(errs, rerr.Error())
			}
			continue
		}
		in := cell(rec, inIdx)
		if in == "" {
			skipped++
			continue
		}
		items = append(items, control.DatasetItem{Input: in, Expected: cell(rec, expIdx)})
	}
	return items, skipped, errs, nil
}

func cell(rec []string, i int) string {
	if i < 0 || i >= len(rec) {
		return ""
	}
	return strings.TrimSpace(rec[i])
}

// ---------------------------------------------------------------------------
// Experiments: replay a dataset through the evaluators (offline A/B).
// ---------------------------------------------------------------------------

func (s *Server) handleExperiments(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeJSON(w, 200, map[string]any{"experiments": []any{}})
		return
	}
	if r.Method == http.MethodPost {
		var body struct {
			Name       string   `json:"name"`
			DatasetID  string   `json:"dataset_id"`
			PromptName string   `json:"prompt_name"`
			PromptVer  string   `json:"prompt_version"`
			Model      string   `json:"model"`
			Evaluators []string `json:"evaluators"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if strings.TrimSpace(body.Name) == "" {
			body.Name = "实验 " + time.Now().Format("01-02 15:04")
		}
		if body.DatasetID == "" {
			writeErr(w, 400, "dataset_id 必填：先创建数据集")
			return
		}
		e := control.Experiment{
			Name: body.Name, DatasetID: body.DatasetID, PromptName: body.PromptName,
			PromptVer: body.PromptVer, Model: body.Model, Evaluators: body.Evaluators,
			Status: "running",
		}
		saved, err := s.ctl.SaveExperiment(r.Context(), e)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		// Run synchronously: datasets are capped at 200 traces and the rule
		// evaluators are pure functions over stored spans.
		go s.runExperiment(saved.ID, body.DatasetID, body.Evaluators)
		writeJSON(w, 200, map[string]any{"experiment": saved})
		return
	}
	list, err := s.ctl.ListExperiments(r.Context())
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if list == nil {
		// 没有实验时返回 []：前端拿到 null 会在 .map() 上崩（真实踩过）
		list = []control.Experiment{}
	}
	writeJSON(w, 200, map[string]any{"experiments": list})
}

func (s *Server) handleExperimentByID(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	e, err := s.ctl.GetExperiment(r.Context(), r.PathValue("id"))
	if err != nil {
		writeErr(w, 404, "experiment not found")
		return
	}
	writeJSON(w, 200, map[string]any{"experiment": e})
}

// runExperiment evaluates every dataset item and stores the rollup. An item with
// a source trace replays the rule evaluators over the stored trace; a plain-text
// item has nothing to replay and is reported as pending (run the model on it from
// the dataset drawer first).
func (s *Server) runExperiment(id, datasetID string, wanted []string) {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
	defer cancel()
	fail := func(err error) {
		_, _ = s.ctl.SaveExperiment(ctx, control.Experiment{ID: id, Status: "failed", Error: err.Error()})
	}
	d, err := s.ctl.GetDataset(ctx, datasetID)
	if err != nil {
		fail(err)
		return
	}
	evs := eval.RuleEvaluators(3000)
	if len(wanted) > 0 {
		keep := map[string]bool{}
		for _, w := range wanted {
			keep[w] = true
		}
		var sel []eval.Evaluator
		for _, e := range evs {
			if keep[e.Name()] {
				sel = append(sel, e)
			}
		}
		if len(sel) > 0 {
			evs = sel
		}
	}
	type evAgg struct {
		Name    string           `json:"name"`
		Count   int              `json:"count"`
		Passed  int              `json:"passed"`
		Sum     float64          `json:"-"`
		Mean    float64          `json:"mean"`
		Rate    float64          `json:"pass_rate"`
		Labels  map[string]int   `json:"-"`
		TopFail []map[string]any `json:"top_fail"`
	}
	aggs := map[string]*evAgg{}
	for _, e := range evs {
		aggs[e.Name()] = &evAgg{Name: e.Name(), Labels: map[string]int{}}
	}
	type row struct {
		ItemID  string             `json:"item_id"`
		TraceID string             `json:"trace_id"`
		Service string             `json:"service"`
		Status  string             `json:"status"`
		Scores  map[string]float64 `json:"scores"`
	}
	var rows []row
	// 纯文本条目（无 source_trace_id）没有可回放的输出：单独计数并列出，
	// 否则「实验跑了 0 条」会让人以为评估器坏了。
	pendingText := 0
	var skipped []map[string]any
	items := 0
	for _, it := range s.datasetRunItems(ctx, d) {
		if ctx.Err() != nil {
			break
		}
		if strings.TrimSpace(it.SourceTraceID) == "" {
			pendingText++
			skipped = append(skipped, map[string]any{
				"item_id": it.ID, "input": truncate(it.Input, 120), "status": "skipped_no_trace",
			})
			continue
		}
		td, err := s.st.GetTrace(ctx, "default", it.SourceTraceID)
		if err != nil || td == nil {
			skipped = append(skipped, map[string]any{
				"item_id": it.ID, "trace_id": it.SourceTraceID, "status": "trace_not_found",
			})
			continue
		}
		items++
		r := row{ItemID: it.ID, TraceID: it.SourceTraceID, Status: string(td.Summary.Status), Scores: map[string]float64{}}
		r.Service = td.Summary.Service
		for _, e := range evs {
			res, ok, err := e.Evaluate(ctx, td)
			if err != nil || !ok {
				continue
			}
			a := aggs[e.Name()]
			a.Count++
			a.Sum += res.Score
			if res.Score >= 0.7 {
				a.Passed++
			} else {
				a.Labels[res.Label]++
			}
			r.Scores[e.Name()] = round2x(res.Score)
		}
		rows = append(rows, r)
	}
	out := make([]*evAgg, 0, len(aggs))
	for _, a := range aggs {
		if a.Count > 0 {
			a.Mean = round2x(a.Sum / float64(a.Count))
			a.Rate = round1(float64(a.Passed) / float64(a.Count) * 100)
		}
		type kv struct {
			k string
			v int
		}
		var kvs []kv
		for k, v := range a.Labels {
			kvs = append(kvs, kv{k, v})
		}
		sort.Slice(kvs, func(i, j int) bool { return kvs[i].v > kvs[j].v })
		for i, x := range kvs {
			if i >= 3 {
				break
			}
			a.TopFail = append(a.TopFail, map[string]any{"label": x.k, "count": x.v})
		}
		out = append(out, a)
	}
	sort.Slice(out, func(i, j int) bool { return out[i].Rate < out[j].Rate })
	if skipped == nil {
		skipped = []map[string]any{}
	}
	res, _ := json.Marshal(map[string]any{
		"items": items, "pending_text_items": pendingText, "skipped": skipped,
		"evaluators": out, "rows": rows,
		"note": "离线回放：有链路的条目用历史真实输出跑规则评估器，不调用模型；纯文本条目需先在数据集里「跑一次」才有输出可评估",
	})
	_, _ = s.ctl.SaveExperiment(ctx, control.Experiment{
		ID: id, Status: "done", Results: res, FinishedMs: time.Now().UnixMilli(),
	})
}

// datasetRunItems resolves the items an experiment evaluates. Archived items are
// out (deleted means deleted). A dataset frozen before P0-3 has no item rows at
// all — for those the frozen trace_ids stand in as items, so an old dataset does
// not silently evaluate nothing.
func (s *Server) datasetRunItems(ctx context.Context, d *control.Dataset) []control.DatasetItem {
	items, err := s.ctl.DatasetItems(ctx, d.ID)
	out := make([]control.DatasetItem, 0, len(items)+len(d.TraceIDs))
	have := map[string]bool{}
	if err == nil {
		for _, it := range items {
			if it.SourceTraceID != "" {
				have[it.SourceTraceID] = true
			}
			if it.Status == control.DatasetItemArchived {
				continue
			}
			out = append(out, it)
		}
	}
	// 旧数据集里的 trace_ids 没有条目行；即使后来导入了 CSV，也不能因此
	// 把这批冻结链路静默丢掉。已归档条目的 trace 不会被重新加回来。
	for _, tid := range d.TraceIDs {
		if tid == "" || have[tid] {
			continue
		}
		have[tid] = true
		out = append(out, control.DatasetItem{SourceTraceID: tid, Status: control.DatasetItemActive})
	}
	return out
}

func round2x(v float64) float64 { return float64(int(v*100+0.5)) / 100 }

var _ = fmt.Sprintf
var _ = store.Filter{}
