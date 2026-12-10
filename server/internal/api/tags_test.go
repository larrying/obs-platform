package api

import (
	"encoding/json"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

// newTagServer 起一个只有数据面的 Server：标签表在 SQLite 里，控制面用不到。
func newTagServer(t *testing.T) *Server {
	t.Helper()
	db, err := sqlite.Open(filepath.Join(t.TempDir(), "obs.db"), 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return &Server{st: db}
}

// postTag / deleteTag / getTags 走 handler（不经过 mux），回包按前端契约解。
func postTag(t *testing.T, s *Server, targetType, targetID, tag string) (int, map[string]any) {
	t.Helper()
	body := `{"target_type":"` + targetType + `","target_id":"` + targetID + `","tag":"` + tag + `"}`
	rec := controlRequest(t, s.handleTags, http.MethodPost, "/api/v1/tags", body, nil)
	out := map[string]any{}
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func tagStrings(t *testing.T, v any) []string {
	t.Helper()
	raw, ok := v.([]any)
	if !ok {
		t.Fatalf("tags 不是数组：%#v", v)
	}
	out := make([]string, 0, len(raw))
	for _, x := range raw {
		out = append(out, x.(string))
	}
	return out
}

// 重复打标签幂等：第二次仍是 200 且标签只出现一次；回包直接带最新标签列表，
// 编辑器不必再问一次。
func TestTagsCreateIdempotent(t *testing.T) {
	s := newTagServer(t)

	code, out := postTag(t, s, "trace", "t-1", "  线上问题  ")
	if code != http.StatusOK {
		t.Fatalf("create status = %d, body = %v", code, out)
	}
	if got := tagStrings(t, out["tags"]); len(got) != 1 || got[0] != "线上问题" {
		t.Fatalf("tags = %v, want [线上问题]（首尾空白要去掉）", got)
	}

	code, out = postTag(t, s, "trace", "t-1", "线上问题")
	if code != http.StatusOK {
		t.Fatalf("dup create status = %d", code)
	}
	if got := tagStrings(t, out["tags"]); len(got) != 1 {
		t.Fatalf("dup tags = %v, want 一条", got)
	}
}

// 单对象上限 20：第 21 个 400，且错误文案说清上限是 20。
func TestTagsCreateLimit(t *testing.T) {
	s := newTagServer(t)

	for i := 0; i < store.MaxTagsPerObject; i++ {
		if code, out := postTag(t, s, "trace", "t-cap", "tag-"+strconv.Itoa(i)); code != http.StatusOK {
			t.Fatalf("tag #%d status = %d (%v)", i, code, out)
		}
	}
	code, out := postTag(t, s, "trace", "t-cap", "tag-overflow")
	if code != http.StatusBadRequest {
		t.Fatalf("21st tag status = %d, want 400 (%v)", code, out)
	}
	if msg, _ := out["error"].(string); !strings.Contains(msg, "20") {
		t.Errorf("error = %v, want 提到上限 20", out["error"])
	}
	// 已经满了时重复打已有标签仍然成功（幂等）。
	if code, out := postTag(t, s, "trace", "t-cap", "tag-0"); code != http.StatusOK {
		t.Fatalf("re-add existing tag at limit status = %d (%v)", code, out)
	}
}

// 标签长度与空白：空标签、超 32 字符都 400（32 个汉字以内能存）。
func TestTagsCreateValidation(t *testing.T) {
	s := newTagServer(t)

	if code, _ := postTag(t, s, "trace", "t-v", "   "); code != http.StatusBadRequest {
		t.Errorf("空 tag status = %d, want 400", code)
	}
	long := strings.Repeat("标", store.MaxTagLen+1)
	if code, out := postTag(t, s, "trace", "t-v", long); code != http.StatusBadRequest {
		t.Errorf("超长 tag status = %d, want 400 (%v)", code, out)
	}
	exact := strings.Repeat("标", store.MaxTagLen)
	if code, _ := postTag(t, s, "trace", "t-v", exact); code != http.StatusOK {
		t.Errorf("32 字 tag status = %d, want 200", code)
	}
	if code, _ := postTag(t, s, "trace", "  ", "x"); code != http.StatusBadRequest {
		t.Errorf("空 target_id status = %d, want 400", code)
	}
}

// target_type 白名单：trace / prompt / dataset 以外一律 400（POST / GET / top 一致）。
func TestTagsRejectUnknownTargetType(t *testing.T) {
	s := newTagServer(t)

	if code, _ := postTag(t, s, "span", "s-1", "x"); code != http.StatusBadRequest {
		t.Errorf("POST span status = %d, want 400", code)
	}
	rec := controlRequest(t, s.handleTags, http.MethodGet, "/api/v1/tags?target_type=span&target_ids=s-1", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("GET span status = %d, want 400", rec.Code)
	}
	rec = controlRequest(t, s.handleTagsTop, http.MethodGet, "/api/v1/tags/top?target_type=span", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("top span status = %d, want 400", rec.Code)
	}
}

// 批量 GET：一个请求填一整屏。没有标签的 id 回空数组（不是缺键），
// 标签按字典序（顺序稳定）；重复 id 去重；超 200 个 id 400。
func TestTagsBatchGet(t *testing.T) {
	s := newTagServer(t)

	for _, tg := range []struct{ id, tag string }{
		{"t-a", "zeta"}, {"t-a", "alpha"}, {"t-b", "beta"},
	} {
		if code, out := postTag(t, s, "trace", tg.id, tg.tag); code != http.StatusOK {
			t.Fatalf("seed %s/%s status = %d (%v)", tg.id, tg.tag, code, out)
		}
	}

	rec := controlRequest(t, s.handleTags, http.MethodGet,
		"/api/v1/tags?target_type=trace&target_ids=t-b,%20t-a,t-empty,t-a", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("batch status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var got struct {
		Items map[string][]string `json:"items"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(got.Items) != 3 {
		t.Fatalf("items = %v, want 3 个 id（重复 id 去重）", got.Items)
	}
	if list := got.Items["t-a"]; len(list) != 2 || list[0] != "alpha" || list[1] != "zeta" {
		t.Errorf("t-a = %v, want [alpha zeta]", list)
	}
	if list := got.Items["t-b"]; len(list) != 1 || list[0] != "beta" {
		t.Errorf("t-b = %v, want [beta]", list)
	}
	if list, ok := got.Items["t-empty"]; !ok || len(list) != 0 {
		t.Errorf("t-empty = %v (present=%v), want 空数组", list, ok)
	}

	// 空 target_ids：400（不是一个合法的“查所有”）。
	rec = controlRequest(t, s.handleTags, http.MethodGet, "/api/v1/tags?target_type=trace", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("empty target_ids status = %d, want 400", rec.Code)
	}
	// 201 个 id：400，不把 IN 列表拉长到失控。
	ids := make([]string, 0, tagMaxBatchIDs+1)
	for i := 0; i <= tagMaxBatchIDs; i++ {
		ids = append(ids, "t"+strconv.Itoa(i))
	}
	rec = controlRequest(t, s.handleTags, http.MethodGet,
		"/api/v1/tags?target_type=trace&target_ids="+strings.Join(ids, ","), "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("201 ids status = %d, want 400", rec.Code)
	}
}

func TestTagsDelete(t *testing.T) {
	s := newTagServer(t)

	postTag(t, s, "trace", "t-d", "待复核")
	postTag(t, s, "trace", "t-d", "线上问题")
	rec := controlRequest(t, s.handleTags, http.MethodDelete,
		"/api/v1/tags?target_type=trace&target_id=t-d&tag=待复核", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Tags []string `json:"tags"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(out.Tags) != 1 || out.Tags[0] != "线上问题" {
		t.Fatalf("tags = %v, want [线上问题]（回包就是删完后的列表）", out.Tags)
	}
	// 再删一次仍然 200（幂等），列表不变。
	rec = controlRequest(t, s.handleTags, http.MethodDelete,
		"/api/v1/tags?target_type=trace&target_id=t-d&tag=待复核", "", nil)
	if rec.Code != http.StatusOK {
		t.Errorf("second delete status = %d, want 200", rec.Code)
	}
	// 缺参数 400。
	rec = controlRequest(t, s.handleTags, http.MethodDelete, "/api/v1/tags?target_type=trace&target_id=t-d", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("missing tag status = %d, want 400", rec.Code)
	}
}

// /tags/top 给筛选建议用：按对象数倒序，同数按标签字典序；limit 截断。
func TestTagsTop(t *testing.T) {
	s := newTagServer(t)

	for _, tg := range []struct{ id, tag string }{
		{"t1", "线上问题"}, {"t2", "线上问题"}, {"t3", "线上问题"},
		{"t1", "待复核"}, {"t2", "待复核"},
		{"t1", "b-tag"}, {"t2", "a-tag"},
	} {
		postTag(t, s, "trace", tg.id, tg.tag)
	}
	postTag(t, s, "prompt", "p1", "线上问题") // 别的 target_type 不计入

	rec := controlRequest(t, s.handleTagsTop, http.MethodGet, "/api/v1/tags/top?target_type=trace&limit=3", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("top status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Tags []store.TagCount `json:"tags"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode: %v", err)
	}
	want := []store.TagCount{{Tag: "线上问题", Count: 3}, {Tag: "待复核", Count: 2}, {Tag: "a-tag", Count: 1}}
	if len(out.Tags) != len(want) {
		t.Fatalf("top = %+v, want %+v", out.Tags, want)
	}
	for i := range want {
		if out.Tags[i] != want[i] {
			t.Fatalf("row %d = %+v, want %+v（全量 %+v）", i, out.Tags[i], want[i], out.Tags)
		}
	}

	// 默认 limit=20；非法 limit 400。
	rec = controlRequest(t, s.handleTagsTop, http.MethodGet, "/api/v1/tags/top?target_type=trace", "", nil)
	if rec.Code != http.StatusOK {
		t.Errorf("default limit status = %d", rec.Code)
	}
	rec = controlRequest(t, s.handleTagsTop, http.MethodGet, "/api/v1/tags/top?target_type=trace&limit=0", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("limit=0 status = %d, want 400", rec.Code)
	}
}

// 后端没有标签能力（ClickHouse / 未接数据面）时明确回答 501，而不是假装成功。
func TestTagsUnsupportedBackend(t *testing.T) {
	s := &Server{}
	if rec := controlRequest(t, s.handleTags, http.MethodGet, "/api/v1/tags?target_type=trace&target_ids=t-1", "", nil); rec.Code != http.StatusNotImplemented {
		t.Errorf("GET status = %d, want 501", rec.Code)
	}
	if rec := controlRequest(t, s.handleTagsTop, http.MethodGet, "/api/v1/tags/top?target_type=trace", "", nil); rec.Code != http.StatusNotImplemented {
		t.Errorf("top status = %d, want 501", rec.Code)
	}
}
