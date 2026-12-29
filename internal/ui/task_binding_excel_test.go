package ui

import (
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/xuri/excelize/v2"
	"golang.org/x/text/encoding/simplifiedchinese"
)

type bindingTestSheet struct {
	name string
	rows [][]string
}

func newBindingTestService(ips ...string) (*TaskGroupService, *repository.MockDeviceRepository) {
	repo := repository.NewMockDeviceRepository()
	for _, ip := range ips {
		repo.AddDevice(models.DeviceAsset{IP: ip, Port: 22, Protocol: "SSH"})
	}
	return NewTaskGroupServiceWithRepo(repo), repo
}

func writeBindingTestXLSX(t *testing.T, path string, sheets ...bindingTestSheet) {
	t.Helper()
	f := excelize.NewFile()
	for _, sheet := range sheets {
		if _, err := f.NewSheet(sheet.name); err != nil {
			t.Fatalf("创建测试工作表 %s 失败: %v", sheet.name, err)
		}
		for rowIndex, row := range sheet.rows {
			for colIndex, value := range row {
				if value == "" {
					continue
				}
				cell, err := excelize.CoordinatesToCellName(colIndex+1, rowIndex+1)
				if err != nil {
					t.Fatalf("生成测试单元格失败: %v", err)
				}
				if err := f.SetCellValue(sheet.name, cell, value); err != nil {
					t.Fatalf("写入测试单元格 %s!%s 失败: %v", sheet.name, cell, err)
				}
			}
		}
	}
	if err := f.DeleteSheet("Sheet1"); err != nil {
		t.Fatalf("删除测试默认工作表失败: %v", err)
	}
	if err := f.SaveAs(path); err != nil {
		t.Fatalf("保存测试工作簿失败: %v", err)
	}
	if err := f.Close(); err != nil {
		t.Fatalf("关闭测试工作簿失败: %v", err)
	}
}

func findBindingColumn(t *testing.T, sheet BindingSpreadsheetSheet, letter string) BindingSpreadsheetColumn {
	t.Helper()
	for _, column := range sheet.Columns {
		if column.ColumnLetter == letter {
			return column
		}
	}
	t.Fatalf("未找到列 %s，现有列: %+v", letter, sheet.Columns)
	return BindingSpreadsheetColumn{}
}

func assertBindingSlicesNonNil(t *testing.T, sheet BindingSpreadsheetSheet) {
	t.Helper()
	if sheet.Columns == nil {
		t.Error("Columns 不应为 nil")
	}
	if sheet.BlockingIssues == nil {
		t.Error("BlockingIssues 不应为 nil")
	}
	if sheet.EmptyCommandIssues == nil {
		t.Error("EmptyCommandIssues 不应为 nil")
	}
	if sheet.DuplicateIPsInSheet == nil {
		t.Error("DuplicateIPsInSheet 不应为 nil")
	}
	for _, column := range sheet.Columns {
		if column.Commands == nil {
			t.Errorf("列 %s 的 Commands 不应为 nil", column.ColumnLetter)
		}
		if column.DuplicateColLetters == nil {
			t.Errorf("列 %s 的 DuplicateColLetters 不应为 nil", column.ColumnLetter)
		}
	}
}

func assertBindingStringSliceEqual(t *testing.T, label string, got, want []string) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("%s 长度 = %d (%v)，want %d (%v)", label, len(got), got, len(want), want)
	}
	for i := range want {
		if got[i] != want[i] {
			t.Fatalf("%s[%d] = %q，want %q", label, i, got[i], want[i])
		}
	}
}

