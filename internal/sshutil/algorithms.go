package sshutil

import (
	"strings"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"golang.org/x/crypto/ssh"
)

// logSSHConfig 记录SSH配置信息用于调试
func logSSHConfig(ip string, sshConfig *ssh.ClientConfig, cfg Config) {
	if !logger.EnableVerbose && !logger.EnableDebug {
		return
	}

	// 获取算法信息
	ciphers := sshConfig.Config.Ciphers
	keyExchanges := sshConfig.Config.KeyExchanges
	macs := sshConfig.Config.MACs
	hostKeyAlgorithms := sshConfig.HostKeyAlgorithms

	// 获取预设模式
	presetMode := "default"
	if cfg.Algorithms != nil {
		presetMode = cfg.Algorithms.PresetMode
	}

	logger.Verbose("SSH", ip, "准备SSH握手，算法配置:")
	logger.Verbose("SSH", ip, "  - 预设模式: %s", presetMode)
	logger.Verbose("SSH", ip, "  - 用户名: %s", cfg.Username)
	logger.Verbose("SSH", ip, "  - 目标地址: %s:%d", cfg.IP, cfg.Port)
	logger.Verbose("SSH", ip, "  - 超时时间: %v", cfg.Timeout)

	if len(ciphers) > 0 {
		logger.Verbose("SSH", ip, "  - Ciphers(%d): %v", len(ciphers), ciphers)
	} else {
		logger.Verbose("SSH", ip, "  - Ciphers: 使用Go默认配置")
	}

	if len(keyExchanges) > 0 {
		logger.Verbose("SSH", ip, "  - KeyExchanges(%d): %v", len(keyExchanges), keyExchanges)
	} else {
		logger.Verbose("SSH", ip, "  - KeyExchanges: 使用Go默认配置")
	}

	if len(macs) > 0 {
		logger.Verbose("SSH", ip, "  - MACs(%d): %v", len(macs), macs)
	} else {
		logger.Verbose("SSH", ip, "  - MACs: 使用Go默认配置")
	}

	if len(hostKeyAlgorithms) > 0 {
		logger.Verbose("SSH", ip, "  - HostKeyAlgorithms(%d): %v", len(hostKeyAlgorithms), hostKeyAlgorithms)
	} else {
		logger.Verbose("SSH", ip, "  - HostKeyAlgorithms: 使用Go默认配置")
	}
}

