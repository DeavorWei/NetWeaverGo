package plancompare

import (
	"encoding/csv"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestParsePlanRowsDeduplicateUndirectedLink(t *testing.T) {
	rows := [][]string{
		{"本端设备名", "本端管理IP", "本端接口", "对端设备名", "对端管理IP", "对端接口", "链路类型", "备注"},
		{"Core1", "10.0.0.1", "GigabitEthernet1/0/1", "Agg1", "10.0.0.2", "Eth-Trunk10", "aggregate", ""},
		{"Agg1", "10.0.0.2", "Eth-Trunk10", "Core1", "10.0.0.1", "GE1/0/1", "aggregate", "反向重复"},
	}

	links, warnings, err := parsePlanRows(rows)
	if err != nil {
		t.Fatalf("parse rows failed: %v", err)
	}
	if len(links) != 1 {
		t.Fatalf("expected deduplicated 1 link, got %d", len(links))
	}
	if len(warnings) == 0 {
		t.Fatalf("expected duplicate warning")
	}
	if links[0].NormAIf == "" || links[0].NormBIf == "" || links[0].EdgeKey == "" {
		t.Fatalf("expected normalized interfaces and edge key, got %+v", links[0])
	}
}

func TestCompareMatchedLink(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open db failed: %v", err)
	}
	if err := db.AutoMigrate(
		&taskexec.TaskRunDevice{},
		&taskexec.TaskTopologyEdge{},
		&models.PlanFile{},
		&models.PlannedLink{},
		&models.DiffReport{},
		&models.DiffItem{},
	); err != nil {
		t.Fatalf("migrate failed: %v", err)
	}

	plan := models.PlanFile{FileName: "test.csv", FilePath: "test.csv", TotalLinks: 1}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatalf("create plan failed: %v", err)
	}
	planID := "1"
	if err := db.Create(&models.PlannedLink{
		PlanFileID:  planID,
		ADeviceName: "Core1",
		AMgmtIP:     "10.0.0.1",
		AIf:         "GE1/0/1",
		BDeviceName: "Agg1",
		BMgmtIP:     "10.0.0.2",
		BIf:         "Trunk10",
		NormAIf:     "GE1/0/1",
		NormBIf:     "Trunk10",
		EdgeKey:     "10.0.0.1:GE1/0/1<->10.0.0.2:Trunk10",
	}).Error; err != nil {
		t.Fatalf("create planned link failed: %v", err)
	}

	if err := db.Create(&taskexec.TaskRunDevice{
		TaskRunID:      "task1",
		DeviceIP:       "10.0.0.1",
		MgmtIP:         "10.0.0.1",
		Hostname:       "Core1",
		NormalizedName: "CORE1",
		Status:         "success",
	}).Error; err != nil {
		t.Fatalf("create device1 failed: %v", err)
	}
	if err := db.Create(&taskexec.TaskRunDevice{
		TaskRunID:      "task1",
		DeviceIP:       "10.0.0.2",
		MgmtIP:         "10.0.0.2",
		Hostname:       "Agg1",
		NormalizedName: "AGG1",
		Status:         "success",
	}).Error; err != nil {
		t.Fatalf("create device2 failed: %v", err)
	}
	if err := db.Create(&taskexec.TaskTopologyEdge{
		ID:        "edge1",
		TaskRunID: "task1",
		ADeviceID: "10.0.0.1",
		AIf:       "GE1/0/1",
		BDeviceID: "10.0.0.2",
		BIf:       "Trunk10",
		EdgeType:  "physical",
		Status:    "confirmed",
	}).Error; err != nil {
		t.Fatalf("create edge failed: %v", err)
	}

	svc := NewService(db)
	result, err := svc.Compare("task1", planID)
	if err != nil {
		t.Fatalf("compare failed: %v", err)
	}
	if result.Matched != 1 {
		t.Fatalf("expected matched=1, got %d", result.Matched)
	}
	if len(result.MissingLinks) != 0 || len(result.UnexpectedLinks) != 0 || len(result.InconsistentItems) != 0 {
		t.Fatalf("expected no diffs, got %+v", result)
	}
}

