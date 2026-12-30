package taskexec

import (
	"context"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
	"sync"

	"github.com/NetWeaverGo/core/internal/ceas"
	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
)

type LaunchNormalizer struct {
	deviceRepo repository.DeviceRepository
}

type LaunchValidator struct {
	repo                 Repository
	deviceRepo           repository.DeviceRepository
	activeTargetProvider func() map[string]struct{}
}

type TaskLaunchService struct {
	taskexec   *TaskExecutionService
	normalizer *LaunchNormalizer
	validator  *LaunchValidator
	launchMu   sync.Mutex // 串行化冲突校验到 Run 注册临界区，消除并发连点 TOCTOU 竞态
}

type CanonicalLaunchSpec struct {
	TaskGroupID       uint                 `json:"taskGroupId"`
	TaskNameSnapshot  string               `json:"taskNameSnapshot"`
	TaskDescription   string               `json:"taskDescription"`
	RunKind           string               `json:"runKind"`
	Mode              string               `json:"mode,omitempty"`
	Concurrency       int                  `json:"concurrency"`
	TimeoutSec        int                  `json:"timeoutSec"`
	EnableRawLog      bool                 `json:"enableRawLog"`
	ErrorMode         string               `json:"errorMode,omitempty"`
	TopologyVendor    string               `json:"topologyVendor,omitempty"`
	AutoBuildTopology bool                 `json:"autoBuildTopology,omitempty"`
	Normal            *CanonicalNormal     `json:"normal,omitempty"`
	Topology          *CanonicalTopology   `json:"topology,omitempty"`
	Backup            *CanonicalBackup     `json:"backup,omitempty"`
	CEAS              *CanonicalCEAS       `json:"ceas,omitempty"`
	Inspection        *CanonicalInspection `json:"inspection,omitempty"`
}

type CanonicalInspection struct {
	DeviceIDs  []uint   `json:"deviceIDs"`
	DeviceIPs  []string `json:"deviceIPs"`
	TemplateID string   `json:"templateId"`
}

type CanonicalCEAS struct {
	DeviceIDs []uint   `json:"deviceIDs"`
	DeviceIPs []string `json:"deviceIPs"`
}

type CanonicalBackup struct {
	DeviceIDs       []uint   `json:"deviceIDs"`
	DeviceIPs       []string `json:"deviceIPs"`
	StartupCommand  string   `json:"startupCommand"`
	SaveRootPath    string   `json:"saveRootPath"`
	DirNamePattern  string   `json:"dirNamePattern"`
	FileNamePattern string   `json:"fileNamePattern"`
	SftpTimeoutSec  int      `json:"sftpTimeoutSec"` // SFTP下载独立超时(秒)，0时使用命令超时的2倍
}

type CanonicalNormal struct {
	Mode           string                `json:"mode"`
	GroupCommandID string                `json:"commandGroupID,omitempty"`
	GroupCommands  []string              `json:"commands,omitempty"`
	DeviceIDs      []uint                `json:"deviceIDs,omitempty"`
	DeviceIPs      []string              `json:"deviceIPs,omitempty"`
	Items          []CanonicalNormalItem `json:"items,omitempty"`
}

type CanonicalNormalItem struct {
	DeviceIDs      []uint   `json:"deviceIDs"`
	DeviceIPs      []string `json:"deviceIPs"`
	CommandGroupID string   `json:"commandGroupID,omitempty"`
	Commands       []string `json:"commands,omitempty"`
}

type CanonicalTopology struct {
	DeviceIDs      []uint                             `json:"deviceIDs"`
	DeviceIPs      []string                           `json:"deviceIPs"`
	Vendor         string                             `json:"vendor,omitempty"`
	FieldOverrides []models.TopologyTaskFieldOverride `json:"fieldOverrides,omitempty"`
}

func NewTaskLaunchService(service *TaskExecutionService) *TaskLaunchService {
	deviceRepo := repository.NewDeviceRepository()
	var activeProvider func() map[string]struct{}
	if service != nil && service.runtime != nil {
		activeProvider = service.runtime.ActiveTargetIPs
	}
	return &TaskLaunchService{
		taskexec: service,
		normalizer: &LaunchNormalizer{
			deviceRepo: deviceRepo,
		},
		validator: &LaunchValidator{
			repo:                 service.repo,
			deviceRepo:           deviceRepo,
			activeTargetProvider: activeProvider,
		},
	}
}

// StartTaskGroup 启动任务组（手动触发）
func (s *TaskLaunchService) StartTaskGroup(ctx context.Context, taskGroupID uint) (string, error) {
	return s.startTaskGroupInternal(ctx, taskGroupID, "manual")
}

