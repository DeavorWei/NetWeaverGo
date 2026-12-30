package taskexec

import (
	"fmt"
	"time"
)

type projectedStageCompletion struct {
	Status         string
	Progress       int
	CompletedUnits int
	SuccessUnits   int
	FailedUnits    int
	CancelledUnits int
	PartialUnits   int
}

func applyProjectedStageProgress(
	handler *ErrorHandler,
	ctx RuntimeContext,
	stageID string,
	totalUnits int,
	completedCount int,
	failedCount int,
	cancelledCount int,
	progress int,
	operation string,
) {
	finished := completedCount + failedCount + cancelledCount
	handler.UpdateStageBestEffort(ctx, stageID, &StagePatch{
		CompletedUnits: &finished,
		SuccessUnits:   &completedCount,
		FailedUnits:    &failedCount,
		CancelledUnits: &cancelledCount,
		Progress:       &progress,
	}, operation)
	emitProjectedStageProgressEvent(ctx, stageID, progress, totalUnits, completedCount, failedCount, cancelledCount)
}

func applyProjectedRunProgress(handler *ErrorHandler, ctx RuntimeContext, progress int, operation string) {
	handler.UpdateRunBestEffort(ctx, &RunPatch{Progress: &progress}, operation)
	event := NewTaskEvent(ctx.RunID(), EventTypeRunProgress, fmt.Sprintf("Run progress %d%%", progress)).
		WithLevel(EventLevelInfo).
		WithPayload("progress", progress)
	ctx.Emit(event)
}

func projectRunProgressFromStages(stages []TaskRunStage) int {
	return projectRunProgressFromStagesWithTotal(stages, len(stages))
}

func projectRunProgressFromStagesWithTotal(stages []TaskRunStage, plannedTotalStages int) int {
	denominator := len(stages)
	if plannedTotalStages > denominator {
		denominator = plannedTotalStages
	}
	if denominator == 0 {
		return 0
	}
	progress := 0
	for _, stage := range stages {
		progress += stage.Progress
	}
	return progress / denominator
}

func projectRunFinalStatus(stages []TaskRunStage) string {
	var failedCount, partialCount, cancelledCount, skippedCount int
	for _, stage := range stages {
		switch stage.Status {
		case string(StageStatusFailed):
			failedCount++
		case string(StageStatusPartial):
			partialCount++
		case string(StageStatusCancelled):
			cancelledCount++
		case string(StageStatusSkipped):
			skippedCount++
		}
	}

	// 关键阶段失败导致后续阶段跳过，整体为 aborted
	if skippedCount > 0 && failedCount > 0 {
		return string(RunStatusAborted)
	}

	// 所有阶段都被跳过
	if skippedCount == len(stages) && len(stages) > 0 {
		return string(RunStatusAborted)
	}

	if cancelledCount == len(stages) && len(stages) > 0 {
		return string(RunStatusCancelled)
	}
	if failedCount == len(stages) && len(stages) > 0 {
		return string(RunStatusFailed)
	}
	if failedCount > 0 || partialCount > 0 || cancelledCount > 0 || skippedCount > 0 {
		return string(RunStatusPartial)
	}
	return string(RunStatusCompleted)
}

func projectStageCompletion(units []TaskRunUnit, runtimeCancelled bool) projectedStageCompletion {
	return projectStageCompletionWithTotal(units, len(units), runtimeCancelled)
}

// projectStageCompletionWithTotal 基于给定单元列表及阶段计划总单元数投影阶段完成状态与真实进度（L-18）。
// 当 totalUnits > len(units)（如物化中途取消）时按计划总数作为分母；当 runtimeCancelled 为真时，
// 被取消的单元不计入完成百分比，避免 0 实际执行的取消阶段被误报为 100%。
func projectStageCompletionWithTotal(units []TaskRunUnit, plannedTotal int, runtimeCancelled bool) projectedStageCompletion {
	total := len(units)
	denominator := total
	if plannedTotal > denominator {
		denominator = plannedTotal
	}
	result := projectedStageCompletion{}

	for _, unit := range units {
		switch UnitStatus(unit.Status) {
		case UnitStatusCompleted:
			result.CompletedUnits++
			result.SuccessUnits++
		case UnitStatusFailed:
			result.CompletedUnits++
			result.FailedUnits++
		case UnitStatusCancelled:
			result.CompletedUnits++
			result.CancelledUnits++
		case UnitStatusPartial:
			result.CompletedUnits++
			result.PartialUnits++
		case UnitStatusUnsupported:
			result.CompletedUnits++
		}
	}

	if denominator > 0 {
		effectiveCompleted := result.CompletedUnits
		if runtimeCancelled {
			effectiveCompleted = result.CompletedUnits - result.CancelledUnits
			if effectiveCompleted < 0 {
				effectiveCompleted = 0
			}
		}
		result.Progress = effectiveCompleted * 100 / denominator
	}

	result.Status = string(StageStatusCompleted)
	if total == 0 {
		result.Status = string(StageStatusCompleted)
	} else if result.CancelledUnits == total {
		result.Status = string(StageStatusCancelled)
	} else if result.FailedUnits > 0 && result.SuccessUnits == 0 && result.CancelledUnits == 0 && result.PartialUnits == 0 {
		result.Status = string(StageStatusFailed)
	} else if result.FailedUnits > 0 || result.CancelledUnits > 0 || result.PartialUnits > 0 {
		result.Status = string(StageStatusPartial)
	}
	if runtimeCancelled && result.CompletedUnits < denominator {
		if result.CancelledUnits == total && total > 0 {
			result.Status = string(StageStatusCancelled)
		} else if total > 0 {
			result.Status = string(StageStatusPartial)
		}
	}
	if total == 0 && runtimeCancelled {
		result.Status = string(StageStatusCancelled)
	}
	// L3 修复：存在非终态残留单元（pending/running）或未完整物化导致终态单元数小于分母时，
	// 绝不能判为 completed；无任何终态单元时判为 failed，否则已有部分终态单元时降级为 partial。
	if !runtimeCancelled && total > 0 && result.CompletedUnits < denominator {
		if result.CompletedUnits == 0 {
			result.Status = string(StageStatusFailed)
		} else if result.Status == string(StageStatusCompleted) {
			result.Status = string(StageStatusPartial)
		}
	}

	return result
}

func applyProjectedStageCompletion(
	handler *ErrorHandler,
	ctx RuntimeContext,
	stageID string,
	units []TaskRunUnit,
	runtimeCancelled bool,
	finishedAt time.Time,
	operation string,
) projectedStageCompletion {
	return applyProjectedStageCompletionWithTotal(handler, ctx, stageID, units, len(units), runtimeCancelled, finishedAt, operation)
}

func applyProjectedStageCompletionWithTotal(
	handler *ErrorHandler,
	ctx RuntimeContext,
	stageID string,
	units []TaskRunUnit,
	plannedTotal int,
	runtimeCancelled bool,
	finishedAt time.Time,
	operation string,
) projectedStageCompletion {
	projection := projectStageCompletionWithTotal(units, plannedTotal, runtimeCancelled)
	handler.UpdateStageBestEffort(ctx, stageID, &StagePatch{
		Status:         &projection.Status,
		Progress:       &projection.Progress,
		CompletedUnits: &projection.CompletedUnits,
		SuccessUnits:   &projection.SuccessUnits,
		FailedUnits:    &projection.FailedUnits,
		CancelledUnits: &projection.CancelledUnits,
		PartialUnits:   &projection.PartialUnits,
		FinishedAt:     &finishedAt,
	}, operation)
	return projection
}
