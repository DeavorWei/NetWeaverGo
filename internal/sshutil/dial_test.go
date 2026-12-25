package sshutil

import (
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"fmt"
	"io"
	"net"
	"strconv"
	"sync/atomic"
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

func makeTestSSHSigner(t *testing.T) ssh.Signer {
	t.Helper()
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate key failed: %v", err)
	}
	signer, err := ssh.NewSignerFromKey(priv)
	if err != nil {
		t.Fatalf("new signer failed: %v", err)
	}
	return signer
}

func startTestSSHServer(t *testing.T, allowForward bool, onClosed *atomic.Bool) (string, int) {
	t.Helper()
	signer := makeTestSSHSigner(t)
	serverCfg := &ssh.ServerConfig{
		PasswordCallback: func(c ssh.ConnMetadata, pass []byte) (*ssh.Permissions, error) {
			return nil, nil
		},
	}
	serverCfg.AddHostKey(signer)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		for {
			tcpConn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(tc net.Conn) {
				defer tc.Close()
				sConn, chans, reqs, err := ssh.NewServerConn(tc, serverCfg)
				if err != nil {
					return
				}
				go ssh.DiscardRequests(reqs)
				for newChan := range chans {
					if allowForward && newChan.ChannelType() == "direct-tcpip" {
						var payload struct {
							Host       string
							Port       uint32
							OriginHost string
							OriginPort uint32
						}
						if err := ssh.Unmarshal(newChan.ExtraData(), &payload); err != nil {
							_ = newChan.Reject(ssh.ConnectionFailed, err.Error())
							continue
						}
						dest, err := net.DialTimeout("tcp", net.JoinHostPort(payload.Host, fmt.Sprintf("%d", payload.Port)), 2*time.Second)
						if err != nil {
							_ = newChan.Reject(ssh.ConnectionFailed, err.Error())
							continue
						}
						ch, r, err := newChan.Accept()
						if err != nil {
							_ = dest.Close()
							continue
						}
						go ssh.DiscardRequests(r)
						go func() {
							_, _ = io.Copy(dest, ch)
							_ = dest.Close()
						}()
						go func() {
							_, _ = io.Copy(ch, dest)
							_ = ch.Close()
						}()
						continue
					}
					_ = newChan.Reject(ssh.UnknownChannelType, "unsupported")
				}
				_ = sConn.Wait()
				if onClosed != nil {
					onClosed.Store(true)
				}
			}(tcpConn)
		}
	}()

	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)
	return host, port
}

func TestDialViaJumpHost_TunnelsAndCascadesClose(t *testing.T) {
	var jumpClosed atomic.Bool
	jumpHost, jumpPort := startTestSSHServer(t, true, &jumpClosed)
	targetHost, targetPort := startTestSSHServer(t, false, nil)

	jumpCfg := &JumpHostConfig{
		IP:            jumpHost,
		Port:          jumpPort,
		Username:      "jump",
		Password:      "pass",
		Timeout:       3 * time.Second,
		HostKeyPolicy: hostKeyPolicyInsecure,
	}
	targetCfg := &ssh.ClientConfig{
		User:            "device",
		Auth:            []ssh.AuthMethod{ssh.Password("pass")},
		HostKeyCallback: ssh.InsecureIgnoreHostKey(),
		Timeout:         3 * time.Second,
	}

	targetAddr := net.JoinHostPort(targetHost, strconv.Itoa(targetPort))
	client, conn, jumpClient, err := DialViaJumpHost(context.Background(), jumpCfg, targetAddr, targetCfg)
	if err != nil {
		t.Fatalf("DialViaJumpHost 失败: %v", err)
	}

	sshClient := &SSHClient{
		Client:     client,
		conn:       conn,
		jumpClient: jumpClient,
	}
	if err := sshClient.Close(); err != nil {
		t.Fatalf("SSHClient.Close 失败: %v", err)
	}

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if jumpClosed.Load() {
			return
		}
		time.Sleep(15 * time.Millisecond)
	}
	t.Fatal("SSHClient.Close 后跳板机连接未被级联关闭")
}
