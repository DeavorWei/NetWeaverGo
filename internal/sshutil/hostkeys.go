package sshutil

import (
	"bufio"
	"errors"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"golang.org/x/crypto/ssh"
	"golang.org/x/crypto/ssh/knownhosts"
)

const (
	hostKeyPolicyStrict    = "strict"
	hostKeyPolicyAcceptNew = "accept_new"
	hostKeyPolicyInsecure  = "insecure"
)

var knownHostsMu sync.RWMutex

func resolveHostKeyPolicy(cfg Config) (string, string) {
	policy := strings.ToLower(strings.TrimSpace(cfg.HostKeyPolicy))
	if policy == "" {
		policy = hostKeyPolicyAcceptNew
	}
	knownHostsPath := strings.TrimSpace(cfg.KnownHostsPath)
	if knownHostsPath == "" {
		knownHostsPath = config.GetPathManager().GetSSHKnownHostsPath()
	}
	return policy, knownHostsPath
}

func buildHostKeyCallback(cfg Config) (ssh.HostKeyCallback, error) {
	policy, knownHostsPath := resolveHostKeyPolicy(cfg)
	switch policy {
	case hostKeyPolicyStrict:
		return strictKnownHostsCallback(knownHostsPath)
	case hostKeyPolicyAcceptNew:
		return acceptNewKnownHostsCallback(knownHostsPath)
	case hostKeyPolicyInsecure:
		logger.Warn("SSH", cfg.IP, "HostKeyPolicy=insecure，将跳过主机密钥校验（不推荐）")
		return ssh.InsecureIgnoreHostKey(), nil
	default:
		return nil, fmt.Errorf("未知 HostKeyPolicy: %s", policy)
	}
}

func extractHostIP(addr string) string {
	host, _, err := net.SplitHostPort(strings.TrimSpace(addr))
	if err == nil && host != "" {
		return host
	}
	return strings.Trim(strings.TrimSpace(addr), "[]")
}

// createKeyboardInteractiveHandler 创建键盘交互认证处理器
// 用于处理 SSH 键盘交互式认证，当问题包含 "password" 时返回密码
func createKeyboardInteractiveHandler(password string) ssh.KeyboardInteractiveChallenge {
	return createKeyboardInteractiveHandlerForHost("-", password)
}

func createKeyboardInteractiveHandlerForHost(ip string, password string) ssh.KeyboardInteractiveChallenge {
	return func(user, instruction string, questions []string, echos []bool) (answers []string, err error) {
		answers = make([]string, len(questions))
		matched := false
		for i, q := range questions {
			if strings.Contains(strings.ToLower(q), "password") {
				answers[i] = password
				matched = true
			}
		}
		logger.Debug("SSH", ip, "keyboard-interactive 质询: questions=%q", questions)
		if len(questions) > 0 && !matched {
			logger.Warn("SSH", ip, "keyboard-interactive 质询未匹配 password 字段: questions=%q", questions)
		}
		return answers, nil
	}
}

// buildAuthMethods 构造 SSH 认证方法列表
// 返回 Password 和 KeyboardInteractive 两种认证方法，支持大多数网络设备的 SSH 认证场景
func buildAuthMethods(password string) []ssh.AuthMethod {
	return buildAuthMethodsForHost("-", password)
}

func buildAuthMethodsForHost(ip string, password string) []ssh.AuthMethod {
	return []ssh.AuthMethod{
		ssh.Password(password),
		ssh.KeyboardInteractive(createKeyboardInteractiveHandlerForHost(ip, password)),
	}
}

func strictKnownHostsCallback(path string) (ssh.HostKeyCallback, error) {
	if err := ensureKnownHostsFile(path); err != nil {
		return nil, err
	}
	knownHostsMu.RLock()
	_, err := knownhosts.New(path)
	knownHostsMu.RUnlock()
	if err != nil {
		return nil, err
	}

	return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		knownHostsMu.RLock()
		cb, err := knownhosts.New(path)
		knownHostsMu.RUnlock()
		if err != nil {
			return err
		}
		if err := cb(hostname, remote, key); err != nil {
			logger.Error("SSH", extractHostIP(hostname), "主机密钥校验被拒绝: policy=%s keyType=%s fingerprint=%s err=%v",
				hostKeyPolicyStrict, key.Type(), ssh.FingerprintSHA256(key), err)
			return err
		}
		return nil
	}, nil
}

