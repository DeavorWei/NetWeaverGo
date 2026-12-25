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
	mu sync.Mutex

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
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.matcher = m
	ch.recognizer.SetMatcher(m)
}

// SetRawBufferLimitBytes updates the per-command buffer cap.
func (ch *CLIChannel) SetRawBufferLimitBytes(limit int) {
	if ch == nil || limit <= 0 {
		return
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.rawBufferLimitBytes = limit
}

// SetMaxPaginationCount updates the per-command pager continuation cap.
func (ch *CLIChannel) SetMaxPaginationCount(limit int) {
	if ch == nil || limit <= 0 {
		return
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.maxPaginationCount = limit
}

// SetConfirmQuiescenceMs configures the quiet window before firing confirm prompts.
// A negative value disables quiescence delay (fires immediately).
func (ch *CLIChannel) SetConfirmQuiescenceMs(ms int) {
	if ch == nil {
		return
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.confirmQuiescence = ms
}

// SetInitWakeupDelayMs configures the delay before sending a wakeup newline during Open.
func (ch *CLIChannel) SetInitWakeupDelayMs(ms int) {
	if ch == nil {
		return
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.initWakeupDelay = ms
}

// IsOpened reports whether Open() completed prompt calibration.
func (ch *CLIChannel) IsOpened() bool {
	if ch == nil {
		return false
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	return ch.opened
}

// IsTainted reports whether the channel has been fenced due to an unrecoverable error.
func (ch *CLIChannel) IsTainted() bool {
	if ch == nil {
		return true
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	return ch.tainted
}

// TaintReason returns the reason the channel was fenced.
func (ch *CLIChannel) TaintReason() string {
	if ch == nil {
		return "nil_channel"
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	return ch.taintReason
}

// MarkTainted permanently fences this channel against further command dispatch.
func (ch *CLIChannel) MarkTainted(reason string) {
	if ch == nil {
		return
	}
	ch.mu.Lock()
	if !ch.tainted {
		ch.tainted = true
		ch.taintReason = strings.TrimSpace(reason)
		if ch.taintReason == "" {
			ch.taintReason = "unknown"
		}
		logger.Warn("CLIChannel", ch.logTarget(), "通道已标记为 tainted，拒绝后续命令下发: reason=%s", ch.taintReason)
	}
	ch.mu.Unlock()
}

// IsHealthy reports whether the channel is open, untainted, and backed by an open transport.
func (ch *CLIChannel) IsHealthy() bool {
	if ch == nil {
		return false
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	return ch.opened && !ch.tainted && ch.transport != nil && !ch.transport.IsClosed()
}

// CurrentView returns the last resolved CLI view (cross-command session state).
func (ch *CLIChannel) CurrentView() matcher.View {
	if ch == nil {
		return matcher.ViewUnknown
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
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
	ch.mu.Lock()
	defer ch.mu.Unlock()
	ch.currentView = v
}

// PromptFingerprint returns the calibrated device prompt fingerprint.
func (ch *CLIChannel) PromptFingerprint() string {
	if ch == nil {
		return ""
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	return ch.recognizer.Fingerprint()
}

// LastPrompt returns the most recent matched prompt line.
func (ch *CLIChannel) LastPrompt() string {
	if ch == nil {
		return ""
	}
	ch.mu.Lock()
	defer ch.mu.Unlock()
	return ch.lastPrompt
}

// Close closes the underlying transport and marks the channel tainted.
func (ch *CLIChannel) Close() error {
	if ch == nil {
		return nil
	}
	ch.mu.Lock()
	ch.tainted = true
	if ch.taintReason == "" {
		ch.taintReason = "closed"
	}
	tr := ch.transport
	ch.mu.Unlock()
	if tr != nil {
		return tr.Close()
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
	if !ch.opened {
		return fmt.Errorf("%w: channel not opened", ErrSessionTainted)
	}
	if ch.tainted {
		return fmt.Errorf("%w: %s", ErrSessionTainted, ch.taintReason)
	}
	if ch.transport == nil || ch.transport.IsClosed() {
		ch.tainted = true
		ch.taintReason = "transport_closed"
		return ErrTransportClosed
	}
	return nil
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
