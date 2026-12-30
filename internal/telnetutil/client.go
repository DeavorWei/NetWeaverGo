// Package telnetutil 实现 Telnet 协议客户端。
// 提供与网络设备的 Telnet 连接，支持协议协商、密码认证、字符集转码与审计日志。
package telnetutil

import (
	"bytes"
	"context"
	"fmt"
	"io"
	"net"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/report"
	"github.com/NetWeaverGo/core/internal/sshutil"
	"golang.org/x/net/proxy"
)

// ============================================================================
// 连接配置
// ============================================================================

// Config Telnet 连接配置。
type Config struct {
	IP       string        // 设备 IP
	Port     int           // 设备端口（0 则使用默认端口 23）
	Username string        // 用户名
	Password string        // 密码
	Timeout  time.Duration // 连接超时

	// TerminalType 终端类型（可选，默认 "VT100"）
	TerminalType string
	// TermWidth 终端宽度（可选，默认 256）
	TermWidth int
	// TermHeight 终端高度（可选，默认 200）
	TermHeight int

	// Charset 字符集: "" | utf-8 | gbk | gb18030 | big5 | auto
	Charset string
	// RawSink 原始字节流审计输出（Tee 位于字符集转码之前）
	RawSink report.RawTranscriptSink
	// ProxyAddr SOCKS5 代理地址（如 "127.0.0.1:1080"）
	ProxyAddr string
	// DialFunc 可选自定义拨号器（例如经 SSH 跳板机隧道建立 TCP 连接）
	DialFunc func(ctx context.Context, network, addr string) (net.Conn, io.Closer, error)
}

// ============================================================================
// Telnet 客户端
// ============================================================================

type filteredStreamReader struct {
	c *Client
}

func (r filteredStreamReader) Read(p []byte) (int, error) {
	return r.c.readFiltered(p)
}

// Client 实现 Telnet 协议的设备连接客户端。
// 实现 connutil.DeviceConnection 接口。
type Client struct {
	// conn 底层 TCP 连接
	conn net.Conn

	// ip 设备 IP
	ip string
	// port 设备端口
	port int

	// optHandler 协议选项协商处理器
	optHandler *OptionHandler

	// readBuf 读取缓冲区，用于存储已过滤 IAC 的纯文本数据
	readBuf *bytes.Buffer
	// readMu 保护 readBuf / pendingIAC / pendingErr 的并发访问
	readMu sync.Mutex
	// pendingErr 保留与数据同时到达的终结错误（如 EOF），待 readBuf 排空后再返回
	pendingErr error

	// writeMu 保护写操作的并发访问
	writeMu sync.Mutex

	// closed 连接关闭标记
	closed atomic.Bool

	// readCancel 取消读取操作的函数
	readCancel context.CancelFunc
	// readCtx 读取操作的上下文
	readCtx context.Context

	// promptDetected 提示符检测通道（保留字段兼容）
	promptDetected chan struct{}

	// pendingIAC 跨 Read 调用累积的不完整 IAC 序列
	pendingIAC []byte

	// rawSink 原始字节流审计输出
	rawSink report.RawTranscriptSink
	// streamReader 在 filtered 流之上叠加 RawSink Tee 与 CharsetReader
	streamReader io.Reader
	// extraCloser 可选额外资源句柄（如跳板机 SSH 客户端），在 Close() 时级联释放
	extraCloser io.Closer
}

