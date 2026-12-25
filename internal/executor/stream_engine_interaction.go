package executor

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/metrics"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/report"
)

// handleReadTimeout 处理主循环中的读取超时事件，并在需要时触发用户挂起决策。
// 返回 shouldContinue=true 表示用户选择放行超时并继续等待读取。
func (e *StreamEngine) handleReadTimeout(ctx context.Context, currentTimeout time.Duration, timer *time.Timer) (bool, error) {
	logger.Debug("StreamEngine", "-", "读取超时，当前状态: %s", e.adapter.NewState())

	// 获取当前命令信息
	failedCmd := ""
	cmdIndex := -1
	if cmd := e.adapter.CurrentCommand(); cmd != nil {
		failedCmd = cmd.RawCommand
		cmdIndex = cmd.Index
	}

	// 发送超时事件
	if e.executor != nil && e.executor.EventBus != nil {
		e.executor.EventBus <- report.ExecutorEvent{
			IP:       e.executor.IP,
			Type:     report.EventDeviceError,
			Message:  "Timeout Error: No prompt received within timeout",
			TotalCmd: e.adapter.TotalCommands(),
			CmdIndex: cmdIndex + 1,
		}
	}

	// 调用挂起处理器等待用户决策
	if e.suspendHandler != nil {
		userAction := e.suspendHandler(ctx, e.deviceIP(), "Timeout Error: No prompt received within timeout", failedCmd)
		if ctx != nil && ctx.Err() != nil {
			e.adapter.MarkFailed("上下文取消")
			return false, ctx.Err()
		}
		switch userAction {
		case ActionAbort:
			fallthrough
		case ActionAbortTimeout:
			// 用户选择中止
			if e.executor != nil && e.executor.EventBus != nil {
				e.executor.EventBus <- report.ExecutorEvent{
					IP:       e.deviceIP(),
					Type:     report.EventDeviceAbort,
					Message:  "因超时被手动中止",
					TotalCmd: e.adapter.TotalCommands(),
				}
			}
			e.adapter.MarkFailed("读取超时，用户中止")
			return false, fmt.Errorf("设备 %s 的执行因超时被用户中止", e.deviceIP())

		case ActionContinue:
			// 防止 errorMode=skip 或连续超时导致无限 Reset 死循环占满并发槽位
			e.consecutiveTimeouts++
			isAutoSkip := e.executor != nil && strings.EqualFold(e.executor.errorMode, "skip")
			const maxManualTimeoutContinues = 3
			if isAutoSkip {
				logger.Warn("StreamEngine", e.deviceIP(), "errorMode=skip 遇到命令超时，避免死循环与串台，终止当前设备会话: cmd=%s", failedCmd)
				e.adapter.MarkFailed("读取超时（skip模式终止当前设备以防死循环）")
				return false, fmt.Errorf("设备 %s 执行命令 %q 超时（skip 模式终止会话以防死循环）", e.deviceIP(), failedCmd)
			}
			if e.consecutiveTimeouts > maxManualTimeoutContinues {
				logger.Warn("StreamEngine", e.deviceIP(), "连续超时续等超过上限(%d次)，自动中止当前设备会话: cmd=%s", maxManualTimeoutContinues, failedCmd)
				e.adapter.MarkFailed("连续读取超时超过上限，自动中止")
				return false, fmt.Errorf("设备 %s 连续读取超时超过 %d 次，自动中止", e.deviceIP(), maxManualTimeoutContinues)
			}
			// 用户选择继续
			if e.executor != nil && e.executor.EventBus != nil {
				e.executor.EventBus <- report.ExecutorEvent{
					IP:       e.deviceIP(),
					Type:     report.EventDeviceSkip,
					Message:  "放行超时并继续执行",
					TotalCmd: e.adapter.TotalCommands(),
				}
			}
			// 重置计时器继续执行
			timer.Reset(currentTimeout)
			logger.Debug("StreamEngine", "-", "用户选择放行超时，继续执行 (attempt=%d)", e.consecutiveTimeouts)
			return true, nil
		}
	}

	e.adapter.MarkFailed("读取超时")
	return false, fmt.Errorf("读取超时")
}

func (e *StreamEngine) restoreConfirmPolicy() {
	if e.savedConfirmPolicy != "" {
		e.adapter.SetConfirmPolicy(e.savedConfirmPolicy)
		e.savedConfirmPolicy = ""
	}
}

