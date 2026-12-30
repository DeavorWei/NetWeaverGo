package executor

import (
	"context"
	"fmt"
	"io"
	"regexp"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/matcher"
	"github.com/NetWeaverGo/core/internal/terminal"
)

// ConfirmAnswer represents the decision for an interactive confirmation prompt ([Y/N]).
type ConfirmAnswer int

const (
	ConfirmAnswerYes ConfirmAnswer = iota
	ConfirmAnswerNo
	ConfirmAnswerAbort
)

// ConfirmHandler resolves an interactive confirmation prompt after quiescence.
type ConfirmHandler func(ctx context.Context, prompt string, currentView matcher.View) ConfirmAnswer

// SendOptions configures a single lockstep command execution on CLIChannel.
type SendOptions struct {
	Index          int
	TotalTimeout   time.Duration
	IdleTimeout    time.Duration
	MaxWallTimeout time.Duration // 命令级绝对墙钟上限（含人工确认等待），0 时按默认策略派生
	ConfirmPolicy  string        // auto_yes | auto_no | ask_user | off
	ConfirmHandler ConfirmHandler
	ValidateModel  string
	// AllowHostChange allows recalibrating the hostname fingerprint on this command.
	// Auto-enabled when the command matches sysname/hostname.
	AllowHostChange bool
}

// CommandExchange is the structured result of a single lockstep CLI exchange.
type CommandExchange struct {
	Result        *CommandResult
	CriticalError *matcher.AnalyzedError
	Warnings      []matcher.AnalyzedError
	Prompt        string
	NewView       matcher.View
}

// InteractiveStep describes a single step of an explicit multi-step interactive dialog.
type InteractiveStep struct {
	Command     string
	ExpectRegex *regexp.Regexp // Optional; when nil, waits for the calibrated CLI prompt.
}

