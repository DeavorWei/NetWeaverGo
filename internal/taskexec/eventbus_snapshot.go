package taskexec

import (
	"sort"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
)

const (
	defaultSnapshotTerminalTTL   = 15 * time.Minute
	defaultMaxTerminalSnapshots  = 64
	defaultMaxPendingDeltaOps    = 512
)

// SnapshotHub 快照中心 - 维护最新快照供前端查询
type SnapshotHub struct {
	snapshots            map[string]*ExecutionSnapshot
	revisions            map[string]uint64
	pendingOps           map[string][]SnapshotDeltaOp
	pendingBaseSeq       map[string]uint64
	forceFullSync        map[string]bool
	terminalAt           map[string]time.Time
	terminalTTL          time.Duration
	maxTerminalSnapshots int
	maxPendingOps        int
	unsubscribe          func()
	mu                   sync.RWMutex
}

// NewSnapshotHub 创建快照中心
func NewSnapshotHub(eventBus *EventBus) *SnapshotHub {
	hub := &SnapshotHub{
		snapshots:            make(map[string]*ExecutionSnapshot),
		revisions:            make(map[string]uint64),
		pendingOps:           make(map[string][]SnapshotDeltaOp),
		pendingBaseSeq:       make(map[string]uint64),
		forceFullSync:        make(map[string]bool),
		terminalAt:           make(map[string]time.Time),
		terminalTTL:          defaultSnapshotTerminalTTL,
		maxTerminalSnapshots: defaultMaxTerminalSnapshots,
		maxPendingOps:        defaultMaxPendingDeltaOps,
	}
	if eventBus != nil {
		hub.unsubscribe = eventBus.Subscribe(func(event *TaskEvent) {
			hub.AppendEvent(event)
		})
	}
	return hub
}

// SetEvictionPolicy 配置终态快照的保留 TTL 与最大缓存数量（主要用于测试与运行期调优）。
func (h *SnapshotHub) SetEvictionPolicy(ttl time.Duration, maxTerminal int) {
	if h == nil {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if ttl > 0 {
		h.terminalTTL = ttl
	}
	if maxTerminal > 0 {
		h.maxTerminalSnapshots = maxTerminal
	}
}

// SetMaxPendingOps 配置单个 run 的未消费增量操作队列上限（超限后转全量同步）。
func (h *SnapshotHub) SetMaxPendingOps(limit int) {
	if h == nil || limit <= 0 {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.maxPendingOps = limit
}

// Update 更新快照
// L-14 修复：保证重建快照后的 LastRunSeq 严格单调递增，避免 refreshSnapshot 用落后的 DB 值覆盖内存序号
// 导致前端 applySnapshotDelta 因 delta.seq <= currentSeq 静默丢弃终态全量快照。
func (h *SnapshotHub) Update(runID string, snapshot *ExecutionSnapshot) {
	if snapshot == nil {
		return
	}

	h.mu.Lock()
	defer h.mu.Unlock()
	cloned := snapshot.Clone()
	if existing, ok := h.snapshots[runID]; ok && existing != nil {
		if cloned.LastRunSeq <= existing.LastRunSeq {
			cloned.LastRunSeq = existing.LastRunSeq + 1
		}
	} else if cloned.LastRunSeq == 0 {
		cloned.LastRunSeq = 1
	}
	h.bumpRevisionLocked(runID, cloned)
	h.resetDeltaQueueLocked(runID)
	h.forceFullSync[runID] = true
	h.trackTerminalStateLocked(runID, cloned.Status, time.Now())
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

	// 终态变更、队列溢出强制全量或无 ops 时返回全量快照
	if len(ops) == 0 || hasTerminalChange || h.forceFullSync[runID] {
		h.pendingOps[runID] = nil
		delete(h.pendingBaseSeq, runID)
		delete(h.forceFullSync, runID)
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

// RemoveRun 主动移除指定 run 的全部内存快照状态（用于历史记录删除联动）。
func (h *SnapshotHub) RemoveRun(runID string) {
	if h == nil || runID == "" {
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	h.deleteRunLocked(runID)
}

func (h *SnapshotHub) deleteRunLocked(runID string) {
	delete(h.snapshots, runID)
	delete(h.revisions, runID)
	delete(h.pendingOps, runID)
	delete(h.pendingBaseSeq, runID)
	delete(h.forceFullSync, runID)
	delete(h.terminalAt, runID)
}

func (h *SnapshotHub) trackTerminalStateLocked(runID, status string, now time.Time) {
	if RunStatus(status).IsTerminal() {
		if _, exists := h.terminalAt[runID]; !exists {
			h.terminalAt[runID] = now
		}
		return
	}
	delete(h.terminalAt, runID)
}

// Cleanup 清理全部已完成的快照
func (h *SnapshotHub) Cleanup() {
	h.mu.Lock()
	defer h.mu.Unlock()

	for id, snapshot := range h.snapshots {
		if snapshot == nil || RunStatus(snapshot.Status).IsTerminal() {
			h.deleteRunLocked(id)
		}
	}
}

// EvictExpired 按 TTL 与最大终态缓存数淘汰过期/超量的终态快照（L-11 修复），
// 保留近期终态快照供前端刚结束任务时刷新详情页，同时杜绝长跑内存无限增长。
func (h *SnapshotHub) EvictExpired(now time.Time) int {
	if h == nil {
		return 0
	}
	if now.IsZero() {
		now = time.Now()
	}

	h.mu.Lock()
	defer h.mu.Unlock()

	evicted := 0
	type terminalEntry struct {
		runID string
		at    time.Time
	}
	remaining := make([]terminalEntry, 0, len(h.terminalAt))

	for id, snap := range h.snapshots {
		if snap == nil || !RunStatus(snap.Status).IsTerminal() {
			delete(h.terminalAt, id)
			continue
		}
		t, ok := h.terminalAt[id]
		if !ok {
			if snap.FinishedAt != nil && !snap.FinishedAt.IsZero() {
				t = *snap.FinishedAt
			} else {
				t = snap.UpdatedAt
			}
			h.terminalAt[id] = t
		}
		if h.terminalTTL > 0 && now.Sub(t) >= h.terminalTTL {
			h.deleteRunLocked(id)
			evicted++
			continue
		}
		remaining = append(remaining, terminalEntry{runID: id, at: t})
	}

	if h.maxTerminalSnapshots > 0 && len(remaining) > h.maxTerminalSnapshots {
		sort.Slice(remaining, func(i, j int) bool {
			if remaining[i].at.Equal(remaining[j].at) {
				return remaining[i].runID < remaining[j].runID
			}
			return remaining[i].at.Before(remaining[j].at)
		})
		excess := len(remaining) - h.maxTerminalSnapshots
		for i := 0; i < excess; i++ {
			h.deleteRunLocked(remaining[i].runID)
			evicted++
		}
	}
	return evicted
}

func (h *SnapshotHub) EnsureRun(run *TaskRun) bool {
	if run == nil {
		return false
	}

	var fullSyncLimit int
	defer func() {
		if fullSyncLimit > 0 {
			logger.Warn("TaskExec", run.ID, "快照增量队列超限 (%d)，已切换为全量同步模式", fullSyncLimit)
		}
	}()

	h.mu.Lock()
	defer h.mu.Unlock()

	snapshot, ok := h.snapshots[run.ID]
	if !ok || snapshot == nil {
		snapshot = NewExecutionSnapshotFromRun(run)
		h.touchSnapshotLocked(run.ID, snapshot)
		h.trackTerminalStateLocked(run.ID, snapshot.Status, time.Now())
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
		h.trackTerminalStateLocked(run.ID, snapshot.Status, time.Now())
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
		fullSyncLimit = h.enqueueDeltaOpLocked(run.ID, baseSeq, op)
	}
	return changed
}

func (h *SnapshotHub) UpsertStage(runID string, stage *TaskRunStage) bool {
	if runID == "" || stage == nil {
		return false
	}

	var fullSyncLimit int
	defer func() {
		if fullSyncLimit > 0 {
			logger.Warn("TaskExec", runID, "快照增量队列超限 (%d)，已切换为全量同步模式", fullSyncLimit)
		}
	}()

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
			fullSyncLimit = h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpStageUpsert, Stage: &opStage})
			changed = true
		}
		return changed
	}

	baseSeq := snapshot.LastRunSeq
	snapshot.Stages = append(snapshot.Stages, stageSnapshot)
	sortStageSnapshots(snapshot.Stages)
	h.touchSnapshotLocked(runID, snapshot)
	opStage := stageSnapshot.Clone()
	fullSyncLimit = h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpStageUpsert, Stage: &opStage})
	return true
}

