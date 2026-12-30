package config

import (
	"fmt"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"gorm.io/gorm"
)

// ========== 任务组管理 API ==========

// ListTaskGroups 获取所有任务组列表
func ListTaskGroups() ([]models.TaskGroup, error) {
	if DB == nil {
		logger.Error("Config", "-", "ListTaskGroups 失败: 数据库未初始化")
		return nil, fmt.Errorf("数据库未初始化")
	}

	logger.Debug("Config", "-", "开始查询任务组列表")
	var groups []models.TaskGroup
	if err := DB.Order("created_at DESC").Find(&groups).Error; err != nil {
		logger.Error("Config", "-", "查询任务组列表失败: %v", err)
		return nil, err
	}

	for i := range groups {
		normalizeTaskGroup(&groups[i])
		logger.Verbose("Config", "-", "任务组列表项[%d]: id=%d, name=%s, mode=%s, taskType=%s, items=%d, tags=%d", i, groups[i].ID, groups[i].Name, groups[i].Mode, groups[i].TaskType, len(groups[i].Items), len(groups[i].Tags))
	}
	logger.Debug("Config", "-", "任务组列表查询完成: count=%d", len(groups))
	return groups, nil
}

// GetTaskGroup 根据 ID 获取单个任务组
func GetTaskGroup(id uint) (*models.TaskGroup, error) {
	if DB == nil {
		logger.Error("Config", "-", "GetTaskGroup 失败: 数据库未初始化")
		return nil, fmt.Errorf("数据库未初始化")
	}
	var group models.TaskGroup
	if err := DB.First(&group, id).Error; err != nil {
		if err != gorm.ErrRecordNotFound {
			logger.Error("Config", "-", "查询任务组失败: id=%d, err=%v", id, err)
		}
		return nil, fmt.Errorf("未找到任务组 %d: %w", id, err)
	}
	return &group, nil
}

// CreateTaskGroup 创建新任务组
func CreateTaskGroup(group models.TaskGroup) (*models.TaskGroup, error) {
	if DB == nil {
		logger.Error("Config", "-", "CreateTaskGroup 失败: 数据库未初始化")
		return nil, fmt.Errorf("数据库未初始化")
	}

	logger.Debug("Config", "-", "准备创建任务组: name=%s, mode=%s, taskType=%s, items=%d, tags=%d", group.Name, group.Mode, group.TaskType, len(group.Items), len(group.Tags))
	normalizeTaskGroup(&group)
	logger.Verbose("Config", "-", "任务组归一化完成: name=%s, mode=%s, taskType=%s, commandGroup=%s, items=%d, tags=%d, enableRawLog=%t", group.Name, group.Mode, group.TaskType, group.CommandGroup, len(group.Items), len(group.Tags), group.EnableRawLog)

	if err := validateTaskGroup(&group); err != nil {
		logger.Warn("Config", "-", "任务组校验失败: name=%s, err=%v", group.Name, err)
		return nil, err
	}

	if err := DB.Create(&group).Error; err != nil {
		logger.Error("Config", "-", "任务组落库失败: name=%s, err=%v", group.Name, err)
		return nil, err
	}

	logger.Info("Config", "-", "创建任务组: %s (%d)", group.Name, group.ID)
	logger.Debug("Config", "-", "任务组创建成功: id=%d, mode=%s, taskType=%s, items=%d", group.ID, group.Mode, group.TaskType, len(group.Items))
	return &group, nil
}

