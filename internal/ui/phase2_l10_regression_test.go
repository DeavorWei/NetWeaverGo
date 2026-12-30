package ui

import (
	"testing"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

type spyScheduleManager struct {
	removed []uint
	added   []uint
}

func (s *spyScheduleManager) RemoveSchedule(taskGroupID uint) error {
	s.removed = append(s.removed, taskGroupID)
	return nil
}

func (s *spyScheduleManager) AddSchedule(taskGroupID uint) error {
	s.added = append(s.added, taskGroupID)
	return nil
}

// L-10: 验证 DeleteTaskGroup 删除任务组前会注销调度器中的定时任务。
func TestDeleteTaskGroupUnregistersSchedule(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("创建内存数据库失败: %v", err)
	}
	if err := db.AutoMigrate(&models.TaskGroup{}); err != nil {
		t.Fatalf("迁移 TaskGroup 失败: %v", err)
	}
	oldDB := config.DB
	config.DB = db
	t.Cleanup(func() { config.DB = oldDB })

	created, err := config.CreateTaskGroup(models.TaskGroup{
		Name:            "l10-scheduled-group",
		TaskType:        "normal",
		Mode:            "group",
		Items:           []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
		ScheduleEnabled: true,
		ScheduleType:    "cron",
		CronExpression:  "*/5 * * * *",
	})
	if err != nil {
		t.Fatalf("CreateTaskGroup failed: %v", err)
	}

	spy := &spyScheduleManager{}
	svc := NewTaskGroupService()
	svc.SetScheduler(spy)

	if err := svc.DeleteTaskGroup(created.ID); err != nil {
		t.Fatalf("DeleteTaskGroup failed: %v", err)
	}
	if len(spy.removed) != 1 || spy.removed[0] != created.ID {
		t.Fatalf("期望删除前注销调度 ID=%d，实际=%v", created.ID, spy.removed)
	}
	if len(spy.added) != 0 {
		t.Fatalf("删除成功不应触发调度恢复，实际=%v", spy.added)
	}
}
