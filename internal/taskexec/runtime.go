package taskexec

import (
	"context"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime/debug"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/metrics"
	"github.com/NetWeaverGo/core/internal/report"
)

// RuntimeContext 运行时上下文 - 供StageExecutor使用
type RuntimeContext interface {
	// 基础信息
	RunID() string
	Context() context.Context

	// 状态更新
	UpdateRun(patch *RunPatch) error
	UpdateStage(stageID string, patch *StagePatch) error
	UpdateUnit(unitID string, patch *UnitPatch) error

	// 事件发射
	Emit(event *TaskEvent)

	// 日志
	Logger(scope LogScope) RuntimeLogger

	// 取消检查
	IsCancelled() bool

	// 获取设备日志路径
	GetDeviceLogPaths(targetKey string) report.DeviceLogPaths
}

// TriggerSourceProvider 可选扩展接口：实现者可提供运行触发来源（如 manual / schedule）。
// 采用可选接口而非向 RuntimeContext 直接加方法，避免破坏测试中的 mock 实现。
type TriggerSourceProvider interface {
	TriggerSource() string
}

// runtimeTriggerSource 解析运行时触发来源；未实现扩展接口或为空时回退为 manual。
func runtimeTriggerSource(ctx RuntimeContext) string {
	if provider, ok := ctx.(TriggerSourceProvider); ok {
		if source := strings.ToLower(strings.TrimSpace(provider.TriggerSource())); source != "" {
			return source
		}
	}
	return "manual"
}

// defaultRuntimeContext 默认运行时上下文实现
type defaultRuntimeContext struct {
	runID         string
	ctx           context.Context
	cancel        context.CancelFunc
	repo          Repository
	eventBus      *EventBus
	logger        RuntimeLogger
	logStore      *report.ExecutionLogStore
	snapshotHub   *SnapshotHub
	triggerSource string
	// M4: Unit 进入终态时回调 RuntimeManager 释放其占用的活跃目标（Unit 级）。
	onUnitTerminal func(unitID string)
}

// RunID 获取RunID
func (c *defaultRuntimeContext) RunID() string {
	return c.runID
}

// TriggerSource 获取触发来源
func (c *defaultRuntimeContext) TriggerSource() string {
	return c.triggerSource
}

// Context 获取上下文
func (c *defaultRuntimeContext) Context() context.Context {
	return c.ctx
}

// persistenceCtx 返回不受运行取消影响的状态落库上下文，确保取消/中止终态能够可靠写入数据库与快照。
func (c *defaultRuntimeContext) persistenceCtx() context.Context {
	if c.ctx == nil {
		return context.Background()
	}
	return context.WithoutCancel(c.ctx)
}

// UpdateRun 更新Run状态
func (c *defaultRuntimeContext) UpdateRun(patch *RunPatch) error {
	err := c.repo.UpdateRun(c.persistenceCtx(), c.runID, patch)
	if err != nil {
		return err
	}

	if !c.applyRunPatchToSnapshot(patch) {
		c.refreshSnapshot()
	}
	return nil
}

// UpdateStage 更新Stage状态
func (c *defaultRuntimeContext) UpdateStage(stageID string, patch *StagePatch) error {
	if err := c.repo.UpdateStage(c.persistenceCtx(), stageID, patch); err != nil {
		return err
	}
	if !c.applyStagePatchToSnapshot(stageID, patch) {
		c.refreshSnapshot()
	}
	return nil
}

// UpdateUnit 更新Unit状态
func (c *defaultRuntimeContext) UpdateUnit(unitID string, patch *UnitPatch) error {
	if err := c.repo.UpdateUnit(c.persistenceCtx(), unitID, patch); err != nil {
		return err
	}
	if !c.applyUnitPatchToSnapshot(unitID, patch) {
		c.refreshSnapshot()
	}
	if patch != nil && patch.Status != nil && UnitStatus(*patch.Status).IsTerminal() && c.onUnitTerminal != nil {
		c.onUnitTerminal(unitID)
	}
	return nil
}