// NewClient 创建并初始化一个 Telnet 客户端。
// 建立 TCP 连接，完成协议协商和密码认证。
func NewClient(ctx context.Context, cfg Config) (*Client, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if cfg.Port == 0 {
		cfg.Port = config.DefaultTelnetPort
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = config.GetRuntimeManager().GetConnectionTimeout()
	}

	addr := net.JoinHostPort(cfg.IP, strconv.Itoa(cfg.Port))
	startTime := time.Now()
	logger.Debug("Telnet", cfg.IP, "正在建立 Telnet 连接 -> %s (超时: %v)", addr, cfg.Timeout)

	var (
		conn        net.Conn
		extraCloser io.Closer
		err         error
	)
	if cfg.DialFunc != nil {
		conn, extraCloser, err = cfg.DialFunc(ctx, "tcp", addr)
	} else if proxyAddr := strings.TrimSpace(cfg.ProxyAddr); proxyAddr != "" {
		cleanedProxy := strings.TrimPrefix(proxyAddr, "socks5://")
		cleanedProxy = strings.TrimPrefix(cleanedProxy, "socks5h://")
		forwardDialer := &net.Dialer{Timeout: cfg.Timeout}
		dialer, pErr := proxy.SOCKS5("tcp", cleanedProxy, nil, forwardDialer)
		if pErr != nil {
			logger.Error("Telnet", cfg.IP, "创建 SOCKS5 代理拨号器失败: addr=%s proxy=%s elapsed=%v err=%v",
				addr, cleanedProxy, time.Since(startTime).Round(time.Millisecond), pErr)
			return nil, fmt.Errorf("创建 SOCKS5 代理拨号器失败: %w", pErr)
		}
		if ctxDialer, ok := dialer.(proxy.ContextDialer); ok {
			conn, err = ctxDialer.DialContext(ctx, "tcp", addr)
		} else {
			conn, err = dialer.Dial("tcp", addr)
		}
	} else {
		dialer := net.Dialer{Timeout: cfg.Timeout}
		conn, err = dialer.DialContext(ctx, "tcp", addr)
	}
	if err != nil {
		if extraCloser != nil {
			_ = extraCloser.Close()
		}
		logger.Error("Telnet", cfg.IP, "TCP 连接失败: addr=%s elapsed=%v err=%v",
			addr, time.Since(startTime).Round(time.Millisecond), err)
		return nil, fmt.Errorf("TCP 连接失败 %s: %w", addr, err)
	}
	logger.Verbose("Telnet", cfg.IP, "TCP 连接建立成功 -> %s", addr)

	c := newClientFromConn(conn, cfg)
	c.extraCloser = extraCloser

	// 执行协议协商（保留所有非 IAC 文本，不吞登录提示）
	if err := c.negotiate(ctx, cfg.Timeout); err != nil {
		_ = c.Close()
		logger.Error("Telnet", cfg.IP, "Telnet 协商失败: addr=%s elapsed=%v err=%v",
			addr, time.Since(startTime).Round(time.Millisecond), err)
		return nil, fmt.Errorf("Telnet 协商失败: %w", err)
	}

	// 执行密码认证
	if cfg.Username != "" || cfg.Password != "" {
		if err := c.authenticate(ctx, cfg.Username, cfg.Password, cfg.Timeout); err != nil {
			_ = c.Close()
			logger.Error("Telnet", cfg.IP, "Telnet 认证失败: addr=%s user=%s elapsed=%v err=%v",
				addr, cfg.Username, time.Since(startTime).Round(time.Millisecond), err)
			return nil, fmt.Errorf("Telnet 认证失败: %w", err)
		}
	}

	if c.rawSink != nil {
		c.rawSink.WriteMarker("========== SESSION START %s %s ==========\n", time.Now().Format(time.RFC3339), addr)
	}

	logger.Info("Telnet", cfg.IP, "Telnet 连接建立成功: addr=%s user=%s elapsed=%v",
		addr, cfg.Username, time.Since(startTime).Round(time.Millisecond))
	return c, nil
}

func newClientFromConn(conn net.Conn, cfg Config) *Client {
	readCtx, readCancel := context.WithCancel(context.Background())
	c := &Client{
		conn:           conn,
		ip:             cfg.IP,
		port:           cfg.Port,
		optHandler:     NewOptionHandler(cfg.TerminalType, cfg.TermWidth, cfg.TermHeight),
		readBuf:        &bytes.Buffer{},
		readCancel:     readCancel,
		readCtx:        readCtx,
		promptDetected: make(chan struct{}, 1),
		rawSink:        cfg.RawSink,
	}

	var reader io.Reader = filteredStreamReader{c: c}
	if cfg.RawSink != nil {
		reader = io.TeeReader(reader, cfg.RawSink)
	}
	charset := strings.TrimSpace(cfg.Charset)
	if charset != "" && !strings.EqualFold(charset, "utf-8") && !strings.EqualFold(charset, "utf8") {
		reader = sshutil.NewCharsetReader(reader, charset)
	}
	if cfg.RawSink != nil || (charset != "" && !strings.EqualFold(charset, "utf-8") && !strings.EqualFold(charset, "utf8")) {
		c.streamReader = reader
	}
	return c
}

