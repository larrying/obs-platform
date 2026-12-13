// Command sim generates realistic agent traffic against a running Obs.
//
//	sim -url http://localhost:8686 -rate 50 -duration 60s
//
// It is used for (a) demo data, (b) local capacity testing, (c) regression
// checks on the ingest pipeline. It only uses the public HTTP API.
package main

import (
	"bytes"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"math"
	"math/rand"
	"net/http"
	"os"
	"os/signal"
	"sort"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/obsplatform/obs/server/internal/model"
)

type genConfig struct {
	seed     int64
	url      string
	agents   int
	duration time.Duration
	backfill time.Duration
	errRate  float64
}

var scenarios = []struct {
	service, agent, topic string
	queries               []string
	tools                 []string
}{
	{"cs-agent", "SupportAgent", "refund", []string{
		"我要退款，订单号 20241105001",
		"这个商品能退吗？昨天买的",
		"退款什么时候到账",
	}, []string{"query_order", "check_refund_policy", "create_refund"}},
	{"cs-agent", "SupportAgent", "order", []string{
		"我的订单发货了吗",
		"帮我查一下物流单号",
		"订单能改地址吗",
	}, []string{"query_order", "query_logistics", "update_address"}},
	{"cs-agent", "SupportAgent", "invoice", []string{
		"怎么开发票",
		"发票抬头开错了能重开吗",
	}, []string{"query_order", "create_invoice"}},
	{"sales-copilot", "SalesCopilot", "pricing", []string{
		"你们企业版一年多少钱",
		"100 人的团队有折扣吗",
		"和竞品比有什么优势",
	}, []string{"search_pricing", "search_competitor", "calc_quote"}},
	{"dev-assistant", "CodeReviewer", "code", []string{
		"帮我看看这个 PR 有什么问题",
		"这段 SQL 有注入风险吗",
		"为什么这个接口 P99 这么高",
	}, []string{"read_file", "run_linter", "search_codebase"}},
	{"dev-assistant", "CodeReviewer", "error", []string{
		"线上报 502，帮我定位",
		"这个空指针异常怎么修",
	}, []string{"search_logs", "read_file", "query_metrics"}},
}

var models = []struct {
	name   string
	weight int
}{
	{"gpt-4o", 35}, {"qwen-max", 25}, {"deepseek-chat", 22}, {"claude-3-5-sonnet", 12}, {"gpt-4o-mini", 6},
}

func main() {
	url := flag.String("url", "http://localhost:8686", "Obs base URL")
	rate := flag.Int("rate", 30, "traces per second")
	dur := flag.Duration("duration", 30*time.Second, "how long to generate")
	backfill := flag.Duration("backfill", 2*time.Hour, "spread generated traces over this window")
	errRate := flag.Float64("error-rate", 0.07, "fraction of traces that fail")
	seed := flag.Int64("seed", 0, "random seed (0 = time-based, so repeated runs produce new ids)")
	flag.Parse()

	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer cancel()

	if *seed == 0 {
		*seed = time.Now().UnixNano()
	}
	g := &genConfig{url: *url, duration: *dur, backfill: *backfill, errRate: *errRate, seed: *seed}
	if *backfill > 0 {
		// Historical fill first: spread evenly so dashboards look populated.
		n, err := g.backfillStream(ctx, *backfill, *rate)
		if err != nil {
			fmt.Fprintf(os.Stderr, "backfill: %v\n", err)
		}
		fmt.Printf("backfilled %d spans over %s\n", n, *backfill)
	}

	client := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: 64}}
	var sent, failed atomic.Int64
	var wg sync.WaitGroup
	workers := 8
	perWorker := time.Duration(0)
	if *rate > 0 {
		perWorker = time.Second / time.Duration(maxInt(1, *rate/workers))
	}
	start := time.Now()
	for w := 0; w < workers; w++ {
		wg.Add(1)
		go func(seed int64) {
			defer wg.Done()
			rng := rand.New(rand.NewSource(time.Now().UnixNano() + seed))
			tick := time.NewTicker(perWorker)
			defer tick.Stop()
			for {
				select {
				case <-ctx.Done():
					return
				case <-tick.C:
					if time.Since(start) > *dur {
						return
					}
					spans := g.trace(rng, time.Now())
					if err := g.post(client, spans); err != nil {
						failed.Add(1)
					} else {
						sent.Add(int64(len(spans)))
					}
				}
			}
		}(int64(w))
	}
	wg.Wait()
	el := time.Since(start)
	fmt.Printf("done: %d spans in %s (%.0f spans/s), %d failed requests\n",
		sent.Load(), el.Round(time.Millisecond), float64(sent.Load())/el.Seconds(), failed.Load())
}

