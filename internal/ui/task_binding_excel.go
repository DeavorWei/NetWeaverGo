package ui

import (
	"bytes"
	"encoding/csv"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"unicode/utf8"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/xuri/excelize/v2"
	"golang.org/x/text/encoding/simplifiedchinese"
)

const (
	bindingSpreadsheetMaxFileSize       = 20 << 20
	bindingSpreadsheetUnzipSizeLimit    = 64 << 20
	bindingSpreadsheetUnzipXMLSizeLimit = 16 << 20
	bindingExcelTemplateSheetName       = "子任务导入模板"
)

// BindingSpreadsheetColumn 描述导入表格中单列（一台设备）的解析结果。
type BindingSpreadsheetColumn struct {
	ColumnIndex         int      `json:"columnIndex"`
	ColumnLetter        string   `json:"columnLetter"`
	RawHeader           string   `json:"rawHeader"`
	IP                  string   `json:"ip"`
	DeviceID            uint     `json:"deviceId"`
	DeviceFound         bool     `json:"deviceFound"`
	InvalidIP           bool     `json:"invalidIp"`
	Commands            []string `json:"commands"`
	EmptyCommands       bool     `json:"emptyCommands"`
	DuplicateInSheet    bool     `json:"duplicateInSheet"`
	DuplicateColLetters []string `json:"duplicateColLetters"`
}

// BindingSpreadsheetIssue 描述导入表格中阻止导入或需要提示的问题。
type BindingSpreadsheetIssue struct {
	ColumnLetter string `json:"columnLetter"`
	RawHeader    string `json:"rawHeader"`
	Reason       string `json:"reason"` // "invalid_ip" | "unregistered_ip" | "empty_commands"
	Message      string `json:"message"`
}

// BindingSpreadsheetSheet 描述单个工作表的导入解析结果。
type BindingSpreadsheetSheet struct {
	SheetName           string                     `json:"sheetName"`
	Columns             []BindingSpreadsheetColumn `json:"columns"`
	BlockingIssues      []BindingSpreadsheetIssue  `json:"blockingIssues"`
	EmptyCommandIssues  []BindingSpreadsheetIssue  `json:"emptyCommandIssues"`
	DuplicateIPsInSheet []string                   `json:"duplicateIpsInSheet"`
	TotalColumns        int                        `json:"totalColumns"`
	ImportableColumns   int                        `json:"importableColumns"`
	TotalCommands       int                        `json:"totalCommands"`
	CanImport           bool                       `json:"canImport"`
}

// BindingSpreadsheetParseResult 描述整个导入文件的解析结果。
type BindingSpreadsheetParseResult struct {
	FilePath string                    `json:"filePath"`
	FileName string                    `json:"fileName"`
	FileType string                    `json:"fileType"` // "xlsx" | "csv"
	Sheets   []BindingSpreadsheetSheet `json:"sheets"`
}

// ParseBindingSpreadsheet 解析模式 B 子任务的 Excel/CSV 导入文件，并对照设备资产逐列校验。
func (s *TaskGroupService) ParseBindingSpreadsheet(filePath string) (*BindingSpreadsheetParseResult, error) {
	absPath, resolvedPath, fileType, err := validateBindingImportPath(filePath)
	if err != nil {
		logger.Warn("TaskGroupService", "-", "解析子任务绑定表格路径校验被拒绝: err=%v", err)
		return nil, err
	}
	if s == nil || s.repo == nil {
		logger.Error("TaskGroupService", "-", "解析子任务绑定表格失败：设备仓库未初始化")
		return nil, errors.New("设备仓库未初始化，无法校验设备资产")
	}

	assets, err := s.repo.FindAll()
	if err != nil {
		logger.Error("TaskGroupService", "-", "解析子任务绑定表格加载设备资产失败: %v", err)
		return nil, fmt.Errorf("加载设备资产失败: %w", err)
	}
	deviceByIP := buildBindingDeviceIPIndex(assets)

	result := &BindingSpreadsheetParseResult{
		FilePath: absPath,
		FileName: filepath.Base(absPath),
		FileType: fileType,
		Sheets:   make([]BindingSpreadsheetSheet, 0),
	}

	if fileType == "xlsx" {
		sheets, parseErr := parseBindingXLSX(resolvedPath, deviceByIP)
		if parseErr != nil {
			logger.Error("TaskGroupService", "-", "解析子任务绑定 Excel 失败: file=%s, err=%v", result.FileName, parseErr)
			return nil, parseErr
		}
		result.Sheets = sheets
		logger.Info("TaskGroupService", "-", "解析子任务绑定表格完成: file=%s, type=xlsx, sheets=%d", result.FileName, len(sheets))
		return result, nil
	}

	rows, err := readBindingCSV(resolvedPath)
	if err != nil {
		logger.Error("TaskGroupService", "-", "解析子任务绑定 CSV 失败: file=%s, err=%v", result.FileName, err)
		return nil, err
	}
	result.Sheets = append(result.Sheets, parseBindingSpreadsheetRows("CSV", rows, deviceByIP))
	logger.Info("TaskGroupService", "-", "解析子任务绑定表格完成: file=%s, type=csv, rows=%d", result.FileName, len(rows))
	return result, nil
}