func TestParseBindingSpreadsheet_XLSXMultiColumnAndMultiline(t *testing.T) {
	svc, _ := newBindingTestService("192.168.1.1", "192.168.1.2", "192.168.1.3")
	path := filepath.Join(t.TempDir(), "binding.xlsx")
	writeBindingTestXLSX(t, path, bindingTestSheet{
		name: "Devices",
		rows: [][]string{
			{"192.168.1.1", "", "192.168.1.2", "192.168.1.3"},
			{"display version\ndisplay clock", "", "display interface brief", "  \n display version \r\n\r\n display device \r display environment "},
			{"  display ip routing-table  ", "", "", ""},
			{"", "", "", "display current-configuration"},
		},
	})

	result, err := svc.ParseBindingSpreadsheet(path)
	if err != nil {
		t.Fatalf("解析 xlsx 失败: %v", err)
	}
	if result.FilePath != path {
		t.Fatalf("FilePath = %q，want %q", result.FilePath, path)
	}
	if result.FileName != "binding.xlsx" {
		t.Fatalf("FileName = %q", result.FileName)
	}
	if result.FileType != "xlsx" {
		t.Fatalf("FileType = %q", result.FileType)
	}
	if len(result.Sheets) != 1 {
		t.Fatalf("Sheets 数量 = %d，want 1", len(result.Sheets))
	}
	sheet := result.Sheets[0]
	assertBindingSlicesNonNil(t, sheet)
	if sheet.SheetName != "Devices" {
		t.Fatalf("SheetName = %q", sheet.SheetName)
	}
	if sheet.TotalColumns != 3 || sheet.ImportableColumns != 3 || sheet.TotalCommands != 8 {
		t.Fatalf("统计异常: total=%d importable=%d commands=%d", sheet.TotalColumns, sheet.ImportableColumns, sheet.TotalCommands)
	}
	if !sheet.CanImport {
		t.Fatal("合法表格 CanImport 应为 true")
	}
	if len(sheet.BlockingIssues) != 0 || len(sheet.EmptyCommandIssues) != 0 || len(sheet.DuplicateIPsInSheet) != 0 {
		t.Fatalf("不应存在问题: blocking=%v empty=%v dup=%v", sheet.BlockingIssues, sheet.EmptyCommandIssues, sheet.DuplicateIPsInSheet)
	}
	if len(sheet.Columns) != 3 {
		t.Fatalf("Columns 数量 = %d，want 3", len(sheet.Columns))
	}
	letters := []string{sheet.Columns[0].ColumnLetter, sheet.Columns[1].ColumnLetter, sheet.Columns[2].ColumnLetter}
	assertBindingStringSliceEqual(t, "列的字母顺序", letters, []string{"A", "C", "D"})
	indices := []int{sheet.Columns[0].ColumnIndex, sheet.Columns[1].ColumnIndex, sheet.Columns[2].ColumnIndex}
	if indices[0] != 0 || indices[1] != 2 || indices[2] != 3 {
		t.Fatalf("列索引异常: %v", indices)
	}

	colA := findBindingColumn(t, sheet, "A")
	if colA.RawHeader != "192.168.1.1" || colA.IP != "192.168.1.1" || colA.DeviceID != 1 || !colA.DeviceFound || colA.InvalidIP || colA.EmptyCommands || colA.DuplicateInSheet {
		t.Fatalf("A 列解析异常: %+v", colA)
	}
	assertBindingStringSliceEqual(t, "A 列命令", colA.Commands, []string{"display version", "display clock", "display ip routing-table"})
	if len(colA.DuplicateColLetters) != 0 {
		t.Fatalf("A 列不应标记重复: %v", colA.DuplicateColLetters)
	}

	colC := findBindingColumn(t, sheet, "C")
	if colC.RawHeader != "192.168.1.2" || colC.IP != "192.168.1.2" || colC.DeviceID != 2 || !colC.DeviceFound {
		t.Fatalf("C 列解析异常: %+v", colC)
	}
	assertBindingStringSliceEqual(t, "C 列命令", colC.Commands, []string{"display interface brief"})

	colD := findBindingColumn(t, sheet, "D")
	if colD.RawHeader != "192.168.1.3" || colD.IP != "192.168.1.3" || colD.DeviceID != 3 || !colD.DeviceFound {
		t.Fatalf("D 列解析异常: %+v", colD)
	}
	assertBindingStringSliceEqual(t, "D 列命令", colD.Commands, []string{"display version", "display device", "display environment", "display current-configuration"})
}

func TestParseBindingSpreadsheet_XLSXMultipleSheets(t *testing.T) {
	svc, _ := newBindingTestService("192.168.1.1", "192.168.1.2")
	path := filepath.Join(t.TempDir(), "multi.xlsx")
	writeBindingTestXLSX(t, path,
		bindingTestSheet{
			name: "Core",
			rows: [][]string{
				{"192.168.1.1"},
				{"display version"},
			},
		},
		bindingTestSheet{
			name: "Access",
			rows: [][]string{
				{"192.168.1.2", "192.168.1.99"},
				{"display clock", "display device"},
			},
		},
	)

	result, err := svc.ParseBindingSpreadsheet(path)
	if err != nil {
		t.Fatalf("解析多工作表 xlsx 失败: %v", err)
	}
	if len(result.Sheets) != 2 {
		t.Fatalf("Sheets 数量 = %d，want 2", len(result.Sheets))
	}
	core := result.Sheets[0]
	assertBindingSlicesNonNil(t, core)
	if core.SheetName != "Core" || !core.CanImport || core.TotalColumns != 1 || core.TotalCommands != 1 {
		t.Fatalf("Core 工作表解析异常: %+v", core)
	}
	access := result.Sheets[1]
	assertBindingSlicesNonNil(t, access)
	if access.SheetName != "Access" || access.CanImport || access.TotalColumns != 2 || access.ImportableColumns != 1 || access.TotalCommands != 1 {
		t.Fatalf("Access 工作表解析异常: %+v", access)
	}
	if len(access.BlockingIssues) != 1 || access.BlockingIssues[0].Reason != "unregistered_ip" || access.BlockingIssues[0].ColumnLetter != "B" {
		t.Fatalf("Access 工作表阻断问题异常: %+v", access.BlockingIssues)
	}
}

