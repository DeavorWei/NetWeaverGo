// Package fileserver 提供内置的轻量级文件服务器功能
// 支持 SFTP、FTP、TFTP、HTTP 四种协议
package fileserver

import (
	"context"
	"errors"
	"fmt"
	"runtime/debug"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/eventport"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

// Protocol 协议类型
type Protocol string

const (
	ProtocolSFTP Protocol = "sftp"
	ProtocolFTP  Protocol = "ftp"
	ProtocolTFTP Protocol = "tftp"
	ProtocolHTTP Protocol = "http"
)

// Action 操作类型
type Action string

const (
	ActionConnect    Action = "CONNECT"
	ActionDisconnect Action = "DISCONNECT"
	ActionUpload     Action = "UPLOAD"
	ActionDownload   Action = "DOWNLOAD"
	ActionDelete     Action = "DELETE"
	ActionError      Action = "ERROR"
	ActionBrowse     Action = "BROWSE" // HTTP 目录浏览专用
)

// LogLevel 日志级别
type LogLevel string

const (
	LogLevelInfo    LogLevel = "info"
	LogLevelWarn    LogLevel = "warn"
	LogLevelError   LogLevel = "error"
	LogLevelSuccess LogLevel = "success"
)

// FileServer 文件服务器接口
type FileServer interface {
	// Start 启动服务器
	Start(config *models.FileServerConfig) error
	// Stop 停止服务器
	Stop() error
	// IsRunning 检查服务器是否运行中
	IsRunning() bool
	// DisconnectAll 断开所有客户端连接
	DisconnectAll() error
	// GetProtocol 获取协议类型
	GetProtocol() Protocol
}

// LogEvent 日志事件
type LogEvent struct {
	Timestamp int64    `json:"timestamp"`
	Level     LogLevel `json:"level"`
	Protocol  Protocol `json:"protocol"`
	ClientIP  string   `json:"clientIp"`
	Action    Action   `json:"action"`
	Message   string   `json:"message"`
	File      string   `json:"file,omitempty"`
}

var defaultServerStopWaitTimeout = 5 * time.Second

// waitGroupWithTimeout 带超时等待 WaitGroup，避免半开或卡死连接导致停服永久挂起（L-12）。
func waitGroupWithTimeout(wg *sync.WaitGroup, timeout time.Duration) bool {
	if wg == nil {
		return true
	}
	if timeout <= 0 {
		timeout = defaultServerStopWaitTimeout
	}
	done := make(chan struct{})
	go func() {
		wg.Wait()
		close(done)
	}()
	timer := time.NewTimer(timeout)
	defer timer.Stop()
	select {
	case <-done:
		return true
	case <-timer.C:
		return false
	}
}

// ServerManager 服务器管理器
type ServerManager struct {
	mu           sync.RWMutex
	servers      map[Protocol]FileServer
	configs      map[Protocol]*models.FileServerConfig
	protocolMu   map[Protocol]*sync.Mutex
	logPublisher eventport.Publisher
	eventMu      sync.Mutex
}

// NewServerManager 创建服务器管理器
func NewServerManager() *ServerManager {
	logger.Debug("FileServer", "-", "创建服务器管理器")
	m := &ServerManager{
		servers: make(map[Protocol]FileServer),
		configs: make(map[Protocol]*models.FileServerConfig),
		protocolMu: map[Protocol]*sync.Mutex{
			ProtocolSFTP: {},
			ProtocolFTP:  {},
			ProtocolTFTP: {},
			ProtocolHTTP: {},
		},
	}
	// 设置全局管理器引用，用于panic恢复时发送事件
	SetGlobalManager(m)
	return m
}

func (m *ServerManager) getProtocolLock(protocol Protocol) *sync.Mutex {
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.protocolMu == nil {
		m.protocolMu = make(map[Protocol]*sync.Mutex)
	}
	lock, ok := m.protocolMu[protocol]
	if !ok {
		lock = &sync.Mutex{}
		m.protocolMu[protocol] = lock
	}
	return lock
}

// SetLogPublisher 设置日志事件发布端口，nil 表示仅写入日志文件。
func (m *ServerManager) SetLogPublisher(p eventport.Publisher) {
	m.eventMu.Lock()
	defer m.eventMu.Unlock()
	m.logPublisher = p
}

// emitLog 发送日志事件到前端，同时写入日志文件
func (m *ServerManager) emitLog(event LogEvent) {
	// 确保时间戳已设置
	if event.Timestamp == 0 {
		event.Timestamp = time.Now().UnixMilli()
	}

	// 统一归一化日志模块名：FileServer:<UPPER_PROTOCOL>
	module := "FileServer"
	if event.Protocol != "" {
		module = "FileServer:" + strings.ToUpper(string(event.Protocol))
	}

	if m != nil {
		m.eventMu.Lock()
		defer m.eventMu.Unlock()
	}

	// 同步写入日志文件（作为用户可见事件的单一落盘通道）
	switch event.Level {
	case LogLevelError:
		logger.Error(module, event.ClientIP, "%s", event.Message)
	case LogLevelWarn:
		logger.Warn(module, event.ClientIP, "%s", event.Message)
	case LogLevelSuccess, LogLevelInfo:
		logger.Info(module, event.ClientIP, "%s", event.Message)
	default:
		logger.Info(module, event.ClientIP, "%s", event.Message)
	}

	// 通过端口发布事件，由调用方决定传输方式。
	if m != nil && m.logPublisher != nil {
		m.logPublisher.Publish("fileserver:log", event)
	}
}

// safeGo 安全的 goroutine 启动函数，包含 panic 恢复机制
func safeGo(protocol Protocol, name string, fn func()) {
	go func() {
		defer func() {
			if r := recover(); r != nil {
				module := "FileServer"
				if protocol != "" {
					module = "FileServer:" + strings.ToUpper(string(protocol))
				}
				stack := string(debug.Stack())

				// 尝试通知前端发生错误，防止程序静默崩溃
				if manager := getGlobalManager(); manager != nil {
					manager.emitLog(LogEvent{
						Level:    LogLevelError,
						Protocol: protocol,
						Action:   ActionError,
						Message:  fmt.Sprintf("[%s] 内部错误: %v", name, r),
					})
					logger.Error(module, "-", "[%s] Panic 堆栈:\n%s", name, stack)
				} else {
					logger.Error(module, "-", "[%s] Goroutine 发生 panic: %v\n%s", name, r, stack)
				}
			}
		}()
		fn()
	}()
}

// globalManager 全局服务器管理器引用，用于panic恢复时发送事件
// 使用 atomic.Pointer 保护并发访问安全
var globalManager atomic.Pointer[ServerManager]

// getGlobalManager 获取全局管理器
func getGlobalManager() *ServerManager {
	return globalManager.Load()
}

// SetGlobalManager 设置全局管理器
func SetGlobalManager(m *ServerManager) {
	globalManager.Store(m)
}

// StartServer 启动指定协议的服务器
// L-12 修复：使用按协议粒度互斥锁，避免将耗时 Start（密钥生成/端口探测）放在全局 m.mu 内阻塞其他协议与查询。
func (m *ServerManager) StartServer(protocol Protocol, config *models.FileServerConfig) error {
	protoLock := m.getProtocolLock(protocol)
	protoLock.Lock()
	defer protoLock.Unlock()

	logger.Debug("FileServer", "-", "StartServer 被调用: protocol=%s, port=%d, homeDir=%s", protocol, config.Port, config.HomeDir)

	m.mu.RLock()
	existing, exists := m.servers[protocol]
	m.mu.RUnlock()
	if exists && existing.IsRunning() {
		logger.Warn("FileServer", "-", "%s 服务器已在运行中，跳过启动", protocol)
		return fmt.Errorf("%s 服务器已在运行中", protocol)
	}

	// 创建新的服务器实例
	logger.Verbose("FileServer", "-", "正在创建 %s 服务器实例...", protocol)
	server, err := m.createServer(protocol)
	if err != nil {
		return err
	}

	// 在全局锁外启动服务器（启停事件由各协议服务器统一通过 emitLog 上报一次）
	logger.Verbose("FileServer", "-", "正在启动 %s 服务器 (端口: %d, 根目录: %s)...", protocol, config.Port, config.HomeDir)
	if err := server.Start(config); err != nil {
		logger.Debug("FileServer", "-", "启动 %s 服务器失败: %v", protocol, err)
		return err
	}

	m.mu.Lock()
	m.servers[protocol] = server
	m.configs[protocol] = config
	m.mu.Unlock()

	return nil
}

// StopServer 停止指定协议的服务器
// L-12 修复：在锁外执行 server.Stop()，彻底消除停服耗时或半开连接卡住全局 m.mu 导致的 UI 永久冻结。
func (m *ServerManager) StopServer(protocol Protocol) error {
	protoLock := m.getProtocolLock(protocol)
	protoLock.Lock()
	defer protoLock.Unlock()

	logger.Debug("FileServer", "-", "StopServer 被调用: protocol=%s", protocol)

	m.mu.RLock()
	server, exists := m.servers[protocol]
	m.mu.RUnlock()
	if !exists || !server.IsRunning() {
		logger.Warn("FileServer", "-", "%s 服务器未运行，无法停止", protocol)
		return fmt.Errorf("%s 服务器未运行", protocol)
	}

	logger.Verbose("FileServer", "-", "正在停止 %s 服务器...", protocol)
	if err := server.Stop(); err != nil {
		logger.Debug("FileServer", "-", "停止 %s 服务器失败: %v", protocol, err)
		return err
	}

	return nil
}

// IsRunning 检查指定协议的服务器是否运行中
func (m *ServerManager) IsRunning(protocol Protocol) bool {
	m.mu.RLock()
	server, exists := m.servers[protocol]
	m.mu.RUnlock()

	if !exists {
		return false
	}
	return server.IsRunning()
}

// DisconnectAll 断开指定协议服务器的所有客户端连接（锁外执行避免阻塞全局读锁）
func (m *ServerManager) DisconnectAll(protocol Protocol) error {
	m.mu.RLock()
	server, exists := m.servers[protocol]
	m.mu.RUnlock()

	logger.Debug("FileServer", "-", "DisconnectAll 被调用: protocol=%s", protocol)

	if !exists {
		logger.Warn("FileServer", "-", "%s 服务器未运行，无法断开连接", protocol)
		return fmt.Errorf("%s 服务器未运行", protocol)
	}

	return server.DisconnectAll()
}

// StopAll 停止所有运行中的服务器
// L-12 修复：不在全局 m.mu 下执行 Stop()；各协议独立在对应 protocolMu 内读取并停止，
// 严格遵循 protocolMu -> m.mu 锁序，既防止与并发 StartServer/StopServer 竞态产生僵尸服务，
// 又确保单个协议 Stop 耗时或超时时绝不锁死全局 m.mu 与其他协议操作。
func (m *ServerManager) StopAll() error {
	protoSet := map[Protocol]struct{}{
		ProtocolSFTP: {},
		ProtocolFTP:  {},
		ProtocolTFTP: {},
		ProtocolHTTP: {},
	}
	m.mu.RLock()
	for protocol := range m.servers {
		protoSet[protocol] = struct{}{}
	}
	for protocol := range m.protocolMu {
		protoSet[protocol] = struct{}{}
	}
	m.mu.RUnlock()

	logger.Info("FileServer", "-", "正在停止所有文件服务器 (检查 %d 个协议)", len(protoSet))
	startTime := time.Now()

	var (
		wg      sync.WaitGroup
		errMu   sync.Mutex
		errs    []error
		stopped atomic.Int32
	)
	for protocol := range protoSet {
		wg.Add(1)
		go func(proto Protocol) {
			defer wg.Done()
			protoLock := m.getProtocolLock(proto)
			protoLock.Lock()
			defer protoLock.Unlock()

			m.mu.RLock()
			server := m.servers[proto]
			m.mu.RUnlock()
			if server == nil || !server.IsRunning() {
				return
			}

			logger.Verbose("FileServer", "-", "正在停止 %s 服务器...", proto)
			if err := server.Stop(); err != nil {
				errMu.Lock()
				errs = append(errs, fmt.Errorf("停止 %s 服务器失败: %w", proto, err))
				errMu.Unlock()
				return
			}
			stopped.Add(1)
		}(protocol)
	}
	wg.Wait()
	logger.Info("FileServer", "-", "停止所有文件服务器完成: stopped=%d errors=%d elapsed=%v",
		stopped.Load(), len(errs), time.Since(startTime).Round(time.Millisecond))
	return errors.Join(errs...)
}

// createServer 创建指定协议的服务器实例
func (m *ServerManager) createServer(protocol Protocol) (FileServer, error) {
	logger.Debug("FileServer", "-", "createServer: 正在创建 %s 服务器实例", protocol)
	switch protocol {
	case ProtocolSFTP:
		return NewSFTPServer(m), nil
	case ProtocolFTP:
		return NewFTPServer(m), nil
	case ProtocolTFTP:
		return NewTFTPServer(m), nil
	case ProtocolHTTP:
		return NewWebServer(m), nil
	default:
		logger.Error("FileServer", "-", "不支持的协议类型: %s", protocol)
		return nil, fmt.Errorf("不支持的协议: %s", protocol)
	}
}

// GetConfig 获取指定协议的配置
func (m *ServerManager) GetConfig(protocol Protocol) *models.FileServerConfig {
	m.mu.RLock()
	defer m.mu.RUnlock()
	config := m.configs[protocol]
	if logger.IsVerboseEnabled() {
		if config == nil {
			logger.Verbose("FileServer", "-", "GetConfig: protocol=%s config=<nil>", protocol)
		} else {
			logger.Verbose("FileServer", "-", "GetConfig: protocol=%s bindHost=%s port=%d homeDir=%s username=%s allowGet=%v allowPut=%v allowDel=%v allowRename=%v hasPassword=%v",
				protocol, config.BindHost, config.Port, config.HomeDir, config.Username,
				config.AllowGet, config.AllowPut, config.AllowDel, config.AllowRename, config.Password != "")
		}
	}
	return config
}

// Shutdown 优雅关闭所有服务器
func (m *ServerManager) Shutdown(ctx context.Context) error {
	logger.Info("FileServer", "-", "正在优雅关闭所有文件服务器...")

	done := make(chan error, 1)
	go func() {
		done <- m.StopAll()
	}()

	select {
	case err := <-done:
		if err != nil {
			logger.Error("FileServer", "-", "优雅关闭文件服务器时出错: %v", err)
		} else {
			logger.Info("FileServer", "-", "所有文件服务器已优雅关闭")
		}
		return err
	case <-ctx.Done():
		logger.Warn("FileServer", "-", "关闭文件服务器超时，StopAll goroutine 仍在后台运行")
		return fmt.Errorf("关闭服务器超时")
	}
}