// handleRiskCommandGate 执行风险命令安全门禁校验（读取灰度模式：warn / enforce / off，默认 warn）。
// 返回值 proceeded=true 表示允许继续发送命令；proceeded=false 表示已拦截或降级推进，调用方直接返回 err。
func (e *StreamEngine) handleRiskCommandGate(
	ctx context.Context,
	act ActSendCommand,
	currentTimeout *time.Duration,
	defaultTimeout time.Duration,
	timer *time.Timer,
) (bool, error) {
	riskMode := "warn"
	if settings := config.GetGlobalSettings(); settings != nil && settings.RiskCommandMode != "" {
		riskMode = strings.ToLower(strings.TrimSpace(settings.RiskCommandMode))
	}

	if riskMode == "off" {
		e.restoreConfirmPolicy()
		return true, nil
	}

	vendor := ""
	deviceIP := e.deviceIP()
	if e.executor != nil {
		if e.executor.deviceProfile != nil {
			vendor = strings.TrimSpace(e.executor.deviceProfile.Vendor)
		}
		if vendor == "" {
			vendor = strings.TrimSpace(e.executor.vendor)
		}
	}

	// 0. 检查是否命中动态紧急放行凭证
	if isBypassed, bypassInfo := GetGlobalRiskValidator().CheckBypass(e.runID(), deviceIP, act.Command); isBypassed {
		e.restoreConfirmPolicy()
		logger.Info("StreamEngine", "-", "[紧急放行生效] 命令 %q 命中放行凭据 (操作人: %s, 理由: %s)",
			act.Command, bypassInfo.Operator, bypassInfo.Reason)
		RecordRiskLog(models.RiskCommandLog{
			RunID:    e.runID(),
			DeviceIP: deviceIP,
			Command:  act.Command,
			RuleID:   0,
			Action:   models.RiskLogActionBypassed,
			Operator: bypassInfo.Operator,
			Reason:   "紧急放行生效: " + bypassInfo.Reason,
		})
		return true, nil
	}

	// 1. 检查是否命中信任清单
	if isTrusted, trustEntry := GetGlobalRiskValidator().CheckTrust(act.Command); isTrusted {
		e.restoreConfirmPolicy()
		logger.Info("StreamEngine", "-", "[信任清单放行] 命令 %q 命中信任规则 [%s]", act.Command, trustEntry.Pattern)
		RecordRiskLog(models.RiskCommandLog{
			RunID:    e.runID(),
			DeviceIP: deviceIP,
			Command:  act.Command,
			RuleID:   trustEntry.ID,
			Action:   models.RiskLogActionBypassed,
			Operator: trustEntry.UserID,
			Reason:   "命中信任清单: " + trustEntry.Reason,
		})
		return true, nil
	}

	riskRule, riskAction := GetGlobalRiskValidator().Validate(act.Command, vendor)
	if riskRule == nil {
		// 未命中风险规则，恢复原本的会话交互确认策略
		e.restoreConfirmPolicy()
		return true, nil
	}

	metrics.Default.LabelInc(e.runID(), "risk.hit", string(riskAction))
	// 安全收敛：命中任何风险规则，临时强制将交互确认策略收紧为 ask_user，杜绝 auto_yes 自动放行
	if e.savedConfirmPolicy == "" {
		e.savedConfirmPolicy = e.adapter.ConfirmPolicy()
	}
	e.adapter.SetConfirmPolicy("ask_user")

	actionStr := models.ToRiskLogAction(riskAction)
	if riskMode == "warn" {
		actionStr = models.RiskLogActionWarned
	}
	RecordRiskLog(models.RiskCommandLog{
		RunID:    e.runID(),
		DeviceIP: deviceIP,
		Command:  act.Command,
		RuleID:   riskRule.ID,
		Action:   actionStr,
		Operator: "system",
		Reason:   riskRule.Reason,
	})

	if riskMode == "warn" {
		// 灰度放行模式：仅审计记录 Warn 日志，不阻断生产命令
		logger.Warn("StreamEngine", "-", "[高危灰度放行] 命令 %q 命中规则 [%s: %s], 原始策略: %s",
			act.Command, riskRule.Pattern, riskRule.Reason, riskAction)
		return true, nil
	}

	if riskMode == "enforce" {
		// 严格生效模式
		switch riskAction {
		case models.RiskActionBlock:
			errMsg := fmt.Sprintf("风险命令阻断: 命令 %q 命中高危规则 [%s: %s]", act.Command, riskRule.Pattern, riskRule.Reason)
			logger.Error("StreamEngine", "-", "%s", errMsg)
			if e.executor != nil && e.executor.EventBus != nil {
				e.executor.EventBus <- report.ExecutorEvent{
					IP:       e.deviceIP(),
					Type:     report.EventDeviceError,
					Message:  errMsg,
					CmdIndex: act.Index + 1,
					TotalCmd: e.adapter.TotalCommands(),
				}
			}
			return false, e.handleRiskRejected(ctx, act, errMsg, currentTimeout, defaultTimeout, timer)

		case models.RiskActionConfirm:
			logger.Warn("StreamEngine", "-", "风险命令挂起审批: 命令 %q 命中规则 [%s: %s]", act.Command, riskRule.Pattern, riskRule.Reason)
			if e.suspendHandler != nil {
				userAction := e.suspendHandler(ctx, e.deviceIP(), "高危命令人工审批: "+riskRule.Reason, act.Command)
				if ctx != nil && ctx.Err() != nil {
					return false, ctx.Err()
				}
				if userAction != ActionContinue {
					errMsg := fmt.Sprintf("风险命令被用户拒绝或取消: %q", act.Command)
					logger.Warn("StreamEngine", "-", "%s", errMsg)
					return false, e.handleRiskRejected(ctx, act, errMsg, currentTimeout, defaultTimeout, timer)
				}
				logger.Info("StreamEngine", "-", "工程师确认执行高危命令: %q", act.Command)
				if timer != nil && currentTimeout != nil && *currentTimeout > 0 {
					if !timer.Stop() {
						select {
						case <-timer.C:
						default:
						}
					}
					timer.Reset(*currentTimeout)
				}
			} else {
				errMsg := fmt.Sprintf("无挂起处理器，高危命令被默认阻断: %q", act.Command)
				logger.Warn("StreamEngine", "-", "%s", errMsg)
				return false, e.handleRiskRejected(ctx, act, errMsg, currentTimeout, defaultTimeout, timer)
			}

		case models.RiskActionWarn:
			logger.Warn("StreamEngine", "-", "[高危警告] 命令 %q 命中风险规则: %s", act.Command, riskRule.Reason)
		}
	}

	return true, nil
}

