package taskexec

import (
	"context"
	"encoding/json"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/repository"
)

// NormalTaskCompiler 普通任务编译器
type NormalTaskCompiler struct {
	options    *CompileOptions
	deviceRepo repository.DeviceRepository
}

// NewNormalTaskCompiler 创建普通任务编译器
func NewNormalTaskCompiler(options *CompileOptions) *NormalTaskCompiler {
	return NewNormalTaskCompilerWithRepo(options, nil)
}

// NewNormalTaskCompilerWithRepo 创建带设备仓库的普通任务编译器（支持直连 API 仅提供 DeviceIDs 时解析 IP）
func NewNormalTaskCompilerWithRepo(options *CompileOptions, deviceRepo repository.DeviceRepository) *NormalTaskCompiler {
	if options == nil {
		options = DefaultCompileOptions()
	}
	return &NormalTaskCompiler{
		options:    options,
		deviceRepo: deviceRepo,
	}
}

// Compile 编译普通任务定义
func (c *NormalTaskCompiler) Compile(ctx context.Context, def *TaskDefinition) (*ExecutionPlan, error) {
	var config NormalTaskConfig
	if err := json.Unmarshal(def.Config, &config); err != nil {
		logger.Error("TaskCompiler", "-", "解析普通任务配置失败: task=%s, err=%v", def.Name, err)
		return nil, fmt.Errorf("解析普通任务配置失败: %w", err)
	}
	logger.Debug("TaskCompiler", "-", "普通任务编译输入: task=%s, mode=%s, deviceIDs=%d, deviceIPs=%d, items=%d, commandGroupID=%s", def.Name, config.Mode, len(config.DeviceIDs), len(config.DeviceIPs), len(config.Items), config.CommandGroupID)

	switch config.Mode {
	case "group":
		return c.compileModeA(def, &config)
	case "binding":
		return c.compileModeB(def, &config)
	default:
		logger.Error("TaskCompiler", "-", "未知的普通任务模式: task=%s, mode=%s", def.Name, config.Mode)
		return nil, fmt.Errorf("未知的普通任务模式: %s", config.Mode)
	}
}

// Supports 返回是否支持
func (c *NormalTaskCompiler) Supports(kind string) bool {
	return kind == string(RunKindNormal)
}

// compileModeA 编译模式A：一组命令发送给所有设备
func (c *NormalTaskCompiler) compileModeA(def *TaskDefinition, config *NormalTaskConfig) (*ExecutionPlan, error) {
	deviceIPs, err := c.resolveTargetDeviceIPs(config.DeviceIPs, config.DeviceIDs)
	if err != nil {
		logger.Error("TaskCompiler", "-", "Mode A设备解析失败: task=%s, deviceIDs=%v, err=%v", def.Name, config.DeviceIDs, err)
		return nil, fmt.Errorf("Mode A设备解析失败: %w", err)
	}
	logger.Debug("TaskCompiler", "-", "编译 Mode A: task=%s, deviceIDs=%d, deviceIPs=%d, commandGroupID=%s, directCommands=%d", def.Name, len(config.DeviceIDs), len(deviceIPs), config.CommandGroupID, len(config.Commands))
	if len(deviceIPs) == 0 {
		logger.Error("TaskCompiler", "-", "Mode A编译失败: task=%s, deviceIDs=%v, deviceIPs=%v, commandGroupID=%s", def.Name, config.DeviceIDs, config.DeviceIPs, config.CommandGroupID)
		return nil, fmt.Errorf("Mode A需要至少一台设备")
	}

	commands := c.resolveCommands(config)
	if len(commands) == 0 {
		logger.Error("TaskCompiler", "-", "Mode A编译失败: task=%s, commandGroupID=%s, directCommands=%v", def.Name, config.CommandGroupID, config.Commands)
		return nil, fmt.Errorf("Mode A需要至少一条命令")
	}

	// 创建一个Stage，包含所有设备作为Units
	errorMode := strings.ToLower(strings.TrimSpace(config.ErrorMode))
	units := make([]UnitPlan, 0, len(deviceIPs))
	for i, deviceIP := range deviceIPs {
		steps := make([]StepPlan, 0, len(commands))
		for i, cmd := range commands {
			steps = append(steps, StepPlan{
				ID:         fmt.Sprintf("step-%d", i),
				Kind:       "command",
				Name:       fmt.Sprintf("命令%d", i+1),
				Command:    cmd,
				CommandKey: fmt.Sprintf("cmd_%d", i),
			})
		}

		units = append(units, UnitPlan{
			ID:        fmt.Sprintf("unit-%d", i),
			Kind:      string(UnitKindDevice),
			Target:    TargetRef{Type: "device_ip", Key: deviceIP},
			ErrorMode: errorMode,
			Timeout:   time.Duration(config.TimeoutSec) * time.Second,
			Steps:     steps,
		})
	}

	concurrency := config.Concurrency
	if concurrency <= 0 {
		concurrency = c.options.DefaultConcurrency
	}

	stage := StagePlan{
		ID:          newStageID(),
		Kind:        string(StageKindDeviceCommand),
		Name:        "命令执行",
		Order:       1,
		Concurrency: concurrency,
		ErrorMode:   errorMode,
		Units:       units,
	}

	return &ExecutionPlan{
		RunKind: string(RunKindNormal),
		Name:    def.Name,
		Stages:  []StagePlan{stage},
	}, nil
}

