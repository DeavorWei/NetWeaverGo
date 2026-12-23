package fileserver

import (
	"context"
	"crypto/subtle"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

// WebServer HTTP 文件服务器实现
type WebServer struct {
	mu          sync.RWMutex
	config      *models.FileServerConfig
	httpServer  *http.Server
	running     bool
	manager     *ServerManager
	connections sync.Map
	connWg      sync.WaitGroup
}

// NewWebServer 创建 HTTP 服务器实例
func NewWebServer(manager *ServerManager) *WebServer {
	logger.Debug("FileServer:HTTP", "-", "创建 HTTP 服务器实例")
	return &WebServer{
		manager: manager,
	}
}

// Start 启动 HTTP 服务器
func (s *WebServer) Start(config *models.FileServerConfig) error {
	s.mu.Lock()
	defer s.mu.Unlock()

	logger.Debug("FileServer:HTTP", "-", "Start 方法被调用")

	if s.running {
		logger.Warn("FileServer:HTTP", "-", "HTTP 服务器已在运行中")
		return fmt.Errorf("HTTP 服务器已在运行中")
	}

	// 验证配置
	logger.Verbose("FileServer:HTTP", "-", "开始验证配置: Port=%d, HomeDir=%s", config.Port, config.HomeDir)
	if err := s.validateConfig(config); err != nil {
		logger.Error("FileServer:HTTP", "-", "配置验证失败: %v", err)
		return err
	}
	logger.Verbose("FileServer:HTTP", "-", "配置验证通过")

	s.config = config

	// 创建路由
	mux := http.NewServeMux()
	mux.HandleFunc("/", s.handleRequest)

	// 先监听端口，确保 Start() 返回时端口已绑定
	addr := fmt.Sprintf(":%d", config.Port)
	listener, err := net.Listen("tcp", addr)
	if err != nil {
		logger.Error("FileServer:HTTP", "-", "HTTP 服务器启动失败，无法监听端口 %d: %v", config.Port, err)
		return fmt.Errorf("HTTP 服务器启动失败: %v", err)
	}

	// 创建 HTTP 服务器
	s.httpServer = &http.Server{
		Handler: s.authMiddleware(mux),
	}

	s.running = true

	// 使用 safeGo 启动服务器，传入已绑定的 listener
	safeGo("HTTP-Serve", func() {
		logger.Info("FileServer:HTTP", "-", "HTTP 服务器 goroutine 已启动，开始处理请求...")
		if err := s.httpServer.Serve(listener); err != nil && err != http.ErrServerClosed {
			s.mu.Lock()
			s.running = false
			s.mu.Unlock()
			logger.Error("FileServer:HTTP", "-", "HTTP 服务器运行错误: %v", err)
			s.manager.emitLog(LogEvent{
				Level:    LogLevelError,
				Protocol: ProtocolHTTP,
				Action:   ActionError,
				Message:  fmt.Sprintf("HTTP 服务器运行错误: %v", err),
			})
		}
		logger.Info("FileServer:HTTP", "-", "HTTP 服务器 goroutine 已退出")
	})

	logger.Info("FileServer:HTTP", "-", "HTTP 服务器已成功启动，监听端口 %d", config.Port)

	s.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolHTTP,
		Action:   ActionConnect,
		Message:  fmt.Sprintf("HTTP 服务器已启动，监听端口 %d", config.Port),
	})

	return nil
}

// Stop 停止 HTTP 服务器
func (s *WebServer) Stop() error {
	s.mu.Lock()
	defer s.mu.Unlock()

	logger.Debug("FileServer:HTTP", "-", "Stop 方法被调用")

	if !s.running || s.httpServer == nil {
		logger.Verbose("FileServer:HTTP", "-", "HTTP 服务器未运行，无需停止")
		return nil
	}

	logger.Verbose("FileServer:HTTP", "-", "正在关闭 HTTP 服务器...")

	// 创建一个带超时的上下文用于优雅关闭
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	if err := s.httpServer.Shutdown(ctx); err != nil {
		logger.Error("FileServer:HTTP", "-", "停止 HTTP 服务器失败: %v", err)
		return fmt.Errorf("停止 HTTP 服务器失败: %v", err)
	}

	s.running = false

	logger.Verbose("FileServer:HTTP", "-", "等待所有连接处理完成...")
	s.connWg.Wait()

	logger.Info("FileServer:HTTP", "-", "HTTP 服务器已停止")

	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolHTTP,
		Action:   ActionDisconnect,
		Message:  "HTTP 服务器已停止",
	})

	return nil
}

// IsRunning 检查服务器是否运行中
func (s *WebServer) IsRunning() bool {
	s.mu.RLock()
	defer s.mu.RUnlock()
	logger.Verbose("FileServer:HTTP", "-", "IsRunning: %v", s.running)
	return s.running
}

// DisconnectAll 断开所有客户端连接
func (s *WebServer) DisconnectAll() error {
	logger.Debug("FileServer:HTTP", "-", "DisconnectAll 方法被调用")

	// HTTP 是无状态协议，这里不需要断开连接
	// 但我们可以记录日志
	logger.Info("FileServer:HTTP", "-", "所有 HTTP 连接已断开（无状态）")

	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolHTTP,
		Action:   ActionDisconnect,
		Message:  "所有 HTTP 连接已断开",
	})

	return nil
}