// StartTaskGroupWithSource 启动任务组并指定触发来源
func (s *TaskLaunchService) StartTaskGroupWithSource(ctx context.Context, taskGroupID uint, triggerSource string) (string, error) {
	return s.startTaskGroupInternal(ctx, taskGroupID, triggerSource)
}

// startTaskGroupInternal 启动任务组的核心逻辑（内部方法）
func (s *TaskLaunchService) startTaskGroupInternal(ctx context.Context, taskGroupID uint, triggerSource string) (string, error) {
	if s == nil || s.taskexec == nil {
		logger.Error("TaskLaunchService", "-", "启动任务组失败: service 未初始化, taskGroupID=%d", taskGroupID)
		return "", fmt.Errorf("task launch service not initialized")
	}

	logger.Debug("TaskLaunchService", "-", "开始启动任务组: taskGroupID=%d, triggerSource=%s", taskGroupID, triggerSource)
	taskGroup, err := config.GetTaskGroup(taskGroupID)
	if err != nil {
		logger.Error("TaskLaunchService", "-", "加载任务组失败: taskGroupID=%d, err=%v", taskGroupID, err)
		return "", err
	}
	logger.Verbose("TaskLaunchService", "-", "任务组加载完成: id=%d, name=%s, mode=%s, taskType=%s, items=%d", taskGroup.ID, taskGroup.Name, taskGroup.Mode, taskGroup.TaskType, len(taskGroup.Items))

	spec, err := s.normalizer.NormalizeTaskGroup(taskGroup)
	if err != nil {
		logger.Error("TaskLaunchService", "-", "任务组归一化失败: taskGroupID=%d, err=%v", taskGroupID, err)
		return "", err
	}

	launchSpecJSON, err := json.Marshal(spec)
	if err != nil {
		logger.Error("TaskLaunchService", "-", "序列化启动规格失败: taskGroupID=%d, err=%v", taskGroupID, err)
		return "", fmt.Errorf("marshal launch spec failed: %w", err)
	}
	logger.Verbose("TaskLaunchService", "-", "启动规格: %s", string(launchSpecJSON))

	s.launchMu.Lock()
	defer s.launchMu.Unlock()

	if err := s.validator.ValidateLaunchSpec(ctx, spec); err != nil {
		logger.Warn("TaskLaunchService", "-", "启动规格校验失败或存在冲突: taskGroupID=%d, runKind=%s, err=%v", taskGroupID, spec.RunKind, err)
		return "", err
	}

	def, err := s.taskexec.CreateTaskDefinitionFromLaunchSpec(spec)
	if err != nil {
		logger.Error("TaskLaunchService", "-", "创建任务定义失败: taskGroupID=%d, err=%v", taskGroupID, err)
		return "", err
	}

	runID, err := s.taskexec.StartTaskWithMetadata(ctx, def, &RunMetadata{
		TaskGroupID:      taskGroupID,
		TaskNameSnapshot: spec.TaskNameSnapshot,
		LaunchSpecJSON:   launchSpecJSON,
		TriggerSource:    triggerSource,
	})
	if err != nil {
		logger.Error("TaskLaunchService", "-", "启动任务组失败: taskGroupID=%d, err=%v", taskGroupID, err)
		return "", err
	}
	logger.Info("TaskLaunchService", runID, "任务组启动成功: taskGroupID=%d, runKind=%s, devices=%d, triggerSource=%s",
		taskGroupID, spec.RunKind, countLaunchSpecDevices(spec), triggerSource)
	return runID, nil
}

func (n *LaunchNormalizer) NormalizeTaskGroup(taskGroup *models.TaskGroup) (*CanonicalLaunchSpec, error) {
	if taskGroup == nil {
		return nil, fmt.Errorf("任务组不能为空")
	}

	spec := &CanonicalLaunchSpec{
		TaskGroupID:       taskGroup.ID,
		TaskNameSnapshot:  strings.TrimSpace(taskGroup.Name),
		TaskDescription:   strings.TrimSpace(taskGroup.Description),
		RunKind:           normalizeRunKind(taskGroup.TaskType),
		Mode:              strings.TrimSpace(taskGroup.Mode),
		Concurrency:       taskGroup.MaxWorkers,
		TimeoutSec:        taskGroup.Timeout,
		EnableRawLog:      taskGroup.EnableRawLog,
		ErrorMode:         strings.ToLower(strings.TrimSpace(taskGroup.ErrorMode)),
		TopologyVendor:    strings.TrimSpace(taskGroup.TopologyVendor),
		AutoBuildTopology: taskGroup.AutoBuildTopology,
	}

	switch spec.RunKind {
	case string(RunKindTopology):
		topology, err := n.normalizeTopology(taskGroup)
		if err != nil {
			return nil, err
		}
		spec.Topology = topology
	case string(RunKindBackup):
		backup, err := n.normalizeBackup(taskGroup)
		if err != nil {
			return nil, err
		}
		spec.Backup = backup
	case string(RunKindCEAS):
		ceasSpec, err := n.normalizeCEAS(taskGroup)
		if err != nil {
			return nil, err
		}
		spec.CEAS = ceasSpec
	case string(RunKindInspection):
		insp, err := n.normalizeInspection(taskGroup)
		if err != nil {
			return nil, err
		}
		spec.Inspection = insp
	default:
		normal, err := n.normalizeNormal(taskGroup)
		if err != nil {
			return nil, err
		}
		spec.Normal = normal
	}

	return spec, nil
}

