// Package bootstrap 集中管理应用启动装配与数据库生命周期。
package bootstrap

import (
	"errors"
	"fmt"

	"github.com/NetWeaverGo/core/internal/bizcompare"
	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"gorm.io/gorm"
)

// Databases 持有应用主库和 SNMP 独立库。
type Databases struct {
	Main *gorm.DB
	SNMP *gorm.DB
}

// Close 关闭所有已打开的数据库，即使其中一个关闭失败也继续关闭另一个。
func (dbs *Databases) Close() error {
	if dbs == nil {
		return nil
	}
	var errs []error
	for _, db := range []*gorm.DB{dbs.SNMP, dbs.Main} {
		if db == nil {
			continue
		}
		sqlDB, err := db.DB()
		if err == nil {
			err = sqlDB.Close()
		}
		if err != nil {
			errs = append(errs, err)
		}
	}
	if config.GetDB() == dbs.Main {
		config.SetDB(nil)
	}
	if config.SNMPDB == dbs.SNMP {
		config.SNMPDB = nil
	}
	return errors.Join(errs...)
}

// InitDatabases 固化备份、迁移、版本提交、种子及运行时配置的启动顺序。
func InitDatabases(pm *config.PathManager) (_ *Databases, err error) {
	if pm == nil {
		return nil, fmt.Errorf("路径管理器不能为空")
	}
	if err := pm.EnsureDirectories(); err != nil {
		return nil, fmt.Errorf("初始化存储目录失败: %w", err)
	}
	dbPath := pm.GetDBPath()
	isExisting := config.IsExistingDatabaseFile(dbPath)
	mainDB, err := config.OpenMainDB(dbPath)
	if err != nil {
		return nil, err
	}
	dbs := &Databases{Main: mainDB}
	defer func() {
		if err != nil {
			err = errors.Join(err, dbs.Close())
		}
	}()
	config.SetDB(mainDB) // 过渡期兼容，业务逐步改为显式注入。
	if _, backupErr := config.EnsurePreUpgradeBackup(mainDB, dbPath, isExisting); backupErr != nil {
		logger.Warn("Bootstrap", "-", "升级前自动备份未完成（不阻断启动）: %v", backupErr)
	}
	if err := config.MigrateMainDB(mainDB); err != nil {
		return nil, err
	}
	if err := taskexec.AutoMigrate(mainDB); err != nil {
		return nil, fmt.Errorf("统一运行时数据库迁移失败: %w", err)
	}
	// 两阶段提交：所有主库迁移成功后才写版本，失败启动不得提前标记。
	if err := config.CommitPreUpgradeBackupVersion(mainDB); err != nil {
		logger.Warn("Bootstrap", "-", "提交升级前备份版本标记失败（不影响运行）: %v", err)
	}
	SeedAll(mainDB)
	snmpDB, err := config.OpenSNMPDB(pm.GetSNMPDBPath())
	if err != nil {
		return nil, err
	}
	dbs.SNMP = snmpDB
	if err := config.MigrateSNMPDB(snmpDB); err != nil {
		return nil, err
	}
	config.SNMPDB = snmpDB
	logger.Info("Bootstrap", "-", "SNMP 数据库已初始化: %s", pm.GetSNMPDBPath())
	if err := config.InitRuntimeManager(mainDB); err != nil {
		return nil, fmt.Errorf("运行时配置管理器初始化失败: %w", err)
	}
	executor.InitGlobalRiskValidator(mainDB)
	bizcompare.InitGlobalSnapshotStore(mainDB)
	return dbs, nil
}
