package taskexec

import (
	"context"
	"errors"
	"fmt"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"gorm.io/gorm"
)

// ErrEntityNotFound 表示待更新的 Run/Stage/Unit 记录在数据库中不存在（RowsAffected == 0）。
var ErrEntityNotFound = fmt.Errorf("taskexec entity not found: %w", gorm.ErrRecordNotFound)

// ErrCannotDeleteActiveRun 表示尝试删除仍处于 pending/running 状态的活跃运行记录。
var ErrCannotDeleteActiveRun = errors.New("cannot delete active task run")

// Repository 运行时仓库接口
type Repository interface {
	// Run operations
	CreateRun(ctx context.Context, run *TaskRun) error
	GetRun(ctx context.Context, runID string) (*TaskRun, error)
	UpdateRun(ctx context.Context, runID string, patch *RunPatch) error
	ListRuns(ctx context.Context, limit int) ([]TaskRun, error)
	ListRunsFiltered(ctx context.Context, limit int, taskGroupID uint, runKind, status string) ([]TaskRun, error)
	ListRunningRuns(ctx context.Context) ([]TaskRun, error)
	ListLatestRunsByTaskGroup(ctx context.Context) (map[uint]TaskRun, error)

	// Stage operations
	CreateStage(ctx context.Context, stage *TaskRunStage) error
	GetStage(ctx context.Context, stageID string) (*TaskRunStage, error)
	UpdateStage(ctx context.Context, stageID string, patch *StagePatch) error
	GetStagesByRun(ctx context.Context, runID string) ([]TaskRunStage, error)
	GetStagesByRunIDs(ctx context.Context, runIDs []string) (map[string][]TaskRunStage, error)

	// Unit operations
	CreateUnit(ctx context.Context, unit *TaskRunUnit) error
	GetUnit(ctx context.Context, unitID string) (*TaskRunUnit, error)
	UpdateUnit(ctx context.Context, unitID string, patch *UnitPatch) error
	GetUnitsByStage(ctx context.Context, stageID string) ([]TaskRunUnit, error)
	GetUnitsByRun(ctx context.Context, runID string) ([]TaskRunUnit, error)

	// Event operations
	CreateEvent(ctx context.Context, event *TaskRunEvent) error
	GetEventsByRun(ctx context.Context, runID string, limit int) ([]TaskRunEvent, error)

	// Artifact operations
	CreateArtifact(ctx context.Context, artifact *TaskArtifact) error
	GetArtifactsByRun(ctx context.Context, runID string) ([]TaskArtifact, error)
	GetArtifactsByStage(ctx context.Context, stageID string) ([]TaskArtifact, error)
	GetArtifactsByUnit(ctx context.Context, unitID string) ([]TaskArtifact, error)

	// ==================== 删除操作 ====================

	// DeleteRun 删除运行记录（含级联删除所有关联数据）
	DeleteRun(ctx context.Context, runID string) error

	// DeleteAllRuns 删除所有运行记录
	DeleteAllRuns(ctx context.Context) error

	// DeleteAllRunsBatch 批量删除所有运行记录（单事务，性能优化版本）
	DeleteAllRunsBatch(ctx context.Context) error

	// DeleteRunsByKind 按类型删除运行记录
	DeleteRunsByKind(ctx context.Context, runKind string) error

	// DeleteRunsByTaskGroup 按任务组删除运行记录
	DeleteRunsByTaskGroup(ctx context.Context, taskGroupID uint) error
}

// GormRepository GORM实现的运行时仓库
type GormRepository struct {
	db *gorm.DB
}

// NewGormRepository 创建GORM仓库
func NewGormRepository(db *gorm.DB) *GormRepository {
	return &GormRepository{db: db}
}

// ==================== Run Operations ====================

// CreateRun 创建Run
func (r *GormRepository) CreateRun(ctx context.Context, run *TaskRun) error {
	return r.db.WithContext(ctx).Create(run).Error
}

// GetRun 获取Run
func (r *GormRepository) GetRun(ctx context.Context, runID string) (*TaskRun, error) {
	var run TaskRun
	if err := r.db.WithContext(ctx).First(&run, "id = ?", runID).Error; err != nil {
		return nil, err
	}
	return &run, nil
}

