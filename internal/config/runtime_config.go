package config

import (
	"fmt"
	"strconv"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"gorm.io/gorm"
)

// RuntimeSetting 运行时配置表
type RuntimeSetting struct {
	ID        uint      `gorm:"primaryKey" json:"id"`
	Category  string    `gorm:"index" json:"category"` // 配置分类: timeout, limit, engine, buffer, ssh, pagination
	Key       string    `gorm:"index" json:"key"`      // 配置键名
	Value     string    `json:"value"`                 // JSON序列化的值
	UpdatedAt time.Time `json:"updatedAt"`
}

// RuntimeConfig 运行时配置结构体（用于前后端交互）
type RuntimeConfig struct {
	// 超时配置（毫秒）
	Timeouts struct {
		Command    int `json:"command"`    // 命令执行超时（毫秒）
		Connection int `json:"connection"` // SSH连接超时（毫秒）
		Handshake  int `json:"handshake"`  // SSH握手超时（毫秒）
		ShortCmd   int `json:"shortCmd"`   // 短命令超时（毫秒）
		LongCmd    int `json:"longCmd"`    // 长命令超时（毫秒）
	} `json:"timeouts"`

	// 限制配置
	Limits struct {
		MaxLogsPerDevice     int `json:"maxLogsPerDevice"`     // 每设备最大日志数
		MaxLogLength         int `json:"maxLogLength"`         // 单条日志最大长度
		LogTruncateThreshold int `json:"logTruncateThreshold"` // 日志截断阈值(0-100)
		MaxConcurrentDevices int `json:"maxConcurrentDevices"` // 最大并发设备数
	} `json:"limits"`

	// 引擎配置
	Engine struct {
		WorkerCount     int `json:"workerCount"`     // 工作协程数
		EventBufferSize int `json:"eventBufferSize"` // 事件缓冲区大小
	} `json:"engine"`

	// 拓扑发现配置
	Discovery struct {
		WorkerCount      int `json:"workerCount"`      // 发现任务并发数
		PerDeviceTimeout int `json:"perDeviceTimeout"` // 单设备发现超时（毫秒）
		CommandTimeout   int `json:"commandTimeout"`   // 命令超时上限（毫秒）
	} `json:"discovery"`

	// 拓扑推理配置
	Topology struct {
		MaxInferenceCandidates int     `json:"maxInferenceCandidates"` // FDB 推断候选阈值
		ConflictWindow         float64 `json:"conflictWindow"`         // 冲突窗口
		SaveCandidates         bool    `json:"saveCandidates"`         // 保存候选轨迹
		SaveDecisionTraces     bool    `json:"saveDecisionTraces"`     // 保存决策轨迹
	} `json:"topology"`

	// 缓冲区配置
	Buffers struct {
		DefaultSize int `json:"defaultSize"` // 默认缓冲区大小
		SmallSize   int `json:"smallSize"`   // 小缓冲区大小
		LargeSize   int `json:"largeSize"`   // 大缓冲区大小
	} `json:"buffers"`

	// 分页检测配置
	Pagination struct {
		LineThreshold int `json:"lineThreshold"` // 行数阈值
		CheckInterval int `json:"checkInterval"` // 检测间隔（毫秒）
	} `json:"pagination"`
}

