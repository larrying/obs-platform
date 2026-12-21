// Package control is the control plane for user-authored objects (prompts,
// datasets, offline experiments). It lives in its own SQLite file so it works
// identically whether spans are stored in SQLite or Doris: the data plane
// and the control plane scale independently.
package control

import (
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"time"

	_ "modernc.org/sqlite"
)

type Prompt struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Version   string `json:"version"`
	Body      string `json:"body"`
	Model     string `json:"model"`
	Notes     string `json:"notes"`
	CreatedMs int64  `json:"created_ms"`
	CreatedBy string `json:"created_by"`
	// 发布能力：Labels 是「哪一版在线上」的指针（production / latest …），
	// Tags 是版本的自由标签，Config 是这版要跑的推理参数，CommitMessage 说明改了什么。
	// 这些字段不是版本正文，正文在 prompts 表（schema 冻结），发布信息存在 settings
	// 的 JSON 文档里，读取时按 name+version 拼回 Prompt。
	Labels        []string       `json:"labels,omitempty"`
	Tags          []string       `json:"tags,omitempty"`
	Config        map[string]any `json:"config,omitempty"`
	CommitMessage string         `json:"commit_message,omitempty"`
}

type Dataset struct {
	ID        string   `json:"id"`
	Name      string   `json:"name"`
	Query     string   `json:"query"`
	FromMs    int64    `json:"from_ms"`
	ToMs      int64    `json:"to_ms"`
	Size      int      `json:"size"`
	TraceIDs  []string `json:"trace_ids"`
	CreatedMs int64    `json:"created_ms"`
}

type Experiment struct {
	ID         string          `json:"id"`
	Name       string          `json:"name"`
	DatasetID  string          `json:"dataset_id"`
	Dataset    string          `json:"dataset"`
	PromptName string          `json:"prompt_name"`
	PromptVer  string          `json:"prompt_version"`
	Model      string          `json:"model"`
	Evaluators []string        `json:"evaluators"`
	Status     string          `json:"status"` // queued|running|done|failed
	Error      string          `json:"error"`
	Results    json.RawMessage `json:"results"`
	CreatedMs  int64           `json:"created_ms"`
	FinishedMs int64           `json:"finished_ms"`
}

// MarshalJSON 只改一件事：没绑定 prompt 版本时 prompt_name / prompt_version 输出
// null 而不是空字符串。实验是可选的「绑定到 Prompt 哪一版」，null 是“未绑定”的唯一
// 写法；空字符串会让调用方以为绑定了一个版本号叫 "" 的版本（页面也会分不清
// “未绑定”和“绑定名丢了”）。其余字段仍是默认编码，unmarshal 也不受影响。
func (e Experiment) MarshalJSON() ([]byte, error) {
	type alias Experiment // 去掉方法，避免递归调用本函数
	view := struct {
		alias
		PromptName *string `json:"prompt_name"`
		PromptVer  *string `json:"prompt_version"`
	}{alias: alias(e), PromptName: nullIfEmpty(e.PromptName), PromptVer: nullIfEmpty(e.PromptVer)}
	return json.Marshal(view)
}

func nullIfEmpty(v string) *string {
	if strings.TrimSpace(v) == "" {
		return nil
	}
	return &v
}

type Store struct{ db *sql.DB }

// Open creates the control DB next to the span DB.
func Open(path string) (*Store, error) {
	if path == "" {
		path = "data/control.db"
	}
	if dir := filepath.Dir(path); dir != "" {
		_ = os.MkdirAll(dir, 0o755)
	}
	db, err := sql.Open("sqlite", "file:"+path+"?_pragma=busy_timeout(5000)&_pragma=journal_mode(WAL)")
	if err != nil {
		return nil, err
	}
	db.SetMaxOpenConns(1)
	s := &Store{db: db}
	if err := s.initSchema(context.Background()); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) initSchema(ctx context.Context) error {
	_, err := s.db.ExecContext(ctx, `
CREATE TABLE IF NOT EXISTS prompts (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL, version TEXT NOT NULL, body TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '', notes TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL, created_by TEXT NOT NULL DEFAULT '',
  UNIQUE(name, version)
);
CREATE TABLE IF NOT EXISTS datasets (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL, query TEXT NOT NULL DEFAULT '',
  from_ms INTEGER NOT NULL, to_ms INTEGER NOT NULL,
  size INTEGER NOT NULL DEFAULT 0, trace_ids TEXT NOT NULL DEFAULT '[]',
  created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  k TEXT PRIMARY KEY, v TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS evaluator_configs (
  name TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 1, threshold REAL NOT NULL DEFAULT 0.7
);
CREATE TABLE IF NOT EXISTS dashboards (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
  widgets TEXT NOT NULL DEFAULT '[]', created_ms INTEGER NOT NULL, updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS dashboard_docs (
  uid TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  doc_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  created_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  updated_ms INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_dashboard_docs_updated
  ON dashboard_docs(updated_ms DESC);
CREATE TABLE IF NOT EXISTS dashboard_versions (
  dashboard_uid TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  tags_json TEXT NOT NULL DEFAULT '[]',
  doc_json TEXT NOT NULL,
  message TEXT NOT NULL DEFAULT '',
  created_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (dashboard_uid, version),
  FOREIGN KEY (dashboard_uid) REFERENCES dashboard_docs(uid) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_dashboard_versions_created
  ON dashboard_versions(dashboard_uid, version DESC);
CREATE TABLE IF NOT EXISTS dashboard_stars (
  dashboard_uid TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (dashboard_uid, user_id),
  FOREIGN KEY (dashboard_uid) REFERENCES dashboard_docs(uid) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_dashboard_stars_user
  ON dashboard_stars(user_id, created_ms DESC);
CREATE TABLE IF NOT EXISTS dashboard_component_links (
  dashboard_uid TEXT NOT NULL,
  kind TEXT NOT NULL,
  component TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT 'manual',
  role TEXT NOT NULL DEFAULT 'related',
  created_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (dashboard_uid, kind, component)
);
CREATE INDEX IF NOT EXISTS idx_dashboard_component_links_component
  ON dashboard_component_links(kind, component);
CREATE TABLE IF NOT EXISTS component_dashboard_defaults (
  kind TEXT NOT NULL,
  component TEXT NOT NULL,
  dashboard_uid TEXT NOT NULL,
  set_ms INTEGER NOT NULL,
  set_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (kind, component)
);
CREATE TABLE IF NOT EXISTS saved_views (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  source TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'private',
  query_payload_json TEXT NOT NULL,
  time_settings_json TEXT NOT NULL DEFAULT '{}',
  tags_json TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  created_ms INTEGER NOT NULL,
  created_by TEXT NOT NULL,
  updated_ms INTEGER NOT NULL,
  updated_by TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_saved_views_source_updated
  ON saved_views(source, updated_ms DESC);
CREATE INDEX IF NOT EXISTS idx_saved_views_owner_updated
  ON saved_views(created_by, updated_ms DESC);
CREATE TABLE IF NOT EXISTS saved_view_stars (
  saved_view_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY (saved_view_id, user_id),
  FOREIGN KEY (saved_view_id) REFERENCES saved_views(id) ON DELETE CASCADE
);
CREATE TABLE IF NOT EXISTS metric_overlays (
  source TEXT NOT NULL,
  metric TEXT NOT NULL,
  description TEXT,
  unit TEXT,
  alias TEXT,
  preferred_visualization TEXT,
  updated_ms INTEGER NOT NULL,
  updated_by TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (source, metric)
);
CREATE TABLE IF NOT EXISTS slos (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'metric',
  service TEXT NOT NULL DEFAULT '', query TEXT NOT NULL DEFAULT '',
  target REAL NOT NULL DEFAULT 99.9, window_days INTEGER NOT NULL DEFAULT 7,
  owner TEXT NOT NULL DEFAULT '', created_ms INTEGER NOT NULL, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS service_types (
  name TEXT PRIMARY KEY, type TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'observed',
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS namespaces (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, source TEXT NOT NULL DEFAULT 'auto',
  created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS service_namespaces (
  service TEXT PRIMARY KEY, namespace TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual',
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS annotation_items (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL DEFAULT 'default',
  queue TEXT NOT NULL, trace_id TEXT NOT NULL, service TEXT NOT NULL DEFAULT '',
  evaluator TEXT NOT NULL DEFAULT '', score REAL NOT NULL DEFAULT 0,
  reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'pending',
  created_ms INTEGER NOT NULL, decided_ms INTEGER NOT NULL DEFAULT 0,
  decided_by TEXT NOT NULL DEFAULT '', note TEXT NOT NULL DEFAULT '',
  UNIQUE(queue, trace_id)
);
CREATE TABLE IF NOT EXISTS experiments (
  id TEXT PRIMARY KEY, tenant TEXT NOT NULL DEFAULT 'default',
  name TEXT NOT NULL, dataset_id TEXT NOT NULL DEFAULT '',
  prompt_name TEXT NOT NULL DEFAULT '', prompt_version TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '', evaluators TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'queued', error TEXT NOT NULL DEFAULT '',
  results TEXT NOT NULL DEFAULT '', created_ms INTEGER NOT NULL,
  finished_ms INTEGER NOT NULL DEFAULT 0
);`)
	return err
}

