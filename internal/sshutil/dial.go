package sshutil

import (
	"context"
	"fmt"
	"net"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"golang.org/x/crypto/ssh"
	"golang.org/x/net/proxy"
)

// JumpHostConfig SSH 跳板机隧道配置。
type JumpHostConfig struct {
	IP             string
	Port           int
	Username       string
	Password       string
	Timeout        time.Duration
	ProxyAddr      string
	Algorithms     *models.SSHAlgorithmSettings
	HostKeyPolicy  string
	KnownHostsPath string
}

// buildJumpSSHClientConfig 为跳板机构造 SSH 客户端配置。
func buildJumpSSHClientConfig(jump *JumpHostConfig, fallbackTimeout time.Duration) (*ssh.ClientConfig, string, error) {
	if jump == nil || strings.TrimSpace(jump.IP) == "" {
		return nil, "", fmt.Errorf("跳板机地址为空")
	}
	port := jump.Port
	if port <= 0 {
		port = 22
	}
	timeout := jump.Timeout
	if timeout <= 0 {
		timeout = fallbackTimeout
	}
	hostKeyCallback, err := buildHostKeyCallback(Config{
		IP:             jump.IP,
		Port:           port,
		HostKeyPolicy:  jump.HostKeyPolicy,
		KnownHostsPath: jump.KnownHostsPath,
	})
	if err != nil {
		return nil, "", fmt.Errorf("初始化跳板机主机密钥校验失败: %w", err)
	}
	cfg := &ssh.ClientConfig{
		User:            jump.Username,
		Auth:            buildAuthMethodsForHost(jump.IP, jump.Password),
		HostKeyCallback: hostKeyCallback,
		Timeout:         timeout,
	}
	applyAlgorithmConfig(cfg, jump.Algorithms)
	target := net.JoinHostPort(strings.TrimSpace(jump.IP), strconv.Itoa(port))
	return cfg, target, nil
}

// DialTCPViaJumpHost 先建立到跳板机的 SSH 连接，再通过隧道拨号目标 TCP 地址（供 Telnet/自定义协议复用）。
// 调用方负责关闭返回的 net.Conn 与 jumpClient。
func DialTCPViaJumpHost(ctx context.Context, jump *JumpHostConfig, target string, timeout time.Duration) (net.Conn, *ssh.Client, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	jumpSSHCfg, jumpTarget, err := buildJumpSSHClientConfig(jump, timeout)
	if err != nil {
		return nil, nil, err
	}

	targetIP := extractHostIP(target)
	logger.Debug("SSH", targetIP, "正在通过跳板机 %s 建立 TCP 隧道 -> %s", jumpTarget, target)
	jumpClient, _, err := DialWithProxy(ctx, jumpTarget, jumpSSHCfg, jump.ProxyAddr)
	if err != nil {
		logger.Warn("SSH", targetIP, "连接跳板机 %s 失败: %v", jumpTarget, err)
		return nil, nil, fmt.Errorf("连接跳板机 %s 失败: %w", jumpTarget, err)
	}

	dialTimeout := timeout
	if dialTimeout <= 0 {
		dialTimeout = jumpSSHCfg.Timeout
	}
	dialCtx := ctx
	var cancel context.CancelFunc
	if dialTimeout > 0 {
		dialCtx, cancel = context.WithTimeout(ctx, dialTimeout)
		defer cancel()
	}

	type dialRes struct {
		conn net.Conn
		err  error
	}
	resCh := make(chan dialRes, 1)
	go func() {
		conn, derr := jumpClient.Dial("tcp", target)
		resCh <- dialRes{conn: conn, err: derr}
	}()

	select {
	case res := <-resCh:
		if res.err != nil {
			_ = jumpClient.Close()
			return nil, nil, fmt.Errorf("经跳板机 %s 拨号目标 %s 失败: %w", jumpTarget, target, res.err)
		}
		return res.conn, jumpClient, nil
	case <-dialCtx.Done():
		_ = jumpClient.Close()
		return nil, nil, fmt.Errorf("经跳板机 %s 拨号目标 %s 已取消或超时: %w", jumpTarget, target, dialCtx.Err())
	}
}

