package ui

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync"

	"github.com/NetWeaverGo/core/internal/config"
	deskEvents "github.com/NetWeaverGo/core/internal/desktop/events"
	"github.com/NetWeaverGo/core/internal/eventport"
	"github.com/NetWeaverGo/core/internal/fileserver"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/wailsapp/wails/v3/pkg/application"
	"gorm.io/gorm"
)

// FileServerService 文件服务器管理服务
type FileServerService struct {
	wailsApp    *application.App
	publisherMu sync.Mutex
	publisher   *deskEvents.BatchPublisher
	manager     *fileserver.ServerManager
	db          *gorm.DB
	startingMu  sync.Mutex
	starting    map[string]bool
}

// NewFileServerService 创建文件服务器服务实例
func NewFileServerService(db *gorm.DB) *FileServerService {
	logger.Debug("FileServerService", "-", "创建文件服务器服务实例")
	return &FileServerService{
		manager:  fileserver.NewServerManager(),
		db:       db,
		starting: make(map[string]bool),
	}
}

// ServiceStartup Wails 服务启动生命周期钩子
func (s *FileServerService) ServiceStartup(ctx context.Context, options application.ServiceOptions) error {
	logger.Debug("FileServerService", "-", "ServiceStartup 被调用")
	s.wailsApp = application.Get()
	pub := deskEvents.NewBatchPublisher(func(topic string, payload any) {
		if s.wailsApp != nil && s.wailsApp.Event != nil {
			s.wailsApp.Event.Emit(topic, payload)
		}
	})
	s.publisherMu.Lock()
	s.publisher = pub
	s.publisherMu.Unlock()

	s.manager.SetLogPublisher(eventport.FuncPublisher(func(_ string, payload any) {
		logEvent, ok := payload.(fileserver.LogEvent)
		if !ok {
			return
		}
		s.publisherMu.Lock()
		p := s.publisher
		s.publisherMu.Unlock()
		if p != nil {
			p.PublishFileServerLog(logEvent)
		}
	}))
	s.normalizePersistedBindHosts()
	logger.Info("FileServerService", "-", "文件服务器服务已启动")
	return nil
}

// normalizePersistedBindHosts 将历史持久化配置中的非 0.0.0.0 监听地址（如 127.0.0.1 或空串）统一迁移为 0.0.0.0。
func (s *FileServerService) normalizePersistedBindHosts() {
	if s.db == nil {
		return
	}
	res := s.db.Model(&models.FileServerConfig{}).
		Where("bind_host IS NULL OR TRIM(bind_host) != ?", fileserver.DefaultBindHost).
		Update("bind_host", fileserver.DefaultBindHost)
	if res.Error != nil {
		logger.Warn("FileServerService", "-", "迁移文件服务器历史监听地址失败: %v", res.Error)
		return
	}
	if res.RowsAffected > 0 {
		logger.Info("FileServerService", "-", "已将 %d 条历史文件服务器配置的监听地址迁移为 %s", res.RowsAffected, fileserver.DefaultBindHost)
	}
}

// ServiceShutdown 先停止所有运行中的文件服务器，再在锁保护下关闭批量发布器，确保退出前刷出积压日志。
func (s *FileServerService) ServiceShutdown() error {
	stopErr := s.StopAll()

	s.manager.SetLogPublisher(nil)

	s.publisherMu.Lock()
	pub := s.publisher
	s.publisher = nil
	s.publisherMu.Unlock()

	if pub != nil {
		pub.Close()
	}
	return stopErr
}

