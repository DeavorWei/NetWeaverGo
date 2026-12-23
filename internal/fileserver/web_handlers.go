package fileserver

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

// handleRequest 处理所有 HTTP 请求
func (s *WebServer) handleRequest(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	config := s.config
	running := s.running
	s.mu.RUnlock()

	if !running {
		http.Error(w, "Server not running", http.StatusServiceUnavailable)
		return
	}

	// 增加连接计数
	s.connWg.Add(1)
	defer s.connWg.Done()

	// 获取客户端 IP
	clientIP := s.getClientIP(r)

	// 清理路径 - 使用正斜杠确保 URL 格式正确
	path := filepath.Clean(r.URL.Path)
	if path == "." {
		path = "/"
	}
	// Windows 下 filepath.Clean 会使用反斜杠，需要转换为正斜杠
	path = filepath.ToSlash(path)

	logger.Verbose("FileServer:HTTP", clientIP, "%s %s", r.Method, path)

	// 路由请求
	switch r.Method {
	case http.MethodGet:
		s.handleGet(w, r, config, clientIP, path)
	case http.MethodPut, http.MethodPost:
		s.handleUpload(w, r, config, clientIP, path)
	case http.MethodDelete:
		s.handleDelete(w, r, config, clientIP, path)
	case http.MethodOptions:
		s.handleOptions(w, r)
	default:
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGet 处理 GET 请求（文件下载或目录浏览）
func (s *WebServer) handleGet(w http.ResponseWriter, r *http.Request, config *models.FileServerConfig, clientIP, path string) {
	// 检查读取权限
	if !config.AllowGet {
		logger.Warn("FileServer:HTTP", clientIP, "拒绝 GET 请求: 权限不足")
		s.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolHTTP,
			ClientIP: clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝 GET 请求 %s: 权限不足", path),
		})
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	// 安全检查：防止路径穿越
	safePath, err := s.safePath(config.HomeDir, path)
	if err != nil {
		logger.Warn("FileServer:HTTP", clientIP, "路径安全检查失败: %s, err: %v", path, err)
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	// 检查文件/目录是否存在
	info, err := os.Stat(safePath)
	if err != nil {
		if os.IsNotExist(err) {
			http.Error(w, "Not found", http.StatusNotFound)
		} else {
			http.Error(w, "Internal server error", http.StatusInternalServerError)
		}
		return
	}

	// 如果是目录，处理目录请求
	if info.IsDir() {
		s.handleDirectoryBrowse(w, r, config, clientIP, safePath, path)
		return
	}

	// 提供文件下载
	logger.Info("FileServer:HTTP", clientIP, "下载文件: %s", path)
	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolHTTP,
		ClientIP: clientIP,
		Action:   ActionDownload,
		Message:  fmt.Sprintf("下载文件 %s", path),
		File:     path,
	})

	// 设置响应头
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filepath.Base(safePath)))
	w.Header().Set("Content-Length", fmt.Sprintf("%d", info.Size()))

	// 发送文件
	http.ServeFile(w, r, safePath)
}

// handleDirectoryBrowse 处理目录浏览
func (s *WebServer) handleDirectoryBrowse(w http.ResponseWriter, r *http.Request, config *models.FileServerConfig, clientIP, safePath, urlPath string) {
	logger.Debug("FileServer:HTTP", clientIP, "浏览目录: %s", urlPath)

	// 检查是否存在 index.html
	indexPath := filepath.Join(safePath, "index.html")
	if indexInfo, err := os.Stat(indexPath); err == nil && !indexInfo.IsDir() {
		logger.Info("FileServer:HTTP", clientIP, "返回 index.html: %s", urlPath)
		s.manager.emitLog(LogEvent{
			Level:    LogLevelInfo,
			Protocol: ProtocolHTTP,
			ClientIP: clientIP,
			Action:   ActionBrowse,
			Message:  fmt.Sprintf("返回 index.html: %s", urlPath),
			File:     urlPath,
		})
		http.ServeFile(w, r, indexPath)
		return
	}

	// 读取目录内容
	entries, err := os.ReadDir(safePath)
	if err != nil {
		logger.Error("FileServer:HTTP", clientIP, "读取目录失败: %s, err: %v", urlPath, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}

	// 构建文件列表
	files := make([]fileInfoItem, 0, len(entries))
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil {
			continue
		}
		files = append(files, fileInfoItem{
			Name:    entry.Name(),
			Size:    info.Size(),
			IsDir:   entry.IsDir(),
			ModTime: info.ModTime(),
		})
	}

	logger.Info("FileServer:HTTP", clientIP, "目录浏览: %s (%d 个项目)", urlPath, len(files))
	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolHTTP,
		ClientIP: clientIP,
		Action:   ActionBrowse,
		Message:  fmt.Sprintf("浏览目录 %s (%d 个项目)", urlPath, len(files)),
		File:     urlPath,
	})

	// 返回 HTML 格式的目录列表，传入权限配置
	s.renderDirectoryListing(w, urlPath, files, config)
}

