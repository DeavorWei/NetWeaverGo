package ui

import (
	"context"
	"strings"

	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/parser"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// TaskExecutionUIService 统一任务执行UI服务
// 仅暴露 run 维度查询、取消、订阅与拓扑查询能力。
type TaskExecutionUIService struct {
	service  *taskexec.TaskExecutionService
	bridge   *TaskExecutionEventBridge
	wailsApp *application.App
}

func NewTaskExecutionUIService(service *taskexec.TaskExecutionService) *TaskExecutionUIService {
	bridge := NewTaskExecutionEventBridge(service.GetEventBus(), service.GetSnapshotDelta)
	return &TaskExecutionUIService{
		service: service,
		bridge:  bridge,
	}
}

func (s *TaskExecutionUIService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	s.wailsApp = application.Get()
	if s.bridge != nil {
		s.bridge.SetWailsApp(s.wailsApp)
		s.bridge.Start()
	}
	return nil
}

func (s *TaskExecutionUIService) ServiceShutdown() error {
	if s.bridge != nil {
		s.bridge.Stop()
	}
	return nil
}

func (s *TaskExecutionUIService) GetTaskSnapshot(runID string) (*taskexec.ExecutionSnapshot, error) {
	snap, err := s.service.GetSnapshot(runID)
	if err != nil {
		logger.Error("TaskExecutionUIService", runID, "获取任务快照失败: %v", err)
		return nil, err
	}
	return snap, nil
}

func (s *TaskExecutionUIService) GetTaskSnapshotDelta(runID string) (*taskexec.SnapshotDelta, error) {
	delta, err := s.service.GetSnapshotDelta(runID)
	if err != nil {
		logger.Error("TaskExecutionUIService", runID, "获取任务快照增量失败: %v", err)
		return nil, err
	}
	return delta, nil
}

func (s *TaskExecutionUIService) ListRunningTasks() []*taskexec.ExecutionSnapshot {
	return s.service.ListRunning()
}

func (s *TaskExecutionUIService) ListTaskRuns(limit int) ([]*taskexec.RunSummary, error) {
	runs, err := s.service.ListRuns(limit)
	if err != nil {
		logger.Error("TaskExecutionUIService", "-", "查询任务运行列表失败: limit=%d, err=%v", limit, err)
		return nil, err
	}
	return runs, nil
}

func (s *TaskExecutionUIService) CancelTask(runID string) error {
	if err := s.service.CancelRun(runID); err != nil {
		logger.Error("TaskExecutionUIService", runID, "取消任务失败: %v", err)
		return err
	}
	logger.Info("TaskExecutionUIService", runID, "已提交取消任务请求")
	return nil
}

func (s *TaskExecutionUIService) GetRunStatus(runID string) (*taskexec.TaskRun, error) {
	run, err := s.service.GetRunStatus(runID)
	if err != nil {
		logger.Error("TaskExecutionUIService", runID, "查询任务运行状态失败: %v", err)
		return nil, err
	}
	return run, nil
}

func (s *TaskExecutionUIService) SubscribeRunEvents(runID string) error {
	if s.bridge != nil {
		s.bridge.SubscribeRun(runID)
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("TaskExecutionUIService", runID, "已订阅任务事件流")
		}
	}
	return nil
}

func (s *TaskExecutionUIService) UnsubscribeRunEvents(runID string) error {
	if s.bridge != nil {
		s.bridge.UnsubscribeRun(runID)
		if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
			logger.Debug("TaskExecutionUIService", runID, "已取消订阅任务事件流")
		}
	}
	return nil
}

func (s *TaskExecutionUIService) GetTopologyGraph(runID string) (*models.TopologyGraphView, error) {
	graph, err := s.service.GetTopologyGraph(runID)
	if err != nil {
		logger.Error("TaskExecutionUIService", runID, "获取拓扑图失败: %v", err)
		return nil, err
	}
	return graph, nil
}

func (s *TaskExecutionUIService) GetTopologyEdgeDetail(runID string, edgeID string) (*models.TopologyEdgeDetailView, error) {
	detail, err := s.service.GetTopologyEdgeDetail(runID, edgeID)
	if err != nil {
		logger.Error("TaskExecutionUIService", runID, "获取拓扑边详情失败: edgeID=%s, err=%v", edgeID, err)
		return nil, err
	}
	return detail, nil
}

