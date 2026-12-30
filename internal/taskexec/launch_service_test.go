package taskexec

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
)

func setupTopologyResolverConfigDB(t *testing.T) *gorm.DB {
	t.Helper()

	dsn := fmt.Sprintf("file:%s?mode=memory&cache=private", t.Name())
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&models.TopologyVendorFieldCommand{}))

	originalDB := config.DB
	config.DB = db
	t.Cleanup(func() {
		config.DB = originalDB
	})

	// 重置种子单例，避免跨测试污染
	topologyCommandSeedOnce = sync.Once{}
	topologyCommandSeedErr = nil

	return db
}

func TestCreateTaskDefinitionFromLaunchSpec_UsesTopologyVendorFallback(t *testing.T) {
	setupTopologyResolverConfigDB(t)

	service := &TaskExecutionService{}
	spec := &CanonicalLaunchSpec{
		TaskGroupID:       1001,
		TaskNameSnapshot:  "topology-task",
		RunKind:           string(RunKindTopology),
		TopologyVendor:    "h3c",
		Concurrency:       4,
		TimeoutSec:        180,
		EnableRawLog:      true,
		AutoBuildTopology: true,
		Topology: &CanonicalTopology{
			DeviceIDs: []uint{11, 12},
			DeviceIPs: []string{"10.10.10.11", "10.10.10.12"},
			Vendor:    "",
			FieldOverrides: []models.TopologyTaskFieldOverride{
				{FieldKey: "lldp_neighbor", Command: "display lldp neighbor verbose", TimeoutSec: 90},
			},
		},
	}

	def, err := service.CreateTaskDefinitionFromLaunchSpec(spec)
	require.NoError(t, err)
	require.NotNil(t, def)

	var cfg TopologyTaskConfig
	require.NoError(t, json.Unmarshal(def.Config, &cfg))
	assert.Equal(t, "h3c", cfg.Vendor)
	assert.Equal(t, []uint{11, 12}, cfg.DeviceIDs)
	assert.Equal(t, []string{"10.10.10.11", "10.10.10.12"}, cfg.DeviceIPs)
	require.Len(t, cfg.FieldOverrides, 1)
	assert.Equal(t, "lldp_neighbor", cfg.FieldOverrides[0].FieldKey)
	require.NotEmpty(t, cfg.ResolvedCommands)

	foundVendor := false
	for _, cmd := range cfg.ResolvedCommands {
		if cmd.ResolvedVendor == "h3c" {
			foundVendor = true
			break
		}
	}
	assert.True(t, foundVendor, "resolved commands should include h3c vendor context")
}

func TestCreateTaskDefinitionFromLaunchSpec_PrefersCanonicalTopologyVendor(t *testing.T) {
	setupTopologyResolverConfigDB(t)

	service := &TaskExecutionService{}
	spec := &CanonicalLaunchSpec{
		TaskGroupID:      1002,
		TaskNameSnapshot: "topology-task-explicit-vendor",
		RunKind:          string(RunKindTopology),
		TopologyVendor:   "h3c",
		Topology: &CanonicalTopology{
			DeviceIDs: []uint{21},
			DeviceIPs: []string{"10.20.20.21"},
			Vendor:    "cisco",
		},
	}

	def, err := service.CreateTaskDefinitionFromLaunchSpec(spec)
	require.NoError(t, err)
	require.NotNil(t, def)

	var cfg TopologyTaskConfig
	require.NoError(t, json.Unmarshal(def.Config, &cfg))
	assert.Equal(t, "cisco", cfg.Vendor)
	require.NotEmpty(t, cfg.ResolvedCommands)

	foundCisco := false
	for _, cmd := range cfg.ResolvedCommands {
		if cmd.ResolvedVendor == "cisco" {
			foundCisco = true
			break
		}
	}
	assert.True(t, foundCisco, "resolved commands should include cisco vendor context")
}

