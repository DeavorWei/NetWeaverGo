package executor

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
)

func (e *DeviceExecutor) buildUnifiedPlanCommands(commands []PlannedCommand) ([]PlannedCommand, int) {
	initCommands := e.buildInitCommands(commands)
	if len(initCommands) == 0 {
		merged := make([]PlannedCommand, len(commands))
		copy(merged, commands)
		return merged, 0
	}

	merged := make([]PlannedCommand, 0, len(initCommands)+len(commands))
	merged = append(merged, initCommands...)
	merged = append(merged, commands...)
	return merged, len(initCommands)
}

func (e *DeviceExecutor) buildInitCommandGroups(commands []PlannedCommand) (preCmds, disablePagerCmds, extraCmds []PlannedCommand) {
	initTimeout := e.getInitTimeout(commands)
	if initTimeout <= 0 {
		initTimeout = 30 * time.Second
	}

	for i, cmd := range e.preCommands {
		cmd = strings.TrimSpace(cmd)
		if cmd == "" {
			continue
		}
		preCmds = append(preCmds, PlannedCommand{
			Key:             fmt.Sprintf("__init_pre_%d", i),
			Command:         cmd,
			Timeout:         initTimeout,
			ContinueOnError: false,
			StopOnError:     true,
		})
	}

	if e.deviceProfile != nil {
		for i, cmd := range e.deviceProfile.Init.DisablePagerCommands {
			cmd = strings.TrimSpace(cmd)
			if cmd == "" {
				continue
			}
			disablePagerCmds = append(disablePagerCmds, PlannedCommand{
				Key:             fmt.Sprintf("__init_disable_pager_%d", i),
				Command:         cmd,
				Timeout:         initTimeout,
				ContinueOnError: true,
			})
		}
		for i, cmd := range e.deviceProfile.Init.ExtraCommands {
			cmd = strings.TrimSpace(cmd)
			if cmd == "" {
				continue
			}
			extraCmds = append(extraCmds, PlannedCommand{
				Key:             fmt.Sprintf("__init_extra_%d", i),
				Command:         cmd,
				Timeout:         initTimeout,
				ContinueOnError: true,
			})
		}
	}

	return preCmds, disablePagerCmds, extraCmds
}

func (e *DeviceExecutor) buildInitCommands(commands []PlannedCommand) []PlannedCommand {
	preCmds, disablePagerCmds, extraCmds := e.buildInitCommandGroups(commands)
	result := make([]PlannedCommand, 0, len(preCmds)+len(disablePagerCmds)+len(extraCmds))
	result = append(result, preCmds...)
	result = append(result, disablePagerCmds...)
	result = append(result, extraCmds...)
	return result
}

func (e *DeviceExecutor) computeInitDuration(results []*CommandResult, initCmdCount int) time.Duration {
	if initCmdCount <= 0 || len(results) == 0 {
		return 0
	}
	limit := initCmdCount
	if limit > len(results) {
		limit = len(results)
	}
	var total time.Duration
	for i := 0; i < limit; i++ {
		if results[i] != nil {
			total += results[i].Duration
		}
	}
	return total
}

func (e *DeviceExecutor) dropInitResults(results []*CommandResult, initCmdCount int) []*CommandResult {
	if initCmdCount <= 0 {
		return results
	}
	if len(results) <= initCmdCount {
		// L-001 修复：添加 Warning 日志记录初始化阶段失败
		logger.Warn("Executor", e.IP, "初始化命令结果被丢弃: initCmdCount=%d, resultsCount=%d, 初始化阶段可能失败",
			initCmdCount, len(results))
		return []*CommandResult{}
	}
	trimmed := make([]*CommandResult, len(results)-initCmdCount)
	copy(trimmed, results[initCmdCount:])
	return trimmed
}

func (e *DeviceExecutor) dropInitKeys(keys []string, initCmdCount int) []string {
	if initCmdCount <= 0 {
		return keys
	}
	if len(keys) <= initCmdCount {
		return []string{}
	}
	trimmed := make([]string, len(keys)-initCmdCount)
	copy(trimmed, keys[initCmdCount:])
	return trimmed
}

