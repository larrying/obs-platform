package api

import (
	"errors"
	"net/http"

	"github.com/obsplatform/obs/server/internal/scorecfg"
)

// 评分维度（Score Config）：评估器与人工评分共用的量表定义。
// 页面只有一份文档（GET 读、POST 全量替换），删一个维度 = 提交时少一行，
// 所以没有 DELETE 接口，也没有「单条更新」这类需要与全量对账的语义。
// 保存顺序即页面顺序（Normalize 保持提交顺序）。

// scoreConfigsView 是 GET / POST 的响应：{configs:[...]}，没有配置时是空数组而不是 null。
type scoreConfigsView struct {
	Configs []scorecfg.Config `json:"configs"`
}

// handleScoreConfigs 读写整份维度文档。
func (s *Server) handleScoreConfigs(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodGet {
		configs, err := scorecfg.Load(r.Context(), s.ctl)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, scoreConfigsView{Configs: configs})
		return
	}
	var body struct {
		Configs []scorecfg.Config `json:"configs"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid body: "+err.Error())
		return
	}
	// 先校验再落盘：重名 / 范围反了 / 分类只有一个选项这类错误一律 400，
	// 页面上原样显示这条中文原因并保留草稿。
	configs, err := scorecfg.Normalize(body.Configs)
	if err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if err := scorecfg.Save(r.Context(), s.ctl, configs); err != nil {
		if errors.Is(err, scorecfg.ErrNoControl) {
			writeErr(w, http.StatusServiceUnavailable, err.Error())
			return
		}
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, scoreConfigsView{Configs: configs})
}
