package taskexec

import (
	"context"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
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

func TestNormalTaskCompiler_ModeBSplitsSameDevicePerItem(t *testing.T) {
	cfg := NormalTaskConfig{
		Mode:       "binding",
		TimeoutSec: 30,
		Items: []NormalTaskItem{
			{DeviceIPs: []string{"10.0.0.1", "10.0.0.2"}, Commands: []string{"system-view", "vlan 10"}},
			{DeviceIPs: []string{"10.0.0.1"}, Commands: []string{"quit", "save"}},
		},
	}
	raw, err := json.Marshal(cfg)
	require.NoError(t, err)

	compiler := NewNormalTaskCompiler(nil)
	plan, err := compiler.Compile(context.Background(), &TaskDefinition{
		ID:     "def-mode-b",
		Name:   "mode-b-merge",
		Kind:   string(RunKindNormal),
		Config: raw,
	})
	require.NoError(t, err)
	require.Len(t, plan.Stages, 1)

	// 按（子任务项 × 设备）拆分为独立 Unit，顺序为 item0 的设备顺序再 item1
	units := plan.Stages[0].Units
	require.Len(t, units, 3)

	assert.Equal(t, "10.0.0.1", units[0].Target.Key)
	assert.Equal(t, "unit-item0-0-10.0.0.1", units[0].ID)
	assert.Equal(t, "子任务 #1", units[0].Label)
	require.Len(t, units[0].Steps, 2)
	assert.Equal(t, "system-view", units[0].Steps[0].Command)
	assert.Equal(t, "vlan 10", units[0].Steps[1].Command)
	assert.Equal(t, "item0_cmd0", units[0].Steps[0].CommandKey)

	assert.Equal(t, "10.0.0.2", units[1].Target.Key)
	assert.Equal(t, "unit-item0-1-10.0.0.2", units[1].ID)
	assert.Equal(t, "子任务 #1", units[1].Label)
	require.Len(t, units[1].Steps, 2)
	assert.Equal(t, "system-view", units[1].Steps[0].Command)
	assert.Equal(t, "vlan 10", units[1].Steps[1].Command)

	assert.Equal(t, "10.0.0.1", units[2].Target.Key)
	assert.Equal(t, "unit-item1-0-10.0.0.1", units[2].ID)
	assert.Equal(t, "子任务 #2", units[2].Label)
	require.Len(t, units[2].Steps, 2)
	assert.Equal(t, "quit", units[2].Steps[0].Command)
	assert.Equal(t, "save", units[2].Steps[1].Command)
	assert.Equal(t, "item1_cmd0", units[2].Steps[0].CommandKey)
}

func setupStage3CommandGroupDB(t *testing.T, commands []string) uint {
	t.Helper()

	dsn := fmt.Sprintf("file:%s?mode=memory&cache=private", strings.ReplaceAll(t.Name(), "/", "_"))
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&models.CommandGroup{}))

	seed := &models.CommandGroup{
		Name:     "stage3-mixed-command-group",
		Commands: commands,
	}
	require.NoError(t, db.Create(seed).Error)
	require.NotZero(t, seed.ID)

	originalDB := config.DB
	config.DB = db
	t.Cleanup(func() {
		config.DB = originalDB
	})

	return seed.ID
}

func TestNormalTaskCompiler_ModeBSplitsMixedCommandGroupAndDirectCommands(t *testing.T) {
	groupCommands := []string{"display version", "display vlan"}
	customCommands := []string{"display clock", "display arp"}
	seededID := setupStage3CommandGroupDB(t, groupCommands)

	cfg := NormalTaskConfig{
		Mode:       "binding",
		TimeoutSec: 30,
		Items: []NormalTaskItem{
			{DeviceIPs: []string{"10.0.0.1"}, CommandGroupID: fmt.Sprintf("%d", seededID)},
			{DeviceIPs: []string{"10.0.0.1", "10.0.0.2"}, Commands: customCommands},
		},
	}
	raw, err := json.Marshal(cfg)
	require.NoError(t, err)

	compiler := NewNormalTaskCompiler(nil)
	plan, err := compiler.Compile(context.Background(), &TaskDefinition{
		ID:     "def-mode-b-mixed-sources",
		Name:   "mode-b-mixed-sources",
		Kind:   string(RunKindNormal),
		Config: raw,
	})
	require.NoError(t, err)
	require.Len(t, plan.Stages, 1)

	units := plan.Stages[0].Units
	require.Len(t, units, 3)

	stepCommands := func(unit UnitPlan) []string {
		cmds := make([]string, 0, len(unit.Steps))
		for _, step := range unit.Steps {
			cmds = append(cmds, step.Command)
		}
		return cmds
	}

	// 任务项 1：10.0.0.1 命令组独立 Unit
	assert.Equal(t, "10.0.0.1", units[0].Target.Key)
	assert.Equal(t, fmt.Sprintf("子任务 #1 (命令组 %d)", seededID), units[0].Label)
	assert.Equal(t, groupCommands, stepCommands(units[0]))

	// 任务项 2：10.0.0.1 直接命令独立 Unit
	assert.Equal(t, "10.0.0.1", units[1].Target.Key)
	assert.Equal(t, "子任务 #2", units[1].Label)
	assert.Equal(t, customCommands, stepCommands(units[1]))

	// 任务项 2：10.0.0.2 直接命令独立 Unit
	assert.Equal(t, "10.0.0.2", units[2].Target.Key)
	assert.Equal(t, "子任务 #2", units[2].Label)
	assert.Equal(t, customCommands, stepCommands(units[2]))
}

