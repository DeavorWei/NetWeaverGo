package matcher

import (
	"regexp"
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
)

// PromptRecognizer binds strict prompt syntax validation with the session's
// calibrated device hostname fingerprint so mid-output brackets (e.g.
// [Slot_0], [BackPlane_1], [Main_Board]) cannot prematurely terminate a command
// on either active lines or committed lines.
type PromptRecognizer struct {
	matcher        *StreamMatcher
	vendor         string
	rawFingerprint string
	hostIdentity   string
}

// NewPromptRecognizer creates a new session-scoped prompt recognizer.
func NewPromptRecognizer(m *StreamMatcher, vendor string) *PromptRecognizer {
	if m == nil {
		m = NewStreamMatcher()
	}
	return &PromptRecognizer{
		matcher: m,
		vendor:  strings.TrimSpace(vendor),
	}
}

// SetMatcher updates the underlying StreamMatcher (if non-nil).
func (r *PromptRecognizer) SetMatcher(m *StreamMatcher) {
	if r != nil && m != nil {
		r.matcher = m
	}
}

// Matcher returns the underlying StreamMatcher.
func (r *PromptRecognizer) Matcher() *StreamMatcher {
	if r == nil {
		return nil
	}
	return r.matcher
}

// Calibrate locks the recognizer to the real prompt line returned by the device.
func (r *PromptRecognizer) Calibrate(promptLine string) {
	if r == nil {
		return
	}
	hint := ExtractPromptHint(promptLine)
	if hint == "" {
		logger.Warn("PromptRecognizer", "-", "提示符校准跳过：输入为空或无法提取指纹")
		return
	}
	r.rawFingerprint = hint
	r.hostIdentity = ExtractPromptHost(hint)
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("PromptRecognizer", "-", "提示符指纹已校准: vendor=%s host=%q fingerprint=%q",
			r.vendor, r.hostIdentity, truncateString(r.rawFingerprint, 128))
	}
}

// Fingerprint returns the calibrated prompt fingerprint string.
func (r *PromptRecognizer) Fingerprint() string {
	if r == nil {
		return ""
	}
	return r.rawFingerprint
}

// HostIdentity returns the extracted hostname stem from the calibrated prompt.
func (r *PromptRecognizer) HostIdentity() string {
	if r == nil {
		return ""
	}
	return r.hostIdentity
}

// IsCalibrated reports whether a host fingerprint has been learned.
func (r *PromptRecognizer) IsCalibrated() bool {
	return r != nil && r.rawFingerprint != ""
}

// Match checks whether line is a real CLI prompt for this session.
// Both active lines and committed lines MUST pass through this check.
// When allowHostChange is true (e.g. sysname/hostname commands), hostname
// fingerprint matching is bypassed for this match so the caller can recalibrate.
func (r *PromptRecognizer) Match(line string, allowHostChange bool) (bool, string) {
	if r == nil {
		return false, ""
	}
	trimmed := strings.TrimSpace(line)
	if trimmed == "" {
		return false, ""
	}
	if !r.matcher.IsPromptStrict(trimmed) {
		return false, ""
	}
	if r.rawFingerprint != "" && !allowHostChange {
		if !MatchesPromptHost(trimmed, r.rawFingerprint) {
			if logger.IsVerboseEnabled() {
				logger.Verbose("PromptRecognizer", "-", "提示符指纹不匹配，拒绝候选行: vendor=%s expectedHost=%q candidate=%q",
					r.vendor, r.hostIdentity, truncateString(trimmed, 120))
			}
			return false, ""
		}
	}
	return true, ExtractPromptHint(trimmed)
}

// ExtractPromptHint trims whitespace and keeps up to the trailing 128 bytes
// of a prompt line so long hostnames do not lose their leading '<' or '['.
func ExtractPromptHint(line string) string {
	line = strings.TrimSpace(line)
	if len(line) > 128 {
		return line[len(line)-128:]
	}
	return line
}