// UpdateRun 更新Run
func (r *GormRepository) UpdateRun(ctx context.Context, runID string, patch *RunPatch) error {
	if patch == nil {
		return nil
	}
	updates := make(map[string]interface{})
	// 运行指标：必须显式映射到字段字典，否则 GORM 会静默忽略（方案 §10.2 闭环要求）
	if patch.MetricsJSON != nil {
		updates["metrics_json"] = *patch.MetricsJSON
	}
	if patch.Status != nil {
		updates["status"] = *patch.Status
	}
	if patch.CurrentStage != nil {
		updates["current_stage"] = *patch.CurrentStage
	}
	if patch.Progress != nil {
		updates["progress"] = *patch.Progress
	}
	if patch.LastRunSeq != nil {
		updates["last_run_seq"] = gorm.Expr("CASE WHEN last_run_seq < ? THEN ? ELSE last_run_seq END", *patch.LastRunSeq, *patch.LastRunSeq)
	}
	if patch.StartedAt != nil {
		updates["started_at"] = *patch.StartedAt
	}
	if patch.FinishedAt != nil {
		updates["finished_at"] = *patch.FinishedAt
	}

	if len(updates) == 0 {
		return nil
	}

	res := r.db.WithContext(ctx).Model(&TaskRun{}).Where("id = ?", runID).Updates(updates)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return fmt.Errorf("update run %s: %w", runID, ErrEntityNotFound)
	}
	return nil
}

// ListRuns 列出Runs
func (r *GormRepository) ListRuns(ctx context.Context, limit int) ([]TaskRun, error) {
	var runs []TaskRun
	query := r.db.WithContext(ctx).Order("created_at DESC, id DESC")
	if limit > 0 {
		query = query.Limit(limit)
	}
	err := query.Find(&runs).Error
	return runs, err
}

// ListRunsFiltered 按条件筛选运行记录
func (r *GormRepository) ListRunsFiltered(ctx context.Context, limit int, taskGroupID uint, runKind, status string) ([]TaskRun, error) {
	var runs []TaskRun
	query := r.db.WithContext(ctx).Order("created_at DESC, id DESC")

	// 按 TaskGroupID 筛选
	if taskGroupID > 0 {
		query = query.Where("task_group_id = ?", taskGroupID)
	}

	// 按 RunKind 筛选
	if runKind != "" {
		query = query.Where("run_kind = ?", runKind)
	}

	// 按 Status 筛选
	if status != "" {
		query = query.Where("status = ?", status)
	}

	// 应用限制
	if limit > 0 {
		query = query.Limit(limit)
	}

	err := query.Find(&runs).Error
	return runs, err
}

// ListRunningRuns 列出所有活跃 Runs（包括 pending / running）。
func (r *GormRepository) ListRunningRuns(ctx context.Context) ([]TaskRun, error) {
	var runs []TaskRun
	statuses := ActiveRunStatuses()
	values := make([]string, 0, len(statuses))
	for _, status := range statuses {
		values = append(values, string(status))
	}
	err := r.db.WithContext(ctx).Where("status IN ?", values).Find(&runs).Error
	return runs, err
}

// ListLatestRunsByTaskGroup 单次聚合查询返回每个任务组的最新一条未删除运行记录（L-19 & L-23）。
// 子查询显式过滤 deleted_at IS NULL，防止软删除最新运行后导致该任务组在结果中消失。
func (r *GormRepository) ListLatestRunsByTaskGroup(ctx context.Context) (map[uint]TaskRun, error) {
	var runs []TaskRun
	const latestPerGroupSubQuery = `
		SELECT id FROM (
			SELECT id, ROW_NUMBER() OVER (PARTITION BY task_group_id ORDER BY created_at DESC, id DESC) AS rn
			FROM task_runs
			WHERE task_group_id > 0 AND deleted_at IS NULL
		) WHERE rn = 1
	`
	if err := r.db.WithContext(ctx).Where("id IN (" + latestPerGroupSubQuery + ")").Find(&runs).Error; err != nil {
		return nil, err
	}
	result := make(map[uint]TaskRun, len(runs))
	for _, run := range runs {
		if run.TaskGroupID > 0 {
			result[run.TaskGroupID] = run
		}
	}
	return result, nil
}

// ==================== Stage Operations ====================

// CreateStage 创建Stage
func (r *GormRepository) CreateStage(ctx context.Context, stage *TaskRunStage) error {
	return r.db.WithContext(ctx).Create(stage).Error
}

