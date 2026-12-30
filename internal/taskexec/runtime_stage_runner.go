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
	plannedStages := 0
	if plan != nil {
		plannedStages = len(plan.Stages)
	}
	// 先注册资源清理，再注册顶层 panic recover（LIFO 保证先落终态快照再释放 logStore 与内存引用）
	defer m.finalizeRunResources(run.ID, runtimeCtx)
	defer func() {
		if r := recover(); r != nil {
			stack := string(debug.Stack())
			logger.Error("TaskExec", run.ID, "executePlan 发生 panic: %v\n%s", r, stack)
			panicMsg := fmt.Sprintf("执行计划内部异常(panic): %v", r)
			m.emitError(run.ID, "", "", panicMsg)
			m.reconcileNonTerminalOnAbortOrPanic(runtimeCtx, handler, run.ID, panicMsg)
			finishRunWithStatusWithPlannedStages(handler, runtimeCtx, string(RunStatusFailed), plannedStages, "panic 兜底写入失败终态")
			m.persistRunMetrics(runtimeCtx, run.ID)
			m.emitTerminalSnapshot(runtimeCtx, string(RunStatusFailed))
			emitProjectedRunEvent(runtimeCtx, EventTypeRunFinished, EventLevelError, fmt.Sprintf("任务异常终止: %v", r))
		}
	}()

	// 若在异步调度开始前已被取消，直接进入取消收尾，避免无意义的 pending -> running -> cancelled 跳变
	if runtimeCtx.IsCancelled() {
		m.handleCancellationWithPlannedStages(runtimeCtx, run.ID, plannedStages)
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
		finishRunWithStatusWithPlannedStages(handler, runtimeCtx, string(RunStatusFailed), plannedStages, "启动失败兜底写入失败终态")
		m.emitTerminalSnapshot(runtimeCtx, string(RunStatusFailed))
		emitProjectedRunEvent(runtimeCtx, EventTypeRunFinished, EventLevelError, fmt.Sprintf("任务启动失败: %v", err))
		return
	}

	// 发射开始事件
	planStart := time.Now()
	logger.Info("TaskExec", run.ID, "执行计划开始: runKind=%s, stages=%d", plan.RunKind, plannedStages)
	emitProjectedRunEvent(runtimeCtx, EventTypeRunStarted, EventLevelInfo, "任务开始执行")

	// 记录每个阶段的执行结果及未能落库的跳过阶段（供 L-15/L-16 终态计算兜底）
	stageResults := make(map[string]error)
	var unpersistedSkippedStages []TaskRunStage

	// 按顺序执行Stage
	for i, stagePlan := range plan.Stages {
		if runtimeCtx.IsCancelled() {
			m.handleCancellationWithPlannedStages(runtimeCtx, run.ID, plannedStages)
			return
		}

		// 检查阶段依赖
		if shouldSkip, reason := evaluateStageDependencyPolicy(plan.RunKind, stagePlan, stageResults); shouldSkip {
			logger.Warn("TaskExec", run.ID, "跳过 Stage %s: %s", stagePlan.Name, reason)
			if skippedStage, persisted := m.skipStage(runtimeCtx, run.ID, &stagePlan, reason); !persisted && skippedStage != nil {
				unpersistedSkippedStages = append(unpersistedSkippedStages, *skippedStage)
			}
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
				m.handleCancellationWithPlannedStages(runtimeCtx, run.ID, plannedStages)
				return
			}
			stageResults[stagePlan.Kind] = err
			m.handleStageError(runtimeCtx, run.ID, stagePlan.ID, err)

			if shouldAbort, reason := evaluateStageFailurePolicy(plan.RunKind, stagePlan, err); shouldAbort {
				logger.Error("TaskExec", run.ID, "阶段失败触发计划中止: stage=%s, reason=%s", stagePlan.Name, reason)
				m.abortPlanWithRemainingStages(runtimeCtx, run.ID, reason, plan.Stages[i+1:], plannedStages)
				return
			}
		} else {
			stageResults[stagePlan.Kind] = nil
		}

		m.refreshRunProgress(runtimeCtx, run.ID)
	}

	if runtimeCtx.IsCancelled() {
		m.handleCancellationWithPlannedStages(runtimeCtx, run.ID, plannedStages)
		return
	}

	// 计算最终状态（L-16：读库重试 + SnapshotHub 回退 + 未落库跳过阶段补偿）
	finalStatus := m.calculateFinalStatusWithExtras(runtimeCtx, run.ID, unpersistedSkippedStages)
	finishRunWithStatusWithPlannedStages(handler, runtimeCtx, finalStatus, plannedStages, "写入运行终态")

	// 运行指标聚合落库（方案 §10.2）：终态写入后、结束事件前完成
	m.persistRunMetrics(runtimeCtx, run.ID)

	// 终态时强制刷新并发送全量快照，确保前端状态一致性
	m.emitTerminalSnapshot(runtimeCtx, finalStatus)

	// 生成执行报告并创建 artifact 记录
	if finalStatus == string(RunStatusCompleted) || finalStatus == string(RunStatusPartial) || finalStatus == string(RunStatusFailed) {
		m.generateAndPersistReport(run.ID, finalStatus)
	}

	// 发射完成事件
	logger.Info("TaskExec", run.ID, "执行计划结束: runKind=%s, status=%s, elapsed=%s", plan.RunKind, finalStatus, time.Since(planStart).Round(time.Millisecond))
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
			logger.Warn("TaskExec", def.ID, "解析拓扑任务 raw 日志配置失败: %v", err)
			return false
		}
		return cfg.EnableRawLog
	case string(RunKindBackup):
		var cfg BackupTaskConfig
		if err := json.Unmarshal(def.Config, &cfg); err != nil {
			logger.Warn("TaskExec", def.ID, "解析备份任务 raw 日志配置失败: %v", err)
			return false
		}
		return cfg.EnableRawLog
	case string(RunKindInspection), string(RunKindBizCompare), string(RunKindCEAS):
		return false
	default:
		var cfg NormalTaskConfig
		if err := json.Unmarshal(def.Config, &cfg); err != nil {
			logger.Warn("TaskExec", def.ID, "解析普通任务 raw 日志配置失败: %v", err)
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
// L-15 修复：改用 persistenceCtx 并执行最多 3 次退避重试；若仍落库失败，明确记错且不伪造 SnapshotHub 阶段记录，
// 返回 (*TaskRunStage, false) 供调用方在内存中感知该跳过阶段，避免 DB/快照漂移或终态误判。
func (m *RuntimeManager) skipStage(runtimeCtx *defaultRuntimeContext, runID string, stagePlan *StagePlan, reason string) (*TaskRunStage, bool) {
	handler := NewErrorHandler(runID)
	now := time.Now()
	stage := &TaskRunStage{
		ID:         newStageID(),
		TaskRunID:  runID,
		StageKind:  stagePlan.Kind,
		StageName:  stagePlan.Name,
		StageOrder: stagePlan.Order,
		Status:     string(StageStatusSkipped),
		TotalUnits: 0,
		CreatedAt:  now,
		UpdatedAt:  now,
	}

	pCtx := runtimeCtx.persistenceCtx()
	backoffs := []time.Duration{0, 50 * time.Millisecond, 150 * time.Millisecond}
	var createErr error
	for _, wait := range backoffs {
		if wait > 0 {
			time.Sleep(wait)
		}
		createErr = m.repo.CreateStage(pCtx, stage)
		if createErr == nil {
			break
		}
	}
	if createErr != nil {
		handler.LogUpdateError("创建跳过 Stage 记录", createErr)
		m.emitError(runID, stage.ID, "", fmt.Sprintf("创建跳过 Stage 记录失败(%s): %v", stagePlan.Name, createErr))
		return stage, false
	}

	if m.snapshotHub != nil {
		m.snapshotHub.UpsertStage(runID, stage)
	}

	emitProjectedStageEvent(runtimeCtx, stage.ID, EventTypeStageSkipped, EventLevelWarn,
		fmt.Sprintf("Stage %s 被跳过: %s", stagePlan.Name, reason))
	return stage, true
}

// abortPlan 中止计划执行
func (m *RuntimeManager) abortPlan(runtimeCtx *defaultRuntimeContext, runID, reason string) {
	m.abortPlanWithRemainingStages(runtimeCtx, runID, reason, nil, 0)
}

// abortPlanWithRemainingStages 中止计划执行，并将尚未执行的剩余阶段标记为 skipped (0%)，
// 使 DB、SnapshotHub 与前端进度在多阶段中止时保持一致（L-18）。
func (m *RuntimeManager) abortPlanWithRemainingStages(runtimeCtx *defaultRuntimeContext, runID, reason string, remainingStages []StagePlan, plannedStages int) {
	handler := NewErrorHandler(runID)
	m.reconcileNonTerminalOnAbortOrPanic(runtimeCtx, handler, runID, reason)
	for i := range remainingStages {
		rem := remainingStages[i]
		m.skipStage(runtimeCtx, runID, &rem, reason)
	}
	finishRunWithStatusWithPlannedStages(handler, runtimeCtx, string(RunStatusAborted), plannedStages, "写入运行中止状态")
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
		logger.Error("TaskExec", runID, "创建 Stage 记录失败: stageKind=%s, name=%s, err=%v", stagePlan.Kind, stagePlan.Name, err)
		return fmt.Errorf("创建Stage记录失败: %w", err)
	}
	if m.snapshotHub != nil {
		m.snapshotHub.UpsertStage(runID, stage)
	}

	logger.Info("TaskExec", runID, "Stage 开始: stage=%s, kind=%s, name=%s, index=%d/%d, units=%d",
		stage.ID, stagePlan.Kind, stagePlan.Name, index+1, total, len(stagePlan.Units))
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
		logger.Error("TaskExec", runID, "物化 Stage Unit 失败: stage=%s, kind=%s, err=%v", stage.ID, stagePlan.Kind, err)
		m.reconcileFailedStageUnits(runtimeCtx, handler, stage.ID, fmt.Sprintf("创建Stage Unit记录失败: %v", err))
		return fmt.Errorf("创建Stage Unit记录失败: %w", err)
	}

	// 查找执行器
	executor, ok := m.executorReg.Get(stagePlan.Kind)
	if !ok {
		logger.Error("TaskExec", runID, "未找到 Stage 执行器: stage=%s, kind=%s", stage.ID, stagePlan.Kind)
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

	logger.Info("TaskExec", runID, "Stage 完成: stage=%s, kind=%s, name=%s, elapsed=%s",
		stage.ID, stagePlan.Kind, stagePlan.Name, time.Since(startedAt).Round(time.Millisecond))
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
	materializedDeviceUnits := make([]*TaskRunUnit, 0, len(stagePlan.Units))
	defer func() {
		if len(materializedDeviceUnits) > 0 {
			m.registerMaterializedStageUnits(runID, materializedDeviceUnits)
		}
	}()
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
			UnitLabel:      unitPlan.Label,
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
		if runtimeUnit.TargetType == "device_ip" {
			materializedDeviceUnits = append(materializedDeviceUnits, runtimeUnit)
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
	logger.Error("TaskExec", runID, "Stage 执行失败: stage=%s, err=%v", stageID, err)
	m.emitError(runID, stageID, "", fmt.Sprintf("Stage执行失败: %v", err))
}

// calculateFinalStatus 计算最终状态
func (m *RuntimeManager) calculateFinalStatus(runtimeCtx *defaultRuntimeContext, runID string) string {
	return m.calculateFinalStatusWithExtras(runtimeCtx, runID, nil)
}

// calculateFinalStatusWithExtras 计算最终状态（L-16 修复：读库失败重试 3 次，再回退 SnapshotHub 阶段状态，
// 仅在 DB 与快照均无有效阶段时才兜底返回 failed 并记录明确错误事件）。
func (m *RuntimeManager) calculateFinalStatusWithExtras(runtimeCtx *defaultRuntimeContext, runID string, extraStages []TaskRunStage) string {
	pCtx := runtimeCtx.persistenceCtx()
	backoffs := []time.Duration{0, 50 * time.Millisecond, 150 * time.Millisecond, 300 * time.Millisecond}
	var (
		stages []TaskRunStage
		err    error
	)
	for _, wait := range backoffs {
		if wait > 0 {
			time.Sleep(wait)
		}
		stages, err = m.repo.GetStagesByRun(pCtx, runID)
		if err == nil {
			break
		}
	}
	if err == nil {
		stages = mergeUniqueStages(stages, extraStages)
		return projectRunFinalStatus(stages)
	}

	logger.Warn("TaskExec", runID, "calculateFinalStatus 重试读库仍失败，尝试回退 SnapshotHub: err=%v", err)
	if m.snapshotHub != nil {
		if snap, ok := m.snapshotHub.Get(runID); ok && snap != nil && len(snap.Stages) > 0 {
			fallbackStages := make([]TaskRunStage, 0, len(snap.Stages)+len(extraStages))
			for _, st := range snap.Stages {
				fallbackStages = append(fallbackStages, TaskRunStage{
					ID:             st.ID,
					TaskRunID:      runID,
					StageKind:      st.Kind,
					StageName:      st.Name,
					StageOrder:     st.Order,
					Status:         st.Status,
					Progress:       st.Progress,
					TotalUnits:     st.TotalUnits,
					CompletedUnits: st.CompletedUnits,
					SuccessUnits:   st.SuccessUnits,
					FailedUnits:    st.FailedUnits,
					CancelledUnits: st.CancelledUnits,
					PartialUnits:   st.PartialUnits,
				})
			}
			fallbackStages = mergeUniqueStages(fallbackStages, extraStages)
			logger.Warn("TaskExec", runID, "calculateFinalStatus 已使用 SnapshotHub 回退计算终态: stages=%d", len(fallbackStages))
			return projectRunFinalStatus(fallbackStages)
		}
	}

	m.emitError(runID, "", "", fmt.Sprintf("计算任务最终状态失败（DB 与快照均不可用）: %v", err))
	return string(RunStatusFailed)
}

func mergeUniqueStages(base []TaskRunStage, extras []TaskRunStage) []TaskRunStage {
	if len(extras) == 0 {
		return base
	}
	seenID := make(map[string]struct{}, len(base))
	for _, st := range base {
		if st.ID != "" {
			seenID[st.ID] = struct{}{}
		}
	}
	merged := make([]TaskRunStage, 0, len(base)+len(extras))
	merged = append(merged, base...)
	for _, ex := range extras {
		if ex.ID != "" {
			if _, ok := seenID[ex.ID]; ok {
				continue
			}
			seenID[ex.ID] = struct{}{}
		}
		merged = append(merged, ex)
	}
	return merged
}

// finishRunWithStatus 写入 Run 终态。
func finishRunWithStatus(handler *ErrorHandler, runtimeCtx *defaultRuntimeContext, status string, operation string) {
	finishRunWithStatusWithPlannedStages(handler, runtimeCtx, status, 0, operation)
}

// finishRunWithStatusWithPlannedStages 写入 Run 终态，支持传入计划总阶段数作为非成功终态进度的分母下限。
// L-18 修复：仅在 completed/partial 时将进度置 100；对 cancelled/failed/aborted 基于最新 Stage 列表与计划总阶段数计算真实进度，
// 若读库失败则不覆盖已有进度字段，避免 0 执行的失败/取消/中止任务被误报为 100%。
func finishRunWithStatusWithPlannedStages(handler *ErrorHandler, runtimeCtx *defaultRuntimeContext, status string, plannedStages int, operation string) {
	now := time.Now()
	patch := &RunPatch{
		Status:     &status,
		FinishedAt: &now,
	}

	if status == string(RunStatusCompleted) || status == string(RunStatusPartial) {
		progress := 100
		patch.Progress = &progress
	} else if runtimeCtx != nil && runtimeCtx.repo != nil {
		stages, err := runtimeCtx.repo.GetStagesByRun(runtimeCtx.persistenceCtx(), runtimeCtx.runID)
		if err == nil {
			progress := projectRunProgressFromStagesWithTotal(stages, plannedStages)
			patch.Progress = &progress
		} else {
			handler.LogUpdateError("写入非成功终态前读取 Stage 计算真实进度", err)
		}
	}

	handler.UpdateRunBestEffort(runtimeCtx, patch, operation)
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
