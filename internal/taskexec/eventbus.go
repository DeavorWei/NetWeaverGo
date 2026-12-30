package taskexec

import (
	"context"
	"errors"
	"fmt"
	"runtime/debug"
	"sort"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/metrics"
)

// SubscriptionID 订阅标识
type SubscriptionID int64

// DefaultEmitSyncTimeout EmitSync 默认超时时间
const DefaultEmitSyncTimeout = 5 * time.Second

// ErrEmitSyncTimeout 表示同步事件派发超时。
var ErrEmitSyncTimeout = errors.New("eventbus EmitSync timeout")

// ErrEventBusClosed 表示事件总线已关闭。
var ErrEventBusClosed = errors.New("eventbus is closed")

// TaskEvent 统一任务事件
type TaskEvent struct {
	ID        string                 `json:"id"`
	RunID     string                 `json:"runId"`
	StageID   string                 `json:"stageId,omitempty"`
	UnitID    string                 `json:"unitId,omitempty"`
	Type      EventType              `json:"type"`
	Level     EventLevel             `json:"level"`
	Message   string                 `json:"message"`
	Payload   map[string]interface{} `json:"payload,omitempty"`
	Timestamp time.Time              `json:"timestamp"`
}

// NewTaskEvent 创建任务事件
func NewTaskEvent(runID string, eventType EventType, message string) *TaskEvent {
	return &TaskEvent{
		ID:        newEventID(),
		RunID:     runID,
		Type:      eventType,
		Level:     EventLevelInfo,
		Message:   message,
		Timestamp: time.Now(),
	}
}

// WithStage 设置StageID
func (e *TaskEvent) WithStage(stageID string) *TaskEvent {
	e.StageID = stageID
	return e
}

// WithUnit 设置UnitID
func (e *TaskEvent) WithUnit(unitID string) *TaskEvent {
	e.UnitID = unitID
	return e
}

// WithLevel 设置事件级别
func (e *TaskEvent) WithLevel(level EventLevel) *TaskEvent {
	e.Level = level
	return e
}

// WithPayload 设置负载
func (e *TaskEvent) WithPayload(key string, value interface{}) *TaskEvent {
	if e.Payload == nil {
		e.Payload = make(map[string]interface{})
	}
	e.Payload[key] = value
	return e
}

// EventHandler 事件处理器
type EventHandler func(event *TaskEvent)

// EventBus 事件总线
type EventBus struct {
	handlers map[SubscriptionID]EventHandler
	nextID   SubscriptionID
	mu       sync.RWMutex
	syncSem  chan struct{} // 统一串行化 EmitSync 与 dispatchLoop，确保 runSeq、DB 投影与 UI 增量严格有序
	buffer   chan *TaskEvent
	flushCh  chan chan struct{}
	loopDone chan struct{} // dispatchLoop 完成残余排空退出后关闭，杜绝 Flush/Stop 并发竞态挂起
	ctx      context.Context
	cancel   context.CancelFunc
	wg       sync.WaitGroup // 等待 goroutine 退出
	started  bool
	closed   bool
	dropped  atomic.Uint64
}

// NewEventBus 创建事件总线
func NewEventBus(bufferSize int) *EventBus {
	ctx, cancel := context.WithCancel(context.Background())
	return &EventBus{
		handlers: make(map[SubscriptionID]EventHandler),
		nextID:   0,
		syncSem:  make(chan struct{}, 1),
		buffer:   make(chan *TaskEvent, bufferSize),
		flushCh:  make(chan chan struct{}, 16),
		ctx:      ctx,
		cancel:   cancel,
	}
}

// Subscribe 订阅事件，返回取消订阅函数
func (b *EventBus) Subscribe(handler EventHandler) func() {
	b.mu.Lock()
	defer b.mu.Unlock()

	id := b.nextID
	b.nextID++
	b.handlers[id] = handler

	return func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		delete(b.handlers, id)
	}
}

// UnsubscribeAll 取消所有订阅
func (b *EventBus) UnsubscribeAll() {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.handlers = make(map[SubscriptionID]EventHandler)
}

