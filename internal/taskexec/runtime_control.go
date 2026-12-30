package taskexec

import (
	"context"
	"fmt"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/report"
)

func (c *defaultRuntimeContext) applyRunPatchToSnapshot(patch *RunPatch) bool {
	if c.snapshotHub == nil || patch == nil {
		return false
	}
	found, changed := c.snapshotHub.ApplyRunPatchStatus(c.runID, patch)
	if found {
		if changed {
			logger.Verbose("TaskExec", c.runID, "增量更新 Run 快照成功: status=%t currentStage=%t progress=%t started=%t finished=%t",
				patch.Status != nil, patch.CurrentStage != nil, patch.Progress != nil, patch.StartedAt != nil, patch.FinishedAt != nil)
		}
		return true
	}
	logger.Verbose("TaskExec", c.runID, "增量更新 Run 快照未命中，执行快照重建")
	return false
}

func (c *defaultRuntimeContext) applyStagePatchToSnapshot(stageID string, patch *StagePatch) bool {
	if c.snapshotHub == nil || patch == nil {
		return false
	}
	found, changed := c.snapshotHub.ApplyStagePatchStatus(c.runID, stageID, patch)
	if found {
		if changed {
			logger.Verbose("TaskExec", c.runID, "增量更新 Stage 快照成功: stage=%s, status=%t progress=%t completed=%t success=%t failed=%t cancelled=%t",
				stageID, patch.Status != nil, patch.Progress != nil, patch.CompletedUnits != nil, patch.SuccessUnits != nil, patch.FailedUnits != nil, patch.CancelledUnits != nil)
		}
		return true
	}
	logger.Verbose("TaskExec", c.runID, "增量更新 Stage 快照未命中，执行快照重建: stage=%s", stageID)
	return false
}

func (c *defaultRuntimeContext) applyUnitPatchToSnapshot(unitID string, patch *UnitPatch) bool {
	if c.snapshotHub == nil || patch == nil {
		return false
	}
	found, changed := c.snapshotHub.ApplyUnitPatchStatus(c.runID, unitID, patch)
	if found {
		if changed {
			logger.Verbose("TaskExec", c.runID, "增量更新 Unit 快照成功: unit=%s, status=%t doneSteps=%t err=%t started=%t finished=%t",
				unitID, patch.Status != nil, patch.DoneSteps != nil, patch.ErrorMessage != nil, patch.StartedAt != nil, patch.FinishedAt != nil)
		}
		return true
	}
	logger.Verbose("TaskExec", c.runID, "增量更新 Unit 快照未命中，执行快照重建: unit=%s", unitID)
	return false
}

// refreshSnapshot 刷新快照
func (c *defaultRuntimeContext) refreshSnapshot() {
	pCtx := c.persistenceCtx()
	run, err := c.repo.GetRun(pCtx, c.runID)
	if err != nil {
		logger.Warn("TaskExec", c.runID, "refreshSnapshot: GetRun 失败: err=%v", err)
		return
	}
	if run == nil {
		logger.Warn("TaskExec", c.runID, "refreshSnapshot: run 不存在")
		return
	}

	stages, err := c.repo.GetStagesByRun(pCtx, c.runID)
	if err != nil {
		logger.Warn("TaskExec", c.runID, "refreshSnapshot: GetStagesByRun 失败: err=%v", err)
	}

	units, err := c.repo.GetUnitsByRun(pCtx, c.runID)
	if err != nil {
		logger.Warn("TaskExec", c.runID, "refreshSnapshot: GetUnitsByRun 失败: err=%v", err)
	}

	events, err := c.repo.GetEventsByRun(pCtx, c.runID, 50)
	if err != nil {
		logger.Warn("TaskExec", c.runID, "refreshSnapshot: GetEventsByRun 失败: err=%v", err)
	}

	builder := NewSnapshotBuilder()
	snapshot := builder.Build(run, stages, units, events)
	enrichSnapshotWithStore(c.logStore, snapshot)
	c.snapshotHub.Update(run.ID, snapshot)
	logger.Verbose("TaskExec", c.runID, "通过仓库重建快照: stages=%d, units=%d, events=%d", len(stages), len(units), len(events))
}

