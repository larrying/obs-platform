package api

import (
	"context"
	"fmt"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/obsplatform/obs/server/internal/control"
)

// 话题规则：/patterns 的分类依据。这 18 条规则以前硬编码在 classify() 里，
// 业务想改词表就得改代码重新发版；现在存控制面（setting 'topic_rules'），
// classify() 走 10s 缓存读取，改完下一次请求内生效。

type TopicRule struct {
	Topic string   `json:"topic"`
	Sub   string   `json:"sub"`
	Words []string `json:"words"`
}

// defaultTopicRules 是 classify() 历史上的内置清单（顺序即优先级）。
// 控制面没有文档时用它，首次保存也以它为起点，页面不会是一张空白表。
func defaultTopicRules() []TopicRule {
	return []TopicRule{
		// 先匹配“更具体”的意图，再回落到大类；顺序即优先级。
		{"购买/咨询", "竞品对比", []string{"竞品", "对比", "比较", "versus", "vs ", "优势", "difference"}},
		{"购买/咨询", "报价/折扣", []string{"多少钱", "价格", "报价", "折扣", "优惠", "discount", "quote", "pricing", "一年多少", "费用"}},
		{"购买/咨询", "能否退货", []string{"能退", "可以退", "退吗", "七天无理由"}},
		{"退款/售后", "退款申请", []string{"退款", "退钱", "refund", "到账"}},
		{"退款/售后", "退货", []string{"退货", "换货", "exchange", "寄回"}},
		{"订单", "查订单", []string{"订单", "order", "物流", "快递", "发货", "shipping", "单号"}},
		{"订单", "取消/改单", []string{"取消", "cancel", "改地址", "修改地址"}},
		{"支付/发票", "发票", []string{"发票", "invoice", "开票", "抬头", "税号"}},
		{"支付/发票", "支付失败", []string{"支付", "付款", "payment", "扣款", "扣费"}},
		{"账号", "登录", []string{"登录", "login", "sign in", "密码", "password", "验证码"}},
		{"账号", "注册", []string{"注册", "register", "sign up"}},
		{"商品", "库存/规格", []string{"库存", "有货", "stock", "规格", "颜色", "尺码"}},
		{"研发支持", "代码评审", []string{"pr", "pull request", "代码评审", "review", "diff"}},
		{"研发支持", "安全排查", []string{"注入", "sql 注入", "xss", "漏洞", "权限", "越权", "security"}},
		{"研发支持", "线上故障", []string{"502", "503", "504", "超时", "timeout", "空指针", "npe", "崩溃", "crash", "线上报", "定位"}},
		{"研发支持", "性能问题", []string{"p99", "p95", "慢", "延迟", "latency", "性能", "优化"}},
		{"技术支持", "报错排查", []string{"报错", "error", "异常", "500", "失败"}},
		{"技术支持", "使用咨询", []string{"怎么用", "如何", "how to", "help", "教程", "文档"}},
	}
}

// topicRulesTTL bounds how stale classify() may be after an edit. classify()
// runs once per LLM span, so the load must not touch SQLite on the hot path.
const topicRulesTTL = 10 * time.Second

var (
	topicRulesMu       sync.Mutex
	topicRulesCache    []TopicRule
	topicRulesCachedAt time.Time
	// topicRulesLoadFn reads the control document; installed once per process by
	// applyPersistedRuntimeConfig so classify() needs no *Server receiver.
	topicRulesLoadFn func(context.Context) ([]TopicRule, bool)
)

// setTopicRulesSource installs the control-plane loader used by classify().
func setTopicRulesSource(load func(context.Context) ([]TopicRule, bool)) {
	topicRulesMu.Lock()
	topicRulesLoadFn = load
	topicRulesCachedAt = time.Time{}
	topicRulesMu.Unlock()
}

// resetTopicRulesCache drops the cache so a POST is visible on the next request
// instead of up to one TTL later.
func resetTopicRulesCache() {
	topicRulesMu.Lock()
	topicRulesCache = nil
	topicRulesCachedAt = time.Time{}
	topicRulesMu.Unlock()
}

// activeTopicRules returns the rules classify() must use: the control document,
// refreshed at most every topicRulesTTL, falling back to the built-in list.
func activeTopicRules() []TopicRule {
	topicRulesMu.Lock()
	defer topicRulesMu.Unlock()
	if topicRulesCache != nil && time.Since(topicRulesCachedAt) < topicRulesTTL {
		return topicRulesCache
	}
	rules := defaultTopicRules()
	if topicRulesLoadFn != nil {
		if got, ok := topicRulesLoadFn(context.Background()); ok && len(got) > 0 {
			rules = got
		}
	}
	topicRulesCache, topicRulesCachedAt = rules, time.Now()
	return rules
}

func (s *Server) handleTopicRules(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		writeJSON(w, 200, map[string]any{"rules": s.topicRules(r.Context())})
		return
	}
	if s.ctl == nil {
		writeErr(w, 503, "control plane unavailable")
		return
	}
	var body struct {
		Rules []TopicRule `json:"rules"`
	}
	if err := decodeJSON(r, &body); err != nil {
		writeErr(w, 400, "invalid body: "+err.Error())
		return
	}
	rules, err := normalizeTopicRules(body.Rules)
	if err != nil {
		writeErr(w, 400, err.Error())
		return
	}
	if err := s.ctl.SetJSONSetting(r.Context(), control.SettingTopicRules, rules); err != nil {
		writeErr(w, 500, err.Error())
		return
	}
	resetTopicRulesCache()
	writeJSON(w, 200, map[string]any{"rules": rules})
}

// topicRules returns what the page edits: the persisted document when it exists,
// otherwise the defaults classify() falls back to.
func (s *Server) topicRules(ctx context.Context) []TopicRule {
	if s.ctl != nil {
		var rules []TopicRule
		if ok, err := s.ctl.GetJSONSetting(ctx, control.SettingTopicRules, &rules); ok && err == nil && len(rules) > 0 {
			return rules
		}
	}
	return defaultTopicRules()
}

// normalizeTopicRules validates and canonicalises the document. Keywords are
// lower-cased because classify() matches against lower-cased span text; blank
// entries would otherwise never fire and look like a broken rule in the UI.
func normalizeTopicRules(in []TopicRule) ([]TopicRule, error) {
	out := make([]TopicRule, 0, len(in))
	for _, r := range in {
		topic, sub := strings.TrimSpace(r.Topic), strings.TrimSpace(r.Sub)
		if topic == "" || sub == "" {
			return nil, fmt.Errorf("topic 与 sub 必填")
		}
		words := make([]string, 0, len(r.Words))
		seen := make(map[string]bool, len(r.Words))
		for _, w := range r.Words {
			w = strings.ToLower(strings.TrimSpace(w))
			if w == "" || seen[w] {
				continue
			}
			seen[w] = true
			words = append(words, w)
		}
		if len(words) == 0 {
			return nil, fmt.Errorf("%s/%s 至少需要一个关键词", topic, sub)
		}
		out = append(out, TopicRule{Topic: topic, Sub: sub, Words: words})
	}
	if len(out) == 0 {
		return nil, fmt.Errorf("rules 不能为空")
	}
	return out, nil
}
