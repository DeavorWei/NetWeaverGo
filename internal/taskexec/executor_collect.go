package taskexec

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"gorm.io/gorm"
)

// DeviceCollectExecutor for topology collection
type DeviceCollectExecutor struct {
	repo     repository.DeviceRepository
	settings *models.GlobalSettings
	db       *gorm.DB
}

// NewDeviceCollectExecutor creates executor
func NewDeviceCollectExecutor(repo repository.DeviceRepository, db *gorm.DB) *DeviceCollectExecutor {
	return &DeviceCollectExecutor{repo: repo, db: db}
}

func (e *DeviceCollectExecutor) effectiveSettings() *models.GlobalSettings {
	if e != nil && e.settings != nil {
		return e.settings
	}
	return config.GetGlobalSettings()
}

type topologyCollectOptions struct {
	TaskVendor     string
	FieldOverrides []models.TopologyTaskFieldOverride
}

func parseTopologyCollectOptions(unit *UnitPlan) (*topologyCollectOptions, error) {
	result := &topologyCollectOptions{}
	if unit == nil || len(unit.Steps) == 0 {
		return result, nil
	}
	params := unit.Steps[0].Params
	if len(params) == 0 {
		return result, nil
	}
	result.TaskVendor = strings.TrimSpace(params["taskVendor"])
	overridesJSON := strings.TrimSpace(params["fieldOverrides"])
	if overridesJSON == "" {
		return result, nil
	}
	if err := json.Unmarshal([]byte(overridesJSON), &result.FieldOverrides); err != nil {
		return nil, err
	}
	return result, nil
}

// Kind returns executor type
func (e *DeviceCollectExecutor) Kind() string {
	return string(StageKindDeviceCollect)
}

// Run executes the stage
func (e *DeviceCollectExecutor) Run(ctx RuntimeContext, stage *StagePlan) error {
	logger.Info("TaskExec", ctx.RunID(), "Start device collect stage: %s, units: %d", stage.Name, len(stage.Units))

	concurrency := stage.Concurrency
	if concurrency <= 0 {
		concurrency = 5
	}

	handler := NewErrorHandler(ctx.RunID())
	semaphore := make(chan struct{}, concurrency)
	var wg sync.WaitGroup
	var completedCount, failedCount, cancelledCount int
	var firstErr error
	var mu sync.Mutex

	// 输出路径在 executeCollect 内按 PathManager 统一解析

loop:
	for _, unit := range stage.Units {
		if ctx.IsCancelled() {
			break
		}

		wg.Add(1)
		select {
		case semaphore <- struct{}{}:
		case <-ctx.Context().Done():
			wg.Done()
			break loop
		}

		go func(u UnitPlan) {
			defer wg.Done()
			defer func() { <-semaphore }()
			defer recoverGoroutinePanic(ctx, handler, stage.ID, u)

			if ctx.IsCancelled() {
				handler.MarkUnitCancelled(ctx, u.ID, u.Target.Key, "run cancelled before collect unit start", intPtrLocal(0))
				if u.Target.Key != "" {
					e.updateRunDeviceStatus(ctx.RunID(), u.Target.Key, "cancelled", "run cancelled before collect unit start")
				}
				mu.Lock()
				cancelledCount++
				localCompleted := completedCount
				localFailed := failedCount
				localCancelled := cancelledCount
				mu.Unlock()
				applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), localCompleted, localFailed, localCancelled, stageProgressFromCounts(len(stage.Units), localCompleted, localFailed, localCancelled), "更新采集阶段进度")
				return
			}

			err := runUnitErrWithRecovery(ctx, handler, stage.ID, u, func() error {
				return e.executeCollect(ctx, stage.ID, &u)
			})

			mu.Lock()
			switch {
			case IsContextCancelled(ctx, err):
				cancelledCount++
			case err != nil:
				failedCount++
				if firstErr == nil {
					firstErr = err
				}
			default:
				completedCount++
			}
			localCompleted := completedCount
			localFailed := failedCount
			localCancelled := cancelledCount
			mu.Unlock()

			if IsContextCancelled(ctx, err) {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelWarn, fmt.Sprintf("Collection cancelled for %s", u.Target.Key))
			} else if err != nil {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelError, fmt.Sprintf("Collection failed for %s: %v", u.Target.Key, err))
			} else {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelInfo, fmt.Sprintf("Collection completed for %s", u.Target.Key))
			}

			applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), localCompleted, localFailed, localCancelled, stageProgressFromCounts(len(stage.Units), localCompleted, localFailed, localCancelled), "更新采集阶段进度")
		}(unit)
	}

	wg.Wait()
	logger.Info("TaskExec", ctx.RunID(), "Collection stage completed: success=%d, failed=%d, cancelled=%d", completedCount, failedCount, cancelledCount)
	if ctx.IsCancelled() {
		return ctx.Context().Err()
	}
	// 设备级容错：仅当无任何设备采集成功时返回错误，避免单台离线拖垮整批并丢弃其他设备已采数据
	if completedCount == 0 && (failedCount > 0 || cancelledCount > 0) {
		if firstErr == nil {
			firstErr = fmt.Errorf("拓扑采集阶段全量设备失败")
		}
		return firstErr
	}
	return nil
}

