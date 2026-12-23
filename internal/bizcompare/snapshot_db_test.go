package bizcompare

import (
	"testing"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/glebarez/sqlite"
	"gorm.io/gorm"
)

func TestSnapshotStoreExplicitDB(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.AutoMigrate(&models.BizSnapshot{}); err != nil {
		t.Fatal(err)
	}
	snap := NewDeviceSnapshot("explicit-db", "192.0.2.1", "test", "scene", "before")
	snap.AddItem("item", "test", "value")
	if err := NewSnapshotStore(db).SaveSnapshot(snap); err != nil {
		t.Fatal(err)
	}
	// 新实例没有内存缓存，必须从注入的数据库恢复。
	got, err := NewSnapshotStore(db).GetSnapshot(snap.RunID, snap.DeviceIP)
	if err != nil || got.Items["item"].Value != "value" {
		t.Fatalf("GetSnapshot: snap=%+v err=%v", got, err)
	}
	all, err := NewSnapshotStore(db).ListSnapshots(snap.RunID)
	if err != nil || len(all) != 1 {
		t.Fatalf("ListSnapshots: count=%d err=%v", len(all), err)
	}
	if _, err := NewSnapshotStore(nil).GetSnapshot(snap.RunID, snap.DeviceIP); err == nil {
		t.Fatal("内存模式不应读取其他实例的数据库")
	}
}
