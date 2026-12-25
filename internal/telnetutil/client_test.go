package telnetutil

import (
	"bytes"
	"context"
	"io"
	"net"
	"strconv"
	"strings"
	"testing"
	"time"

	"golang.org/x/text/encoding/simplifiedchinese"
)

// mockConn 实现 net.Conn 接口，用于测试。
type mockConn struct {
	writeBuf bytes.Buffer
}

func (m *mockConn) Read(b []byte) (n int, err error)   { return 0, nil }
func (m *mockConn) Write(b []byte) (n int, err error)  { return m.writeBuf.Write(b) }
func (m *mockConn) Close() error                       { return nil }
func (m *mockConn) LocalAddr() net.Addr                { return &net.TCPAddr{} }
func (m *mockConn) RemoteAddr() net.Addr               { return &net.TCPAddr{} }
func (m *mockConn) SetDeadline(t time.Time) error      { return nil }
func (m *mockConn) SetReadDeadline(t time.Time) error  { return nil }
func (m *mockConn) SetWriteDeadline(t time.Time) error { return nil }

// ============================================================================
// OptionHandler 测试
// ============================================================================

func TestNewOptionHandler_DefaultValues(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	if h.terminalType != DefaultTerminalType {
		t.Errorf("期望终端类型 %q, 实际 %q", DefaultTerminalType, h.terminalType)
	}
	if h.termWidth != DefaultTermWidth {
		t.Errorf("期望宽度 %d, 实际 %d", DefaultTermWidth, h.termWidth)
	}
	if h.termHeight != DefaultTermHeight {
		t.Errorf("期望高度 %d, 实际 %d", DefaultTermHeight, h.termHeight)
	}
}

func TestNewOptionHandler_CustomValues(t *testing.T) {
	h := NewOptionHandler("xterm", 120, 40)

	if h.terminalType != "xterm" {
		t.Errorf("期望终端类型 %q, 实际 %q", "xterm", h.terminalType)
	}
	if h.termWidth != 120 {
		t.Errorf("期望宽度 %d, 实际 %d", 120, h.termWidth)
	}
	if h.termHeight != 40 {
		t.Errorf("期望高度 %d, 实际 %d", 40, h.termHeight)
	}
}

func TestHandleCommand_DO_SuppressGoAhead(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	responses := h.HandleCommand(DO, OPT_SUPPRESS_GO_AHEAD)
	if len(responses) != 1 {
		t.Fatalf("期望 1 个响应, 实际 %d", len(responses))
	}
	if responses[0].Command != WILL {
		t.Errorf("期望 WILL, 实际 %d", responses[0].Command)
	}
	if responses[0].Option != OPT_SUPPRESS_GO_AHEAD {
		t.Errorf("期望选项 %d, 实际 %d", OPT_SUPPRESS_GO_AHEAD, responses[0].Option)
	}
	if !h.IsLocalOptionEnabled(OPT_SUPPRESS_GO_AHEAD) {
		t.Error("期望 SUPPRESS_GO_AHEAD 本地选项已启用")
	}
}

func TestHandleCommand_DO_TerminalType(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	responses := h.HandleCommand(DO, OPT_TERMINAL_TYPE)
	if len(responses) != 1 {
		t.Fatalf("期望 1 个响应, 实际 %d", len(responses))
	}
	if responses[0].Command != WILL {
		t.Errorf("期望 WILL, 实际 %d", responses[0].Command)
	}
	if !h.IsLocalOptionEnabled(OPT_TERMINAL_TYPE) {
		t.Error("期望 TERMINAL_TYPE 本地选项已启用")
	}
}

func TestHandleCommand_DO_Unsupported(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	// 使用一个不支持的选项
	responses := h.HandleCommand(DO, 99)
	if len(responses) != 1 {
		t.Fatalf("期望 1 个响应, 实际 %d", len(responses))
	}
	if responses[0].Command != WONT {
		t.Errorf("期望 WONT, 实际 %d", responses[0].Command)
	}
}

func TestHandleCommand_WILL_Echo(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	responses := h.HandleCommand(WILL, OPT_ECHO)
	if len(responses) != 1 {
		t.Fatalf("期望 1 个响应, 实际 %d", len(responses))
	}
	if responses[0].Command != DO {
		t.Errorf("期望 DO, 实际 %d", responses[0].Command)
	}
	if !h.IsRemoteOptionEnabled(OPT_ECHO) {
		t.Error("期望 ECHO 远程选项已启用")
	}
}

