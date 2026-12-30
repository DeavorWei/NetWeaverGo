package ui

import (
	"context"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// CommandGroupService 命令组管理服务 - 负责命令组的增删改查和导入导出
type CommandGroupService struct {
	wailsApp *application.App
}

// NewCommandGroupService 创建命令组服务实例
func NewCommandGroupService() *CommandGroupService {
	return &CommandGroupService{}
}

// ServiceStartup Wails 服务启动生命周期钩子
func (s *CommandGroupService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	s.wailsApp = application.Get()
	return nil
}

// ListCommandGroups 获取所有命令组列表
func (s *CommandGroupService) ListCommandGroups() ([]models.CommandGroup, error) {
	groups, err := config.ListCommandGroups()
	if err != nil {
		logger.Error("CommandGroupService", "-", "查询命令组列表失败: %v", err)
		return nil, err
	}
	return groups, nil
}

// GetCommandGroup 根据 ID 获取单个命令组
func (s *CommandGroupService) GetCommandGroup(id uint) (*models.CommandGroup, error) {
	group, err := config.GetCommandGroup(id)
	if err != nil {
		logger.Error("CommandGroupService", "-", "查询命令组详情失败: id=%d, err=%v", id, err)
		return nil, err
	}
	return group, nil
}

// CreateCommandGroup 创建新命令组
func (s *CommandGroupService) CreateCommandGroup(group models.CommandGroup) (*models.CommandGroup, error) {
	created, err := config.CreateCommandGroup(group)
	if err != nil {
		logger.Error("CommandGroupService", "-", "创建命令组失败: name=%s, err=%v", group.Name, err)
		return nil, err
	}
	logger.Info("CommandGroupService", "-", "创建命令组成功: id=%d, name=%s", created.ID, created.Name)
	return created, nil
}

// UpdateCommandGroup 更新命令组
func (s *CommandGroupService) UpdateCommandGroup(id uint, group models.CommandGroup) (*models.CommandGroup, error) {
	updated, err := config.UpdateCommandGroup(id, group)
	if err != nil {
		logger.Error("CommandGroupService", "-", "更新命令组失败: id=%d, name=%s, err=%v", id, group.Name, err)
		return nil, err
	}
	logger.Info("CommandGroupService", "-", "更新命令组成功: id=%d, name=%s", id, updated.Name)
	return updated, nil
}

// DeleteCommandGroup 删除命令组
func (s *CommandGroupService) DeleteCommandGroup(id uint) error {
	if err := config.DeleteCommandGroup(id); err != nil {
		logger.Error("CommandGroupService", "-", "删除命令组失败: id=%d, err=%v", id, err)
		return err
	}
	logger.Info("CommandGroupService", "-", "删除命令组成功: id=%d", id)
	return nil
}

// DuplicateCommandGroup 复制命令组
func (s *CommandGroupService) DuplicateCommandGroup(id uint) (*models.CommandGroup, error) {
	dup, err := config.DuplicateCommandGroup(id)
	if err != nil {
		logger.Error("CommandGroupService", "-", "复制命令组失败: sourceID=%d, err=%v", id, err)
		return nil, err
	}
	logger.Info("CommandGroupService", "-", "复制命令组成功: sourceID=%d, newID=%d", id, dup.ID)
	return dup, nil
}

func validateCommandGroupFilePath(filePath string) (string, error) {
	cleaned := strings.TrimSpace(filePath)
	if cleaned == "" {
		return "", fmt.Errorf("文件路径不能为空")
	}
	if !strings.EqualFold(filepath.Ext(cleaned), ".json") {
		return "", fmt.Errorf("仅支持 .json 格式的命令组文件")
	}
	baseRoot, err := filepath.Abs(config.GetPathManager().GetStorageRoot())
	if err != nil {
		return "", fmt.Errorf("无法解析数据根目录: %w", err)
	}
	targetAbs, err := filepath.Abs(cleaned)
	if err != nil {
		return "", fmt.Errorf("无法解析目标路径: %w", err)
	}
	rel, err := filepath.Rel(baseRoot, targetAbs)
	if err != nil || rel == "." || rel == ".." || strings.HasPrefix(rel, ".."+string(filepath.Separator)) || filepath.IsAbs(rel) {
		return "", fmt.Errorf("文件路径必须位于应用数据目录内")
	}
	return targetAbs, nil
}

// ImportCommandGroup 从文件导入命令组
func (s *CommandGroupService) ImportCommandGroup(filePath string) (*models.CommandGroup, error) {
	safePath, err := validateCommandGroupFilePath(filePath)
	if err != nil {
		logger.Warn("CommandGroupService", "-", "导入命令组路径校验被拒绝: err=%v", err)
		return nil, err
	}
	group, err := config.ImportCommandGroup(safePath)
	if err != nil {
		logger.Error("CommandGroupService", "-", "导入命令组失败: file=%s, err=%v", filepath.Base(safePath), err)
		return nil, err
	}
	logger.Info("CommandGroupService", "-", "导入命令组成功: id=%d, name=%s, file=%s", group.ID, group.Name, filepath.Base(safePath))
	return group, nil
}

// ExportCommandGroup 导出命令组到文件
func (s *CommandGroupService) ExportCommandGroup(id uint, filePath string) error {
	safePath, err := validateCommandGroupFilePath(filePath)
	if err != nil {
		logger.Warn("CommandGroupService", "-", "导出命令组路径校验被拒绝: id=%d, err=%v", id, err)
		return err
	}
	if err := config.ExportCommandGroup(id, safePath); err != nil {
		logger.Error("CommandGroupService", "-", "导出命令组失败: id=%d, file=%s, err=%v", id, filepath.Base(safePath), err)
		return err
	}
	logger.Info("CommandGroupService", "-", "导出命令组成功: id=%d, file=%s", id, filepath.Base(safePath))
	return nil
}
