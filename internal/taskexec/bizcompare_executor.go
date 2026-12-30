package taskexec

import (
	"fmt"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/bizcompare"
	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/repository"
)

// BizCompareExecutor 业务比对阶段执行器
type BizCompareExecutor struct {
	repo repository.DeviceRepository
}

// NewBizCompareExecutor 创建业务比对执行器
func NewBizCompareExecutor(repo repository.DeviceRepository) *BizCompareExecutor {
	return &BizCompareExecutor{repo: repo}
}

// Kind 返回支持的阶段类型
func (e *BizCompareExecutor) Kind() string {
	return string(StageKindBizCompareCollect)
}

// Run 执行业务比对采集阶段
func (e *BizCompareExecutor) Run(ctx RuntimeContext, stage *StagePlan) error {
	stageStart := time.Now()
	logger.Info("BizCompareExecutor", ctx.RunID(), "开始执行业务比对采集阶段: stage=%s, name=%s, units=%d, concurrency=%d",
		stage.ID, stage.Name, len(stage.Units), stage.Concurrency)

	concurrency := stage.Concurrency
	if concurrency <= 0 {
		concurrency = 10
	}

	handler := NewErrorHandler(ctx.RunID())
	semaphore := make(chan struct{}, concurrency)
	var wg sync.WaitGroup
	var completedCount, failedCount, cancelledCount int
	var firstErr error
	var mu sync.Mutex

loop:
	for _, unit := range stage.Units {
		if ctx.IsCancelled() {
			break
		}

		wg.Add(1)
		select {
		case semaphore <- struct{}{}:
		case <-ctx.Context().Done():
			wg.Done()
			break loop
		}
		go func(u UnitPlan) {
			defer wg.Done()
			defer func() { <-semaphore }()
			defer recoverGoroutinePanic(ctx, handler, stage.ID, u)

			if ctx.IsCancelled() {
				handler.MarkUnitCancelled(ctx, u.ID, u.Target.Key, "run cancelled before bizcompare unit start", intPtrLocal(0))
				mu.Lock()
				cancelledCount++
				localCompleted, localFailed, localCancelled := completedCount, failedCount, cancelledCount
				mu.Unlock()
				applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units),
					localCompleted, localFailed, localCancelled,
					stageProgressFromCounts(len(stage.Units), localCompleted, localFailed, localCancelled),
					"更新业务比对采集阶段进度")
				return
			}

			err := runUnitErrWithRecovery(ctx, handler, stage.ID, u, func() error {
				return e.executeUnit(ctx, stage.ID, &u)
			})
			mu.Lock()
			switch {
			case IsContextCancelled(ctx, err):
				cancelledCount++
			case err != nil:
				failedCount++
				if firstErr == nil {
					firstErr = err
				}
			default:
				completedCount++
			}
			localCompleted, localFailed, localCancelled := completedCount, failedCount, cancelledCount
			mu.Unlock()

			if IsContextCancelled(ctx, err) {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelWarn, fmt.Sprintf("BizCompare cancelled for %s", u.Target.Key))
			} else if err != nil {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelError, fmt.Sprintf("BizCompare failed for %s: %v", u.Target.Key, err))
			} else {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelInfo, fmt.Sprintf("BizCompare completed for %s", u.Target.Key))
			}
			applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units),
				localCompleted, localFailed, localCancelled,
				stageProgressFromCounts(len(stage.Units), localCompleted, localFailed, localCancelled),
				"更新业务比对采集阶段进度")
		}(unit)
	}

	wg.Wait()
	logger.Info("BizCompareExecutor", ctx.RunID(), "业务比对采集完成: stage=%s, total=%d, completed=%d, failed=%d, cancelled=%d, elapsed=%s",
		stage.ID, len(stage.Units), completedCount, failedCount, cancelledCount, time.Since(stageStart).Round(time.Millisecond))
	if ctx.IsCancelled() {
		return ctx.Context().Err()
	}
	if completedCount == 0 && (failedCount > 0 || cancelledCount > 0) {
		if firstErr == nil {
			firstErr = fmt.Errorf("业务比对采集阶段全量设备失败")
		}
		return firstErr
	}
	return nil
}

