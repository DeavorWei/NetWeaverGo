package executor

import (
	"io"
	"strings"
	"time"
)

// scriptReader returns preset chunks sequentially, simulating a device output stream.
type scriptReader struct {
	chunks []string
	index  int
}

func (r *scriptReader) Read(p []byte) (int, error) {
	if r.index >= len(r.chunks) {
		return 0, io.EOF
	}
	chunk := r.chunks[r.index]
	r.index++
	n := copy(p, []byte(chunk))
	return n, nil
}

// writeBuffer captures bytes written by the executor/channel.
type writeBuffer struct {
	strings.Builder
}

func (w *writeBuffer) Close() error { return nil }

// mockDeviceConnection implements connutil.DeviceConnection for unit tests.
type mockDeviceConnection struct {
	reader io.Reader
	writer io.Writer
}

func (m *mockDeviceConnection) Read(p []byte) (int, error)  { return m.reader.Read(p) }
func (m *mockDeviceConnection) Write(p []byte) (int, error) { return m.writer.Write(p) }
func (m *mockDeviceConnection) Close() error                { return nil }

func (m *mockDeviceConnection) SendCommand(cmd string) (string, error) {
	_, err := m.writer.Write([]byte(cmd + "\n"))
	return "", err
}

func (m *mockDeviceConnection) SendRawBytes(data []byte) error {
	_, err := m.writer.Write(data)
	return err
}

func (m *mockDeviceConnection) SetReadDeadline(deadline time.Time) error { return nil }
func (m *mockDeviceConnection) CancelRead()                              {}
func (m *mockDeviceConnection) IsClosed() bool                           { return false }
func (m *mockDeviceConnection) RemoteAddr() string                       { return "192.168.58.200:22" }
