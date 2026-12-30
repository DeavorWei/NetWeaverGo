package taskexec

import (
	"fmt"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
)

// DeviceCommandExecutor for normal tasks
type DeviceCommandExecutor struct {
	repo     repository.DeviceRepository
	settings *models.GlobalSettings
}

// NewDeviceCommandExecutor creates executor
func NewDeviceCommandExecutor(repo repository.DeviceRepository) *DeviceCommandExecutor {
	return &DeviceCommandExecutor{repo: repo}
}

func (e *DeviceCommandExecutor) effectiveSettings() *models.GlobalSettings {
	if e != nil && e.settings != nil {
		return e.settings
	}
	return config.GetGlobalSettings()
}

// Kind returns executor type
func (e *DeviceCommandExecutor) Kind() string {
	return string(StageKindDeviceCommand)
}

// Run executes the stage
func (e *DeviceCommandExecutor) Run(ctx RuntimeContext, stage *StagePlan) error {
	stageStart := time.Now()
	logger.Info("TaskExec", ctx.RunID(), "Start device command stage: stage=%s, name=%s, units=%d", stage.ID, stage.Name, len(stage.Units))

	concurrency := stage.Concurrency
	if concurrency <= 0 {
		concurrency = 10
	}

	handler := NewErrorHandler(ctx.RunID())
	semaphore := make(chan struct{}, concurrency)
	var wg sync.WaitGroup
	var completedCount, partialCount, failedCount, cancelledCount, skippedCount int
	var firstErr error
	var mu sync.Mutex
	unitProgress := make(map[string]int, len(stage.Units))
	for _, unit := range stage.Units {
		unitProgress[unit.ID] = 0
	}

loop:
	for _, unit := range stage.Units {
		if ctx.IsCancelled() {
			break
		}

		wg.Add(1)
		// 使用 select 同时监听信号量和取消通道，避免取消时阻塞在信号量上
		select {
		case semaphore <- struct{}{}:
			// 获取到信号量，继续启动 goroutine
		case <-ctx.Context().Done():
			// 上下文已取消，退出调度循环
			wg.Done() // 撤销刚才的 wg.Add(1)
			break loop
		}

		go func(u UnitPlan) {
			defer wg.Done()
			defer func() { <-semaphore }()
			defer recoverGoroutinePanic(ctx, handler, stage.ID, u)

			reportUnitProgress := func(doneSteps, totalSteps int) {
				progress := unitProgressPercent(doneSteps, totalSteps)
				mu.Lock()
				if progress > unitProgress[u.ID] {
					unitProgress[u.ID] = progress
				}
				localCompleted := completedCount
				localPartial := partialCount
				localFailed := failedCount
				localCancelled := cancelledCount
				stageProgress := aggregateUnitProgress(unitProgress, len(stage.Units))
				mu.Unlock()

				applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), localCompleted+localPartial, localFailed, localCancelled, stageProgress, "更新命令阶段细粒度进度")
			}

			if ctx.IsCancelled() {
				handler.MarkUnitCancelled(ctx, u.ID, u.Target.Key, "run cancelled before unit start", intPtrLocal(0))
				// C-002 修复：将计数器读取移入锁保护范围，避免竞态条件
				mu.Lock()
				cancelledCount++
				unitProgress[u.ID] = 0
				stageProgress := aggregateUnitProgress(unitProgress, len(stage.Units))
				localCompleted := completedCount
				localPartial := partialCount
				localFailed := failedCount
				localCancelled := cancelledCount
				mu.Unlock()
				applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), localCompleted+localPartial, localFailed, localCancelled, stageProgress, "更新命令阶段细粒度进度")
				return
			}

			unitStatus, err := runUnitWithRecovery(ctx, handler, stage.ID, u, func() (string, error) {
				return e.executeUnit(ctx, stage.ID, &u, reportUnitProgress)
			})
			if isUnitPanicError(err) {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelError,
					fmt.Sprintf("Command execution panic on %s: %v", u.Target.Key, err))
			}

			mu.Lock()
			switch {
			case IsContextCancelled(ctx, err):
				cancelledCount++
			case unitStatus == string(UnitStatusUnsupported):
				skippedCount++
				unitProgress[u.ID] = 100
			case unitStatus == string(UnitStatusPartial):
				partialCount++
				unitProgress[u.ID] = 100
			case err != nil || unitStatus == string(UnitStatusFailed):
				failedCount++
				if firstErr == nil {
					if err != nil {
						firstErr = err
					} else {
						firstErr = fmt.Errorf("设备 %s 命令执行失败", u.Target.Key)
					}
				}
			default:
				completedCount++
				unitProgress[u.ID] = 100
			}
			localCompleted := completedCount
			localPartial := partialCount
			localFailed := failedCount
			localCancelled := cancelledCount
			stageProgress := aggregateUnitProgress(unitProgress, len(stage.Units))
			mu.Unlock()

			applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), localCompleted+localPartial, localFailed, localCancelled, stageProgress, "更新命令阶段细粒度进度")
		}(unit)
	}

	wg.Wait()
	logger.Info("TaskExec", ctx.RunID(), "Stage completed: stage=%s, success=%d, partial=%d, failed=%d, cancelled=%d, skipped=%d, elapsed=%s",
		stage.ID, completedCount, partialCount, failedCount, cancelledCount, skippedCount, time.Since(stageStart).Round(time.Millisecond))
	if ctx.IsCancelled() {
		return ctx.Context().Err()
	}
	// 设备级容错：仅当无任何设备成功或部分成功时返回阶段错误，其余交由 reconcileStageStatus 汇总终态
	if completedCount == 0 && partialCount == 0 && (failedCount > 0 || cancelledCount > 0) {
		if firstErr == nil {
			firstErr = fmt.Errorf("所有设备命令执行失败")
		}
		return firstErr
	}
	return nil
}

