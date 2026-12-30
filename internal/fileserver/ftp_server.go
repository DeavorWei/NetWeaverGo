package fileserver

import (
	"crypto/rand"
	"crypto/subtle"
	"crypto/tls"
	"encoding/hex"
	"fmt"
	"net"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	ftpserverlib "github.com/fclairamb/ftpserverlib"
	"github.com/spf13/afero"
)

// FTPServer FTP 服务器实现
type FTPServer struct {
	mu          sync.RWMutex
	config      *models.FileServerConfig
	server      *ftpserverlib.FtpServer
	driver      *ftpDriver
	running     bool
	bindHost    string
	manager     *ServerManager
	connections sync.Map // 存储活动连接
}

// ftpDriver FTP 服务器驱动
type ftpDriver struct {
	config      *models.FileServerConfig
	bindHost    string
	manager     *ServerManager
	connections *sync.Map // 引用 FTPServer 的连接表
	fs          afero.Fs
}

// ftpClientDriver 客户端驱动
type ftpClientDriver struct {
	driver   *ftpDriver
	clientIP string
}

// NewFTPServer 创建 FTP 服务器实例
func NewFTPServer(manager *ServerManager) *FTPServer {
	logger.Debug("FileServer:FTP", "-", "创建 FTP 服务器实例")
	return &FTPServer{
		manager: manager,
	}
}

// Start 启动 FTP 服务器
func (s *FTPServer) Start(config *models.FileServerConfig) error {
	s.mu.Lock()

	logger.Debug("FileServer:FTP", "-", "Start 方法被调用")

	if s.running {
		s.mu.Unlock()
		logger.Warn("FileServer:FTP", "-", "FTP 服务器已在运行中")
		return fmt.Errorf("FTP 服务器已在运行中")
	}

	// 验证配置
	logger.Verbose("FileServer:FTP", "-", "开始验证配置: Port=%d, HomeDir=%s, Username=%s",
		config.Port, config.HomeDir, config.Username)
	if err := s.validateConfig(config); err != nil {
		s.mu.Unlock()
		logger.Error("FileServer:FTP", "-", "配置验证失败: %v", err)
		return err
	}
	logger.Verbose("FileServer:FTP", "-", "配置验证通过")

	s.config = config
	bindHost := resolveBindHost(config.BindHost, s.bindHost)

	// 创建驱动
	logger.Verbose("FileServer:FTP", "-", "正在创建 FTP 驱动...")
	s.driver = &ftpDriver{
		config:      config,
		bindHost:    bindHost,
		manager:     s.manager,
		connections: &s.connections,
		fs:          afero.NewOsFs(),
	}

	// 创建 FTP 服务器
	logger.Verbose("FileServer:FTP", "-", "正在初始化 FTP 服务器库...")
	srv := ftpserverlib.NewFtpServer(s.driver)
	s.server = srv

	// 启动服务器（使用 safeGo 包装）
	logger.Debug("FileServer:FTP", "-", "正在启动 FTP 服务器，监听 %s:%d...", bindHost, config.Port)

	s.running = true
	port := config.Port
	s.mu.Unlock()

	safeGo(ProtocolFTP, "FTP-ListenAndServe", func() {
		logger.Debug("FileServer:FTP", "-", "FTP 服务器 goroutine 已启动，开始监听...")
		if err := srv.ListenAndServe(); err != nil {
			s.mu.Lock()
			if s.server == srv {
				s.running = false
			}
			s.mu.Unlock()
			s.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolFTP,
				Action:   ActionError,
				Message:  fmt.Sprintf("FTP 服务器运行错误: %v", err),
			})
		}
		logger.Debug("FileServer:FTP", "-", "FTP 服务器 goroutine 已退出")
	})

	// 释放 s.mu 后再探测端口，避免阻塞 IsRunning/Stop 并杜绝与错误回调的锁竞争
	probeAddr := resolveProbeAddr(bindHost, port)
	if err := waitForPort(probeAddr, 2*time.Second); err != nil {
		_ = srv.Stop()
		s.mu.Lock()
		if s.server == srv {
			s.running = false
			s.server = nil
		}
		s.mu.Unlock()
		logger.Error("FileServer:FTP", "-", "FTP 服务器启动超时: %v", err)
		return fmt.Errorf("FTP 服务器启动超时: %v", err)
	}

	s.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolFTP,
		Action:   ActionConnect,
		Message:  formatServerStartedMessage("FTP", ProtocolFTP, bindHost, port),
	})

	return nil
}

