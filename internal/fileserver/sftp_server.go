package fileserver

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/subtle"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/NetWeaverGo/core/internal/config"
	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
	"github.com/pkg/sftp"
	"golang.org/x/crypto/ssh"
)

// SFTPServer SFTP 服务器实现
type SFTPServer struct {
	mu          sync.RWMutex
	config      *models.FileServerConfig
	sshListener net.Listener
	sshConfig   *ssh.ServerConfig
	running     bool
	bindHost    string
	manager     *ServerManager
	connections sync.Map
	connWg      sync.WaitGroup
}

// NewSFTPServer 创建 SFTP 服务器实例
func NewSFTPServer(manager *ServerManager) *SFTPServer {
	logger.Debug("FileServer:SFTP", "-", "创建 SFTP 服务器实例")
	return &SFTPServer{
		manager: manager,
	}
}

// Start 启动 SFTP 服务器
func (s *SFTPServer) Start(config *models.FileServerConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	logger.Debug("FileServer:SFTP", "-", "Start 方法被调用")

	if s.running {
		logger.Warn("FileServer:SFTP", "-", "SFTP 服务器已在运行中")
		return fmt.Errorf("SFTP 服务器已在运行中")
	}

	logger.Verbose("FileServer:SFTP", "-", "开始验证配置: Port=%d, HomeDir=%s, Username=%s",
		config.Port, config.HomeDir, config.Username)
	if err := s.validateConfig(config); err != nil {
		logger.Error("FileServer:SFTP", "-", "配置验证失败: %v", err)
		return err
	}
	logger.Verbose("FileServer:SFTP", "-", "配置验证通过")

	s.config = config

	logger.Verbose("FileServer:SFTP", "-", "正在生成 SSH 主机密钥...")
	hostKey, err := s.generateHostKey()
	if err != nil {
		logger.Error("FileServer:SFTP", "-", "生成主机密钥失败: %v", err)
		return fmt.Errorf("生成主机密钥失败: %v", err)
	}
	logger.Verbose("FileServer:SFTP", "-", "SSH 主机密钥生成成功")

	s.sshConfig = &ssh.ServerConfig{
		PasswordCallback: s.passwordCallback,
	}
	s.sshConfig.AddHostKey(hostKey)

	bindHost := resolveBindHost(config.BindHost, s.bindHost)
	addr := net.JoinHostPort(bindHost, strconv.Itoa(config.Port))
	logger.Verbose("FileServer:SFTP", "-", "正在监听 TCP 端口: %s", addr)
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		logger.Error("FileServer:SFTP", "-", "监听端口 %d 失败: %v", config.Port, err)
		return fmt.Errorf("SFTP 服务器启动失败: %v", err)
	}

	s.sshListener = listener
	s.running = true

	// 使用 safeGo 启动连接接受循环
	safeGo(ProtocolSFTP, "SFTP-acceptConnections", func() {
		s.acceptConnections(listener)
	})

	s.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolSFTP,
		Action:   ActionConnect,
		Message:  formatServerStartedMessage("SFTP", ProtocolSFTP, bindHost, config.Port),
	})

	return nil
}

// Stop 停止 SFTP 服务器
func (s *SFTPServer) Stop() error {
	s.mu.Lock()
	logger.Debug("FileServer:SFTP", "-", "Stop 方法被调用")

	if !s.running {
		s.mu.Unlock()
		logger.Verbose("FileServer:SFTP", "-", "SFTP 服务器未运行，无需停止")
		return nil
	}

	s.running = false
	listener := s.sshListener
	s.sshListener = nil
	s.mu.Unlock()

	if listener != nil {
		logger.Verbose("FileServer:SFTP", "-", "正在关闭 SSH 监听器...")
		_ = listener.Close()
	}

	logger.Verbose("FileServer:SFTP", "-", "正在关闭所有客户端连接...")
	s.connections.Range(func(key, value interface{}) bool {
		if conn, ok := value.(net.Conn); ok {
			_ = conn.Close()
		}
		return true
	})

	logger.Verbose("FileServer:SFTP", "-", "等待所有连接处理完成...")
	if !waitGroupWithTimeout(&s.connWg, defaultServerStopWaitTimeout) {
		logger.Warn("FileServer:SFTP", "-", "等待 SFTP 连接退出超时 (%v)，强制返回", defaultServerStopWaitTimeout)
	}

	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolSFTP,
		Action:   ActionDisconnect,
		Message:  "SFTP 服务器已停止",
	})

	return nil
}