// Emit 发送事件
func (b *EventBus) Emit(event *TaskEvent) {
	if event == nil || b.isClosed() {
		return
	}

	select {
	case <-b.ctx.Done():
		return
	case b.buffer <- event:
	default:
		// 缓冲区满，丢弃最旧的事件并记录指标
		select {
		case dropped := <-b.buffer:
			if dropped != nil {
				metrics.Default.Inc(dropped.RunID, "eventbus.dropped", 1)
				if total := b.dropped.Add(1); total == 1 || total%100 == 0 {
					logger.Warn("EventBus", dropped.RunID, "事件总线缓冲区满，丢弃事件: type=%s, totalDropped=%d", dropped.Type, total)
				}
			}
			select {
			case <-b.ctx.Done():
				return
			case b.buffer <- event:
			default:
				metrics.Default.Inc(event.RunID, "eventbus.dropped", 1)
				if total := b.dropped.Add(1); total == 1 || total%100 == 0 {
					logger.Warn("EventBus", event.RunID, "事件总线缓冲区满，丢弃事件: type=%s, totalDropped=%d", event.Type, total)
				}
			}
		default:
			metrics.Default.Inc(event.RunID, "eventbus.dropped", 1)
			if total := b.dropped.Add(1); total == 1 || total%100 == 0 {
				logger.Warn("EventBus", event.RunID, "事件总线缓冲区满，丢弃事件: type=%s, totalDropped=%d", event.Type, total)
			}
		}
	}
}

// IsStarted 返回事件总线异步分发循环是否已启动。
func (b *EventBus) IsStarted() bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.started && !b.closed
}

// EmitSync 同步发送事件（严格串行调用处理器，带超时保护与慢处理指标）
func (b *EventBus) EmitSync(event *TaskEvent) error {
	if event == nil {
		return nil
	}

	b.mu.RLock()
	if b.closed {
		b.mu.RUnlock()
		return ErrEventBusClosed
	}
	handlers := b.snapshotHandlersLocked()
	if len(handlers) == 0 {
		b.mu.RUnlock()
		return nil
	}
	// 在读锁内登记 WaitGroup，消除与 Stop() 中 wg.Wait() 的并发 Add/Wait 竞态
	b.wg.Add(1)
	b.mu.RUnlock()

	start := time.Now()
	timer := time.NewTimer(DefaultEmitSyncTimeout)
	defer timer.Stop()

	// 获取串行信号量，确保 runSeq 分配、DB 持久化与 UI 推送按同一顺序执行
	select {
	case b.syncSem <- struct{}{}:
	case <-timer.C:
		b.wg.Done()
		metrics.Default.Inc(event.RunID, "eventbus.sync_timeout", 1)
		logger.Warn("EventBus", event.RunID, "EmitSync 等待上一事件超时 (%v): type=%s", DefaultEmitSyncTimeout, event.Type)
		return fmt.Errorf("%w waiting for syncSem: runID=%s type=%s", ErrEmitSyncTimeout, event.RunID, event.Type)
	case <-b.ctx.Done():
		b.wg.Done()
		return ErrEventBusClosed
	}

	done := make(chan struct{})
	go func() {
		defer b.wg.Done()
		defer func() { <-b.syncSem }()
		defer close(done)
		for _, handler := range handlers {
			if b.isClosed() {
				return
			}
			b.safeInvokeHandler(handler, event)
		}
	}()

	select {
	case <-done:
		if elapsed := time.Since(start); elapsed > DefaultEmitSyncTimeout/2 {
			metrics.Default.Inc(event.RunID, "eventbus.slow_handler", 1)
			logger.Warn("EventBus", event.RunID, "EmitSync 处理器执行较慢: elapsed=%v, type=%s", elapsed, event.Type)
		}
		return nil
	case <-timer.C:
		metrics.Default.Inc(event.RunID, "eventbus.sync_timeout", 1)
		logger.Warn("EventBus", event.RunID, "EmitSync 超时 (%v): type=%s", DefaultEmitSyncTimeout, event.Type)
		return fmt.Errorf("%w: runID=%s type=%s", ErrEmitSyncTimeout, event.RunID, event.Type)
	case <-b.ctx.Done():
		return ErrEventBusClosed
	}
}