// ExportBindingExcelTemplate 导出模式 B 子任务导入示例模板（.xlsx）。
func (s *TaskGroupService) ExportBindingExcelTemplate(targetPath string) (string, error) {
	absPath, err := prepareBindingExportPath(targetPath)
	if err != nil {
		logger.Warn("TaskGroupService", "-", "导出子任务绑定模板路径校验被拒绝: err=%v", err)
		return "", err
	}

	f := excelize.NewFile()
	defer func() { _ = f.Close() }()

	sheetIndex, err := f.NewSheet(bindingExcelTemplateSheetName)
	if err != nil {
		return "", fmt.Errorf("创建模板工作表失败: %w", err)
	}
	if defaultSheet := f.GetSheetName(0); defaultSheet != "" && defaultSheet != bindingExcelTemplateSheetName {
		if err := f.DeleteSheet(defaultSheet); err != nil {
			return "", fmt.Errorf("清理模板默认工作表失败: %w", err)
		}
		// 删除默认工作表后仅剩模板工作表，索引归一为 0。
		sheetIndex = 0
	}
	f.SetActiveSheet(sheetIndex)

	headerStyleID, err := f.NewStyle(&excelize.Style{
		Font:      &excelize.Font{Bold: true, Color: "1F4E79"},
		Fill:      excelize.Fill{Type: "pattern", Pattern: 1, Color: []string{"#DDEBF7"}},
		Alignment: &excelize.Alignment{Horizontal: "center", Vertical: "center"},
	})
	if err != nil {
		return "", fmt.Errorf("创建模板表头样式失败: %w", err)
	}
	if err := f.SetColWidth(bindingExcelTemplateSheetName, "A", "C", 28); err != nil {
		return "", fmt.Errorf("设置模板列宽失败: %w", err)
	}

	headers := []string{"192.168.1.1", "192.168.1.2", "192.168.1.3"}
	for index, header := range headers {
		cellName, cellErr := excelize.CoordinatesToCellName(index+1, 1)
		if cellErr != nil {
			return "", fmt.Errorf("生成模板表头单元格失败: %w", cellErr)
		}
		if err := f.SetCellValue(bindingExcelTemplateSheetName, cellName, header); err != nil {
			return "", fmt.Errorf("写入模板表头失败: %w", err)
		}
	}
	if err := f.SetCellStyle(bindingExcelTemplateSheetName, "A1", "C1", headerStyleID); err != nil {
		return "", fmt.Errorf("设置模板表头样式失败: %w", err)
	}

	sampleCommands := [][]string{
		{"display version", "display clock"},
		{"display version", "display interface brief", "display ip routing-table"},
		{"display version", "display device", "display environment", "display current-configuration"},
	}
	for columnIndex, commands := range sampleCommands {
		for offset, command := range commands {
			cellName, cellErr := excelize.CoordinatesToCellName(columnIndex+1, offset+2)
			if cellErr != nil {
				return "", fmt.Errorf("生成模板示例单元格失败: %w", cellErr)
			}
			if err := f.SetCellValue(bindingExcelTemplateSheetName, cellName, command); err != nil {
				return "", fmt.Errorf("写入模板示例命令失败: %w", err)
			}
		}
	}

	if err := f.SaveAs(absPath); err != nil {
		logger.Error("TaskGroupService", "-", "保存子任务绑定 Excel 模板失败: file=%s, err=%v", filepath.Base(absPath), err)
		return "", fmt.Errorf("保存 Excel 模板失败: %w", err)
	}
	logger.Info("TaskGroupService", "-", "导出子任务绑定 Excel 模板成功: file=%s", filepath.Base(absPath))
	return absPath, nil
}