// GetSnapshot 获取指定运行的快照
// L-11 修复：内存缓存未命中（例如终态过期被淘汰或应用重启后查看历史 deep link）时，自动回源 DB 重建只读快照。
func (m *RuntimeManager) GetSnapshot(runID string) (*ExecutionSnapshot, error) {
	if m.snapshotHub == nil {
		return nil, fmt.Errorf("snapshot hub not initialized")
	}
	snapshot, ok := m.snapshotHub.Get(runID)
	if ok && snapshot != nil {
		m.enrichSnapshotWithLogs(runID, snapshot)
		return snapshot, nil
	}
	fallback, err := m.loadSnapshotFromRepo(runID)
	if err != nil {
		logger.Warn("TaskExec", runID, "GetSnapshot 内存未命中且回源 DB 失败: %v", err)
		return nil, fmt.Errorf("snapshot not found: %s", runID)
	}
	m.enrichSnapshotWithLogs(runID, fallback)
	return fallback, nil
}

func (m *RuntimeManager) loadSnapshotFromRepo(runID string) (*ExecutionSnapshot, error) {
	if m.repo == nil || runID == "" {
		return nil, fmt.Errorf("repository unavailable")
	}
	ctx := context.Background()
	run, err := m.repo.GetRun(ctx, runID)
	if err != nil || run == nil {
		return nil, fmt.Errorf("run not found: %w", err)
	}
	// 仅对已进入终态的运行记录执行 DB 回源重建（用于缓存 TTL/LRU 淘汰后或重启后的历史详情查询）；
	// 非终态运行若不在 SnapshotHub 内存中，保持返回 snapshot not found 契约。
	if !RunStatus(run.Status).IsTerminal() {
		return nil, fmt.Errorf("run %s is not terminal and absent from snapshot hub", runID)
	}
	stages, err := m.repo.GetStagesByRun(ctx, runID)
	if err != nil {
		logger.Warn("TaskExec", runID, "loadSnapshotFromRepo: 读取 stages 失败: %v", err)
	}
	units, err := m.repo.GetUnitsByRun(ctx, runID)
	if err != nil {
		logger.Warn("TaskExec", runID, "loadSnapshotFromRepo: 读取 units 失败: %v", err)
	}
	events, err := m.repo.GetEventsByRun(ctx, runID, 50)
	if err != nil {
		logger.Warn("TaskExec", runID, "loadSnapshotFromRepo: 读取 events 失败: %v", err)
	}
	return NewSnapshotBuilder().Build(run, stages, units, events), nil
}

// GetSnapshotDelta 获取指定运行的快照增量。
func (m *RuntimeManager) GetSnapshotDelta(runID string) (*SnapshotDelta, error) {
	if m.snapshotHub == nil {
		return nil, fmt.Errorf("snapshot hub not initialized")
	}
	if delta, ok := m.snapshotHub.BuildDelta(runID); ok && delta != nil {
		if delta.Snapshot != nil {
			m.enrichSnapshotWithLogs(runID, delta.Snapshot)
		} else {
			m.enrichDeltaUnitOpsWithLogs(runID, delta)
		}
		return delta, nil
	}
	return nil, fmt.Errorf("snapshot delta not found: %s", runID)
}

// ListRunningSnapshots 列出运行中的任务快照
// L-01 修复：先在短读锁内拷贝 runID 与 logStore 引用，锁外再获取并富化快照，
// 消除 RLock 嵌套调用 enrichSnapshotWithLogs 再次 RLock 与写锁相遇时的永久死锁。
func (m *RuntimeManager) ListRunningSnapshots() []*ExecutionSnapshot {
	if m.snapshotHub == nil {
		return []*ExecutionSnapshot{}
	}
	type runningRef struct {
		runID string
		store *report.ExecutionLogStore
	}
	m.mu.RLock()
	refs := make([]runningRef, 0, len(m.runningRuns))
	for runID := range m.runningRuns {
		refs = append(refs, runningRef{
			runID: runID,
			store: m.logStores[runID],
		})
	}
	m.mu.RUnlock()

	result := make([]*ExecutionSnapshot, 0, len(refs))
	for _, ref := range refs {
		snapshot, ok := m.snapshotHub.Get(ref.runID)
		if !ok || snapshot == nil {
			continue
		}
		enrichSnapshotWithStore(ref.store, snapshot)
		result = append(result, snapshot)
	}
	return result
}

func (m *RuntimeManager) persistFinalSnapshotLogs(runID string, store *report.ExecutionLogStore) {
	if m.snapshotHub == nil || store == nil {
		return
	}
	snapshot, ok := m.snapshotHub.Get(runID)
	if !ok || snapshot == nil {
		return
	}
	enrichSnapshotWithStore(store, snapshot)
	m.snapshotHub.Update(runID, snapshot)
}

