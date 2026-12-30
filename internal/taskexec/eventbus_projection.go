package taskexec

import (
	"sort"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
)

func (h *SnapshotHub) AppendEvent(event *TaskEvent) bool {
	if event == nil || event.RunID == "" {
		return false
	}

	var fullSyncLimit int
	defer func() {
		if fullSyncLimit > 0 {
			logger.Warn("TaskExec", event.RunID, "快照增量队列超限 (%d)，已切换为全量同步模式", fullSyncLimit)
		}
	}()

	h.mu.Lock()
	defer h.mu.Unlock()

	snapshot := h.ensureSnapshotLocked(event.RunID)
	if containsEventSnapshot(snapshot.Events, event.ID) {
		return false
	}

	baseSeq := snapshot.LastRunSeq
	eventSnapshot := NewEventSnapshotFromTaskEvent(event)
	snapshot.Events = append([]EventSnapshot{eventSnapshot}, snapshot.Events...)
	if len(snapshot.Events) > 50 {
		snapshot.Events = snapshot.Events[:50]
	}
	updateSnapshotSessionSeq(snapshot, event)
	h.touchSnapshotLocked(event.RunID, snapshot)
	if event.Payload == nil {
		event.Payload = make(map[string]interface{})
	}
	event.Payload["runSeq"] = snapshot.LastRunSeq
	if len(snapshot.Events) > 0 {
		snapshot.Events[0].Seq = snapshot.LastRunSeq
		opEvent := snapshot.Events[0].Clone()
		fullSyncLimit = h.enqueueDeltaOpLocked(event.RunID, baseSeq, SnapshotDeltaOp{Type: SnapshotDeltaOpEventAppend, Event: &opEvent})
	}
	return true
}

func (h *SnapshotHub) ensureSnapshotLocked(runID string) *ExecutionSnapshot {
	if snapshot, ok := h.snapshots[runID]; ok && snapshot != nil {
		return snapshot
	}
	snapshot := &ExecutionSnapshot{
		RunID:                runID,
		Stages:               []StageSnapshot{},
		Units:                []UnitSnapshot{},
		Events:               []EventSnapshot{},
		LastSessionSeqByUnit: map[string]uint64{},
	}
	h.snapshots[runID] = snapshot
	return snapshot
}

func (h *SnapshotHub) bumpRevisionLocked(runID string, snapshot *ExecutionSnapshot) {
	h.revisions[runID]++
	snapshot.Revision = h.revisions[runID]
	snapshot.UpdatedAt = time.Now()
	if snapshot.LastSessionSeqByUnit == nil {
		snapshot.LastSessionSeqByUnit = map[string]uint64{}
	}
}

func (h *SnapshotHub) touchSnapshotLocked(runID string, snapshot *ExecutionSnapshot) {
	h.bumpRevisionLocked(runID, snapshot)
	if snapshot.LastRunSeq == 0 {
		snapshot.LastRunSeq = 1
		return
	}
	snapshot.LastRunSeq++
}

func (h *SnapshotHub) resetDeltaQueueLocked(runID string) {
	h.pendingOps[runID] = nil
	delete(h.pendingBaseSeq, runID)
}

func (h *SnapshotHub) enqueueDeltaOpLocked(runID string, baseSeq uint64, op SnapshotDeltaOp) int {
	if runID == "" {
		return 0
	}
	// L-14 修复：若已进入强制全量同步模式，停止继续累积无用 delta
	if h.forceFullSync[runID] {
		return 0
	}
	limit := h.maxPendingOps
	if limit <= 0 {
		limit = defaultMaxPendingDeltaOps
	}
	// 队列达到上限时绝不截断队头（避免造成增量断层），而是清空队列并在下次 BuildDelta 时下发全量快照
	if len(h.pendingOps[runID]) >= limit {
		h.pendingOps[runID] = nil
		delete(h.pendingBaseSeq, runID)
		h.forceFullSync[runID] = true
		return limit
	}
	if len(h.pendingOps[runID]) == 0 {
		h.pendingBaseSeq[runID] = baseSeq
	}
	h.pendingOps[runID] = append(h.pendingOps[runID], cloneSnapshotDeltaOp(op))
	return 0
}

func cloneSnapshotDeltaOp(op SnapshotDeltaOp) SnapshotDeltaOp {
	cloned := op
	cloned.StartedAt = cloneTimePtr(op.StartedAt)
	cloned.FinishedAt = cloneTimePtr(op.FinishedAt)
	if op.Stage != nil {
		stage := op.Stage.Clone()
		cloned.Stage = &stage
	}
	if op.Unit != nil {
		unit := op.Unit.Clone()
		cloned.Unit = &unit
	}
	if op.Event != nil {
		event := op.Event.Clone()
		cloned.Event = &event
	}
	return cloned
}

func cloneStringPtr(value string) *string {
	v := value
	return &v
}

func cloneIntPtr(value int) *int {
	v := value
	return &v
}

func updateSnapshotSessionSeq(snapshot *ExecutionSnapshot, event *TaskEvent) {
	if snapshot == nil || event == nil || event.UnitID == "" {
		return
	}
	if snapshot.LastSessionSeqByUnit == nil {
		snapshot.LastSessionSeqByUnit = map[string]uint64{}
	}
	seq, ok := payloadUint64(event.Payload, "sessionSeq")
	if !ok {
		seq, ok = payloadUint64(event.Payload, "seq")
	}
	if !ok {
		return
	}
	if current := snapshot.LastSessionSeqByUnit[event.UnitID]; seq > current {
		snapshot.LastSessionSeqByUnit[event.UnitID] = seq
	}
}

