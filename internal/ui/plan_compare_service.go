package ui

import (
	"context"
	"path/filepath"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/plancompare"
	"gorm.io/gorm"
)

// PlanCompareService 规划比对服务。
type PlanCompareService struct {
	service *plancompare.Service
}

// NewPlanCompareService 创建规划比对服务实例。
func NewPlanCompareService(db *gorm.DB) *PlanCompareService {
	return &PlanCompareService{
		service: plancompare.NewService(db),
	}
}

// ImportPlanCSV 导入规划CSV。
func (s *PlanCompareService) ImportPlanCSV(ctx context.Context, filePath string) (*models.PlanImportResult, error) {
	result, err := s.service.ImportPlanCSV(filePath)
	if err != nil {
		logger.Error("PlanCompareService", "-", "导入规划 CSV 失败: file=%s, err=%v", filepath.Base(filePath), err)
		return nil, err
	}
	logger.Info("PlanCompareService", "-", "导入规划 CSV 成功: file=%s, planFileID=%s, rows=%d",
		filepath.Base(filePath), result.PlanFileID, result.TotalLinks)
	return result, nil
}

// ListPlanFiles 列出已导入规划文件。
func (s *PlanCompareService) ListPlanFiles(ctx context.Context, limit int) ([]models.PlanUploadView, error) {
	files, err := s.service.ListPlanFiles(limit)
	if err != nil {
		logger.Error("PlanCompareService", "-", "查询规划文件列表失败: limit=%d, err=%v", limit, err)
		return nil, err
	}
	return files, nil
}

// DeletePlanFiles 批量删除规划文件。
func (s *PlanCompareService) DeletePlanFiles(ctx context.Context, ids []string) error {
	if err := s.service.DeletePlanFiles(ids); err != nil {
		logger.Error("PlanCompareService", "-", "批量删除规划文件失败: count=%d, err=%v", len(ids), err)
		return err
	}
	logger.Info("PlanCompareService", "-", "批量删除规划文件成功: count=%d", len(ids))
	return nil
}

// GetPlanFilePreview 获取规划文件的数据预览。
func (s *PlanCompareService) GetPlanFilePreview(ctx context.Context, planID string, limit int) ([]models.PlannedLink, error) {
	links, err := s.service.GetPlanFilePreview(planID, limit)
	if err != nil {
		logger.Error("PlanCompareService", "-", "查询规划文件预览失败: planID=%s, limit=%d, err=%v", planID, limit, err)
		return nil, err
	}
	return links, nil
}

// Compare 执行规划比对（统一使用 runID）。
func (s *PlanCompareService) Compare(ctx context.Context, runID string, planID string) (*models.CompareResult, error) {
	res, err := s.service.CompareByRunID(runID, planID)
	if err != nil {
		logger.Error("PlanCompareService", runID, "执行规划比对失败: planID=%s, err=%v", planID, err)
		return nil, err
	}
	logger.Info("PlanCompareService", runID, "执行规划比对完成: planID=%s, reportID=%s", planID, res.ReportID)
	return res, nil
}

// GetDiffReport 获取差异报告摘要。
func (s *PlanCompareService) GetDiffReport(ctx context.Context, reportID string) (*models.DiffReportView, error) {
	reportView, err := s.service.GetDiffReport(reportID)
	if err != nil {
		logger.Error("PlanCompareService", "-", "查询规划比对差异报告摘要失败: reportID=%s, err=%v", reportID, err)
		return nil, err
	}
	return reportView, nil
}

// GetCompareResult 获取差异报告明细。
func (s *PlanCompareService) GetCompareResult(ctx context.Context, reportID string) (*models.CompareResult, error) {
	res, err := s.service.GetCompareResult(reportID)
	if err != nil {
		logger.Error("PlanCompareService", "-", "查询规划比对差异报告明细失败: reportID=%s, err=%v", reportID, err)
		return nil, err
	}
	return res, nil
}

// ExportDiffReport 导出差异报告（json/csv）。
func (s *PlanCompareService) ExportDiffReport(ctx context.Context, reportID string, format string, targetPath string) (string, error) {
	outPath, err := s.service.ExportDiffReport(reportID, format, targetPath)
	if err != nil {
		logger.Error("PlanCompareService", "-", "导出规划比对差异报告失败: reportID=%s, format=%s, err=%v", reportID, format, err)
		return "", err
	}
	logger.Info("PlanCompareService", "-", "导出规划比对差异报告成功: reportID=%s, format=%s, file=%s", reportID, format, filepath.Base(outPath))
	return outPath, nil
}
