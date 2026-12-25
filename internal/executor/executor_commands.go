package executor

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
)

// ExecutePlaybook 核心引擎方法：对该设备步进发送命令队列，并支持局部阻塞等待（配合 SuspendHandler）
// 使用 StreamEngine 作为统一执行内核（Phase 2 设计要求）
//
// 注意：此方法现在委托给 executeInternal 统一实现
func (e *DeviceExecutor) ExecutePlaybook(ctx context.Context, commands []string, cmdTimeout time.Duration) error {
	return e.ExecutePlaybookWithEvents(ctx, commands, cmdTimeout, nil)
}

// ExecutePlaybookWithEvents 在执行 Playbook 时回调命令级事件。
func (e *DeviceExecutor) ExecutePlaybookWithEvents(
	ctx context.Context,
	commands []string,
	cmdTimeout time.Duration,
	eventCallback func(event ExecutionEvent),
) error {
	logger.Debug("Executor", e.IP, "开始执行 Playbook (%d 条)", len(commands))
	if e.conn == nil && e.Client == nil {
		return fmt.Errorf("执行器未安全建连")
	}

	// 将命令列表转换为 PlannedCommand
	plannedCmds := make([]PlannedCommand, len(commands))
	for i, cmd := range commands {
		plannedCmds[i] = PlannedCommand{
			Key:             fmt.Sprintf("cmd_%d", i),
			Command:         cmd,
			Timeout:         cmdTimeout,
			ContinueOnError: true,
		}
	}

	continueOnCmdError := true
	if e.OnSuspend != nil && (e.errorMode == "pause" || e.errorMode == "abort") {
		continueOnCmdError = false
	}
	plan := ExecutionPlan{
		Name:                  "playbook",
		Commands:              plannedCmds,
		ContinueOnCmdError:    continueOnCmdError,
		AbortOnTransportErr:   true,
		AbortOnCommandTimeout: true,
		Mode:                  PlanModePlaybook,
	}

	report, err := e.executeInternal(ctx, plan, eventCallback)
	if err != nil {
		return err
	}

	// Playbook 对外语义：存在命令失败则返回错误。
	if !report.IsSuccess() {
		return fmt.Errorf("playbook 执行失败: %d/%d 个命令失败",
			report.FailureCount(), len(commands))
	}

	return nil
}

// ExecutePlaybookWithReport 执行 Playbook 并返回完整报告
// 与 ExecutePlaybookWithEvents 不同，此方法不因命令失败而返回错误
// 调用方可以根据 report.SuccessCount() 和 report.FailureCount() 判断执行状态
func (e *DeviceExecutor) ExecutePlaybookWithReport(
	ctx context.Context,
	commands []string,
	cmdTimeout time.Duration,
	eventCallback func(event ExecutionEvent),
) (*ExecutionReport, error) {
	logger.Debug("Executor", e.IP, "开始执行 Playbook (%d 条)", len(commands))
	if e.conn == nil && e.Client == nil {
		return nil, fmt.Errorf("执行器未安全建连")
	}

	// 将命令列表转换为 PlannedCommand
	plannedCmds := make([]PlannedCommand, len(commands))
	for i, cmd := range commands {
		plannedCmds[i] = PlannedCommand{
			Key:             fmt.Sprintf("cmd_%d", i),
			Command:         cmd,
			Timeout:         cmdTimeout,
			ContinueOnError: true,
		}
	}

	continueOnCmdError := true
	if e.OnSuspend != nil && (e.errorMode == "pause" || e.errorMode == "abort") {
		continueOnCmdError = false
	}
	plan := ExecutionPlan{
		Name:                  "playbook",
		Commands:              plannedCmds,
		ContinueOnCmdError:    continueOnCmdError,
		AbortOnTransportErr:   true,
		AbortOnCommandTimeout: true,
		Mode:                  PlanModePlaybook,
	}

	// 直接返回 report，不因命令失败而返回错误
	return e.executeInternal(ctx, plan, eventCallback)
}

// ExecutePlan 执行统一执行计划
// 这是 discovery、engine 等批量路径唯一应使用的统一入口。
// 方案三实现：初始化命令与业务命令并入同一条 StreamEngine 状态机路径执行。
//
// 注意：此方法委托给 executeInternal 统一实现
func (e *DeviceExecutor) ExecutePlan(ctx context.Context, plan ExecutionPlan) (*ExecutionReport, error) {
	return e.ExecutePlanWithEvents(ctx, plan, nil)
}

// ExecutePlanWithEvents 执行统一执行计划，并回调命令级事件。
func (e *DeviceExecutor) ExecutePlanWithEvents(
	ctx context.Context,
	plan ExecutionPlan,
	eventCallback func(event ExecutionEvent),
) (*ExecutionReport, error) {
	logger.Debug("Executor", e.IP, "开始执行 Plan: %s (%d 条命令)", plan.Name, len(plan.Commands))

	if e.conn == nil && e.Client == nil {
		return nil, fmt.Errorf("执行器未安全建连")
	}

	return e.executeInternal(ctx, plan, eventCallback)
}

