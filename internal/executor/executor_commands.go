package executor

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
)

// ExecutePlaybook 核心引擎方法：对该设备步进发送命令队列，并支持局部阻塞等待（配合 DecisionHandler/SuspendHandler）。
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

	plan := e.buildPlaybookPlan(commands, cmdTimeout)
	report, err := e.executeInternal(ctx, plan, eventCallback)
	if err != nil {
		return err
	}

	if !report.IsSuccess() {
		return fmt.Errorf("playbook 执行失败: %d/%d 个命令失败",
			report.FailureCount(), len(commands))
	}
	return nil
}

// ExecutePlaybookWithReport 执行 Playbook 并返回完整报告。
// 与 ExecutePlaybookWithEvents 不同，此方法不因单命令失败而返回错误。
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

	plan := e.buildPlaybookPlan(commands, cmdTimeout)
	return e.executeInternal(ctx, plan, eventCallback)
}

// ExecutePlannedCommandsWithReport 执行已规划命令并返回完整报告。
// 与 ExecutePlaybookWithReport 相比，保留每个 PlannedCommand 的 Key（CommandKey），
// 避免任务项命令标识被 cmd_<index> 覆盖，从而保证步骤级归因。
func (e *DeviceExecutor) ExecutePlannedCommandsWithReport(
	ctx context.Context,
	plannedCmds []PlannedCommand,
	cmdTimeout time.Duration,
	eventCallback func(event ExecutionEvent),
) (*ExecutionReport, error) {
	logger.Debug("Executor", e.IP, "开始执行 Playbook (%d 条)", len(plannedCmds))
	if e.conn == nil && e.Client == nil {
		return nil, fmt.Errorf("执行器未安全建连")
	}

	plan := e.buildPlaybookPlanFromPlanned(plannedCmds, cmdTimeout)
	return e.executeInternal(ctx, plan, eventCallback)
}

func (e *DeviceExecutor) buildPlaybookPlan(commands []string, cmdTimeout time.Duration) ExecutionPlan {
	// Leave PlannedCommand.Timeout == 0 so deviceProfile.Commands[spec].TimeoutSec
	// takes precedence over the playbook default timeout (4-tier precedence).
	plannedCmds := make([]PlannedCommand, len(commands))
	for i, cmd := range commands {
		plannedCmds[i] = PlannedCommand{
			Key:     fmt.Sprintf("cmd_%d", i),
			Command: cmd,
			Timeout: 0,
		}
	}
	return e.buildPlaybookPlanFromPlanned(plannedCmds, cmdTimeout)
}

// buildPlaybookPlanFromPlanned 从已规划命令构建 Playbook 计划。
// 保留传入的 PlannedCommand.Key（仅当为空时回退为 cmd_<index>）以及原 Timeout 值；
// Timeout 为 0 时仍由 runner 按 画像 > 计划默认 的 4 档优先级解析。
func (e *DeviceExecutor) buildPlaybookPlanFromPlanned(plannedCmds []PlannedCommand, cmdTimeout time.Duration) ExecutionPlan {
	commands := make([]PlannedCommand, len(plannedCmds))
	for i, cmd := range plannedCmds {
		key := cmd.Key
		if key == "" {
			key = fmt.Sprintf("cmd_%d", i)
		}
		planned := cmd
		planned.Key = key
		commands[i] = planned
	}

	continueOnCmdError := true
	if (e.OnDecision != nil || e.OnSuspend != nil) && (e.errorMode == "pause" || e.errorMode == "abort") {
		continueOnCmdError = false
	}
	return ExecutionPlan{
		Name:                  "playbook",
		Commands:              commands,
		DefaultTimeout:        cmdTimeout,
		ContinueOnCmdError:    continueOnCmdError,
		AbortOnTransportErr:   true,
		AbortOnCommandTimeout: true,
		Mode:                  PlanModePlaybook,
	}
}

// ExecutePlan 执行统一执行计划。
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