// Stop 停止 FTP 服务器
func (s *FTPServer) Stop() error {
	s.mu.Lock()

	logger.Debug("FileServer:FTP", "-", "Stop 方法被调用")

	if !s.running || s.server == nil {
		s.mu.Unlock()
		logger.Verbose("FileServer:FTP", "-", "FTP 服务器未运行，无需停止")
		return nil
	}

	srv := s.server
	s.running = false
	s.server = nil
	s.mu.Unlock()

	logger.Verbose("FileServer:FTP", "-", "正在关闭 FTP 服务器...")

	// 释放 s.mu 后带超时关闭服务器，避免与 ListenAndServe 错误回调争锁或因僵死连接无限阻塞（L-12）
	stopDone := make(chan error, 1)
	go func() {
		stopDone <- srv.Stop()
	}()
	timer := time.NewTimer(defaultServerStopWaitTimeout)
	defer timer.Stop()
	select {
	case err := <-stopDone:
		if err != nil {
			logger.Error("FileServer:FTP", "-", "停止 FTP 服务器失败: %v", err)
			return fmt.Errorf("停止 FTP 服务器失败: %v", err)
		}
	case <-timer.C:
		logger.Warn("FileServer:FTP", "-", "停止 FTP 服务器超时 (%v)，强制返回", defaultServerStopWaitTimeout)
	}

	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolFTP,
		Action:   ActionDisconnect,
		Message:  "FTP 服务器已停止",
	})

	return nil
}

// IsRunning 检查服务器是否运行中
func (s *FTPServer) IsRunning() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.running
}

// DisconnectAll 断开所有客户端连接
// 由于 ftpserverlib 不支持单独断开连接，通过重启服务器实现
func (s *FTPServer) DisconnectAll() error {
	s.mu.Lock()

	logger.Debug("FileServer:FTP", "-", "DisconnectAll 方法被调用")

	if s.server == nil || !s.running {
		s.mu.Unlock()
		logger.Verbose("FileServer:FTP", "-", "FTP 服务器未运行，无需断开连接")
		return nil
	}

	// 统计当前连接数
	connCount := 0
	s.connections.Range(func(key, value interface{}) bool {
		connCount++
		return true
	})

	logger.Info("FileServer:FTP", "-", "正在断开所有 FTP 连接 (共 %d 个)...", connCount)

	oldSrv := s.server
	cfg := s.config
	s.mu.Unlock()

	// 释放 s.mu 后带超时停止当前服务器（会断开所有连接），避免僵死连接导致无限阻塞（L-12）
	stopDone := make(chan error, 1)
	go func() {
		stopDone <- oldSrv.Stop()
	}()
	stopTimer := time.NewTimer(defaultServerStopWaitTimeout)
	defer stopTimer.Stop()
	select {
	case err := <-stopDone:
		if err != nil {
			logger.Error("FileServer:FTP", "-", "停止 FTP 服务器失败: %v", err)
			return fmt.Errorf("断开连接失败: %v", err)
		}
	case <-stopTimer.C:
		logger.Warn("FileServer:FTP", "-", "断开 FTP 连接停止旧实例超时 (%v)，继续清理并重启", defaultServerStopWaitTimeout)
	}

	// 清理连接记录
	s.connections.Range(func(key, value interface{}) bool {
		s.connections.Delete(key)
		return true
	})

	s.mu.Lock()
	// 防止 Stop() 在 DisconnectAll 释放锁期间已将服务关闭
	if s.server != oldSrv {
		s.mu.Unlock()
		return nil
	}
	// 重新创建并启动服务器
	bindHost := resolveBindHost(cfg.BindHost, s.bindHost)
	s.driver = &ftpDriver{
		config:      cfg,
		bindHost:    bindHost,
		manager:     s.manager,
		connections: &s.connections,
		fs:          afero.NewOsFs(),
	}
	srv := ftpserverlib.NewFtpServer(s.driver)
	s.server = srv
	s.running = true
	port := cfg.Port
	s.mu.Unlock()

	safeGo(ProtocolFTP, "FTP-ListenAndServe-Restart", func() {
		logger.Debug("FileServer:FTP", "-", "FTP 服务器重启 goroutine 已启动...")
		if err := srv.ListenAndServe(); err != nil {
			s.mu.Lock()
			if s.server == srv {
				s.running = false
			}
			s.mu.Unlock()
			s.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolFTP,
				Action:   ActionError,
				Message:  fmt.Sprintf("FTP 服务器重启失败: %v", err),
			})
		}
		logger.Debug("FileServer:FTP", "-", "FTP 服务器重启 goroutine 已退出")
	})

	// 释放 s.mu 后等待重启完成
	probeAddr := resolveProbeAddr(bindHost, port)
	if err := waitForPort(probeAddr, 2*time.Second); err != nil {
		_ = srv.Stop()
		s.mu.Lock()
		if s.server == srv {
			s.running = false
			s.server = nil
		}
		s.mu.Unlock()
		logger.Error("FileServer:FTP", "-", "FTP 服务器重启超时: %v", err)
		return fmt.Errorf("服务器重启超时: %v", err)
	}

	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolFTP,
		Action:   ActionDisconnect,
		Message:  fmt.Sprintf("已断开所有 FTP 连接 (共 %d 个) 并重启服务器", connCount),
	})

	return nil
}

