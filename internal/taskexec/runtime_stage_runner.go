package taskexec

import (
	"encoding/json"
	"fmt"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
)

// StageExecutor Stage执行器接口
type StageExecutor interface {
	// Kind 返回执行器类型
	Kind() string
	// Run 执行Stage
	Run(ctx RuntimeContext, stage *StagePlan) error
}

// ExecutorRegistry Stage执行器注册表
type ExecutorRegistry struct {
	executors map[string]StageExecutor
	mu        sync.RWMutex
}

// NewExecutorRegistry 创建执行器注册表
func NewExecutorRegistry() *ExecutorRegistry {
	return &ExecutorRegistry{
		executors: make(map[string]StageExecutor),
	}
}

// Register 注册执行器
func (r *ExecutorRegistry) Register(executor StageExecutor) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.executors[executor.Kind()] = executor
}

// Get 获取执行器
func (r *ExecutorRegistry) Get(kind string) (StageExecutor, bool) {
	r.mu.RLock()
	defer r.mu.RUnlock()
	executor, ok := r.executors[kind]
	return executor, ok
}

// executePlan 执行计划
func (m *RuntimeManager) executePlan(runtimeCtx *defaultRuntimeContext, run *TaskRun, plan *ExecutionPlan) {
	handler := NewErrorHandler(run.ID)
	// 先注册资源清理，再注册顶层 panic recover（LIFO 保证先落终态快照再释放 logStore 与内存引用）
	defer m.finalizeRunResources(run.ID, runtimeCtx)
	defer func() {
		if r := recover(); r != nil {
			stack := string(debug.Stack())
			logger.Error("TaskExec", run.ID, "executePlan 发生 panic: %v\n%s", r, stack)
			panicMsg := fmt.Sprintf("执行计划内部异常(panic): %v", r)
			m.emitError(run.ID, "", "", panicMsg)
			m.reconcileNonTerminalOnAbortOrPanic(runtimeCtx, handler, run.ID, panicMsg)
			finishRunWithStatus(handler, runtimeCtx, string(RunStatusFailed), "panic 兜底写入失败终态")
			m.persistRunMetrics(runtimeCtx, run.ID)
			m.emitTerminalSnapshot(runtimeCtx, string(RunStatusFailed))
			emitProjectedRunEvent(runtimeCtx, EventTypeRunFinished, EventLevelError, fmt.Sprintf("任务异常终止: %v", r))
		}
	}()

	// 若在异步调度开始前已被取消，直接进入取消收尾，避免无意义的 pending -> running -> cancelled 跳变
	if runtimeCtx.IsCancelled() {
		m.handleCancellation(runtimeCtx, run.ID)
		return
	}

	// 更新状态为运行中
	now := time.Now()
	if err := handler.UpdateRunRequired(runtimeCtx, &RunPatch{
		Status:    strPtr(string(RunStatusRunning)),
		StartedAt: &now,
	}, "更新运行状态为 running"); err != nil {
		m.emitError(run.ID, "", "", fmt.Sprintf("更新运行状态失败: %v", err))
		// L-05 修复：早期启动写入失败时尽力补偿写入 failed 终态并通知前端，防止 Run 永久停留 pending
		finishRunWithStatus(handler, runtimeCtx, string(RunStatusFailed), "启动失败兜底写入失败终态")
		m.emitTerminalSnapshot(runtimeCtx, string(RunStatusFailed))
		emitProjectedRunEvent(runtimeCtx, EventTypeRunFinished, EventLevelError, fmt.Sprintf("任务启动失败: %v", err))
		return
	}

	// 发射开始事件
	emitProjectedRunEvent(runtimeCtx, EventTypeRunStarted, EventLevelInfo, "任务开始执行")

	// 记录每个阶段的执行结果
	stageResults := make(map[string]error)

	// 按顺序执行Stage
	for i, stagePlan := range plan.Stages {
		if runtimeCtx.IsCancelled() {
			m.handleCancellation(runtimeCtx, run.ID)
			return
		}

		// 检查阶段依赖
		if shouldSkip, reason := evaluateStageDependencyPolicy(plan.RunKind, stagePlan, stageResults); shouldSkip {
			logger.Warn("TaskExec", run.ID, "跳过 Stage %s: %s", stagePlan.Name, reason)
			m.skipStage(runtimeCtx, run.ID, &stagePlan, reason)
			stageResults[stagePlan.Kind] = fmt.Errorf("skipped: %s", reason)
			continue
		}

		// 更新当前Stage
		handler.UpdateRunBestEffort(runtimeCtx, &RunPatch{
			CurrentStage: &stagePlan.Kind,
		}, "更新当前阶段")

		// 执行Stage
		if err := m.executeStage(runtimeCtx, run.ID, &stagePlan, i, len(plan.Stages)); err != nil {
			// L-04 修复：取消错误必须优先进入 handleCancellation，禁止被拓扑等失败策略劫持为 abortPlan
			if IsContextCancelled(runtimeCtx, err) {
				m.handleCancellation(runtimeCtx, run.ID)
				return
			}
			stageResults[stagePlan.Kind] = err
			m.handleStageError(runtimeCtx, run.ID, stagePlan.ID, err)

			if shouldAbort, reason := evaluateStageFailurePolicy(plan.RunKind, stagePlan, err); shouldAbort {
				logger.Error("TaskExec", run.ID, "阶段失败触发计划中止: stage=%s, reason=%s", stagePlan.Name, reason)
				m.abortPlan(runtimeCtx, run.ID, reason)
				return
			}
		} else {
			stageResults[stagePlan.Kind] = nil
		}

		m.refreshRunProgress(runtimeCtx, run.ID)
	}

	if runtimeCtx.IsCancelled() {
		m.handleCancellation(runtimeCtx, run.ID)
		return
	}

	// 计算最终状态
	finalStatus := m.calculateFinalStatus(runtimeCtx, run.ID)
	finishRunWithStatus(handler, runtimeCtx, finalStatus, "写入运行终态")

	// 运行指标聚合落库（方案 §10.2）：终态写入后、结束事件前完成
	m.persistRunMetrics(runtimeCtx, run.ID)

	// 终态时强制刷新并发送全量快照，确保前端状态一致性
	m.emitTerminalSnapshot(runtimeCtx, finalStatus)

	// 生成执行报告并创建 artifact 记录
	if finalStatus == string(RunStatusCompleted) || finalStatus == string(RunStatusPartial) || finalStatus == string(RunStatusFailed) {
		m.generateAndPersistReport(run.ID, finalStatus)
	}

	// 发射完成事件
	emitProjectedRunEvent(runtimeCtx, EventTypeRunFinished, EventLevelInfo, fmt.Sprintf("任务完成，状态: %s", finalStatus))
}

