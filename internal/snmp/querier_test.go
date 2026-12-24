package snmp

import (
	"bytes"
	"context"
	"errors"
	"testing"

	"github.com/NetWeaverGo/core/internal/models"
)

func TestSplitAddr_PortBounds(t *testing.T) {
	tests := []struct {
		addr     string
		wantHost string
		wantPort uint16
	}{
		{"192.168.1.1", "192.168.1.1", DefaultPort},
		{"192.168.1.1:1161", "192.168.1.1", 1161},
		{"192.168.1.1:65535", "192.168.1.1", 65535},
		{"192.168.1.1:65536", "192.168.1.1", DefaultPort},
		{"192.168.1.1:70000", "192.168.1.1", DefaultPort},
		{"192.168.1.1:0", "192.168.1.1", DefaultPort},
		{"192.168.1.1:-5", "192.168.1.1", DefaultPort},
		{"192.168.1.1:161abc", "192.168.1.1", DefaultPort},
		{"[::1]:1161", "::1", 1161},
	}

	for _, tc := range tests {
		host, port := splitAddr(tc.addr)
		if host != tc.wantHost || port != tc.wantPort {
			t.Errorf("splitAddr(%q) = (%q, %d), want (%q, %d)",
				tc.addr, host, port, tc.wantHost, tc.wantPort)
		}
	}
}

func TestQuerier_ConnectV3_IgnoresInvalidCommunityAndPropagatesContext(t *testing.T) {
	key1 := bytes.Repeat([]byte{0x11}, 32)
	key2 := bytes.Repeat([]byte{0x22}, 32)
	crypto1 := NewCredentialCrypto(key1)
	crypto2 := NewCredentialCrypto(key2)

	// 用另一把密钥加密 Community，若 v3 分支误解密 Community 将必然失败
	badCommunity, err := crypto2.EncryptCredential("stale-community")
	if err != nil {
		t.Fatalf("构造密文失败: %v", err)
	}
	validAuth, err := crypto1.EncryptCredential("AuthPass123456")
	if err != nil {
		t.Fatalf("加密 AuthPassword 失败: %v", err)
	}
	validPriv, err := crypto1.EncryptCredential("PrivPass123456")
	if err != nil {
		t.Fatalf("加密 PrivPassword 失败: %v", err)
	}

	q := NewQuerier(crypto1)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	cred := &models.SNMPCredential{
		Version:       "v3",
		Community:     badCommunity,
		Username:      "netops",
		SecurityLevel: "authPriv",
		AuthProtocol:  "sha256",
		AuthPassword:  validAuth,
		PrivProtocol:  "aes",
		PrivPassword:  validPriv,
	}

	client, err := q.connect(ctx, "127.0.0.1:161", cred)
	if err != nil {
		t.Fatalf("SNMPv3 connect 不应因无关 Community 失败: %v", err)
	}
	defer client.Conn.Close()

	if client.Context != ctx {
		t.Fatal("SNMPv3 client.Context 未透传调用方 ctx")
	}
}

func TestQuerier_Connect_ContextPropagationAndCancel(t *testing.T) {
	q := NewQuerier(nil)

	// 已取消的 ctx 必须在建连前立即返回
	canceledCtx, cancel := context.WithCancel(context.Background())
	cancel()
	if _, err := q.connect(canceledCtx, "127.0.0.1:161", nil); !errors.Is(err, context.Canceled) {
		t.Fatalf("已取消的 ctx 应返回 context.Canceled，实际: %v", err)
	}

	// 正常 v2c 建连必须透传 ctx
	ctx := context.Background()
	client, err := q.connect(ctx, "127.0.0.1:161", nil)
	if err != nil {
		t.Fatalf("v2c connect 失败: %v", err)
	}
	defer client.Conn.Close()

	if client.Context != ctx {
		t.Fatal("SNMP v2c client.Context 未透传调用方 ctx")
	}
}
