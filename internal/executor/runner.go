package executor

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/matcher"
	"github.com/NetWeaverGo/core/internal/metrics"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/report"
)

// Runner orchestrates linear lockstep execution of an ExecutionPlan over a CLIChannel.
// There is no global event reducer or state machine — execution is a straightforward,
// auditable sequential loop with explicit risk, view-shift, cache, and taint guards.
type Runner struct {
	executor        *DeviceExecutor
	channel         *CLIChannel
	decisionHandler DecisionHandler
	confirmPolicy   string
	validateModel   string
	eventCallback   func(ExecutionEvent)
	sessionSeq       uint64
	totalBizCmds     int
	riskOffLogged    bool
}

// RunnerConfig configures a linear plan Runner.
type RunnerConfig struct {
	Executor        *DeviceExecutor
	Channel         *CLIChannel
	DecisionHandler DecisionHandler
	ConfirmPolicy   string
	ValidateModel   string
	EventCallback   func(ExecutionEvent)
}

// NewRunner constructs a linear Runner.
func NewRunner(cfg RunnerConfig) *Runner {
	policy := strings.TrimSpace(cfg.ConfirmPolicy)
	if policy == "" {
		policy = "ask_user"
	}
	return &Runner{
		executor:        cfg.Executor,
		channel:         cfg.Channel,
		decisionHandler: cfg.DecisionHandler,
		confirmPolicy:   policy,
		validateModel:   cfg.ValidateModel,
		eventCallback:   cfg.EventCallback,
	}
}

func (r *Runner) runID() string {
	if r.executor == nil {
		return ""
	}
	return r.executor.runID
}

func (r *Runner) deviceIP() string {
	if r.executor == nil {
		return ""
	}
	return r.executor.IP
}

func (r *Runner) vendor() string {
	if r.executor == nil {
		return ""
	}
	if r.executor.deviceProfile != nil && strings.TrimSpace(r.executor.deviceProfile.Vendor) != "" {
		return strings.TrimSpace(r.executor.deviceProfile.Vendor)
	}
	return strings.TrimSpace(r.executor.vendor)
}

func (r *Runner) currentCacheKey(command string) string {
	view := matcher.ViewUnknown
	if r.channel != nil {
		view = r.channel.CurrentView()
	}
	return string(view) + "|" + command
}

func (r *Runner) emitExecutionEvent(ev ExecutionEvent) {
	if r.eventCallback == nil {
		return
	}
	r.sessionSeq++
	ev.SessionSeq = r.sessionSeq
	if ev.TotalCommands == 0 {
		ev.TotalCommands = r.totalBizCmds
	}
	if ev.Error != nil && strings.TrimSpace(ev.ErrorMessage) == "" {
		ev.ErrorMessage = ev.Error.Error()
	}
	if ev.Timestamp.IsZero() {
		ev.Timestamp = time.Now()
	}
	r.eventCallback(ev)
}

func (r *Runner) emitBusEvent(eventType report.EventType, msg string, cmdIndex, totalCmd int) {
	if r.executor == nil || r.executor.EventBus == nil {
		return
	}
	r.executor.EventBus <- report.ExecutorEvent{
		IP:       r.executor.IP,
		Type:     eventType,
		Message:  msg,
		CmdIndex: cmdIndex,
		TotalCmd: totalCmd,
	}
}

