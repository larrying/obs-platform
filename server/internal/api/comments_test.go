package api

import (
	"encoding/json"
	"net/http"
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
