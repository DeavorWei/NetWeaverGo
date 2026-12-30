package taskexec

import (
	"context"
	"errors"
	"fmt"
	"runtime/debug"
	"sync"
	"sync/atomic"
	"time"

	"github.com/robfig/cron/v3"
	"gorm.io/gorm"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

const (
	defaultScheduleLogRetentionDays = 30
	defaultScheduleLogMaxRows       = 5000
)

var errExpiredOnceSchedule = errors.New("expired once schedule")

// TaskSchedulerStatus 调度器状态
type TaskSchedulerStatus struct {
	IsRunning       bool       `json:"isRunning"`                 // 是否运行中
	ScheduledCount  int        `json:"scheduledCount"`            // 已调度任务组数
	TotalTriggers   int64      `json:"totalTriggers"`             // 总触发次数
	LastTriggerTime *time.Time `json:"lastTriggerTime,omitempty"` // 最后触发时间（指针类型，未触发时为 nil）
	StartTime       time.Time  `json:"startTime"`                 // 调度器启动时间
}

// scheduledTaskGroup 调度任务信息
type scheduledTaskGroup struct {
	TaskGroupID   uint         // 任务组 ID
	CronID        cron.EntryID // Cron 任务 ID
	TaskGroupName string       // 任务组名称快照
	CronExpr      string       // Cron 表达式快照
	ScheduleType  string       // 调度类型
}

// TaskScheduler 任务调度引擎
// 基于 robfig/cron/v3 实现，管理 TaskGroup 的定时执行
type TaskScheduler struct {
	launchService *TaskLaunchService
	eventBus      *EventBus
	scheduler     *cron.Cron
	db            *gorm.DB // 数据库引用，用于调度日志等独立领域操作

	// 已调度任务映射: taskGroupID -> scheduledTaskGroup
	jobs map[uint]*scheduledTaskGroup

	// 状态
	running         bool
	stopping        atomic.Bool
	startTime       time.Time
	totalTriggers   int64
	lastTriggerTime time.Time

	// 并发控制：
	// lifecycleMu 串行化 Start/Stop 生命周期切换；
	// mu 仅保护 jobs/running/startTime/lastTriggerTime 等内存字段，严禁跨 <-stopCtx.Done() 持有；
	// bgWg 追踪启动异步清理协程，Stop 时等待其退出避免访问已关闭 DB。
	lifecycleMu sync.Mutex
	mu          sync.RWMutex
	// opMu 串行化调度配置变更（Add/Update/Remove/Start/Stop 的状态切换）与锁外 DB 写回，
	// 避免 NextRunAt 的锁外写入乱序覆盖；不保护 GetStatus 等只读查询，查询仅受 mu 影响。
	opMu sync.Mutex
	bgWg        sync.WaitGroup
}

type cronLoggerAdapter struct{}

func (cronLoggerAdapter) Info(msg string, keysAndValues ...interface{}) {
	logger.Info("TaskScheduler", "-", "cron: %s %v", msg, keysAndValues)
}

func (cronLoggerAdapter) Error(err error, msg string, keysAndValues ...interface{}) {
	logger.Error("TaskScheduler", "-", "cron: %s, err=%v %v", msg, err, keysAndValues)
}

// NewTaskScheduler 创建任务调度器实例
func NewTaskScheduler(launchService *TaskLaunchService, eventBus *EventBus, db *gorm.DB) *TaskScheduler {
	// 使用标准5字段Cron格式（分 时 日 月 周），使用本地时区，并挂载 panic 恢复链
	scheduler := cron.New(
		cron.WithLocation(time.Local),
		cron.WithChain(cron.Recover(cronLoggerAdapter{})),
	)

	s := &TaskScheduler{
		launchService: launchService,
		eventBus:      eventBus,
		scheduler:     scheduler,
		db:            db,
		jobs:          make(map[uint]*scheduledTaskGroup),
	}

	logger.Info("TaskScheduler", "-", "任务调度器已创建")
	return s
}

// Start 启动调度器
// 从数据库加载所有已启用调度的 TaskGroup 并注册 Cron 任务。
// L-21 修复：在置 running=true 开放 AddSchedule/UpdateSchedule 之前（且不在 s.mu 内）完成过期存量一次性调度的自动禁用，
// 消除并发更新被旧快照覆写的竞态窗口。
func (s *TaskScheduler) Start() error {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.RLock()
	alreadyRunning := s.running
	s.mu.RUnlock()
	if alreadyRunning {
		logger.Warn("TaskScheduler", "-", "调度器已在运行中")
		return nil
	}

	logger.Info("TaskScheduler", "-", "正在启动任务调度器...")

	// 在 s.mu 外加载已启用调度的任务组（受 lifecycleMu 保护且此时 s.running == false）
	groups, err := config.ListTaskGroups()
	if err != nil {
		logger.Error("TaskScheduler", "-", "加载任务组失败: %v", err)
		return fmt.Errorf("加载任务组失败: %w", err)
	}

	now := time.Now()
	activeGroups := make([]models.TaskGroup, 0, len(groups))
	expiredOnce := make([]models.TaskGroup, 0)
	for _, group := range groups {
		if !group.ScheduleEnabled {
			continue
		}
		if group.ScheduleType == "once" && group.OnceScheduledAt != nil && !group.OnceScheduledAt.After(now) {
			expiredOnce = append(expiredOnce, group)
			continue
		}
		activeGroups = append(activeGroups, group)
	}

	// L-21: 在开放运行期 AddSchedule/UpdateSchedule 之前先完成存量过期一次性调度的禁用与记账
	for i := range expiredOnce {
		s.disableExpiredOnceSchedule(&expiredOnce[i])
	}

	s.mu.Lock()
	if s.running {
		s.mu.Unlock()
		logger.Warn("TaskScheduler", "-", "调度器已在运行中")
		return nil
	}

	// 重建全新的 cron 实例，避免 Stop() 后重复 Start() 残留历史状态或旧 entry
	s.scheduler = cron.New(cron.WithLocation(time.Local))
	s.jobs = make(map[uint]*scheduledTaskGroup)
	s.stopping.Store(false)

	successCount := 0
	failCount := 0
	var lateExpired []*models.TaskGroup
	for i := range activeGroups {
		group := activeGroups[i]
		if _, err := s.addJobMemoryLocked(&group); err != nil {
			if errors.Is(err, errExpiredOnceSchedule) {
				gCopy := group
				lateExpired = append(lateExpired, &gCopy)
				continue
			}
			logger.Error("TaskScheduler", "-", "注册调度任务失败: ID=%d, Name=%s, %v",
				group.ID, group.Name, err)
			failCount++
			continue
		}
		successCount++
	}

	// 若加载与注册间隙恰好跨过某一次性调度时间点，仍在置 running=true 前锁外禁用
	if len(lateExpired) > 0 {
		s.mu.Unlock()
		for _, expired := range lateExpired {
			s.disableExpiredOnceSchedule(expired)
		}
		s.mu.Lock()
	}

	// L-22: 挂载内置每日日志清理维护任务（不计入 s.jobs 任务组数量）
	if s.db != nil {
		if _, err := s.scheduler.AddFunc("0 3 * * *", func() {
			defer func() {
				if r := recover(); r != nil {
					logger.Error("TaskScheduler", "-", "每日调度日志清理任务发生 panic: %v\n%s", r, debug.Stack())
				}
			}()
			if s.stopping.Load() {
				return
			}
			if deleted, cErr := s.CleanupScheduleLogs(defaultScheduleLogRetentionDays, defaultScheduleLogMaxRows); cErr != nil {
				logger.Warn("TaskScheduler", "-", "定期清理调度日志失败: %v", cErr)
			} else if deleted > 0 {
				logger.Info("TaskScheduler", "-", "定期清理调度日志完成: deleted=%d", deleted)
			}
		}); err != nil {
			logger.Warn("TaskScheduler", "-", "挂载每日调度日志清理任务失败: %v", err)
		}
	}

	// 启动 cron 调度器并在锁内摘出所有已注册任务的 NextRun 快照（L-26：锁外批量写回 DB，绝不持 s.mu 做 DB I/O）
	s.scheduler.Start()
	type nextRunSnapshot struct {
		taskGroupID uint
		cronID      cron.EntryID
		next        time.Time
	}
	nextSnapshots := make([]nextRunSnapshot, 0, len(s.jobs))
	for groupID, job := range s.jobs {
		nextSnapshots = append(nextSnapshots, nextRunSnapshot{
			taskGroupID: groupID,
			cronID:      job.CronID,
			next:        s.scheduler.Entry(job.CronID).Next,
		})
	}
	s.running = true
	s.startTime = time.Now()
	s.mu.Unlock()

	for _, snap := range nextSnapshots {
		if s.stopping.Load() {
			break
		}
		s.mu.RLock()
		cur, ok := s.jobs[snap.taskGroupID]
		stillSame := ok && cur != nil && cur.CronID == snap.cronID
		s.mu.RUnlock()
		if stillSame {
			if snap.next.IsZero() {
				s.updateNextRunAt(snap.taskGroupID, nil)
			} else {
				nextCopy := snap.next
				s.updateNextRunAt(snap.taskGroupID, &nextCopy)
			}
		}
	}

	// L-22: 启动后异步执行一次调度日志保留策略清理（由 bgWg 跟踪并在 Stop 时等待结束）
	if s.db != nil && !s.stopping.Load() {
		s.bgWg.Add(1)
		go func() {
			defer s.bgWg.Done()
			defer func() {
				if r := recover(); r != nil {
					logger.Error("TaskScheduler", "-", "启动清理调度日志协程发生 panic: %v\n%s", r, debug.Stack())
				}
			}()
			if deleted, cErr := s.CleanupScheduleLogs(defaultScheduleLogRetentionDays, defaultScheduleLogMaxRows); cErr != nil {
				logger.Warn("TaskScheduler", "-", "启动清理调度日志失败: %v", cErr)
			} else if deleted > 0 {
				logger.Info("TaskScheduler", "-", "启动清理调度日志完成: deleted=%d", deleted)
			}
		}()
	}

	logger.Info("TaskScheduler", "-", "任务调度器已启动: 注册成功=%d, 过期禁用=%d, 注册失败=%d",
		successCount, len(expiredOnce)+len(lateExpired), failCount)
	return nil
}

// Stop 停止调度器
// L-02 修复：必须在等待 <-stopCtx.Done() 之前释放 s.mu，
// 否则正在执行的 cron job 回调在获取 s.mu.Lock() 时会与 Stop 互等形成永久死锁。
func (s *TaskScheduler) Stop() error {
	s.lifecycleMu.Lock()
	defer s.lifecycleMu.Unlock()
	s.opMu.Lock()

	s.mu.Lock()
	if !s.running {
		s.mu.Unlock()
		s.opMu.Unlock()
		logger.Debug("TaskScheduler", "-", "调度器未运行，无需停止")
		return nil
	}

	logger.Info("TaskScheduler", "-", "正在停止任务调度器...")

	s.stopping.Store(true)
	targetCount := len(s.jobs)
	totalTriggers := atomic.LoadInt64(&s.totalTriggers)
	uptime := time.Since(s.startTime)

	// 先摘除全部映射并置 running=false，调用 cron.Stop() 拿到等待上下文后立即释放 s.mu
	s.jobs = make(map[uint]*scheduledTaskGroup)
	s.running = false
	stopCtx := s.scheduler.Stop()
	s.mu.Unlock()
	s.opMu.Unlock()

	// 在锁外等待正在执行的 job 与启动清理协程退出，允许回调安全获取 s.mu
	<-stopCtx.Done()
	s.bgWg.Wait()
	s.stopping.Store(false)

	logger.Info("TaskScheduler", "-", "任务调度器已停止: 原调度任务=%d, 总触发次数=%d, 运行时长=%v",
		targetCount, totalTriggers, uptime)
	return nil
}

// ==================== 动态增删调度任务 ====================

// AddSchedule 为指定 TaskGroup 添加调度
// L-26 修复：DB 读取与 NextRunAt 写回全部在 s.mu 外执行，s.mu 仅保护内存 jobs 与 cron 注册。
func (s *TaskScheduler) AddSchedule(taskGroupID uint) error {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	if s.stopping.Load() {
		return fmt.Errorf("调度器正在停止，无法添加调度")
	}
	s.mu.RLock()
	running := s.running
	s.mu.RUnlock()
	if s.stopping.Load() || !running {
		return fmt.Errorf("调度器未运行或正在停止，无法添加调度")
	}

	group, err := config.GetTaskGroup(taskGroupID)
	if err != nil {
		logger.Warn("TaskScheduler", "-", "AddSchedule 获取任务组失败: ID=%d, err=%v", taskGroupID, err)
		return fmt.Errorf("获取任务组失败: %w", err)
	}

	s.mu.Lock()
	if s.stopping.Load() || !s.running {
		s.mu.Unlock()
		return fmt.Errorf("调度器未运行或正在停止，无法添加调度")
	}
	nextRun, addErr := s.addJobMemoryLocked(group)
	s.mu.Unlock()

	if errors.Is(addErr, errExpiredOnceSchedule) {
		logger.Warn("TaskScheduler", "-", "AddSchedule 一次性调度时间已过: ID=%d", taskGroupID)
		return fmt.Errorf("一次性调度时间已过，无法注册调度: %w", addErr)
	}
	if addErr != nil {
		logger.Warn("TaskScheduler", "-", "AddSchedule 注册调度失败: ID=%d, err=%v", taskGroupID, addErr)
		return addErr
	}
	if !s.stopping.Load() {
		if nextRun.IsZero() {
			s.updateNextRunAt(group.ID, nil)
		} else {
			nextCopy := nextRun
			s.updateNextRunAt(group.ID, &nextCopy)
		}
	}
	return nil
}

// RemoveSchedule 移除指定 TaskGroup 的调度
// L-26 修复：仅在 s.mu 内摘除内存映射与 cron entry，释放锁后再清除 DB 中 NextRunAt。
func (s *TaskScheduler) RemoveSchedule(taskGroupID uint) error {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	if s.stopping.Load() {
		return nil
	}
	s.mu.Lock()
	removed := s.removeJobMemoryLocked(taskGroupID)
	s.mu.Unlock()

	if removed {
		s.updateNextRunAt(taskGroupID, nil)
		logger.Info("TaskScheduler", "-", "已移除调度任务: ID=%d", taskGroupID)
	}
	return nil
}

// UpdateSchedule 更新指定 TaskGroup 的调度（先校验再替换，L-26：零锁内 DB I/O）
func (s *TaskScheduler) UpdateSchedule(taskGroupID uint) error {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	if s.stopping.Load() {
		return fmt.Errorf("调度器正在停止，无法更新调度")
	}
	s.mu.RLock()
	running := s.running
	s.mu.RUnlock()
	if s.stopping.Load() || !running {
		return fmt.Errorf("调度器未运行或正在停止，无法更新调度")
	}

	group, err := config.GetTaskGroup(taskGroupID)
	if err != nil {
		logger.Warn("TaskScheduler", "-", "UpdateSchedule 获取任务组失败: ID=%d, err=%v", taskGroupID, err)
		return fmt.Errorf("获取任务组失败: %w", err)
	}

	// 预先拦截过期一次性调度，避免先摘除旧任务再报错留下空窗（H-2）
	if group.ScheduleEnabled && group.ScheduleType == "once" && group.OnceScheduledAt != nil && !group.OnceScheduledAt.After(time.Now()) {
		logger.Warn("TaskScheduler", "-", "UpdateSchedule 一次性调度时间已过: ID=%d", taskGroupID)
		return fmt.Errorf("一次性调度时间已过，无法更新调度: %w", errExpiredOnceSchedule)
	}

	// 若启用调度，预先解析校验 cronSpec，避免无效配置先删掉旧任务
	if group.ScheduleEnabled {
		if _, _, specErr := resolveScheduleCronSpec(group); specErr != nil {
			logger.Warn("TaskScheduler", "-", "UpdateSchedule 校验 cron 表达式失败: ID=%d, err=%v", taskGroupID, specErr)
			if errors.Is(specErr, errExpiredOnceSchedule) {
				return fmt.Errorf("一次性调度时间已过，无法更新调度: %w", specErr)
			}
			return specErr
		}
	}

	s.mu.Lock()
	if s.stopping.Load() || !s.running {
		s.mu.Unlock()
		return fmt.Errorf("调度器未运行或正在停止，无法更新调度")
	}

	removedOld := s.removeJobMemoryLocked(taskGroupID)
	if !group.ScheduleEnabled {
		s.mu.Unlock()
		if removedOld {
			s.updateNextRunAt(taskGroupID, nil)
			logger.Info("TaskScheduler", "-", "已移除调度任务: ID=%d", taskGroupID)
		}
		return nil
	}

	nextRun, addErr := s.addJobMemoryLocked(group)
	s.mu.Unlock()

	if errors.Is(addErr, errExpiredOnceSchedule) {
		logger.Warn("TaskScheduler", "-", "UpdateSchedule 一次性调度时间已过: ID=%d", taskGroupID)
		return fmt.Errorf("一次性调度时间已过，无法更新调度: %w", addErr)
	}
	if addErr != nil {
		logger.Warn("TaskScheduler", "-", "UpdateSchedule 注册调度失败: ID=%d, err=%v", taskGroupID, addErr)
		return addErr
	}
	if !s.stopping.Load() {
		if nextRun.IsZero() {
			s.updateNextRunAt(group.ID, nil)
		} else {
			nextCopy := nextRun
			s.updateNextRunAt(group.ID, &nextCopy)
		}
	}
	return nil
}

func resolveScheduleCronSpec(group *models.TaskGroup) (string, string, error) {
	switch group.ScheduleType {
	case "once":
		if group.OnceScheduledAt == nil {
			return "", "", fmt.Errorf("一次性调度缺少计划时间: ID=%d", group.ID)
		}
		if !group.OnceScheduledAt.After(time.Now()) {
			return "", "", errExpiredOnceSchedule
		}
		t := *group.OnceScheduledAt
		return fmt.Sprintf("%d %d %d %d *", t.Minute(), t.Hour(), t.Day(), t.Month()), "once", nil

	case "cron":
		if group.CronExpression == "" {
			return "", "", fmt.Errorf("Cron 表达式为空: ID=%d", group.ID)
		}
		if _, err := cron.ParseStandard(group.CronExpression); err != nil {
			return "", "", fmt.Errorf("Cron 表达式无效: ID=%d, expr=%s: %w", group.ID, group.CronExpression, err)
		}
		return group.CronExpression, "cron", nil

	default:
		return "", "", fmt.Errorf("不支持的调度类型: %s", group.ScheduleType)
	}
}

// addJobMemoryLocked 仅在 s.mu 锁内完成内存 cron entry 注册与 s.jobs 更新，不执行任何 DB I/O（L-26）。
func (s *TaskScheduler) addJobMemoryLocked(group *models.TaskGroup) (time.Time, error) {
	if !group.ScheduleEnabled {
		logger.Debug("TaskScheduler", "-", "任务组未启用调度，跳过: ID=%d", group.ID)
		return time.Time{}, nil
	}

	cronSpec, scheduleType, err := resolveScheduleCronSpec(group)
	if err != nil {
		return time.Time{}, err
	}

	// 若同 ID 已有旧 entry，先摘除避免内存泄露重复 entry
	if existing, ok := s.jobs[group.ID]; ok && existing != nil && s.scheduler != nil {
		s.scheduler.Remove(existing.CronID)
		delete(s.jobs, group.ID)
	}

	job := &scheduledTaskGroup{
		TaskGroupID:   group.ID,
		TaskGroupName: group.Name,
		CronExpr:      cronSpec,
		ScheduleType:  scheduleType,
	}

	cronID, err := s.scheduler.AddFunc(cronSpec, s.createExecuteFunc(job))
	if err != nil {
		return time.Time{}, fmt.Errorf("注册 cron 任务失败: %w", err)
	}

	job.CronID = cronID
	s.jobs[group.ID] = job

	nextRun := s.scheduler.Entry(cronID).Next
	logger.Info("TaskScheduler", "-", "已注册调度任务: ID=%d, Name=%s, Type=%s, Cron=%s, NextRun=%v",
		group.ID, group.Name, scheduleType, cronSpec, nextRun)
	return nextRun, nil
}

// removeJobMemoryLocked 仅在 s.mu 锁内移除内存调度映射与 cron entry，不执行任何 DB I/O（L-26）。
func (s *TaskScheduler) removeJobMemoryLocked(taskGroupID uint) bool {
	job, exists := s.jobs[taskGroupID]
	if !exists {
		return false
	}
	if s.scheduler != nil {
		s.scheduler.Remove(job.CronID)
	}
	delete(s.jobs, taskGroupID)
	return true
}

// ==================== 触发执行 ====================

// createExecuteFunc 创建调度执行函数
func (s *TaskScheduler) createExecuteFunc(job *scheduledTaskGroup) func() {
	return func() {
		triggerTime := time.Now()
		defer func() {
			if r := recover(); r != nil {
				logger.Error("TaskScheduler", "-", "调度执行回调发生 panic: TaskGroupID=%d, Name=%s, panic=%v\n%s",
					job.TaskGroupID, job.TaskGroupName, r, debug.Stack())
			}
		}()
		logger.Info("TaskScheduler", "-", "调度触发: TaskGroupID=%d, Name=%s, TriggerTime=%v",
			job.TaskGroupID, job.TaskGroupName, triggerTime)

		// 一次性调度：立即从 cron 调度器移除（防止重复触发），但暂不更新数据库
		if job.ScheduleType == "once" {
			s.mu.Lock()
			if !s.stopping.Load() && s.scheduler != nil {
				s.scheduler.Remove(job.CronID)
				delete(s.jobs, job.TaskGroupID)
			}
			s.mu.Unlock()
		}

		// 检查是否存在活跃运行
		if s.hasActiveRun(job.TaskGroupID) {
			reason := "存在活跃运行，跳过本次调度"
			logger.Warn("TaskScheduler", "-", "调度跳过: ID=%d, 原因=%s", job.TaskGroupID, reason)
			s.recordScheduleLog(job, triggerTime, "skipped", "", reason)
			s.emitScheduleEvent(job, EventTypeScheduleSkipped, reason)
			// 一次性调度被跳过：需要禁用，避免用户困惑
			// cron job 已从内存移除，不会再自动触发
			if job.ScheduleType == "once" {
				s.disableOnceSchedule(job.TaskGroupID)
			}
			return
		}

		// 调用 TaskLaunchService 启动任务
		runID, err := s.launchService.StartTaskGroupWithSource(context.Background(), job.TaskGroupID, "schedule")
		if err != nil {
			logger.Error("TaskScheduler", "-", "调度执行失败: ID=%d, %v", job.TaskGroupID, err)
			// L-10 兜底防线：若目标任务组已被删除，自动摘除内存中的幽灵调度任务，停止周期性刷错
			if errors.Is(err, gorm.ErrRecordNotFound) {
				logger.Warn("TaskScheduler", "-", "检测到任务组已不存在，自动注销幽灵调度任务: ID=%d", job.TaskGroupID)
				if rmErr := s.RemoveSchedule(job.TaskGroupID); rmErr != nil {
					logger.Warn("TaskScheduler", "-", "自动注销幽灵调度任务失败: ID=%d, err=%v", job.TaskGroupID, rmErr)
				}
				s.recordScheduleLog(job, triggerTime, "skipped", "", "任务组已删除，自动注销调度")
				s.emitScheduleEvent(job, EventTypeScheduleSkipped, "任务组已删除，自动注销调度")
				return
			}
			s.recordScheduleLog(job, triggerTime, "failed", "", err.Error())
			s.updateScheduleError(job.TaskGroupID, err.Error())
			s.emitScheduleEvent(job, EventTypeScheduleFailed, err.Error())
			// 执行失败也禁用一次性调度，避免反复失败
			if job.ScheduleType == "once" {
				s.disableOnceSchedule(job.TaskGroupID)
			}
			return
		}

		logger.Info("TaskScheduler", "-", "调度执行成功: ID=%d, RunID=%s", job.TaskGroupID, runID)
		s.recordScheduleLog(job, triggerTime, "triggered", runID, "")
		s.updateLastScheduledRun(job.TaskGroupID, runID, triggerTime)
		s.emitScheduleEvent(job, EventTypeScheduleTriggered, "")

		// 一次性调度成功执行后禁用
		if job.ScheduleType == "once" {
			s.disableOnceSchedule(job.TaskGroupID)
		}

		// 更新最后触发时间
		s.mu.Lock()
		if !s.stopping.Load() {
			s.lastTriggerTime = triggerTime
		}
		s.mu.Unlock()

		atomic.AddInt64(&s.totalTriggers, 1)
	}
}

// ==================== 辅助方法 ====================

// hasActiveRun 检查指定 TaskGroup 是否有活跃运行
// 使用 ListRunningRuns 查询所有处于 pending/running 状态的运行记录
func (s *TaskScheduler) hasActiveRun(taskGroupID uint) bool {
	if s.launchService == nil || s.launchService.taskexec == nil {
		return false
	}
	runs, err := s.launchService.taskexec.GetRepository().ListRunningRuns(context.Background())
	if err != nil {
		logger.Warn("TaskScheduler", "-", "查询活跃运行失败: %v", err)
		return false
	}
	for _, run := range runs {
		if run.TaskGroupID == taskGroupID {
			return true
		}
	}
	return false
}

// disableExpiredOnceSchedule 锁外自动禁用已过期的存量一次性调度，并记录 skipped 日志与事件（L-21）。
func (s *TaskScheduler) disableExpiredOnceSchedule(group *models.TaskGroup) {
	if group == nil {
		return
	}
	errMsg := "计划时间已过，未执行"
	if err := config.DisableTaskGroupOnceSchedule(group.ID, &errMsg); err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		logger.Error("TaskScheduler", "-", "自动禁用过期一次性调度失败: ID=%d, %v", group.ID, err)
	}

	cronDesc := ""
	if group.OnceScheduledAt != nil {
		cronDesc = group.OnceScheduledAt.Format(time.RFC3339)
	}
	job := &scheduledTaskGroup{
		TaskGroupID:   group.ID,
		TaskGroupName: group.Name,
		CronExpr:      cronDesc,
		ScheduleType:  "once",
	}
	skipReason := "计划时间已过，应用重启后自动禁用"
	s.recordScheduleLog(job, time.Now(), "skipped", "", skipReason)
	s.emitScheduleEvent(job, EventTypeScheduleSkipped, skipReason)
	logger.Warn("TaskScheduler", "-", "一次性调度时间已过，已自动禁用: ID=%d, ScheduledAt=%v", group.ID, group.OnceScheduledAt)
}