// handleRiskRejected 处理风险命令被阻断或拒绝后的单命令降级或会话中止。
func (e *StreamEngine) handleRiskRejected(
	ctx context.Context,
	act ActSendCommand,
	errMsg string,
	currentTimeout *time.Duration,
	defaultTimeout time.Duration,
	timer *time.Timer,
) error {
	// 阻断降级为单命令失败，遵循 ContinueOnCmdError 不终止整机 Run
	if e.adapter.newContext.ContinueOnCmdError {
		e.adapter.newContext.FailCurrentCommand(errMsg)
		e.emitExecutionEvent(ExecutionEvent{
			Type:         EventError,
			Kind:         RecordCommandFailed,
			Command:      act.Command,
			Index:        act.Index,
			ErrorMessage: errMsg,
			Timestamp:    time.Now(),
		})
		// 调度推进下一条命令
		followups := e.adapter.reducer.trySendCommand()
		return e.executeBatch(ctx, NewTransitionBatch(followups...), currentTimeout, defaultTimeout, timer)
	}
	e.adapter.MarkFailed(errMsg)
	return fmt.Errorf("%s", errMsg)
}

func (e *StreamEngine) handleRequestConfirmDecision(ctx context.Context, act ActRequestConfirmDecision, currentTimeout *time.Duration, timer *time.Timer) error {
	metrics.Default.LabelInc(e.runID(), "confirm.triggered", "ask_user")
	if e.suspendHandler != nil {
		logger.Info("StreamEngine", "-", "触发交互确认挂起: prompt=%s, cmd=%s", act.Prompt, act.Command)
		userAction := e.suspendHandler(ctx, e.deviceIP(), "需要确认: "+act.Prompt, act.Command)
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		if userAction == ActionContinue {
			logger.Info("StreamEngine", "-", "用户确认放行并发送 Y: %s", act.Prompt)
			if err := e.conn.SendRawBytes([]byte("Y\n")); err != nil {
				return fmt.Errorf("发送确认应答失败: %w", err)
			}
			e.adapter.reducer.state = NewStateRunning
			e.adapter.newState = NewStateRunning
			if timer != nil && currentTimeout != nil && *currentTimeout > 0 {
				if !timer.Stop() {
					select {
					case <-timer.C:
					default:
					}
				}
				timer.Reset(*currentTimeout)
			}
			if e.executor != nil {
				_ = e.executor.flushDetailLog()
			}
			return nil
		}
		logger.Warn("StreamEngine", "-", "用户取消或拒绝确认: %s", act.Prompt)
		_ = e.conn.SendRawBytes([]byte("N\n"))
		e.adapter.MarkFailed("用户拒绝确认")
		return fmt.Errorf("设备 %s 的确认提示被用户取消", e.deviceIP())
	}

	logger.Warn("StreamEngine", "-", "遇到确认提示但无挂起处理器，默认回复 N: %s", act.Prompt)
	_ = e.conn.SendRawBytes([]byte("N\n"))
	return fmt.Errorf("设备 %s 遇到确认提示但无挂起处理器: %s", e.deviceIP(), act.Prompt)
}

