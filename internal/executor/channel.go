package executor

import (
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/connutil"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/matcher"
)

// DefaultMaxPaginationCount limits automatic pager continuations per command.
const DefaultMaxPaginationCount = 100

// DefaultConfirmQuiescence is the quiet window after an active line matches a
// confirm pattern before we treat it as a real interactive prompt.
const DefaultConfirmQuiescence = 80

// DefaultInitWakeupDelay is how long Open() waits for a banner/prompt before
// sending a single empty newline to wake a silent CLI session.
const DefaultInitWakeupDelay = 2000

// CLIChannelConfig configures a lockstep CLIChannel.
type CLIChannelConfig struct {
	Transport           *connutil.StreamTransport
	Matcher             *matcher.StreamMatcher
	Vendor              string
	PTYWidth            int
	PagerContinueBytes  []byte
	MaxPaginationCount  int
	RawBufferLimitBytes int
	ConfirmQuiescenceMs int // 0 uses DefaultConfirmQuiescence; negative disables quiescence wait (immediate trigger in tests).
	InitWakeupDelayMs   int // 0 uses DefaultInitWakeupDelay.
	OnNormalizedLines   func([]string)
	DeviceIP            string
	RunID               string
}

// CLIChannel provides a strict half-duplex lockstep CLI transport abstraction
// modeled after Scrapligo/Netmiko:
//   - No global event-driven state machine.
//   - Every SendCommand starts with a clean per-command terminal Replayer.
//   - Errors are analyzed ONLY AFTER the device returns to its prompt, so the
//     stream is guaranteed clean and synchronized before control returns.
//   - Any timeout, cancellation, transport failure, or unrecovered abort marks
//     the channel tainted and blocks all subsequent sends.
type CLIChannel struct {
	// L-07 修复：拆分双锁，严守唯一锁序 execMu -> stateMu：
	// - execMu 仅序列化 Open / SendCommand / SendInteractive 的半双工命令流；
	// - stateMu 仅保护短临界元数据与 Close()/MarkTainted()，确保等待人工确认期间 IsHealthy/CurrentView/Close 零阻塞。
	execMu  sync.Mutex
	stateMu sync.RWMutex

	transport  *connutil.StreamTransport
	matcher    *matcher.StreamMatcher
	recognizer *matcher.PromptRecognizer
	vendor     string
	ptyWidth   int

	pagerContinueBytes  []byte
	maxPaginationCount  int
	rawBufferLimitBytes int
	confirmQuiescence   int
	initWakeupDelay     int

	onNormalizedLines func([]string)
	deviceIP          string
	runID             string

	opened      bool
	tainted     bool
	taintReason string
	currentView matcher.View
	lastPrompt  string
}

// NewCLIChannel creates a new lockstep CLIChannel.
func NewCLIChannel(cfg CLIChannelConfig) *CLIChannel {
	m := cfg.Matcher
	if m == nil {
		m = matcher.NewStreamMatcher()
	}
	width := cfg.PTYWidth
	if width <= 0 {
		width = 80
	}
	pagerBytes := []byte(" ")
	if len(cfg.PagerContinueBytes) > 0 {
		pagerBytes = append([]byte(nil), cfg.PagerContinueBytes...)
	}
	maxPager := cfg.MaxPaginationCount
	if maxPager <= 0 {
		maxPager = DefaultMaxPaginationCount
	}
	rawLimit := cfg.RawBufferLimitBytes
	if rawLimit <= 0 {
		rawLimit = MaxRawBufferSize
	}
	quiescence := cfg.ConfirmQuiescenceMs
	if quiescence == 0 {
		quiescence = DefaultConfirmQuiescence
	}
	wakeupDelay := cfg.InitWakeupDelayMs
	if wakeupDelay == 0 {
		wakeupDelay = DefaultInitWakeupDelay
	}
	vendor := strings.TrimSpace(cfg.Vendor)

	return &CLIChannel{
		transport:           cfg.Transport,
		matcher:             m,
		recognizer:          matcher.NewPromptRecognizer(m, vendor),
		vendor:              vendor,
		ptyWidth:            width,
		pagerContinueBytes:  pagerBytes,
		maxPaginationCount:  maxPager,
		rawBufferLimitBytes: rawLimit,
		confirmQuiescence:   quiescence,
		initWakeupDelay:     wakeupDelay,
		onNormalizedLines:   cfg.OnNormalizedLines,
		deviceIP:            strings.TrimSpace(cfg.DeviceIP),
		runID:               strings.TrimSpace(cfg.RunID),
		currentView:         matcher.ViewUnknown,
	}
}

