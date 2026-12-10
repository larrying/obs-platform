package api

import (
	"context"
	"errors"
	"net/http"
	"strconv"
	"strings"

	"github.com/obsplatform/obs/server/internal/store"
)

// 标签（B2）：一条链路 / 一个 prompt / 一个 dataset 上可以挂多个短标签，
// 用来做人工归类（"线上问题""待复核""付费客户"）。标签不是评分，不参与
// 评估口径，也不进链路 DSL 的过滤器（过滤要改 whereTraces，见 tags.go 的报告）。
//
//	POST   /api/v1/tags          {target_type, target_id, tag}
//	DELETE /api/v1/tags?target_type=&target_id=&tag=
//	GET    /api/v1/tags?target_type=&target_ids=a,b,c     批量取（最多 200 个 id）
//	GET    /api/v1/tags/top?target_type=&limit=20         筛选建议用
//
// POST / DELETE 都回该对象的最新标签列表：编辑器打完一个标签就地更新，
// 不必再发一次批量查询（多一次往返，也多一个「列表比编辑慢一拍」的窗口）。

// tagMaxBatchIDs 是一次批量查询的上限。链路表一屏最多 100 行上下，
// 200 给了「一屏 + 提前量」的空间；再大就该分页问，而不是把 IN 列表拉长。
const tagMaxBatchIDs = 200

// tagTopDefaultLimit / tagTopMaxLimit 是 /tags/top 的默认与上限。
const (
	tagTopDefaultLimit = 20
	tagTopMaxLimit     = 200
)

// tagTargetAllowed 是标签对象的白名单。它同时是「哪些 id 空间是合法的」的
// 声明：trace = trace_id，prompt = prompt name，dataset = dataset id。
func tagTargetAllowed(target string) bool {
	switch target {
	case "trace", "prompt", "dataset":
		return true
	}
	return false
}

// tagger 取当前存储后端的标签能力。ClickHouse 后端没有 object_tags 表，
// 这里明确答 501，而不是让用户以为"标签写进去了"。
func (s *Server) tagger(w http.ResponseWriter) (store.Tagger, bool) {
	tg, ok := s.st.(store.Tagger)
	if !ok {
		writeErr(w, 501, "当前存储后端不支持标签（需要 SQLite 后端）")
		return nil, false
	}
	return tg, true
}

// normalizeTag 去首尾空白并拒绝空标签 / 超长标签。返回错误文案而不是 bool，
// 因为 400 的体要让调用方知道是哪一个字段错了。
func normalizeTag(raw string) (string, string) {
	tag := strings.TrimSpace(raw)
	if tag == "" {
		return "", "tag 不能为空"
	}
	if len([]rune(tag)) > store.MaxTagLen {
		return "", "tag 最多 " + strconv.Itoa(store.MaxTagLen) + " 个字符"
	}
	return tag, ""
}

// tagList 读回一个对象当前的标签（POST/DELETE 的回包）。
func tagList(ctx context.Context, tg store.Tagger, targetType, targetID string) ([]string, error) {
	items, err := tg.TagsForObjects(ctx, targetType, []string{targetID})
	if err != nil {
		return nil, err
	}
	if list, ok := items[targetID]; ok && list != nil {
		return list, nil
	}
	return []string{}, nil
}

// GET / POST / DELETE /api/v1/tags
func (s *Server) handleTags(w http.ResponseWriter, r *http.Request) {
	tg, ok := s.tagger(w)
	if !ok {
		return
	}
	q := r.URL.Query()

	switch r.Method {
	case http.MethodGet:
		targetType := strings.TrimSpace(q.Get("target_type"))
		if !tagTargetAllowed(targetType) {
			writeErr(w, 400, "target_type 只支持 trace / prompt / dataset")
			return
		}
		ids := splitTagIDs(q.Get("target_ids"))
		if len(ids) == 0 {
			writeErr(w, 400, "target_ids 不能为空")
			return
		}
		if len(ids) > tagMaxBatchIDs {
			writeErr(w, 400, "一次最多查询 "+strconv.Itoa(tagMaxBatchIDs)+" 个 target_id")
			return
		}
		items, err := tg.TagsForObjects(r.Context(), targetType, ids)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"items": items})

	case http.MethodPost:
		var body struct {
			TargetType string `json:"target_type"`
			TargetID   string `json:"target_id"`
			Tag        string `json:"tag"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		targetType := strings.TrimSpace(body.TargetType)
		targetID := strings.TrimSpace(body.TargetID)
		if !tagTargetAllowed(targetType) {
			writeErr(w, 400, "target_type 只支持 trace / prompt / dataset")
			return
		}
		if targetID == "" {
			writeErr(w, 400, "target_id 不能为空")
			return
		}
		tag, why := normalizeTag(body.Tag)
		if why != "" {
			writeErr(w, 400, why)
			return
		}
		err := tg.AddTag(r.Context(), targetType, targetID, tag, userOf(r).User, 0)
		if errors.Is(err, store.ErrTagLimit) {
			writeErr(w, 400, "一个对象最多 "+strconv.Itoa(store.MaxTagsPerObject)+" 个标签")
			return
		}
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		list, err := tagList(r.Context(), tg, targetType, targetID)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"tag": tag, "tags": list})

	case http.MethodDelete:
		targetType := strings.TrimSpace(q.Get("target_type"))
		targetID := strings.TrimSpace(q.Get("target_id"))
		tag := strings.TrimSpace(q.Get("tag"))
		if !tagTargetAllowed(targetType) {
			writeErr(w, 400, "target_type 只支持 trace / prompt / dataset")
			return
		}
		if targetID == "" || tag == "" {
			writeErr(w, 400, "target_id / tag 都不能为空")
			return
		}
		if err := tg.RemoveTag(r.Context(), targetType, targetID, tag); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		list, err := tagList(r.Context(), tg, targetType, targetID)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"tag": tag, "tags": list})

	default:
		writeErr(w, 405, "method not allowed")
	}
}

// GET /api/v1/tags/top?target_type=trace&limit=20
func (s *Server) handleTagsTop(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet {
		writeErr(w, 405, "method not allowed")
		return
	}
	tg, ok := s.tagger(w)
	if !ok {
		return
	}
	targetType := strings.TrimSpace(r.URL.Query().Get("target_type"))
	if !tagTargetAllowed(targetType) {
		writeErr(w, 400, "target_type 只支持 trace / prompt / dataset")
		return
	}
	limit := tagTopDefaultLimit
	if raw := strings.TrimSpace(r.URL.Query().Get("limit")); raw != "" {
		n, err := strconv.Atoi(raw)
		if err != nil || n <= 0 {
			writeErr(w, 400, "limit 必须是正整数")
			return
		}
		limit = n
	}
	if limit > tagTopMaxLimit {
		limit = tagTopMaxLimit
	}
	tags, err := tg.TopTags(r.Context(), targetType, limit)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if tags == nil {
		tags = []store.TagCount{}
	}
	writeJSON(w, 200, map[string]any{"tags": tags})
}

// splitTagIDs 把 ?target_ids=a,b,c 拆成去空、去重后的 id 列表（保持请求顺序）。
// 顺序要稳住：批量 GET 的返回 map 由调用方按这个顺序对齐，顺序一变前端就多一次重排。
func splitTagIDs(raw string) []string {
	out := []string{}
	seen := map[string]bool{}
	for _, part := range strings.Split(raw, ",") {
		id := strings.TrimSpace(part)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	return out
}
