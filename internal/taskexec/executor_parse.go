package taskexec

import (
	"fmt"
	"os"
	"strings"
	"sync"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/device"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/metrics"
	"github.com/NetWeaverGo/core/internal/parser"
	"gorm.io/gorm"
)

// ParseExecutor for parsing collected data
type ParseExecutor struct {
	db             *gorm.DB
	parserProvider parser.ParserProvider
}

// NewParseExecutor creates executor
func NewParseExecutor(db *gorm.DB, provider parser.ParserProvider) *ParseExecutor {
	return &ParseExecutor{db: db, parserProvider: provider}
}

// Kind returns executor type
func (e *ParseExecutor) Kind() string {
	return string(StageKindParse)
}

// Run executes the stage
func (e *ParseExecutor) Run(ctx RuntimeContext, stage *StagePlan) error {
	logger.Info("TaskExec", ctx.RunID(), "Start parse stage: %s, units: %d", stage.Name, len(stage.Units))

	handler := NewErrorHandler(ctx.RunID())
	var wg sync.WaitGroup
	var completedCount, failedCount, cancelledCount int
	var firstErr error
	var mu sync.Mutex

	for _, unit := range stage.Units {
		if ctx.IsCancelled() {
			break
		}

		wg.Add(1)
		go func(u UnitPlan) {
			defer wg.Done()
			defer recoverGoroutinePanic(ctx, handler, stage.ID, u)

			if ctx.IsCancelled() {
				handler.MarkUnitCancelled(ctx, u.ID, u.Target.Key, "run cancelled before parse unit start", intPtrLocal(0))
				mu.Lock()
				cancelledCount++
				localCompleted := completedCount
				localFailed := failedCount
				localCancelled := cancelledCount
				mu.Unlock()
				applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), localCompleted, localFailed, localCancelled, stageProgressFromCounts(len(stage.Units), localCompleted, localFailed, localCancelled), "更新解析阶段进度")
				return
			}

			err := runUnitErrWithRecovery(ctx, handler, stage.ID, u, func() error {
				return e.executeParse(ctx, stage.ID, &u)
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
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelWarn, fmt.Sprintf("Parse cancelled for %s", u.Target.Key))
			} else if err != nil {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelError, fmt.Sprintf("Parse failed for %s: %v", u.Target.Key, err))
			} else {
				emitProjectedUnitEvent(ctx, stage.ID, u.ID, EventTypeUnitFinished, EventLevelInfo, fmt.Sprintf("Parse completed for %s", u.Target.Key))
			}

			applyProjectedStageProgress(handler, ctx, stage.ID, len(stage.Units), localCompleted, localFailed, localCancelled, stageProgressFromCounts(len(stage.Units), localCompleted, localFailed, localCancelled), "更新解析阶段进度")
		}(unit)
	}

	wg.Wait()
	logger.Info("TaskExec", ctx.RunID(), "Parse stage completed: success=%d, failed=%d, cancelled=%d", completedCount, failedCount, cancelledCount)
	if ctx.IsCancelled() {
		return ctx.Context().Err()
	}
	return firstErr
}

func (e *ParseExecutor) executeParse(ctx RuntimeContext, stageID string, unit *UnitPlan) error {
	handler := NewErrorHandler(ctx.RunID())
	// Get device info from unit target
	deviceIP := unit.Target.Key
	if ctx.IsCancelled() {
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before parse unit start", intPtrLocal(0))
	}

	if err := markUnitRunning(handler, ctx, unit.ID, "设置解析 Unit 为 running"); err != nil {
		return err
	}

	if unit.Target.Type != "device_ip" {
		errMsg := fmt.Sprintf("unsupported target type: %s", unit.Target.Type)
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入解析 Unit 失败状态", nil)
		return fmt.Errorf("%s", errMsg)
	}
	logger.Debug("TaskExec", ctx.RunID(), "Parsing device: %s", deviceIP)

	if ctx.IsCancelled() {
		return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled before parse execution", intPtrLocal(0))
	}

	vendor := ""
	if len(unit.Steps) > 0 {
		vendor = strings.TrimSpace(unit.Steps[0].Params["resolvedVendor"])
		if vendor == "" {
			vendor = strings.TrimSpace(unit.Steps[0].Params["vendor"])
		}
	}
	if err := e.parseAndSaveRunDevice(ctx, deviceIP, vendor); err != nil {
		if IsContextCancelled(ctx, err) {
			return cancelUnitExecution(ctx, handler, unit.ID, deviceIP, "run cancelled during parse execution", intPtrLocal(0))
		}
		errMsg := fmt.Sprintf("parse failed: %v", err)
		doneSteps := 0
		failUnitExecution(handler, ctx, unit.ID, deviceIP, errMsg, "写入解析失败状态", &doneSteps)
		return fmt.Errorf("parse failed: %w", err)
	}

	doneSteps := 1
	if err := completeUnitExecution(handler, ctx, unit.ID, string(UnitStatusCompleted), doneSteps, "写入解析完成状态", deviceIP); err != nil {
		return err
	}
	e.createArtifact(ctx.RunID(), stageID, unit.ID, string(ArtifactTypeParseResult), fmt.Sprintf("%s:parse_result", deviceIP), "")

	logger.Debug("TaskExec", ctx.RunID(), "Parse completed for device: %s", deviceIP)
	return nil
}

