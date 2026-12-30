package plancompare

import (
	"encoding/csv"
	"encoding/json"
	"fmt"
	"html"
	"net"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/normalize"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

// Service 规划比对服务。
type Service struct {
	db *gorm.DB
	pm *config.PathManager
}

// NewService 创建规划比对服务。
func NewService(db *gorm.DB) *Service {
	return &Service{
		db: db,
		pm: config.GetPathManager(),
	}
}

// ListPlanFiles 列出已导入的规划文件。
func (s *Service) ListPlanFiles(limit int) ([]models.PlanUploadView, error) {
	if limit <= 0 {
		limit = 50
	}
	var plans []models.PlanFile
	if err := s.db.Order("imported_at DESC").Limit(limit).Find(&plans).Error; err != nil {
		logger.Error("PlanCompare", "-", "查询规划文件列表失败: limit=%d err=%v", limit, err)
		return nil, err
	}

	result := make([]models.PlanUploadView, 0, len(plans))
	for _, p := range plans {
		result = append(result, models.PlanUploadView{
			ID:         strconv.FormatUint(uint64(p.ID), 10),
			FileName:   p.FileName,
			FilePath:   p.FilePath,
			TotalLinks: p.TotalLinks,
			Warnings:   append([]string(nil), p.Warnings...),
			ImportedAt: p.ImportedAt,
		})
	}
	return result, nil
}

// DeletePlanFiles 批量删除规划文件。
func (s *Service) DeletePlanFiles(ids []string) error {
	if len(ids) == 0 {
		return nil
	}
	if err := s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("id IN ?", ids).Delete(&models.PlanFile{}).Error; err != nil {
			return err
		}
		if err := tx.Where("plan_file_id IN ?", ids).Delete(&models.PlannedLink{}).Error; err != nil {
			return err
		}
		return nil
	}); err != nil {
		logger.Error("PlanCompare", "-", "批量删除规划文件事务失败: count=%d err=%v", len(ids), err)
		return err
	}
	logger.Info("PlanCompare", "-", "批量删除规划文件完成: count=%d", len(ids))
	return nil
}

// GetPlanFilePreview 获取规划文件的链路预览。
func (s *Service) GetPlanFilePreview(planID string, limit int) ([]models.PlannedLink, error) {
	if limit <= 0 {
		limit = 100
	}
	var links []models.PlannedLink
	if err := s.db.Where("plan_file_id = ?", planID).Limit(limit).Find(&links).Error; err != nil {
		logger.Error("PlanCompare", "-", "查询规划文件预览链路失败: planID=%s limit=%d err=%v", planID, limit, err)
		return nil, err
	}
	return links, nil
}

// ImportPlanCSV 导入固定模板 CSV 规划链路。
func (s *Service) ImportPlanCSV(filePath string) (*models.PlanImportResult, error) {
	start := time.Now()
	filePath = strings.TrimSpace(filePath)
	if filePath == "" {
		logger.Warn("PlanCompare", "-", "导入规划 CSV 失败: filePath 为空")
		return nil, fmt.Errorf("filePath 不能为空")
	}
	if _, err := os.Stat(filePath); err != nil {
		logger.Error("PlanCompare", "-", "规划文件不存在或无法访问: path=%s err=%v", filePath, err)
		return nil, fmt.Errorf("规划文件不存在: %w", err)
	}

	f, err := os.Open(filePath)
	if err != nil {
		logger.Error("PlanCompare", "-", "打开规划 CSV 文件失败: path=%s err=%v", filePath, err)
		return nil, fmt.Errorf("打开CSV失败: %w", err)
	}
	defer func() { _ = f.Close() }()

	reader := csv.NewReader(f)
	reader.LazyQuotes = true
	reader.TrimLeadingSpace = true
	rows, err := reader.ReadAll()
	if err != nil {
		logger.Error("PlanCompare", "-", "解析规划 CSV 行失败: path=%s err=%v", filePath, err)
		return nil, fmt.Errorf("读取CSV行失败: %w", err)
	}

	links, warnings, err := parsePlanRows(rows)
	if err != nil {
		logger.Error("PlanCompare", "-", "解析规划行数据失败: path=%s rows=%d err=%v", filePath, len(rows), err)
		return nil, err
	}
	if len(links) == 0 {
		logger.Warn("PlanCompare", "-", "规划 CSV 未解析到有效链路: path=%s rows=%d warnings=%d", filePath, len(rows), len(warnings))
		return nil, fmt.Errorf("未解析到有效规划链路")
	}

	plan := models.PlanFile{
		FileName:   filepath.Base(filePath),
		FilePath:   filePath,
		TotalLinks: len(links),
		Warnings:   warnings,
		ImportedAt: time.Now(),
	}

	if err := s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Create(&plan).Error; err != nil {
			return err
		}
		planID := strconv.FormatUint(uint64(plan.ID), 10)
		for i := range links {
			links[i].PlanFileID = planID
		}
		if err := tx.Create(&links).Error; err != nil {
			return err
		}
		return nil
	}); err != nil {
		logger.Error("PlanCompare", "-", "保存规划文件事务失败: file=%s links=%d err=%v", plan.FileName, len(links), err)
		return nil, fmt.Errorf("保存规划文件失败: %w", err)
	}

	logger.Info("PlanCompare", "-", "导入规划 CSV 完成: planID=%d file=%s links=%d warnings=%d elapsed=%s", plan.ID, plan.FileName, len(links), len(warnings), time.Since(start))
	return &models.PlanImportResult{
		PlanFileID: strconv.FormatUint(uint64(plan.ID), 10),
		TotalLinks: len(links),
		Warnings:   warnings,
	}, nil
}

