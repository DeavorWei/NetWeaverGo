package executor

import (
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestRiskValidatorExplicitDB(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	sqlDB.SetMaxOpenConns(1)
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&models.RiskCommand{}, &models.RiskTrustEntry{}, &models.RiskCommandLog{}); err != nil {
		t.Fatal(err)
	}
	rule := models.RiskCommand{Pattern: "^explicit-db-command$", Vendor: "*", Enabled: true, Action: models.RiskActionBlock}
	if err := db.Create(&rule).Error; err != nil {
		t.Fatal(err)
	}
	trust := models.RiskTrustEntry{Pattern: "^explicit-db-trusted$", ExpiresAt: time.Now().Add(time.Hour)}
	if err := db.Create(&trust).Error; err != nil {
		t.Fatal(err)
	}
	v := NewRiskValidator(db)
	if matched, action := v.Validate("explicit-db-command", "test"); matched == nil || action != models.RiskActionBlock {
		t.Fatal("未从注入的数据库加载风险规则")
	}
	if ok, _ := v.CheckTrust("explicit-db-trusted"); !ok {
		t.Fatal("未从注入的数据库加载信任清单")
	}
	written := make(chan struct{}, 1)
	if err := db.Callback().Create().After("gorm:create").Register("test:risk_audit", func(tx *gorm.DB) {
		if tx.Statement.Table == "risk_command_logs" {
			written <- struct{}{}
		}
	}); err != nil {
		t.Fatal(err)
	}
	v.RecordRiskLog(models.RiskCommandLog{RunID: "explicit-db", Command: "explicit-db-command"})
	select {
	case <-written:
	case <-time.After(5 * time.Second):
		t.Fatal("审计日志未写入注入的数据库")
	}
	var count int64
	if err := db.Model(&models.RiskCommandLog{}).Where("run_id = ?", "explicit-db").Count(&count).Error; err != nil || count != 1 {
		t.Fatalf("审计落库: count=%d err=%v", count, err)
	}
}