func (m *RuntimeManager) enrichSnapshotWithLogs(runID string, snapshot *ExecutionSnapshot) {
	if snapshot == nil {
		return
	}

	m.mu.RLock()
	store := m.logStores[runID]
	m.mu.RUnlock()
	enrichSnapshotWithStore(store, snapshot)
}

func (m *RuntimeManager) enrichDeltaUnitOpsWithLogs(runID string, delta *SnapshotDelta) {
	if delta == nil || len(delta.Ops) == 0 {
		return
	}

	m.mu.RLock()
	store := m.logStores[runID]
	m.mu.RUnlock()
	if store == nil {
		return
	}

	maxLogs := resolveMaxLogsPerDevice()
	for idx := range delta.Ops {
		op := &delta.Ops[idx]
		if op == nil || op.Type != SnapshotDeltaOpUnitUpsert || op.Unit == nil {
			continue
		}
		unit := op.Unit
		if unit.TargetType != "device_ip" || unit.TargetKey == "" {
			continue
		}

		logs, logCount := storeLogsForUnit(store, unit.TargetKey, maxLogs)
		paths := store.GetDeviceLogPaths(unit.TargetKey)
		if logCount > 0 {
			unit.Logs = logs
			unit.LogCount = logCount
			unit.Truncated = logCount > len(logs)
		}
		if paths.SummaryPath != "" {
			unit.SummaryLogPath = paths.SummaryPath
		}
		if paths.DetailPath != "" {
			unit.DetailLogPath = paths.DetailPath
		}
		if paths.RawPath != "" {
			unit.RawLogPath = paths.RawPath
		}
		if paths.JournalPath != "" {
			unit.JournalLogPath = paths.JournalPath
		}
	}
}

func enrichSnapshotWithStore(store *report.ExecutionLogStore, snapshot *ExecutionSnapshot) {
	if store == nil || snapshot == nil {
		return
	}

	maxLogs := resolveMaxLogsPerDevice()

	for idx := range snapshot.Units {
		unit := &snapshot.Units[idx]
		if unit.TargetType != "device_ip" || unit.TargetKey == "" {
			continue
		}

		logs, logCount := storeLogsForUnit(store, unit.TargetKey, maxLogs)
		paths := store.GetDeviceLogPaths(unit.TargetKey)

		// 若 store 已在并发 finalize 中被关闭，保留快照上原有的日志摘要与路径，避免覆盖为空。
		if logCount > 0 {
			unit.Logs = logs
			unit.LogCount = logCount
			unit.Truncated = logCount > len(logs)
		}
		if paths.SummaryPath != "" {
			unit.SummaryLogPath = paths.SummaryPath
		}
		if paths.DetailPath != "" {
			unit.DetailLogPath = paths.DetailPath
		}
		if paths.RawPath != "" {
			unit.RawLogPath = paths.RawPath
		}
		if paths.JournalPath != "" {
			unit.JournalLogPath = paths.JournalPath
		}

		if logCount > 0 {
			logger.Verbose("TaskExecLog", unit.TargetKey, "快照附加日志: run=%s, lines=%d, tail=%d, summary=%t, detail=%t, raw=%t, journal=%t",
				snapshot.RunID, logCount, len(logs), unit.SummaryLogPath != "", unit.DetailLogPath != "", unit.RawLogPath != "", unit.JournalLogPath != "")
		}
	}
}

func resolveMaxLogsPerDevice() int {
	maxLogs := 30
	if manager := config.GetRuntimeManagerIfInitialized(); manager != nil {
		if configured := manager.GetMaxLogsPerDevice(); configured > 0 {
			maxLogs = configured
		}
	}
	return maxLogs
}

func storeLogsForUnit(store *report.ExecutionLogStore, unitKey string, maxLogs int) ([]string, int) {
	if store == nil || unitKey == "" || maxLogs <= 0 {
		return nil, 0
	}

	summaryCount := store.GetSummaryLogCount(unitKey)
	if summaryCount > 0 {
		logs, err := store.GetSummaryLastLogs(unitKey, maxLogs)
		if err != nil {
			logger.Warn("TaskExecLog", unitKey, "读取摘要日志尾部失败: %v", err)
			return nil, summaryCount
		}
		logger.Verbose("TaskExecLog", unitKey, "任务执行大屏使用 summary.log 尾部: lines=%d, tail=%d", summaryCount, len(logs))
		return logs, summaryCount
	}

	return nil, 0
}

