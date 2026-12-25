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
	ConfirmPolicy  string // auto_yes | auto_no | ask_user | off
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

	ch.mu.Lock()
	defer ch.mu.Unlock()

	if err := ch.checkSendable(); err != nil {
		return nil, err
	}

	cmdToSend, inlineTimeout := parseInlineCommand(rawCmd)
	if strings.ContainsAny(cmdToSend, "\r\n") {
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

	confirmPolicy := strings.ToLower(strings.TrimSpace(opts.ConfirmPolicy))
	if confirmPolicy == "" {
		confirmPolicy = "ask_user"
	}

	allowHostChange := opts.AllowHostChange || isHostnameChangeCommand(cmdToSend)

	cmdCtx := NewCommandContext(opts.Index, rawCmd)
	cmdCtx.SetCommand(cmdToSend)
	cmdCtx.ValidateModel = opts.ValidateModel
	cmdCtx.View = ch.currentView
	cmdCtx.SetMaxBufferSize(ch.rawBufferLimitBytes)
	if inlineTimeout > 0 {
		cmdCtx.SetCustomTimeout(inlineTimeout)
	}

	// Fresh Replayer per command guarantees zero residual prompt text in lineBuf.
	replayer := terminal.NewReplayer(ch.ptyWidth)

	logger.Info("CLIChannel", ch.logTarget(), ">>> [发送命令]: %s", cmdToSend)
	if err := ch.transport.WriteCommand(cmdToSend); err != nil {
		ch.markTaintedLocked("write_failed")
		cmdCtx.MarkFailed(fmt.Sprintf("发送命令失败: %v", err))
		res := cmdCtx.ToResult()
		res.Outcome = OutcomeUncertain
		return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %v", ErrTransportIO, err)
	}

	totalTimer := time.NewTimer(totalTimeout)
	idleTimer := time.NewTimer(idleTimeout)
	defer stopAndDrainTimer(totalTimer)
	defer stopAndDrainTimer(idleTimer)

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
		if ch.confirmQuiescence < 0 {
			// Negative quiescence fires immediately (useful for deterministic unit tests).
			immediate := make(chan time.Time, 1)
			immediate <- time.Now()
			confirmTimerCh = immediate
			return
		}
		confirmTimer = time.NewTimer(time.Duration(ch.confirmQuiescence) * time.Millisecond)
		confirmTimerCh = confirmTimer.C
	}

	resetIdle := func() {
		stopAndDrainTimer(idleTimer)
		idleTimer.Reset(idleTimeout)
	}

	pauseTimers := func() {
		stopAndDrainTimer(totalTimer)
		stopAndDrainTimer(idleTimer)
	}

	resumeTimers := func() {
		stopAndDrainTimer(totalTimer)
		totalTimer.Reset(totalTimeout)
		stopAndDrainTimer(idleTimer)
		idleTimer.Reset(idleTimeout)
	}

	for !completed {
		select {
		case <-ctx.Done():
			ch.markTaintedLocked("context_canceled")
			cmdCtx.MarkFailed("上下文取消")
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			return &CommandExchange{Result: res, NewView: ch.currentView}, ctx.Err()

		case <-totalTimer.C:
			ch.markTaintedLocked("command_total_timeout")
			msg := fmt.Sprintf("命令 %q 超过总超时 %v", cmdToSend, totalTimeout)
			cmdCtx.MarkFailed(msg)
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %s", ErrCommandTotalTimeout, msg)

		case <-idleTimer.C:
			ch.markTaintedLocked("command_idle_timeout")
			msg := fmt.Sprintf("命令 %q 超过空闲读超时 %v", cmdToSend, idleTimeout)
			cmdCtx.MarkFailed(msg)
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %s", ErrCommandIdleTimeout, msg)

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

			// Pause both timers while waiting for policy/human decision.
			pauseTimers()

			answer := ConfirmAnswerAbort
			switch confirmPolicy {
			case "auto_yes":
				answer = ConfirmAnswerYes
			case "auto_no":
				answer = ConfirmAnswerNo
			case "off":
				resumeTimers()
				continue
			case "ask_user":
				fallthrough
			default:
				if opts.ConfirmHandler != nil {
					answer = opts.ConfirmHandler(ctx, prompt, ch.currentView)
				} else {
					answer = ConfirmAnswerAbort
				}
			}

			if ctx.Err() != nil {
				ch.markTaintedLocked("confirm_context_canceled")
				cmdCtx.MarkFailed("交互确认期间上下文取消")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				return &CommandExchange{Result: res, NewView: ch.currentView}, ctx.Err()
			}

			switch answer {
			case ConfirmAnswerYes:
				logger.Info("CLIChannel", ch.logTarget(), ">>> [应答确认提示]: Y (%q)", prompt)
				if err := ch.transport.WriteRaw([]byte("Y\n")); err != nil {
					ch.markTaintedLocked("confirm_write_failed")
					cmdCtx.MarkFailed(fmt.Sprintf("发送确认应答失败: %v", err))
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %v", ErrTransportIO, err)
				}
				replayer.ClearActiveLine()
				resumeTimers()

			case ConfirmAnswerNo:
				logger.Info("CLIChannel", ch.logTarget(), ">>> [应答确认提示]: N (%q)", prompt)
				if err := ch.transport.WriteRaw([]byte("N\n")); err != nil {
					ch.markTaintedLocked("confirm_write_failed")
					cmdCtx.MarkFailed(fmt.Sprintf("发送确认应答失败: %v", err))
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %v", ErrTransportIO, err)
				}
				replayer.ClearActiveLine()
				resumeTimers()

			case ConfirmAnswerAbort:
				logger.Warn("CLIChannel", ch.logTarget(), "交互确认被拒绝/中止，发送 N 并尝试回收提示符: %q", prompt)
				_ = ch.transport.WriteRaw([]byte("N\n"))
				replayer.ClearActiveLine()
				if !ch.tryRecoverPromptLocked(ctx, allowHostChange, 2*time.Second) {
					ch.markTaintedLocked("confirm_aborted_unrecovered")
				}
				cmdCtx.MarkFailed(fmt.Sprintf("交互确认被拒绝: %s", prompt))
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				if ch.tainted {
					return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %s", ErrConfirmRejected, prompt)
				}
				res.Outcome = OutcomeBlocked
				return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %s", ErrConfirmRejected, prompt)
			}

		case <-ch.transport.Done():
			ch.markTaintedLocked("transport_closed")
			cmdCtx.MarkFailed("读取流意外关闭")
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			return &CommandExchange{Result: res, NewView: ch.currentView}, ErrTransportClosed

		case chunk, ok := <-ch.transport.ReadCh():
			// New bytes arrived: any pending tail confirm prompt was not quiescent.
			cancelConfirmTimer()

			if !ok {
				ch.markTaintedLocked("stream_closed")
				cmdCtx.MarkFailed("读取流意外关闭")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				return &CommandExchange{Result: res, NewView: ch.currentView}, ErrTransportClosed
			}

			if len(chunk.Data) > 0 {
				resetIdle()
				rawBytesSeen += len(chunk.Data)
				cmdCtx.AppendRawData(chunk.Data)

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
					if ch.matcher.IsPaginationPrompt(line) {
						if rawBytesSeen != lastPagerOffset {
							if err := ch.handlePagerLocked(cmdCtx); err != nil {
								res := cmdCtx.ToResult()
								res.Outcome = OutcomeUncertain
								return &CommandExchange{Result: res, NewView: ch.currentView}, err
							}
							lastPagerOffset = rawBytesSeen
						}
						continue
					}
					if okPrompt, prompt := ch.recognizer.Match(line, allowHostChange); okPrompt {
						completed = true
						matchedPrompt = prompt
						break
					}
					cmdCtx.AddNormalizedLine(line)
				}

				// 2. If still running, inspect active line (pager -> strict prompt -> confirm).
				if !completed && activeUpdated {
					active := replayer.ActiveLine()
					if ch.matcher.IsPaginationPrompt(active) {
						if rawBytesSeen != lastPagerOffset {
							if err := ch.handlePagerLocked(cmdCtx); err != nil {
								res := cmdCtx.ToResult()
								res.Outcome = OutcomeUncertain
								return &CommandExchange{Result: res, NewView: ch.currentView}, err
							}
							lastPagerOffset = rawBytesSeen
							// Clear pager residue so subsequent "\rshort\n" never turns into "shortMore ----".
							replayer.ClearActiveLine()
						}
					} else if okPrompt, prompt := ch.recognizer.Match(active, allowHostChange); okPrompt {
						completed = true
						matchedPrompt = prompt
					} else if confirmPolicy != "off" {
						if okConfirm, confirmPrompt := ch.matcher.CheckConfirmPrompt(active); okConfirm {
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
						return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %v", ErrTransportClosed, chunk.Err)
					}
					cmdCtx.MarkFailed(fmt.Sprintf("读取错误: %v", chunk.Err))
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %v", ErrTransportIO, chunk.Err)
				}
			}
		}
	}

	// Prompt returned cleanly: update session prompt/view state.
	ch.lastPrompt = matchedPrompt
	ch.currentView = matcher.ResolveView(ch.vendor, matchedPrompt)
	if allowHostChange && matchedPrompt != "" {
		ch.recognizer.Calibrate(matchedPrompt)
	}
	if trailingErr != nil {
		// The command finished cleanly before EOF/error, but mark transport tainted for future calls.
		ch.markTaintedLocked("eof_after_prompt")
	}

	// Post-command pure error analysis over the complete echo-stripped output.
	effectiveLines := cmdCtx.EffectiveLines()
	critErr, warnings := matcher.AnalyzeOutputErrors(ch.matcher, effectiveLines)
	for _, w := range warnings {
		logger.Warn("CLIChannel", ch.logTarget(), "[告警放行] %s: %s", w.Rule.Name, w.Rule.Message)
	}

	if critErr != nil {
		errMsg := fmt.Sprintf("%s: %s", critErr.Rule.Name, critErr.Line)
		cmdCtx.MarkFailed(errMsg)
		cmdCtx.MarkPromptMatched()
		res := cmdCtx.ToResult()
		res.Outcome = OutcomeDeviceError
		return &CommandExchange{
			Result:        res,
			CriticalError: critErr,
			Warnings:      warnings,
			Prompt:        matchedPrompt,
			NewView:       ch.currentView,
		}, nil
	}

	cmdCtx.MarkCompleted()
	res := cmdCtx.ToResult()
	res.Outcome = OutcomeApplied
	return &CommandExchange{
		Result:   res,
		Warnings: warnings,
		Prompt:   matchedPrompt,
		NewView:  ch.currentView,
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

	ch.mu.Lock()
	defer ch.mu.Unlock()

	if err := ch.checkSendable(); err != nil {
		return nil, err
	}
	if timeout <= 0 {
		timeout = 30 * time.Second
	}

	cmdCtx := NewCommandContext(0, steps[0].Command)
	cmdCtx.SetCommand(steps[0].Command)
	cmdCtx.View = ch.currentView
	cmdCtx.SetMaxBufferSize(ch.rawBufferLimitBytes)

	replayer := terminal.NewReplayer(ch.ptyWidth)
	timer := time.NewTimer(timeout)
	defer stopAndDrainTimer(timer)

	var matchedPrompt string
	for i, step := range steps {
		if strings.ContainsAny(step.Command, "\r\n") {
			return nil, fmt.Errorf("%w: 交互步骤包含非法换行符", ErrInvalidCommandInput)
		}
		if err := ch.transport.WriteCommand(step.Command); err != nil {
			ch.markTaintedLocked("interactive_write_failed")
			cmdCtx.MarkFailed(fmt.Sprintf("发送交互步骤 %d 失败: %v", i, err))
			res := cmdCtx.ToResult()
			res.Outcome = OutcomeUncertain
			return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %v", ErrTransportIO, err)
		}

		matchedStep := false
		for !matchedStep {
			select {
			case <-ctx.Done():
				ch.markTaintedLocked("interactive_canceled")
				cmdCtx.MarkFailed("上下文取消")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				return &CommandExchange{Result: res, NewView: ch.currentView}, ctx.Err()
			case <-timer.C:
				ch.markTaintedLocked("interactive_timeout")
				cmdCtx.MarkFailed("交互命令超时")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: 交互步骤 %d 超时", ErrCommandTotalTimeout, i)
			case <-ch.transport.Done():
				ch.markTaintedLocked("interactive_closed")
				cmdCtx.MarkFailed("读取流意外关闭")
				res := cmdCtx.ToResult()
				res.Outcome = OutcomeUncertain
				return &CommandExchange{Result: res, NewView: ch.currentView}, ErrTransportClosed
			case chunk, ok := <-ch.transport.ReadCh():
				if !ok {
					ch.markTaintedLocked("interactive_stream_closed")
					cmdCtx.MarkFailed("读取流意外关闭")
					res := cmdCtx.ToResult()
					res.Outcome = OutcomeUncertain
					return &CommandExchange{Result: res, NewView: ch.currentView}, ErrTransportClosed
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
							if okP, p := ch.recognizer.Match(line, false); okP {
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
							if okP, p := ch.recognizer.Match(active, false); okP {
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
					return &CommandExchange{Result: res, NewView: ch.currentView}, fmt.Errorf("%w: %v", ErrTransportIO, chunk.Err)
				}
			}
		}
	}

	if matchedPrompt != "" {
		ch.lastPrompt = matchedPrompt
		ch.currentView = matcher.ResolveView(ch.vendor, matchedPrompt)
	}
	cmdCtx.MarkCompleted()
	res := cmdCtx.ToResult()
	res.Outcome = OutcomeApplied
	return &CommandExchange{Result: res, Prompt: matchedPrompt, NewView: ch.currentView}, nil
}

func (ch *CLIChannel) handlePagerLocked(cmdCtx *CommandContext) error {
	cmdCtx.IncrementPagination()
	if ch.maxPaginationCount > 0 && cmdCtx.PaginationCount > ch.maxPaginationCount {
		ch.markTaintedLocked("pagination_limit_exceeded")
		msg := fmt.Sprintf("分页次数超限: current=%d limit=%d", cmdCtx.PaginationCount, ch.maxPaginationCount)
		cmdCtx.MarkFailed(msg)
		return fmt.Errorf("%w: %s", ErrPaginationLimitExceeded, msg)
	}
	logger.Debug("CLIChannel", ch.logTarget(), "[自动翻页] 发送续页字节 (count=%d)", cmdCtx.PaginationCount)
	if err := ch.transport.WriteRaw(ch.pagerContinueBytes); err != nil {
		ch.markTaintedLocked("pager_write_failed")
		cmdCtx.MarkFailed(fmt.Sprintf("发送翻页字节失败: %v", err))
		return fmt.Errorf("%w: %v", ErrTransportIO, err)
	}
	return nil
}

func (ch *CLIChannel) tryRecoverPromptLocked(ctx context.Context, allowHostChange bool, wait time.Duration) bool {
	if wait <= 0 {
		wait = 2 * time.Second
	}
	timer := time.NewTimer(wait)
	defer stopAndDrainTimer(timer)
	replayer := terminal.NewReplayer(ch.ptyWidth)
	for {
		select {
		case <-ctx.Done():
			return false
		case <-timer.C:
			return false
		case <-ch.transport.Done():
			return false
		case chunk, ok := <-ch.transport.ReadCh():
			if !ok {
				return false
			}
			if len(chunk.Data) > 0 {
				events := replayer.Process(string(chunk.Data))
				newLines := collectCommittedLines(events)
				for _, line := range newLines {
					if okP, p := ch.recognizer.Match(line, allowHostChange); okP {
						ch.lastPrompt = p
						ch.currentView = matcher.ResolveView(ch.vendor, p)
						return true
					}
				}
				if okP, p := ch.recognizer.Match(replayer.ActiveLine(), allowHostChange); okP {
					ch.lastPrompt = p
					ch.currentView = matcher.ResolveView(ch.vendor, p)
					return true
				}
			}
			if chunk.Err != nil {
				return false
			}
		}
	}
}