// ExtractPromptHost extracts the hostname stem from a prompt line, stripping
// HA prefixes (HRP_M/HRP_S), enclosing brackets, and view/mode suffixes.
// Examples:
//   - "<SW1>" -> "SW1"
//   - "[SW1-GE0/0/1]" -> "SW1-GE0/0/1"
//   - "HRP_M[FW-1]" -> "FW-1"
//   - "SW1(config-if)#" -> "SW1"
//   - "user@ubuntu-server:/tmp$" -> "user@ubuntu-server"
func ExtractPromptHost(prompt string) string {
	s := strings.TrimSpace(prompt)
	if s == "" {
		return ""
	}
	for _, prefix := range []string{"HRP_M", "HRP_S"} {
		if strings.HasPrefix(s, prefix) && len(s) > len(prefix) {
			next := s[len(prefix)]
			if next == '<' || next == '[' {
				s = s[len(prefix):]
				break
			}
		}
	}
	if strings.HasPrefix(s, "<") && strings.HasSuffix(s, ">") {
		return strings.TrimSpace(s[1 : len(s)-1])
	}
	if strings.HasPrefix(s, "[") && strings.HasSuffix(s, "]") {
		return strings.TrimSpace(s[1 : len(s)-1])
	}
	// Linux/shell style: user@host:/path$ or user@host:~$ or user@host:#
	if atIdx := strings.Index(s, "@"); atIdx > 0 {
		if colonIdx := strings.Index(s[atIdx:], ":"); colonIdx > 0 {
			return strings.TrimSpace(s[:atIdx+colonIdx])
		}
	}
	if strings.HasSuffix(s, "#") || strings.HasSuffix(s, ">") || strings.HasSuffix(s, "$") {
		s = strings.TrimSpace(s[:len(s)-1])
	}
	if idx := strings.Index(s, "("); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	return s
}

// MatchesPromptHost reports whether candidate line matches the session's
// calibrated hostname fingerprint.
func MatchesPromptHost(line, fingerprint string) bool {
	if strings.TrimSpace(fingerprint) == "" {
		return true
	}
	baseHost := ExtractPromptHost(fingerprint)
	if baseHost == "" {
		return true
	}
	cand := ExtractPromptHost(line)
	if cand == "" {
		return false
	}

	baseLower := strings.ToLower(baseHost)
	candLower := strings.ToLower(cand)
	if candLower == baseLower {
		return true
	}
	if strings.HasPrefix(candLower, baseLower) {
		sep := candLower[len(baseLower)]
		if sep == '-' || sep == '(' || sep == '/' || sep == '\\' {
			return true
		}
	}
	// Allow stepping back up from a subview (e.g. calibrated at [SW1-GE0/0/1] -> [SW1] or <SW1>).
	if strings.HasPrefix(baseLower, candLower) && len(candLower) > 0 {
		sep := baseLower[len(candLower)]
		if sep == '-' || sep == '(' || sep == '/' || sep == '\\' {
			return true
		}
	}
	return false
}

// AnalyzedError captures a deduplicated error block discovered across a
// completed command's output lines.
type AnalyzedError struct {
	Rule     *ErrorRule
	Line     string
	AllLines []string
}

var caretOnlyLinePattern = regexp.MustCompile(`^\s*\^\s*$`)

// AnalyzeOutputErrors scans all normalized lines of a completed command in one
// pass, returning at most one deduplicated critical error block (preferring a
// descriptive error line over a bare '^' marker) plus any warning hits.
func AnalyzeOutputErrors(m *StreamMatcher, lines []string) (critical *AnalyzedError, warnings []AnalyzedError) {
	if m == nil || len(lines) == 0 {
		return nil, nil
	}
	for _, line := range lines {
		matched, rule := m.MatchErrorRule(line)
		if !matched || rule == nil {
			continue
		}
		ruleCopy := *rule
		if rule.Severity == SeverityWarning {
			warnings = append(warnings, AnalyzedError{
				Rule:     &ruleCopy,
				Line:     line,
				AllLines: []string{line},
			})
			continue
		}
		// Critical error: merge multiple critical lines into one block.
		if critical == nil {
			critical = &AnalyzedError{
				Rule:     &ruleCopy,
				Line:     line,
				AllLines: []string{line},
			}
			continue
		}
		critical.AllLines = append(critical.AllLines, line)
		// Prefer descriptive error line over a bare '^' position marker.
		if caretOnlyLinePattern.MatchString(critical.Line) && !caretOnlyLinePattern.MatchString(line) {
			critical.Rule = &ruleCopy
			critical.Line = line
		}
	}
	if (critical != nil || len(warnings) > 0) && (logger.IsDebugEnabled() || logger.IsVerboseEnabled()) {
		critRule := ""
		if critical != nil && critical.Rule != nil {
			critRule = critical.Rule.Name
		}
		logger.Debug("PromptRecognizer", "-", "输出错误分析完成: lines=%d hasCritical=%v critRule=%s warnings=%d",
			len(lines), critical != nil, critRule, len(warnings))
	}
	return critical, warnings
}
