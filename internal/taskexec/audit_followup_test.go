package taskexec

import (
	"context"
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/parser"
	"github.com/NetWeaverGo/core/internal/repository"
)

func TestNormalTaskCompiler_ResolvesDeviceIDsAndRejectsUnresolved(t *testing.T) {
	db := setupTestDB(t)
	if err := db.AutoMigrate(&models.DeviceAsset{}); err != nil {
		t.Fatalf("AutoMigrate DeviceAsset failed: %v", err)
	}
	dev1 := models.DeviceAsset{IP: "10.0.1.1", Port: 22, Username: "admin", Protocol: "SSH"}
	dev2 := models.DeviceAsset{IP: "10.0.1.2", Port: 22, Username: "admin", Protocol: "SSH"}
	if err := db.Create(&dev1).Error; err != nil {
		t.Fatalf("create dev1 failed: %v", err)
	}
	if err := db.Create(&dev2).Error; err != nil {
		t.Fatalf("create dev2 failed: %v", err)
	}
	deviceRepo := repository.NewDeviceRepositoryWithDB(db)

	// 1. 无 deviceRepo 时，仅传 DeviceIDs 应返回明确的未解析提示而非“需要至少一台设备”
	compilerNoRepo := NewNormalTaskCompiler(nil)
	cfgNoRepo := NormalTaskConfig{
		Mode:      "group",
		DeviceIDs: []uint{dev1.ID},
		Commands:  []string{"display version"},
	}
	rawNoRepo, _ := json.Marshal(cfgNoRepo)
	_, err := compilerNoRepo.Compile(context.Background(), &TaskDefinition{Name: "t1", Kind: string(RunKindNormal), Config: rawNoRepo})
	if err == nil || !strings.Contains(err.Error(), "未解析的 deviceIDs") {
		t.Fatalf("期望返回未解析 deviceIDs 明确错误，实际: %v", err)
	}

	// 2. 配置 deviceRepo 后，模式 A 与模式 B 仅传 DeviceIDs 均能自动解析为设备 IP
	compilerWithRepo := NewNormalTaskCompilerWithRepo(nil, deviceRepo)
	cfgModeA := NormalTaskConfig{
		Mode:      "group",
		DeviceIDs: []uint{dev2.ID, dev1.ID, dev1.ID},
		Commands:  []string{"display version"},
	}
	rawModeA, _ := json.Marshal(cfgModeA)
	planA, err := compilerWithRepo.Compile(context.Background(), &TaskDefinition{Name: "modeA", Kind: string(RunKindNormal), Config: rawModeA})
	if err != nil {
		t.Fatalf("Mode A 使用 DeviceIDs 编译失败: %v", err)
	}
	if len(planA.Stages) != 1 || len(planA.Stages[0].Units) != 2 {
		t.Fatalf("Mode A 期望 2 个去重 Unit，实际: %+v", planA.Stages)
	}

	cfgModeB := NormalTaskConfig{
		Mode: "binding",
		Items: []NormalTaskItem{
			{DeviceIDs: []uint{dev1.ID}, Commands: []string{"display clock"}},
			{DeviceIDs: []uint{dev2.ID}, Commands: []string{"display version"}},
		},
	}
	rawModeB, _ := json.Marshal(cfgModeB)
	planB, err := compilerWithRepo.Compile(context.Background(), &TaskDefinition{Name: "modeB", Kind: string(RunKindNormal), Config: rawModeB})
	if err != nil {
		t.Fatalf("Mode B 使用 DeviceIDs 编译失败: %v", err)
	}
	if len(planB.Stages) != 1 || len(planB.Stages[0].Units) != 2 {
		t.Fatalf("Mode B 期望 2 个 Unit，实际: %+v", planB.Stages)
	}

	// 3. 无效设备 ID 应报错，不静默忽略
	cfgInvalid := NormalTaskConfig{
		Mode:      "group",
		DeviceIDs: []uint{dev1.ID, 999999},
		Commands:  []string{"display version"},
	}
	rawInvalid, _ := json.Marshal(cfgInvalid)
	if _, err := compilerWithRepo.Compile(context.Background(), &TaskDefinition{Name: "invalidID", Kind: string(RunKindNormal), Config: rawInvalid}); err == nil {
		t.Fatal("期望无效 deviceID 触发编译错误，但返回了 nil")
	}
}

