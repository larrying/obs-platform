package api

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
	"github.com/obsplatform/obs/server/internal/store/sqlite"
)

// newHistoryTestServer 用一个真实 SQLite 数据面：告警历史就是 alerts 表上的查询，
// 只有真库才能测到“时间窗 / severity / limit”的 SQL 口径。
func newHistoryTestServer(t *testing.T) *Server {
	t.Helper()
	db, err := sqlite.Open(filepath.Join(t.TempDir(), "obs.db"), 4, 8192, 5*time.Second)
	if err != nil {
		t.Fatalf("open sqlite: %v", err)
	}
	t.Cleanup(func() { db.Close() })
	return &Server{st: db}
}

type alertHistoryDoc struct {
	Items []store.AlertHistoryRow `json:"items"`
	Total int                     `json:"total"`
}

type alertHistoryDetail struct {
	Alert  store.AlertHistoryRow `json:"alert"`
	Events []alertHistoryEvent   `json:"events"`
}

func getHistory(t *testing.T, s *Server, query string) alertHistoryDoc {
	t.Helper()
	rec := controlRequest(t, s.handleAlertHistory, http.MethodGet, "/api/v1/alert-history?"+query, "", nil)
	if rec.Code != http.StatusOK {
		t.Fatalf("alert-history status = %d, body = %s", rec.Code, rec.Body.String())
	}
	var doc alertHistoryDoc
	if err := json.Unmarshal(rec.Body.Bytes(), &doc); err != nil {
		t.Fatalf("decode alert-history: %v (%s)", err, rec.Body.String())
	}
	return doc
}

// 时间窗 + severity + 规则 scope 里的 service：三个过滤条件都要真的作用在 SQL 上，
// 而不是查全表再在内存里筛（那样 total 会和 items 打架）。
func TestAlertHistoryWindowAndSeverityFilter(t *testing.T) {
	s := newHistoryTestServer(t)
	st := s.st
	ctx := context.Background()
	base := time.Now().Truncate(time.Minute).UnixMilli()

	// 规则带 scope.service：历史行的 service 只能从这里来（alerts 表没有这一列）
	if err := st.SaveAlertRule(ctx, &store.AlertRule{ID: "rule_err", Tenant: "default",
		Name: "错误率过高", Metric: "error_rate", Comparator: ">", Threshold: 15,
		WindowS: 300, Severity: "critical", Enabled: true,
		Scope: map[string]string{"service": "checkout-api", "namespace": "sys_pay", "env": "prod"}}); err != nil {
		t.Fatalf("save rule: %v", err)
	}
	mk := func(id, ruleID, name, severity, status string, started, ended int64) {
		t.Helper()
		if err := st.SaveAlert(ctx, &store.Alert{ID: id, RuleID: ruleID, RuleName: name,
			Tenant: "default", Title: name, Severity: severity, Status: status,
			Message: "窗口内错误率越界", StartedMs: started, EndedMs: ended}); err != nil {
			t.Fatalf("save alert %s: %v", id, err)
		}
	}
	mk("al_old", "rule_err", "错误率过高", "critical", "closed", base-30*60_000, base-20*60_000)
	mk("al_mid", "rule_err", "错误率过高", "warning", "open", base-10*60_000, 0)
	mk("al_new", "rule_p95", "P95 延迟劣化", "critical", "open", base-60_000, 0)

	q := "from=" + strconv.FormatInt(base-3600_000, 10) + "&to=" + strconv.FormatInt(base, 10)
	all := getHistory(t, s, q+"&status=all")
	if all.Total != 3 || len(all.Items) != 3 {
		t.Fatalf("整窗 = %+v, want 3 条", all)
	}
	// 倒序：最新的在最前
	if all.Items[0].ID != "al_new" || all.Items[2].ID != "al_old" {
		t.Errorf("应按 started_ms 倒序, got %v %v %v", all.Items[0].ID, all.Items[1].ID, all.Items[2].ID)
	}
	// resolved_ms 就是 ended_ms；未结束的必须是 0（不能按“现在”推算）
	if all.Items[0].ResolvedMs != 0 || all.Items[2].ResolvedMs != base-20*60_000 {
		t.Errorf("resolved_ms 错误: open=%d closed=%d", all.Items[0].ResolvedMs, all.Items[2].ResolvedMs)
	}
	if got := all.Items[1].Service; got != "checkout-api" {
		t.Errorf("service = %q, want 规则 scope 里的 checkout-api", got)
	}
	if got := all.Items[1]; got.Namespace != "sys_pay" || got.Env != "prod" {
		t.Errorf("namespace/env = %q/%q, want sys_pay/prod", got.Namespace, got.Env)
	}

	// 时间窗：只留最近 15 分钟 → 2 条
	if d := getHistory(t, s, "from="+strconv.FormatInt(base-15*60_000, 10)+"&to="+strconv.FormatInt(base, 10)); d.Total != 2 {
		t.Errorf("15 分钟窗 total = %d, want 2", d.Total)
	}
	// severity 过滤：critical 2 条，warning 1 条
	if d := getHistory(t, s, q+"&severity=critical"); d.Total != 2 {
		t.Errorf("severity=critical total = %d, want 2", d.Total)
	}
	if d := getHistory(t, s, q+"&severity=warning"); d.Total != 1 || d.Items[0].ID != "al_mid" {
		t.Errorf("severity=warning = %+v, want 只有 al_mid", d)
	}
	// 逗号分隔多级别
	if d := getHistory(t, s, q+"&severity=warning,critical"); d.Total != 3 {
		t.Errorf("severity=warning,critical total = %d, want 3", d.Total)
	}
}