func (e *BizCompareExecutor) executeUnit(ctx RuntimeContext, stageID string, unit *UnitPlan) error {
	handler := NewErrorHandler(ctx.RunID())
	deviceIP := unit.Target.Key
	if unit.InitialStatus == string(UnitStatusUnsupported) {
		logger.Info("BizCompareExecutor", ctx.RunID(), "设备 %s 不支持业务比对能力，跳过执行: stage=%s, unit=%s, reason=%s",
			deviceIP, stageID, unit.ID, unit.ErrorMessage)
		return nil
	}
	if ctx.IsCancelled() {
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before bizcompare unit start", intPtrLocal(0))
	}
	if err := markUnitRunning(handler, ctx, unit.ID, "设置业务比对 Unit 为 running"); err != nil {
		return err
	}
	if deviceIP == "" {
		errMsg := "设备IP为空"
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入业务比对 Unit 失败状态", nil)
		return fmt.Errorf("%s", errMsg)
	}

	// P3-5：默认域由场景种子派生（不再硬编码 "S"）
	domain := bizcompare.DefaultDomain()
	sceneID := "default"
	phase := "before"

	commands := make([]string, 0, len(unit.Steps))
	categoryMap := make(map[string]string)

	for _, step := range unit.Steps {
		cmd := step.Params["command"]
		if cmd == "" {
			cmd = step.CommandKey
		}
		if cmd != "" {
			commands = append(commands, cmd)
			categoryMap[cmd] = step.Params["category"]
		}
		if step.Params["domain"] != "" {
			domain = step.Params["domain"]
		}
		if step.Params["sceneId"] != "" {
			sceneID = step.Params["sceneId"]
		}
		if step.Params["phase"] != "" {
			phase = step.Params["phase"]
		}
	}

	snap := bizcompare.NewDeviceSnapshot(ctx.RunID(), deviceIP, domain, sceneID, phase)

	// 若未接入真实连接则模拟/记录命令执行结果，已接入则走 DeviceExecutor
	var collectErr error
	if e.repo != nil {
		device, err := e.repo.FindByIP(deviceIP)
		if err != nil || device == nil {
			collectErr = fmt.Errorf("设备未找到: %s", deviceIP)
		} else {
			settings := config.GetGlobalSettings()
			opts, optErr := buildDeviceExecutorOptions(e.repo, device, settings, nil, ctx.RunID(), "", nil)
			if optErr != nil {
				collectErr = optErr
			} else {
				exec := executor.NewDeviceExecutor(
					device.IP,
					device.Port,
					device.Username,
					device.Password,
					opts,
				)
				defer exec.Close()
				connTimeout := 30 * time.Second
				cmdTimeout := 30 * time.Second
				if settings != nil {
					if settings.ConnectTimeout != "" {
						if d, parseErr := time.ParseDuration(settings.ConnectTimeout); parseErr == nil {
							connTimeout = d
						} else {
							logger.Warn("BizCompareExecutor", ctx.RunID(), "ConnectTimeout 配置无效，使用默认值: device=%s, value=%q, err=%v", deviceIP, settings.ConnectTimeout, parseErr)
						}
					}
					if settings.CommandTimeout != "" {
						if d, parseErr := time.ParseDuration(settings.CommandTimeout); parseErr == nil {
							cmdTimeout = d
						} else {
							logger.Warn("BizCompareExecutor", ctx.RunID(), "CommandTimeout 配置无效，使用默认值: device=%s, value=%q, err=%v", deviceIP, settings.CommandTimeout, parseErr)
						}
					}
				}
				if unit.Timeout > 0 {
					cmdTimeout = unit.Timeout
				}
				if connErr := exec.Connect(ctx.Context(), connTimeout); connErr != nil {
					collectErr = fmt.Errorf("连接设备失败: %w", connErr)
				} else {
					rep, playbookErr := exec.ExecutePlaybookWithReport(ctx.Context(), commands, cmdTimeout, nil)
					if playbookErr != nil {
						collectErr = fmt.Errorf("执行比对采集命令失败: %w", playbookErr)
					} else if rep != nil {
						for _, res := range rep.Results {
							if !res.Success {
								logger.Warn("BizCompareExecutor", ctx.RunID(), "业务比对单条命令执行失败: stage=%s, unit=%s, device=%s, cmd=%s, err=%s",
									stageID, unit.ID, deviceIP, res.Command, res.ErrorMessage)
							}
							cat := categoryMap[res.Command]
							if cat == "" {
								cat = "general"
							}
							// P1-3：提取"归一化字段/指标"级快照项（显式 key:value 结构化，其余折叠空白）
							for _, item := range bizcompare.ExtractStructuredItems(res.CommandKey, cat, res.NormalizedLines) {
								snap.AddItem(item.Key, item.Category, item.Value)
							}
						}
					}
				}
			}
		}
	} else {
		logger.Warn("BizCompareExecutor", ctx.RunID(), "设备仓库未初始化，跳过真实设备连接: stage=%s, unit=%s, device=%s", stageID, unit.ID, deviceIP)
	}

	if collectErr != nil {
		if IsContextCancelled(ctx, collectErr) {
			return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during bizcompare", intPtrLocal(0))
		}
		logger.Warn("BizCompareExecutor", ctx.RunID(), "设备业务快照采集失败: stage=%s, unit=%s, device=%s, err=%v",
			stageID, unit.ID, deviceIP, collectErr)
		// P1-3：标记设备级失败并落库，供比对阶段识别并跳过（不产生占位差异）
		snap.MarkFailed(collectErr)
		if saveErr := bizcompare.GetGlobalSnapshotStore().SaveSnapshot(snap); saveErr != nil {
			logger.Warn("BizCompareExecutor", ctx.RunID(), "失败状态快照保存失败: stage=%s, unit=%s, device=%s, err=%v",
				stageID, unit.ID, deviceIP, saveErr)
		}
		failUnitExecution(handler, ctx, unit.ID, deviceIP, collectErr.Error(), "写入业务比对 Unit 失败状态", nil)
		return collectErr
	}

	store := bizcompare.GetGlobalSnapshotStore()
	if err := store.SaveSnapshot(snap); err != nil {
		errMsg := fmt.Sprintf("保存快照失败: %v", err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入业务比对快照保存失败状态", nil)
		return fmt.Errorf("%s", errMsg)
	}

	return completeUnitExecution(handler, ctx, unit.ID, string(UnitStatusCompleted), len(commands), "业务比对采集完成", deviceIP)
}
