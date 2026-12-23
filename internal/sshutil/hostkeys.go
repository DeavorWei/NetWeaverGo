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

var knownHostsWriteMu sync.Mutex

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

// createKeyboardInteractiveHandler 创建键盘交互认证处理器
// 用于处理 SSH 键盘交互式认证，当问题包含 "password" 时返回密码
func createKeyboardInteractiveHandler(password string) ssh.KeyboardInteractiveChallenge {
	return func(user, instruction string, questions []string, echos []bool) (answers []string, err error) {
		answers = make([]string, len(questions))
		for i, q := range questions {
			if strings.Contains(strings.ToLower(q), "password") {
				answers[i] = password
			}
		}
		return answers, nil
	}
}

// buildAuthMethods 构造 SSH 认证方法列表
// 返回 Password 和 KeyboardInteractive 两种认证方法，支持大多数网络设备的 SSH 认证场景
func buildAuthMethods(password string) []ssh.AuthMethod {
	return []ssh.AuthMethod{
		ssh.Password(password),
		ssh.KeyboardInteractive(createKeyboardInteractiveHandler(password)),
	}
}

func strictKnownHostsCallback(path string) (ssh.HostKeyCallback, error) {
	if err := ensureKnownHostsFile(path); err != nil {
		return nil, err
	}
	cb, err := knownhosts.New(path)
	if err != nil {
		return nil, err
	}
	return cb, nil
}

func acceptNewKnownHostsCallback(path string) (ssh.HostKeyCallback, error) {
	if err := ensureKnownHostsFile(path); err != nil {
		return nil, err
	}
	strictCB, err := knownhosts.New(path)
	if err != nil {
		return nil, err
	}

	return func(hostname string, remote net.Addr, key ssh.PublicKey) error {
		err := strictCB(hostname, remote, key)
		if err == nil {
			return nil
		}

		var keyErr *knownhosts.KeyError
		if !errors.As(err, &keyErr) {
			return err
		}

		// Want 为空表示未记录该主机，按 accept_new 策略写入并放行。
		if len(keyErr.Want) == 0 {
			if appendErr := appendKnownHost(path, hostname, key); appendErr != nil {
				return fmt.Errorf("新增 known_hosts 失败: %w", appendErr)
			}
			logger.Info("SSH", hostname, "检测到新主机密钥，已写入 known_hosts")
			return nil
		}
		return fmt.Errorf("主机密钥不匹配: %w", err)
	}, nil
}

func ensureKnownHostsFile(path string) error {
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

func appendKnownHost(path string, hostname string, key ssh.PublicKey) error {
	knownHostsWriteMu.Lock()
	defer knownHostsWriteMu.Unlock()

	normalizedHost := knownhosts.Normalize(hostname)
	line := knownhosts.Line([]string{normalizedHost}, key)

	file, err := os.OpenFile(path, os.O_APPEND|os.O_WRONLY, 0600)
	if err != nil {
		return err
	}
	defer func() { _ = file.Close() }()

	writer := bufio.NewWriter(file)
	if _, err := writer.WriteString(line + "\n"); err != nil {
		return err
	}
	return writer.Flush()
}

// RemoveKnownHost 删除 known_hosts 中与指定主机完全匹配的记录。
func RemoveKnownHost(path string, hostname string) (bool, error) {
	if err := ensureKnownHostsFile(path); err != nil {
		return false, err
	}

	normalizedHost := knownhosts.Normalize(strings.TrimSpace(hostname))
	if normalizedHost == "" {
		return false, fmt.Errorf("主机地址为空")
	}

	knownHostsWriteMu.Lock()
	defer knownHostsWriteMu.Unlock()

	file, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer func() { _ = file.Close() }()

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
	if err := scanner.Err(); err != nil {
		return false, err
	}

	content := strings.Join(keptLines, "\n")
	if len(keptLines) > 0 {
		content += "\n"
	}
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		return false, err
	}
	return removed, nil
}