func (h *SnapshotHub) UpsertUnit(runID string, unit *TaskRunUnit) bool {
	if runID == "" || unit == nil {
		return false
	}

	var fullSyncLimit int
	defer func() {
		if fullSyncLimit > 0 {
			logger.Warn("TaskExec", runID, "快照增量队列超限 (%d)，已切换为全量同步模式", fullSyncLimit)
		}
	}()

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
		fullSyncLimit = h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpUnitUpsert, Unit: &opUnit})
		return true
	}

	baseSeq := snapshot.LastRunSeq
	snapshot.Units = append(snapshot.Units, unitSnapshot)
	h.touchSnapshotLocked(runID, snapshot)
	opUnit := unitSnapshot.Clone()
	fullSyncLimit = h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpUnitUpsert, Unit: &opUnit})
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

	var fullSyncLimit int
	defer func() {
		if fullSyncLimit > 0 {
			logger.Warn("TaskExec", runID, "快照增量队列超限 (%d)，已切换为全量同步模式", fullSyncLimit)
		}
	}()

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
		h.trackTerminalStateLocked(runID, snapshot.Status, time.Now())
		fullSyncLimit = h.enqueueDeltaOpLocked(runID, baseSeq, op)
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

	var fullSyncLimit int
	defer func() {
		if fullSyncLimit > 0 {
			logger.Warn("TaskExec", runID, "快照增量队列超限 (%d)，已切换为全量同步模式", fullSyncLimit)
		}
	}()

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
			fullSyncLimit = h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpStageUpsert, Stage: &opStage})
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

	var fullSyncLimit int
	defer func() {
		if fullSyncLimit > 0 {
			logger.Warn("TaskExec", runID, "快照增量队列超限 (%d)，已切换为全量同步模式", fullSyncLimit)
		}
	}()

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
			fullSyncLimit = h.enqueueDeltaOpLocked(runID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpUnitUpsert, Unit: &opUnit})
		}
		return true, changed
	}

	return false, false
}