func TestHandleCommand_WILL_SuppressGoAhead(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	responses := h.HandleCommand(WILL, OPT_SUPPRESS_GO_AHEAD)
	if len(responses) != 1 {
		t.Fatalf("期望 1 个响应, 实际 %d", len(responses))
	}
	if responses[0].Command != DO {
		t.Errorf("期望 DO, 实际 %d", responses[0].Command)
	}
	if !h.IsRemoteOptionEnabled(OPT_SUPPRESS_GO_AHEAD) {
		t.Error("期望 SUPPRESS_GO_AHEAD 远程选项已启用")
	}
}

func TestHandleCommand_WILL_NAWS(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	responses := h.HandleCommand(WILL, OPT_NAWS)
	if len(responses) != 1 {
		t.Fatalf("期望 1 个响应, 实际 %d", len(responses))
	}
	if responses[0].Command != DO {
		t.Errorf("期望 DO, 实际 %d", responses[0].Command)
	}
	if !h.IsRemoteOptionEnabled(OPT_NAWS) {
		t.Error("期望 NAWS 远程选项已启用")
	}
}

func TestHandleCommand_WILL_Unsupported(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	responses := h.HandleCommand(WILL, 99)
	if len(responses) != 1 {
		t.Fatalf("期望 1 个响应, 实际 %d", len(responses))
	}
	if responses[0].Command != DONT {
		t.Errorf("期望 DONT, 实际 %d", responses[0].Command)
	}
}

func TestHandleCommand_DONT(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	// 先启用选项
	h.HandleCommand(DO, OPT_SUPPRESS_GO_AHEAD)
	if !h.IsLocalOptionEnabled(OPT_SUPPRESS_GO_AHEAD) {
		t.Fatal("期望选项已启用")
	}

	// 然后禁用
	responses := h.HandleCommand(DONT, OPT_SUPPRESS_GO_AHEAD)
	if len(responses) != 1 {
		t.Fatalf("期望 1 个响应, 实际 %d", len(responses))
	}
	if responses[0].Command != WONT {
		t.Errorf("期望 WONT, 实际 %d", responses[0].Command)
	}
	if h.IsLocalOptionEnabled(OPT_SUPPRESS_GO_AHEAD) {
		t.Error("期望 SUPPRESS_GO_AHEAD 本地选项已禁用")
	}
}

func TestHandleCommand_WONT(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	// 先启用远程选项
	h.HandleCommand(WILL, OPT_ECHO)
	if !h.IsRemoteOptionEnabled(OPT_ECHO) {
		t.Fatal("期望远程选项已启用")
	}

	// 然后远程拒绝
	responses := h.HandleCommand(WONT, OPT_ECHO)
	if len(responses) != 1 {
		t.Fatalf("期望 1 个响应, 实际 %d", len(responses))
	}
	if responses[0].Command != DONT {
		t.Errorf("期望 DONT, 实际 %d", responses[0].Command)
	}
	if h.IsRemoteOptionEnabled(OPT_ECHO) {
		t.Error("期望 ECHO 远程选项已禁用")
	}
}

// ============================================================================
// 子协商测试
// ============================================================================

func TestBuildSubNegotiation_TerminalType(t *testing.T) {
	h := NewOptionHandler("VT100", 0, 0)

	data := h.BuildSubNegotiation(OPT_TERMINAL_TYPE)
	expected := []byte{IAC, SB, OPT_TERMINAL_TYPE, TTYPE_IS, 'V', 'T', '1', '0', '0', IAC, SE}
	if !bytes.Equal(data, expected) {
		t.Errorf("终端类型子协商数据不匹配\n期望: %v\n实际: %v", expected, data)
	}
}

func TestBuildSubNegotiation_NAWS(t *testing.T) {
	h := NewOptionHandler("", 80, 24)

	data := h.BuildSubNegotiation(OPT_NAWS)
	expected := []byte{IAC, SB, OPT_NAWS, 0, 80, 0, 24, IAC, SE}
	if !bytes.Equal(data, expected) {
		t.Errorf("窗口大小子协商数据不匹配\n期望: %v\n实际: %v", expected, data)
	}
}

