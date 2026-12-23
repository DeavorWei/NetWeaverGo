package ui

import (
	"sync"

	deskEvents "github.com/NetWeaverGo/core/internal/desktop/events"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// TaskExecutionEventBridge 统一任务执行事件桥接器
// 负责将 taskexec 内部事件转换为 Wails 事件发送到前端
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
	b.wailsApp = app
	if b.publisher != nil {
		b.publisher.Close()
		b.publisher = nil
	}
	if app != nil && app.Event != nil {
		b.publisher = deskEvents.NewBatchPublisher(func(topic string, payload any) {
			app.Event.Emit(topic, payload)
		})
	}
}

// Start 启动事件桥接
func (b *TaskExecutionEventBridge) Start() {
	if b.eventBus == nil {
		logger.Error("TaskExecEventBridge", "-", "事件总线未初始化")
		return
	}

	// 订阅所有任务事件，保存取消函数
	b.unsubscribeEvt = b.eventBus.Subscribe(b.handleEvent)
	logger.Info("TaskExecEventBridge", "-", "事件桥接已启动")
}

// Stop 停止事件桥接
func (b *TaskExecutionEventBridge) Stop() {
	if b.unsubscribeEvt != nil {
		b.unsubscribeEvt()
	}
	if b.publisher != nil {
		b.publisher.Close()
		b.publisher = nil
	}
	logger.Info("TaskExecEventBridge", "-", "事件桥接已停止")
}

// handleEvent 处理任务事件
func (b *TaskExecutionEventBridge) handleEvent(event *taskexec.TaskEvent) {
	if b.wailsApp == nil {
		return
	}

	// 转换为前端事件格式
	frontendEvent := b.convertToFrontendEvent(event)

	if !b.shouldEmit(event.RunID) {
		return
	}

	b.emitToFrontend("task:event", frontendEvent)

	// 新强类型事件与旧事件并行发布，供迁移中的新旧前端同时使用。
	switch event.Type {
	case taskexec.EventTypeRunStarted, taskexec.EventTypeRunFinished, taskexec.EventTypeRunAborted:
		if b.publisher != nil {
			b.publisher.PublishTaskLifecycle(deskEvents.TaskLifecycleEvent{
				RunID: event.RunID, Status: string(event.Type), Message: event.Message,
			})
			b.publisher.Flush() // 生命周期边界必须立即可见
		}
	case taskexec.EventTypeScheduleTriggered, taskexec.EventTypeScheduleSkipped, taskexec.EventTypeScheduleFailed:
		if b.publisher != nil {
			b.publisher.PublishTaskSchedule(deskEvents.TaskScheduleEvent{
				TaskGroupID: taskGroupID(event.Payload), Type: string(event.Type), Message: event.Message,
			})
		}
	}

	// 根据事件类型发送特定事件
	switch event.Type {
	case taskexec.EventTypeRunStarted:
		b.emitToFrontend("task:started", frontendEvent)
	case taskexec.EventTypeRunFinished:
		b.emitToFrontend("task:finished", frontendEvent)
		b.UnsubscribeRun(event.RunID)
	case taskexec.EventTypeStageStarted, taskexec.EventTypeStageFinished, taskexec.EventTypeStageProgress:
		b.emitToFrontend("task:stage_updated", frontendEvent)
	case taskexec.EventTypeUnitStarted, taskexec.EventTypeUnitFinished, taskexec.EventTypeUnitProgress:
		b.emitToFrontend("task:unit_updated", frontendEvent)
	case taskexec.EventTypeScheduleTriggered, taskexec.EventTypeScheduleSkipped, taskexec.EventTypeScheduleFailed:
		b.emitToFrontend("task:schedule_event", frontendEvent)
	}

	// 调度事件无 RunID，无需获取快照增量
	if event.RunID == "" {
		return
	}

	if b.snapshotDeltaGetter == nil {
		logger.Warn("TaskExecEventBridge", event.RunID, "快照增量获取器未配置")
		return
	}

	delta, err := b.snapshotDeltaGetter(event.RunID)
	if err != nil {
		logger.Warn("TaskExecEventBridge", event.RunID, "获取快照增量失败: %v", err)
		return
	}
	if delta != nil {
		b.emitToFrontend("task:snapshot_delta", delta)
	}
	if b.publisher != nil {
		urgent := event.Type == taskexec.EventTypeRunStarted ||
			event.Type == taskexec.EventTypeRunFinished ||
			event.Type == taskexec.EventTypeRunAborted
		b.publisher.PublishTaskItem(event.RunID, deskEvents.TaskEventItem{
			ID: event.ID, StageID: event.StageID, UnitID: event.UnitID,
			Type: string(event.Type), Level: string(event.Level), Message: event.Message,
			Payload: event.Payload, Timestamp: event.Timestamp.UnixMilli(),
		}, delta, urgent)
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

// convertToFrontendEvent 转换为前端事件格式
func (b *TaskExecutionEventBridge) convertToFrontendEvent(event *taskexec.TaskEvent) map[string]interface{} {
	return map[string]interface{}{
		"id":        event.ID,
		"runId":     event.RunID,
		"stageId":   event.StageID,
		"unitId":    event.UnitID,
		"type":      string(event.Type),
		"level":     string(event.Level),
		"message":   event.Message,
		"payload":   event.Payload,
		"timestamp": event.Timestamp.UnixMilli(),
	}
}

// emitToFrontend 发送事件到前端
func (b *TaskExecutionEventBridge) emitToFrontend(eventName string, data interface{}) {
	if b.wailsApp == nil || b.wailsApp.Event == nil {
		return
	}

	b.wailsApp.Event.Emit(eventName, data)
}

// SubscribeRun 订阅特定run的事件（用于前端页面打开时）
func (b *TaskExecutionEventBridge) SubscribeRun(runID string) {
	if runID == "" {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	b.runIDs[runID] = struct{}{}
}

// UnsubscribeRun 取消订阅特定run的事件
func (b *TaskExecutionEventBridge) UnsubscribeRun(runID string) {
	if runID == "" {
		return
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	delete(b.runIDs, runID)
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

// FrontendEvent 前端事件结构
type FrontendEvent struct {
	ID        string                 `json:"id"`
	RunID     string                 `json:"runId"`
	StageID   string                 `json:"stageId,omitempty"`
	UnitID    string                 `json:"unitId,omitempty"`
	Type      string                 `json:"type"`
	Level     string                 `json:"level"`
	Message   string                 `json:"message"`
	Payload   map[string]interface{} `json:"payload,omitempty"`
	Timestamp int64                  `json:"timestamp"`
}
