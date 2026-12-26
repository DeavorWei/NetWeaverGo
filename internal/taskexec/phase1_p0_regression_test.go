package taskexec

import (
	"context"
	"errors"
	"fmt"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/report"
	"github.com/robfig/cron/v3"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

type panicStageExecutor struct {
	kind string
}

func (p *panicStageExecutor) Kind() string { return p.kind }
func (p *panicStageExecutor) Run(ctx RuntimeContext, stage *StagePlan) error {
	panic("simulated sync stage panic")
}

type blockingCancelStageExecutor struct {
	kind      string
	startedCh chan struct{}
	once      sync.Once
}

func (b *blockingCancelStageExecutor) Kind() string { return b.kind }
func (b *blockingCancelStageExecutor) Run(ctx RuntimeContext, stage *StagePlan) error {
	sem := make(chan struct{}, 3)
	var wg sync.WaitGroup
loop:
	for _, unit := range stage.Units {
		if ctx.IsCancelled() {
			break
		}
		wg.Add(1)
		select {
		case sem <- struct{}{}:
		case <-ctx.Context().Done():
			wg.Done()
			break loop
		}
		go func(u UnitPlan) {
			defer wg.Done()
			defer func() { <-sem }()
			_ = ctx.UpdateUnit(u.ID, &UnitPatch{Status: strPtr(string(UnitStatusRunning))})
			b.once.Do(func() { close(b.startedCh) })
			<-ctx.Context().Done()
			handler := NewErrorHandler(ctx.RunID())
			handler.MarkUnitCancelled(ctx, u.ID, u.Target.Key, "cancelled in flight", intPtrLocal(0))
		}(unit)
	}
	wg.Wait()
	if ctx.IsCancelled() {
		return ctx.Context().Err()
	}
	return nil
}

type hookRepo struct {
	Repository
	onCreateUnit func(ctx context.Context, unit *TaskRunUnit, count int) error
	onUpdateRun  func(ctx context.Context, runID string, patch *RunPatch, count int) error
	createCount  atomic.Int32
	updateCount  atomic.Int32
}

func (r *hookRepo) CreateUnit(ctx context.Context, unit *TaskRunUnit) error {
	n := int(r.createCount.Add(1))
	if r.onCreateUnit != nil {
		if err := r.onCreateUnit(ctx, unit, n); err != nil {
			return err
		}
	}
	return r.Repository.CreateUnit(ctx, unit)
}

func (r *hookRepo) UpdateRun(ctx context.Context, runID string, patch *RunPatch) error {
	n := int(r.updateCount.Add(1))
	if r.onUpdateRun != nil {
		if err := r.onUpdateRun(ctx, runID, patch, n); err != nil {
			return err
		}
	}
	return r.Repository.UpdateRun(ctx, runID, patch)
}

// L-01: 验证 ListRunningSnapshots 与 Execute / finalizeRunResources 并发无递归读锁死锁。
func TestListRunningSnapshotsConcurrentWithExecuteAndFinalize(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(64)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)

	done := make(chan struct{})
	var wg sync.WaitGroup

	// 启动 8 个并发轮询读者
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for {
				select {
				case <-done:
					return
				default:
					_ = runtime.ListRunningSnapshots()
				}
			}
		}()
	}

	// 启动 4 个并发写者模拟高频注册与清理
	for i := 0; i < 4; i++ {
		wg.Add(1)
		go func(workerID int) {
			defer wg.Done()
			for j := 0; j < 40; j++ {
				runID := fmt.Sprintf("l01-run-%d-%d", workerID, j)
				run := &TaskRun{
					ID:        runID,
					Name:      runID,
					RunKind:   string(RunKindNormal),
					Status:    string(RunStatusRunning),
					CreatedAt: time.Now(),
					UpdatedAt: time.Now(),
				}
				snapshotHub.EnsureRun(run)
				store, err := report.NewExecutionLogStore(runID, time.Now())
				if err == nil {
					if sess, sErr := store.EnsureDevice("10.0.0.1", false); sErr == nil && sess.Summary != nil {
						_ = sess.Summary.WriteLine("hello")
					}
				}
				ctx, cancel := context.WithCancel(context.Background())
				rctx := &defaultRuntimeContext{
					runID:       runID,
					ctx:         ctx,
					cancel:      cancel,
					repo:        repo,
					eventBus:    eventBus,
					logStore:    store,
					snapshotHub: snapshotHub,
				}
				runtime.mu.Lock()
				runtime.runningRuns[runID] = rctx
				if store != nil {
					runtime.logStores[runID] = store
				}
				runtime.mu.Unlock()

				runtime.finalizeRunResources(runID, rctx)
			}
		}(i)
	}

	// 若出现死锁则 5 秒超时失败
	finished := make(chan struct{})
	go func() {
		time.Sleep(400 * time.Millisecond)
		close(done)
		wg.Wait()
		close(finished)
	}()

	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("ListRunningSnapshots 与写锁并发发生死锁")
	}
}