// RunInitCommands executes pre-commands, disable-pager commands, and extra init commands
// after the channel has been opened. Pre-commands abort on failure; disable-pager commands
// warn and continue so pagination fallback remains active.
func (r *Runner) RunInitCommands(ctx context.Context, preCmds, disablePagerCmds, extraCmds []PlannedCommand, defaultTimeout time.Duration) (time.Duration, error) {
	var initDuration time.Duration
	type initGroup struct {
		cmds         []PlannedCommand
		abortOnError bool
		label        string
	}
	groups := []initGroup{
		{cmds: preCmds, abortOnError: true, label: "pre_command"},
		{cmds: disablePagerCmds, abortOnError: false, label: "disable_pager"},
		{cmds: extraCmds, abortOnError: false, label: "extra_init"},
	}

	logger.Debug("Runner", r.deviceIP(), "开始执行初始化命令: pre=%d disablePager=%d extra=%d defaultTimeout=%v",
		len(preCmds), len(disablePagerCmds), len(extraCmds), defaultTimeout)
	for _, g := range groups {
		for _, planned := range g.cmds {
			if ctx.Err() != nil {
				logger.Warn("Runner", r.deviceIP(), "初始化命令执行被取消: group=%s elapsed=%v err=%v", g.label, initDuration, ctx.Err())
				return initDuration, ctx.Err()
			}
			timeout := planned.Timeout
			if timeout <= 0 {
				timeout = defaultTimeout
			}
			if timeout <= 0 {
				timeout = 30 * time.Second
			}

			ex, err := r.channel.SendCommand(ctx, planned.Command, SendOptions{
				Index:          -1,
				TotalTimeout:   timeout,
				ConfirmPolicy:  r.confirmPolicy,
				ValidateModel:  r.validateModel,
				ConfirmHandler: r.makeConfirmHandler(-1, planned.Command),
			})
			if ex != nil && ex.Result != nil {
				initDuration += ex.Result.Duration
			}
			safeCmd := sanitizeCmdForLog(r.vendor(), planned.Command)
			if err != nil {
				logger.Error("Runner", r.deviceIP(), "初始化命令执行异常: group=%s cmd=%q err=%v", g.label, safeCmd, err)
				return initDuration, fmt.Errorf("初始化命令(%s) %q 执行失败: %w", g.label, planned.Command, err)
			}
			if ex != nil && ex.Result != nil && !ex.Result.Success {
				if g.abortOnError {
					logger.Error("Runner", r.deviceIP(), "前置初始化命令失败中止: group=%s cmd=%q err=%s",
						g.label, safeCmd, sanitizeCmdForLog(r.vendor(), ex.Result.ErrorMessage))
					return initDuration, fmt.Errorf("%w: 初始化命令(%s) %q 失败: %s",
						ErrDeviceCommandFailed, g.label, planned.Command, ex.Result.ErrorMessage)
				}
				logger.Warn("Runner", r.deviceIP(), "初始化命令(%s) %q 未成功（已忽略并保留自动翻页兜底）: %s",
					g.label, safeCmd, sanitizeCmdForLog(r.vendor(), ex.Result.ErrorMessage))
			}
		}
	}
	logger.Info("Runner", r.deviceIP(), "初始化命令执行完成: pre=%d disablePager=%d extra=%d initDuration=%v",
		len(preCmds), len(disablePagerCmds), len(extraCmds), initDuration)
	return initDuration, nil
}