func TestBuildSubNegotiation_NAWS_LargeValues(t *testing.T) {
	h := NewOptionHandler("", 300, 200)

	data := h.BuildSubNegotiation(OPT_NAWS)
	// 300 = 0x012C, 200 = 0x00C8
	expected := []byte{IAC, SB, OPT_NAWS, 1, 44, 0, 200, IAC, SE}
	if !bytes.Equal(data, expected) {
		t.Errorf("窗口大小子协商数据不匹配\n期望: %v\n实际: %v", expected, data)
	}
}

func TestBuildSubNegotiation_Unsupported(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	data := h.BuildSubNegotiation(99)
	if data != nil {
		t.Errorf("不支持的选项应返回 nil, 实际: %v", data)
	}
}

// ============================================================================
// 初始协商测试
// ============================================================================

func TestBuildInitialNegotiation(t *testing.T) {
	h := NewOptionHandler("", 0, 0)

	data := h.BuildInitialNegotiation()

	// 验证包含 WILL SUPPRESS_GO_AHEAD
	expectedPrefix := []byte{IAC, WILL, OPT_SUPPRESS_GO_AHEAD}
	if !bytes.HasPrefix(data, expectedPrefix) {
		t.Errorf("初始协商应以 WILL SUPPRESS_GO_AHEAD 开头")
	}

	// 验证长度：4 个协商命令 * 3 字节 = 12
	if len(data) != 12 {
		t.Errorf("期望初始协商数据长度 12, 实际 %d", len(data))
	}
}

// ============================================================================
// filterIAC 测试
// ============================================================================

func TestFilterIAC_PlainText(t *testing.T) {
	c := &Client{
		conn:       &mockConn{},
		optHandler: NewOptionHandler("", 0, 0),
	}
	input := []byte("Hello World")
	result := c.filterIAC(input)
	if !bytes.Equal(result, input) {
		t.Errorf("纯文本不应被过滤: 期望 %q, 实际 %q", input, result)
	}
}

func TestFilterIAC_WithIAC(t *testing.T) {
	mock := &mockConn{}
	c := &Client{
		optHandler: NewOptionHandler("", 0, 0),
		conn:       mock,
	}

	// 构造包含 IAC WILL ECHO 的数据
	input := []byte{'H', 'e', IAC, WILL, OPT_ECHO, 'l', 'o'}
	result := c.filterIAC(input)
	expected := []byte{'H', 'e', 'l', 'o'}
	if !bytes.Equal(result, expected) {
		t.Errorf("IAC 命令应被过滤: 期望 %q, 实际 %q", expected, result)
	}
}

func TestFilterIAC_EscapedIAC(t *testing.T) {
	c := &Client{
		optHandler: NewOptionHandler("", 0, 0),
		conn:       &mockConn{},
	}

	// IAC IAC 应该被解码为单个 0xFF
	input := []byte{'A', IAC, IAC, 'B'}
	result := c.filterIAC(input)
	expected := []byte{'A', IAC, 'B'}
	if !bytes.Equal(result, expected) {
		t.Errorf("转义 IAC 应被解码: 期望 %q, 实际 %q", expected, result)
	}
}

func TestFilterIAC_GA(t *testing.T) {
	c := &Client{
		optHandler: NewOptionHandler("", 0, 0),
		conn:       &mockConn{},
	}

	input := []byte{'A', IAC, GA, 'B'}
	result := c.filterIAC(input)
	expected := []byte{'A', 'B'}
	if !bytes.Equal(result, expected) {
		t.Errorf("GA 应被过滤: 期望 %q, 实际 %q", expected, result)
	}
}

// ============================================================================
// commandName 测试
// ============================================================================

func TestCommandName(t *testing.T) {
	tests := []struct {
		cmd      byte
		expected string
	}{
		{WILL, "WILL"},
		{WONT, "WONT"},
		{DO, "DO"},
		{DONT, "DONT"},
		{SB, "SB"},
		{SE, "SE"},
		{IAC, "IAC"},
		{GA, "GA"},
		{NOP, "NOP"},
		{200, "UNKNOWN(200)"},
	}

	for _, tt := range tests {
		result := commandName(tt.cmd)
		if result != tt.expected {
			t.Errorf("commandName(%d): 期望 %q, 实际 %q", tt.cmd, tt.expected, result)
		}
	}
}

// ============================================================================
// Client 状态测试
// ============================================================================

func TestClient_RemoteAddr(t *testing.T) {
	c := &Client{ip: "192.168.1.1", port: 23}
	expected := "192.168.1.1:23"
	if c.RemoteAddr() != expected {
		t.Errorf("期望 %q, 实际 %q", expected, c.RemoteAddr())
	}
}

