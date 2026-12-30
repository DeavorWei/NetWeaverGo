package sshutil

import (
	"context"
	"fmt"
	"io"
	"net"
	"strconv"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/report"
	"golang.org/x/crypto/ssh"
)

// SSHClient 表示一个到设备的活跃 SSH 连接
type SSHClient struct {
	Client  *ssh.Client
	Session *ssh.Session
	IP      string
	Port    int

	Stdin  io.WriteCloser
	Stdout io.Reader
	Stderr io.Reader

	// transcriptSink 保存设备侧原始交互流（未做字符集转码），用于问题排查和执行回显审计。
	transcriptSink report.RawTranscriptSink

	// conn 保存底层的 TCP 连接，用于设置 deadline
	conn net.Conn

	// jumpClient 若通过跳板机隧道建立，保存跳板机 SSH 客户端以便级联释放
	jumpClient *ssh.Client

	// stdinMu 保护 Stdin 的并发写入
	stdinMu sync.Mutex

	// closeOnce 确保 Close() 只执行一次
	closeOnce sync.Once

	// closed 标记连接是否已关闭
	closed atomic.Bool

	// 新增：读取中断控制
	readCancel context.CancelFunc
	readCtx    context.Context
}

// PTYConfig PTY 终端配置
type PTYConfig struct {
	TermType string // 终端类型：vt100, xterm 等
	Width    int    // 终端宽度
	Height   int    // 终端高度
	EchoMode int    // 回显模式 (0=关闭)
	ISpeed   int    // 输入速率
	OSpeed   int    // 输出速率
}

// DefaultPTYConfig 返回默认 PTY 配置
func DefaultPTYConfig() PTYConfig {
	return PTYConfig{
		TermType: "vt100",
		Width:    256,
		Height:   200,
		EchoMode: 0,
		ISpeed:   14400,
		OSpeed:   14400,
	}
}

// Config 包含了建连的基础凭证和超时参数
type Config struct {
	IP       string
	Port     int
	Username string
	Password string
	Timeout  time.Duration

	// SSH 算法配置（可选）
	Algorithms *models.SSHAlgorithmSettings
	// 主机密钥校验策略: strict / accept_new / insecure
	HostKeyPolicy string
	// known_hosts 文件路径（可选）
	KnownHostsPath string

	// PTY 配置（可选，不设置则使用默认值）
	// 注意：建议从 DeviceProfile 获取
	PTY *PTYConfig

	// RawSink 为可选的原始 SSH 字节流输出（Tee 位于字符集转码之前，落盘为未转码原始字节）。
	RawSink report.RawTranscriptSink

	// MaxEchoBytes 逐流回显上限（默认 10MB: 10 * 1024 * 1024，超限截断并告警）
	MaxEchoBytes int64
	// Charset 字符集: "utf-8" | "gbk" | "auto"
	Charset string
	// ProxyAddr SOCKS5 代理地址（如 "127.0.0.1:1080"）
	ProxyAddr string
	// JumpHost SSH 跳板机隧道配置（非空时通过跳板机嵌套拨号目标设备）
	JumpHost *JumpHostConfig
}

const defaultMaxEchoBytes int64 = 256 * 1024 * 1024 // 256MB 安全熔断上限，避免多命令长会话误触发 EOF

// startSessionWatchdog 保护握手后的 NewSession/RequestPty/Shell 不因设备卡死永久挂起。
func startSessionWatchdog(ctx context.Context, timeout time.Duration, client *ssh.Client) (func(), *atomic.Bool) {
	done := make(chan struct{})
	watchDone := make(chan struct{})
	var canceled atomic.Bool
	var timer *time.Timer
	if timeout > 0 {
		timer = time.AfterFunc(timeout, func() {
			canceled.Store(true)
			_ = client.Close()
		})
	}
	go func() {
		defer close(watchDone)
		select {
		case <-ctx.Done():
			canceled.Store(true)
			_ = client.Close()
		case <-done:
		}
	}()
	return func() {
		close(done)
		if timer != nil {
			timer.Stop()
		}
		<-watchDone
	}, &canceled
}

