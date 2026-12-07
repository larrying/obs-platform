package clickhouse

import (
	"encoding/json"
	"strings"
	"testing"
)

// insert 的列清单与 spanRow 的 json tag 必须一一对应：FORMAT JSONEachRow 按列名
// 取 JSON 字段，任何一边少了列，那一列就会静默写成空值（历史上丢的就是后加的
// span_kind / prompt_* 这类列，线上表现为"字段永远为空"）。这个用例把两者钉在一起。
func TestSpanRowMatchesInsertColumns(t *testing.T) {
	raw, err := json.Marshal(spanRow{})
	if err != nil {
		t.Fatalf("marshal spanRow: %v", err)
	}
	var row map[string]json.RawMessage
	if err := json.Unmarshal(raw, &row); err != nil {
		t.Fatalf("unmarshal: %v", err)
	}
	cols := map[string]bool{}
	for _, c := range strings.Split(spanColumns, ",") {
		cols[strings.TrimSpace(c)] = true
	}
	if len(cols) != len(row) {
		t.Errorf("列数不一致：spanColumns %d 列，spanRow %d 个字段", len(cols), len(row))
	}
	for c := range cols {
		if _, ok := row[c]; !ok {
			t.Errorf("spanColumns 有列 %q，spanRow 没有对应 json 字段", c)
		}
	}
	for k := range row {
		if !cols[k] {
			t.Errorf("spanRow 有字段 %q，spanColumns 里没有（写了也进不了库）", k)
		}
	}
}

// 建表 DDL 必须带 span_kind，否则 insert（列清单里有它）会在 CH 上报
// UNKNOWN_IDENTIFIER，整批写入失败。
func TestSpansDDLHasSpanKind(t *testing.T) {
	stmts := splitStatements(singleSchema)
	for _, s := range stmts {
		if !strings.HasPrefix(s, "CREATE TABLE IF NOT EXISTS obs.spans") {
			continue
		}
		if !strings.Contains(s, "span_kind") {
			t.Fatalf("obs.spans 的 CREATE TABLE 缺少 span_kind 列")
		}
		return
	}
	t.Fatal("没找到 obs.spans 的 CREATE TABLE 语句")
}