func TestParseBindingSpreadsheet_CSVUTF8BOM(t *testing.T) {
	svc, _ := newBindingTestService("192.168.1.1", "192.168.1.2")
	path := filepath.Join(t.TempDir(), "devices.csv")
	content := "\xef\xbb\xbf192.168.1.1,192.168.1.2\r\n\"display version\r\ndisplay clock\",display interface brief\r\n"
	if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
		t.Fatalf("写入 CSV 失败: %v", err)
	}

	result, err := svc.ParseBindingSpreadsheet(path)
	if err != nil {
		t.Fatalf("解析 UTF-8 BOM CSV 失败: %v", err)
	}
	if result.FileType != "csv" || result.FileName != "devices.csv" {
		t.Fatalf("CSV 元信息异常: type=%q name=%q", result.FileType, result.FileName)
	}
	if len(result.Sheets) != 1 {
		t.Fatalf("Sheets 数量 = %d，want 1", len(result.Sheets))
	}
	sheet := result.Sheets[0]
	assertBindingSlicesNonNil(t, sheet)
	if sheet.SheetName != "CSV" {
		t.Fatalf("SheetName = %q，want CSV", sheet.SheetName)
	}
	if sheet.TotalColumns != 2 || sheet.ImportableColumns != 2 || sheet.TotalCommands != 3 || !sheet.CanImport {
		t.Fatalf("CSV 统计异常: %+v", sheet)
	}
	colA := findBindingColumn(t, sheet, "A")
	assertBindingStringSliceEqual(t, "CSV A 列命令", colA.Commands, []string{"display version", "display clock"})
	colB := findBindingColumn(t, sheet, "B")
	assertBindingStringSliceEqual(t, "CSV B 列命令", colB.Commands, []string{"display interface brief"})
}

func TestParseBindingSpreadsheet_CSVGBK(t *testing.T) {
	svc, _ := newBindingTestService("192.168.1.1")
	content := "192.168.1.1\r\ndisplay 版本信息\r\ndisplay clock\r\n"
	encoded, err := simplifiedchinese.GB18030.NewEncoder().Bytes([]byte(content))
	if err != nil {
		t.Fatalf("GBK 编码失败: %v", err)
	}
	path := filepath.Join(t.TempDir(), "gbk.csv")
	if err := os.WriteFile(path, encoded, 0o600); err != nil {
		t.Fatalf("写入 GBK CSV 失败: %v", err)
	}

	result, err := svc.ParseBindingSpreadsheet(path)
	if err != nil {
		t.Fatalf("解析 GBK CSV 失败: %v", err)
	}
	if result.FileType != "csv" || len(result.Sheets) != 1 {
		t.Fatalf("CSV 解析结果异常: %+v", result)
	}
	sheet := result.Sheets[0]
	assertBindingSlicesNonNil(t, sheet)
	if sheet.SheetName != "CSV" || sheet.TotalColumns != 1 || sheet.ImportableColumns != 1 || sheet.TotalCommands != 2 || !sheet.CanImport {
		t.Fatalf("GBK CSV 统计异常: %+v", sheet)
	}
	colA := findBindingColumn(t, sheet, "A")
	assertBindingStringSliceEqual(t, "GBK CSV A 列命令", colA.Commands, []string{"display 版本信息", "display clock"})
}