// L-02: 验证 TaskScheduler.Stop() 在 cron job 回调内部争用 s.mu 时不会死锁。
func TestSchedulerStopDuringRunningJob(t *testing.T) {
	s := NewTaskScheduler(nil, nil, nil)
	s.scheduler = cron.New(cron.WithSeconds())

	jobEntered := make(chan struct{})
	releaseJob := make(chan struct{})
	jobDone := make(chan struct{})

	_, err := s.scheduler.AddFunc("* * * * * *", func() {
		select {
		case <-jobEntered:
			return
		default:
			close(jobEntered)
		}
		<-releaseJob
		// 模拟 createExecuteFunc 第 279 / 324 行获取 s.mu.Lock()
		s.mu.Lock()
		s.lastTriggerTime = time.Now()
		s.mu.Unlock()
		close(jobDone)
	})
	require.NoError(t, err)

	s.mu.Lock()
	s.running = true
	s.startTime = time.Now()
	s.jobs[1] = &scheduledTaskGroup{TaskGroupID: 1, ScheduleType: "cron"}
	s.mu.Unlock()
	s.scheduler.Start()

	select {
	case <-jobEntered:
	case <-time.After(3 * time.Second):
		t.Fatal("等待 cron job 启动超时")
	}

	stopDone := make(chan error, 1)
	go func() {
		stopDone <- s.Stop()
	}()

	// 给 Stop() 足够时间进入 <-stopCtx.Done() 等待阶段
	time.Sleep(80 * time.Millisecond)
	close(releaseJob)

	select {
	case stopErr := <-stopDone:
		require.NoError(t, stopErr)
	case <-time.After(2 * time.Second):
		t.Fatal("TaskScheduler.Stop() 与正在执行的 job 回调发生死锁")
	}

	<-jobDone
	assert.False(t, s.GetStatus().IsRunning)
	assert.Equal(t, 0, s.GetStatus().ScheduledCount)
}

// L-03: 验证同步 StageExecutor panic 不会杀死进程，且 Run 与 Stage 落 failed 并收到终态快照。
func TestExecuteStageRecoversSyncStagePanic(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(64)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)
	runtime.RegisterExecutor(&panicStageExecutor{kind: "panic_stage"})

	var terminalSeen atomic.Bool
	eventBus.Subscribe(func(event *TaskEvent) {
		if event != nil && event.Type == EventTypeRunFinished {
			terminalSeen.Store(true)
		}
	})

	plan := &ExecutionPlan{
		Name:    "panic-plan",
		RunKind: string(RunKindNormal),
		Stages: []StagePlan{
			{
				ID:    "stage-plan-1",
				Kind:  "panic_stage",
				Name:  "触发Panic阶段",
				Order: 1,
			},
		},
	}

	run, err := runtime.Execute(context.Background(), plan, nil, nil)
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		got, gErr := repo.GetRun(context.Background(), run.ID)
		return gErr == nil && RunStatus(got.Status).IsTerminal()
	}, 3*time.Second, 20*time.Millisecond)

	gotRun, err := repo.GetRun(context.Background(), run.ID)
	require.NoError(t, err)
	assert.Equal(t, string(RunStatusFailed), gotRun.Status)
	assert.True(t, terminalSeen.Load())

	stages, err := repo.GetStagesByRun(context.Background(), run.ID)
	require.NoError(t, err)
	require.Len(t, stages, 1)
	assert.Equal(t, string(StageStatusFailed), stages[0].Status)
}