// disableOnceSchedule 一次性调度触发后自动禁用（L-09 & L-26：锁内只摘除内存映射，锁外执行列级 DB 更新）
func (s *TaskScheduler) disableOnceSchedule(taskGroupID uint) {
	s.opMu.Lock()
	defer s.opMu.Unlock()

	s.mu.Lock()
	if job, exists := s.jobs[taskGroupID]; exists {
		if s.scheduler != nil {
			s.scheduler.Remove(job.CronID)
		}
		delete(s.jobs, taskGroupID)
	}
	s.mu.Unlock()

	if err := config.DisableTaskGroupOnceSchedule(taskGroupID, nil); err != nil {
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			logger.Error("TaskScheduler", "-", "禁用一次性调度失败: ID=%d, %v", taskGroupID, err)
		}
		return
	}

	logger.Info("TaskScheduler", "-", "一次性调度已自动禁用: ID=%d", taskGroupID)
}

// updateNextRunAt 更新下次执行时间（L-09 列级更新）
func (s *TaskScheduler) updateNextRunAt(taskGroupID uint, nextRun *time.Time) {
	if err := config.UpdateTaskGroupScheduleRuntime(taskGroupID, map[string]interface{}{
		"next_run_at": nextRun,
	}); err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		logger.Warn("TaskScheduler", "-", "更新任务组下次执行时间失败: ID=%d, %v", taskGroupID, err)
	}
}

