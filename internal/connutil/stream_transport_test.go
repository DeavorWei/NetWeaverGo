package connutil

import (
	"context"
	"io"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeStderrConn struct {
	reader      io.Reader
	writer      io.Writer
	stderr      io.Reader
	closed      atomic.Bool
	closeOnce   sync.Once
	closeCh     chan struct{}
	stderrCalls atomic.Int32
}

func newFakeStderrConn(r io.Reader, w io.Writer, stderr io.Reader) *fakeStderrConn {
	return &fakeStderrConn{
		reader:  r,
		writer:  w,
		stderr:  stderr,
		closeCh: make(chan struct{}),
	}
}

func (f *fakeStderrConn) Read(p []byte) (int, error) {
	if f.reader == nil {
		<-f.closeCh
		return 0, io.EOF
	}
	return f.reader.Read(p)
}

func (f *fakeStderrConn) Write(p []byte) (int, error) {
	if f.writer == nil {
		return len(p), nil
	}
	return f.writer.Write(p)
}

func (f *fakeStderrConn) Close() error {
	f.closeOnce.Do(func() {
		f.closed.Store(true)
		close(f.closeCh)
	})
	return nil
}

func (f *fakeStderrConn) SendCommand(cmd string) (string, error) {
	_, err := f.Write([]byte(cmd + "\n"))
	return "", err
}

func (f *fakeStderrConn) SendRawBytes(data []byte) error {
	_, err := f.Write(data)
	return err
}

func (f *fakeStderrConn) SetReadDeadline(deadline time.Time) error { return nil }
func (f *fakeStderrConn) CancelRead()                              {}
func (f *fakeStderrConn) IsClosed() bool                           { return f.closed.Load() }
func (f *fakeStderrConn) RemoteAddr() string                       { return "127.0.0.1:22" }
func (f *fakeStderrConn) Stderr() io.Reader {
	f.stderrCalls.Add(1)
	return f.stderr
}

type blockingReader struct {
	chunks chan []byte
	done   chan struct{}
}

func (b *blockingReader) Read(p []byte) (int, error) {
	select {
	case data, ok := <-b.chunks:
		if !ok {
			return 0, io.EOF
		}
		return copy(p, data), nil
	case <-b.done:
		return 0, io.EOF
	}
}

func TestStreamTransport_SinglePumpAndStderrDrainer(t *testing.T) {
	r := &blockingReader{chunks: make(chan []byte, 4), done: make(chan struct{})}
	errR := &blockingReader{chunks: make(chan []byte, 4), done: make(chan struct{})}
	conn := newFakeStderrConn(r, io.Discard, errR)

	tr := NewStreamTransport(conn, 1024)
	// Calling Start repeatedly must only start one readPump and one stderr drainer.
	tr.Start()
	tr.Start()
	tr.Start()

	r.chunks <- []byte("chunk-1")
	r.chunks <- []byte("chunk-2")
	errR.chunks <- []byte("stderr noise")

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()

	c1, err := tr.ReadChunk(ctx)
	if err != nil || string(c1.Data) != "chunk-1" {
		t.Fatalf("unexpected chunk 1: data=%q err=%v", c1.Data, err)
	}
	c2, err := tr.ReadChunk(ctx)
	if err != nil || string(c2.Data) != "chunk-2" {
		t.Fatalf("unexpected chunk 2: data=%q err=%v", c2.Data, err)
	}

	if got := conn.stderrCalls.Load(); got != 1 {
		t.Fatalf("expected Stderr() to be called exactly once, got %d", got)
	}

	close(r.done)
	close(errR.done)
	if err := tr.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}
	if err := tr.Close(); err != nil {
		t.Fatalf("second Close should be idempotent, got %v", err)
	}
	if !tr.IsClosed() {
		t.Fatal("expected transport to report closed after Close()")
	}
}

func TestStreamTransport_EOFMarksClosed(t *testing.T) {
	r := &blockingReader{chunks: make(chan []byte, 2), done: make(chan struct{})}
	conn := newFakeStderrConn(r, io.Discard, nil)

	tr := NewStreamTransport(conn, 1024)
	tr.Start()

	r.chunks <- []byte("final-data")
	close(r.chunks)

	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()

	c1, err := tr.ReadChunk(ctx)
	if err != nil || string(c1.Data) != "final-data" {
		t.Fatalf("unexpected final chunk: data=%q err=%v", c1.Data, err)
	}
	c2, err := tr.ReadChunk(ctx)
	if err != io.EOF && c2.Err != io.EOF {
		t.Fatalf("expected EOF on closed reader, got chunk=%+v err=%v", c2, err)
	}

	// Wait briefly for readPump goroutine exit flag to settle.
	deadline := time.Now().Add(500 * time.Millisecond)
	for time.Now().Before(deadline) && !tr.IsClosed() {
		time.Sleep(5 * time.Millisecond)
	}
	if !tr.IsClosed() {
		t.Fatal("expected transport to report closed after EOF")
	}
}

func TestStreamTransport_ReadChunkCancelDoesNotKillConnection(t *testing.T) {
	r := &blockingReader{chunks: make(chan []byte, 2), done: make(chan struct{})}
	conn := newFakeStderrConn(r, io.Discard, nil)

	tr := NewStreamTransport(conn, 1024)
	tr.Start()
	defer func() {
		close(r.done)
		_ = tr.Close()
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()

	if _, err := tr.ReadChunk(ctx); err != context.DeadlineExceeded {
		t.Fatalf("expected context.DeadlineExceeded, got %v", err)
	}
	if conn.IsClosed() {
		t.Fatal("ReadChunk cancellation must NOT close or set deadline on underlying connection")
	}
}