// SendCommand executes a single command atomically in strict half-duplex lockstep:
//  1. Verifies channel is open, untainted, and input contains no embedded CR/LF.
//  2. Starts with a brand-new per-command terminal Replayer.
//  3. Writes command + EOL and reads until the session-calibrated prompt returns
//     (handling pagination with byte-offset debounce and confirm prompts with quiescence).
//  4. ONLY AFTER the prompt returns, runs Echo alignment and pure ErrorAnalyzer.
func (ch *CLIChannel) SendCommand(ctx context.Context, rawCmd string, opts SendOptions) (*CommandExchange, error) {
	if ctx == nil {
		ctx = context.Background()
	}

	ch.execMu.Lock()
	defer ch.execMu.Unlock()

	if err := ch.checkSendable(); err != nil {
		return nil, err
	}

	cmdToSend, inlineTimeout := parseInlineCommand(rawCmd)
	if strings.ContainsAny(cmdToSend, "\r\n") {
		logger.Warn("CLIChannel", ch.logTarget(), "拒绝含非法换行符的命令输入: idx=%d cmd=%q", opts.Index, sanitizeCmdForLog(ch.vendor, cmdToSend))
		return nil, fmt.Errorf("%w: 命令包含非法换行符: %q", ErrInvalidCommandInput, cmdToSend)
	}

	totalTimeout := opts.TotalTimeout
	if inlineTimeout > 0 {
		totalTimeout = inlineTimeout
	}
	if totalTimeout <= 0 {
		totalTimeout = 30 * time.Second
	}
	idleTimeout := opts.IdleTimeout
	if idleTimeout <= 0 || idleTimeout > totalTimeout {
		idleTimeout = totalTimeout
	}
	wallTimeout := opts.MaxWallTimeout
	if wallTimeout <= 0 {
		wallTimeout = totalTimeout + 10*time.Minute
		if doubled := totalTimeout * 2; doubled > wallTimeout {
			wallTimeout = doubled
		}
	}

	confirmPolicy := strings.ToLower(strings.TrimSpace(opts.ConfirmPolicy))
	if confirmPolicy == "" {
		confirmPolicy = "ask_user"
	}

	allowHostChange := opts.AllowHostChange || isHostnameChangeCommand(cmdToSend)

	ch.stateMu.RLock()
	initialView := ch.currentView
	rawLimit := ch.rawBufferLimitBytes
	confirmQuiescence := ch.confirmQuiescence
	curMatcher := ch.matcher
	ch.stateMu.RUnlock()

	cmdCtx := NewCommandContext(opts.Index, rawCmd)
	cmdCtx.SetCommand(cmdToSend)
	cmdCtx.ValidateModel = opts.ValidateModel
	cmdCtx.View = initialView
	cmdCtx.SetMaxBufferSize(rawLimit)
	if inlineTimeout > 0 {
		cmdCtx.SetCustomTimeout(inlineTimeout)
	}

	// Fresh Replayer per command guarantees zero residual prompt text in lineBuf.
	replayer := terminal.NewReplayer(ch.ptyWidth)
	cmdStart := time.Now()
	safeCmd := sanitizeCmdForLog(ch.vendor, cmdToSend)
	truncationWarned := false

	logger.Debug("CLIChannel", ch.logTarget(), "发送命令: idx=%d view=%s timeout=%v idle=%v cmd=%q",
		opts.Index, initialView, totalTimeout, idleTimeout, safeCmd)
	if err := ch.transport.WriteCommand(cmdToSend); err != nil {
		ch.markTaintedLocked("write_failed")
		cmdCtx.MarkFailed(fmt.Sprintf("发送命令失败: %v", err))
		res := cmdCtx.ToResult()
		res.Outcome = OutcomeUncertain
		logger.Error("CLIChannel", ch.logTarget(), "命令执行异常中止: idx=%d reason=write_failed cmd=%q elapsed=%v bytes=0 pages=0 view=%s activeLine=%q err=%v",
			opts.Index, safeCmd, time.Since(cmdStart), initialView, "", err)
		return &CommandExchange{Result: res, NewView: ch.CurrentView()}, fmt.Errorf("%w: %v", ErrTransportIO, err)
	}

	// L-07 修复：区分“扣除挂起前已耗时的有效执行预算（totalTimer）”与“命令级绝对墙钟上限（wallTimer）”，
	// 既避免每次人工确认后把总超时重置回满额，又不因人工思考时间正常超出 totalTimeout 而误杀合法命令。
	remainingExecBudget := totalTimeout
	activeStart := time.Now()
	totalTimer := time.NewTimer(remainingExecBudget)
	idleTimer := time.NewTimer(idleTimeout)
	wallTimer := time.NewTimer(wallTimeout)
	defer stopAndDrainTimer(totalTimer)
	defer stopAndDrainTimer(idleTimer)
	defer stopAndDrainTimer(wallTimer)

	var (
		confirmTimer         *time.Timer
		confirmTimerCh       <-chan time.Time
		pendingConfirmPrompt string
		pendingConfirmKey    string
		rawBytesSeen         int
		lastPagerOffset      = -1
		completed            bool
		matchedPrompt        string
		trailingErr          error
	)

	cancelConfirmTimer := func() {
		if confirmTimer != nil {
			stopAndDrainTimer(confirmTimer)
			confirmTimer = nil
		}
		confirmTimerCh = nil
		pendingConfirmPrompt = ""
		pendingConfirmKey = ""
	}
	defer cancelConfirmTimer()

	armConfirmTimer := func(prompt, dedupKey string) {
		cancelConfirmTimer()
		pendingConfirmPrompt = prompt
		pendingConfirmKey = dedupKey
		if confirmQuiescence < 0 {
			// Negative quiescence fires immediately (useful for deterministic unit tests).
			immediate := make(chan time.Time, 1)
			immediate <- time.Now()
			confirmTimerCh = immediate
			return
		}
		confirmTimer = time.NewTimer(time.Duration(confirmQuiescence) * time.Millisecond)
		confirmTimerCh = confirmTimer.C
	}

	resetIdle := func() {
		stopAndDrainTimer(idleTimer)
		idleTimer.Reset(idleTimeout)
	}

	pauseTimers := func() {
		stopAndDrainTimer(totalTimer)
		stopAndDrainTimer(idleTimer)
		elapsed := time.Since(activeStart)
		if elapsed > 0 {
			remainingExecBudget -= elapsed
			if remainingExecBudget < 0 {
				remainingExecBudget = 0
			}
		}
	}

	resumeTimers := func() bool {
		if remainingExecBudget <= 0 {
			return false
		}
		activeStart = time.Now()
		stopAndDrainTimer(totalTimer)
		totalTimer.Reset(remainingExecBudget)
		// 保持 idleTimer 按独立空闲超时重置，不截断为 remainingExecBudget，
		// 避免两个 timer 同刻到期导致误报 ErrCommandIdleTimeout 而非 ErrCommandTotalTimeout。
		stopAndDrainTimer(idleTimer)
		idleTimer.Reset(idleTimeout)
		return true
	}

	logAbort := func(reason string, err error) {
		logger.Error("CLIChannel", ch.logTarget(), "命令执行异常中止: idx=%d reason=%s cmd=%q elapsed=%v bytes=%d pages=%d view=%s activeLine=%q err=%v",
			opts.Index, reason, safeCmd, time.Since(cmdStart), rawBytesSeen, cmdCtx.PaginationCount,
			ch.CurrentView(), truncateStringDebug(sanitizeCmdForLog(ch.vendor, replayer.ActiveLine()), 200), err)
	}

	for !completed {
		select {
		case <-ctx.Done():
			ch.markTaintedLocked("context_canceled")
			cmdCtx.MarkFailed("上下文取消")
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			logAbort("context_canceled", ctx.Err())
			return &CommandExchange{Result: res, NewView: ch.CurrentView()}, ctx.Err()

		case <-wallTimer.C:
			ch.markTaintedLocked("command_wall_timeout")
			msg := fmt.Sprintf("命令 %q 超过绝对墙钟超时上限 %v", cmdToSend, wallTimeout)
			cmdCtx.MarkFailed(msg)
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			err := fmt.Errorf("%w: %s", ErrCommandTotalTimeout, msg)
			logAbort("command_wall_timeout", err)
			return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err

		case <-totalTimer.C:
			ch.markTaintedLocked("command_total_timeout")
			msg := fmt.Sprintf("命令 %q 超过总超时 %v", cmdToSend, totalTimeout)
			cmdCtx.MarkFailed(msg)
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			err := fmt.Errorf("%w: %s", ErrCommandTotalTimeout, msg)
			logAbort("command_total_timeout", err)
			return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err

		case <-idleTimer.C:
			ch.markTaintedLocked("command_idle_timeout")
			msg := fmt.Sprintf("命令 %q 超过空闲读超时 %v", cmdToSend, idleTimeout)
			cmdCtx.MarkFailed(msg)
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			err := fmt.Errorf("%w: %s", ErrCommandIdleTimeout, msg)
			logAbort("command_idle_timeout", err)
			return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err

		case <-confirmTimerCh:
			prompt := pendingConfirmPrompt
			dedupKey := pendingConfirmKey
			if dedupKey == "" {
				dedupKey = prompt
			}
			cancelConfirmTimer()
			if prompt == "" {
				continue
			}
			if cmdCtx.ConfirmCount >= MaxConfirmCount || (cmdCtx.LastConfirmPrompt != "" && cmdCtx.LastConfirmPrompt == dedupKey) {
				logger.Debug("CLIChannel", ch.logTarget(), "[交互确认] 跳过重复或超限提示 (count=%d): %q", cmdCtx.ConfirmCount, dedupKey)
				continue
			}
			cmdCtx.LastConfirmPrompt = dedupKey
			cmdCtx.ConfirmCount++

			// Pause both timers while waiting for policy/human decision (preserving remaining budget).
			pauseTimers()
			if remainingExecBudget <= 0 {
				ch.markTaintedLocked("command_total_timeout")
				msg := fmt.Sprintf("命令 %q 超过总超时 %v", cmdToSend, totalTimeout)
				cmdCtx.MarkFailed(msg)
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, fmt.Errorf("%w: %s", ErrCommandTotalTimeout, msg)
			}

			answer := ConfirmAnswerAbort
			wallExpiredDuringConfirm := false
			transportClosedDuringConfirm := false
			switch confirmPolicy {
			case "auto_yes":
				answer = ConfirmAnswerYes
			case "auto_no":
				answer = ConfirmAnswerNo
			case "off":
				logger.Debug("CLIChannel", ch.logTarget(), "交互确认策略为 off，跳过确认提示: idx=%d prompt=%q", opts.Index, dedupKey)
				if !resumeTimers() {
					ch.markTaintedLocked("command_total_timeout")
					msg := fmt.Sprintf("命令 %q 超过总超时 %v", cmdToSend, totalTimeout)
					cmdCtx.MarkFailed(msg)
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					err := fmt.Errorf("%w: %s", ErrCommandTotalTimeout, msg)
					logAbort("command_total_timeout", err)
					return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err
				}
				continue
			case "ask_user":
				fallthrough
			default:
				if opts.ConfirmHandler != nil {
					// L-07 修复：派生 confirmCtx，联动 Close()/transport.Done() 与绝对墙钟上限 wallTimer，
					// 当外部调用 ch.Close() 或超出墙钟上限时可立刻唤醒并中止等待，避免死等 5 分钟。
					confirmCtx, cancelConfirm := context.WithCancel(ctx)
					watchStop := make(chan struct{})
					watchDone := make(chan struct{})
					go func() {
						defer close(watchDone)
						select {
						case <-watchStop:
						case <-ch.transport.Done():
							transportClosedDuringConfirm = true
							cancelConfirm()
						case <-wallTimer.C:
							wallExpiredDuringConfirm = true
							cancelConfirm()
						case <-ctx.Done():
							cancelConfirm()
						}
					}()
					answer = opts.ConfirmHandler(confirmCtx, prompt, ch.CurrentView())
					close(watchStop)
					<-watchDone
					cancelConfirm()
				} else {
					logger.Warn("CLIChannel", ch.logTarget(), "未配置交互确认处理器 (ConfirmHandler==nil)，自动中止: idx=%d prompt=%q", opts.Index, prompt)
					answer = ConfirmAnswerAbort
				}
			}

			if wallExpiredDuringConfirm {
				ch.markTaintedLocked("command_wall_timeout")
				msg := fmt.Sprintf("命令 %q 在人工确认期间超过绝对墙钟超时上限 %v", cmdToSend, wallTimeout)
				cmdCtx.MarkFailed(msg)
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				err := fmt.Errorf("%w: %s", ErrCommandTotalTimeout, msg)
				logAbort("command_wall_timeout", err)
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err
			}
			if transportClosedDuringConfirm || ch.transport.IsClosed() {
				ch.markTaintedLocked("transport_closed_during_confirm")
				cmdCtx.MarkFailed("交互确认期间连接已关闭")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				logAbort("transport_closed_during_confirm", ErrTransportClosed)
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, ErrTransportClosed
			}
			if ch.IsTainted() {
				cmdCtx.MarkFailed("交互确认期间通道已标记为不可用")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				err := fmt.Errorf("%w: %s", ErrSessionTainted, ch.TaintReason())
				logAbort("session_tainted_during_confirm", err)
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err
			}

			if ctx.Err() != nil {
				ch.markTaintedLocked("confirm_context_canceled")
				cmdCtx.MarkFailed("交互确认期间上下文取消")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				logAbort("confirm_context_canceled", ctx.Err())
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, ctx.Err()
			}

			switch answer {
			case ConfirmAnswerYes:
				if confirmPolicy == "auto_yes" {
					logger.Debug("CLIChannel", ch.logTarget(), "应答确认提示: Y policy=%s idx=%d prompt=%q", confirmPolicy, opts.Index, prompt)
				} else {
					logger.Info("CLIChannel", ch.logTarget(), "应答确认提示: Y policy=%s idx=%d prompt=%q", confirmPolicy, opts.Index, prompt)
				}
				if err := ch.transport.WriteRaw([]byte("Y\n")); err != nil {
					ch.markTaintedLocked("confirm_write_failed")
					cmdCtx.MarkFailed(fmt.Sprintf("发送确认应答失败: %v", err))
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					werr := fmt.Errorf("%w: %v", ErrTransportIO, err)
					logAbort("confirm_write_failed", werr)
					return &CommandExchange{Result: res, NewView: ch.CurrentView()}, werr
				}
				replayer.ClearActiveLine()
				if !resumeTimers() {
					ch.markTaintedLocked("command_total_timeout")
					msg := fmt.Sprintf("命令 %q 超过总超时 %v", cmdToSend, totalTimeout)
					cmdCtx.MarkFailed(msg)
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					err := fmt.Errorf("%w: %s", ErrCommandTotalTimeout, msg)
					logAbort("command_total_timeout", err)
					return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err
				}

			case ConfirmAnswerNo:
				if confirmPolicy == "auto_no" {
					logger.Debug("CLIChannel", ch.logTarget(), "应答确认提示: N policy=%s idx=%d prompt=%q", confirmPolicy, opts.Index, prompt)
				} else {
					logger.Info("CLIChannel", ch.logTarget(), "应答确认提示: N policy=%s idx=%d prompt=%q", confirmPolicy, opts.Index, prompt)
				}
				if err := ch.transport.WriteRaw([]byte("N\n")); err != nil {
					ch.markTaintedLocked("confirm_write_failed")
					cmdCtx.MarkFailed(fmt.Sprintf("发送确认应答失败: %v", err))
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					werr := fmt.Errorf("%w: %v", ErrTransportIO, err)
					logAbort("confirm_write_failed", werr)
					return &CommandExchange{Result: res, NewView: ch.CurrentView()}, werr
				}
				replayer.ClearActiveLine()
				if !resumeTimers() {
					ch.markTaintedLocked("command_total_timeout")
					msg := fmt.Sprintf("命令 %q 超过总超时 %v", cmdToSend, totalTimeout)
					cmdCtx.MarkFailed(msg)
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					err := fmt.Errorf("%w: %s", ErrCommandTotalTimeout, msg)
					logAbort("command_total_timeout", err)
					return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err
				}

			case ConfirmAnswerAbort:
				logger.Warn("CLIChannel", ch.logTarget(), "交互确认被拒绝/中止，发送 N 并尝试回收提示符: idx=%d policy=%s prompt=%q", opts.Index, confirmPolicy, prompt)
				if err := ch.transport.WriteRaw([]byte("N\n")); err != nil {
					logger.Warn("CLIChannel", ch.logTarget(), "中止确认时发送 N 失败: idx=%d err=%v", opts.Index, err)
				}
				replayer.ClearActiveLine()
				if !ch.tryRecoverPromptLocked(ctx, allowHostChange, 2*time.Second) {
					ch.markTaintedLocked("confirm_aborted_unrecovered")
				}
				cmdCtx.MarkFailed(fmt.Sprintf("交互确认被拒绝: %s", prompt))
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				if ch.IsTainted() {
					return &CommandExchange{Result: res, NewView: ch.CurrentView()}, fmt.Errorf("%w: %s", ErrConfirmRejected, prompt)
				}
				res.Outcome = OutcomeBlocked
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, fmt.Errorf("%w: %s", ErrConfirmRejected, prompt)
			}

		case <-ch.transport.Done():
			ch.markTaintedLocked("transport_closed")
			cmdCtx.MarkFailed("读取流意外关闭")
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			logAbort("transport_closed", ErrTransportClosed)
			return &CommandExchange{Result: res, NewView: ch.CurrentView()}, ErrTransportClosed

		case chunk, ok := <-ch.transport.ReadCh():
			// New bytes arrived: any pending tail confirm prompt was not quiescent.
			cancelConfirmTimer()

			if !ok {
				ch.markTaintedLocked("stream_closed")
				cmdCtx.MarkFailed("读取流意外关闭")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				logAbort("stream_closed", ErrTransportClosed)
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, ErrTransportClosed
			}

			if len(chunk.Data) > 0 {
				resetIdle()
				rawBytesSeen += len(chunk.Data)
				cmdCtx.AppendRawData(chunk.Data)
				if cmdCtx.Truncated && !truncationWarned {
					truncationWarned = true
					logger.Warn("CLIChannel", ch.logTarget(), "命令输出超过内存上限已截断: idx=%d cmd=%q limitBytes=%d rawBytes=%d",
						opts.Index, safeCmd, rawLimit, rawBytesSeen)
				}

				events := replayer.Process(string(chunk.Data))
				var newLines []string
				activeUpdated := false
				for _, ev := range events {
					switch ev.Type {
					case terminal.EventLineCommitted:
						newLines = append(newLines, ev.Line)
					case terminal.EventActiveLineUpdated:
						activeUpdated = true
					}
				}
				if len(newLines) > 0 && ch.onNormalizedLines != nil {
					ch.onNormalizedLines(newLines)
				}

				// 1. Inspect committed lines strictly in order.
				for _, line := range newLines {
					if curMatcher.IsPaginationPrompt(line) {
						if rawBytesSeen != lastPagerOffset {
							if err := ch.handlePagerLocked(cmdCtx); err != nil {
								res := cmdCtx.ToResult()
								res.Outcome = OutcomeUncertain
								return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err
							}
							lastPagerOffset = rawBytesSeen
						}
						continue
					}
					if okPrompt, prompt := ch.matchPrompt(line, allowHostChange); okPrompt {
						completed = true
						matchedPrompt = prompt
						break
					}
					cmdCtx.AddNormalizedLine(line)
				}

				// 2. If still running, inspect active line (pager -> strict prompt -> confirm).
				if !completed && activeUpdated {
					active := replayer.ActiveLine()
					if curMatcher.IsPaginationPrompt(active) {
						if rawBytesSeen != lastPagerOffset {
							if err := ch.handlePagerLocked(cmdCtx); err != nil {
								res := cmdCtx.ToResult()
								res.Outcome = OutcomeUncertain
								return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err
							}
							lastPagerOffset = rawBytesSeen
							// Clear pager residue so subsequent "\rshort\n" never turns into "shortMore ----".
							replayer.ClearActiveLine()
						}
					} else if okPrompt, prompt := ch.matchPrompt(active, allowHostChange); okPrompt {
						completed = true
						matchedPrompt = prompt
					} else if confirmPolicy != "off" {
						if okConfirm, confirmPrompt := curMatcher.CheckConfirmPrompt(active); okConfirm {
							dedupKey := strings.TrimSpace(active)
							if dedupKey == "" {
								dedupKey = confirmPrompt
							}
							if cmdCtx.ConfirmCount < MaxConfirmCount && dedupKey != cmdCtx.LastConfirmPrompt {
								// Pass full active line as prompt when informative so users see the actual question.
								displayPrompt := dedupKey
								if displayPrompt == "" {
									displayPrompt = confirmPrompt
								}
								logger.Debug("CLIChannel", ch.logTarget(), "挂起确认防抖定时器: idx=%d policy=%s quiescenceMs=%d prompt=%q",
									opts.Index, confirmPolicy, confirmQuiescence, displayPrompt)
								armConfirmTimer(displayPrompt, dedupKey)
							}
						}
					}
				}
			}

			if chunk.Err != nil {
				trailingErr = chunk.Err
				if !completed {
					ch.markTaintedLocked("read_error")
					if chunk.Err == io.EOF {
						cmdCtx.MarkFailed("设备连接被远端断开")
						res := cmdCtx.ToResult()
						res.Outcome = OutcomeUncertain
						err := fmt.Errorf("%w: %v", ErrTransportClosed, chunk.Err)
						logAbort("read_eof", err)
						return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err
					}
					cmdCtx.MarkFailed(fmt.Sprintf("读取错误: %v", chunk.Err))
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					err := fmt.Errorf("%w: %v", ErrTransportIO, chunk.Err)
					logAbort("read_error", err)
					return &CommandExchange{Result: res, NewView: ch.CurrentView()}, err
				}
			}
		}
	}

	// Prompt returned cleanly: update session prompt/view state.
	newView := ch.updatePromptState(matchedPrompt, allowHostChange)
	if trailingErr != nil {
		// The command finished cleanly before EOF/error, but mark transport tainted for future calls.
		ch.markTaintedLocked("eof_after_prompt")
	}

	// Post-command pure error analysis over the complete echo-stripped output.
	effectiveLines := cmdCtx.EffectiveLines()
	critErr, warnings := matcher.AnalyzeOutputErrors(curMatcher, effectiveLines)
	for _, w := range warnings {
		logger.Warn("CLIChannel", ch.logTarget(), "[告警放行] %s: %s", w.Rule.Name, w.Rule.Message)
	}

	if critErr != nil {
		errMsg := fmt.Sprintf("%s: %s", critErr.Rule.Name, critErr.Line)
		cmdCtx.MarkFailed(errMsg)
		cmdCtx.MarkPromptMatched()
		res := cmdCtx.ToResult()
		res.Outcome = OutcomeDeviceError
		logger.Error("CLIChannel", ch.logTarget(), "设备返回错误: idx=%d cmd=%q rule=%s line=%q view=%s elapsed=%v",
			opts.Index, safeCmd, critErr.Rule.Name, sanitizeCmdForLog(ch.vendor, critErr.Line), newView, time.Since(cmdStart))
		return &CommandExchange{
			Result:        res,
			CriticalError: critErr,
			Warnings:      warnings,
			Prompt:        matchedPrompt,
			NewView:       newView,
		}, nil
	}

	cmdCtx.MarkCompleted()
	res := cmdCtx.ToResult()
	res.Outcome = OutcomeApplied
	logger.Debug("CLIChannel", ch.logTarget(), "命令执行完成: idx=%d cmd=%q elapsed=%v bytes=%d lines=%d pages=%d view=%s->%s prompt=%q echoAligned=%v truncated=%v",
		opts.Index, safeCmd, time.Since(cmdStart), rawBytesSeen, len(res.NormalizedLines), cmdCtx.PaginationCount,
		initialView, newView, matchedPrompt, res.EchoAligned, res.Truncated)
	return &CommandExchange{
		Result:   res,
		Warnings: warnings,
		Prompt:   matchedPrompt,
		NewView:  newView,
	}, nil
}

