package taskexec

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/ceas"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/parser"
	"github.com/NetWeaverGo/core/internal/repository"
	"gorm.io/gorm"
)

// TaskExecutionService 统一任务执行服务
type TaskExecutionService struct {
	runtime        *RuntimeManager
	compiler       *CompilerRegistry
	snapshot       *SnapshotHub
	repo           Repository
	db             *gorm.DB
	deviceRepo     repository.DeviceRepository
	parserProvider parser.ParserProvider
	startMu        sync.Mutex // 串行化直连 StartTask 的冲突校验与 Run 注册临界区
}

// NewTaskExecutionService 创建任务执行服务
func NewTaskExecutionService(db *gorm.DB, parserProvider parser.ParserProvider) *TaskExecutionService {
	repo := NewGormRepository(db)
	eventBus := NewEventBus(1000)
	snapshotHub := NewSnapshotHub(eventBus)
	runtime := NewRuntimeManager(repo, eventBus, snapshotHub)

	deviceRepo := repository.NewDeviceRepositoryWithDB(db)

	// 注册编译器
	compilerReg := NewCompilerRegistry()
	compilerReg.Register(string(RunKindNormal), NewNormalTaskCompilerWithRepo(nil, deviceRepo))
	compilerReg.Register(string(RunKindTopology), NewTopologyTaskCompiler(nil))
	compilerReg.Register(string(RunKindBackup), NewBackupTaskCompiler(nil))
	compilerReg.Register(string(RunKindCEAS), NewCEASTaskCompiler(nil))
	compilerReg.Register(string(RunKindInspection), NewInspectionTaskCompiler(nil, db))
	compilerReg.Register(string(RunKindBizCompare), NewBizCompareTaskCompiler(nil))

	// Register stage executors
	runtime.RegisterExecutor(NewDeviceCommandExecutor(repository.NewDeviceRepositoryWithDB(db)))
	runtime.RegisterExecutor(NewDeviceCollectExecutor(repository.NewDeviceRepositoryWithDB(db), db))
	runtime.RegisterExecutor(NewParseExecutor(db, parserProvider))
	runtime.RegisterExecutor(NewTopologyBuildExecutor(db))
	runtime.RegisterExecutor(NewBackupExecutor(repository.NewDeviceRepositoryWithDB(db), db))
	runtime.RegisterExecutor(NewCEASExecutor(repository.NewDeviceRepositoryWithDB(db), db))
	runtime.RegisterExecutor(NewInspectionCheckExecutor(repository.NewDeviceRepositoryWithDB(db), db, parserProvider))
	// 巡检三阶段编排执行器（仅在 InspectionPipelineMode=three_stage 时由编译器产出对应 Stage）
	runtime.RegisterExecutor(NewInspectionCollectExecutor(repository.NewDeviceRepositoryWithDB(db)))
	runtime.RegisterExecutor(NewInspectionParseExecutor(db, repository.NewDeviceRepositoryWithDB(db), parserProvider))
	runtime.RegisterExecutor(NewBizCompareExecutor(repository.NewDeviceRepositoryWithDB(db)))

	service := &TaskExecutionService{
		runtime:        runtime,
		compiler:       compilerReg,
		snapshot:       snapshotHub,
		repo:           repo,
		db:             db,
		deviceRepo:     deviceRepo,
		parserProvider: parserProvider,
	}

	return service
}

// Start 启动服务
func (s *TaskExecutionService) Start() {
	if s.repo != nil {
		recovered, err := recoverInterruptedRuns(s.repo, time.Now())
		if err != nil {
			logger.Error("TaskExec", "-", "启动恢复遗留活跃运行失败: recovered=%v err=%v", recovered, err)
		} else if len(recovered) > 0 {
			logger.Warn("TaskExec", "-", "启动时已补偿取消遗留活跃运行: runs=%v", recovered)
		}
	}
	s.runtime.Start()
}

// Stop 停止服务
func (s *TaskExecutionService) Stop() {
	logger.Info("TaskExec", "-", "停止统一任务执行服务")
	s.runtime.Stop()
}

type RunMetadata struct {
	TaskGroupID      uint
	TaskNameSnapshot string
	LaunchSpecJSON   []byte
	TriggerSource    string // "manual" | "schedule"
}

// CreateNormalTask 创建普通任务定义
func (s *TaskExecutionService) CreateNormalTask(name string, config *NormalTaskConfig) (*TaskDefinition, error) {
	configJSON, err := json.Marshal(config)
	if err != nil {
		return nil, fmt.Errorf("fail to marshal config: %w", err)
	}

	def := &TaskDefinition{
		ID:     newDefinitionID(),
		Name:   name,
		Kind:   string(RunKindNormal),
		Config: configJSON,
	}

	return def, nil
}