// IsRunning 检查服务器是否运行中
func (s *SFTPServer) IsRunning() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.running
}

// DisconnectAll 断开所有客户端连接
func (s *SFTPServer) DisconnectAll() error {
	logger.Debug("FileServer:SFTP", "-", "DisconnectAll 方法被调用")

	s.connections.Range(func(key, value interface{}) bool {
		if conn, ok := value.(net.Conn); ok {
			logger.Verbose("FileServer:SFTP", "-", "关闭连接: %v", key)
			conn.Close()
		}
		s.connections.Delete(key)
		return true
	})

	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolSFTP,
		Action:   ActionDisconnect,
		Message:  "所有 SFTP 连接已断开",
	})

	return nil
}

// GetProtocol 获取协议类型
func (s *SFTPServer) GetProtocol() Protocol {
	return ProtocolSFTP
}

// acceptConnections 接受客户端连接
func (s *SFTPServer) acceptConnections(listener net.Listener) {
	logger.Debug("FileServer:SFTP", "-", "连接接受循环已启动")

	for {
		s.mu.RLock()
		running := s.running
		s.mu.RUnlock()

		if !running {
			logger.Debug("FileServer:SFTP", "-", "服务器已停止，退出连接接受循环")
			return
		}

		conn, err := listener.Accept()
		if err != nil {
			s.mu.RLock()
			running := s.running
			s.mu.RUnlock()
			if !running {
				logger.Debug("FileServer:SFTP", "-", "服务器已停止，退出连接接受循环")
				return
			}
			s.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolSFTP,
				Action:   ActionError,
				Message:  fmt.Sprintf("接受连接失败: %v", err),
			})
			continue
		}

		s.mu.RLock()
		if !s.running {
			s.mu.RUnlock()
			_ = conn.Close()
			logger.Debug("FileServer:SFTP", "-", "服务器已停止，拒绝新连接")
			return
		}
		// L-12 修复：在释放 s.mu 前同步完成 connWg.Add 与连接登记，消除 Stop() 漏关新连接的竞态窗口
		s.connWg.Add(1)
		s.connections.Store(conn, conn)
		s.mu.RUnlock()

		clientIP := conn.RemoteAddr().String()
		logger.Verbose("FileServer:SFTP", clientIP, "接受新 TCP 连接")

		safeGo(ProtocolSFTP, fmt.Sprintf("SFTP-handleConnection-%s", clientIP), func() {
			s.handleConnection(conn)
		})
	}
}

// handleConnection 处理单个 SSH 连接
func (s *SFTPServer) handleConnection(conn net.Conn) {
	defer s.connWg.Done()
	defer s.connections.Delete(conn)
	defer conn.Close()

	clientIP := conn.RemoteAddr().String()

	s.mu.RLock()
	running := s.running
	sshCfg := s.sshConfig
	s.mu.RUnlock()
	if !running || sshCfg == nil {
		return
	}

	logger.Verbose("FileServer:SFTP", clientIP, "开始处理 SSH 连接")

	sshConn, chans, reqs, err := ssh.NewServerConn(conn, sshCfg)
	if err != nil {
		s.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolSFTP,
			ClientIP: clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("SSH 握手失败: %v", err),
		})
		return
	}
	defer sshConn.Close()

	username := sshConn.User()
	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolSFTP,
		ClientIP: clientIP,
		Action:   ActionConnect,
		Message:  fmt.Sprintf("用户 %s 已连接", username),
	})

	go ssh.DiscardRequests(reqs)

	logger.Verbose("FileServer:SFTP", clientIP, "开始处理 SSH 通道")

	for newChannel := range chans {
		channelType := newChannel.ChannelType()
		logger.Verbose("FileServer:SFTP", clientIP, "收到通道请求: %s", channelType)

		if channelType != "session" {
			logger.Warn("FileServer:SFTP", clientIP, "拒绝未知通道类型: %s", channelType)
			newChannel.Reject(ssh.UnknownChannelType, "未知的通道类型")
			continue
		}

		channel, requests, err := newChannel.Accept()
		if err != nil {
			s.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolSFTP,
				ClientIP: clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("无法接受通道: %v", err),
			})
			continue
		}

		logger.Verbose("FileServer:SFTP", clientIP, "会话通道已建立")
		safeGo(ProtocolSFTP, fmt.Sprintf("SFTP-handleSession-%s", clientIP), func() {
			s.handleSession(channel, requests, clientIP, username)
		})
	}

	logger.Verbose("FileServer:SFTP", clientIP, "SSH 连接处理完成")
}