// Compare 执行规划与实际拓扑的无向比对（兼容旧版 taskID）。
func (s *Service) Compare(taskID string, planID string) (*models.CompareResult, error) {
	return s.CompareByRunID(taskID, planID)
}

// CompareByRunID 执行规划与实际拓扑的无向比对（使用统一运行时的 runID）。
func (s *Service) CompareByRunID(runID string, planID string) (*models.CompareResult, error) {
	start := time.Now()
	planID = normalizePlanID(planID)
	if strings.TrimSpace(runID) == "" || planID == "" {
		return nil, fmt.Errorf("runID/planID 不能为空")
	}

	var plans []models.PlannedLink
	if err := s.db.Where("plan_file_id = ?", planID).Find(&plans).Error; err != nil {
		logger.Error("PlanCompare", "-", "加载规划链路失败: runID=%s planID=%s err=%v", runID, planID, err)
		return nil, fmt.Errorf("加载规划链路失败: %w", err)
	}
	if len(plans) == 0 {
		logger.Warn("PlanCompare", "-", "规划文件不存在或无链路: runID=%s planID=%s", runID, planID)
		return nil, fmt.Errorf("规划文件 %s 不存在或无链路", planID)
	}

	var edges []taskexec.TaskTopologyEdge
	if err := s.db.Where("task_run_id = ?", runID).Find(&edges).Error; err != nil {
		logger.Error("PlanCompare", "-", "加载实际拓扑失败: runID=%s planID=%s err=%v", runID, planID, err)
		return nil, fmt.Errorf("加载实际拓扑失败: %w", err)
	}

	var devices []taskexec.TaskRunDevice
	if err := s.db.Where("task_run_id = ?", runID).Find(&devices).Error; err != nil {
		logger.Error("PlanCompare", "-", "加载发现设备失败: runID=%s planID=%s err=%v", runID, planID, err)
		return nil, fmt.Errorf("加载发现设备失败: %w", err)
	}
	resolver := newDeviceResolver(devices)

	plannedRefs := make([]planRef, 0, len(plans))
	plannedByPair := make(map[string][]planRef)
	unresolvedCount := 0
	ambiguousCount := 0
	for _, p := range plans {
		ref := buildPlanRef(p, resolver)
		if ref.Unresolved {
			unresolvedCount++
		}
		if ref.Ambiguous {
			ambiguousCount++
		}
		plannedRefs = append(plannedRefs, ref)
		plannedByPair[ref.PairKey] = append(plannedByPair[ref.PairKey], ref)
	}

	actualRefs := make([]edgeRef, 0, len(edges))
	actualByKeyIdx := make(map[string][]int)
	actualByPairIdx := make(map[string][]int)
	skippedEdges := 0
	for _, e := range edges {
		ref, ok := buildEdgeRef(e)
		if !ok {
			skippedEdges++
			continue
		}
		idx := len(actualRefs)
		actualRefs = append(actualRefs, ref)
		actualByKeyIdx[ref.EdgeKey] = append(actualByKeyIdx[ref.EdgeKey], idx)
		actualByPairIdx[ref.PairKey] = append(actualByPairIdx[ref.PairKey], idx)
	}
	if skippedEdges > 0 || unresolvedCount > 0 || ambiguousCount > 0 {
		logger.Warn("PlanCompare", "-", "规划比对存在跳过边或设备映射异常: runID=%s planID=%s skippedEdges=%d unresolvedDevices=%d ambiguousDevices=%d", runID, planID, skippedEdges, unresolvedCount, ambiguousCount)
	}

	reportID := "diff_" + uuid.NewString()
	matched := 0
	usedActual := make([]bool, len(actualRefs))
	matchedPlan := make([]bool, len(plannedRefs))
	var missing []models.DiffItem
	var inconsistent []models.DiffItem
	var unexpected []models.DiffItem

	// 用于追踪同一设备对已消费的边，用于处理多链路场景
	pairConsumedCount := make(map[string]int)

	// 第一趟：先完成全部精确 EdgeKey 匹配，按实际边索引标记已消费
	for i, p := range plannedRefs {
		for _, actualIdx := range actualByKeyIdx[p.EdgeKey] {
			if !usedActual[actualIdx] {
				usedActual[actualIdx] = true
				matchedPlan[i] = true
				matched++
				pairConsumedCount[p.PairKey]++
				break
			}
		}
	}

	// 第二趟：仅对未精确匹配的规划链路做设备对模糊匹配，杜绝同一实际边被双重消费掩盖 missing_link
	for i, p := range plannedRefs {
		if matchedPlan[i] {
			continue
		}

		var matchedRef *edgeRef
		for _, actualIdx := range actualByPairIdx[p.PairKey] {
			if !usedActual[actualIdx] {
				usedActual[actualIdx] = true
				matchedRef = &actualRefs[actualIdx]
				pairConsumedCount[p.PairKey]++
				break
			}
		}

		if matchedRef != nil {
			item := models.DiffItem{
				ReportID:    reportID,
				DiffType:    classifyPairMismatch(p, *matchedRef),
				ADeviceName: p.Raw.ADeviceName,
				AMgmtIP:     p.Raw.AMgmtIP,
				AIf:         p.Raw.AIf,
				BDeviceName: p.Raw.BDeviceName,
				BMgmtIP:     p.Raw.BMgmtIP,
				BIf:         p.Raw.BIf,
				ExpectedIf:  fmt.Sprintf("%s <-> %s", p.NormAIf, p.NormBIf),
				ActualIf:    fmt.Sprintf("%s <-> %s", matchedRef.AIf, matchedRef.BIf),
				Reason:      "设备对存在，但接口或聚合口不一致",
				Evidence:    []string{matchedRef.EdgeID},
			}
			inconsistent = append(inconsistent, item)
			continue
		}

		reason := "未在实际拓扑中找到对应链路"
		diffType := "missing_link"
		if p.Ambiguous || p.Unresolved {
			diffType = "device_mismatch"
			reason = "规划设备未能唯一映射到发现设备"
		}
		missing = append(missing, models.DiffItem{
			ReportID:    reportID,
			DiffType:    diffType,
			ADeviceName: p.Raw.ADeviceName,
			AMgmtIP:     p.Raw.AMgmtIP,
			AIf:         p.Raw.AIf,
			BDeviceName: p.Raw.BDeviceName,
			BMgmtIP:     p.Raw.BMgmtIP,
			BIf:         p.Raw.BIf,
			ExpectedIf:  fmt.Sprintf("%s <-> %s", p.NormAIf, p.NormBIf),
			Reason:      reason,
		})
	}

	for i, a := range actualRefs {
		if usedActual[i] {
			continue
		}

		// 检查是否属于已匹配的设备对（只要规划中有该设备对，多余的链路都标记为额外链路）
		if plannedCount, ok := plannedByPair[a.PairKey]; ok && len(plannedCount) > 0 {
			consumed := pairConsumedCount[a.PairKey]
			diffType := "unexpected_link"
			// [修复] 增强原因描述，明确说明设备对已规划的链路数量和实际额外链路
			reason := fmt.Sprintf("实际拓扑中存在规划未声明的额外链路（设备对已规划%d条链路，已匹配%d条，此为额外链路）", len(plannedCount), consumed)
			if a.Status == "semi_confirmed" {
				diffType = "one_side_only"
				reason = fmt.Sprintf("单向发现链路，设备对已规划%d条链路", len(plannedCount))
			}
			unexpected = append(unexpected, models.DiffItem{
				ReportID:    reportID,
				DiffType:    diffType,
				ADeviceName: a.ADeviceID,
				AIf:         a.AIf,
				BDeviceName: a.BDeviceID,
				BIf:         a.BIf,
				ActualIf:    fmt.Sprintf("%s <-> %s", a.AIf, a.BIf),
				Reason:      reason,
				Evidence:    []string{a.EdgeID},
			})
			continue
		}

		// 完全不匹配的设备对（规划中不存在该设备对）
		diffType := "unexpected_link"
		reason := "实际拓扑中存在规划未声明链路（规划中无此设备对）"
		if a.Status == "semi_confirmed" {
			diffType = "one_side_only"
			reason = "单向发现链路，规划中不存在此设备对"
		}
		unexpected = append(unexpected, models.DiffItem{
			ReportID:    reportID,
			DiffType:    diffType,
			ADeviceName: a.ADeviceID,
			AIf:         a.AIf,
			BDeviceName: a.BDeviceID,
			BIf:         a.BIf,
			ActualIf:    fmt.Sprintf("%s <-> %s", a.AIf, a.BIf),
			Reason:      reason,
			Evidence:    []string{a.EdgeID},
		})
	}

	items := make([]models.DiffItem, 0, len(missing)+len(unexpected)+len(inconsistent))
	items = append(items, missing...)
	items = append(items, unexpected...)
	items = append(items, inconsistent...)

	report := models.DiffReport{
		ID:                reportID,
		TaskID:            runID,
		PlanFileID:        planID,
		TotalPlanned:      len(plannedRefs),
		TotalActual:       len(actualRefs),
		Matched:           matched,
		MissingLinks:      len(missing),
		UnexpectedLinks:   len(unexpected),
		InconsistentItems: len(inconsistent),
	}

	if err := s.db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("id = ?", reportID).Delete(&models.DiffReport{}).Error; err != nil {
			return err
		}
		if err := tx.Where("report_id = ?", reportID).Delete(&models.DiffItem{}).Error; err != nil {
			return err
		}
		if err := tx.Create(&report).Error; err != nil {
			return err
		}
		for i := range items {
			if err := tx.Create(&items[i]).Error; err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		logger.Error("PlanCompare", "-", "保存规划比对结果事务失败: runID=%s planID=%s reportID=%s err=%v", runID, planID, reportID, err)
		return nil, fmt.Errorf("保存比对结果失败: %w", err)
	}

	logger.Info("PlanCompare", "-", "规划比对完成: runID=%s planID=%s reportID=%s planned=%d actual=%d matched=%d missing=%d unexpected=%d inconsistent=%d elapsed=%s",
		runID, planID, reportID, len(plannedRefs), len(actualRefs), matched, len(missing), len(unexpected), len(inconsistent), time.Since(start))

	return &models.CompareResult{
		ReportID:          reportID,
		TotalPlanned:      len(plannedRefs),
		TotalActual:       len(actualRefs),
		Matched:           matched,
		MissingLinks:      missing,
		UnexpectedLinks:   unexpected,
		InconsistentItems: inconsistent,
	}, nil
}

