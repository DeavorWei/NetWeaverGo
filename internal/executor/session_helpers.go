package executor

import (
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/matcher"
	"github.com/NetWeaverGo/core/internal/terminal"
)

// sanitizeCmdForLog 对待写入日志的 CLI 命令执行敏感凭据脱敏。
// 显式传入空 command 上下文，以确保 sensitive_cmd.json 中的厂商规则被匹配应用。
func sanitizeCmdForLog(vendor, cmd string) string {
	return logger.WithVendor(vendor).WithCommand("").Sanitize(cmd)
}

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
		} else {
			logger.Warn("Executor", "-", "忽略无效的内联超时参数: raw=%q err=%v", timeoutStr, err)
		}
	}

	return cmdToSend, customTimeout
}

// extractPromptHint delegates to matcher.ExtractPromptHint.
func extractPromptHint(line string) string {
	return matcher.ExtractPromptHint(line)
}

// extractPromptHost delegates to matcher.ExtractPromptHost.
func extractPromptHost(prompt string) string {
	return matcher.ExtractPromptHost(prompt)
}

// matchesSessionPromptHost delegates to matcher.MatchesPromptHost.
func matchesSessionPromptHost(line, fingerprint string) bool {
	return matcher.MatchesPromptHost(line, fingerprint)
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

// NormalizeOutput 规范化输出（复用终端重放后的规范化文本）。
func NormalizeOutput(chunk string, width int) string {
	replayer := terminal.NewReplayer(width)
	replayer.Process(chunk)

	lines := replayer.Lines()
	active := replayer.ActiveLine()

	result := strings.Join(lines, "\n")
	if active != "" {
		if result != "" {
			result += "\n"
		}
		result += active
	}
	return result
}
