package taskexec

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func compileNormalConfigForTest(t *testing.T, cfg NormalTaskConfig) (*ExecutionPlan, error) {
	t.Helper()
	raw, err := json.Marshal(cfg)
	require.NoError(t, err)
	compiler := NewNormalTaskCompiler(nil)
	return compiler.Compile(context.Background(), &TaskDefinition{
		ID:     "def-normal-fix",
		Name:   "normal-fix",
		Kind:   string(RunKindNormal),
		Config: raw,
	})
}

func TestNormalizeNormal_RejectsUnresolvableDevices(t *testing.T) {
	validID, missingIPID, nonexistentID := uint(1), uint(2), uint(999)

	newRepo := func() *repository.MockDeviceRepository {
		repo := repository.NewMockDeviceRepository()
		repo.Devices[validID] = models.DeviceAsset{ID: validID, IP: "10.0.0.1", Vendor: "huawei"}
		repo.Devices[missingIPID] = models.DeviceAsset{ID: missingIPID, IP: "   ", Vendor: "huawei"}
		return repo
	}

	t.Run("group mode rejects nonexistent device", func(t *testing.T) {
		normalizer := &LaunchNormalizer{deviceRepo: newRepo()}
		group := &models.TaskGroup{
			ID:       6001,
			Name:     "normal-group-missing-device",
			TaskType: string(RunKindNormal),
			Mode:     "group",
			Items: []models.TaskItem{
				{DeviceIDs: []uint{validID, nonexistentID}, Commands: []string{"display version"}},
			},
		}

		_, err := normalizer.NormalizeTaskGroup(group)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "普通任务(group)")
		assert.Contains(t, err.Error(), "999")
	})

	t.Run("group mode rejects device missing management IP", func(t *testing.T) {
		normalizer := &LaunchNormalizer{deviceRepo: newRepo()}
		group := &models.TaskGroup{
			ID:       6002,
			Name:     "normal-group-missing-ip",
			TaskType: string(RunKindNormal),
			Mode:     "group",
			Items: []models.TaskItem{
				{DeviceIDs: []uint{validID, missingIPID}, Commands: []string{"display version"}},
			},
		}

		_, err := normalizer.NormalizeTaskGroup(group)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "普通任务(group)")
		assert.Contains(t, err.Error(), "2")
	})

	t.Run("binding mode rejects nonexistent device", func(t *testing.T) {
		normalizer := &LaunchNormalizer{deviceRepo: newRepo()}
		group := &models.TaskGroup{
			ID:       6003,
			Name:     "normal-binding-missing-device",
			TaskType: string(RunKindNormal),
			Mode:     "binding",
			Items: []models.TaskItem{
				{DeviceIDs: []uint{validID, nonexistentID}, Commands: []string{"display version"}},
			},
		}

		_, err := normalizer.NormalizeTaskGroup(group)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "普通任务(binding)任务项 #1")
		assert.Contains(t, err.Error(), "999")
	})

	t.Run("binding mode rejects device missing management IP in second item", func(t *testing.T) {
		normalizer := &LaunchNormalizer{deviceRepo: newRepo()}
		group := &models.TaskGroup{
			ID:       6004,
			Name:     "normal-binding-missing-ip",
			TaskType: string(RunKindNormal),
			Mode:     "binding",
			Items: []models.TaskItem{
				{DeviceIDs: []uint{validID}, Commands: []string{"display version"}},
				{DeviceIDs: []uint{validID, missingIPID}, Commands: []string{"display clock"}},
			},
		}

		_, err := normalizer.NormalizeTaskGroup(group)
		require.Error(t, err)
		assert.Contains(t, err.Error(), "普通任务(binding)任务项 #2")
		assert.Contains(t, err.Error(), "2")
	})
}

func TestNormalTaskCompiler_ModeADedupesDeviceIPsPreservingOrder(t *testing.T) {
	plan, err := compileNormalConfigForTest(t, NormalTaskConfig{
		Mode:       "group",
		DeviceIPs:  []string{"10.0.0.2", "10.0.0.1", " 10.0.0.2 "},
		Commands:   []string{"display version"},
		TimeoutSec: 30,
	})
	require.NoError(t, err)
	require.Len(t, plan.Stages, 1)
	require.Len(t, plan.Stages[0].Units, 2)
	assert.Equal(t, "10.0.0.2", plan.Stages[0].Units[0].Target.Key)
	assert.Equal(t, "10.0.0.1", plan.Stages[0].Units[1].Target.Key)
}

func TestNormalTaskCompiler_ModeAFiltersWhitespaceOnlyCommands(t *testing.T) {
	plan, err := compileNormalConfigForTest(t, NormalTaskConfig{
		Mode:       "group",
		DeviceIPs:  []string{"10.0.0.1"},
		Commands:   []string{"", "   ", "\t\n", "  display version  "},
		TimeoutSec: 30,
	})
	require.NoError(t, err)
	require.Len(t, plan.Stages, 1)
	require.Len(t, plan.Stages[0].Units, 1)
	steps := plan.Stages[0].Units[0].Steps
	require.Len(t, steps, 1)
	assert.Equal(t, "display version", steps[0].Command)
}

func TestNormalTaskCompiler_ModeBRejectsItemWithoutExecutableCommands(t *testing.T) {
	baseItem := NormalTaskItem{
		DeviceIPs: []string{"10.0.0.1"},
		Commands:  []string{"display version"},
	}

	t.Run("second item has device but no commands", func(t *testing.T) {
		_, err := compileNormalConfigForTest(t, NormalTaskConfig{
			Mode:       "binding",
			TimeoutSec: 30,
			Items: []NormalTaskItem{
				baseItem,
				{DeviceIPs: []string{"10.0.0.2"}},
			},
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "Mode B任务项 #2 缺少可执行命令")
	})

	t.Run("second item commands are whitespace only", func(t *testing.T) {
		_, err := compileNormalConfigForTest(t, NormalTaskConfig{
			Mode:       "binding",
			TimeoutSec: 30,
			Items: []NormalTaskItem{
				baseItem,
				{DeviceIPs: []string{"10.0.0.2"}, Commands: []string{"   ", "\t\n"}},
			},
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "Mode B任务项 #2 缺少可执行命令")
	})

	t.Run("second item has invalid command group id", func(t *testing.T) {
		_, err := compileNormalConfigForTest(t, NormalTaskConfig{
			Mode:       "binding",
			TimeoutSec: 30,
			Items: []NormalTaskItem{
				baseItem,
				{DeviceIPs: []string{"10.0.0.2"}, CommandGroupID: "invalid-command-group"},
			},
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "Mode B任务项 #2 缺少可执行命令")
	})

	t.Run("item has commands but no device", func(t *testing.T) {
		_, err := compileNormalConfigForTest(t, NormalTaskConfig{
			Mode:       "binding",
			TimeoutSec: 30,
			Items: []NormalTaskItem{
				{DeviceIPs: []string{"   "}, Commands: []string{"display version"}},
			},
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "Mode B任务项 #1 缺少目标设备")
	})

	t.Run("item has neither device nor commands", func(t *testing.T) {
		_, err := compileNormalConfigForTest(t, NormalTaskConfig{
			Mode:       "binding",
			TimeoutSec: 30,
			Items: []NormalTaskItem{
				{},
			},
		})
		require.Error(t, err)
		assert.Contains(t, err.Error(), "Mode B任务项 #1 缺少目标设备和命令")
	})
}