func TestLaunchValidator_SkipsTerminalUnitsAndChecksMemoryActiveTargets(t *testing.T) {
	db := setupTestDB(t)
	repo := NewGormRepository(db)
	now := time.Now()

	run := &TaskRun{
		ID:        "run-active-conflict",
		Name:      "active",
		RunKind:   string(RunKindNormal),
		Status:    string(RunStatusRunning),
		CreatedAt: now,
		UpdatedAt: now,
	}
	require.NoError(t, repo.CreateRun(context.Background(), run))
	// 10.0.0.1 已处于终态 completed，不应再视为冲突
	require.NoError(t, repo.CreateUnit(context.Background(), &TaskRunUnit{
		ID:             "u-done",
		TaskRunID:      run.ID,
		TaskRunStageID: "stage-1",
		TargetType:     "device_ip",
		TargetKey:      "10.0.0.1",
		Status:         string(UnitStatusCompleted),
		CreatedAt:      now,
		UpdatedAt:      now,
	}))
	// 10.0.0.2 仍处于 running，应视为冲突
	require.NoError(t, repo.CreateUnit(context.Background(), &TaskRunUnit{
		ID:             "u-run",
		TaskRunID:      run.ID,
		TaskRunStageID: "stage-1",
		TargetType:     "device_ip",
		TargetKey:      "10.0.0.2",
		Status:         string(UnitStatusRunning),
		CreatedAt:      now,
		UpdatedAt:      now,
	}))

	validator := &LaunchValidator{
		repo: repo,
		activeTargetProvider: func() map[string]struct{} {
			// 10.0.0.3 刚注册在内存中，尚未落库 Unit
			return map[string]struct{}{"10.0.0.3": {}}
		},
	}

	spec := &CanonicalLaunchSpec{
		RunKind: string(RunKindNormal),
		Normal: &CanonicalNormal{
			Mode:      "group",
			DeviceIPs: []string{"10.0.0.1", "10.0.0.2", "10.0.0.3"},
		},
	}
	conflicts, err := validator.findConflictingActiveRunTargets(context.Background(), spec)
	require.NoError(t, err)
	assert.Equal(t, []string{"10.0.0.2", "10.0.0.3"}, conflicts)
}

func TestResolveDeviceConnectionRouting(t *testing.T) {
	mockRepo := repository.NewMockDeviceRepository()
	mockRepo.Devices[10] = models.DeviceAsset{ID: 10, IP: "10.99.0.1", Port: 22, Username: "bastion", Password: "bpw"}

	t.Run("valid jumphost returns JumpHostConfig", func(t *testing.T) {
		jhID := uint(10)
		dev := &models.DeviceAsset{ID: 1, IP: "192.168.10.1", ConnectMode: "jumphost", JumpHostID: &jhID}
		jh, proxyAddr, err := resolveDeviceConnectionRouting(mockRepo, dev, nil)
		require.NoError(t, err)
		assert.Empty(t, proxyAddr)
		require.NotNil(t, jh)
		assert.Equal(t, "10.99.0.1", jh.IP)
		assert.Equal(t, 22, jh.Port)
		assert.Equal(t, "bastion", jh.Username)
	})

	t.Run("self referencing jumphost rejected", func(t *testing.T) {
		selfID := uint(10)
		dev := &models.DeviceAsset{ID: 10, IP: "10.99.0.1", ConnectMode: "jumphost", JumpHostID: &selfID}
		_, _, err := resolveDeviceConnectionRouting(mockRepo, dev, nil)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "不能指向自身")
	})

	t.Run("missing jumphost rejected", func(t *testing.T) {
		badID := uint(999)
		dev := &models.DeviceAsset{ID: 2, IP: "192.168.10.2", ConnectMode: "jumphost", JumpHostID: &badID}
		_, _, err := resolveDeviceConnectionRouting(mockRepo, dev, nil)
		require.Error(t, err)
	})
}