// CreateTopologyTask 创建拓扑任务定义
func (s *TaskExecutionService) CreateTopologyTask(name string, config *TopologyTaskConfig) (*TaskDefinition, error) {
	configJSON, err := json.Marshal(config)
	if err != nil {
		return nil, fmt.Errorf("fail to marshal config: %w", err)
	}

	def := &TaskDefinition{
		ID:     newDefinitionID(),
		Name:   name,
		Kind:   string(RunKindTopology),
		Config: configJSON,
	}

	return def, nil
}

// CreateCEASTask 创建CEAS硬件清单任务定义
func (s *TaskExecutionService) CreateCEASTask(name string, config *ceas.CEASTaskConfig) (*TaskDefinition, error) {
	configJSON, err := json.Marshal(config)
	if err != nil {
		return nil, fmt.Errorf("fail to marshal config: %w", err)
	}

	def := &TaskDefinition{
		ID:     newDefinitionID(),
		Name:   name,
		Kind:   string(RunKindCEAS),
		Config: configJSON,
	}

	return def, nil
}

// CreateInspectionTask 创建巡检任务定义
func (s *TaskExecutionService) CreateInspectionTask(name string, config *InspectionTaskConfig) (*TaskDefinition, error) {
	configJSON, err := json.Marshal(config)
	if err != nil {
		return nil, fmt.Errorf("fail to marshal config: %w", err)
	}

	def := &TaskDefinition{
		ID:     newDefinitionID(),
		Name:   name,
		Kind:   string(RunKindInspection),
		Config: configJSON,
	}

	return def, nil
}

// StartTask 启动任务
func (s *TaskExecutionService) StartTask(ctx context.Context, def *TaskDefinition) (string, error) {
	return s.StartTaskWithMetadata(ctx, def, nil)
}

// StartTaskWithMetadata 启动任务并附带运行元数据
func (s *TaskExecutionService) StartTaskWithMetadata(ctx context.Context, def *TaskDefinition, metadata *RunMetadata) (string, error) {
	plan, err := s.compiler.Compile(ctx, def)
	if err != nil {
		defID := ""
		defKind := ""
		if def != nil {
			defID = def.ID
			defKind = def.Kind
		}
		logger.Error("TaskExec", "-", "编译任务计划失败: defID=%s, kind=%s, err=%v", defID, defKind, err)
		return "", fmt.Errorf("fail to compile plan: %w", err)
	}

	s.startMu.Lock()
	defer s.startMu.Unlock()

	if conflictIPs, conflictErr := s.findConflictingPlanTargets(ctx, plan); conflictErr != nil {
		logger.Error("TaskExec", "-", "检查任务目标活跃冲突失败: runKind=%s, err=%v", plan.RunKind, conflictErr)
		return "", fmt.Errorf("check active run conflict failed: %w", conflictErr)
	} else if len(conflictIPs) > 0 {
		logger.Warn("TaskExec", "-", "拒绝启动任务：目标设备存在活跃运行冲突: runKind=%s, conflicts=%v", plan.RunKind, conflictIPs)
		return "", fmt.Errorf("目标设备存在活跃运行冲突: %s", strings.Join(conflictIPs, ", "))
	}

	run, err := s.runtime.Execute(ctx, plan, def, metadata)
	if err != nil {
		logger.Error("TaskExec", "-", "启动任务执行失败: runKind=%s, err=%v", plan.RunKind, err)
		return "", fmt.Errorf("fail to start task: %w", err)
	}

	return run.ID, nil
}

// findConflictingPlanTargets 检查已编译计划中的 device_ip 目标是否与当前活跃运行冲突，
// 使直连 CreateNormalTask/StartTask 调用同样受目标冲突护栏保护。
func (s *TaskExecutionService) findConflictingPlanTargets(ctx context.Context, plan *ExecutionPlan) ([]string, error) {
	if plan == nil {
		return nil, nil
	}
	targetSet := make(map[string]struct{})
	for _, stage := range plan.Stages {
		for _, unit := range stage.Units {
			if unit.Target.Type != "device_ip" {
				continue
			}
			if ip := strings.TrimSpace(unit.Target.Key); ip != "" {
				targetSet[ip] = struct{}{}
			}
		}
	}
	if len(targetSet) == 0 {
		return nil, nil
	}

	conflicts := make(map[string]struct{})
	if s.runtime != nil {
		for ip := range s.runtime.ActiveTargetIPs() {
			if _, ok := targetSet[ip]; ok {
				conflicts[ip] = struct{}{}
			}
		}
	}
	if s.repo != nil {
		runs, err := s.repo.ListRunningRuns(ctx)
		if err != nil {
			return nil, err
		}
		for _, run := range runs {
			units, unitErr := s.repo.GetUnitsByRun(ctx, run.ID)
			if unitErr != nil {
				return nil, unitErr
			}
			for _, unit := range units {
				if unit.TargetType != "device_ip" || UnitStatus(unit.Status).IsTerminal() {
					continue
				}
				if _, ok := targetSet[unit.TargetKey]; ok {
					conflicts[unit.TargetKey] = struct{}{}
				}
			}
		}
	}
	return mapKeysSorted(conflicts), nil
}