// logSSHHandshakeError 记录SSH握手失败的详细信息
func logSSHHandshakeError(ip string, err error, sshConfig *ssh.ClientConfig, cfg Config) {
	// 获取算法信息
	ciphers := sshConfig.Config.Ciphers
	keyExchanges := sshConfig.Config.KeyExchanges
	macs := sshConfig.Config.MACs
	hostKeyAlgorithms := sshConfig.HostKeyAlgorithms

	// 获取预设模式
	presetMode := "default"
	if cfg.Algorithms != nil {
		presetMode = cfg.Algorithms.PresetMode
	}

	logger.Error("SSH", ip, "SSH握手失败详情:")
	logger.Error("SSH", ip, "  - 错误信息: %v", err)
	logger.Error("SSH", ip, "  - 预设模式: %s", presetMode)
	logger.Error("SSH", ip, "  - 用户名: %s", cfg.Username)
	logger.Error("SSH", ip, "  - 目标地址: %s:%d", cfg.IP, cfg.Port)

	// 分析错误类型并给出建议
	errStr := err.Error()
	switch {
	case strings.Contains(errStr, "unable to authenticate"):
		logger.Error("SSH", ip, "  - 错误类型: 认证失败")
		logger.Error("SSH", ip, "  - 可能原因:")
		logger.Error("SSH", ip, "    1. 用户名或密码错误")
		logger.Error("SSH", ip, "    2. 设备配置了仅公钥认证(ssh server authentication-type publickey)")
		logger.Error("SSH", ip, "    3. 设备禁用了密码认证")
		logger.Error("SSH", ip, "  - 建议操作:")
		logger.Error("SSH", ip, "    1. 检查用户名和密码是否正确")
		logger.Error("SSH", ip, "    2. 使用命令行测试: ssh %s@%s", cfg.Username, cfg.IP)
		logger.Error("SSH", ip, "    3. 检查设备SSH配置，确认允许密码认证")
		logger.Error("SSH", ip, "    4. 如使用密钥认证，需在设备上配置公钥")

	case strings.Contains(errStr, "handshake failed"):
		logger.Error("SSH", ip, "  - 错误类型: 握手失败")
		if strings.Contains(errStr, "no common algorithm") {
			logger.Error("SSH", ip, "  - 可能原因: 客户端与服务器算法不匹配")
			logger.Error("SSH", ip, "  - 建议操作:")
			logger.Error("SSH", ip, "    1. 在设置中切换SSH算法预设为'兼容模式'")
			logger.Error("SSH", ip, "    2. 使用自定义模式，勾选更多算法选项")
		} else if strings.Contains(errStr, "exhausted") {
			logger.Error("SSH", ip, "  - 可能原因: 密钥交换算法协商失败")
			logger.Error("SSH", ip, "  - 建议操作:")
			logger.Error("SSH", ip, "    1. 检查设备支持的密钥交换算法")
			logger.Error("SSH", ip, "    2. 在设置中添加更多密钥交换算法")
		} else {
			logger.Error("SSH", ip, "  - 可能原因: 协议不兼容或网络问题")
			logger.Error("SSH", ip, "  - 建议操作:")
			logger.Error("SSH", ip, "    1. 检查设备SSH服务是否正常运行")
			logger.Error("SSH", ip, "    2. 尝试使用标准SSH客户端连接测试")
		}

	case strings.Contains(errStr, "connection refused"):
		logger.Error("SSH", ip, "  - 错误类型: 连接被拒绝")
		logger.Error("SSH", ip, "  - 可能原因: SSH服务未运行或端口错误")
		logger.Error("SSH", ip, "  - 建议操作:")
		logger.Error("SSH", ip, "    1. 确认设备IP和端口(%d)正确", cfg.Port)
		logger.Error("SSH", ip, "    2. 检查设备SSH服务是否已启动")
		logger.Error("SSH", ip, "    3. 检查防火墙/ACL是否允许连接")

	case strings.Contains(errStr, "forcibly closed") || strings.Contains(errStr, "reset"):
		logger.Error("SSH", ip, "  - 错误类型: 连接被强制关闭")
		logger.Error("SSH", ip, "  - 可能原因:")
		logger.Error("SSH", ip, "    1. 设备SSH连接数限制")
		logger.Error("SSH", ip, "    2. 设备安全策略阻止连接")
		logger.Error("SSH", ip, "    3. 网络设备中间阻断")
		logger.Error("SSH", ip, "  - 建议操作:")
		logger.Error("SSH", ip, "    1. 减少并发连接数")
		logger.Error("SSH", ip, "    2. 检查设备SSH会话限制配置")
		logger.Error("SSH", ip, "    3. 检查网络安全策略")

	case strings.Contains(errStr, "timeout"):
		logger.Error("SSH", ip, "  - 错误类型: 连接超时")
		logger.Error("SSH", ip, "  - 可能原因: 网络不可达或设备响应慢")
		logger.Error("SSH", ip, "  - 建议操作:")
		logger.Error("SSH", ip, "    1. 检查网络连通性: ping %s", cfg.IP)
		logger.Error("SSH", ip, "    2. 增加连接超时时间")
		logger.Error("SSH", ip, "    3. 检查设备负载是否过高")

	default:
		logger.Error("SSH", ip, "  - 错误类型: 未知错误")
		logger.Error("SSH", ip, "  - 建议操作:")
		logger.Error("SSH", ip, "    1. 开启Verbose日志获取更多信息")
		logger.Error("SSH", ip, "    2. 使用标准SSH客户端测试连接")
	}

	// 输出算法配置（便于排查算法问题）
	if len(ciphers) > 0 {
		logger.Error("SSH", ip, "  - 客户端Ciphers(%d): %v", len(ciphers), ciphers)
	}
	if len(keyExchanges) > 0 {
		logger.Error("SSH", ip, "  - 客户端KeyExchanges(%d): %v", len(keyExchanges), keyExchanges)
	}
	if len(macs) > 0 {
		logger.Error("SSH", ip, "  - 客户端MACs(%d): %v", len(macs), macs)
	}
	if len(hostKeyAlgorithms) > 0 {
		logger.Error("SSH", ip, "  - 客户端HostKeyAlgorithms(%d): %v", len(hostKeyAlgorithms), hostKeyAlgorithms)
	}

	// 记录认证方法
	logger.Error("SSH", ip, "  - 认证方法: [password keyboard-interactive]")
}