func (e *DeviceCommandExecutor) executeUnit(ctx RuntimeContext, stageID string, unit *UnitPlan, reportProgress func(doneSteps, totalSteps int)) (string, error) {
	unitStart := time.Now()
	handler := NewErrorHandler(ctx.RunID())
	if unit.InitialStatus == string(UnitStatusUnsupported) {
		logger.Info("TaskExec", ctx.RunID(), "设备 %s 不支持当前任务能力，跳过执行: %s", unit.Target.Key, unit.ErrorMessage)
		emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitFinished, EventLevelInfo, fmt.Sprintf("设备不受支持已跳过: %s", unit.ErrorMessage))
		return string(UnitStatusUnsupported), nil
	}
	if ctx.IsCancelled() {
		return string(UnitStatusCancelled), cancelUnitExecution(ctx, handler, unit.ID, unit.Target.Key, "run cancelled before unit start", intPtrLocal(0))
	}

	if err := markUnitRunning(handler, ctx, unit.ID, "设置命令执行 Unit 为 running"); err != nil {
		return string(UnitStatusFailed), err
	}

	// Get device info from unit target
	deviceIP := unit.Target.Key
	if ctx.IsCancelled() {
		return string(UnitStatusCancelled), cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled after unit start", intPtrLocal(0))
	}
	if unit.Target.Type != "device_ip" {
		errMsg := fmt.Sprintf("unsupported target type: %s", unit.Target.Type)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入命令执行 Unit 失败状态", nil)
		return string(UnitStatusFailed), fmt.Errorf("%s", errMsg)
	}
	scope := LogScope{RunID: ctx.RunID(), StageID: stageID, UnitID: unit.ID, UnitKey: deviceIP}
	runtimeLogger := ctx.Logger(scope)
	defer func() { _ = runtimeLogger.Close(scope) }()
	logSession := runtimeLogger.Session(scope)
	logger.Debug("TaskExec", ctx.RunID(), "Execute unit for device: %s", deviceIP)

	// Get device from repository
	device, err := e.repo.FindByIP(deviceIP)
	if err != nil {
		logger.Error("TaskExec", ctx.RunID(), "Failed to find device %s: %v", deviceIP, err)
		errMsg := fmt.Sprintf("Device not found: %s", deviceIP)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入设备不存在失败状态", nil)
		// L-25 说明：logSession 的写句柄由函数入口的 defer runtimeLogger.Close(scope) 在 Unit 结束时释放；
		// 此处提前返回同样会触发该 defer。
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordDeviceMissing, fmt.Sprintf("设备不存在: %s", deviceIP), 0, 0)
		emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitFinished, EventLevelError, fmt.Sprintf("Device not found: %s", deviceIP))
		return string(UnitStatusFailed), fmt.Errorf("%s", errMsg)
	}

	// Build commands from steps
	commands := make([]string, 0, len(unit.Steps))
	for _, step := range unit.Steps {
		if step.Kind == "command" && step.Command != "" {
			commands = append(commands, step.Command)
		}
	}

	if len(commands) == 0 {
		logger.Warn("TaskExec", ctx.RunID(), "No commands to execute for device: %s", deviceIP)
		doneSteps := 0
		if err := completeUnitExecution(handler, ctx, unit.ID, string(UnitStatusCompleted), doneSteps, "写入空命令 Unit 完成状态", deviceIP); err != nil {
			return string(UnitStatusFailed), err
		}
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordNoCommands, "未配置可执行命令，直接完成", 0, 0)
		return string(UnitStatusCompleted), nil
	}

	// Create device executor options (统一装配 DeviceProfile / JumpHost 隧道 / Proxy / ErrorMode)
	execCtx := ctx.Context()
	settings := e.effectiveSettings()
	errorMode := "pause"
	if settings != nil && settings.ErrorMode != "" {
		errorMode = settings.ErrorMode
	}
	opts, optErr := buildDeviceExecutorOptions(e.repo, device, settings, logSession, ctx.RunID(), errorMode, nil)
	if optErr != nil {
		errMsg := optErr.Error()
		logger.Error("TaskExec", ctx.RunID(), "%s", errMsg)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "连接路由配置错误", nil)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionFailed, errMsg, 0, 0)
		emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitFinished, EventLevelError, errMsg)
		return string(UnitStatusFailed), optErr
	}

	// Create device executor
	exec := executor.NewDeviceExecutor(
		device.IP,
		device.Port,
		device.Username,
		device.Password,
		opts,
	)
	// 确保连接关闭
	defer func() {
		if exec != nil {
			exec.Close()
			logger.Debug("TaskExec", ctx.RunID(), "关闭设备 %s 的连接", deviceIP)
		}
	}()

	// Get connection & command timeout (unit.Timeout > global settings > defaults)
	connTimeout := 30 * time.Second
	cmdTimeout := 60 * time.Second
	if settings != nil {
		if settings.ConnectTimeout != "" {
			if d, err := time.ParseDuration(settings.ConnectTimeout); err == nil {
				connTimeout = d
			} else {
				// H-003 修复：配置解析失败时记录 Warning 日志
				logger.Warn("TaskExec", ctx.RunID(), "连接超时配置格式错误: %s, 使用默认值 30s, 错误: %v",
					settings.ConnectTimeout, err)
			}
		}
		if settings.CommandTimeout != "" {
			if d, err := time.ParseDuration(settings.CommandTimeout); err == nil {
				cmdTimeout = d
			} else {
				// H-003 修复：配置解析失败时记录 Warning 日志
				logger.Warn("TaskExec", ctx.RunID(), "命令超时配置格式错误: %s, 使用默认值 60s, 错误: %v",
					settings.CommandTimeout, err)
			}
		}
	}
	if unit.Timeout > 0 {
		cmdTimeout = unit.Timeout
	}

	if ctx.IsCancelled() {
		return string(UnitStatusCancelled), cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before connect", intPtrLocal(0))
	}

	// Connect to device
	emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitStarted, EventLevelInfo, fmt.Sprintf("Connecting to %s...", deviceIP))
	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnecting, fmt.Sprintf("开始连接设备，共 %d 条命令", len(commands)), len(commands), 0)

	if err := exec.Connect(execCtx, connTimeout); err != nil {
		if IsContextCancelled(ctx, err) {
			return string(UnitStatusCancelled), cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during connect", intPtrLocal(0))
		}
		logger.Error("TaskExec", ctx.RunID(), "Failed to connect to %s: %v", deviceIP, err)
		errMsg := fmt.Sprintf("connection failed: %v", err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入连接失败状态", nil)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnectFailed, fmt.Sprintf("连接失败: %v", err), len(commands), 0)
		emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitFinished, EventLevelError, fmt.Sprintf("Connection failed: %v", err))
		return string(UnitStatusFailed), err
	}
	protocol := strings.ToUpper(device.Protocol)
	if protocol == "" {
		protocol = "SSH"
	}
	connMsg := fmt.Sprintf("%s 连接成功", protocol)
	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnected, connMsg, len(commands), 0)

	if ctx.IsCancelled() {
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionCancelled, "执行前收到取消信号", len(commands), 0)
		return string(UnitStatusCancelled), cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before execute commands", intPtrLocal(0))
	}

	// Execute commands
	emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeStepStarted, EventLevelInfo, fmt.Sprintf("Executing %d commands...", len(commands)))
	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionStarting, fmt.Sprintf("开始执行命令，命令总数: %d", len(commands)), len(commands), 0)

	var executedSteps atomic.Int64
	commandEventHandler := func(event executor.ExecutionEvent) {
		if event.Kind == executor.RecordCommandCompleted || event.Kind == executor.RecordCommandFailed {
			step := int64(event.Index + 1)
			if step > int64(len(commands)) {
				step = int64(len(commands))
			}
			for {
				cur := executedSteps.Load()
				if step <= cur || executedSteps.CompareAndSwap(cur, step) {
					break
				}
			}
		}
		projectExecutorRecord(ctx, handler, runtimeLogger, scope, stageID, unit.ID, len(commands), event, reportProgress, executorRecordProjectionOptions{
			CommandNoun: "命令",
		})
	}

	report, err := exec.ExecutePlaybookWithReport(execCtx, commands, cmdTimeout, commandEventHandler)

	actualDone := int(executedSteps.Load())
	if err != nil {
		if IsContextCancelled(ctx, err) {
			projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionCancelled, "命令执行过程中收到取消信号", len(commands), 0)
			return string(UnitStatusCancelled), cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during command execution", intPtrLocal(actualDone))
		}
		// 连接级错误，整个 Unit 失败
		logger.Error("TaskExec", ctx.RunID(), "Failed to execute commands on %s: %v", deviceIP, err)
		errMsg := fmt.Sprintf("command execution failed: %v", err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入命令执行失败状态", intPtrLocal(actualDone))
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionFailed, fmt.Sprintf("命令执行失败: %v", err), len(commands), 0)
		emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitFinished, EventLevelError, fmt.Sprintf("Command execution failed: %v", err))
		return string(UnitStatusFailed), err
	}

	// 根据 report 计算 Unit 状态
	var unitStatus string
	var doneSteps int
	var successCount, failureCount int
	var unitErrMsg string

	if report != nil {
		doneSteps = len(report.Results)
		successCount = report.SuccessCount()
		failureCount = report.FailureCount()

		if failureCount == 0 {
			unitStatus = string(UnitStatusCompleted)
		} else if successCount == 0 {
			unitStatus = string(UnitStatusFailed)
			unitErrMsg = summarizeFailedCommands(report.Results)
		} else {
			unitStatus = string(UnitStatusPartial)
			unitErrMsg = summarizeFailedCommands(report.Results)
		}
	} else {
		unitStatus = string(UnitStatusFailed)
		doneSteps = actualDone
		unitErrMsg = "command execution returned empty report"
	}

	// 根据状态选择日志级别
	eventLevel := EventLevelInfo
	lifecycleRecord := recordExecutionSucceeded
	elapsed := time.Since(unitStart).Round(time.Millisecond)
	if unitStatus == string(UnitStatusFailed) {
		eventLevel = EventLevelError
		lifecycleRecord = recordExecutionFailed
		logger.Error("TaskExec", ctx.RunID(), "设备命令单元执行失败: stage=%s, unit=%s, device=%s, success=%d, failed=%d, err=%s, elapsed=%s",
			stageID, unit.ID, deviceIP, successCount, failureCount, unitErrMsg, elapsed)
	} else if unitStatus == string(UnitStatusPartial) {
		eventLevel = EventLevelWarn
		logger.Warn("TaskExec", ctx.RunID(), "设备命令单元部分成功: stage=%s, unit=%s, device=%s, success=%d, failed=%d, err=%s, elapsed=%s",
			stageID, unit.ID, deviceIP, successCount, failureCount, unitErrMsg, elapsed)
	}

	if err := completeUnitExecutionWithMessage(handler, ctx, unit.ID, unitStatus, doneSteps, unitErrMsg, "写入命令执行状态", deviceIP); err != nil {
		return string(UnitStatusFailed), err
	}

	if reportProgress != nil {
		reportProgress(doneSteps, len(commands))
	}

	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, lifecycleRecord,
		fmt.Sprintf("设备执行完成: status=%s, success=%d, failed=%d", unitStatus, successCount, failureCount), len(commands), successCount)
	emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitFinished, eventLevel,
		fmt.Sprintf("Executed %d commands on %s: %d success, %d failed", len(commands), deviceIP, successCount, failureCount))

	logger.Debug("TaskExec", ctx.RunID(), "Unit completed for device: %s, status=%s", deviceIP, unitStatus)
	return unitStatus, nil
}

