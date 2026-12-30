package taskexec

import (
	"context"
	"errors"
	"fmt"
	"os"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

type phase3HookRepo struct {
	Repository
	onCreateStage    func(ctx context.Context, stage *TaskRunStage, attempt int) error
	onGetStagesByRun func(ctx context.Context, runID string, attempt int) ([]TaskRunStage, error)
	createStageCount int32
	getStagesCount   int32
}

func (r *phase3HookRepo) CreateStage(ctx context.Context, stage *TaskRunStage) error {
	attempt := int(atomic.AddInt32(&r.createStageCount, 1))
	if r.onCreateStage != nil {
		return r.onCreateStage(ctx, stage, attempt)
	}
	return r.Repository.CreateStage(ctx, stage)
}

func (r *phase3HookRepo) GetStagesByRun(ctx context.Context, runID string) ([]TaskRunStage, error) {
	attempt := int(atomic.AddInt32(&r.getStagesCount, 1))
	if r.onGetStagesByRun != nil {
		return r.onGetStagesByRun(ctx, runID, attempt)
	}
	return r.Repository.GetStagesByRun(ctx, runID)
}

// L-15: 验证 skipStage 使用 persistenceCtx 重试落库；重试成功后同步写入 SnapshotHub，
// 持续失败时明确返回 false 且不向 SnapshotHub 写入与 DB 不一致的假阶段。
func TestSkipStageRetriesAndHandlesCreateFailure(t *testing.T) {
	t.Run("transient_failure_retries_and_succeeds_even_if_ctx_canceled", func(t *testing.T) {
		db := setupTestDB(t)
		baseRepo := NewGormRepository(db)
		hRepo := &phase3HookRepo{
			Repository: baseRepo,
			onCreateStage: func(ctx context.Context, stage *TaskRunStage, attempt int) error {
				// 确认传入的是 persistenceCtx（即使父 ctx 已取消，pCtx.Err() 必须为 nil）
				require.NoError(t, ctx.Err())
				if attempt < 3 {
					return errors.New("sqlite busy")
				}
				return baseRepo.CreateStage(ctx, stage)
			},
		}

		bus := NewEventBus(32)
		hub := NewSnapshotHub(bus)
		rt := NewRuntimeManager(hRepo, bus, hub)
		defer rt.Stop()

		run := &TaskRun{ID: newRunID(), Name: "l15-retry", RunKind: string(RunKindTopology), Status: string(RunStatusRunning), CreatedAt: time.Now(), UpdatedAt: time.Now()}
		require.NoError(t, baseRepo.CreateRun(context.Background(), run))
		hub.EnsureRun(run)

		ctx, cancel := context.WithCancel(context.Background())
		cancel() // 刻意提前取消父 ctx，验证 skipStage 使用 persistenceCtx
		rtCtx := &defaultRuntimeContext{
			runID:       run.ID,
			ctx:         ctx,
			cancel:      cancel,
			repo:        hRepo,
			eventBus:    bus,
			logger:      newNoopRuntimeLogger(),
			snapshotHub: hub,
		}

		stage, persisted := rt.skipStage(rtCtx, run.ID, &StagePlan{
			Kind:  string(StageKindTopologyBuild),
			Name:  "拓扑构建",
			Order: 3,
		}, "前序解析失败")
		require.True(t, persisted)
		require.NotNil(t, stage)
		assert.Equal(t, int32(3), atomic.LoadInt32(&hRepo.createStageCount))

		dbStages, err := baseRepo.GetStagesByRun(context.Background(), run.ID)
		require.NoError(t, err)
		require.Len(t, dbStages, 1)
		assert.Equal(t, string(StageStatusSkipped), dbStages[0].Status)

		snap, ok := hub.Get(run.ID)
		require.True(t, ok)
		assert.Len(t, snap.Stages, 1)
	})

	t.Run("persistent_failure_does_not_forge_snapshot_stage", func(t *testing.T) {
		db := setupTestDB(t)
		baseRepo := NewGormRepository(db)
		hRepo := &phase3HookRepo{
			Repository: baseRepo,
			onCreateStage: func(ctx context.Context, stage *TaskRunStage, attempt int) error {
				return errors.New("disk full")
			},
		}

		bus := NewEventBus(32)
		hub := NewSnapshotHub(bus)
		rt := NewRuntimeManager(hRepo, bus, hub)
		defer rt.Stop()

		run := &TaskRun{ID: newRunID(), Name: "l15-fail", RunKind: string(RunKindTopology), Status: string(RunStatusRunning), CreatedAt: time.Now(), UpdatedAt: time.Now()}
		require.NoError(t, baseRepo.CreateRun(context.Background(), run))
		hub.EnsureRun(run)

		rtCtx := &defaultRuntimeContext{
			runID:       run.ID,
			ctx:         context.Background(),
			repo:        hRepo,
			eventBus:    bus,
			logger:      newNoopRuntimeLogger(),
			snapshotHub: hub,
		}

		stage, persisted := rt.skipStage(rtCtx, run.ID, &StagePlan{
			Kind:  string(StageKindTopologyBuild),
			Name:  "拓扑构建",
			Order: 3,
		}, "依赖失败")
		assert.False(t, persisted)
		require.NotNil(t, stage)
		assert.Equal(t, int32(3), atomic.LoadInt32(&hRepo.createStageCount))

		snap, ok := hub.Get(run.ID)
		require.True(t, ok)
		assert.Empty(t, snap.Stages, "落库失败时不得伪造 SnapshotHub 阶段记录")

		// 验证将未落库的跳过阶段传入 calculateFinalStatusWithExtras 时，既能得出正确终态（aborted）又能按 ID 去重不重复计数
		require.NoError(t, baseRepo.CreateStage(context.Background(), &TaskRunStage{
			ID: newStageID(), TaskRunID: run.ID, StageKind: string(StageKindDeviceCollect), StageOrder: 1,
			Status: string(StageStatusFailed), CreatedAt: time.Now(), UpdatedAt: time.Now(),
		}))
		finalStatus := rt.calculateFinalStatusWithExtras(rtCtx, run.ID, []TaskRunStage{*stage, *stage})
		assert.Equal(t, string(RunStatusAborted), finalStatus)
	})
}

// L-16: 验证 calculateFinalStatus 在读库瞬时失败时自动重试，在持续失败时回退 SnapshotHub，
// 仅在 DB 与快照均无阶段数据时兜底返回 failed。
func TestCalculateFinalStatusRetriesAndFallsBackToSnapshotHub(t *testing.T) {
	t.Run("retries_and_recovers_on_third_attempt", func(t *testing.T) {
		db := setupTestDB(t)
		baseRepo := NewGormRepository(db)
		hRepo := &phase3HookRepo{
			Repository: baseRepo,
			onGetStagesByRun: func(ctx context.Context, runID string, attempt int) ([]TaskRunStage, error) {
				if attempt < 3 {
					return nil, errors.New("temporary lock")
				}
				return []TaskRunStage{
					{ID: "s1", Status: string(StageStatusCompleted)},
					{ID: "s2", Status: string(StageStatusCompleted)},
				}, nil
			},
		}

		bus := NewEventBus(16)
		hub := NewSnapshotHub(bus)
		rt := NewRuntimeManager(hRepo, bus, hub)
		defer rt.Stop()

		rtCtx := &defaultRuntimeContext{runID: "r-l16-1", ctx: context.Background(), repo: hRepo, eventBus: bus, snapshotHub: hub}
		status := rt.calculateFinalStatus(rtCtx, "r-l16-1")
		assert.Equal(t, string(RunStatusCompleted), status)
		assert.Equal(t, int32(3), atomic.LoadInt32(&hRepo.getStagesCount))
	})

	t.Run("falls_back_to_snapshot_hub_when_db_persistently_fails", func(t *testing.T) {
		db := setupTestDB(t)
		baseRepo := NewGormRepository(db)
		hRepo := &phase3HookRepo{
			Repository: baseRepo,
			onGetStagesByRun: func(ctx context.Context, runID string, attempt int) ([]TaskRunStage, error) {
				return nil, errors.New("db unavailable")
			},
		}

		bus := NewEventBus(16)
		hub := NewSnapshotHub(bus)
		rt := NewRuntimeManager(hRepo, bus, hub)
		defer rt.Stop()

		run := &TaskRun{ID: "r-l16-2", Name: "fallback", RunKind: string(RunKindNormal), Status: string(RunStatusRunning)}
		hub.EnsureRun(run)
		hub.UpsertStage(run.ID, &TaskRunStage{ID: "s1", TaskRunID: run.ID, StageKind: string(StageKindDeviceCommand), StageOrder: 1, Status: string(StageStatusCompleted)})
		hub.UpsertStage(run.ID, &TaskRunStage{ID: "s2", TaskRunID: run.ID, StageKind: string(StageKindParse), StageOrder: 2, Status: string(StageStatusPartial)})

		rtCtx := &defaultRuntimeContext{runID: run.ID, ctx: context.Background(), repo: hRepo, eventBus: bus, snapshotHub: hub}
		status := rt.calculateFinalStatus(rtCtx, run.ID)
		assert.Equal(t, string(RunStatusPartial), status)
		assert.Equal(t, int32(4), atomic.LoadInt32(&hRepo.getStagesCount))
	})

	t.Run("defaults_to_failed_when_both_db_and_snapshot_unavailable", func(t *testing.T) {
		db := setupTestDB(t)
		baseRepo := NewGormRepository(db)
		hRepo := &phase3HookRepo{
			Repository: baseRepo,
			onGetStagesByRun: func(ctx context.Context, runID string, attempt int) ([]TaskRunStage, error) {
				return nil, errors.New("db unavailable")
			},
		}

		bus := NewEventBus(16)
		hub := NewSnapshotHub(bus)
		rt := NewRuntimeManager(hRepo, bus, hub)
		defer rt.Stop()

		rtCtx := &defaultRuntimeContext{runID: "r-l16-3", ctx: context.Background(), repo: hRepo, eventBus: bus, snapshotHub: hub}
		status := rt.calculateFinalStatus(rtCtx, "r-l16-3")
		assert.Equal(t, string(RunStatusFailed), status)
	})
}

// L-17: 验证采集结果持久化在 DB 事务失败或上下文取消时自动清理本次写出的全部磁盘文件，零孤儿、零残缺。
func TestCollectPersistCleansOrphanFilesOnDBErrorAndCancel(t *testing.T) {
	useTempStorageRoot(t)
	pm := config.GetPathManager()

	t.Run("db_tx_error_removes_all_written_files_and_rolls_back_rows", func(t *testing.T) {
		db := setupTestDB(t)
		require.NoError(t, db.AutoMigrate(&TaskRawOutput{}, &TaskArtifact{}))
		// 刻意删除 task_artifacts 表，令单事务第二阶段插入失败从而触发整体回滚与文件清理
		require.NoError(t, db.Migrator().DropTable(&TaskArtifact{}))

		exec := NewDeviceCollectExecutor(nil, db)
		runID := newRunID()
		rtCtx := &defaultRuntimeContext{
			runID: runID,
			ctx:   context.Background(),
		}
		results := []*executor.CommandResult{
			{CommandKey: "lldp", Command: "display lldp neighbor", Success: true, RawText: "raw-lldp", NormalizedLines: []string{"line1", "line2"}},
			{CommandKey: "version", Command: "display version", Success: true, RawText: "raw-ver", NormalizedLines: []string{"v1"}},
		}

		count, err := exec.persistCollectedOutputs(rtCtx, "st-1", "u-1", "10.1.1.1", results, nil, pm)
		require.Error(t, err)
		assert.Equal(t, 0, count)

		// 断言两阶段写出的 4 个磁盘文件已全部清理
		for _, r := range results {
			rawPath := pm.GetDiscoveryRawFilePath(runID, "10.1.1.1", r.CommandKey+"_raw")
			normPath := pm.GetDiscoveryNormalizedFilePath(runID, "10.1.1.1", r.CommandKey)
			_, statRaw := os.Stat(rawPath)
			_, statNorm := os.Stat(normPath)
			assert.True(t, os.IsNotExist(statRaw), "DB 事务失败后不应残留 raw 孤儿文件: %s", rawPath)
			assert.True(t, os.IsNotExist(statNorm), "DB 事务失败后不应残留 normalized 孤儿文件: %s", normPath)
		}

		// 断言 TaskRawOutput 也因单事务回滚而保持 0 行
		var rawCount int64
		require.NoError(t, db.Model(&TaskRawOutput{}).Where("task_run_id = ?", runID).Count(&rawCount).Error)
		assert.Equal(t, int64(0), rawCount)
	})

	t.Run("mid_write_cancel_removes_already_written_orphan_files", func(t *testing.T) {
		db := setupTestDB(t)
		require.NoError(t, db.AutoMigrate(&TaskRawOutput{}, &TaskArtifact{}))

		exec := NewDeviceCollectExecutor(nil, db)
		runID := newRunID()
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()

		// 自定义 RuntimeContext：第 1 次循环允许完成第一条命令写盘，第 2 次检查时触发取消，验证已写磁盘文件被彻底清理
		rtCtx := &midCancelRuntimeContext{
			defaultRuntimeContext: &defaultRuntimeContext{
				runID:  runID,
				ctx:    ctx,
				cancel: cancel,
			},
			cancelOnCheck: 2,
		}
		results := []*executor.CommandResult{
			{CommandKey: "arp", Command: "display arp", Success: true, RawText: "raw-arp", NormalizedLines: []string{"a1"}},
			{CommandKey: "lldp", Command: "display lldp", Success: true, RawText: "raw-lldp", NormalizedLines: []string{"l1"}},
		}

		count, err := exec.persistCollectedOutputs(rtCtx, "st-2", "u-2", "10.1.1.2", results, nil, pm)
		require.ErrorIs(t, err, context.Canceled)
		assert.Equal(t, 0, count)

		// 第 1 条命令已经写盘的文件必须被 cleanupFiles 删除，零孤儿文件
		rawPath := pm.GetDiscoveryRawFilePath(runID, "10.1.1.2", "arp_raw")
		normPath := pm.GetDiscoveryNormalizedFilePath(runID, "10.1.1.2", "arp")
		_, statRaw := os.Stat(rawPath)
		_, statNorm := os.Stat(normPath)
		assert.True(t, os.IsNotExist(statRaw), "写盘中途取消必须清理第 1 条命令的 raw 孤儿文件")
		assert.True(t, os.IsNotExist(statNorm), "写盘中途取消必须清理第 1 条命令的 normalized 孤儿文件")

		var rawCount int64
		require.NoError(t, db.Model(&TaskRawOutput{}).Where("task_run_id = ?", runID).Count(&rawCount).Error)
		assert.Equal(t, int64(0), rawCount)
	})
}

type midCancelRuntimeContext struct {
	*defaultRuntimeContext
	checks        int32
	cancelOnCheck int32
}

func (c *midCancelRuntimeContext) IsCancelled() bool {
	n := atomic.AddInt32(&c.checks, 1)
	if n >= c.cancelOnCheck {
		c.cancel()
		return true
	}
	return c.defaultRuntimeContext.IsCancelled()
}

// L-18: 验证非成功终态（cancelled/failed/aborted）不强行将 Run.Progress 设为 100%，
// 而是精确反映各 Stage 的实际完成百分比；completed/partial 仍为 100%。
func TestFinishRunProgressReflectsActualCompletionForCancelledAndFailed(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	bus := NewEventBus(32)
	hub := NewSnapshotHub(bus)
	rt := NewRuntimeManager(repo, bus, hub)
	defer rt.Stop()

	// 场景 1: 2 阶段任务，Stage1 已完成(100%)，Stage2 共 4 个 Unit（2 完成 + 2 运行中被取消 => 50%）
	// handleCancellation 先收敛 Stage2 -> 50%，再写 Run 取消终态 -> (100+50)/2 = 75%
	now := time.Now()
	runCancel := &TaskRun{ID: newRunID(), Name: "l18-cancel", RunKind: string(RunKindTopology), Status: string(RunStatusRunning), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, repo.CreateRun(context.Background(), runCancel))
	hub.EnsureRun(runCancel)

	st1 := &TaskRunStage{ID: newStageID(), TaskRunID: runCancel.ID, StageKind: string(StageKindDeviceCollect), StageName: "采集", StageOrder: 1, Status: string(StageStatusCompleted), Progress: 100, TotalUnits: 2, CompletedUnits: 2, SuccessUnits: 2, CreatedAt: now, UpdatedAt: now}
	st2 := &TaskRunStage{ID: newStageID(), TaskRunID: runCancel.ID, StageKind: string(StageKindParse), StageName: "解析", StageOrder: 2, Status: string(StageStatusRunning), Progress: 50, TotalUnits: 4, CompletedUnits: 2, SuccessUnits: 2, CreatedAt: now, UpdatedAt: now}
	require.NoError(t, repo.CreateStage(context.Background(), st1))
	require.NoError(t, repo.CreateStage(context.Background(), st2))

	for i := 0; i < 4; i++ {
		uStatus := string(UnitStatusCompleted)
		if i >= 2 {
			uStatus = string(UnitStatusRunning)
		}
		require.NoError(t, repo.CreateUnit(context.Background(), &TaskRunUnit{
			ID: newUnitID(), TaskRunID: runCancel.ID, TaskRunStageID: st2.ID, UnitKind: string(UnitKindDevice),
			TargetType: "device_ip", TargetKey: fmt.Sprintf("10.0.1.%d", i+1), Status: uStatus, CreatedAt: now, UpdatedAt: now,
		}))
	}

	cCtx, cancel := context.WithCancel(context.Background())
	cancel()
	rtCtx := &defaultRuntimeContext{runID: runCancel.ID, ctx: cCtx, cancel: cancel, repo: repo, eventBus: bus, logger: newNoopRuntimeLogger(), snapshotHub: hub}
	rt.handleCancellation(rtCtx, runCancel.ID)

	gotRun, err := repo.GetRun(context.Background(), runCancel.ID)
	require.NoError(t, err)
	assert.Equal(t, string(RunStatusCancelled), gotRun.Status)
	assert.Equal(t, 75, gotRun.Progress, "取消终态应反映 Stage 平均真实完成度 75%，而非 100%")

	// 场景 2: 真实 abortPlanWithRemainingStages（3 阶段拓扑，Stage1 全量失败，Stage2/3 未启动即中止 => Stage2/3 落 skipped，Run.Progress = 0%）
	runAbort := &TaskRun{ID: newRunID(), Name: "l18-abort", RunKind: string(RunKindTopology), Status: string(RunStatusRunning), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, repo.CreateRun(context.Background(), runAbort))
	hub.EnsureRun(runAbort)
	abortSt1 := &TaskRunStage{ID: newStageID(), TaskRunID: runAbort.ID, StageKind: string(StageKindDeviceCollect), StageName: "采集", StageOrder: 1, Status: string(StageStatusRunning), TotalUnits: 2, CreatedAt: now, UpdatedAt: now}
	require.NoError(t, repo.CreateStage(context.Background(), abortSt1))
	require.NoError(t, repo.CreateUnit(context.Background(), &TaskRunUnit{ID: newUnitID(), TaskRunID: runAbort.ID, TaskRunStageID: abortSt1.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.2.1", Status: string(UnitStatusFailed), CreatedAt: now, UpdatedAt: now}))
	require.NoError(t, repo.CreateUnit(context.Background(), &TaskRunUnit{ID: newUnitID(), TaskRunID: runAbort.ID, TaskRunStageID: abortSt1.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.2.2", Status: string(UnitStatusPending), CreatedAt: now, UpdatedAt: now}))

	rtCtxAbort := &defaultRuntimeContext{runID: runAbort.ID, ctx: context.Background(), repo: repo, eventBus: bus, logger: newNoopRuntimeLogger(), snapshotHub: hub}
	rt.abortPlanWithRemainingStages(rtCtxAbort, runAbort.ID, "采集全量失败", []StagePlan{
		{Kind: string(StageKindParse), Name: "解析", Order: 2},
		{Kind: string(StageKindTopologyBuild), Name: "建图", Order: 3},
	}, 3)

	gotAbort, err := repo.GetRun(context.Background(), runAbort.ID)
	require.NoError(t, err)
	assert.Equal(t, string(RunStatusAborted), gotAbort.Status)
	assert.Equal(t, 0, gotAbort.Progress, "全量失败触发多阶段中止时不应跳变 100%")
	abortStages, err := repo.GetStagesByRun(context.Background(), runAbort.ID)
	require.NoError(t, err)
	require.Len(t, abortStages, 3, "abortPlan 应将剩余未执行阶段记为 skipped")
	assert.Equal(t, string(StageStatusFailed), abortStages[0].Status)
	assert.Equal(t, 0, abortStages[0].Progress)
	assert.Equal(t, string(StageStatusSkipped), abortStages[1].Status)
	assert.Equal(t, string(StageStatusSkipped), abortStages[2].Status)

	// 场景 3: 多阶段任务在阶段间隙取消（Stage1 已 100%，Stage2/3 尚未创建，plannedStages=3 => Run.Progress = 33%）
	runInterStage := &TaskRun{ID: newRunID(), Name: "l18-interstage-cancel", RunKind: string(RunKindTopology), Status: string(RunStatusRunning), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, repo.CreateRun(context.Background(), runInterStage))
	require.NoError(t, repo.CreateStage(context.Background(), &TaskRunStage{ID: newStageID(), TaskRunID: runInterStage.ID, StageKind: string(StageKindDeviceCollect), StageOrder: 1, Status: string(StageStatusCompleted), Progress: 100, CreatedAt: now, UpdatedAt: now}))
	interCtx, interCancel := context.WithCancel(context.Background())
	interCancel()
	rtCtxInter := &defaultRuntimeContext{runID: runInterStage.ID, ctx: interCtx, cancel: interCancel, repo: repo, eventBus: bus, logger: newNoopRuntimeLogger(), snapshotHub: hub}
	rt.handleCancellationWithPlannedStages(rtCtxInter, runInterStage.ID, 3)

	gotInter, err := repo.GetRun(context.Background(), runInterStage.ID)
	require.NoError(t, err)
	assert.Equal(t, string(RunStatusCancelled), gotInter.Status)
	assert.Equal(t, 33, gotInter.Progress, "3 阶段任务仅完成第 1 阶段即取消，进度应为 33% 而非 100%")

	// 场景 4: 物化中途取消（计划 5 个 Unit，仅物化 2 个：1 完成 + 1 运行中 => Stage.Progress = 20%）
	runMat := &TaskRun{ID: newRunID(), Name: "l18-mat-cancel", RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, repo.CreateRun(context.Background(), runMat))
	matSt := &TaskRunStage{ID: newStageID(), TaskRunID: runMat.ID, StageKind: string(StageKindDeviceCommand), StageOrder: 1, Status: string(StageStatusRunning), TotalUnits: 5, CreatedAt: now, UpdatedAt: now}
	require.NoError(t, repo.CreateStage(context.Background(), matSt))
	require.NoError(t, repo.CreateUnit(context.Background(), &TaskRunUnit{ID: newUnitID(), TaskRunID: runMat.ID, TaskRunStageID: matSt.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.3.1", Status: string(UnitStatusCompleted), CreatedAt: now, UpdatedAt: now}))
	require.NoError(t, repo.CreateUnit(context.Background(), &TaskRunUnit{ID: newUnitID(), TaskRunID: runMat.ID, TaskRunStageID: matSt.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.3.2", Status: string(UnitStatusRunning), CreatedAt: now, UpdatedAt: now}))
	matCtx, matCancel := context.WithCancel(context.Background())
	matCancel()
	rtCtxMat := &defaultRuntimeContext{runID: runMat.ID, ctx: matCtx, cancel: matCancel, repo: repo, eventBus: bus, logger: newNoopRuntimeLogger(), snapshotHub: hub}
	rt.reconcileCancelledStage(rtCtxMat, NewErrorHandler(runMat.ID), matSt.ID)
	gotMatSt, err := repo.GetStage(context.Background(), matSt.ID)
	require.NoError(t, err)
	assert.Equal(t, 20, gotMatSt.Progress, "物化中途取消必须以计划 TotalUnits=5 为分母计算真实进度 20%")

	// 场景 5: completed 仍应置 100%
	runDone := &TaskRun{ID: newRunID(), Name: "l18-done", RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, repo.CreateRun(context.Background(), runDone))
	rtCtxDone := &defaultRuntimeContext{runID: runDone.ID, ctx: context.Background(), repo: repo, eventBus: bus, logger: newNoopRuntimeLogger(), snapshotHub: hub}
	finishRunWithStatus(NewErrorHandler(runDone.ID), rtCtxDone, string(RunStatusCompleted), "正常收口")

	gotDone, err := repo.GetRun(context.Background(), runDone.ID)
	require.NoError(t, err)
	assert.Equal(t, 100, gotDone.Progress)
}

// L-19: 验证 ListRuns / ListRunsFiltered 使用批量 Stage 查询，50 条运行记录的总 SQL 查询次数严格 <= 2。
func TestListRunsUsesBatchStageQuery(t *testing.T) {
	db := setupTestDB(t)
	svc := NewTaskExecutionService(db, nil)
	ctx := context.Background()

	now := time.Now()
	const runCount = 50
	for i := 0; i < runCount; i++ {
		runID := newRunID()
		require.NoError(t, svc.repo.CreateRun(ctx, &TaskRun{
			ID:          runID,
			TaskGroupID: uint(i%5 + 1),
			Name:        fmt.Sprintf("batch-run-%d", i),
			RunKind:     string(RunKindNormal),
			Status:      string(RunStatusCompleted),
			Progress:    100,
			CreatedAt:   now.Add(time.Duration(i) * time.Second),
			UpdatedAt:   now.Add(time.Duration(i) * time.Second),
		}))
		for ord := 1; ord <= 3; ord++ {
			require.NoError(t, svc.repo.CreateStage(ctx, &TaskRunStage{
				ID:         newStageID(),
				TaskRunID:  runID,
				StageKind:  string(StageKindDeviceCommand),
				StageName:  fmt.Sprintf("stage-%d", ord),
				StageOrder: ord,
				Status:     string(StageStatusCompleted),
				CreatedAt:  now,
				UpdatedAt:  now,
			}))
		}
	}

	var queryCount int64
	require.NoError(t, db.Callback().Query().Before("gorm:query").Register("test:count_queries_l19", func(_ *gorm.DB) {
		atomic.AddInt64(&queryCount, 1)
	}))

	atomic.StoreInt64(&queryCount, 0)
	summaries, err := svc.ListRuns(runCount)
	require.NoError(t, err)
	require.Len(t, summaries, runCount)
	assert.LessOrEqual(t, atomic.LoadInt64(&queryCount), int64(2), "ListRuns(50) SQL 次数必须 <= 2（1 次 Run + 1 次批量 Stage）")
	for _, s := range summaries {
		assert.Equal(t, 3, s.TotalStages)
		assert.Equal(t, 3, s.CompletedStages)
	}

	atomic.StoreInt64(&queryCount, 0)
	filtered, err := svc.ListRunsFiltered(runCount, 1, string(RunKindNormal), string(RunStatusCompleted))
	require.NoError(t, err)
	require.Len(t, filtered, 10)
	assert.LessOrEqual(t, atomic.LoadInt64(&queryCount), int64(2), "ListRunsFiltered SQL 次数必须 <= 2")
}

// L-19/H-1: 验证 ListLatestRunsByTaskGroup 正确忽略已软删除的 Run，不会在删除最新运行后丢失任务组的次新记录。
func TestListLatestRunsByTaskGroupSkipsSoftDeletedRuns(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	ctx := context.Background()

	base := time.Now().Add(-10 * time.Minute)
	run1 := &TaskRun{ID: newRunID(), TaskGroupID: 7, Name: "r1", RunKind: string(RunKindNormal), Status: string(RunStatusCompleted), CreatedAt: base, UpdatedAt: base}
	run2 := &TaskRun{ID: newRunID(), TaskGroupID: 7, Name: "r2", RunKind: string(RunKindNormal), Status: string(RunStatusFailed), CreatedAt: base.Add(5 * time.Minute), UpdatedAt: base.Add(5 * time.Minute)}
	require.NoError(t, repo.CreateRun(ctx, run1))
	require.NoError(t, repo.CreateRun(ctx, run2))

	// 删除最新一条 run2（GORM 软删除）
	require.NoError(t, repo.DeleteRun(ctx, run2.ID))

	latestMap, err := repo.ListLatestRunsByTaskGroup(ctx)
	require.NoError(t, err)
	got, ok := latestMap[7]
	require.True(t, ok, "软删除最新运行后必须回退返回未删除的次新运行")
	assert.Equal(t, run1.ID, got.ID)
}

// L-19: 验证 GetStagesByRunIDs 在超过 500 个 ID、含重复与空串时安全分片并返回完整映射。
func TestGetStagesByRunIDsChunksOver500AndDeduplicates(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	ctx := context.Background()
	now := time.Now()

	ids := make([]string, 0, 560)
	for i := 0; i < 520; i++ {
		rid := fmt.Sprintf("chunk-run-%04d", i)
		ids = append(ids, rid)
		if i == 0 || i == 519 {
			require.NoError(t, repo.CreateStage(ctx, &TaskRunStage{
				ID: newStageID(), TaskRunID: rid, StageKind: string(StageKindDeviceCommand), StageOrder: 1, Status: string(StageStatusCompleted), CreatedAt: now, UpdatedAt: now,
			}))
		}
	}
	ids = append(ids, "", ids[0], ids[519]) // 混入空串与重复 ID

	stageMap, err := repo.GetStagesByRunIDs(ctx, ids)
	require.NoError(t, err)
	assert.Len(t, stageMap[ids[0]], 1)
	assert.Len(t, stageMap[ids[519]], 1)
}

// L-21: 验证 ScheduleValidator 拒绝当前及过去时间的一次性调度，并验证 UpdateSchedule/AddSchedule 遇过期时间返回错误而不静默禁用。
func TestValidateOnceScheduleRejectsPastTime(t *testing.T) {
	v := NewScheduleValidator()

	past := time.Now().Add(-5 * time.Second)
	err := v.ValidateScheduleConfig(&models.TaskGroup{
		ScheduleEnabled: true,
		ScheduleType:    "once",
		OnceScheduledAt: &past,
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "不能早于当前时间")

	future := time.Now().Add(5 * time.Minute)
	assert.NoError(t, v.ValidateScheduleConfig(&models.TaskGroup{
		ScheduleEnabled: true,
		ScheduleType:    "once",
		OnceScheduledAt: &future,
	}))

	// 验证运行期 UpdateSchedule/AddSchedule 遇到已过期一次性调度直接返回错误且不静默篡改 DB
	db := setupTestDB(t)
	require.NoError(t, db.AutoMigrate(&models.TaskGroup{}, &TaskScheduleLog{}))
	oldDB := config.DB
	config.DB = db
	t.Cleanup(func() { config.DB = oldDB })

	svc := NewTaskExecutionService(db, nil)
	scheduler := NewTaskScheduler(NewTaskLaunchService(svc), svc.GetEventBus(), db)
	require.NoError(t, scheduler.Start())
	defer func() { _ = scheduler.Stop() }()

	expiredAt := time.Now().Add(-1 * time.Minute)
	g, err := config.CreateTaskGroup(models.TaskGroup{
		Name:            "runtime-expired-once",
		TaskType:        "normal",
		Mode:            "group",
		Items:           []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
		ScheduleEnabled: true,
		ScheduleType:    "once",
		OnceScheduledAt: &expiredAt,
	})
	require.NoError(t, err)

	require.Error(t, scheduler.AddSchedule(g.ID))
	require.Error(t, scheduler.UpdateSchedule(g.ID))
	reloaded, err := config.GetTaskGroup(g.ID)
	require.NoError(t, err)
	assert.True(t, reloaded.ScheduleEnabled, "运行期 AddSchedule/UpdateSchedule 失败时不应静默改写 DB，应交由上层回滚")
}

// L-21: 验证 TaskScheduler.Start 加载已过期的存量一次性调度时自动禁用并写入 skipped 日志与错误说明。
func TestSchedulerStartDisablesExpiredOnceSchedule(t *testing.T) {
	db := setupTestDB(t)
	require.NoError(t, db.AutoMigrate(&models.TaskGroup{}, &TaskScheduleLog{}))

	oldDB := config.DB
	config.DB = db
	t.Cleanup(func() { config.DB = oldDB })

	expiredAt := time.Now().Add(-10 * time.Minute)
	expiredGroup, err := config.CreateTaskGroup(models.TaskGroup{
		Name:            "expired-once-group",
		TaskType:        "normal",
		Mode:            "group",
		Items:           []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
		ScheduleEnabled: true,
		ScheduleType:    "once",
		OnceScheduledAt: &expiredAt,
	})
	require.NoError(t, err)

	validGroup, err := config.CreateTaskGroup(models.TaskGroup{
		Name:            "valid-cron-group",
		TaskType:        "normal",
		Mode:            "group",
		Items:           []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
		ScheduleEnabled: true,
		ScheduleType:    "cron",
		CronExpression:  "*/10 * * * *",
	})
	require.NoError(t, err)

	svc := NewTaskExecutionService(db, nil)
	launchSvc := NewTaskLaunchService(svc)
	scheduler := NewTaskScheduler(launchSvc, svc.GetEventBus(), db)

	require.NoError(t, scheduler.Start())
	defer func() { _ = scheduler.Stop() }()

	// 仅合法 cron 任务组应注册进 s.jobs，过期一次性调度不应驻留且不计入 ScheduledCount
	status := scheduler.GetStatus()
	assert.Equal(t, 1, status.ScheduledCount)
	_, okValid := scheduler.GetScheduleInfo(validGroup.ID)
	assert.True(t, okValid)
	_, okExpired := scheduler.GetScheduleInfo(expiredGroup.ID)
	assert.False(t, okExpired)

	// DB 中该过期任务组已被自动禁用并附带原因
	reloaded, err := config.GetTaskGroup(expiredGroup.ID)
	require.NoError(t, err)
	assert.False(t, reloaded.ScheduleEnabled)
	assert.Nil(t, reloaded.NextRunAt)
	assert.Equal(t, "计划时间已过，未执行", reloaded.ScheduleError)

	// 应记录一条 status="skipped" 的调度日志
	logs, err := scheduler.ListScheduleLogs(expiredGroup.ID, 10)
	require.NoError(t, err)
	require.Len(t, logs, 1)
	assert.Equal(t, "skipped", logs[0].Status)
	assert.Contains(t, logs[0].SkipReason, "计划时间已过")
}

// L-22: 验证 ListScheduleLogs(0, limit) 返回全部任务组日志，CleanupScheduleLogs 按保留天数与最大行数双限裁剪。
func TestListScheduleLogsAllAndCleanupRetention(t *testing.T) {
	db := setupTestDB(t)
	require.NoError(t, db.AutoMigrate(&TaskScheduleLog{}))

	scheduler := NewTaskScheduler(nil, nil, db)
	now := time.Now()

	// 写入 5 条超过 30 天的旧日志 + 15 条近期日志（分散在 3 个任务组）
	for i := 0; i < 5; i++ {
		require.NoError(t, db.Create(&TaskScheduleLog{
			TaskGroupID:   uint(i%3 + 1),
			TaskGroupName: fmt.Sprintf("old-%d", i),
			TriggeredAt:   now.AddDate(0, 0, -(35 + i)),
			Status:        "triggered",
			CreatedAt:     now,
		}).Error)
	}
	for i := 0; i < 15; i++ {
		require.NoError(t, db.Create(&TaskScheduleLog{
			TaskGroupID:   uint(i%3 + 1),
			TaskGroupName: fmt.Sprintf("recent-%d", i),
			TriggeredAt:   now.Add(-time.Duration(15-i) * time.Minute),
			Status:        "triggered",
			CreatedAt:     now,
		}).Error)
	}

	// taskGroupID == 0 返回全部 20 条
	allLogs, err := scheduler.ListScheduleLogs(0, 100)
	require.NoError(t, err)
	assert.Len(t, allLogs, 20)

	// 按具体 taskGroupID 过滤仍正常
	group2Logs, err := scheduler.ListScheduleLogs(2, 100)
	require.NoError(t, err)
	assert.NotEmpty(t, group2Logs)
	for _, item := range group2Logs {
		assert.Equal(t, uint(2), item.TaskGroupID)
	}

	// 执行双限清理：保留 30 天内、最多保留最新 10 条 => 应删除 5 条过期 + 5 条超出上限 = 10 条
	deleted, err := scheduler.CleanupScheduleLogs(30, 10)
	require.NoError(t, err)
	assert.Equal(t, int64(10), deleted)

	remaining, err := scheduler.ListScheduleLogs(0, 100)
	require.NoError(t, err)
	require.Len(t, remaining, 10)
	// 验证保留下来的全部是最新的 recent-5 ~ recent-14（倒序排列，首条为 recent-14）
	assert.Equal(t, "recent-14", remaining[0].TaskGroupName)
	assert.Equal(t, "recent-5", remaining[9].TaskGroupName)
}
