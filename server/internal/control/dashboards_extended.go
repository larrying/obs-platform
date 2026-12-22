package control

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
)

type DashboardListFilter struct {
	Query      string
	Tag        string
	Starred    bool
	Datasource string
	PanelType  string
	CreatedBy  string
	Sort       string
	Order      string
	UserID     string
	Limit      int
	Offset     int
}

type DashboardVersionSummary struct {
	DashboardUID string   `json:"dashboard_uid"`
	Version      int      `json:"version"`
	Title        string   `json:"title"`
	Description  string   `json:"description"`
	Tags         []string `json:"tags"`
	Message      string   `json:"message"`
	CreatedMs    int64    `json:"created_ms"`
	CreatedBy    string   `json:"created_by"`
}

type DashboardVersionRecord struct {
	DashboardVersionSummary
	Doc map[string]any `json:"doc"`
}

type DashboardFacets struct {
	Tags        []string `json:"tags"`
	Datasources []string `json:"datasources"`
	PanelTypes  []string `json:"panel_types"`
	Creators    []string `json:"creators"`
}

type DashboardReference struct {
	UID       string `json:"uid"`
	Title     string `json:"title"`
	Version   int    `json:"version"`
	UpdatedMs int64  `json:"updated_ms"`
}

// ListDashboardFacets aggregates filter facets over all dashboards, independent
// of list pagination or current filters.
func (s *Store) ListDashboardFacets(ctx context.Context) (DashboardFacets, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT tags_json,doc_json,created_by FROM dashboard_docs`)
	if err != nil {
		return DashboardFacets{}, err
	}
	defer rows.Close()
	tagSet := map[string]bool{}
	dsSet := map[string]bool{}
	panelSet := map[string]bool{}
	creatorSet := map[string]bool{}
	for rows.Next() {
		var tagsJSON, docJSON, createdBy string
		if err := rows.Scan(&tagsJSON, &docJSON, &createdBy); err != nil {
			return DashboardFacets{}, err
		}
		for _, tag := range decodeStringSlice(tagsJSON) {
			if strings.TrimSpace(tag) != "" {
				tagSet[tag] = true
			}
		}
		if strings.TrimSpace(createdBy) != "" {
			creatorSet[createdBy] = true
		}
		var doc map[string]any
		if json.Unmarshal([]byte(docJSON), &doc) == nil {
			ds, panels := dashboardFacets(doc)
			for _, value := range ds {
				dsSet[value] = true
			}
			for _, value := range panels {
				panelSet[value] = true
			}
		}
	}
	if err := rows.Err(); err != nil {
		return DashboardFacets{}, err
	}
	return DashboardFacets{
		Tags:        sortedKeys(tagSet),
		Datasources: sortedKeys(dsSet),
		PanelTypes:  sortedKeys(panelSet),
		Creators:    sortedKeys(creatorSet),
	}, nil
}

func (s *Store) ListDashboardsFiltered(ctx context.Context, f DashboardListFilter) ([]DashboardSummary, int, error) {
	if f.Limit <= 0 {
		f.Limit = 50
	}
	if f.Limit > 100 {
		f.Limit = 100
	}
	if f.Offset < 0 {
		f.Offset = 0
	}
	q := strings.TrimSpace(f.Query)
	tag := strings.TrimSpace(f.Tag)
	by := strings.TrimSpace(f.CreatedBy)
	where := []string{"1=1"}
	args := []any{strings.TrimSpace(f.UserID)}
	if q != "" {
		where = append(where, `(instr(lower(d.title),lower(?))>0 OR instr(lower(d.description),lower(?))>0 OR instr(lower(d.tags_json),lower(?))>0 OR instr(lower(d.doc_json),lower(?))>0)`)
		args = append(args, q, q, q, q)
	}
	if tag != "" {
		where = append(where, "instr(lower(d.tags_json),lower(?))>0")
		args = append(args, `"`+tag+`"`)
	}
	if by != "" {
		where = append(where, "lower(d.created_by)=lower(?)")
		args = append(args, by)
	}
	rows, err := s.db.QueryContext(ctx, `SELECT d.uid,d.title,d.description,d.tags_json,d.doc_json,d.version,
		d.created_ms,d.created_by,d.updated_ms,d.updated_by,
		CASE WHEN s.user_id IS NULL THEN 0 ELSE 1 END
		FROM dashboard_docs d
		LEFT JOIN dashboard_stars s ON s.dashboard_uid=d.uid AND s.user_id=?
		WHERE `+strings.Join(where, " AND "), args...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []DashboardSummary{}
	dsNeedle := strings.ToLower(strings.TrimSpace(f.Datasource))
	panelNeedle := strings.ToLower(strings.TrimSpace(f.PanelType))
	for rows.Next() {
		var sm DashboardSummary
		var tagsJSON, docJSON string
		var starred int
		if err := rows.Scan(&sm.UID, &sm.Title, &sm.Description, &tagsJSON, &docJSON, &sm.Version,
			&sm.CreatedMs, &sm.CreatedBy, &sm.UpdatedMs, &sm.UpdatedBy, &starred); err != nil {
			return nil, 0, err
		}
		sm.Starred = starred != 0
		if f.Starred && !sm.Starred {
			continue
		}
		sm.Tags = decodeStringSlice(tagsJSON)
		var doc map[string]any
		_ = json.Unmarshal([]byte(docJSON), &doc)
		sm.PanelCount = countRenderedPanels(doc)
		sm.WarningCount, sm.ImportedFrom = importMetadata(doc)
		sm.Datasources, sm.PanelTypes = dashboardFacets(doc)
		if dsNeedle != "" && !containsFold(sm.Datasources, dsNeedle) {
			continue
		}
		if panelNeedle != "" && !containsFold(sm.PanelTypes, panelNeedle) {
			continue
		}
		out = append(out, sm)
	}
	if err := rows.Err(); err != nil {
		return nil, 0, err
	}
	sortKey := strings.ToLower(strings.TrimSpace(f.Sort))
	if sortKey == "" {
		sortKey = "updated"
	}
	desc := !strings.EqualFold(strings.TrimSpace(f.Order), "asc")
	sort.SliceStable(out, func(i, j int) bool {
		a, b := out[i], out[j]
		var less bool
		switch sortKey {
		case "title":
			less = strings.ToLower(a.Title) < strings.ToLower(b.Title)
		case "created":
			less = a.CreatedMs < b.CreatedMs
		case "starred":
			less = !a.Starred && b.Starred
		default:
			less = a.UpdatedMs < b.UpdatedMs
		}
		if desc {
			return !less
		}
		return less
	})
	total := len(out)
	if f.Offset >= total {
		return []DashboardSummary{}, total, nil
	}
	end := f.Offset + f.Limit
	if end > total {
		end = total
	}
	return out[f.Offset:end], total, nil
}

func dashboardFacets(doc map[string]any) ([]string, []string) {
	ds := map[string]bool{}
	types := map[string]bool{}
	var walk func(any)
	walk = func(v any) {
		arr, _ := v.([]any)
		for _, item := range arr {
			p, ok := item.(map[string]any)
			if !ok {
				continue
			}
			if typ := strings.ToLower(strings.TrimSpace(asString(p["type"]))); typ != "" {
				types[typ] = true
			}
			if d, ok := p["datasource"].(map[string]any); ok {
				if typ := strings.ToLower(strings.TrimSpace(asString(d["type"]))); typ != "" {
					ds[typ] = true
				}
			}
			if targets, ok := p["targets"].([]any); ok {
				for _, target := range targets {
					tm, _ := target.(map[string]any)
					if d, ok := tm["datasource"].(map[string]any); ok {
						if typ := strings.ToLower(strings.TrimSpace(asString(d["type"]))); typ != "" {
							ds[typ] = true
						}
					}
				}
			}
			if nested, ok := p["panels"]; ok {
				walk(nested)
			}
		}
	}
	walk(doc["panels"])
	return sortedKeys(ds), sortedKeys(types)
}

func sortedKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

func containsFold(values []string, needle string) bool {
	for _, v := range values {
		if strings.EqualFold(v, needle) {
			return true
		}
	}
	return false
}

func (s *Store) SetDashboardStar(ctx context.Context, uid, userID string, starred bool) error {
	uid = strings.TrimSpace(uid)
	userID = strings.TrimSpace(userID)
	if userID == "" {
		userID = "anonymous"
	}
	var exists int
	if err := s.db.QueryRowContext(ctx, "SELECT 1 FROM dashboard_docs WHERE uid=?", uid).Scan(&exists); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return ErrDashboardNotFound
		}
		return err
	}
	if starred {
		_, err := s.db.ExecContext(ctx, `INSERT INTO dashboard_stars(dashboard_uid,user_id,created_ms)
			VALUES (?,?,?) ON CONFLICT(dashboard_uid,user_id) DO NOTHING`, uid, userID, time.Now().UnixMilli())
		return err
	}
	_, err := s.db.ExecContext(ctx, "DELETE FROM dashboard_stars WHERE dashboard_uid=? AND user_id=?", uid, userID)
	return err
}

func (s *Store) IsDashboardStarred(ctx context.Context, uid, userID string) (bool, error) {
	var n int
	err := s.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM dashboard_stars WHERE dashboard_uid=? AND user_id=?",
		uid, strings.TrimSpace(userID)).Scan(&n)
	return n > 0, err
}

func (s *Store) ListDashboardVersions(ctx context.Context, uid string, limit, offset int) ([]DashboardVersionSummary, int, error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 100 {
		limit = 100
	}
	if offset < 0 {
		offset = 0
	}
	var total int
	if err := s.db.QueryRowContext(ctx, "SELECT COUNT(*) FROM dashboard_versions WHERE dashboard_uid=?", uid).Scan(&total); err != nil {
		return nil, 0, err
	}
	rows, err := s.db.QueryContext(ctx, `SELECT dashboard_uid,version,title,description,tags_json,message,created_ms,created_by
		FROM dashboard_versions WHERE dashboard_uid=? ORDER BY version DESC LIMIT ? OFFSET ?`, uid, limit, offset)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()
	out := []DashboardVersionSummary{}
	for rows.Next() {
		var v DashboardVersionSummary
		var tagsJSON string
		if err := rows.Scan(&v.DashboardUID, &v.Version, &v.Title, &v.Description, &tagsJSON, &v.Message, &v.CreatedMs, &v.CreatedBy); err != nil {
			return nil, 0, err
		}
		v.Tags = decodeStringSlice(tagsJSON)
		out = append(out, v)
	}
	return out, total, rows.Err()
}

func (s *Store) GetDashboardVersion(ctx context.Context, uid string, version int) (DashboardVersionRecord, error) {
	var v DashboardVersionRecord
	var tagsJSON, docJSON string
	err := s.db.QueryRowContext(ctx, `SELECT dashboard_uid,version,title,description,tags_json,doc_json,message,created_ms,created_by
		FROM dashboard_versions WHERE dashboard_uid=? AND version=?`, uid, version).
		Scan(&v.DashboardUID, &v.Version, &v.Title, &v.Description, &tagsJSON, &docJSON, &v.Message, &v.CreatedMs, &v.CreatedBy)
	if errors.Is(err, sql.ErrNoRows) {
		return DashboardVersionRecord{}, ErrDashboardNotFound
	}
	if err != nil {
		return DashboardVersionRecord{}, err
	}
	v.Tags = decodeStringSlice(tagsJSON)
	if err := json.Unmarshal([]byte(docJSON), &v.Doc); err != nil {
		return DashboardVersionRecord{}, fmt.Errorf("decode dashboard version: %w", err)
	}
	v.Doc["version"] = v.Version
	return v, nil
}

func (s *Store) RestoreDashboardVersion(ctx context.Context, uid string, version, expectedVersion int, by string) (DashboardRecord, error) {
	old, err := s.GetDashboardVersion(ctx, uid, version)
	if err != nil {
		return DashboardRecord{}, err
	}
	doc := cloneAnyMap(old.Doc)
	doc["version"] = expectedVersion
	return s.UpdateDashboardWithMessage(ctx, uid, expectedVersion, doc, old.Title, old.Description, old.Tags, by,
		fmt.Sprintf("恢复自版本 %d", version))
}

func (s *Store) CloneDashboard(ctx context.Context, uid, by string) (DashboardRecord, error) {
	src, err := s.GetDashboard(ctx, uid)
	if err != nil {
		return DashboardRecord{}, err
	}
	doc := cloneAnyMap(src.Doc)
	doc["uid"] = newDashboardUID()
	title := src.Title + "（副本）"
	if len([]rune(title)) > 64 {
		title = string([]rune(title)[:64])
	}
	doc["title"] = title
	doc["version"] = 1
	return s.CreateDashboard(ctx, doc, title, src.Description, append([]string{}, src.Tags...), by)
}

func (s *Store) DashboardReferences(ctx context.Context, metric string) ([]DashboardReference, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT uid,title,version,updated_ms,doc_json FROM dashboard_docs ORDER BY updated_ms DESC`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	pattern := regexp.MustCompile(`(^|[^A-Za-z0-9_:])` + regexp.QuoteMeta(metric) + `([^A-Za-z0-9_:]|$)`)
	out := []DashboardReference{}
	for rows.Next() {
		var ref DashboardReference
		var docJSON string
		if err := rows.Scan(&ref.UID, &ref.Title, &ref.Version, &ref.UpdatedMs, &docJSON); err != nil {
			return nil, err
		}
		if !pattern.MatchString(docJSON) {
			continue
		}
		out = append(out, ref)
	}
	return out, rows.Err()
}

func cloneAnyMap(in map[string]any) map[string]any {
	raw, _ := json.Marshal(in)
	var out map[string]any
	_ = json.Unmarshal(raw, &out)
	if out == nil {
		out = map[string]any{}
	}
	return out
}
