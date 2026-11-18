// Package control is the control plane for user-authored objects (prompts,
// datasets, offline experiments). It lives in its own SQLite file so it works
// identically whether spans are stored in SQLite or ClickHouse: the data plane
// and the control plane scale independently.
package control

import (
	"context"
	"database/sql"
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
type Dashboard struct {
	ID          string          `json:"id"`
	Tenant      string          `json:"tenant"`
	Name        string          `json:"name"`
	Description string          `json:"description"`
	Widgets     json.RawMessage `json:"widgets"`
	CreatedMs   int64           `json:"created_ms"`
	UpdatedMs   int64           `json:"updated_ms"`
}

func (s *Store) ListDashboards(ctx context.Context) ([]Dashboard, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT id, tenant, name, description, widgets, created_ms, updated_ms
		FROM dashboards ORDER BY updated_ms DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []Dashboard{}
	for rows.Next() {
		var d Dashboard
		var w string
		if err := rows.Scan(&d.ID, &d.Tenant, &d.Name, &d.Description, &w, &d.CreatedMs, &d.UpdatedMs); err != nil {
			return nil, err
		}
		d.Widgets = json.RawMessage(w)
		out = append(out, d)
	}
	return out, rows.Err()
}

func (s *Store) SaveDashboard(ctx context.Context, d Dashboard) (Dashboard, error) {
	now := time.Now().UnixMilli()
	if d.ID == "" {
		d.ID = newID("db_")
		d.CreatedMs = now
	}
	if d.Tenant == "" {
		d.Tenant = "default"
	}
	if len(d.Widgets) == 0 {
		d.Widgets = json.RawMessage("[]")
	}
	d.UpdatedMs = now
	_, err := s.db.ExecContext(ctx, `INSERT INTO dashboards
		(id, tenant, name, description, widgets, created_ms, updated_ms) VALUES (?,?,?,?,?,?,?)
		ON CONFLICT(id) DO UPDATE SET name=excluded.name, description=excluded.description,
		 widgets=excluded.widgets, updated_ms=excluded.updated_ms`,
		d.ID, d.Tenant, d.Name, d.Description, string(d.Widgets), d.CreatedMs, d.UpdatedMs)
	return d, err
}

func (s *Store) DeleteDashboard(ctx context.Context, id string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM dashboards WHERE id = ?", id)
	return err
}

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
	CreatedMs int64   `json:"created_ms"`
	DecidedMs int64   `json:"decided_ms"`
	DecidedBy string  `json:"decided_by,omitempty"`
	Note      string  `json:"note,omitempty"`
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
		out = append(out, it)
	}
	return out, rows.Err()
}

func (s *Store) DecideAnnotation(ctx context.Context, id, decision, note, by string) (AnnotationItem, error) {
	if decision != "pass" && decision != "fail" && decision != "pending" {
		return AnnotationItem{}, fmt.Errorf("decision 只能是 pass / fail / pending")
	}
	var it AnnotationItem
	now := time.Now().UnixMilli()
	if _, err := s.db.ExecContext(ctx, `UPDATE annotation_items SET status=?, note=?, decided_ms=?, decided_by=? WHERE id=?`,
		decision, note, now, by, id); err != nil {
		return it, err
	}
	row := s.db.QueryRowContext(ctx, `SELECT id, tenant, queue, trace_id, service, evaluator, score, reason, status,
		created_ms, decided_ms, decided_by, note FROM annotation_items WHERE id=?`, id)
	err := row.Scan(&it.ID, &it.Tenant, &it.Queue, &it.TraceID, &it.Service, &it.Evaluator,
		&it.Score, &it.Reason, &it.Status, &it.CreatedMs, &it.DecidedMs, &it.DecidedBy, &it.Note)
	return it, err
}