// SendInteractive executes an explicit multi-step interactive dialog (e.g. save/copy/enable)
// using the same lockstep transport, fresh Replayer, and tainted-fence discipline.
func (ch *CLIChannel) SendInteractive(ctx context.Context, steps []InteractiveStep, timeout time.Duration) (*CommandExchange, error) {
	if ctx == nil {
		ctx = context.Background()
	}
	if len(steps) == 0 {
		return &CommandExchange{
			Result:  &CommandResult{Success: true, Outcome: OutcomeApplied},
			NewView: ch.CurrentView(),
		}, nil
	}

	ch.execMu.Lock()
	defer ch.execMu.Unlock()

	if err := ch.checkSendable(); err != nil {
		return nil, err
	}
	if timeout <= 0 {
		timeout = 30 * time.Second
	}

	ch.stateMu.RLock()
	initialView := ch.currentView
	rawLimit := ch.rawBufferLimitBytes
	ch.stateMu.RUnlock()

	cmdCtx := NewCommandContext(0, steps[0].Command)
	cmdCtx.SetCommand(steps[0].Command)
	cmdCtx.View = initialView
	cmdCtx.SetMaxBufferSize(rawLimit)

	replayer := terminal.NewReplayer(ch.ptyWidth)
	timer := time.NewTimer(timeout)
	defer stopAndDrainTimer(timer)
	interactiveStart := time.Now()
	logger.Debug("CLIChannel", ch.logTarget(), "开始交互式命令序列: steps=%d timeout=%v view=%s", len(steps), timeout, initialView)

	var matchedPrompt string
	for i, step := range steps {
		if strings.ContainsAny(step.Command, "\r\n") {
			logger.Warn("CLIChannel", ch.logTarget(), "拒绝含非法换行符的交互步骤: step=%d/%d", i+1, len(steps))
			return nil, fmt.Errorf("%w: 交互步骤包含非法换行符", ErrInvalidCommandInput)
		}
		// 安全红线：绝不记录 step 1+ 的原始载荷（可能是裸密码/密钥），仅记录步骤编号与是否带 expect
		logger.Debug("CLIChannel", ch.logTarget(), "发送交互步骤: step=%d/%d hasExpect=%v", i+1, len(steps), step.ExpectRegex != nil)
		if err := ch.transport.WriteCommand(step.Command); err != nil {
			ch.markTaintedLocked("interactive_write_failed")
			cmdCtx.MarkFailed(fmt.Sprintf("发送交互步骤 %d 失败: %v", i, err))
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			logger.Error("CLIChannel", ch.logTarget(), "交互步骤写入失败: step=%d/%d elapsed=%v err=%v", i+1, len(steps), time.Since(interactiveStart), err)
			return &CommandExchange{Result: res, NewView: ch.CurrentView()}, fmt.Errorf("%w: %v", ErrTransportIO, err)
		}

		matchedStep := false
		for !matchedStep {
			select {
			case <-ctx.Done():
				ch.markTaintedLocked("interactive_canceled")
				cmdCtx.MarkFailed("上下文取消")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				logger.Error("CLIChannel", ch.logTarget(), "交互式命令取消: step=%d/%d elapsed=%v err=%v", i+1, len(steps), time.Since(interactiveStart), ctx.Err())
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, ctx.Err()
			case <-timer.C:
				ch.markTaintedLocked("interactive_timeout")
				cmdCtx.MarkFailed("交互命令超时")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				logger.Error("CLIChannel", ch.logTarget(), "交互式命令超时: step=%d/%d timeout=%v elapsed=%v", i+1, len(steps), timeout, time.Since(interactiveStart))
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, fmt.Errorf("%w: 交互步骤 %d 超时", ErrCommandTotalTimeout, i)
			case <-ch.transport.Done():
				ch.markTaintedLocked("interactive_closed")
				cmdCtx.MarkFailed("读取流意外关闭")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				logger.Error("CLIChannel", ch.logTarget(), "交互式命令连接关闭: step=%d/%d elapsed=%v err=%v", i+1, len(steps), time.Since(interactiveStart), ErrTransportClosed)
				return &CommandExchange{Result: res, NewView: ch.CurrentView()}, ErrTransportClosed
			case chunk, ok := <-ch.transport.ReadCh():
				if !ok {
					ch.markTaintedLocked("interactive_stream_closed")
					cmdCtx.MarkFailed("读取流意外关闭")
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					logger.Error("CLIChannel", ch.logTarget(), "交互式命令读取流关闭: step=%d/%d elapsed=%v err=%v", i+1, len(steps), time.Since(interactiveStart), ErrTransportClosed)
					return &CommandExchange{Result: res, NewView: ch.CurrentView()}, ErrTransportClosed
				}
				if len(chunk.Data) > 0 {
					cmdCtx.AppendRawData(chunk.Data)
					events := replayer.Process(string(chunk.Data))
					newLines := collectCommittedLines(events)
					for _, line := range newLines {
						if step.ExpectRegex != nil && step.ExpectRegex.MatchString(line) {
							cmdCtx.AddNormalizedLine(line)
							matchedStep = true
							break
						}
						if step.ExpectRegex == nil {
							if okP, p := ch.matchPrompt(line, false); okP {
								matchedPrompt = p
								matchedStep = true
								break
							}
						}
						cmdCtx.AddNormalizedLine(line)
					}
					if !matchedStep {
						active := replayer.ActiveLine()
						if step.ExpectRegex != nil && step.ExpectRegex.MatchString(active) {
							replayer.ClearActiveLine()
							matchedStep = true
						} else if step.ExpectRegex == nil {
							if okP, p := ch.matchPrompt(active, false); okP {
								matchedPrompt = p
								matchedStep = true
							}
						}
					}
				}
				if chunk.Err != nil && !matchedStep {
					ch.markTaintedLocked("interactive_read_error")
					cmdCtx.MarkFailed(chunk.Err.Error())
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					logger.Error("CLIChannel", ch.logTarget(), "交互式命令读取异常: step=%d/%d elapsed=%v err=%v", i+1, len(steps), time.Since(interactiveStart), chunk.Err)
					return &CommandExchange{Result: res, NewView: ch.CurrentView()}, fmt.Errorf("%w: %v", ErrTransportIO, chunk.Err)
				}
			}
		}
	}

	newView := ch.updatePromptState(matchedPrompt, false)
	cmdCtx.MarkCompleted()
	res := cmdCtx.ToResult()
	res.Outcome = OutcomeApplied
	logger.Debug("CLIChannel", ch.logTarget(), "交互式命令序列完成: steps=%d elapsed=%v view=%s->%s prompt=%q",
		len(steps), time.Since(interactiveStart), initialView, newView, matchedPrompt)
	return &CommandExchange{Result: res, Prompt: matchedPrompt, NewView: newView}, nil
}

