package config

import (
	"fmt"
	"strings"
	"testing"

	"github.com/NetWeaverGo/core/internal/models"
)

// TestNormalizeTaskGroup_DefaultTaskType 验证任务模板默认类型规范化
func TestNormalizeTaskGroup_DefaultTaskType(t *testing.T) {
	group := &models.TaskGroup{}
	normalizeTaskGroup(group)
	if group.TaskType != "normal" {
		t.Fatalf("TaskType = %q, want %q", group.TaskType, "normal")
	}
}

// TestNormalizeTaskGroup_KeepTaskType 验证已有任务类型不会被覆盖
func TestNormalizeTaskGroup_KeepTaskType(t *testing.T) {
	group := &models.TaskGroup{TaskType: "topology"}
	normalizeTaskGroup(group)
	if group.TaskType != "topology" {
		t.Fatalf("TaskType = %q, want %q", group.TaskType, "topology")
	}
}

func TestValidateTaskGroupTopology_InvalidField(t *testing.T) {
	group := &models.TaskGroup{
		Name:     "topology-invalid-field",
		TaskType: "topology",
		TopologyFieldOverrides: []models.TopologyTaskFieldOverride{
			{FieldKey: "unknown_field", Command: "display foo", TimeoutSec: 30},
		},
	}

	err := validateTaskGroup(group)
	if err == nil {
		t.Fatal("expected error for invalid topology field key, got nil")
	}
}

func TestValidateTaskGroupTopology_EnableWithoutCommand(t *testing.T) {
	enabled := true
	group := &models.TaskGroup{
		Name:     "topology-enable-empty-command",
		TaskType: "topology",
		TopologyFieldOverrides: []models.TopologyTaskFieldOverride{
			{FieldKey: "lldp_neighbor", Enabled: &enabled, TimeoutSec: 30},
		},
	}

	err := validateTaskGroup(group)
	if err == nil {
		t.Fatal("expected error for enabled topology field with empty command, got nil")
	}
}

func TestValidateTaskGroupTopology_DisableRequiredField(t *testing.T) {
	disabled := false
	group := &models.TaskGroup{
		Name:     "topology-disable-required",
		TaskType: "topology",
		TopologyFieldOverrides: []models.TopologyTaskFieldOverride{
			{FieldKey: "version", Enabled: &disabled},
		},
	}

	err := validateTaskGroup(group)
	if err == nil {
		t.Fatal("expected error when disabling required topology field, got nil")
	}
}

func TestValidateTaskGroupTopology_AllFieldsDisabled(t *testing.T) {
	disabled := false
	overrides := make([]models.TopologyTaskFieldOverride, 0)
	for _, spec := range topologyFieldCatalogForValidation() {
		overrides = append(overrides, models.TopologyTaskFieldOverride{
			FieldKey: spec.FieldKey,
			Enabled:  &disabled,
		})
	}
	group := &models.TaskGroup{
		Name:                   "topology-all-disabled",
		TaskType:               "topology",
		TopologyFieldOverrides: overrides,
	}

	err := validateTaskGroup(group)
	if err == nil {
		t.Fatal("expected error when all topology fields are disabled, got nil")
	}
}

func TestValidateTaskGroupTopology_ValidOverrides(t *testing.T) {
	enabled := true
	group := &models.TaskGroup{
		Name:     "topology-valid-overrides",
		TaskType: "topology",
		TopologyFieldOverrides: []models.TopologyTaskFieldOverride{
			{FieldKey: "lldp_neighbor", Command: "display lldp neighbor verbose", TimeoutSec: 60, Enabled: &enabled},
			{FieldKey: "eth_trunk", Enabled: &enabled, Command: "display eth-trunk", TimeoutSec: 30},
		},
	}

	err := validateTaskGroup(group)
	if err != nil {
		t.Fatalf("expected valid topology overrides, got error: %v", err)
	}
}

