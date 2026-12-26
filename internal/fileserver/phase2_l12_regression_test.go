package fileserver

import (
	"context"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/models"
)

type blockingMockFileServer struct {
	protocol    Protocol
	running     atomic.Bool
	stopStarted chan struct{}
	releaseStop chan struct{}
}

func (s *blockingMockFileServer) Start(config *models.FileServerConfig) error {
	s.running.Store(true)
	return nil
}

func (s *blockingMockFileServer) Stop() error {
	select {
	case <-s.stopStarted:
	default:
		close(s.stopStarted)
	}
	<-s.releaseStop
	s.running.Store(false)
	return nil
}

func (s *blockingMockFileServer) IsRunning() bool       { return s.running.Load() }
func (s *blockingMockFileServer) DisconnectAll() error  { return nil }
func (s *blockingMockFileServer) GetProtocol() Protocol { return s.protocol }

// L-12: 验证 Shutdown 超时返回后，后台 StopAll 协程不再占用 ServerManager.mu，
// 后续 IsRunning / GetConfig / DisconnectAll 全部即时响应、绝不卡死 UI。
func TestServerManagerShutdownTimeoutDoesNotDeadlockManagerLock(t *testing.T) {
	mgr := NewServerManager()
	mockSrv := &blockingMockFileServer{
		protocol:    ProtocolSFTP,
		stopStarted: make(chan struct{}),
		releaseStop: make(chan struct{}),
	}
	mockSrv.running.Store(true)
	cfg := &models.FileServerConfig{Protocol: string(ProtocolSFTP), Port: 2222}

	mgr.mu.Lock()
	mgr.servers[ProtocolSFTP] = mockSrv
	mgr.configs[ProtocolSFTP] = cfg
	mgr.mu.Unlock()

	ctx, cancel := context.WithTimeout(context.Background(), 80*time.Millisecond)
	defer cancel()

	err := mgr.Shutdown(ctx)
	if err == nil {
		t.Fatal("预期 Shutdown 在阻塞 Stop 时返回超时错误")
	}

	// 确保后台 StopAll 已真正进入 Stop()
	<-mockSrv.stopStarted

	// 关键验证：即使后台 StopAll 仍在阻塞，ServerManager 的查询与配置接口绝不被 m.mu 锁死
	probeDone := make(chan struct{})
	go func() {
		_ = mgr.IsRunning(ProtocolSFTP)
		_ = mgr.GetConfig(ProtocolSFTP)
		_ = mgr.IsRunning(ProtocolHTTP)
		close(probeDone)
	}()

	select {
	case <-probeDone:
	case <-time.After(200 * time.Millisecond):
		close(mockSrv.releaseStop)
		t.Fatal("Shutdown 超时后 ServerManager.mu 被泄漏协程永久占用")
	}

	close(mockSrv.releaseStop)
}

// L-12: 验证 waitGroupWithTimeout 能在超时后及时退出而不是永久挂起。
func TestWaitGroupWithTimeoutReturnsFalseOnStall(t *testing.T) {
	var wg sync.WaitGroup
	wg.Add(1)
	defer wg.Done()

	start := time.Now()
	ok := waitGroupWithTimeout(&wg, 60*time.Millisecond)
	elapsed := time.Since(start)
	if ok {
		t.Fatal("未完成的 WaitGroup 不应返回 true")
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("waitGroupWithTimeout 耗时超出预期: %v", elapsed)
	}
}

// L-12: 验证真实 SFTPServer.Stop() 在连接处理卡住（connWg 未归零）时也能在超时内返回且状态已标记为停止。
func TestSFTPServerStopWithStalledConnectionCompletesWithinTimeout(t *testing.T) {
	oldTimeout := defaultServerStopWaitTimeout
	defaultServerStopWaitTimeout = 100 * time.Millisecond
	t.Cleanup(func() { defaultServerStopWaitTimeout = oldTimeout })

	mgr := NewServerManager()
	srv := NewSFTPServer(mgr)
	srv.running = true
	srv.connWg.Add(1)
	defer srv.connWg.Done()

	start := time.Now()
	err := srv.Stop()
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("SFTPServer.Stop 返回意外错误: %v", err)
	}
	if srv.IsRunning() {
		t.Fatal("SFTPServer.Stop 返回后 IsRunning 应为 false")
	}
	if elapsed > 800*time.Millisecond {
		t.Fatalf("SFTPServer.Stop 在连接卡死时未按预期超时退出: %v", elapsed)
	}
}
