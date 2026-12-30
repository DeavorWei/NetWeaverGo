package executor

import (
	"context"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/connutil"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/matcher"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/report"
	"github.com/NetWeaverGo/core/internal/sshutil"
	"github.com/NetWeaverGo/core/internal/terminal"
)

// ErrorAction 描述了由引擎决定的继续行径
type ErrorAction int

const (
	ActionContinue     ErrorAction = iota // 忽略错误，继续发送下一条
	ActionAbort                           // 立即停止该设备的后续命令
	ActionAbortTimeout                    // 挂起超时后自动停止
)

// SuspendHandler 定义一个回调函数，当 Executor 遇到错误时，将其抛弃给主线程引擎询问用户决策
// 引擎会阻塞在此，直到用户通过命令行或其他界面选定动作后返回，从而只影响该设备的 Goroutine 局部挂起
type SuspendHandler func(ctx context.Context, ip string, deviceLog string, failedCmd string) ErrorAction

// ExecutorOptions 描述执行器统一构造入口的可选配置。
type ExecutorOptions struct {
	EventBus          chan report.ExecutorEvent
	SuspendHandler    SuspendHandler
	DecisionHandler   DecisionHandler
	LogSession        *report.DeviceLogSession
	Algorithms        *models.SSHAlgorithmSettings
	Vendor            string
	DeviceProfile     *config.DeviceProfile
	Protocol          string                     // 连接协议: "ssh"（默认）或 "telnet"
	ConnectionFactory connutil.ConnectionFactory // 可选的连接工厂，nil 则使用默认工厂
	RunID             string                     // 所属运行 ID（可观测性按运行维度打点用）
	PreCommands       []string                   // 前置执行命令序列（如跳板机跳转或会话前置命令）
	Charset           string                     // 字符集: utf-8 | gbk | gb18030 | big5 | auto
	ProxyAddr         string                     // 代理服务器地址 (SOCKS5/HTTP 代理，如 "127.0.0.1:1080")
	JumpHost          *sshutil.JumpHostConfig    // 可选 SSH 跳板机隧道配置
	ShadowMode        *bool                      // 影子对比模式（Phase 1 只记录）；nil 时按全局设置 matcherShadowMode（默认开启，off 关闭）
	ErrorMode         string                     // 错误处理模式: pause | skip | abort（为空时保留默认行为）
}

// DeviceExecutor 封装特定设备的连接数据流及命令步进下发生命周期
// 重构后作为兼容门面，内部委托给 StreamTransport + CLIChannel + linear Runner。
type DeviceExecutor struct {
	IP       string
	Port     int
	Username string
	Password string
	Protocol string // 连接协议: "ssh"（默认）或 "telnet"

	Matcher *matcher.StreamMatcher
	Client  *sshutil.SSHClient // SSH 客户端（仅 SSH 协议时非 nil）

	// conn 统一的设备连接接口（通过连接工厂创建）
	conn connutil.DeviceConnection

	// connectionFactory 连接工厂，用于创建设备连接
	connectionFactory connutil.ConnectionFactory

	EventBus   chan report.ExecutorEvent
	OnSuspend  SuspendHandler
	OnDecision DecisionHandler

	// 构造阶段注入的连接与日志配置。
	algorithms    *models.SSHAlgorithmSettings
	logSession    *report.DeviceLogSession
	deviceProfile *config.DeviceProfile
	preCommands   []string                // 前置命令序列（跳板跳转等）
	charset       string                  // 字符集编码
	proxyAddr     string                  // 代理服务器地址
	jumpHost      *sshutil.JumpHostConfig // SSH 跳板机隧道配置
	shadowMode    bool                    // 影子对比是否启用（用于汇总差异率输出）
	errorMode     string                  // 错误处理模式: pause | skip | abort

	// 连接级单一传输泵与锁步 CLI 通道
	sessionMu   sync.Mutex
	transport   *connutil.StreamTransport
	channel     *CLIChannel
	initialized bool

	// vendor 设备厂商（来自 ExecutorOptions，作为视图反解 vendor 的兜底来源）
	vendor string

	// runID 所属运行 ID，用于按运行维度上报指标（方案 §10.2）
	runID string

	// Terminal Replayer - 保留用于兼容调试辅助方法
	replayer *terminal.Replayer

	// commandCache 任务级单设备命令缓存 (100条 / 512KB / 32MB LRU)
	commandCache *CommandCache
}