// GetStage 获取Stage
func (r *GormRepository) GetStage(ctx context.Context, stageID string) (*TaskRunStage, error) {
	var stage TaskRunStage
	if err := r.db.WithContext(ctx).First(&stage, "id = ?", stageID).Error; err != nil {
		return nil, err
	}
	return &stage, nil
}

// UpdateStage 更新Stage
func (r *GormRepository) UpdateStage(ctx context.Context, stageID string, patch *StagePatch) error {
	if patch == nil {
		return nil
	}
	updates := make(map[string]interface{})
	if patch.Status != nil {
		updates["status"] = *patch.Status
	}
	if patch.Progress != nil {
		updates["progress"] = *patch.Progress
	}
	if patch.CompletedUnits != nil {
		updates["completed_units"] = *patch.CompletedUnits
	}
	if patch.SuccessUnits != nil {
		updates["success_units"] = *patch.SuccessUnits
	}
	if patch.FailedUnits != nil {
		updates["failed_units"] = *patch.FailedUnits
	}
	if patch.CancelledUnits != nil {
		updates["cancelled_units"] = *patch.CancelledUnits
	}
	if patch.PartialUnits != nil {
		updates["partial_units"] = *patch.PartialUnits
	}
	if patch.StartedAt != nil {
		updates["started_at"] = *patch.StartedAt
	}
	if patch.FinishedAt != nil {
		updates["finished_at"] = *patch.FinishedAt
	}

	if len(updates) == 0 {
		return nil
	}

	res := r.db.WithContext(ctx).Model(&TaskRunStage{}).Where("id = ?", stageID).Updates(updates)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return fmt.Errorf("update stage %s: %w", stageID, ErrEntityNotFound)
	}
	return nil
}

// GetStagesByRun 获取Run的所有Stages
func (r *GormRepository) GetStagesByRun(ctx context.Context, runID string) ([]TaskRunStage, error) {
	var stages []TaskRunStage
	err := r.db.WithContext(ctx).Where("task_run_id = ?", runID).Order("stage_order ASC").Find(&stages).Error
	return stages, err
}

// GetStagesByRunIDs 批量获取多个 Run 的所有 Stages（分片 500 条规避 SQLite 参数上限，L-19 消除 N+1）。
func (r *GormRepository) GetStagesByRunIDs(ctx context.Context, runIDs []string) (map[string][]TaskRunStage, error) {
	result := make(map[string][]TaskRunStage)
	if len(runIDs) == 0 {
		return result, nil
	}

	uniqueIDs := make([]string, 0, len(runIDs))
	seen := make(map[string]struct{}, len(runIDs))
	for _, id := range runIDs {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; ok {
			continue
		}
		seen[id] = struct{}{}
		uniqueIDs = append(uniqueIDs, id)
	}
	if len(uniqueIDs) == 0 {
		return result, nil
	}

	const batchSize = 500
	for start := 0; start < len(uniqueIDs); start += batchSize {
		end := start + batchSize
		if end > len(uniqueIDs) {
			end = len(uniqueIDs)
		}
		var batch []TaskRunStage
		if err := r.db.WithContext(ctx).
			Where("task_run_id IN ?", uniqueIDs[start:end]).
			Order("stage_order ASC").
			Find(&batch).Error; err != nil {
			return nil, err
		}
		for _, st := range batch {
			result[st.TaskRunID] = append(result[st.TaskRunID], st)
		}
	}
	return result, nil
}

// ==================== Unit Operations ====================

// CreateUnit 创建Unit
func (r *GormRepository) CreateUnit(ctx context.Context, unit *TaskRunUnit) error {
	return r.db.WithContext(ctx).Create(unit).Error
}

// GetUnit 获取Unit
func (r *GormRepository) GetUnit(ctx context.Context, unitID string) (*TaskRunUnit, error) {
	var unit TaskRunUnit
	if err := r.db.WithContext(ctx).First(&unit, "id = ?", unitID).Error; err != nil {
		return nil, err
	}
	return &unit, nil
}

