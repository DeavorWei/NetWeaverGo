package executor

import (
	"context"
	"fmt"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/metrics"
	"github.com/NetWeaverGo/core/internal/report"
)

// executeSessionEffect 执行批次中的副作用。
func (e *StreamEngine) executeSessionEffect(ctx context.Context, effect SessionEffect, currentTimeout *time.Duration, defaultTimeout time.Duration, timer *time.Timer) error {
	if effect == nil {
		return nil
	}
	logger.Verbose("StreamEngine", "-", "执行副作用: type=%s", effect.EffectType())
	switch act := effect.(type) {
	case ActSendCommand:
		return e.handleSendCommand(ctx, act, currentTimeout, defaultTimeout, timer)

	case ActSendPagerContinue:
		return e.handlePagerContinue(act)

	case ActAnswerConfirm:
		return e.handleAnswerConfirm(act)

	case ActRequestConfirmDecision:
		return e.handleRequestConfirmDecision(ctx, act, currentTimeout, timer)

	case ActSendWarmup:
		return e.handleSendWarmup()

	case ActRequestSuspendDecision:
		return e.handleRequestSuspendDecision(ctx, act, currentTimeout, defaultTimeout, timer)

	case ActAbortSession:
		// 中止任务
		return fmt.Errorf("任务被中止: %s", act.Reason)

	case ActResetReadTimeout:
		e.handleResetReadTimeout(act, currentTimeout, defaultTimeout, timer)

	case ActFlushDetailLog:
		if e.executor != nil {
			_ = e.executor.flushDetailLog()
		}

	case ActEmitCommandStart:
		e.handleEmitCommandStart(act)

	case ActEmitCommandDone:
		e.handleEmitCommandDone(act)

	case ActEmitDeviceError:
		e.handleEmitDeviceError(act)
	}

	return nil
}