func (n *LaunchNormalizer) normalizeNormal(taskGroup *models.TaskGroup) (*CanonicalNormal, error) {
	mode := strings.TrimSpace(taskGroup.Mode)
	if mode == "" {
		mode = "group"
	}

	normal := &CanonicalNormal{Mode: mode}
	logger.Debug("TaskLaunchService", "-", "开始归一化普通任务: taskGroupID=%d, mode=%s, items=%d", taskGroup.ID, mode, len(taskGroup.Items))
	switch mode {
	case "group":
		deviceIDs := make([]uint, 0)
		deviceIPs := make([]string, 0)
		var canonicalCommands []string
		var canonicalCommandGroupID string

		for _, item := range taskGroup.Items {
			currentCommands, currentCommandGroupID, err := n.resolveTaskItemCommands(item)
			if err != nil {
				return nil, err
			}
			if len(currentCommands) == 0 {
				return nil, fmt.Errorf("group 模式任务项缺少命令")
			}

			if len(canonicalCommands) == 0 {
				canonicalCommands = append([]string(nil), currentCommands...)
				canonicalCommandGroupID = currentCommandGroupID
			} else if !sameStringSlice(canonicalCommands, currentCommands) || canonicalCommandGroupID != currentCommandGroupID {
				return nil, fmt.Errorf("group 模式存在多个不一致的命令源，拒绝启动")
			}

			deviceIDs = append(deviceIDs, item.DeviceIDs...)
			ips, failedIDs := n.lookupDeviceIPs(item.DeviceIDs)
			if len(failedIDs) > 0 {
				logger.Warn("TaskLaunchService", "-", "普通任务(group)存在设备解析失败: taskGroupID=%d, failedDeviceIDs=%v", taskGroup.ID, failedIDs)
				return nil, fmt.Errorf("普通任务(group)存在无效或缺少管理IP的设备ID: %v", failedIDs)
			}
			deviceIPs = append(deviceIPs, ips...)
		}

		normal.GroupCommandID = canonicalCommandGroupID
		normal.GroupCommands = normalizeCommands(canonicalCommands)
		normal.DeviceIDs = uniqueSortedUint(deviceIDs)
		normal.DeviceIPs = uniqueSortedStrings(deviceIPs)
		logger.Verbose("TaskLaunchService", "-", "普通任务归一化完成(group): taskGroupID=%d, commandGroupID=%s, deviceIDs=%d, deviceIPs=%d, commands=%d", taskGroup.ID, normal.GroupCommandID, len(normal.DeviceIDs), len(normal.DeviceIPs), len(normal.GroupCommands))
	case "binding":
		items := make([]CanonicalNormalItem, 0, len(taskGroup.Items))
		for itemIdx, item := range taskGroup.Items {
			commands, commandGroupID, err := n.resolveTaskItemCommands(item)
			if err != nil {
				return nil, err
			}
			ips, failedIDs := n.lookupDeviceIPs(item.DeviceIDs)
			if len(failedIDs) > 0 {
				logger.Warn("TaskLaunchService", "-", "普通任务(binding)存在设备解析失败: taskGroupID=%d, failedDeviceIDs=%v", taskGroup.ID, failedIDs)
				return nil, fmt.Errorf("普通任务(binding)任务项 #%d 存在无效或缺少管理IP的设备ID: %v", itemIdx+1, failedIDs)
			}
			items = append(items, CanonicalNormalItem{
				DeviceIDs:      uniqueSortedUint(item.DeviceIDs),
				DeviceIPs:      uniqueSortedStrings(ips),
				CommandGroupID: commandGroupID,
				Commands:       normalizeCommands(commands),
			})
		}
		normal.Items = items
		logger.Verbose("TaskLaunchService", "-", "普通任务归一化完成(binding): taskGroupID=%d, items=%d", taskGroup.ID, len(normal.Items))
	default:
		return nil, fmt.Errorf("不支持的任务模式: %s", mode)
	}

	return normal, nil
}

