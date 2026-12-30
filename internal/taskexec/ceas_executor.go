package taskexec

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/ceas"
	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/metrics"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/repository"
	"gorm.io/gorm"
)

// CEASExecutor CEAS硬件清单与批次预警执行器
type CEASExecutor struct {
	repo        repository.DeviceRepository
	pathManager *config.PathManager
	db          *gorm.DB
	settings    *models.GlobalSettings
}

// NewCEASExecutor 创建CEAS执行器
func NewCEASExecutor(repo repository.DeviceRepository, db *gorm.DB) *CEASExecutor {
	return &CEASExecutor{
		repo:        repo,
		pathManager: config.GetPathManager(),
		db:          db,
	}
}

func (e *CEASExecutor) effectiveSettings() *models.GlobalSettings {
	if e != nil && e.settings != nil {
		return e.settings
	}
	return config.GetGlobalSettings()
}

// Kind 返回支持的阶段类型
func (e *CEASExecutor) Kind() string {
	return string(StageKindCEASCollect)
}

// Run 执行CEAS硬件清单阶段
func (e *CEASExecutor) Run(ctx RuntimeContext, stage *StagePlan) error {
	stageStart := time.Now()
	logger.Info("CEASExecutor", ctx.RunID(), "开始执行CEAS硬件采集阶段: stage=%s, name=%s, units=%d, concurrency=%d", stage.ID, stage.Name, len(stage.Units), stage.Concurrency)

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
				handler.MarkUnitCancelled(ctx, u.ID, u.Target.Key, "run cancelled before ceas unit start", intPtrLocal(0))
				mu.Lock()
				cancelledCount++
				localCompleted := completedCount
				localFailed := failedCount
				localCancelled := cancelledCount
				mu.Unlock()
				applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), localCompleted, localFailed, localCancelled, stageProgressFromCounts(len(stage.Units), localCompleted, localFailed, localCancelled), "更新CEAS阶段进度")
				return
			}

			err := runUnitErrWithRecovery(ctx, handler, stage.ID, u, func() error {
				return e.executeCEASUnit(ctx, stage.ID, &u)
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
			localCompleted := completedCount
			localFailed := failedCount
			localCancelled := cancelledCount
			mu.Unlock()

			if IsContextCancelled(ctx, err) {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelWarn, fmt.Sprintf("CEAS cancelled for %s", u.Target.Key))
			} else if err != nil {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelError, fmt.Sprintf("CEAS failed for %s: %v", u.Target.Key, err))
			} else {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelInfo, fmt.Sprintf("CEAS completed for %s", u.Target.Key))
			}

			applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), localCompleted, localFailed, localCancelled, stageProgressFromCounts(len(stage.Units), localCompleted, localFailed, localCancelled), "更新CEAS阶段进度")
		}(unit)
	}

	wg.Wait()
	logger.Info("CEASExecutor", ctx.RunID(), "CEAS 硬件采集阶段完成: stage=%s, success=%d, failed=%d, cancelled=%d, elapsed=%s",
		stage.ID, completedCount, failedCount, cancelledCount, time.Since(stageStart).Round(time.Millisecond))
	if ctx.IsCancelled() {
		return ctx.Context().Err()
	}
	// 设备级容错：仅当无任何设备采集成功时返回错误，其余交给 reconcileStageStatus 汇总为 partial
	if completedCount == 0 && (failedCount > 0 || cancelledCount > 0) {
		if firstErr == nil {
			firstErr = fmt.Errorf("CEAS 采集阶段全量设备失败")
		}
		return firstErr
	}
	return nil
}

