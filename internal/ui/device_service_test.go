package ui

import (
	"strings"
	"testing"

	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
)

func buildTestDevice(ip string) models.DeviceAsset {
	return models.DeviceAsset{
		IP:       ip,
		Port:     22,
		Protocol: "SSH",
		Username: "admin",
		Password: "admin",
	}
}

func TestDeviceServiceAddDevices_ExpandRangeBeforeValidation(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	svc := NewDeviceServiceWithRepo(repo)

	err := svc.AddDevices([]models.DeviceAsset{buildTestDevice("192.168.58.201-202")})
	if err != nil {
		t.Fatalf("expected no error, got %v", err)
	}

	all, err := repo.FindAll()
	if err != nil {
		t.Fatalf("find all failed: %v", err)
	}
	if len(all) != 2 {
		t.Fatalf("expected 2 devices, got %d", len(all))
	}
	if all[0].IP != "192.168.58.201" || all[1].IP != "192.168.58.202" {
		t.Fatalf("unexpected expanded ips: %#v %#v", all[0].IP, all[1].IP)
	}
}

func TestDeviceServiceAddDevices_ExpandRangeWithTilde(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	svc := NewDeviceServiceWithRepo(repo)

	err := svc.AddDevices([]models.DeviceAsset{buildTestDevice("192.168.58.201~202")})
	if err != nil {
		t.Fatalf("expected no error, got %v", err)
	}

	all, err := repo.FindAll()
	if err != nil {
		t.Fatalf("find all failed: %v", err)
	}
	if len(all) != 2 {
		t.Fatalf("expected 2 devices, got %d", len(all))
	}
}