// NewSSHClient 建立SSH连接并请求交互式 Shell 终端
func NewSSHClient(ctx context.Context, cfg Config) (*SSHClient, error) {
	if cfg.Port == 0 {
		cfg.Port = config.DefaultSSHPort
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = config.GetRuntimeManager().GetConnectionTimeout()
	}
	startTime := time.Now()
	target := net.JoinHostPort(cfg.IP, strconv.Itoa(cfg.Port))
	logger.Debug("SSH", cfg.IP, "开始初始化带 Shell 的 SSH 连接: target=%s user=%s timeout=%v", target, cfg.Username, cfg.Timeout)

	hostKeyCallback, err := buildHostKeyCallback(cfg)
	if err != nil {
		logger.Error("SSH", cfg.IP, "初始化主机密钥校验失败: target=%s elapsed=%v err=%v", target, time.Since(startTime).Round(time.Millisecond), err)
		return nil, fmt.Errorf("初始化主机密钥校验失败: %w", err)
	}

	sshConfig := &ssh.ClientConfig{
		User:            cfg.Username,
		Auth:            buildAuthMethodsForHost(cfg.IP, cfg.Password),
		HostKeyCallback: hostKeyCallback,
		Timeout:         cfg.Timeout,
	}

	// 应用算法配置（使用传入的配置或内置默认配置）
	applyAlgorithmConfig(sshConfig, cfg.Algorithms)

	// 记录SSH配置信息（用于调试）
	logSSHConfig(cfg.IP, sshConfig, cfg)

	var (
		client     *ssh.Client
		conn       net.Conn
		jumpClient *ssh.Client
	)
	if cfg.JumpHost != nil {
		client, conn, jumpClient, err = DialViaJumpHost(ctx, cfg.JumpHost, target, sshConfig)
	} else {
		client, conn, err = DialWithProxy(ctx, target, sshConfig, cfg.ProxyAddr)
	}
	if err != nil {
		logSSHHandshakeError(cfg.IP, err, sshConfig, cfg)
		return nil, err
	}

	cleanupClients := func() {
		_ = client.Close()
		if jumpClient != nil {
			_ = jumpClient.Close()
		}
	}

	// 保护握手后的会话/PTY/Shell 初始化不因对端无响应而永久挂死
	stopWatch, canceled := startSessionWatchdog(ctx, cfg.Timeout, client)
	session, err := client.NewSession()
	if err != nil {
		stopWatch()
		cleanupClients()
		logger.Error("SSH", cfg.IP, "SSH 建连失败 stage=NewSession: target=%s elapsed=%v canceled=%v err=%v",
			target, time.Since(startTime).Round(time.Millisecond), canceled.Load(), err)
		if canceled.Load() && ctx.Err() != nil {
			return nil, fmt.Errorf("会话创建已取消: %w", ctx.Err())
		}
		return nil, fmt.Errorf("会话创建失败: %w", err)
	}

	// 使用配置中的 PTY 参数，如果未配置则使用默认值
	ptyConfig := cfg.PTY
	if ptyConfig == nil || ptyConfig.Width == 0 || ptyConfig.Height == 0 {
		defaultPTY := DefaultPTYConfig()
		ptyConfig = &defaultPTY
	}

	modes := ssh.TerminalModes{
		ssh.ECHO:          uint32(ptyConfig.EchoMode),
		ssh.TTY_OP_ISPEED: uint32(ptyConfig.ISpeed),
		ssh.TTY_OP_OSPEED: uint32(ptyConfig.OSpeed),
	}
	// Note: RequestPty signature is (term string, h, w int, termmodes TerminalModes) — height first, width second.
	if err := session.RequestPty(ptyConfig.TermType, ptyConfig.Height, ptyConfig.Width, modes); err != nil {
		stopWatch()
		_ = session.Close()
		cleanupClients()
		logger.Error("SSH", cfg.IP, "SSH 建连失败 stage=RequestPty: target=%s term=%s %dx%d elapsed=%v canceled=%v err=%v",
			target, ptyConfig.TermType, ptyConfig.Width, ptyConfig.Height, time.Since(startTime).Round(time.Millisecond), canceled.Load(), err)
		if canceled.Load() && ctx.Err() != nil {
			return nil, fmt.Errorf("挂载伪终端(PTY)已取消: %w", ctx.Err())
		}
		return nil, fmt.Errorf("挂载伪终端(PTY)失败: %w", err)
	}
	logger.Verbose("SSH", cfg.IP, "PTY 配置: %s %dx%d", ptyConfig.TermType, ptyConfig.Width, ptyConfig.Height)

	stdin, err := session.StdinPipe()
	if err != nil {
		stopWatch()
		_ = session.Close()
		cleanupClients()
		logger.Error("SSH", cfg.IP, "SSH 建连失败 stage=StdinPipe: target=%s elapsed=%v err=%v",
			target, time.Since(startTime).Round(time.Millisecond), err)
		return nil, err
	}
	stdout, err := session.StdoutPipe()
	if err != nil {
		stopWatch()
		_ = session.Close()
		cleanupClients()
		logger.Error("SSH", cfg.IP, "SSH 建连失败 stage=StdoutPipe: target=%s elapsed=%v err=%v",
			target, time.Since(startTime).Round(time.Millisecond), err)
		return nil, err
	}
	stderr, err := session.StderrPipe()
	if err != nil {
		stopWatch()
		_ = session.Close()
		cleanupClients()
		logger.Error("SSH", cfg.IP, "SSH 建连失败 stage=StderrPipe: target=%s elapsed=%v err=%v",
			target, time.Since(startTime).Round(time.Millisecond), err)
		return nil, err
	}

	if err := session.Shell(); err != nil {
		stopWatch()
		_ = session.Close()
		cleanupClients()
		logger.Error("SSH", cfg.IP, "SSH 建连失败 stage=Shell: target=%s elapsed=%v canceled=%v err=%v",
			target, time.Since(startTime).Round(time.Millisecond), canceled.Load(), err)
		if canceled.Load() && ctx.Err() != nil {
			return nil, fmt.Errorf("Shell启动已取消: %w", ctx.Err())
		}
		return nil, fmt.Errorf("Shell启动失败: %w", err)
	}
	stopWatch()

	stdoutReader := io.Reader(stdout)
	stderrReader := io.Reader(stderr)

	maxEcho := cfg.MaxEchoBytes
	if maxEcho <= 0 {
		maxEcho = defaultMaxEchoBytes
	}
	stdoutReader = &LimitedEchoReader{r: stdoutReader, limit: maxEcho, ip: cfg.IP}
	stderrReader = &LimitedEchoReader{r: stderrReader, limit: maxEcho, ip: cfg.IP}

	// P2-9：RawSink 语义为"设备侧原始 SSH 字节流"，Tee 必须位于字符集转码之前，
	// 确保审计落盘内容是未转码原始字节；转码仅作用于业务读取侧。
	sink := cfg.RawSink
	if sink != nil {
		sink.WriteMarker("========== SESSION START %s %s:%d ==========\n", time.Now().Format(time.RFC3339), cfg.IP, cfg.Port)
		stdoutReader = io.TeeReader(stdoutReader, sink)
		stderrReader = io.TeeReader(stderrReader, sink)
	}

	if cfg.Charset != "" && cfg.Charset != "utf-8" {
		stdoutReader = NewCharsetReader(stdoutReader, cfg.Charset)
		stderrReader = NewCharsetReader(stderrReader, cfg.Charset)
	}

	// 初始化读取上下文，用于控制读取中断
	readCtx, readCancel := context.WithCancel(context.Background())

	logger.Info("SSH", cfg.IP, "SSH 连接建立成功: target=%s user=%s viaJump=%v elapsed=%v",
		target, cfg.Username, cfg.JumpHost != nil, time.Since(startTime).Round(time.Millisecond))
	return &SSHClient{
		Client:         client,
		Session:        session,
		IP:             cfg.IP,
		Port:           cfg.Port,
		Stdin:          stdin,
		Stdout:         stdoutReader,
		Stderr:         stderrReader,
		transcriptSink: sink,
		conn:           conn,
		jumpClient:     jumpClient,
		readCtx:        readCtx,
		readCancel:     readCancel,
	}, nil
}

