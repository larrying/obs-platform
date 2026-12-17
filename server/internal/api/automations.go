package api

import (
	"bytes"
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/obsplatform/obs/server/internal/store"
)

// 自动化（E2）：告警创建时把事件 POST 给外部系统（只有 webhook 一种动作）。
// 配置存在控制面 JSON setting 里，不建表（与 obs_apikeys / obs_monitors 同一种存法）：
//
//	obs_automations = [ {id,name,enabled,
//	                     trigger:{type:"alert",severity:["critical"]},
//	                     action:{type:"webhook",url:"...",secret:"",headers:{}}}, ... ]
//
// 边界：本平台只负责「事件 + HMAC 签名」这一段。分组、升级、值班、重试策略都在
// 收到事件的系统那边；这里失败只记日志，绝不回写告警、也不阻塞告警写入。
const settingAutomations = "obs_automations"

const (
	// automationCap 是一份文档的条数上限：多到这个规模靠页面已经管不过来，
	// 而且每次告警都要遍历一遍。
	automationCap = 20
	// automationPerMinute 是同一自动化的频控上限，超出直接丢弃并计数
	// （告警风暴时“少发几条”远好过把下游打挂）。
	automationPerMinute = 10
	// automationDedupeAge 是同一 alert 的去重窗口：引擎 30s 一轮，同一事件
	// 不该被重复推给同一个下游（monitor 的 UPSERT 刷新同理）。
	automationDedupeAge = 30 * time.Second
	// automationTimeout 是单次投递的超时（连接 + 读完响应）。
	automationTimeout = 5 * time.Second
)

// automation 是一条自动化规则。ID 由服务端生成（au_ 前缀），保存时按数组全量替换。
type automation struct {
	ID      string            `json:"id"`
	Name    string            `json:"name"`
	Enabled bool              `json:"enabled"`
	Trigger automationTrigger `json:"trigger"`
	Action  automationAction  `json:"action"`
}

type automationTrigger struct {
	// Type 目前只有 alert（告警创建）。空值等价于 alert。
	Type string `json:"type"`
	// Severity 为空表示所有级别；否则命中其中之一才触发。
	Severity []string `json:"severity"`
}

type automationAction struct {
	// Type 目前只有 webhook。空值等价于 webhook。
	Type string `json:"type"`
	// URL 必须是 http(s)：ftp/file 之类既发不出去，也等于把内网文件当出口。
	URL     string            `json:"url"`
	Secret  string            `json:"secret"`
	Headers map[string]string `json:"headers"`
}

// automationEvent 是投递给外部系统的 JSON（schema_version 1）。
type automationEvent struct {
	SchemaVersion int            `json:"schema_version"`
	Event         string         `json:"event"` // alert | test
	AlertID       string         `json:"alert_id"`
	Rule          automationRule `json:"rule"`
	Severity      string         `json:"severity"`
	Status        string         `json:"status"`
	Service       string         `json:"service"`
	Namespace     string         `json:"namespace"`
	Env           string         `json:"env"`
	TimeMs        int64          `json:"time_ms"`
	Message       string         `json:"message,omitempty"`
	DeepLink      string         `json:"deep_link"` // /#/alerts/<id>
}

type automationRule struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// matches 判断一条告警是否命中该自动化的触发条件（未启用的永远不命中）。
func (au automation) matches(a *store.Alert) bool {
	if !au.Enabled || a == nil {
		return false
	}
	if au.Trigger.Type != "" && au.Trigger.Type != "alert" {
		return false
	}
	if len(au.Trigger.Severity) == 0 {
		return true
	}
	for _, s := range au.Trigger.Severity {
		if s == a.Severity {
			return true
		}
	}
	return false
}

// automationGuard 是进程内的两道闸，都是内存态：重启后重新计数
// （宁可多发一条，也不能因为状态丢了就永久不发）。
type automationGuard struct {
	mu      sync.Mutex
	seen    map[string]int64   // alert id → 上次 dispatch 的时间
	fired   map[string][]int64 // automation id → 最近一分钟的发送时间
	dropped map[string]int     // automation id → 累计因超频被丢弃的次数
}

var automationsGuard = &automationGuard{
	seen:    map[string]int64{},
	fired:   map[string][]int64{},
	dropped: map[string]int{},
}

// firstAlert 记录 alert id，并回答“这条是不是去重窗口内的第一次”。
func (g *automationGuard) firstAlert(alertID string, now int64) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	window := automationDedupeAge.Milliseconds()
	for id, at := range g.seen {
		if now-at > 2*window {
			delete(g.seen, id) // 顺手清理：map 不能只涨不落
		}
	}
	if at, ok := g.seen[alertID]; ok && now-at < window {
		return false
	}
	g.seen[alertID] = now
	return true
}

// allow 是频控：返回 false 表示这一分钟已满 10 次，本次丢弃并累计计数。
func (g *automationGuard) allow(automationID string, now int64) bool {
	g.mu.Lock()
	defer g.mu.Unlock()
	kept := g.fired[automationID][:0]
	for _, at := range g.fired[automationID] {
		if now-at < 60_000 {
			kept = append(kept, at)
		}
	}
	if len(kept) >= automationPerMinute {
		g.fired[automationID] = kept
		g.dropped[automationID]++
		return false
	}
	g.fired[automationID] = append(kept, now)
	return true
}

