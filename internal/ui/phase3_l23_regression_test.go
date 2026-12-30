package ui

import (
	"context"
	"fmt"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

// L-23 & L-19: 验证即使目标任务组在早期活跃运行之后已新增 > 200 条历史运行记录，
// canEditTaskGroup、UpdateTaskGroup、DeleteTaskGroup、ListTaskGroups 与 GetTaskGroupDetail
// 仍能通过 ListRunningRuns 与 ListLatestRunsByTaskGroup 精准识别活跃运行，不再漏检或触发 1000+ N+1 查询。
func TestCanEditTaskGroupDetectsActiveRunBeyond200History(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })

	require.NoError(t, db.AutoMigrate(
		&models.TaskGroup{},
		&models.DeviceAsset{},
		&models.CommandGroup{},
		&taskexec.TaskRun{},
		&taskexec.TaskRunStage{},
		&taskexec.TaskRunUnit{},
		&taskexec.TaskRunEvent{},
		&taskexec.TaskArtifact{},
	))

	oldDB := config.DB
	config.DB = db
	t.Cleanup(func() { config.DB = oldDB })

	group, err := config.CreateTaskGroup(models.TaskGroup{
		Name:     "l23-active-group",
		TaskType: "normal",
		Mode:     "group",
		Items:    []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
	})
	require.NoError(t, err)

	execSvc := taskexec.NewTaskExecutionService(db, nil)
	repo := execSvc.GetRepository()
	ctx := context.Background()

	// 1. 写入 1 条较早发起、至今仍在运行中的活跃 Run
	baseTime := time.Now().Add(-48 * time.Hour)
	activeRunID := "run-active-oldest"
	require.NoError(t, repo.CreateRun(ctx, &taskexec.TaskRun{
		ID:          activeRunID,
		TaskGroupID: group.ID,
		Name:        group.Name,
		RunKind:     string(taskexec.RunKindNormal),
		Status:      string(taskexec.RunStatusRunning),
		StartedAt:   &baseTime,
		CreatedAt:   baseTime,
		UpdatedAt:   baseTime,
	}))

	// 2. 在其后再写入 230 条更新的已完成 Run，把活跃 Run 挤出旧版 ListRuns(200) 窗口之外
	var latestCompletedID string
	for i := 1; i <= 230; i++ {
		ts := baseTime.Add(time.Duration(i) * time.Minute)
		rid := fmt.Sprintf("run-done-%03d", i)
		latestCompletedID = rid
		require.NoError(t, repo.CreateRun(ctx, &taskexec.TaskRun{
			ID:          rid,
			TaskGroupID: group.ID,
			Name:        group.Name,
			RunKind:     string(taskexec.RunKindNormal),
			Status:      string(taskexec.RunStatusCompleted),
			Progress:    100,
			StartedAt:   &ts,
			FinishedAt:  &ts,
			CreatedAt:   ts,
			UpdatedAt:   ts,
		}))
	}

	tgSvc := NewTaskGroupServiceWithRepo(repository.NewDeviceRepositoryWithDB(db))
	tgSvc.SetTaskExecutionService(execSvc)

	// 验证 canEditTaskGroup / UpdateTaskGroup / DeleteTaskGroup 全部精准识别该早期活跃 Run
	canEdit, checkErr := tgSvc.canEditTaskGroup(group.ID)
	require.NoError(t, checkErr)
	assert.False(t, canEdit, "超过 200 条历史记录后仍必须识别出早期活跃运行")

	_, updateErr := tgSvc.UpdateTaskGroup(group.ID, SaveTaskGroupRequest{Name: "should-fail"})
	require.Error(t, updateErr)
	assert.Contains(t, updateErr.Error(), "活跃运行")

	deleteErr := tgSvc.DeleteTaskGroup(group.ID)
	require.Error(t, deleteErr)
	assert.Contains(t, deleteErr.Error(), "活跃运行")

	// 统计 ListTaskGroups / GetTaskGroupDetail SQL 次数，验证彻底消除 1000+ N+1 查询
	var queryCount int64
	require.NoError(t, db.Callback().Query().Before("gorm:query").Register("test:count_ui_queries_l19", func(_ *gorm.DB) {
		atomic.AddInt64(&queryCount, 1)
	}))

	// 验证 ListTaskGroups 精准反映 ActiveRunCount=1、CanEdit=false 与最新 RunID，且 SQL <= 3
	atomic.StoreInt64(&queryCount, 0)
	views, err := tgSvc.ListTaskGroups()
	require.NoError(t, err)
	require.Len(t, views, 1)
	assert.LessOrEqual(t, atomic.LoadInt64(&queryCount), int64(3), "ListTaskGroups 总 SQL 次数应恒定 <= 3")
	assert.Equal(t, 1, views[0].ActiveRunCount)
	assert.False(t, views[0].CanEdit)
	assert.Equal(t, latestCompletedID, views[0].LatestRunID)

	// 验证 GetTaskGroupDetail 同样精准反映活跃计数与最新 RunID，且 SQL <= 4
	atomic.StoreInt64(&queryCount, 0)
	detail, err := tgSvc.GetTaskGroupDetail(group.ID)
	require.NoError(t, err)
	assert.LessOrEqual(t, atomic.LoadInt64(&queryCount), int64(4), "GetTaskGroupDetail 总 SQL 次数应恒定 <= 4")
	assert.Equal(t, 1, detail.ActiveRunCount)
	assert.False(t, detail.CanEdit)
	assert.Equal(t, latestCompletedID, detail.LatestRunID)

	// 验证 M-2 fail-closed：当 task_runs 查询异常时，绝不放行编辑/删除，且 UI CanEdit 为 false
	require.NoError(t, db.Migrator().DropTable(&taskexec.TaskRun{}))
	_, failClosedUpdateErr := tgSvc.UpdateTaskGroup(group.ID, SaveTaskGroupRequest{Name: "should-fail-closed"})
	require.Error(t, failClosedUpdateErr)
	assert.Contains(t, failClosedUpdateErr.Error(), "校验任务活跃运行状态失败")

	failClosedDeleteErr := tgSvc.DeleteTaskGroup(group.ID)
	require.Error(t, failClosedDeleteErr)
	assert.Contains(t, failClosedDeleteErr.Error(), "校验任务活跃运行状态失败")

	viewsAfterErr, err := tgSvc.ListTaskGroups()
	require.NoError(t, err)
	require.Len(t, viewsAfterErr, 1)
	assert.False(t, viewsAfterErr[0].CanEdit, "活跃查询异常时 ListTaskGroups 必须 fail-closed 禁止编辑")
}

