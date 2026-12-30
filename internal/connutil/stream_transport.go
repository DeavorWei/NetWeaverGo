package connutil

import (
	"context"
	"fmt"
	"io"
	"net"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
)

// StreamChunk represents a single copied chunk read from a DeviceConnection.
type StreamChunk struct {
	Data []byte
	Err  error
}

type stderrProvider interface {
	Stderr() io.Reader
}

// StreamTransport owns the single connection-scoped readPump and optional stderr
// drainer goroutine for a DeviceConnection.
//
// Design invariants:
//   - readCh is intentionally unbuffered so eager/non-blocking readers (including
//     scripted mock readers in tests) do not read ahead and scramble chunks across
//     command boundaries.
//   - Timeouts and context cancellations are enforced exclusively by select on
//     readCh / ctx.Done() / timers; we NEVER call SetReadDeadline on the underlying
//     SSH TCP socket because golang.org/x/crypto/ssh permanently tears down the mux
//     on a read timeout.
type StreamTransport struct {
	conn       DeviceConnection
	bufferSize int

	mu       sync.Mutex
	started  bool
	readDone atomic.Bool
	closed   atomic.Bool

	pumpCtx    context.Context
	pumpCancel context.CancelFunc
	readCh     chan StreamChunk
	doneCh     chan struct{}
	closeOnce  sync.Once
	wg         sync.WaitGroup
}

// NewStreamTransport constructs a StreamTransport wrapping conn.
func NewStreamTransport(conn DeviceConnection, bufferSize int) *StreamTransport {
	if bufferSize <= 0 {
		bufferSize = 32 * 1024
	}
	pumpCtx, pumpCancel := context.WithCancel(context.Background())
	return &StreamTransport{
		conn:       conn,
		bufferSize: bufferSize,
		pumpCtx:    pumpCtx,
		pumpCancel: pumpCancel,
		readCh:     make(chan StreamChunk),
		doneCh:     make(chan struct{}),
	}
}

// Conn returns the wrapped DeviceConnection.
func (t *StreamTransport) Conn() DeviceConnection {
	if t == nil {
		return nil
	}
	return t.conn
}

// Start idempotently launches the single readPump and optional stderr drainer.
func (t *StreamTransport) Start() {
	if t == nil || t.conn == nil {
		return
	}
	t.mu.Lock()
	if t.started || t.closed.Load() {
		t.mu.Unlock()
		return
	}
	t.started = true
	t.mu.Unlock()

	// Ensure any stale deadline set during dial/init does not poison the stream.
	if err := t.conn.SetReadDeadline(time.Time{}); err != nil {
		logger.Warn("StreamTransport", t.remoteHostIP(), "清除读取超时失败: %v", err)
	}

	// Launch single connection-scoped stderr drainer if supported (SSH).
	if sp, ok := t.conn.(stderrProvider); ok {
		stderr := sp.Stderr()
		if stderr != nil {
			t.wg.Add(1)
			go t.runStderrDrainer(stderr)
		}
	}

	// Launch single connection-scoped stdout readPump.
	t.wg.Add(1)
	go t.runReadPump()
}

func (t *StreamTransport) runReadPump() {
	defer t.wg.Done()
	defer t.readDone.Store(true)
	defer close(t.readCh)
	defer func() {
		if r := recover(); r != nil {
			logger.Error("StreamTransport", t.remoteHostIP(), "readPump panic recovered: %v\n%s", r, string(debug.Stack()))
		}
	}()

	buf := make([]byte, t.bufferSize)
	for {
		select {
		case <-t.pumpCtx.Done():
			return
		default:
		}

		n, err := t.conn.Read(buf)
		var data []byte
		if n > 0 {
			data = make([]byte, n)
			copy(data, buf[:n])
		}

		select {
		case t.readCh <- StreamChunk{Data: data, Err: err}:
		case <-t.pumpCtx.Done():
			return
		}

		if err != nil {
			if err == io.EOF || t.closed.Load() {
				logger.Debug("StreamTransport", t.remoteHostIP(), "readPump 正常退出: closed=%v err=%v", t.closed.Load(), err)
			} else {
				logger.Warn("StreamTransport", t.remoteHostIP(), "readPump 异常退出: %v", err)
			}
			return
		}
	}
}