// GetProtocol 获取协议类型
func (s *FTPServer) GetProtocol() Protocol {
	return ProtocolFTP
}

// validateConfig 验证配置
func (s *FTPServer) validateConfig(config *models.FileServerConfig) error {
	logger.Verbose("FileServer:FTP", "-", "验证端口号: %d", config.Port)
	if config.Port <= 0 || config.Port > 65535 {
		logger.Error("FileServer:FTP", "-", "无效的端口号: %d", config.Port)
		return fmt.Errorf("无效的端口号: %d", config.Port)
	}

	logger.Verbose("FileServer:FTP", "-", "验证根目录: %s", config.HomeDir)
	if config.HomeDir == "" {
		logger.Error("FileServer:FTP", "-", "根目录不能为空")
		return fmt.Errorf("根目录不能为空")
	}

	// 检查目录是否存在，不存在则创建
	logger.Verbose("FileServer:FTP", "-", "检查/创建根目录: %s", config.HomeDir)
	if err := os.MkdirAll(config.HomeDir, 0755); err != nil {
		logger.Error("FileServer:FTP", "-", "无法创建根目录 %s: %v", config.HomeDir, err)
		return fmt.Errorf("无法创建根目录: %v", err)
	}

	if strings.TrimSpace(config.Username) == "" || config.Password == "" {
		logger.Error("FileServer:FTP", "-", "FTP 用户名和密码不能为空")
		return fmt.Errorf("FTP 启动前必须配置非空用户名与密码")
	}

	logger.Verbose("FileServer:FTP", "-", "配置验证通过")
	return nil
}

// ==================== ftpDriver 实现 (MainDriver) ====================

// GetSettings 获取服务器设置
func (d *ftpDriver) GetSettings() (*ftpserverlib.Settings, error) {
	logger.Verbose("FileServer:FTP", "-", "GetSettings 被调用，端口: %d", d.config.Port)
	return &ftpserverlib.Settings{
		ListenAddr: net.JoinHostPort(d.bindHost, strconv.Itoa(d.config.Port)),
		PassiveTransferPortRange: &ftpserverlib.PortRange{
			Start: 50000,
			End:   51000,
		},
		// 明确设置不要求TLS，允许客户端使用普通FTP连接
		// ClearOrEncrypted 表示服务器接受明文连接，不强制TLS
		TLSRequired: ftpserverlib.ClearOrEncrypted,
	}, nil
}

// ClientConnected 客户端连接时调用
func (d *ftpDriver) ClientConnected(cc ftpserverlib.ClientContext) (string, error) {
	clientIP := cc.RemoteAddr().String()
	sessionID := generateSessionID()

	logger.Verbose("FileServer:FTP", clientIP, "客户端连接 (Session: %s)", sessionID)

	// 记录连接到连接表
	if d.connections != nil {
		d.connections.Store(clientIP, cc)
	}

	d.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolFTP,
		ClientIP: clientIP,
		Action:   ActionConnect,
		Message:  fmt.Sprintf("客户端已连接 (Session: %s)", sessionID),
	})

	return fmt.Sprintf("Welcome to NetWeaverGo FTP Server"), nil
}

