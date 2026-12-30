package taskexec

import (
	"context"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSummarizeFailedCommands(t *testing.T) {
	results := []*executor.CommandResult{
		{Command: "display version", Success: true},
		{Command: "bad cmd 1", Success: false, ErrorMessage: "Unrecognized command"},
		{Command: "bad cmd 2", Success: false, ErrorMessage: "Timeout"},
		{Command: "bad cmd 3", Success: false, ErrorMessage: "Denied"},
		{Command: "bad cmd 4", Success: false, ErrorMessage: "Syntax error"},
	}

	got := summarizeFailedCommands(results)
	assert.Contains(t, got, "bad cmd 1: Unrecognized command")
	assert.Contains(t, got, "bad cmd 2: Timeout")
	assert.Contains(t, got, "bad cmd 3: Denied")
	assert.NotContains(t, got, "bad cmd 4")
	assert.Contains(t, got, "共 4 条失败")
}

func TestDeviceCommandExecutor_Run_PartialFailureReturnsNil(t *testing.T) {
	db := setupTestDB(t)
	taskRepo := NewGormRepository(db)
	eventBus := NewEventBus(100)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	defer snapshotHub.Close()

	deviceRepo := repository.NewMockDeviceRepository()
	// 10.0.0.1 通过 unitRunner 模拟执行成功；10.0.0.2 不在 repo 中，走真实 executeUnit 失败
	deviceRepo.Devices[1] = models.DeviceAsset{ID: 1, IP: "10.0.0.1", Vendor: "huawei"}

	var exec *DeviceCommandExecutor
	exec = &DeviceCommandExecutor{
		repo: deviceRepo,
		unitRunner: func(ctx RuntimeContext, stageID string, unit *UnitPlan, reportProgress func(doneSteps, totalSteps int)) (string, error) {
			if unit.Target.Key == "10.0.0.1" {
				handler := NewErrorHandler(ctx.RunID())
				if err := completeUnitExecution(handler, ctx, unit.ID, string(UnitStatusCompleted), 1, "模拟成功", unit.Target.Key); err != nil {
					return string(UnitStatusFailed), err
				}
				return string(UnitStatusCompleted), nil
			}
			return exec.executeUnit(ctx, stageID, unit, reportProgress)
		},
	}
	now := time.Now()
	run := &TaskRun{ID: "run-partial-test", Name: "partial", RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, taskRepo.CreateRun(context.Background(), run))

	stageModel := &TaskRunStage{ID: "stage-partial-test", TaskRunID: run.ID, StageKind: string(StageKindDeviceCommand), StageName: "cmd", StageOrder: 1, Status: string(StageStatusRunning), TotalUnits: 2, CreatedAt: now, UpdatedAt: now}
	require.NoError(t, taskRepo.CreateStage(context.Background(), stageModel))

	u1 := &TaskRunUnit{ID: "u1", TaskRunID: run.ID, TaskRunStageID: stageModel.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.0.1", Status: string(UnitStatusPending), CreatedAt: now, UpdatedAt: now}
	u2 := &TaskRunUnit{ID: "u2", TaskRunID: run.ID, TaskRunStageID: stageModel.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.0.2", Status: string(UnitStatusPending), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, taskRepo.CreateUnit(context.Background(), u1))
	require.NoError(t, taskRepo.CreateUnit(context.Background(), u2))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rtCtx := &defaultRuntimeContext{
		runID:       run.ID,
		ctx:         ctx,
		cancel:      cancel,
		repo:        taskRepo,
		eventBus:    eventBus,
		logger:      newNoopRuntimeLogger(),
		snapshotHub: snapshotHub,
	}

	stagePlan := &StagePlan{
		ID:          stageModel.ID,
		Kind:        string(StageKindDeviceCommand),
		Name:        "cmd",
		Order:       1,
		Concurrency: 2,
		Units: []UnitPlan{
			{ID: "u1", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.0.0.1"}},
			{ID: "u2", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.0.0.2"}},
		},
	}

	err := exec.Run(rtCtx, stagePlan)
	assert.NoError(t, err, "1 成功 1 失败时 Stage.Run 应返回 nil，由 reconcileStageStatus 投影 partial")

	units, err := taskRepo.GetUnitsByStage(context.Background(), stageModel.ID)
	require.NoError(t, err)
	proj := projectStageCompletion(units, false)
	assert.Equal(t, string(StageStatusPartial), proj.Status)
	assert.Equal(t, 1, proj.SuccessUnits)
	assert.Equal(t, 1, proj.FailedUnits)
}

func TestDeviceCommandExecutor_Run_AllFailedReturnsError(t *testing.T) {
	db := setupTestDB(t)
	taskRepo := NewGormRepository(db)
	eventBus := NewEventBus(100)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	defer snapshotHub.Close()

	deviceRepo := repository.NewMockDeviceRepository()
	exec := &DeviceCommandExecutor{repo: deviceRepo}
	now := time.Now()
	run := &TaskRun{ID: "run-allfail-test", Name: "allfail", RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, taskRepo.CreateRun(context.Background(), run))

	stageModel := &TaskRunStage{ID: "stage-allfail-test", TaskRunID: run.ID, StageKind: string(StageKindDeviceCommand), StageName: "cmd", StageOrder: 1, Status: string(StageStatusRunning), TotalUnits: 2, CreatedAt: now, UpdatedAt: now}
	require.NoError(t, taskRepo.CreateStage(context.Background(), stageModel))

	u1 := &TaskRunUnit{ID: "af-u1", TaskRunID: run.ID, TaskRunStageID: stageModel.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.0.10", Status: string(UnitStatusPending), CreatedAt: now, UpdatedAt: now}
	u2 := &TaskRunUnit{ID: "af-u2", TaskRunID: run.ID, TaskRunStageID: stageModel.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.0.11", Status: string(UnitStatusPending), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, taskRepo.CreateUnit(context.Background(), u1))
	require.NoError(t, taskRepo.CreateUnit(context.Background(), u2))

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	rtCtx := &defaultRuntimeContext{
		runID:       run.ID,
		ctx:         ctx,
		cancel:      cancel,
		repo:        taskRepo,
		eventBus:    eventBus,
		logger:      newNoopRuntimeLogger(),
		snapshotHub: snapshotHub,
	}

	stagePlan := &StagePlan{
		ID:          stageModel.ID,
		Kind:        string(StageKindDeviceCommand),
		Name:        "cmd",
		Order:       1,
		Concurrency: 2,
		Units: []UnitPlan{
			{ID: "af-u1", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.0.0.10"}},
			{ID: "af-u2", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.0.0.11"}},
		},
	}

	err := exec.Run(rtCtx, stagePlan)
	assert.Error(t, err, "全量失败时 Stage.Run 应返回错误")
}
