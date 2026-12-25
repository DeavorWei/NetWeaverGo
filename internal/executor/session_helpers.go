package executor

import (
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/matcher"
)

// ErrorContext 错误上下文，用于传递错误检测信息给外部决策处理器。
type ErrorContext struct {
	Line     string
	Rule     *matcher.ErrorRule
	CmdIndex int
	Cmd      string
}

// parseInlineCommand 解析内联命令注释，返回实际命令和自定义超时。
func parseInlineCommand(rawCmd string) (string, time.Duration) {
	cmdToSend := rawCmd
	var customTimeout time.Duration

	if idx := strings.Index(rawCmd, "// nw-timeout="); idx != -1 {
		cmdToSend = strings.TrimSpace(rawCmd[:idx])
		timeoutStr := strings.TrimSpace(rawCmd[idx+len("// nw-timeout="):])
		if pd, err := time.ParseDuration(timeoutStr); err == nil {
			customTimeout = pd
		}
	}

	return cmdToSend, customTimeout
}

// extractPromptHint 从行中提取提示符提示。
// 上限放宽到 128 字节，避免长主机名被截断丢失起始 '<' 或 '[' 导致主机名指纹比对失真。
func extractPromptHint(line string) string {
	line = strings.TrimSpace(line)
	if len(line) > 128 {
		return line[len(line)-128:]
	}
	return line
}

// extractPromptHost 提取提示符中的主机名主干（剥离 HRP_M/HRP_S 等前缀、括号与视图后缀）。
// 例如: "<SW1>" -> "SW1", "[SW1-GE0/0/1]" -> "SW1", "HRP_M[FW-1]" -> "FW-1", "SW1(config-if)#" -> "SW1"。
func extractPromptHost(prompt string) string {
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
		inner := strings.TrimSpace(s[1 : len(s)-1])
		return inner
	}
	if strings.HasSuffix(s, "#") || strings.HasSuffix(s, ">") {
		s = strings.TrimSpace(s[:len(s)-1])
	}
	if idx := strings.Index(s, "("); idx > 0 {
		s = strings.TrimSpace(s[:idx])
	}
	return s
}

// matchesSessionPromptHost 检查候选提示符行是否与会话初始化指纹匹配同一设备主机名。
// 防止 display elabel 中的 [BackPlane_1]/[Slot_0]/[Main_Board] 或配置块中的 <configuration>/### 误截断输出。
func matchesSessionPromptHost(line, fingerprint string) bool {
	if strings.TrimSpace(fingerprint) == "" {
		return true
	}
	baseHost := extractPromptHost(fingerprint)
	if baseHost == "" {
		return true
	}
	cand := extractPromptHost(line)
	if cand == "" {
		return false
	}
	// 如果初始化指纹是视图提示符 (如 [Core-SW-1-GE0/0/1])，允许匹配完整前缀或逐段收窄的主干。
	// 首先检查候选主机名是否以 baseHost 开头，且后接结束符或视图分隔符 ('-', '(', '/', '\')。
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
	// 若初始化时处于子视图（如 [SW1-GE0/0/1]），退出到上层视图 [SW1] 或 <SW1> 也应放行：
	// 当 baseHost 含 '-' 且以 cand 为前缀（后接 '-'）时视为同一主机。
	if strings.HasPrefix(baseLower, candLower) && len(candLower) > 0 {
		sep := baseLower[len(candLower)]
		if sep == '-' || sep == '(' || sep == '/' || sep == '\\' {
			return true
		}
	}
	return false
}

// isHostnameChangeCommand 判断当前命令是否可能变更设备主机名提示符。
func isHostnameChangeCommand(cmd string) bool {
	lower := strings.ToLower(strings.TrimSpace(cmd))
	return strings.HasPrefix(lower, "sysname ") || strings.HasPrefix(lower, "hostname ")
}

// truncateStringDebug 截断字符串用于调试日志。
func truncateStringDebug(s string, maxLen int) string {
	if len(s) <= maxLen {
		return s
	}
	return s[:maxLen] + "..."
}