// updateLastScheduledRun 更新最近调度执行信息（L-09 列级更新）
func (s *TaskScheduler) updateLastScheduledRun(taskGroupID uint, runID string, triggerTime time.Time) {
	if err := config.UpdateTaskGroupScheduleRuntime(taskGroupID, map[string]interface{}{
		"last_scheduled_run_id": runID,
		"last_scheduled_at":     &triggerTime,
		"schedule_error":        "",
	}); err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		logger.Warn("TaskScheduler", "-", "更新任务组最近调度记录失败: ID=%d, %v", taskGroupID, err)
	}
}

// updateScheduleError 更新调度错误信息（L-09 列级更新）
func (s *TaskScheduler) updateScheduleError(taskGroupID uint, errMsg string) {
	if err := config.UpdateTaskGroupScheduleRuntime(taskGroupID, map[string]interface{}{
		"schedule_error": errMsg,
	}); err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
		logger.Warn("TaskScheduler", "-", "更新任务组调度错误失败: ID=%d, %v", taskGroupID, err)
	}
}

// ==================== 查询方法 ====================

// GetStatus 获取调度器状态
func (s *TaskScheduler) GetStatus() *TaskSchedulerStatus {
	s.mu.RLock()
	defer s.mu.RUnlock()

	status := &TaskSchedulerStatus{
		IsRunning:      s.running,
		ScheduledCount: len(s.jobs),
		TotalTriggers:  atomic.LoadInt64(&s.totalTriggers),
	}

	if s.running {
		status.StartTime = s.startTime
		if !s.lastTriggerTime.IsZero() {
			lastTime := s.lastTriggerTime
			status.LastTriggerTime = &lastTime
		}
	}

	return status
}

