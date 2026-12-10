// Package scorecfg 管理「评分维度」的定义：评估器（自动打分）与人工评分共用同一份量表。
//
// 为什么要有这一份：在此之前每个评估器各自决定分数量纲（0/1 通过与否、0~100 的主观分、
// 或一组中文标签），同一份评分进了趋势图却不可比。这里把「维度怎么打分」做成一份可编辑的
// 文档（数值范围 / 分类选项 / 布尔），评估器与人工评分只引用维度的名字，不再各写一套。
//
// 文档存控制面 settings 表（key: obs_score_configs），保存是整体替换：
// 页面提交的就是它看到的全量配置，删一个维度 = 提交时少一行，所以没有 DELETE 接口。
package scorecfg

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"unicode/utf8"

	"github.com/obsplatform/obs/server/internal/control"
)

// Kind 是一个维度的打分方式。只有这三种：数值（0~1 之类的连续分）、
// 分类（一组互斥标签）、布尔（是/否）。
type Kind string

const (
	KindNumeric     Kind = "numeric"
	KindCategorical Kind = "categorical"
	KindBoolean     Kind = "boolean"
)

// KindNames 是错误信息与页面下拉框共用的白名单顺序。
var KindNames = []string{string(KindNumeric), string(KindCategorical), string(KindBoolean)}

// Config 是一个评分维度。字段按 kind 生效：数值用 Min/Max，分类用 Categories，
// 布尔两者都不用（Normalize 会把不属于该 kind 的字段清空）。
type Config struct {
	Name        string   `json:"name"`
	Kind        Kind     `json:"kind"`
	Min         float64  `json:"min,omitempty"`        // numeric
	Max         float64  `json:"max,omitempty"`        // numeric
	Categories  []string `json:"categories,omitempty"` // categorical
	Description string   `json:"description,omitempty"`
	Archived    bool     `json:"archived,omitempty"`
	CreatedMs   int64    `json:"created_ms,omitempty"`
}

const (
	// MaxConfigs 是文档上限：够覆盖质量 / 安全 / 成本 / 语气这类维度组，又不至于让页面失控。
	MaxConfigs = 100
	// MaxNameChars 按字符（rune）算，中文维度名 8~16 个字远够用。
	MaxNameChars = 64
)

// SettingKey 是控制面里存整份维度文档的 key。
const SettingKey = "obs_score_configs"

// ErrNoControl 表示控制面不可用：维度定义必须落盘，不能只改内存。
var ErrNoControl = errors.New("控制面不可用：评分维度需要落盘")

// document 是落盘形状，与 GET/POST 的响应体一致（{"configs":[...]}）。
type document struct {
	Configs []Config `json:"configs"`
}

// Normalize 去空白、按 kind 收敛字段并校验，返回可直接落盘的文档。
// 错误信息是中文的，页面原样展示，所以每条都要说清「哪个维度、错在哪」。
func Normalize(in []Config) ([]Config, error) {
	if len(in) > MaxConfigs {
		return nil, fmt.Errorf("最多 %d 个评分维度，当前 %d 个", MaxConfigs, len(in))
	}
	out := make([]Config, 0, len(in))
	seen := make(map[string]bool, len(in))
	for i, c := range in {
		name := strings.TrimSpace(c.Name)
		if name == "" {
			return nil, fmt.Errorf("第 %d 个评分维度缺少名称", i+1)
		}
		if utf8.RuneCountInString(name) > MaxNameChars {
			return nil, fmt.Errorf("评分维度名称「%s」超过 %d 个字符", name, MaxNameChars)
		}
		if seen[name] {
			return nil, fmt.Errorf("评分维度「%s」已存在", name)
		}
		seen[name] = true
		cfg := Config{
			Name:        name,
			Kind:        Kind(strings.TrimSpace(string(c.Kind))),
			Description: strings.TrimSpace(c.Description),
			Archived:    c.Archived,
			CreatedMs:   c.CreatedMs,
		}
		switch cfg.Kind {
		case KindNumeric:
			// 没填范围（0,0）时按 0~1 归一：大多数数值维度就是「没通过 / 通过」或百分比。
			lo, hi := c.Min, c.Max
			if lo == 0 && hi == 0 {
				lo, hi = 0, 1
			}
			if !(lo < hi) {
				return nil, fmt.Errorf("评分维度「%s」的数值范围无效：min 必须小于 max（当前 %g ~ %g）", name, lo, hi)
			}
			cfg.Min, cfg.Max = lo, hi
		case KindCategorical:
			options, err := normalizeOptions(name, c.Categories)
			if err != nil {
				return nil, err
			}
			cfg.Categories = options
		case KindBoolean:
			// 布尔维度只有「是 / 否」，提交上来的 min/max/categories 一律忽略。
		default:
			if cfg.Kind == "" {
				return nil, fmt.Errorf("评分维度「%s」缺少类型（可选：%s）", name, strings.Join(KindNames, " / "))
			}
			return nil, fmt.Errorf("评分维度「%s」的类型「%s」不支持（可选：%s）", name, cfg.Kind, strings.Join(KindNames, " / "))
		}
		out = append(out, cfg)
	}
	return out, nil
}

// normalizeOptions 去空行（页面上还没填的新行）、去首尾空白，并要求至少两个互不重复的选项：
// 只有一个选项的分类维度等价于布尔，评估器会永远打同一个标签。
func normalizeOptions(name string, raw []string) ([]string, error) {
	options := make([]string, 0, len(raw))
	seen := make(map[string]bool, len(raw))
	for _, o := range raw {
		opt := strings.TrimSpace(o)
		if opt == "" {
			continue
		}
		if seen[opt] {
			return nil, fmt.Errorf("评分维度「%s」的选项「%s」重复", name, opt)
		}
		seen[opt] = true
		options = append(options, opt)
	}
	if len(options) < 2 {
		return nil, fmt.Errorf("分类维度「%s」至少需要 2 个选项（当前 %d 个，空选项已忽略）", name, len(options))
	}
	return options, nil
}

// Load 读回持久化的文档。从未保存过（或控制面缺失）时返回空数组而不是错误：
// 页面显示空列表，不把「还没配」报成故障。
func Load(ctx context.Context, ctl *control.Store) ([]Config, error) {
	if ctl == nil {
		return []Config{}, nil
	}
	var doc document
	ok, err := ctl.GetJSONSetting(ctx, SettingKey, &doc)
	if err != nil {
		return nil, fmt.Errorf("读取评分维度失败：%w", err)
	}
	if !ok || doc.Configs == nil {
		return []Config{}, nil
	}
	return doc.Configs, nil
}

// Save 落盘一份（已通过 Normalize 的）文档，整体替换。
func Save(ctx context.Context, ctl *control.Store, configs []Config) error {
	if ctl == nil {
		return ErrNoControl
	}
	if configs == nil {
		configs = []Config{}
	}
	if err := ctl.SetJSONSetting(ctx, SettingKey, document{Configs: configs}); err != nil {
		return fmt.Errorf("保存评分维度失败：%w", err)
	}
	return nil
}