// handleCancellation 处理取消
func (m *RuntimeManager) handleCancellation(runtimeCtx *defaultRuntimeContext, runID string) {
	m.handleCancellationWithPlannedStages(runtimeCtx, runID, 0)
}

// handleCancellationWithPlannedStages 处理取消，先收敛各 Stage/Unit 的取消态与真实完成进度，
// 再结合计划总阶段数写入 Run 终态进度（L-18：防止多阶段任务在阶段间隙取消时误报 100%）。
func (m *RuntimeManager) handleCancellationWithPlannedStages(runtimeCtx *defaultRuntimeContext, runID string, plannedStages int) {
	handler := NewErrorHandler(runID)
	pCtx := runtimeCtx.persistenceCtx()

	stages, err := m.repo.GetStagesByRun(pCtx, runID)
	if err != nil {
		handler.LogUpdateError("取消时读取 Stage 列表", err)
	} else {
		m.projectCancellationToStages(runtimeCtx, handler, stages)
	}

	finishRunWithStatusWithPlannedStages(handler, runtimeCtx, string(RunStatusCancelled), plannedStages, "写入运行取消状态")
	m.emitTerminalSnapshot(runtimeCtx, string(RunStatusCancelled))
	emitProjectedRunEvent(runtimeCtx, EventTypeRunFinished, EventLevelWarn, "任务已取消")
}

// CancelRun 取消运行
func (m *RuntimeManager) CancelRun(runID string) error {
	m.mu.RLock()
	runtimeCtx, ok := m.runningRuns[runID]
	m.mu.RUnlock()

	if ok {
		runtimeCtx.cancel()
		logger.Info("TaskExec", runID, "取消运行实例")
		return nil
	}

	run, err := m.repo.GetRun(context.Background(), runID)
	if err != nil {
		logger.Warn("TaskExec", runID, "CancelRun 读取运行记录失败: %v", err)
		return fmt.Errorf("运行实例不存在: %s", runID)
	}
	if RunStatus(run.Status).IsTerminal() {
		return nil
	}

	logger.Warn("TaskExec", runID, "运行实例不在内存中，执行补偿取消: status=%s", run.Status)
	now := time.Now()
	if updateErr := applyCompensationCancellation(m.repo, runID, now); updateErr != nil {
		return fmt.Errorf("补偿取消运行失败: %w", updateErr)
	}
	if m.snapshotHub != nil {
		if snap, ok := m.snapshotHub.Get(runID); ok && snap != nil {
			status := string(RunStatusCancelled)
			m.snapshotHub.ApplyRunPatch(runID, &RunPatch{
				Status:     &status,
				FinishedAt: &now,
			})
			logger.Verbose("TaskExec", runID, "补偿取消后已刷新快照缓存")
		}
	}

	m.emitError(runID, "", "", "运行实例不在内存中，已执行补偿取消")
	return nil
}

// emitError 发射错误事件
func (m *RuntimeManager) emitError(runID, stageID, unitID, message string) {
	event := NewTaskEvent(runID, EventTypeError, message)
	if stageID != "" {
		event.WithStage(stageID)
	}
	if unitID != "" {
		event.WithUnit(unitID)
	}
	if err := m.eventBus.EmitSync(event); err != nil {
		logger.Warn("TaskExec", runID, "发射错误事件失败: %v", err)
	}
}

func (m *RuntimeManager) projectCancellationToStages(runtimeCtx *defaultRuntimeContext, handler *ErrorHandler, stages []TaskRunStage) {
	pCtx := runtimeCtx.persistenceCtx()
	for _, stage := range stages {
		status := StageStatus(stage.Status)
		// L-04 修复：即使 Stage 已被提前标记为 cancelled，仍需检查其下是否存在残留的非终态 Unit，
		// 避免 executeStage 提前写 cancelled 短路后续 Unit 收敛。
		if status.IsTerminal() && status != StageStatusCancelled {
			continue
		}
		units, unitErr := m.repo.GetUnitsByStage(pCtx, stage.ID)
		if unitErr != nil {
			handler.LogUpdateError(fmt.Sprintf("取消时读取 Stage[%s] Unit 列表", stage.ID), unitErr)
			continue
		}
		if status == StageStatusCancelled && !hasNonTerminalUnits(units) {
			continue
		}
		m.projectCancellationToUnits(runtimeCtx, handler, units)
		applyProjectedStageCompletionWithTotal(handler, runtimeCtx, stage.ID, units, stage.TotalUnits, true, time.Now(), fmt.Sprintf("取消时汇总 Stage[%s]", stage.ID))
	}
}