// NewDeviceExecutor 初始化执行器
func NewDeviceExecutor(ip string, port int, user, pass string, opts ExecutorOptions) *DeviceExecutor {
	logger.Verbose("Executor", ip, "初始化 NewDeviceExecutor")
	profile := opts.DeviceProfile

	// 统一连接工厂初始化，未注入时使用默认工厂
	factory := opts.ConnectionFactory
	if factory == nil {
		factory = connutil.NewDefaultConnectionFactory()
	}

	// B-001 修复：从 deviceProfile.PTY.Width 获取动态终端宽度，避免硬编码
	terminalWidth := 80 // 默认宽度
	if profile != nil && profile.PTY.Width > 0 {
		terminalWidth = profile.PTY.Width
	}

	// A6/P0-4 接线：基于厂商与设备类型解析外置匹配策略
	vendor := strings.TrimSpace(opts.Vendor)
	deviceType := ""
	if profile != nil {
		if vendor == "" {
			vendor = profile.Vendor
		}
		deviceType = profile.DeviceType
	}
	pm := matcher.GetDefaultPolicyMatcher()
	var policy *matcher.MatchPolicy
	if pm != nil {
		policy = pm.Resolve("*", vendor, deviceType)
	}
	if pm == nil || policy == nil {
		logger.Warn("Executor", ip, "匹配策略未命中或策略管理器未就绪: vendor=%s deviceType=%s pmNil=%v policyNil=%v",
			vendor, deviceType, pm == nil, policy == nil)
	}
	streamMatcher := matcher.NewStreamMatcherWithPolicy(policy)
	if profile != nil {
		streamMatcher.ConfigureFromProfile(
			profile.Prompt.Suffixes,
			profile.Prompt.Patterns,
			profile.Pager.Patterns,
			profile.Prompt.ConfirmPatterns,
		)
	}

	// 字符集解析
	charset := strings.TrimSpace(opts.Charset)
	if charset == "" && profile != nil && profile.Charset != "" {
		charset = profile.Charset
	}

	// P0-4：影子对比模式（Phase 1 只记录裁决差异，不改变执行行为）。
	// 默认按全局设置 matcherShadowMode 开启；显式传入 options 时以其为准。
	shadowEnabled := true
	if st := config.GetGlobalSettings(); st != nil {
		shadowEnabled = !strings.EqualFold(strings.TrimSpace(st.MatcherShadowMode), "off")
	}
	if opts.ShadowMode != nil {
		shadowEnabled = *opts.ShadowMode
	}
	streamMatcher.EnableShadowMode(shadowEnabled)

	logger.Debug("Executor", ip, "执行器初始化完成: protocol=%s port=%d vendor=%s deviceType=%s width=%d charset=%s shadowMode=%v errorMode=%s preCmds=%d hasProxy=%v hasJump=%v",
		opts.Protocol, port, vendor, deviceType, terminalWidth, charset, shadowEnabled, strings.ToLower(strings.TrimSpace(opts.ErrorMode)),
		len(opts.PreCommands), strings.TrimSpace(opts.ProxyAddr) != "", opts.JumpHost != nil)

	return &DeviceExecutor{
		IP:                ip,
		Port:              port,
		Username:          user,
		Password:          pass,
		Protocol:          opts.Protocol,
		vendor:            vendor,
		runID:             strings.TrimSpace(opts.RunID),
		Matcher:           streamMatcher,
		connectionFactory: factory,
		EventBus:          opts.EventBus,
		OnSuspend:         opts.SuspendHandler,
		OnDecision:        opts.DecisionHandler,
		algorithms:        opts.Algorithms,
		logSession:        opts.LogSession,
		deviceProfile:     profile,
		preCommands:       opts.PreCommands,
		charset:           charset,
		proxyAddr:         strings.TrimSpace(opts.ProxyAddr),
		jumpHost:          opts.JumpHost,
		shadowMode:        shadowEnabled,
		errorMode:         strings.ToLower(strings.TrimSpace(opts.ErrorMode)),
		replayer:          terminal.NewReplayer(terminalWidth),
		commandCache:      DefaultCommandCache(),
	}
}

// SetPreCommands 设置前置命令序列（如跳板机跳转或会话前置指令）
func (e *DeviceExecutor) SetPreCommands(cmds []string) {
	if e != nil {
		e.preCommands = cmds
	}
}

// GetCommandCache 获取当前设备的命令缓存
func (e *DeviceExecutor) GetCommandCache() *CommandCache {
	if e == nil {
		return nil
	}
	return e.commandCache
}