func (g *genConfig) post(c *http.Client, spans []*model.Span) error {
	b, _ := json.Marshal(spans)
	req, _ := http.NewRequest(http.MethodPost, g.url+"/api/v1/ingest/spans", bytes.NewReader(b))
	req.Header.Set("Content-Type", "application/json")
	resp, err := c.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode >= 300 {
		return fmt.Errorf("status %d", resp.StatusCode)
	}
	return nil
}

func (g *genConfig) send(ctx context.Context, spans []*model.Span) {
	client := &http.Client{Timeout: 60 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: 64}}
	const chunk = 1500
	var wg sync.WaitGroup
	sem := make(chan struct{}, 8)
	for i := 0; i < len(spans); i += chunk {
		end := minInt(i+chunk, len(spans))
		wg.Add(1)
		sem <- struct{}{}
		go func(batch []*model.Span) {
			defer wg.Done()
			defer func() { <-sem }()
			if err := g.post(client, batch); err != nil {
				fmt.Fprintf(os.Stderr, "send: %v\n", err)
			}
		}(spans[i:end])
	}
	wg.Wait()
}

// backfillStream sends historical traces in batches so a multi-hour backfill
// never holds the whole set in memory (that OOM-killed a 3.5GB box).
func (g *genConfig) backfillStream(ctx context.Context, window time.Duration, rate int) (int, error) {
	rng := rand.New(rand.NewSource(g.seed))
	total := int(window.Seconds()) * rate
	// 26h 回填要有足够样本，否则 5 分钟桶只有几十条、曲线被抹平
	if total > 400000 {
		total = 400000
	}
	step := window / time.Duration(maxInt(total, 1))
	now := time.Now()
	client := &http.Client{Timeout: 60 * time.Second, Transport: &http.Transport{MaxIdleConnsPerHost: 64}}
	var batch []*model.Span
	sent := 0
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		if err := g.post(client, batch); err != nil {
			return err
		}
		sent += len(batch)
		batch = batch[:0]
		return nil
	}
	for i := 0; i < total; i++ {
		select {
		case <-ctx.Done():
			return sent, ctx.Err()
		default:
		}
		ts := now.Add(-window + time.Duration(i)*step)
		// 昼夜形状：凌晨低、上午与下午双峰。真实流量不会是一条水平线。
		hour := float64(ts.Hour()) + float64(ts.Minute())/60
		shape := 0.30 + 0.70*math.Exp(-math.Pow((hour-14)/4.0, 2)) + 0.22*math.Exp(-math.Pow((hour-9.5)/2.2, 2))
		if rng.Float64() > shape {
			continue
		}
		// 偶发突发：同一时刻多打几条，制造尖峰
		// 突发：持续 2 分钟、每 15 秒多打 1–2 条，形成"速率抬升"而不是单桶针
		if rng.Float64() < 0.02 {
			for k := 0; k < 8; k++ {
				for j := 0; j <= rng.Intn(2); j++ {
					batch = append(batch, g.trace(rng, ts.Add(time.Duration(k)*15*time.Second))...)
				}
			}
		}
		batch = append(batch, g.trace(rng, ts)...)
		if len(batch) >= 1500 {
			if err := flush(); err != nil {
				return sent, err
			}
		}
	}
	if err := flush(); err != nil {
		return sent, err
	}
	return sent, nil
}