// DefaultRuntimeConfig 返回默认运行时配置
func DefaultRuntimeConfig() RuntimeConfig {
	cfg := RuntimeConfig{}

	// 超时配置（转换为毫秒）
	cfg.Timeouts.Command = int(DefaultCommandTimeout.Milliseconds())
	cfg.Timeouts.Connection = int(ConnectionTimeout.Milliseconds())
	cfg.Timeouts.Handshake = int(HandshakeTimeout.Milliseconds())
	cfg.Timeouts.ShortCmd = int(ShortCommandTimeout.Milliseconds())
	cfg.Timeouts.LongCmd = int(LongCommandTimeout.Milliseconds())

	// 限制配置
	cfg.Limits.MaxLogsPerDevice = MaxLogsPerDevice
	cfg.Limits.MaxLogLength = MaxLogLength
	cfg.Limits.LogTruncateThreshold = LogTruncateThreshold
	cfg.Limits.MaxConcurrentDevices = MaxConcurrentDevices

	// 引擎配置
	cfg.Engine.WorkerCount = DefaultWorkerCount
	cfg.Engine.EventBufferSize = EventBufferSize

	// 发现配置
	cfg.Discovery.WorkerCount = DefaultWorkerCount
	cfg.Discovery.PerDeviceTimeout = int(DefaultDiscoveryPerDeviceTimeout.Milliseconds())
	cfg.Discovery.CommandTimeout = int(DefaultCommandTimeout.Milliseconds())

	// 拓扑推理配置
	cfg.Topology.MaxInferenceCandidates = DefaultTopologyMaxInferenceCandidates
	cfg.Topology.ConflictWindow = 10.0
	cfg.Topology.SaveCandidates = true
	cfg.Topology.SaveDecisionTraces = true

	// 缓冲区配置
	cfg.Buffers.DefaultSize = DefaultBufferSize
	cfg.Buffers.SmallSize = SmallBufferSize
	cfg.Buffers.LargeSize = LargeBufferSize

	// 分页检测配置
	cfg.Pagination.LineThreshold = PaginationLineThreshold
	cfg.Pagination.CheckInterval = int(PaginationCheckInterval.Milliseconds())

	return cfg
}

// InitRuntimeSettings 初始化运行时配置表
func InitRuntimeSettings(db *gorm.DB) error {
	logger.Debug("Config", "-", "初始化运行时配置表")

	// 自动迁移表结构
	if err := db.AutoMigrate(&RuntimeSetting{}); err != nil {
		logger.Error("Config", "-", "运行时配置表迁移失败: %v", err)
		return fmt.Errorf("运行时配置表迁移失败: %v", err)
	}

	// 检查是否需要初始化默认值
	var count int64
	if err := db.Model(&RuntimeSetting{}).Count(&count).Error; err != nil {
		logger.Error("Config", "-", "查询运行时配置记录数失败: %v", err)
		return fmt.Errorf("查询运行时配置记录数失败: %w", err)
	}

	if count == 0 {
		logger.Info("Config", "-", "运行时配置表为空，初始化默认值")
		return ResetRuntimeSettingsToDefault(db)
	}

	if err := db.Where("category = ? AND key = ?", "topology", "useNewBuilder").Delete(&RuntimeSetting{}).Error; err != nil {
		logger.Error("Config", "-", "清理废弃运行时配置失败 [topology.useNewBuilder]: %v", err)
		return fmt.Errorf("清理废弃运行时配置失败: %w", err)
	}

	return nil
}