func summarizeFailedCommands(results []*executor.CommandResult) string {
	const maxExamples = 3
	parts := make([]string, 0, maxExamples)
	totalFailed := 0
	for _, r := range results {
		if r == nil || r.Success {
			continue
		}
		totalFailed++
		if len(parts) < maxExamples {
			msg := strings.TrimSpace(r.ErrorMessage)
			if msg == "" {
				msg = "command failed"
			}
			parts = append(parts, fmt.Sprintf("%s: %s", r.Command, msg))
		}
	}
	if len(parts) == 0 {
		return ""
	}
	summary := strings.Join(parts, "; ")
	if totalFailed > maxExamples {
		summary = fmt.Sprintf("%s (共 %d 条失败)", summary, totalFailed)
	}
	return summary
}

func stageProgressFromCounts(totalUnits, completedCount, failedCount, cancelledCount int) int {
	finished := completedCount + failedCount + cancelledCount
	progress := 100
	if totalUnits > 0 {
		progress = finished * 100 / totalUnits
	}
	return progress
}

func aggregateUnitProgress(unitProgress map[string]int, totalUnits int) int {
	if totalUnits <= 0 || len(unitProgress) == 0 {
		return 0
	}

	total := 0
	for _, progress := range unitProgress {
		total += progress
	}
	return total / totalUnits
}

func unitProgressPercent(doneSteps, totalSteps int) int {
	if totalSteps <= 0 {
		if doneSteps > 0 {
			return 100
		}
		return 0
	}
	if doneSteps <= 0 {
		return 0
	}
	if doneSteps >= totalSteps {
		return 100
	}
	return doneSteps * 100 / totalSteps
}
