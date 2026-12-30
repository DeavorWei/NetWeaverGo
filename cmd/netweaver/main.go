package main

import (
	"fmt"
	"io/fs"
	"os"
	"runtime"
	"runtime/debug"
	"time"

	"github.com/NetWeaverGo/core"
	"github.com/NetWeaverGo/core/internal/bootstrap"
	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/desktop"
	_ "github.com/NetWeaverGo/core/internal/desktop/events" // Register typed and transitional Wails events.
	"github.com/NetWeaverGo/core/internal/inspection"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/parser"
	"github.com/NetWeaverGo/core/internal/report"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/NetWeaverGo/core/internal/snmp"
	"github.com/NetWeaverGo/core/internal/taskexec"
	"github.com/NetWeaverGo/core/internal/ui"
	"github.com/wailsapp/wails/v3/pkg/application"
)

// version 由构建期 ldflags 注入（-X main.version=<ver>），未注入时回退 dev。
// 声明该变量是接通 build.bat 中 -X main.version 注入的必要条件。
var version = "dev"

func main() {
	if err := run(); err != nil {
		os.Exit(1)
	}
}

func run() error {
	// 注入构建版本号，供升级前数据库备份等场景使用
	config.SetAppVersion(version)

	pm := config.GetPathManager()
	if err := pm.EnsureDirectories(); err != nil {
		fmt.Fprintf(os.Stderr, "存储目录初始化失败: %v\n", err)
		return err
	}

	if err := logger.InitGlobalLogger(pm.GetAppLogPath()); err != nil {
		fmt.Fprintf(os.Stderr, "日志系统初始化失败: %v\n", err)
		return err
	}
	defer func() { _ = logger.CloseGlobalLogger() }()
	defer func() {
		if r := recover(); r != nil {
			logger.Error("System", "-", "主进程未捕获 panic: %v\n%s", r, debug.Stack())
			panic(r)
		}
	}()

	// 补写日志系统初始化前缓存的启动期警告
	pm.FlushBootstrapWarnings()
	config.FlushDeviceProfileWarnings()

	logger.Info("System", "-", "NetWeaverGo 启动: version=%s, pid=%d, os=%s, arch=%s, storageRoot=%s, appLogPath=%s",
		version, os.Getpid(), runtime.GOOS, runtime.GOARCH, pm.GetStorageRoot(), pm.GetAppLogPath())

	// 初始化前端日志写入器
	if err := logger.InitFrontendLogWriter(pm.GetFrontendLogPath(), logger.DefaultFrontendLogWriterConfig, true); err != nil {
		logger.Error("System", "-", "前端日志系统初始化失败: %v", err)
		// 非致命错误，继续运行
	}

	// 启动数据库并进行数据迁移校验
	dbs, err := bootstrap.InitDatabases(pm)
	if err != nil {
		logger.Error("System", "-", "数据库初始化失败: %v", err)
		logger.CloseFrontendLogWriter()
		return err
	}
	// 优雅退出 LIFO 顺序：
	// 1. taskScheduler.Stop()
	// 2. fileServerService.ServiceShutdown()
	// 3. pingService.StopBatchPing()
	// 4. tracertService.StopTracert()
	// 5. taskExecutionService.Stop()
	// 6. logger.CloseFrontendLogWriter()
	// 7. dbs.Close()
	defer func() {
		if err := dbs.Close(); err != nil {
			logger.Warn("System", "-", "关闭数据库连接失败: %v", err)
		}
	}()
	defer logger.CloseFrontendLogWriter()

	// 启动数据库后立即加载全局设置，尽早应用 Debug/Verbose 与程序运行日志保留策略（触发启动期超期清理）
	if _, _, loadErr := config.LoadSettings(); loadErr != nil {
		logger.Warn("System", "-", "启动期加载全局设置失败: %v", loadErr)
	}

	// 脱敏引擎启动自检（P2-3）：输出有效/损坏规则清单，损坏规则逐条 WARN
	report.LogSanitizerHealth()

	// P2-8：恢复持久化的 DSL 导入规则（重启后仍生效）
	if n, err := inspection.LoadImportedRulesFromFile(inspection.DefaultImportedRulesPath(pm.GetStorageRoot())); err != nil {
		logger.Warn("System", "-", "恢复 DSL 导入规则失败: %v", err)
	} else if n > 0 {
		logger.Info("System", "-", "已恢复 %d 条 DSL 导入规则", n)
	}

	// A3-α/P2-1：启动阶段预热 XmlConfig 引擎，触发不兼容清单与正则改写留痕告警
	_ = parser.GetDefaultXmlConfigEngine()

	return runGUI(dbs)
}

