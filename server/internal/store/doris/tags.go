package doris

import (
	"context"
	"fmt"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

var _ store.Tagger = (*DB)(nil)

// AddTag 幂等。Doris 没有跨语句事务：先数配额再写；并发下可能略微超过上限，
// 但标签是低频人工操作，可接受。
func (d *DB) AddTag(ctx context.Context, targetType, targetID, tag, createdBy string, atMs int64) error {
	if atMs == 0 {
		atMs = time.Now().UnixMilli()
	}
	var exists int
	if err := d.db.QueryRowContext(ctx,
		"SELECT COUNT(*) FROM `object_tags` WHERE `target_type`=? AND `target_id`=? AND `tag`=?",
		targetType, targetID, tag).Scan(&exists); err != nil {
		return fmt.Errorf("doris: tag exists: %w", err)
	}
	if exists == 0 {
		var n int
		if err := d.db.QueryRowContext(ctx,
			"SELECT COUNT(*) FROM `object_tags` WHERE `target_type`=? AND `target_id`=?",
			targetType, targetID).Scan(&n); err != nil {
			return fmt.Errorf("doris: tag quota: %w", err)
		}
		if n >= store.MaxTagsPerObject {
			return store.ErrTagLimit
		}
	}
	_, err := d.db.ExecContext(ctx,
		"INSERT INTO `object_tags` (`target_type`,`target_id`,`tag`,`created_ms`,`created_by`) VALUES (?,?,?,?,?)",
		targetType, targetID, tag, atMs, createdBy)
	if err != nil {
		return fmt.Errorf("doris: add tag: %w", err)
	}
	return nil
}

func (d *DB) RemoveTag(ctx context.Context, targetType, targetID, tag string) error {
	_, err := d.db.ExecContext(ctx,
		"DELETE FROM `object_tags` WHERE `target_type`=? AND `target_id`=? AND `tag`=?",
		targetType, targetID, tag)
	if err != nil {
		return fmt.Errorf("doris: remove tag: %w", err)
	}
	return nil
}

func (d *DB) TagsForObjects(ctx context.Context, targetType string, ids []string) (map[string][]string, error) {
	out := make(map[string][]string, len(ids))
	wanted := make([]string, 0, len(ids))
	for _, id := range ids {
		if _, seen := out[id]; seen {
			continue
		}
		out[id] = []string{}
		wanted = append(wanted, id)
	}
	if len(wanted) == 0 {
		return out, nil
	}
	q := "SELECT `target_id`,`tag` FROM `object_tags` WHERE `target_type`=? AND `target_id` IN (" +
		placeholders(len(wanted)) + ") ORDER BY `target_id`, `tag`"
	rows, err := d.db.QueryContext(ctx, q, append([]any{targetType}, anySlice(wanted)...)...)
	if err != nil {
		return nil, fmt.Errorf("doris: tags for objects: %w", err)
	}
	defer rows.Close()
	for rows.Next() {
		var id, tag string
		if err := rows.Scan(&id, &tag); err != nil {
			return nil, err
		}
		out[id] = append(out[id], tag)
	}
	return out, rows.Err()
}

func (d *DB) TopTags(ctx context.Context, targetType string, limit int) ([]store.TagCount, error) {
	if limit <= 0 || limit > 200 {
		limit = 20
	}
	rows, err := d.db.QueryContext(ctx,
		"SELECT `tag`, COUNT(*) AS n FROM `object_tags` WHERE `target_type`=? GROUP BY `tag` ORDER BY n DESC, `tag` ASC LIMIT "+
			fmt.Sprint(limit), targetType)
	if err != nil {
		return nil, fmt.Errorf("doris: top tags: %w", err)
	}
	defer rows.Close()
	out := []store.TagCount{}
	for rows.Next() {
		var r store.TagCount
		if err := rows.Scan(&r.Tag, &r.Count); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, rows.Err()
}