// Connect 创建设备连接并初始化日志审计。
// 根据协议类型（SSH/Telnet）通过连接工厂创建对应的连接。
func (e *DeviceExecutor) Connect(ctx context.Context, timeout time.Duration) error {
	protocol := strings.ToLower(strings.TrimSpace(e.Protocol))
	if protocol == "" {
		protocol = connutil.ProtocolSSH
	}
	logger.Debug("Executor", e.IP, "准备建立连接 (Protocol: %s, Port: %d, Timeout: %v)", protocol, e.Port, timeout)
	connectStart := time.Now()

	// 构建连接配置
	cfg := connutil.ConnectionConfig{
		IP:        e.IP,
		Port:      e.Port,
		Username:  e.Username,
		Password:  e.Password,
		Protocol:  protocol,
		Timeout:   timeout,
		ProxyAddr: e.proxyAddr,
		JumpHost:  e.jumpHost,
		Charset:   e.charset,
		RawSink:   e.rawSink(),
	}

	// SSH 协议需要额外配置
	if protocol == connutil.ProtocolSSH {
		// 获取 PTY 配置
		var ptyConfig *sshutil.PTYConfig
		if e.deviceProfile != nil {
			ptyConfig = &sshutil.PTYConfig{
				TermType: e.deviceProfile.PTY.TermType,
				Width:    e.deviceProfile.PTY.Width,
				Height:   e.deviceProfile.PTY.Height,
				EchoMode: e.deviceProfile.PTY.EchoMode,
				ISpeed:   e.deviceProfile.PTY.ISpeed,
				OSpeed:   e.deviceProfile.PTY.OSpeed,
			}
		}

		hostKeyPolicy, knownHostsPath := config.ResolveSSHHostKeyPolicy()
		cfg.SSH = &connutil.SSHOptions{
			Algorithms:     e.algorithms,
			HostKeyPolicy:  hostKeyPolicy,
			KnownHostsPath: knownHostsPath,
			RawSink:        e.rawSink(),
			PTY:            ptyConfig,
		}
	}

	// 使用连接工厂创建连接
	conn, err := e.connectionFactory.Connect(ctx, cfg)
	if err != nil {
		// 使用统一错误处理
		execErr := NewError(e.IP).
			WithStage(StageConnect).
			WithType(ClassifyError(err)).
			WithError(err).
			Build()
		handler := NewErrorHandler()
		handler.Handle(ctx, execErr)
		return execErr
	}

	e.conn = conn

	// 向后兼容：如果是 SSH 连接，提取底层 SSHClient 供 StreamEngine 使用
	if sshAdapter, ok := conn.(*connutil.SSHConnectionAdapter); ok {
		e.Client = sshAdapter.Unwrap()
	}

	logger.Info("Executor", e.IP, "设备连接建立成功: protocol=%s port=%d vendor=%s elapsed=%v",
		protocol, e.Port, e.vendor, time.Since(connectStart))
	return nil
}

// logShadowMetrics 输出影子模式差异率（P0-4 Phase 1：仅记录与上报，不影响裁决结果）
func (e *DeviceExecutor) logShadowMetrics() {
	if e == nil || e.Matcher == nil || !e.shadowMode {
		return
	}
	metrics, ok := e.Matcher.ShadowMetrics()
	if !ok || metrics.TotalEvaluations == 0 {
		return
	}
	logger.Info("MatcherShadow", e.IP, "影子对比汇总: 评估 %d 行, 差异 %d 行, 差异率 %.4f%%",
		metrics.TotalEvaluations, metrics.Discrepancies, metrics.DiscrepancyRate*100)
}

// ensureChannel 创建或复用当前连接绑定的 StreamTransport + CLIChannel。
// L-26 修复：将全局配置读取与旧通道 Close() I/O 全部移出 sessionMu 临界区，避免锁内阻塞 Close()。
func (e *DeviceExecutor) ensureChannel(ptyWidth int, vendor string) *CLIChannel {
	bufferSize := config.DefaultBufferSize
	if manager := config.GetRuntimeManagerIfInitialized(); manager != nil {
		if size := manager.GetBufferSize(); size > 0 {
			bufferSize = size
		}
	}

	rawBufferLimitMB := 8
	if gs := config.GetGlobalSettings(); gs != nil && gs.RawBufferLimitMB > 0 {
		rawBufferLimitMB = gs.RawBufferLimitMB
	}

	e.sessionMu.Lock()

	if e.channel != nil && e.transport != nil && e.transport.Conn() == e.conn {
		if e.Matcher != nil {
			e.channel.SetMatcher(e.Matcher)
		}
		ch := e.channel
		e.sessionMu.Unlock()
		return ch
	}

	oldCh := e.channel
	e.channel = nil
	e.transport = nil
	e.initialized = false

	if e.Matcher == nil {
		e.Matcher = matcher.NewStreamMatcher()
	}

	var pagerBytes []byte
	if e.deviceProfile != nil && len(e.deviceProfile.Pager.ContinueBytes) > 0 {
		pagerBytes = e.deviceProfile.Pager.ContinueBytes
	}

	tr := connutil.NewStreamTransport(e.conn, bufferSize)
	var detailWriteErrWarned atomic.Bool
	ch := NewCLIChannel(CLIChannelConfig{
		Transport:           tr,
		Matcher:             e.Matcher,
		Vendor:              vendor,
		PTYWidth:            ptyWidth,
		PagerContinueBytes:  pagerBytes,
		MaxPaginationCount:  DefaultMaxPaginationCount,
		RawBufferLimitBytes: rawBufferLimitMB * 1024 * 1024,
		OnNormalizedLines: func(lines []string) {
			if e.logSession != nil && len(lines) > 0 {
				if err := e.logSession.Detail.WriteNormalizedLines(lines); err != nil {
					if detailWriteErrWarned.CompareAndSwap(false, true) {
						logger.Warn("Executor", e.IP, "写入规范化日志失败 (本会话后续不再重复告警): %v", err)
					}
				}
			}
		},
		DeviceIP: e.IP,
		RunID:    e.runID,
	})

	e.transport = tr
	e.channel = ch
	e.initialized = false
	e.sessionMu.Unlock()

	if oldCh != nil {
		if err := oldCh.Close(); err != nil {
			logger.Warn("Executor", e.IP, "关闭旧CLI通道失败: %v", err)
		}
	}
	return ch
}