// processResultsWithKeys 处理结果并回填 CommandKey
// 确保结果与计划命令一一对应
// P2修复：当 results==0 时按计划命令数补齐失败结果
func (e *DeviceExecutor) processResultsWithKeys(
	results []*CommandResult,
	commandKeys []string,
	plannedCmds []PlannedCommand,
) []*CommandResult {
	// P2修复：空结果时按计划命令数补齐失败结果
	if len(results) == 0 && len(plannedCmds) > 0 {
		logger.Warn("Executor", e.IP, "执行结果为空，按计划命令数(%d)补齐失败结果", len(plannedCmds))
		processed := make([]*CommandResult, 0, len(plannedCmds))
		for i, cmd := range plannedCmds {
			key := ""
			if i < len(commandKeys) {
				key = commandKeys[i]
			}
			processed = append(processed, &CommandResult{
				Index:        i,
				CommandKey:   key,
				Command:      cmd.Command,
				Success:      false,
				ErrorMessage: "missing result",
			})
		}
		return processed
	}

	if len(results) == 0 {
		logger.Warn("Executor", e.IP, "执行结果为空且无计划命令")
		return make([]*CommandResult, 0)
	}

	// P2修复：处理结果数量大于命令数量的情况（截断）
	if len(results) > len(plannedCmds) {
		logger.Warn("Executor", e.IP, "结果数量超过命令数量，截断多余结果: results=%d, commands=%d",
			len(results), len(plannedCmds))
		results = results[:len(plannedCmds)]
	}

	// 如果结果数量与命令数量不一致，记录警告
	if len(results) != len(plannedCmds) {
		logger.Warn("Executor", e.IP, "结果数量与命令数量不一致: results=%d, commands=%d",
			len(results), len(plannedCmds))
	}

	// 回填 CommandKey
	processed := make([]*CommandResult, 0, len(plannedCmds))
	for i, result := range results {
		if result == nil {
			// 补齐空结果
			result = &CommandResult{
				Index:        i,
				Success:      false,
				ErrorMessage: "missing result",
			}
		}
		// 回填 CommandKey（按索引对应）
		if i < len(commandKeys) && commandKeys[i] != "" {
			result.CommandKey = commandKeys[i]
		}
		// 回填 Command 文本（如果为空）
		if result.Command == "" && i < len(plannedCmds) {
			result.Command = plannedCmds[i].Command
		}
		processed = append(processed, result)
	}

	// 如果结果数量少于命令数量，补齐失败结果
	for i := len(results); i < len(plannedCmds); i++ {
		key := ""
		if i < len(commandKeys) {
			key = commandKeys[i]
		}
		logger.Warn("Executor", e.IP, "命令 %d (%s) 缺少结果，补齐失败记录", i, plannedCmds[i].Key)
		processed = append(processed, &CommandResult{
			Index:        i,
			CommandKey:   key,
			Command:      plannedCmds[i].Command,
			Success:      false,
			ErrorMessage: "missing result",
		})
	}

	return processed
}

// getDefaultTimeout 获取默认超时
func (e *DeviceExecutor) getDefaultTimeout(commands []PlannedCommand) time.Duration {
	if len(commands) > 0 && commands[0].Timeout > 0 {
		return commands[0].Timeout
	}
	return 30 * time.Second
}

// getInitTimeout 获取初始化超时
func (e *DeviceExecutor) getInitTimeout(commands []PlannedCommand) time.Duration {
	if len(commands) > 0 && commands[0].Timeout > 0 {
		return commands[0].Timeout
	}
	return 30 * time.Second
}

// ErrorClass 错误分类
type ErrorClass string

const (
	ErrorClassTransport     ErrorClass = "transport"      // 传输层错误（连接断开等）
	ErrorClassTimeout       ErrorClass = "timeout"        // 超时错误
	ErrorClassCommand       ErrorClass = "command"        // 命令执行错误（设备返回错误）
	ErrorClassContextCancel ErrorClass = "context_cancel" // 上下文取消
	ErrorClassUnknown       ErrorClass = "unknown"        // 未知错误
)