// validateBindingImportPath 校验导入路径并返回原始绝对路径、解析后的真实路径与文件类型。
func validateBindingImportPath(filePath string) (string, string, string, error) {
	trimmed := strings.TrimSpace(filePath)
	if err := validateBindingPathForm(trimmed); err != nil {
		return "", "", "", err
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", "", "", fmt.Errorf("解析文件路径失败: %w", err)
	}
	if err := validateBindingPathForm(abs); err != nil {
		return "", "", "", err
	}
	ext := strings.ToLower(filepath.Ext(abs))
	if ext != ".xlsx" && ext != ".csv" {
		return "", "", "", fmt.Errorf("仅支持导入 .xlsx 或 .csv 文件，当前文件类型为 %s", describeBindingExtension(abs))
	}

	resolved := abs
	if target, evalErr := filepath.EvalSymlinks(abs); evalErr == nil {
		if err := validateBindingPathForm(target); err != nil {
			return "", "", "", err
		}
		targetExt := strings.ToLower(filepath.Ext(target))
		if targetExt != ".xlsx" && targetExt != ".csv" {
			return "", "", "", fmt.Errorf("仅支持导入 .xlsx 或 .csv 文件，当前文件类型为 %s", describeBindingExtension(target))
		}
		resolved = target
	}

	info, err := os.Stat(resolved)
	if err != nil {
		return "", "", "", fmt.Errorf("文件不可访问: %w", err)
	}
	if info.IsDir() || !info.Mode().IsRegular() {
		return "", "", "", errors.New("仅支持导入常规文件")
	}
	if info.Size() > bindingSpreadsheetMaxFileSize {
		return "", "", "", fmt.Errorf("文件大小超过 %dMB 上限", bindingSpreadsheetMaxFileSize>>20)
	}
	return abs, resolved, strings.TrimPrefix(ext, "."), nil
}

// prepareBindingExportPath 校验导出目标路径，规范化 .xlsx 后缀并确保父目录存在。
func prepareBindingExportPath(targetPath string) (string, error) {
	trimmed := strings.TrimSpace(targetPath)
	if err := validateBindingPathForm(trimmed); err != nil {
		return "", err
	}
	abs, err := filepath.Abs(trimmed)
	if err != nil {
		return "", fmt.Errorf("解析目标路径失败: %w", err)
	}
	if err := validateBindingPathForm(abs); err != nil {
		return "", err
	}
	if !strings.EqualFold(filepath.Ext(abs), ".xlsx") {
		abs += ".xlsx"
	}
	if err := validateBindingPathForm(abs); err != nil {
		return "", err
	}
	parent := filepath.Dir(abs)
	if resolvedParent, evalErr := filepath.EvalSymlinks(parent); evalErr == nil {
		if err := validateBindingPathForm(resolvedParent); err != nil {
			return "", err
		}
	}
	if err := os.MkdirAll(parent, 0o755); err != nil {
		return "", fmt.Errorf("创建模板目录失败: %w", err)
	}
	return abs, nil
}

// validateBindingPathForm 校验路径字符串形态：空、控制字符、UNC、Windows 引号与 ADS 冒号。
func validateBindingPathForm(p string) error {
	if strings.TrimSpace(p) == "" {
		return errors.New("文件路径不能为空")
	}
	for _, r := range p {
		if r < 0x20 || r == 0x7f {
			return errors.New("文件路径包含非法控制字符")
		}
	}
	if isUNCPathString(p) {
		return errors.New("不允许使用 UNC 网络路径")
	}
	if runtime.GOOS == "windows" {
		if strings.Contains(p, "\"") {
			return errors.New("文件路径包含非法引号字符")
		}
		// 拒绝 NTFS 备用数据流（如 C:\\dir\\book.xlsx:evil）。
		if len(p) > 2 && strings.Contains(p[2:], ":") {
			return errors.New("不允许使用备用数据流路径")
		}
	}
	return nil
}

func describeBindingExtension(p string) string {
	base := strings.TrimRight(filepath.Base(p), ". ")
	if ext := strings.ToLower(filepath.Ext(base)); ext != "" {
		return ext
	}
	return "(无扩展名)"
}

func buildBindingDeviceIPIndex(assets []models.DeviceAsset) map[string]models.DeviceAsset {
	index := make(map[string]models.DeviceAsset, len(assets)*2)
	for _, asset := range assets {
		trimmed := strings.TrimSpace(asset.IP)
		if trimmed == "" {
			continue
		}
		if _, exists := index[trimmed]; !exists {
			index[trimmed] = asset
		}
		if parsed := net.ParseIP(trimmed); parsed != nil {
			canonical := parsed.String()
			if _, exists := index[canonical]; !exists {
				index[canonical] = asset
			}
		}
	}
	return index
}

