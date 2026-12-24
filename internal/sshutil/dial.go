package sshutil

import (
	"context"
	"fmt"
	"net"
	"strings"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"golang.org/x/crypto/ssh"
	"golang.org/x/net/proxy"
)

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

	if proxyAddr != "" {
		cleanedProxy := strings.TrimPrefix(proxyAddr, "socks5://")
		cleanedProxy = strings.TrimPrefix(cleanedProxy, "socks5h://")
		logger.Verbose("SSH", target, "使用 SOCKS5 代理 %s 进行拨号", cleanedProxy)
		forwardDialer := &net.Dialer{Timeout: timeout}
		dialer, pErr := proxy.SOCKS5("tcp", cleanedProxy, nil, forwardDialer)
		if pErr != nil {
			return nil, nil, fmt.Errorf("创建 SOCKS5 代理拨号器失败: %w", pErr)
		}

		if contextDialer, ok := dialer.(proxy.ContextDialer); ok {
			conn, err = contextDialer.DialContext(ctx, "tcp", target)
		} else {
			conn, err = dialer.Dial("tcp", target)
		}
		if err != nil {
			return nil, nil, fmt.Errorf("SOCKS5 代理连接 %s 失败: %w", target, err)
		}
	} else {
		d := net.Dialer{Timeout: timeout}
		conn, err = d.DialContext(ctx, "tcp", target)
		if err != nil {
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
