package executor

import (
	"context"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/connutil"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/matcher"
	"github.com/NetWeaverGo/core/internal/terminal"
)

// RunMode 运行模式
type RunMode int

const (
	// ModePlaybook Playbook 模式：执行整个命令队列
	ModePlaybook RunMode = iota
	// ModeSingle 单命令模式：只执行一条命令并返回结果
	ModeSingle
)

// StreamEngine 统一流处理引擎
// 为 ExecutePlaybook() 和 ExecuteCommandSync() 提供公共执行内核
// 重构后：统一使用 SessionAdapter 驱动会话状态。
type StreamEngine struct {
	// adapter 会话适配器
	adapter *SessionAdapter

	// matcher 流匹配器
	matcher *matcher.StreamMatcher

	// conn 统一设备连接接口（SSH/Telnet）
	conn connutil.DeviceConnection

	// executor 所属执行器（用于回调）
	executor *DeviceExecutor

	// width 终端宽度
	width int

	// suspendHandler 错误/超时挂起处理器
	suspendHandler SuspendHandler

	// eventCallback 执行事件回调（命令开始/完成）
	eventCallback       func(event ExecutionEvent)
	sessionSeq          uint64
	savedConfirmPolicy  string // 风险命令临时收紧前保存的原交互确认策略
	consecutiveTimeouts int    // 连续超时计数，防止 skip 策略无限续等死循环
}

// currentCacheKey 组装命令缓存键：视图 + 命令。
// 视图维度保证"同一设备、同一命令、不同视图"之间严格不复用（方案 §2）。
func (e *StreamEngine) currentCacheKey(command string) string {
	if e.adapter == nil {
		return string(matcher.ViewUnknown) + "|" + command
	}
	return string(e.adapter.CurrentView()) + "|" + command
}

// runID 返回本次执行所属的运行 ID（未注入时为空，指标自动忽略）
func (e *StreamEngine) runID() string {
	if e.executor == nil {
		return ""
	}
	return e.executor.runID
}

// deviceIP 返回当前设备 IP（executor 未注入时返回空字符串，避免解引用 panic）
func (e *StreamEngine) deviceIP() string {
	if e.executor == nil {
		return ""
	}
	return e.executor.IP
}

// NewStreamEngine 创建新的流处理引擎
func NewStreamEngine(executor *DeviceExecutor, conn connutil.DeviceConnection, commands []string, width int) *StreamEngine {
	var m *matcher.StreamMatcher
	if executor != nil && executor.Matcher != nil {
		m = executor.Matcher
	} else {
		m = matcher.NewStreamMatcher()
	}
	adapter := NewSessionAdapter(width, commands, m)
	logger.Debug("StreamEngine", "-", "使用新会话架构 (Detector+Reducer+Driver)")

	return &StreamEngine{
		adapter:        adapter,
		matcher:        m,
		conn:           conn,
		executor:       executor,
		width:          width,
		suspendHandler: nil,
	}
}

// SetSuspendHandler 设置挂起处理器
func (e *StreamEngine) SetSuspendHandler(handler SuspendHandler) {
	e.suspendHandler = handler
}

// SetExecutionEventCallback 设置执行事件回调。
func (e *StreamEngine) SetExecutionEventCallback(callback func(event ExecutionEvent)) {
	e.eventCallback = callback
	e.sessionSeq = 0
}

// SetErrorMatcher 设置错误匹配器（使用执行器的匹配器）
func (e *StreamEngine) SetErrorMatcher(m *matcher.StreamMatcher) {
	e.matcher = m
	e.adapter.matcher = m
}

