package sqlite

import (
	"context"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// 对象标签（B2）。表由 schemaSQL 建（CREATE TABLE IF NOT EXISTS），老库在下次
// Open 时就有，不需要 ALTER 步骤——和 ai_token_spend 一样的取舍。
//
// 三个方法都走写连接 d.w：AddTag 要在同一个事务里「数一遍 + 写一行」，
// 读连接（query_only）看不到未提交的事务，配额判断必须和写在一起。

var _ store.Tagger = (*DB)(nil)

// AddTag 幂等：同一 (target_type, target_id, tag) 重复写不报错，也不占新配额。
func (d *DB) AddTag(ctx context.Context, targetType, targetID, tag, createdBy string, atMs int64) error {
	if atMs == 0 {
		atMs = time.Now().UnixMilli()
	}
	tx, err := d.w.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()

	var exists int
	if err := tx.QueryRowContext(ctx,
		`SELECT COUNT(*) FROM object_tags WHERE target_type=? AND target_id=? AND tag=?`,
		targetType, targetID, tag).Scan(&exists); err != nil {
		return err
	}
	if exists == 0 {
		var n int
		if err := tx.QueryRowContext(ctx,
			`SELECT COUNT(*) FROM object_tags WHERE target_type=? AND target_id=?`,
			targetType, targetID).Scan(&n); err != nil {
			return err
		}
		if n >= store.MaxTagsPerObject {
			return store.ErrTagLimit
		}
	}
	if _, err := tx.ExecContext(ctx,
		`INSERT INTO object_tags (target_type, target_id, tag, created_ms, created_by)
		 VALUES (?,?,?,?,?)
		 ON CONFLICT(target_type, target_id, tag) DO NOTHING`,
		targetType, targetID, tag, atMs, createdBy); err != nil {
		return err
	}
	return tx.Commit()
}

// RemoveTag 幂等：标签本来就不存在时返回 nil（删两次不算错）。
func (d *DB) RemoveTag(ctx context.Context, targetType, targetID, tag string) error {
	_, err := d.w.ExecContext(ctx,
		`DELETE FROM object_tags WHERE target_type=? AND target_id=? AND tag=?`,
		targetType, targetID, tag)
	return err
}

// TagsForObjects 一次查一批对象的标签。请求里没有标签的 id 也在结果里（空切片）：
// 前端拿到的 map 与它发出去的 id 集合一一对应，不用再补默认值。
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
	q := `SELECT target_id, tag FROM object_tags
		WHERE target_type=? AND target_id IN (` + placeholders(len(wanted)) + `)
		ORDER BY target_id, tag`
	rows, err := d.r.QueryContext(ctx, q, append([]any{targetType}, toAny(wanted)...)...)
	if err != nil {
		return nil, err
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

// TopTags 按使用次数倒序；次数相同的按标签字典序，让「筛选建议」的列表在
// 数据不变时点击前后顺序也不变（否则每次刷新都在跳）。
func (d *DB) TopTags(ctx context.Context, targetType string, limit int) ([]store.TagCount, error) {
	if limit <= 0 || limit > 200 {
		limit = 20
	}
	rows, err := d.r.QueryContext(ctx,
		`SELECT tag, COUNT(*) AS n FROM object_tags
		 WHERE target_type=?
		 GROUP BY tag ORDER BY n DESC, tag ASC LIMIT ?`, targetType, limit)
	if err != nil {
		return nil, err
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