func TestExportDiffReportHTML(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open db failed: %v", err)
	}
	if err := db.AutoMigrate(
		&models.DiffReport{},
		&models.DiffItem{},
	); err != nil {
		t.Fatalf("migrate failed: %v", err)
	}

	report := models.DiffReport{
		ID:                "report_test_export",
		TaskID:            "task1",
		PlanFileID:        "1",
		TotalPlanned:      1,
		TotalActual:       1,
		Matched:           0,
		MissingLinks:      1,
		UnexpectedLinks:   0,
		InconsistentItems: 0,
	}
	if err := db.Create(&report).Error; err != nil {
		t.Fatalf("create report failed: %v", err)
	}
	if err := db.Create(&models.DiffItem{
		ReportID:    report.ID,
		DiffType:    "missing_link",
		ADeviceName: "Core1",
		AIf:         "GE1/0/1",
		BDeviceName: "Agg1",
		BIf:         "Trunk10",
		Reason:      "missing",
	}).Error; err != nil {
		t.Fatalf("create diff item failed: %v", err)
	}

	svc := NewService(db)
	htmlPath, err := svc.ExportDiffReport(report.ID, "html", "")
	if err != nil {
		t.Fatalf("export html failed: %v", err)
	}
	if !strings.HasSuffix(strings.ToLower(htmlPath), ".html") {
		t.Fatalf("expected .html output, got %s", htmlPath)
	}
	if _, err := os.Stat(htmlPath); err != nil {
		t.Fatalf("expected html file exists: %v", err)
	}
}

// TestCompare_MultipleLinks_SameDevicePair 测试规划1条链路但实际存在2条同设备对链路时，
// 额外链路必须被正确标记为 unexpected_link
func TestCompare_MultipleLinks_SameDevicePair(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open db failed: %v", err)
	}
	if err := db.AutoMigrate(
		&taskexec.TaskRunDevice{},
		&taskexec.TaskTopologyEdge{},
		&models.PlanFile{},
		&models.PlannedLink{},
		&models.DiffReport{},
		&models.DiffItem{},
	); err != nil {
		t.Fatalf("migrate failed: %v", err)
	}

	// 创建规划：1条链路
	plan := models.PlanFile{FileName: "test.csv", FilePath: "test.csv", TotalLinks: 1}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatalf("create plan failed: %v", err)
	}
	planID := "1"

	// 规划链路：Core1 GE1/0/1 <-> Agg1 Trunk10
	if err := db.Create(&models.PlannedLink{
		PlanFileID:  planID,
		ADeviceName: "Core1",
		AMgmtIP:     "10.0.0.1",
		AIf:         "GE1/0/1",
		BDeviceName: "Agg1",
		BMgmtIP:     "10.0.0.2",
		BIf:         "Trunk10",
		NormAIf:     "GE1/0/1",
		NormBIf:     "Trunk10",
		EdgeKey:     "10.0.0.1:GE1/0/1<->10.0.0.2:Trunk10",
	}).Error; err != nil {
		t.Fatalf("create planned link failed: %v", err)
	}

	// 创建设备
	if err := db.Create(&taskexec.TaskRunDevice{
		TaskRunID:      "task1",
		DeviceIP:       "10.0.0.1",
		MgmtIP:         "10.0.0.1",
		Hostname:       "Core1",
		NormalizedName: "CORE1",
		Status:         "success",
	}).Error; err != nil {
		t.Fatalf("create device1 failed: %v", err)
	}
	if err := db.Create(&taskexec.TaskRunDevice{
		TaskRunID:      "task1",
		DeviceIP:       "10.0.0.2",
		MgmtIP:         "10.0.0.2",
		Hostname:       "Agg1",
		NormalizedName: "AGG1",
		Status:         "success",
	}).Error; err != nil {
		t.Fatalf("create device2 failed: %v", err)
	}

	// 实际拓扑：同设备对存在2条链路
	// 第一条：匹配规划的链路
	if err := db.Create(&taskexec.TaskTopologyEdge{
		ID:        "edge1",
		TaskRunID: "task1",
		ADeviceID: "10.0.0.1",
		AIf:       "GE1/0/1",
		BDeviceID: "10.0.0.2",
		BIf:       "Trunk10",
		EdgeType:  "physical",
		Status:    "confirmed",
	}).Error; err != nil {
		t.Fatalf("create edge1 failed: %v", err)
	}
	// 第二条：同设备对的额外链路（GE1/0/2 <-> Trunk20）
	if err := db.Create(&taskexec.TaskTopologyEdge{
		ID:        "edge2",
		TaskRunID: "task1",
		ADeviceID: "10.0.0.1",
		AIf:       "GE1/0/2",
		BDeviceID: "10.0.0.2",
		BIf:       "Trunk20",
		EdgeType:  "physical",
		Status:    "confirmed",
	}).Error; err != nil {
		t.Fatalf("create edge2 failed: %v", err)
	}

	svc := NewService(db)
	result, err := svc.Compare("task1", planID)
	if err != nil {
		t.Fatalf("compare failed: %v", err)
	}

	// 验证：1条匹配，0条缺失，1条意外
	if result.Matched != 1 {
		t.Fatalf("expected matched=1, got %d", result.Matched)
	}
	if len(result.MissingLinks) != 0 {
		t.Fatalf("expected 0 missing links, got %d", len(result.MissingLinks))
	}
	if len(result.UnexpectedLinks) != 1 {
		t.Fatalf("expected 1 unexpected link, got %d", len(result.UnexpectedLinks))
	}

	// 验证意外链路的原因描述包含"设备对"关键词
	unexpected := result.UnexpectedLinks[0]
	if unexpected.ADeviceName != "10.0.0.1" || unexpected.BDeviceName != "10.0.0.2" {
		t.Errorf("expected unexpected link between 10.0.0.1 and 10.0.0.2, got %s <-> %s",
			unexpected.ADeviceName, unexpected.BDeviceName)
	}
	// 原因应包含"设备对"或"额外链路"等关键词
	if !strings.Contains(unexpected.Reason, "设备对") && !strings.Contains(unexpected.Reason, "额外链路") {
		t.Errorf("unexpected link reason should mention '设备对' or '额外链路', got: %s", unexpected.Reason)
	}
}

