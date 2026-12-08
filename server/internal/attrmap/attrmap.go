// Package attrmap 把各团队五花八门的 LLM 埋点属性映射到平台的统一字段。
//
// 摄入侧硬编码的方言别名（Phoenix / Langfuse / gen_ai.*）保持原样充当内置默认；
// 这里只是一份用户可编辑的映射文档：它只影响展示与统计口径（页面上的模型、
// 供应商、token、成本等归一化视图），不篡改 span 的原始属性。
package attrmap

import (
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
)

// Transform 是命中值落库前可选的归一化动作。
const (
	TransformLower = "lower"
	TransformTrim  = "trim"
)

// Targets 是平台统一字段的白名单：规则只能往这些字段写值，页面上的下拉框也用它。
var Targets = []string{
	"model", "provider", "prompt_tokens", "completion_tokens", "cost_usd",
	"session_id", "user_id", "tool_name", "kind", "app", "prompt_version",
}

var targetSet = func() map[string]bool {
	m := make(map[string]bool, len(Targets))
	for _, t := range Targets {
		m[t] = true
	}
	return m
}()

// 文档上限：够表达"团队 → 应用 → 兜底"这类分层，又不至于让页面与映射循环失控。
const (
	MaxGroups        = 8
	MaxRulesPerGroup = 32
)

// Rule 是一条映射：从 source 属性取值，写进 target。
//
// Fallback 是备用属性名：source 缺失（或值为空串）时再用它。这与 SigNoz 的
// sources 优先级链是同一套语义 —— 换一个真实属性，而不是兜底一个常量值，
// 否则一条常量会凭空造出统计口径里的假数据。
type Rule struct {
	Source    string `json:"source"`
	Target    string `json:"target"`
	Transform string `json:"transform,omitempty"`
	Fallback  string `json:"fallback,omitempty"`
}

// Group 是一组规则。组可以整体停用（保留配置但不生效）。
type Group struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Enabled bool   `json:"enabled"`
	Rules   []Rule `json:"rules"`
}

// Doc 是控制面里存的整份文档；保存是整体替换，不做增量合并。
type Doc struct {
	Groups []Group `json:"groups"`
}

// Hit 是一条规则命中的记录：Source 是真正取到值的属性名（可能是 Fallback），
// Value 是转换后的最终值，RuleGroup 是命中规则所属的组名。
type Hit struct {
	Source    string `json:"source"`
	Target    string `json:"target"`
	Value     string `json:"value"`
	RuleGroup string `json:"rule_group"`
}

// Result 是一次映射的输出：Mapped 是归一化后的字段表，Hits 按文档顺序排列。
type Result struct {
	Mapped map[string]string `json:"mapped"`
	Hits   []Hit             `json:"hits"`
}

// Map 按文档顺序应用**启用的**组：每条规则先看 source，缺失再看 fallback；
// 取到值立刻写入 target，而**已经写过的 target 不会被后面的规则覆盖** ——
// 所以"更具体的组"放上面、通用兜底组放下面就是一条优先级链。
//
// 一条规则的 source 与 fallback 都没值时为未命中：什么都不输出（不会写出空串），
// 让后面的规则（可能是另一个组里的同一个 target）有机会命中。
func Map(groups []Group, attrs map[string]any) Result {
	res := Result{Mapped: make(map[string]string), Hits: []Hit{}}
	for _, g := range groups {
		if !g.Enabled {
			continue
		}
		for _, rule := range g.Rules {
			target := strings.TrimSpace(rule.Target)
			// 空 target 是草稿里的半行规则（页面上还没选字段），不是错误
			if target == "" {
				continue
			}
			if _, mapped := res.Mapped[target]; mapped {
				continue // 首中即止：先命中的规则占住这个 target
			}
			value, source, ok := resolve(rule, attrs)
			if !ok {
				continue
			}
			res.Mapped[target] = value
			res.Hits = append(res.Hits, Hit{
				Source:    source,
				Target:    target,
				Value:     value,
				RuleGroup: groupLabel(g),
			})
		}
	}
	return res
}

// resolve 按 source → fallback 顺序取第一个非空值，并应用 transform。
// 返回的 key 是真正取到值的属性名，页面据此高亮"哪条属性被吃掉了"。
func resolve(rule Rule, attrs map[string]any) (value, source string, ok bool) {
	for _, key := range []string{rule.Source, rule.Fallback} {
		key = strings.TrimSpace(key)
		if key == "" {
			continue
		}
		raw, present := attrs[key]
		if !present {
			continue
		}
		text, usable := valueString(raw)
		if !usable {
			continue
		}
		// 先转换再判空：只有空白（或 trim 后为空）的属性等于没值，fallback 仍然有机会命中。
		text = applyTransform(rule.Transform, text)
		if strings.TrimSpace(text) == "" {
			continue
		}
		return text, key, true
	}
	return "", "", false
}