// ExecuteCommandSync 同步执行单条命令并返回原始输出文本
// 内部使用 ExecutePlan 实现，保持与其他执行方法的一致性
func (e *DeviceExecutor) ExecuteCommandSync(ctx context.Context, cmd string, defaultTimeout time.Duration) (string, error) {
	plan := ExecutionPlan{
		Name: "single-cmd",
		Commands: []PlannedCommand{
			{Key: "cmd", Command: cmd, Timeout: defaultTimeout, ContinueOnError: true},
		},
		ContinueOnCmdError:    true,
		AbortOnTransportErr:   true,
		AbortOnCommandTimeout: true,
	}
	report, err := e.ExecutePlan(ctx, plan)
	if err != nil {
		rawText := ""
		if report != nil && len(report.Results) > 0 && report.Results[0] != nil {
			rawText = report.Results[0].RawText
		}
		return rawText, err
	}
	if len(report.Results) > 0 && report.Results[0] != nil {
		res := report.Results[0]
		if !res.Success {
			errMsg := strings.TrimSpace(res.ErrorMessage)
			if errMsg == "" {
				errMsg = "command execution failed"
			}
			return res.RawText, fmt.Errorf("命令 %q 执行失败: %s", cmd, errMsg)
		}
		return res.RawText, nil
	}
	return "", fmt.Errorf("no result")
}

