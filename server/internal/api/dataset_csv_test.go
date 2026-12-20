package api

import (
	"encoding/csv"
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/control"
)

// ---------------------------------------------------------------------------
// 数据集条目 CSV 导出 / 导入（D3）
// ---------------------------------------------------------------------------
//
// 这一组断言的都是手算值：导出必须给出 input,expected,metadata 三列且字段里的
// 逗号/引号/换行不丢；导入必须「要么全进、要么一条都不进」，坏行要指到具体行号。

// newDatasetServer 建一个只有控制面的 Server + 一个空数据集。
func newDatasetServer(t *testing.T) (*Server, control.Dataset) {
	t.Helper()
	s := newControlTestServer(t)
	d, err := s.ctl.SaveDataset(t.Context(), control.Dataset{Name: "csv-dataset"})
	if err != nil {
		t.Fatalf("SaveDataset: %v", err)
	}
	return s, d
}

// httpErrMsg 读 writeErr 的 {"error":…} 形状。
func httpErrMsg(t *testing.T, body []byte) string {
	t.Helper()
	var v struct {
		Error string `json:"error"`
	}
	if err := json.Unmarshal(body, &v); err != nil {
		t.Fatalf("decode error body %q: %v", string(body), err)
	}
	return v.Error
}

// importCSV 打一次导入端点，返回状态码与响应体。
func importCSV(t *testing.T, s *Server, dsID, csvText string) (int, []byte) {
	t.Helper()
	body, err := json.Marshal(map[string]string{"csv": csvText})
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	rec := controlRequest(t, s.handleDatasetImport, http.MethodPost, "/api/v1/datasets/"+dsID+"/import",
		string(body), map[string]string{"id": dsID})
	return rec.Code, rec.Body.Bytes()
}

func datasetInputs(t *testing.T, s *Server, dsID string) []string {
	t.Helper()
	items, err := s.ctl.DatasetItems(t.Context(), dsID)
	if err != nil {
		t.Fatalf("DatasetItems: %v", err)
	}
	out := make([]string, 0, len(items))
	for _, it := range items {
		out = append(out, it.Input)
	}
	return out
}

func TestDatasetDeleteRemovesItemsSetting(t *testing.T) {
	s, d := newDatasetServer(t)
	if code, body := importCSV(t, s, d.ID, "input,expected,metadata\n你好,您好,\n"); code != 200 {
		t.Fatalf("import: %d %s", code, string(body))
	}
	if _, ok := s.ctl.GetSetting(t.Context(), "dataset_items:"+d.ID); !ok {
		t.Fatalf("导入后应有 dataset_items 文档")
	}
	rec := controlRequest(t, s.handleDatasetByID, http.MethodDelete, "/api/v1/datasets/"+d.ID, "",
		map[string]string{"id": d.ID})
	if rec.Code != 200 {
		t.Fatalf("delete: %d %s", rec.Code, rec.Body.String())
	}
	if _, ok := s.ctl.GetSetting(t.Context(), "dataset_items:"+d.ID); ok {
		t.Fatalf("删除数据集后残留 dataset_items 文档")
	}
}

// 表头缺列：400 + 指出缺哪一列，且不写入任何条目。
func TestDatasetImportMissingColumn(t *testing.T) {
	s, d := newDatasetServer(t)

	code, body := importCSV(t, s, d.ID, "input,expected\n你好,您好")
	if code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "缺少 metadata 列") {
		t.Fatalf("error = %q, want 提到「缺少 metadata 列」", msg)
	}
	if got := datasetInputs(t, s, d.ID); len(got) != 0 {
		t.Fatalf("items = %v, want 空（表头不合法时不该写入）", got)
	}
}