// GetDiffReport 获取差异报告摘要。
func (s *Service) GetDiffReport(reportID string) (*models.DiffReportView, error) {
	var report models.DiffReport
	if err := s.db.Where("id = ?", reportID).First(&report).Error; err != nil {
		logger.Error("PlanCompare", "-", "查询差异报告摘要失败: reportID=%s err=%v", reportID, err)
		return nil, err
	}

	view := &models.DiffReportView{
		ID:                report.ID,
		TaskID:            report.TaskID,
		PlanFileID:        report.PlanFileID,
		TotalPlanned:      report.TotalPlanned,
		TotalActual:       report.TotalActual,
		Matched:           report.Matched,
		MissingLinks:      report.MissingLinks,
		UnexpectedLinks:   report.UnexpectedLinks,
		InconsistentItems: report.InconsistentItems,
		CreatedAt:         report.CreatedAt,
	}

	if planID, err := strconv.ParseUint(report.PlanFileID, 10, 64); err == nil {
		var plan models.PlanFile
		if err := s.db.Where("id = ?", uint(planID)).First(&plan).Error; err == nil {
			view.PlanFileName = plan.FileName
		} else if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("PlanCompare", "-", "差异报告关联的规划文件未找到: reportID=%s planID=%d err=%v", reportID, planID, err)
		}
	}
	return view, nil
}