func (n *LaunchNormalizer) normalizeTopology(taskGroup *models.TaskGroup) (*CanonicalTopology, error) {
	deviceIDs := make([]uint, 0)
	for _, item := range taskGroup.Items {
		deviceIDs = append(deviceIDs, item.DeviceIDs...)
	}
	ips, failedIDs := n.lookupDeviceIPs(deviceIDs)
	if len(failedIDs) > 0 {
		logger.Warn("TaskLaunchService", "-", "拓扑任务存在设备解析失败: taskGroupID=%d, failedDeviceIDs=%v", taskGroup.ID, failedIDs)
	}
	topology := &CanonicalTopology{
		DeviceIDs:      uniqueSortedUint(deviceIDs),
		DeviceIPs:      uniqueSortedStrings(ips),
		Vendor:         strings.TrimSpace(taskGroup.TopologyVendor),
		FieldOverrides: append([]models.TopologyTaskFieldOverride(nil), taskGroup.TopologyFieldOverrides...),
	}
	logger.Verbose("TaskLaunchService", "-", "拓扑任务归一化完成: taskGroupID=%d, deviceIDs=%d, deviceIPs=%d, vendor=%s, overrides=%d", taskGroup.ID, len(topology.DeviceIDs), len(topology.DeviceIPs), topology.Vendor, len(topology.FieldOverrides))
	return topology, nil
}

func (n *LaunchNormalizer) normalizeBackup(taskGroup *models.TaskGroup) (*CanonicalBackup, error) {
	deviceIDs := make([]uint, 0)
	for _, item := range taskGroup.Items {
		deviceIDs = append(deviceIDs, item.DeviceIDs...)
	}
	resolvedIPs, failedIDs := n.lookupDeviceIPs(deviceIDs)
	if len(failedIDs) > 0 {
		logger.Warn("TaskLaunchService", "-", "备份任务存在设备解析失败: taskGroupID=%d, failedDeviceIDs=%v, failedCount=%d", taskGroup.ID, failedIDs, len(failedIDs))
	}
	backup := &CanonicalBackup{
		DeviceIDs:       uniqueSortedUint(deviceIDs),
		DeviceIPs:       uniqueSortedStrings(resolvedIPs),
		StartupCommand:  strings.TrimSpace(taskGroup.BackupStartupCommand),
		SaveRootPath:    strings.TrimSpace(taskGroup.BackupSaveRootPath),
		DirNamePattern:  strings.TrimSpace(taskGroup.BackupDirNamePattern),
		FileNamePattern: strings.TrimSpace(taskGroup.BackupFileNamePattern),
		SftpTimeoutSec:  taskGroup.BackupSftpTimeoutSec,
	}
	logger.Verbose("TaskLaunchService", "-", "备份任务归一化完成: taskGroupID=%d, deviceIDs=%d, deviceIPs=%d, failedDeviceIDs=%d", taskGroup.ID, len(backup.DeviceIDs), len(backup.DeviceIPs), len(failedIDs))
	return backup, nil
}

func (n *LaunchNormalizer) normalizeCEAS(taskGroup *models.TaskGroup) (*CanonicalCEAS, error) {
	deviceIDs := make([]uint, 0)
	for _, item := range taskGroup.Items {
		deviceIDs = append(deviceIDs, item.DeviceIDs...)
	}
	resolvedIPs, failedIDs := n.lookupDeviceIPs(deviceIDs)
	if len(failedIDs) > 0 {
		logger.Warn("TaskLaunchService", "-", "CEAS任务存在设备解析失败: taskGroupID=%d, failedDeviceIDs=%v, failedCount=%d", taskGroup.ID, failedIDs, len(failedIDs))
	}
	ceasSpec := &CanonicalCEAS{
		DeviceIDs: uniqueSortedUint(deviceIDs),
		DeviceIPs: uniqueSortedStrings(resolvedIPs),
	}
	logger.Verbose("TaskLaunchService", "-", "CEAS任务归一化完成: taskGroupID=%d, deviceIDs=%d, deviceIPs=%d, failedDeviceIDs=%d", taskGroup.ID, len(ceasSpec.DeviceIDs), len(ceasSpec.DeviceIPs), len(failedIDs))
	return ceasSpec, nil
}