func (e *DeviceCollectExecutor) executeCollect(ctx RuntimeContext, stageID string, unit *UnitPlan) error {
	handler := NewErrorHandler(ctx.RunID())
	if unit.InitialStatus == string(UnitStatusUnsupported) {
		logger.Info("TaskExec", ctx.RunID(), "设备 %s 不支持拓扑采集能力，跳过执行: %s", unit.Target.Key, unit.ErrorMessage)
		emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitFinished, EventLevelInfo, fmt.Sprintf("设备不受支持已跳过: %s", unit.ErrorMessage))
		return nil
	}
	pm := config.GetPathManager()
	// Get device info from unit target
	deviceIP := unit.Target.Key
	if ctx.IsCancelled() {
		if deviceIP != "" {
			e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "cancelled", "run cancelled before collect unit start")
		}
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before collect unit start", intPtrLocal(0))
	}

	if err := markUnitRunning(handler, ctx, unit.ID, "设置采集 Unit 为 running"); err != nil {
		return err
	}
	if unit.Target.Type != "device_ip" {
		errMsg := fmt.Sprintf("unsupported target type: %s", unit.Target.Type)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入采集 Unit 失败状态", nil)
		return fmt.Errorf("%s", errMsg)
	}
	scope := LogScope{RunID: ctx.RunID(), StageID: stageID, UnitID: unit.ID, UnitKey: deviceIP}
	runtimeLogger := ctx.Logger(scope)
	defer func() { _ = runtimeLogger.Close(scope) }()
	logSession := runtimeLogger.Session(scope)
	logger.Debug("TaskExec", ctx.RunID(), "Collecting from device: %s", deviceIP)

	if ctx.IsCancelled() {
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "cancelled", "run cancelled before loading device")
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before loading device", intPtrLocal(0))
	}

	// Get device from repository
	device, err := e.repo.FindByIP(deviceIP)
	if err != nil {
		errMsg := fmt.Sprintf("device not found: %v", err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入采集设备不存在状态", nil)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordDeviceMissing, fmt.Sprintf("采集设备不存在: %v", err), 0, 0)
		return fmt.Errorf("device not found: %w", err)
	}
	if err := e.ensureRunDevice(ctx.RunID(), device); err != nil {
		errMsg := fmt.Sprintf("ensure run device failed: %v", err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "创建运行设备记录失败", nil)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionFailed, errMsg, 0, 0)
		return err
	}

	collectOptions, err := parseTopologyCollectOptions(unit)
	if err != nil {
		errMsg := fmt.Sprintf("parse topology collect options failed: %v", err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "解析拓扑采集配置失败", nil)
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "failed", errMsg)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionFailed, errMsg, 0, 0)
		return fmt.Errorf("parse topology collect options failed: %w", err)
	}
	resolver := NewTopologyCommandResolver()
	resolution, err := resolver.Resolve(collectOptions.TaskVendor, device, collectOptions.FieldOverrides)
	if err != nil {
		errMsg := fmt.Sprintf("resolve topology commands failed: %v", err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "解析拓扑命令计划失败", nil)
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "failed", errMsg)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionFailed, errMsg, 0, 0)
		return fmt.Errorf("resolve topology commands failed: %w", err)
	}
	profile, ok := config.GetDeviceProfileByVendor(resolution.ResolvedVendor)
	if !ok || profile == nil {
		errMsg := fmt.Sprintf("no profile found for vendor: %s", resolution.ResolvedVendor)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入采集 Profile 缺失状态", nil)
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "failed", errMsg)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionFailed, errMsg, 0, 0)
		return fmt.Errorf("no profile found for vendor: %s", resolution.ResolvedVendor)
	}
	e.updateRunDeviceCollectionContext(ctx.RunID(), deviceIP, resolution.ResolvedVendor, resolution.VendorSource)
	logger.Verbose("TaskExec", ctx.RunID(), "拓扑采集设备画像解析: device=%s, inventoryVendor=%s, taskVendor=%s, vendorSource=%s, resolvedVendor=%s, overrides=%d", deviceIP, strings.TrimSpace(device.Vendor), collectOptions.TaskVendor, resolution.VendorSource, resolution.ResolvedVendor, len(collectOptions.FieldOverrides))

	// Create device executor options (统一支持 JumpHost 隧道 / Proxy)
	execCtx := ctx.Context()
	settings := e.effectiveSettings()
	opts, optErr := buildDeviceExecutorOptions(e.repo, device, settings, logSession, ctx.RunID(), "", profile)
	if optErr != nil {
		errMsg := optErr.Error()
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "连接路由配置错误", nil)
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "failed", errMsg)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionFailed, errMsg, 0, 0)
		return optErr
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

	// Get timeout settings (dynamic global settings)
	connTimeout := 30 * time.Second
	cmdTimeout := 60 * time.Second
	if settings != nil {
		if settings.ConnectTimeout != "" {
			if d, err := time.ParseDuration(settings.ConnectTimeout); err == nil {
				connTimeout = d
			} else {
				logger.Warn("TaskExec", ctx.RunID(), "采集 ConnectTimeout 配置无效，使用默认值: device=%s, value=%q, err=%v", deviceIP, settings.ConnectTimeout, err)
			}
		}
		if settings.CommandTimeout != "" {
			if d, err := time.ParseDuration(settings.CommandTimeout); err == nil {
				cmdTimeout = d
			} else {
				logger.Warn("TaskExec", ctx.RunID(), "采集 CommandTimeout 配置无效，使用默认值: device=%s, value=%q, err=%v", deviceIP, settings.CommandTimeout, err)
			}
		}
	}

	if ctx.IsCancelled() {
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "cancelled", "run cancelled before connect")
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionCancelled, "采集前收到取消信号", 0, 0)
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before connect", intPtrLocal(0))
	}

	// Connect to device
	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnecting, "开始建立采集连接", 0, 0)
	if err := exec.Connect(execCtx, connTimeout); err != nil {
		if IsContextCancelled(ctx, err) {
			e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "cancelled", "run cancelled during connect")
			return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during connect", intPtrLocal(0))
		}
		errMsg := fmt.Sprintf("connection failed: %v", err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入采集连接失败状态", nil)
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "failed", errMsg)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnectFailed, fmt.Sprintf("采集连接失败: %v", err), 0, 0)
		return fmt.Errorf("connection failed: %w", err)
	}
	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnected, "采集连接成功", 0, 0)

	// Build command plan
	commands := make([]executor.PlannedCommand, 0, len(resolution.Commands))
	commandKeys := make([]string, 0, len(resolution.Commands))
	resolvedCommandMap := make(map[string]ResolvedTopologyCommand, len(resolution.Commands))
	for _, cmd := range resolution.Commands {
		if !cmd.Enabled || strings.TrimSpace(cmd.Command) == "" {
			continue
		}
		timeout := time.Duration(cmd.TimeoutSec) * time.Second
		if timeout == 0 {
			timeout = cmdTimeout
		}
		commandKeys = append(commandKeys, cmd.FieldKey)
		resolvedCommandMap[cmd.FieldKey] = cmd
		commands = append(commands, executor.PlannedCommand{
			Key:             cmd.FieldKey,
			Command:         cmd.Command,
			Timeout:         timeout,
			ContinueOnError: true,
		})
	}
	logger.Verbose("TaskExec", ctx.RunID(), "拓扑采集命令计划: device=%s, vendor=%s, commandCount=%d, commandKeys=%v", deviceIP, resolution.ResolvedVendor, len(commands), commandKeys)

	if len(commands) == 0 {
		errMsg := fmt.Sprintf("no commands defined for vendor: %s", resolution.ResolvedVendor)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入采集命令为空状态", nil)
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "failed", errMsg)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordNoCommands, errMsg, 0, 0)
		return fmt.Errorf("no commands defined for vendor: %s", resolution.ResolvedVendor)
	}

	if ctx.IsCancelled() {
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "cancelled", "run cancelled before execute plan")
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionCancelled, "采集执行前收到取消信号", len(commands), 0)
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before execute plan", intPtrLocal(0))
	}

	// Execute plan
	plan := executor.ExecutionPlan{
		Name:                  fmt.Sprintf("topology_collect_%s", deviceIP),
		Commands:              commands,
		AbortOnTransportErr:   true,
		AbortOnCommandTimeout: true,
		ContinueOnCmdError:    true,
		Mode:                  executor.PlanModeDiscovery,
	}

	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionStarting, fmt.Sprintf("开始采集命令，总数: %d", len(commands)), len(commands), 0)
	commandEventHandler := func(event executor.ExecutionEvent) {
		projectExecutorRecord(ctx, handler, runtimeLogger, scope, stageID, unit.ID, len(commands), event, nil, executorRecordProjectionOptions{
			CommandNoun: "采集命令",
		})
	}

	report, err := exec.ExecutePlanWithEvents(execCtx, plan, commandEventHandler)
	if err != nil {
		if IsContextCancelled(ctx, err) {
			e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "cancelled", "run cancelled during execute plan")
			projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionCancelled, "采集执行过程中收到取消信号", len(commands), 0)
			return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during execute plan", intPtrLocal(0))
		}
		errMsg := fmt.Sprintf("execution failed: %v", err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入采集执行失败状态", nil)
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "failed", errMsg)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionFailed, fmt.Sprintf("采集执行失败: %v", err), len(commands), 0)
		return fmt.Errorf("execution failed: %w", err)
	}

	if ctx.IsCancelled() {
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "cancelled", "run cancelled before persisting outputs")
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before persisting outputs", intPtrLocal(0))
	}

	// Save outputs（L-17 修复：两阶段持久化，严格校验写盘并在取消/写盘/DB事务失败时清理全部已写文件，零孤儿、零残缺）
	successCount, persistErr := e.persistCollectedOutputs(ctx, stageID, unit.ID, deviceIP, report.Results, resolvedCommandMap, pm)
	if persistErr != nil {
		if IsContextCancelled(ctx, persistErr) {
			e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "cancelled", "run cancelled during output persistence")
			return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during output persistence", intPtrLocal(0))
		}
		errMsg := fmt.Sprintf("persist collected outputs failed: %v", persistErr)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入采集原始输出失败状态", intPtrLocal(0))
		e.updateRunDeviceStatus(ctx.RunID(), deviceIP, "failed", errMsg)
		return persistErr
	}

	status := string(UnitStatusCompleted)
	deviceStatus := "success"
	if successCount == 0 {
		status = string(UnitStatusFailed)
		deviceStatus = "failed"
	} else if successCount < len(report.Results) {
		status = string(UnitStatusPartial)
		deviceStatus = "partial"
	}
	doneSteps := successCount
	if err := completeUnitExecution(handler, ctx, unit.ID, status, doneSteps, "写入采集完成状态", deviceIP); err != nil {
		return err
	}
	e.updateRunDeviceStatus(ctx.RunID(), deviceIP, deviceStatus, "")
	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionSucceeded, fmt.Sprintf("采集完成: status=%s, success=%d/%d", status, successCount, len(report.Results)), len(report.Results), successCount)

	logger.Debug("TaskExec", ctx.RunID(), "Collection completed for device: %s", deviceIP)
	if status == string(UnitStatusFailed) {
		return fmt.Errorf("设备 %s 拓扑采集全部命令失败 (0/%d)", deviceIP, len(report.Results))
	}
	return nil
}