// GetCompareResult 获取报告完整明细。
func (s *Service) GetCompareResult(reportID string) (*models.CompareResult, error) {
	var report models.DiffReport
	if err := s.db.Where("id = ?", reportID).First(&report).Error; err != nil {
		logger.Error("PlanCompare", "-", "查询差异报告失败: reportID=%s err=%v", reportID, err)
		return nil, err
	}
	var items []models.DiffItem
	if err := s.db.Where("report_id = ?", reportID).Find(&items).Error; err != nil {
		logger.Error("PlanCompare", "-", "查询差异报告明细失败: reportID=%s err=%v", reportID, err)
		return nil, err
	}

	result := &models.CompareResult{
		ReportID:     report.ID,
		TotalPlanned: report.TotalPlanned,
		TotalActual:  report.TotalActual,
		Matched:      report.Matched,
	}
	for _, item := range items {
		switch item.DiffType {
		case "missing_link", "device_mismatch":
			result.MissingLinks = append(result.MissingLinks, item)
		case "unexpected_link", "one_side_only":
			result.UnexpectedLinks = append(result.UnexpectedLinks, item)
		default:
			result.InconsistentItems = append(result.InconsistentItems, item)
		}
	}
	return result, nil
}

// ExportDiffReport 导出差异报告（json/csv/excel/html）。
func (s *Service) ExportDiffReport(reportID string, format string, targetPath string) (string, error) {
	result, err := s.GetCompareResult(reportID)
	if err != nil {
		return "", err
	}
	format = strings.ToLower(strings.TrimSpace(format))
	if format == "" {
		format = "json"
	}
	if targetPath == "" {
		ext := "." + format
		targetPath = filepath.Join(os.TempDir(), fmt.Sprintf("diff_report_%s%s", reportID, ext))
	}
	if err := os.MkdirAll(filepath.Dir(targetPath), 0755); err != nil {
		logger.Error("PlanCompare", "-", "创建差异报告导出目录失败: reportID=%s path=%s err=%v", reportID, targetPath, err)
		return "", err
	}

	switch format {
	case "json":
		outputPath := targetPath
		data, err := json.MarshalIndent(result, "", "  ")
		if err != nil {
			logger.Error("PlanCompare", "-", "序列化差异报告 JSON 失败: reportID=%s err=%v", reportID, err)
			return "", err
		}
		if err := os.WriteFile(outputPath, data, 0644); err != nil {
			logger.Error("PlanCompare", "-", "写入差异报告 JSON 文件失败: reportID=%s path=%s err=%v", reportID, outputPath, err)
			return "", err
		}
		logger.Info("PlanCompare", "-", "导出差异报告完成: reportID=%s format=json path=%s bytes=%d", reportID, outputPath, len(data))
		return outputPath, nil
	case "csv":
		if targetPath == "" {
			return "", fmt.Errorf("targetPath 不能为空")
		}
		outputPath := targetPath
		file, err := os.Create(outputPath)
		if err != nil {
			logger.Error("PlanCompare", "-", "创建差异报告 CSV 文件失败: reportID=%s path=%s err=%v", reportID, outputPath, err)
			return "", err
		}
		defer func() { _ = file.Close() }()

		// 写入 UTF-8 BOM，防止 Excel 等软件打开时中文乱码
		if _, err := file.Write([]byte{0xEF, 0xBB, 0xBF}); err != nil {
			logger.Error("PlanCompare", "-", "写入差异报告 CSV BOM 失败: reportID=%s path=%s err=%v", reportID, outputPath, err)
			return "", err
		}

		w := csv.NewWriter(file)
		if err := w.Write([]string{"差异类型", "源设备IP", "源接口", "目的设备IP", "目的接口", "预期接口", "实际接口", "原因说明"}); err != nil {
			logger.Error("PlanCompare", "-", "写入差异报告 CSV 表头失败: reportID=%s path=%s err=%v", reportID, outputPath, err)
			return "", err
		}
		if err := writeItemsCSV(w, result.MissingLinks); err != nil {
			logger.Error("PlanCompare", "-", "写入差异报告 CSV 缺失链路行失败: reportID=%s path=%s err=%v", reportID, outputPath, err)
			return "", err
		}
		if err := writeItemsCSV(w, result.UnexpectedLinks); err != nil {
			logger.Error("PlanCompare", "-", "写入差异报告 CSV 额外链路行失败: reportID=%s path=%s err=%v", reportID, outputPath, err)
			return "", err
		}
		if err := writeItemsCSV(w, result.InconsistentItems); err != nil {
			logger.Error("PlanCompare", "-", "写入差异报告 CSV 不一致链路行失败: reportID=%s path=%s err=%v", reportID, outputPath, err)
			return "", err
		}
		w.Flush()
		if err := w.Error(); err != nil {
			logger.Error("PlanCompare", "-", "刷新差异报告 CSV 缓冲区失败: reportID=%s path=%s err=%v", reportID, outputPath, err)
			return "", err
		}
		totalRows := len(result.MissingLinks) + len(result.UnexpectedLinks) + len(result.InconsistentItems)
		logger.Info("PlanCompare", "-", "导出差异报告完成: reportID=%s format=csv path=%s rows=%d", reportID, outputPath, totalRows)
		return outputPath, nil
	case "html", "htm":
		return s.exportDiffReportHTML(reportID, result, targetPath)
	default:
		logger.Warn("PlanCompare", "-", "不支持的差异报告导出格式: reportID=%s format=%q", reportID, format)
		return "", fmt.Errorf("不支持的导出格式: %s", format)
	}
}

