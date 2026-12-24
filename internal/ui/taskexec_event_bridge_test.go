package ui

import (
	"sync"
	"testing"
	"time"

	deskEvents "github.com/NetWeaverGo/core/internal/desktop/events"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/wailsapp/wails/v3/pkg/application"
)

type emittedEvent struct {
	topic   string
	payload any
}

func TestTaskExecutionEventBridgeShouldEmitDefaultAll(t *testing.T) {
	bridge := NewTaskExecutionEventBridge(nil, nil)
	if !bridge.shouldEmit("run-1") {
		t.Fatal("未设置订阅过滤时应默认放行所有 run")
	}
}

func TestTaskExecutionEventBridgeSubscribeAndUnsubscribe(t *testing.T) {
	bridge := NewTaskExecutionEventBridge(nil, nil)
	bridge.SubscribeRun("run-1")

	if !bridge.shouldEmit("run-1") {
		t.Fatal("已订阅 run-1 后应允许发送")
	}
	if bridge.shouldEmit("run-2") {
		t.Fatal("存在订阅过滤时，未订阅 run-2 不应允许发送")
	}

	bridge.UnsubscribeRun("run-1")
	if !bridge.shouldEmit("run-2") {
		t.Fatal("清空订阅过滤后应恢复默认放行")
	}
}

func TestTaskExecutionEventBridgeToTaskEventItem(t *testing.T) {
	event := taskexec.NewTaskEvent("run-1", taskexec.EventTypeCommandDispatched, "命令开始").
		WithStage("stage-1").
		WithUnit("unit-1").
		WithLevel(taskexec.EventLevelWarn).
		WithPayload("sessionSeq", 5)

	item := toTaskEventItem(event)
	if item.ID != event.ID || item.StageID != "stage-1" || item.UnitID != "unit-1" {
		t.Fatalf("基础标识映射错误: %+v", item)
	}
	if item.Type != string(taskexec.EventTypeCommandDispatched) {
		t.Fatalf("type 映射错误: %v", item.Type)
	}
	if item.Level != string(taskexec.EventLevelWarn) {
		t.Fatalf("level 映射错误: %v", item.Level)
	}
	if item.Payload["sessionSeq"] != 5 {
		t.Fatalf("payload sessionSeq 映射错误: %#v", item.Payload)
	}
}

func TestTaskExecutionEventBridgeLifecycleOrderAndUnsubscribe(t *testing.T) {
	var (
		mu         sync.Mutex
		emitted    []emittedEvent
		deltaCalls int
		seq        uint64
	)

	bridge := NewTaskExecutionEventBridge(nil, func(runID string) (*taskexec.SnapshotDelta, error) {
		mu.Lock()
		defer mu.Unlock()
		deltaCalls++
		seq++
		return &taskexec.SnapshotDelta{
			RunID:   runID,
			BaseSeq: seq - 1,
			Seq:     seq,
			Ops:     []taskexec.SnapshotDeltaOp{{Type: taskexec.SnapshotDeltaOpRunPatch}},
		}, nil
	})
	bridge.setPublisher(deskEvents.NewBatchPublisher(func(topic string, payload any) {
		mu.Lock()
		emitted = append(emitted, emittedEvent{topic: topic, payload: payload})
		mu.Unlock()
	}, time.Hour))
	defer bridge.Stop()

	bridge.SubscribeRun("run-1")
	bridge.SubscribeRun("run-2")

	// 1. RunStarted: 必须先发快照批次，再发生命周期事件
	bridge.handleEvent(taskexec.NewTaskEvent("run-1", taskexec.EventTypeRunStarted, "started").WithPayload("ts", time.Now().UnixNano()))
	if deltaCalls != 1 {
		t.Fatalf("run-1 started 后应拉取一次 delta，实际=%d", deltaCalls)
	}

	// 2. RunFinished: 必须先刷出终态快照批次，再发生命周期事件，且取消 run-1 订阅
	bridge.handleEvent(taskexec.NewTaskEvent("run-1", taskexec.EventTypeRunFinished, "finished"))
	if deltaCalls != 2 {
		t.Fatalf("run-1 finished 后应拉取一次 delta，实际=%d", deltaCalls)
	}
	if bridge.shouldEmit("run-1") {
		t.Fatal("run-1 完成后应被取消订阅")
	}
	if !bridge.shouldEmit("run-2") {
		t.Fatal("run-2 应仍保留订阅")
	}

	// 已被取消订阅的 run-1 后续事件应被过滤
	bridge.handleEvent(taskexec.NewTaskEvent("run-1", taskexec.EventTypeRunStarted, "restart"))
	if deltaCalls != 2 {
		t.Fatalf("未订阅 run-1 时不应再拉取 delta，实际=%d", deltaCalls)
	}

	// 3. RunAborted: 同样必须先发快照批次再发生命周期事件，并取消 run-2 订阅避免泄漏
	bridge.handleEvent(taskexec.NewTaskEvent("run-2", taskexec.EventTypeRunAborted, "aborted"))
	if deltaCalls != 3 {
		t.Fatalf("run-2 aborted 后应拉取一次 delta，实际=%d", deltaCalls)
	}
	bridge.mu.RLock()
	remainingRuns := len(bridge.runIDs)
	bridge.mu.RUnlock()
	if remainingRuns != 0 {
		t.Fatalf("run-2 aborted 后应移除订阅避免 runIDs 泄漏，剩余=%d", remainingRuns)
	}

	// 验证所有发出事件的主题和顺序（共 3 组：每组 snapshot-batch 在前，lifecycle 在后）
	mu.Lock()
	got := append([]emittedEvent(nil), emitted...)
	mu.Unlock()

	if len(got) != 6 {
		t.Fatalf("应仅发出 6 条强类型事件（3 组 snapshot-batch + lifecycle），实际=%d: %+v", len(got), got)
	}

	expectedStatuses := []string{
		string(taskexec.EventTypeRunStarted),
		string(taskexec.EventTypeRunFinished),
		string(taskexec.EventTypeRunAborted),
	}
	for i, wantStatus := range expectedStatuses {
		snapEvt := got[i*2]
		lifeEvt := got[i*2+1]
		if snapEvt.topic != deskEvents.TopicTaskSnapshotBatch {
			t.Fatalf("第 %d 组首事件应为 %s，实际=%s", i, deskEvents.TopicTaskSnapshotBatch, snapEvt.topic)
		}
		if lifeEvt.topic != deskEvents.TopicTaskLifecycle {
			t.Fatalf("第 %d 组次事件应为 %s，实际=%s", i, deskEvents.TopicTaskLifecycle, lifeEvt.topic)
		}
		batch := snapEvt.payload.(deskEvents.TaskSnapshotBatchEvent)
		life := lifeEvt.payload.(deskEvents.TaskLifecycleEvent)
		if batch.SnapshotDelta == nil {
			t.Fatalf("第 %d 组快照批次缺少 SnapshotDelta", i)
		}
		if batch.Seq >= life.Seq {
			t.Fatalf("第 %d 组终态快照 seq(%d) 必须小于 lifecycle seq(%d)", i, batch.Seq, life.Seq)
		}
		if life.Status != wantStatus {
			t.Fatalf("第 %d 组 lifecycle status=%s, want %s", i, life.Status, wantStatus)
		}
	}
}