func TestNormalizeTaskGroup_PropagatesTopologyOverrides(t *testing.T) {
	mockRepo := repository.NewMockDeviceRepository()
	mockRepo.Devices[1] = models.DeviceAsset{ID: 1, IP: "192.168.100.1", Vendor: "huawei"}
	mockRepo.Devices[2] = models.DeviceAsset{ID: 2, IP: "192.168.100.2", Vendor: "huawei"}

	normalizer := &LaunchNormalizer{deviceRepo: mockRepo}
	enabled := true
	taskGroup := &models.TaskGroup{
		ID:             2001,
		Name:           "topology-group",
		TaskType:       string(RunKindTopology),
		TopologyVendor: "huawei",
		Items: []models.TaskItem{
			{DeviceIDs: []uint{2, 1, 1}},
		},
		TopologyFieldOverrides: []models.TopologyTaskFieldOverride{
			{FieldKey: "lldp_neighbor", Command: "display lldp neighbor verbose", TimeoutSec: 45, Enabled: &enabled},
		},
	}

	spec, err := normalizer.NormalizeTaskGroup(taskGroup)
	require.NoError(t, err)
	require.NotNil(t, spec)
	require.NotNil(t, spec.Topology)

	assert.Equal(t, []uint{1, 2}, spec.Topology.DeviceIDs)
	assert.Equal(t, []string{"192.168.100.1", "192.168.100.2"}, spec.Topology.DeviceIPs)
	assert.Equal(t, "huawei", spec.Topology.Vendor)
	require.Len(t, spec.Topology.FieldOverrides, 1)
	assert.Equal(t, "lldp_neighbor", spec.Topology.FieldOverrides[0].FieldKey)
	assert.Equal(t, 45, spec.Topology.FieldOverrides[0].TimeoutSec)
	require.NotNil(t, spec.Topology.FieldOverrides[0].Enabled)
	assert.True(t, *spec.Topology.FieldOverrides[0].Enabled)
}

func TestNormalizeAndBuildInspectionTask(t *testing.T) {
	mockRepo := repository.NewMockDeviceRepository()
	mockRepo.Devices[1] = models.DeviceAsset{ID: 1, IP: "10.0.0.1", Vendor: "huawei"}
	mockRepo.Devices[2] = models.DeviceAsset{ID: 2, IP: "10.0.0.2", Vendor: "huawei"}

	normalizer := &LaunchNormalizer{deviceRepo: mockRepo}
	taskGroup := &models.TaskGroup{
		ID:           3001,
		Name:         "华为交换机健康巡检",
		TaskType:     string(RunKindInspection),
		CommandGroup: "tpl-huawei-ce",
		MaxWorkers:   5,
		Timeout:      90,
		Items: []models.TaskItem{
			{DeviceIDs: []uint{2, 1}},
		},
	}

	spec, err := normalizer.NormalizeTaskGroup(taskGroup)
	require.NoError(t, err)
	require.NotNil(t, spec)
	assert.Equal(t, string(RunKindInspection), spec.RunKind)
	require.NotNil(t, spec.Inspection)
	assert.Equal(t, "tpl-huawei-ce", spec.Inspection.TemplateID)
	assert.Equal(t, []string{"10.0.0.1", "10.0.0.2"}, spec.Inspection.DeviceIPs)

	// 校验 specTargetIPs
	targetIPs := specTargetIPs(spec)
	assert.Equal(t, []string{"10.0.0.1", "10.0.0.2"}, targetIPs)

	// 验证验证器
	validator := &LaunchValidator{repo: nil, deviceRepo: mockRepo}
	// 不含冲突检查（repo=nil 时传 context 需轻量）
	require.NoError(t, validator.ValidateLaunchSpec(nil, spec))

	// 创建 TaskDefinition
	svc := &TaskExecutionService{}
	def, err := svc.CreateTaskDefinitionFromLaunchSpec(spec)
	require.NoError(t, err)
	require.NotNil(t, def)
	assert.Equal(t, string(RunKindInspection), def.Kind)

	var cfg InspectionTaskConfig
	require.NoError(t, json.Unmarshal(def.Config, &cfg))
	assert.Equal(t, "tpl-huawei-ce", cfg.TemplateID)
	assert.Equal(t, []string{"10.0.0.1", "10.0.0.2"}, cfg.DeviceIPs)
	assert.Equal(t, 5, cfg.Concurrency)
	assert.Equal(t, 90, cfg.TimeoutSec)
}

