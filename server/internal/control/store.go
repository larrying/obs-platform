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

// DatasetItem is one (input, expected) pair of a dataset. The control plane has
// no item table and its schema is frozen, so imported pairs live as one JSON
// document in the settings table, keyed by dataset id.
type DatasetItem struct {
	Input    string `json:"input"`
	Expected string `json:"expected"`
}

func datasetItemsKey(datasetID string) string { return "dataset_items:" + datasetID }

// DatasetItems lists the pairs imported into one dataset.
func (s *Store) DatasetItems(ctx context.Context, datasetID string) ([]DatasetItem, error) {
	out := []DatasetItem{}
	if _, err := s.GetJSONSetting(ctx, datasetItemsKey(datasetID), &out); err != nil {
		return nil, err
	}
	return out, nil
}

// AddDatasetItems appends imported pairs and keeps datasets.size in step with
// the row count the UI shows.
func (s *Store) AddDatasetItems(ctx context.Context, datasetID string, items []DatasetItem) (int, error) {
	if len(items) == 0 {
		return 0, nil
	}
	cur, err := s.DatasetItems(ctx, datasetID)
	if err != nil {
		return 0, err
	}
	if err := s.SetJSONSetting(ctx, datasetItemsKey(datasetID), append(cur, items...)); err != nil {
		return 0, err
	}
	if _, err := s.db.ExecContext(ctx, `UPDATE datasets SET size = size + ? WHERE id = ?`, len(items), datasetID); err != nil {
		return 0, err
	}
	return len(items), nil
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
}

// SettingAnnotationAssignees 是标注样本 id → 复核人的映射：annotation_items 表
// 没有 assignee 列，而表结构已冻结，所以指派关系存在 settings 的 JSON 文档里。
const SettingAnnotationAssignees = "annotation_assignees"

func (s *Store) annotationAssignees(ctx context.Context) map[string]string {
	out := map[string]string{}
	_, _ = s.GetJSONSetting(ctx, SettingAnnotationAssignees, &out)
	return out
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
		out = append(out, it)
	}
	return out, rows.Err()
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