// UpdateUnit 更新Unit
func (r *GormRepository) UpdateUnit(ctx context.Context, unitID string, patch *UnitPatch) error {
	if patch == nil {
		return nil
	}
	updates := make(map[string]interface{})
	if patch.Status != nil {
		updates["status"] = *patch.Status
	}
	if patch.DoneSteps != nil {
		updates["done_steps"] = *patch.DoneSteps
	}
	if patch.ErrorMessage != nil {
		updates["error_message"] = *patch.ErrorMessage
	}
	if patch.StartedAt != nil {
		updates["started_at"] = *patch.StartedAt
	}
	if patch.FinishedAt != nil {
		updates["finished_at"] = *patch.FinishedAt
	}
	if patch.DetailLogPath != nil {
		updates["detail_log_path"] = *patch.DetailLogPath
	}
	if patch.RawLogPath != nil {
		updates["raw_log_path"] = *patch.RawLogPath
	}
	if patch.SummaryLogPath != nil {
		updates["summary_log_path"] = *patch.SummaryLogPath
	}
	if patch.JournalLogPath != nil {
		updates["journal_log_path"] = *patch.JournalLogPath
	}

	if len(updates) == 0 {
		return nil
	}

	res := r.db.WithContext(ctx).Model(&TaskRunUnit{}).Where("id = ?", unitID).Updates(updates)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return fmt.Errorf("update unit %s: %w", unitID, ErrEntityNotFound)
	}
	return nil
}

// GetUnitsByStage 获取Stage的所有Units
func (r *GormRepository) GetUnitsByStage(ctx context.Context, stageID string) ([]TaskRunUnit, error) {
	var units []TaskRunUnit
	err := r.db.WithContext(ctx).Where("task_run_stage_id = ?", stageID).Find(&units).Error
	return units, err
}

// GetUnitsByRun 获取Run的所有Units
func (r *GormRepository) GetUnitsByRun(ctx context.Context, runID string) ([]TaskRunUnit, error) {
	var units []TaskRunUnit
	err := r.db.WithContext(ctx).Where("task_run_id = ?", runID).Find(&units).Error
	return units, err
}

// ==================== Event Operations ====================

// CreateEvent 创建Event
func (r *GormRepository) CreateEvent(ctx context.Context, event *TaskRunEvent) error {
	return r.db.WithContext(ctx).Create(event).Error
}

// GetEventsByRun 获取Run的Events
func (r *GormRepository) GetEventsByRun(ctx context.Context, runID string, limit int) ([]TaskRunEvent, error) {
	var events []TaskRunEvent
	query := r.db.WithContext(ctx).Where("task_run_id = ?", runID).Order("run_seq DESC, session_seq DESC, created_at DESC")
	if limit > 0 {
		query = query.Limit(limit)
	}
	err := query.Find(&events).Error
	return events, err
}

// ==================== Artifact Operations ====================

// CreateArtifact 创建Artifact
func (r *GormRepository) CreateArtifact(ctx context.Context, artifact *TaskArtifact) error {
	return r.db.WithContext(ctx).Create(artifact).Error
}

// GetArtifactsByRun 获取Run的Artifacts
func (r *GormRepository) GetArtifactsByRun(ctx context.Context, runID string) ([]TaskArtifact, error) {
	var artifacts []TaskArtifact
	err := r.db.WithContext(ctx).Where("task_run_id = ?", runID).Find(&artifacts).Error
	return artifacts, err
}

// GetArtifactsByStage 获取Stage的Artifacts
func (r *GormRepository) GetArtifactsByStage(ctx context.Context, stageID string) ([]TaskArtifact, error) {
	var artifacts []TaskArtifact
	err := r.db.WithContext(ctx).Where("stage_id = ?", stageID).Find(&artifacts).Error
	return artifacts, err
}

// GetArtifactsByUnit 获取Unit的Artifacts
func (r *GormRepository) GetArtifactsByUnit(ctx context.Context, unitID string) ([]TaskArtifact, error) {
	var artifacts []TaskArtifact
	err := r.db.WithContext(ctx).Where("unit_id = ?", unitID).Find(&artifacts).Error
	return artifacts, err
}

// ==================== Delete Operations ====================