// L-21 / H-2: 验证 ScheduleUIService 对过期一次性调度的更新/启用严格拒绝并完整保留原配置，
// 且更新为合法新调度时自动清除历史 schedule_error。
func TestScheduleUIServiceExpiredOnceRejectsAndClearsStaleError(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	require.NoError(t, db.AutoMigrate(&models.TaskGroup{}, &taskexec.TaskScheduleLog{}))

	oldDB := config.DB
	config.DB = db
	t.Cleanup(func() { config.DB = oldDB })

	group, err := config.CreateTaskGroup(models.TaskGroup{
		Name:            "sched-ui-h2",
		TaskType:        "normal",
		Mode:            "group",
		Items:           []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
		ScheduleEnabled: true,
		ScheduleType:    "cron",
		CronExpression:  "*/5 * * * *",
		ScheduleError:   "计划时间已过，未执行",
	})
	require.NoError(t, err)

	execSvc := taskexec.NewTaskExecutionService(db, nil)
	scheduler := taskexec.NewTaskScheduler(taskexec.NewTaskLaunchService(execSvc), execSvc.GetEventBus(), db)
	require.NoError(t, scheduler.Start())
	defer func() { _ = scheduler.Stop() }()

	uiSvc := NewScheduleUIService(scheduler)

	// 1. 尝试改为已过期的一次性调度 -> 必须被拒绝，原 Cron 调度完好无损
	past := time.Now().Add(-10 * time.Second)
	_, err = uiSvc.UpdateScheduleConfig(group.ID, ScheduleConfigRequest{
		ScheduleEnabled: true,
		ScheduleType:    "once",
		OnceScheduledAt: &past,
	})
	require.Error(t, err)

	reloaded, err := config.GetTaskGroup(group.ID)
	require.NoError(t, err)
	assert.True(t, reloaded.ScheduleEnabled)
	assert.Equal(t, "cron", reloaded.ScheduleType)
	assert.Equal(t, "*/5 * * * *", reloaded.CronExpression)
	_, exists := scheduler.GetScheduleInfo(group.ID)
	assert.True(t, exists, "原 Cron 调度必须保持在调度器中不被破坏")

	// 2. 更新为新的合法 Cron -> 应成功并清空历史 schedule_error
	resp, err := uiSvc.UpdateScheduleConfig(group.ID, ScheduleConfigRequest{
		ScheduleEnabled: true,
		ScheduleType:    "cron",
		CronExpression:  "*/15 * * * *",
	})
	require.NoError(t, err)
	assert.Equal(t, "", resp.ScheduleError)

	// 3. 对一个已禁用且 OnceScheduledAt 过期的任务组调用 EnableSchedule -> 必须拒绝且保持禁用
	expiredGroup, err := config.CreateTaskGroup(models.TaskGroup{
		Name:            "disabled-expired-once",
		TaskType:        "normal",
		Mode:            "group",
		Items:           []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
		ScheduleEnabled: false,
		ScheduleType:    "once",
		OnceScheduledAt: &past,
	})
	require.NoError(t, err)
	require.Error(t, uiSvc.EnableSchedule(expiredGroup.ID))

	reloadedExp, err := config.GetTaskGroup(expiredGroup.ID)
	require.NoError(t, err)
	assert.False(t, reloadedExp.ScheduleEnabled)
}