func newID(prefix string) string {
	return fmt.Sprintf("%s_%d", prefix, time.Now().UnixNano())
}

// ---------- prompts ----------

// promptRelease 是一个版本的发布信息。它和正文分开存：正文在 prompts 表里，
// 而 prompts 表保持固定列，所以 labels/tags/config/commit_message
// 单个 JSON 文档存在 settings 里，读取时按 name+version 拼回 Prompt。
type promptRelease struct {
	Name          string         `json:"name"`
	Version       string         `json:"version"`
	Labels        []string       `json:"labels,omitempty"`
	Tags          []string       `json:"tags,omitempty"`
	Config        map[string]any `json:"config,omitempty"`
	CommitMessage string         `json:"commit_message,omitempty"`
}

// SettingPromptReleases 存全部版本的发布信息（一个 JSON 数组文档）。
const SettingPromptReleases = "prompt_releases"

// ErrPromptNotFound 表示 (name, version) 没有保存过正文。只切 label 时不能凭空造版本，
// 否则 label 会指向一个没有正文的版本。
var ErrPromptNotFound = errors.New("prompt 版本不存在")

func (s *Store) promptReleases(ctx context.Context) ([]promptRelease, error) {
	out := []promptRelease{}
	if _, err := s.GetJSONSetting(ctx, SettingPromptReleases, &out); err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Store) savePromptReleases(ctx context.Context, list []promptRelease) error {
	return s.SetJSONSetting(ctx, SettingPromptReleases, list)
}

// promptReleaseIndex 返回 (name, version) 在文档里的下标，没有就是 -1。
func promptReleaseIndex(list []promptRelease, name, version string) int {
	for i := range list {
		if list[i].Name == name && list[i].Version == version {
			return i
		}
	}
	return -1
}