// handleUpload 处理文件上传（PUT/POST）
func (s *WebServer) handleUpload(w http.ResponseWriter, r *http.Request, config *models.FileServerConfig, clientIP, path string) {
	// 检查写入权限
	if !config.AllowPut {
		logger.Warn("FileServer:HTTP", clientIP, "拒绝上传: 权限不足")
		s.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolHTTP,
			ClientIP: clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝上传 %s: 权限不足", path),
		})
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	// 安全检查：防止路径穿越
	safePath, err := s.safePath(config.HomeDir, path)
	if err != nil {
		logger.Warn("FileServer:HTTP", clientIP, "路径安全检查失败: %s, err: %v", path, err)
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	// 确保目录存在
	dir := filepath.Dir(safePath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		logger.Error("FileServer:HTTP", clientIP, "创建目录失败: %s, err: %v", dir, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}

	// 创建文件
	file, err := os.Create(safePath)
	if err != nil {
		logger.Error("FileServer:HTTP", clientIP, "创建文件失败: %s, err: %v", path, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}
	defer file.Close()

	// 复制请求体到文件
	size, err := io.Copy(file, r.Body)
	if err != nil {
		logger.Error("FileServer:HTTP", clientIP, "写入文件失败: %s, err: %v", path, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}

	logger.Info("FileServer:HTTP", clientIP, "上传文件成功: %s (%d bytes)", path, size)
	s.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolHTTP,
		ClientIP: clientIP,
		Action:   ActionUpload,
		Message:  fmt.Sprintf("上传文件 %s (%d bytes)", path, size),
		File:     path,
	})

	w.WriteHeader(http.StatusCreated)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "File uploaded successfully",
		"size":    size,
	})
}

// handleDelete 处理文件删除（DELETE）
func (s *WebServer) handleDelete(w http.ResponseWriter, r *http.Request, config *models.FileServerConfig, clientIP, path string) {
	// 检查删除权限
	if !config.AllowDel {
		logger.Warn("FileServer:HTTP", clientIP, "拒绝删除: 权限不足")
		s.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolHTTP,
			ClientIP: clientIP,
			Action:   ActionError,
			Message:  fmt.Sprintf("拒绝删除 %s: 权限不足", path),
		})
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	// 安全检查：防止路径穿越
	safePath, err := s.safePath(config.HomeDir, path)
	if err != nil {
		logger.Warn("FileServer:HTTP", clientIP, "路径安全检查失败: %s, err: %v", path, err)
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	// 删除文件/目录
	if err := os.RemoveAll(safePath); err != nil {
		logger.Error("FileServer:HTTP", clientIP, "删除失败: %s, err: %v", path, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}

	logger.Info("FileServer:HTTP", clientIP, "删除成功: %s", path)
	s.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolHTTP,
		ClientIP: clientIP,
		Action:   ActionDelete,
		Message:  fmt.Sprintf("删除 %s", path),
		File:     path,
	})

	w.WriteHeader(http.StatusOK)
	json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "File deleted successfully",
	})
}

// handleOptions 处理 OPTIONS 请求（CORS 预检）
func (s *WebServer) handleOptions(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
	w.WriteHeader(http.StatusOK)
}