// UpdateTaskGroup 更新任务组的业务配置字段。
// L-09 修复：严格采用列级 Select 更新，仅写入业务配置域字段，绝不覆盖调度配置与调度运行态字段，
// 从根源上消除 UI 保存与调度器运行态写回之间的双向竞态覆盖。
func UpdateTaskGroup(id uint, group models.TaskGroup) (*models.TaskGroup, error) {
	if DB == nil {
		logger.Error("Config", "-", "UpdateTaskGroup 失败: 数据库未初始化")
		return nil, fmt.Errorf("数据库未初始化")
	}

	var existing models.TaskGroup
	if err := DB.First(&existing, id).Error; err != nil {
		if err != gorm.ErrRecordNotFound {
			logger.Error("Config", "-", "更新任务组时查询失败: id=%d, err=%v", id, err)
		}
		return nil, fmt.Errorf("任务组不存在 %d: %w", id, err)
	}

	group.ID = id
	group.CreatedAt = existing.CreatedAt
	normalizeTaskGroup(&group)
	if err := validateTaskGroup(&group); err != nil {
		logger.Warn("Config", "-", "更新任务组校验失败: id=%d, name=%s, err=%v", id, group.Name, err)
		return nil, err
	}

	businessColumns := []string{
		"name",
		"description",
		"device_group",
		"command_group",
		"max_workers",
		"timeout",
		"task_type",
		"topology_vendor",
		"topology_field_overrides",
		"auto_build_topology",
		"error_mode",
		"mode",
		"items",
		"status",
		"tags",
		"enable_raw_log",
		"backup_save_root_path",
		"backup_dir_name_pattern",
		"backup_file_name_pattern",
		"backup_startup_command",
		"backup_sftp_timeout_sec",
		"updated_at",
	}
	group.UpdatedAt = time.Now()
	if err := DB.Model(&models.TaskGroup{}).Where("id = ?", id).Select(businessColumns).Updates(&group).Error; err != nil {
		logger.Error("Config", "-", "更新任务组落库失败: id=%d, name=%s, err=%v", id, group.Name, err)
		return nil, err
	}

	var latest models.TaskGroup
	if err := DB.First(&latest, id).Error; err != nil {
		logger.Warn("Config", "-", "更新任务组后回查最新记录失败，返回传入对象: id=%d, err=%v", id, err)
		return &group, nil
	}
	normalizeTaskGroup(&latest)
	logger.Info("Config", "-", "更新任务组: %s (%d)", latest.Name, id)
	return &latest, nil
}

// UpdateTaskGroupScheduleConfig 仅更新任务组的调度配置域字段（L-09 列级更新，不触碰业务配置与运行态）。
func UpdateTaskGroupScheduleConfig(id uint, enabled bool, scheduleType, cronExpr string, onceAt *time.Time) error {
	if DB == nil {
		logger.Error("Config", "-", "UpdateTaskGroupScheduleConfig 失败: 数据库未初始化")
		return fmt.Errorf("数据库未初始化")
	}
	updates := map[string]interface{}{
		"schedule_enabled":  enabled,
		"schedule_type":     scheduleType,
		"cron_expression":   cronExpr,
		"once_scheduled_at": onceAt,
		"schedule_error":    "",
		"updated_at":        time.Now(),
	}
	res := DB.Model(&models.TaskGroup{}).Where("id = ?", id).Updates(updates)
	if res.Error != nil {
		logger.Error("Config", "-", "更新任务组调度配置失败: id=%d, err=%v", id, res.Error)
		return res.Error
	}
	if res.RowsAffected == 0 {
		logger.Warn("Config", "-", "更新任务组调度配置未命中记录: id=%d", id)
		return fmt.Errorf("更新任务组调度配置失败，任务组不存在 %d: %w", id, gorm.ErrRecordNotFound)
	}
	logger.Info("Config", "-", "任务组调度配置已更新: id=%d, enabled=%t, type=%s, cron=%s", id, enabled, scheduleType, cronExpr)
	return nil
}

// UpdateTaskGroupScheduleRuntime 仅更新任务组的调度运行态字段（next_run_at / last_scheduled_* / schedule_error）。
func UpdateTaskGroupScheduleRuntime(id uint, updates map[string]interface{}) error {
	if DB == nil {
		logger.Error("Config", "-", "UpdateTaskGroupScheduleRuntime 失败: 数据库未初始化")
		return fmt.Errorf("数据库未初始化")
	}
	if len(updates) == 0 {
		return nil
	}
	patch := make(map[string]interface{}, len(updates)+1)
	for k, v := range updates {
		patch[k] = v
	}
	patch["updated_at"] = time.Now()
	res := DB.Model(&models.TaskGroup{}).Where("id = ?", id).Updates(patch)
	if res.Error != nil {
		logger.Error("Config", "-", "更新任务组调度运行态失败: id=%d, err=%v", id, res.Error)
		return res.Error
	}
	if res.RowsAffected == 0 {
		logger.Warn("Config", "-", "更新任务组调度运行态未命中记录: id=%d", id)
		return fmt.Errorf("更新任务组调度状态失败，任务组不存在 %d: %w", id, gorm.ErrRecordNotFound)
	}
	logger.Debug("Config", "-", "任务组调度运行态已更新: id=%d, fields=%d", id, len(updates))
	return nil
}

