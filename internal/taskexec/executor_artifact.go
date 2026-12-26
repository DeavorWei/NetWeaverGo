package taskexec

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"gorm.io/gorm"
)

// TopologyBuildExecutor for building topology graph
type TopologyBuildExecutor struct {
	db *gorm.DB
}

// NewTopologyBuildExecutor creates executor
func NewTopologyBuildExecutor(db *gorm.DB) *TopologyBuildExecutor {
	return &TopologyBuildExecutor{db: db}
}

// Kind returns executor type
func (e *TopologyBuildExecutor) Kind() string {
	return string(StageKindTopologyBuild)
}

// Run executes the stage
func (e *TopologyBuildExecutor) Run(ctx RuntimeContext, stage *StagePlan) error {
	logger.Info("TaskExec", ctx.RunID(), "Start topology build stage")
	handler := NewErrorHandler(ctx.RunID())

	if len(stage.Units) == 0 {
		return fmt.Errorf("no units in build stage")
	}
	if ctx.IsCancelled() {
		return ctx.Context().Err()
	}

	// Emit build started event
	emitProjectedStageEvent(ctx, stage.ID, EventTypeStageStarted, EventLevelInfo, "Starting topology build...")

	var result *models.TopologyBuildResult
	var err error

	// 创建进度回调函数
	progressCallback := func(step int, totalSteps int, stepName string) {
		progress := int((float64(step) / float64(totalSteps)) * 100)
		emitProjectedStageEvent(ctx, stage.ID, EventTypeStageProgress, EventLevelInfo,
			fmt.Sprintf("%s (%d/%d)", stepName, step, totalSteps))
		applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), 0, 0, 0, progress, stepName)
	}

	logger.Info("TaskExec", ctx.RunID(), "Using topology builder")
	output, buildErr := BuildTopologyWithNewLogic(ctx.Context(), e.db, ctx.RunID(), progressCallback)
	if buildErr != nil {
		err = buildErr
	} else if output != nil {
		result = &models.TopologyBuildResult{
			TaskID:             ctx.RunID(),
			TotalEdges:         output.Statistics.TotalEdges,
			ConfirmedEdges:     output.Statistics.ConfirmedEdges,
			SemiConfirmedEdges: output.Statistics.SemiConfirmedEdges,
			InferredEdges:      output.Statistics.InferredEdges,
			ConflictEdges:      output.Statistics.ConflictEdges,
			BuildTime:          output.Statistics.BuildDuration,
			Errors:             output.Errors,
		}
	}
	if err != nil {
		if IsContextCancelled(ctx, err) {
			return err
		}
		logger.Error("TaskExec", ctx.RunID(), "Topology build failed: %v", err)

		emitProjectedStageEvent(ctx, stage.ID, EventTypeStageFinished, EventLevelError, fmt.Sprintf("Topology build failed: %v", err))

		return fmt.Errorf("topology build failed: %w", err)
	}

	// Get build statistics
	edgeCount := 0
	if result != nil {
		edgeCount = result.TotalEdges
	}

	// Update unit status to completed first
	unitStatus := string(UnitStatusCompleted)
	unitDoneSteps := 1
	handler.UpdateUnitBestEffort(ctx, stage.Units[0].ID, &UnitPatch{
		Status:    &unitStatus,
		DoneSteps: &unitDoneSteps,
	}, "写入拓扑构建单元完成状态")

	// Update stage progress to 100% before emitting completion event
	applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), 1, 0, 0, 100, "更新拓扑构建阶段进度")

	// Emit completion event
	emitProjectedStageEvent(ctx, stage.ID, EventTypeStageFinished, EventLevelInfo, fmt.Sprintf("Topology build completed with %d edges", edgeCount))

	// Update stage status
	completedStatus := string(StageStatusCompleted)
	doneSteps := 1
	progress := 100
	now := time.Now()

	handler.UpdateStageBestEffort(ctx, stage.ID, &StagePatch{
		Status:         &completedStatus,
		Progress:       &progress,
		CompletedUnits: &doneSteps,
		SuccessUnits:   &doneSteps,
		FinishedAt:     &now,
	}, "写入拓扑构建完成状态")
	e.createArtifact(ctx.RunID(), stage.ID, stage.Units[0].ID, string(ArtifactTypeTopologyGraph), "topology_graph", "")

	logger.Info("TaskExec", ctx.RunID(), "Topology build completed with %d edges", edgeCount)
	return nil
}

