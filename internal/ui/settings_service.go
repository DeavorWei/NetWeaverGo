package ui

import (
	"context"
	"errors"
	"sort"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/executor"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/NetWeaverGo/core/internal/parser"
	"github.com/NetWeaverGo/core/internal/repository"
	"github.com/wailsapp/wails/v3/pkg/application"
	"golang.org/x/crypto/ssh"
	"gorm.io/gorm"
)

// SettingsService 设置管理服务 - 负责全局配置的加载和保存
type SettingsService struct {
	db            *gorm.DB
	wailsApp      *application.App
	repo          repository.DeviceRepository
	parserManager *parser.ParserManager
}

// SetParserManager 关联解析器管理器，用于配置保存时热更新引擎模式
func (s *SettingsService) SetParserManager(pm *parser.ParserManager) {
	s.parserManager = pm
}

// SSHAlgorithmOption SSH 算法候选项
type SSHAlgorithmOption struct {
	Name     string `json:"name"`
	Security string `json:"security"` // "secure" | "insecure"
	Source   string `json:"source"`   // "supported" | "insecure"
}

// SSHAlgorithmOptions SSH 算法候选集合
type SSHAlgorithmOptions struct {
	Ciphers           []SSHAlgorithmOption `json:"ciphers"`
	KeyExchanges      []SSHAlgorithmOption `json:"keyExchanges"`
	MACs              []SSHAlgorithmOption `json:"macs"`
	HostKeyAlgorithms []SSHAlgorithmOption `json:"hostKeyAlgorithms"`
}

// NewSettingsService 创建设置服务实例
func NewSettingsService(db *gorm.DB) *SettingsService {
	return NewSettingsServiceWithRepo(repository.NewDeviceRepositoryWithDB(db), db)
}

// NewSettingsServiceWithRepo 使用指定 Repository 创建设置服务实例（用于测试）
func NewSettingsServiceWithRepo(repo repository.DeviceRepository, db *gorm.DB) *SettingsService {
	return &SettingsService{
		db:   db,
		repo: repo,
	}
}

// ServiceStartup Wails 服务启动生命周期钩子
func (s *SettingsService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	s.wailsApp = application.Get()
	return nil
}

// LoadSettings 获取合并后的主配置
func (s *SettingsService) LoadSettings() (*models.GlobalSettings, error) {
	logger.Debug("SettingsService", "-", "收到前端 LoadSettings 调用请求")
	settings, isNew, err := config.LoadSettings()
	if err != nil {
		logger.Error("SettingsService", "-", "LoadSettings 失败: %v", err)
		return nil, err
	}
	if isNew {
		logger.Debug("SettingsService", "-", "返回新创建的默认设置")
	} else {
		logger.Verbose("SettingsService", "-", "返回已有设置: debug=%v, verbose=%v", settings.Debug, settings.Verbose)
	}
	return settings, err
}

// SaveSettings 保存全局设置到配置文件
func (s *SettingsService) SaveSettings(settings models.GlobalSettings) error {
	logger.Debug("SettingsService", "-", "收到前端 SaveSettings 调用请求")
	logger.Verbose("SettingsService", "-", "接收到的设置: timeout=%s/%s, debug=%v, verbose=%v, sshPreset=%s",
		settings.ConnectTimeout,
		settings.CommandTimeout,
		settings.Debug,
		settings.Verbose,
		settings.SSHAlgorithms.PresetMode)

	err := config.SaveSettings(settings)
	if err != nil {
		logger.Error("SettingsService", "-", "SaveSettings 处理失败: %v", err)
		return err
	}

	if s.parserManager != nil && settings.ParserEngineMode != "" {
		s.parserManager.SetEngineMode(parser.EngineMode(settings.ParserEngineMode))
		logger.Info("SettingsService", "-", "已同步更新解析引擎模式: %s", settings.ParserEngineMode)
	}

	logger.Info("SettingsService", "-", "全局设置已保存: debug=%v, verbose=%v, parserMode=%s, sshPreset=%s",
		settings.Debug, settings.Verbose, settings.ParserEngineMode, settings.SSHAlgorithms.PresetMode)
	return nil
}