// handleSession 处理 SFTP 会话
func (s *SFTPServer) handleSession(channel ssh.Channel, requests <-chan *ssh.Request, clientIP, username string) {
	defer channel.Close()

	logger.Verbose("FileServer:SFTP", clientIP, "开始处理 SFTP 会话 (user=%s)", username)

	for req := range requests {
		logger.Verbose("FileServer:SFTP", clientIP, "收到会话请求: type=%s, wantReply=%v", req.Type, req.WantReply)

		switch req.Type {
		case "subsystem":
			payload := struct{ Subsystem string }{}
			if err := ssh.Unmarshal(req.Payload, &payload); err != nil {
				logger.Warn("FileServer:SFTP", clientIP, "解析 subsystem 请求失败: %v", err)
				if req.WantReply {
					req.Reply(false, nil)
				}
				continue
			}

			logger.Verbose("FileServer:SFTP", clientIP, "subsystem 请求: %s", payload.Subsystem)

			if payload.Subsystem == "sftp" {
				if req.WantReply {
					req.Reply(true, nil)
				}

				s.mu.RLock()
				cfg := s.config
				s.mu.RUnlock()
				homeDir := cfg.HomeDir

				logger.Debug("FileServer:SFTP", clientIP, "启动 SFTP 服务器: user=%s homeDir=%s", username, homeDir)

				handler := &sftpHandler{
					homeDir:  homeDir,
					clientIP: clientIP,
					username: username,
					manager:  s.manager,
					config:   cfg,
				}

				handlers := sftp.Handlers{
					FileGet:  handler,
					FilePut:  handler,
					FileCmd:  handler,
					FileList: handler,
				}

				server := sftp.NewRequestServer(channel, handlers)
				sessionStart := time.Now()

				logger.Debug("FileServer:SFTP", clientIP, "SFTP 会话已开始 (user=%s)", username)

				if err := server.Serve(); err != nil && err != io.EOF {
					s.manager.emitLog(LogEvent{
						Level:    LogLevelError,
						Protocol: ProtocolSFTP,
						ClientIP: clientIP,
						Action:   ActionError,
						Message:  fmt.Sprintf("SFTP 会话错误 (user=%s): %v", username, err),
					})
				}

				elapsed := time.Since(sessionStart).Round(time.Millisecond)
				s.manager.emitLog(LogEvent{
					Level:    LogLevelInfo,
					Protocol: ProtocolSFTP,
					ClientIP: clientIP,
					Action:   ActionDisconnect,
					Message:  fmt.Sprintf("SFTP 会话已结束 (user=%s, elapsed=%v)", username, elapsed),
				})
				return
			}

			logger.Warn("FileServer:SFTP", clientIP, "未知的 subsystem: %s", payload.Subsystem)
			if req.WantReply {
				req.Reply(false, nil)
			}
		default:
			logger.Verbose("FileServer:SFTP", clientIP, "忽略请求类型: %s", req.Type)
			if req.WantReply {
				req.Reply(false, nil)
			}
		}
	}
}

// passwordCallback SSH 密码认证回调
func (s *SFTPServer) passwordCallback(conn ssh.ConnMetadata, password []byte) (*ssh.Permissions, error) {
	s.mu.RLock()
	config := s.config
	s.mu.RUnlock()

	clientIP := conn.RemoteAddr().String()
	user := conn.User()

	logger.Debug("FileServer:SFTP", clientIP, "认证请求: user=%s", user)

	// 使用恒定时间比较防止时序攻击
	userMatch := subtle.ConstantTimeCompare([]byte(user), []byte(config.Username)) == 1
	passMatch := subtle.ConstantTimeCompare(password, []byte(config.Password)) == 1
	if !userMatch || !passMatch {
		s.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolSFTP,
			ClientIP: clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("认证失败: 用户名或密码错误 (user: %s)", user),
		})
		return nil, fmt.Errorf("认证失败")
	}

	s.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolSFTP,
		ClientIP: clientIP,
		Action:   ActionConnect,
		Message:  fmt.Sprintf("用户 %s 认证成功", user),
	})

	return nil, nil
}

// resolveSFTPHostKeyDir 获取 SSH 主机密钥专用存储目录（绝不放在共享 homeDir 中）
func resolveSFTPHostKeyDir() string {
	pm := config.GetPathManager()
	if knownHosts := pm.GetSSHKnownHostsPath(); knownHosts != "" {
		return filepath.Dir(knownHosts)
	}
	return filepath.Join(pm.GetStorageRoot(), "ssh")
}