// ClientDisconnected 客户端断开连接时调用
func (d *ftpDriver) ClientDisconnected(cc ftpserverlib.ClientContext) {
	clientIP := cc.RemoteAddr().String()

	logger.Verbose("FileServer:FTP", clientIP, "客户端断开连接")

	// 从连接表中移除
	if d.connections != nil {
		d.connections.Delete(clientIP)
	}

	d.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolFTP,
		ClientIP: clientIP,
		Action:   ActionDisconnect,
		Message:  "客户端已断开连接",
	})
}

// AuthUser 用户认证
func (d *ftpDriver) AuthUser(cc ftpserverlib.ClientContext, user, pass string) (ftpserverlib.ClientDriver, error) {
	clientIP := cc.RemoteAddr().String()

	logger.Debug("FileServer:FTP", clientIP, "认证请求: user=%s", user)

	// 使用恒定时间比较验证用户名和密码，防止时序攻击
	userMatch := subtle.ConstantTimeCompare([]byte(user), []byte(d.config.Username)) == 1
	passMatch := subtle.ConstantTimeCompare([]byte(pass), []byte(d.config.Password)) == 1
	if !userMatch || !passMatch {
		d.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("认证失败: 用户名或密码错误 (user: %s)", user),
		})
		return nil, fmt.Errorf("认证失败")
	}

	d.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolFTP,
		ClientIP: clientIP,
		Action:   ActionConnect,
		Message:  fmt.Sprintf("用户 %s 认证成功", user),
	})

	return &ftpClientDriver{
		driver:   d,
		clientIP: clientIP,
	}, nil
}

// GetTLSConfig 获取 TLS 配置
func (d *ftpDriver) GetTLSConfig() (*tls.Config, error) {
	logger.Debug("FileServer:FTP", "-", "客户端请求TLS连接，但服务器未配置TLS支持，将降级为普通FTP")
	// 返回错误告知ftpserverlib库TLS不可用
	// 库会向客户端发送"Cannot get a TLS config: ..."响应
	// 客户端收到后会降级到普通FTP模式继续连接
	return nil, fmt.Errorf("TLS未配置，服务器不支持加密连接")
}

// ==================== ftpClientDriver 实现 (ClientDriver) ====================

// ftpClientDriver 需要实现 afero.Fs 接口，所有路径操作均经由 resolveSafePath 校验符号链接/目录联接边界。

func (c *ftpClientDriver) resolvePath(name string) (string, error) {
	safePath, err := resolveSafePath(c.driver.config.HomeDir, name)
	if err != nil {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拦截非法路径访问: %v", err),
			File:     name,
		})
		return "", err
	}
	return safePath, nil
}

func (c *ftpClientDriver) resolveNonRootPath(name string) (string, error) {
	safePath, err := c.resolvePath(name)
	if err != nil {
		return "", err
	}
	rootPath, err := resolveCanonicalRoot(c.driver.config.HomeDir)
	if err != nil {
		return "", err
	}
	if isSamePath(rootPath, safePath) {
		logger.Warn("FileServer:FTP", c.clientIP, "拒绝修改或删除根目录: %s", name)
		return "", fmt.Errorf("禁止删除或重命名根目录")
	}
	return safePath, nil
}

// Create 创建文件
func (c *ftpClientDriver) Create(name string) (afero.File, error) {
	logger.Verbose("FileServer:FTP", c.clientIP, "Create: %s", name)

	// 检查上传权限
	if !c.driver.config.AllowPut {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝创建文件 %s: 权限不足", name),
			File:     name,
		})
		return nil, fmt.Errorf("权限不足: 不允许上传文件")
	}

	safePath, err := c.resolvePath(name)
	if err != nil {
		return nil, err
	}

	f, err := c.driver.fs.Create(safePath)
	if err != nil {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("创建文件失败 %s: %v", name, err),
			File:     name,
		})
		return nil, err
	}

	logger.Debug("FileServer:FTP", c.clientIP, "开始上传文件: %s", name)
	return newCountingAferoFile(f, c.driver.manager, c.clientIP, name, ActionUpload), nil
}