// limit 上限：>500 归一到 500（不报错），但 total 仍是真实总数——
// 页面靠这个区分“翻完了”和“被截断了”。
func TestAlertHistoryLimitClampedTo500(t *testing.T) {
	s := newHistoryTestServer(t)
	ctx := context.Background()
	base := time.Now().Truncate(time.Minute).UnixMilli()
	const n = historyLimitMax + 1
	for i := 0; i < n; i++ {
		if err := s.st.SaveAlert(ctx, &store.Alert{
			ID: fmt.Sprintf("al_bulk_%03d", i), RuleID: "rule_err", RuleName: "错误率过高",
			Tenant: "default", Title: "错误率过高", Severity: "critical", Status: "open",
			StartedMs: base - int64(i)*60_000,
		}); err != nil {
			t.Fatalf("save alert %d: %v", i, err)
		}
	}

	d := getHistory(t, s, fmt.Sprintf("from=%d&to=%d&limit=1000",
		base-48*3600_000, base+60_000))
	if len(d.Items) != historyLimitMax {
		t.Errorf("items = %d, want %d（limit>500 归一到 500）", len(d.Items), historyLimitMax)
	}
	if d.Total != n {
		t.Errorf("total = %d, want %d（不受 limit 限制）", d.Total, n)
	}

	// 小 limit 也照办
	if d := getHistory(t, s, fmt.Sprintf("from=%d&to=%d&limit=7",
		base-48*3600_000, base+60_000)); len(d.Items) != 7 || d.Total != n {
		t.Errorf("limit=7 → items=%d total=%d", len(d.Items), d.Total)
	}
	// 非法 limit 明确 400，不悄悄用默认值
	rec := controlRequest(t, s.handleAlertHistory, http.MethodGet, "/api/v1/alert-history?limit=0", "", nil)
	if rec.Code != http.StatusBadRequest {
		t.Errorf("limit=0 status = %d, want 400", rec.Code)
	}
}

// 详情：库里没有事件表 → 只给有据可查的事件。created 一定有；
// resolved 只在 ended_ms>0 时出现（绝不编造恢复时间）。
func TestAlertHistoryDetailTimeline(t *testing.T) {
	s := newHistoryTestServer(t)
	ctx := context.Background()
	base := time.Now().Truncate(time.Minute).UnixMilli()
	if err := s.st.SaveAlert(ctx, &store.Alert{ID: "al_open", RuleID: "rule_err",
		RuleName: "错误率过高", Tenant: "default", Title: "错误率过高", Severity: "critical",
		Status: "open", Message: "当前值 23%，阈值 > 15%", StartedMs: base - 5*60_000}); err != nil {
		t.Fatalf("save open alert: %v", err)
	}
	if err := s.st.SaveAlert(ctx, &store.Alert{ID: "al_closed", RuleID: "rule_err",
		RuleName: "错误率过高", Tenant: "default", Title: "错误率过高", Severity: "warning",
		Status: "closed", Message: "已恢复", StartedMs: base - 30*60_000, EndedMs: base - 25*60_000}); err != nil {
		t.Fatalf("save closed alert: %v", err)
	}

	detail := func(id string) alertHistoryDetail {
		t.Helper()
		rec := controlRequest(t, s.handleAlertHistoryByID, http.MethodGet,
			"/api/v1/alert-history/"+id, "", map[string]string{"id": id})
		if rec.Code != http.StatusOK {
			t.Fatalf("detail %s status = %d (%s)", id, rec.Code, rec.Body.String())
		}
		var d alertHistoryDetail
		if err := json.Unmarshal(rec.Body.Bytes(), &d); err != nil {
			t.Fatalf("decode detail: %v", err)
		}
		return d
	}

	open := detail("al_open")
	if open.Alert.ID != "al_open" || open.Alert.ResolvedMs != 0 {
		t.Fatalf("open 详情 = %+v", open.Alert)
	}
	if len(open.Events) != 1 || open.Events[0].Type != "created" || open.Events[0].TsMs != base-5*60_000 {
		t.Errorf("未恢复的告警只应有 created 事件: %+v", open.Events)
	}

	closed := detail("al_closed")
	if closed.Alert.ResolvedMs != base-25*60_000 {
		t.Errorf("resolved_ms = %d, want %d", closed.Alert.ResolvedMs, base-25*60_000)
	}
	if len(closed.Events) != 2 || closed.Events[1].Type != "resolved" ||
		closed.Events[1].TsMs != base-25*60_000 {
		t.Errorf("已恢复的告警应有 created + resolved: %+v", closed.Events)
	}

	row := controlRequest(t, s.handleAlertHistoryByID, http.MethodGet,
		"/api/v1/alert-history/al_missing", "", map[string]string{"id": "al_missing"})
	if row.Code != http.StatusNotFound {
		t.Errorf("不存在的告警 status = %d, want 404", row.Code)
	}
}

// 存储后端没有 alerts 表时必须 501 + 中文，而不是回一个看起来成功的空列表。
func TestAlertHistoryUnsupportedDataPlane(t *testing.T) {
	s := &Server{}
	for _, h := range []struct {
		name string
		fn   http.HandlerFunc
	}{{"列表", s.handleAlertHistory}, {"详情", s.handleAlertHistoryByID}} {
		rec := controlRequest(t, h.fn, http.MethodGet, "/api/v1/alert-history", "", map[string]string{"id": "al_x"})
		if rec.Code != http.StatusNotImplemented {
			t.Errorf("%s status = %d, want 501", h.name, rec.Code)
		}
		if rec.Body.Len() == 0 {
			t.Errorf("%s 必须带中文说明", h.name)
		}
	}
}