// startCtxWatchdog 在阻塞读期间监听 ctx 取消并立刻设过期 deadline 打断 Read。
func (c *Client) startCtxWatchdog(ctx context.Context) (func(), *atomic.Bool) {
	done := make(chan struct{})
	watchDone := make(chan struct{})
	var canceled atomic.Bool
	go func() {
		defer close(watchDone)
		select {
		case <-ctx.Done():
			canceled.Store(true)
			_ = c.conn.SetReadDeadline(time.Now().Add(-time.Second))
		case <-done:
		}
	}()
	stop := func() {
		close(done)
		<-watchDone
	}
	return stop, &canceled
}

// ============================================================================
// 协议协商
// ============================================================================

// negotiate 执行 Telnet 协议选项协商。
// 保留所有非 IAC 文本至 readBuf，并在检测到登录提示或设备命令提示符时立即结束，不再硬等 5s。
func (c *Client) negotiate(ctx context.Context, timeout time.Duration) error {
	if ctx == nil {
		ctx = context.Background()
	}
	startTime := time.Now()
	logger.Debug("Telnet", c.ip, "开始 Telnet 协议协商")

	initMsg := c.optHandler.BuildInitialNegotiation()
	c.writeMu.Lock()
	_, err := c.conn.Write(initMsg)
	c.writeMu.Unlock()
	if err != nil {
		return fmt.Errorf("发送初始协商消息失败: %w", err)
	}

	stopWatch, ctxCanceled := c.startCtxWatchdog(ctx)
	defer stopWatch()
	defer func() { _ = c.conn.SetReadDeadline(time.Time{}) }()

	totalCap := 5 * time.Second
	if timeout > 0 && timeout < totalCap {
		totalCap = timeout
	}
	totalDeadline := time.Now().Add(totalCap)
	idleWindow := 400 * time.Millisecond
	endReason := "deadline"

	buf := make([]byte, 1024)
	for {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		now := time.Now()
		if !now.Before(totalDeadline) {
			break
		}
		stepDeadline := now.Add(idleWindow)
		if stepDeadline.After(totalDeadline) {
			stepDeadline = totalDeadline
		}
		if err := c.conn.SetReadDeadline(stepDeadline); err != nil {
			return fmt.Errorf("设置协商超时失败: %w", err)
		}

		n, readErr := c.conn.Read(buf)
		if n > 0 {
			filtered := c.filterIAC(buf[:n])
			if len(filtered) > 0 {
				c.readMu.Lock()
				c.readBuf.Write(filtered)
				snapshot := c.readBuf.String()
				c.readMu.Unlock()

				if hasLoginOrPasswordPrompt(snapshot) || hasStrictCommandPrompt(snapshot) {
					endReason = "prompt_detected"
					break
				}
			}
		}
		if readErr != nil {
			if ctxCanceled.Load() && ctx.Err() != nil {
				return ctx.Err()
			}
			if netErr, ok := readErr.(net.Error); ok && netErr.Timeout() {
				endReason = "idle_timeout"
				break
			}
			if readErr == io.EOF {
				endReason = "eof"
				break
			}
			return fmt.Errorf("读取协商数据失败: %w", readErr)
		}
	}

	logger.Debug("Telnet", c.ip, "Telnet 协议协商完成: reason=%s elapsed=%v", endReason, time.Since(startTime).Round(time.Millisecond))
	return nil
}

// ============================================================================
// 密码认证
// ============================================================================