// GetScheduledTaskGroups 获取已调度的任务组 ID 列表
func (s *TaskScheduler) GetScheduledTaskGroups() []uint {
	s.mu.RLock()
	defer s.mu.RUnlock()

	ids := make([]uint, 0, len(s.jobs))
	for id := range s.jobs {
		ids = append(ids, id)
	}
	return ids
}

// GetScheduleInfo 获取指定任务组的调度信息
func (s *TaskScheduler) GetScheduleInfo(taskGroupID uint) (*scheduledTaskGroup, bool) {
	s.mu.RLock()
	defer s.mu.RUnlock()

	job, exists := s.jobs[taskGroupID]
	return job, exists
}

// GetCronEntry 获取 Cron 条目信息
func (s *TaskScheduler) GetCronEntry(id cron.EntryID) cron.Entry {
	s.mu.RLock()
	sched := s.scheduler
	s.mu.RUnlock()
	if sched == nil {
		return cron.Entry{}
	}
	return sched.Entry(id)
}

// ==================== 调度日志记录 ====================

// recordScheduleLog 记录调度执行日志
func (s *TaskScheduler) recordScheduleLog(
	job *scheduledTaskGroup,
	triggerTime time.Time,
	status string,
	runID string,
	reason string,
) {
	log := &TaskScheduleLog{
		TaskGroupID:    job.TaskGroupID,
		TaskGroupName:  job.TaskGroupName,
		CronExpression: job.CronExpr,
		TriggeredAt:    triggerTime,
		RunID:          runID,
		Status:         status,
		SkipReason:     reason,
		CreatedAt:      time.Now(),
	}

	if status == "triggered" && runID != "" {
		now := time.Now()
		log.ActualRunAt = &now
	}

	if status == "failed" {
		log.Error = reason
	}

	if err := s.saveScheduleLog(log); err != nil {
		logger.Error("TaskScheduler", "-", "保存调度日志失败: %v", err)
	}
}

