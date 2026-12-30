package ui

import (
	"errors"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/optical"
	"gorm.io/gorm"
)

// OpticalService 弱光检测与光模块健康服务
type OpticalService struct {
	db      *gorm.DB
	checker *optical.Checker
}

// NewOpticalService 创建光模块检测服务实例
func NewOpticalService(db *gorm.DB) *OpticalService {
	return &OpticalService{
		db:      db,
		checker: optical.NewChecker(),
	}
}

// ListRules 获取光模块检测规则列表
func (s *OpticalService) ListRules() ([]models.OpticalCheckRule, error) {
	db := s.db
	if db == nil {
		logger.Error("OpticalService", "-", "查询光模块检测规则失败：数据库未初始化")
		return nil, errors.New("数据库未初始化")
	}
	var rules []models.OpticalCheckRule
	if err := db.Find(&rules).Error; err != nil {
		logger.Error("OpticalService", "-", "查询光模块检测规则失败: %v", err)
		return nil, err
	}
	return rules, nil
}

// SaveRule 新建或更新光模块检测规则
func (s *OpticalService) SaveRule(rule models.OpticalCheckRule) error {
	db := s.db
	if db == nil {
		logger.Error("OpticalService", "-", "保存光模块检测规则失败：数据库未初始化")
		return errors.New("数据库未初始化")
	}
	isUpdate := rule.ID > 0
	var err error
	if isUpdate {
		err = db.Save(&rule).Error
	} else {
		err = db.Create(&rule).Error
	}
	if err != nil {
		logger.Error("OpticalService", "-", "保存光模块检测规则失败: id=%d, isUpdate=%v, err=%v", rule.ID, isUpdate, err)
		return err
	}
	logger.Info("OpticalService", "-", "保存光模块检测规则成功: id=%d, isUpdate=%v", rule.ID, isUpdate)
	return nil
}

// DeleteRule 删除光模块检测规则
func (s *OpticalService) DeleteRule(id uint) error {
	db := s.db
	if db == nil {
		logger.Error("OpticalService", "-", "删除光模块检测规则失败：数据库未初始化 (id=%d)", id)
		return errors.New("数据库未初始化")
	}
	if err := db.Delete(&models.OpticalCheckRule{}, id).Error; err != nil {
		logger.Error("OpticalService", "-", "删除光模块检测规则失败: id=%d, err=%v", id, err)
		return err
	}
	logger.Info("OpticalService", "-", "删除光模块检测规则成功: id=%d", id)
	return nil
}

// CheckTransceiver 单端口光模块健康检查
func (s *OpticalService) CheckTransceiver(metric optical.TransceiverMetric) (*optical.CheckResult, error) {
	// 若 DB 中有规则，同步更新 checker
	if db := s.db; db != nil {
		var dbRules []models.OpticalCheckRule
		if err := db.Find(&dbRules).Error; err != nil {
			logger.Warn("OpticalService", "-", "加载自定义光模块检测规则失败，回退当前内存规则: %v", err)
		} else if len(dbRules) > 0 {
			s.checker.SetRules(dbRules)
		}
	}
	res := s.checker.Check(metric)
	return &res, nil
}

// BatchCheck 批量端口光模块健康检查
func (s *OpticalService) BatchCheck(metrics []optical.TransceiverMetric) ([]optical.CheckResult, error) {
	if db := s.db; db != nil {
		var dbRules []models.OpticalCheckRule
		if err := db.Find(&dbRules).Error; err != nil {
			logger.Warn("OpticalService", "-", "批量检查加载自定义光模块检测规则失败，回退当前内存规则: %v", err)
		} else if len(dbRules) > 0 {
			s.checker.SetRules(dbRules)
		}
	}
	return s.checker.BatchCheck(metrics), nil
}
