package api

import (
	"bytes"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
)

// 数据集条目的 CSV 导出 / 导入（D3）：
//
//	GET  /api/v1/datasets/{id}/export  → input,expected,metadata 三列（text/csv）
//	POST /api/v1/datasets/{id}/import  → {"csv": "..."}
//
// 它和 /datasets/{id}/items/import（A3）是两个端点，别混用：A3 是「别人给的 CSV」，
// 所以表头宽容（input|query）、坏行跳过、逐行报错、有一行算一行。这里的文件是
// 「本产品自己导出的那一份」，所以三列写死，任何一行坏掉都整份不写 —— 导入一半的
// 数据集比导入失败更难收拾（用户得自己数哪几条进去了）。
const (
	datasetCSVHeader  = "input,expected,metadata"
	datasetCSVMaxRows = 500
)

// handleDatasetExport 导出条目为 CSV。archived（已删除）条目不导出：文件是拿去复用
// 或再导入的，把删掉的样本带回去等于让它们复活。
func (s *Server) handleDatasetExport(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "control plane unavailable")
		return
	}
	id := r.PathValue("id")
	if _, err := s.ctl.GetDataset(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "dataset not found")
		return
	}
	items, err := s.ctl.DatasetItems(r.Context(), id)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	active := make([]control.DatasetItem, 0, len(items))
	for _, it := range items {
		if it.Status == control.DatasetItemArchived {
			continue
		}
		active = append(active, it)
	}
	body, err := encodeDatasetCSV(active)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	w.Header().Set("Content-Type", "text/csv; charset=utf-8")
	w.Header().Set("Content-Disposition", fmt.Sprintf("attachment; filename=%q", "dataset-"+id+".csv"))
	w.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(w, body)
}

// handleDatasetImport 一次写入整个文件：解析全部通过才落库。
func (s *Server) handleDatasetImport(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable, "control plane unavailable")
		return
	}
	id := r.PathValue("id")
	if _, err := s.ctl.GetDataset(r.Context(), id); err != nil {
		writeErr(w, http.StatusNotFound, "dataset not found")
		return
	}
	var body struct {
		CSV string `json:"csv"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	items, err := parseDatasetImportCSV(body.CSV)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	n, err := s.ctl.AddDatasetItems(r.Context(), id, items)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"imported": n})
}

// encodeDatasetCSV 把条目写成 input,expected,metadata 三列。metadata 是一个 JSON
// 对象文本，整块塞进一个单元格：csv.Writer 负责给含逗号/引号/换行的字段加引号，
// 导入端用 encoding/csv 原样解回来，所以「导出 → 导入」是无损的。
func encodeDatasetCSV(items []control.DatasetItem) (string, error) {
	var buf bytes.Buffer
	cw := csv.NewWriter(&buf)
	if err := cw.Write([]string{"input", "expected", "metadata"}); err != nil {
		return "", err
	}
	for _, it := range items {
		meta := ""
		if len(it.Metadata) > 0 {
			b, err := json.Marshal(it.Metadata)
			if err != nil {
				return "", err
			}
			meta = string(b)
		}
		if err := cw.Write([]string{it.Input, it.Expected, meta}); err != nil {
			return "", err
		}
	}
	cw.Flush()
	return buf.String(), cw.Error()
}

// parseDatasetImportCSV 严格解析 input,expected,metadata：首行必须是这三列，
// 任意一行坏掉就返回错误并指到「第 N 行」。行号按文件行算（表头是第 1 行），
// 与用户在编辑器里看到的一致；只有字段内换行（引号里的换行）会让这个号偏小，
// 因为 csv.Reader 按记录计数。
func parseDatasetImportCSV(text string) ([]control.DatasetItem, error) {
	// Excel 导出的 CSV 开头带 BOM，不去掉的话表头会变成 "\ufeffinput" 而认不出。
	text = strings.TrimPrefix(text, "\ufeff")
	if strings.TrimSpace(text) == "" {
		return nil, fmt.Errorf("csv 不能为空")
	}
	rd := csv.NewReader(strings.NewReader(text))
	header, err := rd.Read()
	if err != nil {
		return nil, fmt.Errorf("读取 CSV 表头失败：%v", err)
	}
	if got := normalizeCSVHeader(header); got != datasetCSVHeader {
		if missing := missingCSVColumns(got); len(missing) > 0 {
			return nil, fmt.Errorf("CSV 首行缺少 %s 列：首行必须是 %s（当前是 %s）",
				strings.Join(missing, "、"), datasetCSVHeader, got)
		}
		return nil, fmt.Errorf("CSV 首行必须是 %s（当前是 %s）", datasetCSVHeader, got)
	}
	// rd.FieldsPerRecord 留 0：读表头后 encoding/csv 会把它固定成 3，
	// 于是少列/多列的行在 Read 里变成 ErrFieldCount，能报到具体行号。
	items := make([]control.DatasetItem, 0, 16)
	line := 1 // 表头已经占了第 1 行
	for {
		rec, rerr := rd.Read()
		if rerr == io.EOF {
			break
		}
		line++
		if rerr != nil {
			return nil, fmt.Errorf("第 %d 行解析失败：%v", line, rerr)
		}
		if len(items) >= datasetCSVMaxRows {
			return nil, fmt.Errorf("最多导入 %d 行：第 %d 条数据起超出上限（表头不算）", datasetCSVMaxRows, len(items)+1)
		}
		input := strings.TrimSpace(rec[0])
		if input == "" {
			return nil, fmt.Errorf("第 %d 行：input 不能为空", line)
		}
		it := control.DatasetItem{Input: input, Expected: strings.TrimSpace(rec[1])}
		if raw := strings.TrimSpace(rec[2]); raw != "" {
			var meta map[string]string
			if err := json.Unmarshal([]byte(raw), &meta); err != nil {
				return nil, fmt.Errorf("第 %d 行：metadata 必须是 JSON 对象，例如 {\"lang\":\"zh\"}（%v）", line, err)
			}
			it.Metadata = meta
		}
		items = append(items, it)
	}
	if len(items) == 0 {
		return nil, fmt.Errorf("CSV 只有表头，没有数据行")
	}
	return items, nil
}

// normalizeCSVHeader 抹掉表头里的大小写/空格/BOM 差异，便于整体比较。
func normalizeCSVHeader(header []string) string {
	out := make([]string, len(header))
	for i, h := range header {
		out[i] = strings.ToLower(strings.TrimSpace(strings.TrimPrefix(h, "\ufeff")))
	}
	return strings.Join(out, ",")
}

// missingCSVColumns 列出缺的列名（逗号分隔的规范化表头）。列齐但顺序不同/多列时
// 返回空，由调用方给「首行必须是 …」的提示。
func missingCSVColumns(normalized string) []string {
	have := map[string]bool{}
	for _, c := range strings.Split(normalized, ",") {
		have[strings.TrimSpace(c)] = true
	}
	var missing []string
	for _, want := range strings.Split(datasetCSVHeader, ",") {
		if !have[want] {
			missing = append(missing, want)
		}
	}
	return missing
}
