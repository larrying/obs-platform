package control

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"
)

var (
	ErrDashboardNotFound = errors.New("dashboard not found")
	ErrDashboardExists   = errors.New("dashboard uid already exists")
)

type DashboardVersionConflict struct {
	CurrentVersion int
}

func (e *DashboardVersionConflict) Error() string {
	return fmt.Sprintf("dashboard version conflict: current=%d", e.CurrentVersion)
}

type DashboardRecord struct {
	UID         string         `json:"uid"`
	Title       string         `json:"title"`
	Description string         `json:"description"`
	Tags        []string       `json:"tags"`
	Doc         map[string]any `json:"doc"`
	Version     int            `json:"version"`
	CreatedMs   int64          `json:"created_ms"`
	CreatedBy   string         `json:"created_by"`
	UpdatedMs   int64          `json:"updated_ms"`
	UpdatedBy   string         `json:"updated_by"`
}

type DashboardSummary struct {
	UID          string   `json:"uid"`
	Title        string   `json:"title"`
	Description  string   `json:"description"`
	Tags         []string `json:"tags"`
	PanelCount   int      `json:"panel_count"`
	Version      int      `json:"version"`
	CreatedMs    int64    `json:"created_ms,omitempty"`
	CreatedBy    string   `json:"created_by,omitempty"`
	UpdatedMs    int64    `json:"updated_ms"`
	UpdatedBy    string   `json:"updated_by"`
	WarningCount int      `json:"warning_count"`
	ImportedFrom string   `json:"imported_from,omitempty"`
	Starred      bool     `json:"starred,omitempty"`
	Datasources  []string `json:"datasources,omitempty"`
	PanelTypes   []string `json:"panel_types,omitempty"`
}

type DashboardComponentLink struct {
	DashboardUID string `json:"dashboard_uid,omitempty"`
	Kind         string `json:"kind"`
	Component    string `json:"component"`
	Relation     string `json:"relation"`
	Role         string `json:"role"`
}

type RelatedDashboard struct {
	UID          string                   `json:"uid"`
	Title        string                   `json:"title"`
	Description  string                   `json:"description"`
	Tags         []string                 `json:"tags"`
	Version      int                      `json:"version"`
	UpdatedMs    int64                    `json:"updated_ms"`
	UpdatedBy    string                   `json:"updated_by"`
	WarningCount int                      `json:"warning_count"`
	ImportedFrom string                   `json:"imported_from,omitempty"`
	Relation     string                   `json:"relation"`
	Role         string                   `json:"role"`
	IsDefault    bool                     `json:"is_default"`
	Components   []DashboardComponentLink `json:"components"`
}