// GetProtocol 获取协议类型
func (s *WebServer) GetProtocol() Protocol {
	return ProtocolHTTP
}

// validateConfig 验证配置
func (s *WebServer) validateConfig(config *models.FileServerConfig) error {
	logger.Verbose("FileServer:HTTP", "-", "验证端口号: %d", config.Port)
	if config.Port <= 0 || config.Port > 65535 {
		logger.Error("FileServer:HTTP", "-", "无效的端口号: %d", config.Port)
		return fmt.Errorf("无效的端口号: %d", config.Port)
	}

	logger.Verbose("FileServer:HTTP", "-", "验证根目录: %s", config.HomeDir)
	if config.HomeDir == "" {
		logger.Error("FileServer:HTTP", "-", "根目录不能为空")
		return fmt.Errorf("根目录不能为空")
	}

	logger.Verbose("FileServer:HTTP", "-", "检查/创建根目录: %s", config.HomeDir)
	if err := os.MkdirAll(config.HomeDir, 0755); err != nil {
		logger.Error("FileServer:HTTP", "-", "无法创建根目录 %s: %v", config.HomeDir, err)
		return fmt.Errorf("无法创建根目录: %v", err)
	}

	logger.Verbose("FileServer:HTTP", "-", "配置验证通过")
	return nil
}

// authMiddleware 基本认证中间件
func (s *WebServer) authMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		s.mu.RLock()
		config := s.config
		s.mu.RUnlock()

		// 如果配置了用户名和密码，则进行基本认证
		if config.Username != "" || config.Password != "" {
			user, pass, ok := r.BasicAuth()
			if !ok {
				s.requestAuth(w)
				return
			}

			// 使用恒定时间比较防止时序攻击
			userMatch := subtle.ConstantTimeCompare([]byte(user), []byte(config.Username)) == 1
			passMatch := subtle.ConstantTimeCompare([]byte(pass), []byte(config.Password)) == 1

			if !userMatch || !passMatch {
				logger.Warn("FileServer:HTTP", r.RemoteAddr, "认证失败: 用户名或密码错误")
				s.manager.emitLog(LogEvent{
					Level:    LogLevelWarn,
					Protocol: ProtocolHTTP,
					ClientIP: s.getClientIP(r),
					Action:   ActionError,
					Message:  "认证失败: 用户名或密码错误",
				})
				s.requestAuth(w)
				return
			}
		}

		next.ServeHTTP(w, r)
	})
}

// requestAuth 请求认证
func (s *WebServer) requestAuth(w http.ResponseWriter) {
	w.Header().Set("WWW-Authenticate", `Basic realm="File Server"`)
	http.Error(w, "Unauthorized", http.StatusUnauthorized)
}

// safePath 安全检查路径，防止路径穿越攻击
func (s *WebServer) safePath(homeDir, requestedPath string) (string, error) {
	// 清理请求路径
	cleanedPath := filepath.Clean(requestedPath)

	// 防止路径穿越
	if strings.Contains(cleanedPath, "..") {
		return "", fmt.Errorf("路径包含非法字符")
	}

	// 构建完整路径
	fullPath := filepath.Join(homeDir, cleanedPath)

	// 确保解析后的路径仍在 homeDir 内
	resolvedPath, err := filepath.EvalSymlinks(fullPath)
	if err != nil {
		// 文件不存在时，对父目录进行符号链接解析而非直接回退
		parentDir := filepath.Dir(fullPath)
		resolvedParent, parentErr := filepath.EvalSymlinks(parentDir)
		if parentErr != nil {
			return "", fmt.Errorf("无法解析父目录: %v", parentErr)
		}
		resolvedPath = filepath.Join(resolvedParent, filepath.Base(fullPath))
	}

	// 添加路径分隔符以确保前缀匹配正确
	homeDirAbs, err := filepath.Abs(homeDir)
	if err != nil {
		return "", fmt.Errorf("无法解析根目录: %v", err)
	}

	resolvedAbs, err := filepath.Abs(resolvedPath)
	if err != nil {
		return "", fmt.Errorf("无法解析请求路径: %v", err)
	}

	// 确保路径以根目录开头
	if !strings.HasPrefix(resolvedAbs, homeDirAbs+string(filepath.Separator)) && resolvedAbs != homeDirAbs {
		return "", fmt.Errorf("路径超出根目录范围")
	}

	return resolvedAbs, nil
}

// getClientIP 获取客户端 IP 地址
func (s *WebServer) getClientIP(r *http.Request) string {
	// 优先从 X-Forwarded-For 获取（代理场景）
	xff := r.Header.Get("X-Forwarded-For")
	if xff != "" {
		parts := strings.Split(xff, ",")
		if len(parts) > 0 {
			return strings.TrimSpace(parts[0])
		}
	}

	// 其次从 X-Real-Ip 获取
	xri := r.Header.Get("X-Real-Ip")
	if xri != "" {
		return xri
	}

	// 最后使用 RemoteAddr
	ip := r.RemoteAddr
	// 移除端口部分
	if idx := strings.LastIndex(ip, ":"); idx != -1 {
		ip = ip[:idx]
	}
	// 移除 IPv6 的方括号
	ip = strings.Trim(ip, "[]")

	return ip
}