// dedupeStrings 去掉空白、空项和重复项（保留首次出现的顺序）：labels/tags 是用户在
// 输入框里手敲的逗号列表，重复的 label 会让唯一性判断看起来生效其实没生效。
func dedupeStrings(in []string) []string {
	out := make([]string, 0, len(in))
	seen := make(map[string]bool, len(in))
	for _, v := range in {
		v = strings.TrimSpace(v)
		if v == "" || seen[v] {
			continue
		}
		seen[v] = true
		out = append(out, v)
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

func dropString(in []string, drop string) []string {
	out := make([]string, 0, len(in))
	for _, v := range in {
		if v != drop {
			out = append(out, v)
		}
	}
	if len(out) == 0 {
		return nil
	}
	return out
}

// applyPromptRelease 把这次的发布信息合并进文档并返回写好的那一条。
// nil 字段表示「这次没传」，保留旧值（新建时自然为空）；显式传空数组/空串才清空。
// labels 的唯一性也在这里维护：一个 label 在同一 prompt 下只能指向一个版本，
// 所以写入前先把这些 label 从同名的其它版本上摘掉，否则「production 是哪一版」
// 会有两个答案（前端会把两个版本都标成生产）。
func applyPromptRelease(list []promptRelease, p Prompt) ([]promptRelease, promptRelease) {
	idx := promptReleaseIndex(list, p.Name, p.Version)
	cur := promptRelease{Name: p.Name, Version: p.Version}
	if idx >= 0 {
		cur = list[idx]
	}
	if p.Labels != nil {
		cur.Labels = dedupeStrings(p.Labels)
	}
	if p.Tags != nil {
		cur.Tags = dedupeStrings(p.Tags)
	}
	if p.Config != nil {
		cur.Config = p.Config
	}
	if p.CommitMessage != "" {
		cur.CommitMessage = p.CommitMessage
	}
	for _, l := range cur.Labels {
		for i := range list {
			if list[i].Name == p.Name && list[i].Version != p.Version {
				list[i].Labels = dropString(list[i].Labels, l)
			}
		}
	}
	if idx >= 0 {
		list[idx] = cur
	} else {
		list = append(list, cur)
	}
	return list, cur
}

func (p *Prompt) applyRelease(rel promptRelease) {
	p.Labels, p.Tags, p.Config, p.CommitMessage = rel.Labels, rel.Tags, rel.Config, rel.CommitMessage
}

func (s *Store) SavePrompt(ctx context.Context, p Prompt, by string) (Prompt, error) {
	p.Name = strings.TrimSpace(p.Name)
	p.Version = strings.TrimSpace(p.Version)
	if p.Name == "" || p.Version == "" {
		return p, fmt.Errorf("name 和 version 必填")
	}
	if p.CreatedMs == 0 {
		p.CreatedMs = time.Now().UnixMilli()
	}
	if p.ID == "" {
		p.ID = newID("pr")
	}
	releases, err := s.promptReleases(ctx)
	if err != nil {
		return p, err
	}
	releases, rel := applyPromptRelease(releases, p)
	// 先落正文再改指针：正文写失败时宁可这次 label 没切成功，也不要 label 指向一个
	// 不存在的版本（那会让线上读到空正文）。
	if _, err := s.db.ExecContext(ctx, `INSERT INTO prompts (id, name, version, body, model, notes, created_ms, created_by)
		VALUES (?,?,?,?,?,?,?,?)
		ON CONFLICT(name, version) DO UPDATE SET body=excluded.body, model=excluded.model,
		notes=excluded.notes, created_ms=excluded.created_ms, created_by=excluded.created_by`,
		p.ID, p.Name, p.Version, p.Body, p.Model, p.Notes, p.CreatedMs, by); err != nil {
		return p, err
	}
	if err := s.savePromptReleases(ctx, releases); err != nil {
		return p, err
	}
	p.applyRelease(rel)
	return p, nil
}

// PromptVersion 读一个版本（正文 + 发布信息）。ErrPromptNotFound 表示这版没存过正文。
func (s *Store) PromptVersion(ctx context.Context, name, version string) (Prompt, error) {
	p := Prompt{}
	err := s.db.QueryRowContext(ctx, `SELECT id,name,version,body,model,notes,created_ms,created_by
		FROM prompts WHERE name=? AND version=?`, name, version).
		Scan(&p.ID, &p.Name, &p.Version, &p.Body, &p.Model, &p.Notes, &p.CreatedMs, &p.CreatedBy)
	if errors.Is(err, sql.ErrNoRows) {
		return Prompt{}, fmt.Errorf("%w: %s@%s", ErrPromptNotFound, name, version)
	}
	if err != nil {
		return Prompt{}, err
	}
	releases, err := s.promptReleases(ctx)
	if err != nil {
		return Prompt{}, err
	}
	if i := promptReleaseIndex(releases, p.Name, p.Version); i >= 0 {
		p.applyRelease(releases[i])
	}
	return p, nil
}

// SetPromptLabel 只切 label 指针，不新建版本：版本必须是已存在的正文版本。
// 返回值是切换后的版本（带上生效后的 labels），前端据此提示「vN 已成为 production」。
func (s *Store) SetPromptLabel(ctx context.Context, name, label, version string) (Prompt, error) {
	name, label, version = strings.TrimSpace(name), strings.TrimSpace(label), strings.TrimSpace(version)
	if name == "" || label == "" || version == "" {
		return Prompt{}, fmt.Errorf("name / version / label 必填")
	}
	p, err := s.PromptVersion(ctx, name, version)
	if err != nil {
		return Prompt{}, err
	}
	// 追加到这一版自己的 labels 上：同一个版本可以同时是 production 和 latest。
	p.Labels = append(append([]string{}, p.Labels...), label)
	return s.SavePrompt(ctx, p, p.CreatedBy)
}

func (s *Store) ListPrompts(ctx context.Context) ([]Prompt, error) {
	releases, err := s.promptReleases(ctx)
	if err != nil {
		return nil, err
	}
	byVersion := make(map[[2]string]promptRelease, len(releases))
	for _, rel := range releases {
		byVersion[[2]string{rel.Name, rel.Version}] = rel
	}
	rows, err := s.db.QueryContext(ctx, `SELECT id,name,version,body,model,notes,created_ms,created_by
		FROM prompts ORDER BY name, created_ms DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Prompt
	for rows.Next() {
		var p Prompt
		if err := rows.Scan(&p.ID, &p.Name, &p.Version, &p.Body, &p.Model, &p.Notes, &p.CreatedMs, &p.CreatedBy); err == nil {
			if rel, ok := byVersion[[2]string{p.Name, p.Version}]; ok {
				p.applyRelease(rel)
			}
			out = append(out, p)
		}
	}
	return out, rows.Err()
}

func (s *Store) DeletePrompt(ctx context.Context, name, version string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM prompts WHERE name=? AND version=?`, name, version); err != nil {
		return err
	}
	// 版本删了，发布信息也要删：留着的话 deleted 版本的 production label 仍然会解析到
	// 一个不存在的版本，线上读 prompt 就拿到空正文。
	releases, err := s.promptReleases(ctx)
	if err != nil {
		return err
	}
	idx := promptReleaseIndex(releases, name, version)
	if idx < 0 {
		return nil
	}
	return s.savePromptReleases(ctx, append(releases[:idx], releases[idx+1:]...))
}

// ---------- datasets ----------

func (s *Store) SaveDataset(ctx context.Context, d Dataset) (Dataset, error) {
	if strings.TrimSpace(d.Name) == "" {
		return d, fmt.Errorf("name 必填")
	}
	if d.ID == "" {
		d.ID = newID("ds")
	}
	if d.CreatedMs == 0 {
		d.CreatedMs = time.Now().UnixMilli()
	}
	ids, _ := json.Marshal(d.TraceIDs)
	d.Size = len(d.TraceIDs)
	_, err := s.db.ExecContext(ctx, `INSERT INTO datasets (id,name,query,from_ms,to_ms,size,trace_ids,created_ms)
		VALUES (?,?,?,?,?,?,?,?)`, d.ID, d.Name, d.Query, d.FromMs, d.ToMs, d.Size, string(ids), d.CreatedMs)
	return d, err
}

func (s *Store) ListDatasets(ctx context.Context) ([]Dataset, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id,name,query,from_ms,to_ms,size,trace_ids,created_ms
		FROM datasets ORDER BY created_ms DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Dataset
	for rows.Next() {
		var d Dataset
		var ids string
		if err := rows.Scan(&d.ID, &d.Name, &d.Query, &d.FromMs, &d.ToMs, &d.Size, &ids, &d.CreatedMs); err == nil {
			_ = json.Unmarshal([]byte(ids), &d.TraceIDs)
			out = append(out, d)
		}
	}
	return out, nil
}

func (s *Store) GetDataset(ctx context.Context, id string) (*Dataset, error) {
	var d Dataset
	var ids string
	err := s.db.QueryRowContext(ctx, `SELECT id,name,query,from_ms,to_ms,size,trace_ids,created_ms
		FROM datasets WHERE id=?`, id).Scan(&d.ID, &d.Name, &d.Query, &d.FromMs, &d.ToMs, &d.Size, &ids, &d.CreatedMs)
	if err != nil {
		return nil, err
	}
	_ = json.Unmarshal([]byte(ids), &d.TraceIDs)
	return &d, nil
}

func (s *Store) DeleteDataset(ctx context.Context, id string) error {
	if _, err := s.db.ExecContext(ctx, `DELETE FROM datasets WHERE id=?`, id); err != nil {
		return err
	}
	return s.DeleteSetting(ctx, datasetItemsKey(id))
}

// DatasetItem is one sample of a dataset. The control plane has no item table
// and its schema is frozen, so items live as one JSON document in the settings
// table, keyed by dataset id.
//
// 一条样本有两种来源：冻结的链路（SourceTraceID 非空，实验直接回放规则评估器）
// 和纯文本（CSV 导入，没有链路，要先用「跑一次」产出输出再评估）。
// DatasetItemRun is one immutable execution record kept on a dataset item
// (model replay of its input), newest first. Bounded to keep the JSON doc small.
type DatasetItemRun struct {
	TsMs      int64   `json:"ts_ms"`
	Output    string  `json:"output,omitempty"`
	Model     string  `json:"model,omitempty"`
	LatencyMs int64   `json:"latency_ms,omitempty"`
	CostUSD   float64 `json:"cost_usd,omitempty"`
}

type DatasetItem struct {
	ID       string `json:"id"`
	Input    string `json:"input"`
	Expected string `json:"expected"`
	// Version increments on content edits / status changes; RunHistory keeps the
	// last 20 model replay runs so dataset items have a reviewable history.
	Version       int               `json:"version,omitempty"`
	RunHistory    []DatasetItemRun  `json:"run_history,omitempty"`
	Metadata      map[string]string `json:"metadata,omitempty"`
	SourceTraceID string            `json:"source_trace_id,omitempty"`
	SourceSpanID  string            `json:"source_span_id,omitempty"`
	Status        string            `json:"status"` // active|archived
	CreatedMs     int64             `json:"created_ms"`
	// 纯文本条目「先跑模型再评估」的落点：输出/耗时/成本存回条目本身，
	// 否则重跑一次模型就为了看一眼输出。
	LastOutput  string  `json:"last_output,omitempty"`
	LastRunMs   int64   `json:"last_run_ms,omitempty"`
	LastCostUSD float64 `json:"last_cost_usd,omitempty"`
}

const (
	DatasetItemActive   = "active"
	DatasetItemArchived = "archived"
)

func datasetItemsKey(datasetID string) string { return "dataset_items:" + datasetID }

// normalize 补齐 P0-3 之前存下的旧条目（只有 input/expected）：没有 id 就没法
// PATCH/DELETE/run，没有 status 就没法软删。返回是否补过字段，调用方据此回写。
func (it *DatasetItem) normalize(nowMs int64) bool {
	changed := false
	if it.ID == "" {
		it.ID = newID("it")
		changed = true
	}
	if it.Status == "" {
		it.Status = DatasetItemActive
		changed = true
	}
	if it.Version == 0 {
		it.Version = 1
		changed = true
	}
	if it.CreatedMs == 0 {
		it.CreatedMs = nowMs
		changed = true
	}
	return changed
}

func (it DatasetItem) archived() bool { return it.Status == DatasetItemArchived }

// DatasetItems lists the items of one dataset, archived included so the drawer
// can show what was deleted. Old entries get id/status/created_ms filled in and
// written back once, so item ids stay stable across requests.
func (s *Store) DatasetItems(ctx context.Context, datasetID string) ([]DatasetItem, error) {
	out := []DatasetItem{}
	if _, err := s.GetJSONSetting(ctx, datasetItemsKey(datasetID), &out); err != nil {
		return nil, err
	}
	now := time.Now().UnixMilli()
	changed := false
	for i := range out {
		if out[i].normalize(now) {
			changed = true
		}
	}
	if changed {
		if err := s.SetJSONSetting(ctx, datasetItemsKey(datasetID), out); err != nil {
			return nil, err
		}
	}
	return out, nil
}

// DatasetItemByID resolves one item, archived included (the drawer shows it).
func (s *Store) DatasetItemByID(ctx context.Context, datasetID, itemID string) (*DatasetItem, error) {
	items, err := s.DatasetItems(ctx, datasetID)
	if err != nil {
		return nil, err
	}
	for i := range items {
		if items[i].ID == itemID {
			it := items[i]
			return &it, nil
		}
	}
	return nil, fmt.Errorf("条目 %s 不存在", itemID)
}

// AddDatasetItems appends items and keeps datasets.size in step with the number
// of active samples the UI shows.
func (s *Store) AddDatasetItems(ctx context.Context, datasetID string, items []DatasetItem) (int, error) {
	if len(items) == 0 {
		return 0, nil
	}
	cur, err := s.DatasetItems(ctx, datasetID)
	if err != nil {
		return 0, err
	}
	now := time.Now().UnixMilli()
	for i := range items {
		items[i].normalize(now)
	}
	if err := s.SetJSONSetting(ctx, datasetItemsKey(datasetID), append(cur, items...)); err != nil {
		return 0, err
	}
	if err := s.syncDatasetSize(ctx, datasetID); err != nil {
		return 0, err
	}
	return len(items), nil
}

// AddDatasetItem appends one item and returns it with the id/status/created_ms
// the store assigned, so the caller can hand the new sample straight back.
func (s *Store) AddDatasetItem(ctx context.Context, datasetID string, it DatasetItem) (DatasetItem, error) {
	it.normalize(time.Now().UnixMilli())
	_, err := s.AddDatasetItems(ctx, datasetID, []DatasetItem{it})
	return it, err
}

// SaveDatasetItem overwrites one item by id (PATCH and the run回写 both land
// here). It never inserts: a missing id is an error, not a new sample.
func (s *Store) SaveDatasetItem(ctx context.Context, datasetID string, it DatasetItem) (DatasetItem, error) {
	items, err := s.DatasetItems(ctx, datasetID)
	if err != nil {
		return it, err
	}
	it.normalize(time.Now().UnixMilli())
	found := false
	for i := range items {
		if items[i].ID == it.ID {
			items[i] = it
			found = true
			break
		}
	}
	if !found {
		return it, fmt.Errorf("条目 %s 不存在", it.ID)
	}
	if err := s.SetJSONSetting(ctx, datasetItemsKey(datasetID), items); err != nil {
		return it, err
	}
	return it, s.syncDatasetSize(ctx, datasetID)
}

// ArchiveDatasetItem soft-deletes an item: the row stays so a mistaken delete
// keeps its history, and archived items drop out of experiments and size.
func (s *Store) ArchiveDatasetItem(ctx context.Context, datasetID, itemID string) (DatasetItem, error) {
	it, err := s.DatasetItemByID(ctx, datasetID, itemID)
	if err != nil {
		return DatasetItem{}, err
	}
	it.Status = DatasetItemArchived
	if it.Version <= 0 {
		it.Version = 1
	}
	it.Version++ // archiving is a state change; bump version like PATCH does
	return s.SaveDatasetItem(ctx, datasetID, *it)
}

// syncDatasetSize keeps datasets.size equal to the active item count. A dataset
// with no item rows keeps its frozen trace count (datasets created from traces
// before P0-3 only have trace_ids).
func (s *Store) syncDatasetSize(ctx context.Context, datasetID string) error {
	items, err := s.DatasetItems(ctx, datasetID)
	if err != nil {
		return err
	}
	if len(items) == 0 {
		return nil
	}
	active := 0
	for _, it := range items {
		if !it.archived() {
			active++
		}
	}
	_, err = s.db.ExecContext(ctx, `UPDATE datasets SET size = ? WHERE id = ?`, active, datasetID)
	return err
}

// ---------- experiments ----------

func (s *Store) SaveExperiment(ctx context.Context, e Experiment) (Experiment, error) {
	if e.ID == "" {
		e.ID = newID("ex")
	}
	if e.CreatedMs == 0 {
		e.CreatedMs = time.Now().UnixMilli()
	}
	ev, _ := json.Marshal(e.Evaluators)
	res := ""
	if len(e.Results) > 0 {
		res = string(e.Results)
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO experiments
		(id,name,dataset_id,prompt_name,prompt_version,model,evaluators,status,error,results,created_ms,finished_ms)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET
		status=excluded.status, error=excluded.error, results=excluded.results, finished_ms=excluded.finished_ms`,
		e.ID, e.Name, e.DatasetID, e.PromptName, e.PromptVer, e.Model, string(ev),
		e.Status, e.Error, res, e.CreatedMs, e.FinishedMs)
	return e, err
}

func (s *Store) ListExperiments(ctx context.Context) ([]Experiment, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT e.id,e.name,e.dataset_id,COALESCE(d.name,''),
		e.prompt_name,e.prompt_version,e.model,e.evaluators,e.status,e.error,e.results,e.created_ms,e.finished_ms
		FROM experiments e LEFT JOIN datasets d ON d.id=e.dataset_id ORDER BY e.created_ms DESC LIMIT 100`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Experiment
	for rows.Next() {
		var e Experiment
		var ev, res string
		if err := rows.Scan(&e.ID, &e.Name, &e.DatasetID, &e.Dataset, &e.PromptName, &e.PromptVer,
			&e.Model, &ev, &e.Status, &e.Error, &res, &e.CreatedMs, &e.FinishedMs); err == nil {
			_ = json.Unmarshal([]byte(ev), &e.Evaluators)
			if res != "" {
				e.Results = json.RawMessage(res)
			}
			out = append(out, e)
		}
	}
	return out, nil
}

func (s *Store) GetExperiment(ctx context.Context, id string) (*Experiment, error) {
	list, err := s.ListExperiments(ctx)
	if err != nil {
		return nil, err
	}
	for i := range list {
		if list[i].ID == id {
			return &list[i], nil
		}
	}
	return nil, sql.ErrNoRows
}

// ---------- SLOs ----------

// SLO is a named objective: a service/query filter, a target and a window.
type SLO struct {
	ID         string  `json:"id"`
	Tenant     string  `json:"tenant"`
	Name       string  `json:"name"`
	Kind       string  `json:"kind"` // metric | monitor
	Service    string  `json:"service"`
	Query      string  `json:"query"`
	Target     float64 `json:"target"`
	WindowDays int     `json:"window_days"`
	Owner      string  `json:"owner"`
	CreatedMs  int64   `json:"created_ms"`
	Enabled    bool    `json:"enabled"`
}

func (s *Store) ListSLOs(ctx context.Context) ([]SLO, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, tenant, name, kind, service, query, target,
		window_days, owner, created_ms, enabled FROM slos ORDER BY created_ms DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []SLO{}
	for rows.Next() {
		var x SLO
		var en int
		if err := rows.Scan(&x.ID, &x.Tenant, &x.Name, &x.Kind, &x.Service, &x.Query, &x.Target,
			&x.WindowDays, &x.Owner, &x.CreatedMs, &en); err != nil {
			return nil, err
		}
		x.Enabled = en == 1
		out = append(out, x)
	}
	return out, rows.Err()
}

func (s *Store) SaveSLO(ctx context.Context, x SLO) (SLO, error) {
	if x.ID == "" {
		x.ID = newID("slo_")
	}
	if x.Kind == "" {
		x.Kind = "metric"
	}
	if x.WindowDays <= 0 {
		x.WindowDays = 7
	}
	if x.CreatedMs == 0 {
		x.CreatedMs = time.Now().UnixMilli()
	}
	en := 0
	if x.Enabled {
		en = 1
	}
	if x.Tenant == "" {
		x.Tenant = "default"
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO slos
		(id, tenant, name, kind, service, query, target, window_days, owner, created_ms, enabled)
		VALUES (?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, kind=excluded.kind,
		 service=excluded.service, query=excluded.query, target=excluded.target,
		 window_days=excluded.window_days, owner=excluded.owner, enabled=excluded.enabled`,
		x.ID, x.Tenant, x.Name, x.Kind, x.Service, x.Query, x.Target, x.WindowDays, x.Owner, x.CreatedMs, en)
	return x, err
}

func (s *Store) DeleteSLO(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM slos WHERE id = ?", id)
	return err
}

// ---------- dashboards ----------

// Dashboard is a saved grid of widgets. Widget data is resolved on the client
// from the same /series and /analytics endpoints the explorers use, so a
// dashboard can never show numbers that differ from the rest of the product.

// ---------- evaluator config ----------

// SaveEvaluatorConfig persists enable/threshold so a restart keeps the setup.
func (s *Store) SaveEvaluatorConfig(ctx context.Context, name string, enabled bool, threshold float64) error {
	en := 0
	if enabled {
		en = 1
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO evaluator_configs (name, enabled, threshold) VALUES (?,?,?)
		ON CONFLICT(name) DO UPDATE SET enabled=excluded.enabled, threshold=excluded.threshold`, name, en, threshold)
	return err
}

// EvaluatorConfigs loads persisted config as name → (enabled, threshold).
func (s *Store) EvaluatorConfigs(ctx context.Context) (map[string][2]float64, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT name, enabled, threshold FROM evaluator_configs`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string][2]float64{}
	for rows.Next() {
		var name string
		var en int
		var th float64
		if err := rows.Scan(&name, &en, &th); err != nil {
			return nil, err
		}
		out[name] = [2]float64{float64(en), th}
	}
	return out, rows.Err()
}

// ---------- settings (small JSON blobs, e.g. the alert webhook config) ----------

func (s *Store) SetSetting(ctx context.Context, key, value string) error {
	_, err := s.db.ExecContext(ctx, `INSERT INTO settings (k, v) VALUES (?,?)
		ON CONFLICT(k) DO UPDATE SET v=excluded.v`, key, value)
	return err
}

// DeleteSetting 删除一个不再需要的设置文档；不存在时视为成功（幂等）。
func (s *Store) DeleteSetting(ctx context.Context, key string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM settings WHERE k=?`, key)
	return err
}

func (s *Store) GetSetting(ctx context.Context, key string) (string, bool) {
	var v string
	if err := s.db.QueryRowContext(ctx, "SELECT v FROM settings WHERE k = ?", key).Scan(&v); err != nil {
		return "", false
	}
	return v, true
}

// Setting keys for the runtime-editable documents. They are JSON blobs in the
// settings table, so a UI edit needs no schema migration and lands in the same
// control file the rest of the configured objects already live in.
const (
	SettingPrices   = "prices"
	SettingAIConfig = "ai_config"
	SettingPIIRules = "pii_rules"
	// SettingEvaluatorScales 存评估器的评分类型（numeric / categorical / boolean）。
	// evaluator_configs 表没有 scale 列，不值得为单值改动表结构。
	SettingEvaluatorScales = "evaluator_scales"
	// SettingEvalTemplates 存 LLM-as-judge 的 prompt 模板数组。模板是用户编辑的
	// 文档（版本化、可删），不是关系数据：一个 JSON 文档比一张表更贴近它的生命周期。
	SettingEvalTemplates = "obs_eval_templates"
	// SettingEvaluatorOptions 存每条评估器的作业配置（template_id / filter /
	// sampling / delay_ms / time_scope / score_name）。同样是 provider 的冻结表放不下的字段。
	SettingEvaluatorOptions = "evaluator_options"
)

// GetJSONSetting decodes the document stored under key. ok is false when the
// key was never written, so callers can fall back to their own defaults instead
// of persisting an empty document.
func (s *Store) GetJSONSetting(ctx context.Context, key string, v any) (bool, error) {
	raw, ok := s.GetSetting(ctx, key)
	if !ok || strings.TrimSpace(raw) == "" {
		return false, nil
	}
	if err := json.Unmarshal([]byte(raw), v); err != nil {
		return false, fmt.Errorf("setting %s: %w", key, err)
	}
	return true, nil
}

// SetJSONSetting writes v as JSON. Replacing the document (not merging) keeps
// the running server and the stored value from drifting apart.
func (s *Store) SetJSONSetting(ctx context.Context, key string, v any) error {
	b, err := json.Marshal(v)
	if err != nil {
		return err
	}
	return s.SetSetting(ctx, key, string(b))
}

// ---------------------------------------------------------------------------
// 标注队列（Annotation Queues）
//
// 样本来自 LLM 链路（人工挑或低分自动入队），复核结论回写评估器。
// 之前前端整页是示例数据；这里给出最小可用后端：入队 / 列表 / 判定。
// ---------------------------------------------------------------------------

type AnnotationItem struct {
	ID        string  `json:"id"`
	Tenant    string  `json:"tenant"`
	Queue     string  `json:"queue"`
	TraceID   string  `json:"trace_id"`
	Service   string  `json:"service,omitempty"`
	Evaluator string  `json:"evaluator,omitempty"`
	Score     float64 `json:"score"`
	Reason    string  `json:"reason,omitempty"`
	Status    string  `json:"status"` // pending | pass | fail
	Assignee  string  `json:"assignee"`
	CreatedMs int64   `json:"created_ms"`
	DecidedMs int64   `json:"decided_ms"`
	DecidedBy string  `json:"decided_by,omitempty"`
	Note      string  `json:"note,omitempty"`
	// 领取锁：locked_until_ms 为 0 表示当前没人持有（过期锁按未锁算），
	// 否则是租约到期时刻，前端据此显示“剩余 N 分钟”。
	LockedBy      string `json:"locked_by,omitempty"`
	LockedAtMs    int64  `json:"locked_at,omitempty"`
	LockedUntilMs int64  `json:"locked_until_ms,omitempty"`
}

// SettingAnnotationAssignees 是标注样本 id → 复核人的映射：annotation_items 表
// 没有 assignee 列，而表结构已冻结，所以指派关系存在 settings 的 JSON 文档里。
const SettingAnnotationAssignees = "annotation_assignees"

func (s *Store) annotationAssignees(ctx context.Context) map[string]string {
	out := map[string]string{}
	_, _ = s.GetJSONSetting(ctx, SettingAnnotationAssignees, &out)
	return out
}

// AnnotationLock 是「某人此刻正在复核这条样本」的租约。同 SettingAnnotationAssignees
// 的理由：annotation_items 表没有锁列且表结构冻结，锁存 settings 的 JSON 文档。
type AnnotationLock struct {
	By   string `json:"by"`
	AtMs int64  `json:"at_ms"`
}

// SettingAnnotationLocks 存样本 id → 锁。
const SettingAnnotationLocks = "annotation_locks"

// AnnotationLockTTL 是租约时长：到期还没判定，样本回到“可领取”。没有过期时间
// 的话，关掉页面的人会永久占住一条样本，队列就再也走不下去了。
const AnnotationLockTTL = 5 * time.Minute

func (s *Store) annotationLocks(ctx context.Context) map[string]AnnotationLock {
	out := map[string]AnnotationLock{}
	_, _ = s.GetJSONSetting(ctx, SettingAnnotationLocks, &out)
	return out
}

func (s *Store) saveAnnotationLocks(ctx context.Context, m map[string]AnnotationLock) error {
	if m == nil {
		m = map[string]AnnotationLock{}
	}
	return s.SetJSONSetting(ctx, SettingAnnotationLocks, m)
}

// applyAnnotationLock 把仍然有效的锁写进样本。过期锁是“没人持有”，不能显示成
// 别人还锁着 —— 否则复核人以为要等，实际这条早就可领取了。
func applyAnnotationLock(it *AnnotationItem, locks map[string]AnnotationLock, nowMs int64) {
	lk, ok := locks[it.ID]
	if !ok {
		return
	}
	until := lk.AtMs + AnnotationLockTTL.Milliseconds()
	if nowMs >= until {
		return
	}
	it.LockedBy, it.LockedAtMs, it.LockedUntilMs = lk.By, lk.AtMs, until
}

func (s *Store) getAnnotation(ctx context.Context, id string) (AnnotationItem, error) {
	var it AnnotationItem
	err := s.db.QueryRowContext(ctx, `SELECT id, tenant, queue, trace_id, service, evaluator, score, reason, status,
		created_ms, decided_ms, decided_by, note FROM annotation_items WHERE id=?`, id).Scan(
		&it.ID, &it.Tenant, &it.Queue, &it.TraceID, &it.Service, &it.Evaluator, &it.Score, &it.Reason,
		&it.Status, &it.CreatedMs, &it.DecidedMs, &it.DecidedBy, &it.Note)
	if err != nil {
		return it, err
	}
	it.Assignee = s.annotationAssignees(ctx)[id]
	applyAnnotationLock(&it, s.annotationLocks(ctx), time.Now().UnixMilli())
	return it, nil
}

// HasAnnotation reports whether (queue, trace_id) is already queued, so a batch
// enqueue skips it instead of resetting an already reviewed sample to pending.
func (s *Store) HasAnnotation(ctx context.Context, queue, traceID string) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx, `SELECT COUNT(*) FROM annotation_items WHERE queue=? AND trace_id=?`, queue, traceID).Scan(&n)
	return n > 0, err
}

// AssignAnnotation sets (or clears, when assignee is empty) the reviewer of one
// item and returns the updated row.
func (s *Store) AssignAnnotation(ctx context.Context, id, assignee string) (AnnotationItem, error) {
	if _, err := s.getAnnotation(ctx, id); err != nil {
		return AnnotationItem{}, fmt.Errorf("标注样本不存在：%s", id)
	}
	m := s.annotationAssignees(ctx)
	if assignee = strings.TrimSpace(assignee); assignee == "" {
		delete(m, id)
	} else {
		m[id] = assignee
	}
	if err := s.SetJSONSetting(ctx, SettingAnnotationAssignees, m); err != nil {
		return AnnotationItem{}, err
	}
	return s.getAnnotation(ctx, id)
}

func (s *Store) EnqueueAnnotation(ctx context.Context, it AnnotationItem, by string) (AnnotationItem, error) {
	if strings.TrimSpace(it.Queue) == "" || strings.TrimSpace(it.TraceID) == "" {
		return it, fmt.Errorf("queue 与 trace_id 必填")
	}
	if it.Status == "" {
		it.Status = "pending"
	}
	if it.CreatedMs == 0 {
		it.CreatedMs = time.Now().UnixMilli()
	}
	if it.ID == "" {
		it.ID = newID("an")
	}
	if it.Tenant == "" {
		it.Tenant = "default"
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO annotation_items
		(id, tenant, queue, trace_id, service, evaluator, score, reason, status, created_ms, decided_ms, decided_by, note)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
		ON CONFLICT(queue, trace_id) DO UPDATE SET
		  score=excluded.score, reason=excluded.reason, status='pending',
		  created_ms=excluded.created_ms, decided_ms=0, decided_by='', note=''`,
		it.ID, it.Tenant, it.Queue, it.TraceID, it.Service, it.Evaluator, it.Score, it.Reason,
		it.Status, it.CreatedMs, it.DecidedMs, by, it.Note)
	return it, err
}

func (s *Store) ListAnnotations(ctx context.Context, queue, status string) ([]AnnotationItem, error) {
	q := `SELECT id, tenant, queue, trace_id, service, evaluator, score, reason, status,
		created_ms, decided_ms, decided_by, note FROM annotation_items WHERE 1=1`
	args := []any{}
	if queue != "" {
		q += " AND queue = ?"
		args = append(args, queue)
	}
	if status != "" && status != "all" {
		q += " AND status = ?"
		args = append(args, status)
	}
	q += " ORDER BY created_ms DESC LIMIT 500"
	// 先取指派映射再开 rows：控制面只有 1 个连接，rows 未关时再查会互相等死。
	assignees := s.annotationAssignees(ctx)
	locks := s.annotationLocks(ctx)
	nowMs := time.Now().UnixMilli()
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AnnotationItem{}
	for rows.Next() {
		var it AnnotationItem
		if err := rows.Scan(&it.ID, &it.Tenant, &it.Queue, &it.TraceID, &it.Service, &it.Evaluator,
			&it.Score, &it.Reason, &it.Status, &it.CreatedMs, &it.DecidedMs, &it.DecidedBy, &it.Note); err != nil {
			return nil, err
		}
		it.Assignee = assignees[it.ID]
		applyAnnotationLock(&it, locks, nowMs)
		out = append(out, it)
	}
	return out, rows.Err()
}

// ListAnnotationsAfter 是游标翻页：返回 afterID 之后 limit 条（顺序与列表一致，
// created_ms 倒序），只读不锁 —— 浏览不该把样本锁给浏览者。
func (s *Store) ListAnnotationsAfter(ctx context.Context, queue, afterID string, limit int) ([]AnnotationItem, error) {
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	var createdAt int64
	if err := s.db.QueryRowContext(ctx, `SELECT created_ms FROM annotation_items WHERE id = ?`, afterID).Scan(&createdAt); err != nil {
		if err == sql.ErrNoRows {
			return nil, fmt.Errorf("游标不存在：%s", afterID)
		}
		return nil, err
	}
	q := `SELECT id, tenant, queue, trace_id, service, evaluator, score, reason, status,
		created_ms, decided_ms, decided_by, note FROM annotation_items
		WHERE (created_ms < ? OR (created_ms = ? AND id < ?))`
	args := []any{createdAt, createdAt, afterID}
	if queue != "" {
		q += " AND queue = ?"
		args = append(args, queue)
	}
	q += " ORDER BY created_ms DESC, id DESC LIMIT ?"
	args = append(args, limit)
	// 与 ListAnnotations 同样先取映射/锁再开 rows（控制面只有 1 个连接）。
	assignees := s.annotationAssignees(ctx)
	locks := s.annotationLocks(ctx)
	nowMs := time.Now().UnixMilli()
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []AnnotationItem{}
	for rows.Next() {
		var it AnnotationItem
		if err := rows.Scan(&it.ID, &it.Tenant, &it.Queue, &it.TraceID, &it.Service, &it.Evaluator,
			&it.Score, &it.Reason, &it.Status, &it.CreatedMs, &it.DecidedMs, &it.DecidedBy, &it.Note); err != nil {
			return nil, err
		}
		it.Assignee = assignees[it.ID]
		applyAnnotationLock(&it, locks, nowMs)
		out = append(out, it)
	}
	return out, rows.Err()
}

// NextAnnotation 领取下一条待复核样本并加锁：只发「当前没人持有」的样本，
// 按 created_ms 升序（先进先出）。自己已经领取的也跳过——那一条还在你屏幕上，
// 重复发给同一个人只会让「下一条」原地打转；过期后自然会回到可领取。
// ok=false 表示队列里暂时没有可领取的样本。
func (s *Store) NextAnnotation(ctx context.Context, queue, by string) (AnnotationItem, bool, error) {
	by = strings.TrimSpace(by)
	if by == "" {
		return AnnotationItem{}, false, fmt.Errorf("领取人不能为空")
	}
	nowMs := time.Now().UnixMilli()
	ttlMs := AnnotationLockTTL.Milliseconds()
	locks := s.annotationLocks(ctx)
	q := `SELECT id, tenant, queue, trace_id, service, evaluator, score, reason, status,
		created_ms, decided_ms, decided_by, note FROM annotation_items WHERE status = 'pending'`
	args := []any{}
	if queue != "" {
		q += " AND queue = ?"
		args = append(args, queue)
	}
	q += " ORDER BY created_ms ASC, id ASC LIMIT 200"
	assignees := s.annotationAssignees(ctx)
	rows, err := s.db.QueryContext(ctx, q, args...)
	if err != nil {
		return AnnotationItem{}, false, err
	}
	var picked *AnnotationItem
	for rows.Next() {
		var it AnnotationItem
		if err := rows.Scan(&it.ID, &it.Tenant, &it.Queue, &it.TraceID, &it.Service, &it.Evaluator,
			&it.Score, &it.Reason, &it.Status, &it.CreatedMs, &it.DecidedMs, &it.DecidedBy, &it.Note); err != nil {
			rows.Close()
			return AnnotationItem{}, false, err
		}
		if picked != nil {
			continue
		}
		if lk, ok := locks[it.ID]; ok && nowMs-lk.AtMs < ttlMs {
			continue // 已经有有效租约（自己的或别人的），5 分钟内不会再发出去
		}
		it.Assignee = assignees[it.ID]
		picked = &it
	}
	if err := rows.Err(); err != nil {
		rows.Close()
		return AnnotationItem{}, false, err
	}
	rows.Close() // 先关结果集再写锁：控制面只有 1 个连接
	if picked == nil {
		return AnnotationItem{}, false, nil
	}
	// 顺手清掉过期锁，锁文档不会无限增长。
	next := make(map[string]AnnotationLock, len(locks)+1)
	for id, lk := range locks {
		if nowMs-lk.AtMs < ttlMs {
			next[id] = lk
		}
	}
	next[picked.ID] = AnnotationLock{By: by, AtMs: nowMs}
	if err := s.saveAnnotationLocks(ctx, next); err != nil {
		return AnnotationItem{}, false, err
	}
	applyAnnotationLock(picked, next, nowMs)
	return *picked, true, nil
}

// UnlockAnnotation 释放一条样本的锁（判定完成或主动放弃时调用）。
func (s *Store) UnlockAnnotation(ctx context.Context, id string) error {
	locks := s.annotationLocks(ctx)
	if _, ok := locks[id]; !ok {
		return nil
	}
	delete(locks, id)
	return s.saveAnnotationLocks(ctx, locks)
}

func (s *Store) DecideAnnotation(ctx context.Context, id, decision, note, by string) (AnnotationItem, error) {
	if decision != "pass" && decision != "fail" && decision != "pending" {
		return AnnotationItem{}, fmt.Errorf("decision 只能是 pass / fail / pending")
	}
	now := time.Now().UnixMilli()
	if _, err := s.db.ExecContext(ctx, `UPDATE annotation_items SET status=?, note=?, decided_ms=?, decided_by=? WHERE id=?`,
		decision, note, now, by, id); err != nil {
		return AnnotationItem{}, err
	}
	// 判定完就释放锁：这条已经有结论，不该继续显示“某人正在复核”。
	if err := s.UnlockAnnotation(ctx, id); err != nil {
		return AnnotationItem{}, err
	}
	return s.getAnnotation(ctx, id)
}

// ---------------------------------------------------------------------------
// 服务类型（LLM 应用 / 普通服务）
//
// 之前分类靠"当前窗口内是否有 model 调用"现算，切窗口会在两个菜单间跳。
// 这里把结论落库：一旦观测到某服务调用过模型，就保持 llm，直到人工改回。
// ---------------------------------------------------------------------------

type ServiceType struct {
	Name      string `json:"name"`
	Type      string `json:"type"`   // llm | standard
	Source    string `json:"source"` // observed | manual
	UpdatedMs int64  `json:"updated_ms"`
}

func (s *Store) ListServiceTypes(ctx context.Context) ([]ServiceType, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT name, type, source, updated_ms FROM service_types ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ServiceType{}
	for rows.Next() {
		var t ServiceType
		if err := rows.Scan(&t.Name, &t.Type, &t.Source, &t.UpdatedMs); err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, rows.Err()
}

// UpsertServiceType 写类型；source=observed 不会覆盖人工设置。
func (s *Store) UpsertServiceType(ctx context.Context, name, typ, source string, force bool) error {
	if name == "" {
		return fmt.Errorf("name 必填")
	}
	now := time.Now().UnixMilli()
	if !force {
		var cur string
		_ = s.db.QueryRowContext(ctx, `SELECT source FROM service_types WHERE name = ?`, name).Scan(&cur)
		if cur == "manual" {
			return nil
		}
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO service_types (name, type, source, updated_ms)
		VALUES (?,?,?,?)
		ON CONFLICT(name) DO UPDATE SET type=excluded.type, source=excluded.source, updated_ms=excluded.updated_ms`,
		name, typ, source, now)
	return err
}

// ---------------------------------------------------------------------------
// service → namespace 映射：给「不改造埋点」的老服务补命名空间维度。
// 摄入侧只读快照（10s 缓存），写侧走 API，支持 JSON 导入导出。
// ---------------------------------------------------------------------------

// ServiceNamespace 是一条映射。
type ServiceNamespace struct {
	Service   string `json:"service"`
	Namespace string `json:"namespace"`
	Source    string `json:"source"` // manual | imported
	UpdatedMs int64  `json:"updated_ms"`
}

func (s *Store) ListServiceNamespaces(ctx context.Context) ([]ServiceNamespace, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT service, namespace, source, updated_ms FROM service_namespaces ORDER BY namespace, service`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ServiceNamespace{}
	for rows.Next() {
		var r ServiceNamespace
		if err := rows.Scan(&r.Service, &r.Namespace, &r.Source, &r.UpdatedMs); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// Map 返回 service → namespace 的只读快照（摄入热路径用）。
func (s *Store) ServiceNamespaceMap(ctx context.Context) (map[string]string, error) {
	list, err := s.ListServiceNamespaces(ctx)
	if err != nil {
		return nil, err
	}
	m := make(map[string]string, len(list))
	for _, r := range list {
		if r.Service != "" && r.Namespace != "" {
			m[r.Service] = r.Namespace
		}
	}
	return m, nil
}

func (s *Store) UpsertServiceNamespace(ctx context.Context, service, namespace, source string) error {
	if service == "" || namespace == "" {
		return fmt.Errorf("service 与 namespace 都必填")
	}
	if source == "" {
		source = "manual"
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO service_namespaces (service, namespace, source, updated_ms)
		VALUES (?,?,?,?)
		ON CONFLICT(service) DO UPDATE SET namespace=excluded.namespace, source=excluded.source, updated_ms=excluded.updated_ms`,
		service, namespace, source, time.Now().UnixMilli())
	return err
}

