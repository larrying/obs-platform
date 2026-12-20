package api

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"fmt"
	"github.com/obsplatform/obs/server/internal/ai"
	"net/http"
	"strings"
	"sync"
	"time"
	"unicode/utf8"
)

// Playground 的两块闭环能力：
//   - C3 多模型对比：同一份 prompt / 变量并发跑 1~3 个模型，并排给出耗时 / token / 成本；
//   - C4 保存配置：把「模板 + 变量 + 要对比的模型行」存成一条预设，下次一键回填。
//
// 两者共用 playgroundRunOne（见 playground_api.go）：模型的参数、成本算法、
// 密钥脱敏都只有一份实现，对比出来的数才和单跑对得上。

const (
	// 3 列是「并排还能读」的上限：再多前端一屏就放不下，模型成本也会失控
	playgroundCompareMaxModels = 3
	// 预设存控制面的一个 JSON setting，不建表：它是用户编辑的文档，不是关系数据
	playgroundPresetsSettingKey = "playground_presets"
	playgroundPresetsMax        = 50
	playgroundPresetNameMaxLen  = 64
)

// playgroundRunIn 是一次调用的模型参数：对比请求里的一列，也等于预设里存的一行。
// temperature / max_tokens 缺省时用 playgroundDefault*，所以必须是指针 / 零值判别。
type playgroundRunIn struct {
	Model       string   `json:"model"`
	Temperature *float64 `json:"temperature,omitempty"`
	MaxTokens   int      `json:"max_tokens,omitempty"`
}

// playgroundCompareItem 是并排的一列。ok=false 时 error 带这句中文原因，
// 其它字段留零值——单列失败不许影响别的列。
type playgroundCompareItem struct {
	Model     string          `json:"model"`
	OK        bool            `json:"ok"`
	Output    string          `json:"output"`
	Error     string          `json:"error,omitempty"`
	LatencyMS int64           `json:"latency_ms"`
	Usage     playgroundUsage `json:"usage"`
	CostUSD   float64         `json:"cost_usd"`
	Warnings  []string        `json:"warnings"`
}