func TestParseBindingSpreadsheet_BlockingIssues(t *testing.T) {
	svc, _ := newBindingTestService("192.168.1.1", "192.168.1.2")
	path := filepath.Join(t.TempDir(), "blocking.xlsx")
	writeBindingTestXLSX(t, path, bindingTestSheet{
		name: "Devices",
		rows: [][]string{
			{"192.168.1.1", "192.168.1.99", "not-an-ip", "", "192.168.1.2"},
			{"display version", "display clock", "display device", "orphan command", "display interface brief"},
		},
	})

	result, err := svc.ParseBindingSpreadsheet(path)
	if err != nil {
		t.Fatalf("解析 xlsx 失败: %v", err)
	}
	sheet := result.Sheets[0]
	assertBindingSlicesNonNil(t, sheet)
	if sheet.TotalColumns != 5 || sheet.ImportableColumns != 2 || sheet.TotalCommands != 2 {
		t.Fatalf("统计异常: total=%d importable=%d commands=%d", sheet.TotalColumns, sheet.ImportableColumns, sheet.TotalCommands)
	}
	if sheet.CanImport {
		t.Fatal("存在阻断问题时 CanImport 应为 false")
	}
	if len(sheet.BlockingIssues) != 3 {
		t.Fatalf("BlockingIssues 数量 = %d，want 3: %+v", len(sheet.BlockingIssues), sheet.BlockingIssues)
	}
	wantIssues := []BindingSpreadsheetIssue{
		{ColumnLetter: "B", RawHeader: "192.168.1.99", Reason: "unregistered_ip", Message: "B 列 (192.168.1.99): 设备尚未录入设备资产"},
		{ColumnLetter: "C", RawHeader: "not-an-ip", Reason: "invalid_ip", Message: "C 列 (not-an-ip): IP 格式无效"},
		{ColumnLetter: "D", RawHeader: "", Reason: "invalid_ip", Message: "D 列缺少第 1 行设备 IP（下方包含 1 条命令）"},
	}
	for i, want := range wantIssues {
		if sheet.BlockingIssues[i] != want {
			t.Fatalf("BlockingIssues[%d] = %+v，want %+v", i, sheet.BlockingIssues[i], want)
		}
	}

	colB := findBindingColumn(t, sheet, "B")
	if colB.IP != "192.168.1.99" || colB.DeviceFound || colB.InvalidIP || colB.DeviceID != 0 || colB.EmptyCommands {
		t.Fatalf("未注册 IP 列解析异常: %+v", colB)
	}
	assertBindingStringSliceEqual(t, "B 列命令", colB.Commands, []string{"display clock"})

	colC := findBindingColumn(t, sheet, "C")
	if !colC.InvalidIP || colC.DeviceFound || colC.IP != "" {
		t.Fatalf("非法 IP 列解析异常: %+v", colC)
	}

	colD := findBindingColumn(t, sheet, "D")
	if !colD.InvalidIP || colD.DeviceFound || colD.RawHeader != "" {
		t.Fatalf("缺表头列解析异常: %+v", colD)
	}
	assertBindingStringSliceEqual(t, "D 列命令", colD.Commands, []string{"orphan command"})

	colA := findBindingColumn(t, sheet, "A")
	colE := findBindingColumn(t, sheet, "E")
	if !colA.DeviceFound || !colE.DeviceFound {
		t.Fatalf("合法列应匹配设备: A=%+v E=%+v", colA, colE)
	}
}