// Run 运行流处理引擎
// mode=playbook 时消费整队列
// mode=single 时只消费一条命令并返回单结果
func (e *StreamEngine) Run(ctx context.Context, mode RunMode, defaultTimeout time.Duration) ([]*CommandResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	runCtx, runCancel := context.WithCancel(ctx)
	defer runCancel()

	if e.conn != nil {
		// 初始化阶段可能设置过底层 TCP read deadline，这里统一清零，避免影响正式执行流。
		_ = e.conn.SetReadDeadline(time.Time{})
	}

	bufferSize := config.DefaultBufferSize
	paginationInterval := config.PaginationCheckInterval
	if manager := config.GetRuntimeManagerIfInitialized(); manager != nil {
		if size := manager.GetBufferSize(); size > 0 {
			bufferSize = size
		}
		if interval := manager.GetPaginationCheckInterval(); interval > 0 {
			paginationInterval = interval
		}
	}

	// 字符集转码已统一收口在底层协议客户端（SSH/Telnet），此处不再重复包装，防止 GBK/Big5 双重转码乱码
	outReader := io.Reader(e.conn)

	// 丢弃并记录 stderr（SSH 有独立 stderr，Telnet 没有）
	// 通过类型断言检查是否支持 stderr
	// R-002 修复：为 stderr 消费添加 context 取消支持
	type stderrProvider interface {
		Stderr() io.Reader
	}
	if sp, ok := e.conn.(stderrProvider); ok {
		go func() {
			defer func() {
				if r := recover(); r != nil {
					logger.Warn("StreamEngine", "-", "stderr 协程 panic 已恢复: %v", r)
				}
			}()
			stderr := sp.Stderr()
			buf := make([]byte, 4096)
			for {
				select {
				case <-runCtx.Done():
					return
				default:
					// 使用非阻塞读取，避免在连接异常时长时间阻塞
					n, err := stderr.Read(buf)
					if err != nil {
						// 连接关闭或出错，退出协程
						return
					}
					if n > 0 {
						// 丢弃数据，仅用于消费 stderr 避免缓冲区满
						logger.Verbose("StreamEngine", "-", "stderr: %d bytes discarded", n)
					}
				}
			}
		}()
	}

	// 当前超时设置
	currentTimeout := defaultTimeout
	timer := time.NewTimer(currentTimeout)
	defer timer.Stop()

	// 若会话已预初始化（同一连接复用执行后续命令），立即触发发送首条命令，避免死等初始 Prompt
	if e.adapter.NewState() == NewStateReady {
		effects := e.adapter.reducer.trySendCommand()
		e.adapter.newState = e.adapter.reducer.State()
		e.adapter.newContext = e.adapter.reducer.Context()
		if len(effects) > 0 {
			if err := e.executeBatch(runCtx, NewTransitionBatch(effects...), &currentTimeout, defaultTimeout, timer); err != nil {
				e.adapter.MarkFailed(err.Error())
				return e.adapter.Results(), err
			}
			if e.adapter.NewState() == NewStateCompleted {
				return e.adapter.Results(), nil
			}
		}
	}

	// 读取结果通道：复用 DeviceExecutor 的连接级单一读取泵，彻底避免多调 ExecuteCommandSync 时幽灵读协程抢字节
	var readCh <-chan streamReadChunk
	if e.executor != nil && e.conn != nil && e.conn == e.executor.conn {
		readCh = e.executor.ensureReadPump(e.conn)
	} else {
		localCh := make(chan streamReadChunk, 1)
		buf := make([]byte, bufferSize)
		go func() {
			defer close(localCh)
			defer func() {
				if r := recover(); r != nil {
					logger.Warn("StreamEngine", "-", "读取协程 panic 已恢复: %v", r)
				}
			}()

			for {
				select {
				case <-runCtx.Done():
					return
				default:
				}
				n, err := outReader.Read(buf)
				var data []byte
				if n > 0 {
					data = make([]byte, n)
					copy(data, buf[:n])
				}
				select {
				case localCh <- streamReadChunk{data: data, err: err}:
				case <-runCtx.Done():
					return
				}
				if err != nil {
					return
				}
			}
		}()
		readCh = localCh
	}

	// 主事件循环
	for {
		select {
		case <-runCtx.Done():
			// R-001 修复：强制设置 ReadDeadline 解除阻塞的 Read 调用
			// 当 ctx 被取消时，底层 TCP 连接上的 Read 可能仍在阻塞，
			// 设置一个已过期的 deadline 可以强制解除阻塞，让后台读取协程退出
			if e.conn != nil {
				_ = e.conn.SetReadDeadline(time.Now())
			}
			e.adapter.MarkFailed("上下文取消")
			return e.adapter.Results(), runCtx.Err()

		case <-timer.C:
			shouldContinue, err := e.handleReadTimeout(runCtx, currentTimeout, timer)
			if shouldContinue {
				continue
			}
			return e.adapter.Results(), err

		case res, ok := <-readCh:
			if !ok {
				// 读取通道关闭
				if e.adapter.NewState() == NewStateCompleted {
					logger.Info("StreamEngine", "-", "读取流已结束，命令执行已完成")
					return e.adapter.Results(), nil
				}
				logger.Warn("StreamEngine", "-", "读取流已结束，但命令尚未完成")
				e.adapter.MarkFailed("读取流意外关闭")
				return e.adapter.Results(), fmt.Errorf("读取流意外关闭")
			}

			// 关键修复：使用 res.data 而非共享缓冲区 buf
			data, err := res.data, res.err

			if len(data) > 0 {
				// 接收到数据，清零连续超时计数并重置计时器
				e.consecutiveTimeouts = 0
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(currentTimeout)

				// 处理 chunk - 使用数据副本
				chunk := string(data)
				batch := e.processChunkBatch(chunk)

				if err := e.executeBatch(runCtx, batch, &currentTimeout, defaultTimeout, timer); err != nil {
					e.adapter.MarkFailed(err.Error())
					return e.adapter.Results(), err
				}

				// 检查是否完成
				if e.adapter.NewState() == NewStateCompleted {
					return e.adapter.Results(), nil
				}

				// 单命令模式：检查当前命令是否完成
				if mode == ModeSingle && e.adapter.NewState() == NewStateReady {
					return e.adapter.Results(), nil
				}
			}

			if err != nil {
				if err == io.EOF {
					if e.adapter.NewState() == NewStateCompleted {
						return e.adapter.Results(), nil
					}
					e.adapter.MarkFailed("设备连接被远端断开")
					return e.adapter.Results(), fmt.Errorf("设备连接被远端断开")
				}
				e.adapter.MarkFailed(err.Error())
				return e.adapter.Results(), fmt.Errorf("读取错误: %w", err)
			}
		}

		time.Sleep(paginationInterval)
	}
}