// generateHostKey 生成或加载 SSH 主机密钥（存放于应用 SSH 目录，而非共享 homeDir）
func (s *SFTPServer) generateHostKey() (ssh.Signer, error) {
	keyDir := resolveSFTPHostKeyDir()
	keyPath := filepath.Join(keyDir, ".sftp_host_key")
	logger.Verbose("FileServer:SFTP", "-", "检查主机密钥文件: %s", keyPath)

	if data, err := os.ReadFile(keyPath); err == nil {
		logger.Verbose("FileServer:SFTP", "-", "找到已有主机密钥文件，尝试解析...")
		signer, err := ssh.ParsePrivateKey(data)
		if err == nil {
			logger.Verbose("FileServer:SFTP", "-", "已有主机密钥解析成功")
			return signer, nil
		}
		logger.Warn("FileServer:SFTP", "-", "已有主机密钥解析失败: %v，将重新生成", err)
	} else {
		logger.Verbose("FileServer:SFTP", "-", "未找到已有主机密钥文件: %v", err)
	}

	logger.Verbose("FileServer:SFTP", "-", "正在生成新的 RSA 密钥 (2048 bit)...")
	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		logger.Error("FileServer:SFTP", "-", "生成 RSA 密钥失败: %v", err)
		return nil, fmt.Errorf("生成 RSA 密钥失败: %v", err)
	}

	signer, err := ssh.NewSignerFromKey(privateKey)
	if err != nil {
		logger.Error("FileServer:SFTP", "-", "创建签名器失败: %v", err)
		return nil, fmt.Errorf("创建签名器失败: %v", err)
	}

	if err := os.MkdirAll(keyDir, 0700); err != nil {
		logger.Warn("FileServer:SFTP", "-", "创建密钥目录失败: %v", err)
	} else {
		pemBytes := pem.EncodeToMemory(&pem.Block{
			Type:  "RSA PRIVATE KEY",
			Bytes: x509.MarshalPKCS1PrivateKey(privateKey),
		})
		if writeErr := os.WriteFile(keyPath, pemBytes, 0600); writeErr != nil {
			logger.Warn("FileServer:SFTP", "-", "持久化主机密钥失败: %v", writeErr)
		} else {
			logger.Verbose("FileServer:SFTP", "-", "主机密钥已持久化: %s", keyPath)
		}
	}

	logger.Verbose("FileServer:SFTP", "-", "新主机密钥生成成功")
	return signer, nil
}

// validateConfig 验证配置
func (s *SFTPServer) validateConfig(config *models.FileServerConfig) error {
	logger.Verbose("FileServer:SFTP", "-", "验证端口号: %d", config.Port)
	if config.Port <= 0 || config.Port > 65535 {
		logger.Error("FileServer:SFTP", "-", "无效的端口号: %d", config.Port)
		return fmt.Errorf("无效的端口号: %d", config.Port)
	}

	logger.Verbose("FileServer:SFTP", "-", "验证根目录: %s", config.HomeDir)
	if config.HomeDir == "" {
		logger.Error("FileServer:SFTP", "-", "根目录不能为空")
		return fmt.Errorf("根目录不能为空")
	}

	logger.Verbose("FileServer:SFTP", "-", "检查/创建根目录: %s", config.HomeDir)
	if err := os.MkdirAll(config.HomeDir, 0755); err != nil {
		logger.Error("FileServer:SFTP", "-", "无法创建根目录 %s: %v", config.HomeDir, err)
		return fmt.Errorf("无法创建根目录: %v", err)
	}

	if strings.TrimSpace(config.Username) == "" || config.Password == "" {
		logger.Error("FileServer:SFTP", "-", "SFTP 用户名和密码不能为空")
		return fmt.Errorf("SFTP 启动前必须配置非空用户名与密码")
	}

	logger.Verbose("FileServer:SFTP", "-", "配置验证通过")
	return nil
}

// sftpHandler SFTP 文件系统处理器
type sftpHandler struct {
	homeDir  string
	clientIP string
	username string
	manager  *ServerManager
	config   *models.FileServerConfig // 权限配置
}