func TestDeviceServiceAddDevices_InvalidRangeFormat(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	svc := NewDeviceServiceWithRepo(repo)

	err := svc.AddDevices([]models.DeviceAsset{buildTestDevice("192.168.58.201-abc")})
	if err == nil {
		t.Fatal("expected error for invalid range format, got nil")
	}
	if !strings.Contains(err.Error(), "无法识别IP范围格式") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestDeviceServiceAddDevices_DescendingRangeRejected(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	svc := NewDeviceServiceWithRepo(repo)

	err := svc.AddDevices([]models.DeviceAsset{buildTestDevice("192.168.58.202-201")})
	if err == nil {
		t.Fatal("expected error for descending range, got nil")
	}
	if !strings.Contains(err.Error(), "起始值") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestDeviceServiceAddDevices_DuplicateAfterExpansion(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	svc := NewDeviceServiceWithRepo(repo)

	err := svc.AddDevices([]models.DeviceAsset{
		buildTestDevice("192.168.58.201-202"),
		buildTestDevice("192.168.58.202"),
	})
	if err == nil {
		t.Fatal("expected duplicate error, got nil")
	}
	if !strings.Contains(err.Error(), "重复") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func TestDeviceServiceAddDevices_DBConflict(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	repo.AddDevice(buildTestDevice("192.168.58.202"))
	svc := NewDeviceServiceWithRepo(repo)

	err := svc.AddDevices([]models.DeviceAsset{buildTestDevice("192.168.58.201-202")})
	if err == nil {
		t.Fatal("expected db conflict error, got nil")
	}
	if !strings.Contains(err.Error(), "已存在") {
		t.Fatalf("unexpected error: %v", err)
	}
}

func strPtr(v string) *string { return &v }
func intPtr(v int) *int       { return &v }
func uintPtr(v uint) *uint    { return &v }

func TestDeviceServiceBatchUpdateDeviceConnections_PartialUpdatePreservesUntouchedFields(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	d1 := buildTestDevice("10.0.0.1")
	d1.Group = "core"
	d1.Username = "alice"
	d1.Password = "secret1"
	d1.Tags = []string{"prod"}
	d1.Charset = "utf-8"
	repo.AddDevice(d1) // ID 1

	d2 := buildTestDevice("10.0.0.2")
	d2.Group = "edge"
	d2.Username = "bob"
	d2.Password = "secret2"
	d2.ConnectMode = "proxy"
	repo.AddDevice(d2) // ID 2

	d3 := buildTestDevice("10.0.0.3")
	d3.Port = 2222
	repo.AddDevice(d3) // ID 3 (unselected)

	svc := NewDeviceServiceWithRepo(repo)
	err := svc.BatchUpdateDeviceConnections(BatchUpdateDeviceConnectionRequest{
		DeviceIDs: []uint{1, 2, 1}, // duplicate ID should be deduplicated
		Protocol:  strPtr("telnet"),
		Port:      intPtr(2323),
		Charset:   strPtr("GBK"),
	})
	if err != nil {
		t.Fatalf("expected no error, got %v", err)
	}

	got1, _ := repo.FindByID(1)
	if got1.Protocol != "TELNET" || got1.Port != 2323 || got1.Charset != "gbk" {
		t.Fatalf("device 1 connection attrs not updated: %+v", got1)
	}
	if got1.Username != "alice" || got1.Password != "secret1" || got1.Group != "core" {
		t.Fatalf("device 1 untouched fields were modified: %+v", got1)
	}

	got2, _ := repo.FindByID(2)
	if got2.Protocol != "TELNET" || got2.Port != 2323 || got2.Charset != "gbk" {
		t.Fatalf("device 2 connection attrs not updated: %+v", got2)
	}
	if got2.Username != "bob" || got2.Password != "secret2" || got2.ConnectMode != "proxy" {
		t.Fatalf("device 2 untouched fields were modified: %+v", got2)
	}

	got3, _ := repo.FindByID(3)
	if got3.Protocol != "SSH" || got3.Port != 2222 {
		t.Fatalf("unselected device 3 should remain unchanged: %+v", got3)
	}
}

func TestDeviceServiceBatchUpdateDeviceConnections_ExplicitClearFields(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	d1 := buildTestDevice("10.0.1.1")
	d1.Username = "netops"
	d1.Password = "pass123"
	d1.Charset = "gb18030"
	repo.AddDevice(d1) // ID 1

	svc := NewDeviceServiceWithRepo(repo)
	err := svc.BatchUpdateDeviceConnections(BatchUpdateDeviceConnectionRequest{
		DeviceIDs: []uint{1},
		Username:  strPtr(""),
		Password:  strPtr(""),
		Charset:   strPtr(""),
	})
	if err != nil {
		t.Fatalf("expected no error, got %v", err)
	}

	got1, _ := repo.FindByID(1)
	if got1.Username != "" || got1.Password != "" || got1.Charset != "" {
		t.Fatalf("expected username, password, charset to be cleared, got: %+v", got1)
	}
}

func TestDeviceServiceBatchUpdateDeviceConnections_ConnectModeJumpHostLifecycle(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	repo.AddDevice(buildTestDevice("10.0.2.1")) // ID 1 (jump host)
	repo.AddDevice(buildTestDevice("10.0.2.2")) // ID 2 (target)
	repo.AddDevice(buildTestDevice("10.0.2.3")) // ID 3 (target)

	svc := NewDeviceServiceWithRepo(repo)

	// Switch targets to jumphost mode
	err := svc.BatchUpdateDeviceConnections(BatchUpdateDeviceConnectionRequest{
		DeviceIDs:   []uint{2, 3},
		ConnectMode: strPtr("jumphost"),
		JumpHostID:  uintPtr(1),
	})
	if err != nil {
		t.Fatalf("expected jumphost batch update to succeed, got %v", err)
	}

	for _, id := range []uint{2, 3} {
		got, _ := repo.FindByID(id)
		if got.ConnectMode != "jumphost" || got.JumpHostID == nil || *got.JumpHostID != 1 {
			t.Fatalf("device %d expected jumphost=1, got mode=%q jump=%v", id, got.ConnectMode, got.JumpHostID)
		}
	}

	// Switch targets back to direct mode -> JumpHostID must be cleared
	err = svc.BatchUpdateDeviceConnections(BatchUpdateDeviceConnectionRequest{
		DeviceIDs:   []uint{2, 3},
		ConnectMode: strPtr("direct"),
	})
	if err != nil {
		t.Fatalf("expected switch to direct to succeed, got %v", err)
	}

	for _, id := range []uint{2, 3} {
		got, _ := repo.FindByID(id)
		if got.ConnectMode != "direct" || got.JumpHostID != nil {
			t.Fatalf("device %d expected direct with nil JumpHostID, got mode=%q jump=%v", id, got.ConnectMode, got.JumpHostID)
		}
	}
}

func TestDeviceServiceBatchUpdateDeviceConnections_ValidationErrors(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	repo.AddDevice(buildTestDevice("10.0.3.1")) // ID 1
	repo.AddDevice(buildTestDevice("10.0.3.2")) // ID 2
	svc := NewDeviceServiceWithRepo(repo)

	tests := []struct {
		name    string
		req     BatchUpdateDeviceConnectionRequest
		wantErr string
	}{
		{
			name:    "empty device ids",
			req:     BatchUpdateDeviceConnectionRequest{Port: intPtr(22)},
			wantErr: "至少一台设备",
		},
		{
			name:    "no attributes selected",
			req:     BatchUpdateDeviceConnectionRequest{DeviceIDs: []uint{1}},
			wantErr: "至少选择一项",
		},
		{
			name:    "invalid protocol",
			req:     BatchUpdateDeviceConnectionRequest{DeviceIDs: []uint{1}, Protocol: strPtr("HTTP")},
			wantErr: "无效的协议",
		},
		{
			name:    "invalid port",
			req:     BatchUpdateDeviceConnectionRequest{DeviceIDs: []uint{1}, Port: intPtr(70000)},
			wantErr: "端口号",
		},
		{
			name:    "invalid charset",
			req:     BatchUpdateDeviceConnectionRequest{DeviceIDs: []uint{1}, Charset: strPtr("latin1")},
			wantErr: "无效的字符集",
		},
		{
			name:    "invalid connect mode",
			req:     BatchUpdateDeviceConnectionRequest{DeviceIDs: []uint{1}, ConnectMode: strPtr("vpn")},
			wantErr: "无效的连接模式",
		},
		{
			name:    "jumphost missing id",
			req:     BatchUpdateDeviceConnectionRequest{DeviceIDs: []uint{1}, ConnectMode: strPtr("jumphost")},
			wantErr: "跳板机",
		},
		{
			name:    "jumphost self reference",
			req:     BatchUpdateDeviceConnectionRequest{DeviceIDs: []uint{1, 2}, ConnectMode: strPtr("jumphost"), JumpHostID: uintPtr(1)},
			wantErr: "不能包含在当前待修改",
		},
		{
			name:    "jumphost not found",
			req:     BatchUpdateDeviceConnectionRequest{DeviceIDs: []uint{1}, ConnectMode: strPtr("jumphost"), JumpHostID: uintPtr(999)},
			wantErr: "不存在",
		},
		{
			name:    "missing target device",
			req:     BatchUpdateDeviceConnectionRequest{DeviceIDs: []uint{1, 999}, Port: intPtr(2222)},
			wantErr: "设备不存在",
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			err := svc.BatchUpdateDeviceConnections(tc.req)
			if err == nil {
				t.Fatalf("expected error containing %q, got nil", tc.wantErr)
			}
			if !strings.Contains(err.Error(), tc.wantErr) {
				t.Fatalf("expected error containing %q, got %v", tc.wantErr, err)
			}
		})
	}

	// Ensure failed missing-device batch update did NOT partially mutate device 1
	got1, _ := repo.FindByID(1)
	if got1.Port != 22 {
		t.Fatalf("device 1 should not be partially mutated on failed batch, got port=%d", got1.Port)
	}
}

func TestDeviceServiceUpdateDevices_PreservesJumpHostWhenUpdatingGroup(t *testing.T) {
	repo := repository.NewMockDeviceRepository()
	repo.AddDevice(buildTestDevice("10.0.4.1")) // ID 1 (jump host)
	d2 := buildTestDevice("10.0.4.2")
	d2.ConnectMode = "jumphost"
	d2.JumpHostID = uintPtr(1)
	repo.AddDevice(d2) // ID 2

	svc := NewDeviceServiceWithRepo(repo)
	err := svc.UpdateDevices([]models.DeviceAsset{
		{ID: 2, Group: "branch-a"},
	})
	if err != nil {
		t.Fatalf("expected UpdateDevices to succeed, got %v", err)
	}

	got2, _ := repo.FindByID(2)
	if got2.Group != "branch-a" {
		t.Fatalf("expected group branch-a, got %q", got2.Group)
	}
	if got2.ConnectMode != "jumphost" || got2.JumpHostID == nil || *got2.JumpHostID != 1 {
		t.Fatalf("expected jumphost config preserved, got mode=%q jump=%v", got2.ConnectMode, got2.JumpHostID)
	}
}
