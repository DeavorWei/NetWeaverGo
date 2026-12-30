package sshutil

import (
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"golang.org/x/crypto/ssh"
)

// logSSHConfig 记录SSH配置信息用于调试
func logSSHConfig(ip string, sshConfig *ssh.ClientConfig, cfg Config) {
	if !logger.IsVerboseEnabled() && !logger.IsDebugEnabled() {
		return
	}

	ciphers := sshConfig.Config.Ciphers
	keyExchanges := sshConfig.Config.KeyExchanges
	macs := sshConfig.Config.MACs
	hostKeyAlgorithms := sshConfig.HostKeyAlgorithms

	presetMode := "default"
	if cfg.Algorithms != nil && cfg.Algorithms.PresetMode != "" {
		presetMode = cfg.Algorithms.PresetMode
	}

	logger.Debug("SSH", ip, "SSH 握手配置: target=%s:%d user=%s preset=%s timeout=%v ciphers=%d kex=%d macs=%d hostKeys=%d",
		cfg.IP, cfg.Port, cfg.Username, presetMode, cfg.Timeout, len(ciphers), len(keyExchanges), len(macs), len(hostKeyAlgorithms))

	if logger.IsVerboseEnabled() {
		logger.Verbose("SSH", ip, "SSH 算法明细: ciphers=%v kex=%v macs=%v hostKeys=%v",
			ciphers, keyExchanges, macs, hostKeyAlgorithms)
	}
}

// logSSHHandshakeError 记录SSH握手失败的详细信息
func logSSHHandshakeError(ip string, err error, sshConfig *ssh.ClientConfig, cfg Config) {
	presetMode := "default"
	if cfg.Algorithms != nil && cfg.Algorithms.PresetMode != "" {
		presetMode = cfg.Algorithms.PresetMode
	}

	errStr := err.Error()
	errType := "unknown"
	hint := "开启 Verbose 日志获取更多信息，或使用标准 SSH 客户端测试连接"
	switch {
	case strings.Contains(errStr, "unable to authenticate"):
		errType = "auth_failed"
		hint = "检查用户名/密码，或确认设备允许密码认证"
	case strings.Contains(errStr, "handshake failed") && strings.Contains(errStr, "no common algorithm"):
		errType = "algo_mismatch"
		hint = "可在设置中切换 SSH 算法预设为兼容模式或自定义勾选算法"
	case strings.Contains(errStr, "handshake failed") && strings.Contains(errStr, "exhausted"):
		errType = "kex_exhausted"
		hint = "检查设备支持的密钥交换算法并在设置中补充"
	case strings.Contains(errStr, "handshake failed"):
		errType = "handshake_failed"
		hint = "检查设备 SSH 服务状态或尝试标准 SSH 客户端"
	case strings.Contains(errStr, "connection refused"):
		errType = "conn_refused"
		hint = "确认目标端口、SSH 服务状态与防火墙/ACL 策略"
	case strings.Contains(errStr, "forcibly closed") || strings.Contains(errStr, "reset"):
		errType = "conn_reset"
		hint = "检查并发连接数限制、设备 SSH 会话上限或安全策略"
	case strings.Contains(errStr, "timeout"):
		errType = "timeout"
		hint = "检查网络连通性并适当增大连接超时时间"
	}

	logger.Error("SSH", ip, "SSH 握手失败: type=%s target=%s:%d user=%s preset=%s auth=[password,keyboard-interactive] err=%v",
		errType, cfg.IP, cfg.Port, cfg.Username, presetMode, err)
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("SSH", ip, "SSH 失败排查建议: %s (ciphers=%d kex=%d macs=%d hostKeys=%d)",
			hint, len(sshConfig.Config.Ciphers), len(sshConfig.Config.KeyExchanges), len(sshConfig.Config.MACs), len(sshConfig.HostKeyAlgorithms))
	}
}

// applyAlgorithmConfig 应用 SSH 算法配置到 ssh.ClientConfig。
// 安全基线（P1-2）：未显式指定或 custom 模式未填写的算法维度一律回退到 SecurePreset（现代安全算法），
// 仅在显式选择 compatible 预设或用户在 custom 模式下显式勾选时才启用 RC4/3DES/DH1-SHA1/DSA 等 legacy 弱算法。
func applyAlgorithmConfig(sshConfig *ssh.ClientConfig, algoSettings *models.SSHAlgorithmSettings) {
	var ciphers, keyExchanges, macs, hostKeyAlgorithms []string
	if algoSettings != nil {
		ciphers, keyExchanges, macs, hostKeyAlgorithms = GetEffectiveAlgorithms(*algoSettings)
	}

	if len(ciphers) > 0 {
		sshConfig.Config.Ciphers = append([]string(nil), ciphers...)
	} else {
		sshConfig.Config.Ciphers = append([]string(nil), SecurePreset.Ciphers...)
	}

	if len(keyExchanges) > 0 {
		sshConfig.Config.KeyExchanges = append([]string(nil), keyExchanges...)
	} else {
		sshConfig.Config.KeyExchanges = append([]string(nil), SecurePreset.KeyExchanges...)
	}

	if len(macs) > 0 {
		sshConfig.Config.MACs = append([]string(nil), macs...)
	} else {
		sshConfig.Config.MACs = append([]string(nil), SecurePreset.MACs...)
	}

	if len(hostKeyAlgorithms) > 0 {
		sshConfig.HostKeyAlgorithms = append([]string(nil), hostKeyAlgorithms...)
	} else {
		sshConfig.HostKeyAlgorithms = append([]string(nil), SecurePreset.HostKeyAlgorithms...)
	}
}
