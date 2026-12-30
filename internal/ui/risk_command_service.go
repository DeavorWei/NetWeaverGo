package ui

import (
	"errors"
	"fmt"
	"regexp"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"gorm.io/gorm"
)

// RiskCommandService 高危命令前端服务
type RiskCommandService struct {
	db *gorm.DB
}

// NewRiskCommandService 创建高危命令服务实例
func NewRiskCommandService(db *gorm.DB) *RiskCommandService {
	return &RiskCommandService{db: db}
}

// ListRiskLogs 查询高危命令执行/拦截留痕日志
func (s *RiskCommandService) ListRiskLogs(runID, deviceIP string, limit, offset int) ([]models.RiskCommandLog, int64, error) {
	db := s.db
	if db == nil {
		logger.Error("RiskCommandService", "-", "查询高危命令留痕日志失败：数据库未初始化")
		return nil, 0, errors.New("数据库未初始化")
	}

	query := db.Model(&models.RiskCommandLog{})
	if strings.TrimSpace(runID) != "" {
		query = query.Where("run_id = ?", strings.TrimSpace(runID))
	}
	if strings.TrimSpace(deviceIP) != "" {
		query = query.Where("device_ip = ?", strings.TrimSpace(deviceIP))
	}

	var total int64
	if err := query.Count(&total).Error; err != nil {
		logger.Error("RiskCommandService", deviceIP, "统计高危命令留痕日志总数失败: runID=%s, err=%v", runID, err)
		return nil, 0, err
	}

	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	if offset < 0 {
		offset = 0
	}

	var logs []models.RiskCommandLog
	if err := query.Order("id desc").Limit(limit).Offset(offset).Find(&logs).Error; err != nil {
		logger.Error("RiskCommandService", deviceIP, "查询高危命令留痕日志失败: runID=%s, limit=%d, offset=%d, err=%v", runID, limit, offset, err)
		return nil, 0, err
	}

	return logs, total, nil
}

// ListTrustEntries 获取当前信任清单条目
func (s *RiskCommandService) ListTrustEntries() ([]models.RiskTrustEntry, error) {
	db := s.db
	if db == nil {
		logger.Error("RiskCommandService", "-", "查询高危命令信任清单失败：数据库未初始化")
		return nil, errors.New("数据库未初始化")
	}

	var entries []models.RiskTrustEntry
	if err := db.Order("id desc").Find(&entries).Error; err != nil {
		logger.Error("RiskCommandService", "-", "查询高危命令信任清单失败: %v", err)
		return nil, err
	}
	return entries, nil
}

// AddTrustEntry 新增信任清单条目并热重载到运行时
func (s *RiskCommandService) AddTrustEntry(entry models.RiskTrustEntry) error {
	db := s.db
	if db == nil {
		logger.Error("RiskCommandService", "-", "新增高危命令信任规则失败：数据库未初始化")
		return errors.New("数据库未初始化")
	}

	if strings.TrimSpace(entry.Pattern) == "" {
		logger.Warn("RiskCommandService", "-", "新增高危命令信任规则校验失败：正则为空")
		return errors.New("信任规则正则不能为空")
	}
	if _, err := regexp.Compile(entry.Pattern); err != nil {
		logger.Warn("RiskCommandService", "-", "新增高危命令信任规则校验失败：正则格式无效 (%v)", err)
		return fmt.Errorf("信任规则正则格式无效: %w", err)
	}
	now := time.Now()
	if entry.ExpiresAt.IsZero() || entry.ExpiresAt.Before(now) {
		logger.Warn("RiskCommandService", "-", "新增高危命令信任规则校验失败：过期时间无效 (%s)", entry.ExpiresAt.Format(time.RFC3339))
		return errors.New("信任规则必须设置未来的有效过期时间")
	}
	if entry.ExpiresAt.After(now.Add(24 * time.Hour)) {
		logger.Warn("RiskCommandService", "-", "新增高危命令信任规则校验失败：有效期超过24小时 (%s)", entry.ExpiresAt.Format(time.RFC3339))
		return errors.New("信任规则单次有效期不能超过24小时")
	}

	if err := db.Create(&entry).Error; err != nil {
		logger.Error("RiskCommandService", "-", "新增高危命令信任规则写入数据库失败: %v", err)
		return err
	}
	logger.Info("RiskCommandService", "-", "新增高危命令信任规则成功: id=%d, expiresAt=%s", entry.ID, entry.ExpiresAt.Format(time.RFC3339))

	// 热重载到校验器
	var all []models.RiskTrustEntry
	if err := db.Find(&all).Error; err == nil {
		executor.GetGlobalRiskValidator().ReloadTrustEntries(all)
	} else {
		logger.Warn("RiskCommandService", "-", "热重载高危命令信任清单失败，保留原内存策略: %v", err)
	}

	return nil
}

// DeleteTrustEntry 删除信任清单条目并热重载
func (s *RiskCommandService) DeleteTrustEntry(id uint) error {
	db := s.db
	if db == nil {
		logger.Error("RiskCommandService", "-", "删除高危命令信任规则失败：数据库未初始化 (id=%d)", id)
		return errors.New("数据库未初始化")
	}

	if err := db.Delete(&models.RiskTrustEntry{}, id).Error; err != nil {
		logger.Error("RiskCommandService", "-", "删除高危命令信任规则失败: id=%d, err=%v", id, err)
		return err
	}
	logger.Info("RiskCommandService", "-", "删除高危命令信任规则成功: id=%d", id)

	var all []models.RiskTrustEntry
	if err := db.Find(&all).Error; err == nil {
		executor.GetGlobalRiskValidator().ReloadTrustEntries(all)
	} else {
		logger.Warn("RiskCommandService", "-", "热重载高危命令信任清单失败，保留原内存策略: %v", err)
	}

	return nil
}

// BypassRiskCommand 紧急放行高危命令（校验二次确认与理由，记录留痕，注入临时放行凭据）
func (s *RiskCommandService) BypassRiskCommand(req executor.BypassRequest) error {
	if err := executor.ValidateBypass(req); err != nil {
		logger.Warn("RiskCommandService", req.DeviceIP, "拒绝高危命令紧急放行请求: runID=%s, ruleID=%d, operator=%s, err=%v", req.RunID, req.RuleID, req.Operator, err)
		return err
	}

	executor.RecordRiskLog(models.RiskCommandLog{
		RunID:    req.RunID,
		DeviceIP: req.DeviceIP,
		Command:  req.Command,
		RuleID:   req.RuleID,
		Action:   models.RiskLogActionBypassed,
		Operator: req.Operator,
		Reason:   req.Reason,
	})

	// 注入执行器临时放行通道，形成闭环逃生
	executor.GetGlobalRiskValidator().AddTemporaryBypass(executor.TemporaryBypass{
		RunID:     req.RunID,
		DeviceIP:  req.DeviceIP,
		Command:   req.Command,
		Operator:  req.Operator,
		Reason:    req.Reason,
		ExpiresAt: time.Now().Add(10 * time.Minute),
	})

	logger.Info("RiskCommandService", req.DeviceIP, "已登记高危命令紧急放行: runID=%s, ruleID=%d, operator=%s, ttl=10m", req.RunID, req.RuleID, req.Operator)
	return nil
}