func TestValidateTaskGroupTopology_DuplicateField(t *testing.T) {
	enabled := true
	group := &models.TaskGroup{
		Name:     "topology-duplicate-field",
		TaskType: "topology",
		TopologyFieldOverrides: []models.TopologyTaskFieldOverride{
			{FieldKey: "lldp_neighbor", Command: "display lldp", TimeoutSec: 30, Enabled: &enabled},
			{FieldKey: "lldp_neighbor", Command: "display lldp verbose", TimeoutSec: 60, Enabled: &enabled},
		},
	}

	err := validateTaskGroup(group)
	if err == nil {
		t.Fatal("expected error for duplicate topology field override, got nil")
	}
}

func TestValidateTaskGroupTopology_NegativeTimeout(t *testing.T) {
	group := &models.TaskGroup{
		Name:     "topology-negative-timeout",
		TaskType: "topology",
		TopologyFieldOverrides: []models.TopologyTaskFieldOverride{
			{FieldKey: "lldp_neighbor", Command: "display lldp neighbor", TimeoutSec: -1},
		},
	}

	err := validateTaskGroup(group)
	if err == nil {
		t.Fatal("expected error for negative timeout, got nil")
	}
}

func TestValidateTaskGroupTopology_AllRequiredFieldsStillEnabled(t *testing.T) {
	enabled := true
	overrides := make([]models.TopologyTaskFieldOverride, 0)
	for _, spec := range topologyFieldCatalogForValidation() {
		if spec.Required {
			overrides = append(overrides, models.TopologyTaskFieldOverride{
				FieldKey:   spec.FieldKey,
				Enabled:    &enabled,
				Command:    fmt.Sprintf("display %s", spec.FieldKey),
				TimeoutSec: 30,
			})
		}
	}
	group := &models.TaskGroup{
		Name:                   "topology-required-enabled",
		TaskType:               "topology",
		TopologyFieldOverrides: overrides,
	}

	err := validateTaskGroup(group)
	if err != nil {
		t.Fatalf("expected required fields enabled case to pass, got: %v", err)
	}
}

func TestValidateTaskGroupBinding_ValidCommandSources(t *testing.T) {
	tests := []struct {
		name  string
		group *models.TaskGroup
	}{
		{
			name: "only direct commands",
			group: &models.TaskGroup{
				Name:     "binding-direct-commands",
				TaskType: "normal",
				Mode:     "binding",
				Items: []models.TaskItem{
					{DeviceIDs: []uint{1}, Commands: []string{"display version"}},
				},
			},
		},
		{
			name: "only command group",
			group: &models.TaskGroup{
				Name:     "binding-command-group",
				TaskType: "normal",
				Mode:     "binding",
				Items: []models.TaskItem{
					{DeviceIDs: []uint{1}, CommandGroupID: "123"},
				},
			},
		},
		{
			name: "mixed items",
			group: &models.TaskGroup{
				Name:     "binding-mixed-items",
				TaskType: "normal",
				Mode:     "binding",
				Items: []models.TaskItem{
					{DeviceIDs: []uint{1}, CommandGroupID: "123"},
					{DeviceIDs: []uint{2}, Commands: []string{"display clock"}},
				},
			},
		},
		{
			name: "empty task type treated as normal",
			group: &models.TaskGroup{
				Name: "binding-empty-task-type",
				Mode: "binding",
				Items: []models.TaskItem{
					{DeviceIDs: []uint{1}, Commands: []string{"display version"}},
				},
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if err := validateTaskGroup(tt.group); err != nil {
				t.Fatalf("expected valid binding group, got error: %v", err)
			}
		})
	}
}

func TestValidateTaskGroupBinding_RejectsUnknownMode(t *testing.T) {
	group := &models.TaskGroup{
		Name:     "binding-unknown-mode",
		TaskType: "normal",
		Mode:     "unknown",
	}

	err := validateTaskGroup(group)
	if err == nil {
		t.Fatal("expected error for unknown mode, got nil")
	}
	if !strings.Contains(err.Error(), "不支持的任务模式") {
		t.Fatalf("unexpected error message: %v", err)
	}
}