// effectiveDecisionHandler 返回可用的 DecisionHandler（优先使用显式 OnDecision，次之安全适配 OnSuspend）。
func (e *DeviceExecutor) effectiveDecisionHandler() DecisionHandler {
	if e == nil {
		return nil
	}
	if e.OnDecision != nil {
		return e.OnDecision
	}
	if e.OnSuspend != nil {
		return AdaptLegacySuspendHandler(e.OnSuspend, e.errorMode)
	}
	return nil
}

// Close 断开所有的流和连接
func (e *DeviceExecutor) Close() {
	logger.Info("Executor", e.IP, "关闭设备执行器连接")
	// P0-4：关闭前输出影子对比差异率汇总
	e.logShadowMetrics()

	e.sessionMu.Lock()
	ch := e.channel
	tr := e.transport
	e.channel = nil
	e.transport = nil
	e.initialized = false
	e.sessionMu.Unlock()

	if ch != nil {
		if err := ch.Close(); err != nil {
			logger.Warn("Executor", e.IP, "关闭CLI通道失败: %v", err)
		}
		return
	}
	if tr != nil {
		if err := tr.Close(); err != nil {
			logger.Warn("Executor", e.IP, "关闭传输泵失败: %v", err)
		}
		return
	}
	// 优先通过统一连接接口关闭
	if e.conn != nil {
		if err := e.conn.Close(); err != nil {
			logger.Warn("Executor", e.IP, "关闭设备连接失败: %v", err)
		}
		return
	}
	// 向后兼容：直接关闭 SSH 客户端
	if e.Client != nil {
		e.Client.Close()
	}
}

func (e *DeviceExecutor) rawSink() report.RawTranscriptSink {
	if e.logSession == nil {
		return nil
	}
	return e.logSession.RawSink()
}

func (e *DeviceExecutor) writeDetailCommand(command string) error {
	if e.logSession == nil {
		return nil
	}
	return e.logSession.WriteDetailCommand(command)
}

func (e *DeviceExecutor) writeDetailChunk(chunk string) error {
	if e.logSession == nil {
		return nil
	}
	return e.logSession.WriteDetailChunk(chunk)
}

func (e *DeviceExecutor) flushDetailLog() error {
	if e.logSession == nil {
		return nil
	}
	return e.logSession.FlushDetail()
}

// processWithReplayer 实验性方法：使用 terminal.Replayer 处理原始 chunk
// 第一版仅用于对比验证，不影响原有逻辑
func (e *DeviceExecutor) processWithReplayer(chunk string) {
	if e.replayer == nil {
		return
	}

	// 处理 chunk，获取规范化事件
	events := e.replayer.Process(chunk)

	// 记录已提交的行
	for _, event := range events {
		if event.Type == terminal.EventLineCommitted {
			logger.Verbose("Executor", e.IP, "[Replayer] 提交行: %q", event.Line)
		}
	}

	// 记录未支持的 ANSI 序列计数（用于调试）
	if count := e.replayer.UnknownCount(); count > 0 {
		logger.Verbose("Executor", e.IP, "[Replayer] 未支持的 ANSI 序列计数: %d", count)
	}
}

// GetReplayerLines 获取 Replayer 已提交的所有行（用于调试/测试）
func (e *DeviceExecutor) GetReplayerLines() []string {
	if e.replayer == nil {
		return nil
	}
	return e.replayer.Lines()
}

// GetReplayerActiveLine 获取 Replayer 当前活动行（用于调试/测试）
func (e *DeviceExecutor) GetReplayerActiveLine() string {
	if e.replayer == nil {
		return ""
	}
	return e.replayer.ActiveLine()
}