// 单行坏掉：整份不写入，错误里给出行号（表头是第 1 行）。
func TestDatasetImportBadRowWritesNothing(t *testing.T) {
	s, d := newDatasetServer(t)

	cases := []struct {
		name string
		csv  string
		want string
	}{
		{"metadata 不是 JSON", "input,expected,metadata\n你好,您好,\n发票,开发票,{oops}", "第 3 行"},
		{"列数不对", "input,expected,metadata\n你好,您好,\n只有两列,缺metadata", "第 3 行"},
		{"input 为空", "input,expected,metadata\n,只有期望,", "第 2 行"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			code, body := importCSV(t, s, d.ID, c.csv)
			if code != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400（%s）", code, body)
			}
			if msg := httpErrMsg(t, body); !strings.Contains(msg, c.want) {
				t.Fatalf("error = %q, want 包含 %q", msg, c.want)
			}
			if got := datasetInputs(t, s, d.ID); len(got) != 0 {
				t.Fatalf("items = %v, want 空（有一行坏掉时整份都不写）", got)
			}
		})
	}
}

// 超过 500 行：400，一行都不写。
func TestDatasetImportTooManyRows(t *testing.T) {
	s, d := newDatasetServer(t)

	var b strings.Builder
	b.WriteString(datasetCSVHeader + "\n")
	for i := 1; i <= datasetCSVMaxRows+1; i++ {
		fmt.Fprintf(&b, "问题 %d,答案 %d,\n", i, i)
	}
	code, body := importCSV(t, s, d.ID, b.String())
	if code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "最多导入 500 行") {
		t.Fatalf("error = %q, want 提到 500 行上限", msg)
	}
	if got := datasetInputs(t, s, d.ID); len(got) != 0 {
		t.Fatalf("items = %d 条, want 0", len(got))
	}
}

// 正常 3 行：条数、顺序、metadata 都按文件来。
func TestDatasetImportThreeRows(t *testing.T) {
	s, d := newDatasetServer(t)

	// 第三行故意把换行放在引号里：导出时它会变成多行 CSV，导入要能原样读回来。
	csvText := datasetCSVHeader + "\n"
	csvText += "退款怎么申请,点退款按钮," + `"{""lang"":""zh"",""team"":""support""}"` + "\n"
	csvText += "发票怎么开,去账单页开发票,\n"
	csvText += `"多行` + "\n" + `输入",多行输出,"{""lang"":""en""}"`
	code, body := importCSV(t, s, d.ID, csvText)
	if code != http.StatusOK {
		t.Fatalf("status = %d, want 200（%s）", code, body)
	}
	var res struct {
		Imported int `json:"imported"`
	}
	if err := json.Unmarshal(body, &res); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if res.Imported != 3 {
		t.Fatalf("imported = %d, want 3", res.Imported)
	}
	// 顺序就是文件顺序：导入后抽屉里第一条必须是文件第一行，否则用户对不上号。
	want := []string{"退款怎么申请", "发票怎么开", "多行\n输入"}
	if got := datasetInputs(t, s, d.ID); strings.Join(got, "|") != strings.Join(want, "|") {
		t.Fatalf("inputs = %q, want %q", got, want)
	}
	items, err := s.ctl.DatasetItems(t.Context(), d.ID)
	if err != nil {
		t.Fatalf("DatasetItems: %v", err)
	}
	if items[1].Metadata != nil {
		t.Errorf("第 2 行 metadata = %v, want nil（空单元格不代表 {}）", items[1].Metadata)
	}
	if items[0].Metadata["team"] != "support" || items[0].Metadata["lang"] != "zh" {
		t.Errorf("第 1 行 metadata = %v", items[0].Metadata)
	}
	if items[2].Expected != "多行输出" {
		t.Errorf("第 3 行 expected = %q", items[2].Expected)
	}
}