func TestValidateTaskGroupBinding_RejectsNonNormalTaskType(t *testing.T) {
	for _, taskType := range []string{"topology", "backup"} {
		t.Run(taskType, func(t *testing.T) {
			group := &models.TaskGroup{
				Name:     "binding-non-normal-" + taskType,
				TaskType: taskType,
				Mode:     "binding",
				Items: []models.TaskItem{
					{DeviceIDs: []uint{1}, Commands: []string{"display version"}},
				},
			}

			err := validateTaskGroup(group)
			if err == nil {
				t.Fatalf("expected error for task type %s with mode binding, got nil", taskType)
			}
			if !strings.Contains(err.Error(), "不支持分别绑定模式") {
				t.Fatalf("unexpected error message: %v", err)
			}
		})
	}
}

func TestValidateTaskGroupBinding_RequiresItems(t *testing.T) {
	group := &models.TaskGroup{
		Name:     "binding-empty-items",
		TaskType: "normal",
		Mode:     "binding",
	}

	err := validateTaskGroup(group)
	if err == nil {
		t.Fatal("expected error for empty items in binding mode, got nil")
	}
	if !strings.Contains(err.Error(), "分别绑定模式至少需要一个子任务") {
		t.Fatalf("unexpected error message: %v", err)
	}
}

func TestValidateTaskGroupBinding_RequiresValidDevice(t *testing.T) {
	tests := []struct {
		name      string
		deviceIDs []uint
	}{
		{name: "empty device list", deviceIDs: nil},
		{name: "only zero device id", deviceIDs: []uint{0, 0}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			group := &models.TaskGroup{
				Name:     "binding-invalid-device",
				TaskType: "normal",
				Mode:     "binding",
				Items: []models.TaskItem{
					{DeviceIDs: tt.deviceIDs, Commands: []string{"display version"}},
				},
			}

			err := validateTaskGroup(group)
			if err == nil {
				t.Fatal("expected error for missing valid device id, got nil")
			}
			if !strings.Contains(err.Error(), "子任务 #1 至少需要选择一台设备") {
				t.Fatalf("unexpected error message: %v", err)
			}
		})
	}
}

func TestValidateTaskGroupBinding_RequiresCommandSource(t *testing.T) {
	tests := []struct {
		name           string
		commandGroupID string
		commands       []string
	}{
		{name: "empty commands", commandGroupID: "", commands: nil},
		{name: "blank commands only", commandGroupID: "", commands: []string{"", "   \t"}},
		{name: "blank command group id", commandGroupID: "   ", commands: nil},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			group := &models.TaskGroup{
				Name:     "binding-missing-command",
				TaskType: "normal",
				Mode:     "binding",
				Items: []models.TaskItem{
					{DeviceIDs: []uint{1}, CommandGroupID: tt.commandGroupID, Commands: tt.commands},
				},
			}

			err := validateTaskGroup(group)
			if err == nil {
				t.Fatal("expected error for missing command source, got nil")
			}
			if !strings.Contains(err.Error(), "子任务 #1 需要选择命令组或配置至少一条命令") {
				t.Fatalf("unexpected error message: %v", err)
			}
		})
	}
}

func TestValidateTaskGroupGroup_RequiresItems(t *testing.T) {
	for _, mode := range []string{"", "group"} {
		t.Run("mode="+mode, func(t *testing.T) {
			group := &models.TaskGroup{
				Name:     "group-empty-items",
				TaskType: "normal",
				Mode:     mode,
			}

			err := validateTaskGroup(group)
			if err == nil {
				t.Fatal("expected error for empty items in group mode, got nil")
			}
			if !strings.Contains(err.Error(), "统一执行模式 (group) 至少需要配置一个任务项") {
				t.Fatalf("unexpected error message: %v", err)
			}
		})
	}
}

func TestValidateTaskGroupGroup_RequiresValidDevice(t *testing.T) {
	tests := []struct {
		name      string
		deviceIDs []uint
	}{
		{name: "empty device list", deviceIDs: nil},
		{name: "only zero device id", deviceIDs: []uint{0, 0}},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			group := &models.TaskGroup{
				Name:     "group-invalid-device",
				TaskType: "normal",
				Mode:     "group",
				Items: []models.TaskItem{
					{DeviceIDs: tt.deviceIDs, Commands: []string{"display version"}},
				},
			}

			err := validateTaskGroup(group)
			if err == nil {
				t.Fatal("expected error for missing valid device id, got nil")
			}
			if !strings.Contains(err.Error(), "统一执行模式 (group) 至少需要选择一台设备") {
				t.Fatalf("unexpected error message: %v", err)
			}
		})
	}
}