// ResetRuntimeSettingsToDefault 重置所有配置为默认值
func ResetRuntimeSettingsToDefault(db *gorm.DB) error {
	defaults := DefaultRuntimeConfig()

	// 清除旧配置
	if err := db.Where("1 = 1").Delete(&RuntimeSetting{}).Error; err != nil {
		logger.Error("Config", "-", "清除旧运行时配置失败: %v", err)
		return fmt.Errorf("清除旧运行时配置失败: %w", err)
	}

	// 插入新配置
	settings := []RuntimeSetting{
		// 超时配置
		{Category: "timeout", Key: "command", Value: strconv.Itoa(defaults.Timeouts.Command)},
		{Category: "timeout", Key: "connection", Value: strconv.Itoa(defaults.Timeouts.Connection)},
		{Category: "timeout", Key: "handshake", Value: strconv.Itoa(defaults.Timeouts.Handshake)},
		{Category: "timeout", Key: "shortCmd", Value: strconv.Itoa(defaults.Timeouts.ShortCmd)},
		{Category: "timeout", Key: "longCmd", Value: strconv.Itoa(defaults.Timeouts.LongCmd)},

		// 限制配置
		{Category: "limit", Key: "maxLogsPerDevice", Value: strconv.Itoa(defaults.Limits.MaxLogsPerDevice)},
		{Category: "limit", Key: "maxLogLength", Value: strconv.Itoa(defaults.Limits.MaxLogLength)},
		{Category: "limit", Key: "logTruncateThreshold", Value: strconv.Itoa(defaults.Limits.LogTruncateThreshold)},
		{Category: "limit", Key: "maxConcurrentDevices", Value: strconv.Itoa(defaults.Limits.MaxConcurrentDevices)},

		// 引擎配置
		{Category: "engine", Key: "workerCount", Value: strconv.Itoa(defaults.Engine.WorkerCount)},
		{Category: "engine", Key: "eventBufferSize", Value: strconv.Itoa(defaults.Engine.EventBufferSize)},

		// 发现配置
		{Category: "discovery", Key: "workerCount", Value: strconv.Itoa(defaults.Discovery.WorkerCount)},
		{Category: "discovery", Key: "perDeviceTimeout", Value: strconv.Itoa(defaults.Discovery.PerDeviceTimeout)},
		{Category: "discovery", Key: "commandTimeout", Value: strconv.Itoa(defaults.Discovery.CommandTimeout)},

		// 拓扑推理配置
		{Category: "topology", Key: "maxInferenceCandidates", Value: strconv.Itoa(defaults.Topology.MaxInferenceCandidates)},
		{Category: "topology", Key: "conflictWindow", Value: fmt.Sprintf("%.1f", defaults.Topology.ConflictWindow)},
		{Category: "topology", Key: "saveCandidates", Value: fmt.Sprintf("%v", defaults.Topology.SaveCandidates)},
		{Category: "topology", Key: "saveDecisionTraces", Value: fmt.Sprintf("%v", defaults.Topology.SaveDecisionTraces)},

		// 缓冲区配置
		{Category: "buffer", Key: "defaultSize", Value: strconv.Itoa(defaults.Buffers.DefaultSize)},
		{Category: "buffer", Key: "smallSize", Value: strconv.Itoa(defaults.Buffers.SmallSize)},
		{Category: "buffer", Key: "largeSize", Value: strconv.Itoa(defaults.Buffers.LargeSize)},

		// 分页配置
		{Category: "pagination", Key: "lineThreshold", Value: strconv.Itoa(defaults.Pagination.LineThreshold)},
		{Category: "pagination", Key: "checkInterval", Value: strconv.Itoa(defaults.Pagination.CheckInterval)},
	}

	for _, s := range settings {
		if err := db.Create(&s).Error; err != nil {
			logger.Error("Config", "-", "创建运行时配置失败 [%s.%s]: %v", s.Category, s.Key, err)
			return fmt.Errorf("创建运行时配置失败 [%s.%s]: %v", s.Category, s.Key, err)
		}
	}

	logger.Info("Config", "-", "运行时配置默认值初始化完成，共 %d 项", len(settings))
	return nil
}

// LoadRuntimeConfig 从数据库加载运行时配置
func LoadRuntimeConfig(db *gorm.DB) (RuntimeConfig, error) {
	config := DefaultRuntimeConfig()

	var settings []RuntimeSetting
	if err := db.Find(&settings).Error; err != nil {
		return config, fmt.Errorf("加载运行时配置失败: %v", err)
	}

	for _, s := range settings {
		if err := applyRuntimeSetting(&config, s); err != nil {
			logger.Warn("Config", "-", "应用运行时配置失败 [%s.%s]: %v", s.Category, s.Key, err)
		}
	}

	return config, nil
}