// DisableTaskGroupOnceSchedule 原子禁用一次性调度（列级更新，可选写入 schedule_error）。
func DisableTaskGroupOnceSchedule(id uint, scheduleErr *string) error {
	updates := map[string]interface{}{
		"schedule_enabled":  false,
		"schedule_type":     "",
		"once_scheduled_at": nil,
		"next_run_at":       nil,
	}
	if scheduleErr != nil {
		updates["schedule_error"] = *scheduleErr
	}
	if err := UpdateTaskGroupScheduleRuntime(id, updates); err != nil {
		return err
	}
	logger.Info("Config", "-", "任务组一次性调度已禁用: id=%d, hasErr=%t", id, scheduleErr != nil && *scheduleErr != "")
	return nil
}

// DeleteTaskGroup 删除任务组
func DeleteTaskGroup(id uint) error {
	if DB == nil {
		logger.Error("Config", "-", "DeleteTaskGroup 失败: 数据库未初始化")
		return fmt.Errorf("数据库未初始化")
	}

	var existing models.TaskGroup
	if err := DB.First(&existing, id).Error; err != nil {
		if err != gorm.ErrRecordNotFound {
			logger.Error("Config", "-", "删除任务组时查询失败: id=%d, err=%v", id, err)
		}
		return fmt.Errorf("任务组不存在: %d", id)
	}

	if err := DB.Delete(&models.TaskGroup{}, id).Error; err != nil {
		logger.Error("Config", "-", "删除任务组失败: id=%d, name=%s, err=%v", id, existing.Name, err)
		return err
	}
	logger.Info("Config", "-", "删除任务组: %s (%d)", existing.Name, id)
	return nil
}

// validateTaskGroup 校验任务组
func validateTaskGroup(group *models.TaskGroup) error {
	if group == nil {
		return fmt.Errorf("任务组不能为空")
	}
	if strings.TrimSpace(group.Name) == "" {
		return fmt.Errorf("任务组名称不能为空")
	}

	taskType := strings.ToLower(strings.TrimSpace(group.TaskType))
	if taskType == "" {
		taskType = "normal"
	}
	mode := strings.ToLower(strings.TrimSpace(group.Mode))
	if mode != "" && mode != "group" && mode != "binding" {
		return fmt.Errorf("不支持的任务模式: %s", group.Mode)
	}
	errorMode := strings.ToLower(strings.TrimSpace(group.ErrorMode))
	if errorMode != "" && errorMode != "pause" && errorMode != "skip" && errorMode != "abort" {
		return fmt.Errorf("不支持的错误处理模式: %s", group.ErrorMode)
	}
	if mode == "binding" && taskType != "normal" {
		return fmt.Errorf("任务类型 %s 不支持分别绑定模式 (binding)", taskType)
	}
	if mode == "binding" {
		if len(group.Items) == 0 {
			return fmt.Errorf("分别绑定模式至少需要一个子任务")
		}
		for i, item := range group.Items {
			validDeviceCount := 0
			for _, deviceID := range item.DeviceIDs {
				if deviceID > 0 {
					validDeviceCount++
				}
			}
			if validDeviceCount == 0 {
				return fmt.Errorf("子任务 #%d 至少需要选择一台设备", i+1)
			}
			hasCommandSource := strings.TrimSpace(item.CommandGroupID) != ""
			if !hasCommandSource {
				for _, cmd := range item.Commands {
					if strings.TrimSpace(cmd) != "" {
						hasCommandSource = true
						break
					}
				}
			}
			if !hasCommandSource {
				return fmt.Errorf("子任务 #%d 需要选择命令组或配置至少一条命令", i+1)
			}
		}
	}
	if taskType == "normal" && (mode == "" || mode == "group") {
		if len(group.Items) == 0 {
			return fmt.Errorf("统一执行模式 (group) 至少需要配置一个任务项")
		}
		validDeviceCount := 0
		for _, item := range group.Items {
			for _, deviceID := range item.DeviceIDs {
				if deviceID > 0 {
					validDeviceCount++
				}
			}
		}
		if validDeviceCount == 0 {
			return fmt.Errorf("统一执行模式 (group) 至少需要选择一台设备")
		}
		for _, item := range group.Items {
			commandGroupID, commands := normalizeCommandSource(item)
			if commandGroupID == "" && len(commands) == 0 {
				return fmt.Errorf("统一执行模式 (group) 需要选择命令组或配置至少一条命令")
			}
		}
		if len(group.Items) > 1 {
			firstCommandGroupID, firstCommands := normalizeCommandSource(group.Items[0])
			for _, item := range group.Items[1:] {
				commandGroupID, commands := normalizeCommandSource(item)
				if commandGroupID != firstCommandGroupID || !equalStringSlices(commands, firstCommands) {
					return fmt.Errorf("统一执行模式 (group) 存在多个不一致的命令源，请改用分别绑定模式 (binding)")
				}
			}
		}
	}
	if strings.TrimSpace(group.TaskType) != "topology" {
		return nil
	}

	catalog := make(map[string]models.TopologyFieldSpec)
	for _, spec := range topologyFieldCatalogForValidation() {
		fieldKey := strings.TrimSpace(spec.FieldKey)
		if fieldKey == "" {
			continue
		}
		catalog[fieldKey] = spec
	}
	if len(catalog) == 0 {
		return fmt.Errorf("拓扑字段目录为空")
	}

	overrides := group.TopologyFieldOverrides
	seen := make(map[string]struct{}, len(overrides))
	for _, item := range overrides {
		fieldKey := strings.TrimSpace(item.FieldKey)
		if fieldKey == "" {
			return fmt.Errorf("拓扑字段覆盖存在空 fieldKey")
		}
		spec, ok := catalog[fieldKey]
		if !ok {
			return fmt.Errorf("拓扑字段覆盖包含无效字段: %s", fieldKey)
		}
		if _, exists := seen[fieldKey]; exists {
			return fmt.Errorf("拓扑字段覆盖存在重复字段: %s", fieldKey)
		}
		seen[fieldKey] = struct{}{}
		if item.TimeoutSec < 0 {
			return fmt.Errorf("拓扑字段 %s 的超时时间不能为负数", fieldKey)
		}
		if item.Enabled != nil && *item.Enabled && strings.TrimSpace(item.Command) == "" {
			return fmt.Errorf("拓扑字段 %s 已启用但命令为空", fieldKey)
		}
		if spec.Required && item.Enabled != nil && !*item.Enabled {
			return fmt.Errorf("关键拓扑字段 %s 不允许被禁用", fieldKey)
		}
	}

	enabledByDefault := make(map[string]bool, len(catalog))
	for key, spec := range catalog {
		enabledByDefault[key] = spec.DefaultEnabled
	}
	for _, item := range overrides {
		fieldKey := strings.TrimSpace(item.FieldKey)
		if fieldKey == "" {
			continue
		}
		if item.Enabled != nil {
			enabledByDefault[fieldKey] = *item.Enabled
		}
	}

	enabledCount := 0
	for _, enabled := range enabledByDefault {
		if enabled {
			enabledCount++
		}
	}
	if enabledCount == 0 {
		return fmt.Errorf("至少需要保留一个启用的拓扑采集字段")
	}
	return nil
}

