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

func TestSnapshotStore_PhaseIsolationListMergeAndDBError(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(":memory:"), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, err := db.DB()
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })

	// 1. 表未迁移时，SaveSnapshot 必须透传 DB 写入错误而非静默吞掉
	unmigratedSnap := NewDeviceSnapshot("run-err", "10.0.0.1", "CE", "scene", "before")
	if err := NewSnapshotStore(db).SaveSnapshot(unmigratedSnap); err == nil {
		t.Fatal("未建表时 SaveSnapshot 应透传 DB 写入错误")
	}

	if err := db.AutoMigrate(&models.BizSnapshot{}); err != nil {
		t.Fatal(err)
	}

	store := NewSnapshotStore(db)

	// 2. 同 runID + 同 deviceIP 的 before 与 after 快照不得互相覆盖
	before1 := NewDeviceSnapshot("run-phase", "10.0.0.1", "CE", "scene", "before")
	before1.AddItem("bgp", "route", "100")
	after1 := NewDeviceSnapshot("run-phase", "10.0.0.1", "CE", "scene", "after")
	after1.AddItem("bgp", "route", "90")
	before2 := NewDeviceSnapshot("run-phase", "10.0.0.2", "CE", "scene", "before")
	before2.AddItem("bgp", "route", "200")

	for _, s := range []*DeviceSnapshot{before1, after1, before2} {
		if err := store.SaveSnapshot(s); err != nil {
			t.Fatalf("SaveSnapshot failed: %v", err)
		}
	}

	gotBefore, err := store.GetSnapshotByPhase("run-phase", "10.0.0.1", "before")
	if err != nil || gotBefore.Items["bgp"].Value != "100" {
		t.Fatalf("GetSnapshotByPhase(before) mismatch: snap=%+v err=%v", gotBefore, err)
	}
	gotAfter, err := store.GetSnapshotByPhase("run-phase", "10.0.0.1", "after")
	if err != nil || gotAfter.Items["bgp"].Value != "90" {
		t.Fatalf("GetSnapshotByPhase(after) mismatch: snap=%+v err=%v", gotAfter, err)
	}

	// 3. 新 store 实例仅通过 GetSnapshot 缓存了单台设备，再调用 ListSnapshots 时必须以 DB 为准合并返回全部设备（不截断）
	freshStore := NewSnapshotStore(db)
	if _, err := freshStore.GetSnapshotByPhase("run-phase", "10.0.0.1", "before"); err != nil {
		t.Fatalf("warm cache failed: %v", err)
	}
	all, err := freshStore.ListSnapshots("run-phase")
	if err != nil {
		t.Fatalf("ListSnapshots failed: %v", err)
	}
	if len(all) != 3 {
		t.Fatalf("ListSnapshots 应返回 DB 中全部 3 条快照（before1/after1/before2），实际 %d", len(all))
	}

	onlyBefore, err := freshStore.ListSnapshotsByPhase("run-phase", "before")
	if err != nil || len(onlyBefore) != 2 {
		t.Fatalf("ListSnapshotsByPhase(before) 应返回 2 条快照，实际 %d err=%v", len(onlyBefore), err)
	}
}
