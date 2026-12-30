package config

import (
	"fmt"
	"strings"
	"sync"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"gorm.io/gorm"
)

var (
	settingsMu     sync.RWMutex
	cachedSettings *models.GlobalSettings
)

// DefaultSettings 返回默认配置
func DefaultSettings() models.GlobalSettings {
	return models.GlobalSettings{
		ConnectTimeout:    "10s",
		CommandTimeout:    "30s",
		StorageRoot:       GetPathManager().GetStorageRoot(),
		ErrorMode:           "pause",
		Debug:               false,
		Verbose:             false,
		LogRetentionDays:    logger.DefaultLogRetentionDays,
		LogMaxArchiveSizeMB: logger.DefaultLogMaxArchiveSizeMB,
		SSHHostKeyPolicy:    "accept_new",
		SSHKnownHostsPath: GetPathManager().GetSSHKnownHostsPath(),
		SSHAlgorithms: models.SSHAlgorithmSettings{
			PresetMode: "secure", // 默认使用安全模式
		},
		Theme: "system", // 默认跟随系统主题

		// P1 可靠性加固默认配置（符合红线6：默认warn，最保守安全模式）
		RiskCommandMode:     "warn",
		ConfirmPolicy:       "ask_user",
		CommandCacheEnabled: false,
		RawBufferLimitMB:    8,

		// §10.3 解析引擎灰度模式（默认 auto 自适应，支持 tree_only 与 legacy_only 应急回退）
		ParserEngineMode: "auto",

		// A6 Shadow 影子对比（Phase 1 默认只记录差异率，不参与裁决；"off" 可关闭）
		MatcherShadowMode: "record",

		// A2 业务比对数值漂移阈值（0 = 任意数值差异均判定为漂移，保持历史行为）
		BizCompareDriftThreshold: 0,

		// 巡检编排模式：默认 single（对齐红线 6：自动/新编排默认最保守档）
		InspectionPipelineMode: "single",

		// 挂起审批等待超时默认 300 秒（5 分钟）
		SuspendTimeoutSec: 300,
	}
}

// GetDefaultSSHAlgorithms 根据预设模式返回对应的算法配置
// 如果 presetMode 为空或 custom，返回 nil 表示使用代码内置的默认算法
func GetDefaultSSHAlgorithms(presetMode string) *models.SSHAlgorithmSettings {
	switch presetMode {
	case "secure":
		return &models.SSHAlgorithmSettings{
			PresetMode: "secure",
		}
	case "compatible":
		return &models.SSHAlgorithmSettings{
			PresetMode: "compatible",
		}
	case "custom":
		return &models.SSHAlgorithmSettings{
			PresetMode: "custom",
		}
	default:
		return nil
	}
}