// compileModeB 编译模式B：每台设备执行各自的独立命令
func (c *NormalTaskCompiler) compileModeB(def *TaskDefinition, config *NormalTaskConfig) (*ExecutionPlan, error) {
	logger.Debug("TaskCompiler", "-", "编译 Mode B: task=%s, items=%d", def.Name, len(config.Items))
	if len(config.Items) == 0 {
		logger.Error("TaskCompiler", "-", "Mode B编译失败: task=%s, items=0", def.Name)
		return nil, fmt.Errorf("Mode B需要至少一个任务项")
	}

	// 按（子任务项 × 设备）生成独立 Unit，保留任务项边界与归因；
	// 同设备跨任务项的串行由调度层同目标队列保证。
	units := make([]UnitPlan, 0)
	errorMode := strings.ToLower(strings.TrimSpace(config.ErrorMode))

	for itemIdx, item := range config.Items {
		deviceIPs, err := c.resolveTargetDeviceIPs(item.DeviceIPs, item.DeviceIDs)
		if err != nil {
			return nil, fmt.Errorf("Mode B任务项 #%d 设备解析失败: %w", itemIdx+1, err)
		}
		commands := c.resolveItemCommands(&item)
		if len(deviceIPs) > 0 && len(commands) == 0 {
			return nil, fmt.Errorf("Mode B任务项 #%d 缺少可执行命令", itemIdx+1)
		}
		if len(deviceIPs) == 0 {
			if len(commands) == 0 {
				return nil, fmt.Errorf("Mode B任务项 #%d 缺少目标设备和命令", itemIdx+1)
			}
			return nil, fmt.Errorf("Mode B任务项 #%d 缺少目标设备", itemIdx+1)
		}

		label := fmt.Sprintf("子任务 #%d", itemIdx+1)
		if strings.TrimSpace(item.CommandGroupID) != "" {
			label = fmt.Sprintf("子任务 #%d (命令组 %s)", itemIdx+1, strings.TrimSpace(item.CommandGroupID))
		}

		for devIdx, deviceIP := range deviceIPs {
			steps := make([]StepPlan, 0, len(commands))
			for cmdIdx, cmd := range commands {
				steps = append(steps, StepPlan{
					ID:         fmt.Sprintf("step-%d-%d", itemIdx, cmdIdx),
					Kind:       "command",
					Name:       fmt.Sprintf("任务%d-命令%d", itemIdx+1, cmdIdx+1),
					Command:    cmd,
					CommandKey: fmt.Sprintf("item%d_cmd%d", itemIdx, cmdIdx),
				})
			}
			units = append(units, UnitPlan{
				ID:        fmt.Sprintf("unit-item%d-%d-%s", itemIdx, devIdx, deviceIP),
				Kind:      string(UnitKindDevice),
				Target:    TargetRef{Type: "device_ip", Key: deviceIP},
				Label:     label,
				ErrorMode: errorMode,
				Timeout:   time.Duration(config.TimeoutSec) * time.Second,
				Steps:     steps,
			})
		}
	}

	if len(units) == 0 {
		return nil, fmt.Errorf("Mode B没有可执行的单元")
	}

	concurrency := config.Concurrency
	if concurrency <= 0 {
		concurrency = c.options.DefaultConcurrency
	}

	stage := StagePlan{
		ID:          newStageID(),
		Kind:        string(StageKindDeviceCommand),
		Name:        "命令执行",
		Order:       1,
		Concurrency: concurrency,
		ErrorMode:   errorMode,
		Units:       units,
	}

	return &ExecutionPlan{
		RunKind: string(RunKindNormal),
		Name:    def.Name,
		Stages:  []StagePlan{stage},
	}, nil
}

