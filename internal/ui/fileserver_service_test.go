package ui

import (
	"testing"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func openTestFileServerDB(t *testing.T) *gorm.DB {
	t.Helper()
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatalf("open in-memory sqlite failed: %v", err)
	}
	if err := db.AutoMigrate(&models.FileServerConfig{}); err != nil {
		t.Fatalf("auto migrate FileServerConfig failed: %v", err)
	}
	return db
}

func TestFileServerServiceNormalizesLegacyBindHosts(t *testing.T) {
	db := openTestFileServerDB(t)
	svc := NewFileServerService(db)

	seed := []models.FileServerConfig{
		{Protocol: "sftp", BindHost: "127.0.0.1", Port: 2222, HomeDir: t.TempDir(), Username: "huawei", Password: "Huawei@5tgb", AllowGet: true},
		{Protocol: "ftp", BindHost: "", Port: 2121, HomeDir: t.TempDir(), Username: "huawei", Password: "Huawei@5tgb", AllowGet: true},
		{Protocol: "tftp", BindHost: "localhost", Port: 6969, HomeDir: t.TempDir(), AllowGet: true},
		{Protocol: "http", BindHost: "127.0.0.1", Port: 8080, HomeDir: t.TempDir(), AllowGet: true},
	}
	for i := range seed {
		if err := db.Create(&seed[i]).Error; err != nil {
			t.Fatalf("seed %s failed: %v", seed[i].Protocol, err)
		}
	}

	// 启动迁移应将所有历史记录统一为 0.0.0.0
	svc.normalizePersistedBindHosts()

	for _, proto := range []string{"sftp", "ftp", "tftp", "http"} {
		cfg, err := svc.GetServerConfig(proto)
		if err != nil {
			t.Fatalf("GetServerConfig(%s) failed: %v", proto, err)
		}
		if cfg.BindHost != "0.0.0.0" {
			t.Fatalf("GetServerConfig(%s).BindHost = %q, want 0.0.0.0", proto, cfg.BindHost)
		}
	}

	// 即使后续数据库中出现 127.0.0.1，GetServerConfig 也会自动纠正并写回
	if err := db.Model(&models.FileServerConfig{}).Where("protocol = ?", "sftp").Update("bind_host", "127.0.0.1").Error; err != nil {
		t.Fatalf("force legacy bind_host failed: %v", err)
	}
	cfg, err := svc.GetServerConfig("sftp")
	if err != nil {
		t.Fatalf("GetServerConfig(sftp) failed: %v", err)
	}
	if cfg.BindHost != "0.0.0.0" {
		t.Fatalf("GetServerConfig(sftp).BindHost = %q, want 0.0.0.0", cfg.BindHost)
	}

	var persisted models.FileServerConfig
	if err := db.Where("protocol = ?", "sftp").First(&persisted).Error; err != nil {
		t.Fatalf("query persisted sftp config failed: %v", err)
	}
	if persisted.BindHost != "0.0.0.0" {
		t.Fatalf("persisted BindHost = %q, want 0.0.0.0", persisted.BindHost)
	}

	// SaveServerConfig 始终强制保存为 0.0.0.0
	cfg.BindHost = "127.0.0.1"
	if err := svc.SaveServerConfig(*cfg); err != nil {
		t.Fatalf("SaveServerConfig failed: %v", err)
	}
	if err := db.Where("protocol = ?", "sftp").First(&persisted).Error; err != nil {
		t.Fatalf("query persisted sftp config after save failed: %v", err)
	}
	if persisted.BindHost != "0.0.0.0" {
		t.Fatalf("persisted BindHost after SaveServerConfig = %q, want 0.0.0.0", persisted.BindHost)
	}
}

func TestFileServerServiceGetLocalAddresses(t *testing.T) {
	db := openTestFileServerDB(t)
	svc := NewFileServerService(db)

	addrs, err := svc.GetLocalAddresses()
	if err != nil {
		t.Fatalf("GetLocalAddresses failed: %v", err)
	}
	if len(addrs) == 0 {
		t.Fatal("GetLocalAddresses returned empty slice")
	}

	hasLoopback := false
	for _, item := range addrs {
		if item.IP == "127.0.0.1" && item.IsLoopback {
			hasLoopback = true
			break
		}
	}
	if !hasLoopback {
		t.Fatalf("GetLocalAddresses missing 127.0.0.1 loopback entry: %+v", addrs)
	}
}