func formatIPForExport(ip, name string) string {
	val := ip
	if val == "" {
		val = name
	}
	val = strings.TrimRight(val, " .")

	if idx := strings.Index(val, ":"); idx > 0 {
		prefix := val[:idx]
		isAlpha := true
		for i := 0; i < len(prefix); i++ {
			c := prefix[i]
			if (c < 'a' || c > 'z') && (c < 'A' || c > 'Z') {
				isAlpha = false
				break
			}
		}
		if isAlpha {
			val = val[idx+1:]
		}
	}
	return val
}

// sanitizeCSVCell 中和电子表格公式注入（=, +, -, @ 及前导 Tab/CR）
func sanitizeCSVCell(v string) string {
	if v == "" {
		return v
	}
	if v[0] == '\t' || v[0] == '\r' {
		return "'" + v
	}
	trimmed := strings.TrimLeft(v, " \t\r\n")
	if trimmed == "" {
		return v
	}
	switch trimmed[0] {
	case '=', '+', '-', '@':
		return "'" + v
	default:
		return v
	}
}

func writeItemsCSV(w *csv.Writer, items []models.DiffItem) error {
	for _, item := range items {
		if err := w.Write([]string{
			sanitizeCSVCell(item.DiffType),
			sanitizeCSVCell(formatIPForExport(item.AMgmtIP, item.ADeviceName)),
			sanitizeCSVCell(item.AIf),
			sanitizeCSVCell(formatIPForExport(item.BMgmtIP, item.BDeviceName)),
			sanitizeCSVCell(item.BIf),
			sanitizeCSVCell(item.ExpectedIf),
			sanitizeCSVCell(item.ActualIf),
			sanitizeCSVCell(item.Reason),
		}); err != nil {
			return err
		}
	}
	return nil
}