// Start 启动事件分发
func (b *EventBus) Start() {
	b.mu.Lock()
	if b.started || b.closed {
		b.mu.Unlock()
		return
	}
	b.started = true
	b.loopDone = make(chan struct{})
	b.wg.Add(1)
	b.mu.Unlock()
	go b.dispatchLoop()
	logger.Info("EventBus", "-", "事件总线已启动: bufferSize=%d", cap(b.buffer))
}

// Flush 阻塞等待当前已入队到异步 buffer 的所有事件被 dispatchLoop 分发完毕（L-13 顺序屏障）。
// 使用 loopDone（在 dispatchLoop 排空并退出后才关闭）同时避免并发 Stop() 导致的提前返回与永久挂起。
func (b *EventBus) Flush(ctx context.Context) error {
	if b == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	b.mu.RLock()
	started := b.started
	loopDone := b.loopDone
	b.mu.RUnlock()
	if !started || loopDone == nil {
		return nil
	}

	ack := make(chan struct{})
	select {
	case b.flushCh <- ack:
	case <-loopDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}

	select {
	case <-ack:
		return nil
	case <-loopDone:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Stop 停止事件总线（先通过关闭标志停止新事件并排空 buffer，避免静默丢弃已入队事件）
func (b *EventBus) Stop() {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	b.mu.Unlock()

	b.cancel()

	// 等待所有 dispatch（含排空残余 buffer）/ EmitSync 受控 goroutine 退出（带超时保护）
	done := make(chan struct{})
	go func() {
		b.wg.Wait()
		close(done)
	}()

	select {
	case <-done:
		logger.Info("EventBus", "-", "事件总线已停止")
	case <-time.After(5 * time.Second):
		logger.Warn("EventBus", "-", "事件总线停止超时，部分处理器可能仍在运行")
	}
}

// dispatchLoop 事件分发循环
// L-13 修复：通过 syncSem 与 EmitSync 共享互斥串行化，保证异步事件与同步关键事件之间
// 不并发交错、不乱序分配 runSeq 或互相抢夺 SnapshotHub delta；同时支持 Flush 屏障与退出前排空 buffer。
func (b *EventBus) dispatchLoop() {
	defer b.wg.Done()
	defer close(b.loopDone)
	for {
		select {
		case event := <-b.buffer:
			b.dispatchBufferedEvent(event)
		case ack := <-b.flushCh:
			b.drainBufferedEvents()
			close(ack)
		case <-b.ctx.Done():
			b.drainBufferedEvents()
			// 唤醒所有正在等待 Flush 的调用方，避免退出阻塞
			for {
				select {
				case ack := <-b.flushCh:
					close(ack)
				default:
					return
				}
			}
		}
	}
}

func (b *EventBus) drainBufferedEvents() {
	for {
		select {
		case event := <-b.buffer:
			b.dispatchBufferedEvent(event)
		default:
			return
		}
	}
}

func (b *EventBus) dispatchBufferedEvent(event *TaskEvent) {
	if event == nil {
		return
	}
	handlers := b.snapshotHandlers()
	if len(handlers) == 0 {
		return
	}
	b.syncSem <- struct{}{}
	defer func() { <-b.syncSem }()
	for _, handler := range handlers {
		b.safeInvokeHandler(handler, event)
	}
}

func (b *EventBus) snapshotHandlers() []EventHandler {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.snapshotHandlersLocked()
}

func (b *EventBus) snapshotHandlersLocked() []EventHandler {
	if len(b.handlers) == 0 {
		return nil
	}

	ids := make([]SubscriptionID, 0, len(b.handlers))
	for id := range b.handlers {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		return ids[i] < ids[j]
	})

	handlers := make([]EventHandler, 0, len(ids))
	for _, id := range ids {
		h := b.handlers[id]
		if h != nil {
			handlers = append(handlers, h)
		}
	}
	return handlers
}

func (b *EventBus) safeInvokeHandler(handler EventHandler, event *TaskEvent) {
	defer func() {
		if r := recover(); r != nil {
			logger.Error("EventBus", event.RunID, "事件处理器发生 panic: type=%s, stage=%s, unit=%s, panic=%v\n%s",
				event.Type, event.StageID, event.UnitID, r, debug.Stack())
		}
	}()
	handler(event)
}

func (b *EventBus) isClosed() bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.closed
}
