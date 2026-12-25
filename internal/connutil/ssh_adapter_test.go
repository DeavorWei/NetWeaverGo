package connutil

import (
	"bytes"
	"strings"
	"sync"
	"testing"

	"github.com/NetWeaverGo/core/internal/sshutil"
)

type lockedWriteCloser struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (w *lockedWriteCloser) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.buf.Write(p)
}

func (w *lockedWriteCloser) Close() error { return nil }

func TestSSHConnectionAdapter_StderrAndConcurrentWrite(t *testing.T) {
	stdin := &lockedWriteCloser{}
	stderr := strings.NewReader("err-output")
	client := &sshutil.SSHClient{
		IP:     "10.0.0.1",
		Port:   22,
		Stdin:  stdin,
		Stderr: stderr,
	}
	adapter := NewSSHConnectionAdapter(client)

	if adapter.Stderr() == nil {
		t.Fatal("SSHConnectionAdapter.Stderr() 应返回底层 Stderr 读取器")
	}

	var wg sync.WaitGroup
	for i := 0; i < 16; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, err := adapter.Write([]byte("ping\n")); err != nil {
				t.Errorf("并发 Write 不应失败: %v", err)
			}
		}()
	}
	wg.Wait()

	if err := adapter.Close(); err != nil {
		t.Fatalf("Close 失败: %v", err)
	}
	if _, err := adapter.Write([]byte("after-close\n")); err == nil {
		t.Fatal("连接关闭后 Write 应返回错误")
	}
}