// applyRuntimeSetting 将单个设置应用到配置对象
func applyRuntimeSetting(cfg *RuntimeConfig, setting RuntimeSetting) error {
	switch setting.Category {
	case "timeout":
		val, err := strconv.Atoi(setting.Value)
		if err != nil {
			return fmt.Errorf("无效的配置值: %s", setting.Value)
		}
		switch setting.Key {
		case "command":
			cfg.Timeouts.Command = val
		case "connection":
			cfg.Timeouts.Connection = val
		case "handshake":
			cfg.Timeouts.Handshake = val
		case "shortCmd":
			cfg.Timeouts.ShortCmd = val
		case "longCmd":
			cfg.Timeouts.LongCmd = val
		default:
			logger.Debug("Config", "-", "忽略未识别的运行时配置项: category=%s, key=%s", setting.Category, setting.Key)
		}
	case "limit":
		val, err := strconv.Atoi(setting.Value)
		if err != nil {
			return fmt.Errorf("无效的配置值: %s", setting.Value)
		}
		switch setting.Key {
		case "maxLogsPerDevice":
			cfg.Limits.MaxLogsPerDevice = val
		case "maxLogLength":
			cfg.Limits.MaxLogLength = val
		case "logTruncateThreshold":
			cfg.Limits.LogTruncateThreshold = val
		case "maxConcurrentDevices":
			cfg.Limits.MaxConcurrentDevices = val
		default:
			logger.Debug("Config", "-", "忽略未识别的运行时配置项: category=%s, key=%s", setting.Category, setting.Key)
		}
	case "engine":
		switch setting.Key {
		case "workerCount":
			val, err := strconv.Atoi(setting.Value)
			if err != nil {
				return fmt.Errorf("无效的配置值: %s", setting.Value)
			}
			cfg.Engine.WorkerCount = val
		case "eventBufferSize":
			val, err := strconv.Atoi(setting.Value)
			if err != nil {
				return fmt.Errorf("无效的配置值: %s", setting.Value)
			}
			cfg.Engine.EventBufferSize = val
		default:
			logger.Debug("Config", "-", "忽略未识别的运行时配置项: category=%s, key=%s", setting.Category, setting.Key)
			return nil
		}
	case "discovery":
		val, err := strconv.Atoi(setting.Value)
		if err != nil {
			return fmt.Errorf("无效的配置值: %s", setting.Value)
		}
		switch setting.Key {
		case "workerCount":
			cfg.Discovery.WorkerCount = val
		case "perDeviceTimeout":
			cfg.Discovery.PerDeviceTimeout = val
		case "commandTimeout":
			cfg.Discovery.CommandTimeout = val
		default:
			logger.Debug("Config", "-", "忽略未识别的运行时配置项: category=%s, key=%s", setting.Category, setting.Key)
		}
	case "topology":
		switch setting.Key {
		case "maxInferenceCandidates":
			val, err := strconv.Atoi(setting.Value)
			if err != nil {
				return fmt.Errorf("无效的配置值: %s", setting.Value)
			}
			cfg.Topology.MaxInferenceCandidates = val
		case "conflictWindow":
			val, err := strconv.ParseFloat(setting.Value, 64)
			if err != nil {
				return fmt.Errorf("无效的配置值: %s", setting.Value)
			}
			cfg.Topology.ConflictWindow = val
		case "saveCandidates":
			val, err := strconv.ParseBool(setting.Value)
			if err != nil {
				return fmt.Errorf("无效的配置值: %s", setting.Value)
			}
			cfg.Topology.SaveCandidates = val
		case "saveDecisionTraces":
			val, err := strconv.ParseBool(setting.Value)
			if err != nil {
				return fmt.Errorf("无效的配置值: %s", setting.Value)
			}
			cfg.Topology.SaveDecisionTraces = val
		default:
			logger.Debug("Config", "-", "忽略未识别的运行时配置项: category=%s, key=%s", setting.Category, setting.Key)
		}
	case "buffer":
		val, err := strconv.Atoi(setting.Value)
		if err != nil {
			return fmt.Errorf("无效的配置值: %s", setting.Value)
		}
		switch setting.Key {
		case "defaultSize":
			cfg.Buffers.DefaultSize = val
		case "smallSize":
			cfg.Buffers.SmallSize = val
		case "largeSize":
			cfg.Buffers.LargeSize = val
		default:
			logger.Debug("Config", "-", "忽略未识别的运行时配置项: category=%s, key=%s", setting.Category, setting.Key)
		}
	case "pagination":
		val, err := strconv.Atoi(setting.Value)
		if err != nil {
			return fmt.Errorf("无效的配置值: %s", setting.Value)
		}
		switch setting.Key {
		case "lineThreshold":
			cfg.Pagination.LineThreshold = val
		case "checkInterval":
			cfg.Pagination.CheckInterval = val
		default:
			logger.Debug("Config", "-", "忽略未识别的运行时配置项: category=%s, key=%s", setting.Category, setting.Key)
		}
	default:
		logger.Debug("Config", "-", "忽略未识别的运行时配置分类: category=%s, key=%s", setting.Category, setting.Key)
	}

	return nil
}

