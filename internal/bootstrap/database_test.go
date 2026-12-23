package bootstrap

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/taskexec"
)

func TestInitDatabases(t *testing.T) {
	root := t.TempDir()
	pm := &config.PathManager{
		WorkDir: root, StorageRoot: root, DefaultStorageRoot: root,
		DBDir: filepath.Join(root, "db"), DBPath: filepath.Join(root, "db", "main.db"),
		SNMPDBPath: filepath.Join(root, "db", "snmp.db"),
		AppLogDir:  filepath.Join(root, "logs"), FrontendLogDir: filepath.Join(root, "logs"),
		BackupConfigDir: filepath.Join(root, "backup", "config"),
		DBBackupDir:     filepath.Join(root, "backup", "db"),
		SSHDir:          filepath.Join(root, "ssh"), TopologyRawDir: filepath.Join(root, "topology", "raw"),
	}
	previousMain, previousSNMP := config.GetDB(), config.SNMPDB
	t.Cleanup(func() {
		config.SetDB(previousMain)
		config.SNMPDB = previousSNMP
	})
	dbs, err := InitDatabases(pm)
	if err != nil {
		t.Fatalf("InitDatabases: %v", err)
	}
	t.Cleanup(func() {
		if err := dbs.Close(); err != nil {
			t.Errorf("Close: %v", err)
		}
	})
	if dbs.Main == nil || dbs.SNMP == nil || dbs.Main == dbs.SNMP {
		t.Fatal("主库与 SNMP 库必须独立初始化")
	}
	if config.GetDB() != dbs.Main || config.SNMPDB != dbs.SNMP {
		t.Fatal("过渡期全局连接未同步")
	}
	for _, path := range []string{pm.GetDBPath(), pm.GetSNMPDBPath()} {
		if info, err := os.Stat(path); err != nil || info.Size() == 0 {
			t.Errorf("数据库文件未写入 %s: %v", path, err)
		}
	}
	if !dbs.SNMP.Migrator().HasTable(&models.SNMPCredential{}) {
		t.Error("SNMP 凭据表未迁移")
	}
	if !dbs.Main.Migrator().HasTable(&taskexec.TaskRun{}) {
		t.Error("taskexec 表未迁移")
	}
	for _, model := range []interface{}{
		&models.RiskCommand{}, &models.BOMWatchlistItem{},
		&models.InspectionTemplate{}, &models.InspectionItem{}, &models.InspectionItemText{},
		&models.DeviceCapability{}, &models.AlarmRule{}, &models.OpticalCheckRule{},
	} {
		var count int64
		if err := dbs.Main.Model(model).Count(&count).Error; err != nil || count == 0 {
			t.Errorf("种子未写入 %T: count=%d, err=%v", model, count, err)
		}
	}
	var version models.RuntimeSetting
	if err := dbs.Main.Where("key = ?", "last_backup_version").First(&version).Error; err != nil || version.Value == "" {
		t.Errorf("迁移成功后未提交备份版本标记: %+v, %v", version, err)
	}
}
