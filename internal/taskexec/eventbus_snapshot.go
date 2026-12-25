package taskexec

import "sync"

// SnapshotHub 快照中心 - 维护最新快照供前端查询
type SnapshotHub struct {
	snapshots      map[string]*ExecutionSnapshot
	revisions      map[string]uint64
	pendingOps     map[string][]SnapshotDeltaOp
	pendingBaseSeq map[string]uint64
	unsubscribe    func()
	mu             sync.RWMutex
}

// NewSnapshotHub 创建快照中心
func NewSnapshotHub(eventBus *EventBus) *SnapshotHub {
	hub := &SnapshotHub{
		snapshots:      make(map[string]*ExecutionSnapshot),
		revisions:      make(map[string]uint64),
		pendingOps:     make(map[string][]SnapshotDeltaOp),
		pendingBaseSeq: make(map[string]uint64),
	}
	if eventBus != nil {
		hub.unsubscribe = eventBus.Subscribe(func(event *TaskEvent) {
			hub.AppendEvent(event)
		})
	}
	return hub
}

// Update 更新快照
func (h *SnapshotHub) Update(runID string, snapshot *ExecutionSnapshot) {
	if snapshot == nil {
		return
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	cloned := snapshot.Clone()
	h.bumpRevisionLocked(runID, cloned)
	h.resetDeltaQueueLocked(runID)
	snapshot.Revision = cloned.Revision
	snapshot.UpdatedAt = cloned.UpdatedAt
	snapshot.LastRunSeq = cloned.LastRunSeq
	h.snapshots[runID] = cloned
}

// Get 获取快照
func (h *SnapshotHub) Get(runID string) (*ExecutionSnapshot, bool) {
	h.mu.RLock()
	defer h.mu.RUnlock()
	snapshot, ok := h.snapshots[runID]
	if !ok || snapshot == nil {
		return nil, false
	}
	return snapshot.Clone(), true
}

// BuildDelta 基于当前快照构建增量消息。
// 当存在 pending ops 时只返回 patch；否则返回全量快照用于初始化。
// 当检测到终态变更时，返回全量快照以确保前端状态一致性。
func (h *SnapshotHub) BuildDelta(runID string) (*SnapshotDelta, bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	snapshot, ok := h.snapshots[runID]
	if !ok || snapshot == nil {
		return nil, false
	}
	cloned := snapshot.Clone()

	ops := h.pendingOps[runID]

	// 检测是否包含终态变更
	hasTerminalChange := false
	for _, op := range ops {
		if op.Type == SnapshotDeltaOpRunPatch && op.Status != nil {
			if RunStatus(*op.Status).IsTerminal() {
				hasTerminalChange = true
				break
			}
		}
	}

	// 终态变更或无 ops 时返回全量快照
	if len(ops) == 0 || hasTerminalChange {
		h.pendingOps[runID] = nil
		delete(h.pendingBaseSeq, runID)
		return &SnapshotDelta{
			RunID:     runID,
			BaseSeq:   0,
			Seq:       cloned.LastRunSeq,
			Revision:  cloned.Revision,
			UpdatedAt: cloned.UpdatedAt,
			Snapshot:  cloned,
		}, true
	}

	baseSeq := h.pendingBaseSeq[runID]
	opsCopy := make([]SnapshotDeltaOp, len(ops))
	copy(opsCopy, ops)
	h.pendingOps[runID] = nil
	delete(h.pendingBaseSeq, runID)

	return &SnapshotDelta{
		RunID:     runID,
		BaseSeq:   baseSeq,
		Seq:       cloned.LastRunSeq,
		Revision:  cloned.Revision,
		UpdatedAt: cloned.UpdatedAt,
		Ops:       opsCopy,
	}, true
}

// Close 关闭快照中心。
func (h *SnapshotHub) Close() {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.unsubscribe != nil {
		h.unsubscribe()
		h.unsubscribe = nil
	}
}

// ListRunning 获取所有运行中的快照
func (h *SnapshotHub) ListRunning() []*ExecutionSnapshot {
	h.mu.RLock()
	defer h.mu.RUnlock()

	result := make([]*ExecutionSnapshot, 0)
	for _, snapshot := range h.snapshots {
		if snapshot.Status == string(RunStatusRunning) {
			result = append(result, snapshot.Clone())
		}
	}
	return result
}

// Cleanup 清理已完成的快照
func (h *SnapshotHub) Cleanup() {
	h.mu.Lock()
	defer h.mu.Unlock()

	for id, snapshot := range h.snapshots {
		if RunStatus(snapshot.Status).IsTerminal() {
			delete(h.snapshots, id)
			delete(h.revisions, id)
			delete(h.pendingOps, id)
			delete(h.pendingBaseSeq, id)
		}
	}
}

func (h *SnapshotHub) EnsureRun(run *TaskRun) bool {
	if run == nil {
		return false
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	snapshot, ok := h.snapshots[run.ID]
	if !ok || snapshot == nil {
		snapshot = NewExecutionSnapshotFromRun(run)
		h.touchSnapshotLocked(run.ID, snapshot)
		h.snapshots[run.ID] = snapshot
		return true
	}

	prevStatus := snapshot.Status
	prevCurrentStage := snapshot.CurrentStage
	prevProgress := snapshot.Progress
	prevStartedAt := cloneTimePtr(snapshot.StartedAt)
	prevFinishedAt := cloneTimePtr(snapshot.FinishedAt)

	changed := applyRunModelToSnapshot(snapshot, run)
	if changed {
		baseSeq := snapshot.LastRunSeq
		h.touchSnapshotLocked(run.ID, snapshot)
		op := SnapshotDeltaOp{Type: SnapshotDeltaOpRunPatch}
		if prevStatus != snapshot.Status {
			op.Status = cloneStringPtr(snapshot.Status)
		}
		if prevCurrentStage != snapshot.CurrentStage {
			op.CurrentStage = cloneStringPtr(snapshot.CurrentStage)
		}
		if prevProgress != snapshot.Progress {
			op.Progress = cloneIntPtr(snapshot.Progress)
		}
		if !timesEqual(prevStartedAt, snapshot.StartedAt) {
			op.StartedAt = cloneTimePtr(snapshot.StartedAt)
		}
		if !timesEqual(prevFinishedAt, snapshot.FinishedAt) {
			op.FinishedAt = cloneTimePtr(snapshot.FinishedAt)
		}
		h.enqueueDeltaOpLocked(run.ID, baseSeq, op)
	}
	return changed
}

func (h *SnapshotHub) UpsertStage(runID string, stage *TaskRunStage) bool {
	if runID == "" || stage == nil {
		return false
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	snapshot := h.ensureSnapshotLocked(runID)
	stageSnapshot := NewStageSnapshotFromModel(stage)
	changed := false
	for idx := range snapshot.Stages {
		if snapshot.Stages[idx].ID != stage.ID {
			continue
		}
		if !stageSnapshotsEqual(snapshot.Stages[idx], stageSnapshot) {
			baseSeq := snapshot.LastRunSeq
			snapshot.Stages[idx] = stageSnapshot
			sortStageSnapshots(snapshot.Stages)
			h.touchSnapshotLocked(runID, snapshot)
			opStage := stageSnapshot.Clone()
			h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpStageUpsert, Stage: &opStage})
			changed = true
		}
		return changed
	}

	baseSeq := snapshot.LastRunSeq
	snapshot.Stages = append(snapshot.Stages, stageSnapshot)
	sortStageSnapshots(snapshot.Stages)
	h.touchSnapshotLocked(runID, snapshot)
	opStage := stageSnapshot.Clone()
	h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpStageUpsert, Stage: &opStage})
	return true
}