// SaveRuntimeConfig 保存运行时配置到数据库
func SaveRuntimeConfig(db *gorm.DB, config RuntimeConfig) error {
	settings := []RuntimeSetting{
		// 超时配置
		{Category: "timeout", Key: "command", Value: strconv.Itoa(config.Timeouts.Command)},
		{Category: "timeout", Key: "connection", Value: strconv.Itoa(config.Timeouts.Connection)},
		{Category: "timeout", Key: "handshake", Value: strconv.Itoa(config.Timeouts.Handshake)},
		{Category: "timeout", Key: "shortCmd", Value: strconv.Itoa(config.Timeouts.ShortCmd)},
		{Category: "timeout", Key: "longCmd", Value: strconv.Itoa(config.Timeouts.LongCmd)},

		// 限制配置
		{Category: "limit", Key: "maxLogsPerDevice", Value: strconv.Itoa(config.Limits.MaxLogsPerDevice)},
		{Category: "limit", Key: "maxLogLength", Value: strconv.Itoa(config.Limits.MaxLogLength)},
		{Category: "limit", Key: "logTruncateThreshold", Value: strconv.Itoa(config.Limits.LogTruncateThreshold)},
		{Category: "limit", Key: "maxConcurrentDevices", Value: strconv.Itoa(config.Limits.MaxConcurrentDevices)},

		// 引擎配置
		{Category: "engine", Key: "workerCount", Value: strconv.Itoa(config.Engine.WorkerCount)},
		{Category: "engine", Key: "eventBufferSize", Value: strconv.Itoa(config.Engine.EventBufferSize)},

		// 发现配置
		{Category: "discovery", Key: "workerCount", Value: strconv.Itoa(config.Discovery.WorkerCount)},
		{Category: "discovery", Key: "perDeviceTimeout", Value: strconv.Itoa(config.Discovery.PerDeviceTimeout)},
		{Category: "discovery", Key: "commandTimeout", Value: strconv.Itoa(config.Discovery.CommandTimeout)},

		// 拓扑推理配置
		{Category: "topology", Key: "maxInferenceCandidates", Value: strconv.Itoa(config.Topology.MaxInferenceCandidates)},
		{Category: "topology", Key: "conflictWindow", Value: strconv.FormatFloat(config.Topology.ConflictWindow, 'f', -1, 64)},
		{Category: "topology", Key: "saveCandidates", Value: strconv.FormatBool(config.Topology.SaveCandidates)},
		{Category: "topology", Key: "saveDecisionTraces", Value: strconv.FormatBool(config.Topology.SaveDecisionTraces)},

		// 缓冲区配置
		{Category: "buffer", Key: "defaultSize", Value: strconv.Itoa(config.Buffers.DefaultSize)},
		{Category: "buffer", Key: "smallSize", Value: strconv.Itoa(config.Buffers.SmallSize)},
		{Category: "buffer", Key: "largeSize", Value: strconv.Itoa(config.Buffers.LargeSize)},

		// 分页配置
		{Category: "pagination", Key: "lineThreshold", Value: strconv.Itoa(config.Pagination.LineThreshold)},
		{Category: "pagination", Key: "checkInterval", Value: strconv.Itoa(config.Pagination.CheckInterval)},
	}

	// 使用事务批量更新
	err := db.Transaction(func(tx *gorm.DB) error {
		if err := tx.Where("category = ? AND key = ?", "engine", "useNewSessionArchitecture").Delete(&RuntimeSetting{}).Error; err != nil {
			return fmt.Errorf("删除废弃配置失败 [engine.useNewSessionArchitecture]: %v", err)
		}

		for _, s := range settings {
			result := tx.Model(&RuntimeSetting{}).
				Where("category = ? AND key = ?", s.Category, s.Key).
				Update("value", s.Value)

			if result.Error != nil {
				return fmt.Errorf("更新配置失败 [%s.%s]: %v", s.Category, s.Key, result.Error)
			}

			if result.RowsAffected == 0 {
				// 如果不存在则创建
				if err := tx.Create(&s).Error; err != nil {
					return fmt.Errorf("创建配置失败 [%s.%s]: %v", s.Category, s.Key, err)
				}
			}
		}
		return nil
	})
	if err != nil {
		logger.Error("Config", "-", "保存运行时配置事务失败: %v", err)
		return err
	}
	return nil
}

// RuntimeConfigManager 运行时配置管理器（支持热更新）
type RuntimeConfigManager struct {
	db     *gorm.DB
	config RuntimeConfig
	mu     sync.RWMutex
}

var (
	runtimeManager *RuntimeConfigManager
	once           sync.Once
)