func collectDiffItems(result *models.CompareResult) []models.DiffItem {
	items := make([]models.DiffItem, 0, len(result.MissingLinks)+len(result.UnexpectedLinks)+len(result.InconsistentItems))
	items = append(items, result.MissingLinks...)
	items = append(items, result.UnexpectedLinks...)
	items = append(items, result.InconsistentItems...)
	return items
}

func (s *Service) exportDiffReportHTML(reportID string, result *models.CompareResult, targetPath string) (string, error) {
	outputPath := targetPath
	items := collectDiffItems(result)

	var b strings.Builder
	b.WriteString("<!doctype html><html><head><meta charset=\"utf-8\"><title>Diff Report</title>")
	b.WriteString("<style>body{font-family:Segoe UI,Arial,sans-serif;padding:24px;background:#f6f8fa;color:#24292f}table{border-collapse:collapse;width:100%;background:#fff}th,td{border:1px solid #d0d7de;padding:8px 10px;font-size:12px;text-align:left}th{background:#f3f4f6}.card{background:#fff;border:1px solid #d0d7de;border-radius:8px;padding:12px;margin-bottom:16px}</style>")
	b.WriteString("</head><body>")
	b.WriteString("<h2>规划比对差异报告</h2>")
	b.WriteString("<div class=\"card\">")
	b.WriteString(fmt.Sprintf("<div><strong>报告 ID:</strong> %s</div>", html.EscapeString(result.ReportID)))
	b.WriteString(fmt.Sprintf("<div><strong>规划链路数:</strong> %d</div>", result.TotalPlanned))
	b.WriteString(fmt.Sprintf("<div><strong>实际链路数:</strong> %d</div>", result.TotalActual))
	b.WriteString(fmt.Sprintf("<div><strong>完全匹配:</strong> %d</div>", result.Matched))
	b.WriteString(fmt.Sprintf("<div><strong>缺失链路:</strong> %d | <strong>额外链路:</strong> %d | <strong>不一致:</strong> %d</div>", len(result.MissingLinks), len(result.UnexpectedLinks), len(result.InconsistentItems)))
	b.WriteString("</div>")
	b.WriteString("<table><thead><tr><th>差异类型</th><th>源设备IP</th><th>源接口</th><th>目的设备IP</th><th>目的接口</th><th>预期接口</th><th>实际接口</th><th>原因说明</th></tr></thead><tbody>")

	for _, item := range items {
		b.WriteString("<tr>")
		b.WriteString("<td>" + html.EscapeString(item.DiffType) + "</td>")
		b.WriteString("<td>" + html.EscapeString(formatIPForExport(item.AMgmtIP, item.ADeviceName)) + "</td>")
		b.WriteString("<td>" + html.EscapeString(item.AIf) + "</td>")
		b.WriteString("<td>" + html.EscapeString(formatIPForExport(item.BMgmtIP, item.BDeviceName)) + "</td>")
		b.WriteString("<td>" + html.EscapeString(item.BIf) + "</td>")
		b.WriteString("<td>" + html.EscapeString(item.ExpectedIf) + "</td>")
		b.WriteString("<td>" + html.EscapeString(item.ActualIf) + "</td>")
		b.WriteString("<td>" + html.EscapeString(item.Reason) + "</td>")
		b.WriteString("</tr>")
	}

	b.WriteString("</tbody></table></body></html>")

	if err := os.WriteFile(outputPath, []byte(b.String()), 0644); err != nil {
		logger.Error("PlanCompare", "-", "写入差异报告 HTML 文件失败: reportID=%s path=%s err=%v", reportID, outputPath, err)
		return "", err
	}
	logger.Info("PlanCompare", "-", "导出差异报告完成: reportID=%s format=html path=%s rows=%d bytes=%d", reportID, outputPath, len(items), b.Len())
	return outputPath, nil
}

func normalizePlanID(planID string) string {
	trimmed := strings.TrimSpace(planID)
	if trimmed == "" {
		return ""
	}
	if n, err := strconv.ParseUint(trimmed, 10, 64); err == nil {
		return strconv.FormatUint(n, 10)
	}
	return trimmed
}

type planColumnIndex struct {
	aName int
	aIP   int
	aIf   int
	bName int
	bIP   int
	bIf   int
	typ   int
	note  int
}