// SetMatcher updates the channel's matcher and prompt recognizer.
func (ch *CLIChannel) SetMatcher(m *matcher.StreamMatcher) {
	if ch == nil || m == nil {
		return
	}
	ch.stateMu.Lock()
	defer ch.stateMu.Unlock()
	ch.matcher = m
	ch.recognizer.SetMatcher(m)
}

// SetRawBufferLimitBytes updates the per-command buffer cap.
func (ch *CLIChannel) SetRawBufferLimitBytes(limit int) {
	if ch == nil || limit <= 0 {
		return
	}
	ch.stateMu.Lock()
	defer ch.stateMu.Unlock()
	ch.rawBufferLimitBytes = limit
}

// SetMaxPaginationCount updates the per-command pager continuation cap.
func (ch *CLIChannel) SetMaxPaginationCount(limit int) {
	if ch == nil || limit <= 0 {
		return
	}
	ch.stateMu.Lock()
	defer ch.stateMu.Unlock()
	ch.maxPaginationCount = limit
}

// SetConfirmQuiescenceMs configures the quiet window before firing confirm prompts.
// A negative value disables quiescence delay (fires immediately).
func (ch *CLIChannel) SetConfirmQuiescenceMs(ms int) {
	if ch == nil {
		return
	}
	ch.stateMu.Lock()
	defer ch.stateMu.Unlock()
	ch.confirmQuiescence = ms
}

// SetInitWakeupDelayMs configures the delay before sending a wakeup newline during Open.
func (ch *CLIChannel) SetInitWakeupDelayMs(ms int) {
	if ch == nil {
		return
	}
	ch.stateMu.Lock()
	defer ch.stateMu.Unlock()
	ch.initWakeupDelay = ms
}

// IsOpened reports whether Open() completed prompt calibration.
func (ch *CLIChannel) IsOpened() bool {
	if ch == nil {
		return false
	}
	ch.stateMu.RLock()
	defer ch.stateMu.RUnlock()
	return ch.opened
}

// IsTainted reports whether the channel has been fenced due to an unrecoverable error.
func (ch *CLIChannel) IsTainted() bool {
	if ch == nil {
		return true
	}
	ch.stateMu.RLock()
	defer ch.stateMu.RUnlock()
	return ch.tainted
}

// TaintReason returns the reason the channel was fenced.
func (ch *CLIChannel) TaintReason() string {
	if ch == nil {
		return "nil_channel"
	}
	ch.stateMu.RLock()
	defer ch.stateMu.RUnlock()
	return ch.taintReason
}

// MarkTainted permanently fences this channel against further command dispatch.
func (ch *CLIChannel) MarkTainted(reason string) {
	if ch == nil {
		return
	}
	ch.markTaintedLocked(reason)
}

// IsHealthy reports whether the channel is open, untainted, and backed by an open transport.
func (ch *CLIChannel) IsHealthy() bool {
	if ch == nil {
		return false
	}
	ch.stateMu.RLock()
	opened := ch.opened
	tainted := ch.tainted
	tr := ch.transport
	ch.stateMu.RUnlock()
	return opened && !tainted && tr != nil && !tr.IsClosed()
}