// InitRuntimeManager 初始化全局配置管理器
func InitRuntimeManager(db *gorm.DB) error {
	var err error
	once.Do(func() {
		// 初始化表结构
		if err = InitRuntimeSettings(db); err != nil {
			logger.Error("Config", "-", "初始化运行时配置管理器失败: %v", err)
			return
		}

		// 加载配置
		cfg, loadErr := LoadRuntimeConfig(db)
		if loadErr != nil {
			err = loadErr
			logger.Error("Config", "-", "初始化运行时配置管理器失败: %v", err)
			return
		}

		runtimeManager = &RuntimeConfigManager{
			db:     db,
			config: cfg,
		}

		logger.Info("Config", "-", "运行时配置管理器初始化完成")
	})
	return err
}

// GetRuntimeManager 获取配置管理器实例
func GetRuntimeManager() *RuntimeConfigManager {
	if runtimeManager == nil {
		logger.Error("Config", "-", "运行时配置管理器未初始化，即将触发 panic")
		panic("运行时配置管理器未初始化")
	}
	return runtimeManager
}

// GetRuntimeManagerIfInitialized 获取已初始化的配置管理器；未初始化时返回 nil
func GetRuntimeManagerIfInitialized() *RuntimeConfigManager {
	return runtimeManager
}

// ResolveEngineWorkerCount 解析执行链最终使用的工作协程数。
func ResolveEngineWorkerCount() int {
	if manager := GetRuntimeManagerIfInitialized(); manager != nil {
		if runtimeWorkers := manager.GetWorkerCount(); runtimeWorkers > 0 {
			return runtimeWorkers
		}
	}
	return DefaultWorkerCount
}

// ResolveDiscoveryWorkerCount 解析发现任务工作协程数。
func ResolveDiscoveryWorkerCount() int {
	if manager := GetRuntimeManagerIfInitialized(); manager != nil {
		if runtimeWorkers := manager.GetDiscoveryWorkerCount(); runtimeWorkers > 0 {
			return runtimeWorkers
		}
	}
	return DefaultWorkerCount
}

// ResolveDiscoveryPerDeviceTimeout 解析单设备发现超时时间。
func ResolveDiscoveryPerDeviceTimeout() time.Duration {
	if manager := GetRuntimeManagerIfInitialized(); manager != nil {
		if timeout := manager.GetDiscoveryPerDeviceTimeout(); timeout > 0 {
			return timeout
		}
	}
	return DefaultDiscoveryPerDeviceTimeout
}

// ResolveDiscoveryCommandTimeout 解析发现命令超时时间上限。
func ResolveDiscoveryCommandTimeout() time.Duration {
	if manager := GetRuntimeManagerIfInitialized(); manager != nil {
		if timeout := manager.GetDiscoveryCommandTimeout(); timeout > 0 {
			return timeout
		}
	}
	return DefaultCommandTimeout
}

// ResolveTopologyMaxInferenceCandidates 解析拓扑推断候选阈值。
func ResolveTopologyMaxInferenceCandidates() int {
	if manager := GetRuntimeManagerIfInitialized(); manager != nil {
		if value := manager.GetTopologyMaxInferenceCandidates(); value > 0 {
			return value
		}
	}
	return DefaultTopologyMaxInferenceCandidates
}

// ResolveEventBufferSize 解析执行链事件缓冲区大小。
func ResolveEventBufferSize() int {
	if manager := GetRuntimeManagerIfInitialized(); manager != nil {
		if size := manager.GetEventBufferSize(); size > 0 {
			return size
		}
	}
	return EventBufferSize
}

// GetConfig 获取当前配置（只读副本）
func (m *RuntimeConfigManager) GetConfig() RuntimeConfig {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config
}

// UpdateConfig 更新配置（热更新）
func (m *RuntimeConfigManager) UpdateConfig(config RuntimeConfig) error {
	// 保存到数据库
	if err := SaveRuntimeConfig(m.db, config); err != nil {
		return err
	}

	// 更新内存中的配置
	m.mu.Lock()
	m.config = config
	m.mu.Unlock()

	logger.Info("Config", "-", "运行时配置已热更新")
	return nil
}

// GetCommandTimeout 获取命令超时时间（辅助方法）
func (m *RuntimeConfigManager) GetCommandTimeout() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return time.Duration(m.config.Timeouts.Command) * time.Millisecond
}

