package api

import (
	"net/http"
	"sort"
	"strings"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
)

// 评论（Langfuse comments 的等价物）：挂在 trace / score / observation 上的人工讨论。
// observation 的 id 就是 span_id（Langfuse 的 objectType=OBSERVATION 同样是 span 级）。
// 存储走控制面 JSON setting（不建表、不改 schema），按实体键聚合：
//
//	obs_comments = { "<entity>:<id>": [ {id,body,author,created_ms,parent_id}, ... ] }
//
// 回复只支持一层（B4）：parent_id 指向同一实体键下的一条顶级评论。
// 一层的理由和数据模型一致——列表按父评论分组渲染，再深一层就要折叠/展开，
// 而“再回一句”在多一轮讨论里没有信息增量。
//
// 演示/小规模够用；量大时应落表（已知取舍，见 docs/product/known-issues.md）。
const settingComments = "obs_comments"

type comment struct {
	ID        string `json:"id"`
	Body      string `json:"body"`
	Author    string `json:"author"`
	CreatedMs int64  `json:"created_ms"`
	// ParentID 为空 = 顶级评论；非空 = 对某条顶级评论的回复。
	ParentID string `json:"parent_id"`
}

func commentKey(entity, id string) string { return entity + ":" + id }

// commentEntityAllowed 是评论对象的白名单。observation 的 id 是 span_id：
// 同一把实体键既是“这条链路”也是“这段 span”，所以 GET/DELETE 不需要另加参数。
func commentEntityAllowed(entity string) bool {
	switch entity {
	case "trace", "score", "observation":
		return true
	}
	return false
}

func (s *Server) loadComments(r *http.Request) map[string][]comment {
	out := map[string][]comment{}
	if s.ctl == nil {
		return out
	}
	_, _ = s.ctl.GetJSONSetting(r.Context(), settingComments, &out)
	return out
}

// GET  /api/v1/comments?entity=trace&id=<trace_id>
// POST /api/v1/comments {entity,id,body,parent_id?}
// DELETE /api/v1/comments?entity=&id=&comment_id=
func (s *Server) handleComments(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	q := r.URL.Query()
	entity, id := strings.TrimSpace(q.Get("entity")), strings.TrimSpace(q.Get("id"))
	key := commentKey(entity, id)

	switch r.Method {
	case http.MethodGet:
		all := s.loadComments(r)
		list := all[key]
		if list == nil {
			list = []comment{}
		}
		writeJSON(w, 200, map[string]any{"comments": list, "total": len(list)})
	case http.MethodPost:
		var body struct {
			Entity   string `json:"entity"`
			ID       string `json:"id"`
			Body     string `json:"body"`
			ParentID string `json:"parent_id"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		body.Entity, body.ID = strings.TrimSpace(body.Entity), strings.TrimSpace(body.ID)
		body.Body = strings.TrimSpace(body.Body)
		body.ParentID = strings.TrimSpace(body.ParentID)
		if body.Entity == "" || body.ID == "" || body.Body == "" {
			writeErr(w, 400, "entity / id / body 都不能为空")
			return
		}
		if len([]rune(body.Body)) > 2000 {
			writeErr(w, 400, "评论最多 2000 字")
			return
		}
		if !commentEntityAllowed(body.Entity) {
			writeErr(w, 400, "entity 只支持 trace / score / observation")
			return
		}
		all := s.loadComments(r)
		k := commentKey(body.Entity, body.ID)
		if body.ParentID != "" {
			// 一层回复：父必须存在，且父自己不能是回复（否则就是“回复的回复”）。
			var parent *comment
			for i := range all[k] {
				if all[k][i].ID == body.ParentID {
					parent = &all[k][i]
					break
				}
			}
			if parent == nil {
				writeErr(w, 400, "parent_id 不存在")
				return
			}
			if parent.ParentID != "" {
				writeErr(w, 400, "只支持一层回复")
				return
			}
		}
		c := comment{
			ID:        "cm_" + time.Now().Format("20060102150405.000000"),
			Body:      body.Body,
			Author:    userOf(r).User,
			CreatedMs: time.Now().UnixMilli(),
			ParentID:  body.ParentID,
		}
		all[k] = append(all[k], c)
		if err := s.ctl.SetJSONSetting(r.Context(), settingComments, all); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"comment": c})
	case http.MethodDelete:
		cid := strings.TrimSpace(q.Get("comment_id"))
		if key == ":" || cid == "" {
			writeErr(w, 400, "entity / id / comment_id 都不能为空")
			return
		}
		all := s.loadComments(r)
		list := all[key]
		// 删父评论要把挂在它下面的回复一起删：留下 parent_id 指向空号的回复，
		// 前端分组时就地变成孤儿，列表里看不见又删不掉。
		out := make([]comment, 0, len(list))
		found, replies := false, 0
		for _, c := range list {
			if c.ID == cid || c.ParentID == cid {
				if c.ID == cid {
					found = true
				} else {
					replies++
				}
				continue
			}
			out = append(out, c)
		}
		if !found {
			writeErr(w, 404, "comment not found")
			return
		}
		if len(out) == 0 {
			delete(all, key)
		} else {
			all[key] = out
		}
		if err := s.ctl.SetJSONSetting(r.Context(), settingComments, all); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"deleted": cid, "replies": replies})
	case http.MethodPut:
		// 列出最近这几天有评论的实体（给链路页显示“N 条评论”徽标用）
		all := s.loadComments(r)
		type item struct {
			Entity string `json:"entity"`
			ID     string `json:"id"`
			Count  int    `json:"count"`
		}
		out := []item{}
		for k, v := range all {
			parts := strings.SplitN(k, ":", 2)
			if len(parts) != 2 {
				continue
			}
			out = append(out, item{Entity: parts[0], ID: parts[1], Count: len(v)})
		}
		sort.Slice(out, func(i, j int) bool { return out[i].Count > out[j].Count })
		writeJSON(w, 200, map[string]any{"entities": out})
	default:
		writeErr(w, 405, "method not allowed")
	}
}

var _ = control.SettingPrices