var telnetAuthFailureKeywords = []string{
	"authentication failed",
	"login incorrect",
	"invalid password",
	"bad passwords",
	"% bad",
	"access denied",
	"authorization failed",
	"wrong password",
}

// authenticate 执行 Telnet 认证流程：
// 支持 (1) 用户名+密码 (2) 纯密码 VTY (3) 无需认证直入提示符。
// 先消费协商阶段已缓冲在 readBuf 中的文本，绝不丢弃提示符。
func (c *Client) authenticate(ctx context.Context, username, password string, timeout time.Duration) error {
	if ctx == nil {
		ctx = context.Background()
	}
	logger.Debug("Telnet", c.ip, "开始 Telnet 认证 (用户: %s)", username)

	authTimeout := 15 * time.Second
	if timeout > 0 && timeout < authTimeout {
		authTimeout = timeout
	}

	loginPrompts := []string{"login:", "username:", "user:"}
	passwordPrompts := []string{"password:"}
	initialTargets := append(append([]string(nil), loginPrompts...), passwordPrompts...)

	matched, _, err := c.waitForAuthStage(ctx, initialTargets, true, false, authTimeout)
	if err != nil {
		return fmt.Errorf("等待登录/密码提示失败: %w", err)
	}

	if matched == "__command_prompt__" {
		logger.Debug("Telnet", c.ip, "检测到命令提示符，无需进一步认证")
		return nil
	}

	if isAnyOf(matched, loginPrompts) {
		logger.Debug("Telnet", c.ip, "检测到登录提示: %q", matched)
		c.clearReadBuf()
		if err := c.writeRawLine(username); err != nil {
			return fmt.Errorf("发送用户名失败: %w", err)
		}
		logger.Verbose("Telnet", c.ip, "已发送用户名")

		pwPrompt, _, err := c.waitForAuthStage(ctx, passwordPrompts, false, false, authTimeout)
		if err != nil {
			return fmt.Errorf("等待密码提示失败: %w", err)
		}
		logger.Debug("Telnet", c.ip, "检测到密码提示: %q", pwPrompt)
	} else {
		logger.Debug("Telnet", c.ip, "检测到纯密码提示: %q", matched)
	}

	c.clearReadBuf()
	if err := c.writeRawLine(password); err != nil {
		return fmt.Errorf("发送密码失败: %w", err)
	}
	logger.Verbose("Telnet", c.ip, "已发送密码")

	postTimeout := 10 * time.Second
	if timeout > 0 && timeout < postTimeout {
		postTimeout = timeout
	}
	_, lastPromptLine, err := c.waitForAuthStage(ctx, nil, true, true, postTimeout)
	if err != nil {
		return fmt.Errorf("等待认证完成失败: %w", err)
	}

	// 将匹配到的初始提示符行保留/回放进 readBuf，使上层 StreamEngine 立即可检测到初始 Prompt
	if lastPromptLine != "" {
		c.readMu.Lock()
		c.readBuf.Reset()
		c.readBuf.WriteString(lastPromptLine)
		c.readMu.Unlock()
	}

	logger.Debug("Telnet", c.ip, "Telnet 认证完成 (prompt=%q)", lastPromptLine)
	return nil
}

func (c *Client) writeRawLine(line string) error {
	c.writeMu.Lock()
	defer c.writeMu.Unlock()
	_, err := c.conn.Write([]byte(line + "\r\n"))
	return err
}

func (c *Client) clearReadBuf() {
	c.readMu.Lock()
	c.readBuf.Reset()
	c.readMu.Unlock()
}