// TestCompare_TwoPassPreventsDoubleConsumption 验证两趟匹配：
// 同设备对规划 2 条链路（第 1 条缺失，第 2 条精确命中），实际仅有第 2 条边时，
// 绝不能因第 1 条模糊匹配先消费了实际边、第 2 条精确匹配又重复消费，导致掩盖 missing_link。
func TestCompare_TwoPassPreventsDoubleConsumption(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open db failed: %v", err)
	}
	if err := db.AutoMigrate(
		&taskexec.TaskRunDevice{},
		&taskexec.TaskTopologyEdge{},
		&models.PlanFile{},
		&models.PlannedLink{},
		&models.DiffReport{},
		&models.DiffItem{},
	); err != nil {
		t.Fatalf("migrate failed: %v", err)
	}

	plan := models.PlanFile{FileName: "twopass.csv", FilePath: "twopass.csv", TotalLinks: 2}
	if err := db.Create(&plan).Error; err != nil {
		t.Fatalf("create plan failed: %v", err)
	}
	planID := "1"

	// 规划第 1 条（实际缺失）
	if err := db.Create(&models.PlannedLink{
		PlanFileID:  planID,
		ADeviceName: "Core1",
		AMgmtIP:     "10.0.0.1",
		AIf:         "GE1/0/1",
		BDeviceName: "Agg1",
		BMgmtIP:     "10.0.0.2",
		BIf:         "GE1/0/1",
		NormAIf:     "GE1/0/1",
		NormBIf:     "GE1/0/1",
	}).Error; err != nil {
		t.Fatalf("create planned link 1 failed: %v", err)
	}
	// 规划第 2 条（实际精确存在）
	if err := db.Create(&models.PlannedLink{
		PlanFileID:  planID,
		ADeviceName: "Core1",
		AMgmtIP:     "10.0.0.1",
		AIf:         "GE1/0/2",
		BDeviceName: "Agg1",
		BMgmtIP:     "10.0.0.2",
		BIf:         "GE1/0/2",
		NormAIf:     "GE1/0/2",
		NormBIf:     "GE1/0/2",
	}).Error; err != nil {
		t.Fatalf("create planned link 2 failed: %v", err)
	}

	for _, dev := range []taskexec.TaskRunDevice{
		{TaskRunID: "run-2p", DeviceIP: "10.0.0.1", MgmtIP: "10.0.0.1", Hostname: "Core1", NormalizedName: "CORE1", Status: "success"},
		{TaskRunID: "run-2p", DeviceIP: "10.0.0.2", MgmtIP: "10.0.0.2", Hostname: "Agg1", NormalizedName: "AGG1", Status: "success"},
	} {
		if err := db.Create(&dev).Error; err != nil {
			t.Fatalf("create device failed: %v", err)
		}
	}

	// 实际拓扑仅有 GE1/0/2 <-> GE1/0/2
	if err := db.Create(&taskexec.TaskTopologyEdge{
		ID:        "edge-ge2",
		TaskRunID: "run-2p",
		ADeviceID: "10.0.0.1",
		AIf:       "GE1/0/2",
		BDeviceID: "10.0.0.2",
		BIf:       "GE1/0/2",
		EdgeType:  "physical",
		Status:    "confirmed",
	}).Error; err != nil {
		t.Fatalf("create edge failed: %v", err)
	}

	svc := NewService(db)
	res, err := svc.CompareByRunID("run-2p", planID)
	if err != nil {
		t.Fatalf("CompareByRunID failed: %v", err)
	}
	if res.Matched != 1 {
		t.Fatalf("expected Matched=1, got %d", res.Matched)
	}
	if len(res.MissingLinks) != 1 {
		t.Fatalf("expected 1 missing_link, got %d (inconsistent=%d, unexpected=%d)", len(res.MissingLinks), len(res.InconsistentItems), len(res.UnexpectedLinks))
	}
	if len(res.InconsistentItems) != 0 || len(res.UnexpectedLinks) != 0 {
		t.Fatalf("expected 0 inconsistent & 0 unexpected, got inconsistent=%d unexpected=%d", len(res.InconsistentItems), len(res.UnexpectedLinks))
	}
}