func (n *LaunchNormalizer) normalizeInspection(taskGroup *models.TaskGroup) (*CanonicalInspection, error) {
	deviceIDs := make([]uint, 0)
	for _, item := range taskGroup.Items {
		deviceIDs = append(deviceIDs, item.DeviceIDs...)
	}
	resolvedIPs, failedIDs := n.lookupDeviceIPs(deviceIDs)
	if len(failedIDs) > 0 {
		logger.Warn("TaskLaunchService", "-", "巡检任务存在设备解析失败: taskGroupID=%d, failedDeviceIDs=%v, failedCount=%d", taskGroup.ID, failedIDs, len(failedIDs))
	}
	templateID := strings.TrimSpace(taskGroup.CommandGroup)
	if templateID == "" {
		templateID = "tpl-huawei-general"
	}
	inspSpec := &CanonicalInspection{
		DeviceIDs:  uniqueSortedUint(deviceIDs),
		DeviceIPs:  uniqueSortedStrings(resolvedIPs),
		TemplateID: templateID,
	}
	logger.Verbose("TaskLaunchService", "-", "巡检任务归一化完成: taskGroupID=%d, deviceIDs=%d, deviceIPs=%d, templateID=%s, failedDeviceIDs=%d", taskGroup.ID, len(inspSpec.DeviceIDs), len(inspSpec.DeviceIPs), inspSpec.TemplateID, len(failedIDs))
	return inspSpec, nil
}

func (n *LaunchNormalizer) resolveTaskItemCommands(item models.TaskItem) ([]string, string, error) {
	if commands := normalizeCommands(item.Commands); len(commands) > 0 {
		return commands, "", nil
	}

	commandGroupID := strings.TrimSpace(item.CommandGroupID)
	if commandGroupID == "" {
		return nil, "", nil
	}

	group, err := config.GetCommandGroup(parseUintID(commandGroupID))
	if err != nil || group == nil {
		return nil, "", fmt.Errorf("命令组不存在: %s", commandGroupID)
	}
	return normalizeCommands(group.Commands), commandGroupID, nil
}

// lookupDeviceIPs 将设备ID列表解析为IP列表。
// 返回 (成功解析的IP列表, 查找失败的设备ID列表)。
func (n *LaunchNormalizer) lookupDeviceIPs(deviceIDs []uint) ([]string, []uint) {
	result := make([]string, 0, len(deviceIDs))
	var failedIDs []uint
	for _, deviceID := range uniqueSortedUint(deviceIDs) {
		device, err := n.deviceRepo.FindByID(deviceID)
		if err != nil || device == nil {
			logger.Warn("TaskLaunchService", "-", "设备解析失败: deviceID=%d, err=%v", deviceID, err)
			failedIDs = append(failedIDs, deviceID)
			continue
		}
		ip := strings.TrimSpace(device.IP)
		if ip != "" {
			result = append(result, ip)
			continue
		}
		logger.Warn("TaskLaunchService", "-", "设备缺少管理IP: deviceID=%d", deviceID)
		failedIDs = append(failedIDs, deviceID)
	}
	return result, failedIDs
}

func (v *LaunchValidator) ValidateLaunchSpec(ctx context.Context, spec *CanonicalLaunchSpec) error {
	if spec == nil {
		return fmt.Errorf("启动规格不能为空")
	}
	if strings.TrimSpace(spec.TaskNameSnapshot) == "" {
		return fmt.Errorf("任务名称不能为空")
	}

	switch spec.RunKind {
	case string(RunKindTopology):
		if spec.Topology == nil || len(spec.Topology.DeviceIPs) == 0 {
			return fmt.Errorf("拓扑任务至少需要一台设备")
		}
	case string(RunKindBackup):
		if spec.Backup == nil || len(spec.Backup.DeviceIPs) == 0 {
			return fmt.Errorf("备份任务至少需要一台设备")
		}
		if strings.TrimSpace(spec.Backup.StartupCommand) == "" {
			return fmt.Errorf("备份任务缺少启动配置查询命令")
		}
		if strings.TrimSpace(spec.Backup.FileNamePattern) == "" {
			return fmt.Errorf("备份任务缺少文件名模式")
		}
		if strings.TrimSpace(spec.Backup.DirNamePattern) == "" {
			return fmt.Errorf("备份任务缺少目录名模式")
		}
	case string(RunKindCEAS):
		if spec.CEAS == nil || len(spec.CEAS.DeviceIPs) == 0 {
			return fmt.Errorf("CEAS硬件清单任务至少需要一台设备")
		}
	case string(RunKindInspection):
		if spec.Inspection == nil || len(spec.Inspection.DeviceIPs) == 0 {
			return fmt.Errorf("巡检任务至少需要一台设备")
		}
	default:
		if spec.Normal == nil {
			return fmt.Errorf("普通任务缺少规范化配置")
		}
		if spec.Normal.Mode == "group" {
			if len(spec.Normal.GroupCommands) == 0 {
				return fmt.Errorf("group 模式至少需要一条命令")
			}
			if len(spec.Normal.DeviceIPs) == 0 {
				return fmt.Errorf("group 模式至少需要一台设备")
			}
		} else {
			if len(spec.Normal.Items) == 0 {
				return fmt.Errorf("binding 模式至少需要一个任务项")
			}
			for _, item := range spec.Normal.Items {
				if len(item.DeviceIPs) == 0 {
					return fmt.Errorf("binding 模式任务项至少需要一台设备")
				}
				if len(item.Commands) == 0 {
					return fmt.Errorf("binding 模式任务项至少需要一条命令")
				}
			}
		}
	}

	conflictIPs, err := v.findConflictingActiveRunTargets(ctx, spec)
	if err != nil {
		return err
	}
	if len(conflictIPs) > 0 {
		return fmt.Errorf("目标设备存在活跃运行冲突: %s", strings.Join(conflictIPs, ", "))
	}
	return nil
}