func (s *Store) ListDashboards(ctx context.Context, q, tag string, limit, offset int) ([]DashboardSummary, int, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 100 {
		limit = 100
	}
	if offset < 0 {
		offset = 0
	}
	q = strings.TrimSpace(q)
	tag = strings.TrimSpace(tag)
	where := []string{"1=1"}
	args := []any{}
	if q != "" {
		where = append(where, "(instr(lower(title), lower(?))>0 OR instr(lower(description), lower(?))>0 OR instr(lower(tags_json), lower(?))>0)")
		args = append(args, q, q, q)
	}
	if tag != "" {
		where = append(where, "instr(lower(tags_json), lower(?))>0")
		args = append(args, `"`+tag+`"`)
	}
	clause := strings.Join(where, " AND ")
	var total int
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM dashboard_docs WHERE "+clause, args...).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT uid,title,description,tags_json,doc_json,version,updated_ms,updated_by
		FROM dashboard_docs WHERE `+clause+` ORDER BY updated_ms DESC, uid ASC LIMIT ? OFFSET ?`,
		append(args, limit, offset)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []DashboardSummary{}
	for rows.Next() {
		var sm DashboardSummary
		var tagsJSON, docJSON string
		if err := rows.Scan(&sm.UID, &sm.Title, &sm.Description, &tagsJSON, &docJSON,
			&sm.Version, &sm.UpdatedMs, &sm.UpdatedBy); err != nil {
			return nil, 0, err
		}
		sm.Tags = decodeStringSlice(tagsJSON)
		var doc map[string]any
		_ = json.Unmarshal([]byte(docJSON), &doc)
		sm.PanelCount = countRenderedPanels(doc)
		sm.WarningCount, sm.ImportedFrom = importMetadata(doc)
		sm.Datasources, sm.PanelTypes = dashboardFacets(doc)
		out = append(out, sm)
	}
	return out, total, rows.Err()
}

func (s *Store) GetDashboard(ctx context.Context, uid string) (DashboardRecord, error) {
	uid = strings.TrimSpace(uid)
	var r DashboardRecord
	var tagsJSON, docJSON string
	err := s.db.QueryRowContext(ctx, `SELECT uid,title,description,tags_json,doc_json,version,
		created_ms,created_by,updated_ms,updated_by FROM dashboard_docs WHERE uid=?`, uid).
		Scan(&r.UID, &r.Title, &r.Description, &tagsJSON, &docJSON, &r.Version,
			&r.CreatedMs, &r.CreatedBy, &r.UpdatedMs, &r.UpdatedBy)
	if errors.Is(err, sql.ErrNoRows) {
		return DashboardRecord{}, ErrDashboardNotFound
	}
	if err != nil {
		return DashboardRecord{}, err
	}
	r.Tags = decodeStringSlice(tagsJSON)
	if err := json.Unmarshal([]byte(docJSON), &r.Doc); err != nil {
		return DashboardRecord{}, fmt.Errorf("decode dashboard doc: %w", err)
	}
	if r.Doc == nil {
		r.Doc = map[string]any{}
	}
	r.Doc["version"] = r.Version
	return r, nil
}

func (s *Store) CreateDashboard(ctx context.Context, doc map[string]any, title, description string, tags []string, by string) (DashboardRecord, error) {
	now := time.Now().UnixMilli()
	uid := strings.TrimSpace(asString(doc["uid"]))
	if uid == "" {
		uid = newDashboardUID()
	}
	title = strings.TrimSpace(title)
	if title == "" {
		title = strings.TrimSpace(asString(doc["title"]))
	}
	if title == "" {
		title = "未命名仪表盘"
	}
	description = strings.TrimSpace(description)
	if description == "" {
		description = strings.TrimSpace(asString(doc["description"]))
	}
	if tags == nil {
		tags = decodeAnyStrings(doc["tags"])
	}
	ensureDocMeta(doc, uid, title, description, tags, 1)
	tagsJSON, _ := json.Marshal(tags)
	docJSON, err := json.Marshal(doc)
	if err != nil {
		return DashboardRecord{}, err
	}
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return DashboardRecord{}, err
	}
	defer tx.Rollback()
	var exists int
	if err := tx.QueryRowContext(ctx, "SELECT 1 FROM dashboard_docs WHERE uid=?", uid).Scan(&exists); err == nil {
		return DashboardRecord{}, ErrDashboardExists
	} else if !errors.Is(err, sql.ErrNoRows) {
		return DashboardRecord{}, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO dashboard_docs
		(uid,title,description,tags_json,doc_json,version,created_ms,created_by,updated_ms,updated_by)
		VALUES (?,?,?,?,?,?,?,?,?,?)`,
		uid, title, description, string(tagsJSON), string(docJSON), 1, now, by, now, by)
	if err != nil {
		return DashboardRecord{}, err
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO dashboard_versions
		(dashboard_uid,version,title,description,tags_json,doc_json,message,created_ms,created_by)
		VALUES (?,?,?,?,?,?,?,?,?)`,
		uid, 1, title, description, string(tagsJSON), string(docJSON), "创建仪表盘", now, by); err != nil {
		return DashboardRecord{}, err
	}
	if err := tx.Commit(); err != nil {
		return DashboardRecord{}, err
	}
	return DashboardRecord{UID: uid, Title: title, Description: description, Tags: tags,
		Doc: doc, Version: 1, CreatedMs: now, CreatedBy: by, UpdatedMs: now, UpdatedBy: by}, nil
}

func (s *Store) UpdateDashboard(ctx context.Context, uid string, expectedVersion int, doc map[string]any, title, description string, tags []string, by string) (DashboardRecord, error) {
	return s.UpdateDashboardWithMessage(ctx, uid, expectedVersion, doc, title, description, tags, by, "")
}

func (s *Store) UpdateDashboardWithMessage(ctx context.Context, uid string, expectedVersion int, doc map[string]any, title, description string, tags []string, by, message string) (DashboardRecord, error) {
	uid = strings.TrimSpace(uid)
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return DashboardRecord{}, err
	}
	defer tx.Rollback()
	var curVersion, createdMs int64
	var createdBy string
	err = tx.QueryRowContext(ctx, `SELECT version,created_ms,created_by FROM dashboard_docs WHERE uid=?`, uid).
		Scan(&curVersion, &createdMs, &createdBy)
	if errors.Is(err, sql.ErrNoRows) {
		return DashboardRecord{}, ErrDashboardNotFound
	}
	if err != nil {
		return DashboardRecord{}, err
	}
	if expectedVersion <= 0 || int(curVersion) != expectedVersion {
		return DashboardRecord{}, &DashboardVersionConflict{CurrentVersion: int(curVersion)}
	}
	title = strings.TrimSpace(title)
	if title == "" {
		title = strings.TrimSpace(asString(doc["title"]))
	}
	if title == "" {
		return DashboardRecord{}, fmt.Errorf("仪表盘 title 不能为空")
	}
	description = strings.TrimSpace(description)
	if tags == nil {
		tags = decodeAnyStrings(doc["tags"])
	}
	nextVersion := int(curVersion) + 1
	now := time.Now().UnixMilli()
	ensureDocMeta(doc, uid, title, description, tags, nextVersion)
	tagsJSON, _ := json.Marshal(tags)
	docJSON, err := json.Marshal(doc)
	if err != nil {
		return DashboardRecord{}, err
	}
	res, err := tx.ExecContext(ctx, `UPDATE dashboard_docs SET title=?,description=?,tags_json=?,doc_json=?,
		version=?,updated_ms=?,updated_by=? WHERE uid=? AND version=?`,
		title, description, string(tagsJSON), string(docJSON), nextVersion, now, by, uid, curVersion)
	if err != nil {
		return DashboardRecord{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return DashboardRecord{}, &DashboardVersionConflict{CurrentVersion: int(curVersion)}
	}
	message = strings.TrimSpace(message)
	if len([]rune(message)) > 500 {
		message = string([]rune(message)[:500])
	}
	if _, err := tx.ExecContext(ctx, `INSERT INTO dashboard_versions
		(dashboard_uid,version,title,description,tags_json,doc_json,message,created_ms,created_by)
		VALUES (?,?,?,?,?,?,?,?,?)`,
		uid, nextVersion, title, description, string(tagsJSON), string(docJSON), message, now, by); err != nil {
		return DashboardRecord{}, err
	}
	if err := tx.Commit(); err != nil {
		return DashboardRecord{}, err
	}
	return DashboardRecord{UID: uid, Title: title, Description: description, Tags: tags, Doc: doc,
		Version: nextVersion, CreatedMs: createdMs, CreatedBy: createdBy, UpdatedMs: now, UpdatedBy: by}, nil
}

func (s *Store) DeleteDashboard(ctx context.Context, uid string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, "DELETE FROM dashboard_docs WHERE uid=?", uid)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrDashboardNotFound
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM dashboard_component_links WHERE dashboard_uid=?", uid); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM component_dashboard_defaults WHERE dashboard_uid=?", uid); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM dashboard_versions WHERE dashboard_uid=?", uid); err != nil {
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM dashboard_stars WHERE dashboard_uid=?", uid); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) ReplaceDashboardLinks(ctx context.Context, uid string, links []DashboardComponentLink, by string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var exists int
	if err := tx.QueryRowContext(ctx, "SELECT 1 FROM dashboard_docs WHERE uid=?", uid).Scan(&exists); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrDashboardNotFound
		}
		return err
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM dashboard_component_links WHERE dashboard_uid=?", uid); err != nil {
		return err
	}
	now := time.Now().UnixMilli()
	seen := map[string]bool{}
	for _, l := range links {
		l.Kind = strings.TrimSpace(l.Kind)
		l.Component = strings.TrimSpace(l.Component)
		l.Relation = strings.TrimSpace(l.Relation)
		l.Role = strings.TrimSpace(l.Role)
		if l.Relation == "" {
			l.Relation = "manual"
		}
		if l.Role == "" {
			l.Role = "related"
		}
		key := l.Kind + "\x00" + l.Component
		if l.Kind == "" || l.Component == "" || seen[key] {
			continue
		}
		seen[key] = true
		_, err := tx.ExecContext(ctx, `INSERT INTO dashboard_component_links
			(dashboard_uid,kind,component,relation,role,created_ms,created_by) VALUES (?,?,?,?,?,?,?)`,
			uid, l.Kind, l.Component, l.Relation, l.Role, now, by)
		if err != nil {
			return err
		}
	}
	if _, err := tx.ExecContext(ctx, `DELETE FROM component_dashboard_defaults
		WHERE dashboard_uid=? AND NOT EXISTS (
			SELECT 1 FROM dashboard_component_links l
			WHERE l.dashboard_uid=component_dashboard_defaults.dashboard_uid
			  AND l.kind=component_dashboard_defaults.kind
			  AND l.component=component_dashboard_defaults.component
		)`, uid); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) ListDashboardLinks(ctx context.Context, uid string) ([]DashboardComponentLink, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT kind,component,relation,role
		FROM dashboard_component_links WHERE dashboard_uid=? ORDER BY kind,component`, uid)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []DashboardComponentLink{}
	for rows.Next() {
		l := DashboardComponentLink{DashboardUID: uid}
		if err := rows.Scan(&l.Kind, &l.Component, &l.Relation, &l.Role); err != nil {
			return nil, err
		}
		out = append(out, l)
	}
	return out, rows.Err()
}