// 设计说明：调度日志的 CRUD 操作通过注入的 db 引用直接访问，
// 而非通过 taskexec.Repository 接口，因为调度日志属于调度器自身的领域，
// 不属于任务执行的核心 Repository 职责范围。

// saveScheduleLog 保存调度日志到数据库
func (s *TaskScheduler) saveScheduleLog(log *TaskScheduleLog) error {
	if s.db == nil {
		return fmt.Errorf("数据库未初始化")
	}
	return s.db.Create(log).Error
}

// ListScheduleLogs 查询调度日志（L-22 修复：taskGroupID == 0 表示查询全部任务组的调度日志）
func (s *TaskScheduler) ListScheduleLogs(taskGroupID uint, limit int) ([]TaskScheduleLog, error) {
	if s.db == nil {
		return nil, fmt.Errorf("数据库未初始化")
	}

	var logs []TaskScheduleLog
	query := s.db.Order("triggered_at DESC, id DESC")
	if taskGroupID > 0 {
		query = query.Where("task_group_id = ?", taskGroupID)
	}
	if limit > 0 {
		query = query.Limit(limit)
	}
	if err := query.Find(&logs).Error; err != nil {
		return nil, err
	}
	return logs, nil
}

// CleanupScheduleLogs 按保留天数与最大行数双限清理历史调度日志（L-22）。
// retentionDays > 0 时先清理早于 retentionDays 天的记录；maxRows > 0 时仅保留最新 maxRows 条。
func (s *TaskScheduler) CleanupScheduleLogs(retentionDays, maxRows int) (int64, error) {
	if s.db == nil {
		return 0, fmt.Errorf("数据库未初始化")
	}

	var totalDeleted int64

	if retentionDays > 0 {
		cutoff := time.Now().AddDate(0, 0, -retentionDays)
		res := s.db.Where("triggered_at < ?", cutoff).Delete(&TaskScheduleLog{})
		if res.Error != nil {
			return totalDeleted, res.Error
		}
		totalDeleted += res.RowsAffected
	}

	if maxRows > 0 {
		var count int64
		if err := s.db.Model(&TaskScheduleLog{}).Count(&count).Error; err != nil {
			return totalDeleted, err
		}
		if count > int64(maxRows) {
			res := s.db.Exec(
				"DELETE FROM task_schedule_logs WHERE id NOT IN (SELECT id FROM task_schedule_logs ORDER BY triggered_at DESC, id DESC LIMIT ?)",
				maxRows,
			)
			if res.Error != nil {
				return totalDeleted, res.Error
			}
			totalDeleted += res.RowsAffected
		}
	}

	return totalDeleted, nil
}

// ==================== 事件发布 ====================

// emitScheduleEvent 发布调度事件到 EventBus
// 使用 Emit（异步）而非 EmitSync（同步），避免阻塞 cron 调度线程
func (s *TaskScheduler) emitScheduleEvent(job *scheduledTaskGroup, eventType EventType, message string) {
	if s.eventBus == nil {
		return
	}

	event := &TaskEvent{
		ID:        newEventID(),
		RunID:     "", // 调度事件不关联具体 RunID
		Type:      eventType,
		Level:     EventLevelInfo,
		Message:   message,
		Timestamp: time.Now(),
		Payload: map[string]interface{}{
			"taskGroupId":    job.TaskGroupID,
			"taskGroupName":  job.TaskGroupName,
			"cronExpression": job.CronExpr,
			"scheduleType":   job.ScheduleType,
		},
	}

	if eventType == EventTypeScheduleFailed {
		event.Level = EventLevelError
	} else if eventType == EventTypeScheduleSkipped {
		event.Level = EventLevelWarn
	}

	s.eventBus.Emit(event)
}