func findBindingDevice(deviceByIP map[string]models.DeviceAsset, rawHeader, canonicalIP string) (models.DeviceAsset, bool) {
	if asset, ok := deviceByIP[rawHeader]; ok {
		return asset, true
	}
	if canonicalIP != "" {
		if asset, ok := deviceByIP[canonicalIP]; ok {
			return asset, true
		}
	}
	return models.DeviceAsset{}, false
}

func parseBindingXLSX(path string, deviceByIP map[string]models.DeviceAsset) ([]BindingSpreadsheetSheet, error) {
	f, err := excelize.OpenFile(path, excelize.Options{
		UnzipSizeLimit:    bindingSpreadsheetUnzipSizeLimit,
		UnzipXMLSizeLimit: bindingSpreadsheetUnzipXMLSizeLimit,
	})
	if err != nil {
		return nil, fmt.Errorf("打开 Excel 文件失败: %w", err)
	}
	defer func() { _ = f.Close() }()

	sheetNames := f.GetSheetList()
	sheets := make([]BindingSpreadsheetSheet, 0, len(sheetNames))
	for _, sheetName := range sheetNames {
		rows, readErr := f.GetRows(sheetName)
		if readErr != nil {
			return nil, fmt.Errorf("读取工作表 %s 失败: %w", sheetName, readErr)
		}
		sheets = append(sheets, parseBindingSpreadsheetRows(sheetName, rows, deviceByIP))
	}
	return sheets, nil
}

func readBindingCSV(path string) ([][]string, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("读取 CSV 文件失败: %w", err)
	}
	if len(raw) > bindingSpreadsheetMaxFileSize {
		return nil, fmt.Errorf("文件大小超过 %dMB 上限", bindingSpreadsheetMaxFileSize>>20)
	}
	if bytes.HasPrefix(raw, []byte{0xEF, 0xBB, 0xBF}) {
		raw = raw[3:]
	}
	if !utf8.Valid(raw) {
		decoded, decodeErr := simplifiedchinese.GB18030.NewDecoder().Bytes(raw)
		if decodeErr != nil {
			return nil, fmt.Errorf("解码 CSV 文件失败: %w", decodeErr)
		}
		raw = decoded
	}

	reader := csv.NewReader(bytes.NewReader(raw))
	reader.FieldsPerRecord = -1
	reader.LazyQuotes = true
	rows, err := reader.ReadAll()
	if err != nil {
		return nil, fmt.Errorf("解析 CSV 文件失败: %w", err)
	}
	return rows, nil
}