// 导出：表头固定，字段里的逗号/引号/换行原样保留，metadata 是 JSON 对象文本。
func TestDatasetExportHeaderAndEscaping(t *testing.T) {
	s, d := newDatasetServer(t)

	_, err := s.ctl.AddDatasetItems(t.Context(), d.ID, []control.DatasetItem{
		{Input: "报价，带逗号", Expected: `他说"要退款"`, Metadata: map[string]string{"team": "support, frontline"}},
		{Input: "第一行\n第二行", Expected: "换行也要活下来"},
		{Input: `引号"在里面`, Expected: "正常"},
	})
	if err != nil {
		t.Fatalf("AddDatasetItems: %v", err)
	}
	rec := controlRequest(t, s.handleDatasetExport, http.MethodGet, "/api/v1/datasets/"+d.ID+"/export", "",
		map[string]string{"id": d.ID})
	if rec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200（%s）", rec.Code, rec.Body.String())
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "text/csv") {
		t.Errorf("Content-Type = %q, want text/csv", ct)
	}
	rows, err := csv.NewReader(strings.NewReader(rec.Body.String())).ReadAll()
	if err != nil {
		t.Fatalf("导出的 CSV 自己解不开：%v\n%s", err, rec.Body.String())
	}
	if len(rows) != 4 {
		t.Fatalf("rows = %d, want 4（表头 + 3 条）", len(rows))
	}
	if got := strings.Join(rows[0], ","); got != datasetCSVHeader {
		t.Fatalf("表头 = %q, want %q", got, datasetCSVHeader)
	}
	wantCells := [][2]string{
		{"报价，带逗号", `他说"要退款"`},
		{"第一行\n第二行", "换行也要活下来"},
		{`引号"在里面`, "正常"},
	}
	for i, want := range wantCells {
		got := rows[i+1]
		if len(got) != 3 {
			t.Fatalf("第 %d 列数 = %d, want 3（%q）", i+1, len(got), got)
		}
		if got[0] != want[0] || got[1] != want[1] {
			t.Errorf("第 %d 行 = %q, want %q", i+1, got, want)
		}
	}
	var meta map[string]string
	if err := json.Unmarshal([]byte(rows[1][2]), &meta); err != nil {
		t.Fatalf("metadata 单元格 %q 不是 JSON：%v", rows[1][2], err)
	}
	if meta["team"] != "support, frontline" {
		t.Errorf("metadata = %v, want team=support, frontline", meta)
	}
	if rows[2][2] != "" {
		t.Errorf("没有 metadata 的条目第 3 列 = %q, want 空", rows[2][2])
	}
}

// 导出再导入必须无损：另一个数据集拿到同样的条目（顺序、字段、metadata 都一致）。
func TestDatasetExportImportRoundTrip(t *testing.T) {
	s, d := newDatasetServer(t)

	src := []control.DatasetItem{
		{Input: "a,b", Expected: `c"d`, Metadata: map[string]string{"k": "v"}},
		{Input: "换行\n输入", Expected: "e"},
	}
	if _, err := s.ctl.AddDatasetItems(t.Context(), d.ID, src); err != nil {
		t.Fatalf("AddDatasetItems: %v", err)
	}
	rec := controlRequest(t, s.handleDatasetExport, http.MethodGet, "/api/v1/datasets/"+d.ID+"/export", "",
		map[string]string{"id": d.ID})
	if rec.Code != http.StatusOK {
		t.Fatalf("export status = %d（%s）", rec.Code, rec.Body.String())
	}

	dst, err := s.ctl.SaveDataset(t.Context(), control.Dataset{Name: "csv-imported"})
	if err != nil {
		t.Fatalf("SaveDataset: %v", err)
	}
	code, body := importCSV(t, s, dst.ID, rec.Body.String())
	if code != http.StatusOK {
		t.Fatalf("import status = %d（%s）", code, body)
	}
	got, err := s.ctl.DatasetItems(t.Context(), dst.ID)
	if err != nil {
		t.Fatalf("DatasetItems: %v", err)
	}
	if len(got) != len(src) {
		t.Fatalf("导入 %d 条, want %d", len(got), len(src))
	}
	for i := range src {
		if got[i].Input != src[i].Input || got[i].Expected != src[i].Expected {
			t.Errorf("第 %d 条 = %+v, want input=%q expected=%q", i, got[i], src[i].Input, src[i].Expected)
		}
	}
	if got[0].Metadata["k"] != "v" || got[1].Metadata != nil {
		t.Errorf("metadata 没还原：%v / %v", got[0].Metadata, got[1].Metadata)
	}
}
