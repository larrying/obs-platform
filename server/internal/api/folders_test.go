package api

import (
	"encoding/json"
	"fmt"
	"net/http"
	"strings"
	"testing"

	"github.com/obsplatform/obs/server/internal/control"
)

// ---------------------------------------------------------------------------
// 文件夹（B3）：Prompt / 数据集两棵树
//
// 这一组断言的是三条硬规则：同级同名 400、只允许两层、删文件夹后条目回「未归类」。
// 另外点名 kind 的解析：kind 拼错应当 400 而不是默默当成 prompts。
// ---------------------------------------------------------------------------

// folderReq 打一次文件夹接口，返回状态码与原始回包。
func folderReq(t *testing.T, h http.HandlerFunc, method, target string, body any) (int, []byte) {
	t.Helper()
	raw := ""
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		raw = string(b)
	}
	rec := controlRequest(t, h, method, target, raw, nil)
	return rec.Code, rec.Body.Bytes()
}

func folderPost(t *testing.T, s *Server, kind string, folders []control.Folder) (int, []byte) {
	t.Helper()
	return folderReq(t, s.handleFolders, http.MethodPost, "/api/v1/folders",
		folderSaveReq{Kind: kind, Folders: folders})
}

func folderGet(t *testing.T, s *Server, kind string) (int, []byte) {
	t.Helper()
	return folderReq(t, s.handleFolders, http.MethodGet, "/api/v1/folders?kind="+kind, nil)
}

func folderAssign(t *testing.T, s *Server, kind string, assign map[string]string) (int, []byte) {
	t.Helper()
	return folderReq(t, s.handleFolderAssign, http.MethodPost, "/api/v1/folders/assign",
		folderAssignReq{Kind: kind, Assign: assign})
}

func decodeFolderState(t *testing.T, body []byte) folderState {
	t.Helper()
	var st folderState
	if err := json.Unmarshal(body, &st); err != nil {
		t.Fatalf("decode folder state %q: %v", string(body), err)
	}
	return st
}

