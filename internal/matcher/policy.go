package matcher

import (
	"embed"
	"encoding/json"
	"regexp"
	"strings"
	"sync"

	"github.com/NetWeaverGo/core/internal/logger"
)

//go:embed policies/*.json
var policiesFS embed.FS

// ErrorRuleDef 策略中的错误规则定义
type ErrorRuleDef struct {
	Name     string `json:"name"`
	Pattern  string `json:"pattern"`
	Severity string `json:"severity"` // warning | critical
	Vendor   string `json:"vendor"`
	Message  string `json:"message"`
}

// MatchPolicy 匹配策略模型
type MatchPolicy struct {
	Scene                string         `json:"scene"`      // collect | inspect | diagnose | *
	Vendor               string         `json:"vendor"`     // huawei | h3c | cisco | *
	DeviceType           string         `json:"deviceType"` // router | switch | firewall | *
	PromptPatterns       []string       `json:"promptPatterns"`
	PagerPatterns        []string       `json:"pagerPatterns"`
	ErrorRules           []ErrorRuleDef `json:"errorRules"`
	ConfirmPatterns      []string       `json:"confirmPatterns"`
	ValidateModel        string         `json:"validateModel"`        // echo_align | exact | any
	NeedPrompt           bool           `json:"needPrompt"`           // 是否需要提示符匹配
	ReceiveFilterKeys    []string       `json:"receiveFilterKeys"`    // ANSI 残留过滤
	ConnectCommandPolicy int            `json:"connectCommandPolicy"` // 回显拼接策略
}

// PolicyMatcher 策略匹配解析器
type PolicyMatcher struct {
	mu       sync.RWMutex
	policies []*MatchPolicy
	fallback *MatchPolicy
}

var (
	defaultPolicyMatcher     *PolicyMatcher
	defaultPolicyMatcherOnce sync.Once
)

// GetDefaultPolicyMatcher 获取策略匹配器单例
func GetDefaultPolicyMatcher() *PolicyMatcher {
	defaultPolicyMatcherOnce.Do(func() {
		pm := NewPolicyMatcher()
		if err := pm.LoadEmbedded(); err != nil {
			logger.Error("PolicyMatcher", "-", "加载内置匹配策略失败: %v", err)
		}
		defaultPolicyMatcher = pm
	})
	return defaultPolicyMatcher
}

// NewPolicyMatcher 创建策略匹配器
func NewPolicyMatcher() *PolicyMatcher {
	return &PolicyMatcher{}
}

// LoadEmbedded 从嵌入文件系统加载策略
func (pm *PolicyMatcher) LoadEmbedded() error {
	pm.mu.Lock()
	defer pm.mu.Unlock()

	entries, err := policiesFS.ReadDir("policies")
	if err != nil {
		return err
	}

	skipped := 0
	for _, entry := range entries {
		if strings.HasSuffix(entry.Name(), ".json") {
			data, err := policiesFS.ReadFile("policies/" + entry.Name())
			if err != nil {
				logger.Warn("PolicyMatcher", "-", "读取策略文件失败(已跳过): file=%s err=%v", entry.Name(), err)
				skipped++
				continue
			}
			p := &MatchPolicy{}
			if err := json.Unmarshal(data, p); err != nil {
				logger.Warn("PolicyMatcher", "-", "解析策略文件失败(已跳过): file=%s err=%v", entry.Name(), err)
				skipped++
				continue
			}
			if entry.Name() == "default.json" {
				pm.fallback = p
			} else {
				pm.policies = append(pm.policies, p)
			}
		}
	}
	logger.Info("PolicyMatcher", "-", "内置匹配策略加载完成: policies=%d hasFallback=%v skipped=%d",
		len(pm.policies), pm.fallback != nil, skipped)
	return nil
}

// clonePolicy 返回策略副本，避免调用方修改内部单例状态（P2-5）
func clonePolicy(p *MatchPolicy) *MatchPolicy {
	if p == nil {
		return nil
	}
	cp := *p
	return &cp
}