// EnsureConfig 返回当前数据库中的设备资产（不含密码）和默认命令组，供首页展示概况
// 遵循密码保护原则：列表/概览场景不返回密码
func (s *SettingsService) EnsureConfig() ([]models.DeviceAssetListItem, []string, error) {
	// 使用 Repository 获取设备
	devices, err := s.repo.FindAll()
	if err != nil {
		logger.Error("SettingsService", "-", "EnsureConfig 查询设备列表失败: %v", err)
		return nil, nil, err
	}

	// 获取默认命令组
	commands, err := config.LoadDefaultCommands()
	if err != nil {
		logger.Error("SettingsService", "-", "EnsureConfig 加载默认命令组失败: %v", err)
		return nil, nil, err
	}

	// 转换为列表项，清除密码字段
	items := make([]models.DeviceAssetListItem, len(devices))
	for i, d := range devices {
		items[i] = d.ToListItem()
	}
	return items, commands, nil
}

// GetAppInfo 获取应用信息
func (s *SettingsService) GetAppInfo() map[string]string {
	return map[string]string{
		"name":    "NetWeaverGo",
		"version": "1.0.0",
	}
}

// GetSSHAlgorithmOptions 获取当前 Go SSH 库支持的算法候选列表
func (s *SettingsService) GetSSHAlgorithmOptions() SSHAlgorithmOptions {
	logger.Verbose("SettingsService", "-", "收到前端 GetSSHAlgorithmOptions 调用请求")

	supported := ssh.SupportedAlgorithms()
	insecure := ssh.InsecureAlgorithms()

	options := SSHAlgorithmOptions{
		Ciphers:           buildAlgorithmOptions(supported.Ciphers, insecure.Ciphers),
		KeyExchanges:      buildAlgorithmOptions(supported.KeyExchanges, insecure.KeyExchanges),
		MACs:              buildAlgorithmOptions(supported.MACs, insecure.MACs),
		HostKeyAlgorithms: buildAlgorithmOptions(supported.HostKeys, insecure.HostKeys),
	}

	logger.Verbose("SettingsService", "-", "返回 SSH 算法候选: ciphers=%d, keyExchanges=%d, macs=%d, hostKeys=%d",
		len(options.Ciphers), len(options.KeyExchanges), len(options.MACs), len(options.HostKeyAlgorithms))

	return options
}

func buildAlgorithmOptions(secureList, insecureList []string) []SSHAlgorithmOption {
	optionMap := make(map[string]SSHAlgorithmOption, len(secureList)+len(insecureList))

	for _, name := range secureList {
		optionMap[name] = SSHAlgorithmOption{
			Name:     name,
			Security: "secure",
			Source:   "supported",
		}
	}

	for _, name := range insecureList {
		if _, exists := optionMap[name]; exists {
			continue
		}
		optionMap[name] = SSHAlgorithmOption{
			Name:     name,
			Security: "insecure",
			Source:   "insecure",
		}
	}

	options := make([]SSHAlgorithmOption, 0, len(optionMap))
	for _, item := range optionMap {
		options = append(options, item)
	}

	sort.Slice(options, func(i, j int) bool {
		left := options[i]
		right := options[j]

		if left.Security != right.Security {
			return left.Security == "secure"
		}

		return left.Name < right.Name
	})

	return options
}

// ==================== 运行时配置管理接口 ====================

// RuntimeConfigData 运行时配置数据结构（用于Wails绑定）
type RuntimeConfigData struct {
	Timeouts struct {
		Command    int `json:"command"`
		Connection int `json:"connection"`
		Handshake  int `json:"handshake"`
		ShortCmd   int `json:"shortCmd"`
		LongCmd    int `json:"longCmd"`
	} `json:"timeouts"`
	Limits struct {
		MaxLogsPerDevice     int `json:"maxLogsPerDevice"`
		MaxLogLength         int `json:"maxLogLength"`
		LogTruncateThreshold int `json:"logTruncateThreshold"`
		MaxConcurrentDevices int `json:"maxConcurrentDevices"`
	} `json:"limits"`
	Engine struct {
		WorkerCount     int `json:"workerCount"`
		EventBufferSize int `json:"eventBufferSize"`
	} `json:"engine"`
	Discovery struct {
		WorkerCount      int `json:"workerCount"`
		PerDeviceTimeout int `json:"perDeviceTimeout"`
		CommandTimeout   int `json:"commandTimeout"`
	} `json:"discovery"`
	Topology struct {
		MaxInferenceCandidates int `json:"maxInferenceCandidates"`
	} `json:"topology"`
	Buffers struct {
		DefaultSize int `json:"defaultSize"`
		SmallSize   int `json:"smallSize"`
		LargeSize   int `json:"largeSize"`
	} `json:"buffers"`
	Pagination struct {
		LineThreshold int `json:"lineThreshold"`
		CheckInterval int `json:"checkInterval"`
	} `json:"pagination"`
}

