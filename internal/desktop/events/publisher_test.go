package events

import (
	"sync"
	"testing"
	"time"

	"github.com/NetWeaverGo/core/internal/fileserver"
	"github.com/NetWeaverGo/core/internal/taskexec"
)

type emission struct {
	topic   string
	payload any
}

func receive(t *testing.T, ch <-chan emission) emission {
	t.Helper()
	select {
	case event := <-ch:
		return event
	case <-time.After(3 * time.Second):
		t.Fatal("timed out waiting for batch")
		return emission{}
	}
}

func TestBatchPublisherAggregation(t *testing.T) {
	ch := make(chan emission, 10)
	p := NewBatchPublisher(func(topic string, payload any) { ch <- emission{topic, payload} }, time.Hour)
	defer p.Close()
	p.PublishTaskItem("run-a", TaskEventItem{Message: "one"}, &taskexec.SnapshotDelta{
		RunID: "run-a", BaseSeq: 0, Seq: 1, Ops: []taskexec.SnapshotDeltaOp{{Type: taskexec.SnapshotDeltaOpRunPatch}},
	}, false)
	p.PublishTaskItem("run-a", TaskEventItem{Message: "two"}, &taskexec.SnapshotDelta{
		RunID: "run-a", BaseSeq: 1, Seq: 2, Ops: []taskexec.SnapshotDeltaOp{{Type: taskexec.SnapshotDeltaOpUnitUpsert}},
	}, false)
	p.PublishTaskItem("run-b", TaskEventItem{Message: "other run"}, nil, false)
	p.PublishFileServerLog(fileserver.LogEvent{Message: "log one"})
	p.PublishFileServerLog(fileserver.LogEvent{Message: "log two"})
	if len(ch) != 0 {
		t.Fatal("non-urgent events emitted before flush")
	}
	p.Flush()
	first := receive(t, ch)
	batch := first.payload.(TaskSnapshotBatchEvent)
	if first.topic != TopicTaskSnapshotBatch || batch.RunID != "run-a" || len(batch.Events) != 2 {
		t.Fatalf("unexpected task batch: %+v", first)
	}
	if delta := batch.SnapshotDelta; delta.BaseSeq != 0 || delta.Seq != 2 || len(delta.Ops) != 2 {
		t.Fatalf("lost snapshot delta operations: %+v", delta)
	}
	second := receive(t, ch).payload.(TaskSnapshotBatchEvent)
	if second.RunID != "run-b" || len(second.Events) != 1 {
		t.Fatalf("mixed runs: %+v", second)
	}
	third := receive(t, ch)
	logs := third.payload.(FileServerLogBatchEvent)
	if third.topic != TopicFileServerLogBatch || len(logs.Entries) != 2 {
		t.Fatalf("unexpected log batch: %+v", third)
	}
	if batch.Seq != 1 || second.Seq != 2 || logs.Seq != 3 || logs.Timestamp == 0 {
		t.Fatal("invalid envelope metadata")
	}
	p.Flush()
	if len(ch) != 0 {
		t.Fatal("empty flush emitted a duplicate batch")
	}
}

func TestBatchPublisherWindow(t *testing.T) {
	ch := make(chan emission, 2)
	p := NewBatchPublisher(func(topic string, payload any) { ch <- emission{topic, payload} }, 10*time.Millisecond)
	defer p.Close()
	p.PublishFileServerLog(fileserver.LogEvent{Message: "timer"})
	if event := receive(t, ch); event.topic != TopicFileServerLogBatch {
		t.Fatalf("unexpected event: %+v", event)
	}
}

func TestBatchPublisherUrgent(t *testing.T) {
	ch := make(chan emission, 2)
	p := NewBatchPublisher(func(topic string, payload any) { ch <- emission{topic, payload} }, time.Hour)
	defer p.Close()
	p.PublishTaskItem("run", TaskEventItem{Message: "buffered"}, nil, false)
	p.PublishTaskItem("run", TaskEventItem{Message: "urgent"}, nil, true)
	select {
	case event := <-ch:
		if len(event.payload.(TaskSnapshotBatchEvent).Events) != 2 {
			t.Fatal("urgent flush lost buffered items")
		}
	default:
		t.Fatal("urgent publish did not flush synchronously")
	}
}