// GetServerConfig 获取指定协议的服务器配置
func (s *FileServerService) GetServerConfig(protocol string) (*models.FileServerConfig, error) {
	logger.Debug("FileServerService", "-", "GetServerConfig 被调用: protocol=%s", protocol)

	var cfg models.FileServerConfig
	result := s.db.Where("protocol = ?", protocol).First(&cfg)
	if result.Error != nil {
		if result.Error == gorm.ErrRecordNotFound {
			logger.Verbose("FileServerService", "-", "未找到 %s 配置，返回默认配置", protocol)
			defaultCfg := s.getDefaultConfig(protocol)
			logger.Verbose("FileServerService", "-", "默认配置: Port=%d, HomeDir=%s, Username=%s", defaultCfg.Port, defaultCfg.HomeDir, defaultCfg.Username)
			return defaultCfg, nil
		}
		logger.Error("FileServerService", "-", "查询 %s 配置失败: %v", protocol, result.Error)
		return nil, result.Error
	}

	if strings.TrimSpace(cfg.BindHost) != fileserver.DefaultBindHost {
		oldHost := cfg.BindHost
		cfg.BindHost = fileserver.DefaultBindHost
		if err := s.db.Model(&cfg).Update("bind_host", cfg.BindHost).Error; err != nil {
			logger.Warn("FileServerService", "-", "自动更新 %s 监听地址 (%q -> %s) 失败: %v", protocol, oldHost, cfg.BindHost, err)
		} else {
			logger.Info("FileServerService", "-", "已将 %s 监听地址从 %q 自动更新为 %s", protocol, oldHost, cfg.BindHost)
		}
	}

	logger.Verbose("FileServerService", "-", "找到 %s 配置: BindHost=%s, Port=%d, HomeDir=%s", protocol, cfg.BindHost, cfg.Port, cfg.HomeDir)
	return &cfg, nil
}

// SaveServerConfig 保存服务器配置
func (s *FileServerService) SaveServerConfig(cfg models.FileServerConfig) error {
	cfg.BindHost = fileserver.DefaultBindHost
	logger.Debug("FileServerService", "-", "SaveServerConfig 被调用: protocol=%s, bindHost=%s, port=%d, homeDir=%s", cfg.Protocol, cfg.BindHost, cfg.Port, cfg.HomeDir)

	// 验证协议类型
	if !isValidProtocol(cfg.Protocol) {
		logger.Warn("FileServerService", "-", "保存配置失败：无效的协议类型 %s", cfg.Protocol)
		return fmt.Errorf("无效的协议类型: %s", cfg.Protocol)
	}

	// 检查是否已存在配置
	var existing models.FileServerConfig
	result := s.db.Where("protocol = ?", cfg.Protocol).First(&existing)

	if result.Error == gorm.ErrRecordNotFound {
		logger.Verbose("FileServerService", "-", "创建新配置: %s", cfg.Protocol)
		result = s.db.Create(&cfg)
		if result.Error != nil {
			logger.Error("FileServerService", "-", "创建配置失败: %v", result.Error)
			return result.Error
		}
		logger.Info("FileServerService", "-", "配置已创建: %s", cfg.Protocol)
	} else if result.Error != nil {
		logger.Error("FileServerService", "-", "查询现有 %s 配置失败: %v", cfg.Protocol, result.Error)
		return result.Error
	} else {
		logger.Verbose("FileServerService", "-", "更新现有配置: %s (ID=%d)", cfg.Protocol, existing.ID)
		cfg.ID = existing.ID
		result = s.db.Save(&cfg)
		if result.Error != nil {
			logger.Error("FileServerService", "-", "更新配置失败: %v", result.Error)
			return result.Error
		}
		logger.Info("FileServerService", "-", "配置已更新: %s", cfg.Protocol)
	}

	return nil
}

// ToggleServer 启动/停止服务器
func (s *FileServerService) ToggleServer(protocol string, start bool) error {
	logger.Debug("FileServerService", "-", "ToggleServer 被调用: protocol=%s, start=%v", protocol, start)

	// 验证协议类型
	if !isValidProtocol(protocol) {
		logger.Warn("FileServerService", "-", "启停服务器失败：无效的协议类型 %s", protocol)
		return fmt.Errorf("无效的协议类型: %s", protocol)
	}

	// 防重入保护：启动操作时检查是否正在启动中
	if start {
		s.startingMu.Lock()
		if s.starting[protocol] {
			s.startingMu.Unlock()
			logger.Warn("FileServerService", "-", "%s 服务器正在启动中，忽略重复请求", protocol)
			return fmt.Errorf("%s 服务器正在启动中，请稍候", protocol)
		}
		s.starting[protocol] = true
		s.startingMu.Unlock()

		defer func() {
			s.startingMu.Lock()
			delete(s.starting, protocol)
			s.startingMu.Unlock()
		}()
	}

	// 获取配置
	logger.Verbose("FileServerService", "-", "正在获取 %s 配置...", protocol)
	cfg, err := s.GetServerConfig(protocol)
	if err != nil {
		logger.Error("FileServerService", "-", "获取 %s 配置失败: %v", protocol, err)
		return fmt.Errorf("获取配置失败: %v", err)
	}

	// 执行操作
	if start {
		logger.Info("FileServerService", "-", "正在启动 %s 服务器...", protocol)
		err = s.manager.StartServer(fileserver.Protocol(protocol), cfg)
		if err != nil {
			logger.Error("FileServerService", "-", "启动 %s 服务器失败: %v", protocol, err)
			return err
		}
		logger.Info("FileServerService", "-", "%s 服务器已成功启动", protocol)
	} else {
		logger.Info("FileServerService", "-", "正在停止 %s 服务器...", protocol)
		err = s.manager.StopServer(fileserver.Protocol(protocol))
		if err != nil {
			logger.Error("FileServerService", "-", "停止 %s 服务器失败: %v", protocol, err)
			return err
		}
		logger.Info("FileServerService", "-", "%s 服务器已成功停止", protocol)
	}

	return nil
}