func TestClient_IsClosed(t *testing.T) {
	c := &Client{}
	if c.IsClosed() {
		t.Error("新创建的客户端不应为已关闭状态")
	}
	c.closed.Store(true)
	if !c.IsClosed() {
		t.Error("标记为关闭后应返回 true")
	}
}

// ============================================================================
// 端到端 Telnet 客户端回归测试（Stage 2）
// ============================================================================

func startMockTelnetServer(t *testing.T, handler func(conn net.Conn)) (string, int) {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("listen failed: %v", err)
	}
	t.Cleanup(func() { _ = ln.Close() })

	go func() {
		conn, err := ln.Accept()
		if err != nil {
			return
		}
		defer conn.Close()
		handler(conn)
	}()

	host, portStr, _ := net.SplitHostPort(ln.Addr().String())
	port, _ := strconv.Atoi(portStr)
	return host, port
}

func readUntilContains(conn net.Conn, target string, timeout time.Duration) bool {
	_ = conn.SetReadDeadline(time.Now().Add(timeout))
	buf := make([]byte, 256)
	var acc string
	for {
		n, err := conn.Read(buf)
		if n > 0 {
			acc += string(buf[:n])
			if strings.Contains(acc, target) {
				return true
			}
		}
		if err != nil {
			return false
		}
	}
}

func TestTelnetClient_NegotiatePreservesLoginPromptAndFast(t *testing.T) {
	host, port := startMockTelnetServer(t, func(conn net.Conn) {
		buf := make([]byte, 256)
		_, _ = conn.Read(buf) // 读取客户端初始协商
		// 紧接着协商包立即发送 Username:（旧逻辑会吞掉该提示并硬等 5s）
		_, _ = conn.Write([]byte{IAC, WILL, OPT_ECHO})
		_, _ = conn.Write([]byte("Welcome\r\nUsername:"))

		if !readUntilContains(conn, "admin", 2*time.Second) {
			return
		}
		_, _ = conn.Write([]byte("Password:"))
		if !readUntilContains(conn, "secret", 2*time.Second) {
			return
		}
		_, _ = conn.Write([]byte("\r\n<SW1>"))
		// 保持连接打开等待读取
		time.Sleep(500 * time.Millisecond)
	})

	start := time.Now()
	client, err := NewClient(context.Background(), Config{
		IP:       host,
		Port:     port,
		Username: "admin",
		Password: "secret",
		Timeout:  5 * time.Second,
	})
	if err != nil {
		t.Fatalf("Telnet 连接认证失败: %v", err)
	}
	defer client.Close()

	if elapsed := time.Since(start); elapsed > 2*time.Second {
		t.Fatalf("协商+认证不应硬等 5s，实际耗时: %v", elapsed)
	}

	// 认证后初始提示符 <SW1> 应立即可读
	out := make([]byte, 64)
	_ = client.SetReadDeadline(time.Now().Add(time.Second))
	n, err := client.Read(out)
	if err != nil {
		t.Fatalf("读取初始提示符失败: %v", err)
	}
	if !strings.Contains(string(out[:n]), "<SW1>") {
		t.Fatalf("期望读到初始提示符 <SW1>，实际: %q", string(out[:n]))
	}
}

func TestTelnetClient_ReadLoopsOnPureIAC(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	client := newClientFromConn(c1, Config{IP: "127.0.0.1", Port: 23})
	go func() {
		// 先发送纯 IAC 控制包，再发送真实文本
		_, _ = c2.Write([]byte{IAC, NOP, IAC, GA})
		time.Sleep(20 * time.Millisecond)
		_, _ = c2.Write([]byte("OK"))
	}()

	buf := make([]byte, 64)
	n, err := client.Read(buf)
	if err != nil {
		t.Fatalf("纯 IAC 控制包不应误报 EOF 或错误: %v", err)
	}
	if string(buf[:n]) != "OK" {
		t.Fatalf("期望读取到 OK，实际: %q", string(buf[:n]))
	}
}