func parsePlanRows(rows [][]string) ([]models.PlannedLink, []string, error) {
	if len(rows) == 0 {
		return nil, nil, fmt.Errorf("CSV 为空")
	}

	// 移除可能存在的 UTF-8 BOM 头，防止第一个表头解析失败
	if len(rows[0]) > 0 {
		rows[0][0] = strings.TrimPrefix(rows[0][0], "\xef\xbb\xbf")
	}

	indices, hasHeader := detectPlanHeader(rows[0])
	startRow := 0
	if hasHeader {
		startRow = 1
	} else {
		logger.Warn("PlanCompare", "-", "规划 CSV 未识别到有效表头，已回退默认列映射 0..7")
		indices = planColumnIndex{
			aName: 0, aIP: 1, aIf: 2,
			bName: 3, bIP: 4, bIf: 5,
			typ: 6, note: 7,
		}
	}

	links := make([]models.PlannedLink, 0, len(rows))
	warnings := make([]string, 0, 8)
	seen := make(map[string]struct{})
	for i := startRow; i < len(rows); i++ {
		row := rows[i]
		aName := at(row, indices.aName)
		aIP := at(row, indices.aIP)
		aIf := at(row, indices.aIf)
		bName := at(row, indices.bName)
		bIP := at(row, indices.bIP)
		bIf := at(row, indices.bIf)
		linkType := strings.ToLower(strings.TrimSpace(at(row, indices.typ)))
		remark := at(row, indices.note)

		if isRowEmpty(aName, aIP, aIf, bName, bIP, bIf) {
			continue
		}
		if aIf == "" || bIf == "" {
			warnings = append(warnings, fmt.Sprintf("第 %d 行接口为空，已跳过", i+1))
			continue
		}
		if aIP != "" && net.ParseIP(aIP) == nil {
			warnings = append(warnings, fmt.Sprintf("第 %d 行本端管理IP格式无效: %s", i+1, aIP))
		}
		if bIP != "" && net.ParseIP(bIP) == nil {
			warnings = append(warnings, fmt.Sprintf("第 %d 行对端管理IP格式无效: %s", i+1, bIP))
		}

		normAIf := normalize.NormalizeInterfaceName(aIf)
		normBIf := normalize.NormalizeInterfaceName(bIf)
		if normAIf == "" || normBIf == "" {
			warnings = append(warnings, fmt.Sprintf("第 %d 行接口标准化失败，已跳过", i+1))
			continue
		}
		edgeKey := makeUndirectedEndpointKey(normalizeEndpointID(aIP, aName), normAIf, normalizeEndpointID(bIP, bName), normBIf)
		if _, ok := seen[edgeKey]; ok {
			warnings = append(warnings, fmt.Sprintf("第 %d 行与已存在链路重复，已去重", i+1))
			continue
		}
		seen[edgeKey] = struct{}{}

		links = append(links, models.PlannedLink{
			ADeviceName: strings.TrimSpace(aName),
			AMgmtIP:     strings.TrimSpace(aIP),
			AIf:         strings.TrimSpace(aIf),
			BDeviceName: strings.TrimSpace(bName),
			BMgmtIP:     strings.TrimSpace(bIP),
			BIf:         strings.TrimSpace(bIf),
			LinkType:    linkType,
			Remark:      strings.TrimSpace(remark),
			NormAIf:     normAIf,
			NormBIf:     normBIf,
			EdgeKey:     edgeKey,
		})
	}
	return links, warnings, nil
}

func detectPlanHeader(header []string) (planColumnIndex, bool) {
	idx := map[string]int{}
	for i, c := range header {
		key := normalizeHeader(c)
		if key != "" {
			idx[key] = i
		}
	}

	find := func(keys ...string) int {
		for _, k := range keys {
			if v, ok := idx[k]; ok {
				return v
			}
		}
		return -1
	}

	result := planColumnIndex{
		aName: find("本端设备名", "本端设备", "a设备", "a设备名", "源设备名称"),
		aIP:   find("本端管理ip", "本端ip", "a管理ip", "源设备ip"),
		aIf:   find("本端接口", "a接口", "源接口"),
		bName: find("对端设备名", "对端设备", "b设备", "b设备名", "目标设备名称"),
		bIP:   find("对端管理ip", "对端ip", "b管理ip", "目标设备ip"),
		bIf:   find("对端接口", "b接口", "目标接口"),
		typ:   find("链路类型", "类型"),
		note:  find("备注"),
	}

	if result.aIf < 0 || result.bIf < 0 {
		return planColumnIndex{}, false
	}
	if (result.aName < 0 && result.aIP < 0) || (result.bName < 0 && result.bIP < 0) {
		return planColumnIndex{}, false
	}

	return result, true
}

func normalizeHeader(v string) string {
	v = strings.TrimSpace(strings.ToLower(v))
	replacer := strings.NewReplacer(" ", "", "_", "", "-", "", "：", "", ":", "")
	return replacer.Replace(v)
}

func at(row []string, idx int) string {
	if idx < 0 || idx >= len(row) {
		return ""
	}
	return strings.TrimSpace(row[idx])
}

func isRowEmpty(values ...string) bool {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return false
		}
	}
	return true
}

type deviceResolver struct {
	byMgmtIP map[string]taskexec.TaskRunDevice
	byName   map[string][]taskexec.TaskRunDevice
}

func newDeviceResolver(devices []taskexec.TaskRunDevice) *deviceResolver {
	r := &deviceResolver{
		byMgmtIP: make(map[string]taskexec.TaskRunDevice),
		byName:   make(map[string][]taskexec.TaskRunDevice),
	}
	for _, d := range devices {
		if ip := strings.TrimSpace(chooseNonEmpty(d.MgmtIP, d.DeviceIP)); ip != "" {
			r.byMgmtIP[ip] = d
		}
		name := normalize.NormalizeDeviceName(chooseNonEmpty(d.DisplayName, d.NormalizedName, d.Hostname))
		if name != "" {
			r.byName[name] = append(r.byName[name], d)
		}
	}
	return r
}