// Mkdir 创建目录
func (c *ftpClientDriver) Mkdir(name string, perm os.FileMode) error {
	logger.Verbose("FileServer:FTP", c.clientIP, "Mkdir: %s, perm: %v", name, perm)

	if !c.driver.config.AllowPut {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝创建目录 %s: 权限不足", name),
			File:     name,
		})
		return fmt.Errorf("权限不足: 不允许创建目录")
	}

	safePath, err := c.resolvePath(name)
	if err != nil {
		return err
	}

	if err := c.driver.fs.Mkdir(safePath, perm); err != nil {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("创建目录失败 %s: %v", name, err),
			File:     name,
		})
		return err
	}

	c.driver.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolFTP,
		ClientIP: c.clientIP,
		Action:   ActionUpload,
		Message:  "创建目录",
		File:     name,
	})
	return nil
}

// MkdirAll 递归创建目录
func (c *ftpClientDriver) MkdirAll(path string, perm os.FileMode) error {
	logger.Verbose("FileServer:FTP", c.clientIP, "MkdirAll: %s, perm: %v", path, perm)

	if !c.driver.config.AllowPut {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝递归创建目录 %s: 权限不足", path),
			File:     path,
		})
		return fmt.Errorf("权限不足: 不允许创建目录")
	}

	safePath, err := c.resolvePath(path)
	if err != nil {
		return err
	}

	if err := c.driver.fs.MkdirAll(safePath, perm); err != nil {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("递归创建目录失败 %s: %v", path, err),
			File:     path,
		})
		return err
	}

	c.driver.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolFTP,
		ClientIP: c.clientIP,
		Action:   ActionUpload,
		Message:  "递归创建目录",
		File:     path,
	})
	return nil
}

// Open 打开文件
func (c *ftpClientDriver) Open(name string) (afero.File, error) {
	logger.Verbose("FileServer:FTP", c.clientIP, "Open: %s", name)

	// 检查下载权限
	if !c.driver.config.AllowGet {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝打开文件 %s: 权限不足", name),
			File:     name,
		})
		return nil, fmt.Errorf("权限不足: 不允许下载文件")
	}

	safePath, err := c.resolvePath(name)
	if err != nil {
		return nil, err
	}

	f, err := c.driver.fs.Open(safePath)
	if err != nil {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("打开文件失败 %s: %v", name, err),
			File:     name,
		})
		return nil, err
	}

	logger.Debug("FileServer:FTP", c.clientIP, "开始下载文件: %s", name)
	return newCountingAferoFile(f, c.driver.manager, c.clientIP, name, ActionDownload), nil
}

// OpenFile 打开文件（带标志）
func (c *ftpClientDriver) OpenFile(name string, flag int, perm os.FileMode) (afero.File, error) {
	logger.Verbose("FileServer:FTP", c.clientIP, "OpenFile: %s, flag: %d, perm: %v", name, flag, perm)

	accessMode := flag & (os.O_RDONLY | os.O_WRONLY | os.O_RDWR)
	needRead := accessMode == os.O_RDONLY || accessMode == os.O_RDWR
	needWrite := accessMode == os.O_WRONLY || accessMode == os.O_RDWR || flag&(os.O_CREATE|os.O_TRUNC|os.O_APPEND) != 0

	if needRead && !c.driver.config.AllowGet {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝读取文件 %s: 权限不足", name),
			File:     name,
		})
		return nil, fmt.Errorf("权限不足: 不允许下载文件")
	}

	if needWrite {
		if !c.driver.config.AllowPut {
			c.driver.manager.emitLog(LogEvent{
				Level:    LogLevelWarn,
				Protocol: ProtocolFTP,
				ClientIP: c.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("拒绝写入文件 %s: 权限不足", name),
				File:     name,
			})
			return nil, fmt.Errorf("权限不足: 不允许上传文件")
		}
	}

	safePath, err := c.resolvePath(name)
	if err != nil {
		return nil, err
	}

	f, err := c.driver.fs.OpenFile(safePath, flag, perm)
	if err != nil {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("打开文件失败 %s: %v", name, err),
			File:     name,
		})
		return nil, err
	}

	action := ActionDownload
	if needWrite {
		action = ActionUpload
	}
	logger.Debug("FileServer:FTP", c.clientIP, "打开文件(%s): %s", action, name)
	return newCountingAferoFile(f, c.driver.manager, c.clientIP, name, action), nil
}