func TestDeviceCommandExecutor_EmptyCommandsUnitFailsInsteadOfCompleting(t *testing.T) {
	db := setupTestDB(t)
	if err := db.AutoMigrate(&models.DeviceAsset{}); err != nil {
		t.Fatalf("AutoMigrate DeviceAsset failed: %v", err)
	}
	dev := models.DeviceAsset{IP: "10.0.2.1", Port: 22, Username: "admin", Protocol: "SSH"}
	if err := db.Create(&dev).Error; err != nil {
		t.Fatalf("create device failed: %v", err)
	}

	repo := NewGormRepository(db)
	eventBus := NewEventBus(64)
	eventBus.Start()
	defer eventBus.Stop()

	now := time.Now()
	if err := repo.CreateRun(context.Background(), &TaskRun{
		ID:        "run-empty-cmd",
		Name:      "empty-cmd-test",
		RunKind:   string(RunKindNormal),
		Status:    string(RunStatusRunning),
		StartedAt: &now,
	}); err != nil {
		t.Fatalf("CreateRun failed: %v", err)
	}
	if err := repo.CreateStage(context.Background(), &TaskRunStage{
		ID:        "stage-1",
		TaskRunID: "run-empty-cmd",
		StageKind: string(StageKindDeviceCommand),
		StageName: "命令执行",
		Status:    string(StageStatusRunning),
	}); err != nil {
		t.Fatalf("CreateStage failed: %v", err)
	}
	if err := repo.CreateUnit(context.Background(), &TaskRunUnit{
		ID:            "unit-empty-1",
		TaskRunID:     "run-empty-cmd",
		TaskRunStageID: "stage-1",
		TargetType:    "device_ip",
		TargetKey:     "10.0.2.1",
		Status:        string(UnitStatusPending),
	}); err != nil {
		t.Fatalf("CreateUnit failed: %v", err)
	}

	exec := NewDeviceCommandExecutor(repository.NewDeviceRepositoryWithDB(db))
	rctx := &defaultRuntimeContext{
		runID:       "run-empty-cmd",
		ctx:         context.Background(),
		repo:        repo,
		eventBus:    eventBus,
		snapshotHub: NewSnapshotHub(eventBus),
		logger:      newNoopRuntimeLogger(),
	}

	unit := &UnitPlan{
		ID:     "unit-empty-1",
		Kind:   string(UnitKindDevice),
		Target: TargetRef{Type: "device_ip", Key: "10.0.2.1"},
		Steps:  nil,
	}
	status, err := exec.executeUnit(rctx, "stage-1", unit, nil)
	if err == nil {
		t.Fatal("期望空命令 Unit 返回错误，不应静默成功")
	}
	if status != string(UnitStatusFailed) {
		t.Fatalf("期望空命令 Unit 状态为 failed，实际: %s", status)
	}

	stored, getErr := repo.GetUnit(context.Background(), "unit-empty-1")
	if getErr != nil {
		t.Fatalf("GetUnit failed: %v", getErr)
	}
	if stored.Status != string(UnitStatusFailed) {
		t.Fatalf("数据库持久化状态期望 failed，实际: %s", stored.Status)
	}
}

func TestStartTaskDirect_BlocksConflictingActiveTarget(t *testing.T) {
	db := setupTestDB(t)
	parserManager := parser.NewParserManager()
	if err := parserManager.Bootstrap(); err != nil {
		t.Fatalf("parser bootstrap failed: %v", err)
	}
	service := NewTaskExecutionService(db, parserManager)
	service.Start()
	defer service.Stop()

	// 模拟已有一条活跃运行占用 10.0.3.1
	service.runtime.mu.Lock()
	service.runtime.activeTargets["run-existing"] = map[string]struct{}{
		"10.0.3.1": {},
	}
	service.runtime.mu.Unlock()

	def, err := service.CreateNormalTask("direct-conflict", &NormalTaskConfig{
		Mode:      "group",
		DeviceIPs: []string{"10.0.3.1"},
		Commands:  []string{"display version"},
	})
	if err != nil {
		t.Fatalf("CreateNormalTask failed: %v", err)
	}

	_, err = service.StartTask(context.Background(), def)
	if err == nil || !strings.Contains(err.Error(), "目标设备存在活跃运行冲突") {
		t.Fatalf("期望直连 StartTask 拦截活跃目标冲突，实际: %v", err)
	}
}