// Fileread 打开文件用于读取
func (h *sftpHandler) Fileread(r *sftp.Request) (io.ReaderAt, error) {
	logger.Verbose("FileServer:SFTP", h.clientIP, "Fileread: %s", r.Filepath)

	// 检查下载权限
	if !h.config.AllowGet {
		h.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝读取文件 %s: 权限不足", r.Filepath),
			File:     r.Filepath,
		})
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	safePath, err := h.safePath(r.Filepath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "Fileread 路径安全检查失败: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	file, err := os.Open(safePath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "Fileread 打开文件失败: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxNoSuchFile
	}

	logger.Debug("FileServer:SFTP", h.clientIP, "开始读取文件: user=%s file=%s", h.username, r.Filepath)
	return newCountingSFTPReader(file, h.manager, h.clientIP, h.username, r.Filepath), nil
}

// Filewrite 打开文件用于写入
func (h *sftpHandler) Filewrite(r *sftp.Request) (io.WriterAt, error) {
	logger.Verbose("FileServer:SFTP", h.clientIP, "Filewrite: %s", r.Filepath)

	// 检查上传权限
	if !h.config.AllowPut {
		h.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝写入文件 %s: 权限不足", r.Filepath),
			File:     r.Filepath,
		})
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	safePath, err := h.safePath(r.Filepath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "Filewrite 路径安全检查失败: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	dir := filepath.Dir(safePath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		h.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("创建目录失败 %s: %v", dir, err),
			File:     r.Filepath,
		})
		return nil, sftp.ErrSSHFxFailure
	}

	pflags := r.Pflags()
	osFlags := os.O_WRONLY
	if pflags.Read {
		if !h.config.AllowGet {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelWarn,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("拒绝读写打开文件 %s: 权限不足", r.Filepath),
				File:     r.Filepath,
			})
			return nil, sftp.ErrSSHFxPermissionDenied
		}
		osFlags = os.O_RDWR
	}
	if pflags.Creat {
		osFlags |= os.O_CREATE
	}
	if pflags.Trunc {
		osFlags |= os.O_TRUNC
	}
	if pflags.Excl {
		osFlags |= os.O_EXCL
	}
	if !pflags.Creat && !pflags.Trunc && !pflags.Append && !pflags.Excl && !pflags.Write && !pflags.Read {
		osFlags = os.O_WRONLY | os.O_CREATE | os.O_TRUNC
	}

	file, err := os.OpenFile(safePath, osFlags, 0644)
	if err != nil {
		h.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("打开文件失败 %s: %v", r.Filepath, err),
			File:     r.Filepath,
		})
		if os.IsNotExist(err) {
			return nil, sftp.ErrSSHFxNoSuchFile
		}
		return nil, sftp.ErrSSHFxFailure
	}

	logger.Debug("FileServer:SFTP", h.clientIP, "开始写入文件: user=%s file=%s", h.username, r.Filepath)

	if pflags.Append {
		return newCountingSFTPWriter(&sftpAppendFile{File: file}, h.manager, h.clientIP, h.username, r.Filepath), nil
	}
	return newCountingSFTPWriter(file, h.manager, h.clientIP, h.username, r.Filepath), nil
}