// classifyRunError 对执行错误进行分类
// 优先匹配结构化哨兵错误，彻底移除泛化中文关键词 "失败"/"错误" 防止传输故障被误判为命令错误。
func classifyRunError(err error) ErrorClass {
	if err == nil {
		return ""
	}

	// 1. 优先检查结构化哨兵与标准上下文错误
	if errors.Is(err, context.Canceled) {
		return ErrorClassContextCancel
	}
	if errors.Is(err, ErrCommandTotalTimeout) ||
		errors.Is(err, ErrCommandIdleTimeout) ||
		errors.Is(err, context.DeadlineExceeded) {
		return ErrorClassTimeout
	}
	if errors.Is(err, ErrTransportClosed) ||
		errors.Is(err, ErrTransportIO) ||
		errors.Is(err, ErrSessionTainted) ||
		errors.Is(err, ErrPaginationLimitExceeded) {
		return ErrorClassTransport
	}
	if errors.Is(err, ErrDeviceCommandFailed) ||
		errors.Is(err, ErrRiskBlocked) ||
		errors.Is(err, ErrRiskRejected) ||
		errors.Is(err, ErrConfirmRejected) ||
		errors.Is(err, ErrViewShiftFailed) ||
		errors.Is(err, ErrInvalidCommandInput) {
		return ErrorClassCommand
	}

	// 2. 兜底：网络超时接口
	if isTimeoutError(err) {
		return ErrorClassTimeout
	}

	// 3. 兜底：大小写不敏感英文传输关键字（兼容底层库直接抛出的原始错误）
	errStrLower := strings.ToLower(err.Error())
	transportKeywords := []string{
		"connection reset", "connection refused", "broken pipe",
		"network is unreachable", "no such host", "dial tcp",
		"eof", "ssh: handshake failed", "会话被远端断开",
		"telnet negotiation failed", "telnet auth failed",
		"connection error", "设备连接被远端断开",
	}
	for _, kw := range transportKeywords {
		if strings.Contains(errStrLower, kw) {
			return ErrorClassTransport
		}
	}

	// 4. 兜底：明确英文 CLI 错误特征（不含泛化中文 "失败"/"错误"）
	commandKeywords := []string{
		"invalid", "unknown command", "syntax error",
		"unrecognized", "not found",
	}
	for _, kw := range commandKeywords {
		if strings.Contains(errStrLower, kw) {
			return ErrorClassCommand
		}
	}

	return ErrorClassUnknown
}

// isFatalError 基于策略矩阵判断是否为致命错误
// 重要：当 Runner 已决定中止并返回 ErrViewShiftFailed / ErrConfirmRejected / ErrRiskRejected /
// ErrRiskBlocked / ErrInvalidCommandInput 时，说明安全护栏已明确拦截，绝不可被 plan.ContinueOnCmdError 吞掉。
func (e *DeviceExecutor) isFatalError(err error, plan ExecutionPlan) bool {
	if err == nil {
		return false
	}

	if errors.Is(err, ErrViewShiftFailed) ||
		errors.Is(err, ErrConfirmRejected) ||
		errors.Is(err, ErrRiskRejected) ||
		errors.Is(err, ErrRiskBlocked) ||
		errors.Is(err, ErrInvalidCommandInput) {
		return true
	}

	errorClass := classifyRunError(err)

	switch errorClass {
	case ErrorClassTransport:
		// 传输错误仅在 AbortOnTransportErr=true 时标记为 fatal
		return plan.AbortOnTransportErr

	case ErrorClassTimeout:
		// 超时错误仅在 AbortOnCommandTimeout=true 时标记为 fatal
		return plan.AbortOnCommandTimeout

	case ErrorClassContextCancel:
		// 上下文取消总是 fatal
		return true

	case ErrorClassCommand:
		// 命令错误遵循 ContinueOnCmdError
		// 如果 ContinueOnCmdError=true 则不 fatal，否则 fatal
		return !plan.ContinueOnCmdError

	default:
		// P1修复：unknown 错误回退到传输错误策略
		// 假设可能是未识别的传输错误，遵循 AbortOnTransportErr 策略
		logger.Warn("Executor", e.IP, "未识别错误类型，回退到传输错误策略(AbortOnTransportErr=%v): %v",
			plan.AbortOnTransportErr, err)
		return plan.AbortOnTransportErr
	}
}

// isTimeoutError 检查是否为超时错误
// 阶段C修复：优先使用标准错误检查，字符串匹配作为兜底
func isTimeoutError(err error) bool {
	if err == nil {
		return false
	}

	// 优先检查标准错误类型
	if errors.Is(err, context.DeadlineExceeded) {
		return true
	}

	// 检查网络超时错误
	if netErr, ok := err.(interface{ Timeout() bool }); ok && netErr.Timeout() {
		return true
	}

	// 兜底：字符串匹配（保留但降低优先级）
	errStrLower := strings.ToLower(err.Error())
	if strings.Contains(errStrLower, "timeout") || strings.Contains(err.Error(), "超时") {
		logger.Verbose("Executor", "-", "通过字符串匹配检测到超时错误（建议使用标准错误类型）")
		return true
	}

	return false
}
