package sshutil

import (
	"context"
	"net"
	"testing"
	"time"

	"golang.org/x/crypto/ssh"
)

func TestDialWithProxy_HandshakeTimeout(t *testing.T) {
	// 启动一个接受连接但永不发送 SSH Banner 的本地 TCP 监听，模拟卡死握手
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("启动测试监听失败: %v", err)
	}
	defer ln.Close()

	done := make(chan struct{})
	defer close(done)
	go func() {
		conn, acceptErr := ln.Accept()
		if acceptErr != nil {
			return
		}
		defer conn.Close()
		<-done
	}()

	cfg := &ssh.ClientConfig{
		User:            "admin",
		Auth:            []ssh.AuthMethod{ssh.Password("secret")},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         150 * time.Millisecond,
	}

	start := time.Now()
	client, conn, err := DialWithProxy(context.Background(), ln.Addr().String(), cfg, "")
	elapsed := time.Since(start)

	if err == nil {
		if client != nil {
			_ = client.Close()
		}
		if conn != nil {
			_ = conn.Close()
		}
		t.Fatal("期望握手超时返回错误，实际成功")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("握手超时未及时生效，耗时过长: %v", elapsed)
	}
}

func TestDialWithProxy_ContextCancelDuringHandshake(t *testing.T) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("启动测试监听失败: %v", err)
	}
	defer ln.Close()

	done := make(chan struct{})
	defer close(done)
	go func() {
		conn, acceptErr := ln.Accept()
		if acceptErr != nil {
			return
		}
		defer conn.Close()
		<-done
	}()

	cfg := &ssh.ClientConfig{
		User:            "admin",
		Auth:            []ssh.AuthMethod{ssh.Password("secret")},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         10 * time.Second, // 较长超时，验证 ctx.Done() 能提前中断握手
	}

	ctx, cancel := context.WithCancel(context.Background())
	go func() {
		time.Sleep(100 * time.Millisecond)
		cancel()
	}()

	start := time.Now()
	client, conn, err := DialWithProxy(ctx, ln.Addr().String(), cfg, "")
	elapsed := time.Since(start)

	if err == nil {
		if client != nil {
			_ = client.Close()
		}
		if conn != nil {
			_ = conn.Close()
		}
		t.Fatal("期望上下文取消中断握手并返回错误")
	}
	if elapsed > 2*time.Second {
		t.Fatalf("上下文取消未及时中断 SSH 握手，耗时: %v", elapsed)
	}
}