func parseBindingSpreadsheetRows(sheetName string, rows [][]string, deviceByIP map[string]models.DeviceAsset) BindingSpreadsheetSheet {
	sheet := BindingSpreadsheetSheet{
		SheetName:           sheetName,
		Columns:             make([]BindingSpreadsheetColumn, 0),
		BlockingIssues:      make([]BindingSpreadsheetIssue, 0),
		EmptyCommandIssues:  make([]BindingSpreadsheetIssue, 0),
		DuplicateIPsInSheet: make([]string, 0),
	}

	maxCols := 0
	for _, row := range rows {
		if len(row) > maxCols {
			maxCols = len(row)
		}
	}
	cell := func(rowIdx, colIdx int) string {
		if rowIdx < 0 || rowIdx >= len(rows) {
			return ""
		}
		row := rows[rowIdx]
		if colIdx < 0 || colIdx >= len(row) {
			return ""
		}
		return row[colIdx]
	}

	type columnEntry struct {
		column BindingSpreadsheetColumn
		dupKey string
	}
	entries := make([]columnEntry, 0, maxCols)

	for c := 0; c < maxCols; c++ {
		colLetter, nameErr := excelize.ColumnNumberToName(c + 1)
		if nameErr != nil {
			colLetter = fmt.Sprintf("COL%d", c+1)
		}
		rawHeader := strings.TrimSpace(cell(0, c))
		commands := make([]string, 0)
		for rowIdx := 1; rowIdx < len(rows); rowIdx++ {
			if lines := splitBindingCommandLines(cell(rowIdx, c)); len(lines) > 0 {
				commands = append(commands, lines...)
			}
		}
		if rawHeader == "" && len(commands) == 0 {
			continue
		}

		column := BindingSpreadsheetColumn{
			ColumnIndex:         c,
			ColumnLetter:        colLetter,
			RawHeader:           rawHeader,
			Commands:            commands,
			EmptyCommands:       len(commands) == 0,
			DuplicateColLetters: make([]string, 0),
		}
		dupKey := ""

		switch {
		case rawHeader == "":
			column.InvalidIP = true
			sheet.BlockingIssues = append(sheet.BlockingIssues, BindingSpreadsheetIssue{
				ColumnLetter: colLetter,
				RawHeader:    rawHeader,
				Reason:       "invalid_ip",
				Message:      fmt.Sprintf("%s 列缺少第 1 行设备 IP（下方包含 %d 条命令）", colLetter, len(commands)),
			})
		default:
			parsedIP := net.ParseIP(rawHeader)
			if parsedIP == nil {
				column.InvalidIP = true
				sheet.BlockingIssues = append(sheet.BlockingIssues, BindingSpreadsheetIssue{
					ColumnLetter: colLetter,
					RawHeader:    rawHeader,
					Reason:       "invalid_ip",
					Message:      fmt.Sprintf("%s 列 (%s): IP 格式无效", colLetter, rawHeader),
				})
				break
			}
			canonicalIP := parsedIP.String()
			dupKey = canonicalIP
			asset, found := findBindingDevice(deviceByIP, rawHeader, canonicalIP)
			if !found {
				column.IP = rawHeader
				sheet.BlockingIssues = append(sheet.BlockingIssues, BindingSpreadsheetIssue{
					ColumnLetter: colLetter,
					RawHeader:    rawHeader,
					Reason:       "unregistered_ip",
					Message:      fmt.Sprintf("%s 列 (%s): 设备尚未录入设备资产", colLetter, rawHeader),
				})
				break
			}
			column.IP = asset.IP
			column.DeviceID = asset.ID
			column.DeviceFound = true
			if len(commands) == 0 {
				column.EmptyCommands = true
				sheet.EmptyCommandIssues = append(sheet.EmptyCommandIssues, BindingSpreadsheetIssue{
					ColumnLetter: colLetter,
					RawHeader:    rawHeader,
					Reason:       "empty_commands",
					Message:      fmt.Sprintf("%s 列 (%s): 未填写任何命令，导入时将跳过", colLetter, asset.IP),
				})
			}
		}
		entries = append(entries, columnEntry{column: column, dupKey: dupKey})
	}

	groups := make(map[string][]int)
	order := make([]string, 0)
	displayIP := make(map[string]string)
	for index, entry := range entries {
		if entry.dupKey == "" {
			continue
		}
		if _, exists := groups[entry.dupKey]; !exists {
			order = append(order, entry.dupKey)
			displayIP[entry.dupKey] = entry.column.IP
		}
		groups[entry.dupKey] = append(groups[entry.dupKey], index)
	}
	for _, key := range order {
		indexes := groups[key]
		if len(indexes) < 2 {
			continue
		}
		letters := make([]string, 0, len(indexes))
		for _, index := range indexes {
			letters = append(letters, entries[index].column.ColumnLetter)
		}
		for _, index := range indexes {
			entries[index].column.DuplicateInSheet = true
			entries[index].column.DuplicateColLetters = append([]string(nil), letters...)
		}
		display := displayIP[key]
		if display == "" {
			display = key
		}
		sheet.DuplicateIPsInSheet = append(sheet.DuplicateIPsInSheet, display)
	}

	sheet.Columns = make([]BindingSpreadsheetColumn, 0, len(entries))
	for _, entry := range entries {
		sheet.Columns = append(sheet.Columns, entry.column)
		if entry.column.DeviceFound && !entry.column.EmptyCommands {
			sheet.ImportableColumns++
			sheet.TotalCommands += len(entry.column.Commands)
		}
	}
	sheet.TotalColumns = len(sheet.Columns)
	sheet.CanImport = len(sheet.BlockingIssues) == 0 && sheet.ImportableColumns > 0
	return sheet
}

// splitBindingCommandLines 将单元格文本按换行拆分为多条命令，忽略空白行。
func splitBindingCommandLines(value string) []string {
	if value == "" {
		return nil
	}
	normalized := strings.NewReplacer("\r\n", "\n", "\r", "\n").Replace(value)
	lines := make([]string, 0)
	for _, line := range strings.Split(normalized, "\n") {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		lines = append(lines, trimmed)
	}
	return lines
}