// executeInternal 统一的内部执行实现
// ExecutePlaybook 和 ExecutePlan 都委托给此方法。
// 方案三实现：初始化命令前置并与业务命令同路执行，消除 RunInit 旁路。
func (e *DeviceExecutor) executeInternal(
	ctx context.Context,
	plan ExecutionPlan,
	eventCallback func(event ExecutionEvent),
) (*ExecutionReport, error) {
	logger.Debug("Executor", e.IP, "开始执行内部计划: %s (%d 条命令)", plan.Name, len(plan.Commands))

	report := &ExecutionReport{
		PlanName:       plan.Name,
		Results:        make([]*CommandResult, 0, len(plan.Commands)),
		SessionHealthy: true,
		StartedAt:      time.Now(),
	}

	defer func() {
		report.FinishedAt = time.Now()
		report.ComputeStats()
		if err := e.flushDetailLog(); err != nil {
			logger.Warn("Executor", e.IP, "刷新详细日志失败: %v", err)
		}
	}()

	// 方案三：首次执行时将初始化命令前置到统一命令队列；
	// 同一连接复用（sessionReady=true）时跳过重复初始化，直接复用已就绪态。
	var unifiedCommands []PlannedCommand
	var initCmdCount int
	reuseSession := e.sessionReady
	if reuseSession {
		unifiedCommands = make([]PlannedCommand, len(plan.Commands))
		copy(unifiedCommands, plan.Commands)
		initCmdCount = 0
	} else {
		unifiedCommands, initCmdCount = e.buildUnifiedPlanCommands(plan.Commands)
	}

	// 提取命令字符串列表、标识与逐命令超时（统一队列）
	commandStrings := make([]string, len(unifiedCommands))
	commandKeys := make([]string, len(unifiedCommands))
	commandTimeouts := make([]time.Duration, len(unifiedCommands))
	for i, cmd := range unifiedCommands {
		commandStrings[i] = cmd.Command
		commandKeys[i] = cmd.Key
		commandTimeouts[i] = cmd.Timeout
	}

	// 创建 StreamEngine
	// B-001 修复：从设备 Profile 获取 PTY 宽度，避免硬编码 80
	ptyWidth := 80
	if e.deviceProfile != nil && e.deviceProfile.PTY.Width > 0 {
		ptyWidth = e.deviceProfile.PTY.Width
	}
	engine := NewStreamEngine(e, e.conn, commandStrings, ptyWidth)
	if reuseSession {
		engine.adapter.SetPreInitialized(e.lastPromptFingerprint, e.lastView)
	}

	// 过滤前置初始化命令的事件并修正业务命令索引偏移，防止 DoneSteps 错位或超限
	wrappedCallback := eventCallback
	if eventCallback != nil && initCmdCount > 0 {
		bizTotal := len(plan.Commands)
		wrappedCallback = func(ev ExecutionEvent) {
			if ev.Kind == RecordExecutionCompleted {
				ev.TotalCommands = bizTotal
				eventCallback(ev)
				return
			}
			if ev.Index < initCmdCount {
				return
			}
			ev.Index -= initCmdCount
			ev.TotalCommands = bizTotal
			eventCallback(ev)
		}
	}
	engine.SetExecutionEventCallback(wrappedCallback)

	// 设置设备厂商（视图反解 vendor 取值顺序：deviceProfile.Vendor → opts.Vendor，方案 B5）
	vendorForView := ""
	if e.deviceProfile != nil {
		vendorForView = strings.TrimSpace(e.deviceProfile.Vendor)
	}
	if vendorForView == "" {
		vendorForView = e.vendor
	}
	engine.adapter.SetVendor(vendorForView)

	// 设置命令标识与逐命令超时
	engine.adapter.SetCommandKeys(commandKeys)
	engine.adapter.SetCommandTimeouts(commandTimeouts)

	// 设置命令错误时是否继续执行
	engine.adapter.SetContinueOnCmdError(plan.ContinueOnCmdError)

	// 设置单命令缓冲区上限（全局配置 > 默认 8MB）
	rawBufferLimitMB := 8
	if gs := config.GetGlobalSettings(); gs != nil && gs.RawBufferLimitMB > 0 {
		rawBufferLimitMB = gs.RawBufferLimitMB
	}
	engine.adapter.SetRawBufferLimitBytes(rawBufferLimitMB * 1024 * 1024)

	// 设置交互确认策略（画像配置 > 全局配置 > 默认 ask_user）
	confirmPolicy := "ask_user"
	if gs := config.GetGlobalSettings(); gs != nil && gs.ConfirmPolicy != "" {
		confirmPolicy = gs.ConfirmPolicy
	}
	if e.deviceProfile != nil && e.deviceProfile.Prompt.ConfirmPolicy != "" {
		confirmPolicy = e.deviceProfile.Prompt.ConfirmPolicy
	}
	engine.adapter.SetConfirmPolicy(confirmPolicy)

	// 设置挂起处理器
	if e.OnSuspend != nil {
		engine.SetSuspendHandler(e.OnSuspend)
	}

	// 使用执行器的匹配器
	if e.Matcher != nil {
		engine.SetErrorMatcher(e.Matcher)
	}

	if initCmdCount > 0 {
		logger.Debug("Executor", e.IP, "统一执行模式：前置初始化命令 %d 条，业务命令 %d 条",
			initCmdCount, len(plan.Commands))
	} else {
		logger.Debug("Executor", e.IP, "统一执行模式：无前置初始化命令，业务命令 %d 条", len(plan.Commands))
	}

	// 关键修复：使用 RunPlaybook 一次性执行所有命令，而非循环调用 RunSingle
	// 这避免了结果错位和状态机推进冲突
	defaultTimeout := e.getDefaultTimeout(unifiedCommands)
	results, err := engine.RunPlaybook(ctx, defaultTimeout)

	// 方案三：剥离前置初始化结果，只对业务命令做回填与汇报。
	report.InitDuration = e.computeInitDuration(results, initCmdCount)
	bizResults := e.dropInitResults(results, initCmdCount)
	bizCommandKeys := e.dropInitKeys(commandKeys, initCmdCount)
	report.Results = e.processResultsWithKeys(bizResults, bizCommandKeys, plan.Commands)

	// 更新统计（命令缓存已在 stream_engine 中按配置由 ActEmitCmdFinished 单点写入）
	for _, result := range report.Results {
		if result != nil {
			report.TotalBytesRead += result.RawSize
			report.TotalLinesParsed += len(result.NormalizedLines)
		}
	}

	// 处理执行错误
	if err != nil {
		errorClass := classifyRunError(err)
		isFatal := e.isFatalError(err, plan)

		logger.Warn("Executor", e.IP, "执行过程中发生错误: class=%s, fatal=%v, err=%v",
			errorClass, isFatal, err)

		// 判断是否为致命错误
		if isFatal {
			report.FatalError = err
			report.SessionHealthy = false
			logger.Debug("Executor", e.IP, "错误被判定为致命错误: class=%s, abortOnTransport=%v, abortOnTimeout=%v, continueOnCmdError=%v",
				errorClass, plan.AbortOnTransportErr, plan.AbortOnCommandTimeout, plan.ContinueOnCmdError)
		} else {
			logger.Debug("Executor", e.IP, "错误被判定为非致命，继续执行: class=%s", errorClass)
		}
	}

	// 记录会话就绪态，供同一连接后续 ExecuteCommandSync/ExecutePlan 复用
	if report.SessionHealthy && engine.adapter.NewState() == NewStateCompleted {
		e.sessionReady = true
		e.lastPromptFingerprint = engine.adapter.PromptFingerprint()
		e.lastView = engine.adapter.CurrentView()
	} else {
		e.sessionReady = false
	}

	// 发送执行完成事件
	if eventCallback != nil {
		eventCallback(ExecutionEvent{
			Type:          EventComplete,
			Kind:          RecordExecutionCompleted,
			TotalCommands: len(plan.Commands),
			Duration:      time.Since(report.StartedAt),
			Timestamp:     time.Now(),
		})
	}

	logger.Debug("Executor", e.IP, "计划执行完成: success=%d, failed=%d, sessionHealthy=%v, 总耗时=%v",
		report.SuccessCount(), report.FailureCount(), report.SessionHealthy, time.Since(report.StartedAt))

	if report.FatalError != nil {
		return report, report.FatalError
	}
	return report, nil
}
