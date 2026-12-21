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

var ErrSavedViewNotFound = errors.New("saved view not found")

type SavedViewVersionConflict struct {
	CurrentVersion int
}

func (e *SavedViewVersionConflict) Error() string {
	return fmt.Sprintf("saved view version conflict: current=%d", e.CurrentVersion)
}

type SavedView struct {
	ID           string         `json:"id"`
	Name         string         `json:"name"`
	Source       string         `json:"source"`
	Visibility   string         `json:"visibility"`
	QueryPayload map[string]any `json:"query_payload"`
	TimeSettings map[string]any `json:"time_settings"`
	Tags         []string       `json:"tags"`
	Version      int            `json:"version"`
	CreatedMs    int64          `json:"created_ms"`
	CreatedBy    string         `json:"created_by"`
	UpdatedMs    int64          `json:"updated_ms"`
	UpdatedBy    string         `json:"updated_by"`
	Starred      bool           `json:"starred"`
}

type SavedViewListFilter struct {
	UserID  string
	Source  string
	Scope   string // mine | shared
	Query   string
	Starred bool
	Limit   int
	Offset  int
}

func (s *Store) CreateSavedView(ctx context.Context, v SavedView, by string) (SavedView, error) {
	by = strings.TrimSpace(by)
	if by == "" {
		by = "anonymous"
	}
	v.Name = strings.TrimSpace(v.Name)
	if v.Name == "" {
		return SavedView{}, fmt.Errorf("saved view name 不能为空")
	}
	v.Source = strings.TrimSpace(v.Source)
	if v.Source == "" {
		v.Source = "metrics"
	}
	v.Visibility = normalizeVisibility(v.Visibility)
	if v.ID == "" {
		v.ID = newSavedViewID()
	}
	v.Tags = normalizeStringList(v.Tags)
	v.Version = 1
	now := time.Now().UnixMilli()
	v.CreatedMs, v.UpdatedMs = now, now
	v.CreatedBy, v.UpdatedBy = by, by
	qp, err := json.Marshal(v.QueryPayload)
	if err != nil {
		return SavedView{}, err
	}
	ts, _ := json.Marshal(v.TimeSettings)
	tags, _ := json.Marshal(v.Tags)
	if _, err := s.db.ExecContext(ctx, `INSERT INTO saved_views
		(id,name,source,visibility,query_payload_json,time_settings_json,tags_json,version,created_ms,created_by,updated_ms,updated_by)
		VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
		v.ID, v.Name, v.Source, v.Visibility, string(qp), string(ts), string(tags),
		v.Version, now, by, now, by); err != nil {
		return SavedView{}, err
	}
	return v, nil
}

func (s *Store) GetSavedView(ctx context.Context, id, userID string) (SavedView, error) {
	var v SavedView
	var qp, ts, tags string
	var starred int
	err := s.db.QueryRowContext(ctx, `SELECT v.id,v.name,v.source,v.visibility,v.query_payload_json,
		v.time_settings_json,v.tags_json,v.version,v.created_ms,v.created_by,v.updated_ms,v.updated_by,
		CASE WHEN st.user_id IS NULL THEN 0 ELSE 1 END
		FROM saved_views v LEFT JOIN saved_view_stars st ON st.saved_view_id=v.id AND st.user_id=?
		WHERE v.id=?`, userID, id).
		Scan(&v.ID, &v.Name, &v.Source, &v.Visibility, &qp, &ts, &tags, &v.Version,
			&v.CreatedMs, &v.CreatedBy, &v.UpdatedMs, &v.UpdatedBy, &starred)
	if errors.Is(err, sql.ErrNoRows) {
		return SavedView{}, ErrSavedViewNotFound
	}
	if err != nil {
		return SavedView{}, err
	}
	v.Starred = starred != 0
	v.Tags = decodeStringSlice(tags)
	_ = json.Unmarshal([]byte(qp), &v.QueryPayload)
	_ = json.Unmarshal([]byte(ts), &v.TimeSettings)
	if v.QueryPayload == nil {
		v.QueryPayload = map[string]any{}
	}
	if v.TimeSettings == nil {
		v.TimeSettings = map[string]any{}
	}
	return v, nil
}

func (s *Store) ListSavedViews(ctx context.Context, f SavedViewListFilter) ([]SavedView, int, error) {
	if f.Limit <= 0 {
		f.Limit = 50
	}
	if f.Limit > 100 {
		f.Limit = 100
	}
	if f.Offset < 0 {
		f.Offset = 0
	}
	where := []string{"1=1"}
	args := []any{strings.TrimSpace(f.UserID)}
	switch strings.ToLower(strings.TrimSpace(f.Scope)) {
	case "mine":
		where = append(where, "v.created_by=?")
		args = append(args, f.UserID)
	case "shared":
		where = append(where, "v.visibility='shared' AND v.created_by<>?")
		args = append(args, f.UserID)
	default:
		where = append(where, "(v.created_by=? OR v.visibility='shared')")
		args = append(args, f.UserID)
	}
	if source := strings.TrimSpace(f.Source); source != "" {
		where = append(where, "v.source=?")
		args = append(args, source)
	}
	if q := strings.TrimSpace(f.Query); q != "" {
		where = append(where, `(instr(lower(v.name),lower(?))>0 OR instr(lower(v.tags_json),lower(?))>0 OR instr(lower(v.created_by),lower(?))>0)`)
		args = append(args, q, q, q)
	}
	if f.Starred {
		where = append(where, "st.user_id IS NOT NULL")
	}
	rows, err := s.db.QueryContext(ctx, `SELECT v.id,v.name,v.source,v.visibility,v.query_payload_json,
		v.time_settings_json,v.tags_json,v.version,v.created_ms,v.created_by,v.updated_ms,v.updated_by,
		CASE WHEN st.user_id IS NULL THEN 0 ELSE 1 END
		FROM saved_views v LEFT JOIN saved_view_stars st ON st.saved_view_id=v.id AND st.user_id=?
		WHERE `+strings.Join(where, " AND ")+` ORDER BY v.updated_ms DESC,v.id ASC`, args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	all := []SavedView{}
	for rows.Next() {
		var v SavedView
		var qp, ts, tags string
		var starred int
		if err := rows.Scan(&v.ID, &v.Name, &v.Source, &v.Visibility, &qp, &ts, &tags, &v.Version,
			&v.CreatedMs, &v.CreatedBy, &v.UpdatedMs, &v.UpdatedBy, &starred); err != nil {
			return nil, 0, err
		}
		v.Starred = starred != 0
		v.Tags = decodeStringSlice(tags)
		_ = json.Unmarshal([]byte(qp), &v.QueryPayload)
		_ = json.Unmarshal([]byte(ts), &v.TimeSettings)
		all = append(all, v)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	total := len(all)
	if f.Offset >= total {
		return []SavedView{}, total, nil
	}
	end := f.Offset + f.Limit
	if end > total {
		end = total
	}
	return all[f.Offset:end], total, nil
}

func (s *Store) UpdateSavedView(ctx context.Context, v SavedView, expectedVersion int, by string) (SavedView, error) {
	by = strings.TrimSpace(by)
	if by == "" {
		by = "anonymous"
	}
	v.Name = strings.TrimSpace(v.Name)
	if v.Name == "" {
		return SavedView{}, fmt.Errorf("saved view name 不能为空")
	}
	v.Visibility = normalizeVisibility(v.Visibility)
	v.Tags = normalizeStringList(v.Tags)
	now := time.Now().UnixMilli()
	qp, _ := json.Marshal(v.QueryPayload)
	ts, _ := json.Marshal(v.TimeSettings)
	tags, _ := json.Marshal(v.Tags)
	var current int
	if err := s.db.QueryRowContext(ctx, "SELECT version FROM saved_views WHERE id=?", v.ID).Scan(&current); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return SavedView{}, ErrSavedViewNotFound
		}
		return SavedView{}, err
	}
	if expectedVersion <= 0 || current != expectedVersion {
		return SavedView{}, &SavedViewVersionConflict{CurrentVersion: current}
	}
	next := current + 1
	res, err := s.db.ExecContext(ctx, `UPDATE saved_views SET name=?,source=?,visibility=?,
		query_payload_json=?,time_settings_json=?,tags_json=?,version=?,updated_ms=?,updated_by=?
		WHERE id=? AND version=?`,
		v.Name, v.Source, v.Visibility, string(qp), string(ts), string(tags), next, now, by, v.ID, current)
	if err != nil {
		return SavedView{}, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return SavedView{}, &SavedViewVersionConflict{CurrentVersion: current}
	}
	v.Version, v.UpdatedMs, v.UpdatedBy = next, now, by
	return v, nil
}

func (s *Store) DeleteSavedView(ctx context.Context, id string) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	res, err := tx.ExecContext(ctx, "DELETE FROM saved_views WHERE id=?", id)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrSavedViewNotFound
	}
	if _, err := tx.ExecContext(ctx, "DELETE FROM saved_view_stars WHERE saved_view_id=?", id); err != nil {
		return err
	}
	return tx.Commit()
}

func (s *Store) SetSavedViewStar(ctx context.Context, id, userID string, starred bool) error {
	if _, err := s.GetSavedView(ctx, id, userID); err != nil {
		return err
	}
	if starred {
		_, err := s.db.ExecContext(ctx, `INSERT INTO saved_view_stars(saved_view_id,user_id,created_ms)
			VALUES (?,?,?) ON CONFLICT(saved_view_id,user_id) DO NOTHING`, id, userID, time.Now().UnixMilli())
		return err
	}
	_, err := s.db.ExecContext(ctx, "DELETE FROM saved_view_stars WHERE saved_view_id=? AND user_id=?", id, userID)
	return err
}

func normalizeVisibility(v string) string {
	if strings.EqualFold(strings.TrimSpace(v), "shared") {
		return "shared"
	}
	return "private"
}

func normalizeStringList(in []string) []string {
	out := make([]string, 0, len(in))
	seen := map[string]bool{}
	for _, item := range in {
		item = strings.TrimSpace(item)
		if item == "" || seen[item] {
			continue
		}
		seen[item] = true
		out = append(out, item)
	}
	return out
}

func newSavedViewID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err == nil {
		return "view_" + hex.EncodeToString(b[:])
	}
	return fmt.Sprintf("view_%d", time.Now().UnixNano())
}