// DeleteRun 删除运行记录（含级联删除所有关联数据；L-06 修复：事务内原子防删活跃运行）
func (r *GormRepository) DeleteRun(ctx context.Context, runID string) error {
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var existing TaskRun
		if err := tx.Select("id", "status").Where("id = ?", runID).First(&existing).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			return fmt.Errorf("校验运行记录状态失败: %w", err)
		}
		if IsActiveRunStatus(existing.Status) {
			logger.Warn("TaskExecRepo", runID, "拒绝删除活跃运行记录: status=%s", existing.Status)
			return fmt.Errorf("run %s status=%s: %w", runID, existing.Status, ErrCannotDeleteActiveRun)
		}

		// 0. 删除拓扑构建产物（候选/决策轨迹/事实快照）
		if err := tx.Where("task_run_id = ?", runID).Delete(&TopologyEdgeCandidate{}).Error; err != nil {
			return fmt.Errorf("删除拓扑候选失败: %w", err)
		}
		if err := tx.Where("task_run_id = ?", runID).Delete(&TopologyDecisionTrace{}).Error; err != nil {
			return fmt.Errorf("删除决策轨迹失败: %w", err)
		}
		if err := tx.Where("task_run_id = ?", runID).Delete(&TopologyFactSnapshot{}).Error; err != nil {
			return fmt.Errorf("删除事实快照失败: %w", err)
		}

		// 1. 删除解析数据表（拓扑采集特有）
		// 1.1 删除拓扑边
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskTopologyEdge{}).Error; err != nil {
			return fmt.Errorf("删除拓扑边失败: %w", err)
		}

		// 1.2 删除聚合组成员
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskParsedAggregateMember{}).Error; err != nil {
			return fmt.Errorf("删除聚合组成员失败: %w", err)
		}

		// 1.3 删除聚合组
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskParsedAggregateGroup{}).Error; err != nil {
			return fmt.Errorf("删除聚合组失败: %w", err)
		}

		// 1.4 删除ARP条目
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskParsedARPEntry{}).Error; err != nil {
			return fmt.Errorf("删除ARP条目失败: %w", err)
		}

		// 1.5 删除FDB条目
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskParsedFDBEntry{}).Error; err != nil {
			return fmt.Errorf("删除FDB条目失败: %w", err)
		}

		// 1.6 删除LLDP邻居
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskParsedLLDPNeighbor{}).Error; err != nil {
			return fmt.Errorf("删除LLDP邻居失败: %w", err)
		}

		// 1.7 删除接口数据
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskParsedInterface{}).Error; err != nil {
			return fmt.Errorf("删除接口数据失败: %w", err)
		}

		// 1.8 删除原始输出
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskRawOutput{}).Error; err != nil {
			return fmt.Errorf("删除原始输出失败: %w", err)
		}

		// 1.9 删除设备记录
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskRunDevice{}).Error; err != nil {
			return fmt.Errorf("删除设备记录失败: %w", err)
		}

		// 2. 删除通用关联数据
		// 2.1 删除产物
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskArtifact{}).Error; err != nil {
			return fmt.Errorf("删除产物失败: %w", err)
		}

		// 2.2 删除事件
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskRunEvent{}).Error; err != nil {
			return fmt.Errorf("删除事件失败: %w", err)
		}

		// 2.3 删除单元
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskRunUnit{}).Error; err != nil {
			return fmt.Errorf("删除单元失败: %w", err)
		}

		// 2.4 删除阶段
		if err := tx.Where("task_run_id = ?", runID).Delete(&TaskRunStage{}).Error; err != nil {
			return fmt.Errorf("删除阶段失败: %w", err)
		}

		// 3. 删除主记录
		if err := tx.Where("id = ?", runID).Delete(&TaskRun{}).Error; err != nil {
			return fmt.Errorf("删除运行记录失败: %w", err)
		}

		return nil
	})
	if err != nil {
		if !errors.Is(err, ErrCannotDeleteActiveRun) {
			logger.Error("TaskExecRepo", runID, "删除运行记录失败: %v", err)
		}
		return err
	}
	logger.Info("TaskExecRepo", runID, "已删除运行记录及其关联数据")
	return nil
}

