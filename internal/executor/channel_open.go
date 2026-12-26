package executor

import (
	"context"
	"fmt"
	"io"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/matcher"
	"github.com/NetWeaverGo/core/internal/terminal"
)

// OpenConfig configures CLIChannel prompt discovery and calibration.
type OpenConfig struct {
	Timeout time.Duration
}

// Open waits for the device's initial prompt, performs an active newline warmup
// calibration on a brand-new Replayer (clearing all banner/prompt residuals),
// and locks the recognizer's hostname fingerprint and initial CLI view.
//
// Calling Open on an already-opened healthy channel is a no-op (session reuse).
func (ch *CLIChannel) Open(ctx context.Context, cfg OpenConfig) error {
	if ch == nil {
		return fmt.Errorf("%w: channel is nil", ErrSessionTainted)
	}
	if ctx == nil {
		ctx = context.Background()
	}

	ch.execMu.Lock()
	defer ch.execMu.Unlock()

	ch.stateMu.Lock()
	if ch.opened && !ch.tainted && ch.transport != nil && !ch.transport.IsClosed() {
		ch.stateMu.Unlock()
		return nil
	}
	if ch.tainted {
		reason := ch.taintReason
		ch.stateMu.Unlock()
		return fmt.Errorf("%w: %s", ErrSessionTainted, reason)
	}
	if ch.transport == nil {
		ch.tainted = true
		ch.taintReason = "nil_transport"
		ch.stateMu.Unlock()
		return fmt.Errorf("%w: nil transport", ErrTransportClosed)
	}
	initWakeupDelay := ch.initWakeupDelay
	ch.stateMu.Unlock()

	timeout := cfg.Timeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}

	ch.transport.Start()

	totalTimer := time.NewTimer(timeout)
	defer stopAndDrainTimer(totalTimer)

	// Phase A: wait for initial prompt (with optional single wakeup newline).
	wakeupSent := false
	var wakeupTimer *time.Timer
	var wakeupCh <-chan time.Time
	if initWakeupDelay > 0 {
		wakeupTimer = time.NewTimer(time.Duration(initWakeupDelay) * time.Millisecond)
		wakeupCh = wakeupTimer.C
		defer stopAndDrainTimer(wakeupTimer)
	}

	initPrompt, err := ch.awaitInitialPrompt(ctx, totalTimer.C, wakeupCh, &wakeupSent)
	if err != nil {
		return err
	}
	if wakeupTimer != nil {
		stopAndDrainTimer(wakeupTimer)
	}
	logger.Debug("CLIChannel", ch.logTarget(), "Open Phase A 检测到初始提示符: %q", initPrompt)

	// Phase B: send a warmup empty line and calibrate on a BRAND-NEW Replayer
	// so trailing spaces or banner residue from Phase A can NEVER trigger a fake warmup.
	if err := ch.transport.WriteCommand(""); err != nil {
		ch.markTaintedLocked("open_warmup_write_failed")
		return fmt.Errorf("%w: 发送预热空行失败: %v", ErrTransportIO, err)
	}

	calibratedPrompt, err := ch.awaitCalibrationPrompt(ctx, totalTimer.C)
	if err != nil {
		return err
	}

	ch.stateMu.Lock()
	if ch.tainted || ch.transport == nil || ch.transport.IsClosed() {
		reason := ch.taintReason
		closed := ch.transport == nil || ch.transport.IsClosed()
		ch.stateMu.Unlock()
		if closed {
			return ErrTransportClosed
		}
		return fmt.Errorf("%w: %s", ErrSessionTainted, reason)
	}
	ch.recognizer.Calibrate(calibratedPrompt)
	ch.lastPrompt = calibratedPrompt
	ch.currentView = matcher.ResolveView(ch.vendor, calibratedPrompt)
	ch.opened = true
	hostID := ch.recognizer.HostIdentity()
	view := ch.currentView
	ch.stateMu.Unlock()
	logger.Debug("CLIChannel", ch.logTarget(), "Open Phase B 校准完成: prompt=%q host=%q view=%s",
		calibratedPrompt, hostID, view)
	return nil
}