// ExecuteCommandSync 同步执行单条命令并返回原始输出文本。
func (e *DeviceExecutor) ExecuteCommandSync(ctx context.Context, cmd string, defaultTimeout time.Duration) (string, error) {
	plan := ExecutionPlan{
		Name: "single-cmd",
		Commands: []PlannedCommand{
			{Key: "cmd", Command: cmd, Timeout: defaultTimeout},
		},
		DefaultTimeout:        defaultTimeout,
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

// executeInternal 统一的内部执行实现：
// 委托给连接级单一 StreamTransport + 锁步 CLIChannel + 线性 Runner。
func (e *DeviceExecutor) executeInternal(
	ctx context.Context,
	plan ExecutionPlan,
	eventCallback func(event ExecutionEvent),
) (*ExecutionReport, error) {
	if ctx == nil {
		ctx = context.Background()
	}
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

	// Ensure default timeout
	defaultTimeout := plan.DefaultTimeout
	if defaultTimeout <= 0 {
		defaultTimeout = e.getDefaultTimeout(plan.Commands)
	}

	// Resolve PTY width & vendor
	ptyWidth := 80
	if e.deviceProfile != nil && e.deviceProfile.PTY.Width > 0 {
		ptyWidth = e.deviceProfile.PTY.Width
	}
	vendorForView := ""
	if e.deviceProfile != nil {
		vendorForView = strings.TrimSpace(e.deviceProfile.Vendor)
	}
	if vendorForView == "" {
		vendorForView = e.vendor
	}

	// Resolve confirm policy (profile > global > ask_user)
	confirmPolicy := "ask_user"
	if gs := config.GetGlobalSettings(); gs != nil && gs.ConfirmPolicy != "" {
		confirmPolicy = gs.ConfirmPolicy
	}
	if e.deviceProfile != nil && e.deviceProfile.Prompt.ConfirmPolicy != "" {
		confirmPolicy = e.deviceProfile.Prompt.ConfirmPolicy
	}

	// Ensure channel & transport
	ch := e.ensureChannel(ptyWidth, vendorForView)

	validateModel := ""
	if e.Matcher != nil && e.Matcher.Policy != nil {
		validateModel = e.Matcher.Policy.ValidateModel
	}

	runner := NewRunner(RunnerConfig{
		Executor:        e,
		Channel:         ch,
		DecisionHandler: e.effectiveDecisionHandler(),
		ConfirmPolicy:   confirmPolicy,
		ValidateModel:   validateModel,
		EventCallback:   eventCallback,
	})

	// Collect command keys for backfill
	commandKeys := make([]string, len(plan.Commands))
	for i, cmd := range plan.Commands {
		commandKeys[i] = cmd.Key
	}

	// 1. Open & calibrate channel (no-op if already open and healthy).
	openTimeout := defaultTimeout
	if e.deviceProfile != nil && e.deviceProfile.Init.PromptTimeoutSec > 0 {
		openTimeout = time.Duration(e.deviceProfile.Init.PromptTimeoutSec) * time.Second
	}
	if err := ch.Open(ctx, OpenConfig{Timeout: openTimeout}); err != nil {
		report.Results = e.processResultsWithKeys(nil, commandKeys, plan.Commands)
		e.applyRunError(report, err, plan)
		e.emitCompleteEvent(eventCallback, len(plan.Commands), report.StartedAt)
		if report.FatalError != nil {
			return report, report.FatalError
		}
		return report, nil
	}

	// 2. Run init commands once per session (not leaked to business results or events).
	e.sessionMu.Lock()
	needsInit := !e.initialized
	e.sessionMu.Unlock()
	if needsInit {
		preCmds, disablePagerCmds, extraCmds := e.buildInitCommandGroups(plan.Commands)
		if len(preCmds)+len(disablePagerCmds)+len(extraCmds) > 0 {
			initDur, initErr := runner.RunInitCommands(ctx, preCmds, disablePagerCmds, extraCmds, openTimeout)
			report.InitDuration = initDur
			if initErr != nil {
				report.Results = e.processResultsWithKeys(nil, commandKeys, plan.Commands)
				e.applyRunError(report, initErr, plan)
				e.emitCompleteEvent(eventCallback, len(plan.Commands), report.StartedAt)
				if report.FatalError != nil {
					return report, report.FatalError
				}
				return report, nil
			}
		}
		e.sessionMu.Lock()
		e.initialized = true
		e.sessionMu.Unlock()
	}

	// 3. Execute business commands linearly.
	bizResults, err := runner.RunPlan(ctx, plan)
	report.Results = e.processResultsWithKeys(bizResults, commandKeys, plan.Commands)

	for _, result := range report.Results {
		if result != nil {
			report.TotalBytesRead += result.RawSize
			report.TotalLinesParsed += len(result.NormalizedLines)
		}
	}

	if err != nil {
		e.applyRunError(report, err, plan)
	}
	if !ch.IsHealthy() {
		report.SessionHealthy = false
	}

	e.emitCompleteEvent(eventCallback, len(plan.Commands), report.StartedAt)

	logger.Info("Executor", e.IP, "计划执行完成: plan=%s success=%d failed=%d sessionHealthy=%v bytes=%d lines=%d elapsed=%v",
		plan.Name, report.SuccessCount(), report.FailureCount(), report.SessionHealthy,
		report.TotalBytesRead, report.TotalLinesParsed, time.Since(report.StartedAt))

	if report.FatalError != nil {
		return report, report.FatalError
	}
	return report, nil
}

func (e *DeviceExecutor) applyRunError(report *ExecutionReport, err error, plan ExecutionPlan) {
	errorClass := classifyRunError(err)
	isFatal := e.isFatalError(err, plan)
	safeErr := sanitizeCmdForLog(e.vendor, err.Error())
	if isFatal {
		logger.Error("Executor", e.IP, "执行过程中发生致命错误: plan=%s class=%s err=%s",
			plan.Name, errorClass, safeErr)
		report.FatalError = err
		report.SessionHealthy = false
		return
	}
	logger.Warn("Executor", e.IP, "执行过程中发生非致命错误: plan=%s class=%s err=%s",
		plan.Name, errorClass, safeErr)
}

func (e *DeviceExecutor) emitCompleteEvent(cb func(ExecutionEvent), total int, startedAt time.Time) {
	if cb == nil {
		return
	}
	cb(ExecutionEvent{
		Type:          EventComplete,
		Kind:          RecordExecutionCompleted,
		TotalCommands: total,
		Duration:      time.Since(startedAt),
		Timestamp:     time.Now(),
	})
}