// CurrentView returns the last resolved CLI view (cross-command session state).
func (ch *CLIChannel) CurrentView() matcher.View {
	if ch == nil {
		return matcher.ViewUnknown
	}
	ch.stateMu.RLock()
	defer ch.stateMu.RUnlock()
	if ch.currentView == "" {
		return matcher.ViewUnknown
	}
	return ch.currentView
}

// SetCurrentView updates the channel's view (primarily for tests).
func (ch *CLIChannel) SetCurrentView(v matcher.View) {
	if ch == nil || v == "" {
		return
	}
	ch.stateMu.Lock()
	defer ch.stateMu.Unlock()
	ch.currentView = v
}

// PromptFingerprint returns the calibrated device prompt fingerprint.
func (ch *CLIChannel) PromptFingerprint() string {
	if ch == nil {
		return ""
	}
	ch.stateMu.RLock()
	defer ch.stateMu.RUnlock()
	return ch.recognizer.Fingerprint()
}

// LastPrompt returns the most recent matched prompt line.
func (ch *CLIChannel) LastPrompt() string {
	if ch == nil {
		return ""
	}
	ch.stateMu.RLock()
	defer ch.stateMu.RUnlock()
	return ch.lastPrompt
}

// Close closes the underlying transport and marks the channel tainted.
// 仅获取 stateMu（不与 SendCommand 的 execMu 争锁），可即时打断确认挂起中的会话。
func (ch *CLIChannel) Close() error {
	if ch == nil {
		return nil
	}
	ch.stateMu.Lock()
	ch.tainted = true
	if ch.taintReason == "" {
		ch.taintReason = "closed"
	}
	reason := ch.taintReason
	lastView := ch.currentView
	tr := ch.transport
	ch.stateMu.Unlock()
	logger.Debug("CLIChannel", ch.logTarget(), "关闭CLI通道: reason=%s lastView=%s", reason, lastView)
	if tr != nil {
		if err := tr.Close(); err != nil {
			logger.Warn("CLIChannel", ch.logTarget(), "关闭底层传输通道失败: err=%v", err)
			return err
		}
		return nil
	}
	return nil
}

func (ch *CLIChannel) logTarget() string {
	if ch.deviceIP != "" {
		return ch.deviceIP
	}
	if ch.runID != "" {
		return ch.runID
	}
	return "-"
}

func (ch *CLIChannel) checkSendable() error {
	if ch == nil {
		return fmt.Errorf("%w: channel is nil", ErrSessionTainted)
	}
	ch.stateMu.Lock()
	defer ch.stateMu.Unlock()
	if !ch.opened {
		return fmt.Errorf("%w: channel not opened", ErrSessionTainted)
	}
	if ch.tainted {
		return fmt.Errorf("%w: %s", ErrSessionTainted, ch.taintReason)
	}
	if ch.transport == nil || ch.transport.IsClosed() {
		ch.tainted = true
		ch.taintReason = "transport_closed"
		logger.Warn("CLIChannel", ch.logTarget(), "发送前检测到传输层已关闭，通道标记为 tainted: reason=transport_closed")
		return ErrTransportClosed
	}
	return nil
}

func (ch *CLIChannel) matchPrompt(line string, allowHostChange bool) (bool, string) {
	ch.stateMu.RLock()
	defer ch.stateMu.RUnlock()
	return ch.recognizer.Match(line, allowHostChange)
}

func (ch *CLIChannel) updatePromptState(matchedPrompt string, allowHostChange bool) matcher.View {
	ch.stateMu.Lock()
	defer ch.stateMu.Unlock()
	if matchedPrompt != "" {
		ch.lastPrompt = matchedPrompt
		ch.currentView = matcher.ResolveView(ch.vendor, matchedPrompt)
		if allowHostChange {
			ch.recognizer.Calibrate(matchedPrompt)
		}
	}
	return ch.currentView
}

func stopAndDrainTimer(t *time.Timer) {
	if t == nil {
		return
	}
	if !t.Stop() {
		select {
		case <-t.C:
		default:
		}
	}
}
