package attrmap

import (
	"context"
	"errors"
	"log"

	"github.com/obsplatform/obs/server/internal/control"
)

// SettingKey 是控制面里存整份映射文档的 key（settings 表的 JSON 文档）。
const SettingKey = "obs_attr_mapping"

// ErrNoControl 表示控制面不可用：映射必须落盘，不能只改内存。
var ErrNoControl = errors.New("控制面不可用：映射配置需要落盘")

// Load 读回持久化的文档。
//
// 每次调用都读控制面而不是启动时拍一份快照：映射只在配置页读写，没有摄入热路径，
// 读穿能保证重启后、保存后、多实例之间看到的都是同一份配置。控制面不可用、
// 从未保存过、或文档损坏时都返回**空配置**而不是错误 —— 页面上显示空列表，
// 不把"还没配"报成故障。
func Load(ctx context.Context, ctl *control.Store) Doc {
	if ctl == nil {
		return Doc{Groups: []Group{}}
	}
	var doc Doc
	ok, err := ctl.GetJSONSetting(ctx, SettingKey, &doc)
	if err != nil {
		log.Printf("attr mapping: %v", err)
		return Doc{Groups: []Group{}}
	}
	if !ok || doc.Groups == nil {
		return Doc{Groups: []Group{}}
	}
	return doc
}

// Save 落盘一份（已通过 Normalize 的）文档，整体替换。
func Save(ctx context.Context, ctl *control.Store, groups []Group) error {
	if ctl == nil {
		return ErrNoControl
	}
	return ctl.SetJSONSetting(ctx, SettingKey, Doc{Groups: groups})
}
