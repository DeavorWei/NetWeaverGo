package snmp

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestLoadOrGenerateKeyAt_NeverOverwritesCorruptExistingFile(t *testing.T) {
	t.Setenv("NETWEAVER_SNMP_KEY", "")

	keyPath := filepath.Join(t.TempDir(), keyFileName)
	corruptContent := []byte("corrupt-key")
	if err := os.WriteFile(keyPath, corruptContent, 0600); err != nil {
		t.Fatalf("写入损坏测试密钥文件失败: %v", err)
	}

	_, err := loadOrGenerateKeyAt(keyPath)
	if err == nil {
		t.Fatal("已有损坏密钥文件时必须返回错误，绝不能覆写")
	}

	after, readErr := os.ReadFile(keyPath)
	if readErr != nil {
		t.Fatalf("回读密钥文件失败: %v", readErr)
	}
	if !bytes.Equal(after, corruptContent) {
		t.Fatalf("已有密钥文件被意外修改: got=%q, want=%q", after, corruptContent)
	}
}

func TestWriteKeyFile_ExclRefusesOverwrite(t *testing.T) {
	keyPath := filepath.Join(t.TempDir(), keyFileName)
	original := bytes.Repeat([]byte{0x11}, 32)
	replacement := bytes.Repeat([]byte{0x22}, 32)

	if err := writeKeyFile(keyPath, original); err != nil {
		t.Fatalf("首次写入密钥失败: %v", err)
	}

	err := writeKeyFile(keyPath, replacement)
	if !errors.Is(err, os.ErrExist) {
		t.Fatalf("重复 writeKeyFile 应返回 os.ErrExist，实际: %v", err)
	}

	got, err := os.ReadFile(keyPath)
	if err != nil {
		t.Fatalf("读取密钥文件失败: %v", err)
	}
	if !bytes.Equal(got, original) {
		t.Fatal("已有密钥文件被覆盖")
	}
}

func TestLoadOrGenerateKeyAt_CreatesAndReloads(t *testing.T) {
	t.Setenv("NETWEAVER_SNMP_KEY", "")

	keyPath := filepath.Join(t.TempDir(), "nested", keyFileName)
	k1, err := loadOrGenerateKeyAt(keyPath)
	if err != nil {
		t.Fatalf("首次生成密钥失败: %v", err)
	}
	if len(k1) != 32 {
		t.Fatalf("密钥长度错误: %d", len(k1))
	}

	k2, err := loadOrGenerateKeyAt(keyPath)
	if err != nil {
		t.Fatalf("二次加载密钥失败: %v", err)
	}
	if !bytes.Equal(k1, k2) {
		t.Fatal("二次加载密钥与首次生成不一致")
	}
}

func TestIsEncrypted_LongPlaintextNotMisclassified(t *testing.T) {
	key := bytes.Repeat([]byte{0x5A}, 32)
	crypto := NewCredentialCrypto(key)

	// >=40 字符且完全符合 Base64 字符集的合法明文口令，不得被误判为密文
	longPlaintexts := []string{
		"MySuperLongPlaintextSNMPPassword12345678",
		strings.Repeat("A", 40),
		strings.Repeat("Ab12", 16),
		"ENC1:not-valid-base64!!!",
		"ENC1:c2hvcnQ=", // 仅 5 字节，不足 nonce+tag
		"",
	}
	for _, pt := range longPlaintexts {
		if IsEncrypted(pt) {
			t.Errorf("明文/无效串 %q 不应被误判为已加密", pt)
		}
	}

	// 正常加密后的密文必须识别为已加密且可正确往返解密
	for _, pt := range []string{"public", "MySuperLongPlaintextSNMPPassword12345678"} {
		enc, err := crypto.EncryptCredential(pt)
		if err != nil {
			t.Fatalf("加密失败: %v", err)
		}
		if !IsEncrypted(enc) {
			t.Fatalf("密文 %q 应被识别为已加密", enc)
		}
		dec, err := crypto.DecryptCredential(enc)
		if err != nil {
			t.Fatalf("解密失败: %v", err)
		}
		if dec != pt {
			t.Fatalf("往返解密不一致: got=%q, want=%q", dec, pt)
		}
	}
}