func TestParseBindingSpreadsheet_EmptyCommandColumns(t *testing.T) {
	t.Run("partial empty columns", func(t *testing.T) {
		svc, _ := newBindingTestService("192.168.1.1", "192.168.1.2", "192.168.1.3")
		path := filepath.Join(t.TempDir(), "partial-empty.xlsx")
		writeBindingTestXLSX(t, path, bindingTestSheet{
			name: "Devices",
			rows: [][]string{
				{"192.168.1.1", "192.168.1.2", "192.168.1.3"},
				{"display version", "", ""},
				{"display clock", "", ""},
			},
		})

		result, err := svc.ParseBindingSpreadsheet(path)
		if err != nil {
			t.Fatalf("解析 xlsx 失败: %v", err)
		}
		sheet := result.Sheets[0]
		assertBindingSlicesNonNil(t, sheet)
		if sheet.TotalColumns != 3 || sheet.ImportableColumns != 1 || sheet.TotalCommands != 2 {
			t.Fatalf("统计异常: total=%d importable=%d commands=%d", sheet.TotalColumns, sheet.ImportableColumns, sheet.TotalCommands)
		}
		if !sheet.CanImport {
			t.Fatal("空命令列仅为告警，其他合法列可导入时 CanImport 应为 true")
		}
		if len(sheet.BlockingIssues) != 0 {
			t.Fatalf("空命令列不应产生 BlockingIssues: %+v", sheet.BlockingIssues)
		}
		if len(sheet.EmptyCommandIssues) != 2 {
			t.Fatalf("EmptyCommandIssues 数量 = %d，want 2: %+v", len(sheet.EmptyCommandIssues), sheet.EmptyCommandIssues)
		}
		wantIssues := []BindingSpreadsheetIssue{
			{ColumnLetter: "B", RawHeader: "192.168.1.2", Reason: "empty_commands", Message: "B 列 (192.168.1.2): 未填写任何命令，导入时将跳过"},
			{ColumnLetter: "C", RawHeader: "192.168.1.3", Reason: "empty_commands", Message: "C 列 (192.168.1.3): 未填写任何命令，导入时将跳过"},
		}
		for i, want := range wantIssues {
			if sheet.EmptyCommandIssues[i] != want {
				t.Fatalf("EmptyCommandIssues[%d] = %+v，want %+v", i, sheet.EmptyCommandIssues[i], want)
			}
		}
		for _, letter := range []string{"B", "C"} {
			column := findBindingColumn(t, sheet, letter)
			if !column.EmptyCommands || !column.DeviceFound || column.DeviceID == 0 || column.InvalidIP || len(column.Commands) != 0 {
				t.Fatalf("空命令列 %s 解析异常: %+v", letter, column)
			}
		}
	})

	t.Run("all columns empty", func(t *testing.T) {
		svc, _ := newBindingTestService("192.168.1.1", "192.168.1.2", "192.168.1.3")
		path := filepath.Join(t.TempDir(), "all-empty.xlsx")
		writeBindingTestXLSX(t, path, bindingTestSheet{
			name: "Devices",
			rows: [][]string{
				{"192.168.1.1", "192.168.1.2", "192.168.1.3"},
			},
		})

		result, err := svc.ParseBindingSpreadsheet(path)
		if err != nil {
			t.Fatalf("解析 xlsx 失败: %v", err)
		}
		sheet := result.Sheets[0]
		assertBindingSlicesNonNil(t, sheet)
		if sheet.TotalColumns != 3 || sheet.ImportableColumns != 0 || sheet.TotalCommands != 0 {
			t.Fatalf("统计异常: total=%d importable=%d commands=%d", sheet.TotalColumns, sheet.ImportableColumns, sheet.TotalCommands)
		}
		if sheet.CanImport {
			t.Fatal("全部为空命令列时 CanImport 应为 false")
		}
		if len(sheet.BlockingIssues) != 0 || len(sheet.EmptyCommandIssues) != 3 {
			t.Fatalf("问题数量异常: blocking=%d empty=%d", len(sheet.BlockingIssues), len(sheet.EmptyCommandIssues))
		}
		for _, column := range sheet.Columns {
			if !column.EmptyCommands || !column.DeviceFound || len(column.Commands) != 0 {
				t.Fatalf("列解析异常: %+v", column)
			}
		}
	})
}

func TestParseBindingSpreadsheet_DuplicateIPColumns(t *testing.T) {
	svc, _ := newBindingTestService("192.168.1.1", "192.168.1.2")
	path := filepath.Join(t.TempDir(), "duplicate.xlsx")
	writeBindingTestXLSX(t, path, bindingTestSheet{
		name: "Devices",
		rows: [][]string{
			{"192.168.1.2", "192.168.1.1", "192.168.1.2", "192.168.1.1", "bad-ip"},
			{"display version", "display version", "display clock", "display clock", "display device"},
		},
	})

	result, err := svc.ParseBindingSpreadsheet(path)
	if err != nil {
		t.Fatalf("解析 xlsx 失败: %v", err)
	}
	sheet := result.Sheets[0]
	assertBindingSlicesNonNil(t, sheet)
	if sheet.TotalColumns != 5 || sheet.ImportableColumns != 4 || sheet.TotalCommands != 4 {
		t.Fatalf("统计异常: total=%d importable=%d commands=%d", sheet.TotalColumns, sheet.ImportableColumns, sheet.TotalCommands)
	}
	if sheet.CanImport {
		t.Fatal("存在非法 IP 列时 CanImport 应为 false")
	}
	if len(sheet.BlockingIssues) != 1 || sheet.BlockingIssues[0].Reason != "invalid_ip" || sheet.BlockingIssues[0].ColumnLetter != "E" {
		t.Fatalf("非法 IP 阻断问题异常: %+v", sheet.BlockingIssues)
	}
	assertBindingStringSliceEqual(t, "DuplicateIPsInSheet", sheet.DuplicateIPsInSheet, []string{"192.168.1.2", "192.168.1.1"})

	wantDupLetters := map[string][]string{
		"A": {"A", "C"},
		"B": {"B", "D"},
		"C": {"A", "C"},
		"D": {"B", "D"},
	}
	for letter, want := range wantDupLetters {
		column := findBindingColumn(t, sheet, letter)
		if !column.DuplicateInSheet {
			t.Fatalf("列 %s 应标记 DuplicateInSheet", letter)
		}
		assertBindingStringSliceEqual(t, "列 "+letter+" DuplicateColLetters", column.DuplicateColLetters, want)
	}
	colE := findBindingColumn(t, sheet, "E")
	if colE.DuplicateInSheet || len(colE.DuplicateColLetters) != 0 {
		t.Fatalf("非法 IP 列不应参与重复分组: %+v", colE)
	}
}

