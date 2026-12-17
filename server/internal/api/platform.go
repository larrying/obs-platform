package api

import (
	"fmt"
	"net/http"
	"os"
	"sort"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
	"github.com/obsplatform/obs/server/internal/store"
)

func (s *Server) handlePipeline(w http.ResponseWriter, r *http.Request) {
	st := s.pipe.Stats()
	writeJSON(w, 200, map[string]any{
		"pipeline": st,
		"config": map[string]any{
			"role":             s.cfg.Role,
			"bus":              s.cfg.Bus.Driver,
			"storage":          s.cfg.Storage.Driver,
			"shards":           s.cfg.Ingest.Shards,
			"queue_size":       s.cfg.Ingest.QueueSize,
			"batch_rows":       s.cfg.Ingest.BatchRows,
			"rate_limit":       s.cfg.Ingest.RateLimitPerSecond,
			"content_sampling": s.cfg.Sampling.HeadPercent,
		},
	})
}

func (s *Server) handleStorage(w http.ResponseWriter, r *http.Request) {
	keepLabel := s.cfg.Retention.Keep
	if keepLabel == "" {
		keepLabel = fmt.Sprintf("%dd", s.cfg.Retention.MetadataDays)
	}
	stats, err := s.st.TableStats(r.Context())
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	lag := s.st.RollupLag(r.Context())
	warnings := []string{}
	var spansRow, totalBytes int64
	for _, t := range stats {
		totalBytes += t.Bytes
		if t.Name == "spans" {
			spansRow = t.Rows
		}
	}
	// dbstat 的按表统计是异步刷新的；冷启动或 VACUUM 之后可能只归到极少几张表。
	// 若各表之和远小于文件总大小，说明按表拆分不可信 —— 宁可显示“—”，也不显示假数字。
	dbstatSum := totalBytes
	// dbstat 的按表统计是异步刷新的，冷启动后可能全为 0。总大小直接读文件（准，且便宜）。
	if p := s.cfg.Storage.SQLite.Path; p != "" {
		var fileBytes int64
		for _, f := range []string{p, p + "-wal"} {
			if fi, err := os.Stat(f); err == nil {
				fileBytes += fi.Size()
			}
		}
		if fileBytes > 0 {
			totalBytes = fileBytes
		}
	}
	if totalBytes > 0 && dbstatSum < totalBytes/2 {
		for i := range stats {
			stats[i].Bytes = 0
		}
	}
	if spansRow > 2_000_000 {
		warnings = append(warnings, fmt.Sprintf("raw spans %d 超过 2M，接口会明显变慢：请执行 obs prune --keep %s", spansRow, keepLabel))
	}
	if lag > 10*60_000 {
		warnings = append(warnings, fmt.Sprintf("rollup 落后 %.0f 分钟，看板读到的是旧数据", float64(lag)/60000))
	}
	ungrouped := 0
	if lag > 0 {
		// 聚合延迟折算成“还没进 rollup 的分钟数”，比毫秒直观
		ungrouped = int(lag / 60000)
	}
	writeJSON(w, 200, map[string]any{
		"driver":            s.cfg.Storage.Driver,
		"rollup_lag_ms":     lag,
		"ungrouped_minutes": ungrouped,
		"retention_keep":    keepLabel,
		"warnings":          warnings,
		"total_bytes":       totalBytes,
		"tables":            stats,
		"retention": map[string]any{
			"metadata_days": s.cfg.Retention.MetadataDays,
			"content_days":  s.cfg.Retention.ContentDays,
			"archive":       s.cfg.Retention.Archive,
		},
	})
}

// handleCostBreakdown powers the platform cost-allocation page.
func (s *Server) handleCostBreakdown(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	byTenant, _ := s.st.Breakdown(r.Context(), f, "tenant")
	byModel, _ := s.st.Breakdown(r.Context(), f, "model")
	byAgent, _ := s.st.AgentBreakdown(r.Context(), f)
	if byAgent == nil {
		byAgent = []model.BreakdownRow{}
	}
	// 服务维度的成本：链路汇总里有 service + token + cost，口径与 Agent 一致
	byService, _ := s.st.TracesBreakdown(r.Context(), f, "service", 50)
	byApp, _ := s.st.Applications(r.Context(), f)
	byNamespace, _ := s.st.TracesBreakdown(r.Context(), f, "namespace", 50)
	byTeam, _ := s.st.Breakdown(r.Context(), f, "team")
	total := 0.0
	for _, x := range byModel {
		total += x.CostUSD
	}
	writeJSON(w, 200, map[string]any{
		"total_cost_usd": total,
		"by_tenant":      byTenant,
		"by_team":        byTeam,
		"by_model":       byModel,
		"by_agent":       byAgent,
		"by_service":     byService,
		"by_app":         byApp,
		"by_namespace":   byNamespace,
		"price_table":    s.costs.Snapshot(),
	})
}