func (t *StreamTransport) runStderrDrainer(stderr io.Reader) {
	defer t.wg.Done()
	defer func() {
		if r := recover(); r != nil {
			logger.Error("StreamTransport", t.remoteHostIP(), "stderr drainer panic recovered: %v\n%s", r, string(debug.Stack()))
		}
	}()

	buf := make([]byte, 4096)
	for {
		select {
		case <-t.pumpCtx.Done():
			return
		default:
		}
		n, err := stderr.Read(buf)
		if err != nil {
			return
		}
		if n > 0 && logger.IsVerboseEnabled() {
			preview := buf[:n]
			if len(preview) > 200 {
				preview = preview[:200]
			}
			logger.Verbose("StreamTransport", t.remoteHostIP(), "stderr 丢弃 %d bytes: %q", n, string(preview))
		}
	}
}

// ReadCh returns the unbuffered chunk channel fed by the single readPump.
func (t *StreamTransport) ReadCh() <-chan StreamChunk {
	if t == nil {
		ch := make(chan StreamChunk)
		close(ch)
		return ch
	}
	return t.readCh
}

// Done returns a channel closed when Close() is initiated.
func (t *StreamTransport) Done() <-chan struct{} {
	if t == nil {
		ch := make(chan struct{})
		close(ch)
		return ch
	}
	return t.doneCh
}

// ReadChunk waits for the next StreamChunk or ctx cancellation without touching
// the underlying connection's read deadline.
func (t *StreamTransport) ReadChunk(ctx context.Context) (StreamChunk, error) {
	if t == nil {
		return StreamChunk{Err: io.EOF}, io.EOF
	}
	if ctx == nil {
		ctx = context.Background()
	}
	select {
	case <-ctx.Done():
		return StreamChunk{}, ctx.Err()
	case <-t.doneCh:
		return StreamChunk{Err: io.EOF}, io.EOF
	case chunk, ok := <-t.readCh:
		if !ok {
			return StreamChunk{Err: io.EOF}, io.EOF
		}
		if len(chunk.Data) == 0 && chunk.Err != nil {
			return chunk, chunk.Err
		}
		return chunk, nil
	}
}

// WriteCommand sends a command line terminated by protocol EOL.
func (t *StreamTransport) WriteCommand(cmd string) error {
	if t == nil || t.conn == nil || t.closed.Load() {
		logger.Warn("StreamTransport", t.remoteHostIP(), "WriteCommand 失败: transport 已关闭")
		return fmt.Errorf("transport closed")
	}
	_, err := t.conn.SendCommand(cmd)
	return err
}

// WriteRaw sends raw bytes (e.g. pager space, confirm Y/N) without adding EOL.
func (t *StreamTransport) WriteRaw(data []byte) error {
	if t == nil || t.conn == nil || t.closed.Load() {
		logger.Warn("StreamTransport", t.remoteHostIP(), "WriteRaw 失败: transport 已关闭")
		return fmt.Errorf("transport closed")
	}
	return t.conn.SendRawBytes(data)
}

// IsClosed reports whether Close() was called, the underlying conn is closed,
// or the readPump has exited due to EOF/error.
func (t *StreamTransport) IsClosed() bool {
	if t == nil || t.conn == nil {
		return true
	}
	return t.closed.Load() || t.readDone.Load() || t.conn.IsClosed()
}

// Close idempotently stops the pump goroutines and closes the underlying connection.
func (t *StreamTransport) Close() error {
	if t == nil {
		return nil
	}
	var closeErr error
	t.closeOnce.Do(func() {
		t.closed.Store(true)
		close(t.doneCh)
		if t.pumpCancel != nil {
			t.pumpCancel()
		}
		if t.conn != nil {
			closeErr = t.conn.Close()
			if closeErr != nil {
				logger.Warn("StreamTransport", t.remoteHostIP(), "关闭底层连接失败: %v", closeErr)
			}
		}
	})
	return closeErr
}

// Wait blocks until the background pump goroutines have exited.
// Callers should only invoke Wait after Close() if deterministic teardown is needed.
func (t *StreamTransport) Wait() {
	if t == nil {
		return
	}
	t.wg.Wait()
}

func (t *StreamTransport) remoteHostIP() string {
	if t == nil || t.conn == nil {
		return "-"
	}
	addr := strings.TrimSpace(t.conn.RemoteAddr())
	if host, _, err := net.SplitHostPort(addr); err == nil && host != "" {
		return host
	}
	return strings.Trim(addr, "[]")
}