func (s *Store) ListRelatedDashboards(ctx context.Context, kind, component string) ([]RelatedDashboard, error) {
	kind = strings.TrimSpace(kind)
	component = strings.TrimSpace(component)
	if kind == "" {
		return nil, fmt.Errorf("kind 不能为空")
	}
	args := []any{kind}
	where := "l.kind=?"
	if component != "" {
		where += " AND l.component=?"
		args = append(args, component)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT d.uid,d.title,d.description,d.tags_json,d.doc_json,d.version,
		d.updated_ms,d.updated_by,l.kind,l.component,l.relation,l.role
		FROM dashboard_component_links l
		JOIN dashboard_docs d ON d.uid=l.dashboard_uid
		WHERE `+where+`
		ORDER BY CASE l.role WHEN 'primary' THEN 0 ELSE 1 END, d.updated_ms DESC, d.uid, l.component`, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []RelatedDashboard{}
	index := map[string]int{}
	for rows.Next() {
		var r RelatedDashboard
		var tagsJSON, docJSON, linkKind, linkComp, relation, role string
		if err := rows.Scan(&r.UID, &r.Title, &r.Description, &tagsJSON, &docJSON, &r.Version,
			&r.UpdatedMs, &r.UpdatedBy, &linkKind, &linkComp, &relation, &role); err != nil {
			return nil, err
		}
		l := DashboardComponentLink{DashboardUID: r.UID, Kind: linkKind, Component: linkComp, Relation: relation, Role: role}
		if i, ok := index[r.UID]; ok {
			out[i].Components = append(out[i].Components, l)
			continue
		}
		r.Tags = decodeStringSlice(tagsJSON)
		r.Relation, r.Role = relation, role
		r.Components = []DashboardComponentLink{l}
		var doc map[string]any
		_ = json.Unmarshal([]byte(docJSON), &doc)
		r.WarningCount, r.ImportedFrom = importMetadata(doc)
		index[r.UID] = len(out)
		out = append(out, r)
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}
	defaults, err := s.componentDefaults(ctx, kind)
	if err == nil {
		for i := range out {
			_, isDefault := defaults[out[i].UID]
			out[i].IsDefault = isDefault || defaults[out[i].Components[0].Component] == out[i].UID
		}
	}
	return out, nil
}

func (s *Store) SetDefaultDashboard(ctx context.Context, kind, component, uid, by string) error {
	var linked int
	if err := s.db.QueryRowContext(ctx, `SELECT 1 FROM dashboard_component_links
		WHERE dashboard_uid=? AND kind=? AND component=?`, uid, kind, component).Scan(&linked); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return fmt.Errorf("仪表盘没有关联到 %s/%s", kind, component)
		}
		return err
	}
	_, err := s.db.ExecContext(ctx, `INSERT INTO component_dashboard_defaults
		(kind,component,dashboard_uid,set_ms,set_by) VALUES (?,?,?,?,?)
		ON CONFLICT(kind,component) DO UPDATE SET
		  dashboard_uid=excluded.dashboard_uid, set_ms=excluded.set_ms, set_by=excluded.set_by`,
		kind, component, uid, time.Now().UnixMilli(), by)
	return err
}

func (s *Store) DeleteDefaultDashboard(ctx context.Context, kind, component string) error {
	_, err := s.db.ExecContext(ctx, "DELETE FROM component_dashboard_defaults WHERE kind=? AND component=?", kind, component)
	return err
}

func (s *Store) componentDefaults(ctx context.Context, kind string) (map[string]string, error) {
	rows, err := s.db.QueryContext(ctx, "SELECT component,dashboard_uid FROM component_dashboard_defaults WHERE kind=?", kind)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]string{}
	for rows.Next() {
		var component, uid string
		if err := rows.Scan(&component, &uid); err != nil {
			return nil, err
		}
		out[component] = uid
		out[uid] = uid
	}
	return out, rows.Err()
}

func ensureDocMeta(doc map[string]any, uid, title, description string, tags []string, version int) {
	if doc == nil {
		return
	}
	doc["uid"] = uid
	doc["title"] = title
	doc["description"] = description
	doc["tags"] = tags
	doc["version"] = version
	if _, ok := doc["schemaVersion"]; !ok {
		doc["schemaVersion"] = 42
	}
}

func decodeStringSlice(raw string) []string {
	var out []string
	_ = json.Unmarshal([]byte(raw), &out)
	if out == nil {
		return []string{}
	}
	return out
}

func decodeAnyStrings(v any) []string {
	arr, _ := v.([]any)
	out := make([]string, 0, len(arr))
	for _, x := range arr {
		if s, ok := x.(string); ok {
			out = append(out, s)
		}
	}
	if out == nil {
		out = []string{}
	}
	return out
}

func countRenderedPanels(doc map[string]any) int {
	n := 0
	var walk func(any)
	walk = func(v any) {
		arr, _ := v.([]any)
		for _, item := range arr {
			p, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if asString(p["type"]) != "row" {
				n++
			}
			if nested, ok := p["panels"]; ok {
				walk(nested)
			}
		}
	}
	walk(doc["panels"])
	return n
}

func importMetadata(doc map[string]any) (warnings int, importedFrom string) {
	obs, _ := doc["x_obs"].(map[string]any)
	if obs == nil {
		return 0, ""
	}
	importedFrom = asString(obs["importedFrom"])
	if arr, ok := obs["importWarnings"].([]any); ok {
		warnings = len(arr)
	}
	return
}

func newDashboardUID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err == nil {
		return "dash_" + hex.EncodeToString(b[:])
	}
	return fmt.Sprintf("dash_%d", time.Now().UnixNano())
}

func asString(v any) string {
	s, _ := v.(string)
	return s
}