func (v *LaunchValidator) findConflictingActiveRunTargets(ctx context.Context, spec *CanonicalLaunchSpec) ([]string, error) {
	targetSet := make(map[string]struct{})
	for _, ip := range specTargetIPs(spec) {
		targetSet[ip] = struct{}{}
	}
	if len(targetSet) == 0 {
		return nil, nil
	}

	conflicts := make(map[string]struct{})

	// 1. 检查内存活跃目标（覆盖异步创建 Stage/Unit 的空窗期）
	if v.activeTargetProvider != nil {
		for ip := range v.activeTargetProvider() {
			if _, ok := targetSet[ip]; ok {
				conflicts[ip] = struct{}{}
			}
		}
	}

	// 2. 检查数据库中活跃 Run 的非终态 device_ip Unit（已完成的旧 Unit 不误判冲突）
	if v.repo != nil {
		runs, err := v.repo.ListRunningRuns(ctx)
		if err != nil {
			return nil, err
		}
		for _, run := range runs {
			units, unitErr := v.repo.GetUnitsByRun(ctx, run.ID)
			if unitErr != nil {
				return nil, unitErr
			}
			for _, unit := range units {
				if unit.TargetType != "device_ip" {
					continue
				}
				if UnitStatus(unit.Status).IsTerminal() {
					continue
				}
				if _, ok := targetSet[unit.TargetKey]; ok {
					conflicts[unit.TargetKey] = struct{}{}
				}
			}
		}
	}
	return mapKeysSorted(conflicts), nil
}

