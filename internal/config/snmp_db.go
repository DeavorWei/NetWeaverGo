// Package config 提供应用配置和数据库初始化
// snmp_db.go 管理 SNMP 独立数据库（仅存储查询凭据）的初始化和生命周期
package config

import (
	"fmt"

	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
	gormlogger "gorm.io/gorm/logger"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

// SNMPDB SNMP 专用数据库连接（独立于主数据库，仅存储 snmp_credentials）
var SNMPDB *gorm.DB

// InitSNMPDB 初始化 SNMP 专用数据库
// 与主库完全独立，使用相同的 SQLite 优化参数
func InitSNMPDB(dbPath string) error {
	db, err := OpenSNMPDB(dbPath)
	if err != nil {
		return err
	}
	SNMPDB = db
	return nil
}

// OpenSNMPDB 仅打开 SNMP 独立库，不迁移或设置全局实例。
func OpenSNMPDB(dbPath string) (*gorm.DB, error) {
	dsn := dbPath + "?_journal=WAL&_busy_timeout=5000&_cache_size=-64000&_foreign_keys=1&_synchronous=NORMAL&_mmap_size=268435456&_temp_store=2"

	db, err := gorm.Open(sqlite.Open(dsn), &gorm.Config{
		Logger:                 gormlogger.Default.LogMode(gormlogger.Silent), // 静默GORM日志，避免输出到控制台
		SkipDefaultTransaction: true,
		PrepareStmt:            true,
	})
	if err != nil {
		logger.Error("SNMP-DB", "-", "打开 SNMP 数据库失败: path=%s, err=%v", dbPath, err)
		return nil, fmt.Errorf("SNMP 数据库连接失败: %w", err)
	}

	sqlDB, err := db.DB()
	if err != nil {
		logger.Error("SNMP-DB", "-", "获取 SNMP 数据库底层连接失败: path=%s, err=%v", dbPath, err)
		return nil, fmt.Errorf("获取 SNMP 数据库底层连接失败: %w", err)
	}
	sqlDB.SetMaxOpenConns(10)
	sqlDB.SetMaxIdleConns(5)

	logger.Debug("SNMP-DB", "-", "SNMP 数据库已打开: path=%s, maxOpen=10, maxIdle=5", dbPath)
	return db, nil
}

// AutoMigrateSNMP 自动迁移 SNMP 数据表结构
func AutoMigrateSNMP() error {
	return MigrateSNMPDB(SNMPDB)
}

// MigrateSNMPDB 迁移显式传入的 SNMP 数据库。
func MigrateSNMPDB(db *gorm.DB) error {
	if db == nil {
		return fmt.Errorf("SNMP 数据库未初始化")
	}

	if err := db.AutoMigrate(&models.SNMPCredential{}); err != nil {
		return fmt.Errorf("SNMP 数据表迁移失败: %v", err)
	}

	logger.Info("SNMP-DB", "-", "SNMP 数据库迁移完成")
	return nil
}

// CloseSNMPDB 关闭 SNMP 数据库连接
func CloseSNMPDB() error {
	if SNMPDB != nil {
		sqlDB, err := SNMPDB.DB()
		if err != nil {
			logger.Error("SNMP-DB", "-", "获取 SNMP 底层连接失败，无法关闭: %v", err)
			return err
		}
		if err := sqlDB.Close(); err != nil {
			logger.Error("SNMP-DB", "-", "关闭 SNMP 数据库连接失败: %v", err)
			return err
		}
		logger.Debug("SNMP-DB", "-", "SNMP 数据库连接已关闭")
	}
	return nil
}