// loadSettingsFromDB 从数据库无锁读取设置，并应用默认值。不操作 settingsMu。
func loadSettingsFromDB() (*models.GlobalSettings, bool, error) {
	logger.Verbose("Config", "-", "开始从数据库加载系统全局运行参数..")
	if DB == nil {
		return nil, false, fmt.Errorf("数据库未初始化")
	}

	var st models.GlobalSettings
	err := DB.First(&st, 1).Error
	if err != nil {
		if err == gorm.ErrRecordNotFound {
			logger.Debug("Config", "-", "数据库内未发现预存全局配置，正自动初始分配默认模板设置")
			st = DefaultSettings()
			st.ID = 1
			if createErr := DB.Create(&st).Error; createErr != nil {
				logger.Error("Config", "-", "写入默认全局设置失败: %v", createErr)
				return nil, false, createErr
			}
			// 应用默认调试与日志保留设置
			ApplyDebugSettings(st.Debug, st.Verbose)
			ApplyLogRetentionSettings(st.LogRetentionDays, st.LogMaxArchiveSizeMB)
			return &st, true, nil
		}
		logger.Error("Config", "-", "从数据库加载全局设置失败: %v", err)
		return nil, false, err
	}

	if strings.TrimSpace(st.StorageRoot) == "" {
		st.StorageRoot = GetPathManager().GetStorageRoot()
	}
	if strings.TrimSpace(st.SSHHostKeyPolicy) == "" {
		st.SSHHostKeyPolicy = "accept_new"
	}
	if strings.TrimSpace(st.SSHKnownHostsPath) == "" {
		st.SSHKnownHostsPath = GetPathManager().GetSSHKnownHostsPath()
	}
	if strings.TrimSpace(st.Theme) == "" {
		st.Theme = "system" // 兼容旧数据库：Theme 字段为空时默认跟随系统
	}
	if strings.TrimSpace(st.RiskCommandMode) == "" {
		st.RiskCommandMode = "warn"
	}
	if strings.TrimSpace(st.ConfirmPolicy) == "" {
		st.ConfirmPolicy = "ask_user"
	}
	if st.RawBufferLimitMB <= 0 {
		st.RawBufferLimitMB = 8
	}
	if st.SuspendTimeoutSec <= 0 {
		st.SuspendTimeoutSec = 300
	}
	if st.LogRetentionDays < 0 {
		st.LogRetentionDays = logger.DefaultLogRetentionDays
	}
	if st.LogMaxArchiveSizeMB < 0 {
		st.LogMaxArchiveSizeMB = logger.DefaultLogMaxArchiveSizeMB
	}

	// 应用数据库中的调试与日志保留设置
	ApplyDebugSettings(st.Debug, st.Verbose)
	ApplyLogRetentionSettings(st.LogRetentionDays, st.LogMaxArchiveSizeMB)
	return &st, false, nil
}

// LoadSettings 从数据库读取设置，如果不存在则自动创建默认模板
func LoadSettings() (*models.GlobalSettings, bool, error) {
	st, isNew, err := loadSettingsFromDB()
	if err != nil {
		return nil, isNew, err
	}

	settingsMu.Lock()
	cachedSettings = st
	settingsMu.Unlock()

	logger.Verbose("Config", "-", "成功将现有全局设置从数据库载入内存")
	return st, isNew, nil
}

// ApplyDebugSettings 应用调试日志设置到 logger 包
func ApplyDebugSettings(debug, verbose bool) {
	newDebug := debug || verbose
	newVerbose := verbose
	prevDebug := logger.IsDebugEnabled()
	prevVerbose := logger.IsVerboseEnabled()

	logger.SetDebugEnabled(newDebug)
	logger.SetVerboseEnabled(newVerbose)

	if prevDebug != newDebug || prevVerbose != newVerbose {
		logger.Info("Config", "-", "日志级别已更新: debug=%v, verbose=%v", newDebug, newVerbose)
	}
}

// ApplyLogRetentionSettings 应用程序运行日志归档保留策略并立即执行一次清理
func ApplyLogRetentionSettings(retentionDays, maxArchiveSizeMB int) {
	if retentionDays < 0 {
		retentionDays = 0
	}
	if maxArchiveSizeMB < 0 {
		maxArchiveSizeMB = 0
	}

	prev := logger.GetLogRetentionPolicy()
	next := logger.LogRetentionPolicy{
		RetentionDays:    retentionDays,
		MaxArchiveSizeMB: maxArchiveSizeMB,
	}
	logger.SetLogRetentionPolicy(next)

	if prev != next {
		logger.Info("Config", "-", "程序运行日志保留策略已更新: retentionDays=%d, maxArchiveSizeMB=%d",
			next.RetentionDays, next.MaxArchiveSizeMB)
	}

	if err := logger.CleanupActiveLogArchives(); err != nil {
		logger.Warn("Config", "-", "清理程序运行历史日志失败: %v", err)
	}
}