// GetConnectionTimeout 获取连接超时时间
func (m *RuntimeConfigManager) GetConnectionTimeout() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return time.Duration(m.config.Timeouts.Connection) * time.Millisecond
}

// GetMaxLogsPerDevice 获取每设备最大日志数
func (m *RuntimeConfigManager) GetMaxLogsPerDevice() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Limits.MaxLogsPerDevice
}

// GetMaxLogLength 获取最大日志长度
func (m *RuntimeConfigManager) GetMaxLogLength() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Limits.MaxLogLength
}

// GetWorkerCount 获取工作协程数
func (m *RuntimeConfigManager) GetWorkerCount() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Engine.WorkerCount
}

// GetDiscoveryWorkerCount 获取发现任务工作协程数
func (m *RuntimeConfigManager) GetDiscoveryWorkerCount() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	if m.config.Discovery.WorkerCount > 0 {
		return m.config.Discovery.WorkerCount
	}
	return m.config.Engine.WorkerCount
}

// GetDiscoveryPerDeviceTimeout 获取单设备发现超时时间
func (m *RuntimeConfigManager) GetDiscoveryPerDeviceTimeout() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return time.Duration(m.config.Discovery.PerDeviceTimeout) * time.Millisecond
}

// GetDiscoveryCommandTimeout 获取发现命令超时时间上限
func (m *RuntimeConfigManager) GetDiscoveryCommandTimeout() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return time.Duration(m.config.Discovery.CommandTimeout) * time.Millisecond
}

// GetTopologyMaxInferenceCandidates 获取拓扑推断候选阈值
func (m *RuntimeConfigManager) GetTopologyMaxInferenceCandidates() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Topology.MaxInferenceCandidates
}

// GetTopologyConflictWindow 获取拓扑冲突窗口
func (m *RuntimeConfigManager) GetTopologyConflictWindow() float64 {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Topology.ConflictWindow
}

// GetTopologySaveCandidates 获取是否保存候选
func (m *RuntimeConfigManager) GetTopologySaveCandidates() bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Topology.SaveCandidates
}

// GetTopologySaveDecisionTraces 获取是否保存决策轨迹
func (m *RuntimeConfigManager) GetTopologySaveDecisionTraces() bool {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Topology.SaveDecisionTraces
}

// ResolveTopologyConfig 解析拓扑构建配置
func ResolveTopologyConfig() (maxCandidates int, conflictWindow float64, saveCandidates, saveTraces bool) {
	if manager := GetRuntimeManagerIfInitialized(); manager != nil {
		maxCandidates = manager.GetTopologyMaxInferenceCandidates()
		conflictWindow = manager.GetTopologyConflictWindow()
		saveCandidates = manager.GetTopologySaveCandidates()
		saveTraces = manager.GetTopologySaveDecisionTraces()
		return
	}
	return DefaultTopologyMaxInferenceCandidates, 10.0, true, true
}

// GetEventBufferSize 获取事件缓冲区大小
func (m *RuntimeConfigManager) GetEventBufferSize() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Engine.EventBufferSize
}

// GetBufferSize 获取缓冲区大小
func (m *RuntimeConfigManager) GetBufferSize() int {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return m.config.Buffers.DefaultSize
}

// GetHandshakeTimeout 获取握手超时时间
func (m *RuntimeConfigManager) GetHandshakeTimeout() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return time.Duration(m.config.Timeouts.Handshake) * time.Millisecond
}

// GetShortCommandTimeout 获取短命令超时时间
func (m *RuntimeConfigManager) GetShortCommandTimeout() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return time.Duration(m.config.Timeouts.ShortCmd) * time.Millisecond
}

// GetLongCommandTimeout 获取长命令超时时间
func (m *RuntimeConfigManager) GetLongCommandTimeout() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return time.Duration(m.config.Timeouts.LongCmd) * time.Millisecond
}

// GetPaginationCheckInterval 获取分页检测间隔
func (m *RuntimeConfigManager) GetPaginationCheckInterval() time.Duration {
	m.mu.RLock()
	defer m.mu.RUnlock()
	return time.Duration(m.config.Pagination.CheckInterval) * time.Millisecond
}