// droppedCount 是该自动化累计被频控丢弃的次数。
func (g *automationGuard) droppedCount(automationID string) int {
	g.mu.Lock()
	defer g.mu.Unlock()
	return g.dropped[automationID]
}

// dispatchAutomations 把一条新建的告警投递给所有匹配的自动化。
//
// 立即返回：匹配、限流、签名、POST 全在后台 goroutine 里做——告警写入和 30s 的
// 规则引擎 tick 不能被一个打不通的 webhook 拖住。失败只记日志 + 计数，
// 不回写 alert（告警状态只由规则引擎和人决定）。
func (s *Server) dispatchAutomations(ctx context.Context, a *store.Alert) {
	if a == nil || a.ID == "" {
		return
	}
	now := time.Now().UnixMilli()
	if !automationsGuard.firstAlert(a.ID, now) {
		return
	}
	// handler / 评估请求的 ctx 会随请求结束被取消；投递要活过这个边界。
	ctx = context.WithoutCancel(ctx)
	go func() {
		defer func() {
			if r := recover(); r != nil {
				log.Printf("automations: dispatch panic: %v", r)
			}
		}()
		s.runAutomations(ctx, a, now)
	}()
}

// runAutomations 匹配 + 投递（在后台 goroutine 里跑）。
func (s *Server) runAutomations(ctx context.Context, a *store.Alert, now int64) {
	list, err := s.loadAutomations(ctx)
	if err != nil {
		log.Printf("automations: load %s: %v", settingAutomations, err)
		return
	}
	ev := s.buildAutomationEvent(ctx, a, "alert", now)
	for _, au := range list {
		if !au.matches(a) {
			continue
		}
		if !automationsGuard.allow(au.ID, now) {
			log.Printf("automations: %s 超过每分钟 %d 次，丢弃 alert %s（累计丢弃 %d）",
				au.Name, automationPerMinute, a.ID, automationsGuard.droppedCount(au.ID))
			continue
		}
		code, dur, err := postAutomation(ctx, au, ev)
		if err != nil {
			log.Printf("automations: %s → %s 失败（HTTP %d，%dms）：%v",
				au.Name, au.Action.URL, code, dur, err)
		}
	}
}

// buildAutomationEvent 把告警映射成事件负载。service/namespace/env 不在 alerts 表里，
// 只能从命中规则的 scope 取；规则已删或没配就是空串——不猜、不拿租户冒充环境。
func (s *Server) buildAutomationEvent(ctx context.Context, a *store.Alert, event string, now int64) automationEvent {
	ev := automationEvent{
		SchemaVersion: 1, Event: event, AlertID: a.ID,
		Rule:     automationRule{ID: a.RuleID, Name: a.RuleName},
		Severity: a.Severity, Status: a.Status, Message: a.Message,
		TimeMs: now, DeepLink: "/#/alerts/" + a.ID,
	}
	if a.RuleID == "" || s.st == nil {
		return ev
	}
	rules, err := s.st.AlertRules(ctx, "")
	if err != nil {
		return ev
	}
	for i := range rules {
		if rules[i].ID != a.RuleID {
			continue
		}
		if ev.Rule.Name == "" {
			ev.Rule.Name = rules[i].Name
		}
		ev.Service = rules[i].Scope["service"]
		ev.Namespace = rules[i].Scope["namespace"]
		ev.Env = rules[i].Scope["env"]
		break
	}
	return ev
}

// postAutomation 发一条事件，返回状态码、耗时与错误。
// 自定义头先写、签名头最后写：配置里写了 X-Obs-Signature 也不能冒充我们的签名。
func postAutomation(ctx context.Context, au automation, ev automationEvent) (int, int64, error) {
	body, err := json.Marshal(ev)
	if err != nil {
		return 0, 0, err
	}
	cctx, cancel := context.WithTimeout(ctx, automationTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(cctx, http.MethodPost, au.Action.URL, bytes.NewReader(body))
	if err != nil {
		return 0, 0, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("User-Agent", "obs-automations/1")
	for k, v := range au.Action.Headers {
		req.Header.Set(k, v)
	}
	if au.Action.Secret != "" {
		mac := hmac.New(sha256.New, []byte(au.Action.Secret))
		mac.Write(body)
		req.Header.Set("X-Obs-Signature", "sha256="+hex.EncodeToString(mac.Sum(nil)))
	}
	start := time.Now()
	resp, err := automationClient.Do(req)
	dur := time.Since(start).Milliseconds()
	if err != nil {
		return 0, dur, err
	}
	defer resp.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4<<10))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return resp.StatusCode, dur, fmt.Errorf("HTTP %s", strings.TrimSpace(resp.Status))
	}
	return resp.StatusCode, dur, nil
}

// 不设 Client.Timeout：每次请求自己带 5s 的 ctx 超时，超时口径只有一处。
var automationClient = &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}