// GetRuntimeConfig 获取运行时配置
func (s *SettingsService) GetRuntimeConfig() (RuntimeConfigData, error) {
	logger.Debug("SettingsService", "-", "收到前端 GetRuntimeConfig 调用请求")

	manager := config.GetRuntimeManager()
	cfg := manager.GetConfig()

	var response RuntimeConfigData
	response.Timeouts.Command = cfg.Timeouts.Command
	response.Timeouts.Connection = cfg.Timeouts.Connection
	response.Timeouts.Handshake = cfg.Timeouts.Handshake
	response.Timeouts.ShortCmd = cfg.Timeouts.ShortCmd
	response.Timeouts.LongCmd = cfg.Timeouts.LongCmd
	response.Limits.MaxLogsPerDevice = cfg.Limits.MaxLogsPerDevice
	response.Limits.MaxLogLength = cfg.Limits.MaxLogLength
	response.Limits.LogTruncateThreshold = cfg.Limits.LogTruncateThreshold
	response.Limits.MaxConcurrentDevices = cfg.Limits.MaxConcurrentDevices
	response.Engine.WorkerCount = cfg.Engine.WorkerCount
	response.Engine.EventBufferSize = cfg.Engine.EventBufferSize
	response.Discovery.WorkerCount = cfg.Discovery.WorkerCount
	response.Discovery.PerDeviceTimeout = cfg.Discovery.PerDeviceTimeout
	response.Discovery.CommandTimeout = cfg.Discovery.CommandTimeout
	response.Topology.MaxInferenceCandidates = cfg.Topology.MaxInferenceCandidates
	response.Buffers.DefaultSize = cfg.Buffers.DefaultSize
	response.Buffers.SmallSize = cfg.Buffers.SmallSize
	response.Buffers.LargeSize = cfg.Buffers.LargeSize
	response.Pagination.LineThreshold = cfg.Pagination.LineThreshold
	response.Pagination.CheckInterval = cfg.Pagination.CheckInterval

	logger.Verbose("SettingsService", "-", "返回运行时配置: timeouts=[cmd=%d, conn=%d, hs=%d, short=%d, long=%d], "+
		"limits=[logs=%d, len=%d, trunc=%d, dev=%d], engine=[workers=%d, buf=%d], discovery=[workers=%d, device=%d, cmd=%d], topology=[maxCandidates=%d], "+
		"buffers=[def=%d, small=%d, large=%d], pagination=[lines=%d, interval=%d]",
		response.Timeouts.Command, response.Timeouts.Connection, response.Timeouts.Handshake,
		response.Timeouts.ShortCmd, response.Timeouts.LongCmd,
		response.Limits.MaxLogsPerDevice, response.Limits.MaxLogLength,
		response.Limits.LogTruncateThreshold, response.Limits.MaxConcurrentDevices,
		response.Engine.WorkerCount, response.Engine.EventBufferSize,
		response.Discovery.WorkerCount, response.Discovery.PerDeviceTimeout, response.Discovery.CommandTimeout,
		response.Topology.MaxInferenceCandidates,
		response.Buffers.DefaultSize, response.Buffers.SmallSize, response.Buffers.LargeSize,
		response.Pagination.LineThreshold, response.Pagination.CheckInterval)

	return response, nil
}

