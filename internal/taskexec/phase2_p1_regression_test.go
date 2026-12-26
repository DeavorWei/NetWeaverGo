package taskexec

import (
	"context"
	"fmt"
	"sync"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// L-06: 验证 UpdateRun/UpdateStage/UpdateUnit 对不存在 ID 返回 ErrEntityNotFound，对同值更新仍返回 nil。
func TestRepositoryUpdateNonExistentReturnsNotFound(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	ctx := context.Background()

	// 不存在的记录必须返回 ErrEntityNotFound（且兼容 IsNotFoundError）
	err := repo.UpdateRun(ctx, "missing-run", &RunPatch{Status: strPtr(string(RunStatusFailed))})
	require.Error(t, err)
	assert.ErrorIs(t, err, ErrEntityNotFound)
	assert.True(t, IsNotFoundError(err))

	err = repo.UpdateStage(ctx, "missing-stage", &StagePatch{Status: strPtr(string(StageStatusFailed))})
	require.Error(t, err)
	assert.ErrorIs(t, err, ErrEntityNotFound)

	err = repo.UpdateUnit(ctx, "missing-unit", &UnitPatch{Status: strPtr(string(UnitStatusFailed))})
	require.Error(t, err)
	assert.ErrorIs(t, err, ErrEntityNotFound)

	// nil patch 与空 patch 返回 nil
	assert.NoError(t, repo.UpdateRun(ctx, "missing-run", nil))
	assert.NoError(t, repo.UpdateStage(ctx, "missing-stage", nil))
	assert.NoError(t, repo.UpdateUnit(ctx, "missing-unit", nil))

	// 已存在记录同值更新在 SQLite 下 RowsAffected == 1，返回 nil
	run := &TaskRun{ID: newRunID(), Name: "l06-run", RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	require.NoError(t, repo.CreateRun(ctx, run))
	assert.NoError(t, repo.UpdateRun(ctx, run.ID, &RunPatch{Status: strPtr(string(RunStatusRunning))}))
}

// L-06: 验证 DeleteRun 与 DeleteAllRunsBatch 在事务内原子拒绝删除 pending/running 活跃运行。
func TestDeleteRunAndBatchRefuseActiveRuns(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	ctx := context.Background()

	activeRun := &TaskRun{ID: newRunID(), Name: "active-run", RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	doneRun := &TaskRun{ID: newRunID(), Name: "done-run", RunKind: string(RunKindNormal), Status: string(RunStatusCompleted), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	require.NoError(t, repo.CreateRun(ctx, activeRun))
	require.NoError(t, repo.CreateRun(ctx, doneRun))

	err := repo.DeleteRun(ctx, activeRun.ID)
	require.ErrorIs(t, err, ErrCannotDeleteActiveRun)

	err = repo.DeleteAllRunsBatch(ctx)
	require.ErrorIs(t, err, ErrCannotDeleteActiveRun)

	// 终态记录可正常删除
	require.NoError(t, repo.DeleteRun(ctx, doneRun.ID))
	_, getErr := repo.GetRun(ctx, doneRun.ID)
	assert.Error(t, getErr)

	// 活跃记录转为终态后允许批量清空
	require.NoError(t, repo.UpdateRun(ctx, activeRun.ID, &RunPatch{Status: strPtr(string(RunStatusCompleted))}))
	require.NoError(t, repo.DeleteAllRunsBatch(ctx))
}

// L-11: 验证 SnapshotHub 按 TTL 与 maxTerminalSnapshots 淘汰旧终态快照，且不误删活跃快照。
func TestSnapshotHubEvictsExpiredAndExcessTerminalRuns(t *testing.T) {
	hub := NewSnapshotHub(nil)
	hub.SetEvictionPolicy(10*time.Minute, 3)

	base := time.Now()
	// 1 个活跃运行 + 5 个终态运行（其中 1 个已过 TTL）
	active := &TaskRun{ID: "run-active", Name: "active", RunKind: string(RunKindNormal), Status: string(RunStatusRunning)}
	hub.EnsureRun(active)

	for i := 1; i <= 5; i++ {
		id := fmt.Sprintf("run-done-%d", i)
		r := &TaskRun{ID: id, Name: id, RunKind: string(RunKindNormal), Status: string(RunStatusCompleted)}
		hub.EnsureRun(r)
		hub.mu.Lock()
		if i == 1 {
			hub.terminalAt[id] = base.Add(-20 * time.Minute) // 超出 TTL
		} else {
			hub.terminalAt[id] = base.Add(time.Duration(i) * time.Second)
		}
		hub.mu.Unlock()
	}

	evicted := hub.EvictExpired(base.Add(1 * time.Minute))
	assert.Equal(t, 2, evicted, "应淘汰 1 个过 TTL + 1 个超容量最旧终态")

	_, okActive := hub.Get("run-active")
	assert.True(t, okActive, "活跃运行快照绝不可被淘汰")
	_, ok1 := hub.Get("run-done-1")
	assert.False(t, ok1)
	_, ok2 := hub.Get("run-done-2")
	assert.False(t, ok2)
	for i := 3; i <= 5; i++ {
		_, ok := hub.Get(fmt.Sprintf("run-done-%d", i))
		assert.True(t, ok, "最近 3 个终态快照应保留")
	}
}

// L-11: 验证快照从内存淘汰后，RuntimeManager.GetSnapshot 能自动回源 DB 完整重建只读快照。
func TestGetSnapshotFallsBackToDBAfterEviction(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(16)
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)
	defer runtime.Stop()

	now := time.Now()
	run := &TaskRun{
		ID:         newRunID(),
		Name:       "db-fallback-run",
		RunKind:    string(RunKindNormal),
		Status:     string(RunStatusCompleted),
		Progress:   100,
		StartedAt:  &now,
		FinishedAt: &now,
		CreatedAt:  now,
		UpdatedAt:  now,
	}
	require.NoError(t, repo.CreateRun(context.Background(), run))
	stage := &TaskRunStage{
		ID:             newStageID(),
		TaskRunID:      run.ID,
		StageKind:      string(StageKindDeviceCommand),
		StageName:      "命令执行",
		StageOrder:     1,
		Status:         string(StageStatusCompleted),
		TotalUnits:     1,
		CompletedUnits: 1,
		SuccessUnits:   1,
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	require.NoError(t, repo.CreateStage(context.Background(), stage))
	unit := &TaskRunUnit{
		ID:             newUnitID(),
		TaskRunID:      run.ID,
		TaskRunStageID: stage.ID,
		UnitKind:       string(UnitKindDevice),
		TargetType:     "device_ip",
		TargetKey:      "10.10.0.1",
		Status:         string(UnitStatusCompleted),
		DetailLogPath:  "/tmp/10.10.0.1.log",
		CreatedAt:      now,
		UpdatedAt:      now,
	}
	require.NoError(t, repo.CreateUnit(context.Background(), unit))

	// 确保缓存中不存在该快照
	snapshotHub.RemoveRun(run.ID)
	_, inMem := snapshotHub.Get(run.ID)
	assert.False(t, inMem)

	snap, err := runtime.GetSnapshot(run.ID)
	require.NoError(t, err)
	require.NotNil(t, snap)
	assert.Equal(t, run.ID, snap.RunID)
	assert.Equal(t, string(RunStatusCompleted), snap.Status)
	require.Len(t, snap.Stages, 1)
	require.Len(t, snap.Units, 1)
	assert.Equal(t, "/tmp/10.10.0.1.log", snap.Units[0].DetailLogPath)
}

// L-14: 验证 SnapshotHub.Update 在 refreshSnapshot 用较小的 DB LastRunSeq 重建快照时，
// 保持 LastRunSeq 严格单调递增，避免前端因 delta.seq <= currentSeq 丢弃终态快照。
func TestSnapshotHubUpdatePreservesMonotonicLastRunSeq(t *testing.T) {
	hub := NewSnapshotHub(nil)
	runID := "l14-seq-run"
	hub.EnsureRun(&TaskRun{ID: runID, Name: "seq-test", RunKind: string(RunKindNormal), Status: string(RunStatusRunning)})

	// 模拟大量内存 Patch 将 LastRunSeq 推高到 > 20（但 DB 的 last_run_seq 仍落后为 3）
	for i := 1; i <= 25; i++ {
		p := i
		hub.ApplyRunPatchStatus(runID, &RunPatch{Progress: &p})
	}
	beforeSnap, ok := hub.Get(runID)
	require.True(t, ok)
	require.Greater(t, beforeSnap.LastRunSeq, uint64(20))

	// 模拟终态 refreshSnapshot 从 DB 构建的快照（LastRunSeq 落后于内存）
	dbBuilt := &ExecutionSnapshot{
		RunID:      runID,
		TaskName:   "seq-test",
		RunKind:    string(RunKindNormal),
		Status:     string(RunStatusCompleted),
		Progress:   100,
		LastRunSeq: 3,
	}
	hub.Update(runID, dbBuilt)

	assert.Greater(t, dbBuilt.LastRunSeq, beforeSnap.LastRunSeq, "Update 后的 LastRunSeq 必须严格大于旧值")

	delta, ok := hub.BuildDelta(runID)
	require.True(t, ok)
	require.NotNil(t, delta.Snapshot, "Update 后 BuildDelta 应下发全量快照")
	assert.Equal(t, string(RunStatusCompleted), delta.Snapshot.Status)
	assert.Greater(t, delta.Seq, beforeSnap.LastRunSeq)
}

// L-14: 验证 pendingOps 超过上限后清空队列并标记强制全量同步，防止未订阅多任务场景下内存无限增长。
func TestSnapshotHubPendingOpsOverflowTriggersFullSnapshot(t *testing.T) {
	hub := NewSnapshotHub(nil)
	hub.SetMaxPendingOps(10)

	runID := "l14-overflow-run"
	hub.EnsureRun(&TaskRun{ID: runID, Name: "overflow", RunKind: string(RunKindNormal), Status: string(RunStatusRunning)})

	for i := 1; i <= 50; i++ {
		p := i
		hub.ApplyRunPatchStatus(runID, &RunPatch{Progress: &p})
	}

	hub.mu.RLock()
	assert.Empty(t, hub.pendingOps[runID], "溢出后应清空 pendingOps 而非继续增长")
	assert.True(t, hub.forceFullSync[runID], "溢出后应标记 forceFullSync")
	hub.mu.RUnlock()

	delta, ok := hub.BuildDelta(runID)
	require.True(t, ok)
	require.NotNil(t, delta.Snapshot, "溢出后的 BuildDelta 必须返回全量快照而非断层增量")
	assert.Empty(t, delta.Ops)
}

// L-13: 验证 AsyncTaskEventProjector 异步批写并在 Flush 后确保全部事件和最大 runSeq 落库。
func TestAsyncEventProjectorBatchWriteAndFlush(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	run := &TaskRun{ID: newRunID(), Name: "async-proj", RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	require.NoError(t, repo.CreateRun(context.Background(), run))

	projector := NewAsyncTaskEventProjector(repo)
	defer projector.Close()
	handler := projector.Handler()

	const total = 150
	var wg sync.WaitGroup
	for i := 1; i <= total; i++ {
		wg.Add(1)
		go func(seq int) {
			defer wg.Done()
			ev := NewTaskEvent(run.ID, EventTypeLog, fmt.Sprintf("msg-%d", seq)).
				WithPayload("runSeq", uint64(seq))
			handler(ev)
		}(i)
	}
	wg.Wait()

	require.NoError(t, projector.Flush(context.Background()))

	events, err := repo.GetEventsByRun(context.Background(), run.ID, 200)
	require.NoError(t, err)
	assert.Len(t, events, total)

	gotRun, err := repo.GetRun(context.Background(), run.ID)
	require.NoError(t, err)
	assert.Equal(t, uint64(total), gotRun.LastRunSeq)
}

// L-13: 验证 EventBus.EmitSync 关闭后返回 ErrEventBusClosed。
func TestEventBusEmitSyncReturnsClosedError(t *testing.T) {
	bus := NewEventBus(16)
	bus.Start()
	bus.Stop()
	err := bus.EmitSync(NewTaskEvent("r1", EventTypeRunFinished, "done"))
	assert.ErrorIs(t, err, ErrEventBusClosed)
}

// L-13: 验证 EventBus.Flush 可排空在途异步事件，确保关键终态事件不会先于早期高频事件被消费。
func TestEventBusFlushDrainsBeforeTerminalEvent(t *testing.T) {
	bus := NewEventBus(64)
	var (
		mu       sync.Mutex
		received []EventType
	)
	bus.Subscribe(func(ev *TaskEvent) {
		if ev.Type == EventTypeLog {
			time.Sleep(5 * time.Millisecond)
		}
		mu.Lock()
		received = append(received, ev.Type)
		mu.Unlock()
	})
	bus.Start()
	defer bus.Stop()

	for i := 0; i < 5; i++ {
		bus.Emit(NewTaskEvent("r-flush", EventTypeLog, "log"))
	}
	require.NoError(t, bus.Flush(context.Background()))
	require.NoError(t, bus.EmitSync(NewTaskEvent("r-flush", EventTypeRunFinished, "done")))

	mu.Lock()
	defer mu.Unlock()
	require.Len(t, received, 6)
	assert.Equal(t, EventTypeRunFinished, received[len(received)-1], "Flush 后 EmitSync 终态事件必须严格排在已入队异步事件之后")
}

// L-13: 压力验证 EventBus.Flush 与 Stop()、AsyncTaskEventProjector.Flush 与 Close() 高频并发时永不死锁挂起。
func TestEventBusAndProjectorFlushConcurrentWithStopNeverHangs(t *testing.T) {
	for iter := 0; iter < 50; iter++ {
		bus := NewEventBus(32)
		bus.Subscribe(func(ev *TaskEvent) {})
		bus.Start()

		for i := 0; i < 8; i++ {
			bus.Emit(NewTaskEvent("r-race", EventTypeLog, "msg"))
		}

		done := make(chan struct{})
		go func() {
			defer close(done)
			var wg sync.WaitGroup
			for j := 0; j < 4; j++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					_ = bus.Flush(context.Background())
				}()
			}
			bus.Stop()
			wg.Wait()
		}()

		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatalf("EventBus Flush 与 Stop 并发发生挂起 (iter=%d)", iter)
		}
	}

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	run := &TaskRun{ID: newRunID(), Name: "proj-race", RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	require.NoError(t, repo.CreateRun(context.Background(), run))

	for iter := 0; iter < 30; iter++ {
		proj := NewAsyncTaskEventProjector(repo)
		h := proj.Handler()
		for i := 0; i < 8; i++ {
			h(NewTaskEvent(run.ID, EventTypeLog, fmt.Sprintf("iter-%d-%d", iter, i)))
		}

		done := make(chan struct{})
		go func() {
			defer close(done)
			var wg sync.WaitGroup
			for j := 0; j < 4; j++ {
				wg.Add(1)
				go func() {
					defer wg.Done()
					_ = proj.Flush(context.Background())
				}()
			}
			proj.Close()
			wg.Wait()
		}()

		select {
		case <-done:
		case <-time.After(2 * time.Second):
			t.Fatalf("AsyncTaskEventProjector Flush 与 Close 并发发生挂起 (iter=%d)", iter)
		}
	}
}

// L-14: 验证 emitTerminalSnapshot 保留 forceFullSync 标记，且 DB 重建的快照保留 MetricsJSON。
func TestEmitTerminalSnapshotPreservesForceFullSyncAndMetricsJSON(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	bus := NewEventBus(32)
	bus.Start()
	hub := NewSnapshotHub(bus)
	runtime := NewRuntimeManager(repo, bus, hub)
	defer runtime.Stop()

	now := time.Now()
	run := &TaskRun{
		ID:          newRunID(),
		Name:        "metrics-run",
		RunKind:     string(RunKindNormal),
		Status:      string(RunStatusCompleted),
		Progress:    100,
		MetricsJSON: `{"devices":3}`,
		StartedAt:   &now,
		FinishedAt:  &now,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	require.NoError(t, repo.CreateRun(context.Background(), run))

	rtCtx := &defaultRuntimeContext{
		ctx:         context.Background(),
		runID:       run.ID,
		repo:        repo,
		eventBus:    bus,
		snapshotHub: hub,
	}
	runtime.emitTerminalSnapshot(rtCtx, string(RunStatusCompleted))

	// 验证 emitTerminalSnapshot 没有消费掉 forceFullSync：随后 EventBridge 调用 BuildDelta 应仍收到全量终态快照
	delta, ok := hub.BuildDelta(run.ID)
	require.True(t, ok)
	require.NotNil(t, delta.Snapshot, "emitTerminalSnapshot 不应提前消费掉 forceFullSync")
	assert.Equal(t, string(RunStatusCompleted), delta.Snapshot.Status)
	assert.Equal(t, `{"devices":3}`, delta.Snapshot.MetricsJSON)
}

// L-06: 验证 DeleteRunsByKind / DeleteRunsByTaskGroup / DeleteAllRuns 均在单事务内原子拒绝活跃运行。
func TestDeleteRunsByKindAndTaskGroupRefuseActiveRuns(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	ctx := context.Background()

	active := &TaskRun{
		ID:          newRunID(),
		TaskGroupID: 42,
		Name:        "active-tg",
		RunKind:     string(RunKindTopology),
		Status:      string(RunStatusPending),
		CreatedAt:   time.Now(),
		UpdatedAt:   time.Now(),
	}
	done := &TaskRun{
		ID:          newRunID(),
		TaskGroupID: 42,
		Name:        "done-tg",
		RunKind:     string(RunKindTopology),
		Status:      string(RunStatusCompleted),
		CreatedAt:   time.Now(),
		UpdatedAt:   time.Now(),
	}
	require.NoError(t, repo.CreateRun(ctx, active))
	require.NoError(t, repo.CreateRun(ctx, done))

	assert.ErrorIs(t, repo.DeleteRunsByKind(ctx, string(RunKindTopology)), ErrCannotDeleteActiveRun)
	assert.ErrorIs(t, repo.DeleteRunsByTaskGroup(ctx, 42), ErrCannotDeleteActiveRun)
	assert.ErrorIs(t, repo.DeleteAllRuns(ctx), ErrCannotDeleteActiveRun)

	// 确认 done 记录因事务拒绝而未被部分误删
	_, err := repo.GetRun(ctx, done.ID)
	assert.NoError(t, err)
}

// L-10 兜底: 验证任务组已被删除时，调度器触发后自动摘除幽灵调度任务不再周期报错。
func TestSchedulerAutoRemovesMissingTaskGroup(t *testing.T) {
	db := setupTestDB(t)
	require.NoError(t, db.AutoMigrate(&models.TaskGroup{}))

	oldDB := config.DB
	config.DB = db
	t.Cleanup(func() { config.DB = oldDB })

	svc := NewTaskExecutionService(db, nil)
	launchSvc := NewTaskLaunchService(svc)
	scheduler := NewTaskScheduler(launchSvc, svc.GetEventBus(), db)

	const deletedGroupID uint = 99999
	job := &scheduledTaskGroup{
		TaskGroupID:   deletedGroupID,
		TaskGroupName: "已删除任务组",
		CronExpr:      "*/5 * * * *",
		ScheduleType:  "cron",
	}
	scheduler.mu.Lock()
	scheduler.jobs[deletedGroupID] = job
	scheduler.mu.Unlock()

	execFn := scheduler.createExecuteFunc(job)
	execFn()

	_, exists := scheduler.GetScheduleInfo(deletedGroupID)
	assert.False(t, exists, "任务组不存在时调度器应自动注销内存中的幽灵调度任务")
}