func TestParseBindingSpreadsheet_DeviceIndexMatchesTrimmedAndCanonicalIPs(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	repo.AddDevice(models.DeviceAsset{ID: 41, IP: " 192.168.1.10 ", Port: 22, Protocol: "SSH"})
	repo.AddDevice(models.DeviceAsset{ID: 42, IP: "2001:db8::1", Port: 22, Protocol: "SSH"})
	svc := NewTaskGroupServiceWithRepo(repo)
	path := filepath.Join(t.TempDir(), "tolerance.xlsx")
	writeBindingTestXLSX(t, path, bindingTestSheet{
		name: "Devices",
		rows: [][]string{
			{"192.168.1.10", "2001:0db8:0:0:0:0:0:1"},
			{"display version", "display clock"},
		},
	})

	result, err := svc.ParseBindingSpreadsheet(path)
	if err != nil {
		t.Fatalf("解析 xlsx 失败: %v", err)
	}
	sheet := result.Sheets[0]
	assertBindingSlicesNonNil(t, sheet)
	if !sheet.CanImport || sheet.ImportableColumns != 2 || sheet.TotalCommands != 2 {
		t.Fatalf("容错匹配解析异常: %+v", sheet)
	}
	colA := findBindingColumn(t, sheet, "A")
	if !colA.DeviceFound || colA.DeviceID != 41 || colA.IP != " 192.168.1.10 " {
		t.Fatalf("带空格资产 IP 匹配异常: %+v", colA)
	}
	colB := findBindingColumn(t, sheet, "B")
	if !colB.DeviceFound || colB.DeviceID != 42 || colB.IP != "2001:db8::1" {
		t.Fatalf("IPv6 简写匹配异常: %+v", colB)
	}
}

func TestParseBindingSpreadsheet_RejectsUnsafePaths(t *testing.T) {
	svc, _ := newBindingTestService("192.168.1.1")
	dir := t.TempDir()
	validCSV := filepath.Join(dir, "ok.csv")
	if err := os.WriteFile(validCSV, []byte("192.168.1.1\ndisplay version\n"), 0o600); err != nil {
		t.Fatalf("写入合法 CSV 失败: %v", err)
	}
	textPath := filepath.Join(dir, "note.txt")
	if err := os.WriteFile(textPath, []byte("plain"), 0o600); err != nil {
		t.Fatalf("写入 txt 失败: %v", err)
	}
	legacyXLS := filepath.Join(dir, "legacy.xls")
	if err := os.WriteFile(legacyXLS, []byte("plain"), 0o600); err != nil {
		t.Fatalf("写入 xls 失败: %v", err)
	}
	dirAsXLSX := filepath.Join(dir, "folder.xlsx")
	if err := os.Mkdir(dirAsXLSX, 0o700); err != nil {
		t.Fatalf("创建伪 xlsx 目录失败: %v", err)
	}
	largeCSV := filepath.Join(dir, "large.csv")
	largeFile, err := os.Create(largeCSV)
	if err != nil {
		t.Fatalf("创建超限文件失败: %v", err)
	}
	if err := largeFile.Truncate(bindingSpreadsheetMaxFileSize + 1); err != nil {
		_ = largeFile.Close()
		t.Fatalf("扩展超限文件大小失败: %v", err)
	}
	if err := largeFile.Close(); err != nil {
		t.Fatalf("关闭超限文件失败: %v", err)
	}

	cases := []struct {
		name string
		path string
	}{
		{name: "empty", path: ""},
		{name: "whitespace only", path: "   "},
		{name: "null byte", path: filepath.Join(dir, "bad\x00.csv")},
		{name: "newline", path: filepath.Join(dir, "bad\n.csv")},
		{name: "carriage return", path: filepath.Join(dir, "bad\r.csv")},
		{name: "UNC backslash", path: `\\server\share\binding.xlsx`},
		{name: "UNC slash", path: "//server/share/binding.csv"},
		{name: "unsupported txt suffix", path: textPath},
		{name: "legacy xls suffix", path: legacyXLS},
		{name: "directory with xlsx suffix", path: dirAsXLSX},
		{name: "oversize file", path: largeCSV},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := svc.ParseBindingSpreadsheet(tc.path); err == nil {
				t.Fatalf("路径 %q 应被拒绝", tc.path)
			}
		})
	}

	if _, err := svc.ParseBindingSpreadsheet(validCSV); err != nil {
		t.Fatalf("合法 CSV 不应被拒绝: %v", err)
	}

	if runtime.GOOS == "windows" {
		adsPath := validCSV + ":hidden"
		_, err := svc.ParseBindingSpreadsheet(adsPath)
		if err == nil {
			t.Fatal("NTFS ADS 路径应被拒绝")
		}
		if !strings.Contains(err.Error(), "备用数据流") {
			t.Fatalf("ADS 拒绝原因异常: %v", err)
		}
	}
}

