package fileserver

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	urlpath "path"
	"path/filepath"
	"strings"
	"time"

	"github.com/NetWeaverGo/core/internal/logger"
	"github.com/NetWeaverGo/core/internal/models"
)

const maxHTTPUploadBytes int64 = 512 << 20 // 512MB 上传上限

// handleRequest 处理所有 HTTP 请求
func (s *WebServer) handleRequest(w http.ResponseWriter, r *http.Request) {
	s.mu.RLock()
	if !s.running {
		s.mu.RUnlock()
		logger.Debug("FileServer:HTTP", s.getClientIP(r), "服务未运行 (503): %s %s", r.Method, r.URL.Path)
		http.Error(w, "Server not running", http.StatusServiceUnavailable)
		return
	}
	config := s.config
	s.connWg.Add(1)
	s.mu.RUnlock()
	defer s.connWg.Done()

	// 获取客户端 IP
	clientIP := s.getClientIP(r)

	reqPath := r.URL.Path
	if reqPath == "" {
		reqPath = "/"
	}

	logger.Verbose("FileServer:HTTP", clientIP, "%s %s", r.Method, reqPath)

	// 路由请求
	switch r.Method {
	case http.MethodGet:
		s.handleGet(w, r, config, clientIP, reqPath)
	case http.MethodPut, http.MethodPost:
		s.handleUpload(w, r, config, clientIP, reqPath)
	case http.MethodDelete:
		s.handleDelete(w, r, config, clientIP, reqPath)
	case http.MethodOptions:
		s.handleOptions(w, r)
	default:
		logger.Debug("FileServer:HTTP", clientIP, "不支持的 HTTP 方法 (405): %s %s", r.Method, reqPath)
		http.Error(w, "Method not allowed", http.StatusMethodNotAllowed)
	}
}

// handleGet 处理 GET 请求（文件下载或目录浏览）
func (s *WebServer) handleGet(w http.ResponseWriter, r *http.Request, config *models.FileServerConfig, clientIP, path string) {
	// 检查读取权限
	if !config.AllowGet {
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
			logger.Debug("FileServer:HTTP", clientIP, "资源不存在 (404): %s", path)
			http.Error(w, "Not found", http.StatusNotFound)
		} else {
			logger.Error("FileServer:HTTP", clientIP, "Stat 文件失败 (500): %s, err: %v", path, err)
			http.Error(w, "Internal server error", http.StatusInternalServerError)
		}
		return
	}

	// 如果是目录，处理目录请求
	if info.IsDir() {
		displayPath := urlpath.Clean("/" + strings.TrimLeft(strings.ReplaceAll(path, "\\", "/"), "/"))
		s.handleDirectoryBrowse(w, r, config, clientIP, safePath, displayPath)
		return
	}

	// 设置响应头
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("Content-Disposition", fmt.Sprintf(`attachment; filename="%s"`, filepath.Base(safePath)))
	w.Header().Set("Content-Length", fmt.Sprintf("%d", info.Size()))

	// 发送文件
	startTime := time.Now()
	http.ServeFile(w, r, safePath)
	elapsed := time.Since(startTime).Round(time.Millisecond)
	s.manager.emitLog(LogEvent{
		Level:    LogLevelInfo,
		Protocol: ProtocolHTTP,
		ClientIP: clientIP,
		Action:   ActionDownload,
		Message:  fmt.Sprintf("下载文件 %s (size=%d elapsed=%v)", path, info.Size(), elapsed),
		File:     path,
	})
}

// handleDirectoryBrowse 处理目录浏览
func (s *WebServer) handleDirectoryBrowse(w http.ResponseWriter, r *http.Request, config *models.FileServerConfig, clientIP, safePath, urlPath string) {
	// 检查是否存在 index.html
	indexPath := filepath.Join(safePath, "index.html")
	if indexInfo, err := os.Stat(indexPath); err == nil && !indexInfo.IsDir() {
		logger.Debug("FileServer:HTTP", clientIP, "返回 index.html: %s", urlPath)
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
			logger.Warn("FileServer:HTTP", clientIP, "读取目录项信息失败: %s/%s, err: %v", urlPath, entry.Name(), err)
			continue
		}
		files = append(files, fileInfoItem{
			Name:    entry.Name(),
			Size:    info.Size(),
			IsDir:   entry.IsDir(),
			ModTime: info.ModTime(),
		})
	}

	logger.Debug("FileServer:HTTP", clientIP, "目录浏览: %s (%d 个项目)", urlPath, len(files))

	// 返回 HTML 格式的目录列表，传入权限配置
	s.renderDirectoryListing(w, urlPath, files, config)
}

