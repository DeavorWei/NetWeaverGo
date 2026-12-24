package sshutil

import (
	"slices"
	"testing"

	"github.com/NetWeaverGo/core/internal/models"
	"golang.org/x/crypto/ssh"
)

func assertNoLegacyAlgorithms(t *testing.T, cfg *ssh.ClientConfig) {
	t.Helper()

	legacyCiphers := []string{
		ssh.InsecureCipherRC4,
		ssh.InsecureCipherRC4128,
		ssh.InsecureCipherRC4256,
		ssh.InsecureCipherTripleDESCBC,
		ssh.InsecureCipherAES128CBC,
	}
	for _, weak := range legacyCiphers {
		if slices.Contains(cfg.Config.Ciphers, weak) {
			t.Errorf("默认/安全配置不应包含弱加密算法 %s, got=%v", weak, cfg.Config.Ciphers)
		}
	}

	legacyKex := []string{
		ssh.InsecureKeyExchangeDH1SHA1,
		ssh.InsecureKeyExchangeDHGEXSHA1,
		ssh.InsecureKeyExchangeDH14SHA1,
	}
	for _, weak := range legacyKex {
		if slices.Contains(cfg.Config.KeyExchanges, weak) {
			t.Errorf("默认/安全配置不应包含弱密钥交换算法 %s, got=%v", weak, cfg.Config.KeyExchanges)
		}
	}

	legacyMACs := []string{
		ssh.HMACSHA1,
		ssh.InsecureHMACSHA196,
	}
	for _, weak := range legacyMACs {
		if slices.Contains(cfg.Config.MACs, weak) {
			t.Errorf("默认/安全配置不应包含弱 MAC 算法 %s, got=%v", weak, cfg.Config.MACs)
		}
	}

	legacyHostKeys := []string{
		ssh.InsecureKeyAlgoDSA,
		ssh.InsecureCertAlgoDSAv01,
		ssh.KeyAlgoRSA,
	}
	for _, weak := range legacyHostKeys {
		if slices.Contains(cfg.HostKeyAlgorithms, weak) {
			t.Errorf("默认/安全配置不应包含弱主机密钥算法 %s, got=%v", weak, cfg.HostKeyAlgorithms)
		}
	}
}

func TestApplyAlgorithmConfig_DefaultAndCustomIsolateLegacy(t *testing.T) {
	// 1. nil 配置应回退至 SecurePreset，不放开任何 legacy 弱算法
	cfgNil := &ssh.ClientConfig{}
	applyAlgorithmConfig(cfgNil, nil)
	assertNoLegacyAlgorithms(t, cfgNil)

	// 2. secure 预设不包含 legacy 弱算法
	cfgSecure := &ssh.ClientConfig{}
	applyAlgorithmConfig(cfgSecure, &models.SSHAlgorithmSettings{PresetMode: "secure"})
	assertNoLegacyAlgorithms(t, cfgSecure)

	// 3. custom 模式仅填写 Ciphers 时，未填写的 KEX/MAC/HostKey 不得静默放开 DH1-SHA1/DSA/HMAC-SHA1-96
	cfgCustomPartial := &ssh.ClientConfig{}
	applyAlgorithmConfig(cfgCustomPartial, &models.SSHAlgorithmSettings{
		PresetMode: "custom",
		Ciphers:    []string{ssh.CipherAES128GCM},
	})
	if len(cfgCustomPartial.Config.Ciphers) != 1 || cfgCustomPartial.Config.Ciphers[0] != ssh.CipherAES128GCM {
		t.Fatalf("custom 指定 Ciphers 未生效: %v", cfgCustomPartial.Config.Ciphers)
	}
	assertNoLegacyAlgorithms(t, cfgCustomPartial)

	// 4. custom 模式全部为空时回退至 SecurePreset
	cfgCustomEmpty := &ssh.ClientConfig{}
	applyAlgorithmConfig(cfgCustomEmpty, &models.SSHAlgorithmSettings{PresetMode: "custom"})
	assertNoLegacyAlgorithms(t, cfgCustomEmpty)

	// 5. custom 模式用户显式指定单个弱加密算法时允许生效，但其余未填维度仍保持安全
	cfgCustomExplicitLegacy := &ssh.ClientConfig{}
	applyAlgorithmConfig(cfgCustomExplicitLegacy, &models.SSHAlgorithmSettings{
		PresetMode: "custom",
		Ciphers:    []string{ssh.InsecureCipherAES128CBC},
	})
	if !slices.Contains(cfgCustomExplicitLegacy.Config.Ciphers, ssh.InsecureCipherAES128CBC) {
		t.Fatal("custom 显式指定的 Cipher 未生效")
	}
	if slices.Contains(cfgCustomExplicitLegacy.Config.KeyExchanges, ssh.InsecureKeyExchangeDH1SHA1) {
		t.Fatal("custom 未指定 KEX 时不应放开 DH1-SHA1")
	}
	if slices.Contains(cfgCustomExplicitLegacy.HostKeyAlgorithms, ssh.InsecureKeyAlgoDSA) {
		t.Fatal("custom 未指定 HostKeyAlgorithms 时不应放开 DSA")
	}

	// 6. compatible 预设显式启用老旧设备兼容算法
	cfgCompat := &ssh.ClientConfig{}
	applyAlgorithmConfig(cfgCompat, &models.SSHAlgorithmSettings{PresetMode: "compatible"})
	if !slices.Contains(cfgCompat.Config.Ciphers, ssh.InsecureCipherAES128CBC) ||
		!slices.Contains(cfgCompat.Config.KeyExchanges, ssh.InsecureKeyExchangeDH1SHA1) {
		t.Fatal("compatible 预设应包含老旧设备兼容算法")
	}
}
