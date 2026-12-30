package matcher

import (
	"regexp"
	"strings"
	"sync"

	"github.com/NetWeaverGo/core/internal/logger"
)

var ansiEscapePattern = regexp.MustCompile(`\x1b\[[0-9;?]*[ -/]*[@-~]`)

// DefaultPrompts 常见的网络设备提示符结尾
var DefaultPrompts = []string{">", "#", "]"}

// DefaultPaginationPrompts 常见的网络设备分页截断提示符
var DefaultPaginationPrompts = []string{
	"---- More ----",
	"--More--",
	"---- More",
	"---- More System ----",
	"More:",
}

// StreamMatcher 动态流读取匹配器，负责检测错误行或提示符行
type StreamMatcher struct {
	Rules             []ErrorRule
	Prompts           []string
	PaginationPrompts []string
	PromptPatterns    []*regexp.Regexp // 正则模式（可选）
	ConfirmPatterns   []*regexp.Regexp // 交互确认提示符模式（如 [Y/N]）
	Policy            *MatchPolicy     // 外置策略引用
	Shadow            *ShadowMatcher   // 影子模式对比
	mu                sync.RWMutex
}

// NewStreamMatcher 默认初始化常见网络设备的报错匹配
func NewStreamMatcher() *StreamMatcher {
	return &StreamMatcher{
		Rules:             DefaultRules,
		Prompts:           DefaultPrompts,
		PaginationPrompts: DefaultPaginationPrompts,
		PromptPatterns:    nil,
		ConfirmPatterns:   CompileConfirmPatterns(DefaultConfirmPatterns),
	}
}

// NewStreamMatcherWithPolicy 基于指定策略初始化匹配器
func NewStreamMatcherWithPolicy(p *MatchPolicy) *StreamMatcher {
	m := NewStreamMatcher()
	if p != nil {
		m.ApplyPolicy(p)
	}
	return m
}

// ApplyPolicy 应用外置匹配策略
func (m *StreamMatcher) ApplyPolicy(p *MatchPolicy) {
	if p == nil {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	m.Policy = p
	if len(p.PromptPatterns) > 0 {
		m.PromptPatterns = p.CompilePromptRegexes()
	}
	if len(p.PagerPatterns) > 0 {
		m.PaginationPrompts = p.PagerPatterns
	}
	if len(p.ErrorRules) > 0 {
		m.Rules = p.ToCompiledErrorRules()
	}
	if len(p.ConfirmPatterns) > 0 {
		m.ConfirmPatterns = CompileConfirmPatterns(p.ConfirmPatterns)
	}
	// P0-4：策略更新后同步刷新影子对比的"新规则集"，避免先开启影子再应用策略时规则过期
	if m.Shadow != nil {
		m.Shadow.SetNewRules(m.Rules)
	}
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("Matcher", "-", "已应用匹配策略: vendor=%s scene=%s deviceType=%s prompts=%d pagers=%d errorRules=%d confirms=%d",
			p.Vendor, p.Scene, p.DeviceType, len(m.PromptPatterns), len(m.PaginationPrompts), len(m.Rules), len(m.ConfirmPatterns))
	}
}

// ShadowMetrics 返回影子对比统计指标（未启用影子模式时 ok=false）
func (m *StreamMatcher) ShadowMetrics() (ShadowMetrics, bool) {
	m.mu.RLock()
	shadow := m.Shadow
	m.mu.RUnlock()
	if shadow == nil || !shadow.IsEnabled() {
		return ShadowMetrics{}, false
	}
	return shadow.GetMetrics(), true
}

// EnableShadowMode 开启或关闭影子对比模式
func (m *StreamMatcher) EnableShadowMode(enabled bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.Shadow == nil {
		m.Shadow = NewShadowMatcher(DefaultRules, m.Rules, enabled)
	} else {
		m.Shadow.SetEnabled(enabled)
		m.Shadow.SetNewRules(m.Rules)
	}
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("Matcher", "-", "影子对比模式切换: enabled=%v newRules=%d", enabled, len(m.Rules))
	}
}

// SetPrompts 设置提示符后缀
func (m *StreamMatcher) SetPrompts(prompts []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.Prompts = prompts
}

// SetPaginationPrompts 设置分页提示符
func (m *StreamMatcher) SetPaginationPrompts(prompts []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.PaginationPrompts = prompts
}

// SetPromptPatterns 设置提示符正则模式
func (m *StreamMatcher) SetPromptPatterns(patterns []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.PromptPatterns = make([]*regexp.Regexp, 0, len(patterns))
	for _, pattern := range patterns {
		re, err := regexp.Compile(pattern)
		if err != nil {
			logger.Warn("Matcher", "-", "提示符正则编译失败(已跳过): pattern=%q err=%v", pattern, err)
			continue
		}
		m.PromptPatterns = append(m.PromptPatterns, re)
	}
}

// SetConfirmPatterns 设置交互确认提示符正则模式
func (m *StreamMatcher) SetConfirmPatterns(patterns []string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ConfirmPatterns = CompileConfirmPatterns(patterns)
}