func TestValidateTaskGroupGroup_RequiresCommandSource(t *testing.T) {
	tests := []struct {
		name           string
		commandGroupID string
		commands       []string
	}{
		{name: "empty commands", commandGroupID: "", commands: nil},
		{name: "blank commands only", commandGroupID: "", commands: []string{"", "   \t"}},
		{name: "blank command group id", commandGroupID: "   ", commands: nil},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			group := &models.TaskGroup{
				Name:     "group-missing-command",
				TaskType: "normal",
				Mode:     "group",
				Items: []models.TaskItem{
					{DeviceIDs: []uint{1}, CommandGroupID: tt.commandGroupID, Commands: tt.commands},
				},
			}

			err := validateTaskGroup(group)
			if err == nil {
				t.Fatal("expected error for missing command source, got nil")
			}
			if !strings.Contains(err.Error(), "统一执行模式 (group) 需要选择命令组或配置至少一条命令") {
				t.Fatalf("unexpected error message: %v", err)
			}
		})
	}
}

func TestValidateTaskGroupGroup_RejectsInconsistentCommandSources(t *testing.T) {
	tests := []struct {
		name  string
		items []models.TaskItem
	}{
		{
			name: "different direct commands",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, Commands: []string{"display version"}},
				{DeviceIDs: []uint{2}, Commands: []string{"display clock"}},
			},
		},
		{
			name: "different command group ids",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, CommandGroupID: "100"},
				{DeviceIDs: []uint{2}, CommandGroupID: "200"},
			},
		},
		{
			name: "same command group id different commands",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, CommandGroupID: "100"},
				{DeviceIDs: []uint{2}, CommandGroupID: "100", Commands: []string{"display version"}},
			},
		},
		{
			name: "command group versus direct commands",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, CommandGroupID: "100"},
				{DeviceIDs: []uint{2}, Commands: []string{"display version"}},
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			group := &models.TaskGroup{
				Name:     "group-inconsistent-sources",
				TaskType: "normal",
				Mode:     "group",
				Items:    tt.items,
			}

			err := validateTaskGroup(group)
			if err == nil {
				t.Fatal("expected error for inconsistent command sources, got nil")
			}
			if !strings.Contains(err.Error(), "统一执行模式 (group) 存在多个不一致的命令源，请改用分别绑定模式 (binding)") {
				t.Fatalf("unexpected error message: %v", err)
			}
		})
	}
}

func TestValidateTaskGroupGroup_ValidConfigurations(t *testing.T) {
	tests := []struct {
		name  string
		items []models.TaskItem
	}{
		{
			name: "single item direct commands",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, Commands: []string{"display version"}},
			},
		},
		{
			name: "single item command group",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, CommandGroupID: "123"},
			},
		},
		{
			name: "multiple items same command group",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, CommandGroupID: "123"},
				{DeviceIDs: []uint{2}, CommandGroupID: " 123 "},
			},
		},
		{
			name: "multiple items same commands with whitespace normalization",
			items: []models.TaskItem{
				{DeviceIDs: []uint{1}, Commands: []string{" display version ", "", "display clock"}},
				{DeviceIDs: []uint{2}, Commands: []string{"display version", "display clock", "   "}},
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			group := &models.TaskGroup{
				Name:     "group-valid",
				TaskType: "normal",
				Mode:     "group",
				Items:    tt.items,
			}

			if err := validateTaskGroup(group); err != nil {
				t.Fatalf("expected valid group configuration, got error: %v", err)
			}
		})
	}
}

func TestValidateTaskGroupGroup_DoesNotAffectNonNormalTaskTypes(t *testing.T) {
	for _, taskType := range []string{"topology", "backup", "ceas", "inspection"} {
		t.Run(taskType, func(t *testing.T) {
			group := &models.TaskGroup{
				Name:     "non-normal-" + taskType,
				TaskType: taskType,
				Mode:     "group",
			}

			if err := validateTaskGroup(group); err != nil {
				t.Fatalf("task type %s should not be affected by group mode validation, got: %v", taskType, err)
			}
		})
	}
}