// RunPlan executes the business commands linearly.
func (r *Runner) RunPlan(ctx context.Context, plan ExecutionPlan) ([]*CommandResult, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	r.totalBizCmds = len(plan.Commands)
	r.riskOffLogged = false
	results := make([]*CommandResult, 0, len(plan.Commands))

	if len(plan.Commands) == 0 {
		return results, nil
	}

	for i, planned := range plan.Commands {
		if ctx.Err() != nil {
			logger.Warn("Runner", r.deviceIP(), "执行计划被上下文取消: completed=%d/%d err=%v", i, len(plan.Commands), ctx.Err())
			return results, ctx.Err()
		}
		if !r.channel.IsHealthy() {
			reason := r.channel.TaintReason()
			if reason == "" {
				reason = "channel_unhealthy"
			}
			logger.Error("Runner", r.deviceIP(), "通道不健康中止执行计划: completed=%d/%d reason=%s", i, len(plan.Commands), reason)
			return results, fmt.Errorf("%w: %s", ErrSessionTainted, reason)
		}

		cmdText, inlineTimeout := parseInlineCommand(planned.Command)
		safeCmd := sanitizeCmdForLog(r.vendor(), cmdText)
		effectiveContinue := plan.ContinueOnCmdError && !planned.StopOnError

		// 1. Risk Command Gate (bypass / trust / warn / enforce).
		// Returns tightened per-command confirmPolicy without mutating session state.
		proceeded, effectiveConfirmPolicy, riskErr := r.checkRiskGate(ctx, i, cmdText)
		if !proceeded {
			errMsg := riskErr.Error()
			res := &CommandResult{
				DeviceIP:     r.deviceIP(),
				Index:        i,
				CommandKey:   planned.Key,
				Command:      cmdText,
				Success:      false,
				Outcome:      OutcomeBlocked,
				ErrorMessage: errMsg,
				StartedAt:    time.Now(),
				CompletedAt:  time.Now(),
			}
			results = append(results, res)
			r.emitExecutionEvent(ExecutionEvent{
				Type:         EventError,
				Kind:         RecordCommandFailed,
				Command:      cmdText,
				Key:          planned.Key,
				Index:        i,
				ErrorMessage: errMsg,
			})
			r.emitBusEvent(report.EventDeviceError, errMsg, i+1, len(plan.Commands))
			if effectiveContinue && !errors.Is(riskErr, context.Canceled) {
				continue
			}
			return results, riskErr
		}

		// 2. View-Aware Read-Only Command Cache.
		isReadOnly := IsReadOnlyCommand(cmdText)
		cacheEnabled := r.isCacheEnabled()
		if cacheEnabled && r.executor != nil && r.executor.commandCache != nil {
			if !isReadOnly {
				if r.executor.commandCache.Len() > 0 {
					logger.Debug("Runner", r.deviceIP(), "写命令触发缓存清空: idx=%d cmd=%q cleared=%d", i, safeCmd, r.executor.commandCache.Len())
				}
				r.executor.commandCache.Clear()
			} else {
				cacheKey := r.currentCacheKey(cmdText)
				if cached, found := r.executor.commandCache.Get(cacheKey); found && cached != nil {
					logger.Debug("Runner", r.deviceIP(), "命中命令缓存: idx=%d cmd=%q (复用回显跳过物理下发)", i, safeCmd)
					r.writeDetailCommand(cmdText + " (cached)")
					if len(cached.NormalizedLines) > 0 {
						r.writeDetailNormalizedLines(cached.NormalizedLines)
					}
					now := time.Now()
					res := &CommandResult{
						DeviceIP:        r.deviceIP(),
						Index:           i,
						CommandKey:      planned.Key,
						Command:         cmdText,
						RawText:         cached.RawText,
						RawSize:         cached.RawSize,
						Truncated:       cached.Truncated,
						Cached:          true,
						NormalizedText:  cached.NormalizedText,
						NormalizedSize:  cached.NormalizedSize,
						NormalizedLines: append([]string(nil), cached.NormalizedLines...),
						PromptMatched:   true,
						EchoConsumed:    cached.EchoConsumed,
						EchoAligned:     cached.EchoAligned,
						StartedAt:       now,
						CompletedAt:     now,
						Success:         true,
						Outcome:         OutcomeApplied,
					}
					results = append(results, res)
					r.emitExecutionEvent(ExecutionEvent{
						Type:    EventCmdStart,
						Kind:    RecordCommandDispatched,
						Command: cmdText,
						Key:     planned.Key,
						Index:   i,
					})
					r.emitExecutionEvent(ExecutionEvent{
						Type:    EventCmdComplete,
						Kind:    RecordCommandCompleted,
						Command: cmdText,
						Key:     planned.Key,
						Index:   i,
					})
					continue
				}
				logger.Debug("Runner", r.deviceIP(), "命令缓存未命中: idx=%d cmd=%q", i, safeCmd)
				metrics.Default.Inc(r.runID(), "cache.miss", 1)
			}
		}

		// 3. 4-tier timeout resolution: inline > explicit command > device profile > plan default (30s).
		timeout := r.resolveCommandTimeout(planned, cmdText, inlineTimeout, plan.DefaultTimeout)

		// 4. Dispatch notifications & detail log.
		r.writeDetailCommand(cmdText)
		r.emitExecutionEvent(ExecutionEvent{
			Type:    EventCmdStart,
			Kind:    RecordCommandDispatched,
			Command: cmdText,
			Key:     planned.Key,
			Index:   i,
		})
		r.emitBusEvent(report.EventDeviceCmd, planned.Command, i+1, len(plan.Commands))

		// 5. Execute single command in strict half-duplex lockstep.
		ex, err := r.channel.SendCommand(ctx, planned.Command, SendOptions{
			Index:          i,
			TotalTimeout:   timeout,
			ConfirmPolicy:  effectiveConfirmPolicy,
			ConfirmHandler: r.makeConfirmHandler(i, cmdText),
			ValidateModel:  r.validateModel,
		})

		var res *CommandResult
		if ex != nil && ex.Result != nil {
			res = ex.Result
		} else {
			now := time.Now()
			res = &CommandResult{
				Index:       i,
				Command:     cmdText,
				StartedAt:   now,
				CompletedAt: now,
				Success:     false,
				Outcome:     OutcomeUncertain,
			}
			if err != nil {
				res.ErrorMessage = err.Error()
			}
		}
		res.DeviceIP = r.deviceIP()
		res.CommandKey = planned.Key
		results = append(results, res)

		// Always emit command completion/failure record even on timeout/cancel/transport error.
		if res.Success && err == nil {
			r.emitBusEvent(report.EventDeviceCmd, fmt.Sprintf("命令完成 (耗时: %v)", res.Duration), i+1, len(plan.Commands))
			r.emitExecutionEvent(ExecutionEvent{
				Type:     EventCmdComplete,
				Kind:     RecordCommandCompleted,
				Command:  cmdText,
				Key:      planned.Key,
				Index:    i,
				Duration: res.Duration,
			})
		} else {
			errMsg := res.ErrorMessage
			if errMsg == "" && err != nil {
				errMsg = err.Error()
			}
			r.emitBusEvent(report.EventDeviceError, fmt.Sprintf("命令执行失败: %s", errMsg), i+1, len(plan.Commands))
			r.emitExecutionEvent(ExecutionEvent{
				Type:         EventError,
				Kind:         RecordCommandFailed,
				Command:      cmdText,
				Key:          planned.Key,
				Index:        i,
				Duration:     res.Duration,
				Error:        err,
				ErrorMessage: errMsg,
			})
		}

		// 6. Handle transport/timeout/cancel/limit/confirm/hygiene errors.
		// 安全铁律（L-08 语义澄清）：命令超时瞬间 CLIChannel 已被 markTaintedLocked 永久熔断，
		// 此处调用 decisionHandler(DecisionTimeout) 仅用于超时审计与告警通知；
		// 生产处理器 BuildDefaultDecisionHandler 与 AdaptLegacySuspendHandler 均强制返回 ActionAbort 且绝不挂起，
		// 返回值必须被忽略以防任何自定义处理器违反 tainted 通道安全不变量继续向错乱会话下发后续命令。
		if err != nil {
			if errors.Is(err, ErrCommandTotalTimeout) || errors.Is(err, ErrCommandIdleTimeout) {
				if r.decisionHandler != nil {
					_ = r.decisionHandler(ctx, DecisionRequest{
						Kind:        DecisionTimeout,
						DeviceIP:    r.deviceIP(),
						Command:     cmdText,
						CmdIndex:    i,
						Detail:      err.Error(),
						CurrentView: r.channel.CurrentView(),
					})
				}
			}
			return results, err
		}

		// 7. Store successful read-only output into view-scoped cache.
		if res.Success {
			if cacheEnabled && isReadOnly && !res.Cached && r.executor != nil && r.executor.commandCache != nil {
				if res.Truncated {
					metrics.Default.Inc(r.runID(), "echo.truncated", 1)
				}
				r.executor.commandCache.Put(r.currentCacheKey(cmdText), res)
			}
			continue
		}

		// 8. Device returned cleanly to prompt, but output contained a critical error.
		// Stream is 100% clean and synchronized here!
		hasMoreCommands := i+1 < len(plan.Commands)
		if IsViewEnteringCommand(cmdText) && hasMoreCommands {
			logger.Warn("Runner", r.deviceIP(), "[ConfigViewGuard] 视图切换命令 %q 执行失败，阻止后续 %d 条命令错发到父视图",
				safeCmd, len(plan.Commands)-(i+1))
			if r.decisionHandler != nil {
				act := r.decisionHandler(ctx, DecisionRequest{
					Kind:        DecisionViewShiftFailed,
					DeviceIP:    r.deviceIP(),
					Command:     cmdText,
					CmdIndex:    i,
					Prompt:      res.ErrorMessage,
					Detail:      fmt.Sprintf("视图切换命令 %q 失败 (%s)，继续可能将后续配置下发到错误视图", cmdText, res.ErrorMessage),
					CurrentView: r.channel.CurrentView(),
				})
				if ctx.Err() != nil {
					return results, ctx.Err()
				}
				if act == ActionContinue {
					logger.Warn("Runner", r.deviceIP(), "人工确认在视图切换失败后继续执行: idx=%d cmd=%q", i, safeCmd)
					r.emitBusEvent(report.EventDeviceSkip, "人工确认在视图切换失败后继续执行", i+1, len(plan.Commands))
					continue
				}
				logger.Warn("Runner", r.deviceIP(), "视图切换失败已中止后续命令: idx=%d cmd=%q action=%d", i, safeCmd, act)
				r.emitBusEvent(report.EventDeviceAbort, "视图切换失败，已中止后续命令", i+1, len(plan.Commands))
				return results, fmt.Errorf("%w: %s (%s)", ErrViewShiftFailed, cmdText, res.ErrorMessage)
			}
			return results, fmt.Errorf("%w: %s (%s)", ErrViewShiftFailed, cmdText, res.ErrorMessage)
		}

		if effectiveContinue {
			logger.Warn("Runner", r.deviceIP(), "命令返回设备错误，按继续策略跳过: idx=%d cmd=%q err=%s",
				i, safeCmd, sanitizeCmdForLog(r.vendor(), res.ErrorMessage))
			continue
		}

		// Not allowed to silently continue: consult DecisionHandler (if present).
		if r.decisionHandler != nil {
			act := r.decisionHandler(ctx, DecisionRequest{
				Kind:        DecisionDeviceError,
				DeviceIP:    r.deviceIP(),
				Command:     cmdText,
				CmdIndex:    i,
				Prompt:      res.ErrorMessage,
				Detail:      res.ErrorMessage,
				CurrentView: r.channel.CurrentView(),
			})
			if ctx.Err() != nil {
				return results, ctx.Err()
			}
			switch act {
			case ActionContinue:
				logger.Warn("Runner", r.deviceIP(), "决策放行设备错误并继续执行: idx=%d cmd=%q", i, safeCmd)
				// Command stays marked Success: false in results!
				r.emitBusEvent(report.EventDeviceSkip, "放行异常并继续执行", i+1, len(plan.Commands))
				continue
			case ActionAbortTimeout:
				logger.Warn("Runner", r.deviceIP(), "执行异常挂起超时，自动中止: idx=%d cmd=%q", i, safeCmd)
				r.emitBusEvent(report.EventDeviceAbort, "执行异常挂起超时，自动中止", i+1, len(plan.Commands))
				return results, fmt.Errorf("%w: %s (挂起超时自动中止)", ErrDeviceCommandFailed, cmdText)
			default:
				logger.Warn("Runner", r.deviceIP(), "执行异常被决策中止: idx=%d cmd=%q action=%d", i, safeCmd, act)
				r.emitBusEvent(report.EventDeviceAbort, "执行异常被中止", i+1, len(plan.Commands))
				return results, fmt.Errorf("%w: %s (%s)", ErrDeviceCommandFailed, cmdText, res.ErrorMessage)
			}
		}

		return results, fmt.Errorf("%w: %s (%s)", ErrDeviceCommandFailed, cmdText, res.ErrorMessage)
	}

	return results, nil
}

