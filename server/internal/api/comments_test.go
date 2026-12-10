package api

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

// 观察级评论：objectType=observation 的 id 就是 span_id，写入后按同一把实体键
// 读回；白名单以外的 entity 仍然 400（保持和 trace/score 一样的校验强度）。
func TestCommentsObservationEntity(t *testing.T) {
	s := newControlTestServer(t)

	rec := controlRequest(t, s.handleComments, http.MethodPost, "/api/v1/comments", `{"entity":"observation","id":"span_42","body":"这段是慢查询"}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("create status = %d, body = %s", rec.Code, rec.Body.String())
	}

	rec = controlRequest(t, s.handleComments, http.MethodGet, "/api/v1/comments?entity=observation&id=span_42", "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d", rec.Code)
	}
	var got struct {
		Comments []comment `json:"comments"`
		Total    int       `json:"total"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Total != 1 || len(got.Comments) != 1 || got.Comments[0].Body != "这段是慢查询" {
		t.Fatalf("comments = %+v", got)
	}

	// 同一 span 再写一条：徽标数要能到 2，且只算这段 span
	rec = controlRequest(t, s.handleComments, http.MethodPost, "/api/v1/comments", `{"entity":"observation","id":"span_42","body":"已加索引"}`, nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("second create status = %d", rec.Code)
	}
	rec = controlRequest(t, s.handleComments, http.MethodGet, "/api/v1/comments?entity=observation&id=span_42", "", nil)
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Total != 2 {
		t.Errorf("total = %d, want 2", got.Total)
	}
	rec = controlRequest(t, s.handleComments, http.MethodGet, "/api/v1/comments?entity=observation&id=span_other", "", nil)
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if got.Total != 0 {
		t.Errorf("other span total = %d, want 0", got.Total)
	}

	// 白名单外仍然是 400，且不会落库
	rec = controlRequest(t, s.handleComments, http.MethodPost, "/api/v1/comments", `{"entity":"session","id":"s1","body":"x"}`, nil)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("unknown entity status = %d, want 400", rec.Code)
	}
}

// createComment 是 POST /comments 的薄封装：回复测试需要拿到父评论的 id。
func createComment(t *testing.T, s *Server, entity, id, body, parentID string) *httptest.ResponseRecorder {
	t.Helper()
	payload := `{"entity":"` + entity + `","id":"` + id + `","body":"` + body + `"`
	if parentID != "" {
		payload += `,"parent_id":"` + parentID + `"`
	}
	payload += `}`
	return controlRequest(t, s.handleComments, http.MethodPost, "/api/v1/comments", payload, nil)
}

func decodeComment(t *testing.T, rec *httptest.ResponseRecorder) comment {
	t.Helper()
	var got struct {
		Comment comment `json:"comment"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode comment: %v (body=%s)", err, rec.Body.String())
	}
	return got.Comment
}

func listCommentsOf(t *testing.T, s *Server, entity, id string) []comment {
	t.Helper()
	rec := controlRequest(t, s.handleComments, http.MethodGet, "/api/v1/comments?entity="+entity+"&id="+id, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("list status = %d", rec.Code)
	}
	var got struct {
		Comments []comment `json:"comments"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil {
		t.Fatalf("decode list: %v", err)
	}
	return got.Comments
}

// 回复只有一层：回父评论可以；回一条“回复”必须 400（否则列表分组要无限缩进）；
// parent_id 指向不存在的评论也是 400（不能留下孤儿）。
func TestCommentsReplyOneLevel(t *testing.T) {
	s := newControlTestServer(t)

	rec := createComment(t, s, "trace", "t-reply", "父评论", "")
	if rec.Code != http.StatusOK {
		t.Fatalf("parent status = %d, body = %s", rec.Code, rec.Body.String())
	}
	parent := decodeComment(t, rec)
	if parent.ParentID != "" {
		t.Errorf("parent.parent_id = %q, want 空", parent.ParentID)
	}

	rec = createComment(t, s, "trace", "t-reply", "第一条回复", parent.ID)
	if rec.Code != http.StatusOK {
		t.Fatalf("reply status = %d, body = %s", rec.Code, rec.Body.String())
	}
	reply := decodeComment(t, rec)
	if reply.ParentID != parent.ID {
		t.Fatalf("reply.parent_id = %q, want %q", reply.ParentID, parent.ID)
	}

	// 回复的回复 → 400「只支持一层回复」。
	rec = createComment(t, s, "trace", "t-reply", "回复的回复", reply.ID)
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("nested reply status = %d, want 400 (body=%s)", rec.Code, rec.Body.String())
	}
	if body := rec.Body.String(); !strings.Contains(body, "只支持一层回复") {
		t.Errorf("nested reply body = %s, want 提到「只支持一层回复」", body)
	}

	// parent_id 不存在 → 400，且不落库。
	rec = createComment(t, s, "trace", "t-reply", "孤儿回复", "cm_not_exist")
	if rec.Code != http.StatusBadRequest {
		t.Fatalf("orphan reply status = %d, want 400", rec.Code)
	}

	// GET 带回 parent_id，前端才能分组渲染；一共 2 条（父 + 1 条回复）。
	list := listCommentsOf(t, s, "trace", "t-reply")
	if len(list) != 2 {
		t.Fatalf("comments = %d, want 2 (%+v)", len(list), list)
	}
	replies := 0
	for _, c := range list {
		if c.ParentID == parent.ID {
			replies++
		}
	}
	if replies != 1 {
		t.Errorf("replies = %d, want 1", replies)
	}
}

// 删父评论级联删子回复：回包报出删了几条回复，GET 里连回复一起消失；
// 同一实体下的其它评论一字不动。
func TestCommentsDeleteParentCascadesReplies(t *testing.T) {
	s := newControlTestServer(t)

	parent := decodeComment(t, createComment(t, s, "trace", "t-cascade", "父评论", ""))
	other := decodeComment(t, createComment(t, s, "trace", "t-cascade", "另一条独立评论", ""))
	createComment(t, s, "trace", "t-cascade", "回复 1", parent.ID)
	createComment(t, s, "trace", "t-cascade", "回复 2", parent.ID)
	if n := len(listCommentsOf(t, s, "trace", "t-cascade")); n != 4 {
		t.Fatalf("before delete = %d, want 4", n)
	}

	rec := controlRequest(t, s.handleComments, http.MethodDelete,
		"/api/v1/comments?entity=trace&id=t-cascade&comment_id="+parent.ID, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var out struct {
		Deleted string `json:"deleted"`
		Replies int    `json:"replies"`
	}
	if err := json.Unmarshal(rec.Body.Bytes(), &out); err != nil {
		t.Fatalf("decode delete: %v", err)
	}
	if out.Deleted != parent.ID || out.Replies != 2 {
		t.Fatalf("delete = %+v, want deleted=%s replies=2", out, parent.ID)
	}

	list := listCommentsOf(t, s, "trace", "t-cascade")
	if len(list) != 1 || list[0].ID != other.ID {
		t.Fatalf("after delete = %+v, want 只剩 %s", list, other.ID)
	}

	// 单独删一条回复不会带走父评论。
	reply := decodeComment(t, createComment(t, s, "trace", "t-cascade", "新回复", other.ID))
	rec = controlRequest(t, s.handleComments, http.MethodDelete,
		"/api/v1/comments?entity=trace&id=t-cascade&comment_id="+reply.ID, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("delete reply status = %d", rec.Code)
	}
	if n := len(listCommentsOf(t, s, "trace", "t-cascade")); n != 1 {
		t.Errorf("after reply delete = %d, want 1", n)
	}
}
