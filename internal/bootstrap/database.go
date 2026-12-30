// Package bootstrap 集中管理应用启动装配与数据库生命周期。
package bootstrap

import (
	"errors"
	"fmt"
	"time"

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
	targets := []struct {
		name string
		db   *gorm.DB
	}{
		{name: "SNMP", db: dbs.SNMP},
		{name: "Main", db: dbs.Main},
	}
	for _, target := range targets {
		if target.db == nil {
			continue
		}
		sqlDB, err := target.db.DB()
		if err == nil {
			err = sqlDB.Close()
		}
		if err != nil {
			logger.Error("Bootstrap", "-", "关闭 %s 数据库失败: %v", target.name, err)
			errs = append(errs, err)
		}
	}
	if config.GetDB() == dbs.Main {
		config.SetDB(nil)
	}
	if config.SNMPDB == dbs.SNMP {
		config.SNMPDB = nil
	}
	logger.Info("Bootstrap", "-", "数据库连接已关闭")
	return errors.Join(errs...)
}

// InitDatabases 固化备份、迁移、版本提交、种子及运行时配置的启动顺序。
func InitDatabases(pm *config.PathManager) (_ *Databases, err error) {
	if pm == nil {
		err = fmt.Errorf("路径管理器不能为空")
		logger.Error("Bootstrap", "-", "数据库初始化失败: phase=validate, err=%v", err)
		return nil, err
	}
	start := time.Now()
	if err := pm.EnsureDirectories(); err != nil {
		logger.Error("Bootstrap", "-", "数据库初始化失败: phase=ensure_dirs, path=%s, err=%v", pm.GetStorageRoot(), err)
		return nil, fmt.Errorf("初始化存储目录失败: %w", err)
	}
	dbPath := pm.GetDBPath()
	isExisting := config.IsExistingDatabaseFile(dbPath)
	logger.Info("Bootstrap", "-", "开始初始化数据库: mainDB=%s, existing=%t", dbPath, isExisting)

	mainDB, err := config.OpenMainDB(dbPath)
	if err != nil {
		logger.Error("Bootstrap", "-", "数据库初始化失败: phase=open_main_db, path=%s, err=%v", dbPath, err)
		return nil, err
	}
	logger.Debug("Bootstrap", "-", "数据库初始化阶段完成: phase=open_main_db, path=%s", dbPath)

	dbs := &Databases{Main: mainDB}
	defer func() {
		if err != nil {
			if closeErr := dbs.Close(); closeErr != nil {
				logger.Warn("Bootstrap", "-", "数据库初始化失败后回滚关闭连接失败: %v", closeErr)
				err = errors.Join(err, closeErr)
			}
		}
	}()
	config.SetDB(mainDB) // 过渡期兼容，业务逐步改为显式注入。
	if _, backupErr := config.EnsurePreUpgradeBackup(mainDB, dbPath, isExisting); backupErr != nil {
		logger.Warn("Bootstrap", "-", "升级前自动备份未完成（不阻断启动）: %v", backupErr)
	}
	if err := config.MigrateMainDB(mainDB); err != nil {
		logger.Error("Bootstrap", "-", "数据库初始化失败: phase=migrate_main_db, path=%s, err=%v", dbPath, err)
		return nil, err
	}
	logger.Debug("Bootstrap", "-", "数据库初始化阶段完成: phase=migrate_main_db")

	if err := taskexec.AutoMigrate(mainDB); err != nil {
		logger.Error("Bootstrap", "-", "数据库初始化失败: phase=migrate_taskexec, path=%s, err=%v", dbPath, err)
		return nil, fmt.Errorf("统一运行时数据库迁移失败: %w", err)
	}
	logger.Debug("Bootstrap", "-", "数据库初始化阶段完成: phase=migrate_taskexec")

	// 两阶段提交：所有主库迁移成功后才写版本，失败启动不得提前标记。
	if err := config.CommitPreUpgradeBackupVersion(mainDB); err != nil {
		logger.Warn("Bootstrap", "-", "提交升级前备份版本标记失败（不影响运行）: %v", err)
	}
	SeedAll(mainDB)

	snmpDBPath := pm.GetSNMPDBPath()
	snmpDB, err := config.OpenSNMPDB(snmpDBPath)
	if err != nil {
		logger.Error("Bootstrap", "-", "数据库初始化失败: phase=open_snmp_db, path=%s, err=%v", snmpDBPath, err)
		return nil, err
	}
	dbs.SNMP = snmpDB
	if err := config.MigrateSNMPDB(snmpDB); err != nil {
		logger.Error("Bootstrap", "-", "数据库初始化失败: phase=migrate_snmp_db, path=%s, err=%v", snmpDBPath, err)
		return nil, err
	}
	config.SNMPDB = snmpDB
	logger.Info("Bootstrap", "-", "SNMP 数据库已初始化: %s", snmpDBPath)

	if err := config.InitRuntimeManager(mainDB); err != nil {
		logger.Error("Bootstrap", "-", "数据库初始化失败: phase=init_runtime_manager, path=%s, err=%v", dbPath, err)
		return nil, fmt.Errorf("运行时配置管理器初始化失败: %w", err)
	}
	logger.Debug("Bootstrap", "-", "数据库初始化阶段完成: phase=init_runtime_manager")

	executor.InitGlobalRiskValidator(mainDB)
	bizcompare.InitGlobalSnapshotStore(mainDB)
	logger.Info("Bootstrap", "-", "数据库初始化完成: elapsed=%s", time.Since(start))
	return dbs, nil
}