func (r *deviceResolver) resolve(name, mgmtIP string) (deviceID string, unresolved bool, ambiguous bool) {
	if ip := strings.TrimSpace(mgmtIP); ip != "" {
		if d, ok := r.byMgmtIP[ip]; ok {
			return d.DeviceIP, false, false
		}
	}
	normName := normalize.NormalizeDeviceName(name)
	candidates := r.byName[normName]
	if len(candidates) == 1 {
		return candidates[0].DeviceIP, false, false
	}
	if len(candidates) > 1 {
		return candidates[0].DeviceIP, false, true
	}
	return normalizeEndpointID(mgmtIP, name), true, false
}

type planRef struct {
	Raw        models.PlannedLink
	ADeviceID  string
	BDeviceID  string
	NormAIf    string
	NormBIf    string
	EdgeKey    string
	PairKey    string
	Unresolved bool
	Ambiguous  bool
}

func buildPlanRef(link models.PlannedLink, resolver *deviceResolver) planRef {
	aDeviceID, aUnresolved, aAmbiguous := resolver.resolve(link.ADeviceName, link.AMgmtIP)
	bDeviceID, bUnresolved, bAmbiguous := resolver.resolve(link.BDeviceName, link.BMgmtIP)
	normAIf := chooseNonEmpty(link.NormAIf, normalize.NormalizeInterfaceName(link.AIf))
	normBIf := chooseNonEmpty(link.NormBIf, normalize.NormalizeInterfaceName(link.BIf))

	return planRef{
		Raw:        link,
		ADeviceID:  aDeviceID,
		BDeviceID:  bDeviceID,
		NormAIf:    normAIf,
		NormBIf:    normBIf,
		EdgeKey:    makeUndirectedEndpointKey(aDeviceID, normAIf, bDeviceID, normBIf),
		PairKey:    makeUndirectedPairKey(aDeviceID, bDeviceID),
		Unresolved: aUnresolved || bUnresolved,
		Ambiguous:  aAmbiguous || bAmbiguous,
	}
}

type edgeRef struct {
	EdgeID    string
	ADeviceID string
	AIf       string
	BDeviceID string
	BIf       string
	EdgeKey   string
	PairKey   string
	LinkType  string
	Status    string
}

func buildEdgeRef(edge taskexec.TaskTopologyEdge) (edgeRef, bool) {
	if strings.TrimSpace(edge.BDeviceID) == "" {
		return edgeRef{}, false
	}
	aIf := normalize.NormalizeInterfaceName(chooseNonEmpty(edge.LogicalAIf, edge.AIf))
	bIf := normalize.NormalizeInterfaceName(chooseNonEmpty(edge.LogicalBIf, edge.BIf))
	if aIf == "" || bIf == "" {
		return edgeRef{}, false
	}
	return edgeRef{
		EdgeID:    edge.ID,
		ADeviceID: edge.ADeviceID,
		AIf:       aIf,
		BDeviceID: edge.BDeviceID,
		BIf:       bIf,
		EdgeKey:   makeUndirectedEndpointKey(edge.ADeviceID, aIf, edge.BDeviceID, bIf),
		PairKey:   makeUndirectedPairKey(edge.ADeviceID, edge.BDeviceID),
		LinkType:  edge.EdgeType,
		Status:    edge.Status,
	}, true
}

func classifyPairMismatch(plan planRef, actual edgeRef) string {
	lowerType := strings.ToLower(plan.Raw.LinkType)
	if strings.Contains(lowerType, "agg") || strings.Contains(lowerType, "trunk") || strings.Contains(actual.LinkType, "aggregate") {
		return "aggregation_mismatch"
	}
	return "interface_mismatch"
}

func normalizeEndpointID(mgmtIP, name string) string {
	if ip := strings.TrimSpace(mgmtIP); ip != "" {
		return ip
	}
	n := normalize.NormalizeDeviceName(name)
	if n != "" {
		return "name:" + n
	}
	return "unknown"
}

func makeUndirectedEndpointKey(aDevice, aIf, bDevice, bIf string) string {
	clean := func(s string) string {
		return strings.ReplaceAll(strings.ToLower(strings.TrimSpace(s)), " ", "")
	}
	left := clean(aDevice) + ":" + clean(aIf)
	right := clean(bDevice) + ":" + clean(bIf)
	keys := []string{left, right}
	sort.Strings(keys)
	return keys[0] + "<->" + keys[1]
}

func makeUndirectedPairKey(aDevice, bDevice string) string {
	keys := []string{strings.TrimSpace(aDevice), strings.TrimSpace(bDevice)}
	sort.Strings(keys)
	return keys[0] + "<->" + keys[1]
}

func chooseNonEmpty(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return strings.TrimSpace(v)
		}
	}
	return ""
}