func TestParseBindingSpreadsheet_RepositoryError(t *testing.T) {
	svc, repo := newBindingTestService("192.168.1.1")
	path := filepath.Join(t.TempDir(), "devices.csv")
	if err := os.WriteFile(path, []byte("192.168.1.1\ndisplay version\n"), 0o600); err != nil {
		t.Fatalf("写入 CSV 失败: %v", err)
	}
	repo.SetQueryError(errors.New("db down"))
	_, err := svc.ParseBindingSpreadsheet(path)
	if err == nil {
		t.Fatal("设备仓库异常时应返回错误")
	}
	if !strings.Contains(err.Error(), "加载设备资产失败") {
		t.Fatalf("错误信息异常: %v", err)
	}
}

func TestParseBindingSpreadsheet_EmptyCSV(t *testing.T) {
	svc, _ := newBindingTestService("192.168.1.1")
	path := filepath.Join(t.TempDir(), "empty.csv")
	if err := os.WriteFile(path, []byte(""), 0o600); err != nil {
		t.Fatalf("写入空 CSV 失败: %v", err)
	}
	result, err := svc.ParseBindingSpreadsheet(path)
	if err != nil {
		t.Fatalf("解析空 CSV 失败: %v", err)
	}
	if len(result.Sheets) != 1 {
		t.Fatalf("Sheets 数量 = %d，want 1", len(result.Sheets))
	}
	sheet := result.Sheets[0]
	assertBindingSlicesNonNil(t, sheet)
	if sheet.SheetName != "CSV" || sheet.TotalColumns != 0 || sheet.ImportableColumns != 0 || sheet.TotalCommands != 0 || sheet.CanImport {
		t.Fatalf("空 CSV 解析异常: %+v", sheet)
	}
}

func TestExportBindingExcelTemplate_Reimport(t *testing.T) {
	svc, _ := newBindingTestService("192.168.1.1", "192.168.1.2", "192.168.1.3")
	dir := t.TempDir()
	target := filepath.Join(dir, "nested", "templates", "子任务导入模板")
	exported, err := svc.ExportBindingExcelTemplate(target)
	if err != nil {
		t.Fatalf("导出模板失败: %v", err)
	}
	expected := target + ".xlsx"
	if exported != expected {
		t.Fatalf("导出路径 = %q，want %q", exported, expected)
	}
	info, err := os.Stat(exported)
	if err != nil {
		t.Fatalf("导出文件不存在: %v", err)
	}
	if !info.Mode().IsRegular() || info.Size() == 0 {
		t.Fatalf("导出文件异常: regular=%t size=%d", info.Mode().IsRegular(), info.Size())
	}

	// 校验模板格式：单一工作表、表头加粗浅蓝底、列宽 28。
	workbook, err := excelize.OpenFile(exported)
	if err != nil {
		t.Fatalf("打开导出模板失败: %v", err)
	}
	if sheets := workbook.GetSheetList(); len(sheets) != 1 || sheets[0] != "子任务导入模板" {
		_ = workbook.Close()
		t.Fatalf("模板工作表列表异常: %v", sheets)
	}
	styleID, err := workbook.GetCellStyle("子任务导入模板", "A1")
	if err != nil {
		_ = workbook.Close()
		t.Fatalf("读取表头样式失败: %v", err)
	}
	style, err := workbook.GetStyle(styleID)
	if err != nil {
		_ = workbook.Close()
		t.Fatalf("解析表头样式失败: %v", err)
	}
	if style.Font == nil || !style.Font.Bold {
		_ = workbook.Close()
		t.Fatal("表头未加粗")
	}
	if style.Fill.Pattern != 1 || len(style.Fill.Color) == 0 || !strings.Contains(strings.ToUpper(style.Fill.Color[0]), "DDEBF7") {
		_ = workbook.Close()
		t.Fatalf("表头浅蓝填充异常: %+v", style.Fill)
	}
	for _, col := range []string{"A", "B", "C"} {
		width, widthErr := workbook.GetColWidth("子任务导入模板", col)
		if widthErr != nil {
			_ = workbook.Close()
			t.Fatalf("读取列宽失败: %v", widthErr)
		}
		if width != 28 {
			_ = workbook.Close()
			t.Fatalf("列 %s 宽度 = %v，want 28", col, width)
		}
	}
	if err := workbook.Close(); err != nil {
		t.Fatalf("关闭导出模板失败: %v", err)
	}

	result, err := svc.ParseBindingSpreadsheet(exported)
	if err != nil {
		t.Fatalf("回读解析导出模板失败: %v", err)
	}
	if result.FileType != "xlsx" || len(result.Sheets) != 1 {
		t.Fatalf("回读解析结果异常: %+v", result)
	}
	sheet := result.Sheets[0]
	assertBindingSlicesNonNil(t, sheet)
	if sheet.SheetName != "子任务导入模板" {
		t.Fatalf("SheetName = %q", sheet.SheetName)
	}
	if !sheet.CanImport || sheet.TotalColumns != 3 || sheet.ImportableColumns != 3 || sheet.TotalCommands != 9 {
		t.Fatalf("回读统计异常: %+v", sheet)
	}
	if len(sheet.BlockingIssues) != 0 || len(sheet.EmptyCommandIssues) != 0 || len(sheet.DuplicateIPsInSheet) != 0 {
		t.Fatalf("回读不应存在问题: blocking=%v empty=%v dup=%v", sheet.BlockingIssues, sheet.EmptyCommandIssues, sheet.DuplicateIPsInSheet)
	}

	wantColumns := []struct {
		letter   string
		ip       string
		deviceID uint
		commands []string
	}{
		{letter: "A", ip: "192.168.1.1", deviceID: 1, commands: []string{"display version", "display clock"}},
		{letter: "B", ip: "192.168.1.2", deviceID: 2, commands: []string{"display version", "display interface brief", "display ip routing-table"}},
		{letter: "C", ip: "192.168.1.3", deviceID: 3, commands: []string{"display version", "display device", "display environment", "display current-configuration"}},
	}
	for _, want := range wantColumns {
		column := findBindingColumn(t, sheet, want.letter)
		if column.RawHeader != want.ip || column.IP != want.ip || column.DeviceID != want.deviceID || !column.DeviceFound {
			t.Fatalf("列 %s 绑定异常: %+v", want.letter, column)
		}
		assertBindingStringSliceEqual(t, "列 "+want.letter+" 命令", column.Commands, want.commands)
	}
}