// applyTransform 容忍未知的 transform（老文档 / 前端草稿）：落库前 Normalize 会把它拦下来，
// 这里退化成"原样返回"，保证 Map 对任何输入都是全函数。
func applyTransform(transform, value string) string {
	switch strings.TrimSpace(transform) {
	case TransformLower:
		return strings.ToLower(value)
	case TransformTrim:
		return strings.TrimSpace(value)
	default:
		return value
	}
}

// valueString 把属性值转成映射后的展示字符串。不可表达的值（null / 序列化失败）
// 视为没值，而不是写成 "<nil>"。
func valueString(v any) (string, bool) {
	switch x := v.(type) {
	case nil:
		return "", false
	case string:
		return x, true
	case bool:
		return strconv.FormatBool(x), true
	case json.Number:
		return x.String(), true
	case float64:
		return strconv.FormatFloat(x, 'f', -1, 64), true
	case float32:
		return strconv.FormatFloat(float64(x), 'f', -1, 32), true
	case int:
		return strconv.Itoa(x), true
	case int64:
		return strconv.FormatInt(x, 10), true
	case uint64:
		return strconv.FormatUint(x, 10), true
	default:
		b, err := json.Marshal(x)
		if err != nil {
			return "", false
		}
		return string(b), true
	}
}

func groupLabel(g Group) string {
	if name := strings.TrimSpace(g.Name); name != "" {
		return name
	}
	return g.ID
}

// Normalize 去空白、给新组补一个 id，并校验文档。返回的文档可直接落盘；
// 错误信息是中文的，页面会原样展示，所以每条都要说清"哪一组、第几条、错在哪"。
func Normalize(groups []Group) ([]Group, error) {
	if len(groups) > MaxGroups {
		return nil, fmt.Errorf("最多 %d 个映射组，当前 %d 个", MaxGroups, len(groups))
	}
	out := make([]Group, 0, len(groups))
	for i, g := range groups {
		norm := Group{ID: strings.TrimSpace(g.ID), Name: strings.TrimSpace(g.Name), Enabled: g.Enabled}
		// 页面上「还没落盘的新组」用 local-* 临时 id；落盘时换成稳定 id，
		// 否则两个浏览器各自新建的组会在存储里撞成同一个 id。
		if norm.ID == "" || strings.HasPrefix(norm.ID, "local-") {
			norm.ID = newID()
		}
		if len(g.Rules) > MaxRulesPerGroup {
			return nil, fmt.Errorf("组「%s」最多 %d 条规则，当前 %d 条", groupRef(norm, i), MaxRulesPerGroup, len(g.Rules))
		}
		norm.Rules = make([]Rule, 0, len(g.Rules))
		seen := make(map[string]bool, len(g.Rules))
		for j, r := range g.Rules {
			rule := Rule{
				Source:    strings.TrimSpace(r.Source),
				Target:    strings.TrimSpace(r.Target),
				Transform: strings.TrimSpace(r.Transform),
				Fallback:  strings.TrimSpace(r.Fallback),
			}
			where := fmt.Sprintf("组「%s」第 %d 条规则", groupRef(norm, i), j+1)
			if rule.Source == "" {
				return nil, fmt.Errorf("%s缺少 source 属性名", where)
			}
			if rule.Target == "" {
				return nil, fmt.Errorf("%s缺少 target 字段", where)
			}
			if !targetSet[rule.Target] {
				return nil, fmt.Errorf("%s的 target %q 不在白名单内（可选：%s）", where, rule.Target, strings.Join(Targets, " / "))
			}
			if seen[rule.Target] {
				return nil, fmt.Errorf("组「%s」的 target %q 重复：同一组内一个字段只能映射一次", groupRef(norm, i), rule.Target)
			}
			seen[rule.Target] = true
			if rule.Transform != "" && rule.Transform != TransformLower && rule.Transform != TransformTrim {
				return nil, fmt.Errorf("%s的 transform %q 不支持（可选 %s / %s）", where, rule.Transform, TransformLower, TransformTrim)
			}
			norm.Rules = append(norm.Rules, rule)
		}
		out = append(out, norm)
	}
	return out, nil
}

// groupRef 是错误信息里指代一个组的最短说法：有名字用名字，没名字用序号。
func groupRef(g Group, index int) string {
	if g.Name != "" {
		return g.Name
	}
	return fmt.Sprintf("第 %d 组", index+1)
}

// newID 给还没落盘的新组一个稳定 id（页面按 id 选中/删除，重启后仍能对上）。
func newID() string {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "group"
	}
	return "g_" + hex.EncodeToString(b[:])
}
