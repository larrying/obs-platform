package api

import (
	"context"
	"log"
	"math/rand"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
)

// ---------------------------------------------------------------------------
// 首次启动灌演示数据（OBS_DEMO_SEED=1）
//
// 目的：docker compose up 之后打开就有东西看（尤其是 AI 可观测六个页面），
// 而不是一堆空态。只在“库是空的 + 没灌过”时执行一次，写进控制面 settings 做幂等标记。
// ---------------------------------------------------------------------------

type demoNS struct{ namespace, service, app, model string }

var demoCatalog = []demoNS{
	{"S支付平台", "pay-gateway", "pay-assistant", "gpt-4o"},
	{"S动卡空间", "card-center", "card-assistant", "qwen-max"},
	{"S风控中台", "risk-engine", "risk-copilot", "deepseek-chat"},
	{"S会员中心", "member-svc", "member-bot", "claude-3-5-sonnet"},
	{"S营销平台", "promo-svc", "promo-bot", "qwen-plus"},
	{"S客服工单", "ticket-svc", "ticket-bot", "glm-4-plus"},
}

// SeedDemoIfNeeded 在空库且未灌过时写入演示数据。
func (s *Server) SeedDemoIfNeeded(ctx context.Context) {
	if !s.cfg.DemoSeed {
		return
	}
	if s.ctl != nil {
		if v, ok := s.ctl.GetSetting(ctx, "demo_seed_v1"); ok && v == "1" {
			return
		}
	}
	// 已有数据就不灌，避免污染真实接入环境的库
	if stats, err := s.st.TableStats(ctx); err == nil {
		for _, t := range stats {
			if t.Name == "spans" && t.Rows > 0 {
				return
			}
		}
	}
	spans := buildDemoSpans(time.Now(), s.cfg.EnvName)
	if len(spans) == 0 {
		return
	}
	// 命名空间名 → 命名空间 id（和真实摄入走同一套解析：未登记会自动登记）
	s.applyNamespaceDefaults(ctx, spans)
	if err := s.st.InsertSpans(ctx, spans); err != nil {
		log.Printf("demo seed: write spans: %v", err)
		return
	}
	if s.ctl != nil {
		_ = s.ctl.SetSetting(ctx, "demo_seed_v1", "1")
	}
	log.Printf("demo seed: 已写入 %d 条 span（%d 个命名空间，仅供演示）", len(spans), len(demoCatalog))
}

// buildDemoSpans 造「多命名空间 × 多服务 × LLM 应用」的数据：每个命名空间 5 条链路，每条 3 个 span。
func buildDemoSpans(now time.Time, env string) []*model.Span {
	const perNS = 5
	env = firstNonEmpty(env, "prod")
	out := make([]*model.Span, 0, len(demoCatalog)*perNS*3)
	// 6 个命名空间 × 5 条链路跨度 19 分钟：最早约 20 分钟前、最晚约 1 分钟前，
	// 避免刚灌完就显示「停更 30+ 分钟」，也落在启动时 rollup 修复的 20 分钟窗口内。
	base := now.Add(-20 * time.Minute).UnixMilli()
	for si, d := range demoCatalog {
		for k := 0; k < perNS; k++ {
			start := base + int64(si*3+k)*60_000
			dur := int64(800 + si*120 + k*90)
			traceID := demoID(64, si, k)
			rootID := demoID(32, si, k)
			llmID := demoID(32, si, k+100)
			toolID := demoID(32, si, k+200)
			errSpan := (si+k)%7 == 0
			sess := d.namespace + "-sess-" + string(rune('A'+k%4))

			mk := func(spanID, parent, name string, kind model.SpanKind, st, en int64, status model.Status, attrs map[string]any) *model.Span {
				return &model.Span{
					Tenant: "default", Env: env, Namespace: d.namespace,
					TraceID: traceID, SpanID: spanID, ParentID: parent,
					SessionID: sess, UserID: "user-" + string(rune('1'+k%5)),
					Service: d.service, Agent: d.service + "-agent", App: d.app,
					Name: name, Kind: kind, StartMs: st, EndMs: en, DurationMs: en - st,
					Status: status, Attrs: attrs, IngestedMs: now.UnixMilli(),
				}
			}
			root := mk(rootID, "", "agent.run", model.KindAgent, start, start+dur, model.StatusOK, map[string]any{
				"gen_ai.agent.name":      d.service + "-agent",
				"gen_ai.conversation.id": sess,
				"user.id":                "user-" + string(rune('1'+k%5)),
				"gen_ai.request.model":   d.model,
				"ml_app":                 d.app,
				"obs.namespace":          d.namespace,
			})
			st := model.StatusOK
			if errSpan {
				st = model.StatusError
			}
			llm := mk(llmID, rootID, "llm.chat", model.KindLLM, start+50, start+dur-200, st, map[string]any{
				"gen_ai.operation.name":  "chat",
				"gen_ai.request.model":   d.model,
				"gen_ai.prompt.name":     d.app,
				"gen_ai.prompt.version":  "v1",
				"gen_ai.input.messages":  []map[string]string{{"role": "user", "content": "怎么退款"}},
				"gen_ai.output.messages": []map[string]string{{"role": "assistant", "content": "已受理，3 个工作日。"}},
				"ml_app":                 d.app,
			})
			llm.GenAISystem = "openai"
			llm.Model = d.model
			llm.InputTokens = int64(120 + k*10)
			llm.OutputTokens = int64(60 + k*5)
			llm.CostUSD = float64(llm.InputTokens)*2.5/1e6 + float64(llm.OutputTokens)*10/1e6
			tool := mk(toolID, rootID, "tool.lookup", model.KindTool, start+dur-200, start+dur-80, model.StatusOK, map[string]any{
				"gen_ai.operation.name": "execute_tool",
				"gen_ai.tool.name":      "query_order",
				"ml_app":                d.app,
			})
			tool.ToolName = "query_order"
			out = append(out, root, llm, tool)
		}
	}
	return out
}

// demoID 生成形状合法的 trace/span id（32/16 hex）。
func demoID(bits, si, k int) string {
	const hexd = "0123456789abcdef"
	n := bits / 4
	b := make([]byte, n)
	r := rand.New(rand.NewSource(int64(si*1000 + k)))
	for i := range b {
		b[i] = hexd[r.Intn(16)]
	}
	return string(b)
}