func (e *StreamEngine) handleSendCommand(ctx context.Context, act ActSendCommand, currentTimeout *time.Duration, defaultTimeout time.Duration, timer *time.Timer) error {
	proceeded, err := e.handleRiskCommandGate(ctx, act, currentTimeout, defaultTimeout, timer)
	if !proceeded {
		return err
	}

	e.consecutiveTimeouts = 0
	isReadOnly := IsReadOnlyCommand(act.Command)

	// 命令缓存读路径检查（仅允许只读查询命令命中缓存）
	useCache := false
	if settings := config.GetGlobalSettings(); settings != nil && settings.CommandCacheEnabled {
		useCache = true
	}
	if useCache && e.executor != nil && e.executor.commandCache != nil {
		if !isReadOnly {
			// 下发非只读命令（配置/视图切换/保存）前清空缓存，防止后续查询读取过期回显
			e.executor.commandCache.Clear()
		} else {
			cacheKey := e.currentCacheKey(act.Command)
			if cachedResult, found := e.executor.commandCache.Get(cacheKey); found && cachedResult != nil {
				logger.Info("StreamEngine", "-", ">>> [命中文档/命令缓存]: %s (复用回显跳过物理下发)", act.Command)
				// 写入详细日志标记
				if e.executor != nil {
					_ = e.executor.writeDetailCommand(act.Command + " (cached)")
					if len(cachedResult.NormalizedLines) > 0 && e.executor.logSession != nil {
						_ = e.executor.logSession.Detail.WriteNormalizedLines(cachedResult.NormalizedLines)
					}
				}
				// 填充当前命令上下文
				if current := e.adapter.newContext.Current; current != nil {
					current.RawBuffer = []byte(cachedResult.RawText)
					current.NormalizedLines = cachedResult.NormalizedLines
					current.Truncated = cachedResult.Truncated
					current.Cached = true
					current.PromptMatched = true
					current.MarkCompleted()
				}
				// 广播事件
				e.emitExecutionEvent(ExecutionEvent{
					Type:      EventCmdStart,
					Kind:      RecordCommandDispatched,
					Command:   act.Command,
					Index:     act.Index,
					Timestamp: time.Now(),
				})
				// 注入完成事件推进状态机完成并调度下一条
				batch := e.adapter.ReduceEventBatch(EvCommandPromptSeen{Prompt: "cache-hit"})
				return e.executeBatch(ctx, batch, currentTimeout, defaultTimeout, timer)
			}
			// 缓存开启但未命中（不重复统计未启用缓存的场景）
			metrics.Default.Inc(e.runID(), "cache.miss", 1)
		}
	}

	// 发送命令
	logger.Info("StreamEngine", "-", ">>> [发送命令]: %s", act.Command)

	if _, err := e.conn.SendCommand(act.Command); err != nil {
		return fmt.Errorf("发送命令失败: %w", err)
	}

	// 写入命令日志
	if e.executor != nil {
		if err := e.executor.writeDetailCommand(act.Command); err != nil {
			logger.Warn("StreamEngine", "-", "写入命令日志失败: %v", err)
		}
	}

	e.emitExecutionEvent(ExecutionEvent{
		Type:      EventCmdStart,
		Kind:      RecordCommandDispatched,
		Command:   act.Command,
		Index:     act.Index,
		Timestamp: time.Now(),
	})

	// 设置超时（三级优先级：内联 > 画像 > 默认）
	cmdTimeout := defaultTimeout
	cmd := e.adapter.CurrentCommand()
	if cmd != nil && cmd.CustomTimeout > 0 {
		cmdTimeout = cmd.CustomTimeout
	} else if cmd != nil && e.executor != nil && e.executor.deviceProfile != nil {
		cmdKey := e.adapter.GetCommandKey(cmd.Index)
		for _, spec := range e.executor.deviceProfile.Commands {
			if spec.TimeoutSec > 0 && (spec.Command == cmd.Command || (cmdKey != "" && spec.CommandKey == cmdKey)) {
				cmdTimeout = time.Duration(spec.TimeoutSec) * time.Second
				break
			}
		}
	}
	*currentTimeout = cmdTimeout

	// 重置计时器
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
	timer.Reset(*currentTimeout)

	// 发送事件
	if e.executor != nil && e.executor.EventBus != nil {
		cmd := e.adapter.CurrentCommand()
		if cmd != nil {
			e.executor.EventBus <- report.ExecutorEvent{
				IP:       e.executor.IP,
				Type:     report.EventDeviceCmd,
				Message:  cmd.RawCommand,
				CmdIndex: cmd.Index + 1,
				TotalCmd: e.adapter.TotalCommands(),
			}
		}
	}

	return nil
}

func (e *StreamEngine) handlePagerContinue(act ActSendPagerContinue) error {
	// 发送续页字节（优先动作指定，次之画像配置，默认空格）
	logger.Debug("StreamEngine", "-", "[自动翻页] 发送续页字节继续...")
	continueBytes := []byte(" ")
	if len(act.ContinueBytes) > 0 {
		continueBytes = act.ContinueBytes
	} else if e.executor != nil && e.executor.deviceProfile != nil && len(e.executor.deviceProfile.Pager.ContinueBytes) > 0 {
		continueBytes = e.executor.deviceProfile.Pager.ContinueBytes
	}
	if err := e.conn.SendRawBytes(continueBytes); err != nil {
		return fmt.Errorf("发送翻页字节失败: %w", err)
	}

	// 刷新详细日志
	if e.executor != nil {
		_ = e.executor.flushDetailLog()
	}
	return nil
}

func (e *StreamEngine) handleAnswerConfirm(act ActAnswerConfirm) error {
	metrics.Default.LabelInc(e.runID(), "confirm.triggered", "auto")
	logger.Info("StreamEngine", "-", ">>> [应答确认提示]: %q", string(act.AnswerBytes))
	if err := e.conn.SendRawBytes(act.AnswerBytes); err != nil {
		return fmt.Errorf("发送确认应答失败: %w", err)
	}
	if e.executor != nil {
		_ = e.executor.flushDetailLog()
	}
	return nil
}