// loadAutomations 读回配置。没有控制面时返回空（GET 仍要能回答“没配”）。
func (s *Server) loadAutomations(ctx context.Context) ([]automation, error) {
	if s.ctl == nil {
		return nil, nil
	}
	var list []automation
	if _, err := s.ctl.GetJSONSetting(ctx, settingAutomations, &list); err != nil {
		return nil, err
	}
	return list, nil
}

// GET  /api/v1/automations           → {"automations":[...]}
// POST /api/v1/automations           → 全量替换，{"automations":[...],"total":n}
//
// 没有控制面（s.ctl == nil）时 GET 回 {"automations":[]}，POST 回 503 中文。
func (s *Server) handleAutomations(w http.ResponseWriter, r *http.Request) {
	if s.ctl == nil && r.Method != http.MethodGet {
		writeErr(w, 503, "控制面不可用：自动化配置无法保存")
		return
	}
	switch r.Method {
	case http.MethodGet:
		list, err := s.loadAutomations(r.Context())
		if err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		if list == nil {
			list = []automation{}
		}
		writeJSON(w, 200, map[string]any{"automations": list})
	case http.MethodPost:
		var body struct {
			Automations []automation `json:"automations"`
		}
		if err := decodeJSON(r, &body); err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		list, err := normalizeAutomations(body.Automations)
		if err != nil {
			writeErr(w, 400, err.Error())
			return
		}
		if err := s.ctl.SetJSONSetting(r.Context(), settingAutomations, list); err != nil {
			writeErr(w, 500, err.Error())
			return
		}
		writeJSON(w, 200, map[string]any{"automations": list, "total": len(list)})
	default:
		writeErr(w, 405, "method not allowed")
	}
}

// normalizeAutomations 校验并补默认值：名称必填、最多 20 条、地址必须是 http(s)。
// 一次返回第一条错误（第 N 条 + 原因），页面能直接指到那一行。
func normalizeAutomations(in []automation) ([]automation, error) {
	if len(in) > automationCap {
		return nil, fmt.Errorf("自动化最多 %d 条，当前 %d 条", automationCap, len(in))
	}
	out := make([]automation, 0, len(in))
	used := map[string]bool{}
	for i := range in {
		au := in[i]
		au.Name = strings.TrimSpace(au.Name)
		if au.Name == "" {
			return nil, fmt.Errorf("第 %d 条缺少名称", i+1)
		}
		if au.Trigger.Type == "" {
			au.Trigger.Type = "alert"
		}
		if au.Trigger.Type != "alert" {
			return nil, fmt.Errorf("第 %d 条：只支持 alert 触发，不支持 %q", i+1, au.Trigger.Type)
		}
		sevs := make([]string, 0, len(au.Trigger.Severity))
		seen := map[string]bool{}
		for _, s := range au.Trigger.Severity {
			if s = strings.TrimSpace(s); s != "" && !seen[s] {
				seen[s] = true
				sevs = append(sevs, s)
			}
		}
		au.Trigger.Severity = sevs
		if au.Action.Type == "" {
			au.Action.Type = "webhook"
		}
		if au.Action.Type != "webhook" {
			return nil, fmt.Errorf("第 %d 条：只支持 webhook 动作，不支持 %q", i+1, au.Action.Type)
		}
		if u, err := url.Parse(au.Action.URL); err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return nil, fmt.Errorf("第 %d 条的地址必须是 http(s) URL", i+1)
		}
		if au.ID == "" || used[au.ID] {
			au.ID = newID("au_")
		}
		used[au.ID] = true
		if au.Action.Headers == nil {
			au.Action.Headers = map[string]string{}
		}
		out = append(out, au)
	}
	return out, nil
}

// POST /api/v1/automations/{id}/test —— 发一条测试事件（event=test），
// 回外部系统的响应码与耗时：200 表示发了，ok 表示对面也收下了。
// 失败不改状态码（否则页面拿不到 status_code），错误放在 error 字段里。
func (s *Server) handleAutomationTest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeErr(w, 405, "method not allowed")
		return
	}
	if s.ctl == nil {
		writeErr(w, 503, "控制面不可用：读不到自动化配置")
		return
	}
	id := r.PathValue("id")
	list, err := s.loadAutomations(r.Context())
	if err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	var target *automation
	for i := range list {
		if list[i].ID == id {
			target = &list[i]
			break
		}
	}
	if target == nil {
		writeErr(w, 404, "自动化不存在")
		return
	}
	ev := automationEvent{
		SchemaVersion: 1, Event: "test", AlertID: "system:test",
		Rule:     automationRule{ID: "system:test", Name: "自动化连通性测试"},
		Severity: "warning", Status: "test",
		Message: "来自 Obs 自动化配置页的测试事件", TimeMs: time.Now().UnixMilli(),
		DeepLink: "/#/alerts",
	}
	code, dur, err := postAutomation(r.Context(), *target, ev)
	out := map[string]any{"id": target.ID, "ok": err == nil, "status_code": code, "duration_ms": dur}
	if err != nil {
		out["error"] = err.Error()
	}
	writeJSON(w, 200, out)
}
