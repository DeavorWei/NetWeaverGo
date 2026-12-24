package parser

import "testing"

func TestHuaweiMapperToLLDP(t *testing.T) {
	mapper := NewHuaweiMapper()
	rows := []map[string]string{
		{"local_if": "GigabitEthernet1/0/1"},
		{"neighbor_name": "core-sw-1"},
		{"neighbor_port": "GigabitEthernet1/0/24"},
		{"chassis_id": "00e0-fc00-0001"},
		{"mgmt_ip": "10.0.0.1"},
	}

	got, err := mapper.ToLLDP(rows)
	if err != nil {
		t.Fatalf("ToLLDP failed: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("expected 1 neighbor, got %d", len(got))
	}
	if got[0].LocalInterface != "GE1/0/1" {
		t.Fatalf("unexpected local interface: %s", got[0].LocalInterface)
	}
	if got[0].NeighborPort != "GE1/0/24" {
		t.Fatalf("unexpected neighbor port: %s", got[0].NeighborPort)
	}
	if got[0].NeighborName != "CORE-SW-1" {
		t.Fatalf("unexpected neighbor name: %s", got[0].NeighborName)
	}
}

func TestHuaweiMapperToAggregate(t *testing.T) {
	mapper := NewHuaweiMapper()
	rows := []map[string]string{
		{"trunk_id": "10"},
		{"if_type": "GigabitEthernet", "if_num": "1/0/1"},
		{"if_type": "GigabitEthernet", "if_num": "1/0/2"},
	}

	got, err := mapper.ToAggregate(rows)
	if err != nil {
		t.Fatalf("ToAggregate failed: %v", err)
	}
	if len(got) != 1 {
		t.Fatalf("expected 1 aggregate, got %d", len(got))
	}
	if got[0].AggregateName != "Trunk10" {
		t.Fatalf("unexpected aggregate name: %s", got[0].AggregateName)
	}
	if len(got[0].MemberPorts) != 2 {
		t.Fatalf("expected 2 members, got %d", len(got[0].MemberPorts))
	}
	if got[0].MemberPorts[0] != "GE1/0/1" || got[0].MemberPorts[1] != "GE1/0/2" {
		t.Fatalf("unexpected member ports: %+v", got[0].MemberPorts)
	}
}

func TestCiscoMapperToDeviceInfoAndAggregate(t *testing.T) {
	mapper := NewCiscoMapper()

	// 1. ToDeviceInfo 必须保留 Hostname 与 Version
	info, err := mapper.ToDeviceInfo([]map[string]string{
		{"model": "WS-C3850-48P", "version": "16.9.4", "hostname": "CORE-SW-01"},
	})
	if err != nil {
		t.Fatalf("Cisco ToDeviceInfo failed: %v", err)
	}
	if info.Vendor != "cisco" || info.Model != "WS-C3850-48P" || info.Version != "16.9.4" || info.Hostname != "CORE-SW-01" {
		t.Fatalf("unexpected cisco device info: %+v", info)
	}

	// 2. ToAggregate 对齐 cisco.json 字段 (aggregate_id / members / mode)
	aggs, err := mapper.ToAggregate([]map[string]string{
		{
			"aggregate_id": "10",
			"members":      "GigabitEthernet0/1(P), GigabitEthernet0/2(P)",
			"mode":         "LACP",
		},
	})
	if err != nil {
		t.Fatalf("Cisco ToAggregate (cisco.json schema) failed: %v", err)
	}
	if len(aggs) != 1 {
		t.Fatalf("expected 1 aggregate, got %d", len(aggs))
	}
	if aggs[0].AggregateName != "Po10" || aggs[0].Mode != "LACP" {
		t.Fatalf("unexpected aggregate metadata: %+v", aggs[0])
	}
	if len(aggs[0].MemberPorts) != 2 || aggs[0].MemberPorts[0] != "GE0/1" || aggs[0].MemberPorts[1] != "GE0/2" {
		t.Fatalf("unexpected member ports: %+v", aggs[0].MemberPorts)
	}

	// 3. 兼容旧字段 (port_channel / member / protocol)
	legacyAggs, err := mapper.ToAggregate([]map[string]string{
		{"port_channel": "5", "protocol": "PAgP", "member": "GigabitEthernet1/0/1"},
		{"port_channel": "5", "protocol": "PAgP", "member": "GigabitEthernet1/0/2"},
	})
	if err != nil {
		t.Fatalf("Cisco ToAggregate (legacy schema) failed: %v", err)
	}
	if len(legacyAggs) != 1 || legacyAggs[0].AggregateName != "Po5" || legacyAggs[0].Mode != "PAgP" || len(legacyAggs[0].MemberPorts) != 2 {
		t.Fatalf("unexpected legacy aggregate result: %+v", legacyAggs)
	}
}