// resolveCommands 解析命令列表 (Mode A)
func (c *NormalTaskCompiler) resolveCommands(taskConfig *NormalTaskConfig) []string {
	// 如果直接指定了命令，优先使用
	if len(taskConfig.Commands) > 0 {
		return filterEmptyCommands(taskConfig.Commands)
	}

	// 否则从命令组获取
	if taskConfig.CommandGroupID == "" {
		return nil
	}
	commandGroupID, err := strconv.ParseUint(strings.TrimSpace(taskConfig.CommandGroupID), 10, 64)
	if err != nil {
		logger.Warn("TaskCompiler", "-", "解析普通任务命令组 ID 失败: commandGroupID=%q, err=%v", taskConfig.CommandGroupID, err)
		return nil
	}
	group, err := config.GetCommandGroup(uint(commandGroupID))
	if err != nil || group == nil {
		logger.Warn("TaskCompiler", "-", "查询普通任务命令组失败: commandGroupID=%d, err=%v", commandGroupID, err)
		return nil
	}
	return filterEmptyCommands(group.Commands)
}

// resolveTargetDeviceIPs 解析目标设备 IP：优先使用已解析的 deviceIPs；
// 当 deviceIPs 为空且提供了 deviceIDs 时，若编译器配置了设备仓库则自动解析，否则返回明确错误而非误导性空设备报错。
func (c *NormalTaskCompiler) resolveTargetDeviceIPs(deviceIPs []string, deviceIDs []uint) ([]string, error) {
	ips := dedupeDeviceIPs(deviceIPs)
	if len(ips) > 0 {
		return ips, nil
	}

	validIDs := uniqueSortedUint(deviceIDs)
	if len(validIDs) == 0 {
		return nil, nil
	}
	if c.deviceRepo == nil {
		return nil, fmt.Errorf("存在未解析的 deviceIDs (%v)，请先解析为 deviceIPs 或通过 TaskLaunchService 启动", validIDs)
	}

	resolved := make([]string, 0, len(validIDs))
	var failedIDs []uint
	for _, id := range validIDs {
		device, err := c.deviceRepo.FindByID(id)
		if err != nil || device == nil {
			failedIDs = append(failedIDs, id)
			continue
		}
		ip := strings.TrimSpace(device.IP)
		if ip == "" {
			failedIDs = append(failedIDs, id)
			continue
		}
		resolved = append(resolved, ip)
	}
	if len(failedIDs) > 0 {
		return nil, fmt.Errorf("存在无效或缺少管理IP的设备ID: %v", failedIDs)
	}
	return dedupeDeviceIPs(resolved), nil
}

// dedupeDeviceIPs 清洗并按首次出现顺序去重设备 IP（trim 后过滤空串）
func dedupeDeviceIPs(deviceIPs []string) []string {
	result := make([]string, 0, len(deviceIPs))
	seen := make(map[string]struct{}, len(deviceIPs))
	for _, ip := range deviceIPs {
		value := strings.TrimSpace(ip)
		if value == "" {
			continue
		}
		if _, exists := seen[value]; exists {
			continue
		}
		seen[value] = struct{}{}
		result = append(result, value)
	}
	return result
}

// resolveItemCommands 解析任务项命令列表 (Mode B)
func (c *NormalTaskCompiler) resolveItemCommands(item *NormalTaskItem) []string {
	if len(item.Commands) > 0 {
		return filterEmptyCommands(item.Commands)
	}
	if item.CommandGroupID == "" {
		return nil
	}
	commandGroupID, err := strconv.ParseUint(strings.TrimSpace(item.CommandGroupID), 10, 64)
	if err != nil {
		logger.Warn("TaskCompiler", "-", "解析任务项命令组 ID 失败: commandGroupID=%q, err=%v", item.CommandGroupID, err)
		return nil
	}
	group, err := config.GetCommandGroup(uint(commandGroupID))
	if err != nil || group == nil {
		logger.Warn("TaskCompiler", "-", "查询任务项命令组失败: commandGroupID=%d, err=%v", commandGroupID, err)
		return nil
	}
	return filterEmptyCommands(group.Commands)
}

// filterEmptyCommands 过滤空命令
func filterEmptyCommands(commands []string) []string {
	result := make([]string, 0, len(commands))
	for _, cmd := range commands {
		trimmed := strings.TrimSpace(cmd)
		if trimmed == "" {
			continue
		}
		result = append(result, trimmed)
	}
	return result
}