// Emit 发射事件
// L-13 修复：关键生命周期/阶段边界与错误事件前先排空异步缓冲（保证顺序不抢跑），再走 EmitSync；
// 高频进度/命令日志事件在事件总线已启动时走异步 Emit（dispatchLoop 共享 syncSem 保障串行有序）。
func (c *defaultRuntimeContext) Emit(event *TaskEvent) {
	if event == nil || c.eventBus == nil {
		return
	}
	if isCriticalLifecycleEvent(event.Type) || !c.eventBus.IsStarted() {
		if event.Type == EventTypeRunFinished || event.Type == EventTypeRunAborted {
			flushCtx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			if err := c.eventBus.Flush(flushCtx); err != nil {
				logger.Warn("TaskExec", c.runID, "发射终态事件前排空事件总线失败: type=%s, err=%v", event.Type, err)
			}
			cancel()
		}
		if err := c.eventBus.EmitSync(event); err != nil {
			logger.Warn("TaskExec", c.runID, "同步发射关键事件失败: type=%s, err=%v", event.Type, err)
		}
		return
	}
	c.eventBus.Emit(event)
}

func isCriticalLifecycleEvent(eventType EventType) bool {
	switch eventType {
	case EventTypeRunStarted, EventTypeRunFinished, EventTypeRunAborted,
		EventTypeStageStarted, EventTypeStageFinished, EventTypeStageSkipped,
		EventTypeError:
		return true
	default:
		return false
	}
}

// Logger 获取日志记录器
func (c *defaultRuntimeContext) Logger(scope LogScope) RuntimeLogger {
	return c.logger
}

// IsCancelled 检查是否已取消
func (c *defaultRuntimeContext) IsCancelled() bool {
	select {
	case <-c.ctx.Done():
		return true
	default:
		return false
	}
}

// GetDeviceLogPaths 获取设备日志路径
func (c *defaultRuntimeContext) GetDeviceLogPaths(targetKey string) report.DeviceLogPaths {
	if c.logStore == nil {
		return report.DeviceLogPaths{}
	}
	return c.logStore.GetDeviceLogPaths(targetKey)
}

// RuntimeManager 运行时管理器
type RuntimeManager struct {
	repo           Repository
	eventBus       *EventBus
	snapshotHub    *SnapshotHub
	eventProjector *AsyncTaskEventProjector
	executorReg    *ExecutorRegistry
	loggerFactory  LoggerFactory

	runningRuns       map[string]*defaultRuntimeContext
	logStores         map[string]*report.ExecutionLogStore
	activeTargets     map[string]map[string]struct{}            // runID -> 内存活跃目标 device_ip 集合
	activeTargetUnits map[string]map[string]map[string]struct{} // M4: runID -> device_ip -> 非终态 unitID 集合
	unitTargetIndex   map[string]activeUnitTargetRef            // M4: unitID -> {runID, device_ip}
	materializedRuns  map[string]bool                           // M4: 已完成首个 device_ip Stage 整批物化的 runID
	mu                sync.RWMutex

	// 周期性终态快照淘汰协程控制（L-11）
	evictStopCh    chan struct{}
	evictWg        sync.WaitGroup
	evictStarted   bool
	evictCloseOnce sync.Once

	// C-003 修复：stopping 标志位，阻止在 Stop 期间注册新的 run
	stopping bool
}

// activeUnitTargetRef 记录已物化 Unit 与其所属 Run 及目标 device_ip 的映射，用于终态时 O(1) 释放活跃目标。
type activeUnitTargetRef struct {
	runID string
	ip    string
}

// NewRuntimeManager 创建运行时管理器
func NewRuntimeManager(repo Repository, eventBus *EventBus, snapshotHub *SnapshotHub) *RuntimeManager {
	manager := &RuntimeManager{
		repo:              repo,
		eventBus:          eventBus,
		snapshotHub:       snapshotHub,
		executorReg:       NewExecutorRegistry(),
		runningRuns:       make(map[string]*defaultRuntimeContext),
		logStores:         make(map[string]*report.ExecutionLogStore),
		activeTargets:     make(map[string]map[string]struct{}),
		activeTargetUnits: make(map[string]map[string]map[string]struct{}),
		unitTargetIndex:   make(map[string]activeUnitTargetRef),
		materializedRuns:  make(map[string]bool),
		evictStopCh:       make(chan struct{}),
	}
	if repo != nil && eventBus != nil {
		manager.eventProjector = NewAsyncTaskEventProjector(repo)
		eventBus.Subscribe(manager.eventProjector.Handler())
	}
	if eventBus != nil {
		GetGlobalSuspendManager().SetOnRegister(func(req *SuspendRequest) {
			if req == nil || req.RunID == "" {
				return
			}
			evt := NewTaskEvent(req.RunID, EventTypeUnitProgress, fmt.Sprintf("设备 %s 挂起等待人工审批: %s", req.DeviceIP, req.Prompt)).
				WithLevel(EventLevelWarn).
				WithPayload("suspended", true).
				WithPayload("requestId", req.ID).
				WithPayload("deviceIp", req.DeviceIP).
				WithPayload("prompt", req.Prompt).
				WithPayload("command", req.Command)
			eventBus.Emit(evt)
		})
	}
	return manager
}

