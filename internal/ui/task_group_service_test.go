package ui

import (
	"encoding/json"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupTaskGroupServiceTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	require.NoError(t, err)
	sqlDB, err := db.DB()
	require.NoError(t, err)
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })

	require.NoError(t, db.AutoMigrate(&models.TaskGroup{}))

	oldDB := config.DB
	config.DB = db
	t.Cleanup(func() { config.DB = oldDB })
	return db
}

// 方案 B：SaveTaskGroupRequest 是纯业务配置 DTO，不得包含任何时间字段或调度域 JSON tag。
func TestSaveTaskGroupRequestJSONContractHasNoTimeFields(t *testing.T) {
	typ := reflect.TypeOf(SaveTaskGroupRequest{})
	timeType := reflect.TypeOf(time.Time{})
	timePtrType := reflect.TypeOf((*time.Time)(nil))

	expectedTags := map[string]bool{
		"name":                   true,
		"description":            true,
		"deviceGroup":            true,
		"commandGroup":           true,
		"maxWorkers":             true,
		"timeout":                true,
		"taskType":               true,
		"topologyVendor":         true,
		"topologyFieldOverrides": true,
		"autoBuildTopology":      true,
		"errorMode":              true,
		"mode":                   true,
		"items":                  true,
		"tags":                   true,
		"enableRawLog":           true,
		"backupSaveRootPath":     true,
		"backupDirNamePattern":   true,
		"backupFileNamePattern":  true,
		"backupStartupCommand":   true,
		"backupSftpTimeoutSec":   true,
	}
	forbiddenTags := map[string]bool{
		"id":                 true,
		"status":             true,
		"createdAt":          true,
		"updatedAt":          true,
		"scheduleEnabled":    true,
		"cronExpression":     true,
		"scheduleType":       true,
		"onceScheduledAt":    true,
		"nextRunAt":          true,
		"lastScheduledRunId": true,
		"lastScheduledAt":    true,
		"scheduleError":      true,
	}

	require.Equal(t, 20, typ.NumField(), "SaveTaskGroupRequest 必须且仅包含 20 个业务配置字段")
	seenTags := make(map[string]bool, typ.NumField())
	for i := 0; i < typ.NumField(); i++ {
		field := typ.Field(i)
		if field.Type == timeType || field.Type == timePtrType {
			t.Fatalf("SaveTaskGroupRequest 不得包含时间字段: %s (%s)", field.Name, field.Type)
		}
		tag := strings.Split(field.Tag.Get("json"), ",")[0]
		if forbiddenTags[tag] {
			t.Fatalf("SaveTaskGroupRequest 不得包含受管/调度域 JSON tag: %s (字段 %s)", tag, field.Name)
		}
		if !expectedTags[tag] {
			t.Fatalf("SaveTaskGroupRequest 出现未预期的 JSON tag: %s (字段 %s)", tag, field.Name)
		}
		seenTags[tag] = true
	}
	assert.Equal(t, expectedTags, seenTags, "SaveTaskGroupRequest 的 JSON tag 集合必须与业务配置字段完全一致")

	// ConfigForge 绑定模式载荷：即便前端意外带上 createdAt/updatedAt 空串，也必须安全忽略且不报错。
	payload := `{
		"name": "json-contract-binding",
		"description": "binding payload",
		"deviceGroup": "dg",
		"commandGroup": "cg",
		"maxWorkers": 4,
		"timeout": 30,
		"taskType": "normal",
		"topologyVendor": "huawei",
		"topologyFieldOverrides": [{"fieldKey": "version", "command": "display version", "timeoutSec": 20, "enabled": true, "scene": "default"}],
		"autoBuildTopology": true,
		"mode": "binding",
		"items": [{"commandGroupId": "cmd-1", "commands": ["display version"], "deviceIDs": [1, 2]}],
		"tags": ["binding", "prod"],
		"enableRawLog": true,
		"backupSaveRootPath": "/tmp/backup",
		"backupDirNamePattern": "%Y-%M-%D",
		"backupFileNamePattern": "%H_startup.cfg",
		"backupStartupCommand": "display startup",
		"backupSftpTimeoutSec": 45,
		"createdAt": "",
		"updatedAt": ""
	}`
	var req SaveTaskGroupRequest
	require.NoError(t, json.Unmarshal([]byte(payload), &req))
	assert.Equal(t, "json-contract-binding", req.Name)
	assert.Equal(t, "binding", req.Mode)
	assert.Equal(t, "normal", req.TaskType)
	assert.Equal(t, 4, req.MaxWorkers)
	assert.Equal(t, 30, req.Timeout)
	assert.Equal(t, "dg", req.DeviceGroup)
	assert.Equal(t, "cg", req.CommandGroup)
	assert.Equal(t, "huawei", req.TopologyVendor)
	assert.True(t, req.AutoBuildTopology)
	assert.True(t, req.EnableRawLog)
	assert.Equal(t, 45, req.BackupSftpTimeoutSec)
	require.Len(t, req.Items, 1)
	assert.Equal(t, []string{"display version"}, req.Items[0].Commands)
	assert.Equal(t, []uint{1, 2}, req.Items[0].DeviceIDs)
	assert.Equal(t, []string{"binding", "prod"}, req.Tags)
	require.Len(t, req.TopologyFieldOverrides, 1)
	require.NotNil(t, req.TopologyFieldOverrides[0].Enabled)
	assert.True(t, *req.TopologyFieldOverrides[0].Enabled)
}