// 同级同名是 400（不同级同名是允许的：父子可以叫同一个名字，那是两层的语义）。
func TestFoldersSameNameSameLevelRejected(t *testing.T) {
	s := newControlTestServer(t)

	code, body := folderPost(t, s, control.FolderKindPrompts, []control.Folder{
		{ID: "fd_a", Name: "客服"}, {ID: "fd_b", Name: "客服"},
	})
	if code != http.StatusBadRequest {
		t.Fatalf("top-level duplicate status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "同级已有同名文件夹") {
		t.Fatalf("error = %q, want 提到「同级已有同名文件夹」", msg)
	}

	code, body = folderPost(t, s, control.FolderKindPrompts, []control.Folder{
		{ID: "fd_p", Name: "客服"},
		{ID: "fd_c1", Name: "退款", ParentID: "fd_p"},
		{ID: "fd_c2", Name: "退款", ParentID: "fd_p"},
	})
	if code != http.StatusBadRequest {
		t.Fatalf("sibling duplicate status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "同级已有同名文件夹") {
		t.Fatalf("error = %q, want 提到「同级已有同名文件夹」", msg)
	}

	// 一级叫「退款」，二级也叫「退款」：两级不同层，允许。
	code, body = folderPost(t, s, control.FolderKindPrompts, []control.Folder{
		{ID: "fd_p", Name: "客服"},
		{ID: "fd_r", Name: "退款"},
		{ID: "fd_c", Name: "退款", ParentID: "fd_p"},
	})
	if code != http.StatusOK {
		t.Fatalf("cross-level same name status = %d, want 200（%s）", code, body)
	}
}

// 最多两层：孙子节点、父文件夹不存在、超过 100 个都要 400。
func TestFoldersTwoLevelLimit(t *testing.T) {
	s := newControlTestServer(t)

	code, body := folderPost(t, s, control.FolderKindDatasets, []control.Folder{
		{ID: "fd_l1", Name: "一级"},
		{ID: "fd_l2", Name: "二级", ParentID: "fd_l1"},
		{ID: "fd_l3", Name: "三级", ParentID: "fd_l2"},
	})
	if code != http.StatusBadRequest {
		t.Fatalf("third level status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "只支持两层文件夹") {
		t.Fatalf("error = %q, want 提到「只支持两层文件夹」", msg)
	}

	code, body = folderPost(t, s, control.FolderKindDatasets, []control.Folder{
		{ID: "fd_x", Name: "孤儿", ParentID: "fd_missing"},
	})
	if code != http.StatusBadRequest {
		t.Fatalf("missing parent status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "父文件夹不存在") {
		t.Fatalf("error = %q, want 提到「父文件夹不存在」", msg)
	}

	tooMany := make([]control.Folder, 0, control.FolderMaxPerKind+1)
	for i := 0; i <= control.FolderMaxPerKind; i++ {
		tooMany = append(tooMany, control.Folder{Name: fmt.Sprintf("f%d", i)})
	}
	code, body = folderPost(t, s, control.FolderKindDatasets, tooMany)
	if code != http.StatusBadRequest {
		t.Fatalf("over cap status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "每类最多 100 个文件夹") {
		t.Fatalf("error = %q, want 提到上限", msg)
	}
}

// 删除文件夹就是一次「不含它」的整份替换：它的条目回「未归类」，条目本身不动。
func TestFoldersDeleteClearsAssignment(t *testing.T) {
	s := newControlTestServer(t)

	code, body := folderPost(t, s, control.FolderKindPrompts, []control.Folder{
		{Name: "客服"}, {Name: "退款"},
	})
	if code != http.StatusOK {
		t.Fatalf("create status = %d, want 200（%s）", code, body)
	}
	st := decodeFolderState(t, body)
	if len(st.Folders) != 2 || st.Folders[0].ID == "" || st.Folders[1].ID == "" {
		t.Fatalf("folders = %#v, want 2 个带 id 的一级文件夹", st.Folders)
	}
	keep, drop := st.Folders[0], st.Folders[1]

	code, body = folderAssign(t, s, control.FolderKindPrompts, map[string]string{
		"support-billing": keep.ID,
		"support-refund":  drop.ID,
	})
	if code != http.StatusOK {
		t.Fatalf("assign status = %d, want 200（%s）", code, body)
	}
	if got := decodeFolderState(t, body).Assign; len(got) != 2 {
		t.Fatalf("assign = %#v, want 2 条归属", got)
	}

	// 删掉 drop（整份替换只留 keep）：它的条目必须回未归类，而不是指着一个消失的 id。
	code, body = folderPost(t, s, control.FolderKindPrompts, []control.Folder{keep})
	if code != http.StatusOK {
		t.Fatalf("delete status = %d, want 200（%s）", code, body)
	}
	after := decodeFolderState(t, body)
	if _, ok := after.Assign["support-refund"]; ok {
		t.Fatalf("assign = %#v, want support-refund 已清掉", after.Assign)
	}
	if after.Assign["support-billing"] != keep.ID {
		t.Fatalf("assign = %#v, want support-billing 仍指向 %s", after.Assign, keep.ID)
	}

	// 重新读一遍（不是回包自说自话）：落盘的归属也必须是清理过的。
	code, body = folderGet(t, s, control.FolderKindPrompts)
	if code != http.StatusOK {
		t.Fatalf("get status = %d, want 200（%s）", code, body)
	}
	reloaded := decodeFolderState(t, body)
	if len(reloaded.Folders) != 1 || reloaded.Folders[0].ID != keep.ID {
		t.Fatalf("folders = %#v, want 只剩 %s", reloaded.Folders, keep.ID)
	}
	if _, ok := reloaded.Assign["support-refund"]; ok {
		t.Fatalf("assign = %#v, want 落盘时也清掉 support-refund", reloaded.Assign)
	}

	// 数据集那一类是另一份文档：prompt 的归属不该出现在 datasets 里。
	code, body = folderGet(t, s, control.FolderKindDatasets)
	if code != http.StatusOK {
		t.Fatalf("datasets get status = %d, want 200（%s）", code, body)
	}
	if ds := decodeFolderState(t, body); len(ds.Folders) != 0 || len(ds.Assign) != 0 {
		t.Fatalf("datasets = %#v / %#v, want 空（两类文件夹互不影响）", ds.Folders, ds.Assign)
	}
}

// 归属指向不存在的文件夹是 400：那是前端拿旧树提交，默默丢掉会让用户以为归类生效了。
func TestFoldersAssignUnknownFolderRejected(t *testing.T) {
	s := newControlTestServer(t)

	code, body := folderAssign(t, s, control.FolderKindDatasets, map[string]string{"ds_1": "fd_deleted"})
	if code != http.StatusBadRequest {
		t.Fatalf("status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "文件夹不存在") {
		t.Fatalf("error = %q, want 提到「文件夹不存在」", msg)
	}

	// kind 拼错也要 400，不能默默当成 prompts。
	code, body = folderGet(t, s, "prompt")
	if code != http.StatusBadRequest {
		t.Fatalf("bad kind status = %d, want 400（%s）", code, body)
	}
	if msg := httpErrMsg(t, body); !strings.Contains(msg, "kind 只能是 prompts 或 datasets") {
		t.Fatalf("error = %q, want 提到 kind 取值", msg)
	}
}
