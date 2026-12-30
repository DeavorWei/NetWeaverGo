package ui

import (
	"context"
	"fmt"
	"sort"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// TaskScheduleManager 定义任务组生命周期与调度器协同的最小接口（L-10）。
type TaskScheduleManager interface {
	RemoveSchedule(taskGroupID uint) error
	AddSchedule(taskGroupID uint) error
}

// TaskGroupService 任务模板服务
// 仅负责任务模板的 CRUD、详情聚合与按 taskGroupID 发起执行。
type TaskGroupService struct {
	wailsApp      *application.App
	repo          repository.DeviceRepository
	taskexec      *taskexec.TaskExecutionService
	launchService *taskexec.TaskLaunchService
	scheduler     TaskScheduleManager
}

// NewTaskGroupService 创建任务组服务实例
func NewTaskGroupService() *TaskGroupService {
	return &TaskGroupService{
		repo: repository.NewDeviceRepository(),
	}
}

// NewTaskGroupServiceWithDeps 使用依赖创建任务组服务实例
func NewTaskGroupServiceWithDeps(repo repository.DeviceRepository) *TaskGroupService {
	return &TaskGroupService{
		repo: repo,
	}
}

// NewTaskGroupServiceWithRepo 使用指定 Repository 创建任务组服务实例（用于测试）
func NewTaskGroupServiceWithRepo(repo repository.DeviceRepository) *TaskGroupService {
	return &TaskGroupService{
		repo: repo,
	}
}

// SetTaskExecutionService 设置共享的任务执行服务
func (s *TaskGroupService) SetTaskExecutionService(service *taskexec.TaskExecutionService) {
	s.taskexec = service
	if service != nil {
		s.launchService = taskexec.NewTaskLaunchService(service)
	}
}

// SetScheduler 注入任务调度器，确保删除任务组时同步注销定时调度（L-10）。
func (s *TaskGroupService) SetScheduler(scheduler TaskScheduleManager) {
	s.scheduler = scheduler
}

// ServiceStartup Wails 服务启动生命周期钩子
func (s *TaskGroupService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	s.wailsApp = application.Get()
	return nil
}

// ListTaskGroups 获取所有任务模板列表
func (s *TaskGroupService) ListTaskGroups() ([]TaskGroupListView, error) {
	logger.Debug("TaskGroupService", "-", "开始组装任务模板列表")
	groups, err := config.ListTaskGroups()
	if err != nil {
		logger.Error("TaskGroupService", "-", "加载任务模板列表失败: %v", err)
		return nil, err
	}

	runsByTaskGroup := s.latestRunsByTaskGroup()
	activeRunCount, activeErr := s.activeRunCounts()
	result := make([]TaskGroupListView, 0, len(groups))
	for _, group := range groups {
		latestRun, hasRun := runsByTaskGroup[group.ID]
		status := "pending"
		latestRunID := ""
		latestRunStatus := ""
		latestRunStartedAt := ""
		latestRunFinishedAt := ""
		if hasRun {
			status = strings.TrimSpace(latestRun.Status)
			latestRunID = strings.TrimSpace(latestRun.RunID)
			latestRunStatus = strings.TrimSpace(latestRun.Status)
			latestRunStartedAt = formatRunTime(latestRun.StartedAt)
			latestRunFinishedAt = formatRunTime(latestRun.FinishedAt)
		}
		activeCount := activeRunCount[group.ID]
		canEdit := activeErr == nil && activeCount == 0
		view := normalizeTaskGroupListView(TaskGroupListView{
			ID:                  group.ID,
			Name:                strings.TrimSpace(group.Name),
			Description:         strings.TrimSpace(group.Description),
			DeviceGroup:         strings.TrimSpace(group.DeviceGroup),
			CommandGroup:        strings.TrimSpace(group.CommandGroup),
			MaxWorkers:          group.MaxWorkers,
			Timeout:             group.Timeout,
			TaskType:            strings.TrimSpace(group.TaskType),
			TopologyVendor:      strings.TrimSpace(group.TopologyVendor),
			AutoBuildTopology:   group.AutoBuildTopology,
			ErrorMode:           strings.TrimSpace(group.ErrorMode),
			Mode:                strings.TrimSpace(group.Mode),
			Items:               append([]models.TaskItem(nil), group.Items...),
			Status:              status,
			LatestRunID:         latestRunID,
			LatestRunStatus:     latestRunStatus,
			LatestRunStartedAt:  latestRunStartedAt,
			LatestRunFinishedAt: latestRunFinishedAt,
			ActiveRunCount:      activeCount,
			CanEdit:             canEdit,
			Tags:                append([]string(nil), group.Tags...),
			EnableRawLog:        group.EnableRawLog,
			ScheduleEnabled:     group.ScheduleEnabled,
			ScheduleDescription: buildScheduleDescription(group),
			NextRunAt:           formatTimePtr(group.NextRunAt),
			CreatedAt:           group.CreatedAt.Format(time.RFC3339),
			UpdatedAt:           group.UpdatedAt.Format(time.RFC3339),
		})
		result = append(result, view)
		logger.Verbose("TaskGroupService", "-", "任务模板列表项: id=%d, name=%s, mode=%s, taskType=%s, status=%s, latestRun=%s, items=%d, tags=%d, canEdit=%t", view.ID, view.Name, view.Mode, view.TaskType, view.Status, view.LatestRunID, len(view.Items), len(view.Tags), view.CanEdit)
	}

	sort.SliceStable(result, func(i, j int) bool {
		return result[i].CreatedAt > result[j].CreatedAt
	})
	logger.Debug("TaskGroupService", "-", "任务模板列表组装完成: groups=%d, runs=%d, active=%d", len(result), len(runsByTaskGroup), len(activeRunCount))
	return result, nil
}

// GetTaskGroup 根据 ID 获取单个任务模板
func (s *TaskGroupService) GetTaskGroup(id uint) (*models.TaskGroup, error) {
	group, err := config.GetTaskGroup(id)
	if err != nil {
		logger.Error("TaskGroupService", "-", "获取任务模板失败: id=%d, err=%v", id, err)
		return nil, err
	}
	group.Status = ""
	return group, nil
}

// GetTaskGroupDetail 根据 ID 获取任务详情聚合信息
func (s *TaskGroupService) GetTaskGroupDetail(id uint) (*TaskGroupDetailViewModel, error) {
	taskGroup, err := config.GetTaskGroup(id)
	if err != nil {
		logger.Error("TaskGroupService", "-", "获取任务模板详情失败: id=%d, err=%v", id, err)
		return nil, err
	}

	return s.buildTaskGroupDetail(taskGroup)
}

// CreateTaskGroup 创建新任务组
func (s *TaskGroupService) CreateTaskGroup(req SaveTaskGroupRequest) (*models.TaskGroup, error) {
	group := req.toModel()
	group.Status = ""
	logger.Debug("TaskGroupService", "-", "收到创建任务模板请求: name=%s, mode=%s, taskType=%s, items=%d", strings.TrimSpace(group.Name), strings.TrimSpace(group.Mode), strings.TrimSpace(group.TaskType), len(group.Items))
	created, err := config.CreateTaskGroup(group)
	if err != nil {
		logger.Error("TaskGroupService", "-", "创建任务模板失败: name=%s, err=%v", strings.TrimSpace(group.Name), err)
		return nil, err
	}
	if created != nil {
		logger.Verbose("TaskGroupService", "-", "创建任务模板成功: id=%d, name=%s, mode=%s, taskType=%s, tags=%d", created.ID, created.Name, created.Mode, created.TaskType, len(created.Tags))
	}
	return created, nil
}

// UpdateTaskGroup 更新任务组
func (s *TaskGroupService) UpdateTaskGroup(id uint, req SaveTaskGroupRequest) (*models.TaskGroup, error) {
	existing, err := config.GetTaskGroup(id)
	if err != nil {
		logger.Error("TaskGroupService", "-", "更新任务组前读取原记录失败: id=%d, err=%v", id, err)
		return nil, err
	}

	canEdit, checkErr := s.canEditTaskGroup(existing.ID)
	if checkErr != nil {
		logger.Error("TaskGroupService", "-", "更新任务组校验活跃运行失败: id=%d, err=%v", id, checkErr)
		return nil, fmt.Errorf("校验任务活跃运行状态失败，暂不可编辑: %w", checkErr)
	}
	if !canEdit {
		logger.Warn("TaskGroupService", "-", "拒绝更新任务组：存在活跃运行 (id=%d)", id)
		return nil, fmt.Errorf("任务存在活跃运行，当前不可编辑")
	}

	group := req.toModel()
	group.ID = existing.ID
	group.CreatedAt = existing.CreatedAt
	group.Status = ""
	if requestedMode := strings.TrimSpace(req.Mode); requestedMode != "" && requestedMode != strings.TrimSpace(existing.Mode) {
		logger.Warn("TaskGroupService", "-", "更新任务组忽略模式变更: id=%d, 请求模式=%s, 已保留原模式=%s", id, requestedMode, existing.Mode)
	}
	if requestedTaskType := strings.TrimSpace(req.TaskType); requestedTaskType != "" && requestedTaskType != strings.TrimSpace(existing.TaskType) {
		logger.Warn("TaskGroupService", "-", "更新任务组忽略任务类型变更: id=%d, 请求类型=%s, 已保留原类型=%s", id, requestedTaskType, existing.TaskType)
	}
	group.Mode = existing.Mode
	group.TaskType = existing.TaskType

	updated, err := config.UpdateTaskGroup(id, group)
	if err != nil {
		logger.Error("TaskGroupService", "-", "更新任务组写库失败: id=%d, name=%s, err=%v", id, strings.TrimSpace(group.Name), err)
		return nil, err
	}
	logger.Info("TaskGroupService", "-", "更新任务组成功: id=%d, name=%s", id, updated.Name)
	return updated, nil
}

// DeleteTaskGroup 删除任务组（L-10 修复：删除前同步注销调度器中的定时任务）
func (s *TaskGroupService) DeleteTaskGroup(id uint) error {
	canEdit, checkErr := s.canEditTaskGroup(id)
	if checkErr != nil {
		logger.Error("TaskGroupService", "-", "删除任务组校验活跃运行失败: id=%d, err=%v", id, checkErr)
		return fmt.Errorf("校验任务活跃运行状态失败，暂不可删除: %w", checkErr)
	}
	if !canEdit {
		logger.Warn("TaskGroupService", "-", "拒绝删除任务组：存在活跃运行 (id=%d)", id)
		return fmt.Errorf("任务存在活跃运行，当前不可删除")
	}

	var wasScheduled bool
	if existing, err := config.GetTaskGroup(id); err == nil && existing != nil {
		wasScheduled = existing.ScheduleEnabled
	}

	if s.scheduler != nil {
		if err := s.scheduler.RemoveSchedule(id); err != nil {
			logger.Warn("TaskGroupService", "-", "删除任务组前注销调度失败: ID=%d, err=%v", id, err)
		}
	}

	if err := config.DeleteTaskGroup(id); err != nil {
		logger.Error("TaskGroupService", "-", "删除任务组写库失败: id=%d, err=%v", id, err)
		if wasScheduled && s.scheduler != nil {
			if restoreErr := s.scheduler.AddSchedule(id); restoreErr != nil {
				logger.Warn("TaskGroupService", "-", "删除任务组失败后恢复调度失败: ID=%d, err=%v", id, restoreErr)
			}
		}
		return err
	}
	logger.Info("TaskGroupService", "-", "删除任务组成功: id=%d", id)
	return nil
}

// StartTaskGroup 按 taskGroupID 启动任务，返回 runID
func (s *TaskGroupService) StartTaskGroup(id uint) (string, error) {
	if s.launchService == nil {
		logger.Error("TaskGroupService", "-", "启动任务组失败：task launch service 未初始化 (id=%d)", id)
		return "", fmt.Errorf("task launch service not initialized")
	}
	return s.launchService.StartTaskGroup(context.Background(), id)
}

// canEditTaskGroup 判断任务组当前是否可编辑（L-23 修复：直查 ListRunningRuns 精确判定，
// 查库异常时 fail-closed 返回 (false, err)，杜绝异常场景下放行编辑/删除运行中的任务组）
func (s *TaskGroupService) canEditTaskGroup(taskGroupID uint) (bool, error) {
	if s.taskexec == nil || s.taskexec.GetRepository() == nil || taskGroupID == 0 {
		return true, nil
	}

	runs, err := s.taskexec.GetRepository().ListRunningRuns(context.Background())
	if err != nil {
		logger.Warn("TaskGroupService", "-", "查询活跃运行失败(canEditTaskGroup): id=%d, err=%v", taskGroupID, err)
		return false, err
	}
	for _, run := range runs {
		status := strings.TrimSpace(run.Status)
		if run.TaskGroupID == taskGroupID && taskexec.IsActiveRunStatus(status) {
			return false, nil
		}
	}
	return true, nil
}

// latestRunsByTaskGroup 单次聚合 SQL 获取每个任务组的最新一条运行摘要（L-19 修复：消除 500+ N+1 查询）
func (s *TaskGroupService) latestRunsByTaskGroup() map[uint]*taskexec.RunSummary {
	result := make(map[uint]*taskexec.RunSummary)
	if s.taskexec == nil || s.taskexec.GetRepository() == nil {
		return result
	}

	latestByGroup, err := s.taskexec.GetRepository().ListLatestRunsByTaskGroup(context.Background())
	if err != nil {
		logger.Warn("TaskGroupService", "-", "聚合查询各任务组最新运行失败: %v", err)
		return result
	}

	builder := taskexec.NewSnapshotBuilder()
	for groupID, run := range latestByGroup {
		if groupID == 0 {
			continue
		}
		r := run
		result[groupID] = builder.BuildSummary(&r, nil)
	}
	return result
}

// activeRunCounts 单次 SQL 统计各任务组的活跃运行数（L-19 & L-23 修复：消除 500 条历史截断与 N+1；查询异常时显式返回错误）
func (s *TaskGroupService) activeRunCounts() (map[uint]int, error) {
	result := make(map[uint]int)
	if s.taskexec == nil || s.taskexec.GetRepository() == nil {
		return result, nil
	}

	runs, err := s.taskexec.GetRepository().ListRunningRuns(context.Background())
	if err != nil {
		logger.Warn("TaskGroupService", "-", "查询活跃运行计数失败: %v", err)
		return result, err
	}
	for _, run := range runs {
		if run.TaskGroupID == 0 {
			continue
		}
		if !taskexec.IsActiveRunStatus(strings.TrimSpace(run.Status)) {
			continue
		}
		result[run.TaskGroupID]++
	}
	return result, nil
}

func formatRunTime(value time.Time) string {
	if value.IsZero() {
		return ""
	}
	return value.Format(time.RFC3339)
}

func normalizeTaskGroupListView(view TaskGroupListView) TaskGroupListView {
	view.Name = strings.TrimSpace(view.Name)
	view.Description = strings.TrimSpace(view.Description)
	view.DeviceGroup = strings.TrimSpace(view.DeviceGroup)
	view.CommandGroup = strings.TrimSpace(view.CommandGroup)
	view.TaskType = strings.TrimSpace(view.TaskType)
	view.TopologyVendor = strings.TrimSpace(view.TopologyVendor)
	view.Mode = strings.TrimSpace(view.Mode)
	view.Status = strings.TrimSpace(view.Status)
	view.LatestRunID = strings.TrimSpace(view.LatestRunID)
	view.LatestRunStatus = strings.TrimSpace(view.LatestRunStatus)

	if view.Description == "" {
		view.Description = "暂无描述"
	}
	if view.TaskType == "" {
		view.TaskType = "normal"
	}
	if view.Mode == "" {
		view.Mode = "group"
	}
	if view.Status == "" {
		view.Status = "pending"
	}
	if view.Items == nil {
		view.Items = make([]models.TaskItem, 0)
	}
	if view.Tags == nil {
		view.Tags = make([]string, 0)
	}
	return view
}

func (s *TaskGroupService) buildTaskGroupDetail(taskGroup *models.TaskGroup) (*TaskGroupDetailViewModel, error) {
	if taskGroup == nil {
		return nil, fmt.Errorf("任务组不能为空")
	}

	assets, err := s.repo.FindAll()
	if err != nil {
		return nil, err
	}

	assetMap := make(map[uint]models.DeviceAsset, len(assets))
	for _, asset := range assets {
		assetMap[asset.ID] = asset
	}

	uniqueCommandIDs := make(map[uint]struct{})
	for _, item := range taskGroup.Items {
		if item.CommandGroupID != "" {
			uniqueCommandIDs[parseID(item.CommandGroupID)] = struct{}{}
		}
	}

	commandMap := make(map[uint]*models.CommandGroup, len(uniqueCommandIDs))
	missingCommandSet := make(map[uint]struct{})
	for id := range uniqueCommandIDs {
		group, getErr := config.GetCommandGroup(id)
		if getErr != nil {
			missingCommandSet[id] = struct{}{}
			continue
		}
		commandMap[id] = group
	}

	items := make([]TaskGroupItemDetailViewModel, 0, len(taskGroup.Items))
	missingDeviceSet := make(map[uint]struct{})

	for index, item := range taskGroup.Items {
		devices := make([]TaskDeviceOverview, 0, len(item.DeviceIDs))
		for _, deviceID := range item.DeviceIDs {
			if asset, ok := assetMap[deviceID]; ok {
				devices = append(devices, TaskDeviceOverview{
					ID:    asset.ID,
					IP:    asset.IP,
					Group: asset.Group,
					Tags:  append([]string(nil), asset.Tags...),
				})
				continue
			}

			missingDeviceSet[deviceID] = struct{}{}
			devices = append(devices, TaskDeviceOverview{
				ID:      deviceID,
				Missing: true,
			})
		}

		itemDetail := TaskGroupItemDetailViewModel{
			Index:       index,
			Mode:        taskGroup.Mode,
			DeviceCount: len(item.DeviceIDs),
			Devices:     devices,
			Commands:    append([]string(nil), item.Commands...),
		}

		if item.CommandGroupID != "" {
			cmdID := parseID(item.CommandGroupID)
			if commandGroup, ok := commandMap[cmdID]; ok {
				itemDetail.CommandInfo = &TaskCommandOverview{
					ID:          commandGroup.ID,
					Name:        commandGroup.Name,
					Description: commandGroup.Description,
					Commands:    append([]string(nil), commandGroup.Commands...),
				}
			} else {
				itemDetail.CommandInfo = &TaskCommandOverview{
					ID:      cmdID,
					Name:    "命令组不存在",
					Missing: true,
				}
			}
		}

		items = append(items, itemDetail)
	}

	missingDevices := sortedUintKeys(missingDeviceSet)
	missingCommandIDs := sortedUintKeys(missingCommandSet)

	// L-19 & L-23 修复：详情页单次查 ListRunningRuns 复用于 ActiveRunCount 与 CanEdit（查库异常 fail-closed），
	// 单次按 taskGroupID limit=1 查最新运行，彻底消除 1200+ 次 N+1 查询。
	activeCounts, activeErr := s.activeRunCounts()
	activeRunCount := activeCounts[taskGroup.ID]
	canEdit := activeErr == nil && activeRunCount == 0
	editDisabledReason := ""
	if activeErr != nil {
		editDisabledReason = "校验任务活跃运行状态失败，暂不可编辑"
	} else if !canEdit {
		editDisabledReason = "任务存在活跃运行，当前不可编辑"
	}

	latestRunID := ""
	latestRunStatus := "pending"
	if s.taskexec != nil && s.taskexec.GetRepository() != nil {
		if runs, rErr := s.taskexec.GetRepository().ListRunsFiltered(context.Background(), 1, taskGroup.ID, "", ""); rErr != nil {
			logger.Warn("TaskGroupService", "-", "查询任务组最新运行记录失败: id=%d, err=%v", taskGroup.ID, rErr)
		} else if len(runs) > 0 {
			latestRunID = runs[0].ID
			latestRunStatus = runs[0].Status
		}
	}

	return &TaskGroupDetailViewModel{
		Task:               *taskGroup,
		ItemCount:          len(taskGroup.Items),
		CanEdit:            canEdit,
		EditDisabledReason: editDisabledReason,
		LatestRunID:        latestRunID,
		LatestRunStatus:    latestRunStatus,
		ActiveRunCount:     activeRunCount,
		Items:              items,
		MissingDevices:     missingDevices,
		MissingCommandIDs:  missingCommandIDs,
	}, nil
}

func collectUniqueDeviceIDs(items []models.TaskItem) []uint {
	if len(items) == 0 {
		return nil
	}

	set := make(map[uint]struct{})
	for _, item := range items {
		for _, deviceID := range item.DeviceIDs {
			if deviceID == 0 {
				continue
			}
			set[deviceID] = struct{}{}
		}
	}

	ids := make([]uint, 0, len(set))
	for id := range set {
		ids = append(ids, id)
	}
	sort.Slice(ids, func(i, j int) bool {
		return ids[i] < ids[j]
	})
	return ids
}

func buildScheduleDescription(group models.TaskGroup) string {
	if !group.ScheduleEnabled {
		return ""
	}
	validator := taskexec.NewScheduleValidator()
	switch group.ScheduleType {
	case "cron":
		if strings.TrimSpace(group.CronExpression) != "" {
			return validator.DescribeCronExpression(group.CronExpression)
		}
		return "未配置"
	case "once":
		if group.OnceScheduledAt != nil {
			return fmt.Sprintf("一次性: %s", group.OnceScheduledAt.Format("2006-01-02 15:04"))
		}
		return "一次性执行"
	default:
		return ""
	}
}

func formatTimePtr(t *time.Time) string {
	if t == nil {
		return ""
	}
	return t.Format(time.RFC3339)
}

func normalizeTaskType(taskType string) string {
	value := strings.ToLower(strings.TrimSpace(taskType))
	if value == "" {
		return "normal"
	}
	return value
}

func parseID(s string) uint {
	var id uint
	fmt.Sscanf(s, "%d", &id)
	return id
}

func sortedUintKeys(values map[uint]struct{}) []uint {
	result := make([]uint, 0, len(values))
	for value := range values {
		result = append(result, value)
	}
	sort.Slice(result, func(i, j int) bool {
		return result[i] < result[j]
	})
	return result
}
