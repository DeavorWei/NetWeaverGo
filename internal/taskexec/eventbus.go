package taskexec

import (
	"context"
	"log"
	"sort"
	"sync"
	"time"
)

// SubscriptionID 订阅标识
type SubscriptionID int64

// DefaultEmitSyncTimeout EmitSync 默认超时时间
const DefaultEmitSyncTimeout = 5 * time.Second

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
	syncSem  chan struct{} // 串行化 EmitSync，避免多并发事件交错导致 runSeq 与 DB 投影乱序
	buffer   chan *TaskEvent
	ctx      context.Context
	cancel   context.CancelFunc
	wg       sync.WaitGroup // 等待 goroutine 退出
	started  bool
	closed   bool
}

// NewEventBus 创建事件总线
func NewEventBus(bufferSize int) *EventBus {
	ctx, cancel := context.WithCancel(context.Background())
	return &EventBus{
		handlers: make(map[SubscriptionID]EventHandler),
		nextID:   0,
		syncSem:  make(chan struct{}, 1),
		buffer:   make(chan *TaskEvent, bufferSize),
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
		// 缓冲区满，丢弃最旧的事件
		select {
		case <-b.buffer:
			select {
			case <-b.ctx.Done():
				return
			case b.buffer <- event:
			default:
			}
		default:
		}
	}
}

// EmitSync 同步发送事件（严格串行调用处理器，带超时保护）
func (b *EventBus) EmitSync(event *TaskEvent) {
	if event == nil {
		return
	}

	b.mu.RLock()
	if b.closed {
		b.mu.RUnlock()
		return
	}
	handlers := b.snapshotHandlersLocked()
	if len(handlers) == 0 {
		b.mu.RUnlock()
		return
	}
	// 在读锁内登记 WaitGroup，消除与 Stop() 中 wg.Wait() 的并发 Add/Wait 竞态
	b.wg.Add(1)
	b.mu.RUnlock()

	timer := time.NewTimer(DefaultEmitSyncTimeout)
	defer timer.Stop()

	// 获取串行信号量，确保 runSeq 分配、DB 持久化与 UI 推送按同一顺序执行
	select {
	case b.syncSem <- struct{}{}:
	case <-timer.C:
		b.wg.Done()
		log.Printf("[EventBus] EmitSync timeout waiting for previous event after %v, runID=%s", DefaultEmitSyncTimeout, event.RunID)
		return
	case <-b.ctx.Done():
		b.wg.Done()
		return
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
		// 正常完成
	case <-timer.C:
		log.Printf("[EventBus] EmitSync timeout after %v, runID=%s", DefaultEmitSyncTimeout, event.RunID)
	case <-b.ctx.Done():
		// EventBus 已关闭
	}
}

// Start 启动事件分发
func (b *EventBus) Start() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.started || b.closed {
		return
	}
	b.started = true
	b.wg.Add(1)
	go b.dispatchLoop()
}

// Stop 停止事件总线
func (b *EventBus) Stop() {
	b.mu.Lock()
	if b.closed {
		b.mu.Unlock()
		return
	}
	b.closed = true
	b.mu.Unlock()

	b.cancel()

	// 等待所有 dispatch / handler / EmitSync 受控 goroutine 退出（带超时保护）
	done := make(chan struct{})
	go func() {
		b.wg.Wait()
		close(done)
	}()

	select {
	case <-done:
		// 正常退出
	case <-time.After(5 * time.Second):
		log.Printf("[EventBus] Stop timeout, some handlers may still be running")
	}
}

// dispatchLoop 事件分发循环
// 说明：这里必须按订阅顺序串行执行处理器，避免 SnapshotHub/Bridge 出现跨处理器乱序。
func (b *EventBus) dispatchLoop() {
	defer b.wg.Done()
	for {
		select {
		case <-b.ctx.Done():
			return
		case event := <-b.buffer:
			if event == nil || b.isClosed() {
				continue
			}
			handlers := b.snapshotHandlers()
			for _, handler := range handlers {
				if b.isClosed() {
					return
				}
				b.safeInvokeHandler(handler, event)
			}
		}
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
			log.Printf("[EventBus] handler panic recovered: %v", r)
		}
	}()
	handler(event)
}

func (b *EventBus) isClosed() bool {
	b.mu.RLock()
	defer b.mu.RUnlock()
	return b.closed
}