// POST /api/v1/playground/compare
// {"prompt":"…{{a}}…","vars":{"a":"x"},"runs":[{"model":"gpt-4o","temperature":0.2,"max_tokens":512}]}
func (s *Server) handlePlaygroundCompare(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Prompt         string              `json:"prompt"`
		Vars           map[string]string   `json:"vars"`
		Messages       []playgroundMessage `json:"messages"`
		Tools          []ai.Tool           `json:"tools"`
		ResponseSchema map[string]any      `json:"response_schema"`
		Runs           []playgroundRunIn   `json:"runs"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid body: "+err.Error())
		return
	}
	rendered, aiMsgs, renderWarnings, rerr := playgroundResolveInput(body.Prompt, body.Vars, body.Messages)
	if rerr != nil {
		writeErr(w, http.StatusBadRequest, rerr.Error())
		return
	}
	tools := append([]ai.Tool{}, body.Tools...)
	if len(body.ResponseSchema) > 0 {
		var tool ai.Tool
		tool.Type = "function"
		tool.Function.Name = "json_response"
		tool.Function.Description = "Return the final answer as JSON that matches the schema."
		tool.Function.Parameters = body.ResponseSchema
		tools = append(tools, tool)
		if len(aiMsgs) > 0 {
			aiMsgs[0].Content += "\n\n请调用 json_response 工具返回符合 JSON Schema 的最终结果。"
		}
	}
	if err := validatePlaygroundTools(tools); err != nil {
		writeErr(w, http.StatusBadRequest, err.Error())
		return
	}
	if len(body.Runs) == 0 {
		writeErr(w, http.StatusBadRequest, "至少一个模型")
		return
	}
	if len(body.Runs) > playgroundCompareMaxModels {
		writeErr(w, http.StatusBadRequest,
			fmt.Sprintf("一次最多对比 %d 个模型", playgroundCompareMaxModels))
		return
	}
	if msg := s.playgroundAIMissing(); msg != "" {
		writeErr(w, http.StatusServiceUnavailable, msg)
		return
	}

	// 参数校验先全部做完再并发：3 列里两列成功、一列因为 temperature 非法报错，
	// 会让人误读成“这个模型不行”。参数错就是整单 400。
	models := make([]string, len(body.Runs))
	temps := make([]float64, len(body.Runs))
	maxTokens := make([]int, len(body.Runs))
	for i, run := range body.Runs {
		model := strings.TrimSpace(run.Model)
		if model == "" {
			model = s.cfg.AI.Model
		}
		if model == "" {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("第 %d 个模型不能用默认：请求里没指定，AI 配置里也没填", i+1))
			return
		}
		temp := playgroundDefaultTemp
		if run.Temperature != nil {
			temp = *run.Temperature
		}
		if temp < 0 || temp > 2 {
			writeErr(w, http.StatusBadRequest, fmt.Sprintf("%s：temperature 必须在 0~2 之间", model))
			return
		}
		mt := run.MaxTokens
		if mt == 0 {
			mt = playgroundDefaultMaxTokens
		}
		if mt < 1 || mt > playgroundMaxTokensLimit {
			writeErr(w, http.StatusBadRequest,
				fmt.Sprintf("%s：max_tokens 必须在 1~%d 之间", model, playgroundMaxTokensLimit))
			return
		}
		models[i], temps[i], maxTokens[i] = model, temp, mt
	}

	// 输入只渲染/解析一次：三列必须吃同一份 prompt/messages，否则比的不是模型而是输入。
	ctx, cancel := context.WithTimeout(r.Context(), playgroundTimeout)
	defer cancel()

	results := make([]playgroundCompareItem, len(models))
	var wg sync.WaitGroup
	for i := range models {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			// warnings 按列复制：append 到共享切片会串列
			item := playgroundCompareItem{Model: models[i], Warnings: append([]string{}, renderWarnings...)}
			var res playgroundRunResult
			var err error
			if len(body.Messages) > 0 || len(tools) > 0 {
				res, err = s.playgroundRunMessages(ctx, models[i], temps[i], maxTokens[i], append([]ai.Message(nil), aiMsgs...), tools)
			} else {
				res, err = playgroundRunOneFn(s, ctx, models[i], temps[i], maxTokens[i], rendered)
			}
			if err != nil {
				item.Error = playgroundModelCallErrPrefix + redactSecret(err.Error(), s.cfg.AI.APIKey)
				item.LatencyMS = res.LatencyMS
				results[i] = item
				return
			}
			item.OK = true
			item.Model = res.Model
			item.Output = res.Output
			item.LatencyMS = res.LatencyMS
			item.Usage = res.Usage
			item.CostUSD = res.CostUSD
			if strings.TrimSpace(res.Output) == "" {
				item.Warnings = append(item.Warnings, playgroundEmptyOutputWarning)
			}
			results[i] = item
		}(i)
	}
	wg.Wait()
	writeJSON(w, http.StatusOK, map[string]any{"results": results})
}

// playgroundPreset 是一份可复用的试跑配置：模板 + 变量 + 要跑（对比）的模型行。
type playgroundPreset struct {
	ID        string            `json:"id"`
	Name      string            `json:"name"`
	Prompt    string            `json:"prompt,omitempty"`
	Vars      map[string]string `json:"vars,omitempty"`
	Runs      []playgroundRunIn `json:"runs"`
	CreatedMS int64             `json:"created_ms"`
}

func newPlaygroundPresetID() string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return "pgp_" + hex.EncodeToString(b)
}

// playgroundPresets 读预设文档。没有控制面时返回空列表（GET 不能因此报错：
// 读页面不该因为实例没挂控制面而整块坏掉）。
func (s *Server) playgroundPresets(ctx context.Context) ([]playgroundPreset, error) {
	list := []playgroundPreset{}
	if s.ctl == nil {
		return list, nil
	}
	if _, err := s.ctl.GetJSONSetting(ctx, playgroundPresetsSettingKey, &list); err != nil {
		return nil, err
	}
	if list == nil {
		list = []playgroundPreset{}
	}
	// runs 在 JSON 里必须是数组：前端按 p.runs.map 画模型行，null 会直接报错
	for i := range list {
		if list[i].Runs == nil {
			list[i].Runs = []playgroundRunIn{}
		}
	}
	return list, nil
}

// handlePlaygroundPresets serves GET (list) and POST (save) on the same path.
//
//	GET  → {"presets":[…]}
//	POST → {"presets":[…]}；不带 id 新建，带 id 更新同名那一条
func (s *Server) handlePlaygroundPresets(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	if r.Method != http.MethodPost {
		list, err := s.playgroundPresets(ctx)
		if err != nil {
			writeErr(w, http.StatusInternalServerError, err.Error())
			return
		}
		writeJSON(w, http.StatusOK, map[string]any{"presets": list})
		return
	}
	if s.ctl == nil {
		writeErr(w, http.StatusServiceUnavailable,
			"预设需要控制面存储：当前实例没有控制面（control store），保存不了 Playground 配置")
		return
	}
	var in playgroundPreset
	if err := decodeJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, "invalid body: "+err.Error())
		return
	}
	name := strings.TrimSpace(in.Name)
	if name == "" {
		writeErr(w, http.StatusBadRequest, "预设名称不能为空")
		return
	}
	if utf8.RuneCountInString(name) > playgroundPresetNameMaxLen {
		writeErr(w, http.StatusBadRequest,
			fmt.Sprintf("预设名称最长 %d 个字符（当前 %d）", playgroundPresetNameMaxLen, utf8.RuneCountInString(name)))
		return
	}
	list, err := s.playgroundPresets(ctx)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	idx := -1
	if in.ID != "" {
		for i, cur := range list {
			if cur.ID == in.ID {
				idx = i
				break
			}
		}
		if idx < 0 {
			writeErr(w, http.StatusNotFound, "预设不存在："+in.ID)
			return
		}
	}
	// 重名只在「另一条」预设上才是冲突：带 id 改名成自己原来的名字不算
	for i, cur := range list {
		if i == idx {
			continue
		}
		if cur.Name == name {
			writeErr(w, http.StatusBadRequest, "预设名称已存在："+name)
			return
		}
	}
	in.Name = name
	if in.Runs == nil {
		in.Runs = []playgroundRunIn{}
	}
	if idx < 0 {
		if len(list) >= playgroundPresetsMax {
			writeErr(w, http.StatusBadRequest,
				fmt.Sprintf("最多保存 %d 个预设：请覆盖已有预设（带 id 更新）后再保存", playgroundPresetsMax))
			return
		}
		in.ID = newPlaygroundPresetID()
		in.CreatedMS = time.Now().UnixMilli()
		list = append(list, in)
	} else {
		// id / 创建时间是身份，不由请求体决定
		in.ID = list[idx].ID
		in.CreatedMS = list[idx].CreatedMS
		list[idx] = in
	}
	if err := s.ctl.SetJSONSetting(ctx, playgroundPresetsSettingKey, list); err != nil {
		writeErr(w, http.StatusInternalServerError, err.Error())
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"presets": list})
}