func TestTelnetClient_FilterIAC_SplitAcrossReads(t *testing.T) {
	mock := &mockConn{}
	c := &Client{
		optHandler: NewOptionHandler("VT100", 80, 24),
		conn:       mock,
	}

	out1 := c.filterIAC([]byte{'A', IAC, WILL})
	if string(out1) != "A" {
		t.Fatalf("首片应仅输出 A，实际: %q", string(out1))
	}
	out2 := c.filterIAC([]byte{OPT_ECHO, 'B', IAC, SB, OPT_TERMINAL_TYPE})
	if string(out2) != "B" {
		t.Fatalf("第二片应输出 B，实际: %q", string(out2))
	}
	out3 := c.filterIAC([]byte{TTYPE_SEND, IAC, SE, 'C'})
	if string(out3) != "C" {
		t.Fatalf("第三片应输出 C，实际: %q", string(out3))
	}
	// 子协商响应应已写回连接
	if !bytes.Contains(mock.writeBuf.Bytes(), []byte{IAC, SB, OPT_TERMINAL_TYPE, TTYPE_IS}) {
		t.Fatalf("期望自动回复 TERMINAL_TYPE 子协商，实际写入: %v", mock.writeBuf.Bytes())
	}
}

func TestTelnetClient_PasswordOnlyVTYAndAuthFailure(t *testing.T) {
	t.Run("password only success", func(t *testing.T) {
		host, port := startMockTelnetServer(t, func(conn net.Conn) {
			buf := make([]byte, 256)
			_, _ = conn.Read(buf)
			_, _ = conn.Write([]byte("Password:"))
			n, err := conn.Read(buf)
			if err != nil || !strings.Contains(string(buf[:n]), "vtypass") {
				return
			}
			_, _ = conn.Write([]byte("\r\n[H3C]"))
			time.Sleep(200 * time.Millisecond)
		})
		client, err := NewClient(context.Background(), Config{
			IP:       host,
			Port:     port,
			Password: "vtypass",
			Timeout:  3 * time.Second,
		})
		if err != nil {
			t.Fatalf("纯密码 VTY 认证失败: %v", err)
		}
		_ = client.Close()
	})

	t.Run("auth failure detected immediately", func(t *testing.T) {
		host, port := startMockTelnetServer(t, func(conn net.Conn) {
			buf := make([]byte, 256)
			_, _ = conn.Read(buf)
			_, _ = conn.Write([]byte("Password:"))
			_, _ = conn.Read(buf)
			_, _ = conn.Write([]byte("\r\n% Authentication failed\r\n"))
			time.Sleep(200 * time.Millisecond)
		})
		_, err := NewClient(context.Background(), Config{
			IP:       host,
			Port:     port,
			Password: "wrong",
			Timeout:  3 * time.Second,
		})
		if err == nil || !strings.Contains(err.Error(), "设备拒绝登录") {
			t.Fatalf("期望立刻识别认证失败，实际: %v", err)
		}
	})
}

func TestTelnetClient_ContextCancelUnblocks(t *testing.T) {
	host, port := startMockTelnetServer(t, func(conn net.Conn) {
		buf := make([]byte, 256)
		_, _ = conn.Read(buf)
		// 保持静默直到客户端取消
		time.Sleep(3 * time.Second)
	})

	ctx, cancel := context.WithTimeout(context.Background(), 150*time.Millisecond)
	defer cancel()
	start := time.Now()
	_, err := NewClient(ctx, Config{
		IP:       host,
		Port:     port,
		Username: "admin",
		Password: "secret",
		Timeout:  5 * time.Second,
	})
	if err == nil {
		t.Fatal("ctx 取消后应返回错误")
	}
	if time.Since(start) > time.Second {
		t.Fatalf("ctx 取消应立刻解除阻塞，实际耗时: %v", time.Since(start))
	}
}

func TestTelnetClient_GBKSingleDecode(t *testing.T) {
	c1, c2 := net.Pipe()
	defer c1.Close()
	defer c2.Close()

	client := newClientFromConn(c1, Config{IP: "127.0.0.1", Port: 23, Charset: "gbk"})
	gbkBytes, err := simplifiedchinese.GBK.NewEncoder().Bytes([]byte("华为交换机"))
	if err != nil {
		t.Fatalf("GBK encode failed: %v", err)
	}
	go func() {
		_, _ = c2.Write(gbkBytes)
		_ = c2.Close()
	}()

	got, err := io.ReadAll(client)
	if err != nil {
		t.Fatalf("read failed: %v", err)
	}
	if string(got) != "华为交换机" {
		t.Fatalf("期望 GBK 单次解码得到 '华为交换机'，实际: %q", string(got))
	}
}