// applyAlgorithmConfig 应用 SSH 算法配置到 ssh.ClientConfig
// 如果提供了自定义算法配置，使用自定义配置；否则使用内置的兼容性配置
func applyAlgorithmConfig(sshConfig *ssh.ClientConfig, algoSettings *models.SSHAlgorithmSettings) {
	// 获取有效的算法配置
	var ciphers, keyExchanges, macs, hostKeyAlgorithms []string

	logger.Debug("SSH", "-", "applyAlgorithmConfig 被调用, algoSettings=%v", algoSettings != nil)
	if algoSettings != nil {
		logger.Debug("SSH", "-", "  algoSettings.PresetMode=%s", algoSettings.PresetMode)
		ciphers, keyExchanges, macs, hostKeyAlgorithms = GetEffectiveAlgorithms(*algoSettings)
		logger.Debug("SSH", "-", "  GetEffectiveAlgorithms 返回:")
		logger.Debug("SSH", "-", "    - Ciphers(%d): %v", len(ciphers), ciphers)
		logger.Debug("SSH", "-", "    - KeyExchanges(%d): %v", len(keyExchanges), keyExchanges)
		logger.Debug("SSH", "-", "    - MACs(%d): %v", len(macs), macs)
		logger.Debug("SSH", "-", "    - HostKeyAlgorithms(%d): %v", len(hostKeyAlgorithms), hostKeyAlgorithms)
	} else {
		logger.Debug("SSH", "-", "  algoSettings 为 nil，将使用内置默认配置")
	}

	// 如果有配置，使用配置的算法；否则使用内置默认（兼容性）配置
	if len(ciphers) > 0 {
		logger.Debug("SSH", "-", "  使用返回的 Ciphers 配置(%d个)", len(ciphers))
		sshConfig.Config.Ciphers = ciphers
	} else {
		logger.Debug("SSH", "-", "  使用内置默认 Ciphers 配置")
		// 使用内置的兼容性配置
		sshConfig.Config.Ciphers = []string{
			// 1. 官方推荐的最安全的现代算法（AEAD）
			ssh.CipherAES128GCM,
			ssh.CipherAES256GCM,
			ssh.CipherChaCha20Poly1305,

			// 2. 安全的传统对称加密算法（CTR 模式）
			ssh.CipherAES128CTR,
			ssh.CipherAES192CTR,
			ssh.CipherAES256CTR,

			// 3. 为了兼容老旧网络设备添加的不安全算法（CBC 模式及 RC4）
			ssh.InsecureCipherAES128CBC,
			"aes192-cbc", // golang.org/x/crypto/ssh 默认未公开此常量
			"aes256-cbc",
			ssh.InsecureCipherTripleDESCBC,
			ssh.InsecureCipherRC4,
			ssh.InsecureCipherRC4128,
			ssh.InsecureCipherRC4256,
		}
	}

	if len(keyExchanges) > 0 {
		logger.Debug("SSH", "-", "  使用返回的 KeyExchanges 配置(%d个)", len(keyExchanges))
		sshConfig.Config.KeyExchanges = keyExchanges
	} else {
		logger.Debug("SSH", "-", "  使用内置默认 KeyExchanges 配置")
		sshConfig.Config.KeyExchanges = []string{
			// 1. 官方推荐的最安全的现代算法（包含抗量子和椭圆曲线）
			ssh.KeyExchangeMLKEM768X25519,
			ssh.KeyExchangeCurve25519,
			ssh.KeyExchangeECDHP256,
			ssh.KeyExchangeECDHP384,
			ssh.KeyExchangeECDHP521,

			// 2. 安全的传统 DH 算法
			ssh.KeyExchangeDH14SHA256,
			ssh.KeyExchangeDH16SHA512,
			ssh.KeyExchangeDHGEXSHA256,

			// 3. 为了兼容老旧网络设备（如旧 Cisco/H3C）添加的不安全算法
			ssh.InsecureKeyExchangeDH14SHA1,  // 官方默认包含了这个
			ssh.InsecureKeyExchangeDH1SHA1,   // diffie-hellman-group1-sha1
			ssh.InsecureKeyExchangeDHGEXSHA1, // diffie-hellman-group-exchange-sha1
		}
	}

	if len(macs) > 0 {
		logger.Debug("SSH", "-", "  使用返回的 MACs 配置(%d个)", len(macs))
		sshConfig.Config.MACs = macs
	} else {
		logger.Debug("SSH", "-", "  使用内置默认 MACs 配置")
		sshConfig.Config.MACs = []string{
			// 1. 官方推荐的最安全的现代算法（AEAD 模式不需要 MAC，但以防万一也可配置）
			ssh.HMACSHA256ETM,
			ssh.HMACSHA512ETM,

			// 2. 安全的传统哈希算法
			ssh.HMACSHA256,
			ssh.HMACSHA512,

			// 3. 为了兼容老旧网络设备添加的不安全算法（SHA1）
			ssh.HMACSHA1,
			ssh.InsecureHMACSHA196,
		}
	}

	if len(hostKeyAlgorithms) > 0 {
		logger.Debug("SSH", "-", "  使用返回的 HostKeyAlgorithms 配置(%d个)", len(hostKeyAlgorithms))
		sshConfig.HostKeyAlgorithms = hostKeyAlgorithms
	} else {
		logger.Debug("SSH", "-", "  使用内置默认 HostKeyAlgorithms 配置")
		sshConfig.HostKeyAlgorithms = []string{
			// 1. 官方推荐的最安全的现代算法（椭圆曲线和 ED25519）
			ssh.KeyAlgoED25519,
			ssh.KeyAlgoECDSA256,
			ssh.KeyAlgoECDSA384,
			ssh.KeyAlgoECDSA521,

			// 2. 基于硬件安全密钥 (SK, FIDO2/U2F) 的现代算法
			ssh.KeyAlgoSKED25519,
			ssh.KeyAlgoSKECDSA256,

			// 3. 基于 OpenSSH 证书签发的现代/传统算法
			ssh.CertAlgoED25519v01,
			ssh.CertAlgoECDSA256v01,
			ssh.CertAlgoECDSA384v01,
			ssh.CertAlgoECDSA521v01,
			ssh.CertAlgoSKED25519v01,
			ssh.CertAlgoSKECDSA256v01,
			ssh.CertAlgoRSASHA512v01,
			ssh.CertAlgoRSASHA256v01,
			ssh.CertAlgoRSAv01,

			// 4. 安全的传统 RSA 算法（使用 SHA2）
			ssh.KeyAlgoRSASHA512,
			ssh.KeyAlgoRSASHA256,

			// 5. 为了兼容老旧网络设备添加的不安全算法或弃用证书（SHA1 和 DSS）
			ssh.KeyAlgoRSA,
			ssh.InsecureKeyAlgoDSA,
			ssh.InsecureCertAlgoDSAv01,
		}
	}
}