// LimitedEchoReader 限制单流最大读取量，防止内存耗尽
type LimitedEchoReader struct {
	r         io.Reader
	limit     int64
	read      int64
	truncated bool
	ip        string
}

func (l *LimitedEchoReader) Read(p []byte) (n int, err error) {
	if l.limit > 0 && l.read >= l.limit {
		if !l.truncated {
			l.truncated = true
			logger.Warn("SSH", l.ip, "逐流回显已达上限 (%d MB)，自动截断", l.limit/(1024*1024))
		}
		return 0, io.EOF
	}

	toRead := p
	if l.limit > 0 && l.read+int64(len(p)) > l.limit {
		toRead = p[:l.limit-l.read]
	}

	n, err = l.r.Read(toRead)
	l.read += int64(n)
	return n, err
}

// SendCommand 发送单条命令及回车换行符到流中
func (c *SSHClient) SendCommand(cmd string) error {
	c.stdinMu.Lock()
	defer c.stdinMu.Unlock()

	// 检查是否已关闭
	if c.closed.Load() {
		return fmt.Errorf("SSH 连接已关闭")
	}

	if c.Stdin == nil {
		return fmt.Errorf("SSHClient not fully initialized for terminal sending (Stdin is nil)")
	}
	if c.transcriptSink != nil {
		c.transcriptSink.WriteMarker("\n[%s] >>> %s\n", time.Now().Format("15:04:05"), cmd)
	}
	// 恢复标准 \n。之前改为 \r\n 导致部分交换机将其解析为两下回车，严重干扰 Prompt 匹配缓冲流。
	payload := fmt.Sprintf("%s\n", cmd)
	startTime := time.Now()
	n, err := fmt.Fprint(c.Stdin, payload)
	if err != nil {
		logger.Error("SSH", c.IP, "SendCommand 写入失败: bytes=%d elapsed=%v err=%v", n, time.Since(startTime).Round(time.Millisecond), err)
	} else if logger.IsVerboseEnabled() {
		logger.Verbose("SSH", c.IP, "SendCommand 写入成功: bytes=%d elapsed=%v", n, time.Since(startTime).Round(time.Millisecond))
	}
	return err
}