func (e *ParseExecutor) parseAndSaveRunDevice(ctx RuntimeContext, deviceIP, vendor string) error {
	handler := NewErrorHandler(ctx.RunID())
	runID := ctx.RunID()
	vendorSource := "unit_plan"
	if vendor == "" {
		var dev TaskRunDevice
		if err := e.db.Where("task_run_id = ? AND device_ip = ?", runID, deviceIP).First(&dev).Error; err == nil {
			vendor = strings.ToLower(strings.TrimSpace(dev.Vendor))
			vendorSource = "run_device"
		}
	}
	if vendor == "" {
		vendor = "huawei"
		vendorSource = "default_huawei"
		logger.Warn("TaskExec", runID, "解析设备厂商为空，回退默认厂商 huawei: device=%s", deviceIP)
	}
	logger.Verbose("TaskExec", runID, "开始解析运行设备: device=%s, vendor=%s, vendorSource=%s", deviceIP, vendor, vendorSource)

	var outputs []TaskRawOutput
	if err := e.db.Where("task_run_id = ? AND device_ip = ? AND status = ?", runID, deviceIP, "success").
		Order("created_at ASC").Find(&outputs).Error; err != nil {
		return fmt.Errorf("load raw outputs failed: %w", err)
	}
	logger.Verbose("TaskExec", runID, "解析输入已加载: device=%s, vendor=%s, outputs=%d", deviceIP, vendor, len(outputs))
	if len(outputs) == 0 {
		logger.Warn("TaskExec", runID, "设备没有可解析的采集输出: device=%s, vendor=%s", deviceIP, vendor)
	}

	// A2: 输出预扫描 (Pre-scan) 多路识别设备形态（version, patch_info, device, sysname）
	var prescanModel, prescanVersion, prescanMatchPath string
	var prescanIdentity *device.Identity
	prescanRaws := make(map[string]string)
	for _, output := range outputs {
		key := strings.ToLower(strings.TrimSpace(output.CommandKey))
		if key == "version" || key == "patch_info" || key == "device" || key == "sysname" {
			parsePath := strings.TrimSpace(output.ParseFilePath)
			if parsePath == "" {
				parsePath = strings.TrimSpace(output.RawFilePath)
			}
			if parsePath != "" {
				if b, err := os.ReadFile(parsePath); err == nil && len(b) > 0 {
					prescanRaws[key] = string(b)
				}
			}
		}
	}
	if len(prescanRaws) > 0 {
		if id, err := device.Identify(vendor, prescanRaws); err != nil {
			if logger.IsDebugEnabled() || logger.IsVerboseEnabled() {
				logger.Debug("TaskExec", runID, "预扫描识别设备形态失败: device=%s, vendor=%s, err=%v", deviceIP, vendor, err)
			}
		} else if id != nil {
			prescanModel = id.Model
			prescanVersion = id.Version
			prescanIdentity = id
			// 设备形态处理器命中分布（方案 §10.2）
			metrics.Default.LabelInc(runID, "device.handler", id.Handler)
			// 解析真实画像匹配路径
			_, prescanMatchPath = config.ResolveProfile(id.Vendor, id.Model, id.Version)
			metrics.Default.LabelInc(runID, "profile.match_path", matchPathLevel(prescanMatchPath))
			logger.Verbose("TaskExec", runID, "预扫描识别设备形态成功: device=%s, model=%s, series=%s, version=%s, patch=%s, matchPath=%s",
				deviceIP, id.Model, id.Series, id.Version, id.Patch, prescanMatchPath)
		}
	}

	// 获取解析器（若有识别形态则使用设备定制解析器，否则平滑回退厂商主解析器）
	var parserEngine parser.CliParser
	var err error
	if prescanModel != "" || prescanVersion != "" {
		parserEngine, err = e.parserProvider.GetParserForDevice(vendor, prescanModel, prescanVersion)
		if err != nil && (logger.IsDebugEnabled() || logger.IsVerboseEnabled()) {
			logger.Debug("TaskExec", runID, "获取设备定制解析器失败，回退厂商主解析器: device=%s, vendor=%s, model=%s, err=%v",
				deviceIP, vendor, prescanModel, err)
		}
	}
	if parserEngine == nil || err != nil {
		parserEngine, err = e.parserProvider.GetParser(vendor)
		if err != nil {
			return fmt.Errorf("get parser for vendor %s failed: %w", vendor, err)
		}
	}

	mapper := parser.GetMapper(vendor)
	identity := &parser.DeviceIdentity{
		Vendor:           vendor,
		MgmtIP:           deviceIP,
		Model:            prescanModel,
		Version:          prescanVersion,
		ProfileMatchPath: prescanMatchPath,
		DeviceRef:        prescanIdentity,
	}
	if prescanIdentity != nil {
		identity.ModelSeries = prescanIdentity.Series
		identity.PatchVersion = prescanIdentity.Patch
		if len(prescanIdentity.Evidence) > 0 {
			identity.IdentityEvidence = strings.Join(prescanIdentity.Evidence, "; ")
		}
		if prescanIdentity.SysName != "" {
			identity.Hostname = prescanIdentity.SysName
		}
	}
	var interfaces []parser.InterfaceFact
	var lldps []parser.LLDPFact
	var fdbs []parser.FDBFact
	var arps []parser.ARPFact
	var aggs []parser.AggregateFact

	for _, output := range outputs {
		if ctx.IsCancelled() {
			return ctx.Context().Err()
		}
		parsePath := strings.TrimSpace(output.ParseFilePath)
		if parsePath == "" {
			logger.Warn("TaskExec", runID, "原始输出解析文件路径为空，标记 skipped: device=%s, outputID=%d, cmd=%s", deviceIP, output.ID, output.CommandKey)
			handler.LogDBErrorWithContext("更新 parse_status 为 skipped", e.db.Model(&TaskRawOutput{}).Where("id = ?", output.ID).
				Updates(map[string]interface{}{"parse_status": "skipped", "parse_error": "parse file path empty"}).Error,
				map[string]interface{}{"runID": runID, "deviceIP": deviceIP, "outputID": output.ID, "commandKey": output.CommandKey})
			continue
		}
		rawText, err := os.ReadFile(parsePath)
		if err != nil {
			logger.Warn("TaskExec", runID, "读取待解析文件失败，标记 parse_failed: device=%s, outputID=%d, cmd=%s, path=%s, err=%v", deviceIP, output.ID, output.CommandKey, parsePath, err)
			handler.LogDBErrorWithContext("更新 parse_status 为 parse_failed", e.db.Model(&TaskRawOutput{}).Where("id = ?", output.ID).
				Updates(map[string]interface{}{"parse_status": "parse_failed", "parse_error": err.Error()}).Error,
				map[string]interface{}{"runID": runID, "deviceIP": deviceIP, "outputID": output.ID, "commandKey": output.CommandKey})
			continue
		}
		if ctx.IsCancelled() {
			return ctx.Context().Err()
		}
		rows, err := parseWithMetrics(runID, parserEngine, output.CommandKey, string(rawText))
		if err != nil {
			logger.Warn("TaskExec", runID, "解析命令原始输出失败，标记 parse_failed: device=%s, outputID=%d, cmd=%s, err=%v", deviceIP, output.ID, output.CommandKey, err)
			handler.LogDBErrorWithContext("更新 parse_status 为 parse_failed", e.db.Model(&TaskRawOutput{}).Where("id = ?", output.ID).
				Updates(map[string]interface{}{"parse_status": "parse_failed", "parse_error": err.Error()}).Error,
				map[string]interface{}{"runID": runID, "deviceIP": deviceIP, "outputID": output.ID, "commandKey": output.CommandKey})
			continue
		}

		parseStatus := "success"
		parseError := ""
		rawRefID := fmt.Sprintf("%d", output.ID)
		batch, mapErr := MapCommandOutput(mapper, output.CommandKey, rows, identity, rawRefID, string(rawText))
		if mapErr != nil {
			parseStatus = "parse_failed"
			parseError = mapErr.Error()
		} else if batch != nil {
			interfaces = append(interfaces, batch.Interfaces...)
			lldps = append(lldps, batch.LLDPs...)
			fdbs = append(fdbs, batch.FDBs...)
			arps = append(arps, batch.ARPs...)
			aggs = append(aggs, batch.Aggregates...)
		}
		handler.LogDBErrorWithContext("更新 parse_status", e.db.Model(&TaskRawOutput{}).Where("id = ?", output.ID).
			Updates(map[string]interface{}{"parse_status": parseStatus, "parse_error": parseError}).Error,
			map[string]interface{}{"runID": runID, "deviceIP": deviceIP, "outputID": output.ID, "commandKey": output.CommandKey, "parseStatus": parseStatus})
		logger.Verbose("TaskExec", runID, "解析命令统计: device=%s, cmd=%s, rows=%d, status=%s, interfaces=%d, lldps=%d, fdbs=%d, arps=%d, aggs=%d", deviceIP, output.CommandKey, len(rows), parseStatus, len(interfaces), len(lldps), len(fdbs), len(arps), len(aggs))
		if parseStatus != "success" {
			logger.Warn("TaskExec", runID, "解析命令失败: device=%s, cmd=%s, rows=%d, error=%s", deviceIP, output.CommandKey, len(rows), parseError)
		}
	}

	if ctx.IsCancelled() {
		return ctx.Context().Err()
	}

	NormalizeIdentity(identity)

	logger.Verbose("TaskExec", runID, "解析汇总: device=%s, vendor=%s, hostname=%s, mgmtIP=%s, interfaces=%d, lldps=%d, fdbs=%d, arps=%d, aggs=%d", deviceIP, identity.Vendor, identity.Hostname, identity.MgmtIP, len(interfaces), len(lldps), len(fdbs), len(arps), len(aggs))
	if len(interfaces) == 0 {
		logger.Warn("TaskExec", runID, "设备未解析出任何接口信息: device=%s, vendor=%s, outputs=%d", deviceIP, identity.Vendor, len(outputs))
	}
	if len(lldps) == 0 {
		logger.Warn("TaskExec", runID, "设备未解析出任何 LLDP 邻居: device=%s, vendor=%s, outputs=%d", deviceIP, identity.Vendor, len(outputs))
	}

	if ctx.IsCancelled() {
		return ctx.Context().Err()
	}

	persister := NewTopologyFactsPersister(e.db)
	if err := persister.SaveDeviceIdentity(runID, deviceIP, identity); err != nil {
		logger.Error("TaskExec", runID, "保存设备身份失败: device=%s, err=%v", deviceIP, err)
		return err
	}
	if err := persister.SaveParsedFacts(runID, deviceIP, interfaces, lldps, fdbs, arps, aggs); err != nil {
		logger.Error("TaskExec", runID, "持久化解析结果失败: device=%s, err=%v", deviceIP, err)
		return err
	}
	logger.Verbose("TaskExec", runID, "解析结果已持久化: device=%s, interfaces=%d, lldps=%d, fdbs=%d, arps=%d, aggs=%d", deviceIP, len(interfaces), len(lldps), len(fdbs), len(arps), len(aggs))
	return nil
}

