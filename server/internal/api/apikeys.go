package api

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"sort"
	"strings"
	"time"
)

// API Key 管理（Langfuse 的 project API keys 等价物）：给写入/查询客户端发长期凭证。
// 存储走控制面 JSON setting（不建表、不改 schema），按数组保存：
//
//	obs_apikeys = [ {id,name,prefix,hash_prefix,hash,created_ms,created_by,last_used_ms}, ... ]
//
// 明文只在创建响应里出现一次：文档里只留 sha256（hash）和明文前 8 位（prefix），
// 列表只回 prefix + sha256 前 16 位（hash_prefix）——之后再读拿不回明文。
const settingAPIKeys = "obs_apikeys"

// apiKeyCap 是控制面文档的上限：密钥是长期凭证，几十个足够，无限追加只会让
// 每次读写都变大且没人清理。
const apiKeyCap = 100

type apiKey struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Prefix string `json:"prefix"`
	// HashPrefix 是 sha256(明文) 的前 16 位：页面用它核对“手上这把是不是列表里那把”。
	HashPrefix string `json:"hash_prefix"`
	Hash       string `json:"hash"`
	CreatedMs  int64  `json:"created_ms"`
	CreatedBy  string `json:"created_by"`
	// LastUsedMs 由请求鉴权路径回写；当前鉴权（auth.mode=none/apikey+bootstrap token）
	// 还不消费这份文档，所以新密钥是 0（页面显示“未使用”）。
	LastUsedMs int64 `json:"last_used_ms"`
}

// apiKeyView 是列表形状：显式不含 Hash，避免整份文档被顺手回显出去。
type apiKeyView struct {
	ID         string `json:"id"`
	Name       string `json:"name"`
	Prefix     string `json:"prefix"`
	HashPrefix string `json:"hash_prefix"`
	CreatedMs  int64  `json:"created_ms"`
	CreatedBy  string `json:"created_by"`
	LastUsedMs int64  `json:"last_used_ms"`
	Status     string `json:"status"`
}

func (k apiKey) view() apiKeyView {
	return apiKeyView{
		ID: k.ID, Name: k.Name, Prefix: k.Prefix, HashPrefix: k.HashPrefix,
		CreatedMs: k.CreatedMs, CreatedBy: k.CreatedBy, LastUsedMs: k.LastUsedMs,
		Status: "active",
	}
}

// GET    /api/v1/api-keys           列表（前缀 + sha256 前 16 位，永不含明文）
// POST   /api/v1/api-keys {name}    新建，明文只在这次响应里
// DELETE /api/v1/api-keys/{id}      删除
func (s *Server) handleAPIKeys(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	switch r.Method {
	case http.MethodGet:
		keys, err := s.loadAPIKeys(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		out := make([]apiKeyView, 0, len(keys))
		for _, k := range keys {
			out = append(out, k.view())
		}
		writeJSON(w, 200, map[string]any{"keys": out, "total": len(out)})
	case http.MethodPost:
		var body struct {
			Name string `json:"name"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		name := strings.TrimSpace(body.Name)
		if name == "" {
			writeErr(w, 400, "名称不能为空")
			return
		}
		if len([]rune(name)) > 64 {
			writeErr(w, 400, "名称最多 64 字")
			return
		}
		keys, err := s.loadAPIKeys(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if len(keys) >= apiKeyCap {
			writeErr(w, 400, fmt.Sprintf("密钥最多 %d 个：先删掉不用的", apiKeyCap))
			return
		}
		secret, err := newAPIKeySecret()
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		id, err := randomHex(6)
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		sum := sha256.Sum256([]byte(secret))
		k := apiKey{
			ID:         "ak_" + id,
			Name:       name,
			Prefix:     secret[:8],
			HashPrefix: hex.EncodeToString(sum[:])[:16],
			Hash:       hex.EncodeToString(sum[:]),
			CreatedMs:  time.Now().UnixMilli(),
			CreatedBy:  userOf(r).User,
		}
		keys = append(keys, k)
		if err := s.saveAPIKeys(r.Context(), keys); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		// secret 只在这一个响应体里：客户端没抄走就得删了重建。
		writeJSON(w, 200, map[string]any{"key": k.view(), "secret": secret})
	case http.MethodDelete:
		id := strings.TrimSpace(r.PathValue("id"))
		if id == "" {
			writeErr(w, 400, "id 不能为空")
			return
		}
		keys, err := s.loadAPIKeys(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		out := keys[:0]
		found := false
		for _, k := range keys {
			if k.ID == id {
				found = true
				continue
			}
			out = append(out, k)
		}
		if !found {
			writeErr(w, 404, "key not found")
			return
		}
		if err := s.saveAPIKeys(r.Context(), out); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"deleted": id})
	default:
		writeErr(w, 405, "method not allowed")
	}
}

// loadAPIKeys 读回文档并按创建时间倒序（新建的总在最上面，和页面一致）。
func (s *Server) loadAPIKeys(ctx context.Context) ([]apiKey, error) {
	var keys []apiKey
	if _, err := s.ctl.GetJSONSetting(ctx, settingAPIKeys, &keys); err != nil {
		return nil, err
	}
	sort.Slice(keys, func(i, j int) bool { return keys[i].CreatedMs > keys[j].CreatedMs })
	return keys, nil
}

func (s *Server) saveAPIKeys(ctx context.Context, keys []apiKey) error {
	if keys == nil {
		keys = []apiKey{}
	}
	return s.ctl.SetJSONSetting(ctx, settingAPIKeys, keys)
}

// newAPIKeySecret 生成 "obs_<48 hex>"：前缀短到能贴日志，长度够 192 位熵。
func newAPIKeySecret() (string, error) {
	b, err := randomHex(24)
	if err != nil {
		return "", err
	}
	return "obs_" + b, nil
}

// randomHex 是密钥与 id 的随机源。id 必须独立于密钥：拿密钥的片段当 id
// 等于把一部分明文写进列表。
func randomHex(n int) (string, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