func TestNormalizeNormal_PreservesCommandOrderAndDuplicates(t *testing.T) {
	mockRepo := repository.NewMockDeviceRepository()
	mockRepo.Devices[1] = models.DeviceAsset{ID: 1, IP: "10.0.0.1", Vendor: "huawei"}

	normalizer := &LaunchNormalizer{deviceRepo: mockRepo}
	expectedCmds := []string{
		"system-view",
		"interface GE0/0/1",
		"description uplink",
		"quit",
		"interface GE0/0/2",
		"description downlink",
		"quit",
		"save",
	}

	t.Run("group mode keeps order and duplicates", func(t *testing.T) {
		group := &models.TaskGroup{
			ID:       4001,
			Name:     "normal-group-order",
			TaskType: string(RunKindNormal),
			Mode:     "group",
			Items: []models.TaskItem{
				{
					DeviceIDs: []uint{1},
					Commands:  []string{"  system-view  ", "", "interface GE0/0/1", "description uplink", "quit", "interface GE0/0/2", "description downlink", "quit", "save"},
				},
			},
		}
		spec, err := normalizer.NormalizeTaskGroup(group)
		require.NoError(t, err)
		require.NotNil(t, spec.Normal)
		assert.Equal(t, expectedCmds, spec.Normal.GroupCommands)
	})

	t.Run("binding mode keeps order and duplicates", func(t *testing.T) {
		group := &models.TaskGroup{
			ID:       4002,
			Name:     "normal-binding-order",
			TaskType: string(RunKindNormal),
			Mode:     "binding",
			Items: []models.TaskItem{
				{
					DeviceIDs: []uint{1},
					Commands:  []string{"system-view", " ", "interface GE0/0/1", "description uplink", "quit", "interface GE0/0/2", "description downlink", "quit", "save"},
				},
			},
		}
		spec, err := normalizer.NormalizeTaskGroup(group)
		require.NoError(t, err)
		require.NotNil(t, spec.Normal)
		require.Len(t, spec.Normal.Items, 1)
		assert.Equal(t, expectedCmds, spec.Normal.Items[0].Commands)
	})
}