// reconcileCancelledStage 在单个 Stage 取消（含物化 Unit 中途取消）时，
// 先收敛该 Stage 下全部非终态 Unit 为 cancelled，再一次性汇总 Stage 统计与终态。
func (m *RuntimeManager) reconcileCancelledStage(runtimeCtx *defaultRuntimeContext, handler *ErrorHandler, stageID string) {
	pCtx := runtimeCtx.persistenceCtx()
	plannedTotal := 0
	if stage, sErr := m.repo.GetStage(pCtx, stageID); sErr != nil {
		logger.Warn("TaskExec", runtimeCtx.runID, "reconcileCancelledStage 读取 Stage 失败: stage=%s, err=%v", stageID, sErr)
	} else if stage != nil {
		plannedTotal = stage.TotalUnits
	}
	units, err := m.repo.GetUnitsByStage(pCtx, stageID)
	if err != nil {
		handler.LogUpdateError(fmt.Sprintf("取消收敛读取 Stage[%s] Unit 列表", stageID), err)
		finishStageWithStatus(handler, runtimeCtx, stageID, string(StageStatusCancelled), "Stage 取消后写入取消状态")
		return
	}
	m.projectCancellationToUnits(runtimeCtx, handler, units)
	applyProjectedStageCompletionWithTotal(handler, runtimeCtx, stageID, units, plannedTotal, true, time.Now(), fmt.Sprintf("取消时汇总 Stage[%s]", stageID))
}

// reconcileFailedStageUnits 在物化失败、执行器缺失、同步 Stage panic 或阶段异常终止时，
// 收敛尚未终态的 Unit 为 failed，并强制将 Stage 终态写入 failed（避免 0 Unit 或全 unsupported 时被误算为 completed）。
func (m *RuntimeManager) reconcileFailedStageUnits(runtimeCtx *defaultRuntimeContext, handler *ErrorHandler, stageID, reason string) {
	pCtx := runtimeCtx.persistenceCtx()
	plannedTotal := 0
	if stage, sErr := m.repo.GetStage(pCtx, stageID); sErr != nil {
		logger.Warn("TaskExec", runtimeCtx.runID, "reconcileFailedStageUnits 读取 Stage 失败: stage=%s, err=%v", stageID, sErr)
	} else if stage != nil {
		plannedTotal = stage.TotalUnits
	}
	units, err := m.repo.GetUnitsByStage(pCtx, stageID)
	if err != nil {
		handler.LogUpdateError(fmt.Sprintf("异常收敛读取 Stage[%s] Unit 列表", stageID), err)
		finishStageWithStatus(handler, runtimeCtx, stageID, string(StageStatusFailed), "Stage 异常后写入失败状态")
		return
	}
	now := time.Now()
	failedStatus := string(UnitStatusFailed)
	priorSucceeded := 0
	for idx := range units {
		unit := &units[idx]
		if UnitStatus(unit.Status).IsTerminal() {
			switch UnitStatus(unit.Status) {
			case UnitStatusCompleted, UnitStatusPartial, UnitStatusUnsupported:
				priorSucceeded++
			}
			continue
		}
		handler.UpdateUnitBestEffort(runtimeCtx, unit.ID, &UnitPatch{
			Status:       &failedStatus,
			ErrorMessage: &reason,
			FinishedAt:   &now,
		}, "异常收敛标记 Unit 失败")
		unit.Status = failedStatus
		unit.ErrorMessage = reason
		unit.FinishedAt = &now
	}
	projection := projectStageCompletionWithTotal(units, plannedTotal, false)
	denominator := len(units)
	if plannedTotal > denominator {
		denominator = plannedTotal
	}
	// 仅将异常兜底前已实际执行成功的单元计入失败阶段完成度，避免全量失败或未启动即崩溃的 Stage 进度跳变为 100%（L-18）
	realProgress := 0
	if denominator > 0 {
		realProgress = priorSucceeded * 100 / denominator
	}
	stageFailed := string(StageStatusFailed)
	handler.UpdateStageBestEffort(runtimeCtx, stageID, &StagePatch{
		Status:         &stageFailed,
		Progress:       &realProgress,
		CompletedUnits: &projection.CompletedUnits,
		SuccessUnits:   &projection.SuccessUnits,
		FailedUnits:    &projection.FailedUnits,
		CancelledUnits: &projection.CancelledUnits,
		PartialUnits:   &projection.PartialUnits,
		FinishedAt:     &now,
	}, fmt.Sprintf("异常收敛汇总 Stage[%s]", stageID))
}