func (s *TaskExecutionService) CreateTaskDefinitionFromLaunchSpec(spec *CanonicalLaunchSpec) (*TaskDefinition, error) {
	if spec == nil {
		return nil, fmt.Errorf("launch spec is nil")
	}

	var (
		configJSON []byte
		err        error
	)

	switch spec.RunKind {
	case string(RunKindTopology):
		if spec.Topology == nil {
			return nil, fmt.Errorf("topology launch spec is nil")
		}
		taskVendor := strings.TrimSpace(spec.Topology.Vendor)
		if taskVendor == "" {
			taskVendor = strings.TrimSpace(spec.TopologyVendor)
		}
		resolver := NewTopologyCommandResolver()
		resolution, resolveErr := resolver.Resolve(taskVendor, nil, spec.Topology.FieldOverrides)
		if resolveErr != nil {
			return nil, fmt.Errorf("resolve topology commands failed: %w", resolveErr)
		}
		configJSON, err = json.Marshal(&TopologyTaskConfig{
			DeviceIDs:         append([]uint(nil), spec.Topology.DeviceIDs...),
			DeviceIPs:         append([]string(nil), spec.Topology.DeviceIPs...),
			Vendor:            taskVendor,
			FieldOverrides:    append([]models.TopologyTaskFieldOverride(nil), spec.Topology.FieldOverrides...),
			ResolvedCommands:  append([]ResolvedTopologyCommand(nil), resolution.Commands...),
			MaxWorkers:        spec.Concurrency,
			TimeoutSec:        spec.TimeoutSec,
			AutoBuildTopology: spec.AutoBuildTopology,
			EnableRawLog:      spec.EnableRawLog,
		})
		logger.Debug("TaskLaunchService", "-", "创建拓扑任务定义: taskGroupID=%d, deviceIDs=%d, deviceIPs=%d, vendor=%s, resolvedVendor=%s, overrides=%d", spec.TaskGroupID, len(spec.Topology.DeviceIDs), len(spec.Topology.DeviceIPs), taskVendor, resolution.ResolvedVendor, len(spec.Topology.FieldOverrides))
	case string(RunKindBackup):
		if spec.Backup == nil {
			return nil, fmt.Errorf("backup launch spec is nil")
		}
		configJSON, err = json.Marshal(&BackupTaskConfig{
			DeviceIDs:       append([]uint(nil), spec.Backup.DeviceIDs...),
			DeviceIPs:       append([]string(nil), spec.Backup.DeviceIPs...),
			StartupCommand:  spec.Backup.StartupCommand,
			SaveRootPath:    spec.Backup.SaveRootPath,
			DirNamePattern:  spec.Backup.DirNamePattern,
			FileNamePattern: spec.Backup.FileNamePattern,
			SFTPTimeoutSec:  spec.Backup.SftpTimeoutSec,
			Concurrency:     spec.Concurrency,
			TimeoutSec:      spec.TimeoutSec,
			EnableRawLog:    spec.EnableRawLog,
		})
		logger.Debug("TaskLaunchService", "-", "创建备份任务定义: taskGroupID=%d, deviceIPs=%d", spec.TaskGroupID, len(spec.Backup.DeviceIPs))
	case string(RunKindCEAS):
		if spec.CEAS == nil {
			return nil, fmt.Errorf("ceas launch spec is nil")
		}
		configJSON, err = json.Marshal(&ceas.CEASTaskConfig{
			DeviceIPs:   append([]string(nil), spec.CEAS.DeviceIPs...),
			Concurrency: spec.Concurrency,
			TimeoutSec:  spec.TimeoutSec,
		})
		logger.Debug("TaskLaunchService", "-", "创建CEAS任务定义: taskGroupID=%d, deviceIPs=%d", spec.TaskGroupID, len(spec.CEAS.DeviceIPs))
	case string(RunKindInspection):
		if spec.Inspection == nil {
			return nil, fmt.Errorf("inspection launch spec is nil")
		}
		templateID := strings.TrimSpace(spec.Inspection.TemplateID)
		if templateID == "" {
			templateID = "tpl-huawei-general"
		}
		concurrency := spec.Concurrency
		if concurrency <= 0 {
			concurrency = 10
		}
		timeoutSec := spec.TimeoutSec
		if timeoutSec <= 0 {
			timeoutSec = 60
		}
		configJSON, err = json.Marshal(&InspectionTaskConfig{
			DeviceIPs:   append([]string(nil), spec.Inspection.DeviceIPs...),
			TemplateID:  templateID,
			Concurrency: concurrency,
			TimeoutSec:  timeoutSec,
		})
		logger.Debug("TaskLaunchService", "-", "创建巡检任务定义: taskGroupID=%d, deviceIPs=%d, templateID=%s", spec.TaskGroupID, len(spec.Inspection.DeviceIPs), templateID)
	default:
		if spec.Normal == nil {
			return nil, fmt.Errorf("normal launch spec is nil")
		}
		mode := strings.TrimSpace(spec.Normal.Mode)
		if mode == "" {
			mode = strings.TrimSpace(spec.Mode)
		}
		if mode == "" {
			mode = "group"
		}
		config := &NormalTaskConfig{
			Mode:           mode,
			DeviceIDs:      append([]uint(nil), spec.Normal.DeviceIDs...),
			DeviceIPs:      append([]string(nil), spec.Normal.DeviceIPs...),
			CommandGroupID: strings.TrimSpace(spec.Normal.GroupCommandID),
			Commands:       append([]string(nil), spec.Normal.GroupCommands...),
			Concurrency:    spec.Concurrency,
			TimeoutSec:     spec.TimeoutSec,
			EnableRawLog:   spec.EnableRawLog,
			ErrorMode:      strings.ToLower(strings.TrimSpace(spec.ErrorMode)),
		}
		if mode == "binding" {
			config.Items = make([]NormalTaskItem, 0, len(spec.Normal.Items))
			for _, item := range spec.Normal.Items {
				config.Items = append(config.Items, NormalTaskItem{
					DeviceIDs:      append([]uint(nil), item.DeviceIDs...),
					DeviceIPs:      append([]string(nil), item.DeviceIPs...),
					CommandGroupID: strings.TrimSpace(item.CommandGroupID),
					Commands:       append([]string(nil), item.Commands...),
				})
			}
		}
		configJSON, err = json.Marshal(config)
		logger.Debug("TaskLaunchService", "-", "创建普通任务定义: taskGroupID=%d, mode=%s, deviceIDs=%d, deviceIPs=%d, items=%d, commandGroupID=%s", spec.TaskGroupID, config.Mode, len(config.DeviceIDs), len(config.DeviceIPs), len(config.Items), config.CommandGroupID)
	}
	if err != nil {
		return nil, fmt.Errorf("marshal compiler config failed: %w", err)
	}

	return &TaskDefinition{
		ID:     newDefinitionID(),
		Name:   spec.TaskNameSnapshot,
		Kind:   spec.RunKind,
		Config: configJSON,
	}, nil
}