// Remove 删除文件
func (c *ftpClientDriver) Remove(name string) error {
	logger.Verbose("FileServer:FTP", c.clientIP, "Remove: %s", name)

	// 检查删除权限
	if !c.driver.config.AllowDel {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝删除文件 %s: 权限不足", name),
			File:     name,
		})
		return fmt.Errorf("权限不足: 不允许删除文件")
	}

	safePath, err := c.resolveNonRootPath(name)
	if err != nil {
		return err
	}

	if err := c.driver.fs.Remove(safePath); err != nil {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("删除文件失败 %s: %v", name, err),
			File:     name,
		})
		return err
	}

	c.driver.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolFTP,
		ClientIP: c.clientIP,
		Action:   ActionDelete,
		Message:  "删除文件",
		File:     name,
	})
	return nil
}

// RemoveAll 递归删除
func (c *ftpClientDriver) RemoveAll(path string) error {
	logger.Verbose("FileServer:FTP", c.clientIP, "RemoveAll: %s", path)

	// 检查删除权限
	if !c.driver.config.AllowDel {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝删除目录 %s: 权限不足", path),
			File:     path,
		})
		return fmt.Errorf("权限不足: 不允许删除文件")
	}

	safePath, err := c.resolveNonRootPath(path)
	if err != nil {
		return err
	}

	if err := c.driver.fs.RemoveAll(safePath); err != nil {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("递归删除失败 %s: %v", path, err),
			File:     path,
		})
		return err
	}

	c.driver.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolFTP,
		ClientIP: c.clientIP,
		Action:   ActionDelete,
		Message:  "递归删除",
		File:     path,
	})
	return nil
}

// Rename 重命名
func (c *ftpClientDriver) Rename(oldname, newname string) error {
	logger.Verbose("FileServer:FTP", c.clientIP, "Rename: %s -> %s", oldname, newname)

	// 检查重命名权限
	if !c.driver.config.AllowRename {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝重命名文件 %s: 权限不足", oldname),
			File:     oldname,
		})
		return fmt.Errorf("权限不足: 不允许重命名文件")
	}

	oldSafe, err := c.resolveNonRootPath(oldname)
	if err != nil {
		return err
	}
	newSafe, err := c.resolveNonRootPath(newname)
	if err != nil {
		return err
	}

	if err := c.driver.fs.Rename(oldSafe, newSafe); err != nil {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("重命名失败 %s -> %s: %v", oldname, newname, err),
			File:     oldname,
		})
		return err
	}

	c.driver.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolFTP,
		ClientIP: c.clientIP,
		Action:   ActionUpload,
		Message:  "重命名",
		File:     fmt.Sprintf("%s -> %s", oldname, newname),
	})
	return nil
}

// Stat 获取文件信息
func (c *ftpClientDriver) Stat(name string) (os.FileInfo, error) {
	logger.Verbose("FileServer:FTP", c.clientIP, "Stat: %s", name)
	safePath, err := c.resolvePath(name)
	if err != nil {
		return nil, err
	}
	info, err := c.driver.fs.Stat(safePath)
	if err != nil {
		if !os.IsNotExist(err) {
			logger.Error("FileServer:FTP", c.clientIP, "Stat 失败 %s: %v", name, err)
		}
		return nil, err
	}
	return info, nil
}

// Name 返回文件系统名称
func (c *ftpClientDriver) Name() string {
	return "NetWeaverGo FTP"
}

// Chmod 修改权限
func (c *ftpClientDriver) Chmod(name string, mode os.FileMode) error {
	logger.Verbose("FileServer:FTP", c.clientIP, "Chmod: %s, mode: %v", name, mode)
	if !c.driver.config.AllowPut {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝修改文件权限 %s: 权限不足", name),
			File:     name,
		})
		return fmt.Errorf("权限不足: 不允许修改文件权限")
	}
	safePath, err := c.resolvePath(name)
	if err != nil {
		return err
	}
	if err := c.driver.fs.Chmod(safePath, mode); err != nil {
		logger.Error("FileServer:FTP", c.clientIP, "Chmod 失败 %s: %v", name, err)
		return err
	}
	return nil
}