func (h *SnapshotHub) UpsertUnit(runID string, unit *TaskRunUnit) bool {
	if runID == "" || unit == nil {
		return false
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	snapshot := h.ensureSnapshotLocked(runID)
	unitSnapshot := NewUnitSnapshotFromModel(unit)
	for idx := range snapshot.Units {
		if snapshot.Units[idx].ID != unit.ID {
			continue
		}
		preserveProjectedUnitFields(&unitSnapshot, snapshot.Units[idx])
		if unitSnapshotsEqual(snapshot.Units[idx], unitSnapshot) {
			return false
		}
		baseSeq := snapshot.LastRunSeq
		snapshot.Units[idx] = unitSnapshot
		h.touchSnapshotLocked(runID, snapshot)
		opUnit := unitSnapshot.Clone()
		h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpUnitUpsert, Unit: &opUnit})
		return true
	}

	baseSeq := snapshot.LastRunSeq
	snapshot.Units = append(snapshot.Units, unitSnapshot)
	h.touchSnapshotLocked(runID, snapshot)
	opUnit := unitSnapshot.Clone()
	h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpUnitUpsert, Unit: &opUnit})
	return true
}

func (h *SnapshotHub) ApplyRunPatch(runID string, patch *RunPatch) bool {
	_, changed := h.ApplyRunPatchStatus(runID, patch)
	return changed
}