// setupBindingCommandGroupDB 为模式 B 混合命令源测试创建内存 SQLite，挂载 config.DB 并写入一条命令组。
func setupBindingCommandGroupDB(t *testing.T, commands []string) uint {
	t.Helper()

	dsn := fmt.Sprintf("file:%s?mode=memory&cache=private", strings.ReplaceAll(t.Name(), "/", "_"))
	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{})
	require.NoError(t, err)
	require.NoError(t, db.AutoMigrate(&models.CommandGroup{}))

	seed := &models.CommandGroup{
		Name:     "binding-mixed-command-group",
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

func TestNormalizeTaskGroup_ModeBMixedCommandSourcesEndToEnd(t *testing.T) {
	groupCommands := []string{"display version", "display interface brief"}
	customCommands := []string{"display clock", "display arp"}
	seededID := setupBindingCommandGroupDB(t, groupCommands)

	mockRepo := repository.NewMockDeviceRepository()
	mockRepo.Devices[1] = models.DeviceAsset{ID: 1, IP: "10.0.0.1", Vendor: "huawei"}
	mockRepo.Devices[2] = models.DeviceAsset{ID: 2, IP: "10.0.0.2", Vendor: "huawei"}
	mockRepo.Devices[3] = models.DeviceAsset{ID: 3, IP: "10.0.0.3", Vendor: "huawei"}

	normalizer := &LaunchNormalizer{deviceRepo: mockRepo}
	taskGroup := &models.TaskGroup{
		ID:         5001,
		Name:       "normal-binding-mixed-sources",
		TaskType:   string(RunKindNormal),
		Mode:       "binding",
		MaxWorkers: 2,
		Timeout:    45,
		Items: []models.TaskItem{
			{DeviceIDs: []uint{1, 2}, CommandGroupID: fmt.Sprintf("%d", seededID), Commands: nil},
			{DeviceIDs: []uint{1, 3}, CommandGroupID: "", Commands: []string{"display clock", " ", "display arp"}},
		},
	}

	spec, err := normalizer.NormalizeTaskGroup(taskGroup)
	require.NoError(t, err)
	require.NotNil(t, spec.Normal)
	assert.Equal(t, "binding", spec.Normal.Mode)
	require.Len(t, spec.Normal.Items, 2)

	// 任务项 1 仅引用命令组，应解析出命令组命令
	item1 := spec.Normal.Items[0]
	assert.Equal(t, []uint{1, 2}, item1.DeviceIDs)
	assert.Equal(t, []string{"10.0.0.1", "10.0.0.2"}, item1.DeviceIPs)
	assert.Equal(t, fmt.Sprintf("%d", seededID), item1.CommandGroupID)
	assert.Equal(t, groupCommands, item1.Commands)

	// 任务项 2 仅配置自定义命令，应过滤空白并去除首尾空格
	item2 := spec.Normal.Items[1]
	assert.Equal(t, []uint{1, 3}, item2.DeviceIDs)
	assert.Equal(t, []string{"10.0.0.1", "10.0.0.3"}, item2.DeviceIPs)
	assert.Equal(t, "", item2.CommandGroupID)
	assert.Equal(t, customCommands, item2.Commands)

	validator := &LaunchValidator{repo: nil, deviceRepo: mockRepo}
	require.NoError(t, validator.ValidateLaunchSpec(context.Background(), spec))

	svc := &TaskExecutionService{}
	def, err := svc.CreateTaskDefinitionFromLaunchSpec(spec)
	require.NoError(t, err)
	require.NotNil(t, def)

	compiler := NewNormalTaskCompiler(nil)
	plan, err := compiler.Compile(context.Background(), def)
	require.NoError(t, err)
	require.Len(t, plan.Stages, 1)
	units := plan.Stages[0].Units
	require.Len(t, units, 4)

	stepCommands := func(unit UnitPlan) []string {
		cmds := make([]string, 0, len(unit.Steps))
		for _, step := range unit.Steps {
			cmds = append(cmds, step.Command)
		}
		return cmds
	}

	groupLabel := fmt.Sprintf("子任务 #1 (命令组 %d)", seededID)

	// 任务项 1（命令组）：10.0.0.1、10.0.0.2 各自独立 Unit
	assert.Equal(t, "10.0.0.1", units[0].Target.Key)
	assert.Equal(t, groupLabel, units[0].Label)
	assert.Equal(t, groupCommands, stepCommands(units[0]))

	assert.Equal(t, "10.0.0.2", units[1].Target.Key)
	assert.Equal(t, groupLabel, units[1].Label)
	assert.Equal(t, groupCommands, stepCommands(units[1]))

	// 任务项 2（自定义命令）：10.0.0.1、10.0.0.3 各自独立 Unit，不与任务项 1 合并
	assert.Equal(t, "10.0.0.1", units[2].Target.Key)
	assert.Equal(t, "子任务 #2", units[2].Label)
	assert.Equal(t, customCommands, stepCommands(units[2]))

	assert.Equal(t, "10.0.0.3", units[3].Target.Key)
	assert.Equal(t, "子任务 #2", units[3].Label)
	assert.Equal(t, customCommands, stepCommands(units[3]))
}

func TestNormalizeTaskGroup_ModeBRejectsMissingCommandGroup(t *testing.T) {
	seededID := setupBindingCommandGroupDB(t, []string{"display version"})
	missingID := seededID + 100000

	mockRepo := repository.NewMockDeviceRepository()
	mockRepo.Devices[1] = models.DeviceAsset{ID: 1, IP: "10.0.0.1", Vendor: "huawei"}

	normalizer := &LaunchNormalizer{deviceRepo: mockRepo}
	taskGroup := &models.TaskGroup{
		ID:       5002,
		Name:     "normal-binding-missing-command-group",
		TaskType: string(RunKindNormal),
		Mode:     "binding",
		Items: []models.TaskItem{
			{DeviceIDs: []uint{1}, CommandGroupID: fmt.Sprintf("%d", missingID)},
		},
	}

	_, err := normalizer.NormalizeTaskGroup(taskGroup)
	require.Error(t, err)
	assert.Contains(t, err.Error(), "命令组不存在")
}