// 创建任务组时由持久化层自动填充托管字段，业务配置（含 binding 绑定模式载荷）原样落库。
func TestTaskGroupServiceCreateTaskGroupAutoTimestampsAndBindingMode(t *testing.T) {
	db := setupTaskGroupServiceTestDB(t)
	svc := NewTaskGroupServiceWithRepo(repository.NewDeviceRepositoryWithDB(db))

	enabled := true
	req := SaveTaskGroupRequest{
		Name:                   "svc-binding-create",
		Description:            "binding create",
		DeviceGroup:            "dg",
		CommandGroup:           "cg",
		MaxWorkers:             8,
		Timeout:                60,
		TaskType:               "normal",
		TopologyVendor:         "huawei",
		TopologyFieldOverrides: []models.TopologyTaskFieldOverride{{FieldKey: "version", Command: "display version", TimeoutSec: 20, Enabled: &enabled, Scene: "default"}},
		AutoBuildTopology:      true,
		Mode:                   "binding",
		Items: []models.TaskItem{{
			CommandGroupID: "cmd-1",
			Commands:       []string{"display version", "display clock"},
			DeviceIDs:      []uint{1, 2},
		}},
		Tags:                  []string{"binding", "prod"},
		EnableRawLog:          true,
		BackupSaveRootPath:    "/tmp/backup",
		BackupDirNamePattern:  "%Y-%M-%D",
		BackupFileNamePattern: "%H_startup.cfg",
		BackupStartupCommand:  "display startup",
		BackupSftpTimeoutSec:  45,
	}

	created, err := svc.CreateTaskGroup(req)
	require.NoError(t, err)
	require.NotNil(t, created)

	assert.Greater(t, created.ID, uint(0))
	assert.Equal(t, "", created.Status)
	assert.False(t, created.CreatedAt.IsZero(), "CreatedAt 应由持久化层自动填充")
	assert.False(t, created.UpdatedAt.IsZero(), "UpdatedAt 应由持久化层自动填充")
	assert.Equal(t, "binding", created.Mode)
	assert.Equal(t, "normal", created.TaskType)
	assert.Equal(t, req.Items, created.Items)
	assert.Equal(t, req.Tags, created.Tags)
	assert.False(t, created.ScheduleEnabled)

	stored, err := config.GetTaskGroup(created.ID)
	require.NoError(t, err)
	assert.Equal(t, req.Items, stored.Items)
	assert.Equal(t, req.Tags, stored.Tags)
	assert.Equal(t, req.TopologyFieldOverrides, stored.TopologyFieldOverrides)
	assert.Equal(t, "binding", stored.Mode)
	assert.Equal(t, "normal", stored.TaskType)
	assert.Equal(t, "", stored.Status)
	assert.False(t, stored.ScheduleEnabled)
}