func (r *Runner) resolveCommandTimeout(planned PlannedCommand, cmdText string, inlineTimeout, planDefault time.Duration) time.Duration {
	if inlineTimeout > 0 {
		logger.Debug("Runner", r.deviceIP(), "超时档位解析: tier=inline timeout=%v cmd=%q", inlineTimeout, sanitizeCmdForLog(r.vendor(), cmdText))
		return inlineTimeout
	}
	if planned.Timeout > 0 {
		logger.Debug("Runner", r.deviceIP(), "超时档位解析: tier=explicit timeout=%v cmd=%q", planned.Timeout, sanitizeCmdForLog(r.vendor(), cmdText))
		return planned.Timeout
	}
	if r.executor != nil && r.executor.deviceProfile != nil {
		for _, spec := range r.executor.deviceProfile.Commands {
			if spec.TimeoutSec > 0 && (spec.Command == cmdText || (planned.Key != "" && spec.CommandKey == planned.Key)) {
				t := time.Duration(spec.TimeoutSec) * time.Second
				logger.Debug("Runner", r.deviceIP(), "超时档位解析: tier=profile timeout=%v cmd=%q", t, sanitizeCmdForLog(r.vendor(), cmdText))
				return t
			}
		}
	}
	if planDefault > 0 {
		logger.Debug("Runner", r.deviceIP(), "超时档位解析: tier=plan_default timeout=%v cmd=%q", planDefault, sanitizeCmdForLog(r.vendor(), cmdText))
		return planDefault
	}
	logger.Debug("Runner", r.deviceIP(), "超时档位解析: tier=fallback_30s timeout=30s cmd=%q", sanitizeCmdForLog(r.vendor(), cmdText))
	return 30 * time.Second
}