// CancelRun 取消运行
func (s *TaskExecutionService) CancelRun(runID string) error {
	return s.runtime.CancelRun(runID)
}

// GetSnapshot 获取执行快照
func (s *TaskExecutionService) GetSnapshot(runID string) (*ExecutionSnapshot, error) {
	return s.runtime.GetSnapshot(runID)
}

// GetSnapshotDelta 获取执行快照增量。
func (s *TaskExecutionService) GetSnapshotDelta(runID string) (*SnapshotDelta, error) {
	return s.runtime.GetSnapshotDelta(runID)
}

// ListRunning 获取运行中的任务
func (s *TaskExecutionService) ListRunning() []*ExecutionSnapshot {
	return s.runtime.ListRunningSnapshots()
}

// ListRuns 获取历史运行记录（L-19 修复：批量查询 Stage，SQL 次数从 1+N 降至恒定 2 次）
func (s *TaskExecutionService) ListRuns(limit int) ([]*RunSummary, error) {
	ctx := context.Background()
	runs, err := s.repo.ListRuns(ctx, limit)
	if err != nil {
		return nil, err
	}
	return s.buildRunSummaries(ctx, runs), nil
}

// ListRunsFiltered 按条件筛选历史运行记录（L-19 修复：批量查询 Stage，SQL 次数从 1+N 降至恒定 2 次）
func (s *TaskExecutionService) ListRunsFiltered(limit int, taskGroupID uint, runKind, status string) ([]*RunSummary, error) {
	ctx := context.Background()
	runs, err := s.repo.ListRunsFiltered(ctx, limit, taskGroupID, runKind, status)
	if err != nil {
		return nil, err
	}
	return s.buildRunSummaries(ctx, runs), nil
}

func (s *TaskExecutionService) buildRunSummaries(ctx context.Context, runs []TaskRun) []*RunSummary {
	summaries := make([]*RunSummary, 0, len(runs))
	if len(runs) == 0 {
		return summaries
	}

	runIDs := make([]string, 0, len(runs))
	for _, run := range runs {
		runIDs = append(runIDs, run.ID)
	}
	stagesByRun, err := s.repo.GetStagesByRunIDs(ctx, runIDs)
	if err != nil {
		logger.Warn("TaskExec", "-", "批量加载运行阶段失败，将降级返回基础摘要: count=%d, err=%v", len(runIDs), err)
		stagesByRun = nil
	}

	builder := NewSnapshotBuilder()
	for i := range runs {
		run := runs[i]
		summary := builder.BuildSummary(&run, stagesByRun[run.ID])
		summaries = append(summaries, summary)
	}
	return summaries
}

// GetRunStatus 获取运行状态
func (s *TaskExecutionService) GetRunStatus(runID string) (*TaskRun, error) {
	return s.repo.GetRun(context.Background(), runID)
}

// GetEventBus 获取事件总线（用于事件桥接）
func (s *TaskExecutionService) GetEventBus() *EventBus {
	return s.runtime.GetEventBus()
}

// GetRunArtifacts 获取指定运行的产物索引。
func (s *TaskExecutionService) GetRunArtifacts(runID string) ([]TaskArtifact, error) {
	if strings.TrimSpace(runID) == "" {
		return nil, fmt.Errorf("runID 不能为空")
	}
	return s.repo.GetArtifactsByRun(context.Background(), runID)
}

// GetRepository 获取仓库实例（供其他服务使用）
func (s *TaskExecutionService) GetRepository() Repository {
	return s.repo
}

// EvictRunSnapshot 主动从内存快照中心移除指定 run（用于删除历史记录时同步释放缓存）。
func (s *TaskExecutionService) EvictRunSnapshot(runID string) {
	if s != nil && s.snapshot != nil {
		s.snapshot.RemoveRun(runID)
	}
}

// CleanupTerminalSnapshots 清理内存快照中心中所有终态快照（用于批量清空历史记录）。
func (s *TaskExecutionService) CleanupTerminalSnapshots() {
	if s != nil && s.snapshot != nil {
		s.snapshot.Cleanup()
	}
}
