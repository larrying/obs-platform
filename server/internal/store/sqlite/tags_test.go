package sqlite

import (
	"context"
	"errors"
	"strconv"
	"testing"

	"github.com/obsplatform/obs/server/internal/store"
)

// 重复打同一个标签不报错，也不多出一行：label 表的主键是
// (target_type, target_id, tag)，重复写就是一条 DO NOTHING 的幂等写。
func TestAddTagIdempotent(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()

	for i := 0; i < 3; i++ {
		if err := db.AddTag(ctx, "trace", "t-1", "线上问题", "alice", 1700000000000); err != nil {
			t.Fatalf("add #%d: %v", i, err)
		}
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM object_tags WHERE target_type='trace' AND target_id='t-1'`); n != 1 {
		t.Fatalf("rows = %d, want 1（重复打标签必须幂等）", n)
	}
	var by string
	if err := db.r.QueryRowContext(ctx,
		`SELECT created_by FROM object_tags WHERE target_type='trace' AND target_id='t-1' AND tag='线上问题'`).Scan(&by); err != nil {
		t.Fatalf("read created_by: %v", err)
	}
	if by != "alice" {
		t.Errorf("created_by = %q, want alice", by)
	}

	// 不同 target_type 是不同对象空间：同名的 trace 与 prompt 互不干扰。
	if err := db.AddTag(ctx, "prompt", "t-1", "线上问题", "bob", 0); err != nil {
		t.Fatalf("add prompt tag: %v", err)
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM object_tags WHERE target_id='t-1'`); n != 2 {
		t.Errorf("rows = %d, want 2", n)
	}
}

// 单对象上限 20：第 21 个标签返回 ErrTagLimit；已经满了时再打一个已存在的
// 标签仍然成功（幂等优先于配额，否则重试会莫名失败）。
func TestAddTagLimit(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()

	for i := 0; i < store.MaxTagsPerObject; i++ {
		if err := db.AddTag(ctx, "trace", "t-cap", "tag-"+strconv.Itoa(i), "a", 0); err != nil {
			t.Fatalf("add #%d: %v", i, err)
		}
	}
	err := db.AddTag(ctx, "trace", "t-cap", "tag-overflow", "a", 0)
	if !errors.Is(err, store.ErrTagLimit) {
		t.Fatalf("21st tag err = %v, want ErrTagLimit", err)
	}
	if n := countSQL(t, db, `SELECT COUNT(*) FROM object_tags WHERE target_type='trace' AND target_id='t-cap'`); n != store.MaxTagsPerObject {
		t.Fatalf("rows = %d, want %d（超限的标签不能落库）", n, store.MaxTagsPerObject)
	}
	// 满了以后重复打第 1 个标签：幂等，不算新配额。
	if err := db.AddTag(ctx, "trace", "t-cap", "tag-0", "a", 0); err != nil {
		t.Fatalf("re-add existing tag at limit: %v", err)
	}
	// 别的对象不受影响。
	if err := db.AddTag(ctx, "trace", "t-other", "tag-ok", "a", 0); err != nil {
		t.Fatalf("add on other object: %v", err)
	}
}

