package taskexec

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func TestErrorModePipeline_TaskGroupToUnitPlan(t *testing.T) {
	mockRepo := repository.NewMockDeviceRepository()
	mockRepo.Devices[1] = models.DeviceAsset{ID: 1, IP: "10.0.0.1", Vendor: "huawei"}
	normalizer := &LaunchNormalizer{deviceRepo: mockRepo}
	svc := &TaskExecutionService{}
	compiler := NewNormalTaskCompiler(nil)

	cases := []struct {
		name     string
		mode     string
		items    []models.TaskItem
		wantMode string
	}{
		{
			name: "group mode",
			mode: "group",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, Commands: []string{"display version"}},
			},
		},
		{
			name: "binding mode",
			mode: "binding",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, Commands: []string{"display version"}},
			},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			group := &models.TaskGroup{
				ID:        5001,
				Name:      "error-mode-pipeline",
				TaskType:  string(RunKindNormal),
				Mode:      tc.mode,
				ErrorMode: " SKIP ",
				Items:     tc.items,
			}

			spec, err := normalizer.NormalizeTaskGroup(group)
			require.NoError(t, err)
			require.NotNil(t, spec)
			assert.Equal(t, "skip", spec.ErrorMode, "TaskGroup -> CanonicalLaunchSpec 应透传归一化 ErrorMode")

			def, err := svc.CreateTaskDefinitionFromLaunchSpec(spec)
			require.NoError(t, err)
			require.NotNil(t, def)

			var cfg NormalTaskConfig
			require.NoError(t, json.Unmarshal(def.Config, &cfg))
			assert.Equal(t, "skip", cfg.ErrorMode, "CanonicalLaunchSpec -> NormalTaskConfig 应透传 ErrorMode")

			plan, err := compiler.Compile(context.Background(), def)
			require.NoError(t, err)
			require.Len(t, plan.Stages, 1)
			assert.Equal(t, "skip", plan.Stages[0].ErrorMode)
			require.NotEmpty(t, plan.Stages[0].Units)
			for _, unit := range plan.Stages[0].Units {
				assert.Equal(t, "skip", unit.ErrorMode, "NormalTaskConfig -> UnitPlan 应透传 ErrorMode")
			}
		})
	}
}

func TestValidateTaskGroup_RejectsInvalidErrorMode(t *testing.T) {
	db := setupErrorModeTaskGroupTestDB(t)
	_ = db

	_, err := config.CreateTaskGroup(models.TaskGroup{
		Name:      "invalid-error-mode",
		TaskType:  "normal",
		Mode:      "group",
		ErrorMode: "bogus",
		Items:     []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "不支持的错误处理模式")
}

func TestUpdateTaskGroup_PersistsErrorMode(t *testing.T) {
	db := setupErrorModeTaskGroupTestDB(t)

	created, err := config.CreateTaskGroup(models.TaskGroup{
		Name:      "error-mode-update",
		TaskType:  "normal",
		Mode:      "group",
		ErrorMode: "pause",
		Items:     []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
	})
	require.NoError(t, err)

	updated, err := config.UpdateTaskGroup(created.ID, models.TaskGroup{
		Name:      "error-mode-update",
		TaskType:  "normal",
		Mode:      "group",
		ErrorMode: " SKIP ",
		Items:     []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
	})
	require.NoError(t, err)
	assert.Equal(t, "skip", updated.ErrorMode)

	var stored models.TaskGroup
	require.NoError(t, db.First(&stored, created.ID).Error)
	assert.Equal(t, "skip", stored.ErrorMode, "UpdateTaskGroup 必须持久化 error_mode 列")

	// 非法值必须在写库前被拒绝。
	_, err = config.UpdateTaskGroup(created.ID, models.TaskGroup{
		Name:      "error-mode-update",
		TaskType:  "normal",
		Mode:      "group",
		ErrorMode: "invalid",
		Items:     []models.TaskItem{{DeviceIDs: []uint{1}, Commands: []string{"display version"}}},
	})
	require.Error(t, err)
	require.NoError(t, db.First(&stored, created.ID).Error)
	assert.Equal(t, "skip", stored.ErrorMode, "非法更新不得覆盖已持久化值")
}

func TestResolveEffectiveErrorMode(t *testing.T) {
	cases := []struct {
		name           string
		unitMode       string
		settingsMode   string
		triggerSource  string
		wantMode       string
		wantDowngraded bool
	}{
		{
			name:          "manual fallback to global",
			settingsMode:  "skip",
			triggerSource: "manual",
			wantMode:      "skip",
		},
		{
			name:          "manual task override global",
			unitMode:      "ABORT",
			settingsMode:  "skip",
			triggerSource: "manual",
			wantMode:      "abort",
		},
		{
			name:          "manual default pause",
			triggerSource: "manual",
			wantMode:      "pause",
		},
		{
			name:           "schedule default pause downgrades to abort",
			triggerSource:  "schedule",
			wantMode:       "abort",
			wantDowngraded: true,
		},
		{
			name:           "schedule pause from global downgrades to abort",
			settingsMode:   "pause",
			triggerSource:  "schedule",
			wantMode:       "abort",
			wantDowngraded: true,
		},
		{
			name:          "schedule skip stays skip",
			unitMode:      "SKIP",
			settingsMode:  "pause",
			triggerSource: "schedule",
			wantMode:      "skip",
		},
		{
			name:          "schedule abort stays abort",
			unitMode:      "abort",
			settingsMode:  "pause",
			triggerSource: "schedule",
			wantMode:      "abort",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			mode, downgraded := resolveEffectiveErrorMode(tc.unitMode, tc.settingsMode, tc.triggerSource)
			assert.Equal(t, tc.wantMode, mode)
			assert.Equal(t, tc.wantDowngraded, downgraded)
		})
	}
}

func setupErrorModeTaskGroupTestDB(t *testing.T) *gorm.DB {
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