// persistCollectedOutputs 两阶段落盘与入库采集结果（L-17）：
// 阶段一：严格校验目录创建与文件写出并记录 writtenFiles，遇到取消或写盘错误立即回滚删除已写文件；
// 阶段二：单事务批量写入全部 TaskRawOutput 与 TaskArtifact，事务失败时同样回滚删除全部已写文件。
func (e *DeviceCollectExecutor) persistCollectedOutputs(
	ctx RuntimeContext,
	stageID, unitID, deviceIP string,
	results []*executor.CommandResult,
	resolvedCommandMap map[string]ResolvedTopologyCommand,
	pm *config.PathManager,
) (int, error) {
	taskID := ctx.RunID()
	writtenFiles := make([]string, 0, len(results)*2)
	cleanupFiles := func() {
		for _, p := range writtenFiles {
			if p == "" {
				continue
			}
			if rmErr := os.Remove(p); rmErr != nil && !os.IsNotExist(rmErr) {
				logger.Warn("TaskExec", taskID, "清理采集孤儿文件失败: path=%s, err=%v", p, rmErr)
			}
		}
	}

	rawOutputs := make([]*TaskRawOutput, 0, len(results))
	artifacts := make([]*TaskArtifact, 0, len(results)*2)
	seenKeys := make(map[string]int, len(results))
	now := time.Now()

	for _, result := range results {
		if ctx.IsCancelled() {
			cleanupFiles()
			return 0, ctx.Context().Err()
		}
		if result == nil || !result.Success {
			if result != nil {
				logger.Warn("TaskExec", taskID, "跳过失败的拓扑采集命令输出: device=%s, cmd=%s, err=%s", deviceIP, result.CommandKey, result.ErrorMessage)
			}
			continue
		}

		// 防护同名 CommandKey 覆盖同一落盘文件
		fileKey := result.CommandKey
		if dup := seenKeys[fileKey]; dup > 0 {
			fileKey = fmt.Sprintf("%s_%d", fileKey, dup)
		}
		seenKeys[result.CommandKey]++

		// 1. 写 raw 输出文件（严格检查错误；出错时同步清理半截文件）
		rawPath := pm.GetDiscoveryRawFilePath(taskID, deviceIP, fileKey+"_raw")
		if err := os.MkdirAll(filepath.Dir(rawPath), 0755); err != nil {
			cleanupFiles()
			return 0, fmt.Errorf("create raw output dir for %s/%s failed: %w", deviceIP, result.CommandKey, err)
		}
		writtenFiles = append(writtenFiles, rawPath)
		if err := os.WriteFile(rawPath, []byte(result.RawText), 0644); err != nil {
			cleanupFiles()
			return 0, fmt.Errorf("write raw output for %s/%s failed: %w", deviceIP, result.CommandKey, err)
		}

		// 2. 写 normalized 输出文件（严格检查错误；出错时同步清理半截文件）
		normalizedPath := ""
		if len(result.NormalizedLines) > 0 {
			normalizedText := strings.Join(result.NormalizedLines, "\n") + "\n"
			normalizedPath = pm.GetDiscoveryNormalizedFilePath(taskID, deviceIP, fileKey)
			if err := os.MkdirAll(filepath.Dir(normalizedPath), 0755); err != nil {
				cleanupFiles()
				return 0, fmt.Errorf("create normalized output dir for %s/%s failed: %w", deviceIP, result.CommandKey, err)
			}
			writtenFiles = append(writtenFiles, normalizedPath)
			if err := os.WriteFile(normalizedPath, []byte(normalizedText), 0644); err != nil {
				cleanupFiles()
				return 0, fmt.Errorf("write normalized output for %s/%s failed: %w", deviceIP, result.CommandKey, err)
			}
		}

		var resolvedPtr *ResolvedTopologyCommand
		if resolved, ok := resolvedCommandMap[result.CommandKey]; ok {
			rCopy := resolved
			resolvedPtr = &rCopy
		}
		rawOutputs = append(rawOutputs, buildTaskRawOutput(taskID, deviceIP, result, rawPath, normalizedPath, resolvedPtr))
		artifacts = append(artifacts, &TaskArtifact{
			ID:           newArtifactID(),
			TaskRunID:    taskID,
			StageID:      stageID,
			UnitID:       unitID,
			ArtifactType: string(ArtifactTypeRawOutput),
			ArtifactKey:  fmt.Sprintf("%s:%s:raw", deviceIP, fileKey),
			FilePath:     rawPath,
			CreatedAt:    now,
		})
		if normalizedPath != "" {
			artifacts = append(artifacts, &TaskArtifact{
				ID:           newArtifactID(),
				TaskRunID:    taskID,
				StageID:      stageID,
				UnitID:       unitID,
				ArtifactType: string(ArtifactTypeNormalizedOutput),
				ArtifactKey:  fmt.Sprintf("%s:%s:normalized", deviceIP, fileKey),
				FilePath:     normalizedPath,
				CreatedAt:    now,
			})
		}
	}

	if ctx.IsCancelled() {
		cleanupFiles()
		return 0, ctx.Context().Err()
	}
	if len(rawOutputs) == 0 {
		return 0, nil
	}
	if e.db == nil {
		cleanupFiles()
		return 0, fmt.Errorf("collect executor database is nil")
	}

	pCtx := context.Background()
	if ctx.Context() != nil {
		pCtx = context.WithoutCancel(ctx.Context())
	}
	if err := e.db.WithContext(pCtx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&rawOutputs).Error; err != nil {
			return fmt.Errorf("batch create task raw outputs: %w", err)
		}
		if len(artifacts) > 0 {
			if err := tx.Create(&artifacts).Error; err != nil {
				return fmt.Errorf("batch create task artifacts: %w", err)
			}
		}
		return nil
	}); err != nil {
		cleanupFiles()
		return 0, err
	}

	return len(rawOutputs), nil
}