func TestBatchPublisherMonotonicSeq(t *testing.T) {
	var sequences []uint64
	p := NewBatchPublisher(func(_ string, payload any) {
		var seq uint64
		switch event := payload.(type) {
		case TaskLifecycleEvent:
			seq = event.Seq
		case TaskScheduleEvent:
			seq = event.Seq
		case PingBatchUpdateEvent:
			seq = event.Seq
		case TracertUpdateEvent:
			seq = event.Seq
		case TaskSnapshotBatchEvent:
			seq = event.Seq
		case FileServerLogBatchEvent:
			seq = event.Seq
		default:
			t.Errorf("unexpected payload %T", payload)
		}
		sequences = append(sequences, seq)
	}, time.Hour)
	defer p.Close()
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			p.PublishTaskLifecycle(TaskLifecycleEvent{})
			p.PublishTaskSchedule(TaskScheduleEvent{})
			p.PublishPingBatch(PingBatchUpdateEvent{})
			p.PublishTracertUpdate(TracertUpdateEvent{})
			p.PublishTaskItem("run", TaskEventItem{}, nil, true)
			p.PublishFileServerLog(fileserver.LogEvent{})
		})
	}
	wg.Wait()
	p.Flush()
	if len(sequences) < 101 {
		t.Fatalf("missing events: %d", len(sequences))
	}
	for i, seq := range sequences {
		if seq != uint64(i+1) {
			t.Fatalf("sequence at %d: got %d", i, seq)
		}
	}
}

func TestBatchPublisherClose(t *testing.T) {
	ch := make(chan emission, 4)
	p := NewBatchPublisher(func(topic string, payload any) { ch <- emission{topic, payload} }, time.Hour)
	p.PublishTaskItem("run", TaskEventItem{}, nil, false)
	p.PublishFileServerLog(fileserver.LogEvent{})
	var wg sync.WaitGroup
	for range 10 {
		wg.Go(p.Close)
	}
	wg.Wait()
	select {
	case <-p.done:
	default:
		t.Fatal("Close returned before the worker exited")
	}
	if len(ch) != 2 {
		t.Fatalf("Close did not flush exactly once: %d", len(ch))
	}
	p.PublishTaskItem("run", TaskEventItem{}, nil, true)
	p.PublishFileServerLog(fileserver.LogEvent{})
	p.PublishTaskLifecycle(TaskLifecycleEvent{})
	p.PublishTaskSchedule(TaskScheduleEvent{})
	p.PublishPingBatch(PingBatchUpdateEvent{})
	p.PublishTracertUpdate(TracertUpdateEvent{})
	p.Flush()
	p.Close()
	if len(ch) != 2 {
		t.Fatal("emitted after Close")
	}
}

func TestBatchPublisherConcurrentClose(t *testing.T) {
	p := NewBatchPublisher(nil, time.Millisecond)
	var wg sync.WaitGroup
	for range 20 {
		wg.Go(func() {
			for range 50 {
				p.PublishTaskItem("run", TaskEventItem{}, nil, false)
				p.PublishFileServerLog(fileserver.LogEvent{})
				p.Flush()
			}
		})
	}
	wg.Go(p.Close)
	wg.Wait()
	p.Close()
}

func TestBatchPublisherFullSnapshotAndDeltaNotMixed(t *testing.T) {
	ch := make(chan emission, 4)
	p := NewBatchPublisher(func(topic string, payload any) { ch <- emission{topic, payload} }, time.Hour)
	defer p.Close()

	fullSnap := &taskexec.ExecutionSnapshot{RunID: "run-a"}
	p.PublishTaskItem("run-a", TaskEventItem{Message: "full"}, &taskexec.SnapshotDelta{
		RunID:    "run-a",
		BaseSeq:  0,
		Seq:      1,
		Snapshot: fullSnap,
	}, false)
	p.PublishTaskItem("run-a", TaskEventItem{Message: "inc"}, &taskexec.SnapshotDelta{
		RunID:   "run-a",
		BaseSeq: 1,
		Seq:     2,
		Ops:     []taskexec.SnapshotDeltaOp{{Type: taskexec.SnapshotDeltaOpUnitUpsert}},
	}, false)

	// 收到增量前应先将包含全量快照的旧批次独立刷出，不与新 Ops 混装
	first := receive(t, ch).payload.(TaskSnapshotBatchEvent)
	if len(first.Events) != 1 || first.Events[0].Message != "full" {
		t.Fatalf("unexpected first batch events: %+v", first.Events)
	}
	if first.SnapshotDelta == nil || first.SnapshotDelta.Snapshot != fullSnap || len(first.SnapshotDelta.Ops) != 0 || first.SnapshotDelta.Seq != 1 {
		t.Fatalf("full snapshot batch should not mix ops: %+v", first.SnapshotDelta)
	}

	p.Flush()
	second := receive(t, ch).payload.(TaskSnapshotBatchEvent)
	if len(second.Events) != 1 || second.Events[0].Message != "inc" {
		t.Fatalf("unexpected second batch events: %+v", second.Events)
	}
	if second.SnapshotDelta == nil || second.SnapshotDelta.Snapshot != nil || second.SnapshotDelta.BaseSeq != 1 || second.SnapshotDelta.Seq != 2 || len(second.SnapshotDelta.Ops) != 1 {
		t.Fatalf("incremental batch malformed: %+v", second.SnapshotDelta)
	}
}

