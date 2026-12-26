package executor

import (
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/connutil"
)

type blockingCloseConn struct {
	closeStarted chan struct{}
	releaseClose chan struct{}
	closeOnce    sync.Once
	closed       atomic.Bool
}

func (c *blockingCloseConn) Read(p []byte) (int, error)         { return 0, io.EOF }
func (c *blockingCloseConn) Write(p []byte) (int, error)        { return len(p), nil }
func (c *blockingCloseConn) SendCommand(string) (string, error) { return "", nil }
func (c *blockingCloseConn) SendRawBytes([]byte) error          { return nil }
func (c *blockingCloseConn) SetReadDeadline(time.Time) error    { return nil }
func (c *blockingCloseConn) CancelRead()                        {}
func (c *blockingCloseConn) IsClosed() bool                     { return c.closed.Load() }
func (c *blockingCloseConn) RemoteAddr() string                 { return "10.26.0.1:22" }
func (c *blockingCloseConn) Close() error {
	c.closeOnce.Do(func() {
		close(c.closeStarted)
		<-c.releaseClose
		c.closed.Store(true)
	})
	return nil
}

// L-26: 验证 DeviceExecutor.ensureChannel 替换旧通道时，在释放 e.sessionMu 之后再调用 oldCh.Close()，
// 即使旧连接 Close() I/O 阻塞也绝不锁死 e.sessionMu。
func TestEnsureChannelClosesOldChannelOutsideSessionLock(t *testing.T) {
	oldConn := &blockingCloseConn{
		closeStarted: make(chan struct{}),
		releaseClose: make(chan struct{}),
	}
	newConn := &blockingCloseConn{
		closeStarted: make(chan struct{}),
		releaseClose: make(chan struct{}),
	}
	close(newConn.releaseClose)

	oldTr := connutil.NewStreamTransport(oldConn, 1024)
	oldCh := NewCLIChannel(CLIChannelConfig{
		Transport: oldTr,
		Vendor:    "huawei",
		DeviceIP:  "10.26.0.1",
	})

	exec := &DeviceExecutor{
		IP:        "10.26.0.1",
		conn:      newConn, // 已切换为新连接，触发 ensureChannel 替换旧通道
		transport: oldTr,
		channel:   oldCh,
	}

	done := make(chan *CLIChannel, 1)
	go func() {
		done <- exec.ensureChannel(80, "huawei")
	}()

	// 等待 ensureChannel 进入 oldCh.Close() -> oldConn.Close()
	select {
	case <-oldConn.closeStarted:
	case <-time.After(2 * time.Second):
		close(oldConn.releaseClose)
		t.Fatal("等待 ensureChannel 关闭旧通道超时")
	}

	// 在 oldCh.Close() 阻塞期间，尝试获取 e.sessionMu 必须立即成功（证明已锁外关闭）
	lockAcquired := make(chan struct{})
	go func() {
		exec.sessionMu.Lock()
		exec.sessionMu.Unlock()
		close(lockAcquired)
	}()

	select {
	case <-lockAcquired:
	case <-time.After(200 * time.Millisecond):
		close(oldConn.releaseClose)
		t.Fatal("ensureChannel 在 oldCh.Close() 阻塞期间仍持有 sessionMu")
	}

	close(oldConn.releaseClose)

	select {
	case newCh := <-done:
		if newCh == nil || newCh == oldCh {
			t.Fatalf("ensureChannel 应返回全新的 CLIChannel")
		}
		_ = newCh.Close()
	case <-time.After(2 * time.Second):
		t.Fatal("ensureChannel 未在释放旧连接 Close 后及时返回")
	}
}