// Chown 修改所有者
func (c *ftpClientDriver) Chown(name string, uid, gid int) error {
	logger.Verbose("FileServer:FTP", c.clientIP, "Chown: %s, uid: %d, gid: %d", name, uid, gid)
	if !c.driver.config.AllowPut {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝修改文件所有者 %s: 权限不足", name),
			File:     name,
		})
		return fmt.Errorf("权限不足: 不允许修改文件所有者")
	}
	safePath, err := c.resolvePath(name)
	if err != nil {
		return err
	}
	if err := c.driver.fs.Chown(safePath, uid, gid); err != nil {
		logger.Error("FileServer:FTP", c.clientIP, "Chown 失败 %s: %v", name, err)
		return err
	}
	return nil
}

// Chtimes 修改时间
func (c *ftpClientDriver) Chtimes(name string, atime, mtime time.Time) error {
	logger.Verbose("FileServer:FTP", c.clientIP, "Chtimes: %s", name)
	if !c.driver.config.AllowPut {
		c.driver.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolFTP,
			ClientIP: c.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝修改文件时间 %s: 权限不足", name),
			File:     name,
		})
		return fmt.Errorf("权限不足: 不允许修改文件时间")
	}
	safePath, err := c.resolvePath(name)
	if err != nil {
		return err
	}
	if err := c.driver.fs.Chtimes(safePath, atime, mtime); err != nil {
		logger.Error("FileServer:FTP", c.clientIP, "Chtimes 失败 %s: %v", name, err)
		return err
	}
	return nil
}

// ==================== 文件传输统计包装 ====================

type countingAferoFile struct {
	afero.File
	manager   *ServerManager
	clientIP  string
	name      string
	action    Action
	startTime time.Time
	bytes     atomic.Int64
	closed    atomic.Bool
}

func newCountingAferoFile(f afero.File, manager *ServerManager, clientIP, name string, action Action) afero.File {
	return &countingAferoFile{
		File:      f,
		manager:   manager,
		clientIP:  clientIP,
		name:      name,
		action:    action,
		startTime: time.Now(),
	}
}

func (f *countingAferoFile) Read(p []byte) (int, error) {
	n, err := f.File.Read(p)
	if n > 0 {
		f.bytes.Add(int64(n))
	}
	return n, err
}

func (f *countingAferoFile) Write(p []byte) (int, error) {
	n, err := f.File.Write(p)
	if n > 0 {
		f.bytes.Add(int64(n))
	}
	return n, err
}

func (f *countingAferoFile) Close() error {
	err := f.File.Close()
	if f.closed.CompareAndSwap(false, true) {
		elapsed := time.Since(f.startTime).Round(time.Millisecond)
		bytes := f.bytes.Load()
		if err != nil {
			f.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolFTP,
				ClientIP: f.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("传输关闭失败 %s (bytes=%d elapsed=%v): %v", f.name, bytes, elapsed, err),
				File:     f.name,
			})
		} else {
			level := LogLevelSuccess
			label := "下载完成"
			if f.action == ActionUpload {
				label = "上传完成"
			}
			f.manager.emitLog(LogEvent{
				Level:    level,
				Protocol: ProtocolFTP,
				ClientIP: f.clientIP,
				Action:   f.action,
				Message:  fmt.Sprintf("%s: %s (bytes=%d elapsed=%v)", label, f.name, bytes, elapsed),
				File:     f.name,
			})
		}
	}
	return err
}

// ==================== 文件传输处理 ====================

// GetFile 获取文件（下载）- 通过 Open 实现
// PutFile 上传文件 - 通过 Create/OpenFile 实现

// generateSessionID 生成会话ID
func generateSessionID() string {
	b := make([]byte, 4)
	if _, err := rand.Read(b); err != nil {
		logger.Warn("FileServer:FTP", "-", "生成随机会话 ID 失败，降级使用时间戳: %v", err)
		return fmt.Sprintf("%08x", time.Now().UnixNano()&0xffffffff)
	}
	return hex.EncodeToString(b)
}

// waitForPort 等待指定端口可连接（用于确认服务器已就绪）
func waitForPort(addr string, timeout time.Duration) error {
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		conn, err := net.DialTimeout("tcp", addr, 200*time.Millisecond)
		if err == nil {
			conn.Close()
			return nil
		}
		time.Sleep(50 * time.Millisecond)
	}
	return fmt.Errorf("端口 %s 在 %v 内未就绪", addr, timeout)
}