// deleteRunsByIDsInTx 在单事务内原子校验并级联删除指定 runIDs 列表（分批规避 SQLite 999 变量上限）。
func deleteRunsByIDsInTx(tx *gorm.DB, runIDs []string) error {
	if len(runIDs) == 0 {
		return nil
	}
	const batchSize = 500
	tables := []interface{}{
		&TopologyEdgeCandidate{},
		&TopologyDecisionTrace{},
		&TopologyFactSnapshot{},
		&TaskTopologyEdge{},
		&TaskParsedAggregateMember{},
		&TaskParsedAggregateGroup{},
		&TaskParsedARPEntry{},
		&TaskParsedFDBEntry{},
		&TaskParsedLLDPNeighbor{},
		&TaskParsedInterface{},
		&TaskRawOutput{},
		&TaskRunDevice{},
		&TaskArtifact{},
		&TaskRunEvent{},
		&TaskRunUnit{},
		&TaskRunStage{},
	}
	for start := 0; start < len(runIDs); start += batchSize {
		end := start + batchSize
		if end > len(runIDs) {
			end = len(runIDs)
		}
		chunk := runIDs[start:end]
		for _, table := range tables {
			if err := tx.Where("task_run_id IN ?", chunk).Delete(table).Error; err != nil {
				return fmt.Errorf("级联删除表 %T 失败: %w", table, err)
			}
		}
		if err := tx.Where("id IN ?", chunk).Delete(&TaskRun{}).Error; err != nil {
			return fmt.Errorf("删除运行主记录失败: %w", err)
		}
	}
	return nil
}

// DeleteAllRuns 删除所有运行记录（单事务原子校验无活跃运行后删除）
func (r *GormRepository) DeleteAllRuns(ctx context.Context) error {
	return r.DeleteAllRunsBatch(ctx)
}

// DeleteAllRunsBatch 批量删除所有运行记录（单事务，性能优化版本；L-06 修复：事务内原子检查活跃运行）
func (r *GormRepository) DeleteAllRunsBatch(ctx context.Context) error {
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var activeCount int64
		if err := tx.Model(&TaskRun{}).
			Where("status IN ?", []string{string(RunStatusPending), string(RunStatusRunning)}).
			Count(&activeCount).Error; err != nil {
			return fmt.Errorf("检查活跃运行记录失败: %w", err)
		}
		if activeCount > 0 {
			logger.Warn("TaskExecRepo", "-", "拒绝批量删除所有运行记录: activeCount=%d", activeCount)
			return fmt.Errorf("found %d active runs: %w", activeCount, ErrCannotDeleteActiveRun)
		}

		// 批量删除所有关联表（按依赖顺序）
		tables := []interface{}{
			&TopologyEdgeCandidate{},
			&TopologyDecisionTrace{},
			&TopologyFactSnapshot{},
			&TaskTopologyEdge{},
			&TaskParsedAggregateMember{},
			&TaskParsedAggregateGroup{},
			&TaskParsedARPEntry{},
			&TaskParsedFDBEntry{},
			&TaskParsedLLDPNeighbor{},
			&TaskParsedInterface{},
			&TaskRawOutput{},
			&TaskRunDevice{},
			&TaskArtifact{},
			&TaskRunEvent{},
			&TaskRunUnit{},
			&TaskRunStage{},
			&TaskRun{},
		}

		for _, table := range tables {
			if err := tx.Where("1 = 1").Delete(table).Error; err != nil {
				return fmt.Errorf("清空表 %T 失败: %w", table, err)
			}
		}

		return nil
	})
	if err != nil {
		if !errors.Is(err, ErrCannotDeleteActiveRun) {
			logger.Error("TaskExecRepo", "-", "批量删除所有运行记录失败: %v", err)
		}
		return err
	}
	logger.Info("TaskExecRepo", "-", "已批量清空所有运行记录及相关表")
	return nil
}

// DeleteRunsByKind 按类型删除运行记录（L-06 修复：单事务内原子校验该类型无活跃运行，避免部分删除）
func (r *GormRepository) DeleteRunsByKind(ctx context.Context, runKind string) error {
	var deletedCount int
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var activeCount int64
		if err := tx.Model(&TaskRun{}).
			Where("run_kind = ? AND status IN ?", runKind, []string{string(RunStatusPending), string(RunStatusRunning)}).
			Count(&activeCount).Error; err != nil {
			return fmt.Errorf("检查运行类型 %s 活跃状态失败: %w", runKind, err)
		}
		if activeCount > 0 {
			logger.Warn("TaskExecRepo", "-", "拒绝按类型删除运行记录: runKind=%s, activeCount=%d", runKind, activeCount)
			return fmt.Errorf("run_kind=%s has %d active runs: %w", runKind, activeCount, ErrCannotDeleteActiveRun)
		}

		var runIDs []string
		if err := tx.Model(&TaskRun{}).Where("run_kind = ?", runKind).Pluck("id", &runIDs).Error; err != nil {
			return fmt.Errorf("获取运行记录列表失败: %w", err)
		}
		deletedCount = len(runIDs)
		return deleteRunsByIDsInTx(tx, runIDs)
	})
	if err != nil {
		if !errors.Is(err, ErrCannotDeleteActiveRun) {
			logger.Error("TaskExecRepo", "-", "按类型删除运行记录失败: runKind=%s, err=%v", runKind, err)
		}
		return err
	}
	logger.Info("TaskExecRepo", "-", "已按类型删除运行记录: runKind=%s, count=%d", runKind, deletedCount)
	return nil
}