// UpdateRuntimeConfig 更新运行时配置（热更新）
func (s *SettingsService) UpdateRuntimeConfig(data RuntimeConfigData) error {
	logger.Debug("SettingsService", "-", "收到前端 UpdateRuntimeConfig 调用请求")
	logger.Verbose("SettingsService", "-", "接收到的运行时配置: timeouts=[cmd=%d, conn=%d, hs=%d, short=%d, long=%d], "+
		"limits=[logs=%d, len=%d, trunc=%d, dev=%d], engine=[workers=%d, buf=%d], discovery=[workers=%d, device=%d, cmd=%d], topology=[maxCandidates=%d], "+
		"buffers=[def=%d, small=%d, large=%d], pagination=[lines=%d, interval=%d]",
		data.Timeouts.Command, data.Timeouts.Connection, data.Timeouts.Handshake,
		data.Timeouts.ShortCmd, data.Timeouts.LongCmd,
		data.Limits.MaxLogsPerDevice, data.Limits.MaxLogLength,
		data.Limits.LogTruncateThreshold, data.Limits.MaxConcurrentDevices,
		data.Engine.WorkerCount, data.Engine.EventBufferSize,
		data.Discovery.WorkerCount, data.Discovery.PerDeviceTimeout, data.Discovery.CommandTimeout,
		data.Topology.MaxInferenceCandidates,
		data.Buffers.DefaultSize, data.Buffers.SmallSize, data.Buffers.LargeSize,
		data.Pagination.LineThreshold, data.Pagination.CheckInterval)

	manager := config.GetRuntimeManager()
	cfg := manager.GetConfig()
	cfg.Timeouts.Command = data.Timeouts.Command
	cfg.Timeouts.Connection = data.Timeouts.Connection
	cfg.Timeouts.Handshake = data.Timeouts.Handshake
	cfg.Timeouts.ShortCmd = data.Timeouts.ShortCmd
	cfg.Timeouts.LongCmd = data.Timeouts.LongCmd
	cfg.Limits.MaxLogsPerDevice = data.Limits.MaxLogsPerDevice
	cfg.Limits.MaxLogLength = data.Limits.MaxLogLength
	cfg.Limits.LogTruncateThreshold = data.Limits.LogTruncateThreshold
	cfg.Limits.MaxConcurrentDevices = data.Limits.MaxConcurrentDevices
	cfg.Engine.WorkerCount = data.Engine.WorkerCount
	cfg.Engine.EventBufferSize = data.Engine.EventBufferSize
	cfg.Discovery.WorkerCount = data.Discovery.WorkerCount
	cfg.Discovery.PerDeviceTimeout = data.Discovery.PerDeviceTimeout
	cfg.Discovery.CommandTimeout = data.Discovery.CommandTimeout
	cfg.Topology.MaxInferenceCandidates = data.Topology.MaxInferenceCandidates
	cfg.Buffers.DefaultSize = data.Buffers.DefaultSize
	cfg.Buffers.SmallSize = data.Buffers.SmallSize
	cfg.Buffers.LargeSize = data.Buffers.LargeSize
	cfg.Pagination.LineThreshold = data.Pagination.LineThreshold
	cfg.Pagination.CheckInterval = data.Pagination.CheckInterval

	if err := manager.UpdateConfig(cfg); err != nil {
		logger.Error("SettingsService", "-", "UpdateRuntimeConfig 失败: %v", err)
		return err
	}

	logger.Info("SettingsService", "-", "运行时配置更新成功")
	return nil
}

// ResetRuntimeConfigToDefault 重置运行时配置为默认值
func (s *SettingsService) ResetRuntimeConfigToDefault() error {
	logger.Debug("SettingsService", "-", "收到前端 ResetRuntimeConfigToDefault 调用请求")

	if err := config.ResetRuntimeSettingsToDefault(s.db); err != nil {
		logger.Error("SettingsService", "-", "重置运行时配置失败: %v", err)
		return err
	}

	// 重新加载配置到内存
	manager := config.GetRuntimeManager()
	cfg, err := config.LoadRuntimeConfig(s.db)
	if err != nil {
		logger.Error("SettingsService", "-", "重新加载配置失败: %v", err)
		return err
	}

	// 更新内存配置
	if err := manager.UpdateConfig(cfg); err != nil {
		logger.Error("SettingsService", "-", "更新内存配置失败: %v", err)
		return err
	}

	logger.Verbose("SettingsService", "-", "重置后的运行时配置: timeouts=[cmd=%d, conn=%d, hs=%d, short=%d, long=%d], "+
		"limits=[logs=%d, len=%d, trunc=%d, dev=%d], engine=[workers=%d, buf=%d], discovery=[workers=%d, device=%d, cmd=%d], topology=[maxCandidates=%d], "+
		"buffers=[def=%d, small=%d, large=%d], pagination=[lines=%d, interval=%d]",
		cfg.Timeouts.Command, cfg.Timeouts.Connection, cfg.Timeouts.Handshake,
		cfg.Timeouts.ShortCmd, cfg.Timeouts.LongCmd,
		cfg.Limits.MaxLogsPerDevice, cfg.Limits.MaxLogLength,
		cfg.Limits.LogTruncateThreshold, cfg.Limits.MaxConcurrentDevices,
		cfg.Engine.WorkerCount, cfg.Engine.EventBufferSize,
		cfg.Discovery.WorkerCount, cfg.Discovery.PerDeviceTimeout, cfg.Discovery.CommandTimeout,
		cfg.Topology.MaxInferenceCandidates,
		cfg.Buffers.DefaultSize, cfg.Buffers.SmallSize, cfg.Buffers.LargeSize,
		cfg.Pagination.LineThreshold, cfg.Pagination.CheckInterval)

	logger.Info("SettingsService", "-", "运行时配置已重置为默认值")
	return nil
}

// LogInfo 记录信息日志（前端调用）
func (s *SettingsService) LogInfo(category, ip, message string) {
	logger.Info(category, ip, "%s", message)
}

