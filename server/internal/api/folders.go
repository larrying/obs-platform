package api

import (
	"net/http"
	"strings"

	"github.com/obsplatform/obs/server/internal/control"
)

// ---------------------------------------------------------------------------
// 文件夹（Prompt / 数据集）：左侧窄栏的两棵小树
//
//	GET  /api/v1/folders?kind=prompts|datasets  → {kind, folders, assign}
//	POST /api/v1/folders        {kind, folders:[…]}  整份替换（<=100、两层、同级同名 400）
//	POST /api/v1/folders/assign {kind, assign:{key:folderID}}  整份替换归属
//
// 删除文件夹就是一次「不含它」的整份替换：store 会把归属里指向已消失 id 的条目
// 清掉，条目本身回「未归类」——删文件夹不能连带删条目。
// ---------------------------------------------------------------------------

type folderSaveReq struct {
	Kind    string           `json:"kind"`
	Folders []control.Folder `json:"folders"`
}

type folderAssignReq struct {
	Kind   string            `json:"kind"`
	Assign map[string]string `json:"assign"`
}

// folderState 是 GET/POST 的统一回包：树和归属一起给，前端不必再补一次请求
// （两棵树都渲染，缺一边就得等第二次往返）。
type folderState struct {
	Kind    string            `json:"kind"`
	Folders []control.Folder  `json:"folders"`
	Assign  map[string]string `json:"assign"`
}

func normalizeFolderKind(kind string) (string, bool) {
	switch strings.TrimSpace(kind) {
	case control.FolderKindPrompts:
		return control.FolderKindPrompts, true
	case control.FolderKindDatasets:
		return control.FolderKindDatasets, true
	}
	return "", false
}

func (s *Server) folderState(r *http.Request, kind string) (folderState, error) {
	folders, err := s.ctl.ListFolders(r.Context(), kind)
	if err != nil {
		return folderState{}, err
	}
	assign, err := s.ctl.FolderAssignments(r.Context(), kind)
	if err != nil {
		return folderState{}, err
	}
	if folders == nil {
		folders = []control.Folder{}
	}
	return folderState{Kind: kind, Folders: folders, Assign: assign}, nil
}

func (s *Server) handleFolders(w http.ResponseWriter, r *http.Request) {
	if r.Method == http.MethodPost {
		if s.ctl == nil {
			writeErr(w, 503, "control plane unavailable")
			return
		}
		var req folderSaveReq
		if err := decodeJSON(r, &req); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		kind, ok := normalizeFolderKind(req.Kind)
		if !ok {
			writeErr(w, 400, "kind 只能是 prompts 或 datasets")
			return
		}
		if _, err := s.ctl.SaveFolders(r.Context(), kind, req.Folders); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		state, err := s.folderState(r, kind)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, state)
		return
	}
	kind, ok := normalizeFolderKind(r.URL.Query().Get("kind"))
	if !ok {
		writeErr(w, 400, "kind 只能是 prompts 或 datasets")
		return
	}
	if s.ctl == nil {
		writeJSON(w, 200, folderState{Kind: kind, Folders: []control.Folder{}, Assign: map[string]string{}})
		return
	}
	state, err := s.folderState(r, kind)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, state)
}

// handleFolderAssign 整份替换某一类的条目归属。分开一个端点是因为归属的键来自
// 「已存在的条目」而不是树本身：树变了不该顺手清掉用户刚做的归类。
func (s *Server) handleFolderAssign(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	var req folderAssignReq
	if err := decodeJSON(r, &req); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	kind, ok := normalizeFolderKind(req.Kind)
	if !ok {
		writeErr(w, 400, "kind 只能是 prompts 或 datasets")
		return
	}
	if _, err := s.ctl.SaveFolderAssignments(r.Context(), kind, req.Assign); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	state, err := s.folderState(r, kind)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	writeJSON(w, 200, state)
}