func (ch *CLIChannel) awaitInitialPrompt(
	ctx context.Context,
	deadlineCh <-chan time.Time,
	wakeupCh <-chan time.Time,
	wakeupSent *bool,
) (string, error) {
	replayer := terminal.NewReplayer(ch.ptyWidth)
	for {
		select {
		case <-ctx.Done():
			ch.markTaintedLocked("open_canceled")
			return "", ctx.Err()

		case <-deadlineCh:
			ch.markTaintedLocked("open_timeout")
			return "", fmt.Errorf("%w: 等待初始提示符超时", ErrCommandTotalTimeout)

		case <-wakeupCh:
			wakeupCh = nil
			if !*wakeupSent {
				*wakeupSent = true
				logger.Debug("CLIChannel", ch.logTarget(), "初始等待无提示符，发送唤醒空行")
				if err := ch.transport.WriteCommand(""); err != nil {
					ch.markTaintedLocked("open_wakeup_write_failed")
					return "", fmt.Errorf("%w: 发送唤醒空行失败: %v", ErrTransportIO, err)
				}
			}

		case <-ch.transport.Done():
			ch.markTaintedLocked("open_transport_closed")
			return "", ErrTransportClosed

		case chunk, ok := <-ch.transport.ReadCh():
			if !ok {
				ch.markTaintedLocked("open_stream_closed")
				return "", ErrTransportClosed
			}
			if len(chunk.Data) > 0 {
				events := replayer.Process(string(chunk.Data))
				newLines := collectCommittedLines(events)
				if len(newLines) > 0 && ch.onNormalizedLines != nil {
					ch.onNormalizedLines(newLines)
				}
				ch.stateMu.RLock()
				curMatcher := ch.matcher
				ch.stateMu.RUnlock()
				if prompt, found := findStrictPrompt(curMatcher, newLines, replayer.ActiveLine()); found {
					return prompt, nil
				}
			}
			if chunk.Err != nil {
				ch.markTaintedLocked("open_read_error")
				if chunk.Err == io.EOF {
					return "", fmt.Errorf("%w: %v", ErrTransportClosed, chunk.Err)
				}
				return "", fmt.Errorf("%w: %v", ErrTransportIO, chunk.Err)
			}
		}
	}
}

func (ch *CLIChannel) awaitCalibrationPrompt(
	ctx context.Context,
	deadlineCh <-chan time.Time,
) (string, error) {
	replayer := terminal.NewReplayer(ch.ptyWidth)
	for {
		select {
		case <-ctx.Done():
			ch.markTaintedLocked("open_warmup_canceled")
			return "", ctx.Err()

		case <-deadlineCh:
			ch.markTaintedLocked("open_warmup_timeout")
			return "", fmt.Errorf("%w: 等待预热校准提示符超时", ErrCommandTotalTimeout)

		case <-ch.transport.Done():
			ch.markTaintedLocked("open_warmup_closed")
			return "", ErrTransportClosed

		case chunk, ok := <-ch.transport.ReadCh():
			if !ok {
				ch.markTaintedLocked("open_warmup_stream_closed")
				return "", ErrTransportClosed
			}
			if len(chunk.Data) > 0 {
				events := replayer.Process(string(chunk.Data))
				newLines := collectCommittedLines(events)
				if len(newLines) > 0 && ch.onNormalizedLines != nil {
					ch.onNormalizedLines(newLines)
				}
				ch.stateMu.RLock()
				curMatcher := ch.matcher
				ch.stateMu.RUnlock()
				if prompt, found := findStrictPrompt(curMatcher, newLines, replayer.ActiveLine()); found {
					return prompt, nil
				}
			}
			if chunk.Err != nil {
				ch.markTaintedLocked("open_warmup_read_error")
				if chunk.Err == io.EOF {
					return "", fmt.Errorf("%w: %v", ErrTransportClosed, chunk.Err)
				}
				return "", fmt.Errorf("%w: %v", ErrTransportIO, chunk.Err)
			}
		}
	}
}

func (ch *CLIChannel) markTaintedLocked(reason string) {
	ch.stateMu.Lock()
	if !ch.tainted {
		ch.tainted = true
		ch.taintReason = strings.TrimSpace(reason)
		if ch.taintReason == "" {
			ch.taintReason = "unknown"
		}
		tReason := ch.taintReason
		ch.stateMu.Unlock()
		logger.Warn("CLIChannel", ch.logTarget(), "通道已标记为 tainted: reason=%s", tReason)
		return
	}
	ch.stateMu.Unlock()
}

func collectCommittedLines(events []terminal.LineEvent) []string {
	var lines []string
	for _, ev := range events {
		if ev.Type == terminal.EventLineCommitted {
			lines = append(lines, ev.Line)
		}
	}
	return lines
}

func findStrictPrompt(m *matcher.StreamMatcher, lines []string, activeLine string) (string, bool) {
	if trimmed := strings.TrimSpace(activeLine); trimmed != "" && m.IsPromptStrict(trimmed) {
		return matcher.ExtractPromptHint(trimmed), true
	}
	for i := len(lines) - 1; i >= 0; i-- {
		if trimmed := strings.TrimSpace(lines[i]); trimmed != "" && m.IsPromptStrict(trimmed) {
			return matcher.ExtractPromptHint(trimmed), true
		}
	}
	return "", false
}