// Resolve 根据场景、厂商、设备类型解析最优策略
func (pm *PolicyMatcher) Resolve(scene, vendor, deviceType string) *MatchPolicy {
	pm.mu.RLock()
	defer pm.mu.RUnlock()

	s := strings.ToLower(strings.TrimSpace(scene))
	v := strings.ToLower(strings.TrimSpace(vendor))
	d := strings.ToLower(strings.TrimSpace(deviceType))

	if s == "" {
		s = "*"
	}
	if v == "" {
		v = "*"
	}
	if d == "" {
		d = "*"
	}

	// 查找匹配：优先级 1. 厂商 + 场景 + 设备类型完全匹配
	for _, p := range pm.policies {
		if strings.EqualFold(p.Vendor, v) && strings.EqualFold(p.Scene, s) && strings.EqualFold(p.DeviceType, d) {
			return clonePolicy(p)
		}
	}

	// 优先级 2. 厂商匹配 + 场景或设备类型通配
	for _, p := range pm.policies {
		if strings.EqualFold(p.Vendor, v) &&
			(p.Scene == s || p.Scene == "*") &&
			(p.DeviceType == d || p.DeviceType == "*") {
			return clonePolicy(p)
		}
	}

	// 优先级 3. 全局通配策略
	for _, p := range pm.policies {
		if (p.Vendor == v || p.Vendor == "*") &&
			(p.Scene == s || p.Scene == "*") &&
			(p.DeviceType == d || p.DeviceType == "*") {
			return clonePolicy(p)
		}
	}

	if pm.fallback != nil {
		return clonePolicy(pm.fallback)
	}

	// 最终保底默认对象
	logger.Warn("PolicyMatcher", "-", "未命中任何策略且 default.json 缺失，使用硬编码保底策略: scene=%s vendor=%s deviceType=%s", s, v, d)
	return &MatchPolicy{
		Scene:      "*",
		Vendor:     "*",
		DeviceType: "*",
		PromptPatterns: []string{
			"^(?:HRP_[MS])?<[^\\s<>]+>\\s*$",
			"^(?:HRP_[MS])?\\[[^\\s\\[\\]]+\\]\\s*$",
			"^[A-Za-z0-9_.-]+(?:\\([^\\s)]+\\))?[>#]\\s*$",
		},
		PagerPatterns: DefaultPaginationPrompts,
		NeedPrompt:    true,
	}
}

// ToCompiledErrorRules 将策略错误规则转为已编译 ErrorRule
func (p *MatchPolicy) ToCompiledErrorRules() []ErrorRule {
	if len(p.ErrorRules) == 0 {
		return DefaultRules
	}

	var rules []ErrorRule
	for _, r := range p.ErrorRules {
		sev := SeverityWarning
		if strings.EqualFold(r.Severity, "critical") {
			sev = SeverityCritical
		}
		re, err := regexp.Compile(r.Pattern)
		if err != nil {
			logger.Warn("PolicyMatcher", "-", "错误规则正则编译失败(已跳过): name=%s pattern=%s err=%v", r.Name, r.Pattern, err)
			continue
		}
		rules = append(rules, ErrorRule{
			Name:     r.Name,
			Pattern:  re,
			Severity: sev,
			Vendor:   r.Vendor,
			Message:  r.Message,
		})
	}

	if len(rules) == 0 {
		logger.Warn("PolicyMatcher", "-", "策略错误规则全部编译失败(vendor=%s scene=%s total=%d)", p.Vendor, p.Scene, len(p.ErrorRules))
	}

	return rules
}

// CompilePromptRegexes 编译提示符正则表达式
func (p *MatchPolicy) CompilePromptRegexes() []*regexp.Regexp {
	var regexes []*regexp.Regexp
	for _, pat := range p.PromptPatterns {
		re, err := regexp.Compile(pat)
		if err != nil {
			logger.Warn("PolicyMatcher", "-", "提示符正则编译失败(已跳过): pattern=%s err=%v", pat, err)
			continue
		}
		regexes = append(regexes, re)
	}
	return regexes
}
