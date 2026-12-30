package taskexec

import (
	"context"
	"encoding/json"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/metrics"
)

const (
	defaultEventProjectorQueueSize = 4096
	defaultEventProjectorBatchSize = 64
	defaultEventProjectorFlushWait = 100 * time.Millisecond
)

type projectedEventItem struct {
	record *TaskRunEvent
	runSeq uint64
}

func buildProjectedEventItem(event *TaskEvent) projectedEventItem {
	payloadJSON := ""
	if len(event.Payload) > 0 {
		payloadBytes, err := json.Marshal(event.Payload)
		if err != nil {
			logger.Warn("TaskExec", event.RunID, "序列化任务事件负载失败: event=%s, err=%v", event.Type, err)
		} else {
			payloadJSON = string(payloadBytes)
		}
	}

	runSeq, _ := payloadUint64(event.Payload, "runSeq")
	sessionSeq, _ := payloadUint64(event.Payload, "sessionSeq")
	record := &TaskRunEvent{
		ID:          event.ID,
		TaskRunID:   event.RunID,
		StageID:     event.StageID,
		UnitID:      event.UnitID,
		EventType:   string(event.Type),
		EventLevel:  string(event.Level),
		RunSeq:      runSeq,
		SessionSeq:  sessionSeq,
		Message:     event.Message,
		PayloadJSON: payloadJSON,
		CreatedAt:   event.Timestamp,
	}
	return projectedEventItem{record: record, runSeq: runSeq}
}

func persistEventItems(repo Repository, items []projectedEventItem) {
	if repo == nil || len(items) == 0 {
		return
	}
	maxSeqByRun := make(map[string]uint64)
	ctx := context.Background()

	// 若为 GormRepository，在单事务内批量插入并合并每个 runID 的最大 runSeq，大幅降低 SQLite 写锁竞争
	if gormRepo, ok := repo.(*GormRepository); ok && gormRepo.db != nil {
		records := make([]*TaskRunEvent, 0, len(items))
		for _, item := range items {
			if item.record == nil {
				continue
			}
			records = append(records, item.record)
			if item.runSeq > maxSeqByRun[item.record.TaskRunID] {
				maxSeqByRun[item.record.TaskRunID] = item.runSeq
			}
		}
		if len(records) > 0 {
			if err := gormRepo.db.WithContext(ctx).CreateInBatches(records, defaultEventProjectorBatchSize).Error; err != nil {
				logger.Warn("TaskExec", records[0].TaskRunID, "批量持久化任务事件失败，降级逐条写入: count=%d, err=%v", len(records), err)
				// 批量失败时逐条降级，避免单条脏数据或冲突导致整批丢失
				for _, rec := range records {
					if singleErr := repo.CreateEvent(ctx, rec); singleErr != nil {
						logger.Warn("TaskExec", rec.TaskRunID, "持久化任务事件失败: type=%s, stage=%s, unit=%s, err=%v",
							rec.EventType, rec.StageID, rec.UnitID, singleErr)
					}
				}
			}
		}
	} else {
		for _, item := range items {
			if item.record == nil {
				continue
			}
			if err := repo.CreateEvent(ctx, item.record); err != nil {
				logger.Warn("TaskExec", item.record.TaskRunID, "持久化任务事件失败: type=%s, stage=%s, unit=%s, err=%v",
					item.record.EventType, item.record.StageID, item.record.UnitID, err)
				continue
			}
			if item.runSeq > maxSeqByRun[item.record.TaskRunID] {
				maxSeqByRun[item.record.TaskRunID] = item.runSeq
			}
		}
	}

	for runID, maxSeq := range maxSeqByRun {
		if runID == "" || maxSeq == 0 {
			continue
		}
		seq := maxSeq
		if err := repo.UpdateRun(ctx, runID, &RunPatch{LastRunSeq: &seq}); err != nil {
			if !IsNotFoundError(err) {
				logger.Warn("TaskExec", runID, "更新运行序号失败: runSeq=%d, err=%v", maxSeq, err)
			}
		}
	}
}

// NewTaskEventRepositoryProjector 保留同步投影器构造函数，供轻量单元测试直接使用。
func NewTaskEventRepositoryProjector(repo Repository) EventHandler {
	return func(event *TaskEvent) {
		if repo == nil || event == nil {
			return
		}
		persistEventItems(repo, []projectedEventItem{buildProjectedEventItem(event)})
	}
}

