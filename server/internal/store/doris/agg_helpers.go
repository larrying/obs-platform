package doris

import (
	"context"
	"fmt"
	"math"
)

// pctFromHist 从 16 个直方图桶估算分位（桶内线性插值）。
// 与 SQLite pctFromHist 同口径；精确分位仍由调用方在短窗口用明细窗口函数覆盖。
func pctFromHist(counts []int64, p float64) float64 {
	var total int64
	for _, c := range counts {
		total += c
	}
	if total == 0 {
		return 0
	}
	target := float64(total) * p
	var cum float64
	for i, c := range counts {
		if c == 0 {
			continue
		}
		next := cum + float64(c)
		if next >= target {
			lo := 0.0
			if i > 0 {
				lo = histEdges[i-1]
			}
			hi := 1e9
			if i < len(histEdges) {
				hi = histEdges[i]
			}
			frac := (target - cum) / float64(c)
			if frac < 0 {
				frac = 0
			}
			if frac > 1 {
				frac = 1
			}
			return math.Round(lo + (hi-lo)*frac)
		}
		cum = next
	}
	return histEdges[len(histEdges)-1]
}

// rollupFence 返回已完成的最后一分钟（rollup_minute 的最大 bucket）。
// 查询窗口完全早于 fence 时可安全读聚合表；跨过 fence 的尾部必须回退明细。
func (d *DB) rollupFence(ctx context.Context) (int64, error) {
	var fence int64
	if err := d.db.QueryRowContext(ctx, "SELECT IFNULL(MAX(`bucket_ms`),0) FROM `rollup_minute`").Scan(&fence); err != nil {
		return 0, fmt.Errorf("doris: rollup fence: %w", err)
	}
	return fence, nil
}