func (e *DeviceCollectExecutor) ensureRunDevice(taskID string, device *models.DeviceAsset) error {
	now := time.Now()
	var record TaskRunDevice
	err := e.db.Where("task_run_id = ? AND device_ip = ?", taskID, device.IP).First(&record).Error
	if err == nil {
		return nil
	}
	if !IsNotFoundError(err) {
		return err
	}
	return e.db.Create(&TaskRunDevice{
		TaskRunID:   taskID,
		DeviceIP:    device.IP,
		DeviceID:    device.ID,
		Status:      "running",
		StartedAt:   &now,
		Vendor:      device.Vendor,
		DisplayName: device.DisplayName,
		Role:        device.Role,
		Site:        device.Site,
		CreatedAt:   now,
		UpdatedAt:   now,
	}).Error
}

func (e *DeviceCollectExecutor) updateRunDeviceStatus(taskID, deviceIP, status, errMsg string) {
	handler := NewErrorHandler(taskID)
	updates := map[string]interface{}{
		"status":        status,
		"error_message": errMsg,
		"updated_at":    time.Now(),
	}
	if status == "success" || status == "partial" || status == "failed" || status == "cancelled" {
		now := time.Now()
		updates["finished_at"] = now
	}
	handler.DBBestEffort(fmt.Sprintf("更新运行设备状态[%s][%s]", deviceIP, status), func() error {
		return e.db.Model(&TaskRunDevice{}).
			Where("task_run_id = ? AND device_ip = ?", taskID, deviceIP).
			Updates(updates).Error
	})
}

func (e *DeviceCollectExecutor) updateRunDeviceCollectionContext(taskID, deviceIP, vendor, vendorSource string) {
	handler := NewErrorHandler(taskID)
	handler.DBBestEffort(fmt.Sprintf("更新运行设备厂商上下文[%s][%s]", deviceIP, vendor), func() error {
		return e.db.Model(&TaskRunDevice{}).
			Where("task_run_id = ? AND device_ip = ?", taskID, deviceIP).
			Updates(map[string]interface{}{
				"vendor":        strings.TrimSpace(vendor),
				"vendor_source": strings.TrimSpace(vendorSource),
				"updated_at":    time.Now(),
			}).Error
	})
}

func buildTaskRawOutput(taskID, deviceIP string, result *executor.CommandResult, rawPath, normalizedPath string, resolved *ResolvedTopologyCommand) *TaskRawOutput {
	if result == nil {
		return nil
	}
	rawSize := int64(len(result.RawText))
	normalizedSize := int64(0)
	lineCount := 0
	if len(result.NormalizedLines) > 0 {
		for _, line := range result.NormalizedLines {
			normalizedSize += int64(len(line))
		}
		lineCount = len(result.NormalizedLines)
	}
	output := &TaskRawOutput{
		TaskRunID:      taskID,
		DeviceIP:       deviceIP,
		CommandKey:     result.CommandKey,
		Command:        result.Command,
		ParseFilePath:  normalizedPath,
		RawFilePath:    rawPath,
		Status:         "success",
		ParseStatus:    "pending",
		RawSize:        rawSize,
		NormalizedSize: normalizedSize,
		LineCount:      lineCount,
	}
	if resolved != nil {
		output.FieldEnabled = resolved.Enabled
		output.CommandSource = resolved.CommandSource
		output.ResolvedVendor = resolved.ResolvedVendor
		output.VendorSource = resolved.VendorSource
	}
	return output
}

func (e *DeviceCollectExecutor) createTaskRawOutput(taskID, deviceIP string, result *executor.CommandResult, rawPath, normalizedPath string, resolved *ResolvedTopologyCommand) error {
	output := buildTaskRawOutput(taskID, deviceIP, result, rawPath, normalizedPath, resolved)
	if output == nil {
		return nil
	}
	return e.db.Create(output).Error
}

func (e *DeviceCollectExecutor) createArtifact(taskRunID, stageID, unitID, artifactType, artifactKey, filePath string) {
	handler := NewErrorHandler(taskRunID)
	handler.ArtifactBestEffort(NewGormRepository(e.db), context.Background(), &TaskArtifact{
		ID:           newArtifactID(),
		TaskRunID:    taskRunID,
		StageID:      stageID,
		UnitID:       unitID,
		ArtifactType: artifactType,
		ArtifactKey:  artifactKey,
		FilePath:     filePath,
		CreatedAt:    time.Now(),
	})
}