func TestSnapshotHub_ApplyPatchStatus_DistinguishesFoundAndChanged(t *testing.T) {
	hub := NewSnapshotHub(nil)
	now := time.Now()
	hub.EnsureRun(&TaskRun{ID: "run-s3", Name: "s3", Status: string(RunStatusRunning), Progress: 10, CreatedAt: now, UpdatedAt: now})
	hub.UpsertStage("run-s3", &TaskRunStage{ID: "stg-s3", TaskRunID: "run-s3", Status: string(StageStatusRunning), Progress: 20})
	hub.UpsertUnit("run-s3", &TaskRunUnit{ID: "u-s3", TaskRunID: "run-s3", TaskRunStageID: "stg-s3", Status: string(UnitStatusRunning), TotalSteps: 4, DoneSteps: 1})

	// 相同进度 patch 应返回 found=true, changed=false（不触发 refreshSnapshot）
	p := 10
	found, changed := hub.ApplyRunPatchStatus("run-s3", &RunPatch{Progress: &p})
	assert.True(t, found)
	assert.False(t, changed)

	sp := 20
	found, changed = hub.ApplyStagePatchStatus("run-s3", "stg-s3", &StagePatch{Progress: &sp})
	assert.True(t, found)
	assert.False(t, changed)

	ds := 1
	found, changed = hub.ApplyUnitPatchStatus("run-s3", "u-s3", &UnitPatch{DoneSteps: &ds})
	assert.True(t, found)
	assert.False(t, changed)

	// 不存在的 ID 返回 found=false
	found, changed = hub.ApplyUnitPatchStatus("run-s3", "missing", &UnitPatch{DoneSteps: &ds})
	assert.False(t, found)
	assert.False(t, changed)
}

func TestBizCompareExecutor_UpdatesUnitStatus(t *testing.T) {
	db := setupTestDB(t)
	taskRepo := NewGormRepository(db)
	eventBus := NewEventBus(100)
	eventBus.Start()
	defer eventBus.Stop()
	snapshotHub := NewSnapshotHub(eventBus)
	defer snapshotHub.Close()

	now := time.Now()
	run := &TaskRun{ID: "run-bc-s3", Name: "bc", RunKind: string(RunKindBizCompare), Status: string(RunStatusRunning), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, taskRepo.CreateRun(context.Background(), run))
	stg := &TaskRunStage{ID: "stg-bc-s3", TaskRunID: run.ID, StageKind: string(StageKindBizCompareCollect), Status: string(StageStatusRunning), TotalUnits: 1, CreatedAt: now, UpdatedAt: now}
	require.NoError(t, taskRepo.CreateStage(context.Background(), stg))
	unit := &TaskRunUnit{ID: "u-bc-s3", TaskRunID: run.ID, TaskRunStageID: stg.ID, TargetType: "device_ip", TargetKey: "10.88.88.88", Status: string(UnitStatusPending), CreatedAt: now, UpdatedAt: now}
	require.NoError(t, taskRepo.CreateUnit(context.Background(), unit))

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

	exec := NewBizCompareExecutor(repository.NewMockDeviceRepository())
	err := exec.Run(rtCtx, &StagePlan{
		ID:          stg.ID,
		Kind:        string(StageKindBizCompareCollect),
		Name:        "bizcompare",
		Concurrency: 1,
		Units: []UnitPlan{
			{ID: unit.ID, Kind: string(UnitKindDevice), Target: TargetRef{Type: "device_ip", Key: "10.88.88.88"}},
		},
	})
	assert.Error(t, err, "全量失败时应返回错误")

	gotUnit, gErr := taskRepo.GetUnit(context.Background(), unit.ID)
	require.NoError(t, gErr)
	assert.Equal(t, string(UnitStatusFailed), gotUnit.Status, "BizCompareExecutor 必须更新 Unit 终态，不能停留在 pending")
}

func TestInspectionPipeline_SanitizesEchoAndFilename(t *testing.T) {
	useTempStorageRoot(t)
	exec := NewInspectionCollectExecutor(nil)
	holder := GetRunData("run-s3-sanitize")
	defer ReleaseRunData("run-s3-sanitize")

	cmd := "display current-configuration | include aaa/bbb:ccc"
	secretEcho := "local-user admin password irreversible-cipher MyPlainSecret123!\n"
	unit := &UnitPlan{
		Steps: []StepPlan{{Kind: "command", Command: cmd}},
	}

	done, err := exec.collectUnitCommandsWithMeta(context.Background(), "run-s3-sanitize", "10.0.0.9", "huawei", "S5700", unit, holder, nil, func(string) (string, error) {
		return secretEcho, nil
	})
	require.NoError(t, err)
	assert.Equal(t, 1, done)

	rawPath := config.GetPathManager().GetInspectionRawFilePath("run-s3-sanitize", "10.0.0.9", inspectionRawFileName(cmd))
	assert.False(t, strings.ContainsAny(filepath.Base(rawPath), `/|\:`), "文件名不得包含非法路径字符: %s", filepath.Base(rawPath))

	content, readErr := os.ReadFile(rawPath)
	require.NoError(t, readErr)
	assert.NotContains(t, string(content), "MyPlainSecret123!", "落盘原始回显必须经过脱敏")
}