// SetLoggerFactory 设置日志工厂
func (m *RuntimeManager) SetLoggerFactory(factory LoggerFactory) {
	m.loggerFactory = factory
}

// RegisterExecutor 注册Stage执行器
func (m *RuntimeManager) RegisterExecutor(executor StageExecutor) {
	m.executorReg.Register(executor)
}

// Start 启动事件总线及后台终态快照清理循环
func (m *RuntimeManager) Start() {
	m.eventBus.Start()
	if m.snapshotHub == nil {
		return
	}
	// 在 m.mu 下统一守卫 evictStarted 与 m.stopping，彻底消除与 Stop() 中 evictWg.Wait() 的并发 Add/Wait 竞态
	m.mu.Lock()
	if m.stopping || m.evictStarted {
		m.mu.Unlock()
		return
	}
	m.evictStarted = true
	m.evictWg.Add(1)
	m.mu.Unlock()

	go func() {
		defer m.evictWg.Done()
		defer func() {
			if r := recover(); r != nil {
				logger.Error("TaskExec", "-", "快照清理协程发生 panic: %v\n%s", r, debug.Stack())
			}
		}()
		ticker := time.NewTicker(5 * time.Minute)
		defer ticker.Stop()
		for {
			select {
			case <-m.evictStopCh:
				return
			case now := <-ticker.C:
				if evicted := m.snapshotHub.EvictExpired(now); evicted > 0 {
					logger.Debug("TaskExec", "-", "后台清理过期终态快照: count=%d", evicted)
				}
			}
		}
	}()
	logger.Info("TaskExec", "-", "任务运行时管理器已启动")
}

// GetEventBus 获取事件总线（用于事件桥接）
func (m *RuntimeManager) GetEventBus() *EventBus {
	return m.eventBus
}

// ActiveTargetIPs 返回内存中所有正在运行任务的目标 device_ip 集合，用于消除异步落库窗口期的冲突漏检。
func (m *RuntimeManager) ActiveTargetIPs() map[string]struct{} {
	result := make(map[string]struct{})
	if m == nil {
		return result
	}
	m.mu.RLock()
	defer m.mu.RUnlock()
	for _, targets := range m.activeTargets {
		for ip := range targets {
			result[ip] = struct{}{}
		}
	}
	return result
}

