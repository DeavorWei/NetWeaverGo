package taskexec

import (
	"errors"
	"fmt"
	"runtime/debug"

	"github.com/NetWeaverGo/core/internal/logger"
)

// errUnitPanic 标记由 panic 恢复转换而来的 Unit 执行错误。
var errUnitPanic = errors.New("internal panic")

func isUnitPanicError(err error) bool {
	return errors.Is(err, errUnitPanic)
}

func safeRunID(ctx RuntimeContext) string {
	if ctx == nil {
		return "-"
	}
	return ctx.RunID()
}

// runUnitWithRecovery 在并发 StageExecutor 的 Unit 子 goroutine 内捕获 execute*Unit 中的 panic，
// 防止单设备执行/解析异常直接杀死整个桌面进程。
// 若发生 panic，会记录完整堆栈、尽力将 Unit 落库为 failed，并返回包装 errUnitPanic 的错误，
// 供外层调度循环按正常失败分支完成计数、进度更新与事件发射。
func runUnitWithRecovery(
	ctx RuntimeContext,
	handler *ErrorHandler,
	stageID string,
	unit UnitPlan,
	fn func() (string, error),
) (unitStatus string, err error) {
	defer func() {
		if r := recover(); r != nil {
			runID := safeRunID(ctx)
			stack := string(debug.Stack())
			logger.Error("TaskExec", runID, "Unit 执行发生 panic: stage=%s, unit=%s, target=%s, panic=%v\n%s",
				stageID, unit.ID, unit.Target.Key, r, stack)
			panicErr := fmt.Errorf("%w: %v", errUnitPanic, r)
			if handler != nil && ctx != nil && unit.ID != "" {
				failUnitExecution(handler, ctx, unit.ID, unit.Target.Key, panicErr.Error(), "panic 兜底写入 Unit 失败状态", nil)
			}
			unitStatus = string(UnitStatusFailed)
			err = panicErr
		}
	}()
	return fn()
}

// runUnitErrWithRecovery 是仅返回 error 的并发 Unit 执行器的便捷恢复封装。
func runUnitErrWithRecovery(
	ctx RuntimeContext,
	handler *ErrorHandler,
	stageID string,
	unit UnitPlan,
	fn func() error,
) error {
	_, err := runUnitWithRecovery(ctx, handler, stageID, unit, func() (string, error) {
		e := fn()
		if e != nil {
			return string(UnitStatusFailed), e
		}
		return string(UnitStatusCompleted), nil
	})
	return err
}

// recoverGoroutinePanic 作为并发 Unit 子 goroutine 顶层的终极兜底恢复，
// 须紧跟在 defer wg.Done() 和 defer releaseSemaphore 之后注册（利用 LIFO 先恢复再释放资源），
// 用于兜底 execute*Unit 之外（取消检查、进度汇报、事件投影等）可能逃逸的 panic。
func recoverGoroutinePanic(
	ctx RuntimeContext,
	handler *ErrorHandler,
	stageID string,
	unit UnitPlan,
) {
	if r := recover(); r != nil {
		runID := safeRunID(ctx)
		stack := string(debug.Stack())
		logger.Error("TaskExec", runID, "Unit 协程外层发生 panic: stage=%s, unit=%s, target=%s, panic=%v\n%s",
			stageID, unit.ID, unit.Target.Key, r, stack)
		panicMsg := fmt.Sprintf("internal panic: %v", r)
		if handler != nil && ctx != nil && unit.ID != "" {
			failUnitExecution(handler, ctx, unit.ID, unit.Target.Key, panicMsg, "协程兜底写入 Unit 失败状态", nil)
			emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitFinished, EventLevelError,
				fmt.Sprintf("Unit %s 发生内部异常: %v", unit.Target.Key, r))
		}
	}
}

// runExecutorSafely 在 executeStage 层捕获同步 StageExecutor（或调度循环本身）的 panic，
// 将其转换为普通 error 返回，确保单个 Stage 异常不会导致进程退出。
func runExecutorSafely(ctx RuntimeContext, executor StageExecutor, stage *StagePlan) (err error) {
	defer func() {
		if r := recover(); r != nil {
			runID := safeRunID(ctx)
			stageID, stageKind := "", ""
			if stage != nil {
				stageID = stage.ID
				stageKind = stage.Kind
			}
			stack := string(debug.Stack())
			logger.Error("TaskExec", runID, "Stage 执行器发生 panic: stage=%s(%s), panic=%v\n%s",
				stageID, stageKind, r, stack)
			err = fmt.Errorf("stage executor %s panic: %v", stageKind, r)
		}
	}()
	return executor.Run(ctx, stage)
}