func (ch *CLIChannel) handlePagerLocked(cmdCtx *CommandContext) error {
	ch.stateMu.RLock()
	maxPager := ch.maxPaginationCount
	pagerBytes := ch.pagerContinueBytes
	ch.stateMu.RUnlock()

	cmdCtx.IncrementPagination()
	if maxPager > 0 && cmdCtx.PaginationCount > maxPager {
		ch.markTaintedLocked("pagination_limit_exceeded")
		msg := fmt.Sprintf("分页次数超限: current=%d limit=%d", cmdCtx.PaginationCount, maxPager)
		cmdCtx.MarkFailed(msg)
		logger.Error("CLIChannel", ch.logTarget(), "%s", msg)
		return fmt.Errorf("%w: %s", ErrPaginationLimitExceeded, msg)
	}
	logger.Debug("CLIChannel", ch.logTarget(), "[自动翻页] 发送续页字节 (count=%d)", cmdCtx.PaginationCount)
	if err := ch.transport.WriteRaw(pagerBytes); err != nil {
		ch.markTaintedLocked("pager_write_failed")
		cmdCtx.MarkFailed(fmt.Sprintf("发送翻页字节失败: %v", err))
		logger.Error("CLIChannel", ch.logTarget(), "发送翻页字节失败: count=%d err=%v", cmdCtx.PaginationCount, err)
		return fmt.Errorf("%w: %v", ErrTransportIO, err)
	}
	return nil
}