// L-03: 验证 executePlan 顶层 panic（例如 plan 为 nil）被恢复且 Run 落 failed 并发送终态事件。
func TestExecutePlanRecoversTopLevelPanic(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(64)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)

	var terminalSnapshotSeen atomic.Bool
	var finishedSeen atomic.Bool
	eventBus.Subscribe(func(event *TaskEvent) {
		if event == nil {
			return
		}
		if event.Type == EventTypeRunProgress && event.Payload != nil {
			if terminal, ok := event.Payload["terminal"].(bool); ok && terminal {
				terminalSnapshotSeen.Store(true)
			}
		}
		if event.Type == EventTypeRunFinished {
			finishedSeen.Store(true)
		}
	})

	run, err := runtime.CreateRun("", "top-panic", string(RunKindNormal), nil)
	require.NoError(t, err)
	runCtx, cancel := context.WithCancel(context.Background())
	runtimeCtx := &defaultRuntimeContext{
		runID:       run.ID,
		ctx:         runCtx,
		cancel:      cancel,
		repo:        repo,
		eventBus:    eventBus,
		logger:      newNoopRuntimeLogger(),
		snapshotHub: snapshotHub,
	}

	// 传入 nil plan 在遍历 plan.Stages 时触发顶层 panic
	runtime.executePlan(runtimeCtx, run, nil)

	gotRun, err := repo.GetRun(context.Background(), run.ID)
	require.NoError(t, err)
	assert.Equal(t, string(RunStatusFailed), gotRun.Status)
	assert.True(t, terminalSnapshotSeen.Load(), "顶层 panic 恢复后应发送终态快照")
	assert.True(t, finishedSeen.Load(), "顶层 panic 恢复后应发送 run_finished 事件")
}