// executeCEASUnit 执行单台设备的CEAS采集
func (e *CEASExecutor) executeCEASUnit(ctx RuntimeContext, stageID string, unit *UnitPlan) error {
	handler := NewErrorHandler(ctx.RunID())
	deviceIP := unit.Target.Key
	if ctx.IsCancelled() {
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before ceas unit start", intPtrLocal(0))
	}

	if err := markUnitRunning(handler, ctx, unit.ID, "设置CEAS采集Unit为running"); err != nil {
		return err
	}
	if unit.Target.Type != "device_ip" {
		errMsg := fmt.Sprintf("unsupported target type: %s", unit.Target.Type)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入CEAS采集Unit失败状态", nil)
		return fmt.Errorf("%s", errMsg)
	}
	scope := LogScope{RunID: ctx.RunID(), StageID: stageID, UnitID: unit.ID, UnitKey: deviceIP}
	runtimeLogger := ctx.Logger(scope)
	defer func() { _ = runtimeLogger.Close(scope) }()
	logSession := runtimeLogger.Session(scope)

	taskID := ctx.RunID()
	device, err := e.repo.FindByIP(deviceIP)
	if err != nil {
		errMsg := fmt.Sprintf("device not found: %v", err)
		logger.Error("CEASExecutor", taskID, "查找设备失败: unit=%s, device=%s, err=%v", unit.ID, deviceIP, err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入CEAS设备不存在状态", nil)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordDeviceMissing, fmt.Sprintf("CEAS采集设备不存在: %v", err), 0, 0)
		return fmt.Errorf("device not found: %w", err)
	}

	settings := e.effectiveSettings()
	opts, optErr := buildDeviceExecutorOptions(e.repo, device, settings, logSession, ctx.RunID(), "", nil)
	if optErr != nil {
		errMsg := optErr.Error()
		logger.Error("CEASExecutor", taskID, "构建设备连接配置失败: unit=%s, device=%s, err=%v", unit.ID, deviceIP, optErr)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "连接路由配置错误", nil)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnectFailed, errMsg, 0, 0)
		return optErr
	}
	exec := executor.NewDeviceExecutor(
		device.IP,
		device.Port,
		device.Username,
		device.Password,
		opts,
	)
	defer exec.Close()

	connTimeout := 30 * time.Second
	cmdTimeout := unit.Timeout
	if cmdTimeout <= 0 {
		cmdTimeout = 60 * time.Second
	}
	if settings != nil && settings.ConnectTimeout != "" {
		if d, err := time.ParseDuration(settings.ConnectTimeout); err == nil {
			connTimeout = d
		} else {
			logger.Warn("CEASExecutor", taskID, "ConnectTimeout 配置无效，使用默认值: device=%s, value=%q, err=%v", deviceIP, settings.ConnectTimeout, err)
		}
	}

	emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeUnitStarted, EventLevelInfo, fmt.Sprintf("正在连接设备 %s...", deviceIP))
	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnecting, "开始建立CEAS采集连接", 0, 0)

	if err := exec.Connect(ctx.Context(), connTimeout); err != nil {
		if IsContextCancelled(ctx, err) {
			return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during connect", intPtrLocal(0))
		}
		errMsg := fmt.Sprintf("连接失败: %v", err)
		logger.Error("CEASExecutor", taskID, "连接设备失败: unit=%s, device=%s, err=%v", unit.ID, deviceIP, err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入连接失败状态", nil)
		projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnectFailed, errMsg, 0, 0)
		return fmt.Errorf("连接失败: %w", err)
	}
	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordSessionConnected, "CEAS采集连接成功", 0, 0)

	if ctx.IsCancelled() {
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before collect elabel", intPtrLocal(0))
	}

	// 1. 采集电子标签
	emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeStepStarted, EventLevelInfo, "正在采集电子标签(display elabel)...")
	elabelCmd := "display elabel"
	elabelOutput, err := exec.ExecuteCommandSync(ctx.Context(), elabelCmd, cmdTimeout)
	if IsContextCancelled(ctx, err) {
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during collect elabel", intPtrLocal(0))
	}
	if err != nil || strings.Contains(elabelOutput, "Unrecognized command") || strings.Contains(elabelOutput, "Wrong parameter") {
		// 尝试 fallback 1: display device elabel
		if fallbackOutput, fallbackErr := exec.ExecuteCommandSync(ctx.Context(), "display device elabel", cmdTimeout); fallbackErr == nil && !strings.Contains(fallbackOutput, "Unrecognized command") {
			elabelOutput = fallbackOutput
			elabelCmd = "display device elabel"
			err = nil
		} else if IsContextCancelled(ctx, fallbackErr) {
			return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during collect elabel fallback", intPtrLocal(0))
		} else {
			// 尝试 fallback 2: 提权至 diagnose 视图执行 (对应 eDeskPro viewname=diagnose)
			if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
				logger.Debug("CEASExecutor", taskID, "display elabel 回退至 diagnose 视图执行: device=%s, unit=%s", deviceIP, unit.ID)
			}
			_, _ = exec.ExecuteCommandSync(ctx.Context(), "system-view", 10*time.Second)
			_, _ = exec.ExecuteCommandSync(ctx.Context(), "diagnose", 10*time.Second)
			if diagOutput, diagErr := exec.ExecuteCommandSync(ctx.Context(), "display elabel", cmdTimeout); diagErr == nil && !strings.Contains(diagOutput, "Unrecognized command") && len(diagOutput) > 30 {
				elabelOutput = diagOutput
				elabelCmd = "diagnose:display elabel"
				err = nil
			} else if IsContextCancelled(ctx, diagErr) {
				return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during collect elabel diagnose", intPtrLocal(0))
			}
			_, _ = exec.ExecuteCommandSync(ctx.Context(), "quit", 5*time.Second)
			_, _ = exec.ExecuteCommandSync(ctx.Context(), "return", 5*time.Second)
		}
	}
	if err != nil {
		if IsContextCancelled(ctx, err) {
			return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during collect elabel", intPtrLocal(0))
		}
		errMsg := fmt.Sprintf("执行电子标签命令失败: %v", err)
		logger.Error("CEASExecutor", taskID, "执行电子标签命令失败: unit=%s, device=%s, cmd=%s, err=%v", unit.ID, deviceIP, elabelCmd, err)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入命令失败状态", nil)
		return fmt.Errorf("执行电子标签命令失败: %w", err)
	}

	// 2. 采集 ESN
	emitProjectedUnitEvent(ctx, stageID, unit.ID, EventTypeStepStarted, EventLevelInfo, "正在采集设备序列号(display esn)...")
	esnOutput, esnErr := exec.ExecuteCommandSync(ctx.Context(), "display esn", 30*time.Second)
	if esnErr != nil {
		logger.Warn("CEASExecutor", taskID, "采集 display esn 失败: unit=%s, device=%s, err=%v", unit.ID, deviceIP, esnErr)
	}

	// 3. 产物持久化（原始回显文本保存）
	elabelPath := e.pathManager.GetCEASRawFilePath(taskID, deviceIP, "display_elabel")
	if mkErr := os.MkdirAll(filepath.Dir(elabelPath), 0755); mkErr != nil {
		logger.Warn("CEASExecutor", taskID, "创建 elabel 产物目录失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, elabelPath, mkErr)
	} else if wrErr := os.WriteFile(elabelPath, []byte(elabelOutput), 0644); wrErr != nil {
		logger.Warn("CEASExecutor", taskID, "写入 elabel 产物文件失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, elabelPath, wrErr)
	} else {
		_ = e.createArtifactWithResult(taskID, stageID, unit.ID, string(ArtifactTypeCEASCmdEcho), fmt.Sprintf("%s:display_elabel", deviceIP), elabelPath)
	}

	if strings.TrimSpace(esnOutput) != "" {
		esnPath := e.pathManager.GetCEASRawFilePath(taskID, deviceIP, "display_esn")
		if mkErr := os.MkdirAll(filepath.Dir(esnPath), 0755); mkErr != nil {
			logger.Warn("CEASExecutor", taskID, "创建 esn 产物目录失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, esnPath, mkErr)
		} else if wrErr := os.WriteFile(esnPath, []byte(esnOutput), 0644); wrErr != nil {
			logger.Warn("CEASExecutor", taskID, "写入 esn 产物文件失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, esnPath, wrErr)
		} else {
			_ = e.createArtifactWithResult(taskID, stageID, unit.ID, string(ArtifactTypeCEASCmdEcho), fmt.Sprintf("%s:display_esn", deviceIP), esnPath)
		}
	}

	// 4. 解析 elabel 与提取 ESN
	tree := ceas.ParseELabel(elabelOutput)
	tree.DeviceIP = deviceIP
	modelToUse := device.ModelSeries
	if modelToUse == "" {
		modelToUse = device.Model
	}
	// 硬件树规模与解析失败统计（方案 §10.2）
	metrics.Default.Inc(taskID, "ceas.node_count", int64(len(tree.AllNodes)))
	if len(tree.AllNodes) == 0 {
		metrics.Default.Inc(taskID, "ceas.parse_fail", 1)
		logger.Warn("CEASExecutor", taskID, "elabel 解析未提取到任何硬件节点: device=%s, unit=%s, outputLen=%d", deviceIP, unit.ID, len(elabelOutput))
	}
	esn := ceas.ExtractESN(device.Vendor, modelToUse, elabelOutput, esnOutput)
	if esn != "" {
		tree.ChassisESN = esn
	} else {
		esn = tree.ChassisESN
	}

	// 4.1 产物持久化：ceas_data (硬件树 JSON) 与 ceas_baseinfo (设备基础信息)
	treeJSON, errTree := json.Marshal(tree)
	if errTree != nil {
		logger.Warn("CEASExecutor", taskID, "序列化 ceas_data JSON 失败: device=%s, unit=%s, err=%v", deviceIP, unit.ID, errTree)
	} else {
		dataPath := e.pathManager.GetCEASRawFilePath(taskID, deviceIP, "ceas_data")
		if mkErr := os.MkdirAll(filepath.Dir(dataPath), 0755); mkErr != nil {
			logger.Warn("CEASExecutor", taskID, "创建 ceas_data 产物目录失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, dataPath, mkErr)
		} else if wrErr := os.WriteFile(dataPath, treeJSON, 0644); wrErr != nil {
			logger.Warn("CEASExecutor", taskID, "写入 ceas_data 产物文件失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, dataPath, wrErr)
		} else {
			_ = e.createArtifactWithResult(taskID, stageID, unit.ID, string(ArtifactTypeCEASData), fmt.Sprintf("%s:ceas_data", deviceIP), dataPath)
		}
	}

	baseInfo := map[string]interface{}{
		"device_ip":    deviceIP,
		"vendor":       device.Vendor,
		"model":        device.Model,
		"model_series": device.ModelSeries,
		"esn":          esn,
		"chassis_esn":  tree.ChassisESN,
		"node_count":   len(tree.AllNodes),
		"collected_at": time.Now().Format(time.RFC3339),
	}
	baseInfoJSON, errBase := json.Marshal(baseInfo)
	if errBase != nil {
		logger.Warn("CEASExecutor", taskID, "序列化 ceas_baseinfo JSON 失败: device=%s, unit=%s, err=%v", deviceIP, unit.ID, errBase)
	} else {
		baseInfoPath := e.pathManager.GetCEASRawFilePath(taskID, deviceIP, "ceas_baseinfo")
		if mkErr := os.MkdirAll(filepath.Dir(baseInfoPath), 0755); mkErr != nil {
			logger.Warn("CEASExecutor", taskID, "创建 ceas_baseinfo 产物目录失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, baseInfoPath, mkErr)
		} else if wrErr := os.WriteFile(baseInfoPath, baseInfoJSON, 0644); wrErr != nil {
			logger.Warn("CEASExecutor", taskID, "写入 ceas_baseinfo 产物文件失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, baseInfoPath, wrErr)
		} else {
			_ = e.createArtifactWithResult(taskID, stageID, unit.ID, string(ArtifactTypeCEASBaseInfo), fmt.Sprintf("%s:ceas_baseinfo", deviceIP), baseInfoPath)
		}
	}

	// 5. 写入 task_ceas_nodes 数据库表（事务隔离，按设备IP清理历史，避免多轮采集节点膨胀）
	if e.db != nil {
		dbNodes := make([]models.TaskCEASNode, 0, len(tree.AllNodes))
		for _, n := range tree.AllNodes {
			attrsJSON, mErr := json.Marshal(n.Attrs)
			if mErr != nil {
				logger.Warn("CEASExecutor", taskID, "序列化节点属性失败: device=%s, nodeID=%s, err=%v", deviceIP, n.ID, mErr)
			}
			dbNodes = append(dbNodes, models.TaskCEASNode{
				TaskRunID:    taskID,
				DeviceIP:     deviceIP,
				NodeID:       n.ID,
				ParentID:     n.ParentID,
				Level:        n.Level,
				Type:         n.Type,
				Name:         n.Name,
				Path:         n.Path,
				Slot:         n.Slot,
				Item:         n.Item,
				BarCode:      n.BarCode,
				Description:  n.Description,
				Manufactured: n.Manufactured,
				VendorName:   n.VendorName,
				BoardType:    n.BoardType,
				AttrsJSON:    string(attrsJSON),
			})
		}

		errTx := e.db.Transaction(func(tx *gorm.DB) error {
			if err := tx.Where("device_ip = ?", deviceIP).Delete(&models.TaskCEASNode{}).Error; err != nil {
				return err
			}
			if len(dbNodes) > 0 {
				if err := tx.CreateInBatches(dbNodes, 100).Error; err != nil {
					return err
				}
			}
			return nil
		})
		if errTx != nil {
			logger.Error("CEASExecutor", taskID, "写入 TaskCEASNode 数据库事务失败: device=%s, unit=%s, err=%v", deviceIP, unit.ID, errTx)
		}

		// 回写资产与运行设备 ESN
		if esn != "" {
			if err := e.db.Model(&models.DeviceAsset{}).Where("ip = ?", deviceIP).Update("esn", esn).Error; err != nil {
				logger.Warn("CEASExecutor", taskID, "更新设备资产 ESN 失败: device=%s, unit=%s, err=%v", deviceIP, unit.ID, err)
			}
			if err := e.db.Model(&TaskRunDevice{}).Where("task_run_id = ? AND device_ip = ?", taskID, deviceIP).Update("esn", esn).Error; err != nil {
				logger.Warn("CEASExecutor", taskID, "更新运行设备 ESN 失败: device=%s, unit=%s, err=%v", deviceIP, unit.ID, err)
			}
		}

		// 6. BOM 白名单比对与预警产物
		var watchlist []models.BOMWatchlistItem
		if err := e.db.Where("enabled = ?", true).Find(&watchlist).Error; err != nil {
			logger.Warn("CEASExecutor", taskID, "查询 BOMWatchlistItem 失败: device=%s, unit=%s, err=%v", deviceIP, unit.ID, err)
		} else if len(watchlist) > 0 {
			alerts := ceas.GetInvolvedSlots(tree, watchlist)
			if len(alerts) > 0 {
				logger.Warn("CEASExecutor", taskID, "设备 %s 命中 %d 条 BOM 批次预警", deviceIP, len(alerts))
				alertsJSON, mErr := json.Marshal(alerts)
				if mErr != nil {
					logger.Warn("CEASExecutor", taskID, "序列化 bom_alerts JSON 失败: device=%s, unit=%s, err=%v", deviceIP, unit.ID, mErr)
				} else {
					alertsPath := e.pathManager.GetCEASRawFilePath(taskID, deviceIP, "bom_alerts")
					if mkErr := os.MkdirAll(filepath.Dir(alertsPath), 0755); mkErr != nil {
						logger.Warn("CEASExecutor", taskID, "创建 bom_alerts 产物目录失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, alertsPath, mkErr)
					} else if wrErr := os.WriteFile(alertsPath, alertsJSON, 0644); wrErr != nil {
						logger.Warn("CEASExecutor", taskID, "写入 bom_alerts 产物文件失败: device=%s, unit=%s, path=%s, err=%v", deviceIP, unit.ID, alertsPath, wrErr)
					} else {
						_ = e.createArtifactWithResult(taskID, stageID, unit.ID, string(ArtifactTypeCEASAlerts), fmt.Sprintf("%s:bom_alerts", deviceIP), alertsPath)
					}
				}
			}
		}
	}

	if err := completeUnitExecution(handler, ctx, unit.ID, string(UnitStatusCompleted), 1, "CEAS采集完成", deviceIP); err != nil {
		return err
	}
	projectTaskexecLifecycleRecord(ctx, runtimeLogger, scope, recordExecutionSucceeded,
		fmt.Sprintf("设备 %s CEAS 采集完成: 发现节点 %d 个, ESN: %s", deviceIP, len(tree.AllNodes), esn), 1, 1)
	return nil
}

func (e *CEASExecutor) createArtifactWithResult(taskRunID, stageID, unitID, artifactType, artifactKey, filePath string) error {
	if e.db == nil {
		return nil
	}
	artifact := TaskArtifact{
		ID:           newArtifactID(),
		TaskRunID:    taskRunID,
		StageID:      stageID,
		UnitID:       unitID,
		ArtifactType: artifactType,
		ArtifactKey:  artifactKey,
		FilePath:     filePath,
	}
	if err := e.db.Create(&artifact).Error; err != nil {
		logger.Warn("CEASExecutor", taskRunID, "保存产物记录失败: err=%v, artifact=%+v", err, artifact)
		return err
	}
	return nil
}