// reconcileNonTerminalOnAbortOrPanic 在 Run 中止或顶层 panic 兜底时，收敛所有尚未进入终态的 Stage/Unit。
func (m *RuntimeManager) reconcileNonTerminalOnAbortOrPanic(runtimeCtx *defaultRuntimeContext, handler *ErrorHandler, runID, reason string) {
	pCtx := runtimeCtx.persistenceCtx()
	stages, err := m.repo.GetStagesByRun(pCtx, runID)
	if err != nil {
		handler.LogUpdateError("兜底收敛读取 Stage 列表", err)
		return
	}
	for _, stage := range stages {
		status := StageStatus(stage.Status)
		if status.IsTerminal() && status != StageStatusFailed {
			continue
		}
		if status == StageStatusFailed {
			units, uErr := m.repo.GetUnitsByStage(pCtx, stage.ID)
			if uErr != nil {
				logger.Warn("TaskExec", runID, "reconcileNonTerminalOnAbortOrPanic 读取 Stage Unit 失败: stage=%s, err=%v", stage.ID, uErr)
				continue
			}
			if !hasNonTerminalUnits(units) {
				continue
			}
		}
		m.reconcileFailedStageUnits(runtimeCtx, handler, stage.ID, reason)
	}
}

func hasNonTerminalUnits(units []TaskRunUnit) bool {
	for _, u := range units {
		if !UnitStatus(u.Status).IsTerminal() {
			return true
		}
	}
	return false
}

func (m *RuntimeManager) projectCancellationToUnits(runtimeCtx *defaultRuntimeContext, handler *ErrorHandler, units []TaskRunUnit) {
	for idx := range units {
		unit := &units[idx]
		unitStatus := UnitStatus(unit.Status)
		if unitStatus.IsTerminal() {
			continue
		}
		reason := "run cancelled"
		handler.MarkUnitCancelled(runtimeCtx, unit.ID, unit.TargetKey, reason, &unit.DoneSteps)
		unit.Status = string(UnitStatusCancelled)
		unit.ErrorMessage = reason
		finishedAt := time.Now()
		unit.FinishedAt = &finishedAt
	}
}

// emitTerminalSnapshot 终态时发送全量快照，确保前端状态一致性
func (m *RuntimeManager) emitTerminalSnapshot(runtimeCtx *defaultRuntimeContext, finalStatus string) {
	if m.snapshotHub == nil {
		return
	}

	// L-13 修复：重建终态快照前先排空事件总线异步缓冲并刷盘事件投影器，确保所有事件完整落库且不乱序
	m.flushEventPipeline(3 * time.Second)

	// 刷新快照以确保包含最新状态（Update 会设置 forceFullSync=true 并保证 LastRunSeq 单调递增）
	runtimeCtx.refreshSnapshot()

	// L-14 修复：此处使用只读 Get 获取全量快照，绝不提前调用 BuildDelta 清掉 forceFullSync[runID]，
	// 保留 forceFullSync 供紧随其后的 EventBridge.handleEvent -> BuildDelta 向前端完整下发终态快照。
	snapshot, exists := m.snapshotHub.Get(runtimeCtx.runID)
	if !exists || snapshot == nil {
		logger.Warn("TaskExec", runtimeCtx.runID, "终态时获取全量快照失败")
		return
	}

	// 发送包含全量快照的事件
	event := NewTaskEvent(runtimeCtx.runID, EventTypeRunProgress, fmt.Sprintf("任务终态快照: %s", finalStatus)).
		WithLevel(EventLevelInfo).
		WithPayload("snapshot", snapshot).
		WithPayload("terminal", true)
	if err := m.eventBus.EmitSync(event); err != nil {
		logger.Warn("TaskExec", runtimeCtx.runID, "发送终态全量快照超时或失败: status=%s, err=%v", finalStatus, err)
	}

	logger.Verbose("TaskExec", runtimeCtx.runID, "已发送终态全量快照: status=%s", finalStatus)
}