// registerMaterializedStageUnits 将整批已物化的 device_ip Unit 注册到 Unit 级活跃目标跟踪中（M4）。
// 仅非终态 Unit 会加入活跃集合；若本次是该 Run 首个包含 device_ip 的 Stage 整批物化完成，
// 会按已物化的非终态 device_ip Unit 同步刷新 activeTargets[runID]，既避免物化中途活跃目标短暂缩水，
// 又避免初始即终态（如 unsupported）的设备被误留为活跃目标。
func (m *RuntimeManager) registerMaterializedStageUnits(runID string, units []*TaskRunUnit) {
	if m == nil || runID == "" || len(units) == 0 {
		return
	}
	hasDeviceUnit := false
	for _, unit := range units {
		if unit != nil && unit.TargetType == "device_ip" {
			hasDeviceUnit = true
			break
		}
	}
	if !hasDeviceUnit {
		return
	}

	m.mu.Lock()
	defer m.mu.Unlock()

	if m.activeTargets == nil {
		m.activeTargets = make(map[string]map[string]struct{})
	}
	if m.activeTargetUnits == nil {
		m.activeTargetUnits = make(map[string]map[string]map[string]struct{})
	}
	if m.unitTargetIndex == nil {
		m.unitTargetIndex = make(map[string]activeUnitTargetRef)
	}
	if m.materializedRuns == nil {
		m.materializedRuns = make(map[string]bool)
	}

	firstDeviceStageMaterialization := !m.materializedRuns[runID]
	unitsByIP := m.activeTargetUnits[runID]
	if unitsByIP == nil {
		unitsByIP = make(map[string]map[string]struct{})
		m.activeTargetUnits[runID] = unitsByIP
	}
	targets := m.activeTargets[runID]
	if targets == nil {
		targets = make(map[string]struct{})
		m.activeTargets[runID] = targets
	}

	for _, unit := range units {
		if unit == nil || unit.TargetType != "device_ip" {
			continue
		}
		ip := strings.TrimSpace(unit.TargetKey)
		if ip == "" || UnitStatus(unit.Status).IsTerminal() {
			continue
		}
		unitSet := unitsByIP[ip]
		if unitSet == nil {
			unitSet = make(map[string]struct{})
			unitsByIP[ip] = unitSet
		}
		unitSet[unit.ID] = struct{}{}
		m.unitTargetIndex[unit.ID] = activeUnitTargetRef{runID: runID, ip: ip}
		targets[ip] = struct{}{}
	}

	if firstDeviceStageMaterialization {
		m.materializedRuns[runID] = true
		if len(unitsByIP) == 0 {
			delete(m.activeTargetUnits, runID)
			delete(m.activeTargets, runID)
			return
		}
		refreshed := make(map[string]struct{}, len(unitsByIP))
		for ip := range unitsByIP {
			refreshed[ip] = struct{}{}
		}
		m.activeTargets[runID] = refreshed
	}
}

