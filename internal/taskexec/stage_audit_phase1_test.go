package taskexec

import (
	"context"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// L3: Stage 完成投影存在非终态残留 Unit 时，不得误判为 completed。
func TestProjectStageCompletionWithNonTerminalUnits_L3(t *testing.T) {
	t.Run("one_completed_one_running_is_partial_50", func(t *testing.T) {
		units := []TaskRunUnit{
			{ID: "u1", TargetType: "device_ip", TargetKey: "10.0.0.1", Status: string(UnitStatusCompleted)},
			{ID: "u2", TargetType: "device_ip", TargetKey: "10.0.0.2", Status: string(UnitStatusRunning)},
		}
		proj := projectStageCompletionWithTotal(units, 2, false)
		assert.Equal(t, string(StageStatusPartial), proj.Status)
		assert.Equal(t, 50, proj.Progress)
		assert.Equal(t, 1, proj.CompletedUnits)
		assert.Equal(t, 1, proj.SuccessUnits)
	})

	t.Run("all_running_is_failed_0", func(t *testing.T) {
		units := []TaskRunUnit{
			{ID: "u1", TargetType: "device_ip", TargetKey: "10.0.0.1", Status: string(UnitStatusRunning)},
			{ID: "u2", TargetType: "device_ip", TargetKey: "10.0.0.2", Status: string(UnitStatusPending)},
		}
		proj := projectStageCompletionWithTotal(units, 2, false)
		assert.Equal(t, string(StageStatusFailed), proj.Status)
		assert.Equal(t, 0, proj.Progress)
		assert.Equal(t, 0, proj.CompletedUnits)
	})

	t.Run("all_completed_is_completed_100", func(t *testing.T) {
		units := []TaskRunUnit{
			{ID: "u1", TargetType: "device_ip", TargetKey: "10.0.0.1", Status: string(UnitStatusCompleted)},
			{ID: "u2", TargetType: "device_ip", TargetKey: "10.0.0.2", Status: string(UnitStatusCompleted)},
		}
		proj := projectStageCompletionWithTotal(units, 2, false)
		assert.Equal(t, string(StageStatusCompleted), proj.Status)
		assert.Equal(t, 100, proj.Progress)
		assert.Equal(t, 2, proj.CompletedUnits)
	})

	t.Run("runtime_cancelled_behavior_unchanged", func(t *testing.T) {
		units := []TaskRunUnit{
			{ID: "u1", TargetType: "device_ip", TargetKey: "10.0.0.1", Status: string(UnitStatusCancelled)},
			{ID: "u2", TargetType: "device_ip", TargetKey: "10.0.0.2", Status: string(UnitStatusCancelled)},
		}
		proj := projectStageCompletionWithTotal(units, 2, true)
		assert.Equal(t, string(StageStatusCancelled), proj.Status)
		assert.Equal(t, 0, proj.Progress)
	})
}

type auditRuntimeFixture struct {
	rt         *RuntimeManager
	repo       Repository
	bus        *EventBus
	hub        *SnapshotHub
	run        *TaskRun
	runtimeCtx *defaultRuntimeContext
}

func newAuditRuntimeFixture(t *testing.T) *auditRuntimeFixture {
	t.Helper()
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	bus := NewEventBus(100)
	bus.Start()
	t.Cleanup(func() { bus.Stop() })
	hub := NewSnapshotHub(bus)
	t.Cleanup(func() { hub.Close() })
	rt := NewRuntimeManager(repo, bus, hub)

	now := time.Now()
	run := &TaskRun{
		ID:        newRunID(),
		Name:      "audit-m4-" + t.Name(),
		RunKind:   string(RunKindNormal),
		Status:    string(RunStatusRunning),
		CreatedAt: now,
		UpdatedAt: now,
	}
	require.NoError(t, repo.CreateRun(context.Background(), run))
	hub.EnsureRun(run)

	runtimeCtx := &defaultRuntimeContext{
		runID:          run.ID,
		ctx:            context.Background(),
		repo:           repo,
		eventBus:       bus,
		logger:         newNoopRuntimeLogger(),
		snapshotHub:    hub,
		onUnitTerminal: rt.markUnitTargetTerminal,
	}
	return &auditRuntimeFixture{rt: rt, repo: repo, bus: bus, hub: hub, run: run, runtimeCtx: runtimeCtx}
}

func (f *auditRuntimeFixture) createStage(t *testing.T, order, totalUnits int) *TaskRunStage {
	t.Helper()
	now := time.Now()
	stage := &TaskRunStage{
		ID:         newStageID(),
		TaskRunID:  f.run.ID,
		StageKind:  string(StageKindDeviceCommand),
		StageName:  "cmd",
		StageOrder: order,
		Status:     string(StageStatusRunning),
		TotalUnits: totalUnits,
		CreatedAt:  now,
		UpdatedAt:  now,
	}
	require.NoError(t, f.repo.CreateStage(context.Background(), stage))
	return stage
}

func (f *auditRuntimeFixture) materialize(t *testing.T, stage *TaskRunStage, ips ...string) []string {
	t.Helper()
	units := make([]UnitPlan, 0, len(ips))
	for _, ip := range ips {
		units = append(units, UnitPlan{
			Kind:   string(UnitKindDevice),
			Target: TargetRef{Type: "device_ip", Key: ip},
		})
	}
	stagePlan := &StagePlan{
		ID:    stage.ID,
		Kind:  stage.StageKind,
		Name:  stage.StageName,
		Order: stage.StageOrder,
		Units: units,
	}
	execStagePlan, err := f.rt.materializeStageUnits(f.runtimeCtx, f.run.ID, stage.ID, stagePlan)
	require.NoError(t, err)
	require.Len(t, execStagePlan.Units, len(ips))
	ids := make([]string, 0, len(execStagePlan.Units))
	for _, u := range execStagePlan.Units {
		ids = append(ids, u.ID)
	}
	return ids
}

func (f *auditRuntimeFixture) setInitialActiveTargets(ips ...string) {
	f.rt.mu.Lock()
	defer f.rt.mu.Unlock()
	targets := make(map[string]struct{}, len(ips))
	for _, ip := range ips {
		targets[ip] = struct{}{}
	}
	f.rt.activeTargets[f.run.ID] = targets
}

// M4: 物化后保留初始活跃目标窗口；Unit 终态后立即从 ActiveTargetIPs 释放该设备，未终态设备仍保持活跃。
func TestRuntimeManagerActiveTargetsReleasePerUnit_M4(t *testing.T) {
	f := newAuditRuntimeFixture(t)
	stage := f.createStage(t, 1, 2)
	f.setInitialActiveTargets("10.0.0.1", "10.0.0.2")

	before := f.rt.ActiveTargetIPs()
	_, has1 := before["10.0.0.1"]
	_, has2 := before["10.0.0.2"]
	require.True(t, has1, "物化前 10.0.0.1 应在 ActiveTargetIPs 中")
	require.True(t, has2, "物化前 10.0.0.2 应在 ActiveTargetIPs 中")

	unitIDs := f.materialize(t, stage, "10.0.0.1", "10.0.0.2")
	require.Len(t, unitIDs, 2)

	afterMaterialize := f.rt.ActiveTargetIPs()
	_, has1 = afterMaterialize["10.0.0.1"]
	_, has2 = afterMaterialize["10.0.0.2"]
	require.True(t, has1)
	require.True(t, has2)

	// 将 10.0.0.1 对应 Unit 置为 completed，其 IP 应立即释放，而 10.0.0.2 仍活跃。
	require.NoError(t, f.runtimeCtx.UpdateUnit(unitIDs[0], &UnitPatch{
		Status: strPtr(string(UnitStatusCompleted)),
	}))

	afterFirstTerminal := f.rt.ActiveTargetIPs()
	_, has1 = afterFirstTerminal["10.0.0.1"]
	_, has2 = afterFirstTerminal["10.0.0.2"]
	assert.False(t, has1, "已终态设备的 IP 不应继续活跃")
	assert.True(t, has2, "未终态设备的 IP 应保持活跃")

	f.rt.mu.RLock()
	_, indexed1 := f.rt.unitTargetIndex[unitIDs[0]]
	_, indexed2 := f.rt.unitTargetIndex[unitIDs[1]]
	f.rt.mu.RUnlock()
	assert.False(t, indexed1, "已终态 Unit 应移除索引")
	assert.True(t, indexed2, "未终态 Unit 应保留索引")

	// 再完成 10.0.0.2 对应 Unit，所有目标均应释放。
	require.NoError(t, f.runtimeCtx.UpdateUnit(unitIDs[1], &UnitPatch{
		Status: strPtr(string(UnitStatusCompleted)),
	}))
	assert.Empty(t, f.rt.ActiveTargetIPs())

	f.rt.mu.RLock()
	_, activeRun := f.rt.activeTargets[f.run.ID]
	_, activeUnitsRun := f.rt.activeTargetUnits[f.run.ID]
	f.rt.mu.RUnlock()
	assert.False(t, activeRun, "活跃目标为空时应清理 runID 空 map")
	assert.False(t, activeUnitsRun, "Unit 级活跃目标为空时应清理 runID 空 map")
}

// M4: 同一 IP 存在多个独立 Unit（模式 B）时，仅当该 IP 下全部 Unit 终态后才释放活跃目标。
func TestRuntimeManagerActiveTargetsSameIPMultipleUnits_M4(t *testing.T) {
	f := newAuditRuntimeFixture(t)
	stage := f.createStage(t, 1, 2)
	f.setInitialActiveTargets("10.0.0.9")

	unitIDs := f.materialize(t, stage, "10.0.0.9", "10.0.0.9")
	require.Len(t, unitIDs, 2)

	active := f.rt.ActiveTargetIPs()
	_, hasIP := active["10.0.0.9"]
	require.True(t, hasIP)

	// 第 1 个 Unit 终态：同 IP 的第 2 个 Unit 仍活跃，IP 必须保留。
	require.NoError(t, f.runtimeCtx.UpdateUnit(unitIDs[0], &UnitPatch{
		Status: strPtr(string(UnitStatusCompleted)),
	}))
	active = f.rt.ActiveTargetIPs()
	_, hasIP = active["10.0.0.9"]
	assert.True(t, hasIP, "同 IP 仍有未终态 Unit 时该 IP 应保持活跃")

	f.rt.mu.RLock()
	remaining := len(f.rt.activeTargetUnits[f.run.ID]["10.0.0.9"])
	f.rt.mu.RUnlock()
	assert.Equal(t, 1, remaining)

	// 第 2 个 Unit 也终态后，IP 才从 ActiveTargetIPs 移除。
	require.NoError(t, f.runtimeCtx.UpdateUnit(unitIDs[1], &UnitPatch{
		Status: strPtr(string(UnitStatusFailed)),
	}))
	active = f.rt.ActiveTargetIPs()
	_, hasIP = active["10.0.0.9"]
	assert.False(t, hasIP, "同 IP 全部 Unit 终态后该 IP 应被移除")

	f.rt.finalizeRunResources(f.run.ID, f.runtimeCtx)
	f.rt.mu.RLock()
	_, activeRun := f.rt.activeTargets[f.run.ID]
	_, activeUnitsRun := f.rt.activeTargetUnits[f.run.ID]
	residue := 0
	for unitID, ref := range f.rt.unitTargetIndex {
		if ref.runID == f.run.ID || unitID == unitIDs[0] || unitID == unitIDs[1] {
			residue++
		}
	}
	f.rt.mu.RUnlock()
	assert.False(t, activeRun)
	assert.False(t, activeUnitsRun)
	assert.Zero(t, residue, "finalizeRunResources 后 unitTargetIndex 不应有残留")
}

// M4: finalizeRunResources 清理仍处于非终态的 Unit 索引与活跃目标，确保零内存泄漏。
func TestFinalizeRunResourcesCleansUnitTargetIndex_M4(t *testing.T) {
	f := newAuditRuntimeFixture(t)
	stage := f.createStage(t, 1, 1)
	f.setInitialActiveTargets("10.0.0.7")

	unitIDs := f.materialize(t, stage, "10.0.0.7")
	require.Len(t, unitIDs, 1)

	f.rt.mu.RLock()
	_, indexed := f.rt.unitTargetIndex[unitIDs[0]]
	f.rt.mu.RUnlock()
	require.True(t, indexed)

	f.rt.finalizeRunResources(f.run.ID, f.runtimeCtx)

	f.rt.mu.RLock()
	_, indexed = f.rt.unitTargetIndex[unitIDs[0]]
	_, activeRun := f.rt.activeTargets[f.run.ID]
	_, activeUnitsRun := f.rt.activeTargetUnits[f.run.ID]
	residue := 0
	for _, ref := range f.rt.unitTargetIndex {
		if ref.runID == f.run.ID {
			residue++
		}
	}
	f.rt.mu.RUnlock()

	assert.False(t, indexed, "finalizeRunResources 应删除该 Run 下所有 unitTargetIndex 条目")
	assert.False(t, activeRun)
	assert.False(t, activeUnitsRun)
	assert.Zero(t, residue)
	assert.NotContains(t, f.rt.ActiveTargetIPs(), "10.0.0.7")
}
