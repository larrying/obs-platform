package control

import (
	"context"
	"database/sql"
	"errors"
	"time"
)

var ErrMetricOverlayNotFound = errors.New("metric overlay not found")

type MetricOverlay struct {
	Source                 string  `json:"source"`
	Metric                 string  `json:"metric"`
	Description            *string `json:"description"`
	Unit                   *string `json:"unit"`
	Alias                  *string `json:"alias"`
	PreferredVisualization *string `json:"preferred_visualization"`
	UpdatedMs              int64   `json:"updated_ms"`
	UpdatedBy              string  `json:"updated_by"`
}

func (s *Store) GetMetricOverlay(ctx context.Context, source, metric string) (MetricOverlay, error) {
	var o MetricOverlay
	var desc, unit, alias, viz sql.NullString
	err := s.db.QueryRowContext(ctx, `SELECT source,metric,description,unit,alias,preferred_visualization,updated_ms,updated_by
		FROM metric_overlays WHERE source=? AND metric=?`, source, metric).
		Scan(&o.Source, &o.Metric, &desc, &unit, &alias, &viz, &o.UpdatedMs, &o.UpdatedBy)
	if errors.Is(err, sql.ErrNoRows) {
		return MetricOverlay{}, ErrMetricOverlayNotFound
	}
	if err != nil {
		return MetricOverlay{}, err
	}
	o.Description, o.Unit, o.Alias, o.PreferredVisualization = nullStringPtr(desc), nullStringPtr(unit), nullStringPtr(alias), nullStringPtr(viz)
	return o, nil
}

func (s *Store) ListMetricOverlays(ctx context.Context, source string) ([]MetricOverlay, error) {
	rows, err := s.db.QueryContext(ctx, `SELECT source,metric,description,unit,alias,preferred_visualization,updated_ms,updated_by
		FROM metric_overlays WHERE source=? ORDER BY metric`, source)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := []MetricOverlay{}
	for rows.Next() {
		var o MetricOverlay
		var desc, unit, alias, viz sql.NullString
		if err := rows.Scan(&o.Source, &o.Metric, &desc, &unit, &alias, &viz, &o.UpdatedMs, &o.UpdatedBy); err != nil {
			return nil, err
		}
		o.Description, o.Unit, o.Alias, o.PreferredVisualization = nullStringPtr(desc), nullStringPtr(unit), nullStringPtr(alias), nullStringPtr(viz)
		out = append(out, o)
	}
	return out, rows.Err()
}

func (s *Store) UpsertMetricOverlay(ctx context.Context, o MetricOverlay, by string) (MetricOverlay, error) {
	o.UpdatedMs = time.Now().UnixMilli()
	o.UpdatedBy = by
	_, err := s.db.ExecContext(ctx, `INSERT INTO metric_overlays
		(source,metric,description,unit,alias,preferred_visualization,updated_ms,updated_by)
		VALUES (?,?,?,?,?,?,?,?)
		ON CONFLICT(source,metric) DO UPDATE SET
		  description=excluded.description, unit=excluded.unit, alias=excluded.alias,
		  preferred_visualization=excluded.preferred_visualization,
		  updated_ms=excluded.updated_ms, updated_by=excluded.updated_by`,
		o.Source, o.Metric, nullableString(o.Description), nullableString(o.Unit),
		nullableString(o.Alias), nullableString(o.PreferredVisualization), o.UpdatedMs, by)
	if err != nil {
		return MetricOverlay{}, err
	}
	return o, nil
}

func (s *Store) DeleteMetricOverlay(ctx context.Context, source, metric string) error {
	res, err := s.db.ExecContext(ctx, "DELETE FROM metric_overlays WHERE source=? AND metric=?", source, metric)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return ErrMetricOverlayNotFound
	}
	return nil
}

func nullStringPtr(v sql.NullString) *string {
	if !v.Valid {
		return nil
	}
	s := v.String
	return &s
}

func nullableString(v *string) any {
	if v == nil {
		return nil
	}
	return *v
}