// waitForAuthStage 等待认证阶段目标关键字、严格命令提示符或认证失败信息。
// 先检查 readBuf 中已缓冲的数据，再继续从底层连接读取。
func (c *Client) waitForAuthStage(
	ctx context.Context,
	targets []string,
	allowCommandPrompt bool,
	detectAuthFailure bool,
	timeout time.Duration,
) (matched string, promptLine string, err error) {
	checkAccumulated := func(text string) (string, string, error) {
		lower := strings.ToLower(text)
		if detectAuthFailure {
			for _, kw := range telnetAuthFailureKeywords {
				if strings.Contains(lower, kw) {
					return "", "", fmt.Errorf("设备拒绝登录: %s", kw)
				}
			}
		}
		for _, target := range targets {
			if strings.Contains(lower, target) {
				return target, "", nil
			}
		}
		if allowCommandPrompt {
			if line, ok := extractStrictCommandPrompt(text); ok {
				return "__command_prompt__", line, nil
			}
		}
		return "", "", nil
	}

	c.readMu.Lock()
	accumulated := c.readBuf.String()
	c.readMu.Unlock()
	if m, pl, ferr := checkAccumulated(accumulated); ferr != nil || m != "" {
		return m, pl, ferr
	}

	deadline := time.Now().Add(timeout)
	if err := c.conn.SetReadDeadline(deadline); err != nil {
		return "", "", fmt.Errorf("设置读取超时失败: %w", err)
	}
	stopWatch, ctxCanceled := c.startCtxWatchdog(ctx)
	defer stopWatch()
	defer func() { _ = c.conn.SetReadDeadline(time.Time{}) }()

	buf := make([]byte, 512)
	for {
		if ctx.Err() != nil {
			return "", "", ctx.Err()
		}
		n, readErr := c.conn.Read(buf)
		if n > 0 {
			filtered := c.filterIAC(buf[:n])
			if len(filtered) > 0 {
				c.readMu.Lock()
				c.readBuf.Write(filtered)
				accumulated = c.readBuf.String()
				c.readMu.Unlock()

				if m, pl, ferr := checkAccumulated(accumulated); ferr != nil || m != "" {
					return m, pl, ferr
				}
			}
		}
		if readErr != nil {
			if ctxCanceled.Load() && ctx.Err() != nil {
				return "", "", ctx.Err()
			}
			if netErr, ok := readErr.(net.Error); ok && netErr.Timeout() {
				// 仅在发送密码前（!detectAuthFailure）才记录截断尾缓冲，防止泄露敏感回显
				if !detectAuthFailure && logger.IsDebugEnabled() {
					c.readMu.Lock()
					tail := c.readBuf.String()
					c.readMu.Unlock()
					if len(tail) > 200 {
						tail = tail[len(tail)-200:]
					}
					logger.Debug("Telnet", c.ip, "等待认证提示超时 (targets=%v, prompt=%v) tail=%q", targets, allowCommandPrompt, tail)
				}
				return "", "", fmt.Errorf("等待认证提示超时 (targets=%v, prompt=%v)", targets, allowCommandPrompt)
			}
			if readErr == io.EOF {
				return "", "", fmt.Errorf("连接已关闭 (EOF)")
			}
			return "", "", fmt.Errorf("读取数据失败: %w", readErr)
		}
	}
}

func isAnyOf(val string, list []string) bool {
	for _, item := range list {
		if val == item {
			return true
		}
	}
	return false
}

func hasLoginOrPasswordPrompt(text string) bool {
	lower := strings.ToLower(text)
	for _, p := range []string{"login:", "username:", "user:", "password:"} {
		if strings.Contains(lower, p) {
			return true
		}
	}
	return false
}

func hasStrictCommandPrompt(text string) bool {
	_, ok := extractStrictCommandPrompt(text)
	return ok
}