// Filecmd 处理文件命令
func (h *sftpHandler) Filecmd(r *sftp.Request) error {
	logger.Verbose("FileServer:SFTP", h.clientIP, "Filecmd: method=%s, path=%s", r.Method, r.Filepath)

	safePath, err := h.safePath(r.Filepath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "Filecmd 路径安全检查失败: %s, err: %v", r.Filepath, err)
		return sftp.ErrSSHFxPermissionDenied
	}

	switch r.Method {
	case "Setstat":
		logger.Verbose("FileServer:SFTP", h.clientIP, "Setstat: %s (忽略)", r.Filepath)
		return nil
	case "Rename":
		// 检查重命名权限
		if !h.config.AllowRename {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelWarn,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("拒绝重命名 %s: 权限不足", r.Filepath),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxPermissionDenied
		}
		safeTarget, err := h.safePath(r.Target)
		if err != nil {
			logger.Warn("FileServer:SFTP", h.clientIP, "Rename 目标路径安全检查失败: %s, err: %v", r.Target, err)
			return sftp.ErrSSHFxPermissionDenied
		}
		if err := os.Rename(safePath, safeTarget); err != nil {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("重命名失败 %s -> %s: %v", r.Filepath, r.Target, err),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxFailure
		}
		h.manager.emitLog(LogEvent{
			Level:    LogLevelSuccess,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionUpload,
			Message:  fmt.Sprintf("重命名 %s -> %s", r.Filepath, r.Target),
			File:     r.Filepath,
		})
	case "Rmdir":
		// 检查删除权限
		if !h.config.AllowDel {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelWarn,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("拒绝删除目录 %s: 权限不足", r.Filepath),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxPermissionDenied
		}
		if rootAbs, rootErr := resolveCanonicalRoot(h.homeDir); rootErr != nil || isSamePath(rootAbs, safePath) {
			logger.Warn("FileServer:SFTP", h.clientIP, "拒绝删除根目录: %s", r.Filepath)
			return sftp.ErrSSHFxPermissionDenied
		}
		if err := os.Remove(safePath); err != nil {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("删除目录失败 %s: %v", r.Filepath, err),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxFailure
		}
		h.manager.emitLog(LogEvent{
			Level:    LogLevelSuccess,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionDelete,
			Message:  fmt.Sprintf("删除目录 %s", r.Filepath),
			File:     r.Filepath,
		})
	case "Remove":
		// 检查删除权限
		if !h.config.AllowDel {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelWarn,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("拒绝删除文件 %s: 权限不足", r.Filepath),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxPermissionDenied
		}
		if rootAbs, rootErr := resolveCanonicalRoot(h.homeDir); rootErr != nil || isSamePath(rootAbs, safePath) {
			logger.Warn("FileServer:SFTP", h.clientIP, "拒绝删除根目录: %s", r.Filepath)
			return sftp.ErrSSHFxPermissionDenied
		}
		if err := os.Remove(safePath); err != nil {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("删除文件失败 %s: %v", r.Filepath, err),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxFailure
		}
		h.manager.emitLog(LogEvent{
			Level:    LogLevelSuccess,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionDelete,
			Message:  fmt.Sprintf("删除文件 %s", r.Filepath),
			File:     r.Filepath,
		})
	case "Mkdir":
		// 检查上传权限（创建目录属于写操作）
		if !h.config.AllowPut {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelWarn,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("拒绝创建目录 %s: 权限不足", r.Filepath),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxPermissionDenied
		}
		if err := os.MkdirAll(safePath, 0755); err != nil {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("创建目录失败 %s: %v", r.Filepath, err),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxFailure
		}
		h.manager.emitLog(LogEvent{
			Level:    LogLevelSuccess,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionUpload,
			Message:  fmt.Sprintf("创建目录 %s", r.Filepath),
			File:     r.Filepath,
		})
	case "Symlink":
		if !h.config.AllowPut {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelWarn,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("拒绝创建符号链接 %s: 权限不足", r.Filepath),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxPermissionDenied
		}
		safeTarget, err := h.safePath(r.Target)
		if err != nil {
			logger.Warn("FileServer:SFTP", h.clientIP, "Symlink 目标路径安全检查失败: %s, err: %v", r.Target, err)
			return sftp.ErrSSHFxPermissionDenied
		}
		if err := os.Symlink(safeTarget, safePath); err != nil {
			h.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolSFTP,
				ClientIP: h.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("创建符号链接失败 %s -> %s: %v", r.Filepath, r.Target, err),
				File:     r.Filepath,
			})
			return sftp.ErrSSHFxFailure
		}
		logger.Info("FileServer:SFTP", h.clientIP, "创建符号链接: %s -> %s", r.Filepath, r.Target)
	}

	return nil
}

// PosixRename POSIX 重命名
func (h *sftpHandler) PosixRename(r *sftp.Request) error {
	logger.Verbose("FileServer:SFTP", h.clientIP, "PosixRename: %s -> %s", r.Filepath, r.Target)

	// 检查重命名权限
	if !h.config.AllowRename {
		h.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝重命名 %s: 权限不足", r.Filepath),
			File:     r.Filepath,
		})
		return sftp.ErrSSHFxPermissionDenied
	}

	safePath, err := h.safePath(r.Filepath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "PosixRename 源路径安全检查失败: %s, err: %v", r.Filepath, err)
		return sftp.ErrSSHFxPermissionDenied
	}
	safeTarget, err := h.safePath(r.Target)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "PosixRename 目标路径安全检查失败: %s, err: %v", r.Target, err)
		return sftp.ErrSSHFxPermissionDenied
	}

	if err := os.Rename(safePath, safeTarget); err != nil {
		h.manager.emitLog(LogEvent{
			Level:    LogLevelError,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("POSIX 重命名失败 %s -> %s: %v", r.Filepath, r.Target, err),
			File:     r.Filepath,
		})
		return sftp.ErrSSHFxFailure
	}

	h.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolSFTP,
		ClientIP: h.clientIP,
		Action:   ActionUpload,
		Message:  fmt.Sprintf("重命名 %s -> %s", r.Filepath, r.Target),
		File:     r.Filepath,
	})

	return nil
}