// LogWarn 记录警告日志（前端调用）
func (s *SettingsService) LogWarn(category, ip, message string) {
	logger.Warn(category, ip, "%s", message)
}

// LogError 记录错误日志（前端调用）
func (s *SettingsService) LogError(category, ip, message string) {
	logger.Error(category, ip, "%s", message)
}

// GetRiskCommands 获取所有风险命令规则
func (s *SettingsService) GetRiskCommands() ([]models.RiskCommand, error) {
	db := s.db
	if db == nil {
		logger.Warn("SettingsService", "-", "获取风险命令规则时数据库未初始化，返回默认内置规则")
		return models.DefaultRiskCommandSeeds(), nil
	}
	var rules []models.RiskCommand
	if err := db.Order("id ASC").Find(&rules).Error; err != nil {
		logger.Error("SettingsService", "-", "查询风险命令规则失败: %v", err)
		return nil, err
	}
	if len(rules) == 0 {
		rules = models.DefaultRiskCommandSeeds()
	}
	return rules, nil
}

// SaveRiskCommand 保存或更新风险命令规则
func (s *SettingsService) SaveRiskCommand(cmd models.RiskCommand) error {
	db := s.db
	if db == nil {
		logger.Error("SettingsService", "-", "保存风险命令规则失败：数据库未初始化")
		return errors.New("数据库未初始化")
	}
	isCreate := cmd.ID == 0
	var err error
	if isCreate {
		err = db.Create(&cmd).Error
	} else {
		err = db.Save(&cmd).Error
	}
	if err != nil {
		logger.Error("SettingsService", "-", "保存风险命令规则失败: id=%d, isCreate=%v, err=%v", cmd.ID, isCreate, err)
		return err
	}
	logger.Info("SettingsService", "-", "保存风险命令规则成功: id=%d, isCreate=%v, builtin=%v, enabled=%v", cmd.ID, isCreate, cmd.Builtin, cmd.Enabled)
	// 热重载到全局内存校验器
	if rules, qErr := s.GetRiskCommands(); qErr == nil {
		executor.GetGlobalRiskValidator().ReloadRules(rules)
	} else {
		logger.Warn("SettingsService", "-", "保存风险命令规则后热重载失败: %v", qErr)
	}
	return nil
}

// DeleteRiskCommand 删除自定义风险命令规则
func (s *SettingsService) DeleteRiskCommand(id uint) error {
	db := s.db
	if db == nil {
		logger.Error("SettingsService", "-", "删除风险命令规则失败：数据库未初始化 (id=%d)", id)
		return errors.New("数据库未初始化")
	}
	err := db.Where("id = ? AND builtin = ?", id, false).Delete(&models.RiskCommand{}).Error
	if err != nil {
		logger.Error("SettingsService", "-", "删除风险命令规则失败: id=%d, err=%v", id, err)
		return err
	}
	logger.Info("SettingsService", "-", "删除自定义风险命令规则成功: id=%d", id)
	// 热重载到全局内存校验器
	if rules, qErr := s.GetRiskCommands(); qErr == nil {
		executor.GetGlobalRiskValidator().ReloadRules(rules)
	} else {
		logger.Warn("SettingsService", "-", "删除风险命令规则后热重载失败: %v", qErr)
	}
	return nil
}

// ResetRiskCommandRules 重置内置风险命令规则：清空全部内置记录并重新写入默认种子，随后热重载校验器
func (s *SettingsService) ResetRiskCommandRules() error {
	db := s.db
	if db == nil {
		logger.Error("SettingsService", "-", "重置内置风险命令规则失败：数据库未初始化")
		return errors.New("数据库未初始化")
	}
	if err := db.Where("builtin = ?", true).Delete(&models.RiskCommand{}).Error; err != nil {
		logger.Error("SettingsService", "-", "清空内置风险命令规则失败: %v", err)
		return err
	}
	seeds := models.DefaultRiskCommandSeeds()
	for _, seed := range seeds {
		if err := db.Create(&seed).Error; err != nil {
			logger.Error("SettingsService", "-", "写入默认风险命令规则种子失败: %v", err)
			return err
		}
	}
	logger.Info("SettingsService", "-", "重置内置风险命令规则成功: count=%d", len(seeds))
	// 热重载到全局内存校验器
	if rules, qErr := s.GetRiskCommands(); qErr == nil {
		executor.GetGlobalRiskValidator().ReloadRules(rules)
	} else {
		logger.Warn("SettingsService", "-", "重置内置风险命令规则后热重载失败: %v", qErr)
	}
	return nil
}