func (r *Runner) makeConfirmHandler(cmdIndex int, cmdText string) ConfirmHandler {
	if r.decisionHandler == nil {
		return nil
	}
	return func(ctx context.Context, prompt string, currentView matcher.View) ConfirmAnswer {
		metrics.Default.LabelInc(r.runID(), "confirm.triggered", "ask_user")
		act := r.decisionHandler(ctx, DecisionRequest{
			Kind:        DecisionInteractiveConfirm,
			DeviceIP:    r.deviceIP(),
			Command:     cmdText,
			CmdIndex:    cmdIndex,
			Prompt:      prompt,
			Detail:      "需要确认: " + prompt,
			CurrentView: currentView,
		})
		if ctx.Err() != nil {
			return ConfirmAnswerAbort
		}
		if act == ActionContinue {
			return ConfirmAnswerYes
		}
		return ConfirmAnswerAbort
	}
}

func (r *Runner) checkRiskGate(ctx context.Context, cmdIndex int, cmdText string) (proceeded bool, confirmPolicy string, err error) {
	confirmPolicy = r.confirmPolicy
	riskMode := "warn"
	if settings := config.GetGlobalSettings(); settings != nil && settings.RiskCommandMode != "" {
		riskMode = strings.ToLower(strings.TrimSpace(settings.RiskCommandMode))
	}
	if riskMode == "off" {
		if !r.riskOffLogged {
			r.riskOffLogged = true
			logger.Debug("Runner", r.deviceIP(), "高危命令检查模式为 off，本计划跳过风险拦截")
		}
		return true, confirmPolicy, nil
	}

	deviceIP := r.deviceIP()
	vendor := r.vendor()
	safeCmd := sanitizeCmdForLog(vendor, cmdText)

	// 0. Temporary emergency bypass token
	if isBypassed, bypassInfo := GetGlobalRiskValidator().CheckBypass(r.runID(), deviceIP, cmdText); isBypassed {
		logger.Info("Runner", deviceIP, "[紧急放行生效] 命令 %q 命中放行凭据 (操作人: %s, 理由: %s)",
			safeCmd, bypassInfo.Operator, bypassInfo.Reason)
		RecordRiskLog(models.RiskCommandLog{
			RunID:    r.runID(),
			DeviceIP: deviceIP,
			Command:  cmdText,
			RuleID:   0,
			Action:   models.RiskLogActionBypassed,
			Operator: bypassInfo.Operator,
			Reason:   "紧急放行生效: " + bypassInfo.Reason,
		})
		return true, confirmPolicy, nil
	}

	// 1. Trust list
	if isTrusted, trustEntry := GetGlobalRiskValidator().CheckTrust(cmdText); isTrusted {
		logger.Info("Runner", deviceIP, "[信任清单放行] 命令 %q 命中信任规则 [%s]", safeCmd, trustEntry.Pattern)
		RecordRiskLog(models.RiskCommandLog{
			RunID:    r.runID(),
			DeviceIP: deviceIP,
			Command:  cmdText,
			RuleID:   trustEntry.ID,
			Action:   models.RiskLogActionBypassed,
			Operator: trustEntry.UserID,
			Reason:   "命中信任清单: " + trustEntry.Reason,
		})
		return true, confirmPolicy, nil
	}

	riskRule, riskAction := GetGlobalRiskValidator().Validate(cmdText, vendor)
	if riskRule == nil {
		return true, confirmPolicy, nil
	}

	metrics.Default.LabelInc(r.runID(), "risk.hit", string(riskAction))
	// Tighten confirm policy to ask_user for THIS command only (never leaks to next command).
	confirmPolicy = "ask_user"

	actionStr := models.ToRiskLogAction(riskAction)
	if riskMode == "warn" {
		actionStr = models.RiskLogActionWarned
	}
	RecordRiskLog(models.RiskCommandLog{
		RunID:    r.runID(),
		DeviceIP: deviceIP,
		Command:  cmdText,
		RuleID:   riskRule.ID,
		Action:   actionStr,
		Operator: "system",
		Reason:   riskRule.Reason,
	})

	if riskMode == "warn" {
		logger.Warn("Runner", deviceIP, "[高危灰度放行] 命令 %q 命中规则 [%s: %s], 原始策略: %s",
			safeCmd, riskRule.Pattern, riskRule.Reason, riskAction)
		return true, confirmPolicy, nil
	}

	if riskMode == "enforce" {
		switch riskAction {
		case models.RiskActionBlock:
			errMsg := fmt.Sprintf("风险命令阻断: 命令 %q 命中高危规则 [%s: %s]", safeCmd, riskRule.Pattern, riskRule.Reason)
			logger.Error("Runner", deviceIP, "%s", errMsg)
			return false, confirmPolicy, fmt.Errorf("%w: %s", ErrRiskBlocked, errMsg)

		case models.RiskActionConfirm:
			logger.Warn("Runner", deviceIP, "风险命令挂起审批: 命令 %q 命中规则 [%s: %s]", safeCmd, riskRule.Pattern, riskRule.Reason)
			if r.decisionHandler == nil {
				errMsg := fmt.Sprintf("无审批处理器，高危命令默认阻断: %q", safeCmd)
				logger.Warn("Runner", deviceIP, "%s", errMsg)
				return false, confirmPolicy, fmt.Errorf("%w: %s", ErrRiskRejected, errMsg)
			}
			userAction := r.decisionHandler(ctx, DecisionRequest{
				Kind:        DecisionRiskApproval,
				DeviceIP:    deviceIP,
				Command:     cmdText,
				CmdIndex:    cmdIndex,
				Prompt:      "高危命令人工审批: " + riskRule.Reason,
				Detail:      "高危命令人工审批: " + riskRule.Reason,
				CurrentView: r.channel.CurrentView(),
			})
			if ctx.Err() != nil {
				return false, confirmPolicy, ctx.Err()
			}
			if userAction != ActionContinue {
				errMsg := fmt.Sprintf("风险命令被用户拒绝或取消: %q", safeCmd)
				logger.Warn("Runner", deviceIP, "%s", errMsg)
				return false, confirmPolicy, fmt.Errorf("%w: %s", ErrRiskRejected, errMsg)
			}
			logger.Info("Runner", deviceIP, "工程师确认执行高危命令: %q", safeCmd)
			return true, confirmPolicy, nil

		case models.RiskActionWarn:
			logger.Warn("Runner", deviceIP, "[高危警告] 命令 %q 命中风险规则: %s", safeCmd, riskRule.Reason)
		}
	}

	return true, confirmPolicy, nil
}

func (r *Runner) isCacheEnabled() bool {
	if settings := config.GetGlobalSettings(); settings != nil {
		return settings.CommandCacheEnabled
	}
	return false
}

func (r *Runner) writeDetailCommand(cmd string) {
	if r.executor != nil {
		if err := r.executor.writeDetailCommand(cmd); err != nil {
			logger.Warn("Runner", r.deviceIP(), "写入命令日志失败: %v", err)
		}
	}
}

func (r *Runner) writeDetailNormalizedLines(lines []string) {
	if r.executor != nil && r.executor.logSession != nil && len(lines) > 0 {
		if err := r.executor.logSession.Detail.WriteNormalizedLines(lines); err != nil {
			logger.Warn("Runner", r.deviceIP(), "写入规范化日志失败: %v", err)
		}
	}
}