func (s *Store) DeleteServiceNamespace(ctx context.Context, service string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM service_namespaces WHERE service = ?`, service)
	return err
}

// ---------------------------------------------------------------------------
// 命名空间注册表：查询/链接里只用 id（ASCII），界面显示中文 name。
// ---------------------------------------------------------------------------

type Namespace struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Source    string `json:"source"`
	CreatedMs int64  `json:"created_ms"`
}

// NamespaceID 由命名空间名派生一个稳定、URL 安全的 id（同一名字永远同一个 id）。
// 中文名没法直接做 slug，所以用短哈希；展示名仍在 namespaces.name 里。
func NamespaceID(name string) string {
	sum := sha1.Sum([]byte(name))
	return "ns_" + hex.EncodeToString(sum[:])[:10]
}

func (s *Store) ListNamespaces(ctx context.Context) ([]Namespace, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, source, created_ms FROM namespaces ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Namespace{}
	for rows.Next() {
		var x Namespace
		if err := rows.Scan(&x.ID, &x.Name, &x.Source, &x.CreatedMs); err == nil {
			out = append(out, x)
		}
	}
	return out, rows.Err()
}

// EnsureNamespace 按名字登记命名空间并返回 id（已存在则直接返回）。
func (s *Store) EnsureNamespace(ctx context.Context, name, source string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", fmt.Errorf("命名空间名不能为空")
	}
	if source == "" {
		source = "auto"
	}
	var id string
	_ = s.db.QueryRowContext(ctx, `SELECT id FROM namespaces WHERE name = ?`, name).Scan(&id)
	if id != "" {
		return id, nil
	}
	id = NamespaceID(name)
	_, err := s.db.ExecContext(ctx, `INSERT INTO namespaces (id, name, source, created_ms)
		VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING`, id, name, source, time.Now().UnixMilli())
	return id, err
}

// NamespaceIDMap 返回 name → id（摄入热路径用，带缓存由调用方负责）。
func (s *Store) NamespaceIDMap(ctx context.Context) (map[string]string, error) {
	list, err := s.ListNamespaces(ctx)
	if err != nil {
		return nil, err
	}
	m := make(map[string]string, len(list))
	for _, x := range list {
		m[x.Name] = x.ID
	}
	return m, nil
}

// SystemNameMap 返回 id → name（API 输出与 UI 展示用）。
func (s *Store) SystemNameMap(ctx context.Context) (map[string]string, error) {
	list, err := s.ListNamespaces(ctx)
	if err != nil {
		return nil, err
	}
	m := make(map[string]string, len(list))
	for _, x := range list {
		m[x.ID] = x.Name
	}
	return m, nil
}

// ---------------------------------------------------------------------------
// 文件夹（Prompt / 数据集，两层树）
//
// 归属不落在 prompts / datasets 表上（表结构冻结），而是分成两份 settings 文档：
// 文件夹本身（obs_folders）与「条目 → 文件夹」的映射（obs_folder_items）。
// 两份文档都是整份替换：树是小对象，局部 patch 只会让前后端各自记半边状态。
// ---------------------------------------------------------------------------

// Folder 是 Prompt / 数据集窄栏里的一级或二级文件夹。ParentID 为空即一级。
type Folder struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	ParentID string `json:"parent_id,omitempty"`
}

const (
	FolderKindPrompts  = "prompts"
	FolderKindDatasets = "datasets"
	// FolderMaxPerKind 是一类文件夹的上限：两层树 + 100 个已经够整理，
	// 再多就是又一个没有搜索的列表了。
	FolderMaxPerKind = 100
)

// SettingFolders 存两类文件夹的树：{"prompts":[Folder…],"datasets":[Folder…]}。
const SettingFolders = "obs_folders"

// SettingFolderItems 存条目归属：{"prompts":{promptName:folderID},
// "datasets":{datasetID:folderID}}。prompt 用名称做键（同一 prompt 的所有版本同属
// 一个文件夹），dataset 用 id 做键（名称允许重名）。
const SettingFolderItems = "obs_folder_items"

type folderDoc struct {
	Prompts  []Folder `json:"prompts"`
	Datasets []Folder `json:"datasets"`
}

func (d *folderDoc) list(kind string) []Folder {
	if kind == FolderKindDatasets {
		return d.Datasets
	}
	return d.Prompts
}

func (d *folderDoc) set(kind string, list []Folder) {
	if kind == FolderKindDatasets {
		d.Datasets = list
		return
	}
	d.Prompts = list
}

type folderItemDoc struct {
	Prompts  map[string]string `json:"prompts"`
	Datasets map[string]string `json:"datasets"`
}

func (d *folderItemDoc) get(kind string) map[string]string {
	if kind == FolderKindDatasets {
		if d.Datasets == nil {
			d.Datasets = map[string]string{}
		}
		return d.Datasets
	}
	if d.Prompts == nil {
		d.Prompts = map[string]string{}
	}
	return d.Prompts
}

func (d *folderItemDoc) set(kind string, m map[string]string) {
	if m == nil {
		m = map[string]string{}
	}
	if kind == FolderKindDatasets {
		d.Datasets = m
		return
	}
	d.Prompts = m
}

func validFolderKind(kind string) bool {
	return kind == FolderKindPrompts || kind == FolderKindDatasets
}

func (s *Store) foldersDoc(ctx context.Context) (folderDoc, error) {
	doc := folderDoc{Prompts: []Folder{}, Datasets: []Folder{}}
	_, err := s.GetJSONSetting(ctx, SettingFolders, &doc)
	if doc.Prompts == nil {
		doc.Prompts = []Folder{}
	}
	if doc.Datasets == nil {
		doc.Datasets = []Folder{}
	}
	return doc, err
}

func (s *Store) folderItemsDoc(ctx context.Context) folderItemDoc {
	doc := folderItemDoc{}
	_, _ = s.GetJSONSetting(ctx, SettingFolderItems, &doc)
	return doc
}

// ListFolders 返回某一类文件夹（顺序就是保存时的顺序：一级后面紧跟它的二级）。
func (s *Store) ListFolders(ctx context.Context, kind string) ([]Folder, error) {
	if !validFolderKind(kind) {
		return nil, fmt.Errorf("kind 只能是 %s 或 %s", FolderKindPrompts, FolderKindDatasets)
	}
	doc, err := s.foldersDoc(ctx)
	if err != nil {
		return nil, err
	}
	return doc.list(kind), nil
}

// SaveFolders 整份替换某一类文件夹，并把已经不在树里的归属清掉：
// 删掉文件夹后条目要回到「未归类」，而不是指向一个不存在的 id（那种条目在任何
// 节点下都不显示，等于凭空消失）。
func (s *Store) SaveFolders(ctx context.Context, kind string, in []Folder) ([]Folder, error) {
	if !validFolderKind(kind) {
		return nil, fmt.Errorf("kind 只能是 %s 或 %s", FolderKindPrompts, FolderKindDatasets)
	}
	list, err := normalizeFolders(in)
	if err != nil {
		return nil, err
	}
	doc, err := s.foldersDoc(ctx)
	if err != nil {
		return nil, err
	}
	doc.set(kind, list)
	if err := s.SetJSONSetting(ctx, SettingFolders, doc); err != nil {
		return nil, err
	}
	items := s.folderItemsDoc(ctx)
	assign := items.get(kind)
	kept := make(map[string]string, len(assign))
	for key, folderID := range assign {
		if folderKnown(list, folderID) {
			kept[key] = folderID
		}
	}
	items.set(kind, kept)
	if err := s.SetJSONSetting(ctx, SettingFolderItems, items); err != nil {
		return nil, err
	}
	return list, nil
}

// normalizeFolders 补 id、修空白、查重，并强制两层：父文件夹必须是一级文件夹。
// 报错文案直接给用户看（API 把它们当 400）。
func normalizeFolders(in []Folder) ([]Folder, error) {
	if len(in) > FolderMaxPerKind {
		return nil, fmt.Errorf("每类最多 %d 个文件夹", FolderMaxPerKind)
	}
	out := make([]Folder, len(in))
	used := make(map[string]bool, len(in))
	now := time.Now().UnixMilli()
	seq := 0
	for i, f := range in {
		f.Name = strings.TrimSpace(f.Name)
		f.ParentID = strings.TrimSpace(f.ParentID)
		if f.Name == "" {
			return nil, fmt.Errorf("文件夹名不能为空")
		}
		if f.ID == "" {
			for {
				seq++
				f.ID = fmt.Sprintf("fd_%d_%d", now, seq)
				if !used[f.ID] {
					break
				}
			}
		}
		if used[f.ID] {
			return nil, fmt.Errorf("文件夹 id 重复：%s", f.ID)
		}
		used[f.ID] = true
		out[i] = f
	}
	top := make(map[string]bool, len(out))
	for _, f := range out {
		if f.ParentID == "" {
			top[f.ID] = true
		}
	}
	byID := make(map[string]Folder, len(out))
	for _, f := range out {
		byID[f.ID] = f
	}
	for _, f := range out {
		if f.ParentID != "" {
			parent, ok := byID[f.ParentID]
			if !ok {
				return nil, fmt.Errorf("父文件夹不存在：%s", f.ParentID)
			}
			if !top[parent.ID] {
				return nil, fmt.Errorf("只支持两层文件夹：%s 的父文件夹已是二级", f.Name)
			}
		}
	}
	seen := make(map[string]bool, len(out))
	for _, f := range out {
		key := f.ParentID + "\x00" + f.Name
		if seen[key] {
			return nil, fmt.Errorf("同级已有同名文件夹：%s", f.Name)
		}
		seen[key] = true
	}
	return out, nil
}

func folderKnown(list []Folder, id string) bool {
	for _, f := range list {
		if f.ID == id {
			return true
		}
	}
	return false
}

// FolderAssignments 返回某一类的条目归属（键：prompts=名称，datasets=数据集 id）。
func (s *Store) FolderAssignments(ctx context.Context, kind string) (map[string]string, error) {
	if !validFolderKind(kind) {
		return nil, fmt.Errorf("kind 只能是 %s 或 %s", FolderKindPrompts, FolderKindDatasets)
	}
	list, err := s.ListFolders(ctx, kind)
	if err != nil {
		return nil, err
	}
	items := s.folderItemsDoc(ctx)
	out := map[string]string{}
	for key, folderID := range items.get(kind) {
		// 指向已删除文件夹的旧归属按「未归类」输出，前端就不用再判一次。
		if folderKnown(list, folderID) {
			out[key] = folderID
		}
	}
	return out, nil
}

// SaveFolderAssignments 整份替换某一类的归属。空值（或不存在/已删除的文件夹）
// 等于「未归类」，所以直接不落盘。
func (s *Store) SaveFolderAssignments(ctx context.Context, kind string, in map[string]string) (map[string]string, error) {
	if !validFolderKind(kind) {
		return nil, fmt.Errorf("kind 只能是 %s 或 %s", FolderKindPrompts, FolderKindDatasets)
	}
	list, err := s.ListFolders(ctx, kind)
	if err != nil {
		return nil, err
	}
	out := make(map[string]string, len(in))
	for key, folderID := range in {
		if strings.TrimSpace(key) == "" {
			continue
		}
		if folderID == "" {
			continue
		}
		if !folderKnown(list, folderID) {
			return nil, fmt.Errorf("文件夹不存在：%s", folderID)
		}
		out[key] = folderID
	}
	doc := s.folderItemsDoc(ctx)
	doc.set(kind, out)
	if err := s.SetJSONSetting(ctx, SettingFolderItems, doc); err != nil {
		return nil, err
	}
	return out, nil
}