// extractStrictCommandPrompt 仅检查最后一个非空行是否符合严格设备提示符，
// 避免 Banner 中的 [Warning] 或 ---> 等符号行被误判为登录完成。
func extractStrictCommandPrompt(text string) (string, bool) {
	cleaned := strings.ReplaceAll(text, "\r", "\n")
	lines := strings.Split(cleaned, "\n")
	last := ""
	for i := len(lines) - 1; i >= 0; i-- {
		t := strings.TrimSpace(lines[i])
		if t != "" {
			last = t
			break
		}
	}
	if last == "" {
		return "", false
	}
	lower := strings.ToLower(last)
	if strings.Contains(lower, "login:") || strings.Contains(lower, "username:") || strings.Contains(lower, "password:") {
		return "", false
	}
	// 华为/华三 <host> 或 [host]（支持 HRP_M/HRP_S 前缀）
	if idx := strings.Index(last, "<"); idx >= 0 && strings.HasSuffix(last, ">") {
		prefix := last[:idx]
		inner := last[idx+1 : len(last)-1]
		if (prefix == "" || prefix == "HRP_M" || prefix == "HRP_S") &&
			inner != "" && !strings.Contains(inner, " ") && hasAlphaNum(inner) {
			return last, true
		}
	}
	if idx := strings.Index(last, "["); idx >= 0 && strings.HasSuffix(last, "]") {
		prefix := last[:idx]
		inner := last[idx+1 : len(last)-1]
		if (prefix == "" || prefix == "HRP_M" || prefix == "HRP_S") &&
			inner != "" && !strings.Contains(inner, " ") && hasAlphaNum(inner) {
			return last, true
		}
	}
	// Cisco / Linux: host> / host# / host$
	for _, suffix := range []string{"#", ">", "$"} {
		if strings.HasSuffix(last, suffix) {
			prefix := strings.TrimSuffix(last, suffix)
			if prefix != "" && !strings.Contains(prefix, " ") &&
				!strings.Contains(prefix, "<") && !strings.Contains(prefix, "[") &&
				hasAlphaNum(prefix) {
				return last, true
			}
		}
	}
	return "", false
}

func hasAlphaNum(s string) bool {
	for _, r := range s {
		if (r >= 'a' && r <= 'z') || (r >= 'A' && r <= 'Z') || (r >= '0' && r <= '9') {
			return true
		}
	}
	return false
}

// filterIAC 从数据中过滤 Telnet IAC 命令，返回纯文本数据。
// 处理跨 Read 调用的 IAC 序列边界截断问题，并回复协商/子协商请求。
func (c *Client) filterIAC(data []byte) []byte {
	// 将之前累积的不完整 IAC 序列与新数据安全合并
	if len(c.pendingIAC) > 0 {
		merged := make([]byte, len(c.pendingIAC)+len(data))
		copy(merged, c.pendingIAC)
		copy(merged[len(c.pendingIAC):], data)
		data = merged
		c.pendingIAC = nil
	}

	var result []byte
	i := 0
	for i < len(data) {
		if data[i] == IAC {
			if i+1 >= len(data) {
				c.pendingIAC = append([]byte(nil), data[i:]...)
				break
			}

			switch data[i+1] {
			case IAC:
				result = append(result, IAC)
				i += 2
			case WILL, WONT, DO, DONT:
				if i+2 >= len(data) {
					c.pendingIAC = append([]byte(nil), data[i:]...)
					i = len(data)
					break
				}
				if c.optHandler != nil {
					responses := c.optHandler.HandleCommand(data[i+1], data[i+2])
					for _, resp := range responses {
						if logger.IsVerboseEnabled() {
							logger.Verbose("Telnet", c.ip, "IAC 响应: rx=%s(%d) tx=%s(%d)", commandName(data[i+1]), data[i+2], commandName(resp.Command), resp.Option)
						}
						c.writeMu.Lock()
						_, wErr := c.conn.Write([]byte{IAC, resp.Command, resp.Option})
						c.writeMu.Unlock()
						if wErr != nil {
							logger.Warn("Telnet", c.ip, "写入 IAC 响应失败: cmd=%s opt=%d err=%v", commandName(resp.Command), resp.Option, wErr)
						}
					}
				}
				i += 3
			case SB:
				if i+2 >= len(data) {
					c.pendingIAC = append([]byte(nil), data[i:]...)
					i = len(data)
					break
				}
				opt := data[i+2]
				j := i + 3
				found := false
				for j < len(data)-1 {
					if data[j] == IAC && data[j+1] == SE {
						j += 2
						found = true
						break
					}
					j++
				}
				if !found {
					c.pendingIAC = append([]byte(nil), data[i:]...)
					i = len(data)
				} else {
					if c.optHandler != nil {
						if resp := c.optHandler.BuildSubNegotiation(opt); resp != nil {
							if logger.IsVerboseEnabled() {
								logger.Verbose("Telnet", c.ip, "IAC 子协商响应: opt=%d bytes=%d", opt, len(resp))
							}
							c.writeMu.Lock()
							_, wErr := c.conn.Write(resp)
							c.writeMu.Unlock()
							if wErr != nil {
								logger.Warn("Telnet", c.ip, "写入 IAC 子协商失败: opt=%d err=%v", opt, wErr)
							}
						}
					}
					i = j
				}
			case GA, NOP:
				i += 2
			default:
				i += 2
			}
		} else {
			result = append(result, data[i])
			i++
		}
	}

	return result
}