func extractEnableRawLog(def *TaskDefinition) bool {
	if def == nil || len(def.Config) == 0 {
		return false
	}

	switch stringsTrim(def.Kind) {
	case string(RunKindTopology):
		var cfg TopologyTaskConfig
		if err := json.Unmarshal(def.Config, &cfg); err != nil {
			logger.Warn("TaskExec", "-", "解析拓扑任务 raw 日志配置失败: %v", err)
			return false
		}
		return cfg.EnableRawLog
	case string(RunKindBackup):
		var cfg BackupTaskConfig
		if err := json.Unmarshal(def.Config, &cfg); err != nil {
			logger.Warn("TaskExec", "-", "解析备份任务 raw 日志配置失败: %v", err)
			return false
		}
		return cfg.EnableRawLog
	default:
		var cfg NormalTaskConfig
		if err := json.Unmarshal(def.Config, &cfg); err != nil {
			logger.Warn("TaskExec", "-", "解析普通任务 raw 日志配置失败: %v", err)
			return false
		}
		return cfg.EnableRawLog
	}
}

func stringsTrim(value string) string {
	if value == "" {
		return ""
	}
	return strings.TrimSpace(value)
}

// skipStage 跳过阶段
func (m *RuntimeManager) skipStage(runtimeCtx *defaultRuntimeContext, runID string, stagePlan *StagePlan, reason string) {
	// 创建跳过的 Stage 记录
	stage := &TaskRunStage{
		ID:         newStageID(),
		TaskRunID:  runID,
		StageKind:  stagePlan.Kind,
		StageName:  stagePlan.Name,
		StageOrder: stagePlan.Order,
		Status:     string(StageStatusSkipped),
		TotalUnits: 0,
		CreatedAt:  time.Now(),
		UpdatedAt:  time.Now(),
	}
	m.repo.CreateStage(runtimeCtx.ctx, stage)
	if m.snapshotHub != nil {
		m.snapshotHub.UpsertStage(runID, stage)
	}

	emitProjectedStageEvent(runtimeCtx, stage.ID, EventTypeStageSkipped, EventLevelWarn,
		fmt.Sprintf("Stage %s 被跳过: %s", stagePlan.Name, reason))
}