// CheckConfirmPrompt 检查流末尾是否命中交互确认提示符（如 [Y/N]）
func (m *StreamMatcher) CheckConfirmPrompt(text string) (bool, string) {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return CheckConfirmPrompt(text, m.ConfirmPatterns)
}

// ConfigureFromProfile 从设备画像配置匹配器
func (m *StreamMatcher) ConfigureFromProfile(promptSuffixes []string, promptPatterns []string, paginationPatterns []string, confirmPatterns ...[]string) {
	m.mu.Lock()
	defer m.mu.Unlock()

	if len(promptSuffixes) > 0 {
		m.Prompts = promptSuffixes
	}
	if len(paginationPatterns) > 0 {
		m.PaginationPrompts = paginationPatterns
	}
	if len(promptPatterns) > 0 {
		m.PromptPatterns = make([]*regexp.Regexp, 0, len(promptPatterns))
		for _, pattern := range promptPatterns {
			re, err := regexp.Compile(pattern)
			if err != nil {
				logger.Warn("Matcher", "-", "画像提示符正则编译失败(已跳过): pattern=%q err=%v", pattern, err)
				continue
			}
			m.PromptPatterns = append(m.PromptPatterns, re)
		}
	}
	if len(confirmPatterns) > 0 && len(confirmPatterns[0]) > 0 {
		m.ConfirmPatterns = CompileConfirmPatterns(confirmPatterns[0])
	}
}

// MatchErrorRule 检查流数据的一行是否命中错误特征规则，返回是否命中和最高优先级的规则实体
func (m *StreamMatcher) MatchErrorRule(line string) (bool, *ErrorRule) {
	m.mu.RLock()
	shadow := m.Shadow
	m.mu.RUnlock()

	if shadow != nil && shadow.IsEnabled() {
		shadow.MatchBoth(line)
	}

	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, rule := range m.Rules {
		if rule.Pattern.MatchString(line) {
			if logger.IsVerboseEnabled() {
				logger.Verbose("Matcher", "-", "行命中错误规则: rule=%s severity=%s vendor=%s line=%q",
					rule.Name, rule.Severity.String(), rule.Vendor, truncateString(line, 200))
			}
			// 在此简单返回命中的首个规则。可以通过重排序保证 critical 优先
			return true, &rule
		}
	}
	return false, nil
}

// IsPrompt 检查字符流尾部是否为常见提示符（用于判读命令是否执行完毕）
// 重要：如果 chunk 中包含分页符，返回 false（分页处理优先）
//
// 语义与 MatchPrompt 完全一致，仅为兼容既有调用方的薄包装。
func (m *StreamMatcher) IsPrompt(chunk string) bool {
	ok, _ := m.MatchPrompt(chunk)
	return ok
}

// MatchPrompt 检查字符流尾部是否为提示符，命中时一并返回该提示符的整行文本。
// 返回的提示符行可用于反解设备视图（见 ResolveView）等需要上下文的场景。
func (m *StreamMatcher) MatchPrompt(chunk string) (bool, string) {
	cleanChunk := normalizeTerminalChunk(chunk)
	promptLine := extractLastNonEmptyLine(cleanChunk)
	if promptLine == "" {
		return false, ""
	}
	m.mu.RLock()
	defer m.mu.RUnlock()

	// 如果 chunk 中包含分页符，说明命令输出未完成，不应该认为是提示符
	// 这处理了分页符和提示符在同一 chunk 或相邻 chunk 的情况
	for _, paginationPrompt := range m.PaginationPrompts {
		if strings.Contains(cleanChunk, paginationPrompt) {
			if logger.IsVerboseEnabled() {
				logger.Verbose("Matcher", "-", "检测到分页符，抑制提示符判定: pager=%q line=%q", paginationPrompt, truncateString(promptLine, 120))
			}
			return false, ""
		}
	}

	// 特殊处理：华为格式提示符 <主机名>
	// 这种格式以 > 结尾，但前面有 < 包裹，如 <S2>
	if strings.HasPrefix(promptLine, "<") && strings.HasSuffix(promptLine, ">") {
		inner := strings.TrimPrefix(strings.TrimSuffix(promptLine, ">"), "<")
		// 内部应该有内容（主机名）
		if inner != "" && !strings.Contains(inner, " ") {
			return true, promptLine
		}
	}

	// 首先检查后缀匹配
	for _, prompt := range m.Prompts {
		if strings.HasSuffix(promptLine, prompt) && looksLikePromptLine(promptLine, prompt) {
			return true, promptLine
		}
	}

	// 然后检查正则模式匹配
	for _, pattern := range m.PromptPatterns {
		if pattern.MatchString(promptLine) {
			return true, promptLine
		}
	}

	return false, ""
}

// knownPromptPrefixes 已知的提示符前缀列表
// 这些前缀会出现在华为设备提示符的尖括号/方括号之前
var knownPromptPrefixes = []string{
	"HRP_M", // 华为双机热备 - 主设备
	"HRP_S", // 华为双机热备 - 备设备
}