func (ch *CLIChannel) tryRecoverPromptLocked(ctx context.Context, allowHostChange bool, wait time.Duration) bool {
	if wait <= 0 {
		wait = 2 * time.Second
	}

	start := time.Now()
	timer := time.NewTimer(wait)
	defer stopAndDrainTimer(timer)
	replayer := terminal.NewReplayer(ch.ptyWidth)
	for {
		select {
		case <-ctx.Done():
			logger.Warn("CLIChannel", ch.logTarget(), "回收提示符失败: reason=context_canceled elapsed=%v", time.Since(start))
			return false
		case <-timer.C:
			logger.Warn("CLIChannel", ch.logTarget(), "回收提示符失败: reason=timeout elapsed=%v", time.Since(start))
			return false
		case <-ch.transport.Done():
			logger.Warn("CLIChannel", ch.logTarget(), "回收提示符失败: reason=transport_closed elapsed=%v", time.Since(start))
			return false
		case chunk, ok := <-ch.transport.ReadCh():
			if !ok {
				logger.Warn("CLIChannel", ch.logTarget(), "回收提示符失败: reason=stream_closed elapsed=%v", time.Since(start))
				return false
			}
			if len(chunk.Data) > 0 {
				events := replayer.Process(string(chunk.Data))
				newLines := collectCommittedLines(events)
				for _, line := range newLines {
					if okP, p := ch.matchPrompt(line, allowHostChange); okP {
						ch.updatePromptState(p, false)
						logger.Debug("CLIChannel", ch.logTarget(), "回收提示符成功: prompt=%q elapsed=%v", p, time.Since(start))
						return true
					}
				}
				if okP, p := ch.matchPrompt(replayer.ActiveLine(), allowHostChange); okP {
					ch.updatePromptState(p, false)
					logger.Debug("CLIChannel", ch.logTarget(), "回收提示符成功: prompt=%q elapsed=%v", p, time.Since(start))
					return true
				}
			}
			if chunk.Err != nil {
				logger.Warn("CLIChannel", ch.logTarget(), "回收提示符失败: reason=read_error err=%v elapsed=%v", chunk.Err, time.Since(start))
				return false
			}
		}
	}
}