func acceptNewKnownHostsCallback(path string) (ssh.HostKeyCallback, error) {
	if err := ensureKnownHostsFile(path); err != nil {
		return nil, err
	}
	knownHostsMu.RLock()
	_, err := knownhosts.New(path)
	knownHostsMu.RUnlock()
	if err != nil {
		return nil, err
	}

	return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		knownHostsMu.RLock()
		strictCB, err := knownhosts.New(path)
		knownHostsMu.RUnlock()
		if err != nil {
			return err
		}

		err = strictCB(hostname, remote, key)
		if err == nil {
			return nil
		}

		var keyErr *knownhosts.KeyError
		if !errors.As(err, &keyErr) {
			logger.Error("SSH", extractHostIP(hostname), "主机密钥校验失败: policy=%s keyType=%s fingerprint=%s err=%v",
				hostKeyPolicyAcceptNew, key.Type(), ssh.FingerprintSHA256(key), err)
			return err
		}

		// Want 为空表示未记录该主机，按 accept_new 策略写入并放行。
		if len(keyErr.Want) == 0 {
			if appendErr := appendKnownHost(path, hostname, remote, key); appendErr != nil {
				return appendErr
			}
			return nil
		}
		logger.Error("SSH", extractHostIP(hostname), "主机密钥不匹配被拒绝: policy=%s keyType=%s fingerprint=%s err=%v",
			hostKeyPolicyAcceptNew, key.Type(), ssh.FingerprintSHA256(key), err)
		return fmt.Errorf("主机密钥不匹配: %w", err)
	}, nil
}

func ensureKnownHostsFile(path string) error {
	knownHostsMu.Lock()
	defer knownHostsMu.Unlock()
	return ensureKnownHostsFileLocked(path)
}