// markUnitTargetTerminal 在 Unit 进入终态时释放其 Unit 级活跃目标占用（M4）。
// 仅当同一 Run 同一 device_ip 下所有 Unit 均已终态时，才从 activeTargets 移除该 IP。
func (m *RuntimeManager) markUnitTargetTerminal(unitID string) {
	if m == nil || unitID == "" {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()

	ref, ok := m.unitTargetIndex[unitID]
	if !ok {
		return
	}
	delete(m.unitTargetIndex, unitID)

	unitsByIP := m.activeTargetUnits[ref.runID]
	if unitsByIP == nil {
		return
	}
	unitSet := unitsByIP[ref.ip]
	if unitSet == nil {
		return
	}
	delete(unitSet, unitID)
	if len(unitSet) > 0 {
		return
	}
	delete(unitsByIP, ref.ip)
	if len(unitsByIP) == 0 {
		delete(m.activeTargetUnits, ref.runID)
	}
	if targets := m.activeTargets[ref.runID]; targets != nil {
		delete(targets, ref.ip)
		if len(targets) == 0 {
			delete(m.activeTargets, ref.runID)
		}
	}
}

func collectPlanTargetIPs(plan *ExecutionPlan) map[string]struct{} {
	targets := make(map[string]struct{})
	if plan == nil {
		return targets
	}
	for _, stage := range plan.Stages {
		for _, unit := range stage.Units {
			if unit.Target.Type == "device_ip" && strings.TrimSpace(unit.Target.Key) != "" {
				targets[strings.TrimSpace(unit.Target.Key)] = struct{}{}
			}
		}
	}
	return targets
}

// Stop 停止运行时（先置 stopping 并取消/收尾活跃运行，最后停止事件总线确保终态事件可送达）。
func (m *RuntimeManager) Stop() {
	// C-003 修复：使用写锁设置 stopping 标志并收集 runIDs，避免窗口期
	m.mu.Lock()
	m.stopping = true
	runIDs := make([]string, 0, len(m.runningRuns)+len(m.logStores))
	seen := make(map[string]struct{}, len(m.runningRuns)+len(m.logStores))
	for runID := range m.runningRuns {
		runIDs = append(runIDs, runID)
		seen[runID] = struct{}{}
	}
	for runID := range m.logStores {
		if _, exists := seen[runID]; exists {
			continue
		}
		runIDs = append(runIDs, runID)
	}
	m.mu.Unlock()

	for _, runID := range runIDs {
		m.finalizeRunResources(runID, nil)
	}

	// 停止后台快照清理协程（sync.Once 保证并发重复调用 Stop() 绝不触发 close of closed channel panic）
	m.evictCloseOnce.Do(func() {
		close(m.evictStopCh)
	})
	m.evictWg.Wait()

	m.eventBus.Stop()
	if m.eventProjector != nil {
		m.eventProjector.Close()
	}
	logger.Info("TaskExec", "-", "任务运行时管理器已停止")
}

func (m *RuntimeManager) flushEventPipeline(timeout time.Duration) {
	if m == nil {
		return
	}
	if timeout <= 0 {
		timeout = 3 * time.Second
	}
	ctx, cancel := context.WithTimeout(context.Background(), timeout)
	defer cancel()
	if m.eventBus != nil {
		if err := m.eventBus.Flush(ctx); err != nil {
			logger.Warn("TaskExec", "-", "排空事件总线异步队列超时或失败: %v", err)
		}
	}
	if m.eventProjector != nil {
		if err := m.eventProjector.Flush(ctx); err != nil {
			logger.Warn("TaskExec", "-", "刷盘异步事件队列超时或失败: %v", err)
		}
	}
}

// CreateRun 创建新的运行实例
func (m *RuntimeManager) CreateRun(definitionID, name, runKind string, metadata *RunMetadata) (*TaskRun, error) {
	launchSpecJSON := ""
	taskGroupID := uint(0)
	taskNameSnapshot := name
	triggerSource := "manual"
	if metadata != nil {
		launchSpecJSON = string(metadata.LaunchSpecJSON)
		taskGroupID = metadata.TaskGroupID
		if metadata.TaskNameSnapshot != "" {
			taskNameSnapshot = metadata.TaskNameSnapshot
		}
		if metadata.TriggerSource != "" {
			triggerSource = metadata.TriggerSource
		}
	}

	run := &TaskRun{
		ID:               newRunID(),
		TaskDefinitionID: definitionID,
		TaskGroupID:      taskGroupID,
		TaskNameSnapshot: taskNameSnapshot,
		LaunchSpecJSON:   launchSpecJSON,
		TriggerSource:    triggerSource,
		Name:             name,
		RunKind:          runKind,
		Status:           string(RunStatusPending),
		Progress:         0,
		CreatedAt:        time.Now(),
		UpdatedAt:        time.Now(),
	}

	if err := m.repo.CreateRun(context.Background(), run); err != nil {
		return nil, fmt.Errorf("创建运行实例失败: %w", err)
	}
	if m.snapshotHub != nil {
		m.snapshotHub.EnsureRun(run)
		m.snapshotHub.EvictExpired(time.Now())
	}

	return run, nil
}

// Execute 执行计划
func (m *RuntimeManager) Execute(ctx context.Context, plan *ExecutionPlan, def *TaskDefinition, metadata *RunMetadata) (*TaskRun, error) {
	if plan == nil {
		return nil, fmt.Errorf("execution plan is nil")
	}
	// L-05 修复：先检查 stopping 标志，避免停机期间在 DB 创建僵尸 pending Run
	m.mu.RLock()
	isStopping := m.stopping
	m.mu.RUnlock()
	if isStopping {
		return nil, fmt.Errorf("runtime manager is stopping, cannot execute new run")
	}

	definitionID := ""
	if def != nil {
		definitionID = def.ID
	}

	run, err := m.CreateRun(definitionID, plan.Name, plan.RunKind, metadata)
	if err != nil {
		return nil, err
	}

	// 创建运行时上下文
	runCtx, cancel := context.WithCancel(ctx)
	runtimeCtx := &defaultRuntimeContext{
		runID:          run.ID,
		triggerSource:  run.TriggerSource,
		ctx:            runCtx,
		cancel:         cancel,
		repo:           m.repo,
		eventBus:       m.eventBus,
		logger:         newNoopRuntimeLogger(),
		snapshotHub:    m.snapshotHub,
		onUnitTerminal: m.markUnitTargetTerminal,
	}

	enableRawLog := extractEnableRawLog(def)
	var store *report.ExecutionLogStore
	if createdStore, storeErr := report.NewExecutionLogStore(run.Name, time.Now()); storeErr != nil {
		logger.Error("TaskExec", run.ID, "创建执行日志存储失败: %v", storeErr)
		if m.loggerFactory != nil {
			runtimeCtx.logger = NewDefaultRuntimeLogger(m.loggerFactory)
		}
	} else {
		store = createdStore
		runtimeCtx.logStore = store
		factory := NewDefaultLoggerFactory(config.GetPathManager().GetStorageRoot(), store, enableRawLog)
		runtimeCtx.logger = NewDefaultRuntimeLogger(factory)
		logger.Debug("TaskExec", run.ID, "执行日志存储已创建: raw=%t", enableRawLog)
	}

	// C-003 & L-05 修复：在注册临界区内二次检查 stopping，若在 CreateRun 与注册窗口期进入停机，
	// 立即补偿将 DB 中刚创建的 pending Run 置为 cancelled，防止永久僵尸 pending 阻塞调度。
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		cancel()
		if store != nil {
			store.Close()
		}
		m.compensateStoppingRun(run)
		return nil, fmt.Errorf("runtime manager is stopping, cannot execute new run")
	}
	if store != nil {
		m.logStores[run.ID] = store
	}
	m.runningRuns[run.ID] = runtimeCtx
	m.activeTargets[run.ID] = collectPlanTargetIPs(plan)
	m.mu.Unlock()

	// 异步执行
	go m.executePlan(runtimeCtx, run, plan)

	return run, nil
}