// AsyncTaskEventProjector 将事件 DB 持久化与 EventBus 同步回调解耦（L-13 修复），
// 通过有界通道与后台批写协程合并 SQLite 事务，并提供 Flush 屏障供终态刷新和停机时使用。
type AsyncTaskEventProjector struct {
	repo    Repository
	queue   chan projectedEventItem
	flushCh chan chan struct{}
	stopCh  chan struct{}
	doneCh  chan struct{} // loop 完成排空落盘并退出后关闭，杜绝 Flush/Close 并发竞态挂起与提前返回
	wg            sync.WaitGroup
	mu            sync.RWMutex
	closed        bool
	backpressure  atomic.Uint64
}

// NewAsyncTaskEventProjector 创建并启动异步事件批写投影器。
func NewAsyncTaskEventProjector(repo Repository) *AsyncTaskEventProjector {
	p := &AsyncTaskEventProjector{
		repo:    repo,
		queue:   make(chan projectedEventItem, defaultEventProjectorQueueSize),
		flushCh: make(chan chan struct{}, 16),
		stopCh:  make(chan struct{}),
		doneCh:  make(chan struct{}),
	}
	p.wg.Add(1)
	go p.loop()
	return p
}

// Handler 返回注册到 EventBus 的非阻塞回调。
func (p *AsyncTaskEventProjector) Handler() EventHandler {
	return func(event *TaskEvent) {
		if p == nil || p.repo == nil || event == nil {
			return
		}
		item := buildProjectedEventItem(event)
		p.mu.RLock()
		if p.closed {
			p.mu.RUnlock()
			persistEventItems(p.repo, []projectedEventItem{item})
			return
		}
		select {
		case p.queue <- item:
			p.mu.RUnlock()
		default:
			p.mu.RUnlock()
			// 队列满时记录反压指标并降级直接落库，避免静默丢事件
			metrics.Default.Inc(event.RunID, "eventbus.projector_backpressure", 1)
			if total := p.backpressure.Add(1); total == 1 || total%100 == 0 {
				logger.Warn("TaskExec", event.RunID, "异步事件投影器队列满，降级同步写入: type=%s, totalBackpressure=%d", event.Type, total)
			}
			persistEventItems(p.repo, []projectedEventItem{item})
		}
	}
}

// Flush 阻塞等待当前队列内所有已入队事件完成批写落库。
// 依赖 doneCh（仅在 loop 完成最终 drainInto + flush 退出后关闭），确保并发 Close() 下既不提前返回也不永久挂起。
func (p *AsyncTaskEventProjector) Flush(ctx context.Context) error {
	if p == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}

	ack := make(chan struct{})
	select {
	case p.flushCh <- ack:
	case <-p.doneCh:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}

	select {
	case <-ack:
		return nil
	case <-p.doneCh:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Close 刷新残余事件并优雅退出后台批写协程。
func (p *AsyncTaskEventProjector) Close() {
	if p == nil {
		return
	}
	p.mu.Lock()
	if p.closed {
		p.mu.Unlock()
		return
	}
	p.closed = true
	close(p.stopCh)
	p.mu.Unlock()
	p.wg.Wait()
}

func (p *AsyncTaskEventProjector) loop() {
	defer p.wg.Done()
	defer close(p.doneCh)
	defer func() {
		if r := recover(); r != nil {
			logger.Error("TaskExec", "-", "异步事件投影器发生 panic: %v\n%s", r, debug.Stack())
		}
	}()
	ticker := time.NewTicker(defaultEventProjectorFlushWait)
	defer ticker.Stop()

	batch := make([]projectedEventItem, 0, defaultEventProjectorBatchSize)
	flush := func() {
		if len(batch) == 0 {
			return
		}
		persistEventItems(p.repo, batch)
		batch = batch[:0]
	}

	for {
		select {
		case item := <-p.queue:
			batch = append(batch, item)
			if len(batch) >= defaultEventProjectorBatchSize {
				flush()
			}
		case <-ticker.C:
			flush()
		case ack := <-p.flushCh:
			p.drainInto(&batch)
			flush()
			close(ack)
		case <-p.stopCh:
			p.drainInto(&batch)
			flush()
			// 唤醒可能在排队的 flush 请求
			for {
				select {
				case ack := <-p.flushCh:
					close(ack)
				default:
					return
				}
			}
		}
	}
}

func (p *AsyncTaskEventProjector) drainInto(batch *[]projectedEventItem) {
	for {
		select {
		case item := <-p.queue:
			*batch = append(*batch, item)
			if len(*batch) >= defaultEventProjectorBatchSize {
				persistEventItems(p.repo, *batch)
				*batch = (*batch)[:0]
			}
		default:
			return
		}
	}
}