// Stat 获取文件信息
func (h *sftpHandler) Stat(r *sftp.Request) (sftp.ListerAt, error) {
	logger.Verbose("FileServer:SFTP", h.clientIP, "Stat: %s", r.Filepath)

	if !h.config.AllowGet {
		logger.Warn("FileServer:SFTP", h.clientIP, "拒绝 Stat %s: 权限不足", r.Filepath)
		h.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝获取文件信息 %s: 权限不足", r.Filepath),
			File:     r.Filepath,
		})
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	safePath, err := h.safePath(r.Filepath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "Stat 路径安全检查失败: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	stat, err := os.Stat(safePath)
	if err != nil {
		logger.Verbose("FileServer:SFTP", h.clientIP, "Stat 文件不存在: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxNoSuchFile
	}

	return listerAt([]os.FileInfo{stat}), nil
}

// Readlink 读取符号链接
func (h *sftpHandler) Readlink(r *sftp.Request) (sftp.ListerAt, error) {
	logger.Verbose("FileServer:SFTP", h.clientIP, "Readlink: %s", r.Filepath)

	if !h.config.AllowGet {
		logger.Warn("FileServer:SFTP", h.clientIP, "拒绝 Readlink %s: 权限不足", r.Filepath)
		h.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝读取符号链接 %s: 权限不足", r.Filepath),
			File:     r.Filepath,
		})
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	safePath, err := h.safePath(r.Filepath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "Readlink 路径安全检查失败: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	target, err := os.Readlink(safePath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "Readlink 失败: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxFailure
	}

	logger.Verbose("FileServer:SFTP", h.clientIP, "Readlink 结果: %s -> %s", r.Filepath, target)

	// 返回符号链接目标路径
	fi := &symlinkFileInfo{name: target}
	return listerAt([]os.FileInfo{fi}), nil
}

// Filelist 列出目录内容 (FileLister 接口)
func (h *sftpHandler) Filelist(r *sftp.Request) (sftp.ListerAt, error) {
	logger.Verbose("FileServer:SFTP", h.clientIP, "Filelist: %s", r.Filepath)

	if !h.config.AllowGet {
		logger.Warn("FileServer:SFTP", h.clientIP, "拒绝 Filelist %s: 权限不足", r.Filepath)
		h.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolSFTP,
			ClientIP: h.clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝列出目录 %s: 权限不足", r.Filepath),
			File:     r.Filepath,
		})
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	safePath, err := h.safePath(r.Filepath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "Filelist 路径安全检查失败: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxPermissionDenied
	}

	dir, err := os.Open(safePath)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "Filelist 打开目录失败: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxNoSuchFile
	}
	defer dir.Close()

	files, err := dir.Readdir(-1)
	if err != nil {
		logger.Error("FileServer:SFTP", h.clientIP, "Filelist 读取目录失败: %s, err: %v", r.Filepath, err)
		return nil, sftp.ErrSSHFxFailure
	}

	logger.Debug("FileServer:SFTP", h.clientIP, "列出目录: %s (%d 个文件)", r.Filepath, len(files))
	h.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolSFTP,
		ClientIP: h.clientIP,
		Action:   ActionDownload,
		Message:  fmt.Sprintf("列出目录 %s (%d 个文件)", r.Filepath, len(files)),
		File:     r.Filepath,
	})

	return listerAt(files), nil
}

// safePath 安全路径处理，防止路径穿越与符号链接逃逸
func (h *sftpHandler) safePath(name string) (string, error) {
	resolved, err := resolveSafePath(h.homeDir, name)
	if err != nil {
		logger.Warn("FileServer:SFTP", h.clientIP, "safePath 拒绝路径 %s: %v", name, err)
		return "", err
	}
	return resolved, nil
}

// sftpAppendFile 适配 SFTP APPEND 写模式，避免 os.O_APPEND 与 WriteAt 冲突
type sftpAppendFile struct {
	*os.File
}

func (f *sftpAppendFile) WriteAt(p []byte, _ int64) (int, error) {
	if _, err := f.File.Seek(0, io.SeekEnd); err != nil {
		return 0, err
	}
	return f.File.Write(p)
}

type sftpWriteAtCloser interface {
	io.WriterAt
	io.Closer
}

