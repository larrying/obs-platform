package api

import (
	"errors"
	"net/http"

	"github.com/obsplatform/obs/server/internal/attrmap"
)

// 属性映射（对齐 SigNoz AI Observability › Attribute Mapping）。
// 各团队埋点字段不统一，硬编码方言别名（Phoenix / Langfuse / gen_ai.*）只覆盖了主流 SDK；
// 这里让用户自己维护"哪个属性 → 平台统一字段"，并且能拿一条 span 的属性当场试映射。
// 映射只影响展示与统计口径，不篡改原始属性，也不改变摄入侧的解析结果。

// attrMappingView 是 GET / POST 的响应：文档 + target 白名单（页面下拉框用）。
type attrMappingView struct {
	Groups  []attrmap.Group `json:"groups"`
	Targets []string        `json:"targets"`
}

// attrMappingTestBody 的 Groups 用指针区分"没传"和"传了空数组"：
// 没传 → 用已保存的配置；传了（哪怕为空）→ 用页面上的草稿试映射，这正是 Test tab 的用处。
type attrMappingTestBody struct {
	Attributes map[string]any   `json:"attributes"`
	Groups     *[]attrmap.Group `json:"groups"`
}

type attrMappingTestView struct {
	Mapped map[string]string `json:"mapped"`
	Hits   []attrmap.Hit     `json:"hits"`
}

// handleAttrMapping 读写整份映射文档。保存是整体替换：页面提交的就是它看到的全量配置，
// 不做增量合并，省掉"本地草稿与服务端差量"这类对账问题。
func (s *Server) handleAttrMapping(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		doc := attrmap.Load(r.Context(), s.ctl)
		writeJSON(w, http.StatusOK, attrMappingView{Groups: doc.Groups, Targets: attrmap.Targets})
		return
	}
	var body struct {
		Groups []attrmap.Group `json:"groups"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid body: "+err.Error())
		return
	}
	// 先校验再落盘：非法文档（target 越界 / source 为空 / 超上限 / 同组重复 target）一律 400，
	// 页面上原样显示这条中文原因。
	groups, err := attrmap.Normalize(body.Groups)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := attrmap.Save(r.Context(), s.ctl, groups); err != nil {
		if errors.Is(err, attrmap.ErrNoControl) {
			writeErr(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, attrMappingView{Groups: groups, Targets: attrmap.Targets})
}

// handleAttrMappingTest 拿一份属性（可带未保存的草稿组）跑一次 Map，
// 返回归一化后的字段与命中来源，页面据此高亮"哪条属性被吃掉、哪些没人认领"。
func (s *Server) handleAttrMappingTest(w http.ResponseWriter, r *http.Request) {
	var body attrMappingTestBody
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid body: "+err.Error())
		return
	}
	if body.Attributes == nil {
		writeErr(w, http.StatusBadRequest, "attributes 必填：请粘贴一条 span 的属性 JSON")
		return
	}
	groups := attrmap.Load(r.Context(), s.ctl).Groups
	if body.Groups != nil {
		// 草稿不落盘也不强制校验：正在编辑的半行规则（空 target）由 Map 自己跳过，
		// 这样用户填一半就能试出结果，而不是先修好所有行才能测。
		groups = *body.Groups
	}
	res := attrmap.Map(groups, body.Attributes)
	writeJSON(w, http.StatusOK, attrMappingTestView{Mapped: res.Mapped, Hits: res.Hits})
}