// GetServerStatus 获取服务器运行状态
func (s *FileServerService) GetServerStatus(protocol string) (bool, error) {
	logger.Debug("FileServerService", "-", "GetServerStatus 被调用: protocol=%s", protocol)

	if !isValidProtocol(protocol) {
		logger.Warn("FileServerService", "-", "获取服务器状态失败：无效的协议类型 %s", protocol)
		return false, fmt.Errorf("无效的协议类型: %s", protocol)
	}

	running := s.manager.IsRunning(fileserver.Protocol(protocol))
	logger.Verbose("FileServerService", "-", "%s 服务器运行状态: %v", protocol, running)
	return running, nil
}

// DisconnectAll 断开所有客户端连接
func (s *FileServerService) DisconnectAll(protocol string) error {
	logger.Debug("FileServerService", "-", "DisconnectAll 被调用: protocol=%s", protocol)

	if !isValidProtocol(protocol) {
		logger.Warn("FileServerService", "-", "断开客户端连接失败：无效的协议类型 %s", protocol)
		return fmt.Errorf("无效的协议类型: %s", protocol)
	}

	logger.Info("FileServerService", "-", "正在断开 %s 所有客户端连接...", protocol)
	err := s.manager.DisconnectAll(fileserver.Protocol(protocol))
	if err != nil {
		logger.Error("FileServerService", "-", "断开 %s 连接失败: %v", protocol, err)
		return err
	}
	logger.Info("FileServerService", "-", "%s 所有客户端连接已断开", protocol)
	return nil
}

// GetAllServerStatus 获取所有服务器状态
func (s *FileServerService) GetAllServerStatus() (map[string]bool, error) {
	logger.Debug("FileServerService", "-", "GetAllServerStatus 被调用")

	status := make(map[string]bool)
	protocols := []string{"sftp", "ftp", "tftp", "http"}

	for _, p := range protocols {
		running := s.manager.IsRunning(fileserver.Protocol(p))
		status[p] = running
		logger.Verbose("FileServerService", "-", "%s 服务器状态: %v", p, running)
	}

	logger.Debug("FileServerService", "-", "所有服务器状态: sftp=%v, ftp=%v, tftp=%v, http=%v", status["sftp"], status["ftp"], status["tftp"], status["http"])
	return status, nil
}

// defaultFileServerHomeDir 返回隔离的默认文件服务器根目录并确保目录存在，绝不直接暴露含数据库的 StorageRoot。
func defaultFileServerHomeDir() string {
	pm := config.GetPathManager()
	defaultHome := filepath.Join(pm.GetStorageRoot(), "fileserver_root")
	if err := os.MkdirAll(defaultHome, 0755); err != nil {
		logger.Warn("FileServerService", "-", "创建默认文件服务器根目录失败 (%s): %v", defaultHome, err)
	}
	return defaultHome
}

