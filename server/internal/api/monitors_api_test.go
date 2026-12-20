package api

import "testing"

func TestAppendMonitorHistoryCapsAtLimit(t *testing.T) {
	var hist []monitorHistoryPoint
	for i := 0; i < monitorHistoryLimit+10; i++ {
		hist = appendMonitorHistory(hist, monitorHistoryPoint{TsMs: int64(i)})
	}
	if len(hist) != monitorHistoryLimit {
		t.Fatalf("len = %d, want %d", len(hist), monitorHistoryLimit)
	}
	if hist[0].TsMs != 10 || hist[len(hist)-1].TsMs != int64(monitorHistoryLimit+9) {
		t.Fatalf("window = %d..%d, want 10..%d", hist[0].TsMs, hist[len(hist)-1].TsMs, monitorHistoryLimit+9)
	}
}
