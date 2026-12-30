package fileserver

import (
	"net"
	"strings"
	"testing"
)

func TestCollectLocalIPv4Addresses(t *testing.T) {
	raw := []rawInterfaceAddr{
		{interfaceName: "Loopback Pseudo-Interface 1", flags: net.FlagUp | net.FlagLoopback, ip: net.ParseIP("127.0.0.1")},
		{interfaceName: "WLAN", flags: net.FlagUp, ip: net.ParseIP("192.168.1.20")},
		{interfaceName: "以太网", flags: net.FlagUp, ip: net.ParseIP("10.0.0.5")},
		// 重复 IP 应去重
		{interfaceName: "以太网-dup", flags: net.FlagUp, ip: net.ParseIP("10.0.0.5")},
		// 未启用网卡应过滤
		{interfaceName: "Disconnected", flags: 0, ip: net.ParseIP("192.168.99.9")},
		// IPv6 / APIPA / 未指定 / 组播应过滤
		{interfaceName: "WLAN", flags: net.FlagUp, ip: net.ParseIP("fe80::1")},
		{interfaceName: "WLAN", flags: net.FlagUp, ip: net.ParseIP("2001:db8::1")},
		{interfaceName: "APIPA", flags: net.FlagUp, ip: net.ParseIP("169.254.12.34")},
		{interfaceName: "Zero", flags: net.FlagUp, ip: net.ParseIP("0.0.0.0")},
		{interfaceName: "Multicast", flags: net.FlagUp, ip: net.ParseIP("224.0.0.1")},
	}

	got := collectLocalIPv4Addresses(raw)
	if len(got) != 3 {
		t.Fatalf("len(got) = %d, want 3: %+v", len(got), got)
	}

	// 非回环在前，回环在最后
	if got[0].IsLoopback || got[1].IsLoopback {
		t.Fatalf("expected non-loopback addresses first, got: %+v", got)
	}
	if !got[2].IsLoopback || got[2].IP != "127.0.0.1" || got[2].InterfaceName != "本机回环" {
		t.Fatalf("expected normalized loopback last, got: %+v", got[2])
	}
}

func TestCollectLocalIPv4AddressesAlwaysIncludesLoopback(t *testing.T) {
	got := collectLocalIPv4Addresses(nil)
	if len(got) != 1 || got[0].IP != "127.0.0.1" || !got[0].IsLoopback {
		t.Fatalf("expected loopback fallback, got: %+v", got)
	}
}

func TestResolveProbeAddr(t *testing.T) {
	cases := []struct {
		bindHost string
		port     int
		want     string
	}{
		{"", 2121, "127.0.0.1:2121"},
		{"0.0.0.0", 2121, "127.0.0.1:2121"},
		{"::", 2121, "[::1]:2121"},
		{"[::]", 2121, "[::1]:2121"},
		{"127.0.0.1", 2121, "127.0.0.1:2121"},
		{"192.168.1.10", 2222, "192.168.1.10:2222"},
	}
	for _, tc := range cases {
		if got := resolveProbeAddr(tc.bindHost, tc.port); got != tc.want {
			t.Errorf("resolveProbeAddr(%q, %d) = %q, want %q", tc.bindHost, tc.port, got, tc.want)
		}
	}
}

func TestFormatServerStartedMessage(t *testing.T) {
	cases := []struct {
		label string
		proto Protocol
		port  int
		want  string
	}{
		{"SFTP", ProtocolSFTP, 2222, "sftp://"},
		{"FTP", ProtocolFTP, 2121, "ftp://"},
		{"TFTP", ProtocolTFTP, 6969, "tftp://"},
		{"HTTP", ProtocolHTTP, 8080, "http://"},
	}
	for _, tc := range cases {
		msg := formatServerStartedMessage(tc.label, tc.proto, "0.0.0.0", tc.port)
		if !strings.Contains(msg, "监听 0.0.0.0:"+itoa(tc.port)) {
			t.Errorf("%s message missing 0.0.0.0 listen addr: %q", tc.label, msg)
		}
		if !strings.Contains(msg, "可连接地址:") || !strings.Contains(msg, tc.want) {
			t.Errorf("%s message missing connectable endpoints: %q", tc.label, msg)
		}
	}

	explicit := formatServerStartedMessage("SFTP", ProtocolSFTP, "127.0.0.1", 2222)
	if explicit != "SFTP 服务器已启动，监听 127.0.0.1:2222" {
		t.Errorf("explicit bindHost message = %q, want exact listen addr", explicit)
	}
}