// ============================================================================
// DeviceConnection 接口实现
// ============================================================================

// Read 从 Telnet 连接读取数据（已过滤 IAC，按需执行 RawSink 审计与字符集转码）。
func (c *Client) Read(p []byte) (int, error) {
	if c.closed.Load() {
		return 0, net.ErrClosed
	}
	if c.streamReader != nil {
		return c.streamReader.Read(p)
	}
	return c.readFiltered(p)
}

func (c *Client) readFiltered(p []byte) (int, error) {
	if c.closed.Load() {
		return 0, net.ErrClosed
	}
	if len(p) == 0 {
		return 0, nil
	}

	c.readMu.Lock()
	defer c.readMu.Unlock()

	if c.readBuf == nil {
		c.readBuf = &bytes.Buffer{}
	}

	tmp := make([]byte, max(len(p), 1024))
	for {
		if c.readBuf.Len() > 0 {
			return c.readBuf.Read(p)
		}
		if c.pendingErr != nil {
			err := c.pendingErr
			c.pendingErr = nil
			return 0, err
		}

		n, err := c.conn.Read(tmp)
		if n > 0 {
			filtered := c.filterIAC(tmp[:n])
			if len(filtered) > 0 {
				c.readBuf.Write(filtered)
			}
		}
		if err != nil {
			if c.readBuf.Len() > 0 {
				c.pendingErr = err
				return c.readBuf.Read(p)
			}
			return 0, err
		}
		// 若收到纯 IAC 控制包（n > 0 但 filtered 为空）且 err == nil，继续循环读下一包，绝不返回 io.EOF
	}
}

// Write 向 Telnet 连接写入数据。
// 实现 io.Writer 接口。自动对 0xFF 字节进行 IAC 转义。
func (c *Client) Write(p []byte) (n int, err error) {
	if c.closed.Load() {
		return 0, net.ErrClosed
	}

	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	if c.rawSink != nil {
		c.rawSink.WriteMarker("\n[%s] >>> [RAW] %q\n", time.Now().Format("15:04:05"), string(p))
	}
	escaped := escapeIAC(p)
	_, err = c.conn.Write(escaped)
	return len(p), err
}

// Close 关闭 Telnet 连接并释放所有资源。
func (c *Client) Close() error {
	if c.closed.Swap(true) {
		return nil
	}

	if c.readCancel != nil {
		c.readCancel()
	}

	err := c.conn.Close()
	if c.extraCloser != nil {
		if closeErr := c.extraCloser.Close(); err == nil {
			err = closeErr
		}
	}
	if c.rawSink != nil {
		c.rawSink.WriteMarker("\n========== SESSION END %s ==========\n", time.Now().Format(time.RFC3339))
	}
	if err != nil {
		logger.Warn("Telnet", c.ip, "关闭 Telnet 连接时出现错误: %v", err)
	} else {
		logger.Debug("Telnet", c.ip, "Telnet 连接已关闭")
	}
	return err
}