// L-03: 验证并发 Unit 子协程 panic 被隔离为单 Unit failed，不拖垮同批次其他 Unit。
func TestRunUnitWithRecoveryIsolatesGoroutinePanic(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(32)
	snapshotHub := NewSnapshotHub(eventBus)

	run := &TaskRun{ID: newRunID(), Name: "unit-panic", RunKind: string(RunKindNormal), Status: string(RunStatusRunning), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	require.NoError(t, repo.CreateRun(context.Background(), run))
	snapshotHub.EnsureRun(run)

	stage := &TaskRunStage{ID: newStageID(), TaskRunID: run.ID, StageKind: string(StageKindDeviceCommand), StageName: "cmd", StageOrder: 1, Status: string(StageStatusRunning), TotalUnits: 2, CreatedAt: time.Now(), UpdatedAt: time.Now()}
	require.NoError(t, repo.CreateStage(context.Background(), stage))
	snapshotHub.UpsertStage(run.ID, stage)

	u1 := &TaskRunUnit{ID: newUnitID(), TaskRunID: run.ID, TaskRunStageID: stage.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.0.1", Status: string(UnitStatusPending), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	u2 := &TaskRunUnit{ID: newUnitID(), TaskRunID: run.ID, TaskRunStageID: stage.ID, UnitKind: string(UnitKindDevice), TargetType: "device_ip", TargetKey: "10.0.0.2", Status: string(UnitStatusPending), CreatedAt: time.Now(), UpdatedAt: time.Now()}
	require.NoError(t, repo.CreateUnit(context.Background(), u1))
	require.NoError(t, repo.CreateUnit(context.Background(), u2))
	snapshotHub.UpsertUnit(run.ID, u1)
	snapshotHub.UpsertUnit(run.ID, u2)

	rctx := &defaultRuntimeContext{
		runID:       run.ID,
		ctx:         context.Background(),
		repo:        repo,
		eventBus:    eventBus,
		logger:      newNoopRuntimeLogger(),
		snapshotHub: snapshotHub,
	}
	handler := NewErrorHandler(run.ID)

	var wg sync.WaitGroup
	wg.Add(2)
	var panicErr error
	go func() {
		defer wg.Done()
		_, panicErr = runUnitWithRecovery(rctx, handler, stage.ID, UnitPlan{ID: u1.ID, Target: TargetRef{Type: "device_ip", Key: u1.TargetKey}}, func() (string, error) {
			panic("nil pointer dereference in unit")
		})
	}()
	go func() {
		defer wg.Done()
		_, err := runUnitWithRecovery(rctx, handler, stage.ID, UnitPlan{ID: u2.ID, Target: TargetRef{Type: "device_ip", Key: u2.TargetKey}}, func() (string, error) {
			_ = rctx.UpdateUnit(u2.ID, &UnitPatch{Status: strPtr(string(UnitStatusCompleted))})
			return string(UnitStatusCompleted), nil
		})
		assert.NoError(t, err)
	}()
	wg.Wait()

	require.Error(t, panicErr)
	assert.Contains(t, panicErr.Error(), "internal panic")

	got1, err := repo.GetUnit(context.Background(), u1.ID)
	require.NoError(t, err)
	assert.Equal(t, string(UnitStatusFailed), got1.Status)
	assert.Contains(t, got1.ErrorMessage, "internal panic")

	got2, err := repo.GetUnit(context.Background(), u2.ID)
	require.NoError(t, err)
	assert.Equal(t, string(UnitStatusCompleted), got2.Status)
}

// L-04: 验证运行中取消时，全部未启动的 pending Unit 都会收敛为 cancelled 且 Stage 计数守恒。
func TestCancelStageConvergesUnstartedPendingUnits(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(128)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)

	startedCh := make(chan struct{})
	runtime.RegisterExecutor(&blockingCancelStageExecutor{kind: "blocking_stage", startedCh: startedCh})

	const totalUnits = 30
	units := make([]UnitPlan, 0, totalUnits)
	for i := 0; i < totalUnits; i++ {
		units = append(units, UnitPlan{
			ID:     fmt.Sprintf("unit-plan-%d", i),
			Kind:   string(UnitKindDevice),
			Target: TargetRef{Type: "device_ip", Key: fmt.Sprintf("10.0.1.%d", i+1)},
		})
	}
	plan := &ExecutionPlan{
		Name:    "cancel-converge-plan",
		RunKind: string(RunKindNormal),
		Stages: []StagePlan{
			{
				ID:          "stage-1",
				Kind:        "blocking_stage",
				Name:        "并发命令阶段",
				Order:       1,
				Concurrency: 3,
				Units:       units,
			},
		},
	}

	run, err := runtime.Execute(context.Background(), plan, nil, nil)
	require.NoError(t, err)

	select {
	case <-startedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("等待任务进入执行超时")
	}

	require.NoError(t, runtime.CancelRun(run.ID))

	require.Eventually(t, func() bool {
		got, gErr := repo.GetRun(context.Background(), run.ID)
		return gErr == nil && got.Status == string(RunStatusCancelled)
	}, 3*time.Second, 20*time.Millisecond)

	dbUnits, err := repo.GetUnitsByRun(context.Background(), run.ID)
	require.NoError(t, err)
	require.Len(t, dbUnits, totalUnits)
	for _, u := range dbUnits {
		assert.Equal(t, string(UnitStatusCancelled), u.Status, "Unit %s 不应残留为 %s", u.ID, u.Status)
		assert.NotNil(t, u.FinishedAt)
	}

	stages, err := repo.GetStagesByRun(context.Background(), run.ID)
	require.NoError(t, err)
	require.Len(t, stages, 1)
	assert.Equal(t, string(StageStatusCancelled), stages[0].Status)
	assert.Equal(t, totalUnits, stages[0].CancelledUnits)
	assert.Equal(t, totalUnits, stages[0].CompletedUnits)
}

// L-04: 验证 materializeStageUnits 中途取消时，已创建的 Unit 全部收敛为 cancelled，且 Stage 落 cancelled。
func TestCancelDuringMaterializeStageUnitsLeavesNoPendingUnits(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	baseRepo := NewGormRepository(db)
	runCtx, cancel := context.WithCancel(context.Background())
	defer cancel()

	hRepo := &hookRepo{
		Repository: baseRepo,
		onCreateUnit: func(ctx context.Context, unit *TaskRunUnit, count int) error {
			if count == 3 {
				// 第 3 个 Unit 落库后取消上下文，模拟物化中途取消
				cancel()
			}
			return nil
		},
	}

	eventBus := NewEventBus(64)
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(hRepo, eventBus, snapshotHub)

	run, err := runtime.CreateRun("", "materialize-cancel", string(RunKindNormal), nil)
	require.NoError(t, err)

	runtimeCtx := &defaultRuntimeContext{
		runID:       run.ID,
		ctx:         runCtx,
		cancel:      cancel,
		repo:        hRepo,
		eventBus:    eventBus,
		logger:      newNoopRuntimeLogger(),
		snapshotHub: snapshotHub,
	}

	stagePlan := &StagePlan{
		ID:    "stage-plan-mat",
		Kind:  string(StageKindDeviceCommand),
		Name:  "物化取消测试",
		Order: 1,
		Units: []UnitPlan{
			{ID: "u1", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.0.2.1"}},
			{ID: "u2", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.0.2.2"}},
			{ID: "u3", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.0.2.3"}},
			{ID: "u4", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.0.2.4"}},
			{ID: "u5", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.0.2.5"}},
		},
	}

	err = runtime.executeStage(runtimeCtx, run.ID, stagePlan, 0, 1)
	require.ErrorIs(t, err, context.Canceled)

	stages, err := baseRepo.GetStagesByRun(context.Background(), run.ID)
	require.NoError(t, err)
	require.Len(t, stages, 1)
	assert.Equal(t, string(StageStatusCancelled), stages[0].Status)

	units, err := baseRepo.GetUnitsByStage(context.Background(), stages[0].ID)
	require.NoError(t, err)
	require.Equal(t, 3, len(units), "取消后应停止继续创建后续 Unit")
	for _, u := range units {
		assert.Equal(t, string(UnitStatusCancelled), u.Status)
	}
}

// L-05: 验证 Stop() 后调用 Execute() 以及停机窗口补偿不会在 DB 留下僵尸 pending Run。
func TestExecuteDuringStopLeavesNoPendingRun(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(16)
	eventBus.Start()
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)

	// 场景 A：Stop() 后调用 Execute()，直接拦截且不创建 DB 记录
	runtime.Stop()
	plan := &ExecutionPlan{Name: "after-stop", RunKind: string(RunKindNormal)}
	_, err := runtime.Execute(context.Background(), plan, nil, nil)
	require.Error(t, err)

	running, err := repo.ListRunningRuns(context.Background())
	require.NoError(t, err)
	assert.Empty(t, running)

	// 场景 B：模拟 CreateRun 已落库 pending 后命中 stopping 窗口，补偿更新为 cancelled
	run, err := runtime.CreateRun("", "window-stop", string(RunKindNormal), nil)
	require.NoError(t, err)
	runtime.compensateStoppingRun(run)

	got, err := repo.GetRun(context.Background(), run.ID)
	require.NoError(t, err)
	assert.Equal(t, string(RunStatusCancelled), got.Status)
	assert.NotNil(t, got.FinishedAt)

	running, err = repo.ListRunningRuns(context.Background())
	require.NoError(t, err)
	assert.Empty(t, running)
}

// L-05: 验证 executePlan 首次更新为 running 失败后，补偿写入 failed 终态，不留僵尸 pending。
func TestExecutePlanEarlyStartFailureTransitionsToFailed(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	baseRepo := NewGormRepository(db)
	hRepo := &hookRepo{
		Repository: baseRepo,
		onUpdateRun: func(ctx context.Context, runID string, patch *RunPatch, count int) error {
			if count == 1 && patch != nil && patch.Status != nil && *patch.Status == string(RunStatusRunning) {
				return errors.New("simulated sqlite busy on start")
			}
			return nil
		},
	}

	eventBus := NewEventBus(32)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(hRepo, eventBus, snapshotHub)

	run, err := runtime.CreateRun("", "early-fail-run", string(RunKindNormal), nil)
	require.NoError(t, err)
	runCtx, cancel := context.WithCancel(context.Background())
	runtimeCtx := &defaultRuntimeContext{
		runID:       run.ID,
		ctx:         runCtx,
		cancel:      cancel,
		repo:        hRepo,
		eventBus:    eventBus,
		logger:      newNoopRuntimeLogger(),
		snapshotHub: snapshotHub,
	}

	runtime.executePlan(runtimeCtx, run, &ExecutionPlan{Name: "early-fail-run", RunKind: string(RunKindNormal)})

	got, err := baseRepo.GetRun(context.Background(), run.ID)
	require.NoError(t, err)
	assert.Equal(t, string(RunStatusFailed), got.Status)
	assert.NotNil(t, got.FinishedAt)

	running, err := baseRepo.ListRunningRuns(context.Background())
	require.NoError(t, err)
	assert.Empty(t, running)

	// 顺带验证未引入任何编译期依赖问题（模型类型可正常引用）
	_ = models.TaskGroup{}
}

// L-02 审阅补充: 验证 GetCronEntry 与 Start/Stop 并发调用无数据竞争或 nil panic。
func TestSchedulerGetCronEntryConcurrentWithStart(t *testing.T) {
	s := NewTaskScheduler(nil, nil, nil)
	done := make(chan struct{})
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-done:
				return
			default:
				_ = s.GetCronEntry(cron.EntryID(1))
			}
		}
	}()

	for i := 0; i < 20; i++ {
		s.mu.Lock()
		s.scheduler = cron.New(cron.WithLocation(time.Local))
		s.mu.Unlock()
	}
	close(done)
	wg.Wait()
}

// L-04 审阅补充: 验证 0 Unit 阶段失败或执行器缺失时，Stage 终态强制为 failed 而非误算为 completed。
func TestReconcileFailedStageUnitsZeroUnitsStaysFailed(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(32)
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)

	run, err := runtime.CreateRun("", "zero-unit-fail", string(RunKindNormal), nil)
	require.NoError(t, err)
	runtimeCtx := &defaultRuntimeContext{
		runID:       run.ID,
		ctx:         context.Background(),
		repo:        repo,
		eventBus:    eventBus,
		logger:      newNoopRuntimeLogger(),
		snapshotHub: snapshotHub,
	}

	// 未注册执行器 + 0 个 Unit
	stagePlan := &StagePlan{
		ID:    "stage-zero-unit",
		Kind:  "non_existent_executor",
		Name:  "缺失执行器阶段",
		Order: 1,
		Units: nil,
	}
	err = runtime.executeStage(runtimeCtx, run.ID, stagePlan, 0, 1)
	require.Error(t, err)

	stages, err := repo.GetStagesByRun(context.Background(), run.ID)
	require.NoError(t, err)
	require.Len(t, stages, 1)
	assert.Equal(t, string(StageStatusFailed), stages[0].Status, "0 Unit 失败阶段绝不能被误标为 completed")
}

// L-04 审阅补充: 验证取消 RunKindTopology 任务时，Run 落 cancelled 而不是被失败策略劫持为 aborted。
func TestCancelTopologyRunReturnsCancelledNotAborted(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(64)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)

	startedCh := make(chan struct{})
	runtime.RegisterExecutor(&blockingCancelStageExecutor{
		kind:      string(StageKindDeviceCollect),
		startedCh: startedCh,
	})

	plan := &ExecutionPlan{
		Name:    "topology-cancel-test",
		RunKind: string(RunKindTopology),
		Stages: []StagePlan{
			{
				ID:          "topo-collect",
				Kind:        string(StageKindDeviceCollect),
				Name:        "拓扑采集",
				Order:       1,
				Concurrency: 2,
				Units: []UnitPlan{
					{ID: "tu-1", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.1.0.1"}},
					{ID: "tu-2", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.1.0.2"}},
					{ID: "tu-3", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.1.0.3"}},
				},
			},
			{
				ID:    "topo-parse",
				Kind:  string(StageKindParse),
				Name:  "拓扑解析",
				Order: 2,
			},
		},
	}

	run, err := runtime.Execute(context.Background(), plan, nil, nil)
	require.NoError(t, err)

	select {
	case <-startedCh:
	case <-time.After(3 * time.Second):
		t.Fatal("等待拓扑采集开始超时")
	}

	require.NoError(t, runtime.CancelRun(run.ID))

	require.Eventually(t, func() bool {
		got, gErr := repo.GetRun(context.Background(), run.ID)
		return gErr == nil && RunStatus(got.Status).IsTerminal()
	}, 3*time.Second, 20*time.Millisecond)

	gotRun, err := repo.GetRun(context.Background(), run.ID)
	require.NoError(t, err)
	assert.Equal(t, string(RunStatusCancelled), gotRun.Status, "取消拓扑任务应为 cancelled 而非 aborted")

	units, err := repo.GetUnitsByRun(context.Background(), run.ID)
	require.NoError(t, err)
	for _, u := range units {
		assert.Equal(t, string(UnitStatusCancelled), u.Status)
	}
}

// L-03 & L-04 审阅补充: 验证同步 Stage panic 时，已物化的 pending Unit 全部收敛为 failed 且 Stage 落 failed。
func TestExecuteStageSyncPanicConvergesMaterializedUnits(t *testing.T) {
	useTempStorageRoot(t)

	db := setupTestDB(t)
	repo := NewGormRepository(db)
	eventBus := NewEventBus(64)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)
	runtime.RegisterExecutor(&panicStageExecutor{kind: "panic_with_units"})

	plan := &ExecutionPlan{
		Name:    "panic-units-plan",
		RunKind: string(RunKindNormal),
		Stages: []StagePlan{
			{
				ID:    "stage-panic-units",
				Kind:  "panic_with_units",
				Name:  "带单元Panic阶段",
				Order: 1,
				Units: []UnitPlan{
					{ID: "pu-1", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.2.0.1"}},
					{ID: "pu-2", Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.2.0.2"}},
				},
			},
		},
	}

	run, err := runtime.Execute(context.Background(), plan, nil, nil)
	require.NoError(t, err)

	require.Eventually(t, func() bool {
		got, gErr := repo.GetRun(context.Background(), run.ID)
		return gErr == nil && RunStatus(got.Status).IsTerminal()
	}, 3*time.Second, 20*time.Millisecond)

	units, err := repo.GetUnitsByRun(context.Background(), run.ID)
	require.NoError(t, err)
	require.Len(t, units, 2)
	for _, u := range units {
		assert.Equal(t, string(UnitStatusFailed), u.Status, "同步 Stage panic 后已物化 Unit 不应残留 pending")
	}

	stages, err := repo.GetStagesByRun(context.Background(), run.ID)
	require.NoError(t, err)
	require.Len(t, stages, 1)
	assert.Equal(t, string(StageStatusFailed), stages[0].Status)
	assert.Equal(t, 2, stages[0].FailedUnits)
}

// L-03 审阅补充: 验证 recoverGoroutinePanic 在外层协程 panic（含 nil ctx）时不发生二次 panic。
func TestRecoverGoroutinePanicHandlesNilContext(t *testing.T) {
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		defer recoverGoroutinePanic(nil, nil, "stage-x", UnitPlan{ID: "u-x", Target: TargetRef{Key: "10.0.0.1"}})
		panic("outer goroutine panic")
	}()
	wg.Wait()
}