// compensateStoppingRun 在 Execute 遭遇停机窗口时将已创建的 pending Run 补偿落盘为 cancelled。
func (m *RuntimeManager) compensateStoppingRun(run *TaskRun) {
	if run == nil {
		return
	}
	now := time.Now()
	cancelledStatus := string(RunStatusCancelled)
	patch := &RunPatch{
		Status:     &cancelledStatus,
		FinishedAt: &now,
	}
	if m.repo != nil {
		if err := m.repo.UpdateRun(context.Background(), run.ID, patch); err != nil {
			logger.Warn("TaskExec", run.ID, "停机窗口补偿取消 Run 失败: %v", err)
		}
	}
	if m.snapshotHub != nil {
		m.snapshotHub.ApplyRunPatch(run.ID, patch)
	}
	run.Status = cancelledStatus
	run.FinishedAt = &now
}

// persistRunMetrics 将本次运行的指标快照写入 task_runs.metrics_json（方案 §10.2）
func (m *RuntimeManager) persistRunMetrics(runtimeCtx *defaultRuntimeContext, runID string) {
	if runtimeCtx == nil {
		return
	}
	snapshot := metrics.Default.Snapshot(runID)
	data, err := json.Marshal(snapshot)
	if err != nil {
		logger.Warn("TaskExec", runID, "序列化运行指标失败: %v", err)
		return
	}
	metricsText := string(data)
	handler := NewErrorHandler(runID)
	handler.UpdateRunBestEffort(runtimeCtx, &RunPatch{MetricsJSON: &metricsText}, "写入运行指标")
	logger.Info("TaskExec", runID, "运行指标: %s", metricsText)
}

func (m *RuntimeManager) finalizeRunResources(runID string, fallbackCtx *defaultRuntimeContext) {
	// 释放本次运行的指标分桶与内存数据快照，防止内存泄漏（方案 §10.2 / §5.3.3）
	metrics.Default.Release(runID)
	ReleaseRunData(runID)
	var runtimeCtx *defaultRuntimeContext
	var store *report.ExecutionLogStore

	m.mu.Lock()
	runtimeCtx = m.runningRuns[runID]
	if runtimeCtx == nil {
		runtimeCtx = fallbackCtx
	}
	store = m.logStores[runID]
	if store == nil && fallbackCtx != nil {
		store = fallbackCtx.logStore
	}
	delete(m.runningRuns, runID)
	delete(m.logStores, runID)
	delete(m.activeTargets, runID)
	delete(m.materializedRuns, runID)
	if unitsByIP, ok := m.activeTargetUnits[runID]; ok {
		for _, unitIDs := range unitsByIP {
			for unitID := range unitIDs {
				delete(m.unitTargetIndex, unitID)
			}
		}
		delete(m.activeTargetUnits, runID)
	}
	m.mu.Unlock()

	if runtimeCtx != nil && runtimeCtx.cancel != nil {
		runtimeCtx.cancel()
	}

	if store != nil {
		m.persistFinalSnapshotLogs(runID, store)
		logger.Debug("TaskExec", runID, "关闭运行日志存储")
		store.Close()
	}

	// L-11 修复：收尾时顺带按 TTL/上限淘汰历史过期终态快照（不删除刚结束的当前 run，供前端立即查看终态结果页）
	if m.snapshotHub != nil {
		m.snapshotHub.EvictExpired(time.Now())
	}
}

