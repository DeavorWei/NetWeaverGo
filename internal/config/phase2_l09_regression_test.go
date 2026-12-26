package config

import (
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func setupTaskGroupTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("创建内存数据库失败: %v", err)
	}
	if err := db.AutoMigrate(&models.TaskGroup{}); err != nil {
		t.Fatalf("迁移 TaskGroup 失败: %v", err)
	}
	oldDB := DB
	DB = db
	t.Cleanup(func() {
		DB = oldDB
		if sqlDB, err := db.DB(); err == nil {
			_ = sqlDB.Close()
		}
	})
	return db
}

// L-09: 验证业务配置列级更新、调度配置列级更新、调度运行态列级更新三域互不覆盖，且布尔零值与 JSON 字段可正确落库。
func TestTaskGroupColumnScopedUpdatesDoNotOverwriteEachOther(t *testing.T) {
	setupTaskGroupTestDB(t)

	created, err := CreateTaskGroup(models.TaskGroup{
		Name:              "l09-group",
		Description:       "初始描述",
		MaxWorkers:        10,
		Timeout:           60,
		TaskType:          "normal",
		Mode:              "binding",
		Items:             []models.TaskItem{{Commands: []string{"display version"}, DeviceIDs: []uint{1}}},
		Tags:              []string{"core", "prod"},
		EnableRawLog:      true,
		AutoBuildTopology: true,
	})
	if err != nil {
		t.Fatalf("CreateTaskGroup failed: %v", err)
	}

	// 1. 写入调度配置与运行态字段
	nextRun := time.Now().Add(5 * time.Minute).Truncate(time.Second)
	lastRun := time.Now().Truncate(time.Second)
	if err := UpdateTaskGroupScheduleConfig(created.ID, true, "cron", "*/5 * * * *", nil); err != nil {
		t.Fatalf("UpdateTaskGroupScheduleConfig failed: %v", err)
	}
	if err := UpdateTaskGroupScheduleRuntime(created.ID, map[string]interface{}{
		"next_run_at":           &nextRun,
		"last_scheduled_run_id": "run-sched-001",
		"last_scheduled_at":     &lastRun,
		"schedule_error":        "none",
	}); err != nil {
		t.Fatalf("UpdateTaskGroupScheduleRuntime failed: %v", err)
	}

	// 2. 模拟 UI 保存业务配置（提交的 struct 中调度字段全为零值，同时主动关闭 EnableRawLog、清空 Description、更新 JSON Items/Tags）
	updated, err := UpdateTaskGroup(created.ID, models.TaskGroup{
		Name:              "l09-group-renamed",
		Description:       "",
		MaxWorkers:        25,
		Timeout:           120,
		TaskType:          "normal",
		Mode:              "binding",
		Items:             []models.TaskItem{{Commands: []string{"display clock", "display ip int brief"}, DeviceIDs: []uint{2, 3}}},
		Tags:              []string{"updated"},
		EnableRawLog:      false,
		AutoBuildTopology: false,
	})
	if err != nil {
		t.Fatalf("UpdateTaskGroup failed: %v", err)
	}

	// 断言：业务修改（含 false、空串与 JSON 列表字段）生效，且调度配置和运行态字段 100% 未被覆盖
	if updated.Name != "l09-group-renamed" || updated.MaxWorkers != 25 || updated.EnableRawLog {
		t.Fatalf("业务字段未按预期更新: %+v", updated)
	}
	if len(updated.Items) != 1 || len(updated.Items[0].Commands) != 2 || len(updated.Tags) != 1 || updated.Tags[0] != "updated" {
		t.Fatalf("JSON 业务字段 Items/Tags 未按预期更新: items=%+v tags=%+v", updated.Items, updated.Tags)
	}
	if !updated.ScheduleEnabled || updated.CronExpression != "*/5 * * * *" || updated.LastScheduledRunID != "run-sched-001" {
		t.Fatalf("UI 更新业务字段意外覆盖了调度字段: %+v", updated)
	}

	// 3. 调度器更新运行态字段时绝不覆盖用户刚修改的业务字段（含 JSON 字段）
	if err := UpdateTaskGroupScheduleRuntime(created.ID, map[string]interface{}{
		"last_scheduled_run_id": "run-sched-002",
		"schedule_error":        "",
	}); err != nil {
		t.Fatalf("UpdateTaskGroupScheduleRuntime failed: %v", err)
	}

	finalGroup, err := GetTaskGroup(created.ID)
	if err != nil {
		t.Fatalf("GetTaskGroup failed: %v", err)
	}
	if finalGroup.Name != "l09-group-renamed" || finalGroup.MaxWorkers != 25 || finalGroup.Timeout != 120 {
		t.Fatalf("调度运行态更新覆盖了业务配置: %+v", finalGroup)
	}
	if len(finalGroup.Items) != 1 || len(finalGroup.Items[0].Commands) != 2 || len(finalGroup.Tags) != 1 || finalGroup.Tags[0] != "updated" {
		t.Fatalf("调度运行态更新意外破坏了 JSON 业务字段: items=%+v tags=%+v", finalGroup.Items, finalGroup.Tags)
	}
	if finalGroup.LastScheduledRunID != "run-sched-002" || finalGroup.ScheduleError != "" {
		t.Fatalf("调度运行态更新未生效: %+v", finalGroup)
	}
}