func normalizeMACAddress(mac string) string {
	mac = strings.ToLower(strings.TrimSpace(mac))
	if mac == "" {
		return ""
	}
	replacer := strings.NewReplacer("-", "", ":", "", ".", "")
	return replacer.Replace(mac)
}

func mergeIdentityResult(identity *parser.DeviceIdentity, incoming *parser.DeviceIdentity, fallbackVendor string) {
	if incoming == nil {
		return
	}
	mergeIdentityFields(identity, map[string]string{
		"vendor":     incoming.Vendor,
		"model":      incoming.Model,
		"hostname":   incoming.Hostname,
		"mgmt_ip":    incoming.MgmtIP,
		"chassis_id": incoming.ChassisID,
	}, fallbackVendor)
}

func flattenParseRows(rows []map[string]string) map[string]string {
	data := make(map[string]string)
	for _, row := range rows {
		for key, value := range row {
			trimmed := strings.TrimSpace(value)
			if trimmed == "" {
				continue
			}
			data[key] = trimmed
		}
	}
	return data
}

func mergeIdentityFields(identity *parser.DeviceIdentity, fields map[string]string, fallbackVendor string) {
	if identity == nil {
		return
	}
	// 仅在已有 vendor 为空时才覆盖，防止资产原有厂商被 mapper 默认值覆盖 (P1-4)
	if strings.TrimSpace(identity.Vendor) == "" {
		if v := strings.TrimSpace(fields["vendor"]); v != "" {
			identity.Vendor = v
		} else if strings.TrimSpace(fallbackVendor) != "" {
			identity.Vendor = fallbackVendor
		}
	}
	if v := strings.TrimSpace(fields["model"]); v != "" {
		identity.Model = v
	}
	if v := chooseValue(fields["hostname"], fields["sysname"]); strings.TrimSpace(v) != "" {
		identity.Hostname = strings.TrimSpace(v)
	}
	if v := chooseValue(fields["mgmt_ip"], fields["management_ip"], fields["ip"]); strings.TrimSpace(v) != "" {
		identity.MgmtIP = strings.TrimSpace(v)
	}
	if v := strings.TrimSpace(fields["chassis_id"]); v != "" {
		identity.ChassisID = v
	}
}

func appendUniqueStrings(base []string, values ...string) []string {
	seen := make(map[string]struct{}, len(base))
	for _, v := range base {
		seen[v] = struct{}{}
	}
	for _, v := range values {
		if strings.TrimSpace(v) == "" {
			continue
		}
		if _, ok := seen[v]; ok {
			continue
		}
		seen[v] = struct{}{}
		base = append(base, v)
	}
	return base
}