func countLaunchSpecDevices(spec *CanonicalLaunchSpec) int {
	if spec == nil {
		return 0
	}
	switch spec.RunKind {
	case string(RunKindNormal):
		if spec.Normal == nil {
			return 0
		}
		if len(spec.Normal.DeviceIPs) > 0 {
			return len(spec.Normal.DeviceIPs)
		}
		total := 0
		for _, item := range spec.Normal.Items {
			total += len(item.DeviceIPs)
		}
		return total
	case string(RunKindTopology):
		if spec.Topology != nil {
			return len(spec.Topology.DeviceIPs)
		}
	case string(RunKindBackup):
		if spec.Backup != nil {
			return len(spec.Backup.DeviceIPs)
		}
	case string(RunKindCEAS):
		if spec.CEAS != nil {
			return len(spec.CEAS.DeviceIPs)
		}
	case string(RunKindInspection):
		if spec.Inspection != nil {
			return len(spec.Inspection.DeviceIPs)
		}
	}
	return 0
}

func parseUintID(value string) uint {
	trimmed := strings.TrimSpace(value)
	if trimmed == "" {
		return 0
	}
	var parsed uint
	if _, err := fmt.Sscanf(trimmed, "%d", &parsed); err != nil {
		logger.Warn("TaskLaunchService", "-", "解析 ID 失败: value=%q, err=%v", trimmed, err)
		return 0
	}
	return parsed
}

func normalizeRunKind(taskType string) string {
	value := strings.ToLower(strings.TrimSpace(taskType))
	if value == string(RunKindTopology) {
		return string(RunKindTopology)
	}
	if value == string(RunKindBackup) {
		return string(RunKindBackup)
	}
	if value == string(RunKindCEAS) {
		return string(RunKindCEAS)
	}
	if value == string(RunKindInspection) {
		return string(RunKindInspection)
	}
	return string(RunKindNormal)
}

func normalizeCommands(commands []string) []string {
	result := make([]string, 0, len(commands))
	for _, command := range commands {
		trimmed := strings.TrimSpace(command)
		if trimmed == "" {
			continue
		}
		result = append(result, trimmed)
	}
	return result
}

func uniqueSortedUint(values []uint) []uint {
	set := make(map[uint]struct{})
	for _, value := range values {
		if value == 0 {
			continue
		}
		set[value] = struct{}{}
	}
	result := make([]uint, 0, len(set))
	for value := range set {
		result = append(result, value)
	}
	sort.Slice(result, func(i, j int) bool { return result[i] < result[j] })
	return result
}

func uniqueSortedStrings(values []string) []string {
	set := make(map[string]struct{})
	for _, value := range values {
		trimmed := strings.TrimSpace(value)
		if trimmed == "" {
			continue
		}
		set[trimmed] = struct{}{}
	}
	result := make([]string, 0, len(set))
	for value := range set {
		result = append(result, value)
	}
	sort.Strings(result)
	return result
}

func sameStringSlice(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for index := range a {
		if strings.TrimSpace(a[index]) != strings.TrimSpace(b[index]) {
			return false
		}
	}
	return true
}

func specTargetIPs(spec *CanonicalLaunchSpec) []string {
	result := make([]string, 0)
	if spec == nil {
		return result
	}
	if spec.Normal != nil {
		if spec.Normal.Mode == "group" {
			result = append(result, spec.Normal.DeviceIPs...)
		} else {
			for _, item := range spec.Normal.Items {
				result = append(result, item.DeviceIPs...)
			}
		}
	}
	if spec.Topology != nil {
		result = append(result, spec.Topology.DeviceIPs...)
	}
	if spec.Backup != nil {
		result = append(result, spec.Backup.DeviceIPs...)
	}
	if spec.CEAS != nil {
		result = append(result, spec.CEAS.DeviceIPs...)
	}
	if spec.Inspection != nil {
		result = append(result, spec.Inspection.DeviceIPs...)
	}
	return uniqueSortedStrings(result)
}

func mapKeysSorted(values map[string]struct{}) []string {
	result := make([]string, 0, len(values))
	for value := range values {
		result = append(result, value)
	}
	sort.Strings(result)
	return result
}