func payloadUint64(payload map[string]interface{}, key string) (uint64, bool) {
	if len(payload) == 0 {
		return 0, false
	}
	value, ok := payload[key]
	if !ok {
		return 0, false
	}
	switch v := value.(type) {
	case uint64:
		return v, true
	case uint32:
		return uint64(v), true
	case uint:
		return uint64(v), true
	case int:
		if v < 0 {
			return 0, false
		}
		return uint64(v), true
	case int64:
		if v < 0 {
			return 0, false
		}
		return uint64(v), true
	case float64:
		if v < 0 {
			return 0, false
		}
		return uint64(v), true
	default:
		return 0, false
	}
}

func applyRunModelToSnapshot(snapshot *ExecutionSnapshot, run *TaskRun) bool {
	if snapshot == nil || run == nil {
		return false
	}

	changed := false
	if snapshot.RunID != run.ID {
		snapshot.RunID = run.ID
		changed = true
	}
	if snapshot.TaskName != run.Name {
		snapshot.TaskName = run.Name
		changed = true
	}
	if snapshot.RunKind != run.RunKind {
		snapshot.RunKind = run.RunKind
		changed = true
	}
	if snapshot.Status != run.Status {
		snapshot.Status = run.Status
		changed = true
	}
	if snapshot.Progress != run.Progress {
		snapshot.Progress = run.Progress
		changed = true
	}
	if snapshot.CurrentStage != run.CurrentStage {
		snapshot.CurrentStage = run.CurrentStage
		changed = true
	}
	if !timesEqual(snapshot.StartedAt, run.StartedAt) {
		snapshot.StartedAt = cloneTimePtr(run.StartedAt)
		changed = true
	}
	if !timesEqual(snapshot.FinishedAt, run.FinishedAt) {
		snapshot.FinishedAt = cloneTimePtr(run.FinishedAt)
		changed = true
	}
	if run.LastRunSeq > snapshot.LastRunSeq {
		snapshot.LastRunSeq = run.LastRunSeq
	}
	return changed
}

func stageSnapshotsEqual(left, right StageSnapshot) bool {
	return left.ID == right.ID &&
		left.Kind == right.Kind &&
		left.Name == right.Name &&
		left.Order == right.Order &&
		left.Status == right.Status &&
		left.Progress == right.Progress &&
		left.TotalUnits == right.TotalUnits &&
		left.CompletedUnits == right.CompletedUnits &&
		left.SuccessUnits == right.SuccessUnits &&
		left.FailedUnits == right.FailedUnits &&
		left.CancelledUnits == right.CancelledUnits &&
		left.PartialUnits == right.PartialUnits &&
		timesEqual(left.StartedAt, right.StartedAt) &&
		timesEqual(left.FinishedAt, right.FinishedAt)
}

func unitSnapshotsEqual(left, right UnitSnapshot) bool {
	if left.ID != right.ID ||
		left.StageID != right.StageID ||
		left.Kind != right.Kind ||
		left.TargetType != right.TargetType ||
		left.TargetKey != right.TargetKey ||
		left.Status != right.Status ||
		left.Progress != right.Progress ||
		left.TotalSteps != right.TotalSteps ||
		left.DoneSteps != right.DoneSteps ||
		left.ErrorMessage != right.ErrorMessage ||
		left.LogCount != right.LogCount ||
		left.Truncated != right.Truncated ||
		left.SummaryLogPath != right.SummaryLogPath ||
		left.DetailLogPath != right.DetailLogPath ||
		left.RawLogPath != right.RawLogPath ||
		left.JournalLogPath != right.JournalLogPath ||
		!timesEqual(left.StartedAt, right.StartedAt) ||
		!timesEqual(left.FinishedAt, right.FinishedAt) {
		return false
	}
	if len(left.Logs) != len(right.Logs) {
		return false
	}
	for i := range left.Logs {
		if left.Logs[i] != right.Logs[i] {
			return false
		}
	}
	return true
}

func preserveProjectedUnitFields(target *UnitSnapshot, existing UnitSnapshot) {
	if target == nil {
		return
	}
	target.Logs = cloneStringSlice(existing.Logs)
	target.LogCount = existing.LogCount
	target.Truncated = existing.Truncated
	target.SummaryLogPath = existing.SummaryLogPath
	target.DetailLogPath = existing.DetailLogPath
	target.RawLogPath = existing.RawLogPath
	target.JournalLogPath = existing.JournalLogPath
}

func containsEventSnapshot(events []EventSnapshot, eventID string) bool {
	if eventID == "" {
		return false
	}
	for _, event := range events {
		if event.ID == eventID {
			return true
		}
	}
	return false
}

func sortStageSnapshots(stages []StageSnapshot) {
	sort.SliceStable(stages, func(i, j int) bool {
		if stages[i].Order == stages[j].Order {
			return stages[i].ID < stages[j].ID
		}
		return stages[i].Order < stages[j].Order
	})
}

func timesEqual(left, right *time.Time) bool {
	switch {
	case left == nil && right == nil:
		return true
	case left == nil || right == nil:
		return false
	default:
		return left.Equal(*right)
	}
}