// DeleteRunsByTaskGroup 按任务组删除运行记录（L-06 修复：单事务内原子校验该任务组无活跃运行，避免部分删除）
func (r *GormRepository) DeleteRunsByTaskGroup(ctx context.Context, taskGroupID uint) error {
	var deletedCount int
	err := r.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var activeCount int64
		if err := tx.Model(&TaskRun{}).
			Where("task_group_id = ? AND status IN ?", taskGroupID, []string{string(RunStatusPending), string(RunStatusRunning)}).
			Count(&activeCount).Error; err != nil {
			return fmt.Errorf("检查任务组 %d 活跃状态失败: %w", taskGroupID, err)
		}
		if activeCount > 0 {
			logger.Warn("TaskExecRepo", "-", "拒绝按任务组删除运行记录: taskGroupID=%d, activeCount=%d", taskGroupID, activeCount)
			return fmt.Errorf("task_group_id=%d has %d active runs: %w", taskGroupID, activeCount, ErrCannotDeleteActiveRun)
		}

		var runIDs []string
		if err := tx.Model(&TaskRun{}).Where("task_group_id = ?", taskGroupID).Pluck("id", &runIDs).Error; err != nil {
			return fmt.Errorf("获取运行记录列表失败: %w", err)
		}
		deletedCount = len(runIDs)
		return deleteRunsByIDsInTx(tx, runIDs)
	})
	if err != nil {
		if !errors.Is(err, ErrCannotDeleteActiveRun) {
			logger.Error("TaskExecRepo", "-", "按任务组删除运行记录失败: taskGroupID=%d, err=%v", taskGroupID, err)
		}
		return err
	}
	logger.Info("TaskExecRepo", "-", "已按任务组删除运行记录: taskGroupID=%d, count=%d", taskGroupID, deletedCount)
	return nil
}

// AutoMigrate 自动迁移数据库表
func AutoMigrate(db *gorm.DB) error {
	logger.Info("TaskExecRepo", "-", "开始自动迁移 taskexec 数据库表")
	err := db.AutoMigrate(
		&TaskDefinition{},
		&TaskRun{},
		&TaskRunStage{},
		&TaskRunUnit{},
		&TaskRunEvent{},
		&TaskArtifact{},
		&TaskRunDevice{},
		&TaskRawOutput{},
		&TaskParsedInterface{},
		&TaskParsedLLDPNeighbor{},
		&TaskParsedFDBEntry{},
		&TaskParsedARPEntry{},
		&TaskParsedAggregateGroup{},
		&TaskParsedAggregateMember{},
		&TaskTopologyEdge{},
		&TopologyEdgeCandidate{},
		&TopologyDecisionTrace{},
		// 离线重放模式新增表
		&TopologyFactSnapshot{},
		&TaskScheduleLog{},
		&models.UserParseTemplate{},
		// CEAS 硬件清单与预警相关表
		&models.TaskCEASNode{},
		&models.BOMWatchlistItem{},
	)
	if err != nil {
		logger.Error("TaskExecRepo", "-", "自动迁移 taskexec 数据库表失败: %v", err)
		return err
	}
	logger.Info("TaskExecRepo", "-", "taskexec 数据库表自动迁移完成")
	return nil
}

// EnsureRepository 确保仓库可用
func EnsureRepository(db *gorm.DB) (Repository, error) {
	if err := AutoMigrate(db); err != nil {
		return nil, fmt.Errorf("自动迁移失败: %w", err)
	}
	return NewGormRepository(db), nil
}