func ensureKnownHostsFileLocked(path string) error {
	if strings.TrimSpace(path) == "" {
		return fmt.Errorf("known_hosts 路径为空")
	}
	if !filepath.IsAbs(path) {
		path = filepath.Clean(path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0755); err != nil {
		return err
	}
	if _, err := os.Stat(path); err == nil {
		return nil
	} else if !os.IsNotExist(err) {
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	return file.Close()
}

func appendKnownHost(path string, hostname string, remote net.Addr, key ssh.PublicKey) error {
	knownHostsMu.Lock()
	defer knownHostsMu.Unlock()

	if err := ensureKnownHostsFileLocked(path); err != nil {
		return fmt.Errorf("新增 known_hosts 失败: %w", err)
	}

	// 写锁内重读并二次校验同主机密钥，防止并发写入重复条目或静默覆盖/追加冲突密钥
	strictCB, err := knownhosts.New(path)
	if err != nil {
		return fmt.Errorf("新增 known_hosts 失败: %w", err)
	}
	if checkErr := strictCB(hostname, remote, key); checkErr == nil {
		// 已被其他并发连接写入相同主机密钥，幂等放行
		return nil
	} else {
		var keyErr *knownhosts.KeyError
		if !errors.As(checkErr, &keyErr) {
			return fmt.Errorf("新增 known_hosts 失败: %w", checkErr)
		}
		if len(keyErr.Want) > 0 {
			return fmt.Errorf("主机密钥不匹配: %w", checkErr)
		}
	}

	normalizedHost := knownhosts.Normalize(hostname)
	line := knownhosts.Line([]string{normalizedHost}, key)

	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return fmt.Errorf("新增 known_hosts 失败: %w", err)
	}

	writer := bufio.NewWriter(file)
	if _, err := writer.WriteString(line + "\n"); err != nil {
		_ = file.Close()
		return fmt.Errorf("新增 known_hosts 失败: %w", err)
	}
	if err := writer.Flush(); err != nil {
		_ = file.Close()
		return fmt.Errorf("新增 known_hosts 失败: %w", err)
	}
	if err := file.Sync(); err != nil {
		_ = file.Close()
		return fmt.Errorf("新增 known_hosts 失败: %w", err)
	}
	if err := file.Close(); err != nil {
		return fmt.Errorf("新增 known_hosts 失败: %w", err)
	}

	logger.Info("SSH", extractHostIP(hostname), "检测到新主机密钥，已写入 known_hosts: keyType=%s fingerprint=%s",
		key.Type(), ssh.FingerprintSHA256(key))
	return nil
}

// RemoveKnownHost 删除 known_hosts 中与指定主机完全匹配的记录。
func RemoveKnownHost(path string, hostname string) (bool, error) {
	hostIP := extractHostIP(hostname)
	normalizedHost := knownhosts.Normalize(strings.TrimSpace(hostname))
	if normalizedHost == "" {
		return false, fmt.Errorf("主机地址为空")
	}

	knownHostsMu.Lock()
	defer knownHostsMu.Unlock()

	if err := ensureKnownHostsFileLocked(path); err != nil {
		logger.Error("SSH", hostIP, "RemoveKnownHost 初始化文件失败: err=%v", err)
		return false, err
	}

	file, err := os.Open(path)
	if err != nil {
		logger.Error("SSH", hostIP, "RemoveKnownHost 打开文件失败: err=%v", err)
		return false, err
	}

	keptLines := make([]string, 0)
	removed := false
	scanner := bufio.NewScanner(file)
	for scanner.Scan() {
		line := scanner.Text()
		trimmed := strings.TrimSpace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			keptLines = append(keptLines, line)
			continue
		}

		fields := strings.Fields(line)
		if len(fields) == 0 {
			keptLines = append(keptLines, line)
			continue
		}

		hosts := strings.Split(fields[0], ",")
		matched := false
		for _, host := range hosts {
			if strings.TrimSpace(host) == normalizedHost {
				matched = true
				break
			}
		}
		if matched {
			removed = true
			continue
		}

		keptLines = append(keptLines, line)
	}
	scanErr := scanner.Err()
	// 先显式关闭读句柄，确保 Windows 下后续 os.Rename 原子替换不会因句柄占用失败
	closeErr := file.Close()
	if scanErr != nil {
		return false, scanErr
	}
	if closeErr != nil {
		return false, closeErr
	}

	if !removed {
		return false, nil
	}

	content := strings.Join(keptLines, "\n")
	if len(keptLines) > 0 {
		content += "\n"
	}

	// 同目录创建临时文件 -> 0600 权限 -> 写入 -> Sync -> Close -> os.Rename 原子替换
	dir := filepath.Dir(path)
	tmpFile, err := os.CreateTemp(dir, ".known_hosts.tmp-*")
	if err != nil {
		return false, err
	}
	tmpPath := tmpFile.Name()
	cleanupTmp := true
	defer func() {
		if cleanupTmp {
			_ = os.Remove(tmpPath)
		}
	}()

	if err := tmpFile.Chmod(0600); err != nil {
		_ = tmpFile.Close()
		return false, err
	}
	if _, err := tmpFile.WriteString(content); err != nil {
		_ = tmpFile.Close()
		return false, err
	}
	if err := tmpFile.Sync(); err != nil {
		_ = tmpFile.Close()
		return false, err
	}
	if err := tmpFile.Close(); err != nil {
		return false, err
	}

	if err := os.Rename(tmpPath, path); err != nil {
		logger.Error("SSH", hostIP, "RemoveKnownHost 原子替换文件失败: err=%v", err)
		return false, err
	}
	cleanupTmp = false
	logger.Info("SSH", hostIP, "已从 known_hosts 移除主机记录: host=%s", normalizedHost)
	return true, nil
}