// SendRawBytes 发送原生字节序列到终端流中（不附加回车换行）
func (c *SSHClient) SendRawBytes(data []byte) error {
	c.stdinMu.Lock()
	defer c.stdinMu.Unlock()

	// 检查是否已关闭
	if c.closed.Load() {
		return fmt.Errorf("SSH 连接已关闭")
	}

	logger.Verbose("SSH", c.IP, "向底层隧道投递 Raw Bytes: %q", string(data))
	if c.Stdin == nil {
		return fmt.Errorf("SSHClient not fully initialized for terminal sending (Stdin is nil)")
	}
	if c.transcriptSink != nil {
		c.transcriptSink.WriteMarker("\n[%s] >>> [RAW] %q\n", time.Now().Format("15:04:05"), string(data))
	}
	_, err := c.Stdin.Write(data)
	return err
}

// Write 并发安全地向 Stdin 写入原始字节。
func (c *SSHClient) Write(p []byte) (int, error) {
	c.stdinMu.Lock()
	defer c.stdinMu.Unlock()

	if c.closed.Load() {
		return 0, fmt.Errorf("SSH 连接已关闭")
	}
	if c.Stdin == nil {
		return 0, fmt.Errorf("SSHClient not fully initialized for terminal sending (Stdin is nil)")
	}
	return c.Stdin.Write(p)
}

// Read 从 Stdout 读取数据
// 注意：Stdout.Read() 底层是 io.Pipe，本身并发安全，无需外部加锁
func (c *SSHClient) Read(p []byte) (n int, err error) {
	// 快速路径：已关闭则直接返回错误
	if c.closed.Load() {
		return 0, net.ErrClosed
	}

	if c.Stdout == nil {
		return 0, fmt.Errorf("SSHClient not fully initialized (Stdout is nil)")
	}

	return c.Stdout.Read(p)
}

// Close 断开流释放句柄
// 使用 sync.Once 确保关闭操作只执行一次，避免锁竞争
func (c *SSHClient) Close() error {
	var err error
	c.closeOnce.Do(func() {
		// 标记为已关闭（用于快速路径检查）
		c.closed.Store(true)

		// 释放读取上下文，防止 context 泄漏
		if c.readCancel != nil {
			c.readCancel()
		}

		// 关闭 Stdin，解除 Read() 的阻塞
		if c.Stdin != nil {
			c.Stdin.Close()
		}

		// 关闭 Session
		if c.Session != nil {
			err = c.Session.Close()
		}

		// 关闭底层 SSH Client
		if c.Client != nil {
			clientErr := c.Client.Close()
			if err == nil {
				err = clientErr
			}
		}

		// 若经跳板机隧道建立，级联关闭跳板机 SSH Client，防止连接泄漏
		if c.jumpClient != nil {
			jumpErr := c.jumpClient.Close()
			if err == nil {
				err = jumpErr
			}
		}

		// 写入结束标记（无需加锁）
		if c.transcriptSink != nil {
			c.transcriptSink.WriteMarker("\n========== SESSION END %s ==========\n", time.Now().Format(time.RFC3339))
		}
		if err != nil {
			logger.Warn("SSH", c.IP, "关闭 SSH 连接时出现错误: %v", err)
		} else {
			logger.Debug("SSH", c.IP, "SSH 连接已关闭: port=%d", c.Port)
		}
	})
	return err
}