func TestExportDiffReportCSV_FormulaInjectionNeutralized(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open db failed: %v", err)
	}
	if err := db.AutoMigrate(&models.DiffReport{}, &models.DiffItem{}); err != nil {
		t.Fatalf("migrate failed: %v", err)
	}

	report := models.DiffReport{ID: "rep_csv_inj", TaskID: "t1", PlanFileID: "1", MissingLinks: 1}
	if err := db.Create(&report).Error; err != nil {
		t.Fatalf("create report failed: %v", err)
	}
	if err := db.Create(&models.DiffItem{
		ReportID:    report.ID,
		DiffType:    "missing_link",
		ADeviceName: "+1+1",
		AIf:         "-2+3",
		BDeviceName: "@SUM(1,2)",
		BIf:         "GE0/0/1",
		ExpectedIf:  "\t=1+1",
		Reason:      "=CMD|' /C calc'!A0",
	}).Error; err != nil {
		t.Fatalf("create item failed: %v", err)
	}

	targetPath := filepath.Join(t.TempDir(), "diff.csv")
	svc := NewService(db)
	outPath, err := svc.ExportDiffReport(report.ID, "csv", targetPath)
	if err != nil {
		t.Fatalf("export csv failed: %v", err)
	}

	data, err := os.ReadFile(outPath)
	if err != nil {
		t.Fatalf("read csv failed: %v", err)
	}
	text := strings.TrimPrefix(string(data), "\xEF\xBB\xBF")
	rows, err := csv.NewReader(strings.NewReader(text)).ReadAll()
	if err != nil {
		t.Fatalf("parse csv failed: %v", err)
	}
	if len(rows) != 2 {
		t.Fatalf("expected 2 csv rows, got %d", len(rows))
	}
	row := rows[1]
	// 列序: 差异类型(0), 源设备IP(1), 源接口(2), 目的设备IP(3), 目的接口(4), 预期接口(5), 实际接口(6), 原因说明(7)
	for _, idx := range []int{1, 2, 3, 5, 7} {
		if !strings.HasPrefix(row[idx], "'") {
			t.Errorf("col %d (%q) should be neutralized with leading single quote", idx, row[idx])
		}
	}
}
