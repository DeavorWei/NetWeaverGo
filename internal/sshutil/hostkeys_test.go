package sshutil

import (
	"crypto/ed25519"
	"crypto/rand"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"golang.org/x/crypto/ssh"
)

func generateTestSSHPublicKey(t *testing.T) ssh.PublicKey {
	t.Helper()
	pub, _, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("生成测试密钥失败: %v", err)
	}
	sshPub, err := ssh.NewPublicKey(pub)
	if err != nil {
		t.Fatalf("转换 SSH 公钥失败: %v", err)
	}
	return sshPub
}

func TestHostKeys_AcceptNew_ConcurrentNoDuplicateAndConflictReject(t *testing.T) {
	khPath := filepath.Join(t.TempDir(), "known_hosts")
	key1 := generateTestSSHPublicKey(t)
	key2 := generateTestSSHPublicKey(t)
	remote := &net.TCPAddr{IP: net.ParseIP("192.168.10.1"), Port: 22}

	cb, err := acceptNewKnownHostsCallback(khPath)
	if err != nil {
		t.Fatalf("创建 accept_new 回调失败: %v", err)
	}

	// 并发对同一主机写入相同密钥，应全部放行且文件中仅保留 1 条记录
	const workers = 12
	var wg sync.WaitGroup
	errCh := make(chan error, workers)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			errCh <- cb("192.168.10.1:22", remote, key1)
		}()
	}
	wg.Wait()
	close(errCh)

	for callErr := range errCh {
		if callErr != nil {
			t.Fatalf("并发 accept_new 相同密钥失败: %v", callErr)
		}
	}

	data, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("读取 known_hosts 失败: %v", err)
	}
	lines := strings.Split(strings.TrimSpace(string(data)), "\n")
	if len(lines) != 1 {
		t.Fatalf("并发写入相同主机密钥应去重为 1 行，实际 %d 行: %q", len(lines), string(data))
	}

	// 更换不同密钥访问同一主机，必须拒绝且不得追加冲突密钥
	if err := cb("192.168.10.1:22", remote, key2); err == nil {
		t.Fatal("同一主机出现冲突密钥时必须拒绝")
	}

	dataAfter, err := os.ReadFile(khPath)
	if err != nil {
		t.Fatalf("读取 known_hosts 失败: %v", err)
	}
	linesAfter := strings.Split(strings.TrimSpace(string(dataAfter)), "\n")
	if len(linesAfter) != 1 {
		t.Fatalf("冲突密钥不得写入 known_hosts，实际 %d 行", len(linesAfter))
	}
}

func TestHostKeys_RemoveKnownHost_AtomicReplaceAndConcurrentRead(t *testing.T) {
	dir := t.TempDir()
	khPath := filepath.Join(dir, "known_hosts")
	key1 := generateTestSSHPublicKey(t)
	key2 := generateTestSSHPublicKey(t)

	cb, err := acceptNewKnownHostsCallback(khPath)
	if err != nil {
		t.Fatalf("创建 accept_new 回调失败: %v", err)
	}
	remote1 := &net.TCPAddr{IP: net.ParseIP("192.168.10.1"), Port: 22}
	remote2 := &net.TCPAddr{IP: net.ParseIP("192.168.10.2"), Port: 22}
	if err := cb("192.168.10.1:22", remote1, key1); err != nil {
		t.Fatalf("写入 host1 失败: %v", err)
	}
	if err := cb("192.168.10.2:22", remote2, key2); err != nil {
		t.Fatalf("写入 host2 失败: %v", err)
	}

	strictCB, err := strictKnownHostsCallback(khPath)
	if err != nil {
		t.Fatalf("创建 strict 回调失败: %v", err)
	}

	// 并发读取 host2 的同时原子删除 host1
	var wg sync.WaitGroup
	readErrCh := make(chan error, 10)
	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			readErrCh <- strictCB("192.168.10.2:22", remote2, key2)
		}()
	}

	removed, err := RemoveKnownHost(khPath, "192.168.10.1:22")
	wg.Wait()
	close(readErrCh)

	if err != nil {
		t.Fatalf("RemoveKnownHost 失败: %v", err)
	}
	if !removed {
		t.Fatal("期望 removed=true")
	}
	for rErr := range readErrCh {
		if rErr != nil {
			t.Fatalf("并发校验未删除主机 host2 不应失败: %v", rErr)
		}
	}

	// host1 应已被移除，strict 校验失败；host2 仍有效
	if err := strictCB("192.168.10.1:22", remote1, key1); err == nil {
		t.Fatal("已删除的 host1 不应继续通过 strict 校验")
	}
	if err := strictCB("192.168.10.2:22", remote2, key2); err != nil {
		t.Fatalf("未删除的 host2 校验失败: %v", err)
	}

	// 确认无临时文件残留
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("读取目录失败: %v", err)
	}
	if len(entries) != 1 || entries[0].Name() != "known_hosts" {
		t.Fatalf("目录中存在异常残留文件: %v", entries)
	}
}