// 更新任务组时仅写业务配置，不可变字段（Mode/TaskType/CreatedAt）与已有调度配置/运行态完整保留。
func TestTaskGroupServiceUpdateTaskGroupPreservesImmutableAndScheduleFields(t *testing.T) {
	db := setupTaskGroupServiceTestDB(t)
	svc := NewTaskGroupServiceWithRepo(repository.NewDeviceRepositoryWithDB(db))

	created, err := svc.CreateTaskGroup(SaveTaskGroupRequest{
		Name:              "svc-update-preserve",
		Description:       "初始描述",
		DeviceGroup:       "dg-old",
		CommandGroup:      "cg-old",
		MaxWorkers:        10,
		Timeout:           60,
		TaskType:          "normal",
		Mode:              "binding",
		Items:             []models.TaskItem{{Commands: []string{"display version"}, DeviceIDs: []uint{1}}},
		Tags:              []string{"initial"},
		EnableRawLog:      true,
		AutoBuildTopology: true,
	})
	require.NoError(t, err)
	require.Greater(t, created.ID, uint(0))

	require.NoError(t, config.UpdateTaskGroupScheduleConfig(created.ID, true, "cron", "*/5 * * * *", nil))
	nextRun := time.Now().Add(5 * time.Minute).Truncate(time.Second)
	lastRun := time.Now().Truncate(time.Second)
	require.NoError(t, config.UpdateTaskGroupScheduleRuntime(created.ID, map[string]interface{}{
		"next_run_at":           &nextRun,
		"last_scheduled_run_id": "run-sched-001",
		"last_scheduled_at":     &lastRun,
		"schedule_error":        "none",
	}))

	// 提交不同的 Mode/TaskType，验证服务层强制保留不可变字段。
	updated, err := svc.UpdateTaskGroup(created.ID, SaveTaskGroupRequest{
		Name:                 "svc-update-preserve-renamed",
		Description:          "更新描述",
		DeviceGroup:          "dg-new",
		CommandGroup:         "cg-new",
		MaxWorkers:           25,
		Timeout:              120,
		TaskType:             "topology",
		Mode:                 "group",
		Items:                []models.TaskItem{{Commands: []string{"display clock", "display ip int brief"}, DeviceIDs: []uint{2, 3}}},
		Tags:                 []string{"updated"},
		EnableRawLog:         false,
		AutoBuildTopology:    false,
		BackupSaveRootPath:   "/tmp/new",
		BackupSftpTimeoutSec: 90,
	})
	require.NoError(t, err)
	require.NotNil(t, updated)

	assert.Equal(t, created.ID, updated.ID)
	assert.Equal(t, "svc-update-preserve-renamed", updated.Name)
	assert.Equal(t, "更新描述", updated.Description)
	assert.Equal(t, "dg-new", updated.DeviceGroup)
	assert.Equal(t, "cg-new", updated.CommandGroup)
	assert.Equal(t, 25, updated.MaxWorkers)
	assert.Equal(t, 120, updated.Timeout)
	assert.Equal(t, []models.TaskItem{{Commands: []string{"display clock", "display ip int brief"}, DeviceIDs: []uint{2, 3}}}, updated.Items)
	assert.Equal(t, []string{"updated"}, updated.Tags)
	assert.False(t, updated.EnableRawLog)
	assert.False(t, updated.AutoBuildTopology)
	assert.Equal(t, "/tmp/new", updated.BackupSaveRootPath)
	assert.Equal(t, 90, updated.BackupSftpTimeoutSec)

	assert.Equal(t, "binding", updated.Mode, "Mode 必须保留原值")
	assert.Equal(t, "normal", updated.TaskType, "TaskType 必须保留原值")
	assert.WithinDuration(t, created.CreatedAt, updated.CreatedAt, time.Second, "CreatedAt 必须保留原值")
	assert.Equal(t, "", updated.Status)

	assert.True(t, updated.ScheduleEnabled, "已有调度配置不得被覆盖")
	assert.Equal(t, "cron", updated.ScheduleType)
	assert.Equal(t, "*/5 * * * *", updated.CronExpression)
	assert.Equal(t, "run-sched-001", updated.LastScheduledRunID)
	assert.Equal(t, "none", updated.ScheduleError)
	require.NotNil(t, updated.NextRunAt)
	assert.WithinDuration(t, nextRun, *updated.NextRunAt, time.Second)
	require.NotNil(t, updated.LastScheduledAt)
	assert.WithinDuration(t, lastRun, *updated.LastScheduledAt, time.Second)

	stored, err := config.GetTaskGroup(created.ID)
	require.NoError(t, err)
	assert.Equal(t, "svc-update-preserve-renamed", stored.Name)
	assert.Equal(t, "更新描述", stored.Description)
	assert.Equal(t, "dg-new", stored.DeviceGroup)
	assert.Equal(t, "cg-new", stored.CommandGroup)
	assert.Equal(t, 25, stored.MaxWorkers)
	assert.Equal(t, 120, stored.Timeout)
	assert.Equal(t, []models.TaskItem{{Commands: []string{"display clock", "display ip int brief"}, DeviceIDs: []uint{2, 3}}}, stored.Items)
	assert.Equal(t, []string{"updated"}, stored.Tags)
	assert.Equal(t, "binding", stored.Mode)
	assert.Equal(t, "normal", stored.TaskType)
	assert.WithinDuration(t, created.CreatedAt, stored.CreatedAt, time.Second)
	assert.Equal(t, "", stored.Status)

	assert.True(t, stored.ScheduleEnabled)
	assert.Equal(t, "cron", stored.ScheduleType)
	assert.Equal(t, "*/5 * * * *", stored.CronExpression)
	assert.Equal(t, "run-sched-001", stored.LastScheduledRunID)
	assert.Equal(t, "none", stored.ScheduleError)
	require.NotNil(t, stored.NextRunAt)
	assert.WithinDuration(t, nextRun, *stored.NextRunAt, time.Second)
	require.NotNil(t, stored.LastScheduledAt)
	assert.WithinDuration(t, lastRun, *stored.LastScheduledAt, time.Second)
}