// SaveSettings 保存全局设置到数据库
func SaveSettings(settings models.GlobalSettings) error {
	logger.Debug("Config", "-", "准备将更新后的全局参数覆盖保存至本地数据库...")
	logger.Verbose("Config", "-", "保存内容: connect=%s, cmd=%s, error=%s, storageRoot=%s, debug=%v, verbose=%v, theme=%s",
		settings.ConnectTimeout, settings.CommandTimeout, settings.ErrorMode,
		settings.StorageRoot, settings.Debug, settings.Verbose, settings.Theme)
	logger.Verbose("Config", "-", "SSH主机密钥策略: policy=%s, known_hosts=%s", settings.SSHHostKeyPolicy, settings.SSHKnownHostsPath)
	logger.Verbose("Config", "-", "SSH算法配置: presetMode=%s, ciphers=%d, keyExchanges=%d, macs=%d, hostKeys=%d",
		settings.SSHAlgorithms.PresetMode,
		len(settings.SSHAlgorithms.Ciphers),
		len(settings.SSHAlgorithms.KeyExchanges),
		len(settings.SSHAlgorithms.MACs),
		len(settings.SSHAlgorithms.HostKeyAlgorithms))

	if DB == nil {
		logger.Error("Config", "-", "数据库未初始化，无法保存设置")
		return fmt.Errorf("数据库未初始化")
	}

	pm := GetPathManager()
	currentStorageRoot := pm.GetStorageRoot()
	currentDBPath := pm.GetDBPath()

	normalizedStorageRoot := NormalizeStorageRoot(settings.StorageRoot)
	if err := ValidateStorageRootWritable(normalizedStorageRoot); err != nil {
		logger.Error("Config", "-", "校验存储根目录可写性失败: oldRoot=%s, newRoot=%s, err=%v", currentStorageRoot, normalizedStorageRoot, err)
		return err
	}
	settings.StorageRoot = normalizedStorageRoot
	if strings.TrimSpace(settings.SSHHostKeyPolicy) == "" {
		settings.SSHHostKeyPolicy = "accept_new"
	}
	if strings.TrimSpace(settings.SSHKnownHostsPath) == "" {
		settings.SSHKnownHostsPath = GetPathManager().GetSSHKnownHostsPath()
	}
	if settings.SuspendTimeoutSec <= 0 {
		settings.SuspendTimeoutSec = 300
	}
	if settings.LogRetentionDays < 0 {
		settings.LogRetentionDays = 0
	}
	if settings.LogMaxArchiveSizeMB < 0 {
		settings.LogMaxArchiveSizeMB = 0
	}

	settings.ID = 1
	err := DB.Save(&settings).Error
	if err != nil {
		logger.Error("Config", "-", "全局配置保存产生错误: %v", err)
		return err
	}

	if settings.StorageRoot != currentStorageRoot {
		if err := pm.UpdateStorageRoot(settings.StorageRoot); err != nil {
			logger.Error("Config", "-", "更新存储根目录失败: oldRoot=%s, newRoot=%s, err=%v", currentStorageRoot, settings.StorageRoot, err)
			return fmt.Errorf("更新存储根目录失败: %w", err)
		}

		if err := logger.ReconfigureGlobalLogger(pm.GetAppLogPath()); err != nil {
			logger.Error("Config", "-", "切换全局日志目录失败: oldRoot=%s, newRoot=%s, err=%v", currentStorageRoot, settings.StorageRoot, err)
			return fmt.Errorf("切换日志目录失败: %w", err)
		}

		if err := logger.InitFrontendLogWriter(pm.GetFrontendLogPath(), logger.DefaultFrontendLogWriterConfig, false); err != nil {
			logger.Error("Config", "-", "切换前端日志目录失败: oldRoot=%s, newRoot=%s, err=%v", currentStorageRoot, settings.StorageRoot, err)
			return fmt.Errorf("切换前端日志目录失败: %w", err)
		}

		newDBPath := pm.GetDBPath()
		if err := MirrorDatabaseToPath(DB, currentDBPath, newDBPath); err != nil {
			logger.Error("Config", "-", "迁移数据库到新存储目录失败: oldRoot=%s, newRoot=%s, err=%v", currentStorageRoot, settings.StorageRoot, err)
			return fmt.Errorf("迁移数据库到新存储目录失败: %w", err)
		}
		logger.Info("Config", "-", "存储根目录已更新: oldRoot=%s, newRoot=%s", currentStorageRoot, settings.StorageRoot)
	}

	// 保存后立即应用调试与程序运行日志保留设置
	ApplyDebugSettings(settings.Debug, settings.Verbose)
	ApplyLogRetentionSettings(settings.LogRetentionDays, settings.LogMaxArchiveSizeMB)

	settingsMu.Lock()
	cachedSettings = &settings
	settingsMu.Unlock()

	logger.Verbose("Config", "-", "全局参数保存落库完毕，ID=%d", settings.ID)
	return nil
}