func runGUI(dbs *bootstrap.Databases) error {
	logger.Info("System", "-", "正在初始化 Wails GUI 环境...")

	// 初始化解析器管理器并挂载用户模板持久化数据源（打通断头路 #2）
	parserManager := parser.NewParserManager()
	parseTemplateRepo := repository.NewParseTemplateRepository(dbs.Main)
	parserManager.SetUserTemplateSource(parseTemplateRepo)
	if err := parserManager.Bootstrap(); err != nil {
		logger.Error("System", "-", "解析器管理器初始化失败: %v", err)
		return fmt.Errorf("解析器管理器初始化失败: %w", err)
	}

	// §10.3 解析引擎灰度模式设置接通（支持 auto / tree_only / legacy_only 应急回退）
	if globalSettings := config.GetGlobalSettings(); globalSettings != nil && globalSettings.ParserEngineMode != "" {
		parserManager.SetEngineMode(parser.EngineMode(globalSettings.ParserEngineMode))
		logger.Info("System", "-", "解析器引擎模式已配置为: %s", globalSettings.ParserEngineMode)
	}

	logger.Info("System", "-", "解析器管理器已启动")

	// 创建应用级共享的统一任务执行服务（阶段1：统一运行时服务化）
	taskExecutionService := taskexec.NewTaskExecutionService(dbs.Main, parserManager)
	taskExecutionService.Start()
	defer taskExecutionService.Stop()
	logger.Info("System", "-", "统一任务执行服务已启动")

	guiAssembleStart := time.Now()
	// 创建 CEAS 硬件清单与批次预警管理服务（P3）
	hardwareInventoryService := ui.NewHardwareInventoryService(dbs.Main, taskExecutionService)
	logger.Debug("System", "-", "CEAS 硬件清单与批次预警服务已创建")

	// 创建设备巡检管理与报告服务（P4）
	inspectionService := ui.NewInspectionService(dbs.Main, taskExecutionService)
	logger.Debug("System", "-", "设备巡检管理服务已创建")

	// 创建任务调度服务
	taskLaunchService := taskexec.NewTaskLaunchService(taskExecutionService)
	taskScheduler := taskexec.NewTaskScheduler(taskLaunchService, taskExecutionService.GetEventBus(), dbs.Main)
	scheduleUIService := ui.NewScheduleUIService(taskScheduler)
	logger.Debug("System", "-", "任务调度服务已创建")

	// 创建各独立服务实例
	deviceService := ui.NewDeviceServiceWithRepo(repository.NewDeviceRepositoryWithDB(dbs.Main))
	commandGroupService := ui.NewCommandGroupService()
	settingsService := ui.NewSettingsService(dbs.Main)
	settingsService.SetParserManager(parserManager)
	queryService := ui.NewQueryService()
	forgeService := ui.NewForgeService()
	executionHistoryService := ui.NewExecutionHistoryService(taskExecutionService.GetRepository())
	executionHistoryService.SetTaskExecutionService(taskExecutionService) // 设置统一运行时服务（阶段5）
	taskGroupService := ui.NewTaskGroupService()
	taskGroupService.SetTaskExecutionService(taskExecutionService) // 设置共享运行时（阶段1）
	taskGroupService.SetScheduler(taskScheduler)                   // 删除任务组时注销调度（L-10）
	topologyCommandService := ui.NewTopologyCommandService()
	planCompareService := ui.NewPlanCompareService(dbs.Main)
	pingService := ui.NewPingService()                     // 批量 Ping 服务
	tracertService := ui.NewTracertService()               // Tracert 路径探测服务
	fileServerService := ui.NewFileServerService(dbs.Main) // 文件服务器服务
	// 按逆序注册退出清理钩子（LIFO）：fileServerService -> pingService -> tracertService -> taskExecutionService
	defer func() {
		if err := tracertService.StopTracert(); err != nil {
			logger.Warn("System", "-", "停止 Tracert 服务失败: %v", err)
		}
	}()
	defer func() {
		if err := pingService.StopBatchPing(); err != nil {
			logger.Warn("System", "-", "停止批量 Ping 服务失败: %v", err)
		}
	}()
	defer func() {
		if err := fileServerService.ServiceShutdown(); err != nil {
			logger.Warn("System", "-", "关闭文件服务器服务失败: %v", err)
		}
	}()
	frontendLogService := ui.NewFrontendLogService()         // 前端日志服务
	bizCompareService := ui.NewBizCompareService(dbs.Main)   // 业务比对服务
	riskCommandService := ui.NewRiskCommandService(dbs.Main) // 高危命令管理服务
	alarmService := ui.NewAlarmService(dbs.Main)             // 告警规则与归并服务
	opticalService := ui.NewOpticalService(dbs.Main)         // 弱光检测与阈值分析服务
	packetDecoderService := ui.NewPacketDecoderService()     // 报文解码器：内置协议文档 + 抓包导入服务
	smartPingService := ui.NewSmartPingService()             // 智能 Ping 诊断分析服务
	// 创建统一任务执行UI服务（Wails暴露层）
	taskExecutionUIService := ui.NewTaskExecutionUIService(taskExecutionService)

	// 初始化 SNMP 查询组件（即时查询，无后台任务与周期性调度）
	snmpCrypto := snmp.GetCredentialCrypto()
	credRepo := repository.NewGormCredentialRepository(dbs.SNMP)
	snmpQuerier := snmp.NewQuerier(snmpCrypto)
	snmpQueryService := ui.NewSNMPQueryService(snmpQuerier, credRepo, snmpCrypto)
	logger.Info("System", "-", "SNMP 查询服务已初始化")

	// 修正：修正嵌入文件系统的路径级联问题
	// core.FrontendAssets 包含了 "frontend/dist" 这一层，我们需要提取其子 FS
	assetsFS, err := fs.Sub(core.FrontendAssets, "frontend/dist")
	if err != nil {
		logger.Error("System", "-", "无法初始化嵌入资产子集: %v", err)
		return fmt.Errorf("无法初始化嵌入资产子集: %w", err)
	}

	// 嵌入资产自检：确认 index.html 存在，明细仅在 Verbose 级别输出
	var assetFileCount int
	var hasIndex bool
	verboseAssets := logger.IsVerboseEnabled()
	if walkErr := fs.WalkDir(assetsFS, ".", func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			assetFileCount++
			if path == "index.html" {
				hasIndex = true
			}
		}
		if verboseAssets {
			logger.Verbose("System", "-", "  > Asset File: %s (IsDir: %v)", path, d.IsDir())
		}
		return nil
	}); walkErr != nil {
		logger.Error("System", "-", "前端嵌入资产自检失败: %v", walkErr)
	} else {
		logger.Debug("System", "-", "前端嵌入资产自检完成: files=%d, hasIndex=%t", assetFileCount, hasIndex)
	}

	// 根据保存的主题设置确定窗口初始背景色
	// 这确保在 WebView 加载完成前，窗口背景色与主题一致，避免暗色闪烁
	bgR, bgG, bgB := config.ResolveWindowBackgroundColour()
	logger.Info("System", "-", "窗口背景色: rgb(%d, %d, %d)", bgR, bgG, bgB)

	services := []application.Service{
		application.NewService(desktop.NewOSBridge()),
		application.NewService(deviceService),
		application.NewService(commandGroupService),
		application.NewService(settingsService),
		application.NewService(taskGroupService),
		application.NewService(queryService),
		application.NewService(forgeService),
		application.NewService(executionHistoryService),
		application.NewService(topologyCommandService),
		application.NewService(planCompareService),
		application.NewService(pingService),              // 批量 Ping 服务
		application.NewService(tracertService),           // Tracert 路径探测服务
		application.NewService(fileServerService),        // 文件服务器服务
		application.NewService(frontendLogService),       // 前端日志服务
		application.NewService(bizCompareService),        // 业务比对服务
		application.NewService(riskCommandService),       // 高危命令服务
		application.NewService(alarmService),             // 告警归并服务
		application.NewService(opticalService),           // 弱光检测服务
		application.NewService(smartPingService),         // 智能 Ping 诊断服务
		application.NewService(taskExecutionUIService),   // 统一任务执行UI服务（阶段1）
		application.NewService(scheduleUIService),        // 任务调度配置服务
		application.NewService(snmpQueryService),         // SNMP 即时查询服务
		application.NewService(hardwareInventoryService), // 硬件清单与批次预警服务（P3）
		application.NewService(inspectionService),        // 设备巡检管理与报告服务（P4）
		application.NewService(packetDecoderService),     // 报文解码器：协议文档与抓包导入服务
	}
	logger.Info("System", "-", "GUI 服务装配完成: services=%d, elapsed=%s", len(services), time.Since(guiAssembleStart))

	app := application.New(application.Options{
		Name:        "NetWeaverGo",
		Description: "网络自动化巡检与动作集散引擎",
		Icon:        core.AppIcon,
		Services:    services,
		Assets: application.AssetOptions{
			Handler: application.AssetFileServerFS(assetsFS),
		},
	})

	// 通过 app.Window.NewWithOptions 创建窗口，使其注册到 app 实例中
	// 注意：必须使用 app 的 WindowManager 方法，而非顶层 application.NewWindow()
	// 后者仅构造对象但不会被 app 管理，导致 Run 时无窗口可显示
	app.Window.NewWithOptions(application.WebviewWindowOptions{
		Title:            "NetWeaverGo Control Center",
		BackgroundColour: application.NewRGB(bgR, bgG, bgB),
		URL:              "/",
		Width:            1440,
		Height:           900,
		Frameless:        true,
		DisableResize:    false,
		MinWidth:         1024,
		MinHeight:        768,
	})

	// 启动任务调度器
	if err := taskScheduler.Start(); err != nil {
		logger.Error("System", "-", "任务调度器启动失败，定时调度功能将不可用: %v", err)
	}
	defer func() {
		if err := taskScheduler.Stop(); err != nil {
			logger.Warn("System", "-", "停止任务调度器失败: %v", err)
		}
	}()

	logger.Info("System", "-", "正在启动 Wails 应用主循环...")
	if err := app.Run(); err != nil {
		logger.Error("System", "-", "GUI 应用程序崩溃或异常退出: %v", err)
		return fmt.Errorf("GUI 应用程序崩溃或异常退出: %w", err)
	}
	logger.Info("System", "-", "应用主循环已退出，开始优雅关闭")

	return nil
}