func TestTaskExecutionEventBridgeScheduleEvent(t *testing.T) {
	var (
		mu         sync.Mutex
		emitted    []emittedEvent
		deltaCalls int
	)

	bridge := NewTaskExecutionEventBridge(nil, func(runID string) (*taskexec.SnapshotDelta, error) {
		deltaCalls++
		return nil, nil
	})
	bridge.setPublisher(deskEvents.NewBatchPublisher(func(topic string, payload any) {
		mu.Lock()
		emitted = append(emitted, emittedEvent{topic: topic, payload: payload})
		mu.Unlock()
	}, time.Hour))
	defer bridge.Stop()

	bridge.handleEvent(taskexec.NewTaskEvent("", taskexec.EventTypeScheduleTriggered, "triggered").
		WithPayload("taskGroupId", uint(42)))

	if deltaCalls != 0 {
		t.Fatalf("无 RunID 的调度事件不应拉取 delta，实际=%d", deltaCalls)
	}
	if len(emitted) != 1 || emitted[0].topic != deskEvents.TopicTaskSchedule {
		t.Fatalf("调度事件主题异常: %+v", emitted)
	}
	sched := emitted[0].payload.(deskEvents.TaskScheduleEvent)
	if sched.TaskGroupID != 42 || sched.Type != string(taskexec.EventTypeScheduleTriggered) {
		t.Fatalf("调度事件载荷异常: %+v", sched)
	}
}

func TestTaskExecutionEventBridgeConcurrentSetAppStopAndHandleEvent(t *testing.T) {
	bridge := NewTaskExecutionEventBridge(nil, func(runID string) (*taskexec.SnapshotDelta, error) {
		return &taskexec.SnapshotDelta{RunID: runID, BaseSeq: 0, Seq: 1}, nil
	})
	defer bridge.Stop()

	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			for range 50 {
				bridge.handleEvent(taskexec.NewTaskEvent("run-1", taskexec.EventTypeUnitProgress, "progress"))
				bridge.handleEvent(taskexec.NewTaskEvent("run-1", taskexec.EventTypeRunFinished, "done"))
			}
		})
	}
	for range 4 {
		wg.Go(func() {
			for range 20 {
				bridge.setPublisher(deskEvents.NewBatchPublisher(func(string, any) {}, time.Hour))
				bridge.SetWailsApp(&application.App{})
				bridge.SubscribeRun("run-1")
				bridge.UnsubscribeRun("run-1")
				bridge.Stop()
			}
		})
	}
	wg.Wait()
}
