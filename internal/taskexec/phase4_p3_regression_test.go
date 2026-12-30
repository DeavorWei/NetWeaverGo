package taskexec

import (
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/report"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// L-25: 验证 DefaultRuntimeLogger 对同一设备（UnitKey）的并发作用域实行引用计数，
// 仅当最后一个活跃 Unit 退出时才释放底层 ExecutionLogStore 句柄，且释放后路径与行数仍可读。
func TestDefaultRuntimeLoggerRefCountsSharedDeviceClose(t *testing.T) {
	useTempStorageRoot(t)

	store, err := report.NewExecutionLogStore("l25-refcount", time.Now())
	require.NoError(t, err)
	defer store.Close()

	factory := NewDefaultLoggerFactory(store.StorageDir(), store, false)
	rtLogger := NewDefaultRuntimeLogger(factory)

	ip := "10.25.1.1"
	scope1 := LogScope{RunID: "run-rc", StageID: "st-1", UnitID: "u-1", UnitKey: ip}
	scope2 := LogScope{RunID: "run-rc", StageID: "st-1", UnitID: "u-2", UnitKey: ip}

	rtLogger.WriteSummary(scope1, "unit-1 msg")
	rtLogger.WriteSummary(scope2, "unit-2 msg")
	require.NotNil(t, store.GetDeviceSession(ip))

	// 关闭第一个作用域时，因 scope2 仍活跃，不得提前关闭底层句柄
	require.NoError(t, rtLogger.Close(scope1))
	assert.NotNil(t, store.GetDeviceSession(ip), "仍有其他 Unit 引用同设备时不得提前关闭句柄")

	// scope2 仍可正常写入
	rtLogger.WriteSummary(scope2, "unit-2 second msg")

	// 关闭最后一个作用域后，底层句柄立即释放，且元数据保留可读
	require.NoError(t, rtLogger.Close(scope2))
	assert.Nil(t, store.GetDeviceSession(ip), "最后一个 Unit 关闭后应立即释放底层文件句柄")
	assert.Equal(t, 3, store.GetSummaryLogCount(ip))
	assert.NotEmpty(t, store.GetDeviceLogPaths(ip).SummaryPath)
}

// L-26: 验证 TaskScheduler.Start() 在慢 DB 查询期间不持有 s.mu，
// 并发调用 GetStatus() / GetScheduledTaskGroups() 毫秒级返回绝不阻塞，且启动后正确回写 NextRunAt。
func TestSchedulerStartDoesNotBlockGetStatusDuringSlowDB(t *testing.T) {
	db := setupTestDB(t)
	require.NoError(t, db.AutoMigrate(&models.TaskGroup{}, &TaskScheduleLog{}))

	oldDB := config.DB
	config.DB = db
	t.Cleanup(func() { config.DB = oldDB })

	group, err := config.CreateTaskGroup(models.TaskGroup{
		Name:            "l26-slow-db-group",
		TaskType:        "normal",
		Mode:            "group",
		Items:           []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
		ScheduleEnabled: true,
		ScheduleType:    "cron",
		CronExpression:  "*/10 * * * *",
	})
	require.NoError(t, err)

	dbEntered := make(chan struct{})
	releaseDB := make(chan struct{})
	var blockedOnce sync.Once
	var blockEnabled atomic.Bool
	blockEnabled.Store(true)

	require.NoError(t, db.Callback().Query().Before("gorm:query").Register("test:slow_task_groups_l26", func(tx *gorm.DB) {
		if !blockEnabled.Load() {
			return
		}
		if tx.Statement != nil && tx.Statement.Table == "task_groups" {
			blockedOnce.Do(func() {
				close(dbEntered)
				<-releaseDB
			})
		}
	}))

	svc := NewTaskExecutionService(db, nil)
	scheduler := NewTaskScheduler(NewTaskLaunchService(svc), svc.GetEventBus(), db)

	startDone := make(chan error, 1)
	go func() {
		startDone <- scheduler.Start()
	}()

	select {
	case <-dbEntered:
	case <-time.After(2 * time.Second):
		close(releaseDB)
		t.Fatal("等待 Start 进入慢 DB 查询超时")
	}

	// Start() 阻塞在慢 DB 期间，GetStatus() 与 GetScheduledTaskGroups() 必须毫秒级返回（证明未持 s.mu 做 DB I/O）
	probeDone := make(chan struct{})
	go func() {
		_ = scheduler.GetStatus()
		_ = scheduler.GetScheduledTaskGroups()
		close(probeDone)
	}()

	select {
	case <-probeDone:
	case <-time.After(200 * time.Millisecond):
		close(releaseDB)
		t.Fatal("TaskScheduler.Start() 持 s.mu 执行慢 DB 查询阻塞了 GetStatus()")
	}

	blockEnabled.Store(false)
	close(releaseDB)

	select {
	case sErr := <-startDone:
		require.NoError(t, sErr)
	case <-time.After(3 * time.Second):
		t.Fatal("TaskScheduler.Start() 未在释放 DB 后及时完成")
	}
	defer func() { _ = scheduler.Stop() }()

	// 验证启动后已在锁外将有效的 NextRunAt 写回数据库
	reloaded, err := config.GetTaskGroup(group.ID)
	require.NoError(t, err)
	require.NotNil(t, reloaded.NextRunAt, "Start() 完成后应回写非空 NextRunAt")
	assert.False(t, reloaded.NextRunAt.IsZero())
}

// L-26: 验证运行期调度更新遇到无效 Cron 表达式时不会先摘除旧调度（锁外 DB 写回重构后仍保持原注册与 NextRunAt）。
func TestUpdateScheduleInvalidCronKeepsExistingRegistration(t *testing.T) {
	db := setupTestDB(t)
	require.NoError(t, db.AutoMigrate(&models.TaskGroup{}, &TaskScheduleLog{}))

	oldDB := config.DB
	config.DB = db
	t.Cleanup(func() { config.DB = oldDB })

	group, err := config.CreateTaskGroup(models.TaskGroup{
		Name:            "l26-invalid-cron-group",
		TaskType:        "normal",
		Mode:            "group",
		Items:           []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
		ScheduleEnabled: true,
		ScheduleType:    "cron",
		CronExpression:  "*/10 * * * *",
	})
	require.NoError(t, err)

	svc := NewTaskExecutionService(db, nil)
	scheduler := NewTaskScheduler(NewTaskLaunchService(svc), svc.GetEventBus(), db)
	require.NoError(t, scheduler.Start())
	defer func() { _ = scheduler.Stop() }()

	original, ok := scheduler.GetScheduleInfo(group.ID)
	require.True(t, ok)
	require.NotNil(t, original)
	originalCronID := original.CronID

	// 绕过校验器把 DB 中的 Cron 表达式改为非法值，模拟脏数据/并发修改
	require.NoError(t, config.UpdateTaskGroupScheduleConfig(group.ID, true, "cron", "not-a-cron", nil))

	require.Error(t, scheduler.UpdateSchedule(group.ID))
	still, ok := scheduler.GetScheduleInfo(group.ID)
	require.True(t, ok, "无效 Cron 更新失败后旧调度必须保留")
	assert.Equal(t, originalCronID, still.CronID)

	// AddSchedule 路径同样不得先摘除旧调度再失败
	require.Error(t, scheduler.AddSchedule(group.ID))
	still, ok = scheduler.GetScheduleInfo(group.ID)
	require.True(t, ok, "无效 Cron 添加失败后旧调度必须保留")
	assert.Equal(t, originalCronID, still.CronID)

	reloaded, err := config.GetTaskGroup(group.ID)
	require.NoError(t, err)
	require.NotNil(t, reloaded.NextRunAt, "失败更新不得清空既有 NextRunAt")
}