// 批量读：返回的 map 覆盖所有请求 id（没有标签的是空切片），每个 id 的标签
// 按字典序，重复 id 不会让结果里出现重复标签。
func TestTagsForObjectsBulk(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()

	for _, tg := range []struct{ id, tag string }{
		{"t-b", "zeta"}, {"t-b", "alpha"}, {"t-a", "beta"}, {"t-c", "gamma"},
	} {
		if err := db.AddTag(ctx, "trace", tg.id, tg.tag, "a", 0); err != nil {
			t.Fatalf("add %s/%s: %v", tg.id, tg.tag, err)
		}
	}
	// prompt 上的同名标签不能漏进 trace 的结果。
	if err := db.AddTag(ctx, "prompt", "t-a", "prompt-only", "a", 0); err != nil {
		t.Fatalf("add prompt tag: %v", err)
	}

	got, err := db.TagsForObjects(ctx, "trace", []string{"t-b", "t-a", "t-empty", "t-b"})
	if err != nil {
		t.Fatalf("TagsForObjects: %v", err)
	}
	if len(got) != 3 {
		t.Fatalf("map size = %d, want 3 (%v)", len(got), got)
	}
	wantB := []string{"alpha", "zeta"}
	if len(got["t-b"]) != 2 || got["t-b"][0] != wantB[0] || got["t-b"][1] != wantB[1] {
		t.Errorf("t-b = %v, want %v（按字典序）", got["t-b"], wantB)
	}
	if len(got["t-a"]) != 1 || got["t-a"][0] != "beta" {
		t.Errorf("t-a = %v, want [beta]", got["t-a"])
	}
	if list, ok := got["t-empty"]; !ok || list == nil || len(list) != 0 {
		t.Errorf("t-empty = %v (present=%v), want 空切片", list, ok)
	}

	// 空 id 列表不查库，直接回空 map。
	empty, err := db.TagsForObjects(ctx, "trace", nil)
	if err != nil || len(empty) != 0 {
		t.Fatalf("empty query = %v, %v", empty, err)
	}
}

// /tags/top 的口径：同一 target_type 下按对象数倒序，同数按标签字典序
// （顺序稳定，筛选建议列表不会每次刷新都跳）。
func TestTopTags(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()

	// 线上问题：3 个对象；待复核：2 个对象；b-tag / a-tag 各 1 个（同数看字典序）。
	for _, tg := range []struct{ id, tag string }{
		{"t1", "线上问题"}, {"t1", "待复核"}, {"t1", "b-tag"},
		{"t2", "线上问题"}, {"t2", "待复核"}, {"t2", "a-tag"},
		{"t3", "线上问题"},
	} {
		if err := db.AddTag(ctx, "trace", tg.id, tg.tag, "a", 0); err != nil {
			t.Fatalf("add %s/%s: %v", tg.id, tg.tag, err)
		}
	}
	// 另一个 target_type 的标签不参与排序。
	if err := db.AddTag(ctx, "dataset", "d1", "线上问题", "a", 0); err != nil {
		t.Fatalf("add dataset tag: %v", err)
	}

	got, err := db.TopTags(ctx, "trace", 10)
	if err != nil {
		t.Fatalf("TopTags: %v", err)
	}
	want := []store.TagCount{
		{Tag: "线上问题", Count: 3}, {Tag: "待复核", Count: 2},
		{Tag: "a-tag", Count: 1}, {Tag: "b-tag", Count: 1},
	}
	if len(got) != len(want) {
		t.Fatalf("rows = %+v, want %+v", got, want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("row %d = %+v, want %+v（全量 %+v）", i, got[i], want[i], got)
		}
	}

	limited, err := db.TopTags(ctx, "trace", 2)
	if err != nil || len(limited) != 2 || limited[0].Tag != "线上问题" {
		t.Fatalf("limit=2 = %+v, %v", limited, err)
	}
	// 没有标签的 target_type 回空列表（不是 null）。
	none, err := db.TopTags(ctx, "prompt", 0)
	if err != nil {
		t.Fatalf("TopTags prompt: %v", err)
	}
	if none == nil || len(none) != 0 {
		t.Fatalf("prompt tags = %v, want 空列表", none)
	}
}

// 删标签幂等：删掉之后读不到；再删一次仍然不报错。
func TestRemoveTag(t *testing.T) {
	db := newDB(t)
	ctx := context.Background()

	if err := db.AddTag(ctx, "trace", "t-del", "待复核", "a", 0); err != nil {
		t.Fatalf("add: %v", err)
	}
	if err := db.RemoveTag(ctx, "trace", "t-del", "待复核"); err != nil {
		t.Fatalf("remove: %v", err)
	}
	got, err := db.TagsForObjects(ctx, "trace", []string{"t-del"})
	if err != nil {
		t.Fatalf("TagsForObjects: %v", err)
	}
	if len(got["t-del"]) != 0 {
		t.Fatalf("tags = %v, want 空", got["t-del"])
	}
	if err := db.RemoveTag(ctx, "trace", "t-del", "待复核"); err != nil {
		t.Fatalf("second remove: %v", err)
	}
}