// getDefaultConfig 获取默认配置
func (s *FileServerService) getDefaultConfig(protocol string) *models.FileServerConfig {
	logger.Debug("FileServerService", "-", "getDefaultConfig 被调用: protocol=%s", protocol)

	defaultHome := defaultFileServerHomeDir()
	logger.Verbose("FileServerService", "-", "默认根目录: %s", defaultHome)

	switch protocol {
	case "sftp":
		logger.Verbose("FileServerService", "-", "返回 SFTP 默认配置: Port=2222")
		return &models.FileServerConfig{
			Protocol:    "sftp",
			BindHost:    "0.0.0.0",
			Port:        2222,
			HomeDir:     defaultHome,
			Username:    "huawei",
			Password:    "Huawei@5tgb",
			AllowGet:    true,
			AllowPut:    false,
			AllowDel:    false,
			AllowRename: false,
		}
	case "ftp":
		logger.Verbose("FileServerService", "-", "返回 FTP 默认配置: Port=2121")
		return &models.FileServerConfig{
			Protocol:    "ftp",
			BindHost:    "0.0.0.0",
			Port:        2121,
			HomeDir:     defaultHome,
			Username:    "huawei",
			Password:    "Huawei@5tgb",
			AllowGet:    true,
			AllowPut:    false,
			AllowDel:    false,
			AllowRename: false,
		}
	case "tftp":
		logger.Verbose("FileServerService", "-", "返回 TFTP 默认配置: Port=6969")
		return &models.FileServerConfig{
			Protocol: "tftp",
			BindHost: "0.0.0.0",
			Port:     6969,
			HomeDir:  defaultHome,
			AllowGet: true,
			AllowPut: false,
		}
	case "http":
		logger.Verbose("FileServerService", "-", "返回 HTTP 默认配置: Port=8080")
		return &models.FileServerConfig{
			Protocol:    "http",
			BindHost:    "0.0.0.0",
			Port:        8080,
			HomeDir:     defaultHome,
			Username:    "huawei",
			Password:    "Huawei@5tgb",
			AllowGet:    true,
			AllowPut:    false,
			AllowDel:    false,
			AllowRename: false,
		}
	default:
		logger.Warn("FileServerService", "-", "未知协议类型 %s，返回通用默认配置", protocol)
		return &models.FileServerConfig{
			Protocol: protocol,
			BindHost: "0.0.0.0",
			Port:     2121,
			HomeDir:  defaultHome,
			Username: "huawei",
			Password: "Huawei@5tgb",
			AllowGet: true,
		}
	}
}

// isValidProtocol 验证协议类型
func isValidProtocol(protocol string) bool {
	switch protocol {
	case "sftp", "ftp", "tftp", "http":
		return true
	default:
		return false
	}
}

// GetExecutableDir 获取程序可执行文件所在目录
// 用于前端确定默认文件服务器根目录位置
func (s *FileServerService) GetExecutableDir() (string, error) {
	logger.Debug("FileServerService", "-", "GetExecutableDir 被调用")

	exePath, err := os.Executable()
	if err != nil {
		logger.Error("FileServerService", "-", "获取可执行文件路径失败: %v", err)
		return "", fmt.Errorf("获取程序路径失败: %w", err)
	}

	exeDir := filepath.Dir(exePath)
	logger.Verbose("FileServerService", "-", "程序可执行目录: %s", exeDir)
	return exeDir, nil
}

// GetDefaultHomeDir 获取文件服务器默认根目录（独立 fileserver_root 子目录）
func (s *FileServerService) GetDefaultHomeDir() (string, error) {
	logger.Debug("FileServerService", "-", "GetDefaultHomeDir 被调用")
	defaultHome := defaultFileServerHomeDir()
	logger.Verbose("FileServerService", "-", "返回独立默认根目录: %s", defaultHome)
	return defaultHome, nil
}

// GetLocalAddresses 获取本机所有可连接的 IPv4 网络地址列表
func (s *FileServerService) GetLocalAddresses() ([]fileserver.LocalNetworkAddress, error) {
	logger.Debug("FileServerService", "-", "GetLocalAddresses 被调用")
	addrs := fileserver.ListLocalIPv4Addresses()
	logger.Verbose("FileServerService", "-", "GetLocalAddresses 返回 %d 个地址", len(addrs))
	return addrs, nil
}

// StopAll 停止所有服务器（应用退出时调用）
func (s *FileServerService) StopAll() error {
	logger.Info("FileServerService", "-", "正在停止所有文件服务器...")
	if err := s.manager.StopAll(); err != nil {
		logger.Error("FileServerService", "-", "停止所有文件服务器失败: %v", err)
		return err
	}
	return nil
}