// generateAndPersistReport 生成执行报告并创建 artifact 记录
func (m *RuntimeManager) generateAndPersistReport(runID string, finalStatus string) {
	if m.snapshotHub == nil {
		return
	}

	snapshot, ok := m.snapshotHub.Get(runID)
	if !ok || snapshot == nil {
		logger.Warn("TaskExec", runID, "无法获取快照，跳过报告生成")
		return
	}

	// 生成报告文件
	reportPath, err := m.exportExecutionReportCSV(runID, snapshot)
	if err != nil {
		logger.Error("TaskExec", runID, "生成报告失败: %v", err)
		return
	}

	if reportPath == "" {
		return
	}

	// 创建 artifact 记录
	handler := NewErrorHandler(runID)
	artifact := &TaskArtifact{
		ID:           newArtifactID(),
		TaskRunID:    runID,
		StageID:      "",
		UnitID:       "",
		ArtifactType: string(ArtifactTypeReport),
		ArtifactKey:  "execution_report",
		FilePath:     reportPath,
	}
	handler.ArtifactBestEffort(m.repo, context.Background(), artifact)
	logger.Info("TaskExec", runID, "执行报告已生成: %s", reportPath)
}

// exportExecutionReportCSV 生成执行报告 CSV 文件
func (m *RuntimeManager) exportExecutionReportCSV(runID string, snapshot *ExecutionSnapshot) (string, error) {
	if snapshot == nil {
		return "", nil
	}

	var outputDir string
	m.mu.RLock()
	if store := m.logStores[runID]; store != nil && store.StorageDir() != "" {
		outputDir = store.StorageDir()
	}
	m.mu.RUnlock()

	if outputDir == "" {
		t := time.Now()
		if snapshot.StartedAt != nil {
			t = *snapshot.StartedAt
		}
		dirName := report.FormatRunDirName(snapshot.TaskName, t)
		outputDir = filepath.Join(config.GetPathManager().GetStorageRoot(), "execution", dirName)
	}
	if err := os.MkdirAll(outputDir, 0755); err != nil {
		return "", fmt.Errorf("创建报告目录失败: %v", err)
	}

	reportName := "report.csv"
	reportPath := filepath.Join(outputDir, reportName)

	file, err := os.Create(reportPath)
	if err != nil {
		return "", fmt.Errorf("创建报告文件失败: %v", err)
	}
	defer file.Close()

	// 写入 UTF-8 BOM，以防止在中文系统的 Excel 中被默认以 ANSI/GBK 格式打开导致乱码
	if _, err := file.Write([]byte{0xEF, 0xBB, 0xBF}); err != nil {
		return "", fmt.Errorf("写入 UTF-8 BOM 失败: %w", err)
	}

	writer := csv.NewWriter(file)

	// 写入表头
	if err := writer.Write([]string{"Target IP", "Final Status", "Commands Executed", "Total Commands", "Message/Error"}); err != nil {
		return "", fmt.Errorf("写入表头失败: %v", err)
	}

	// 写入设备执行数据
	for _, unit := range snapshot.Units {
		if unit.TargetType != "device_ip" {
			continue
		}
		sanitizedErr := report.SanitizeContent("", "", "", unit.ErrorMessage)
		cleanedErr := strings.ReplaceAll(strings.ReplaceAll(sanitizedErr, "\r", ""), "\n", " | ")
		row := []string{
			report.SanitizeCSVCell(unit.TargetKey),
			report.SanitizeCSVCell(unit.Status),
			fmt.Sprintf("%d", unit.DoneSteps),
			fmt.Sprintf("%d", unit.TotalSteps),
			report.SanitizeCSVCell(cleanedErr),
		}
		if err := writer.Write(row); err != nil {
			return "", fmt.Errorf("写入数据行失败: %v", err)
		}
	}

	writer.Flush()
	if err := writer.Error(); err != nil {
		return "", fmt.Errorf("刷新报告 CSV 失败: %w", err)
	}
	return reportPath, nil
}