// DialViaJumpHost 通过 SSH 跳板机隧道建立到目标设备的嵌套 SSH 连接。
// 返回 (目标 ssh.Client, 隧道 conn, 跳板机 ssh.Client, error)，调用方须级联关闭。
func DialViaJumpHost(ctx context.Context, jump *JumpHostConfig, target string, targetSSHCfg *ssh.ClientConfig) (*ssh.Client, net.Conn, *ssh.Client, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var timeout time.Duration
	if targetSSHCfg != nil {
		timeout = targetSSHCfg.Timeout
	}

	tunnelConn, jumpClient, err := DialTCPViaJumpHost(ctx, jump, target, timeout)
	if err != nil {
		return nil, nil, nil, err
	}

	// 在隧道连接上完成目标设备 SSH 握手（含 ctx 取消与超时保护）
	handshakeDone := make(chan struct{})
	watchDone := make(chan struct{})
	var ctxCanceled atomic.Bool
	var timer *time.Timer
	if timeout > 0 {
		timer = time.AfterFunc(timeout, func() {
			ctxCanceled.Store(true)
			_ = tunnelConn.Close()
		})
	}
	go func() {
		defer close(watchDone)
		select {
		case <-ctx.Done():
			ctxCanceled.Store(true)
			_ = tunnelConn.Close()
		case <-handshakeDone:
		}
	}()

	c, chans, reqs, err := ssh.NewClientConn(tunnelConn, target, targetSSHCfg)
	close(handshakeDone)
	if timer != nil {
		timer.Stop()
	}
	<-watchDone

	if err != nil {
		_ = tunnelConn.Close()
		_ = jumpClient.Close()
		if ctxCanceled.Load() && ctx.Err() != nil {
			return nil, nil, nil, fmt.Errorf("经跳板机 SSH 握手已取消: %w", ctx.Err())
		}
		return nil, nil, nil, fmt.Errorf("经跳板机 SSH 握手失败: %w", err)
	}
	if ctxCanceled.Load() && ctx.Err() != nil {
		_ = c.Close()
		_ = tunnelConn.Close()
		_ = jumpClient.Close()
		return nil, nil, nil, fmt.Errorf("经跳板机 SSH 握手已取消: %w", ctx.Err())
	}

	client := ssh.NewClient(c, chans, reqs)
	return client, tunnelConn, jumpClient, nil
}

// DialWithProxy 通过直连或 SOCKS5 代理建立底层 TCP 与 SSH 连接
func DialWithProxy(ctx context.Context, target string, sshConfig *ssh.ClientConfig, proxyAddr string) (*ssh.Client, net.Conn, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	var timeout time.Duration
	if sshConfig != nil {
		timeout = sshConfig.Timeout
	}

	var conn net.Conn
	var err error

	targetIP := extractHostIP(target)
	if proxyAddr != "" {
		cleanedProxy := strings.TrimPrefix(proxyAddr, "socks5://")
		cleanedProxy = strings.TrimPrefix(cleanedProxy, "socks5h://")
		logger.Debug("SSH", targetIP, "使用 SOCKS5 代理 %s 拨号 -> %s", cleanedProxy, target)
		forwardDialer := &net.Dialer{Timeout: timeout}
		dialer, pErr := proxy.SOCKS5("tcp", cleanedProxy, nil, forwardDialer)
		if pErr != nil {
			logger.Warn("SSH", targetIP, "创建 SOCKS5 代理拨号器失败: proxy=%s err=%v", cleanedProxy, pErr)
			return nil, nil, fmt.Errorf("创建 SOCKS5 代理拨号器失败: %w", pErr)
		}

		if contextDialer, ok := dialer.(proxy.ContextDialer); ok {
			conn, err = contextDialer.DialContext(ctx, "tcp", target)
		} else {
			conn, err = dialer.Dial("tcp", target)
		}
		if err != nil {
			logger.Warn("SSH", targetIP, "SOCKS5 代理连接 %s 失败: %v", target, err)
			return nil, nil, fmt.Errorf("SOCKS5 代理连接 %s 失败: %w", target, err)
		}
	} else {
		logger.Verbose("SSH", targetIP, "直连 TCP 拨号 -> %s (timeout=%v)", target, timeout)
		d := net.Dialer{Timeout: timeout}
		conn, err = d.DialContext(ctx, "tcp", target)
		if err != nil {
			logger.Debug("SSH", targetIP, "TCP 拨号 %s 失败: %v", target, err)
			return nil, nil, fmt.Errorf("TCP 拨号 %s 失败: %w", target, err)
		}
	}

	// 计算握手截止时间: min(now+timeout, ctxDeadline)
	var handshakeDeadline time.Time
	if timeout > 0 {
		handshakeDeadline = time.Now().Add(timeout)
	}
	if ctxDeadline, ok := ctx.Deadline(); ok {
		if handshakeDeadline.IsZero() || ctxDeadline.Before(handshakeDeadline) {
			handshakeDeadline = ctxDeadline
		}
	}
	if !handshakeDeadline.IsZero() {
		_ = conn.SetDeadline(handshakeDeadline)
	}

	// 监听 ctx.Done()，确保握手期间上下文取消能立即关闭底层连接并解除阻塞
	handshakeDone := make(chan struct{})
	watchDone := make(chan struct{})
	var ctxCanceled atomic.Bool
	go func() {
		defer close(watchDone)
		select {
		case <-ctx.Done():
			ctxCanceled.Store(true)
			_ = conn.Close()
		case <-handshakeDone:
		}
	}()

	c, chans, reqs, err := ssh.NewClientConn(conn, target, sshConfig)
	close(handshakeDone)
	<-watchDone

	if err != nil {
		_ = conn.Close()
		if ctxCanceled.Load() && ctx.Err() != nil {
			return nil, nil, fmt.Errorf("SSH 握手已取消: %w", ctx.Err())
		}
		return nil, nil, fmt.Errorf("SSH 握手失败: %w", err)
	}
	if ctxCanceled.Load() {
		_ = c.Close()
		_ = conn.Close()
		return nil, nil, fmt.Errorf("SSH 握手已取消: %w", ctx.Err())
	}

	// 握手成功后清除 deadline，避免后续长会话读写受握手超时影响
	_ = conn.SetDeadline(time.Time{})

	client := ssh.NewClient(c, chans, reqs)
	return client, conn, nil
}