// isValidPromptPrefix 检查前缀是否是已知的有效提示符前缀
func isValidPromptPrefix(prefix string) bool {
	if prefix == "" {
		return true // 无前缀是有效的（标准格式）
	}
	for _, p := range knownPromptPrefixes {
		if prefix == p {
			return true
		}
	}
	return false
}

// hasAlphaNumeric 检查字符串中是否至少包含一个字母或数字，避免纯符号行被误判为提示符
func hasAlphaNumeric(s string) bool {
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			return true
		}
	}
	return false
}

// IsPromptStrict 严格提示符检测（用于初始化阶段和分页后）
// 只接受"整行就是提示符"的格式，不接受混合行
// 华为格式: <主机名> 或 已知前缀<主机名>（如 HRP_M<FW-1>、HRP_S<FW-2>）
// 方括号格式: [主机名] 或 已知前缀[主机名]（如 HRP_M[FW-1]、HRP_S[FW-2]）
// Cisco/Huawei 特权模式: 整行必须是 主机名# 或 主机名>
func (m *StreamMatcher) IsPromptStrict(line string) bool {
	line = strings.TrimSpace(line)
	if line == "" {
		return false
	}

	// 华为尖括号格式（支持已知前缀）
	// 匹配: <hostname>, HRP_M<hostname>, HRP_S<hostname>
	// 排除 "<The current login time...>" 这类混合行
	if idx := strings.Index(line, "<"); idx >= 0 {
		if strings.HasSuffix(line, ">") {
			inner := line[idx+1 : len(line)-1]
			prefix := line[:idx]
			// 主机名不能包含空格且必须包含字母或数字，前缀必须是已知的（或为空）
			if inner != "" && !strings.Contains(inner, " ") && hasAlphaNumeric(inner) && isValidPromptPrefix(prefix) {
				return true
			}
		}
	}

	// 方括号格式（支持已知前缀）
	// 匹配: [hostname], HRP_M[hostname], HRP_S[hostname]
	if idx := strings.Index(line, "["); idx >= 0 {
		if strings.HasSuffix(line, "]") {
			inner := line[idx+1 : len(line)-1]
			prefix := line[:idx]
			// 主机名不能包含空格且必须包含字母或数字，前缀必须是已知的（或为空）
			if inner != "" && !strings.Contains(inner, " ") && hasAlphaNumeric(inner) && isValidPromptPrefix(prefix) {
				return true
			}
		}
	}

	// Cisco/Huawei 特权模式: 整行必须是 主机名# 或 主机名>
	// 必须以 # 或 > 结尾，且前面只有一个单词（主机名）
	for _, suffix := range []string{"#", ">"} {
		if strings.HasSuffix(line, suffix) {
			prefix := strings.TrimSuffix(line, suffix)
			// 主机名不能包含空格、必须包含字母或数字，不能包含 < 或 [（排除华为格式的变体）
			if prefix != "" && !strings.Contains(prefix, " ") && !strings.Contains(prefix, "<") && !strings.Contains(prefix, "[") && hasAlphaNumeric(prefix) {
				return true
			}
		}
	}

	// 检查正则模式匹配（同样拒绝不含任何字母或数字的纯符号行，如 "--->", "[---]", "<--->"）
	if !hasAlphaNumeric(line) {
		return false
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, pattern := range m.PromptPatterns {
		if pattern.MatchString(line) {
			return true
		}
	}

	return false
}

// IsPaginationPrompt 检查字符流中是否包含了分页拦截符 (如 ---- More ----)
func (m *StreamMatcher) IsPaginationPrompt(chunk string) bool {
	cleanChunk := normalizeTerminalChunk(chunk)
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, prompt := range m.PaginationPrompts {
		if strings.Contains(cleanChunk, prompt) {
			return true
		}
	}
	return false
}

func normalizeTerminalChunk(chunk string) string {
	chunk = ansiEscapePattern.ReplaceAllString(chunk, "")
	chunk = strings.ReplaceAll(chunk, "\r", "")
	return strings.TrimSpace(chunk)
}

func extractLastNonEmptyLine(chunk string) string {
	lines := strings.Split(chunk, "\n")
	for i := len(lines) - 1; i >= 0; i-- {
		line := strings.TrimSpace(lines[i])
		if line != "" {
			return line
		}
	}
	return ""
}

func looksLikePromptLine(line string, prompt string) bool {
	trimmed := strings.TrimSpace(strings.TrimSuffix(line, prompt))
	switch prompt {
	case "#":
		// Cisco/Huawei 特权模式: 主机名# 或 主机名#
		// 也支持格式如 <主机名>#（虽然少见）
		return trimmed != ""
	case ">":
		// 华为格式: <主机名> 或 主机名>
		// 检查是否是华为格式 <主机名>
		if strings.HasPrefix(trimmed, "<") && !strings.HasSuffix(trimmed, ">") {
			// 格式如 <S2，说明是 <S2> 被截断后的提示符
			return true
		}
		return trimmed != ""
	case "]":
		// 其他格式如 [主机名]
		return trimmed != ""
	default:
		return trimmed != ""
	}
}

// truncateString 截断字符串用于日志输出
func truncateString(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}