// SendCommand 发送命令到设备并读取响应。
func (c *Client) SendCommand(cmd string) (string, error) {
	if c.closed.Load() {
		return "", net.ErrClosed
	}

	c.writeMu.Lock()
	if c.rawSink != nil {
		c.rawSink.WriteMarker("\n[%s] >>> %s\n", time.Now().Format("15:04:05"), cmd)
	}
	nWritten, err := fmt.Fprintf(c.conn, "%s\r\n", cmd)
	c.writeMu.Unlock()
	if err != nil {
		logger.Error("Telnet", c.ip, "SendCommand 写入失败: bytes=%d err=%v", nWritten, err)
		return "", fmt.Errorf("发送命令失败: %w", err)
	}

	if logger.IsVerboseEnabled() {
		logger.Verbose("Telnet", c.ip, "SendCommand 写入成功: bytes=%d", nWritten)
	}
	time.Sleep(200 * time.Millisecond)

	c.readMu.Lock()
	defer c.readMu.Unlock()
	if c.readBuf == nil {
		c.readBuf = &bytes.Buffer{}
	}

	var response []byte
	buf := make([]byte, 4096)
	for {
		_ = c.conn.SetReadDeadline(time.Now().Add(500 * time.Millisecond))
		n, readErr := c.conn.Read(buf)
		if n > 0 {
			filtered := c.filterIAC(buf[:n])
			response = append(response, filtered...)
		}
		if readErr != nil {
			if netErr, ok := readErr.(net.Error); !ok || !netErr.Timeout() {
				if readErr != io.EOF {
					logger.Warn("Telnet", c.ip, "SendCommand 读取响应异常: %v", readErr)
				}
			}
			break
		}
	}
	_ = c.conn.SetReadDeadline(time.Time{})

	return string(response), nil
}

// SendRawBytes 发送原始字节数据到设备（不附加任何终止符）。
func (c *Client) SendRawBytes(data []byte) error {
	if c.closed.Load() {
		return net.ErrClosed
	}

	c.writeMu.Lock()
	defer c.writeMu.Unlock()

	if c.rawSink != nil {
		c.rawSink.WriteMarker("\n[%s] >>> [RAW] %q\n", time.Now().Format("15:04:05"), string(data))
	}
	n, err := c.conn.Write(data)
	if err != nil {
		logger.Error("Telnet", c.ip, "SendRawBytes 写入失败: bytes=%d err=%v", n, err)
	}
	return err
}

// SetReadDeadline 设置读取操作的超时时间。
func (c *Client) SetReadDeadline(deadline time.Time) error {
	if c.closed.Load() {
		return net.ErrClosed
	}
	return c.conn.SetReadDeadline(deadline)
}

// CancelRead 强制中断当前的读取操作。
func (c *Client) CancelRead() {
	if c.readCancel != nil {
		c.readCancel()
	}
	if c.conn != nil {
		_ = c.conn.SetReadDeadline(time.Now().Add(-1 * time.Second))
	}
}

// IsClosed 返回连接是否已关闭。
func (c *Client) IsClosed() bool {
	return c.closed.Load()
}

// RemoteAddr 返回远程设备地址。
func (c *Client) RemoteAddr() string {
	return net.JoinHostPort(c.ip, strconv.Itoa(c.port))
}

// ============================================================================
// 辅助函数
// ============================================================================

// commandName 返回 Telnet 命令的可读名称，用于日志输出。
func commandName(cmd byte) string {
	switch cmd {
	case WILL:
		return "WILL"
	case WONT:
		return "WONT"
	case DO:
		return "DO"
	case DONT:
		return "DONT"
	case SB:
		return "SB"
	case SE:
		return "SE"
	case IAC:
		return "IAC"
	case GA:
		return "GA"
	case NOP:
		return "NOP"
	default:
		return fmt.Sprintf("UNKNOWN(%d)", cmd)
	}
}

// escapeIAC 对数据中的 0xFF 字节进行 IAC 转义。
func escapeIAC(data []byte) []byte {
	count := 0
	for _, b := range data {
		if b == IAC {
			count++
		}
	}
	if count == 0 {
		return data
	}

	escaped := make([]byte, len(data)+count)
	j := 0
	for _, b := range data {
		escaped[j] = b
		j++
		if b == IAC {
			escaped[j] = IAC
			j++
		}
	}
	return escaped
}