func TestBatchPublisherSeqGapFlushesSeparately(t *testing.T) {
	ch := make(chan emission, 4)
	p := NewBatchPublisher(func(topic string, payload any) { ch <- emission{topic, payload} }, time.Hour)
	defer p.Close()

	p.PublishTaskItem("run-a", TaskEventItem{Message: "step-1"}, &taskexec.SnapshotDelta{
		RunID:   "run-a",
		BaseSeq: 0,
		Seq:     1,
		Ops:     []taskexec.SnapshotDeltaOp{{Type: taskexec.SnapshotDeltaOpRunPatch}},
	}, false)
	// seq gap: previous.Seq=1, next.BaseSeq=2 (missing seq 1->2)
	p.PublishTaskItem("run-a", TaskEventItem{Message: "step-3"}, &taskexec.SnapshotDelta{
		RunID:   "run-a",
		BaseSeq: 2,
		Seq:     3,
		Ops:     []taskexec.SnapshotDeltaOp{{Type: taskexec.SnapshotDeltaOpUnitUpsert}},
	}, false)

	first := receive(t, ch).payload.(TaskSnapshotBatchEvent)
	if len(first.Events) != 1 || first.Events[0].Message != "step-1" {
		t.Fatalf("unexpected first batch events: %+v", first.Events)
	}
	if first.SnapshotDelta == nil || first.SnapshotDelta.BaseSeq != 0 || first.SnapshotDelta.Seq != 1 || len(first.SnapshotDelta.Ops) != 1 {
		t.Fatalf("first batch should flush intact before seq gap: %+v", first.SnapshotDelta)
	}

	p.Flush()
	second := receive(t, ch).payload.(TaskSnapshotBatchEvent)
	if len(second.Events) != 1 || second.Events[0].Message != "step-3" {
		t.Fatalf("unexpected second batch events: %+v", second.Events)
	}
	if second.SnapshotDelta == nil || second.SnapshotDelta.BaseSeq != 2 || second.SnapshotDelta.Seq != 3 || len(second.SnapshotDelta.Ops) != 1 {
		t.Fatalf("second batch should preserve seq gap BaseSeq=2: %+v", second.SnapshotDelta)
	}
}

func TestBatchPublisherStaleDeltaIgnored(t *testing.T) {
	ch := make(chan emission, 4)
	p := NewBatchPublisher(func(topic string, payload any) { ch <- emission{topic, payload} }, time.Hour)
	defer p.Close()

	p.PublishTaskItem("run-a", TaskEventItem{Message: "newer"}, &taskexec.SnapshotDelta{
		RunID:   "run-a",
		BaseSeq: 4,
		Seq:     5,
		Ops:     []taskexec.SnapshotDeltaOp{{Type: taskexec.SnapshotDeltaOpRunPatch}},
	}, false)
	// 过期乱序增量 (Seq < previous.Seq)
	p.PublishTaskItem("run-a", TaskEventItem{Message: "stale-older"}, &taskexec.SnapshotDelta{
		RunID:   "run-a",
		BaseSeq: 2,
		Seq:     3,
		Ops:     []taskexec.SnapshotDeltaOp{{Type: taskexec.SnapshotDeltaOpUnitUpsert}},
	}, false)
	// 重复序号增量 (Seq == previous.Seq)
	p.PublishTaskItem("run-a", TaskEventItem{Message: "stale-equal"}, &taskexec.SnapshotDelta{
		RunID:   "run-a",
		BaseSeq: 4,
		Seq:     5,
		Ops:     []taskexec.SnapshotDeltaOp{{Type: taskexec.SnapshotDeltaOpStageUpsert}},
	}, false)

	if len(ch) != 0 {
		t.Fatalf("stale deltas should not trigger premature flush, got %d emissions", len(ch))
	}

	p.Flush()
	batch := receive(t, ch).payload.(TaskSnapshotBatchEvent)
	if len(batch.Events) != 3 {
		t.Fatalf("expected 3 buffered items, got %d", len(batch.Events))
	}
	delta := batch.SnapshotDelta
	if delta == nil || delta.BaseSeq != 4 || delta.Seq != 5 || len(delta.Ops) != 1 || delta.Ops[0].Type != taskexec.SnapshotDeltaOpRunPatch {
		t.Fatalf("stale deltas must be discarded while keeping previous delta: %+v", delta)
	}
}