// IsClosed 检查连接是否已关闭
func (c *SSHClient) IsClosed() bool {
	return c.closed.Load()
}

// SetReadDeadline 设置读取超时时间，用于实现非阻塞读取
// 注意：SSH Session 的 Stdout 是通过管道实现的，不支持直接设置 deadline
// 此方法通过底层 TCP 连接来设置 deadline 以中断阻塞的读取操作
// 操作底层 TCP 连接无需与 Stdin 互斥
func (c *SSHClient) SetReadDeadline(t time.Time) error {
	// 检查是否已关闭
	if c.closed.Load() {
		return net.ErrClosed
	}

	// 使用保存的底层 TCP 连接设置 deadline
	if c.conn != nil {
		if err := c.conn.SetReadDeadline(t); err != nil {
			return err
		}
	}

	return nil
}

// CancelRead 强制中断当前的读取操作
// 用于紧急情况下快速终止阻塞的读取
func (c *SSHClient) CancelRead() {
	// 取消读取上下文
	if c.readCancel != nil {
		c.readCancel()
	}

	// 设置一个过去的 deadline 来强制中断当前的读取
	if c.conn != nil {
		c.conn.SetReadDeadline(time.Now().Add(-1 * time.Second))
	}
}

// NewRawSSHClient 建立一个最基础的SSH连接，不请求任何 Session, PTY, 或 Shell。
// 专供 SFTP 或其他只要求纯净底层子系统通道的应用（例如华为交换机的 sftp 子系统不能在包含 shell 的连接中打开）。
func NewRawSSHClient(ctx context.Context, cfg Config) (*SSHClient, error) {
	if cfg.Port == 0 {
		cfg.Port = config.DefaultSSHPort
	}
	if cfg.Timeout == 0 {
		cfg.Timeout = config.GetRuntimeManager().GetConnectionTimeout()
	}
	startTime := time.Now()
	target := net.JoinHostPort(cfg.IP, strconv.Itoa(cfg.Port))
	logger.Debug("SSH", cfg.IP, "开始初始化 Raw SSH 连接: target=%s user=%s timeout=%v", target, cfg.Username, cfg.Timeout)

	hostKeyCallback, err := buildHostKeyCallback(cfg)
	if err != nil {
		logger.Error("SSH", cfg.IP, "初始化主机密钥校验失败: target=%s elapsed=%v err=%v", target, time.Since(startTime).Round(time.Millisecond), err)
		return nil, fmt.Errorf("初始化主机密钥校验失败: %w", err)
	}

	sshConfig := &ssh.ClientConfig{
		User:            cfg.Username,
		Auth:            buildAuthMethodsForHost(cfg.IP, cfg.Password),
		HostKeyCallback: hostKeyCallback,
		Timeout:         cfg.Timeout,
	}

	// 应用算法配置（使用传入的配置或内置默认配置）
	applyAlgorithmConfig(sshConfig, cfg.Algorithms)

	// 记录SSH配置信息（用于调试）
	logSSHConfig(cfg.IP, sshConfig, cfg)

	var (
		client     *ssh.Client
		conn       net.Conn
		jumpClient *ssh.Client
	)
	if cfg.JumpHost != nil {
		client, conn, jumpClient, err = DialViaJumpHost(ctx, cfg.JumpHost, target, sshConfig)
	} else {
		client, conn, err = DialWithProxy(ctx, target, sshConfig, cfg.ProxyAddr)
	}
	if err != nil {
		logSSHHandshakeError(cfg.IP, err, sshConfig, cfg)
		return nil, err
	}

	logger.Info("SSH", cfg.IP, "Raw SSH 连接建立成功: target=%s user=%s viaJump=%v elapsed=%v",
		target, cfg.Username, cfg.JumpHost != nil, time.Since(startTime).Round(time.Millisecond))

	return &SSHClient{
		Client:     client, // 仅带有底层client，没有挂载任何终端特性 Session
		IP:         cfg.IP,
		Port:       cfg.Port,
		conn:       conn,
		jumpClient: jumpClient,
	}, nil
}