// abortPlan 中止计划执行
func (m *RuntimeManager) abortPlan(runtimeCtx *defaultRuntimeContext, runID, reason string) {
	handler := NewErrorHandler(runID)
	m.reconcileNonTerminalOnAbortOrPanic(runtimeCtx, handler, runID, reason)
	finishRunWithStatus(handler, runtimeCtx, string(RunStatusAborted), "写入运行中止状态")
	m.emitTerminalSnapshot(runtimeCtx, string(RunStatusAborted))
	emitProjectedRunEvent(runtimeCtx, EventTypeRunAborted, EventLevelError, fmt.Sprintf("任务中止: %s", reason))
}

// executeStage 执行Stage
func (m *RuntimeManager) executeStage(runtimeCtx *defaultRuntimeContext, runID string, stagePlan *StagePlan, index, total int) error {
	if runtimeCtx.IsCancelled() {
		return runtimeCtx.Context().Err()
	}
	handler := NewErrorHandler(runID)
	startedAt := time.Now()
	// 创建Stage记录
	stage := &TaskRunStage{
		ID:         newStageID(),
		TaskRunID:  runID,
		StageKind:  stagePlan.Kind,
		StageName:  stagePlan.Name,
		StageOrder: stagePlan.Order,
		Status:     string(StageStatusRunning),
		TotalUnits: len(stagePlan.Units),
		StartedAt:  &startedAt,
		CreatedAt:  time.Now(),
		UpdatedAt:  time.Now(),
	}

	if err := m.repo.CreateStage(runtimeCtx.persistenceCtx(), stage); err != nil {
		return fmt.Errorf("创建Stage记录失败: %w", err)
	}
	if m.snapshotHub != nil {
		m.snapshotHub.UpsertStage(runID, stage)
	}

	// 发射Stage开始事件
	emitProjectedStageEvent(runtimeCtx, stage.ID, EventTypeStageStarted, EventLevelInfo, fmt.Sprintf("Stage %s 开始", stagePlan.Name))

	// 为执行器创建运行时Unit记录，并传递运行时Stage/Unit ID
	execStagePlan, err := m.materializeStageUnits(runtimeCtx, runID, stage.ID, stagePlan)
	if err != nil {
		// L-04 修复：物化 Unit 中途取消或失败时，收敛已落库的非终态 Unit，避免永久残留 pending
		if IsContextCancelled(runtimeCtx, err) {
			m.reconcileCancelledStage(runtimeCtx, handler, stage.ID)
			return err
		}
		m.reconcileFailedStageUnits(runtimeCtx, handler, stage.ID, fmt.Sprintf("创建Stage Unit记录失败: %v", err))
		return fmt.Errorf("创建Stage Unit记录失败: %w", err)
	}

	// 查找执行器
	executor, ok := m.executorReg.Get(stagePlan.Kind)
	if !ok {
		m.reconcileFailedStageUnits(runtimeCtx, handler, stage.ID, fmt.Sprintf("未找到Stage执行器: %s", stagePlan.Kind))
		return fmt.Errorf("未找到Stage执行器: %s", stagePlan.Kind)
	}

	// 执行Stage（L-03：包一层 panic 恢复，保证同步 Stage 执行器异常不会击穿进程）
	if err := runExecutorSafely(runtimeCtx, executor, execStagePlan); err != nil {
		if IsContextCancelled(runtimeCtx, err) {
			// L-04 修复：先收敛未启动/运行中的 Unit 为 cancelled 并汇总计数，再标记 Stage 终态
			m.reconcileCancelledStage(runtimeCtx, handler, stage.ID)
			return err
		}
		// L-03 & L-04 修复：同步 Stage 失败或 panic 时，同样收敛尚未进入终态的 Unit 并强制 Stage 落 failed
		m.reconcileFailedStageUnits(runtimeCtx, handler, stage.ID, err.Error())
		return err
	}

	// 基于Unit结果汇总Stage终态
	m.reconcileStageStatus(runtimeCtx, stage.ID)

	// 发射Stage完成事件
	emitProjectedStageEvent(runtimeCtx, stage.ID, EventTypeStageFinished, EventLevelInfo, fmt.Sprintf("Stage %s 完成", stagePlan.Name))

	return nil
}