// handleUpload 处理文件上传（PUT/POST）
func (s *WebServer) handleUpload(w http.ResponseWriter, r *http.Request, config *models.FileServerConfig, clientIP, path string) {
	// 检查写入权限
	if !config.AllowPut {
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

	// 安全检查：防止路径穿越与符号链接逃逸
	safePath, err := s.safePath(config.HomeDir, path)
	if err != nil {
		logger.Warn("FileServer:HTTP", clientIP, "路径安全检查失败: %s, err: %v", path, err)
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	homeDirAbs, err := resolveCanonicalRoot(config.HomeDir)
	if err != nil || isSamePath(homeDirAbs, safePath) {
		logger.Warn("FileServer:HTTP", clientIP, "拒绝上传覆盖根目录: %s", path)
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	if existingInfo, statErr := os.Stat(safePath); statErr == nil && existingInfo.IsDir() {
		logger.Warn("FileServer:HTTP", clientIP, "拒绝上传覆盖目录: %s", path)
		http.Error(w, "Bad request: target is a directory", http.StatusBadRequest)
		return
	}

	// 确保目录存在
	dir := filepath.Dir(safePath)
	if err := os.MkdirAll(dir, 0755); err != nil {
		logger.Error("FileServer:HTTP", clientIP, "创建目录失败: %s, err: %v", dir, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}

	// 限制上传大小，先写临时文件，全部写入成功后再原子替换，失败清理残缺文件
	startTime := time.Now()
	limitedBody := http.MaxBytesReader(w, r.Body, maxHTTPUploadBytes)
	tmpFile, err := os.CreateTemp(dir, ".upload-*.tmp")
	if err != nil {
		logger.Error("FileServer:HTTP", clientIP, "创建临时文件失败: %s, err: %v", path, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}
	tmpPath := tmpFile.Name()
	committed := false
	defer func() {
		if !committed {
			_ = tmpFile.Close()
			_ = os.Remove(tmpPath)
		}
	}()

	size, err := io.Copy(tmpFile, limitedBody)
	if err != nil {
		var maxBytesErr *http.MaxBytesError
		if errors.As(err, &maxBytesErr) {
			logger.Warn("FileServer:HTTP", clientIP, "上传文件超出大小限制 (%d bytes): %s", maxHTTPUploadBytes, path)
			http.Error(w, "Request entity too large", http.StatusRequestEntityTooLarge)
			return
		}
		logger.Error("FileServer:HTTP", clientIP, "写入临时文件失败: %s, err: %v", path, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}

	if err := tmpFile.Close(); err != nil {
		logger.Error("FileServer:HTTP", clientIP, "关闭临时文件失败: %s, err: %v", path, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}

	if err := os.Rename(tmpPath, safePath); err != nil {
		logger.Error("FileServer:HTTP", clientIP, "移动临时文件失败: %s, err: %v", path, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}
	committed = true
	elapsed := time.Since(startTime).Round(time.Millisecond)

	s.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolHTTP,
		ClientIP: clientIP,
		Action:   ActionUpload,
		Message:  fmt.Sprintf("上传文件 %s (size=%d elapsed=%v)", path, size, elapsed),
		File:     path,
	})

	w.WriteHeader(http.StatusCreated)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "File uploaded successfully",
		"size":    size,
	}); err != nil {
		logger.Debug("FileServer:HTTP", clientIP, "写入上传响应 JSON 失败: %s, err: %v", path, err)
	}
}

// handleDelete 处理文件删除（DELETE）
func (s *WebServer) handleDelete(w http.ResponseWriter, r *http.Request, config *models.FileServerConfig, clientIP, path string) {
	// 检查删除权限
	if !config.AllowDel {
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

	// 安全检查：防止路径穿越与符号链接逃逸
	safePath, err := s.safePath(config.HomeDir, path)
	if err != nil {
		logger.Warn("FileServer:HTTP", clientIP, "路径安全检查失败: %s, err: %v", path, err)
		http.Error(w, "Forbidden", http.StatusForbidden)
		return
	}

	// 严禁删除根目录本身
	homeDirAbs, err := resolveCanonicalRoot(config.HomeDir)
	if err != nil || isSamePath(homeDirAbs, safePath) {
		s.manager.emitLog(LogEvent{
			Level:    LogLevelWarn,
			Protocol: ProtocolHTTP,
			ClientIP: clientIP,
			Action:   ActionError,
			Message:  "拒绝删除根目录",
			File:     path,
		})
		http.Error(w, "Forbidden: cannot delete root directory", http.StatusForbidden)
		return
	}

	// 删除文件/目录
	if err := os.RemoveAll(safePath); err != nil {
		logger.Error("FileServer:HTTP", clientIP, "删除失败: %s, err: %v", path, err)
		http.Error(w, "Internal server error", http.StatusInternalServerError)
		return
	}

	s.manager.emitLog(LogEvent{
		Level:    LogLevelSuccess,
		Protocol: ProtocolHTTP,
		ClientIP: clientIP,
		Action:   ActionDelete,
		Message:  fmt.Sprintf("删除 %s", path),
		File:     path,
	})

	w.WriteHeader(http.StatusOK)
	if err := json.NewEncoder(w).Encode(map[string]interface{}{
		"success": true,
		"message": "File deleted successfully",
	}); err != nil {
		logger.Debug("FileServer:HTTP", clientIP, "写入删除响应 JSON 失败: %s, err: %v", path, err)
	}
}

// handleOptions 处理 OPTIONS 请求（CORS 预检）
func (s *WebServer) handleOptions(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Access-Control-Allow-Origin", "*")
	w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
	w.Header().Set("Access-Control-Allow-Headers", "Content-Type, Authorization")
	w.WriteHeader(http.StatusOK)
}