// GetGlobalSettings 获取当前全局设置（线程安全，优先内存缓存）
func GetGlobalSettings() *models.GlobalSettings {
	settingsMu.RLock()
	if cachedSettings != nil {
		s := *cachedSettings
		settingsMu.RUnlock()
		return &s
	}
	settingsMu.RUnlock()

	settingsMu.Lock()
	defer settingsMu.Unlock()
	if cachedSettings != nil {
		s := *cachedSettings
		return &s
	}

	st, _, err := loadSettingsFromDB()
	if err == nil && st != nil {
		cachedSettings = st
		s := *st
		return &s
	}
	if err != nil {
		logger.Warn("Config", "-", "加载全局设置失败，回退默认配置: %v", err)
	}

	def := DefaultSettings()
	cachedSettings = &def
	s := def
	return &s
}

// SetGlobalSettings 显式更新内存中的全局设置（供配置变更即时生效及单测模拟）
func SetGlobalSettings(s models.GlobalSettings) {
	settingsMu.Lock()
	defer settingsMu.Unlock()
	cachedSettings = &s
}

// ResolveSSHHostKeyPolicy 解析 SSH 主机密钥校验策略与 known_hosts 路径。
// 使用线程安全的内存缓存 GetGlobalSettings，避免高并发建连反复查库及无锁写全局日志开关。
func ResolveSSHHostKeyPolicy() (policy string, knownHostsPath string) {
	policy = "accept_new"
	knownHostsPath = GetPathManager().GetSSHKnownHostsPath()

	st := GetGlobalSettings()
	if st == nil {
		return policy, knownHostsPath
	}

	if p := strings.ToLower(strings.TrimSpace(st.SSHHostKeyPolicy)); p != "" {
		policy = p
	}
	if path := strings.TrimSpace(st.SSHKnownHostsPath); path != "" {
		knownHostsPath = path
	}
	return policy, knownHostsPath
}

// ResolveWindowBackgroundColour 根据保存的主题设置返回窗口初始背景色
// 这确保在 WebView 加载完成前，窗口背景色与主题一致，避免暗色/亮色闪烁
// 返回值为 R, G, B 三个 uint8 分量
func ResolveWindowBackgroundColour() (uint8, uint8, uint8) {
	// 默认暗色背景（与 CSS 变量 --color-bg-primary dark 一致: #0f1117）
	defaultR, defaultG, defaultB := uint8(15), uint8(17), uint8(23)

	st, _, err := LoadSettings()
	if err != nil || st == nil {
		if err != nil {
			logger.Warn("Config", "-", "加载全局设置失败，回退默认配置: %v", err)
		}
		return defaultR, defaultG, defaultB
	}

	theme := strings.ToLower(strings.TrimSpace(st.Theme))
	switch theme {
	case "light":
		// 与 CSS 变量 --color-bg-primary light 一致: var(--primitive-gray-50) ≈ #f8fafc
		return 248, 250, 252
	case "dark":
		return defaultR, defaultG, defaultB
	case "system", "":
		// 系统主题：默认使用暗色（桌面应用常见行为）
		// 前端初始化后会根据实际系统偏好修正
		return defaultR, defaultG, defaultB
	default:
		return defaultR, defaultG, defaultB
	}
}