// ApplyRunPatchStatus 返回 (found, changed)，区分"快照缺失"与"字段值未变化"。
func (h *SnapshotHub) ApplyRunPatchStatus(runID string, patch *RunPatch) (bool, bool) {
	if runID == "" || patch == nil {
		return false, false
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	snapshot, ok := h.snapshots[runID]
	if !ok || snapshot == nil {
		return false, false
	}

	changed := false
	op := SnapshotDeltaOp{Type: SnapshotDeltaOpRunPatch}
	if patch.Status != nil && snapshot.Status != *patch.Status {
		snapshot.Status = *patch.Status
		op.Status = cloneStringPtr(snapshot.Status)
		changed = true
	}
	if patch.CurrentStage != nil && snapshot.CurrentStage != *patch.CurrentStage {
		snapshot.CurrentStage = *patch.CurrentStage
		op.CurrentStage = cloneStringPtr(snapshot.CurrentStage)
		changed = true
	}
	if patch.Progress != nil && snapshot.Progress != *patch.Progress {
		snapshot.Progress = *patch.Progress
		op.Progress = cloneIntPtr(snapshot.Progress)
		changed = true
	}
	if patch.StartedAt != nil && !timesEqual(snapshot.StartedAt, patch.StartedAt) {
		snapshot.StartedAt = cloneTimePtr(patch.StartedAt)
		op.StartedAt = cloneTimePtr(snapshot.StartedAt)
		changed = true
	}
	if patch.FinishedAt != nil && !timesEqual(snapshot.FinishedAt, patch.FinishedAt) {
		snapshot.FinishedAt = cloneTimePtr(patch.FinishedAt)
		op.FinishedAt = cloneTimePtr(snapshot.FinishedAt)
		changed = true
	}
	// 运行指标（方案 §10.2）：与状态同步推送，保证前端执行详情可实时展示
	if patch.MetricsJSON != nil && snapshot.MetricsJSON != *patch.MetricsJSON {
		snapshot.MetricsJSON = *patch.MetricsJSON
		op.MetricsJSON = cloneStringPtr(snapshot.MetricsJSON)
		changed = true
	}
	if changed {
		baseSeq := snapshot.LastRunSeq
		h.touchSnapshotLocked(runID, snapshot)
		h.enqueueDeltaOpLocked(runID, baseSeq, op)
	}
	return true, changed
}

func (h *SnapshotHub) ApplyStagePatch(runID, stageID string, patch *StagePatch) bool {
	_, changed := h.ApplyStagePatchStatus(runID, stageID, patch)
	return changed
}

// ApplyStagePatchStatus 返回 (found, changed)，区分"Stage 快照缺失"与"字段值未变化"。
func (h *SnapshotHub) ApplyStagePatchStatus(runID, stageID string, patch *StagePatch) (bool, bool) {
	if runID == "" || stageID == "" || patch == nil {
		return false, false
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	snapshot, ok := h.snapshots[runID]
	if !ok || snapshot == nil {
		return false, false
	}

	for idx := range snapshot.Stages {
		stage := &snapshot.Stages[idx]
		if stage.ID != stageID {
			continue
		}

		changed := false
		if patch.Status != nil && stage.Status != *patch.Status {
			stage.Status = *patch.Status
			changed = true
		}
		if patch.Progress != nil && stage.Progress != *patch.Progress {
			stage.Progress = *patch.Progress
			changed = true
		}
		if patch.CompletedUnits != nil && stage.CompletedUnits != *patch.CompletedUnits {
			stage.CompletedUnits = *patch.CompletedUnits
			changed = true
		}
		if patch.SuccessUnits != nil && stage.SuccessUnits != *patch.SuccessUnits {
			stage.SuccessUnits = *patch.SuccessUnits
			changed = true
		}
		if patch.FailedUnits != nil && stage.FailedUnits != *patch.FailedUnits {
			stage.FailedUnits = *patch.FailedUnits
			changed = true
		}
		if patch.CancelledUnits != nil && stage.CancelledUnits != *patch.CancelledUnits {
			stage.CancelledUnits = *patch.CancelledUnits
			changed = true
		}
		if patch.PartialUnits != nil && stage.PartialUnits != *patch.PartialUnits {
			stage.PartialUnits = *patch.PartialUnits
			changed = true
		}
		if patch.StartedAt != nil && !timesEqual(stage.StartedAt, patch.StartedAt) {
			stage.StartedAt = cloneTimePtr(patch.StartedAt)
			changed = true
		}
		if patch.FinishedAt != nil && !timesEqual(stage.FinishedAt, patch.FinishedAt) {
			stage.FinishedAt = cloneTimePtr(patch.FinishedAt)
			changed = true
		}
		if changed {
			baseSeq := snapshot.LastRunSeq
			h.touchSnapshotLocked(runID, snapshot)
			opStage := stage.Clone()
			h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpStageUpsert, Stage: &opStage})
		}
		return true, changed
	}

	return false, false
}