func TestExportBindingExcelTemplate_PathHandlingAndSecurity(t *testing.T) {
	svc, _ := newBindingTestService()
	dir := t.TempDir()

	upper := filepath.Join(dir, "template.XLSX")
	exported, err := svc.ExportBindingExcelTemplate(upper)
	if err != nil {
		t.Fatalf("导出大写后缀模板失败: %v", err)
	}
	if exported != upper {
		t.Fatalf("大写 .XLSX 后缀不应追加: got %q want %q", exported, upper)
	}

	csvTarget := filepath.Join(dir, "template.csv")
	exportedCSV, err := svc.ExportBindingExcelTemplate(csvTarget)
	if err != nil {
		t.Fatalf("导出非 xlsx 后缀模板失败: %v", err)
	}
	if exportedCSV != csvTarget+".xlsx" {
		t.Fatalf("非 .xlsx 后缀应自动补全: got %q want %q", exportedCSV, csvTarget+".xlsx")
	}
	if _, err := os.Stat(exportedCSV); err != nil {
		t.Fatalf("自动补全后缀的导出文件不存在: %v", err)
	}

	cases := []struct {
		name string
		path string
	}{
		{name: "empty", path: ""},
		{name: "whitespace only", path: "   "},
		{name: "UNC backslash", path: `\\server\share\template.xlsx`},
		{name: "UNC slash", path: "//server/share/template.xlsx"},
		{name: "null byte", path: filepath.Join(dir, "bad\x00.xlsx")},
		{name: "newline", path: filepath.Join(dir, "bad\n.xlsx")},
		{name: "carriage return", path: filepath.Join(dir, "bad\r.xlsx")},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := svc.ExportBindingExcelTemplate(tc.path); err == nil {
				t.Fatalf("导出路径 %q 应被拒绝", tc.path)
			}
		})
	}

	if runtime.GOOS == "windows" {
		adsPath := filepath.Join(dir, "template.xlsx") + ":hidden"
		_, err := svc.ExportBindingExcelTemplate(adsPath)
		if err == nil {
			t.Fatal("NTFS ADS 导出路径应被拒绝")
		}
		if !strings.Contains(err.Error(), "备用数据流") {
			t.Fatalf("ADS 拒绝原因异常: %v", err)
		}
	}
}