func (m *RuntimeManager) materializeStageUnits(runtimeCtx *defaultRuntimeContext, runID, runtimeStageID string, stagePlan *StagePlan) (*StagePlan, error) {
	stage := *stagePlan
	stage.ID = runtimeStageID
	stage.Units = make([]UnitPlan, 0, len(stagePlan.Units))

	now := time.Now()
	pCtx := runtimeCtx.persistenceCtx()
	for _, unitPlan := range stagePlan.Units {
		// L-04 修复：物化循环内显式检查取消，写库改用 persistenceCtx 避免半截错误
		if runtimeCtx.IsCancelled() {
			return nil, runtimeCtx.Context().Err()
		}
		initialStatus := string(UnitStatusPending)
		if unitPlan.InitialStatus != "" {
			initialStatus = unitPlan.InitialStatus
		}
		runtimeUnit := &TaskRunUnit{
			ID:             newUnitID(),
			TaskRunID:      runID,
			TaskRunStageID: runtimeStageID,
			UnitKind:       unitPlan.Kind,
			TargetType:     unitPlan.Target.Type,
			TargetKey:      unitPlan.Target.Key,
			Status:         initialStatus,
			ErrorMessage:   unitPlan.ErrorMessage,
			TotalSteps:     len(unitPlan.Steps),
			DoneSteps:      0,
			CreatedAt:      now,
			UpdatedAt:      now,
		}
		if err := m.repo.CreateUnit(pCtx, runtimeUnit); err != nil {
			return nil, err
		}
		if m.snapshotHub != nil {
			m.snapshotHub.UpsertUnit(runID, runtimeUnit)
		}

		execUnit := unitPlan
		execUnit.ID = runtimeUnit.ID
		stage.Units = append(stage.Units, execUnit)
	}
	return &stage, nil
}

func (m *RuntimeManager) reconcileStageStatus(runtimeCtx *defaultRuntimeContext, stageID string) {
	handler := NewErrorHandler(runtimeCtx.runID)
	units, err := m.repo.GetUnitsByStage(runtimeCtx.persistenceCtx(), stageID)
	if err != nil {
		handler.LogUpdateError("读取 Stage 单元用于状态汇总", err)
		return
	}
	applyProjectedStageCompletion(handler, runtimeCtx, stageID, units, runtimeCtx.IsCancelled(), time.Now(), "汇总 Stage 状态")
}

func (m *RuntimeManager) refreshRunProgress(runtimeCtx *defaultRuntimeContext, runID string) {
	handler := NewErrorHandler(runtimeCtx.runID)
	stages, err := m.repo.GetStagesByRun(runtimeCtx.persistenceCtx(), runID)
	if err != nil || len(stages) == 0 {
		if err != nil {
			handler.LogUpdateError("刷新 Run 进度时读取 Stage 列表", err)
		}
		return
	}
	progress := projectRunProgressFromStages(stages)
	applyProjectedRunProgress(handler, runtimeCtx, progress, "刷新运行进度")
}

// handleStageError 处理Stage错误
func (m *RuntimeManager) handleStageError(runtimeCtx *defaultRuntimeContext, runID, stageID string, err error) {
	m.emitError(runID, stageID, "", fmt.Sprintf("Stage执行失败: %v", err))
}

// calculateFinalStatus 计算最终状态
func (m *RuntimeManager) calculateFinalStatus(runtimeCtx *defaultRuntimeContext, runID string) string {
	stages, err := m.repo.GetStagesByRun(runtimeCtx.persistenceCtx(), runID)
	if err != nil {
		return string(RunStatusFailed)
	}
	return projectRunFinalStatus(stages)
}

func finishRunWithStatus(handler *ErrorHandler, runtimeCtx *defaultRuntimeContext, status string, operation string) {
	now := time.Now()
	progress := 100 // 强制设置进度为100，避免竞态条件导致的进度计算错误
	handler.UpdateRunBestEffort(runtimeCtx, &RunPatch{
		Status:     &status,
		Progress:   &progress,
		FinishedAt: &now,
	}, operation)
}

func finishStageWithStatus(handler *ErrorHandler, runtimeCtx *defaultRuntimeContext, stageID, status string, operation string) {
	now := time.Now()
	handler.UpdateStageBestEffort(runtimeCtx, stageID, &StagePatch{
		Status:     &status,
		FinishedAt: &now,
	}, operation)
}

func strPtr(v string) *string {
	return &v
}