func (s *TaskExecutionUIService) GetTopologyDeviceDetail(runID string, deviceIP string) (*parser.ParsedResult, error) {
	detail, err := s.service.GetTopologyDeviceDetail(runID, deviceIP)
	if err != nil {
		logger.Error("TaskExecutionUIService", deviceIP, "获取拓扑设备详情失败: runID=%s, err=%v", runID, err)
		return nil, err
	}
	return detail, nil
}

func (s *TaskExecutionUIService) GetSupportedTopologyVendors() []string {
	return s.service.GetSupportedTopologyVendors()
}

func (s *TaskExecutionUIService) GetRunArtifacts(runID string) ([]taskexec.TaskArtifact, error) {
	artifacts, err := s.service.GetRunArtifacts(runID)
	if err != nil {
		logger.Error("TaskExecutionUIService", runID, "获取任务产物列表失败: %v", err)
		return nil, err
	}
	return artifacts, nil
}

// GetTopologyEdgeExplain 获取边解释视图（包含候选和决策轨迹）
func (s *TaskExecutionUIService) GetTopologyEdgeExplain(runID string, edgeID string) (*models.TopologyEdgeExplainView, error) {
	explain, err := s.service.GetTopologyEdgeExplain(runID, edgeID)
	if err != nil {
		logger.Error("TaskExecutionUIService", runID, "获取拓扑边解释失败: edgeID=%s, err=%v", edgeID, err)
		return nil, err
	}
	return explain, nil
}

// GetTopologyDecisionTracesByRun 获取运行的所有决策轨迹
func (s *TaskExecutionUIService) GetTopologyDecisionTracesByRun(runID string) ([]models.TopologyDecisionTraceView, error) {
	traces, err := s.service.GetTopologyDecisionTracesByRun(runID)
	if err != nil {
		logger.Error("TaskExecutionUIService", runID, "获取拓扑决策轨迹失败: %v", err)
		return nil, err
	}
	return traces, nil
}

// SubmitSuspendDecision 提交挂起设备的用户决策（继续或中止）
func (s *TaskExecutionUIService) SubmitSuspendDecision(requestID string, action string) bool {
	mgr := taskexec.GetGlobalSuspendManager()
	act := executor.ActionAbort
	if strings.ToLower(strings.TrimSpace(action)) == "continue" {
		act = executor.ActionContinue
	}
	ok := mgr.Resolve(requestID, act)
	if !ok {
		logger.Warn("TaskExecutionUIService", "-", "提交挂起决策未生效（请求不存在或已处理）: requestID=%s, action=%s", requestID, action)
	} else {
		logger.Info("TaskExecutionUIService", "-", "已提交挂起决策: requestID=%s, action=%s", requestID, action)
	}
	return ok
}

// SubmitBatchSuspendDecision 批量提交挂起设备的用户决策（继续或中止），返回实际生效条数
func (s *TaskExecutionUIService) SubmitBatchSuspendDecision(requestIDs []string, action string) int {
	mgr := taskexec.GetGlobalSuspendManager()
	act := executor.ActionAbort
	if strings.ToLower(strings.TrimSpace(action)) == "continue" {
		act = executor.ActionContinue
	}
	applied := mgr.ResolveBatch(requestIDs, act)
	if applied < len(requestIDs) {
		logger.Warn("TaskExecutionUIService", "-", "批量提交挂起决策部分未生效: requested=%d, applied=%d, action=%s", len(requestIDs), applied, action)
	} else {
		logger.Info("TaskExecutionUIService", "-", "批量提交挂起决策完成: requested=%d, applied=%d, action=%s", len(requestIDs), applied, action)
	}
	return applied
}

// ListPendingSuspendRequests 获取所有待处理的挂起请求列表
func (s *TaskExecutionUIService) ListPendingSuspendRequests() []*taskexec.SuspendRequest {
	return taskexec.GetGlobalSuspendManager().ListPending()
}
