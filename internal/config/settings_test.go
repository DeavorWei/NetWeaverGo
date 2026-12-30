package config

import (
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func setupTestDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("创建内存数据库失败: %v", err)
	}
	if err := db.AutoMigrate(&models.GlobalSettings{}); err != nil {
		t.Fatalf("数据库迁移失败: %v", err)
	}
	oldDB := DB
	DB = db
	t.Cleanup(func() {
		DB = oldDB
		settingsMu.Lock()
		cachedSettings = nil
		settingsMu.Unlock()
	})
	return db
}

// TestGetGlobalSettings_NoDeadlock 验证缓存为空时调用 GetGlobalSettings 绝不死锁
func TestGetGlobalSettings_NoDeadlock(t *testing.T) {
	setupTestDB(t)

	// 强制清空缓存模拟冷启动
	settingsMu.Lock()
	cachedSettings = nil
	settingsMu.Unlock()

	// 此时 cachedSettings=nil，必须能无死锁从 DB 初始化并返回设置
	st := GetGlobalSettings()
	if st == nil {
		t.Fatal("GetGlobalSettings 返回 nil")
	}
	if st.RiskCommandMode != "warn" {
		t.Errorf("默认 RiskCommandMode 期望 warn，得到 %s", st.RiskCommandMode)
	}

	// 再次调用（走缓存路径）
	st2 := GetGlobalSettings()
	if st2 == nil || st2.RiskCommandMode != "warn" {
		t.Fatal("从缓存读取设置异常")
	}
}

// TestGetGlobalSettings_Concurrency 并发读写压力测试
func TestGetGlobalSettings_Concurrency(t *testing.T) {
	setupTestDB(t)

	var wg sync.WaitGroup
	for i := 0; i < 20; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			st := GetGlobalSettings()
			if st == nil {
				t.Errorf("并发获取设置得到 nil")
				return
			}
			if idx%3 == 0 {
				newSt := *st
				newSt.CommandTimeout = "45s"
				SetGlobalSettings(newSt)
			}
		}(i)
	}
	wg.Wait()

	finalSt := GetGlobalSettings()
	if finalSt == nil {
		t.Fatal("最终设置不应为 nil")
	}
}

func TestLogRetentionSettings_DefaultsZeroAndCleanup(t *testing.T) {
	setupTestDB(t)

	origPolicy := logger.GetLogRetentionPolicy()
	origLogPath := logger.GetGlobalLogPath()
	tempDir := t.TempDir()
	testAppLog := filepath.Join(tempDir, "logs", "app.log")
	if err := logger.InitGlobalLogger(testAppLog); err != nil {
		t.Fatalf("InitGlobalLogger 失败: %v", err)
	}
	t.Cleanup(func() {
		_ = logger.CloseGlobalLogger()
		_ = logger.ReconfigureGlobalLogger(origLogPath)
		logger.SetLogRetentionPolicy(origPolicy)
	})

	// 1. 冷启动默认应为 30 天 / 200 MB
	st, isNew, err := LoadSettings()
	if err != nil {
		t.Fatalf("LoadSettings 失败: %v", err)
	}
	if !isNew {
		t.Fatalf("期望首次加载返回 isNew=true")
	}
	if st.LogRetentionDays != 30 || st.LogMaxArchiveSizeMB != 200 {
		t.Fatalf("默认日志保留策略错误: days=%d, maxMB=%d", st.LogRetentionDays, st.LogMaxArchiveSizeMB)
	}

	// 准备一条 15 天前的历史归档日志
	archiveDir := logger.ResolveLogArchiveDir(testAppLog)
	oldArchive := filepath.Join(archiveDir, "app_20261215_120000.log")
	if err := os.WriteFile(oldArchive, []byte("old log data\n"), 0640); err != nil {
		t.Fatalf("写入历史日志失败: %v", err)
	}
	fifteenDaysAgo := time.Now().AddDate(0, 0, -15)
	if err := os.Chtimes(oldArchive, fifteenDaysAgo, fifteenDaysAgo); err != nil {
		t.Fatalf("设置历史日志时间失败: %v", err)
	}

	// 2. 将保存周期改为 7 天并保存，应热生效并立刻清理 15 天前的日志
	updated := *st
	updated.StorageRoot = GetPathManager().GetStorageRoot()
	updated.LogRetentionDays = 7
	updated.LogMaxArchiveSizeMB = 0
	if err := SaveSettings(updated); err != nil {
		t.Fatalf("SaveSettings 失败: %v", err)
	}
	if got := logger.GetLogRetentionPolicy(); got.RetentionDays != 7 || got.MaxArchiveSizeMB != 0 {
		t.Fatalf("热生效策略不匹配: %+v", got)
	}
	if _, err := os.Stat(oldArchive); !os.IsNotExist(err) {
		t.Fatalf("期望 15 天前的归档日志已被清理，stat err=%v", err)
	}

	// 3. 显式保存 0/0（永久保留/不限总大小），重新从数据库加载也应保留 0/0
	updated.LogRetentionDays = 0
	updated.LogMaxArchiveSizeMB = 0
	if err := SaveSettings(updated); err != nil {
		t.Fatalf("SaveSettings(0/0) 失败: %v", err)
	}
	reloaded, _, err := LoadSettings()
	if err != nil {
		t.Fatalf("重新 LoadSettings 失败: %v", err)
	}
	if reloaded.LogRetentionDays != 0 || reloaded.LogMaxArchiveSizeMB != 0 {
		t.Fatalf("期望 0/0 被保留，得到 days=%d, maxMB=%d", reloaded.LogRetentionDays, reloaded.LogMaxArchiveSizeMB)
	}
}