func (e *StreamEngine) handleRequestSuspendDecision(
	ctx context.Context,
	act ActRequestSuspendDecision,
	currentTimeout *time.Duration,
	defaultTimeout time.Duration,
	timer *time.Timer,
) error {
	// 处理错误 - 调用 SuspendHandler 等待用户决策
	if act.ErrorContext == nil {
		logger.Warn("StreamEngine", "-", "ActRequestSuspendDecision 但无错误上下文")
		return nil
	}

	// 发送错误事件
	if e.executor != nil && e.executor.EventBus != nil {
		e.executor.EventBus <- report.ExecutorEvent{
			IP:       e.deviceIP(),
			Type:     report.EventDeviceError,
			Message:  "执行错误: " + act.ErrorContext.Line,
			TotalCmd: e.adapter.TotalCommands(),
		}
	}

	// 调用挂起处理器等待用户决策
	if e.suspendHandler != nil {
		userAction := e.suspendHandler(ctx, e.deviceIP(), act.ErrorContext.Line, act.ErrorContext.Cmd)
		if ctx != nil && ctx.Err() != nil {
			return ctx.Err()
		}
		switch userAction {
		case ActionAbort:
			// 用户选择中止
			if e.executor != nil && e.executor.EventBus != nil {
				e.executor.EventBus <- report.ExecutorEvent{
					IP:       e.deviceIP(),
					Type:     report.EventDeviceAbort,
					Message:  "执行异常被手动中止",
					TotalCmd: e.adapter.TotalCommands(),
				}
			}
			followups := e.adapter.ResolveErrorBatch(false)
			if err := e.executeBatch(ctx, followups, currentTimeout, defaultTimeout, timer); err != nil {
				return err
			}
			return fmt.Errorf("设备 %s 的执行被用户手动中止", e.deviceIP())

		case ActionAbortTimeout:
			if e.executor != nil && e.executor.EventBus != nil {
				e.executor.EventBus <- report.ExecutorEvent{
					IP:       e.deviceIP(),
					Type:     report.EventDeviceAbort,
					Message:  "执行异常挂起超时，自动中止",
					TotalCmd: e.adapter.TotalCommands(),
				}
			}
			followups := e.adapter.ReduceEventBatch(EvSuspendTimeout{
				CommandIndex: act.ErrorContext.CmdIndex,
				Reason:       "5分钟超时",
			})
			if err := e.executeBatch(ctx, followups, currentTimeout, defaultTimeout, timer); err != nil {
				return err
			}
			return fmt.Errorf("设备 %s 的执行因挂起超时被自动中止", e.deviceIP())

		case ActionContinue:
			// 用户选择继续
			if e.executor != nil && e.executor.EventBus != nil {
				e.executor.EventBus <- report.ExecutorEvent{
					IP:       e.deviceIP(),
					Type:     report.EventDeviceSkip,
					Message:  "放行异常并继续执行",
					TotalCmd: e.adapter.TotalCommands(),
				}
			}
			followups := e.adapter.ResolveErrorBatch(true)
			if err := e.executeBatch(ctx, followups, currentTimeout, defaultTimeout, timer); err != nil {
				return err
			}
			logger.Debug("StreamEngine", "-", "用户选择放行错误，继续执行")
		}
		return nil
	}

	// 没有挂起处理器，默认中止
	followups := e.adapter.ResolveErrorBatch(false)
	if err := e.executeBatch(ctx, followups, currentTimeout, defaultTimeout, timer); err != nil {
		return err
	}
	return fmt.Errorf("设备 %s 执行错误: %s", e.deviceIP(), act.ErrorContext.Line)
}
