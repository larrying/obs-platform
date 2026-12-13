package doris

import (
	"fmt"

	"github.com/obsplatform/obs/server/internal/store"
)

// guardListWindow 是列表接口的时间窗护栏：列表页不需要扫 90 天。
// 明细列表超过 30 天且没有收窄条件时直接拒绝，避免一条 URL 打满 BE。
const maxListWindowMs = 30 * 24 * 3600 * 1000

func guardListWindow(f store.Filter) error {
	if f.TraceID != "" || len(f.TraceIDs) > 0 || f.Session != "" {
		return nil
	}
	if f.ToMs-f.FromMs > maxListWindowMs && f.Service == "" && f.Namespace == "" && f.App == "" && f.Agent == "" {
		days := (f.ToMs - f.FromMs) / (24 * 3600 * 1000)
		return fmt.Errorf("明细列表时间窗最多 30 天（当前 %d 天且未按 service/namespace/app 收窄）；请缩小窗口或加过滤条件", days)
	}
	return nil
}
