package ui

import (
	"sync"

	deskEvents "github.com/NetWeaverGo/core/internal/desktop/events"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// TaskExecutionEventBridge 统一任务执行事件桥接器
// 负责将 taskexec 内部事件转换为强类型 Wails 批次/生命周期事件发送到前端
type TaskExecutionEventBridge struct {
	eventBus            *taskexec.EventBus
	wailsApp            *application.App
	publisher           *deskEvents.BatchPublisher
	snapshotDeltaGetter func(runID string) (*taskexec.SnapshotDelta, error)
	mu                  sync.RWMutex
	runIDs              map[string]struct{}
	unsubscribeEvt      func()
}

// NewTaskExecutionEventBridge 创建事件桥接器
func NewTaskExecutionEventBridge(
	eventBus *taskexec.EventBus,
	snapshotDeltaGetter func(runID string) (*taskexec.SnapshotDelta, error),
) *TaskExecutionEventBridge {
	return &TaskExecutionEventBridge{
		eventBus:            eventBus,
		snapshotDeltaGetter: snapshotDeltaGetter,
		runIDs:              make(map[string]struct{}),
	}
}

// SetWailsApp 设置Wails应用实例
func (b *TaskExecutionEventBridge) SetWailsApp(app *application.App) {
	var nextPub *deskEvents.BatchPublisher
	if app != nil && app.Event != nil {
		nextPub = deskEvents.NewBatchPublisher(func(topic string, payload any) {
			app.Event.Emit(topic, payload)
		})
	}

	b.mu.Lock()
	oldPub := b.publisher
	b.wailsApp = app
	b.publisher = nextPub
	b.mu.Unlock()

	if oldPub != nil {
		oldPub.Close()
	}
}

// setPublisher 供包内单元测试安全替换 BatchPublisher。
func (b *TaskExecutionEventBridge) setPublisher(pub *deskEvents.BatchPublisher) {
	b.mu.Lock()
	oldPub := b.publisher
	b.publisher = pub
	b.mu.Unlock()

	if oldPub != nil {
		oldPub.Close()
	}
}

// Start 启动事件桥接
func (b *TaskExecutionEventBridge) Start() {
	if b.eventBus == nil {
		logger.Error("TaskExecEventBridge", "-", "事件总线未初始化")
		return
	}

	// 订阅所有任务事件，保存取消函数
	unsubscribe := b.eventBus.Subscribe(b.handleEvent)
	b.mu.Lock()
	oldUnsubscribe := b.unsubscribeEvt
	b.unsubscribeEvt = unsubscribe
	b.mu.Unlock()
	if oldUnsubscribe != nil {
		oldUnsubscribe()
	}
	logger.Info("TaskExecEventBridge", "-", "事件桥接已启动")
}

// Stop 停止事件桥接
func (b *TaskExecutionEventBridge) Stop() {
	b.mu.Lock()
	unsubscribe := b.unsubscribeEvt
	b.unsubscribeEvt = nil
	pub := b.publisher
	b.publisher = nil
	b.wailsApp = nil
	b.mu.Unlock()

	if unsubscribe != nil {
		unsubscribe()
	}
	if pub != nil {
		pub.Close()
	}
	logger.Info("TaskExecEventBridge", "-", "事件桥接已停止")
}

// handleEvent 处理任务事件
func (b *TaskExecutionEventBridge) handleEvent(event *taskexec.TaskEvent) {
	if event == nil {
		return
	}

	b.mu.RLock()
	pub := b.publisher
	b.mu.RUnlock()
	if pub == nil {
		if event.Type == taskexec.EventTypeRunStarted ||
			event.Type == taskexec.EventTypeRunFinished ||
			event.Type == taskexec.EventTypeRunAborted {
			logger.Warn("TaskExecEventBridge", event.RunID, "事件发布器未初始化，丢弃生命周期事件: type=%s", event.Type)
		}
		return
	}

	if !b.shouldEmit(event.RunID) {
		return
	}

	switch event.Type {
	case taskexec.EventTypeScheduleTriggered, taskexec.EventTypeScheduleSkipped, taskexec.EventTypeScheduleFailed:
		pub.PublishTaskSchedule(deskEvents.TaskScheduleEvent{
			TaskGroupID: taskGroupID(event.Payload),
			Type:        string(event.Type),
			Message:     event.Message,
		})
		if event.RunID == "" {
			return
		}
	}

	isLifecycle := event.Type == taskexec.EventTypeRunStarted ||
		event.Type == taskexec.EventTypeRunFinished ||
		event.Type == taskexec.EventTypeRunAborted

	// 有 RunID 时先拉取快照增量并发布 TaskItem；生命周期边界 urgent=true 立即刷出终态快照，再发布生命周期事件。
	if event.RunID != "" {
		var delta *taskexec.SnapshotDelta
		if b.snapshotDeltaGetter == nil {
			logger.Warn("TaskExecEventBridge", event.RunID, "快照增量获取器未配置")
		} else {
			var err error
			delta, err = b.snapshotDeltaGetter(event.RunID)
			if err != nil {
				logger.Warn("TaskExecEventBridge", event.RunID, "获取快照增量失败: %v", err)
			}
		}

		pub.PublishTaskItem(event.RunID, toTaskEventItem(event), delta, isLifecycle)
	}

	if isLifecycle {
		pub.PublishTaskLifecycle(deskEvents.TaskLifecycleEvent{
			RunID:   event.RunID,
			Status:  string(event.Type),
			Message: event.Message,
		})
	}

	if event.Type == taskexec.EventTypeRunFinished || event.Type == taskexec.EventTypeRunAborted {
		b.UnsubscribeRun(event.RunID)
	}
}

func toTaskEventItem(event *taskexec.TaskEvent) deskEvents.TaskEventItem {
	return deskEvents.TaskEventItem{
		ID:        event.ID,
		StageID:   event.StageID,
		UnitID:    event.UnitID,
		Type:      string(event.Type),
		Level:     string(event.Level),
		Message:   event.Message,
		Payload:   event.Payload,
		Timestamp: event.Timestamp.UnixMilli(),
	}
}

func taskGroupID(payload map[string]interface{}) uint {
	if payload == nil {
		return 0
	}
	switch value := payload["taskGroupId"].(type) {
	case uint:
		return value
	case uint8:
		return uint(value)
	case uint16:
		return uint(value)
	case uint32:
		return uint(value)
	case uint64:
		return uint(value)
	case int:
		return uint(value)
	case int64:
		return uint(value)
	case float64:
		return uint(value)
	}
	return 0
}

// SubscribeRun 订阅特定run的事件（用于前端页面打开时）
func (b *TaskExecutionEventBridge) SubscribeRun(runID string) {
	if runID == "" {
		return
	}
	b.mu.Lock()
	b.runIDs[runID] = struct{}{}
	b.mu.Unlock()
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("TaskExecEventBridge", runID, "已添加任务事件订阅")
	}
}

// UnsubscribeRun 取消订阅特定run的事件
func (b *TaskExecutionEventBridge) UnsubscribeRun(runID string) {
	if runID == "" {
		return
	}
	b.mu.Lock()
	delete(b.runIDs, runID)
	b.mu.Unlock()
	if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
		logger.Debug("TaskExecEventBridge", runID, "已移除任务事件订阅")
	}
}

func (b *TaskExecutionEventBridge) shouldEmit(runID string) bool {
	if runID == "" {
		return true // 调度等无 RunID 事件始终广播
	}
	b.mu.RLock()
	defer b.mu.RUnlock()
	if len(b.runIDs) == 0 {
		return true
	}
	_, ok := b.runIDs[runID]
	return ok
}