func (e *StreamEngine) handleSendWarmup() error {
	// 发送预热空行
	logger.Debug("StreamEngine", "-", "发送预热空行...")
	if _, err := e.conn.SendCommand(""); err != nil {
		return fmt.Errorf("发送预热空行失败: %w", err)
	}

	// 刷新详细日志
	if e.executor != nil {
		_ = e.executor.flushDetailLog()
	}
	return nil
}

func (e *StreamEngine) handleResetReadTimeout(act ActResetReadTimeout, currentTimeout *time.Duration, defaultTimeout time.Duration, timer *time.Timer) {
	if act.Timeout > 0 {
		*currentTimeout = act.Timeout
	} else {
		*currentTimeout = defaultTimeout
	}
	if !timer.Stop() {
		select {
		case <-timer.C:
		default:
		}
	}
	timer.Reset(*currentTimeout)
}

func (e *StreamEngine) handleEmitCommandStart(act ActEmitCommandStart) {
	if e.executor != nil && e.executor.EventBus != nil {
		e.executor.EventBus <- report.ExecutorEvent{
			IP:       e.executor.IP,
			Type:     report.EventDeviceCmd,
			Message:  act.Command,
			CmdIndex: act.Index + 1,
			TotalCmd: e.adapter.TotalCommands(),
		}
	}
}

func (e *StreamEngine) handleEmitCommandDone(act ActEmitCommandDone) {
	if e.executor != nil && e.executor.EventBus != nil {
		eventType := report.EventDeviceCmd
		message := fmt.Sprintf("命令完成 (耗时: %v)", act.Duration)
		if !act.Success {
			eventType = report.EventDeviceError
			message = fmt.Sprintf("命令执行失败 (耗时: %v)", act.Duration)
		}
		e.executor.EventBus <- report.ExecutorEvent{
			IP:       e.executor.IP,
			Type:     eventType,
			Message:  message,
			CmdIndex: act.Index + 1,
			TotalCmd: e.adapter.TotalCommands(),
		}
	}

	evtType := EventCmdComplete
	evtKind := RecordCommandCompleted
	if !act.Success {
		evtType = EventError
		evtKind = RecordCommandFailed
	}
	e.emitExecutionEvent(ExecutionEvent{
		Type:         evtType,
		Kind:         evtKind,
		Command:      act.Command,
		Index:        act.Index,
		Duration:     act.Duration,
		ErrorMessage: act.ErrorMessage,
		Timestamp:    time.Now(),
	})

	// 若开启命令缓存、为只读查询命令且执行成功，写入缓存以供后续复用
	cacheEnabled := false
	if settings := config.GetGlobalSettings(); settings != nil && settings.CommandCacheEnabled {
		cacheEnabled = true
	}
	if cacheEnabled && act.Success && IsReadOnlyCommand(act.Command) && e.executor != nil && e.executor.commandCache != nil {
		results := e.adapter.Results()
		if len(results) > 0 {
			lastResult := results[len(results)-1]
			if lastResult != nil && lastResult.Command == act.Command && !lastResult.Cached {
				if lastResult.Truncated {
					metrics.Default.Inc(e.runID(), "echo.truncated", 1)
				}
				e.executor.commandCache.Put(e.currentCacheKey(act.Command), lastResult)
				logger.Debug("StreamEngine", "-", "已将命令结果写入缓存: %s (size=%d)", act.Command, lastResult.RawSize)
			}
		}
	}
}

func (e *StreamEngine) handleEmitDeviceError(act ActEmitDeviceError) {
	if e.executor != nil && e.executor.EventBus != nil {
		e.executor.EventBus <- report.ExecutorEvent{
			IP:       e.executor.IP,
			Type:     report.EventDeviceError,
			Message:  act.Message,
			TotalCmd: e.adapter.TotalCommands(),
		}
	}
}