func (e *StreamEngine) executeBatch(ctx context.Context, batch *TransitionBatch, currentTimeout *time.Duration, defaultTimeout time.Duration, timer *time.Timer) error {
	if batch == nil || batch.IsEmpty() {
		return nil
	}
	for _, effect := range batch.Effects {
		if err := e.executeSessionEffect(ctx, effect, currentTimeout, defaultTimeout, timer); err != nil {
			return err
		}
	}
	return nil
}

func (e *StreamEngine) processChunkBatch(chunk string) *TransitionBatch {
	batch := e.adapter.FeedTransitionBatch(chunk)

	// 将规范化后的行同步写入 Detail 日志
	if e.executor != nil && e.executor.logSession != nil {
		lines := e.adapter.GetNewCommittedLines()
		if len(lines) > 0 {
			if err := e.executor.logSession.Detail.WriteNormalizedLines(lines); err != nil {
				logger.Warn("StreamEngine", "-", "写入规范化日志失败: %v", err)
			}
		}
	}

	if batch == nil {
		return NewTransitionBatch()
	}
	return batch
}

func (e *StreamEngine) emitExecutionEvent(event ExecutionEvent) {
	if e.eventCallback == nil {
		return
	}

	e.sessionSeq++
	event.SessionSeq = e.sessionSeq
	if event.TotalCommands == 0 && e.adapter != nil {
		event.TotalCommands = e.adapter.TotalCommands()
	}
	if event.Error != nil && strings.TrimSpace(event.ErrorMessage) == "" {
		event.ErrorMessage = event.Error.Error()
	}
	if event.Timestamp.IsZero() {
		event.Timestamp = time.Now()
	}

	logger.Verbose("StreamEngine", "-", "发出执行记录: seq=%d, kind=%s, type=%s, cmdIndex=%d, total=%d, command=%s, err=%s",
		event.SessionSeq, event.Kind, event.Type, event.Index+1, event.TotalCommands, event.Command, event.ErrorMessage)
	e.eventCallback(event)
}

// RunSingle 执行单条命令并返回结果
func (e *StreamEngine) RunSingle(ctx context.Context, cmd string, defaultTimeout time.Duration) (*CommandResult, error) {
	results, err := e.Run(ctx, ModeSingle, defaultTimeout)
	if err != nil {
		return nil, err
	}
	if len(results) == 0 {
		return nil, fmt.Errorf("无命令结果")
	}
	return results[0], nil
}

// RunPlaybook 执行整个命令队列
func (e *StreamEngine) RunPlaybook(ctx context.Context, defaultTimeout time.Duration) ([]*CommandResult, error) {
	return e.Run(ctx, ModePlaybook, defaultTimeout)
}

// GetAdapter 获取适配器（用于调试和新架构访问）
func (e *StreamEngine) GetAdapter() *SessionAdapter {
	return e.adapter
}

// NormalizeOutput 规范化输出
// 用于测试中复用终端重放后的规范化输出。
func NormalizeOutput(chunk string, width int) string {
	replayer := terminal.NewReplayer(width)
	replayer.Process(chunk)

	lines := replayer.Lines()
	active := replayer.ActiveLine()

	result := strings.Join(lines, "\n")
	if active != "" {
		if result != "" {
			result += "\n"
		}
		result += active
	}

	return result
}
