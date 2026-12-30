package events

import (
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/fileserver"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/taskexec"
)

const DefaultBatchWindow = 80 * time.Millisecond

// BatchPublisher serializes emissions, so Seq is monotonic in delivery order.
// emit must not re-enter the publisher. Payloads must not be mutated after publishing.
// Adapt Wails with func(topic string, payload any) { app.Event.Emit(topic, payload) }.
type BatchPublisher struct {
	mu       sync.Mutex
	seq      atomic.Uint64
	emit     func(string, any)
	tasks    map[string]*TaskSnapshotBatchEvent
	runOrder []string
	logs     []fileserver.LogEvent
	closed   bool
	stop     chan struct{}
	done     chan struct{}
}

// NewBatchPublisher uses 80ms unless a positive window is provided.
func NewBatchPublisher(emit func(topic string, payload any), window ...time.Duration) *BatchPublisher {
	interval := DefaultBatchWindow
	if len(window) > 0 && window[0] > 0 {
		interval = window[0]
	}
	if emit == nil {
		logger.Warn("DesktopEvents", "-", "BatchPublisher emit 回调为空，将使用 no-op 函数")
		emit = func(string, any) {}
	}
	p := &BatchPublisher{emit: emit, tasks: make(map[string]*TaskSnapshotBatchEvent), stop: make(chan struct{}), done: make(chan struct{})}
	go p.run(interval)
	return p
}

func (p *BatchPublisher) run(window time.Duration) {
	ticker := time.NewTicker(window)
	defer ticker.Stop()
	defer close(p.done)
	defer func() {
		if r := recover(); r != nil {
			logger.Error("DesktopEvents", "-", "BatchPublisher 刷新协程发生 panic: %v\n%s", r, debug.Stack())
		}
	}()
	for {
		select {
		case <-ticker.C:
			p.Flush()
		case <-p.stop:
			return
		}
	}
}

func (p *BatchPublisher) PublishTaskItem(runID string, item TaskEventItem, delta *taskexec.SnapshotDelta, urgent bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}

	batch := p.tasks[runID]
	if batch != nil && delta != nil && batch.SnapshotDelta != nil {
		previous := batch.SnapshotDelta
		if delta.Seq > previous.Seq && delta.Snapshot == nil && (previous.Snapshot != nil || delta.BaseSeq != previous.Seq) {
			logger.Warn("DesktopEvents", "-", "检测到任务快照增量序号跳变，提前冲刷批次: runID=%s, prevSeq=%d, nextBaseSeq=%d, nextSeq=%d",
				runID, previous.Seq, delta.BaseSeq, delta.Seq)
			p.flushLocked()
			batch = nil
		}
	}

	if batch == nil {
		batch = &TaskSnapshotBatchEvent{RunID: runID}
		p.tasks[runID] = batch
		p.runOrder = append(p.runOrder, runID)
	}
	batch.Events = append(batch.Events, item)

	if delta != nil {
		previous := batch.SnapshotDelta
		if previous != nil && delta.Seq <= previous.Seq {
			// 忽略过期或乱序增量，保留已有较新快照/增量
			if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
				logger.Debug("DesktopEvents", "-", "忽略过期或重复任务快照增量: runID=%s, prevSeq=%d, deltaSeq=%d",
					runID, previous.Seq, delta.Seq)
			}
		} else {
			merged := *delta
			merged.Ops = append([]taskexec.SnapshotDeltaOp(nil), delta.Ops...)
			if previous != nil && previous.Snapshot == nil && delta.Snapshot == nil && delta.BaseSeq == previous.Seq {
				merged.BaseSeq = previous.BaseSeq
				merged.Ops = append(append([]taskexec.SnapshotDeltaOp(nil), previous.Ops...), delta.Ops...)
			}
			batch.SnapshotDelta = &merged
		}
	}
	if urgent {
		p.flushLocked()
	}
}

func (p *BatchPublisher) PublishFileServerLog(entry fileserver.LogEvent) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		p.logs = append(p.logs, entry)
	}
}

func (p *BatchPublisher) PublishTaskLifecycle(event TaskLifecycleEvent) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	event.Seq, event.Timestamp = p.stamp()
	p.emit(TopicTaskLifecycle, event)
}

func (p *BatchPublisher) PublishTaskSchedule(event TaskScheduleEvent) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	event.Seq, event.Timestamp = p.stamp()
	p.emit(TopicTaskSchedule, event)
}

func (p *BatchPublisher) PublishPingBatch(event PingBatchUpdateEvent) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	event.Seq, event.Timestamp = p.stamp()
	p.emit(TopicPingBatchUpdate, event)
}

func (p *BatchPublisher) PublishTracertUpdate(event TracertUpdateEvent) {
	p.mu.Lock()
	defer p.mu.Unlock()
	if p.closed {
		return
	}
	event.Seq, event.Timestamp = p.stamp()
	p.emit(TopicTracertUpdate, event)
}

func (p *BatchPublisher) stamp() (uint64, int64) {
	return p.seq.Add(1), time.Now().UnixMilli()
}

func (p *BatchPublisher) flushLocked() {
	for _, runID := range p.runOrder {
		batch := p.tasks[runID]
		batch.Seq, batch.Timestamp = p.stamp()
		p.emit(TopicTaskSnapshotBatch, *batch)
		delete(p.tasks, runID)
	}
	p.runOrder = nil
	if len(p.logs) > 0 {
		seq, timestamp := p.stamp()
		p.emit(TopicFileServerLogBatch, FileServerLogBatchEvent{Seq: seq, Entries: p.logs, Timestamp: timestamp})
		p.logs = nil
	}
}

func (p *BatchPublisher) Flush() {
	p.mu.Lock()
	defer p.mu.Unlock()
	if !p.closed {
		p.flushLocked()
	}
}

// Close flushes accepted items and waits for the ticker goroutine to exit.
// Concurrent/repeated Close calls are safe; subsequent publishes are ignored.
func (p *BatchPublisher) Close() {
	p.mu.Lock()
	if !p.closed {
		p.closed = true
		p.flushLocked()
		close(p.stop)
	}
	p.mu.Unlock()
	<-p.done
}