func (h *SnapshotHub) ApplyUnitPatch(runID, unitID string, patch *UnitPatch) bool {
	_, changed := h.ApplyUnitPatchStatus(runID, unitID, patch)
	return changed
}

// ApplyUnitPatchStatus 返回 (found, changed)，区分"Unit 快照缺失"与"字段值未变化"。
func (h *SnapshotHub) ApplyUnitPatchStatus(runID, unitID string, patch *UnitPatch) (bool, bool) {
	if runID == "" || unitID == "" || patch == nil {
		return false, false
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	snapshot, ok := h.snapshots[runID]
	if !ok || snapshot == nil {
		return false, false
	}

	for idx := range snapshot.Units {
		unit := &snapshot.Units[idx]
		if unit.ID != unitID {
			continue
		}

		changed := false
		if patch.Status != nil && unit.Status != *patch.Status {
			unit.Status = *patch.Status
			changed = true
		}
		if patch.DoneSteps != nil && unit.DoneSteps != *patch.DoneSteps {
			unit.DoneSteps = *patch.DoneSteps
			progress := 0
			if unit.TotalSteps > 0 {
				progress = unit.DoneSteps * 100 / unit.TotalSteps
			}
			unit.Progress = progress
			changed = true
		}
		if patch.ErrorMessage != nil && unit.ErrorMessage != *patch.ErrorMessage {
			unit.ErrorMessage = *patch.ErrorMessage
			changed = true
		}
		if patch.StartedAt != nil && !timesEqual(unit.StartedAt, patch.StartedAt) {
			unit.StartedAt = cloneTimePtr(patch.StartedAt)
			changed = true
		}
		if patch.FinishedAt != nil && !timesEqual(unit.FinishedAt, patch.FinishedAt) {
			unit.FinishedAt = cloneTimePtr(patch.FinishedAt)
			changed = true
		}
		if changed {
			baseSeq := snapshot.LastRunSeq
			h.touchSnapshotLocked(runID, snapshot)
			opUnit := unit.Clone()
			h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpUnitUpsert, Unit: &opUnit})
		}
		return true, changed
	}

	return false, false
}