// trace builds a realistic multi-span agent execution.
func (g *genConfig) trace(rng *rand.Rand, ts time.Time) []*model.Span {
	sc := scenarios[rng.Intn(len(scenarios))]
	query := sc.queries[rng.Intn(len(sc.queries))]
	// Registered prompt versions: the Prompt page joins on these labels.
	promptName := "support-" + sc.topic
	promptVer := []string{"v1", "v2", "v3"}[rng.Intn(3)]
	modelName := weightedModel(rng)
	userID := fmt.Sprintf("u_%04d", rng.Intn(150))
	// A session groups a user's turns within a 15-minute activity window.
	sessionID := fmt.Sprintf("sess_%s_%d", userID, ts.Unix()/900)

	traceID := hexID(16, rng)
	_ = hexID(8, rng)
	fail := rng.Float64() < g.errRate
	slow := rng.Float64() < 0.05

	cursor := ts
	spans := []*model.Span{}
	rootStart := cursor

	mk := func(name string, kind model.SpanKind, parent string, dur time.Duration) (*model.Span, time.Time) {
		s := &model.Span{
			Tenant: "default", Env: "prod", TraceID: traceID, SpanID: hexID(8, rng),
			ParentID: parent, SessionID: sessionID, UserID: userID,
			Service: sc.service, Agent: sc.agent, Name: name, Kind: kind,
			StartMs: cursor.UnixMilli(), EndMs: cursor.Add(dur).UnixMilli(),
			Status: model.StatusOK,
		}
		cursor = cursor.Add(dur)
		return s, cursor
	}

	root, _ := mk("agent.run", model.KindAgent, "", ms(300+rng.Intn(900)))
	root.Attrs = map[string]any{"agent.name": sc.agent, "session.id": sessionID, "input": query}
	root.InputPreview = query
	spans = append(spans, root)

	cursor = root2time(root)
	plan, _ := mk("chain.plan", model.KindChain, root.SpanID, ms(40+rng.Intn(120)))
	plan.Attrs = map[string]any{"input": query}
	spans = append(spans, plan)

	// LLM planning call.
	llm1, _ := mk("llm.chat", model.KindLLM, plan.SpanID, ms(500+rng.Intn(1800)))
	in1 := int64(600 + rng.Intn(2400))
	out1 := int64(80 + rng.Intn(240))
	llm1.Model = modelName
	llm1.GenAISystem = provider(modelName)
	llm1.InputTokens = in1
	llm1.OutputTokens = out1
	llm1.InputPreview = query
	llm1.OutputPreview = "我需要先查询订单信息，然后确认退款政策。"
	llm1.PromptName = promptName
	llm1.PromptVersion = promptVer
	llm1.Attrs = map[string]any{"gen_ai.operation.name": "chat",
		"gen_ai.prompt.name": promptName, "gen_ai.prompt.version": promptVer}
	spans = append(spans, llm1)

	finalDur := ms(600 + rng.Intn(1500))
	final := &model.Span{
		Tenant: "default", Env: "prod", TraceID: traceID, SpanID: hexID(8, rng),
		ParentID: root.SpanID, SessionID: sessionID, UserID: userID,
		Service: sc.service, Agent: sc.agent, Name: "llm.chat", Kind: model.KindLLM,
		Model: modelName, GenAISystem: provider(modelName),
		Status: model.StatusOK, InputPreview: query,
	}

	// Tool calls.
	toolCursor := cursor
	for i := 0; i < 1+rng.Intn(3); i++ {
		toolName := sc.tools[rng.Intn(len(sc.tools))]
		d := ms(60 + rng.Intn(400))
		if slow && i == 0 {
			d = ms(3000 + rng.Intn(3000))
		}
		t := &model.Span{
			Tenant: "default", Env: "prod", TraceID: traceID, SpanID: hexID(8, rng),
			ParentID: root.SpanID, SessionID: sessionID, UserID: userID,
			Service: sc.service, Agent: sc.agent, Name: "tool." + toolName,
			Kind: model.KindTool, ToolName: toolName,
			StartMs: toolCursor.UnixMilli(), EndMs: toolCursor.Add(d).UnixMilli(),
			Status:        model.StatusOK,
			InputPreview:  fmt.Sprintf(`{"order_id":"2024110%d"}`, rng.Intn(9)),
			OutputPreview: `{"status":"ok"}`,
		}
		if fail && rng.Float64() < 0.6 {
			t.Status = model.StatusError
			t.ErrorType = "ToolExecutionError"
			t.ErrorMsg = "upstream returned 503: service unavailable"
			t.OutputPreview = `{"error":"503"}`
		}
		t.Attrs = map[string]any{"tool.name": toolName}
		toolCursor = toolCursor.Add(d)
		spans = append(spans, t)
	}

	// Cross-service handoff: agents routinely call a shared service (knowledge
	// base, order service). Without this the topology is a fan-out with no
	// service→service edges, which makes root-cause propagation untestable.
	if rng.Float64() < 0.55 {
		down := scenarios[(rng.Intn(len(scenarios)-1)+1)%len(scenarios)]
		if down.service == sc.service {
			down = scenarios[0]
		}
		d := ms(120 + rng.Intn(500))
		handoff := &model.Span{
			Tenant: "default", Env: "prod", TraceID: traceID, SpanID: hexID(8, rng),
			ParentID: root.SpanID, SessionID: sessionID, UserID: userID,
			Service: down.service, Agent: down.agent, Name: "rpc." + strings.ToLower(strings.ReplaceAll(sc.agent, "Agent", "")) + ".lookup",
			Kind:    model.KindChain,
			StartMs: toolCursor.UnixMilli(), EndMs: toolCursor.Add(d).UnixMilli(),
			Status: model.StatusOK,
			Attrs:  map[string]any{"rpc.target_service": down.service},
		}
		if fail && rng.Float64() < 0.35 {
			handoff.Status = model.StatusError
			handoff.ErrorType = "UpstreamUnavailable"
			handoff.ErrorMsg = "downstream service returned 503"
		}
		toolCursor = toolCursor.Add(d)
		spans = append(spans, handoff)
		// A tool call served by the downstream service.
		if rng.Float64() < 0.7 {
			tn := down.tools[rng.Intn(len(down.tools))]
			td := ms(60 + rng.Intn(300))
			sub := &model.Span{
				Tenant: "default", Env: "prod", TraceID: traceID, SpanID: hexID(8, rng),
				ParentID: handoff.SpanID, SessionID: sessionID, UserID: userID,
				Service: down.service, Agent: down.agent, Name: "tool." + tn,
				Kind: model.KindTool, ToolName: tn,
				StartMs: toolCursor.UnixMilli(), EndMs: toolCursor.Add(td).UnixMilli(),
				Status: model.StatusOK, Attrs: map[string]any{"tool.name": tn},
			}
			if fail && rng.Float64() < 0.4 {
				sub.Status = model.StatusError
				sub.ErrorType = "ToolExecutionError"
				sub.ErrorMsg = "upstream returned 503: service unavailable"
			}
			toolCursor = toolCursor.Add(td)
			spans = append(spans, sub)
		}
	}

	// Final answer.
	out2 := int64(120 + rng.Intn(600))
	final.InputTokens = in1 + int64(400+rng.Intn(1500))
	final.OutputTokens = out2
	if fail {
		final.Status = model.StatusError
		final.ErrorType = "UpstreamTimeout"
		final.ErrorMsg = "model call timed out after 30s"
		final.FinishReason = "error"
		final.OutputPreview = "抱歉，系统繁忙，请稍后重试。"
	} else if rng.Float64() < 0.06 {
		final.FinishReason = "length"
		final.OutputPreview = "根据退款政策第 3 条，您可以在签收后 7 天内申请……（内容被截断）"
	} else {
		final.FinishReason = "stop"
		final.OutputPreview = "已为您提交退款申请，预计 1-3 个工作日到账。"
	}
	final.StartMs = toolCursor.UnixMilli()
	final.EndMs = toolCursor.Add(finalDur).UnixMilli()
	final.PromptName = promptName
	final.PromptVersion = promptVer
	final.Attrs = map[string]any{"gen_ai.operation.name": "chat",
		"gen_ai.prompt.name": promptName, "gen_ai.prompt.version": promptVer}
	spans = append(spans, final)

	// Close the root.
	end := toolCursor.Add(finalDur)
	if end.Before(rootStart) {
		end = rootStart.Add(ms(800))
	}
	root.EndMs = end.UnixMilli()
	if fail {
		root.Status = model.StatusError
		root.ErrorType = final.ErrorType
		root.ErrorMsg = final.ErrorMsg
	}
	for _, s := range spans {
		s.DurationMs = s.EndMs - s.StartMs
		if s.DurationMs < 0 {
			s.DurationMs = 0
			s.EndMs = s.StartMs
		}
	}
	return spans
}

func root2time(s *model.Span) time.Time { return time.UnixMilli(s.EndMs) }

func ms(n int) time.Duration { return time.Duration(n) * time.Millisecond }

func weightedModel(rng *rand.Rand) string {
	total := 0
	for _, m := range models {
		total += m.weight
	}
	r := rng.Intn(total)
	for _, m := range models {
		r -= m.weight
		if r < 0 {
			return m.name
		}
	}
	return "gpt-4o"
}

func provider(model string) string {
	switch model {
	case "gpt-4o", "gpt-4o-mini":
		return "openai"
	case "claude-3-5-sonnet":
		return "anthropic"
	case "qwen-max":
		return "alibaba"
	case "deepseek-chat":
		return "deepseek"
	}
	return "openai"
}

func hexID(n int, rng *rand.Rand) string {
	const chars = "0123456789abcdef"
	b := make([]byte, n*2)
	for i := range b {
		b[i] = chars[rng.Intn(16)]
	}
	return string(b)
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
func maxInt(a, b int) int {
	if a > b {
		return a
	}
	return b
}

var _ = math.Abs
var _ = sort.Strings