// normalizeCommandSource 返回任务项的命令源规范化结果：去除命令组 ID 首尾空白，
// 并仅保留去除空白后非空的直接命令列表。
func normalizeCommandSource(item models.TaskItem) (string, []string) {
	commands := make([]string, 0, len(item.Commands))
	for _, cmd := range item.Commands {
		trimmed := strings.TrimSpace(cmd)
		if trimmed != "" {
			commands = append(commands, trimmed)
		}
	}
	return strings.TrimSpace(item.CommandGroupID), commands
}

func equalStringSlices(a, b []string) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func normalizeTaskGroup(group *models.TaskGroup) {
	if group == nil {
		return
	}

	if group.TaskType == "" {
		group.TaskType = "normal"
	}
	if group.TaskType == "backup" {
		if group.BackupStartupCommand == "" {
			group.BackupStartupCommand = "display startup"
		}
		if group.BackupDirNamePattern == "" {
			group.BackupDirNamePattern = "%Y-%M-%D"
		}
		if group.BackupFileNamePattern == "" {
			group.BackupFileNamePattern = "%H_startup_%h%m%s.cfg"
		}
	}
	if group.Mode == "" {
		group.Mode = "group"
	}
	group.ErrorMode = strings.ToLower(strings.TrimSpace(group.ErrorMode))
	if group.Items == nil {
		group.Items = make([]models.TaskItem, 0)
	}
	if group.Tags == nil {
		group.Tags = make([]string, 0)
	}
}

func topologyFieldCatalogForValidation() []models.TopologyFieldSpec {
	return models.DefaultTopologyFieldCatalog()
}