func (e *ParseExecutor) createArtifact(taskRunID, stageID, unitID, artifactType, artifactKey, filePath string) {
	handler := NewErrorHandler(taskRunID)
	handler.ArtifactBestEffort(NewGormRepository(e.db), context.Background(), &TaskArtifact{
		ID:           newArtifactID(),
		TaskRunID:    taskRunID,
		StageID:      stageID,
		UnitID:       unitID,
		ArtifactType: artifactType,
		ArtifactKey:  artifactKey,
		FilePath:     filePath,
		CreatedAt:    time.Now(),
	})
}

func (e *TopologyBuildExecutor) createArtifact(taskRunID, stageID, unitID, artifactType, artifactKey, filePath string) {
	handler := NewErrorHandler(taskRunID)
	handler.ArtifactBestEffort(NewGormRepository(e.db), context.Background(), &TaskArtifact{
		ID:           newArtifactID(),
		TaskRunID:    taskRunID,
		StageID:      stageID,
		UnitID:       unitID,
		ArtifactType: artifactType,
		ArtifactKey:  artifactKey,
		FilePath:     filePath,
		CreatedAt:    time.Now(),
	})
}

func cancelUnitExecution(ctx RuntimeContext, handler *ErrorHandler, unitID, targetKey, reason string, doneSteps *int) error {
	handler.MarkUnitCancelled(ctx, unitID, targetKey, reason, doneSteps)
	return ctx.Context().Err()
}

func markUnitRunning(handler *ErrorHandler, ctx RuntimeContext, unitID, operation string) error {
	startedAt := time.Now()
	unitRunning := string(UnitStatusRunning)
	return handler.UpdateUnitRequired(ctx, unitID, &UnitPatch{
		Status:    &unitRunning,
		StartedAt: &startedAt,
	}, operation)
}

func failUnitExecution(handler *ErrorHandler, ctx RuntimeContext, unitID, targetKey, errMsg, operation string, doneSteps *int) {
	finishedAt := time.Now()
	formattedMsg := FormatTroubleshootMessage(targetKey, errMsg, nil)
	patch := &UnitPatch{
		Status:       strPtr(string(UnitStatusFailed)),
		ErrorMessage: &formattedMsg,
		FinishedAt:   &finishedAt,
	}
	if doneSteps != nil {
		patch.DoneSteps = doneSteps
	}
	// 添加日志路径到 patch
	if targetKey != "" {
		paths := ctx.GetDeviceLogPaths(targetKey)
		if paths.DetailPath != "" {
			patch.DetailLogPath = &paths.DetailPath
		}
		if paths.RawPath != "" {
			patch.RawLogPath = &paths.RawPath
		}
		if paths.SummaryPath != "" {
			patch.SummaryLogPath = &paths.SummaryPath
		}
		if paths.JournalPath != "" {
			patch.JournalLogPath = &paths.JournalPath
		}
	}
	_ = handler.UpdateUnitRequired(ctx, unitID, patch, operation)
}

func completeUnitExecution(handler *ErrorHandler, ctx RuntimeContext, unitID, status string, doneSteps int, operation string, targetKey string) error {
	return completeUnitExecutionWithMessage(handler, ctx, unitID, status, doneSteps, "", operation, targetKey)
}

func completeUnitExecutionWithMessage(handler *ErrorHandler, ctx RuntimeContext, unitID, status string, doneSteps int, errMsg string, operation string, targetKey string) error {
	finishedAt := time.Now()
	patch := &UnitPatch{
		Status:     &status,
		DoneSteps:  &doneSteps,
		FinishedAt: &finishedAt,
	}
	if errMsg != "" {
		patch.ErrorMessage = &errMsg
	}
	// 添加日志路径到 patch
	if targetKey != "" {
		paths := ctx.GetDeviceLogPaths(targetKey)
		if paths.DetailPath != "" {
			patch.DetailLogPath = &paths.DetailPath
		}
		if paths.RawPath != "" {
			patch.RawLogPath = &paths.RawPath
		}
		if paths.SummaryPath != "" {
			patch.SummaryLogPath = &paths.SummaryPath
		}
		if paths.JournalPath != "" {
			patch.JournalLogPath = &paths.JournalPath
		}
	}
	return handler.UpdateUnitRequired(ctx, unitID, patch, operation)
}

func intPtrLocal(v int) *int {
	return &v
}
