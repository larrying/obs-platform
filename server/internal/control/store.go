// Package control is the control plane for user-authored objects (prompts,
// datasets, offline experiments). It lives in its own SQLite file so it works
// identically whether spans are stored in SQLite or ClickHouse: the data plane
// and the control plane scale independently.
package control

import (
	"context"
	"crypto/sha1"
	"database/sql"
	"encoding/hex"
	"encoding/json"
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
	if err := s.migrate(context.Background()); err != nil {
		db.Close()
		return nil, err
	}
	return s, nil
}

func (s *Store) Close() error { return s.db.Close() }

func (s *Store) migrate(ctx context.Context) error {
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
CREATE TABLE IF NOT EXISTS systems (
  id TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, source TEXT NOT NULL DEFAULT 'auto',
  created_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS service_apps (
  service TEXT PRIMARY KEY, app TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual',
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS service_systems (
  service TEXT PRIMARY KEY, system TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'manual',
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

func (s *Store) SavePrompt(ctx context.Context, p Prompt, by string) (Prompt, error) {
	if strings.TrimSpace(p.Name) == "" || strings.TrimSpace(p.Version) == "" {
		return p, fmt.Errorf("name 和 version 必填")
	}
	if p.CreatedMs == 0 {
		p.CreatedMs = time.Now().UnixMilli()
	}
	if p.ID == "" {
		p.ID = newID("pr")
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO prompts (id, name, version, body, model, notes, created_ms, created_by)
		VALUES (?,?,?,?,?,?,?,?)
		ON CONFLICT(name, version) DO UPDATE SET body=excluded.body, model=excluded.model,
		notes=excluded.notes, created_ms=excluded.created_ms, created_by=excluded.created_by`,
		p.ID, p.Name, p.Version, p.Body, p.Model, p.Notes, p.CreatedMs, by)
	return p, err
}

func (s *Store) ListPrompts(ctx context.Context) ([]Prompt, error) {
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
			out = append(out, p)
		}
	}
	return out, nil
}

func (s *Store) DeletePrompt(ctx context.Context, name, version string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM prompts WHERE name=? AND version=?`, name, version)
	return err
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
	_, err := s.db.ExecContext(ctx, `DELETE FROM datasets WHERE id=?`, id)
	return err
}

// DatasetItem is one sample of a dataset. The control plane has no item table
// and its schema is frozen, so items live as one JSON document in the settings
// table, keyed by dataset id.
//
// 一条样本有两种来源：冻结的链路（SourceTraceID 非空，实验直接回放规则评估器）
// 和纯文本（CSV 导入，没有链路，要先用「跑一次」产出输出再评估）。
type DatasetItem struct {
	ID            string            `json:"id"`
	Input         string            `json:"input"`
	Expected      string            `json:"expected"`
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
	SettingPrices     = "prices"
	SettingAIConfig   = "ai_config"
	SettingTopicRules = "topic_rules"
	SettingPIIRules   = "pii_rules"
	// SettingEvaluatorScales 存评估器的评分类型（numeric / categorical / boolean）。
	// evaluator_configs 表没有 scale 列，加列要迁移，不值得。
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
// service → system 映射：给「不改造埋点」的老服务补业务系统维度。
// 摄入侧只读快照（10s 缓存），写侧走 API，支持 JSON 导入导出。
// ---------------------------------------------------------------------------

// ServiceSystem 是一条映射。
type ServiceSystem struct {
	Service   string `json:"service"`
	System    string `json:"system"`
	Source    string `json:"source"` // manual | imported
	UpdatedMs int64  `json:"updated_ms"`
}

func (s *Store) ListServiceSystems(ctx context.Context) ([]ServiceSystem, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT service, system, source, updated_ms FROM service_systems ORDER BY system, service`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ServiceSystem{}
	for rows.Next() {
		var r ServiceSystem
		if err := rows.Scan(&r.Service, &r.System, &r.Source, &r.UpdatedMs); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}

// Map 返回 service → system 的只读快照（摄入热路径用）。
func (s *Store) ServiceSystemMap(ctx context.Context) (map[string]string, error) {
	list, err := s.ListServiceSystems(ctx)
	if err != nil {
		return nil, err
	}
	m := make(map[string]string, len(list))
	for _, r := range list {
		if r.Service != "" && r.System != "" {
			m[r.Service] = r.System
		}
	}
	return m, nil
}

func (s *Store) UpsertServiceSystem(ctx context.Context, service, system, source string) error {
	if service == "" || system == "" {
		return fmt.Errorf("service 与 system 都必填")
	}
	if source == "" {
		source = "manual"
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO service_systems (service, system, source, updated_ms)
		VALUES (?,?,?,?)
		ON CONFLICT(service) DO UPDATE SET system=excluded.system, source=excluded.source, updated_ms=excluded.updated_ms`,
		service, system, source, time.Now().UnixMilli())
	return err
}

func (s *Store) DeleteServiceSystem(ctx context.Context, service string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM service_systems WHERE service = ?`, service)
	return err
}

// ---------------------------------------------------------------------------
// 系统注册表：查询/链接里只用 id（ASCII），界面显示中文 name。
// ---------------------------------------------------------------------------

type System struct {
	ID        string `json:"id"`
	Name      string `json:"name"`
	Source    string `json:"source"`
	CreatedMs int64  `json:"created_ms"`
}

// SystemID 由系统名派生一个稳定、URL 安全的 id（同一名字永远同一个 id）。
// 中文名没法直接做 slug，所以用短哈希；展示名仍在 systems.name 里。
func SystemID(name string) string {
	sum := sha1.Sum([]byte(name))
	return "sys_" + hex.EncodeToString(sum[:])[:10]
}

func (s *Store) ListSystems(ctx context.Context) ([]System, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, name, source, created_ms FROM systems ORDER BY name`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []System{}
	for rows.Next() {
		var x System
		if err := rows.Scan(&x.ID, &x.Name, &x.Source, &x.CreatedMs); err == nil {
			out = append(out, x)
		}
	}
	return out, rows.Err()
}

// EnsureSystem 按名字登记系统并返回 id（已存在则直接返回）。
func (s *Store) EnsureSystem(ctx context.Context, name, source string) (string, error) {
	name = strings.TrimSpace(name)
	if name == "" {
		return "", fmt.Errorf("系统名不能为空")
	}
	if source == "" {
		source = "auto"
	}
	var id string
	_ = s.db.QueryRowContext(ctx, `SELECT id FROM systems WHERE name = ?`, name).Scan(&id)
	if id != "" {
		return id, nil
	}
	id = SystemID(name)
	_, err := s.db.ExecContext(ctx, `INSERT INTO systems (id, name, source, created_ms)
		VALUES (?,?,?,?) ON CONFLICT(id) DO NOTHING`, id, name, source, time.Now().UnixMilli())
	return id, err
}

// SystemIDMap 返回 name → id（摄入热路径用，带缓存由调用方负责）。
func (s *Store) SystemIDMap(ctx context.Context) (map[string]string, error) {
	list, err := s.ListSystems(ctx)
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
	list, err := s.ListSystems(ctx)
	if err != nil {
		return nil, err
	}
	m := make(map[string]string, len(list))
	for _, x := range list {
		m[x.ID] = x.Name
	}
	return m, nil
}

// ServiceApp 是 service → app 的映射（没上报 ml_app 的服务，靠它归到应用）。
type ServiceApp struct {
	Service   string `json:"service"`
	App       string `json:"app"`
	Source    string `json:"source"`
	UpdatedMs int64  `json:"updated_ms"`
}

func (s *Store) ListServiceApps(ctx context.Context) ([]ServiceApp, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT service, app, source, updated_ms FROM service_apps ORDER BY app, service`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []ServiceApp{}
	for rows.Next() {
		var r ServiceApp
		if err := rows.Scan(&r.Service, &r.App, &r.Source, &r.UpdatedMs); err == nil {
			out = append(out, r)
		}
	}
	return out, rows.Err()
}

func (s *Store) ServiceAppMap(ctx context.Context) (map[string]string, error) {
	list, err := s.ListServiceApps(ctx)
	if err != nil {
		return nil, err
	}
	m := make(map[string]string, len(list))
	for _, r := range list {
		if r.Service != "" && r.App != "" {
			m[r.Service] = r.App
		}
	}
	return m, nil
}

func (s *Store) UpsertServiceApp(ctx context.Context, service, app, source string) error {
	if service == "" || app == "" {
		return fmt.Errorf("service 与 app 都必填")
	}
	if source == "" {
		source = "manual"
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO service_apps (service, app, source, updated_ms)
		VALUES (?,?,?,?) ON CONFLICT(service) DO UPDATE SET app=excluded.app, source=excluded.source, updated_ms=excluded.updated_ms`,
		service, app, source, time.Now().UnixMilli())
	return err
}

func (s *Store) DeleteServiceApp(ctx context.Context, service string) error {
	_, err := s.db.ExecContext(ctx, `DELETE FROM service_apps WHERE service = ?`, service)
	return err
}