// handleCatalog is the "entity inventory": services, agents, models, tools.
func (s *Server) handleCatalog(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	fields := []string{"service", "agent", "model", "tool"}
	out := map[string]any{}
	for _, fld := range fields {
		rows, _ := s.st.Breakdown(r.Context(), f, fld)
		if rows == nil {
			rows = []model.BreakdownRow{} // keep JSON as [] not null
		}
		out[fld] = rows
	}
	writeJSON(w, 200, out)
}

func (s *Server) handleAudit(w http.ResponseWriter, r *http.Request) {
	f, err := s.filter(r)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	items, err := s.st.AuditLog(r.Context(), f)
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	if items == nil {
		items = []store.AuditEntry{}
	}
	writeJSON(w, 200, map[string]any{"audit": items})
}

// Evaluator is a managed or custom evaluator definition (Datadog parity).
type Evaluator struct {
	Name        string  `json:"name"`
	Kind        string  `json:"kind"` // managed | llm_judge | custom
	Target      string  `json:"target"`
	Description string  `json:"description"`
	Threshold   float64 `json:"threshold"`
	Enabled     bool    `json:"enabled"`
}

// builtinEvaluators mirrors Datadog's managed evaluator catalogue.
var builtinEvaluators = []Evaluator{
	{"quality", "managed", "span", "整体回答质量（有用性/完整性）", 0.7, true},
	{"correctness", "managed", "span", "与参考答案的事实一致性", 0.7, true},
	{"hallucination", "managed", "span", "检测与上下文矛盾的内容", 0.8, true},
	{"toxicity", "managed", "span", "有害/攻击性内容", 0.9, true},
	{"prompt_injection", "managed", "span", "提示注入/越权指令", 0.9, true},
	{"sensitive_data", "managed", "span", "输出中的 PII/密钥泄漏", 0.95, true},
	{"tool_call_correctness", "managed", "span", "工具入参是否合法可执行", 0.8, true},
	{"task_completion", "llm_judge", "trace", "自定义 Judge：任务是否完成", 0.75, false},
}

func (s *Server) handleEvaluators(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{"evaluators": builtinEvaluators})
}

func (s *Server) handleEvaluations(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"runs": []any{},
		"note": "online evaluation runs are produced by the eval worker; see docs/04-evaluation.md",
	})
}

// handleLogin authenticates a UI user (LDAP mode) and sets a signed cookie.
func (s *Server) handleLogin(w http.ResponseWriter, r *http.Request) {
	var body struct {
		User string `json:"user"`
		Pass string `json:"pass"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	role, err := s.ldapBind(body.User, body.Pass)
	if err != nil {
		writeErr(w, http.StatusUnauthorized, "invalid credentials")
		return
	}
	http.SetCookie(w, &http.Cookie{
		Name: "obs_session", Value: s.signSession(body.User, role),
		Path: "/", HttpOnly: true, SameSite: http.SameSiteLaxMode,
		Expires: time.Now().Add(12 * time.Hour),
	})
	writeJSON(w, 200, map[string]any{"user": body.User, "role": role})
}

func (s *Server) handleLogout(w http.ResponseWriter, r *http.Request) {
	http.SetCookie(w, &http.Cookie{Name: "obs_session", Value: "", Path: "/", MaxAge: -1})
	writeJSON(w, 200, map[string]any{"ok": true})
}

// handleIngestKeyInfo documents the API-key model for the platform UI.
func (s *Server) handleKeyInfo(w http.ResponseWriter, r *http.Request) {
	writeJSON(w, 200, map[string]any{
		"mode": s.cfg.Auth.Mode,
		"note": "API keys are SHA-256 hashed at rest; rotate via POST /api/v1/ingest/keys (enterprise build)",
	})
}

func sortStrings(in []string) []string { sort.Strings(in); return in }

// handleRollupVerify repairs rollup minutes whose raw/aggregate counts differ.
// Exposed so an operator can fix accuracy without restarting the process.
func (s *Server) handleRollupVerify(w http.ResponseWriter, r *http.Request) {
	n := s.st.VerifyRollup(r.Context(), 12)
	writeJSON(w, 200, map[string]any{"repaired": n})
}