type countingSFTPReader struct {
	file      *os.File
	manager   *ServerManager
	clientIP  string
	username  string
	filePath  string
	startTime time.Time
	bytes     atomic.Int64
	closed    atomic.Bool
}

func newCountingSFTPReader(file *os.File, manager *ServerManager, clientIP, username, filePath string) *countingSFTPReader {
	return &countingSFTPReader{
		file:      file,
		manager:   manager,
		clientIP:  clientIP,
		username:  username,
		filePath:  filePath,
		startTime: time.Now(),
	}
}

func (r *countingSFTPReader) ReadAt(p []byte, off int64) (int, error) {
	n, err := r.file.ReadAt(p, off)
	if n > 0 {
		r.bytes.Add(int64(n))
	}
	return n, err
}

func (r *countingSFTPReader) Close() error {
	err := r.file.Close()
	if r.closed.CompareAndSwap(false, true) {
		elapsed := time.Since(r.startTime).Round(time.Millisecond)
		bytes := r.bytes.Load()
		if err != nil {
			r.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolSFTP,
				ClientIP: r.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("下载关闭失败 %s (user=%s bytes=%d elapsed=%v): %v", r.filePath, r.username, bytes, elapsed, err),
				File:     r.filePath,
			})
		} else {
			r.manager.emitLog(LogEvent{
				Level:    LogLevelSuccess,
				Protocol: ProtocolSFTP,
				ClientIP: r.clientIP,
				Action:   ActionDownload,
				Message:  fmt.Sprintf("下载完成 %s (user=%s bytes=%d elapsed=%v)", r.filePath, r.username, bytes, elapsed),
				File:     r.filePath,
			})
		}
	}
	return err
}

type countingSFTPWriter struct {
	writer    sftpWriteAtCloser
	manager   *ServerManager
	clientIP  string
	username  string
	filePath  string
	startTime time.Time
	bytes     atomic.Int64
	closed    atomic.Bool
}

func newCountingSFTPWriter(writer sftpWriteAtCloser, manager *ServerManager, clientIP, username, filePath string) *countingSFTPWriter {
	return &countingSFTPWriter{
		writer:    writer,
		manager:   manager,
		clientIP:  clientIP,
		username:  username,
		filePath:  filePath,
		startTime: time.Now(),
	}
}

func (w *countingSFTPWriter) WriteAt(p []byte, off int64) (int, error) {
	n, err := w.writer.WriteAt(p, off)
	if n > 0 {
		w.bytes.Add(int64(n))
	}
	return n, err
}

func (w *countingSFTPWriter) Close() error {
	err := w.writer.Close()
	if w.closed.CompareAndSwap(false, true) {
		elapsed := time.Since(w.startTime).Round(time.Millisecond)
		bytes := w.bytes.Load()
		if err != nil {
			w.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolSFTP,
				ClientIP: w.clientIP,
				Action:   ActionError,
				Message:  fmt.Sprintf("上传关闭失败 %s (user=%s bytes=%d elapsed=%v): %v", w.filePath, w.username, bytes, elapsed, err),
				File:     w.filePath,
			})
		} else {
			w.manager.emitLog(LogEvent{
				Level:    LogLevelSuccess,
				Protocol: ProtocolSFTP,
				ClientIP: w.clientIP,
				Action:   ActionUpload,
				Message:  fmt.Sprintf("上传完成 %s (user=%s bytes=%d elapsed=%v)", w.filePath, w.username, bytes, elapsed),
				File:     w.filePath,
			})
		}
	}
	return err
}

// listerAt 实现 sftp.ListerAt 接口
type listerAt []os.FileInfo

func (l listerAt) ListAt(f []os.FileInfo, offset int64) (int, error) {
	n := len(f)
	if offset >= int64(len(l)) {
		return 0, io.EOF
	}
	copied := 0
	for i := offset; i < int64(len(l)) && copied < n; i++ {
		f[copied] = l[i]
		copied++
	}
	return copied, nil
}

// symlinkFileInfo 符号链接目标路径信息
type symlinkFileInfo struct {
	name string
}

func (fi *symlinkFileInfo) Name() string       { return fi.name }
func (fi *symlinkFileInfo) Size() int64        { return 0 }
func (fi *symlinkFileInfo) Mode() os.FileMode  { return os.ModeSymlink }
func (fi *symlinkFileInfo) ModTime() time.Time { return time.Time{} }
func (fi *symlinkFileInfo) IsDir() bool        { return false }
func (fi *symlinkFileInfo) Sys() interface{}   { return nil }
